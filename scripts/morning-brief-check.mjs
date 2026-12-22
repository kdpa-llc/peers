#!/usr/bin/env node
/** The M1 owner journey and hit-testing, with one browser open at a time. */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { waitForAsync } from "./wait-for-async.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SHOTS = process.env.PEERS_BRIEF_SHOTS;
const NOW = "2026-12-02T16:00:00.000Z";
const JOURNEY_LIMIT_MS = 120_000;
function loadPlaywright() {
  return createRequire(join(process.env.PEERS_PLAYWRIGHT ?? ROOT, "noop.js"))("playwright-core");
}

const view = (name, width, height, mode = "none", rail = "", short = width < 820) =>
  ({ name, viewport: { width, height }, mode, rail, short });
const views = [
  view("desktop", 1440, 900),
  view("desktop compact", 1000, 800),
  view("phone", 393, 852),
  view("small phone", 320, 694),
  view("cover PWA", 466, 678, "closed-portrait", "right"),
  view("cover Safari", 382, 618, "closed-portrait", "none"),
  view("sideways cover PWA", 678, 466, "closed-landscape", "right"),
  view("sideways cover Safari", 594, 406, "closed-landscape", "none"),
  view("open upright", 669, 867, "open-vertical"),
  view("open sideways", 951, 620, "open-horizontal"),
  view("book", 951, 620, "folded-book"),
  view("laptop", 669, 867, "folded-l"),
];

function url(origin, spec, hash = "today") {
  const params = new URLSearchParams({ duo: spec.mode });
  if (spec.rail) params.set("duoRail", spec.rail);
  return `${origin}/?${params}#/${hash}`;
}

async function listen(VaultServer, app) {
  const first = Number(process.env.PEERS_BRIEF_TEST_PORT ?? 10600);
  const count = process.env.PEERS_BRIEF_TEST_PORT ? 1 : 301;
  const start = Math.floor(Math.random() * count);
  for (let attempt = 0; attempt < count; attempt++) {
    const port = first + (start + attempt) % count;
    const server = new VaultServer(app, { port });
    try {
      await server.listen();
      return server;
    } catch (err) {
      await server.close();
      if (err.code !== "EADDRINUSE") throw err;
    }
  }
  throw Error(`No free brief check port in ${first}–${first + count - 1}`);
}

async function setup(source = ROOT) {
  const [{ VaultApp }, { DemoEngine }, { VaultServer }] = await Promise.all(
    ["app", "engine", "server"].map((file) => import(pathToFileURL(join(source, "src", "vault", `${file}.ts`)).href)),
  );
  const dir = mkdtempSync(join(tmpdir(), "peers-m1-"));
  const root = join(dir, "vault");
  cpSync(join(source, "examples", "vault"), root, { recursive: true });
  let now = NOW;
  const clock = { now: () => new Date(now) };
  const engine = new DemoEngine({ vaultRoot: root, now: clock.now, delayMs: 35 });
  const app = await VaultApp.open({ root, stateDir: join(dir, "state"), clock, engine, watcher: false, appSandbox: "none" });
  app.updateSettings({ name: "Peers demo", owner: "Sam", tz: "America/Los_Angeles" });
  const warnings = await app.applyDemoStates("Projects/Website Relaunch=asks");
  assert.deepEqual(warnings, []);
  try {
    const server = await listen(VaultServer, app);
    return {
      app, server, origin: server.localOrigin, setTime: (at) => { now = at; },
      close: async () => {
        await server.close();
        await app.stop();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

async function testTarget(locator, label, pseudo = false) {
  const timeout = 8000;
  const deadline = performance.now() + timeout;
  const missing = `Timed out after ${timeout} ms waiting for ${label} to be attached for measurement`;
  while (performance.now() < deadline) {
    const report = await locator.evaluate((el, allowPseudo) => {
      if (!el.isConnected) return null;
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      const r = el.getBoundingClientRect();
      const hit = (x, y) => el.contains(document.elementFromPoint(x, y));
      const growX = allowPseudo ? 5 : 0;
      const growY = allowPseudo ? 12 : 0;
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const points = [[x, y], [x - 21.5, y - 21.5], [x + 21.5, y - 21.5], [x - 21.5, y + 21.5], [x + 21.5, y + 21.5]];
      return {
        width: r.width + growX * 2,
        height: r.height + growY * 2,
        hits: points.map(([px, py]) => hit(px, py)),
        misses: points.filter(([px, py]) => !hit(px, py)).map(([px, py]) => document.elementFromPoint(px, py)?.className),
      };
    }, pseudo, { timeout: Math.max(1, deadline - performance.now()) }).catch((cause) => {
      throw new Error(missing, { cause });
    });
    if (!report) continue;
    assert.ok(report.width >= 43.95 && report.height >= 43.95 && report.hits.every(Boolean),
      `${label} takes a 44 × 44 tap (${JSON.stringify(report)})`);
    return;
  }
  throw new Error(missing);
}

async function newContext(browser, spec, cookies, freeze = false) {
  const touch = spec.short || spec.mode !== "none";
  const context = await browser.newContext({
    viewport: spec.viewport, isMobile: touch, hasTouch: touch, colorScheme: "dark",
    reducedMotion: "reduce", serviceWorkers: "block", timezoneId: "America/Los_Angeles",
  });
  await context.addInitScript(({ at, freeze }) => {
    const NativeDate = Date;
    const wallStart = NativeDate.now();
    const now = () => freeze ? at : at + (NativeDate.now() - wallStart);
    // Keep the fixture's date without freezing the app's redraw timers.
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [now()])); }
      static now() { return now(); }
    };
    localStorage.setItem("peers.theme", "night");
  }, { at: Date.parse(NOW), freeze });
  if (cookies) await context.addCookies(cookies);
  return context;
}

async function today(page) {
  return page.evaluate(async () => (await fetch("/api/today")).json());
}

async function waitForChoiceBox(page) {
  const box = await page.waitForFunction(() => {
    const rect = document.querySelector(".home-v2 button[data-ask-choice='1']")?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y } : null;
  });
  try { return await box.jsonValue(); } finally { await box.dispose(); }
}

async function drawnFaces(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll(".app-rail .ar-face, .home-team .team-main, .home-needs .crew"))
    .filter((el) => el.getBoundingClientRect().width > 0)
    .map((el) => [el.getAttribute("aria-label"), el.textContent?.trim(), el.querySelector(".crew")?.className ?? el.className]));
}

async function checkCardTaps(browser, spec, origin, cookies, engineName) {
  const ctx = await newContext(browser, spec, cookies);
  try {
    const page = await ctx.newPage();
    await page.goto(url(origin, spec, "settings"));
    const card = page.locator("#settings-morning-brief");
    await testTarget(card.getByRole("switch", { name: "Write a brief each morning" }), `${engineName} ${spec.name} Settings switch`, true);
    await testTarget(card.getByLabel("Morning brief time"), `${engineName} ${spec.name} Settings field`);
    await testTarget(card.getByRole("button", { name: "Write today's now" }), `${engineName} ${spec.name} Settings button`);
  } finally {
    await ctx.close();
  }
}

async function checkRollover(browser, fixture, cookies, desktopPage) {
  const spec = views.find((item) => item.name === "phone");
  const ctx = await newContext(browser, spec, cookies);
  try {
    const phone = await ctx.newPage();
    await phone.goto(url(fixture.origin, spec));
    const first = await today(desktopPage);
    const hidden = phone.getByRole("region", { name: "This morning" });
    const visible = desktopPage.getByRole("region", { name: "This morning" });
    await hidden.getByRole("button", { name: "Hide", exact: true }).click();
    await hidden.waitFor({ state: "hidden" });
    await desktopPage.evaluate(() => { window.briefMidnightSentinel = "same page"; });

    fixture.setTime("2026-12-03T08:00:00.000Z"); // Midnight in the vault's time zone.
    await fixture.app.tick();
    await visible.waitFor({ state: "hidden" }).catch((err) => { throw Error("The brief leaves Home at midnight without a reload", { cause: err }); });
    assert.equal((await today(desktopPage)).brief, undefined);
    assert.equal(await desktopPage.evaluate(() => window.briefMidnightSentinel), "same page");

    fixture.setTime("2026-12-03T15:00:00.000Z"); // The next scheduled 07:00.
    await fixture.app.tick();
    await visible.waitFor();
    await hidden.waitFor().catch((err) => { throw Error("Hide expires on the next vault date", { cause: err }); });
    const next = await today(phone);
    assert.notEqual(next.brief.day, first.brief.day, "Hide on the phone expires the next vault date");
  } finally {
    await ctx.close();
  }
}

async function journey(pw, engineName) {
  let fixture, browser;
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    void browser?.close().catch(() => {});
  }, JOURNEY_LIMIT_MS);
  try {
    fixture = await setup();
    if (timedOut) throw Error("Fixture did not start in time");
    const engine = fixture.app.engine;
    browser = await pw[engineName].launch();
    if (timedOut) throw Error("Browser did not start in time");
    const desktop = await newContext(browser, views[0]);
    const page = await desktop.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(`${fixture.origin}/?pair=${fixture.server.createPairingCode()}`);
    const headline = page.locator(".home-title");
    await headline.waitFor();
    await page.locator(".home-needs .req-row").first().waitFor();
    const beforeTitle = await headline.textContent();
    const before = await today(page);
    const unread = (t) => t.bots.map((b) => [b.id, b.unread]);
    assert.equal(await page.getByRole("region", { name: "This morning" }).count(), 0, "off Home has no brief");

    const settings = await desktop.newPage();
    await settings.goto(url(fixture.origin, views[0], "settings"));
    const card = settings.locator("#settings-morning-brief");
    await card.waitFor();
    const toggle = card.getByRole("switch", { name: "Write a brief each morning" });
    const at = card.getByLabel("Morning brief time");
    assert.equal(await toggle.getAttribute("aria-checked"), "false", "Settings defaults to off");
    assert.equal(await at.inputValue(), "07:00", "Settings defaults to 07:00");
    await testTarget(toggle, `${engineName} desktop Settings switch`, true);
    await testTarget(at, `${engineName} desktop Settings time`);
    await toggle.click();
    const write = card.getByRole("button", { name: "Write today's now" });
    await write.waitFor().catch((err) => { throw Error("Enabling the brief shows Write today's now", { cause: err }); });
    await testTarget(write, `${engineName} desktop Settings button`);
    const cookies = await desktop.cookies();
    for (const spec of views.filter((item) => item.name === "phone" || item.mode !== "none")) {
      await checkCardTaps(browser, spec, fixture.origin, cookies, engineName);
    }

    await page.bringToFront();
    const choice = page.locator(".home-v2 button[data-ask-choice='1']").first();
    const bounds = await waitForChoiceBox(page);
    const beforeFaces = await drawnFaces(page);
    assert.ok(beforeFaces.length > 0);
    await choice.dispatchEvent("pointerdown", { button: 0, pointerType: "mouse", isPrimary: true });
    const changed = page.waitForResponse(async (response) =>
      new URL(response.url()).pathname === "/api/today" && Boolean((await response.json()).brief));
    await write.evaluate((el) => el.click());
    await changed.catch((err) => { throw Error("Write today's now publishes a brief", { cause: err }); });
    const brief = page.getByRole("region", { name: "This morning" });
    assert.equal(await brief.count(), 0, `${engineName} holds a new brief while Home is pressed`);
    assert.deepEqual(await waitForChoiceBox(page), bounds, "The pressed Home choice stays in place");
    const rest = await page.evaluateHandle(() => {
      const home = () => document.querySelector(".home-v2");
      let resting = home()?.classList.contains("choices-resting") ?? false;
      const transitions = [];
      const start = performance.now();
      const observer = new MutationObserver(() => {
        const root = home();
        const next = root?.classList.contains("choices-resting") ?? false;
        if (resting === next) return;
        resting = next;
        transitions.push({ resting, ms: Math.round(performance.now() - start), brief: Boolean(root?.querySelector(".home-brief")) });
      });
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
      return { transitions, observer };
    });
    await choice.dispatchEvent("pointerup", { button: 0, pointerType: "mouse", isPrimary: true });
    await brief.waitFor();
    await page.waitForFunction(({ transitions }) => transitions.some((change) => change.resting), rest).catch(async (cause) => {
      throw Error(`${engineName}: Home choices never began resting after the brief arrived (${JSON.stringify(await rest.evaluate((state) => state.transitions))})`, { cause });
    });
    assert.equal(await headline.textContent(), beforeTitle, "The brief leaves the Home headline alone");
    const after = await today(page);
    assert.deepEqual(after.needs_you, before.needs_you, "The brief stays out of the Needs you data");
    assert.deepEqual(unread(after), unread(before), "The brief leaves the unread marks alone");
    assert.ok(after.brief.lines.length >= 2, "the example vault yields several lines");
    assert.equal(await brief.locator("li:visible").count(), after.brief.lines.length);
    await page.waitForFunction(({ transitions }) =>
      transitions.some((change, index) => !change.resting && transitions.slice(0, index).some((prior) => prior.resting)), rest).catch(async (cause) => {
      throw Error(`${engineName}: Home choices never stopped resting after the brief arrived (${JSON.stringify(await rest.evaluate((state) => state.transitions))})`, { cause });
    });
    assert.deepEqual(await drawnFaces(page), beforeFaces, "completed brief leaves the faces as drawn");
    const transitions = await rest.evaluate(({ observer, transitions }) => {
      observer.disconnect();
      return transitions;
    });
    await rest.dispose();
    assert.ok(transitions.length === 2 && transitions[0].resting && transitions[0].brief && !transitions[1].resting,
      `${engineName}: Home choices should rest once after the brief appears (${JSON.stringify(transitions)})`);
    const restMs = transitions[1].ms - transitions[0].ms;
    // Allow for mutation delivery and the browser scheduling the end of the rest under load.
    assert.ok(restMs >= 450 && restMs <= 750, `${engineName}: Home choices rested for ${restMs} ms (expected about 500 ms)`);
    console.log(`${engineName}: Settings targets, Home press hold, headline, unread and faces passed`);
    if (SHOTS && engineName === "chromium") {
      mkdirSync(SHOTS, { recursive: true });
      await page.locator(".home-v2.choices-resting").waitFor({ state: "hidden" });
      await page.screenshot({ path: resolve(SHOTS, "home-1440-night.png"), animations: "disabled" });
    }
    const messages = engine.messages.bind(engine);
    const literal = "[brief fixture link](https://example.test/) <em>plain text</em>";
    engine.messages = async (id) => {
      const thread = await messages(id);
      if (id !== after.brief.thread_id) return thread;
      return thread.map((m) => m.role === "assistant" ? { ...m, text: `${m.text}\n\n${literal}` } : m);
    };
    // An action that falls back to the agent's latest chat must fail in every view.
    fixture.setTime(new Date(Date.parse(NOW) + 1000).toISOString());
    const vaultBot = fixture.app.registry.vaultBot();
    const newer = await fixture.app.conversations.start(vaultBot, "A newer conversation for the brief link check", { origin: "chat" });
    await engine.idle();
    assert.notEqual(newer, after.brief.thread_id);
    assert.equal(fixture.app.conversations.list(vaultBot.def.id)[0]?.id, newer, "The ordinary chat is newer than the brief");
    for (const spec of views) {
      const ctx = await newContext(browser, spec, cookies);
      try {
        const p = await ctx.newPage();
        p.setDefaultTimeout(8000);
        await p.goto(url(fixture.origin, spec));
        const region = p.getByRole("region", { name: "This morning" });
        await region.waitFor();
        const output = region.locator("li:visible");
        assert.equal(await output.count(), spec.short ? 1 : after.brief.lines.length, `${engineName} ${spec.name} visible brief lines`);
        const ask = region.getByRole("button", { name: "Ask about this" });
        const hide = region.getByRole("button", { name: "Hide", exact: true });
        await testTarget(ask, `${engineName} ${spec.name} Ask about this`);
        await testTarget(hide, `${engineName} ${spec.name} Hide`);
        if (spec.short) {
          const show = region.getByRole("button", { name: `Show all ${after.brief.lines.length}` });
          assert.equal(await show.getAttribute("aria-expanded"), "false");
          await testTarget(show, `${engineName} ${spec.name} Show all`);
          if (SHOTS && engineName === "chromium" && spec.name === "phone") {
            await p.screenshot({ path: resolve(SHOTS, "home-393-night.png"), animations: "disabled" });
          }
          await show.click();
          await region.getByRole("button", { name: "Show less" }).waitFor();
          assert.equal(await output.count(), after.brief.lines.length);
          await p.reload();
          const less = region.getByRole("button", { name: "Show less" });
          await less.waitFor().catch((err) => { throw Error("Show all persists after reload", { cause: err }); });
          await less.click();
          await show.waitFor();
          assert.equal(await output.count(), 1, "Show less restores the short brief");
        }
        await ask.click();
        await waitForAsync(p, async () => {
          const s = (await import("/web/state.ts")).store.get();
          return s.threadsBot === s.botId && s.conversation && s.threadId === s.conversation.thread.id;
        }, undefined, `the brief's conversation and chat list to load in ${engineName} ${spec.name}`, 8000);
        const opened = await p.evaluate(async () => (await import("/web/state.ts")).store.get().conversation?.thread.id);
        assert.equal(opened, after.brief.thread_id, "Ask about this opens the brief even with a newer chat");
        const reply = p.locator(".brief-reply").filter({ hasText: literal });
        await reply.waitFor().catch((err) => { throw Error("The brief reply renders its markup as literal text", { cause: err }); });
        assert.equal(await reply.locator("a, em").count(), 0, "The brief reply creates no links or markup");
        await p.goto(url(fixture.origin, spec));
        await p.reload();
        await hide.click();
        await region.waitFor({ state: "hidden" }).catch((err) => { throw Error("Hide removes the current brief", { cause: err }); });
        await p.reload();
        await p.locator(".home-title").waitFor();
        assert.equal(await region.count(), 0, `${engineName} ${spec.name} Hide persists after reload`);
        console.log(`${engineName}: ${spec.name} passed`);
      } finally {
        await ctx.close();
      }
    }

    const archiveStatus = await page.evaluate(async (id) => {
      const response = await fetch(`/api/threads/${id}/archive`, { method: "POST", headers: { "x-peers": "1" } });
      return response.status;
    }, after.brief.thread_id);
    assert.equal(archiveStatus, 200, "The owner can archive today's completed brief");
    const archived = await desktop.newPage();
    archived.setDefaultTimeout(8000);
    try {
      await archived.goto(url(fixture.origin, views[0]));
      await archived.getByRole("button", { name: "Ask about this" }).click();
      await waitForAsync(archived, async () => {
        const s = (await import("/web/state.ts")).store.get();
        return s.threadsBot === s.botId && s.conversation && s.threadId === s.conversation.thread.id;
      }, undefined, `the archived brief's conversation and chat list to load in ${engineName}`, 8000);
      const opened = await archived.evaluate(async () => (await import("/web/state.ts")).store.get().conversation.thread);
      assert.deepEqual([opened.id, opened.archived], [after.brief.thread_id, true], "Ask about this keeps the archived brief open after the chat list loads");
    } finally {
      await archived.close();
    }
    await checkRollover(browser, fixture, cookies, page);
    console.log(`${engineName}: midnight removes the brief in place and Hide expires the next day`);
    await toggle.click();
    await brief.waitFor({ state: "hidden" }).catch((err) => { throw Error("Switching off removes the brief", { cause: err }); });
    assert.equal((await today(page)).brief, undefined);
    console.log(`${engineName}: ${views.length} positions passed the brief journey and 44 × 44 hit tests`);
    if (engineName === "chromium") {
      const messages = await fixture.app.conversations.messages(after.brief.thread_id);
      console.log(`Demo prompt\n${messages[0].text}`);
      const exactPrompt = process.env.PEERS_BRIEF_PROMPT;
      if (exactPrompt) {
        const raw = await fixture.app.engine.messages(after.brief.thread_id);
        writeFileSync(exactPrompt, raw[0].text + "\n");
      }
    }
    await desktop.close();
  } catch (err) {
    if (timedOut) throw Error(`${engineName} morning brief did not finish within 120 s`, { cause: err });
    throw err;
  } finally {
    clearTimeout(watchdog);
    await browser?.close();
    await fixture?.close();
  }
}

async function offScreens(browser, source) {
  const fixture = await setup(source);
  const screenshots = new Map();
  try {
    const main = await newContext(browser, views[0], undefined, true);
    const owner = await main.newPage();
    await owner.goto(`${fixture.origin}/?pair=${fixture.server.createPairingCode()}`);
    await owner.locator(".home-title").waitFor();
    const cookies = await main.cookies();
    await main.close();
    const snap = async (page, label, ready) => {
      await page.locator(ready).first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      screenshots.set(label, await page.screenshot({ animations: "disabled" }));
    };
    for (const spec of views) {
      const ctx = await newContext(browser, spec, cookies, true);
      try {
        const p = await ctx.newPage();
        await p.goto(url(fixture.origin, spec));
        await snap(p, `${spec.name} Home`, ".home-needs .req-row");
        if (spec.name.startsWith("desktop") || spec.name === "phone") {
          await p.goto(url(fixture.origin, spec, "tasks"));
          await snap(p, `${spec.name} Tasks`, ".task-row");
          await p.goto(url(fixture.origin, spec, "p/Projects/Website%20Relaunch/Launch%20plan.md"));
          await snap(p, `${spec.name} note`, ".page-body");
        }
        if (spec.name === "phone") {
          await p.goto(url(fixture.origin, spec));
          await p.getByRole("button", { name: "Team", exact: true }).click();
          await snap(p, "phone Team", ".agent-row");
          await p.getByRole("button", { name: "Files", exact: true }).click();
          await snap(p, "phone Files", ".tree-row");
        }
      } finally {
        await ctx.close();
      }
    }
    return screenshots;
  } finally {
    await fixture.close();
  }
}

async function compareOff(pw, ref, engines) {
  const archive = mkdtempSync(join(tmpdir(), "peers-m1-base-"));
  let browser;
  try {
    const tree = join(archive, "source.tar");
    execFileSync("git", ["archive", `--output=${tree}`, ref], { cwd: ROOT });
    execFileSync("tar", ["-xf", tree, "-C", archive]);
    symlinkSync(join(ROOT, "node_modules"), join(archive, "node_modules"));
    for (const engine of engines) {
      browser = await pw[engine].launch(engine === "chromium" ? {
        args: ["--disable-gpu", "--disable-lcd-text", "--disable-font-subpixel-positioning"],
      } : {});
      const before = await offScreens(browser, archive);
      const after = await offScreens(browser, ROOT);
      const page = await browser.newPage();
      let total = 0;
      let changed = 0;
      for (const [name, previous] of before) {
        const current = after.get(name);
        const result = await page.evaluate(async ([a, b]) => {
          const raster = async (src) => {
            const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${src}`)).blob());
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
            const ctx = canvas.getContext("2d");
            ctx.drawImage(bitmap, 0, 0);
            return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
          };
          const [left, right] = await Promise.all([raster(a), raster(b)]);
          if (left.length !== right.length) throw Error("different screenshot dimensions");
          let pixels = 0;
          for (let i = 0; i < left.length; i += 4) {
            if (left[i] !== right[i] || left[i + 1] !== right[i + 1] || left[i + 2] !== right[i + 2] || left[i + 3] !== right[i + 3]) pixels++;
          }
          return { changed: pixels, total: left.length / 4 };
        }, [previous.toString("base64"), current.toString("base64")]);
        total += result.total;
        changed += result.changed;
        console.log(`${engine} ${name}: ${result.changed} of ${result.total} pixels differ`);
      }
      assert.equal(changed, 0, `${engine} off comparison against ${ref} (${before.size} screens, ${changed} of ${total} pixels differ)`);
      console.log(`${engine} off comparison against ${ref}: ${before.size} screens, ${changed} of ${total} pixels differ`);
      await browser.close();
      browser = undefined;
    }
  } finally {
    await browser?.close();
    rmSync(archive, { recursive: true, force: true });
  }
}

const ENGINES = ["chromium", "webkit"];

export async function runMorningBriefJourney(pw = loadPlaywright(), stage = (_name, run) => run()) {
  for (const engine of ENGINES) await stage(`Morning brief in ${engine}`, () => journey(pw, engine));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === "--compare") {
    if (!process.argv[3]) throw new Error("Usage: node scripts/morning-brief-check.mjs --compare <base commit> [engine]");
    await compareOff(loadPlaywright(), process.argv[3], process.argv[4] ? [process.argv[4]] : ENGINES);
  } else await runMorningBriefJourney();
}
