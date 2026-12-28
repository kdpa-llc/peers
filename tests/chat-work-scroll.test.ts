/** Unit tests for unified chat live-work helpers and thread scroll-follow reducer. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SENDING_GRACE_MS,
  SETTLING_MAX_MS,
  trimThinkingTail,
  triggerExcerpt,
  workPhase,
} from "../web/lib/chat.ts";
import {
  attachThreadScroll,
  createScrollState,
  MOMENTUM_MS,
  REATTACH_FINE_PX,
  reduceScrollState,
  WHEEL_INTENT_MS,
} from "../web/lib/thread-scroll.ts";

test("workPhase handles working, sending grace period, and settling window cleanly", () => {
  const now = 100_000;
  assert.equal(
    workPhase({ working: true, now, wasWorking: false, hasStreamedText: false, newBotMessageArrived: false }),
    "working",
  );
  assert.equal(
    workPhase({
      working: false,
      lastMessageRole: "owner",
      lastMessagePending: true,
      now,
      wasWorking: false,
      hasStreamedText: false,
      newBotMessageArrived: false,
    }),
    "sending",
  );
  assert.equal(
    workPhase({
      working: false,
      lastMessageRole: "owner",
      lastMessagePending: false,
      lastSendAt: now - (SENDING_GRACE_MS - 500),
      now,
      wasWorking: false,
      hasStreamedText: false,
      newBotMessageArrived: false,
    }),
    "sending",
  );
  assert.equal(
    workPhase({
      working: false,
      lastMessageRole: "owner",
      lastMessagePending: false,
      lastSendAt: now - (SENDING_GRACE_MS + 100),
      now,
      wasWorking: false,
      hasStreamedText: false,
      newBotMessageArrived: false,
    }),
    "none",
  );
  // Leaving working with streamed text and no final message yet enters settling (<= 4s).
  assert.equal(
    workPhase({
      working: false,
      now,
      wasWorking: true,
      hasStreamedText: true,
      newBotMessageArrived: false,
    }),
    "settling",
  );
  assert.equal(
    workPhase({
      working: false,
      now,
      wasWorking: false,
      hasStreamedText: true,
      newBotMessageArrived: false,
      settlingSince: now - (SETTLING_MAX_MS - 200),
    }),
    "settling",
  );
  // Once the 4s settling cap expires or the final message arrives, phase becomes none.
  assert.equal(
    workPhase({
      working: false,
      now,
      wasWorking: false,
      hasStreamedText: true,
      newBotMessageArrived: false,
      settlingSince: now - SETTLING_MAX_MS,
    }),
    "none",
  );
  assert.equal(
    workPhase({
      working: false,
      now,
      wasWorking: true,
      hasStreamedText: true,
      newBotMessageArrived: true,
    }),
    "none",
  );
});

test("trigger cards preserve short instructions, and shorten long ones without splitting words or emoji", () => {
  assert.equal(triggerExcerpt("Read the plan\nCheck the dates."), undefined);
  assert.equal(triggerExcerpt("Check the plan.\n".repeat(7)), "Check the plan. ".repeat(7).trim());
  assert.equal(triggerExcerpt("Budget ".repeat(80)), "Budget ".repeat(23).trim() + "…");
  assert.equal(triggerExcerpt("Deadline ".repeat(80)), "Deadline ".repeat(17).trim() + "…");
  assert.equal(triggerExcerpt("🗓".repeat(250)), "🗓".repeat(160) + "…");
});

test("trimThinkingTail preserves short text and cuts long text cleanly at a word boundary", () => {
  assert.deepEqual(trimThinkingTail("  Short thought.  ", 100), { preview: "Short thought.", truncated: false });
  const long = "word ".repeat(100).trim();
  const res = trimThinkingTail(long, 60);
  assert.equal(res.truncated, true);
  assert.ok(res.preview.startsWith("…"));
  assert.ok(res.preview.length <= 61);
  assert.ok(!res.preview.startsWith("… "));
});

test("reduceScrollState: layout shrink does not detach; wheel up detaches immediately; reattach uses hysteresis", () => {
  let s = createScrollState();
  // Initial pin at bottom of 2000px thread in 500px viewport -> scrollTop = 1500
  s = reduceScrollState(s, { type: "pinned", geo: { scrollTop: 1500, scrollHeight: 2000, clientHeight: 500 } }).state;
  assert.equal(s.mode, "follow");

  // Layout shrinks (e.g. detail collapses or turn settles) -> browser clamps scrollTop to 1200 and fires scroll WITHOUT user intent.
  let r = reduceScrollState(s, { type: "scroll", geo: { scrollTop: 1200, scrollHeight: 1700, clientHeight: 500 }, now: 1000 });
  s = r.state;
  assert.equal(s.mode, "follow", "layout-driven shrink must never detach");
  assert.equal(r.shouldPin, false);

  // Content grows while following -> ResizeObserver triggers pin.
  r = reduceScrollState(s, { type: "resize", geo: { scrollTop: 1200, scrollHeight: 1900, clientHeight: 500 } });
  s = r.state;
  assert.equal(s.mode, "follow");
  assert.equal(r.shouldPin, true);
  s = reduceScrollState(s, { type: "pinned", geo: { scrollTop: 1400, scrollHeight: 1900, clientHeight: 500 } }).state;

  // Horizontal wheel or ctrl-wheel (pinch zoom) must be ignored.
  r = reduceScrollState(s, { type: "wheel", deltaX: -50, deltaY: -10, ctrlKey: false, geo: { scrollTop: 1400, scrollHeight: 1900, clientHeight: 500 }, now: 1100 });
  assert.equal(r.state.mode, "follow");
  r = reduceScrollState(s, { type: "wheel", deltaX: 0, deltaY: -40, ctrlKey: true, geo: { scrollTop: 1400, scrollHeight: 1900, clientHeight: 500 }, now: 1100 });
  assert.equal(r.state.mode, "follow");

  // Small vertical wheel up (-30px, well below old 80px trap) detaches immediately!
  r = reduceScrollState(s, { type: "wheel", deltaX: 0, deltaY: -30, ctrlKey: false, geo: { scrollTop: 1400, scrollHeight: 1900, clientHeight: 500 }, now: 1200 });
  s = r.state;
  assert.equal(s.mode, "detached");
  assert.equal(r.shouldPin, false);

  // Browser scroll event lands at 1370 (dist=30 > REATTACH_FINE_PX=16) -> stays detached!
  r = reduceScrollState(s, { type: "scroll", geo: { scrollTop: 1370, scrollHeight: 1900, clientHeight: 500 }, now: 1220 });
  s = r.state;
  assert.equal(s.mode, "detached");

  // Streaming grows thread by 100px while detached -> does NOT pin, marks grewSinceDetach!
  r = reduceScrollState(s, { type: "resize", geo: { scrollTop: 1370, scrollHeight: 2000, clientHeight: 500 } });
  s = r.state;
  assert.equal(s.mode, "detached");
  assert.equal(r.shouldPin, false);
  assert.equal(s.grewSinceDetach, true);

  // User wheels back down within REATTACH_FINE_PX -> reattaches and clears grewSinceDetach!
  const nearBottom = 2000 - 500 - (REATTACH_FINE_PX - 2);
  r = reduceScrollState(s, {
    type: "wheel",
    deltaX: 0,
    deltaY: 40,
    ctrlKey: false,
    geo: { scrollTop: nearBottom, scrollHeight: 2000, clientHeight: 500 },
    now: 1200 + WHEEL_INTENT_MS + 100,
  });
  s = r.state;
  assert.equal(s.mode, "follow");
  assert.equal(s.grewSinceDetach, false);
  assert.equal(r.shouldPin, true);
});

test("reduceScrollState: touch drag + momentum, scrollbar drag, and short non-scrollable threads", () => {
  // Short content (scrollTop === 0) must not detach on wheel up or touch down.
  let short = createScrollState();
  short = reduceScrollState(short, { type: "wheel", deltaX: 0, deltaY: -40, ctrlKey: false, geo: { scrollTop: 0, scrollHeight: 300, clientHeight: 500 }, now: 500 }).state;
  assert.equal(short.mode, "follow");

  // Touch drag down (> 2px) detaches and keeps intent window open for momentum after touchend.
  let t = createScrollState({ coarse: true });
  t = reduceScrollState(t, { type: "pinned", geo: { scrollTop: 1000, scrollHeight: 1500, clientHeight: 500 } }).state;
  t = reduceScrollState(t, { type: "touchstart" }).state;
  t = reduceScrollState(t, { type: "touchmove", deltaYFromStart: 12, geo: { scrollTop: 1000, scrollHeight: 1500, clientHeight: 500 }, now: 1000 }).state;
  assert.equal(t.mode, "detached");
  t = reduceScrollState(t, { type: "touchend", now: 1100 }).state;
  assert.equal(t.touching, false);
  assert.ok(t.intentUntil >= 1100 + MOMENTUM_MS);

  // Scrollbar drag up detaches cleanly.
  let bar = createScrollState();
  bar = reduceScrollState(bar, { type: "pinned", geo: { scrollTop: 1000, scrollHeight: 1500, clientHeight: 500 } }).state;
  bar = reduceScrollState(bar, { type: "bardown" }).state;
  bar = reduceScrollState(bar, { type: "scroll", geo: { scrollTop: 700, scrollHeight: 1500, clientHeight: 500 }, now: 2000 }).state;
  assert.equal(bar.mode, "detached");
  bar = reduceScrollState(bar, { type: "barup", now: 2050 }).state;
  assert.equal(bar.barDrag, false);
  assert.equal(bar.mode, "detached");

  // Subpixel rounding where scrollTop didn't change after pin must never request another pin.
  let sub = createScrollState();
  sub = reduceScrollState(sub, { type: "pinned", geo: { scrollTop: 997.4, scrollHeight: 1500, clientHeight: 500 } }).state;
  const echo = reduceScrollState(sub, { type: "scroll", geo: { scrollTop: 997.4, scrollHeight: 1500, clientHeight: 500 }, now: 3000 });
  assert.equal(echo.shouldPin, false);
});

test("attachThreadScroll: empty threads, first messages and tall questions open at the right reading position", () => {
  type Listener = (ev: any) => void;
  const listeners = new Map<string, Listener[]>();
  const winListeners = new Map<string, Listener[]>();
  const resizeCallbacks: (() => void)[] = [];

  const prevWindow = (globalThis as any).window;
  const prevResizeObserver = (globalThis as any).ResizeObserver;

  (globalThis as any).window = {
    addEventListener(type: string, fn: Listener) {
      winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
    },
    removeEventListener(type: string, fn: Listener) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((f) => f !== fn));
    },
  };
  (globalThis as any).ResizeObserver = class {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      resizeCallbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  };

  try {
    let empty = true;
    const thread: any = {
      scrollTop: 120,
      scrollHeight: 600,
      clientHeight: 200,
      clientWidth: 320,
      isConnected: true,
      addEventListener(type: string, fn: Listener) {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
      removeEventListener(type: string, fn: Listener) {
        listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn));
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 200 };
      },
    };
    const emptyEl = { classList: { contains: (c: string) => c === "thread-empty" } };
    const msgEl = { classList: { contains: () => false }, isConnected: true, getBoundingClientRect: () => ({ top: 0, bottom: 80 }) };
    const body: any = {
      get childElementCount() { return 1; },
      get firstElementChild() { return empty ? emptyEl : msgEl; },
      get children() { return [empty ? emptyEl : msgEl]; },
    };
    const pill: any = {
      classes: new Set<string>(),
      inert: true,
      classList: { toggle(name: string, force?: boolean) { if (force) pill.classes.add(name); else pill.classes.delete(name); } },
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
    };

    const ctrl = attachThreadScroll(thread, body, pill);
    // Opening an empty thread places it at the top once.
    ctrl.follow({ snap: false });
    const a0 = ctrl.beforePatch();
    ctrl.afterPatch(a0);
    assert.equal(thread.scrollTop, 0, "empty thread opens at scrollTop = 0");

    // User scrolls down near the bottom of the tall empty state (e.g. suggestions in closed landscape).
    thread.scrollTop = 392;
    for (const fn of listeners.get("wheel") ?? []) {
      fn({ deltaX: 0, deltaY: 40, ctrlKey: false });
    }
    assert.equal(thread.scrollTop, 392, "wheel near bottom while empty must not jump back to top");

    // Keyboard opens / viewport shrinks (ResizeObserver + direct pin() from syncVisualViewport).
    thread.clientHeight = 140;
    for (const cb of resizeCallbacks) cb();
    assert.equal(thread.scrollTop, 392, "resize while empty must not jump back to top");
    ctrl.pin();
    assert.equal(thread.scrollTop, 392, "keyboard pin() while empty must not jump back to top");

    // Keydown while empty must not move scrollTop either.
    for (const fn of listeners.get("keydown") ?? []) {
      fn({ key: "PageDown", shiftKey: false, target: null });
    }
    assert.equal(thread.scrollTop, 392, "keydown while empty must not jump back to top");

    // Live redraw while still empty keeps user's scroll position.
    const a1 = ctrl.beforePatch();
    ctrl.afterPatch(a1);
    assert.equal(thread.scrollTop, 392, "live patch while still empty must not jump back to top");

    // First message arrives: must pin to bottom!
    const a2 = ctrl.beforePatch();
    empty = false;
    thread.scrollHeight = 720;
    ctrl.afterPatch(a2);
    assert.equal(thread.scrollTop, 720, "first message must still pin to bottom");

    // The last question starts at 480, above the last screen of the thread.
    body.lastElementChild = {
      classList: { contains: (c: string) => c === "room-chat-question" },
      getBoundingClientRect: () => ({ top: 480 - thread.scrollTop }),
    };
    thread.scrollHeight = 1000;
    ctrl.afterPatch(null);
    assert.equal(thread.scrollTop, 476, "show the question, even when the answers fill a screen");
    thread.scrollTop = 610;
    resizeCallbacks[0]!();
    ctrl.afterPatch(null);
    assert.equal(thread.scrollTop, 610, "reading further into the answers survives a resize and a live update");
    body.lastElementChild = msgEl;
    ctrl.afterPatch(null);
    assert.equal(thread.scrollTop, 1000, "resume following when the question is answered");

    ctrl.destroy();
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
    if (prevResizeObserver === undefined) delete (globalThis as any).ResizeObserver;
    else (globalThis as any).ResizeObserver = prevResizeObserver;
  }
});
