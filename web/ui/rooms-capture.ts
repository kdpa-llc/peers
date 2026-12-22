/**
 * Rooms New sheet (SPEC §4): Note, Tasks and Ask as separate operations.
 * Note and Tasks make one checked write to a named file (web/lib/capture.ts, CONTRACT_TESTS #17);
 * Ask sends a message to a named agent. Only the vault's acknowledgement earns "saved". Text is
 * never lost: failures stay in this session, under the marked plus, until restored or discarded.
 *
 * Phone: bottom sheet above the keyboard. Desktop, tablet and open Duo: a centred dialog,
 * confined to one segment on a fold and clear of a cover rail.
 */
import { sendToOrder, stripPageExt } from "../lib/agents.ts";
import { api, ApiError } from "../lib/api.ts";
import {
  captureStatus, captureTargets, commitCapture, previewCapture, undoCapture,
  type CaptureDraft, type CapturePreview, type CaptureReceipt, type CaptureTargets,
} from "../lib/capture.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsEnabled, roomsOffered } from "../lib/rooms.ts";
import {
  attemptId, baseName, CAPTURE_MODES, CaptureSession, classifyCommitError, countTasks, defaultNoteDestination,
  destinationAvailable, displayPath, draftSignature, issueText, keepAsOneTask, MAX_TEXT_CHARS, mentionedAgents,
  noteFilePath, pageChoices, pageFormat, pageTitle, parentPath, planTasks, primaryLabel, receiptOpenLabel,
  receiptTitle, restorePlan, statusNextStep, suggestEntryTitle, suggestNoteName, unsentItemTitle, unsentSummary,
  validateEntryTitle, validateNoteName, type CaptureMode, type NoteDestination, type UnsentItem,
} from "../lib/rooms-capture.ts";
import { readKeyboardViewport } from "../lib/viewport.ts";
import { go, isOrdinaryMode, isPhoneTabMode, openThread, showChat, store, toast } from "../state.ts";
import type { BotStatus } from "../types.ts";
import { crew } from "./crew.ts";
import { scrollToLine } from "./page.ts";
import { deactivateSheet, finishAfterSheetExit, holdSheetBackground } from "./sheet-motion.ts";
import { openAgentChat } from "./today.ts";

export type RoomsCaptureOptions = { mode?: CaptureMode; path?: string; text?: string; botId?: string; opener?: HTMLElement };

const session = new CaptureSession();
let active: { close: (o?: { restoreFocus?: boolean; immediate?: boolean }) => void; apply: (o: RoomsCaptureOptions) => void } | null = null;
let targets: CaptureTargets | null = null;
let targetsError = false;
let targetsLoading: Promise<void> | null = null;
let watching = false;

/** One deliberate write or send in flight. Its outcome lands whether or not the sheet is open. */
type Attempt =
  | { kind: "write"; id: string; version: string; draft: CaptureDraft; text: string; mode: "note" | "tasks" }
  | { kind: "ask"; clientKey: string; botId: string; botName: string; text: string };
let inFlight: Attempt | null = null;
/** The words behind each receipt of this session, for the receipt list and Undo's restore. */
const savedWords = new Map<string, { text: string; draft: CaptureDraft }>();

function ownerKey(): string | null {
  const s = store.get();
  if (!s.vault || s.needsPairing) return null;
  return `${s.vault.id}:${s.user?.id ?? "owner"}`;
}

function watchSession(): void {
  if (watching) return;
  watching = true;
  // A different viewer, a revoked device or a new vault never sees earlier words (SPEC §2 offline).
  store.on(["vault", "user", "needsPairing"], () => {
    const key = ownerKey();
    if (key !== session.owner) {
      active?.close({ restoreFocus: false, immediate: true });
      inFlight = null;
      targets = null;
      targetsLoading = null;
      targetsError = false;
      savedWords.clear();
      session.ensureOwner(key);
    }
  });
}

export function isRoomsCaptureOpen(): boolean {
  return active !== null;
}

export function closeRoomsCapture(opts?: { restoreFocus?: boolean; immediate?: boolean }): void {
  active?.close(opts);
}

/** Include parked and unfinished drafts for page unload, without marking them as failures. */
export function hasCaptureDrafts(): boolean {
  return Boolean(session.draft.text.trim() || session.unsent.length || inFlight);
}

export function roomsUnsentCount(): number {
  return session.unsentCount();
}

export function onRoomsUnsentChange(fn: (count: number) => void): () => void {
  let last = session.unsentCount();
  return session.onChange(() => {
    const n = session.unsentCount();
    if (n !== last) { last = n; fn(n); }
  });
}

/**
 * Words left in the current New sheet when the trial switches on mid-session: failed sends
 * become unsent questions and a draft is parked, so nothing typed is lost or silently sent.
 */
export function adoptLegacyNewSheet(draft: string, failed: readonly { text: string; botId: string }[]): void {
  session.ensureOwner(ownerKey());
  if (!session.owner) return;
  const names = new Map(store.get().bots.map((b) => [b.id, b.name]));
  failed.forEach((f, i) => {
    session.addUnsent({
      id: `l-${Date.now()}-${i}`, kind: "ask", text: f.text, botId: f.botId, botName: names.get(f.botId) ?? "an agent",
      state: "failed", reason: "This message was not sent.",
    });
  });
  if (draft.trim() && draft !== session.draft.text) {
    if (!session.draft.text.trim()) session.draft.text = draft;
    else session.addUnsent({ id: `p-${Date.now()}`, kind: "note", text: draft, state: "failed", reason: "Kept from the earlier sheet.", parked: true });
  }
}

/** Forget every draft, failure and receipt of this session (logout, revocation). */
export function clearRoomsCaptureSession(): void {
  active?.close({ restoreFocus: false, immediate: true });
  inFlight = null;
  targets = null;
  targetsLoading = null;
  targetsError = false;
  savedWords.clear();
  session.clear();
}

function loadTargets(force = false): Promise<void> {
  if (targetsLoading && !force) return targetsLoading;
  const request = captureTargets()
    .then((t) => { if (request === targetsLoading) { targets = t; targetsError = false; } })
    .catch(() => { if (request === targetsLoading) { targets = null; targetsError = true; } })
    .finally(() => { if (request === targetsLoading) targetsLoading = null; });
  targetsLoading = request;
  return request;
}

function agents(): BotStatus[] {
  return sendToOrder(store.get().bots);
}

function openFile(path: string, line?: number): void {
  go({ view: "page", path });
  if (line && line > 0) scrollToLine(path, line);
}

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
}

/** The usable box for a dialog: one fold segment, clear of a cover rail (SPEC §9 fold checks). */
function dialogRegion(): { left: number; top: number; width: number; height: number } | null {
  const d = store.get().duo;
  if (d.mode === "none") return null;
  const W = window.innerWidth;
  const H = window.innerHeight;
  if (d.mode === "folded-book") {
    const seg = d.segments?.[0];
    return { left: 0, top: 0, width: seg ? seg.width : Math.floor((W - d.hingePx) / 2), height: H };
  }
  if (d.mode === "folded-l") {
    const seg = d.segments?.[1];
    if (seg) return { left: 0, top: seg.top, width: W, height: seg.height };
    const half = Math.floor((H - d.hingePx) / 2);
    return { left: 0, top: H - half, width: W, height: half };
  }
  if (d.coverRail === "left") return { left: d.coverRailWidth, top: 0, width: W - d.coverRailWidth, height: H };
  if (d.coverRail === "right") return { left: 0, top: 0, width: W - d.coverRailWidth, height: H };
  return null;
}

/** Bottom sheet on a phone-sized single pane; dialog everywhere else. */
function useSheetForm(): boolean {
  const s = store.get();
  if (isOrdinaryMode(s)) return false;
  if (s.duo.mode === "folded-book" || s.duo.mode === "folded-l") return false;
  return isPhoneTabMode(s) || s.duo.coverRail !== "none" || s.duo.singlePane;
}

// ------------------------------------------------------------------ outcomes outside the sheet

function receiptToast(r: CaptureReceipt): void {
  toast(receiptTitle(r), { action: { label: receiptOpenLabel(r), run: () => openFile(r.path, r.lines[0]) } });
}

function failToast(text: string): void {
  toast(text, { error: true, action: { label: "Open", run: () => openRoomsCapture({}) } });
}

/** Ask path with a stable client key: a deliberate resend reconciles with the first if it landed. */
async function sendAsk(botId: string, text: string, clientKey: string): Promise<{ threadId: string; mentioned: { bot_id: string; thread_id: string; name: string }[] }> {
  const r = await api.post<{ thread_id: string; mentioned?: { bot_id: string; thread_id: string; name: string }[] }>(
    `/api/bots/${encodeURIComponent(botId)}/messages`, { text, client_key: clientKey }, { timeoutMs: 25_000 });
  return { threadId: r.thread_id, mentioned: r.mentioned ?? [] };
}

function announceMentions(mentioned: { bot_id: string; thread_id: string; name: string }[]): void {
  for (const m of mentioned) {
    toast(`Also sent to ${m.name}`, { action: { label: "Open", run: () => { openThread(m.bot_id, m.thread_id); showChat(); } } });
  }
}

function askFailureState(err: unknown): { state: "failed" | "unknown"; reason: string } {
  if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
    return { state: "failed", reason: err.status === 403 ? "You can't message this agent." : (err.message || "The vault refused the message.") };
  }
  return { state: "unknown", reason: "Delivery is uncertain. Check the conversation first. A retry uses the original message key." };
}

// ------------------------------------------------------------------ the sheet

export function openRoomsCapture(opts: RoomsCaptureOptions = {}): void {
  watchSession();
  session.ensureOwner(ownerKey());
  if (!session.owner) return;
  if (active) {
    active.apply(opts);
    return;
  }
  buildSheet(opts);
}

type View = "compose" | "pick" | "receipt";
type Preview = { sig: string; state: "loading" | "ok" | "error"; preview?: CapturePreview; error?: string; retryable?: boolean };

function buildSheet(initial: RoomsCaptureOptions): void {
  // WebKit does not necessarily focus a button on click.
  const opener = initial.opener ?? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body
    ? document.activeElement : null);
  const sheetForm = useSheetForm();
  const d = session.draft;

  let view: View = "compose";
  let preview: Preview | null = null;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let previewAbort: AbortController | null = null;
  let pendingCommit: string | null = null;
  let pressHoldUntil = 0;
  let restTimer: ReturnType<typeof setTimeout> | undefined;
  let notice: { tone: "info" | "warn" | "error"; text: string; actions?: { label: string; run: () => void }[] } | null = null;
  /** The last failed or unconfirmed attempt still shown in the editor. Parked under the plus on close. */
  let failure: UnsentItem | null = null;
  let receipt: CaptureReceipt | null = null;
  let receiptNote: string | null = null;
  let undoBusy = false;
  let undoUncertain = false;
  let undoConflict = false;
  let keepOne = false;
  let reviewedSig: string | null = null;
  let showExact = false;
  let pickFilter = "";
  let closing = false;
  let destroyed = false;
  let restoreFocusOnClose = true;
  let stopMotion: (() => void) | undefined;

  const titleId = "rc-title";
  const statusEl = h("div", { class: "sr-only", role: "status", "aria-live": "polite" }) as HTMLElement;
  const scrim = h("div", { class: ["rc-scrim", !sheetForm && "is-dialog"], "aria-hidden": "true" }) as HTMLElement;
  const grab = h("div", { class: "rc-handle", "aria-hidden": "true" }, h("span", { class: "rc-grab" })) as HTMLElement;
  const titleEl = h("h2", { class: "rc-title", id: titleId, tabindex: -1 }, "New") as HTMLElement;
  const backBtn = h("button", {
    class: "rc-icon-btn rc-back", type: "button", "aria-label": "Back", title: "Back",
    onclick: () => { view = "compose"; render(); focusMain(); },
  }, icon("chevronLeft", 20)) as HTMLButtonElement;
  const closeBtn = h("button", {
    class: "rc-icon-btn rc-close", type: "button", "aria-label": "Close", title: "Close",
    onclick: () => close(),
  }, icon("x", 18)) as HTMLButtonElement;
  const head = h("div", { class: "rc-head" }, backBtn, titleEl, closeBtn) as HTMLElement;
  const body = h("div", { class: "rc-body" }) as HTMLElement;
  const primary = h("button", { class: "rc-primary", type: "button", onclick: () => onPrimary() }) as HTMLButtonElement;
  const foot = h("div", { class: "rc-foot" }, primary) as HTMLElement;
  const sheet = h("div", {
    class: ["rc-sheet", sheetForm ? "is-sheet" : "is-dialog"],
    role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, tabindex: -1,
  }, grab, head, body, foot, statusEl) as HTMLElement;

  const textarea = h("textarea", {
    class: "rc-input", rows: 4, maxlength: MAX_TEXT_CHARS,
    "aria-label": "Text", spellcheck: "true",
  }) as HTMLTextAreaElement;
  const nameInput = h("input", { class: "rc-field-input", type: "text", autocomplete: "off", spellcheck: "false" }) as HTMLInputElement;
  const nameLabel = h("span", { class: "rc-field-label" });
  const nameSuffix = h("span", { class: "rc-suffix", "aria-hidden": "true" }, ".md");
  const nameHint = h("span", { class: "rc-help", id: "rc-name-hint" });
  const nameControl = h("label", { class: "rc-field" }, nameLabel,
    h("span", { class: "rc-field-row" }, nameInput, nameSuffix), nameHint);
  const modeButtons = new Map<CaptureMode, HTMLButtonElement>();
  const modeBar = h("div", { class: "rc-modes", role: "tablist", "aria-label": "What to make" },
    CAPTURE_MODES.map((m) => {
      const b = h("button", {
        class: "rc-mode", type: "button", role: "tab", id: `rc-mode-${m.id}`,
        "aria-controls": "rc-panel",
        onclick: () => setMode(m.id, false),
        onkeydown: (e: KeyboardEvent) => {
          const ids = CAPTURE_MODES.map((x) => x.id);
          const i = ids.indexOf(m.id);
          let n = -1;
          if (e.key === "ArrowRight") n = (i + 1) % ids.length;
          else if (e.key === "ArrowLeft") n = (i - 1 + ids.length) % ids.length;
          else if (e.key === "Home") n = 0;
          else if (e.key === "End") n = ids.length - 1;
          if (n >= 0) { e.preventDefault(); setMode(ids[n]!, true); }
        },
      }, icon(m.id === "note" ? "edit" : m.id === "tasks" ? "roomsTasks" : "comment", 19), m.label) as HTMLButtonElement;
      modeButtons.set(m.id, b);
      return b;
    })) as HTMLElement;
  const panel = h("div", { class: "rc-panel", id: "rc-panel", role: "tabpanel" }) as HTMLElement;

  // ---------------------------------------------------------------- derived state

  const bot = (): BotStatus | undefined => {
    const list = agents();
    return list.find((b) => b.id === d.botId) ?? undefined;
  };

  const noteDest = (): NoteDestination | null => {
    if (d.noteDestChosen) return d.noteDest;
    return defaultNoteDestination(targets);
  };

  const currentName = (): string => {
    if (d.nameEdited) return d.noteName;
    const dest = noteDest();
    return dest?.kind === "page" ? suggestEntryTitle(d.text) : suggestNoteName(d.text);
  };

  /** The exact operation the primary button would perform, or the reason it can't yet. */
  const buildDraft = (): { draft?: CaptureDraft; problem?: string; needsChoice?: boolean } => {
    if (!d.text.trim()) return { problem: "" };
    if (d.mode === "note") {
      const dest = noteDest();
      if (!dest) return { needsChoice: true, problem: targetsError ? "" : "There's no inbox set up. Choose where to save." };
      const name = currentName();
      if (dest.kind === "folder") {
        const err = validateNoteName(name);
        if (err) return { problem: err };
        return { draft: { kind: "create", path: noteFilePath(dest.folder, name), text: d.text } };
      }
      const err = validateEntryTitle(name);
      if (err) return { problem: err };
      return { draft: { kind: "append", path: dest.path, title: name.trim(), text: d.text } };
    }
    if (d.mode === "tasks") {
      if (keepOne) {
        const one = keepAsOneTask(d.text);
        if (!one) return { problem: "Too long for one task. Shorten it or save it as a note." };
        if (!d.taskPage) return { needsChoice: true };
        return { draft: { kind: "tasks", path: d.taskPage, items: [one] } };
      }
      const plan = planTasks(d.text);
      if (plan.invalid.length) return { problem: issueText(plan.invalid[0]!) };
      if (plan.tooMany) return { problem: `That's ${plan.items.length} lines. Add up to 100 tasks at a time.` };
      if (!d.taskPage) return { needsChoice: true };
      return { draft: { kind: "tasks", path: d.taskPage, items: plan.items } };
    }
    return {};
  };

  // ---------------------------------------------------------------- preview

  // WebKit can cancel a tap if the preview changes the page between touch
  // down and the synthesized click. Let that click choose its mode first.
  let pressed: number | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let deferredPreview: (() => void) | null = null;
  const releasePreview = (): void => {
    clearTimeout(releaseTimer);
    pressed = null;
    const resume = deferredPreview;
    deferredPreview = null;
    resume?.();
  };
  const endPress = (e: PointerEvent): void => {
    if (pressed !== e.pointerId) return;
    // A drag, cancellation or release outside the button may have no click.
    releaseTimer = setTimeout(releasePreview, e.type === "pointerup" && e.pointerType === "touch" ? 350 : 0);
  };
  sheet.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    clearTimeout(releaseTimer);
    pressed = e.pointerId;
  }, true);
  sheet.addEventListener("click", releasePreview);
  window.addEventListener("pointerup", endPress, true);
  window.addEventListener("pointercancel", endPress, true);
  window.addEventListener("blur", releasePreview);

  const receivePreview = (next: Preview, signal: AbortSignal): void => {
    if (signal.aborted || destroyed || closing || preview?.sig !== next.sig) return;
    if (pressed !== null) {
      deferredPreview = () => receivePreview(next, signal);
      return;
    }
    preview = next;
    if (next.state === "error") pendingCommit = null;
    render();
    if (pendingCommit === next.sig) { pendingCommit = null; onPrimary(); }
  };

  const schedulePreview = (immediate = false): void => {
    if (d.mode === "ask" || inFlight || !roomsOffered("capture")) {
      // A check that never started must not look like one still running when this draft returns.
      clearTimeout(previewTimer);
      if (preview?.state === "loading") { previewAbort?.abort(); preview = null; }
      return;
    }
    const built = buildDraft();
    if (!built.draft) {
      clearTimeout(previewTimer);
      previewAbort?.abort();
      preview = null;
      return;
    }
    const sig = draftSignature(built.draft);
    // The same draft already checked or being checked: keep that check running.
    if (preview?.sig === sig && preview.state !== "error") return;
    clearTimeout(previewTimer);
    previewAbort?.abort();
    preview = { sig, state: "loading" };
    const draft = built.draft;
    previewTimer = setTimeout(() => {
      const ctrl = new AbortController();
      previewAbort = ctrl;
      previewCapture(draft, ctrl.signal).then(
        (p) => receivePreview({ sig, state: "ok", preview: p }, ctrl.signal),
        (err: unknown) => receivePreview({ sig, state: "error", ...previewProblem(err, draft) }, ctrl.signal),
      );
    }, immediate ? 0 : 450);
  };

  const previewProblem = (err: unknown, draft: CaptureDraft): { error: string; retryable: boolean } => {
    const name = baseName(draft.path);
    if (err instanceof ApiError) {
      if (err.status === 404) return { error: `${draft.kind === "create" ? displayPath(parentPath(draft.path)) : name} isn't there any more. Choose another place.`, retryable: false };
      if (err.status === 403) return { error: `You can't write to ${name}. Choose another place.`, retryable: false };
      if (err.status === 409 && draft.kind === "create") return { error: `A file named ${name} already exists. Change the name.`, retryable: false };
      if (err.status >= 400 && err.status < 500 && err.status !== 408) return { error: err.message || "The vault can't make this change.", retryable: false };
    }
    return { error: "Can't check the destination right now. Your words stay here.", retryable: true };
  };

  // ---------------------------------------------------------------- commit

  const offline = (): boolean => store.get().connection === "offline";

  const previousWrite = (draft?: CaptureDraft): UnsentItem | undefined => {
    if (!draft) return undefined;
    const sig = draftSignature(draft);
    const match = (item: UnsentItem) => item.state === "unknown" && item.attempt && item.draft && draftSignature(item.draft) === sig;
    return failure && match(failure) ? failure : session.unsent.find(match);
  };

  // A changed draft is a new decision. Cancel any queued submission, and keep the
  // first attempt (including its original recipient and retry key) independently.
  const beginEdit = (): void => {
    pendingCommit = null;
    notice = null;
    reviewedSig = null;
    if (failure) {
      const item = failure;
      failure = null;
      session.addUnsent(item);
    }
  };

  // Make the short tap guard observable to assistive tools and automation.
  // The timer only re-enables the control. It must never carry out a press.
  const restPrimary = (): void => {
    clearTimeout(restTimer);
    pressHoldUntil = performance.now() + 400;
    const finishRest = (): void => {
      const remaining = pressHoldUntil - performance.now();
      if (destroyed) return;
      if (remaining > 0) { restTimer = setTimeout(finishRest, Math.ceil(remaining)); return; }
      if (!primary.classList.contains("is-pending")) primary.removeAttribute("aria-disabled");
    };
    restTimer = setTimeout(finishRest, 400);
  };
  const onPrimary = (): void => {
    if (closing || destroyed) return;
    if (performance.now() < pressHoldUntil) {
      notice = { tone: "info", text: "Check the destination, then tap again to confirm." };
      announce(notice.text);
      render();
      return;
    }
    if (view === "receipt") { if (!undoBusy) startAnother(); return; }
    if (inFlight) return;
    if (offline()) {
      notice = { tone: "warn", text: "You're offline. Nothing is sent or saved until you reconnect. Your words stay here." };
      render();
      return;
    }
    if (d.mode === "ask") { void ask(); return; }
    const built = buildDraft();
    const prior = previousWrite(built.draft);
    if (prior?.attempt && prior.draft) {
      // A restored or retyped attempt is still the same operation, even after changing modes.
      const a = prior.attempt;
      session.removeUnsent(prior.id);
      failure = prior;
      checkAgain({ kind: "write", id: a.id, version: a.version, draft: prior.draft, text: d.text, mode: prior.kind === "tasks" ? "tasks" : "note" });
      return;
    }
    if (!roomsOffered("capture")) { render(); return; }
    if (built.needsChoice) { openPicker(); return; }
    if (!built.draft) { if (built.problem) { notice = { tone: "error", text: built.problem }; render(); } return; }
    if (d.mode === "tasks" && !keepOne) {
      const plan = planTasks(d.text);
      const sig = draftSignature(built.draft);
      if (plan.review.length && reviewedSig !== sig) {
        notice = { tone: "warn", text: "Check the flagged lines, then confirm." };
        render();
        body.querySelector<HTMLElement>(".rc-review")?.focus();
        return;
      }
    }
    const sig = draftSignature(built.draft);
    if (preview?.sig === sig && preview.state === "ok") { void commit(); return; }
    if (preview?.sig === sig && preview.state === "error" && !preview.retryable) return;
    pendingCommit = sig;
    schedulePreview(true);
    render();
  };

  const commit = async (retry?: { id: string; version: string; draft: CaptureDraft }): Promise<void> => {
    if (inFlight || !roomsOffered("capture")) return;
    let draft: CaptureDraft;
    let version: string;
    let id: string;
    if (retry) {
      ({ draft, version, id } = retry);
    } else {
      const built = buildDraft();
      if (!built.draft || preview?.state !== "ok" || preview.sig !== draftSignature(built.draft) || !preview.preview) return;
      draft = built.draft;
      version = preview.preview.version;
      id = attemptId();
    }
    const attempt: Attempt = { kind: "write", id, version, draft, text: d.text, mode: d.mode === "tasks" ? "tasks" : "note" };
    inFlight = attempt;
    notice = null;
    announce(d.mode === "tasks" ? `Adding ${countTasks(draft.kind === "tasks" ? draft.items.length : 1)}…` : "Saving…");
    render();
    try {
      const r = await commitCapture({ id, draft, version });
      if (session.draft !== d) return;
      landed(attempt, r);
    } catch (err) {
      if (session.draft !== d) return;
      const f = classifyCommitError(err);
      if (f.kind === "rejected") {
        failedWrite(attempt, f.stale ? "stale" : "rejected", f.message);
      } else {
        await reconcile(attempt, f.message);
      }
    }
  };

  /** A lost answer: ask the vault what happened to this exact id before offering anything. */
  const reconcile = async (attempt: Extract<Attempt, { kind: "write" }>, why: string, retryMissing = false): Promise<void> => {
    try {
      const st = await captureStatus(attempt.id);
      if (session.draft !== d) return;
      const next = statusNextStep(st);
      if ((next === "saved" || next === "undone") && "receipt" in st) { landed(attempt, st.receipt); return; }
      if (next === "retry-same") {
        // An older request can still be in transit. Recheck on explicit retry, and only
        // use the original operation and preview so the two requests cannot both land.
        if (retryMissing && roomsOffered("capture") && !destroyed && inFlight === attempt && d.text === attempt.text) {
          inFlight = null;
          await commit({ id: attempt.id, version: attempt.version, draft: attempt.draft });
        } else {
          failedWrite(attempt, "missing", (why + " The vault hasn't recorded this save yet. Check again or retry this same save.").trim());
        }
        return;
      }
      failedWrite(attempt, "unknown", `${why} The vault can't tell yet whether it was saved.`);
    } catch {
      if (session.draft === d) failedWrite(attempt, "unknown", `${why} We couldn't check whether it was saved.`);
    }
  };

  const landed = (attempt: Extract<Attempt, { kind: "write" }>, r: CaptureReceipt): void => {
    if (inFlight === attempt) inFlight = null;
    savedWords.set(r.id, { text: attempt.text, draft: attempt.draft });
    if (failure?.attempt?.id === attempt.id || failure?.text === attempt.text) failure = null;
    session.addReceipt(r);
    for (const u of session.unsent) if (u.attempt?.id === attempt.id) session.removeUnsent(u.id);
    if (destroyed || session.draft.text !== attempt.text) {
      if (session.draft.text === attempt.text) Object.assign(session.draft, { text: "", nameEdited: false, noteName: "" });
      receiptToast(r);
      return;
    }
    d.text = "";
    d.noteName = "";
    d.nameEdited = false;
    keepOne = false;
    reviewedSig = null;
    preview = null;
    receipt = r;
    undoUncertain = false;
    undoConflict = false;
    receiptNote = null;
    view = "receipt";
    announce(`${receiptTitle(r)}. ${displayPath(r.path)}`);
    render();
    // The exact preview may have left this shared scrolling area at its end.
    body.scrollTop = 0;
    titleEl.focus();
  };

  const failedWrite = (attempt: Extract<Attempt, { kind: "write" }>, why: "stale" | "rejected" | "missing" | "unknown", message: string): void => {
    if (inFlight === attempt) inFlight = null;
    const sheetHolds = !destroyed && d.text === attempt.text;
    if (why === "stale" && sheetHolds) {
      preview = null;
      failure = null;
      notice = { tone: "warn", text: `${baseName(attempt.draft.path)} changed since it was checked. Look at the new preview, then save again.` };
      announce(notice.text);
      schedulePreview(true);
      render();
      return;
    }
    const item: UnsentItem = {
      id: `u-${attempt.id}`, kind: attempt.mode, text: attempt.text, draft: attempt.draft,
      attempt: { id: attempt.id, version: attempt.version }, state: why === "unknown" || why === "missing" ? "unknown" : "failed",
      reason: why === "stale" ? "The page changed before it was saved. Nothing was written." : message,
    };
    if (sheetHolds) {
      failure = item;
      const actions: { label: string; run: () => void }[] = [];
      if (why === "missing") actions.push({ label: "Retry this save", run: () => checkAgain(attempt, true) });
      if (why === "unknown" || why === "missing") {
        actions.push({ label: "Check again", run: () => checkAgain(attempt) });
        actions.push({ label: `Open ${baseName(attempt.draft.path)}`, run: () => { close({ restoreFocus: false }); openFile(attempt.draft.path); } });
      }
      notice = { tone: "error", text: why === "rejected" ? `Not saved. ${message} Your words are still here.` : message, actions };
      announce(notice.text);
      render();
      return;
    }
    // The sheet was closed or the words changed: keep this attempt under the marked plus.
    session.addUnsent(item);
    if (session.draft.text === attempt.text) session.draft.text = "";
    failToast(item.state === "unknown" ? "A save wasn't confirmed. Open New to check it." : "A save didn't go through. Your words are kept under New.");
  };

  const checkAgain = (attempt: Extract<Attempt, { kind: "write" }>, retryMissing = false): void => {
    if (inFlight) return;
    inFlight = attempt;
    notice = null;
    announce("Checking whether it was saved…");
    render();
    void reconcile(attempt, "Still not confirmed.", retryMissing);
  };

  const ask = async (resend?: UnsentItem): Promise<void> => {
    if (inFlight) return;
    const target = resend ? agents().find((b) => b.id === resend.botId) : bot();
    const text = resend ? resend.text : d.text;
    if (!text.trim()) return;
    if (!target) {
      if (!resend) openPicker();
      else { notice = { tone: "error", text: "That agent isn't available any more. Restore the question and choose another." }; render(); }
      return;
    }
    // The same words to the same agent reuse the first key, so a lost answer never becomes a copy.
    const sameQuestion = (item: UnsentItem) => item.kind === "ask" && item.text.trim() === text.trim() && item.botId === target.id;
    const prior = resend ?? (failure && sameQuestion(failure) ? failure : session.unsent.find(sameQuestion));
    const clientKey = prior?.clientKey ?? attemptId().replace("cap_", "ask_");
    const attempt: Attempt = { kind: "ask", clientKey, botId: target.id, botName: target.name, text };
    inFlight = attempt;
    notice = null;
    announce(`Sending to ${target.name}…`);
    render();
    try {
      const r = await sendAsk(target.id, text.trim(), clientKey);
      if (session.draft !== d) return;
      if (inFlight === attempt) inFlight = null;
      if (prior) session.removeUnsent(prior.id);
      if (failure?.clientKey === clientKey) failure = null;
      if (!resend && session.draft.text === text) session.draft.text = "";
      if (!destroyed) close({ restoreFocus: false, immediate: true });
      openAgentChat(target.id, r.threadId);
      announceMentions(r.mentioned);
    } catch (err) {
      if (inFlight === attempt) inFlight = null;
      if (session.draft !== d) return;
      const f = askFailureState(err);
      const item: UnsentItem = {
        id: prior?.id ?? `u-${clientKey}`, kind: "ask", text, botId: target.id, botName: target.name,
        clientKey, state: f.state, reason: f.reason,
      };
      if (resend) {
        session.updateUnsent(resend.id, { state: f.state, reason: f.reason });
        if (!destroyed) { notice = { tone: "error", text: `${f.state === "unknown" ? "Still not confirmed." : "Still not sent."} ${f.reason}` }; announce(notice.text); render(); }
        else failToast("A question still wasn't sent. It's kept under New.");
        return;
      }
      if (!destroyed && d.text === text) {
        if (prior) session.removeUnsent(prior.id);
        failure = item;
        notice = {
          tone: "error",
          text: f.state === "failed" ? `Not sent. ${f.reason} Your words are still here.` : `Not confirmed. ${f.reason}`,
          actions: [{ label: "Send again", run: () => void ask() }],
        };
        announce(notice.text);
        render();
        return;
      }
      session.addUnsent(item);
      if (session.draft.text === text) session.draft.text = "";
      failToast("A question wasn't sent. It's kept under New.");
    }
  };

  const undo = async (): Promise<void> => {
    if (!receipt || undoBusy || (!undoUncertain && !roomsOffered("capture"))) return;
    const r = receipt;
    const checking = undoUncertain;
    undoBusy = true;
    receiptNote = null;
    announce(checking ? "Checking Undo…" : "Undoing…");
    render();
    try {
      let result: CaptureReceipt | undefined;
      if (!checking) {
        try {
          result = await undoCapture(r.id);
        } catch (err) {
          if (session.draft !== d) return;
          if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) throw err;
        }
      }
      // A lost response may mean Undo already completed. A check never sends another write.
      if (!result) {
        const status = await captureStatus(r.id);
        if ("receipt" in status) result = status.receipt;
      }
      if (session.draft !== d) return;
      if (!result) throw new Error("Undo status unavailable");
      receipt = result;
      session.addReceipt(result);
      undoUncertain = false;
      if (result.undone) {
        const restored = savedWords.get(r.id)?.text;
        if (restored) restoreText(restored, r.kind === "tasks" ? "tasks" : "note", r);
        receiptNote = r.kind === "tasks" ? "The page is back to its previous version. Your lines are ready to edit." : "The file is back to how it was. Your words are ready to edit.";
      } else {
        undoConflict = !result.can_undo;
        receiptNote = result.can_undo ? "Undo hasn't been recorded yet. You can try it again."
          : "The file changed after this save. Open it to compare.";
      }
    } catch (err) {
      if (session.draft !== d) return;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        undoUncertain = false;
        receipt = { ...r, can_undo: false };
        undoConflict = err.status === 409 || err.status === 412;
        receiptNote = undoConflict
          ? `${baseName(r.path)} changed after you saved it. Undo would remove that work too, so the current file stays as it is. Open it to compare.`
          : "Undo isn't available. " + err.message;
      } else {
        undoUncertain = true;
        receiptNote = "We couldn't confirm Undo. Check its status before making another change.";
      }
    } finally {
      undoBusy = false;
      if (!closing && !destroyed && view === "receipt" && session.draft === d && receipt && receiptNote) {
        announce(receiptTitle(receipt) + ". " + receiptNote);
        render();
        body.scrollTop = 0;
        titleEl.focus();
      }
    }
  };

  const restoreText = (text: string, mode: CaptureMode, r?: CaptureReceipt): void => {
    if (d.text.trim() && d.text !== text) {
      session.addUnsent({ id: attemptId(), editor: { ...d }, kind: d.mode, text: d.text, state: "failed", reason: "Kept while restoring other text.", parked: true });
    }
    d.text = text;
    d.mode = mode;
    const draft = r ? savedWords.get(r.id)?.draft : undefined;
    if (draft?.kind === "append") { d.noteName = draft.title; d.nameEdited = true; }
    if (draft?.kind === "tasks") keepOne = draft.items.length === 1 && planTasks(text).items.length > 1;
    if (r?.kind === "tasks") d.taskPage = r.path;
    if (r && r.kind !== "tasks") {
      d.noteDest = r.kind === "append" ? { kind: "page", path: r.path } : { kind: "folder", folder: parentPath(r.path) };
      d.noteDestChosen = true;
      if (r.kind === "create") { d.noteName = pageTitle(r.path); d.nameEdited = true; }
    }
  };

  const startAnother = (): void => {
    view = "compose";
    receipt = null;
    receiptNote = null;
    notice = null;
    render();
    focusMain();
  };

  // ---------------------------------------------------------------- modes, pickers, unsent

  const setMode = (mode: CaptureMode, focusTab: boolean): void => {
    if (inFlight) return;
    if (d.mode === mode) { if (focusTab) modeButtons.get(mode)?.focus(); return; }
    beginEdit();
    d.mode = mode;
    keepOne = false;
    notice = null;
    showExact = false;
    restPrimary();
    if (mode === "ask" && !bot()) {
      const list = agents();
      d.botId = list[0]?.id ?? null;
    }
    render();
    schedulePreview();
    if (focusTab) modeButtons.get(mode)?.focus();
  };

  const openPicker = (): void => {
    if (inFlight) return;
    pendingCommit = null;
    view = "pick";
    pickFilter = "";
    if (d.mode !== "ask" && !targets) void loadTargets(true).then(() => { if (!destroyed) render(); });
    render();
    queueMicrotask(() => body.querySelector<HTMLElement>(".rc-filter, .rc-option")?.focus());
  };

  const choose = (apply: () => void): void => {
    if (inFlight) return;
    beginEdit();
    apply();
    view = "compose";
    pendingCommit = null;
    notice = null;
    restPrimary();
    preview = null;
    render();
    schedulePreview();
    focusMain();
  };

  const restoreUnsent = (item: UnsentItem): void => {
    const hadFailure = Boolean(failure);
    beginEdit();
    const plan = restorePlan(session.draft, item);
    if (plan.park && !hadFailure) session.addUnsent({ id: attemptId(), editor: { ...d }, kind: d.mode, text: d.text, state: "failed", reason: "Kept while restoring other text.", parked: true });
    session.removeUnsent(item.id);
    Object.assign(d, plan.next);
    keepOne = item.draft?.kind === "tasks" && item.draft.items.length === 1 && planTasks(item.text).items.length > 1;
    failure = item.parked ? null : item;
    notice = item.state === "unknown"
      ? { tone: "warn", text: "This wasn't confirmed. Check the destination before saving again." }
      : null;
    if (item.state === "unknown" && item.attempt && item.draft) {
      const attempt = { kind: "write", id: item.attempt.id, version: item.attempt.version, draft: item.draft, text: item.text, mode: item.kind === "tasks" ? "tasks" : "note" } as Extract<Attempt, { kind: "write" }>;
      inFlight = attempt;
      announce("Checking whether it was saved…");
      void reconcile(attempt, "");
    }
    view = "compose";
    preview = null;
    render();
    schedulePreview();
    focusMain();
  };

  // ---------------------------------------------------------------- rendering

  const announce = (text: string): void => {
    statusEl.textContent = "";
    requestAnimationFrame(() => { statusEl.textContent = text; });
  };

  const destRow = (): Node | null => {
    if (d.mode === "note") {
      const dest = noteDest();
      if (!dest) {
        return destButton("folder", targetsError ? "Couldn't load places to save" : targets ? "Choose where to save" : "Loading places…",
          targetsError ? "Try again or ask Vault to file it" : "No inbox is set up", targetsError ? "Retry" : "Choose", targetsError ? () => { void loadTargets(true).then(() => { if (!destroyed) render(); }); } : openPicker);
      }
      if (dest.kind === "folder") {
        const name = currentName().trim();
        return destButton("folder", name ? displayPath(noteFilePath(dest.folder, name)) : displayPath(dest.folder), "New Markdown note", "Change", openPicker);
      }
      return destButton("file", displayPath(dest.path), pageFormat(dest.path) === "org" ? "Append one Org entry" : "Append one Markdown section", "Change", openPicker);
    }
    if (d.mode === "tasks") {
      const n = keepOne ? 1 : planTasks(d.text).items.length;
      if (!d.taskPage) return destButton("tasks", "Choose a page", n === 1 ? "Your task will go here" : n > 1 ? `All ${countTasks(n)} will go here` : "Tasks go on one page", "Choose", openPicker);
      const org = pageFormat(d.taskPage) === "org";
      const plural = org ? "Org headings" : "checkboxes";
      const format = n === 1 ? (org ? "1 Org heading" : "1 checkbox") : n > 1 ? `${n} ${plural}` : `Adds ${plural}`;
      const folder = displayPath(parentPath(d.taskPage));
      return destButton("tasks", `${folder} / ${baseName(d.taskPage)}`, format, "Change", openPicker);
    }
    const b = bot();
    if (!b) return destButton("agents", "Choose an agent", "Starts a new conversation", "Choose", openPicker);
    return h("button", { class: "rc-dest", type: "button", onclick: openPicker, "aria-label": `Recipient: ${b.name}, new conversation. Change` },
      h("span", { class: "rc-dest-art", "aria-hidden": "true" }, crew(b, 36)),
      h("span", { class: "rc-dest-text" }, h("span", { class: "rc-dest-main" }, b.name), " ", h("span", { class: "rc-dest-sub" }, "New conversation")),
      " ", h("span", { class: "rc-dest-change" }, "Change", icon("chevronRight", 15)));
  };

  const destButton = (glyph: string, main: string, sub: string, action: string, run: () => void): HTMLElement =>
    h("button", { class: "rc-dest", type: "button", onclick: run, "aria-label": `${main}, ${sub}. ${action}` },
      h("span", { class: "rc-dest-icon", "aria-hidden": "true" }, icon(glyph === "tasks" ? "roomsTasks" : glyph, 22)),
      h("span", { class: "rc-dest-text" }, h("span", { class: "rc-dest-main" }, main), " ", h("span", { class: "rc-dest-sub" }, sub)),
      " ", h("span", { class: "rc-dest-change" }, action, icon("chevronRight", 15))) as HTMLElement;

  const unsentBlock = (): Node | null => {
    const items = session.unsent.filter((u) => u.id !== failure?.id);
    if (!items.length) return null;
    return h("section", { class: "rc-unsent", "aria-label": unsentSummary(items) },
      h("p", { class: "rc-unsent-head" }, h("span", { class: "rc-dot", "aria-hidden": "true" }), unsentSummary(items)),
      items.map((item) => h("div", { class: "rc-unsent-item" },
        h("p", { class: "rc-unsent-title" }, unsentItemTitle(item)),
        h("p", { class: "rc-unsent-text" }, item.text.length > 240 ? `${item.text.slice(0, 240)}…` : item.text),
        item.parked ? null : h("p", { class: "rc-unsent-reason" }, item.reason),
        h("div", { class: "rc-unsent-actions" },
          h("button", { class: "rc-chip", type: "button", disabled: Boolean(inFlight), onclick: () => restoreUnsent(item) },
            item.parked ? "Restore draft" : item.kind === "ask" ? "Restore question" : "Restore"),
          item.kind === "ask" && !item.parked
            ? h("button", { class: "rc-chip", type: "button", disabled: Boolean(inFlight) || offline(), onclick: () => void ask(item) }, "Send again")
            : null,
          item.draft && item.attempt && item.state === "unknown"
            ? h("button", { class: "rc-chip", type: "button", onclick: () => { close({ restoreFocus: false }); openFile(item.draft!.path); } }, `Open ${baseName(item.draft.path)}`)
            : null,
          discardButton(item)))));
  };

  const discardButton = (item: UnsentItem): HTMLElement => {
    let armed = false;
    const btn = h("button", {
      class: "rc-chip rc-danger", type: "button",
      onclick: () => {
        if (!armed) { armed = true; btn.textContent = "Discard for good"; btn.setAttribute("aria-label", "Discard for good. This can't be undone"); return; }
        session.removeUnsent(item.id);
        announce("Discarded");
        render();
        focusMain();
      },
      onblur: () => { if (armed) { armed = false; btn.textContent = "Discard"; btn.removeAttribute("aria-label"); } },
    }, "Discard") as HTMLElement;
    return btn;
  };

  const tasksPreview = (): Node | null => {
    if (!d.text.trim()) return null;
    if (keepOne) {
      const one = keepAsOneTask(d.text);
      return h("div", { class: "rc-taskprev" },
        h("p", { class: "rc-help" }, "Saves as one task."),
        one ? h("ol", { class: "rc-tasklist" }, h("li", null, one)) : null,
        h("button", { class: "rc-link", type: "button", onclick: () => { if (inFlight) return; beginEdit(); keepOne = false; render(); schedulePreview(); } }, "One task per line instead"));
    }
    const plan = planTasks(d.text);
    const builtSig = (() => { const b = buildDraft(); return b.draft ? draftSignature(b.draft) : null; })();
    return h("div", { class: "rc-taskprev" },
      h("p", { class: "rc-help" }, plan.items.length ? `${countTasks(plan.items.length)}, one per non-empty line.` : "One task per non-empty line."),
      plan.items.length
        ? h("ol", { class: "rc-tasklist", "aria-label": "Tasks to add" }, plan.lines.filter((l) => l.issue !== "empty").map((l) =>
            h("li", { class: l.issue ? "has-issue" : "" }, l.title || "(empty)", l.marker ? h("span", { class: "rc-strip" }, ` removes “${l.marker.trim()}”`) : null)))
        : null,
      plan.invalid.length ? h("p", { class: "rc-issue is-error" }, issueText(plan.invalid[0]!)) : null,
      plan.review.length
        ? h("div", { class: "rc-review", tabindex: -1 },
            plan.review.slice(0, 3).map((l) => h("p", { class: "rc-issue" }, issueText(l))),
            plan.review.length > 3 ? h("p", { class: "rc-issue" }, `And ${plan.review.length - 3} more.`) : null,
            h("label", { class: "rc-check" },
              h("input", {
                type: "checkbox", checked: reviewedSig !== null && reviewedSig === builtSig,
                disabled: !builtSig,
                onchange: (e: Event) => { reviewedSig = (e.target as HTMLInputElement).checked ? builtSig : null; notice = null; render(); },
              }),
              h("span", null, "These lines look right")))
        : null,
      plan.items.length > 1
        ? h("div", { class: "rc-alt" },
            h("button", { class: "rc-link", type: "button", onclick: () => { if (inFlight) return; beginEdit(); keepOne = true; render(); schedulePreview(); } }, "Keep as one task"),
            h("button", { class: "rc-link", type: "button", onclick: () => setMode("note", false) }, "Save as a note instead"))
        : null);
  };

  const exactPreview = (): Node | null => {
    if (d.mode === "ask" || !preview) return null;
    if (preview.state === "loading") return h("p", { class: "rc-help rc-checking" }, "Checking the destination…");
    if (preview.state === "error") {
      return h("div", { class: "rc-notice is-error", role: "alert" },
        h("p", null, preview.error ?? "Can't check the destination."),
        h("div", { class: "rc-notice-actions" },
          preview.retryable ? h("button", { class: "rc-chip", type: "button", onclick: () => { preview = null; schedulePreview(true); render(); } }, "Check again") : null,
          !preview.retryable ? h("button", { class: "rc-chip", type: "button", onclick: openPicker }, "Choose another place") : null));
    }
    const p = preview.preview!;
    const summary = p.kind === "create" ? `Creates ${baseName(p.path)}`
      : p.kind === "append" ? `Adds ${p.insert.split("\n").filter((l) => l !== "").length > 1 ? "an entry" : "a line"} at the end of ${baseName(p.path)}`
      : `Adds ${countTasks(p.count)} to the end of ${baseName(p.path)}`;
    return h("div", { class: "rc-exact" },
      h("button", {
        class: "rc-link", type: "button", "aria-expanded": showExact ? "true" : "false", "aria-controls": "rc-exact-text",
        onclick: () => { showExact = !showExact; render(); body.querySelector<HTMLElement>(".rc-exact .rc-link")?.focus(); },
      }, showExact ? "Hide exact text" : "Show exact text"),
      h("span", { class: "rc-help" }, summary),
      showExact ? h("pre", { class: "rc-pre", id: "rc-exact-text", tabindex: 0, "aria-label": `Text added to ${baseName(p.path)}` }, p.insert) : null);
  };

  const helper = (): string => {
    if (d.mode === "note") {
      const dest = noteDest();
      if (!dest) return "Saves in the vault. No chat message.";
      return dest.kind === "folder" ? "Saves a file in the vault. No chat message." : "Adds an entry at the end of this file. No chat message.";
    }
    if (d.mode === "tasks") return "Adds open tasks to one page in a single save. No chat message.";
    return "Starts a new conversation. Everyone in this vault can read your message.";
  };

  // A preview can finish between touchstart and click. Removing a tab at
  // that point cancels the tap on iOS. Reparenting the editor also ends
  // IME composition. Keep the shared controls attached in their fixed order.
  const updateChildren = (parent: HTMLElement, children: (Node | null)[]): void => {
    const keep = new Set(children);
    for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
    let next = parent.firstChild;
    for (const child of children) {
      if (!child) continue;
      if (child === next) next = next.nextSibling;
      else parent.insertBefore(child, next);
    }
  };

  const renderCompose = (): void => {
    for (const [id, btn] of modeButtons) {
      const on = id === d.mode;
      btn.setAttribute("aria-selected", on ? "true" : "false");
      btn.tabIndex = on ? 0 : -1;
      btn.classList.toggle("is-on", on);
    }
    textarea.placeholder = d.mode === "note" ? "Write a thought" : d.mode === "tasks" ? "One task per line" : "Ask a question";
    textarea.setAttribute("aria-label", d.mode === "note" ? "Note text" : d.mode === "tasks" ? "Tasks, one per line" : "Question");
    if (textarea.value !== d.text) textarea.value = d.text;
    textarea.readOnly = Boolean(inFlight);
    panel.setAttribute("aria-labelledby", `rc-mode-${d.mode}`);

    const nameField = (): Node | null => {
      // The blank sheet starts with a writing surface and its destination. Reveal
      // the suggested file name as soon as there are words to save.
      if (d.mode !== "note" || (!d.text && !d.nameEdited)) return null;
      const dest = noteDest();
      if (!dest) return null;
      nameLabel.textContent = dest.kind === "folder" ? "File name" : "Heading";
      nameSuffix.hidden = dest.kind !== "folder";
      const value = currentName();
      if (document.activeElement !== nameInput) nameInput.value = value;
      nameInput.readOnly = Boolean(inFlight);
      nameInput.setAttribute("aria-describedby", "rc-name-hint");
      const err = d.text.trim() ? (dest.kind === "folder" ? validateNoteName(value) : validateEntryTitle(value)) : null;
      nameInput.setAttribute("aria-invalid", err ? "true" : "false");
      nameHint.classList.toggle("is-error", !!err);
      nameHint.textContent = err ?? (dest.kind === "folder" ? "Existing files are never replaced." : "An ordinary heading, without a task keyword.");
      return nameControl;
    };
    const mentions = d.mode === "ask" ? mentionedAgents(d.text, agents(), d.botId) : [];
    const lastReceipt = session.receipts[0];

    updateChildren(panel, [
      textarea,
      d.mode !== "ask" && !roomsOffered("capture")
        ? h("p", { role: "status", class: "rc-notice is-info" }, "Direct saving is paused. Copy your draft before reloading. Ask sends a message to an agent.")
        : null,
      nameField(),
      destRow(),
      h("p", { class: "rc-help" }, helper()),
      mentions.length ? h("p", { class: "rc-help rc-also" }, `Also goes to ${mentions.map((b) => b.name).join(", ")}, named in your message.`) : null,
      d.mode === "tasks" ? tasksPreview() : null,
      exactPreview(),
      d.mode === "note" && targetsError
        ? h("button", { class: "rc-link", type: "button", onclick: () => { const v = agents().find((b) => b.kind === "vault"); if (v) d.botId = v.id; setMode("ask", false); } }, "Ask Vault to file this instead")
        : null,
      noticeBlock(),
      lastReceipt && !d.text.trim() && !inFlight
        ? h("p", { class: "rc-help rc-last" }, `Last: ${receiptTitle(lastReceipt)} · `,
            h("button", { class: "rc-link", type: "button", onclick: () => { close({ restoreFocus: false }); openFile(lastReceipt.path, lastReceipt.lines[0]); } }, receiptOpenLabel(lastReceipt)))
        : null,
    ]);
    updateChildren(body, [modeBar, unsentBlock(), panel]);
  };

  const noticeBlock = (): Node | null => {
    if (!notice) return null;
    return h("div", { class: ["rc-notice", `is-${notice.tone}`], role: notice.tone === "error" ? "alert" : "status" },
      h("p", null, notice.text),
      notice.actions?.length
        ? h("div", { class: "rc-notice-actions" }, notice.actions.map((a) =>
            h("button", { class: "rc-chip", type: "button", disabled: Boolean(inFlight), onclick: a.run }, a.label)))
        : null);
  };

  const pickView = (): Node[] => {
    const filterInput = h("input", {
      class: "rc-filter", type: "search", placeholder: "Filter", "aria-label": "Filter",
      value: pickFilter,
      oninput: (e: Event) => { pickFilter = (e.target as HTMLInputElement).value; renderPickList(); },
    }) as HTMLInputElement;
    const list = h("div", { class: "rc-options" }) as HTMLElement;
    const renderPickList = (): void => {
      const f = pickFilter.trim().toLowerCase();
      const match = (...s: string[]): boolean => !f || s.some((x) => x.toLowerCase().includes(f));
      const groups: Node[] = [];
      const option = (selected: boolean, main: string, sub: string, run: () => void, art?: Node): HTMLElement =>
        h("button", { class: ["rc-option", selected && "is-selected"], type: "button", "aria-pressed": selected ? "true" : "false", onclick: run },
          art ?? null,
          h("span", { class: "rc-dest-text" }, h("span", { class: "rc-dest-main" }, main), " ", h("span", { class: "rc-dest-sub" }, sub)),
          selected ? h("span", { class: "rc-tick", "aria-hidden": "true" }, icon("check", 18)) : null) as HTMLElement;
      if (d.mode === "ask") {
        const opts = agents().filter((b) => match(b.name, b.path));
        groups.push(h("p", { class: "rc-group" }, "Agents"));
        for (const b of opts) {
          groups.push(option(b.id === d.botId, b.name, b.path ? stripPageExt(b.path) : "Whole vault",
            () => choose(() => { d.botId = b.id; }), h("span", { class: "rc-dest-art", "aria-hidden": "true" }, crew(b, 32))));
        }
        if (!opts.length) groups.push(h("p", { class: "rc-help" }, "No agent matches."));
      } else if (!targets) {
        groups.push(h("p", { class: "rc-help" }, targetsError ? "Couldn't load places to save." : "Loading places…"));
        if (targetsError) groups.push(h("button", { class: "rc-chip", type: "button", onclick: () => { void loadTargets(true).then(() => { if (!destroyed) render(); }); } }, "Try again"));
      } else if (d.mode === "note") {
        const cur = noteDest();
        const inbox = defaultNoteDestination(targets);
        if (inbox) {
          groups.push(h("p", { class: "rc-group" }, "Configured inbox"));
          const main = inbox.kind === "folder" ? displayPath(inbox.folder) : baseName(inbox.path);
          groups.push(option(Boolean(cur && JSON.stringify(cur) === JSON.stringify(inbox)), main,
            inbox.kind === "folder" ? "New note in this folder" : "Append an entry to this page",
            () => choose(() => { d.noteDest = inbox; d.noteDestChosen = true; })));
        }
        const folders = targets.folders.filter((x) => match(x || "Vault"));
        if (folders.length) {
          groups.push(h("p", { class: "rc-group" }, "New note in a folder"));
          for (const folder of folders.slice(0, 60)) {
            groups.push(option(cur?.kind === "folder" && cur.folder === folder, displayPath(folder), "New Markdown note",
              () => choose(() => { d.noteDest = { kind: "folder", folder }; d.noteDestChosen = true; })));
          }
        }
        const pages = pageChoices(targets.pages).filter((p) => match(p.path));
        if (pages.length) {
          groups.push(h("p", { class: "rc-group" }, "Add an entry to a page"));
          for (const p of pages.slice(0, 60)) {
            groups.push(option(cur?.kind === "page" && cur.path === p.path, p.name, p.where,
              () => choose(() => { d.noteDest = { kind: "page", path: p.path }; d.noteDestChosen = true; if (!d.nameEdited) d.noteName = ""; })));
          }
        }
        if (folders.length > 60 || pages.length > 60) groups.push(h("p", { class: "rc-help" }, "Type to filter for more."));
        if (!inbox && !folders.length && !pages.length) groups.push(h("p", { class: "rc-help" }, f ? "Nothing matches." : "You can't write anywhere in this vault."));
      } else {
        const pages = pageChoices(targets.pages).filter((p) => match(p.path));
        groups.push(h("p", { class: "rc-group" }, "Writable pages"));
        for (const p of pages.slice(0, 80)) {
          groups.push(option(d.taskPage === p.path, p.name, p.where,
            () => choose(() => { d.taskPage = p.path; })));
        }
        if (pages.length > 80) groups.push(h("p", { class: "rc-help" }, "Type to filter for more."));
        if (!pages.length) groups.push(h("p", { class: "rc-help" }, f ? "Nothing matches." : "No page here can take tasks."));
      }
      replace(list, groups);
    };
    renderPickList();
    const n = d.mode === "tasks" ? planTasks(d.text).items.length : 0;
    const helperText = d.mode === "ask" ? "Only agents you can message are listed."
      : d.mode === "tasks" ? (n === 1 ? "Choose a page for this task." : n ? `All ${countTasks(n)} will go on one page.` : "Tasks go on one page.")
      : "A folder gets a new file. A page gets a new entry.";
    const showFilter = d.mode === "ask" ? agents().length > 6 : Boolean(targets && targets.folders.length + targets.pages.length > 8);
    return [showFilter ? filterInput : null, h("p", { class: "rc-help" }, helperText), list].filter(Boolean) as Node[];
  };

  const receiptView = (): Node[] => {
    const r = receipt!;
    const saved = savedWords.get(r.id)?.draft;
    return [
      h("div", { class: ["rc-receipt", r.undone && "is-undone"] },
        h("p", { class: "rc-receipt-path" }, icon(r.kind === "tasks" ? "tasks" : "file", 16), displayPath(r.path)),
        saved?.kind === "tasks" && !r.undone
          ? h("ol", { class: "rc-tasklist", "aria-label": "Added" }, saved.items.map((t) => h("li", null, t)))
          : null,
        receiptNote ? h("p", { class: "rc-help", role: "status" }, receiptNote) : null,
        h("div", { class: "rc-receipt-actions" },
          undoConflict && roomsEnabled("reading")
            ? h("button", { class: "rc-chip", type: "button", onclick: () => {
                close({ restoreFocus: false, immediate: true });
                void import("./menus.ts").then(({ openRoomsChange }) => openRoomsChange(r.path, r.hash));
              } }, "Review change")
            : null,
          !r.undone
            ? h("button", { class: "rc-chip rc-strong", type: "button", onclick: () => { close({ restoreFocus: false }); openFile(r.path, r.lines[0]); } }, receiptOpenLabel(r))
            : null,
          r.can_undo && !r.undone && (undoUncertain || roomsOffered("capture"))
            ? h("button", { class: "rc-chip", type: "button", disabled: undoBusy || offline(), onclick: () => void undo() }, undoBusy ? (undoUncertain ? "Checking…" : "Undoing…") : undoUncertain ? "Check Undo" : "Undo")
            : null,
          r.undone && d.text.trim()
            ? h("button", { class: "rc-chip rc-strong", type: "button", onclick: startAnother }, r.kind === "tasks" ? "Edit the lines" : "Edit the note")
            : null,
          !r.undone && !r.can_undo
            ? h("span", { class: "rc-help" }, "Edit the file to change it.")
            : null)),
    ];
  };

  const render = (): void => {
    if (destroyed) return;
    sheet.classList.toggle("is-busy", Boolean(inFlight));
    primary.removeAttribute("aria-describedby");
    backBtn.hidden = view !== "pick";
    if (view === "pick") {
      titleEl.textContent = d.mode === "ask" ? "Ask an agent" : d.mode === "tasks" ? "Add tasks to" : "Save in the vault";
      replace(body, pickView());
      foot.hidden = true;
      return;
    }
    foot.hidden = false;
    if (view === "receipt" && receipt) {
      titleEl.textContent = receiptTitle(receipt);
      replace(body, receiptView());
      primary.textContent = receipt.kind === "tasks" ? "Add more tasks" : "New note";
      primary.disabled = undoBusy;
      primary.removeAttribute("aria-disabled");
      primary.classList.remove("is-pending");
      return;
    }
    titleEl.textContent = "New";
    renderCompose();
    // Keep the complete destination available at the point of confirmation,
    // including when a long name would not fit on the fixed action itself.
    const destination = panel.querySelector<HTMLElement>(".rc-dest-main");
    if (destination) {
      destination.id = "rc-destination";
      const also = panel.querySelector<HTMLElement>(".rc-also");
      if (also) also.id = "rc-additional-recipients";
      primary.setAttribute("aria-describedby", also ? destination.id + " " + also.id : destination.id);
    }
    // Primary
    const plan = d.mode === "tasks" ? planTasks(d.text) : null;
    const b = bot();
    let label = primaryLabel({
      mode: d.mode, note: noteDest(), taskCount: keepOne ? 1 : plan?.items.length ?? 0, taskPage: d.taskPage, agentName: b?.name ?? null,
    });
    let pending = false;
    if (inFlight) {
      pending = true;
      label = inFlight.kind === "ask" ? "Sending…" : inFlight.mode === "tasks" ? "Adding…" : "Saving…";
    } else if (pendingCommit) {
      pending = true;
      label = "Checking…";
    }
    const built = buildDraft();
    const checkPrevious = previousWrite(built.draft);
    if (checkPrevious && !pending) label = "Check previous save";
    const empty = !d.text.trim();
    const paused = d.mode !== "ask" && !roomsOffered("capture") && !checkPrevious;
    if (paused && !pending) label = "Saving paused";
    else if (empty && !pending && !checkPrevious && d.mode === "note") label = "Write a note to save";
    const blocked = empty || pending || paused || (d.mode !== "ask" && !built.draft && !built.needsChoice)
      || (!checkPrevious && preview?.state === "error" && !preview.retryable && Boolean(built.draft) && preview.sig === draftSignature(built.draft!));
    if (pending) replace(primary, h("span", { class: "spinner", "aria-hidden": "true" }), label);
    else replace(primary, !checkPrevious && !paused && !built.needsChoice && d.mode === "ask" ? icon("send", 20) : null, label);
    primary.classList.toggle("is-pending", pending);
    primary.disabled = blocked && !pending;
    if (pending || performance.now() < pressHoldUntil) primary.setAttribute("aria-disabled", "true");
    else primary.removeAttribute("aria-disabled");
    syncViewport();
  };

  // ---------------------------------------------------------------- inputs

  textarea.addEventListener("input", () => {
    d.text = textarea.value;
    beginEdit();
    render();
    schedulePreview();
  });
  nameInput.addEventListener("input", () => {
    d.noteName = nameInput.value;
    d.nameEdited = true;
    beginEdit();
    render();
    schedulePreview();
  });
  const onKey = (e: KeyboardEvent): void => {
    if (destroyed || closing || e.isComposing) return;
    if (document.querySelector(".menu:not(.hidden), .modal:not(.hidden)")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (view === "pick") { view = "compose"; render(); focusMain(); }
      else close();
      return;
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && sheet.contains(document.activeElement)) {
      e.preventDefault();
      if (view === "compose") onPrimary();
      return;
    }
    if (e.key === "Tab") {
      const list = focusables(sheet);
      if (!list.length) { e.preventDefault(); sheet.focus(); return; }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const cur = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (!cur || cur === first || !sheet.contains(cur))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!cur || cur === last || !sheet.contains(cur))) { e.preventDefault(); first.focus(); }
    }
  };
  scrim.addEventListener("click", () => close());

  // Drag the handle down to close, like the other phone sheets.
  let drag: { id: number; y: number; dy: number } | null = null;
  grab.addEventListener("pointerdown", (e) => {
    if (!sheetForm || e.button > 0) return;
    drag = { id: e.pointerId, y: e.clientY, dy: 0 };
    try { grab.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    sheet.classList.add("is-dragging");
  });
  grab.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dy = Math.max(0, e.clientY - drag.y);
    sheet.style.transform = `translateY(${drag.dy}px)`;
  });
  const endDrag = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    const far = drag.dy > sheet.offsetHeight * 0.25;
    drag = null;
    sheet.classList.remove("is-dragging");
    sheet.style.transform = "";
    if (far) close();
  };
  grab.addEventListener("pointerup", endDrag);
  grab.addEventListener("pointercancel", endDrag);

  // ---------------------------------------------------------------- geometry

  const syncViewport = (): void => {
    if (destroyed) return;
    if (sheetForm) {
      const { room, kb, kbOpen } = readKeyboardViewport();
      sheet.style.setProperty("--rc-bottom", `${kb}px`);
      sheet.style.setProperty("--rc-max-h", `${Math.max(240, Math.floor(room - 12))}px`);
      sheet.classList.toggle("kb-open", kbOpen);
    } else {
      const region = dialogRegion();
      const { room } = readKeyboardViewport();
      if (region) {
        sheet.style.setProperty("--rc-left", `${region.left}px`);
        sheet.style.setProperty("--rc-top", `${region.top}px`);
        sheet.style.setProperty("--rc-w", `${region.width}px`);
        sheet.style.setProperty("--rc-h", `${Math.min(region.height, room - region.top > 0 ? room - region.top : region.height)}px`);
        scrim.style.setProperty("--rc-left", `${region.left}px`);
        scrim.style.setProperty("--rc-top", `${region.top}px`);
        scrim.style.setProperty("--rc-w", `${region.width}px`);
        scrim.style.setProperty("--rc-h", `${region.height}px`);
        sheet.classList.add("in-region");
        scrim.classList.add("in-region");
      } else {
        sheet.style.setProperty("--rc-h", `${Math.floor(room)}px`);
        sheet.classList.remove("in-region");
        scrim.classList.remove("in-region");
      }
    }
    if (document.activeElement === textarea || document.activeElement === nameInput) {
      (document.activeElement as HTMLElement).scrollIntoView({ block: "nearest" });
    }
  };

  // ---------------------------------------------------------------- lifecycle

  const focusMain = (): void => {
    queueMicrotask(() => {
      if (destroyed) return;
      if (view === "compose") textarea.focus({ preventScroll: true });
      else titleEl.focus();
    });
  };

  const finish = (): void => {
    if (destroyed) return;
    destroyed = true;
    stopMotion?.();
    clearTimeout(restTimer);
    clearTimeout(previewTimer);
    clearTimeout(releaseTimer);
    deferredPreview = null;
    window.removeEventListener("pointerup", endPress, true);
    window.removeEventListener("pointercancel", endPress, true);
    window.removeEventListener("blur", releasePreview);
    previewAbort?.abort();
    document.removeEventListener("keydown", onKey, true);
    window.visualViewport?.removeEventListener("resize", syncViewport);
    window.visualViewport?.removeEventListener("scroll", syncViewport);
    window.removeEventListener("resize", syncViewport);
    unsubStore();
    unsubSession();
    scrim.remove();
    sheet.remove();
    releaseBackground();
    if (active === instance) active = null;
    if (restoreFocusOnClose) {
      // A live Home refresh can replace the button while the sheet is open.
      const key = opener?.dataset.focus;
      const replacement = !opener?.isConnected && key
        ? document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`) : null;
      const targets = [opener, replacement, ...document.querySelectorAll<HTMLElement>(".tabbar button.tab-new, .app-rail .room-new")];
      targets.find((button) => button?.isConnected && !button.closest("[inert]") && button.getClientRects().length
        && getComputedStyle(button).visibility === "visible")?.focus({ preventScroll: true });
    }
    store.set({ layoutTick: store.get().layoutTick + 1 });
  };

  const close = (o: { restoreFocus?: boolean; immediate?: boolean } = {}): void => {
    if (destroyed || (closing && !o.immediate)) return;
    pendingCommit = null;
    restoreFocusOnClose = o.restoreFocus !== false;
    // Words that failed to send while visible move under the marked plus on close (SPEC §4).
    if (failure && !inFlight) {
      session.addUnsent(failure);
      if (d.text === failure.text) d.text = "";
      failure = null;
    }
    if (o.immediate) { finish(); return; }
    // Escape dismisses the action immediately. A second key or a pointer release
    // during the visual exit must never confirm the abandoned draft.
    closing = true;
    deactivateSheet(sheet);
    void getComputedStyle(sheet).transform;
    sheet.classList.add("is-out");
    scrim.classList.add("is-out");
    stopMotion = finishAfterSheetExit(sheet, scrim, finish);
  };

  const apply = (o: RoomsCaptureOptions): void => {
    if (inFlight) return;
    if (o.text !== undefined || o.path !== undefined || o.botId !== undefined) beginEdit();
    if (closing) {
      stopMotion?.();
      closing = false;
      sheet.inert = false;
      sheet.classList.remove("is-out");
      scrim.classList.remove("is-out");
    }
    if (view !== "compose" && (o.mode || o.text !== undefined)) { view = "compose"; receipt = null; }
    if (o.text !== undefined && o.text !== d.text) {
      if (d.text.trim()) session.addUnsent({ id: attemptId(), editor: { ...d }, kind: d.mode, text: d.text, state: "failed", reason: "Kept when new text arrived.", parked: true });
      d.text = o.text;
      d.nameEdited = false;
    }
    if (o.botId && agents().some((b) => b.id === o.botId)) d.botId = o.botId;
    if (o.path !== undefined) {
      const wantPage = o.path;
      const applyPath = (): void => {
        if (targets?.pages.includes(wantPage)) {
          if ((o.mode ?? d.mode) === "tasks") d.taskPage = wantPage;
        } else if ((o.mode ?? d.mode) === "tasks") {
          d.taskPage = null;
          notice = { tone: "warn", text: `${baseName(wantPage)} can't take tasks here. Choose a page.` };
        }
      };
      if (targets) applyPath();
      else void loadTargets().then(() => { if (!destroyed) { applyPath(); render(); schedulePreview(); } });
    }
    if (o.mode && o.mode !== d.mode) setMode(o.mode, false);
    else { render(); schedulePreview(); }
    focusMain();
  };

  const instance = { close, apply };
  active = instance;

  const unsubStore = store.on(["bots", "connection", "duo", "layoutTick"], () => {
    if (destroyed || closing) return;
    // The sheet form is chosen at open. A posture change that flips it closes and reopens.
    if (useSheetForm() !== sheetForm) {
      close({ restoreFocus: false, immediate: true });
      queueMicrotask(() => openRoomsCapture({}));
      return;
    }
    if (d.botId && !agents().some((b) => b.id === d.botId)) d.botId = null;
    if (!roomsOffered("capture")) {
      pendingCommit = null;
      schedulePreview();
    }
    render();
  });
  const unsubSession = session.onChange(() => { if (!destroyed && !closing) render(); });

  // Initial draft from the caller.
  if (initial.text !== undefined && initial.text !== d.text) {
    if (d.text.trim()) session.addUnsent({ id: attemptId(), editor: { ...d }, kind: d.mode, text: d.text, state: "failed", reason: "Kept when new text arrived.", parked: true });
    d.text = initial.text;
    d.nameEdited = false;
  }
  if (initial.mode) d.mode = initial.mode;
  else if (!d.text) d.mode = "note";
  if (initial.botId && agents().some((b) => b.id === initial.botId)) d.botId = initial.botId;
  if (!d.botId || !agents().some((b) => b.id === d.botId)) d.botId = agents()[0]?.id ?? null;

  document.addEventListener("keydown", onKey, true);
  window.visualViewport?.addEventListener("resize", syncViewport);
  window.visualViewport?.addEventListener("scroll", syncViewport);
  window.addEventListener("resize", syncViewport);
  const releaseBackground = holdSheetBackground(sheet);
  document.body.append(scrim, sheet);
  render();
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(d.text.length, d.text.length);

  const pathWanted = initial.path;
  if (pathWanted !== undefined && d.mode === "tasks") d.taskPage = null;
  void loadTargets(true).then(() => {
    if (destroyed) return;
    if (pathWanted !== undefined && d.mode === "tasks" && !d.taskPage) {
      if (targets?.pages.includes(pathWanted)) {
        if (d.mode === "tasks") d.taskPage = pathWanted;
      } else if (targets && d.mode === "tasks") {
        notice = { tone: "warn", text: `${baseName(pathWanted)} can't take tasks here. Choose a page.` };
      }
    }
    // A remembered destination that vanished needs a new choice, never a silent substitute.
    if (d.noteDestChosen && d.noteDest && !destinationAvailable(d.noteDest, targets)) {
      const gone = d.noteDest.kind === "folder" ? displayPath(d.noteDest.folder) : baseName(d.noteDest.path);
      d.noteDest = null;
      d.noteDestChosen = true;
      notice = { tone: "warn", text: `${gone} isn't available any more. Choose where to save.` };
    }
    if (d.taskPage && targets && !targets.pages.includes(d.taskPage)) {
      notice = { tone: "warn", text: `${baseName(d.taskPage)} isn't available any more. Choose a page.` };
      d.taskPage = null;
    }
    render();
    schedulePreview();
  });
}
