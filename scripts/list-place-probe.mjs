// P1 browser probe. Use --help for the phases and their options.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({ options: {
  help: { type: "boolean" }, engine: { type: "string", default: "both" },
  phase: { type: "string", default: "matrix" }, runs: { type: "string", default: "50" },
  port: { type: "string", default: "27501" }, shots: { type: "string" },
  strict: { type: "boolean" }, compare: { type: "string" }, "picture-form": { type: "string" },
} });
if (options.help) {
  console.log("PEERS_PLAYWRIGHT=/path node scripts/list-place-probe.mjs [--phase matrix|journey|details|pictures] [--runs 50] [--engine chromium|webkit|both] [--port 27501] [--shots /tmp/pictures] [--compare /tmp/before] [--picture-form pinned] [--strict]");
  process.exit(0);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(options.port);
const runs = Number(options.runs);
assert(Number.isInteger(port) && port >= 27500 && port <= 27900);
assert(Number.isInteger(runs) && runs > 0);
const engines = options.engine === "both" ? ["chromium", "webkit"] : [options.engine];
assert(engines.every((name) => ["chromium", "webkit"].includes(name)));
const pw = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "noop.js"))("playwright-core");
const work = mkdtempSync(join(tmpdir(), "peers-list-place-"));
const vault = join(work, "vault");
const state = join(work, "state");
cpSync(join(root, "examples", "vault"), vault, { recursive: true });
const tallNote = "P1 tall note.md";
writeFileSync(join(vault, tallNote), Array.from({ length: 150 }, (_, i) => `Paragraph ${i + 1}. A note to scroll.\n\n`).join(""));
const cli = ["--experimental-strip-types", "--no-warnings", join(root, "src", "cli", "main.ts")];
const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
  cwd: root, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: "Projects/Website Relaunch=asks" },
});
const base = `http://127.0.0.1:${port}`;
const stopped = once(server, "exit");
let output = "";
for (const stream of [server.stdout, server.stderr]) stream.on("data", (data) => { output += data; });
const files = "files";
const agents = "agents";
const desktop = (width) => ({ width, height: width === 1440 ? 900 : 800 });
const cover = { width: 466, height: 678, mode: "closed-portrait" };
const coverSide = { width: 678, height: 466, mode: "closed-landscape" };
const open = { width: 669, height: 867, mode: "open-vertical", rail: true };
const openSide = { width: 951, height: 620, mode: "open-horizontal", rail: true };
const book = { ...openSide, mode: "folded-book" };
const laptop = { ...open, mode: "folded-l", rail: false };
const scroll = ".tree-scroll";
const sidebar = ".app-rail";
const toggle = ".app-rail .ar-toggle";
const frame = (p) => p.evaluate(() => new Promise(requestAnimationFrame));
const top = (p, selector = scroll) => p.locator(selector).evaluate((el) => el.scrollTop);
const tabName = (view) => view === agents ? "Team" : "Files";
let failed = false;

function report(value, passes = true) {
  console.log(JSON.stringify(value));
  if (!passes) failed = true;
}

function pairUrl() {
  const pair = spawnSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], { cwd: root, encoding: "utf8" });
  const code = /Pairing code: (\w{6})/.exec(pair.stdout)?.[1];
  assert(code, "Could not create a pairing code for the temporary vault");
  return `${base}/?pair=${code}`;
}

async function installDuo(p) {
  // Use the same browser inputs as duo-check, with values changed in place across folds.
  await p.addInitScript(() => {
    let env = {};
    let kbHeight;
    window.p1Duo = (values) => { env = values; };
    window.p1Keyboard = (height) => {
      kbHeight = height;
      visualViewport.dispatchEvent(new Event("resize"));
    };
    const viewportHeight = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height").get;
    Object.defineProperty(visualViewport, "height", { get: () => kbHeight ?? viewportHeight.call(visualViewport) });
    Object.defineProperty(navigator, "standalone", { get: () => true });
    Object.defineProperty(navigator, "devicePosture", { value: { get type() { return env.segments ? "folded" : "continuous"; }, addEventListener() {} } });
    Object.defineProperty(window, "viewport", { value: { get segments() { return env.segments; } } });
    Object.defineProperty(screen, "orientation", { value: { get angle() { return env.angle ?? 0; }, addEventListener() {} } });
    const native = window.getComputedStyle;
    window.getComputedStyle = function (el, ...args) {
      const computed = native.call(this, el, ...args);
      if (!el?.style?.cssText.includes("safe-area-inset")) return computed;
      return new Proxy(computed, { get(target, prop) {
        if (prop === "paddingTop") return "0px";
        if (prop === "paddingLeft") return "0px";
        if (prop === "paddingRight") return `${env.right ?? 84}px`;
        if (prop === "paddingBottom") return "34px";
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
  });
}

function duoEnv(position) {
  const { width, height, mode } = position;
  const side = width > height;
  const segments = mode === "folded-book" ? [
    { left: 0, top: 0, width: (width - 15) / 2, height },
    { left: (width + 15) / 2, top: 0, width: (width - 15) / 2, height },
  ] : mode === "folded-l" ? [
    { left: 0, top: 0, width, height: (height - 19) / 2 },
    { left: 0, top: (height + 19) / 2, width, height: (height - 19) / 2 },
  ] : undefined;
  return { right: mode.startsWith("closed") ? 84 : 0, angle: side ? 90 : 0, segments };
}

async function openPage(browser, position, { trace = true, still = false } = {}) {
  const { width, height, mode } = position;
  const ctx = await browser.newContext({
    viewport: { width, height }, reducedMotion: "reduce", serviceWorkers: "block",
    ...(mode && { isMobile: true, hasTouch: true, deviceScaleFactor: 3 }),
    // Keep all captures on the same Home date without advancing or disabling page timers.
    ...(still && { colorScheme: "light" }),
  });
  try {
    const p = await ctx.newPage();
    if (mode) await installDuo(p);
    if (still) await p.clock.setFixedTime(new Date("2026-12-03T17:15:00Z"));
    await p.route("**/api/tree", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.tree.children.push(...Array.from({ length: 80 }, (_, i) => ({
        type: "file", kind: "page", name: `L8 file ${i}.md`, path: `L8 file ${i}.md`,
      })));
      await route.fulfill({ response, json: data });
    });
    await p.goto(pairUrl());
    await p.locator(".today .home-needs .req-row").first().waitFor();
    if (mode) {
      await p.evaluate((env) => {
        window.p1Duo(env);
        window.dispatchEvent(new Event("resize"));
      }, duoEnv(position));
      await p.waitForSelector(`#app[data-duo-mode="${mode}"]`);
    }
    await p.evaluate(async (record) => {
      const state = await import("/web/state.ts");
      const { store } = state;
      const { bots } = store.get();
      const extra = Array.from({ length: 120 - bots.length }, (_, i) => ({
        ...bots[0], id: `l8-${i}`, name: `Agent ${String(i).padStart(3, "0")} ${"x".repeat(50)}`,
        kind: "folder", path: `L8 demo agent ${i}`, group: null, archived: false, space: null,
      }));
      store.set({ bots: [...bots, ...extra], agentFilter: null });
      window.p1State = state;
      if (!record) return;
      const list = document.querySelector(".tree-scroll");
      const entries = [];
      const host = () => list.closest(".app-rail") ? "rail" : "pane";
      let previous = host();
      const sample = (kind, geometry = true) => {
        const item = { kind, ms: Math.round(performance.now()), width: innerWidth, host: host() };
        if (geometry) {
          item.top = list.scrollTop;
          item.client = list.clientHeight;
          item.range = list.scrollHeight - item.client;
        }
        entries.push(item);
        return item;
      };
      window.p1Trace = entries;
      window.p1Sample = sample;
      list.addEventListener("scroll", () => sample("scroll"));
      const observeMove = new MutationObserver(() => {
        if (previous !== host()) {
          previous = host();
          sample("move", false);
        }
      });
      observeMove.observe(document.getElementById("app"), { childList: true, subtree: true });
    }, trace);
    return { p, ctx };
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

async function scrollTo(p, value, selector = scroll) {
  return p.locator(selector).evaluate(async (el, y) => {
    el.scrollTop = y;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return el.scrollTop;
  }, value);
}

async function choose(p, position, view) {
  if (position.mode === "folded-l") {
    if (!await p.locator(scroll).isVisible()) {
      await p.locator(".duo-deck-bar").getByRole("button", { name: "Team", exact: true }).click();
    }
    await p.evaluate((sideView) => window.p1State.store.set({ sideView }), view);
    await p.locator(scroll).waitFor();
  } else if ((position.mode && !position.rail) || position.width === 819) {
    const name = position.mode?.startsWith("closed") && view === agents ? /Team|Agents/ : tabName(view);
    await p.locator(".tabbar").getByRole("button", { name, exact: true }).click();
    await p.locator(`#app[data-tab="${view}"] .tree-pane:not(.app-rail) ${scroll}`).waitFor();
  } else {
    if (!await p.locator(scroll).isVisible()) await p.locator(toggle).click();
    await p.locator(sidebar).getByRole("tab", { name: view === agents ? "Agents" : "Files" }).click();
    await p.locator(scroll).waitFor();
  }
  await frame(p);
}

async function resizeDuo(p, position, view) {
  await p.evaluate((env) => window.p1Duo(env), duoEnv(position));
  await p.setViewportSize({ width: position.width, height: position.height });
  await p.waitForSelector(`#app[data-duo-mode="${position.mode}"]`, { state: "attached" });
  await choose(p, position, view);
}

async function traceStart(p) {
  await p.evaluate(() => {
    window.p1Trace.length = 0;
    window.p1Sample("before");
  });
}

async function traceEnd(p) {
  return p.evaluate(() => {
    window.p1Sample("after");
    const origin = window.p1Trace[0].ms;
    return window.p1Trace.map((event) => ({ ...event, ms: event.ms - origin }));
  });
}

async function testScrollCrossing(p, width, view, tab, wanted = 800) {
  // The operations and rAF waits are the same as testScrollCrossing in e2e.mjs.
  const list = p.locator(scroll);
  const startTop = await scrollTo(p, wanted);
  assert.equal(startTop, wanted, "scroll before resize");
  const height = width === 1440 ? 900 : 800;
  await p.setViewportSize({ width: 819, height });
  await p.locator(".tabbar button", { hasText: tab }).click();
  await p.waitForSelector(`#app[data-tab="${view}"] .tree-pane:not(.app-rail) .tree-scroll`);
  await frame(p);
  const phoneTop = await list.evaluate((el) => el.scrollTop);
  await p.setViewportSize({ width: 820, height });
  await p.waitForSelector(".app-rail .tree-scroll", { state: "attached" });
  await p.locator(toggle).click();
  await list.waitFor();
  await frame(p);
  const desktopTop = await list.evaluate((el) => el.scrollTop);
  return [phoneTop, desktopTop];
}

function tally(entries, events, result, want = 800) {
  entries.out += Number(result[0] !== want);
  entries.back += Number(result[1] !== want);
  const clamp = events.filter((e, i) => {
    if (e.kind !== "scroll" || e.range !== 0 || e.top !== 0 || !e.client) return false;
    return events.slice(i + 1).some((move) => move.kind === "move" && move.host !== e.host && move.width === e.width);
  });
  entries.clamps += clamp.length;
  if ((result[0] !== want || result[1] !== want || clamp.length) && (!entries.sample || (result.includes(0) && !entries.sample.result.includes(0)))) {
    entries.sample = { result, events };
  }
}

async function matrix(browser, engine) {
  for (const [name, start, end] of [
    ["1440 → 819 → 820", desktop(1440)], ["1000 → 819 → 820", desktop(1000)],
    ["cover upright ↔ open upright", cover, open], ["cover sideways ↔ open sideways", coverSide, openSide],
    ["cover upright ↔ cover sideways", cover, coverSide], ["open upright ↔ open sideways", open, openSide],
    ["cover upright ↔ Book", cover, book], ["open sideways ↔ L-Mode", openSide, laptop],
  ]) {
    const { p, ctx } = await openPage(browser, start);
    try {
      for (const view of [agents, files]) {
        const counts = { out: 0, back: 0, clamps: 0 };
        await choose(p, start, view);
        for (let i = 0; i < runs; i++) {
          await traceStart(p);
          let result;
          if (end) {
            assert.equal(await scrollTo(p, 800), 800);
            await resizeDuo(p, end, view);
            const away = await top(p);
            await resizeDuo(p, start, view);
            result = [away, await top(p)];
          } else {
            result = await testScrollCrossing(p, start.width, view, tabName(view));
          }
          tally(counts, await traceEnd(p), result);
          if (!end) await p.setViewportSize(start);
        }
        report({ engine, name, view, runs, ...counts }, counts.out + counts.back === 0);
      }
    } finally {
      await ctx.close();
    }
  }
}

async function journey(browser, engine) {
  // A second page in this same browser generates layout load.
  const load = await browser.newPage();
  try {
    await load.setContent("<main></main>");
    await load.evaluate(() => {
      const main = document.querySelector("main");
      for (let i = 0; i < 750; i++) main.append(document.createElement("div"));
      let w = 100;
      const stress = () => {
        main.style.width = `${w++ % 90 + 400}px`;
        for (const row of main.children) row.getBoundingClientRect();
        requestAnimationFrame(stress);
      };
      requestAnimationFrame(stress);
    });
    const counts = { engine, runs, failures: 0, byWidth: {} };
    for (let i = 0; i < runs; i++) {
      const bad = [];
      for (const width of [1440, 1000]) {
        const { p, ctx } = await openPage(browser, desktop(width), { trace: false });
        try {
          if (width === 1440) await p.locator(toggle).click();
          await p.locator(".app-rail .ar-more").click();
          await p.waitForSelector("#app.panel-peek");
          const a = await testScrollCrossing(p, width, agents, "Team");
          await p.locator(sidebar).getByRole("tab", { name: "Files" }).click();
          await p.locator('.tree-row[data-path="L8 file 79.md"]').waitFor({ state: "attached" });
          const f = await testScrollCrossing(p, width, files, "Files");
          if ([...a, ...f].some((value) => value !== 800)) {
            bad.push({ width, team: a, files: f });
            counts.byWidth[width] = (counts.byWidth[width] ?? 0) + 1;
          }
        } finally {
          await ctx.close();
        }
      }
      counts.failures += Number(bad.length > 0);
      if (bad.length) report({ engine, journeyRun: i + 1, bad }, false);
    }
    report(counts, !counts.failures);
  } finally {
    await load.close();
  }
}

async function changeView(p, position, view) {
  if (position.width === 819) {
    await p.locator(".tabbar").getByRole("button", { name: tabName(view), exact: true }).click();
  } else {
    await p.locator(sidebar).getByRole("tab", { name: view === agents ? "Agents" : "Files" }).click();
  }
  await p.locator(scroll).waitFor();
  await frame(p);
}

async function reportAction(p, engine, action, perform, want = 800) {
  await traceStart(p);
  const value = await perform();
  const events = await traceEnd(p);
  report({ engine, action, value, want, events }, value === want);
}

async function details(browser, engine) {
  const narrow = { width: 819, height: 800 };
  const wide = desktop(1440);
  const { p, ctx } = await openPage(browser, wide);
  try {
    for (const view of [agents, files]) {
      await choose(p, wide, view);
      for (const value of [300, 0]) {
        await p.setViewportSize(wide);
        await scrollTo(p, value === 0 ? 300 : 0);
        const box = await p.locator(scroll).boundingBox();
        await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await p.mouse.wheel(0, value === 0 ? -1000 : 300);
        await p.waitForFunction((wanted) => document.querySelector(".tree-scroll").scrollTop === wanted, value);
        const result = await testScrollCrossing(p, wide.width, view, tabName(view), value);
        report({ engine, action: `${view} at ${value} across breakpoint`, result }, result.every((top) => top === value));
      }
      await scrollTo(p, 800);
      await reportAction(p, engine, `${view}: close and open peek`, async () => {
        await p.locator(toggle).click();
        await p.locator(scroll).waitFor({ state: "hidden" });
        await frame(p);
        await p.evaluate(() => window.p1Sample("closed"));
        await p.locator(toggle).click();
        await frame(p);
        return top(p);
      });
      await reportAction(p, engine, `${view}: redraw`, async () => {
        await p.evaluate(() => {
          const { store } = window.p1State;
          store.set({ layoutTick: store.get().layoutTick + 1 });
        });
        await frame(p);
        return top(p);
      });
    }
    await p.locator(".app-rail .tree-pin-btn").click();
    await scrollTo(p, 800);
    await reportAction(p, engine, "Files: resize pinned sidebar to 240 then 360", async () => {
      const handle = p.locator('.resizer[data-for="tree"]');
      for (const delta of [-200, 200]) {
        const r = await handle.boundingBox();
        await p.mouse.move(r.x + r.width / 2, r.y + 40);
        await p.mouse.down();
        await p.mouse.move(r.x + r.width / 2 + delta, r.y + 40);
        await p.mouse.up();
      }
      return top(p);
    });

    // Pick the old or the other view at each destination, starting from each list.
    await p.locator(".app-rail .tree-pin-btn").click();
    const place = { agents: 400, files: 800 };
    for (const first of [agents, files]) {
      const other = first === agents ? files : agents;
      for (const phone of [first, other]) {
        for (const back of [first, other]) {
          await p.setViewportSize(wide);
          await choose(p, wide, other);
          assert.equal(await scrollTo(p, place[other]), place[other]);
          await choose(p, wide, first);
          assert.equal(await scrollTo(p, place[first]), place[first]);
          await traceStart(p);
          await p.setViewportSize(narrow);
          await changeView(p, narrow, phone);
          const phoneTop = await top(p);
          await p.setViewportSize(wide);
          await p.locator(".app-rail .tree-scroll").waitFor({ state: "attached" });
          await choose(p, wide, back);
          const backTop = await top(p);
          await changeView(p, wide, back === first ? other : first);
          const lastTop = await top(p);
          const result = [phoneTop, backTop, lastTop];
          const want = [place[phone], place[back], place[back === first ? other : first]];
          report({ engine, action: "switch and cross", views: [first, phone, back], result, want },
            result.every((value, i) => value === want[i]));
        }
      }
    }

    // Use an archive section so the synthetic folder can be collapsed with an actual control.
    await choose(p, wide, files);
    await p.evaluate(() => {
      const { store } = window.p1State;
      const { tree, expanded } = store.get();
      const path = "P1 archive";
      const children = tree.children.filter((n) => n.path.startsWith("L8 file "));
      const rest = tree.children.filter((n) => !children.includes(n));
      rest.push({ type: "dir", name: path, path, children });
      store.set({ tree: { ...tree, children: rest }, archive: path, expanded: { ...expanded, [path]: true } });
    });
    await scrollTo(p, 800);
    await traceStart(p);
    await p.getByRole("button", { name: "Collapse P1 archive" }).evaluate((el) => el.click());
    await frame(p);
    const short = await top(p);
    assert(short < 800, "The collapsed folder must shorten Files");
    const crossed = await testScrollCrossing(p, wide.width, files, "Files", short);
    await p.getByRole("button", { name: "Expand P1 archive" }).evaluate((el) => el.click());
    await frame(p);
    const grown = await top(p);
    report({ engine, action: "Files: collapse a folder, resize, expand it again", short, crossed, grown, events: await traceEnd(p) },
      grown === short && crossed.every((value) => value === short));

    // The actual Needs you chip exists on an ordinary phone, so use that form.
    await p.setViewportSize(narrow);
    await choose(p, narrow, agents);
    await p.locator('.grp-filter [data-filter="needs"]').waitFor();
    assert.equal(await scrollTo(p, 800), 800);
    await reportAction(p, engine, "Team: turn Needs you on, resize, turn it off again", async () => {
      await p.locator('.grp-filter [data-filter="needs"]').evaluate((el) => el.click());
      await frame(p);
      const short = await top(p);
      await p.setViewportSize(wide);
      await p.locator(".app-rail .tree-scroll").waitFor({ state: "attached" });
      await choose(p, wide, agents);
      const railTop = await top(p);
      await p.setViewportSize(narrow);
      await choose(p, narrow, agents);
      const filtered = await top(p);
      await p.locator('.grp-filter [data-filter="all"]').evaluate((el) => el.click());
      await frame(p);
      const grown = await top(p);
      report({ engine, short, railTop, filtered, grown }, short === railTop && short === filtered && short === grown);
      return grown;
    }, 0);
  } finally {
    await ctx.close();
  }

  const duo = await openPage(browser, cover);
  try {
    for (const view of [agents, files]) {
      await choose(duo.p, cover, view);
      assert.equal(await scrollTo(duo.p, 800), 800);
      await reportAction(duo.p, engine, `${view}: keyboard up and down on cover`, async () => {
        await duo.p.evaluate(() => window.p1Keyboard(250));
        await duo.p.locator("#app.kb-open").waitFor();
        const { top: keyboard } = await duo.p.evaluate(() => window.p1Sample("keyboard"));
        await duo.p.evaluate(() => window.p1Keyboard());
        await duo.p.locator("#app:not(.kb-open)").waitFor();
        report({ engine, keyboard }, keyboard === 800);
        return top(duo.p);
      });
    }
  } finally {
    await duo.ctx.close();
  }

  await otherScreens(browser, engine);
}

async function otherScreens(browser, engine) {
  const wide = { width: 1000, height: 620 };
  const phone = { width: 819, height: 620 };
  const { p, ctx } = await openPage(browser, wide);
  const canvas = ".page-scroll";
  const readShown = (selector) => p.locator(selector).evaluateAll((nodes) => {
    const node = nodes.find((el) => el.clientHeight && getComputedStyle(el).visibility === "visible");
    return node ? node.scrollTop : null;
  });
  const check = async (screen, selector = canvas, wanted = 300) => {
    const started = await scrollTo(p, wanted, selector);
    assert.equal(started, wanted, `${screen} fixture must scroll`);
    await p.setViewportSize(phone);
    await frame(p);
    await frame(p);
    const midway = await readShown(selector);
    await p.setViewportSize(wide);
    await frame(p);
    await frame(p);
    const ended = await readShown(selector);
    console.log(JSON.stringify({ engine, screen, started, midway, ended }));
  };
  try {
    await p.locator(".home-team .team-toggle").click();
    await check("Home");
    await p.goto(`${base}/#/p/${encodeURI(tallNote)}`);
    await p.locator(".page-body .md-block", { hasText: "Paragraph 120." }).waitFor({ state: "attached" });
    await check("page");

    const thread = ".bot-pane .thread";
    await p.evaluate(() => {
      const { store, showChat } = window.p1State;
      const s = store.get();
      const id = "p1-probe";
      const botId = s.botId ?? s.bots[0].id;
      const messages = Array.from({ length: 50 }, (_, i) => ({
        id: `p1-${i}`, role: "bot", text: `Chat message number ${i}`, at: "2026-12-03T17:00:00Z", streaming: false,
      }));
      store.set({
        botId, threadId: id, botCollapsed: false, companionAgent: botId,
        conversation: { thread: { id, bot_id: botId, state: "idle", unread: false }, messages, notes: [] },
      });
      showChat();
    });
    await p.locator(thread).waitFor();
    await check("chat", thread);

    // Needs you is a Home card and a Team filter on this commit, with no separate route.
    console.log(JSON.stringify({ engine, screen: "Needs", separateScreen: false }));
    await p.goto(`${base}/#/`);
    await p.locator(".today .home-needs .req-row").first().waitFor();
    await p.locator(".app-rail .ar-btn[data-nav='search']").click();
    const results = ".command-bar .results";
    await p.waitForFunction((selector) => {
      const el = document.querySelector(selector);
      return el && el.scrollHeight - el.clientHeight >= 300;
    }, results);
    await check("command bar", results);
  } finally {
    await ctx.close();
  }
}

async function comparePng(p, before, after) {
  if (before.equals(after)) return 0;
  return p.evaluate(async ([a, b]) => {
    const decode = (png) => {
      const bytes = Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0));
      return createImageBitmap(new Blob([bytes], { type: "image/png" }));
    };
    const images = await Promise.all([decode(a), decode(b)]);
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [images[0].width, images[0].height];
    if (images[1].width !== canvas.width || images[1].height !== canvas.height) return -1;
    const deltas = images.map((bitmap) => {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    });
    let different = 0;
    for (let i = 0; i < deltas[0].length; i += 4) {
      if ([0, 1, 2, 3].some((c) => deltas[0][i + c] !== deltas[1][i + c])) different++;
    }
    return different;
  }, [before, after].map((png) => png.toString("base64")));
}

async function pictures(browser, engine) {
  assert(options.shots, "--shots is required for pictures");
  const dest = resolve(options.shots);
  mkdirSync(dest, { recursive: true });
  const ordinaryPhone = { width: 819, height: 800 };
  for (const [name, position] of [
    ["pinned", desktop(1440)], ["narrow-peek", desktop(1000)], ["phone", ordinaryPhone],
    ...[cover, coverSide, open, openSide, book, laptop].map((item) => [item.mode, item]),
  ]) {
    if (options["picture-form"] && options["picture-form"] !== name) continue;
    const { p, ctx } = await openPage(browser, position, { still: true });
    const picture = async (variant) => {
      const filename = `${engine}-${name}-${variant}.png`;
      await p.evaluate(async () => {
        const masks = [...document.querySelectorAll(".crew-warm-chip")].map((chip) => {
          const css = chip.style.getPropertyValue("--crew-img");
          const img = new Image();
          img.src = css.match(/url\("(.+)"\)/)[1];
          return img;
        });
        window.p1DecodedPictures = masks;
        await Promise.all([document.fonts.ready, ...masks.map((image) => image.decode())]);
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      });
      const png = await p.screenshot({ path: join(dest, filename), animations: "disabled", scale: "css" });
      const pixels = options.compare ? await comparePng(p, readFileSync(join(options.compare, filename)), png) : undefined;
      report({ engine, picture: filename, pixels }, !pixels);
    };
    try {
      if (name === "narrow-peek" || position.rail) await picture("narrow");
      for (const view of [agents, files]) {
        await choose(p, position, view);
        assert.equal(await scrollTo(p, 800), 800);
        await picture(view);
      }
      if (name === "narrow-peek") {
        await p.evaluate(() => {
          const el = document.querySelector(".tree-scroll");
          window.p1Frames = [];
          const channel = new MessageChannel();
          const next = () => requestAnimationFrame(() => channel.port2.postMessage(null));
          channel.port1.onmessage = () => {
            const style = getComputedStyle(el);
            const box = el.getBoundingClientRect();
            const shown = box.width > 0 && box.height > 0 && style.visibility === "visible"
              && el.scrollHeight > el.clientHeight && !el.closest("[inert]");
            window.p1Frames.push({
              width: innerWidth, host: el.closest(".app-rail") ? "rail" : "pane",
              shown, top: el.scrollTop, range: el.scrollHeight - el.clientHeight,
            });
            if (window.p1Frames.length < 60) next();
            else {
              channel.port1.close();
              channel.port2.close();
            }
          };
          next();
        });
        await testScrollCrossing(p, position.width, files, "Files");
        await frame(p);
        const frames = await p.evaluate(() => window.p1Frames);
        const visible = frames.filter((f) => f.shown);
        assert(visible.some((f) => f.width === 819) && visible.some((f) => f.width >= 820));
        report({ engine, frames }, visible.every((f) => f.top === 800));

        await scrollTo(p, 0);
        await p.evaluate(async () => {
          const { revealInFiles } = await import("/web/ui/menus.ts");
          revealInFiles("L8 file 79.md");
        });
        await frame(p);
        await frame(p);
        const revealed = await p.locator('.tree-row[data-path="L8 file 79.md"]').evaluate((el) => {
          const box = el.getBoundingClientRect();
          const clip = el.closest(".tree-scroll").getBoundingClientRect();
          return box.top >= clip.top && box.bottom <= clip.bottom;
        });
        report({ engine, action: "reveal a file in the list", revealed }, revealed);

        await p.locator(".app-rail .tree-pin-btn").click();
        await choose(p, position, agents);
        await scrollTo(p, 800);
        await p.evaluate(() => {
          const { store, go } = window.p1State;
          const bot = store.get().bots.find((entry) => entry.name === "Website Relaunch");
          go({ view: "bot", id: bot.id });
        });
        const selected = p.locator(".tree-scroll .agent-row.selected").first();
        await selected.waitFor({ state: "attached" });
        await frame(p);
        await frame(p);
        const agentInView = await selected.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const clip = el.closest(".tree-scroll").getBoundingClientRect();
          return box.top >= clip.top && box.bottom <= clip.bottom;
        });
        report({ engine, action: "put the selected agent in view", agentInView }, agentInView);
      }
    } finally {
      await ctx.close();
    }
  }
}

try {
  for (let i = 0; i < 100 && !/\?pair=/.test(output); i++) {
    assert.equal(server.exitCode, null, "Temporary demo server exited during startup");
    await delay(100);
  }
  assert.match(output, /\?pair=/, "Temporary demo server did not start");
  for (const engine of engines) {
    const browser = await pw[engine].launch();
    try {
      const phase = { matrix, journey, details, pictures }[options.phase];
      assert(phase, `Unknown phase: ${options.phase}`);
      await phase(browser, engine);
    } finally {
      await browser.close();
    }
  }
  if (failed && options.strict) process.exitCode = 1;
} finally {
  server.kill("SIGTERM");
  await stopped;
  rmSync(work, { recursive: true, force: true });
}
