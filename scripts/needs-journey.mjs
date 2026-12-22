import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEMO_STATES = "Projects/Website Relaunch=asks;Areas/Health=asks;Areas/Finances=replied";
const CHOICE = "Move QA to Tue 9 Mar";

async function withFixture(root, run) {
  const dir = mkdtempSync(join(tmpdir(), "peers-needs-"));
  const vault = join(dir, "vault");
  let app, server;
  try {
    cpSync(join(root, "examples/vault"), vault, { recursive: true });
    const load = (path) => import(pathToFileURL(join(root, path)).href);
    const [{ VaultApp }, { DemoEngine }, { VaultServer }] = await Promise.all([
      load("src/vault/app.ts"), load("src/vault/engine.ts"), load("src/vault/server.ts"),
    ]);
    const engine = new DemoEngine({ vaultRoot: vault, delayMs: 0 });
    app = await VaultApp.open({ root: vault, stateDir: join(dir, "state"), engine, watcher: false });
    assert.deepEqual(await app.applyDemoStates(DEMO_STATES), []);
    const botId = app.registry.byPath("Projects/Q1 Tax Filing").def.id;
    const { thread_id: threadId } = await app.send({ botId, text: "Summarize the tax filing." });
    await engine.idle();
    engine.failNext = "The demo run failed.";
    await app.send({ botId, threadId, text: "Try filing again." });
    await engine.idle();
    const fixture = app.today().needs_you;
    assert.equal(fixture.asks.length, 2);
    assert.equal(fixture.replies.length, 1);
    assert.equal(fixture.failures.length, 1);
    const first = Number(process.env.PEERS_NEEDS_TEST_PORT ?? 13100);
    const end = first + (process.env.PEERS_NEEDS_TEST_PORT ? 1 : 100);
    for (let port = first; port < end; port++) {
      server = new VaultServer(app, { port });
      try {
        await server.listen();
        break;
      } catch (err) {
        await server.close();
        server = undefined;
        if (err.code !== "EADDRINUSE") throw err;
      }
    }
    assert.ok(server, "Needs demo port available");
    await run({ app, engine, origin: server.localOrigin, pair: () => server.createPairingCode(), fixture });
  } finally {
    await server?.close();
    await app?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function journey(root, driver, stage, name, viewport, cover = false, shots) {
  const touch = viewport.width < 820;
  const prefix = `Needs you ${name}`;
  await withFixture(root, async ({ app, engine, origin, pair, fixture }) => {
    const ctx = await driver.newContext({
      viewport, colorScheme: "dark", reducedMotion: "reduce", isMobile: touch, hasTouch: touch, serviceWorkers: "block",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(5000);
    const screen = page.locator(".needs-screen");
    const first = screen.locator(".needs-choice").first();
    const next = screen.locator(".needs-next");
    const previous = screen.locator(".needs-prev");
    const advance = (control) => touch ? control.tap() : control.click();
    const stable = () => page.locator(".needs-screen:not(.choices-resting) .needs-choice").first().waitFor();
    const frame = () => screen.evaluate((el) => {
      return [".needs-head", ".needs-nav", ".needs-foot"].map((selector) => {
        const { x, y, width, height } = el.querySelector(selector).getBoundingClientRect();
        return { x, y, width, height };
      });
    });
    // The upper row can shrink when several rows of choices become one receipt.
    // Its lower navigation and the outer foot edge must still hold position.
    const anchors = ([head, nav, foot]) => [head, nav, { x: foot.x, width: foot.width, bottom: foot.y + foot.height }];
    const writes = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/(messages|read)$/.test(request.url())) writes.push(request.postDataJSON());
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    let releaseFirst, releaseSecond;
    try {
      const [firstAsk, secondAsk] = fixture.asks;
      const reply = fixture.replies[0];
      const pairQuery = cover ? "&duo=closed-portrait&duoRail=right" : "";
      const firstContext = new Promise((resolve) => { releaseFirst = resolve; });
      const secondContext = new Promise((resolve) => { releaseSecond = resolve; });
      let failSecond = true;
      await page.route(`**/api/threads/${firstAsk.thread_id}`, async (route) => {
        await firstContext;
        await route.continue();
      }, { times: 1 });
      await page.route(`**/api/threads/${secondAsk.thread_id}`, async (route) => {
        await secondContext;
        if (!failSecond) return route.continue();
        await route.fulfill({ status: 500, json: { error: "Test context failure" } });
      });
      let before;
      await stage(`${prefix}: open 1 of 4 and read its message without posting`, async () => {
        await page.goto(`${origin}/?pair=${pair()}${pairQuery}`);
        await page.evaluate(() => localStorage.setItem("peers.theme", "dark"));
        await advance(page.getByRole("button", { name: "Go through them" }));
        await screen.locator(".needs-context .skeleton").waitFor();
        before = await frame();
        await screen.locator(".needs-choice").first().waitFor();
        assert.deepEqual(await frame(), before, "the head and foot hold while the conversation is blocked");
        releaseFirst();
        await screen.getByText("The content is ready, so mobile QA could start sooner.").waitFor();
        assert.equal(await screen.locator(".needs-place").textContent(), "1 of 4");
        assert.equal(await screen.locator(".needs-request").textContent(), firstAsk.question);
        assert.equal(await screen.locator(".needs-context").getByText("peers-ask").count(), 0);
        assert.deepEqual(await frame(), before, "context arrival keeps the head and foot in place");
        assert.deepEqual(writes, []);
        await stable();
        if (shots && !cover) await page.screenshot({ path: join(shots, touch ? "needs-phone-question.png" : "needs-desktop-question.png") });
      });
      await stage(`${prefix}: an answer never goes to another request`, async () => {
        if (!touch) {
          // A live removal and arrival must wait for the genuine pointer press.
          const geometry = await first.boundingBox();
          await page.mouse.move(geometry.x + geometry.width / 2, geometry.y + geometry.height / 2);
          await page.mouse.down();
          await page.evaluate(async () => {
            const { store } = await import("/web/state.ts");
            const today = store.get().today;
            window.needsOriginalToday = today;
            const asks = [...today.needs_you.asks.slice(1), {
              ...today.needs_you.asks[0], thread_id: "new-need", message_id: "new-need",
            }];
            store.set({ today: { ...today, needs_you: { ...today.needs_you, asks } } });
          });
          assert.equal(await first.count(), 1, "hold keeps the pressed choice in the DOM");
          // Restore the same live snapshot while the press is still down.
          await page.evaluate(async () => {
            const { store } = await import("/web/state.ts");
            store.set({ today: window.needsOriginalToday });
          });
          await page.mouse.move(before[1].x + 5, before[1].y + 5);
          await page.mouse.up();
          assert.deepEqual(writes, []);
          // Deliver a click at a choice after a press that started on a different
          // control. Both the press and release go through Home's capture guard.
          await page.evaluate(() => {
            const button = document.querySelector(".needs-choice");
            const nav = document.querySelector(".needs-next");
            const init = { bubbles: true, pointerType: "mouse", button: 0, isPrimary: true };
            nav.dispatchEvent(new PointerEvent("pointerdown", init));
            nav.dispatchEvent(new PointerEvent("pointerup", init));
            button.click();
          });
          assert.deepEqual(writes, [], "a choice must reject a press begun on Next");
        }
        // Rapid presses all point at the first item. No later item may be auto-selected.
        const box = await first.boundingBox();
        let release;
        const pending = new Promise((resolve) => { release = resolve; });
        await page.route("**/api/bots/*/messages", async (route) => {
          await pending;
          await route.continue();
        }, { times: 1 });
        try {
          for (let i = 0; i < 4; i++) {
            const x = box.x + box.width / 2, y = box.y + box.height / 2;
            if (touch) await page.touchscreen.tap(x, y);
            else if (i === 0) await page.keyboard.press("1");
            else await page.mouse.click(x, y);
          }
        } finally {
          release();
        }
        await screen.getByText(`Sent: ${CHOICE}`, { exact: true }).waitFor();
        assert.equal(await page.locator(".toast", { hasText: "Sent to" }).count(), 0, "the foot is the only confirmation");
        assert.equal(await screen.locator(".needs-place").textContent().then((s) => s.split(" of ")[0]), "1");
        assert.equal(writes.length, 1);
        assert.equal(writes[0].ask_message_id, firstAsk.message_id);
        assert.equal(writes[0].thread_id, firstAsk.thread_id);
        assert.deepEqual(anchors(await frame()), anchors(before), "sending keeps the head and foot anchored");
        assert.ok(await next.evaluate((el) => el === document.activeElement), "focus moves to Next after an answer");
        if (touch) assert.equal(await next.evaluate((el) => getComputedStyle(el).outlineStyle), "none");
        if (shots && touch && !cover) await page.screenshot({ path: join(shots, "needs-phone-answered.png") });
      });
      await stage(`${prefix}: moved choices rest for 500 ms and repeated keys do not send`, async () => {
        // Freeze Date.now alone while moving to make the 500 ms boundary deterministic.
        await page.evaluate(() => { window.needsRealNow = Date.now; Date.now = () => 1_000_000; });
        if (touch) await advance(next);
        else await page.keyboard.press("j");
        assert.equal(await screen.locator(".needs-place").textContent().then((s) => s.split(" of ")[0]), "2");
        assert.equal(await first.evaluate((el) => getComputedStyle(el).opacity), "0.75");
        const choice = await first.boundingBox();
        await page.evaluate(() => { Date.now = () => 1_000_499; });
        if (touch) await page.touchscreen.tap(choice.x + choice.width / 2, choice.y + choice.height / 2);
        else {
          await page.mouse.click(choice.x + choice.width / 2, choice.y + choice.height / 2);
          await page.keyboard.press("1");
          await first.dispatchEvent("keydown", { key: "1", repeat: true, bubbles: true });
        }
        assert.equal(writes.length, 1, "a press started at 499ms must not send");
        await page.evaluate(() => { Date.now = window.needsRealNow; });
        await screen.locator(".needs-context .skeleton").waitFor();
        assert.deepEqual(await frame(), before, "the second item holds the head and foot while loading");
        releaseSecond();
        await screen.getByText("Could not load the conversation.").waitFor();
        assert.deepEqual(await frame(), before, "a context failure keeps the head and foot in place");
        failSecond = false;
        await advance(screen.getByRole("button", { name: "Try again" }));
        await screen.locator(".needs-context .bot-text").waitFor();
        assert.deepEqual(await frame(), before, "retry keeps the head and foot in place");
        await stable();
        await first.dispatchEvent("keydown", { key: "1", repeat: true, bubbles: true });
        assert.equal(writes.length, 1, "a repeating number key must not send");
        if (touch) await advance(screen.getByRole("button", { name: "Open conversation" }));
        else await page.keyboard.press("o");
        await page.waitForSelector('.bot-pane .bot-text >> text=The content is ready');
        await page.goBack();
        await first.waitFor();
        assert.equal(await screen.locator(".needs-place").textContent().then((s) => s.split(" of ")[0]), "2");

        await app.send({ botId: secondAsk.bot_id, threadId: secondAsk.thread_id, text: secondAsk.answers[1], askMessageId: secondAsk.message_id });
        await engine.idle();
        await screen.getByText("Already answered", { exact: true }).waitFor();
        assert.equal(await screen.locator(".needs-place").textContent().then((s) => s.split(" of ")[0]), "2");
      });
      await stage(`${prefix}: mark the reply, go back to a settled item, and finish`, async () => {
        const beforeMark = writes.length;
        await page.evaluate(() => { Date.now = () => 2_000_000; });
        if (touch) await advance(next);
        else await page.keyboard.press("ArrowRight");
        const mark = screen.getByRole("button", { name: "Mark as read" });
        await mark.waitFor();
        assert.equal(app.requireThread(reply.thread_id).unread, true, "previewing a reply must leave it unread");
        await advance(mark);
        assert.equal(writes.length, beforeMark, "Mark as read must rest after Next");
        await page.evaluate(() => { Date.now = window.needsRealNow; });
        await page.locator(".needs-screen:not(.choices-resting) .needs-read").waitFor();
        await advance(mark);
        await screen.getByText("Marked as read", { exact: true }).waitFor();
        assert.equal(app.requireThread(reply.thread_id).unread, false);
        if (touch) await advance(previous);
        else await page.keyboard.press("k");
        await screen.getByText("Already answered", { exact: true }).waitFor();
        await advance(next);
        await screen.getByText("Marked as read", { exact: true }).waitFor();
        await advance(next);
        await screen.getByText("The demo run failed.", { exact: true }).waitFor();
        assert.ok(await screen.getByRole("button", { name: "See error" }).isVisible());
        while ((await next.textContent()) === "Next") await advance(next);
        await advance(next);
        await screen.getByText("That was all.", { exact: true }).waitFor();
        assert.match(await screen.locator(".needs-end p").textContent(), /^2 answered, [1-9]\d* left for later$/);
        if (touch) await advance(screen.getByRole("button", { name: "Done" }));
        else await page.keyboard.press("Escape");
        await page.waitForSelector(".today.home-v2");
        assert.deepEqual(errors, []);
      });
      await checkLiveQueue({ page, screen, origin, app, engine, fixture, stage, prefix, advance, writes });
    } finally {
      releaseFirst?.();
      releaseSecond?.();
      // Marking the final reply read can still be refreshing /api/today.
      // Finish reading any intercepted response before disposing its context.
      try {
        await page.unrouteAll({ behavior: "wait" });
      } finally {
        await ctx.close();
      }
    }
  });
}

async function checkLiveQueue({ page, screen, origin, app, engine, fixture, stage, prefix, advance, writes }) {
  const empty = {};
  let shown;
  await page.route("**/api/today", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    data.needs_you = shown;
    await route.fulfill({ response, json: data });
  });
  const refresh = async (items) => {
    shown = items;
    await page.evaluate(async () => (await import("/web/state.ts")).loadToday());
    await page.evaluate(() => new Promise(requestAnimationFrame));
  };
  const open = async (items) => {
    shown = items;
    await page.goto(`${origin}/#/today`);
    await page.waitForSelector(".today.home-v2:not(.today-skeleton)");
    await refresh(items);
    await page.evaluate(() => { location.hash = "#/needs"; });
    await screen.waitFor();
  };
  const place = screen.locator(".needs-place");
  const next = screen.locator(".needs-next");
  const previous = screen.locator(".needs-prev");
  const [first, second] = fixture.asks;
  const reply = fixture.replies[0];

  await stage(`${prefix}: the empty and finished screens stay put on arrival`, async () => {
    await open(empty);
    await screen.getByText("Nothing needs you.", { exact: true }).waitFor();
    await refresh({ asks: [first] });
    assert.equal(await screen.locator(".needs-end h2").textContent(), "Nothing needs you.");
    assert.equal(await place.textContent(), "");
    await open({ failures: fixture.failures });
    await screen.getByRole("button", { name: "See error" }).waitFor();
    const finishBox = await next.boundingBox();
    await refresh({ asks: [first], failures: fixture.failures });
    assert.equal(await place.textContent(), "1 of 2");
    assert.equal(await next.textContent(), "Finish", "an arrival changes only the second number");
    assert.deepEqual(await next.boundingBox(), finishBox);
    await advance(next);
    await screen.getByText("That was all.", { exact: true }).waitFor();
    const body = await screen.locator(".needs-end").innerText();
    await refresh({ asks: [first, second], failures: fixture.failures });
    assert.equal(await screen.locator(".needs-end").innerText(), body, "an arrival leaves the finished screen still");
    assert.equal(await place.textContent(), "");
    await advance(previous);
    await screen.getByRole("button", { name: "See error" }).waitFor();
    assert.equal(await place.textContent(), "1 of 2", "Previous returns to the last item shown");
    await advance(next);
    await advance(next);
    await screen.getByText("That was all.", { exact: true }).waitFor();
    await page.keyboard.press("k");
    assert.equal(await place.textContent(), "2 of 2", "K returns from the finished screen");
  });

  await stage(`${prefix}: removing an earlier item keeps the first number until a step`, async () => {
    await open(fixture);
    await screen.locator(".needs-choice").first().waitFor();
    await advance(next);
    await advance(next);
    await screen.getByRole("button", { name: "Mark as read" }).waitFor();
    assert.equal(await place.textContent(), "3 of 4");
    await refresh({ ...fixture, asks: [second] });
    assert.equal(await place.textContent(), "3 of 4", "an external settlement holds its slot until a step");
    await refresh({ ...fixture, asks: [second, { ...first, message_id: "new-ask" }] });
    await page.waitForFunction(() => document.querySelector(".needs-place")?.textContent === "3 of 5", null, { timeout: 2000 });
    await advance(previous);
    assert.equal(await place.textContent(), "2 of 5");
    await advance(previous);
    assert.equal(await place.textContent(), "1 of 4", "Previous skips the settled item when it reaches its slot");
  });

  await stage(`${prefix}: every upper row action rejects a fast press and a press begun elsewhere`, async () => {
    const item = { bot_id: first.bot_id, bot: first.bot, path: "Welcome.md" };
    const types = {
      ...fixture,
      waiting: [{ ...item, thread_id: first.thread_id, title: "Waiting" }],
      notes: [{ path: item.path, status: "unresolved" }, { path: item.path, status: "failed" }],
      outside_scope: [item],
      review: [item],
      lost: [item],
      spaces: [{ ...item, entry: item.path, problems: 1 }],
      invalid: [{ reason: "Test data" }],
    };
    const labels = ["Move QA", "Move QA", "Mark as read", "See why", "See error", "Comment again", "Open page", "Review", "Review", "Remove", "Open"];
    const startWrites = writes.length;
    const dateNow = await page.evaluate(() => {
      window.needsRealNow = Date.now;
      window.needsTime = Date.now();
      Date.now = () => window.needsTime;
      return window.needsTime;
    });
    try {
      await open(types);
      const upper = screen.locator(".needs-actions button").first();
      for (const [index, label] of labels.entries()) {
        await upper.waitFor();
        assert.ok((await upper.textContent()).includes(label), `upper row ${index + 1}: ${label}`);
        // Freeze the first press at 499 ms after the item appeared.
        await page.evaluate((at) => { window.needsTime = at; }, dateNow + index * 1_000 + 499);
        await advance(upper);
        assert.equal(new URL(page.url()).hash, "#/needs", `${label} must rest after a step`);
        assert.equal(writes.length, startWrites, `${label} must rest after a step`);
        // When settled, a click still belongs to the control where its press began.
        await page.evaluate((at) => {
          window.needsTime = at;
          const nav = document.querySelector(".needs-next");
          const button = document.querySelector(".needs-actions button");
          const init = { bubbles: true, pointerType: "mouse", button: 0, isPrimary: true };
          nav.dispatchEvent(new PointerEvent("pointerdown", init));
          nav.dispatchEvent(new PointerEvent("pointerup", init));
          button.click();
        }, dateNow + index * 1_000 + 600);
        assert.equal(new URL(page.url()).hash, "#/needs", `${label} must reject a press begun on Next`);
        assert.equal(writes.length, startWrites, `${label} must reject a press begun on Next`);
        await page.evaluate((at) => { window.needsTime = at; }, dateNow + (index + 1) * 1_000);
        await advance(next);
      }
      assert.equal(await screen.locator(".needs-actions button").count(), 0, "an invalid entry has no action on Home");
    } finally {
      await page.evaluate(() => { Date.now = window.needsRealNow; });
    }
  });

  await stage(`${prefix}: a newer reply stays unread until its conversation is opened`, async () => {
    const makeReply = async (text) => {
      await app.conversations.post(reply.thread_id, text, { markRead: false });
      await engine.idle();
      const item = app.today().needs_you.replies.find((r) => r.thread_id === reply.thread_id);
      assert.ok(item, "fixture made an unread reply");
      return item;
    };
    const old = await makeReply("Tell me about the first plan.");
    await open({ replies: [old], failures: fixture.failures });
    await screen.getByRole("button", { name: "Mark as read" }).waitFor();
    const newer = await makeReply("Tell me about the newer plan.");
    await refresh({ replies: [newer], failures: fixture.failures });
    await screen.getByText("There is a newer reply", { exact: true }).waitFor();
    assert.equal(await place.textContent(), "1 of 3");
    assert.equal(app.requireThread(reply.thread_id).unread, true);
    await advance(next);
    await screen.getByRole("button", { name: "See error" }).waitFor();
    await advance(next);
    await screen.getByRole("button", { name: "Mark as read" }).waitFor();
    const read = page.waitForResponse((response) => response.url().endsWith(`/threads/${reply.thread_id}/read`) && response.ok());
    await advance(screen.getByRole("button", { name: "Open conversation" }));
    await read;
    assert.equal(app.requireThread(reply.thread_id).unread, false);
    shown = { failures: fixture.failures };
    await page.goBack();
    await screen.getByText("Marked as read", { exact: true }).waitFor();
    await advance(next);
    await screen.getByText("That was all.", { exact: true }).waitFor();
    assert.equal(await screen.locator(".needs-end p").textContent(), "1 answered, 1 left for later");
  });
}

export async function runNeedsJourney({ root, chromium, webkit, stage, shots }) {
  if (shots) mkdirSync(shots, { recursive: true });
  for (const [driver, label, capture] of [[chromium, "Chromium", true], [webkit, "WebKit", false]]) {
    if (!driver) continue;
    await journey(root, driver, stage, `${label} desktop`, { width: 1440, height: 900 }, false, capture ? shots : undefined);
    await journey(root, driver, stage, `${label} phone`, { width: 393, height: 852 }, false, capture ? undefined : shots);
    await journey(root, driver, stage, `${label} Duo cover`, { width: 466, height: 678 }, true);
  }
}

const DUO_POSITIONS = [
  [466, 678, "closed-portrait", "right", 34],
  [466, 678, "closed-portrait", "left", 34],
  [382, 618, "closed-portrait", "none", 34],
  [678, 466, "closed-landscape", "right", 21],
  [678, 466, "closed-landscape", "left", 21],
  [594, 406, "closed-landscape", "none", 21],
  [538, 406, "closed-landscape", "none", 21],
  [669, 867, "open-vertical"],
  [951, 620, "open-horizontal"],
  [951, 620, "folded-book"],
  [669, 867, "folded-l"],
];

async function assertTargets(page, selectors, label) {
  for (const selector of selectors) {
    const buttons = page.locator(`.needs-screen ${selector}`);
    assert.ok(await buttons.count(), `${label}: missing ${selector}`);
    for (const button of await buttons.all()) {
      await button.scrollIntoViewIfNeeded();
      const hit = await button.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        return r.width >= 43.95 && r.height >= 43.95
          && [-21.5, 0, 21.5].every((dx) => [-21.5, 0, 21.5].every((dy) => el.contains(document.elementFromPoint(x + dx, y + dy))));
      });
      assert.ok(hit, `${label}: ${selector} does not receive hits across 44 by 44`);
    }
  }
}

export async function checkNeedsPositions({ root, drivers, targets = false }) {
  const positions = targets ? [[393, 852, "none"], [1440, 900, "none"], [1000, 800, "none"], ...DUO_POSITIONS] : DUO_POSITIONS;
  await withFixture(root, async ({ origin, pair }) => {
    for (const [engine, driver] of drivers) {
      for (const [width, height, mode, rail = "none", inset = 0] of positions) {
        const label = `${engine} ${mode}/${rail} ${width}x${height}`;
        const touch = mode !== "none" || width < 820;
        const ctx = await driver.newContext({
          viewport: { width, height }, isMobile: touch, hasTouch: touch, reducedMotion: "reduce", serviceWorkers: "block",
        });
        try {
          const page = await ctx.newPage();
          page.setDefaultTimeout(5000);
          await page.goto(`${origin}/?pair=${pair()}`);
          await page.waitForSelector(".today.home-v2");
          await page.goto(`${origin}/?duo=${mode}&duoRail=${rail}#/settings`);
          const shell = page.locator(`#app[data-duo-mode="${mode}"][data-duo-rail="${rail}"]`);
          await shell.locator(".settings").waitFor();
          const canvas = await shell.locator(".page-pane").boundingBox();
          await page.evaluate(() => { location.hash = "#/needs"; });
          const screen = shell.locator(".needs-screen");
          await screen.locator(".needs-choice").first().waitFor();
          assert.deepEqual(await shell.locator(".page-pane").boundingBox(), canvas, `${label}: Settings and Needs should use the same canvas`);
          if (inset) {
            // Playwright does not expose CSS safe-area env overrides.
            await screen.evaluate((el, bottom) => el.style.setProperty("--needs-safe-bottom", `${bottom}px`), inset);
          }
          const geometry = await screen.evaluate((el) => ({
            canvasBottom: el.getBoundingClientRect().bottom,
            footBottom: el.querySelector(".needs-nav").getBoundingClientRect().bottom,
            headWidth: el.querySelector(".needs-head").getBoundingClientRect().width,
            right: el.getBoundingClientRect().right,
            hinge: (() => {
              const r = document.querySelector(".duo-hinge").getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            })(),
            extraHeader: Boolean(el.parentElement.parentElement.querySelector(".page-head:not(.hidden)")),
          }));
          assert.ok(!geometry.extraHeader && geometry.headWidth <= 720, `${label}: one head within 720px`);
          assert.ok(geometry.footBottom <= geometry.canvasBottom - inset + 0.5, `${label}: foot clears the safe area`);
          if (mode === "folded-book") assert.ok(geometry.right <= geometry.hinge.x + 0.5, `${label}: screen crosses the fold`);
          if (mode === "folded-l") assert.ok(geometry.canvasBottom <= geometry.hinge.y + 0.5, `${label}: screen crosses the fold`);
          if (rail === "right") assert.ok(geometry.right <= width - 84 + 0.5, `${label}: screen crosses the cover column`);
          if (rail === "left") assert.ok(canvas.x >= 84 - 0.5, `${label}: screen crosses the cover column`);
          if (targets) {
            await assertTargets(page, [".needs-done", ".needs-choice", ".needs-open", ".needs-prev", ".needs-next"], label);
            for (let i = 0; i < 2; i++) await screen.locator(".needs-next").click();
            await assertTargets(page, [".needs-read", ".needs-prev", ".needs-next"], label);
          }
          console.log(`  ✔ Needs you ${label}: ${targets ? "44 by 44 hit targets" : "canvas, fold and safe area"}`);
        } finally {
          await ctx.close();
        }
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const pw = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "noop.js"))("playwright-core");
  const stage = async (name, fn) => { await fn(); console.log(`  ✔ ${name}`); };
  for (const engine of ["chromium", "webkit"]) {
    if (process.argv[2] && !["positions", "targets", engine].includes(process.argv[2])) continue;
    const driver = await pw[engine].launch();
    try {
      if (process.argv[2] === "positions" || process.argv[2] === "targets") {
        await checkNeedsPositions({ root, drivers: [[engine, driver]], targets: process.argv[2] === "targets" });
      } else {
        await runNeedsJourney({ root, [engine]: driver, stage, shots: join(root, "owner-shots") });
      }
    } finally {
      await driver.close();
    }
  }
}
