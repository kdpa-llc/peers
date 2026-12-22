/**
 * Right pane: the bot that owns what you are looking at, and your conversations with it
 * (PRODUCT.md §4.3, ADR 0003). A bot can have many conversations; the bar under its name
 * switches between them or starts a new one. Writing @Name sends the message to that bot
 * too. Settings (instructions, model, memory, triggers) live on their own page.
 */
import { COMMENT_STATES, commentActionTarget, commentPlaceLabel, ownsComment } from "../lib/comment-places.ts";
import { isCommenting } from "../lib/comments.ts";
import { parseMarkdown } from "../../src/vault/markdown.ts";
import { h, replace, watchKeyboard } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { renderBlocks } from "../lib/md-dom.ts";
import { api, q } from "../lib/api.ts";
import { agentDestination, agentGroup, cleanOneLine, crewShape, HEADER_GIVE_RIGHT_STEPS, levelFor, selectGiveStepFrom, stripPageExt } from "../lib/agents.ts";
import { chatComposerEnterAction, isLocalChatThread, phoneBotAlert, SETTLING_MAX_MS, shouldShowComposerChips, workLabel, workPhase, type WorkPhase } from "../lib/chat.ts";
import { CHOICE_REST_MS, didChoiceButtonsMove, RedrawHold, type ChoiceButtonBox } from "../lib/redraw-hold.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { answerAsk, deliveryState } from "../state.ts";
import { evidence, outcomeNotice } from "./rooms-decision.ts";
import {
  canEditSharedBotSettings,
  composerAudienceNote,
  extractMentionedBots,
  modelScopePresentation,
  ModelSaveQueue,
  resolveProviderAvailability,
  roomsWorkLabel,
  recordedStop,
  sanitizeLiveStep,
  type ProviderStatus,
} from "../lib/rooms-team.ts";
import { attachThreadScroll, type ThreadScroll } from "../lib/thread-scroll.ts";
import { ago, clock, stamp } from "../lib/time.ts";
import { chatSheetHeight, readKeyboardViewport } from "../lib/viewport.ts";
import {
  agentGroups, botById, chatDrafts, closeCompanion, COLOR_VAR, fail, go, goBack, isCompanionOpen, isMobile, isOrdinaryMode, isPhoneTabMode, loadConversation, loadState, loadThreads, loadToday, localChatThreads, newConversation, openThread, persist, rawUrl,
  resolveRelative, resolveWiki, selectBot, sendMessage, setThreadModel, showChat, store, toast, toggleCompanion, toggleCompanionPin,
} from "../state.ts";
import type { BotDetail, BotStatus, ChatAttachment, Conversation, LiveWork, Message, ModelChoice, Note, ThreadView, Trigger } from "../types.ts";
import { appHeaderSlot, editSpaceComment, showSpaceCommentPlace } from "./apppage.ts";
import { agentStateMark, canMarkCurrentPage, formatEffort, markToolsFor, openMenu, placeOverlayInDuo, skeletonLines, stateText, withButtonLoading } from "./common.ts";
import { crew } from "./crew.ts";
import { focusCompanionDock } from "./dock.ts";
import { canSendScopedChoiceClick, deferHomeRedraw, measureHomeChoiceButtons, renderBookHomeRight } from "./home.ts";
import { archiveFolder, openChatMenu, removeAgent, restoreFolder, revealInFiles, stopBot } from "./menus.ts";
import {
  onStopStateChange,
  renderFailedRunCard,
  renderProviderAvailability,
  renderStoppedRunCard,
  stopConversationThread,
  stopTracker,
} from "./rooms-team.ts";
import { commentButton, commentTray, deleteComment, redoComment, sendCommentAgain } from "./comments.ts";
import { openCommentCount, pageComments } from "./comment-places.ts";
import { onCommentDraftsChanged } from "./comment-drafts.ts";
import { editNoteComment, showNoteCommentPlace } from "./notes.ts";
import { openPalette } from "./palette.ts";
import { openRunTrail, renderRunTrail } from "./runs.ts";
import { finishAfterSheetExit } from "./sheet-motion.ts";
import { askAnswerButtons, onAskFlightExpire, roomChoiceContent } from "./today.ts";
import { trailView } from "./trail.ts";
import { toggleTreePane } from "./tree.ts";
import { clearWorkDisclosure, consumeWorkDisclosureOpen, createWorkTurn, formatLiveElapsed, type WorkTurnController } from "./work-turn.ts";

let detailCache: { id: string; data: BotDetail } | undefined;
let closeSheetFn: (() => void) | undefined;
let nextSheetOpener: (() => HTMLElement | null) | undefined;
let focusCommentRow: ((note: Note) => void) | undefined;
let liveClockTimer: number | undefined;
let reconcileScheduled = false;

function syncLiveClock(): void {
  const root = chatRefs?.thread;
  if (!root || !root.isConnected) {
    if (liveClockTimer !== undefined) {
      clearInterval(liveClockTimer);
      liveClockTimer = undefined;
    }
    return;
  }
  chatRefs?.turn?.tick();
  const nodes = root.querySelectorAll<HTMLElement>("[data-live-started-at]");
  if (nodes.length === 0) {
    if (liveClockTimer !== undefined) {
      clearInterval(liveClockTimer);
      liveClockTimer = undefined;
    }
    return;
  }
  for (const el of nodes) {
    const started = el.dataset.liveStartedAt;
    if (started && el.closest(".work-turn")?.classList.contains("sending")) {
      if (el.textContent !== "") el.textContent = "";
      continue;
    }
    if (started) {
      const next = formatLiveElapsed(started);
      if (el.textContent !== next) el.textContent = next;
    }
  }
}

function ensureLiveClock(): void {
  if (liveClockTimer !== undefined) return;
  liveClockTimer = window.setInterval(syncLiveClock, 1000);
}

function scheduleUpdateChat(): void {
  if (reconcileScheduled) return;
  reconcileScheduled = true;
  queueMicrotask(() => {
    reconcileScheduled = false;
    updateChat();
  });
}

function disposeChatRefs(): void {
  if (!chatRefs) return;
  if (chatRefs.settlingTimer !== undefined) {
    clearTimeout(chatRefs.settlingTimer);
    chatRefs.settlingTimer = undefined;
  }
  chatRefs.turn?.destroy();
  chatRefs.turn = null;
  chatRefs.scroll.destroy();
  chatRefs.itemsCache.clear();
  chatRefs = undefined;
}

export function openPageCommentsAt(note: Note, opener: () => HTMLElement | null): void {
  const s = store.get();
  if (s.route.view !== "page" || s.route.path !== note.path) return;
  if (isMobile()) {
    if (s.screen !== "chat" || s.paneTab !== "comments") openPhonePageChat(opener, "comments");
  } else {
    const owner = botById(s.page?.owner);
    if (owner) selectBot(owner.id);
    store.set({ paneTab: "comments", trail: null, trailData: null, showThreads: false });
    if (!isCompanionOpen(s)) showChat();
  }
  focusCommentRow?.(note);
}

export function goToPageComments(note: Note): void {
  const opener = document.activeElement;
  const stop = store.on(["route", "page", "pageError"], (s) => {
    if (s.route.view !== "page" || s.route.path !== note.path || s.pageError || s.deletedPage) {
      stop();
    } else if (s.page?.path === note.path) {
      stop();
      queueMicrotask(() => openPageCommentsAt(note, () => opener instanceof HTMLElement && opener.isConnected ? opener : null));
    }
  });
  go({ view: "page", path: note.path });
}

/** Remember the control that opened the phone sheet, even on a touch tap without focus. */
export function openPhonePageChat(opener: () => HTMLElement | null, tab: "chat" | "comments"): void {
  const owner = botById(store.get().page?.owner);
  if (owner) selectBot(owner.id);
  nextSheetOpener = opener;
  store.set({ paneTab: tab, trail: null, trailData: null, showThreads: false });
  showChat();
}

/** Single predicate choosing the phone's form of the chat (LAYOUT.md C15.3). */
function isPhoneChat(s = store.get()): boolean {
  return isPhoneTabMode(s);
}

const finePointerMedia = typeof matchMedia === "function" ? matchMedia("(any-pointer: fine)") : null;
function hasFinePointer(): boolean {
  return finePointerMedia ? finePointerMedia.matches : true;
}
finePointerMedia?.addEventListener?.("change", () => {
  chatRefs?.syncSendButton?.();
});

/** C8.9 redraw hold & choice-button rest state for the chat thread (LAYOUT.md C8.9, C15.3). */
const threadRedrawHold = new RedrawHold({
  isActive: () => Boolean(chatRefs?.thread.isConnected),
  hasScrollEnd: typeof window !== "undefined" && "onscrollend" in window,
});
let threadTouchActive = false;
let threadTouchScrolled = false;
let threadPointerListenersAttached = false;
let threadChoiceRestUntil = 0;
let threadChoiceRestTimer: number | undefined;
let lastRenderedThreadId: string | null = null;

function threadEventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function isInActiveThread(target: EventTarget | null): boolean {
  const thread = chatRefs?.thread;
  if (!thread || !thread.isConnected) return false;
  const el = threadEventElement(target);
  return Boolean(el && (el === thread || thread.contains(el)));
}

function isInChatPressArea(target: EventTarget | null): boolean {
  const s = store.get();
  if (s.screen === "chat" && isPhoneChat(s)) {
    return Boolean(threadEventElement(target)?.closest(".bot-pane"));
  }
  return isInActiveThread(target);
}

function syncThreadChoiceRestClass(thread = chatRefs?.thread): void {
  if (!thread || !thread.isConnected) return;
  thread.classList.toggle("choices-resting", Date.now() < threadChoiceRestUntil);
}

function clearThreadChoiceRest(thread = chatRefs?.thread): void {
  threadChoiceRestUntil = 0;
  if (typeof window !== "undefined") clearTimeout(threadChoiceRestTimer);
  threadChoiceRestTimer = undefined;
  thread?.classList.remove("choices-resting");
}

function updateThreadChoiceRest(before: readonly ChoiceButtonBox[] | null, thread: HTMLElement): void {
  if (before === null) {
    clearThreadChoiceRest(thread);
    return;
  }
  const after = measureHomeChoiceButtons(thread);
  if (didChoiceButtonsMove(before, after)) {
    threadChoiceRestUntil = Math.max(threadChoiceRestUntil, Date.now() + CHOICE_REST_MS);
    syncThreadChoiceRestClass(thread);
    if (typeof window !== "undefined") {
      clearTimeout(threadChoiceRestTimer);
      threadChoiceRestTimer = window.setTimeout(() => {
        threadChoiceRestTimer = undefined;
        syncThreadChoiceRestClass();
      }, Math.max(0, threadChoiceRestUntil - Date.now()));
    }
  } else {
    syncThreadChoiceRestClass(thread);
  }
}

function ensureThreadPointerListeners(): void {
  if (threadPointerListenersAttached || typeof window === "undefined") return;
  threadPointerListenersAttached = true;
  // Hold touch presses in the chat area, mouse presses in phone chat, and primary mouse presses on
  // ask choice buttons (C8.9 rule 1), while desktop text selection and scrollbar drags keep streaming.
  const shouldMouseHold = (e: PointerEvent): boolean => {
    if (e.pointerType !== "mouse" || e.button !== 0) return false;
    const s = store.get();
    if (s.screen === "chat" && isPhoneChat(s)) return isInChatPressArea(e.target);
    return Boolean(threadEventElement(e.target)?.closest('[data-ask-choice="1"]'));
  };
  window.addEventListener("pointerdown", (e: PointerEvent) => {
    if (!e.isPrimary) return;
    if (e.pointerType === "mouse") {
      if (shouldMouseHold(e)) threadRedrawHold.hold();
      return;
    }
    if (isInChatPressArea(e.target)) {
      threadRedrawHold.hold();
    }
  }, true);
  window.addEventListener("pointerup", (e: PointerEvent) => {
    if (!e.isPrimary) return;
    if (e.pointerType === "mouse") {
      if (threadRedrawHold.isHeld()) threadRedrawHold.releaseSoon();
      return;
    }
    const wasScrolled = threadTouchScrolled;
    threadTouchActive = false;
    threadTouchScrolled = false;
    if (wasScrolled) threadRedrawHold.releaseAfterScroll();
    else threadRedrawHold.releaseSoon();
  }, true);
  window.addEventListener("touchstart", (e: TouchEvent) => {
    if (!isInChatPressArea(e.target)) return;
    const fresh = !threadTouchActive;
    threadTouchActive = true;
    if (fresh) {
      threadTouchScrolled = false;
      if (!threadRedrawHold.isHeld() || threadRedrawHold.isScrollSettling()) {
        threadRedrawHold.hold();
      }
    }
  }, { capture: true, passive: true });
  window.addEventListener("touchend", (e: TouchEvent) => {
    if (!threadTouchActive || e.touches.length > 0) return;
    threadTouchActive = false;
    if (threadTouchScrolled) {
      threadTouchScrolled = false;
      threadRedrawHold.releaseAfterScroll();
    }
  }, { capture: true, passive: true });
  window.addEventListener("touchcancel", (e: TouchEvent) => {
    if (!threadTouchActive || e.touches.length > 0) return;
    threadTouchActive = false;
    threadTouchScrolled = false;
    threadRedrawHold.releaseNow();
  }, { capture: true, passive: true });
  window.addEventListener("pointercancel", () => {
    if (threadTouchActive) {
      threadTouchScrolled = true;
      threadRedrawHold.holdScroll();
      return;
    }
    threadRedrawHold.releaseNow();
  }, true);
  window.addEventListener("scroll", (e: Event) => {
    if (e.target !== chatRefs?.thread) return;
    if (threadTouchActive) {
      threadTouchScrolled = true;
      threadRedrawHold.holdScroll();
      threadRedrawHold.onScroll();
    } else if (threadRedrawHold.isScrollSettling()) {
      threadRedrawHold.onScroll();
    }
  }, { capture: true, passive: true });
  window.addEventListener("scrollend", (e: Event) => {
    if (e.target !== chatRefs?.thread) return;
    threadRedrawHold.onScrollEnd();
  }, { capture: true, passive: true });
  window.addEventListener("contextmenu", () => {
    threadTouchActive = false;
    threadTouchScrolled = false;
    threadRedrawHold.releaseNow();
  }, true);
  window.addEventListener("dragend", () => {
    threadRedrawHold.releaseSoon();
  }, true);
  window.addEventListener("click", () => {
    threadRedrawHold.releaseAfterClick();
  }, true);
  window.addEventListener("blur", (e: Event) => {
    if (e.target === window) {
      threadTouchActive = false;
      threadTouchScrolled = false;
      threadRedrawHold.releaseNow();
    }
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        threadTouchActive = false;
        threadTouchScrolled = false;
        threadRedrawHold.releaseNow();
      }
    });
  }
  onAskFlightExpire(() => {
    if (chatRefs?.thread.isConnected) updateChat();
  });
}

export function dismissBotChat(): void {
  const s = store.get();
  if (s.screen !== "chat") return;
  if (isMobile() && s.chatFrom === "page" && closeSheetFn) {
    closeSheetFn();
  } else {
    store.set({
      screen: s.chatFrom,
      ...(isPhoneChat(s) && s.paneTab !== "chat" ? { paneTab: "chat" } : {}),
    });
  }
}

export function startNewBotConversation(): void {
  newConversation();
  focusComposer();
}

export function mountBot(pane: HTMLElement): void {
  ensureThreadPointerListeners();
  try {
    document.documentElement.classList.toggle("slow-motion", localStorage.getItem("peers.slowMotion") === "1");
  } catch { /* private mode */ }

  const isSheetOpen = (): boolean => {
    const s = store.get();
    return isMobile() && s.screen === "chat" && s.chatFrom === "page";
  };

  let closing = false;
  let stopCloseMotion: (() => void) | undefined;
  let closingPageChatOpenRevision: number | undefined;
  let restoreFocusOnClose = false;
  let wasSheetOpen = false;
  let sheetOpener: (() => HTMLElement | null) | null = null;
  let stopWaitingForDock: (() => void) | undefined;

  const inertBackground = new Set<HTMLElement>();
  const setSheetBackgroundInert = (inert: boolean): void => {
    const app = pane.closest<HTMLElement>('[data-peers-app="1"], #app.app') ?? document.querySelector<HTMLElement>('[data-peers-app="1"]');
    const selectors = store.get().duo.coverRail !== "none" ? ".page-pane, .tree-pane" : ".page-pane, .tree-pane, .tabbar";
    const targets = new Set(inert ? app?.querySelectorAll<HTMLElement>(selectors) : undefined);
    for (const el of inertBackground) {
      if (targets.has(el)) continue;
      el.inert = false;
      el.removeAttribute("aria-hidden");
      inertBackground.delete(el);
    }
    for (const el of targets) {
      el.inert = true;
      el.setAttribute("aria-hidden", "true");
      inertBackground.add(el);
    }
  };

  const sheetFocusables = (): HTMLElement[] =>
    [...pane.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )].filter((el) => {
      if (el.closest(".hidden")) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });

  const scrim = h("div", { class: "chat-scrim", "aria-hidden": "true" });
  pane.before(scrim);

  let afterSheetClose: (() => void) | undefined;
  const cancelClose = (): void => {
    afterSheetClose = undefined;
    stopCloseMotion?.();
    stopCloseMotion = undefined;
    closingPageChatOpenRevision = undefined;
    closing = false;
    pane.classList.remove("sheet-out");
    scrim.classList.remove("sheet-out");
  };

  const closeIsCurrent = (s = store.get()): boolean =>
    closingPageChatOpenRevision === s.pageChatOpenRevision;

  const finishClose = (): void => {
    if (!isSheetOpen()) {
      cancelClose();
      return;
    }
    stopCloseMotion = undefined;
    closingPageChatOpenRevision = undefined;
    closing = false;
    restoreFocusOnClose = true;
    const s = store.get();
    store.set({
      screen: s.chatFrom,
      ...(s.trail
        ? { trail: null, trailData: null, paneTab: "chat" }
        : (s.paneTab !== "chat" ? { paneTab: "chat" } : {})),
    });
    const after = afterSheetClose;
    afterSheetClose = undefined;
    if (after) requestAnimationFrame(after);
  };

  const closeSheet = (fromDrag = false): void => {
    if (closing || !isSheetOpen()) return;
    closeModelMenu?.(false);
    void getComputedStyle(pane).transform;
    void getComputedStyle(scrim).opacity;
    closingPageChatOpenRevision = store.get().pageChatOpenRevision;
    closing = true;
    pane.classList.add("sheet-out");
    scrim.classList.add("sheet-out");
    if (fromDrag) {
      pane.style.transform = "";
      scrim.style.opacity = "";
    }
    stopCloseMotion = finishAfterSheetExit(pane, scrim, () => {
      if (closeIsCurrent()) finishClose();
    });
  };
  closeSheetFn = () => closeSheet();

  const closeOrBack = (): void => {
    if (isSheetOpen()) closeSheet();
    else goBack();
  };

  scrim.addEventListener("click", () => {
    if (isSheetOpen()) closeSheet();
  });

  const duoDeckScroll = h("div", { class: "duo-deck-scroll" });
  const duoDeckBar = h("div", { class: "duo-deck-bar hidden", "aria-label": "Deck controls" }, duoDeckScroll);
  const grab = h("div", { class: "grab" });
  const sheetHandle = h("div", { class: "sheet-handle", "aria-hidden": "true" }, grab);
  const paneBack = h("button", { class: "icon-btn pane-bar-back", "aria-label": "Back", onclick: () => closeOrBack() }, icon("chevronLeft", 20));
  const paneTabs = h("div", { class: "pane-tabs", role: "tablist", "aria-label": "Work pane" });
  const paneClose = h("button", { class: "icon-btn pane-bar-close", type: "button", title: "Close chat", "aria-label": "Close chat", onclick: () => closeSheet() }, icon("x", 18));
  const paneOrdinaryActions = h("div", { class: "pane-bar-actions hidden" });
  const paneBar = h("div", { class: "pane-bar hidden" }, paneBack, paneTabs, paneOrdinaryActions);
  const head = h("div", { class: "bot-head" });
  const body = h("div", { class: "bot-body" });
  let alertEl: HTMLElement | undefined;
  let lastConvHasAsk = false;
  pane.append(duoDeckBar, sheetHandle, paneBar, head, body);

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
    try { pane.setPointerCapture(drag.pointerId); } catch { /* synthetic event */ }
    if (!drag.reduced) {
      pane.classList.add("dragging");
      scrim.classList.add("dragging");
      pane.style.transform = `translateY(${drag.dy}px)`;
      const h = pane.offsetHeight || 1;
      scrim.style.opacity = String(Math.max(0, 1 - drag.dy / h));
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
      pane.style.transform = `translateY(${drag.dy}px)`;
      const h = pane.offsetHeight || 1;
      scrim.style.opacity = String(Math.max(0, 1 - drag.dy / h));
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
      if (pane.hasPointerCapture(d.pointerId)) pane.releasePointerCapture(d.pointerId);
    } catch { /* not captured */ }
    if (!d.active) return;
    if (d.fromControl) {
      const swallow = (ev: MouseEvent): void => { ev.preventDefault(); ev.stopPropagation(); };
      pane.addEventListener("click", swallow, true);
      queueMicrotask(() => pane.removeEventListener("click", swallow, true));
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
    const h = pane.offsetHeight || 1;
    const shouldClose = !cancelled && (d.dy > h * 0.25 || velocity > 0.5);
    if (!d.reduced) {
      // Commit the dragged position with transitions disabled before re-enabling transitions.
      void pane.offsetHeight;
      if (shouldClose && d.dy >= h - 1) {
        pane.classList.remove("dragging");
        scrim.classList.remove("dragging");
        pane.style.transform = "";
        scrim.style.opacity = "";
        finishClose();
        return;
      }
      pane.classList.remove("dragging");
      scrim.classList.remove("dragging");
      if (shouldClose) {
        closeSheet(true);
      } else {
        pane.style.transform = "";
        scrim.style.opacity = "";
      }
    } else if (shouldClose) {
      closeSheet(true);
    }
  };

  const onDragUp = (e: PointerEvent): void => endDrag(e, false);
  const onDragCancel = (e: PointerEvent): void => endDrag(e, true);

  const onDragStart = (e: PointerEvent): void => {
    if (!isSheetOpen() || store.get().duo.mode === "closed-landscape" || e.button > 0 || drag) return;
    const fromControl = Boolean((e.target as Element | null)?.closest("button, a, input, textarea, select"));
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const curY = reduced ? 0 : Math.max(0, new DOMMatrix(getComputedStyle(pane).transform).m42 || 0);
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

  sheetHandle.addEventListener("pointerdown", onDragStart);
  paneBar.addEventListener("pointerdown", onDragStart);
  head.addEventListener("pointerdown", onDragStart);
  body.addEventListener("pointerdown", (e) => {
    if ((e.target as Element | null)?.closest(".trail-head, .comments-head")) onDragStart(e);
  });

  document.addEventListener("keydown", (e) => {
    if (!isSheetOpen() || closing) return;
    if (document.querySelector(".menu:not(.hidden), .modal:not(.hidden), .palette:not(.hidden), .model-pop:not(.hidden), .popover:not(.hidden)")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeSheet();
      return;
    }
    if (e.key === "Tab") {
      const list = sheetFocusables();
      if (!list.length) {
        e.preventDefault();
        pane.focus();
        return;
      }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !pane.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !pane.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  const syncVisualViewport = (): void => {
    const s = store.get();
    const sheetOpen = isSheetOpen();
    const phoneScreenOpen = isPhoneChat(s) && s.screen === "chat" && !sheetOpen;
    if (!sheetOpen && !phoneScreenOpen) {
      pane.style.removeProperty("--sheet-bottom");
      pane.style.removeProperty("--sheet-h");
      pane.classList.remove("kb-open", "kb-tight");
      return;
    }
    if (isPhoneChat(s) && threadRedrawHold.defer(syncVisualViewport, "viewport", () => pane.isConnected)) return;
    const { room, kb, kbOpen } = readKeyboardViewport();
    const wasKbOpen = pane.classList.contains("kb-open");
    if (kbOpen) {
      const isSideSheet = s.duo.mode === "closed-landscape";
      const sheetH = sheetOpen
        ? chatSheetHeight(room, true, isSideSheet || (roomsEnabled("team") && s.duo.mode === "none"))
        : Math.max(0, Math.floor(room));
      pane.classList.add("kb-open");
      pane.classList.toggle("kb-tight", room < 220);
      pane.style.setProperty("--sheet-bottom", `${kb}px`);
      pane.style.setProperty("--sheet-h", `${sheetH}px`);
      if (chatRefs?.phoneForm) chatRefs.syncHeight?.();
      if (chatRefs?.thread.isConnected && (!wasKbOpen || chatRefs.scroll.mode === "follow")) {
        chatRefs.scroll.pin();
      }
    } else {
      pane.classList.remove("kb-open", "kb-tight");
      pane.style.removeProperty("--sheet-bottom");
      pane.style.removeProperty("--sheet-h");
      if (chatRefs?.phoneForm) chatRefs.syncHeight?.();
    }
  };

  window.visualViewport?.addEventListener("resize", syncVisualViewport);
  window.visualViewport?.addEventListener("scroll", syncVisualViewport);
  window.addEventListener("resize", syncVisualViewport);

  const syncSheet = (layoutChange = false): void => {
    const s = store.get();
    const open = isSheetOpen();
    const bot = botById(s.botId);
    if (open) {
      stopWaitingForDock?.();
      stopWaitingForDock = undefined;
      // An open can also arrive after finishClose changes the store but before this sync.
      const reopened = restoreFocusOnClose || (closing && !closeIsCurrent(s));
      restoreFocusOnClose = false;
      if (nextSheetOpener) {
        sheetOpener = nextSheetOpener;
        nextSheetOpener = undefined;
      } else if (!wasSheetOpen) {
        const active = document.activeElement;
        sheetOpener = active instanceof HTMLElement
          && active !== document.body
          && active !== document.documentElement
          && !pane.contains(active) ? () => active : null;
      }
      pane.setAttribute("role", "dialog");
      pane.setAttribute("aria-modal", "true");
      pane.setAttribute("aria-label", `Chat with ${bot?.name ?? "agent"}`);
      pane.tabIndex = -1;
      setSheetBackgroundInert(true);
      if (!wasSheetOpen || reopened) {
        cancelClose();
        pane.style.transform = "";
        scrim.style.opacity = "";
        pane.classList.remove("dragging");
        scrim.classList.remove("dragging");
        syncVisualViewport();
        queueMicrotask(() => {
          if (!isSheetOpen() || closing) return;
          if (layoutChange && roomsEnabled("shell")) {
            // The field might already have blurred before resize. Give the shell a
            // chance to restore a live caret. Otherwise focus the dialog without
            // opening a keyboard the reader just dismissed.
            queueMicrotask(() => {
              if (isSheetOpen() && !closing && !pane.contains(document.activeElement)) pane.focus({ preventScroll: true });
            });
          } else if (chatRefs?.input.isConnected) {
            chatRefs.input.focus({ preventScroll: true });
          } else if (!pane.contains(document.activeElement)) {
            (sheetFocusables()[0] ?? pane).focus({ preventScroll: true });
          }
        });
      }
    } else {
      pane.removeAttribute("role");
      pane.removeAttribute("aria-modal");
      pane.removeAttribute("tabindex");
      pane.setAttribute("aria-label", "Bot");
      setSheetBackgroundInert(false);
      const shouldRestore = restoreFocusOnClose || wasSheetOpen;
      const opener = sheetOpener;
      restoreFocusOnClose = false;
      if (wasSheetOpen || closing) {
        sheetOpener = null;
        // Defer class cleanup so app.ts renderLayout() hides the pane on data-screen change first.
        queueMicrotask(() => {
          if (isSheetOpen()) return;
          cancelClose();
          pane.style.transform = "";
          scrim.style.opacity = "";
          pane.classList.remove("dragging");
          scrim.classList.remove("dragging");
          syncVisualViewport();
          if (shouldRestore) {
            const previous = opener?.();
            const target = (previous?.isConnected ? previous : null)
              ?? (isMobile() ? document.querySelector<HTMLElement>(".dock:not(.hidden) .field, .duo-rail-ask") : null);
            if (target?.isConnected && target.closest(".dock") && readKeyboardViewport().kbOpen) {
              const route = store.get().route;
              stopWaitingForDock = watchKeyboard(() => {
                if (readKeyboardViewport().kbOpen) return;
                stopWaitingForDock?.();
                stopWaitingForDock = undefined;
                queueMicrotask(() => {
                  if (!isSheetOpen() && store.get().route === route) target.focus({ preventScroll: true });
                });
              });
            } else if (target?.isConnected) {
              target.focus({ preventScroll: true });
            }
          }
        });
      } else {
        syncVisualViewport();
      }
    }
    wasSheetOpen = open;
  };

  const isSpaceOpen = (): boolean => {
    const s = store.get();
    return levelFor(s.route, s.page, s.bots)?.level === "space";
  };

  const isBookHomeRight = (): boolean => {
    const s = store.get();
    return s.duo.mode === "folded-book" && s.route.view === "today" && !s.homeChat;
  };

  let focusedCommentsPath: string | undefined;
  let filterPath: string | undefined;
  let commentFilter: "open" | "all" = "open";
  let flashRow: Animation | undefined;
  let flashingRowKey: string | undefined;
  const retryingComments = new Set<string>();
  let keepEmptyComments = false;
  let focusAfterDelete: { key: string; index: number } | undefined;
  let commentsSignature: string | undefined;

  const useCommentCanvas = (action: () => void, edit = false): void => {
    if (isSheetOpen()) {
      afterSheetClose = action;
      closeSheet();
    } else if (pane.parentElement?.classList.contains("companion-drawer")) {
      closeCompanion();
      queueMicrotask(() => {
        action();
        if (!edit) focusCompanionDock();
      });
    } else {
      action();
    }
  };

  const showCommentPlace = (note: Note, edit = false): void => {
    if (note.status === "unresolved") return;
    useCommentCanvas(() => {
      const s = store.get();
      if (s.route.view !== "page" || s.route.path !== note.path || s.page?.path !== note.path) return;
      if (edit) {
        const restoreFocus = () => {
          const current = store.get();
          if (isOrdinaryMode(current) && !isCompanionOpen(current)) {
            return document.querySelector<HTMLElement>(".companion-dock");
          }
          if (current.paneTab !== "comments" || (isMobile() && current.screen !== "chat")) return null;
          return body.querySelector<HTMLElement>(`[data-comment-action="edit"][data-comment-key="${CSS.escape(note.client_key)}"]`);
        };
        if (s.page.kind === "app") editSpaceComment(note, restoreFocus);
        else editNoteComment(note, restoreFocus);
      } else if (s.page.kind === "app") showSpaceCommentPlace(note);
      else showNoteCommentPlace(note);
    }, edit);
  };

  const renderComments = (): Node => {
    const s = store.get();
    const { all, open } = pageComments(s);
    const items = commentFilter === "open" ? open : all;
    const oldList = body.querySelector<HTMLElement>(".comments-list");
    const priorTop = oldList?.scrollTop ?? 0;
    const active = document.activeElement as HTMLElement | null;
    const activeKey = active?.closest(".comments-view") ? active.dataset.commentKey : undefined;
    const activeAction = active?.closest(".comments-view") ? active.dataset.commentAction : undefined;
    const activeFilter = active?.closest(".comments-view") ? active.dataset.commentFilter : undefined;
    const cards = s.space?.path === s.page?.path ? s.space?.cards : undefined;
    const multiUser = s.users.length > 1;
    const rows = items.map((n, index) => {
      const card = cards?.find((card) => card.id === n.anchor?.card);
      const author = multiUser ? n.author_name || s.users.find((u) => u.id === n.user_id)?.name
        || (!n.annotation_id && n.status === "draft" ? s.user?.name : "Unknown author") : "";
      const state = n.status === "working" ? "state working"
        : n.status === "failed" || n.status === "unresolved" ? "state needs" : "comment-state";
      const place = commentPlaceLabel(n, card);
      const row = h("button", {
        class: "comment-row", type: "button", dataset: { commentKey: n.client_key },
        onclick: () => showCommentPlace(n),
      },
      h("span", { class: "comment-card" }, place),
      n.instruction ? h("span", { class: "comment-text" }, n.instruction) : null,
      h("span", { class: "comment-meta" },
        author ? h("span", { class: "comment-author" }, `${author} · `) : null,
        h("span", { class: state }, COMMENT_STATES[n.status].word)),
      n.reason ? h("span", { class: "comment-reason" }, n.reason) : null) as HTMLButtonElement;
      const actions: HTMLButtonElement[] = [];
      if (ownsComment(n, s.user?.id)) {
        const action = (name: string, label: string, run: () => void, busy = false) => h("button", {
          type: "button", class: "btn quiet", dataset: { commentKey: n.client_key, commentAction: name },
          "aria-label": `${label} comment: ${commentActionTarget(n, place)}`,
          "aria-disabled": busy ? "true" : undefined,
          onclick: () => { if (!busy) run(); },
        }, label) as HTMLButtonElement;
        if (n.status === "draft") actions.push(action("edit", "Edit", () => showCommentPlace(n, true)));
        if (n.status === "unresolved") actions.push(action("redo", "Redo", () => useCommentCanvas(() => redoComment(n))));
        if (n.status === "failed") {
          const busy = retryingComments.has(n.client_key);
          actions.push(action("send-again", busy ? "Sending…" : "Send again", () => {
            if (retryingComments.has(n.client_key)) return;
            retryingComments.add(n.client_key);
            renderBody();
            void sendCommentAgain(n).finally(() => {
              retryingComments.delete(n.client_key);
              if (store.get().paneTab === "comments") renderBody();
            });
          }, busy));
        }
        if (["draft", "unresolved", "failed"].includes(n.status)) {
          actions.push(action("delete", "Delete", () => {
            keepEmptyComments = true;
            focusAfterDelete = { key: n.client_key, index };
            deleteComment(n);
          }, retryingComments.has(n.client_key)));
        }
      }
      const element = actions.length
        ? h("div", { class: "comment-row-group", role: "group", "aria-label": place },
          row, h("div", { class: "comment-row-actions" }, actions)) : row;
      return { row, element, actions };
    });
    const filter = h("div", { class: "comments-filter", role: "group", "aria-label": "Show comments" },
      (["open", "all"] as const).map((value) => h("button", {
        class: "btn quiet", type: "button", dataset: { commentFilter: value },
        "aria-pressed": String(commentFilter === value),
        onclick: () => {
          if (commentFilter === value) return;
          commentFilter = value;
          body.querySelector(".comments-list")?.scrollTo(0, 0);
          renderBody();
        },
      }, value === "open" ? "Open" : "All")));
    const list = h("div", { class: "comments-list" }, rows.length ? rows.map(({ element }) => element)
      : h("p", { class: "comments-empty" }, "No open comments."));
    queueMicrotask(() => {
      if (!list.isConnected) return;
      list.scrollTop = priorTop;
      const focusedRow = rows.find(({ row }) => row.dataset.commentKey === activeKey);
      const afterDelete = focusAfterDelete;
      const removed = afterDelete && !rows.some(({ row }) => row.dataset.commentKey === afterDelete.key);
      if (removed) focusAfterDelete = undefined;
      const nextFocus = (removed
        ? rows[Math.min(afterDelete.index, rows.length - 1)]?.row ?? filter.querySelector<HTMLElement>('[data-comment-filter="open"]')
        : focusedRow?.actions.find((action) => action.dataset.commentAction === activeAction) ?? focusedRow?.row)
        ?? [...filter.querySelectorAll("button")].find((button) => button.dataset.commentFilter === activeFilter);
      nextFocus?.focus({ preventScroll: true });
      if (flashingRowKey) {
        const row = rows.find(({ row }) => row.dataset.commentKey === flashingRowKey)?.row;
        if (row) animateCommentRow(row);
      }
    });
    if (!isPhoneChat(s)) return h("div", { class: "comments-view" }, filter, list);
    const openCount = openCommentCount(s);
    const heading = h("h2", {
      tabindex: -1,
      "aria-label": openCount > 0 ? `Comments, ${openCount} open` : "Comments",
    }, "Comments");
    const path = s.page?.path;
    const hadHeadingFocus = body.querySelector(".comments-head h2") === document.activeElement;
    if (s.screen === "chat" && (path !== focusedCommentsPath || hadHeadingFocus)) {
      queueMicrotask(() => {
        if (!heading.isConnected || store.get().screen !== "chat") return;
        heading.focus({ preventScroll: true });
        focusedCommentsPath = path;
      });
    }
    const commentsHead = h("div", { class: "comments-head" },
      heading,
      openCount > 0 ? h("span", { class: "count", "aria-hidden": "true" }, String(openCount)) : null,
      h("button", {
        class: "icon-btn comments-close",
        type: "button",
        title: "Close chat",
        "aria-label": "Close chat",
        onclick: () => closeOrBack(),
      }, icon("x", 18)));
    return h("div", { class: "comments-view" }, commentsHead, filter, list);
  };

  const renderTabs = (focusTab?: "chat" | "comments"): void => {
    const s = store.get();
    const active = document.activeElement as HTMLButtonElement | null;
    const restoreTab = focusTab ?? (active && paneTabs.contains(active) ? active.dataset.paneTab : undefined);
    if (isPhoneChat(s)) {
      paneBar.classList.add("hidden");
      paneTabs.classList.add("hidden");
      if (paneClose.isConnected) paneClose.remove();
      paneOrdinaryActions.classList.add("hidden");
      replace(paneOrdinaryActions);
      replace(paneTabs);
      return;
    }
    const show = pageComments(s).all.length > 0 || (keepEmptyComments && s.paneTab === "comments");
    const trailOpen = isSpaceOpen() && Boolean(s.trail);
    const showBar = show && !trailOpen;
    paneBar.classList.toggle("hidden", !showBar);
    paneTabs.classList.toggle("hidden", !showBar);
    const hideChatHead = show && (trailOpen || s.paneTab !== "chat");
    if (isSheetOpen() && hideChatHead && !trailOpen) {
      if (!paneClose.isConnected) paneBar.append(paneClose);
    } else if (paneClose.isConnected) {
      paneClose.remove();
    }
    const showOrdinaryBarActions = isOrdinaryMode(s) && hideChatHead && !trailOpen;
    paneOrdinaryActions.classList.toggle("hidden", !showOrdinaryBarActions);
    if (showOrdinaryBarActions) {
      replace(
        paneOrdinaryActions,
        h("button", {
          class: ["icon-btn companion-pin-btn", s.companionPinned && "active"],
          type: "button",
          title: s.companionPinned ? "Unpin companion" : "Pin companion",
          "aria-label": s.companionPinned ? "Unpin companion" : "Pin companion",
          "aria-pressed": s.companionPinned ? "true" : "false",
          onclick: () => toggleCompanionPin(),
        }, icon("pin", 16)),
        h("button", {
          class: "icon-btn chat-collapse-btn companion-close-btn",
          type: "button",
          title: "Close companion (⌘J)",
          "aria-label": "Close companion",
          onclick: () => { closeCompanion(); focusCompanionDock(); },
        }, icon("x", 16)),
      );
    } else {
      replace(paneOrdinaryActions);
    }
    if (!showBar) { replace(paneTabs); return; }
    const openCount = openCommentCount(s);
    const tabs: { id: "chat" | "comments"; label: string; count?: number }[] = [
      { id: "chat", label: "Chat" },
      { id: "comments", label: "Comments", ...(openCount > 0 ? { count: openCount } : {}) },
    ];
    const buttons: HTMLButtonElement[] = [];
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i]!;
      const selected = s.paneTab === tab.id;
      const btn = h("button", {
        type: "button",
        role: "tab",
        dataset: { paneTab: tab.id },
        "aria-selected": selected ? "true" : "false",
        "aria-label": tab.count ? `${tab.label}, ${tab.count} open` : undefined,
        tabindex: selected ? 0 : -1,
        onclick: () => {
          const cur = store.get();
          if (cur.trail || cur.paneTab !== tab.id) {
            store.set({ trail: null, trailData: null, paneTab: tab.id });
          }
        },
        onkeydown: (e: KeyboardEvent) => {
          let nextIdx = -1;
          if (e.key === "ArrowRight") nextIdx = (i + 1) % tabs.length;
          else if (e.key === "ArrowLeft") nextIdx = (i + tabs.length - 1) % tabs.length;
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = tabs.length - 1;
          if (nextIdx >= 0) {
            e.preventDefault();
            const nextId = tabs[nextIdx]!.id;
            store.set({ trail: null, trailData: null, paneTab: nextId });
            renderTabs(nextId);
          }
        },
      }, tab.label, tab.count ? h("span", { class: "count" }, String(tab.count)) : null) as HTMLButtonElement;
      buttons.push(btn);
    }
    replace(paneTabs, ...buttons);
    if (restoreTab) {
      buttons.find((b) => b.dataset.paneTab === restoreTab)?.focus({ preventScroll: true });
    }
  };

  let deckMeasuring = false;
  let lastDeckPageKey = "";
  let deckMo: MutationObserver | undefined;

  const syncDeckFade = (): void => {
    if (duoDeckBar.classList.contains("hidden") || !duoDeckScroll.isConnected) {
      delete duoDeckBar.dataset.deckScroll;
      delete duoDeckBar.dataset.deckFade;
      return;
    }
    const maxScroll = Math.max(0, duoDeckScroll.scrollWidth - duoDeckScroll.clientWidth);
    if (maxScroll <= 1) {
      if (duoDeckBar.dataset.deckScroll !== "0") duoDeckBar.dataset.deckScroll = "0";
      if (duoDeckBar.dataset.deckFade !== "none") duoDeckBar.dataset.deckFade = "none";
      return;
    }
    if (duoDeckBar.dataset.deckScroll !== "1") duoDeckBar.dataset.deckScroll = "1";
    const atLeft = duoDeckScroll.scrollLeft <= 1;
    const atRight = duoDeckScroll.scrollLeft >= maxScroll - 1;
    const fade = atLeft && atRight ? "none" : atLeft ? "right" : atRight ? "left" : "both";
    if (duoDeckBar.dataset.deckFade !== fade) duoDeckBar.dataset.deckFade = fade;
  };

  const fitDeckBar = (): void => {
    if (deckMeasuring) return;
    if (duoDeckBar.classList.contains("hidden") || !duoDeckBar.isConnected || !duoDeckScroll.isConnected) {
      delete duoDeckBar.dataset.deckGive;
      delete duoDeckBar.dataset.deckScroll;
      delete duoDeckBar.dataset.deckFade;
      return;
    }
    if (duoDeckBar.clientWidth <= 0) return;
    deckMeasuring = true;
    try {
      const prevStep = duoDeckBar.dataset.deckGive;
      const fits = (): boolean =>
        duoDeckScroll.scrollWidth <= duoDeckScroll.clientWidth + 0.5
        && duoDeckBar.scrollWidth <= duoDeckBar.clientWidth + 0.5;
      const res = selectGiveStepFrom(HEADER_GIVE_RIGHT_STEPS, (step) => {
        duoDeckBar.dataset.deckGive = step;
        return fits();
      });
      if (duoDeckBar.dataset.deckGive !== res.step) duoDeckBar.dataset.deckGive = res.step;
      if (res.fitted && duoDeckScroll.scrollLeft !== 0) duoDeckScroll.scrollLeft = 0;
      if (res.step === "6" && prevStep !== "6") {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.matches(".deck-discard") && duoDeckBar.contains(active)) {
          duoDeckBar.querySelector<HTMLElement>(".deck-send")?.focus({ preventScroll: true });
        }
      }
      syncDeckFade();
    } finally {
      deckMo?.takeRecords();
      deckMeasuring = false;
    }
  };

  duoDeckScroll.addEventListener("scroll", syncDeckFade, { passive: true });
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => fitDeckBar()).observe(duoDeckBar);
  }
  if (typeof MutationObserver === "function") {
    deckMo = new MutationObserver(() => fitDeckBar());
    deckMo.observe(duoDeckScroll, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "hidden"],
    });
  }

  const renderDeckBar = (): void => {
    const s = store.get();
    if (s.duo.mode !== "folded-l") {
      duoDeckBar.classList.add("hidden");
      replace(duoDeckScroll);
      replace(duoDeckBar, duoDeckScroll);
      delete duoDeckBar.dataset.deckGive;
      delete duoDeckBar.dataset.deckScroll;
      delete duoDeckBar.dataset.deckFade;
      duoDeckScroll.scrollLeft = 0;
      lastDeckPageKey = "";
      return;
    }
    duoDeckBar.classList.remove("hidden");
    const pageKey = s.route.view === "page" ? `page:${s.route.path}` : s.route.view;
    if (pageKey !== lastDeckPageKey) {
      lastDeckPageKey = pageKey;
      duoDeckScroll.scrollLeft = 0;
    }
    const lvl = levelFor(s.route, s.page, s.bots);
    const isSpace = lvl?.level === "space" && s.route.view === "page" && s.page?.kind === "app" && s.page.path === s.route.path;
    const canMark = canMarkCurrentPage(s);
    const hasSource = s.route.view === "page" && !!s.page && (s.page.kind === "page" || s.page.kind === "text") && s.page.content !== undefined;
    const marking = canMark && isCommenting(s);
    const teamBtn = h("button", {
      type: "button",
      class: ["btn small deck-btn", s.treeOpen && "active"],
      dataset: { tap: "extended" },
      "aria-expanded": s.treeOpen ? "true" : "false",
      onclick: () => toggleTreePane(),
    }, icon("agents", 16), h("span", null, "Team"));
    const homeBtn = h("button", {
      type: "button",
      class: ["btn small deck-btn", s.route.view === "today" && "active"],
      dataset: { tap: "extended" },
      "aria-current": s.route.view === "today" ? "page" : undefined,
      onclick: () => go({ view: "today" }),
    }, icon("home", 16), h("span", null, "Home"));
    const tasksBtn = h("button", {
      type: "button",
      class: ["btn small deck-btn", s.route.view === "tasks" && "active"],
      dataset: { tap: "extended" },
      "aria-current": s.route.view === "tasks" ? "page" : undefined,
      onclick: () => go({ view: "tasks" }),
    }, icon("tasks", 16), h("span", null, "Tasks"));
    const searchBtn = h("button", {
      type: "button",
      class: "btn small deck-btn",
      dataset: { tap: "extended" },
      onclick: () => openPalette(),
    }, icon("search", 16), h("span", null, "Search"));
    const rightControls: Node[] = [];
    let sendBtn: HTMLElement | null = null;
    if (isSpace && !marking) rightControls.push(appHeaderSlot);
    if (isSpace || canMark) {
      const comment = commentButton("deck", undefined, isSpace);
      comment.update(s);
      rightControls.push(comment.button);
    }
    if (canMark && (!isSpace || marking)) {
      const tools = h("span", { class: ["deck-tools", !marking && "tools-idle"] }, markToolsFor(s).map((tool) => {
        const active = s.tool === tool.tool;
        return h("button", {
          type: "button",
          class: ["btn small deck-btn", active && "active"],
          dataset: { tap: "extended", tool: tool.tool },
          "aria-pressed": String(active),
          "aria-label": tool.label,
          onclick: () => store.set({ tool: tool.tool }),
        }, icon(tool.icon, 15), h("span", null, tool.label));
      }));
      rightControls.push(tools);
    }
    if (isSpace || canMark) {
      const tray = commentTray("deck");
      tray.update(s);
      if (tray.discard && !tray.discard.classList.contains("hidden")) rightControls.push(tray.discard);
      if (!tray.send.classList.contains("hidden")) sendBtn = tray.send;
    }
    if (hasSource) {
      rightControls.push(h("button", {
        type: "button",
        class: ["btn small deck-btn", s.showSource && "active"],
        dataset: { tap: "extended" },
        "aria-pressed": s.showSource ? "true" : "false",
        onclick: () => store.set({ showSource: !store.get().showSource, tool: "read" }),
      }, icon("code", 15), h("span", null, "Source")));
    }
    replace(duoDeckScroll, teamBtn, homeBtn, tasksBtn, searchBtn, h("span", { class: "duo-deck-spacer" }), ...rightControls);
    replace(duoDeckBar, duoDeckScroll, sendBtn);
    fitDeckBar();
  };

  const renderHead = (): void => {
    const s = store.get();
    const sameChat = s.screen === "chat" && !s.showThreads
      && lastRenderedThreadId === `${s.botId}\0${s.threadId ?? ""}`;
    // The alert above a request can shift its buttons as much as a change to the thread.
    if (sameChat && isPhoneChat(s) && threadRedrawHold.defer(renderHead, "head", () => {
      const current = store.get();
      return pane.isConnected && current.screen === "chat" && !current.showThreads;
    })) return;
    const bot = botById(s.botId);
    alertEl?.remove();
    alertEl = undefined;
    const bookHomeRight = isBookHomeRight();
    pane.classList.toggle("is-book-home", bookHomeRight);
    if (bookHomeRight) {
      head.classList.add("hidden");
      return;
    }
    const spaceOpen = isSpaceOpen();
    const hideChatHead = (spaceOpen && Boolean(s.trail)) || (s.paneTab === "comments" && pageComments(s).all.length > 0);
    head.classList.toggle("hidden", hideChatHead);
    if (hideChatHead) return;
    const phone = isMobile();
    const phoneChat = isPhoneChat(s);
    const sheetOpen = isSheetOpen();
    const hasCoverRail = s.duo.coverRail !== "none";
    const verticalFloatingClose = s.duo.mode === "open-vertical";
    const horizontalSplitClose = s.duo.mode === "open-horizontal" && s.route.view !== "today" && !s.botCollapsed;
    const homeChatClose = (s.duo.mode === "folded-book" || s.duo.mode === "open-horizontal")
      && s.route.view === "today"
      && s.homeChat;
    const backBtn = (phoneChat ? !sheetOpen : (phone && !spaceOpen && !sheetOpen && !hasCoverRail))
      ? h("button", { class: "icon-btn", "aria-label": "Back", onclick: () => closeOrBack() }, icon("chevronLeft", 20))
      : null;
    const closeBtn = (phoneChat ? sheetOpen : (!hasCoverRail && (sheetOpen || verticalFloatingClose || horizontalSplitClose || homeChatClose)))
      ? h("button", {
          class: ["icon-btn", homeChatClose && "duo-home-chat-close"],
          type: "button",
          title: "Close chat",
          "aria-label": "Close chat",
          onclick: () => {
            if (sheetOpen) closeSheet();
            else if (homeChatClose) store.set({ homeChat: false });
            else store.set({ botCollapsed: true });
          },
        }, icon("x", 18))
      : null;
    const ordinary = !phone && s.duo.mode === "none";
    const pinInMenu = roomsEnabled("team") && ordinary && Boolean(bot);
    const pinPaneBtn = ordinary && !pinInMenu
      ? h("button", {
          class: ["icon-btn companion-pin-btn", s.companionPinned && "active"],
          type: "button",
          title: s.companionPinned ? "Unpin companion" : "Pin companion",
          "aria-label": s.companionPinned ? "Unpin companion" : "Pin companion",
          "aria-pressed": s.companionPinned ? "true" : "false",
          onclick: () => toggleCompanionPin(),
        }, icon("pin", 16))
      : null;
    const hidePaneBtn = ordinary
      ? h("button", {
          class: "icon-btn chat-collapse-btn companion-close-btn",
          type: "button",
          title: "Close companion (⌘J)",
          "aria-label": "Close companion",
          onclick: () => { closeCompanion(); focusCompanionDock(); },
        }, icon("x", 16))
      : null;
    if (!bot) { replace(head, backBtn, pinPaneBtn, hidePaneBtn, closeBtn); return; }
    const running = bot.state === "working";
    const convDotOnly = running && !s.showThreads;
    const stateMark = agentStateMark(bot, undefined, {
      includeReplied: true,
      useDockReply: phoneChat && s.chatFrom === "page",
      dotOnly: convDotOnly,
    });
    const statusLabel = stateText(bot);
    const current = s.threads.find((t) => t.id === s.threadId)
      ?? (roomsEnabled("team") && s.conversation?.thread.id === s.threadId ? s.conversation.thread : undefined);
    const others = s.threads.filter((t) => t.id !== s.threadId && t.unread).length;
    const moreBtn = h("button", {
      class: "icon-btn",
      title: "More",
      "aria-label": "More",
      "aria-haspopup": "menu",
      onclick: () => {
        const cur = store.get();
        const curBot = botById(cur.botId) ?? bot;
        const openConv = openThreadFor(cur);
        const keepLive = cur.duo.mode === "folded-book" || cur.duo.mode === "folded-l";
        openChatMenu(moreBtn, curBot, {
          openConvId: openConv?.id,
          keepLive,
          onHideChat: () => toggleBotPane(),
          ...(pinInMenu ? { onTogglePin: toggleCompanionPin } : {}),
          ...(isPhoneChat(cur) ? { onNewConversation: () => { newConversation(); focusComposer(); } } : {}),
        });
      },
    }, icon("more", 16));
    const convTitle = !current
      ? h("span", { class: "conv-title placeholder" }, s.threads.length ? "New conversation" : "No conversations yet")
      : h("span", { class: "conv-title" }, current.title);
    const convContent = stateMark
      ? stateMark.classList.contains("dot-only")
        ? [stateMark, convTitle]
        : [stateMark, h("span", { class: "conv-sep", "aria-hidden": "true" }, "·"), convTitle]
      : [convTitle];
    const convBtn = h("button", {
      class: ["conv-current", s.showThreads && "open"],
      dataset: { tap: "extended" },
      "aria-expanded": s.showThreads ? "true" : "false",
      title: "Conversations",
      onclick: () => store.set({ showThreads: !s.showThreads }),
    },
      ...convContent,
      others ? h("span", { class: "count", title: `${others} other conversation${others === 1 ? "" : "s"} with new replies` }, String(others)) : null,
      h("span", { class: "conv-caret" }, icon("chevronDown", 13)));
    const headActions = [
      !phoneChat && !(hasCoverRail && s.duo.mode === "closed-portrait")
        ? h("button", {
            class: "icon-btn",
            title: "New conversation",
            "aria-label": "New conversation",
            onclick: () => { newConversation(); focusComposer(); },
          }, icon("plus", 16))
        : null,
      moreBtn,
      pinPaneBtn,
      hidePaneBtn,
      closeBtn,
    ].filter((el): el is HTMLButtonElement => Boolean(el));
    const roomsTeam = roomsEnabled("team");
    const nameEl = roomsTeam
      ? h("button", {
          type: "button",
          class: "rooms-head-agent-link",
          title: `Open ${bot.name} settings`,
          "aria-label": `${bot.name} settings`,
          onclick: () => go({ view: "bot", id: bot.id }),
        }, h("span", null, bot.name), pinInMenu && s.companionPinned ? icon("pin", 13) : icon("chevronRight", 13))
      : h("span", null, bot.name);
    replace(head,
      h("div", { class: "bot-id" },
        backBtn,
        crew(bot, phoneChat ? 36 : 34),
        h("div", { class: "who" },
          phoneChat
            ? h("div", { class: "name" }, nameEl)
            : h("div", { class: "bot-who-top" },
                h("div", { class: "name" },
                  nameEl,
                  !phone && bot.needs_review ? h("span", { class: "badge" }, "Review") : null),
                headActions.length ? h("div", { class: ["bot-head-actions", pinInMenu && "room-pane-controls"] }, headActions) : null),
          h("span", { class: "status sr-only" }, statusLabel),
          convBtn),
        ...(phoneChat ? headActions : [])));
    const conv = s.conversation?.thread.id === s.threadId
      ? s.conversation
      : null;
    const convHasAsk = conv ? Boolean(conv.thread.ask) : Boolean(current?.ask);
    lastConvHasAsk = convHasAsk;
    if (phoneChat) {
      const decision = phoneBotAlert({
        bot,
        showThreads: s.showThreads,
        threadId: s.threadId,
        convHasAsk,
        threads: s.threads,
      });
      if (decision.show) {
        alertEl = h("div", { class: ["bot-alert", decision.tone], role: "status" }, decision.text ?? statusLabel);
        head.after(alertEl);
      }
    } else {
      const askInThread = !s.showThreads && convHasAsk;
      const showAlert = Boolean(
        bot.needs_review
        || bot.state === "waiting"
        || ((bot.open_asks ?? 0) > 0 && !askInThread)
        || bot.last_error
        || bot.paused
        || bot.state === "paused",
      );
      if (showAlert) {
        const alertTone = bot.needs_review ? "attention"
          : (bot.paused || bot.state === "paused") ? ""
          : (bot.state === "waiting" || ((bot.open_asks ?? 0) > 0 && !askInThread)) ? "attention"
          : bot.last_error ? "error"
          : "";
        alertEl = h("div", { class: ["bot-alert", alertTone], role: "status" }, statusLabel);
        head.after(alertEl);
      }
    }
  };

  const renderBody = (): void => {
    const s = store.get();
    if (s.screen !== "chat" || s.paneTab !== "comments" || s.trail || !isPhoneChat(s)
      || (!keepEmptyComments && !pageComments(s).all.length)) {
      focusedCommentsPath = undefined;
    }
    if (isBookHomeRight()) {
      const existingRight = body.querySelector<HTMLElement>(".home-book-right");
      if (existingRight && deferHomeRedraw(() => { if (isBookHomeRight()) renderBody(); }, "book-right")) {
        return;
      }
      closeModelMenu?.(false);
      disposeChatRefs();
      if (existingRight) {
        const keepTop = existingRight.scrollTop;
        renderBookHomeRight(existingRight);
        existingRight.scrollTop = keepTop;
      } else {
        replace(body, renderBookHomeRight());
      }
      return;
    }
    if (isSpaceOpen() && s.trail) {
      closeModelMenu?.(false);
      disposeChatRefs();
      replace(body, trailView(isSheetOpen() ? () => closeSheet() : undefined, { phoneForm: isPhoneChat(s) }));
      return;
    }
    const comments = s.paneTab === "comments" ? pageComments(s) : undefined;
    if (comments && (keepEmptyComments || comments.all.length)) {
      const signature = JSON.stringify([s.page?.path, s.screen, isPhoneChat(s), commentFilter,
        comments.all, comments.open.map((note) => note.client_key), s.space?.cards, s.user, s.users, [...retryingComments]]);
      if (signature === commentsSignature && body.firstElementChild?.matches(".comments-view")) return;
      commentsSignature = signature;
      closeModelMenu?.(false);
      disposeChatRefs();
      replace(body, renderComments());
      return;
    }
    const bot = botById(s.botId);
    if (!bot) { closeModelMenu?.(false); disposeChatRefs(); replace(body, h("div", { class: "thread" }, h("div", { class: "thread-empty" }, "Open a page to talk to its agent."))); return; }
    if (s.showThreads) { closeModelMenu?.(false); disposeChatRefs(); replace(body, threadList(bot)); return; }
    if (!chatRefs || chatRefs.botId !== bot.id || !chatRefs.thread.isConnected) {
      closeModelMenu?.(false);
      disposeChatRefs();
      replace(body, chatView(bot));
      updateChat();
      updateModelChip();
    } else {
      chatRefs.syncSendButton?.();
      chatRefs.updateChips?.();
      const nextBotSig = botVisualSigOf(bot);
      const nextCtxPath = s.page?.path ?? "";
      if (nextBotSig !== chatRefs.lastBotVisualSig || nextCtxPath !== chatRefs.lastContextPath) {
        scheduleUpdateChat();
      } else {
        patchWorkTurnOnly();
      }
    }
  };

  let phoneChatForm = isPhoneChat();
  const syncChatForm = (): boolean => {
    const next = isPhoneChat();
    if (next) pane.dataset.chatForm = "phone";
    else delete pane.dataset.chatForm;
    if (next !== phoneChatForm) {
      phoneChatForm = next;
      return true;
    }
    return false;
  };
  syncChatForm();

  store.on(["duo", "layoutTick"], () => {
    if (!syncChatForm()) return;
    const wasFocused = Boolean(chatRefs && document.activeElement === chatRefs.input);
    const prevCaret = chatRefs ? readCaret(chatRefs.input) : undefined;
    closeModelMenu?.(false);
    disposeChatRefs();
    renderTabs();
    renderHead();
    renderBody();
    syncSheet(true);
    const nextInput = currentChatInput();
    if (wasFocused && nextInput?.isConnected) {
      nextInput.focus({ preventScroll: true });
      if (prevCaret) {
        const len = nextInput.value.length;
        nextInput.setSelectionRange(Math.min(prevCaret.start, len), Math.min(prevCaret.end, len));
      }
    }
  });
  const syncCommentPath = (): void => {
    const { route } = store.get();
    const path = route.view === "page" ? route.path : undefined;
    if (filterPath === path) return;
    filterPath = path;
    commentFilter = "open";
    flashingRowKey = undefined;
    focusAfterDelete = undefined;
    keepEmptyComments = false;
  };
  const syncCommentViews = (): void => {
    const s = store.get();
    if (s.paneTab === "comments" && !keepEmptyComments && !pageComments(s).all.length) {
      store.set({ paneTab: "chat" });
      return;
    }
    renderTabs();
    if (s.paneTab === "comments") renderBody();
  };
  const animateCommentRow = (row: HTMLButtonElement): void => {
    if (flashRow?.effect instanceof KeyframeEffect && flashRow.effect.target === row) return;
    const elapsed = flashRow?.currentTime;
    flashRow?.cancel();
    const animation = row.animate([{ backgroundColor: "var(--accent-soft)" }, { backgroundColor: "transparent" }], {
      duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 120 : 850,
    });
    if (typeof elapsed === "number") animation.currentTime = elapsed;
    flashRow = animation;
    animation.onfinish = () => {
      if (flashRow !== animation) return;
      flashRow = undefined;
      flashingRowKey = undefined;
    };
  };
  focusCommentRow = (note) => {
    requestAnimationFrame(() => {
      const s = store.get();
      if (s.page?.path !== note.path || s.paneTab !== "comments") return;
      const { all, open } = pageComments(s);
      if (commentFilter === "open" && all.some((item) => item.client_key === note.client_key)
        && !open.some((item) => item.client_key === note.client_key)) {
        commentFilter = "all";
        renderBody();
      }
      const row = [...body.querySelectorAll<HTMLButtonElement>(".comment-row")]
        .find((button) => button.dataset.commentKey === note.client_key);
      if (!row) return;
      row.scrollIntoView({ block: "nearest" });
      row.focus({ preventScroll: true });
      flashRow?.cancel();
      flashRow = undefined;
      flashingRowKey = note.client_key;
      animateCommentRow(row);
    });
  };
  store.on(["route", "page", "bots", "paneTab", "trail", "homeChat", "duo"], () => {
    syncCommentPath();
    renderTabs(); renderHead(); renderBody();
  });
  store.on(["companionPinned"], () => { renderTabs(); renderHead(); });
  store.on(["today", "todayError"], () => {
    if (!isBookHomeRight()) return;
    renderBody();
  });
  store.on(["screen", "chatFrom"], () => {
    renderTabs();
    renderHead();
    const cur = store.get();
    if ((isSpaceOpen() && cur.trail) || (isPhoneChat(cur) && cur.paneTab === "comments")) renderBody();
  });
  store.on(["page", "notes", "users", "space"], syncCommentViews);
  onCommentDraftsChanged(() => { syncCommentViews(); renderDeckBar(); });
  store.on(["trailData"], () => { if (isSpaceOpen() && store.get().trail) renderBody(); });
  store.on(["route", "page", "tool", "notes", "showSource", "editingPage", "treeOpen", "space", "duo", "layoutTick"], renderDeckBar);
  store.on(["botId", "bots", "pinned", "threads", "threadId", "showThreads", "layout", "layoutTick", "duo"], () => {
    renderHead();
    if (isBookHomeRight()) renderBody();
  });
  store.on(["conversation"], (s) => {
    const conv = s.conversation?.thread.id === s.threadId
      ? s.conversation
      : null;
    const current = s.threads.find((t) => t.id === s.threadId)
      ?? (roomsEnabled("team") && s.conversation?.thread.id === s.threadId ? s.conversation.thread : undefined);
    const hasAsk = conv ? Boolean(conv.thread.ask) : Boolean(current?.ask);
    if (hasAsk !== lastConvHasAsk || (roomsEnabled("team") && conv?.thread.archived)) {
      lastConvHasAsk = hasAsk;
      renderHead();
    }
  });
  store.on(["botId", "showThreads"], () => { closeModelMenu?.(false); detailCache = undefined; disposeChatRefs(); renderBody(); });
  store.on(["threads", "threadId", "chatDraftRevision"], () => { if (store.get().showThreads) renderBody(); });
  store.on(["conversation", "threadId"], () => scheduleUpdateChat());
  store.on(["bots"], () => {
    if (!chatRefs || !chatRefs.thread.isConnected) return;
    chatRefs.syncSendButton?.();
    updateModelChip();
    const bot = botById(store.get().botId);
    const nextSig = botVisualSigOf(bot);
    if (nextSig !== chatRefs.lastBotVisualSig) scheduleUpdateChat();
    else patchWorkTurnOnly();
  });
  store.on(["page"], () => {
    if (!chatRefs || !chatRefs.thread.isConnected) return;
    chatRefs.updateChips?.();
    const nextPath = store.get().page?.path ?? "";
    if (nextPath !== chatRefs.lastContextPath) scheduleUpdateChat();
  });
  store.on(["user", "users"], () => {
    if (!chatRefs || !chatRefs.thread.isConnected) return;
    chatRefs.updateAudience?.();
    const s = store.get();
    const nextSig = peopleSigOf(s.user, s.users);
    if (nextSig !== chatRefs.lastPeopleSig) scheduleUpdateChat();
  });
  store.on(["selection", "chatDraftRevision"], () => {
    if (!chatRefs || !chatRefs.thread.isConnected) return;
    chatRefs.syncDraft?.();
    chatRefs.updateChips?.();
    chatRefs.updateAudience?.();
  });
  store.on(["botId", "threads", "threadId", "draftModel"], updateModelChip);
  store.on(["screen", "chatFrom", "pageChatOpenRevision", "botId", "bots", "layoutTick", "duo"], () => syncSheet());
  onStopStateChange(() => {
    if (!chatRefs || !chatRefs.thread.isConnected) return;
    chatRefs.syncSendButton?.();
    patchWorkTurnOnly();
  });
  renderTabs();
  renderDeckBar();
  renderHead();
  renderBody();
  syncSheet();
}

export function toggleBotPane(): void {
  const s = store.get();
  if (isOrdinaryMode(s)) {
    const wasOpen = isCompanionOpen(s);
    toggleCompanion();
    if (wasOpen) focusCompanionDock();
    return;
  }
  if (s.route.view === "today" || (s.duo.mode === "none" && (s.route.view === "tasks" || s.route.view === "settings" || s.route.view === "needs"))) {
    const next = !s.homeChat;
    store.set({ homeChat: next, ...(next && s.botCollapsed ? { botCollapsed: false } : {}) });
    return;
  }
  const v = !s.botCollapsed;
  store.set({ botCollapsed: v });
  persist("botCollapsed", v ? "1" : "0");
}

function currentChatInput(): HTMLTextAreaElement | undefined {
  return chatRefs?.input;
}

function focusComposer(): void {
  setTimeout(() => chatRefs?.input.focus(), 30);
}

async function detail(id: string): Promise<BotDetail> {
  if (detailCache?.id === id) return detailCache.data;
  const data = await api.get<BotDetail>(`/api/bots/${id}`);
  detailCache = { id, data };
  return data;
}

// ------------------------------------------------------------------ conversation list

function originIcon(t: ThreadView): string {
  return t.origin === "trigger" ? "clock"
    : t.origin === "notes" ? "pen"
      : t.origin === "mention" ? "at"
        : t.origin === "handoff" ? "send"
          : t.origin === "manual" ? "play"
            : "comment";
}

const archivedThreadsOpen = new Set<string>();
const archivedThreadsCache = new Map<string, ThreadView[]>();

function threadList(bot: BotStatus): Node {
  const s = store.get();
  const phoneChat = isPhoneChat(s);
  const roomsTeam = roomsEnabled("team");
  const newRow = phoneChat
    ? h("div", { class: "conv-row conv-row-new", role: "listitem" },
        h("button", {
          class: "conv-open",
          type: "button",
          onclick: () => { newConversation(); focusComposer(); },
        },
          icon("plus", 16),
          h("div", { class: "conv-text" },
            h("div", { class: "conv-name" }, "New conversation"))))
    : null;
  const renderThreadRow = (t: ThreadView, isArchived = false): HTMLElement => {
    const stepText = roomsTeam
      ? (sanitizeLiveStep(t.activity) || "Working")
      : (cleanOneLine(t.activity) || "Working…");
    const statusNode = t.state === "working"
      ? [h("span", { class: "shimmer-text working" }, stopTracker.isStopping(t.id) ? "Stopping…" : stepText), " · "]
      : t.state === "waiting" ? (roomsTeam ? "Waiting in T3 · " : "Waiting for approval · ")
      : t.ask ? "Asks you · "
      : t.state === "failed" ? "Failed · "
      : "";
    return h("div", {
      class: ["conv-row", t.id === s.threadId && "current", t.unread && "unread", isArchived && "archived"],
      role: "listitem",
      dataset: { threadId: t.id },
    },
      h("button", { class: "conv-open", type: "button", onclick: () => openThread(bot.id, t.id, isArchived ? { archived: true } : undefined) },
        icon(originIcon(t), 15),
        h("div", { class: "conv-text" },
          h("div", { class: "conv-name" }, t.title),
          h("div", { class: "conv-meta" },
            statusNode,
            t.origin === "trigger" ? "Trigger · " : t.origin === "mention" ? "Mentioned · " : t.origin === "handoff" ? "Handed off · " : t.origin === "notes" ? "Comments · " : "",
            ago(t.updated_at))),
        t.unread ? h("span", { class: "dot changed", "aria-label": "new reply" }) : null),
      !isArchived
        ? h("button", {
            class: "icon-btn", type: "button", "aria-label": `More for ${t.title}`,
            onclick: (e: MouseEvent) => openMenu([
              { label: "Archive", icon: "archive", run: () => void archive(bot, t) },
            ], { x: e.clientX - 140, y: e.clientY + 8 }),
          }, icon("more", 14))
        : null);
  };
  const rows = s.threads.map((t) => renderThreadRow(t, false));
  const drafts = localChatThreads(bot.id).map((draft) => h("div", {
    class: ["conv-row", "conv-row-draft", draft.id === s.threadId && "current"], role: "listitem",
  }, h("button", { class: "conv-open", type: "button", onclick: () => openThread(bot.id, draft.id) },
    icon("comment", 15),
    h("div", { class: "conv-text" },
      h("div", { class: "conv-name" }, draft.title),
      h("div", { class: "conv-meta" }, "Draft")))));

  let archivedSection: HTMLElement | null = null;
  if (roomsTeam) {
    const archivedHost = h("div", { class: "rooms-archived-list" });
    const cached = archivedThreadsCache.get(bot.id);
    const isOpen = archivedThreadsOpen.has(bot.id);
    const renderArchived = (list: ThreadView[]): void => {
      if (!list.length) {
        replace(archivedHost, h("p", { class: "muted rooms-archived-note" }, "No archived conversations."));
        return;
      }
      replace(archivedHost, list.map((t) => renderThreadRow(t, true)));
    };
    const fetchArchived = (): void => {
      if (!cached) replace(archivedHost, h("p", { class: "muted rooms-archived-note" }, "Loading past conversations…"));
      void api.get<{ threads: ThreadView[] }>(`/api/bots/${encodeURIComponent(bot.id)}/threads?archived=1`)
        .then((res) => {
          const archivedOnly = res.threads.filter((t) => t.archived);
          archivedThreadsCache.set(bot.id, archivedOnly);
          if (archivedHost.isConnected) renderArchived(archivedOnly);
        })
        .catch(() => {
          if (archivedHost.isConnected && !cached) {
            replace(archivedHost, h("p", { class: "muted rooms-archived-note" }, "Could not load past conversations."));
          }
        });
    };
    if (cached) renderArchived(cached);
    const details = h("details", { class: "rooms-archived-threads", open: isOpen },
      h("summary", null, "Past conversations"),
      archivedHost) as HTMLDetailsElement;
    if (isOpen) fetchArchived();
    details.addEventListener("toggle", () => {
      if (details.open) {
        archivedThreadsOpen.add(bot.id);
        fetchArchived();
      } else {
        archivedThreadsOpen.delete(bot.id);
      }
    });
    archivedSection = details;
  }

  return h("div", { class: "conv-list", role: "list" },
    newRow,
    drafts,
    rows.length ? rows : h("p", { class: "muted", style: { padding: "12px 16px" } }, `No conversations with ${bot.name} yet.`),
    archivedSection);
}

async function archive(bot: BotStatus, t: ThreadView): Promise<void> {
  try {
    await api.post(`/api/threads/${encodeURIComponent(t.id)}/archive`);
    archivedThreadsCache.delete(bot.id);
    toast("Archived");
    await loadThreads(bot.id);
  } catch (err) { fail(err); }
}

// ------------------------------------------------------------------ chat

type ModelValue = { provider?: string; model?: string; thinking?: string };
type DraftCaret = { start: number; end: number };
function readCaret(input: HTMLTextAreaElement): DraftCaret {
  return {
    start: input.selectionStart,
    end: input.selectionEnd,
  };
}

type CachedChatItem = {
  sig: string;
  trailSig?: string;
  pendingOwnerText?: string;
  node: HTMLElement;
};

function botVisualSigOf(bot: BotStatus | undefined): string {
  return bot ? `${bot.id}|${bot.name}|${bot.color}|${bot.kind}|${bot.path}` : "";
}

function peopleSigOf(user: { id: string; name: string } | null, users: readonly { id: string; name: string }[]): string {
  return `${user?.id ?? ""}|${user?.name ?? ""}|${users.map((u) => `${u.id}:${u.name}`).join(",")}`;
}

let chatRefs: {
  thread: HTMLElement;
  threadBody: HTMLElement;
  srStatus: HTMLElement;
  scroll: ThreadScroll;
  ctxChips: HTMLElement;
  input: HTMLTextAreaElement;
  composer: HTMLElement;
  modelChip: HTMLButtonElement;
  modelChipText: HTMLElement;
  botId: string;
  phoneForm: boolean;
  itemsCache: Map<string, CachedChatItem>;
  turn: WorkTurnController | null;
  lastBotVisualSig: string;
  lastContextPath: string;
  lastPeopleSig: string;
  lastMessagesRef: Message[] | null;
  lastNotesRef: Note[] | null;
  lastThreadMetaSig: string;
  lastSendAt: number;
  wasWorking: boolean;
  settlingSince: number | undefined;
  settlingTimer: number | undefined;
  lastStreamText: string;
  knownBotMsgIds: Set<string>;
  lastAskSig: string;
  syncHeight?: () => void;
  syncSendButton?: () => void;
  updateChips?: () => void;
  updateAudience?: () => void;
  saveDraft?: () => void;
  syncDraft?: (adopting?: boolean) => void;
} | undefined;

function markUserSent(): void {
  if (!chatRefs) return;
  chatRefs.lastSendAt = Date.now();
  chatRefs.scroll.follow({ snap: true });
}
let dropPage = false;
let dropSelection = false;
let modelsCache: ModelChoice[] | null = null;
let providersCache: ProviderStatus[] | null = null;
let modelsPromise: Promise<ModelChoice[]> | undefined;
let closeModelMenu: ((restoreFocus?: boolean) => void) | undefined;

export function invalidateModelsCache(): void {
  modelsCache = null;
  providersCache = null;
  modelsPromise = undefined;
  if (chatRefs?.modelChip.isConnected) void loadModels();
}

function loadModels(): Promise<ModelChoice[]> {
  if (!modelsPromise) {
    modelsPromise = api.get<{ models: ModelChoice[]; providers?: ProviderStatus[] }>("/api/models")
      .then((r) => {
        modelsCache = r.models;
        if (Array.isArray(r.providers)) providersCache = r.providers;
        updateModelChip();
        return r.models;
      })
      .catch(() => {
        modelsPromise = undefined;
        return modelsCache ?? [];
      });
  }
  return modelsPromise;
}

function openThreadFor(s = store.get()): ThreadView | undefined {
  if (!s.threadId || isLocalChatThread(s.threadId)) return undefined;
  return s.threads.find((t) => t.id === s.threadId)
    ?? (s.conversation?.thread.id === s.threadId ? s.conversation.thread : undefined);
}

function activeModel(bot: BotStatus, s = store.get()): ModelValue {
  const thread = openThreadFor(s);
  if (thread?.model) return thread.model;
  if (s.draftModel) {
    if (s.draftModel.provider && (s.draftModel.model || s.draftModel.provider !== bot.model?.provider)) {
      return { ...s.draftModel };
    }
    return { ...bot.model, ...s.draftModel };
  }
  return { ...bot.model };
}

function resolveModelEntry(m: ModelValue, list: ModelChoice[]): ModelChoice | undefined {
  if (m.model) {
    const exact = list.find((c) => (!m.provider || c.provider === m.provider) && c.model === m.model);
    if (exact) return exact;
  }
  if (m.provider) {
    return list.find((c) => c.provider === m.provider && c.isDefault) ?? list.find((c) => c.provider === m.provider);
  }
  return undefined;
}

function compactModelLabel(raw: string): string {
  return raw
    .replace(/^(?:Claude|OpenAI|Google)\s+/i, "")
    .replace(/\s*\(demo\)\s*$/i, "")
    .trim() || raw;
}

function formatModelSummary(bot: BotStatus, s = store.get()): { chipLabel: string; fullTitle: string; ariaLabel: string } {
  const m = activeModel(bot, s);
  const entry = resolveModelEntry(m, modelsCache ?? []);
  const modelLabel = entry?.label ?? m.model ?? (PROVIDER_SHORT[m.provider ?? ""] ?? m.provider ?? "Claude");
  const shortLabel = compactModelLabel(modelLabel);
  const effortEntry = m.thinking ? entry?.efforts.find((e) => e.id === m.thinking) : undefined;
  const effortLabel = m.thinking ? formatEffort(m.thinking, effortEntry?.label) : "";
  const chipLabel = effortLabel ? `${shortLabel} · ${effortLabel}` : shortLabel;
  const fullTitle = effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel;
  const ariaLabel = effortLabel ? `Model: ${modelLabel}, ${effortLabel} effort. Change` : `Model: ${modelLabel}. Change`;
  return { chipLabel, fullTitle, ariaLabel };
}

function updateModelChip(): void {
  if (!chatRefs || !chatRefs.modelChip.isConnected) return;
  const s = store.get();
  const bot = botById(s.botId);
  if (!bot || chatRefs.botId !== bot.id) return;
  const { chipLabel, fullTitle, ariaLabel } = formatModelSummary(bot, s);
  chatRefs.modelChipText.textContent = chipLabel;
  chatRefs.modelChip.title = fullTitle;
  chatRefs.modelChip.setAttribute("aria-label", ariaLabel);
}

function pickEffort(efforts: { id: string; label: string }[], current?: string): string | undefined {
  if (!efforts.length) return undefined;
  if (current && efforts.some((e) => e.id === current)) return current;
  if (efforts.some((e) => e.id === "medium")) return "medium";
  return undefined;
}

const modelSaves = new ModelSaveQueue();

function modelMenu(bot: BotStatus, composer: HTMLElement, chip: HTMLButtonElement, returnFocusEl: HTMLElement = chip): void {
  if (closeModelMenu) {
    closeModelMenu(true);
    return;
  }
  const s0 = store.get();
  const roomsTeam = roomsEnabled("team");
  const hasThread = Boolean(openThreadFor(s0));
  const canEditDefaults = canEditSharedBotSettings(s0.user);
  const describeScope = roomsTeam || !canEditDefaults;
  const working = (s: typeof s0) => openThreadFor(s)?.state === "working"
    || (s.conversation?.thread.id === s.threadId && s.conversation?.thread.state === "working");
  const scopeFor = (threadWorking: boolean) => modelScopePresentation({
    botName: bot.name, hasOpenThread: hasThread, threadWorking, canEditDefaults, userCount: s0.users.length,
  });
  let scopeInfo = scopeFor(working(s0));
  const titleText = describeScope
    ? scopeInfo.currentScopeTitle
    : (hasThread ? "Model for this conversation" : "Model for the next conversation");
  const initial = activeModel(bot, s0);
  let state: ModelValue = { ...initial };
  let models: ModelChoice[] = modelsCache ?? [];
  let closed = false;

  const sheet = isMobile();
  const scrim = sheet ? h("div", { class: "scrim" }) : null;
  const heading = h("h3", { tabindex: -1 }, titleText);
  const scopeBanner = h("p", { class: "rooms-model-scope-note", role: "status" });
  const providerWrap = h("div", null);
  const providerStatusWrap = h("div", { class: "rooms-provider-status-wrap" });
  const modelWrap = h("div", null);
  const effortWrap = h("div", null);

  const queueKey = JSON.stringify([s0.vault?.id, s0.user?.id, bot.id]);
  const sameReader = () => {
    const s = store.get();
    return !!s.user && s.user.id === s0.user?.id && s.user.role === s0.user.role && s.vault?.id === s0.vault?.id;
  };
  // Reopening during a save can otherwise offer a stale value as the default.
  const earlierSave = modelSaves.pending(queueKey);
  let waitingForEarlier = Boolean(earlierSave);
  let pending = 0;
  const showSaving = (): void => {
    const busy = waitingForEarlier || pending > 0;
    pop.setAttribute("aria-busy", String(busy));
    scopeBanner.textContent = busy && scopeInfo.canChangeCurrent ? "Saving model…" : scopeInfo.currentScopeNote;
  };
  const schedule = (write: () => Promise<void>): void => {
    pending++;
    showSaving();
    void modelSaves.run(queueKey, async () => {
      if (sameReader()) await write();
    }).catch(fail).finally(() => {
      pending--;
      if (!closed) showSaving();
    });
  };

  // Capture the opt-in at the gesture, never when a model response arrives.
  // The same queue keeps a default behind its corresponding conversation save.
  let confirmed = { ...initial };
  let selection = { accepted: true };
  const saveAgentDefault = (): void => {
    if (!canEditDefaults || !scopeInfo.canChangeCurrent) return;
    const selected = selection;
    const choice = { ...state };
    schedule(async () => {
      if (!selected.accepted || !canEditSharedBotSettings(store.get().user)) return;
      const m: Record<string, string> = {};
      if (choice.provider) m.provider = choice.provider;
      if (choice.model) m.model = choice.model;
      if (choice.thinking) m.thinking = choice.thinking;
      try {
        const data = await api.patch<BotDetail>(`/api/bots/${bot.id}`, { model: Object.keys(m).length ? m : null });
        if (!sameReader()) return;
        detailCache = { id: bot.id, data };
        await loadState();
      } catch (err) {
        if (selection === selected) alsoInput.checked = false;
        throw err;
      }
    });
  };

  const alsoInput = h("input", {
    type: "checkbox",
    onchange: () => {
      if (alsoInput.checked) saveAgentDefault();
    },
  }) as HTMLInputElement;

  const alsoFooter = describeScope
    ? h("div", { class: "also-foot rooms-model-defaults" },
        h("div", { class: "lbl" }, scopeInfo.defaultsTitle),
        scopeInfo.canEditDefaults
          ? h("label", { class: "also" }, alsoInput, h("span", null, `Also use for new conversations with ${bot.name}`))
          : null,
        h("div", { class: "note" }, scopeInfo.defaultsNote))
    : h("div", { class: "also-foot" },
        h("label", { class: "also" }, alsoInput, h("span", null, `Also use for new conversations with ${bot.name}`)),
        h("div", { class: "note" }, "This conversation changes from your next message."));

  const pop = h("div", { class: "pop model-pop", role: "dialog", "aria-label": titleText },
    heading,
    scopeBanner,
    providerWrap,
    providerStatusWrap,
    modelWrap,
    effortWrap,
    alsoFooter);

  const applyChoice = (next: ModelValue, prev: ModelValue): void => {
    if (!scopeInfo.canChangeCurrent) return;
    const current = store.get();
    if (current.botId !== s0.botId || current.threadId !== s0.threadId) {
      close(false);
      return;
    }
    state = next;
    const thread = openThreadFor();
    if (thread) {
      if (thread.state === "working" || (current.conversation?.thread.id === thread.id && current.conversation.thread.state === "working")) {
        state = prev;
        if (!closed) renderControls(false);
        return;
      }
      const selected = { accepted: false };
      selection = selected;
      schedule(async () => {
        selected.accepted = await setThreadModel(thread.id, next, bot.id);
        if (selected.accepted) {
          confirmed = { ...next };
        } else if (selection === selected && !closed) {
          state = { ...confirmed };
          selection = { accepted: true };
          alsoInput.checked = false;
          renderControls(false);
        }
      });
    } else {
      store.set({ draftModel: next });
      selection = { accepted: true };
      confirmed = { ...next };
    }
    if (alsoInput.checked) saveAgentDefault();
  };

  const renderEfforts = (providerModels: ModelChoice[]): void => {
    const chosen = providerModels.find((m) => m.model === state.model)
      ?? providerModels.find((m) => m.isDefault)
      ?? providerModels[0];
    const efforts = chosen?.efforts ?? [];
    effortWrap.classList.toggle("hidden", efforts.length === 0);
    if (!efforts.length) { replace(effortWrap); return; }
    const locked = waitingForEarlier || !scopeInfo.canChangeCurrent;
    const effortItems = efforts.map((e) => ({
      value: e.id,
      el: h("button", { class: "chip", disabled: locked }, formatEffort(e.id, e.label)) as HTMLButtonElement,
    }));
    wireRadioGroup(effortItems, state.thinking ?? "", (val) => {
      if (locked || val === state.thinking) return;
      const prev = { ...state };
      const next: ModelValue = {
        ...(state.provider ? { provider: state.provider } : {}),
        ...(state.model ? { model: state.model } : {}),
        thinking: val,
      };
      applyChoice(next, prev);
    });
    replace(effortWrap,
      h("div", { class: "lbl" }, "Effort"),
      h("div", { class: "effort", role: "radiogroup", "aria-label": "Effort" }, effortItems.map((i) => i.el)));
  };

  const renderModelsAndEfforts = (): void => {
    const provider = state.provider || "claude";
    const list = models.filter((m) => m.provider === provider);
    const activeId = state.model ?? list.find((m) => m.isDefault)?.model ?? list[0]?.model ?? "";
    const locked = waitingForEarlier || !scopeInfo.canChangeCurrent;
    const modelItems = list.map((m) => {
      const selected = m.model === activeId;
      const tick = h("span", { class: "tick", "aria-hidden": "true" }, selected ? icon("check", 16) : null);
      const el = h("button", { class: ["opt", selected && "on"], disabled: locked }, tick, h("span", null, m.label)) as HTMLButtonElement;
      return { value: m.model, el, tick, choice: m };
    });
    const syncVisuals = (val: string): void => {
      for (const item of modelItems) {
        const on = item.value === val;
        item.el.classList.toggle("on", on);
        replace(item.tick, on ? icon("check", 16) : null);
      }
    };
    wireRadioGroup(modelItems, activeId, (val) => {
      if (locked || val === state.model) return;
      const prev = { ...state };
      const picked = list.find((m) => m.model === val);
      const effort = pickEffort(picked?.efforts ?? [], state.thinking);
      const next: ModelValue = {
        provider,
        model: val,
        ...(effort ? { thinking: effort } : {}),
      };
      syncVisuals(val);
      state = next;
      renderEfforts(list);
      applyChoice(next, prev);
    });
    replace(modelWrap,
      h("div", { class: "lbl" }, "Model"),
      h("div", { class: "models", role: "radiogroup", "aria-label": "Model" },
        modelItems.length ? modelItems.map((i) => i.el) : skeletonLines(["68%", "84%", "56%"], { compact: true, label: "Loading models" })));
    renderEfforts(list);
  };

  const renderControls = (focusFirst: boolean): void => {
    const rawProviders = providersCache ?? store.get().engine?.providers ?? [];
    const availability = roomsTeam ? resolveProviderAvailability(rawProviders, models) : [];
    const ready = rawProviders.filter((p) => p.ready).map((p) => p.provider);
    const providers = ready.length ? ready : [...new Set(models.map((m) => m.provider))];
    const activeProvider = state.provider && providers.includes(state.provider)
      ? state.provider
      : state.provider || providers[0] || "claude";
    if (!state.provider) state.provider = activeProvider;
    const locked = waitingForEarlier || !scopeInfo.canChangeCurrent;
    showSaving();
    scopeBanner.classList.toggle("is-locked", locked);
    scopeBanner.classList.toggle("hidden", !locked && !describeScope);
    alsoInput.disabled = locked;
    if (locked) alsoInput.checked = false;
    const providerItems = providers.map((p) => ({
      value: p,
      el: h("button", { dataset: { tap: "extended" }, disabled: locked }, PROVIDER_SHORT[p] ?? p) as HTMLButtonElement,
    }));
    providerWrap.classList.toggle("hidden", providerItems.length === 0);
    if (providerItems.length) {
      wireRadioGroup(providerItems, activeProvider, (val) => {
        if (locked || val === state.provider) return;
        const prev = { ...state };
        const list = models.filter((m) => m.provider === val);
        const defModel = list.find((m) => m.isDefault) ?? list[0];
        const effort = pickEffort(defModel?.efforts ?? [], state.thinking);
        const next: ModelValue = {
          provider: val,
          ...(defModel ? { model: defModel.model } : {}),
          ...(effort ? { thinking: effort } : {}),
        };
        state = next;
        renderModelsAndEfforts();
        applyChoice(next, prev);
      });
      replace(providerWrap,
        h("div", { class: "lbl" }, "Provider"),
        h("div", { class: "seg", role: "radiogroup", "aria-label": "Provider" }, providerItems.map((i) => i.el)));
    } else {
      replace(providerWrap);
    }
    if (roomsTeam) {
      const notes = renderProviderAvailability(availability);
      replace(providerStatusWrap, notes);
      providerStatusWrap.classList.toggle("hidden", !notes);
    } else {
      providerStatusWrap.classList.add("hidden");
    }
    renderModelsAndEfforts();
    if (focusFirst) {
      const target = pop.querySelector<HTMLElement>('[role="radio"]:not([disabled])[tabindex="0"], button:not([disabled]), input:not([disabled])');
      (target ?? heading).focus({ preventScroll: true });
    }
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };
  const onDown = (e: PointerEvent): void => {
    const target = e.target as Node | null;
    if (!target || pop.contains(target) || chip.contains(target)) return;
    close(true);
  };
  let outsideTimer: number | undefined;
  if (!sheet) {
    outsideTimer = window.setTimeout(() => document.addEventListener("pointerdown", onDown, true), 0);
  }
  if (scrim) scrim.addEventListener("click", () => close(true));
  document.addEventListener("keydown", onKey, true);

  // Keep the dialog and scrim mounted when this turn starts or finishes. A
  // different conversation or role still invalidates the entire picker.
  const unsubscribe = store.on(["user", "threadId", "conversation", "threads"], (s) => {
    if (s.user?.id !== s0.user?.id || s.user?.role !== s0.user?.role || s.threadId !== s0.threadId) {
      close(s.threadId === s0.threadId);
      return;
    }
    const locked = working(s);
    if (closed || locked === !scopeInfo.canChangeCurrent) return;
    scopeInfo = scopeFor(locked);
    state = { ...activeModel(bot, s) };
    confirmed = { ...state };
    selection = { accepted: true };
    renderControls(pop.contains(document.activeElement));
  });
  function close(restoreFocus = true): void {
    if (closed) return;
    closed = true;
    unsubscribe();
    clearTimeout(outsideTimer);
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    scrim?.remove();
    pop.remove();
    chip.setAttribute("aria-expanded", "false");
    closeModelMenu = undefined;
    if (restoreFocus && returnFocusEl.isConnected && getComputedStyle(returnFocusEl).display !== "none") {
      returnFocusEl.focus();
    } else if (restoreFocus && chatRefs?.input.isConnected) {
      chatRefs.input.focus();
    }
  }

  closeModelMenu = close;
  chip.setAttribute("aria-expanded", "true");
  if (scrim) {
    document.body.append(scrim, pop);
    if (isPhoneChat(s0)) {
      const anchor = returnFocusEl.getBoundingClientRect();
      placeOverlayInDuo(pop, { x: 0, y: anchor.top - 6, anchorX: anchor.left + anchor.width / 2, preferAbove: true });
    }
  } else {
    composer.appendChild(pop);
  }
  renderControls(true);

  void earlierSave?.then(() => {
    if (closed || !sameReader()) return;
    waitingForEarlier = false;
    state = { ...activeModel(botById(bot.id) ?? bot) };
    confirmed = { ...state };
    renderControls(pop.contains(document.activeElement));
  });

  if (!modelsCache) {
    void loadModels().then((loaded) => {
      if (closed) return;
      models = loaded;
      renderControls(false);
    });
  }
}

function insertMentionAt(input: HTMLTextAreaElement): void {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const at = before && !/\s$/.test(before) ? " @" : "@";
  input.value = before + at + input.value.slice(pos);
  input.focus();
  input.setSelectionRange(pos + at.length, pos + at.length);
  input.dispatchEvent(new Event("input"));
}

function chatView(bot: BotStatus): Node {
  lastRenderedThreadId = null;
  clearThreadChoiceRest();
  const phoneChat = isPhoneChat();
  const threadBody = h("div", { class: "thread-body" });
  const thread = h("div", { class: "thread", role: "log", "aria-live": "off" }, threadBody);
  const srStatus = h("div", { class: "sr-only", "aria-live": "polite" });
  const jumpBtn = h("button", {
    type: "button",
    class: "jump-latest is-hidden",
    "aria-label": "Jump to latest message",
    "aria-hidden": "true",
    dataset: { tap: "extended" },
  }, icon("chevronDown", 14), h("span", null, "Jump to latest")) as HTMLButtonElement;
  jumpBtn.inert = true;
  const ctxChips = h("div", { class: "ctx-chips" });
  const attChips = h("div", { class: "att-chips hidden" });
  const audienceEl = h("div", { class: "rooms-audience hidden", role: "status", "aria-live": "polite" });
  let pendingAttachments: ChatAttachment[] = [];
  let uploadingAttachments = 0;
  const roomsPhone = phoneChat && roomsEnabled("team") && store.get().duo.mode === "none";
  const input = h("textarea", { rows: 1, placeholder: `Message ${bot.name}`, "aria-label": `Message ${bot.name}` }) as HTMLTextAreaElement;
  let sendBtnMode: "send" | "stop" = "send";
  const stopCurrentConversation = (btn: HTMLButtonElement): void => {
    const curBot = botById(bot.id) ?? bot;
    if (roomsEnabled("team")) {
      const s = store.get();
      const openConv = s.conversation?.thread.id === s.threadId ? s.conversation.thread : openThreadFor(s);
      if (openConv && openConv.state === "working" && !isLocalChatThread(openConv.id)) {
        void stopConversationThread(openConv.id, curBot);
        return;
      }
      return;
    }
    void withButtonLoading(btn, () => stopBot(curBot), "");
  };
  const stopBtnLabel = h("span", null, "Stop");
  const stopBtn = phoneChat || roomsEnabled("team")
    ? null
    : h("button", {
        class: "composer-stop hidden",
        type: "button",
        title: "Stop",
        "aria-label": "Stop",
        dataset: { tap: "extended" },
        onclick: () => stopCurrentConversation(stopBtn!),
      }, icon("stop", 12), stopBtnLabel) as HTMLButtonElement;
  const sendBtn = h("button", {
    class: "send-btn",
    type: "button",
    title: phoneChat ? "Send" : "Send (Enter)",
    "aria-label": "Send",
    dataset: { tap: "extended" },
    disabled: true,
  }, icon("send", 15)) as HTMLButtonElement;
  const modelChipText = h("span", null);
  const modelChip = h("button", {
    class: "chip model-chip",
    type: "button",
    dataset: { tap: "extended" },
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    onclick: () => modelMenu(botById(bot.id) ?? bot, composer, modelChip),
  }, h("span", { class: "model-ico", "aria-hidden": "true" }, icon("sparkle", 16)), modelChipText) as HTMLButtonElement;
  const pickChatFiles = (): void => {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.multiple = true;
    picker.accept = "image/*,.pdf,.md,.markdown,.org,.txt,.csv,.json,.mp3,.m4a,.wav,.ogg,.webm";
    picker.style.display = "none";
    document.body.appendChild(picker);
    picker.onchange = () => {
      const files = Array.from(picker.files ?? []);
      picker.remove();
      if (files.length) void attachChatFiles(files);
    };
    picker.oncancel = () => picker.remove();
    picker.click();
  };
  const renderAttChips = (): void => {
    const nodes: Node[] = pendingAttachments.map((att) => {
      const isImg = att.mime.startsWith("image/");
      const src = att.url ?? `/api/chat/attachments/${att.id}`;
      return h("span", { class: ["att-chip", isImg && "is-image"] },
        isImg ? h("img", { src, alt: att.name, class: "att-thumb" }) : icon("paperclip", 12),
        h("span", { class: "att-name", title: att.name }, att.name),
        h("button", {
          type: "button",
          class: "att-remove",
          "aria-label": `Remove ${att.name}`,
          onclick: () => {
            pendingAttachments = pendingAttachments.filter((x) => x.id !== att.id);
            renderAttChips();
            syncSendButton();
          },
        }, icon("x", 11)));
    });
    if (uploadingAttachments > 0) {
      nodes.push(h("span", { class: "att-chip is-uploading" },
        h("span", { class: "spinner", "aria-hidden": "true" }),
        h("span", null, "Uploading…")));
    }
    replace(attChips, nodes);
    attChips.classList.toggle("hidden", nodes.length === 0);
    if (phoneChat) grow();
  };
  const attachChatFiles = async (incoming: FileList | File[]): Promise<void> => {
    const list = Array.from(incoming);
    if (!list.length) return;
    const remaining = Math.max(0, 6 - pendingAttachments.length);
    if (remaining === 0) {
      toast("At most 6 attachments per message.", { error: true });
      return;
    }
    const batch = list.slice(0, remaining);
    for (const file of batch) {
      if (file.size > 10 * 1024 * 1024) {
        toast(`${file.name} is larger than 10 MB.`, { error: true });
        continue;
      }
      const extFromType = file.type === "image/png" ? ".png"
        : file.type === "image/jpeg" ? ".jpg"
        : file.type === "image/webp" ? ".webp"
        : file.type === "image/gif" ? ".gif" : "";
      const name = file.name && file.name !== "image.png" ? file.name : (file.name || `pasted${extFromType || ".png"}`);
      uploadingAttachments++;
      renderAttChips();
      syncSendButton();
      try {
        const res = await api.upload<ChatAttachment>(`/api/chat/attachments?name=${q(name)}`, file);
        if (!pendingAttachments.some((x) => x.id === res.id)) {
          pendingAttachments = [...pendingAttachments, res];
        }
      } catch (err) {
        fail(err);
      } finally {
        uploadingAttachments = Math.max(0, uploadingAttachments - 1);
        renderAttChips();
        syncSendButton();
      }
    }
  };
  const composerAdd = phoneChat
    ? h("button", {
        class: "composer-add",
        type: "button",
        title: "Add",
        "aria-label": "Add",
        "aria-haspopup": "menu",
        onclick: () => {
          const s = store.get();
          const curBot = botById(bot.id) ?? bot;
          const isSpaceCtx = levelFor(s.route, s.page, s.bots)?.level === "space";
          const { chipLabel } = formatModelSummary(curBot, s);
          const r = composerAdd!.getBoundingClientRect();
          openMenu([
            { label: "Attach image or file…", icon: "paperclip", run: () => pickChatFiles() },
            ...(s.page
              ? [{
                  label: isSpaceCtx ? "This space" : "This page",
                  checked: !dropPage,
                  icon: !dropPage ? "check" : undefined,
                  run: () => { dropPage = !dropPage; updateContextChips(); },
                }]
              : []),
            { label: "Mention an agent…", icon: "at", run: () => insertMentionAt(input) },
            { label: `Model: ${chipLabel}`, icon: "sparkle", run: () => modelMenu(curBot, composer, modelChip, composerAdd!) },
          ], { x: r.left, y: r.top - 6, anchorX: r.left + r.width / 2, preferAbove: true });
        },
      }, icon("plus", 18)) as HTMLButtonElement
    : null;
  // Keep the input and its controls mounted while the software keyboard
  // comes and goes. The compact layout only changes the grid positions.
  const phoneCompose = roomsPhone
    ? h("div", { class: "composer-row room-compose" }, input, composerAdd, modelChip, sendBtn)
    : null;
  const attachBtn = phoneChat
    ? null
    : h("button", {
        class: "mention-btn attach-btn", type: "button", title: "Attach image or file", "aria-label": "Attach image or file",
        dataset: { tap: "extended" },
        onclick: () => pickChatFiles(),
      }, icon("paperclip", 16));
  // @ is how a message reaches another agent too; the button makes that findable.
  const mentionBtn = phoneChat
    ? null
    : h("button", {
        class: "mention-btn", type: "button", title: "Mention another agent (@)", "aria-label": "Mention another agent",
        dataset: { tap: "extended" },
        onclick: () => insertMentionAt(input),
      }, icon("at", 16));
  const mentions = h("div", { class: "menu mention-list hidden", role: "listbox" });
  const grow = (): void => {
    if (!phoneChat) {
      input.style.height = "auto";
      input.style.height = `${Math.min(180, input.scrollHeight)}px`;
      return;
    }
    const cs = getComputedStyle(input);
    const lineH = parseFloat(cs.lineHeight) || 21.6;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const borderY = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const oneLineH = 44;
    const fiveLineH = Math.ceil(lineH * 5 + padY + borderY);
    let maxH = fiveLineH;
    const paneEl = composer.closest<HTMLElement>(".bot-pane");
    if (paneEl && paneEl.clientHeight > 0) {
      const paneH = paneEl.clientHeight;
      const headEl = paneEl.querySelector<HTMLElement>(".bot-head:not(.hidden)");
      const handleEl = paneEl.querySelector<HTMLElement>(".sheet-handle");
      const alertBanner = paneEl.querySelector<HTMLElement>(".bot-alert");
      const compCs = getComputedStyle(composer);
      const compPadY = (parseFloat(compCs.paddingTop) || 0) + (parseFloat(compCs.paddingBottom) || 0);
      const chipsH = ctxChips.classList.contains("hidden")
        ? 0
        : ctxChips.offsetHeight + (parseFloat(getComputedStyle(ctxChips).marginBottom) || 0);
      const modelH = getComputedStyle(modelChip).display === "none" ? 0 : modelChip.offsetHeight;
      const handleH = handleEl && getComputedStyle(handleEl).display !== "none" ? handleEl.offsetHeight : 0;
      const headH = headEl ? headEl.offsetHeight : 0;
      const alertH = alertBanner ? alertBanner.offsetHeight : 0;
      const infoH = phoneCompose
        ? Math.max(0, (phoneCompose.parentElement?.offsetHeight ?? 0) - input.offsetHeight)
        : chipsH + modelH;
      const chromeH = handleH + headH + alertH + compPadY + infoH;
      const minThreadH = paneH >= 220 ? 56 : 0;
      const roomCap = Math.max(oneLineH, Math.floor(paneH - chromeH - minThreadH));
      maxH = Math.min(fiveLineH, roomCap);
    }
    input.style.minHeight = "0px";
    input.style.height = "0px";
    const contentH = Math.ceil(input.scrollHeight + borderY);
    input.style.minHeight = "";
    const targetH = Math.max(oneLineH, Math.min(maxH, contentH));
    input.style.height = `${targetH}px`;
    input.style.overflowY = contentH > maxH ? "auto" : "hidden";
    if (paneEl?.classList.contains("kb-tight") && paneEl.scrollHeight > paneEl.clientHeight) {
      paneEl.scrollTop = paneEl.scrollHeight;
    }
  };
  const updateAudience = (): void => {
    if (!roomsEnabled("team")) {
      audienceEl.classList.add("hidden");
      if (audienceEl.textContent) audienceEl.textContent = "";
      return;
    }
    const s = store.get();
    const mentioned = extractMentionedBots(input.value, s.bots, bot.id);
    const text = composerAudienceNote(mentioned.map((b) => b.name), s.users.length);
    if (!text) {
      audienceEl.classList.add("hidden");
      if (audienceEl.textContent) audienceEl.textContent = "";
      return;
    }
    if (audienceEl.textContent !== text) audienceEl.textContent = text;
    audienceEl.classList.remove("hidden");
  };
  const syncSendButton = (): void => {
    const s = store.get();
    const curBot = botById(bot.id) ?? bot;
    const conv = s.conversation?.thread.id === s.threadId
      ? s.conversation
      : null;
    const roomsTeam = roomsEnabled("team");
    const openConvId = conv?.thread.id ?? (s.threadId && !isLocalChatThread(s.threadId) ? s.threadId : null);
    const working = roomsTeam
      ? conv?.thread.state === "working"
      : (curBot.state === "working" || conv?.thread.state === "working");
    const stopping = roomsTeam && working && stopTracker.isStopping(openConvId);
    const hasText = Boolean(input.value.trim()) || pendingAttachments.length > 0;
    if (stopBtn) {
      stopBtn.classList.toggle("hidden", !working);
    }
    // In Rooms the labelled control on the active turn stops that run. Keep
    // Send in one place so deleting the last character never turns it into Stop.
    const nextMode: "send" | "stop" = !roomsTeam && phoneChat && working && !hasText ? "stop" : "send";
    if (nextMode !== sendBtnMode) {
      sendBtnMode = nextMode;
      replace(sendBtn, nextMode === "stop" ? icon("stop", 14) : icon("send", 15));
    }
    sendBtn.classList.toggle("is-stop", nextMode === "stop");
    if (nextMode === "stop") {
      sendBtn.disabled = stopping;
      sendBtn.title = stopping ? "Stopping…" : (roomsTeam ? "Stop this conversation" : "Stop");
      sendBtn.setAttribute("aria-label", stopping ? "Stopping…" : (roomsTeam ? "Stop this conversation" : "Stop"));
    } else {
      sendBtn.disabled = !hasText || uploadingAttachments > 0;
      sendBtn.title = !phoneChat && hasFinePointer() ? "Send (Enter)" : "Send";
      sendBtn.setAttribute("aria-label", "Send");
    }
  };
  const updateContextChips = (): void => {
    if (!composer.isConnected && chatRefs?.input !== input) return;
    // Focus and keyboard geometry can change on pointerdown, before the click runs.
    if (phoneChat && threadRedrawHold.defer(updateContextChips, "chips",
      () => chatRefs?.input === input && composer.isConnected)) return;
    const s = store.get();
    const decision = shouldShowComposerChips({
      phoneForm: phoneChat,
      hasPage: Boolean(s.page),
      pageAttached: !dropPage,
      hasSelection: Boolean(s.selection),
      selectionAttached: !dropSelection,
      inputFocused: document.activeElement === input,
      hasText: Boolean(input.value.trim()),
    });
    const chips: Node[] = [];
    const isSpaceCtx = levelFor(s.route, s.page, s.bots)?.level === "space";
    if (decision.showPageChip && s.page) {
      chips.push(h("span", { class: "ctx-chip" },
        icon(isSpaceCtx ? "app" : "file", 12),
        h("span", null, isSpaceCtx ? "Space" : s.page.path.split("/").pop()!),
        h("button", {
          type: "button",
          "aria-label": "Remove page from context",
          dataset: { tap: "extended" },
          onmousedown: (e: MouseEvent) => e.preventDefault(),
          onclick: () => { dropPage = true; updateContextChips(); },
        }, icon("x", 11))));
    } else if (decision.showAddPageChip && s.page) {
      chips.push(h("button", {
        type: "button",
        class: "chip",
        dataset: { tap: "extended" },
        onclick: () => { dropPage = false; updateContextChips(); },
      }, "+ page"));
    }
    if (decision.showSelectionChip && s.selection) {
      chips.push(h("span", { class: "ctx-chip" },
        icon("highlighter", 12),
        h("span", null, `"${s.selection.text.slice(0, 40)}${s.selection.text.length > 40 ? "…" : ""}"`),
        h("button", {
          type: "button",
          "aria-label": "Remove selection from context",
          dataset: { tap: "extended" },
          onmousedown: (e: MouseEvent) => e.preventDefault(),
          onclick: () => { dropSelection = true; updateContextChips(); },
        }, icon("x", 11))));
    }
    replace(ctxChips, chips);
    ctxChips.classList.toggle("hidden", !decision.showBar || chips.length === 0);
    if (phoneChat) grow();
  };
  let draftThread = store.get().threadId;
  const initialDraft = chatDrafts.read(bot.id, draftThread);
  input.value = initialDraft.text;
  input.setSelectionRange(initialDraft.selectionStart, initialDraft.selectionEnd);

  const saveDraft = (startIfLoading = false): void => {
    const s = store.get();
    if (chatRefs?.input !== input || s.botId !== bot.id || s.threadId !== draftThread) return;
    if (!draftThread && startIfLoading && input.value) draftThread = newConversation();
    if (!draftThread) return;
    chatDrafts.save(bot.id, draftThread, {
      text: input.value,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
    });
  };

  const syncDraft = (adopting = false): void => {
    const s = store.get();
    const nextThread = s.threadId;
    const isAdopting = adopting
      || Boolean(s.chatThreadAdoption?.saved === nextThread && draftThread === s.chatThreadAdoption?.local);
    const draft = chatDrafts.read(bot.id, nextThread);
    if (isAdopting && input.value === draft.text) {
      draftThread = nextThread;
      saveDraft();
      return;
    }
    if (nextThread === draftThread && input.value === draft.text) return;
    if (nextThread !== draftThread) mentions.classList.add("hidden");
    draftThread = nextThread;
    input.value = draft.text;
    input.setSelectionRange(draft.selectionStart, draft.selectionEnd);
    if (phoneChat || draft.text) grow();
    else input.style.removeProperty("height");
    updateAudience();
  };

  const send = async (): Promise<void> => {
    if (uploadingAttachments > 0) return;
    const draftText = input.value;
    const text = draftText.trim();
    const attached = [...pendingAttachments];
    if (!text && !attached.length) return;
    const s = store.get();
    const context = {
      ...(s.page && !dropPage ? { path: s.page.path } : {}),
      ...(s.selection && !dropSelection ? { selection: s.selection.text } : {}),
      ...(attached.length ? { attachment_ids: attached.map((a) => a.id) } : {}),
    };
    input.value = "";
    pendingAttachments = [];
    renderAttChips();
    saveDraft();
    grow();
    dropSelection = false;
    syncSendButton();
    updateContextChips();
    updateAudience();
    markUserSent();
    try {
      await sendMessage(
        bot.id,
        text,
        Object.keys(context).length ? context : undefined,
        { draftText, ...(attached.length ? { attachments: attached } : {}) },
      );
    } catch (err) {
      if (attached.length) {
        pendingAttachments = [...attached, ...pendingAttachments].slice(0, 6);
        renderAttChips();
        syncSendButton();
      }
      fail(err);
    }
  };
  input.addEventListener("paste", (e: ClipboardEvent) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    for (const item of Array.from(dt.items ?? [])) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    void attachChatFiles(files);
  });
  input.addEventListener("input", () => {
    saveDraft(true);
    grow();
    syncSendButton();
    updateAudience();
    if (phoneChat) updateContextChips();
    const m = MENTION_TRIGGER_RE.exec(input.value.slice(0, input.selectionStart ?? input.value.length));
    if (m) showMentions(mentions, input, m[1]!);
    else mentions.classList.add("hidden");
  });
  input.addEventListener("keyup", () => saveDraft());
  input.addEventListener("mouseup", () => saveDraft());
  input.addEventListener("select", () => saveDraft());
  input.addEventListener("selectionchange", () => saveDraft());
  input.addEventListener("blur", (e: FocusEvent) => {
    saveDraft();
    if (phoneChat) {
      if (ctxChips.contains(e.relatedTarget as Node | null)) return;
      updateContextChips();
    }
  });
  if (phoneChat) {
    input.addEventListener("focus", () => updateContextChips());
  }
  input.addEventListener("keydown", (e) => {
    const mentionsOpen = !mentions.classList.contains("hidden");
    if (mentionsOpen && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End")) {
      const opts = [...mentions.querySelectorAll<HTMLButtonElement>("button.mention-opt")];
      if (opts.length > 0) {
        e.preventDefault();
        const cur = opts.findIndex((b) => b.classList.contains("active"));
        const nextIdx = e.key === "Home" ? 0
          : e.key === "End" ? opts.length - 1
          : e.key === "ArrowDown" ? (cur < 0 ? 0 : (cur + 1) % opts.length)
          : (cur <= 0 ? opts.length - 1 : cur - 1);
        for (let i = 0; i < opts.length; i++) {
          const on = i === nextIdx;
          opts[i]!.classList.toggle("active", on);
          opts[i]!.setAttribute("aria-selected", on ? "true" : "false");
        }
        opts[nextIdx]?.scrollIntoView({ block: "nearest" });
        return;
      }
    }
    if (e.key === "Enter") {
      const action = chatComposerEnterAction({
        key: e.key,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        hasFinePointer: hasFinePointer(),
        mentionsOpen,
      });
      if (action === "pick-mention") {
        e.preventDefault();
        const pick = mentions.querySelector<HTMLButtonElement>("button.mention-opt.active")
          ?? mentions.querySelector<HTMLButtonElement>("button");
        pick?.click();
        return;
      }
      if (action === "send") {
        e.preventDefault();
        void send();
        return;
      }
    }
    if (e.key === "Escape" && mentionsOpen) {
      e.stopPropagation();
      mentions.classList.add("hidden");
    }
  });
  sendBtn.addEventListener("click", () => {
    if (sendBtnMode === "stop") {
      stopCurrentConversation(sendBtn);
      return;
    }
    void send();
  });
  const composer = phoneChat
    ? h("div", { class: "composer" }, jumpBtn, mentions,
        h("div", { class: "composer-box" },
          audienceEl,
          attChips,
          ctxChips,
          phoneCompose ?? h("div", { class: "composer-row" }, composerAdd, input, sendBtn)),
        phoneCompose ? null : modelChip)
    : h("div", { class: "composer" }, jumpBtn, mentions,
        h("div", { class: "composer-box" },
          audienceEl,
          attChips,
          ctxChips,
          h("div", { class: "composer-row" }, input),
          h("div", { class: "composer-tools" }, modelChip, h("span", { class: "grow" }), attachBtn, mentionBtn, stopBtn, sendBtn)),
        h("div", { class: "composer-hint" }, roomsEnabled("team")
          ? "Enter sends · Shift+Enter for a new line"
          : "Enter sends · Shift+Enter adds a line · Paste or drop files · @ brings in another agent"));
  let compDropDepth = 0;
  const hasDropFiles = (e: DragEvent): boolean => Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files"));
  composer.addEventListener("dragenter", (e) => {
    if (!hasDropFiles(e)) return;
    e.preventDefault();
    compDropDepth++;
    composer.classList.add("drop-target");
  });
  composer.addEventListener("dragover", (e) => {
    if (!hasDropFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    composer.classList.add("drop-target");
  });
  composer.addEventListener("dragleave", () => {
    compDropDepth = Math.max(0, compDropDepth - 1);
    if (compDropDepth === 0) composer.classList.remove("drop-target");
  });
  composer.addEventListener("drop", (e) => {
    if (!hasDropFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    compDropDepth = 0;
    composer.classList.remove("drop-target");
    if (e.dataTransfer?.files?.length) void attachChatFiles(e.dataTransfer.files);
  });
  const scroll = attachThreadScroll(thread, threadBody, jumpBtn, {
    onJump: () => { if (!phoneChat) input.focus(); },
  });
  const initState = store.get();
  chatRefs = {
    thread,
    threadBody,
    srStatus,
    scroll,
    ctxChips,
    input,
    composer,
    modelChip,
    modelChipText,
    botId: bot.id,
    phoneForm: phoneChat,
    itemsCache: new Map(),
    turn: null,
    lastBotVisualSig: botVisualSigOf(bot),
    lastContextPath: initState.page?.path ?? "",
    lastPeopleSig: peopleSigOf(initState.user, initState.users),
    lastMessagesRef: null,
    lastNotesRef: null,
    lastThreadMetaSig: "",
    lastSendAt: 0,
    wasWorking: false,
    settlingSince: undefined,
    settlingTimer: undefined,
    lastStreamText: "",
    knownBotMsgIds: new Set(),
    lastAskSig: "",
    syncHeight: grow,
    syncSendButton,
    updateChips: updateContextChips,
    updateAudience,
    saveDraft: () => saveDraft(true),
    syncDraft,
  };
  const root = h("div", { class: "bot-body" }, srStatus, thread, composer);
  updateChat();
  updateModelChip();
  updateAudience();
  if (input.value) requestAnimationFrame(() => grow());
  void loadModels();
  return root;
}

const MENTION_TRIGGER_RE = /(?:^|[\s([{"'])@([^\n@]{0,40})$/;

function showMentions(list: HTMLElement, input: HTMLTextAreaElement, prefix: string): void {
  const q = prefix.trim().toLowerCase();
  const candidates = store.get().bots
    .filter((b) => b.id !== store.get().botId && !b.archived)
    .map((b, idx) => {
      const low = b.name.toLowerCase();
      let rank = 3;
      if (!q) rank = 0;
      else if (low.startsWith(q)) rank = 0;
      else if (low.split(/[\s·/_-]+/).some((w) => w.startsWith(q))) rank = 1;
      else if (low.includes(q)) rank = 2;
      return { bot: b, rank, idx };
    })
    .filter((x) => x.rank < 3)
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.bot);
  if (!candidates.length) { list.classList.add("hidden"); return; }
  replace(list, candidates.map((b, i) => h("button", {
    type: "button",
    role: "option",
    class: ["mention-opt", i === 0 && "active"],
    "aria-selected": i === 0 ? "true" : "false",
    onmouseenter: (e: MouseEvent) => {
      const target = e.currentTarget as HTMLButtonElement;
      for (const opt of list.querySelectorAll<HTMLButtonElement>("button.mention-opt")) {
        const on = opt === target;
        opt.classList.toggle("active", on);
        opt.setAttribute("aria-selected", on ? "true" : "false");
      }
    },
    onclick: () => {
      const pos = input.selectionStart ?? input.value.length;
      const head = input.value.slice(0, pos);
      const m = MENTION_TRIGGER_RE.exec(head);
      const atOffset = m ? head.lastIndexOf("@") : -1;
      const before = atOffset >= 0 ? `${head.slice(0, atOffset)}@${b.name} ` : `${head}@${b.name} `;
      input.value = before + input.value.slice(pos);
      list.classList.add("hidden");
      input.focus();
      input.setSelectionRange(before.length, before.length);
      chatRefs?.saveDraft?.();
      chatRefs?.syncHeight?.();
      chatRefs?.syncSendButton?.();
      chatRefs?.updateChips?.();
      chatRefs?.updateAudience?.();
    },
  },
    crew(b, 22),
    h("span", { class: "mention-name", title: b.name }, b.name),
    h("span", { class: "mention-hint muted" }, "also gets this"))));
  list.classList.remove("hidden");
}

function chatSkeleton(): HTMLElement {
  return h("div", { class: "chat-skeleton", role: "status", "aria-label": "Loading conversation" },
    h("div", { class: "chat-skel-row bot" },
      h("span", { class: "chat-skel-avatar", "aria-hidden": "true" }),
      h("div", { class: "skeleton compact chat-skel-lines", "aria-hidden": "true" },
        h("div", { class: "bar", style: { width: "86%" } }),
        h("div", { class: "bar", style: { width: "62%" } }))),
    h("div", { class: "chat-skel-row mine" },
      h("div", { class: "skeleton compact chat-skel-lines", "aria-hidden": "true" },
        h("div", { class: "bar", style: { width: "100%" } }),
        h("div", { class: "bar", style: { width: "68%" } }))),
    h("div", { class: "chat-skel-row bot" },
      h("span", { class: "chat-skel-avatar", "aria-hidden": "true" }),
      h("div", { class: "skeleton compact chat-skel-lines", "aria-hidden": "true" },
        h("div", { class: "bar", style: { width: "92%" } }),
        h("div", { class: "bar", style: { width: "74%" } }),
        h("div", { class: "bar", style: { width: "48%" } }))));
}

function chatMdHooks(fromPath: string, botId?: string, streaming?: boolean) {
  return {
    resolveWiki: (t: string) => resolveWiki(t, fromPath),
    resolveVault: (href: string) => resolveRelative(href, fromPath),
    open: (path: string) => go({ view: "page", path }),
    rawUrl,
    streaming,
    onAssistantAction: async (msg: string) => {
      const targetBotId = botId ?? store.get().botId;
      const clean = msg.trim().slice(0, 2000);
      if (!targetBotId || !clean) return;
      if (store.get().botId !== targetBotId) selectBot(targetBotId);
      markUserSent();
      await sendMessage(targetBotId, clean, fromPath ? { path: fromPath } : undefined);
    },
  };
}

function messageBodySig(
  m: Message,
  prev: Message | undefined,
  notes: Note[],
  meId: string,
  contextPath: string,
  botVisualSig: string,
): string {
  const prevIsBot = prev?.role === "bot";
  const sameOwnerAuthor = Boolean(prev?.role === "owner" && !prev.notes && prev.author_id && prev.author_id === m.author_id);
  const attSig = m.attachments?.map((a) => `${a.id}:${a.name}`).join(",") ?? "";
  const hoSig = m.handoffs?.map((h) => `${h.bot_id}:${h.thread_id}:${h.bot}`).join(",") ?? "";
  const noteSig = m.notes
    ? `${m.notes.path}:${m.notes.count}:${notes.map((n) => `${n.client_key}:${n.anchor?.card ?? ""}:${n.anchor?.label ?? ""}:${n.instruction ?? ""}`).join("|")}`
    : "";
  return JSON.stringify([
    m.role, m.text, m.streaming, Boolean(m.pending), Boolean(m.plain),
    m.context ?? "", m.author_id ?? "", m.author_name ?? "",
    attSig, hoSig, noteSig, prevIsBot, sameOwnerAuthor, meId,
    m.role === "bot" ? contextPath : "", m.role === "bot" ? botVisualSig : "",
  ]);
}

function messageTrailSig(m: Message): string {
  if (m.role !== "bot" || m.streaming || !m.run) return "";
  const r = m.run;
  return `${r.run_id}|${r.status}|${r.steps}|${r.duration_ms ?? ""}|${r.tokens ?? ""}|${r.usage_status ?? ""}|${r.error_message ?? ""}`;
}

function threadMetaSigOf(conv: Conversation | null): string {
  if (!conv) return "";
  const t = conv.thread;
  const ask = t.ask ? (roomsEnabled("decisions") ? JSON.stringify(t.ask) : `${t.ask.message_id ?? ""}:${t.ask.answers.join("\0")}`) : "";
  const stopFlag = roomsEnabled("team")
    ? `|st:${stopTracker.isStopping(t.id) ? 1 : 0}:${stopTracker.stoppedInfo(t.id)?.at ?? ""}`
    : "";
  return `${t.id}|${t.state}|${t.error ?? ""}|${t.from_thread ?? ""}|${t.origin ?? ""}|${ask}${stopFlag}`;
}

function isDuplicateTurnText(
  streamText: string,
  items: readonly Message[],
  renderCount: number,
  startedAtMs: number,
): boolean {
  const clean = streamText.trim();
  if (!clean) return false;
  for (let i = renderCount - 1; i >= 0; i--) {
    const m = items[i]!;
    if (m.role !== "bot" || m.streaming) continue;
    const msgAt = Date.parse(m.at);
    if (Number.isFinite(msgAt) && Number.isFinite(startedAtMs) && msgAt < startedAtMs - 2000) break;
    const mText = m.text.trim();
    if (mText && (mText === clean || mText.startsWith(clean))) return true;
  }
  return false;
}

function buildWorkTurnData(
  bot: BotStatus,
  conv: Conversation | null,
  items: readonly Message[],
  renderCount: number,
  mergeLastStreaming: boolean,
  lastItem: Message | undefined,
  phase: Exclude<WorkPhase, "none">,
  contextPath: string,
): {
  threadId: string;
  label: string;
  startedAt?: string;
  steps: LiveWork["steps"];
  thinking: string;
  text: string;
  showAvatar: boolean;
} {
  const threadId = conv?.thread.id ?? store.get().threadId ?? `draft-${bot.id}`;
  const liveWork = conv?.live ?? null;
  const msgStreamText = mergeLastStreaming && lastItem?.text ? lastItem.text : "";
  const liveText = liveWork?.text ?? "";
  let rawText = liveText && (!msgStreamText || liveText.length >= msgStreamText.length) ? liveText : msgStreamText;
  if (!rawText && phase === "settling" && chatRefs?.lastStreamText) {
    rawText = chatRefs.lastStreamText;
  }
  const startedAt = liveWork?.startedAt;
  const startMs = Date.parse(startedAt || chatRefs?.turn?.mountedAt || "");
  if (rawText && isDuplicateTurnText(rawText, items, renderCount, startMs)) {
    rawText = "";
  }
  const botAct = conv && conv.thread.bot_id === bot.id
    ? roomsEnabled("team") ? bot.active_threads?.find((t) => t.thread_id === threadId)?.activity : bot.activity
    : undefined;
  const label = roomsEnabled("team")
    ? roomsWorkLabel(phase, liveWork, conv?.thread.activity, botAct, stopTracker.isStopping(threadId))
    : workLabel(phase, liveWork, conv?.thread.activity, botAct);
  const prevSettled = renderCount > 0 ? items[renderCount - 1] : undefined;
  const showAvatar = !prevSettled || prevSettled.role !== "bot";
  return {
    threadId,
    label,
    startedAt,
    steps: liveWork?.steps ?? [],
    thinking: roomsEnabled("team") ? "" : liveWork?.thinking?.trim() || "",
    text: phase === "sending" ? "" : rawText,
    showAvatar,
  };
}

/**
 * Fast path: patch ONLY the live-work turn in place on stream/activity updates.
 * Returns true if the update was handled entirely in place; returns false when a
 * structural reconcile is required (mounting or unmounting the turn).
 */
function patchWorkTurnOnly(allowSchedule = true): boolean {
  if (!chatRefs || !chatRefs.thread.isConnected) return true;
  const s = store.get();
  if (chatRefs.botId !== s.botId) return true;
  const bot = botById(s.botId);
  if (!bot) return true;
  const conv = s.conversation?.thread.id === s.threadId ? s.conversation : null;
  const items = conv?.messages ?? [];
  const working = conv?.thread.state === "working";
  const lastItem = items[items.length - 1];
  const mergeLastStreaming = Boolean(working && lastItem?.role === "bot" && lastItem.streaming);
  const renderCount = mergeLastStreaming ? items.length - 1 : items.length;
  const phase = workPhase({
    working,
    lastMessageRole: lastItem?.role,
    lastMessagePending: lastItem?.pending,
    lastSendAt: chatRefs.lastSendAt || undefined,
    now: Date.now(),
    wasWorking: chatRefs.wasWorking,
    hasStreamedText: Boolean(chatRefs.lastStreamText),
    newBotMessageArrived: false,
    settlingSince: chatRefs.settlingSince,
  });

  if (phase === "none") {
    if (chatRefs.turn) {
      if (allowSchedule) scheduleUpdateChat();
      return false;
    }
    return true;
  }
  if (!chatRefs.turn || chatRefs.wasWorking !== working) {
    // Structural change needed to mount the work turn or transition settling/working state.
    if (allowSchedule) scheduleUpdateChat();
    return false;
  }
  const contextPath = s.page?.path ?? "";
  const data = buildWorkTurnData(bot, conv, items, renderCount, mergeLastStreaming, lastItem, phase, contextPath);
  if (chatRefs.turn.threadId !== data.threadId) {
    if (allowSchedule) scheduleUpdateChat();
    return false;
  }
  if (data.text) chatRefs.lastStreamText = data.text;
  const roomsTeam = roomsEnabled("team");
  const canStopThread = Boolean(roomsTeam && conv && conv.thread.state === "working" && !isLocalChatThread(conv.thread.id));
  chatRefs.turn.update({
    threadId: data.threadId,
    bot,
    phase,
    label: data.label,
    startedAt: data.startedAt,
    steps: data.steps,
    thinking: data.thinking,
    text: data.text,
    showAvatar: data.showAvatar,
    renderHooks: chatMdHooks(contextPath, bot.id, true),
    ...(canStopThread
      ? {
          stopping: stopTracker.isStopping(conv!.thread.id),
          onStop: () => void stopConversationThread(conv!.thread.id, bot),
        }
      : {}),
  });
  ensureLiveClock();
  return true;
}

/** Keyed in-place reconciler for the open chat thread. */
function updateChat(): void {
  const s = store.get();
  if (!chatRefs || chatRefs.botId !== s.botId || !chatRefs.thread.isConnected) return;
  const refs = chatRefs;
  const { thread, threadBody, srStatus, scroll, input } = refs;
  const bot = botById(s.botId);
  if (!bot) return;

  const renderKey = `${bot.id}\0${s.threadId ?? ""}`;
  const adoption = s.chatThreadAdoption;
  if (adoption?.saved === s.threadId && lastRenderedThreadId === `${bot.id}\0${adoption.local}`) {
    // Local thread was adopted as a saved server thread: keep existing DOM and live caret.
    refs.syncDraft?.(true);
    lastRenderedThreadId = renderKey;
    if (refs.turn && s.threadId) {
      refs.turn.destroy();
      refs.turn = null;
    }
  }

  const conv = s.conversation?.thread.id === s.threadId ? s.conversation : null;
  const loadingThread = Boolean(s.threadId && !isLocalChatThread(s.threadId) && !conv);
  const sameThread = !loadingThread && lastRenderedThreadId !== null && lastRenderedThreadId === renderKey && threadBody.children.length > 0;
  const botVisualSig = botVisualSigOf(bot);
  const contextPath = s.page?.path ?? "";
  const peopleSig = peopleSigOf(s.user, s.users);
  const threadMetaSig = threadMetaSigOf(conv);

  const placeholder = `Message ${bot.name}`;
  if (input.placeholder !== placeholder) input.placeholder = placeholder;
  if (input.getAttribute("aria-label") !== `Message ${bot.name}`) input.setAttribute("aria-label", `Message ${bot.name}`);
  refs.syncDraft?.();

  // Fast path: live stream/activity event where messages, notes, and thread metadata are untouched,
  // AND the work turn does not need to mount/unmount structurally.
  if (
    sameThread
    && conv
    && conv.messages === refs.lastMessagesRef
    && conv.notes === refs.lastNotesRef
    && threadMetaSig === refs.lastThreadMetaSig
    && botVisualSig === refs.lastBotVisualSig
    && contextPath === refs.lastContextPath
    && peopleSig === refs.lastPeopleSig
    && patchWorkTurnOnly(false)
  ) {
    refs.syncSendButton?.();
    return;
  }

  if (!sameThread) {
    threadRedrawHold.releaseNow();
    refs.itemsCache.clear();
    refs.turn?.destroy();
    refs.turn = null;
    refs.wasWorking = false;
    refs.settlingSince = undefined;
    if (refs.settlingTimer !== undefined) {
      clearTimeout(refs.settlingTimer);
      refs.settlingTimer = undefined;
    }
    refs.lastStreamText = "";
    refs.knownBotMsgIds = new Set(
      (conv?.messages ?? []).filter((m) => m.role === "bot" && !m.streaming).map((m) => m.id),
    );
    refs.lastAskSig = "";
    scroll.follow({ snap: false });
  }

  const items = conv?.messages ?? [];
  const convNotes = conv?.notes ?? [];
  const working = conv?.thread.state === "working";
  const lastItem = items[items.length - 1];
  const mergeLastStreaming = Boolean(working && lastItem?.role === "bot" && lastItem.streaming);
  const renderCount = mergeLastStreaming ? items.length - 1 : items.length;

  // Detect whether a new final bot message arrived since the previous pass.
  const currentBotMsgIds = new Set<string>();
  let newlySettledBotMsg: Message | null = null;
  for (let i = 0; i < renderCount; i++) {
    const m = items[i]!;
    if (m.role === "bot" && !m.streaming) {
      currentBotMsgIds.add(m.id);
      if (sameThread && !refs.knownBotMsgIds.has(m.id)) {
        newlySettledBotMsg = m;
      }
    }
  }
  const newBotMessageArrived = Boolean(newlySettledBotMsg);

  // Selection guard: hold completion swap while the user has an active selection inside the live turn.
  if (!working && newBotMessageArrived && refs.turn?.hasActiveSelection()) {
    refs.turn.onSelectionClear(() => scheduleUpdateChat());
    return;
  }

  const now = Date.now();
  if (working || newBotMessageArrived || lastItem?.role === "bot") {
    refs.lastSendAt = 0;
  }
  const phase = loadingThread
    ? "none"
    : workPhase({
        working,
        lastMessageRole: lastItem?.role,
        lastMessagePending: lastItem?.pending,
        lastSendAt: refs.lastSendAt || undefined,
        now,
        wasWorking: refs.wasWorking,
        hasStreamedText: Boolean(refs.lastStreamText),
        newBotMessageArrived,
        settlingSince: refs.settlingSince,
      });

  // Track settling window (at most 4s) and fetch final message immediately when entering settling.
  if (phase === "settling") {
    if (refs.settlingSince === undefined) {
      refs.settlingSince = now;
      if (conv) void loadConversation(conv.thread.id).catch(() => {});
      if (refs.settlingTimer !== undefined) clearTimeout(refs.settlingTimer);
      refs.settlingTimer = window.setTimeout(() => {
        if (!chatRefs || chatRefs !== refs) return;
        refs.settlingTimer = undefined;
        refs.settlingSince = undefined;
        refs.lastStreamText = "";
        scheduleUpdateChat();
      }, SETTLING_MAX_MS);
    }
  } else {
    refs.settlingSince = undefined;
    if (refs.settlingTimer !== undefined) {
      clearTimeout(refs.settlingTimer);
      refs.settlingTimer = undefined;
    }
    if (phase === "none") {
      refs.lastStreamText = "";
      if (conv && !newBotMessageArrived) clearWorkDisclosure(conv.thread.id);
    }
  }
  refs.wasWorking = working;

  // Carry open live-work disclosure into the newly settled message's run trail.
  let settledMsgId: string | null = null;
  if (conv && roomsEnabled("team")) {
    stopTracker.reconcile(conv.thread.id, conv.thread.state, {
      settledStatus: newlySettledBotMsg?.run?.status,
      durationMs: newlySettledBotMsg?.run?.duration_ms,
    });
  }
  if (newBotMessageArrived && newlySettledBotMsg && (refs.turn || refs.wasWorking || phase === "none")) {
    settledMsgId = newlySettledBotMsg.id;
    const tid = conv?.thread.id;
    if (tid && consumeWorkDisclosureOpen(tid) && newlySettledBotMsg.run?.run_id) {
      openRunTrail(newlySettledBotMsg.run.run_id);
    }
    const status = newlySettledBotMsg.run?.status;
    srStatus.textContent = status === "failed" ? "Run failed" : recordedStop(newlySettledBotMsg) ? "Stopped" : "Reply ready";
  } else if (!working && conv?.thread.state === "failed" && refs.turn) {
    srStatus.textContent = "Run failed";
  }

  // Ask-choice touch deferral (keep existing phone touch safety ONLY when ask choices change).
  const showAsk = Boolean(
    !loadingThread
    && conv?.thread.ask
    && conv.thread.state !== "working"
    && lastItem?.role === "bot"
    && !lastItem.pending
    && !items.some((i) => i.pending),
  );
  const nextAskSig = showAsk && conv?.thread.ask
    ? (roomsEnabled("decisions") ? JSON.stringify(conv.thread.ask) : `${conv.thread.ask.message_id ?? ""}:${conv.thread.ask.answers.join("\0")}`)
    : "";
  const askChanged = nextAskSig !== refs.lastAskSig;
  const hasAskChoices = Boolean(showAsk || refs.lastAskSig);
  if (sameThread && hasAskChoices && threadRedrawHold.defer(updateChat, "ask",
    () => chatRefs?.thread === thread && thread.isConnected)) {
    return;
  }

  const beforeChoiceBoxes = sameThread && hasAskChoices ? measureHomeChoiceButtons(thread) : null;
  const prevMsgCount = [...refs.itemsCache.keys()].filter((k) => k.startsWith("msg:")).length;

  type DesiredItem = {
    key: string;
    sig: string;
    trailSig?: string;
    pendingOwnerText?: string;
    message?: Message;
    render: () => HTMLElement;
  };
  const desired: DesiredItem[] = [];

  const suggest = (text: string): void => {
    input.value = text;
    input.dispatchEvent(new Event("input"));
    input.focus();
    input.setSelectionRange(text.length, text.length);
  };

  if (loadingThread) {
    desired.push({ key: "skeleton", sig: "skeleton", render: () => chatSkeleton() });
  } else if (renderCount === 0 && phase === "none" && !conv?.thread.from_thread) {
    const emptySig = `${botVisualSig}|${s.threads.length > 0 ? 1 : 0}`;
    desired.push({
      key: "empty",
      sig: emptySig,
      render: () => h("div", { class: "thread-empty" },
        crew(bot, 96, { grounded: true }),
        h("p", { class: "lead" }, s.threads.length ? `New conversation with ${bot.name}` : `${bot.name} hasn't said anything yet`),
        h("p", null, bot.kind === "vault" ? "It looks after the whole vault. Ask about anything in it." : `It looks after ${bot.path}. Ask it to write or change a page, or comment on one.`),
        h("div", { class: "suggestions" }, suggestionsFor(bot).map((text) =>
          h("button", { class: "suggestion", onclick: () => suggest(text) }, icon("sparkle", 13), h("span", null, text))))),
    });
  } else {
    if (conv?.thread.from_thread) {
      const from = conv.thread.from_thread;
      const isHandoff = conv.thread.origin === "handoff";
      desired.push({
        key: `intro:${from}`,
        sig: `${from}|${isHandoff ? "handoff" : "mention"}`,
        render: () => h("div", { class: "card peer" },
          h("div", { class: "card-head" },
            icon(isHandoff ? "send" : "at", 14),
            h("span", null, isHandoff ? "Handed off from another agent" : "You mentioned this agent in another conversation")),
          h("button", { class: "action-chip", style: { marginTop: "6px" }, onclick: () => void openFrom(from) }, icon("comment", 12), "Open that conversation")),
      });
    }

    const TEN_MIN = 10 * 60 * 1000;
    const meId = s.user?.id ?? "";
    let deferredTrailMsg: Message | null = null;
    for (let idx = 0; idx < renderCount; idx++) {
      const m = items[idx]!;
      const prev = items[idx - 1];
      const currT = Date.parse(m.at);
      const prevT = prev ? Date.parse(prev.at) : NaN;
      const needStamp = !prev || (Number.isFinite(currT) && Number.isFinite(prevT) && currT - prevT >= TEN_MIN);
      if (needStamp) {
        const label = stamp(m.at);
        if (label) {
          desired.push({
            key: `day:${m.id}`,
            sig: label,
            render: () => h("div", { class: "day-line" }, label),
          });
        }
      }
      const deferTrail = Boolean(
        showAsk && conv?.thread.ask && phase === "none" && idx === renderCount - 1 && m.role === "bot" && !m.streaming && m.run,
      );
      if (deferTrail) deferredTrailMsg = m;
      const bSig = `${messageBodySig(m, prev, convNotes, meId, contextPath, botVisualSig)}|dt:${deferTrail ? 1 : 0}`;
      const tSig = deferTrail ? "" : messageTrailSig(m);
      desired.push({
        key: `msg:${m.id}`,
        sig: bSig,
        trailSig: tSig,
        pendingOwnerText: m.role === "owner" && !m.notes && m.pending ? m.text : undefined,
        message: m,
        render: () => {
          const el = renderMessage(m, bot, prev, convNotes, contextPath, deferTrail);
          if (!deferTrail && settledMsgId && m.id === settledMsgId) {
            el.querySelector(".run-block")?.classList.add("just-settled");
          }
          return el;
        },
      });
    }

    // Active live-work turn (singleton controller patched in place).
    if (phase !== "none") {
      const data = buildWorkTurnData(bot, conv, items, renderCount, mergeLastStreaming, lastItem, phase, contextPath);
      if (data.text) refs.lastStreamText = data.text;
      const roomsTeam = roomsEnabled("team");
      const canStopThread = Boolean(roomsTeam && conv && conv.thread.state === "working" && !isLocalChatThread(conv.thread.id));
      const turnModel = {
        threadId: data.threadId,
        bot,
        phase,
        label: data.label,
        startedAt: data.startedAt,
        steps: data.steps,
        thinking: data.thinking,
        text: data.text,
        showAvatar: data.showAvatar,
        renderHooks: chatMdHooks(contextPath, bot.id, true),
        ...(canStopThread
          ? {
              stopping: stopTracker.isStopping(conv!.thread.id),
              onStop: () => void stopConversationThread(conv!.thread.id, bot),
            }
          : {}),
      };
      if (!refs.turn || refs.turn.threadId !== data.threadId) {
        refs.turn?.destroy();
        refs.turn = createWorkTurn(turnModel, {
          onAnnounce: (txt) => { srStatus.textContent = txt; },
        });
      } else {
        refs.turn.update(turnModel);
      }
      desired.push({
        key: "turn",
        sig: "turn",
        render: () => refs.turn!.root,
      });
      ensureLiveClock();
    } else if (refs.turn) {
      refs.turn.destroy();
      refs.turn = null;
      syncLiveClock();
    }

    if (showAsk && conv?.thread.ask) {
      if (!roomsEnabled("decisions") || !conv.thread.ask.answers.length || !conv.thread.ask.message_id) desired.push({
        key: `ask-wait:${conv.thread.ask.message_id ?? "current"}`,
        sig: nextAskSig,
        render: () => h("div", { class: "ask-wait" }, h("span", { class: "state needs" }, "Waiting for your answer")),
      });
      if (conv.thread.ask.answers.length > 0) {
        desired.push({
          key: `ask:${conv.thread.ask.message_id ?? "current"}`,
          sig: nextAskSig,
          render: () => quickReplies(bot, conv),
        });
      }
      if (deferredTrailMsg?.run) {
        const trailMsg = deferredTrailMsg;
        desired.push({
          key: `ask-trail:${trailMsg.id}`,
          sig: messageTrailSig(trailMsg),
          render: () => {
            const trail = renderRunTrail(trailMsg.run!);
            if (settledMsgId && trailMsg.id === settledMsgId) trail.classList.add("just-settled");
            return h("div", { class: "ask-run-trail" }, trail);
          },
        });
      }
    }

    const openBotFiles = (): void => {
      const dest = agentDestination(bot);
      if (bot.path) revealInFiles(bot.path, bot.kind === "folder");
      else if (dest) go({ view: "page", path: dest });
      else revealInFiles("", true);
    };

    if (roomsEnabled("team") && conv?.thread.state === "failed") {
      const errSig = `${conv.thread.id}|${conv.thread.error ?? ""}|${conv.thread.activity ?? ""}`;
      desired.push({
        key: "fail",
        sig: errSig,
        render: () => renderFailedRunCard(bot, conv, openBotFiles)
          ?? h("div", { class: "request-flag" }, icon("alert", 12), "The run failed."),
      });
    } else if (conv?.thread.state === "failed" && conv.thread.error) {
      const errText = conv.thread.error;
      desired.push({
        key: "fail",
        sig: errText,
        render: () => h("div", { class: "request-flag" }, icon("alert", 12), `The run failed: ${errText}`),
      });
    } else if (roomsEnabled("team") && conv && conv.thread.state === "idle" && phase === "none") {
      if (recordedStop(lastItem)) {
        const dur = lastItem?.run?.duration_ms ?? null;
        desired.push({
          key: `stopped:${conv.thread.id}`,
          sig: `${conv.thread.id}|${dur ?? ""}`,
          render: () => renderStoppedRunCard(bot, dur, openBotFiles),
        });
      }
    }
  }

  // Pending -> sent owner bubble reuse: preserve exact node when local optimistic key becomes server id.
  const desiredKeySet = new Set(desired.map((d) => d.key));
  const orphanedPending = new Map<string, { oldKey: string; entry: CachedChatItem }>();
  for (const [k, entry] of refs.itemsCache) {
    if (!desiredKeySet.has(k) && entry.pendingOwnerText !== undefined) {
      orphanedPending.set(entry.pendingOwnerText, { oldKey: k, entry });
    }
  }
  for (const item of desired) {
    if (item.message?.role === "owner" && !item.message.notes && !item.message.pending && !refs.itemsCache.has(item.key)) {
      const match = orphanedPending.get(item.message.text);
      if (match) {
        orphanedPending.delete(item.message.text);
        refs.itemsCache.delete(match.oldKey);
        match.entry.node.classList.remove("pending");
        refs.itemsCache.set(item.key, { sig: item.sig, trailSig: item.trailSig, node: match.entry.node });
      }
    }
  }

  // Structural keyed reconciliation inside .thread-body, wrapped by ThreadScroll anchor preservation.
  const anchor = scroll.beforePatch();

  let cursor: ChildNode | null = threadBody.firstChild;
  for (const item of desired) {
    let node: HTMLElement;
    if (item.key === "turn") {
      node = refs.turn!.root;
      refs.itemsCache.set("turn", { sig: "turn", node });
    } else {
      const hit = refs.itemsCache.get(item.key);
      if (hit && hit.sig === item.sig) {
        node = hit.node;
        if (item.message && hit.trailSig !== item.trailSig) {
          const botText = node.querySelector<HTMLElement>(".bot-text");
          if (botText) {
            botText.querySelector(".run-block")?.remove();
            if (!item.message.streaming && item.message.run) {
              const trail = renderRunTrail(item.message.run);
              if (settledMsgId && item.message.id === settledMsgId) trail.classList.add("just-settled");
              botText.append(trail);
            }
          }
          hit.trailSig = item.trailSig;
        }
      } else {
        node = item.render();
        refs.itemsCache.set(item.key, {
          sig: item.sig,
          trailSig: item.trailSig,
          pendingOwnerText: item.pendingOwnerText,
          node,
        });
      }
    }
    if (node !== cursor) {
      threadBody.insertBefore(node, cursor);
    } else {
      cursor = cursor.nextSibling;
    }
  }

  // Remove leftover children and stale cache entries.
  const liveNodes = new Set(desired.map((d) => refs.itemsCache.get(d.key)?.node).filter(Boolean));
  while (cursor) {
    const next = cursor.nextSibling;
    if (!liveNodes.has(cursor as HTMLElement)) cursor.remove();
    cursor = next;
  }
  for (const key of [...refs.itemsCache.keys()]) {
    if (!desiredKeySet.has(key)) refs.itemsCache.delete(key);
  }

  // Notify scroll controller about new messages while detached, then restore anchor or pin.
  const nextMsgCount = [...refs.itemsCache.keys()].filter((k) => k.startsWith("msg:")).length;
  if (sameThread && nextMsgCount > prevMsgCount) {
    scroll.markNew();
  }
  scroll.afterPatch(anchor);

  // Update memoized references for next pass.
  refs.lastBotVisualSig = botVisualSig;
  refs.lastContextPath = contextPath;
  refs.lastPeopleSig = peopleSig;
  refs.lastMessagesRef = conv?.messages ?? null;
  refs.lastNotesRef = conv?.notes ?? null;
  refs.lastThreadMetaSig = threadMetaSig;
  refs.knownBotMsgIds = currentBotMsgIds;
  refs.lastAskSig = nextAskSig;

  if (!loadingThread) {
    lastRenderedThreadId = renderKey;
    if (askChanged) updateThreadChoiceRest(beforeChoiceBoxes, thread);
  } else {
    lastRenderedThreadId = null;
    clearThreadChoiceRest(thread);
  }

  refs.updateChips?.();
  refs.syncSendButton?.();
  updateModelChip();
}

function quickReplies(bot: BotStatus, conv: Conversation): HTMLElement {
  const answers = conv.thread.ask?.answers ?? [];
  const askMessageId = conv.thread.ask?.message_id;
  const wrap = h("div", { class: "quick-replies", role: "group", "aria-label": "Answers to pick" });
  const rooms = roomsEnabled("decisions");
  if (rooms && askMessageId) {
    const status = deliveryState(conv.thread.id, askMessageId);
    if (status && status !== "rejected" && status !== "sending") return outcomeNotice(conv.thread.id, askMessageId);
    const ask = conv.thread.ask!;
    wrap.classList.add("room-chat-question");
    wrap.append(h("h3", { class: "room-question-title" }, ask.question));
    const detail = [ask.why, ask.caution].filter(Boolean).join(" ");
    if (detail) wrap.append(h("p", { class: "room-explanation" }, detail));
    const sources = evidence({
      key: `ask:${bot.id}:${conv.thread.id}:${askMessageId}`,
      sourceCount: ask.source_count,
      answers: { botId: bot.id, threadId: conv.thread.id, messageId: askMessageId, choices: answers },
    }, "chat");
    if (sources) wrap.append(sources);
  }
  const buttons = askAnswerButtons(
    {
      botId: bot.id,
      threadId: conv.thread.id,
      messageId: askMessageId,
      choices: answers,
    },
    wrap,
    (i) => (!rooms && i === 0 ? "btn small primary" : "btn small"),
    (i) => `thread-ask:${conv.thread.id}:${askMessageId ?? ""}:${i}`,
    undefined,
    {
      ...(rooms && askMessageId ? { choiceContent: roomChoiceContent } : {}),
      canSendClick: (e, btn) => canSendScopedChoiceClick(e, btn, threadChoiceRestUntil),
      onPostAnswered: () => {
        if (!rooms || !askMessageId || !wrap.isConnected) return;
        wrap.removeAttribute("aria-busy");
        replace(wrap, outcomeNotice(conv.thread.id, askMessageId));
      },
      send: async (answer, onPostAnswered) => {
        if (rooms && askMessageId) {
          // A late change of the selected thread must not redirect a click or consume a draft.
          await answerAsk(bot.id, conv.thread.id, answer, askMessageId, onPostAnswered);
          return;
        }
        try {
          markUserSent();
          const sending = sendMessage(
            bot.id,
            answer,
            undefined,
            askMessageId ? { askMessageId } : undefined,
          );
          if (chatRefs?.input.isConnected && store.get().botId === bot.id) chatRefs.input.focus();
          await sending;
          onPostAnswered();
          if (chatRefs?.input.isConnected && store.get().botId === bot.id) chatRefs.input.focus();
        } catch (err) {
          if ((err as { status?: number })?.status === 409) {
            onPostAnswered();
            toast("Already answered");
            void loadToday().catch(() => {});
            if (store.get().threadId === conv.thread.id) void loadConversation(conv.thread.id).catch(() => {});
            return;
          }
          throw err;
        }
      },
      focusAfter: () => {
        if (chatRefs?.input.isConnected && store.get().botId === bot.id) chatRefs.input.focus();
      },
      onDetachedFailure: () => {
        if (store.get().botId === bot.id && store.get().threadId === conv.thread.id) updateChat();
      },
    },
  );
  wrap.append(...buttons);
  if (rooms && askMessageId) {
    wrap.append(h("p", { class: "room-recipient" }, "Sends your answer to " + bot.name));
  }
  return wrap;
}

function suggestionsFor(bot: BotStatus): string[] {
  if (bot.kind === "vault") return ["What changed in the vault this week?", "Sort out what is in the inbox", "Find my notes about "];
  if (bot.kind === "page") return ["Summarize this page", "What is missing from this page?", "Tighten the writing on this page"];
  return ["Where does this stand?", "What should happen next here?", "Bring the front page up to date"];
}

async function openFrom(threadId: string): Promise<void> {
  try {
    const c = await api.get<{ thread: ThreadView }>(`/api/threads/${encodeURIComponent(threadId)}`);
    openThread(c.thread.bot_id, threadId);
  } catch (err) { fail(err); }
}

function md(text: string, fromPath = "", opts?: { botId?: string; streaming?: boolean }): HTMLElement {
  const el = h("div", { class: "md" });
  el.append(renderBlocks(parseMarkdown(text).blocks, chatMdHooks(fromPath, opts?.botId, opts?.streaming)));
  return el;
}

export function renderMessage(m: Message, bot: BotStatus | undefined, prev?: Message, notes: Note[] = [], contextPath = store.get().page?.path ?? "", suppressTrail = false): HTMLElement {
  if (m.role === "trigger") {
    return h("div", { class: "card" },
      h("div", { class: "card-head" }, icon("clock", 14), h("span", null, "Trigger")),
      h("div", { class: "card-body" }, m.text.slice(0, 400)));
  }
  if (m.role === "system") return h("div", { class: "sys-line" }, m.text);
  if (m.role === "owner") {
    const me = store.get().user;
    const isOther = Boolean(me && ((m.author_id && m.author_id !== me.id) || (!m.author_id && m.author_name && m.author_name !== me.name)));
    const authorPrefix = isOther && m.author_name ? `${m.author_name} · ` : "";
    if (m.notes) {
      const path = m.notes.path;
      const single = m.notes.count === 1 && notes.length === 1 ? notes[0] : undefined;
      const cardNotes = notes.filter((n) => n.anchor?.card);
      if (single?.anchor?.card || (cardNotes.length > 0 && cardNotes.length === notes.length)) {
        const cardLabel = single?.anchor?.label?.trim() || single?.anchor?.card || cardNotes[0]?.anchor?.label?.trim() || cardNotes[0]?.anchor?.card || "card";
        const instr = single?.instruction?.trim() ?? "";
        const heading = m.notes.count === 1 ? `Comment on ${cardLabel}` : `${m.notes.count} comments on cards`;
        return h("div", { class: ["card note-card", m.pending && "pending"] },
          h("div", { class: "card-head" }, icon("comment", 14), h("span", null, `${authorPrefix}${heading}`)),
          instr ? h("div", { class: "card-body" }, instr) : null,
          h("button", { class: "btn small", dataset: { tap: "extended" }, style: { marginTop: "8px" }, onclick: () => go({ view: "page", path }) }, "Open space"));
      }
      const rawQuote = single?.anchor?.quote?.exact?.trim() ?? "";
      const quote = rawQuote ? `"${rawQuote.length > 60 ? `${rawQuote.slice(0, 60)}…` : rawQuote}"` : "";
      const instr = single?.instruction?.trim() ?? "";
      const detailLine = [quote, instr].filter(Boolean).join(" · ");
      const heading = `${m.notes.count} comment${m.notes.count === 1 ? "" : "s"} on ${stripPageExt(path.split("/").pop()!)}`;
      return h("div", { class: ["card note-card", m.pending && "pending"] },
        h("div", { class: "card-head" }, icon("pen", 14), h("span", null, `${authorPrefix}${heading}`)),
        detailLine ? h("div", { class: "card-body" }, detailLine) : null,
        h("button", { class: "btn small", dataset: { tap: "extended" }, style: { marginTop: "8px" }, onclick: () => go({ view: "page", path }) }, "Open page"));
    }
    const attNodes = m.attachments?.length
      ? h("div", { class: "msg-atts" }, m.attachments.map((att) => {
          const url = att.url ?? `/api/chat/attachments/${att.id}`;
          if (att.mime.startsWith("image/")) {
            return h("a", { href: url, target: "_blank", rel: "noopener", class: "msg-att-img-link", title: att.name },
              h("img", { src: url, alt: att.name, class: "msg-att-img", loading: "lazy" }));
          }
          return h("a", { href: url, target: "_blank", rel: "noopener", class: "msg-att-file", title: att.name },
            icon("paperclip", 12),
            h("span", null, att.name));
        }))
      : null;
    if (isOther) {
      const sameAuthorAsPrev = Boolean(prev?.role === "owner" && !prev.notes && prev.author_id && prev.author_id === m.author_id);
      return h("div", { class: "msg peer" }, h("div", { class: "peer-col" },
        m.author_name && !sameAuthorAsPrev ? h("div", { class: "peer-name" }, m.author_name) : null,
        attNodes,
        h("div", { class: "bubble" }, m.text),
        m.context ? h("div", { class: "peer-meta" },
          h("span", { class: "ctx", title: m.context }, icon("file", 11), contextLabel(m.context))) : null));
    }
    return h("div", { class: ["msg mine", m.pending && "pending"] }, h("div", { class: "mine-col" },
      attNodes,
      h("div", { class: "bubble" }, m.text),
      m.context ? h("div", { class: "mine-meta" },
        h("span", { class: "ctx", title: m.context }, icon("file", 11), contextLabel(m.context))) : null));
  }
  const showAvatar = !prev || prev.role !== "bot";
  const handoffs = m.handoffs?.length
    ? h("div", { class: "handoff-list", role: "group", "aria-label": "Handed off to other agents" },
        m.handoffs.map((ho) => {
          const target = botById(ho.bot_id);
          return h("button", {
            type: "button",
            class: "handoff-chip",
            dataset: { tap: "extended", handoffBot: ho.bot_id, handoffThread: ho.thread_id },
            title: ho.summary ? `Open ${ho.bot}: ${ho.summary}` : `Open conversation with ${ho.bot}`,
            onclick: () => { openThread(ho.bot_id, ho.thread_id); showChat(); },
          },
            target ? crew(target, 18) : icon("send", 14),
            h("span", { class: "handoff-chip-label" }, `Passed to ${ho.bot}`),
            icon("chevronRight", 13));
        }))
    : null;
  return h("div", { class: "msg" },
    showAvatar ? crew(bot, 28) : h("span", { class: "crew-gap" }),
    h("div", { class: "bot-text" },
      m.plain ? h("p", { class: "brief-reply" }, m.text) : md(m.text, contextPath, { botId: bot?.id, streaming: m.streaming }),
      handoffs,
      m.streaming ? h("div", { class: "meta" }, h("span", { class: "shimmer-text" }, "Writing…")) : null,
      !suppressTrail && !m.streaming && m.run ? renderRunTrail(m.run) : null));
}

function contextLabel(context: string): string {
  const handoff = /Handed off to you by Peers from the (.+?) agent/.exec(context)?.[1];
  if (handoff) return `from ${handoff}`;
  const from = /sent to you from the (.+?) chat/.exec(context)?.[1];
  if (from) return `from ${from}`;
  const path = /looking at (.+?)\.(?:\s|$)/.exec(context)?.[1];
  return path ? path.split("/").pop()! : "context";
}

// ------------------------------------------------------------------ memory

export function memoryView(bot: BotStatus): Node {
  const host = h("div", null, skeletonLines(["92%", "78%", "64%"], { compact: true, label: "Loading memory" }));
  const load = async (): Promise<void> => {
    try {
      const r = await api.get<{ path: string; text: string }>(`/api/bots/${bot.id}/memory`);
      const canEdit = canEditSharedBotSettings(store.get().user);
      const view = (): void => {
        replace(host,
          h("div", { class: "instructions-view" }, r.text.trim() ? md(r.text) : h("span", { class: "muted" },
            `${bot.name} has not written anything down yet. Say "remember …" in a conversation${canEdit ? ", or add it here" : ""}.`)),
          h("div", { style: { display: "flex", gap: "8px", marginTop: "8px", alignItems: "center" } },
            canEdit ? h("button", { class: "btn small", dataset: { tap: "extended" }, onclick: edit }, icon("edit", 13), "Edit") : null,
            h("span", { class: "hint" }, `Kept in ${r.path || ".bot/MEMORY.md"}; the agent reads it at the start of every conversation.`)));
      };
      const edit = (): void => {
        const area = h("textarea", { rows: 10, "aria-label": "Memory" }) as HTMLTextAreaElement;
        area.value = r.text || "# Memory\n";
        const saveBtn = h("button", {
          type: "button",
          class: "btn small primary",
          dataset: { tap: "extended" },
          onclick: () => void withButtonLoading(saveBtn, async () => {
            try {
              const saved = await api.put<{ path: string; text: string }>(`/api/bots/${bot.id}/memory`, { text: area.value });
              r.text = saved.text;
              toast("Memory saved");
              view();
            } catch (err) { fail(err); }
          }, "Saving…"),
        }, "Save") as HTMLButtonElement;
        replace(host, area, h("div", { style: { display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "6px" } },
          h("button", { type: "button", class: "btn small", dataset: { tap: "extended" }, onclick: view }, "Cancel"),
          saveBtn));
        area.focus();
      };
      view();
    } catch (err) { fail(err); }
  };
  void load();
  return h("div", { class: "tab-scroll" }, host);
}

// ------------------------------------------------------------------ triggers

const EVERY_LABEL: Record<string, string> = { minutes: "Every N minutes", hours: "Every N hours", day: "Every day at", weekday: "Every weekday at", week: "Every week on" };
const DAY_OPTIONS: readonly [string, string][] = [
  ["mon", "Monday"],
  ["tue", "Tuesday"],
  ["wed", "Wednesday"],
  ["thu", "Thursday"],
  ["fri", "Friday"],
  ["sat", "Saturday"],
  ["sun", "Sunday"],
];
const DAY_LABEL: Record<string, string> = Object.fromEntries(DAY_OPTIONS);

function describe(t: Trigger): string {
  if (t.kind === "file_change") return `When a file changes in ${t.path || "this folder"}`;
  if (t.every === "minutes") return `Every ${t.n ?? 30} minutes`;
  if (t.every === "hours") return (t.n ?? 1) === 1 ? "Every hour" : `Every ${t.n} hours`;
  if (t.every === "week") return `Every ${DAY_LABEL[t.day ?? "mon"] ?? "Monday"} at ${t.at ?? "09:00"}`;
  return `${t.every === "weekday" ? "Every weekday" : "Every day"} at ${t.at ?? "09:00"}`;
}

export function triggersView(bot: BotStatus, opts: { showIntro?: boolean } = {}): Node {
  const host = h("div", { class: "tab-scroll" }, skeletonLines(["55%", "88%", "70%"], { compact: true, label: "Loading triggers" }));
  void (async () => {
    try {
      const d = await detail(bot.id);
      const save = async (next: Trigger[]): Promise<void> => {
        try {
          const data = await api.patch<BotDetail>(`/api/bots/${bot.id}`, { triggers: next });
          detailCache = { id: bot.id, data };
          await loadState();
          replace(host, ...triggersBody(bot, data, save, opts).childNodes);
        } catch (err) { fail(err); }
      };
      replace(host, ...triggersBody(bot, d, save, opts).childNodes);
    } catch (err) { fail(err); }
  })();
  return host;
}

function triggersBody(bot: BotStatus, d: BotDetail, save: (t: Trigger[]) => Promise<void>, opts: { showIntro?: boolean } = {}): HTMLElement {
  const liveBot = botById(bot.id) ?? bot;
  const triggers = d.def.triggers ?? [];
  const nextRun = d.next_run ?? liveBot.next_run;
  const canEdit = canEditSharedBotSettings(store.get().user);
  const form = h("div", { class: "trigger-form hidden" });
  const openForm = (): void => {
    let everyVal = "minutes";
    let isHeartbeat = false;
    let isFresh = false;

    const at = h("input", { type: "time", value: "08:00", "aria-label": "At" }) as HTMLInputElement;
    const n = h("input", { type: "number", min: "1", max: "1440", value: "2", "aria-label": "Every" }) as HTMLInputElement;
    const unit = h("span", { class: "unit" }, "minutes");
    const day = h("select", { "aria-label": "Day" }, DAY_OPTIONS.map(([v, label]) => h("option", { value: v }, label))) as HTMLSelectElement;
    const path = h("input", { placeholder: "folder inside this agent's folder (empty = all)", "aria-label": "Folder" }) as HTMLInputElement;
    const prompt = h("textarea", { rows: 2, placeholder: "What should the agent do? For example: prepare today's brief in Brief.md", "aria-label": "Do" }) as HTMLTextAreaElement;

    const makeSwitchRow = (label: string, desc: string, get: () => boolean, set: (v: boolean) => void): HTMLElement => {
      const sw = h("button", {
        type: "button",
        class: ["switch", get() && "on"],
        role: "switch",
        dataset: { tap: "extended" },
        "aria-checked": get() ? "true" : "false",
        "aria-label": label,
        onclick: () => {
          const next = !get();
          set(next);
          sw.classList.toggle("on", next);
          sw.setAttribute("aria-checked", next ? "true" : "false");
        },
      }) as HTMLButtonElement;
      return h("div", { class: "switch-row" },
        h("div", { class: "switch-info" },
          h("div", { class: "switch-label" }, label),
          h("span", { class: "switch-desc" }, desc)),
        sw);
    };

    const atField = h("div", { class: "field" }, h("label", null, "At"), at);
    const everyField = h("div", { class: "field" }, h("label", null, "Every"), h("div", { class: "input-unit" }, n, unit));
    const dayField = h("div", { class: "field" }, h("label", null, "Day"), day);
    const smallRow = h("div", { class: "field-row" }, atField, everyField, dayField);
    const pathField = h("div", { class: "field" }, h("label", null, "Folder"), path);
    const heartbeatField = makeSwitchRow("Heartbeat", "A short checklist; tell me only if something needs me.", () => isHeartbeat, (v) => { isHeartbeat = v; });
    const freshField = makeSwitchRow("New conversation each run", "Start a new conversation on each run.", () => isFresh, (v) => { isFresh = v; });

    const sync = (): void => {
      const showAt = ["day", "weekday", "week"].includes(everyVal);
      const showN = ["minutes", "hours"].includes(everyVal);
      const showDay = everyVal === "week";
      const isFile = everyVal === "file_change";
      atField.classList.toggle("hidden", !showAt);
      everyField.classList.toggle("hidden", !showN);
      dayField.classList.toggle("hidden", !showDay);
      smallRow.classList.toggle("hidden", !showAt && !showN && !showDay);
      unit.textContent = everyVal === "hours" ? "hours" : "minutes";
      pathField.classList.toggle("hidden", !isFile);
      heartbeatField.classList.toggle("hidden", isFile);
      freshField.classList.toggle("hidden", isFile);
    };

    const whenItems = [
      ...Object.entries(EVERY_LABEL).map(([v, label]) => ({ value: v, el: h("button", { class: "chip" }, label) as HTMLButtonElement })),
      { value: "file_change", el: h("button", { class: "chip" }, "When files change") as HTMLButtonElement },
    ];
    wireRadioGroup(whenItems, everyVal, (v) => {
      everyVal = v;
      sync();
    });
    const whenGroup = h("div", { class: "chips", role: "radiogroup", "aria-label": "When" },
      whenItems.map((i) => i.el));

    const addBtn = h("button", {
      type: "button",
      class: "btn primary",
      disabled: true,
      onclick: () => {
        if (!prompt.value.trim()) { toast("Say what the agent should do", { error: true }); return; }
        const id = `t${Date.now().toString(36)}`;
        const t: Trigger = everyVal === "file_change"
          ? { id, kind: "file_change", path: path.value.trim(), prompt: prompt.value.trim(), enabled: true }
          : {
              id, kind: "schedule", every: everyVal as never, prompt: prompt.value.trim(), enabled: true,
              ...(["day", "weekday", "week"].includes(everyVal) ? { at: at.value || "08:00" } : {}),
              ...(["minutes", "hours"].includes(everyVal) ? { n: Number(n.value) || 1 } : {}),
              ...(everyVal === "week" ? { day: day.value } : {}),
              ...(isHeartbeat ? { heartbeat: true } : {}),
              ...(isFresh ? { fresh_thread: true } : {}),
            };
        void withButtonLoading(addBtn, () => save([...triggers, t]), "Adding…");
      },
    }, "Add trigger") as HTMLButtonElement;
    prompt.addEventListener("input", () => { addBtn.disabled = !prompt.value.trim(); });

    replace(form,
      h("div", { class: "field" }, h("span", { class: "label" }, "When"), whenGroup),
      smallRow,
      pathField,
      h("div", { class: "field" }, h("label", null, "Do"), prompt),
      heartbeatField,
      freshField,
      h("div", { class: "trigger-form-actions" },
        h("button", { type: "button", class: "btn quiet", onclick: () => form.classList.add("hidden") }, "Cancel"),
        addBtn));
    sync();
    form.classList.remove("hidden");
    prompt.focus();
  };
  return h("div", null,
    opts.showIntro === false ? null : h("p", { class: "tab-intro" }, "When this agent gets to work without you. A trigger keeps one conversation unless set to start a new one each run. New triggers start switched on; pause any trigger at any time."),
    triggers.length ? triggers.map((t, idx) => h("div", { class: ["trigger-row", !t.enabled && "off"] },
      icon(t.kind === "file_change" ? "folder" : "clock", 18),
      h("div", { class: "what" },
        h("div", { class: "when" }, `${describe(t)}${t.kind === "schedule" && t.fresh_thread ? " · new conversation each run" : ""}`),
        h("div", { class: "do" }, `${t.kind === "schedule" && t.heartbeat ? "Heartbeat: " : ""}${t.prompt}`),
        t.enabled && nextRun && t.kind === "schedule" ? h("div", { class: "next" }, `Next run ${clock(nextRun.at)}`) : null),
      canEdit
        ? h("div", { class: "trigger-actions" },
            h("button", {
              type: "button",
              class: ["switch", t.enabled && "on"],
              role: "switch",
              dataset: { tap: "extended" },
              "aria-checked": t.enabled ? "true" : "false",
              "aria-label": `${describe(t)}, ${t.enabled ? "on" : "off"}`,
              onclick: () => void save(triggers.map((x, j) => (j === idx ? { ...x, enabled: !x.enabled } : x))),
            }),
            h("button", {
              type: "button",
              class: "icon-btn",
              "aria-label": "Delete trigger",
              onclick: () => void save(triggers.filter((_, j) => j !== idx)),
            }, icon("trash", 14)))
        : h("span", { class: "rooms-trigger-state" }, t.enabled ? "Enabled" : "Paused")))
      : h("p", { class: "muted" }, "No triggers yet."),
    canEdit ? h("button", { type: "button", class: "btn", style: { marginTop: "12px" }, onclick: openForm }, icon("plus", 14), "Add trigger") : null,
    canEdit ? form : null,
    h("div", { class: "perm-line" }, icon("clock", 13), `Times use ${store.get().vault?.tz ?? "your"} time.`));
}

// ------------------------------------------------------------------ setup

export function setupView(bot: BotStatus): Node {
  const host = h("div", { class: "tab-scroll" },
    skeletonLines(["48%", "90%", "76%", "84%", "62%"], { compact: true, title: true, label: "Loading agent settings" }));
  void (async () => {
    try {
      const [d, modelsRes] = await Promise.all([
        detail(bot.id),
        api.get<{ models: ModelChoice[]; providers?: ProviderStatus[] }>("/api/models")
          .catch(() => ({ models: [] as ModelChoice[], providers: undefined as ProviderStatus[] | undefined })),
      ]);
      if (Array.isArray(modelsRes.providers)) providersCache = modelsRes.providers;
      replace(host, ...setupBody(bot, d, modelsRes.models, modelsRes.providers).childNodes);
    } catch (err) { fail(err); }
  })();
  return host;
}

const PROVIDER_SHORT: Record<string, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };

function wireRadioGroup<T extends string>(
  items: { value: T; el: HTMLButtonElement }[],
  initial: T,
  onSelect: (value: T) => void,
): (value: T) => void {
  const sync = (active: T): void => {
    const hasMatch = items.some((item) => item.value === active);
    items.forEach((item, idx) => {
      const checked = item.value === active;
      item.el.setAttribute("aria-checked", checked ? "true" : "false");
      item.el.tabIndex = checked || (!hasMatch && idx === 0) ? 0 : -1;
    });
  };
  const choose = (value: T, focusEl?: HTMLButtonElement): void => {
    sync(value);
    focusEl?.focus();
    onSelect(value);
  };
  items.forEach((item, idx) => {
    item.el.type = "button";
    item.el.setAttribute("role", "radio");
    item.el.addEventListener("click", () => choose(item.value));
    item.el.addEventListener("keydown", (e: KeyboardEvent) => {
      if (!items.length) return;
      let nextIdx = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % items.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx - 1 + items.length) % items.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = items.length - 1;
      if (nextIdx < 0) return;
      e.preventDefault();
      const target = items[nextIdx]!;
      choose(target.value, target.el);
    });
  });
  sync(initial);
  return sync;
}

function setupBody(bot: BotStatus, d: BotDetail, models: ModelChoice[], providers?: ProviderStatus[]): HTMLElement {
  const def = d.def;
  const roomsTeam = roomsEnabled("team");
  const isOwner = canEditSharedBotSettings(store.get().user);
  const rawProviders = providers ?? providersCache ?? store.get().engine?.providers ?? [];
  const availability = roomsTeam ? resolveProviderAvailability(rawProviders, models) : [];
  if (!isOwner) {
    const vaultDefault = store.get().defaultModel;
    const activeProvider = def.model?.provider ?? vaultDefault?.provider ?? "claude";
    const providerLabel = PROVIDER_SHORT[activeProvider] ?? activeProvider;
    const modelLabel = def.model?.model
      ? (models.find((m) => m.model === def.model!.model)?.label ?? def.model.model)
      : "Default model";
    const effortLabel = def.model?.thinking ? formatEffort(def.model.thinking) : "Default";
    const folderScopeTitle = bot.kind === "vault" ? "What no other agent looks after" : bot.kind === "page" ? "This page" : "This folder";
    const writeLabel = def.write_scope === "vault" ? "The whole vault" : folderScopeTitle;
    return h("div", { class: "rooms-setup-readonly" },
      h("div", { class: "field" }, h("span", { class: "label" }, "Instructions"),
        h("div", { class: "instructions-view" }, def.instructions?.trim() ? md(def.instructions) : h("span", { class: "muted" }, "No instructions yet. The agent follows its folder's purpose."))),
      h("div", { class: "field" }, h("span", { class: "label" }, "Default model for new conversations"),
        h("div", { class: "rooms-readonly-val" }, `${providerLabel} · ${modelLabel} · ${effortLabel} effort`),
        renderProviderAvailability(availability),
        h("span", { class: "hint" }, "Change the model for your own conversation from the chat composer.")),
      h("div", { class: "perm-line" }, icon("eye", 13), `Can read: whole vault · Can write: ${writeLabel}`),
      bot.front ? h("div", { class: "perm-line" }, icon("file", 13), "Front page: ",
        h("a", { href: "#", onclick: (e: Event) => { e.preventDefault(); go({ view: "page", path: bot.front! }); } }, bot.front)) : null,
      h("div", { class: "action-group" },
        h("div", { class: "action-row" },
          h("div", { class: "action-info" },
            h("div", { class: "action-label" }, "Agent id"),
            h("span", { class: "action-desc" }, "Copy this agent's identifier to the clipboard.")),
          h("button", {
            type: "button",
            class: "btn small",
            onclick: () => { void navigator.clipboard?.writeText(bot.id); toast("Copied"); },
          }, "Copy agent id"))));
  }
  const patch = async (p: Record<string, unknown>, msg = "Saved"): Promise<boolean> => {
    try {
      const data = await api.patch<BotDetail>(`/api/bots/${bot.id}`, p);
      detailCache = { id: bot.id, data };
      await loadState();
      toast(msg);
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  };
  const name = h("input", { value: def.name, "aria-label": "Name" }) as HTMLInputElement;
  name.addEventListener("change", () => void patch({ name: name.value.trim() || def.name }));
  let editing = false;
  const instr = h("div", null);
  const renderInstr = (): void => {
    if (editing) {
      const area = h("textarea", { rows: 8, "aria-label": "Instructions" }) as HTMLTextAreaElement;
      area.value = def.instructions ?? "";
      const saveInstrBtn = h("button", {
        type: "button",
        class: "btn small primary",
        dataset: { tap: "extended" },
        onclick: () => void withButtonLoading(saveInstrBtn, async () => {
          const ok = await patch({ instructions: area.value }, "Instructions saved");
          if (ok) {
            def.instructions = area.value;
            editing = false;
            renderInstr();
          }
        }, "Saving…"),
      }, "Save") as HTMLButtonElement;
      replace(instr, area, h("div", { style: { display: "flex", gap: "8px", justifyContent: "flex-end", marginTop: "6px" } },
        h("button", { type: "button", class: "btn small", dataset: { tap: "extended" }, onclick: () => { editing = false; renderInstr(); } }, "Cancel"),
        saveInstrBtn));
      area.focus();
    } else {
      replace(instr, h("div", { class: "instructions-view" }, def.instructions?.trim() ? md(def.instructions) : h("span", { class: "muted" }, "No instructions yet. The agent follows its folder's purpose.")),
        h("button", { class: "btn small", dataset: { tap: "extended" }, style: { marginTop: "6px" }, onclick: () => { editing = true; renderInstr(); } }, icon("edit", 13), "Edit"));
    }
  };
  renderInstr();

  // Colour: twelve characters of the agent's own shape in the quiet pose (LOOK L4.8, SPEC S4.3).
  const groups = agentGroups();
  const shape = crewShape(bot, groups);
  const group = agentGroup(bot);
  const colorItems = Object.keys(COLOR_VAR).map((colorName) => ({
    value: colorName,
    el: h("button", { "aria-label": colorName },
      crew({ ...bot, color: colorName }, 40, { pose: "quiet", shape })) as HTMLButtonElement,
  }));
  wireRadioGroup(colorItems, def.color ?? "teal", (colorName) => {
    def.color = colorName;
    const headCrew = document.querySelector<HTMLElement>(".bot-settings-head .crew");
    if (headCrew && COLOR_VAR[colorName]) headCrew.style.setProperty("--crew-color", COLOR_VAR[colorName]!);
    void patch({ color: colorName });
  });
  const colorsEl = h("div", { class: "colors", role: "radiogroup", "aria-label": "Colour" },
    colorItems.map((i) => i.el));

  // Model: the providers and models the bots' T3 reports, with each model's effort levels.
  const vaultDefault = store.get().defaultModel;
  const vaultProviderName = PROVIDER_SHORT[vaultDefault?.provider ?? "claude"] ?? vaultDefault?.provider ?? "Claude";
  let providerVal = def.model?.provider ?? "";
  let thinkingVal = def.model?.thinking ?? "";
  const model = h("select", { "aria-label": "Model" }) as HTMLSelectElement;
  const effortGroup = h("div", { class: "chips", role: "radiogroup", "aria-label": "Effort" });

  const saveModel = (): void => {
    const m: Record<string, string> = {};
    if (providerVal) m.provider = providerVal;
    if (providerVal && model.value) m.model = model.value;
    if (thinkingVal) m.thinking = thinkingVal;
    def.model = Object.keys(m).length ? m : undefined;
    void patch({ model: Object.keys(m).length ? m : null }, "Model saved");
  };

  const fillEfforts = (list: ModelChoice[]): void => {
    const chosen = list.find((m) => m.model === model.value) ?? list.find((m) => m.isDefault) ?? list[0];
    const efforts = chosen?.efforts.length
      ? chosen.efforts
      : ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: formatEffort(id) }));
    thinkingVal = efforts.some((e) => e.id === def.model?.thinking) ? def.model!.thinking! : "";
    const effortItems = [
      { value: "", el: h("button", { class: "chip" }, "Default") as HTMLButtonElement },
      ...efforts.map((e) => ({ value: e.id, el: h("button", { class: "chip" }, formatEffort(e.id, e.label)) as HTMLButtonElement })),
    ];
    wireRadioGroup(effortItems, thinkingVal, (val) => {
      thinkingVal = val;
      saveModel();
    });
    replace(effortGroup, effortItems.map((i) => i.el));
  };

  const fill = (): void => {
    const p = providerVal || vaultDefault?.provider || "claude";
    const list = models.filter((m) => m.provider === p);
    replace(model, h("option", { value: "" }, "Default model"), list.map((m) => h("option", { value: m.model }, m.label)));
    model.value = def.model?.provider === providerVal && list.some((m) => m.model === def.model?.model) ? def.model!.model! : "";
    fillEfforts(list);
  };
  fill();

  const readySet = new Set(availability.filter((p) => p.ready).map((p) => p.provider));
  const hasAvailability = roomsTeam && availability.length > 0;
  const providerItems = [
    { value: "", el: h("button", { dataset: { tap: "extended" } }, `Vault default (${vaultProviderName})`) as HTMLButtonElement },
    { value: "claude", el: h("button", { dataset: { tap: "extended" }, disabled: hasAvailability && !readySet.has("claude") && providerVal !== "claude" }, "Claude") as HTMLButtonElement },
    { value: "codex", el: h("button", { dataset: { tap: "extended" }, disabled: hasAvailability && !readySet.has("codex") && providerVal !== "codex" }, "Codex") as HTMLButtonElement },
    { value: "antigravity", el: h("button", { dataset: { tap: "extended" }, disabled: hasAvailability && !readySet.has("antigravity") && providerVal !== "antigravity" }, "Antigravity") as HTMLButtonElement },
  ];
  wireRadioGroup(providerItems, providerVal, (val) => {
    providerVal = val;
    def.model = providerVal ? { provider: providerVal } : undefined;
    fill();
    saveModel();
  });
  const providerGroup = h("div", { class: "seg", role: "radiogroup", "aria-label": "Provider" },
    providerItems.map((i) => i.el));

  model.addEventListener("change", () => {
    const p = providerVal || vaultDefault?.provider || "claude";
    const list = models.filter((m) => m.provider === p);
    fillEfforts(list);
    saveModel();
  });

  // Can write: two radio cards.
  const folderScopeTitle = bot.kind === "vault" ? "What no other agent looks after" : bot.kind === "page" ? "This page" : "This folder";
  let scopeVal: "folder" | "vault" = def.write_scope === "vault" ? "vault" : "folder";
  const scopeLabel = (v: "folder" | "vault"): string => (v === "vault" ? "The whole vault" : folderScopeTitle);
  const permWriteText = document.createTextNode(`Can read: whole vault · Can write: ${scopeLabel(scopeVal)}`);
  const scopeItems: { value: "folder" | "vault"; el: HTMLButtonElement }[] = [
    {
      value: "folder",
      el: h("button", { class: "choice-card" },
        h("span", { class: "choice-title" }, folderScopeTitle),
        h("span", { class: "choice-line" }, "It is told to stay inside. Changes elsewhere are flagged on Home.")) as HTMLButtonElement,
    },
    {
      value: "vault",
      el: h("button", { class: "choice-card" },
        h("span", { class: "choice-title" }, "The whole vault"),
        h("span", { class: "choice-line" }, "It may change any page.")) as HTMLButtonElement,
    },
  ];
  wireRadioGroup(scopeItems, scopeVal, (val) => {
    scopeVal = val;
    def.write_scope = val;
    permWriteText.textContent = `Can read: whole vault · Can write: ${scopeLabel(val)}`;
    void patch({ write_scope: val });
  });
  const scopeGroup = h("div", { class: "choice-row", role: "radiogroup", "aria-label": "Can write" },
    scopeItems.map((i) => i.el));

  // Last group: Pause, archive, remove.
  const pauseDesc = h("span", { class: "action-desc" },
    def.paused ? "Scheduled and file triggers are paused." : "Pause scheduled and file triggers without deleting them.");
  const pauseBtn = h("button", {
    type: "button",
    class: "btn small",
    onclick: async () => {
      const nextPaused = !def.paused;
      const saved = await withButtonLoading(pauseBtn, () => patch({ paused: nextPaused }, nextPaused ? "Paused" : "Resumed"));
      if (!saved) return;
      def.paused = nextPaused;
      pauseBtn.textContent = nextPaused ? "Resume triggers" : "Pause triggers";
      pauseDesc.textContent = nextPaused
        ? "Scheduled and file triggers are paused."
        : "Pause scheduled and file triggers without deleting them.";
      const fresh = botById(bot.id) ?? { ...bot, paused: nextPaused };
      const statusEl = document.querySelector<HTMLElement>(".bot-settings-head .status");
      if (statusEl) {
        const stateLabel = stateText(fresh);
        const convLabel = `${fresh.conversations} conversation${fresh.conversations === 1 ? "" : "s"}`;
        statusEl.title = `${stateLabel} · ${convLabel}`;
        replace(statusEl,
          `${stateLabel} · `,
          h("span", { class: "nowrap" }, convLabel));
      }
      const headCrew = document.querySelector<HTMLElement>(".bot-settings-head .crew");
      if (headCrew) headCrew.classList.toggle("paused", nextPaused);
    },
  }, def.paused ? "Resume triggers" : "Pause triggers") as HTMLButtonElement;

  const actionRow = (label: string, desc: string | HTMLElement, btn: HTMLElement): HTMLElement =>
    h("div", { class: "action-row" },
      h("div", { class: "action-info" },
        h("div", { class: "action-label" }, label),
        typeof desc === "string" ? h("span", { class: "action-desc" }, desc) : desc),
      btn);

  const actionRows: HTMLElement[] = [
    actionRow("Triggers", pauseDesc, pauseBtn),
  ];
  if (bot.kind !== "vault") {
    if (bot.archived) {
      actionRows.push(actionRow(
        "Archive",
        "Bring this agent back out of the archive.",
        h("button", {
          type: "button",
          class: "btn small",
          onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => restoreFolder(bot.path), "Restoring…"),
        }, "Restore"),
      ));
    } else {
      actionRows.push(actionRow(
        "Archive",
        `Move this ${bot.kind === "page" ? "page" : "folder"} to the archive and pause its agent. You can restore it later.`,
        h("button", {
          type: "button",
          class: "btn small",
          onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => archiveFolder(bot.path)),
        }, "Move to archive"),
      ));
    }
    actionRows.push(actionRow(
      "Remove agent",
      "The files stay as they are. Conversations and memory are kept if you add an agent again.",
      h("button", {
        type: "button",
        class: "btn small danger",
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => removeAgent(bot.id, bot.name)),
      }, "Remove agent"),
    ));
  }
  actionRows.push(actionRow(
    "Agent id",
    "Copy this agent's identifier to the clipboard.",
    h("button", {
      type: "button",
      class: "btn small",
      onclick: () => { void navigator.clipboard?.writeText(bot.id); toast("Copied"); },
    }, "Copy agent id"),
  ));

  return h("div", null,
    def.needs_review ? h("div", { class: "card", style: { marginBottom: "14px" } },
      h("div", { class: "card-head" }, icon("alert", 14), "This agent's definition changed outside Peers, or arrived with automation"),
      h("div", { class: "card-body" }, "Check its triggers and write scope, then confirm to switch them on."),
      h("button", {
        type: "button",
        class: "btn small primary",
        dataset: { tap: "extended" },
        style: { marginTop: "8px" },
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => patch({ needs_review: false }, "Confirmed"), "Confirming…"),
      }, "Confirm")) : null,
    h("div", { class: "field" }, h("label", null, "Name"), name,
      h("span", { class: "hint" }, "Write @ and this name in any chat to send that message to this agent too.")),
    h("div", { class: "field" }, h("span", { class: "label" }, "Colour"),
      colorsEl,
      group ? h("span", { class: "hint" }, `Its shape comes from its folder, ${group}.`) : null),
    h("div", { class: "field" }, h("span", { class: "label" }, "Instructions"), instr,
      h("span", { class: "hint" }, "Given to the agent at the start of every conversation.")),
    h("div", { class: "field" },
      h("span", { class: "label" }, roomsTeam ? `Defaults for new conversations with ${bot.name}` : "Model for new conversations"),
      providerGroup,
      roomsTeam ? renderProviderAvailability(availability) : null,
      h("div", { class: "sub-field" }, h("label", null, "Model"), model),
      h("div", { class: "sub-field" }, h("span", { class: "label" }, "Effort"), effortGroup),
      h("span", { class: "hint" }, roomsTeam
        ? (store.get().users.length > 1
            ? `Affects everyone who starts a new conversation with ${bot.name}. Existing conversations keep their model.`
            : "Existing conversations keep their model. Change an active conversation from its chat composer.")
        : "A conversation keeps its model. Change it in the chat.")),
    h("div", { class: "field" }, h("span", { class: "label" }, "Can write"), scopeGroup,
      h("span", { class: "hint" }, "The agent is told to stay inside these folders. Changes it makes elsewhere are flagged on Home.")),
    h("div", { class: "perm-line" }, icon("eye", 13), permWriteText),
    bot.front ? h("div", { class: "perm-line" }, icon("file", 13), "Front page: ",
      h("a", { href: "#", onclick: (e: Event) => { e.preventDefault(); go({ view: "page", path: bot.front! }); } }, bot.front)) : null,
    h("div", { class: "action-group" },
      h("h3", { class: "action-group-title" }, "Pause, archive, remove"),
      actionRows));
}

/** Forget cached bot details, so a settings page reload shows fresh values. */
export function clearBotDetail(): void {
  detailCache = undefined;
}
