/** The comment sheet and batch send shared by notes, files and spaces. */
import { api, newKey, q } from "../lib/api.ts";
import { sameAnnotationPlace, type AnnotationRedo } from "../../src/vault/annotation-place.ts";
import { chatComposerEnterAction } from "../lib/chat.ts";
import { commentSaveMessage, commentTextStamp, recoveredCommentMessage, recoveredCommentSource, restoredCommentKey } from "../lib/comment-journal.ts";
import { commentChips, commentTrayCounts, commentsForBatch, COMMENT_SEND_LIMIT, discardCommentLabel, isCommenting, sendCommentLabel } from "../lib/comments.ts";
import { h, replace, watchKeyboard } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { blockQuote, POINT_BLOCK, pointedBlock, pointedLabel } from "../lib/point.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { commentAudience } from "../lib/rooms-reading.ts";
import { readKeyboardViewport } from "../lib/viewport.ts";
import { botById, currentCommentTools, fail, isMobile, loadNotes, openThread, selectBot, showChat, store, toast, toggleCommenting, type State } from "../state.ts";
import type { Note, PageData } from "../types.ts";
import { openCommentCount } from "./comment-places.ts";
import { clampOverlayToDuo, duoOverlayBounds, placeOverlayInDuo, showToast } from "./common.ts";
import {
  activeCommentPath, commentEditInSlot, commentEditSlot, commentNotesAt, commentSaveError, commentWasRemoved, currentCommentKey, draftScope, flushCommentDraft, flushPageComments,
  onCommentDraftsChanged, pendingCommentDrafts, removeCommentDraft, selectCommentKey, stageCommentDraft, visibleCommentNotes, type CommentDraft,
} from "./comment-drafts.ts";

type Rect = { x: number; y: number; w: number; h: number };
type CommentSheet = {
  page: PageData;
  draft: CommentDraft;
  rect: Rect;
  frame?: HTMLElement;
  label: string;
  fromSelection?: boolean;
  selectionInFrame?: boolean;
  spaceClearance?: (sheetTop: number | null) => void;
  block?: HTMLElement;
  cancelDrawing?: () => void;
  picture?: () => Promise<string | null>;
  cleanup?: () => void;
  restoreFocus?: () => HTMLElement | null;
};

let open: { path: string; key: string; onNote: boolean; close: (escape?: boolean) => void;
  frameSelection?: { clear: () => void; focus: () => boolean } } | undefined;
let redo: { note: Note; message: ReturnType<typeof showToast> } | undefined;
const pictures = new Map<string, { upload: Promise<string | null>; ready: Promise<void> }>();
const sending = new Map<string, Set<string>>();

export function openCommentKey(onNote = false): string | undefined {
  return open && (!onNote || open.onNote) ? open.key : undefined;
}

export function closeComment(escape = false): void {
  open?.close(escape);
}

export function handleFrameSelection(action: "clear" | "focus"): void {
  open?.frameSelection?.[action]();
}

export function matchingCommentDraft(path: string, matches: (draft: CommentDraft) => boolean): CommentDraft | undefined {
  return pendingCommentDrafts(path).find(matches)
    ?? visibleCommentNotes(store.get().notes).find((note) => note.path === path && note.status === "draft" && matches(note));
}

function endRedo(): void {
  redo?.message.dismiss();
  redo = undefined;
}

export function redoComment(note: Note): void {
  if (activeCommentPath() !== note.path || note.status !== "unresolved" || !note.updated_at) return;
  const first = currentCommentTools()[0];
  if (!first) return;
  closeComment();
  endRedo();
  const message = showToast(first === "point" ? "Point at a new place for this comment." : "Mark a new place for this comment.", {
    persistent: true,
    anchor: document.querySelector<HTMLElement>(".page-scroll") ?? undefined,
    action: { label: "Cancel", run: () => { endRedo(); store.set({ tool: "read" }); } },
  });
  redo = { note, message };
  store.set({ tool: first });
}

function keepDrawingPicture(scope: string, draft: CommentDraft, upload: Promise<string | null>): void {
  const key = draft.client_key;
  const slot = scope + key;
  let removed = false;
  const stop = onCommentDraftsChanged(() => { removed ||= commentWasRemoved(scope, key); });
  const ready = upload.then(async (attachment) => {
    const clientKey = currentCommentKey(scope, key);
    if (!attachment || scope !== draftScope() || removed || commentWasRemoved(scope, key) || commentWasRemoved(scope, clientKey)) return;
    const editSlot = commentEditSlot(scope, key);
    const pending = commentEditInSlot(editSlot)?.draft;
    const saved = store.get().notes.find((item) => item.client_key === clientKey);
    if (!pending && saved && saved.status !== "draft") return;
    const pictureKey = stageCommentDraft(scope, {
      draft: { path: draft.path, client_key: clientKey, ...pending, attachment_id: attachment },
      annotationId: saved?.annotation_id,
    }, editSlot);
    await flushCommentDraft(pictureKey, scope);
  }).finally(() => {
    stop();
    pictures.delete(slot);
  });
  pictures.set(slot, { upload, ready });
}

export function openComment(args: CommentSheet): void {
  const { page, rect, frame } = args;
  if (activeCommentPath() !== page.path) return;
  let redoSave: AnnotationRedo | undefined;
  if (redo?.note.path === page.path && !args.restoreFocus) {
    const note = redo.note;
    const busy = matchingCommentDraft(page.path, (draft) => draft.client_key !== note.client_key
      && (draft.client_key === args.draft.client_key || sameAnnotationPlace(draft, args.draft)));
    if (busy) {
      redo.message.setText("A draft already holds this place. Choose another place.");
      args.cancelDrawing?.();
      args.cleanup?.();
      return;
    }
    redoSave = { from: note.updated_at!, attempt: newKey("redo") };
    endRedo();
    args = {
      ...args, cancelDrawing: undefined,
      draft: { ...args.draft, client_key: note.client_key, instruction: note.instruction ?? "", attachment_id: null },
    };
  }
  const key = args.draft.client_key;
  if (open?.key === key) return;
  if (sending.get(page.path)?.has(key)) {
    toast("This comment is being sent");
    return;
  }
  closeComment();
  const scope = draftScope();
  const clientKey = () => currentCommentKey(scope, key);
  const name = botById(page.owner)?.name ?? "the agent";
  let saveKey = commentEditSlot(scope, key);
  const ownEdit = commentEditInSlot(saveKey);
  const fromRedo = Boolean(redoSave || ownEdit?.redo);
  const before = ownEdit?.draft ?? pendingCommentDrafts(page.path).find((item) => item.client_key === key);
  const draft = { ...args.draft, ...before };
  const blockLabel = pointedLabel(draft);
  const bodyOfNote = frame?.querySelector<HTMLElement>(".page-body");
  const block = args.block ?? (bodyOfNote ? pointedBlock(bodyOfNote, page, draft) : undefined);
  const drawing = draft.tool === "pen" || draft.tool === "arrow";
  const field = h("textarea", {
    rows: 2, maxlength: 4000, placeholder: `Tell ${name} what to change…`, "aria-label": "Instruction",
  }) as HTMLTextAreaElement;
  field.value = draft.instruction ?? "";
  let baseInstruction = ownEdit?.baseInstruction ?? draft.instruction ?? "";
  let changed = false;
  let dropped = false;
  let readingSelection = Boolean(args.fromSelection);
  let timer: number | undefined;
  const stage = (): void => {
    changed = true;
    const prior = store.get().notes.find((item) => item.client_key === clientKey());
    const pending = commentEditInSlot(saveKey)?.draft;
    saveKey = stageCommentDraft(scope, {
      draft: {
        ...draft, instruction: field.value,
        attachment_id: pending?.attachment_id !== undefined ? pending.attachment_id
          : redoSave ? null : prior?.attachment_id ?? draft.attachment_id,
      },
      baseInstruction,
      annotationId: prior?.annotation_id,
      redo: redoSave,
    }, saveKey);
    redoSave = undefined;
  };
  const save = (report = false): void => {
    clearTimeout(timer);
    void flushCommentDraft(saveKey, scope).catch((err) => { if (report) fail(err); });
  };

  if (args.cancelDrawing || redoSave) {
    stage();
    save();
  }
  if (args.picture) keepDrawingPicture(scope, draft, args.picture());

  const submit = (): void => {
    close();
    void sendDrafts(page.path, clientKey());
  };
  const add = h("button", { class: "btn", type: "button", onclick: () => close() }, "Add to batch") as HTMLButtonElement;
  const send = h("button", { class: "btn primary", type: "button", onclick: submit }, icon("send", 14), h("span")) as HTMLButtonElement;
  const kind = page.kind === "app" ? "card" : page.kind === "page" ? "note" : "file";
  const chips = commentChips(kind, draft.tool === "select" && !blockLabel).map((chip) => h("button", {
    class: "chip", type: "button", onclick: () => {
      field.value = (field.value ? `${field.value} ${chip.toLowerCase()}` : chip).slice(0, field.maxLength);
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
      edit();
    },
  }, chip));
  const phone = isMobile();
  const fixed = !phone && (!frame || store.get().duo.mode !== "none");
  const invoker = document.activeElement;
  const saveStatus = h("div", { class: "comment-save-status hidden", role: "status" });
  const recoveryStatus = h("div", { class: "comment-save-status comment-recovered-status hidden", role: "status" });
  const versions = h("select", { class: "field comment-versions hidden", "aria-label": "Draft at this target" });
  versions.addEventListener("change", () => {
    const target = waitingComments(page.path).find((note) => note.client_key === versions.value);
    if (!target) return;
    close();
    selectCommentKey(scope, target.client_key);
    openComment({ page, rect, frame, label: args.label, draft: target, block, spaceClearance: args.spaceClearance });
  });
  let versionChoices = "";
  const selectionStatus = args.fromSelection ? h("span", { class: "sr-only", role: "status" }) : null;
  // Rooms reading: say who can read the comment (drafts stay private; sent ones follow file access).
  const audience = roomsEnabled("reading")
    ? h("p", { class: "comment-audience" }, commentAudience(store.get().users.length, name))
    : null;
  const body = h("div", { class: "comment-pop-body" },
    h("div", { class: "target" }, icon("pin", 13), h("strong", null, blockLabel ?? args.label), h("span", null, `→ ${name}`)),
    versions, field, audience, selectionStatus, saveStatus, recoveryStatus, h("div", { class: "chips" }, chips));
  const dialog = h("div", {
    class: ["popover comment-pop", phone && "is-phone-sheet", fixed && "is-positioned"],
    role: "dialog", "aria-label": "Comment",
  },
    body,
    h("div", { class: "actions" }, add, send));
  const spaceClearance = phone ? args.spaceClearance : undefined;
  const sheetSize = spaceClearance ? new ResizeObserver(() => {
    if (dialog.isConnected) spaceClearance(dialog.getBoundingClientRect().top);
  }) : undefined;
  const scroller = frame?.closest<HTMLElement>(".page-scroll");
  let scrollLift = 0;
  let extraRoom: HTMLElement | undefined;
  let revealFrame = 0;

  function revealTarget(): void {
    if (!scroller || !frame || !dialog.isConnected) return;
    const canvas = scroller.getBoundingClientRect();
    const box = block?.getBoundingClientRect();
    const y = box?.top ?? frame.getBoundingClientRect().top + rect.y;
    const end = box?.bottom ?? y + rect.h;
    const sheetTop = dialog.getBoundingClientRect().top;
    const move = Math.min(end - sheetTop + 12, y - canvas.top - 8);
    if (end <= sheetTop || move <= 0) return;
    const before = scroller.scrollTop;
    // Use the same whole-pixel position when scrolling and when measuring the lift.
    const top = Math.round(before + move);
    const room = top + scroller.clientHeight - scroller.scrollHeight;
    if (room > 0) {
      extraRoom = h("div", { class: "comment-scroll-room", "aria-hidden": "true", style: { height: `${room}px` } });
      scroller.append(extraRoom);
    }
    scroller.scrollTo({ top, behavior: "instant" });
    scrollLift = scroller.scrollTop - before;
  }

  function actions(): void {
    const waiting = waitingComments(page.path);
    const queue = new Set(waiting.filter(canQueueComment).map((note) => note.client_key));
    for (const item of pendingCommentDrafts(page.path)) {
      if (commentSaveError(item)) queue.delete(item.client_key);
      else if (item.instruction?.trim() || item.ink) queue.add(item.client_key);
    }
    const content = drawing || !!field.value.trim();
    const error = commentSaveError({ path: page.path, client_key: clientKey() });
    if (content && !error) queue.add(clientKey());
    else queue.delete(clientKey());
    saveStatus.classList.toggle("hidden", !error);
    saveStatus.textContent = error ? `Unsaved comment. ${commentSaveMessage(error)}` : "";
    const recovery = recoveredCommentMessage(clientKey(), store.get().notes);
    if (recoveryStatus.textContent !== (recovery ?? "")) recoveryStatus.textContent = recovery ?? "";
    recoveryStatus.classList.toggle("hidden", !recovery);
    const source = recoveredCommentSource(clientKey()) ?? commentTextStamp(clientKey());
    const related = waiting.filter((note) => recoveredCommentSource(note.client_key) === source || commentTextStamp(note.client_key) === source);
    versions.classList.toggle("hidden", related.length < 2);
    if (related.length > 1) {
      const choices = related.map((note) => [note.client_key, note.instruction?.trim().slice(0, 80) || "Drawing"]);
      const signature = JSON.stringify(choices);
      if (versionChoices !== signature) {
        versionChoices = signature;
        replace(versions, choices.map(([key, label]) => h("option", { value: key }, label)));
      }
      versions.value = clientKey();
    }
    const label = queue.size > 1 ? `Send ${Math.min(queue.size, COMMENT_SEND_LIMIT)}` : "Send";
    const labelNode = send.lastElementChild!;
    if (labelNode.textContent !== label) labelNode.textContent = label;
    send.setAttribute("aria-label", queue.size ? sendCommentLabel(Math.min(queue.size, COMMENT_SEND_LIMIT), queue.size, name) : label);
    add.disabled = !content;
    send.disabled = !queue.size;
  }

  function refresh(): void {
    const saved = store.get().notes.find((note) => note.client_key === clientKey());
    if (saved?.status === "draft" && !commentEditInSlot(saveKey)) {
      baseInstruction = saved.instruction ?? "";
      if (field.value !== baseInstruction) {
        field.value = baseInstruction;
        grow();
      }
    }
    actions();
  }

  function place(): void {
    if (phone) {
      const { kb, room, kbOpen } = readKeyboardViewport();
      const scrolling = dialog.classList.contains("comment-sheet-scroll");
      const targetWasHidden = dialog.classList.contains("without-target");
      dialog.classList.remove("without-chips", "without-target", "tight-room", "comment-sheet-scroll");
      dialog.style.bottom = `${kb}px`;
      dialog.style.maxHeight = `${Math.max(0, Math.floor(room - 24))}px`;
      dialog.classList.toggle("over-keyboard", kbOpen);
      if (!kbOpen) {
        if (targetWasHidden) body.scrollTop = 0;
        return;
      }
      const clipped = () => body.scrollHeight > body.clientHeight + 1 || dialog.scrollHeight > dialog.clientHeight + 1;
      if (clipped()) dialog.classList.add("without-chips");
      if (clipped()) dialog.classList.add("without-target");
      if (clipped()) {
        dialog.classList.add("tight-room");
        dialog.style.maxHeight = `${Math.max(0, Math.floor(room))}px`;
      }
      if (clipped()) {
        if (body.clientHeight >= field.offsetHeight) {
          // The body can scroll to the draft switch while the actions stay put.
          if (!targetWasHidden || scrolling) {
            body.scrollTop += field.getBoundingClientRect().top - body.getBoundingClientRect().top;
          }
        } else {
          dialog.classList.add("comment-sheet-scroll");
          if (!scrolling) dialog.scrollTop += field.getBoundingClientRect().top - dialog.getBoundingClientRect().top;
        }
      }
    } else if (fixed && args.spaceClearance && (drawing || draft.anchor?.quote?.exact)) {
      const bounds = duoOverlayBounds(rect.x + rect.w / 2, rect.y + rect.h / 2);
      const pane = document.querySelector("main.page-pane")?.getBoundingClientRect();
      const left = Math.max(bounds.minX, pane ? pane.left + 8 : bounds.minX);
      const right = Math.min(bounds.maxX, pane ? pane.right - 8 : bounds.maxX);
      dialog.style.maxWidth = `${Math.max(0, right - left)}px`;
      // Re-measure at full height when the instruction grows or the viewport changes.
      dialog.style.maxHeight = "";
      dialog.style.overflowY = "auto";
      const below = Math.max(bounds.minY, rect.y + rect.h + 10);
      const above = Math.min(bounds.maxY, rect.y - 10);
      const belowRoom = bounds.maxY - below;
      const aboveRoom = above - bounds.minY;
      const flip = dialog.offsetHeight > belowRoom && aboveRoom > belowRoom;
      dialog.style.maxHeight = `${Math.max(0, flip ? aboveRoom : belowRoom)}px`;
      dialog.style.left = `${Math.max(left, Math.min(rect.x, right - dialog.offsetWidth))}px`;
      dialog.style.top = `${flip ? above - dialog.offsetHeight : below}px`;
    } else if (fixed) {
      const box = frame?.getBoundingClientRect();
      const x = rect.x + (box?.left ?? 0);
      const y = rect.y + (box?.top ?? 0);
      const at = {
        x: frame ? x + rect.w + 12 : x + rect.w - dialog.offsetWidth,
        y: frame ? y + rect.h + 10 : y + 12,
        anchorX: x + rect.w / 2, anchorY: y + rect.h / 2,
      };
      if (!placeOverlayInDuo(dialog, at)) {
        const { left, top } = clampOverlayToDuo(at, dialog.offsetWidth, dialog.offsetHeight);
        dialog.style.left = `${left}px`;
        dialog.style.top = `${top}px`;
      }
      if (args.spaceClearance) {
        const bounds = duoOverlayBounds(at.anchorX, at.anchorY);
        const pane = document.querySelector("main.page-pane")?.getBoundingClientRect();
        const left = Math.max(bounds.minX, pane ? pane.left + 8 : bounds.minX);
        const right = Math.min(bounds.maxX, pane ? pane.right - 8 : bounds.maxX);
        dialog.style.maxWidth = `${Math.max(0, right - left)}px`;
        dialog.style.left = `${Math.max(left, Math.min(at.x, right - dialog.offsetWidth))}px`;
      }
    } else if (frame) {
      const x = drawing ? rect.x + rect.w + 12 : rect.x;
      dialog.style.left = `${Math.max(8, Math.min(x, frame.clientWidth - 352))}px`;
      dialog.style.top = `${rect.y + rect.h + 10}px`;
    }
  }

  function grow(): void {
    field.style.height = "auto";
    field.style.height = `${Math.min(180, field.scrollHeight + 3)}px`;
    place();
  }

  function edit(): void {
    stage();
    clearTimeout(timer);
    timer = window.setTimeout(save, 250);
    actions();
    grow();
  }

  function outside(event: PointerEvent): void {
    cancelAnimationFrame(revealFrame);
    if (!dialog.contains(event.target as Node)) close();
  }

  function selectionChanged(): void {
    if (window.getSelection()?.isCollapsed) clearSelection();
  }

  function clearSelection(): void {
    if (readingSelection && !field.value.trim()) close();
  }

  function focusSelection(): boolean {
    if (!readingSelection) return false;
    field.focus({ preventScroll: true });
    return true;
  }

  function focusSelectionField(event: KeyboardEvent): void {
    if (!readingSelection || event.key !== "Tab" || event.shiftKey || event.defaultPrevented) return;
    if (focusSelection()) event.preventDefault();
  }

  function close(escape = false): void {
    if (open?.key !== key) return;
    open = undefined;
    // Read the owner's position before removing the sheet or its scroll room, which can clamp it.
    const restoreTop = scrollLift && frame?.isConnected && scroller?.contains(frame) && activeCommentPath() === page.path
      ? scroller.scrollTop - scrollLift
      : undefined;
    dropped = !fromRedo && !field.value.trim() && (!drawing || (escape && !!args.cancelDrawing));
    if (dropped) {
      clearTimeout(timer);
      const prior = store.get().notes.find((item) => item.client_key === clientKey());
      if (changed || before || prior) void removeCommentDraft(draft, prior?.annotation_id, false, saveKey);
      args.cancelDrawing?.();
    } else if (changed || before) save(true);
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("selectionchange", selectionChanged);
    document.removeEventListener("keydown", focusSelectionField, true);
    stopKeyboard();
    stopNotes();
    stopDrafts();
    dialog.remove();
    sheetSize?.disconnect();
    spaceClearance?.(null);
    cancelAnimationFrame(revealFrame);
    extraRoom?.remove();
    if (scroller && restoreTop !== undefined) scroller.scrollTo({ top: restoreTop, behavior: "instant" });
    block?.classList.remove("point-picked");
    document.body.classList.remove("note-open");
    args.cleanup?.();
    if (args.restoreFocus) {
      queueMicrotask(() => {
        if (!open && document.activeElement === document.body) args.restoreFocus?.()?.focus({ preventScroll: true });
      });
    } else if (escape && invoker instanceof HTMLElement && invoker.isConnected) invoker.focus({ preventScroll: true });
  }

  open = { path: page.path, key, onNote: !!frame, close,
    ...(args.selectionInFrame ? { frameSelection: { clear: clearSelection, focus: focusSelection } } : {}) };
  (phone || fixed ? document.body : frame)?.append(dialog);
  sheetSize?.observe(dialog);
  block?.classList.add("point-picked");
  if (phone) document.body.classList.add("note-open");
  const stopNotes = store.on(["notes"], refresh);
  const stopDrafts = onCommentDraftsChanged(actions);
  const stopKeyboard = watchKeyboard(() => {
    place();
    if (dialog.isConnected) spaceClearance?.(dialog.getBoundingClientRect().top);
  });
  document.addEventListener("pointerdown", outside, true);
  field.addEventListener("input", edit);
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      store.set({ tool: "read" });
      return;
    }
    if (event.target !== field) return;
    const { key, shiftKey, metaKey, ctrlKey, isComposing, keyCode } = event;
    const hasFinePointer = matchMedia("(any-pointer: fine)").matches;
    if (chatComposerEnterAction({ key, shiftKey, metaKey, ctrlKey, isComposing, keyCode, hasFinePointer, mentionsOpen: false }) !== "send") return;
    event.preventDefault();
    if (hasFinePointer && event.altKey) {
      if (!add.disabled) close();
    } else if (!send.disabled) submit();
  });
  actions();
  grow();
  if (selectionStatus) {
    if (!args.selectionInFrame) document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("keydown", focusSelectionField, true);
    dialog.addEventListener("focusin", () => { readingSelection = false; });
    requestAnimationFrame(() => { if (dialog.isConnected) selectionStatus.textContent = "Selection ready to comment. Press Tab to write a comment."; });
  } else {
    field.focus({ preventScroll: true });
  }
  if (phone && (block || args.fromSelection)) revealFrame = requestAnimationFrame(revealTarget);
}

store.on(["route", "tool", "showSource", "editingPage"], (s, changed) => {
  if (open && (open.path !== activeCommentPath() || s.showSource || s.editingPage || (changed.has("tool") && !isCommenting(s)))) closeComment();
  if (redo && (redo.note.path !== activeCommentPath() || s.showSource || s.editingPage || !isCommenting(s))) endRedo();
});

/**
 * Open an anchored comment on the narrowest pointable block covering `lines` of the open note
 * (Rooms reading: "Comment on this change"). Reuses a draft already on that block. Returns false
 * when the note is not open or no block covers the lines.
 */
export function commentOnLines(path: string, lines: [number, number]): boolean {
  const page = store.get().page;
  if (!page || page.path !== path || activeCommentPath() !== path || page.content === undefined) return false;
  const body = document.querySelector<HTMLElement>(".page-frame .page-body");
  const frame = body?.closest<HTMLElement>(".page-frame");
  if (!body || !frame) return false;
  let block: HTMLElement | undefined;
  let span = Infinity;
  for (const el of body.querySelectorAll<HTMLElement>(POINT_BLOCK)) {
    const [a, b] = (el.dataset.line ?? "").split("-").map(Number);
    if (a === undefined || b === undefined || Number.isNaN(a) || Number.isNaN(b)) continue;
    if (a > lines[0] || b < lines[1]) continue;
    if (b - a < span) { block = el; span = b - a; }
  }
  if (!block) return false;
  const own = block.dataset.line!.split("-").map(Number) as [number, number];
  const quote = blockQuote(page.content, page.path, own);
  const words = block.innerText.replace(/\s+/g, " ").trim() || quote.exact || "Block";
  const label = words.length > 60 ? `${words.slice(0, 57).trimEnd()}…` : words;
  const target = block;
  const draft = matchingCommentDraft(path, (item) => pointedBlock(body, page, item) === target);
  block.scrollIntoView({ block: "center" });
  const r = block.getBoundingClientRect();
  const f = frame.getBoundingClientRect();
  openComment({
    page, frame, label, block,
    rect: { x: r.left - f.left, y: r.top - f.top, w: r.width, h: r.height },
    draft: draft ?? { path, doc_blob: page.hash, client_key: newKey("note"), tool: "select", anchor: { lines: own, quote, label } },
  });
  return true;
}

/** Run the page shortcut from either keyboard event source. */
export function handleCommentShortcut(command: string): boolean {
  const s = store.get();
  const tools = currentCommentTools(s);
  if (command === "send" && tools.length) {
    void sendDrafts();
    return true;
  }
  if (command === "stop" || command === "cancel") {
    if (!isCommenting(s) && !openCommentKey()) return false;
    closeComment(command === "cancel");
    store.set({ tool: "read" });
    return true;
  }
  const tool = tools.find((item) => item === command);
  if (!tool) return false;
  store.set({ tool });
  return true;
}
store.on(["page"], () => {
  const path = activeCommentPath();
  if (path) void flushPageComments(path).catch(() => {});
});

export function waitingComments(path: string, notes = store.get().notes): Note[] {
  return visibleCommentNotes(notes).filter((note) => note.path === path && (note.status === "draft" || note.status === "unresolved"));
}

const lastSend = new Map<string, { signature: string; key: string }>();
type SendResult = { thread_id?: string; recipient: string; sent: Note[]; unresolved: Note[] };

export async function sendCommentAgain(note: Note): Promise<void> {
  if (note.path !== activeCommentPath() || note.status !== "failed" || !note.updated_at) return;
  const scope = draftScope();
  let result: SendResult | undefined;
  try {
    result = await api.post<SendResult>("/api/annotations/send", {
      path: note.path, keys: [note.client_key], retry_failed_at: note.updated_at,
    }, { timeoutMs: 15_000 });
  } catch {
    // A request can arrive even when its response does not.
  }
  if (!result?.sent.length && !result?.unresolved.length) {
    try {
      const { notes } = await api.get<{ notes: Note[] }>(`/api/annotations?path=${q(note.path)}`, { timeoutMs: 8_000 });
      if (scope !== draftScope()) return;
      if (activeCommentPath() === note.path) store.set({ notes: visibleCommentNotes(notes) });
      const current = notes.find((item) => item.annotation_id === note.annotation_id);
      if (current?.status === "failed" && current.updated_at === note.updated_at) {
        toast("Comment was not sent. You can send it again.", { error: true });
        return;
      }
      if (!current || current.status === "draft") return;
      result = {
        recipient: current.bot_id ?? "", thread_id: current.thread_id ?? undefined,
        sent: current.status === "unresolved" ? [] : [current],
        unresolved: current.status === "unresolved" ? [current] : [],
      };
    } catch {
      if (scope === draftScope()) toast("Couldn’t check whether the comment was sent.", { error: true });
      return;
    }
  }
  if (scope !== draftScope()) return;
  const [saved] = [...result.sent, ...result.unresolved];
  if (saved && activeCommentPath() === note.path) {
    store.set({ notes: store.get().notes.map((item) => item.client_key === note.client_key
      && item.status === "failed" && item.updated_at === note.updated_at ? saved : item) });
    void loadNotes().catch(() => {});
  }
  if (result.unresolved.length) {
    toast("The page changed here. Comment again.", { error: true });
  } else if (result.sent.length) {
    const name = botById(result.recipient)?.name ?? "the agent";
    const thread = result.thread_id;
    toast(`Sent 1 comment to ${name}`, { action: { label: "Open", run: () => {
      if (thread) openThread(result.recipient, thread);
      else selectBot(result.recipient);
      store.set({ paneTab: "chat" });
      showChat();
    } } });
  }
}

// A lost anchor stays private until Redo saves a new mark. Use the same
// eligibility in the editor, in every tray and immediately before dispatch.
function canQueueComment(note: Note): boolean {
  return !roomsEnabled("reading") || note.status !== "unresolved";
}

function sendIdentity(path: string, batch: Note[]): { slot: string; key: string } {
  const slot = `peers.comment-send.${draftScope()}${path}`;
  const signature = JSON.stringify(batch.map((note) => [note.client_key, note.updated_at]));
  let previous = lastSend.get(slot);
  try {
    const saved = sessionStorage.getItem(slot);
    if (saved) previous = JSON.parse(saved) as typeof previous;
  } catch { /* use the in-memory attempt */ }
  const key = previous?.signature === signature ? previous.key : `send-${commentTextStamp(JSON.stringify([slot, signature]))}`;
  const attempt = { signature, key };
  lastSend.set(slot, attempt);
  try { sessionStorage.setItem(slot, JSON.stringify(attempt)); } catch { /* keep it in memory */ }
  return { slot, key };
}

export async function sendDrafts(path = activeCommentPath(), include?: string): Promise<void> {
  if (!path || path !== activeCommentPath() || sending.has(path)) return;
  closeComment();
  const scope = draftScope();
  const owner = store.get().page?.owner;
  const space = store.get().space;
  const cards = space?.path === path ? space.cards : [];
  const waiting = new Set([...waitingComments(path), ...pendingCommentDrafts(path)].map((item) => item.client_key));
  sending.set(path, waiting);
  try {
    await Promise.all([...waiting].filter((key) => !commentWasRemoved(scope, key))
      .map((key) => pictures.get(scope + key)?.ready));
    await flushPageComments(path);
    const { notes } = await api.get<{ notes: Note[] }>(`/api/annotations?path=${q(path)}`);
    if (scope !== draftScope()) return;
    const unsaved = new Set(pendingCommentDrafts(path).map((item) => item.client_key));
    const focused = include ? currentCommentKey(scope, include) : undefined;
    if (focused) waiting.add(focused);
    const batch = commentsForBatch(visibleCommentNotes(notes).filter((item) => canQueueComment(item) && waiting.has(item.client_key) && !unsaved.has(item.client_key)), path, cards, focused);
    if (!batch.length) return;
    const keys = batch.map((note) => note.client_key);
    sending.set(path, new Set(keys));
    const attempt = sendIdentity(path, batch);
    let result: SendResult;
    let left = waitingComments(path, notes).length - batch.length;
    let stillDraft = 0;
    let unconfirmed = 0;
    let detail = "";
    try {
      result = await api.post<SendResult>("/api/annotations/send", { path, keys, idempotency_key: attempt.key }, { timeoutMs: 15_000 });
    } catch (err) {
      let current: Note[];
      try {
        current = (await api.get<{ notes: Note[] }>(`/api/annotations?path=${q(path)}`, { timeoutMs: 8_000 })).notes;
      } catch {
        if (scope === draftScope()) toast("Couldn’t check whether the comments were sent.", { error: true });
        return;
      }
      if (scope !== draftScope()) return;
      if (activeCommentPath() === path) store.set({ notes: visibleCommentNotes(current) });
      const checked = current.filter((note) => keys.includes(note.client_key));
      const sent = checked.filter((note) => note.status !== "draft" && note.status !== "unresolved" && note.thread_id);
      const unresolved = checked.filter((note) => note.status === "unresolved");
      stillDraft = checked.filter((note) => note.status === "draft").length;
      unconfirmed = keys.length - sent.length - unresolved.length - stillDraft;
      detail = err instanceof Error ? err.message : String(err);
      const first = sent[0];
      result = { thread_id: first?.thread_id ?? undefined, recipient: first?.bot_id ?? owner ?? "", sent, unresolved };
      left = waitingComments(path, current).length;
    }
    if (scope !== draftScope()) return;
    if (!stillDraft && !unconfirmed) {
      lastSend.delete(attempt.slot);
      try { sessionStorage.removeItem(attempt.slot); } catch { /* completed in this tab */ }
    }
    const name = botById(result.recipient)?.name ?? "the agent";
    if (result.sent.length) {
      const count = result.sent.length;
      const confirmation = `Sent ${count} ${count === 1 ? "comment" : "comments"} to ${name}`;
      const label = left ? `${confirmation}. ${left} more ${left === 1 ? "waits" : "wait"}.` : confirmation;
      toast(label, { action: { label: "Open", run: () => {
        if (result.thread_id) openThread(result.recipient, result.thread_id);
        else selectBot(result.recipient);
        store.set({ paneTab: "chat" });
        showChat();
      } } });
      if (activeCommentPath() === path && !store.get().pinned && result.thread_id) openThread(result.recipient, result.thread_id);
    }
    if (result.unresolved.length) toast("The page changed here. Comment again.", { error: true });
    if (stillDraft) {
      const label = stillDraft === keys.length ? "Comments were not sent" : `${stillDraft} ${stillDraft === 1 ? "comment was" : "comments were"} not sent`;
      toast(`${label}. Your drafts are kept. ${detail}`, { error: true });
    }
    if (unconfirmed) toast("Couldn’t confirm whether all the comments were sent.", { error: true });
    if (activeCommentPath() === path) {
      if (!open && !stillDraft && !unconfirmed) store.set({ tool: "read" });
      const saved = new Map([...result.sent, ...result.unresolved].map((note) => [note.client_key, note]));
      store.set({ notes: store.get().notes.map((note) => saved.get(note.client_key) ?? note) });
      void loadNotes().catch(() => {});
    }
  } catch (err) {
    toast(`Couldn’t prepare the comments to send. ${err instanceof Error ? err.message : String(err)}`, { error: true });
  } finally {
    sending.delete(path);
  }
}

type TrayPosition = "header" | "deck" | "dock" | "cover" | "menu";

export function commentTray(position: TrayPosition, beforeSend?: () => void) {
  const sendClass = {
    header: "send",
    deck: "btn small primary deck-btn deck-send",
    dock: "btn primary done",
    cover: "duo-rail-btn duo-rail-send primary",
    menu: "",
  }[position];
  const sendText = h("span");
  const send = h("button", {
    class: sendClass, type: "button", dataset: { tap: "extended" },
    onclick: () => { beforeSend?.(); void sendDrafts(); },
  },
    position === "dock" || position === "cover" ? null : icon("send", 15), sendText);
  const discardClass = { header: "discard", deck: "icon-btn deck-btn deck-discard", cover: "duo-rail-btn", menu: "comment-discard danger" };
  const discard = position !== "dock" ? h("button", {
    class: discardClass[position],
    type: "button", dataset: { tap: "extended" },
    onclick: () => void discardDrafts(),
  }, icon(position === "menu" ? "trash" : "x", 14), position === "menu" ? h("span") : null) : null;
  return {
    send, discard,
    update(s: State, eligible = true): void {
      const path = s.page?.path ?? "";
      const queue = commentNotesAt(path, s.notes).filter((note) => canQueueComment(note) && !commentSaveError(note));
      const { send: count, total, discard: drops } = commentTrayCounts(queue, path);
      const name = botById(s.page?.owner)?.name ?? "the agent";
      const short = `Send ${count}`;
      const label = sendCommentLabel(count, total, name);
      if (sendText.textContent !== short) sendText.textContent = short;
      send.setAttribute("aria-label", label);
      send.title = `${label} (⌘Enter)`;
      send.classList.toggle("hidden", !eligible || count === 0);
      if (discard) {
        const discardLabel = discardCommentLabel(drops);
        discard.title = discardLabel;
        discard.setAttribute("aria-label", discardLabel);
        discard.classList.toggle("hidden", !eligible || drops === 0);
        if (position === "menu") discard.lastElementChild!.textContent = discardLabel;
      }
    },
  };
}

export async function discardDrafts(): Promise<void> {
  const path = activeCommentPath();
  if (!path || sending.has(path)) return;
  const scope = draftScope();
  closeComment();
  const notes = waitingComments(path).filter((note) => note.status === "draft");
  const byKey = new Map<string, CommentDraft>(notes.map((note) => [note.client_key, note]));
  for (const draft of pendingCommentDrafts(path)) byKey.set(draft.client_key, { ...byKey.get(draft.client_key), ...draft });
  const discarded = [...byKey.values()].map((draft) => ({ draft, upload: pictures.get(scope + draft.client_key)?.upload }));
  if (!discarded.length) return;
  const removals = discarded.map(({ draft }) => removeCommentDraft(draft, notes.find((note) => note.client_key === draft.client_key)?.annotation_id));
  const count = discarded.length;
  toast(`Discarded ${count} ${count === 1 ? "comment" : "comments"}`, {
    action: { label: "Undo", run: async () => {
      if (scope !== draftScope()) return;
      const writes = discarded.map(({ draft, upload }) => {
        // Late saves belong to the removed draft. Restore under a fresh key and share any upload.
        const restored = { ...draft, client_key: newKey("note") };
        const key = stageCommentDraft(scope, { draft: restored });
        if (upload) keepDrawingPicture(scope, restored, upload);
        return key;
      });
      for (let i = 0; i < writes.length; i += 20) {
        await Promise.all(writes.slice(i, i + 20).map((key) => flushCommentDraft(key, scope)));
      }
    } },
  });
  await Promise.all(removals);
}

export function deleteComment(note: Note): void {
  const scope = draftScope();
  const pending = pendingCommentDrafts(note.path).find((item) => item.client_key === note.client_key);
  const draft = { ...note, ...pending };
  const upload = pictures.get(scope + note.client_key)?.upload;
  void removeCommentDraft(draft, note.annotation_id, note.status === "failed");
  toast("Discarded 1 comment", { action: { label: "Undo", run: () => {
    if (scope !== draftScope()) return;
    const restored: CommentDraft = {
      path: draft.path, client_key: restoredCommentKey(note.client_key), tool: draft.tool, anchor: draft.anchor,
      doc_blob: draft.doc_blob, ink: draft.ink, instruction: draft.instruction, attachment_id: draft.attachment_id,
    };
    const key = stageCommentDraft(scope, { draft: restored, baseInstruction: restored.instruction ?? "", restoreAfter: note.client_key });
    void flushCommentDraft(key, scope).then(() => {
      if (upload && scope === draftScope()) keepDrawingPicture(scope, restored, upload);
    });
  } } });
}

type CommentPosition = "header" | "note" | "dock" | "deck" | "cover" | "menu";

/** The same mode switch wherever the page's controls are placed. */
export function commentButton(position: CommentPosition, beforeToggle?: () => void, spaceDeck = false) {
  const styles = {
    header: "btn small",
    note: "btn small note-comment",
    dock: "",
    deck: "btn small deck-btn",
    cover: "duo-rail-btn",
    menu: "",
  }[position];
  const label = h("span", { class: "head-btn-label" }, "Comment");
  const badge = h("span", { class: "count hidden", "aria-hidden": "true" });
  const size = { header: 15, note: 16, dock: 20, deck: spaceDeck ? 15 : 16, cover: 16, menu: 15 }[position];
  const glyphFor = (stop: boolean) => {
    const name = stop ? "x" : "comment";
    return position === "deck" && !spaceDeck
      ? h("span", { class: "comment-glyph", "aria-hidden": "true" }, icon(name, size))
      : icon(name, size, "comment-glyph");
  };
  let glyph = glyphFor(false);
  const button = h("button", {
    class: ["comment-btn", styles],
    type: "button", dataset: { tap: "extended" },
    onclick: () => { beforeToggle?.(); toggleCommenting(); },
  }, glyph, label, badge) as HTMLButtonElement;
  let stopBefore = false;
  return {
    button,
    update(s: State): void {
      const openCount = openCommentCount(s);
      const active = isCommenting(s);
      const stopLabel = active && ["dock", "cover", "menu"].includes(position);
      const name = stopLabel ? "Stop commenting" : openCount ? `Comment, ${openCount} open` : "Comment";
      button.setAttribute("aria-label", name);
      button.setAttribute("aria-pressed", String(active));
      button.title = position === "header" && openCount ? `Comment (${openCount} open)` : name;
      if (stopBefore !== stopLabel) {
        const next = glyphFor(stopLabel);
        glyph.replaceWith(next);
        glyph = next;
        stopBefore = stopLabel;
      }
      const text = stopLabel ? position === "dock" ? "Stop" : "Stop commenting" : "Comment";
      if (label.textContent !== text) label.textContent = text;
      const count = openCount > 99 ? "99+" : openCount ? String(openCount) : "";
      if (badge.textContent !== count) badge.textContent = count;
      badge.classList.toggle("hidden", openCount === 0 || (active && position !== "header" && position !== "note" && position !== "deck"));
    },
  };
}
