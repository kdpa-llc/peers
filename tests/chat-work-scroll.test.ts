/** Unit tests for unified chat live-work helpers and thread scroll-follow reducer. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SENDING_GRACE_MS,
  SETTLING_MAX_MS,
  trimThinkingTail,
  workLabel,
  workPhase,
} from "../web/lib/chat.ts";
import {
  createScrollState,
  MOMENTUM_MS,
  REATTACH_FINE_PX,
  reduceScrollState,
  WHEEL_INTENT_MS,
} from "../web/lib/thread-scroll.ts";

test("workLabel follows priority: sending > running step/activity > writing > thinking > starting", () => {
  assert.equal(workLabel("sending", null, "Editing foo.md", "Working"), "Sending…");
  assert.equal(
    workLabel(
      "working",
      { startedAt: "2026-04-01T00:00:00Z", steps: [{ id: "1", summary: "Reading notes.md", status: "running" }] },
      "Editing Plans.md",
      undefined,
    ),
    "Editing Plans.md",
  );
  assert.equal(
    workLabel(
      "working",
      { startedAt: "2026-04-01T00:00:00Z", steps: [{ id: "1", summary: "Reading notes.md", status: "running" }] },
      undefined,
      undefined,
    ),
    "Reading notes.md",
  );
  assert.equal(
    workLabel(
      "working",
      { startedAt: "2026-04-01T00:00:00Z", steps: [], text: "Hello world" },
      undefined,
      undefined,
    ),
    "Writing…",
  );
  assert.equal(
    workLabel(
      "working",
      { startedAt: "2026-04-01T00:00:00Z", steps: [], thinking: "Checking outline" },
      undefined,
      undefined,
    ),
    "Thinking…",
  );
  assert.equal(workLabel("working", null, undefined, undefined), "Starting…");
});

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
