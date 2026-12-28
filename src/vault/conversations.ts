/**
 * Conversations with bots (ADR 0003, PRODUCT.md §4.3).
 *
 * Each bot has as many conversations as the owner likes; each is a T3 thread in the bot's
 * project. The first message of every conversation carries the bot's brief. Writing
 * `@Name` in any message also sends it to that bot, as a new conversation that links back.
 * When a run ends, the conversation is saved as text so other bots can read it.
 */
import { randomUUID } from "node:crypto";
import { Decisions } from "./decisions.ts";
import { Conflict } from "./http-errors.ts";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Bot, BotRegistry } from "./bots.ts";
import {
  DemoEngine, isProvider, type BotEngine, type BotModel, type DemoHoldState, type EngineMessage, type EngineThread,
  type Thinking, type ThreadState,
} from "./engine.ts";
import { brief, forDisplay, mentions, parseAssistantReply, withContext, type Ask, type ChatAttachmentRef, type Speaker } from "./messages.ts";
import { T3Refusal } from "./t3/client.ts";
import type { RunMessageSummary } from "./runs.ts";
import { findSpace } from "./spaces.ts";
import type { Layout } from "./layout.ts";
import { getUser, primaryOwnerId, type VaultSettings, type VaultUser } from "./state.ts";

export type Origin = "chat" | "notes" | "trigger" | "mention" | "handoff" | "manual" | "setup" | "brief";

export type ModelLike = { provider?: string; model?: string; thinking?: string };

const THINKING = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

export function mergeModel(base: ModelLike, over?: BotModel): BotModel {
  const norm: BotModel = {};
  if (isProvider(base.provider)) norm.provider = base.provider;
  if (typeof base.model === "string" && base.model) norm.model = base.model;
  if (typeof base.thinking === "string" && THINKING.has(base.thinking)) norm.thinking = base.thinking as Thinking;
  if (!over) return norm;
  const cleanOver: BotModel = {
    ...(over.provider ? { provider: over.provider } : {}),
    ...(over.model ? { model: over.model } : {}),
    ...(over.thinking ? { thinking: over.thinking } : {}),
  };
  if (cleanOver.provider && cleanOver.provider !== norm.provider) return cleanOver;
  return { ...norm, ...cleanOver };
}

export class AskConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "AskConflictError";
  }
}

export type OpenAsk = {
  bot_id: string;
  thread_id: string;
  message_id: string;
  question: string;
  answers: string[];
  at: string;
};

export type ThreadView = {
  id: string;
  bot_id: string;
  title: string;
  origin: Origin;
  state: ThreadState;
  activity?: string;
  error?: string;
  created_at: string;
  updated_at: string;
  last_run_at?: string;
  unread: boolean;
  archived: boolean;
  trigger_id?: string;
  from_thread?: string;
  model?: { provider: string; model: string; thinking?: string };
  ask?: { message_id: string; question: string; answers: string[] };
};

export type MessageHandoff = {
  bot_id: string;
  bot: string;
  thread_id: string;
  summary: string;
};

export type DisplayMessage = {
  id: string;
  role: "owner" | "bot" | "trigger" | "system";
  text: string;
  at: string;
  streaming: boolean;
  notes?: { path: string; count: number };
  context?: string;
  author_id?: string;
  author_name?: string;
  attachments?: { id: string; name: string; mime: string; size?: number }[];
  run_id?: string;
  run?: RunMessageSummary;
  handoffs?: MessageHandoff[];
  plain?: true;
};

type Row = { thread_id: string; bot_id: string; origin: Origin; trigger_id: string | null; from_thread: string | null; seen_at: string | null; created_at: string };

export type Context = { path?: string; selection?: string; attachments?: ChatAttachmentRef[] };

const DEMO_HOLDS: Record<DemoHoldState, { title: string; messages: { role: "user" | "assistant"; text: string }[] }> = {
  working: {
    title: "Rebuild the timeline",
    messages: [{ role: "user", text: "Rebuild the timeline so it reads well on a phone." }],
  },
  waiting: {
    title: "Check the income summary",
    messages: [{ role: "user", text: "Check the income summary against last year's." }],
  },
  replied: {
    title: "Kitchen fund and the oven",
    messages: [
      { role: "user", text: "Can the kitchen fund cover a new oven?" },
      { role: "assistant", text: "Yes, if the oven stays under $2,400. The rest of the fund is set aside for the tiles." },
    ],
  },
  asks: {
    title: "Mobile QA date",
    messages: [
      { role: "user", text: "Can we test on phones earlier?" },
      {
        role: "assistant",
        text: [
          "We can ask Maya about testing sooner.",
          "",
          "```peers-ask",
          "question: Move mobile QA two days earlier?",
          "context: " + JSON.stringify({
            why: "We’d gain two days for review.", caution: "Maya hasn’t confirmed Tuesday.",
            watch: "Projects/Website Relaunch/Launch plan.md",
            sources: [
              { path: "Sources/Email - Maya mobile QA update.md", quote: "I am still on track to finish mobile QA by March 11 once content locks." },
              { path: "Sources/Kickoff notes - Website Relaunch.md", quote: "**March 13** — Final review (Sam)" },
            ],
          }),
          "- Propose Tue 9 Mar",
          "- Keep Thu 11 Mar",
          "```",
        ].join("\n"),
      },
    ],
  },
};

export class Conversations {
  private readonly db: DatabaseSync;
  private readonly engine: BotEngine;
  private readonly registry: BotRegistry;
  private readonly root: string;
  readonly transcriptsDir: string;
  /** Where app servers log (ADR 0007), for the brief. */
  readonly appLogsDir: string;
  /** Where the space kit guide is copied for agents (ADR 0011). */
  readonly spaceGuidePath: string;
  private readonly settings: () => VaultSettings;
  private readonly layout: () => Layout;
  private readonly now: () => Date;
  private readonly changed: (botId: string, thread: ThreadView) => void;
  private readonly defaultUserId: () => string;
  private readonly usersFn: () => VaultUser[];
  private readonly exported = new Map<string, string>();
  private readonly threadMeta = new Map<string, { bot_id: string; origin: Origin }>();
  readonly decisions: Decisions;
  private asks = new Map<string, Ask & { message_id: string; at: string }>();
  private readonly askGen = new Map<string, number>();
  private readonly answering = new Set<string>();
  private readonly handoffsInFlight = new Set<string>();

  constructor(args: {
    db: DatabaseSync; engine: BotEngine; registry: BotRegistry; root: string; stateDir: string;
    settings: () => VaultSettings; layout: () => Layout; now: () => Date; onChange: (botId: string, thread: ThreadView) => void;
    defaultUserId?: () => string;
    users?: () => VaultUser[];
  }) {
    this.db = args.db;
    this.decisions = new Decisions(args);
    this.engine = args.engine;
    this.registry = args.registry;
    this.root = args.root;
    this.transcriptsDir = join(args.stateDir, "conversations");
    this.appLogsDir = join(args.stateDir, "apps");
    this.spaceGuidePath = join(args.stateDir, "guides", "space-kit.md");
    this.settings = args.settings;
    this.layout = args.layout;
    this.now = args.now;
    this.changed = args.onChange;
    this.defaultUserId = args.defaultUserId ?? (() => primaryOwnerId(this.db));
    this.usersFn = args.users ?? (() => []);
    mkdirSync(this.transcriptsDir, { recursive: true, mode: 0o700 });
  }

  private row(threadId: string): Row | undefined {
    const r = this.db.prepare("SELECT * FROM vault_threads WHERE thread_id = ?").get(threadId) as Row | undefined;
    if (r) this.threadMeta.set(r.thread_id, { bot_id: r.bot_id, origin: r.origin });
    return r;
  }

  /** Fast immutable thread metadata lookup (bot_id + origin) without re-querying SQLite on streaming deltas. */
  metaOf(threadId: string): { bot_id: string; origin: Origin } | undefined {
    const cached = this.threadMeta.get(threadId);
    if (cached) return cached;
    const r = this.db.prepare("SELECT bot_id, origin FROM vault_threads WHERE thread_id = ?").get(threadId) as { bot_id: string; origin: Origin } | undefined;
    if (r) this.threadMeta.set(threadId, r);
    return r;
  }

  botOf(threadId: string): string | undefined {
    return this.metaOf(threadId)?.bot_id;
  }

  // ------------------------------------------------------------------ projects

  /**
   * The vault's T3 project. All agents share it, rooted at the vault, so every agent's working
   * directory is the vault root; the brief says what each one looks after.
   */
  async project(): Promise<string> {
    const row = this.db.prepare("SELECT value FROM vault_meta WHERE key = 'project'").get() as { value?: string } | undefined;
    let known: { id?: string; path?: string } = {};
    try { known = row?.value ? JSON.parse(row.value) : {}; } catch { known = {}; }
    if (known.id && known.path === this.root && this.verified.has(known.id)) return known.id;
    const id = await this.engine.ensureProject(this.root, this.settings().name, known.path === this.root ? known.id : undefined);
    this.db.prepare("INSERT INTO vault_meta (key, value) VALUES ('project', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ id, path: this.root }));
    this.verified.add(id);
    return id;
  }

  private readonly verified = new Set<string>();

  // ------------------------------------------------------------------ sending

  briefFor(bot: Bot): string {
    const s = this.settings();
    const date = new Intl.DateTimeFormat("en-GB", {
      timeZone: s.tz, weekday: "long", day: "numeric", month: "long", year: "numeric",
    }).format(this.now());
    const layout = this.layout();
    const space = findSpace(this.root, bot);
    const activeUsers = this.usersFn().filter((u) => !u.disabled_at);
    return brief({
      botName: bot.def.name,
      kind: bot.kind,
      home: bot.path,
      ...(bot.front ? { front: bot.front } : {}),
      vaultRoot: this.root,
      owner: s.owner,
      date,
      ...(bot.def.instructions ? { instructions: bot.def.instructions } : {}),
      writeHint: this.registry.writeHint(bot),
      memoryPath: this.registry.memoryPath(bot),
      otherBots: this.registry.list().filter((b) => b.def.id !== bot.def.id && !b.archived)
        .map((b) => ({ name: b.def.name, path: b.kind === "vault" ? "everything no other agent looks after" : b.kind === "folder" ? `${b.path}/` : b.path })),
      rules: layout.rules,
      readonly: layout.readonly,
      sources: layout.sources,
      conversationsDir: this.transcriptsDir,
      appLogsDir: this.appLogsDir,
      ...(space ? { space: { entry: space.entry, guide: this.spaceGuidePath } } : {}),
      ...(activeUsers.length > 1 ? { users: activeUsers.map((u) => ({ name: u.name, role: u.role })) } : {}),
    });
  }

  /** Start a conversation with a bot. The message is sent after the bot's brief. */
  async start(
    bot: Bot,
    text: string,
    opts: { origin: Origin; title?: string; trigger_id?: string; from_thread?: string; model?: BotModel; speaker?: Speaker;
      threadId?: string; messageId?: string; beforeDispatch?: () => void },
  ): Promise<string> {
    const projectId = await this.project();
    const model = mergeModel({ ...this.settings().default_model, ...(bot.def.model ?? {}) }, opts.model);
    const title = (opts.title ?? titleFrom(text)).slice(0, 120);
    const threadId = await this.engine.launch({
      projectId, title, model, text: `${this.briefFor(bot)}\n\n${text}`,
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
      ...(opts.beforeDispatch ? { beforeDispatch: opts.beforeDispatch } : {}),
    });
    const nowIso = this.now().toISOString();
    const readerId = opts.speaker?.id ?? this.defaultUserId();
    this.db.prepare(
      `INSERT OR IGNORE INTO vault_threads (thread_id, bot_id, origin, trigger_id, from_thread, seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    ).run(threadId, bot.def.id, opts.origin, opts.trigger_id ?? null, opts.from_thread ?? null, nowIso);
    this.threadMeta.set(threadId, { bot_id: bot.def.id, origin: opts.origin });
    if (opts.origin !== "trigger" && opts.origin !== "mention" && opts.origin !== "handoff") {
      this.db.prepare(
        `INSERT INTO vault_thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id, thread_id) DO UPDATE SET seen_at = excluded.seen_at`,
      ).run(readerId, threadId, nowIso);
    }
    const view = this.view(threadId, readerId);
    if (view) this.changed(bot.def.id, view);
    return threadId;
  }

  /** Change the model and effort for a conversation from its next message on. */
  async setModel(threadId: string, model: BotModel): Promise<void> {
    const row = this.row(threadId);
    if (!row) throw new Error(`no conversation ${threadId}`);
    const thread = this.engine.thread(threadId);
    // Both the dedicated model endpoint and a message carrying a model go here.
    if (thread?.state === "working") throw new Conflict("Wait for this run to finish before changing its model.");
    await this.engine.setModel(threadId, mergeModel(thread?.model ?? {}, model));
    const view = this.view(threadId);
    if (view) this.changed(row.bot_id, view);
  }

  /** Demo only: hold a conversation of `bot` in a state. Returns its id. */
  async hold(bot: Bot, state: DemoHoldState): Promise<string> {
    const engine = this.engine;
    if (!(engine instanceof DemoEngine)) throw new Error("demo states need the demo engine");
    const projectId = await this.project();
    const { title, messages } = DEMO_HOLDS[state];
    const id = engine.hold({
      key: `${bot.path}=${state}`, projectId, title,
      state: state === "replied" || state === "asks" ? "idle" : state, messages,
    });
    const now = this.now().toISOString();
    this.db.prepare(
      `INSERT OR IGNORE INTO vault_threads (thread_id, bot_id, origin, trigger_id, from_thread, seen_at, created_at)
       VALUES (?, ?, 'manual', NULL, NULL, NULL, ?)`,
    ).run(id, bot.def.id, now);
    if (state === "replied" || state === "asks") {
      this.db.prepare("DELETE FROM vault_thread_reads WHERE thread_id = ?").run(id);
    } else {
      const active = this.usersFn().filter((u) => !u.disabled_at);
      const ids = active.length ? active.map((u) => u.id) : [this.defaultUserId()];
      const stmt = this.db.prepare(
        `INSERT INTO vault_thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id, thread_id) DO UPDATE SET seen_at = excluded.seen_at`,
      );
      for (const uid of ids) stmt.run(uid, id, now);
    }
    await this.refreshAsk(id);
    const view = this.view(id);
    if (view) this.changed(bot.def.id, view);
    return id;
  }

  /** Add a message to a conversation; it runs after anything already running there. */
  async post(threadId: string, text: string, opts: { askMessageId?: string; choice?: string; clientKey?: string; speaker?: Speaker; markRead?: boolean;
    messageId?: string; beforeDispatch?: () => void } = {}): Promise<void> {
    if (!this.row(threadId)) throw new Error(`no conversation ${threadId}`);
    const askMessageId = opts.askMessageId;
    const answerKey = askMessageId ? `${threadId}:${askMessageId}` : undefined;
    if (askMessageId) {
      const curAsk = this.asks.get(threadId);
      const view = this.view(threadId, opts.speaker?.id);
      if (!curAsk || curAsk.message_id !== askMessageId || this.answering.has(answerKey!)
        || !curAsk.answers.includes(opts.choice ?? text) || this.decisions.claimed(threadId, askMessageId)
        || !view || view.archived || view.state === "working" || view.state === "waiting") {
        throw new AskConflictError("This question is unavailable. Check the conversation.");
      }
      this.answering.add(answerKey!);
    }
    const prevAsk = this.asks.get(threadId);
    const gen = (this.askGen.get(threadId) ?? 0) + 1;
    this.askGen.set(threadId, gen);
    this.asks.delete(threadId);
    let claimed = false;
    const message = askMessageId ? randomUUID() : "";
    try {
      if (askMessageId) {
        const user = opts.speaker?.id ?? this.defaultUserId();
        const reserve = () => {
          claimed = this.decisions.claim({
            thread: threadId, question: askMessageId, user, choice: opts.choice ?? text,
            message, key: opts.clientKey ?? "", watch: prevAsk?.context?.watch,
          });
          if (!claimed) throw new AskConflictError("This question is unavailable. Check the conversation.");
        };
        await this.engine.send(threadId, text, { messageId: message, beforeDispatch: () => {
          opts.beforeDispatch?.();
          const cur = this.view(threadId, user);
          if (this.askGen.get(threadId) !== gen || !cur || cur.archived || cur.state === "working"
            || cur.state === "waiting" || this.registry.get(cur.bot_id)?.archived !== false) {
            throw new AskConflictError("This question changed. Check the conversation.");
          }
          reserve();
        } });
        // Some test and legacy engines accept synchronously without a dispatch hook.
        if (!claimed) reserve();
        this.decisions.confirm(threadId, askMessageId, message);
      } else if (opts.beforeDispatch || opts.messageId) {
        await this.engine.send(threadId, text, opts);
      } else {
        await this.engine.send(threadId, text);
      }
      if (opts.markRead !== false) {
        this.markRead(threadId, undefined, opts.speaker?.id ?? this.defaultUserId());
      }
    } catch (err) {
      if (claimed && askMessageId && err instanceof T3Refusal) {
        claimed = !this.decisions.release(threadId, askMessageId, message);
      }
      if (!claimed && prevAsk && this.askGen.get(threadId) === gen) {
        this.asks.set(threadId, prevAsk);
      }
      throw err;
    } finally {
      if (answerKey) this.answering.delete(answerKey);
    }
  }

  /**
   * A message from a user: into an existing conversation, or a new one with `botId`.
   * Every other bot it @mentions gets it too, as a new conversation of its own.
   */
  async fromOwner(args: {
    botId: string; threadId?: string; text: string; context?: Context; model?: BotModel; askMessageId?: string; speaker?: Speaker;
    clientKey?: string; beforeDispatch?: () => void;
  }): Promise<{
    thread_id: string; mentioned: { bot_id: string; name: string; thread_id: string }[];
  }> {
    const bot = this.registry.get(args.botId);
    if (!bot) throw new Error(`no bot ${args.botId}`);
    const names = this.registry.list().filter((b) => !b.archived && !b.def.paused && !b.def.needs_review).map((b) => b.def.name);
    const others = (args.askMessageId ? [] : mentions(args.text, names)).map((n) => this.registry.byName(n))
      .filter((b): b is Bot => !!b && b.def.id !== bot.def.id);
    const body = withContext(args.text, { ...args.context, ...(others.length ? { alsoTo: others.map((b) => b.def.name) } : {}) }, args.speaker);
    let threadId = args.threadId;
    if (threadId) {
      if (this.botOf(threadId) !== bot.def.id) throw new Error("that conversation belongs to another bot");
      if (args.model) await this.setModel(threadId, args.model);
      await this.post(threadId, body, {
        ...(args.askMessageId ? { askMessageId: args.askMessageId, choice: args.text, clientKey: args.clientKey,
          beforeDispatch: args.beforeDispatch } : {}),
        ...(args.speaker ? { speaker: args.speaker } : {}),
      });
    } else {
      threadId = await this.start(bot, body, {
        origin: "chat",
        ...(args.model ? { model: args.model } : {}),
        ...(args.speaker ? { speaker: args.speaker } : {}),
      });
    }
    const mentioned: { bot_id: string; name: string; thread_id: string }[] = [];
    for (const other of others) {
      const id = await this.start(other, withContext(args.text, { ...args.context, from: bot.def.name }, args.speaker), {
        origin: "mention", from_thread: threadId,
        ...(args.speaker ? { speaker: args.speaker } : {}),
      });
      mentioned.push({ bot_id: other.def.id, name: other.def.name, thread_id: id });
    }
    return { thread_id: threadId, mentioned };
  }

  // ------------------------------------------------------------------ reading

  seenAt(threadId: string, userId = this.defaultUserId()): string | undefined {
    return (this.db.prepare(
      "SELECT seen_at FROM vault_thread_reads WHERE user_id = ? AND thread_id = ?",
    ).get(userId, threadId) as { seen_at?: string } | undefined)?.seen_at;
  }

  /** Seed read receipts for a newly added user so existing threads do not appear unread (ADR 0014). */
  seedUserReads(userId: string, atIso: string): void {
    const rows = this.db.prepare("SELECT thread_id FROM vault_threads").all() as { thread_id: string }[];
    if (!rows.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO vault_thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { thread_id } of rows) {
        const last = this.engine.thread(thread_id)?.lastRunAt;
        const seen = last && last > atIso ? last : atIso;
        stmt.run(userId, thread_id, seen);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
  }

  private buildView(row: Row, seen: string | undefined, isOwner: boolean, now: string): ThreadView | undefined {
    this.threadMeta.set(row.thread_id, { bot_id: row.bot_id, origin: row.origin });
    if (row.origin === "brief" && !isOwner) return undefined;
    const threadId = row.thread_id;
    const t = this.engine.thread(threadId);
    const lastRun = t?.lastRunAt;
    const state = t?.state ?? "idle";
    const archived = t?.archived ?? false;
    const activity = !archived && state === "working" ? this.engine.activity?.(threadId) : undefined;
    const ask = !archived && state !== "working" && state !== "waiting" ? this.asks.get(threadId) : undefined;
    return {
      id: threadId,
      bot_id: row.bot_id,
      title: t?.title ?? "Conversation",
      origin: row.origin,
      state,
      ...(activity ? { activity } : {}),
      ...(t?.error ? { error: t.error } : {}),
      created_at: t?.createdAt ?? row.created_at ?? now,
      updated_at: t?.updatedAt ?? row.created_at ?? now,
      ...(lastRun ? { last_run_at: lastRun } : {}),
      unread: row.origin !== "brief" && !!lastRun && (!seen || lastRun > seen),
      archived,
      ...(row.trigger_id ? { trigger_id: row.trigger_id } : {}),
      ...(row.from_thread ? { from_thread: row.from_thread } : {}),
      ...(t?.model ? { model: t.model } : {}),
      ...(ask ? { ask: { message_id: ask.message_id, question: ask.question, answers: [...ask.answers] } } : {}),
    };
  }

  view(
    threadId: string,
    userId = this.defaultUserId(),
    preloaded?: { row: Row; seen: string | undefined; isOwner: boolean; now: string },
  ): ThreadView | undefined {
    if (preloaded) {
      return this.buildView(preloaded.row, preloaded.seen, preloaded.isOwner, preloaded.now);
    }
    const row = this.row(threadId);
    if (!row) return undefined;
    const isOwner = row.origin === "brief" ? getUser(this.db, userId)?.role === "owner" : true;
    if (!isOwner) return undefined;
    const seen = this.seenAt(threadId, userId);
    return this.buildView(row, seen, true, this.now().toISOString());
  }

  list(botId: string, opts: { archived?: boolean } = {}, userId = this.defaultUserId()): ThreadView[] {
    const rows = this.db.prepare(
      `SELECT t.thread_id, t.bot_id, t.origin, t.trigger_id, t.from_thread, t.seen_at, t.created_at,
              r.seen_at AS user_seen_at
       FROM vault_threads t
       LEFT JOIN vault_thread_reads r ON r.thread_id = t.thread_id AND r.user_id = ?
       WHERE t.bot_id = ?`,
    ).all(userId, botId) as (Row & { user_seen_at: string | null })[];
    if (!rows.length) return [];
    const hasBrief = rows.some((r) => r.origin === "brief");
    const isOwner = hasBrief ? getUser(this.db, userId)?.role === "owner" : true;
    const now = this.now().toISOString();
    const wantArchived = !!opts.archived;
    const out: ThreadView[] = [];
    for (const r of rows) {
      const v = this.view(r.thread_id, userId, { row: r, seen: r.user_seen_at ?? undefined, isOwner, now });
      if (v && v.archived === wantArchived) out.push(v);
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  all(userId = this.defaultUserId()): ThreadView[] {
    const rows = this.db.prepare(
      `SELECT t.thread_id, t.bot_id, t.origin, t.trigger_id, t.from_thread, t.seen_at, t.created_at,
              r.seen_at AS user_seen_at
       FROM vault_threads t
       LEFT JOIN vault_thread_reads r ON r.thread_id = t.thread_id AND r.user_id = ?`,
    ).all(userId) as (Row & { user_seen_at: string | null })[];
    if (!rows.length) return [];
    const hasBrief = rows.some((r) => r.origin === "brief");
    const isOwner = hasBrief ? getUser(this.db, userId)?.role === "owner" : true;
    const now = this.now().toISOString();
    const out: ThreadView[] = [];
    for (const r of rows) {
      const v = this.view(r.thread_id, userId, { row: r, seen: r.user_seen_at ?? undefined, isOwner, now });
      if (v) out.push(v);
    }
    return out;
  }

  /** The newest conversation a trigger started, to keep its runs in one place. */
  triggerThread(botId: string, triggerId: string): ThreadView | undefined {
    const userId = this.defaultUserId();
    const rows = this.db.prepare(
      `SELECT t.thread_id, t.bot_id, t.origin, t.trigger_id, t.from_thread, t.seen_at, t.created_at,
              r.seen_at AS user_seen_at
       FROM vault_threads t
       LEFT JOIN vault_thread_reads r ON r.thread_id = t.thread_id AND r.user_id = ?
       WHERE t.bot_id = ? AND t.trigger_id = ?
       ORDER BY t.created_at DESC`,
    ).all(userId, botId, triggerId) as (Row & { user_seen_at: string | null })[];
    if (!rows.length) return undefined;
    const now = this.now().toISOString();
    for (const r of rows) {
      const v = this.view(r.thread_id, userId, { row: r, seen: r.user_seen_at ?? undefined, isOwner: true, now });
      if (v && !v.archived) return v;
    }
    return undefined;
  }

  async messages(threadId: string): Promise<DisplayMessage[]> {
    const row = this.row(threadId);
    if (!row) throw new Error(`no conversation ${threadId}`);
    const byMsg = this.handoffsForThread(threadId);
    return (await this.engine.messages(threadId))
      .map((m) => {
        const d = display(m, row.origin);
        const list = d.role === "bot" ? byMsg.get(m.id) : undefined;
        return list?.length ? { ...d, handoffs: list } : d;
      })
      .filter((m) => m.text || m.notes || m.streaming || (m.attachments?.length ?? 0) > 0 || (m.handoffs?.length ?? 0) > 0);
  }

  private handoffsForThread(threadId: string): Map<string, MessageHandoff[]> {
    const out = new Map<string, MessageHandoff[]>();
    let rows: { source_message_id: string; target_bot_id: string; target_thread_id: string; summary: string }[];
    try {
      rows = this.db.prepare(
        `SELECT source_message_id, target_bot_id, target_thread_id, summary
         FROM vault_handoffs WHERE source_thread_id = ? ORDER BY created_at`,
      ).all(threadId) as typeof rows;
    } catch {
      return out;
    }
    for (const r of rows) {
      const bot = this.registry.get(r.target_bot_id)?.def.name ?? r.target_bot_id;
      const list = out.get(r.source_message_id) ?? [];
      list.push({ bot_id: r.target_bot_id, bot, thread_id: r.target_thread_id, summary: r.summary });
      out.set(r.source_message_id, list);
    }
    return out;
  }

  unread(botId: string, userId = this.defaultUserId()): number {
    return this.list(botId, {}, userId).filter((t) => t.unread).length;
  }

  stateOf(botId: string): ThreadState {
    const threads = this.list(botId);
    if (threads.some((t) => t.state === "working")) return "working";
    if (threads.some((t) => t.state === "waiting")) return "waiting";
    return "idle";
  }

  workingBots(): Set<string> {
    const out = new Set<string>();
    for (const t of this.engine.threads()) {
      if (t.state !== "working") continue;
      const bot = this.botOf(t.id);
      if (bot) out.add(bot);
    }
    return out;
  }

  /** The user has read the conversation up to `upTo` (or its latest reply). Never moves `seen_at` backward. */
  markRead(threadId: string, upTo?: string, userId = this.defaultUserId()): void {
    const row = this.row(threadId);
    if (!row) return;
    const now = this.now().toISOString();
    const last = this.engine.thread(threadId)?.lastRunAt;
    const target = upTo && upTo.trim() ? upTo.trim() : (last && last > now ? last : now);
    const current = this.seenAt(threadId, userId);
    if (current && target <= current) return;
    this.db.prepare(
      `INSERT INTO vault_thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id, thread_id) DO UPDATE SET seen_at = excluded.seen_at`,
    ).run(userId, threadId, target);
  }

  async stop(threadId: string): Promise<void> {
    await this.engine.interrupt(threadId);
  }

  async stopBot(botId: string, userId = this.defaultUserId()): Promise<number> {
    const working = this.list(botId, {}, userId).filter((t) => t.state === "working");
    for (const t of working) await this.engine.interrupt(t.id);
    return working.length;
  }

  async archive(threadId: string): Promise<void> {
    this.askGen.set(threadId, (this.askGen.get(threadId) ?? 0) + 1);
    this.asks.delete(threadId);
    await this.engine.archive(threadId);
  }

  // ------------------------------------------------------------------ open questions (ADR 0013)

  /** A4: read the open question of one conversation again. */
  async refreshAsk(threadId: string): Promise<void> {
    const gen = (this.askGen.get(threadId) ?? 0) + 1;
    this.askGen.set(threadId, gen);
    this.asks.delete(threadId);
    const v = this.view(threadId);
    if (!v || v.archived || v.state === "working" || v.origin === "brief") return;
    try {
      const msgs = await this.engine.messages(threadId);
      if (this.askGen.get(threadId) !== gen) return;
      const cur = this.view(threadId);
      if (!cur || cur.archived || cur.state === "working") return;
      const last = msgs[msgs.length - 1];
      if (!last || last.role !== "assistant" || last.streaming) return;
      const parsed = parseAssistantReply(last.text);
      if (parsed.ask && cur.state !== "waiting" && !this.decisions.claimed(threadId, last.id)) {
        this.decisions.remember(threadId, last.id, parsed.ask.context);
        this.asks.set(threadId, { ...parsed.ask, message_id: last.id, at: last.createdAt });
      }
    } catch {
      /* ignore: leave no entry */
    }
  }

  /**
   * Dispatch trailing `peers-handoff` requests from a human-started conversation (depth 1).
   * Never fires from triggers, briefs, mentions, or other handoffs, and records each delivery
   * in `vault_handoffs` so restarts or duplicate events never re-send.
   */
  async processHandoffs(threadId: string): Promise<number> {
    const v = this.view(threadId);
    if (!v || v.archived || v.state === "working") return 0;
    if (v.origin !== "chat" && v.origin !== "notes" && v.origin !== "manual") return 0;
    const sourceBot = this.registry.get(v.bot_id);
    if (!sourceBot) return 0;

    let msgs: EngineMessage[];
    try {
      msgs = await this.engine.messages(threadId);
    } catch {
      return 0;
    }
    const last = msgs[msgs.length - 1];
    if (!last || last.role !== "assistant" || last.streaming) return 0;
    const { handoffs } = parseAssistantReply(last.text);
    if (!handoffs.length) return 0;

    const seenTargets = new Set<string>();
    let dispatched = 0;
    for (const h of handoffs) {
      const target = this.registry.byNameOrPath(h.to);
      if (!target || target.def.id === sourceBot.def.id || target.archived || target.def.paused || target.def.needs_review) {
        continue;
      }
      if (seenTargets.has(target.def.id)) continue;
      seenTargets.add(target.def.id);

      const lockKey = `${threadId}\0${last.id}\0${target.def.id}`;
      if (this.handoffsInFlight.has(lockKey)) continue;
      try {
        const exists = this.db.prepare(
          "SELECT 1 FROM vault_handoffs WHERE source_thread_id = ? AND source_message_id = ? AND target_bot_id = ?",
        ).get(threadId, last.id, target.def.id);
        if (exists) continue;
      } catch {
        continue;
      }

      this.handoffsInFlight.add(lockKey);
      try {
        const summary = h.message.replace(/\s+/g, " ").trim().slice(0, 140);
        const body = withContext(h.message, { handoffFrom: sourceBot.def.name });
        const targetThreadId = await this.start(target, body, {
          origin: "handoff",
          from_thread: threadId,
          title: titleFrom(`From ${sourceBot.def.name}: ${summary}`),
        });
        this.db.prepare(
          `INSERT OR IGNORE INTO vault_handoffs
             (source_thread_id, source_message_id, target_bot_id, target_thread_id, summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(threadId, last.id, target.def.id, targetThreadId, summary, this.now().toISOString());
        dispatched++;
      } catch {
        /* best effort: never break source turn completion */
      } finally {
        this.handoffsInFlight.delete(lockKey);
      }
    }

    if (dispatched > 0) {
      const refreshed = this.view(threadId);
      if (refreshed) this.changed(refreshed.bot_id, refreshed);
    }
    return dispatched;
  }

  /** A4: read the open questions of all non-archived conversations that have run, once at start. */
  async refreshAsks(): Promise<void> {
    const threads = this.all()
      .filter((t) => !t.archived && !!t.last_run_at)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    for (const t of threads) await this.refreshAsk(t.id);
  }

  questionSummary(thread: string, message: string) {
    const open = this.asks.get(thread);
    if (!open?.context || open.message_id !== message) return {};
    const { why, caution, sources } = open.context;
    return { ...(why ? { why } : {}), ...(caution ? { caution } : {}), ...(sources ? { source_count: sources.length } : {}) };
  }

  decision(thread: string, message: string, user: string, key: string) {
    const recorded = this.decisions.outcome(thread, message, user, key);
    if (recorded) return recorded;
    if (this.answering.has(`${thread}:${message}`)) return { state: "unknown" };
    const open = this.asks.get(thread);
    const view = this.view(thread, user);
    if (open?.message_id !== message || view?.ask?.message_id !== message || view.state === "waiting") {
      return { state: "unavailable" };
    }
    return { state: "open", sources: this.decisions.sources(thread, message, open.context) };
  }

  /** A4: the open questions, for Home. Pass `threads` to reuse already-built views. */
  openAsks(threads?: readonly ThreadView[]): OpenAsk[] {
    const byId = threads ? new Map(threads.map((t) => [t.id, t])) : undefined;
    const out: OpenAsk[] = [];
    for (const [threadId, entry] of this.asks) {
      const v = byId ? byId.get(threadId) : this.view(threadId);
      if (!v || v.archived || v.state === "working" || v.state === "waiting") continue;
      out.push({
        bot_id: v.bot_id,
        thread_id: threadId,
        message_id: entry.message_id,
        question: entry.question,
        answers: [...entry.answers],
        at: entry.at,
      });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  /** Open questions belonging to one agent, newest first. */
  openAsksFor(botId: string, threads?: readonly ThreadView[]): OpenAsk[] {
    if (this.asks.size === 0) return [];
    const byId = threads ? new Map(threads.map((t) => [t.id, t])) : undefined;
    const out: OpenAsk[] = [];
    for (const [threadId, entry] of this.asks) {
      const v = byId ? byId.get(threadId) : this.view(threadId);
      if (!v || v.bot_id !== botId || v.archived || v.state === "working" || v.state === "waiting") continue;
      out.push({
        bot_id: v.bot_id,
        thread_id: threadId,
        message_id: entry.message_id,
        question: entry.question,
        answers: [...entry.answers],
        at: entry.at,
      });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  // ------------------------------------------------------------------ engine updates

  /** An engine thread changed. Returns the view when it is one of ours. */
  onEngine(t: EngineThread): ThreadView | undefined {
    if (t.state === "working" || t.archived) {
      this.askGen.set(t.id, (this.askGen.get(t.id) ?? 0) + 1);
      this.asks.delete(t.id);
    }
    const view = this.view(t.id);
    if (!view) return undefined;
    this.changed(view.bot_id, view);
    if (t.state !== "working" && t.lastRunAt && this.exported.get(t.id) !== t.lastRunAt) {
      this.exported.set(t.id, t.lastRunAt);
      if (view.origin === "brief") {
        // Keep the brief and its facts private and record its completion as read.
        for (const user of this.usersFn()) {
          if (user.role === "owner" && !user.disabled_at) this.markRead(t.id, t.lastRunAt, user.id);
        }
      } else {
        void this.exportTranscript(view).catch(() => { /* best effort */ });
        void this.refreshAsk(t.id).then(() => {
          const v = this.view(t.id);
          if (v) this.changed(v.bot_id, v);
        });
        void this.processHandoffs(t.id);
      }
    }
    return view;
  }

  /** Save a conversation as text where other bots can read it. */
  async exportTranscript(view: ThreadView): Promise<void> {
    const bot = this.registry.get(view.bot_id);
    if (!bot) return;
    const dir = join(this.transcriptsDir, safeName(bot.def.name));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const owner = this.settings().owner;
    const msgs = await this.messages(view.id);
    const name = `${view.created_at.slice(0, 10)} ${safeName(view.title)} (${view.id.slice(0, 8)}).md`;
    // A renamed conversation keeps one file.
    for (const f of readdirSync(dir)) if (f.endsWith(`(${view.id.slice(0, 8)}).md`) && f !== name) unlinkSync(join(dir, f));
    const body = [
      `# ${view.title}`, "",
      `${bot.def.name} · ${view.origin} · started ${view.created_at}`, "",
      ...msgs.map((m) => {
        const who = m.role === "owner" ? (m.author_name ?? owner) : m.role === "bot" ? bot.def.name : m.role === "trigger" ? "Trigger" : "System";
        const notes = m.notes ? ` (sent ${m.notes.count} note${m.notes.count === 1 ? "" : "s"} on ${m.notes.path})` : "";
        return `**${who}** · ${m.at}${notes}\n\n${m.text}\n`;
      }),
    ].join("\n");
    writeFileSync(join(dir, name), body, { mode: 0o600 });
  }
}

function display(m: EngineMessage, origin: Origin): DisplayMessage {
  if (m.role === "assistant") {
    const text = m.streaming || origin === "brief" ? m.text : parseAssistantReply(m.text).text;
    return {
      id: m.id,
      role: "bot",
      text,
      at: m.createdAt,
      streaming: m.streaming,
      ...(origin === "brief" ? { plain: true } : {}),
      ...(m.runId ? { run_id: m.runId } : {}),
    };
  }
  if (m.role === "system") return { id: m.id, role: "system", text: m.text, at: m.createdAt, streaming: false };
  const d = forDisplay(m.text);
  // A person can follow up between automatic runs in the same conversation.
  const role = origin === "trigger" && !d.author_id ? "trigger" : "owner";
  return {
    id: m.id,
    role,
    text: d.text,
    at: m.createdAt,
    streaming: false,
    ...(d.notes ? { notes: d.notes } : {}),
    ...(d.attachments ? { attachments: d.attachments } : {}),
    ...(d.context ? { context: d.context } : {}),
    ...(role === "owner" && d.author_id ? { author_id: d.author_id } : {}),
    ...(role === "owner" && d.author_name ? { author_name: d.author_name } : {}),
  };
}

export function titleFrom(text: string): string {
  const plain = forDisplay(text).text.replace(/\s+/g, " ").trim();
  if (!plain) return "Conversation";
  return plain.length > 60 ? `${plain.slice(0, 57).trimEnd()}…` : plain;
}

function safeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\n\r\t]/g, "-").replace(/\s+/g, " ").trim().slice(0, 80) || "untitled";
}
