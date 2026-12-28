/**
 * Where bots run (ADR 0003, ADR 0015). A bot is a T3 project rooted at its folder; each
 * conversation is a T3 thread, run by Claude Code, Codex or Antigravity. The vault app talks
 * to that through this small interface so tests, the demo and the end-to-end suite can use a
 * deterministic stand-in.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { T3Client, type ModelSelection, type T3Message, type T3ThreadStreamEvent, type T3ThreadSummary, type T3TurnItem } from "./t3/client.ts";
import { T3Runtime, type T3RuntimeOptions } from "./t3/runtime.ts";
import { forDisplay, parseNotesMessage } from "./messages.ts";
import { scriptedMorningBrief } from "./morning-brief.ts";
import {
  cleanLiveAssistantText, extractLiveAssistantText, extractLiveThinking, extractLiveWorkFromProjection,
  latestLiveStep, LIVE_STEPS_MAX, liveStepEntry, mapT3ProjectionRuns,
  type EngineRun, type EngineRunStep, type LiveStep, type LiveWork, type UsageStatus,
} from "./runs.ts";
import { applyNotes } from "./scripted.ts";
import type { AntigravityAuthBridge } from "./signin.ts";
import { writeJsonAtomic } from "./state.ts";

export type { EngineRun, EngineRunStep, LiveStep, LiveWork, UsageStatus };

export type Provider = "claude" | "codex" | "antigravity";
export const ALL_PROVIDERS: readonly Provider[] = ["claude", "codex", "antigravity"];
export function isProvider(value: unknown): value is Provider {
  return value === "claude" || value === "codex" || value === "antigravity";
}
export type Thinking = "low" | "medium" | "high" | "xhigh" | "max";
export type BotModel = { provider?: Provider; model?: string; thinking?: Thinking };

export type ThreadState = "working" | "idle" | "failed" | "waiting";

export type EngineThread = {
  id: string;
  projectId: string;
  title: string;
  state: ThreadState;
  error?: string;
  createdAt: string;
  updatedAt: string;
  /** When the latest run finished; a reply newer than the owner's last look is unread. */
  lastRunAt?: string;
  /** The latest finished run id reported by the runtime, when known. */
  latestRunId?: string;
  archived: boolean;
  model?: { provider: string; model: string; thinking?: string };
};

export type EngineMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  streaming: boolean;
  createdAt: string;
  runId?: string;
};

export type ModelChoice = {
  provider: Provider;
  model: string;
  label: string;
  isDefault: boolean;
  efforts: { id: string; label: string }[];
};

export type ProviderStatus = { provider: Provider; ready: boolean; message?: string };

type EngineDispatch = { messageId?: string; beforeDispatch?: () => void };
type EngineLaunch = EngineDispatch & { threadId?: string; projectId: string; title: string; model: BotModel; text: string };
type ActivityListener = (threadId: string, step: string | undefined) => void;
type LiveWorkListener = (threadId: string, work: LiveWork | undefined) => void;

export interface BotEngine {
  readonly kind: "t3" | "demo";
  start(): Promise<void>;
  stop(): Promise<void>;
  /** The T3 project for a folder, created when missing. `known` is the id used last time. */
  ensureProject(path: string, title: string, known?: string): Promise<string>;
  launch(args: EngineLaunch): Promise<string>;
  send(threadId: string, text: string, opts?: EngineDispatch): Promise<void>;
  interrupt(threadId: string): Promise<void>;
  archive(threadId: string): Promise<void>;
  setModel(threadId: string, model: BotModel): Promise<void>;
  threads(): EngineThread[];
  thread(id: string): EngineThread | undefined;
  messages(threadId: string): Promise<EngineMessage[]>;
  /** Finished runs of a thread, with their steps and usage (ADR 0023). */
  runs(threadId: string, opts?: { signal?: AbortSignal }): Promise<EngineRun[]>;
  onThread(fn: (t: EngineThread) => void): () => void;
  activity?(threadId: string): string | undefined;
  onActivity?(fn: ActivityListener): () => void;
  liveWork?(threadId: string): LiveWork | undefined;
  onLiveWork?(fn: LiveWorkListener): () => void;
  models(): Promise<ModelChoice[]>;
  providers(): Promise<ProviderStatus[]>;
  invalidateConfig?(): void;
}

/** Ephemeral summaries shared by the two engines. */
class LiveSteps {
  private readonly steps = new Map<string, string>();
  private readonly listeners = new Set<ActivityListener>();

  get(id: string): string | undefined { return this.steps.get(id); }

  on(fn: ActivityListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  set(id: string, step?: string): void {
    if (step === this.steps.get(id)) return;
    if (step === undefined) this.steps.delete(id);
    else this.steps.set(id, step);
    for (const fn of this.listeners) {
      try { fn(id, step); } catch { /* a listener never breaks the engine */ }
    }
  }

  clear(): void {
    for (const id of this.steps.keys()) this.set(id);
  }
}

function liveWorkEqual(a: LiveWork, b: LiveWork): boolean {
  if (a.startedAt !== b.startedAt || a.text !== b.text || a.thinking !== b.thinking) return false;
  if (a.steps.length !== b.steps.length) return false;
  for (let i = 0; i < a.steps.length; i++) {
    const sa = a.steps[i]!;
    const sb = b.steps[i]!;
    if (sa.id !== sb.id || sa.summary !== sb.summary || sa.status !== sb.status || sa.kind !== sb.kind) return false;
  }
  return true;
}

/** Ephemeral structured live work (steps, sanitized thinking, streamed reply) per working thread. */
class LiveWorkStore {
  private readonly items = new Map<string, LiveWork>();
  private readonly listeners = new Set<LiveWorkListener>();

  get(id: string): LiveWork | undefined { return this.items.get(id); }

  on(fn: LiveWorkListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  set(id: string, work?: LiveWork): void {
    const prev = this.items.get(id);
    if (prev === work) return;
    if (prev && work && liveWorkEqual(prev, work)) return;
    if (work === undefined) this.items.delete(id);
    else this.items.set(id, work);
    for (const fn of this.listeners) {
      try { fn(id, work); } catch { /* a listener never breaks the engine */ }
    }
  }

  clear(): void {
    for (const id of this.items.keys()) this.set(id);
  }
}

function upsertLiveStep(work: LiveWork | undefined, entry: LiveStep, startedAt: string): LiveWork {
  const base = work ?? { startedAt, steps: [] };
  const idx = base.steps.findIndex((s) => s.id === entry.id);
  const nextSteps = idx >= 0
    ? base.steps.map((s, i) => (i === idx ? entry : s))
    : [...base.steps, entry];
  const steps = nextSteps.length > LIVE_STEPS_MAX ? nextSteps.slice(nextSteps.length - LIVE_STEPS_MAX) : nextSteps;
  return { ...base, steps };
}

function updateLiveThinking(work: LiveWork | undefined, thinking: string, startedAt: string): LiveWork {
  const base = work ?? { startedAt, steps: [] };
  return { ...base, thinking };
}

function updateLiveText(work: LiveWork | undefined, text: string, startedAt: string): LiveWork {
  const base = work ?? { startedAt, steps: [] };
  return { ...base, text };
}

const INSTANCE: Record<Provider, string> = { claude: "claudeAgent", codex: "codex", antigravity: "antigravity" };
const EFFORT_OPTION: Record<Provider, string> = { claude: "effort", codex: "reasoningEffort", antigravity: "thought_level" };
export const FALLBACK_MODEL: Record<Provider, string> = {
  claude: "claude-sonnet-5-5",
  codex: "gpt-6-astra",
  antigravity: "antigravity-default",
};

export function stateOf(status: string | undefined, pending: unknown, error: string | null | undefined): ThreadState {
  if (pending) return "waiting";
  const s = (status ?? "").toLowerCase();
  if (["running", "starting", "queued", "requested", "pending", "streaming", "active", "in_progress"].includes(s)) return "working";
  if (["failed", "error", "errored"].includes(s) || (error && s !== "completed")) return "failed";
  return "idle";
}

function modelFromSelection(sel: ModelSelection | undefined): EngineThread["model"] {
  if (!sel) return undefined;
  const provider = sel.instanceId === "codex" ? "codex"
    : sel.instanceId === "claudeAgent" ? "claude"
    : sel.instanceId === "antigravity" ? "antigravity"
    : sel.instanceId;
  if (!provider || !sel.model) return undefined;
  const effort = sel.options?.find((o) =>
    (o.id === "effort" || o.id === "reasoningEffort" || o.id === "thought_level")
    && typeof o.value === "string" && o.value,
  );
  const thinking = effort ? (effort.value as string) : undefined;
  return { provider, model: sel.model, ...(thinking ? { thinking } : {}) };
}

export function fromSummary(t: Partial<T3ThreadSummary> & { id: string }, prev?: EngineThread): EngineThread {
  const model = modelFromSelection(t.modelSelection ?? undefined) ?? prev?.model;
  const error = t.lastError === undefined ? prev?.error : t.lastError ?? undefined;
  return {
    id: t.id,
    projectId: t.projectId ?? prev?.projectId ?? "",
    title: t.title ?? prev?.title ?? "Conversation",
    state: t.status === undefined && prev && !t.pendingRuntimeRequest ? prev.state : stateOf(t.status, t.pendingRuntimeRequest, t.lastError),
    ...(error ? { error } : {}),
    createdAt: t.createdAt ?? prev?.createdAt ?? t.updatedAt ?? new Date().toISOString(),
    updatedAt: t.updatedAt ?? prev?.updatedAt ?? new Date().toISOString(),
    ...((t.latestRunCompletedAt ?? prev?.lastRunAt) ? { lastRunAt: (t.latestRunCompletedAt ?? prev?.lastRunAt)! } : {}),
    ...((t.latestRunId ?? prev?.latestRunId) ? { latestRunId: (t.latestRunId ?? prev?.latestRunId)! } : {}),
    archived: t.archivedAt !== undefined || t.deletedAt ? !!t.archivedAt || !!t.deletedAt : prev?.archived ?? false,
    ...(model ? { model } : {}),
  };
}

export function selectionFor(m: BotModel, choices: ModelChoice[] = []): ModelSelection {
  const provider: Provider = m.provider ?? "claude";
  const listed = choices.filter((c) => c.provider === provider);
  const model = m.model ?? listed.find((c) => c.isDefault)?.model ?? listed[0]?.model ?? FALLBACK_MODEL[provider];
  const efforts = listed.find((c) => c.model === model)?.efforts.map((e) => e.id);
  let effort: string | undefined = m.thinking;
  if (effort && efforts?.length && !efforts.includes(effort)) effort = efforts.includes("high") ? "high" : efforts[0];
  return {
    instanceId: INSTANCE[provider],
    model,
    ...(effort ? { options: [{ id: EFFORT_OPTION[provider], value: effort }] } : {}),
  };
}

/** The model list a T3 server reports (`server.getConfig`). */
export function modelsFromConfig(config: unknown): { models: ModelChoice[]; providers: ProviderStatus[] } {
  const v = ((config as { value?: unknown })?.value ?? config) as { providers?: Record<string, any>[] };
  const models: ModelChoice[] = [];
  const providers: ProviderStatus[] = [];
  for (const p of v?.providers ?? []) {
    const provider: Provider | undefined = p.instanceId === "claudeAgent" ? "claude"
      : p.instanceId === "codex" ? "codex"
      : p.instanceId === "antigravity" ? "antigravity"
      : undefined;
    if (!provider) continue;
    const ready = provider === "antigravity"
      ? !!p.enabled && p.installed !== false && p.status !== "error" && p.status !== "disabled"
        && (p.auth?.status === "authenticated" || (p.auth === undefined && p.status === "ready"))
      : !!p.enabled && p.status !== "error" && p.status !== "disabled" && p.auth?.status !== "unauthenticated";
    providers.push({
      provider,
      ready,
      ...(typeof p.message === "string" && p.message ? { message: p.message } : {}),
    });
    for (const m of (p.models ?? []) as Record<string, any>[]) {
      if (typeof m.slug !== "string") continue;
      const descriptor = (m.capabilities?.optionDescriptors ?? []).find((d: { id: string }) => d.id === EFFORT_OPTION[provider]);
      models.push({
        provider,
        model: m.slug,
        label: String(m.name ?? m.slug),
        isDefault: !!m.isDefault,
        efforts: ((descriptor?.options ?? []) as { id: string; label?: string }[])
          .filter((o) => ["low", "medium", "high", "xhigh", "max"].includes(o.id))
          .map((o) => ({ id: o.id, label: String(o.label ?? o.id) })),
      });
    }
  }
  return { models, providers };
}

export type T3OpenLinks = {
  pair_url: string;
  url: string;
  thread_url?: string;
};

/** The environment id T3 reports from `server.getConfig` (ADR 0010). */
export function environmentIdFromConfig(config: unknown): string | undefined {
  const v = ((config as { value?: unknown })?.value ?? config) as { environment?: { environmentId?: unknown } };
  const id = v?.environment?.environmentId;
  return typeof id === "string" && id ? id : undefined;
}

/** Combine a T3 origin, pairing URL and optional thread target into the links handed to the client (ADR 0010). */
export function buildT3Links(
  origin: string,
  rawPairUrl: string,
  thread?: { environmentId: string; threadId: string },
): T3OpenLinks {
  const url = origin.replace(/\/+$/, "");
  const thread_url = thread
    ? `${url}/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`
    : undefined;
  let pair_url = rawPairUrl;
  if (thread_url) {
    try {
      const hash = new URL(rawPairUrl).hash;
      if (hash.startsWith("#token=")) pair_url = `${thread_url}${hash}`;
    } catch { /* keep rawPairUrl */ }
  }
  return { pair_url, url, ...(thread_url ? { thread_url } : {}) };
}

// ------------------------------------------------------------------ T3

type ThreadStream = {
  unsubscribe: () => void;
  runId?: string;
  sequence?: number;
  pending?: { runId: string; summary: string };
  pendingWork?: { runId: string; work: LiveWork };
};

export class T3Engine implements BotEngine {
  readonly kind = "t3" as const;
  readonly runtime: T3Runtime;
  private readonly vaultRoot: string;
  private readonly log: (line: string) => void;
  private loggedMissingRuns = false;
  private client?: T3Client;
  private readonly cache = new Map<string, EngineThread>();
  private readonly listeners = new Set<(t: EngineThread) => void>();
  private readonly live = new LiveSteps();
  private readonly liveWorkStore = new LiveWorkStore();
  private readonly threadStreams = new Map<string, ThreadStream>();
  private unsubscribe?: () => void;
  private config?: { at: number; models: ModelChoice[]; providers: ProviderStatus[]; environmentId?: string };

  constructor(opts: T3RuntimeOptions) {
    this.runtime = new T3Runtime(opts);
    this.vaultRoot = opts.vaultRoot;
    this.log = opts.log ?? ((line) => console.error(line));
  }

  private get c(): T3Client {
    if (!this.client) throw new Error("the agent engine is not running");
    return this.client;
  }

  async start(): Promise<void> {
    await this.runtime.start();
    this.client = new T3Client({ baseUrl: this.runtime.baseUrl, token: () => this.runtime.token() });
    const shell = await this.client.shell();
    this.cache.clear();
    for (const t of shell.threads) {
      const thread = fromSummary(t);
      this.cache.set(t.id, thread);
      this.syncThreadStream(thread, t.activeRunId);
    }
    this.unsubscribe = this.client.subscribeShell((e) => {
      if (e.kind === "snapshot") {
        const snap = (e as { snapshot?: { threads?: T3ThreadSummary[]; archivedThreads?: T3ThreadSummary[] } }).snapshot;
        const seen = new Set<string>();
        for (const t of snap?.threads ?? []) { seen.add(t.id); this.update(t); }
        for (const t of snap?.archivedThreads ?? []) {
          seen.add(t.id);
          this.update({ ...t, archivedAt: t.archivedAt || t.updatedAt || new Date().toISOString() });
        }
        if (snap && (Array.isArray(snap.threads) || Array.isArray(snap.archivedThreads))) {
          for (const id of [...this.cache.keys()]) {
            if (seen.has(id)) continue;
            this.cache.delete(id);
            const stream = this.threadStreams.get(id);
            if (stream) {
              this.threadStreams.delete(id);
              stream.unsubscribe();
            }
            this.live.set(id);
            this.liveWorkStore.set(id);
          }
        }
      } else if (e.kind === "thread.updated") {
        const ev = e as { thread?: T3ThreadSummary; location?: string };
        if (ev.thread) {
          const archivedAt = ev.thread.archivedAt || ev.thread.updatedAt || new Date().toISOString();
          const update = ev.location === "archived" ? { ...ev.thread, archivedAt } : ev.thread;
          this.update(update);
        }
      }
    });
  }

  private emit(t: EngineThread): void {
    for (const l of this.listeners) {
      try { l(t); } catch { /* a listener never breaks the engine */ }
    }
  }

  private update(t: T3ThreadSummary): void {
    const next = fromSummary(t, this.cache.get(t.id));
    const prev = this.cache.get(t.id);
    this.cache.set(t.id, next);
    this.syncThreadStream(next, t.activeRunId);
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.emit(next);
  }

  activity(threadId: string): string | undefined { return this.live.get(threadId); }

  onActivity(fn: ActivityListener): () => void { return this.live.on(fn); }

  liveWork(threadId: string): LiveWork | undefined { return this.liveWorkStore.get(threadId); }

  onLiveWork(fn: LiveWorkListener): () => void { return this.liveWorkStore.on(fn); }

  private syncThreadStream(thread: EngineThread, runId?: string | null): void {
    const id = thread.id;
    const stream = this.threadStreams.get(id);
    if (thread.state !== "working" || thread.archived || !this.client) {
      this.threadStreams.delete(id);
      stream?.unsubscribe();
      this.live.set(id);
      this.liveWorkStore.set(id);
      return;
    }
    if (stream) {
      if (runId !== undefined && stream.runId !== (runId ?? undefined)) {
        const wasKnown = stream.runId !== undefined;
        stream.runId = runId ?? undefined;
        if (stream.pending?.runId === runId) this.live.set(id, stream.pending.summary);
        else if (wasKnown) this.live.set(id);
        stream.pending = undefined;
        if (stream.pendingWork?.runId === runId) this.liveWorkStore.set(id, stream.pendingWork.work);
        else if (wasKnown) this.liveWorkStore.set(id);
        stream.pendingWork = undefined;
      }
      return;
    }
    const sub: ThreadStream = {
      runId: runId ?? undefined,
      unsubscribe: this.client.subscribeThread(id, (e) => {
        if (this.threadStreams.get(id) === sub) this.onThreadStream(id, sub, e);
      }),
    };
    this.threadStreams.set(id, sub);
  }

  private onThreadStream(id: string, stream: ThreadStream, e: T3ThreadStreamEvent): void {
    if (e.kind === "snapshot" && e.projection) {
      stream.sequence = e.snapshotSequence;
      stream.pending = undefined;
      stream.pendingWork = undefined;
      this.live.set(id, latestLiveStep(e.projection, this.vaultRoot, stream.runId));
      this.liveWorkStore.set(id, extractLiveWorkFromProjection(e.projection, this.vaultRoot, stream.runId));
      return;
    }
    if (e.kind !== "event" || !e.event || e.event.threadId !== id) return;
    if (stream.sequence !== undefined && e.sequence <= stream.sequence) return;
    stream.sequence = e.sequence;
    const nowIso = e.event.occurredAt || new Date().toISOString();

    const applyWork = (runId: string | undefined, fn: (cur: LiveWork | undefined) => LiveWork): void => {
      if (runId && stream.runId && runId !== stream.runId) {
        const prev = stream.pendingWork?.runId === runId ? stream.pendingWork.work : undefined;
        stream.pendingWork = { runId, work: fn(prev) };
      } else {
        this.liveWorkStore.set(id, fn(this.liveWorkStore.get(id)));
      }
    };

    if (e.event.type === "turn-item.updated") {
      const payload = e.event.payload as { item?: T3TurnItem } | null | undefined;
      const item = (payload?.item ?? payload) as T3TurnItem | null | undefined;
      if (!item || typeof item !== "object") return;
      const runId = e.event.runId ?? item.runId ?? item.orchestrationRunId ?? undefined;

      const thinking = extractLiveThinking(item, this.vaultRoot);
      if (thinking) {
        applyWork(runId, (cur) => updateLiveThinking(cur, thinking, nowIso));
        return;
      }
      const replyText = extractLiveAssistantText(item);
      if (replyText) {
        applyWork(runId, (cur) => updateLiveText(cur, replyText, nowIso));
        return;
      }
      const entry = liveStepEntry(item, this.vaultRoot);
      if (!entry) return;
      if (runId && stream.runId && runId !== stream.runId) {
        // The thread stream can announce the next queued run before the shell confirms it.
        stream.pending = { runId, summary: entry.summary };
      } else {
        this.live.set(id, entry.summary);
      }
      applyWork(runId, (cur) => upsertLiveStep(cur, entry, nowIso));
    } else if (e.event.type === "message.updated") {
      const payload = e.event.payload as { message?: T3Message } | T3Message | null | undefined;
      const msg = ((payload as { message?: T3Message } | null)?.message ?? payload) as T3Message | null | undefined;
      if (!msg || typeof msg !== "object" || msg.role !== "assistant") return;
      const runId = e.event.runId ?? msg.runId ?? undefined;
      const cleaned = cleanLiveAssistantText(msg.text);
      if (!cleaned) return;
      applyWork(runId, (cur) => updateLiveText(cur, cleaned, nowIso));
    }
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    const client = this.client;
    this.client = undefined;
    for (const stream of this.threadStreams.values()) stream.unsubscribe();
    this.threadStreams.clear();
    this.live.clear();
    this.liveWorkStore.clear();
    client?.close();
    await this.runtime.stop();
  }

  async ensureProject(path: string, title: string, known?: string): Promise<string> {
    const shell = await this.c.shell();
    const live = shell.projects.filter((p) => !p.deletedAt && !p.archivedAt);
    if (known && live.some((p) => p.id === known && p.workspaceRoot === path)) return known;
    const same = live.find((p) => p.workspaceRoot === path);
    if (same) return same.id;
    return this.runtime.addProject(path, title);
  }

  async launch(args: EngineLaunch): Promise<string> {
    const choices = (await this.loadConfig()).models;
    const selection = selectionFor(args.model, choices);
    const client = this.c;
    const id = await client.launchThread({
      projectId: args.projectId, title: args.title, modelSelection: selection,
      runtimeMode: "auto", text: args.text,
      ...(args.threadId ? { threadId: args.threadId } : {}),
      ...(args.messageId ? { messageId: args.messageId } : {}),
      ...(args.beforeDispatch ? { beforeDispatch: args.beforeDispatch } : {}),
    });
    if (this.client === client && !this.cache.has(id)) {
      const now = new Date().toISOString();
      const model = modelFromSelection(selection);
      const thread: EngineThread = { id, projectId: args.projectId, title: args.title, state: "working", createdAt: now, updatedAt: now, archived: false, ...(model ? { model } : {}) };
      this.cache.set(id, thread);
      this.syncThreadStream(thread);
    }
    return id;
  }

  async send(threadId: string, text: string, opts?: EngineDispatch): Promise<void> {
    const prev = this.cache.get(threadId);
    const client = this.c;
    await client.sendMessage(threadId, text, opts);
    // A shell update may have already started or finished the run while the command was in flight.
    if (this.client === client && prev && !prev.archived && prev.state !== "waiting" && this.cache.get(threadId) === prev) {
      this.update({ ...toSummary(prev), status: "queued", lastError: null });
    }
  }

  async interrupt(threadId: string): Promise<void> {
    const shell = await this.c.shell();
    const t = shell.threads.find((x) => x.id === threadId);
    if (t?.activeRunId) await this.c.interrupt(threadId, t.activeRunId);
  }

  async archive(threadId: string): Promise<void> {
    await this.c.archive(threadId);
    const t = this.cache.get(threadId);
    if (t) this.update({ ...toSummary(t), archivedAt: new Date().toISOString() });
  }

  async setModel(threadId: string, model: BotModel): Promise<void> {
    const choices = (await this.loadConfig()).models;
    const selection = selectionFor(model, choices);
    await this.c.setModelSelection(threadId, selection);
    const t = this.cache.get(threadId);
    if (t) {
      const nextModel = modelFromSelection(selection);
      const next: EngineThread = {
        ...t,
        ...(nextModel ? { model: nextModel } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.cache.set(threadId, next);
      this.emit(next);
    }
  }

  threads(): EngineThread[] { return [...this.cache.values()]; }
  thread(id: string): EngineThread | undefined { return this.cache.get(id); }

  async messages(threadId: string): Promise<EngineMessage[]> {
    const p = await this.c.projection(threadId);
    return p.messages.map((m) => ({
      id: m.id,
      role: m.role === "assistant" ? "assistant" : m.role === "user" ? "user" : "system",
      text: String(m.text ?? ""),
      streaming: !!m.streaming,
      createdAt: m.createdAt,
      ...(typeof m.runId === "string" && m.runId ? { runId: m.runId } : {}),
    }));
  }

  async runs(threadId: string, opts?: { signal?: AbortSignal }): Promise<EngineRun[]> {
    const p = await this.c.projection(threadId, opts);
    const { runs, missingRuns } = mapT3ProjectionRuns(p, { vaultRoot: this.vaultRoot });
    if (missingRuns && !this.loggedMissingRuns) {
      this.loggedMissingRuns = true;
      this.log("runs: T3 thread projection omitted runs; run history will not be recorded for this runtime");
    }
    return runs;
  }

  onThread(fn: (t: EngineThread) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private async loadConfig(): Promise<{ models: ModelChoice[]; providers: ProviderStatus[]; environmentId?: string }> {
    if (this.config && Date.now() - this.config.at < 5 * 60_000) return this.config;
    try {
      const raw = await this.c.config();
      const environmentId = environmentIdFromConfig(raw);
      this.config = { at: Date.now(), ...modelsFromConfig(raw), ...(environmentId ? { environmentId } : {}) };
    } catch {
      this.config = { at: Date.now() - 4 * 60_000, models: [], providers: [] };
    }
    return this.config;
  }

  private async environmentId(): Promise<string | undefined> {
    const cfg = await this.loadConfig();
    if (cfg.environmentId) return cfg.environmentId;
    try {
      const id = environmentIdFromConfig(await this.c.config());
      if (id && this.config) this.config.environmentId = id;
      return id;
    } catch {
      return undefined;
    }
  }

  /** Mint a one-time pairing link and compute direct URLs for the embedded T3 (ADR 0010). */
  async openLinks(origin: string, threadId?: string): Promise<T3OpenLinks> {
    const base = origin.replace(/\/+$/, "");
    let thread: { environmentId: string; threadId: string } | undefined;
    if (threadId) {
      const environmentId = await this.environmentId();
      if (environmentId) thread = { environmentId, threadId };
    }
    const rawPairUrl = this.runtime.pairingLink(base);
    return buildT3Links(base, rawPairUrl, thread);
  }

  invalidateConfig(): void {
    this.config = undefined;
  }

  async antigravityStatus(): Promise<{ installed: boolean; signedIn: boolean; message?: string }> {
    const raw = await this.c.config();
    const environmentId = environmentIdFromConfig(raw);
    this.config = { at: Date.now(), ...modelsFromConfig(raw), ...(environmentId ? { environmentId } : {}) };
    const v = ((raw as { value?: unknown })?.value ?? raw) as { providers?: Record<string, any>[] };
    const p = (v?.providers ?? []).find((x) => x.instanceId === "antigravity" || x.driver === "antigravity");
    if (!p) return { installed: false, signedIn: false, message: "Antigravity is not enabled in T3" };
    return {
      installed: p.installed !== false,
      signedIn: p.auth?.status === "authenticated",
      ...(typeof p.message === "string" && p.message ? { message: p.message } : {}),
    };
  }

  antigravityBridge(): AntigravityAuthBridge {
    return {
      status: () => this.antigravityStatus(),
      startAuth: () => this.c.providerAuthStart("antigravity"),
      respondAuth: (flowId, interactionId, code) =>
        this.c.providerAuthRespond("antigravity", flowId, interactionId, { code }),
      completeAuth: (flowId, callbackUrl) =>
        this.c.providerAuthComplete("antigravity", flowId, callbackUrl),
      cancelAuth: (flowId) => this.c.providerAuthCancel("antigravity", flowId),
      subscribeAuth: (onState) => this.c.providerAuthSubscribe("antigravity", onState),
      startInstall: () => this.c.providerInstallStart("antigravity"),
      cancelInstall: (operationId) => this.c.providerInstallCancel("antigravity", operationId),
      subscribeInstall: (onState) => this.c.providerInstallSubscribe("antigravity", onState),
    };
  }

  async refreshAfterSignIn(provider: Provider): Promise<void> {
    this.invalidateConfig();
    if (provider !== "antigravity") {
      await this.c.refreshProviders({ instanceId: INSTANCE[provider], fresh: true }).catch(() => {});
    }
    await this.loadConfig().catch(() => {});
  }

  async models(): Promise<ModelChoice[]> { return (await this.loadConfig()).models; }
  async providers(): Promise<ProviderStatus[]> { return (await this.loadConfig()).providers; }
}

function toSummary(t: EngineThread): T3ThreadSummary {
  return {
    id: t.id, projectId: t.projectId, title: t.title, createdAt: t.createdAt, updatedAt: t.updatedAt,
    status: t.state === "working" ? "running" : t.state === "failed" ? "failed" : "completed",
    lastError: t.error ?? null, latestRunCompletedAt: t.lastRunAt ?? null,
  };
}

// ------------------------------------------------------------------ demo

export type DemoHoldState = "working" | "waiting" | "replied" | "asks";
export type DemoHold = { path: string; state: DemoHoldState };

export function parseDemoStates(value: string | undefined): { holds: DemoHold[]; errors: string[] } {
  if (!value || !value.trim()) return { holds: [], errors: [] };
  const holds: DemoHold[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of value.split(";")) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq < 0) {
      errors.push(`PEERS_DEMO_STATES: "${entry}" should be <agent path>=working, waiting, replied or asks`);
      continue;
    }
    const path = entry.slice(0, eq).trim();
    const state = entry.slice(eq + 1).trim();
    if (!path || (state !== "working" && state !== "waiting" && state !== "replied" && state !== "asks")) {
      errors.push(`PEERS_DEMO_STATES: "${entry}" should be <agent path>=working, waiting, replied or asks`);
      continue;
    }
    const key = `${path}=${state}`;
    if (seen.has(key)) continue;
    seen.add(key);
    holds.push({ path, state });
  }
  return { holds, errors };
}

function demoModel(m: BotModel): { provider: Provider; model: string; thinking?: Thinking } {
  const provider: Provider = m.provider ?? "claude";
  const model = m.model ?? FALLBACK_MODEL[provider];
  return { provider, model, ...(m.thinking ? { thinking: m.thinking } : {}) };
}

type DemoThread = EngineThread & { messages: EngineMessage[]; runs?: EngineRun[]; held?: string };
type DemoState = { projects: { id: string; path: string; title: string }[]; threads: DemoThread[] };

function isDemoPage(name: string): boolean {
  return /\.(md|markdown|org)$/i.test(name);
}

/** Collect up to `limit` real vault-relative page paths under `dirRel` (skipping dot-entries). */
function listDemoPages(root: string, dirRel: string, limit: number): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    if (out.length >= limit) return;
    const abs = rel ? join(root, rel) : root;
    let names: string[];
    try { names = readdirSync(abs).sort(); } catch { return; }
    const dirs: string[] = [];
    for (const name of names) {
      if (out.length >= limit) break;
      if (name.startsWith(".")) continue;
      const child = rel ? `${rel}/${name}` : name;
      let st;
      try { st = statSync(join(root, child)); } catch { continue; }
      if (st.isFile() && isDemoPage(name)) out.push(child);
      else if (st.isDirectory()) dirs.push(child);
    }
    for (const d of dirs) {
      if (out.length >= limit) break;
      walk(d);
    }
  };
  walk(dirRel);
  return out;
}

/** Find up to 2 real readable pages for a scripted demo run without hardcoding folder names. */
function demoContextPages(root: string, hints: { preferred?: string; briefText?: string; scopePath?: string }): string[] {
  const picks: string[] = [];
  const addFile = (rel: string | undefined): void => {
    if (!rel || picks.includes(rel)) return;
    const clean = rel.replace(/^\/+|\/+$/g, "");
    if (!clean || clean.split("/").some((p) => p.startsWith("."))) return;
    try {
      if (statSync(join(root, clean)).isFile()) picks.push(clean);
    } catch { /* ignore */ }
  };

  addFile(hints.preferred);
  if (hints.briefText) {
    const front = /Its front page is ([^\n]+?)\./.exec(hints.briefText)?.[1];
    addFile(front);
    const pageHome = /You look after the page ([^\n]+?)\./.exec(hints.briefText)?.[1];
    addFile(pageHome);
    const folderHome = /You look after the folder ([^\n]+?)\/\./.exec(hints.briefText)?.[1];
    if (folderHome && picks.length < 2) {
      for (const p of listDemoPages(root, folderHome, 2)) addFile(p);
    }
  }
  if (hints.scopePath && picks.length < 2) {
    addFile(hints.scopePath);
    if (picks.length < 2) {
      for (const p of listDemoPages(root, hints.scopePath, 2)) addFile(p);
    }
  }
  if (picks.length < 2) {
    for (const p of listDemoPages(root, "", 2)) addFile(p);
  }
  return picks.slice(0, 2);
}

/**
 * A deterministic engine for demo mode, tests and the end-to-end suite. It answers notes
 * with recognisable scripted edits, remembers "remember …" lines in the bot's memory file,
 * and otherwise replies honestly that it is a demo. No network, no cost.
 */
export class DemoEngine implements BotEngine {
  readonly kind = "demo" as const;
  private readonly root: string;
  private readonly file?: string;
  private readonly delayMs: number;
  private state: DemoState = { projects: [], threads: [] };
  private readonly threadById = new Map<string, DemoThread>();
  private readonly listeners = new Set<(t: EngineThread) => void>();
  private readonly live = new LiveSteps();
  private readonly liveWorkStore = new LiveWorkStore();
  private readonly running = new Set<Promise<void>>();
  /** Per conversation: runs still queued, and a generation bumped by Stop. */
  private readonly queue = new Map<string, { pending: number; gen: number }>();
  private seq = 0;
  private readonly clock: () => Date;
  /** Tests make the next reply fail with this message. */
  failNext?: string;

  constructor(opts: { vaultRoot: string; file?: string; delayMs?: number; now?: () => Date }) {
    this.root = opts.vaultRoot;
    this.clock = opts.now ?? (() => new Date());
    this.file = opts.file;
    this.delayMs = opts.delayMs ?? 400;
    if (this.file && existsSync(this.file)) {
      try { this.state = JSON.parse(readFileSync(this.file, "utf8")) as DemoState; } catch { /* start fresh */ }
      for (const t of this.state.threads) {
        if (t.state === "working") t.state = "idle";
        if (t.held && t.state === "waiting") t.state = "idle";
        this.threadById.set(t.id, t);
      }
    }
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> { await this.idle(); this.live.clear(); this.liveWorkStore.clear(); this.save(); }

  activity(threadId: string): string | undefined { return this.live.get(threadId); }

  onActivity(fn: ActivityListener): () => void { return this.live.on(fn); }

  liveWork(threadId: string): LiveWork | undefined { return this.liveWorkStore.get(threadId); }

  onLiveWork(fn: LiveWorkListener): () => void { return this.liveWorkStore.on(fn); }

  /** Wait for every scripted run in flight (tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, this.state);
  }

  private now(): string {
    // Strictly increasing timestamps keep ordering stable in fast tests.
    const t = Math.max(this.clock().getTime(), this.seq + 1);
    this.seq = t;
    return new Date(t).toISOString();
  }

  private emit(t: DemoThread): void {
    if (t.state !== "working" || t.archived) {
      this.live.set(t.id);
      this.liveWorkStore.set(t.id);
    }
    const { messages: _m, runs: _r, ...summary } = t;
    for (const l of this.listeners) {
      try { l({ ...summary }); } catch { /* ignore */ }
    }
  }

  private makeDemoRun(
    t: DemoThread,
    completedAt: string,
    opts: {
      status?: "completed" | "failed";
      errorMessage?: string;
      preferredPath?: string;
      scopePath?: string;
      edited?: { path: string; additions: number; deletions: number };
      promptLength?: number;
      answerLength?: number;
    },
  ): EngineRun {
    const runId = `demo-run-${randomUUID()}`;
    const briefText = t.messages.find((m) => m.role === "user" && m.text.includes("[[peers:brief]]"))?.text;
    const pages = demoContextPages(this.root, {
      ...(opts.preferredPath ? { preferred: opts.preferredPath } : {}),
      ...(briefText ? { briefText } : {}),
      ...(opts.scopePath ? { scopePath: opts.scopePath } : {}),
    });

    type DraftStep = Omit<EngineRunStep, "itemId" | "seq" | "startedAt" | "completedAt"> & { ms: number };
    const draftSteps: DraftStep[] = [];

    if (pages[0]) {
      draftSteps.push({
        kind: "dynamic_tool",
        toolName: "Read",
        targetPath: pages[0],
        inVault: true,
        summary: `Read ${basename(pages[0])}`,
        status: "completed",
        ms: 2_400,
      });
    } else {
      draftSteps.push({
        kind: "file_search",
        summary: "Searched files in vault",
        status: "completed",
        ms: 2_100,
      });
    }

    if (opts.status === "failed") {
      draftSteps.push({
        kind: "error",
        summary: `Failed: ${(opts.errorMessage ?? "run failed").slice(0, 200)}`,
        status: "failed",
        ms: 1_500,
      });
    } else if (opts.edited) {
      draftSteps.push({
        kind: "file_search",
        summary: `Searched files for ${basename(opts.edited.path)}`,
        status: "completed",
        ms: 2_200,
      });
      draftSteps.push({
        kind: "file_change",
        targetPath: opts.edited.path,
        inVault: true,
        summary: `Edited ${basename(opts.edited.path)} (+${opts.edited.additions} −${opts.edited.deletions})`,
        status: "completed",
        additions: opts.edited.additions,
        deletions: opts.edited.deletions,
        ms: 4_800,
      });
    } else {
      draftSteps.push({
        kind: "file_search",
        summary: "Searched files for recent notes",
        status: "completed",
        ms: 2_600,
      });
      if (pages[1]) {
        draftSteps.push({
          kind: "dynamic_tool",
          toolName: "Read",
          targetPath: pages[1],
          inVault: true,
          summary: `Read ${basename(pages[1])}`,
          status: "completed",
          ms: 2_900,
        });
      }
      draftSteps.push({
        kind: "command_execution",
        summary: "Ran git status --short",
        status: "completed",
        exitCode: 0,
        ms: 1_800,
      });
    }

    const totalMs = draftSteps.reduce((acc, s) => acc + s.ms, 0) + 2_500;
    const endMs = Date.parse(completedAt);
    const startMs = endMs - totalMs;
    let cursor = startMs + 400;
    const steps: EngineRunStep[] = draftSteps.map((d, i) => {
      const sStart = new Date(cursor).toISOString();
      cursor += d.ms;
      const sEnd = new Date(Math.min(cursor, endMs)).toISOString();
      const { ms: _ms, ...rest } = d;
      return {
        itemId: `${runId}:step:${i + 1}`,
        seq: i + 1,
        ...rest,
        startedAt: sStart,
        completedAt: sEnd,
      };
    });

    const pLen = opts.promptLength ?? 40;
    const aLen = opts.answerLength ?? 140;
    const inputTokens = 4_800 + Math.min(8_000, pLen * 18) + steps.length * 1_450;
    const outputTokens = opts.status === "failed" ? 210 : 540 + Math.min(3_000, aLen * 3);
    const cachedInputTokens = Math.round(inputTokens * 0.45);
    const model = t.model ?? demoModel({});

    return {
      runId,
      provider: model.provider,
      model: model.model,
      status: opts.status ?? "completed",
      ...(opts.status === "failed" ? { errorClass: "demo_error", errorMessage: opts.errorMessage ?? "run failed" } : {}),
      requestedAt: new Date(startMs - 150).toISOString(),
      startedAt: new Date(startMs).toISOString(),
      completedAt,
      durationMs: totalMs,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      usageStatus: "reported",
      steps,
    };
  }

  async ensureProject(path: string, title: string, known?: string): Promise<string> {
    const found = this.state.projects.find((p) => p.id === known && p.path === path) ?? this.state.projects.find((p) => p.path === path);
    if (found) return found.id;
    const id = randomUUID();
    this.state.projects.push({ id, path, title });
    this.save();
    return id;
  }

  async launch(args: EngineLaunch): Promise<string> {
    args.beforeDispatch?.();
    const now = this.now();
    const t: DemoThread = {
      id: args.threadId ?? randomUUID(), projectId: args.projectId, title: args.title.slice(0, 120), state: "idle",
      createdAt: now, updatedAt: now, archived: false,
      model: demoModel(args.model), messages: [], runs: [],
    };
    this.state.threads.push(t);
    this.threadById.set(t.id, t);
    this.post(t, args.text, args.messageId);
    return t.id;
  }

  /** Demo only: a conversation held in one state for screenshots. The same key reuses its thread. */
  hold(args: {
    key: string; projectId: string; title: string;
    state: "working" | "waiting" | "idle";
    messages: { role: "user" | "assistant"; text: string }[];
  }): string {
    let t = this.state.threads.find((x) => x.held === args.key);
    if (!t) {
      const now = this.now();
      t = {
        id: randomUUID(), projectId: args.projectId, title: args.title.slice(0, 120), state: args.state,
        createdAt: now, updatedAt: now, archived: false,
        model: demoModel({ provider: "claude", thinking: "medium" }), messages: [], runs: [], held: args.key,
      };
      this.state.threads.push(t);
      this.threadById.set(t.id, t);
    }
    t.title = args.title.slice(0, 120);
    t.state = args.state;
    const scopePath = args.key.split("=")[0];
    const runs: EngineRun[] = [];
    t.messages = args.messages.map((m) => {
      const createdAt = this.now();
      if (m.role === "assistant" && args.state === "idle") {
        const run = this.makeDemoRun(t!, createdAt, {
          ...(scopePath ? { scopePath } : {}),
          promptLength: 50,
          answerLength: m.text.length,
        });
        runs.push(run);
        return { id: randomUUID(), role: m.role, text: m.text, streaming: false, createdAt, runId: run.runId };
      }
      return { id: randomUUID(), role: m.role, text: m.text, streaming: false, createdAt };
    });
    t.runs = runs;
    const lastRun = runs[runs.length - 1];
    const updatedAt = lastRun?.completedAt ?? this.now();
    t.updatedAt = updatedAt;
    delete t.error;
    if (args.state === "idle") {
      t.lastRunAt = updatedAt;
      if (lastRun) t.latestRunId = lastRun.runId;
    }
    this.save();
    this.emit(t);
    if (t.state === "working" && !t.archived) {
      this.live.set(t.id, "Reading notes");
      this.liveWorkStore.set(t.id, {
        startedAt: t.updatedAt,
        steps: [
          { id: "demo-1", summary: "Searched files", status: "done", kind: "file_search" },
          { id: "demo-2", summary: "Reading notes", status: "running", kind: "dynamic_tool" },
        ],
        thinking: "Checking the relevant pages in this folder before answering.",
      });
    }
    return t.id;
  }

  async send(threadId: string, text: string, opts?: EngineDispatch): Promise<void> {
    const t = this.threadById.get(threadId);
    if (!t) throw new Error(`no conversation ${threadId}`);
    opts?.beforeDispatch?.();
    this.post(t, text, opts?.messageId);
  }

  private post(t: DemoThread, text: string, messageId: string = randomUUID()): void {
    const at = this.now();
    const message: EngineMessage = { id: messageId, role: "user", text, streaming: false, createdAt: at };
    const queued = (this.queue.get(t.id)?.pending ?? 0) > 0;
    // A queued message joins the conversation when its run starts, as in T3's view of it.
    if (!queued) t.messages.push(message);
    t.state = "working";
    t.updatedAt = at;
    delete t.error;
    this.save();
    this.emit(t);
    const q = this.queue.get(t.id) ?? { pending: 0, gen: 0 };
    q.pending++;
    this.queue.set(t.id, q);
    const gen = q.gen;
    // Like T3, a message sent while the bot is working runs after the current run.
    const previous = [...this.running];
    const run = Promise.all(previous).then(() => new Promise<void>((done) => {
      const startedAt = this.now();
      const setPhase = (phase: 1 | 2 | 3) => {
        if (q.gen !== gen || t.state !== "working" || t.archived) return;
        if (phase === 1) {
          this.live.set(t.id, "Searching files");
          this.liveWorkStore.set(t.id, {
            startedAt,
            steps: [{ id: "demo-search", summary: "Searching files", status: "running", kind: "file_search" }],
            thinking: "Scanning the vault for matching notes and context.",
          });
        } else if (phase === 2) {
          this.live.set(t.id, "Reading notes");
          this.liveWorkStore.set(t.id, {
            startedAt,
            steps: [
              { id: "demo-search", summary: "Searched files", status: "done", kind: "file_search" },
              { id: "demo-read", summary: "Reading notes", status: "running", kind: "dynamic_tool" },
            ],
            thinking: "Scanning the vault for matching notes and context.\nReviewing the relevant pages to draft a concise reply.",
          });
        } else {
          this.live.set(t.id, "Editing notes");
          this.liveWorkStore.set(t.id, {
            startedAt,
            steps: [
              { id: "demo-search", summary: "Searched files", status: "done", kind: "file_search" },
              { id: "demo-read", summary: "Read notes", status: "done", kind: "dynamic_tool" },
              { id: "demo-edit", summary: "Editing notes", status: "running", kind: "file_change" },
            ],
            thinking: "Scanning the vault for matching notes and context.\nReviewing the relevant pages to draft a concise reply.",
          });
        }
      };
      setPhase(1);
      const reading = setTimeout(setPhase, this.delayMs / 3, 2);
      const editing = setTimeout(setPhase, this.delayMs * 2 / 3, 3);
      setTimeout(() => {
        clearTimeout(reading);
        clearTimeout(editing);
        done();
      }, this.delayMs);
    })).then(() => {
      if (q.gen !== gen) return;
      if (queued) t.messages.push({ ...message, createdAt: this.now() });
      q.pending--;
      this.reply(t, text, q.pending > 0);
    });
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
  }

  private reply(t: DemoThread, text: string, more = false): void {
    const project = this.state.projects.find((p) => p.id === t.projectId);
    const displayed = forDisplay(text);
    const contextPath = /looking at ([^\n]+?)\.(?:\s|$)/.exec(displayed.context ?? "")?.[1];
    let answer: string;
    if (this.failNext) {
      const errMsg = this.failNext;
      t.state = "failed";
      t.error = errMsg;
      this.failNext = undefined;
      const at = this.now();
      t.updatedAt = t.lastRunAt = at;
      const failedRun = this.makeDemoRun(t, at, {
        status: "failed",
        errorMessage: errMsg,
        ...(contextPath ? { preferredPath: contextPath } : {}),
        promptLength: displayed.text.length,
      });
      t.runs ??= [];
      t.runs.push(failedRun);
      t.latestRunId = failedRun.runId;
      this.save();
      this.emit(t);
      return;
    }
    const plain = displayed.text;
    const morning = scriptedMorningBrief(plain);
    const notes = morning === undefined ? parseNotesMessage(text) : undefined;
    const remember = morning === undefined ? /\bremember(?: that)?\s+(.+?)(?:\n|$)/i.exec(plain)?.[1] : undefined;
    let edited: { path: string; additions: number; deletions: number } | undefined;
    let preferredPath = contextPath;
    if (morning !== undefined) {
      answer = morning;
    } else if (notes) {
      preferredPath = notes.path;
      const file = join(this.root, notes.path);
      const cardNotes = notes.notes.filter((n) => n.card);
      if (cardNotes.length) {
        if (existsSync(file)) {
          const html = readFileSync(file, "utf8");
          const comments = cardNotes.map((n) => `<!-- demo: comment on ${n.card} -->`).join("\n");
          const updated = /<\/body>/i.test(html)
            ? html.replace(/<\/body>/i, (m) => `${comments}\n${m}`)
            : `${html.replace(/\n*$/, "\n")}${comments}\n`;
          writeFileSync(file, updated);
          edited = { path: notes.path, additions: cardNotes.length, deletions: 0 };
        }
        const labels = cardNotes.map((n) => n.label || n.card!).join(", ");
        answer = `Demo: I noted your comment on ${labels}.`;
      } else {
        let applied = 0;
        if (/\.(md|markdown|txt|org)$/i.test(notes.path) && existsSync(file)) {
          const lines = readFileSync(file, "utf8").split("\n");
          const specs = notes.notes.filter((n) => n.lines).map((n) => ({
            id: n.id, tool: n.tool, from: n.lines![0], to: n.lines![1],
            ...(n.toLines ? { toLine: n.toLines[0] } : {}), instruction: n.instruction,
          }));
          applied = specs.length;
          if (applied) {
            writeFileSync(file, applyNotes(lines, specs, /\.org$/i.test(notes.path) ? "org" : "markdown").join("\n"));
            edited = { path: notes.path, additions: applied * 2, deletions: applied };
          }
        }
        answer = applied
          ? `Done (demo mode): I applied ${applied} note${applied === 1 ? "" : "s"} on ${notes.path} with scripted edits. Start Peers with T3 and a signed-in Claude, Codex or Antigravity for real edits.`
          : `Demo mode: I read your note${notes.notes.length === 1 ? "" : "s"} on ${notes.path}, but I can only make scripted edits to marked lines of a page.`;
      }
    } else if (remember && project) {
      // Like a real agent, it learns where its memory is from the brief that opened the thread.
      const briefText = t.messages.find((m) => m.role === "user" && m.text.includes("[[peers:brief]]"))?.text ?? "";
      const memPath = /Your memory is (\S+?)\.\s/.exec(briefText)?.[1] ?? ".peers/memory.md";
      const mem = join(project.path, memPath);
      mkdirSync(dirname(mem), { recursive: true });
      const prior = existsSync(mem) ? readFileSync(mem, "utf8") : "# Memory\n";
      writeFileSync(mem, `${prior.replace(/\n*$/, "\n")}- ${remember.trim()}\n`);
      edited = { path: memPath, additions: 1, deletions: 0 };
      answer = `Noted. I will remember: "${remember.trim()}".`;
    } else {
      const body = plain;
      answer = `Demo mode: I'm a scripted agent, so I can't reason about "${body.slice(0, 120)}" yet. ` +
        "Start Peers with T3 and a signed-in Claude, Codex or Antigravity and I'll answer for real. Marks and notes on pages still show the full flow.";
    }
    const at = this.now();
    const demoRun = this.makeDemoRun(t, at, {
      ...(preferredPath ? { preferredPath } : {}),
      ...(edited ? { edited } : {}),
      promptLength: plain.length,
      answerLength: answer.length,
    });
    t.runs ??= [];
    t.runs.push(demoRun);
    t.messages.push({ id: randomUUID(), role: "assistant", text: answer, streaming: false, createdAt: at, runId: demoRun.runId });
    t.state = more ? "working" : "idle";
    t.updatedAt = t.lastRunAt = at;
    t.latestRunId = demoRun.runId;
    this.save();
    this.emit(t);
  }

  async interrupt(threadId: string): Promise<void> {
    const t = this.threadById.get(threadId);
    if (!t || t.state !== "working") return;
    const q = this.queue.get(t.id);
    if (q) { q.gen++; q.pending = 0; }
    t.state = "idle";
    t.updatedAt = t.lastRunAt = this.now();
    t.messages.push({ id: randomUUID(), role: "system", text: "Stopped.", streaming: false, createdAt: t.updatedAt });
    this.save();
    this.emit(t);
  }

  async archive(threadId: string): Promise<void> {
    const t = this.threadById.get(threadId);
    if (!t) return;
    t.archived = true;
    t.updatedAt = this.now();
    this.save();
    this.emit(t);
  }

  async unarchive(threadId: string): Promise<void> {
    const t = this.threadById.get(threadId);
    if (!t) return;
    t.archived = false;
    t.updatedAt = this.now();
    this.save();
    this.emit(t);
  }

  async setModel(threadId: string, model: BotModel): Promise<void> {
    const t = this.threadById.get(threadId);
    if (!t) throw new Error(`no conversation ${threadId}`);
    t.model = demoModel(model);
    t.updatedAt = this.now();
    this.save();
    this.emit(t);
  }

  threads(): EngineThread[] {
    return this.state.threads.map(({ messages: _m, runs: _r, ...t }) => ({ ...t }));
  }

  thread(id: string): EngineThread | undefined {
    const t = this.threadById.get(id);
    if (!t) return undefined;
    const { messages: _m, runs: _r, ...summary } = t;
    return { ...summary };
  }

  async messages(threadId: string): Promise<EngineMessage[]> {
    return [...(this.threadById.get(threadId)?.messages ?? [])];
  }

  async runs(threadId: string): Promise<EngineRun[]> {
    const t = this.threadById.get(threadId);
    return (t?.runs ?? []).map((r) => ({ ...r, steps: r.steps.map((s) => ({ ...s })) }));
  }

  onThread(fn: (t: EngineThread) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  async models(): Promise<ModelChoice[]> {
    const efforts = ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: id }));
    const agyEfforts = ["low", "medium", "high", "xhigh"].map((id) => ({ id, label: id }));
    return [
      { provider: "claude", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (demo)", isDefault: true, efforts },
      { provider: "codex", model: "gpt-6-astra", label: "GPT-6-Astra (demo)", isDefault: true, efforts },
      { provider: "antigravity", model: "gemini-4-neon", label: "Gemini 4 Neon (demo)", isDefault: true, efforts: agyEfforts },
    ];
  }

  async providers(): Promise<ProviderStatus[]> {
    return [
      { provider: "claude", ready: true, message: "demo" },
      { provider: "codex", ready: true, message: "demo" },
      { provider: "antigravity", ready: true, message: "demo" },
    ];
  }
}
