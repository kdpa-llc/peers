#!/usr/bin/env node
/**
 * Review screenshots for the Peers redesign (TASKS.md / T0.1).
 * Starts a scripted server on a temporary copy of the demo vault, pairs desktop and phone
 * Chromium contexts, and captures every review screen in day and night themes.
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/shots.mjs --out .e2e-shots/t0.1
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/shots.mjs --out .e2e-shots/stress --stress
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Holds demo agents in fixed states so screenshots show every pose (task T0.3, A5).
const DEMO_STATES = "Projects/Kitchen Renovation=working;Projects/Q1 Tax Filing=waiting;Areas/Finances=replied;Projects/Website Relaunch=asks";

const STRESS_PROJECTS = [
  "Autumn Workshop Series",
  "Bicycle Shed Roof Repair",
  "Community Seed Library Catalogue and Exchange Planning",
  "Ceramic Glaze Tests",
  "Front Porch Lighting",
  "Home Backup Strategy",
  "Neighborhood Tool Lending Shed Renovation and Inventory",
  "Podcast Mic Setup",
  "Rainwater Barrel Plan",
  "Sourdough Starter Log",
  "Winter Trail Map Archive",
  "Wooden Bookshelf Build",
];

const STRESS_AREAS = [
  "Cooking",
  "Cycling",
  "Equipment Maintenance",
  "Gardening",
  "Household Planning and Seasonal Maintenance Schedule",
  "Music Practice",
  "Photography",
  "Reading",
];

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const OUT = resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : join(ROOT, ".e2e-shots/shots"));
const STRESS = args.includes("--stress");

let pw;
for (const base of [process.env.PEERS_PLAYWRIGHT, ROOT].filter(Boolean)) {
  try { pw = createRequire(join(base, "noop.js"))("playwright-core"); break; } catch { /* next */ }
}
if (!pw) {
  console.error("playwright-core not found. Install it and set PEERS_PLAYWRIGHT to its folder.");
  process.exit(2);
}

mkdirSync(OUT, { recursive: true });

const work = mkdtempSync(join(tmpdir(), "peers-shots-"));
const vault = join(work, "vault");
const state = join(work, "state");
cpSync(join(ROOT, "examples", "vault"), vault, { recursive: true });

if (STRESS) {
  for (const name of STRESS_PROJECTS) {
    const dir = join(vault, "Projects", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Overview.md"), `# ${name}\n\nWorking notes and open questions for ${name}.\n`);
  }
  for (const name of STRESS_AREAS) {
    const dir = join(vault, "Areas", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Overview.md"), `# ${name}\n\nOngoing notes and routines for ${name}.\n`);
  }
}

const port = 5300 + Math.floor(Math.random() * 301);
const cli = ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli", "main.ts")];
const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: DEMO_STATES },
});
let log = "";
server.stdout.on("data", (d) => { log += d; });
server.stderr.on("data", (d) => { log += d; });

function pairingCode() {
  const r = spawnSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], { cwd: ROOT, encoding: "utf8" });
  const m = /Pairing code: (\w{6})/.exec(r.stdout);
  if (!m) throw new Error(`could not mint a pairing code: ${r.stdout}${r.stderr}`);
  return m[1];
}

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    const m = /\?pair=(\w{6})/.exec(log);
    if (m) return `http://127.0.0.1:${port}/?pair=${m[1]}`;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${log}`);
}

/** Wait (up to 3 s) until running, finite animations have finished: screenshots show settled frames. */
async function settled(page) {
  const stuck = await page.evaluate(async () => {
    const running = () => document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity);
    const all = running();
    const timeout = new Promise((done) => setTimeout(() => done(false), 3000));
    const ok = await Promise.race([Promise.all(all.map((a) => a.finished.catch(() => {}))).then(() => true), timeout]);
    return ok ? null : running().map((a) => `${a.animationName || a.transitionProperty} on .${String(a.effect?.target?.className ?? "?").split(" ").join(".")}`);
  });
  if (stuck?.length) console.log(`  (still animating after 3 s: ${stuck.join("; ")})`);
}

async function fetchWebsiteBot(page) {
  return page.evaluate(async () => {
    const r = await fetch("/api/state");
    if (!r.ok) throw new Error(`/api/state returned ${r.status}`);
    const data = await r.json();
    const bot = (data.bots ?? []).find((b) => b.path === "Projects/Website Relaunch");
    if (!bot) throw new Error("Website Relaunch agent not found in /api/state");
    const tr = await fetch(`/api/bots/${encodeURIComponent(bot.id)}/threads`);
    const threads = tr.ok ? ((await tr.json()).threads ?? []) : [];
    return { id: bot.id, hasThreads: threads.length > 0 };
  });
}

// ------------------------------------------------------------------ screen navigation helpers

const baseUrl = `http://127.0.0.1:${port}`;
const PAGE_HASH = "#/p/Projects/Website%20Relaunch/Launch%20plan.md";
const SPACE_PROJECT_HASH = "#/p/Projects/Website%20Relaunch/Space/index.html";
const SPACE_AREA_HASH = "#/p/Areas/Finances/Space/index.html";

async function reachHome(page) {
  await page.goto(`${baseUrl}/#/today`);
  if (await page.locator(".tabbar").isVisible()) {
    await page.locator(".tabbar button", { hasText: "Home" }).click();
  }
  await page.waitForSelector(".today h1.home-title");
  await page.waitForFunction(() => {
    const t = document.querySelector(".today h1.home-title")?.textContent?.trim();
    return Boolean(t && t !== "Catching up…");
  });
}

async function reachPage(page, ctx) {
  await page.goto(`${baseUrl}/${PAGE_HASH}`);
  await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
  await page.waitForSelector(".page-body .md-block");
  await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Website Relaunch"));
  if (ctx.hasThreads) {
    await page.waitForSelector(".bot-pane .thread .msg", { state: "attached" });
  }
}

async function reachSource(page, ctx) {
  await reachPage(page, ctx);
  await page.locator(".src-btn").click();
  await page.waitForSelector("pre.source");
}

async function reachAgentSettings(page, ctx) {
  await page.goto(`${baseUrl}/#/bot/${encodeURIComponent(ctx.websiteBotId)}`);
  await page.waitForSelector(".bot-settings #bot-setup");
  await page.waitForSelector(".bot-settings #bot-memory");
}

async function reachSettings(page) {
  await page.goto(`${baseUrl}/#/settings`);
  await page.waitForSelector(".settings h1");
  await page.waitForSelector(".settings .device");
}

async function reachTasks(page) {
  await page.goto(`${baseUrl}/#/tasks`);
  await page.waitForSelector(".tasks-view h1");
  await page.waitForSelector(".tasks-view .task-row");
}

async function reachPalette(page) {
  await page.keyboard.press("Meta+k");
  await page.waitForSelector(".palette .cb-input");
  await page.keyboard.type("plan");
  await page.waitForSelector(".palette .item.active");
  await page.waitForTimeout(300);
}

async function reachAgents(page) {
  await page.goto(`${baseUrl}/#/today`);
  await page.locator(".tabbar button", { hasText: "Team" }).click();
  await page.waitForSelector(".tree-pane .agent-row");
}

async function reachFiles(page) {
  await page.goto(`${baseUrl}/#/today`);
  await page.locator(".tabbar button", { hasText: "Files" }).click();
  await page.waitForSelector(".tree-pane .tree-row");
}

async function reachMark(page, ctx) {
  await reachPage(page, ctx);
  await page.locator(".dock .comment-btn").click();
  await page.waitForSelector(".dock.is-active");
}

async function reachChat(page, ctx) {
  await reachPage(page, ctx);
  await page.locator(".page-head [aria-label='More']").click();
  await page.locator(".menu button", { hasText: "Chat with" }).click();
  await page.waitForSelector(".bot-pane .thread");
  if (ctx.hasThreads) {
    await page.waitForSelector(".bot-pane .thread .msg", { state: "attached" });
  }
}

async function ensureCompanionOpen(page) {
  const open = await page.evaluate(() => document.getElementById("app")?.classList.contains("companion-open") ?? false);
  if (open) return;
  const dock = page.locator(".companion-dock");
  if (await dock.isVisible()) await dock.click();
  else await page.keyboard.press("Meta+j");
  await page.waitForSelector("#app.companion-open .bot-pane");
}

async function ensureCompanionClosed(page) {
  const open = await page.evaluate(() => document.getElementById("app")?.classList.contains("companion-open") ?? false);
  if (!open) return;
  await page.locator(".bot-pane .companion-close-btn:visible").first().click();
  await page.waitForSelector("#app:not(.companion-open)");
}

async function setPanelPinned(page, pinned) {
  const isPinned = await page.evaluate(() => document.getElementById("app")?.classList.contains("panel-pinned") ?? false);
  if (isPinned === pinned) return;
  if (pinned) {
    const isPeek = await page.evaluate(() => document.getElementById("app")?.classList.contains("panel-peek") ?? false);
    if (!isPeek) {
      await page.locator(".app-rail .ar-toggle").click();
      await page.waitForSelector("#app.panel-peek");
    }
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app.panel-pinned");
  } else {
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");
  }
}

async function dismissChatSheet(page) {
  const btn = page.locator(".bot-pane [aria-label='Close chat']:visible, .pane-bar-back:visible").first();
  if (await btn.count()) {
    await btn.click();
    await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen !== "chat");
    await settled(page);
  }
}

async function reachSpace(page, hash, heading) {
  await page.goto(`${baseUrl}/${hash}`);
  await dismissChatSheet(page);
  await page.waitForSelector(".app-view .app-frame");
  await page.waitForSelector(".level-seg button[data-level='sources'] .count");
  const frame = page.frameLocator(".app-frame");
  await frame.locator(".pk-title", { hasText: heading }).waitFor({ timeout: 10000 });
  await frame.locator("[data-card]").first().waitFor({ timeout: 10000 });
}

async function reachSources(page, ctx) {
  await page.goto(`${baseUrl}/#/sources/${encodeURIComponent(ctx.websiteBotId)}`);
  await page.waitForSelector(".sources-view h1");
  await page.waitForSelector(".sources-view .source-row");
}

async function reachTrail(page) {
  await reachSpace(page, SPACE_PROJECT_HASH, "Relaunch on March 14");
  const frame = page.frameLocator(".app-frame");
  await frame.locator("[data-card='timeline'] .pk-from").click();
  await page.waitForSelector(".trail .trail-head h2");
  await page.waitForSelector(".trail .lvl button.lvl-item >> text=Kickoff notes");
}

async function reachCommentPopover(page) {
  await reachSpace(page, SPACE_PROJECT_HASH, "Relaunch on March 14");
  await page.waitForSelector("header.page-head .comment-btn");
  await page.locator("header.page-head .comment-btn").click();
  const frame = page.frameLocator(".app-frame");
  await frame.locator("[data-card='timeline']").click();
  await page.waitForSelector(".comment-pop textarea");
  await page.fill(".comment-pop textarea", "Show dates as weeks instead of days.");
}

let seededSpaceComment = false;
async function reachCommentsTab(page, phone) {
  await reachSpace(page, SPACE_PROJECT_HASH, "Relaunch on March 14");
  if (!seededSpaceComment) {
    await page.waitForSelector("header.page-head .comment-btn");
    await page.locator("header.page-head .comment-btn").click();
    const frame = page.frameLocator(".app-frame");
    await frame.locator("[data-card='timeline']").click();
    await page.waitForSelector(".comment-pop textarea");
    await page.fill(".comment-pop textarea", "Show dates as weeks instead of days.");
    await page.locator(".comment-pop button", { hasText: "Send" }).click();
    await page.waitForSelector(".comment-pop", { state: "detached" });
    seededSpaceComment = true;
  }
  if (phone) {
    await page.locator(".page-head").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Comments(?: \(|$)/ }).click();
  } else {
    await ensureCompanionOpen(page);
    await page.locator(".pane-tabs button[data-pane-tab='comments']").click();
  }
  await page.getByRole("button", { name: "All", exact: true }).click();
  await page.waitForSelector(".comments-list .comment-row .comment-state >> text=Applied", { timeout: 10000 });
}

// ------------------------------------------------------------------ capture runner

let failed = 0;

async function capture(page, file, fn, cleanup, opts = {}) {
  try {
    await fn();
    await settled(page);
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(OUT, file), ...opts });
    console.log(`ok ${file}`);
  } catch (err) {
    failed += 1;
    const msg = (err instanceof Error ? err.message : String(err)).split("\n")[0];
    console.log(`FAILED ${file}: ${msg}`);
  } finally {
    if (cleanup) await cleanup().catch(() => {});
  }
}

async function runDesktop(page, theme, ctx) {
  await capture(page, `desktop-tasks-${theme}.png`, () => reachTasks(page));
  await capture(page, `desktop-page-${theme}.png`, () => reachPage(page, ctx));
  await capture(page, `space-project-${theme}.png`, () => reachSpace(page, SPACE_PROJECT_HASH, "Relaunch on March 14"));
  await capture(page, `desktop-trail-${theme}.png`, () => reachTrail(page), () => page.keyboard.press("Escape"));
  await capture(page, `desktop-comment-popover-${theme}.png`, () => reachCommentPopover(page), () => page.keyboard.press("Escape"));
  await capture(page, `space-area-${theme}.png`, () => reachSpace(page, SPACE_AREA_HASH, "November finances"));
  await capture(page, `desktop-sources-${theme}.png`, () => reachSources(page, ctx));
  await capture(
    page,
    `desktop-model-${theme}.png`,
    async () => {
      await reachPage(page, ctx);
      await ensureCompanionOpen(page);
      await page.waitForSelector(".model-chip");
      await page.locator(".model-chip").click();
      await page.waitForSelector(".model-pop");
    },
    () => page.keyboard.press("Escape"),
  );
  await capture(page, `desktop-source-${theme}.png`, () => reachSource(page, ctx), () => page.locator(".src-btn").click());
  await capture(page, `desktop-agent-settings-${theme}.png`, () => reachAgentSettings(page, ctx));
  await capture(page, `desktop-settings-${theme}.png`, () => reachSettings(page));
  await capture(
    page,
    `desktop-palette-${theme}.png`,
    () => reachPalette(page),
    () => page.keyboard.press("Escape"),
  );
}

async function runPhone(page, theme, ctx) {
  await capture(page, `phone-tasks-${theme}.png`, () => reachTasks(page));
  await capture(page, `phone-page-${theme}.png`, () => reachPage(page, ctx));
  await capture(page, `phone-space-${theme}.png`, () => reachSpace(page, SPACE_PROJECT_HASH, "Relaunch on March 14"));
  await capture(page, `phone-trail-${theme}.png`, () => reachTrail(page), async () => {
    await page.keyboard.press("Escape");
    await dismissChatSheet(page);
  });
  await capture(page, `phone-comment-popover-${theme}.png`, () => reachCommentPopover(page), () => page.keyboard.press("Escape"));
  await capture(page, `phone-sources-${theme}.png`, () => reachSources(page, ctx));
  await capture(page, `phone-mark-${theme}.png`, () => reachMark(page, ctx), () => page.locator(".dock [aria-label='Stop commenting']").click());
  await capture(page, `phone-agent-settings-${theme}.png`, () => reachAgentSettings(page, ctx));
  await capture(page, `phone-settings-${theme}.png`, () => reachSettings(page));
  await capture(page, `phone-agents-${theme}.png`, () => reachAgents(page));
  await capture(page, `phone-files-${theme}.png`, () => reachFiles(page));
  await capture(page, `phone-chat-${theme}.png`, () => reachChat(page, ctx));
  await capture(
    page,
    `phone-model-${theme}.png`,
    async () => {
      if (!(await page.locator(".bot-pane .model-chip").isVisible())) await reachChat(page, ctx);
      await page.waitForSelector(".model-chip");
      await page.locator(".model-chip").click();
      await page.waitForSelector(".model-pop");
    },
    () => page.keyboard.press("Escape"),
  );
}

async function setTheme(page, theme) {
  await page.evaluate((t) => { localStorage["peers.theme"] = t; }, theme);
  await page.reload();
  await page.waitForSelector("#app");
  await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
}

async function switchToNight(page) {
  await setTheme(page, "night");
}

function printComparisonTable() {
  console.log("");
  console.log("| Files | Picture in `docs/design/redesign/mockups/soft-crew/` |");
  console.log("| --- | --- |");
  console.log("| `desktop-home-day.png`, `desktop-home-night.png` | `desktop-home.jpg`, `desktop-home-night.jpg` |");
  console.log("| `desktop-page-day.png` | `desktop-space.jpg` (the agent's page with its chat) |");
  console.log("| `phone-home-day.png`, `phone-home-night.png` | `phone-home.jpg`, `phone-home-night.jpg` |");
  console.log("| `phone-agents-day.png` | `phone-team.jpg` |");
  console.log("| `phone-chat-day.png` | `phone-chat.jpg` |");
}

let browser;
try {
  const pairUrl = await waitForServer();
  browser = await pw.chromium.launch();

  // Desktop
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: "light",
  });
  const desktop = await desktopCtx.newPage();
  await desktop.goto(pairUrl);
  await desktop.waitForSelector("#app");
  const botInfo = await fetchWebsiteBot(desktop);
  const ctx = { websiteBotId: botInfo.id, hasThreads: botInfo.hasThreads };

  // Phone (paired before desktop visits pages/chats so all Home shots capture the full 3-ask state)
  const phoneCtx = await browser.newContext({
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
  });
  const phone = await phoneCtx.newPage();
  const phoneCode = pairingCode();
  await phone.goto(`${baseUrl}/?pair=${phoneCode}`);
  await phone.waitForSelector("#app");
  await phone.waitForSelector(".tabbar");

  // Capture all Home shots (desktop & phone, day & night) before visiting pages/chats that mark threads read.
  await capture(desktop, "desktop-home-day.png", () => reachHome(desktop));
  await capture(
    desktop,
    "l1-home-rail-day.png",
    async () => {
      await reachHome(desktop);
      await setPanelPinned(desktop, false);
    },
    () => setPanelPinned(desktop, true),
  );
  await switchToNight(desktop);
  await capture(desktop, "desktop-home-night.png", () => reachHome(desktop));
  await setTheme(desktop, "day");

  await capture(phone, "phone-home-day.png", () => reachHome(phone));
  await switchToNight(phone);
  await capture(phone, "phone-home-night.png", () => reachHome(phone));
  await setTheme(phone, "day");

  // L1 review screenshots (L1-shell.md Step 12): notes with companion (day), space pinned with dock (night), tablet page (1024x768).
  await capture(
    desktop,
    "l1-notes-companion-day.png",
    async () => {
      await reachPage(desktop, ctx);
      await setPanelPinned(desktop, false);
      await ensureCompanionOpen(desktop);
    },
    () => setPanelPinned(desktop, true),
  );
  await switchToNight(desktop);
  await capture(
    desktop,
    "l1-space-pinned-dock-night.png",
    async () => {
      await reachSpace(desktop, SPACE_PROJECT_HASH, "Relaunch on March 14");
      await setPanelPinned(desktop, true);
      await ensureCompanionClosed(desktop);
      await desktop.waitForSelector("#app.panel-pinned.has-dock .companion-dock");
    },
  );
  await setTheme(desktop, "day");
  await desktop.evaluate(() => { localStorage.removeItem("peers.treeMode"); });

  const tablet = await desktopCtx.newPage();
  await tablet.setViewportSize({ width: 1024, height: 768 });
  await capture(
    tablet,
    "l1-tablet-page-day.png",
    async () => {
      await reachPage(tablet, ctx);
      await ensureCompanionClosed(tablet);
      await tablet.waitForSelector("#app:not(.panel-pinned).has-dock .companion-dock");
    },
  );
  await tablet.close();

  await runDesktop(desktop, "day", ctx);
  await switchToNight(desktop);
  await runDesktop(desktop, "night", ctx);
  await capture(
    desktop,
    "crew-sheet-day.png",
    async () => {
      await desktop.goto(`${baseUrl}/web/crew/sheet.html`, { waitUntil: "networkidle" });
      await desktop.waitForSelector(".crew");
    },
    undefined,
    { fullPage: true },
  );
  await capture(
    desktop,
    "crew-sheet-night.png",
    async () => {
      await desktop.goto(`${baseUrl}/web/crew/sheet-night.html`, { waitUntil: "networkidle" });
      await desktop.waitForSelector(".crew");
    },
    undefined,
    { fullPage: true },
  );

  await runPhone(phone, "day", ctx);
  await switchToNight(phone);
  await runPhone(phone, "night", ctx);

  // Comments tab screenshots run after the read-only screens so sending a real comment does not alter Home counts.
  await desktop.goto(`${baseUrl}/#/today`);
  await setTheme(desktop, "day");
  await capture(desktop, "desktop-comments-tab-day.png", () => reachCommentsTab(desktop, false));
  await setTheme(desktop, "night");
  await capture(desktop, "desktop-comments-tab-night.png", () => reachCommentsTab(desktop, false));
  await setTheme(phone, "day");
  await capture(phone, "phone-comments-tab-day.png", () => reachCommentsTab(phone, true));
  await setTheme(phone, "night");
  await capture(phone, "phone-comments-tab-night.png", () => reachCommentsTab(phone, true));

  await desktopCtx.close();
  await phoneCtx.close();

  printComparisonTable();
  if (failed > 0) process.exitCode = 1;
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => server.once("exit", r)),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  }
  try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
}
