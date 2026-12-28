/**
 * User-intent scroll controller for the chat thread.
 *
 * Replaces fragile `atBottom < 80` heuristics with an explicit `follow` / `detached` state
 * machine driven only by genuine user input (wheel, touch drag/momentum, scrollbar drag,
 * keyboard navigation) plus ResizeObserver pinning for streaming growth and layout changes.
 */

type ScrollMode = "follow" | "detached";

export const REATTACH_FINE_PX = 16;
const REATTACH_COARSE_PX = 24;
export const WHEEL_INTENT_MS = 300;
export const MOMENTUM_MS = 1200;
const MOMENTUM_EXTEND_MS = 150;
const SCROLLBAR_RELEASE_MS = 100;

type ScrollGeometry = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

type ScrollState = {
  mode: ScrollMode;
  lastTop: number;
  intentUntil: number;
  touching: boolean;
  barDrag: boolean;
  grewSinceDetach: boolean;
  lastScrollHeight: number;
  reattachPx: number;
};

type ScrollEvent =
  | { type: "wheel"; deltaX: number; deltaY: number; ctrlKey: boolean; geo: ScrollGeometry; now: number }
  | { type: "touchstart" }
  | { type: "touchmove"; deltaYFromStart: number; geo: ScrollGeometry; now: number }
  | { type: "touchend"; now: number }
  | { type: "bardown" }
  | { type: "barup"; now: number }
  | { type: "keydown"; detach: boolean; geo: ScrollGeometry; now: number }
  | { type: "scroll"; geo: ScrollGeometry; now: number }
  | { type: "scrollend"; now: number }
  | { type: "resize"; geo: ScrollGeometry }
  | { type: "follow" }
  | { type: "detach"; reason: "user" | "program" }
  | { type: "mark-new" }
  | { type: "pinned"; geo: ScrollGeometry };

type ScrollReduction = {
  state: ScrollState;
  shouldPin: boolean;
};

export function createScrollState(opts: { coarse?: boolean } = {}): ScrollState {
  return {
    mode: "follow",
    lastTop: 0,
    intentUntil: 0,
    touching: false,
    barDrag: false,
    grewSinceDetach: false,
    lastScrollHeight: 0,
    reattachPx: opts.coarse ? REATTACH_COARSE_PX : REATTACH_FINE_PX,
  };
}

function distFromBottom(geo: ScrollGeometry): number {
  return Math.max(0, geo.scrollHeight - geo.scrollTop - geo.clientHeight);
}

/** Pure state machine transition for thread scroll mode and pinning decisions. */
export function reduceScrollState(prev: ScrollState, ev: ScrollEvent): ScrollReduction {
  switch (ev.type) {
    case "wheel": {
      if (ev.ctrlKey || Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) {
        return { state: prev, shouldPin: false };
      }
      const dist = distFromBottom(ev.geo);
      const intentUntil = Math.max(prev.intentUntil, ev.now + WHEEL_INTENT_MS);
      if (ev.deltaY < 0 && ev.geo.scrollTop > 0) {
        return {
          state: {
            ...prev,
            mode: "detached",
            intentUntil,
            lastTop: ev.geo.scrollTop,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: false,
        };
      }
      if (ev.deltaY > 0 && dist <= prev.reattachPx) {
        return {
          state: {
            ...prev,
            mode: "follow",
            intentUntil,
            grewSinceDetach: false,
            lastTop: ev.geo.scrollTop,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: dist > 1,
        };
      }
      return { state: { ...prev, intentUntil }, shouldPin: false };
    }
    case "touchstart":
      return { state: { ...prev, touching: true }, shouldPin: false };
    case "touchmove": {
      // Finger moves down (deltaYFromStart > 2) => content scrolls toward older messages.
      if (ev.deltaYFromStart > 2 && ev.geo.scrollTop > 0) {
        return {
          state: {
            ...prev,
            mode: "detached",
            lastTop: ev.geo.scrollTop,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: false,
        };
      }
      return { state: prev, shouldPin: false };
    }
    case "touchend":
      return {
        state: {
          ...prev,
          touching: false,
          intentUntil: Math.max(prev.intentUntil, ev.now + MOMENTUM_MS),
        },
        shouldPin: false,
      };
    case "bardown":
      return { state: { ...prev, barDrag: true }, shouldPin: false };
    case "barup":
      return {
        state: {
          ...prev,
          barDrag: false,
          intentUntil: Math.max(prev.intentUntil, ev.now + SCROLLBAR_RELEASE_MS),
        },
        shouldPin: false,
      };
    case "keydown": {
      const intentUntil = Math.max(prev.intentUntil, ev.now + WHEEL_INTENT_MS);
      if (ev.detach && ev.geo.scrollTop > 0) {
        return {
          state: {
            ...prev,
            mode: "detached",
            intentUntil,
            lastTop: ev.geo.scrollTop,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: false,
        };
      }
      return { state: { ...prev, intentUntil }, shouldPin: false };
    }
    case "scroll": {
      const top = ev.geo.scrollTop;
      const dist = distFromBottom(ev.geo);
      const user = prev.touching || prev.barDrag || ev.now < prev.intentUntil;
      if (!user) {
        // Layout-driven scroll (shrink/clamp) or echo of our own pin().
        // Guard against subpixel rounding loops when scrollTop did not actually move.
        const unchanged = Math.abs(top - prev.lastTop) < 0.5 && ev.geo.scrollHeight === prev.lastScrollHeight;
        // If scrollHeight did not change and scrollTop jumped upward (e.g., iOS status-bar
        // tap-to-top, Find-in-Page, accessibility scroll, or direct scrollTop), respect it.
        if (!unchanged && ev.geo.scrollHeight === prev.lastScrollHeight && top < prev.lastTop - 2 && dist > prev.reattachPx) {
          return {
            state: {
              ...prev,
              mode: "detached",
              lastTop: top,
              lastScrollHeight: ev.geo.scrollHeight,
            },
            shouldPin: false,
          };
        }
        const shouldPin = prev.mode === "follow" && dist > 2 && !unchanged;
        return {
          state: {
            ...prev,
            lastTop: top,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin,
        };
      }
      const intentUntil = Math.max(prev.intentUntil, ev.now + MOMENTUM_EXTEND_MS);
      if (top < prev.lastTop - 0.5 && dist > 2) {
        return {
          state: {
            ...prev,
            mode: "detached",
            intentUntil,
            lastTop: top,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: false,
        };
      }
      if (dist <= prev.reattachPx) {
        return {
          state: {
            ...prev,
            mode: "follow",
            intentUntil,
            grewSinceDetach: false,
            lastTop: top,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: dist > 1,
        };
      }
      return {
        state: {
          ...prev,
          intentUntil,
          lastTop: top,
          lastScrollHeight: ev.geo.scrollHeight,
        },
        shouldPin: false,
      };
    }
    case "scrollend":
      return {
        state: { ...prev, intentUntil: Math.min(prev.intentUntil, ev.now) },
        shouldPin: false,
      };
    case "resize": {
      if (prev.mode === "follow") {
        const dist = distFromBottom(ev.geo);
        return {
          state: { ...prev, lastScrollHeight: ev.geo.scrollHeight },
          shouldPin: dist > 1,
        };
      }
      const grew = ev.geo.scrollHeight - prev.lastScrollHeight > 24;
      const dist = distFromBottom(ev.geo);
      if (dist <= 2) {
        return {
          state: {
            ...prev,
            mode: "follow",
            grewSinceDetach: false,
            lastTop: ev.geo.scrollTop,
            lastScrollHeight: ev.geo.scrollHeight,
          },
          shouldPin: false,
        };
      }
      return {
        state: {
          ...prev,
          grewSinceDetach: prev.grewSinceDetach || grew,
          lastScrollHeight: ev.geo.scrollHeight,
        },
        shouldPin: false,
      };
    }
    case "follow":
      return {
        state: { ...prev, mode: "follow", grewSinceDetach: false, intentUntil: 0 },
        shouldPin: true,
      };
    case "detach":
      return {
        state: {
          ...prev,
          mode: "detached",
          grewSinceDetach: ev.reason === "program" ? prev.grewSinceDetach : false,
        },
        shouldPin: false,
      };
    case "mark-new":
      return {
        state: prev.mode === "detached" ? { ...prev, grewSinceDetach: true } : prev,
        shouldPin: false,
      };
    case "pinned":
      return {
        state: {
          ...prev,
          lastTop: ev.geo.scrollTop,
          lastScrollHeight: ev.geo.scrollHeight,
        },
        shouldPin: false,
      };
  }
}

type ScrollAnchor = {
  el: Element;
  offsetTop: number;
};

export interface ThreadScroll {
  readonly mode: ScrollMode;
  follow(opts?: { snap?: boolean }): void;
  detach(reason: "user" | "program"): void;
  markNew(): void;
  pin(): void;
  preserve(el: Element, mutate: () => void): void;
  beforePatch(): ScrollAnchor | null;
  afterPatch(anchor: ScrollAnchor | null): void;
  destroy(): void;
}

const activeControllers = new WeakMap<HTMLElement, ThreadScroll>();
let currentController: ThreadScroll | null = null;

/** Detach the currently active chat thread before programmatic scrollIntoView (e.g. from runs.ts). */
export function requestThreadDetach(): void {
  currentController?.detach("program");
}

/**
 * Preserve an element's viewport position inside the active chat thread during a layout
 * mutation (e.g. expanding an older run trail in the middle of the thread).
 */
export function preserveInActiveThread(el: Element, mutate: () => void): void {
  const thread = el.closest<HTMLElement>(".thread");
  const ctrl = (thread ? activeControllers.get(thread) : undefined) ?? currentController;
  if (!ctrl) {
    mutate();
    return;
  }
  ctrl.preserve(el, mutate);
}

export function attachThreadScroll(
  thread: HTMLElement,
  body: HTMLElement,
  pill: HTMLButtonElement,
  opts: { onJump?: () => void } = {},
): ThreadScroll {
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  let state = createScrollState({ coarse });
  let touchStartY = 0;
  let pinning = false;
  let emptyPositioned = false;
  let lastQuestion: Element | null = null;

  const readGeo = (): ScrollGeometry => ({
    scrollTop: thread.scrollTop,
    scrollHeight: thread.scrollHeight,
    clientHeight: thread.clientHeight,
  });

  const isEmpty = (): boolean =>
    body.childElementCount === 1 && body.firstElementChild!.classList.contains("thread-empty");

  const syncPill = (): void => {
    const geo = readGeo();
    const canScroll = geo.scrollHeight - geo.clientHeight > 8;
    const show = !isEmpty() && state.mode === "detached" && canScroll && distFromBottom(geo) > state.reattachPx;
    pill.classList.toggle("is-hidden", !show);
    pill.classList.toggle("has-new", show && state.grewSinceDetach);
    pill.setAttribute("aria-hidden", show ? "false" : "true");
    pill.inert = !show;
  };

  const pin = (): void => {
    if (pinning) return;
    if (isEmpty()) {
      lastQuestion = null;
      if (emptyPositioned) {
        syncPill();
        return;
      }
      emptyPositioned = true;
      pinning = true;
      try {
        thread.scrollTop = 0;
        state = reduceScrollState(state, { type: "pinned", geo: readGeo() }).state;
      } finally {
        pinning = false;
      }
      syncPill();
      return;
    }
    emptyPositioned = false;
    pinning = true;
    try {
      const tail = body.lastElementChild;
      const question = tail?.classList.contains("room-chat-question") ? tail : null;
      if (question) {
        // A long decision opens at its question, not its last choice. The
        // browser clamps short cards to the bottom. Don't pull a reader back
        // up when they scroll through the answers or expand the sources.
        const top = thread.scrollTop + question.getBoundingClientRect().top - thread.getBoundingClientRect().top;
        thread.scrollTop = Math.max(top - 4, question === lastQuestion ? thread.scrollTop : 0);
      } else {
        thread.scrollTop = thread.scrollHeight;
      }
      lastQuestion = question;
      state = reduceScrollState(state, { type: "pinned", geo: readGeo() }).state;
    } finally {
      pinning = false;
    }
    syncPill();
  };

  const dispatch = (ev: ScrollEvent): void => {
    if (isEmpty()) {
      syncPill();
      return;
    }
    const next = reduceScrollState(state, ev);
    state = next.state;
    if (next.shouldPin) pin();
    else syncPill();
  };

  const onWheel = (e: WheelEvent): void => {
    dispatch({
      type: "wheel",
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      ctrlKey: e.ctrlKey,
      geo: readGeo(),
      now: performance.now(),
    });
  };

  const onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1) return;
    touchStartY = e.touches[0]!.clientY;
    dispatch({ type: "touchstart" });
  };

  const onTouchMove = (e: TouchEvent): void => {
    if (!state.touching || e.touches.length !== 1) return;
    const dy = e.touches[0]!.clientY - touchStartY;
    dispatch({ type: "touchmove", deltaYFromStart: dy, geo: readGeo(), now: performance.now() });
  };

  const onTouchEnd = (e: TouchEvent): void => {
    if (e.touches.length > 0) return;
    dispatch({ type: "touchend", now: performance.now() });
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    if (e.target === thread && e.offsetX >= thread.clientWidth) {
      dispatch({ type: "bardown" });
    }
  };

  const onWindowPointerUp = (): void => {
    if (!state.barDrag) return;
    dispatch({ type: "barup", now: performance.now() });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("input,textarea,select,[contenteditable]")) return;
    const detachKey = e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey);
    const downKey = e.key === "PageDown" || e.key === "ArrowDown" || e.key === "End" || (e.key === " " && !e.shiftKey);
    if (!detachKey && !downKey) return;
    dispatch({ type: "keydown", detach: detachKey, geo: readGeo(), now: performance.now() });
  };

  const onScroll = (): void => {
    if (pinning || isEmpty()) {
      syncPill();
      return;
    }
    dispatch({ type: "scroll", geo: readGeo(), now: performance.now() });
  };

  const onScrollEnd = (): void => {
    dispatch({ type: "scrollend", now: performance.now() });
  };

  const onPillClick = (): void => {
    controller.follow({ snap: true });
    opts.onJump?.();
  };

  thread.addEventListener("wheel", onWheel, { passive: true });
  thread.addEventListener("touchstart", onTouchStart, { passive: true });
  thread.addEventListener("touchmove", onTouchMove, { passive: true });
  thread.addEventListener("touchend", onTouchEnd, { passive: true });
  thread.addEventListener("touchcancel", onTouchEnd, { passive: true });
  thread.addEventListener("pointerdown", onPointerDown);
  thread.addEventListener("keydown", onKeyDown);
  thread.addEventListener("scroll", onScroll, { passive: true });
  thread.addEventListener("scrollend", onScrollEnd, { passive: true });
  window.addEventListener("pointerup", onWindowPointerUp, true);
  window.addEventListener("pointercancel", onWindowPointerUp, true);
  pill.addEventListener("click", onPillClick);

  let ro: ResizeObserver | null = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(() => {
      if (!thread.isConnected) return;
      dispatch({ type: "resize", geo: readGeo() });
    });
    ro.observe(thread);
    ro.observe(body);
  }

  const controller: ThreadScroll = {
    get mode(): ScrollMode {
      return state.mode;
    },
    follow(fOpts?: { snap?: boolean }): void {
      if (fOpts?.snap === false) emptyPositioned = false;
      state = reduceScrollState(state, { type: "follow" }).state;
      if (fOpts?.snap !== false) pin();
      else syncPill();
    },
    detach(reason: "user" | "program"): void {
      dispatch({ type: "detach", reason });
    },
    markNew(): void {
      dispatch({ type: "mark-new" });
    },
    pin,
    preserve(el: Element, mutate: () => void): void {
      const beforeTop = el.getBoundingClientRect().top;
      mutate();
      const afterTop = el.getBoundingClientRect().top;
      const diff = afterTop - beforeTop;
      if (Math.abs(diff) > 0.5) {
        thread.scrollTop += diff;
      }
      const geo = readGeo();
      state = { ...state, lastTop: geo.scrollTop, lastScrollHeight: geo.scrollHeight };
      if (distFromBottom(geo) > state.reattachPx) {
        dispatch({ type: "detach", reason: "program" });
      } else {
        syncPill();
      }
    },
    beforePatch(): ScrollAnchor | null {
      if (isEmpty()) return null;
      // Catch an upward scroll that moved scrollTop before the async scroll event fired.
      if (state.mode === "follow") {
        const geo = readGeo();
        if (geo.scrollHeight === state.lastScrollHeight && geo.scrollTop < state.lastTop - 2 && distFromBottom(geo) > state.reattachPx) {
          dispatch({ type: "scroll", geo, now: performance.now() });
        }
      }
      if (state.mode !== "detached") return null;
      const rect = thread.getBoundingClientRect();
      const children = body.children;
      for (let i = 0; i < children.length; i++) {
        const el = children[i]!;
        const r = el.getBoundingClientRect();
        if (r.bottom >= rect.top && r.top <= rect.bottom) {
          return { el, offsetTop: r.top - rect.top };
        }
      }
      return null;
    },
    afterPatch(anchor: ScrollAnchor | null): void {
      if (isEmpty()) {
        if (!emptyPositioned) pin();
        else syncPill();
        return;
      }
      emptyPositioned = false;
      if (state.mode === "follow") {
        pin();
        return;
      }
      if (anchor && anchor.el.isConnected) {
        const rect = thread.getBoundingClientRect();
        const curOffset = anchor.el.getBoundingClientRect().top - rect.top;
        const delta = curOffset - anchor.offsetTop;
        if (Math.abs(delta) > 0.5) {
          thread.scrollTop += delta;
        }
      }
      const geo = readGeo();
      const grew = geo.scrollHeight - state.lastScrollHeight > 24;
      state = {
        ...state,
        lastTop: geo.scrollTop,
        lastScrollHeight: geo.scrollHeight,
        grewSinceDetach: state.grewSinceDetach || grew,
      };
      syncPill();
    },
    destroy(): void {
      thread.removeEventListener("wheel", onWheel);
      thread.removeEventListener("touchstart", onTouchStart);
      thread.removeEventListener("touchmove", onTouchMove);
      thread.removeEventListener("touchend", onTouchEnd);
      thread.removeEventListener("touchcancel", onTouchEnd);
      thread.removeEventListener("pointerdown", onPointerDown);
      thread.removeEventListener("keydown", onKeyDown);
      thread.removeEventListener("scroll", onScroll);
      thread.removeEventListener("scrollend", onScrollEnd);
      window.removeEventListener("pointerup", onWindowPointerUp, true);
      window.removeEventListener("pointercancel", onWindowPointerUp, true);
      pill.removeEventListener("click", onPillClick);
      ro?.disconnect();
      activeControllers.delete(thread);
      if (currentController === controller) currentController = null;
    },
  };

  activeControllers.set(thread, controller);
  currentController = controller;
  state = { ...state, lastTop: thread.scrollTop, lastScrollHeight: thread.scrollHeight };
  syncPill();
  return controller;
}
