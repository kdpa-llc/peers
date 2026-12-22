/** A sidebar popover for one addressed question (LAYOUT.md §19.7). */
import { h, replace, replaceAround } from "../lib/dom.ts";
import { readSafeAreaInsets } from "../lib/duo-browser.ts";
import { CHOICE_REST_MS } from "../lib/redraw-hold.ts";
import { requestCardPosition, type RequestCardArea, type SidebarRequest } from "../lib/request-card.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { evidence, outcomeNotice } from "./rooms-decision.ts";
import { botById, sidebarForm, store } from "../state.ts";
import type { BotStatus, TodayAsk } from "../types.ts";
import { duoOverlayBounds, openAgentPlace } from "./common.ts";
import { canSendScopedChoiceClick, deferRequestCardRedraw } from "./home.ts";
import { askAnswerButtons, onAskFlightExpire, openAgentChat } from "./today.ts";

const CARD_ID = "sidebar-request";
const MOUSE_SERIES_MS = 500;
const TAP_SERIES_MS = 300;
let stopDismissalGuard: (() => void) | undefined;
let openCard: {
  anchor: string;
  ask: SidebarRequest;
  close: (restoreFocus?: boolean) => void;
  alreadyAnswered: () => void;
  refreshChoices: () => void;
} | undefined;

function sameRequest(a: TodayAsk, b: SidebarRequest): boolean {
  return a.bot_id === b.bot_id && a.thread_id === b.thread_id && a.message_id === b.message_id;
}

function anchorFor(key: string): HTMLButtonElement | null {
  return document.querySelector(`.app-rail [data-request-anchor="${CSS.escape(key)}"]`);
}

function isShown(el: HTMLElement | null): el is HTMLElement {
  return !!el?.getClientRects().length && !el.closest("[inert]") && getComputedStyle(el).visibility === "visible";
}

function consume(e: Event): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

/** Keep the rest of a dismissal out of the page after the card has closed. */
function guardDismissal(press: PointerEvent, dismissal: MouseEvent, releasePending: boolean): void {
  stopDismissalGuard?.();
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  const touch = press.pointerType === "touch";
  let deadline = dismissal.timeStamp + (touch ? TAP_SERIES_MS : MOUSE_SERIES_MS);
  let blocked: PointerEvent | undefined = press;
  let touchId: number | undefined;
  let legacyBlocked = true;
  let newerCompatiblePress = false;
  let releaseTimer = 0;
  const timer = window.setTimeout(() => { if (!blocked) stop(); }, Math.max(0, deadline - performance.now()));
  function stop(): void {
    clearTimeout(timer);
    clearTimeout(releaseTimer);
    listeners.abort();
    stopDismissalGuard = undefined;
  }
  function clearRelease(): void {
    clearTimeout(releaseTimer);
    releaseTimer = 0;
    blocked = undefined;
    touchId = undefined;
    legacyBlocked = false;
    newerCompatiblePress = false;
  }
  function finishRelease(): void {
    clearTimeout(releaseTimer);
    // The browser still has compatible mouse or touch events and click to dispatch.
    releaseTimer = window.setTimeout(endPress, 0);
  }
  function endPress(): void {
    clearRelease();
    if (performance.now() >= deadline) stop();
  }
  function isBlockedPointer(e: PointerEvent): boolean {
    return blocked?.pointerId === e.pointerId && blocked.pointerType === e.pointerType;
  }
  stopDismissalGuard = stop;
  if (!releasePending) finishRelease();
  window.addEventListener("keydown", () => {
    deadline = 0;
    clearTimeout(timer);
    if (!blocked) stop();
  }, capture);
  window.addEventListener("blur", (e) => { if (e.target === window) endPress(); }, capture);
  document.addEventListener("visibilitychange", () => { if (document.hidden) endPress(); }, capture);
  window.addEventListener("pointerdown", (e) => {
    // The mouse reuses its ID. A new first finger can have a fresh ID even if
    // the previous finger's release was dispatched outside this window.
    if (releaseTimer || isBlockedPointer(e) || (touch && e.pointerType === "touch" && e.isPrimary)) clearRelease();
    if (blocked || (touch && !e.isPrimary)
        || e.timeStamp > deadline || e.pointerType !== press.pointerType || e.button !== press.button
        || Math.hypot(e.clientX - press.clientX, e.clientY - press.clientY) > (touch ? 24 : 8)) {
      legacyBlocked = false;
      if (blocked && touch === (e.pointerType === "touch")) newerCompatiblePress = true;
      if (!blocked && performance.now() >= deadline) stop();
      return;
    }
    blocked = e;
    legacyBlocked = true;
    // Cancel the default as well as propagation. Chromium then skips the compatible mousedown.
    consume(e);
    // Keep the release here when the pointer crosses into a space's frame.
    if (e.isTrusted) document.body.setPointerCapture(e.pointerId);
  }, capture);
  for (const type of ["pointermove", "gotpointercapture", "lostpointercapture"] as const) {
    window.addEventListener(type, (e) => {
      if (isBlockedPointer(e) && (type !== "pointermove" || e.buttons)) consume(e);
    }, capture);
  }
  for (const type of ["pointerup", "pointercancel"] as const) {
    window.addEventListener(type, (e) => {
      const taken = isBlockedPointer(e);
      legacyBlocked = taken && !newerCompatiblePress;
      if (!taken) return;
      consume(e);
      finishRelease();
    }, capture);
  }
  if (touch) for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) {
    window.addEventListener(type, (e) => {
      if (!blocked) return;
      const changed = Array.from(e.changedTouches);
      if (type === "touchstart" && touchId === undefined) {
        // Touch IDs and PointerEvent IDs are different. The paired touchstart
        // names the contact at the taken pointerdown's position.
        const start = blocked;
        const matches = changed.filter((t) => Math.hypot(t.clientX - start.clientX, t.clientY - start.clientY) < 1);
        if (matches.length === 1) touchId = matches[0]!.identifier;
      }
      if (changed.length && changed.every((t) => t.identifier === touchId)) consume(e);
    }, { ...capture, passive: false });
  }
  window.addEventListener("mousemove", (e) => {
    if (legacyBlocked && e.buttons) consume(e);
  }, capture);
  for (const type of ["mousedown", "mouseup", "click", "auxclick", "dblclick", "contextmenu", "selectstart", "dragstart"]) {
    window.addEventListener(type, (e) => {
      if (!blocked) return;
      if (e instanceof PointerEvent && e.pointerId > 0 ? e.pointerId !== blocked.pointerId : !legacyBlocked) return;
      if (e instanceof MouseEvent && e.button !== blocked.button && e.button >= 0) return;
      consume(e);
    }, { ...capture, passive: false });
  }
}

function shownAnchor(key: string): HTMLButtonElement | undefined {
  const el = anchorFor(key);
  if (!isShown(el)) return;
  const box = el.getBoundingClientRect();
  const rail = el.closest(".app-rail")!.getBoundingClientRect();
  const list = el.closest(".tree-scroll")?.getBoundingClientRect() ?? rail;
  const vv = window.visualViewport;
  const left = vv?.offsetLeft ?? 0;
  const top = vv?.offsetTop ?? 0;
  if (box.right > Math.max(left, rail.left, list.left)
    && box.left < Math.min(left + (vv?.width ?? innerWidth), rail.right, list.right)
    && box.bottom > Math.max(top, rail.top, list.top)
    && box.top < Math.min(top + (vv?.height ?? innerHeight), rail.bottom, list.bottom)) return el;
}

export function requestCardTrigger(
  bot: BotStatus,
  kind: "face" | "row",
  ask: SidebarRequest | undefined,
  label: string,
) {
  const key = `${kind}:${bot.id}`;
  const expanded = openCard?.anchor === key;
  return {
    "aria-label": ask ? `${label}, opens question card. ${ask.question}` : kind === "face" ? label : undefined,
    "aria-haspopup": ask || expanded ? "dialog" : undefined,
    "aria-expanded": ask || expanded ? String(expanded) : undefined,
    "aria-controls": expanded ? CARD_ID : undefined,
    dataset: { ...(kind === "face" ? { bot: bot.id } : {}), requestAnchor: key, ...(ask ? { hasRequest: "1" } : {}) },
    ref: (button: HTMLButtonElement): void => {
      button.onkeydown = (e) => {
        if ((ask || expanded) && e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
      };
      button.onclick = (e) => {
        if (openCard?.anchor === key) {
          openCard.close();
        } else if (ask) {
          openRequestCard(ask, bot, key, e.currentTarget as HTMLButtonElement);
        } else {
          openAgentPlace(botById(bot.id) ?? bot);
        }
      };
    },
  };
}

/** Repaint around a focused face without detaching it or focusing it a second time. */
export function repaintSidebarAgents(host: HTMLElement, content: DocumentFragment): Map<HTMLElement, HTMLElement> {
  const kept = new Map<HTMLElement, HTMLElement>();
  const active = document.activeElement;
  const key = active instanceof HTMLButtonElement && host.contains(active) && active.dataset.requestAnchor;
  const next = key ? content.querySelector<HTMLElement>(`[data-request-anchor="${CSS.escape(key)}"]`) : null;
  const branch = (node: HTMLElement, end: ParentNode): HTMLElement[] => {
    const path = [node];
    while (node.parentNode !== end && node.parentElement) {
      node = node.parentElement;
      path.push(node);
    }
    return path;
  };
  const previousPath = key && active instanceof HTMLElement ? branch(active, host) : [];
  const nextPath = next ? branch(next, content) : [];
  if (!nextPath.length || next?.closest("details:not([open])") || previousPath.length !== nextPath.length
      || previousPath.some((el, i) => el.tagName !== nextPath[i].tagName)) {
    replace(host, content);
    return kept;
  }

  for (const [i, el] of previousPath.entries()) {
    const fresh = nextPath[i];
    for (const name of el.getAttributeNames()) {
      if (!fresh.hasAttribute(name)) el.removeAttribute(name);
    }
    for (const { name, value } of fresh.attributes) {
      if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    }
    el.onclick = fresh.onclick;
    el.onkeydown = fresh.onkeydown;
    el.oncontextmenu = fresh.oncontextmenu;
    if (i > 0) replaceAround(el, fresh, previousPath[i - 1], nextPath[i - 1]);
    else if (!el.isEqualNode(fresh)) el.replaceChildren(...fresh.childNodes);
    kept.set(fresh, el);
  }
  replaceAround(host, content, previousPath.at(-1)!, nextPath.at(-1)!);
  return kept;
}

function cardGeometry(anchor: HTMLButtonElement): {
  origin: { left: number; top: number }; area: RequestCardArea;
} {
  const rect = anchor.getBoundingClientRect();
  const sidebar = anchor.closest(".app-rail")!.getBoundingClientRect();
  const bounds = duoOverlayBounds(rect.left + rect.width / 2, rect.top + rect.height / 2);
  const safe = readSafeAreaInsets();
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const top = viewport?.offsetTop ?? 0;
  return {
    origin: { left: sidebar.right + 8, top: rect.top },
    area: {
      minX: Math.max(bounds.minX, safe.left + 8, left + 8),
      minY: Math.max(bounds.minY, safe.top + 8, top + 8),
      maxX: Math.min(bounds.maxX, window.innerWidth - safe.right - 8, left + (viewport?.width ?? innerWidth) - 8),
      maxY: Math.min(bounds.maxY, window.innerHeight - safe.bottom - 8, top + (viewport?.height ?? innerHeight) - 8),
    },
  };
}

function openRequestCard(ask: SidebarRequest, bot: BotStatus, key: string, anchor: HTMLButtonElement): void {
  stopDismissalGuard?.();
  openCard?.close(false);
  const { route, duo, sideView } = store.get();
  const form = sidebarForm();
  let restUntil = 0;
  let restTimer = 0;
  let answered = false;
  let displayedAnswered = false;
  let choicesNeedRefresh = false;
  const stillOpen = (): boolean => {
    const asks: readonly TodayAsk[] = store.get().today?.needs_you?.asks ?? [];
    return !answered && asks.some((entry) => sameRequest(entry, ask));
  };
  const actions = h("div", { class: "request-card-choices" });
  const pick = (run: () => void): void => {
    close();
    store.set({ treeOpen: false });
    run();
  };
  const samePlace = (): boolean => {
    const s = store.get();
    return s.route === route && s.duo.mode === duo.mode && sidebarForm(s) === form && s.sideView === sideView;
  };
  const focusTrigger = (followLayout = false): void => {
    let focused: HTMLElement | undefined;
    const restore = (): void => {
      const team = [".app-rail .ar-toggle", ".tabbar [data-tab='agents']", ".duo-rail-nav [aria-label='Team']",
        ".duo-deck-bar .deck-btn[aria-expanded]"];
      focused = shownAnchor(key) ?? team.map((selector) => document.querySelector<HTMLElement>(selector)).find(isShown);
      if (!focused) {
        const { screen, tab } = store.get();
        const headerSelector = screen === "chat" ? "#app > .bot-pane .bot-head"
          : screen === "root" && tab !== "home" ? "#app > .tree-pane .side-top"
          : "#app > .page-pane :is(.page-head, .home-head, .needs-head)";
        focused = [...document.querySelectorAll<HTMLElement>(headerSelector)].filter(isShown)
          .flatMap((header) => [...header.querySelectorAll<HTMLElement>("button:enabled, a[href]")])
          .find(isShown);
      }
      if (focused !== document.activeElement) focused?.focus({ preventScroll: true });
    };
    const app = document.getElementById("app");
    if (!followLayout || !app) {
      restore();
      return;
    }

    // Viewport events can redraw the cover rail more than once, replacing its
    // Team button. Follow the DOM commits before paint while we own the focus.
    let formChanged = !samePlace();
    let awaitingViewport = duo.mode !== "none";
    let viewportFrame = 0;
    const handoff = new AbortController();
    // The Duo attributes can change before the store draws the new controls.
    const redraw = new MutationObserver(() => queueMicrotask(afterRedraw));
    function afterRedraw(): void {
      if (handoff.signal.aborted) return;
      if (openCard || store.get().route !== route) {
        stop();
        return;
      }
      formChanged ||= !samePlace();
      if (keepCurrentFocus() || !formChanged) return;
      const drawn = store.get().duo;
      if (awaitingViewport && drawn.mode === "none" && (drawn.width !== innerWidth || drawn.height !== innerHeight)) {
        // An intermediate resize can publish an ordinary layout at a size the browser has already left.
        // Wait for the covering redraw, or let the ordinary layout take focus at the next paint.
        if (!viewportFrame) viewportFrame = requestAnimationFrame(() => {
          awaitingViewport = false;
          afterRedraw();
        });
        return;
      }
      cancelAnimationFrame(viewportFrame);
      awaitingViewport = false;
      restore();
    }
    function keepCurrentFocus(): boolean {
      const active = document.activeElement;
      const shown = active !== document.body && active?.isConnected && active.getClientRects().length
        && !active.closest("[inert]") && getComputedStyle(active).visibility === "visible";
      if (!(active instanceof HTMLIFrameElement) && !shown) return false;
      if (active !== focused) stop();
      return true;
    }
    function stop(): void {
      redraw.disconnect();
      cancelAnimationFrame(viewportFrame);
      handoff.abort();
    }
    redraw.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-duo-mode", "data-duo-rail"] });
    const capture = { capture: true, signal: handoff.signal };
    document.addEventListener("focusin", (e) => {
      if (e.target !== focused) stop();
    }, capture);
    // Focus can enter a space without dispatching focusin on this document.
    window.addEventListener("blur", stop, { signal: handoff.signal });
    document.addEventListener("keydown", stop, capture);
    document.addEventListener("pointerdown", stop, capture);
    if (formChanged) queueMicrotask(afterRedraw);
    else {
      if (!keepCurrentFocus()) restore();
      // Ordinary closes need no observer beyond the next rendering opportunity.
      requestAnimationFrame(() => { if (!formChanged) stop(); });
    }
  };
  const card = h("section", {
    class: "request-card", id: CARD_ID, role: "dialog",
    "aria-labelledby": `${CARD_ID}-name`, "aria-describedby": `${CARD_ID}-question`, tabindex: -1,
  },
    h("div", { class: "request-card-name", id: `${CARD_ID}-name` }, `${bot.name} asks`),
    h("p", { class: "request-card-question", id: `${CARD_ID}-question` }, ask.question),
    roomsEnabled("decisions") && (ask.why || ask.caution)
      ? h("p", { class: "room-explanation" }, [ask.why, ask.caution].filter(Boolean).join(" ")) : null,
    roomsEnabled("decisions") && ask.source_count ? evidence({
      key: ask.message_id, sourceCount: ask.source_count,
      answers: { botId: bot.id, threadId: ask.thread_id, messageId: ask.message_id, choices: ask.answers },
    }, "sidebar") : null,
    actions,
    h("div", { class: "request-card-links" },
      h("button", { class: "btn quiet", type: "button", onclick: () => pick(() => openAgentChat(bot.id, ask.thread_id)) }, "Open conversation"),
      h("button", { class: "btn quiet", type: "button", onclick: () => pick(() => openAgentPlace(botById(bot.id) ?? bot)) }, `Go to ${bot.name}`)));

  function restChoices(): void {
    restUntil = Date.now() + CHOICE_REST_MS;
    card.classList.add("choices-resting");
    clearTimeout(restTimer);
    restTimer = window.setTimeout(() => card.classList.remove("choices-resting"), CHOICE_REST_MS);
  }

  function drawChoices(): void {
    actions.removeAttribute("aria-busy");
    if (!stillOpen()) {
      answered = true;
      displayedAnswered = true;
      if (actions.contains(document.activeElement)) card.focus({ preventScroll: true });
      replace(actions, roomsEnabled("decisions") ? outcomeNotice(ask.thread_id, ask.message_id) : h("div", { role: "status" }, "Already answered"));
      return;
    }
    replace(actions, ...askAnswerButtons(
      { botId: bot.id, threadId: ask.thread_id, messageId: ask.message_id, choices: ask.answers },
      actions,
      (i) => !roomsEnabled("decisions") && i === 0 ? "btn primary" : "btn",
      undefined,
      undefined,
      {
        canSendClick: (e, btn) => stillOpen() && canSendScopedChoiceClick(e, btn, restUntil),
        focusAfter: () => {
          if (!openCard && samePlace() && document.activeElement === document.body) focusTrigger();
        },
        onPostAnswered: (result) => {
          const active = openCard;
          if (!active || !sameRequest(active.ask, ask)) return;
          if (result === "sent") active.close();
          else active.alreadyAnswered();
        },
        onDetachedFailure: () => {
          const active = openCard;
          if (active && sameRequest(active.ask, ask)) active.refreshChoices();
        },
      },
    ));
  }

  function renderUpdate(refreshChoices = false): void {
    choicesNeedRefresh ||= refreshChoices;
    const trigger = shownAnchor(key);
    if (!trigger) {
      close();
      return;
    }
    const { origin, area } = cardGeometry(trigger);
    const box = card.getBoundingClientRect();
    if (!requestCardPosition(origin, area, box)) {
      close();
      return;
    }
    if (deferRequestCardRedraw(card, () => renderUpdate())) {
      // A hold may leave choices where they were only while the whole card still fits.
      const current = requestCardPosition(box, area, box);
      if (!current || current.left !== box.left || current.top !== box.top) close();
      return;
    }
    if (choicesNeedRefresh || (answered && !displayedAnswered)) {
      choicesNeedRefresh = false;
      drawChoices();
      if (!answered) restChoices();
    }
    placeCard(origin, area);
  }

  function placeCard(origin: { left: number; top: number }, area: RequestCardArea): void {
    const before = card.getBoundingClientRect();
    const next = requestCardPosition(origin, area, before);
    if (!next) {
      close();
      return;
    }
    if (before.left === next.left && before.top === next.top) return;
    card.style.left = `${next.left}px`;
    card.style.top = `${next.top}px`;
    if (!answered) restChoices();
  }

  function sync(): void {
    if (!samePlace()) {
      close(store.get().route === route);
      return;
    }
    if (!stillOpen()) answered = true;
    renderUpdate();
  }

  const listeners = new AbortController();
  const { signal } = listeners;
  const rail = anchor.closest(".app-rail")!;
  const resize = new ResizeObserver(sync);
  const listChanges = new MutationObserver(sync);
  const stopStore = store.on([
    "route", "duo", "layoutTick", "sideView", "treeMode", "treeOpen", "duoInlineTreeHidden",
    "botCollapsed", "homeChat", "today", "bots", "agentFilter", "agentExpanded", "page",
  ], () => queueMicrotask(() => { if (card.isConnected) sync(); }));
  const stopFlight = onAskFlightExpire(() => {
    if (!answered && actions.hasAttribute("aria-busy")) renderUpdate(true);
  });
  function close(restoreFocus = true): void {
    if (openCard?.close !== close) return;
    openCard = undefined;
    listeners.abort();
    resize.disconnect();
    listChanges.disconnect();
    stopStore();
    stopFlight();
    clearTimeout(restTimer);
    card.remove();
    const trigger = anchorFor(key);
    trigger?.removeAttribute("aria-controls");
    if (trigger?.dataset.hasRequest) trigger.setAttribute("aria-expanded", "false");
    else {
      trigger?.removeAttribute("aria-expanded");
      trigger?.removeAttribute("aria-haspopup");
    }
    if (restoreFocus) focusTrigger(true);
  }
  const capture = { capture: true, signal };
  const inCard = (e: Event): boolean => e.target instanceof Node && card.contains(e.target);
  let outsidePress: PointerEvent | undefined;
  let outsidePressHeld = false;
  window.addEventListener("pointerdown", (e) => {
    const outside = !inCard(e);
    if (e.isPrimary) {
      outsidePress = outside ? e : undefined;
      outsidePressHeld = outside;
    }
    if (!outside) return;
    consume(e);
    // Keep the rest of this press on the body even if a redraw closes the card first.
    if (e.isTrusted) document.body.setPointerCapture(e.pointerId);
  }, capture);
  window.addEventListener("pointerup", (e) => {
    if (outsidePress?.pointerId === e.pointerId) outsidePressHeld = false;
    if (outsidePress || !inCard(e)) consume(e);
  }, capture);
  window.addEventListener("pointercancel", (e) => {
    if (outsidePress || !inCard(e)) {
      consume(e);
      close();
    }
  }, capture);
  // Safari can dispatch these separately from the pointer events.
  for (const type of ["mousedown", "mouseup", "selectstart"]) {
    window.addEventListener(type, (e) => {
      if (outsidePress || !inCard(e)) consume(e);
    }, capture);
  }
  for (const type of ["touchstart", "touchend", "touchcancel"]) {
    window.addEventListener(type, (e) => {
      if (outsidePress || !inCard(e)) e.stopImmediatePropagation();
    }, capture);
  }
  const dismissOnClick = (e: MouseEvent): void => {
    if (!(e.target instanceof Node) || (inCard(e) && !outsidePress)) return;
    consume(e);
    const press = outsidePress;
    const triggerPress = (press?.target instanceof Element ? press.target : e.target.parentElement)
      ?.closest("[data-request-anchor]") === anchorFor(key);
    close();
    if (press && !triggerPress) guardDismissal(press, e, outsidePressHeld);
  };
  window.addEventListener("click", dismissOnClick, capture);
  window.addEventListener("auxclick", dismissOnClick, capture);
  window.addEventListener("contextmenu", (e) => {
    if (outsidePress || !inCard(e)) dismissOnClick(e);
  }, capture);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      consume(e);
      const buttons = [...card.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const index = buttons.findIndex((button) => button === document.activeElement);
      const next = e.shiftKey
        ? (index <= 0 ? buttons.length - 1 : index - 1)
        : (index + 1) % buttons.length;
      buttons[next]?.focus();
    } else if (e.key === "Escape" || (!inCard(e) && !["Alt", "Control", "Meta", "Shift"].includes(e.key))) {
      consume(e);
      close();
    }
  }, capture);
  card.addEventListener("keydown", (e) => e.stopPropagation(), { signal });
  window.addEventListener("resize", sync, { signal });
  window.visualViewport?.addEventListener("resize", sync, { signal });
  window.visualViewport?.addEventListener("scroll", sync, { signal });
  document.addEventListener("scroll", (e) => {
    if (e.target instanceof Element && e.target.matches(".app-rail .tree-scroll")) sync();
  }, { capture: true, passive: true, signal });

  openCard = {
    anchor: key, ask, close, refreshChoices: () => renderUpdate(true),
    alreadyAnswered: () => { answered = true; sync(); },
  };
  anchor.setAttribute("aria-expanded", "true");
  anchor.setAttribute("aria-controls", CARD_ID);
  document.body.append(card);
  drawChoices();
  const { origin, area } = cardGeometry(anchor);
  placeCard(origin, area);
  if (!card.isConnected) return;
  resize.observe(card);
  resize.observe(rail);
  listChanges.observe(rail, { childList: true, subtree: true });
  restChoices();
  card.focus({ preventScroll: true });
}
