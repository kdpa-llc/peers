import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDuoSidebars } from "./duo-sidebar.mjs";

const covers = [
  { mode: "closed-portrait", width: 466, height: 678, rail: 84 },
  { mode: "closed-landscape", width: 678, height: 466, rail: 84 },
];
const desktop = { mode: "none", width: 1440, height: 900 };
const phone = { ...desktop, width: 819 };
const laptop = { mode: "folded-l", width: 669, height: 867 };
const screens = [
  { name: "Needs", hash: "#/needs", shown: ".needs-screen .needs-choice", phoneFocus: ".needs-head .needs-done" },
  { name: "Home", hash: "#/", shown: ".today .home-needs", phoneFocus: ".tabbar [data-tab='agents']" },
  { name: "note", hash: "#/p/Areas/Health/Weekly%20review.md", shown: ".page-body .md-block", phoneFocus: ".page-head .head-back-btn" },
];
const askingFace = '.app-rail .ar-face[title="Website Relaunch"]';

function duoEnvironment({ width, height, mode, fold, rail = 0 }) {
  const segments = mode === "folded-book" ? [
    { left: 0, top: 0, width: fold, height },
    { left: width - fold, top: 0, width: fold, height },
  ] : mode === "folded-l" ? [
    { left: 0, top: 0, width, height: 424 },
    { left: 0, top: 444, width, height: height - 444 },
  ] : undefined;
  return { segments, right: rail, angle: width > height ? 90 : 0 };
}

async function installDuo(context, position) {
  await context.addInitScript((initial) => {
    let env = initial;
    window.setRequestCardPosture = (next) => { env = next; };
    Object.defineProperty(navigator, "standalone", { get: () => true });
    Object.defineProperty(navigator, "devicePosture", { value: {
      get type() { return env.segments ? "folded" : "continuous"; }, addEventListener() {},
    } });
    Object.defineProperty(window, "viewport", { value: { get segments() { return env.segments; } } });
    Object.defineProperty(screen, "orientation", { value: { get angle() { return env.angle; }, addEventListener() {} } });
    const computed = window.getComputedStyle;
    window.getComputedStyle = function (el, ...args) {
      const style = computed.call(this, el, ...args);
      if (!el.style?.cssText.includes("safe-area-inset")) return style;
      return new Proxy(style, { get(target, key) {
        if (key === "paddingRight") return `${env.right}px`;
        if (key === "paddingBottom") return "34px";
        if (key === "paddingLeft" || key === "paddingTop") return "0px";
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
  }, duoEnvironment(position));
}

async function watchFocus(page, { mode, width, height, rail }, selector) {
  await page.evaluate(({ mode, width, height, rail, selector }) => {
    const root = document.getElementById("app");
    const frames = [];
    const moved = [];
    const focus = HTMLElement.prototype.focus;
    const label = (el) => el === document.body ? "BODY"
      : el?.getAttribute("aria-label") || el?.textContent.trim() || el?.tagName || "none";
    const layout = () => ({
      boxes: [...root.querySelectorAll(".tabbar, .duo-rail-nav, .app-rail, .page-head, .home-head, .needs-head, .page-scroll")]
        .map((el) => [el.getBoundingClientRect().toJSON(), el.scrollTop, el.scrollLeft]),
      scroll: [scrollX, scrollY, visualViewport?.offsetLeft, visualViewport?.offsetTop],
    });
    HTMLElement.prototype.focus = function (...args) {
      const check = !document.querySelector(".request-card");
      const before = check && JSON.stringify(layout());
      focus.apply(this, args);
      if (check && before !== JSON.stringify(layout())) moved.push(label(this));
    };
    let start;
    const sample = (time) => {
      if (innerWidth === width && innerHeight === height && root.dataset.duoMode === mode
          && root.dataset.duoRail === (rail ? "right" : "none")) {
        start ??= time;
        const active = document.activeElement;
        const visible = active?.getClientRects().length && !active.closest("[inert]")
          && getComputedStyle(active).visibility === "visible";
        frames.push({
          elapsed: Math.round(time - start), label: label(active),
          target: Boolean(visible && active.matches(selector)),
          open: Boolean(document.querySelector(".request-card")),
        });
        if (time - start >= 180) {
          HTMLElement.prototype.focus = focus;
          window.requestCardFoldTrace = { frames, moved };
          return;
        }
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, { mode, width, height, rail, selector });
}

async function checkFold(driver, pairUrl, screen, from, to) {
  const duo = from.mode !== "none";
  const ctx = await driver.newContext({
    viewport: { width: from.width, height: from.height },
    isMobile: duo, hasTouch: duo, reducedMotion: "reduce", serviceWorkers: "block",
  });
  try {
    await ctx.addInitScript(() => localStorage.setItem("peers.treeMode", "floating"));
    if (duo) await installDuo(ctx, from);
    const page = await ctx.newPage();
    await page.goto(pairUrl + screen.hash);
    await page.locator(screen.shown).first().waitFor();
    await page.locator(`#app[data-duo-mode="${from.mode}"]`).waitFor({ state: "attached" });
    if (!to) {
      await page.locator(".duo-deck-bar").getByRole("button", { name: "Team", exact: true }).click();
      await page.locator(".tree-pane .agent-main").first().waitFor();
      assert.equal(await page.locator(".tree-pane [aria-haspopup='dialog'][data-request-anchor]").count(), 0,
        `${screen.name}: L-Mode Team has no request card trigger`);
      return;
    }
    const label = `${screen.name} ${duo ? from.mode : from.width} to ${duo ? to.mode : to.width}`;
    const trigger = page.locator(`${askingFace}[aria-haspopup='dialog']`);
    await trigger.focus();
    await page.keyboard.press("Enter");
    const card = page.locator(".request-card");
    await card.waitFor();
    await page.keyboard.press("Tab");
    assert.ok(await card.evaluate((el) => el.contains(document.activeElement)), `${label}: focus starts in the card`);
    const selector = to.rail ? '.duo-rail-nav button[aria-label="Team"]' : screen.phoneFocus;
    await watchFocus(page, to, selector);
    if (duo) await page.evaluate((env) => window.setRequestCardPosture(env), duoEnvironment(to));
    await page.setViewportSize({ width: to.width, height: to.height });
    await page.waitForFunction(() => Boolean(window.requestCardFoldTrace));
    const { frames, moved } = await page.evaluate(() => window.requestCardFoldTrace);
    assert.ok(frames.length > 1, `${label}: sample more than one frame`);
    const lost = frames.find((frame) => frame.label === "BODY");
    assert.ok(!lost, `${label}: focus fell to BODY at ${lost?.elapsed} ms`);
    const wrong = frames.find((frame) => !frame.target || frame.open);
    assert.ok(!wrong, `${label}: focus was ${wrong?.label} at ${wrong?.elapsed} ms, expected ${selector}`);
    assert.deepEqual(moved, [], `${label}: focus moves no layout`);
    assert.equal(new URL(page.url()).hash, screen.hash);
    console.log(`    ${label}: ${frames.at(-1).label}, ${frames.length} frames through ${frames.at(-1).elapsed} ms`);
  } finally {
    await ctx.close();
  }
}

export async function checkRequestCardFolds(driver, withFixture) {
  for (const screen of screens) {
    for (const from of openDuoSidebars) {
      for (const to of covers) {
        await withFixture((pairUrl) => checkFold(driver, pairUrl, screen, from, to));
      }
    }
    await withFixture((pairUrl) => checkFold(driver, pairUrl, screen, desktop, phone));
    await withFixture((pairUrl) => checkFold(driver, pairUrl, screen, laptop));
    console.log(`    ${screen.name} L-Mode: Team opens without a request card trigger`);
  }
}

const space = "Areas/Finances/Space/index.html";
const spaceFrame = ".app-view iframe";
const coverTeam = '.duo-rail-nav button[aria-label="Team"]';

function prepareFocusSpace(vaultDir) {
  const file = join(vaultDir, space);
  const html = readFileSync(file, "utf8");
  writeFileSync(file, html.replace('<main class="pk-space">',
    '<main class="pk-space"><input aria-label="Space field" style="font-size:20px;width:200px">'));
}

async function withFoldedSpace(driver, pairUrl, check) {
  const from = openDuoSidebars.find(({ mode }) => mode === "open-horizontal");
  const to = covers[0];
  const ctx = await driver.newContext({
    viewport: { width: from.width, height: from.height },
    isMobile: true, hasTouch: true, reducedMotion: "reduce", serviceWorkers: "block",
  });
  try {
    await ctx.addInitScript(() => localStorage.setItem("peers.treeMode", "floating"));
    await installDuo(ctx, from);
    const page = await ctx.newPage();
    await page.goto(`${pairUrl}#/p/${space}`);
    await page.locator(spaceFrame).waitFor();
    await page.locator(`#app[data-duo-mode="${from.mode}"]`).waitFor({ state: "attached" });
    await page.locator(`${askingFace}[aria-haspopup='dialog']`).focus();
    await page.keyboard.press("Enter");
    await page.locator(".request-card").waitFor();
    await page.keyboard.press("Tab");
    await watchFocus(page, to, coverTeam);
    await page.evaluate((env) => window.setRequestCardPosture(env), duoEnvironment(to));
    await page.setViewportSize({ width: to.width, height: to.height });
    await page.waitForFunction(() => Boolean(window.requestCardFoldTrace));
    assert.ok(await page.locator(coverTeam).evaluate((el) => el === document.activeElement), "the fold focuses cover Team");
    await check(page);
  } finally {
    await ctx.close();
  }
}

async function redrawCover(page) {
  const redrawn = await page.evaluate(async (selector) => {
    const { loadToday, store } = await import("/web/state.ts");
    await loadToday();
    const oldTeam = document.querySelector(selector);
    store.set({ layoutTick: store.get().layoutTick + 1 });
    await Promise.resolve();
    return oldTeam && !oldTeam.isConnected;
  }, coverTeam);
  assert.ok(redrawn, "the store redraw replaced cover Team");
}

export async function checkRequestCardFocusHandoff(driver, withFixture) {
  const results = {};
  await withFixture(({ pairUrl, vaultDir }) => withFoldedSpace(driver, pairUrl, async (page) => {
    const field = page.frameLocator(spaceFrame).getByRole("textbox", { name: "Space field" });
    await field.tap();
    await page.keyboard.type("abc");
    assert.equal(await field.inputValue(), "abc", "typing starts in the space field");

    const oldTeam = await page.locator(coverTeam).elementHandle();
    writeFileSync(join(vaultDir, "Focus probe.md"), "# Focus probe\n");
    appendFileSync(join(vaultDir, "Areas/Health/Weekly review.md"), "\n\nFocus probe.\n");
    await page.waitForFunction((team) => !team.isConnected, oldTeam, { timeout: 10000 });
    await redrawCover(page);
    await page.keyboard.type("def");
    results.frame = {
      text: await field.inputValue(),
      focused: await page.locator(spaceFrame).evaluate((el) => document.activeElement === el),
      team: await page.locator(coverTeam).evaluate((el) => document.activeElement === el),
    };
  }), prepareFocusSpace);

  await withFixture(({ pairUrl }) => withFoldedSpace(driver, pairUrl, async (page) => {
    const started = await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const { openModal } = await import("/web/ui/common.ts");
      const oldTeam = document.activeElement;
      store.set({ layoutTick: store.get().layoutTick + 1 });
      await Promise.resolve(); // Let the app replace the button before the watcher runs.
      const field = document.createElement("input");
      field.setAttribute("aria-label", "App field");
      openModal(() => field, { label: "Focus probe" });
      return !oldTeam.isConnected && document.activeElement === field;
    });
    assert.ok(started, "the app focuses its field by script as the old Team button is removed");
    const field = page.getByRole("textbox", { name: "App field", exact: true });
    await page.keyboard.type("abc");
    await redrawCover(page);
    await page.keyboard.type("def");
    results.app = {
      text: await field.inputValue(),
      focused: await field.evaluate((el) => document.activeElement === el),
      team: await page.locator(coverTeam).evaluate((el) => document.activeElement === el),
    };
  }), prepareFocusSpace);

  console.log(`    Space frame after file and store redraws ${JSON.stringify(results.frame)}`);
  console.log(`    App field after script focus and store redraws ${JSON.stringify(results.app)}`);
  assert.deepEqual(results.frame, { text: "abcdef", focused: true, team: false }, "the space field keeps focus and abcdef after both redraws");
  assert.deepEqual(results.app, { text: "abcdef", focused: true, team: false }, "the app field keeps focus and abcdef after the scripted handoff");
}
