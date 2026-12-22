/** Home (ordinary mode & iPhone Duo): card grid, request rows, lead-and-compact, and "Your team" (LAYOUT.md C8, C12). */
import {
  crewPose, homeColumns, homeHeadline, homeLayoutFor, homeSubline, leadAfterAnswer, needsCount, railOrder,
  resolveLeadAskKey, sliceNeedsWithLead, teamRowInfo, teamVisibleCount, type CrewPose, type HomeCardId, type HomeLayoutSpec,
} from "../lib/agents.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { roomTools } from "./rooms-tools.ts";
import { roomsBookHome, roomsHome } from "./rooms-home.ts";
import { commandFieldLabel } from "../lib/command-bar.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { CHOICE_REST_MS, ChoicePressGuard, didChoiceButtonsMove, parseTransformOffset, RedrawHold, type ChoiceButtonBox } from "../lib/redraw-hold.ts";
import { botById, fail, go, isMobile, isPhoneTabMode, loadToday, persist, saved, showTab, store, type State } from "../state.ts";
import type { BotStatus, MorningBrief } from "../types.ts";
import { openAgentPlace, skeletonLines, withButtonLoading } from "./common.ts";
import { crew } from "./crew.ts";
import { openVaultMenu, stopBot } from "./menus.ts";
import { openPalette } from "./palette.ts";
import {
  askAnswerButtons, buildChangesCard, buildComingCard, buildNextActionsCard, demoCard, focusAddedRow,
  formatShortTodayDate, homeAsks, openAgentChat, type Ask,
} from "./today.ts";

let needsOpen = false;
let teamOpen = false;
let leadAskKey: string | null = null;
let pendingFocusKey: string | null = null;

const POSE_LABEL: Record<CrewPose, string> = {
  needs: "needs you",
  working: "working",
  replied: "replied",
  quiet: "idle",
};

/** Reset the picked lead request back to the first request in Home's list (LAYOUT.md C12.3). */
export function resetHomeLead(): void {
  leadAskKey = null;
}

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
    leadAskKey = null;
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
  pressedChoice = choiceBtn && roomsEnabled("decisions")
    ? { pointer: e.pointerId, button: choiceBtn, label: choiceBtn.textContent } : null;
  rowPressGuard.onPointerDown(choiceBtn ? null : (el?.closest<HTMLElement>(".req-row, .room-row") ?? null));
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
 * Guard for clickable request rows (`.req-row` / `.ask`):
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

function restoreHomeFocus(root: HTMLElement, key: string | null, force = false): void {
  if (!key) return;
  queueMicrotask(() => {
    if (!root.isConnected) return;
    if (!force) {
      const cur = document.activeElement;
      if (cur && cur !== document.body && cur !== document.documentElement && cur.isConnected && !root.contains(cur)) {
        return;
      }
      if (cur instanceof HTMLElement && root.contains(cur) && cur.dataset.focus === key) return;
    }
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

function reqRow(ask: Ask, idx: number, spec: HomeLayoutSpec, isLead: boolean): HTMLElement {
  const who = ask.kind === "question" ? (ask.stageName ?? `${ask.name} asks`) : ask.name;
  const requestCopy = (text: string): HTMLElement => h(
    ask.open ? "button" : "div",
    {
      class: "req-copy",
      ...(ask.open ? {
        type: "button",
        dataset: { focus: `home:req:${ask.key}:copy`, tap: "extended" },
        onkeydown: (e: KeyboardEvent) => {
          if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
        },
      } : {}),
    },
    h("span", { class: "req-who" }, who),
    h("span", { class: "req-text" }, text),
  );
  const bindRowOpen = (row: HTMLElement): void => {
    if (!ask.open) return;
    row.addEventListener("click", (e) => {
      if (!canOpenAskRowClick(e, row)) return;
      ask.open!();
    });
  };

  if (spec.requests === "lead-compact") {
    if (isLead) {
      const row = h("div", {
        class: ["req-row", "lead", ask.kind === "question" && "question", ask.open && "is-clickable"],
      }) as HTMLElement;
      bindRowOpen(row);
      const copy = requestCopy(ask.text);
      const actionsClass = ["req-actions", spec.leadButtons === "stack" ? "is-stack" : "is-inline"];
      let actions: HTMLElement | null = null;
      if (ask.kind === "question" && ask.answers && ask.answers.choices.length > 0) {
        const buttons = askAnswerButtons(
          ask.answers,
          row,
          (i) => (i === 0 ? "btn primary" : "btn"),
          (i) => `home:req:${ask.key}:ans:${i}`,
          () => { leadAskKey = leadAfterAnswer(leadAskKey, ask.key); },
        );
        actions = h("div", { class: actionsClass }, buttons);
      } else if (ask.button) {
        actions = h("div", { class: actionsClass },
          h("button", {
            class: "btn primary",
            type: "button",
            dataset: { focus: `home:req:${ask.key}:btn` },
            onclick: (e: Event) => {
              e.stopPropagation();
              ask.open?.();
            },
          }, ask.button));
      }
      row.append(
        h("div", { class: "req-lead-top" },
          crew(ask.bot, 56, { pose: ask.pose }),
          copy),
      );
      if (actions) row.append(actions);
      return row;
    }

    const row = h("div", {
      class: ["req-row", "compact", ask.kind === "question" && "question", ask.open && "is-clickable"],
    }) as HTMLElement;
    bindRowOpen(row);
    const copy = requestCopy(ask.compactText ?? ask.text);
    let actionBtn: HTMLButtonElement | null = null;
    if (ask.kind === "question" && ask.answers && ask.answers.choices.length > 0) {
      actionBtn = h("button", {
        class: "btn small req-compact-btn",
        type: "button",
        dataset: { focus: `home:req:${ask.key}:answer` },
        onclick: (e: Event) => {
          e.stopPropagation();
          leadAskKey = ask.key;
          pendingFocusKey = `home:req:${ask.key}:ans:0`;
          store.set({ layoutTick: store.get().layoutTick + 1 });
        },
      }, "Answer") as HTMLButtonElement;
    } else if (ask.button) {
      actionBtn = h("button", {
        class: "btn small req-compact-btn",
        type: "button",
        dataset: { focus: `home:req:${ask.key}:btn` },
        onclick: (e: Event) => {
          e.stopPropagation();
          ask.open?.();
        },
      }, ask.button) as HTMLButtonElement;
    }
    row.append(crew(ask.bot, 44, { pose: ask.pose }), copy);
    if (actionBtn) row.append(actionBtn);
    return row;
  }

  const row = h("div", {
    class: ["req-row", ask.kind === "question" && "question", ask.open && "is-clickable"],
  }) as HTMLElement;
  bindRowOpen(row);

  const copy = requestCopy(ask.text);

  let actions: HTMLElement | null = null;
  if (ask.kind === "question" && ask.answers && ask.answers.choices.length > 0) {
    const buttons = askAnswerButtons(
      ask.answers,
      row,
      (i) => (i === 0 ? "btn primary" : "btn"),
      (i) => `home:req:${ask.key}:ans:${i}`,
    );
    actions = h("div", { class: "req-actions" }, buttons);
  } else if (ask.button) {
    actions = h("div", { class: "req-actions" },
      h("button", {
        class: idx < 2 ? "btn primary" : "btn",
        type: "button",
        dataset: { focus: `home:req:${ask.key}:btn` },
        onclick: (e: Event) => {
          e.stopPropagation();
          ask.open?.();
        },
      }, ask.button));
  }

  row.append(
    crew(ask.bot, 56, { pose: ask.pose }),
    h("div", { class: "req-body" }, copy, actions),
  );
  return row;
}

function buildNeedsCard(asks: Ask[], spec: HomeLayoutSpec): HTMLElement | null {
  if (!asks.length) {
    if (spec.requests === "lead-compact") leadAskKey = null;
    return null;
  }
  const activeLead = spec.requests === "lead-compact" ? resolveLeadAskKey(asks, leadAskKey) : null;
  if (spec.requests === "lead-compact") {
    leadAskKey = activeLead;
  }
  const indexByKey = new Map<string, number>();
  asks.forEach((ask, i) => indexByKey.set(ask.key, i));
  const slice = needsOpen
    ? { shown: asks, rest: [] as Ask[], restBeforeLead: [] as Ask[], restAfterLead: [] as Ask[] }
    : sliceNeedsWithLead(asks, activeLead, 4);
  const shownRows = slice.shown.map((ask, idx) =>
    reqRow(ask, indexByKey.get(ask.key) ?? idx, spec, activeLead !== null && ask.key === activeLead),
  );
  const heading = h("h2", { class: "sec" },
    asks.length > 1 ? h("span", null, "Needs you") : "Needs you",
    h("span", { class: "count" }, String(asks.length)));
  const card = h("section", { class: "card home-needs" },
    asks.length > 1 ? h("header", { class: "card-head has-needs-link" }, heading,
      h("button", {
        class: "btn quiet home-needs-link",
        type: "button",
        dataset: { focus: "home:needs:walk" },
        onclick: () => go({ view: "needs" }),
      }, "Go through them")) : heading,
    shownRows);
  if (slice.rest.length) {
    const moreBtn = h("button", {
      class: "btn quiet small",
      type: "button",
      dataset: { focus: "home:needs:more" },
      onclick: () => {
        needsOpen = true;
        const homeRoot = card.closest<HTMLElement>(".today:not(.today-skeleton)");
        const beforeBoxes = homeRoot ? measureHomeChoiceButtons(homeRoot) : null;
        const beforeRows = slice.restBeforeLead.map((ask) =>
          reqRow(ask, indexByKey.get(ask.key) ?? 0, spec, false),
        );
        const afterRows = slice.restAfterLead.map((ask) =>
          reqRow(ask, indexByKey.get(ask.key) ?? 0, spec, false),
        );
        const leadRow = shownRows[shownRows.length - 1];
        if (beforeRows.length && leadRow?.isConnected) {
          leadRow.before(...beforeRows);
        }
        if (afterRows.length) {
          moreBtn.before(...afterRows);
        }
        moreBtn.remove();
        focusAddedRow(beforeRows[0] ?? afterRows[0]);
        if (homeRoot) updateHomeChoiceRest(beforeBoxes, homeRoot);
      },
    }, `Show ${slice.rest.length} more`);
    card.append(moreBtn);
  }
  return card;
}

type TodaySpace = {
  bot_id: string;
  entry?: string;
  status?: string;
  ok?: boolean;
  problems?: number;
  stale?: number;
  built_at?: string;
};

function buildTeamCard(
  t: any,
  hasNeeds: boolean,
  spec: HomeLayoutSpec,
  existingStrip?: HTMLElement | null,
): HTMLElement | null {
  const s = store.get();
  const sourceBots = s.bots.length ? s.bots : ((t.bots ?? []) as BotStatus[]);
  const ordered = railOrder(sourceBots);
  if (!ordered.length) return null;

  const spaceByBot = new Map<string, TodaySpace>();
  for (const sp of (t.spaces ?? []) as TodaySpace[]) {
    if (sp?.bot_id) spaceByBot.set(sp.bot_id, sp);
  }

  const enrichBot = (bot: BotStatus): { effectiveBot: BotStatus; freshSpace: TodaySpace | undefined } => {
    const freshSpace = spaceByBot.get(bot.id);
    const effectiveBot: BotStatus = freshSpace
      ? {
          ...bot,
          space: {
            root: bot.space?.root ?? "",
            entry: bot.space?.entry ?? freshSpace.entry ?? "",
            ...(bot.space ?? {}),
            ...(freshSpace.status !== undefined ? { status: freshSpace.status } : {}),
            ...(freshSpace.stale !== undefined ? { stale: freshSpace.stale } : {}),
            ...(freshSpace.problems !== undefined ? { problems: freshSpace.problems } : {}),
            ...(freshSpace.ok !== undefined ? { ok: freshSpace.ok } : {}),
            ...(freshSpace.built_at !== undefined ? { built_at: freshSpace.built_at } : {}),
          },
        }
      : bot;
    return { effectiveBot, freshSpace };
  };

  if (spec.team === "strip") {
    const faces = ordered.map((bot) => {
      const { effectiveBot, freshSpace } = enrichBot(bot);
      const pose = crewPose(effectiveBot);
      const stateLabel = effectiveBot.paused ? "paused" : POSE_LABEL[pose];
      const info = teamRowInfo(effectiveBot);
      const live = info.shimmer ? info.line : "";
      const dot = pose === "needs" || pose === "working" || pose === "replied"
        ? h("span", { class: ["team-face-dot", pose], "aria-hidden": "true" })
        : null;
      return h("button", {
        class: "team-face",
        type: "button",
        dataset: { bot: bot.id, focus: `home:team:${bot.id}` },
        "aria-label": live ? `${bot.name}, ${stateLabel}: ${live}` : `${bot.name}, ${stateLabel}`,
        onclick: () => {
          const current = botById(bot.id);
          openAgentPlace(current?.space ? current : (freshSpace ? effectiveBot : (current ?? bot)));
        },
      },
        crew(effectiveBot, 56),
        h("span", { class: "team-face-label" },
          dot,
          h("span", { class: "team-face-name" }, bot.name)),
        live ? h("span", { class: "team-line shimmer-text working" }, live) : null);
    });
    if (existingStrip) {
      const keepLeft = existingStrip.scrollLeft;
      replace(existingStrip, faces);
      existingStrip.scrollLeft = keepLeft;
      const allBtn = existingStrip.parentElement?.querySelector<HTMLButtonElement>(".strip-all-btn");
      if (allBtn) allBtn.textContent = `All ${ordered.length}`;
      return existingStrip.parentElement as HTMLElement;
    }
    const stripHead = spec.teamStripAllBtn
      ? h("div", { class: "strip-head" },
          h("h2", { class: "sec" }, "Your team"),
          h("button", {
            class: "btn quiet small strip-all-btn",
            type: "button",
            dataset: { tap: "extended", focus: "home:team:all" },
            onclick: () => showTab("agents"),
          }, `All ${ordered.length}`))
      : h("h2", { class: "sec" }, "Your team");
    return h("section", { class: "home-team-strip" },
      stripHead,
      h("div", { class: "team-strip" }, faces));
  }

  const waitingTitle = new Map<string, string>();
  for (const w of (t.needs_you?.waiting ?? []) as { bot_id?: string; title?: string }[]) {
    if (w?.bot_id && w.title && !waitingTitle.has(w.bot_id)) waitingTitle.set(w.bot_id, w.title);
  }
  const failureTitle = new Map<string, string>();
  for (const f of (t.needs_you?.failures ?? []) as { bot_id?: string; title?: string }[]) {
    if (f?.bot_id && f.title && !failureTitle.has(f.bot_id)) failureTitle.set(f.bot_id, f.title);
  }
  const replyTitle = new Map<string, string>();
  for (const r of (t.needs_you?.replies ?? []) as { bot_id?: string; title?: string }[]) {
    if (r?.bot_id && r.title && !replyTitle.has(r.bot_id)) replyTitle.set(r.bot_id, r.title);
  }

  const shortCard = spec.team === "short-card";

  const renderRow = (bot: BotStatus): HTMLElement => {
    const { effectiveBot, freshSpace } = enrichBot(bot);

    const info = teamRowInfo(effectiveBot, {
      waitingTitle: waitingTitle.get(bot.id),
      failureTitle: failureTitle.get(bot.id),
      replyTitle: replyTitle.get(bot.id),
    });

    const sub = ((!shortCard && (info.line || info.staleLabel)) || info.shimmer)
      ? h("span", { class: "team-sub" },
          info.line
            ? h("span", { class: ["team-line", info.shimmer && "shimmer-text working"] }, info.line)
            : null,
          !shortCard && info.staleLabel
            ? h("span", { class: "tag" }, info.staleLabel)
            : null)
      : null;

    const mainBtn = h("button", {
      class: "team-main",
      type: "button",
      dataset: { focus: `home:team:${bot.id}` },
      onclick: () => {
        const current = botById(bot.id);
        openAgentPlace(current?.space ? current : (freshSpace ? effectiveBot : (current ?? bot)));
      },
    },
      crew(effectiveBot, 36),
      h("span", { class: "team-copy" },
        h("span", { class: "team-name" }, bot.name),
        sub));

    let stopBtn: HTMLButtonElement | null = null;
    if (!shortCard && bot.state === "working") {
      stopBtn = h("button", {
        class: "btn small team-stop",
        type: "button",
        dataset: { focus: `home:team:${bot.id}:stop` },
        "aria-label": `Stop ${bot.name}`,
        onclick: (e: Event) => {
          e.stopPropagation();
          void withButtonLoading(stopBtn!, () => stopBot(bot), "Stopping…");
        },
      }, "Stop") as HTMLButtonElement;
    }

    const stateEl = info.state
      ? h("span", { class: ["state", info.state] }, info.stateLabel)
      : null;

    return h("div", { class: "team-row", dataset: { bot: bot.id } }, mainBtn, stopBtn, stateEl);
  };

  const limit = hasNeeds ? spec.teamRows : spec.quietTeamRows;
  const canToggle = ordered.length > limit;
  const list = h("div", { class: "team-list" });
  let toggleBtn: HTMLButtonElement | null = null;

  const fillRows = (): void => {
    const count = teamVisibleCount(ordered.length, hasNeeds, teamOpen, spec.teamRows, spec.quietTeamRows);
    replace(list, ordered.slice(0, count).map(renderRow));
    if (toggleBtn) {
      toggleBtn.textContent = teamOpen ? "Show fewer" : `Show all ${ordered.length}`;
      toggleBtn.setAttribute("aria-expanded", teamOpen ? "true" : "false");
    }
  };

  if (canToggle) {
    toggleBtn = h("button", {
      class: "btn quiet small team-toggle",
      type: "button",
      dataset: { focus: "home:team:toggle" },
      "aria-expanded": teamOpen ? "true" : "false",
      onclick: () => {
        teamOpen = !teamOpen;
        fillRows();
        toggleBtn?.focus();
      },
    }, teamOpen ? "Show fewer" : `Show all ${ordered.length}`) as HTMLButtonElement;
  }

  fillRows();
  return h("section", { class: ["card", "home-team", shortCard && "is-short"] },
    h("div", { class: "card-head" },
      h("h2", { class: "sec" }, "Your team"),
      toggleBtn),
    list);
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
  if (roomsEnabled("shell") && isPhoneTabMode(store.get())) return roomTools("home");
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

function buildHomeHead(
  spec: HomeLayoutSpec,
  dateText: string,
  titleEl: HTMLElement,
  subEl: HTMLElement | null,
  hasVault: boolean,
): HTMLElement {
  const inline = spec.headForm === "inline";
  const shownDate = inline ? formatShortTodayDate(new Date()) : dateText;
  const headText = inline
    ? h("div", { class: "head-text" }, titleEl, h("p", { class: "today-date" }, shownDate))
    : h("div", { class: "head-text" }, h("p", { class: "today-date" }, shownDate), titleEl);
  const commandField = spec.commandField === "head" ? makeCommandField(hasVault) : null;
  const settingsBtn = spec.headSettings ? makeSettingsBtn() : null;
  if (inline) {
    return h("div", { class: ["home-head", "is-inline", settingsBtn && "has-settings"] },
      headText,
      commandField,
      settingsBtn,
      subEl);
  }
  if (settingsBtn) {
    return h("div", { class: ["home-head", "has-settings"] },
      headText,
      settingsBtn,
      subEl,
      commandField);
  }
  return h("div", { class: "home-head" },
    headText,
    subEl,
    commandField);
}

function buildHomeCards(
  t: any,
  asks: Ask[],
  spec: HomeLayoutSpec,
  existingStrip?: HTMLElement | null,
): Record<HomeCardId, HTMLElement | null> {
  return {
    needs: buildNeedsCard(asks, spec),
    changes: buildChangesCard(t.changes ?? [], "home-changes", { focusKeys: true, separateHeadAction: true }),
    team: buildTeamCard(t, asks.length > 0, spec, existingStrip),
    next: buildNextActionsCard(t, { focusKeys: true, separateHeadAction: true }),
    coming: buildComingCard(t.coming_up ?? [], { extraClass: "home-coming" }),
  };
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

export function renderOrdinaryHome(t: any, dateText: string, existingRoot?: HTMLElement | null): HTMLElement {
  const s = store.get();
  const spec = currentHomeSpec(s);
  const focusKey = captureHomeFocusKey();
  const forcedFocus = pendingFocusKey;
  pendingFocusKey = null;

  if (roomsEnabled("decisions")) {
    const root = roomsHome(t, dateText, buildMorningBrief(t.brief, s), Boolean(spec.splitHalves));
    restoreHomeFocus(root, forcedFocus ?? focusKey, Boolean(forcedFocus));
    return root;
  }

  const sourceBots = s.bots.length ? s.bots : ((t.bots ?? []) as BotStatus[]);
  const active = sourceBots.filter((b) => !b.archived);
  const workingBots = active.filter((b) => b.state === "working");
  const asks = homeAsks(t);
  const needs = needsCount(t);

  const hasVault = sourceBots.some((b) => b.kind === "vault");
  const titleEl = h("h1", { class: "home-title", tabindex: -1, dataset: { focus: "home:title" } }, homeHeadline(needs)) as HTMLElement;
  const subEl = needs === 0
    ? h("p", { class: "sub" }, homeSubline({ working: workingBots.length, changes: (t.changes ?? []).length, agents: active.length })) as HTMLElement
    : null;
  const head = buildHomeHead(spec, dateText, titleEl, subEl, hasVault);

  // In strip mode, keep an already-mounted `.team-strip` element in place so its horizontal scroll
  // and compositor fling momentum are never interrupted by a live redraw (LAYOUT.md C8.9 rule 4).
  const existingInner = spec.team === "strip" && existingRoot?.isConnected
    ? existingRoot.querySelector<HTMLElement>(":scope > .home-inner")
    : null;
  const existingHead = existingInner?.querySelector<HTMLElement>(":scope > .home-head") ?? null;
  const existingCol = existingInner?.querySelector<HTMLElement>(':scope > .home-grid.is-single > .home-col[data-col="left"]') ?? null;
  const existingStripSection = existingCol?.querySelector<HTMLElement>(":scope > .home-team-strip") ?? null;
  const existingStrip = existingStripSection?.querySelector<HTMLElement>(":scope > .team-strip") ?? null;
  const stripHasAllBtn = Boolean(existingStripSection?.querySelector(".strip-all-btn"));
  const keepStripInPlace = Boolean(
    existingRoot && existingInner && existingHead && existingCol && existingStripSection && existingStrip
    && stripHasAllBtn === spec.teamStripAllBtn,
  );

  const demoEl = spec.showDemoCard ? (demoCard() as HTMLElement | null) : null;
  const briefEl = buildMorningBrief(t.brief, s);
  const cards = buildHomeCards(t, asks, spec, keepStripInPlace ? existingStrip : null);

  if (keepStripInPlace && existingRoot && existingInner && existingHead && existingCol && existingStripSection) {
    existingHead.replaceWith(head);
    const existingDemo = existingInner.querySelector<HTMLElement>(":scope > .demo-card");
    if (existingDemo && demoEl) existingDemo.replaceWith(demoEl);
    else if (existingDemo) existingDemo.remove();
    else if (demoEl) head.after(demoEl);
    const existingBrief = existingInner.querySelector<HTMLElement>(":scope > .home-brief");
    if (existingBrief && briefEl) existingBrief.replaceWith(briefEl);
    else if (existingBrief) existingBrief.remove();
    else if (briefEl) (demoEl ?? head).after(briefEl);
    for (const child of [...existingCol.children]) {
      if (child !== existingStripSection) child.remove();
    }
    if (cards.needs) existingStripSection.before(cards.needs);
    const afterEls = ([cards.changes, cards.next, cards.coming] as (HTMLElement | null)[])
      .filter((el): el is HTMLElement => Boolean(el));
    if (afterEls.length) existingStripSection.after(...afterEls);
    if (!cards.team) {
      existingStripSection.remove();
      if (existingCol.childElementCount === 0) existingCol.parentElement?.remove();
    }
    restoreHomeFocus(existingRoot, forcedFocus ?? focusKey, Boolean(forcedFocus));
    return existingRoot;
  }

  const layout = homeColumns({
    needs: Boolean(cards.needs),
    changes: Boolean(cards.changes),
    team: Boolean(cards.team),
    next: Boolean(cards.next),
    coming: Boolean(cards.coming),
  });

  let grid: HTMLElement | null = null;
  if (spec.team === "strip") {
    const stripOrder: HomeCardId[] = ["needs", "team", "changes", "next", "coming"];
    const els = stripOrder.map((id) => cards[id]).filter((el): el is HTMLElement => Boolean(el));
    if (els.length) {
      grid = h("div", { class: "home-grid is-single" },
        h("div", { class: "home-col", dataset: { col: "left" } }, els));
    }
  } else if (spec.splitHalves) {
    const leftEls = layout.left.map((id) => cards[id]).filter((el): el is HTMLElement => Boolean(el));
    if (leftEls.length) {
      grid = h("div", { class: "home-grid is-single" },
        h("div", { class: "home-col", dataset: { col: "left" } }, leftEls));
    }
  } else {
    const leftEls = layout.left.map((id) => cards[id]).filter((el): el is HTMLElement => Boolean(el));
    const rightEls = layout.right.map((id) => cards[id]).filter((el): el is HTMLElement => Boolean(el));
    const cols: HTMLElement[] = [];
    if (leftEls.length) cols.push(h("div", { class: "home-col", dataset: { col: "left" } }, leftEls));
    if (rightEls.length) cols.push(h("div", { class: "home-col", dataset: { col: "right" } }, rightEls));
    const singleCol = layout.spanAll || cols.length <= 1;
    if (cols.length) {
      grid = h("div", { class: ["home-grid", singleCol && "is-single"] }, cols);
    }
  }

  const root = h("div", {
    class: "today home-v2",
  },
    h("div", { class: "home-inner" }, head, demoEl, briefEl, grid)) as HTMLElement;

  restoreHomeFocus(root, forcedFocus ?? focusKey, Boolean(forcedFocus));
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

  const spec = currentHomeSpec(s);
  const focusKey = captureHomeFocusKey(".home-book-right");
  if (roomsEnabled("decisions")) {
    const root = applyTo("home-v2 home-book-right rooms-book", roomsBookHome(t));
    restoreHomeFocus(root, focusKey);
    return root;
  }
  const asks = homeAsks(t);
  const cards = buildHomeCards(t, asks, spec);
  const layout = homeColumns({
    needs: Boolean(cards.needs),
    changes: Boolean(cards.changes),
    team: Boolean(cards.team),
    next: Boolean(cards.next),
    coming: Boolean(cards.coming),
  });
  const rightEls = layout.right.map((id) => cards[id]).filter((el): el is HTMLElement => Boolean(el));

  const root = applyTo(
    "home-v2 home-book-right",
    makeCommandField(hasVault),
    rightEls.length ? h("div", { class: "home-col", dataset: { col: "right" } }, rightEls) : null,
  );

  restoreHomeFocus(root, focusKey);
  return root;
}
