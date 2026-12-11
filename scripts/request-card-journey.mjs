import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDuoSidebars } from "./duo-sidebar.mjs";
import { checkRequestCardFocusHandoff, checkRequestCardFolds } from "./request-card-fold-check.mjs";
import { assertWholePress, testDismissalContinuity } from "./request-card-press-check.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const WEBSITE = "Website Relaunch";
const DEMO = "Projects/Website Relaunch=asks";
const NOTE = "#/p/Areas/Health/Weekly%20review.md";
const NOTE_LINK = "Open the budget note";
const QUESTION = "Move mobile QA two days earlier?";
const CARD = ".request-card";
const choices = (page) => page.locator(`${CARD} [data-ask-choice]`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pointer = (page, touch) => touch ? page.touchscreen : page.mouse;

export async function assertRequestCardBox(page, label) {
  const box = await page.locator(CARD).evaluate((card) => {
    const r = card.getBoundingClientRect();
    const buttons = [...card.querySelectorAll("button")].map((button) => {
      const b = button.getBoundingClientRect();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      return {
        text: button.textContent,
        w: b.width,
        h: b.height,
        hits: [[0, 0], [21, 0], [-21, 0], [0, 21], [0, -21]].every(([dx, dy]) =>
          button.contains(document.elementFromPoint(x + dx, y + dy))),
      };
    });
    return { x: r.x, y: r.y, w: r.width, h: r.height, buttons };
  });
  assert.equal(box.w, 320, `${label} card is 320 pt wide`);
  assert.equal(box.buttons.length, 4, `${label} card has both choices and both destinations`);
  for (const b of box.buttons) assert.ok(b.w >= 44 && b.h >= 44 && b.hits, `${label} tap target ${JSON.stringify(b)}`);
  return box;
}

async function boot(driver, pairUrl, config) {
  const { width, height, mode, form, touch, fold, safe } = config;
  const ctx = await driver.newContext({
    viewport: { width, height }, hasTouch: touch, isMobile: touch, reducedMotion: "reduce",
    colorScheme: "dark", serviceWorkers: "block",
  });
  try {
    await ctx.addInitScript(({ form, width, height, fold, safe }) => {
      localStorage.setItem("peers.treeMode", form === "pinned" ? "pinned" : "floating");
      if (fold) {
        Object.defineProperty(window, "viewport", { value: { segments: [
          { left: 0, top: 0, width: fold, height },
          { left: width - fold, top: 0, width: fold, height },
        ] } });
        Object.defineProperty(navigator, "devicePosture", { value: { type: "folded" } });
      }
      if (safe) {
        const computed = window.getComputedStyle;
        window.getComputedStyle = (el, ...rest) => {
          const cs = computed.call(window, el, ...rest);
          if (!el.style?.cssText.includes("safe-area-inset")) return cs;
          return new Proxy(cs, { get(target, key) {
            const value = key in safe ? `${safe[key]}px` : target[key];
            return typeof value === "function" ? value.bind(target) : value;
          } });
        };
      }
    }, { form, width, height, fold, safe });
    const page = await ctx.newPage();
    await page.goto(`${pairUrl}&duo=${mode}${NOTE}`);
    await page.waitForSelector("#app .page-body .md-block");
    await page.waitForSelector(`#app[data-duo-mode="${mode}"]`);
    const rail = page.locator(".app-rail");
    if (form === "peek") {
      await rail.locator(".ar-toggle")[touch ? "tap" : "click"]();
      await page.waitForSelector("#app.panel-peek");
    }
    const anchor = await page.evaluate(async (name) => {
      const data = await fetch("/api/today").then((r) => r.json());
      return data.needs_you.asks.find((ask) => ask.bot === name);
    }, WEBSITE);
    assert.ok(anchor?.message_id, "demo fixture has a question with a message ID");
    const kind = form === "narrow" ? "face" : "row";
    const trigger = rail.locator(`[data-request-anchor="${kind}:${anchor.bot_id}"]`);
    await trigger.waitFor();
    return { ctx, page, trigger, anchor };
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

const activate = (config) => config.touch ? "tap" : "click";
const postPattern = /\/api\/bots\/[^/]+\/messages$/;

function recordPosts(page) {
  const posts = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && postPattern.test(request.url())) posts.push(request.postDataJSON());
  });
  return posts;
}

async function syncToday(page) {
  await page.evaluate(() => import("/web/state.ts").then(({ loadToday }) => loadToday()));
}

async function waitForRest(page) {
  await page.locator(`${CARD}:not(.choices-resting)`).waitFor();
}

async function dismissBesideCard(page, config, posts, target, label, key) {
  const state = () => page.evaluate(() => ({
    hash: location.hash,
    peek: !!document.querySelector("#app.panel-peek"),
    companion: !!document.querySelector("#app.companion-open"),
    menus: document.querySelectorAll(".menu, .palette, .modal").length,
  }));
  const before = await state();
  await target.evaluate((el) => {
    window.requestCardOutsideEvents = [];
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "keydown", "click"]) {
      el.addEventListener(type, () => window.requestCardOutsideEvents.push(type), { once: true });
    }
  });
  if (key) {
    await target.focus();
    await page.keyboard.press(key);
  } else {
    await target[activate(config)]();
  }
  await page.locator(CARD).waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.requestCardOutsideEvents), [], `${label} received no press events`);
  assert.deepEqual(await state(), before, `${label} only dismissed the card`);
  assert.equal(posts.length, 0, `${label} sent nothing`);
}

function addNoteLink(vaultDir) {
  const path = join(vaultDir, "Areas", "Health", "Weekly review.md");
  writeFileSync(path, `[${NOTE_LINK}](../Finances/Budget%202026.md)\n\n${readFileSync(path, "utf8")}`);
}

async function testCard(driver, config, pairUrl, label) {
  const { ctx, page, trigger, anchor } = await boot(driver, pairUrl, config);
  const act = activate(config);
  const card = page.getByRole("dialog", { name: `${WEBSITE} asks` });
  const posts = recordPosts(page);
  const route = (new URL(page.url())).hash;
  const quiet = page.locator(config.form === "narrow" ? '.ar-face[title="Career"]' : '.agent-main[title^="Career"]');
  const home = page.locator(".app-rail [data-nav='home']");
  const returnToNote = async () => {
    await page.goto(`${new URL(page.url()).origin}/?duo=${config.mode}${NOTE}`);
    await page.waitForSelector("#app .page-body .md-block");
    if (config.form === "peek") {
      await page.locator(".app-rail .ar-toggle")[act]();
      await page.waitForSelector("#app.panel-peek");
    }
    await trigger.locator("xpath=self::*[@aria-haspopup='dialog']").waitFor();
  };
  const navigation = async (name, key = false) => {
    const button = card.getByRole("button", { name });
    if (key) {
      await button.focus();
      await page.keyboard.press("Enter");
    } else await button[act]();
  };
  const reopen = async () => {
    await trigger[act]();
    await card.waitFor();
    assert.equal(await trigger.getAttribute("aria-expanded"), "true", `${label} trigger is expanded`);
  };
  try {
    await trigger.locator("xpath=self::*[@aria-haspopup='dialog']").waitFor();
    assert.ok((await trigger.getAttribute("aria-label")).endsWith(QUESTION), `${label} trigger name ends in the question`);
    await trigger.focus();
    await page.keyboard.press("Enter");
    await card.waitFor();
    const focusOrder = [...anchor.answers, "Open conversation", `Go to ${WEBSITE}`];
    for (const name of [...focusOrder, focusOrder[0]]) {
      await page.keyboard.press("Tab");
      assert.ok(await card.getByRole("button", { name, exact: true }).evaluate((el) => document.activeElement === el),
        `${label} Tab stays in the card and reaches ${name}`);
    }
    await page.keyboard.press("Shift+Tab");
    assert.ok(await card.getByRole("button", { name: `Go to ${WEBSITE}` }).evaluate((el) => document.activeElement === el),
      `${label} Shift+Tab wraps to Go to`);
    const box = await assertRequestCardBox(page, label);
    assert.ok(box.x >= (config.safe?.paddingLeft ?? 0) + 8 && box.y >= (config.safe?.paddingTop ?? 0) + 8
      && box.x + box.w <= Math.min(config.fold ?? config.width, config.width - (config.safe?.paddingRight ?? 0)) - 8
      && box.y + box.h <= config.height - (config.safe?.paddingBottom ?? 0) - 8,
    `${label} card stays in its safe area and segment: ${JSON.stringify(box)}`);
    if (process.env.PEERS_REQUEST_CARD_SHOTS && config.shot) {
      mkdirSync(process.env.PEERS_REQUEST_CARD_SHOTS, { recursive: true });
      await waitForRest(page);
      await page.screenshot({ path: join(process.env.PEERS_REQUEST_CARD_SHOTS, config.shot) });
    }
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "detached" });
    assert.equal(await trigger.getAttribute("aria-expanded"), "false", `${label} trigger is collapsed`);
    assert.ok(await trigger.evaluate((el) => document.activeElement === el), `${label} Escape restores focus`);
    if (config.form === "peek") assert.ok(await page.locator("#app.panel-peek").count(), `${label} Escape keeps the peek`);

    for (const [name, target, key] of [
      ["another agent", quiet],
      ["Home", home],
      ["Home Enter", home, "Enter"],
      ...(config.form === "peek" ? [] : [["note link", page.getByRole("link", { name: NOTE_LINK })]]),
    ]) {
      await reopen();
      await dismissBesideCard(page, config, posts, target, `${label} ${name}`, key);
    }
    if (config.form === "peek") {
      await reopen();
      const rect = await card.boundingBox();
      await page.mouse.click(rect.x + rect.width + 40, rect.y + 40);
      await card.waitFor({ state: "detached" });
      assert.equal(await page.locator("#app.panel-peek").count(), 1, `${label} pressing the scrim keeps the peek`);
      assert.equal((new URL(page.url())).hash, route, `${label} pressing the scrim keeps the route`);
      assert.equal(posts.length, 0, `${label} pressing the scrim sends nothing`);
    }

    if (config.mode === "none" && config.form === "narrow") {
      await reopen();
      await page.setViewportSize({ width: 900, height: 360 });
      await page.locator(".app-rail .ar-more").waitFor();
      await trigger.waitFor({ state: "hidden" });
      assert.equal(await card.count(), 0, `${label} card closes when its face goes into +N`);
      assert.ok(await page.locator(".app-rail .ar-toggle").evaluate((el) => document.activeElement === el),
        `${label} focus goes to Team when the face is gone`);
      await page.setViewportSize({ width: config.width, height: config.height });
      await trigger.waitFor();
    }

    // Visit a quiet agent while the original question is still waiting.
    assert.equal(await trigger.getAttribute("aria-haspopup"), "dialog", `${label} the original question is still waiting`);
    await quiet[act]();
    await page.waitForFunction(() => decodeURIComponent(location.hash).startsWith("#/bot/bot-career-")
      || !!document.querySelector(".request-card"));
    assert.equal(await page.locator(CARD).count(), 0, `${label} a quiet agent opened a card while another agent asked`);
    assert.ok(decodeURIComponent(new URL(page.url()).hash).startsWith("#/bot/bot-career-"),
      `${label} a quiet agent opens its page while another agent asks`);
    await returnToNote();

    // Clicking the same face closes the card. A double or triple click never answers.
    if (config.form === "narrow") {
      for (const count of [2, 3]) {
        if (config.touch) {
          const b = await trigger.boundingBox();
          for (let i = 0; i < count; i++) await page.touchscreen.tap(b.x + 22, b.y + b.height / 2);
        } else await trigger.click({ clickCount: count });
        if (count === 2) await card.waitFor({ state: "detached" });
        else {
          await card.waitFor();
          await page.keyboard.press("Escape");
        }
        assert.equal(posts.length, 0, `${label} ${count} face clicks sent no answer`);
      }
    }

    await reopen();
    await navigation("Open conversation");
    await page.waitForSelector(".conv-current .conv-title >> text=Mobile QA date");
    await page.waitForSelector(".quick-replies >> text=Keep Thu 11 Mar");
    assert.equal((new URL(page.url())).hash, route, `${label} opens the original conversation over the note`);
    assert.equal(posts.length, 0, `${label} opening the conversation sends nothing`);
    await page.reload();
    if (config.form === "peek") {
      await page.locator(".app-rail .ar-toggle")[act]();
      await page.waitForSelector("#app.panel-peek");
    }
    await trigger.locator("xpath=self::*[@aria-haspopup='dialog']").waitFor();
    await reopen();
    await navigation(`Go to ${WEBSITE}`, config.form === "pinned");
    await page.waitForURL((url) => decodeURIComponent(url.hash).includes("Projects/Website Relaunch/"));
    await card.waitFor({ state: "detached" });
    assert.equal(posts.length, 0, `${label} Go to sends nothing`);

    await returnToNote();
    await reopen();
    if (config.form === "narrow") {
      const b = await choices(page).first().boundingBox();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      const touching = pointer(page, config.touch);
      await touching[config.touch ? "tap" : "click"](x, y);
      // Wait through the 500 ms dispatch window even if a bad send has closed the card.
      await page.waitForFunction(() => !document.querySelector(".request-card.choices-resting"));
      assert.equal(posts.length, 0, `${label} a press during the opening rest sent nothing`);
      await card.waitFor();
    }
    await waitForRest(page);
    await choices(page).first()[act]();
    await card.waitFor({ state: "detached" });
    await page.locator(".toast", { hasText: `Sent to ${WEBSITE}` }).waitFor();
    if (config.form === "peek") assert.ok(await page.locator("#app.panel-peek").count(), `${label} answer keeps the peek`);
    assert.equal((new URL(page.url())).hash, route, `${label} answering stays on the note`);
    assert.deepEqual(posts.map((p) => [p.ask_message_id, p.thread_id, p.text]),
      [[anchor.message_id, anchor.thread_id, anchor.answers[0]]], `${label} sent the original choice once`);
    await waitForAsync(page, async ({ thread, answer }) => {
      const r = await fetch(`/api/threads/${encodeURIComponent(thread)}`);
      return r.ok && (await r.json()).messages.some((m) => m.role === "owner" && m.text === answer);
    }, { thread: anchor.thread_id, answer: anchor.answers[0] }, "the original answer in its conversation");
    console.log(`    ${label} ${box.x},${box.y} ${box.w}×${box.h} pt, answer recorded`);
  } finally {
    await ctx.close();
  }
}

async function testRaces(driver, config, pairUrl, label) {
  const { ctx, page, trigger, anchor } = await boot(driver, pairUrl, config);
  const card = page.locator(CARD);
  const posts = recordPosts(page);
  const next = { ...anchor, question: "Second question for the same agent?", message_id: "question-2",
    answers: ["A different answer", "A different decline"] };
  let model = [anchor];
  let refuse = false;
  let delay = null;
  const sync = () => syncToday(page);
  const open = async () => {
    await trigger[activate(config)]();
    await choices(page).first().waitFor();
    await waitForRest(page);
  };
  try {
    await ctx.route("**/api/today", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.needs_you.asks = model;
      await route.fulfill({ response, json: data });
    });
    await ctx.route(postPattern, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await delay;
      if (refuse) return route.fulfill({ status: 503, json: { error: "Scripted send failure" } });
      return route.continue();
    });
    await open();
    const tapChoice = () => choices(page).first()[activate(config)]();
    refuse = true;
    let release;
    delay = new Promise((resolve) => { release = resolve; });
    await tapChoice();
    await card.locator("[aria-busy='true']").first().waitFor();
    await page.evaluate(() => import("/web/state.ts").then(({ store }) => {
      store.set({ bots: store.get().bots.map((b) => ({ ...b })), layoutTick: store.get().layoutTick + 1 });
    }));
    assert.equal(await choices(page).last().isDisabled(), true, `${label} list redraw keeps a send busy`);
    release();
    await page.locator(".toast", { hasText: "Scripted send failure" }).waitFor();
    await choices(page).first().locator("xpath=self::*[not(@disabled)]").waitFor();
    assert.equal(await choices(page).first().textContent(), anchor.answers[0], `${label} failure restores the first choice`);
    delay = null;
    refuse = false;

    model = [next, anchor];
    await sync();
    assert.equal(await card.locator(".request-card-question").textContent(), QUESTION, `${label} a newer question never replaces the original`);
    assert.equal(await choices(page).first().textContent(), anchor.answers[0]);
    const mouseChoice = async () => {
      const b = await choices(page).first().boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.down();
      return b;
    };
    // The Home hold is bounded. While held, a stale choice stays drawn but cannot send.
    for (const hold of [300, 700, 1200]) {
      const b = await mouseChoice();
      model = [next];
      await sync();
      const oldChoice = await choices(page).first().boundingBox();
      assert.deepEqual(oldChoice, b, `${label} no redraw under an active press (${hold} ms)`);
      await wait(hold);
      await page.mouse.up();
      await card.getByRole("status").getByText("Already answered").waitFor();
      assert.equal(await choices(page).count(), 0, `${label} no choices after external answer (${hold} ms)`);
      assert.equal(await card.locator(".request-card-question").textContent(), QUESTION, `${label} original question survives external answer`);
      assert.equal(posts.length, 1, `${label} stale press sent nothing (${hold} ms)`);
      await page.keyboard.press("Escape");
      model = [anchor];
      await sync();
      await open();
    }
    // An external answer also wins if today is behind the server when the choice is released.
    await mouseChoice();
    const res = await page.request.post(new URL(`/api/bots/${encodeURIComponent(anchor.bot_id)}/messages`, page.url()).href, {
      headers: { "X-Peers": "1" },
      data: { thread_id: anchor.thread_id, ask_message_id: anchor.message_id, text: anchor.answers[1] },
    });
    assert.ok(res.ok(), `${label} direct answer returned ${res.status()}`);
    await page.mouse.up();
    await card.getByRole("status").getByText("Already answered").waitFor();
    await page.locator(".toast", { hasText: "Already answered" }).waitFor();
    assert.deepEqual(posts.map((p) => p.ask_message_id), [anchor.message_id, anchor.message_id], `${label} conflict could only refer to the original message`);
    assert.equal(await choices(page).count(), 0, `${label} conflict leaves no usable choices`);
    await page.locator(".app-rail [data-nav='home']").click();
    await card.waitFor({ state: "detached" });
  } finally {
    await ctx.close();
  }
}

async function eraserTarget(page, text, trigger, card) {
  const tool = (value) => page.evaluate((tool) => import("/web/state.ts").then(({ store }) => store.set({ tool })), value);
  const marks = page.locator("svg .mark[data-key]");
  if (!await marks.count()) {
    await tool("pen");
    await page.locator(".page-frame.drawing").waitFor();
    await trigger.click();
    await card.waitFor();
    const cardBox = await card.boundingBox();
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "detached" });
    const box = await text.boundingBox();
    const x = Math.max(box.x + 40, cardBox.x + cardBox.width + 24);
    const y = box.y + box.height + 30;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 150, y + 8, { steps: 6 });
    await page.mouse.up();
    await marks.first().waitFor({ state: "attached" });
  }
  await tool("eraser");
  await page.locator(".page-frame.erasing").waitFor();
  const key = await marks.first().getAttribute("data-key");
  const mark = page.locator(`svg .mark[data-key="${key}"]`);
  const point = await mark.locator("path").first().evaluate((path) => {
    const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
    return [p.x, p.y];
  });
  return { mark, point };
}

async function testTimedDismissals(page, config, trigger, quiet, hash) {
  const card = page.locator(CARD);
  const act = activate(config);
  const text = page.locator(".page-body p", { hasText: "You moved more" });
  const resizer = page.locator(".resizer[data-for='tree']");
  await page.evaluate(() => {
    window.dismissalEvents = null;
    for (const [phase, target] of [["window", window], ["document", document]]) {
      for (const type of ["pointerdown", "pointerup", "pointercancel", "gotpointercapture", "lostpointercapture",
        "pointermove", "mousedown", "mouseup", "mousemove", "click", "dblclick", "auxclick", "contextmenu",
        "selectstart", "dragstart", "touchstart", "touchmove", "touchend", "touchcancel"]) {
        target.addEventListener(type, (event) => {
          if ((type === "pointermove" || type === "mousemove") && !event.buttons) return;
          window.dismissalEvents?.[phase].push({ type, at: event.timeStamp });
        }, true);
      }
    }
  });
  const limit = config.touch ? 300 : 500;
  const sample = async (label, requested, hold = 0) => {
    const baseline = requested === undefined;
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (await page.evaluate(() => location.hash) !== hash) {
        await page.evaluate((hash) => { location.hash = hash; }, hash);
        await text.waitFor();
      }
      await page.evaluate(() => getSelection().removeAllRanges());
      let target;
      if (label === "eraser") {
        target = await eraserTarget(page, text, trigger, card);
      } else if (label === "note text") {
        target = { point: await text.evaluate((el) => {
          const word = el.firstChild.textContent.indexOf("week");
          const range = document.createRange();
          range.setStart(el.firstChild, word);
          range.setEnd(el.firstChild, word + "week".length);
          const box = range.getBoundingClientRect();
          return [box.x + box.width / 2, box.y + box.height / 2];
        }) };
      } else {
        const box = await (label === "resizer" ? resizer : quiet).boundingBox();
        target = { point: [box.x + box.width / 2, box.y + box.height / 2] };
      }
      const [x, y] = target.point;
      if (baseline) {
        await trigger.evaluate((el) => el.focus({ preventScroll: true }));
        if (!config.touch) await page.mouse.move(x, y);
      } else {
        await trigger[act]();
        await card.waitFor();
      }
      const hit = await page.evaluate(([x, y]) => {
        const el = document.elementFromPoint(x, y);
        return { card: !!el?.closest(".request-card"), mark: !!el?.closest("svg .mark[data-key]") };
      }, target.point);
      assert.equal(hit.card, false, `${label} is outside the card`);
      if (label === "eraser") assert.ok(hit.mark, "the eraser hits the saved mark");
      await page.evaluate(() => { window.dismissalEvents = { window: [], document: [] }; });
      if (!baseline) {
        await pointer(page, config.touch)[act](x, y);
        await card.waitFor({ state: "detached" });
        await wait(requested);
      }
      let dragging = false;
      if (config.touch) await page.touchscreen.tap(x, y);
      else {
        await page.mouse.down({ clickCount: 2 });
        if (label === "resizer") {
          dragging = await resizer.evaluate((el) => el.classList.contains("dragging"));
          await page.mouse.move(x + 12, y);
        }
        if (hold) await wait(hold);
        await page.mouse.up({ clickCount: 2 });
      }
      const { gap, release, dispatched, reached } = await page.evaluate((baseline) => {
        const { window: events, document: received } = window.dismissalEvents;
        window.dismissalEvents = null;
        if (baseline) return { reached: received.map((e) => e.type) };
        const closed = events.find((e) => e.type === "click").at;
        const down = events.filter((e) => e.type === "pointerdown")[1].at;
        return {
          gap: down - closed,
          release: events.filter((e) => e.type === "pointerup")[1].at - closed,
          dispatched: events.filter((e) => e.at >= down).map((e) => e.type),
          reached: received.filter((e) => e.at >= down).map((e) => e.type),
        };
      }, baseline);
      if (baseline) return reached;
      if (Math.abs(gap - limit) <= 40) continue;
      const blocked = gap <= limit;
      const measured = `${label} after ${Math.round(gap)} ms${hold ? `, released at ${Math.round(release)} ms` : ""}`;
      if (hold) {
        assert.ok(blocked && release > limit, `${measured} must start inside the window and release after it`);
      }
      if (!blocked) {
        assert.ok(reached.includes("pointerdown") && reached.includes("pointerup"),
          `${measured} did not reach the page whole`);
      }
      if (label === "eraser") {
        if (!blocked) await target.mark.waitFor({ state: "detached" });
        assert.equal(await target.mark.count(), blocked ? 1 : 0, `${measured} should ${blocked ? "keep" : "erase"} the mark`);
      } else if (label === "resizer") {
        assert.equal(dragging, !blocked, `${measured} should ${blocked ? "hold back" : "start"} the drag`);
      } else if (label === "note text") {
        const selection = await page.evaluate(() => getSelection().toString());
        assert.equal(blocked ? selection : selection.trim(), blocked ? "" : "week", `${measured} word selection`);
      } else if (!blocked) {
        await page.waitForURL((url) => decodeURIComponent(url.hash).startsWith("#/bot/bot-career-"));
      }
      if (blocked) {
        assert.equal(await page.evaluate(() => location.hash), hash, `${measured} keeps the note`);
        assert.deepEqual(reached, [], `${measured} leaked events`);
      }
      console.log(`    ${measured}: ${blocked ? "swallowed" : "acts"}`);
      return { blocked, dispatched, reached, measured };
    }
    assert.fail(`${label}: five samples landed within 40 ms of the ${limit} ms line`);
  };

  for (const label of config.touch ? ["tap"] : ["eraser", "quiet face", "note text", "resizer"]) {
    const results = [];
    for (const gap of config.touch ? [100, 200, 450, 600] : [150, 300, 400, 700]) {
      results.push(await sample(label, gap));
    }
    const ordinary = await sample(label);
    assert.ok(ordinary.includes("pointerdown") && ordinary.includes("pointerup"), `${label} baseline took the press`);
    assert.ok(results.some((result) => result.blocked) && results.some((result) => !result.blocked),
      `${label} exercised both sides of the window`);
    for (const { blocked, dispatched, reached, measured } of results) {
      if (blocked) continue;
      // The browser may omit dblclick when the closing click targeted the body.
      // If it does dispatch dblclick, the page must receive that event in order too.
      const baseline = ordinary.filter((type) => type !== "dblclick");
      if (dispatched.includes("dblclick")) baseline.push("dblclick");
      assertWholePress(dispatched, reached, baseline, measured);
    }
    if (label === "eraser") {
      await page.evaluate(() => import("/web/state.ts").then(({ store }) => store.set({ tool: "read" })));
    }
  }
  if (!config.touch) await sample("held press", 380, 300);
}

async function testDismissalSeries(driver, config, pairUrl) {
  const { ctx, page, trigger } = await boot(driver, pairUrl, config);
  const card = page.locator(CARD);
  const quiet = page.locator(config.form === "pinned" ? '.agent-main[title^="Career"]' : '.ar-face[title="Career"]');
  const noteLink = page.getByRole("link", { name: NOTE_LINK });
  const hash = new URL(page.url()).hash;
  const posts = recordPosts(page);
  try {
    await testTimedDismissals(page, config, trigger, quiet, hash);
    await page.evaluate((hash) => { location.hash = hash; }, hash);
    await page.locator(".page-body .md-block").first().waitFor();
    for (const [target, press] of config.touch ? [] : [
      [quiet, { clickCount: 3 }],
      [noteLink, { button: "right" }],
    ]) {
      await trigger.click();
      await card.waitFor();
      await target.click(press);
      await card.waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => location.hash), hash, "a dismissal series keeps the note");
      assert.equal(await page.evaluate(() => getSelection().toString()), "", "a dismissal series selects no text");
      assert.ok(await trigger.evaluate((el) => document.activeElement === el), "the press only restores the face");
    }
    assert.equal(posts.length, 0, "a dismissal series sends no answer");
    if (!config.touch) {
      await page.keyboard.press("Shift"); // A key ends the guard before the next ordinary press.
      await quiet.click();
      await page.waitForURL((url) => decodeURIComponent(url.hash).startsWith("#/bot/bot-career-"));
    }
    await page.evaluate((hash) => { location.hash = hash; }, hash);
    await page.locator(".page-body .md-block").first().waitFor();
    await testDismissalContinuity({ page, ctx, config, trigger, quiet });
  } finally {
    await ctx.close();
  }
}

async function testAnswerFocus(driver, config, pairUrl) {
  const { ctx, page, trigger, anchor } = await boot(driver, pairUrl, config);
  const card = page.locator(CARD);
  const key = await trigger.getAttribute("data-request-anchor");
  const posts = recordPosts(page);
  try {
    await trigger.focus();
    await page.keyboard.press("Enter");
    await waitForRest(page);
    await choices(page).first().focus();
    await page.evaluate((key) => {
      window.answerFocusEvents = 0;
      document.addEventListener("focusin", (e) => {
        if (e.target.dataset.requestAnchor === key) window.answerFocusEvents++;
      });
    }, key);
    await page.keyboard.press("Enter");
    await card.waitFor({ state: "detached" });
    await trigger.locator("xpath=self::*[not(@data-has-request)]").waitFor();
    assert.ok(await trigger.evaluate((face) => document.activeElement === face),
      `${config.form} keyboard answer keeps focus after the answered question is removed`);
    assert.equal(await page.evaluate(() => window.answerFocusEvents), 1, "the face gets focus once");
    assert.deepEqual(posts.map((p) => [p.ask_message_id, p.thread_id]), [[anchor.message_id, anchor.thread_id]]);

    const quiet = page.locator(config.form === "narrow" ? '.ar-face[title="Career"]' : '.agent-main[title^="Career"]');
    await quiet.focus();
    assert.ok(await quiet.evaluate((face) => document.activeElement === face));
    await page.evaluate(async (ask) => {
      const { store } = await import("/web/state.ts");
      const today = store.get().today;
      store.set({ today: { ...today, needs_you: { ...today.needs_you, asks: [ask] } } });
    }, anchor);
    await trigger.locator("xpath=self::*[@data-has-request]").waitFor();
    assert.ok(await quiet.evaluate((face) => document.activeElement === face),
      `${config.form} an unrelated request redraw keeps the focused face`);
  } finally {
    await ctx.close();
  }
}

function makeNoteScrollable(vaultDir) {
  const path = join(vaultDir, "Areas", "Health", "Weekly review.md");
  writeFileSync(path, readFileSync(path, "utf8") + "\n\nA line in the review.\n".repeat(40));
}

async function testHeaderFallback(driver, pairUrl) {
  const config = { width: 669, height: 867, mode: "open-vertical", form: "narrow", touch: true };
  const { ctx, page, trigger } = await boot(driver, pairUrl, config);
  const posts = recordPosts(page);
  const hash = new URL(page.url()).hash;
  try {
    const note = page.locator(".page-pane > .page-scroll");
    await note.evaluate((el) => { el.scrollTop = 180; });
    assert.equal(await note.evaluate((el) => el.scrollTop), 180, "the note starts partway down");
    await page.evaluate(() => {
      const tabBarBox = () => {
        const { width, height } = document.querySelector(".tabbar").getBoundingClientRect();
        return [width, height];
      };
      const layout = () => ({
        header: document.querySelector(".page-head").getBoundingClientRect().toJSON(),
        scroll: document.querySelector(".page-pane > .page-scroll").scrollTop,
        viewport: [visualViewport.height, visualViewport.offsetTop, window.scrollY],
      });
      const bars = [tabBarBox()];
      let beforeFocus;
      let afterFocus;
      const focus = HTMLElement.prototype.focus;
      HTMLElement.prototype.focus = function (...args) {
        if (beforeFocus || !this.closest(".page-head, .tabbar")) return focus.apply(this, args);
        beforeFocus = layout();
        bars.push(tabBarBox());
        focus.apply(this, args);
        afterFocus = layout();
        bars.push(tabBarBox());
      };
      let frame;
      const sample = () => {
        bars.push(tabBarBox());
        frame = requestAnimationFrame(sample);
      };
      frame = requestAnimationFrame(sample);
      window.requestCardHandoff = () => {
        cancelAnimationFrame(frame);
        HTMLElement.prototype.focus = focus;
        return { bars, beforeFocus, afterFocus, settled: layout() };
      };
    });
    await trigger.tap();
    await page.locator(CARD).waitFor();
    await page.setViewportSize({ width: 669, height: 400 });
    await page.locator(CARD).waitFor({ state: "detached" });
    await page.locator(".app-rail").waitFor({ state: "hidden" });
    const back = page.locator(".page-head").getByRole("button", { name: "Back", exact: true });
    await back.waitFor();
    const handoff = await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.requestCardHandoff())));
    }));
    assert.ok(handoff.bars.every(([width, height]) => width === 0 && height === 0),
      `the tab bar stays hidden in all ${handoff.bars.length} samples`);
    assert.ok(await back.evaluate((el) => document.activeElement === el), "focus goes to the header's Back button");
    assert.equal(handoff.beforeFocus?.scroll, 180, "the note keeps its scroll place at the handoff");
    assert.deepEqual(handoff.afterFocus, handoff.beforeFocus, "focus leaves the header, scroll and viewport in place");
    assert.deepEqual(handoff.settled, handoff.beforeFocus, "the phone layout stays in place after the handoff");
    assert.equal(new URL(page.url()).hash, hash, "the focus handoff leaves the note open");
    console.log(`    Back focused, tab bar empty in ${handoff.bars.length} samples, header and scroll unchanged`);

    await page.setViewportSize({ width: config.width, height: config.height });
    await page.locator(".app-rail [data-nav='home']").tap();
    await page.locator("#app.home").waitFor();
    await trigger.tap();
    await page.locator(CARD).waitFor();
    await page.setViewportSize({ width: 669, height: 400 });
    await page.locator(CARD).waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement.matches(".tabbar [data-tab='agents']"));
    await page.evaluate(() => import("/web/state.ts").then(({ store }) => {
      store.set({ layoutTick: store.get().layoutTick + 1 });
    }));
    assert.ok(await page.locator(".tabbar [data-tab='agents']").evaluate((el) => document.activeElement === el),
      "a redraw keeps focus on the visible Team tab");
    assert.equal(posts.length, 0);
    console.log("    Team focused when Home's tab bar is visible");
  } finally {
    await ctx.close();
  }
}

async function testHomeKeyboard(driver, pairUrl) {
  const ctx = await driver.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  try {
    const page = await ctx.newPage();
    await page.goto(pairUrl);
    const row = page.locator(".home-needs .req-row.question");
    await row.waitFor();
    await page.locator("h1.home-title").focus();
    let firstInRequest;
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      firstInRequest = await row.evaluate((el) => el.contains(document.activeElement)
        ? { copy: document.activeElement.matches("button.req-copy"), text: document.activeElement.textContent }
        : null);
      if (firstInRequest) break;
    }
    assert.ok(firstInRequest?.copy && firstInRequest.text.includes(QUESTION), "Home Tab reaches request text before the answer controls");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".conv-current .conv-title >> text=Mobile QA date");
    await page.waitForSelector(".quick-replies >> text=Keep Thu 11 Mar");
  } finally {
    await ctx.close();
  }
}

async function testNeedsHeaderFallback(driver, pairUrl) {
  const { ctx, page, trigger } = await boot(driver, pairUrl, {
    width: 1440, height: 900, mode: "none", form: "narrow",
  });
  try {
    await page.evaluate(() => { location.hash = "#/needs"; });
    const done = page.locator(".needs-head").getByRole("button", { name: "Done", exact: true });
    await done.waitFor();
    await trigger.focus();
    await page.keyboard.press("Enter");
    const card = page.locator(CARD);
    await card.waitFor();
    await page.keyboard.press("Tab");
    assert.ok(await card.evaluate((el) => el.contains(document.activeElement)), "focus starts inside the card");

    await page.setViewportSize({ width: 669, height: 768 });
    await card.waitFor({ state: "detached" });
    await page.locator(".app-rail").waitFor({ state: "hidden" });
    await page.locator(".tabbar").waitFor({ state: "hidden" });
    assert.ok(await done.evaluate((el) => document.activeElement === el), "focus returns to Done after losing the sidebar on Needs");
    await page.keyboard.press("Tab");
    assert.ok(await page.locator(".needs-screen").evaluate((screen) =>
      screen.contains(document.activeElement) && document.activeElement !== screen.querySelector(".needs-done")),
    "Tab moves on from Done within Needs");
    assert.equal(new URL(page.url()).hash, "#/needs");
  } finally {
    await ctx.close();
  }
}

export async function checkRequestCardJourney({ drivers, stage, withIsolatedServer }) {
  const configs = [
    { width: 1440, height: 900, mode: "none", form: "pinned" },
    { width: 1000, height: 800, mode: "none", form: "narrow" },
    { width: 1000, height: 800, mode: "none", form: "peek" },
    ...openDuoSidebars.map((c) => ({ ...c, form: "narrow", touch: true, safe: { paddingTop: 12, paddingBottom: 21 },
      ...(c.mode === "open-vertical" ? { shot: "request-card-duo-upright-night.png" } : {}) })),
  ];
  for (const [engine, driver] of drivers) {
    await stage(`request card: ${engine} a multi-click dismissal stays beside the card`, async () => {
      for (const config of [configs[0], configs[3]]) {
        await withIsolatedServer(DEMO, ({ pairUrl }) => testDismissalSeries(driver, config, pairUrl), addNoteLink);
      }
    });
    await stage(`request card: ${engine} keyboard focus survives agent redraws`, async () => {
      for (const config of configs.slice(0, 3)) {
        await withIsolatedServer(DEMO, ({ pairUrl }) => testAnswerFocus(driver, config, pairUrl));
      }
    });
    await stage(`request card: ${engine} losing the sidebar focuses Back or visible Team`, async () => {
      await withIsolatedServer(DEMO, ({ pairUrl }) => testHeaderFallback(driver, pairUrl), makeNoteScrollable);
    });
    await stage(`request card: ${engine} losing the sidebar on Needs focuses Done`, async () => {
      await withIsolatedServer(DEMO, ({ pairUrl }) => testNeedsHeaderFallback(driver, pairUrl));
    });
    await stage(`request card: ${engine} focus survives folding onto the cover`, async () => {
      await checkRequestCardFolds(driver, (run) => withIsolatedServer(DEMO, ({ pairUrl }) => run(pairUrl)));
    });
    await stage(`request card: ${engine} a focused field keeps its keys after folding`, async () => {
      await checkRequestCardFocusHandoff(driver, (run, prepare) => withIsolatedServer(DEMO, run, prepare));
    });
    await stage(`request card: ${engine} sidebar choices and destinations`, async () => {
      for (const config of configs) {
        const label = `${engine} ${config.mode} ${config.form} ${config.width}`;
        await withIsolatedServer(DEMO, ({ pairUrl }) => testCard(driver, config, pairUrl, label), addNoteLink);
      }
    });
    await stage(`request card: ${engine} answer never goes to another question across holds`, async () => {
      for (const config of [configs[0], configs[5]]) {
        const label = `${engine} ${config.mode} ${config.form}`;
        await withIsolatedServer(DEMO, ({ pairUrl }) => testRaces(driver, config, pairUrl, label));
      }
    });
    await stage(`Home request text: ${engine} Tab reaches the text and Enter opens its conversation`, async () => {
      await withIsolatedServer(DEMO, ({ pairUrl }) => testHomeKeyboard(driver, pairUrl));
    });
  }
}
