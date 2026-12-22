/**
 * Phone New sheet (LAYOUT.md C14.4): one bottom sheet from every root screen to write a note
 * or ask any non-archived agent, sharing the command bar's sending path and the chat sheet's
 * mechanics (drag to close, visualViewport keyboard room & compact form, inert background,
 * focus trap, and --sheet-enter / --sheet-exit motion).
 */
import { crewPose, crewShape, groupOrder, reconcileSendToOrder, sendToOrder } from "../lib/agents.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import {
  applyNewSheetPutBack,
  newSheetUnsentLabel,
  resolveNewSheetSendFailure,
  type FailedNewSheetSend,
} from "../lib/newsheet.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { readKeyboardViewport } from "../lib/viewport.ts";
import { isOrdinaryMode, sendNewMessage, store } from "../state.ts";
import type { BotStatus } from "../types.ts";
import { crew } from "./crew.ts";
import {
  adoptLegacyNewSheet, clearRoomsCaptureSession, closeRoomsCapture, isRoomsCaptureOpen, onRoomsUnsentChange, openRoomsCapture, roomsUnsentCount,
} from "./rooms-capture.ts";
import { finishAfterSheetExit } from "./sheet-motion.ts";
import { dispatchAgentSend } from "./today.ts";

type SheetInstance = {
  scrim: HTMLElement;
  sheet: HTMLElement;
  textarea: HTMLTextAreaElement;
  selectedId: () => string;
  close: (opts?: { restoreFocus?: boolean; fromDrag?: boolean; immediate?: boolean }) => void;
  cancelClose: () => void;
  restore: (text: string, botId: string | null) => void;
  syncBots: () => void;
  syncUnsent: () => void;
};

let active: SheetInstance | null = null;
/** Unsent text and chosen agent survive closing until sent, cleared, or reload (C14.4). */
let draftText = "";
let draftBotId: string | null = null;
/**
 * Failed sends queued while the sheet held other text (C14.4).
 * Lives as long as a draft does: only "Put it back" or a reload empties it.
 */
let pendingFailed: FailedNewSheetSend[] = [];
const unsentListeners = new Set<(count: number) => void>();

/** Unsent work marking the plus: the current sheet's failed sends plus the Rooms trial's (SPEC §4). */
export function unsentNewSheetCount(): number {
  return pendingFailed.length + roomsUnsentCount();
}

let roomsUnsentWatch: (() => void) | null = null;

export function onNewSheetUnsentChange(fn: (count: number) => void): () => void {
  unsentListeners.add(fn);
  roomsUnsentWatch ??= onRoomsUnsentChange(() => {
    const count = unsentNewSheetCount();
    for (const listener of unsentListeners) listener(count);
  });
  return () => {
    unsentListeners.delete(fn);
  };
}

function notifyUnsentChange(): void {
  const count = unsentNewSheetCount();
  active?.syncUnsent();
  for (const fn of unsentListeners) fn(count);
}

/**
 * Forget every unsent draft and failed send of this session in both sheets (logout, revoked
 * device). Drafts live in memory only and never outlive the signed-in viewer.
 */
export function clearNewSheetSession(): void {
  active?.close({ restoreFocus: false, immediate: true });
  draftText = "";
  draftBotId = null;
  pendingFailed = [];
  clearRoomsCaptureSession();
  notifyUnsentChange();
}

function heldDraftText(): string {
  return active ? active.textarea.value : draftText;
}

function drainPendingFailed(): FailedNewSheetSend[] {
  if (!pendingFailed.length) return [];
  const items = pendingFailed.splice(0);
  notifyUnsentChange();
  return items;
}

function putBackUnsent(): void {
  const items = drainPendingFailed();
  if (!items.length) return;
  const next = applyNewSheetPutBack(
    heldDraftText(),
    active ? active.selectedId() : draftBotId,
    items,
  );
  draftText = next.text;
  if (next.botChanged) draftBotId = next.botId;
  if (active) {
    active.cancelClose();
    active.textarea.focus({ preventScroll: true });
    active.restore(next.text, next.botChanged ? next.botId : null);
    return;
  }
  openNewSheet();
}

export function isNewSheetOpen(): boolean {
  return active !== null || isRoomsCaptureOpen();
}

export function closeNewSheet(opts?: { restoreFocus?: boolean; immediate?: boolean }): void {
  active?.close(opts);
  closeRoomsCapture(opts);
}

function setAppBackgroundInert(inert: boolean): void {
  const app = document.querySelector<HTMLElement>('[data-peers-app="1"], #app.app');
  if (!app) return;
  for (const sel of [".page-pane", ".tree-pane", ".tabbar", ".bot-pane"]) {
    const el = app.querySelector<HTMLElement>(sel);
    if (!el) continue;
    if ("inert" in el) el.inert = inert;
    if (inert) el.setAttribute("aria-hidden", "true");
    else el.removeAttribute("aria-hidden");
  }
  if (!inert && isOrdinaryMode(store.get())) {
    store.set({ layoutTick: store.get().layoutTick + 1 });
  }
}

function sheetFocusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => {
    if (el.closest(".hidden")) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
}

function restoreCentreButtonFocus(opener: HTMLElement | null): void {
  const centre = document.querySelector<HTMLButtonElement>(".tabbar button.tab-new");
  const target = centre && !centre.closest("[inert]")
    ? centre
    : (opener?.isConnected && !opener.closest("[inert]") ? opener : null);
  target?.focus();
}

function measureCaretMetrics(ta: HTMLTextAreaElement): { top: number; bottom: number; padTop: number; padBottom: number; borderTop: number } {
  const cs = getComputedStyle(ta);
  const lineH = parseFloat(cs.lineHeight) || 24;
  const padTop = parseFloat(cs.paddingTop) || 0;
  const padBottom = parseFloat(cs.paddingBottom) || 0;
  const borderTop = parseFloat(cs.borderTopWidth) || 0;
  const pos = (ta.selectionDirection === "backward" ? ta.selectionStart : ta.selectionEnd) ?? ta.value.length;
  const before = ta.value.slice(0, pos);
  const mirror = document.createElement("div");
  mirror.style.position = "fixed";
  mirror.style.left = "-9999px";
  mirror.style.top = "0";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.wordBreak = cs.wordBreak;
  mirror.style.boxSizing = "border-box";
  mirror.style.border = "0";
  mirror.style.width = `${ta.clientWidth}px`;
  mirror.style.padding = cs.padding;
  mirror.style.font = cs.font;
  mirror.style.letterSpacing = cs.letterSpacing;
  mirror.style.lineHeight = cs.lineHeight;
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.append(document.createTextNode(before), marker);
  document.body.append(mirror);
  const top = Math.max(padTop, marker.offsetTop);
  const height = marker.offsetHeight || lineH;
  mirror.remove();
  return { top, bottom: top + height, padTop, padBottom, borderTop };
}

export type NewSheetOptions = {
  /** Restore the invoking control even on devices that do not focus buttons on touch. */
  opener?: HTMLElement;
  /** Rooms trial only: Note (default), Tasks or Ask. The current sheet ignores it. */
  mode?: "note" | "tasks" | "ask";
  /** Rooms trial only: a writable page for Tasks, from a contextual Add task. */
  path?: string;
  text?: string;
  botId?: string;
};

export function openNewSheet(opts: NewSheetOptions = {}): void {
  if (roomsEnabled("capture")) {
    // Rooms New sheet (SPEC §4): works on phone, Duo and desktop. Old drafts stay in the old sheet.
    active?.close({ restoreFocus: false, immediate: true });
    if (draftText.trim() || pendingFailed.length) {
      adoptLegacyNewSheet(draftText, pendingFailed);
      draftText = "";
      draftBotId = null;
      pendingFailed = [];
      notifyUnsentChange();
    }
    openRoomsCapture(opts);
    return;
  }
  if (opts.text !== undefined) draftText = opts.text;
  if (opts.botId !== undefined) draftBotId = opts.botId;

  const s0 = store.get();
  const initialOrder = sendToOrder(s0.bots);
  if (!initialOrder.length) return;

  if (active) {
    active.cancelClose();
    if (opts.text !== undefined || opts.botId !== undefined) {
      active.restore(draftText, draftBotId ?? initialOrder[0]!.id);
    }
    active.textarea.focus({ preventScroll: true });
    return;
  }

  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let order: BotStatus[] = initialOrder;
  let selectedId = draftBotId && order.some((b) => b.id === draftBotId)
    ? draftBotId
    : order[0]!.id;
  draftBotId = selectedId;

  let closing = false;
  let destroyed = false;
  let pendingRestoreFocus = true;
  let stopCloseMotion: (() => void) | undefined;

  const scrim = h("div", { class: "new-sheet-scrim", "aria-hidden": "true" }) as HTMLElement;
  const grab = h("div", { class: "grab" });
  const handle = h("div", { class: "new-sheet-handle", "aria-hidden": "true" }, grab) as HTMLElement;
  const closeBtn = h("button", {
    class: "icon-btn new-sheet-close",
    type: "button",
    "aria-label": "Close",
    title: "Close",
    onclick: () => closeSheet(),
  }, icon("x", 18)) as HTMLButtonElement;
  const head = h("div", { class: "new-sheet-head" },
    h("h2", { class: "new-sheet-title" }, "New"),
    closeBtn) as HTMLElement;

  const unsentText = h("span", { class: "new-unsent-text" }, "") as HTMLElement;
  const unsentBtn = h("button", {
    class: "new-unsent-btn",
    type: "button",
    onclick: () => putBackUnsent(),
  }, "Put it back") as HTMLButtonElement;
  const unsentRow = h("div", {
    class: "new-unsent",
    role: "status",
  },
    h("span", { class: "new-unsent-dot", "aria-hidden": "true" }),
    unsentText,
    unsentBtn) as HTMLElement;

  const textarea = h("textarea", {
    class: "new-sheet-input",
    rows: 4,
    placeholder: "Write a note or ask something",
    "aria-label": "Write a note or ask something",
  }) as HTMLTextAreaElement;
  textarea.value = draftText;

  const toLabel = h("div", { class: "new-to-label", "aria-hidden": "true" }, "Send to") as HTMLElement;
  const toGroup = h("div", {
    class: "new-to",
    role: "radiogroup",
    "aria-label": "Send to",
  }) as HTMLElement;

  const saveLabel = h("span", { class: "new-btn-label" }, "Save as note") as HTMLElement;
  const saveBtn = h("button", {
    class: "btn new-save-btn",
    type: "button",
    disabled: !textarea.value.trim(),
    onclick: () => submit("capture"),
  }, saveLabel) as HTMLButtonElement;
  const askLabel = h("span", { class: "new-btn-label" }, "") as HTMLElement;
  const askBtn = h("button", {
    class: "btn primary new-ask-btn",
    type: "button",
    disabled: !textarea.value.trim(),
    onclick: () => submit("ask"),
  }, askLabel) as HTMLButtonElement;
  const actions = h("div", { class: "new-actions" }, saveBtn, askBtn) as HTMLElement;

  const body = h("div", { class: "new-sheet-body" }, handle, head, textarea, toLabel, toGroup) as HTMLElement;
  const sheet = h("div", {
    class: "new-sheet",
    role: "dialog",
    "aria-modal": "true",
    "aria-label": "New",
    tabindex: -1,
  }, body, actions) as HTMLElement;

  const chosenBot = (): BotStatus | undefined =>
    order.find((b) => b.id === selectedId) ?? order[0];

  const syncButtonsState = (): void => {
    const empty = !textarea.value.trim();
    saveBtn.disabled = empty;
    askBtn.disabled = empty;
    const bot = chosenBot();
    askLabel.textContent = bot ? `Ask ${bot.name}` : "Ask";
    syncButtonLayout();
  };

  const syncButtonLayout = (compact = sheet.classList.contains("is-compact")): void => {
    if (!actions.isConnected) return;
    if (compact) {
      actions.classList.remove("is-stacked");
      if (actions.firstElementChild !== saveBtn) actions.prepend(saveBtn);
      return;
    }
    actions.classList.remove("is-stacked");
    const avail = actions.clientWidth;
    if (avail <= 0) return;
    const gap = parseFloat(getComputedStyle(actions).columnGap) || 8;
    const halfW = (avail - gap) / 2;
    const cs = getComputedStyle(askBtn);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const textNode = askLabel.firstChild;
    let textW = 0;
    if (textNode && textNode.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      range.selectNodeContents(textNode);
      textW = range.getBoundingClientRect().width;
    } else {
      textW = askLabel.scrollWidth;
    }
    const fits = textW + padX + 2 <= halfW;
    actions.classList.toggle("is-stacked", !fits);
    // Match DOM order to visual order so keyboard tab order stays top-to-bottom.
    if (!fits && actions.firstElementChild !== askBtn) {
      actions.prepend(askBtn);
    } else if (fits && actions.firstElementChild !== saveBtn) {
      actions.prepend(saveBtn);
    }
  };

  const currentViewport = () => {
    const { room, kb, kbOpen } = readKeyboardViewport();
    const maxH = Math.max(0, Math.floor(room - 24));
    return { kb, kbOpen, maxH };
  };

  const measureBodyContentH = (): number => {
    const bodyCs = getComputedStyle(body);
    const padTop = parseFloat(bodyCs.paddingTop) || 0;
    const padBottom = parseFloat(bodyCs.paddingBottom) || 0;
    const visible = [handle, head, ...(unsentRow.isConnected ? [unsentRow] : []), textarea, toLabel, toGroup].filter(
      (el) => getComputedStyle(el).display !== "none",
    );
    if (!visible.length) return padTop + padBottom;
    const firstR = visible[0]!.getBoundingClientRect();
    const lastR = visible[visible.length - 1]!.getBoundingClientRect();
    return Math.ceil((lastR.bottom - firstR.top) + padTop + padBottom);
  };

  const measureFullMinHeight = (): number => {
    const prevCompact = sheet.classList.contains("is-compact");
    const prevTaH = textarea.style.height;
    if (prevCompact) sheet.classList.remove("is-compact");
    syncButtonLayout(false);
    const taCs = getComputedStyle(textarea);
    const lineH = parseFloat(taCs.lineHeight) || 24;
    const taPadY = (parseFloat(taCs.paddingTop) || 0) + (parseFloat(taCs.paddingBottom) || 0);
    const taBorderY = (parseFloat(taCs.borderTopWidth) || 0) + (parseFloat(taCs.borderBottomWidth) || 0);
    const twoLineH = Math.ceil(lineH * 2 + taPadY + taBorderY);
    textarea.style.height = `${twoLineH}px`;
    const sheetCs = getComputedStyle(sheet);
    const sheetPadY = (parseFloat(sheetCs.paddingTop) || 0) + (parseFloat(sheetCs.paddingBottom) || 0);
    const fullH = Math.ceil(sheetPadY + measureBodyContentH() + actions.offsetHeight);
    textarea.style.height = prevTaH;
    if (prevCompact) sheet.classList.add("is-compact");
    return fullH;
  };

  const ensureCaretInView = (): void => {
    if (!textarea.isConnected || !body.isConnected) return;
    const m = measureCaretMetrics(textarea);
    const viewH = textarea.clientHeight;
    if (viewH > 0) {
      const wantBottom = m.bottom + m.padBottom <= m.top + viewH ? m.bottom + m.padBottom : m.bottom;
      const wantTop = m.bottom - (m.top - m.padTop) <= viewH ? Math.max(0, m.top - m.padTop) : m.top;
      if (wantBottom > textarea.scrollTop + viewH) {
        textarea.scrollTop = Math.max(0, Math.ceil(wantBottom - viewH));
      } else if (wantTop < textarea.scrollTop) {
        textarea.scrollTop = Math.max(0, Math.floor(wantTop));
      }
    }
    const taRect = textarea.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    if (bodyRect.height > 0) {
      const caretScreenTop = taRect.top + m.borderTop + m.top - textarea.scrollTop;
      const caretScreenBottom = taRect.top + m.borderTop + m.bottom - textarea.scrollTop;
      if (caretScreenBottom > bodyRect.bottom) {
        body.scrollTop += Math.ceil(caretScreenBottom - bodyRect.bottom);
      } else if (caretScreenTop < bodyRect.top) {
        body.scrollTop = Math.max(0, body.scrollTop - Math.ceil(bodyRect.top - caretScreenTop));
      }
    }
  };

  const syncTextareaHeight = (maxSheetH?: number, compactArg?: boolean): void => {
    if (!textarea.isConnected) return;
    const compact = compactArg ?? sheet.classList.contains("is-compact");
    const maxH = maxSheetH ?? currentViewport().maxH;
    const taCs = getComputedStyle(textarea);
    const lineH = parseFloat(taCs.lineHeight) || 24;
    const padY = (parseFloat(taCs.paddingTop) || 0) + (parseFloat(taCs.paddingBottom) || 0);
    const borderY = (parseFloat(taCs.borderTopWidth) || 0) + (parseFloat(taCs.borderBottomWidth) || 0);
    const twoLineH = Math.ceil(lineH * 2 + padY + borderY);
    const fourLineH = Math.ceil(lineH * 4 + padY + borderY);

    const sheetCs = getComputedStyle(sheet);
    const sheetPadY = (parseFloat(sheetCs.paddingTop) || 0) + (parseFloat(sheetCs.paddingBottom) || 0);
    const availBodyH = Math.max(0, Math.floor(maxH - sheetPadY - actions.offsetHeight));

    const bodyCs = getComputedStyle(body);
    const bodyPadY = (parseFloat(bodyCs.paddingTop) || 0) + (parseFloat(bodyCs.paddingBottom) || 0);
    const bodyGap = parseFloat(bodyCs.rowGap) || 0;
    const otherBodyEls = [handle, head, ...(unsentRow.isConnected ? [unsentRow] : []), toLabel, toGroup].filter(
      (el) => getComputedStyle(el).display !== "none",
    );
    let otherH = bodyPadY + bodyGap * otherBodyEls.length;
    for (const el of otherBodyEls) {
      const ecs = getComputedStyle(el);
      otherH += el.offsetHeight + (parseFloat(ecs.marginTop) || 0) + (parseFloat(ecs.marginBottom) || 0);
    }
    const roomForTextarea = Math.floor(availBodyH - otherH);

    textarea.style.minHeight = "0px";
    textarea.style.height = "0px";
    const contentH = Math.ceil(textarea.scrollHeight + borderY);
    textarea.style.minHeight = "";

    let targetH: number;
    if (!compact) {
      const avail = Math.max(twoLineH, roomForTextarea);
      const minH = Math.min(fourLineH, avail);
      targetH = Math.min(avail, Math.max(minH, contentH));
    } else if (roomForTextarea >= twoLineH) {
      targetH = Math.min(roomForTextarea, Math.max(twoLineH, contentH));
    } else {
      // Even compact does not fit without scrolling the body above the foot (C14.4).
      const minH = Math.min(twoLineH, Math.max(44, availBodyH));
      const maxTaH = Math.max(minH, availBodyH);
      targetH = Math.min(maxTaH, Math.max(minH, contentH));
    }
    textarea.style.height = `${Math.max(44, targetH)}px`;
  };

  const choiceNodes = new Map<
    string,
    { btn: HTMLButtonElement; crewEl: Node; nameEl: HTMLElement; sig: string }
  >();

  const botChoiceSig = (bot: BotStatus, groups: string[]): string =>
    `${bot.name}\x1f${bot.color}\x1f${crewShape(bot, groups)}\x1f${crewPose(bot)}\x1f${bot.paused ? 1 : 0}`;

  const renderAgentChoices = (): boolean => {
    const s = store.get();
    const groups = groupOrder(s.bots, s.layout?.agents ?? []);
    const liveIds = new Set(order.map((b) => b.id));
    let structureChanged = false;

    for (const [id, entry] of choiceNodes) {
      if (!liveIds.has(id)) {
        entry.btn.remove();
        choiceNodes.delete(id);
        structureChanged = true;
      }
    }

    for (const bot of order) {
      const selected = bot.id === selectedId;
      const sig = botChoiceSig(bot, groups);
      const existing = choiceNodes.get(bot.id);
      if (existing) {
        if (existing.sig !== sig) {
          const nextCrew = crew(bot, 56);
          existing.crewEl.parentNode?.replaceChild(nextCrew, existing.crewEl);
          existing.crewEl = nextCrew;
          existing.nameEl.textContent = bot.name;
          existing.sig = sig;
          structureChanged = true;
        }
        existing.btn.classList.toggle("selected", selected);
        existing.btn.setAttribute("aria-checked", selected ? "true" : "false");
        existing.btn.tabIndex = selected ? 0 : -1;
        continue;
      }
      const crewEl = crew(bot, 56);
      const nameEl = h("span", { class: "new-to-name" }, bot.name) as HTMLElement;
      const btn = h("button", {
        class: ["new-to-opt", selected && "selected"],
        type: "button",
        role: "radio",
        "aria-checked": selected ? "true" : "false",
        tabindex: selected ? 0 : -1,
        dataset: { bot: bot.id },
        onclick: () => {
          selectAgent(bot.id, false);
        },
        onkeydown: (e: KeyboardEvent) => {
          const idx = order.findIndex((b) => b.id === bot.id);
          if (idx < 0 || !order.length) return;
          let nextIdx = -1;
          if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % order.length;
          else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx - 1 + order.length) % order.length;
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = order.length - 1;
          if (nextIdx >= 0) {
            e.preventDefault();
            const target = order[nextIdx];
            if (target) selectAgent(target.id, true);
          }
        },
      }, crewEl, nameEl) as HTMLButtonElement;
      toGroup.append(btn);
      choiceNodes.set(bot.id, { btn, crewEl, nameEl, sig });
      structureChanged = true;
    }
    return structureChanged;
  };

  const selectAgent = (botId: string, focusRadio: boolean): void => {
    if (!order.some((b) => b.id === botId)) return;
    selectedId = botId;
    draftBotId = botId;
    for (const btn of toGroup.querySelectorAll<HTMLButtonElement>(".new-to-opt")) {
      const isSelected = btn.dataset.bot === botId;
      btn.classList.toggle("selected", isSelected);
      btn.setAttribute("aria-checked", isSelected ? "true" : "false");
      btn.tabIndex = isSelected ? 0 : -1;
      if (isSelected) {
        btn.scrollIntoView({ block: "nearest", inline: "nearest" });
        if (focusRadio) btn.focus();
      }
    }
    syncButtonsState();
    syncViewport();
  };

  const syncViewport = (): void => {
    if (destroyed || !sheet.isConnected) return;
    const { kb, kbOpen, maxH } = currentViewport();
    sheet.style.setProperty("--new-sheet-bottom", `${kb}px`);
    sheet.style.setProperty("--new-sheet-max-h", `${maxH}px`);
    sheet.classList.toggle("kb-open", kbOpen);
    const compact = measureFullMinHeight() > maxH;
    sheet.classList.toggle("is-compact", compact);
    syncButtonLayout(compact);
    syncTextareaHeight(maxH, compact);
    if (document.activeElement === textarea) {
      ensureCaretInView();
    }
  };

  const cancelClose = (): void => {
    stopCloseMotion?.();
    stopCloseMotion = undefined;
    closing = false;
    sheet.classList.remove("sheet-out");
    scrim.classList.remove("sheet-out");
  };

  const finishClose = (): void => {
    if (destroyed) return;
    destroyed = true;
    cancelClose();
    window.removeEventListener("pointermove", onDragMove);
    window.removeEventListener("pointerup", onDragUp);
    window.removeEventListener("pointercancel", onDragCancel);
    document.removeEventListener("keydown", onDocKey, true);
    window.visualViewport?.removeEventListener("resize", syncViewport);
    window.visualViewport?.removeEventListener("scroll", syncViewport);
    window.removeEventListener("resize", syncViewport);
    unsubStore();
    scrim.remove();
    sheet.remove();
    setAppBackgroundInert(false);
    if (active === instance) active = null;
    if (pendingRestoreFocus) restoreCentreButtonFocus(opener);
  };

  const closeSheet = (closeOpts: { restoreFocus?: boolean; fromDrag?: boolean; immediate?: boolean } = {}): void => {
    if (destroyed || (closing && !closeOpts.immediate)) return;
    pendingRestoreFocus = closeOpts.restoreFocus !== false;
    if (closeOpts.immediate) {
      finishClose();
      return;
    }
    // Commit the current style before reversing an enter motion or starting a close.
    void getComputedStyle(sheet).transform;
    void getComputedStyle(scrim).opacity;
    closing = true;
    sheet.classList.add("sheet-out");
    scrim.classList.add("sheet-out");
    if (closeOpts.fromDrag) {
      sheet.style.transform = "";
      scrim.style.opacity = "";
    }
    stopCloseMotion = finishAfterSheetExit(sheet, scrim, finishClose);
  };

  const submit = (kind: "ask" | "capture"): void => {
    const rawText = textarea.value;
    const text = rawText.trim();
    const target = chosenBot();
    if (!text || !target) return;
    draftText = "";
    draftBotId = null;
    closeSheet({ restoreFocus: kind === "capture", immediate: true });
    void dispatchAgentSend(target, kind, rawText, sendNewMessage, (_restored, _err, setAction) => {
      const decision = resolveNewSheetSendFailure(
        heldDraftText(),
        { text: rawText, botId: target.id },
        pendingFailed,
      );
      pendingFailed = decision.pendingFailed;
      notifyUnsentChange();
      const attachPutBack = (): void => {
        let used = false;
        setAction({
          label: "Put it back",
          run: () => {
            if (used) return;
            used = true;
            putBackUnsent();
          },
        });
      };
      if (decision.kind === "offer-put-back") {
        attachPutBack();
      } else {
        if (decision.offerPutBack) attachPutBack();
        openNewSheet({ text: decision.text, botId: decision.botId });
      }
    });
  };

  textarea.addEventListener("input", () => {
    draftText = textarea.value;
    syncButtonsState();
    syncTextareaHeight();
    ensureCaretInView();
  });
  textarea.addEventListener("keyup", () => ensureCaretInView());
  textarea.addEventListener("click", () => ensureCaretInView());
  textarea.addEventListener("focus", () => ensureCaretInView());

  textarea.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (textarea.value.trim()) submit("ask");
    }
    // Plain Enter always inserts a newline and never submits (C14.4).
  });

  scrim.addEventListener("click", () => closeSheet());

  // Drag down on grabber or title row past 25% of sheet height (or flick velocity > 0.5) closes (C14.4, matches bot.ts).
  const DRAG_SLOP = 6;
  let drag: {
    pointerId: number;
    startX: number;
    startY: number;
    baseY: number;
    dy: number;
    active: boolean;
    fromControl: boolean;
    reduced: boolean;
    samples: { y: number; t: number }[];
  } | null = null;

  const activateDrag = (): void => {
    if (!drag || drag.active) return;
    drag.active = true;
    if (closing) cancelClose();
    try { sheet.setPointerCapture(drag.pointerId); } catch { /* synthetic event */ }
    if (!drag.reduced) {
      sheet.classList.add("dragging");
      scrim.classList.add("dragging");
      sheet.style.transform = `translateY(${drag.dy}px)`;
      const hPx = sheet.offsetHeight || 1;
      scrim.style.opacity = String(Math.max(0, 1 - drag.dy / hPx));
    }
  };

  const onDragMove = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      const deltaY = e.clientY - drag.startY;
      const deltaX = Math.abs(e.clientX - drag.startX);
      if (deltaY > DRAG_SLOP && deltaY > deltaX) activateDrag();
      else return;
    }
    drag.samples.push({ y: e.clientY, t: e.timeStamp });
    while (drag.samples.length > 2 && e.timeStamp - drag.samples[0]!.t > 100) {
      drag.samples.shift();
    }
    drag.dy = Math.max(0, drag.baseY + (e.clientY - drag.startY));
    if (!drag.reduced) {
      sheet.style.transform = `translateY(${drag.dy}px)`;
      const hPx = sheet.offsetHeight || 1;
      scrim.style.opacity = String(Math.max(0, 1 - drag.dy / hPx));
    }
  };

  const endDrag = (e: PointerEvent, cancelled: boolean): void => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    window.removeEventListener("pointermove", onDragMove);
    window.removeEventListener("pointerup", onDragUp);
    window.removeEventListener("pointercancel", onDragCancel);
    const d = drag;
    drag = null;
    try {
      if (sheet.hasPointerCapture(d.pointerId)) sheet.releasePointerCapture(d.pointerId);
    } catch { /* not captured */ }
    if (!d.active) return;
    if (d.fromControl) {
      const swallow = (ev: MouseEvent): void => { ev.preventDefault(); ev.stopPropagation(); };
      sheet.addEventListener("click", swallow, true);
      queueMicrotask(() => sheet.removeEventListener("click", swallow, true));
    }
    const last = d.samples[d.samples.length - 1]!;
    const stale = e.timeStamp - last.t > 80;
    let velocity = 0;
    if (!cancelled && !stale) {
      if (e.clientY !== last.y && e.timeStamp > last.t) {
        d.samples.push({ y: e.clientY, t: e.timeStamp });
      }
      const cutoff = e.timeStamp - 100;
      let ref = d.samples[0]!;
      for (const sample of d.samples) {
        if (sample.t >= cutoff) { ref = sample; break; }
      }
      const cur = d.samples[d.samples.length - 1]!;
      const dt = cur.t - ref.t;
      if (dt > 0) velocity = (cur.y - ref.y) / dt;
    }
    const hPx = sheet.offsetHeight || 1;
    const shouldClose = !cancelled && (d.dy > hPx * 0.25 || velocity > 0.5);
    if (!d.reduced) {
      void sheet.offsetHeight;
      if (shouldClose && d.dy >= hPx - 1) {
        sheet.classList.remove("dragging");
        scrim.classList.remove("dragging");
        sheet.style.transform = "";
        scrim.style.opacity = "";
        pendingRestoreFocus = true;
        finishClose();
        return;
      }
      sheet.classList.remove("dragging");
      scrim.classList.remove("dragging");
      if (shouldClose) {
        closeSheet({ fromDrag: true });
      } else {
        sheet.style.transform = "";
        scrim.style.opacity = "";
      }
    } else if (shouldClose) {
      closeSheet({ fromDrag: true });
    }
  };

  const onDragUp = (e: PointerEvent): void => endDrag(e, false);
  const onDragCancel = (e: PointerEvent): void => endDrag(e, true);

  const onDragStart = (e: PointerEvent): void => {
    if (destroyed || e.button > 0 || drag) return;
    const fromControl = Boolean((e.target as Element | null)?.closest("button, a, input, textarea, select"));
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const curY = reduced ? 0 : Math.max(0, new DOMMatrix(getComputedStyle(sheet).transform).m42 || 0);
    drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      baseY: curY,
      dy: curY,
      active: false,
      fromControl,
      reduced,
      samples: [{ y: e.clientY, t: e.timeStamp }],
    };
    window.addEventListener("pointermove", onDragMove);
    window.addEventListener("pointerup", onDragUp);
    window.addEventListener("pointercancel", onDragCancel);
    if (!fromControl) {
      e.preventDefault();
      activateDrag();
    }
  };

  handle.addEventListener("pointerdown", onDragStart);
  head.addEventListener("pointerdown", onDragStart);

  const onDocKey = (e: KeyboardEvent): void => {
    if (destroyed || closing) return;
    if (document.querySelector(".menu:not(.hidden), .modal:not(.hidden), .palette:not(.hidden)")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeSheet();
      return;
    }
    if (e.key === "Tab") {
      const list = sheetFocusables(sheet);
      if (!list.length) {
        e.preventDefault();
        sheet.focus();
        return;
      }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const cur = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!cur || cur === first || !sheet.contains(cur)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!cur || cur === last || !sheet.contains(cur)) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const syncBots = (): void => {
    if (destroyed) return;
    const s = store.get();
    if (isOrdinaryMode(s) || s.duo.coverRail !== "none" || s.screen !== "root") {
      closeSheet({ restoreFocus: false, immediate: true });
      return;
    }
    const next = reconcileSendToOrder(order.map((b) => b.id), s.bots, selectedId);
    order = next.order;
    if (!order.length || !next.selectedId) {
      closeSheet({ restoreFocus: false, immediate: true });
      return;
    }
    const selectionChanged = selectedId !== next.selectedId;
    if (selectionChanged) {
      selectedId = next.selectedId;
      draftBotId = selectedId;
    }
    const prevAskText = askLabel.textContent;
    const structureChanged = renderAgentChoices();
    syncButtonsState();
    if (structureChanged || selectionChanged || askLabel.textContent !== prevAskText) {
      syncViewport();
    }
  };

  const syncUnsent = (recomputeViewport = true): void => {
    if (destroyed) return;
    const count = pendingFailed.length;
    if (count > 0) {
      unsentText.textContent = newSheetUnsentLabel(count);
      if (!unsentRow.isConnected) {
        body.insertBefore(unsentRow, textarea);
      }
    } else if (unsentRow.isConnected) {
      unsentRow.remove();
    }
    if (recomputeViewport && sheet.isConnected) {
      syncViewport();
    }
  };

  const instance: SheetInstance = {
    scrim,
    sheet,
    textarea,
    selectedId: () => selectedId,
    close: closeSheet,
    cancelClose,
    restore: (text: string, botId: string | null) => {
      draftText = text;
      textarea.value = text;
      if (botId !== null && order.some((b) => b.id === botId)) {
        selectedId = botId;
        draftBotId = botId;
        selectAgent(botId, false);
      } else {
        syncButtonsState();
      }
      syncViewport();
      textarea.setSelectionRange(text.length, text.length);
      ensureCaretInView();
    },
    syncBots,
    syncUnsent: () => syncUnsent(true),
  };
  active = instance;

  const unsubStore = store.on(["bots", "duo", "screen"], syncBots);
  document.addEventListener("keydown", onDocKey, true);
  window.visualViewport?.addEventListener("resize", syncViewport);
  window.visualViewport?.addEventListener("scroll", syncViewport);
  window.addEventListener("resize", syncViewport);

  syncUnsent(false);
  renderAgentChoices();
  syncButtonsState();
  setAppBackgroundInert(true);
  document.body.append(scrim, sheet);
  syncViewport();
  requestAnimationFrame(() => {
    if (!destroyed) syncViewport();
  });
  textarea.focus({ preventScroll: true });
  if (textarea.value) {
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }
  ensureCaretInView();
}
