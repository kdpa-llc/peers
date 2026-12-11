import assert from "node:assert/strict";
import { test } from "node:test";
import { finishAfterMotion } from "../web/lib/motion.ts";

function animationFor(endTime: number) {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const finished = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return {
    finished,
    effect: { getComputedTiming: () => ({ endTime }) },
    resolve,
    reject,
  };
}

test("C14.4: a missing completion ends the close after the motion and a short margin", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  finishAfterMotion([animationFor(150), animationFor(350)], () => finishes++);
  t.mock.timers.tick(350);
  assert.equal(finishes, 0);
  t.mock.timers.tick(50);
  assert.equal(finishes, 1);
});

test("C14.4: a motion that finishes or is cancelled can end the close before the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  const pane = animationFor(350);
  const veil = animationFor(350);
  finishAfterMotion([pane, veil], () => finishes++);
  pane.resolve();
  veil.reject(new Error("transition cancelled"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(finishes, 1);
  t.mock.timers.tick(400);
  assert.equal(finishes, 1);
});

test("C14.4: a taken-back close ignores its old motion and timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  const oldExit = animationFor(350);
  const cancel = finishAfterMotion([oldExit], () => finishes++);
  t.mock.timers.tick(80);
  cancel();
  const newExit = animationFor(350);
  finishAfterMotion([newExit], () => finishes++);
  oldExit.resolve();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(320);
  assert.equal(finishes, 0);
  t.mock.timers.tick(80);
  assert.equal(finishes, 1);
});

test("C14.4: a close with no motion ends directly", async () => {
  let finishes = 0;
  finishAfterMotion([], () => finishes++);
  await Promise.resolve();
  assert.equal(finishes, 1);
});

test("C14.4: a stalled one-second motion gets its full time before cleanup", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  finishAfterMotion([animationFor(1_000)], () => finishes++);
  t.mock.timers.tick(1_049);
  assert.equal(finishes, 0, "the fallback must wait for the actual motion plus its margin");
  t.mock.timers.tick(1);
  assert.equal(finishes, 1);
});

test("C14.4: showing a sheet checks its deadline while the timer is suspended", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);

  class Transition {
    readonly transitionProperty = "transform";
    readonly effect = animationFor(1_000).effect;
    readonly finished = new Promise<never>(() => {});
  }
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  for (const [name, value] of Object.entries({ document: visibility, CSSTransition: Transition })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  // Load the browser helper with the test's DOM globals in place.
  const moduleUrl = new URL("../web/ui/sheet-motion.ts", import.meta.url);
  const { finishAfterSheetExit } = await import(moduleUrl.href);
  let finishes = 0;
  const transition = new Transition();
  finishAfterSheetExit({ getAnimations: () => [transition] }, { getAnimations: () => [] }, () => finishes++);

  const show = (at: number, hidden: boolean): void => {
    now = at;
    visibility.hidden = hidden;
    visibility.dispatchEvent(new Event("visibilitychange"));
  };
  show(100, true);
  show(200, false);
  assert.equal(finishes, 0, "showing the page before the deadline must leave the close running");
  show(1_050, true);
  assert.equal(finishes, 0, "a hidden page must wait to check the deadline");
  show(1_051, false);
  assert.equal(finishes, 1, "showing the page after the deadline must finish before its timer runs");
  t.mock.timers.tick(1_051);
  assert.equal(finishes, 1);
});
