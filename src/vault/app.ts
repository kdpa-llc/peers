/**
 * Peers composition root (ADR 0001, ADR 0003). Opens one vault folder: its database,
 * bots, the engine they run on (an embedded headless T3, or the demo engine), and the
 * services the HTTP server and the CLI use.
 */
import { accessSync, chmodSync, closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BadRequest, Conflict, Forbidden, HttpError, NotFound } from "./http-errors.ts";
import { T3Refusal } from "./t3/client.ts";
import { AnnotationForbiddenError, Notes } from "./annotations.ts";
import { BotRegistry, validateDef, type Bot, type BotDef, type BotTrigger } from "./bots.ts";
import { Assistants } from "./assistants.ts";
import { prepareExchange } from "./assistant-exchange.ts";
import { Captures } from "./capture.ts";
import { AskConflictError, Conversations, type DisplayMessage, type OpenAsk, type ThreadView } from "./conversations.ts";
import { DemoEngine, parseDemoStates, T3Engine, type BotEngine, type BotModel, type EngineThread, type T3OpenLinks } from "./engine.ts";
import { FileTracker, sha256, type Attribution, type FileChange, type FileRow, type HomeFileRow } from "./files.ts";
import { DeletedPageConflictError, PageHistory, type PageVersionInfo } from "./history.ts";
import { pairRunsToMessages, RunRecorder, type BotUsageReport, type LiveWork, type StoredRun, type StoredRunStep, type VaultUsageReport } from "./runs.ts";
import { scanSearch, SEARCH_MAX_RESULTS, SearchIndex, type SearchResult } from "./search.ts";
import { AppError, appListing, AppGrants, AppSessions, canRead, effectiveGrant, findApp, KIT_ROOT, MANIFEST, readManifest, type AppInfo } from "./apps.ts";
import { AppServers, type SandboxMode } from "./appserver.ts";
import { emptyLayout, frontPage, frontPageFromNames, layoutFile, PAGE_EXT, PARA_FOLDERS, paraLayout, readLayout, suggestLayout, validateLayout, within, type Layout } from "./layout.ts";
import { checkRead, extname, normalize, PolicyError, readVaultFileNoFollow, visibleName } from "./paths.ts";
import { briefFactGroup, BriefWriter, type MorningBrief } from "./morning-brief.ts";
import { PushManager } from "./push.ts";
import { withContext, type ChatAttachmentRef } from "./messages.ts";
import {
  activeUsers as dbActiveUsers, checkVaultRootBeforeOpen, createUserRow, ensureUsersMigrated, ensureVaultId,
  findUserByNameOrId, getUser as dbGetUser, LastOwnerError, legacyHumanUserId,
  listUsers as dbListUsers, loadSettings, openDb, primaryOwnerId, rememberVaultRoot, saveSettings,
  stateDirFor, updateUserRow, writeJsonAtomic,
  type UserRole, type VaultSettings, type VaultUser,
} from "./state.ts";
import { SignIns } from "./signin.ts";
import { checkSpace, createSpace, findSpace, homeOf, SPACE_NOTES_PROMPT, SPACE_WEEKLY_PROMPT, SpaceError, spaceHash, SpaceVersions, watchableFromPath, type SpaceCheck, type SpaceVersionInfo } from "./spaces.ts";
import { CitationIndex, fallbackTitle, type SourceCitation, type SourceRow, type TrailNote } from "./citations.ts";
import { HomePins } from "./home-pins.ts";
import { homeAgenda } from "./agenda.ts";
import { dateAfterDays, MAX_TASK_FILES, MAX_TASKS, nextActions, TaskIndex, type TaskList } from "./tasks.ts";
import { appendTask, applyTaskAction, TaskConfirmNeededError, type TaskActionInput, type TaskActionKind } from "./task-actions.ts";
import { validTimeZone, zonedTime } from "./schedules.ts";
import { defaultAgentHomes, type AgentHomes } from "./t3/runtime.ts";
import { Triggers } from "./triggers.ts";
import { FsWatcher, type Watcher } from "./watch.ts";
import { kindOf, MAX_FILE_BYTES, Vault, type TreeNode } from "./vault.ts";

export type Clock = { now(): Date };

export type OpenVaultOptions = {
  root: string;
  stateDir?: string;
  clock?: Clock;
  /** "t3" (default), "demo", or an engine instance (tests). */
  engine?: "t3" | "demo" | BotEngine;
  /** Dedicated, separately provisioned copy-only exchange (ADR 0057). */
  assistantExchange?: boolean;
  /** The bots' own Claude Code and Codex config folders. */
  homes?: AgentHomes;
  t3Bin?: string;
  /** Fixed port and bind host for the embedded T3 when exposed behind a proxy (ADR 0010). */
  t3Port?: number;
  t3Host?: string;
  watcher?: Watcher | false;
  log?: (line: string) => void;
  /** How app servers are sandboxed (ADR 0007); detected when absent. "off" is for tests and development. */
  appSandbox?: SandboxMode;
  /** Debounce window before snapshotting a space after an agent edits it (defaults to 10 s; ADR 0011). */
  spaceSnapshotMs?: number;
  /** Test-only Web Push overrides (local HTTP push endpoint list, burst window, timeout). */
  push?: { allowedHosts?: readonly string[]; burstMs?: number; requestTimeoutMs?: number };
  /** Set false (tests) to run without the SQLite FTS5 search index and fall back to scanning files. */
  searchIndex?: boolean;
  /** Bypass the missing/empty-vault guard to start a fresh vault on purpose (`--new-vault`, ADR 0024). */
  newVault?: boolean;
  /** Test-only override for the exclusive-write fs primitives used by "Bring back". */
  atomicExclusiveFs?: Partial<AtomicExclusiveFs>;
};

type EventAudience = { userId?: string; ownersOnly?: true };
export type BusEvent = { seq: number; type: string; data: Record<string, unknown> } & EventAudience;

/** Live events for the web client, with an epoch and sequence for replay (TECHNICAL.md §11). */
export class Bus {
  readonly epoch = randomBytes(4).toString("hex");
  private seq = 0;
  private readonly buffer: BusEvent[] = [];
  private readonly listeners = new Set<(e: BusEvent) => void>();

  publish(type: string, data: Record<string, unknown> = {}, opts?: EventAudience): void {
    const e: BusEvent = { seq: ++this.seq, type, data, ...opts };
    this.buffer.push(e);
    if (this.buffer.length > 1000) this.buffer.shift();
    for (const l of this.listeners) {
      try { l(e); } catch { /* a broken client must not break the publisher */ }
    }
  }

  get current(): number { return this.seq; }

  /** Events after `seq`, or undefined when they are no longer buffered (the client resyncs). */
  since(seq: number): BusEvent[] | undefined {
    if (seq === this.seq) return [];
    const first = this.buffer[0];
    if (!first || seq < first.seq - 1 || seq > this.seq) return undefined;
    return this.buffer.filter((e) => e.seq > seq);
  }

  subscribe(fn: (e: BusEvent) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
}

/** How long after a bot's run a file change is still put down to that bot. */
const ATTRIBUTION_MS = 20_000;
/** How often expired deleted-page histories are pruned while the server runs (ADR 0024). */
const HISTORY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class VaultApp {
  readonly root: string;
  readonly stateDir: string;
  readonly vaultId: string;
  readonly legacyHumanUserId: string;
  readonly spaceGuidePath: string;
  private readonly chatAttachmentsDir: string;
  readonly clock: Clock;
  readonly db: DatabaseSync;
  readonly vault: Vault;
  readonly registry: BotRegistry;
  readonly history: PageHistory;
  readonly captures: Captures;
  readonly searchIndex: SearchIndex;
  readonly files: FileTracker;
  readonly homePins: HomePins;
  readonly engine: BotEngine;
  readonly conversations: Conversations;
  readonly runs: RunRecorder;
  readonly notes: Notes;
  readonly triggers: Triggers;
  readonly signins: SignIns;
  readonly push: PushManager;
  readonly assistants: Assistants;
  readonly morningBrief: BriefWriter;
  readonly bus = new Bus();
  /** Capability tokens for app frames, and what the owner allowed each app (ADR 0006). */
  readonly appSessions = new AppSessions();
  readonly appGrants: AppGrants;
  /** App servers, run on demand in a sandbox (ADR 0007). */
  readonly appServers: AppServers;
  /** Kept versions of each space (ADR 0011). */
  readonly spaceVersions: SpaceVersions;
  private readonly spaceSnapshotMs: number;
  private readonly spaceTimers = new Map<string, NodeJS.Timeout>();
  private readonly taskIndex: TaskIndex;
  private readonly citations: CitationIndex;
  /** Cached space checks keyed by space root + entry, re-checked when inputs change. */
  private readonly spaceChecks = new Map<string, { key: string; fromPaths: string[]; check: SpaceCheck }>();
  private settingsValue: VaultSettings;
  private layoutValue: Layout;
  /** Why `.peers/layout.json` was not used, when it could not be read. */
  layoutError?: string;
  private readonly watcher?: Watcher;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private lastHistoryPruneAt = 0;
  private historyPrunePending = false;
  private actingAuthor?: string;
  private readonly userDisabledListeners = new Set<(userId: string) => void>();
  /** Per bot: when its last run ended (Infinity while working) and whether a trigger started it. */
  private readonly lastActive = new Map<string, { at: number; trigger: boolean }>();
  /** Per thread: last completion timestamp we triggered run recording for. */
  private readonly recordedRunAt = new Map<string, string>();
  private readonly atomicExclusiveFs?: Partial<AtomicExclusiveFs>;
  private unsubscribeEngine?: () => void;
  private unsubscribeActivity?: () => void;
  private unsubscribeLiveWork?: () => void;
  /** Active summaries in arrival order, used for the bot's latest visible step. */
  private readonly liveSteps = new Map<string, string>();
  /** Ephemeral structured live work (steps, thinking, streaming reply) per working thread. */
  private readonly liveWorkMap = new Map<string, LiveWork>();
  private readonly streamTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly streamLastSent = new Map<string, number>();

  private constructor(opts: OpenVaultOptions) {
    this.root = resolve(opts.root);
    if (opts.assistantExchange) {
      if (!opts.stateDir || !(opts.engine === "demo" || opts.engine instanceof DemoEngine)) {
        throw new Error("The exchange requires its own state and scripted agents.");
      }
      prepareExchange(this.root, opts.stateDir);
    }
    this.atomicExclusiveFs = opts.atomicExclusiveFs;
    checkVaultRootBeforeOpen(this.root, {
      ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
      ...(opts.newVault ? { newVault: true } : {}),
    });
    mkdirSync(this.root, { recursive: true });
    this.vaultId = ensureVaultId(this.root);
    this.stateDir = stateDirFor(this.vaultId, opts.stateDir);
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.spaceGuidePath = join(this.stateDir, "guides", "space-kit.md");
    this.chatAttachmentsDir = join(this.stateDir, "chat-attachments");
    this.syncSpaceGuide();
    this.clock = opts.clock ?? { now: () => new Date() };
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    this.settingsValue = loadSettings(this.stateDir, {
      name: this.root.split("/").filter(Boolean).pop() ?? "Vault",
      owner: process.env.USER ? capitalize(process.env.USER) : "Owner",
      tz,
      default_model: { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" },
    });
    this.db = openDb(join(this.stateDir, "vault.db"));
    ensureUsersMigrated(this.db, this.settingsValue.owner, this.clock.now().toISOString());
    this.legacyHumanUserId = legacyHumanUserId(this.db);
    this.appGrants = new AppGrants(this.db);
    this.vault = new Vault(this.root);
    this.layoutValue = this.loadLayout();
    const now = (): Date => this.clock.now();
    this.registry = new BotRegistry({ vault: this.vault, db: this.db, settings: () => this.settingsValue, layout: () => this.layoutValue });
    this.history = new PageHistory({
      root: this.root, db: this.db, dir: join(this.stateDir, "history"), now,
      ...(opts.log ? { log: opts.log } : {}),
    });
    this.searchIndex = new SearchIndex({
      root: this.root,
      db: this.db,
      exclude: (rel) => within(rel, this.layoutValue.hidden),
      ...(opts.searchIndex === false ? { enabled: false } : {}),
      ...(opts.log ? { log: opts.log } : {}),
    });
    this.homePins = new HomePins(this.db, this.root, () => this.layoutValue.hidden);
    this.files = new FileTracker({
      root: this.root, db: this.db, vault: this.vault, blobDir: join(this.stateDir, "seen"), now,
      attribute: (rel) => this.attribute(rel),
      defaultUserId: () => this.primaryOwnerId,
      activeUserIds: () => this.activeUsers().map((u) => u.id),
      ...(opts.log ? { log: opts.log } : {}),
      onTakeOverDeleted: (rec) => {
        const oldPath = this.history.findUniqueDeletedMove(rec.path, rec.hash, rec.size, rec.at);
        if (!oldPath) return undefined;
        const displaced = this.history.takeOverDeleted(oldPath, rec.path);
        return {
          oldPath,
          ...(displaced.length ? { afterCommit: () => { for (const h of displaced) this.history.dropBlob(h); } } : {}),
        };
      },
      hooks: [
        this.homePins.hook,
        {
          name: "history",
          onWrite: (rec) => {
            if (rec.tookOverFrom) return;
            this.history.record({
              path: rec.path,
              data: rec.data,
              hash: rec.hash,
              author: rec.author,
              at: rec.at,
              ...(rec.forceNewVersion ? { forceNew: true } : {}),
            });
          },
          onDelete: (rel, info) => { this.history.markDeleted(rel, info); },
          onMoved: (from, to) => this.history.moved(from, to),
          onMovedFolder: (from, to) => this.history.movedFolder(from, to),
        },
        {
          name: "search",
          onWrite: (rec) => this.searchIndex.upsertFromBuffer(rec.path, rec.hash, rec.data),
          onDelete: (rel) => this.searchIndex.remove(rel),
          onMoved: (from, to) => this.searchIndex.moved(from, to),
          onMovedFolder: (from, to) => this.searchIndex.movedFolder(from, to),
        },
      ],
    });
    const engine = opts.engine ?? "t3";
    this.engine = typeof engine === "object" ? engine
      : engine === "demo" ? new DemoEngine({ vaultRoot: this.root, file: join(this.stateDir, "demo-engine.json"), now: () => this.clock.now() })
      : new T3Engine({
        baseDir: join(this.stateDir, "t3"), vaultRoot: this.root, homes: opts.homes ?? defaultAgentHomes(),
        ...(opts.t3Port !== undefined ? { port: opts.t3Port } : {}),
        ...(opts.t3Host ? { host: opts.t3Host } : {}),
        ...(opts.t3Bin ? { bin: opts.t3Bin } : {}), ...(opts.log ? { log: opts.log } : {}),
      });
    this.conversations = new Conversations({
      db: this.db, engine: this.engine, registry: this.registry, root: this.root, stateDir: this.stateDir,
      settings: () => this.settingsValue, layout: () => this.layoutValue, now,
      onChange: (botId, t) => this.onThreadView(botId, t),
      defaultUserId: () => this.primaryOwnerId,
      users: () => this.activeUsers(),
    });
    this.runs = new RunRecorder({
      db: this.db,
      engine: this.engine,
      now,
      tz: () => this.settingsValue.tz,
      threadMeta: (threadId) => {
        const row = this.db.prepare("SELECT bot_id, origin FROM vault_threads WHERE thread_id = ?").get(threadId) as
          { bot_id: string; origin: string } | undefined;
        return row ? { botId: row.bot_id, origin: row.origin } : undefined;
      },
      onRecorded: (botId, threadId, origin) => {
        const scope = origin === "brief" ? { ownersOnly: true } as const : undefined;
        this.bus.publish("runs.changed", { bot_id: botId, thread_id: threadId }, scope);
        this.bus.publish("thread.updated", { bot_id: botId, thread_id: threadId }, scope);
      },
      vaultRoot: this.root,
      ...(opts.log ? { log: opts.log } : {}),
    });
    this.notes = new Notes({
      db: this.db, now, registry: this.registry, root: this.root, stateDir: this.stateDir,
      onChange: (n, changeOpts) => {
        const privateUserId = changeOpts?.privateTo
          ?? (n.status === "draft" || n.status === "unresolved" ? n.user_id : undefined);
        this.bus.publish(
          "annotation.updated",
          { annotation_id: n.annotation_id, path: n.path, status: n.status },
          privateUserId ? { userId: privateUserId } : undefined,
        );
      },
    });
    this.triggers = new Triggers({ db: this.db, registry: this.registry, conversations: this.conversations, now });
    this.signins = new SignIns(opts.homes ?? defaultAgentHomes(), () => this.bus.publish("agents.changed"), {
      ...(this.engine instanceof T3Engine ? { antigravity: this.engine.antigravityBridge() } : {}),
      onSignedIn: (provider) => {
        if (this.engine instanceof T3Engine) {
          void this.engine.refreshAfterSignIn(provider).then(() => {
            this.bus.publish("agents.changed");
            this.bus.publish("state.changed");
          });
        } else {
          this.bus.publish("agents.changed");
          this.bus.publish("state.changed");
        }
      },
    });
    this.watcher = opts.watcher === false ? undefined : opts.watcher ?? new FsWatcher(this.root);
    this.appServers = new AppServers({
      vaultRoot: this.root, logDir: join(this.stateDir, "apps"), now,
      ...(opts.appSandbox ? { sandbox: opts.appSandbox } : {}),
      // The server reads the vault through the data API with a token of its own, which lives
      // as long as the process.
      token: (app) => this.appSessions.open(app, `server:${app.root}`, { network: [], server: true }, this.clock.now(), 24 * 365).token,
      revoke: (token) => this.appSessions.revoke(token),
    });
    this.taskIndex = new TaskIndex({
      root: this.root,
      listFiles: () => this.vault.files({
        skipDir: (rel) => this.isTaskSkipped(rel),
        fileFilter: (name) => PAGE_EXT.test(name),
      }),
      skip: (rel) => this.isTaskSkipped(rel),
      ownerOf: (rel) => {
        const bot = this.registry.ownerOf(rel);
        return { id: bot.def.id, name: bot.def.name };
      },
      ownerVersion: () => this.registry.version,
    });
    this.captures = new Captures({
      vault: this.vault, db: this.db, layout: () => this.layoutValue, now: () => now().toISOString(),
      isDeleted: (path) => this.history.isActiveDeleted(path),
      before: (path) => {
        const external = this.files.touch(path, { forceNewVersion: true });
        if (external) this.onFileChange(external);
      },
      after: (path, data, user) => {
        const change = this.asActor(this.actorTag(user), () => this.files.touch(path, { forceNewVersion: true }));
        this.finishUserWrite(path, data, change, user.id);
      },
    });
    this.citations = new CitationIndex({
      root: this.root,
      listFiles: () => this.vault.files().map((f) => f.path),
    });
    this.spaceVersions = new SpaceVersions(this.stateDir, { now, ...(opts.log ? { log: opts.log } : {}) });
    this.spaceSnapshotMs = opts.spaceSnapshotMs ?? 10_000;
    this.morningBrief = new BriefWriter({
      db: this.db, engine: this.engine, conversations: this.conversations, now,
      settings: () => this.settingsValue,
      resetScheduleStamp: (stamp) => {
        const next = { ...this.settingsValue, brief_schedule_since: stamp };
        saveSettings(this.stateDir, next);
        this.settingsValue = next;
      },
      vaultBot: () => this.registry.vaultBot(),
      facts: (day, previous) => this.briefFacts(day, previous),
      changed: () => this.bus.publish("today.changed", {}, { ownersOnly: true }),
      written: () => this.push.scheduleCheck(),
    });
    this.push = new PushManager({
      db: this.db,
      now,
      origin: () => this.settingsValue.origin,
      counts: (userId, threads, asks, nowMs) => this.pushCounts(userId, threads, asks, nowMs),
      threads: (userId) => this.homeThreads(userId),
      openAsks: (threads) => this.conversations.openAsks(threads),
      brief: (userId) => this.settingsValue.brief?.enabled && this.getUser(userId)?.role === "owner"
        ? this.morningBrief.forPush() : undefined,
      botName: (botId) => this.registry.get(botId)?.def.name ?? botId,
      ...(opts.push?.allowedHosts ? { allowedHosts: opts.push.allowedHosts } : {}),
      ...(opts.push?.burstMs !== undefined ? { burstMs: opts.push.burstMs } : {}),
      ...(opts.push?.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.push.requestTimeoutMs } : {}),
    });
    this.assistants = new Assistants(this, opts.assistantExchange === true);
  }

  static async open(opts: OpenVaultOptions): Promise<VaultApp> {
    const app = new VaultApp(opts);
    app.registry.sync();
    const wasBaseline = app.files.isBaseline();
    app.scan();
    app.assistants.proposals.recoverAll();
    if (app.files.lastScanReadRoot) {
      rememberVaultRoot(app.db, app.root);
      if (!wasBaseline) {
        app.history.pruneUntracked();
        app.history.seedMissing();
        app.searchIndex.sync();
        const expired = app.pruneExpiredDeletedBatch();
        app.historyPrunePending = expired.more;
        app.history.pruneOrphans();
        app.files.pruneOrphanSeenBlobs();
      } else if (app.files.isEmpty()) {
        app.history.seedMissing();
        app.searchIndex.sync();
      }
    }
    app.lastHistoryPruneAt = app.clock.now().getTime();
    for (const bot of app.registry.list()) {
      const space = findSpace(app.root, bot);
      if (space && app.spaceVersions.list(bot.def.id).length === 0) {
        app.takeSpaceSnapshot(bot.def.id, bot.def.name);
      }
    }
    app.runs.prune();
    app.unsubscribeActivity = app.engine.onActivity?.((id, activity) => app.onEngineActivity(id, activity));
    app.unsubscribeLiveWork = app.engine.onLiveWork?.((id, work) => app.onEngineLiveWork(id, work));
    await app.engine.start();
    app.unsubscribeEngine = app.engine.onThread((t) => app.onEngineThread(t));
    await app.conversations.refreshAsks().catch(() => { /* best effort */ });
    app.runs.startCatchUp();
    if (app.morningBrief.forPush()) app.push.scheduleCheck();
    return app;
  }

  get primaryOwnerId(): string { return primaryOwnerId(this.db); }

  get settings(): VaultSettings { return this.settingsValue; }

  updateSettings(patch: Partial<VaultSettings>): VaultSettings {
    const prevOwner = this.settingsValue.owner;
    const next: VaultSettings = { ...this.settingsValue, ...patch };
    const previousBrief = this.settingsValue.brief;
    const briefChanged = patch.brief && (patch.brief.enabled !== previousBrief?.enabled || patch.brief.at !== previousBrief?.at);
    const zoneChanged = next.tz !== this.settingsValue.tz;
    if (briefChanged || (zoneChanged && next.brief?.enabled)) {
      next.brief_schedule_since = this.clock.now().toISOString();
    }
    if ("origin" in patch && patch.origin === undefined) delete next.origin;
    if ("t3_origin" in patch && patch.t3_origin === undefined) delete next.t3_origin;
    saveSettings(this.stateDir, next);
    this.settingsValue = next;
    if (patch.owner && this.settingsValue.owner !== prevOwner) {
      updateUserRow(this.db, this.primaryOwnerId, { name: this.settingsValue.owner });
      this.bus.publish("users.changed");
    }
    this.registry.sync();
    this.bus.publish("state.changed");
    if (zoneChanged) this.bus.publish("today.changed");
    else if (briefChanged) this.bus.publish("today.changed", {}, { ownersOnly: true });
    return this.settingsValue;
  }

  // ------------------------------------------------------------------ users (ADR 0014)

  onUserDisabled(fn: (userId: string) => void): () => void {
    this.userDisabledListeners.add(fn);
    return () => { this.userDisabledListeners.delete(fn); };
  }

  listUsers(): VaultUser[] {
    return dbListUsers(this.db);
  }

  activeUsers(): VaultUser[] {
    return dbActiveUsers(this.db);
  }

  getUser(id: string): VaultUser | undefined {
    return dbGetUser(this.db, id);
  }

  findUser(nameOrId: string): VaultUser | undefined {
    return findUserByNameOrId(this.db, nameOrId);
  }

  createUser(name: string, role: UserRole = "member"): VaultUser {
    const clean = name.trim().slice(0, 80);
    if (!clean) throw new BadRequest("name is required");
    if (role !== "owner" && role !== "member") throw new BadRequest("role must be owner or member");
    const nowIso = this.clock.now().toISOString();
    const user = createUserRow(this.db, { name: clean, role, nowIso });
    this.files.seedUserBaseline(user.id);
    this.conversations.seedUserReads(user.id, nowIso);
    this.bus.publish("users.changed");
    this.bus.publish("state.changed");
    return user;
  }

  updateUser(id: string, patch: { name?: string; role?: UserRole; disabled?: boolean }): VaultUser {
    const existing = this.getUser(id);
    if (!existing) throw new NotFound(`no user ${id}`);
    let nextName: string | undefined;
    if (patch.name !== undefined) {
      nextName = patch.name.trim().slice(0, 80);
      if (!nextName) throw new BadRequest("name is required");
    }
    if (patch.role !== undefined && patch.role !== "owner" && patch.role !== "member") {
      throw new BadRequest("role must be owner or member");
    }
    const dbPatch: { name?: string; role?: UserRole; disabled_at?: string | null } = {};
    if (nextName !== undefined) dbPatch.name = nextName;
    if (patch.role !== undefined) dbPatch.role = patch.role;
    if (patch.disabled !== undefined) {
      dbPatch.disabled_at = patch.disabled ? (existing.disabled_at ?? this.clock.now().toISOString()) : null;
    }
    let updated: VaultUser | undefined;
    try {
      updated = updateUserRow(this.db, id, dbPatch);
    } catch (err) {
      if (err instanceof LastOwnerError) throw new Conflict(err.message);
      throw err;
    }
    if (!updated) throw new NotFound(`no user ${id}`);
    if (existing.role === "owner" || updated.role === "owner") {
      const liveOwner = this.getUser(this.primaryOwnerId);
      if (liveOwner && liveOwner.name !== this.settingsValue.owner) {
        this.settingsValue = { ...this.settingsValue, owner: liveOwner.name };
        saveSettings(this.stateDir, this.settingsValue);
      }
    }
    if (!existing.disabled_at && updated.disabled_at) {
      const devs = this.db.prepare("SELECT device_id FROM vault_devices WHERE user_id = ?").all(id) as { device_id: string }[];
      for (const d of devs) this.appSessions.revokeDevice(d.device_id);
      for (const fn of this.userDisabledListeners) {
        try { fn(id); } catch { /* ignore */ }
      }
    }
    this.bus.publish("users.changed");
    this.bus.publish("state.changed");
    return updated;
  }

  /** Mint a one-time pairing link and direct URLs for the embedded T3 (ADR 0010). */
  async t3Links(threadId?: string): Promise<T3OpenLinks> {
    const origin = this.settingsValue.t3_origin;
    if (this.engine.kind !== "t3" || !origin) throw new NotFound("the agents' T3 is not configured");
    if (threadId !== undefined) this.requireThread(threadId);
    const openLinks = (this.engine as Partial<T3Engine>).openLinks;
    if (typeof openLinks !== "function") throw new NotFound("the agents' T3 is not configured");
    return openLinks.call(this.engine, origin, threadId);
  }

  demoMode(): boolean {
    return this.engine.kind === "demo";
  }

  /** Demo only: hold the agents PEERS_DEMO_STATES names. Returns warnings to print. */
  async applyDemoStates(value: string | undefined): Promise<string[]> {
    if (!value || !value.trim()) return [];
    if (!this.demoMode()) return ["PEERS_DEMO_STATES is ignored: the agents are not scripted."];
    const { holds, errors } = parseDemoStates(value);
    const warnings = [...errors];
    for (const hold of holds) {
      const bot = this.registry.byPath(hold.path);
      if (!bot || bot.archived) {
        warnings.push(`PEERS_DEMO_STATES: no active agent at "${hold.path}"`);
        continue;
      }
      const threadId = await this.conversations.hold(bot, hold.state);
      if (hold.state === "replied" || hold.state === "asks") {
        await this.runs.recordThread(threadId);
      }
    }
    this.bus.publish("bots.changed");
    this.bus.publish("today.changed");
    this.push.scheduleCheck();
    return warnings;
  }

  // ------------------------------------------------------------------ layout (ADR 0005)

  get layout(): Layout { return this.layoutValue; }

  /**
   * The vault's layout: `.peers/layout.json`, or on first open one suggested from what is on
   * disk (an empty folder starts as a PARA vault), written so the owner can see and edit it.
   */
  private loadLayout(): Layout {
    try {
      const existing = readLayout(this.root);
      if (existing) { this.layoutError = undefined; return existing; }
    } catch (err) {
      this.layoutError = `.peers/layout.json: ${err instanceof Error ? err.message : String(err)}`;
      return this.layoutValue ?? suggestLayout(this.root);
    }
    try {
      const visible = readdirSync(this.root).filter((n) => !n.startsWith("."));
      let layout: Layout;
      if (visible.length === 0) {
        for (const f of PARA_FOLDERS) this.ensureLayoutDir(f);
        layout = paraLayout();
      } else {
        layout = suggestLayout(this.root);
      }
      this.writeLayout(layout);
      this.layoutError = undefined;
      return layout;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      return this.layoutValue ?? emptyLayout();
    }
  }

  private ensureLayoutDir(name: string): void {
    const dir = join(this.root, name);
    try { mkdirSync(dir); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !statSync(dir).isDirectory()) throw err;
    }
  }

  private writeLayout(layout: Layout): void {
    this.ensureLayoutDir(".peers");
    writeJsonAtomic(layoutFile(this.root), layout);
  }

  updateLayout(raw: unknown): Layout {
    let layout: Layout;
    try { layout = validateLayout(raw); } catch (err) { throw new BadRequest(err instanceof Error ? err.message : String(err)); }
    this.writeLayout(layout);
    this.layoutValue = layout;
    this.layoutError = undefined;
    this.registry.sync();
    this.assistants.revalidate();
    this.searchIndex.sync();
    this.bus.publish("tree.changed");
    this.bus.publish("bots.changed");
    return layout;
  }

  /** Give a folder or page its own agent ("Give this folder an agent"). */
  addAgent(rel: string, userId = this.primaryOwnerId): Record<string, unknown> {
    const path = checkRead(this.root, rel);
    const abs = join(this.root, path);
    if (!existsSync(abs)) throw new NotFound(`no folder or page ${path}`);
    const isDir = statSync(abs).isDirectory();
    if (!isDir && !PAGE_EXT.test(path)) throw new BadRequest("only a folder or a page can have an agent");
    if (within(path, this.layoutValue.hidden)) throw new BadRequest(`${path} is hidden in this layout`);
    if (this.registry.byPath(path)) throw new Conflict(`${path} already has an agent`);
    const layout = { ...this.layoutValue, exclude: this.layoutValue.exclude.filter((p) => p !== path) };
    if (!this.registry.byPath(path)) layout.agents = [...layout.agents.filter((p) => p !== path), path];
    this.updateLayout(layout);
    const bot = this.registry.byPath(path);
    if (!bot) throw new Conflict(`${path} cannot have an agent (it is a folder's front page)`);
    return this.botDetail(bot.def.id, userId);
  }

  /** Copy the space kit guide into Peers' state folder when missing or outdated (ADR 0011). */
  private syncSpaceGuide(): void {
    const src = readFileSync(join(KIT_ROOT, "GUIDE.md"));
    let current: Buffer | undefined;
    try { current = readFileSync(this.spaceGuidePath); } catch { current = undefined; }
    if (current && current.equals(src)) return;
    mkdirSync(dirname(this.spaceGuidePath), { recursive: true, mode: 0o700 });
    writeFileSync(this.spaceGuidePath, src, { mode: 0o600 });
  }

  /** Give a folder or page agent its space: starter folder, triggers, and first conversation (ADR 0011). */
  async giveSpace(botId: string, actor?: VaultUser): Promise<{ space: { root: string; entry: string }; thread_id: string }> {
    const bot = this.requireBot(botId);
    let created;
    try {
      created = createSpace(this.root, bot, {
        isFolderTaken: (relFolder) => this.history.hasDeletedUnder(relFolder),
      });
    } catch (err) {
      if (err instanceof SpaceError) {
        throw err.status === 409 ? new Conflict(err.message) : new BadRequest(err.message);
      }
      throw err;
    }
    const tag = this.actorTag(actor);
    let snapshotN: number | null = null;
    let threadId: string;
    try {
      this.asActor(tag, () => {
        for (const rel of created.files) this.files.touch(rel);
      });
      this.registry.sync();
      const current = this.requireBot(botId);
      snapshotN = this.takeSpaceSnapshot(current.def.id, this.spaceSnapshotAuthor(actor));
      const speaker = actor ? { id: actor.id, name: actor.name } : undefined;
      const prompt = `Build your space from your notes. Read the guide at ${this.spaceGuidePath} first. Start with a status sentence, the three or four numbers that matter most, and what needs me. Name the notes behind every card.`;
      threadId = await this.conversations.start(
        current,
        speaker ? withContext(prompt, undefined, speaker) : prompt,
        { origin: "setup", title: "Build the space", ...(speaker ? { speaker } : {}) },
      );
    } catch (err) {
      rmSync(join(this.root, created.root), { recursive: true, force: true });
      for (const rel of created.files) {
        if (rel === created.root || rel.startsWith(`${created.root}/`)) continue;
        rmSync(join(this.root, rel), { force: true });
      }
      if (snapshotN !== null) {
        this.spaceVersions.removeVersion(bot.def.id, snapshotN);
      }
      this.spaceChecks.delete(`${created.root}\0${created.entry}`);
      this.asActor(tag, () => {
        for (const rel of created.files) this.files.touch(rel);
      });
      this.registry.sync();
      throw err;
    }
    const latest = this.requireBot(botId);
    const existing = latest.def.triggers ?? [];
    const existingIds = new Set(existing.map((t) => t.id));
    const additions: BotTrigger[] = [];
    if (!existingIds.has("space-notes")) {
      additions.push({
        id: "space-notes",
        kind: "file_change",
        path: "",
        prompt: SPACE_NOTES_PROMPT,
        enabled: true,
      });
    }
    if (!existingIds.has("space-weekly")) {
      additions.push({
        id: "space-weekly",
        kind: "schedule",
        every: "week",
        day: "mon",
        at: "08:00",
        fresh_thread: true,
        prompt: SPACE_WEEKLY_PROMPT,
        enabled: true,
      });
    }
    const updated = additions.length
      ? this.registry.update(latest.def.id, { triggers: [...existing, ...additions] })
      : latest;
    if (additions.length) this.assistants.revalidate();
    this.bus.publish("tree.changed");
    this.bus.publish("bots.changed", { bot_id: updated.def.id });
    this.bus.publish("today.changed");
    return { space: { root: created.root, entry: created.entry }, thread_id: threadId };
  }

  /** Take a folder's or page's agent away. Its conversations and memory are kept. */
  removeAgent(id: string): Record<string, unknown> {
    if (this.registry.lost.has(id)) {
      this.registry.removeLost(id);
      this.bus.publish("bots.changed", {});
      this.bus.publish("today.changed", {});
      return { ok: true };
    }
    const bot = this.requireBot(id);
    if (bot.kind === "vault") throw new BadRequest("the vault agent cannot be removed");
    const literal = this.layoutValue.agents.includes(bot.path);
    const layout = {
      ...this.layoutValue,
      agents: this.layoutValue.agents.filter((p) => p !== bot.path),
      exclude: literal ? this.layoutValue.exclude : [...this.layoutValue.exclude, bot.path],
    };
    this.updateLayout(layout);
    return { ok: true };
  }

  // ------------------------------------------------------------------ engine and files

  /** A conversation was started or changed: tell clients, and note which bots are working. */
  private onThreadView(botId: string, t: ThreadView): void {
    const scope = t.origin === "brief" ? { ownersOnly: true } as const : undefined;
    this.bus.publish("thread.updated", { bot_id: botId, thread_id: t.id, state: t.state, archived: t.archived }, scope);
    // A step can arrive before launch returns and the new conversation is linked to its bot.
    if (t.activity) this.onEngineActivity(t.id, t.activity);
    // A runtime approval is real. Brief failures belong in the owner's conversation and run log.
    this.push.observeThread(t.origin === "brief" && t.state === "failed" ? { ...t, state: "idle" } : t);
    if (t.state === "working") {
      const prev = this.lastActive.get(botId);
      const trigger = t.origin === "trigger" || (prev?.at === Number.POSITIVE_INFINITY && prev.trigger);
      this.lastActive.set(botId, { at: Number.POSITIVE_INFINITY, trigger });
    } else {
      this.push.scheduleCheck();
    }
  }

  private onEngineThread(t: EngineThread): void {
    if (t.archived || t.state !== "working") {
      this.onEngineActivity(t.id, undefined);
      this.onEngineLiveWork(t.id, undefined);
    }
    const view = this.conversations.onEngine(t);
    if (!view) return;
    const scope = view.origin === "brief" ? { ownersOnly: true } as const : undefined;
    // onThreadView has recorded a start; here a bot's last running conversation has ended.
    if (t.state !== "working" && this.lastActive.get(view.bot_id)?.at === Number.POSITIVE_INFINITY && !this.conversations.workingBots().has(view.bot_id)) {
      // A run ended: pick up what it changed even if the watcher missed it.
      this.scan();
      this.lastActive.set(view.bot_id, { at: this.clock.now().getTime(), trigger: this.lastActive.get(view.bot_id)!.trigger });
    }
    this.notes.onThread(t);
    this.bus.publish("bots.changed", { bot_id: view.bot_id }, scope);
    if (t.state !== "working") {
      this.recordFinishedRun(t);
      this.bus.publish("today.changed", {}, scope);
      this.push.scheduleCheck();
    }
    if (view.origin === "brief") void this.morningBrief.onThread(t);
  }

  private onEngineActivity(threadId: string, activity: string | undefined): void {
    if (this.liveSteps.get(threadId) === activity) return;
    const meta = this.conversations.metaOf(threadId);
    this.liveSteps.delete(threadId);
    if (!meta) return;
    const engineThread = this.engine.thread(threadId);
    if (activity && (engineThread?.archived || (engineThread?.state ?? "idle") !== "working")) return;
    if (activity) this.liveSteps.set(threadId, activity);
    const scope = meta.origin === "brief" ? { ownersOnly: true } as const : undefined;
    this.bus.publish("bot.activity", { bot_id: meta.bot_id, thread_id: threadId, activity: activity ?? null }, scope);
  }

  private clearStreamTimer(threadId: string): void {
    const timer = this.streamTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.streamTimers.delete(threadId);
    }
  }

  private onEngineLiveWork(threadId: string, work: LiveWork | undefined): void {
    const meta = this.conversations.metaOf(threadId);
    const engineThread = meta ? this.engine.thread(threadId) : undefined;
    if (!work || !meta || engineThread?.archived || (engineThread?.state ?? "idle") !== "working") {
      this.clearStreamTimer(threadId);
      this.streamLastSent.delete(threadId);
      const had = this.liveWorkMap.delete(threadId);
      if (had && meta) {
        const scope = meta.origin === "brief" ? { ownersOnly: true } as const : undefined;
        this.bus.publish("bot.stream", { bot_id: meta.bot_id, thread_id: threadId, live: null }, scope);
      }
      return;
    }
    const prev = this.liveWorkMap.get(threadId);
    const stepsChanged = !prev
      || prev.steps.length !== work.steps.length
      || prev.steps.some((s, i) => {
        const next = work.steps[i];
        return !next || s.id !== next.id || s.status !== next.status || s.summary !== next.summary;
      });
    this.liveWorkMap.set(threadId, work);
    const scope = meta.origin === "brief" ? { ownersOnly: true } as const : undefined;
    const now = Date.now();
    const elapsed = now - (this.streamLastSent.get(threadId) ?? 0);
    const STREAM_THROTTLE_MS = 120;
    if (stepsChanged || elapsed >= STREAM_THROTTLE_MS) {
      this.clearStreamTimer(threadId);
      this.streamLastSent.set(threadId, now);
      this.bus.publish("bot.stream", { bot_id: meta.bot_id, thread_id: threadId, live: work }, scope);
      return;
    }
    if (!this.streamTimers.has(threadId)) {
      const timer = setTimeout(() => {
        this.streamTimers.delete(threadId);
        const latest = this.liveWorkMap.get(threadId);
        const curMeta = this.conversations.metaOf(threadId);
        const curEng = curMeta ? this.engine.thread(threadId) : undefined;
        if (!latest || !curMeta || curEng?.archived || (curEng?.state ?? "idle") !== "working") return;
        this.streamLastSent.set(threadId, Date.now());
        const curScope = curMeta.origin === "brief" ? { ownersOnly: true } as const : undefined;
        this.bus.publish("bot.stream", { bot_id: curMeta.bot_id, thread_id: threadId, live: latest }, curScope);
      }, Math.max(10, STREAM_THROTTLE_MS - elapsed));
      timer.unref();
      this.streamTimers.set(threadId, timer);
    }
  }

  liveWorkFor(threadId: string, user?: VaultUser, preloaded?: ThreadView): LiveWork | undefined {
    const thread = preloaded ?? this.conversations.view(threadId, user?.id);
    if (!thread || thread.archived || thread.state !== "working") return undefined;
    if (thread.origin === "brief" && user && user.role !== "owner") return undefined;
    return this.liveWorkMap.get(threadId) ?? this.engine.liveWork?.(threadId);
  }

  private recordFinishedRun(t: EngineThread): void {
    if (t.state === "working") return;
    const doneAt = t.lastRunAt ?? (t.state === "failed" ? t.updatedAt : undefined);
    if (doneAt && this.recordedRunAt.get(t.id) !== doneAt) {
      this.recordedRunAt.set(t.id, doneAt);
      void this.runs.recordThread(t.id);
    }
  }

  /** Who most likely made a change: a bot that is working or just was, else someone outside. */
  private attribute(rel: string): Attribution {
    if (this.actingAuthor) return { author: this.actingAuthor, outsideScope: false };
    // An app server writes only in its app's data/ folder (ADR 0007).
    for (let i = rel.indexOf("/data/"); i > 0; i = rel.indexOf("/data/", i + 1)) {
      const folder = rel.slice(0, i);
      if (existsSync(join(this.root, folder, MANIFEST)) && this.appServers.status(folder).state === "running") {
        return { author: `app:${folder}`, outsideScope: false };
      }
    }
    const now = this.clock.now().getTime();
    const candidates = [...this.lastActive.entries()]
      .filter(([, a]) => a.at === Number.POSITIVE_INFINITY || now - a.at < ATTRIBUTION_MS)
      .map(([id, a]) => ({ bot: this.registry.get(id), trigger: a.trigger }))
      .filter((c): c is { bot: Bot; trigger: boolean } => !!c.bot);
    if (!candidates.length) return { author: "external", outsideScope: false };
    const isSource = within(rel, this.layoutValue.sources);
    const inScope = candidates.find((c) => this.registry.mayWrite(c.bot, rel));
    const pick = inScope ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!pick) return { author: "external", outsideScope: false };
    return { author: pick.bot.def.id, outsideScope: !inScope || isSource, ...(pick.trigger ? { viaTrigger: true } : {}) };
  }

  private onFileChange(c: FileChange): void {
    this.assistants?.revalidate(c.path);
    this.triggers.onChange(c);
    this.appServers.fileChanged(c.path);
    this.bus.publish("file.changed", { paths: [c.path], author: c.author, op: c.op });
    if (c.op === "delete" || c.created) this.bus.publish("tree.changed");
    const owner = this.registry.ownerOf(c.path);
    const space = findSpace(this.root, owner);
    if (space && c.path.startsWith(`${space.root}/`) && !c.path.startsWith(`${space.root}/data/`)) {
      const authorBot = this.registry.get(c.author);
      if (authorBot) this.scheduleSpaceSnapshot(owner.def.id, authorBot.def.name);
    }
    if (space || [...this.spaceChecks.values()].some((e) => e.fromPaths.includes(c.path))) {
      this.bus.publish("bots.changed", { bot_id: owner.def.id });
    }
    this.bus.publish("today.changed");
  }

  private scheduleSpaceSnapshot(botId: string, author: string): void {
    const prev = this.spaceTimers.get(botId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.spaceTimers.delete(botId);
      const n = this.takeSpaceSnapshot(botId, author);
      if (n !== null) this.bus.publish("bots.changed", { bot_id: botId });
    }, this.spaceSnapshotMs);
    timer.unref();
    this.spaceTimers.set(botId, timer);
  }

  private takeSpaceSnapshot(botId: string, author: string): number | null {
    return this.takeSpaceSnapshotWithStatus(botId, author).n;
  }

  private takeSpaceSnapshotWithStatus(botId: string, author: string): { n: number | null; unchanged: boolean; reason?: string } {
    const bot = this.registry.get(botId);
    if (!bot) return { n: null, unchanged: false, reason: "agent not found" };
    const space = findSpace(this.root, bot);
    if (!space) return { n: null, unchanged: false, reason: "agent has no space" };
    const check = this.checkSpaceCached(space);
    return this.spaceVersions.snapshotWithStatus(bot.def.id, this.root, space.root, { author, ok: check.ok });
  }

  /** Reconcile the disk with what Peers knows: outside edits, new and deleted files. */
  scan(): number {
    const baseline = this.files.isBaseline();
    const collected = baseline ? new Map<string, { data: Buffer; hash: string }>() : undefined;
    const changes = this.files.scan(collected ? { collectBaseline: collected } : undefined);
    if (baseline && !this.files.isEmpty()) {
      this.history.seedMissing(collected);
      this.searchIndex.sync(collected);
    }
    for (const c of changes) this.onFileChange(c);
    if (changes.length) this.bus.publish("tree.changed");
    return changes.length;
  }

  private syncRegistryOnWatch(): boolean {
    try {
      if (!statSync(this.root).isDirectory()) return false;
      this.registry.sync();
      return true;
    } catch (err) {
      // A late notification can outlast the root, even between the stat and the sync.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw err;
    }
  }

  private onWatch(rel: string): void {
    if (rel.startsWith(".peers/") || rel.endsWith(".bot.json")) {
      // The layout or an agent definition changed on disk (an editor, a sync, a bot).
      if (rel === ".peers/layout.json") {
        this.layoutValue = this.loadLayout();
        this.searchIndex.sync();
      }
      if (!this.syncRegistryOnWatch()) return;
      this.assistants.revalidate();
      this.bus.publish("bots.changed");
      this.bus.publish("tree.changed");
      return;
    }
    try {
      checkRead(this.root, rel);
    } catch (err) {
      if (err instanceof PolicyError) {
        try {
          const norm = normalize(rel);
          if (this.files.row(norm)) {
            const c = this.files.touch(norm);
            if (c) this.onFileChange(c);
          }
        } catch {
          /* invalid path */
        }
      }
      return;
    }
    let isFile = false;
    try { isFile = statSync(join(this.root, rel)).isFile(); } catch { isFile = false; }
    if (!isFile && !this.files.row(rel)) {
      // A folder appeared or vanished: maybe a new project or area.
      if (!this.syncRegistryOnWatch()) return;
      this.scan();
      this.bus.publish("tree.changed");
      this.bus.publish("bots.changed");
      return;
    }
    const c = this.files.touch(rel);
    if (c) this.onFileChange(c);
  }

  /** One dispatcher cycle: schedules, file triggers, daily history and run pruning, and non-blocking quiet-hours push checks (TECHNICAL.md §10, ADR 0020, ADR 0023, ADR 0024). */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let fired: number;
    try {
      fired = await this.triggers.tick();
      const nowMs = this.clock.now().getTime();
      if (this.historyPrunePending || nowMs - this.lastHistoryPruneAt >= HISTORY_PRUNE_INTERVAL_MS) {
        const { removed, more } = this.pruneExpiredDeletedBatch();
        this.historyPrunePending = more;
        if (!more) this.lastHistoryPruneAt = nowMs;
        if (removed > 0) this.bus.publish("tree.changed");
      }
      this.push.tick();
      this.assistants.store.prune();
      this.runs.maybePruneDaily();
    } finally {
      this.ticking = false;
    }
    if (this.settingsValue.brief?.enabled) await this.morningBrief.tick();
    return fired;
  }

  /** Listen for outside edits (also used alone by tests, which drive ticks themselves). */
  startWatching(): void {
    this.watcher?.start((rel) => this.onWatch(rel));
  }

  start(intervalMs = 1000): void {
    this.startWatching();
    let rounds = 0;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => console.error("vault tick failed:", err));
      // A periodic scan catches anything the watcher missed (network drives, sleep).
      if (++rounds % 60 === 0) this.scan();
    }, intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const t of this.spaceTimers.values()) clearTimeout(t);
    this.spaceTimers.clear();
    this.watcher?.stop();
    this.unsubscribeEngine?.();
    this.unsubscribeActivity?.();
    this.unsubscribeLiveWork?.();
    this.liveSteps.clear();
    for (const timer of this.streamTimers.values()) clearTimeout(timer);
    this.streamTimers.clear();
    this.streamLastSent.clear();
    this.liveWorkMap.clear();
    await this.morningBrief.stop();
    await this.runs.stop();
    await this.push.stop();
    this.signins.stop();
    await this.appServers.stopAll();
    await this.engine.stop();
    this.db.close();
  }

  // ------------------------------------------------------------------ bots

  botStatus(
    bot: Bot,
    userId = this.primaryOwnerId,
    coming?: ReturnType<Triggers["coming"]>,
    preloaded?: {
      visibleThreads?: ThreadView[];
      openAsks?: OpenAsk[];
      nextRun?: ReturnType<Triggers["coming"]>[number];
    },
  ): Record<string, unknown> {
    const visibleThreads = preloaded?.visibleThreads ?? this.conversations.list(bot.def.id, {}, userId);
    const threads = visibleThreads.filter((t) => t.origin !== "brief");
    const next = preloaded && "nextRun" in preloaded
      ? preloaded.nextRun
      : (coming ?? this.triggers.coming(1, bot)).find((c) => c.bot_id === bot.def.id);
    const latest = threads[0];
    const activityAt = (t: ThreadView): string => t.last_run_at ?? t.updated_at;
    let recent: ThreadView | undefined;
    let recentMs = -1;
    for (const t of threads) {
      const ms = Date.parse(activityAt(t)) || 0;
      if (!recent || ms > recentMs) {
        recent = t;
        recentMs = ms;
      }
    }
    const lastActive = recent ? activityAt(recent) : undefined;
    const lastLine = recent
      ? (recent.title.length > 80 ? `${recent.title.slice(0, 79).trimEnd()}…` : recent.title)
      : undefined;
    const space = findSpace(this.root, bot);
    const spaceSummary = space ? {
      ...this.spaceSummary(space),
      latest_version: this.spaceVersions.latestNumber(bot.def.id),
    } : undefined;
    const openAsks = preloaded?.openAsks ?? this.conversations.openAsksFor(bot.def.id, visibleThreads);
    let threadState: "working" | "waiting" | "idle" = "idle";
    for (const t of visibleThreads) {
      if (t.state === "working") { threadState = "working"; break; }
      if (t.state === "waiting") threadState = "waiting";
    }
    const active = new Map<string, { thread_id: string; state: "working" | "waiting"; activity?: string }>();
    for (let i = visibleThreads.length - 1; i >= 0; i--) {
      const t = visibleThreads[i]!;
      if (t.state === "working" || t.state === "waiting") {
        active.set(t.id, {
          thread_id: t.id, state: t.state, ...(t.activity ? { activity: t.activity } : {}),
        });
      }
    }
    if (active.size > 0 && this.liveSteps.size > 0) {
      for (const threadId of this.liveSteps.keys()) {
        const thread = active.get(threadId);
        if (!thread) continue;
        active.delete(threadId);
        active.set(threadId, thread);
      }
    }
    const activeThreads = bot.def.paused || bot.archived ? [] : [...active.values()];
    const activity = activeThreads.findLast((thread) => thread.activity)?.activity;
    let unread = 0;
    for (const t of threads) if (t.unread) unread++;
    return {
      id: bot.def.id,
      name: bot.def.name,
      color: bot.def.color ?? "teal",
      kind: bot.kind,
      path: bot.path,
      ...(bot.front ? { front: bot.front } : {}),
      archived: bot.archived,
      paused: !!bot.def.paused,
      needs_review: !!bot.def.needs_review,
      state: bot.def.paused || bot.archived ? "paused" : threadState,
      ...(activity ? { activity } : {}),
      ...(activeThreads.length ? { active_threads: activeThreads } : {}),
      unread,
      open_asks: openAsks.length,
      ...(openAsks[0] ? { ask_question: openAsks[0].question } : {}),
      conversations: threads.length,
      last_error: latest?.state === "failed" ? latest.error ?? "the last run failed" : undefined,
      next_run: next ? { at: next.at, label: next.label, tz: next.tz } : undefined,
      ...(recent ? { last_active: lastActive, last_line: lastLine } : {}),
      ...(spaceSummary ? { space: spaceSummary } : {}),
      model: { ...this.settingsValue.default_model, ...(bot.def.model ?? {}) },
    };
  }

  /** Build status for every readable bot using one batch thread query and one ask pass. */
  botStatusesFor(
    bots: readonly Bot[],
    userId = this.primaryOwnerId,
    opts?: {
      allThreads?: readonly ThreadView[];
      coming?: ReturnType<Triggers["coming"]>;
    },
  ): Record<string, unknown>[] {
    const allThreads = opts?.allThreads ?? this.conversations.all(userId);
    const byBot = new Map<string, ThreadView[]>();
    for (const t of allThreads) {
      if (t.archived) continue;
      let list = byBot.get(t.bot_id);
      if (!list) {
        list = [];
        byBot.set(t.bot_id, list);
      }
      list.push(t);
    }
    for (const list of byBot.values()) {
      list.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    }
    const asksByBot = new Map<string, OpenAsk[]>();
    for (const a of this.conversations.openAsks(allThreads)) {
      let list = asksByBot.get(a.bot_id);
      if (!list) {
        list = [];
        asksByBot.set(a.bot_id, list);
      }
      list.push(a);
    }
    const coming = opts?.coming ?? this.triggers.coming(Infinity);
    const nextByBot = new Map<string, ReturnType<Triggers["coming"]>[number]>();
    for (const c of coming) {
      if (!nextByBot.has(c.bot_id)) nextByBot.set(c.bot_id, c);
    }
    return bots.map((b) => this.botStatus(b, userId, coming, {
      visibleThreads: byBot.get(b.def.id) ?? [],
      openAsks: asksByBot.get(b.def.id) ?? [],
      nextRun: nextByBot.get(b.def.id),
    }));
  }

  private spaceFileMeta(rel: string): { exists: boolean; hash?: string; time?: string; stamp?: string } {
    let safe: string;
    try { safe = checkRead(this.root, rel); } catch { return { exists: false }; }
    const abs = join(this.root, safe);
    let st;
    try { st = statSync(abs); } catch { return { exists: false }; }
    if (!st.isFile()) return { exists: false };
    // A sync tool can restore the original mtime after changing the bytes.
    // Invalidate the cached report even on a same-length, backdated edit.
    const stamp = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
    const row = this.files.row(safe);
    if (row && row.size === st.size && row.mtime_ms === st.mtimeMs) {
      return { exists: true, hash: row.hash, time: row.updated_at, stamp };
    }
    try {
      const read = readVaultFileNoFollow(this.root, safe, { maxBytes: MAX_FILE_BYTES });
      if (!read) return { exists: true, stamp };
      const hash = sha256(read.data);
      const time = row && row.hash === hash ? row.updated_at : new Date(st.mtimeMs).toISOString();
      return { exists: true, hash, time, stamp };
    } catch {
      return { exists: false };
    }
  }

  private checkSpaceCached(space: { root: string; entry: string }): SpaceCheck {
    const manifestRel = `${space.root}/${MANIFEST}`;
    let manifestHash = "missing";
    let reads: string[] = [];
    try {
      checkRead(this.root, manifestRel);
      const manifest = readManifest(this.root, space.root);
      manifestHash = sha256(JSON.stringify(manifest));
      reads = manifest.reads ?? [];
    } catch {
      // Unreadable manifest yields empty reads.
    }
    const allowed = (p: string) => !within(p, this.layoutValue.hidden) && canRead({ root: space.root, reads }, p);
    const tokenOf = (rel: string): string => {
      const m = this.spaceFileMeta(rel);
      return m.exists ? `1:${m.hash ?? ""}:${m.time ?? ""}:${m.stamp}` : "0";
    };
    const entryToken = tokenOf(space.entry);
    const cacheId = `${space.root}\0${space.entry}`;
    const keyFor = (fromPaths: string[]): string =>
      JSON.stringify([manifestHash, entryToken, fromPaths.map(p => [p, allowed(p) ? tokenOf(p) : "denied"])]);

    const cached = this.spaceChecks.get(cacheId);
    if (cached && keyFor(cached.fromPaths) === cached.key) {
      return cached.check;
    }

    const check = checkSpace(this.root, space, {
      canRead: allowed,
      updatedAt: (p) => this.spaceFileMeta(p).time,
    });
    const pathSet = new Set<string>();
    for (const card of check.cards) {
      for (const entry of card.from) {
        const w = watchableFromPath(entry);
        if (w) pathSet.add(w);
      }
    }
    const fromPaths = [...pathSet].sort();
    this.spaceChecks.set(cacheId, { key: keyFor(fromPaths), fromPaths, check });
    return check;
  }

  private spaceSummary(space: { root: string; entry: string }, check = this.checkSpaceCached(space)): Record<string, unknown> {
    return {
      root: space.root,
      entry: space.entry,
      ok: check.ok,
      problems: check.problems.length,
      stale: check.cards.filter((c) => c.stale).length,
      ...(check.status ? { status: check.status } : {}),
      ...(check.built_at ? { built_at: check.built_at } : {}),
    };
  }

  /** Full space check report for an agent, or 404 when it has no space (ADR 0011). */
  spaceReport(botId: string): { space: Record<string, unknown>; check: SpaceCheck } {
    const bot = this.requireBot(botId);
    const space = findSpace(this.root, bot);
    if (!space) throw new NotFound(`${bot.def.name} has no space`);
    const check = this.checkSpaceCached(space);
    return { space: this.spaceSummary(space, check), check };
  }

  /** Kept versions of an agent's space, newest first (ADR 0011). */
  listSpaceVersions(botId: string): { versions: SpaceVersionInfo[] } {
    const bot = this.requireBot(botId);
    const space = findSpace(this.root, bot);
    if (!space) throw new NotFound(`${bot.def.name} has no space`);
    return { versions: this.spaceVersions.list(bot.def.id) };
  }

  /** Restore version `n` of an agent's space as a user change and snapshot it (ADR 0011). */
  restoreSpaceVersion(botId: string, n: number, actor?: VaultUser): {
    n: number | null;
    versions: SpaceVersionInfo[];
    space: Record<string, unknown>;
    check: SpaceCheck;
  } {
    const bot = this.requireBot(botId);
    const space = findSpace(this.root, bot);
    if (!space) throw new NotFound(`${bot.def.name} has no space`);
    if (!Number.isInteger(n) || n <= 0) throw new BadRequest("version number n is required");
    if (!this.spaceVersions.has(bot.def.id, n)) throw new NotFound(`no version ${n}`);
    const pending = this.spaceTimers.get(bot.def.id);
    if (pending) {
      clearTimeout(pending);
      this.spaceTimers.delete(bot.def.id);
    }
    const snapAuthor = this.spaceSnapshotAuthor(actor);
    const tag = this.actorTag(actor);
    const savedCurrent = this.takeSpaceSnapshotWithStatus(bot.def.id, snapAuthor);
    if (savedCurrent.n === null) {
      const latestHash = this.spaceVersions.latestHash(bot.def.id);
      if (!savedCurrent.unchanged || !latestHash || latestHash !== spaceHash(this.root, space.root)) {
        throw new BadRequest(
          savedCurrent.reason
            ? `Could not save the current version before restoring: ${savedCurrent.reason}`
            : "Could not save the current version before restoring",
        );
      }
    }
    let restored: { files: string[] };
    try {
      restored = this.spaceVersions.restore(bot.def.id, n, this.root, space.root);
    } catch (err) {
      if (err instanceof SpaceError) {
        if (err.status === 404) throw new NotFound(err.message);
        throw err.status === 409 ? new Conflict(err.message) : new BadRequest(err.message);
      }
      throw err;
    }
    this.asActor(tag, () => {
      for (const rel of restored.files) this.files.touch(rel);
    });
    const check = this.checkSpaceCached(space);
    const nextN = this.spaceVersions.snapshot(bot.def.id, this.root, space.root, { author: snapAuthor, ok: check.ok });
    this.bus.publish("file.changed", {
      paths: restored.files.length ? restored.files : [space.entry],
      author: tag,
      op: "write",
    });
    this.bus.publish("tree.changed");
    this.bus.publish("bots.changed", { bot_id: bot.def.id });
    this.bus.publish("today.changed");
    return {
      n: nextN,
      versions: this.spaceVersions.list(bot.def.id),
      space: this.spaceSummary(space, check),
      check,
    };
  }

  /** Include the context that changes what a trigger means, even when its JSON stays the same (#5). */
  private definitionVersion(bot: Bot, def: unknown = bot.def): string {
    return sha256(JSON.stringify([validateDef(def), bot.kind, bot.path, bot.archived, this.settingsValue.tz]));
  }

  botDetail(id: string, userId = this.primaryOwnerId) {
    const bot = this.requireBot(id);
    const viewer = this.getUser(userId);
    const upcoming = this.triggers.coming(Infinity, bot);
    return {
      ...this.botStatus(bot, userId, upcoming), def: bot.def, write_scope: bot.def.write_scope ?? "folder", writable: this.registry.writable(bot),
      schedule: { tz: this.settingsValue.tz, next: upcoming.map(({ trigger_id, at }) => ({ trigger_id, at })) },
      ...(viewer?.role === "owner" && !viewer.disabled_at ? { version: this.definitionVersion(bot) } : {}),
    };
  }

  requireBot(id: string): Bot {
    const bot = this.registry.get(id);
    if (!bot) throw new NotFound(`no agent ${id}`);
    return bot;
  }

  /**
   * Whether `user` may read `botId`'s conversations, runs, and usage (ADR 0014, ADR 0023).
   * Conversation routes and run/usage routes share this single check. Under ADR 0014, every
   * active user sees every agent's conversations.
   */
  canReadBot(user: VaultUser, botId: string): boolean {
    return !user.disabled_at && !!this.registry.get(botId);
  }

  requireReadableBot(id: string, user?: VaultUser): Bot {
    const bot = this.requireBot(id);
    if (user && !this.canReadBot(user, bot.def.id)) {
      throw new Forbidden(`you cannot read ${bot.def.name}'s conversations`);
    }
    return bot;
  }

  readableBots(user?: VaultUser): Bot[] {
    const bots = this.registry.list();
    return user ? bots.filter((b) => this.canReadBot(user, b.def.id)) : bots;
  }

  requireThread(id: string, userId = this.primaryOwnerId): ThreadView {
    const t = this.conversations.view(id, userId);
    if (!t) throw new NotFound(`no conversation ${id}`);
    return t;
  }

  /** Conversation messages enriched with stored run summaries for agent replies (ADR 0023). */
  async threadMessages(threadId: string): Promise<DisplayMessage[]> {
    await this.runs.waitIfRecording(threadId, 200);
    const msgs = await this.conversations.messages(threadId);
    let stored: StoredRun[];
    try {
      stored = this.runs.forThread(threadId);
    } catch {
      return msgs;
    }
    const { messages: enriched, missingRun } = pairRunsToMessages(msgs, stored);

    const thread = this.conversations.view(threadId);
    if (missingRun && thread && thread.state !== "working") {
      void this.runs.recordOnLoad(threadId);
    }
    return enriched;
  }

  botRuns(botId: string, limit: number, user?: VaultUser): StoredRun[] {
    const bot = this.requireReadableBot(botId, user);
    return this.runs.listForBot(bot.def.id, limit, !user || user.role === "owner");
  }

  runDetail(runId: string, user?: VaultUser): { run: StoredRun; steps: StoredRunStep[]; steps_pruned: boolean } {
    const detail = this.runs.get(runId);
    if (!detail) throw new NotFound(`no run ${runId}`);
    if (detail.run.origin === "brief" && user && user.role !== "owner") throw new NotFound(`no run ${runId}`);
    if (user && this.registry.get(detail.run.bot_id) && !this.canReadBot(user, detail.run.bot_id)) {
      throw new Forbidden("you cannot read this agent's runs");
    }
    return detail;
  }

  botUsage(botId: string, user?: VaultUser): BotUsageReport {
    const bot = this.requireReadableBot(botId, user);
    return this.runs.usageForBot(bot.def.id, !user || user.role === "owner");
  }

  vaultUsage(user?: VaultUser): VaultUsageReport {
    const visible = this.readableBots(user);
    const active = visible.filter((b) => !b.archived).map((b) => ({ id: b.def.id, name: b.def.name }));
    const archivedWithRuns = visible.filter((b) => b.archived && this.runs.listForBot(b.def.id, 1).length > 0)
      .map((b) => ({ id: b.def.id, name: b.def.name }));
    return this.runs.usageByAgent([...active, ...archivedWithRuns], !user || user.role === "owner");
  }

  updateBot(id: string, change: Partial<BotDef> & { if_version?: string }, userId = this.primaryOwnerId): Record<string, unknown> {
    const bot = this.requireBot(id);
    const { if_version, ...patch } = change;
    const confirming = patch.needs_review === false;
    const viewer = this.getUser(userId);
    if (viewer?.role !== "owner" || viewer.disabled_at) throw new Forbidden("Only an owner can change these settings.");
    if (confirming && Object.keys(patch).length !== 1) {
      throw new BadRequest("Save changes separately before confirming.");
    }
    const stale = new Conflict("The agent settings changed. Check the latest version and try again.");
    const current = this.definitionVersion(bot);
    if (confirming && !bot.def.needs_review) throw stale;
    if ((confirming || if_version !== undefined) && if_version !== current) throw stale;
    // Even a single-field patch rewrites the entire file. Check for a pending sync first.
    let diskVersion: string;
    try {
      diskVersion = this.definitionVersion(bot, JSON.parse(readFileSync(this.registry.defFile(id), "utf8")));
    } catch {
      throw stale;
    }
    if (diskVersion !== current) throw stale;
    try {
      this.registry.update(bot.def.id, patch);
    } catch (err) {
      throw new BadRequest(err instanceof Error ? err.message : String(err));
    }
    this.assistants.revalidate();
    this.bus.publish("bots.changed", { bot_id: id });
    return this.botDetail(id, userId);
  }

  async runNow(id: string, actor?: VaultUser): Promise<string> {
    const bot = this.requireBot(id);
    if (bot.def.paused || bot.archived) throw new Conflict(`${bot.def.name} is paused`);
    const speaker = actor ? { id: actor.id, name: actor.name } : undefined;
    const prompt = "Manual run: look over your folder and do whatever is most useful now. Tell me briefly what you did.";
    return this.conversations.start(bot,
      speaker ? withContext(prompt, undefined, speaker) : prompt,
      { origin: "manual", title: "Manual run", ...(speaker ? { speaker } : {}) });
  }

  saveChatAttachment(data: Buffer, rawName: string, rawMime?: string): { id: string; name: string; mime: string; size: number; url: string } {
    if (!data.length) throw new BadRequest("attachment is empty");
    if (data.length > 10 * 1024 * 1024) throw new HttpError(413, "attachment larger than 10 MB");
    const safeName = rawName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "-").replace(/^\.+/, "").trim().slice(0, 120) || "attachment.bin";
    const ext = extname(safeName);
    const mimeByExt: Record<string, string> = {
      ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
      ".pdf": "application/pdf", ".md": "text/markdown; charset=utf-8", ".markdown": "text/markdown; charset=utf-8",
      ".org": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".csv": "text/csv; charset=utf-8",
      ".json": "application/json; charset=utf-8", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
      ".wav": "audio/wav", ".ogg": "audio/ogg", ".webm": "audio/webm",
    };
    const inferred = mimeByExt[ext];
    const cleanRawMime = (rawMime ?? "").split(";")[0]!.trim().toLowerCase();
    const allowedMime = inferred ?? (
      ["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "text/plain", "text/markdown", "text/csv", "application/json", "audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg", "audio/webm"].includes(cleanRawMime)
        ? cleanRawMime
        : undefined
    );
    if (!allowedMime) throw new BadRequest("unsupported attachment type");
    const finalExt = ext || (
      allowedMime === "image/png" ? ".png"
        : allowedMime === "image/jpeg" ? ".jpg"
        : allowedMime === "image/webp" ? ".webp"
        : allowedMime === "image/gif" ? ".gif"
        : allowedMime === "application/pdf" ? ".pdf"
        : ".txt"
    );
    const finalName = ext ? safeName : `${safeName}${finalExt}`;
    const id = `chat-${sha256(Buffer.concat([Buffer.from(finalName), data])).slice(0, 20)}`;
    mkdirSync(this.chatAttachmentsDir, { recursive: true, mode: 0o700 });
    const fileName = `${id}-${finalName}`;
    const filePath = join(this.chatAttachmentsDir, fileName);
    const metaPath = join(this.chatAttachmentsDir, `${id}.meta.json`);
    if (!existsSync(filePath)) writeFileSync(filePath, data, { mode: 0o600 });
    writeJsonAtomic(metaPath, { id, name: finalName, mime: allowedMime, size: data.length, file: fileName });
    return { id, name: finalName, mime: allowedMime, size: data.length, url: `/api/chat/attachments/${id}` };
  }

  getChatAttachment(id: string): { id: string; name: string; mime: string; size: number; path: string; data: Buffer } | undefined {
    if (!/^chat-[a-f0-9]{20}$/.test(id)) return undefined;
    const metaPath = join(this.chatAttachmentsDir, `${id}.meta.json`);
    if (!existsSync(metaPath)) return undefined;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { id: string; name: string; mime: string; size: number; file: string };
      if (!meta.file || meta.file.includes("/") || meta.file.includes("\\") || meta.file.includes("..")) return undefined;
      const abs = join(this.chatAttachmentsDir, meta.file);
      if (!existsSync(abs)) return undefined;
      return { id: meta.id, name: meta.name, mime: meta.mime, size: meta.size, path: abs, data: readFileSync(abs) };
    } catch {
      return undefined;
    }
  }

  async send(args: {
    botId: string; threadId?: string; text: string; context?: { path?: string; selection?: string; attachment_ids?: string[] };
    model?: BotModel; askMessageId?: string; actor?: VaultUser; clientKey?: string; beforeDispatch?: () => void;
  }) {
    const bot = this.requireReadableBot(args.botId, args.actor);
    if (bot.archived) throw new Conflict(`${bot.def.name} is archived; restore it to talk to it`);
    const resolvedAttachments: ChatAttachmentRef[] = [];
    if (args.context?.attachment_ids?.length) {
      for (const rawId of args.context.attachment_ids.slice(0, 6)) {
        const att = this.getChatAttachment(String(rawId));
        if (!att) throw new BadRequest(`unknown attachment ${rawId}`);
        resolvedAttachments.push({ id: att.id, name: att.name, mime: att.mime, size: att.size, path: att.path });
      }
    }
    const text = args.text.trim() || (resolvedAttachments.length ? "Please review the attached file(s)." : "");
    if (!text) throw new BadRequest("message is empty");
    if (text.length > 20000) throw new HttpError(413, "message is too long");
    if (args.askMessageId && !args.threadId) throw new BadRequest("ask_message_id requires thread_id");
    if (args.askMessageId && (text !== args.text || args.model || args.context?.path || args.context?.selection || resolvedAttachments.length)) {
      throw new BadRequest("Send just the selected answer.");
    }
    if (args.threadId) {
      const t = this.requireThread(args.threadId, args.actor?.id);
      if (t.bot_id !== bot.def.id) throw new BadRequest("that conversation belongs to another agent");
    }
    const context = (args.context?.path || args.context?.selection || resolvedAttachments.length) ? {
      ...(args.context?.path ? { path: checkRead(this.root, args.context.path) } : {}),
      ...(args.context?.selection ? { selection: args.context.selection.slice(0, 4000) } : {}),
      ...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
    } : undefined;
    try {
      return await this.conversations.fromOwner({
        botId: bot.def.id,
        ...(args.threadId ? { threadId: args.threadId } : {}),
        text,
        ...(context ? { context } : {}),
        ...(args.model ? { model: args.model } : {}),
        ...(args.askMessageId ? { askMessageId: args.askMessageId, clientKey: args.clientKey, beforeDispatch: args.beforeDispatch } : {}),
        ...(args.actor ? { speaker: { id: args.actor.id, name: args.actor.name } } : {}),
      });
    } catch (err) {
      if (err instanceof AskConflictError) throw new Conflict(err.message);
      if (args.askMessageId && err instanceof T3Refusal) throw new HttpError(422, "Answer not sent. Review the question before trying again.");
      throw err;
    }
  }

  private memorySnapshot(id: string) {
    const path = this.registry.memoryPath(this.requireBot(id));
    let read;
    try {
      read = readVaultFileNoFollow(this.root, path, { maxBytes: MAX_FILE_BYTES });
      if (!read) throw new HttpError(413, "Memory is too large to open here.");
    } catch (err) {
      if (err instanceof PolicyError) throw new Forbidden("This memory file is unavailable.");
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || existsSync(join(this.root, path))) throw err;
    }
    const version = sha256(JSON.stringify([path, read ? sha256(read.data) : null]));
    return { path, text: read?.data.toString("utf8") ?? "", version, mode: read ? read.stat.mode & 0o777 : undefined };
  }

  memory(id: string, userId = this.primaryOwnerId) {
    const viewer = this.getUser(userId);
    const { path, text, version } = this.memorySnapshot(id);
    return { path, text, ...(viewer?.role === "owner" && !viewer.disabled_at ? { version } : {}) };
  }

  saveMemory(id: string, text: string, version: string, userId = this.primaryOwnerId) {
    const viewer = this.getUser(userId);
    if (viewer?.role !== "owner" || viewer.disabled_at) throw new Forbidden("Only an owner can edit memory.");
    if (text.length > 200_000) throw new HttpError(413, "memory is too long");
    const stale = new Conflict("Memory changed. Review the saved text before trying again.");
    const current = this.memorySnapshot(id);
    if (current.version !== version) throw stale;
    const file = join(this.root, current.path);
    if (current.mode === undefined) {
      mkdirSync(dirname(file), { recursive: true });
      try {
        writeFileAtomicExclusive(file, Buffer.from(text));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw stale;
        throw err;
      }
    } else {
      // The agent and the vault sync can write independently of this server.
      const tmp = `${file}.${randomBytes(4).toString("hex")}.peers-tmp`;
      const fd = openSync(tmp, "wx", current.mode);
      try {
        try { writeFileSync(fd, text); } finally { closeSync(fd); }
        chmodSync(tmp, current.mode);
        const latest = this.memorySnapshot(id);
        if (latest.version !== version || latest.mode !== current.mode) throw stale;
        // Replacing by rename must still respect a read-only memory file.
        accessSync(file, constants.W_OK);
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw stale;
        throw err;
      }
    }
    this.bus.publish("bots.changed", { bot_id: id });
    return this.memory(id, userId);
  }

  // ------------------------------------------------------------------ files

  private isTaskSkipped(rel: string): boolean {
    const arch = this.layoutValue.archive;
    return (!!arch && (rel === arch || rel.startsWith(`${arch}/`) || within(rel, [arch]))) ||
      within(rel, this.layoutValue.hidden) ||
      within(rel, this.layoutValue.readonly);
  }

  private visibleFiles(): { path: string; size: number; mtime: number }[] {
    const hidden = this.layoutValue.hidden;
    return this.vault.files({ skipDir: (rel) => within(rel, hidden) }).filter((f) => !within(f.path, hidden));
  }

  /**
   * The tree as the client shows it: hidden parts left out, and for each path its agent,
   * each folder's front page, and what is read-only.
   */
  treeView(): Record<string, unknown> {
    const layout = this.layoutValue;
    const rawTree = this.vault.tree({ skipDir: (rel) => within(rel, layout.hidden) });
    const owners: Record<string, string> = {};
    for (const b of this.registry.list()) {
      if (b.path && !within(b.path, layout.hidden)) owners[b.path] = b.def.id;
    }
    const fronts: Record<string, string> = {};
    const apps: string[] = [];
    const spaceApps: string[] = [];
    const readonly: string[] = [];
    const sources: string[] = [];
    const hasHidden = layout.hidden.length > 0;
    const hasReadonly = layout.readonly.length > 0;
    const hasSources = layout.sources.length > 0;

    const visit = (n: TreeNode, parentReadonly: boolean, parentSource: boolean): TreeNode => {
      const rawChildren = n.children;
      if (!rawChildren) return { ...n };
      const kept: TreeNode[] = [];
      for (const c of rawChildren) {
        if (hasHidden && within(c.path, layout.hidden)) continue;
        const cReadonly = parentReadonly || (hasReadonly && within(c.path, layout.readonly));
        const cSource = parentSource || (hasSources && within(c.path, layout.sources));
        if (cReadonly && !parentReadonly) readonly.push(c.path);
        if (cSource && !parentSource) sources.push(c.path);
        if (c.type === "dir") {
          const dirChildren = c.children ?? [];
          let hasManifest = false;
          const fileNames: string[] = [];
          for (const gc of dirChildren) {
            if (gc.type === "file") {
              if (gc.name === MANIFEST) hasManifest = true;
              fileNames.push(gc.name);
            }
          }
          // An app folder opens its app (ADR 0006); any other folder its front page.
          const app = hasManifest ? appListing(this.root, c.path) : undefined;
          if (app && (!hasHidden || !within(app.path, layout.hidden))) {
            apps.push(c.path);
            if (app.space) spaceApps.push(c.path);
          }
          const fp = app?.path ?? frontPageFromNames(c.path, fileNames);
          if (fp && (!hasHidden || !within(fp, layout.hidden))) fronts[c.path] = fp;
          kept.push(visit(c, cReadonly, cSource));
        } else {
          kept.push({ ...c });
        }
      }
      return { ...n, children: kept };
    };

    const rootFileNames: string[] = [];
    for (const c of rawTree.children ?? []) {
      if (c.type === "file") rootFileNames.push(c.name);
    }
    const rootFront = frontPageFromNames("", rootFileNames);
    const tree = visit(rawTree, false, false);
    return { tree, owners, fronts, apps, space_apps: spaceApps, readonly, sources, ...(rootFront && (!hasHidden || !within(rootFront, layout.hidden)) ? { root_front: rootFront } : {}), inbox: layout.inbox ?? null, archive: layout.archive ?? null };
  }

  readFile(rel: string, userId = this.primaryOwnerId): Record<string, unknown> {
    const path = checkRead(this.root, rel);
    const abs = join(this.root, path);
    let st;
    try { st = statSync(abs); } catch { st = undefined; }
    if (!st || !st.isFile()) throw new NotFound(`no file ${path}`);
    const kind = kindOf(path);
    const row = this.files.row(path);
    const author = row?.author ?? "external";
    // Hash the bytes: a sync tool can replace a file and keep its size and time.
    const binaryHash = kind === "page" || kind === "text" ? null : this.files.hashOf(path);
    const out: Record<string, unknown> = {
      path, kind, hash: binaryHash, author, author_name: this.authorName(author, userId),
      updated_at: row?.updated_at ?? new Date(st.mtimeMs).toISOString(),
      owner: this.registry.ownerOf(path).def.id,
      ...(within(path, this.layoutValue.readonly) ? { readonly: true } : {}),
      ...(within(path, this.layoutValue.sources) ? { source: true } : {}),
    };
    if (kind === "page" || kind === "text") {
      const read = readVaultFileNoFollow(this.root, path, { maxBytes: MAX_FILE_BYTES, trustAncestors: true });
      if (!read) throw new NotFound(`no file ${path}`);
      // Version checks, source anchors and seen marks belong to the text actually shown.
      const content = read.data.toString("utf8");
      const contentHash = sha256(read.data);
      out.hash = contentHash;
      out.content = content;
      const canHaveHistory = this.history.isEligible(path, st.size);
      if (canHaveHistory) {
        // Three metadata rows distinguish one retained change from several.
        // Never infer a comparison from version numbers, which can have gaps,
        // or offer a shortcut across a deletion or an unindexed outside edit.
        const [latest, previous, older] = this.history.list(path, 3);
        if (latest) out.version = latest.n;
        if (latest && previous && latest.hash === contentHash && previous.hash !== contentHash && !latest.after_delete_at) {
          out.compare = { base_n: previous.n, single: !older };
        }
      }
      const change = this.files.changeFor(path, content, userId, { row, hash: contentHash });
      if (change) {
        const seenHash = canHaveHistory && !change.created ? change.seenHash : undefined;
        const baseN = seenHash ? this.history.findByHash(path, seenHash) : undefined;
        out.change = {
          created: change.created, hunks: change.hunks, author: change.author,
          author_name: this.authorName(change.author, userId), at: change.at, outside_scope: change.outsideScope,
          ...(baseN !== undefined ? { base_n: baseN } : {}),
        };
      }
    } else if (row) {
      const seen = this.files.seenHash(path, userId);
      if (seen !== row.hash) {
        out.change = {
          created: !seen, hunks: [], author,
          author_name: this.authorName(author, userId), at: row.updated_at, outside_scope: !!row.outside_scope,
        };
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ file history & deleted pages (ADR 0021, ADR 0024)

  private checkFileHistoryPath(rel: string): string {
    if (typeof rel !== "string") throw new PolicyError("path must be a string");
    const trimmed = rel.trim();
    if (/^([/\\]|[A-Za-z]:)/.test(trimmed)) {
      throw new PolicyError("absolute paths are not available");
    }
    return checkRead(this.root, trimmed);
  }

  pruneExpiredDeletedBatch(): { removed: number; more: boolean } {
    return this.history.pruneExpiredBatch(this.clock.now(), (h) => this.files.dropSeenBlob(h));
  }

  pruneExpiredDeleted(): number {
    return this.history.pruneExpired(this.clock.now(), (h) => this.files.dropSeenBlob(h));
  }

  /** Recently deleted pages whose history is still kept, newest first (at most 200; ADR 0024). */
  listDeletedPages(userId = this.primaryOwnerId): {
    pages: {
      path: string;
      deleted_at: string;
      deleted_by: string;
      deleted_by_name: string;
      size: number;
      versions: number;
      last_n: number;
      readonly?: boolean;
    }[];
    more?: boolean;
  } {
    const rows = this.history.listDeleted(400);
    const pages: {
      path: string;
      deleted_at: string;
      deleted_by: string;
      deleted_by_name: string;
      size: number;
      versions: number;
      last_n: number;
      readonly?: boolean;
    }[] = [];
    let more = false;
    for (const r of rows) {
      if (r.versions <= 0) continue;
      let safe: string;
      try { safe = this.checkFileHistoryPath(r.path); } catch { continue; }
      if (safe !== r.path) continue;
      if (pages.length >= 200) {
        more = true;
        break;
      }
      const readonly = within(r.path, this.layoutValue.readonly);
      pages.push({
        path: r.path,
        deleted_at: r.deleted_at,
        deleted_by: r.deleted_by,
        deleted_by_name: r.deleted_by ? this.authorName(r.deleted_by, userId) : "",
        size: r.last_size,
        versions: Number(r.versions),
        last_n: r.last_n,
        ...(readonly ? { readonly: true } : {}),
      });
    }
    return { pages, ...(more ? { more: true } : {}) };
  }

  /** Count of readable, eligible deleted pages shown in the Files view's "Recently deleted" row (201 means 200+). */
  countDeletedPages(): number {
    const rows = this.db.prepare(
      `SELECT d.path FROM vault_page_deleted d
       WHERE NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)
         AND EXISTS (SELECT 1 FROM vault_page_versions v WHERE v.path = d.path)
       ORDER BY d.deleted_at DESC, d.path ASC
       LIMIT 400`,
    ).all() as { path: string }[];
    let count = 0;
    for (const r of rows) {
      let safe: string;
      try { safe = this.checkFileHistoryPath(r.path); } catch { continue; }
      if (safe !== r.path) continue;
      count++;
      if (count > 200) return 201;
    }
    return count;
  }

  private findBlockingParentFile(relPath: string): string | undefined {
    const parts = relPath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]!}` : parts[i]!;
      let st;
      try { st = lstatSync(join(this.root, cur)); } catch { return undefined; }
      if (!st.isDirectory()) return cur;
    }
    return undefined;
  }

  /** Permanently remove a deleted page's history and seen marks. Answers 404 for any living or non-deleted page. */
  forgetDeletedFile(rel: string): { ok: true } {
    const path = this.checkFileHistoryPath(rel);
    const abs = join(this.root, path);
    let existsOnDisk = false;
    try { lstatSync(abs); existsOnDisk = true; } catch { existsOnDisk = false; }
    if (existsOnDisk || this.files.row(path)) {
      throw new NotFound(`no deleted page ${path}`);
    }
    const removed = this.history.forget(path, (h) => this.files.dropSeenBlob(h));
    if (!removed) throw new NotFound(`no deleted page ${path}`);
    this.bus.publish("tree.changed");
    return { ok: true };
  }

  /** Kept versions of a living or deleted page or text file, newest first (ADR 0021, ADR 0024). */
  listFileVersions(rel: string, userId = this.primaryOwnerId): {
    versions: PageVersionInfo[];
    deleted?: boolean;
    deleted_at?: string;
    deleted_by?: string;
    deleted_by_name?: string;
    can_restore?: boolean;
  } {
    const path = this.checkFileHistoryPath(rel);
    const abs = join(this.root, path);
    let st;
    try { st = lstatSync(abs); } catch { st = undefined; }
    if (!st) {
      const del = this.history.getDeleted(path);
      if (!del) throw new NotFound(`no file ${path}`);
      const rows = this.history.list(path);
      if (rows.length === 0) throw new NotFound(`no file ${path}`);
      return {
        deleted: true,
        deleted_at: del.deleted_at,
        deleted_by: del.deleted_by,
        deleted_by_name: del.deleted_by ? this.authorName(del.deleted_by, userId) : "",
        can_restore: !within(path, this.layoutValue.readonly),
        versions: rows.map((r) => ({
          n: r.n,
          author: r.author,
          author_name: this.authorName(r.author, userId),
          at: r.at,
          size: r.size,
          current: false,
          ...(r.after_delete_at ? { after_delete_at: r.after_delete_at } : {}),
        })),
      };
    }
    if (!st.isFile()) throw new NotFound(`no file ${path}`);
    if (!this.history.isEligible(path, st.size)) return { versions: [] };
    const rows = this.history.list(path);
    const currentHash = rows.length ? this.files.hashOf(path) : null;
    return {
      versions: rows.map((r, idx) => ({
        n: r.n,
        author: r.author,
        author_name: this.authorName(r.author, userId),
        at: r.at,
        size: r.size,
        current: idx === 0 && currentHash === r.hash,
        ...(r.after_delete_at ? { after_delete_at: r.after_delete_at } : {}),
      })),
    };
  }

  /** Read the text content of one kept version of a page (plus current text for diff preview). */
  readFileVersion(rel: string, n: number, userId = this.primaryOwnerId): {
    path: string;
    n: number;
    author: string;
    author_name: string;
    at: string;
    size: number;
    content: string;
    current_content: string | null;
    deleted: boolean;
  } {
    const path = this.checkFileHistoryPath(rel);
    if (!Number.isInteger(n) || n <= 0) throw new BadRequest("version number n is required");
    const ver = this.history.get(path, n);
    if (!ver) throw new NotFound(`no version ${n} for ${path}`);
    const data = this.history.readContent(ver.hash);
    if (data === undefined) throw new NotFound(`version ${n} text is no longer available`);
    const abs = join(this.root, path);
    let currentContent: string | null = null;
    let deleted = false;
    try {
      const st = lstatSync(abs);
      if (st.isFile()) currentContent = readFileSync(abs, "utf8");
      else deleted = true;
    } catch {
      deleted = true;
    }
    return {
      path,
      n: ver.n,
      author: ver.author,
      author_name: this.authorName(ver.author, userId),
      at: ver.at,
      size: ver.size,
      content: data.toString("utf8"),
      current_content: currentContent,
      deleted,
    };
  }

  /** Save direct inline edits to an existing writable page or text file with optimistic hash check. */
  saveFile(rel: string, content: string, expectHash?: string, actor?: VaultUser): Record<string, unknown> {
    const path = checkRead(this.root, rel);
    const kind = kindOf(path);
    if (kind !== "page" && kind !== "text") throw new BadRequest("only page or text files can be edited inline");
    if (within(path, this.layoutValue.readonly)) throw new Conflict("This page is read-only.");
    if (within(path, this.layoutValue.sources)) throw new Conflict("This file is a source and cannot be edited here.");
    const outData = Buffer.from(content, "utf8");
    if (outData.length > 2 * 1024 * 1024) throw new HttpError(413, "file is too large to edit inline (max 2 MB)");
    const abs = join(this.root, path);
    let st;
    try { st = lstatSync(abs); } catch { st = undefined; }
    if (!st || !st.isFile()) throw new NotFound(`no file ${path}`);

    const preChange = this.files.touch(path, { forceNewVersion: true });
    if (preChange) this.onFileChange(preChange);

    const mode = st.mode & 0o777;
    const diskData = readFileSync(abs);
    const currentHash = sha256(diskData);
    if (expectHash && expectHash.trim() && currentHash !== expectHash.trim()) {
      throw new Conflict("This page changed elsewhere while you were editing. Reload or overwrite to save.");
    }
    const viewerId = actor?.id ?? this.primaryOwnerId;
    if (currentHash === sha256(outData)) {
      return this.readFile(path, viewerId);
    }
    const previousVersion = this.history.findByHash(path, currentHash);
    this.writeUserFileAtomic(path, abs, mode, outData, actor);
    return {
      ...this.readFile(path, viewerId),
      ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
    };
  }

  /** Upload a binary or text file directly into a vault folder. */
  uploadFile(
    dirRel: string,
    rawName: string,
    data: Buffer,
    opts: { onConflict?: "error" | "rename" | "overwrite" } = {},
    actor?: VaultUser,
  ): { ok: true; path: string; kind: string; size: number; hash: string } {
    if (data.length > MAX_FILE_BYTES) {
      throw new HttpError(413, `file is larger than ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB`);
    }
    const dir = dirRel.trim() ? checkRead(this.root, dirRel.trim(), { allowRoot: true }) : "";
    if (dir && !this.vault.isDir(dir)) throw new BadRequest(`${dir} is not a folder`);
    const cleanName = rawName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "-").trim();
    if (!cleanName || cleanName === "." || cleanName === ".." || !visibleName(cleanName)) {
      throw new BadRequest("invalid file name");
    }
    const conflict = opts.onConflict ?? "error";
    let targetPath = checkRead(this.root, dir ? `${dir}/${cleanName}` : cleanName);
    if (within(targetPath, this.layoutValue.readonly)) {
      throw new Conflict("This folder is read-only.");
    }
    let abs = join(this.root, targetPath);
    if (existsSync(abs)) {
      if (conflict === "error") {
        throw new Conflict(`${targetPath} already exists`);
      }
      if (conflict === "rename") {
        const dot = cleanName.lastIndexOf(".");
        const stem = dot > 0 ? cleanName.slice(0, dot) : cleanName;
        const ext = dot > 0 ? cleanName.slice(dot) : "";
        let found: string | undefined;
        for (let i = 2; i < 200; i++) {
          const candName = `${stem} (${i})${ext}`;
          const candRel = checkRead(this.root, dir ? `${dir}/${candName}` : candName);
          if (!existsSync(join(this.root, candRel))) {
            found = candRel;
            break;
          }
        }
        if (!found) throw new Conflict(`no free name for ${targetPath}`);
        targetPath = found;
        abs = join(this.root, targetPath);
      } else {
        if (lstatSync(abs).isDirectory()) throw new Conflict(`${targetPath} is a folder`);
        const pre = this.files.touch(targetPath, { forceNewVersion: true });
        if (pre) this.onFileChange(pre);
      }
    }
    const viewerId = actor?.id ?? this.primaryOwnerId;
    const tag = this.actorTag(actor);
    const tmp = `${abs}.${randomBytes(4).toString("hex")}.peers-tmp`;
    let change: FileChange | undefined;
    this.asActor(tag, () => {
      try {
        writeFileSync(tmp, data, { mode: 0o644 });
        renameSync(tmp, abs);
      } catch (err) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
      }
      change = this.files.touch(targetPath, { forceNewVersion: true });
    });
    this.registry.sync();
    this.taskIndex.invalidate(targetPath);
    if (change) this.onFileChange(change);
    this.files.markSeen(targetPath, data, viewerId);
    this.bus.publish("tree.changed");
    this.bus.publish("bots.changed");
    this.bus.publish("seen.changed", { path: targetPath }, { userId: viewerId });
    this.bus.publish("today.changed", {});
    return { ok: true, path: targetPath, kind: kindOf(targetPath), size: data.length, hash: sha256(data) };
  }

  /** Restore a kept version of a living or deleted page as a user change (ADR 0021, ADR 0024). */
  restoreFile(rel: string, n: number, expectHash?: string, actor?: VaultUser): Record<string, unknown> {
    const path = this.checkFileHistoryPath(rel);
    if (!Number.isInteger(n) || n <= 0) throw new BadRequest("version number n is required");
    if (within(path, this.layoutValue.readonly)) throw new Conflict("This page is read-only.");
    const abs = join(this.root, path);
    let st;
    try { st = lstatSync(abs); } catch { st = undefined; }
    const hasExpectHash = typeof expectHash === "string" && expectHash.trim().length > 0;

    if (!hasExpectHash) {
      // Restoring a deleted page (ADR 0024): never overwrite an existing file or folder.
      if (st) throw new Conflict("A page is there already.");
      let del = this.history.getDeleted(path);
      if (!del && this.files.row(path)) {
        const delChange = this.files.touch(path);
        if (delChange) this.onFileChange(delChange);
        del = this.history.getDeleted(path);
      }
      if (!del) throw new NotFound(`no deleted page ${path}`);
      const ver = this.history.get(path, n);
      if (!ver) throw new NotFound(`no version ${n} for ${path}`);
      const data = this.history.readContent(ver.hash);
      if (data === undefined) throw new NotFound(`version ${n} text is no longer available`);

      const blocking = this.findBlockingParentFile(path);
      if (blocking) throw new Conflict(`A file is in the way: ${blocking}.`);
      const parentDir = dirname(abs);
      if (!existsSync(parentDir)) {
        try {
          mkdirSync(parentDir, { recursive: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EEXIST" || code === "ENOTDIR") {
            const blocker = this.findBlockingParentFile(path);
            throw new Conflict(blocker ? `A file is in the way: ${blocker}.` : "A page is there already.");
          }
          throw err;
        }
      }
      const tag = this.actorTag(actor);
      const viewerId = actor?.id ?? this.primaryOwnerId;
      let change: FileChange | undefined;
      this.asActor(tag, () => {
        try {
          writeFileAtomicExclusive(abs, data, 0o644, this.atomicExclusiveFs);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === "EEXIST") {
            throw new Conflict("A page is there already.");
          }
          if (code === "ENOTDIR") {
            const blocker = this.findBlockingParentFile(path);
            throw new Conflict(blocker ? `A file is in the way: ${blocker}.` : "A page is there already.");
          }
          throw err;
        }
        change = this.files.touch(path, { forceNewVersion: true });
      });
      this.registry.sync();
      if (change) this.onFileChange(change);
      this.bus.publish("tree.changed");
      this.bus.publish("bots.changed");
      this.files.markSeen(path, data, viewerId);
      this.bus.publish("seen.changed", { path }, { userId: viewerId });
      this.bus.publish("today.changed", {}, { userId: viewerId });
      return this.readFile(path, viewerId);
    }

    if (!st || !st.isFile()) throw new NotFound(`no file ${path}`);
    if (!this.history.isEligible(path, st.size)) {
      throw new Conflict("This file has no history here.");
    }

    // Record whatever is on disk now under normal attribution before comparing or overwriting,
    // so an unrecorded edit is preserved as a version and never destroyed by the restore.
    const preChange = this.files.touch(path, { forceNewVersion: true });
    if (preChange) this.onFileChange(preChange);

    // Read disk, compare expect_hash, and rename synchronously with no await between them.
    let mode: number;
    let diskData: Buffer;
    try {
      const read = readVaultFileNoFollow(this.root, path, { maxBytes: MAX_FILE_BYTES });
      if (!read) throw new Error("File too large");
      mode = read.stat.mode & 0o777;
      diskData = read.data;
    } catch {
      throw new NotFound(`no file ${path}`);
    }
    const currentHash = sha256(diskData);
    if (currentHash !== expectHash) {
      throw new Conflict("This page changed again. Open it before you restore.");
    }
    const ver = this.history.get(path, n);
    if (!ver) throw new NotFound(`no version ${n} for ${path}`);
    const data = this.history.readContent(ver.hash);
    if (data === undefined) throw new NotFound(`version ${n} text is no longer available`);
    const previousVersion = this.history.findByHash(path, currentHash);
    if (previousVersion === undefined) {
      throw new Conflict("Could not save the current text. Nothing was changed.");
    }

    const tag = this.actorTag(actor);
    const viewerId = actor?.id ?? this.primaryOwnerId;
    const tmp = `${abs}.${randomBytes(4).toString("hex")}.peers-tmp`;
    let change: FileChange | undefined;
    this.asActor(tag, () => {
      try {
        writeFileSync(tmp, data, { mode, flag: "wx" });
        chmodSync(tmp, mode);
        if (expectHash && this.files.hashOf(path) !== expectHash) throw new Conflict("Page changed. Review this action again.");
        renameSync(tmp, abs);
      } catch (err) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
      }
      change = this.files.touch(path, { forceNewVersion: true });
    });
    if (change) this.onFileChange(change);
    this.taskIndex.invalidate(path);
    this.files.markSeen(path, data, viewerId);
    this.bus.publish("seen.changed", { path }, { userId: viewerId });
    this.bus.publish("today.changed", {}, { userId: viewerId });
    return {
      ...this.readFile(path, viewerId),
      previous_version: previousVersion,
    };
  }

  // ------------------------------------------------------------------ apps (ADR 0006)

  /** Open an app for a device: a capability path for its frame, and what it asks for beyond its grant. */
  openApp(path: string, device: string): Record<string, unknown> {
    const app = this.resolveApp(path);
    const g = effectiveGrant(app, this.appGrants.get(app.root));
    const session = this.appSessions.open(app, device, { network: g.allowed, server: g.server }, this.clock.now());
    // Start an allowed server now, so its first request does not wait for it.
    if (g.server) void this.appServers.ensure(app).catch(() => {});
    return {
      url: `/apps/${session.token}/${app.entry.split("/").map(encodeURIComponent).join("/")}`,
      app: {
        name: app.name, root: app.root, entry: app.entry, manifest: app.manifest, reads: app.reads, network: g.allowed, asks: g.asks,
        ...(app.description ? { description: app.description } : {}),
        ...(app.server ? { server: { file: app.server, allowed: g.server, asks: g.asksServer, ...this.appServers.status(app.root), log: undefined } } : {}),
      },
      owner: this.registry.ownerOf(app.root || checkRead(this.root, path)).def.id,
    };
  }

  private resolveApp(path: string): AppInfo {
    let app;
    try {
      app = findApp(this.root, path);
    } catch (err) {
      if (err instanceof AppError) throw new BadRequest(err.message);
      throw err;
    }
    if (!app) throw new NotFound(`${path} is not an app`);
    return app;
  }

  /** Whether the owner allows this app's server now (checked on every request it gets). */
  appServerAllowed(app: AppInfo): boolean {
    return effectiveGrant(app, this.appGrants.get(app.root)).server;
  }

  /** An app folder's server: its state and recent output. */
  appServer(root: string): Record<string, unknown> {
    const app = this.resolveApp(root);
    return { ...this.appServers.status(app.root), file: app.server ?? null, log_file: this.appServers.logFile(app.root) };
  }

  async restartAppServer(root: string): Promise<Record<string, unknown>> {
    const app = this.resolveApp(root);
    if (!app.server) throw new BadRequest(`${app.root} has no server`);
    if (!effectiveGrant(app, this.appGrants.get(app.root)).server) throw new HttpError(403, "allow this app's server first");
    try {
      await this.appServers.restart(app);
    } catch (err) {
      throw new HttpError(503, (err as Error).message);
    }
    return this.appServer(root);
  }

  async stopAppServer(root: string): Promise<Record<string, unknown>> {
    const app = this.resolveApp(root);
    await this.appServers.stop(app.root);
    return this.appServer(root);
  }

  /** The owner allows an app the origins, and the server, it asks for (only those). */
  grantApp(root: string, network: string[], server = false): Record<string, unknown> {
    const app = this.resolveApp(root);
    if (!app.manifest || app.root !== checkRead(this.root, root)) throw new BadRequest(`${root} is not an app folder`);
    const extra = network.filter((o) => !app.network.includes(o));
    if (extra.length) throw new BadRequest(`the app does not ask for ${extra.join(", ")}`);
    if (server && !app.server) throw new BadRequest("the app has no server");
    this.appGrants.set(app.root, { network: [...new Set(network)], ...(server ? { server: true } : {}) }, this.clock.now());
    this.bus.publish("apps.changed", { root: app.root });
    return { ok: true, network, server };
  }

  /** Take back what an app was allowed, and stop its server. */
  async revokeApp(root: string): Promise<Record<string, unknown>> {
    const rel = checkRead(this.root, root);
    const removed = this.appGrants.remove(rel);
    // Open frames lose their tokens too: they reopen with what is left.
    this.appSessions.revokeApp(rel);
    await this.appServers.stop(rel);
    this.bus.publish("apps.changed", { root: rel });
    return { ok: removed };
  }

  /** The user has seen this file as it is (when `hash` still matches). */
  markSeen(rel: string, hash?: string, userId = this.primaryOwnerId): boolean {
    const path = checkRead(this.root, rel);
    const ok = !!this.files.markSeen(path, undefined, userId, hash);
    if (!ok) return false;
    this.bus.publish("seen.changed", { path }, { userId });
    this.bus.publish("today.changed", {}, { userId });
    return ok;
  }

  seeAll(userId = this.primaryOwnerId): number {
    const n = this.files.seeAll(userId);
    this.bus.publish("seen.changed", {}, { userId });
    this.bus.publish("tree.changed", {}, { userId });
    this.bus.publish("today.changed", {}, { userId });
    return n;
  }

  authorName(author: string, viewerUserId = this.primaryOwnerId): string {
    if (author === "external") return "outside Peers";
    if (author.startsWith("app:")) return `the ${author.slice(4).split("/").pop()} app`;
    if (author.startsWith("user:")) {
      const id = author.slice(5);
      if (id === viewerUserId) return "you";
      return this.getUser(id)?.name ?? "someone";
    }
    if (author === "human") {
      if (viewerUserId === this.legacyHumanUserId) return "you";
      return this.getUser(this.legacyHumanUserId)?.name ?? this.settingsValue.owner;
    }
    return this.registry.get(author)?.def.name ?? author;
  }

  private asActor<T>(author: string, fn: () => T): T {
    const prev = this.actingAuthor;
    this.actingAuthor = author;
    try { return fn(); } finally { this.actingAuthor = prev; }
  }

  private actorTag(actor?: VaultUser): string {
    if (!actor) return "human";
    if (actor.id === this.legacyHumanUserId && this.activeUsers().length <= 1) return "human";
    return `user:${actor.id}`;
  }

  private spaceSnapshotAuthor(actor?: VaultUser): string {
    if (!actor || this.activeUsers().length <= 1) return "You";
    return actor.name;
  }

  private walkFolderFiles(relDir: string): string[] {
    const out: string[] = [];
    const visit = (rel: string, depth: number): void => {
      if (depth > 32) return;
      let entries;
      try { entries = readdirSync(join(this.root, rel), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
        const child = `${rel}/${e.name}`;
        if (e.isDirectory()) visit(child, depth + 1);
        else if (e.isFile()) out.push(child);
      }
    };
    visit(relDir, 0);
    return out;
  }

  private assertNoDeletedMoveClash(pairs: { from: string; to: string; isDir: boolean }[]): void {
    const clashes = new Set<string>();
    for (const pair of pairs) {
      if (pair.from === pair.to) continue;
      if (pair.isDir) {
        const diskFiles = this.walkFolderFiles(pair.from);
        for (const p of this.history.deletedClashesForFolderMove(pair.from, pair.to, diskFiles)) {
          clashes.add(p);
        }
      } else if (this.history.isActiveDeleted(pair.to)) {
        clashes.add(pair.to);
      }
    }
    if (clashes.size > 0) throw new DeletedPageConflictError([...clashes]);
  }

  private assertMoveHomeNoClash(bot: Bot, dest: string): void {
    const pairs: { from: string; to: string; isDir: boolean }[] = [
      { from: bot.path, to: dest, isDir: this.vault.isDir(bot.path) },
    ];
    if (bot.kind === "page") {
      const from = bot.path.replace(PAGE_EXT, "");
      const to = dest.replace(PAGE_EXT, "");
      if (this.vault.isDir(from) && !existsSync(join(this.root, to))) {
        pairs.push({ from, to, isDir: true });
      }
    }
    this.assertNoDeletedMoveClash(pairs);
  }

  moveFile(from: string, to: string, actor?: VaultUser): Record<string, unknown> {
    const a = checkRead(this.root, from);
    const b = checkRead(this.root, to);
    if (within(a, this.layoutValue.readonly) || within(b, this.layoutValue.readonly)) {
      throw new Conflict("Read-only pages cannot be moved.");
    }
    if (within(a, this.layoutValue.sources) || within(b, this.layoutValue.sources)) {
      throw new Conflict("Source files cannot be moved.");
    }
    const absA = join(this.root, a);
    const absB = join(this.root, b);
    let stA;
    try { stA = lstatSync(absA); } catch { stA = undefined; }
    if (!stA) throw new NotFound(`no file ${a}`);
    if (existsSync(absB)) throw new Conflict(`${b} already exists`);
    if (stA.isDirectory()) {
      if (b === a || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) {
        throw new BadRequest("cannot move a folder into itself");
      }
      this.assertNoDeletedMoveClash([{ from: a, to: b, isDir: true }]);
      for (const p of this.walkFolderFiles(a)) {
        if (!this.files.row(p) && this.history.getDeleted(p)) {
          const c = this.files.touch(p);
          if (c) this.onFileChange(c);
        }
      }
      mkdirSync(dirname(absB), { recursive: true });
      renameSync(absA, absB);
      this.files.movedFolder(a, b);
      this.registry.sync();
      this.assistants.revalidate();
      this.bus.publish("tree.changed");
      this.bus.publish("bots.changed");
      return { ok: true, path: b };
    }
    this.assertNoDeletedMoveClash([{ from: a, to: b, isDir: false }]);
    if (!this.files.row(a) && this.history.getDeleted(a)) {
      const c = this.files.touch(a);
      if (c) this.onFileChange(c);
    }
    mkdirSync(dirname(absB), { recursive: true });
    renameSync(absA, absB);
    this.files.moved(a, b);
    this.asActor(this.actorTag(actor), () => this.files.touch(b));
    this.appServers.fileChanged(b);
    this.assistants.revalidate();
    this.bus.publish("file.changed", { paths: [a, b] });
    this.bus.publish("tree.changed");
    return { ok: true, path: b };
  }

  deleteFile(rel: string, actor?: VaultUser): Record<string, unknown> {
    const path = checkRead(this.root, rel);
    if (within(path, this.layoutValue.readonly)) throw new Conflict("This page is read-only.");
    if (within(path, this.layoutValue.sources)) throw new Conflict("Source files cannot be deleted here.");
    const abs = join(this.root, path);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new NotFound(`no file ${path}`);
    // Ensure the current content is snapshotted in history before deleting so Undo / Recently Deleted works.
    const pre = this.files.touch(path, { forceNewVersion: true });
    if (pre) this.onFileChange(pre);
    rmSync(abs);
    const c = this.asActor(this.actorTag(actor), () => this.files.touch(path));
    if (c) this.onFileChange(c);
    this.bus.publish("tree.changed");
    const del = this.history.getDeleted(path);
    return { ok: true, ...(del ? { version: del.last_n } : {}) };
  }

  /** A new folder, with its own agent unless asked not to, and optionally a first conversation. */
  async createFolder(parentRel: string, name: string, brief?: string, withAgent = true, actor?: VaultUser): Promise<Record<string, unknown>> {
    const clean = name.trim().replace(/[\\/:*?"<>|]/g, "-").slice(0, 80);
    if (!clean || clean.startsWith(".")) throw new BadRequest("name is required");
    const parent = parentRel ? checkRead(this.root, parentRel) : "";
    if (parent && !this.vault.isDir(parent)) throw new BadRequest(`${parent} is not a folder`);
    const folder = parent ? `${parent}/${clean}` : clean;
    if (existsSync(join(this.root, folder))) throw new Conflict(`${folder} already exists`);
    mkdirSync(join(this.root, folder), { recursive: true });
    this.registry.sync();
    if (withAgent && !this.registry.byPath(folder)) this.addAgent(folder, actor?.id);
    const bot = this.registry.byPath(folder);
    let threadId: string | undefined;
    if (bot && brief?.trim()) {
      const speaker = actor ? { id: actor.id, name: actor.name } : undefined;
      const prompt = `Set up this folder: ${brief.trim()}\n\nWrite its front page (README.md, or README.org in an Org vault) and a first plan.`;
      threadId = await this.conversations.start(bot,
        speaker ? withContext(prompt, undefined, speaker) : prompt,
        { origin: "setup", title: `Set up ${clean}`, ...(speaker ? { speaker } : {}) });
    }
    this.bus.publish("tree.changed");
    this.bus.publish("bots.changed");
    return { folder, ...(bot ? { bot_id: bot.def.id } : {}), ...(threadId ? { thread_id: threadId } : {}) };
  }

  /** Move a folder or page with an agent into the layout's archive; its agent pauses. */
  archive(rel: string): Record<string, unknown> {
    const path = checkRead(this.root, rel);
    const bot = this.registry.byPath(path);
    const archive = this.layoutValue.archive;
    if (!archive) throw new BadRequest("this layout has no archive folder");
    if (!bot || bot.kind === "vault" || bot.archived) throw new BadRequest("only an active folder or page with an agent can be archived");
    if (this.conversations.stateOf(bot.def.id) === "working") throw new Conflict(`${bot.def.name} is working; archive it when it is idle`);
    const dest = this.freeName(`${archive}/${path.split("/").pop()}`);
    this.assertMoveHomeNoClash(bot, dest);
    mkdirSync(join(this.root, archive), { recursive: true });
    this.moveHome(bot, dest);
    this.registry.move(bot.def.id, dest, { archived_from: path });
    this.afterMove();
    return { folder: dest };
  }

  restore(rel: string): Record<string, unknown> {
    const path = checkRead(this.root, rel);
    const bot = this.registry.byPath(path);
    if (!bot || !bot.archived) throw new BadRequest("only an archived folder or page can be restored");
    const back = bot.def.archived_from;
    if (!back) throw new BadRequest("Peers does not know where this came from; move it back by hand");
    const parent = back.split("/").slice(0, -1).join("/");
    const dest = this.freeName(back);
    this.assertMoveHomeNoClash(bot, dest);
    if (parent) mkdirSync(join(this.root, parent), { recursive: true });
    this.moveHome(bot, dest);
    this.registry.move(bot.def.id, dest, { archived_from: null });
    this.afterMove();
    return { folder: dest };
  }

  /** Move an agent's folder, or its page and the page's folder of attachments. */
  private moveHome(bot: Bot, dest: string): void {
    this.moveFolder(bot.path, dest);
    if (bot.kind === "page") {
      const from = bot.path.replace(PAGE_EXT, "");
      const to = dest.replace(PAGE_EXT, "");
      if (this.vault.isDir(from) && !existsSync(join(this.root, to))) this.moveFolder(from, to);
    }
  }

  private afterMove(): void {
    this.registry.sync();
    this.assistants.revalidate();
    this.bus.publish("tree.changed");
    this.bus.publish("bots.changed");
  }

  private moveFolder(from: string, to: string): void {
    const wasDir = this.vault.isDir(from);
    this.assertNoDeletedMoveClash([{ from, to, isDir: wasDir }]);
    if (!wasDir && !this.files.row(from) && this.history.getDeleted(from)) {
      const c = this.files.touch(from);
      if (c) this.onFileChange(c);
    }
    mkdirSync(dirname(join(this.root, to)), { recursive: true });
    renameSync(join(this.root, from), join(this.root, to));
    if (wasDir) this.files.movedFolder(from, to);
    else this.files.moved(from, to);
  }

  private freeName(base: string): string {
    if (!existsSync(join(this.root, base))) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = `${base} (${i})`;
      if (!existsSync(join(this.root, candidate))) return candidate;
    }
    throw new Conflict(`no free name for ${base}`);
  }

  // ------------------------------------------------------------------ overview

  tasks(): TaskList {
    const { tasks: all, filesTruncated } = this.taskIndex.openWithMeta();
    const truncated = all.length > MAX_TASKS;
    return {
      tasks: truncated ? all.slice(0, MAX_TASKS) : all, total: all.length, truncated: truncated || filesTruncated,
      ...(filesTruncated ? { task_file_limit: MAX_TASK_FILES } : {}),
    };
  }

  /** Append a new open task to a writable Markdown or Org page (with Undo support). */
  addTask(
    req: { path: string; title: string; todo?: string; date?: string },
    actor?: VaultUser,
  ): {
    ok: true;
    path: string;
    hash: string;
    previous_version?: number;
    tasks: TaskList;
  } {
    const path = this.checkTaskWritablePath(req.path);
    const abs = join(this.root, path);
    const preChange = this.files.touch(path, { forceNewVersion: true });
    if (preChange) this.onFileChange(preChange);

    let mode: number;
    let diskData: Buffer;
    try {
      const read = readVaultFileNoFollow(this.root, path, { maxBytes: MAX_FILE_BYTES });
      if (!read) throw new Error("File too large");
      mode = read.stat.mode & 0o777;
      diskData = read.data;
    } catch {
      throw new NotFound(`no file ${path}`);
    }
    const beforeHash = sha256(diskData);
    const previousVersion = this.history.findByHash(path, beforeHash);

    const res = appendTask(diskData.toString("utf8"), path, {
      title: req.title,
      ...(req.todo !== undefined ? { todo: req.todo } : {}),
      ...(req.date !== undefined ? { date: req.date } : {}),
    });
    if (!res.ok) throw new BadRequest(res.message);

    const newHash = this.writeUserFileAtomic(path, abs, mode, Buffer.from(res.text, "utf8"), actor, beforeHash);
    return {
      ok: true,
      path,
      hash: newHash,
      ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
      tasks: this.tasks(),
    };
  }

  /** Edit one Markdown or Org task in place as a user change with PageHistory undo support. */
  actOnTask(
    req: TaskActionInput & { path: string; expect_hashes?: Record<string, string> },
    actor?: VaultUser,
  ): {
    ok: true;
    path: string;
    hash: string;
    changed: boolean;
    previous_version?: number;
    repeated?: boolean;
    next_date?: string;
    tasks: TaskList;
  } {
    const path = this.checkTaskWritablePath(req.path);
    if (req.action === "dates" && (!req.expect_hashes || !Object.hasOwn(req.expect_hashes, path)
      || Object.keys(req.expect_hashes).length !== 1)) throw new BadRequest("Review this file before changing dates.");
    const abs = join(this.root, path);
    const preChange = this.files.touch(path, { forceNewVersion: true });
    if (preChange) this.onFileChange(preChange);

    let mode: number;
    let diskData: Buffer;
    try {
      const read = readVaultFileNoFollow(this.root, path, { maxBytes: MAX_FILE_BYTES });
      if (!read) throw new Error("File too large");
      mode = read.stat.mode & 0o777;
      diskData = read.data;
    } catch {
      throw new NotFound(`no file ${path}`);
    }
    const beforeHash = sha256(diskData);
    const previousVersion = this.history.findByHash(path, beforeHash);

    if (req.expect_hashes && req.expect_hashes[path] !== beforeHash) {
      throw new Conflict(req.action === "delete" ? "The page changed. Review the deletion again." : "The page changed. Refresh and review the task again.");
    }
    const input: TaskActionInput = {
      action: req.action,
      line: req.line,
      title: req.title,
      ...(req.dates !== undefined ? { dates: req.dates } : {}),
      ...(req.date !== undefined ? { date: req.date } : {}),
      ...(req.todo !== undefined ? { todo: req.todo } : {}),
      ...(req.force ? { force: true } : {}),
    };
    const res = applyTaskAction(diskData.toString("utf8"), path, input, {
      now: this.clock.now(), tz: this.settings.tz, exactOnly: !!req.expect_hashes,
    });
    if (!res.ok) {
      if (res.reason === "needs_confirm") throw new TaskConfirmNeededError(res.message, res.detail);
      if (res.reason === "not_found" || res.reason === "ambiguous") throw new Conflict(res.message);
      throw new BadRequest(res.message);
    }
    if (!res.changed) {
      return {
        ok: true,
        path,
        hash: beforeHash,
        changed: false,
        ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
        ...(res.repeated ? { repeated: true } : {}),
        ...(res.nextDate ? { next_date: res.nextDate } : {}),
        tasks: this.tasks(),
      };
    }

    const outData = Buffer.from(res.text, "utf8");
    const newHash = this.writeUserFileAtomic(path, abs, mode, outData, actor, beforeHash);
    return {
      ok: true,
      path,
      hash: newHash,
      changed: true,
      ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
      ...(res.repeated ? { repeated: true } : {}),
      ...(res.nextDate ? { next_date: res.nextDate } : {}),
      tasks: this.tasks(),
    };
  }

  /** Apply one quick action across many tasks in a single atomic write per touched file. */
  actOnTasksBatch(
    req: {
      action: TaskActionKind;
      date?: string | null;
      todo?: string;
      force?: boolean;
      items: { path: string; line: number; title: string }[];
      expect_hashes?: Record<string, string>;
    },
    actor?: VaultUser,
  ): {
    ok: true;
    applied: number;
    confirmed: { path: string; line: number; title: string; repeated?: boolean; next_date?: string }[];
    repeated: number;
    needs_confirm: { path: string; line: number; title: string; message: string; detail: string }[];
    failed: { path: string; line: number; title: string; error: string }[];
    undo: { path: string; n: number; hash: string }[];
    tasks: TaskList;
  } {
    if (!Array.isArray(req.items) || req.items.length === 0) {
      throw new BadRequest("at least one task is required");
    }
    if (req.items.length > 200) {
      throw new BadRequest("at most 200 tasks can be updated at once");
    }

    const byPath = new Map<string, { path: string; line: number; title: string }[]>();
    const failed: { path: string; line: number; title: string; error: string }[] = [];
    const needsConfirm: { path: string; line: number; title: string; message: string; detail: string }[] = [];
    const undo: { path: string; n: number; hash: string }[] = [];
    const confirmed: { path: string; line: number; title: string; repeated?: boolean; next_date?: string }[] = [];
    let repeated = 0;

    for (const raw of req.items) {
      let safePath: string;
      try {
        safePath = this.checkTaskWritablePath(raw.path);
      } catch (err) {
        const msg = err instanceof HttpError || err instanceof PolicyError
          ? (err instanceof Conflict ? "This page is read-only." : err instanceof Forbidden ? "This page is hidden." : err instanceof NotFound ? "Page not found." : "Invalid task path.")
          : "Invalid task path.";
        failed.push({ path: String(raw.path ?? ""), line: raw.line, title: raw.title, error: msg });
        continue;
      }
      const list = byPath.get(safePath) ?? [];
      list.push({ path: safePath, line: raw.line, title: raw.title });
      byPath.set(safePath, list);
    }

    const opts = { now: this.clock.now(), tz: this.settings.tz, exactOnly: !!req.expect_hashes };
    for (const [path, fileItems] of byPath) {
      // Edit bottom-to-top within each file so deleting/inserting lines preserves earlier line numbers.
      const ordered = [...fileItems].sort((a, b) => b.line - a.line);
      const abs = join(this.root, path);
      const preChange = this.files.touch(path, { forceNewVersion: true });
      if (preChange) this.onFileChange(preChange);

      let mode: number;
      let diskData: Buffer;
      try {
        const read = readVaultFileNoFollow(this.root, path, { maxBytes: MAX_FILE_BYTES });
        if (!read) throw new Error("File too large");
        mode = read.stat.mode & 0o777;
        diskData = read.data;
      } catch {
        for (const it of ordered) failed.push({ ...it, error: `no file ${path}` });
        continue;
      }
      const beforeHash = sha256(diskData);
      const previousVersion = this.history.findByHash(path, beforeHash);

      if (req.expect_hashes && req.expect_hashes[path] !== beforeHash) {
        const error = req.action === "delete" ? "Page changed. Review the deletion again." : "Page changed. Refresh and review these tasks again.";
        for (const it of ordered) failed.push({ ...it, error });
        continue;
      }
      const accepted: typeof confirmed = [];
      let currentText = diskData.toString("utf8");
      let fileChanged = false;
      for (const it of ordered) {
        const res = applyTaskAction(
          currentText,
          path,
          {
            action: req.action,
            line: it.line,
            title: it.title,
            ...(req.date !== undefined ? { date: req.date } : {}),
            ...(req.todo !== undefined ? { todo: req.todo } : {}),
            ...(req.force ? { force: true } : {}),
          },
          opts,
        );
        if (!res.ok) {
          if (res.reason === "needs_confirm") {
            needsConfirm.push({ ...it, message: res.message, detail: res.detail ?? res.message });
          } else {
            failed.push({ ...it, error: res.message });
          }
          continue;
        }
        accepted.push({ ...it, ...(res.repeated ? { repeated: true, next_date: res.nextDate } : {}) });
        if (res.changed) {
          currentText = res.text;
          fileChanged = true;
        }
      }

      if (fileChanged) {
        const outData = Buffer.from(currentText, "utf8");
        try {
          const newHash = this.writeUserFileAtomic(path, abs, mode, outData, actor, beforeHash);
          if (previousVersion !== undefined) undo.push({ path, n: previousVersion, hash: newHash });
        } catch (err) {
          if (!(err instanceof Conflict)) throw err;
          for (const { path, title, line } of accepted) failed.push({ path, line, title, error: err.message });
          continue;
        }
      }
      confirmed.push(...accepted);
      repeated += accepted.filter((it) => it.repeated).length;
    }

    return { ok: true, applied: confirmed.length, confirmed, repeated, needs_confirm: needsConfirm, failed, undo, tasks: this.tasks() };
  }

  private checkTaskWritablePath(rel: string): string {
    const path = this.checkFileHistoryPath(rel);
    if (!PAGE_EXT.test(path)) throw new BadRequest("tasks can only be edited in Markdown or Org pages");
    if (within(path, this.layoutValue.readonly)) throw new Conflict("This page is read-only.");
    if (within(path, this.layoutValue.hidden)) throw new Forbidden("This page is hidden.");
    const abs = join(this.root, path);
    let st;
    try { st = lstatSync(abs); } catch { st = undefined; }
    if (!st || !st.isFile()) throw new NotFound(`no file ${path}`);
    return path;
  }

  private writeUserFileAtomic(path: string, abs: string, mode: number, data: Buffer, actor?: VaultUser, expectHash?: string): string {
    const tag = this.actorTag(actor);
    const viewerId = actor?.id ?? this.primaryOwnerId;
    const tmp = `${abs}.${randomBytes(4).toString("hex")}.peers-tmp`;
    let change: FileChange | undefined;
    this.asActor(tag, () => {
      try {
        writeFileSync(tmp, data, { mode, flag: "wx" });
        chmodSync(tmp, mode);
        if (expectHash && this.files.hashOf(path) !== expectHash) throw new Conflict("Page changed. Review this action again.");
        renameSync(tmp, abs);
      } catch (err) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
      }
      change = this.files.touch(path, { forceNewVersion: true });
    });
    this.finishUserWrite(path, data, change, viewerId);
    return sha256(data);
  }

  private finishUserWrite(path: string, data: Buffer, change: FileChange | undefined, viewerId: string): void {
    this.taskIndex.invalidate(path);
    if (change) this.onFileChange(change);
    this.files.markSeen(path, data, viewerId);
    this.bus.publish("seen.changed", { path }, { userId: viewerId });
    this.bus.publish("today.changed", {});
  }

  /** Sources an agent's notes cite, plus sources inside its home, newest first (ADR 0011). */
  sourcesFor(botId: string): { sources: SourceRow[]; notes: number; truncated: boolean } {
    const bot = this.requireBot(botId);
    const layout = this.layoutValue;
    const allFiles = this.visibleFiles();
    const hasSources = layout.sources.length > 0;
    const isSource = (rel: string): boolean => hasSources && within(rel, layout.sources);

    const ownedPages = allFiles
      .filter((f) => kindOf(f.path) === "page" && !isSource(f.path) && this.registry.ownerOf(f.path).def.id === bot.def.id)
      .sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    const MAX_NOTES = 300;
    const truncated = ownedPages.length > MAX_NOTES;
    if (!hasSources) return { sources: [], notes: ownedPages.length, truncated };

    const fileMap = new Map(allFiles.map((f) => [f.path, f]));
    const wiki = this.citations.snapshot(allFiles.map((f) => f.path));
    const home = homeOf(bot);
    const isInside = (rel: string): boolean => home !== null && rel.startsWith(`${home}/`);
    const scanned = truncated ? ownedPages.slice(0, MAX_NOTES) : ownedPages;

    const fileRows = new Map<string, { hash: string; size: number; mtime_ms: number; updated_at: string }>();
    for (const r of this.db.prepare("SELECT path, hash, size, mtime_ms, updated_at FROM vault_files").all() as { path: string; hash: string; size: number; mtime_ms: number; updated_at: string }[]) {
      fileRows.set(r.path, r);
    }
    const knownHash = (f: { path: string; size: number; mtime: number }): string | undefined => {
      const row = fileRows.get(f.path);
      return row && row.size === f.size && row.mtime_ms === f.mtime ? row.hash : undefined;
    };

    const cited = new Map<string, Map<string, SourceCitation>>();
    for (const note of scanned) {
      const info = this.citations.pageInfo(note.path, wiki, knownHash(note));
      for (const c of info.cites) {
        if (!fileMap.has(c.target) || !isSource(c.target)) continue;
        let byNote = cited.get(c.target);
        if (!byNote) {
          byNote = new Map();
          cited.set(c.target, byNote);
        }
        const heading = c.headings.length ? c.headings[c.headings.length - 1] : undefined;
        const existing = byNote.get(note.path);
        if (!existing || (!existing.heading && heading)) {
          byNote.set(note.path, { path: note.path, title: info.title, ...(heading ? { heading } : {}) });
        }
      }
    }

    const sourcePaths = new Set<string>(cited.keys());
    if (home !== null && layout.sources.length > 0) {
      for (const f of allFiles) {
        if (isInside(f.path) && isSource(f.path)) sourcePaths.add(f.path);
      }
    }

    const sources: SourceRow[] = [];
    for (const sp of sourcePaths) {
      const f = fileMap.get(sp);
      if (!f) continue;
      const row = fileRows.get(sp);
      const updated_at = row?.updated_at ?? new Date(f.mtime).toISOString();
      const sHash = row && row.size === f.size && row.mtime_ms === f.mtime ? row.hash : undefined;
      sources.push({
        path: sp,
        title: this.citations.titleOf(sp, wiki, sHash),
        kind: kindOf(sp),
        updated_at,
        inside: isInside(sp),
        cited_by: [...(cited.get(sp)?.values() ?? [])],
      });
    }
    sources.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.path.localeCompare(b.path));
    return { sources, notes: ownedPages.length, truncated };
  }

  /** The notes behind a card (`path` or `path#heading`) and the sources they cite (ADR 0011). */
  trail(botId: string, from: string[]): { notes: TrailNote[] } {
    const bot = this.requireBot(botId);
    const layout = this.layoutValue;
    const allFiles = this.visibleFiles();
    const fileMap = new Map(allFiles.map((f) => [f.path, f]));
    const wiki = this.citations.snapshot(allFiles.map((f) => f.path));
    const home = homeOf(bot);
    const isSource = (rel: string): boolean => layout.sources.length > 0 && within(rel, layout.sources);
    const isInside = (rel: string): boolean => home !== null && rel.startsWith(`${home}/`);

    const entries = from.map((s) => s.trim()).filter(Boolean).slice(0, 20);
    const notes: TrailNote[] = [];
    for (const raw of entries) {
      const hashIdx = raw.indexOf("#");
      const rawPath = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
      const heading = hashIdx >= 0 ? raw.slice(hashIdx + 1).trim() || undefined : undefined;
      let path: string;
      try {
        path = checkRead(this.root, rawPath);
      } catch (err) {
        if (err instanceof PolicyError) throw new BadRequest(err.message);
        throw err;
      }
      const abs = join(this.root, path);
      let st;
      try {
        st = statSync(abs);
      } catch {
        st = undefined;
      }
      if (!st || !st.isFile()) {
        notes.push({ path, title: fallbackTitle(path), ...(heading ? { heading } : {}), found: false, sources: [] });
        continue;
      }
      const row = this.files.row(path);
      const updated_at = row?.updated_at ?? new Date(st.mtimeMs).toISOString();
      const isPage = kindOf(path) === "page";
      const info = isPage ? this.citations.pageInfo(path, wiki) : undefined;
      const title = info?.title ?? fallbackTitle(path);
      const wantHeading = heading?.toLowerCase();
      const line = wantHeading ? info?.headingLines.get(wantHeading) : undefined;

      const bySource = new Map<string, SourceCitation>();
      for (const c of info?.cites ?? []) {
        if (wantHeading && !c.headings.some((h) => h.trim().toLowerCase() === wantHeading)) continue;
        if (!fileMap.has(c.target) || !isSource(c.target)) continue;
        const citeHeading = c.headings.length ? c.headings[c.headings.length - 1] : undefined;
        const prev = bySource.get(c.target);
        if (!prev || (!prev.heading && citeHeading)) {
          bySource.set(c.target, { path, title, ...(citeHeading ? { heading: citeHeading } : {}) });
        }
      }

      const sources: SourceRow[] = [];
      for (const [sp, cite] of bySource) {
        const sf = fileMap.get(sp);
        if (!sf) continue;
        const srow = this.files.row(sp);
        sources.push({
          path: sp,
          title: this.citations.titleOf(sp, wiki),
          kind: kindOf(sp),
          updated_at: srow?.updated_at ?? new Date(sf.mtime).toISOString(),
          inside: isInside(sp),
          cited_by: [cite],
        });
      }
      sources.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.path.localeCompare(b.path));
      notes.push({
        path,
        title,
        ...(heading ? { heading } : {}),
        found: true,
        updated_at,
        ...(line !== undefined ? { line } : {}),
        sources,
      });
    }
    return { notes };
  }

  private homeThreads(userId: string, bots = this.readableBots(this.getUser(userId))) {
    const active = new Set(bots.filter(b => !b.archived).map(b => b.def.id));
    return this.conversations.all(userId).filter(t => !t.archived && active.has(t.bot_id)
      && (t.origin !== "brief" || t.state === "waiting"));
  }

  /** Home and push use the same reader-visible events. Count-only callers pass
   * a zero file limit to skip materialising pages while retaining the total. */
  private homeNeeds(
    userId: string, bots: readonly Bot[], threads: readonly ThreadView[], asks: readonly OpenAsk[],
    nowMs: number, fileLimit: number,
  ) {
    const owner = this.getUser(userId)?.role === "owner";
    const asked = new Set(asks.map(a => a.thread_id));
    const outside = this.files.outsideReview(userId, path => within(path, this.layoutValue.hidden),
      path => within(path, this.layoutValue.sources), fileLimit);
    return {
      replies: threads.filter(t => t.unread && t.state !== "working" && t.state !== "waiting"
        && t.origin !== "trigger" && t.state !== "failed" && !asked.has(t.id)),
      waiting: threads.filter(t => t.state === "waiting"),
      failures: threads.filter(t => t.state === "failed" && nowMs - Date.parse(t.updated_at) < 24 * 3600_000),
      notes: this.notes.unresolved(userId),
      review: owner ? bots.filter(b => b.def.needs_review).map(b => ({ bot_id: b.def.id, bot: b.def.name })) : [],
      invalid: owner ? [
        ...(this.layoutError ? [{ folder: ".peers/layout.json", reason: this.layoutError }] : []),
        ...[...this.registry.invalid.entries()].map(([folder, reason]) => ({ folder, reason })),
      ] : [],
      lost: owner ? [...this.registry.lost.values()].map(d => ({ bot_id: d.id, bot: d.name, path: d.path ?? "" })) : [],
      outside_remaining: outside.remaining,
      outside_scope: outside.items,
    };
  }

  /** #37. Reuse the views already built for delivery. There is no need to
   * compute the task agenda, decision evidence or agent histories here. */
  private pushCounts(userId: string, threads: readonly ThreadView[], asks: readonly OpenAsk[], nowMs: number) {
    const viewer = this.getUser(userId);
    const owner = viewer?.role === "owner";
    const bots = this.readableBots(viewer);
    const n = this.homeNeeds(userId, bots, threads, asks, nowMs, 0);
    let brokenSpaces = 0;
    for (const bot of bots) {
      if (bot.archived) continue;
      const space = findSpace(this.root, bot);
      if (space && !this.checkSpaceCached(space).ok) brokenSpaces++;
    }
    const shared = asks.filter(a => a.message_id).length + n.failures.length + n.notes.length + brokenSpaces
      + n.review.length + n.invalid.length + n.lost.length + n.outside_remaining;
    const approvals = owner && this.t3Available ? n.waiting.length : 0;
    const proposals = owner ? this.assistants.proposals.list(userId, true).length : 0;
    return {
      badge: shared + approvals + proposals,
      // Updates can warrant a notification even with a clear badge. A private
      // assistant review never generates a quiet-hours notification.
      summaryCount: shared + n.waiting.length + n.replies.length,
    };
  }

  get t3Available(): boolean {
    return this.engine.kind === "t3" && !!this.settingsValue.t3_origin;
  }

  today(userId = this.primaryOwnerId, options: { visit?: boolean } = {}): Record<string, unknown> {
    const home: Record<string, unknown> = this.homeData(userId, options);
    if (this.getUser(userId)?.role === "owner") {
      const pending = this.assistants.proposals.list(userId,true);
      if (pending.length) home.connection_reviews = pending.map(({reason: _reason,...item}) => item);
    }
    if (!this.settingsValue.brief?.enabled || this.getUser(userId)?.role !== "owner") return home;
    const brief = this.morningBrief.today();
    return brief ? { ...home, brief } : home;
  }

  private briefFacts(day: string, previous?: MorningBrief): string[] {
    const userId = this.primaryOwnerId;
    const home = this.homeData(userId);
    const { needs_you: needs } = home;
    const names = (id: string): string => this.registry.get(id)?.def.name ?? id;
    const factGroups: string[] = [];
    const add = (label: string, items: string[], count = items.length): void => {
      if (count) factGroups.push(briefFactGroup(label, count, items));
    };
    add("Needs you", [
      ...needs.asks.map((x) => `${x.bot} asks: ${x.question}`),
      ...needs.waiting.map((x) => `${x.bot} needs approval: ${x.title}`),
      ...needs.failures.map((x) => `${x.bot} had a failed run: ${x.title}`),
      ...needs.replies.map((x) => `${x.bot} replied: ${x.title}`),
      ...needs.notes.map((x) => `${x.bot_id ? names(x.bot_id) : "Vault"}: a note needs attention on ${x.path}`),
      ...needs.review.map((x) => `${x.bot} needs a definition review`),
      ...needs.invalid.map((x) => `Invalid definition: ${x.folder}`),
      ...needs.lost.map((x) => `Missing agent: ${x.bot}`),
      ...needs.outside_scope.map((x) => `${x.bot} edited ${x.path} outside its scope`),
      ...needs.spaces.map((x) => `${x.bot}'s space needs attention`),
    ]);

    const since = previous?.at;
    const visiblePage = (p: string): boolean => kindOf(p) === "page" && !within(p, this.layoutValue.hidden);
    if (since) {
      const pages = this.db.prepare("SELECT path FROM vault_files WHERE updated_at > ? ORDER BY updated_at DESC, path").all(since) as { path: string }[];
      add("Pages changed", pages.filter((x) => visiblePage(x.path)).map((x) => x.path));
    } else {
      add("Pages changed", this.files.unseen(-1, userId).filter((x) => visiblePage(x.path)).map((x) => x.path));
    }

    const tasks = this.taskIndex.open().filter((x) => x.date && x.date <= day);
    add("Due today or overdue", tasks.map((x) => `${x.bot}: ${x.title} (${x.date}, ${x.path})`));
    const tz = validTimeZone(this.settingsValue.tz);
    const [year, month, date] = day.split("-").map(Number) as [number, number, number];
    const start = zonedTime(tz, year, month, date, 0, 0).toISOString();
    const tomorrow = dateAfterDays(this.clock.now(), tz, 1);
    const [nextYear, nextMonth, nextDate] = tomorrow.split("-").map(Number) as [number, number, number];
    const end = zonedTime(tz, nextYear, nextMonth, nextDate, 0, 0).toISOString();
    const coming = this.triggers.coming(Infinity).filter((x) => x.at < end);
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    add("Coming up today", coming.map((x) => `${x.bot} at ${time.format(new Date(x.at))}: ${x.prompt}`));

    const finished = this.db.prepare(
      `SELECT bot_id, status FROM vault_runs WHERE completed_at > ? AND origin != 'brief'
       ORDER BY completed_at DESC, rowid DESC`,
    ).all(since ?? start) as { bot_id: string; status: string }[];
    add("Runs since the last brief", finished.map((x) => `${names(x.bot_id)}: ${x.status}`));
    return factGroups;
  }

  private homeData(userId: string, { visit = false }: { visit?: boolean } = {}) {
    const bots = this.readableBots(this.getUser(userId));
    const names = (id: string): string => this.registry.get(id)?.def.name ?? id;
    const allThreads = this.conversations.all(userId);
    const activeBotIds = new Set(bots.filter((b) => !b.archived).map((b) => b.def.id));
    const visible = allThreads.filter((t) => !t.archived && activeBotIds.has(t.bot_id)
      && (t.origin !== "brief" || t.state === "waiting"));
    const openAsks = this.conversations.openAsks(visible);
    const needs = this.homeNeeds(userId, bots, visible, openAsks, this.clock.now().getTime(), visit ? Infinity : 60);
    const recent = this.files.recentForHome(userId, path => within(path, this.layoutValue.hidden));
    const changeCache = new Map<string, { path: string; author: string; author_name: string; at: string; created: boolean; kind: ReturnType<typeof kindOf> }>();
    const change = (f: HomeFileRow) => {
      const cached = changeCache.get(f.path);
      if (cached) return cached;
      const mapped = {
        path: f.path, author: f.author, author_name: this.authorName(f.author, userId), at: f.updated_at,
        created: !f.seen_hash, kind: kindOf(f.path),
      };
      changeCache.set(f.path, mapped);
      return mapped;
    };
    const visibleBotById = new Map(visible.map((t) => [t.id, t.bot_id]));
    const { tasks: openTasks, filesTruncated } = this.taskIndex.openWithMeta();
    const today = dateAfterDays(this.clock.now(), this.settingsValue.tz, 0);
    const spaces: {
      bot_id: string;
      bot: string;
      entry: string;
      status: string;
      ok: boolean;
      problems: number;
      stale: number;
      built_at?: string;
    }[] = [];
    const coming = this.triggers.coming(Infinity);
    const botStatuses = this.botStatusesFor(bots, userId, { allThreads, coming });
    for (let i = 0; i < bots.length; i++) {
      const b = bots[i]!;
      const st = botStatuses[i]!;
      const sp = st.space as { entry: string; ok: boolean; problems: number; stale: number; status?: string; built_at?: string } | undefined;
      if (!b.archived && sp) {
        spaces.push({
          bot_id: b.def.id,
          bot: b.def.name,
          entry: sp.entry,
          status: sp.status ?? "",
          ok: sp.ok,
          problems: sp.problems,
          stale: sp.stale,
          ...(sp.built_at ? { built_at: sp.built_at } : {}),
        });
      }
    }
    const spaceRank = (s: { ok: boolean; stale: number }): number => (!s.ok ? 0 : s.stale > 0 ? 1 : 2);
    spaces.sort((a, b) => {
      const r = spaceRank(a) - spaceRank(b);
      if (r !== 0) return r;
      const ta = a.built_at ? Date.parse(a.built_at) || 0 : 0;
      const tb = b.built_at ? Date.parse(b.built_at) || 0 : 0;
      if (ta !== tb) return tb - ta;
      return a.bot.localeCompare(b.bot);
    });
    return {
      checked_at: this.clock.now().toISOString(),
      agenda: homeAgenda(openTasks.slice(0, MAX_TASKS), today),
      home_pins: this.homePins.list(userId),
      ...(filesTruncated ? { task_file_limit: MAX_TASK_FILES }
        : { tasks_overdue: openTasks.filter((t) => t.date && t.date < today).length }),
      receipts: this.conversations.decisions.recent(userId, new Set(visible.map((t) => t.id)))
        .map((r) => ({ ...r, bot_id: visibleBotById.get(r.thread_id) ?? this.conversations.botOf(r.thread_id) })),
      working: visible.filter((t) => t.state === "working").map((t) => ({
        bot_id: t.bot_id, bot: names(t.bot_id), thread_id: t.id, title: t.title, at: t.updated_at, activity: t.activity,
      })),
      needs_you: {
        ...needs,
        asks: openAsks.map((a) => ({
          ...this.conversations.questionSummary(a.thread_id, a.message_id),
          bot_id: a.bot_id,
          bot: names(a.bot_id),
          thread_id: a.thread_id,
          message_id: a.message_id,
          question: a.question,
          answers: a.answers,
          at: a.at,
        })),
        replies: needs.replies
          .sort((a, b) => (b.last_run_at ?? "").localeCompare(a.last_run_at ?? ""))
          .map((t) => ({ bot_id: t.bot_id, bot: names(t.bot_id), thread_id: t.id, title: t.title, at: t.last_run_at })),
        waiting: needs.waiting.map((t) => ({ at: t.updated_at, bot_id: t.bot_id, bot: names(t.bot_id), thread_id: t.id, title: t.title })),
        failures: needs.failures
          .map((t) => ({ bot_id: t.bot_id, bot: names(t.bot_id), thread_id: t.id, title: t.title, detail: t.error, at: t.updated_at })),
        outside_scope: needs.outside_scope.map((f) => ({
          hash: f.hash, path: f.path, bot_id: f.author, bot: names(f.author), at: f.updated_at,
          ...(within(f.path, this.layoutValue.sources) ? { source: true } : {}),
        })),
        spaces: spaces.filter((s) => !s.ok),
      },
      changes: recent.files.slice(0, 30).map(change),
      ...(recent.notes ? { recent_notes: recent.notes.map(change) } : {}),
      coming_up: coming.slice(0, 8),
      next_actions: nextActions(openTasks, this.clock.now(), this.settingsValue.tz),
      tasks_open: openTasks.length,
      spaces,
      bots: botStatuses,
      demo: this.demoMode(),
    };
  }

  search(q: string, opts?: { includeHidden?: boolean }): SearchResult[] {
    const isHidden = (rel: string): boolean => within(rel, this.layoutValue.hidden);
    const visible = this.searchIndex.available
      ? this.searchIndex.search(q)
      : scanSearch(this.vault, q, SEARCH_MAX_RESULTS, undefined, { exclude: isHidden });
    if (!opts?.includeHidden || this.layoutValue.hidden.length === 0 || visible.length >= SEARCH_MAX_RESULTS) {
      return visible;
    }
    const hidden = scanSearch(this.vault, q, SEARCH_MAX_RESULTS - visible.length, undefined, { include: isHidden });
    return [...visible, ...hidden];
  }
}

export type AtomicExclusiveFs = {
  writeFileSync: (path: string, data: Buffer, opts: { mode: number; flag: string }) => void;
  linkSync: (existingPath: string, newPath: string) => void;
  unlinkSync: (path: string) => void;
  openSync: (path: string, flags: string, mode: number) => number;
  writeSync: (fd: number, buffer: Buffer, offset: number, length: number) => number;
  fsyncSync: (fd: number) => void;
  closeSync: (fd: number) => void;
};

const DEFAULT_ATOMIC_EXCLUSIVE_FS: AtomicExclusiveFs = {
  writeFileSync: (path, data, opts) => writeFileSync(path, data, opts),
  linkSync: (existingPath, newPath) => linkSync(existingPath, newPath),
  unlinkSync: (path) => unlinkSync(path),
  openSync: (path, flags, mode) => openSync(path, flags, mode),
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  fsyncSync: (fd) => fsyncSync(fd),
  closeSync: (fd) => closeSync(fd),
};

/** Error codes returned by `linkSync` on file systems or mounts without hard links. */
const HARD_LINK_UNSUPPORTED_CODES = new Set([
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "ENOSYS",
  "EXDEV",
  "EMLINK",
]);

/**
 * Write `data` to a new file at `abs` atomically without ever replacing an existing entry:
 * writes a sibling temporary file, links it to `abs` (failing with EEXIST if `abs` appeared
 * in between), and unlinks the temporary name. On disks or mounts that do not support hard
 * links, falls back to creating `abs` directly with `wx`, writing and fsyncing it, and
 * cleaning up `abs` if the write fails partway.
 */
export function writeFileAtomicExclusive(
  abs: string,
  data: Buffer,
  mode = 0o644,
  ops?: Partial<AtomicExclusiveFs>,
): void {
  const fsOps: AtomicExclusiveFs = ops ? { ...DEFAULT_ATOMIC_EXCLUSIVE_FS, ...ops } : DEFAULT_ATOMIC_EXCLUSIVE_FS;
  const tmp = `${abs}.${randomBytes(4).toString("hex")}.peers-tmp`;
  try {
    fsOps.writeFileSync(tmp, data, { mode, flag: "wx" });
    try {
      fsOps.linkSync(tmp, abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !HARD_LINK_UNSUPPORTED_CODES.has(code)) throw err;
      let fd: number | undefined;
      let created = false;
      try {
        fd = fsOps.openSync(abs, "wx", mode);
        created = true;
        let offset = 0;
        while (offset < data.length) {
          const written = fsOps.writeSync(fd, data, offset, data.length - offset);
          if (written <= 0) throw new Error("short write");
          offset += written;
        }
        fsOps.fsyncSync(fd);
        fsOps.closeSync(fd);
        fd = undefined;
      } catch (writeErr) {
        if (fd !== undefined) {
          try { fsOps.closeSync(fd); } catch { /* ignore */ }
        }
        if (created) {
          try { fsOps.unlinkSync(abs); } catch { /* ignore */ }
        }
        throw writeErr;
      }
    }
  } finally {
    try { fsOps.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export { BadRequest, Conflict, Forbidden, HttpError, NotFound } from "./http-errors.ts";

export function statusFor(err: unknown): number {
  if (err instanceof HttpError) return err.status;
  if (err instanceof AskConflictError) return err.status;
  if (err instanceof AnnotationForbiddenError) return err.status;
  if (err instanceof PolicyError) return 403;
  if (err instanceof Error && typeof (err as Error & { status?: unknown }).status === "number") {
    return (err as Error & { status: number }).status;
  }
  return 500;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
