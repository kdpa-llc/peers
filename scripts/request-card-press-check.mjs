import assert from "node:assert/strict";

const eventTypes = [
  "pointerdown", "pointermove", "pointerup", "pointercancel", "gotpointercapture", "lostpointercapture",
  "mousedown", "mousemove", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "selectstart",
  "dragstart", "touchstart", "touchmove", "touchend", "touchcancel",
];

export async function installPressTrace(page) {
  await page.evaluate((eventTypes) => {
    const listeners = new Set();
    for (const target of [window, document]) {
      const add = target.addEventListener.bind(target);
      target.addEventListener = (type, listener, options) => {
        if (options?.signal && new Error().stack?.includes("request-card.ts")) {
          const entry = {};
          listeners.add(entry);
          options.signal.addEventListener("abort", () => listeners.delete(entry), { once: true });
        }
        add(type, listener, options);
      };
    }
    const timers = new Set();
    const startTimer = window.setTimeout.bind(window);
    const clearTimer = window.clearTimeout.bind(window);
    window.setTimeout = (run, ...args) => {
      if (!new Error().stack?.includes("request-card.ts")) return startTimer(run, ...args);
      const id = startTimer((...values) => { timers.delete(id); run(...values); }, ...args);
      timers.add(id);
      return id;
    };
    window.clearTimeout = (id) => { timers.delete(id); clearTimer(id); };
    window.cardPressTrace = { window: [], document: [], listeners, timers, dropRelease: false };
    for (const [phase, target] of [["window", window], ["document", document]]) {
      for (const type of eventTypes) {
        target.addEventListener(type, (event) => {
          if ((type === "pointermove" || type === "mousemove") && !event.buttons) return;
          const trace = window.cardPressTrace;
          trace[phase].push({
            type, at: event.timeStamp, pointer: event.pointerId, x: event.clientX,
            target: event.target instanceof Element ? event.target.closest("button")?.title ?? event.target.className : "",
            changed: Array.from(event.changedTouches ?? [], (t) => t.identifier),
          });
          if (phase === "window" && type === "pointerup" && trace.dropRelease) {
            trace.dropRelease = false;
            event.stopImmediatePropagation();
          }
        }, true);
      }
    }
  }, eventTypes);
}

const reset = (page) => page.evaluate(() => {
  window.cardPressTrace.window = [];
  window.cardPressTrace.document = [];
});
const trace = (page) => page.evaluate(() => ({
  observed: window.cardPressTrace.window,
  reached: window.cardPressTrace.document,
}));
const kinds = (entries) => entries.map(({ type }) => type);
export function assertWholePress(observed, reached, baseline, label) {
  assert.deepEqual(reached, observed, `${label}: every dispatched event must reach the page in order`);
  assert.deepEqual(reached, baseline, `${label}: the same event sequence as with no card`);
}
const center = async (target) => {
  const { x, y, width, height } = await target.boundingBox();
  return [x + width / 2, y + height / 2];
};
const facePoint = async (target) => {
  const { x, y } = await target.boundingBox();
  return [x + 8, y + 8];
};
const idle = (page) => page.waitForFunction(() =>
  !window.cardPressTrace.listeners.size && !window.cardPressTrace.timers.size, null, { timeout: 3000 });

/** Wait for a gap from the recorded event, then assert against the gap of the delivered input. */
const after = (page, time, gap) => page.waitForFunction(({ time, gap }) =>
  performance.now() >= time + gap, { time, gap }, { timeout: gap + 3000 });

export async function testDismissalContinuity({ page, ctx, config, trigger, quiet }) {
  await installPressTrace(page);
  const card = page.locator(".request-card");
  const touch = config.touch;
  const act = touch ? "tap" : "click";
  const input = touch ? page.touchscreen : page.mouse;
  const limit = touch ? 300 : 500;
  const note = new URL(page.url()).hash;
  const framePath = "#/p/Areas/Finances/Space/index.html";
  const go = async (hash) => {
    await page.evaluate((hash) => { location.hash = hash; }, hash);
    await page.locator(hash === framePath ? ".app-view iframe" : ".page-body .md-block").first().waitFor();
  };
  const openAndClose = async (point) => {
    await trigger[act]();
    await card.waitFor();
    await reset(page);
    await input[act](...point);
    await card.waitFor({ state: "detached" });
    assert.ok(await page.evaluate(() => window.cardPressTrace.listeners.size > 0), "the dismissal guard is listening");
    const { observed } = await trace(page);
    return observed.find((event) => event.type === "click").at;
  };

  for (const name of touch ? ["unseen release"] : ["release over a frame", "unseen release", "two-second hold"]) {
    const overFrame = name === "release over a frame";
    const path = overFrame ? framePath : note;
    await go(path);
    const other = overFrame ? page.locator('.agent-main[title^="Health"]') : quiet;
    await other.scrollIntoViewIfNeeded();
    await trigger.evaluate((el) => el.focus({ preventScroll: true }));
    const target = await facePoint(other);
    await reset(page);
    await input[act](...target);
    await page.waitForFunction((path) => location.hash !== path, path, { timeout: 3000 });
    const route = await page.evaluate(() => location.hash);
    const baseline = kinds((await trace(page)).reached);
    assert.ok(baseline.includes("click"), `${name} baseline has the browser click`);

    await go(path);
    let point = target;
    let inside;
    if (overFrame) {
      const { x, y } = await page.locator(".app-view iframe").boundingBox();
      point = [x - 6, y + 120];
      inside = [x + 80, y + 120];
    }
    const closed = await openAndClose(point);
    await after(page, closed, touch ? 90 : 130);
    if (name === "unseen release") {
      await page.evaluate(() => { window.cardPressTrace.dropRelease = true; });
    }
    if (touch) {
      await input.tap(...point);
    } else {
      await page.mouse.move(...point);
      await page.mouse.down();
      if (overFrame) await page.mouse.move(...inside, { steps: 4 });
      if (name === "two-second hold") {
        const { observed } = await trace(page);
        const down = observed.filter((e) => e.type === "pointerdown").at(-1).at;
        await after(page, down, 2000);
      }
      await page.mouse.up();
    }

    const held = await trace(page);
    const down = held.observed.filter((e) => e.type === "pointerdown").at(-1).at;
    const release = held.observed.filter((e) => e.type === "pointerup").at(-1).at;
    const gap = down - closed;
    assert.ok(gap > 0 && gap < limit, `${name} starts inside the window (${Math.round(gap)} ms)`);
    if (name === "two-second hold") assert.ok(release - down >= 2000, `${name} lasts two seconds`);
    assert.deepEqual(kinds(held.reached.filter((e) => e.at >= down)), [], `${name} leaked the taken press`);

    await after(page, closed, limit + 55);
    await other.scrollIntoViewIfNeeded();
    const nextPoint = await facePoint(other);
    assert.ok(await other.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), nextPoint), `${name} next press hits the face`);
    await reset(page);
    await input[act](...nextPoint);
    const next = await trace(page);
    const nextGap = next.observed.find((e) => e.type === "pointerdown").at - closed;
    assert.ok(nextGap > limit, `${name} next press starts after the window`);
    assertWholePress(kinds(next.observed), kinds(next.reached), baseline, `${name} next press`);
    assert.equal(await page.evaluate(() => location.hash), route,
      `${name} next press opens the same agent as the baseline (${next.reached.find((event) => event.type === "click")?.target})`);
    await idle(page);
    console.log(`    ${name} ${touch ? "finger" : "mouse"}, ${Math.round(gap)} ms down, next ${Math.round(nextGap)} ms: ${kinds(next.reached).join(", ")}; 0 listeners and timers`);
  }

  if (!touch || ctx.browser().browserType().name() !== "chromium") return;
  await go(note);
  const first = await center(quiet);
  const second = [first[0] + 200, first[1]];
  const contact = ([x, y], id) => ({ x, y, id });
  const a = contact(first, 1);
  const b = contact(second, 2);
  const cases = [a, b].flatMap((firstRelease) => [160, 390].map((secondGap) => ({
    firstRelease, secondGap,
    name: `second finger ${secondGap < limit ? "inside" : "after"} the window, ${firstRelease === b ? "released first" : "released after the taken finger"}`,
  })));
  const series = async (probe, cdp, { firstRelease, secondGap, name }, closed) => {
    const dispatch = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    await reset(probe);
    await dispatch("touchStart", [a]);
    const firstDown = (await trace(probe)).observed.find((e) => e.type === "pointerdown");
    assert.ok(firstDown, `${name}: first finger starts`);
    await after(probe, closed ?? firstDown.at, closed === undefined ? secondGap - 75 : secondGap);
    await dispatch("touchStart", [a, b]);
    // Chromium ends the listed contact, then ends the remaining contact with an empty list.
    await dispatch("touchEnd", [firstRelease]);
    await dispatch("touchEnd", []);
    const { observed, reached } = await trace(probe);
    const secondDown = observed.find((e) => e.type === "pointerdown" && e.pointer !== firstDown.pointer);
    assert.ok(secondDown, `${name}: second finger starts`);
    const releases = observed.filter((e) => e.type === "pointerup");
    const ids = [firstDown.pointer, secondDown.pointer];
    assert.deepEqual(releases.map((e) => e.pointer), firstRelease === a ? ids : ids.reverse(), `${name}: release order`);
    const firstOnly = (e) => e.pointer === firstDown.pointer || (e.changed.includes(a.id) && !e.changed.includes(b.id));
    const secondPress = (events) => kinds(events.filter((e) => e.at >= secondDown.at && !firstOnly(e)));
    const secondUp = releases.find((e) => e.pointer === secondDown.pointer);
    return { secondObserved: secondPress(observed), secondEvents: secondPress(reached),
      firstEvents: kinds(reached.filter(firstOnly)), firstGap: firstDown.at - closed,
      gap: secondDown.at - closed, releaseGap: secondUp.at - closed };
  };
  const baselinePage = await ctx.newPage();
  const baselines = [];
  try {
    const url = new URL(page.url());
    url.searchParams.delete("pair");
    await baselinePage.goto(url.href);
    await baselinePage.locator(".page-body .md-block").first().waitFor();
    const baselineFace = baselinePage.locator('.ar-face[title="Finances"]');
    await baselineFace.waitFor();
    assert.ok(await baselineFace.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), first),
      "the baseline first finger hits the same face");
    await installPressTrace(baselinePage);
    const baselineInput = await ctx.newCDPSession(baselinePage);
    for (const sample of cases) {
      const { secondObserved, secondEvents } = await series(baselinePage, baselineInput, sample);
      assert.deepEqual(secondEvents, secondObserved, `${sample.name} baseline gets every event in order`);
      assert.ok(secondEvents.includes("touchstart") && secondEvents.includes("touchend"), `${sample.name} baseline has touch events`);
      if (sample.firstRelease === b) {
        assert.ok(secondEvents.includes("gotpointercapture") && secondEvents.includes("lostpointercapture"),
          `${sample.name} baseline has both capture events`);
      }
      baselines.push(secondEvents);
    }
  } finally {
    await baselinePage.close();
  }

  const cdp = await ctx.newCDPSession(page);
  try {
    for (const [i, sample] of cases.entries()) {
      const { name, secondGap } = sample;
      const closed = await openAndClose(first);
      await after(page, closed, 75);
      const result = await series(page, cdp, sample, closed);
      assert.ok(result.firstGap > 0 && result.firstGap < limit, `${name}: first finger must be taken`);
      assert.equal(result.gap < limit, secondGap < limit, `${name}: down at ${Math.round(result.gap)} ms`);
      assert.equal(result.releaseGap < limit, secondGap < limit, `${name}: up at ${Math.round(result.releaseGap)} ms`);
      assertWholePress(result.secondObserved, result.secondEvents, baselines[i], name);
      assert.deepEqual(result.firstEvents, [], `${name} let the taken finger through`);
      await idle(page);
      console.log(`    ${name}, down ${Math.round(result.gap)} ms, up ${Math.round(result.releaseGap)} ms: ${result.secondEvents.join(", ")}; 0 listeners and timers`);
    }
  } finally {
    await cdp.detach();
  }
}
