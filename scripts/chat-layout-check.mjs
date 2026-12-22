#!/usr/bin/env node
// L5c: compare chat panes or pages with chat closed, with no pixel or box tolerance.
// PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/chat-layout-check.mjs [--pages] [base-ref] [target-ref]
// The target defaults to the current checkout. Each server gets a disposable demo vault.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForAsync } from "./wait-for-async.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const pages = process.argv.includes("--pages");
const [baseRef, targetRef] = process.argv.slice(2).filter((arg) => arg !== "--pages");
if (!baseRef) throw new Error("Usage: node scripts/chat-layout-check.mjs [--pages] <base commit> [target commit]");
const { webkit } = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "package.json"))("playwright-core");
const work = mkdtempSync(join(tmpdir(), "peers-chat-layout-"));
const fixed = new Date("2026-12-02T22:00:00Z");
const clockModule = join(work, "clock.mjs");
const pane = ".bot-pane";
const textarea = `${pane} .composer textarea`;
const health = "Areas/Health/Weekly review.md";
const launch = "Projects/Website Relaunch/Launch plan.md";
const space = "Projects/Website Relaunch/Space/index.html";
const cover = (bottom, angle) => ({ safe: { top: 0, right: 84, bottom, left: 0 }, standalone: true, angle });
const positions = [
  { name: "desktop pinned", width: 1440, height: 900, pinned: true },
  { name: "desktop dock", width: 1440, height: 900, pinned: false },
  { name: "tablet", width: 1000, height: 800, touch: true },
  { name: "tablet 820", width: 820, height: 1180, touch: true },
  { name: "installed upright", width: 466, height: 678, touch: true, env: cover(34, 0) },
  { name: "installed sideways", width: 678, height: 466, touch: true, env: cover(21, 90) },
  { name: "open upright", width: 669, height: 867, touch: true },
  { name: "open sideways", width: 951, height: 620, touch: true },
  { name: "book", width: 951, height: 620, touch: true, env: {
    segments: [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }],
  } },
  { name: "laptop", width: 669, height: 867, touch: true, env: {
    segments: [{ left: 0, top: 0, width: 669, height: 424 }, { left: 0, top: 444, width: 669, height: 423 }],
  } },
];
const phones = [
  { name: "phone 320", width: 320, height: 700, touch: true, phone: true },
  { name: "phone 393", width: 393, height: 852, touch: true, phone: true },
  { name: "Safari upright", width: 382, height: 618, touch: true, phone: true },
  { name: "Safari sideways", width: 594, height: 406, touch: true, phone: true },
];

function checkout(ref, label) {
  const dir = join(work, label);
  mkdirSync(dir);
  const archive = join(work, `${label}.tar`);
  execFileSync("git", ["archive", "-o", archive, ref, "src", "web", "examples", "docs/specs", "package.json"], { cwd: root });
  execFileSync("tar", ["-xf", archive, "-C", dir]);
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  return dir;
}

async function freePort() {
  const sock = createServer();
  sock.listen(0, "127.0.0.1");
  await once(sock, "listening");
  const { port } = sock.address();
  await new Promise((resolve) => sock.close(resolve));
  return port;
}

const servers = [];
async function start(dir, label) {
  const vault = join(work, `${label}-run`, "vault");
  const state = join(work, `${label}-run`, "state");
  cpSync(join(dir, "examples", "vault"), vault, { recursive: true });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const cli = ["--import", clockModule, "--no-warnings", join(dir, "src", "cli", "main.ts")];
  const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--no-watch", "--port", String(port), "--state-dir", state], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TZ: "UTC", USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: "Areas/Health=asks" },
  });
  const exited = once(server, "close");
  servers.push({ server, exited });
  let log = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => { log += chunk; });
  for (let i = 0; i < 200 && !/\?pair=\w{6}/.test(log); i++) {
    if (server.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!/\?pair=\w{6}/.test(log)) throw new Error(`${label} demo server did not start`);
  return {
    origin,
    pair() {
      const result = execFileSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], {
        cwd: dir, encoding: "utf8", env: { ...process.env, TZ: "UTC", USER: "sam" },
      });
      const code = /Pairing code: (\w{6})/.exec(result)?.[1];
      if (!code) throw new Error(`Could not pair ${label} demo server`);
      return `${origin}/?pair=${code}`;
    },
  };
}

function emulateDuo(env) {
  if (env.safe) {
    const computed = window.getComputedStyle;
    window.getComputedStyle = (el, ...args) => {
      const style = computed.call(window, el, ...args);
      if (!(el instanceof HTMLElement) || !el.style.cssText.includes("safe-area-inset")) return style;
      const padding = { paddingTop: env.safe.top, paddingRight: env.safe.right, paddingBottom: env.safe.bottom, paddingLeft: env.safe.left };
      return new Proxy(style, {
        get(target, prop) {
          if (Object.hasOwn(padding, prop)) return `${padding[prop]}px`;
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    Object.defineProperty(navigator, "standalone", { value: env.standalone });
    Object.defineProperty(screen, "orientation", { value: { angle: env.angle, addEventListener() {}, removeEventListener() {} } });
  }
  if (env.segments) {
    Object.defineProperty(window, "viewport", { value: { segments: env.segments } });
    Object.defineProperty(navigator, "devicePosture", { value: { type: "folded", addEventListener() {}, removeEventListener() {} } });
  }
}

async function pair(page, server) {
  await page.goto(server.pair());
  // The rail badges and conversation state must come from loaded data on both sides.
  await waitForAsync(page, async () => {
    const { store } = await import("/web/state.ts");
    return Boolean(store.get().today && store.get().threadsBot);
  }, undefined, "Home data and the selected agent’s conversations to load");
}

async function capture(page, server, pos) {
  await pair(page, server);
  const result = [];
  const open = async (path, comments = false) => {
    await page.goto(`${server.origin}/#/p/${encodeURI(path)}`);
    await waitForAsync(page, async (wanted) => (await import("/web/state.ts")).store.get().page?.path === wanted, path, `the page ${path} to load`);
    if (comments) await page.frameLocator(".app-frame").locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor();
    await page.evaluate(async ({ pinned, comments }) => {
      const s = await import("/web/state.ts");
      if (pinned !== undefined) s.store.set({ companionPinned: pinned });
      s.store.set({ paneTab: comments ? "comments" : "chat", trail: null, trailData: null });
      s.showChat();
    }, { pinned: pos.pinned, comments });
    await page.locator(comments ? `${pane} .comment-row` : textarea).first().waitFor();
    if (await page.locator(pane).getAttribute("data-chat-form") === "phone") {
      throw new Error(`${pos.name}: expected the shared companion form`);
    }
  };

  const snap = async (name) => result.push(await snapshot(page, name));

  // Start from the request thread so both builds have the same saved conversation to return to.
  await open(health);
  const choice = page.locator(".bot-pane .quick-replies button").first();
  await choice.waitFor();
  const switchAndReturn = () => page.evaluate(async () => {
    const s = await import("/web/state.ts");
    const { botId, threadId } = s.store.get();
    s.newConversation();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    s.openThread(botId, threadId);
    await s.loadConversation(threadId);
  });
  await snap("request");
  await switchAndReturn();
  await choice.waitFor();
  await snap("request after switch");

  const draft = "A draft for the layout check\nSecond line";
  await page.locator(textarea).fill(draft);
  await snap("draft");
  await switchAndReturn();
  await choice.waitFor();
  const restored = await page.locator(textarea).inputValue();
  if (restored !== draft) throw new Error(`${pos.name}: wrong draft after switching: ${JSON.stringify(restored)}`);
  await snap("draft after switch");

  await open(space, true);
  await snap("comments");
  return result;
}

async function snapshot(page, name) {
  // Let navigation finish moving focus and then reset it and the scroll positions.
  await page.waitForTimeout(300);
  const box = await page.evaluate(async (sel) => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    document.activeElement?.blur();
    for (const el of document.querySelectorAll("*")) {
      if (el.scrollTop || el.scrollLeft) el.scrollTo({ top: 0, left: 0, behavior: "instant" });
    }
    const thread = document.querySelector(".bot-pane .thread");
    if (thread) thread.scrollTop = thread.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const input = document.querySelector(sel);
    const rect = input?.getBoundingClientRect();
    return rect ? [rect.x, rect.y, rect.width, rect.height] : null;
  }, textarea);
  // Require two identical frames from WebKit after resetting scroll.
  let previous;
  for (let i = 0; i < 8; i++) {
    const png = await page.screenshot({ animations: "disabled" });
    if (previous?.equals(png)) {
      return { name, box, png };
    }
    previous = png;
  }
  throw new Error(`${name}: screenshot did not settle`);
}

async function capturePages(page, server, pos) {
  await pair(page, server);
  const result = [];
  const snap = async (name) => result.push(await snapshot(page, name));
  const go = (hash) => page.goto(`${server.origin}/${hash}`);
  const openPage = (path) => go(`#/p/${encodeURI(path)}`);
  const stateRoute = /\/api\/bots\/[^/]+\/space$/;
  const annotations = (url) => url.pathname === "/api/annotations"
    && [launch, space].includes(url.searchParams.get("path"));
  let condition = "fresh";
  let commentStatus = "sent";
  const spaceReport = async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    const check = data.check;
    check.ok = condition !== "problems";
    check.problems = check.ok ? [] : [{ kind: "source", card: "timeline", message: "Missing source" }];
    check.cards = check.cards.map((card, i) => ({ ...card, stale: i === 0 && condition === "stale" }));
    await route.fulfill({ response, json: data });
  };
  const notes = (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    return route.fulfill({ json: { notes: [{
      id: "layout-note", path, client_key: "layout-note", tool: "select",
      anchor: path === space ? { card: "timeline", label: "Timeline" } : { lines: [1, 1] },
      instruction: "Check the milestone dates", status: path === space ? commentStatus : "draft",
      created_at: fixed.toISOString(),
    }] } });
  };
  await page.route(stateRoute, spaceReport);
  await page.route(annotations, notes);
  try {
    await snap("home");

    for (condition of ["fresh", "stale", "problems"]) {
      const report = page.waitForResponse((r) => stateRoute.test(new URL(r.url()).pathname));
      await openPage(space);
      if (condition !== "fresh") await page.reload();
      await report;
      await page.frameLocator(".app-frame").locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor();
      const state = page.locator(".space-state").filter({
        hasText: condition === "stale" ? /to update|stale/i : condition === "problems" ? /problem/i : /fresh/i,
      });
      // Sideways cover and some narrow headers put state in More.
      if (!["Safari sideways", "installed sideways"].includes(pos.name)) await state.first().waitFor({ state: "attached" });
      await snap(`space ${condition}`);
      if (condition === "fresh" && pos.phone) {
        const more = page.locator("header.page-head").getByRole("button", { name: "More", exact: true });
        await more.click();
        await page.getByRole("menu").waitFor();
        await snap("More with open comment");
        await page.keyboard.press("Escape");
        await page.locator(".dock .comment-btn, .dock .dock-comment").click();
        await page.locator(".dock.is-active .dock-open-comments, .dock.commenting .dock-open-comments").waitFor();
        await snap("dock commenting");
      }
    }

    if (pos.phone) {
      condition = "fresh";
      commentStatus = "applied";
      await page.reload();
      await page.frameLocator(".app-frame").locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor();
      await page.locator("header.page-head").getByRole("button", { name: "More", exact: true }).click();
      await page.getByRole("menu").waitFor();
      await snap("More with applied comment");
      await page.keyboard.press("Escape");
    }

    await openPage(launch);
    await page.locator(".page-body .md-block").first().waitFor();
    await snap("note");
    if (pos.phone) {
      await page.locator(".dock .comment-btn, .dock .mark-btn").click();
      await page.locator(".dock.is-active .dock-tools, .dock.marking .dock-mark").waitFor();
      await snap("dock marking");
    }

    const owner = await page.evaluate(async () => (await import("/web/state.ts")).store.get().page.owner);
    await go(`#/sources/${encodeURIComponent(owner)}`);
    await page.locator(".sources-view").waitFor();
    await snap("sources");
    await go("#/settings");
    await page.locator(".settings").waitFor();
    await snap("Settings");
    await go("#/tasks");
    await page.locator(".tasks-view:not(.tasks-skeleton)").waitFor();
    await snap("Tasks");
    return result;
  } finally {
    await page.unroute(stateRoute, spaceReport);
    await page.unroute(annotations, notes);
  }
}

async function differingPixels(page, a, b) {
  if (a.equals(b)) return 0;
  return page.evaluate(async (sources) => {
    const pixels = async (src) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const context = canvas.getContext("2d");
      context.drawImage(img, 0, 0);
      return context.getImageData(0, 0, img.width, img.height).data;
    };
    const [a, b] = await Promise.all(sources.map(pixels));
    if (a.length !== b.length) throw new Error("Screenshot dimensions differ");
    let changed = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) changed++;
    }
    return changed;
  }, [a.toString("base64"), b.toString("base64")]);
}

let browser;
try {
  writeFileSync(clockModule, `
    const time = ${fixed.getTime()};
    globalThis.Date = new Proxy(Date, {
      construct(target, args, newTarget) {
        return Reflect.construct(target, args.length ? args : [time], newTarget);
      },
      get(target, prop, receiver) {
        return prop === "now" ? () => time : Reflect.get(target, prop, receiver);
      },
    });
  `);
  const base = await start(checkout(baseRef, "base"), "base");
  const target = await start(targetRef ? checkout(targetRef, "target") : root, "target");
  browser = await webkit.launch();
  const diffPage = await browser.newPage();
  let failures = 0;
  let views = 0;
  for (const pos of pages ? [...phones, ...positions] : positions) {
    const ctx = await browser.newContext({
      viewport: { width: pos.width, height: pos.height }, isMobile: !!pos.touch, hasTouch: !!pos.touch,
      deviceScaleFactor: 1, timezoneId: "UTC", colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block",
    });
    if (pos.env) await ctx.addInitScript(emulateDuo, pos.env);
    await ctx.clock.setFixedTime(fixed);
    const page = await ctx.newPage();
    if (!pages) await page.route(
      (url) => url.pathname === "/api/annotations" && url.searchParams.get("path") === space,
      (route) => route.fulfill({ json: { notes: [{
        id: "layout-comment", path: space, client_key: "layout-comment", tool: "select",
        anchor: { card: "timeline", label: "Timeline" }, instruction: "Check the milestone dates",
        status: "sent", created_at: fixed.toISOString(),
      }] } }),
    );
    const captureViews = pages ? capturePages : capture;
    const before = await captureViews(page, base, pos);
    const after = await captureViews(page, target, pos);
    await ctx.close();
    for (const [i, a] of before.entries()) {
      const b = after[i];
      const diff = await differingPixels(diffPage, a.png, b.png);
      const differentBoxes = JSON.stringify(a.box) !== JSON.stringify(b.box);
      console.log(`${pos.name} / ${a.name}: ${diff} differing pixels, textarea ${JSON.stringify(a.box)} -> ${JSON.stringify(b.box)}`);
      views++;
      if (diff || differentBoxes) failures++;
    }
  }
  console.log(failures ? `layout: ${failures} of ${views} views differ` : `layout: identical pixels and textarea boxes in ${views} views`);
  process.exitCode = failures ? 1 : 0;
} finally {
  await browser?.close();
  for (const { server } of servers) server.kill("SIGTERM");
  await Promise.all(servers.map(({ exited }) => exited));
  rmSync(work, { recursive: true, force: true });
}
