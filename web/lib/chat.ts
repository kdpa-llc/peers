/**
 * Pure rules for the phone chat form and shared chat composer (LAYOUT.md C15.3).
 */
import type { BotStatus, ChatAttachment, ThreadView } from "../types.ts";

/** The agent can be waiting in a different conversation (#11). The live
 * status and this reader's list arrive separately. Only link when they agree. */
export function otherWaitingChats(
  bot: Pick<BotStatus, "id" | "active_threads" | "needs_review" | "paused" | "archived">,
  threads: readonly Pick<ThreadView, "id" | "bot_id" | "archived" | "state">[],
  selected: string | null,
): string[] {
  if (!selected || bot.needs_review || bot.paused || bot.archived) return [];
  const waiting = new Set(bot.active_threads?.filter(t => t.state === "waiting").map(t => t.thread_id));
  if (!waiting.size || waiting.has(selected)) return [];
  const visible = threads.filter(t => !t.archived && t.bot_id === bot.id && t.state === "waiting");
  return visible.length === waiting.size && visible.every(t => waiting.has(t.id))
    ? visible.map(t => t.id) : [];
}

type PhoneAlertInput = {
  bot: Pick<BotStatus, "state" | "needs_review" | "open_asks" | "last_error" | "paused">;
  showThreads: boolean;
  threadId: string | null;
  convHasAsk: boolean;
  threads: readonly Pick<ThreadView, "id" | "ask">[];
};

type PhoneAlertDecision = {
  show: boolean;
  tone: "" | "attention" | "error";
  /** Optional override when the bot's default statusText would repeat the on-screen ask. */
  text?: string;
};

/**
 * Decide whether the `.bot-alert` banner under the phone chat header adds information
 * beyond the head and the open thread (LAYOUT.md C15.3).
 *
 * Shown for:
 * - changes/definition to review (`needs_review`)
 * - paused agent (`paused` / `state === "paused"`)
 * - waiting for an approval in T3 (`state === "waiting"`, which has no in-thread card)
 * - a request waiting in another conversation
 * - a run error (`last_error`)
 *
 * Not shown when the only open request is in the conversation currently on screen.
 */
export function phoneBotAlert(input: PhoneAlertInput): PhoneAlertDecision {
  const { bot, showThreads, threadId, convHasAsk, threads } = input;
  const askInThread = !showThreads && convHasAsk;
  const openAsks = bot.open_asks ?? 0;
  const otherThreadHasAsk = threads.some((t) => t.id !== threadId && Boolean(t.ask));
  const hasOtherAsk = otherThreadHasAsk
    || (openAsks > 0 && !askInThread)
    || (openAsks > 1 && askInThread);

  if (bot.needs_review) return { show: true, tone: "attention" };
  if (bot.paused || bot.state === "paused") return { show: true, tone: "" };
  if (bot.state === "waiting") return { show: true, tone: "attention" };
  if (hasOtherAsk) {
    return askInThread
      ? { show: true, tone: "attention", text: "Another conversation is waiting for your answer" }
      : { show: true, tone: "attention" };
  }
  if (bot.last_error) {
    return askInThread
      ? { show: true, tone: "error", text: "Last run failed" }
      : { show: true, tone: "error" };
  }
  return { show: false, tone: "" };
}

type ComposerChipsInput = {
  phoneForm: boolean;
  hasPage: boolean;
  pageAttached: boolean;
  hasSelection: boolean;
  selectionAttached: boolean;
  inputFocused: boolean;
  hasText: boolean;
};

type ComposerChipsDecision = {
  showBar: boolean;
  showPageChip: boolean;
  showAddPageChip: boolean;
  showSelectionChip: boolean;
};

/**
 * Decide which context chips appear above the composer row (LAYOUT.md C15.3).
 *
 * In the phone form:
 * - Chips stand above the row while the textarea has focus or holds text, and whenever
 *   a selection is attached.
 * - At rest with nothing typed and no selection, the bar is not drawn.
 * - Re-attaching a dropped page lives in the "Add" menu rather than a "+ page" chip.
 */
export function shouldShowComposerChips(input: ComposerChipsInput): ComposerChipsDecision {
  const { phoneForm, hasPage, pageAttached, hasSelection, selectionAttached, inputFocused, hasText } = input;
  const showSelectionChip = hasSelection && selectionAttached;
  if (!phoneForm) {
    const showPageChip = hasPage && pageAttached;
    const showAddPageChip = hasPage && !pageAttached;
    return {
      showBar: showPageChip || showAddPageChip || showSelectionChip,
      showPageChip,
      showAddPageChip,
      showSelectionChip,
    };
  }
  const showPageChip = hasPage && pageAttached;
  if (!showPageChip && !showSelectionChip) {
    return { showBar: false, showPageChip: false, showAddPageChip: false, showSelectionChip: false };
  }
  const showBar = showSelectionChip || inputFocused || hasText;
  return {
    showBar,
    showPageChip: showBar && showPageChip,
    showAddPageChip: false,
    showSelectionChip,
  };
}

type ChatComposerEnterInput = {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  isComposing: boolean;
  keyCode?: number;
  hasFinePointer: boolean;
  mentionsOpen: boolean;
};

type ChatComposerEnterAction = "pick-mention" | "send" | "newline";

/**
 * Decide what Enter does in the chat composer across every form (LAYOUT.md C15.3).
 * - IME composition never sends or picks.
 * - While the @ mention listbox is open, plain Enter picks from it.
 * - Where `(any-pointer: fine)` matches: Enter sends, Shift+Enter adds a line.
 * - Where `(any-pointer: fine)` does not match: Enter adds a line; Cmd/Ctrl+Enter sends.
 */
export function chatComposerEnterAction(input: ChatComposerEnterInput): ChatComposerEnterAction {
  if (input.key !== "Enter") return "newline";
  if (input.isComposing || input.keyCode === 229) return "newline";
  if (input.mentionsOpen && !input.shiftKey && !input.metaKey && !input.ctrlKey) {
    return "pick-mention";
  }
  if (input.metaKey || input.ctrlKey) return "send";
  if (input.hasFinePointer && !input.shiftKey) return "send";
  return "newline";
}

type MergedChatDraft = {
  text: string;
  selectionStart: number;
  selectionEnd: number;
};

/** These IDs are local to this app load and never go to the server. */
export function isLocalChatThread(id: string | null): boolean {
  return id?.startsWith("draft:") ?? false;
}

/** The first send can give the selected draft its ID, but cannot select another conversation. */
export function shouldOpenCreatedThread(origin: string, current: string | null): boolean {
  return current === origin;
}

type FailedSend = { order: number; text: string };
export const MAX_CHAT_FILES = 6;
type DraftFile = { file: ChatAttachment; order?: number } | { file?: undefined; thread: string; order?: undefined };
const NO_FILES: readonly DraftFile[] = [];
type StoredChatDraft = MergedChatDraft & { restored: FailedSend[]; files: readonly DraftFile[] };

function mergeFiles(first: readonly DraftFile[], second: readonly DraftFile[]): readonly DraftFile[] {
  if (!first.length) return second;
  if (!second.length) return first;
  // A retry can fail after more files have been picked. Keep every file and
  // order failed sends by when they started, even if responses arrived reversed.
  const seen = new Set<string>();
  return [...first, ...second].filter(({ file }) => {
    if (!file) return true;
    if (seen.has(file.id)) return false;
    seen.add(file.id);
    return true;
  }).sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER));
}

/** Text, selection and files belong to the originating conversation (#11). */
export class ChatDrafts {
  private readonly byBot = new Map<string, Map<string, StoredChatDraft>>();

  has(bot: string, thread: string): boolean {
    return this.byBot.get(bot)?.has(thread) ?? false;
  }

  read(bot: string, thread: string | null): MergedChatDraft {
    const draft = thread ? this.byBot.get(bot)?.get(thread) : undefined;
    return { text: draft?.text ?? "", selectionStart: draft?.selectionStart ?? 0, selectionEnd: draft?.selectionEnd ?? 0 };
  }

  files(bot: string, thread: string | null): readonly DraftFile[] {
    return (thread && this.byBot.get(bot)?.get(thread)?.files) || NO_FILES;
  }

  private write(bot: string, thread: string, draft: StoredChatDraft): void {
    let drafts = this.byBot.get(bot);
    if (!draft.text && !draft.files.length) {
      drafts?.delete(thread);
      if (!drafts?.size) this.byBot.delete(bot);
      return;
    }
    if (!drafts) {
      drafts = new Map();
      this.byBot.set(bot, drafts);
    }
    drafts.set(thread, draft);
  }

  private setFiles(bot: string, thread: string, files: readonly DraftFile[]): void {
    const draft = this.byBot.get(bot)?.get(thread) ?? { ...this.read(bot, thread), restored: [] };
    this.write(bot, thread, { ...draft, files: files.length ? files : NO_FILES });
  }

  /** Reserve the batch before any await. Each completion follows its own
   * pending slot if the first message gives the draft a permanent ID. */
  reserveUploads(bot: string, thread: string, count: number): ((file?: ChatAttachment) => void)[] {
    const files = this.files(bot, thread);
    const size = Math.max(0, Math.min(count, MAX_CHAT_FILES - files.length));
    if (!size) return [];
    const pending = Array.from({ length: size }, () => ({ thread }));
    this.setFiles(bot, thread, [...files, ...pending]);
    return pending.map(slot => file => {
      const current = this.files(bot, slot.thread);
      if (!current.includes(slot)) return;
      const next = file && !current.some(item => item.file?.id === file.id)
        ? current.map(item => item === slot ? { file } : item)
        : current.filter(item => item !== slot);
      this.setFiles(bot, slot.thread, next);
    });
  }

  removeFile(bot: string, thread: string, id: string): void {
    this.setFiles(bot, thread, this.files(bot, thread).filter(item => item.file?.id !== id));
  }

  clearFiles(bot: string, thread: string): void {
    this.setFiles(bot, thread, NO_FILES);
  }

  save(bot: string, thread: string, draft: MergedChatDraft): void {
    // Keep the relative order of restored sends while their prefix is still intact.
    const restored = [];
    let rest = draft.text;
    for (const sent of this.byBot.get(bot)?.get(thread)?.restored ?? []) {
      if (rest !== sent.text && !rest.startsWith(`${sent.text}\n\n`)) break;
      restored.push(sent);
      rest = rest.slice(sent.text.length + 2);
    }
    this.write(bot, thread, { ...draft, restored, files: this.files(bot, thread) });
  }

  localThreads(bot: string): string[] {
    return [...(this.byBot.get(bot)?.keys() ?? [])].filter(isLocalChatThread);
  }

  /** Only call with the ID returned by the send that created this local conversation. */
  move(bot: string, from: string, to: string): void {
    const drafts = this.byBot.get(bot);
    const draft = drafts?.get(from);
    if (!drafts || !draft || from === to) return;
    const existing = drafts.get(to);
    drafts.delete(from);
    for (const item of draft.files) if (!item.file) item.thread = to;
    if (!existing) {
      drafts.set(to, draft);
      return;
    }
    const merged = mergeFailedChatDraft(existing.text, draft.text, existing.selectionStart, existing.selectionEnd);
    drafts.set(to, { ...merged, restored: draft.restored, files: mergeFiles(draft.files, existing.files) });
  }

  restore(bot: string, thread: string, failed: string, order: number, files?: readonly ChatAttachment[]): void {
    if (files?.length) {
      this.setFiles(bot, thread, mergeFiles(files.map(file => ({ file, order })), this.files(bot, thread)));
    }
    if (!failed) return;
    const draft = this.read(bot, thread);
    const restored = this.byBot.get(bot)?.get(thread)?.restored ?? [];
    const earlier = restored.filter((send) => send.order < order);
    const offset = earlier.map((send) => send.text).join("\n\n").length;
    const insert = `\n\n${failed}`;
    const merged = offset ? {
      text: draft.text.slice(0, offset) + insert + draft.text.slice(offset),
      selectionStart: draft.selectionStart + (draft.selectionStart >= offset ? insert.length : 0),
      selectionEnd: draft.selectionEnd + (draft.selectionEnd >= offset ? insert.length : 0),
    } : mergeFailedChatDraft(draft.text, failed, draft.selectionStart, draft.selectionEnd);
    this.save(bot, thread, merged);
    const stored = this.byBot.get(bot)?.get(thread);
    if (stored) stored.restored = [...earlier, { order, text: failed }, ...restored.slice(earlier.length)];
  }
}

/**
 * Put a failed message back into its conversation's composer without losing or replacing
 * anything the owner typed since (LAYOUT.md C15.3):
 * - Empty (or whitespace-only) area: failed text alone, caret at its end.
 * - Non-empty area: failed text in front, one empty line (`\n\n`) between, and the
 *   owner's caret/selection shifted to stay at the same place in what was typed since.
 */
export function mergeFailedChatDraft(
  current: string,
  failed: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): MergedChatDraft {
  const rawStart = typeof selectionStart === "number" && Number.isFinite(selectionStart)
    ? selectionStart
    : current.length;
  const rawEnd = typeof selectionEnd === "number" && Number.isFinite(selectionEnd)
    ? selectionEnd
    : rawStart;
  const clampedStart = Math.max(0, Math.min(current.length, rawStart));
  const clampedEnd = Math.max(clampedStart, Math.min(current.length, rawEnd));

  if (!failed) {
    return { text: current, selectionStart: clampedStart, selectionEnd: clampedEnd };
  }
  if (!current.trim()) {
    return {
      text: failed,
      selectionStart: failed.length,
      selectionEnd: failed.length,
    };
  }
  const prefix = `${failed}\n\n`;
  return {
    text: prefix + current,
    selectionStart: clampedStart + prefix.length,
    selectionEnd: clampedEnd + prefix.length,
  };
}

// ------------------------------------------------------------------ live work turn helpers

export type WorkPhase = "sending" | "working" | "settling" | "none";

type WorkPhaseInput = {
  working: boolean;
  lastMessageRole?: string;
  lastMessagePending?: boolean;
  lastSendAt?: number;
  now: number;
  wasWorking: boolean;
  hasStreamedText: boolean;
  newBotMessageArrived: boolean;
  settlingSince?: number;
};

export const SENDING_GRACE_MS = 8000;
export const SETTLING_MAX_MS = 4000;

/**
 * Determine which live-work phase the active chat turn is in:
 * - `working`: thread state is actively working.
 * - `settling`: thread just left `working` with streamed text before the final bot message arrives (<= 4s).
 * - `sending`: owner just sent a message (pending or within 8s grace) before `working` arrives.
 * - `none`: no live-work turn needed.
 */
export function workPhase(input: WorkPhaseInput): WorkPhase {
  if (input.working) return "working";
  if (
    !input.newBotMessageArrived
    && input.hasStreamedText
    && (input.wasWorking || (input.settlingSince !== undefined && input.now - input.settlingSince < SETTLING_MAX_MS))
  ) {
    return "settling";
  }
  const pendingSend = input.lastMessageRole === "owner" && Boolean(input.lastMessagePending);
  const recentSend = input.lastMessageRole === "owner"
    && input.lastSendAt !== undefined
    && input.now - input.lastSendAt < SENDING_GRACE_MS;
  if (pendingSend || recentSend) return "sending";
  return "none";
}

/** Preserve the line breaks of short instructions. Longer ones get a single
 * excerpt with an explicit control for revealing the original in the thread. */
export function triggerExcerpt(text: string): string | undefined {
  if (text.length <= 400 && text.split("\n", 7).length < 7) return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  const head = /^.{0,160}/u.exec(flat)![0];
  if (head.length === flat.length) return flat;
  const lastSpace = head.lastIndexOf(" ");
  return (lastSpace > 96 && flat[head.length] !== " " ? head.slice(0, lastSpace) : head.trimEnd()) + "…";
}

/** Trim live thinking text to its last ~maxChars on a clean word boundary for inline preview. */
export function trimThinkingTail(text: string, maxChars = 320): { preview: string; truncated: boolean } {
  const clean = text.trim();
  if (clean.length <= maxChars) return { preview: clean, truncated: false };
  const rawTail = clean.slice(clean.length - maxChars);
  const cutAt = rawTail.indexOf(" ");
  const trimmed = cutAt > 0 && cutAt < Math.floor(maxChars * 0.4)
    ? rawTail.slice(cutAt + 1).trimStart()
    : rawTail.trimStart();
  return { preview: `…${trimmed}`, truncated: true };
}
