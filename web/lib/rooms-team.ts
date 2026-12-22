/**
 * Pure helpers for the Rooms Team & Chat trial (SPEC §7).
 * No DOM access, no HTML strings, no storage writes, no invented providers or permissions.
 */
import type { BotStatus, Conversation, LiveWork, Message, ModelChoice, ThreadView, UserInfo } from "../types.ts";
import { cleanOneLine, type DockContent, type DockTone } from "./agents.ts";
import type { WorkPhase } from "./chat.ts";
import { ago } from "./time.ts";

export type ProviderStatus = {
  provider: string;
  ready: boolean;
  message?: string;
};

export type TodayLike = {
  working?: readonly { bot_id?: string; thread_id?: string; title?: string; activity?: string; at?: string }[];
  needs_you?: {
    asks?: readonly { bot_id?: string; thread_id?: string; question?: string; at?: string }[];
    waiting?: readonly { bot_id?: string; thread_id?: string; title?: string; at?: string }[];
    failures?: readonly { bot_id?: string; thread_id?: string; title?: string; detail?: string; at?: string }[];
    replies?: readonly { bot_id?: string; thread_id?: string; title?: string; at?: string }[];
    review?: readonly { bot_id?: string; bot?: string }[];
    invalid?: readonly { folder?: string; reason?: string }[];
    lost?: readonly { bot_id?: string; bot?: string; path?: string }[];
  };
} | null | undefined;

export type TeamAgentTone = "attention" | "error" | "working" | "unread" | "muted" | "quiet";

export type TeamAgentSummary = {
  stateWord: string;
  detail: string;
  tone: TeamAgentTone;
  place: string;
  placeKind: "vault" | "folder" | "page";
  hasSeparateApproval: boolean;
  shimmer: boolean;
};

export type TeamThreadLinkKind = "review" | "waiting" | "ask" | "failure" | "working" | "reply";

export type TeamThreadLink = {
  key: string;
  kind: TeamThreadLinkKind;
  threadId?: string;
  badge: string;
  label: string;
  tone: "attention" | "error" | "working" | "unread";
};

export type TeamAttentionIssue =
  | { kind: "invalid"; label: string; target: string; reason: string }
  | { kind: "lost"; label: string; target: string; path: string; botId: string };

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

export function providerDisplayName(id: string): string {
  return PROVIDER_LABELS[id] ?? id;
}

/** Human-readable assigned place for an agent. */
export function assignedPlaceLabel(bot: Pick<BotStatus, "kind" | "path">): string {
  if (bot.kind === "vault" || !bot.path) return "Whole vault";
  return bot.path;
}

/**
 * Redact and clean a live status line so missing steps fall back to "Working"
 * and no fabricated step fractions (e.g. "Step 2 of 3") or private thinking leak onto the line.
 */
export function sanitizeLiveStep(raw: string | null | undefined): string {
  const clean = cleanOneLine(raw ?? undefined);
  if (!clean) return "";
  return clean.length > 140 ? `${clean.slice(0, 139)}…` : clean;
}

/**
 * Live status label for the Rooms chat work turn (SPEC §7).
 * - Stopping wins while stopping is pending.
 * - Sending shows "Sending…".
 * - Uses latest redacted live step (thread activity or running step summary) when available.
 * - Falls back to "Writing" when streaming text without a step, or "Working" when no step is known.
 * - Never appends private reasoning (`live.thinking`) or raw tool dumps.
 */
export function roomsWorkLabel(
  phase: WorkPhase,
  live: LiveWork | null | undefined,
  threadActivity?: string | null,
  botActivity?: string | null,
  stopping = false,
): string {
  if (stopping && phase !== "none") return "Stopping…";
  if (phase === "sending") return "Sending…";
  const activity = sanitizeLiveStep(threadActivity) || sanitizeLiveStep(botActivity);
  const running = live?.steps.findLast((step) => step.status === "running");
  const runningSummary = sanitizeLiveStep(running?.summary);
  if (runningSummary) return activity || runningSummary;
  if (activity) return activity;
  if (live?.text && live.text.trim()) return "Writing";
  return "Working";
}

/**
 * Distinct, words-first state summary for an agent row in Team (SPEC §7).
 * Every agent gets a clear state in words even with images off.
 * A working thread never hides a separate approval, review, open question, or failed run.
 */
export function teamAgentSummary(
  bot: BotStatus,
  today?: TodayLike,
  opts: { now?: number } = {},
): TeamAgentSummary {
  const place = assignedPlaceLabel(bot);
  const placeKind = bot.kind;
  const waitingEntries = (today?.needs_you?.waiting ?? []).filter((w) => w.bot_id === bot.id);
  const askEntries = (today?.needs_you?.asks ?? []).filter((a) => a.bot_id === bot.id);
  const failureEntries = (today?.needs_you?.failures ?? []).filter((f) => f.bot_id === bot.id);
  const replyEntries = (today?.needs_you?.replies ?? []).filter((r) => r.bot_id === bot.id);
  const workingEntries = (today?.working ?? []).filter((w) => w.bot_id === bot.id);

  const hasWaiting = bot.state === "waiting"
    || Boolean(bot.active_threads?.some((t) => t.state === "waiting"))
    || waitingEntries.length > 0;
  const hasWorking = bot.state === "working"
    || Boolean(bot.active_threads?.some((t) => t.state === "working"))
    || workingEntries.length > 0;
  const hasSeparateApproval = hasWaiting && hasWorking;

  if (bot.archived) {
    return { stateWord: "Archived", detail: "", tone: "muted", place, placeKind, hasSeparateApproval: false, shimmer: false };
  }
  if (bot.needs_review) {
    return {
      stateWord: "Review definition",
      detail: "Changed outside Peers",
      tone: "attention",
      place,
      placeKind,
      hasSeparateApproval,
      shimmer: false,
    };
  }
  if (hasWaiting) {
    const title = cleanOneLine(waitingEntries[0]?.title) || cleanOneLine(bot.last_line);
    const detail = hasSeparateApproval
      ? (title ? `${title} · Also working` : "Also working")
      : title;
    return {
      stateWord: "Waiting in T3",
      detail,
      tone: "attention",
      place,
      placeKind,
      hasSeparateApproval,
      shimmer: false,
    };
  }
  if ((bot.open_asks ?? 0) > 0 || askEntries.length > 0) {
    const q = cleanOneLine(askEntries[0]?.question) || cleanOneLine(bot.ask_question);
    const count = Math.max(bot.open_asks ?? 0, askEntries.length);
    const detail = q
      ? (count > 1 ? `${q} (+${count - 1} more)` : q)
      : (count > 1 ? `${count} open questions` : "Waiting for your answer");
    return {
      stateWord: "Asks you",
      detail,
      tone: "attention",
      place,
      placeKind,
      hasSeparateApproval: false,
      shimmer: false,
    };
  }
  if (bot.last_error || failureEntries.length > 0) {
    const detail = cleanOneLine(failureEntries[0]?.title) || cleanOneLine(bot.last_error) || cleanOneLine(bot.last_line);
    return {
      stateWord: "Failed run",
      detail,
      tone: "error",
      place,
      placeKind,
      hasSeparateApproval: false,
      shimmer: false,
    };
  }
  if (bot.paused || bot.state === "paused") {
    return {
      stateWord: "Paused",
      detail: "Triggers paused",
      tone: "muted",
      place,
      placeKind,
      hasSeparateApproval: false,
      shimmer: false,
    };
  }
  if (hasWorking) {
    const step = sanitizeLiveStep(
      workingEntries[0]?.activity
      ?? bot.active_threads?.findLast((t) => t.state === "working" && t.activity)?.activity
      ?? bot.activity,
    );
    const detail = step && step.toLowerCase() !== "working" && step.toLowerCase() !== "working…" ? step : "";
    return {
      stateWord: "Working",
      detail,
      tone: "working",
      place,
      placeKind,
      hasSeparateApproval: false,
      shimmer: true,
    };
  }
  if (bot.unread > 0 || replyEntries.length > 0) {
    const title = cleanOneLine(replyEntries[0]?.title) || cleanOneLine(bot.last_line);
    const fallback = bot.unread === 1 ? "1 new reply" : `${Math.max(bot.unread, replyEntries.length)} new replies`;
    return {
      stateWord: "Replied",
      detail: title || fallback,
      tone: "unread",
      place,
      placeKind,
      hasSeparateApproval: false,
      shimmer: false,
    };
  }
  const spaceStatus = cleanOneLine(bot.space?.status);
  if (spaceStatus) {
    return { stateWord: "Quiet", detail: spaceStatus, tone: "quiet", place, placeKind, hasSeparateApproval: false, shimmer: false };
  }
  const when = ago(bot.last_active, opts.now);
  return {
    stateWord: "Quiet",
    detail: when ? `Updated ${when}` : "",
    tone: "quiet",
    place,
    placeKind,
    hasSeparateApproval: false,
    shimmer: false,
  };
}

/**
 * Priority-ordered, deduplicated active thread links for an agent row in Team (SPEC §7).
 * Surfaces review, waiting approval, open questions, failed runs, and active working threads
 * before routine unread replies, with each distinct active conversation individually addressable.
 */
export function teamAgentThreads(bot: BotStatus, today?: TodayLike): TeamThreadLink[] {
  if (bot.archived) return [];
  const links: TeamThreadLink[] = [];
  const seenThreads = new Set<string>();

  if (bot.needs_review) {
    links.push({
      key: `review:${bot.id}`,
      kind: "review",
      badge: "Review",
      label: "Check changed definition",
      tone: "attention",
    });
  }

  for (const w of today?.needs_you?.waiting ?? []) {
    if (w.bot_id !== bot.id || !w.thread_id || seenThreads.has(w.thread_id)) continue;
    seenThreads.add(w.thread_id);
    links.push({
      key: `waiting:${w.thread_id}`,
      kind: "waiting",
      threadId: w.thread_id,
      badge: "Waiting in T3",
      label: cleanOneLine(w.title) || "Approval needed",
      tone: "attention",
    });
  }
  for (const active of bot.active_threads ?? []) {
    if (active.state !== "waiting" || !active.thread_id || seenThreads.has(active.thread_id)) continue;
    seenThreads.add(active.thread_id);
    links.push({
      key: `waiting:${active.thread_id}`,
      kind: "waiting",
      threadId: active.thread_id,
      badge: "Waiting in T3",
      label: sanitizeLiveStep(active.activity) || "Approval needed",
      tone: "attention",
    });
  }

  for (const ask of today?.needs_you?.asks ?? []) {
    if (ask.bot_id !== bot.id || !ask.thread_id || seenThreads.has(ask.thread_id)) continue;
    seenThreads.add(ask.thread_id);
    links.push({
      key: `ask:${ask.thread_id}`,
      kind: "ask",
      threadId: ask.thread_id,
      badge: "Asks you",
      label: cleanOneLine(ask.question) || "Answer question",
      tone: "attention",
    });
  }

  for (const fail of today?.needs_you?.failures ?? []) {
    if (fail.bot_id !== bot.id || !fail.thread_id || seenThreads.has(fail.thread_id)) continue;
    seenThreads.add(fail.thread_id);
    links.push({
      key: `failure:${fail.thread_id}`,
      kind: "failure",
      threadId: fail.thread_id,
      badge: "Failed run",
      label: cleanOneLine(fail.title) || "Inspect failed run",
      tone: "error",
    });
  }

  for (const work of today?.working ?? []) {
    if (work.bot_id !== bot.id || !work.thread_id || seenThreads.has(work.thread_id)) continue;
    seenThreads.add(work.thread_id);
    const step = sanitizeLiveStep(work.activity);
    const title = cleanOneLine(work.title);
    links.push({
      key: `working:${work.thread_id}`,
      kind: "working",
      threadId: work.thread_id,
      badge: "Working",
      label: step || title || "Active conversation",
      tone: "working",
    });
  }
  for (const active of bot.active_threads ?? []) {
    if (active.state !== "working" || !active.thread_id || seenThreads.has(active.thread_id)) continue;
    seenThreads.add(active.thread_id);
    links.push({
      key: `working:${active.thread_id}`,
      kind: "working",
      threadId: active.thread_id,
      badge: "Working",
      label: sanitizeLiveStep(active.activity) || "Active conversation",
      tone: "working",
    });
  }

  for (const reply of today?.needs_you?.replies ?? []) {
    if (reply.bot_id !== bot.id || !reply.thread_id || seenThreads.has(reply.thread_id)) continue;
    seenThreads.add(reply.thread_id);
    links.push({
      key: `reply:${reply.thread_id}`,
      kind: "reply",
      threadId: reply.thread_id,
      badge: "Replied",
      label: cleanOneLine(reply.title) || "Read reply",
      tone: "unread",
    });
  }

  return links;
}

/** Owner-only Team notices for invalid definitions and missing assignments (SPEC §7). */
export function teamAttentionIssues(today: TodayLike, isOwner: boolean): TeamAttentionIssue[] {
  if (!isOwner || !today?.needs_you) return [];
  const out: TeamAttentionIssue[] = [];
  for (const inv of today.needs_you.invalid ?? []) {
    if (!inv.folder) continue;
    out.push({
      kind: "invalid",
      label: "Invalid definition",
      target: inv.folder,
      reason: cleanOneLine(inv.reason) || "Check this definition file before enabling automation.",
    });
  }
  for (const lost of today.needs_you.lost ?? []) {
    if (!lost.bot) continue;
    out.push({
      kind: "lost",
      label: "Missing assignment",
      target: lost.bot,
      path: lost.path ?? "",
      botId: lost.bot_id ?? "",
    });
  }
  return out;
}

/** A request or idle state alone proves nothing. Use only the last recorded
 * event, so a later reply or a new prompt supersedes an earlier stop. */
export function recordedStop(last: Pick<Message, "role" | "text" | "run" | "streaming"> | undefined): boolean {
  if (!last || last.streaming) return false;
  if (last.role === "system") return last.text === "Stopped.";
  return last.role === "bot" && (last.run?.status === "interrupted" || last.run?.status === "stopped");
}

/**
 * Per-conversation stop tracker (SPEC §7).
 * - Stopping one conversation never marks sibling conversations stopping.
 * - When a conversation leaves `working` (late completion, stopped, or failed),
 *   the stale "Stopping" state clears immediately so the real terminal state wins.
 */
export class StopTracker {
  private readonly stoppingThreads = new Map<string, number>();
  private readonly stoppedThreads = new Map<string, { at: number; durationMs?: number | null }>();

  markStopping(threadId: string, now = Date.now()): void {
    if (!threadId) return;
    this.stoppingThreads.set(threadId, now);
    this.stoppedThreads.delete(threadId);
  }

  clearStopping(threadId: string): void {
    this.stoppingThreads.delete(threadId);
  }

  isStopping(threadId: string | null | undefined): boolean {
    return Boolean(threadId && this.stoppingThreads.has(threadId));
  }

  reconcile(
    threadId: string | null | undefined,
    state: ThreadView["state"] | undefined,
    opts: { settledStatus?: string; durationMs?: number | null; now?: number } = {},
  ): boolean {
    if (!threadId) return false;
    let changed = false;
    if (state !== "working" && this.stoppingThreads.has(threadId)) {
      this.stoppingThreads.delete(threadId);
      changed = true;
    }
    if (state === "idle" && (opts.settledStatus === "stopped" || opts.settledStatus === "interrupted")) {
      this.stoppedThreads.set(threadId, { at: opts.now ?? Date.now(), durationMs: opts.durationMs });
      changed = true;
    } else if ((state !== "idle" || opts.settledStatus) && this.stoppedThreads.has(threadId)) {
      this.stoppedThreads.delete(threadId);
      changed = true;
    }
    return changed;
  }

  stoppedInfo(threadId: string | null | undefined): { at: number; durationMs?: number | null } | undefined {
    return threadId ? this.stoppedThreads.get(threadId) : undefined;
  }

  clearStopped(threadId: string): void {
    this.stoppedThreads.delete(threadId);
  }
}

/**
 * Extract non-archived agents explicitly @-mentioned in a chat draft (excluding the current agent).
 * Matches longest agent names first so multi-word names like "@Website Relaunch" resolve cleanly.
 */
export function extractMentionedBots<T extends Pick<BotStatus, "id" | "name" | "archived">>(
  text: string,
  bots: readonly T[],
  currentBotId: string | null | undefined,
): T[] {
  if (!text || !text.includes("@")) return [];
  const candidates = bots
    .filter((b) => !b.archived && b.id !== currentBotId && b.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  if (!candidates.length) return [];

  const lower = text.toLowerCase();
  const hits: { index: number; bot: T }[] = [];
  const seen = new Set<string>();
  const usedRanges: [number, number][] = [];

  for (const bot of candidates) {
    const needle = `@${bot.name.toLowerCase()}`;
    let pos = 0;
    while ((pos = lower.indexOf(needle, pos)) >= 0) {
      const before = pos === 0 ? "" : text[pos - 1]!;
      const end = pos + needle.length;
      const after = end >= text.length ? "" : text[end]!;
      const validBefore = !before || /[\s([{"']/.test(before);
      const validAfter = !after || /[\s.,!?;:)\]}"']/.test(after);
      const overlaps = usedRanges.some(([s, e]) => pos < e && end > s);
      if (validBefore && validAfter && !overlaps && !seen.has(bot.id)) {
        seen.add(bot.id);
        usedRanges.push([pos, end]);
        hits.push({ index: pos, bot });
        break;
      }
      pos += 1;
    }
  }

  hits.sort((a, b) => a.index - b.index);
  return hits.map((h) => h.bot);
}

/** Pre-dispatch audience / mention summary shown above the composer (SPEC §7). */
export function composerAudienceNote(
  mentionedNames: readonly string[],
  userCount: number,
): string {
  const parts: string[] = [];
  if (mentionedNames.length === 1) {
    parts.push(`Also sends to ${mentionedNames[0]}`);
  } else if (mentionedNames.length > 1) {
    parts.push(`Also sends to ${mentionedNames.join(", ")}`);
  }
  if (userCount > 1) {
    parts.push("Sent messages are shared with this vault");
  }
  return parts.join(" · ");
}

/** Whether the current viewer may edit shared agent defaults/settings (SPEC §7). */
export function canEditSharedBotSettings(user: Pick<UserInfo, "role"> | null | undefined): boolean {
  return user?.role !== "member";
}

export type ProviderAvailability = {
  provider: string;
  label: string;
  ready: boolean;
  modelCount: number;
  statusText: string;
};

/**
 * Reconcile connected vs unavailable providers from `/api/models` and `state.engine.providers`.
 * Never invents new providers or enables unavailable ones.
 */
export function resolveProviderAvailability(
  engineProviders: readonly ProviderStatus[] | null | undefined,
  models: readonly ModelChoice[],
): ProviderAvailability[] {
  const countByProvider = new Map<string, number>();
  for (const m of models) {
    countByProvider.set(m.provider, (countByProvider.get(m.provider) ?? 0) + 1);
  }
  const list: readonly ProviderStatus[] = engineProviders && engineProviders.length > 0
    ? engineProviders
    : [...countByProvider.keys()].map((provider) => ({ provider, ready: true }));

  const seen = new Set<string>();
  const out: ProviderAvailability[] = [];
  for (const entry of list) {
    if (!entry.provider || seen.has(entry.provider)) continue;
    seen.add(entry.provider);
    const modelCount = countByProvider.get(entry.provider) ?? 0;
    const ready = Boolean(entry.ready);
    out.push({
      provider: entry.provider,
      label: providerDisplayName(entry.provider),
      ready,
      modelCount,
      statusText: ready
        ? (modelCount > 0 ? "Available" : "Connected")
        : (cleanOneLine(entry.message) || "Not signed in"),
    });
  }
  return out;
}

export type ModelScopePresentation = {
  currentScopeTitle: string;
  currentScopeNote: string;
  canChangeCurrent: boolean;
  defaultsTitle: string;
  defaultsNote: string;
  canEditDefaults: boolean;
};

/**
 * Separate "This conversation, from the next message" from "New conversations with this agent"
 * and enforce both the working-turn lock and the member role boundary (SPEC §7).
 */
export function modelScopePresentation(opts: {
  botName: string;
  hasOpenThread: boolean;
  threadWorking: boolean;
  canEditDefaults: boolean;
  userCount: number;
}): ModelScopePresentation {
  const currentScopeTitle = opts.hasOpenThread
    ? "This conversation, from the next message"
    : "Next conversation";
  const currentScopeNote = opts.threadWorking
    ? "Wait for the current turn to finish before changing this conversation's model."
    : opts.hasOpenThread
      ? "Earlier messages stay as they are."
      : "Applies to the new conversation you are about to start.";
  const defaultsTitle = `New conversations with ${opts.botName}`;
  const defaultsNote = !opts.canEditDefaults
    ? "Only an owner can change defaults for new conversations."
    : opts.userCount > 1
      ? `Affects everyone who starts a new conversation with ${opts.botName}. Existing conversations keep their model.`
      : `Existing conversations with ${opts.botName} keep their current settings.`;

  return {
    currentScopeTitle,
    currentScopeNote,
    canChangeCurrent: !opts.threadWorking,
    defaultsTitle,
    defaultsNote,
    canEditDefaults: opts.canEditDefaults,
  };
}

/**
 * Failure summary for an interrupted/failed conversation run (SPEC §7).
 * Never implies an automatic retry and never claims no files were changed.
 */
export function failedRunSummary(conv: Conversation | null | undefined): {
  heading: string;
  detail: string;
  lastActivity: string;
  caveat: string;
} | null {
  if (!conv || conv.thread.state !== "failed") return null;
  const detail = cleanOneLine(conv.thread.error) || "The run stopped before finishing.";
  const lastActivity = sanitizeLiveStep(conv.thread.activity)
    || sanitizeLiveStep(conv.live?.steps.at(-1)?.summary);
  return {
    heading: "The run stopped early",
    detail,
    lastActivity,
    caveat: "We could not confirm whether files changed.",
  };
}

/**
 * Multi-topic-aware companion dock line for the Rooms trial (SPEC §6 & §7).
 * Distinguishes multiple pending topics instead of hiding one behind another,
 * falls back to "Working" when no step is known, and invites asking about the current note when quiet.
 */
export function roomsDockContent(
  bot: Pick<BotStatus, "id" | "name" | "state" | "activity" | "active_threads" | "open_asks" | "ask_question" | "unread" | "last_line" | "needs_review" | "last_error">,
  today?: TodayLike,
  replyText?: string,
  pagePath?: string,
): DockContent {
  const topics: { text: string; dot: DockTone }[] = [];
  const waitingThreads = (today?.needs_you?.waiting ?? []).filter((w) => w.bot_id === bot.id);
  const askThreads = (today?.needs_you?.asks ?? []).filter((a) => a.bot_id === bot.id);
  const workingThreads = (today?.working ?? []).filter((w) => w.bot_id === bot.id);

  const hasWaiting = bot.state === "waiting"
    || Boolean(bot.active_threads?.some((t) => t.state === "waiting"))
    || waitingThreads.length > 0;
  const askCount = Math.max(bot.open_asks ?? 0, askThreads.length);
  const hasWorking = bot.state === "working"
    || Boolean(bot.active_threads?.some((t) => t.state === "working"))
    || workingThreads.length > 0;

  if (askCount > 0) {
    const q = cleanOneLine(askThreads[0]?.question) || cleanOneLine(bot.ask_question);
    topics.push({
      text: askCount > 1 ? `${askCount} questions waiting` : (q ? `${bot.name} asks: ${q}` : `${bot.name} asks you`),
      dot: "needs",
    });
  }
  if (hasWaiting) {
    topics.push({ text: "Waiting in T3", dot: "needs" });
  }
  if (bot.needs_review) {
    topics.push({ text: "Review definition", dot: "needs" });
  }
  if (bot.last_error) {
    topics.push({ text: "Last run failed", dot: "needs" });
  }
  if (hasWorking) {
    const step = sanitizeLiveStep(
      workingThreads[0]?.activity
      ?? bot.active_threads?.findLast((t) => t.state === "working" && t.activity)?.activity
      ?? bot.activity,
    );
    topics.push({ text: step || "Working", dot: "working" });
  }
  // The general unread badge includes unanswered questions. Prefer the
  // scoped update list so one agent message cannot occupy both dock slots.
  const reply = today?.needs_you?.replies?.find((item) => item.bot_id === bot.id);
  if (reply || (bot.unread > 0 && !today?.needs_you?.replies && !askCount && !hasWaiting)) {
    const firstReplyLine = (replyText ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    const fallback = cleanOneLine(reply?.title) || cleanOneLine(bot.last_line)
      || (bot.unread === 1 ? "1 new reply" : `${bot.unread} new replies`);
    topics.push({ text: reply?.title ? fallback : firstReplyLine || fallback, dot: "replied" });
  }

  if (topics.length === 0) {
    return {
      text: pagePath ? `Ask ${bot.name} about this note` : `Ask ${bot.name}`,
      dot: "",
    };
  }
  if (topics.length === 1) {
    return topics[0]!;
  }
  // Multiple distinct topics: summarize concisely so no pending approval or question is hidden.
  const compact = topics.slice(0, 2).map((t) => (t.text.length > 36 ? `${t.text.slice(0, 35)}…` : t.text));
  const extra = topics.length > 2 ? ` (+${topics.length - 2})` : "";
  return {
    text: `${compact.join(" · ")}${extra}`,
    dot: topics[0]!.dot,
  };
}

/** Contract 31. One tab orders choices for the same reader and agent,
 * including across picker lifetimes. An unsuccessful save releases its slot. */
export class ModelSaveQueue {
  private readonly tails = new Map<string, Promise<void>>();

  pending(key: string): Promise<void> | undefined {
    return this.tails.get(key);
  }

  run(key: string, write: () => Promise<void>): Promise<void> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(write);
    const finish = () => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
    const tail: Promise<void> = result.then(finish, finish);
    this.tails.set(key, tail);
    return result;
  }
}
