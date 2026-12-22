/** Home (ordinary mode & iPhone Duo): card grid, request rows, lead-and-compact, and "Your team" (LAYOUT.md C8, C12). */
import {
  homeLayoutFor, type HomeLayoutSpec,
} from "../lib/agents.ts";
import { roomTools } from "./header-tools.ts";
import { bookHomeView, homeView } from "./home-view.ts";
import { commandFieldLabel } from "../lib/command-bar.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { CHOICE_REST_MS, ChoicePressGuard, didChoiceButtonsMove, parseTransformOffset, RedrawHold, type ChoiceButtonBox } from "../lib/redraw-hold.ts";
import { fail, go, isMobile, isPhoneTabMode, loadToday, persist, saved, store, type State } from "../state.ts";
import type { BotStatus, MorningBrief } from "../types.ts";
import { skeletonLines } from "./common.ts";
import { openVaultMenu } from "./menus.ts";
import { openPalette } from "./palette.ts";
import {
  formatShortTodayDate, openAgentChat,
} from "./today.ts";

let wasHomeVisible = true;
let homeReentering = false;
let wasNeedsActive = false;

/** Consume and clear the re-entry flag set when Home was left via tab, screen, or route change. */
export function consumeHomeReentering(): boolean {
  const v = homeReentering;
  homeReentering = false;
  return v;
}

function isHomeActive(): boolean {
  const s = store.get();
  return s.route.view === "today" && (!isMobile() || (s.tab === "home" && s.screen === "root"));
}

store.on(["route", "tab", "screen", "duo"], (s) => {
  const needsActive = s.route.view === "needs";
  if (wasNeedsActive !== needsActive) {
    homeTouchActive = false;
    homeTouchScrolled = false;
    homeRedrawHold.releaseNow();
  }
  wasNeedsActive = needsActive;
  const visible = isHomeActive();
  if (!visible) {
    wasHomeVisible = false;
    homeReentering = true;
    choiceRestUntil = 0;
    if (!needsActive) {
      homeTouchActive = false;
      homeTouchScrolled = false;
      homeRedrawHold.releaseNow();
    }
    if (typeof window !== "undefined") clearTimeout(choiceRestTimer);
    choiceRestTimer = undefined;
  } else if (!wasHomeVisible) {
    wasHomeVisible = true;
    store.set({ layoutTick: s.layoutTick + 1 });
  }
});

const homeRedrawHold = new RedrawHold({
  maxHoldMs: 1000,
  maxScrollHoldMs: 10_000,
  postReleaseMs: 350,
  scrollRestMs: 150,
  hasScrollEnd: typeof window !== "undefined" && "onscrollend" in window,
  isActive: () => isHomeActive() || store.get().route.view === "needs",
});
const choicePressGuard = new ChoicePressGuard<HTMLButtonElement>();
const rowPressGuard = new ChoicePressGuard<HTMLElement>();
let choiceRestUntil = 0;
let choiceRestTimer: number | undefined;
let pointerListenersAttached = false;
let homeTouchActive = false;
let homeTouchScrolled = false;

function syncChoiceRestClass(root?: HTMLElement | null): void {
  const resting = Date.now() < choiceRestUntil;
  if (root) {
    root.classList.toggle("choices-resting", resting);
    return;
  }
  if (typeof document === "undefined") return;
  for (const el of document.querySelectorAll<HTMLElement>(".today")) {
    el.classList.toggle("choices-resting", resting);
  }
}

/** Measure visible choice buttons inside a Home root before or after a redraw (C8.9 rule 3). */
export function measureHomeChoiceButtons(root: ParentNode, selector = 'button[data-ask-choice="1"]'): ChoiceButtonBox[] {
  const offset = root instanceof HTMLElement && root.classList.contains("enter") && typeof getComputedStyle === "function"
    ? parseTransformOffset(getComputedStyle(root).transform)
    : { x: 0, y: 0 };
  const boxes: ChoiceButtonBox[] = [];
  for (const btn of root.querySelectorAll<HTMLButtonElement>(selector)) {
    const key = btn.dataset.focus ?? "";
    if (!key) continue;
    const r = btn.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) continue;
    boxes.push({ key, left: r.left - offset.x, top: r.top - offset.y, width: r.width, height: r.height });
  }
  return boxes;
}

/** Update choice-button rest state after a Home redraw (LAYOUT.md C8.9 rule 3). */
export function updateHomeChoiceRest(
  before: readonly ChoiceButtonBox[] | null,
  nextHome: HTMLElement | null,
): void {
  if (!nextHome) {
    if (before === null) {
      choiceRestUntil = 0;
      if (typeof window !== "undefined") clearTimeout(choiceRestTimer);
      choiceRestTimer = undefined;
    }
    return;
  }
  if (before === null) {
    // First draw of Home starts no rest.
    choiceRestUntil = 0;
    if (typeof window !== "undefined") clearTimeout(choiceRestTimer);
    choiceRestTimer = undefined;
    nextHome.classList.remove("choices-resting");
    return;
  }
  const after = measureHomeChoiceButtons(nextHome);
  if (didChoiceButtonsMove(before, after)) {
    choiceRestUntil = Math.max(choiceRestUntil, Date.now() + CHOICE_REST_MS);
    syncChoiceRestClass(nextHome);
    if (typeof window !== "undefined") {
      clearTimeout(choiceRestTimer);
      choiceRestTimer = window.setTimeout(() => {
        choiceRestTimer = undefined;
        syncChoiceRestClass();
      }, Math.max(0, choiceRestUntil - Date.now()));
    }
  } else {
    syncChoiceRestClass(nextHome);
  }
}

function eventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

let pressedChoice: { pointer: number; button: HTMLButtonElement; label: string | null } | null = null;

function cancelHomePress(): void {
  pressedChoice = null;
  choicePressGuard.cancelPress();
  rowPressGuard.cancelPress();
}

function checkChoicePosition(e: PointerEvent): void {
  if (!pressedChoice || pressedChoice.pointer !== e.pointerId) return;
  const { button, label } = pressedChoice;
  const r = button.getBoundingClientRect();
  if (!button.isConnected || button.disabled || label !== button.textContent ||
    e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) cancelHomePress();
}

function onWindowPointerDown(e: PointerEvent): void {
  if (e.pointerType !== "mouse") {
    if (!e.isPrimary) return;
  } else if (e.button !== 0) {
    return;
  }
  const el = eventElement(e.target);
  const btn = el?.closest<HTMLButtonElement>("button") ?? null;
  choicePressGuard.onPointerDown(btn);
  const choiceBtn = el?.closest<HTMLButtonElement>('button[data-ask-choice="1"]') ?? null;
  pressedChoice = choiceBtn
    ? { pointer: e.pointerId, button: choiceBtn, label: choiceBtn.textContent } : null;
  rowPressGuard.onPointerDown(choiceBtn ? null : (el?.closest<HTMLElement>(".room-row") ?? null));
  if (isChoiceScroller(e.target)) {
    homeRedrawHold.hold();
  }
}

function isHeldScreen(el: Element | null): boolean {
  if (store.get().route.view === "needs") return Boolean(el?.closest(".needs-screen"));
  return isHomeActive() && Boolean(el?.closest(".today, .home-book-right, .page-scroll"));
}

function isChoiceScroller(target: EventTarget | null): boolean {
  const el = eventElement(target);
  return Boolean(el?.closest(".request-card")) || isHeldScreen(el);
}

/** Use the screen's pointer/scroll hold for the sidebar request card too. */
export function deferRequestCardRedraw(card: HTMLElement, redraw: () => void): boolean {
  return homeRedrawHold.defer(redraw, "request-card", () => card.isConnected);
}

function onWindowPointerUp(e: PointerEvent): void {
  if (e.pointerType !== "mouse" && !e.isPrimary) return;
  checkChoicePosition(e);
  pressedChoice = null;
  choicePressGuard.onPointerUp();
  rowPressGuard.onPointerUp();
  const wasScrolled = homeTouchScrolled;
  homeTouchActive = false;
  homeTouchScrolled = false;
  if (wasScrolled) {
    homeRedrawHold.releaseAfterScroll();
  } else {
    homeRedrawHold.releaseSoon();
  }
}

function onWindowTouchStart(e: TouchEvent): void {
  if (isChoiceScroller(e.target)) {
    const fresh = !homeTouchActive;
    homeTouchActive = true;
    if (fresh) {
      homeTouchScrolled = false;
      if (!homeRedrawHold.isHeld() || homeRedrawHold.isScrollSettling()) {
        homeRedrawHold.hold();
      }
    }
  }
}

function onWindowTouchEnd(e: TouchEvent): void {
  if (!homeTouchActive || e.touches.length > 0) return;
  homeTouchActive = false;
  if (homeTouchScrolled) {
    homeTouchScrolled = false;
    // Finger lifted after browser-managed touch scroll: wait until the scroll comes to rest (C8.9 rule 2).
    homeRedrawHold.releaseAfterScroll();
  }
}

function onWindowTouchCancel(e: TouchEvent): void {
  cancelHomePress();
  if (!homeTouchActive || e.touches.length > 0) return;
  homeTouchActive = false;
  homeTouchScrolled = false;
  homeRedrawHold.releaseNow();
}

function onWindowPointerCancel(): void {
  cancelHomePress();
  if (homeTouchActive) {
    // Browser took over touch for native scrolling: hold until finger lift and scroll rest (up to 10 s).
    homeTouchScrolled = true;
    homeRedrawHold.holdScroll();
    return;
  }
  homeRedrawHold.releaseNow();
}

function onWindowScroll(e: Event): void {
  if (!isChoiceScroller(e.target)) return;
  if (homeTouchActive) {
    homeTouchScrolled = true;
    homeRedrawHold.holdScroll();
    homeRedrawHold.onScroll();
  } else if (homeRedrawHold.isScrollSettling()) {
    homeRedrawHold.onScroll();
  }
}

function onWindowScrollEnd(e: Event): void {
  if (!isChoiceScroller(e.target)) return;
  homeRedrawHold.onScrollEnd();
}

function onWindowContextMenu(): void {
  cancelHomePress();
  homeTouchActive = false;
  homeTouchScrolled = false;
  homeRedrawHold.releaseNow();
}

function onWindowDragEnd(): void {
  cancelHomePress();
  homeRedrawHold.releaseSoon();
}

function onWindowClickCapture(e: MouseEvent): void {
  choicePressGuard.onClickCapture(e, e.isTrusted);
  rowPressGuard.onClickCapture(e, e.isTrusted);
  homeRedrawHold.releaseAfterClick();
}

function onWindowKeyDown(): void {
  choicePressGuard.onKeyDown();
  rowPressGuard.onKeyDown();
}

function onWindowBlur(e: Event): void {
  if (e.target === window) {
    cancelHomePress();
    homeTouchActive = false;
    homeTouchScrolled = false;
    homeRedrawHold.releaseNow();
  }
}

function onVisibilityChange(): void {
  if (document.visibilityState === "hidden") {
    cancelHomePress();
    homeTouchActive = false;
    homeTouchScrolled = false;
    homeRedrawHold.releaseNow();
  }
}

function ensureHomePointerListeners(): void {
  if (pointerListenersAttached || typeof window === "undefined") return;
  pointerListenersAttached = true;
  window.addEventListener("pointerdown", onWindowPointerDown, true);
  window.addEventListener("pointermove", checkChoicePosition, { capture: true, passive: true });
  window.addEventListener("pointerup", onWindowPointerUp, true);
  window.addEventListener("touchstart", onWindowTouchStart, { capture: true, passive: true });
  window.addEventListener("touchend", onWindowTouchEnd, { capture: true, passive: true });
  window.addEventListener("touchcancel", onWindowTouchCancel, { capture: true, passive: true });
  window.addEventListener("dragend", onWindowDragEnd, true);
  window.addEventListener("pointercancel", onWindowPointerCancel, true);
  window.addEventListener("scroll", onWindowScroll, { capture: true, passive: true });
  window.addEventListener("scrollend", onWindowScrollEnd, { capture: true, passive: true });
  window.addEventListener("contextmenu", onWindowContextMenu, true);
  window.addEventListener("click", onWindowClickCapture, true);
  window.addEventListener("keydown", onWindowKeyDown, true);
  window.addEventListener("blur", onWindowBlur);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
}

ensureHomePointerListeners();

/**
 * Guard for `askAnswerButtons` with a caller-supplied choice rest deadline (LAYOUT.md C8.9 rules 1 & 3):
 * only allow a choice click when no pointer press preceded it (keyboard / screen reader)
 * or the real pointerdown began on that exact same button element after `restUntil`.
 */
export function canSendScopedChoiceClick(e: Event, btn: HTMLButtonElement, restUntil: number): boolean {
  ensureHomePointerListeners();
  if (!btn.isConnected) return false;
  const { allowed, startedAt } = choicePressGuard.checkClick(e, btn);
  if (!allowed) return false;
  if (startedAt !== null && startedAt < restUntil) return false;
  return true;
}

/**
 * Guard for Home's `askAnswerButtons` (LAYOUT.md C8.9 rules 1 & 3).
 */
export function canSendAskChoiceClick(e: Event, btn: HTMLButtonElement): boolean {
  return canSendScopedChoiceClick(e, btn, choiceRestUntil);
}

/**
 * Guard for clickable request rows (`.room-row`):
 * ignore clicks whose press started on a choice button or on a different/replaced row element.
 */
export function canOpenAskRowClick(e: Event, row: HTMLElement): boolean {
  ensureHomePointerListeners();
  if (!row.isConnected) return false;
  const { allowed, startedAt } = rowPressGuard.checkClick(e, row);
  if (!allowed) return false;
  if (startedAt !== null && startedAt < choiceRestUntil) return false;
  return true;
}

/** While a pointer press is active on Home, defer same-route redraws until after click fires. */
export function deferHomeRedraw(flush: () => void, key = "page"): boolean {
  ensureHomePointerListeners();
  return homeRedrawHold.defer(flush, key, isHomeActive);
}

export function deferNeedsRedraw(flush: () => void, key: string): boolean {
  return homeRedrawHold.defer(flush, `needs:${key}`, () => store.get().route.view === "needs");
}

function captureHomeFocusKey(selector = ".today.home-v2"): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (!active.closest(selector)) return null;
  return active.closest<HTMLElement>("[data-focus]")?.dataset.focus ?? null;
}

function findHomeFocusTarget(root: HTMLElement, key: string): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>("[data-focus]");
  for (const el of nodes) {
    if (el.dataset.focus === key && !el.hasAttribute("disabled")) return el;
  }
  if (key.endsWith(":stop")) {
    const rowKey = key.slice(0, -":stop".length);
    for (const el of nodes) {
      if (el.dataset.focus === rowKey && !el.hasAttribute("disabled")) return el;
    }
  }
  for (const el of nodes) {
    if (el.dataset.focus === "home:title") return el;
  }
  return null;
}

function restoreHomeFocus(root: HTMLElement, key: string | null): void {
  if (!key) return;
  queueMicrotask(() => {
    if (!root.isConnected) return;
    const cur = document.activeElement;
    if (cur && cur !== document.body && cur !== document.documentElement && cur.isConnected && !root.contains(cur)) {
      return;
    }
    if (cur instanceof HTMLElement && root.contains(cur) && cur.dataset.focus === key) return;
    findHomeFocusTarget(root, key)?.focus({ preventScroll: true });
  });
}

function currentHomeSpec(s: Pick<State, "duo"> = store.get()): HomeLayoutSpec {
  const pagePane = typeof document !== "undefined"
    ? document.querySelector<HTMLElement>(".page-pane")
    : null;
  const canvasWidth = pagePane && pagePane.clientWidth > 0 ? pagePane.clientWidth : s.duo.width;
  const phone = s.duo.mode === "none" && isMobile();
  return homeLayoutFor(s.duo.mode, s.duo.coverRail !== "none", canvasWidth, phone);
}

function makeCommandField(hasVault: boolean): HTMLButtonElement {
  return h("button", {
    class: "command-field",
    type: "button",
    dataset: { focus: "home:command" },
    "aria-keyshortcuts": "Meta+K Control+K",
    onclick: () => openPalette(),
  },
    icon("search", 18),
    h("span", { class: "command-field-text" }, commandFieldLabel(hasVault)),
    h("span", { class: "kbd", "aria-hidden": "true" }, "⌘K")) as HTMLButtonElement;
}

function makeSettingsBtn(s: Pick<State, "duo"> = store.get()): HTMLElement {
  if (isPhoneTabMode(store.get())) return roomTools("home");
  if (s.duo.mode === "none") {
    return h("button", {
      class: "icon-btn home-settings-btn",
      type: "button",
      dataset: { tap: "extended", focus: "home:settings" },
      "aria-label": "Settings",
      title: "Settings",
      onclick: () => go({ view: "settings" }),
    }, icon("settings", 20)) as HTMLButtonElement;
  }
  const btn = h("button", {
    class: "icon-btn duo-home-settings",
    type: "button",
    dataset: { tap: "extended", focus: "home:settings" },
    "aria-label": "Vault menu and settings",
    title: "Vault menu and settings",
    "aria-haspopup": "menu",
    onclick: () => openVaultMenu(btn),
  }, icon("settings", 20)) as HTMLButtonElement;
  return btn;
}

export function renderOrdinaryHomeSkeleton(dateText: string): Node {
  const spec = currentHomeSpec();
  const titleEl = h("h1", { class: "home-title", tabindex: -1, dataset: { focus: "home:title" } }, "Catching up…") as HTMLElement;
  const inline = spec.headForm === "inline";
  const shownDate = inline ? formatShortTodayDate(new Date()) : dateText;
  const headText = inline
    ? h("div", { class: "head-text" }, titleEl, h("p", { class: "today-date" }, shownDate))
    : h("div", { class: "head-text" }, h("p", { class: "today-date" }, shownDate), titleEl);
  const rightCol = spec.splitHalves
    ? null
    : h("div", { class: "home-col", dataset: { col: "right" } },
        h("section", { class: "card today-skeleton-card", "aria-hidden": "true" },
          skeletonLines(["84%", "68%", "88%"], { title: true })));
  return h("div", { class: "today home-v2 today-skeleton" },
    h("div", { class: "home-inner" },
      h("div", { class: ["home-head", inline && "is-inline", spec.headSettings && "has-settings"] },
        headText,
        spec.headSettings ? makeSettingsBtn() : null),
      h("div", { class: ["home-grid", spec.splitHalves && "is-single"] },
        h("div", { class: "home-col", dataset: { col: "left" } },
          h("section", { class: "card today-skeleton-card" },
            skeletonLines(["78%", "94%", "62%"], { title: true, label: "Loading home" }))),
        rightCol)));
}

export function renderOrdinaryHomeError(dateText: string, message: string): Node {
  const spec = currentHomeSpec();
  const focusKey = captureHomeFocusKey();
  const titleEl = h("h1", { class: "home-title", tabindex: -1, dataset: { focus: "home:title" } }, "Couldn't load Home") as HTMLElement;
  const inline = spec.headForm === "inline";
  const shownDate = inline ? formatShortTodayDate(new Date()) : dateText;
  const headText = inline
    ? h("div", { class: "head-text" }, titleEl, h("p", { class: "today-date" }, shownDate))
    : h("div", { class: "head-text" }, h("p", { class: "today-date" }, shownDate), titleEl);
  const root = h("div", {
    class: "today home-v2",
  },
    h("div", { class: "home-inner" },
      h("div", { class: ["home-head", inline && "is-inline", spec.headSettings && "has-settings"] },
        headText,
        spec.headSettings ? makeSettingsBtn() : null),
      h("div", { class: "home-grid is-single" },
        h("div", { class: "home-col", dataset: { col: "left" } },
          h("section", { class: "card today-skeleton-card", role: "alert" },
            h("p", { class: "muted home-error-msg" }, message),
            h("button", {
              type: "button",
              class: "btn primary",
              dataset: { focus: "home:retry" },
              onclick: () => {
                store.set({ todayError: null });
                void loadToday().catch(fail);
              },
            }, "Try again")))))) as HTMLElement;
  restoreHomeFocus(root, focusKey);
  return root;
}

let briefPreference: { key: string; value: string } | undefined;

function buildMorningBrief(brief: MorningBrief | undefined, s: State): HTMLElement | null {
  if (!brief?.lines.length || s.user?.role !== "owner" || !s.vault) return null;
  const key = `morningBrief.${s.vault.id}.${s.user.id}`;
  const preference = saved(key, briefPreference?.key === key ? briefPreference.value : "");
  if (preference === `${brief.day}:hidden`) return null;
  const expanded = preference === `${brief.day}:all`;
  const writePreference = (value: "hidden" | "all" | "short"): void => {
    briefPreference = { key, value: `${brief.day}:${value}` };
    persist(key, briefPreference.value);
    store.set({ layoutTick: store.get().layoutTick + 1 });
  };
  const time = new Date(brief.at).toLocaleTimeString([], {
    timeZone: s.vault.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const [first, ...rest] = brief.lines;
  const short = s.duo.mode === "closed-portrait" || s.duo.mode === "closed-landscape" || matchMedia("(max-width: 819px)").matches;
  return h("section", { class: ["home-brief", short && "is-short", expanded && "is-expanded"], "aria-label": "This morning" },
    h("div", { class: "home-brief-head" },
      h("h2", null, "This morning", h("time", { datetime: brief.at }, time)),
      h("div", { class: "home-brief-actions" },
        h("button", { class: "btn quiet", type: "button", dataset: { focus: "home:brief:ask" },
          onclick: () => openAgentChat(brief.bot_id, brief.thread_id, { brief: true }) }, "Ask about this"),
        h("button", { class: "btn quiet", type: "button", dataset: { focus: "home:brief:hide" },
          onclick: () => writePreference("hidden") }, "Hide"))),
    h("ul", { class: "home-brief-lines", role: "list" },
      h("li", null, h("span", { class: "home-brief-first" }, first),
        rest.length ? h("button", {
          class: "btn quiet home-brief-toggle", type: "button", "aria-expanded": String(expanded),
          dataset: { focus: "home:brief:more" }, onclick: () => writePreference(expanded ? "short" : "all"),
        }, expanded ? "Show less" : `Show all ${brief.lines.length}`) : null),
      rest.map((line) => h("li", { class: "home-brief-extra" }, line))));
}

export function renderOrdinaryHome(t: any, dateText: string): HTMLElement {
  const s = store.get();
  const spec = currentHomeSpec(s);
  const focusKey = captureHomeFocusKey();

  const root = homeView(t, dateText, buildMorningBrief(t.brief, s), Boolean(spec.splitHalves));
  restoreHomeFocus(root, focusKey);
  return root;
}

/** Right half of Home in the iPhone Duo book position: command field and Home's right column (LAYOUT.md C12.5). */
export function renderBookHomeRight(existing?: HTMLElement | null): HTMLElement {
  const s = store.get();
  const t = s.today;
  const sourceBots = s.bots.length ? s.bots : ((t?.bots ?? []) as BotStatus[]);
  const hasVault = sourceBots.some((b) => b.kind === "vault");

  const applyTo = (cls: string, ...children: (Node | null)[]): HTMLElement => {
    if (existing) {
      existing.className = cls;
      replace(existing, ...children);
      return existing;
    }
    return h("div", { class: cls }, ...children) as HTMLElement;
  };

  if (!t) {
    if (s.todayError) {
      return applyTo("home-v2 home-book-right", makeCommandField(hasVault));
    }
    return applyTo(
      "home-v2 home-book-right today-skeleton",
      makeCommandField(hasVault),
      h("section", { class: "card today-skeleton-card", "aria-hidden": "true" },
        skeletonLines(["84%", "68%", "88%"], { title: true })),
    );
  }

  const focusKey = captureHomeFocusKey(".home-book-right");
  const root = applyTo("home-v2 home-book-right rooms-book", bookHomeView(t));
  restoreHomeFocus(root, focusKey);
  return root;
}
