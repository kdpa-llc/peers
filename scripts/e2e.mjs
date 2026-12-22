#!/usr/bin/env node
/**
 * Browser journey for Peers (TECHNICAL.md §15). Starts a vault server on a temporary
 * copy of the demo vault with the demo engine (no T3, no model), then drives it in desktop
 * Chromium and phone WebKit: Home and capture, Files and Agents views, group filters, source
 * toggle, header marking tools, select and ask, changes marked until looked, Home Review,
 * batch send, model chip, Tasks, conversations and @mention, memory and agent settings, Org
 * pages, folder agent creation, night theme, PDF, search, apps and app servers, spaces (level
 * switch, trail, card comments, give a space, health check, versions, Home spaces), tablet
 * overlay, security checks, and phone tabs, dock, chat, Search and spaces. Fails with a non-zero
 * exit code on the first broken step.
 *
 *   npm run test:e2e                      # needs playwright-core (see below)
 *   PEERS_PLAYWRIGHT=/path/with/node_modules npm run test:e2e
 *   npm run test:e2e -- --shots /tmp/peers-shots
 *   PEERS_E2E_PHONE_SEARCH_ONLY=1 npm run test:e2e   # probe just the WebKit phone search stage
 *
 * Playwright is not a dependency of this repository. Install `playwright-core` (and its
 * browsers) anywhere and point PEERS_PLAYWRIGHT at that folder, or install it here.
 */
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForAsync } from "./wait-for-async.mjs";
import { runMorningBriefJourney } from "./morning-brief-check.mjs";
import { runCommentLayoutJourney } from "./e2e-comment-layout.mjs";
import { runCommentPinsJourney } from "./e2e-comment-pins.mjs";
import { runCommentActionsJourney } from "./e2e-comment-actions.mjs";
import { runCommentJourney } from "./e2e-comments.mjs";
import { runLiveStepsJourney } from "./e2e-live-steps.mjs";
import { runTabletFinishJourney } from "./e2e-tablet-finish.mjs";
import { runPointJourney } from "./e2e-point.mjs";
import { runNeedsJourney } from "./needs-journey.mjs";
import { checkCrewBoot, checkCrewHomeRedraws } from "./crew-journey.mjs";

import { checkDuoSidebarColumn, checkDuoSidebarJourney, openDuoSidebarHome, openDuoSidebars } from "./duo-sidebar.mjs";
import { checkRequestCardJourney } from "./request-card-journey.mjs";

import { checkSheetJourney } from "./sheet-close-check.mjs";
import { checkChatStays } from "./chat-refresh-check.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const searchOnly = process.env.PEERS_E2E_PHONE_SEARCH_ONLY === "1";
const shotsArg = args.indexOf("--shots");
const SHOTS = resolve(shotsArg >= 0 ? args[shotsArg + 1] : join(ROOT, ".e2e-shots"));
mkdirSync(SHOTS, { recursive: true });

let pw;
for (const base of [process.env.PEERS_PLAYWRIGHT, ROOT].filter(Boolean)) {
  try { pw = createRequire(join(base, "noop.js"))("playwright-core"); break; } catch { /* next */ }
}
if (!pw) {
  console.error("playwright-core not found. Install it and set PEERS_PLAYWRIGHT to its folder.");
  process.exit(2);
}

const t0 = Date.now();
if (!searchOnly && !args.some((arg) => arg.endsWith("-only"))) await runTabletFinishJourney(ROOT, pw, SHOTS);
if (!searchOnly && !args.includes("--pins-only") && !args.includes("--comments-only")) await runLiveStepsJourney(pw, SHOTS);
if (args.includes("--live-steps-only")) process.exit(0);
if (!searchOnly || args.includes("--comments-only")) await runCommentActionsJourney(ROOT, pw);
if (!searchOnly) await runCommentPinsJourney(ROOT, pw);
if (args.includes("--pins-only")) process.exit(0);
if (!searchOnly) await runPointJourney(ROOT, pw);
if (!searchOnly || args.includes("--comments-only")) await runCommentJourney(ROOT, pw);
if (!searchOnly || args.includes("--comments-only")) await runCommentLayoutJourney(ROOT, pw);
if (!searchOnly || args.includes("--comments-only")) await (await import("./e2e-space-comments.mjs")).runSpaceCommentsJourney(ROOT, pw);
if (args.includes("--comments-only")) process.exit(0);

const work = mkdtempSync(join(tmpdir(), "peers-e2e-"));
const vault = join(work, "vault");
const state = join(work, "state");
cpSync(join(ROOT, "examples", "vault"), vault, { recursive: true });
// Let the OS bind an available port. The old random range included browser-blocked 5060/5061.
const requestedPort = Number(process.env.PEERS_TEST_PORT ?? 0);
const cli = ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli", "main.ts"), "serve"];
const server = spawn(process.execPath, [...cli, vault, "--scripted", "--port", String(requestedPort), "--state-dir", state], {
  // A fixed owner name, so screenshots never carry the name of whoever runs the journey.
  // App servers run unsandboxed here: bubblewrap exists only in the container (ADR 0007).
  cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: "Projects/Website Relaunch=asks" },
});
const demoServers = new Map([[server, work]]);
let log = "";
server.stdout.on("data", (d) => { log += d; });
server.stderr.on("data", (d) => { log += d; });

const failures = [];
const STAGE_LIMIT_MS = 240_000;
const RUN_LIMIT_MS = 1_200_000;
let step = "";
let stageTimedOut = false;
function ok(cond, what) {
  if (!cond) throw new Error(`${step}: ${what}`);
}
async function stage(name, fn) {
  step = name;
  const started = Date.now();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      stageTimedOut = true;
      reject(new Error(`stage timed out after ${STAGE_LIMIT_MS / 1000} s`));
    }, STAGE_LIMIT_MS);
  });
  try {
    await Promise.race([deadline, fn()]);
    console.log(`  ✔ ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    console.log(`  ✖ ${name}: ${safeDiagnostic(err.message)}`);
    failures.push(name);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function safeDiagnostic(value) {
  return String(value).replace(/(\bpair=|Pairing code:\s*)[A-Za-z0-9_-]+/gi, "$1[redacted]");
}

function pairingCode() {
  const r = spawnSync(process.execPath, [...cli.slice(0, -1), "pair", vault, "--local", "--state-dir", state], { cwd: ROOT, encoding: "utf8" });
  const m = /Pairing code: (\w{6})/.exec(r.stdout);
  if (!m) throw new Error(`could not mint a pairing code: ${safeDiagnostic(r.stdout + r.stderr)}`);
  return m[1];
}

async function waitForServer(readLog, name) {
  for (let i = 0; i < 100; i++) {
    const m = /Open:\s+(http:\/\/127\.0\.0\.1:\d+\/\?pair=\w{6}\b)/.exec(readLog());
    if (m) return m[1];
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${name} did not start:\n${safeDiagnostic(readLog())}`);
}

async function textRect(page, needle) {
  return page.evaluate((needle) => {
    const body = document.querySelector(".page-body");
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent.indexOf(needle);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + needle.length);
      const b = r.getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width, h: b.height };
    }
    return null;
  }, needle);
}

async function blockRect(page, startsWith) {
  return page.evaluate((s) => {
    const el = [...document.querySelectorAll(".page-body [data-line]")].find((e) => e.textContent.trim().startsWith(s));
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.left, y: b.top, w: b.width, h: b.height };
  }, startsWith);
}

async function activatePen(page) {
  const toggle = page.locator(".page-head .comment-btn");
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  await page.locator(".page-head .tool-pill .tool[data-tool='pen']").click();
}

async function drawEllipse(page, r) {
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2, rx = r.w / 2 + 14, ry = r.h / 2 + 12;
  await page.mouse.move(cx + rx, cy);
  await page.mouse.down();
  for (let i = 1; i <= 48; i++) {
    const a = (i / 48) * Math.PI * 2.08;
    await page.mouse.move(cx + rx * Math.cos(a), cy + ry * Math.sin(a), { steps: 1 });
  }
  await page.mouse.up();
}

/** Wait (up to 3 s) until running, finite animations have finished: screenshots show settled frames. */
async function settled(p) {
  const stuck = await p.evaluate(async () => {
    const running = () => document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity);
    const all = running();
    const timeout = new Promise((done) => setTimeout(() => done(false), 3000));
    const ok = await Promise.race([Promise.all(all.map((a) => a.finished.catch(() => {}))).then(() => true), timeout]);
    return ok ? null : running().map((a) => `${a.animationName || a.transitionProperty} on .${String(a.effect?.target?.className ?? "?").split(" ").join(".")}`);
  });
  if (stuck?.length) console.log(`    (still animating after 3 s: ${stuck.join("; ")})`);
}

async function setTestSidebar(page, treeMode) {
  await page.evaluate(async (mode) => {
    const { store } = await import("/web/state.ts");
    document.documentElement.style.setProperty("--tree-w", mode === "pinned" ? "360px" : "280px");
    store.set({ treeMode: mode });
  }, treeMode);
  await page.waitForSelector(treeMode === "pinned" ? "#app.panel-pinned" : "#app:not(.panel-pinned)");
}

async function seedSpaceCommentView(page, key) {
  await page.locator(".app-view[data-space-cards]").waitFor();
  await page.evaluate(async (clientKey) => {
    const { store } = await import("/web/state.ts");
    const { page: current, notes } = store.get();
    store.set({ notes: [...notes, {
      path: current.path, client_key: clientKey, annotation_id: clientKey, instruction: "Review dates",
      tool: "select", status: "sent", anchor: { card: "timeline" }, created_at: "2026-01-01",
    }] });
  }, key);
}

async function openCompanion(p) {
  const open = await p.evaluate(() => document.getElementById("app")?.classList.contains("companion-open") ?? false);
  if (open) return;
  const dock = p.locator(".companion-dock");
  if (await dock.isVisible()) {
    await dock.click();
  } else {
    await p.keyboard.press("Meta+j");
  }
  await p.waitForSelector("#app.companion-open .bot-pane");
}

const errors = [];
let probing = false;
function watch(page, label) {
  page.on("pageerror", (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    // Expected: the pairing screen's first request is unauthorised by design.
    if (/status of 401/.test(text)) return;
    // Playwright's WebKit screenshots inject a <style>; the app's strict CSP refuses it.
    // Verified separately: the app logs nothing until a screenshot is taken.
    if (label === "phone" && /Refused to apply a stylesheet/.test(text)) return;
    // The app step probes the sandbox on purpose: what it refuses is the point.
    if (probing) return;
    errors.push(`${label} console: ${text}`);
  });
}

let browser, webkit;

const PHONE_SEARCH_STAGE = "phone: Search command bar fills screen, live In pages, Cancel, and Ask Vault action";

function newPhoneContext(storageState) {
  // Playwright WebKit bypasses page.route() on POST /api/* once a service worker controls the origin, even when sw.js passes them through.
  return webkit.newContext({
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: "light", serviceWorkers: "block",
    storageState,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1",
  });
}

async function reopenPhoneForSearch(phone, mobile) {
  // The earlier phone checks are done with this page. Keep the session and Recent
  // list, but give unmocked search a fresh WebKit network session after the
  // intercepted requests and live stream from the preceding checks.
  const url = mobile.url();
  const storageState = await phone.storageState();
  await phone.close();
  const context = await newPhoneContext(storageState);
  const page = await context.newPage();
  watch(page, "phone");
  // The tab bar signals app readiness. A navigation event can lag under load.
  try {
    await page.goto(url, { waitUntil: "commit" });
  } catch (cause) {
    if (cause.name !== "TimeoutError") throw cause;
    throw new Error(`The reopened phone search document did not commit. ${cause.message.split("\n", 1)[0]}`, { cause });
  }
  await page.waitForSelector(".tabbar").catch((cause) => {
    throw new Error("Timed out waiting for the tab bar after reopening phone search", { cause });
  });
  return { phone: context, mobile: page };
}

async function checkPhoneSearch(mobile) {
  await waitForAsync(mobile, async () => {
    const { store } = await import("/web/state.ts");
    return Boolean(store.get().tree);
  }, undefined, "the file tree after reopening phone search");
  await mobile.locator(".tabbar button", { hasText: "Search" }).click();
  await mobile.waitForSelector(".palette.command-bar.is-phone-search .cb-input");
  await mobile.waitForSelector(".palette .group >> text=Recent");
  await mobile.waitForSelector(".palette .item >> text=Weekly review");
  const searchChrome = await mobile.evaluate(() => {
    const r = document.querySelector(".palette.command-bar.is-phone-search").getBoundingClientRect();
    return {
      fullW: Math.abs(r.width - window.innerWidth) <= 1,
      fullH: Math.abs(r.height - window.innerHeight) <= 1,
      modes: document.querySelectorAll(".palette .cb-modes").length,
      foot: document.querySelectorAll(".palette .cb-foot").length,
    };
  });
  ok(searchChrome.fullW && searchChrome.fullH && searchChrome.modes === 0 && searchChrome.foot === 0, `phone Search fullscreen without modes/foot (${JSON.stringify(searchChrome)})`);
  await settled(mobile);
  await mobile.screenshot({ path: join(SHOTS, "phone-search.png"), caret: "initial" });
  await mobile.fill(".palette .cb-input", "be");
  await mobile.waitForSelector(".palette .group >> text=In pages", { timeout: 5000 });
  ok((await mobile.locator(".palette .item", { hasText: "Search text for" }).count()) === 0, "no legacy Search text for row");
  await mobile.locator(".palette .palette-cancel").click();
  await mobile.waitForSelector(".palette", { state: "detached" });
  await mobile.waitForSelector(".tabbar");

  // "Ask Vault about …" under "Actions" opens Vault's chat.
  await mobile.locator(".tabbar button", { hasText: "Search" }).click();
  await mobile.waitForSelector(".palette .cb-input");
  await mobile.fill(".palette .cb-input", "Phone search action check");
  await mobile.waitForSelector(".palette .group >> text=Actions", { timeout: 5000 });
  await mobile.locator(".palette .item", { hasText: 'Ask Vault about "Phone search action check"' }).click();
  await mobile.waitForSelector(".palette", { state: "detached" });
  await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "chat", null, { timeout: 5000 });
  await mobile.waitForFunction(() => document.querySelector(".bot-pane .bot-id .name")?.textContent?.includes("Vault"));
  await mobile.waitForSelector(".msg.mine .bubble >> text=Phone search action check", { timeout: 10000 });
  await mobile.locator(".bot-head [aria-label='Back']").click();
  await mobile.waitForSelector(".tabbar");
}

async function runPhoneSearchOnly(baseUrl, url) {
  webkit = await pw.webkit.launch();
  const phone = await newPhoneContext();
  const mobile = await phone.newPage();
  watch(mobile, "phone");
  await stage(PHONE_SEARCH_STAGE, async () => {
    // Visiting a note seeds the real Recent list the full journey already has.
    await mobile.goto(url);
    await mobile.waitForSelector(".tabbar");
    await mobile.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
    await mobile.waitForSelector(".page-body .md-block");
    await mobile.locator("header.page-head .head-back-btn").click();
    await mobile.waitForSelector(".tabbar");
    const fresh = await reopenPhoneForSearch(phone, mobile);
    await checkPhoneSearch(fresh.mobile);
  });
}

const watchdog = setTimeout(() => {
  console.error(`\ne2e timed out after ${RUN_LIMIT_MS / 1000} s (last stage: ${step || "startup"})`);
  for (const [child, dir] of demoServers) {
    child.kill("SIGKILL");
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  process.exit(1);
}, RUN_LIMIT_MS);
watchdog.unref();
async function runJourney(baseUrl, url) {
  await runMorningBriefJourney(pw, stage);
  browser = await pw.chromium.launch();
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
  const page = await desktop.newPage();
  watch(page, "desktop");

  await stage("pair with the one-time link and load Home", async () => {
    await page.goto(url);
    await page.waitForSelector(".today h1.home-title");
    await page.waitForFunction(() => {
      const t = document.querySelector(".today h1.home-title")?.textContent?.trim();
      return Boolean(t && t !== "Catching up…");
    });
    const info = await page.evaluate(async () => {
      const [s, t] = await Promise.all([
        fetch("/api/state").then((r) => r.json()),
        fetch("/api/today").then((r) => r.json()),
      ]);
      const keys = ["asks", "replies", "waiting", "failures", "notes", "review", "outside_scope", "lost", "spaces", "invalid"];
      const needs = keys.reduce((acc, k) => acc + (Array.isArray(t.needs_you?.[k]) ? t.needs_you[k].length : 0), 0);
      return { bots: s.bots.length, needs };
    });
    ok(info.bots >= 8, "expected the demo's agents");
    ok(!page.url().includes("pair="), "pairing token stays out of the URL");
    const expectedHeadline = info.needs === 0 ? "All quiet" : info.needs === 1 ? "1 thing needs you" : `${info.needs} things need you`;
    const headline = (await page.locator("h1.home-title").textContent()).trim();
    ok(headline === expectedHeadline, `Home headline matches needs count (${headline} vs ${expectedHeadline})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-home-day.png") });
  });

  await stage("phone: New and chat close through missing motion events in Chromium and WebKit (C14.4, C15.3)", async () => {
    webkit ??= await pw.webkit.launch();
    const storageState = await desktop.storageState();
    // The two engines own separate contexts. Drafts and injected failures stay
    // local to the page. Keep each engine's cases serial and wait for both to
    // release their pages, including when one fails, before the next stage.
    const engines = [["Chromium", browser], ["WebKit", webkit]];
    const outcomes = await Promise.allSettled(engines.map(([engine, driver]) =>
      checkSheetJourney(driver, baseUrl, {
        storageState, watchPage: p => watch(p, engine + " sheet close"),
      })));
    const failures = outcomes.flatMap((outcome, i) => outcome.status === "rejected"
      ? [engines[i][0] + ": " + String(outcome.reason?.message ?? outcome.reason)] : []);
    if (failures.length) throw new Error(failures.join(" / "));
  });

  await stage("K2: an open chat stays with its agent when the page refreshes", async () => {
    await withIsolatedServer("", async ({ baseUrl, pairUrl, vaultDir }) => {
      const pairing = await browser.newContext({ serviceWorkers: "block" });
      let storageState;
      try {
        const p = await pairing.newPage();
        await p.goto(pairUrl);
        await p.locator(".today .home-title").waitFor();
        storageState = await pairing.storageState();
      } finally {
        await pairing.close();
      }
      for (const [engine, driver] of [["Chromium", browser], ["WebKit", webkit]]) {
        await checkChatStays(driver, baseUrl, { storageState, vault: vaultDir, watchPage: (p) => watch(p, engine + " chat refresh") });
      }
    });
  });

  await stage("home: two columns, aligned tops, 34 px title, team card, and night check", async () => {
    // Check 1: two columns, top edges align within 1 px (cards size to content instead of stretching), 34 px headline, none of the retired blocks.
    const layout = await page.evaluate(() => {
      const root = document.querySelector(".today.home-v2");
      const grid = document.querySelector(".home-v2 .home-grid");
      const cols = [...document.querySelectorAll(".home-v2 .home-col")];
      const h1 = document.querySelector("h1.home-title");
      const colTops = cols.map((c) => c.getBoundingClientRect().top);
      const cardTops = cols.map((c) => c.firstElementChild?.getBoundingClientRect().top ?? 0);
      return {
        hasRoot: Boolean(root),
        gridCols: grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length : 0,
        colCount: cols.length,
        colTopDiff: colTops.length === 2 ? Math.abs(colTops[0] - colTops[1]) : 999,
        cardTopDiff: cardTops.length === 2 ? Math.abs(cardTops[0] - cardTops[1]) : 999,
        h1Size: h1 ? parseFloat(getComputedStyle(h1).fontSize) : 0,
        retired: document.querySelectorAll(".stage, .more-asks, .working-now, .your-spaces").length,
        hasComing: Boolean(document.querySelector(".home-coming")),
      };
    });
    ok(layout.hasRoot, "ordinary Home uses .today.home-v2");
    ok(layout.gridCols === 2 && layout.colCount === 2, `two columns at 1440x900 (${JSON.stringify(layout)})`);
    ok(layout.colTopDiff <= 1 && layout.cardTopDiff <= 1, `column tops align within 1 px (${JSON.stringify(layout)})`);
    ok(Math.abs(layout.h1Size - 34) <= 0.5, `headline is 34 px (${layout.h1Size})`);
    ok(layout.retired === 0, `no retired Home blocks (.stage/.more-asks/.working-now/.your-spaces) (${layout.retired})`);
    ok(!layout.hasComing, "Coming up is omitted when nothing is scheduled (no Dashboards listed)");

    // Check 3: Your team first 6 match rail's first 6 in same order; Show all N / Show fewer; click opens agent.
    const teamCheck = await page.evaluate(async () => {
      const state = await fetch("/api/state").then((r) => r.json());
      const activeTotal = (state.bots ?? []).filter((b) => !b.archived).length;
      const railFirst6 = [...document.querySelectorAll(".app-rail .ar-face")].slice(0, 6).map((el) => el.getAttribute("title"));
      const teamNames = [...document.querySelectorAll(".home-team .team-row .team-name")].map((el) => el.textContent?.trim());
      const toggleText = document.querySelector(".home-team .team-toggle")?.textContent?.trim() ?? null;
      return { activeTotal, railFirst6, teamNames, toggleText };
    });
    ok(teamCheck.teamNames.length === 6, `Your team shows 6 rows while Needs you is present (${teamCheck.teamNames.length})`);
    ok(
      JSON.stringify(teamCheck.teamNames) === JSON.stringify(teamCheck.railFirst6),
      `Your team first 6 match rail first 6 (${JSON.stringify(teamCheck.teamNames)} vs ${JSON.stringify(teamCheck.railFirst6)})`,
    );
    ok(teamCheck.toggleText === `Show all ${teamCheck.activeTotal}`, `toggle reads Show all ${teamCheck.activeTotal} (${teamCheck.toggleText})`);

    await page.locator(".home-team .team-toggle").click();
    const expandedCount = await page.locator(".home-team .team-row").count();
    const expandedLabel = (await page.locator(".home-team .team-toggle").textContent())?.trim();
    ok(expandedCount === teamCheck.activeTotal, `Show all shows every active agent (${expandedCount} vs ${teamCheck.activeTotal})`);
    ok(expandedLabel === "Show fewer", `toggle reads Show fewer after expand (${expandedLabel})`);
    await page.locator(".home-team .team-toggle").click();
    ok((await page.locator(".home-team .team-row").count()) === 6, "Show fewer collapses back to 6 rows");

    // Check 7: Night theme screenshot of Check 1 (Home with requests at 1440x900).
    await page.evaluate(() => localStorage.setItem("peers.theme", "night"));
    await page.reload();
    await page.waitForSelector(".today.home-v2 .home-needs .req-row");
    ok(await page.evaluate(() => document.documentElement.dataset.theme === "night"), "night theme applied on Home");
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-home-v2-night.png") });
    await page.evaluate(() => localStorage.removeItem("peers.theme"));
    await page.reload();
    await page.waitForSelector(".today.home-v2 .home-needs .req-row");
    await settled(page);

    // Clicking a team row opens that agent's place, as its face in the rail does.
    await page.locator(".home-team .team-row", { hasText: "Finances" }).click();
    await page.waitForSelector(".app-view .app-frame");
    ok(decodeURI(page.url()).includes("Areas/Finances/Space/index.html"), "clicking Finances team row opens its space");
    await page.locator(".app-rail .ar-btn[data-nav='home']").click();
    await page.waitForSelector(".today.home-v2 .home-needs .req-row");
    await settled(page);
  });

  await stage("shell: rail, panel and companion", async () => {
    // At 1440 px auto starts wide. Close it to inspect the narrow form.
    await page.locator(".tree-pane .tree-pin-btn").click();
    await settled(page);
    // 1. Rail width, structure, control sizes (>= 40 px), and ordering (needs-owner first).
    const railInfo = await page.evaluate(() => {
      const rail = document.querySelector("nav.app-rail");
      if (!rail) return null;
      const box = rail.getBoundingClientRect();
      const navs = [...rail.querySelectorAll(".ar-btn[data-nav]")].map((el) => el.getAttribute("data-nav"));
      const faces = [...rail.querySelectorAll(".ar-face[data-bot]")].map((el) => ({
        title: el.getAttribute("title"),
        aria: el.getAttribute("aria-label"),
        hasNeedsDot: Boolean(el.querySelector(".ar-dot.needs")),
      }));
      const controls = [...rail.querySelectorAll("button")].filter((el) => el.getClientRects().length).map((el) => {
        const r = el.getBoundingClientRect();
        return { cls: el.className, w: Math.round(r.width), h: Math.round(r.height) };
      });
      const app = document.getElementById("app");
      return {
        label: rail.getAttribute("aria-label"),
        width: box.width,
        navs,
        hasToggle: Boolean(rail.querySelector(".ar-toggle")),
        hasSettings: Boolean(rail.querySelector(".ar-settings")),
        faces,
        controls,
        hasDock: app?.classList.contains("has-dock") ?? false,
        companionOpen: app?.classList.contains("companion-open") ?? false,
      };
    });
    ok(railInfo, "nav.app-rail is rendered");
    ok(railInfo.label === "Places and team", `rail aria-label (${railInfo.label})`);
    ok(Math.abs(railInfo.width - 64) <= 1, `rail is 64 px wide (${railInfo.width})`);
    ok(JSON.stringify(railInfo.navs) === JSON.stringify(["home", "inbox", "tasks", "search"]), `four place buttons (${railInfo.navs.join(",")})`);
    ok(railInfo.hasToggle && railInfo.hasSettings, "rail has toggle and settings buttons");
    ok(railInfo.faces.length >= 4, `at least four faces (${railInfo.faces.length})`);
    ok(railInfo.faces[0]?.title === "Website Relaunch" && railInfo.faces[0]?.hasNeedsDot, `first face needs the owner (${JSON.stringify(railInfo.faces[0])})`);
    ok(railInfo.controls.every((c) => c.w >= 40 && c.h >= 40), `all rail controls >= 40 px (${JSON.stringify(railInfo.controls)})`);

    // 6. On Home there is no dock and no companion.
    ok(!railInfo.hasDock && !railInfo.companionOpen, "Home has no dock and no companion");
    ok(await page.locator(".companion-dock").isHidden(), "dock is hidden on Home");

    // Open a quiet agent's page with the sidebar narrow.
    await page.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Weekly review");
    await page.waitForSelector("#app.has-dock:not(.panel-pinned):not(.companion-open)");

    // 2. Panel hidden + companion closed -> canvas >= 92% of window width and dock visible.
    const canvasW = await page.evaluate(() => document.querySelector(".page-pane").getBoundingClientRect().width);
    ok(canvasW >= 1440 * 0.92, `canvas is >= 92% of 1440 px (${Math.round(canvasW)} px = ${((canvasW / 1440) * 100).toFixed(1)}%)`);
    ok(await page.locator(".companion-dock").isVisible(), "companion dock is visible on agent page");

    // 3. Click .ar-toggle -> peeks without moving canvas; Escape closes and returns focus to .ar-toggle;
    //    pin makes a column and narrows canvas by the increase in sidebar width; reload keeps pinned; unpin hides it.
    await page.locator(".app-rail .ar-toggle").click();
    await page.waitForSelector("#app.panel-peek .tree-pane");
    const peekCanvasW = await page.evaluate(() => document.querySelector(".page-pane").getBoundingClientRect().width);
    ok(Math.abs(peekCanvasW - canvasW) <= 1, `peek does not change canvas width (${peekCanvasW} vs ${canvasW})`);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#app:not(.panel-peek)");
    await page.waitForFunction(() => document.activeElement?.matches(".app-rail .ar-toggle") ?? false);

    await page.locator(".app-rail .ar-toggle").click();
    await page.waitForSelector("#app.panel-peek .tree-pane");
    const pinBtnSize = await page.locator(".tree-pane .tree-pin-btn").boundingBox();
    ok(pinBtnSize && pinBtnSize.width >= 40 && pinBtnSize.height >= 40, "panel pin button >= 40 px");
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app.panel-pinned:not(.panel-peek)");
    await settled(page);
    const { panelW, pinnedCanvasW } = await page.evaluate(() => ({
      panelW: document.querySelector(".tree-pane").getBoundingClientRect().width,
      pinnedCanvasW: document.querySelector(".page-pane").getBoundingClientRect().width,
    }));
    ok(Math.abs(canvasW - pinnedCanvasW - (panelW - railInfo.width)) <= 1,
      `pinning narrows canvas by the sidebar width gained (${canvasW} -> ${pinnedCanvasW}, sidebar ${railInfo.width} -> ${panelW})`);

    await page.reload();
    await page.waitForSelector(".page-body .md-block");
    await page.waitForSelector("#app.panel-pinned");
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");

    // 4. Click dock -> opens companion with caret in composer, canvas narrows, dock gone; close brings dock back.
    await page.locator(".companion-dock").click();
    await page.waitForSelector("#app.companion-open:not(.has-dock) .bot-pane");
    ok(await page.evaluate(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false), "dock click puts caret in composer");
    await page.locator(".companion-dock").waitFor({ state: "hidden", timeout: 2000 });
    const withCompW = await page.evaluate(() => document.querySelector(".page-pane").getBoundingClientRect().width);
    ok(withCompW < canvasW - 200, `canvas narrows when companion opens (${Math.round(withCompW)} vs ${Math.round(canvasW)})`);
    const compCloseSize = await page.locator(".bot-head .companion-close-btn").boundingBox();
    ok(compCloseSize && compCloseSize.width >= 40 && compCloseSize.height >= 40, "companion close button >= 40 px");
    await page.locator(".bot-head .companion-close-btn").click();
    await page.waitForSelector("#app:not(.companion-open).has-dock");
    ok(await page.locator(".companion-dock").isVisible(), "close button brings dock back");
    await page.waitForFunction(() => document.activeElement?.matches(".companion-dock") ?? false, null, { timeout: 2000 });

    // 5. Click a face -> opens that agent and marks the face as current.
    await page.locator(".app-rail .ar-face[title='Finances']").click();
    await page.waitForSelector(".app-view .app-frame");
    ok(decodeURI(page.url()).includes("Areas/Finances/Space/index.html"), "clicking Finances face opens Finances space");
    ok((await page.locator(".app-rail .ar-face[title='Finances']").getAttribute("aria-current")) === "true", "Finances face is marked aria-current='true'");

    // 7. ⌘B and ⌘J follow C6.
    await page.keyboard.press("Meta+b");
    await page.waitForSelector("#app.panel-peek");
    await page.keyboard.press("Meta+b");
    await page.waitForSelector("#app:not(.panel-peek)");
    // On a pinned panel, ⌘B unpins and hides.
    await page.locator(".app-rail .ar-toggle").click();
    await page.waitForSelector("#app.panel-peek");
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app.panel-pinned");
    await page.keyboard.press("Meta+b");
    await page.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");
    // ⌘J opens companion with caret in composer; ⌘J again while caret is there closes it.
    await page.keyboard.press("Meta+j");
    await page.waitForSelector("#app.companion-open");
    await page.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false);
    await page.keyboard.press("Meta+j");
    await page.waitForSelector("#app:not(.companion-open)");
    await page.waitForFunction(() => document.activeElement?.matches(".companion-dock") ?? false, null, { timeout: 2000 });

    // Restore default auto panel state and return to Home for the rest of the journey.
    await page.evaluate(() => {
      localStorage.removeItem("peers.treeMode");
      localStorage.removeItem("peers.companionPinned");
    });
    await page.goto(`${baseUrl}/#/today`);
    await page.reload();
    await page.waitForSelector(".home-needs .req-row.question");
    await page.waitForSelector("#app.panel-pinned");
  });

  await stage("Crew pictures: the shell opens with a hung picture in Chromium and WebKit", async () => {
    webkit ??= await pw.webkit.launch();
    const cookies = await desktop.cookies();
    await checkCrewBoot(browser, baseUrl, cookies);
    await checkCrewBoot(webkit, baseUrl, cookies);
  });

  await stage("Duo sidebar: same tap, navigation, focus, menus, and reveal in Chromium and WebKit", async () => {
    webkit ??= await pw.webkit.launch();
    const cookies = await desktop.cookies();
    for (const [engine, driver] of [["Chromium", browser], ["WebKit", webkit]]) {
      for (const config of openDuoSidebars) {
        const ctx = await driver.newContext({
          viewport: { width: config.width, height: config.height }, isMobile: true, hasTouch: true,
          reducedMotion: "reduce", serviceWorkers: "block",
        });
        try {
          await ctx.addCookies(cookies);
          const p = await openDuoSidebarHome(ctx, baseUrl, config);
          watch(p, `${engine} ${config.mode}`);
          await checkDuoSidebarJourney(p, config, ok);
          if (config.mode === "open-horizontal") await checkDuoSidebarColumn(p, ok);
          console.log(`    ✔ ${engine} ${config.mode}`);
        } finally {
          await ctx.close();
        }
      }
    }
  });

  await stage("one sidebar: same controls and fixed peek geometry in Chromium and WebKit", async () => {
    webkit ??= await pw.webkit.launch();
    for (const [engine, driver] of [["Chromium", browser], ["WebKit", webkit]]) {
      for (const width of [1440, 1000]) {
        const ctx = await driver.newContext({
          viewport: { width, height: width === 1440 ? 900 : 800 },
          reducedMotion: "reduce",
          serviceWorkers: "block",
        });
        const label = `${engine} at ${width}px`;
        const p = await ctx.newPage();
        watch(p, label);
        try {
          await p.route("**/api/tree", async (route) => {
            const response = await route.fetch();
            const data = await response.json();
            data.tree.children.push(...Array.from({ length: 80 }, (_, i) => ({
              type: "file", kind: "page", name: `L8 file ${i}.md`, path: `L8 file ${i}.md`,
            })));
            await route.fulfill({ response, json: data });
          });
          await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
          await p.waitForSelector(".today .home-needs .req-row");
          const sidebar = p.getByRole("navigation", { name: "Places and team" });
          const toggle = sidebar.locator(".ar-toggle");
          if (width === 1440) {
            await p.waitForSelector("#app.panel-pinned");
            await toggle.click();
          }
          await sidebar.locator(".ar-face").first().waitFor();
          await sidebar.locator('.ar-btn[data-nav="inbox"] .ar-count:not(.hidden)').waitFor();
          const geometry = () => p.evaluate(() => {
            const box = (el) => el?.getBoundingClientRect().toJSON() ?? null;
            const rail = document.querySelector(".app-rail");
            const selectors = [".ar-mark", ".ar-toggle", ".ar-sep", ".ar-settings > svg", ".ar-btn > svg", ".ar-count:not(.hidden)"];
            return {
              sidebar: box(rail),
              controls: [...rail.querySelectorAll(selectors.join(","))].map(box),
              canvas: box(document.querySelector(".page-pane")),
              faceX: rail.querySelector(".ar-face").getBoundingClientRect().left + 22,
              rowX: (() => {
                const r = rail.querySelector(".agent-main .crew")?.getBoundingClientRect();
                return r?.width ? r.left + r.width / 2 : null;
              })(),
            };
          });
          const narrow = await geometry();
          ok(narrow.sidebar.width === 64, `${label} starts narrow (${narrow.sidebar.width})`);

          await toggle.click();
          await p.waitForSelector("#app.panel-peek");
          const peek = await geometry();
          ok((await sidebar.locator(".ar-face:visible, .ar-more:visible").count()) === 0, `${label} shows only the list while wide`);
          ok(peek.sidebar.width === 280 && peek.sidebar.left === narrow.sidebar.left, `${label} widens at the same edge`);
          for (const name of ["Home", "Inbox", "Tasks", "Search", "Settings"]) {
            const buttons = p.getByRole("button", { name: new RegExp(`^${name}(?:,|$)`) });
            ok(await buttons.count() === 1, `${label} has one ${name} button`);
            const size = await buttons.boundingBox();
            ok(size.height >= 44, `${label} ${name} row is at least 44 px`);
          }
          ok(JSON.stringify(peek.controls) === JSON.stringify(narrow.controls),
            `${label} shared controls stay in place (${JSON.stringify({ narrow: narrow.controls, peek: peek.controls })})`);
          ok(JSON.stringify(peek.canvas) === JSON.stringify(narrow.canvas), `${label} peek leaves canvas geometry alone`);
          ok(peek.rowX === narrow.faceX, `${label} faces and list characters share one column (${narrow.faceX}, ${peek.rowX})`);
          ok(await toggle.getAttribute("aria-label") === "Team" && await toggle.getAttribute("aria-expanded") === "true",
            `${label} Team announces expanded`);
          ok(await toggle.evaluate((el) => document.activeElement === el), `${label} focus stays on Team`);

          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.panel-peek)");
          ok(await toggle.evaluate((el) => document.activeElement === el), `${label} Escape restores Team focus`);
          await toggle.click();
          await p.mouse.click(width - 60, 100);
          await p.waitForSelector("#app:not(.panel-peek)");
          ok(await toggle.evaluate((el) => document.activeElement === el), `${label} outside click restores Team focus`);

          if (width === 1000) {
            // WebKit can update a fresh query before the ones held by the app.
            const reducedMotion = await p.evaluateHandle(() => matchMedia("(prefers-reduced-motion: reduce)"));
            await p.emulateMedia({ reducedMotion: "no-preference" });
            await p.waitForFunction((query) => !query.matches, reducedMotion);
            const motion = await sidebar.evaluate(async (rail) => {
              const canvas = document.querySelector(".page-pane");
              const controls = [...rail.querySelectorAll(".ar-mark, .ar-toggle, .ar-sep, .ar-settings > svg, .ar-btn > svg, .ar-count:not(.hidden)")];
              const boxes = () => controls.map((el) => el.getBoundingClientRect().toJSON());
              const before = { canvas: canvas.getBoundingClientRect().toJSON(), controls: boxes() };
              const team = rail.querySelector(".ar-toggle");

              const clickAndSample = async () => {
                team.click();
                await new Promise(requestAnimationFrame);
                const measure = () => ({
                  width: rail.getBoundingClientRect().width,
                  canvas: canvas.getBoundingClientRect().toJSON(),
                  controls: boxes(),
                  faces: Boolean(rail.querySelector(".ar-face").getClientRects().length),
                  layoutTransitions: document.getAnimations().flatMap((anim) => {
                    const property = anim.transitionProperty;
                    const target = anim.effect?.target;
                    const inSidebar = target === document.getElementById("app") || (target instanceof Element && rail.contains(target));
                    return inSidebar && property && /width|height|sidebar-column|grid-template|flex-basis|^(top|right|bottom|left|inset|margin|padding)/.test(property)
                      ? [property] : [];
                  }),
                });
                const first = measure();
                const clip = rail.getAnimations().find((anim) =>
                  anim.effect?.getKeyframes().some((frame) => frame.clipPath));
                const clipTime = clip?.effect.getTiming().duration ?? null;
                // Sample the middle and reverse while the clip is still active, even on a slow frame.
                if (clip) {
                  clip.pause();
                  clip.currentTime = 80;
                }
                return { first, mid: measure(), clipTime };
              };

              const open = await clickAndSample();
              const listTime = getComputedStyle(rail.querySelector(".ar-content")).animationDuration;
              const close = await clickAndSample();
              const reopen = await clickAndSample();
              const lastClose = await clickAndSample();
              const clip = rail.getAnimations().find((anim) => anim.playState === "paused");
              if (clip) {
                clip.play();
                await clip.finished;
              }
              team.click();
              await new Promise(requestAnimationFrame);
              rail.querySelector(".tree-pin-btn").click();
              await new Promise(requestAnimationFrame);
              const pinned = { width: rail.getBoundingClientRect().width, x: canvas.getBoundingClientRect().left };
              team.click();
              await new Promise(requestAnimationFrame);
              const unpinned = { width: rail.getBoundingClientRect().width, x: canvas.getBoundingClientRect().left };
              return { before, open, close, reopen, lastClose, listTime, pinned, unpinned };
            });
            const changes = [motion.open, motion.close, motion.reopen, motion.lastClose];
            const expected = [280, 64, 280, 64];
            ok(changes.every(({ first, mid }, i) =>
              first.width === expected[i] && mid.width === expected[i]
                && first.layoutTransitions.length === 0 && mid.layoutTransitions.length === 0),
              `${label} sidebar reaches its final width in the first frame without layout transitions (${JSON.stringify(changes.map(({ first, mid }) => ({
                firstWidth: first.width, midWidth: mid.width, layoutTransitions: [...first.layoutTransitions, ...mid.layoutTransitions],
              })))})`);
            ok(changes.every((change) => change.clipTime === 160) && motion.listTime === "0.16s",
              `${label} extension clip and list fade both take 160 ms (${JSON.stringify({ clip: changes.map((c) => c.clipTime), list: motion.listTime })})`);
            for (const [i, { first, mid }] of changes.entries()) {
              for (const frame of [first, mid]) {
                ok(frame.faces === (expected[i] === 64)
                  && JSON.stringify(frame.controls) === JSON.stringify(motion.before.controls)
                  && JSON.stringify(frame.canvas) === JSON.stringify(motion.before.canvas),
                `${label} Team reverses cleanly while shared controls and the canvas stay put`);
              }
            }
            ok(motion.pinned.width === 280 && motion.pinned.x === motion.before.canvas.left + 216
              && motion.unpinned.width === 64 && motion.unpinned.x === motion.before.canvas.left,
              `${label} pinned canvas and sidebar take their final widths together (${JSON.stringify({ pinned: motion.pinned, unpinned: motion.unpinned })})`);
            await p.emulateMedia({ reducedMotion: "reduce" });
            await p.waitForFunction((query) => query.matches, reducedMotion);
            await reducedMotion.dispose();
          }

          await toggle.click();
          await sidebar.getByRole("tab", { name: "Files" }).click();
          await sidebar.locator(".tree-row").first().waitFor();
          await sidebar.getByRole("tab", { name: "Agents" }).click();
          const health = sidebar.locator(".agent-row", { has: p.locator(".agent-main", { hasText: "Health" }) }).first();
          await health.scrollIntoViewIfNeeded();
          const rightEnd = await health.evaluate((row) => {
            const more = row.querySelector(".row-more");
            const r = more.getBoundingClientRect();
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            if (hit?.closest(".agent-main") === row.querySelector(".agent-main")) hit.click();
            return { opacity: getComputedStyle(more).opacity, hit: hit?.closest("button")?.className };
          });
          ok(rightEnd.opacity === "0" && rightEnd.hit === "agent-main",
            `${label} the hidden More target belongs to the agent row (${JSON.stringify(rightEnd)})`);
          await p.waitForSelector("#app:not(.panel-peek) .page-head");
          ok(await toggle.getAttribute("aria-expanded") === "false", `${label} choosing an agent closes the peek`);
          const checkPickFocus = async (picked) => {
            await p.evaluate(() => new Promise(requestAnimationFrame));
            const target = await p.evaluate(() => document.activeElement.closest(".ar-toggle, .page-pane")?.className ?? document.activeElement.tagName);
            ok(target === "ar-toggle" || target.startsWith("page-pane"), `${label} ${picked} pick leaves focus on Team or in the page (${target})`);
          };
          await checkPickFocus("agent");

          await toggle.click();
          await sidebar.getByRole("tab", { name: "Files" }).click();
          await p.evaluate(async () => {
            const { store } = await import("/web/state.ts");
            store.set({ expanded: { ...store.get().expanded, "Projects/Website Relaunch": true } });
          });
          const file = sidebar.locator('.tree-row[data-path="Projects/Website Relaunch/Launch plan.md"]');
          await file.click();
          await p.waitForSelector("#app:not(.panel-peek) .page-head");
          ok(await toggle.getAttribute("aria-expanded") === "false", `${label} choosing a file closes the peek`);
          await checkPickFocus("file");

          await toggle.click();
          await sidebar.getByRole("tab", { name: "Agents" }).click();
          const pin = sidebar.locator(".tree-pin-btn");
          const peekPin = await pin.boundingBox();
          await pin.click();
          await p.waitForSelector("#app.panel-pinned");
          const pinned = await geometry();
          ok(JSON.stringify(await pin.boundingBox()) === JSON.stringify(peekPin), `${label} pin stays in place when pinned`);
          ok(pinned.canvas.left === pinned.sidebar.right + 12, `${label} canvas starts one gutter after the pinned sidebar`);
          const handle = p.locator('.resizer[data-for="tree"]');
          for (const [delta, expected] of [[-200, 240], [200, 360]]) {
            const rect = await handle.boundingBox();
            await p.mouse.move(rect.x + rect.width / 2, rect.y + 40);
            await p.mouse.down();
            await p.mouse.move(rect.x + rect.width / 2 + delta, rect.y + 40);
            await p.mouse.up();
            ok((await sidebar.boundingBox()).width === expected, `${label} resizer stops at ${expected}px`);
          }
          await pin.click();
          await sidebar.locator(".ar-face").first().waitFor();
          await sidebar.getByRole("button", { name: /^Home(?:,|$)/ }).click();
          await p.waitForSelector('#app[data-screen="root"] .home-v2');
          await p.evaluate(async () => {
            const { store } = await import("/web/state.ts");
            const bots = store.get().bots;
            const extra = Array.from({ length: 120 - bots.length }, (_, i) => ({
              ...bots[0], id: `l8-${i}`, name: `Agent ${String(i).padStart(3, "0")} ${"x".repeat(50)}`,
              kind: "folder", path: `L8 demo agent ${i}`, group: null, archived: false, space: null,
            }));
            store.set({ bots: [...bots, ...extra], agentFilter: null });
          });
          await sidebar.locator(".ar-more").click();
          await p.waitForSelector("#app.panel-peek");
          const list = await sidebar.locator(".tree-scroll").evaluate((el) => ({
            rows: el.querySelectorAll(".agent-main").length,
            scrolls: el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth,
            long: [...el.querySelectorAll(".agent-main .n")].some((name) => name.textContent.length === 60),
          }));
          ok(list.rows === 120 && list.scrolls && list.long, `${label} +N opens a scrollable list of 120 agents with long names (${JSON.stringify(list)})`);
          ok((await sidebar.locator(".ar-more:visible, .ar-face:visible").count()) === 0, `${label} no overflow button or faces alongside the list`);

          const scroll = p.locator(".tree-scroll");
          const setScrollTop = (wanted) => scroll.evaluate(async (el, top) => {
            el.scrollTop = top;
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            return el.scrollTop;
          }, wanted);
          const crossBreakpoint = async (view, tab) => {
            const height = width === 1440 ? 900 : 800;
            await p.setViewportSize({ width: 819, height });
            await p.locator(".tabbar button", { hasText: tab }).click();
            await p.waitForSelector(`#app[data-tab="${view}"] .tree-pane:not(.app-rail) .tree-scroll`);
            await p.evaluate(() => new Promise(requestAnimationFrame));
            const phoneTop = await scroll.evaluate((el) => el.scrollTop);
            await p.setViewportSize({ width: 820, height });
            await p.waitForSelector(".app-rail .tree-scroll", { state: "attached" });
            await toggle.click();
            await scroll.waitFor();
            await p.evaluate(() => new Promise(requestAnimationFrame));
            const desktopTop = await scroll.evaluate((el) => el.scrollTop);
            return [phoneTop, desktopTop];
          };
          const testScrollCrossing = async (view, tab, sendNoRangeEvent = false) => {
            const startTop = await setScrollTop(800);
            ok(startTop === 800, `${label} ${tab} is scrolled to 800px before resizing (${startTop})`);
            if (sendNoRangeEvent) {
              // Model the scroll event from a visible old host that has already lost its range.
              // Keep the geometry override local to this event so the resize uses real layout.
              await scroll.evaluate((el) => {
                Object.defineProperties(el, {
                  scrollTop: { configurable: true, value: 0 },
                  scrollHeight: { configurable: true, value: el.clientHeight },
                });
                try {
                  el.dispatchEvent(new Event("scroll"));
                } finally {
                  delete el.scrollTop;
                  delete el.scrollHeight;
                }
              });
            }
            const [phoneTop, desktopTop] = await crossBreakpoint(view, tab);
            const trigger = sendNoRangeEvent ? " after a scroll event with no range" : "";
            ok(phoneTop === 800 && desktopTop === 800,
              `${label} ${tab} keeps 800px of scroll across 820px and back${trigger} (phone ${phoneTop}, desktop ${desktopTop})`);
          };
          await testScrollCrossing("agents", "Team");
          const agentsTab = sidebar.getByRole("tab", { name: "Agents" });
          const filesTab = sidebar.getByRole("tab", { name: "Files" });
          await filesTab.click();
          await sidebar.locator('.tree-row[data-path="L8 file 79.md"]').waitFor();
          await testScrollCrossing("files", "Files");

          // Run the targeted regression checks once per engine.
          if (width === 1000) {
            await testScrollCrossing("files", "Files", true);
            await agentsTab.click();
            ok(await setScrollTop(400) === 400, `${label} Team is scrolled to 400px`);
            await filesTab.click();
            await p.evaluate(() => new Promise(requestAnimationFrame));
            const filesTop = await scroll.evaluate((el) => el.scrollTop);
            ok(filesTop === 800, `${label} Files has its own 800px place when switching from Team at 400px (got ${filesTop})`);

            const teamTop = await agentsTab.evaluate(async (tab) => {
              tab.click();
              await Promise.resolve(); // The store flush renders Team.
              await Promise.resolve(); // The scroll restore must run before the next frame.
              return document.querySelector(".app-rail .tree-scroll").scrollTop;
            });
            ok(teamTop === 400, `${label} Team restores 400px before the next frame (got ${teamTop})`);

            await filesTab.click();
            ok(await setScrollTop(800) === 800, `${label} Files is scrolled to 800px before shortening the list`);
            const short = await scroll.evaluate(async (el) => {
              const { store } = await import("/web/state.ts");
              const { tree } = store.get();
              store.set({ tree: { ...tree, children: [] } });
              // Let the browser deliver any scroll event while Files still has no range.
              await new Promise(requestAnimationFrame);
              await new Promise(requestAnimationFrame);
              const short = { top: el.scrollTop, height: el.clientHeight, range: el.scrollHeight - el.clientHeight };
              store.set({ tree });
              return short;
            });
            ok(short.top === 0 && short.height > 0 && short.range === 0,
              `${label} Files redraw leaves a visible list with no scroll range (${JSON.stringify(short)})`);
            const [phoneTop, desktopTop] = await crossBreakpoint("files", "Files");
            ok(phoneTop === 0 && desktopTop === 0,
              `${label} Files keeps its clamped 0px place when rows return (phone ${phoneTop}, desktop ${desktopTop})`);
          }
        } finally {
          await ctx.close();
        }
      }
    }
  });
  await runNeedsJourney({ root: ROOT, chromium: browser, webkit, stage });

  await stage("Home: cards scroll through both window edges at 1000 by 520", async () => {
    const ctx = await browser.newContext({
      viewport: { width: 1000, height: 520 }, reducedMotion: "reduce", serviceWorkers: "block",
    });
    try {
      await ctx.route("**/api/today", async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        const ask = data.needs_you.asks[0];
        data.needs_you.asks.push({ ...ask, thread_id: "l8-demo-extra", question: "Review the updated demo schedule?" });
        await route.fulfill({ response, json: data });
      });
      const p = await ctx.newPage();
      await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
      await p.locator(".home-needs .req-row").nth(1).waitFor();
      const atRest = await p.locator(".page-pane > .page-scroll").evaluate((scroll) => {
        const box = scroll.getBoundingClientRect();
        const card = scroll.querySelector(".home-grid .card");
        const before = card.getBoundingClientRect().toJSON();
        // Measure the start commit's layout with its gutter back outside the scroll area.
        scroll.style.marginBlock = "0";
        scroll.style.paddingBlock = "0";
        const old = card.getBoundingClientRect().toJSON();
        scroll.style.removeProperty("margin-block");
        scroll.style.removeProperty("padding-block");
        return { top: box.top, bottom: box.bottom, before, old };
      });
      ok(atRest.top === 0 && atRest.bottom === 520,
        `Home scroll box spans 0–520 px (got ${atRest.top}–${atRest.bottom})`);
      ok(JSON.stringify(atRest.before) === JSON.stringify(atRest.old),
        `first card stays in place (${JSON.stringify({ before: atRest.before, old: atRest.old })})`);
      const scrolled = await p.locator(".page-pane > .page-scroll").evaluate(async (scroll) => {
        scroll.scrollTop = 180;
        await new Promise(requestAnimationFrame);
        const center = scroll.querySelector(".home-grid .card").getBoundingClientRect();
        const x = center.left + center.width / 2;
        return {
          scrollTop: scroll.scrollTop,
          topRows: Array.from({ length: 12 }, (_, y) => Boolean(document.elementFromPoint(x, y)?.closest(".home-grid .card"))),
          bottomRows: Array.from({ length: 12 }, (_, y) => Boolean(document.elementFromPoint(x, 508 + y)?.closest(".home-grid .card"))),
        };
      });
      ok(scrolled.scrollTop === 180 && scrolled.topRows.every(Boolean) && scrolled.bottomRows.every(Boolean),
        `cards reach the first and last 12 rows (${JSON.stringify(scrolled)})`);
    } finally {
      await ctx.close();
    }
  });

  await stage("answer a question from Home and check the conversation", async () => {
    const row = page.locator(".home-needs .req-row.question");
    await row.waitFor();
    const question = (await row.locator(".req-text").textContent()).trim();
    ok(question === "Move mobile QA two days earlier?", `question row shows the question (${question})`);
    const moveBtn = row.locator(".req-actions button", { hasText: "Move QA to Tue 9 Mar" });
    const keepBtn = row.locator(".req-actions button", { hasText: "Keep Thu 11 Mar" });
    await moveBtn.waitFor();
    await keepBtn.waitFor();

    // With panel pinned at 1440x900, space beside crew (~455 px) is below 240 px + 2 buttons, so buttons wrap flush with text left edge (C8.3).
    const wrappedGeo = await page.evaluate(() => {
      const r = document.querySelector(".home-needs .req-row.question");
      const copy = r.querySelector(".req-copy").getBoundingClientRect();
      const btn = r.querySelector(".req-actions button").getBoundingClientRect();
      return { copyLeft: copy.left, copyRight: copy.right, btnLeft: btn.left, btnTop: btn.top, copyBottom: copy.bottom };
    });
    ok(
      Math.abs(wrappedGeo.btnLeft - wrappedGeo.copyLeft) <= 1.5 && wrappedGeo.btnTop >= wrappedGeo.copyBottom - 1,
      `wrapped buttons align with text left edge (${JSON.stringify(wrappedGeo)})`,
    );

    // Check 2: With canvas at full width (panel hidden -> 1280 px), first button's left edge is right of its text block.
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app:not(.panel-pinned)");
    await settled(page);
    const sideBySideGeo = await page.evaluate(() => {
      const r = document.querySelector(".home-needs .req-row.question");
      const copy = r.querySelector(".req-copy").getBoundingClientRect();
      const btn = r.querySelector(".req-actions button").getBoundingClientRect();
      return { copyLeft: copy.left, copyRight: copy.right, copyW: copy.width, btnLeft: btn.left };
    });
    ok(
      sideBySideGeo.btnLeft >= sideBySideGeo.copyRight - 1 && sideBySideGeo.copyW >= 239,
      `question row first button sits right of 240+ px text block (${JSON.stringify(sideBySideGeo)})`,
    );

    const beforeHeadline = (await page.locator("h1.home-title").textContent()).trim();
    const beforeMatch = /^(\d+) things? needs? you$/.exec(beforeHeadline);
    const beforeCount = beforeMatch ? Number(beforeMatch[1]) : 1;

    await moveBtn.click();
    await page.waitForSelector(".home-needs .req-row.question", { state: "detached", timeout: 10000 });
    const afterHeadline = (await page.locator("h1.home-title").textContent()).trim();
    const expectedAfter = beforeCount - 1 <= 0
      ? "All quiet"
      : beforeCount - 1 === 1
        ? "1 thing needs you"
        : `${beforeCount - 1} things need you`;
    ok(afterHeadline === expectedAfter, `headline count lowered after answer (${afterHeadline} vs ${expectedAfter})`);
    await page.waitForFunction(() => document.activeElement?.matches("h1.home-title") ?? false, null, { timeout: 2000 });

    const toastOpen = page.locator(".toast", { hasText: "Sent to Website Relaunch" }).locator("button", { hasText: "Open" });
    await toastOpen.waitFor({ timeout: 10000 });
    await toastOpen.click();
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Website Relaunch"));
    await page.waitForSelector(".conv-current .conv-title >> text=Mobile QA date");
    await page.waitForSelector(".msg.mine .bubble >> text=Move QA to Tue 9 Mar", { timeout: 10000 });
    await page.waitForSelector(".msg .bot-text >> text=Demo mode", { timeout: 15000 });
    ok((await page.locator(".quick-replies").count()) === 0, "no quick replies after answering");
    await page.locator(".toast", { hasText: "Sent to Website Relaunch" }).waitFor({ state: "detached", timeout: 5000 });

    // Restore default auto-pinned team panel for subsequent desktop stages.
    await page.locator(".app-rail .ar-toggle").click();
    await page.waitForSelector("#app.panel-peek");
    await page.locator(".tree-pane .tree-pin-btn").click();
    await page.waitForSelector("#app.panel-pinned");
    await page.evaluate(() => localStorage.removeItem("peers.treeMode"));
  });

  await stage("command bar on Home starts a new conversation with the vault agent", async () => {
    ok((await page.locator(".home-head .capture").count()) === 0, "Home head has no .capture in ordinary mode");
    await page.locator(".home-head button.command-field").click();
    await page.waitForSelector(".palette.command-bar .cb-input");
    await page.locator('.command-bar .cb-modes button[data-mode="ask"]').click();
    await page.fill(".command-bar .cb-input", "Check what needs attention this week");
    await page.locator(".command-bar .cb-input").press("Enter");
    await page.waitForSelector(".palette.command-bar", { state: "detached" });
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Vault"));
    await page.waitForSelector(".msg.mine .bubble >> text=Check what needs attention this week");
    await page.waitForSelector(".msg .bot-text >> text=Demo mode", { timeout: 15000 });
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-capture-day.png") });
  });

  await stage("open a page from Files; its agent follows", async () => {
    await page.locator(".side-switch button", { hasText: "Files" }).click();
    await page.locator(".tree-row", { hasText: "Website Relaunch" }).first().click();
    await page.locator(".tree-row", { hasText: "Launch plan" }).click();
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
    await page.waitForSelector(".page-body .md-block");
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Website Relaunch"));
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-page-day.png") });
  });

  await stage("source toggle shows the file's text and returns to the page", async () => {
    const srcBtn = page.locator(".src-btn:not(.edit-btn)");
    await srcBtn.click();
    await page.waitForSelector("pre.source");
    const srcText = await page.locator("pre.source").textContent();
    ok(/Launch plan/.test(srcText) && /March 14/.test(srcText), "source view shows raw markdown text");
    ok((await srcBtn.getAttribute("aria-pressed")) === "true", "source button is pressed");
    ok((await page.locator(".page-head .tool-pill").isHidden()), "page tools hide in source view");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-source-day.png") });
    await srcBtn.click();
    await page.waitForSelector(".page-body .md-block");
    await page.waitForSelector("pre.source", { state: "detached" });
  });

  await stage("select text, ask, and see the agent's edit with a change bar", async () => {
    const r = await textRect(page, "Finish mobile QA");
    ok(r, "found the task text");
    await page.mouse.move(r.x + 1, r.y + r.h / 2);
    await page.mouse.down();
    await page.mouse.move(r.x + r.w - 1, r.y + r.h / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForSelector(".comment-pop textarea");
    await page.fill(".comment-pop textarea", "make this bold");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".page-body strong", { timeout: 15000 });
    await page.waitForSelector(".md-block.changed");
    await page.waitForSelector(".changed-note");
    await page.waitForSelector(".pin.applied", { timeout: 10000 });
    await openCompanion(page);
    await page.waitForSelector(".msg .bot-text >> text=Done (demo mode)", { timeout: 10000 });
    const note = await page.locator(".changed-note").textContent();
    ok(/Changed by Website Relaunch/.test(note), `the line says who changed it (${note})`);
    const byline = await page.locator(".page-meta").textContent();
    ok(/Website Relaunch/.test(byline), `the line above says who changed it (${byline})`);
    const changedBtns = await page.locator(".changed-note button").allTextContents();
    ok(
      changedBtns.indexOf("Undo change") >= 0 && changedBtns.indexOf("Undo change") < changedBtns.indexOf("Hide marks"),
      `Undo change sits before Hide marks (${changedBtns.join(", ")})`,
    );
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-changed-day.png") });
  });

  await stage("opening the page again shows no marks: you have seen it", async () => {
    await page.goto(`${baseUrl}/#/today`);
    await page.waitForSelector("h1.home-title");
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await page.waitForSelector(".page-body .md-block");
    await page.waitForSelector(".page-body strong");
    ok(!(await page.locator(".changed-note").count()), "no change line after looking");
    ok(!(await page.locator(".md-block.changed").count()), "no changed blocks after looking");
  });

  await stage("Home lists a changed page with Review after a note is applied", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Decisions.md")}`);
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Decisions");
    await page.waitForSelector(".page-body .md-block");
    const r = await textRect(page, "One contact form");
    ok(r, "found Decisions text");
    await page.mouse.move(r.x + 1, r.y + r.h / 2);
    await page.mouse.down();
    await page.mouse.move(r.x + r.w - 1, r.y + r.h / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForSelector(".comment-pop textarea");
    await page.fill(".comment-pop textarea", "make this bold");
    await page.keyboard.press("Enter");
    // Leave the page immediately so the agent's edit arrives while we are on Home.
    await page.locator(".app-rail .ar-btn[data-nav='home']").click();
    await page.waitForSelector("h1.home-title");
    await page.waitForSelector(".today h2 >> text=Changed since you looked", { timeout: 15000 });
    const row = page.locator(".queue-row", { hasText: "Decisions" });
    await row.waitFor({ timeout: 15000 });
    await row.locator("button", { hasText: "Review" }).waitFor();
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-home-review-day.png") });
    await row.locator("button", { hasText: "Review" }).click();
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Decisions");
    await page.waitForSelector(".page-body strong >> text=One contact form", { timeout: 10000 });
    await page.waitForSelector(".changed-note");
  });

  await stage("undo change puts back the old text, and History restores the agent's version", async () => {
    await page.locator(".changed-note button", { hasText: "Undo change" }).click();
    await page.waitForSelector(".modal >> text=Put this page back to how it was before Website Relaunch changed it?");
    await page.locator(".modal .actions button", { hasText: "Undo change" }).click();
    await page.waitForSelector(".toast >> text=Page restored", { timeout: 10000 });
    await page.waitForSelector(".toast button >> text=Undo", { timeout: 10000 });
    await page.waitForSelector(".page-body strong", { state: "detached", timeout: 10000 });
    ok((await page.locator(".page-body").textContent()).includes("One contact form"), "old text restored");
    ok(!(await page.locator(".changed-note").count()), "change marks cleared after restore");

    // Open History from the page's More menu and restore the agent's version.
    await page.locator(".page-head .page-actions [aria-label='More']").click();
    await page.waitForSelector(".menu button >> text=History");
    await page.locator(".menu button", { hasText: "History" }).click();
    await page.waitForSelector(".page-ver-menu .ver-row");
    const rows = page.locator(".page-ver-menu .ver-row");
    ok((await rows.count()) >= 3, `history lists current + agent + initial (${await rows.count()})`);
    ok((await rows.first().textContent()).includes("Current"), "first row marked Current");
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-history-day.png") });
    const agentRow = rows.filter({ hasText: "Website Relaunch" }).first();
    await agentRow.locator("button", { hasText: "Restore" }).click();
    await page.waitForSelector(".page-body strong >> text=One contact form", { timeout: 10000 });
    await page.waitForSelector(".toast >> text=Page restored", { timeout: 10000 });

    // Verify History uses each version's own `current` flag rather than row position (U1-5).
    const flagRoute = "**/api/file/versions*";
    await page.route(flagRoute, async (route) => {
      const resp = await route.fetch();
      const body = await resp.json();
      const shifted = body.versions.map((v, i) => ({ ...v, current: i === 1 }));
      await route.fulfill({ response: resp, json: { versions: shifted } });
    });
    try {
      await page.locator(".page-head .page-actions [aria-label='More']").click();
      await page.waitForSelector(".menu button >> text=History");
      await page.locator(".menu button", { hasText: "History" }).click();
      await page.waitForSelector(".page-ver-menu .ver-row");
      const flagRows = page.locator(".page-ver-menu .ver-row");
      ok(!(await flagRows.nth(0).textContent()).includes("Current"), "row 0 with current=false has no Current tag");
      ok((await flagRows.nth(0).locator("button", { hasText: "Restore" }).count()) === 1, "row 0 with current=false offers Restore");
      ok((await flagRows.nth(1).textContent()).includes("Current"), "row 1 with current=true is marked Current");
      ok((await flagRows.nth(1).locator("button", { hasText: "Restore" }).count()) === 0, "row 1 with current=true has no Restore button");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".page-ver-menu", { state: "detached" });
    } finally {
      await page.unroute(flagRoute);
    }
  });

  await stage("model chip: change effort for one conversation and keep it across reload", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
    await openCompanion(page);
    await page.waitForSelector(".model-chip");
    await page.waitForFunction(() => (document.querySelector(".model-chip")?.textContent ?? "").includes("Sonnet"));
    const chipAria = await page.locator(".model-chip").getAttribute("aria-label");
    ok(/Claude/i.test(chipAria ?? ""), `model chip aria-label keeps full model name (${chipAria})`);
    const before = (await page.locator(".model-chip").textContent()).trim();
    const target = /\bhigh\b/i.test(before) ? "low" : "high";
    // Keyboard open, choose, close returns focus to the chip.
    await page.locator(".model-chip").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector(".model-pop");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-model-day.png") });
    await page.locator(".model-pop .effort .chip", { hasText: new RegExp(`^${target}$`, "i") }).click();
    await page.waitForFunction((exp) => {
      const t = document.querySelector(".model-chip")?.textContent ?? "";
      return new RegExp(`\\b${exp}\\b`, "i").test(t);
    }, target, { timeout: 10000 });
    const after = (await page.locator(".model-chip").textContent()).trim();
    ok(after !== before, `model chip updated (${before} -> ${after})`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".model-pop", { state: "detached" });
    ok(await page.evaluate(() => document.activeElement?.classList.contains("model-chip")), "Escape returns focus to the model chip");
    // Changing one conversation leaves the agent's own default untouched when the box was not ticked.
    const agentDefModel = await page.evaluate(async () => {
      const s = await (await fetch("/api/state")).json();
      const bot = s.bots.find((b) => b.path === "Projects/Website Relaunch");
      const detail = await (await fetch(`/api/bots/${encodeURIComponent(bot.id)}`)).json();
      return detail.def.model ?? null;
    });
    ok(agentDefModel === null, `agent default stayed untouched (${JSON.stringify(agentDefModel)})`);
    await page.reload();
    await page.waitForSelector(".page-body .md-block");
    await openCompanion(page);
    await page.waitForSelector(".model-chip");
    await page.waitForFunction((exp) => {
      const t = document.querySelector(".model-chip")?.textContent ?? "";
      return new RegExp(`\\b${exp}\\b`, "i").test(t);
    }, target, { timeout: 10000 });
    await page.locator(".bot-head .companion-close-btn").click();
    await page.waitForSelector("#app:not(.companion-open)");
  });

  await stage("page tools in the header: Pen, a mark, and Send 1 comment", async () => {
    const penBtn = page.locator(".page-head .tool-pill .tool[aria-label^='Pen']");
    await activatePen(page);
    ok((await penBtn.getAttribute("aria-pressed")) === "true", "Pen in the header is active");
    const r = await blockRect(page, "Content locks on March 6");
    ok(r, "found the paragraph");
    await drawEllipse(page, r);
    await page.waitForSelector(".popover textarea", { timeout: 5000 });
    const target = await page.locator(".popover .target").textContent();
    ok(/Line/.test(target), `popover shows the resolved target (${target})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-marking-day.png") });
    await page.fill(".popover textarea", "turn into a table with owners");
    await page.locator(".popover button", { hasText: "Add to batch" }).click();
    const sendBtn = page.locator(".page-head .tool-pill .send");
    await sendBtn.waitFor();
    const sendLabel = (await sendBtn.textContent()).trim();
    ok(/Send 1$/.test(sendLabel) && (await sendBtn.getAttribute("aria-label"))?.startsWith("Send 1 comment to "), `header shows Send 1 with its full name (${sendLabel})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-header-tools-day.png") });
    await sendBtn.click();
    await page.waitForSelector(".page-body table >> text=Maya", { timeout: 15000 });
    await page.waitForSelector(".md-block.changed");
  });

  await stage("batch two notes and send them together", async () => {
    const penBtn = page.locator(".page-head .tool-pill .tool[aria-label^='Pen']");
    if ((await penBtn.getAttribute("aria-pressed")) !== "true") await activatePen(page);
    const a = await textRect(page, "Redirect old blog URLs");
    await drawEllipse(page, a);
    await page.waitForSelector(".popover textarea");
    await page.fill(".popover textarea", "delete this");
    await page.keyboard.press("Alt+Enter");
    await page.waitForSelector(".page-head .tool-pill .send");
    if ((await penBtn.getAttribute("aria-pressed")) !== "true") await activatePen(page);
    const b = await textRect(page, "Set up analytics goals");
    await drawEllipse(page, b);
    await page.waitForSelector(".popover textarea");
    await page.fill(".popover textarea", "make this bold");
    await page.locator(".popover button", { hasText: "Add to batch" }).click();
    const label = await page.locator(".page-head .tool-pill .send").textContent();
    ok(/Send 2/.test(label), `header shows two queued notes (${label})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-batch-day.png") });
    await page.locator(".page-head .tool-pill .send").click();
    await page.waitForFunction(() => !document.body.innerText.includes("Redirect old blog URLs"), null, { timeout: 15000 });
    await page.waitForSelector(".page-body strong >> text=Set up analytics goals");
  });

  await stage("agents view: chat moves agent to top of its group; opening a page nests its files", async () => {
    await page.locator(".side-switch button", { hasText: "Agents" }).click();
    await page.waitForSelector(".tree-scroll .agent-row");
    // Health sits last alphabetically in Areas before any chat.
    await page.locator(".agent-row .agent-main", { hasText: "Health" }).click();
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Health"));
    await openCompanion(page);
    await page.waitForSelector(".composer textarea");
    await page.fill(".composer textarea", "Summarise my sleep notes");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".msg .bot-text >> text=Demo mode", { timeout: 15000 });
    // Health now sits first under Areas, is no longer quiet, and shows its latest line.
    await page.waitForFunction(() => {
      const labels = [...document.querySelectorAll(".tree-scroll .sec-label")];
      const areas = labels.find((el) => el.textContent?.trim() === "Areas");
      const firstRow = areas?.nextElementSibling;
      return firstRow?.classList.contains("agent-row")
        && firstRow.querySelector(".n")?.textContent?.trim() === "Health"
        && !firstRow.classList.contains("quiet")
        && Boolean(firstRow.querySelector(".last")?.textContent?.trim());
    }, null, { timeout: 10000 });
    // Opening a page marks its agent selected and nests its files directly beneath it.
    await page.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Weekly review");
    await page.waitForSelector(".agent-row.selected .n >> text=Health");
    await page.waitForSelector(".agent-files .tree-row >> text=Weekly review");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-agents-day.png") });
  });

  await stage("group chips filter the Agents list and toggle back", async () => {
    const projectsChip = page.locator(".grp-filter .chip[data-group='Projects']");
    await projectsChip.waitFor();
    const totalBefore = await page.locator(".tree-scroll .agent-row").count();
    await projectsChip.click();
    ok((await projectsChip.getAttribute("aria-pressed")) === "true", "Projects chip is pressed");
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll(".tree-scroll .agent-row .n")].map((el) => el.textContent?.trim());
      return names.includes("Website Relaunch") && !names.includes("Health") && !names.includes("Finances");
    });
    const filteredCount = await page.locator(".tree-scroll .agent-row").count();
    ok(filteredCount < totalBefore, `filtering reduced rows (${filteredCount} < ${totalBefore})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-groups-day.png") });
    await projectsChip.click();
    ok((await projectsChip.getAttribute("aria-pressed")) === "false", "second click clears filter");
    await page.waitForFunction(() => {
      const names = [...document.querySelectorAll(".tree-scroll .agent-row .n")].map((el) => el.textContent?.trim());
      return names.includes("Health") && names.includes("Finances");
    });
  });

  await stage("tasks screen lists open tasks and opens the task's page", async () => {
    await page.locator(".app-rail .ar-btn[data-nav='tasks']").click();
    await page.waitForSelector(".tasks-view h1");
    const soilTask = page.locator(".tasks-view .task-item .task-main", { hasText: "Order soil for the raised beds" });
    await soilTask.waitFor({ timeout: 10000 });
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-tasks-day.png") });
    await soilTask.click();
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Garden beds");
    await page.waitForSelector(".page-body .md-block");
  });

  await stage("conversations: notes started their own; a new one; @mention reaches another agent", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
    await openCompanion(page);
    await page.locator(".conv-current").click();
    await page.waitForSelector(".conv-list .conv-open");
    const n = await page.locator(".conv-list .conv-open").count();
    ok(n >= 3, `each notes send is its own conversation (${n})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-conversations-day.png") });
    await page.locator(".bot-head [aria-label='New conversation']").click();
    await page.waitForSelector(".composer textarea");
    await page.fill(".composer textarea", "@Finances can we afford a launch party?");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".msg .bot-text >> text=Demo mode", { timeout: 15000 });
    const title = await page.locator(".conv-current .conv-title").textContent();
    ok(/@Finances can we afford/.test(title), `the new conversation is titled from its first message (${title})`);
    await page.waitForSelector(".toast >> text=Also sent to Finances");
    await page.locator(".toast button", { hasText: "Open" }).click();
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Finances"));
    await page.waitForSelector(".msg.mine .bubble >> text=can we afford a launch party");
    const ctx = await page.locator(".msg.mine .ctx").first().textContent();
    ok(/from Website Relaunch/.test(ctx), `the mention says where it came from (${ctx})`);
    await page.waitForSelector(".thread .card.peer >> text=Open that conversation");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-mention-day.png") });
  });

  await stage("chat: remember a preference; it shows in Memory", async () => {
    await page.fill(".composer textarea", "Please remember that I like summaries under five bullets");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".msg .bot-text >> text=I will remember", { timeout: 15000 });
    await page.locator(".bot-head [aria-label='More']").click();
    await page.waitForSelector(".menu button");
    ok((await page.locator(".menu button", { hasText: "Open this conversation in T3" }).count()) === 0, "no Open in T3 item in demo mode");
    await page.locator(".menu button", { hasText: "Agent settings" }).click();
    await page.waitForSelector(".bot-settings #bot-memory >> text=summaries under five bullets");
    ok(await page.locator(".bot-settings #bot-triggers").count(), "triggers are on the settings page");
    ok(await page.locator(".bot-settings #bot-setup").count(), "instructions and model are on the settings page");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-bot-settings-day.png") });
  });

  await stage("an Org page with its own agent: task states, planning, drawers", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Garden beds.org")}`);
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Garden beds");
    await page.waitForSelector(".todo-kw.todo-next >> text=NEXT");
    await page.waitForSelector(".planning .plan-deadline");
    await page.waitForSelector(".page-body details.org-drawer summary >> text=Properties");
    const box = await page.locator(".page-body details.org-drawer").boundingBox();
    const body = await page.locator(".page-body").boundingBox();
    ok(box && body && box.x >= body.x && box.x < body.x + body.width, "the drawer sits in the page, not over it");
    await page.waitForSelector(".page-body table >> text=Tomatoes, basil");
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Garden beds"));
    const status = await page.locator(".bot-id .status").textContent();
    ok(/Idle/.test(status), `page agent status is readable (${status})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-org-day.png") });
  });

  await stage("give any folder an agent from its menu", async () => {
    await page.goto(`${baseUrl}/#/today`);
    await page.waitForSelector("h1.home-title");
    await page.locator(".side-switch button", { hasText: "Files" }).click();
    await page.locator(".tree-row", { hasText: "Reading Notes" }).first().click({ button: "right" });
    await page.locator(".menu button", { hasText: "Give this folder an agent" }).click();
    await page.waitForSelector(".toast >> text=now looks after Resources/Reading Notes");
    await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Reading Notes"));
    const row = page.locator(".tree-row", { hasText: "Reading Notes" }).first();
    ok(await row.locator(".crew").count(), "the folder shows its agent in the tree");
    await page.locator(".tree-row", { hasText: "Reading Notes" }).first().click({ button: "right" });
    await page.locator(".menu button", { hasText: "Remove agent" }).click();
    await page.locator(".modal .actions button", { hasText: "Remove" }).click();
    await page.waitForSelector(".toast >> text=removed");
  });

  await stage("Settings shows the Notifications card, state line, switches and quiet hours", async () => {
    await page.goto(`${baseUrl}/#/settings`);
    await page.waitForSelector("#settings-notifications .push-state");
    const navLabels = await page.locator(".settings-nav button").allTextContents();
    ok(navLabels.indexOf("Notifications") === navLabels.indexOf("You") + 1, `Notifications chip follows You (${navLabels.join(", ")})`);
    const stateText = (await page.locator("#settings-notifications .push-state").textContent()).trim();
    const hasTurnOn = (await page.locator("#settings-notifications button", { hasText: "Turn on notifications" }).count()) > 0;
    const hasReason = /HTTPS|Home Screen|support push|blocked/i.test(stateText);
    ok(hasTurnOn || hasReason, `Notifications state line gives a reason or button (${stateText})`);
    for (const label of ["An agent asks a question", "An agent needs your OK", "An agent replied", "A run failed"]) {
      ok(await page.locator(`#settings-notifications button[role="switch"][aria-label="${label}"]`).count() === 1, `switch "${label}" is shown`);
    }
    const tzText = (await page.locator("#settings-notifications .push-quiet-tz").textContent()).trim();
    ok(tzText.startsWith("Time zone: ") && tzText.length > "Time zone: ".length, `browser time zone shown (${tzText})`);

    // Settings canvas check: Notifications card fits with no horizontal overflow and nav chips jump cleanly.
    const settingsFit = await page.evaluate(() => {
      const scroller = document.querySelector(".page-scroll");
      const settings = document.querySelector(".settings");
      const notif = document.querySelector("#settings-notifications");
      const pane = document.querySelector(".page-pane");
      const sr = settings.getBoundingClientRect();
      const pr = pane.getBoundingClientRect();
      const nr = notif.getBoundingClientRect();
      return {
        scrollerOverflow: scroller.scrollWidth - scroller.clientWidth,
        settingsOverflow: settings.scrollWidth - settings.clientWidth,
        notifOverflow: notif.scrollWidth - notif.clientWidth,
        fitsPane: nr.left >= pr.left - 1 && nr.right <= pr.right + 1 && sr.width <= 1280,
      };
    });
    ok(
      settingsFit.scrollerOverflow <= 1 && settingsFit.settingsOverflow <= 1 && settingsFit.notifOverflow <= 1 && settingsFit.fitsPane,
      `Settings Notifications card fits cleanly inside L1 canvas (${JSON.stringify(settingsFit)})`,
    );
    await page.locator(".settings-nav button", { hasText: "Notifications" }).click();
    await page.waitForFunction(() => {
      const card = document.getElementById("settings-notifications");
      const scroller = document.querySelector(".page-scroll");
      const nav = document.querySelector(".settings-nav");
      if (!card || !scroller || !nav) return false;
      const cr = card.getBoundingClientRect();
      const sr = scroller.getBoundingClientRect();
      const nr = nav.getBoundingClientRect();
      return cr.top >= nr.bottom - 4 && cr.top < sr.bottom - 40;
    });

    // Toggle a switch and quiet hours, verify they persist to /api/push, then restore defaults
    const replySw = page.locator('#settings-notifications button[role="switch"][aria-label="An agent replied"]');
    await replySw.click();
    await page.waitForFunction(() => document.querySelector('#settings-notifications button[role="switch"][aria-label="An agent replied"]')?.getAttribute("aria-checked") === "false");
    const quietSw = page.locator('#settings-notifications button[role="switch"][aria-label="Quiet hours"]');
    await quietSw.click();
    await page.waitForFunction(() => document.querySelector('#settings-notifications button[role="switch"][aria-label="Quiet hours"]')?.getAttribute("aria-checked") === "true");
    const savedPush = await page.evaluate(async () => (await fetch("/api/push")).json());
    ok(savedPush.prefs?.replies === false, "replies switch persisted");
    ok(Boolean(savedPush.prefs?.quiet?.from && savedPush.prefs?.quiet?.to && savedPush.prefs?.quiet?.tz), "quiet hours persisted");
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-settings-notifications-day.png") });
    await replySw.click();
    await quietSw.click();
    await page.waitForFunction(() => document.querySelector('#settings-notifications button[role="switch"][aria-label="Quiet hours"]')?.getAttribute("aria-checked") === "false");
    await settled(page);

    // Fix 6 + L1 companion rules (C4): opening #/chat/<bot>/<thread> shows the conversation as the
    // open companion, replaces the hash with the current route, and preserves C4 rules afterwards.
    const pushTarget = await page.evaluate(async () => {
      const st = await (await fetch("/api/state")).json();
      for (const b of st.bots || []) {
        const res = await (await fetch(`/api/bots/${encodeURIComponent(b.id)}/threads`)).json();
        if (res.threads && res.threads.length) return { botId: b.id, botName: b.name, threadId: res.threads[0].id };
      }
      return null;
    });
    ok(Boolean(pushTarget), "found a conversation to test #/chat/<bot>/<thread> replacement");
    if (pushTarget) {
      const chatHash = `#/chat/${encodeURIComponent(pushTarget.botId)}/${encodeURIComponent(pushTarget.threadId)}`;
      const waitOpenPushCompanion = async (name) => {
        await page.waitForSelector("#app.companion-open:not(.has-dock) .bot-pane .thread");
        await page.waitForFunction((botName) => {
          const pane = document.querySelector(".bot-pane");
          const head = document.querySelector(".bot-head");
          if (!pane || pane.inert || getComputedStyle(pane).display === "none") return false;
          if (!head || head.classList.contains("hidden")) return false;
          return Boolean(document.querySelector(".bot-id .name")?.textContent?.includes(botName));
        }, name);
      };

      // 1. From Settings: opens companion, replaces hash with #/settings, close dismisses it (C4.5).
      await page.evaluate((h) => { location.hash = h; }, chatHash);
      await waitOpenPushCompanion(pushTarget.botName);
      const hashAfterInApp = await page.evaluate(() => location.hash);
      ok(hashAfterInApp === "#/settings", `push chat hash replaced with current route (${hashAfterInApp})`);
      await page.locator(".bot-head .companion-close-btn").click();
      await page.waitForSelector("#app:not(.companion-open):not(.has-dock)");

      // 2. From Home: opens companion, replaces hash with #/today, close and route change follow C4.5.
      await page.goto(`${baseUrl}/#/today`);
      await page.waitForSelector("#app.home:not(.companion-open):not(.has-dock) .today");
      await page.evaluate((h) => { location.hash = h; }, chatHash);
      await waitOpenPushCompanion(pushTarget.botName);
      const hashAfterHome = await page.evaluate(() => location.hash);
      ok(hashAfterHome === "#/today", `push chat from Home replaced hash with #/today (${hashAfterHome})`);
      await page.locator(".bot-head .companion-close-btn").click();
      await page.waitForSelector("#app.home:not(.companion-open):not(.has-dock)");
      await page.evaluate((h) => { location.hash = h; }, chatHash);
      await waitOpenPushCompanion(pushTarget.botName);
      await page.goto(`${baseUrl}/#/tasks`);
      await page.waitForSelector("#app:not(.companion-open):not(.has-dock) .tasks-view");

      // 3. From a quiet agent's page: companion opens from dock state, replaces hash with page route,
      //    and C4.3 (close brings dock back), C4.4/C4.1 (other quiet agent closes with dock), C4.5 (Home closes) hold.
      const healthHash = `#/p/${encodeURI("Areas/Health/Weekly review.md")}`;
      await page.goto(`${baseUrl}/${healthHash}`);
      await page.waitForSelector("#app.has-dock:not(.companion-open) .page-body .md-block");
      await page.evaluate((h) => { location.hash = h; }, chatHash);
      await waitOpenPushCompanion(pushTarget.botName);
      const hashAfterPage = await page.evaluate(() => location.hash);
      ok(hashAfterPage === healthHash, `push chat from agent page replaced hash with page route (${hashAfterPage})`);
      await page.locator(".bot-head .companion-close-btn").click();
      await page.waitForSelector("#app.has-dock:not(.companion-open)");
      await page.evaluate((h) => { location.hash = h; }, chatHash);
      await waitOpenPushCompanion(pushTarget.botName);
      await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Garden beds.org")}`);
      await page.waitForSelector("#app.has-dock:not(.companion-open) .page-body");

      // 4. From a Space with Comments tab active: push chat switches back to the Chat tab so the thread is shown.
      const spaceHash = `#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`;
      await page.goto(`${baseUrl}/${spaceHash}`);
      await page.waitForSelector(".app-view .app-frame");
      const spaceOpen = await page.evaluate(() => document.getElementById("app")?.classList.contains("companion-open") ?? false);
      if (!spaceOpen) {
        await page.locator(".companion-dock").click();
        await page.waitForSelector("#app.companion-open");
      }
      await seedSpaceCommentView(page, "push-comment");
      await page.locator(".pane-tabs button[data-pane-tab='comments']").click();
      await page.waitForFunction(() => document.querySelector(".bot-head")?.classList.contains("hidden") === true);
      await page.evaluate((h) => { location.hash = h; }, chatHash);
      await waitOpenPushCompanion(pushTarget.botName);
      const hashAfterSpace = await page.evaluate(() => location.hash);
      ok(hashAfterSpace === spaceHash, `push chat from Space Comments tab switched to Chat and kept route (${hashAfterSpace})`);

      // 5. Cold navigation to #/chat/<bot>/<thread> opens companion, replaces hash with #/today,
      //    and reload stays on Home without reopening companion.
      await page.goto("about:blank");
      await page.goto(`${baseUrl}/${chatHash}`);
      await waitOpenPushCompanion(pushTarget.botName);
      const hashAfterLoad = await page.evaluate(() => location.hash);
      ok(hashAfterLoad === "#/today", `cold push chat hash replaced with #/today (${hashAfterLoad})`);
      await page.reload();
      await page.waitForSelector(".today");
      const hashAfterReload = await page.evaluate(() => location.hash);
      ok(!hashAfterReload.startsWith("#/chat/"), `reload does not keep #/chat/ hash (${hashAfterReload})`);
      ok(
        await page.evaluate(() => {
          const app = document.getElementById("app");
          return Boolean(app?.classList.contains("home") && !app.classList.contains("companion-open") && !app.classList.contains("has-dock"));
        }),
        "reload stays on Home without reopening companion",
      );
    }

    // Fix 7 & Fix 3 UI: Settings card reconciles browser subscription, shows last_error, and handles dismissed permission prompt.
    const pushPage = await desktop.newPage();
    watch(pushPage, "push-settings");
    try {
      const defaultPrefs = { asks: true, waiting: true, replies: true, failures: true, quiet: null };
      let mockStatus = { available: true, public_key: "B".repeat(87), subscribed: true, last_error: "The push service returned an error (HTTP 500).", prefs: defaultPrefs };
      let deletedServerSub = 0;

      await pushPage.route("**/api/push", async (route) => {
        if (route.request().method() === "GET") {
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockStatus) });
          return;
        }
        await route.continue();
      });
      await pushPage.route("**/api/push/subscription", async (route) => {
        if (route.request().method() === "DELETE") {
          deletedServerSub++;
          mockStatus = { ...mockStatus, subscribed: false };
          delete mockStatus.last_error;
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, subscribed: false }) });
          return;
        }
        await route.continue();
      });

      await pushPage.addInitScript(() => {
        window.__pushMock = { permission: "granted", hasSub: false };
        Object.defineProperty(window, "Notification", {
          configurable: true,
          value: {
            get permission() { return window.__pushMock.permission; },
            requestPermission: async () => window.__pushMock.permission,
          },
        });
        Object.defineProperty(window, "PushManager", { configurable: true, value: function PushManager() {} });
        const sw = {
          register: async () => ({ update: async () => {} }),
          getRegistration: async () => ({
            pushManager: {
              getSubscription: async () => (window.__pushMock.hasSub ? { endpoint: "https://fcm.googleapis.com/fcm/send/mock" } : null),
            },
          }),
          addEventListener: () => {},
        };
        Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: sw });
      });

      // 1. Server says subscribed, browser has NO subscription -> card says "Off" and removes server record.
      await pushPage.goto(`${baseUrl}/#/settings`);
      await pushPage.waitForSelector("#settings-notifications .push-state");
      ok((await pushPage.locator("#settings-notifications .push-state").textContent()).trim() === "Off", "missing browser subscription shows Off");
      ok(deletedServerSub === 1, `missing browser subscription removes server record (deletes=${deletedServerSub})`);
      ok((await pushPage.locator("#settings-notifications button", { hasText: "Turn on notifications" }).count()) === 1, "Turn on button shown when browser subscription is missing");

      // 2. Owner closes permission prompt without answering -> card says "You didn't allow notifications yet." and keeps button.
      await pushPage.evaluate(() => { window.__pushMock.permission = "default"; });
      await pushPage.locator("#settings-notifications button", { hasText: "Turn on notifications" }).click();
      await pushPage.waitForFunction(() => document.querySelector("#settings-notifications .push-state")?.textContent?.trim() === "You didn't allow notifications yet.");
      ok((await pushPage.locator("#settings-notifications button", { hasText: "Turn on notifications" }).count()) === 1, "dismissed permission prompt keeps Turn on button");

      // 3. Both server and browser have subscription + last_error -> card says "On for this device" and shows last_error underneath.
      mockStatus = { available: true, public_key: "B".repeat(87), subscribed: true, last_error: "The push service returned an error (HTTP 500).", prefs: defaultPrefs };
      await pushPage.evaluate(() => {
        window.__pushMock.permission = "granted";
        window.__pushMock.hasSub = true;
      });
      await pushPage.goto(`${baseUrl}/#/today`);
      await pushPage.goto(`${baseUrl}/#/settings`);
      await pushPage.waitForFunction(() => document.querySelector("#settings-notifications .push-state")?.textContent?.trim() === "On for this device");
      const errText = (await pushPage.locator("#settings-notifications .push-error").textContent()).trim();
      ok(errText.includes("HTTP 500"), `Settings card shows last_error under state line (${errText})`);
    } finally {
      await pushPage.close();
    }
  });

  await stage("night theme", async () => {
    await page.goto(`${baseUrl}/#/settings`);
    await page.locator(".seg button", { hasText: "Night" }).click();
    ok(await page.evaluate(() => document.documentElement.dataset.theme === "night"), "night tokens applied");
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await page.waitForSelector(".page-body .md-block");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-page-night.png") });
    await activatePen(page);
    const r = await blockRect(page, "Launch the new website");
    await drawEllipse(page, r);
    await page.waitForSelector(".popover textarea");
    await page.fill(".popover textarea", "shorten this");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-marking-night.png") });
    await page.keyboard.press("Escape");
    await waitForAsync(page, async () => {
      const { store } = await import("/web/state.ts");
      return store.get().notes.some((item) => item.status === "draft" && item.instruction === "shorten this");
    }, undefined, "Escape to save the shorten-this draft");
    const discard = page.locator(".tool-pill .discard");
    if (await discard.isVisible()) await discard.click();
    else {
      await page.locator('header.page-head [aria-label="More"]').click();
      await page.locator(".menu button", { hasText: "Discard 1 comment" }).click();
    }
    await page.waitForSelector(".pin.draft", { state: "detached" });
  });

  await stage("open a PDF and mark a region", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Q1 Tax Filing/Income summary revised.pdf")}`);
    await page.waitForFunction(() => {
      const frame = document.querySelector(".page-frame");
      const canvas = frame?.querySelector('.pdf-page[data-page="1"] canvas');
      const ink = frame?.querySelector(".ink-layer");
      // The canvas has a default width even before PDF.js paints the page.
      if (!canvas || !ink || !canvas.getContext("2d")?.getImageData(8, 8, 1, 1).data[3]) return false;
      const paper = canvas.getBoundingClientRect();
      const layer = ink.getBoundingClientRect();
      return paper.width > 0 && paper.height > 0
        && layer.left <= paper.left && layer.right >= paper.right
        && layer.top <= paper.top && layer.bottom >= paper.bottom;
    }, null, { timeout: 20000 });
    const box = await page.locator(".pdf-page").first().boundingBox();
    await activatePen(page);
    await drawEllipse(page, { x: box.x + 40, y: box.y + 120, w: 300, h: 60 });
    await page.waitForSelector(".popover");
    const target = await page.locator(".popover .target").textContent();
    ok(/Page 1/.test(target), `PDF mark resolves to a page (${target})`);
    await page.fill(".popover textarea", "Extract to notes");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".pin.answered", { timeout: 15000 });
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-pdf-night.png") });
  });

  await stage("search with ⌘K", async () => {
    await page.keyboard.press("Meta+k");
    await page.waitForSelector(".palette .cb-input");
    await page.keyboard.type("budget");
    await page.waitForSelector(".palette .group >> text=In pages", { timeout: 10000 });
    const hitRow = page.locator(".palette .item", { hasText: "and 2 more in this page" }).first();
    await hitRow.waitFor({ timeout: 10000 });
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-search-night.png") });
    await hitRow.click();
    await page.waitForFunction(() => location.hash.includes("Budget"));
    await page.waitForSelector(".page-body table");
    await page.waitForSelector(".page-body [data-line='15-15']");
    const lineVisible = await page.evaluate(() => {
      const sc = document.querySelector(".page-scroll");
      const el = document.querySelector(".page-body [data-line='15-15']");
      if (!sc || !el) return false;
      const sr = sc.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      return er.bottom >= sr.top && er.top <= sr.bottom && (el.textContent ?? "").includes("monthly budget");
    });
    ok(lineVisible, "search opened Budget 2026 scrolled to the matching line");
  });

  await stage("Home lists what changed since you looked", async () => {
    // An edit from outside Peers (an editor, a sync): Home and the tree show it.
    appendFileSync(join(vault, "Areas/Family/Birthdays.md"), "\n- Grandma: 3 May\n");
    await page.goto(`${baseUrl}/#/today`);
    await page.waitForSelector(".today h2 >> text=Changed since you looked");
    await page.waitForSelector(".queue-row >> text=Birthdays", { timeout: 10000 });
    const by = await page.locator(".queue-row", { hasText: "Birthdays" }).textContent();
    ok(/outside Peers/.test(by), `credited to outside Peers (${by})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-home-night.png") });
  });

  await stage("an app: the projects board reads the vault in a sandbox and cannot act as you", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Dashboards/Projects board/index.html")}`);
    await page.waitForSelector(".app-view .app-frame");
    const board = page.frameLocator(".app-frame");
    await board.locator(".card").first().waitFor({ timeout: 10000 });
    const cards = await board.locator(".card").count();
    ok(cards === 4, `a card per project (${cards})`);
    ok(await board.locator(".card li", { hasText: "Order soil" }).count() === 1, "the Org project's NEXT task is on the board");
    ok(await page.locator(".app-chip.offline").count() === 1, "offline until the owner allows more");
    ok(await page.locator(".tool-pill:not(.hidden)").count() === 0, "no pen tools on an app");
    const frame = page.frames().find((f) => f.url().includes("/apps/"));
    ok(frame, "the app frame");
    probing = true;
    const probe = await frame.evaluate(async () => {
      const out = {};
      try { out.cookie = document.cookie; } catch { out.cookie = "blocked"; }
      try { out.storage = localStorage.length; } catch { out.storage = "blocked"; }
      try { out.parent = parent.document.title; } catch { out.parent = "blocked"; }
      try { out.api = (await fetch("/api/state")).status; } catch { out.api = "blocked"; }
      try { out.internet = (await fetch("https://example.com/")).status; } catch { out.internet = "blocked"; }
      out.theme = document.documentElement.dataset.theme;
      return out;
    });
    probing = false;
    ok(probe.cookie === "blocked" && probe.storage === "blocked" && probe.parent === "blocked", `an opaque origin (${JSON.stringify(probe)})`);
    ok(probe.api === "blocked" && probe.internet === "blocked", `no API and no internet (${JSON.stringify(probe)})`);
    ok(probe.theme === "night", `the app follows Peers' theme (${probe.theme})`);
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-app-night.png") });
    // Asking the agent goes through you.
    await board.locator(".card .ask").first().click();
    await page.waitForSelector(".modal >> text=Send this to");
    await page.locator(".modal .actions button.primary").click();
    await page.waitForSelector(".bot-pane >> text=What should happen next", { timeout: 10000 });
    // A card opens its project in Peers.
    await board.locator(".card h2 a").first().click();
    await page.waitForFunction(() => decodeURI(location.hash).includes("/p/Projects/"));
    await page.waitForSelector(".page-body .md-block");
  });

  await stage("an app with a server: allow it, add an expense, find it in the vault", async () => {
    // Until it is allowed, the app's calls to its server are refused: that is the point.
    probing = true;
    await page.goto(`${baseUrl}/#/p/${encodeURI("Areas/Finances/Expense log/index.html")}`);
    await page.waitForSelector(".app-ask >> text=run its server");
    const logFrame = page.frameLocator(".app-frame");
    await logFrame.locator("#status").waitFor({ state: "attached" });
    await page.locator(".app-ask button", { hasText: "Allow" }).click();
    await page.waitForSelector(".app-ask.hidden", { state: "attached" });
    await logFrame.locator("#totals", { hasText: "Nothing logged yet" }).waitFor({ timeout: 15000 });
    probing = false;
    await logFrame.locator("input[name=amount]").fill("42.50");
    await logFrame.locator("input[name=category]").fill("groceries");
    await logFrame.locator("input[name=note]").fill("market");
    await logFrame.locator("button[type=submit]").click();
    await logFrame.locator("#rows td", { hasText: "groceries" }).waitFor({ timeout: 10000 });
    const csv = readFileSync(join(vault, "Areas/Finances/Expense log/data/expenses.csv"), "utf8");
    ok(/groceries/.test(csv) && /42\.50/.test(csv), `saved in the app's data folder (${csv.trim()})`);
    await page.waitForSelector(".app-chip.server.running");
    await settled(page);

    await page.screenshot({ path: join(SHOTS, "desktop-app-server-night.png") });
    await page.locator(".app-chip.server").click();
    await page.waitForSelector(".modal .app-log >> text=expense log on port");
    await page.locator(".modal .actions button", { hasText: "Close" }).click();
  });

  await stage("a space: the project space loads with the kit and no errors", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
    await page.waitForSelector(".app-view .app-frame");
    const space = page.frameLocator(".app-frame");
    await space.locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor({ timeout: 10000 });
    const cardCount = await space.locator("[data-card]").count();
    ok(cardCount === 6, `project space shows 6 cards (${cardCount})`);
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-space-night.png") });
  });

  await stage("level switch: step Space, Notes, Sources; keyboard arrows; agent row opens space", async () => {
    const seg = page.locator(".page-head .level-seg[role='tablist']");
    await seg.waitFor();
    ok((await seg.locator("button[data-level='space']").getAttribute("aria-selected")) === "true", "Space selected on space");
    await seg.locator("button[data-level='sources'] .count").waitFor({ timeout: 10000 });
    const notesCount = Number((await seg.locator("button[data-level='notes'] .count").textContent()).trim());
    const sourcesCount = Number((await seg.locator("button[data-level='sources'] .count").textContent()).trim());
    ok(notesCount >= 4, `Notes count shown (${notesCount})`);
    ok(sourcesCount >= 3, `Sources count shown (${sourcesCount})`);

    // Arrow keys step through the tablist: Space -> Notes -> Sources.
    await seg.locator("button[data-level='space']").focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector(".page-body .md-block");
    ok((await seg.locator("button[data-level='notes']").getAttribute("aria-selected")) === "true", "Notes selected after ArrowRight");

    await page.keyboard.press("ArrowRight");
    await page.waitForSelector(".sources-view .source-row");
    ok((await seg.locator("button[data-level='sources']").getAttribute("aria-selected")) === "true", "Sources selected after second ArrowRight");
    ok(page.url().includes("#/sources/"), "URL is the Sources route");
    const sourceRows = await page.locator(".sources-view .source-row").count();
    ok(sourceRows >= 3, `Sources list shows cited sources (${sourceRows})`);
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-sources-night.png") });

    // Clicking a source row opens that source page; the Vault agent owns Sources/ so no level switch appears.
    await page.locator(".sources-view .source-row", { hasText: "Kickoff" }).first().click();
    await page.waitForSelector(".page-body .md-block");
    ok((await page.locator(".level-seg").count()) === 0, "no level switch on a source owned by an agent without a space");

    // Clicking an agent with a space in the Agents sidebar opens its space.
    await page.locator(".side-switch button", { hasText: "Agents" }).click();
    await page.locator(".agent-row .agent-main", { hasText: "Website Relaunch" }).click();
    await page.waitForSelector(".app-view .app-frame");
    ok(decodeURI(page.url()).includes("Website Relaunch/Space/index.html"), "clicking agent with a space opens its space");

    // An agent without a space shows no level switch.
    await page.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
    await page.waitForSelector(".page-body .md-block");
    ok((await page.locator(".level-seg").count()) === 0, "agent without a space has no level switch");
  });

  await stage("trail pane: from Launch plan opens temporary trail with notes and sources, jumps to heading, Back to chat and Escape close", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
    await page.waitForSelector(".app-view .app-frame");
    await openCompanion(page);
    await seedSpaceCommentView(page, "trail-comment");
    await page.waitForSelector(".pane-tabs[role='tablist']");
    ok((await page.locator(".pane-tabs button[data-pane-tab='chat']").getAttribute("aria-selected")) === "true", "Chat tab selected initially");

    const space = page.frameLocator(".app-frame");
    await space.locator("[data-card='timeline'] .pk-from").click();
    await page.waitForSelector(".trail .trail-head h2 >> text=Where this comes from");
    ok(await page.locator(".pane-tabs").isHidden(), "pane tabs hide while trail is open");
    ok((await page.locator(".pane-bar.hidden").count()) === 1, "pane bar hides while trail is open");
    await space.locator("[data-card='timeline'].pk-picked").waitFor({ timeout: 5000 });
    await page.waitForSelector(".trail .lvl button.lvl-item >> text=Launch plan");
    await page.waitForSelector(".trail .lvl button.lvl-item >> text=Kickoff notes");
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-trail-night.png") });

    // Back to chat closes the trail, clears traced card outline, and restores pane tabs with Chat selected.
    await page.locator(".trail .trail-head button", { hasText: "Back to chat" }).click();
    await page.waitForSelector(".trail", { state: "detached" });
    await space.locator("[data-card='timeline'].pk-picked").waitFor({ state: "detached", timeout: 5000 });
    await page.waitForSelector(".pane-tabs[role='tablist']");
    ok((await page.locator(".pane-tabs button[data-pane-tab='chat']").getAttribute("aria-selected")) === "true", "Back to chat returns to Chat tab");
    ok((await page.locator(".pane-tabs button[data-pane-tab='activity']").count()) === 0, "Activity tab is not rendered");

    // Escape also closes the trail, clears traced card outline, and returns to Chat.
    await space.locator("[data-card='timeline'] .pk-from").click();
    await page.waitForSelector(".trail .trail-head h2 >> text=Where this comes from");
    await space.locator("[data-card='timeline'].pk-picked").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForSelector(".trail", { state: "detached" });
    await space.locator("[data-card='timeline'].pk-picked").waitFor({ state: "detached", timeout: 5000 });
    ok((await page.locator(".pane-tabs button[data-pane-tab='chat']").getAttribute("aria-selected")) === "true", "Escape returns to Chat tab");

    // Reopen the trail and visit the note at Milestones. This note has comments from earlier stages.
    await space.locator("[data-card='timeline'] .pk-from").click();
    await page.waitForSelector(".trail .lvl button.lvl-item >> text=Launch plan");
    await page.locator(".trail .lvl button.lvl-item", { hasText: "Launch plan" }).first().click();
    await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
    await page.waitForSelector(".page-body .md-block");
    await page.locator(".pane-tabs button[data-pane-tab='comments']").waitFor();
    ok((await page.locator(".pane-tabs button[data-pane-tab='chat']").getAttribute("aria-selected")) === "true", "note with comments shows the tabs and starts on Chat");
  });

  await stage("card comments: send a Timeline comment, show its state, and find its applied outcome", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
    await page.waitForSelector(".app-view .app-frame");
    await page.waitForSelector("header.page-head .comment-btn");
    await openCompanion(page);

    // The empty space keeps the chat's full height.
    ok((await page.locator(".pane-tabs button[data-pane-tab='comments']").count()) === 0, "no Comments tab before the first comment");

    // Pressing Comment enters comment mode and Escape cancels it.
    const commentBtn = page.locator("header.page-head .comment-btn");
    await commentBtn.click();
    ok((await commentBtn.getAttribute("aria-pressed")) === "true", "Comment button is pressed");
    await page.keyboard.press("Escape");
    ok((await commentBtn.getAttribute("aria-pressed")) === "false", "Escape cancels comment mode");

    // Enter comment mode, pick the Timeline card, write a sentence, and Send.
    await commentBtn.click();
    const space = page.frameLocator(".app-frame");
    await space.locator("[data-card='timeline']").click();
    await page.waitForSelector(".comment-pop");
    const popTitle = (await page.locator(".comment-pop .target").textContent()).trim();
    ok(popTitle === "Timeline→ Website Relaunch", `popover title matches (${popTitle})`);
    await page.fill(".comment-pop textarea", "Show dates as weeks instead of days.");
    await page.locator(".comment-pop button", { hasText: "Send" }).click();

    // Immediately after Send: the single pin shows state, and the tab counts one comment.
    const pin = space.locator("[data-card='timeline'] .pk-pin");
    await pin.waitFor({ timeout: 5000 });
    ok(!(await pin.textContent()).includes("1"), "a single comment pin has no running number");
    await page.locator(".pane-tabs button[data-pane-tab='comments'] .count", { hasText: "1" }).waitFor({ timeout: 5000 });
    ok((await page.locator(".pane-tabs button[data-pane-tab='chat']").getAttribute("aria-selected")) === "true", "sending does not switch tabs");
    await page.locator(".pane-tabs button[data-pane-tab='comments']").click();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.waitForSelector(".comments-list .comment-row .comment-card >> text=Timeline");
    await page.waitForSelector(".comments-list .comment-row .comment-text >> text=Show dates as weeks instead of days.");

    // C16.6. The demo writes the entry. The comment can read Applied while
    // the old frame is still on screen, briefly leaving both counts at zero.
    // Require the marker on the updated card and the matching Open count.
    await page.waitForSelector(".comments-list .comment-row .comment-state >> text=Applied", { timeout: 10000 });
    await space.locator("[data-card='timeline'] .pk-pin.applied").waitFor({ timeout: 10000 });
    const badge = page.locator(".pane-tabs button[data-pane-tab='comments'] .count");
    await badge.filter({ hasText: /^1$/ }).waitFor({ timeout: 5000 });
    ok((await pin.count()) === 1 && (await badge.textContent()) === "1", "one applied pin and one open comment");
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-space-comment-night.png") });

    // Chat shows the comment card with the card's name and the demo agent's reply.
    await page.locator(".pane-tabs button[data-pane-tab='chat']").click();
    await page.waitForSelector(".bot-pane .note-card .card-head >> text=Comment on Timeline", { timeout: 10000 });
    await page.waitForSelector(".bot-pane .msg .bot-text >> text=Demo: I noted your comment on Timeline.", { timeout: 10000 });
  });

  await stage("give an agent a space: Kitchen Renovation gets starter page, build chat, and two triggers", async () => {
    await page.locator(".side-switch button", { hasText: "Agents" }).click();
    const kitchenRow = page.locator(".agent-row", { hasText: "Kitchen Renovation" });
    const openKitchenMenu = async (itemName) => {
      const item = page.getByRole("menuitem", { name: itemName, exact: true });
      const deadline = Date.now() + 10000;
      // A redraw can replace the hovered row between pointer actions.
      do {
        if (await item.isVisible()) return item;
        try {
          await kitchenRow.hover({ timeout: 1000 });
          await kitchenRow.locator(".row-more").click({ timeout: 1000 });
          await item.waitFor({ timeout: 500 });
          return item;
        } catch (err) {
          if (err.name !== "TimeoutError") throw err;
        }
      } while (Date.now() < deadline);
      throw new Error(`Kitchen Renovation row menu did not open with "${itemName}"`);
    };
    await (await openKitchenMenu("Give this agent a space")).click();
    await page.waitForSelector(".modal >> text=build a page from its notes and keep it up to date");
    await page.locator(".modal .actions button.primary").click();

    await page.waitForFunction(() => decodeURI(location.hash).includes("Kitchen Renovation/Space/index.html"), null, { timeout: 10000 });
    const space = page.frameLocator(".app-frame");
    await space.locator(".pk-title", { hasText: "Kitchen Renovation" }).waitFor({ timeout: 10000 });
    await space.locator("[data-card='getting-started']").waitFor({ timeout: 10000 });
    await page.waitForSelector(".conv-current .conv-title >> text=Build the space", { timeout: 10000 });
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-give-space-night.png") });

    // Row menu and agent settings now show "Open space", and Triggers lists both new triggers.
    await openKitchenMenu("Open space");
    await page.locator(".menu button", { hasText: "Agent settings" }).click();
    await page.waitForSelector(".bot-settings-head button >> text=Open space");
    await page.waitForSelector(".bot-settings #bot-triggers >> text=Your notes changed.");
    await page.waitForSelector(".bot-settings #bot-triggers >> text=Check your space against your notes.");
  });

  await stage("space check: fresh state, stale cards on note edit, and problem menu on missing data-from", async () => {
    const cdp = await page.context().newCDPSession(page);
    const axOf = async (sel) => {
      const doc = await cdp.send("DOM.getDocument", { depth: -1 });
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: sel });
      if (!nodeId) return null;
      const { nodes } = await cdp.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
      const n = nodes[0];
      return { role: n?.role?.value ?? "", name: n?.name?.value ?? "" };
    };
    let wasPinned = false;
    let prevTreeMode = null;
    try {
      // With the level switch centred in the row (C9.1), the auto-pinned panel at 1440 px leaves
      // a 1048 px canvas whose right half takes step 2 and hides "Fresh ·". Unpin for this stage
      // so the canvas is 1352 px (right step 0, Fresh visible) and restore in finally.
      ({ wasPinned, prevTreeMode } = await page.evaluate(() => ({
        wasPinned: document.getElementById("app")?.classList.contains("panel-pinned") ?? false,
        prevTreeMode: localStorage.getItem("peers.treeMode"),
      })));
      if (wasPinned) {
        await page.locator(".tree-pane .tree-pin-btn").click();
        await page.waitForSelector("#app:not(.panel-pinned)");
      }
      await page.goto(`${baseUrl}/#/p/${encodeURI("Areas/Finances/Space/index.html")}`);
      await page.waitForSelector(".app-view .app-frame");
      const space = page.frameLocator(".app-frame");
      await space.locator(".pk-title", { hasText: "November finances" }).waitFor({ timeout: 10000 });
      await page.waitForSelector(".space-ver-btn >> text=Version 1", { timeout: 10000 });
      await page.waitForSelector(".space-state >> text=Fresh ·", { timeout: 10000 });
      await page.waitForFunction(() => {
        const el = document.querySelector(".space-state");
        return el && !el.classList.contains("stale") && !el.classList.contains("problems") && !document.querySelector(".space-head");
      });
      const freshAx = await axOf(".page-head .space-state");
      ok(freshAx?.role === "button" && /^Fresh\b/.test(freshAx.name), `fresh state AX button name (${JSON.stringify(freshAx)})`);
      const liveInit = await page.evaluate(() => {
        const btn = document.querySelector(".page-head .space-state");
        const live = document.querySelector(".page-head .space-state-live[role='status']");
        const statuses = document.querySelectorAll(".page-head [role='status']");
        const r = live?.getBoundingClientRect();
        window.__l4LiveEl = live;
        window.__l4LiveWrites = 0;
        if (live) {
          window.__l4LiveMo = new MutationObserver(() => { window.__l4LiveWrites++; });
          window.__l4LiveMo.observe(live, { childList: true, characterData: true, subtree: true });
        }
        return {
          statusCount: statuses.length,
          insideBtn: Boolean(btn?.querySelector("[role='status']") || btn?.getAttribute("role") === "status"),
          besideBtn: Boolean(live && btn && live.parentElement === btn.parentElement),
          hiddenBox: Boolean(r && r.width <= 1 && r.height <= 1),
          text: live?.textContent ?? "",
        };
      });
      ok(
        liveInit.statusCount === 1 && !liveInit.insideBtn && liveInit.besideBtn && liveInit.hiddenBox && liveInit.text === "",
        `live region is separate visually hidden sibling beside button (${JSON.stringify(liveInit)})`,
      );
      // Clicking the fresh state button opens the versions menu.
      await page.locator(".space-state").click();
      await page.waitForSelector(".space-ver-menu .ver-row >> text=Version 1");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".space-ver-menu", { state: "detached" });

      // Editing a note cited by Finances' space marks its cards stale.
      appendFileSync(join(vault, "Areas/Finances/Budget 2026.md"), "\n- Checked receipts\n");
      await page.waitForSelector(".space-state.stale >> text=cards to update", { timeout: 10000 });
      const staleAx = await axOf(".page-head .space-state.stale");
      const staleLive = await page.evaluate(() => {
        const curLive = document.querySelector(".page-head .space-state-live[role='status']");
        const btn = document.querySelector(".page-head .space-state.stale");
        return {
          sameElement: Boolean(window.__l4LiveEl && curLive === window.__l4LiveEl),
          writes: window.__l4LiveWrites,
          liveText: curLive?.textContent?.trim() ?? "",
          btnText: btn?.textContent?.trim() ?? "",
          insideBtn: Boolean(btn?.querySelector("[role='status']")),
          statusCount: document.querySelectorAll(".page-head [role='status']").length,
        };
      });
      ok(
        staleAx?.role === "button" && /^\d+ cards? to update$/.test(staleAx.name)
        && staleLive.sameElement && staleLive.writes === 1 && staleLive.liveText === staleAx.name
        && !staleLive.insideBtn && staleLive.statusCount === 1,
        `stale state AX name and single live announcement (${JSON.stringify({ staleAx, staleLive })})`,
      );
      // More menu holds "Ask Finances to update" as its first item.
      await page.locator(".page-head .page-actions [aria-label='More']").click();
      await page.waitForSelector(".menu[role='menu'] button");
      const firstMoreLabel = (await page.locator(".menu[role='menu'] button").first().textContent()).trim();
      ok(firstMoreLabel === "Ask Finances to update", `stale More menu first item is Ask Finances to update (${firstMoreLabel})`);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".menu[role='menu']", { state: "detached" });
      // Clicking the stale state button opens its menu and asks Finances to update.
      await page.locator(".space-state.stale").click();
      await page.waitForSelector(".menu[role='menu'] button >> text=Ask Finances to update");
      await page.locator(".menu[role='menu'] button", { hasText: "Ask Finances to update" }).click();
      await page.waitForSelector(".msg.mine .bubble >> text=Your notes changed.", { timeout: 10000 });

      // Removing data-from from one card shows "1 problem", and its menu lists it and goes back to version 1.
      const finBotId = await page.evaluate(async () => {
        const d = await (await fetch("/api/state")).json();
        return d.bots.find((b) => b.path === "Areas/Finances")?.id ?? null;
      });
      ok(Boolean(finBotId), "resolved Finances bot id for live region check");
      const indexPath = join(vault, "Areas/Finances/Space/index.html");
      const original = readFileSync(indexPath, "utf8");
      const broken = original.replace(/\sdata-from="Areas\/Finances\/Budget 2026\.md#Kitchen fund"/, "");
      ok(broken !== original, "removed data-from from Kitchen fund card");
      writeFileSync(indexPath, broken);
      await page.waitForSelector(".space-state.problems >> text=1 problem", { timeout: 10000 });
      const probAx = await axOf(".page-head .space-state.problems");
      const liveAx = await axOf(".page-head .space-state-live");
      ok(
        probAx?.role === "button" && probAx.name === "1 problem" && liveAx?.role === "status",
        `problems state AX name and live region role (${JSON.stringify({ probAx, liveAx })})`,
      );
      // Focus "Version 1" and trigger three spacehead refreshes via bots updates:
      // the live region must be the exact same element with 1 write per transition (2 total: stale + problems) and focus stays on "Version 1".
      await page.evaluate(() => {
        document.querySelector(".space-ver-btn")?.focus();
      });
      for (let i = 0; i < 3; i++) {
        await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/bots/${finBotId}/space`) && !r.url().includes("/versions") && r.ok()),
          page.evaluate(async (id) => {
            await fetch(`/api/bots/${id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json", "X-Peers": "1" },
              body: JSON.stringify({ name: "Finances" }),
            });
          }, finBotId),
        ]);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
      const liveCheck = await page.evaluate(() => {
        window.__l4LiveMo?.disconnect();
        const btn = document.querySelector(".page-head .space-state.problems");
        const curLive = document.querySelector(".page-head .space-state-live[role='status']");
        return {
          sameElement: Boolean(window.__l4LiveEl && curLive === window.__l4LiveEl),
          writes: window.__l4LiveWrites,
          text: curLive?.textContent?.trim() ?? "",
          insideBtn: Boolean(btn?.querySelector("[role='status']")),
          statusCount: document.querySelectorAll(".page-head [role='status']").length,
          activeIsVer: document.activeElement?.matches?.(".space-ver-btn") ?? false,
          activeTag: document.activeElement?.tagName ?? "",
        };
      });
      ok(
        liveCheck.sameElement && liveCheck.writes === 2 && liveCheck.text === "1 problem"
        && !liveCheck.insideBtn && liveCheck.statusCount === 1 && liveCheck.activeIsVer,
        `problems live region persistent with 1 write per change and Version N keeps focus across 3 refreshes (${JSON.stringify(liveCheck)})`,
      );
      await page.locator(".space-state.problems").click();
      await page.waitForSelector(".menu button >> text=The card Kitchen fund names no notes.");
      await page.waitForSelector(".menu button >> text=Go back to version 1");
      await settled(page);
      await page.screenshot({ path: join(SHOTS, "desktop-space-check-night.png") });

      // "Go back to version 1" in the problems menu restores the good page.
      await page.locator(".menu button", { hasText: "Go back to version 1" }).click();
      await page.waitForSelector(".modal >> text=The current one stays in the list.");
      await page.locator(".modal .actions button.primary").click();
      await page.waitForFunction(() => {
        const el = document.querySelector(".space-state");
        return el && !el.classList.contains("stale") && !el.classList.contains("problems");
      }, null, { timeout: 10000 });
      ok(readFileSync(indexPath, "utf8").includes('data-from="Areas/Finances/Budget 2026.md#Kitchen fund"'), "Finances space restored to good version");
    } finally {
      if (wasPinned) {
        await page.locator(".app-rail .ar-toggle").click().catch(() => {});
        await page.waitForSelector("#app.panel-peek", { timeout: 5000 }).catch(() => {});
        await page.locator(".tree-pane .tree-pin-btn").click().catch(() => {});
        await page.waitForSelector("#app.panel-pinned", { timeout: 5000 }).catch(() => {});
        await page.evaluate((m) => {
          if (m === null) localStorage.removeItem("peers.treeMode");
          else localStorage.setItem("peers.treeMode", m);
        }, prevTreeMode).catch(() => {});
      }
      await cdp.detach().catch(() => {});
    }
  });

  await stage("space versions: card comment creates Version 2 after debounce, and going back restores Version 1", async () => {
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
    await page.waitForSelector(".app-view .app-frame");
    const indexPath = join(vault, "Projects/Website Relaunch/Space/index.html");
    ok(readFileSync(indexPath, "utf8").includes("<!-- demo: comment on timeline -->"), "demo agent added comment line");

    // Wait for the 10-second agent-edit debounce timer to snapshot Version 2.
    await page.waitForSelector(".space-ver-btn >> text=Version 2", { timeout: 15000 });
    await page.locator(".space-ver-btn").click();
    await page.waitForSelector(".space-ver-menu .ver-row >> text=Version 2");
    await page.waitForSelector(".space-ver-menu .ver-row >> text=Version 1");
    await settled(page);
    await page.screenshot({ path: join(SHOTS, "desktop-space-versions-night.png") });
    await page.locator(".space-ver-menu button", { hasText: "Go back to this version" }).first().click();
    await page.waitForSelector(".modal >> text=Go back to version 1?");
    await page.waitForSelector(".modal >> text=The current one stays in the list.");
    await page.locator(".modal .actions button.primary").click();

    await page.waitForSelector(".space-ver-btn >> text=Version 3", { timeout: 10000 });
    ok(!readFileSync(indexPath, "utf8").includes("<!-- demo: comment on timeline -->"), "Version 1 content restored on disk");
  });

  await stage("Home lists the spaces in Your team and opens one on click", async () => {
    // Earlier note stages left unread replies on Website Relaunch; mark them read so its space status line shows (C8.5).
    await page.evaluate(async () => {
      const s = await fetch("/api/state").then((r) => r.json());
      const wr = (s.bots ?? []).find((b) => b.name === "Website Relaunch");
      if (!wr) return;
      const r = await fetch(`/api/bots/${encodeURIComponent(wr.id)}/threads`).then((x) => x.json());
      for (const th of r.threads ?? []) {
        if (th.unread) {
          await fetch(`/api/threads/${encodeURIComponent(th.id)}/read`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: "{}",
          });
        }
      }
    });
    await page.goto(`${baseUrl}/#/today`);
    await page.reload();
    await page.waitForSelector(".home-team .team-row");
    const todayData = await page.evaluate(() => fetch("/api/today").then((r) => r.json()));
    const toggle = page.locator(".home-team .team-toggle");
    if (await toggle.count() && (await toggle.textContent())?.startsWith("Show all")) {
      await toggle.click();
    }
    await page.waitForSelector(".home-team .team-row >> text=Kitchen Renovation");
    const names = await page.locator(".home-team .team-row .team-name").allTextContents();
    ok(
      names.includes("Website Relaunch") && names.includes("Finances") && names.includes("Kitchen Renovation"),
      `Your team lists every agent with a space (${names.join(", ")})`,
    );
    const wrSpace = (todayData.spaces ?? []).find((sp) => sp.bot === "Website Relaunch");
    ok(typeof wrSpace?.status === "string" && wrSpace.status.length > 0, `Website Relaunch has a space status line in /api/today (${JSON.stringify(wrSpace)})`);
    const wrLine = (await page.locator(".home-team .team-row", { hasText: "Website Relaunch" }).locator(".team-line").textContent())?.trim();
    ok(
      wrLine === wrSpace.status,
      `Website Relaunch row shows its space status line from /api/today (${JSON.stringify({ wrLine, expected: wrSpace.status })})`,
    );
    await settled(page);
    await page.locator(".home-team").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, "desktop-home-spaces-night.png") });
    await page.locator(".home-team .team-row", { hasText: "Website Relaunch" }).click();
    await page.waitForSelector(".app-view .app-frame");
    await page.frameLocator(".app-frame").locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor({ timeout: 10000 });
    ok(decodeURI(page.url()).includes("Website Relaunch/Space/index.html"), "clicking Website Relaunch team row opens its space");
  });

  await stage("multi-user: two simultaneous users share the vault with separate views, attribution, and private drafts", async () => {
    // 1. User 1 (Owner) adds Elena in Settings and captures her one-time pairing code.
    await page.goto(`${baseUrl}/#/settings`);
    await page.waitForSelector(".settings .add-person-form input[aria-label=\"Person's name\"]");
    await page.waitForSelector(".settings .person");
    await page.fill(".settings .add-person-form input[aria-label=\"Person's name\"]", "Elena");
    await page.locator(".settings .add-person-form button", { hasText: "Add person" }).click();
    await page.waitForSelector(".settings .pair-code-slot .code-box", { timeout: 10000 });
    const code = (await page.locator(".settings .pair-code-slot .code-box").textContent()).trim();
    ok(/^[A-Z0-9]{6}$/.test(code), `generated 6-character pairing code (${code})`);
    const codeHint = (await page.locator(".settings .pair-code-slot .pair-code-hint").textContent()).trim();
    ok(codeHint.includes("For Elena"), `pairing code hint names Elena (${codeHint})`);
    await page.locator(".settings .pair-code-slot button", { hasText: "Copy link" }).waitFor();

    // 2. Pair a second isolated Chromium context as Elena (Member) against the same server.
    const desktop2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
    try {
      const page2 = await desktop2.newPage();
      watch(page2, "desktop-user2");
      await page2.goto(`${baseUrl}/?pair=${code}`);
      await page2.waitForSelector(".today h1.home-title");
      await page2.waitForFunction(() => {
        const t = document.querySelector(".today h1.home-title")?.textContent?.trim();
        return Boolean(t && t !== "Catching up…");
      });
      ok(!page2.url().includes("pair="), "user 2 pairing token stays out of the URL");

      // 3. Both contexts are simultaneously active with distinct identities; member sees read-only Settings.
      const [s1, s2] = await Promise.all([
        page.evaluate(async () => (await fetch("/api/state")).json()),
        page2.evaluate(async () => (await fetch("/api/state")).json()),
      ]);
      ok(s1.user && s2.user, "both users present in /api/state");
      ok(s1.user.id !== s2.user.id, `distinct user ids (${s1.user.id} vs ${s2.user.id})`);
      ok(s1.user.role === "owner" && s1.user.name === "Sam", `user 1 is owner Sam (${JSON.stringify(s1.user)})`);
      ok(s2.user.role === "member" && s2.user.name === "Elena", `user 2 is member Elena (${JSON.stringify(s2.user)})`);
      ok(s1.users.length >= 2 && s2.users.length >= 2, "both users see multi-user list");

      await page2.locator(".vault-btn").click();
      await page2.waitForSelector(".menu button >> text=Signed in as Elena");
      await page2.locator(".menu button", { hasText: "Settings" }).click();
      await page2.waitForSelector(".settings h1");
      await page2.waitForSelector(".settings .person");
      await page2.waitForSelector(".settings .device");
      ok((await page2.locator(".settings input[aria-label='Your name']").inputValue()) === "Elena", "member Settings shows Elena in You card");
      ok((await page2.locator(".settings button", { hasText: "Add person" }).count()) === 0, "member does not see Add person button");
      ok((await page2.locator(".settings button", { hasText: "Save layout" }).count()) === 0, "member does not see Save layout button");
      const ownerManaged = await page2.locator(".settings section.card", { hasText: "Managed by an owner." }).count();
      ok(ownerManaged === 2, `member sees read-only Agents and Layout cards (${ownerManaged})`);
      ok((await page2.locator(".settings .person button", { hasText: "Pair device" }).count()) === 1, "member can only pair own device");

      // 4. Editing a vault file on disk creates independent per-user unseen changes.
      const poll = async (fn, what, timeoutMs = 10000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        ok(false, `timed out waiting for ${what}`);
      };
      const sharedPath = "Areas/Career/Goals.md";
      appendFileSync(join(vault, sharedPath), "\n4. Share a quarterly team update.\n");
      const waitChanged = (p, want) => poll(
        () => p.evaluate(async ({ target, expected }) => {
          const d = await (await fetch("/api/tree")).json();
          return Array.isArray(d.changed) && d.changed.includes(target) === expected;
        }, { target: sharedPath, expected: want }),
        `changed=${want} for ${sharedPath}`,
      );
      await Promise.all([waitChanged(page, true), waitChanged(page2, true)]);

      // User 1 opens the page and marks it seen; User 2 still has it changed.
      await page.goto(`${baseUrl}/#/p/${encodeURI(sharedPath)}`);
      await page.waitForSelector(".page-body .md-block");
      await page.waitForSelector(".changed-note");
      await waitChanged(page, false);
      const u2StillChanged = await page2.evaluate(async (target) => {
        const d = await (await fetch("/api/tree")).json();
        return Array.isArray(d.changed) && d.changed.includes(target);
      }, sharedPath);
      ok(u2StillChanged, "User 1 viewing the page does not clear User 2's unseen state");

      // User 2 opens the page and still sees the changed banner and highlighted diff.
      await page2.goto(`${baseUrl}/#/p/${encodeURI(sharedPath)}`);
      await page2.waitForSelector(".page-body .md-block");
      await page2.waitForSelector(".changed-note");
      await page2.waitForSelector(".md-block.changed");
      await waitChanged(page2, false);

      // 5. Shared chat: User 2 chats while User 1 stays on Home -> independent unread + live .msg.peer attribution.
      await page.goto(`${baseUrl}/#/today`);
      await page.waitForSelector(".today h1.home-title");
      await page2.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Career"));
      await openCompanion(page2);
      await page2.fill(".composer textarea", "Can we review Q2 career milestones?");
      await page2.keyboard.press("Enter");
      await page2.waitForSelector(".msg.mine .bubble >> text=Can we review Q2 career milestones?", { timeout: 10000 });
      await page2.waitForSelector(".msg .bot-text >> text=Demo mode", { timeout: 15000 });

      const waitCareerUnread = (p, check, what) => poll(
        async () => check(await p.evaluate(async () => {
          const d = await (await fetch("/api/state")).json();
          return d.bots.find((b) => b.path === "Areas/Career")?.unread ?? -1;
        })),
        what,
      );
      await waitCareerUnread(page2, (n) => n === 0, "User 2 Career unread === 0");
      await waitCareerUnread(page, (n) => n > 0, "User 1 Career unread > 0");

      // User 1 opens Career: sees User 2's message attributed to Elena (.msg.peer) and clears only User 1's unread.
      await page.goto(`${baseUrl}/#/p/${encodeURI(sharedPath)}`);
      await page.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Career"));
      await openCompanion(page);
      await page.waitForSelector(".msg.peer .peer-name >> text=Elena", { timeout: 10000 });
      await page.waitForSelector(".msg.peer .bubble >> text=Can we review Q2 career milestones?", { timeout: 10000 });
      await waitCareerUnread(page, (n) => n === 0, "User 1 Career unread === 0 after opening");

      // Live SSE delivery while both users have the same thread open.
      await page2.fill(".composer textarea", "Thanks, looks great!");
      await page2.keyboard.press("Enter");
      await page.waitForSelector(".msg.peer .bubble >> text=Thanks, looks great!", { timeout: 15000 });

      // 6. Unsent draft isolation: User 1 creates an unsent draft mark; User 2 does not see it until sent.
      const draftPath = "Resources/Recipes/Weeknight dal.md";
      await page.goto(`${baseUrl}/#/p/${encodeURI(draftPath)}`);
      await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Weeknight dal");
      await page.waitForSelector(".page-body .md-block");
      await activatePen(page);
      const targetRect = await textRect(page, "Finish with lemon and cilantro.");
      ok(targetRect, "found Weeknight dal text");
      await drawEllipse(page, targetRect);
      await page.waitForSelector(".popover textarea", { timeout: 5000 });
      await page.fill(".popover textarea", "make this bold");
      await page.locator(".popover button", { hasText: "Add to batch" }).click();
      await page.waitForSelector(".page-head .tool-pill .send");
      await page.waitForSelector(".pins .pin.draft");

      // User 2 opens the same page and must NOT see User 1's unsent draft.
      await page2.goto(`${baseUrl}/#/p/${encodeURI(draftPath)}`);
      await page2.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Weeknight dal");
      await page2.waitForSelector(".page-body .md-block");
      const u2DraftNotes = await page2.evaluate(async (p) => {
        const d = await (await fetch(`/api/annotations?path=${encodeURIComponent(p)}`)).json();
        return d.notes;
      }, draftPath);
      ok(u2DraftNotes.length === 0, `User 2 does not see User 1's unsent draft (${u2DraftNotes.length})`);
      ok((await page2.locator(".pins .pin").count()) === 0, "User 2 sees no draft pin on page");

      // User 1 sends the draft -> User 2 receives live update and sees sent note attributed to Sam.
      await page.locator(".page-head .tool-pill .send").click();
      await page.waitForSelector(".page-body strong >> text=Finish with lemon and cilantro.", { timeout: 15000 });
      await page2.waitForSelector(".page-body strong >> text=Finish with lemon and cilantro.", { timeout: 15000 });
      await page2.locator(".pins .pin").waitFor();
      await openCompanion(page2);
      await page2.getByRole("tab", { name: /^Comments/ }).click();
      await page2.getByRole("button", { name: "All", exact: true }).click();
      await page2.locator(".comment-row", { hasText: "make this bold" })
        .locator(".comment-author", { hasText: "Sam" }).waitFor();
      await page2.getByRole("tab", { name: "Chat", exact: true }).click();
      const u2SentNotes = await page2.evaluate(async (p) => {
        const d = await (await fetch(`/api/annotations?path=${encodeURIComponent(p)}`)).json();
        return d.notes;
      }, draftPath);
      ok(
        u2SentNotes.some((n) => n.author_name === "Sam" && n.status !== "draft"),
        `User 2 sees sent note attributed to Sam (${JSON.stringify(u2SentNotes)})`,
      );
      await openCompanion(page2);
      await page2.locator(".conv-current").click();
      await page2.waitForSelector(".conv-list .conv-open");
      await page2.locator(".conv-list .conv-open").first().click();
      await page2.waitForSelector(".bot-pane .note-card .card-head >> text=Sam · 1 comment on Weeknight dal", { timeout: 10000 });
    } finally {
      await desktop2.close();
    }
  });

  await stage("tablet: rail, peek panel closes on pick, and companion keeps canvas >= 420 px", async () => {
    const tab = await desktop.newPage();
    watch(tab, "tablet");
    await tab.setViewportSize({ width: 1024, height: 768 });
    await tab.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await tab.waitForSelector(".page-body .md-block");
    await tab.waitForSelector(".app-rail");
    const railBox = await tab.locator(".app-rail").boundingBox();
    ok(railBox && Math.abs(railBox.width - 64) <= 1, `tablet shows 64 px rail (${railBox?.width})`);
    await tab.locator(".app-rail .ar-toggle").click();
    await tab.waitForSelector(".app.panel-peek .tree-pane");
    await tab.locator(".side-switch button", { hasText: "Files" }).click();
    await tab.waitForSelector(".app.panel-peek .tree-pane .tree-row");
    await tab.locator(".tree-pane .tree-row", { hasText: "Decisions" }).click();
    await tab.waitForFunction(() => decodeURI(location.hash).endsWith("Decisions.md"));
    await tab.waitForSelector(".app.panel-peek", { state: "detached", timeout: 3000 }).catch(() => ok(false, "opening a page closes the peek panel"));
    await openCompanion(tab);
    const widthWithCompanion = await tab.evaluate(() => document.querySelector(".page-pane").getBoundingClientRect().width);
    ok(widthWithCompanion >= 420, `tablet canvas stays >= 420 px with companion open (${Math.round(widthWithCompanion)} px)`);
    await settled(tab);
    await tab.screenshot({ path: join(SHOTS, "tablet-page.png") });
    await tab.close();
  });

  await stage("shell: pane keys work while typing at 1000 px and in Duo", async () => {
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const p = await desktop.newPage();
    watch(p, "shell-keys");
    try {
      await p.setViewportSize({ width: 1000, height: 768 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForSelector("#app.has-dock:not(.companion-open)");
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open .bot-pane .composer textarea");
      await p.locator(".bot-pane .composer textarea").focus();
      ok(await p.evaluate(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false), "caret in composer at 1000 px");
      await p.keyboard.press(`${modKey}+Backslash`);
      await p.waitForSelector("#app.panel-peek", { timeout: 3000 });
      await p.keyboard.press(`${modKey}+Backslash`);
      await p.waitForSelector("#app:not(.panel-peek)", { timeout: 3000 });
      await p.locator(".bot-pane .composer textarea").focus();
      await p.keyboard.press(`${modKey}+Shift+Backslash`);
      await p.waitForSelector("#app:not(.companion-open)", { timeout: 3000 });
      await p.waitForFunction(() => document.activeElement?.matches(".companion-dock") ?? false, null, { timeout: 2000 });

      // ⌘⇧\ also works while typing in another field in ordinary mode.
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector("button.command-field");
      await p.locator("button.command-field").click();
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.locator(".palette.command-bar .cb-input").focus();
      await p.keyboard.press(`${modKey}+Shift+Backslash`);
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      await p.waitForSelector("#app.companion-open", { timeout: 3000 });
      await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false);
      await p.keyboard.press(`${modKey}+Shift+Backslash`);
      await p.waitForSelector("#app:not(.companion-open)", { timeout: 3000 });

      // Duo mode (?duo=open-horizontal): ⌘\ and ⌘⇧\ work while typing with no condition.
      await p.setViewportSize({ width: 951, height: 620 });
      await p.goto(`${baseUrl}/?duo=open-horizontal#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForSelector('#app[data-duo-mode="open-horizontal"] .bot-pane .composer textarea');
      await p.locator(".bot-pane .composer textarea").focus();
      await p.keyboard.press(`${modKey}+Backslash`);
      await p.waitForSelector("#app.tree-open", { timeout: 3000 });
      const duoTeam = p.locator(".app-rail .ar-toggle");
      ok(await duoTeam.count() === 1
        && await duoTeam.getAttribute("aria-label") === "Team"
        && await duoTeam.getAttribute("aria-expanded") === "true"
        && await p.locator(".tree-collapse-btn").count() === 0,
      "Duo peek has one Team toggle and no close button");
      await p.keyboard.press(`${modKey}+Backslash`);
      await p.waitForSelector("#app:not(.tree-open)", { timeout: 3000 });
      await p.locator(".bot-pane .composer textarea").focus();
      await p.keyboard.press(`${modKey}+Shift+Backslash`);
      await p.waitForSelector("#app.bot-collapsed", { timeout: 3000 });
      await p.keyboard.press(`${modKey}+Shift+Backslash`);
      await p.waitForSelector("#app:not(.bot-collapsed)", { timeout: 3000 });
      ok(await p.evaluate(() => localStorage.getItem("peers.treeCollapsed") === null), "Duo pane toggle does not write legacy peers.treeCollapsed");
    } finally {
      await p.close();
    }
  });

  await stage("shell: dock opens the place agent even after pinning another chat", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-dock");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".today h1.home-title");
      await p.locator(".side-switch button", { hasText: "Agents" }).click();
      const finRow = p.locator(".tree-scroll .agent-row", { hasText: "Finances" });
      await finRow.waitFor();
      await finRow.hover();
      await finRow.locator(".row-more").click();
      await p.locator(".menu button", { hasText: "Chat with Finances" }).click();
      await p.waitForSelector("#app.companion-open");
      await p.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Finances"));

      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Weekly review");
      await p.waitForSelector("#app.has-dock:not(.companion-open)");
      const dockText = (await p.locator(".companion-dock .dock-text").textContent())?.trim();
      ok(dockText === "Ask Health…", `dock speaks for Health (${dockText})`);

      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open");
      await p.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Health"));

      // Clicking the dock did not pin Health: moving to another agent's page follows that agent.
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
      await p.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Website Relaunch"));
    } finally {
      await p.close();
    }
  });

  await stage("shell: widened panel and companion clamp cleanly at 820, 1000 and 1181 px", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-clamp");
    try {
      await p.setViewportSize({ width: 1181, height: 800 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.evaluate(() => {
        localStorage.setItem("peers.treeW", "360");
        localStorage.setItem("peers.botW", "520");
        document.documentElement.style.setProperty("--tree-w", "360px");
        document.documentElement.style.setProperty("--bot-w", "520px");
      });

      const assertNoOverflow = async (label) => {
        await settled(p);
        const m = await p.evaluate(() => ({
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          canvasW: document.querySelector(".page-pane").getBoundingClientRect().width,
          pinned: document.getElementById("app").classList.contains("panel-pinned"),
          compOpen: document.getElementById("app").classList.contains("companion-open"),
        }));
        ok(m.scrollW === m.innerW, `${label}: scrollWidth (${m.scrollW}) === innerWidth (${m.innerW})`);
        ok(m.canvasW >= 419.5, `${label}: canvas keeps >= 420 px (${m.canvasW.toFixed(1)} px)`);
        return m;
      };

      for (const width of [820, 1000, 1181]) {
        await p.setViewportSize({ width, height: 800 });
        // 1. Panel pinned alone
        await p.evaluate(() => { localStorage.setItem("peers.treeMode", "pinned"); });
        await p.reload();
        await p.waitForSelector(".page-body .md-block");
        await p.waitForSelector("#app.panel-pinned:not(.companion-open)");
        await assertNoOverflow(`${width}px panel pinned alone`);

        // 2. Both panel pinned and companion open
        await p.locator(".companion-dock").click();
        await p.waitForSelector("#app.companion-open");
        const both = await assertNoOverflow(`${width}px panel pinned + companion open`);
        if (width >= 1181) ok(both.pinned && both.compOpen, `${width}px keeps both panes open`);
        else ok(!both.pinned && both.compOpen, `${width}px hides pinned panel while companion is open`);

        // 3. Companion open alone (panel floating)
        await p.evaluate(() => { localStorage.setItem("peers.treeMode", "floating"); });
        await p.reload();
        await p.waitForSelector(".page-body .md-block");
        await p.waitForSelector("#app:not(.panel-pinned):not(.companion-open)");
        await p.locator(".companion-dock").click();
        await p.waitForSelector("#app:not(.panel-pinned).companion-open");
        await assertNoOverflow(`${width}px companion open alone`);
      }
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeW");
        localStorage.removeItem("peers.botW");
        localStorage.removeItem("peers.treeMode");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("shell: peek clears after resize to pinned or phone and back", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-peek-resize");
    try {
      await p.setViewportSize({ width: 1300, height: 800 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");

      // Peek at 1300 -> widen past 1440 (pins) -> narrow back to 1300: peek stays closed.
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.waitForSelector("#app.panel-pinned:not(.panel-peek)");
      await p.setViewportSize({ width: 1300, height: 800 });
      await p.waitForSelector("#app:not(.panel-pinned)");
      await settled(p);
      ok(await p.evaluate(() => !document.getElementById("app").classList.contains("panel-peek")), "peek does not return after widening past 1440 and back");

      // Peek at 1300 -> shrink under 820 (leaves ordinary mode) -> widen back to 1300: peek stays closed.
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.setViewportSize({ width: 700, height: 800 });
      await p.waitForSelector("#app:not(.panel-peek)");
      await p.setViewportSize({ width: 1300, height: 800 });
      await p.waitForSelector(".app-rail");
      await settled(p);
      ok(await p.evaluate(() => !document.getElementById("app").classList.contains("panel-peek")), "peek does not return after shrinking under 820 and back");
    } finally {
      await p.close();
    }
  });

  await stage("shell: short window at 1440x380 keeps +27 visible when no face fits", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-short-rail");
    try {
      await p.route("**/api/state", async (route) => {
        const res = await route.fetch();
        const data = await res.json();
        const activeCount = data.bots.filter((b) => !b.archived).length;
        const extra = [];
        for (let i = activeCount; i < 27; i++) {
          extra.push({
            id: `extra-${i}`,
            name: `Agent ${i + 1}`,
            color: "teal",
            kind: "folder",
            path: `Projects/Agent ${i + 1}`,
            archived: false,
            paused: false,
            needs_review: false,
            state: "idle",
            unread: 0,
            conversations: 0,
            model: {},
          });
        }
        await route.fulfill({ response: res, json: { ...data, bots: [...data.bots, ...extra] } });
      });
      await p.setViewportSize({ width: 1440, height: 380 });
      await p.goto(`${baseUrl}/#/today`);
      await p.locator(".tree-pane .tree-pin-btn").click();
      await p.waitForSelector(".app-rail .ar-more");
      await settled(p);
      const shortRail = await p.evaluate(() => {
        const rail = document.querySelector(".app-rail").getBoundingClientRect();
        const more = document.querySelector(".app-rail .ar-more");
        const moreBox = more.getBoundingClientRect();
        const settingsBox = document.querySelector(".app-rail .ar-settings").getBoundingClientRect();
        return {
          faces: document.querySelectorAll(".app-rail .ar-face").length,
          moreText: more.textContent?.trim(),
          moreBox: { top: moreBox.top, bottom: moreBox.bottom, width: moreBox.width, height: moreBox.height },
          settingsBox: { top: settingsBox.top, bottom: settingsBox.bottom, width: settingsBox.width, height: settingsBox.height },
          railBottom: rail.bottom,
          vh: window.innerHeight,
        };
      });
      ok(shortRail.faces === 0, `no faces fit at 1440x380 (${shortRail.faces})`);
      ok(shortRail.moreText === "+27", `short rail shows +27 (${shortRail.moreText})`);
      ok(
        shortRail.moreBox.height >= 40
        && shortRail.moreBox.width >= 40
        && shortRail.moreBox.top >= 0
        && shortRail.moreBox.bottom <= shortRail.railBottom + 0.5
        && shortRail.moreBox.bottom <= shortRail.vh + 0.5,
        `+27 is visible and unclipped (${JSON.stringify(shortRail)})`,
      );
      ok(
        shortRail.settingsBox.top >= shortRail.moreBox.bottom
        && shortRail.settingsBox.bottom <= shortRail.railBottom + 0.5
        && shortRail.settingsBox.bottom <= shortRail.vh + 0.5,
        `settings button stays below +27 and unclipped (${JSON.stringify(shortRail)})`,
      );
    } finally {
      await p.evaluate(() => localStorage.removeItem("peers.treeMode"));
      await p.close();
    }
  });

  await stage("shell: saved peers.treeCollapsed migrates to floating even when treeMode was pinned", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-tree-collapsed");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".today h1.home-title");
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "pinned");
        localStorage.setItem("peers.treeCollapsed", "1");
        localStorage.removeItem("peers.compactTreeCollapsed");
      });
      await p.reload();
      await p.waitForSelector(".today h1.home-title");
      await p.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");
      const migrated = await p.evaluate(() => ({
        treeMode: localStorage.getItem("peers.treeMode"),
        legacy: localStorage.getItem("peers.treeCollapsed"),
        compact: localStorage.getItem("peers.compactTreeCollapsed"),
      }));
      ok(
        migrated.treeMode === "floating" && migrated.legacy === null && migrated.compact === "1",
        `legacy peers.treeCollapsed migrated cleanly (${JSON.stringify(migrated)})`,
      );
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.treeCollapsed");
        localStorage.removeItem("peers.compactTreeCollapsed");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("shell: rail faces skip redraws when resize or pane toggles keep the same count", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-rail-redraw");
    try {
      await p.setViewportSize({ width: 1439, height: 900 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForSelector(".app-rail .ar-face[title='Health'][aria-current='true']");
      await settled(p);
      await p.evaluate(() => {
        window.__firstFace = document.querySelector(".app-rail .ar-face");
      });
      // Resize slightly without changing how many faces fit, and toggle panel & companion.
      await p.setViewportSize({ width: 1300, height: 900 });
      await p.waitForSelector("#app:not(.panel-pinned)");
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app:not(.panel-peek)");
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open");
      await p.locator(".bot-head .companion-close-btn").click();
      await p.waitForSelector("#app:not(.companion-open)");
      await settled(p);
      ok(await p.evaluate(() => document.querySelector(".app-rail .ar-face") === window.__firstFace), "rail faces were not redrawn when count, order, state and current agent stayed unchanged");
    } finally {
      await p.close();
    }
  });

  await stage("shell: pinning panel under 1181 px closes and unpins the companion", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-narrow-pin");
    try {
      await p.setViewportSize({ width: 1000, height: 768 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForSelector("#app.has-dock:not(.companion-open)");
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open");
      await p.locator(".bot-head .companion-pin-btn").click();
      await p.waitForSelector("#app.companion-open.companion-pinned");
      ok(await p.evaluate(() => localStorage.getItem("peers.companionPinned") === "1"), "companionPinned persisted as 1");

      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.locator(".tree-pane .tree-pin-btn").click();
      await p.waitForSelector("#app.panel-pinned:not(.companion-open):not(.companion-pinned)");
      ok(await p.evaluate(() => localStorage.getItem("peers.companionPinned") === "0"), "pinning panel under 1181 px unpins the closed companion");
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("shell: outside click closes peek, narrow pinned hides/returns, treeCollapsed default read, shrink clears inert and tab bar works", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-extra");
    try {
      // 1. A click outside closes a peek.
      await p.setViewportSize({ width: 1300, height: 800 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.mouse.click(900, 400);
      await p.waitForSelector("#app:not(.panel-peek)", { timeout: 3000 });

      // 2. Under 1181 px a pinned panel hides while the companion is open and returns when it closes.
      await p.setViewportSize({ width: 1000, height: 768 });
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.locator(".tree-pane .tree-pin-btn").click();
      await p.waitForSelector("#app.panel-pinned:not(.companion-open)");
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open:not(.panel-pinned)");
      ok(await p.evaluate(() => document.querySelector(".ar-content").inert === true), "pinned panel is hidden and inert while companion is open under 1181 px");
      await p.locator(".bot-head .companion-close-btn").click();
      await p.waitForSelector("#app.panel-pinned:not(.companion-open)");
      ok(await p.evaluate(() => document.querySelector(".ar-content").inert === false), "pinned panel returns when companion closes under 1181 px");

      // 3. Reading of a saved peers.treeCollapsed (with no treeMode set).
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.compactTreeCollapsed");
        localStorage.setItem("peers.treeCollapsed", "1");
      });
      await p.goto(`${baseUrl}/#/today`);
      await p.reload();
      await p.waitForSelector(".today h1.home-title");
      await p.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");
      const collapsedRead = await p.evaluate(() => ({
        treeMode: localStorage.getItem("peers.treeMode"),
        legacy: localStorage.getItem("peers.treeCollapsed"),
      }));
      ok(collapsedRead.treeMode === "floating" && collapsedRead.legacy === null, `saved peers.treeCollapsed read once as floating (${JSON.stringify(collapsedRead)})`);

      // 4. Shrinking under 820 px clears inert on every pane and the phone's tab bar works.
      const inertBefore = await p.evaluate(() => ({
        tree: document.querySelector(".ar-content").inert,
        bot: document.querySelector(".bot-pane").inert,
      }));
      ok(inertBefore.tree && inertBefore.bot, `hidden ordinary-mode panes start inert (${JSON.stringify(inertBefore)})`);
      await p.setViewportSize({ width: 600, height: 800 });
      await p.waitForSelector(".tabbar");
      await p.waitForSelector(".tree-pane:not(.app-rail)", { state: "attached" });
      await p.waitForFunction(
        () => document.querySelector(".tree-pane:not(.app-rail)")?.inert === false && !document.querySelector(".bot-pane").inert,
        null,
        { timeout: 3000 },
      );
      await settled(p);
      const inertAfter = await p.evaluate(() => ({
        tree: document.querySelector(".tree-pane:not(.app-rail)").inert,
        page: document.querySelector(".page-pane").inert,
        bot: document.querySelector(".bot-pane").inert,
        tabVisible: getComputedStyle(document.querySelector(".tabbar")).display !== "none",
      }));
      ok(!inertAfter.tree && !inertAfter.page && !inertAfter.bot && inertAfter.tabVisible, `shrinking under 820 px clears inert and shows tab bar (${JSON.stringify(inertAfter)})`);

      await p.locator(".tabbar button", { hasText: "Team" }).click();
      await p.waitForSelector('#app[data-tab="agents"] .tree-pane .agent-row');
      await p.locator(".tabbar button", { hasText: "Files" }).click();
      await p.waitForSelector('#app[data-tab="files"] .tree-pane .tree-row');
      await p.locator(".tabbar button", { hasText: "Home" }).click();
      await p.waitForSelector('#app[data-tab="home"] .today h1.home-title');
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.treeCollapsed");
        localStorage.removeItem("peers.compactTreeCollapsed");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("shell: Reveal in Files shows team panel on Files view with file marked across ordinary widths", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-reveal");
    const targetPath = "Areas/Health/Weekly review.md";
    try {
      const cases = [
        { name: "1440 pinned", vp: { width: 1440, height: 900 }, mode: "pinned", openComp: false, wantPinned: true, wantPeek: false },
        { name: "1440 floating", vp: { width: 1440, height: 900 }, mode: "floating", openComp: false, wantPinned: false, wantPeek: true },
        { name: "1000 pinned with companion open", vp: { width: 1000, height: 768 }, mode: "pinned", openComp: true, wantPinned: false, wantPeek: true },
        { name: "820 auto floating", vp: { width: 820, height: 768 }, mode: "auto", openComp: false, wantPinned: false, wantPeek: true },
      ];
      for (const tc of cases) {
        await p.setViewportSize(tc.vp);
        await p.goto(`${baseUrl}/#/p/${encodeURI(targetPath)}`);
        await p.waitForSelector(".page-body .md-block");
        await p.evaluate((mode) => {
          localStorage.removeItem("peers.treeCollapsed");
          localStorage.removeItem("peers.expanded");
          localStorage.setItem("peers.sideView", "agents");
          if (mode === "auto") localStorage.removeItem("peers.treeMode");
          else localStorage.setItem("peers.treeMode", mode);
        }, tc.mode);
        await p.reload();
        await p.waitForSelector(".page-body .md-block");
        if (tc.openComp) {
          await p.locator(".companion-dock").click();
          await p.waitForSelector("#app.companion-open");
        }
        if (tc.openComp) {
          // The page menu is inert behind the tablet drawer. Exercise the shared reveal action.
          await p.evaluate(async (path) => (await import("/web/ui/menus.ts")).revealInFiles(path), targetPath);
        } else {
          await p.locator(".page-head [aria-label='More']").click();
          await p.locator(".menu button", { hasText: "Reveal in Files" }).click();
        }
        await p.waitForSelector(tc.wantPinned ? "#app.panel-pinned:not(.panel-peek)" : "#app.panel-peek:not(.panel-pinned)");
        await p.waitForSelector(`.tree-pane[data-side-view="files"] .tree-scroll .tree-row.selected[data-path="${targetPath}"]`);
        await settled(p);
        const state = await p.evaluate((filePath) => {
          const app = document.getElementById("app");
          const tree = document.querySelector(".tree-pane");
          const row = document.querySelector(`.tree-scroll .tree-row[data-path="${CSS.escape(filePath)}"]`);
          const rr = row?.getBoundingClientRect();
          const tr = tree?.getBoundingClientRect();
          return {
            panelPinned: app?.classList.contains("panel-pinned") ?? false,
            panelPeek: app?.classList.contains("panel-peek") ?? false,
            treeInert: Boolean(tree?.inert),
            sideView: tree?.dataset?.sideView ?? null,
            selected: row?.classList.contains("selected") ?? false,
            rowVisible: Boolean(rr && tr && rr.width > 0 && rr.height > 0 && rr.bottom >= tr.top && rr.top <= tr.bottom),
            legacyTreeCollapsed: localStorage.getItem("peers.treeCollapsed"),
          };
        }, targetPath);
        ok(
          state.panelPinned === tc.wantPinned
            && state.panelPeek === tc.wantPeek
            && !state.treeInert
            && state.sideView === "files"
            && state.selected
            && state.rowVisible
            && state.legacyTreeCollapsed === null,
          `${tc.name} reveals file cleanly (${JSON.stringify(state)})`,
        );
      }
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.treeCollapsed");
        localStorage.removeItem("peers.sideView");
        localStorage.removeItem("peers.expanded");
      }).catch(() => {});
      await p.close();
    }
  });

  // Helper to run isolated checks on a fresh scripted demo server with chosen demo states.
  async function withIsolatedServer(demoStates, fn, prepareVault) {
    const isoWork = mkdtempSync(join(tmpdir(), "peers-e2e-home-"));
    const isoVault = join(isoWork, "vault");
    const isoState = join(isoWork, "state");
    cpSync(join(ROOT, "examples", "vault"), isoVault, { recursive: true });
    if (prepareVault) await prepareVault(isoVault, isoWork);
    const isoPort = requestedPort ? requestedPort + 1 : 0;
    const isoSrv = spawn(process.execPath, [...cli, isoVault, "--scripted", "--port", String(isoPort), "--state-dir", isoState], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: demoStates },
    });
    demoServers.set(isoSrv, isoWork);
    let isoLog = "";
    isoSrv.stdout.on("data", (d) => { isoLog += d; });
    isoSrv.stderr.on("data", (d) => { isoLog += d; });
    try {
      const isoPair = await waitForServer(() => isoLog, "isolated server");
      await fn({ baseUrl: new URL(isoPair).origin, pairUrl: isoPair, vaultDir: isoVault, workDir: isoWork });
    } finally {
      if (isoSrv.exitCode === null) {
        isoSrv.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => isoSrv.once("exit", r)),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
      try { rmSync(isoWork, { recursive: true, force: true }); } catch { /* best effort */ }
      if (isoSrv.exitCode !== null || isoSrv.signalCode !== null) demoServers.delete(isoSrv);
    }
  }

  await checkRequestCardJourney({ drivers: [["Chromium", browser], ["WebKit", webkit ??= await pw.webkit.launch()]], stage, withIsolatedServer });

  await stage("home: working agent row shows activity and Stop stops it, and 900x800 stacks in C8.2 order", async () => {
    await withIsolatedServer("Projects/Kitchen Renovation=working;Projects/Website Relaunch=asks", async ({ pairUrl, vaultDir }) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
      const p = await ctx.newPage();
      watch(p, "home-working-narrow");
      try {
        await p.goto(pairUrl);
        await p.waitForSelector(".today.home-v2 .home-team .team-row");

        // Trigger an external file change so Changed since you looked also shows for Check 5.
        appendFileSync(join(vaultDir, "Areas/Family/Birthdays.md"), "\n- Uncle Sam: 4 July\n");
        await p.waitForSelector(".home-changes .queue-row >> text=Birthdays", { timeout: 10000 });

        // Check 5: Narrow canvas (900x800) stacks into 1 column in C8.2 order with no horizontal overflow.
        await p.setViewportSize({ width: 900, height: 800 });
        await p.waitForFunction(() => {
          const g = document.querySelector(".home-v2 .home-grid");
          return g && getComputedStyle(g).gridTemplateColumns.trim().split(/\s+/).length === 1;
        });
        await settled(p);
        const narrow = await p.evaluate(() => {
          const grid = document.querySelector(".home-v2 .home-grid");
          const cards = [...document.querySelectorAll(".home-v2 .home-grid .card")].map((el) => {
            const cls = el.classList;
            const kind = cls.contains("home-needs") ? "needs"
              : cls.contains("home-changes") ? "changes"
              : cls.contains("home-team") ? "team"
              : cls.contains("next-actions") ? "next"
              : cls.contains("home-coming") ? "coming"
              : "other";
            return { kind, top: Math.round(el.getBoundingClientRect().top) };
          });
          return {
            gridCols: grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length : 0,
            cards,
            scrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          };
        });
        ok(narrow.gridCols === 1, `900x800 uses 1 column (${narrow.gridCols})`);
        ok(
          JSON.stringify(narrow.cards.map((c) => c.kind)) === JSON.stringify(["needs", "changes", "team", "next"]),
          `900x800 cards follow C8.2 order (${JSON.stringify(narrow.cards)})`,
        );
        for (let i = 1; i < narrow.cards.length; i++) {
          ok(narrow.cards[i].top > narrow.cards[i - 1].top, `cards stack vertically (${JSON.stringify(narrow.cards)})`);
        }
        ok(narrow.scrollW === narrow.innerW, `900x800 has no horizontal overflow (${narrow.scrollW} vs ${narrow.innerW})`);

        // Check 4: Back at 1440x900, Kitchen Renovation's working row shows activity shimmer and Stop, and Stop stops it.
        await p.setViewportSize({ width: 1440, height: 900 });
        const workRow = p.locator(".home-team .team-row", { hasText: "Kitchen Renovation" });
        await workRow.waitFor();
        const workInfo = await p.evaluate(() => {
          const rows = [...document.querySelectorAll(".home-team .team-row")];
          const row = rows.find((el) => el.querySelector(".team-name")?.textContent?.trim() === "Kitchen Renovation");
          if (!row) return null;
          const line = row.querySelector(".team-line");
          const stop = row.querySelector("button.team-stop");
          const stateEl = row.querySelector(".state.working");
          return {
            lineText: line?.textContent?.trim() ?? "",
            hasShimmer: Boolean(line?.classList.contains("shimmer-text") && line?.classList.contains("working")),
            stopText: stop?.textContent?.trim() ?? "",
            stateText: stateEl?.textContent?.trim() ?? "",
            stopBeforeState: Boolean(stop && stateEl && stop.getBoundingClientRect().right <= stateEl.getBoundingClientRect().left + 1),
            nestedButton: Boolean(stop?.parentElement?.closest("button")),
          };
        });
        ok(
          workInfo
            && workInfo.lineText.length > 0
            && workInfo.hasShimmer
            && workInfo.stopText === "Stop"
            && workInfo.stateText === "Working"
            && workInfo.stopBeforeState
            && !workInfo.nestedButton,
          `working team row shows activity shimmer, Stop before Working, and no nested buttons (${JSON.stringify(workInfo)})`,
        );

        // Under reduced motion, the working shimmer line is plain text in --working with no background image.
        await p.emulateMedia({ reducedMotion: "reduce" });
        const rmWork = await p.evaluate(() => {
          const line = document.querySelector(".home-team .team-line.shimmer-text.working");
          const probe = document.createElement("span");
          probe.style.color = "var(--working)";
          document.body.appendChild(probe);
          const expected = getComputedStyle(probe).color;
          probe.remove();
          if (!line) return null;
          const cs = getComputedStyle(line);
          return {
            bgImage: cs.backgroundImage,
            color: cs.color,
            fill: cs.webkitTextFillColor,
            anim: cs.animationName,
            expected,
          };
        });
        await p.emulateMedia({ reducedMotion: "no-preference" });
        ok(
          rmWork
            && rmWork.bgImage === "none"
            && rmWork.anim === "none"
            && rmWork.color === rmWork.expected
            && rmWork.fill === rmWork.expected,
          `reduced-motion desktop working line must be plain text in working colour without background (${JSON.stringify(rmWork)})`,
        );

        await workRow.locator("button.team-stop").click();
        await p.waitForSelector(".toast >> text=Stopped Kitchen Renovation", { timeout: 10000 });
        await p.waitForFunction(() => {
          const rows = [...document.querySelectorAll(".home-team .team-row")];
          const row = rows.find((el) => el.querySelector(".team-name")?.textContent?.trim() === "Kitchen Renovation");
          return !row || (!row.querySelector("button.team-stop") && !row.querySelector(".state.working"));
        }, null, { timeout: 10000 });
      } finally {
        await ctx.close();
      }
    });
  });

  await stage("home: redraws keep focus on Home controls and preserve an interrupted mouse press", async () => {
    await withIsolatedServer("Projects/Website Relaunch=asks", async ({ pairUrl, vaultDir }) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
      const p = await ctx.newPage();
      watch(p, "home-redraw-focus");
      try {
        await p.goto(pairUrl);
        await p.waitForSelector(".today.home-v2 .home-needs .req-row.question .req-actions button");
        await p.waitForSelector(".today.home-v2 .home-team .team-toggle");

        // 1. Focus on a team row survives a live redraw pushed from the server.
        const teamBtn = p.locator(".home-team .team-row .team-main").first();
        const teamFocusKey = await teamBtn.getAttribute("data-focus");
        ok(teamFocusKey && teamFocusKey.startsWith("home:team:"), `team row has data-focus (${teamFocusKey})`);
        await teamBtn.focus();
        await Promise.all([
          p.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
          Promise.resolve().then(() => appendFileSync(join(vaultDir, "Areas/Family/Birthdays.md"), "\n- Aunt Bea: 9 May\n")),
        ]);
        await p.waitForSelector(".home-changes .queue-row >> text=Birthdays", { timeout: 10000 });
        ok(
          await p.evaluate((k) => document.activeElement?.getAttribute("data-focus") === k, teamFocusKey),
          `focus stayed on team row ${teamFocusKey} after Home redraw`,
        );

        // 2. Focus on an answer button survives a live redraw.
        const ansBtn = p.locator(".home-needs .req-row.question .req-actions button").first();
        const ansFocusKey = await ansBtn.getAttribute("data-focus");
        ok(ansFocusKey && ansFocusKey.startsWith("home:req:"), `answer button has data-focus (${ansFocusKey})`);
        await ansBtn.focus();
        await Promise.all([
          p.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
          Promise.resolve().then(() => appendFileSync(join(vaultDir, "Areas/Health/Routines.md"), "\n- Evening walk\n")),
        ]);
        await p.waitForSelector(".home-changes .queue-row >> text=Routines", { timeout: 10000 });
        ok(
          await p.evaluate((k) => document.activeElement?.getAttribute("data-focus") === k, ansFocusKey),
          `focus stayed on answer button ${ansFocusKey} after Home redraw`,
        );

        // 3. Focus on "Show all N" survives a live redraw.
        const toggleBtn = p.locator(".home-team .team-toggle");
        await toggleBtn.focus();
        await Promise.all([
          p.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
          Promise.resolve().then(() => appendFileSync(join(vaultDir, "Areas/Career/Goals.md"), "\n- Review roadmap\n")),
        ]);
        await p.waitForSelector(".home-changes .queue-row >> text=Goals", { timeout: 10000 });
        ok(
          await p.evaluate(() => document.activeElement?.getAttribute("data-focus") === "home:team:toggle"),
          "focus stayed on Show all toggle after Home redraw",
        );

        // 4. A mouse press on one Home control while another has focus survives a redraw (Show all, team row, answer button).
        const pressAcrossRedraw = async (target, priorFocus, fileRel, line) => {
          await priorFocus.focus();
          await target.scrollIntoViewIfNeeded();
          const b = await target.boundingBox();
          ok(b, "Home press target has bounding box");
          await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
          await p.mouse.down();
          await Promise.all([
            p.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
            Promise.resolve().then(() => appendFileSync(join(vaultDir, fileRel), line)),
          ]);
          await p.waitForTimeout(100);
          await p.mouse.up();
        };

        await pressAcrossRedraw(toggleBtn, p.locator(".home-team .team-row .team-main").first(), "Resources/Recipes/Weeknight dal.md", "\n- Add lime\n");
        await p.waitForFunction(() => document.querySelector(".home-team .team-toggle")?.textContent?.trim() === "Show fewer", null, { timeout: 5000 });
        await p.waitForSelector(".home-changes .queue-row >> text=Weeknight dal", { timeout: 10000 });

        await pressAcrossRedraw(
          p.locator(".home-team .team-row", { hasText: "Finances" }).locator(".team-main"),
          toggleBtn,
          "Projects/Garden beds.org",
          "\n- Check cedar planks\n",
        );
        await p.waitForSelector(".app-view .app-frame", { timeout: 5000 });
        ok(decodeURI(p.url()).includes("Areas/Finances/Space/index.html"), "interrupted team row press opened Finances space");
        await p.locator(".app-rail .ar-btn[data-nav='home']").click();
        await p.waitForSelector(".today.home-v2 .home-needs .req-row.question .req-actions button");
        await p.waitForSelector(".today.home-v2 .home-team .team-toggle");

        // 5. "Show N more" moves focus to the first row it adds (Next actions and Needs you).
        const nextMore = p.locator(".next-actions > button", { hasText: /^Show \d+ more$/ });
        if (await nextMore.count()) {
          await nextMore.focus();
          await p.keyboard.press("Enter");
          const focusedFifthTask = await p.evaluate(() => {
            const rows = [...document.querySelectorAll(".next-actions .task-row")];
            return rows.length > 4 && document.activeElement === rows[4];
          });
          ok(focusedFifthTask, "Next actions Show N more focuses the first added task row");
        }

        await p.route("**/api/today", async (route) => {
          const resp = await route.fetch();
          const data = await resp.json();
          const baseBot = (data.bots ?? [])[0];
          const extraReplies = [1, 2, 3, 4, 5].map((n) => ({
            bot_id: baseBot?.id ?? "b1",
            bot: baseBot?.name ?? "Agent",
            thread_id: `extra-thread-${n}`,
            title: `Extra reply ${n}`,
          }));
          data.needs_you = { ...(data.needs_you ?? {}), replies: [...(data.needs_you?.replies ?? []), ...extraReplies] };
          await route.fulfill({ response: resp, json: data });
        });
        await p.reload();
        await p.waitForSelector(".home-needs > button >> text=/Show \\d+ more/");
        // Card heading buttons sit beside their headings, not inside h2.
        const headCheck = await p.evaluate(() => ({
          buttonsInsideH2: document.querySelectorAll(".today.home-v2 h2 button").length,
          needsCount: Number(document.querySelector(".home-needs h2 .count")?.textContent),
          needsBtnBeside: Boolean(document.querySelector(".home-needs .card-head > h2 + button.home-needs-link")),
          teamH2: document.querySelector(".home-team h2")?.textContent?.trim() ?? "",
          changesH2: document.querySelector(".home-changes h2")?.textContent?.trim() ?? "",
          nextH2: document.querySelector(".next-actions h2")?.textContent?.trim() ?? "",
          teamBtnBeside: Boolean(document.querySelector(".home-team .card-head > button.team-toggle")),
          changesBtnBeside: Boolean(document.querySelector(".home-changes .card-head > button")),
          nextBtnBeside: Boolean(document.querySelector(".next-actions .card-head > button")),
        }));
        const needsHeading = await p.getByRole("heading", { name: `Needs you ${headCheck.needsCount}`, exact: true }).count();
        ok(
          headCheck.buttonsInsideH2 === 0
            && headCheck.needsCount >= 2
            && headCheck.needsBtnBeside
            && needsHeading === 1
            && headCheck.teamH2 === "Your team"
            && !headCheck.changesH2.includes("Mark all seen")
            && !headCheck.nextH2.includes("All tasks")
            && headCheck.teamBtnBeside
            && headCheck.changesBtnBeside
            && headCheck.nextBtnBeside,
          `card heading buttons stand beside h2, not inside it (${JSON.stringify({ ...headCheck, needsHeading })})`,
        );
        console.log(`    Home headings (${headCheck.needsCount} needs) have ${headCheck.buttonsInsideH2} buttons inside h2`);

        const needsMore = p.locator(".home-needs > button", { hasText: /^Show \d+ more$/ });
        await needsMore.focus();
        await p.keyboard.press("Enter");
        const focusedAddedReq = await p.evaluate(() => {
          const rows = [...document.querySelectorAll(".home-needs .req-row")];
          const active = document.activeElement;
          return rows.length > 4 && Boolean(active && active !== document.body && rows[4].contains(active));
        });
        ok(focusedAddedReq, "Needs you Show N more focuses the first added request row");
        await p.unroute("**/api/today");

        await p.reload();
        await p.waitForSelector(".today.home-v2 .home-needs .req-row.question .req-actions button");

        // 6. A press that opens a context menu (no mouseup) releases the redraw hold and flushes once so Home is not stale.
        const ctxTarget = p.locator(".home-team .team-toggle");
        await ctxTarget.scrollIntoViewIfNeeded();
        const ctxBox = await ctxTarget.boundingBox();
        ok(ctxBox, "context menu target has bounding box");
        await p.mouse.move(ctxBox.x + ctxBox.width / 2, ctxBox.y + ctxBox.height / 2);
        await p.mouse.down();
        await Promise.all([
          p.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
          Promise.resolve().then(() => appendFileSync(join(vaultDir, "Inbox/Article - Calm technology.md"), "\n- Context menu refresh check\n")),
        ]);
        await p.evaluate(() => {
          document.querySelector(".home-team .team-toggle")?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
        await p.waitForSelector(".home-changes .queue-row >> text=Article - Calm technology", { timeout: 250 });
        await p.mouse.up();

        await pressAcrossRedraw(
          p.locator(".home-needs .req-row.question .req-actions button").first(),
          p.locator(".home-team .team-row .team-main").first(),
          "Areas/Family/Birthdays.md",
          "\n- Uncle Ned: 12 Jun\n",
        );
        await p.waitForSelector(".home-needs .req-row.question", { state: "detached", timeout: 10000 });
        await p.waitForSelector(".toast:not(.out) >> text=Sent to Website Relaunch", { timeout: 10000 });
      } finally {
        await ctx.close();
      }
    });
  });

  await stage("home: answer never goes to another request across touch and mouse holds (C8.9 rules 1-2)", async () => {
    const botsResp = await page.evaluate(() => fetch("/api/state").then((r) => r.json()));
    const folderBots = (botsResp.bots ?? []).filter((b) => b.kind !== "vault");
    ok(folderBots.length >= 5, `need at least 5 folder agents for race stage (got ${folderBots.length})`);
    const makeAsk = (bot, i) => ({
      bot_id: bot.id,
      bot: bot.name,
      thread_id: `race-t-${i}`,
      message_id: `race-m-${i}`,
      question: `Question ${i}: shall we go ahead with item ${i}?`,
      answers: [`Yes ${i}`, `No ${i}`],
      at: new Date().toISOString(),
    });
    const choiceSel = ".home-v2 .home-needs .req-row.lead .req-actions button, .home-v2 .home-needs .req-row .req-actions button, .today .stage .ask-card .ask-actions button";
    const positions = [
      { id: "coverUp", input: "touch", viewport: { width: 466, height: 678 }, env: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 } },
      { id: "coverSide", input: "touch", viewport: { width: 678, height: 466 }, env: { safe: { top: 0, right: 84, bottom: 21, left: 0 }, standalone: true, angle: 90 } },
      { id: "openV", input: "touch", viewport: { width: 669, height: 867 }, env: null },
      { id: "openH", input: "touch", viewport: { width: 951, height: 620 }, env: null },
      { id: "book", input: "touch", viewport: { width: 951, height: 620 }, env: { posture: "folded", segments: [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }] } },
      { id: "laptop", input: "touch", viewport: { width: 669, height: 867 }, env: { posture: "folded", segments: [{ left: 0, top: 0, width: 669, height: 424 }, { left: 0, top: 444, width: 669, height: 423 }] } },
      { id: "phone", input: "touch", viewport: { width: 390, height: 844 }, env: null },
      { id: "desktop", input: "mouse", viewport: { width: 1440, height: 900 }, env: null },
    ];
    const runPosition = async (pos, code) => {
      const model = { asks: [makeAsk(folderBots[0], 1), makeAsk(folderBots[1], 2)], posts: [] };
      const isTouch = pos.input === "touch";
      const rCtx = await browser.newContext({
        viewport: pos.viewport,
        deviceScaleFactor: 2,
        isMobile: isTouch,
        hasTouch: isTouch,
      });
      if (pos.env) {
        await rCtx.addInitScript((env) => {
          try {
            if (env.safe) {
              const orig = window.getComputedStyle;
              window.getComputedStyle = function (el, ...rest) {
                const cs = orig.call(this, el, ...rest);
                if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
                  const s = env.safe;
                  return new Proxy(cs, {
                    get(t, prop) {
                      if (prop === "paddingTop") return `${s.top}px`;
                      if (prop === "paddingRight") return `${s.right}px`;
                      if (prop === "paddingBottom") return `${s.bottom}px`;
                      if (prop === "paddingLeft") return `${s.left}px`;
                      const v = t[prop];
                      return typeof v === "function" ? v.bind(t) : v;
                    },
                  });
                }
                return cs;
              };
            }
            if (env.standalone) Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
            if (typeof env.angle === "number") Object.defineProperty(screen, "orientation", { configurable: true, value: { angle: env.angle, type: "portrait-primary", addEventListener() {}, removeEventListener() {} } });
            if (env.segments) {
              Object.defineProperty(window, "viewport", { configurable: true, value: { segments: env.segments } });
              Object.defineProperty(navigator, "devicePosture", { configurable: true, value: { type: env.posture ?? "folded", addEventListener() {}, removeEventListener() {} } });
            }
          } catch { /* ignore */ }
        }, pos.env);
      }
      await rCtx.route("**/api/today*", async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        data.needs_you = { ...data.needs_you, asks: model.asks, waiting: [], replies: [] };
        await route.fulfill({ response: resp, json: data });
      });
      await rCtx.route(/\/api\/bots\/[^/]+\/messages$/, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const body = JSON.parse(route.request().postData() || "{}");
        model.posts.push(body);
        if (body.ask_message_id) {
          const i = model.asks.findIndex((a) => a.message_id === body.ask_message_id);
          if (i >= 0) model.asks.splice(i, 1);
        }
        await route.fulfill({ status: 200, json: { ok: true, thread_id: body.thread_id ?? "t-new", message: { id: "x" } } });
      });
      const rPage = await rCtx.newPage();
      watch(rPage, `race-${pos.id}`);
      try {
        await rPage.goto(`${baseUrl}/?pair=${code}`);
        await rPage.waitForSelector(choiceSel);
        const cdp = isTouch ? await rCtx.newCDPSession(rPage) : null;

        const resetModel = async () => {
          // This fixture reuses the same question IDs. The answered question
          // must actually leave Home before it can be offered again.
          if (model.posts.length) {
            await waitForAsync(rPage, async () => {
              const { store } = await import("/web/state.ts");
              return !store.get().today?.needs_you?.asks?.some((a) => a.message_id === "race-m-1");
            }, null, pos.id + " answered request to leave Home", 5000);
          }
          model.asks = [makeAsk(folderBots[0], 1), makeAsk(folderBots[1], 2)];
          model.posts = [];
          // An earlier answer may still be refreshing the list for the previous
          // round. Start a fresh read of this round after resetting the lead.
          await rPage.evaluate(async () => {
            const [home, state] = await Promise.all([import("/web/ui/home.ts"), import("/web/state.ts")]);
            home.resetHomeLead();
            await state.loadToday(true);
          });
          await rPage.waitForFunction((sel) => {
            const btn = document.querySelector(sel);
            const resting = document.querySelector(".today.choices-resting");
            return Boolean(btn && btn.textContent?.trim() === "Yes 1" && !resting);
          }, choiceSel, { timeout: 5000 });
        };

        // Normal tap/click with no update in between sends exactly one answer.
        await resetModel();
        const normalBox = await rPage.locator(choiceSel).first().boundingBox();
        ok(normalBox, `${pos.id} normal answer box`);
        const nx = normalBox.x + normalBox.width / 2;
        const ny = normalBox.y + normalBox.height / 2;
        if (isTouch) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: nx, y: ny }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } else {
          await rPage.mouse.click(nx, ny);
        }
        await rPage.waitForTimeout(250);
        ok(
          model.posts.length === 1 && model.posts[0].ask_message_id === "race-m-1",
          `${pos.id} normal tap must send race-m-1 once (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
        );

        // Race: finger/mouse down on first answer, new request arrives as first, lift after 300 / 700 / 1200 ms.
        for (const holdMs of [300, 700, 1200]) {
          await resetModel();
          const bb = await rPage.locator(choiceSel).first().boundingBox();
          ok(bb, `${pos.id} answer box before ${holdMs}ms hold`);
          const x = bb.x + bb.width / 2;
          const y = bb.y + bb.height / 2;
          if (isTouch) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          } else {
            await rPage.mouse.move(x, y);
            await rPage.mouse.down();
          }
          model.asks.unshift(makeAsk(folderBots[4], 9));
          void rPage.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
          await rPage.waitForTimeout(holdMs);
          if (isTouch) {
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          } else {
            await rPage.mouse.up();
          }
          await rPage.waitForTimeout(350);
          const ids = model.posts.map((x) => x.ask_message_id);
          ok(!ids.includes("race-m-9"), `${pos.id} ${holdMs}ms hold sent to new request race-m-9 (${JSON.stringify(ids)})`);
          if (holdMs < 1000) {
            ok(ids.length === 1 && ids[0] === "race-m-1", `${pos.id} ${holdMs}ms hold must send race-m-1 (got ${JSON.stringify(ids)})`);
          } else {
            ok(ids.length === 0 || (ids.length === 1 && ids[0] === "race-m-1"), `${pos.id} ${holdMs}ms hold must send race-m-1 or nothing (got ${JSON.stringify(ids)})`);
          }
        }

        // Keyboard (Enter) and no-press click still send as today on desktop and cover.
        if (pos.id === "desktop" || pos.id === "coverUp") {
          await resetModel();
          await rPage.locator(choiceSel).first().focus();
          await rPage.keyboard.press("Enter");
          await rPage.waitForTimeout(250);
          ok(
            model.posts.length === 1 && model.posts[0].ask_message_id === "race-m-1",
            `${pos.id} keyboard Enter must send race-m-1 (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
          );

          await resetModel();
          await rPage.evaluate((sel) => { document.querySelector(sel)?.click(); }, choiceSel);
          await rPage.waitForTimeout(250);
          ok(
            model.posts.length === 1 && model.posts[0].ask_message_id === "race-m-1",
            `${pos.id} click without press must send race-m-1 (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
          );
        }

        // Book right half also holds redraws during an active press on a right-half control.
        if (pos.id === "book") {
          const rightBtn = rPage.locator(".home-book-right .command-field");
          await rightBtn.waitFor({ state: "visible" });
          await rightBtn.evaluate((el) => { el.__bookHoldMark = true; });
          const rb = await rightBtn.boundingBox();
          ok(rb, "book right half command field box");
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rb.x + rb.width / 2, y: rb.y + rb.height / 2 }] });
          await rPage.evaluate(() => import("/web/state.ts").then((s) => s.store.set({ bots: s.store.get().bots.map((b) => ({ ...b })) })));
          await rPage.waitForTimeout(150);
          const survived = await rPage.evaluate(() => Boolean(document.querySelector(".home-book-right .command-field")?.__bookHoldMark));
          await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
          ok(survived, "book right half held redraw while finger was down");
        }
      } finally {
        await rCtx.close();
      }
    };
    for (let i = 0; i < positions.length; i += 2) {
      const batch = positions.slice(i, i + 2).map((pos) => [pos, pairingCode()]);
      await Promise.all(batch.map(([pos, code]) => runPosition(pos, code)));
    }
  });

  await stage("home: touch scroll holds redraw past 1 s until lift and rest, keeping scroll place (C8.9 rule 2)", async () => {
    const botsResp = await page.evaluate(() => fetch("/api/state").then((r) => r.json()));
    const folderBots = (botsResp.bots ?? []).filter((b) => b.kind !== "vault");
    const makeAsk = (bot, i) => ({
      bot_id: bot.id,
      bot: bot.name,
      thread_id: `scroll-t-${i}`,
      message_id: `scroll-m-${i}`,
      question: `Scroll Q${i}: shall we proceed with item ${i}?`,
      answers: [`Yes ${i}`, `No ${i}`],
      at: new Date().toISOString(),
    });
    const scrollPositions = [
      { id: "coverUp", viewport: { width: 466, height: 678 }, env: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true } },
      { id: "book", viewport: { width: 951, height: 620 }, env: { posture: "folded", segments: [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }] } },
      { id: "phone", viewport: { width: 393, height: 852 }, env: null },
    ];
    for (const pos of scrollPositions) {
      const model = {
        asks: [makeAsk(folderBots[0], 1), makeAsk(folderBots[1], 2), makeAsk(folderBots[2], 3)],
      };
      const ctx = await browser.newContext({ viewport: pos.viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      if (pos.env) {
        await ctx.addInitScript((env) => {
          try {
            if (env.safe) {
              const orig = window.getComputedStyle;
              window.getComputedStyle = function (el, ...rest) {
                const cs = orig.call(this, el, ...rest);
                if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
                  const s = env.safe;
                  return new Proxy(cs, {
                    get(t, prop) {
                      if (prop === "paddingTop") return `${s.top}px`;
                      if (prop === "paddingRight") return `${s.right}px`;
                      if (prop === "paddingBottom") return `${s.bottom}px`;
                      if (prop === "paddingLeft") return `${s.left}px`;
                      const v = t[prop];
                      return typeof v === "function" ? v.bind(t) : v;
                    },
                  });
                }
                return cs;
              };
            }
            if (env.standalone) Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
            if (env.segments) {
              Object.defineProperty(window, "viewport", { configurable: true, value: { segments: env.segments } });
              Object.defineProperty(navigator, "devicePosture", { configurable: true, value: { type: env.posture ?? "folded", addEventListener() {}, removeEventListener() {} } });
            }
          } catch { /* ignore */ }
        }, pos.env);
      }
      await ctx.route("**/api/today*", async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        data.needs_you = { ...data.needs_you, asks: model.asks, waiting: [], replies: [] };
        data.changes = Array.from({ length: 10 }, (_, i) => ({
          path: `Projects/Website Relaunch/Change ${i}.md`,
          author: folderBots[0].id,
          author_name: folderBots[0].name,
          at: new Date().toISOString(),
          created: false,
        }));
        await route.fulfill({ response: resp, json: data });
      });
      const p = await ctx.newPage();
      watch(p, `scroll-hold-${pos.id}`);
      try {
        await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
        await p.waitForSelector(".today h1.home-title");
        await p.waitForFunction(() => document.querySelector(".today h1.home-title")?.textContent?.includes("3 things need you"));
        const box = await p.evaluate(() => {
          const sc = document.querySelector(".page-scroll");
          const r = sc.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: Math.min(r.bottom - 40, r.top + r.height - 40), maxScroll: sc.scrollHeight - sc.clientHeight };
        });
        ok(box.maxScroll > 120, `${pos.id} scroll hold: not enough scroll range (${box.maxScroll})`);
        await p.evaluate(() => {
          window.__scrollMuts = [];
          const sc = document.querySelector(".page-scroll");
          new MutationObserver(() => {
            window.__scrollMuts.push({ top: sc.scrollTop, title: document.querySelector(".today h1.home-title")?.textContent?.trim() });
          }).observe(sc, { childList: true, subtree: true });
        });
        const cdp = await ctx.newCDPSession(p);
        const startY = box.y;
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: startY }] });
        const steps = 60;
        for (let i = 1; i <= steps; i++) {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x, y: startY - (220 * i) / steps }] });
          if (i === 30) {
            model.asks.unshift(makeAsk(folderBots[3], 9));
            void p.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
          }
          await p.waitForTimeout(50);
        }
        const beforeLift = await p.evaluate(() => ({
          muts: window.__scrollMuts.slice(),
          top: document.querySelector(".page-scroll").scrollTop,
          title: document.querySelector(".today h1.home-title")?.textContent?.trim(),
        }));
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await p.waitForFunction(() => document.querySelector(".today h1.home-title")?.textContent?.includes("4 things need you"), null, { timeout: 2500 });
        await p.waitForTimeout(200);
        const afterRest = await p.evaluate(() => ({
          muts: window.__scrollMuts.slice(),
          top: document.querySelector(".page-scroll").scrollTop,
          title: document.querySelector(".today h1.home-title")?.textContent?.trim(),
        }));
        ok(beforeLift.muts.length === 0, `${pos.id}: Home DOM mutated before lift (${JSON.stringify(beforeLift.muts)})`);
        ok(beforeLift.title === "3 things need you", `${pos.id}: headline changed before lift (${beforeLift.title})`);
        ok(beforeLift.top > 40, `${pos.id}: touch drag did not scroll (${beforeLift.top})`);
        ok(afterRest.muts.length > 0 && afterRest.title === "4 things need you", `${pos.id}: redraw did not run after rest (${JSON.stringify(afterRest)})`);
        ok(Math.abs(afterRest.top - beforeLift.top) <= 4, `${pos.id}: scroll position changed after redraw (${beforeLift.top} -> ${afterRest.top})`);
      } finally {
        await ctx.close();
      }
    }
  });

  await stage("home: moved choices rest for 500 ms, stay keyboard-usable, and block double-taps (C8.9 rule 3)", async () => {
    const botsResp = await page.evaluate(() => fetch("/api/state").then((r) => r.json()));
    const folderBots = (botsResp.bots ?? []).filter((b) => b.kind !== "vault");
    const makeAsk = (bot, i) => ({
      bot_id: bot.id,
      bot: bot.name,
      thread_id: `rest-t-${i}`,
      message_id: `rest-m-${i}`,
      question: `Rest question ${i}: shall we proceed with item ${i}?`,
      answers: [`Yes ${i}`, `No ${i}`],
      at: new Date().toISOString(),
    });

    // Part A: desktop / rows layout — new first request arrives, 100 ms tap ignored, 700 ms tap sends, double-tap sends once.
    {
      const model = { asks: [makeAsk(folderBots[0], 1), makeAsk(folderBots[1], 2)], posts: [] };
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
      await ctx.route("**/api/today*", async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        data.needs_you = { ...data.needs_you, asks: model.asks, waiting: [], replies: [] };
        await route.fulfill({ response: resp, json: data });
      });
      await ctx.route(/\/api\/bots\/[^/]+\/messages$/, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const body = JSON.parse(route.request().postData() || "{}");
        model.posts.push(body);
        if (body.ask_message_id) {
          const i = model.asks.findIndex((a) => a.message_id === body.ask_message_id);
          if (i >= 0) model.asks.splice(i, 1);
        }
        await route.fulfill({ status: 200, json: { ok: true, thread_id: body.thread_id ?? "t-new", message: { id: "x" } } });
      });
      const p = await ctx.newPage();
      watch(p, "choice-rest-desktop");
      try {
        await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
        const firstChoice = p.locator(".home-v2 .home-needs .req-row .req-actions button").first();
        await firstChoice.waitFor({ state: "visible" });
        // First draw starts no rest.
        const initialState = await p.evaluate(() => {
          const root = document.querySelector(".today.home-v2");
          const btn = document.querySelector('.home-v2 .req-actions button[data-ask-choice="1"]');
          return { resting: Boolean(root?.classList.contains("choices-resting")), opacity: btn ? getComputedStyle(btn).opacity : null };
        });
        ok(!initialState.resting && initialState.opacity === "1", `first draw must not rest (${JSON.stringify(initialState)})`);

        const oldBox = await firstChoice.boundingBox();
        ok(oldBox, "old first choice box");
        // New request arrives as first.
        model.asks.unshift(makeAsk(folderBots[4], 9));
        await p.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
        await p.waitForSelector(".today.home-v2.choices-resting");

        // During rest: 75% opacity, no transition, and the choice stays in the accessibility tree.
        const restStyle = await p.evaluate(() => {
          const btn = document.querySelector('.home-v2 .req-actions button[data-ask-choice="1"]');
          const cs = btn ? getComputedStyle(btn) : null;
          return {
            opacity: cs?.opacity,
            disabled: btn?.disabled,
            ariaDisabled: btn?.getAttribute("aria-disabled"),
            transitionDuration: cs?.transitionDuration,
          };
        });
        ok(
          restStyle.opacity === "0.75" && !restStyle.disabled && restStyle.ariaDisabled === null && restStyle.transitionDuration === "0s",
          `resting choice style invalid (${JSON.stringify(restStyle)})`,
        );

        // Tap 100 ms after redraw where the old first answer was -> nothing is sent.
        await p.waitForTimeout(100);
        await p.mouse.click(oldBox.x + oldBox.width / 2, oldBox.y + oldBox.height / 2);
        await p.waitForTimeout(100);
        ok(model.posts.length === 0, `tap 100 ms after move must send nothing (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`);

        // Wait until 700 ms after redraw (rest ends by itself) -> tap sends to the request under it (rest-m-9).
        await p.waitForTimeout(550);
        ok(
          await p.evaluate(() => !document.querySelector(".today.home-v2")?.classList.contains("choices-resting")),
          "choice rest must end by itself after 500 ms",
        );
        await p.mouse.click(oldBox.x + oldBox.width / 2, oldBox.y + oldBox.height / 2);
        await p.waitForTimeout(250);
        ok(
          model.posts.length === 1 && model.posts[0].ask_message_id === "rest-m-9",
          `tap 700 ms after move must send rest-m-9 (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
        );

        // Keyboard Enter during rest still sends (not held back for keyboard / screen reader).
        model.asks = [makeAsk(folderBots[0], 11), makeAsk(folderBots[1], 12)];
        model.posts = [];
        await p.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
        await p.waitForSelector(".today.home-v2.choices-resting");
        await p.locator('.home-v2 .req-actions button[data-ask-choice="1"]').first().focus();
        await p.keyboard.press("Enter");
        await p.waitForTimeout(200);
        ok(
          model.posts.length === 1 && model.posts[0].ask_message_id === "rest-m-11",
          `keyboard Enter during rest must still send (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
        );

        // Double tap on an answer sends exactly one answer (even when the first returns fast and shifts the second up).
        model.asks = [makeAsk(folderBots[0], 21), makeAsk(folderBots[1], 22)];
        model.posts = [];
        await p.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
        await p.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });
        const dbBox = await p.locator('.home-v2 .req-actions button[data-ask-choice="1"]').first().boundingBox();
        ok(dbBox, "double-tap answer box");
        await p.mouse.click(dbBox.x + dbBox.width / 2, dbBox.y + dbBox.height / 2);
        await p.waitForTimeout(80);
        await p.mouse.click(dbBox.x + dbBox.width / 2, dbBox.y + dbBox.height / 2);
        await p.waitForTimeout(300);
        ok(
          model.posts.length === 1 && model.posts[0].ask_message_id === "rest-m-21",
          `double tap on an answer must send exactly one answer (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
        );
      } finally {
        await ctx.close();
      }
    }

    // Part B: upright cover (touch) — double tap on "Answer" sends none, and double tap on lead answer sends one.
    {
      const model = { asks: [makeAsk(folderBots[0], 31), makeAsk(folderBots[1], 32), makeAsk(folderBots[2], 33)], posts: [] };
      const ctx = await browser.newContext({ viewport: { width: 466, height: 678 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      await ctx.addInitScript(() => {
        try {
          const orig = window.getComputedStyle;
          window.getComputedStyle = function (el, ...rest) {
            const cs = orig.call(this, el, ...rest);
            if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
              return new Proxy(cs, {
                get(t, prop) {
                  if (prop === "paddingTop") return "0px";
                  if (prop === "paddingRight") return "84px";
                  if (prop === "paddingBottom") return "34px";
                  if (prop === "paddingLeft") return "0px";
                  const v = t[prop];
                  return typeof v === "function" ? v.bind(t) : v;
                },
              });
            }
            return cs;
          };
          Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
        } catch { /* ignore */ }
      });
      await ctx.route("**/api/today*", async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        data.needs_you = { ...data.needs_you, asks: model.asks, waiting: [], replies: [] };
        await route.fulfill({ response: resp, json: data });
      });
      await ctx.route(/\/api\/bots\/[^/]+\/messages$/, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const body = JSON.parse(route.request().postData() || "{}");
        model.posts.push(body);
        if (body.ask_message_id) {
          const i = model.asks.findIndex((a) => a.message_id === body.ask_message_id);
          if (i >= 0) model.asks.splice(i, 1);
        }
        await route.fulfill({ status: 200, json: { ok: true, thread_id: body.thread_id ?? "t-new", message: { id: "x" } } });
      });
      const p = await ctx.newPage();
      watch(p, "choice-rest-cover");
      try {
        await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
        await p.waitForSelector(".home-v2 .req-row.compact .req-compact-btn");
        const cdp = await ctx.newCDPSession(p);
        const tapAt = async (x, y) => {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        };

        // Double tap on "Answer" promotes compact row and sends nothing (even when second tap lands on the new lead's choice button).
        const ansBtn = p.locator(".home-v2 .req-row.compact .req-compact-btn").first();
        const ab = await ansBtn.boundingBox();
        ok(ab, "compact Answer button box");
        await tapAt(ab.x + ab.width / 2, ab.y + ab.height / 2);
        await p.waitForTimeout(80);
        // Tap both at the same spot (habitual double tap) and on the newly shown first answer button.
        await tapAt(ab.x + ab.width / 2, ab.y + ab.height / 2);
        const newLeadBtn = await p.locator(".home-v2 .req-row.lead .req-actions button").first().boundingBox();
        if (newLeadBtn) await tapAt(newLeadBtn.x + newLeadBtn.width / 2, newLeadBtn.y + newLeadBtn.height / 2);
        await p.waitForTimeout(250);
        ok(
          model.posts.length === 0,
          `double tap on Answer must send no answers (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
        );

        // Wait for rest to end, then double tap the lead's first answer -> sends exactly one answer.
        await p.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });
        const lb = await p.locator(".home-v2 .req-row.lead .req-actions button").first().boundingBox();
        ok(lb, "lead first answer box");
        await tapAt(lb.x + lb.width / 2, lb.y + lb.height / 2);
        await p.waitForTimeout(80);
        await tapAt(lb.x + lb.width / 2, lb.y + lb.height / 2);
        await p.waitForTimeout(300);
        ok(
          model.posts.length === 1 && model.posts[0].ask_message_id === "rest-m-32",
          `double tap on lead answer must send exactly one answer rest-m-32 (got ${JSON.stringify(model.posts.map((x) => x.ask_message_id))})`,
        );
      } finally {
        await ctx.close();
      }
    }
  });

  await stage("home: lead request stays across arrivals, in-flight answers, 5-item cut, leave/reopen, and column face (C12.3)", async () => {
    const botsResp = await page.evaluate(() => fetch("/api/state").then((r) => r.json()));
    const folderBots = (botsResp.bots ?? []).filter((b) => b.kind !== "vault");
    const makeAsk = (bot, i) => ({
      bot_id: bot.id,
      bot: bot.name,
      thread_id: `lead-t-${i}`,
      message_id: `lead-m-${i}`,
      question: `Lead Q${i}: decision ${i}?`,
      answers: [`Pick ${i}`, `Skip ${i}`],
      at: new Date().toISOString(),
    });
    const model = {
      asks: [makeAsk(folderBots[0], 1), makeAsk(folderBots[1], 2), makeAsk(folderBots[2], 3)],
      holdPosts: false,
      failNext: false,
      releasers: [],
      posts: [],
    };
    const ctx = await browser.newContext({ viewport: { width: 466, height: 678 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    await ctx.addInitScript(() => {
      try {
        const orig = window.getComputedStyle;
        window.getComputedStyle = function (el, ...rest) {
          const cs = orig.call(this, el, ...rest);
          if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
            return new Proxy(cs, {
              get(t, prop) {
                if (prop === "paddingTop") return "0px";
                if (prop === "paddingRight") return "84px";
                if (prop === "paddingBottom") return "34px";
                if (prop === "paddingLeft") return "0px";
                const v = t[prop];
                return typeof v === "function" ? v.bind(t) : v;
              },
            });
          }
          return cs;
        };
        Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
      } catch { /* ignore */ }
    });
    await ctx.route("**/api/today*", async (route) => {
      const resp = await route.fetch();
      const data = await resp.json();
      data.needs_you = { ...data.needs_you, asks: model.asks, waiting: [], replies: [] };
      await route.fulfill({ response: resp, json: data });
    });
    await ctx.route(/\/api\/bots\/[^/]+\/messages$/, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const body = JSON.parse(route.request().postData() || "{}");
      model.posts.push(body);
      if (model.holdPosts) await new Promise((res) => model.releasers.push(res));
      if (model.failNext) {
        model.failNext = false;
        await route.fulfill({ status: 500, json: { error: "Temporary failure" } });
        return;
      }
      if (body.ask_message_id) {
        const i = model.asks.findIndex((a) => a.message_id === body.ask_message_id);
        if (i >= 0) model.asks.splice(i, 1);
      }
      await route.fulfill({ status: 200, json: { ok: true, thread_id: body.thread_id ?? "t-new", message: { id: "x" } } });
    });
    const p = await ctx.newPage();
    watch(p, "lead-stability");
    const snap = () => p.evaluate(() => {
      const rows = [...document.querySelectorAll(".home-v2 .home-needs .req-row")].map((r) => ({
        lead: r.classList.contains("lead"),
        compact: r.classList.contains("compact"),
        text: r.querySelector(".req-text")?.textContent?.trim() ?? "",
      }));
      return { lead: rows.find((r) => r.lead)?.text ?? null, rows };
    });
    const refresh = async () => {
      await p.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
      await p.waitForTimeout(120);
    };
    try {
      await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
      await p.waitForSelector(".home-v2 .home-needs .req-row.lead");

      // 1. New first request arrives: Q1 stays lead and new Q9 is a compact row.
      model.asks.unshift(makeAsk(folderBots[3], 9));
      await refresh();
      const s1 = await snap();
      ok(
        s1.lead === "Lead Q1: decision 1?" && s1.rows[0]?.compact && s1.rows[0]?.text === "Lead Q9: decision 9?",
        `new first request must join as compact while Q1 stays lead (${JSON.stringify(s1)})`,
      );

      // 2. Five requests with lead Q1 pushed to 5th place: Q1 shows as the 4th row (still lead).
      model.asks = [
        makeAsk(folderBots[3], 9),
        makeAsk(folderBots[4], 10),
        makeAsk(folderBots[1], 11),
        makeAsk(folderBots[2], 12),
        makeAsk(folderBots[0], 1),
      ];
      await refresh();
      const s2 = await snap();
      ok(
        s2.rows.length === 4 && s2.rows[3]?.lead && s2.rows[3]?.text === "Lead Q1: decision 1?",
        `lead pushed to 5th place must show as 4th (${JSON.stringify(s2)})`,
      );

      // 3. Lead Q1 answered somewhere else: first remaining request (Q9) becomes the lead.
      model.asks = [makeAsk(folderBots[3], 9), makeAsk(folderBots[1], 2), makeAsk(folderBots[2], 3)];
      await refresh();
      const s3 = await snap();
      ok(s3.lead === "Lead Q9: decision 9?", `when lead disappears, first left becomes lead (${JSON.stringify(s3)})`);

      // 4. Pick C (Q3) while B (Q9)'s answer is in flight: C is still the lead after B's answer comes back.
      await p.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });
      model.holdPosts = true;
      await p.locator(".home-v2 .req-row.lead .req-actions button").first().click();
      await p.waitForSelector(".home-v2 .req-row.lead .req-actions button[aria-busy='true']");
      await p.locator(".home-v2 .req-row.compact", { hasText: "Lead Q3" }).locator(".req-compact-btn").click();
      await p.waitForFunction(() => document.querySelector(".home-v2 .req-row.lead .req-text")?.textContent?.includes("Lead Q3"));
      model.holdPosts = false;
      model.releasers.splice(0).forEach((r) => r());
      await p.waitForTimeout(350);
      await refresh();
      const s4 = await snap();
      ok(s4.lead === "Lead Q3: decision 3?", `C picked while B was in flight must stay lead after B returns (${JSON.stringify(s4)})`);

      // 5. Cover column face resets lead to the first request (Q2).
      await p.locator(".duo-rail-needs").click();
      await p.waitForFunction(() => document.querySelector(".home-v2 .req-row.lead .req-text")?.textContent?.includes("Lead Q2"));
      const s5 = await snap();
      ok(s5.lead === "Lead Q2: decision 2?", `column face must reset lead to first (${JSON.stringify(s5)})`);

      // 6. Pick Q3 again, leave Home (Team tab) and reopen Home: first request (Q2) is the lead.
      await p.locator(".home-v2 .req-row.compact", { hasText: "Lead Q3" }).locator(".req-compact-btn").click();
      await p.waitForFunction(() => document.querySelector(".home-v2 .req-row.lead .req-text")?.textContent?.includes("Lead Q3"));
      await p.locator(".duo-rail-nav button[aria-label='Team']").click();
      await p.waitForTimeout(150);
      await p.locator(".duo-rail-nav button[aria-label='Home']").click();
      await p.waitForSelector(".home-v2 .req-row.lead");
      const s6 = await snap();
      ok(s6.lead === "Lead Q2: decision 2?", `leaving and reopening Home must reset lead to first (${JSON.stringify(s6)})`);

      // 7. In-flight answer stays busy and disabled across a live redraw, and becomes usable again on failure (C8.9 rule 6).
      await p.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });
      model.posts = [];
      model.holdPosts = true;
      model.failNext = true;
      await p.locator(".home-v2 .req-row.lead .req-actions button").first().click();
      await p.waitForSelector(".home-v2 .req-row.lead .req-actions button[aria-busy='true']");
      // Force a full Home redraw while the answer is still in flight.
      await p.evaluate(() => import("/web/state.ts").then((s) => s.store.set({ layoutTick: s.store.get().layoutTick + 1 })));
      await p.waitForTimeout(100);
      const afterRedrawBusy = await p.evaluate(() => {
        const row = document.querySelector(".home-v2 .req-row.lead");
        const btns = [...(row?.querySelectorAll(".req-actions button") ?? [])];
        return {
          rowBusy: row?.getAttribute("aria-busy"),
          btns: btns.map((b) => ({
            text: b.textContent?.trim(),
            disabled: b.disabled,
            busy: b.getAttribute("aria-busy"),
            loading: b.classList.contains("is-loading"),
          })),
        };
      });
      ok(
        afterRedrawBusy.rowBusy === "true"
        && afterRedrawBusy.btns.length === 2
        && afterRedrawBusy.btns[0].disabled
        && afterRedrawBusy.btns[0].busy === "true"
        && afterRedrawBusy.btns[0].loading
        && afterRedrawBusy.btns[0].text === "Sending…"
        && afterRedrawBusy.btns[1].disabled,
        `in-flight buttons must remain busy and disabled after redraw (${JSON.stringify(afterRedrawBusy)})`,
      );
      // Clicking either button during flight must not send a second POST.
      await p.locator(".home-v2 .req-row.lead .req-actions button").first().click({ force: true });
      await p.locator(".home-v2 .req-row.lead .req-actions button").nth(1).click({ force: true });
      await p.waitForTimeout(100);
      ok(model.posts.length === 1, `clicking disabled in-flight buttons after redraw must not resend (posts=${model.posts.length})`);
      // Release held request with failure -> buttons redraw free and usable again, and retry succeeds.
      probing = true;
      try {
        model.holdPosts = false;
        model.releasers.splice(0).forEach((r) => r());
        await p.waitForFunction(() => {
          const row = document.querySelector(".home-v2 .req-row.lead");
          const btns = [...(row?.querySelectorAll(".req-actions button") ?? [])];
          return row?.getAttribute("aria-busy") === null && btns.length === 2 && btns.every((b) => !b.disabled) && btns[0].textContent?.trim() === "Pick 2";
        }, null, { timeout: 5000 });
      } finally {
        probing = false;
      }
      await p.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });
      await p.locator(".home-v2 .req-row.lead .req-actions button").first().click();
      await p.waitForFunction(() => document.querySelector(".home-v2 .req-row.lead .req-text")?.textContent?.includes("Lead Q3"), null, { timeout: 5000 });
      ok(model.posts.length === 2, `retry after failed in-flight redraw sends cleanly (posts=${model.posts.length})`);

      // 8. "Show N more" draws displaced rows in the list's exact order at once so the lead does not move on the next update.
      model.asks = [makeAsk(folderBots[0], 101), makeAsk(folderBots[1], 102), makeAsk(folderBots[2], 103), makeAsk(folderBots[3], 104)];
      await p.evaluate(() => import("/web/ui/home.ts").then((h) => h.resetHomeLead()));
      await refresh();
      model.asks = [
        makeAsk(folderBots[4 % folderBots.length], 108),
        makeAsk(folderBots[3 % folderBots.length], 107),
        makeAsk(folderBots[2 % folderBots.length], 106),
        makeAsk(folderBots[1 % folderBots.length], 105),
        ...model.asks,
      ];
      await refresh();
      const moreBtn = p.locator('[data-focus="home:needs:more"]');
      await moreBtn.waitFor({ state: "visible" });
      await moreBtn.click();
      const orderAfterMore = await p.evaluate(() => {
        const rows = [...document.querySelectorAll(".home-v2 .home-needs .req-row")];
        const lead = document.querySelector(".home-v2 .home-needs .req-row.lead");
        return {
          order: rows.map((r) => `${r.querySelector(".req-text")?.textContent?.match(/Lead Q(\d+)/)?.[1] ?? "?"}${r.classList.contains("lead") ? "*" : ""}`).join(","),
          leadTop: lead ? Math.round(lead.getBoundingClientRect().top) : null,
          focusText: document.activeElement?.closest(".req-row")?.querySelector(".req-text")?.textContent?.trim() ?? "",
        };
      });
      await refresh();
      const orderAfterTick = await p.evaluate(() => {
        const rows = [...document.querySelectorAll(".home-v2 .home-needs .req-row")];
        const lead = document.querySelector(".home-v2 .home-needs .req-row.lead");
        return {
          order: rows.map((r) => `${r.querySelector(".req-text")?.textContent?.match(/Lead Q(\d+)/)?.[1] ?? "?"}${r.classList.contains("lead") ? "*" : ""}`).join(","),
          leadTop: lead ? Math.round(lead.getBoundingClientRect().top) : null,
        };
      });
      ok(
        orderAfterMore.order === "108,107,106,105,101*,102,103,104",
        `Show N more must draw rows in list order at once (got ${orderAfterMore.order})`,
      );
      ok(
        orderAfterMore.focusText.includes("Lead Q105"),
        `Show N more must focus the first added row Lead Q105 (got ${orderAfterMore.focusText})`,
      );
      ok(
        orderAfterTick.order === orderAfterMore.order && Math.abs(orderAfterTick.leadTop - orderAfterMore.leadTop) <= 1,
        `next update after Show N more must keep order and lead position (${JSON.stringify({ orderAfterMore, orderAfterTick })})`,
      );

      // 9. When a send succeeds and /api/today still lists the request, "Sending…" ends by itself after 5 s.
      model.asks = [makeAsk(folderBots[0], 201), makeAsk(folderBots[1], 202)];
      await p.evaluate(() => import("/web/ui/home.ts").then((h) => h.resetHomeLead()));
      await refresh();
      await p.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });
      await ctx.route(/\/api\/bots\/[^/]+\/messages$/, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await route.fulfill({ status: 200, json: { ok: true, thread_id: "lead-t-201", message: { id: "x" } } });
      });
      await p.locator(".home-v2 .req-row.lead .req-actions button").first().click();
      await p.waitForSelector(".home-v2 .req-row.lead .req-actions button[aria-busy='true']");
      // Still listed after loadToday -> stays busy while settling.
      await p.waitForTimeout(500);
      const whileSettling = await p.evaluate(() => {
        const b = document.querySelector(".home-v2 .req-row.lead .req-actions button");
        return { text: b?.textContent?.trim(), disabled: b?.disabled };
      });
      ok(
        whileSettling.text === "Sending…" && whileSettling.disabled === true,
        `succeeded send with lagging list must stay busy while settling (${JSON.stringify(whileSettling)})`,
      );
      // With no further server update, the 5 s ceiling clears Sending… and restores the buttons.
      await p.waitForFunction(() => {
        const row = document.querySelector(".home-v2 .req-row.lead");
        const b = row?.querySelector(".req-actions button");
        return row?.getAttribute("aria-busy") === null && b && !b.disabled && b.textContent?.trim() === "Pick 201";
      }, null, { timeout: 7000 });
    } finally {
      await ctx.close();
    }
  });

  await stage("home: long choice labels (2x60 and 1x200 chars) wrap cleanly on desktop and phone (C8.9 rule 5)", async () => {
    const choice60A = "Yes, move the launch date to 12 January and tell the agency!";
    const choice60B = "No, keep the launch date as planned and ask me again Monday!";
    const choice200 = (
      "Yes, move the launch of the redesigned website to the second week of January so the agency has time for mobile QA, the copy review, the final accessibility fixes, and a calm handoff before we ship."
    ).padEnd(200, "!").slice(0, 200);
    const configs = [
      { id: "desktop-1440", minH: 36, opts: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" } },
      { id: "desktop-1000", minH: 36, opts: { viewport: { width: 1000, height: 800 }, deviceScaleFactor: 2, serviceWorkers: "block" } },
      { id: "phone-390", minH: 44, opts: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" } },
    ];
    for (const cfg of configs) {
      let answers = [choice60A, choice60B];
      const ctx = await browser.newContext(cfg.opts);
      await ctx.route("**/api/today*", async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        const folderBot = (data.bots ?? []).find((b) => b.kind !== "vault");
        data.needs_you = {
          ...data.needs_you,
          asks: [{
            bot_id: folderBot.id,
            bot: folderBot.name,
            thread_id: "long-e2e-t",
            message_id: "long-e2e-m",
            question: "How should we handle the website launch timeline?",
            answers,
            at: new Date().toISOString(),
          }],
        };
        await route.fulfill({ response: resp, json: data });
      });
      const p = await ctx.newPage();
      watch(p, `long-choices-${cfg.id}`);
      try {
        await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
        for (const [caseName, nextAnswers] of [["2x60", [choice60A, choice60B]], ["1x200", [choice200]]]) {
          answers = nextAnswers;
          await p.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
          await p.waitForFunction(
            (expected) => document.querySelector('button[data-ask-choice="1"]')?.textContent?.trim() === expected,
            nextAnswers[0],
            { timeout: 5000 },
          );
          const check = await p.evaluate((minHeight) => {
            const btns = [...document.querySelectorAll('button[data-ask-choice="1"]')].filter((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const issues = [];
            const rects = [];
            for (const b of btns) {
              const cs = getComputedStyle(b);
              const r = b.getBoundingClientRect();
              const card = b.closest(".card, .ask-card");
              const cr = card ? card.getBoundingClientRect() : null;
              rects.push(r);
              if (cs.textOverflow === "ellipsis") issues.push("ellipsis");
              if (cs.whiteSpace === "nowrap") issues.push("nowrap");
              if (b.scrollWidth > b.clientWidth + 1) issues.push(`scrollWidth ${b.scrollWidth} > clientWidth ${b.clientWidth}`);
              if (b.scrollHeight > b.clientHeight + 1) issues.push(`scrollHeight ${b.scrollHeight} > clientHeight ${b.clientHeight}`);
              if (r.height < minHeight - 0.5) issues.push(`height ${r.height.toFixed(1)} < ${minHeight}`);
              if (cr && (r.left < cr.left - 0.5 || r.right > cr.right + 0.5)) {
                issues.push(`outside card [${r.left.toFixed(1)}..${r.right.toFixed(1)}] vs [${cr.left.toFixed(1)}..${cr.right.toFixed(1)}]`);
              }
            }
            for (let i = 0; i < rects.length; i++) {
              for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i];
                const b = rects[j];
                if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
                  issues.push(`overlap ${i}/${j}`);
                }
              }
            }
            if (document.documentElement.scrollWidth > window.innerWidth + 1) {
              issues.push(`doc overflow ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
            }
            return { count: btns.length, issues };
          }, cfg.minH);
          ok(check.count === nextAnswers.length && check.issues.length === 0, `${cfg.id} (${caseName}) long choices failed: ${JSON.stringify(check)}`);
        }
      } finally {
        await ctx.close();
      }
    }
  });

  await stage("home: quiet Home in a vault where nothing waits (C8.7)", async () => {
    await withIsolatedServer("", async ({ pairUrl }) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
      const p = await ctx.newPage();
      watch(p, "home-quiet");
      try {
        await p.goto(pairUrl);
        await p.waitForSelector(".today.home-v2 h1.home-title");
        await p.waitForFunction(() => document.querySelector(".today.home-v2 h1.home-title")?.textContent?.trim() === "All quiet");
        await settled(p);
        const quiet = await p.evaluate(async () => {
          const state = await fetch("/api/state").then((r) => r.json());
          const activeTotal = (state.bots ?? []).filter((b) => !b.archived).length;
          const cols = [...document.querySelectorAll(".home-v2 .home-col")];
          const tops = cols.map((c) => c.getBoundingClientRect().top);
          return {
            activeTotal,
            headline: document.querySelector("h1.home-title")?.textContent?.trim(),
            sub: document.querySelector(".home-head .sub")?.textContent?.trim() ?? "",
            hasNeeds: Boolean(document.querySelector(".home-needs")),
            teamInLeft: Boolean(document.querySelector('.home-col[data-col="left"] .home-team')),
            teamCount: document.querySelectorAll(".home-team .team-row").length,
            hasToggle: Boolean(document.querySelector(".home-team .team-toggle")),
            topDiff: tops.length === 2 ? Math.abs(tops[0] - tops[1]) : 0,
          };
        });
        ok(quiet.headline === "All quiet", `quiet headline is All quiet (${quiet.headline})`);
        ok(quiet.sub.length > 0, `quiet sub line shows (${quiet.sub})`);
        ok(!quiet.hasNeeds, "quiet Home draws no Needs you card");
        ok(quiet.teamInLeft, "Your team moves to the left column when left column would be empty");
        ok(quiet.teamCount === Math.min(quiet.activeTotal, 10), `quiet team shows up to 10 rows (${quiet.teamCount} of ${quiet.activeTotal})`);
        ok(quiet.activeTotal <= 10 ? !quiet.hasToggle : quiet.hasToggle, `quiet team toggle matches count (${JSON.stringify(quiet)})`);
        ok(quiet.topDiff <= 1, `quiet Home columns align at top (${quiet.topDiff})`);
        await p.screenshot({ path: join(SHOTS, "desktop-home-quiet-day.png") });
      } finally {
        await ctx.close();
      }
    });
  });

  await stage("shell: History, Restore, toast Undo and change-mark Undo stay above rail, peek, panes and dock at 1440 and 1000", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-history-z");
    const cornersHit = async (sel) => {
      await settled(p);
      return p.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return { found: false, allOk: false };
        const r = el.getBoundingClientRect();
        const pad = Math.min(18, Math.max(4, Math.floor(Math.min(r.width, r.height) / 4)));
        const pts = [
          [r.left + pad, r.top + pad],
          [r.right - pad, r.top + pad],
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + pad, r.bottom - pad],
          [r.right - pad, r.bottom - pad],
        ];
        const bad = [];
        for (const [x, y] of pts) {
          const top = document.elementFromPoint(x, y);
          if (!top || (top !== el && !el.contains(top))) {
            bad.push({ x: Math.round(x), y: Math.round(y), top: top ? `${top.tagName}.${top.className}` : null });
          }
        }
        return { found: true, allOk: bad.length === 0, z: getComputedStyle(el).zIndex, bad };
      }, sel);
    };
    const toastClearOfDock = () => p.evaluate(() => {
      const t = document.querySelector(".toast:not(.out)");
      const dock = document.querySelector(".companion-dock");
      if (!t) return { ok: false, reason: "no toast" };
      const tr = t.getBoundingClientRect();
      const dr = dock && getComputedStyle(dock).visibility !== "hidden" ? dock.getBoundingClientRect() : null;
      return { ok: !dr || tr.bottom <= dr.top, toastBottom: Math.round(tr.bottom), dockTop: dr ? Math.round(dr.top) : null };
    });
    const cases = [
      {
        vp: { width: 1440, height: 900 },
        rel: "Areas/Health/Routines.md",
        marker: "Added stretch routine at 07:30.",
        checkPeekMenu: false,
      },
      {
        vp: { width: 1000, height: 800 },
        rel: "Projects/Website Relaunch/Content inventory.md",
        marker: "Added accessibility audit row.",
        checkPeekMenu: true,
      },
    ];
    try {
      for (const tc of cases) {
        await p.setViewportSize(tc.vp);
        await p.goto(`${baseUrl}/#/p/${encodeURI(tc.rel)}`);
        await p.waitForSelector(".page-body .md-block");
        await p.evaluate(() => {
          localStorage.removeItem("peers.treeMode");
          localStorage.removeItem("peers.companionPinned");
          localStorage.setItem("peers.sideView", "agents");
        });
        await p.reload();
        await p.waitForSelector(".page-body .md-block");

        // Vault menu from rail mark must sit above .app-rail.
        await p.locator(".app-rail .ar-mark").click();
        await p.waitForSelector('.menu[role="menu"]');
        const vaultHit = await cornersHit('.menu[role="menu"]');
        ok(vaultHit.allOk, `${tc.vp.width}px vault menu above rail (${JSON.stringify(vaultHit)})`);
        await p.keyboard.press("Escape");
        await p.waitForSelector('.menu[role="menu"]', { state: "detached" });

        // Row menu inside a peeking panel must sit above the peeking panel.
        if (tc.checkPeekMenu) {
          await p.locator(".app-rail .ar-toggle").click();
          await p.waitForSelector("#app.panel-peek .tree-pane");
          await p.locator(".tree-pane .side-switch button", { hasText: "Files" }).click();
          await p.waitForSelector(".tree-pane .tree-row");
          await p.locator(".tree-pane .tree-row").first().click({ button: "right" });
          await p.waitForSelector('.menu[role="menu"]');
          const peekMenuHit = await cornersHit('.menu[role="menu"]');
          ok(peekMenuHit.allOk, `${tc.vp.width}px peek row menu above peek (${JSON.stringify(peekMenuHit)})`);
          await p.keyboard.press("Escape");
          await p.waitForSelector('.menu[role="menu"]', { state: "detached" });
          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.panel-peek)");
        }

        // Leave page, edit on disk so change marks + history appear, then reopen.
        await p.goto(`${baseUrl}/#/today`);
        await p.waitForSelector("h1.home-title");
        const abs = join(vault, tc.rel);
        const orig = readFileSync(abs, "utf8");
        writeFileSync(abs, `${orig.trimEnd()}\n\n${tc.marker}\n`);
        await p.waitForTimeout(350);
        await p.goto(`${baseUrl}/#/p/${encodeURI(tc.rel)}`);
        await p.waitForSelector(".changed-note", { timeout: 10000 });
        await p.waitForFunction((m) => (document.querySelector(".page-body")?.textContent ?? "").includes(m), tc.marker);

        // Change-mark Undo change: modal + scrim above rail, restores original, toast Undo restores edit.
        await p.locator(".changed-note button", { hasText: "Undo change" }).click();
        await p.waitForSelector(".modal");
        const scrimCoversRail = await p.evaluate(() => {
          const r = document.querySelector(".app-rail").getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.classList.contains("scrim") ?? false;
        });
        const modalHit = await cornersHit(".modal");
        ok(scrimCoversRail && modalHit.allOk, `${tc.vp.width}px undo modal & scrim above rail (${JSON.stringify(modalHit)})`);
        await p.locator(".modal .actions button", { hasText: "Undo change" }).click();
        await p.waitForFunction((m) => !(document.querySelector(".page-body")?.textContent ?? "").includes(m), tc.marker, { timeout: 10000 });
        await p.waitForSelector(".toast:not(.out) button >> text=Undo", { timeout: 10000 });
        const cmToastHit = await cornersHit(".toast:not(.out)");
        const cmClear = await toastClearOfDock();
        ok(cmToastHit.allOk && cmClear.ok, `${tc.vp.width}px change-mark toast unobstructed (${JSON.stringify({ cmToastHit, cmClear })})`);
        await p.locator(".toast:not(.out) button", { hasText: "Undo" }).last().click();
        await p.waitForFunction((m) => (document.querySelector(".page-body")?.textContent ?? "").includes(m), tc.marker, { timeout: 10000 });

        // Exercise History with and without a chat column. On a tablet the drawer blocks the page.
        for (const withComp of [false, true]) {
          const isOpen = await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"));
          if (withComp && !isOpen) {
            await p.locator(".companion-dock").click();
            await p.waitForSelector("#app.companion-open");
          } else if (!withComp && isOpen) {
            await p.locator(".bot-head .companion-close-btn").click();
            await p.waitForSelector("#app:not(.companion-open)");
          }
          if (withComp && tc.vp.width < 1181) {
            ok(await p.locator("main.page-pane").evaluate((pane) => pane.inert), "open tablet drawer makes History inert");
            await p.setViewportSize({ ...tc.vp, width: 1181 });
            await p.waitForSelector("#app.companion-open:not(.companion-drawer)");
          }
          if (tc.vp.width >= 1440) {
            ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-pinned")), "1440px panel stays pinned");
          }
          await p.locator(".page-head .page-actions [aria-label='More']").click();
          await p.waitForSelector('.menu[role="menu"]');
          const moreHit = await cornersHit('.menu[role="menu"]');
          ok(moreHit.allOk, `${tc.vp.width}px comp=${withComp} More menu unobstructed (${JSON.stringify(moreHit)})`);
          await p.locator('.menu[role="menu"] button', { hasText: "History" }).click();
          await p.waitForSelector(".page-ver-menu .ver-row");
          const histHit = await cornersHit(".page-ver-menu");
          ok(histHit.allOk, `${tc.vp.width}px comp=${withComp} History menu unobstructed (${JSON.stringify(histHit)})`);
          // Restore oldest version (original without marker), then click toast Undo to put marker back.
          await p.locator(".page-ver-menu .ver-row").last().locator("button", { hasText: "Restore" }).click();
          await p.waitForFunction((m) => !(document.querySelector(".page-body")?.textContent ?? "").includes(m), tc.marker, { timeout: 10000 });
          await p.waitForSelector(".toast:not(.out) button >> text=Undo", { timeout: 10000 });
          const hToastHit = await cornersHit(".toast:not(.out)");
          const hClear = await toastClearOfDock();
          ok(hToastHit.allOk && hClear.ok, `${tc.vp.width}px comp=${withComp} History restore toast unobstructed (${JSON.stringify({ hToastHit, hClear })})`);
          await p.locator(".toast:not(.out) button", { hasText: "Undo" }).last().click();
          await p.waitForFunction((m) => (document.querySelector(".page-body")?.textContent ?? "").includes(m), tc.marker, { timeout: 10000 });
        }
      }
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
        localStorage.removeItem("peers.sideView");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("shell: the palette owns sidebar keys and Escape closes it before peek", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-palette-keys");
    try {
      for (const vp of [{ width: 1440, height: 900 }, { width: 1000, height: 800 }]) {
        await p.setViewportSize(vp);
        await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
        await p.waitForSelector(".page-body .md-block");
        await p.evaluate(() => {
          localStorage.removeItem("peers.treeMode");
          localStorage.removeItem("peers.companionPinned");
          localStorage.setItem("peers.sideView", "agents");
        });
        await p.reload();
        await p.waitForSelector(".page-body .md-block");
        await p.waitForSelector("#app.has-dock:not(.companion-open)");

        // At 1440, the pinned sidebar stays pinned while the palette is open.
        if (vp.width >= 1440) {
          await p.waitForSelector("#app.panel-pinned");
          await p.keyboard.press("Meta+k");
          await p.waitForSelector(".palette .cb-input");
          await p.keyboard.press("Meta+b");
          ok(await p.locator("#app.panel-pinned").count() === 1, "1440px ⌘B leaves the sidebar pinned under the palette");
          await p.keyboard.press("Escape");
          await p.waitForSelector(".palette", { state: "detached" });
          await p.keyboard.press("Meta+b");
          await p.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");
        }

        // 1. Peek open -> ⌘K opens palette over peek (scrim covers peek) -> 1st Escape closes palette, 2nd closes peek.
        await p.keyboard.press("Meta+b");
        await p.waitForSelector("#app.panel-peek");
        await p.keyboard.press("Meta+k");
        await p.waitForSelector(".palette .cb-input");
        await settled(p);
        ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-peek")), `${vp.width}px peek stays open under palette (⌘K)`);
        const scrimOverPeek = await p.evaluate(() => {
          const t = document.querySelector(".tree-pane").getBoundingClientRect();
          const top = document.elementFromPoint(t.left + 20, t.top + 20);
          return { ok: top?.classList.contains("scrim") ?? false, x: Math.round(t.left + 20), y: Math.round(t.top + 20), top: top ? `${top.tagName}.${top.className}` : null };
        });
        ok(scrimOverPeek.ok, `${vp.width}px scrim covers peeking panel under palette (${JSON.stringify(scrimOverPeek)})`);
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette", { state: "detached" });
        ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-peek")), `${vp.width}px first Escape closes palette before peek`);
        await p.keyboard.press("Escape");
        await p.waitForSelector("#app:not(.panel-peek)");
        await p.waitForFunction(() => document.activeElement?.matches(".app-rail .ar-toggle") ?? false);

        // 2. Peek open -> clicking rail Search button opens palette over peek -> 1st Escape closes palette, 2nd closes peek.
        await p.locator(".app-rail .ar-toggle").click();
        await p.waitForSelector("#app.panel-peek");
        await p.locator('.app-rail .ar-btn[data-nav="search"]').click();
        await p.waitForSelector(".palette .cb-input");
        ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-peek")), `${vp.width}px peek stays open when rail Search opens palette`);
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette", { state: "detached" });
        ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-peek")), `${vp.width}px first Escape closes rail-opened palette before peek`);
        await p.keyboard.press("Escape");
        await p.waitForSelector("#app:not(.panel-peek)");

        // 3. While the palette is open, both sidebar shortcuts leave it closed.
        await p.keyboard.press("Meta+k");
        await p.waitForSelector(".palette .cb-input");
        await p.keyboard.press("Meta+b");
        ok(await p.locator("#app.panel-peek").count() === 0, `${vp.width}px ⌘B leaves the sidebar closed`);
        await p.keyboard.press("Meta+\\");
        ok(await p.locator("#app.panel-peek").count() === 0, `${vp.width}px ⌘\\ leaves the sidebar closed`);
        ok(await p.evaluate(() => document.activeElement?.matches(".palette .cb-input") ?? false), `${vp.width}px palette keeps focus after sidebar shortcuts`);
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette", { state: "detached" });

        // 4. While palette is open, ⌘J (and ⌘⇧\) closes palette, opens companion and puts caret in composer.
        await p.keyboard.press("Meta+k");
        await p.waitForSelector(".palette .cb-input");
        await p.keyboard.press("Meta+j");
        await p.waitForSelector(".palette", { state: "detached" });
        await p.waitForSelector("#app.companion-open");
        await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false);
        await p.keyboard.press("Meta+j");
        await p.waitForSelector("#app:not(.companion-open).has-dock");

        // 5. After palette closes, ⌘⇧\, ⌘B and Escape continue working.
        await p.keyboard.press("Meta+k");
        await p.waitForSelector(".palette .cb-input");
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette", { state: "detached" });
        await p.keyboard.press("Meta+Shift+\\");
        await p.waitForSelector("#app.companion-open");
        await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false);
        await p.keyboard.press("Meta+Shift+\\");
        await p.waitForSelector("#app:not(.companion-open).has-dock");
        await p.keyboard.press("Meta+b");
        await p.waitForSelector("#app.panel-peek");
        await p.keyboard.press("Escape");
        await p.waitForSelector("#app:not(.panel-peek)");
      }
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
        localStorage.removeItem("peers.sideView");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("shell: rail Search and ⌘K show ranked excerpts, jump to line, and Reveal in Files works from search result and breadcrumb", async () => {
    const p = await desktop.newPage();
    watch(p, "shell-search-reveal");
    let prevTheme = null;
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".app-rail");
      prevTheme = await p.evaluate(() => localStorage.getItem("peers.theme"));
      await p.evaluate(() => {
        localStorage.setItem("peers.theme", "day");
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
        localStorage.setItem("peers.sideView", "agents");
      });
      await p.reload();
      await p.waitForSelector(".app-rail");

      for (const tc of [
        { vp: { width: 1440, height: 900 }, trigger: "rail", shot: true },
        { vp: { width: 1000, height: 800 }, trigger: "key", shot: false },
      ]) {
        await p.setViewportSize(tc.vp);
        await p.evaluate(() => {
          localStorage.removeItem("peers.treeMode");
          localStorage.removeItem("peers.companionPinned");
          localStorage.setItem("peers.sideView", "agents");
        });
        await p.goto(`${baseUrl}/#/today`);
        await p.reload();
        await p.waitForSelector(".app-rail");

        // Old panel search field is hidden in ordinary mode.
        const oldSearchHidden = await p.evaluate(() => {
          const btn = document.querySelector(".tree-pane .search-btn");
          return !btn || getComputedStyle(btn).display === "none";
        });
        ok(oldSearchHidden, `${tc.vp.width}px old panel .search-btn is hidden`);

        if (tc.trigger === "rail") {
          await p.locator('.app-rail .ar-btn[data-nav="search"]').click();
        } else {
          await p.keyboard.press("Meta+k");
        }
        await p.waitForSelector(".palette .cb-input");
        await p.fill(".palette .cb-input", "budget");
        await p.waitForSelector(".palette .group >> text=In pages", { timeout: 10000 });
        const hitRow = p.locator(".palette .item", { hasText: "and 2 more in this page" }).first();
        await hitRow.waitFor({ timeout: 10000 });
        const excerptHasMatch = await hitRow.locator("strong").count();
        ok(excerptHasMatch >= 1, `${tc.vp.width}px search result highlights matched word in excerpt`);
        if (tc.shot) {
          await settled(p);
          await p.screenshot({ path: join(SHOTS, "desktop-search-shell-day.png") });
        }

        // Open search result -> jumps to matching line, clear of the companion dock.
        await hitRow.click();
        await p.waitForFunction(() => location.hash.includes("Budget"));
        await p.waitForSelector(".page-body [data-line='15-15']");
        await p.waitForTimeout(250);
        const lineState = await p.evaluate(() => {
          const sc = document.querySelector(".page-scroll");
          const el = document.querySelector(".page-body [data-line='15-15']");
          const dock = document.querySelector(".companion-dock");
          if (!sc || !el) return { ok: false };
          const sr = sc.getBoundingClientRect();
          const er = el.getBoundingClientRect();
          const dr = dock && getComputedStyle(dock).visibility !== "hidden" ? dock.getBoundingClientRect() : null;
          const inView = er.bottom >= sr.top && er.top <= sr.bottom;
          const clearDock = !dr || er.bottom <= dr.top;
          return { ok: inView && clearDock && (el.textContent ?? "").includes("monthly budget"), inView, clearDock };
        });
        ok(lineState.ok, `${tc.vp.width}px search result opens page at line 15 clear of dock (${JSON.stringify(lineState)})`);

        // Reveal in Files from the opened search result (pinned at 1440, peek at 1000).
        const wantPinned = tc.vp.width >= 1440;
        await p.locator(".page-head .page-actions [aria-label='More']").click();
        await p.locator('.menu[role="menu"] button', { hasText: "Reveal in Files" }).click();
        await p.waitForSelector(wantPinned ? "#app.panel-pinned:not(.panel-peek)" : "#app.panel-peek:not(.panel-pinned)");
        await p.waitForSelector('.tree-pane[data-side-view="files"] .tree-scroll .tree-row.selected[data-path="Areas/Finances/Budget 2026.md"]');
        if (!wantPinned) {
          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.panel-peek)");
        }

        // Switch back to Agents, then click a breadcrumb -> opens Files view (pinned or peek).
        await p.evaluate(() => localStorage.setItem("peers.sideView", "agents"));
        await p.reload();
        await p.waitForSelector(".page-body .md-block");
        await p.locator(".crumbs a", { hasText: "Finances" }).click();
        await p.waitForSelector(wantPinned ? "#app.panel-pinned:not(.panel-peek)" : "#app.panel-peek:not(.panel-pinned)");
        await p.waitForSelector('.tree-pane[data-side-view="files"] .tree-scroll .tree-row[data-path="Areas/Finances"][aria-expanded="true"]');
        if (!wantPinned) {
          // The breadcrumb is behind the tablet drawer. Revealing a folder still opens Files above it.
          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.panel-peek)");
          await p.locator(".companion-dock").click();
          await p.waitForSelector("#app.companion-open");
          ok(await p.locator("main.page-pane").evaluate((pane) => pane.inert), "tablet drawer makes the breadcrumb inert");
          await p.evaluate(async () => (await import("/web/ui/menus.ts")).revealInFiles("Areas/Finances", true));
          await p.waitForSelector("#app.panel-peek:not(.panel-pinned)");
          await p.waitForSelector('.tree-pane[data-side-view="files"] .tree-scroll .tree-row[data-path="Areas/Finances"][aria-expanded="true"]');
          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.panel-peek)");
          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.companion-open)");
        } else {
          // At 1440 unpinned (floating), breadcrumb opens peek on Files view.
          await p.locator(".tree-pane .tree-pin-btn").click();
          await p.waitForSelector("#app:not(.panel-pinned):not(.panel-peek)");
          await p.evaluate(() => localStorage.setItem("peers.sideView", "agents"));
          await p.reload();
          await p.waitForSelector(".page-body .md-block");
          await p.locator(".crumbs a", { hasText: "Finances" }).click();
          await p.waitForSelector("#app.panel-peek:not(.panel-pinned)");
          await p.waitForSelector('.tree-pane[data-side-view="files"] .tree-scroll .tree-row[data-path="Areas/Finances"][aria-expanded="true"]');
          await p.keyboard.press("Escape");
          await p.waitForSelector("#app:not(.panel-peek)");
        }
      }
    } finally {
      await p.evaluate((theme) => {
        if (theme === null) localStorage.removeItem("peers.theme");
        else localStorage.setItem("peers.theme", theme);
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
        localStorage.removeItem("peers.sideView");
      }, prevTheme).catch(() => {});
      await p.close();
    }
  });

  await stage("shell leftover 1: closing vault chat on Home, Tasks and Settings focuses the current route's rail button", async () => {
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const p = await desktop.newPage();
    watch(p, "leftover-1-focus");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      for (const tc of [
        { hash: "#/today", waitSel: ".today h1.home-title", railSel: '.app-rail .ar-btn[data-nav="home"]', name: "Home" },
        { hash: "#/tasks", waitSel: ".tasks-view h1", railSel: '.app-rail .ar-btn[data-nav="tasks"]', name: "Tasks" },
        { hash: "#/settings", waitSel: ".settings h1", railSel: ".app-rail .ar-settings", name: "Settings" },
      ]) {
        await p.goto(`${baseUrl}/${tc.hash}`);
        await p.waitForSelector(tc.waitSel);
        // Open vault chat via ⌘J, then close via Close button -> focus lands on route's rail button.
        await p.keyboard.press(`${modKey}+j`);
        await p.waitForSelector("#app.companion-open .bot-pane .companion-close-btn");
        await p.locator(".bot-pane .companion-close-btn:visible").first().click();
        await p.waitForSelector("#app:not(.companion-open)");
        await p.waitForFunction((sel) => document.activeElement?.matches(sel) ?? false, tc.railSel, { timeout: 2000 });
        ok(
          await p.evaluate((sel) => document.activeElement?.matches(sel) ?? false, tc.railSel),
          `${tc.name} close button returns focus to ${tc.railSel}`,
        );
        // Open again via ⌘J, then close via ⌘J while composer is focused -> focus returns to route's rail button.
        await p.keyboard.press(`${modKey}+j`);
        await p.waitForSelector("#app.companion-open .bot-pane .composer textarea");
        await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false);
        await p.keyboard.press(`${modKey}+j`);
        await p.waitForSelector("#app:not(.companion-open)");
        await p.waitForFunction((sel) => document.activeElement?.matches(sel) ?? false, tc.railSel, { timeout: 2000 });
        ok(
          await p.evaluate((sel) => document.activeElement?.matches(sel) ?? false, tc.railSel),
          `${tc.name} ⌘J close returns focus to ${tc.railSel}`,
        );
      }
    } finally {
      await p.close();
    }
  });

  await stage("shell: ⌘B toggles the sidebar at keyboard widths and in the three open Duo positions", async () => {
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const p = await desktop.newPage();
    watch(p, "leftover-2-cmd-b");
    try {
      // Ordinary mode (1000x768): ⌘B opens and closes peek panel.
      await p.setViewportSize({ width: 1000, height: 768 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.keyboard.press(`${modKey}+b`);
      await p.waitForSelector("#app.panel-peek");
      await p.keyboard.press(`${modKey}+b`);
      await p.waitForSelector("#app:not(.panel-peek)");

      // Phone (390x844): ⌘B does nothing (does not show sidebar or toggle collapsed state).
      await p.setViewportSize({ width: 390, height: 844 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForTimeout(100);
      const beforePhone = await p.evaluate(() => ({
        cls: document.getElementById("app")?.className ?? "",
        screen: document.getElementById("app")?.dataset.screen ?? "",
        compact: localStorage.getItem("peers.compactTreeCollapsed"),
      }));
      await p.keyboard.press(`${modKey}+b`);
      await p.waitForTimeout(150);
      const afterPhone = await p.evaluate(() => ({
        cls: document.getElementById("app")?.className ?? "",
        screen: document.getElementById("app")?.dataset.screen ?? "",
        compact: localStorage.getItem("peers.compactTreeCollapsed"),
      }));
      ok(
        afterPhone.cls === beforePhone.cls
        && afterPhone.screen === beforePhone.screen
        && afterPhone.compact === beforePhone.compact,
        `phone ⌘B changed state: before=${JSON.stringify(beforePhone)} after=${JSON.stringify(afterPhone)}`,
      );

      for (const { mode, width, height } of openDuoSidebars) {
        await p.setViewportSize({ width, height });
        await p.goto(`${baseUrl}/?duo=${mode}#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
        await p.waitForSelector(`#app[data-duo-mode="${mode}"] .page-body .md-block`);
        await p.waitForSelector('#app:not(.panel-peek) .ar-toggle[aria-expanded="false"]');
        await p.keyboard.press(`${modKey}+b`);
        await p.waitForSelector('#app.panel-peek .ar-toggle[aria-expanded="true"]');
        await p.keyboard.press(`${modKey}+b`);
        await p.waitForSelector('#app:not(.panel-peek) .ar-toggle[aria-expanded="false"]');
      }

      for (const { mode, width, height } of [
        { mode: "closed-portrait", width: 382, height: 618 },
        { mode: "folded-l", width: 669, height: 867 },
      ]) {
        await p.setViewportSize({ width, height });
        await p.goto(`${baseUrl}/?duo=${mode}#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
        await p.waitForSelector(`#app[data-duo-mode="${mode}"] .page-body .md-block`);
        await p.keyboard.press(`${modKey}+b`);
        ok(await p.locator("#app.tree-open, #app.panel-peek").count() === 0, `${mode} keeps Team on its own navigation`);
      }
    } finally {
      await p.close();
    }
  });

  await stage("L4: notes margin outline, sources, canvas threshold, omission and History/Restore (C9.2)", async () => {
    const p = await desktop.newPage();
    watch(p, "l4-margin");
    const singlePath = join(vault, "Inbox/L4 Single Heading.md");
    const hierPath = join(vault, "Inbox/L4 Outline Hierarchy.md");
    const endOutlinePath = join(vault, "Inbox/L4 End Outline.md");
    const tallOutlinePath = join(vault, "Inbox/L4 Forty Headings.md");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "floating");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await p.reload();
      await p.waitForSelector(".page-body .md-block");
      if (await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
        await p.locator(".bot-pane .companion-close-btn:visible").first().click();
        await p.waitForSelector("#app:not(.companion-open)");
      }
      await p.waitForSelector("aside.page-margin .margin-sec-outline", { state: "visible", timeout: 8000 });
      await p.waitForSelector("aside.page-margin .margin-sec-sources .margin-source", { state: "visible", timeout: 8000 });

      const wideGeom = await p.evaluate(() => {
        const frame = document.querySelector(".page-frame").getBoundingClientRect();
        const margin = document.querySelector("aside.page-margin").getBoundingClientRect();
        const headings = [...document.querySelectorAll("aside.page-margin .margin-link")].map((b) => b.textContent.trim());
        const sources = [...document.querySelectorAll("aside.page-margin .margin-source")].map((b) => b.textContent.trim());
        const current = document.querySelector('aside.page-margin .margin-link[aria-current="location"]')?.textContent?.trim() ?? null;
        return {
          frameW: Math.round(frame.width),
          marginW: Math.round(margin.width),
          gap: Math.round(margin.left - frame.right),
          headings,
          sources,
          current,
        };
      });
      ok(Math.abs(wideGeom.frameW - 720) <= 2, `note card is 720px with margin (${wideGeom.frameW})`);
      ok(Math.abs(wideGeom.marginW - 200) <= 2, `margin is 200px (${wideGeom.marginW})`);
      ok(Math.abs(wideGeom.gap - 24) <= 2, `margin sits 24px right of card (${wideGeom.gap})`);
      ok(wideGeom.headings.length === 7 && wideGeom.headings[0] === "A focused path to March 14" && wideGeom.headings[6] === "Risks",
        `outline lists h2 headings (${JSON.stringify(wideGeom.headings)})`);
      ok(wideGeom.current === "A focused path to March 14", `top heading marked aria-current="location" (${wideGeom.current})`);
      ok(wideGeom.sources.some((s) => s.includes("Kickoff notes")) && wideGeom.sources.some((s) => s.includes("Legal pricing review")),
        `margin Sources lists cited sources (${JSON.stringify(wideGeom.sources)})`);

      // Click a heading in the outline -> scrolls to it, updates aria-current="location", and margin sticks.
      await p.locator("aside.page-margin .margin-link", { hasText: "Risks" }).click();
      await p.waitForFunction(() => {
        const cur = document.querySelector('aside.page-margin .margin-link[aria-current="location"]');
        return cur?.textContent?.trim() === "Risks";
      }, null, { timeout: 5000 });
      const stickyState = await p.evaluate(() => {
        const scroll = document.querySelector(".page-scroll");
        const margin = document.querySelector("aside.page-margin").getBoundingClientRect();
        const sr = scroll.getBoundingClientRect();
        return { scrollTop: scroll.scrollTop, marginInView: margin.top >= sr.top && margin.top <= sr.top + 80 };
      });
      ok(stickyState.marginInView, `margin stays sticky while scrolled (${JSON.stringify(stickyState)})`);

      // Canvas < 1000 px via open companion at 1440 px (canvas ~948 px): margin hides, card returns to full width (760 px).
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open");
      const narrowByComp = await p.evaluate(() => {
        const canvasW = document.querySelector(".page-pane").getBoundingClientRect().width;
        const marginStyle = getComputedStyle(document.querySelector("aside.page-margin")).display;
        const frameW = Math.round(document.querySelector(".page-frame").getBoundingClientRect().width);
        return { canvasW: Math.round(canvasW), marginStyle, frameW };
      });
      ok(narrowByComp.canvasW < 1000 && narrowByComp.marginStyle === "none" && Math.abs(narrowByComp.frameW - 760) <= 2,
        `margin hides when companion shrinks canvas under 1000px (${JSON.stringify(narrowByComp)})`);
      await p.locator(".bot-pane .companion-close-btn:visible").first().click();
      await p.waitForSelector("#app:not(.companion-open)");

      // Canvas < 1000 px via window width 1000x800 (canvas ~912 px): margin hides, card is 760 px.
      await p.setViewportSize({ width: 1000, height: 800 });
      const narrowByWin = await p.evaluate(() => ({
        marginStyle: getComputedStyle(document.querySelector("aside.page-margin")).display,
        frameW: Math.round(document.querySelector(".page-frame").getBoundingClientRect().width),
      }));
      ok(narrowByWin.marginStyle === "none" && Math.abs(narrowByWin.frameW - 760) <= 2,
        `margin hides at 1000x800 (${JSON.stringify(narrowByWin)})`);

      // Back to 1440x900: History and Restore from More menu still work with margin visible (L4 fix 5: must fail if no Restore row).
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.waitForSelector("aside.page-margin", { state: "visible" });
      await p.locator(".page-head .page-actions [aria-label='More']").click();
      await p.locator('.menu[role="menu"] button', { hasText: "History" }).click();
      await p.waitForSelector(".page-ver-menu .ver-row");
      const restoreBtn = p.locator(".page-ver-menu .ver-row button", { hasText: "Restore" }).first();
      const restoreCount = await restoreBtn.count();
      ok(restoreCount > 0, `History lists at least one Restore button (${restoreCount})`);
      await restoreBtn.click();
      await p.waitForSelector(".toast:not(.out) button >> text=Undo", { timeout: 8000 });
      await p.locator(".toast:not(.out) button", { hasText: "Undo" }).last().click();
      await p.waitForSelector(".page-body .md-block", { timeout: 8000 });

      // Clicking a source in the margin opens that source page.
      await p.waitForSelector("aside.page-margin .margin-source", { state: "visible", timeout: 8000 });
      await p.locator("aside.page-margin .margin-source", { hasText: "Kickoff notes" }).click();
      await p.waitForFunction(() => decodeURI(location.hash).includes("Kickoff notes - Website Relaunch.md"), null, { timeout: 8000 });
      await p.waitForSelector(".readonly-chip >> text=A source.");

      // Note with h2 + h3 headings indents h3 entries in "On this page".
      writeFileSync(hierPath, "# Hierarchy test\n\n## Part one\n\nText.\n\n### Detail A\n\nMore text.\n\n## Part two\n\nEnd.\n");
      await p.goto(`${baseUrl}/#/p/${encodeURI("Inbox/L4 Outline Hierarchy.md")}`);
      await p.waitForSelector("aside.page-margin .margin-link.is-h3", { state: "visible", timeout: 8000 });
      const indent = await p.evaluate(() => {
        const h2 = document.querySelector("aside.page-margin .margin-link:not(.is-h3)");
        const h3 = document.querySelector("aside.page-margin .margin-link.is-h3");
        return {
          h2Pad: parseFloat(getComputedStyle(h2).paddingLeft),
          h3Pad: parseFloat(getComputedStyle(h3).paddingLeft),
          h3Text: h3.textContent.trim(),
        };
      });
      ok(indent.h3Text === "Detail A" && indent.h3Pad > indent.h2Pad, `h3 is indented in outline (${JSON.stringify(indent)})`);

      // 8 sections with short last two at 1440x700: scrolled to the end marks Section 8, and a wheel turn keeps it marked (L4 fix 2).
      const eightSections = [];
      for (let i = 1; i <= 6; i++) {
        eightSections.push(`## Section ${i}\n\n${"Paragraph filler to ensure each early section scrolls cleanly. ".repeat(16)}\n\n${"Additional body lines for height. ".repeat(12)}`);
      }
      eightSections.push("## Section 7\n\nShort seventh section.");
      eightSections.push("## Section 8\n\nShort eighth section.");
      writeFileSync(endOutlinePath, `# End Outline Test\n\n${eightSections.join("\n\n")}\n`);
      await p.setViewportSize({ width: 1440, height: 700 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Inbox/L4 End Outline.md")}`);
      await p.waitForSelector("aside.page-margin .margin-link >> text=Section 8", { state: "visible", timeout: 8000 });
      await settled(p);
      await p.waitForSelector('aside.page-margin .margin-link[aria-current="location"]', { state: "visible", timeout: 5000 });
      const endScrollMark = await p.evaluate(async () => {
        const scroll = document.querySelector(".page-scroll");
        scroll.scrollTop = scroll.scrollHeight;
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => requestAnimationFrame(r));
          const cur = document.querySelector('aside.page-margin .margin-link[aria-current="location"]')?.textContent?.trim();
          if (cur && cur !== "Section 1") return cur;
        }
        return document.querySelector('aside.page-margin .margin-link[aria-current="location"]')?.textContent?.trim() ?? null;
      });
      ok(endScrollMark === "Section 8", `scrolling to the end marks Section 8 (${endScrollMark})`);
      await p.locator("aside.page-margin .margin-link", { hasText: "Section 8" }).click();
      const afterWheelMark = await p.evaluate(async () => {
        const scroll = document.querySelector(".page-scroll");
        scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return document.querySelector('aside.page-margin .margin-link[aria-current="location"]')?.textContent?.trim() ?? null;
      });
      ok(afterWheelMark === "Section 8", `wheel turn at page end keeps Section 8 marked (${afterWheelMark})`);
      await p.setViewportSize({ width: 1440, height: 900 });

      // Tall margin with 40 headings in a 600 px window keeps the marked item in view without moving the page (L4 fix 4).
      const forty = Array.from(
        { length: 40 },
        (_, i) => `## Heading ${i + 1}\n\n${`Content paragraph for heading ${i + 1}. `.repeat(4)}`,
      ).join("\n\n");
      writeFileSync(tallOutlinePath, `# Forty Headings\n\n${forty}\n`);
      await p.setViewportSize({ width: 1440, height: 600 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Inbox/L4 Forty Headings.md")}`);
      await p.waitForSelector("aside.page-margin .margin-link >> text=Heading 40", { state: "visible", timeout: 8000 });
      // Wait for the server watcher (300 ms debounce) to record the newly written file and for
      // any resulting file.changed refresh (120 ms client debounce + redraw) to settle the margin.
      {
        const deadline = Date.now() + 8000;
        let tracked = false;
        while (Date.now() < deadline) {
          tracked = await p.evaluate(async (rel) => {
            const r = await fetch(`/api/file/versions?path=${encodeURIComponent(rel)}`);
            if (!r.ok) return false;
            const j = await r.json();
            return !j.deleted && Array.isArray(j.versions) && j.versions.length >= 1;
          }, "Inbox/L4 Forty Headings.md");
          if (tracked) break;
          await p.waitForTimeout(50);
        }
        ok(tracked, "watcher recorded newly written L4 Forty Headings.md");
      }
      await p.evaluate(() => new Promise((resolve) => {
        const scroll = document.querySelector(".page-scroll");
        if (!scroll) { resolve(); return; }
        let timer = setTimeout(done, 700);
        const mo = new MutationObserver(() => {
          clearTimeout(timer);
          timer = setTimeout(done, 700);
        });
        mo.observe(scroll, { childList: true });
        function done() {
          mo.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }
      }));
      await settled(p);
      await p.waitForSelector('aside.page-margin .margin-link[aria-current="location"]', { state: "visible", timeout: 5000 });
      const tallCheck = await p.evaluate(async () => {
        const waitMarginMark = async () => {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          for (let i = 0; i < 4; i++) {
            const cur = document.querySelector('aside.page-margin .margin-link[aria-current="location"]');
            if (cur) return;
            await new Promise((r) => requestAnimationFrame(r));
          }
        };
        const scroll = document.querySelector(".page-scroll");
        const targetDown = document.querySelectorAll(".page-body h2")[34]; // Heading 35
        const sr0 = scroll.getBoundingClientRect();
        const setScrollTop = Math.round(scroll.scrollTop + (targetDown.getBoundingClientRect().top - sr0.top));
        scroll.scrollTop = setScrollTop;
        await waitMarginMark();
        const downScrollTop = Math.round(scroll.scrollTop);
        const asideDown = document.querySelector("aside.page-margin");
        const downScrollable = Boolean(asideDown?.isConnected && asideDown.scrollHeight > asideDown.clientHeight);
        const downCur = asideDown?.querySelector('.margin-link[aria-current="location"]');
        const arDown = asideDown?.getBoundingClientRect();
        const crDown = downCur?.getBoundingClientRect();
        const downInView = Boolean(arDown && crDown && crDown.top >= arDown.top - 1 && crDown.bottom <= arDown.bottom + 1);
        const downAsideScroll = asideDown?.scrollTop ?? 0;

        const targetUp = document.querySelectorAll(".page-body h2")[1]; // Heading 2
        const sr1 = scroll.getBoundingClientRect();
        const setScrollTopUp = Math.round(scroll.scrollTop + (targetUp.getBoundingClientRect().top - sr1.top));
        scroll.scrollTop = setScrollTopUp;
        await waitMarginMark();
        const upScrollTop = Math.round(scroll.scrollTop);
        const asideUp = document.querySelector("aside.page-margin");
        const upScrollable = Boolean(asideUp?.isConnected && asideUp.scrollHeight > asideUp.clientHeight);
        const upCur = asideUp?.querySelector('.margin-link[aria-current="location"]');
        const arUp = asideUp?.getBoundingClientRect();
        const crUp = upCur?.getBoundingClientRect();
        const upInView = Boolean(arUp && crUp && crUp.top >= arUp.top - 1 && crUp.bottom <= arUp.bottom + 1);
        return {
          asideScrollable: downScrollable && upScrollable,
          downText: downCur?.textContent?.trim(),
          downInView,
          downAsideScroll,
          downPageMoved: Math.abs(downScrollTop - setScrollTop) > 1,
          upText: upCur?.textContent?.trim(),
          upInView,
          upPageMoved: Math.abs(upScrollTop - setScrollTopUp) > 1,
        };
      });
      ok(
        tallCheck.asideScrollable
        && tallCheck.downText === "Heading 35"
        && tallCheck.downInView
        && tallCheck.downAsideScroll > 0
        && !tallCheck.downPageMoved
        && tallCheck.upText === "Heading 2"
        && tallCheck.upInView
        && !tallCheck.upPageMoved,
        `tall margin keeps marked item in view without moving page (${JSON.stringify(tallCheck)})`,
      );

      // Turning the wheel in .page-margin past its top or its bottom must not scroll the page (L4 fix 11).
      const midPageTop = await p.evaluate(() => {
        const scroll = document.querySelector(".page-scroll");
        scroll.scrollTop = Math.round((scroll.scrollHeight - scroll.clientHeight) / 2);
        return Math.round(scroll.scrollTop);
      });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const asideBox = await p.locator("aside.page-margin").boundingBox();
      await p.mouse.move(asideBox.x + asideBox.width / 2, asideBox.y + Math.min(100, asideBox.height / 2));
      // Pin margin at top, then wheel up past top: page scrollTop must not budge.
      await p.evaluate(() => { document.querySelector("aside.page-margin").scrollTop = 0; });
      for (let i = 0; i < 6; i++) {
        await p.mouse.wheel(0, -400);
        await p.waitForTimeout(30);
      }
      await p.waitForTimeout(150);
      const afterWheelUp = await p.evaluate(() => ({
        pageTop: Math.round(document.querySelector(".page-scroll").scrollTop),
        asideTop: Math.round(document.querySelector("aside.page-margin").scrollTop),
      }));
      ok(
        afterWheelUp.asideTop === 0 && Math.abs(afterWheelUp.pageTop - midPageTop) <= 1,
        `margin wheel past top did not scroll page (mid=${midPageTop}, after=${JSON.stringify(afterWheelUp)})`,
      );
      // Pin margin at bottom, then wheel down past bottom: page scrollTop must not budge.
      await p.evaluate(() => {
        const aside = document.querySelector("aside.page-margin");
        aside.scrollTop = aside.scrollHeight;
      });
      for (let i = 0; i < 6; i++) {
        await p.mouse.wheel(0, 400);
        await p.waitForTimeout(30);
      }
      await p.waitForTimeout(150);
      const afterWheelDown = await p.evaluate(() => {
        const aside = document.querySelector("aside.page-margin");
        return {
          pageTop: Math.round(document.querySelector(".page-scroll").scrollTop),
          asideAtEnd: aside.scrollTop + aside.clientHeight >= aside.scrollHeight - 2,
          asideTop: Math.round(aside.scrollTop),
        };
      });
      ok(
        afterWheelDown.asideAtEnd && afterWheelDown.asideTop > 0 && Math.abs(afterWheelDown.pageTop - midPageTop) <= 1,
        `margin wheel past bottom did not scroll page (mid=${midPageTop}, after=${JSON.stringify(afterWheelDown)})`,
      );
      await p.setViewportSize({ width: 1440, height: 900 });

      // Note with one heading and no sources omits the margin and keeps full 760 px width at 1440x900.
      writeFileSync(singlePath, "# Brief note\n\n## Only section\n\nJust one section and no sources.\n");
      await p.goto(`${baseUrl}/#/p/${encodeURI("Inbox/L4 Single Heading.md")}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForTimeout(150);
      const omitted = await p.evaluate(() => ({
        marginCount: document.querySelectorAll("aside.page-margin").length,
        hasMarginClass: document.querySelector(".page-scroll").classList.contains("has-margin"),
        frameW: Math.round(document.querySelector(".page-frame").getBoundingClientRect().width),
      }));
      ok(omitted.marginCount === 0 && !omitted.hasMarginClass && Math.abs(omitted.frameW - 760) <= 2,
        `margin omitted on single-heading sourceless note (${JSON.stringify(omitted)})`);
    } finally {
      rmSync(singlePath, { force: true });
      rmSync(hierPath, { force: true });
      rmSync(endOutlinePath, { force: true });
      rmSync(tallOutlinePath, { force: true });
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("L4: space reserves bottom room for the companion dock when shown (C9.3)", async () => {
    const p = await desktop.newPage();
    watch(p, "l4-space-dock");
    try {
      await p.setViewportSize({ width: 1280, height: 700 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Finances/Space/index.html")}`);
      await p.waitForSelector(".app-view .app-frame", { timeout: 10000 });
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "floating");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await p.reload();
      await p.waitForSelector("#app.has-dock .app-view .app-frame", { timeout: 10000 });
      const spaceFrame = p.frameLocator(".app-frame");
      await spaceFrame.locator("[data-card]").first().waitFor({ timeout: 10000 });
      await p.waitForTimeout(250);

      const frameHandle = await p.locator(".app-view .app-frame").elementHandle();
      const frame = await frameHandle.contentFrame();
      await frame.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
      });
      await p.waitForTimeout(150);
      const inside = await frame.evaluate(() => {
        const cards = [...document.querySelectorAll("[data-card]")];
        const maxBottom = Math.max(...cards.map((c) => c.getBoundingClientRect().bottom));
        return {
          inset: document.documentElement.style.getPropertyValue("--pk-dock-inset").trim(),
          maxBottom,
          scrollY: window.scrollY,
        };
      });
      const outside = await p.evaluate(() => ({
        frameTop: document.querySelector(".app-view .app-frame").getBoundingClientRect().top,
        dockTop: document.querySelector(".page-pane > .companion-dock").getBoundingClientRect().top,
      }));
      const lastCardViewportBottom = outside.frameTop + inside.maxBottom;
      ok(parseInt(inside.inset, 10) > 0, `space frame receives positive --pk-dock-inset (${inside.inset})`);
      ok(lastCardViewportBottom <= outside.dockTop,
        `last card bottom (${Math.round(lastCardViewportBottom)}) clears dock top (${Math.round(outside.dockTop)})`);

      // Opening companion removes the dock and clears --pk-dock-inset.
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open");
      await p.waitForTimeout(150);
      const cleared = await frame.evaluate(() => document.documentElement.style.getPropertyValue("--pk-dock-inset").trim());
      ok(cleared === "", `opening companion clears --pk-dock-inset (${cleared})`);
    } finally {
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("L4: switching directly from one space to another keeps the second space's listener live (L4 fix 5)", async () => {
    const p = await desktop.newPage();
    watch(p, "l4-spacehead-switch");
    const finStandardsPath = join(vault, "Areas/Finances/Standards and bills.md");
    const origStandards = readFileSync(finStandardsPath, "utf8");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
      await p.waitForSelector(".space-controls:not(.hidden) .space-ver-btn", { timeout: 10000 });
      // Navigate in the same turn (SPA hash change, no reload) to a second space so the first
      // spacehead's snapshotted listener runs after mountSpaceHead() installs the second one.
      await p.evaluate(() => {
        location.hash = `#/p/${encodeURI("Areas/Finances/Space/index.html")}`;
      });
      await p.waitForFunction(() => document.querySelector(".page-agent")?.textContent?.trim() === "Finances", null, { timeout: 10000 });
      await p.waitForSelector(".space-controls:not(.hidden) .space-state", { state: "attached", timeout: 10000 });
      const beforeStale = await p.evaluate(() => {
        const el = document.querySelector(".space-state.stale");
        const m = /(\d+)\s+cards?\s+to\s+update/i.exec(el?.textContent ?? "");
        return m ? Number(m[1]) : 0;
      });
      appendFileSync(finStandardsPath, "\n- L4 spacehead switch listener check\n");
      await p.waitForFunction((prev) => {
        const el = document.querySelector(".space-state.stale");
        const m = /(\d+)\s+cards?\s+to\s+update/i.exec(el?.textContent ?? "");
        return m ? Number(m[1]) > prev : false;
      }, beforeStale, { timeout: 10000 });
    } finally {
      writeFileSync(finStandardsPath, origStandards);
      await p.close();
    }
  });

  await stage("L4: header never rebuilds on resize or unrelated agent updates and preserves focus (L4 fix 10)", async () => {
    const p = await desktop.newPage();
    watch(p, "l4-focus-stability");
    const webSpacePath = join(vault, "Projects/Website Relaunch/Space/index.html");
    const origWebSpace = readFileSync(webSpacePath, "utf8");
    const setDrafts = async (count) => {
      await p.evaluate(async (n) => {
        const res = await fetch(`/api/annotations?path=${encodeURIComponent("Projects/Website Relaunch/Launch plan.md")}`);
        const existing = await res.json();
        await Promise.all((existing.notes ?? []).map((a) =>
          fetch(`/api/annotations/${a.annotation_id}`, { method: "DELETE", headers: { "X-Peers": "1" } })));
        const stamp = Date.now();
        await Promise.all(Array.from({ length: n }, (_, i) =>
          fetch("/api/annotations", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({
              path: "Projects/Website Relaunch/Launch plan.md",
              client_key: `l4-fix10-${stamp}-${i + 1}`,
              tool: "select",
              anchor: { lines: [1, 1], quote: { exact: "Launch" } },
              instruction: `Focus test note ${i + 1}`,
            }),
          })));
      }, count);
    };
    let webId = null;
    let otherId = null;
    try {
      // Fresh Website Relaunch space at 1440 px floating.
      writeFileSync(webSpacePath, `${origWebSpace}\n<!-- l4-fix10-fresh -->\n`);
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "floating");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await p.reload();
      await p.waitForSelector(".space-ver-btn", { timeout: 10000 });
      await p.waitForSelector(".space-state:not(.stale):not(.problems)", { timeout: 10000 });
      await p.waitForSelector("header.page-head .comment-btn", { timeout: 10000 });
      if (await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
        await p.locator(".bot-pane .companion-close-btn:visible").first().click();
        await p.waitForSelector("#app:not(.companion-open)");
      }
      const ids = await p.evaluate(async () => {
        const d = await (await fetch("/api/state")).json();
        return {
          web: d.bots.find((b) => b.path === "Projects/Website Relaunch")?.id ?? null,
          other: d.bots.find((b) => b.path === "Projects/Q1 Tax Filing")?.id ?? null,
        };
      });
      webId = ids.web;
      otherId = ids.other;
      ok(Boolean(webId && otherId), `resolved bot ids for fix 10 (${JSON.stringify(ids)})`);

      // 1) Resizing a space across widths never rebuilds the header row and preserves focus on every control.
      await p.evaluate(() => {
        window.__fix10Row = document.querySelector("header.page-head > .page-head-row");
        window.__fix10Seg = document.querySelector("header.page-head .level-seg");
      });
      for (const sel of [
        "a.page-agent",
        ".level-seg button[data-level='space']",
        ".space-ver-btn",
        ".comment-btn",
        '.page-actions > [aria-label="More"]',
      ]) {
        await p.setViewportSize({ width: 1440, height: 800 });
        await p.evaluate((s) => {
          const el = document.querySelector(`header.page-head ${s}`);
          window.__fix10El = el;
          el?.focus();
        }, sel);
        for (const w of [1181, 1000, 820, 1440]) {
          await p.setViewportSize({ width: w, height: 800 });
          await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const res = await p.evaluate(() => ({
            sameRow: document.querySelector("header.page-head > .page-head-row") === window.__fix10Row,
            sameEl: document.activeElement === window.__fix10El,
            activeCls: document.activeElement === document.body ? "BODY" : (document.activeElement?.className ?? ""),
            give: document.querySelector("header.page-head")?.dataset.give,
          }));
          ok(res.sameRow && res.sameEl, `space control ${sel} kept focus and DOM at ${w}px (${JSON.stringify(res)})`);
        }
      }

      // 1b) Moving the level switch into div.level-row and back via resize keeps the same element and focus.
      await p.locator(".app-rail .ar-toggle").click();
      await p.waitForSelector("#app.panel-peek");
      await p.locator(".tree-pane .tree-pin-btn").click();
      await p.waitForSelector("#app.panel-pinned");
      await settled(p);
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await p.evaluate(() => {
        const btn = document.querySelector("header.page-head .level-seg button[data-level='space']");
        window.__fix10SegBtn = btn;
        btn?.focus();
      });
      await p.setViewportSize({ width: 1181, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const movedDown = await p.evaluate(() => ({
        levelRow: document.querySelector("header.page-head")?.dataset.levelRow,
        sameSeg: document.querySelector("header.page-head .level-seg") === window.__fix10Seg,
        sameFocus: document.activeElement === window.__fix10SegBtn,
      }));
      ok(movedDown.levelRow === "1" && movedDown.sameSeg && movedDown.sameFocus, `switch kept identity and focus moving to level-row (${JSON.stringify(movedDown)})`);
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const movedUp = await p.evaluate(() => ({
        levelRow: document.querySelector("header.page-head")?.dataset.levelRow,
        sameSeg: document.querySelector("header.page-head .level-seg") === window.__fix10Seg,
        sameFocus: document.activeElement === window.__fix10SegBtn,
      }));
      ok(movedUp.levelRow === "0" && movedUp.sameSeg && movedUp.sameFocus, `switch kept identity and focus returning to row (${JSON.stringify(movedUp)})`);

      // 1c) Focusing a control that a step hides moves focus to the next visible control, never BODY.
      // With the panel pinned, 1440 px shows both crumbs and fresh state, while 820 px hides both.
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      // Breadcrumb hidden at step >= 1 -> moves to a.page-agent.
      await p.locator("header.page-head .crumbs-path a").first().focus();
      await p.setViewportSize({ width: 820, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const crumbRescue = await p.evaluate(() => ({
        give: document.querySelector("header.page-head")?.dataset.give,
        giveLeft: document.querySelector("header.page-head")?.dataset.giveLeft,
        isBody: document.activeElement === document.body,
        isAgent: document.activeElement?.matches?.("a.page-agent") ?? false,
        cls: document.activeElement?.className ?? "",
      }));
      ok(!crumbRescue.isBody && crumbRescue.isAgent, `hidden crumb advanced focus to page-agent (${JSON.stringify(crumbRescue)})`);

      // Unpin panel back to floating so Fresh state is visible at 1440 px (right step 0), then narrow
      // to 1148 px (canvas 1048 px -> right step 2 hides fresh state) -> focus moves to .space-ver-btn.
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.locator(".tree-pane .tree-pin-btn").click();
      await p.waitForSelector("#app:not(.panel-pinned)");
      await settled(p);
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await p.locator("header.page-head .space-state").focus();
      await p.setViewportSize({ width: 1148, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const freshRescue = await p.evaluate(() => ({
        give: document.querySelector("header.page-head")?.dataset.give,
        giveRight: document.querySelector("header.page-head")?.dataset.giveRight,
        isBody: document.activeElement === document.body,
        isVer: document.activeElement?.matches?.(".space-ver-btn") ?? false,
        cls: document.activeElement?.className ?? "",
      }));
      ok(!freshRescue.isBody && freshRescue.isVer, `hidden fresh state advanced focus to space-ver-btn (${JSON.stringify(freshRescue)})`);
      await p.setViewportSize({ width: 1440, height: 800 });

      // 2) Note with 12 waiting notes: resize keeps focus on Send/Tool, step 6 moves discard focus to first tool.
      await setDrafts(12);
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForSelector(".tool-pill .send", { timeout: 10000 });
      await p.waitForFunction(() => document.querySelector(".tool-pill .send")?.textContent?.includes("Send 12"));
      await p.evaluate(() => {
        window.__fix10NoteRow = document.querySelector("header.page-head > .page-head-row");
      });
      await activatePen(p);
      for (const sel of [".tool-pill .send", ".tool-pill .tool[data-tool='pen']"]) {
        await p.setViewportSize({ width: 1440, height: 800 });
        await p.evaluate((s) => {
          const el = document.querySelector(`header.page-head ${s}`);
          window.__fix10El = el;
          el?.focus();
        }, sel);
        for (const w of [1430, 1000, 820, 1440]) {
          await p.setViewportSize({ width: w, height: 800 });
          await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const res = await p.evaluate(() => ({
            sameRow: document.querySelector("header.page-head > .page-head-row") === window.__fix10NoteRow,
            sameEl: document.activeElement === window.__fix10El,
            activeCls: document.activeElement === document.body ? "BODY" : (document.activeElement?.className ?? ""),
            give: document.querySelector("header.page-head")?.dataset.give,
          }));
          ok(res.sameRow && res.sameEl, `note control ${sel} kept focus and DOM at ${w}px (${JSON.stringify(res)})`);
        }
      }
      // Narrow the canvas to 420 px with both columns to move focus from Discard to the tools.
      await p.setViewportSize({ width: 1600, height: 800 });
      await setTestSidebar(p, "pinned");
      await p.locator(".companion-dock").click();
      await p.waitForSelector("#app.companion-open");
      await p.locator("header.page-head .tool-pill .discard").focus();
      await p.setViewportSize({ width: 1181, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const discardRescue = await p.evaluate(() => ({
        give: document.querySelector("header.page-head")?.dataset.give,
        isBody: document.activeElement === document.body,
        isTool: document.activeElement?.matches?.(".tool-pill .tool") ?? false,
        tool: document.activeElement?.dataset?.tool ?? "",
      }));
      ok(discardRescue.give === "6" && !discardRescue.isBody && discardRescue.isTool, `hidden discard advanced focus to tool button (${JSON.stringify(discardRescue)})`);
      await p.locator(".bot-pane .companion-close-btn:visible").first().click();
      await p.waitForSelector("#app:not(.companion-open)");
      await setTestSidebar(p, "floating");

      // 3) Changing another agent (Q1 Tax Filing) produces ZERO header DOM mutations and keeps focus on Send.
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await p.evaluate(() => {
        const head = document.querySelector("header.page-head");
        const send = head.querySelector(".tool-pill .send");
        window.__fix10Send = send;
        window.__fix10Row2 = head.querySelector(":scope > .page-head-row");
        window.__fix10MutCount = 0;
        window.__fix10Mo = new MutationObserver((list) => { window.__fix10MutCount += list.length; });
        window.__fix10Mo.observe(head, { childList: true, subtree: true });
        send?.focus();
      });
      for (const paused of [true, false]) {
        await p.evaluate(async ({ id, paused }) => {
          await fetch(`/api/bots/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({ paused }),
          });
        }, { id: otherId, paused });
        await waitForAsync(p, async ({ id, paused }) => {
          const d = await (await fetch("/api/state")).json();
          return d.bots.find((b) => b.id === id)?.paused === paused;
        }, { id: otherId, paused }, `the other agent to be ${paused ? "paused" : "resumed"}`);
        await p.waitForTimeout(300);
      }
      const otherAgentCheck = await p.evaluate(() => {
        window.__fix10Mo?.disconnect();
        const head = document.querySelector("header.page-head");
        return {
          mutations: window.__fix10MutCount,
          sameRow: head.querySelector(":scope > .page-head-row") === window.__fix10Row2,
          sameSend: head.querySelector(".tool-pill .send") === window.__fix10Send,
          focusKept: document.activeElement === window.__fix10Send,
          activeTag: document.activeElement?.tagName ?? "",
        };
      });
      ok(
        otherAgentCheck.mutations === 0 && otherAgentCheck.sameRow && otherAgentCheck.sameSend && otherAgentCheck.focusKept,
        `unrelated agent change rebuilt nothing and kept focus (${JSON.stringify(otherAgentCheck)})`,
      );

      // 4) Updating THIS agent (rename) rebuilds the header and restores focus to the same control.
      await p.locator("header.page-head .tool-pill .send").focus();
      await p.evaluate(async (id) => {
        await fetch(`/api/bots/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Peers": "1" },
          body: JSON.stringify({ name: "Website Relaunch v2" }),
        });
      }, webId);
      await p.waitForFunction(() => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === "Website Relaunch v2", null, { timeout: 10000 });
      const renameSend = await p.evaluate(() => ({
        isSend: document.activeElement?.matches?.(".tool-pill .send") ?? false,
        aria: document.activeElement?.getAttribute?.("aria-label") ?? "",
      }));
      ok(renameSend.isSend && renameSend.aria.includes("Website Relaunch v2"), `rename kept focus on Send (${JSON.stringify(renameSend)})`);

      await p.locator("header.page-head .level-seg button[data-level='notes']").focus();
      await p.evaluate(async (id) => {
        await fetch(`/api/bots/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Peers": "1" },
          body: JSON.stringify({ name: "Website Relaunch" }),
        });
      }, webId);
      await p.waitForFunction(() => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === "Website Relaunch", null, { timeout: 10000 });
      const renameSeg = await p.evaluate(() => ({
        isNotesTab: document.activeElement?.matches?.(".level-seg button[data-level='notes']") ?? false,
        activeTag: document.activeElement?.tagName ?? "",
      }));
      ok(renameSeg.isNotesTab, `rename back kept focus on level switch (${JSON.stringify(renameSeg)})`);
    } finally {
      await setDrafts(0).catch(() => {});
      if (webId) {
        await p.evaluate(async (id) => {
          await fetch(`/api/bots/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({ name: "Website Relaunch" }),
          });
        }, webId).catch(() => {});
      }
      if (otherId) {
        await p.evaluate(async (id) => {
          await fetch(`/api/bots/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({ paused: false }),
          });
        }, otherId).catch(() => {});
      }
      writeFileSync(webSpacePath, origWebSpace);
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("command bar: triggers, live search, out-of-order answers, Tab modes, Ask Vault, Capture, Actions, failure, no-vault, Escape", async () => {
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const p = await desktop.newPage();
    watch(p, "command-bar");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".today.home-v2 button.command-field");

      const vaultId = await p.evaluate(async () => {
        const s = await fetch("/api/state").then((r) => r.json());
        return (s.bots ?? []).find((b) => b.kind === "vault")?.id ?? null;
      });
      ok(vaultId, "demo vault has a vault agent");

      // 1. ⌘K, rail Search button and Home's command field each open the bar; no .capture in ordinary mode.
      ok((await p.locator(".home-head .capture").count()) === 0, "no .capture in ordinary Home head");
      ok((await p.locator(".home-head .starters").count()) === 0, "no .starters in ordinary Home head");
      ok(
        (await p.locator(".home-head button.command-field .command-field-text").textContent())?.trim() === "Ask, capture or search",
        "Home command field reads 'Ask, capture or search' when a vault agent exists",
      );
      const fieldBox = await p.locator(".home-head button.command-field").boundingBox();
      ok(fieldBox && Math.abs(fieldBox.width - 420) <= 2, `Home command field is 420 px wide (${JSON.stringify(fieldBox)})`);

      await p.locator(".home-head button.command-field").click();
      await p.waitForSelector(".palette.command-bar .cb-input");
      await settled(p);
      const barBox = await p.locator(".palette.command-bar").boundingBox();
      ok(barBox && Math.abs(barBox.width - 640) <= 2, `command bar is 640 px wide (${JSON.stringify(barBox)})`);
      await p.keyboard.press("Escape");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });

      await p.locator('.app-rail .ar-btn[data-nav="search"]').click();
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.keyboard.press("Escape");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });

      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");

      // 2. Typing two letters of a word only in a page's text shows it under "In pages" with excerpt (no Enter); Enter opens at that line.
      await p.keyboard.type("tu");
      await p.waitForSelector(".command-bar .group >> text=In pages", { timeout: 10000 });
      const searchShape = await p.evaluate(() => {
        const groups = [...document.querySelectorAll(".command-bar .results .group")].map((g) => g.textContent?.trim());
        const hasOldSearchRow = [...document.querySelectorAll(".command-bar .results .item")].some((el) =>
          (el.textContent ?? "").includes("Search text for"),
        );
        const turmericRow = [...document.querySelectorAll(".command-bar .results .item")].find((el) =>
          (el.textContent ?? "").toLowerCase().includes("turmeric"),
        );
        return {
          groups,
          hasOldSearchRow,
          hasTurmeric: Boolean(turmericRow),
          hasHighlight: Boolean(turmericRow?.querySelector("strong")),
        };
      });
      ok(!searchShape.hasOldSearchRow, "old 'Search text for ...' row is gone in ordinary mode");
      ok(searchShape.hasTurmeric && searchShape.hasHighlight, `two-letter query 'tu' shows turmeric excerpt under In pages (${JSON.stringify(searchShape)})`);
      const gIdx = (name) => searchShape.groups.indexOf(name);
      ok(
        gIdx("In pages") >= 0
          && (gIdx("Pages") < 0 || gIdx("Pages") < gIdx("In pages"))
          && (gIdx("Agents") < 0 || gIdx("In pages") < gIdx("Agents"))
          && (gIdx("Commands") < 0 || gIdx("In pages") < gIdx("Commands"))
          && gIdx("Actions") > gIdx("In pages"),
        `group order follows C10.3 (${JSON.stringify(searchShape.groups)})`,
      );
      for (let step = 0; step < 25; step++) {
        const activeText = await p.evaluate(() => document.querySelector(".command-bar .item.active")?.textContent?.toLowerCase() ?? "");
        if (activeText.includes("turmeric")) break;
        await p.keyboard.press("ArrowDown");
      }
      await p.keyboard.press("Enter");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      await p.waitForFunction(() => decodeURI(location.hash).includes("Weeknight dal"), null, { timeout: 10000 });
      await p.waitForSelector(".page-body [data-line='7-7']", { timeout: 10000 });
      await p.waitForTimeout(250);
      const line7Ok = await p.evaluate(() => {
        const sc = document.querySelector(".page-scroll");
        const el = document.querySelector(".page-body [data-line='7-7']");
        if (!sc || !el) return false;
        const sr = sc.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        return er.bottom >= sr.top && er.top <= sr.bottom && (el.textContent ?? "").includes("turmeric");
      });
      ok(line7Ok, "Enter on 'In pages' result opens Weeknight dal at line 7");

      // 2b. Actions are never auto-marked; Enter waits for pending search, does nothing if no match, and runs Actions only after arrows (C10.3).
      appendFileSync(join(vault, "Areas/Health/Routines.md"), "\n- Listen to zydeco while stretching\n");
      await waitForAsync(p, async () => {
        const r = await fetch("/api/search?q=zy").then((x) => x.json());
        return (r.results ?? []).some((x) => x.path === "Areas/Health/Routines.md" && x.match === "text");
      }, undefined, "the index to find the new zydeco text in Routines.md", 10_000);
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".today.home-v2 button.command-field");
      let fastEnterPosts = 0;
      await p.route("**/api/bots/*/messages", async (route) => {
        fastEnterPosts++;
        await route.fulfill({ response: await route.fetch() });
      });
      await p.route("**/api/search?*", async (route) => {
        await new Promise((r) => setTimeout(r, 350));
        await route.fulfill({ response: await route.fetch() });
      });
      try {
        // Word with no match + immediate Enter: no message sent, bar stays open, nothing marked.
        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.keyboard.type("zqx");
        await p.keyboard.press("Enter");
        await p.waitForTimeout(600);
        ok(await p.locator(".palette.command-bar").isVisible(), "Enter on unmatched query keeps command bar open");
        ok((await p.locator(".command-bar .item.active").count()) === 0, "Actions rows are not auto-marked");
        ok(fastEnterPosts === 0, `Enter on unmatched query sent no message (${fastEnterPosts})`);

        // Arrow down to "Ask Vault about ..." and Enter: sends and opens Vault chat.
        await p.keyboard.press("ArrowDown");
        const markedAsk = (await p.locator(".command-bar .item.active").textContent())?.trim() ?? "";
        ok(markedAsk.includes('Ask Vault about "zqx"'), `ArrowDown marked Ask Vault action (${markedAsk})`);
        await p.keyboard.press("Enter");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });
        await p.waitForSelector("#app.companion-open .bot-pane", { timeout: 10000 });
        await p.waitForSelector(".msg.mine .bubble >> text=zqx", { timeout: 10000 });
        ok(fastEnterPosts === 1, `ArrowDown + Enter on Ask Vault action sent 1 message (${fastEnterPosts})`);
        await p.locator(".bot-head .companion-close-btn").click();
        await p.waitForSelector("#app:not(.companion-open)");

        // Two letters of a word only in a page's text + immediate Enter: waits for answer, then opens that page.
        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.keyboard.type("zy");
        await p.keyboard.press("Enter");
        await p.waitForSelector(".palette.command-bar", { state: "detached", timeout: 5000 });
        await p.waitForFunction(() => decodeURI(location.hash).includes("Areas/Health/Routines.md"), null, { timeout: 10000 });
        ok(fastEnterPosts === 1, `pending text-only Enter opened page without sending to Vault (${fastEnterPosts})`);

        // Arrow selection stays on the chosen row when text results arrive.
        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.keyboard.type("zy");
        await p.keyboard.press("ArrowDown");
        await p.keyboard.press("ArrowDown");
        const chosenBefore = (await p.locator(".command-bar .item.active").textContent())?.trim() ?? "";
        ok(chosenBefore.includes('Capture "zy" as a note'), `ArrowDown twice selected Capture action (${chosenBefore})`);
        await p.waitForSelector(".command-bar .group >> text=In pages", { timeout: 5000 });
        const chosenAfter = (await p.locator(".command-bar .item.active").textContent())?.trim() ?? "";
        ok(chosenAfter === chosenBefore, `mark stayed on chosen row after results arrived (${chosenAfter} vs ${chosenBefore})`);
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });
      } finally {
        await p.unroute("**/api/search?*");
        await p.unroute("**/api/bots/*/messages");
      }

      // 3. Answers out of order: hold back the first response, let the newer answer arrive first, then release the old one.
      let releaseFirst;
      const firstGate = new Promise((r) => { releaseFirst = r; });
      let markFirstSeen;
      const firstSeen = new Promise((r) => { markFirstSeen = r; });
      let markSecondDone;
      const secondDone = new Promise((r) => { markSecondDone = r; });
      await p.route("**/api/search?*", async (route) => {
        const q = new URL(route.request().url()).searchParams.get("q") ?? "";
        if (q === "so") {
          markFirstSeen();
          await firstGate;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              results: [{ path: "Areas/Health/Routines.md", kind: "page", match: "text", line: 1, excerpt: "STALE_SO_RESULT_MUST_NOT_SHOW", total_hits: 1 }],
            }),
          });
          return;
        }
        const resp = await route.fetch();
        await route.fulfill({ response: resp });
        if (q === "soil") markSecondDone();
      });
      try {
        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.fill(".command-bar .cb-input", "so");
        await firstSeen;
        await p.fill(".command-bar .cb-input", "soil");
        await secondDone;
        await p.waitForSelector(".command-bar .item >> text=Order soil", { timeout: 10000 });
        releaseFirst();
        await p.waitForTimeout(250);
        const listText = await p.locator(".command-bar .results").textContent();
        ok(listText.includes("Order soil") && !listText.includes("STALE_SO_RESULT_MUST_NOT_SHOW"), `newer results stayed after stale answer arrived (${listText.slice(0, 200)})`);
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });
      } finally {
        releaseFirst?.();
        await p.unroute("**/api/search?*");
      }

      // 4. Tab moves through the three modes, the placeholder follows, and the typed text stays.
      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.fill(".command-bar .cb-input", "solar panels");
      const modeSnapshot = () => p.evaluate(() => {
        const input = document.querySelector(".command-bar .cb-input");
        const chips = [...document.querySelectorAll(".command-bar .cb-modes .chip")].map((c) => ({
          label: c.textContent?.trim(),
          pressed: c.getAttribute("aria-pressed"),
        }));
        const note = document.querySelector(".command-bar .cb-panel:not(.hidden) .cb-note")?.textContent?.trim() ?? null;
        return { value: input?.value, placeholder: input?.placeholder, chips, note };
      });
      let snap = await modeSnapshot();
      ok(snap.placeholder === "Search pages, agents and commands" && snap.value === "solar panels" && snap.chips[0]?.pressed === "true", `Search mode state (${JSON.stringify(snap)})`);

      await p.keyboard.press("Tab");
      snap = await modeSnapshot();
      ok(
        snap.placeholder === "Ask Vault…"
          && snap.value === "solar panels"
          && snap.chips[1]?.pressed === "true"
          && snap.note === "Enter sends this to Vault and opens the chat.",
        `Ask Vault mode state after Tab (${JSON.stringify(snap)})`,
      );

      await p.keyboard.press("Tab");
      snap = await modeSnapshot();
      ok(
        snap.placeholder === "Capture a note…"
          && snap.value === "solar panels"
          && snap.chips[2]?.pressed === "true"
          && snap.note === "Enter sends this note to Vault to file. You stay where you are.",
        `Capture mode state after 2nd Tab (${JSON.stringify(snap)})`,
      );

      await p.keyboard.press("Tab");
      snap = await modeSnapshot();
      ok(snap.placeholder === "Search pages, agents and commands" && snap.value === "solar panels" && snap.chips[0]?.pressed === "true", `Tab wraps back to Search (${JSON.stringify(snap)})`);

      // Empty Ask Vault shows the three starter chips; clicking one fills the input and hides them.
      await p.fill(".command-bar .cb-input", "");
      await p.keyboard.press("Tab");
      ok((await p.locator(".command-bar .cb-starters .chip").count()) === 3, "empty Ask Vault shows 3 starter chips");
      await p.locator(".command-bar .cb-starters .chip").first().click();
      ok((await p.locator(".command-bar .cb-starters").count()) === 0, "starter chips hide once field has text");
      ok((await p.locator(".command-bar .cb-input").inputValue()).length > 0, "clicking starter chip fills the field");
      await p.keyboard.press("Escape");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });

      // 5. "Ask Vault": Enter closes the bar, the vault's chat is open and shows the message.
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".today.home-v2 button.command-field");
      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.keyboard.press("Tab");
      await p.fill(".command-bar .cb-input", "Summarize open projects");
      await p.keyboard.press("Enter");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      await p.waitForSelector("#app.companion-open .bot-pane", { timeout: 10000 });
      await p.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Vault"));
      await p.waitForSelector(".msg.mine .bubble >> text=Summarize open projects", { timeout: 10000 });
      await p.locator(".bot-head .companion-close-btn").click();
      await p.waitForSelector("#app:not(.companion-open)");

      // 6. "Capture a note": Enter closes the bar, route stays put, toast shows, vault got "Capture this as a note: ..." thread.
      const healthHash = `#/p/${encodeURI("Areas/Health/Weekly review.md")}`;
      await p.goto(`${baseUrl}/${healthHash}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForSelector("#app:not(.companion-open)");
      const threadsBeforeCap = await p.evaluate(async (id) => {
        const r = await fetch(`/api/bots/${encodeURIComponent(id)}/threads`).then((x) => x.json());
        return (r.threads ?? []).map((t) => t.id);
      }, vaultId);

      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.keyboard.press("Tab");
      await p.keyboard.press("Tab");
      await p.fill(".command-bar .cb-input", "Call dentist Tuesday morning");
      await p.keyboard.press("Enter");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      await p.waitForSelector(".toast:not(.out) >> text=Sent to Vault to file", { timeout: 10000 });
      await p.waitForSelector(".toast:not(.out) button >> text=Open");
      ok((await p.evaluate(() => location.hash)) === healthHash, "Capture a note keeps the current route");
      ok(await p.evaluate(() => !document.getElementById("app").classList.contains("companion-open")), "Capture a note does not open companion");
      const capMsg = await p.evaluate(async ({ id, before }) => {
        const r = await fetch(`/api/bots/${encodeURIComponent(id)}/threads`).then((x) => x.json());
        const created = (r.threads ?? []).find((t) => !before.includes(t.id));
        if (!created) return null;
        const conv = await fetch(`/api/threads/${encodeURIComponent(created.id)}`).then((x) => x.json());
        return (conv.messages ?? []).find((m) => m.role === "owner")?.text ?? null;
      }, { id: vaultId, before: threadsBeforeCap });
      ok(
        typeof capMsg === "string" && capMsg.startsWith("Capture this as a note:") && capMsg.includes("Call dentist Tuesday morning"),
        `Capture created vault conversation with prefix (${JSON.stringify(capMsg)})`,
      );

      // 7. The two rows under "Actions" do the same as checks 5 and 6.
      const threadsBeforeAct = await p.evaluate(async (id) => {
        const r = await fetch(`/api/bots/${encodeURIComponent(id)}/threads`).then((x) => x.json());
        return (r.threads ?? []).map((t) => t.id);
      }, vaultId);
      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.fill(".command-bar .cb-input", "Order cedar mulch");
      await p.waitForSelector(".command-bar .group >> text=Actions");
      const capAction = p.locator(".command-bar .item", { hasText: 'Capture "Order cedar mulch" as a note' });
      await capAction.waitFor();
      await capAction.click();
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      await p.waitForSelector(".toast:not(.out) >> text=Sent to Vault to file", { timeout: 10000 });
      ok((await p.evaluate(() => location.hash)) === healthHash, "Capture Action row keeps current route");
      const actCapMsg = await p.evaluate(async ({ id, before }) => {
        const r = await fetch(`/api/bots/${encodeURIComponent(id)}/threads`).then((x) => x.json());
        const created = (r.threads ?? []).find((t) => !before.includes(t.id));
        if (!created) return null;
        const conv = await fetch(`/api/threads/${encodeURIComponent(created.id)}`).then((x) => x.json());
        return (conv.messages ?? []).find((m) => m.role === "owner")?.text ?? null;
      }, { id: vaultId, before: threadsBeforeAct });
      ok(
        typeof actCapMsg === "string" && actCapMsg.startsWith("Capture this as a note:") && actCapMsg.includes("Order cedar mulch"),
        `Capture Action row created prefixed vault conversation (${JSON.stringify(actCapMsg)})`,
      );

      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");
      await p.fill(".command-bar .cb-input", "Check mulch budget");
      await p.waitForSelector(".command-bar .group >> text=Actions");
      await p.locator(".command-bar .item", { hasText: 'Ask Vault about "Check mulch budget"' }).click();
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      await p.waitForSelector("#app.companion-open .bot-pane", { timeout: 10000 });
      await p.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Vault"));
      await p.waitForSelector(".msg.mine .bubble >> text=Check mulch budget", { timeout: 10000 });
      await p.locator(".bot-head .companion-close-btn").click();
      await p.waitForSelector("#app:not(.companion-open)");

      // 8. A failed send reopens the bar with the text and the mode.
      probing = true;
      await p.route("**/api/bots/*/messages", async (route) => {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "vault temporarily busy" }),
        });
      });
      try {
        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.keyboard.press("Tab");
        await p.keyboard.press("Tab");
        await p.fill(".command-bar .cb-input", "Must not lose this");
        await p.keyboard.press("Enter");
        await p.waitForSelector(".toast.error >> text=vault temporarily busy", { timeout: 10000 });
        await p.waitForSelector(".palette.command-bar .cb-input", { timeout: 10000 });
        const retryCap = await modeSnapshot();
        ok(
          retryCap.value === "Must not lose this"
            && retryCap.placeholder === "Capture a note…"
            && retryCap.chips[2]?.pressed === "true",
          `failed Capture reopened bar with text and mode (${JSON.stringify(retryCap)})`,
        );
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });

        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.keyboard.press("Tab");
        await p.fill(".command-bar .cb-input", "Keep my question");
        await p.keyboard.press("Enter");
        await p.waitForSelector(".palette.command-bar .cb-input", { timeout: 10000 });
        const retryAsk = await modeSnapshot();
        ok(
          retryAsk.value === "Keep my question"
            && retryAsk.placeholder === "Ask Vault…"
            && retryAsk.chips[1]?.pressed === "true",
          `failed Ask Vault reopened bar with text and mode (${JSON.stringify(retryAsk)})`,
        );
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });
      } finally {
        await p.unroute("**/api/bots/*/messages");
        probing = false;
      }

      // 8b. When a send fails while the bar is open with other text, that text stays and the error toast offers "Put it back" (C10.6).
      probing = true;
      let releaseSlowFail;
      const slowFailGate = new Promise((r) => { releaseSlowFail = r; });
      await p.route("**/api/bots/*/messages", async (route) => {
        await slowFailGate;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "vault busy on slow send" }),
        });
      });
      try {
        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.keyboard.press("Tab");
        await p.keyboard.press("Tab");
        await p.fill(".command-bar .cb-input", "FIRST NOTE TEXT");
        await p.keyboard.press("Enter");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });

        await p.keyboard.press(`${modKey}+k`);
        await p.waitForSelector(".palette.command-bar .cb-input");
        await p.fill(".command-bar .cb-input", "second search");

        releaseSlowFail();
        const putBackToast = p.locator(".toast.error:not(.out)", { hasText: "vault busy on slow send" });
        await putBackToast.waitFor({ timeout: 10000 });
        const putBackBtn = putBackToast.locator("button", { hasText: "Put it back" });
        await putBackBtn.waitFor({ timeout: 5000 });
        ok((await p.locator(".command-bar .cb-input").inputValue()) === "second search", "failure under open bar did not replace typed text");

        await putBackBtn.click();
        await p.waitForFunction(() => document.querySelector(".command-bar .cb-input")?.value === "second search\n\nFIRST NOTE TEXT", null, { timeout: 5000 });
        const restored = await modeSnapshot();
        ok(
          restored.value === "second search\n\nFIRST NOTE TEXT"
            && restored.placeholder === "Capture a note…"
            && restored.chips[2]?.pressed === "true",
          `Put it back appended the failed text and restored Capture mode (${JSON.stringify(restored)})`,
        );
        ok(await p.evaluate(() => document.activeElement === document.querySelector(".command-bar .cb-input")), "Put it back focused command bar input");
        await p.keyboard.press("Escape");
        await p.waitForSelector(".palette.command-bar", { state: "detached" });
      } finally {
        releaseSlowFail?.();
        await p.unroute("**/api/bots/*/messages");
        probing = false;
      }

      // 9. A vault with no vault agent: no chips, no "Actions".
      const pNoVault = await desktop.newPage();
      watch(pNoVault, "command-bar-no-vault");
      try {
        await pNoVault.setViewportSize({ width: 1440, height: 900 });
        const stripVault = async (route) => {
          const resp = await route.fetch();
          const data = await resp.json();
          if (Array.isArray(data.bots)) data.bots = data.bots.filter((b) => b.kind !== "vault");
          await route.fulfill({ response: resp, json: data });
        };
        await pNoVault.route("**/api/state", stripVault);
        await pNoVault.route("**/api/today", stripVault);
        await pNoVault.goto(`${baseUrl}/#/today`);
        await pNoVault.waitForSelector(".today.home-v2 button.command-field");
        const noVaultFieldText = (await pNoVault.locator(".today.home-v2 button.command-field .command-field-text").textContent())?.trim();
        ok(noVaultFieldText === "Search", `no vault agent: Home command field reads 'Search' (${noVaultFieldText})`);
        await pNoVault.locator(".today.home-v2 button.command-field").click();
        await pNoVault.waitForSelector(".palette.command-bar .cb-input");
        ok((await pNoVault.locator(".command-bar .cb-modes").count()) === 0, "no vault agent: no mode chips");
        await pNoVault.fill(".command-bar .cb-input", "soil");
        await pNoVault.waitForSelector(".command-bar .group >> text=In pages", { timeout: 10000 });
        ok((await pNoVault.locator(".command-bar .group", { hasText: "Actions" }).count()) === 0, "no vault agent: no Actions group");
        await pNoVault.keyboard.press("Escape");
        await pNoVault.waitForSelector(".palette.command-bar", { state: "detached" });
      } finally {
        await pNoVault.close();
      }

      // 10. Escape closes the bar before a peeking team panel, and section 6 keys work after it closes.
      await p.setViewportSize({ width: 1000, height: 800 });
      await p.goto(`${baseUrl}/${healthHash}`);
      await p.waitForSelector(".page-body .md-block");
      await p.waitForSelector("#app.has-dock:not(.panel-pinned):not(.panel-peek):not(.companion-open)");
      await p.keyboard.press(`${modKey}+b`);
      await p.waitForSelector("#app.panel-peek");
      await p.keyboard.press(`${modKey}+k`);
      await p.waitForSelector(".palette.command-bar .cb-input");
      ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-peek")), "peek stays open under command bar");
      await p.keyboard.press("Escape");
      await p.waitForSelector(".palette.command-bar", { state: "detached" });
      ok(await p.evaluate(() => document.getElementById("app").classList.contains("panel-peek")), "first Escape closes command bar before peek");
      await p.keyboard.press("Escape");
      await p.waitForSelector("#app:not(.panel-peek)");
      await p.keyboard.press(`${modKey}+j`);
      await p.waitForSelector("#app.companion-open");
      await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false);
      await p.keyboard.press(`${modKey}+j`);
      await p.waitForSelector("#app:not(.companion-open).has-dock");
      await p.keyboard.press(`${modKey}+b`);
      await p.waitForSelector("#app.panel-peek");
      await p.keyboard.press("Escape");
      await p.waitForSelector("#app:not(.panel-peek)");
    } finally {
      await p.close();
    }
  });

  await stage("runs(R1): reply shows run line, opens steps, step link opens page, agent settings Use and Settings Use by agent show figures", async () => {
    const p = await desktop.newPage();
    watch(p, "desktop-runs");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.waitForSelector(".page-title >> text=Launch plan");
      await p.waitForFunction(() => document.querySelector(".bot-id .name")?.textContent?.includes("Website Relaunch"));
      // Open companion if collapsed as dock.
      await openCompanion(p);
      await p.waitForSelector(".bot-pane .composer textarea");
      const newConvBtn = p.locator(".bot-pane button[aria-label='New conversation']");
      if (await newConvBtn.isVisible().catch(() => false)) {
        await newConvBtn.click();
      }
      await p.waitForSelector(".bot-pane .composer textarea");
      await p.fill(".bot-pane .composer textarea", "Summarise the launch timeline for run log test");
      await p.keyboard.press("Enter");
      // Wait for the scripted reply and its run line.
      const runLine = p.locator(".bot-pane button.run-line:not(.work-line)").last();
      await runLine.waitFor({ timeout: 10000 });
      const lineText = (await runLine.textContent())?.trim() ?? "";
      ok(/step/.test(lineText) && /tokens/.test(lineText), `run-line has steps and tokens (${lineText})`);

      // Click run-line -> opens ol.run-steps in place.
      await runLine.click();
      const stepsList = p.locator(".bot-pane ol.run-steps").last();
      await stepsList.waitFor({ timeout: 5000 });
      const stepCount = await stepsList.locator("li.run-step").count();
      ok(stepCount >= 2, `ol.run-steps shows >= 2 steps (${stepCount})`);

      // Navigate away to Home first so clicking the step's vault link visibly opens its page.
      const stepLink = stepsList.locator("button.run-step-link").first();
      await stepLink.waitFor({ timeout: 5000 });
      const targetPath = await stepLink.getAttribute("data-step-path");
      ok(Boolean(targetPath), `step link has data-step-path (${targetPath})`);
      await p.goto(`${baseUrl}/#/today`);
      await p.waitForSelector(".home-title");
      // Open companion on that thread via the page's agent and click the link.
      const stateJson = await p.evaluate(async () => (await fetch("/api/state")).json());
      const webBot = (stateJson.bots ?? []).find((b) => b.path === "Projects/Website Relaunch");
      ok(Boolean(webBot), "Website Relaunch agent found");
      await p.goto(`${baseUrl}/#/bot/${encodeURIComponent(webBot.id)}`);
      await p.waitForSelector("#bot-use .use-card .use-stat");
      const useInfo = await p.evaluate(() => {
        const stats = [...document.querySelectorAll("#bot-use .use-stat-value")].map((e) => e.textContent?.trim() ?? "");
        const strip = document.querySelector("#bot-use .use-bar-strip");
        const bars = document.querySelectorAll("#bot-use .use-bar-strip .use-bar-col").length;
        const stripHidden = strip?.getAttribute("aria-hidden") === "true";
        const summary = document.querySelector("#bot-use .use-bars-summary")?.textContent?.trim() ?? "";
        const rows = document.querySelectorAll("#bot-use .use-run-row").length;
        return { stats, bars, stripHidden, summary, rows };
      });
      ok(
        useInfo.stats.length === 3 && useInfo.stats.some((s) => /\d/.test(s) && !/^0 runs$/.test(s))
        && useInfo.bars === 30 && useInfo.stripHidden && /Last 30 days:.*\d+ runs?/.test(useInfo.summary)
        && useInfo.rows >= 1,
        `Agent settings Use card shows figures, 30 bars, accessible strip summary, and latest runs (${JSON.stringify(useInfo)})`,
      );

      // Click latest run row -> opens conversation at that reply, then click step link -> opens page.
      await p.locator("#bot-use .use-run-row").first().click();
      await p.waitForSelector(".bot-pane button.run-line:not(.work-line)");
      const openSteps = p.locator(".bot-pane ol.run-steps").last();
      if (!(await openSteps.isVisible().catch(() => false))) {
        await p.locator(".bot-pane button.run-line:not(.work-line)").last().click();
        await openSteps.waitFor({ timeout: 5000 });
      }
      const linkBtn = openSteps.locator("button.run-step-link").first();
      const linkedPath = await linkBtn.getAttribute("data-step-path");
      await linkBtn.click();
      await p.waitForFunction(
        (want) => decodeURIComponent(location.hash).includes(want),
        linkedPath,
        { timeout: 5000 },
      );

      // Settings shows "Use by agent" with figures above zero.
      await p.goto(`${baseUrl}/#/settings`);
      await p.waitForSelector("#settings-use .use-agent-row");
      const vaultUse = await p.evaluate(() => {
        const heading = document.querySelector("#settings-use h2")?.textContent?.trim() ?? "";
        const rows = [...document.querySelectorAll("#settings-use .use-agent-row")].map((r) => r.textContent?.trim() ?? "");
        return { heading, count: rows.length, first: rows[0] ?? "" };
      });
      ok(
        vaultUse.heading === "Use by agent" && vaultUse.count >= 1 && /tokens|run/.test(vaultUse.first),
        `Settings Use by agent shows rows with figures (${JSON.stringify(vaultUse)})`,
      );
    } finally {
      await p.close();
    }
  });

  await stage("API refuses requests without a session or the CSRF header", async () => {
    const r1 = await fetch(`${baseUrl}/api/state`);
    ok(r1.status === 401, `no cookie gives 401 (${r1.status})`);
    const cookies = await desktop.cookies();
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const r2 = await fetch(`${baseUrl}/api/bots/x/run`, { method: "POST", headers: { cookie } });
    ok(r2.status === 403, `write without X-Peers gives 403 (${r2.status})`);
    // fetch() drops a custom Host header, so DNS rebinding is checked with a raw request.
    const port = Number(new URL(baseUrl).port);
    const status = await new Promise((done, fail) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/state", headers: { cookie, host: `evil.example:${port}` } }, (res) => { res.resume(); done(res.statusCode); });
      req.on("error", fail);
      req.end();
    });
    ok(status === 421, `unknown Host gives 421 (${status})`);
    const r4 = await fetch(`${baseUrl}/api/raw?path=${encodeURIComponent(".peers/vault.json")}`, { headers: { cookie } });
    ok(r4.status === 403, `dot paths are refused (${r4.status})`);
  });

  // ------------------------------------------------------------ phone
  let phone = await newPhoneContext();
  let mobile = await phone.newPage();
  const shot = async (name) => { await settled(mobile); await mobile.screenshot({ path: join(SHOTS, name), caret: "initial" }); };
  watch(mobile, "phone");

  await stage("phone: pair with a code on the pairing screen", async () => {
    await mobile.goto(`${baseUrl}/`);
    await mobile.waitForSelector(".pair-screen input");
    await shot("phone-pair.png");
    await mobile.fill(".pair-screen input", pairingCode());
    await mobile.locator(".pair-screen button").click();
    await mobile.waitForSelector(".tabbar");
  });

  await stage("phone: 20 Home redraws request zero crew pictures", () => checkCrewHomeRedraws(mobile));

  await stage("phone: five-place bar, page from Files and Back", async () => {
    const barInfo = await mobile.evaluate(() => {
      const btns = [...document.querySelectorAll(".tabbar button")];
      const tabOnly = [...document.querySelectorAll(".tabbar button.tab-item")];
      const newBtn = document.querySelector(".tabbar button.tab-new");
      const newRect = newBtn?.getBoundingClientRect();
      const newRadius = newBtn ? getComputedStyle(newBtn).borderRadius : "";
      const searchBtn = btns[btns.length - 1];
      return {
        names: btns.map((b) => b.getAttribute("aria-label") || b.textContent?.trim() || ""),
        tabTexts: tabOnly.map((b) => b.textContent?.trim() || ""),
        hasNew: Boolean(newBtn),
        newPopup: newBtn?.getAttribute("aria-haspopup") ?? null,
        newText: newBtn?.textContent?.trim() ?? "",
        newW: newRect ? Math.round(newRect.width) : 0,
        newH: newRect ? Math.round(newRect.height) : 0,
        newRadius,
        searchCurrent: searchBtn?.getAttribute("aria-current") ?? null,
      };
    });
    ok(barInfo.names.length === 5 && barInfo.names.join(",") === "Home,Team,New,Files,Search", `five places in order (${barInfo.names.join(",")})`);
    ok(barInfo.tabTexts.join(",") === "Home,Team,Files,Search", `four nav places exclude centre button (${barInfo.tabTexts.join(",")})`);
    ok(barInfo.hasNew && barInfo.newPopup === "dialog" && barInfo.newText === "" && barInfo.newW === 52 && barInfo.newH === 52 && barInfo.newRadius === "50%", `centre button is 52 px circle (${JSON.stringify(barInfo)})`);
    ok(barInfo.searchCurrent === null, `Search is never current (${barInfo.searchCurrent})`);
    await mobile.waitForSelector("h1.home-title");
    await shot("phone-home.png");
    await mobile.locator(".tabbar button", { hasText: "Team" }).click();
    await mobile.waitForSelector(".tree-pane .agent-row");
    ok((await mobile.locator(".tree-pane .agent-row.dot-only").count()) === 0, "phone Team rows keep written state words");
    await shot("phone-agents.png");
    // Chat opened from a root tab (Agents) stays a full pushed screen, not a sheet.
    await mobile.locator(".tree-pane .agent-row .agent-main", { hasText: "Health" }).click();
    await mobile.waitForSelector(".bot-pane .thread");
    const rootChatState = await mobile.evaluate(() => {
      const app = document.querySelector("#app");
      const pane = document.querySelector(".bot-pane");
      const scrim = document.querySelector(".chat-scrim");
      const handle = document.querySelector(".sheet-handle");
      return {
        screen: app.dataset.screen,
        chatFrom: app.dataset.chatFrom,
        role: pane.getAttribute("role"),
        scrimDisplay: getComputedStyle(scrim).display,
        handleDisplay: getComputedStyle(handle).display,
        height: Math.round(pane.getBoundingClientRect().height),
        vh: window.innerHeight,
      };
    });
    ok(rootChatState.screen === "chat" && rootChatState.chatFrom === "root", `root chat state (${rootChatState.screen}/${rootChatState.chatFrom})`);
    ok(rootChatState.role === null && rootChatState.scrimDisplay === "none" && rootChatState.handleDisplay === "none", `root chat has no sheet chrome (${JSON.stringify(rootChatState)})`);
    ok(Math.abs(rootChatState.height - rootChatState.vh) < 2, `root chat fills viewport (${rootChatState.height} vs ${rootChatState.vh})`);
    await mobile.locator(".bot-head [aria-label='Back']").click();
    await mobile.waitForSelector(".tabbar");
    await mobile.locator(".tabbar button", { hasText: "Files" }).click();
    await mobile.waitForSelector(".tree-pane .tree-row");
    await shot("phone-files.png");
    await mobile.locator(".tree-row", { hasText: "Health" }).first().click();
    await mobile.locator(".tree-row", { hasText: "Weekly review" }).click();
    await mobile.waitForSelector(".page-body .md-block");
    await mobile.waitForSelector("header.page-head .head-back-btn");
    await Promise.all([
      mobile.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
      mobile.locator("header.page-head .head-back-btn").click(),
    ]);
    await mobile.waitForSelector(".tabbar");
    await mobile.waitForSelector(".tree-pane .tree-row");
  });

  await stage("phone: dock Mark, a mark, Send; chat from the dock and Back", async () => {
    await mobile.locator(".tree-row", { hasText: "Weekly review" }).click();
    await mobile.waitForSelector(".page-body .md-block");
    await mobile.waitForSelector(".dock .field");
    await mobile.waitForSelector(".dock .comment-btn");
    ok((await mobile.locator(".tool-pill").count()) === 0, "no floating tool pill on phone");
    await shot("phone-page.png");
    // Rotate tool states quickly: dock keeps its height and leaves only one group visible.
    const dockHeightBefore = (await mobile.locator(".dock").boundingBox()).height;
    const commentBox = await mobile.locator(".dock .comment-btn").boundingBox();
    for (let i = 0; i < 5; i++) {
      await mobile.locator(".dock .comment-btn").click();
      await mobile.locator(".dock [aria-label='Stop commenting']").click();
    }
    await settled(mobile);
    const dockStateAfterToggle = await mobile.evaluate(() => {
      const dock = document.querySelector(".dock");
      return {
        height: dock.getBoundingClientRect().height,
        marking: dock.classList.contains("is-active"),
        field: getComputedStyle(dock.querySelector(".field")).display,
        tools: getComputedStyle(dock.querySelector(".dock-tools")).display,
      };
    });
    ok(Math.abs(dockStateAfterToggle.height - dockHeightBefore) < 0.5, "dock height stayed steady");
    ok(!dockStateAfterToggle.marking && dockStateAfterToggle.field === "flex" && dockStateAfterToggle.tools === "none", "only the reading controls show after rapid toggle");
    await mobile.locator(".dock .comment-btn").click();
    await mobile.waitForSelector(".dock.is-active");
    await settled(mobile);
    ok(JSON.stringify(await mobile.locator(".dock .comment-btn").boundingBox()) === JSON.stringify(commentBox), "Comment and Stop share the same hit box");
    const dockHeightMarking = (await mobile.locator(".dock").boundingBox()).height;
    ok(Math.abs(dockHeightMarking - dockHeightBefore) < 0.5, `dock height unchanged in marking mode (${dockHeightBefore} vs ${dockHeightMarking})`);
    await mobile.locator('.dock .tool-tab[data-tool="pen"]').click();
    const r = await mobile.evaluate(() => {
      const el = [...document.querySelectorAll(".page-body [data-line]")].find((e) => e.textContent.includes("Kept a regular bedtime") && e.tagName === "SPAN");
      const b = (el ?? document.body).getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width, h: b.height };
    });
    await drawEllipse(mobile, r);
    await mobile.waitForSelector(".popover textarea");
    await mobile.fill(".popover textarea", "make this bold");
    await shot("phone-marking.png");
    await mobile.locator(".popover button", { hasText: "Add to batch" }).click();
    await mobile.waitForSelector(".dock.is-active .done:not(.hidden)");
    ok((await mobile.locator(".dock.is-active .done").textContent()) === "Send 1", "dock shows Send 1 in marking mode");
    await mobile.locator(".dock [aria-label='Stop commenting']").click();
    await mobile.waitForSelector(".dock:not(.is-active)");
    await settled(mobile);
    ok((await mobile.locator(".dock .done").textContent()) === "Send 1", "dock still shows Send 1 in reading mode");
    await mobile.locator(".dock .done").click();
    await mobile.waitForSelector(".page-body strong", { timeout: 15000 });
    await mobile.locator(".dock .field").click();
    await mobile.waitForSelector(".bot-pane .thread");
    await mobile.waitForSelector(".composer textarea");
    await settled(mobile);
    // Sheet opened from a page: rises to 72 dvh over the visible page with scrim, grabber, dialog semantics, and composer focus.
    const sheetState = await mobile.evaluate(() => {
      const app = document.querySelector("#app");
      const pagePane = document.querySelector(".page-pane");
      const pane = document.querySelector(".bot-pane");
      const scrim = document.querySelector(".chat-scrim");
      const grab = document.querySelector(".bot-pane .grab");
      const rect = pane.getBoundingClientRect();
      const grabRect = grab.getBoundingClientRect();
      return {
        screen: app.dataset.screen,
        chatFrom: app.dataset.chatFrom,
        pageDisplay: getComputedStyle(pagePane).display,
        scrimDisplay: getComputedStyle(scrim).display,
        scrimOpacity: Number(getComputedStyle(scrim).opacity),
        role: pane.getAttribute("role"),
        modal: pane.getAttribute("aria-modal"),
        label: pane.getAttribute("aria-label"),
        height: rect.height,
        bottom: rect.bottom,
        vh: window.innerHeight,
        grabW: Math.round(grabRect.width),
        grabH: Math.round(grabRect.height),
        composerFocused: document.activeElement?.matches(".composer textarea") ?? false,
      };
    });
    ok(sheetState.screen === "chat" && sheetState.chatFrom === "page", `chat sheet state (${sheetState.screen}/${sheetState.chatFrom})`);
    ok(sheetState.pageDisplay === "flex", `page stays visible behind chat sheet (${sheetState.pageDisplay})`);
    ok(sheetState.scrimDisplay === "block" && sheetState.scrimOpacity > 0.99, `scrim covers page (${sheetState.scrimDisplay}, opacity ${sheetState.scrimOpacity})`);
    ok(sheetState.role === "dialog" && sheetState.modal === "true" && /^Chat with /.test(sheetState.label ?? ""), `dialog ARIA on sheet (${sheetState.role}, ${sheetState.modal}, ${sheetState.label})`);
    ok(Math.abs(sheetState.height - sheetState.vh * 0.72) < 4 && Math.abs(sheetState.bottom - sheetState.vh) < 2, `sheet sits at 72 dvh (${Math.round(sheetState.height)} of ${sheetState.vh})`);
    ok(sheetState.grabW === 36 && sheetState.grabH === 5, `grabber is 36x5 (${sheetState.grabW}x${sheetState.grabH})`);
    ok(sheetState.composerFocused, "composer focused when chat sheet opens");
    await mobile.fill(".composer textarea", "Thanks, looks good");
    await mobile.keyboard.press("Enter");
    ok((await mobile.locator(".composer textarea").inputValue()) === "Thanks, looks good\n", "phone Enter adds a line instead of sending");
    await mobile.locator(".composer .send-btn").click();
    await mobile.waitForSelector(".msg.mine .bubble >> text=Thanks, looks good");
    await mobile.waitForSelector(".model-chip");
    await mobile.locator(".model-chip").click();
    await mobile.waitForSelector(".model-pop .opt");
    const minOptHeight = await mobile.evaluate(() => Math.min(...[...document.querySelectorAll(".model-pop .opt")].map((el) => el.getBoundingClientRect().height)));
    ok(minOptHeight >= 44, `phone model sheet rows are at least 44 px high (${minOptHeight} px)`);
    await mobile.locator(".scrim").click({ position: { x: 10, y: 10 } });
    await mobile.waitForSelector(".model-pop", { state: "detached" });
    await shot("phone-chat.png");
    ok((await mobile.locator(".bot-head [aria-label='Back']").count()) === 0, "no Back arrow inside chat sheet header");
    await mobile.locator(".bot-head [aria-label='Close chat']").click();
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".dock .field") ?? false), "Close chat from sheet focuses the dock field");
    // Scrim tap closes the sheet and returns focus to the dock field.
    await mobile.locator(".dock .field").click();
    await settled(mobile);
    await mobile.locator(".chat-scrim").click({ position: { x: 20, y: 20 } });
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".dock .field") ?? false), "scrim tap closes sheet and focuses dock field");
    // Escape closes the sheet and returns focus to the dock field.
    await mobile.locator(".dock .field").click();
    await settled(mobile);
    await mobile.keyboard.press("Escape");
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".dock .field") ?? false), "Escape closes sheet and focuses dock field");
    // Dragging: short slow drag on the grabber returns to 0; dragging from the thread does not drag; dragging past 25% closes.
    await mobile.locator(".dock .field").click();
    await settled(mobile);
    const threadBox = await mobile.locator(".bot-pane .thread").boundingBox();
    await mobile.mouse.move(threadBox.x + threadBox.width / 2, threadBox.y + 40);
    await mobile.mouse.down();
    await mobile.mouse.move(threadBox.x + threadBox.width / 2, threadBox.y + 300, { steps: 10 });
    const threadDragY = await mobile.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector(".bot-pane")).transform).m42 || 0);
    await mobile.mouse.up();
    ok(threadDragY === 0, `dragging in the message list does not move the sheet (${threadDragY})`);
    const grabBox = await mobile.locator(".bot-pane .grab").boundingBox();
    const gx = grabBox.x + grabBox.width / 2;
    const gy = grabBox.y + grabBox.height / 2;
    await mobile.mouse.move(gx, gy);
    await mobile.mouse.down();
    await mobile.mouse.move(gx, gy + 60, { steps: 12 });
    await mobile.waitForTimeout(120);
    await mobile.mouse.up();
    await settled(mobile);
    const afterShortDrag = await mobile.evaluate(() => ({
      screen: document.querySelector("#app").dataset.screen,
      y: new DOMMatrix(getComputedStyle(document.querySelector(".bot-pane")).transform).m42 || 0,
    }));
    ok(afterShortDrag.screen === "chat" && Math.abs(afterShortDrag.y) < 1, `short drag returns sheet to 0 (${JSON.stringify(afterShortDrag)})`);
    await mobile.mouse.move(gx, gy);
    await mobile.mouse.down();
    await mobile.mouse.move(gx, gy + 260, { steps: 12 });
    await mobile.mouse.up();
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".dock .field") ?? false), "drag past 25% closes sheet and focuses dock field");
    // Mid-entrance reversal (~40%): tapping the scrim while opening turns the sheet around without jumping.
    const reverseCheck = await mobile.evaluate(() => new Promise((resolve) => {
      const dockField = document.querySelector(".dock .field");
      const pane = document.querySelector(".bot-pane");
      const scrim = document.querySelector(".chat-scrim");
      dockField.click();
      const start = performance.now();
      const step = () => {
        const h = pane.offsetHeight || 700;
        const y = new DOMMatrix(getComputedStyle(pane).transform).m42 || 0;
        if ((y > h * 0.15 && y < h * 0.85) || performance.now() - start > 350) {
          const beforeY = y;
          scrim.click();
          requestAnimationFrame(() => {
            const afterY = new DOMMatrix(getComputedStyle(pane).transform).m42 || 0;
            resolve({ beforeY, afterY, h, closing: pane.classList.contains("sheet-out") });
          });
          return;
        }
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }));
    ok(reverseCheck.closing, "mid-entrance scrim tap starts exit");
    ok(reverseCheck.beforeY > reverseCheck.h * 0.1 && reverseCheck.beforeY < reverseCheck.h * 0.9, `caught sheet mid-entrance (${Math.round(reverseCheck.beforeY)}/${Math.round(reverseCheck.h)})`);
    ok(reverseCheck.afterY >= reverseCheck.beforeY - 4 && reverseCheck.afterY < reverseCheck.h, `sheet turned around without jumping (${Math.round(reverseCheck.beforeY)} -> ${Math.round(reverseCheck.afterY)})`);
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    // Slow-motion setting scales sheet durations 10x, and Reduce Motion fades over 150 ms while dragging still closes.
    await mobile.locator(".dock .field").click();
    await settled(mobile);
    const slowDur = await mobile.evaluate(() => {
      const pane = document.querySelector(".bot-pane");
      const normal = getComputedStyle(pane).transitionDuration;
      document.documentElement.classList.add("slow-motion");
      const slowEnter = getComputedStyle(pane).transitionDuration;
      pane.classList.add("sheet-out");
      const slowExit = getComputedStyle(pane).transitionDuration;
      pane.classList.remove("sheet-out");
      document.documentElement.classList.remove("slow-motion");
      return { normal, slowEnter, slowExit };
    });
    ok(slowDur.normal === "0.5s" && slowDur.slowEnter === "5s" && slowDur.slowExit === "3.5s", `slow-motion scales sheet durations 10x (${JSON.stringify(slowDur)})`);
    await mobile.keyboard.press("Escape");
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    await mobile.emulateMedia({ reducedMotion: "reduce" });
    await mobile.locator(".dock .field").click();
    await settled(mobile);
    const rmState = await mobile.evaluate(() => {
      const pane = document.querySelector(".bot-pane");
      const cs = getComputedStyle(pane);
      return { prop: cs.transitionProperty, dur: cs.transitionDuration, transform: cs.transform };
    });
    ok(rmState.prop === "opacity" && rmState.dur === "0.15s" && rmState.transform === "none", `Reduce Motion fades sheet over 150ms with no travel (${JSON.stringify(rmState)})`);
    await mobile.mouse.move(gx, gy);
    await mobile.mouse.down();
    await mobile.mouse.move(gx, gy + 260, { steps: 10 });
    await mobile.mouse.up();
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await settled(mobile);
    await mobile.emulateMedia({ reducedMotion: "no-preference" });
    // Open Agent settings from chat and confirm it renders and returns cleanly.
    await mobile.locator(".dock .field").click();
    await mobile.waitForSelector(".bot-pane .thread");
    await settled(mobile);
    await mobile.locator(".bot-head [aria-label='More']").click();
    await mobile.locator(".menu button", { hasText: "Agent settings" }).click();
    await mobile.waitForSelector(".bot-settings #bot-memory");
    await shot("phone-bot-settings.png");
    await mobile.locator("header.page-head .head-back-btn").click();
    await mobile.waitForSelector(".page-body .md-block");
  });

  await stage("phone: Home uses shared .home-v2, lead buttons, All N, no horizontal scroll, and hides New with no agents", async () => {
    await Promise.all([
      mobile.waitForResponse((r) => r.url().includes("/api/today") && r.ok()),
      mobile.locator("header.page-head .head-back-btn").click(),
    ]);
    await mobile.waitForSelector(".tabbar");
    await mobile.locator(".tabbar button", { hasText: "Home" }).click();
    await mobile.waitForSelector(".today.home-v2 h1.home-title");

    // Check 1 (no-agent rule): with no non-archived agent at all, button.tab-new is not drawn and four places share the bar.
    const noAgentBar = await mobile.evaluate(async () => {
      const s = await import("/web/state.ts");
      const origBots = s.store.get().bots;
      s.store.set({ bots: [] });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const btns = [...document.querySelectorAll(".tabbar button")];
      const names = btns.map((b) => b.getAttribute("aria-label") || b.textContent?.trim() || "");
      const hasNew = Boolean(document.querySelector(".tabbar button.tab-new"));
      s.store.set({ bots: origBots });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { count: btns.length, names: names.join(","), hasNew };
    });
    ok(!noAgentBar.hasNew && noAgentBar.count === 4 && noAgentBar.names === "Home,Team,Files,Search", `no-agent bar hides centre button (${JSON.stringify(noAgentBar)})`);

    // Check 2: Home's root is .home-v2, no retired blocks, lead buttons full card width and >= 48 px, All N opens Team, no sideways scroll.
    const homeCheck = await mobile.evaluate(async () => {
      const s = await import("/web/state.ts");
      const origToday = s.store.get().today;
      const needsHasLead = document.querySelectorAll(".home-v2 .home-needs .req-row.lead .req-actions.is-stack .btn").length >= 2;
      let injected = false;
      if (!needsHasLead && origToday) {
        injected = true;
        const firstBot = s.store.get().bots.find((b) => !b.archived);
        const clone = structuredClone(origToday);
        clone.needs_you = {
          asks: [
            {
              bot_id: firstBot?.id ?? "vault",
              bot: firstBot?.name ?? "Vault",
              thread_id: "phone-lead-probe",
              message_id: "phone-lead-msg",
              question: "Should I archive last month's notes?",
              answers: ["Yes, archive them", "Keep them here"],
            },
          ],
          waiting: [],
          replies: [],
          failures: [],
        };
        s.store.set({ today: clone });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      const rootV2 = Boolean(document.querySelector(".today.home-v2"));
      const retired = document.querySelectorAll(".stage, .more-asks, .working-now, .your-spaces, .capture").length;
      const card = document.querySelector(".home-v2 .home-needs");
      const cardRect = card?.getBoundingClientRect();
      const cardStyle = card ? getComputedStyle(card) : null;
      const cardInnerW = cardRect && cardStyle
        ? cardRect.width - parseFloat(cardStyle.paddingLeft) - parseFloat(cardStyle.paddingRight)
        : 0;
      const leadBtns = [...document.querySelectorAll(".home-v2 .home-needs .req-row.lead .req-actions.is-stack .btn")].map((b) => {
        const r = b.getBoundingClientRect();
        return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
      });
      const allBtnText = document.querySelector(".home-v2 .home-team-strip .strip-all-btn")?.textContent?.trim() ?? "";
      const nonArchivedCount = s.store.get().bots.filter((b) => !b.archived).length;
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      if (injected) {
        s.store.set({ today: origToday });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      return { rootV2, retired, cardInnerW: Math.round(cardInnerW * 10) / 10, leadBtns, allBtnText, nonArchivedCount, overflow };
    });
    ok(homeCheck.rootV2 && homeCheck.retired === 0, `phone Home is .home-v2 with no retired blocks (${JSON.stringify(homeCheck)})`);
    ok(
      homeCheck.leadBtns.length >= 2
      && homeCheck.leadBtns.every((b) => Math.abs(b.w - homeCheck.cardInnerW) <= 2 && b.h >= 48),
      `phone lead buttons match card inner width and >= 48 px (${JSON.stringify(homeCheck)})`,
    );
    ok(homeCheck.allBtnText === `All ${homeCheck.nonArchivedCount}`, `team strip All N label matches (${homeCheck.allBtnText} vs All ${homeCheck.nonArchivedCount})`);
    ok(!homeCheck.overflow, `phone Home has no horizontal overflow (${JSON.stringify(homeCheck)})`);
    await mobile.locator(".home-v2 .home-team-strip .strip-all-btn").click();
    await mobile.waitForSelector('#app[data-tab="agents"] .tree-pane .agent-row');
  });

  await stage("phone: Team tab chips, Needs you filter, flat list, and wide panel unchanged", async () => {
    await mobile.waitForSelector(".tree-pane .grp-filter .chip[data-filter='all']");
    const initialTeam = await mobile.evaluate(() => {
      const allChip = document.querySelector(".tree-pane .grp-filter .chip[data-filter='all']");
      const rows = document.querySelectorAll(".tree-pane .list-card > .agent-row").length;
      const secLabels = document.querySelectorAll(".tree-pane .list-card .sec-label").length;
      return {
        allPressed: allChip?.getAttribute("aria-pressed"),
        allText: allChip?.textContent?.trim(),
        rows,
        secLabels,
      };
    });
    ok(initialTeam.allPressed === "true" && initialTeam.allText === `All${initialTeam.rows}`, `All N pressed at start (${JSON.stringify(initialTeam)})`);
    ok(initialTeam.secLabels === 0, `no group labels in phone Team list (${initialTeam.secLabels})`);

    // Test "Needs you N" when 1 agent waits, toggling back to "All" on second tap, and hidden when 0 wait.
    const needsCheck = await mobile.evaluate(async () => {
      const s = await import("/web/state.ts");
      const origBots = s.store.get().bots;
      const withOneWaiting = origBots.map((b, i) => ({
        ...b,
        open_asks: i === 0 ? 1 : 0,
        state: "idle",
        needs_review: false,
        last_error: undefined,
      }));
      s.store.set({ bots: withOneWaiting });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const needsChip = document.querySelector(".tree-pane .grp-filter .chip[data-filter='needs']");
      const chipText = needsChip?.textContent?.trim() ?? "";
      needsChip?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const filteredRows = document.querySelectorAll(".tree-pane .list-card > .agent-row").length;
      const needsPressed = document.querySelector(".tree-pane .grp-filter .chip[data-filter='needs']")?.getAttribute("aria-pressed");
      // Second tap on pressed chip returns to "All".
      document.querySelector(".tree-pane .grp-filter .chip[data-filter='needs']")?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const restoredAllPressed = document.querySelector(".tree-pane .grp-filter .chip[data-filter='all']")?.getAttribute("aria-pressed");
      const restoredRows = document.querySelectorAll(".tree-pane .list-card > .agent-row").length;
      // With no waiting agents, "Needs you" chip is not drawn.
      const noneWaiting = origBots.map((b) => ({
        ...b,
        open_asks: 0,
        state: "idle",
        needs_review: false,
        last_error: undefined,
      }));
      s.store.set({ bots: noneWaiting });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const needsWhenZero = document.querySelectorAll(".tree-pane .grp-filter .chip[data-filter='needs']").length;
      s.store.set({ bots: origBots });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        chipText,
        filteredRows,
        needsPressed,
        restoredAllPressed,
        restoredRows,
        totalNonArchived: origBots.filter((b) => !b.archived).length,
        needsWhenZero,
      };
    });
    ok(needsCheck.chipText === "Needs you1" && needsCheck.filteredRows === 1 && needsCheck.needsPressed === "true", `Needs you filters to waiting agents (${JSON.stringify(needsCheck)})`);
    ok(needsCheck.restoredAllPressed === "true" && needsCheck.restoredRows === needsCheck.totalNonArchived, `second tap returns to All (${JSON.stringify(needsCheck)})`);
    ok(needsCheck.needsWhenZero === 0, `Needs you chip hidden when 0 wait (${needsCheck.needsWhenZero})`);

    // Wide desktop team panel keeps group labels and neither "All" nor "Needs you" chip.
    await page.goto(`${baseUrl}/#/today`);
    await page.waitForSelector(".app-rail .ar-toggle");
    if (!(await page.evaluate(() => document.querySelector("#app").classList.contains("panel-pinned") || document.querySelector("#app").classList.contains("panel-peek")))) {
      await page.locator(".app-rail .ar-toggle").click();
      await page.waitForSelector("#app.panel-peek .tree-pane");
    }
    await page.locator(".side-switch button", { hasText: "Agents" }).click();
    await page.waitForSelector(".tree-pane .agent-row");
    const desktopTeam = await page.evaluate(() => ({
      secLabels: document.querySelectorAll(".tree-pane .list-card .sec-label").length,
      allChip: document.querySelectorAll(".tree-pane .grp-filter .chip[data-filter='all']").length,
      needsChip: document.querySelectorAll(".tree-pane .grp-filter .chip[data-filter='needs']").length,
    }));
    ok(desktopTeam.secLabels > 0 && desktopTeam.allChip === 0 && desktopTeam.needsChip === 0, `wide team panel keeps group labels and no All/Needs chips (${JSON.stringify(desktopTeam)})`);
  });

  await stage("phone: New sheet opens from Home/Team/Files, Save as note, Ask another agent, draft & failure recovery, 4 closes, keyboard & compact form", async () => {
    // Check 4a: opens from Team, Files, and Home with focus in textarea, font >= 16 px, buttons disabled when empty, Enter makes newline.
    for (const tabName of ["Team", "Files", "Home"]) {
      await mobile.locator(".tabbar button", { hasText: tabName }).click();
      await mobile.locator(".tabbar button.tab-new").click();
      await mobile.waitForSelector(".new-sheet .new-sheet-input");
      const openState = await mobile.evaluate(() => {
        const ta = document.querySelector(".new-sheet-input");
        const save = document.querySelector(".new-save-btn");
        const ask = document.querySelector(".new-ask-btn");
        return {
          focused: document.activeElement === ta,
          fontSize: parseFloat(getComputedStyle(ta).fontSize),
          saveDisabled: save?.disabled,
          askDisabled: ask?.disabled,
        };
      });
      ok(openState.focused && openState.fontSize >= 16 && openState.saveDisabled && openState.askDisabled, `New sheet open state from ${tabName} (${JSON.stringify(openState)})`);
      if (tabName !== "Home") {
        await mobile.keyboard.press("Escape");
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
      }
    }

    // Enter makes a newline and never sends.
    await mobile.fill(".new-sheet-input", "Line one");
    await mobile.locator(".new-sheet-input").press("Enter");
    await mobile.keyboard.type("Line two");
    ok((await mobile.locator(".new-sheet-input").inputValue()) === "Line one\nLine two", "Return makes a newline and never sends");
    ok((await mobile.locator(".new-sheet").count()) === 1, "sheet stays open after Return");

    // Check 4b: Save as note with Vault chosen -> toast "Sent to Vault to file", route unchanged, Open opens Vault chat.
    await mobile.fill(".new-sheet-input", "Check phone capture flow");
    await mobile.locator(".new-save-btn").click();
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await mobile.waitForSelector(".toast:not(.out) >> text=Sent to Vault to file", { timeout: 10000 });
    const afterSave = await mobile.evaluate(() => ({
      screen: document.querySelector("#app")?.dataset.screen,
      tab: document.querySelector("#app")?.dataset.tab,
    }));
    ok(afterSave.screen === "root" && afterSave.tab === "home", `Save as note stays on current screen (${JSON.stringify(afterSave)})`);
    await mobile.locator(".toast:not(.out) button", { hasText: "Open" }).click();
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "chat", null, { timeout: 5000 });
    await mobile.waitForFunction(() => document.querySelector(".bot-pane .bot-id .name")?.textContent?.includes("Vault"));
    await mobile.waitForSelector(".msg.mine .bubble >> text=Capture this as a note: Check phone capture flow", { timeout: 10000 });
    await mobile.waitForSelector(".msg .bot-text >> text=Demo mode", { timeout: 15000 });
    await mobile.locator(".bot-head [aria-label='Back']").click();
    await mobile.waitForSelector(".tabbar");

    // Check 4c: Ask with another agent chosen -> button label follows chosen agent, opens that agent's chat in a new conversation.
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet .new-to-opt");
    await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
    ok((await mobile.locator(".new-ask-btn").textContent()) === "Ask Health", "Ask button label follows chosen agent");
    await mobile.fill(".new-sheet-input", "How is my sleep trend?");
    await mobile.locator(".new-ask-btn").click();
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "chat", null, { timeout: 5000 });
    await mobile.waitForFunction(() => document.querySelector(".bot-pane .bot-id .name")?.textContent?.includes("Health"));
    await mobile.waitForSelector(".msg.mine .bubble >> text=How is my sleep trend?", { timeout: 10000 });
    await mobile.locator(".bot-head [aria-label='Back']").click();
    await mobile.waitForSelector(".tabbar");

    // Check 5: Draft persists across veil close, and failed send reopens sheet with text and chosen agent.
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet .new-sheet-input");
    await settled(mobile);
    await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
    await mobile.fill(".new-sheet-input", "Keep this unsent draft");
    await mobile.locator(".new-sheet-scrim").click({ position: { x: 20, y: 20 } });
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await settled(mobile);
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet .new-sheet-input");
    const restoredDraft = await mobile.evaluate(() => ({
      text: document.querySelector(".new-sheet-input")?.value,
      chosen: document.querySelector('.new-to-opt[aria-checked="true"]')?.textContent?.trim(),
    }));
    ok(restoredDraft.text === "Keep this unsent draft" && restoredDraft.chosen === "Health", `draft persisted across veil close (${JSON.stringify(restoredDraft)})`);

    // Simulate send failure -> sheet reopens with text and chosen agent.
    let failOnce = true;
    const failRoute = async (route) => {
      if (failOnce && route.request().method() === "POST") {
        failOnce = false;
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated send failure" }) });
        return;
      }
      await route.continue();
    };
    probing = true;
    try {
      await mobile.route(/\/api\/bots\/[^/]+\/messages$/, failRoute);
      await mobile.locator(".new-save-btn").click();
      await mobile.waitForSelector(".toast.error:not(.out)", { timeout: 5000 });
      await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
    } finally {
      await mobile.unroute(/\/api\/bots\/[^/]+\/messages$/, failRoute);
      probing = false;
    }
    const afterFail = await mobile.evaluate(() => ({
      text: document.querySelector(".new-sheet-input")?.value,
      chosen: document.querySelector('.new-to-opt[aria-checked="true"]')?.textContent?.trim(),
    }));
    ok(afterFail.text === "Keep this unsent draft" && afterFail.chosen === "Health", `failed send reopened sheet with text and agent (${JSON.stringify(afterFail)})`);
    await mobile.fill(".new-sheet-input", "");
    await settled(mobile);
    await mobile.locator(".new-sheet-close").click();
    await mobile.waitForSelector(".new-sheet", { state: "detached" });

    // Check 5b (L5a-fix-1 point 1): failed sends never wipe text held by an open or closed sheet (C14.4).
    const heldFails = [];
    let passThroughFails = false;
    const holdFailRoute = async (route) => {
      if (route.request().method() !== "POST" || passThroughFails) return route.continue();
      await new Promise((resolve) => {
        heldFails.push(() => {
          route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated send failure" }) }).then(resolve, resolve);
        });
      });
    };
    const openNew = async () => {
      await mobile.locator(".tabbar button.tab-new").click();
      await mobile.waitForSelector(".new-sheet .new-sheet-input");
      await settled(mobile);
    };
    const closeNewByVeil = async () => {
      await mobile.locator(".new-sheet-scrim").click({ position: { x: 20, y: 120 } });
      await mobile.waitForSelector(".new-sheet", { state: "detached" });
      await settled(mobile);
    };
    const clearAndCloseNew = async () => {
      if (!(await mobile.locator(".new-sheet").count()) && await mobile.locator(".tabbar button.tab-new .tab-dot").count()) {
        await openNew();
      }
      if (await mobile.locator(".new-sheet").count()) {
        if (await mobile.locator(".new-sheet .new-unsent .new-unsent-btn").count()) {
          await mobile.locator(".new-sheet .new-unsent .new-unsent-btn").click();
          await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        }
        await mobile.fill(".new-sheet-input", "");
        await closeNewByVeil();
      }
    };
    const dismissErrorToasts = async () => {
      await mobile.evaluate(() => {
        for (const t of document.querySelectorAll(".toast")) t.remove();
      });
    };
    probing = true;
    try {
      await mobile.route(/\/api\/bots\/[^/]+\/messages$/, holdFailRoute);
      const failurePreservationRows = [
        { name: "closed sheet holding B", leaveOpen: false, draftB: "Draft B while closed", draftAgent: "Career", expectOpen: false, expectPutBack: true },
        { name: "open sheet holding B", leaveOpen: true, draftB: "Draft B while open", draftAgent: "Career", expectOpen: true, expectPutBack: true },
        { name: "empty open sheet", leaveOpen: true, draftB: "", draftAgent: "Career", expectOpen: true, expectPutBack: false },
      ];
      for (const row of failurePreservationRows) {
        await dismissErrorToasts();
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", "Message A fails");
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: row.draftAgent }).click();
        await mobile.fill(".new-sheet-input", row.draftB);
        if (!row.leaveOpen) await closeNewByVeil();
        ok(heldFails.length === 1, `${row.name}: expected 1 held send, got ${heldFails.length}`);
        heldFails.shift()();
        await mobile.waitForSelector(".toast.error:not(.out)", { timeout: 5000 });
        if (row.expectOpen) {
          await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
        } else {
          await mobile.waitForTimeout(150);
        }
        const snap = await mobile.evaluate(() => ({
          open: Boolean(document.querySelector(".new-sheet")),
          text: document.querySelector(".new-sheet-input")?.value ?? null,
          agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? null,
          hasPutBack: Boolean([...document.querySelectorAll(".toast.error:not(.out) button")].find((b) => b.textContent?.trim() === "Put it back")),
        }));
        ok(
          snap.open === row.expectOpen && snap.hasPutBack === row.expectPutBack,
          `${row.name}: unexpected state after failure (${JSON.stringify(snap)})`,
        );
        if (!snap.open) await openNew();
        const checkAfter = await mobile.evaluate(() => ({
          text: document.querySelector(".new-sheet-input")?.value ?? null,
          agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? null,
        }));
        const expectedText = row.draftB ? row.draftB : "Message A fails";
        const expectedAgent = row.draftB ? row.draftAgent : "Health";
        ok(
          checkAfter.text === expectedText && checkAfter.agent === expectedAgent,
          `${row.name}: expected (${expectedText}, ${expectedAgent}), got ${JSON.stringify(checkAfter)}`,
        );
        await clearAndCloseNew();
      }

      // Two consecutive sends failing with no text in between: A reopens, then B preserves A and offers Put it back.
      await dismissErrorToasts();
      await openNew();
      await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
      await mobile.fill(".new-sheet-input", "First failed A");
      await mobile.locator(".new-save-btn").click();
      await mobile.waitForSelector(".new-sheet", { state: "detached" });
      await openNew();
      await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
      await mobile.fill(".new-sheet-input", "Second failed B");
      await mobile.locator(".new-save-btn").click();
      await mobile.waitForSelector(".new-sheet", { state: "detached" });
      ok(heldFails.length === 2, `two consecutive sends held (${heldFails.length})`);
      heldFails.shift()();
      await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
      await dismissErrorToasts();
      heldFails.shift()();
      await mobile.waitForSelector(".toast.error:not(.out)", { timeout: 5000 });
      const twoFail = await mobile.evaluate(() => ({
        text: document.querySelector(".new-sheet-input")?.value ?? null,
        agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? null,
        hasPutBack: Boolean([...document.querySelectorAll(".toast.error:not(.out) button")].find((b) => b.textContent?.trim() === "Put it back")),
      }));
      ok(
        twoFail.text === "First failed A" && twoFail.agent === "Health" && twoFail.hasPutBack,
        `second failure must preserve first restored text and offer Put it back (${JSON.stringify(twoFail)})`,
      );
      // Check 5c (L5a-fix-1 point 2): table of Put it back and whitespace-preservation cases (C14.4).
      const putBackTable = [
        {
          name: "empty closed sheet restores raw untrimmed text and failed agent",
          sends: [{ agent: "Health", text: "  A lead\nmid\ntrail  \n" }],
          afterSend: { open: false, agent: null, text: null },
          clearBeforePutBack: false,
          expectToastPutBack: false,
          expectedText: "  A lead\nmid\ntrail  \n",
          expectedAgent: "Health",
        },
        {
          name: "closed sheet holding B keeps B and Put it back appends A after empty line with B agent",
          sends: [{ agent: "Health", text: "  A failed  \n" }],
          afterSend: { open: false, agent: "Career", text: "  B closed draft  " },
          clearBeforePutBack: false,
          expectToastPutBack: true,
          expectedText: "  B closed draft  \n\n  A failed  \n",
          expectedAgent: "Career",
        },
        {
          name: "open sheet holding D keeps D and Put it back appends A after empty line with D agent",
          sends: [{ agent: "Health", text: "\n  A open fail " }],
          afterSend: { open: true, agent: "Career", text: "D open draft" },
          clearBeforePutBack: false,
          expectToastPutBack: true,
          expectedText: "D open draft\n\n\n  A open fail ",
          expectedAgent: "Career",
        },
        {
          name: "Put it back after clearing draft D restores A and chooses A agent again",
          sends: [{ agent: "Health", text: "  A restored empty  " }],
          afterSend: { open: true, agent: "Career", text: "Temp D" },
          clearBeforePutBack: true,
          expectToastPutBack: true,
          expectedText: "  A restored empty  ",
          expectedAgent: "Health",
        },
        {
          name: "two sends fail back to back with no text in between -> A opens, B Put it back appends under A",
          sends: [
            { agent: "Health", text: "  A one  " },
            { agent: "Career", text: "  B two \n" },
          ],
          afterSend: { open: false, agent: null, text: null },
          clearBeforePutBack: false,
          expectToastPutBack: true,
          expectedText: "  A one  \n\n  B two \n",
          expectedAgent: "Health",
        },
        {
          name: "two sends fail back to back with open draft C -> Put it back appends both A and B under C",
          sends: [
            { agent: "Health", text: "A first" },
            { agent: "Career", text: "B second" },
          ],
          afterSend: { open: true, agent: "Finances", text: "C open" },
          clearBeforePutBack: false,
          expectToastPutBack: true,
          expectedText: "C open\n\nA first\n\nB second",
          expectedAgent: "Finances",
        },
        {
          name: "two sends fail back to back with closed draft C -> Put it back opens with C, A and B",
          sends: [
            { agent: "Health", text: "  A one" },
            { agent: "Career", text: "B two  " },
          ],
          afterSend: { open: false, agent: "Finances", text: "C closed" },
          clearBeforePutBack: false,
          expectToastPutBack: true,
          expectedText: "C closed\n\n  A one\n\nB two  ",
          expectedAgent: "Finances",
        },
      ];
      for (const row of putBackTable) {
        await dismissErrorToasts();
        await clearAndCloseNew();
        for (const send of row.sends) {
          await openNew();
          await mobile.locator(".new-to .new-to-opt", { hasText: send.agent }).click();
          await mobile.fill(".new-sheet-input", send.text);
          await mobile.locator(".new-save-btn").click();
          await mobile.waitForSelector(".new-sheet", { state: "detached" });
        }
        if (row.afterSend.text !== null) {
          await openNew();
          if (row.afterSend.agent) {
            await mobile.locator(".new-to .new-to-opt", { hasText: row.afterSend.agent }).click();
          }
          await mobile.fill(".new-sheet-input", row.afterSend.text);
          if (!row.afterSend.open) await closeNewByVeil();
        }
        ok(heldFails.length === row.sends.length, `${row.name}: expected ${row.sends.length} held sends, got ${heldFails.length}`);
        for (let i = 0; i < row.sends.length; i++) {
          await mobile.evaluate(() => {
            for (const t of document.querySelectorAll(".toast")) t.dataset.seen = "1";
          });
          heldFails.shift()();
          await mobile.waitForSelector(".toast.error:not(.out):not([data-seen])", { timeout: 5000 });
        }
        if (row.clearBeforePutBack) {
          await mobile.fill(".new-sheet-input", "");
        }
        if (row.expectToastPutBack) {
          const putBackBtn = mobile.locator(".toast.error:not(.out) button", { hasText: "Put it back" });
          ok((await putBackBtn.count()) === 1, `${row.name}: expected Put it back toast button`);
          await putBackBtn.click();
          await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
          await settled(mobile);
        } else {
          await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
        }
        const got = await mobile.evaluate(() => {
          const ta = document.querySelector(".new-sheet-input");
          return {
            text: ta?.value ?? null,
            agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? null,
            focused: document.activeElement === ta,
            caretAtEnd: Boolean(ta && ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length),
          };
        });
        ok(
          got.text === row.expectedText && got.agent === row.expectedAgent && got.focused && got.caretAtEnd,
          `${row.name}: expected (${JSON.stringify(row.expectedText)}, ${row.expectedAgent}, caret at end), got ${JSON.stringify(got)}`,
        );
        await clearAndCloseNew();
      }

      // Check 5d (L5a-fix-2 point 1): persistent unsent list, div.new-unsent row, button.tab-new dot,
      // Cells 8, 8b and 9, survival across toasts/sends/reopen/clear, 3 failures in order, no caret shift.
      {
        // 5d-1: Cell 8b + 10 s after failure (toast leaves by itself), row appears without moving caret/text, dot & reader name.
        await dismissErrorToasts();
        await clearAndCloseNew();
        const unsentA = "  A kept past toast  \n";
        const draftB = "Draft line 1\nDraft line 2";
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", unsentA);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });

        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
        await mobile.fill(".new-sheet-input", draftB);
        await mobile.evaluate(() => {
          const ta = document.querySelector(".new-sheet-input");
          ta.focus({ preventScroll: true });
          ta.setSelectionRange(7, 7);
        });
        ok(heldFails.length === 1, `5d-1: expected 1 held fail, got ${heldFails.length}`);
        heldFails.shift()();
        await mobile.waitForSelector(".new-sheet .new-unsent .new-unsent-btn", { timeout: 5000 });
        const rowCheck = await mobile.evaluate(() => {
          const ta = document.querySelector(".new-sheet-input");
          const row = document.querySelector(".new-unsent");
          const btn = row?.querySelector("button");
          const rr = row?.getBoundingClientRect();
          const tr = ta?.getBoundingClientRect();
          const br = btn?.getBoundingClientRect();
          const tabBtn = document.querySelector(".tabbar button.tab-new");
          return {
            text: ta?.value ?? null,
            selStart: ta?.selectionStart ?? -1,
            selEnd: ta?.selectionEnd ?? -1,
            focusedTa: document.activeElement === ta,
            role: row?.getAttribute("role") ?? null,
            rowText: row?.querySelector(".new-unsent-text")?.textContent?.trim() ?? "",
            btnText: btn?.textContent?.trim() ?? "",
            btnW: br?.width ?? 0,
            btnH: br?.height ?? 0,
            aboveTa: Boolean(rr && tr && rr.bottom <= tr.top + 1),
            tabLabel: tabBtn?.getAttribute("aria-label") ?? "",
            tabHasDot: Boolean(tabBtn?.querySelector(".tab-dot")),
          };
        });
        ok(
          rowCheck.text === draftB
          && rowCheck.selStart === 7 && rowCheck.selEnd === 7 && rowCheck.focusedTa
          && rowCheck.role === "status"
          && rowCheck.rowText === "1 message was not sent"
          && rowCheck.btnText === "Put it back"
          && rowCheck.btnW >= 43.95 && rowCheck.btnH >= 43.95
          && rowCheck.aboveTa
          && rowCheck.tabLabel === "New, 1 not sent" && rowCheck.tabHasDot,
          `5d-1 unsent row / caret / dot mismatch (${JSON.stringify(rowCheck)})`,
        );

        await closeNewByVeil();
        await mobile.waitForTimeout(10_000);
        const after10s = await mobile.evaluate(() => {
          const tabBtn = document.querySelector(".tabbar button.tab-new");
          const dot = tabBtn?.querySelector(".tab-dot");
          const br = tabBtn?.getBoundingClientRect();
          const dr = dot?.getBoundingClientRect();
          return {
            liveToasts: document.querySelectorAll(".toast:not(.out)").length,
            tabLabel: tabBtn?.getAttribute("aria-label") ?? "",
            dotVisible: Boolean(dot && dr && dr.width >= 8 && dr.height >= 8),
            dotInside: Boolean(br && dr && dr.left >= br.left - 1 && dr.right <= br.right + 1 && dr.top >= br.top - 1 && dr.bottom <= br.bottom + 1),
          };
        });
        ok(
          after10s.liveToasts === 0 && after10s.tabLabel === "New, 1 not sent" && after10s.dotVisible && after10s.dotInside,
          `5d-1 after 10 s toast expiry dot/label invalid (${JSON.stringify(after10s)})`,
        );
        await openNew();
        const rowStillThere = await mobile.evaluate(() => ({
          rowText: document.querySelector(".new-unsent .new-unsent-text")?.textContent?.trim() ?? "",
          text: document.querySelector(".new-sheet-input")?.value ?? "",
        }));
        ok(
          rowStillThere.rowText === "1 message was not sent" && rowStillThere.text === draftB,
          `5d-1 row missing after 10 s (${JSON.stringify(rowStillThere)})`,
        );
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        const afterPutBack10s = await mobile.evaluate(() => ({
          text: document.querySelector(".new-sheet-input")?.value ?? "",
          agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? "",
          tabLabel: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
          tabHasDot: Boolean(document.querySelector(".tabbar button.tab-new .tab-dot")),
        }));
        ok(
          afterPutBack10s.text === `${draftB}\n\n${unsentA}`
          && afterPutBack10s.agent === "Career"
          && afterPutBack10s.tabLabel === "New" && !afterPutBack10s.tabHasDot,
          `5d-1 Put it back after 10 s failed (${JSON.stringify(afterPutBack10s)})`,
        );
        await clearAndCloseNew();

        // 5d-2: Cell 8 — second failure AFTER first Put-it-back toast left by itself keeps both A and C, stale toast tap adds nothing.
        await dismissErrorToasts();
        const c8A = "  A cell 8  ";
        const c8C = "\tC cell 8 ";
        const c8B = "B cell 8";
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", c8A);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Vault" }).click();
        await mobile.fill(".new-sheet-input", c8C);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
        await mobile.fill(".new-sheet-input", c8B);
        await closeNewByVeil();
        ok(heldFails.length === 2, `5d-2: expected 2 held fails, got ${heldFails.length}`);
        heldFails.shift()();
        await mobile.waitForSelector(".toast.error:not(.out) button", { timeout: 5000 });
        await mobile.waitForFunction(() => document.querySelectorAll(".toast:not(.out)").length === 0, null, { timeout: 12000 });
        heldFails.shift()();
        await mobile.waitForSelector(".toast.error:not(.out) button", { timeout: 5000 });
        await openNew();
        const c8Row = await mobile.evaluate(() => ({
          rowText: document.querySelector(".new-unsent .new-unsent-text")?.textContent?.trim() ?? "",
          tabLabel: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
        }));
        ok(
          c8Row.rowText === "2 messages were not sent" && c8Row.tabLabel === "New, 2 not sent",
          `5d-2 Cell 8 did not keep A after toast left (${JSON.stringify(c8Row)})`,
        );
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        // Tap old toast's Put it back button if still visible -> must add nothing.
        const staleToastBtn = mobile.locator(".toast.error:not(.out) button", { hasText: "Put it back" });
        if (await staleToastBtn.count()) {
          await staleToastBtn.click();
          await mobile.waitForTimeout(100);
        }
        const c8Got = await mobile.evaluate(() => ({
          text: document.querySelector(".new-sheet-input")?.value ?? "",
          agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? "",
        }));
        ok(
          c8Got.text === `${c8B}\n\n${c8A}\n\n${c8C}` && c8Got.agent === "Career",
          `5d-2 Cell 8 put back or stale-toast idempotency failed (${JSON.stringify(c8Got)})`,
        );
        await clearAndCloseNew();

        // 5d-3: Cell 9 + survival across other toast, successful send, close/open, clearing textarea, later failed send.
        await dismissErrorToasts();
        const c9A = "  A cell 9  ";
        const c9C = "C later fail";
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", c9A);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
        await mobile.fill(".new-sheet-input", "B succeeds");
        heldFails.shift()();
        await mobile.waitForSelector(".new-sheet .new-unsent", { timeout: 5000 });
        // Another toast replaces error toast.
        await mobile.evaluate(() => import("/web/state.ts").then((st) => st.toast("Other notice")));
        await mobile.waitForSelector(".toast:not(.out) >> text=Other notice", { timeout: 5000 });
        ok(
          (await mobile.locator(".new-unsent .new-unsent-text").textContent())?.trim() === "1 message was not sent",
          "5d-3: another toast must not drop unsent list",
        );
        // Cell 9: later send B succeeds -> "Sent to Career to file" replaces toast, A stays on unsent list.
        passThroughFails = true;
        try {
          await mobile.locator(".new-save-btn").click();
          await mobile.waitForSelector(".new-sheet", { state: "detached" });
          await mobile.waitForSelector(".toast:not(.out) >> text=Sent to Career to file", { timeout: 10000 });
        } finally {
          passThroughFails = false;
        }
        const afterSuccess = await mobile.evaluate(() => ({
          tabLabel: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
          tabHasDot: Boolean(document.querySelector(".tabbar button.tab-new .tab-dot")),
        }));
        ok(
          afterSuccess.tabLabel === "New, 1 not sent" && afterSuccess.tabHasDot,
          `5d-3 Cell 9: successful send cleared unsent list (${JSON.stringify(afterSuccess)})`,
        );
        // Open, close, reopen, type and clear textarea -> A stays on list once.
        await openNew();
        ok((await mobile.locator(".new-unsent .new-unsent-text").textContent())?.trim() === "1 message was not sent", "5d-3: row present after Cell 9 send");
        await closeNewByVeil();
        await openNew();
        await mobile.fill(".new-sheet-input", "Temporary text");
        await mobile.fill(".new-sheet-input", "");
        ok((await mobile.locator(".new-unsent .new-unsent-text").textContent())?.trim() === "1 message was not sent", "5d-3: row survives close/open and clearing textarea");
        // Later send fails while D held -> both A and C on list once each.
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", c9C);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Vault" }).click();
        await mobile.fill(".new-sheet-input", "D held");
        heldFails.shift()();
        await mobile.waitForFunction(
          () => document.querySelector(".new-unsent .new-unsent-text")?.textContent?.trim() === "2 messages were not sent",
          null,
          { timeout: 5000 },
        );
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        const c9Got = await mobile.evaluate(() => ({
          text: document.querySelector(".new-sheet-input")?.value ?? "",
          tabLabel: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
          tabHasDot: Boolean(document.querySelector(".tabbar button.tab-new .tab-dot")),
        }));
        ok(
          c9Got.text === `D held\n\n${c9A}\n\n${c9C}` && c9Got.tabLabel === "New" && !c9Got.tabHasDot,
          `5d-3 survival Put it back mismatch (${JSON.stringify(c9Got)})`,
        );
        await clearAndCloseNew();

        // 5d-4: Three failures with text held -> "3 messages were not sent", put back in order each after one empty line.
        await dismissErrorToasts();
        for (const [agent, txt] of [["Health", "First fail 1"], ["Career", "Second fail 2"], ["Finances", "Third fail 3"]]) {
          await openNew();
          await mobile.locator(".new-to .new-to-opt", { hasText: agent }).click();
          await mobile.fill(".new-sheet-input", txt);
          await mobile.locator(".new-save-btn").click();
          await mobile.waitForSelector(".new-sheet", { state: "detached" });
        }
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Vault" }).click();
        await mobile.fill(".new-sheet-input", "Held base");
        await closeNewByVeil();
        ok(heldFails.length === 3, `5d-4: expected 3 held fails, got ${heldFails.length}`);
        for (let i = 0; i < 3; i++) {
          await mobile.evaluate(() => {
            for (const t of document.querySelectorAll(".toast")) t.dataset.seen = "1";
          });
          heldFails.shift()();
          await mobile.waitForSelector(".toast.error:not(.out):not([data-seen])", { timeout: 5000 });
        }
        const threeDot = await mobile.evaluate(() => ({
          tabLabel: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
          tabHasDot: Boolean(document.querySelector(".tabbar button.tab-new .tab-dot")),
        }));
        ok(threeDot.tabLabel === "New, 3 not sent" && threeDot.tabHasDot, `5d-4 3-failure dot mismatch (${JSON.stringify(threeDot)})`);
        await openNew();
        ok((await mobile.locator(".new-unsent .new-unsent-text").textContent())?.trim() === "3 messages were not sent", "5d-4: row must say 3 messages were not sent");
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        const threeGot = await mobile.evaluate(() => document.querySelector(".new-sheet-input")?.value ?? "");
        ok(
          threeGot === "Held base\n\nFirst fail 1\n\nSecond fail 2\n\nThird fail 3",
          `5d-4 3-failure Put it back order mismatch (${JSON.stringify(threeGot)})`,
        );
        await clearAndCloseNew();
      }

      // Check 5e (L5a-fix-2 point 2, Cell 13): no stale text comes back unannounced under a later
      // unrelated failure or another "Put it back" toast; the row counts every text that will return.
      {
        // 5e-1: Exact Cell 13 (probe-fail.mjs): A fails while B held, toast expires naturally, B cleared,
        // unrelated command-bar "Put it back" toast is live, D fails with empty sheet -> sheet reopens with D,
        // row visibly announces 1 unsent message (A), and Put it back returns only that announced text.
        await dismissErrorToasts();
        await clearAndCloseNew();
        const staleA = "  A stale cell 13  ";
        const laterD = "D later empty";
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", staleA);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
        await mobile.fill(".new-sheet-input", "B cleared later");
        await closeNewByVeil();
        heldFails.shift()();
        await mobile.waitForSelector(".toast.error:not(.out) button", { timeout: 5000 });
        await mobile.waitForFunction(() => document.querySelectorAll(".toast:not(.out)").length === 0, null, { timeout: 12000 });
        ok(
          await mobile.evaluate(() => {
            const btn = document.querySelector(".tabbar button.tab-new");
            return Boolean(btn?.querySelector(".tab-dot") && btn.getAttribute("aria-label") === "New, 1 not sent");
          }),
          "5e-1 Cell 13: dot must still announce A after toast expired",
        );
        await openNew();
        ok(
          (await mobile.locator(".new-unsent .new-unsent-text").textContent())?.trim() === "1 message was not sent",
          "5e-1 Cell 13: row must visibly announce A before B is cleared",
        );
        await mobile.fill(".new-sheet-input", "");
        await closeNewByVeil();
        await mobile.evaluate(() => import("/web/state.ts").then((st) => st.toast("bar send failed", { error: true, action: { label: "Put it back", run() {} } })));
        await mobile.waitForSelector(".toast.error:not(.out) >> text=bar send failed", { timeout: 5000 });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
        await mobile.fill(".new-sheet-input", laterD);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        heldFails.shift()();
        await mobile.waitForSelector(".new-sheet .new-unsent .new-unsent-btn", { timeout: 5000 });
        const afterD = await mobile.evaluate(() => ({
          text: document.querySelector(".new-sheet-input")?.value ?? "",
          rowText: document.querySelector(".new-unsent .new-unsent-text")?.textContent?.trim() ?? "",
          toastPutBack: Boolean([...document.querySelectorAll(".toast.error:not(.out) button")].find((b) => b.textContent?.trim() === "Put it back")),
        }));
        ok(
          afterD.text === laterD && afterD.rowText === "1 message was not sent" && afterD.toastPutBack,
          `5e-1 Cell 13 after D failed mismatch (${JSON.stringify(afterD)})`,
        );
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        const restored13a = await mobile.evaluate(() => document.querySelector(".new-sheet-input")?.value ?? "");
        ok(
          restored13a === `${laterD}\n\n${staleA}`,
          `5e-1 Cell 13 returned unannounced or wrong text (${JSON.stringify(restored13a)})`,
        );
        await clearAndCloseNew();

        // 5e-2: Cell 13 with draft held when D fails under an unrelated "Put it back" toast ->
        // the row counts both texts ("2 messages were not sent") and Put it back returns exactly those two.
        await dismissErrorToasts();
        const staleFirst = "  A stale first  ";
        const laterSecond = "D second fail";
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
        await mobile.fill(".new-sheet-input", staleFirst);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
        await mobile.fill(".new-sheet-input", "B initial");
        await closeNewByVeil();
        heldFails.shift()();
        await mobile.waitForSelector(".toast.error:not(.out) button", { timeout: 5000 });
        await mobile.evaluate(() => import("/web/state.ts").then((st) => st.toast("bar send failed", { error: true, action: { label: "Put it back", run() {} } })));
        await mobile.waitForSelector(".toast.error:not(.out) >> text=bar send failed", { timeout: 5000 });
        await openNew();
        await mobile.fill(".new-sheet-input", laterSecond);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await openNew();
        await mobile.locator(".new-to .new-to-opt", { hasText: "Vault" }).click();
        await mobile.fill(".new-sheet-input", "E held draft");
        heldFails.shift()();
        await mobile.waitForFunction(
          () => document.querySelector(".new-unsent .new-unsent-text")?.textContent?.trim() === "2 messages were not sent",
          null,
          { timeout: 5000 },
        );
        const bothAnnounced = await mobile.evaluate(() => ({
          rowText: document.querySelector(".new-unsent .new-unsent-text")?.textContent?.trim() ?? "",
          tabLabel: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
        }));
        ok(
          bothAnnounced.rowText === "2 messages were not sent" && bothAnnounced.tabLabel === "New, 2 not sent",
          `5e-2 Cell 13 row must count both texts (${JSON.stringify(bothAnnounced)})`,
        );
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        const restored13b = await mobile.evaluate(() => document.querySelector(".new-sheet-input")?.value ?? "");
        ok(
          restored13b === `E held draft\n\n${staleFirst}\n\n${laterSecond}`,
          `5e-2 Cell 13 must return exactly the two announced texts (${JSON.stringify(restored13b)})`,
        );
        await clearAndCloseNew();
      }

      // Check 5f (L5a-fix-2 point 3, Cell 4 open and closed): a sheet holding only spaces and line breaks
      // holds no text — failure reopens with A and A's agent, and Put it back on such a sheet gives A and A's agent,
      // while preserving A's own leading and trailing spaces verbatim.
      {
        const rawA = "  A cell 4 spaces\n  kept  \n";
        for (const [label, leaveOpen, wsDraft] of [
          ["closed spaces", false, "   "],
          ["open spaces and newlines", true, "  \n \n  "],
        ]) {
          await dismissErrorToasts();
          await clearAndCloseNew();
          // 1. Failure while sheet holds only spaces/newlines -> opens with A and A's agent (Health), no unsent row.
          await openNew();
          await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
          await mobile.fill(".new-sheet-input", rawA);
          await mobile.locator(".new-save-btn").click();
          await mobile.waitForSelector(".new-sheet", { state: "detached" });
          await openNew();
          await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
          await mobile.fill(".new-sheet-input", wsDraft);
          if (!leaveOpen) await closeNewByVeil();
          heldFails.shift()();
          await mobile.waitForSelector(".toast.error:not(.out)", { timeout: 5000 });
          await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
          await mobile.waitForFunction(
            (expected) => document.querySelector(".new-sheet-input")?.value === expected,
            rawA,
            { timeout: 5000 },
          );
          const reopened = await mobile.evaluate(() => ({
            text: document.querySelector(".new-sheet-input")?.value ?? "",
            agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? "",
            hasUnsentRow: Boolean(document.querySelector(".new-unsent")),
            hasPutBackToast: Boolean([...document.querySelectorAll(".toast.error:not(.out) button")].find((b) => b.textContent?.trim() === "Put it back")),
          }));
          ok(
            reopened.text === rawA && reopened.agent === "Health" && !reopened.hasUnsentRow && !reopened.hasPutBackToast,
            `5f Cell 4 (${label}) failure should reopen with A and Health (${JSON.stringify(reopened)})`,
          );
          await clearAndCloseNew();

          // 2. Put it back onto a sheet that holds only spaces/newlines -> gives A and A's agent (Health), not spaces + blank line.
          await dismissErrorToasts();
          await openNew();
          await mobile.locator(".new-to .new-to-opt", { hasText: "Health" }).click();
          await mobile.fill(".new-sheet-input", rawA);
          await mobile.locator(".new-save-btn").click();
          await mobile.waitForSelector(".new-sheet", { state: "detached" });
          await openNew();
          await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
          await mobile.fill(".new-sheet-input", "Real draft B");
          await closeNewByVeil();
          heldFails.shift()();
          await mobile.waitForSelector(".toast.error:not(.out) button", { timeout: 5000 });
          await openNew();
          await mobile.fill(".new-sheet-input", wsDraft);
          if (!leaveOpen) {
            await closeNewByVeil();
            await mobile.locator(".toast.error:not(.out) button", { hasText: "Put it back" }).click();
            await mobile.waitForSelector(".new-sheet .new-sheet-input", { timeout: 5000 });
          } else {
            await mobile.locator(".new-unsent .new-unsent-btn").click();
          }
          await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
          const putBackWs = await mobile.evaluate(() => ({
            text: document.querySelector(".new-sheet-input")?.value ?? "",
            agent: document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? "",
          }));
          ok(
            putBackWs.text === rawA && putBackWs.agent === "Health",
            `5f Cell 4 (${label}) Put it back on whitespace-only sheet mismatch (${JSON.stringify(putBackWs)})`,
          );
          await clearAndCloseNew();
        }
      }
    } finally {
      while (heldFails.length) heldFails.shift()();
      await mobile.unroute(/\/api\/bots\/[^/]+\/messages$/, holdFailRoute);
      probing = false;
    }
    await openNew();

    // Check 6: Inert background while open, tabbar stays in layout, and all 4 close methods focus centre button.
    const inertWhileOpen = await mobile.evaluate(() => ({
      pageInert: document.querySelector(".page-pane")?.inert,
      treeInert: document.querySelector(".tree-pane")?.inert,
      tabbarInert: document.querySelector(".tabbar")?.inert,
      tabbarH: document.querySelector(".tabbar")?.getBoundingClientRect().height ?? 0,
    }));
    ok(inertWhileOpen.pageInert && inertWhileOpen.treeInert && inertWhileOpen.tabbarInert && inertWhileOpen.tabbarH > 0, `background inert and tabbar stays in layout (${JSON.stringify(inertWhileOpen)})`);

    // 6a. Close button
    await settled(mobile);
    await mobile.locator(".new-sheet-close").click();
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".tabbar button.tab-new") ?? false), "close button focuses centre New button");

    // 6b. Veil tap
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet");
    await settled(mobile);
    await mobile.locator(".new-sheet-scrim").click({ position: { x: 20, y: 20 } });
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".tabbar button.tab-new") ?? false), "veil tap focuses centre New button");

    // 6c. Drag down on grabber past 25%
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet .grab");
    await settled(mobile);
    const grabBox = await mobile.locator(".new-sheet .grab").boundingBox();
    const gx = grabBox.x + grabBox.width / 2;
    const gy = grabBox.y + grabBox.height / 2;
    await mobile.mouse.move(gx, gy);
    await mobile.mouse.down();
    await mobile.mouse.move(gx, gy + 220, { steps: 10 });
    await mobile.mouse.up();
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".tabbar button.tab-new") ?? false), "grabber drag focuses centre New button");

    // 6d. Escape
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet");
    await settled(mobile);
    await mobile.keyboard.press("Escape");
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
    await settled(mobile);
    ok(await mobile.evaluate(() => document.activeElement?.matches(".tabbar button.tab-new") ?? false), "Escape focuses centre New button");
    ok(await mobile.evaluate(() => !document.querySelector(".page-pane")?.inert && !document.querySelector(".tabbar")?.inert), "background inert cleared after close");

    // Check 7: Keyboard open (460 px room) keeps buttons in view, and 300 px room switches to compact form.
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet .new-actions .btn");
    await settled(mobile);
    const kbCheck = await mobile.evaluate(async () => {
      const vv = window.visualViewport;
      const setRoom = async (h) => {
        Object.defineProperty(vv, "height", { configurable: true, get: () => h });
        Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
        vv.dispatchEvent(new Event("resize"));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      };
      await setRoom(460);
      const sheet460 = document.querySelector(".new-sheet").getBoundingClientRect();
      const btns460 = [...document.querySelectorAll(".new-sheet .new-actions .btn")].map((b) => b.getBoundingClientRect());
      const kbOk = sheet460.height <= 460 - 24 + 1 && btns460.length === 2 && btns460.every((b) => b.top >= 0 && b.bottom <= 460 + 1);

      await setRoom(300);
      const sheet300 = document.querySelector(".new-sheet").getBoundingClientRect();
      const isCompact = document.querySelector(".new-sheet").classList.contains("is-compact");
      const headHidden = getComputedStyle(document.querySelector(".new-sheet-head")).display === "none";
      const chipRect = document.querySelector(".new-to-opt")?.getBoundingClientRect();
      const crewRect = document.querySelector(".new-to-opt .crew")?.getBoundingClientRect();
      const taRect = document.querySelector(".new-sheet-input")?.getBoundingClientRect();
      const btns300 = [...document.querySelectorAll(".new-sheet .new-actions .btn")].map((b) => b.getBoundingClientRect());
      const compactOk = isCompact && headHidden
        && sheet300.height <= 300 - 24 + 1
        && chipRect && Math.round(chipRect.height) === 44
        && crewRect && Math.round(crewRect.width) === 28
        && taRect && taRect.height >= 48
        && btns300.length === 2 && btns300.every((b) => b.top >= 0 && b.bottom <= 300 + 1);

      delete vv.height;
      delete vv.offsetTop;
      vv.dispatchEvent(new Event("resize"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { kbOk, compactOk, sheet460H: Math.round(sheet460.height), sheet300H: Math.round(sheet300.height), chipH: Math.round(chipRect?.height ?? 0), crewW: Math.round(crewRect?.width ?? 0), taH: Math.round(taRect?.height ?? 0) };
    });
    ok(kbCheck.kbOk && kbCheck.compactOk, `keyboard & 300 px compact form invalid (${JSON.stringify(kbCheck)})`);

    // Check 7b (L5a-fix-1 point 3 & L5a-fix-2 point 1): sweep room 140..520 step 10 at widths 320, 393 and 594
    // (plus 594x406 Safari sideways cover) with 1 line and 12 lines of text, both empty list and with 1 unsent message:
    // top >= 24, bottom <= room, both buttons whole >= 44 px, caret line in view, unsent row 1-line in compact & >= 44 px button.
    const twelveLines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of twelve`).join("\n");
    const sweepWidths = [
      { width: 320, height: 600, maxRoom: 520 },
      { width: 393, height: 852, maxRoom: 520 },
      { width: 594, height: 600, maxRoom: 520 },
      { width: 594, height: 406, maxRoom: 400 },
    ];
    const runKeyboardSweep = async (modeLabel, expectUnsentRow) => {
      for (const vp of sweepWidths) {
        await mobile.setViewportSize({ width: vp.width, height: vp.height });
        await mobile.waitForTimeout(40);
        for (const [label, text] of [["1L", "One line"], ["12L", twelveLines]]) {
          await mobile.fill(".new-sheet-input", text);
          const failures = await mobile.evaluate(async ({ maxRoom, vpLabel, expectRow }) => {
            const vv = window.visualViewport;
            const ta = document.querySelector(".new-sheet-input");
            ta.focus({ preventScroll: true });
            ta.setSelectionRange(ta.value.length, ta.value.length);
            const caretScreenBox = () => {
              const cs = getComputedStyle(ta);
              const lineH = parseFloat(cs.lineHeight) || 24;
              const padTop = parseFloat(cs.paddingTop) || 0;
              const borderTop = parseFloat(cs.borderTopWidth) || 0;
              const mirror = document.createElement("div");
              mirror.style.position = "fixed";
              mirror.style.left = "-9999px";
              mirror.style.top = "0";
              mirror.style.visibility = "hidden";
              mirror.style.whiteSpace = "pre-wrap";
              mirror.style.overflowWrap = "break-word";
              mirror.style.wordBreak = cs.wordBreak;
              mirror.style.boxSizing = "border-box";
              mirror.style.border = "0";
              mirror.style.width = `${ta.clientWidth}px`;
              mirror.style.padding = cs.padding;
              mirror.style.font = cs.font;
              mirror.style.letterSpacing = cs.letterSpacing;
              mirror.style.lineHeight = cs.lineHeight;
              const mark = document.createElement("span");
              mark.textContent = "\u200b";
              mirror.append(document.createTextNode(ta.value.slice(0, ta.selectionEnd ?? ta.value.length)), mark);
              document.body.append(mirror);
              const top = Math.max(padTop, mark.offsetTop);
              const height = mark.offsetHeight || lineH;
              mirror.remove();
              const tr = ta.getBoundingClientRect();
              return { top: tr.top + borderTop + top - ta.scrollTop, bottom: tr.top + borderTop + top + height - ta.scrollTop };
            };
            const bad = [];
            const midPos = ta.value.includes("Line 6")
              ? ta.value.indexOf("Line 6") + 3
              : Math.floor(ta.value.length / 2);
            const caretTargets = [
              ["end", ta.value.length],
              ["first", 0],
              ["middle", midPos],
            ];
            for (let room = 140; room <= maxRoom; room += 10) {
              Object.defineProperty(vv, "height", { configurable: true, get: () => room });
              Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
              vv.dispatchEvent(new Event("resize"));
              await new Promise((r) => requestAnimationFrame(r));
              const sheetEl = document.querySelector(".new-sheet");
              const sh = sheetEl.getBoundingClientRect();
              const bodyR = document.querySelector(".new-sheet-body").getBoundingClientRect();
              const btns = [...document.querySelectorAll(".new-actions .btn")].map((b) => b.getBoundingClientRect());
              const topOk = sh.top >= 23.5;
              const bottomOk = sh.bottom <= room + 0.5;
              const btnsOk = btns.length === 2 && btns.every((b) => b.top >= sh.top - 0.5 && b.bottom <= room + 0.5 && b.height >= 43.95 && b.width >= 43.95);
              const compact = sheetEl.classList.contains("is-compact");
              const compactRowOk = !compact || !document.querySelector(".new-actions").classList.contains("is-stacked");
              let unsentOk = true;
              if (expectRow) {
                const row = document.querySelector(".new-unsent");
                const uBtn = row?.querySelector("button")?.getBoundingClientRect();
                const uText = row?.querySelector(".new-unsent-text");
                unsentOk = Boolean(
                  row && row.closest(".new-sheet-body")
                  && uBtn && uBtn.width >= 43.95 && uBtn.height >= 43.95
                  && (!compact || (uText && getComputedStyle(uText).whiteSpace === "nowrap")),
                );
              }
              let caretFail = null;
              for (const [posLabel, pos] of caretTargets) {
                ta.setSelectionRange(pos, pos);
                ta.dispatchEvent(new Event("click"));
                const caret = caretScreenBox();
                const caretOk = caret.top >= bodyR.top - 1.5 && caret.bottom <= bodyR.bottom + 1.5 && caret.top >= 23 && caret.bottom <= room + 1;
                if (!caretOk) {
                  caretFail = `${posLabel}:${Math.round(caret.top)}-${Math.round(caret.bottom)}`;
                  break;
                }
              }
              if (!topOk || !bottomOk || !btnsOk || !compactRowOk || caretFail || !unsentOk) {
                bad.push(`${vpLabel} room=${room} top=${Math.round(sh.top)} bot=${Math.round(sh.bottom)} btns=${btns.map((b) => `${Math.round(b.top)}-${Math.round(b.bottom)}`).join(",")} caret=${caretFail ?? "ok"} body=${Math.round(bodyR.top)}-${Math.round(bodyR.bottom)} unsentOk=${unsentOk}`);
              }
            }
            delete vv.height;
            delete vv.offsetTop;
            vv.dispatchEvent(new Event("resize"));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            return bad;
          }, { maxRoom: vp.maxRoom, vpLabel: `${modeLabel} ${vp.width}x${vp.height} ${label}`, expectRow: expectUnsentRow });
          ok(failures.length === 0, `New sheet keyboard room sweep failed (${failures.length}): ${failures.slice(0, 5).join(" | ")}`);
        }
      }
    };
    try {
      await runKeyboardSweep("empty", false);
      // Now seed 1 unsent message onto the list and re-run the entire keyboard room sweep with div.new-unsent in the sheet.
      await mobile.setViewportSize({ width: 393, height: 852 });
      await mobile.waitForTimeout(40);
      const heldSweep = [];
      const sweepFailRoute = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await new Promise((resolve) => {
          heldSweep.push(() => {
            route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Sweep fail" }) }).then(resolve, resolve);
          });
        });
      };
      probing = true;
      await mobile.route(/\/api\/bots\/[^/]+\/messages$/, sweepFailRoute);
      try {
        await mobile.fill(".new-sheet-input", "Unsent for keyboard sweep");
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        await mobile.locator(".tabbar button.tab-new").click();
        await mobile.waitForSelector(".new-sheet .new-sheet-input");
        await mobile.fill(".new-sheet-input", "One line");
        heldSweep.shift()?.();
        await mobile.waitForSelector(".new-sheet .new-unsent .new-unsent-btn", { timeout: 5000 });
        await runKeyboardSweep("unsent", true);
        await mobile.setViewportSize({ width: 393, height: 852 });
        await mobile.waitForTimeout(40);
        await mobile.locator(".new-unsent .new-unsent-btn").click();
        await mobile.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
      } finally {
        while (heldSweep.length) heldSweep.shift()();
        await mobile.unroute(/\/api\/bots\/[^/]+\/messages$/, sweepFailRoute);
        probing = false;
      }
      await mobile.fill(".new-sheet-input", "");
    } finally {
      await mobile.setViewportSize({ width: 393, height: 852 });
      await mobile.waitForTimeout(40);
    }
    await mobile.keyboard.press("Escape");
    await mobile.waitForSelector(".new-sheet", { state: "detached" });

    // Check 8 (L5a-fix-1 point 4): "Send to" order stays fixed while open under 100 ms updates for 3 s,
    // chosen agent stays, tap chooses the cell's shown agent, new agent appends at end, archived chosen falls back to Vault.
    await mobile.locator(".tabbar button.tab-new").click();
    await mobile.waitForSelector(".new-sheet .new-to-opt");
    await settled(mobile);
    await mobile.locator(".new-to .new-to-opt", { hasText: "Career" }).click();
    const sendToStability = await mobile.evaluate(async () => {
      const s = await import("/web/state.ts");
      const origBots = s.store.get().bots.map((b) => ({ ...b }));
      const snapshot = () => [...document.querySelectorAll(".new-to-opt")].map((el) => {
        const r = el.getBoundingClientRect();
        return {
          id: el.dataset.bot,
          name: el.querySelector(".new-to-name")?.textContent?.trim() ?? "",
          x: Math.round(r.left),
          y: Math.round(r.top),
        };
      });
      const before = snapshot();
      const beforeNodes = [...document.querySelectorAll(".new-to-opt")];
      const chosenBtn = document.querySelector('.new-to-opt[aria-checked="true"]');
      chosenBtn?.focus();
      const focusedBefore = document.activeElement === chosenBtn;
      const chosenBefore = chosenBtn?.querySelector(".new-to-name")?.textContent?.trim();
      const targetIdx = Math.min(3, before.length - 1);
      const targetCell = before[targetIdx];
      const targetEl = beforeNodes[targetIdx];
      const tr = targetEl.getBoundingClientRect();
      const tapX = tr.left + tr.width / 2;
      const tapY = tr.top + tr.height / 2;

      const rotNames = before.filter((x) => x.name !== "Vault").map((x) => x.name).reverse();
      let moved = false;
      let nodesReplaced = false;
      let focusLost = !focusedBefore;
      let chosenDrifted = false;
      const baseMs = Date.now();
      for (let tick = 0; tick < 30; tick++) {
        const promote = rotNames[tick % rotNames.length];
        const ts = new Date(baseMs + (tick + 1) * 60000).toISOString();
        const nextBots = s.store.get().bots.map((b) => (b.name === promote ? { ...b, last_active: ts } : b));
        s.store.set({ bots: nextBots });
        await new Promise((r) => setTimeout(r, 100));
        const cur = snapshot();
        if (JSON.stringify(cur) !== JSON.stringify(before)) moved = true;
        const curNodes = [...document.querySelectorAll(".new-to-opt")];
        if (curNodes.length !== beforeNodes.length || curNodes.some((n, i) => n !== beforeNodes[i])) nodesReplaced = true;
        if (document.activeElement !== chosenBtn) focusLost = true;
        const curChosen = document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim();
        if (curChosen !== chosenBefore) chosenDrifted = true;
      }

      const underTap = document.elementFromPoint(tapX, tapY)?.closest(".new-to-opt");
      const shownAtTap = underTap?.querySelector(".new-to-name")?.textContent?.trim() ?? null;
      underTap?.click();
      const chosenAfterTap = document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? null;

      // New agent appears -> added at end, chosen stays.
      const extraBot = {
        id: "bot-temp-new",
        name: "Temp New Agent",
        kind: "folder",
        path: "Areas/Temp New Agent",
        color: "#3D5AF1",
        state: "idle",
        unread: 0,
        last_active: new Date(baseMs + 999 * 60000).toISOString(),
      };
      s.store.set({ bots: [...origBots, extraBot] });
      await new Promise((r) => setTimeout(r, 20));
      const afterAddNames = [...document.querySelectorAll(".new-to-opt .new-to-name")].map((el) => el.textContent?.trim());
      const addedAtEnd = afterAddNames[afterAddNames.length - 1] === "Temp New Agent"
        && JSON.stringify(afterAddNames.slice(0, before.length)) === JSON.stringify(before.map((x) => x.name));

      // Archiving the chosen agent removes it and falls back to Vault.
      const chosenIdNow = document.querySelector('.new-to-opt[aria-checked="true"]')?.dataset.bot;
      s.store.set({ bots: origBots.map((b) => (b.id === chosenIdNow ? { ...b, archived: true } : b)) });
      await new Promise((r) => setTimeout(r, 20));
      const chosenAfterArchive = document.querySelector('.new-to-opt[aria-checked="true"] .new-to-name')?.textContent?.trim() ?? null;
      const archivedGone = !document.querySelector(`.new-to-opt[data-bot="${chosenIdNow}"]`);

      // Restore original bots.
      s.store.set({ bots: origBots });
      await new Promise((r) => setTimeout(r, 20));
      return {
        moved,
        nodesReplaced,
        focusLost,
        chosenDrifted,
        targetName: targetCell.name,
        shownAtTap,
        chosenAfterTap,
        addedAtEnd,
        chosenAfterArchive,
        archivedGone,
      };
    });
    ok(
      !sendToStability.moved
      && !sendToStability.nodesReplaced
      && !sendToStability.focusLost
      && !sendToStability.chosenDrifted
      && sendToStability.shownAtTap === sendToStability.targetName
      && sendToStability.chosenAfterTap === sendToStability.targetName
      && sendToStability.addedAtEnd
      && sendToStability.chosenAfterArchive === "Vault"
      && sendToStability.archivedGone,
      `Send to list moved, replaced nodes, or lost focus/selection under live updates (${JSON.stringify(sendToStability)})`,
    );

    // Leftover 1 (L5c point 10): upward selection in a 40-line new-sheet textarea does not stall by snapping scrollTop back to bottom.
    const fortyLines = Array.from({ length: 40 }, (_, i) => `Selection line ${String(i + 1).padStart(2, "0")}`).join("\n");
    await mobile.fill(".new-sheet-input", fortyLines);
    const upwardSel = await mobile.evaluate(async () => {
      const ta = document.querySelector(".new-sheet-input");
      ta.focus({ preventScroll: true });
      ta.scrollTop = ta.scrollHeight;
      const bottomTop = ta.scrollTop;
      ta.scrollTop = 0;
      ta.setSelectionRange(0, ta.value.length, "backward");
      document.dispatchEvent(new Event("selectionchange"));
      ta.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowUp", shiftKey: true, bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        bottomTop,
        scrollTopAfter: ta.scrollTop,
        start: ta.selectionStart,
        end: ta.selectionEnd,
        len: ta.value.length,
      };
    });
    ok(
      upwardSel.bottomTop > 50 && upwardSel.scrollTopAfter <= 4
        && upwardSel.start === 0 && upwardSel.end === upwardSel.len,
      `new sheet upward selection stalled or snapped back (${JSON.stringify(upwardSel)})`,
    );

    // Leftover 2 (L5c point 10): a send that fails while no agent can be chosen keeps its text when an agent returns.
    {
      const heldNoAgent = [];
      const noAgentFailRoute = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await new Promise((resolve) => {
          heldNoAgent.push(() => {
            route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ error: "No agent online failure" }),
            }).then(resolve, resolve);
          });
        });
      };
      probing = true;
      await mobile.route(/\/api\/bots\/[^/]+\/messages$/, noAgentFailRoute);
      try {
        const lostCheckText = "Draft surviving no-agent failure";
        await mobile.fill(".new-sheet-input", lostCheckText);
        await mobile.locator(".new-save-btn").click();
        await mobile.waitForSelector(".new-sheet", { state: "detached" });
        const savedBots = await mobile.evaluate(async () => {
          const s = await import("/web/state.ts");
          const orig = s.store.get().bots;
          s.store.set({ bots: orig.map((b) => ({ ...b, archived: true })) });
          return orig;
        });
        heldNoAgent.shift()?.();
        await mobile.waitForTimeout(150);
        ok((await mobile.locator(".new-sheet").count()) === 0, "new sheet stays closed while no agent is available");
        await mobile.evaluate(async (orig) => {
          const s = await import("/web/state.ts");
          s.store.set({ bots: orig });
        }, savedBots);
        await mobile.waitForSelector(".tabbar button.tab-new");
        await mobile.locator(".tabbar button.tab-new").click();
        await mobile.waitForSelector(".new-sheet .new-sheet-input");
        const restoredAfterNoAgent = await mobile.locator(".new-sheet-input").inputValue();
        ok(restoredAfterNoAgent === lostCheckText, `failed send with no agents lost its text (got "${restoredAfterNoAgent}")`);
        await mobile.fill(".new-sheet-input", "");
      } finally {
        while (heldNoAgent.length) heldNoAgent.shift()?.();
        await mobile.unroute(/\/api\/bots\/[^/]+\/messages$/, noAgentFailRoute);
        probing = false;
      }
    }

    await mobile.keyboard.press("Escape");
    await mobile.waitForSelector(".new-sheet", { state: "detached" });
  });

  await stage(PHONE_SEARCH_STAGE, async () => {
    ({ phone, mobile } = await reopenPhoneForSearch(phone, mobile));
    await checkPhoneSearch(mobile);
  });

  await stage("search: two unanswered requests show Try again in Chromium and WebKit", async () => {
    for (const [engine, context] of [
      ["Chromium", () => browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" })],
      ["WebKit", () => newPhoneContext()],
    ]) {
      const ctx = await context();
      try {
        const p = await ctx.newPage();
        watch(p, `${engine} search retry`);
        let requests = 0;
        await p.route((url) => url.pathname === "/api/search" && url.searchParams.get("q") === "be", (route) => {
          if (++requests > 2) return route.continue();
          // Leave both requests unanswered. Search cancels each at its deadline.
        });
        await p.goto(`${baseUrl}/?pair=${pairingCode()}`);
        const search = engine === "WebKit"
          ? p.locator(".tabbar button", { hasText: "Search" })
          : p.locator(".app-rail .ar-btn[data-nav='search']");
        await search.click();
        const field = p.locator(".palette .cb-input");
        await field.fill("be");
        await field.press("Enter");
        const message = p.getByText("Search did not answer.", { exact: true });
        await message.waitFor({ timeout: 18_000 });
        ok(requests === 2, `${engine} made exactly two automatic requests (${requests})`);
        await p.getByRole("option", { name: "Try again", exact: true }).click();
        await p.locator(".palette .group").getByText("In pages", { exact: true }).waitFor({ timeout: 5000 });
        ok(requests === 3 && await message.isHidden(), `${engine} retried in place and cleared the message (${requests})`);
        ok(await field.inputValue() === "be", `${engine} kept the query in the open bar`);
      } finally {
        await ctx.close();
      }
    }
  });

  await stage("phone: an app fills the page", async () => {
    await mobile.goto(`${baseUrl}/#/p/${encodeURI("Dashboards/Projects board/index.html")}`);
    await mobile.frameLocator(".app-frame").locator(".card").first().waitFor({ timeout: 10000 });
    await mobile.waitForSelector(".dock .field");
    ok((await mobile.locator(".dock .comment-btn:not(.hidden)").count()) === 0, "no Mark button on an app page");
    await shot("phone-app.png");
  });

  await stage("phone: a space shows the level switch and opens its trail", async () => {
    await mobile.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
    await mobile.waitForSelector("header.page-head .level-row .level-seg");
    const space = mobile.frameLocator(".app-frame");
    await space.locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor({ timeout: 10000 });
    await shot("phone-space.png");
    await space.locator("[data-card='timeline'] .pk-from").click();
    await mobile.waitForSelector(".trail .trail-head h2 >> text=Timeline");
    ok(await mobile.locator(".pane-tabs").isHidden(), "phone trail hides pane tabs");
    const trailHeadH = await mobile.locator(".trail .trail-head").evaluate((el) => Math.round(el.getBoundingClientRect().height));
    ok(trailHeadH === 56, `phone trail head should be 56 px one row, got ${trailHeadH}`);
    await mobile.waitForFunction(() => document.activeElement?.matches?.(".trail .trail-head h2"), null, { timeout: 5000 });
    await space.locator("[data-card='timeline'].pk-picked").waitFor({ timeout: 5000 });
    await mobile.waitForSelector(".trail .lvl button.lvl-item >> text=Launch plan");
    await mobile.waitForSelector(".trail .lvl button.lvl-item >> text=Kickoff notes");
    await shot("phone-trail.png");
    await mobile.locator(".trail-head [aria-label='Close chat']").click();
    await mobile.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
    await space.locator("[data-card='timeline'].pk-picked").waitFor({ state: "detached", timeout: 5000 });
    await settled(mobile);
    await mobile.waitForSelector("header.page-head .level-row .level-seg");
  });

  await stage("history survives delete: agent delete, address view, Bring back, History marker, Recently deleted, Delete for good and phone address", async () => {
    const cookies = await desktop.cookies();
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const apiHeaders = { cookie, "x-peers": "1", "content-type": "application/json" };

    // 1) Create three pages inside Website Relaunch and wait until the watcher records their initial versions.
    const p1 = "Projects/Website Relaunch/Migration notes.md";
    const p2 = "Projects/Website Relaunch/Press kit.md";
    const p3 = "Projects/Website Relaunch/Launch checklist.md";
    const body1 = "# Migration notes\n\nKeep the redirect map ready for launch day.\n";
    const body2 = "# Press kit\n\nLogo files and founder bio for the announcement.\n";
    const body3 = "# Launch checklist\n\nFinal smoke checks before DNS cutover.\n";
    writeFileSync(join(vault, p1), body1);
    writeFileSync(join(vault, p2), body2);
    writeFileSync(join(vault, p3), body3);

    const waitUntil = async (fn, label, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 120));
      }
      throw new Error(`timed out waiting for ${label}`);
    };

    // Earlier stages remove pages they made, and those are kept as deleted now. Start from an
    // empty list, so the counts below are this stage's own.
    await waitUntil(async () => {
      const left = await (await fetch(`${baseUrl}/api/file/deleted`, { headers: { cookie } })).json();
      for (const row of left.pages ?? []) {
        await fetch(`${baseUrl}/api/file/forget`, {
          method: "POST",
          headers: apiHeaders,
          body: JSON.stringify({ path: row.path }),
        });
      }
      return (left.pages ?? []).length === 0;
    }, "an empty list of deleted pages");

    for (const rel of [p1, p2, p3]) {
      await waitUntil(async () => {
        const r = await fetch(`${baseUrl}/api/file/versions?path=${encodeURIComponent(rel)}`, { headers: { cookie } });
        if (!r.ok) return false;
        const j = await r.json();
        return Array.isArray(j.versions) && j.versions.length >= 1;
      }, `initial version of ${rel}`);
    }

    // 2) Have the Website Relaunch agent active when p1 is deleted so the delete is attributed to the agent.
    const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { cookie } });
    const stateData = await stateRes.json();
    const webBot = stateData.bots.find((b) => b.path === "Projects/Website Relaunch");
    ok(webBot, "found Website Relaunch agent");
    const runRes = await fetch(`${baseUrl}/api/bots/${webBot.id}/run`, { method: "POST", headers: apiHeaders });
    ok(runRes.ok, `triggered Website Relaunch run (${runRes.status})`);
    rmSync(join(vault, p1));
    await waitUntil(async () => {
      const r = await fetch(`${baseUrl}/api/file/versions?path=${encodeURIComponent(p1)}`, { headers: { cookie } });
      if (!r.ok) return false;
      const j = await r.json();
      return j.deleted === true && j.deleted_by_name === webBot.name;
    }, "agent-attributed deletion of Migration notes");

    // Delete p2 and p3 through Peers so all three are in Recently deleted.
    for (const rel of [p2, p3]) {
      const d = await fetch(`${baseUrl}/api/files/delete`, {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({ path: rel }),
      });
      ok(d.ok, `deleted ${rel} via Peers (${d.status})`);
    }

    // 3) Desktop (day theme): open deleted page p1's address and check the line + buttons.
    const p = await desktop.newPage();
    watch(p, "u2-desktop");
    try {
      await p.setViewportSize({ width: 1440, height: 900 });
      await p.goto(`${baseUrl}/#/today`);
      await p.evaluate(() => {
        localStorage.setItem("peers.theme", "day");
        document.documentElement.dataset.theme = "day";
      });
      // Opening a deleted page's address probes GET /api/file (404) before falling back to /api/file/versions.
      probing = true;
      try {
        await p.goto(`${baseUrl}/#/p/${encodeURI(p1)}`);
        await p.waitForSelector(".deleted-page-card", { timeout: 10000 });
      } finally {
        probing = false;
      }
      const deskLine = (await p.locator(".deleted-page-line").textContent() ?? "").trim();
      ok(
        /^This page was deleted .+ by Website Relaunch\.$/.test(deskLine),
        `desktop deleted line names Website Relaunch (${deskLine})`,
      );
      ok((await p.locator(".deleted-page-actions button.primary", { hasText: "Bring back" }).count()) === 1, "desktop shows Bring back button");
      ok((await p.locator(".deleted-page-actions button", { hasText: "History" }).count()) === 1, "desktop shows History button");
      await settled(p);
      await p.screenshot({ path: join(SHOTS, "desktop-deleted-page-day.png") });

      // 4) Phone (393x852, day theme): open the same deleted page's address before restoring.
      probing = true;
      try {
        await mobile.goto(`${baseUrl}/#/p/${encodeURI(p1)}`);
        await mobile.waitForSelector(".deleted-page-card", { timeout: 10000 });
      } finally {
        probing = false;
      }
      const phoneLine = (await mobile.locator(".deleted-page-line").textContent() ?? "").trim();
      ok(
        /^This page was deleted .+ by Website Relaunch\.$/.test(phoneLine),
        `phone deleted line names Website Relaunch (${phoneLine})`,
      );
      const phoneBtns = await mobile.evaluate(() => [...document.querySelectorAll(".deleted-page-actions button")].map((b) => {
        const r = b.getBoundingClientRect();
        return { text: b.textContent?.trim(), w: r.width, h: r.height };
      }));
      ok(phoneBtns.length === 2 && phoneBtns.every((b) => b.h >= 43.95 && b.w >= 43.95), `phone deleted buttons >= 44pt (${JSON.stringify(phoneBtns)})`);
      await shot("phone-deleted-page-day.png");

      // 5) On desktop, History on the deleted page offers Restore on every row.
      await p.locator(".deleted-page-actions button", { hasText: "History" }).click();
      await p.waitForSelector(".page-ver-menu .ver-row", { timeout: 10000 });
      const delVerRows = p.locator(".page-ver-menu .ver-row");
      ok((await delVerRows.count()) >= 1, "deleted page History lists versions");
      ok((await delVerRows.first().locator("button", { hasText: "Restore" }).count()) === 1, "deleted page History row has Restore button");
      await p.keyboard.press("Escape");
      await p.waitForSelector(".page-ver-menu", { state: "detached" });

      // 6) Bring back p1 -> opens the page with its text again, shows toast "Page brought back".
      await p.locator(".deleted-page-actions button", { hasText: "Bring back" }).click();
      await p.waitForSelector(".toast:not(.out) >> text=Page brought back", { timeout: 10000 });
      await p.waitForSelector(".page-body >> text=Keep the redirect map ready for launch day.", { timeout: 10000 });

      // 7) History on the restored page shows the quiet line "Deleted ..., made again".
      await p.locator(".page-head .page-actions [aria-label='More']").click();
      await p.waitForSelector(".menu button >> text=History");
      await p.locator(".menu button", { hasText: "History" }).click();
      await p.waitForSelector(".page-ver-menu .ver-deleted", { timeout: 10000 });
      const markerText = (await p.locator(".page-ver-menu .ver-deleted").first().textContent() ?? "").trim();
      ok(/^Deleted .+, made again$/.test(markerText), `History shows delete marker (${markerText})`);
      await p.keyboard.press("Escape");
      await p.waitForSelector(".page-ver-menu", { state: "detached" });

      // 8) Files view shows "Recently deleted" with count 2, opens menu, brings back p2.
      const filesVisible = await p.locator(".recently-deleted-row").isVisible().catch(() => false);
      if (!filesVisible) {
        const panelOpen = await p.evaluate(() => {
          const app = document.getElementById("app");
          return app?.classList.contains("panel-peek") || app?.classList.contains("panel-pinned");
        });
        if (!panelOpen) await p.locator(".app-rail .ar-toggle").click();
        await p.locator(".seg.side-switch button", { hasText: "Files" }).click();
      }
      await p.waitForSelector(".recently-deleted-row", { timeout: 10000 });
      ok((await p.locator(".recently-deleted-row .count").textContent() ?? "").trim() === "2", "Recently deleted count is 2");
      await p.locator(".recently-deleted-row").click();
      await p.waitForSelector(".deleted-menu .deleted-row", { timeout: 10000 });
      ok((await p.locator(".deleted-menu .deleted-row").count()) === 2, "Recently deleted lists 2 remaining pages");
      ok(
        (await p.locator(".deleted-menu .deleted-row-folder").first().textContent() ?? "").includes("Projects/Website Relaunch"),
        "Recently deleted row shows folder",
      );
      await settled(p);
      await p.screenshot({ path: join(SHOTS, "desktop-recently-deleted-day.png") });

      const p2Row = p.locator(".deleted-menu .deleted-row", { hasText: "Press kit" });
      await p2Row.locator("button", { hasText: "Bring back" }).click();
      await p.waitForSelector(".toast:not(.out) >> text=Page brought back", { timeout: 10000 });
      await p.waitForSelector(".page-body >> text=Logo files and founder bio for the announcement.", { timeout: 10000 });

      // 9) Re-open Recently deleted (count 1) -> row More -> "Delete for good" removes p3 after confirm dialog.
      if (!(await p.locator(".recently-deleted-row").isVisible().catch(() => false))) {
        const panelOpen = await p.evaluate(() => {
          const app = document.getElementById("app");
          return app?.classList.contains("panel-peek") || app?.classList.contains("panel-pinned");
        });
        if (!panelOpen) await p.locator(".app-rail .ar-toggle").click();
        await p.locator(".seg.side-switch button", { hasText: "Files" }).click();
      }
      await p.waitForFunction(() => document.querySelector(".recently-deleted-row .count")?.textContent?.trim() === "1", null, { timeout: 10000 });
      await p.locator(".recently-deleted-row").click();
      await p.waitForSelector(".deleted-menu .deleted-row >> text=Launch checklist", { timeout: 10000 });
      await p.locator('.deleted-menu [aria-label="More for Launch checklist"]').click();
      await p.waitForSelector(".deleted-row-menu button >> text=Delete for good", { timeout: 5000 });
      await p.locator(".deleted-row-menu button", { hasText: "Delete for good" }).click();
      await p.waitForSelector(".modal >> text=Delete Launch checklist and its history for good? This cannot be undone.", { timeout: 5000 });
      await p.locator(".modal .actions button.danger", { hasText: "Delete for good" }).click();
      await p.waitForSelector(".toast:not(.out) >> text=Deleted for good", { timeout: 10000 });
      await p.waitForSelector(".deleted-menu", { state: "detached", timeout: 10000 });
      await p.waitForSelector(".recently-deleted-row", { state: "detached", timeout: 10000 });

      const goneRes = await fetch(`${baseUrl}/api/file/versions?path=${encodeURIComponent(p3)}`, { headers: { cookie } });
      ok(goneRes.status === 404, `Launch checklist history removed after Delete for good (${goneRes.status})`);
    } finally {
      await p.close();
    }
  });

  await stage("phone: reply shows run line and opens steps", async () => {
    await mobile.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await mobile.waitForSelector(".page-title >> text=Launch plan");
    await mobile.waitForSelector(".dock .field");
    await mobile.locator(".dock .field").click();
    await mobile.waitForSelector(".bot-pane .composer textarea");
    const runLine = mobile.locator(".bot-pane button.run-line:not(.work-line)").last();
    await runLine.waitFor({ timeout: 10000 });
    const text = (await runLine.textContent())?.trim() ?? "";
    ok(/step/.test(text), `phone reply shows run-line (${text})`);
    await runLine.click();
    const steps = mobile.locator(".bot-pane ol.run-steps").last();
    await steps.waitFor({ timeout: 5000 });
    ok((await steps.locator("li.run-step").count()) >= 2, "phone run-line opens steps list");
  });

  // Space freshness uses the index's timestamps. Finish indexing each edit before making the next one.
  async function readL5bFixture(apiPage, url, timeout = 10000) {
    const response = await apiPage.request.get(new URL(url, apiPage.url()).href, { timeout });
    try {
      if (!response.ok()) throw new Error(`fixture lookup failed (${response.status()}) for ${url}`);
      return await response.json();
    } finally {
      await response.dispose();
    }
  }

  async function waitForL5bFixture(apiPage, url, ready, label) {
    const deadline = Date.now() + 10000;
    for (let remaining; (remaining = deadline - Date.now()) > 0;) {
      if (ready(await readL5bFixture(apiPage, url, remaining))) return;
      await new Promise((r) => setTimeout(r, Math.min(50, remaining)));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  async function writeIndexedFixture(apiPage, vaultDir, path, content) {
    const file = join(vaultDir, path);
    if (readFileSync(file, "utf8") === content) return;
    const url = `/api/file?path=${encodeURIComponent(path)}`;
    const before = (await readL5bFixture(apiPage, url)).updated_at;
    writeFileSync(file, content);
    await waitForL5bFixture(apiPage, url, (file) => file.updated_at > before, `${path} to be indexed`);
  }

  await stage("phone L5b: one unified header, space sub-line & menus, More items, floating dock, keyboard hide, scroll room (Chromium & WebKit)", async () => {
    await withIsolatedServer("Projects/Q1 Tax Filing=waiting", async ({ baseUrl: isoUrl, pairUrl: isoPair, vaultDir: isoVault }) => {
      const finBudgetPath = "Areas/Finances/Budget 2026.md";
      const finSpacePath = "Areas/Finances/Space/index.html";
      const origFinBudget = readFileSync(join(isoVault, finBudgetPath), "utf8");
      const origFinSpace = readFileSync(join(isoVault, finSpacePath), "utf8");
      const brokenFinSpace = origFinSpace.replace(/\sdata-from="Areas\/Finances\/Budget 2026\.md#Kitchen fund"/, "");
      ok(brokenFinSpace !== origFinSpace, "L5b prepared broken Finances space");

      // Pair once in Chromium, share session cookies across Chromium and WebKit phone contexts.
      const pairCtx = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      let isoCookies = [];
      let ids = { webId: "", finId: "" };
      try {
        const pairPage = await pairCtx.newPage();
        watch(pairPage, "l5b-pair");
        await pairPage.goto(isoPair);
        await pairPage.waitForSelector("#app");
        isoCookies = await pairCtx.cookies();
        ids = await pairPage.evaluate(async () => {
          const res = await (await fetch("/api/state", { headers: { "x-peers": "1" } })).json();
          const list = res.bots ?? [];
          return {
            webId: list.find((b) => b.name === "Website Relaunch")?.id ?? "",
            finId: list.find((b) => b.name === "Finances")?.id ?? "",
          };
        });
        ok(Boolean(ids.webId && ids.finId), `L5b found bot ids (${JSON.stringify(ids)})`);

        // Verify zero legacy header selectors and exactly one .level-seg at 390, 819, 820, and 1440 px.
        for (const w of [390, 819, 820, 1440]) {
          await pairPage.setViewportSize({ width: w, height: 852 });
          await pairPage.goto(`${isoUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
          await pairPage.waitForSelector("header.page-head .level-seg", { timeout: 10000 });
          await settled(pairPage);
          const checkW = await pairPage.evaluate(() => ({
            segCount: document.querySelectorAll(".level-seg").length,
            legacyCount: document.querySelectorAll(".topbar, .view-bar, .space-subbar").length,
          }));
          ok(checkW.segCount === 1 && checkW.legacyCount === 0, `L5b width ${w}: expected 1 .level-seg and 0 legacy (${JSON.stringify(checkW)})`);
        }

        // Verify Duo upright cover Safari (382x618) header heights: 89 pt with space, 53 pt without space.
        await pairPage.setViewportSize({ width: 382, height: 618 });
        await pairPage.goto(`${isoUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
        await pairPage.waitForSelector('#app[data-duo-mode="closed-portrait"][data-duo-rail="none"]', { timeout: 10000 });
        await pairPage.waitForSelector('header.page-head[data-who="stacked"] .level-row', { timeout: 10000 });
        await settled(pairPage);
        const coverSpaceH = await pairPage.evaluate(() => document.querySelector("header.page-head").getBoundingClientRect().height);
        ok(Math.abs(coverSpaceH - 89) <= 0.5, `L5b Safari upright cover space header = 89 pt (got ${coverSpaceH})`);
        await pairPage.goto(`${isoUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
        await pairPage.waitForSelector(".page-body .md-block", { timeout: 10000 });
        await settled(pairPage);
        const coverNoSpaceH = await pairPage.evaluate(() => document.querySelector("header.page-head").getBoundingClientRect().height);
        ok(Math.abs(coverNoSpaceH - 53) <= 0.5, `L5b Safari upright cover no-space header = 53 pt (got ${coverNoSpaceH})`);
      } finally {
        await pairCtx.close();
      }

      const setFinState = async (apiPage, kind) => {
        if (kind === "stale") {
          await writeIndexedFixture(apiPage, isoVault, finBudgetPath, `${origFinBudget}\n- L5b stale check ${Date.now()}\n`);
        } else {
          await writeIndexedFixture(apiPage, isoVault, finBudgetPath, origFinBudget);
          const space = kind === "problems" ? brokenFinSpace : `${origFinSpace}\n<!-- l5b-fresh ${Date.now()} -->\n`;
          await writeIndexedFixture(apiPage, isoVault, finSpacePath, space);
        }
        await waitForL5bFixture(apiPage, `/api/bots/${encodeURIComponent(ids.finId)}/space`, ({ check: c }) => {
          if (!c) return false;
          const stale = (c.cards ?? []).filter((x) => x.stale).length;
          if (kind === "fresh") return c.ok && stale === 0;
          if (kind === "stale") return c.ok && stale > 0;
          return !c.ok && (c.problems?.length ?? 0) > 0;
        }, `Finances space state ${kind}`);
      };

      const sameBox = (a, b) =>
        a && b
        && Math.abs(a.left - b.left) < 0.5
        && Math.abs(a.top - b.top) < 0.5
        && Math.abs(a.width - b.width) < 0.5
        && Math.abs(a.height - b.height) < 0.5;

      const runJourney = async (engName, engBrowser) => {
        const ctx = await engBrowser.newContext({
          viewport: { width: 393, height: 852 },
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
          colorScheme: "light",
          serviceWorkers: "block",
        });
        await ctx.addCookies(isoCookies);
        const p = await ctx.newPage();
        watch(p, `l5b-journey-${engName}`);
        try {
          // 1) Header heights (92 / 92 / 92 / 56), single .level-seg, zero legacy, sub-line per level, switch stability across level taps.
          await p.goto(`${isoUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
          await p.waitForSelector('header.page-head[data-who="stacked"] .space-state', { timeout: 15000 });
          await p.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          await settled(p);
          const spaceSnap = await p.evaluate(() => {
            const h = document.querySelector("header.page-head");
            const seg = h.querySelector(".level-seg");
            return {
              h: h.getBoundingClientRect().height,
              segCount: document.querySelectorAll(".level-seg").length,
              legacyCount: document.querySelectorAll(".topbar, .view-bar, .space-subbar, .space-ver-btn").length,
              segBox: seg.getBoundingClientRect().toJSON(),
            };
          });
          ok(Math.abs(spaceSnap.h - 92) <= 0.5, `[${engName}] space header = 92 px (got ${spaceSnap.h})`);
          ok(spaceSnap.segCount === 1 && spaceSnap.legacyCount === 0, `[${engName}] space has 1 .level-seg and 0 legacy (${JSON.stringify(spaceSnap)})`);

          // Tap Notes on level switch -> 92 px, identical switch box, start-truncated path sub-line.
          await p.locator('header.page-head .level-seg button[data-level="notes"]').click();
          await p.waitForSelector(".page-body .md-block", { timeout: 10000 });
          await settled(p);
          const noteSnap = await p.evaluate(() => {
            const h = document.querySelector("header.page-head");
            const sub = h.querySelector(".page-sub.is-path");
            return {
              h: h.getBoundingClientRect().height,
              segBox: h.querySelector(".level-seg").getBoundingClientRect().toJSON(),
              subText: sub?.textContent?.trim() ?? "",
              subDir: sub ? getComputedStyle(sub).direction : "",
              hasBdi: Boolean(sub?.querySelector('bdi[dir="ltr"]')),
            };
          });
          ok(Math.abs(noteSnap.h - 92) <= 0.5, `[${engName}] note header = 92 px (got ${noteSnap.h})`);
          ok(sameBox(spaceSnap.segBox, noteSnap.segBox), `[${engName}] switch box stable Space->Notes (${JSON.stringify(spaceSnap.segBox)} vs ${JSON.stringify(noteSnap.segBox)})`);
          ok(noteSnap.subText.length > 0 && noteSnap.subDir === "rtl" && noteSnap.hasBdi, `[${engName}] Notes sub-line start-truncated (${JSON.stringify(noteSnap)})`);

          // Tap Sources on level switch -> 92 px, identical switch box, NO sub-line.
          await p.locator('header.page-head .level-seg button[data-level="sources"]').click();
          await p.waitForSelector(".sources-view", { timeout: 10000 });
          await settled(p);
          const srcSnap = await p.evaluate(() => {
            const h = document.querySelector("header.page-head");
            return {
              h: h.getBoundingClientRect().height,
              segBox: h.querySelector(".level-seg").getBoundingClientRect().toJSON(),
              hasSub: Boolean(h.querySelector(".page-sub, .space-state")),
              dockHidden: document.querySelector(".dock")?.classList.contains("hidden") ?? true,
            };
          });
          ok(Math.abs(srcSnap.h - 92) <= 0.5, `[${engName}] sources header = 92 px (got ${srcSnap.h})`);
          ok(sameBox(spaceSnap.segBox, srcSnap.segBox), `[${engName}] switch box stable Space->Sources`);
          ok(!srcSnap.hasSub, `[${engName}] Sources has no sub-line`);
          ok(srcSnap.dockHidden, `[${engName}] Sources has no dock`);

          // Agent without a space -> 56 px header, no level row.
          await p.goto(`${isoUrl}/#/p/${encodeURI("Areas/Health/Weekly review.md")}`);
          await p.waitForSelector(".page-body .md-block", { timeout: 10000 });
          await settled(p);
          const noSpaceSnap = await p.evaluate(() => ({
            h: document.querySelector("header.page-head").getBoundingClientRect().height,
            segs: document.querySelectorAll(".level-seg").length,
            dockText: document.querySelector(".dock.is-floating .field .dock-text")?.textContent?.trim() ?? "",
            hasDot: Boolean(document.querySelector(".dock.is-floating .field .dock-dot")),
          }));
          ok(Math.abs(noSpaceSnap.h - 56) <= 0.5 && noSpaceSnap.segs === 0, `[${engName}] no-space agent header = 56 px (${JSON.stringify(noSpaceSnap)})`);
          ok(noSpaceSnap.dockText === "Ask Health…" && !noSpaceSnap.hasDot, `[${engName}] default dockLine (${JSON.stringify(noSpaceSnap)})`);

          // Other screens: Settings, Tasks, Agent settings -> 56 px title row with Back and screen name.
          for (const [hash, expectedTitle] of [
            ["#/settings", "Settings"],
            ["#/tasks", "Tasks"],
            [`#/bot/${encodeURIComponent(ids.webId)}`, "Website Relaunch · settings"],
          ]) {
            await p.goto(`${isoUrl}/${hash}`);
            await p.waitForSelector('header.page-head[data-who="stacked"] .head-back-btn', { timeout: 10000 });
            await settled(p);
            const otherSnap = await p.evaluate(() => ({
              h: document.querySelector("header.page-head").getBoundingClientRect().height,
              title: document.querySelector("header.page-head .crumbs .current")?.textContent?.trim() ?? "",
              hasBack: Boolean(document.querySelector("header.page-head .head-back-btn")),
              segs: document.querySelectorAll(".level-seg").length,
            }));
            ok(
              Math.abs(otherSnap.h - 56) <= 0.5 && otherSnap.title === expectedTitle && otherSnap.hasBack && otherSnap.segs === 0,
              `[${engName}] ${hash} header invalid: ${JSON.stringify(otherSnap)}`,
            );
          }

          // 2) Space states (Fresh, Stale, Problems): sub-line words, menus, role=status, persistence after scroll, and switch stability.
          await setFinState(p, "fresh");
          await p.goto(`${isoUrl}/#/p/${encodeURI("Areas/Finances/Space/index.html")}`);
          await p.waitForSelector('header.page-head[data-who="stacked"] .space-state:not(.stale):not(.problems)', { timeout: 15000 });
          await p.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          await settled(p);
          const finFresh = await p.evaluate(() => ({
            text: document.querySelector("header.page-head .space-state")?.textContent?.trim() ?? "",
            segBox: document.querySelector("header.page-head .level-seg").getBoundingClientRect().toJSON(),
          }));
          ok(/^Fresh\b.*Version \d+$/.test(finFresh.text), `[${engName}] fresh sub-line words (${finFresh.text})`);
          await p.locator("header.page-head .space-state").click();
          await p.waitForSelector('.space-ver-menu[role="dialog"]', { timeout: 5000 });
          await p.keyboard.press("Escape");
          await p.waitForSelector(".space-ver-menu", { state: "detached", timeout: 5000 });

          await setFinState(p, "stale");
          await p.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
          await p.reload();
          await p.waitForSelector('header.page-head[data-who="stacked"] .space-state.stale', { timeout: 15000 });
          await p.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          await settled(p);
          const finFrame = p.frames().find((f) => f.url().includes("/apps/"));
          if (finFrame) await finFrame.evaluate(() => window.scrollTo(0, 400));
          await p.waitForTimeout(80);
          const finStale = await p.evaluate(() => {
            const st = document.querySelector("header.page-head .space-state.stale");
            const lbl = st?.querySelector(".space-state-label");
            const hRect = document.querySelector("header.page-head").getBoundingClientRect();
            return {
              text: st?.textContent?.trim() ?? "",
              headTop: hRect.top,
              cut: Boolean(lbl && lbl.scrollWidth > lbl.clientWidth + 0.5),
              segBox: document.querySelector("header.page-head .level-seg").getBoundingClientRect().toJSON(),
            };
          });
          ok(/^\d+ cards? to update · Version \d+$/.test(finStale.text) && !finStale.cut && finStale.headTop === 0, `[${engName}] stale sub-line after scroll (${JSON.stringify(finStale)})`);
          ok(sameBox(finFresh.segBox, finStale.segBox), `[${engName}] switch box stable Fresh->Stale`);
          await p.locator("header.page-head .space-state.stale").click();
          await p.waitForSelector('.menu:not(.mention-list) button', { timeout: 5000 });
          const staleMenu = await p.evaluate(() => ({
            items: [...document.querySelectorAll(".menu:not(.mention-list) button")].map((b) => b.textContent.trim()),
            hasDivider: Boolean(document.querySelector(".menu:not(.mention-list) hr")),
          }));
          ok(
            staleMenu.items.includes("Ask Finances to update") && staleMenu.items.includes("Versions") && staleMenu.hasDivider,
            `[${engName}] stale menu items (${JSON.stringify(staleMenu)})`,
          );
          await p.locator(".menu:not(.mention-list) button", { hasText: "Versions" }).click();
          await p.waitForSelector('.space-ver-menu[role="dialog"]', { timeout: 5000 });
          await p.keyboard.press("Escape");
          await p.waitForSelector(".space-ver-menu", { state: "detached", timeout: 5000 });

          await setFinState(p, "problems");
          await p.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
          await p.reload();
          await p.waitForSelector('header.page-head[data-who="stacked"] .space-state.problems', { timeout: 15000 });
          await p.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          await settled(p);
          const finFrame2 = p.frames().find((f) => f.url().includes("/apps/"));
          if (finFrame2) await finFrame2.evaluate(() => window.scrollTo(0, 400));
          await p.waitForTimeout(80);
          const finProb = await p.evaluate(() => {
            const st = document.querySelector("header.page-head .space-state.problems");
            const lbl = st?.querySelector(".space-state-label");
            const live = document.querySelector('header.page-head .space-state-live[role="status"]');
            return {
              text: st?.textContent?.trim() ?? "",
              liveText: live?.textContent?.trim() ?? "",
              cut: Boolean(lbl && lbl.scrollWidth > lbl.clientWidth + 0.5),
              segBox: document.querySelector("header.page-head .level-seg").getBoundingClientRect().toJSON(),
            };
          });
          ok(/^\d+ problems? · Version \d+$/.test(finProb.text) && !finProb.cut && finProb.liveText.includes("problem"), `[${engName}] problems sub-line & role=status (${JSON.stringify(finProb)})`);
          ok(sameBox(finFresh.segBox, finProb.segBox), `[${engName}] switch box stable Fresh->Problems`);
          await p.locator("header.page-head .space-state.problems").click();
          await p.waitForSelector(".menu:not(.mention-list) button", { timeout: 5000 });
          const probMenu = await p.evaluate(() => ({
            items: [...document.querySelectorAll(".menu:not(.mention-list) button")].map((b) => b.textContent.trim()),
            hasDivider: Boolean(document.querySelector(".menu:not(.mention-list) hr")),
          }));
          ok(
            probMenu.items.some((t) => /^Go back to version \d+$/.test(t))
            && probMenu.items.includes("Versions")
            && probMenu.hasDivider
            && probMenu.items.length >= 3,
            `[${engName}] problems menu items (${JSON.stringify(probMenu)})`,
          );
          await p.keyboard.press("Escape");
          await p.waitForSelector(".menu:not(.mention-list)", { state: "detached", timeout: 5000 });
          await setFinState(p, "fresh");

          // 3) Floating dock at rest: non-space app has no round button; waiting agent shows dockLine() "Needs your OK" + dot.
          await p.goto(`${isoUrl}/#/p/${encodeURI("Dashboards/Projects board/index.html")}`);
          await p.waitForSelector(".dock.is-floating .field", { timeout: 10000 });
          await settled(p);
          const appDock = await p.evaluate(() => {
            const d = document.querySelector(".dock.is-floating");
            const f = d.querySelector(".field");
            return {
              bg: getComputedStyle(d).backgroundColor,
              fieldH: f.getBoundingClientRect().height,
              fieldW: f.getBoundingClientRect().width,
              dockW: d.getBoundingClientRect().width,
              shadow: getComputedStyle(f).boxShadow,
              roundBtns: d.querySelectorAll(".comment-btn:not(.hidden)").length,
            };
          });
          ok(
            appDock.bg === "rgba(0, 0, 0, 0)"
            && Math.abs(appDock.fieldH - 52) <= 0.5
            && Math.abs(appDock.fieldW - appDock.dockW) <= 1
            && appDock.shadow !== "none"
            && appDock.roundBtns === 0,
            `[${engName}] non-space app floating dock (${JSON.stringify(appDock)})`,
          );

          await p.goto(`${isoUrl}/#/p/${encodeURI("Projects/Q1 Tax Filing/Overview.md")}`);
          await p.waitForSelector(".dock.is-floating .field .dock-dot.needs", { timeout: 10000 });
          const waitingLine = await p.locator(".dock.is-floating .field .dock-text").textContent();
          ok(waitingLine?.trim() === "Needs your OK", `[${engName}] dockLine waiting state (${waitingLine})`);

          // 4) Round button box stability when "Send N" comes & goes, plus More "Discard N comments".
          await p.goto(`${isoUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
          await p.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 10000 });
          await settled(p);
          const noteBefore = await p.evaluate(() => ({
            markBox: document.querySelector(".dock .comment-btn").getBoundingClientRect().toJSON(),
            segBox: document.querySelector("header.page-head .level-seg").getBoundingClientRect().toJSON(),
          }));
          await p.evaluate(async () => {
            for (let i = 1; i <= 2; i++) {
              await fetch("/api/annotations", {
                method: "POST",
                headers: { "content-type": "application/json", "x-peers": "1" },
                body: JSON.stringify({
                  path: "Projects/Website Relaunch/Launch plan.md",
                  client_key: `l5b-e2e-draft-${Date.now()}-${i}`,
                  tool: "select",
                  anchor: { lines: [1, 1], quote: { exact: "Launch" } },
                  instruction: `L5b discard test ${i}`,
                }),
              });
            }
            const s = await import("/web/state.ts");
            await s.loadNotes();
          });
          await p.waitForSelector(".dock .done:not(.hidden)", { timeout: 10000 });
          await settled(p);
          const noteWithDrafts = await p.evaluate(() => ({
            sendText: document.querySelector(".dock .done")?.textContent?.trim() ?? "",
            sendH: document.querySelector(".dock .done").getBoundingClientRect().height,
            markBox: document.querySelector(".dock .comment-btn").getBoundingClientRect().toJSON(),
            segBox: document.querySelector("header.page-head .level-seg").getBoundingClientRect().toJSON(),
          }));
          ok(noteWithDrafts.sendText === "Send 2" && Math.abs(noteWithDrafts.sendH - 52) <= 0.5, `[${engName}] Send 2 pill (${JSON.stringify(noteWithDrafts)})`);
          ok(sameBox(noteBefore.markBox, noteWithDrafts.markBox), `[${engName}] Mark round button stayed put when Send 2 appeared (${JSON.stringify(noteBefore.markBox)} vs ${JSON.stringify(noteWithDrafts.markBox)})`);
          ok(sameBox(noteBefore.segBox, noteWithDrafts.segBox), `[${engName}] switch box stable when drafts added`);

          await p.locator('header.page-head [aria-label="More"]').click();
          await p.waitForSelector('.menu button:has-text("Discard 2 comments")', { timeout: 5000 });
          await p.locator(".menu button", { hasText: "Discard 2 comments" }).click();
          await p.waitForSelector(".dock .done.hidden", { state: "attached", timeout: 10000 });
          await settled(p);
          const markAfterDiscard = await p.evaluate(() => document.querySelector(".dock .comment-btn").getBoundingClientRect().toJSON());
          ok(sameBox(noteBefore.markBox, markAfterDiscard), `[${engName}] Mark round button stayed put after Discard 2 comments`);

          // 5) Mark a note and "Send 1" reaches the agent.
          await p.locator(".dock .comment-btn").click();
          await p.waitForSelector(".dock.is-active", { timeout: 5000 });
          await p.locator('.dock .tool-tab[data-tool="pen"]').click();
          const markRect = await p.evaluate(() => {
            const el = [...document.querySelectorAll(".page-body [data-line]")].find((e) => e.textContent.trim().length > 10);
            const b = (el ?? document.querySelector(".page-body")).getBoundingClientRect();
            return { x: b.left, y: b.top, w: Math.min(b.width, 200), h: Math.min(b.height, 40) };
          });
          await drawEllipse(p, markRect);
          await p.waitForSelector(".popover textarea", { timeout: 10000 });
          await p.fill(".popover textarea", "tighten this sentence");
          await p.locator(".popover button", { hasText: "Add to batch" }).click();
          await p.waitForSelector('.dock.is-active .done:not(.hidden)', { timeout: 10000 });
          ok((await p.locator(".dock.is-active .done").textContent())?.trim() === "Send 1", `[${engName}] marking dock shows Send 1`);
          await p.locator('.dock [aria-label="Stop commenting"]').click();
          await p.waitForSelector(".dock:not(.is-active)", { timeout: 5000 });
          await Promise.all([
            p.waitForResponse((r) => r.url().includes("/api/annotations/send") && r.ok()),
            p.locator(".dock .done").click(),
          ]);
          await p.waitForSelector(".dock .done.hidden", { state: "attached", timeout: 15000 });

          // 6) Space commenting: Comment button, commenting pill, tap card & send, "N open" & More "Comments (N)", space --pk-dock-inset.
          await p.goto(`${isoUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
          await p.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 15000 });
          await p.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          await settled(p);
          const webFrame = p.frames().find((f) => f.url().includes("/apps/"));
          ok(Boolean(webFrame), `[${engName}] space iframe found`);
          await webFrame.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          await p.waitForTimeout(150);
          const spaceRoom = await webFrame.evaluate(() => {
            const cards = [...document.querySelectorAll("[data-card]")];
            return {
              inset: document.documentElement.style.getPropertyValue("--pk-dock-inset").trim(),
              maxBottom: Math.max(...cards.map((c) => c.getBoundingClientRect().bottom)),
            };
          });
          const spaceOuter = await p.evaluate(() => ({
            frameTop: document.querySelector(".app-view .app-frame").getBoundingClientRect().top,
            dockTop: document.querySelector(".dock.is-floating").getBoundingClientRect().top,
          }));
          ok(parseInt(spaceRoom.inset, 10) > 0, `[${engName}] space receives positive --pk-dock-inset (${spaceRoom.inset})`);
          ok(spaceOuter.frameTop + spaceRoom.maxBottom <= spaceOuter.dockTop + 0.5, `[${engName}] last space card clears floating dock (${Math.round(spaceOuter.frameTop + spaceRoom.maxBottom)} vs ${Math.round(spaceOuter.dockTop)})`);
          await webFrame.evaluate(() => window.scrollTo(0, 0));

          // Enter commenting mode, comment on a card, and wait for the demo agent's reply and space reload to settle.
          const appliedBefore = await p.evaluate(async () => {
            const r = await (await fetch(`/api/annotations?path=${encodeURIComponent("Projects/Website Relaunch/Space/index.html")}`)).json();
            return (r.notes ?? []).filter((n) => n.status === "applied").length;
          });
          const roundComment = p.locator(".dock .comment-btn");
          const [forms] = await Promise.all([
            roundComment.evaluate((btn) => new Promise((done) => {
              const dock = btn.closest(".dock");
              const field = dock.querySelector(".field");
              const tools = dock.querySelector(".dock-tools");
              const before = btn.getBoundingClientRect().toJSON();
              btn.addEventListener("click", () => queueMicrotask(() => {
                done([getComputedStyle(field).display, getComputedStyle(tools).display,
                  JSON.stringify(before) === JSON.stringify(btn.getBoundingClientRect().toJSON()),
                  dock.querySelectorAll(".comment-btn").length]);
              }), { once: true });
            })),
            roundComment.click(),
          ]);
          ok(forms.join(",") === "none,flex,true,1", `[${engName}] one dock form and a fixed Comment/Stop box (${forms.join(", ")})`);
          const spaceTools = await p.locator(".dock.is-active .dock-draw-tools .tool-tab:visible").evaluateAll(
            (buttons) => buttons.map((button) => button.dataset.tool),
          );
          ok(spaceTools.join(",") === "point,pen,arrow,eraser", `[${engName}] commenting dock tools (${spaceTools.join(", ")})`);
          await waitForAsync(p, async () => {
            const { store } = await import("/web/state.ts");
            return store.get().tool === "point" && !("commenting" in store.get());
          }, undefined, `the dock to enter the Point tool using the shared tool state in ${engName}`);
          await p.keyboard.press("v");
          await p.waitForSelector(".dock:not(.is-active)");
          await p.frameLocator(".app-frame").locator("html:not(.pk-commenting)").waitFor({ state: "attached" });
          await roundComment.click();
          await p.frameLocator(".app-frame").locator("html.pk-commenting").waitFor({ state: "attached" });
          await p.frameLocator(".app-frame").locator("[data-card='timeline']").click();
          await p.waitForSelector(".comment-pop textarea", { timeout: 10000 });
          await p.fill(".comment-pop textarea", `Confirm final launch date (${engName})`);
          await p.locator(".comment-pop button", { hasText: "Send" }).click();
          await p.waitForSelector(".comment-pop", { state: "detached", timeout: 10000 });
          // Wait for this run's comment to settle to Applied and for dockLine() unread reply to show.
          await waitForAsync(p, async (want) => {
            const r = await (await fetch(`/api/annotations?path=${encodeURIComponent("Projects/Website Relaunch/Space/index.html")}`)).json();
            return (r.notes ?? []).filter((n) => n.status === "applied").length >= want;
          }, appliedBefore + 1, `the new Timeline comment to be Applied in ${engName}`, 15_000);
          await p.waitForFunction(
            () => document.querySelector(".dock.is-floating .field .dock-dot.replied")
              && (document.querySelector(".dock.is-floating .field .dock-text")?.textContent ?? "").includes("Timeline"),
            null,
            { timeout: 15000 },
          );
          const replyLine = (await p.locator(".dock.is-floating .field .dock-text").textContent())?.trim() ?? "";
          ok(replyLine.includes("Timeline"), `[${engName}] dockLine unread reply (${replyLine})`);
          await p.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          await p.waitForTimeout(300);

          // Ensure an open card comment stays open even after scripted run completes.
          await p.evaluate(async () => {
            const k = `l5b-open-comment-${Date.now()}`;
            await fetch("/api/annotations", {
              method: "POST",
              headers: { "content-type": "application/json", "x-peers": "1" },
              body: JSON.stringify({
                path: "Projects/Website Relaunch/Space/index.html",
                client_key: k,
                tool: "select",
                anchor: { card: "timeline", label: "Timeline", quote: { exact: `nonexistent-l5b-${Date.now()}` } },
                instruction: "Keep timeline open for review",
              }),
            });
            await fetch("/api/annotations/send", {
              method: "POST",
              headers: { "content-type": "application/json", "x-peers": "1" },
              body: JSON.stringify({
                path: "Projects/Website Relaunch/Space/index.html",
                keys: [k],
                idempotency_key: `l5b-open-send-${Date.now()}`,
              }),
            });
            const s = await import("/web/state.ts");
            await s.loadNotes();
          });
          // Back at rest after sending a card comment: round Comment button shows the open badge.
          await p.waitForSelector(".dock .comment-btn .count:not(.hidden)", { timeout: 10000 });
          const badgeText = (await p.locator(".dock .comment-btn .count:not(.hidden)").textContent())?.trim() ?? "";
          ok(Number(badgeText) >= 1, `[${engName}] Comment round button shows open badge (${badgeText})`);

          // Re-enter commenting mode: dock shows "N open", which opens Comments in the chat sheet.
          await p.locator(".dock .comment-btn").click();
          await p.waitForSelector(".dock.is-active .dock-open-comments:not(.hidden)", { timeout: 10000 });
          const openBtnText = (await p.locator(".dock.is-active .dock-open-comments").textContent())?.trim() ?? "";
          ok(/^\d+ open$/.test(openBtnText), `[${engName}] commenting dock shows N open (${openBtnText})`);
          // A live edit must keep the dock in commenting mode and re-arm the replacement frame.
          const openBtn = p.locator(".dock.is-active .dock-open-comments");
          const openBox = await openBtn.evaluate((el) => el.getBoundingClientRect().toJSON());
          const spaceIndex = join(isoVault, "Projects/Website Relaunch/Space/index.html");
          const marker = `<span hidden data-l5b-reloaded="${engName}"></span>`;
          writeFileSync(spaceIndex, readFileSync(spaceIndex, "utf8").replace("</body>", `${marker}\n</body>`));
          const newFrame = p.frameLocator(".app-frame");
          await newFrame.locator(`html.pk-commenting [data-l5b-reloaded="${engName}"]`).waitFor({ state: "attached", timeout: 10000 });
          const reloadedOpenBox = await openBtn.evaluate((el) => el.getBoundingClientRect().toJSON());
          ok(sameBox(openBox, reloadedOpenBox), `[${engName}] N open stays in place after space reload (${JSON.stringify(openBox)} vs ${JSON.stringify(reloadedOpenBox)})`);
          await openBtn.click();
          await waitForAsync(p, async () => {
            const s = await import("/web/state.ts");
            return s.store.get().screen === "chat" && s.store.get().paneTab === "comments";
          }, undefined, `the dock button to open chat on the Comments tab in ${engName}`, 5_000);
          await p.locator('.bot-pane [aria-label="Close chat"]:visible').first().click();
          await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });
          await p.locator('.dock [aria-label="Stop commenting"]').click();
          await p.waitForSelector(".dock:not(.is-active)", { timeout: 5000 });

          // More "Comments (N)" opens comments tab in chat sheet.
          await p.locator('header.page-head [aria-label="More"]').click();
          await p.waitForSelector('.menu button:has-text("Comments (")', { timeout: 5000 });
          await p.locator(".menu button", { hasText: /^Comments \(\d+\)$/ }).click();
          await waitForAsync(p, async () => {
            const s = await import("/web/state.ts");
            return s.store.get().screen === "chat" && s.store.get().paneTab === "comments";
          }, undefined, `the More menu to open chat on the Comments tab in ${engName}`, 5_000);
          await p.locator('.bot-pane [aria-label="Close chat"]:visible').first().click();
          await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page", null, { timeout: 5000 });

          // Keyboard up hides floating dock and clears space --pk-dock-inset.
          await p.evaluate(async () => {
            const vv = window.visualViewport;
            if (!vv) return;
            window.__l5bVvH = Object.getOwnPropertyDescriptor(vv, "height");
            window.__l5bVvT = Object.getOwnPropertyDescriptor(vv, "offsetTop");
            Object.defineProperty(vv, "height", { configurable: true, get: () => 360 });
            Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
            vv.dispatchEvent(new Event("resize"));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          });
          await p.waitForSelector(".dock.is-floating.hidden", { state: "attached", timeout: 5000 });
          await p.waitForTimeout(100);
          const curFrame = p.frames().find((f) => f.url().includes("/apps/"));
          ok(Boolean(curFrame), `[${engName}] space iframe still attached for keyboard inset check`);
          const insetKb = await curFrame.evaluate(() => document.documentElement.style.getPropertyValue("--pk-dock-inset").trim());
          ok(insetKb === "", `[${engName}] keyboard up clears space --pk-dock-inset (${insetKb})`);
          await p.evaluate(async () => {
            const vv = window.visualViewport;
            if (!vv) return;
            if (window.__l5bVvH) Object.defineProperty(vv, "height", window.__l5bVvH);
            else Object.defineProperty(vv, "height", { configurable: true, get: () => window.innerHeight });
            if (window.__l5bVvT) Object.defineProperty(vv, "offsetTop", window.__l5bVvT);
            else Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
            delete window.__l5bVvH;
            delete window.__l5bVvT;
            vv.dispatchEvent(new Event("resize"));
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          });
          await p.waitForSelector(".dock.is-floating:not(.hidden)", { timeout: 5000 });

          // 7) Last line of a long note scrolls clear of the floating dock.
          await p.goto(`${isoUrl}/#/p/${encodeURI("Projects/Website Relaunch/Long phone note.md")}`);
          await p.waitForSelector('.page-body >> text=END_OF_LONG_PHONE_NOTE', { timeout: 10000 });
          await p.waitForSelector(".dock.is-floating:not(.hidden)", { timeout: 10000 });
          await settled(p);
          const longNoteClear = await p.evaluate(() => {
            const scroll = document.querySelector(".page-scroll");
            scroll.scrollTop = scroll.scrollHeight;
            const last = [...document.querySelectorAll(".page-body p")].find((el) => el.textContent.includes("END_OF_LONG_PHONE_NOTE"));
            const dock = document.querySelector(".dock.is-floating");
            return {
              lastBottom: last ? last.getBoundingClientRect().bottom : 9999,
              dockTop: dock ? dock.getBoundingClientRect().top : 0,
            };
          });
          ok(
            longNoteClear.lastBottom <= longNoteClear.dockTop - 16,
            `[${engName}] last line of long note clears floating dock (${Math.round(longNoteClear.lastBottom)} vs dock top ${Math.round(longNoteClear.dockTop)})`,
          );
        } finally {
          await ctx.close();
        }
      };

      await runJourney("webkit", webkit);
      await runJourney("chromium", browser);
    }, (isoVault) => {
      const paras = ["# Long phone note\n"];
      for (let i = 1; i <= 55; i++) {
        paras.push(`Paragraph ${i}: Enough body lines to scroll well past the phone viewport and check bottom dock clearance.`);
      }
      paras.push("END_OF_LONG_PHONE_NOTE");
      writeFileSync(join(isoVault, "Projects/Website Relaunch/Long phone note.md"), `${paras.join("\n\n")}\n`);
    });
  });

  await stage("phone L5b matrix: 320, 360, 393, 430 px with demo & 60-char name, 120 notes, 150 sources (Chromium & WebKit)", async () => {
    const LONG_NAME = "Website Relaunch Planning And Cross Team Launch Coordination";
    ok(LONG_NAME.length === 60, `LONG_NAME length = 60 (got ${LONG_NAME.length})`);
    await withIsolatedServer("", async ({ baseUrl: isoUrl, pairUrl: isoPair, vaultDir: isoVault }) => {
      const pairCtx = await browser.newContext({ viewport: { width: 393, height: 852 }, serviceWorkers: "block" });
      try {
      const pairPage = await pairCtx.newPage();
      watch(pairPage, "l5b-matrix-pair");
      await pairPage.goto(isoPair);
      await pairPage.waitForSelector("#app");
      const isoCookies = await pairCtx.cookies();
      const webId = await pairPage.evaluate(async () => {
        const res = await (await fetch("/api/state", { headers: { "x-peers": "1" } })).json();
        return (res.bots ?? []).find((b) => b.name === "Website Relaunch")?.id ?? "";
      });
      ok(Boolean(webId), "L5b matrix found Website Relaunch bot");

      const setName = async (name) => {
        const res = await pairPage.evaluate(async ({ id, n }) => {
          const r = await fetch(`/api/bots/${encodeURIComponent(id)}`, {
            method: "PATCH",
            headers: { "content-type": "application/json", "x-peers": "1" },
            body: JSON.stringify({ name: n }),
          });
          return r.status;
        }, { id: webId, n: name });
        ok(res === 200, `rename Website Relaunch to ${name.length} chars failed (${res})`);
      };

      const webSpacePath = "Projects/Website Relaunch/Space/index.html";
      const webLaunchPath = "Projects/Website Relaunch/Launch plan.md";
      const origLaunch = readFileSync(join(isoVault, webLaunchPath), "utf8");
      const origWebSpace = readFileSync(join(isoVault, webSpacePath), "utf8");

      const setWebFreshness = async (stale) => {
        if (stale) {
          await writeIndexedFixture(pairPage, isoVault, webLaunchPath, `${origLaunch}\n- matrix stale ${Date.now()}\n`);
        } else {
          await writeIndexedFixture(pairPage, isoVault, webLaunchPath, origLaunch);
          await writeIndexedFixture(pairPage, isoVault, webSpacePath, `${origWebSpace}\n<!-- matrix fresh ${Date.now()} -->\n`);
        }
        await waitForL5bFixture(pairPage, `/api/bots/${encodeURIComponent(webId)}/space`, ({ check: c }) => {
          if (!c || !c.ok) return false;
          const cnt = (c.cards ?? []).filter((x) => x.stale).length;
          return stale ? cnt > 0 : cnt === 0;
        }, `Website Relaunch space to be ${stale ? "stale" : "fresh"}`);
      };

      const widths = [320, 360, 393, 430];
      const views = [
        { tag: "space-fresh", hash: `#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`, wait: 'header.page-head[data-who="stacked"] .space-state:not(.stale):not(.problems)', hasMore: true, stale: false },
        { tag: "space-stale", hash: `#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`, wait: 'header.page-head[data-who="stacked"] .space-state.stale', hasMore: true, stale: true },
        { tag: "note", hash: `#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`, wait: 'header.page-head[data-who="stacked"] .page-sub.is-path', hasMore: true, stale: null },
        { tag: "sources", hash: `#/sources/${encodeURIComponent(webId)}`, wait: ".sources-view", hasMore: false, stale: null },
      ];

      let cells = 0;
      const fails = [];
      for (const [engName, engBrowser] of [["chromium", browser], ["webkit", webkit]]) {
        const ctx = await engBrowser.newContext({
          viewport: { width: 393, height: 852 },
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
          colorScheme: "light",
          serviceWorkers: "block",
        });
        await ctx.addCookies(isoCookies);
        const p = await ctx.newPage();
        watch(p, `l5b-matrix-${engName}`);
        try {
          for (const [nameTag, nameVal] of [["demo", "Website Relaunch"], ["60ch", LONG_NAME]]) {
            await setName(nameVal);
            for (const v of views) {
              if (v.stale !== null) await setWebFreshness(v.stale);
              await p.goto(`${isoUrl}/${v.hash}`);
              await p.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
              await p.reload();
              await p.waitForSelector(v.wait, { timeout: 15000 });
              await Promise.all(["notes", "sources"].map((level) =>
                p.waitForSelector(`header.page-head .level-seg button[data-level="${level}"] .count`, { timeout: 15000 }),
              ));
              for (const w of widths) {
                await p.setViewportSize({ width: w, height: 852 });
                await settled(p);
                await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
                cells++;
                const m = await p.evaluate(({ hasMore, wantStale }) => {
                  const head = document.querySelector("header.page-head");
                  const row = head?.querySelector(":scope > .page-head-row");
                  const rr = row.getBoundingClientRect();
                  const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 0.5;
                  const rowOverflow = row.scrollWidth > row.clientWidth + 0.5;
                  // Check visible parts of title row do not overlap.
                  const parts = [];
                  for (const sel of [".head-back-btn", ".crew", ".page-who", ".page-actions"]) {
                    const el = row.querySelector(sel);
                    if (!el) continue;
                    const cs = getComputedStyle(el);
                    if (cs.display === "none" || cs.visibility === "hidden") continue;
                    const r = el.getBoundingClientRect();
                    if (r.width > 0.5 && r.height > 0.5) parts.push({ sel, r });
                  }
                  let overlap = "";
                  for (let i = 0; i < parts.length; i++) {
                    for (let j = i + 1; j < parts.length; j++) {
                      const a = parts[i].r;
                      const b = parts[j].r;
                      if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
                        overlap = `${parts[i].sel} vs ${parts[j].sel}`;
                      }
                    }
                  }
                  const more = row.querySelector('.page-actions [aria-label="More"]');
                  const mr = more ? more.getBoundingClientRect() : null;
                  const moreOk = !hasMore || Boolean(mr && mr.width >= 43.95 && mr.left >= rr.left - 0.5 && mr.right <= rr.right + 0.5 && mr.top >= rr.top - 0.5 && mr.bottom <= rr.bottom + 0.5);
                  const agent = row.querySelector(".page-agent");
                  const ar = agent ? agent.getBoundingClientRect() : null;
                  const agentCut = Boolean(agent && agent.scrollWidth > agent.clientWidth + 0.5);
                  const cutNameOk = !agentCut || Boolean(ar && ar.width >= 63.5);
                  const notesCount = head.querySelector('.level-seg button[data-level="notes"] .count')?.textContent?.trim() ?? "";
                  const sourcesCount = head.querySelector('.level-seg button[data-level="sources"] .count')?.textContent?.trim() ?? "";
                  const staleLbl = wantStale ? row.querySelector(".space-state.stale .space-state-label") : null;
                  const staleCut = Boolean(staleLbl && staleLbl.scrollWidth > staleLbl.clientWidth + 0.5);
                  return { docOverflow, rowOverflow, overlap, moreOk, cutNameOk, agentW: ar ? Math.round(ar.width * 10) / 10 : 0, notesCount, sourcesCount, staleCut };
                }, { hasMore: v.hasMore, wantStale: v.stale === true });
                const bad = [];
                if (m.docOverflow) bad.push("docOverflow");
                if (m.rowOverflow) bad.push("rowOverflow");
                if (m.overlap) bad.push(`overlap(${m.overlap})`);
                if (!m.moreOk) bad.push("moreClipped");
                if (!m.cutNameOk) bad.push(`cutName=${m.agentW}<64`);
                if (m.notesCount !== "99+" || m.sourcesCount !== "99+") bad.push(`counts=${m.notesCount}/${m.sourcesCount}`);
                if (m.staleCut) bad.push("staleCut");
                if (bad.length) fails.push(`[${engName}] ${w}px ${nameTag} ${v.tag}: ${bad.join(",")}`);
              }
            }
          }
        } finally {
          await ctx.close();
        }
      }
      console.log(`    L5b phone matrix: ${cells} cells (Chromium + WebKit, 320/360/393/430, demo+60ch, 120 notes, 150 sources), fails=${fails.length}`);
      ok(cells === 64, `expected 64 L5b matrix cells, got ${cells}`);
      ok(fails.length === 0, `L5b phone matrix failed (${fails.length}): ${fails.slice(0, 6).join(" | ")}`);
      } finally {
        await pairCtx.close();
      }
    }, (isoVault) => {
      // 3 demo + 147 = 150 sources; 4 demo + 116 = 120 notes.
      const links = [];
      for (let i = 1; i <= 147; i++) {
        const n = String(i).padStart(3, "0");
        writeFileSync(join(isoVault, `Sources/Matrix src ${n}.md`), `# Matrix src ${n}\n`);
        links.push(`- [[Sources/Matrix src ${n}]]`);
      }
      for (let i = 1; i <= 116; i++) {
        const n = String(i).padStart(3, "0");
        writeFileSync(join(isoVault, `Projects/Website Relaunch/Matrix note ${n}.md`), `# Matrix note ${n}\n\n${i === 1 ? links.join("\n") : "body"}\n`);
      }
    });
  });

  const runL5cDraftHandoff = async (p, label) => {
    const path = "Projects/Website Relaunch/Launch plan.md";
    await p.goto("about:blank");
    await p.goto(`${baseUrl}/#/p/${encodeURI(path)}`);
    await waitForAsync(p, async (wanted) => {
      const { store } = await import("/web/state.ts");
      const state = store.get();
      return state.page?.path === wanted && state.botId && state.threadsBot === state.botId;
    }, path, `${label}: the note and its chat list to load before opening the dock`);
    await p.locator(".dock .field").click();
    const input = p.locator('.bot-pane[data-chat-form="phone"] .composer textarea');
    await input.waitFor();
    const prior = await p.evaluate(async (text) => {
      const { store, sendNewMessage, loadThreads } = await import("/web/state.ts");
      window.phoneChatTestState = () => store.get();
      const botId = store.get().botId;
      const history = Array.from({ length: 30 }, (_, i) => `History paragraph ${i + 1}`).join("\n\n");
      const { threadId } = await sendNewMessage(botId, `${text}\n\n${history}`);
      await loadThreads(botId);
      return { botId, threadId, title: store.get().threads.find((t) => t.id === threadId).title };
    }, `Older chat for ${label}`);
    const more = p.locator(".bot-head").getByRole("button", { name: "More", exact: true });
    const menu = p.getByRole("menu");
    const pick = async (title) => {
      await p.locator(".bot-head .conv-current").click();
      await p.locator(".conv-list").getByText(title, { exact: true }).click();
      await input.waitFor();
    };
    const waitForDraft = async (text) => {
      try {
        await p.waitForFunction(
          (v) => document.querySelector(".bot-pane .composer textarea")?.value === v,
          text,
          { timeout: 10000 },
        );
      } catch (err) {
        throw new Error(`${label}: expected draft ${JSON.stringify(text)}, saw ${JSON.stringify(await input.inputValue())}`, { cause: err });
      }
    };
    const postUrl = `**/api/bots/${prior.botId}/messages`;
    const runUrl = `**/api/bots/${prior.botId}/run`;
    const threadView = (scroll = false) => p.locator(".bot-pane .thread").evaluate((el, scroll) => {
      if (scroll) el.scrollTop = 40;
      return { content: el.textContent, scrollTop: el.scrollTop };
    }, scroll);
    // Reuse a known conversation here so Run now can exercise a destination with a draft.
    const runRoute = (route) => route.fulfill({ json: { thread_id: prior.threadId } });
    await p.route(runUrl, runRoute);
    try {
      for (const routeName of ["list", "Run now"]) {
        for (const succeeds of [true, false]) {
          const first = `${label}: ${routeName} ${succeeds ? "accepted" : "failed"}`;
          const next = "Typed while the send waits";
          const priorText = `Draft already in ${routeName}`;
          const failure = `Held chat message failed for ${routeName}`;
          await pick(prior.title);
          await input.fill(priorText);
          await more.click();
          await menu.getByRole("menuitem", { name: "New conversation", exact: true }).click();
          ok(await input.inputValue() === "", `${label}: new draft starts empty`);
          const arrived = Promise.withResolvers();
          const release = Promise.withResolvers();
          const completed = Promise.withResolvers();
          let pending = false;
          let createdId;
          const postRoute = async (route) => {
            pending = true;
            arrived.resolve(route.request().postDataJSON());
            await release.promise;
            try {
              if (succeeds) {
                const response = await route.fetch();
                createdId = (await response.json()).thread_id;
                await route.fulfill({ response });
              } else await route.fulfill({ status: 503, json: { error: failure } });
            } finally {
              completed.resolve();
            }
          };
          probing = !succeeds;
          await p.route(postUrl, postRoute);
          try {
            const post = p.waitForRequest((req) => req.url().endsWith(`/api/bots/${prior.botId}/messages`), { timeout: 10000 });
            await input.fill(first);
            await p.locator(".bot-pane .composer .send-btn").click();
            await post;
            ok(!(await arrived.promise).thread_id, `${label}: first message should create its own thread`);
            await input.fill(next);
            if (routeName === "list") await pick(prior.title);
            else {
              await waitForAsync(p, async (id) => {
                const { store } = await import("/web/state.ts");
                return store.get().bots.some((b) => b.id === id && b.state !== "working");
              }, prior.botId, `${label}: the agent to finish working before Run now`, 15_000);
              await more.click();
              await menu.getByRole("menuitem", { name: "Run now", exact: true }).click();
              await p.locator(".bot-head .conv-current").getByText(prior.title, { exact: true }).waitFor();
            }
            const shown = await input.inputValue();
            ok(shown === priorText, `${label}: ${routeName} showed ${JSON.stringify(shown)} instead of ${JSON.stringify(priorText)}`);
            if (succeeds) {
              await p.waitForFunction((id) => {
                const conversation = window.phoneChatTestState().conversation;
                return conversation?.thread.id === id && conversation.thread.state !== "working"
                  && conversation.messages.some((m) => m.role === "bot" && !m.streaming);
              }, prior.threadId);
              await input.evaluate((el) => {
                el.focus();
                el.setSelectionRange(el.value.length, el.value.length);
              });
              await p.keyboard.type("01234");
              const before = await threadView(true);
              ok(before.scrollTop > 0, `${label}: expected a scrollable thread before the send settled`);
              release.resolve();
              await completed.promise;
              ok(createdId, `${label}: first send returned no conversation ID`);
              const created = await p.waitForFunction((id) => window.phoneChatTestState().threads.find((t) => t.id === id)?.title,
                createdId);
              await p.keyboard.type("56789");
              const selected = await p.evaluate(async () => (await import("/web/state.ts")).store.get().threadId);
              ok(selected === prior.threadId && await input.inputValue() === `${priorText}0123456789`,
                `${label}: send answer switched conversations or split the typed keys (${JSON.stringify(await input.inputValue())})`);
              const after = await threadView();
              ok(after.content === before.content && after.scrollTop === before.scrollTop,
                `${label}: send answer changed the selected thread's content or scroll (${before.scrollTop} to ${after.scrollTop})`);
              const newTitle = await created.jsonValue();
              await p.locator(".bot-head .conv-current").click();
              await p.locator(".conv-list .conv-row.unread", { has: p.getByText(newTitle, { exact: true }) })
                .locator(".conv-open").click();
              await waitForDraft(next);
            } else {
              await input.fill(`${priorText}!`);
              release.resolve();
              await p.getByText(failure, { exact: true }).waitFor();
              ok(await input.inputValue() === `${priorText}!`, `${label}: failed send changed the open draft`);
              await p.locator(".bot-head .conv-current").click();
              await p.locator(".conv-row-draft .conv-open", { hasText: first }).click();
              await waitForDraft(`${first}\n\n${next}`);
            }
            await input.fill("");
            console.log(`    ${label}: ${routeName}, send ${succeeds ? "accepted" : "failed"}, both drafts kept`);
          } finally {
            release.resolve();
            if (pending) await completed.promise;
            await p.unroute(postUrl, postRoute);
            probing = false;
          }
        }
      }
    } finally {
      await p.unroute(runUrl, runRoute);
    }

    // The same draft can take its server ID without changing the composer or thread DOM.
    await more.click();
    await menu.getByRole("menuitem", { name: "New conversation", exact: true }).click();
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    const resumeList = Promise.withResolvers();
    const threadsUrl = `**/api/bots/${prior.botId}/threads`;
    const holdList = async (route) => { await resumeList.promise; await route.continue(); };
    const holdFirst = async (route) => {
      arrived.resolve();
      await release.promise;
      await route.fulfill({ json: { thread_id: "adopted-phone-chat", mentioned: [] } });
    };
    await p.route(postUrl, holdFirst);
    await p.route(threadsUrl, holdList);
    try {
      await input.fill(Array.from({ length: 30 }, (_, i) => `Earlier paragraph ${i + 1}`).join("\n\n"));
      await p.locator(".bot-pane .composer .send-btn").click();
      await arrived.promise;
      await p.locator(".bot-pane .thread .msg.mine.pending").waitFor();
      await input.fill("A draft with a selected word");
      await input.evaluate((el) => {
        el.setSelectionRange(13, 21, "backward");
        const thread = document.querySelector(".bot-pane .thread");
        thread.scrollTop = 40;
        window.adoptionView = { el, thread, msg: thread.querySelector(".msg.mine"), scrollTop: thread.scrollTop };
      });
      release.resolve();
      await p.waitForFunction(() => window.phoneChatTestState().threadId === "adopted-phone-chat");
      ok(await input.evaluate((el) => {
        const { el: before, thread, msg, scrollTop } = window.adoptionView;
        return el === before && document.activeElement === el && el.selectionStart === 13 && el.selectionEnd === 21
          && el.selectionDirection === "backward" && scrollTop > 0 && thread.scrollTop === scrollTop
          && msg?.isConnected && el.value === "A draft with a selected word";
      }), `${label}: taking the server ID moved the caret or the visible thread`);
    } finally {
      // The test ID is synthetic, so leave this page before letting its list request run.
      await p.goto("about:blank");
      release.resolve();
      resumeList.resolve();
      await p.unroute(postUrl, holdFirst);
      await p.unroute(threadsUrl, holdList);
    }
  };

  const runL5cPhoneChatJourney = async (p, engineLabel) => {
    const LAUNCH_HASH = `#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`;
    const HEALTH_HASH = `#/p/${encodeURI("Areas/Health/Weekly review.md")}`;
    const SPACE_HASH = `#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`;

    // 1. One-row 56 px head with four parts, no "+", and New conversation in More & list.
    await p.setViewportSize({ width: 393, height: 852 });
    await p.goto(`${baseUrl}/${LAUNCH_HASH}`);
    await p.waitForSelector(".dock .field");
    await p.locator(".dock .field").click();
    await p.waitForSelector('.bot-pane[data-chat-form="phone"] .composer textarea');
    await settled(p);

    const headInfo = await p.evaluate(() => {
      const head = document.querySelector(".bot-pane .bot-head");
      const crew = head?.querySelector(".crew");
      const name = head?.querySelector(".who .name");
      const conv = head?.querySelector(".who button.conv-current");
      const more = head?.querySelector('button[aria-label="More"]');
      const close = head?.querySelector('button[aria-label="Close chat"]');
      const plus = head?.querySelector('button[aria-label="New conversation"]');
      const tabs = document.querySelector(".bot-pane .pane-tabs");
      const hr = head?.getBoundingClientRect();
      const cr = crew?.getBoundingClientRect();
      return {
        headH: hr ? Math.round(hr.height) : 0,
        crewW: cr ? Math.round(cr.width) : 0,
        crewH: cr ? Math.round(cr.height) : 0,
        hasName: Boolean(name?.textContent?.trim()),
        hasConv: Boolean(conv),
        hasMore: Boolean(more),
        hasClose: Boolean(close),
        hasPlus: Boolean(plus),
        tabsHidden: !tabs || getComputedStyle(tabs).display === "none",
      };
    });
    ok(
      headInfo.headH === 56 && headInfo.crewW === 36 && headInfo.crewH === 36
        && headInfo.hasName && headInfo.hasConv && headInfo.hasMore && headInfo.hasClose
        && !headInfo.hasPlus && headInfo.tabsHidden,
      `${engineLabel}: phone chat head contract failed (${JSON.stringify(headInfo)})`,
    );

    // "New conversation" is the first item of More
    await p.locator(".bot-head [aria-label='More']").click();
    await p.waitForSelector(".menu[role='menu'] button");
    const firstMoreItem = (await p.locator(".menu[role='menu'] button").first().textContent())?.trim();
    ok(firstMoreItem === "New conversation", `${engineLabel}: first More item should be New conversation (got ${firstMoreItem})`);
    await p.locator(".menu[role='menu'] button").first().click();
    await p.waitForSelector(".bot-head .conv-current .conv-title.placeholder");

    // "New conversation" is the first row of the conversation list
    await p.locator(".bot-head .conv-current").click();
    await p.waitForSelector(".conv-list .conv-row");
    const firstListRow = (await p.locator(".conv-list .conv-row .conv-name").first().textContent())?.trim();
    ok(firstListRow === "New conversation", `${engineLabel}: first list row should be New conversation (got ${firstListRow})`);
    // Pick an existing conversation if available, else New conversation
    const existingRows = p.locator(".conv-list .conv-row:not(.conv-row-new,.conv-row-draft) .conv-open");
    if ((await existingRows.count()) > 0) {
      await existingRows.first().click();
    } else {
      await p.locator(".conv-list .conv-row-new .conv-open").click();
    }
    await p.waitForSelector(".bot-pane .composer textarea");
    await p.waitForTimeout(60);

    // 2. Composer layout, chips rule, Add menu, nothing moves under a finger.
    await p.evaluate(() => {
      const ta = document.querySelector(".bot-pane .composer textarea");
      if (ta instanceof HTMLElement) ta.blur();
    });
    await p.waitForTimeout(40);
    const compRest = await p.evaluate(() => {
      const add = document.querySelector(".bot-pane .composer-row button.composer-add");
      const ta = document.querySelector(".bot-pane .composer-row textarea");
      const send = document.querySelector(".bot-pane .composer-row button.send-btn");
      const model = document.querySelector(".bot-pane button.model-chip");
      const chips = document.querySelector(".bot-pane .ctx-chips");
      const mention = document.querySelector(".bot-pane .mention-btn");
      const hint = document.querySelector(".bot-pane .composer-hint");
      const taCs = ta ? getComputedStyle(ta) : null;
      return {
        hasAdd: Boolean(add && add.getAttribute("aria-haspopup") === "menu"),
        hasMention: Boolean(mention),
        hasHint: Boolean(hint),
        taFont: taCs ? parseFloat(taCs.fontSize) : 0,
        taRect: ta?.getBoundingClientRect().toJSON(),
        sendRect: send?.getBoundingClientRect().toJSON(),
        modelRect: model?.getBoundingClientRect().toJSON(),
        chipsHidden: !chips || chips.classList.contains("hidden") || getComputedStyle(chips).display === "none",
      };
    });
    ok(
      compRest.hasAdd && !compRest.hasMention && !compRest.hasHint
        && compRest.taFont >= 16 && Math.round(compRest.taRect?.height ?? 0) === 44
        && compRest.chipsHidden && (compRest.modelRect?.height ?? 0) >= 43.9,
      `${engineLabel}: composer at rest invalid (${JSON.stringify(compRest)})`,
    );

    // Focusing shows chips above the row without moving textarea or send button.
    await p.locator(".bot-pane .composer textarea").focus();
    await p.waitForSelector(".bot-pane .ctx-chips:not(.hidden) .ctx-chip");
    const compFocused = await p.evaluate(() => ({
      taRect: document.querySelector(".bot-pane .composer-row textarea")?.getBoundingClientRect().toJSON(),
      sendRect: document.querySelector(".bot-pane .composer-row button.send-btn")?.getBoundingClientRect().toJSON(),
    }));
    ok(
      Math.abs(compFocused.sendRect.top - compRest.sendRect.top) < 0.5
        && Math.abs(compFocused.sendRect.left - compRest.sendRect.left) < 0.5
        && Math.abs(compFocused.taRect.top - compRest.taRect.top) < 0.5
        && Math.abs(compFocused.taRect.bottom - compRest.taRect.bottom) < 0.5,
      `${engineLabel}: chips moved textarea or send button (${JSON.stringify({ compRest, compFocused })})`,
    );

    // Growing textarea (3 lines) does not move send button.
    await p.fill(".bot-pane .composer textarea", "Line 1\nLine 2\nLine 3");
    const compGrown = await p.evaluate(() => ({
      taH: document.querySelector(".bot-pane .composer-row textarea")?.getBoundingClientRect().height ?? 0,
      sendRect: document.querySelector(".bot-pane .composer-row button.send-btn")?.getBoundingClientRect().toJSON(),
    }));
    ok(
      compGrown.taH > 55
        && Math.abs(compGrown.sendRect.top - compRest.sendRect.top) < 0.5
        && Math.abs(compGrown.sendRect.left - compRest.sendRect.left) < 0.5,
      `${engineLabel}: growing textarea moved send button (${JSON.stringify({ compRest: compRest.sendRect, compGrown })})`,
    );
    await p.fill(".bot-pane .composer textarea", "");

    // Add menu: 4 items (Attach image or file…, This page checked, Mention an agent…, Model: …)
    await p.locator(".bot-pane button.composer-add").click();
    await p.waitForSelector(".menu[role='menu'] button");
    const addItems = await p.evaluate(() =>
      [...document.querySelectorAll(".menu[role='menu'] button")].map((b) => ({
        text: (b.textContent ?? "").trim(),
        checked: b.getAttribute("aria-checked"),
      })),
    );
    ok(
      addItems.length === 4
        && addItems[0].text === "Attach image or file…"
        && addItems[1].text === "This page" && addItems[1].checked === "true"
        && addItems[2].text === "Mention an agent…"
        && addItems[3].text.startsWith("Model: "),
      `${engineLabel}: Add menu items mismatch (${JSON.stringify(addItems)})`,
    );
    // Uncheck "This page" -> chip disappears, no "+ page" chip
    await p.locator(".menu[role='menu'] button", { hasText: "This page" }).click();
    await p.waitForSelector(".bot-pane .ctx-chips.hidden", { state: "attached" });
    ok((await p.locator(".bot-pane .ctx-chips button", { hasText: "+ page" }).count()) === 0, `${engineLabel}: no '+ page' chip in phone form`);
    // Re-attach "This page"
    await p.locator(".bot-pane button.composer-add").click();
    await p.waitForSelector(".menu[role='menu'] button");
    await p.locator(".menu[role='menu'] button", { hasText: "This page" }).click();
    await p.locator(".bot-pane .composer textarea").focus();
    await p.waitForSelector(".bot-pane .ctx-chips:not(.hidden) .ctx-chip");

    // 3. Enter adds a line on phone (no fine pointer); Send button sends.
    await p.locator(".bot-pane .composer textarea").focus();
    await p.fill(".bot-pane .composer textarea", "Phone line A");
    await p.keyboard.press("Enter");
    await p.keyboard.type("Phone line B");
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === "Phone line A\nPhone line B", `${engineLabel}: Enter should add newline on phone`);
    await p.locator(".bot-pane .composer .send-btn").click();
    await p.waitForSelector(".bot-pane .msg.mine .bubble >> text=Phone line A", { timeout: 10000 });
    await p.waitForSelector(".bot-pane .msg .bot-text >> text=Demo mode", { timeout: 15000 });

    // 4. Draft persistence across all 4 sheet closes, conversation switch, agent switch, live update, rotation, and Duo unfold.
    const draftA = `Keep draft A (${engineLabel})`;
    await p.fill(".bot-pane .composer textarea", draftA);

    // 4a. Close via Close button
    await p.locator(".bot-head [aria-label='Close chat']").click();
    await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
    await settled(p);
    await p.locator(".dock .field").click();
    await p.waitForSelector(".bot-pane .composer textarea");
    await settled(p);
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after Close button`);

    // 4b. Close via scrim tap
    await p.locator(".chat-scrim").click({ position: { x: 20, y: 20 } });
    await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
    await settled(p);
    await p.locator(".dock .field").click();
    await p.waitForSelector(".bot-pane .composer textarea");
    await settled(p);
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after scrim tap`);

    // 4c. Close via Escape
    await p.keyboard.press("Escape");
    await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
    await settled(p);
    await p.locator(".dock .field").click();
    await p.waitForSelector(".bot-pane .composer textarea");
    await settled(p);
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after Escape`);

    // 4d. Close via drag down
    const grabBox = await p.locator(".bot-pane .grab").boundingBox();
    await p.mouse.move(grabBox.x + grabBox.width / 2, grabBox.y + grabBox.height / 2);
    await p.mouse.down();
    await p.mouse.move(grabBox.x + grabBox.width / 2, grabBox.y + grabBox.height / 2 + 280, { steps: 10 });
    await p.mouse.up();
    await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
    await settled(p);
    await p.locator(".dock .field").click();
    await p.waitForSelector(".bot-pane .composer textarea");
    await settled(p);
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after drag down`);

    // 4e. Switch conversation and back (each keeps its own draft)
    const draftB = `Keep draft B (${engineLabel})`;
    await p.locator(".bot-head [aria-label='More']").click();
    await p.waitForSelector(".menu[role='menu'] button");
    await p.locator(".menu[role='menu'] button").first().click();
    await p.waitForSelector(".bot-head .conv-current .conv-title.placeholder");
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === "", `${engineLabel}: new conversation starts with empty draft`);
    await p.fill(".bot-pane .composer textarea", draftB);
    await p.locator(".bot-head .conv-current").click();
    await p.waitForSelector(".conv-list .conv-row:not(.conv-row-new,.conv-row-draft) .conv-open");
    await p.locator(".conv-list .conv-row:not(.conv-row-new,.conv-row-draft) .conv-open").first().click();
    await p.waitForSelector(".bot-pane .composer textarea");
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft A lost after conversation switch`);
    await p.locator(".bot-head .conv-current").click();
    await p.locator(".conv-list .conv-row-draft .conv-open", { hasText: draftB }).click();
    await p.waitForSelector(".bot-pane .composer textarea");
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftB, `${engineLabel}: draft B lost after returning to new conversation`);
    // Return to conversation A for remaining draft tests
    await p.locator(".bot-head .conv-current").click();
    await p.waitForSelector(".conv-list .conv-row:not(.conv-row-new,.conv-row-draft) .conv-open");
    await p.locator(".conv-list .conv-row:not(.conv-row-new,.conv-row-draft) .conv-open").first().click();
    await p.waitForSelector(".bot-pane .composer textarea");

    // 4f. Switch agent and back
    const draftHealth = `Keep draft Health (${engineLabel})`;
    await p.locator(".bot-head [aria-label='Close chat']").click();
    await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
    await p.goto(`${baseUrl}/${HEALTH_HASH}`);
    await p.waitForSelector(".dock .field");
    await p.locator(".dock .field").click();
    await p.waitForSelector(".bot-pane .composer textarea");
    await p.fill(".bot-pane .composer textarea", draftHealth);
    await p.locator(".bot-head [aria-label='Close chat']").click();
    await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
    await p.goto(`${baseUrl}/${LAUNCH_HASH}`);
    await p.waitForSelector(".dock .field");
    await p.locator(".dock .field").click();
    await p.waitForSelector(".bot-pane .composer textarea");
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft A lost after agent switch`);

    // 4g. Live agent update + rotation across 820 px + Duo unfold preserve draft
    await p.locator(".bot-pane .composer textarea").focus();
    await p.evaluate(async () => {
      const st = await import("/web/state.ts");
      await st.loadState();
    });
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after live agent update`);
    await p.setViewportSize({ width: 852, height: 393 });
    await p.waitForTimeout(80);
    await p.setViewportSize({ width: 393, height: 852 });
    await p.waitForTimeout(80);
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after rotation across 820 px`);
    await p.setViewportSize({ width: 951, height: 620 });
    await p.waitForTimeout(80);
    await p.setViewportSize({ width: 393, height: 852 });
    await p.waitForTimeout(80);
    if ((await p.getAttribute("#app", "data-screen")) !== "chat") {
      await p.locator(".dock .field").click();
      await p.waitForSelector(".bot-pane .composer textarea");
      await settled(p);
    }
    ok((await p.locator(".bot-pane .composer textarea").inputValue()) === draftA, `${engineLabel}: draft lost after Duo unfold resize`);

    // 5. Failed send with more typed since + caret preserved, rapid double failed send, and Stop in place of Send without moving.
    {
      const held = [];
      let stopHits = 0;
      const msgRoute = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await new Promise((resolve) => {
          held.push((status = 500) => {
            route.fulfill({
              status,
              contentType: "application/json",
              body: JSON.stringify({ error: "Simulated offline failure" }),
            }).then(resolve, resolve);
          });
        });
      };
      const stopRoute = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        stopHits++;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      };
      probing = true;
      await p.route(/\/api\/bots\/[^/]+\/messages$/, msgRoute);
      await p.route(/\/api\/bots\/[^/]+\/stop$/, stopRoute);
      try {
        // Switch to New conversation so held POST sets conversation.thread.state="working" (Stop mode!)
        await p.locator(".bot-head [aria-label='More']").click();
        await p.waitForSelector(".menu[role='menu'] button");
        await p.locator(".menu[role='menu'] button").first().click();
        await p.waitForSelector(".bot-pane .composer textarea");
        const beforeStopRect = await p.locator(".bot-pane .composer .send-btn").boundingBox();

        await p.fill(".bot-pane .composer textarea", "First failed line");
        await p.locator(".bot-pane .composer .send-btn").click();
        // While in flight on new conversation and textarea empty: Send becomes Stop at exact same coordinates!
        await p.waitForSelector('.bot-pane .composer button.send-btn.is-stop[aria-label="Stop"]', { timeout: 5000 });
        const stopRect = await p.locator(".bot-pane .composer .send-btn").boundingBox();
        ok(
          Math.abs(stopRect.x - beforeStopRect.x) < 0.5
            && Math.abs(stopRect.y - beforeStopRect.y) < 0.5
            && Math.abs(stopRect.width - beforeStopRect.width) < 0.5
            && Math.abs(stopRect.height - beforeStopRect.height) < 0.5,
          `${engineLabel}: Stop button moved from Send (${JSON.stringify({ beforeStopRect, stopRect })})`,
        );
        await p.locator('.bot-pane .composer button.send-btn.is-stop[aria-label="Stop"]').click();
        for (let i = 0; i < 40 && stopHits < 1; i++) await p.waitForTimeout(25);
        ok(stopHits >= 1, `${engineLabel}: Stop button should call /stop`);

        // Type more with caret in the middle while first send is still in flight, then fail it
        await p.locator(".bot-pane .composer textarea").focus();
        await p.fill(".bot-pane .composer textarea", "Typed since then");
        await p.evaluate(() => {
          const ta = document.querySelector(".bot-pane .composer textarea");
          ta.focus();
          ta.setSelectionRange(5, 5);
        });
        held.shift()?.(500);
        await p.waitForFunction(
          () => document.querySelector(".bot-pane .composer textarea")?.value === "First failed line\n\nTyped since then",
          null,
          { timeout: 5000 },
        );
        const caretAfter = await p.evaluate(() => {
          const ta = document.querySelector(".bot-pane .composer textarea");
          return { val: ta.value, start: ta.selectionStart, end: ta.selectionEnd, tail: ta.value.slice(ta.selectionStart) };
        });
        ok(
          caretAfter.start === "First failed line\n\n".length + 5 && caretAfter.tail === " since then",
          `${engineLabel}: caret not preserved after failed send (${JSON.stringify(caretAfter)})`,
        );

        // Rapid double failed send: neither message is lost
        await p.fill(".bot-pane .composer textarea", "Rapid one");
        await p.locator(".bot-pane .composer .send-btn").click();
        await p.fill(".bot-pane .composer textarea", "Rapid two");
        await p.locator(".bot-pane .composer .send-btn").click();
        for (const text of ["Rapid one", "Rapid two"]) {
          for (let i = 0; i < 200 && !held.length; i++) await p.waitForTimeout(25);
          ok(held.length > 0, `${engineLabel}: did not send ${text}`);
          held.shift()(500);
        }
        await p.waitForFunction(
          () => document.querySelector(".bot-pane .composer textarea")?.value === "Rapid one\n\nRapid two",
          null,
          { timeout: 5000 },
        );
        await p.fill(".bot-pane .composer textarea", "");
      } finally {
        while (held.length) held.shift()?.(500);
        await p.unroute(/\/api\/bots\/[^/]+\/messages$/, msgRoute);
        await p.unroute(/\/api\/bots\/[^/]+\/stop$/, stopRoute);
        probing = false;
      }
    }

    // 6. Alert row rule + shared askAnswerButtons with C8.9 finger-down hold under live thread update.
    {
      const botId = await p.evaluate(async () => {
        const d = await (await fetch("/api/state")).json();
        return d.bots.find((b) => b.path === "Projects/Website Relaunch").id;
      });
      const askThreadId = `l5c-ask-${engineLabel.toLowerCase()}`;
      const askMsgId = "l5c-ask-m1";
      const otherThreadId = `${askThreadId}-other`;
      const otherAsk = { message_id: "l5c-ask-m2", question: "Move the launch date?", answers: ["Ship it", "Hold off"] };
      let extraMsg = false;
      const posted = [];
      const stateRoute = async (route) => {
        const resp = await route.fetch();
        const data = await resp.json();
        for (const b of data.bots ?? []) {
          if (b.id === botId) {
            b.open_asks = extraMsg ? 2 : 1;
            b.ask_question = "Ship the launch plan now?";
            b.state = "idle";
            b.last_error = undefined;
            b.paused = false;
            b.needs_review = false;
          }
        }
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(data) });
      };
      const askThread = {
        id: askThreadId,
        bot_id: botId,
        title: "Launch approval",
        origin: "chat",
        state: "idle",
        created_at: "2026-12-02T17:00:00.000Z",
        updated_at: "2026-12-02T17:01:00.000Z",
        unread: false,
        archived: false,
        ask: { message_id: askMsgId, question: "Ship the launch plan now?", answers: ["Ship it", "Hold off"] },
      };
      const otherThread = {
        ...askThread,
        id: otherThreadId,
        title: "Launch date",
        updated_at: "2026-12-02T17:02:00.000Z",
        ask: otherAsk,
      };
      const threadsRoute = (route) => route.fulfill({
        json: { threads: extraMsg ? [otherThread, askThread] : [askThread] },
      });
      const otherConvRoute = (route) => route.fulfill({
        json: {
          thread: otherThread,
          messages: [{ id: otherAsk.message_id, role: "bot", text: otherAsk.question, at: otherThread.updated_at, streaming: false }],
          notes: [],
        },
      });
      const convRoute = async (route) => {
        const msgs = [
          { id: "m0", role: "owner", text: "Ready to ship?", at: "2026-12-02T17:00:00.000Z", streaming: false },
          ...(extraMsg ? [{ id: "m-extra", role: "bot", text: "Live note inserted above the request while finger is down.\nSecond line to push layout down.", at: "2026-12-02T17:00:30.000Z", streaming: false }] : []),
          { id: askMsgId, role: "bot", text: "Ship the launch plan now?", at: "2026-12-02T17:01:00.000Z", streaming: false },
        ];
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            thread: askThread,
            messages: msgs,
            notes: [],
          }),
        });
      };
      const answerRoute = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        posted.push(route.request().postDataJSON());
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ thread_id: askThreadId, mentioned: [] }),
        });
      };
      const convSubRoute = async (route) => {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, runs: [] }) });
      };
      await p.route("**/api/state", stateRoute);
      await p.route(`**/api/bots/${botId}/threads`, threadsRoute);
      await p.route(`**/api/threads/${askThreadId}`, convRoute);
      await p.route(`**/api/threads/${otherThreadId}`, otherConvRoute);
      await p.route(`**/api/threads/${askThreadId}/*`, convSubRoute);
      await p.route(`**/api/bots/${botId}/messages`, answerRoute);
      try {
        await p.evaluate(async ({ id, tid }) => {
          const st = await import("/web/state.ts");
          await st.loadState();
          st.openThread(id, tid);
        }, { id: botId, tid: askThreadId });
        await p.waitForSelector('.bot-pane .quick-replies button[data-ask-choice="1"]', { timeout: 10000 });
        await p.waitForTimeout(60);

        // Alert row is NOT drawn when the request is in the conversation on screen.
        ok((await p.locator(".bot-pane .bot-alert").count()) === 0, `${engineLabel}: alert row must hide when request is on screen`);

        // Switching to New conversation shows alert row because request waits in another conversation.
        await p.locator(".bot-head [aria-label='More']").click();
        await p.waitForSelector(".menu[role='menu'] button");
        await p.locator(".menu[role='menu'] button").first().click();
        await p.waitForSelector(".bot-pane .bot-alert", { timeout: 5000 });
        // Return to askThreadId
        await p.evaluate(async ({ id, tid }) => {
          const st = await import("/web/state.ts");
          st.openThread(id, tid);
        }, { id: botId, tid: askThreadId });
        await p.waitForSelector('.bot-pane .quick-replies button[data-ask-choice="1"]', { timeout: 10000 });

        // A second request with the same choices arrives ahead of this one while its button is held.
        const btnBox = await p.locator('.bot-pane .quick-replies button[data-ask-choice="1"]').first().boundingBox();
        await p.evaluate(() => {
          window.__l5cBtnRef = document.querySelector('.bot-pane .quick-replies button[data-ask-choice="1"]');
          window.__l5cBtnTop = window.__l5cBtnRef.getBoundingClientRect().top;
        });
        await p.mouse.move(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
        await p.mouse.down();
        extraMsg = true;
        await p.evaluate(async (id) => {
          const st = await import("/web/state.ts");
          await st.loadState();
          await st.loadThreads(id);
        }, botId);
        const firstThreadId = await p.evaluate(async () => (await import("/web/state.ts")).store.get().threads[0]?.id);
        ok(firstThreadId === otherThreadId, `${engineLabel}: second request did not arrive during the press`);
        await p.waitForTimeout(120);
        const heldCheck = await p.evaluate(() => {
          const cur = document.querySelector('.bot-pane .quick-replies button[data-ask-choice="1"]');
          return {
            sameNode: cur === window.__l5cBtnRef,
            topDiff: cur ? Math.abs(cur.getBoundingClientRect().top - window.__l5cBtnTop) : 999,
          };
        });
        ok(heldCheck.sameNode && heldCheck.topDiff < 0.5, `${engineLabel}: C8.9 guard failed to hold thread ask buttons while finger down (${JSON.stringify(heldCheck)})`);
        await p.mouse.up();
        for (let i = 0; i < 40 && posted.length < 1; i++) await p.waitForTimeout(25);
        ok(
          posted.length === 1 && posted[0].text === "Ship it" && posted[0].ask_message_id === askMsgId && posted[0].thread_id === askThreadId,
          `${engineLabel}: answer did not go to held request (${JSON.stringify(posted)})`,
        );
        await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea") ?? false, null, { timeout: 3000 });
      } finally {
        await p.evaluate(async () => {
          const st = await import("/web/state.ts");
          st.store.set({ threadId: null, conversation: null });
        }).catch(() => {});
        await p.waitForTimeout(100);
        await p.unroute("**/api/state", stateRoute);
        await p.unroute(`**/api/bots/${botId}/threads`, threadsRoute);
        await p.unroute(`**/api/threads/${askThreadId}`, convRoute);
        await p.unroute(`**/api/threads/${otherThreadId}`, otherConvRoute);
        await p.unroute(`**/api/threads/${askThreadId}/*`, convSubRoute);
        await p.unroute(`**/api/bots/${botId}/messages`, answerRoute);
        await p.evaluate(async (id) => {
          const st = await import("/web/state.ts");
          await st.loadState();
          await st.loadThreads(id);
        }, botId).catch(() => {});
      }
    }

    // 7. Chat as a screen (from Team tab: Back at left in place of Close, no grabber).
    await p.goto(`${baseUrl}/#/today`);
    await p.waitForSelector(".tabbar");
    await p.locator(".tabbar button", { hasText: "Team" }).click();
    await p.waitForSelector(".tree-pane .agent-row");
    await p.locator(".tree-pane .agent-row", { hasText: "Health" }).locator(".agent-main").click();
    await p.waitForSelector('.bot-pane[data-chat-form="phone"] .bot-head [aria-label="Back"]');
    const screenHead = await p.evaluate(() => {
      const head = document.querySelector(".bot-pane .bot-head");
      const back = head?.querySelector('[aria-label="Back"]');
      const close = head?.querySelector('[aria-label="Close chat"]');
      const handle = document.querySelector(".bot-pane .sheet-handle");
      return {
        headH: head ? Math.round(head.getBoundingClientRect().height) : 0,
        hasBack: Boolean(back),
        hasClose: Boolean(close),
        grabHidden: !handle || getComputedStyle(handle).display === "none",
      };
    });
    ok(screenHead.headH === 56 && screenHead.hasBack && !screenHead.hasClose && screenHead.grabHidden, `${engineLabel}: chat screen head invalid (${JSON.stringify(screenHead)})`);
    await p.locator(".bot-head [aria-label='Back']").click();
    await p.waitForSelector(".tabbar");

    // 8. Space comments one-row head (and closing comments resets dock to Chat) + trail one-row head.
    {
      const notesRoute = async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const resp = await route.fetch();
        const data = await resp.json();
        const list = Array.isArray(data.notes) ? data.notes : [];
        list.unshift({
          id: `l5c-comment-${engineLabel.toLowerCase()}`,
          path: "Projects/Website Relaunch/Space/index.html",
          client_key: `l5c-comment-key-${engineLabel.toLowerCase()}`,
          tool: "select",
          anchor: { card: "timeline", label: "Timeline" },
          instruction: "Phone comments one-row head check",
          status: "sent",
          created_at: "2026-12-02T17:50:00.000Z",
        });
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...data, notes: list }) });
      };
      await p.route("**/api/annotations*", notesRoute);
      try {
        await p.goto(`${baseUrl}/${SPACE_HASH}`);
        await p.waitForSelector(".app-view .app-frame");
        const sp = p.frameLocator(".app-frame");
        await sp.locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor({ timeout: 10000 });
        const more = p.locator("header.page-head").getByRole("button", { name: "More", exact: true });
        await more.click();
        const commentsItem = p.getByRole("menu").getByRole("menuitem", { name: /^Comments \(\d+\)$/ });
        const openCommentItems = await commentsItem.count();
        ok(openCommentItems === 1, `${engineLabel}: expected one Comments item in More, saw ${openCommentItems}`);
        await commentsItem.click();
        await p.waitForSelector(".bot-pane .comments-head", { timeout: 5000 });
        await p.waitForFunction(() => document.activeElement?.matches(".comments-head h2"), null, { timeout: 3000 });
        await p.getByRole("heading", { name: /^Comments, \d+ open$/ }).waitFor();
        const commentsInfo = await p.evaluate(() => {
          const ch = document.querySelector(".bot-pane .comments-head");
          const tabs = document.querySelector(".bot-pane .pane-tabs");
          return {
            headH: ch ? Math.round(ch.getBoundingClientRect().height) : 0,
            title: ch?.querySelector("h2")?.textContent?.trim(),
            countText: ch?.querySelector(".count")?.textContent?.trim() ?? "",
            hasClose: Boolean(ch?.querySelector(".comments-close")),
            tabsHidden: !tabs || getComputedStyle(tabs).display === "none",
          };
        });
        ok(
          commentsInfo.headH === 56 && commentsInfo.title === "Comments" && Number(commentsInfo.countText) >= 1 && commentsInfo.hasClose && commentsInfo.tabsHidden,
          `${engineLabel}: phone comments one-row head invalid (${JSON.stringify(commentsInfo)})`,
        );
        await p.locator(".bot-pane .comments-head .comments-close").click();
        await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
        await settled(p);
        await p.waitForFunction(() => document.activeElement?.matches('header.page-head button[aria-label="More"]'), null, { timeout: 5000 });
        await p.locator(".dock.is-floating .comment-btn").click();
        const dockComments = p.locator(".dock.is-active .dock-open-comments");
        // WebKit touch taps can open the sheet without focusing the button first.
        await dockComments.tap();
        await p.waitForFunction(() => document.activeElement?.matches(".comments-head h2"), null, { timeout: 5000 });
        await p.locator(".comments-head .comments-close").click();
        await p.waitForFunction(() => document.activeElement?.matches(".dock.is-active .dock-open-comments"), null, { timeout: 5000 });
        await p.getByRole("button", { name: "Stop commenting", exact: true }).click();
        // Reopening from dock must land on Chat, not stuck on Comments.
        await p.locator(".dock .field").click();
        await p.waitForSelector(".bot-pane .composer textarea", { timeout: 5000 });
        await p.locator(".bot-head [aria-label='Close chat']").click();
        await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
        // Card trail: one-row 56 px head with Back, card title (taking focus), and Close; no pane tabs.
        await sp.locator("[data-card='timeline'] .pk-from").click();
        await p.waitForSelector(".bot-pane .trail .trail-head h2 >> text=Timeline", { timeout: 5000 });
        await p.waitForFunction(() => document.activeElement?.matches?.(".bot-pane .trail .trail-head h2"), null, { timeout: 3000 });
        const trailInfo = await p.evaluate(() => {
          const th = document.querySelector(".bot-pane .trail .trail-head");
          const tabs = document.querySelector(".bot-pane .pane-tabs");
          return {
            headH: th ? Math.round(th.getBoundingClientRect().height) : 0,
            hasBack: Boolean(th?.querySelector('[aria-label="Back to chat"]')),
            hasClose: Boolean(th?.querySelector('[aria-label="Close chat"]')),
            tabsHidden: !tabs || getComputedStyle(tabs).display === "none",
          };
        });
        ok(
          trailInfo.headH === 56 && trailInfo.hasBack && trailInfo.hasClose && trailInfo.tabsHidden,
          `${engineLabel}: phone trail one-row head invalid (${JSON.stringify(trailInfo)})`,
        );
        await p.locator(".bot-pane .trail-head [aria-label='Close chat']").click();
        await p.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
      } finally {
        await p.unroute("**/api/annotations*", notesRoute);
      }
    }

    // 9. Keyboard room sweep: 140..520 px at 320, 393, 594 and 594x406 (Safari sideways cover), with 1 and 5 lines typed.
    await p.goto(`${baseUrl}/${LAUNCH_HASH}`);
    await p.waitForSelector(".dock .field");
    await p.locator(".dock .field").click();
    await p.waitForSelector('.bot-pane[data-chat-form="phone"] .composer textarea');
    await settled(p);
    const fiveLines = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5";
    const sweepVps = [
      { width: 320, height: 600, maxRoom: 520 },
      { width: 393, height: 852, maxRoom: 520 },
      { width: 594, height: 600, maxRoom: 520 },
      { width: 594, height: 406, maxRoom: 360 },
    ];
    try {
      for (const vp of sweepVps) {
        await p.setViewportSize({ width: vp.width, height: vp.height });
        await p.waitForTimeout(40);
        for (const [label, text] of [["1L", "One line"], ["5L", fiveLines]]) {
          await p.fill(".bot-pane .composer textarea", text);
          const bad = await p.evaluate(async ({ maxRoom, vpLabel }) => {
            const vv = window.visualViewport;
            const ta = document.querySelector(".bot-pane .composer textarea");
            ta.focus({ preventScroll: true });
            const errs = [];
            for (let room = 140; room <= maxRoom; room += 20) {
              Object.defineProperty(vv, "height", { configurable: true, get: () => room });
              Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
              vv.dispatchEvent(new Event("resize"));
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              const pane = document.querySelector(".bot-pane");
              const pr = pane.getBoundingClientRect();
              const add = document.querySelector(".bot-pane .composer-add").getBoundingClientRect();
              const tr = ta.getBoundingClientRect();
              const send = document.querySelector(".bot-pane .send-btn").getBoundingClientRect();
              const model = document.querySelector(".bot-pane .model-chip");
              const modelHidden = !model || getComputedStyle(model).display === "none";
              const sheetFits = pr.height <= room + 0.5 && pr.bottom <= room + 0.5;
              const rowInView = [add, tr, send].every((b) => b.top >= pr.top - 0.5 && b.bottom <= room + 0.5 && b.height >= 43.5);
              let newestOk = true;
              if (room >= 240) {
                const th = document.querySelector(".bot-pane .thread");
                const thr = th?.getBoundingClientRect();
                const lastChild = th?.lastElementChild?.getBoundingClientRect();
                newestOk = Boolean(thr && thr.height >= 20 && (!lastChild || lastChild.bottom <= thr.bottom + 2));
              }
              if (!sheetFits || !rowInView || !modelHidden || !newestOk) {
                errs.push({ vpLabel, room, sheetFits, rowInView, modelHidden, newestOk, prH: Math.round(pr.height), prB: Math.round(pr.bottom), trH: Math.round(tr.height) });
                break;
              }
            }
            delete vv.height;
            delete vv.offsetTop;
            vv.dispatchEvent(new Event("resize"));
            return errs;
          }, { maxRoom: vp.maxRoom, vpLabel: `${vp.width}x${vp.height}-${label}` });
          ok(bad.length === 0, `${engineLabel}: keyboard sweep failed (${JSON.stringify(bad)})`);
        }
      }
    } finally {
      await p.fill(".bot-pane .composer textarea", "").catch(() => {});
      await p.setViewportSize({ width: 393, height: 852 }).catch(() => {});
    }
  };

  await stage("phone (WebKit): L5c chat sheet head, composer, Enter, drafts, failure, Stop, shared ask guard, comments/trail and keyboard rooms", async () => {
    await runL5cPhoneChatJourney(mobile, "WebKit");
    await runL5cDraftHandoff(mobile, "WebKit 393×852");
  });

  await stage("Duo sideways cover (WebKit): More opens a space's comments and receives focus on Close", async () => {
    const cover = await webkit.newContext({
      viewport: { width: 594, height: 406 }, deviceScaleFactor: 3, isMobile: true,
      hasTouch: true, colorScheme: "light", serviceWorkers: "block",
    });
    try {
      await cover.addCookies(await phone.cookies());
      const side = await cover.newPage();
      watch(side, "duo-sideways-comments");
      const path = "Projects/Website Relaunch/Space/index.html";
      const comment = {
        id: "duo-sideways-comment", path, client_key: "duo-sideways-comment", tool: "select",
        anchor: { card: "timeline", label: "Timeline" }, instruction: "Check the milestone dates",
        status: "sent", created_at: "2026-12-02T17:50:00.000Z",
      };
      let notes = [comment];
      await side.route(
        (url) => url.pathname === "/api/annotations" && url.searchParams.get("path") === path,
        (route) => route.fulfill({ json: { notes } }),
      );
      await side.goto(`${baseUrl}/#/p/${encodeURI(path)}`);
      await side.waitForSelector('#app[data-duo-mode="closed-landscape"][data-duo-rail="none"]');
      const title = side.frameLocator(".app-frame").locator(".pk-title", { hasText: "Relaunch on March 14" });
      await title.waitFor();
      const more = side.locator("header.page-head").getByRole("button", { name: "More", exact: true });
      const menu = side.getByRole("menu");
      const comments = menu.getByRole("menuitem", { name: "Comments (1)", exact: true });
      await more.click();
      await comments.click({ timeout: 5000 });
      const head = side.locator('.bot-pane[data-chat-form="phone"] .comments-head');
      await head.getByRole("heading", { name: "Comments, 1 open", exact: true }).waitFor();
      await side.waitForFunction(() => document.activeElement?.matches(".comments-head h2"));
      ok((await head.boundingBox()).height === 56 && (await head.locator(".count").textContent()) === "1",
        "sideways cover shows the one-row Comments head with one open comment");
      await head.locator(".comments-close").click();
      await side.waitForSelector('#app[data-screen="page"]');
      await title.waitFor();
      await side.waitForFunction(() => document.activeElement?.matches('header.page-head button[aria-label="More"]'));

      notes = [{ ...comment, status: "applied" }];
      await side.reload();
      await title.waitFor();
      await more.click();
      await menu.getByRole("menuitem", { name: "Comments", exact: true }).click({ timeout: 5000 });
      await head.getByRole("heading", { name: "Comments", exact: true }).waitFor();
      const closeComments = head.getByRole("button", { name: "Close chat", exact: true });
      ok(await closeComments.getAttribute("title") === "Close chat", "Comments Close title and accessible name match");
      await side.waitForFunction(() => document.activeElement?.matches(".comments-head h2"));
      await side.getByRole("button", { name: "All", exact: true }).click();
      await side.locator(".comments-list .comment-state", { hasText: "Applied" }).waitFor();
      await head.locator(".comments-close").click();
      await side.waitForSelector('#app[data-screen="page"]');

      notes = [];
      await side.reload();
      await title.waitFor();
      await more.click();
      await menu.getByRole("menuitem", { name: "Comment", exact: true }).waitFor();
      ok(await menu.getByRole("menuitem", { name: /^Comments(?: \(|$)/ }).count() === 0,
        "page More omits Comments when the space has no comments");
      await runL5cDraftHandoff(side, "WebKit 594×406");
    } finally {
      await cover.close();
    }
  });
  await stage("phone dock and chat sheet share focus, status and keyboard room", async () => {
    const path = encodeURI("Projects/Website Relaunch/Launch plan.md");
    for (const viewport of [{ width: 393, height: 852 }, { width: 382, height: 618 }, { width: 594, height: 406 }]) {
      const ctx = await webkit.newContext({ viewport, isMobile: true, hasTouch: true, serviceWorkers: "block", reducedMotion: "reduce" });
      try {
        await ctx.addCookies(await phone.cookies());
        const p = await ctx.newPage();
        const label = `${viewport.width} × ${viewport.height}`;
        const field = p.locator(".dock.is-floating .field");
        const input = p.locator(".bot-pane .composer textarea");
        const close = p.locator(".bot-head").getByRole("button", { name: "Close chat", exact: true });
        const more = p.locator("header.page-head").getByRole("button", { name: "More", exact: true });
        const viewportAs = (mode) => p.evaluate((current) => {
          const vv = window.visualViewport;
          const scale = current.startsWith("zoom") ? 2 : 1;
          const height = current === "keyboard" ? Math.floor(innerHeight * 0.61)
            : current === "zoom-keyboard" ? innerHeight - Math.min(300, Math.floor(innerHeight * 0.39)) : innerHeight;
          Object.defineProperties(vv, {
            height: { configurable: true, value: height / scale },
            offsetTop: { configurable: true, value: current === "zoom-keyboard" ? 30 : 0 },
            scale: { configurable: true, value: scale },
          });
          vv.dispatchEvent(new Event("resize"));
        }, mode);

        await p.goto(`${baseUrl}/#/p/${path}`);
        await field.waitFor();
        await viewportAs("zoom");
        ok(await field.isVisible(), `${label}: dock disappeared after pinch zoom`);
        await more.focus();
        await field.tap();
        await p.waitForFunction(() => document.activeElement?.matches(".bot-pane .composer textarea"));
        ok(await p.locator(".bot-pane.kb-open").count() === 0, `${label}: pinch zoom applied keyboard geometry to the chat sheet`);
        await viewportAs("rest");
        await input.fill("Keep this dock draft");
        await p.locator(".bot-head .conv-current").click();
        await p.locator(".bot-pane .conv-list").waitFor();
        await close.click();
        await p.waitForFunction(() => document.activeElement?.matches(".dock .field"), null, { timeout: 5000 });
        await more.focus();
        await field.tap();
        await input.waitFor({ timeout: 5000 });
        ok(await input.inputValue() === "Keep this dock draft", `${label}: draft after reopening from the dock`);

        const state = await p.evaluate(async () => {
          const { store } = await import("/web/state.ts");
          const { botId, bots } = store.get();
          const bot = bots.find((b) => b.id === botId);
          const result = [];
          for (const status of [
            { state: "idle", open_asks: 1, ask_question: "Keep the launch date?", unread: 0, last_line: "" },
            { state: "waiting", open_asks: 0, ask_question: "", unread: 0, last_line: "" },
            { state: "working", open_asks: 0, ask_question: "", unread: 1, last_line: "Launch update", activity: "Editing launch plan" },
            { state: "idle", open_asks: 0, ask_question: "", unread: 1, last_line: "Launch update", activity: undefined },
          ]) {
            store.set({ bots: bots.map((b) => b.id === botId ? { ...b, ...status, needs_review: false, last_error: undefined } : b) });
            await Promise.resolve();
            const markEl = document.querySelector(".bot-head .conv-current .state");
            result.push({
              dock: document.querySelector(".dock .dock-text")?.textContent ?? "",
              mark: markEl?.textContent || markEl?.getAttribute("aria-label") || "",
              name: document.querySelector(".bot-head .name")?.textContent ?? "",
            });
          }
          store.set({ bots });
          return { result, botName: bot.name };
        });
        ok(state.result.every((v) => v.name === state.botName)
          && state.result[0].dock.includes("Keep the launch date?") && state.result[0].mark === "Needs you"
          && state.result[1].dock === "Needs your OK" && state.result[1].mark === "Needs you"
          && state.result[2].dock === "Editing launch plan" && state.result[2].mark === "Working"
          && state.result[3].dock.length > 0 && state.result[3].mark === "Replied",
          `${label}: dock and sheet disagreed (${JSON.stringify(state.result)})`);

        const covered = await p.evaluate(() => {
          const controls = document.querySelectorAll(".bot-pane .bot-head button, .bot-pane .composer-row button");
          return [...controls].some((btn) => {
            const box = btn.getBoundingClientRect();
            return box.width > 0 && !!document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest(".dock");
          });
        });
        ok(!covered, `${label}: floating dock took a sheet control's tap`);
        for (const mode of ["keyboard", "zoom-keyboard"]) {
          await viewportAs(mode);
          ok(await p.locator(".bot-pane.kb-open").count() === 1, `${label}: ${mode} did not open keyboard layout`);
          ok(!await field.isVisible(), `${label}: floating dock stayed visible above the ${mode}`);
          const composerBottom = await p.evaluate(() => document.querySelector(".bot-pane .composer-row").getBoundingClientRect().bottom);
          const visibleBottom = await p.evaluate(() => visualViewport.height + visualViewport.offsetTop);
          ok(composerBottom <= visibleBottom + 1, `${label}: composer fell below the ${mode} (${composerBottom} > ${visibleBottom})`);
        }
        await close.click();
        await p.waitForSelector('#app[data-screen="page"]');
        await viewportAs("rest");
        await p.waitForFunction(() => document.activeElement?.matches(".dock .field"), null, { timeout: 5000 });
        console.log(`    ${label}: dock focus, draft, status, tap and keyboard passed`);
      } finally {
        await ctx.close();
      }
    }
  });
  await stage("L5c: keyboard layout catches up when a press swaps the thread and list", async () => {
    const cookies = await phone.cookies();
    const path = encodeURI("Projects/Website Relaunch/Launch plan.md");
    for (const [engine, instance] of [["Chromium", browser], ["WebKit", webkit]]) {
      for (const viewport of [{ width: 393, height: 852 }, { width: 594, height: 406 }]) {
        const ctx = await instance.newContext({ viewport, isMobile: true, hasTouch: true, serviceWorkers: "block" });
        try {
          await ctx.addCookies(cookies);
          const p = await ctx.newPage();
          for (const method of ["mouse", "touch"]) {
            const label = `${engine} ${viewport.width} ${method}`;
            await p.goto("about:blank");
            await p.goto(`${baseUrl}/#/p/${path}`);
            const pane = p.locator('.bot-pane[data-chat-form="phone"]');
            const conversation = pane.locator(".conv-current");
            const list = pane.locator(".conv-list");
            const row = list.locator(".conv-row .conv-open").first();
            const composer = pane.locator(".composer-row");
            await p.locator(".dock .field").click();
            await composer.waitFor();
            await settled(p);
            const restComposer = await composer.boundingBox();
            await conversation.click();
            await row.waitFor();
            const restList = await list.boundingBox();
            await row.click();
            await composer.waitFor();

            await p.evaluate(() => {
              window.setJourneyKeyboard = (keyboard) => {
                const vv = window.visualViewport;
                Object.defineProperties(vv, {
                  height: { configurable: true, value: keyboard ? Math.floor(innerHeight * 0.61) : innerHeight },
                  offsetTop: { configurable: true, value: 0 },
                  scale: { configurable: true, value: 1 },
                });
                vv.dispatchEvent(new Event("resize"));
              };
            });
            const pressAcrossResize = async (control, keyboard) => {
              await control.scrollIntoViewIfNeeded();
              const box = await control.boundingBox();
              ok(box, `${label}: missing press target`);
              const x = box.x + box.width / 2;
              const y = box.y + box.height / 2;
              await p.evaluate((keyboard) => {
                let button;
                const snapshot = () => {
                  const coord = (el) => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height]; };
                  window.keyboardPressBoxes.push([coord(button), coord(button.closest(".bot-pane"))]);
                };
                window.keyboardPressBoxes = [];
                addEventListener("pointerdown", (e) => {
                  button = e.target.closest(".conv-current, .conv-open");
                  if (!button) return;
                  snapshot();
                  window.setJourneyKeyboard(keyboard);
                  snapshot();
                }, { capture: true, once: true });
                for (const type of ["pointerup", "click"]) {
                  addEventListener(type, () => { if (button) snapshot(); }, { capture: true, once: true });
                }
              }, keyboard);
              if (method === "touch") await p.touchscreen.tap(x, y);
              else {
                await p.mouse.move(x, y);
                await p.mouse.down();
                await p.waitForTimeout(80);
                await p.mouse.up();
              }
              const boxes = await p.evaluate(() => window.keyboardPressBoxes);
              ok(boxes.length === 4 && boxes.every((b) => JSON.stringify(b) === JSON.stringify(boxes[0])),
                `${label}: keyboard resize moved the press target (${JSON.stringify(boxes)})`);
            };

            await pane.locator(".composer textarea").focus();
            await p.evaluate(() => window.setJourneyKeyboard(true));
            await p.locator(".bot-pane.kb-open").waitFor();
            await pressAcrossResize(conversation, false);
            await list.waitFor();
            try {
              await p.waitForFunction(() => {
                const el = document.querySelector(".bot-pane");
                return !el.classList.contains("kb-open") && !el.style.getPropertyValue("--sheet-h")
                  && !el.style.getPropertyValue("--sheet-bottom");
              }, null, { timeout: 2000 });
            } catch (err) {
              const stale = await pane.evaluate((el) => ({
                kbOpen: el.classList.contains("kb-open"), height: el.style.getPropertyValue("--sheet-h"),
                bottom: el.style.getPropertyValue("--sheet-bottom"),
              }));
              throw new Error(`${label}: list retained keyboard layout (${JSON.stringify(stale)})`, { cause: err });
            }
            ok(JSON.stringify(await list.boundingBox()) === JSON.stringify(restList), `${label}: list box differs from keyboard-free list`);
            await row.click();
            await composer.waitFor();
            ok(JSON.stringify(await composer.boundingBox()) === JSON.stringify(restComposer), `${label}: composer box differs from fresh sheet`);

            await conversation.click();
            await row.waitFor();
            await pressAcrossResize(row, true);
            await composer.waitFor();
            await p.locator(".bot-pane.kb-open").waitFor();
            ok(await composer.evaluate((el) => el.getBoundingClientRect().bottom <= visualViewport.height + 1),
              `${label}: composer sits below the keyboard after picking a conversation`);
            console.log(`    ${label}: list and composer fit after both keyboard changes`);
          }
        } finally {
          await ctx.close();
        }
      }
    }
  });
  await stage("L5c: a phone answer stays under the finger or mouse until release", async () => {
    await withIsolatedServer("Projects/Website Relaunch=asks", async ({ pairUrl, baseUrl: url }) => {
      const path = encodeURI("Projects/Website Relaunch/Launch plan.md");
      const selector = '.bot-pane .quick-replies button[data-ask-choice="1"]';
      const pair = await browser.newContext();
      const pairPage = await pair.newPage();
      await pairPage.goto(pairUrl);
      await pairPage.waitForSelector("#app");
      const cookies = await pair.cookies();
      await pair.close();

      for (const [engine, instance] of [["Chromium", browser], ["WebKit", webkit]]) {
        for (const viewport of [{ width: 393, height: 852 }, { width: 594, height: 406 }]) {
          const ctx = await instance.newContext({ viewport, isMobile: true, hasTouch: true, serviceWorkers: "block", reducedMotion: "reduce" });
          try {
            await ctx.addCookies(cookies);
            const p = await ctx.newPage();
            const input = p.locator(".bot-pane .composer textarea");
            const choice = p.locator(selector).first();
            let longThread;
            await p.route("**/api/threads/*", async (route) => {
              if (route.request().method() !== "GET") return route.continue();
              const response = await route.fetch();
              const conversation = await response.json();
              if (!conversation.thread?.ask) return route.fulfill({ response });
              const last = conversation.messages.at(-1);
              if (!longThread) {
                const thread = { ...conversation.thread, ask: { ...conversation.thread.ask, answers: ["Monday"] } };
                return route.fulfill({ response, json: { ...conversation, thread, messages: [{ ...last, text: "Pick a day." }] } });
              }
              const earlier = Array.from({ length: 16 }, (_, i) => ({
                id: `earlier-${i}`, role: "owner", text: `Earlier message ${i}\n\nAnother paragraph from the same message.`,
                at: last.at, streaming: false,
              }));
              await route.fulfill({ response, json: { ...conversation, messages: [...earlier, last] } });
            });
            await p.route("**/api/bots/*/messages", (route) => route.request().method() === "POST"
              ? route.fulfill({ json: { thread_id: route.request().postDataJSON().thread_id, mentioned: [] } })
              : route.continue());
            for (const [press, focused, keyboard, long] of [
              ["touch", true, false, true], ["mouse", true, false, true],
              ["touch", true, true, true], ["mouse", true, true, true],
              ["touch", false, false, true], ["mouse", true, false, false],
            ]) {
              const label = `${engine} ${viewport.width} ${press}, focus=${focused}, keyboard=${keyboard}, long=${long}`;
              longThread = long;
              await p.goto("about:blank");
              await p.goto(`${url}/#/p/${path}`);
              await p.locator(".dock .field").tap();
              await input.waitFor();
              await waitForAsync(p, async () => {
                const { store } = await import("/web/state.ts");
                return store.get().threads.some((t) => t.ask);
              }, undefined, `${label}: a conversation with an open question to load`);
              const id = await p.evaluate(async () => {
                const { store, openThread } = await import("/web/state.ts");
                const { botId, threads } = store.get();
                const ask = threads.find((t) => t.ask);
                openThread(botId, ask.id);
                return ask.id;
              });
              await choice.waitFor();
              if (keyboard) await p.evaluate(() => {
                const vv = window.visualViewport;
                const setHeight = (height) => {
                  Object.defineProperty(vv, "height", { configurable: true, value: height });
                  vv.dispatchEvent(new Event("resize"));
                };
                setHeight(innerHeight - 110);
                document.querySelector(".bot-pane textarea").addEventListener("blur", () => setHeight(innerHeight), { once: true });
              });
              if (focused) await input.focus();
              else await input.blur();
              await settled(p);
              await p.waitForFunction(() => !document.querySelector(".bot-pane .thread.choices-resting"));
              const setup = await p.evaluate(() => {
                const thread = document.querySelector(".bot-pane .thread");
                thread.scrollTop = thread.scrollHeight;
                return {
                  overflows: thread.scrollHeight > thread.clientHeight + 1,
                  focused: document.activeElement?.matches(".bot-pane textarea"),
                  keyboard: Boolean(document.querySelector(".bot-pane.kb-open")),
                };
              });
              ok(setup.overflows === long && setup.focused === focused && setup.keyboard === keyboard,
                `${label}: unexpected press fixture ${JSON.stringify(setup)}`);
              const answer = (await choice.textContent()).trim();
              await p.evaluate((selector) => {
                let button;
                const boxes = () => [button, ...document.querySelectorAll(".bot-pane .bot-head, .bot-pane .thread, .bot-pane .composer")]
                  .map((el) => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height]; });
                window.pressBoxes = [];
                addEventListener("pointerdown", () => {
                  button = document.querySelector(selector);
                  window.pressBoxes.push(boxes());
                }, { capture: true, once: true });
                addEventListener("pointerup", () => window.pressBoxes.push(boxes()), { capture: true, once: true });
                addEventListener("click", () => window.pressBoxes.push(boxes()), { capture: true, once: true });
              }, selector);
              const coordinates = await p.waitForFunction((sel) => {
                const button = document.querySelector(sel);
                if (!button || button.closest(".choices-resting")) return;
                const { x, y, width, height } = button.getBoundingClientRect();
                const center = [x + width / 2, y + height / 2];
                if (button.contains(document.elementFromPoint(...center))) return center;
              }, selector);
              const [x, y] = await coordinates.jsonValue();
              const posts = [];
              const record = (req) => { if (req.method() === "POST" && req.url().endsWith("/messages")) posts.push(req.postDataJSON()); };
              p.on("request", record);
              if (press === "touch") await p.touchscreen.tap(x, y);
              else {
                await p.mouse.move(x, y);
                await p.mouse.down();
                await p.waitForTimeout(150);
                await p.mouse.up();
              }
              const boxes = await p.evaluate(() => window.pressBoxes);
              ok(boxes.length === 3 && boxes.every((box) => JSON.stringify(box) === JSON.stringify(boxes[0])),
                `${label}: sheet moved during press (${JSON.stringify(boxes)})`);
              for (let i = 0; !posts.length && i < 30; i++) await p.waitForTimeout(20);
              await p.waitForTimeout(400);
              p.off("request", record);
              ok(posts.length === 1 && posts[0].text === answer && posts[0].thread_id === id,
                `${label}: expected one answer ${JSON.stringify(answer)}, sent ${JSON.stringify(posts)}`);
              console.log(`    ${label}: boxes held and one answer sent`);
            }
          } finally {
            await ctx.close();
          }
        }
      }
    });
  });
  await stage("L5c: a leaving toast takes its button and body taps", async () => {
    const cookies = await phone.cookies();
    const path = encodeURI("Projects/Website Relaunch/Launch plan.md");
    for (const [engine, instance] of [["Chromium", browser], ["WebKit", webkit]]) {
      for (const viewport of [{ width: 393, height: 852 }, { width: 594, height: 406 }]) {
        const ctx = await instance.newContext({ viewport, isMobile: true, hasTouch: true, serviceWorkers: "block" });
        try {
          await ctx.addCookies(cookies);
          const p = await ctx.newPage();
          await p.goto(`${baseUrl}/#/p/${path}`);
          await p.locator(".dock .field").tap();
          await p.locator(".bot-pane .composer textarea").waitFor();
          await settled(p);
          await p.evaluate(async () => {
            const { toast } = await import("/web/state.ts");
            window.toastOpens = 0;
            window.toastTargets = [];
            document.addEventListener("click", (e) => {
              window.toastTargets.push({ leaving: Boolean(e.target.closest(".toast.out")), button: Boolean(e.target.closest("button")) });
            }, true);
            toast("Leaving toast", { action: { label: "Open", run: () => { window.toastOpens++; } } });
          });
          await settled(p);
          // Keep the real exit transition running while Playwright delivers both taps.
          await p.locator(".toast").evaluate((el) => { el.style.transitionDuration = "10s"; });
          await p.evaluate(async () => (await import("/web/state.ts")).toast("Next toast"));
          const leaving = p.locator(".toast.out", { hasText: "Leaving toast" });
          for (const target of [leaving.getByText("Leaving toast", { exact: true }), leaving.getByRole("button", { name: "Open" })]) {
            const box = await target.boundingBox();
            await p.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
          }
          const result = await p.evaluate(() => ({ screen: document.querySelector("#app").dataset.screen, targets: window.toastTargets, opens: window.toastOpens }));
          ok(result.screen === "chat" && result.opens === 1 && result.targets.length === 2
            && result.targets[0].leaving && !result.targets[0].button && result.targets[1].leaving && result.targets[1].button,
            `${engine} ${viewport.width}: tap escaped the leaving toast or missed Open (${JSON.stringify(result)})`);
          await leaving.evaluate((el) => el.getAnimations().forEach((animation) => animation.cancel()));
          await leaving.waitFor({ state: "detached", timeout: 2000 });
          const next = p.locator(".toast:not(.out)", { hasText: "Next toast" });
          await next.evaluate((el) => { el.style.transitionDuration = "0s"; });
          await p.evaluate(async () => (await import("/web/state.ts")).toast("Replace without a transition"));
          await p.locator(".toast", { hasText: "Next toast" }).waitFor({ state: "detached", timeout: 2000 });
        } finally {
          await ctx.close();
        }
      }
    }
  });
  await webkit.close();
  webkit = undefined;

  await stage("phone (Chromium) + desktop Enter: L5c chat sheet full journey", async () => {
    // Verify desktop (1440x900, fine pointer) still sends on Enter and draws composer hint on focus.
    await page.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
    await page.waitForSelector(".page-body .md-block");
    if (!(await page.evaluate(() => document.getElementById("app")?.classList.contains("companion-open")))) {
      await page.locator(".companion-dock").click();
      await page.waitForSelector("#app.companion-open");
    }
    await page.waitForSelector(".bot-pane .composer textarea");
    await page.locator(".bot-pane .composer textarea").focus();
    const deskHintVisible = await page.evaluate(() => {
      const hint = document.querySelector(".bot-pane .composer-hint");
      return Boolean(hint && getComputedStyle(hint).display !== "none");
    });
    ok(deskHintVisible, "desktop 1440x900 shows composer hint when focused");
    const deskMsg = `Desktop Enter check ${Date.now()}`;
    await page.fill(".bot-pane .composer textarea", deskMsg);
    await page.keyboard.press("Enter");
    await page.waitForSelector(`.bot-pane .msg.mine .bubble >> text=${deskMsg}`, { timeout: 10000 });

    const chrPhoneCtx = await browser.newContext({
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: "light",
      serviceWorkers: "block",
    });
    const chrCookies = await desktop.cookies();
    await chrPhoneCtx.addCookies(chrCookies);
    const chrPhone = await chrPhoneCtx.newPage();
    watch(chrPhone, "phone-chromium");
    try {
      await runL5cPhoneChatJourney(chrPhone, "Chromium");
      await runL5cDraftHandoff(chrPhone, "Chromium 393×852");
    } finally {
      await chrPhoneCtx.close();
    }
    const sideways = await browser.newContext({
      viewport: { width: 594, height: 406 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    try {
      await sideways.addCookies(chrCookies);
      await runL5cDraftHandoff(await sideways.newPage(), "Chromium 594×406");
    } finally {
      await sideways.close();
    }
  });

  await stage("L4: one-row header self-measurement, level row, step order and matrix (C9.1)", async () => {
    const LONG_NAME = "Website Relaunch Planning And Cross Team Launch Coordination";
    const p = await desktop.newPage();
    watch(p, "l4-header-matrix");
    const finBudgetPath = join(vault, "Areas/Finances/Budget 2026.md");
    const finSpacePath = join(vault, "Areas/Finances/Space/index.html");
    const expenseServerPath = join(vault, "Areas/Finances/Expense log/server.py");
    const origFinBudget = readFileSync(finBudgetPath, "utf8");
    const origFinSpace = readFileSync(finSpacePath, "utf8");
    const origExpenseServer = readFileSync(expenseServerPath, "utf8");
    const brokenFinSpace = origFinSpace.replace(/\sdata-from="Areas\/Finances\/Budget 2026\.md#Kitchen fund"/, "");
    ok(brokenFinSpace !== origFinSpace, "prepared broken Finances space for matrix");

    const setBotName = async (botId, name) => {
      await p.evaluate(async ({ id, name }) => {
        await fetch(`/api/bots/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Peers": "1" },
          body: JSON.stringify({ name }),
        });
      }, { id: botId, name });
    };

    const setLaunchDrafts = async (count) => {
      await p.evaluate(async (n) => {
        const res = await fetch(`/api/annotations?path=${encodeURIComponent("Projects/Website Relaunch/Launch plan.md")}`);
        const existing = await res.json();
        const dels = (existing.notes ?? []).map((a) =>
          fetch(`/api/annotations/${a.annotation_id}`, { method: "DELETE", headers: { "X-Peers": "1" } }));
        for (let i = 0; i < dels.length; i += 20) await Promise.all(dels.slice(i, i + 20));
        const stamp = Date.now();
        for (let i = 1; i <= n; i += 20) {
          const batch = [];
          for (let j = i; j < Math.min(i + 20, n + 1); j++) {
            batch.push(fetch("/api/annotations", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Peers": "1" },
              body: JSON.stringify({
                path: "Projects/Website Relaunch/Launch plan.md",
                client_key: `l4-matrix-draft-${stamp}-${j}`,
                tool: "select",
                anchor: { lines: [1, 1], quote: { exact: "Launch" } },
                instruction: `Waiting note ${j}`,
              }),
            }));
          }
          await Promise.all(batch);
        }
      }, count);
    };

    const webSpacePath = join(vault, "Projects/Website Relaunch/Space/index.html");
    const origWebSpace = readFileSync(webSpacePath, "utf8");
    const freshWebSpace = `${origWebSpace}\n<!-- l4-matrix-fresh -->\n`;
    let webBotId = null;
    let finBotId = null;
    try {
      // Write a new hash & mtime to Website Relaunch's Space/index.html so checkSpace marks it fresh
      // even after earlier stages edited Launch plan.md.
      writeFileSync(webSpacePath, freshWebSpace);
      await p.waitForTimeout(250);
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
      await p.waitForSelector(".space-ver-btn", { timeout: 10000 });
      const ids = await p.evaluate(async () => {
        const d = await (await fetch("/api/state")).json();
        return {
          web: d.bots.find((b) => b.path === "Projects/Website Relaunch")?.id ?? null,
          fin: d.bots.find((b) => b.path === "Areas/Finances")?.id ?? null,
        };
      });
      webBotId = ids.web;
      finBotId = ids.fin;
      ok(Boolean(webBotId && finBotId), `resolved bot ids (${JSON.stringify(ids)})`);

      // 1) Test per-side step attributes directly: setting data-give-right="3" hides fresh and iconifies Version/Comment
      //    without affecting the left side; setting data-give-left="1" hides the path without cutting the agent or hiding crew.
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "floating");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await p.reload();
      await p.waitForSelector(".space-ver-btn", { timeout: 10000 });
      await p.waitForSelector(".space-state:not(.stale):not(.problems)", { timeout: 10000 });
      if (await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
        await p.locator(".bot-pane .companion-close-btn:visible").first().click();
        await p.waitForSelector("#app:not(.companion-open)");
      }
      const step3Snapshot = await p.waitForFunction(() => {
        const head = document.querySelector("header.page-head");
        const ver = head?.querySelector(".space-ver-btn");
        const comment = head?.querySelector(".comment-btn");
        const agent = head?.querySelector(".page-agent");
        const crew = head?.querySelector(".page-head-id > .crew");
        if (!head || !ver || !comment || !agent || !crew) return false;
        // Set the CSS attributes and sample them in one frame of execution.
        const beforeLeft = head.dataset.giveLeft ?? "";
        const beforeRight = head.dataset.giveRight ?? "";
        head.dataset.giveRight = "3";
        const path = head.querySelector(".crumbs-path");
        const pathVisibleRightOnly = path ? getComputedStyle(path).display !== "none" : false;
        head.dataset.giveLeft = "1";
        const fresh = head.querySelector(".space-state:not(.stale):not(.problems)");
        return {
          beforeLeft,
          beforeRight,
          afterLeft: head.dataset.giveLeft ?? "",
          afterRight: head.dataset.giveRight ?? "",
          pathVisibleRightOnly,
          pathHidden: path ? getComputedStyle(path).display === "none" : true,
          freshHidden: fresh ? getComputedStyle(fresh).display === "none" : true,
          verW: Math.round(ver.getBoundingClientRect().width),
          verAria: ver.getAttribute("aria-label"),
          commentW: Math.round(comment.getBoundingClientRect().width),
          commentAria: comment.getAttribute("aria-label"),
          agentCut: agent.scrollWidth > agent.clientWidth + 1,
          crewVisible: getComputedStyle(crew).display !== "none",
        };
      }, undefined, { timeout: 10000 }).catch((cause) => {
        throw new Error("Timed out waiting for the L4 header controls before measuring give steps", { cause });
      });
      const step3Alone = await step3Snapshot.jsonValue();
      await step3Snapshot.dispose();
      ok(
        step3Alone.beforeLeft === "0"
        && step3Alone.beforeRight === "0"
        && step3Alone.afterLeft === "1"
        && step3Alone.afterRight === "3"
        && step3Alone.pathVisibleRightOnly
        && step3Alone.pathHidden
        && step3Alone.freshHidden
        && step3Alone.verW <= 34
        && /^Version \d+$/.test(step3Alone.verAria ?? "")
        && step3Alone.commentAria?.startsWith("Comment")
        && !step3Alone.agentCut
        && step3Alone.crewVisible,
        `per-side data-give-left/right standalone check failed: ${JSON.stringify(step3Alone)}`,
      );

      // 1b) With a mouse at 1440 px, the space controls stay the same and the four note tools fit in the old capsule width.
      const mouseSizesSpace = await p.evaluate(() => {
        const head = document.querySelector("header.page-head");
        head.dataset.giveLeft = "0";
        head.dataset.giveRight = "0";
        const more = head.querySelector('.page-actions > [aria-label="More"]').getBoundingClientRect();
        const segBtn = head.querySelector(".level-seg button");
        const segCs = getComputedStyle(segBtn);
        return {
          moreW: Math.round(more.width),
          moreH: Math.round(more.height),
          segPadL: Math.round(parseFloat(segCs.paddingLeft)),
          segPadR: Math.round(parseFloat(segCs.paddingRight)),
        };
      });
      ok(
        mouseSizesSpace.moreW === 36 && mouseSizesSpace.moreH === 36
        && mouseSizesSpace.segPadL === 12 && mouseSizesSpace.segPadR === 12,
        `mouse space sizes match 8e09b82: ${JSON.stringify(mouseSizesSpace)}`,
      );
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await activatePen(p);
      await p.waitForSelector(".page-head .tool-pill .tool", { timeout: 10000 });
      const mouseSizesNote = await p.evaluate(() => {
        const tool = document.querySelector(".page-head .tool-pill .tool");
        const r = tool.getBoundingClientRect();
        const cs = getComputedStyle(tool);
        return {
          toolW: r.width,
          toolH: Math.round(r.height),
          toolPadL: Math.round(parseFloat(cs.paddingLeft)),
          toolPadR: Math.round(parseFloat(cs.paddingRight)),
        };
      });
      ok(
        mouseSizesNote.toolW === 32.5 && mouseSizesNote.toolH === 30 && mouseSizesNote.toolPadL === 0 && mouseSizesNote.toolPadR === 0,
        `four mouse tools fit in the original capsule width: ${JSON.stringify(mouseSizesNote)}`,
      );
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
      await p.waitForSelector(".space-ver-btn", { timeout: 10000 });

      // 2) No infinite loop and no flash across resize, panel pin and companion open;
      //    opening companion at 1181 px drops canvas from 1093 px below 1048 px and moves the same switch element into div.level-row while keeping focus.
      await p.setViewportSize({ width: 1181, height: 800 });
      await p.reload();
      await p.waitForSelector(".space-ver-btn", { timeout: 10000 });
      if (await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
        await p.locator(".bot-pane .companion-close-btn:visible").first().click();
        await p.waitForSelector("#app:not(.companion-open)");
      }
      const beforeComp = await p.evaluate(() => {
        const head = document.querySelector("header.page-head");
        const row = head.querySelector(":scope > .page-head-row");
        const seg = head.querySelector(".level-seg");
        window.__l4SegEl = seg;
        seg?.querySelector('[aria-selected="true"]')?.focus();
        window.__giveMutations = 0;
        window.__giveMo = new MutationObserver(() => { window.__giveMutations++; });
        window.__giveMo.observe(head, { attributes: true, attributeFilter: ["data-give", "data-give-left", "data-give-right", "data-level-row"] });
        return {
          give: head.dataset.give ?? "",
          giveLeft: head.dataset.giveLeft ?? "",
          giveRight: head.dataset.giveRight ?? "",
          levelRow: head.dataset.levelRow,
          over: row.scrollWidth - row.clientWidth,
        };
      });
      await p.keyboard.press("Meta+j");
      await p.waitForSelector("#app.companion-open");
      const afterComp = await p.evaluate(async () => {
        const head = document.querySelector("header.page-head");
        const row = head.querySelector(":scope > .page-head-row");
        const seg = head.querySelector(".level-seg");
        const scroll = document.querySelector(".page-scroll");
        const pane = document.querySelector(".page-pane");
        const hr = head.getBoundingClientRect();
        const sr = scroll.getBoundingClientRect();
        const pr = pane.getBoundingClientRect();
        const immediateLevelRow = head.dataset.levelRow;
        const immediateOver = row.scrollWidth - row.clientWidth;
        const beforeQuiet = window.__giveMutations;
        await new Promise((r) => setTimeout(r, 250));
        const afterQuiet = window.__giveMutations;
        window.__giveMo.disconnect();
        return {
          immediateLevelRow,
          immediateOver,
          quietDelta: afterQuiet - beforeQuiet,
          sameElement: seg === window.__l4SegEl,
          segCount: document.querySelectorAll(".level-seg").length,
          headH: Math.round(hr.height),
          scrollTopOk: sr.top >= hr.bottom - 1,
          scrollBottomOk: Math.abs(sr.bottom - pr.bottom) <= 1,
        };
      });
      ok(
        beforeComp.over <= 0
        && beforeComp.levelRow === "0"
        && afterComp.immediateLevelRow === "1"
        && afterComp.immediateOver <= 0
        && afterComp.quietDelta === 0
        && afterComp.sameElement
        && afterComp.segCount === 1
        && afterComp.headH === 92
        && afterComp.scrollTopOk
        && afterComp.scrollBottomOk,
        `companion open settled into level-row without flash or loop: ${JSON.stringify({ beforeComp, ...afterComp })}`,
      );
      await p.locator(".bot-pane .companion-close-btn:visible").first().click();
      await p.waitForSelector("#app:not(.companion-open)");

      // 2b) Clicking Space -> Notes -> Sources -> Space leaves the switch box where it was (below 700 px and at 1440 px).
      for (const [label, vw, treeMode, expectOwnRow] of [
        ["narrow-608", 1000, "pinned", "1"],
        ["wide-1352", 1440, "floating", "0"],
      ]) {
        await p.setViewportSize({ width: vw, height: 800 });
        await p.evaluate((mode) => {
          localStorage.setItem("peers.treeMode", mode);
          localStorage.setItem("peers.companionPinned", "0");
        }, treeMode);
        await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`);
        await p.reload();
        await p.waitForSelector(".space-ver-btn", { timeout: 10000 });
        if (await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
          await p.locator(".bot-pane .companion-close-btn:visible").first().click();
          await p.waitForSelector("#app:not(.companion-open)");
        }
        const boxes = [];
        for (const [lvl, waitSel] of [["space", ".space-ver-btn"], ["notes", ".page-body .md-block"], ["sources", ".sources-view"], ["space", ".space-ver-btn"]]) {
          if (boxes.length > 0) {
            await p.locator(`.page-head .level-seg button[data-level="${lvl}"]`).click();
            await p.waitForSelector(waitSel, { timeout: 10000 });
            await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          }
          const b = await p.evaluate(() => {
            const head = document.querySelector("header.page-head");
            const r = head.querySelector(".level-seg").getBoundingClientRect();
            return { levelRow: head.dataset.levelRow, l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
          });
          boxes.push({ lvl, ...b });
        }
        const ref = boxes[0];
        const stable = boxes.every((b) =>
          b.levelRow === expectOwnRow
          && Math.abs(b.l - ref.l) <= 1
          && Math.abs(b.t - ref.t) <= 1
          && Math.abs(b.w - ref.w) <= 2
          && Math.abs(b.h - ref.h) <= 1);
        ok(stable, `level switch box stays put across levels (${label}): ${JSON.stringify(boxes)}`);
      }

      // 2c) The pinned sidebar on a tablet leaves a narrow canvas. An agent without a space gets no level row.
      await p.setViewportSize({ width: 820, height: 800 });
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "pinned");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Areas/Health/Routines.md")}`);
      await p.reload();
      await p.waitForSelector(".page-body .md-block", { timeout: 10000 });
      await setTestSidebar(p, "pinned");
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const noSwitchInfo = await p.evaluate(() => {
        const head = document.querySelector("header.page-head");
        return {
          canvas: head.clientWidth,
          hasSeg: Boolean(head.querySelector(".level-seg")),
          hasLevelRow: Boolean(head.querySelector(".level-row")),
          headH: Math.round(head.getBoundingClientRect().height),
        };
      });
      ok(noSwitchInfo.canvas <= 430 && !noSwitchInfo.hasSeg && !noSwitchInfo.hasLevelRow && noSwitchInfo.headH === 56, `page without switch never gets level-row: ${JSON.stringify(noSwitchInfo)}`);

      // 3) Step 6 Discard in More (only at step 6, with Undo matching the row button) and full path in .page-who AX name (L4 fix 11).
      await setLaunchDrafts(12);
      await p.setViewportSize({ width: 1440, height: 800 });
      await p.evaluate(() => {
        localStorage.setItem("peers.treeMode", "floating");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await p.goto(`${baseUrl}/#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`);
      await p.reload();
      await p.waitForSelector(".tool-pill .send", { timeout: 10000 });
      if (await p.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
        await p.locator(".bot-pane .companion-close-btn:visible").first().click();
        await p.waitForSelector("#app:not(.companion-open)");
      }
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const cdpWho = await p.context().newCDPSession(p);
      const axNameOf = async (sel) => {
        const doc = await cdpWho.send("DOM.getDocument", { depth: -1 });
        const { nodeId } = await cdpWho.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: sel });
        if (!nodeId) return null;
        const { nodes } = await cdpWho.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
        return { role: nodes[0]?.role?.value ?? "", name: nodes[0]?.name?.value ?? "" };
      };
      try {
        // At step 0, More must NOT hold Discard; row Discard shows Undo toast that restores all 12 notes.
        const whoStep0 = await axNameOf("header.page-head .page-who");
        ok(whoStep0?.name === "Projects / Website Relaunch", `.page-who AX name at step 0 (${JSON.stringify(whoStep0)})`);
        await p.locator(".page-head .page-actions [aria-label='More']").click();
        await p.waitForSelector('.menu[role="menu"] button', { timeout: 5000 });
        const step0MoreItems = await p.evaluate(() =>
          [...document.querySelectorAll('.menu[role="menu"] button')].map((b) => b.textContent.trim()));
        ok(!step0MoreItems.some((t) => /Discard/i.test(t)), `More omits Discard while row button shows (${step0MoreItems.join(" | ")})`);
        await p.keyboard.press("Escape");
        await p.waitForSelector('.menu[role="menu"]', { state: "detached" });

        await p.locator("header.page-head .tool-pill .discard").click();
        await p.waitForSelector(".tool-pill .send", { state: "detached", timeout: 10000 });
        await p.waitForSelector('.toast >> text=Discarded 12 comments', { timeout: 5000 });
        await p.locator('.toast button', { hasText: "Undo" }).click();
        await p.waitForSelector(".tool-pill .send", { state: "visible", timeout: 10000 });
        await p.waitForFunction(() => document.querySelector(".tool-pill .send")?.textContent?.includes("Send 12"));

        // At 1181 px with both panes open (420 px canvas -> step 6), discard leaves the row, More holds "Discard 12 comments" with the same Undo,
        // and .page-who still exposes the full folder path even with .crumbs-path hidden.
        await p.setViewportSize({ width: 1181, height: 800 });
        await setTestSidebar(p, "pinned");
        await p.locator(".companion-dock").click();
        await p.waitForSelector("#app.companion-open");
        await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const step6Note = await p.evaluate(() => {
          const head = document.querySelector("header.page-head");
          const row = head.querySelector(":scope > .page-head-row");
          const discard = head.querySelector(".tool-pill .discard");
          const send = head.querySelector(".tool-pill .send");
          const crumbsPath = head.querySelector(".crumbs-path");
          return {
            give: head.dataset.give,
            levelRow: head.dataset.levelRow,
            discardHidden: getComputedStyle(discard).display === "none",
            pathHidden: crumbsPath ? getComputedStyle(crumbsPath).display === "none" : true,
            sendAria: send.getAttribute("aria-label"),
            sendW: Math.round(send.getBoundingClientRect().width),
            overflow: row.scrollWidth - row.clientWidth,
          };
        });
        ok(
          step6Note.give === "6"
          && step6Note.levelRow === "1"
          && step6Note.discardHidden
          && step6Note.pathHidden
          && step6Note.sendAria === "Send 12 comments to Website Relaunch"
          && step6Note.overflow <= 0,
          `step 6 narrow note check failed: ${JSON.stringify(step6Note)}`,
        );
        const whoStep6 = await axNameOf("header.page-head .page-who");
        ok(whoStep6?.name === "Projects / Website Relaunch", `.page-who AX name kept full path when crumbs hidden (${JSON.stringify(whoStep6)})`);

        await p.locator(".page-head .page-actions [aria-label='More']").click();
        await p.waitForSelector('.menu[role="menu"] button >> text=Discard 12 comments', { timeout: 5000 });
        await p.locator('.menu[role="menu"] button', { hasText: "Discard 12 comments" }).click();
        await p.waitForSelector(".tool-pill .send", { state: "detached", timeout: 10000 });
        await p.waitForSelector('.toast >> text=Discarded 12 comments', { timeout: 5000 });
        await p.locator('.toast button', { hasText: "Undo" }).click();
        await p.waitForSelector(".tool-pill .send", { state: "visible", timeout: 10000 });
        await p.waitForFunction(() => document.querySelector(".tool-pill .send")?.textContent?.includes("Send 12"));
        await setLaunchDrafts(0);
      } finally {
        await cdpWho.detach().catch(() => {});
      }
      await p.evaluate(() => { localStorage.setItem("peers.treeMode", "floating"); });

      // 4) Full 576-cell matrix: 4 widths x 2 panel x 2 companion x 9 views x 2 agent name lengths x 2 pointers (fine & coarse).
      const coarseCtx = await browser.newContext({
        viewport: { width: 1440, height: 800 },
        deviceScaleFactor: 2,
        isMobile: false,
        hasTouch: true,
        colorScheme: "light",
      });
      await coarseCtx.addCookies(await desktop.cookies());
      const pCoarse = await coarseCtx.newPage();
      watch(pCoarse, "l4-header-matrix-coarse");
      await pCoarse.goto(`${baseUrl}/#/tasks`);
      await pCoarse.waitForSelector("#app");

      const measureCell = async (curPage, expectCoarse) => {
        await settled(curPage);
        await curPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        return curPage.evaluate((wantCoarse) => {
          const head = document.querySelector("header.page-head");
          const row = head.querySelector(":scope > .page-head-row");
          const lvlRow = head.querySelector(":scope > .level-row");
          const hr = head.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          const give = head.dataset.give ?? "";
          const giveLeft = head.dataset.giveLeft ?? "";
          const giveRight = head.dataset.giveRight ?? "";
          const coarse = matchMedia("(pointer: coarse)").matches;
          const limit = coarse ? 1070 : 1048;
          const inOwnRow = Boolean(lvlRow);
          const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
          const headOverflow = head.scrollWidth - head.clientWidth;
          const rowOverflow = row.scrollWidth - row.clientWidth;

          const leftOfUnified = (s) => (s === "0" || s === "1a" ? s : (s === "1" || s === "2" || s === "3" ? "1" : (s === "4" ? "4" : "5")));
          const rightOfUnified = (s) => (s === "0" || s === "1a" ? "0" : (s === "1" ? "1" : (s === "2" ? "2" : (s === "3" || s === "4" || s === "5" ? "3" : "6"))));

          const checkOverlapIn = (els, tag, out) => {
            const boxes = els
              .filter((el) => {
                if (el.classList.contains("sr-only")) return false;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .map((el) => ({ cls: el.className, r: el.getBoundingClientRect() }));
            for (let i = 0; i < boxes.length; i++) {
              for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i].r;
                const b = boxes[j].r;
                if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
                  out.push(`${tag}:${boxes[i].cls} vs ${boxes[j].cls}`);
                }
              }
            }
          };
          const rowFitsNow = () => {
            if (row.scrollWidth > row.clientWidth) return false;
            const curRr = row.getBoundingClientRect();
            const csRow = getComputedStyle(row);
            const minL = curRr.left + (parseFloat(csRow.paddingLeft) || 0) - 0.5;
            const maxR = curRr.right - (parseFloat(csRow.paddingRight) || 0) + 0.5;
            const ov = [];
            checkOverlapIn([...row.children], "row", ov);
            if (ov.length > 0) return false;
            for (const ch of row.children) {
              if (ch.classList.contains("sr-only")) continue;
              const cs = getComputedStyle(ch);
              if (cs.display === "none" || cs.visibility === "hidden") continue;
              const r = ch.getBoundingClientRect();
              if (r.width > 0 && (r.left < minL || r.right > maxR || r.top < curRr.top - 0.5 || r.bottom > curRr.bottom + 0.5)) return false;
            }
            const act = row.querySelector(":scope > .page-actions");
            if (act && getComputedStyle(act).display !== "none") {
              if (act.scrollWidth > act.clientWidth + 0.5) return false;
              const chips = act.querySelector(".app-chips");
              if (chips && getComputedStyle(chips).display !== "none" && chips.scrollWidth > chips.clientWidth + 0.5) return false;
              for (const el of act.querySelectorAll(".app-head, .app-chips, .app-chip, .app-actions, .tool-pill, button")) {
                if (el.classList.contains("sr-only")) continue;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden" || cs.display === "contents") continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0 && (r.left < minL || r.right > maxR || r.top < curRr.top - 0.5 || r.bottom > curRr.bottom + 0.5)) return false;
              }
            }
            const pCheck = row.querySelector(".crumbs-path");
            if (pCheck && getComputedStyle(pCheck).display !== "none") {
              const pr = pCheck.getBoundingClientRect();
              for (const a of pCheck.querySelectorAll("a")) {
                const ar = a.getBoundingClientRect();
                if (ar.width > 0 && ar.right > pr.right + 0.5) return false;
              }
            }
            return true;
          };

          const leftHalfFitsNow = (segNode, step) => {
            const curRr = row.getBoundingClientRect();
            const csRow = getComputedStyle(row);
            const minL = curRr.left + (parseFloat(csRow.paddingLeft) || 0) - 0.5;
            const sr = segNode.getBoundingClientRect();
            const maxR = sr.left - 16 + 0.5;
            if (maxR <= minL) return false;
            const idNode = row.querySelector(":scope > .page-head-id");
            if (!idNode || getComputedStyle(idNode).display === "none") return true;
            const ir = idNode.getBoundingClientRect();
            if (ir.left < minL || ir.right > maxR || ir.top < curRr.top - 0.5 || ir.bottom > curRr.bottom + 0.5) return false;
            if (idNode.scrollWidth > idNode.clientWidth + 0.5) return false;
            const ov = [];
            checkOverlapIn([...idNode.children], "id", ov);
            if (ov.length > 0) return false;
            for (const ch of idNode.children) {
              const cs = getComputedStyle(ch);
              if (cs.display === "none" || cs.visibility === "hidden") continue;
              const r = ch.getBoundingClientRect();
              if (r.width > 0 && (r.left < minL || r.right > maxR || r.top < curRr.top - 0.5 || r.bottom > curRr.bottom + 0.5)) return false;
            }
            const whoNode = idNode.querySelector(".page-who");
            if (whoNode && getComputedStyle(whoNode).display !== "none") {
              if (whoNode.scrollWidth > whoNode.clientWidth + 0.5) return false;
              const crumbsNode = whoNode.querySelector(".crumbs");
              if (crumbsNode && crumbsNode.scrollWidth > crumbsNode.clientWidth + 0.5) return false;
            }
            const ag = idNode.querySelector(".page-agent, .crumbs .current");
            if (ag && getComputedStyle(ag).display !== "none") {
              const ar = ag.getBoundingClientRect();
              if (ar.left < minL || ar.right > maxR || ar.top < curRr.top - 0.5 || ar.bottom > curRr.bottom + 0.5) return false;
              if (step !== "4" && step !== "5") {
                if (ag.scrollWidth > ag.clientWidth + 0.5) return false;
              } else {
                const minW = parseFloat(head.style.getPropertyValue("--page-agent-min")) || 64;
                if (ar.width < minW - 0.5) return false;
              }
            }
            const pCheck = idNode.querySelector(".crumbs-path");
            if (pCheck && getComputedStyle(pCheck).display !== "none") {
              const pr = pCheck.getBoundingClientRect();
              if (pr.left < minL || pr.right > maxR || pr.top < curRr.top - 0.5 || pr.bottom > curRr.bottom + 0.5) return false;
              if (step === "0" && pCheck.scrollWidth > pCheck.clientWidth + 0.5) return false;
              for (const a of pCheck.querySelectorAll("a")) {
                const ar = a.getBoundingClientRect();
                if (ar.width > 0 && ar.right > pr.right + 0.5) return false;
              }
            }
            return true;
          };

          const rightHalfFitsNow = (segNode) => {
            const curRr = row.getBoundingClientRect();
            const csRow = getComputedStyle(row);
            const sr = segNode.getBoundingClientRect();
            const minL = sr.right + 16 - 0.5;
            const maxR = curRr.right - (parseFloat(csRow.paddingRight) || 0) + 0.5;
            if (maxR <= minL) return false;
            const act = row.querySelector(":scope > .page-actions");
            if (!act || getComputedStyle(act).display === "none") return true;
            if (act.scrollWidth > act.clientWidth + 0.5) return false;
            const flat = [];
            const walk = (parent) => {
              for (const ch of parent.children) {
                if (ch.classList.contains("sr-only")) continue;
                const cs = getComputedStyle(ch);
                if (cs.display === "none" || cs.visibility === "hidden") continue;
                if (cs.display === "contents") walk(ch);
                else flat.push(ch);
              }
            };
            walk(act);
            const ov = [];
            checkOverlapIn(flat, "actions", ov);
            if (ov.length > 0) return false;
            for (const el of act.querySelectorAll(".app-head, .app-chips, .app-chip, .app-actions, .tool-pill, .tool-seg, button")) {
              if (el.classList.contains("sr-only")) continue;
              const cs = getComputedStyle(el);
              if (cs.display === "none" || cs.visibility === "hidden" || cs.display === "contents") continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              if (r.left < minL || r.right > maxR || r.top < curRr.top - 0.5 || r.bottom > curRr.bottom + 0.5) return false;
              if (el.matches("button, .tool-seg, .tool-pill") && el.scrollWidth > el.clientWidth + 0.5) return false;
            }
            return true;
          };

          const overlaps = [];
          checkOverlapIn([...row.children], "row", overlaps);
          const idEl = row.querySelector(".page-head-id");
          if (idEl) checkOverlapIn([...idEl.children], "id", overlaps);
          const actEl = row.querySelector(".page-actions");
          if (actEl) {
            const flat = [];
            for (const ch of actEl.children) {
              if (getComputedStyle(ch).display === "contents") {
                for (const g of ch.children) {
                  if (getComputedStyle(g).display === "contents") flat.push(...g.children);
                  else flat.push(g);
                }
              } else flat.push(ch);
            }
            checkOverlapIn(flat, "actions", overlaps);
            const appHead = actEl.querySelector(":scope > .app-head");
            if (appHead && getComputedStyle(appHead).display !== "contents") {
              checkOverlapIn([...appHead.children], "appHead", overlaps);
              const appChips = appHead.querySelector(":scope > .app-chips");
              if (appChips && getComputedStyle(appChips).display !== "none") {
                checkOverlapIn([...appChips.children], "appChips", overlaps);
              }
            }
          }

          const tapFails = [];
          if (coarse) {
            const controls = [...head.querySelectorAll('button, a[href], [role="tab"]')].filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              for (let cur = el; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
                const cs = getComputedStyle(cur);
                if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
              }
              return true;
            });
            for (const el of controls) {
              const r = el.getBoundingClientRect();
              if (r.width < 43.95 || r.height < 43.95) {
                tapFails.push(`${el.className || el.tagName}:${Math.round(r.width)}x${Math.round(r.height)}`);
              }
            }
            checkOverlapIn(controls, "tap", overlaps);
          }

          const seg = head.querySelector(".level-seg");
          const splitMode = Boolean(seg && !inOwnRow);
          const segCount = document.querySelectorAll(".level-seg").length;
          const segRect = seg?.getBoundingClientRect();
          const segInHead = !segRect || (
            segRect.left >= hr.left - 0.5 && segRect.right <= hr.right + 0.5
            && segRect.top >= hr.top - 0.5 && segRect.bottom <= hr.bottom + 0.5
          );
          const segCountsHidden = seg ? [...seg.querySelectorAll(".count")].some((c) => getComputedStyle(c).display === "none") : false;
          let centreDiff = 0;
          let leftGap = null;
          let rightGap = null;
          let centreOk = true;
          let gapsOk = true;
          if (splitMode && segRect) {
            const rowMid = (rr.left + rr.right) / 2;
            const segMid = (segRect.left + segRect.right) / 2;
            centreDiff = +Math.abs(segMid - rowMid).toFixed(3);
            centreOk = centreDiff <= 0.5;
            const visRects = (root, sel) => {
              if (!root) return [];
              const out = [];
              for (const el of root.querySelectorAll(sel)) {
                let okEl = true;
                for (let c = el; c && c !== row; c = c.parentElement) {
                  const cs = getComputedStyle(c);
                  if (cs.display === "none" || cs.visibility === "hidden") { okEl = false; break; }
                }
                if (!okEl) continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) out.push(r);
              }
              return out;
            };
            const lBoxes = visRects(idEl, ".crew, .crumbs-path, .page-agent, .crumbs .current");
            const rBoxes = visRects(actEl, ".space-state, .space-ver-btn, .comment-btn, .app-chip, .app-actions > .icon-btn, .tool-pill .send, .tool-pill .discard, .tool-pill .tool-seg, .page-actions > [aria-label='More']");
            if (lBoxes.length) leftGap = +(segRect.left - Math.max(...lBoxes.map((b) => b.right))).toFixed(2);
            if (rBoxes.length) rightGap = +(Math.min(...rBoxes.map((b) => b.left)) - segRect.right).toFixed(2);
            gapsOk = (leftGap === null || leftGap >= 15.5) && (rightGap === null || rightGap >= 15.5);
          }

          let levelRowOk = true;
          if (inOwnRow) {
            const lr = lvlRow.getBoundingClientRect();
            const expectedLrH = coarse ? 44 : 36;
            const segBtns = seg ? [...seg.querySelectorAll("button")].map((b) => b.getBoundingClientRect().width) : [];
            const eqWidths = segBtns.length > 0 && (Math.max(...segBtns) - Math.min(...segBtns) <= 2);
            levelRowOk = Boolean(seg)
              && Math.abs(lr.height - expectedLrH) <= 1
              && Math.abs(lr.width - head.clientWidth) <= 1
              && segRect != null && Math.abs(segRect.width - head.clientWidth) <= 2
              && eqWidths;
          }

          const more = row.querySelector('.page-actions > [aria-label="More"]');
          const moreRect = more?.getBoundingClientRect();
          const moreInHead = !moreRect || (
            moreRect.left >= rr.left - 0.5 && moreRect.right <= rr.right + 0.5
            && moreRect.top >= rr.top - 0.5 && moreRect.bottom <= rr.bottom + 0.5
          );

          const agent = row.querySelector(".page-agent");
          const agentRect = agent?.getBoundingClientRect();
          const agentCut = agent ? agent.scrollWidth > agent.clientWidth + 1 : false;
          const agentW = agentRect ? Math.round(agentRect.width) : 0;
          const agentHidden = Boolean(agent && getComputedStyle(agent).display === "none");

          const pathEl = row.querySelector(".crumbs-path");
          const pathHidden = pathEl ? getComputedStyle(pathEl).display === "none" : true;
          const freshEl = row.querySelector(".space-state:not(.stale):not(.problems)");
          const freshHidden = freshEl ? getComputedStyle(freshEl).display === "none" : true;
          const staleOrProb = row.querySelector(".space-state.stale, .space-state.problems");
          const staleOrProbHidden = staleOrProb ? getComputedStyle(staleOrProb).display === "none" : false;
          const verLabel = row.querySelector(".space-ver-btn .head-btn-label");
          const verIconOnly = verLabel ? verLabel.getBoundingClientRect().width <= 2 : false;
          const sendButton = row.querySelector(".tool-pill .send");
          const sendShort = /^Send \d+$/.test(sendButton?.textContent?.trim() ?? "");
          const crewEl = row.querySelector(".page-head-id > .crew");
          const crewHidden = crewEl ? getComputedStyle(crewEl).display === "none" : true;
          const discardEl = row.querySelector(".tool-pill .discard");
          const discardHidden = discardEl ? getComputedStyle(discardEl).display === "none" : true;
          const readsChip = row.querySelector(".app-chip-reads");
          const readsHidden = readsChip ? getComputedStyle(readsChip).display === "none" : true;
          const netChip = row.querySelector(".app-chip-net");
          const netHidden = netChip ? getComputedStyle(netChip).display === "none" : true;
          const runServerChip = row.querySelector(".app-chip.server:not(.hidden):not(.crashed):not(.unavailable)");
          const runServerHidden = runServerChip ? getComputedStyle(runServerChip).display === "none" : true;
          const badServerChip = row.querySelector(".app-chip.server.crashed, .app-chip.server.unavailable");
          const badServerHidden = badServerChip ? getComputedStyle(badServerChip).display === "none" : false;

          let prefixOk = !staleOrProbHidden && !badServerHidden && (!sendButton || sendShort);
          let prevStepFits = false;
          if (splitMode && seg) {
            const leftOrder = ["0", "1a", "1", "4", "5"];
            const rightOrder = ["0", "1", "2", "3", "6"];
            const lIdx = leftOrder.indexOf(giveLeft);
            const rIdx = rightOrder.indexOf(giveRight);
            if (give !== "" || lIdx < 0 || rIdx < 0) prefixOk = false;
            if (lIdx < 2 && pathEl && pathHidden) prefixOk = false;
            if (lIdx >= 2 && pathEl && !pathHidden) prefixOk = false;
            if (lIdx < 3 && agentCut) prefixOk = false;
            if (lIdx < 4 && crewEl && crewHidden) prefixOk = false;
            if (lIdx >= 4 && crewEl && !crewHidden) prefixOk = false;
            if (rIdx < 1 && readsChip && readsHidden) prefixOk = false;
            if (rIdx >= 1 && readsChip && !readsHidden) prefixOk = false;
            if (rIdx < 1 && netChip && netHidden) prefixOk = false;
            if (rIdx >= 1 && netChip && !netHidden) prefixOk = false;
            if (rIdx < 2 && freshEl && freshHidden) prefixOk = false;
            if (rIdx >= 2 && freshEl && !freshHidden) prefixOk = false;
            if (rIdx < 2 && runServerChip && runServerHidden) prefixOk = false;
            if (rIdx >= 2 && runServerChip && !runServerHidden) prefixOk = false;
            if (rIdx < 3 && verIconOnly) prefixOk = false;
            if (rIdx >= 3 && verLabel && !verIconOnly) prefixOk = false;
            if (rIdx < 4 && discardEl && discardHidden) prefixOk = false;
            if (rIdx >= 4 && discardEl && !discardHidden) prefixOk = false;

            if (lIdx > 0) {
              const prevL = leftOrder[lIdx - 1];
              head.dataset.giveLeft = prevL;
              if (leftHalfFitsNow(seg, prevL)) prevStepFits = true;
              head.dataset.giveLeft = giveLeft;
            }
            if (rIdx > 0) {
              const prevR = rightOrder[rIdx - 1];
              head.dataset.giveRight = prevR;
              if (rightHalfFitsNow(seg)) prevStepFits = true;
              head.dataset.giveRight = giveRight;
            }
          } else {
            const order = ["0", "1a", "1", "2", "3", "4", "5", "6", "7"];
            const idx = order.indexOf(give);
            if (idx < 0 || giveLeft !== leftOfUnified(give) || giveRight !== rightOfUnified(give)) prefixOk = false;
            if (idx < 2 && pathEl && pathHidden) prefixOk = false;
            if (idx >= 2 && pathEl && !pathHidden) prefixOk = false;
            if (idx < 2 && readsChip && readsHidden) prefixOk = false;
            if (idx >= 2 && readsChip && !readsHidden) prefixOk = false;
            if (idx < 2 && netChip && netHidden) prefixOk = false;
            if (idx >= 2 && netChip && !netHidden) prefixOk = false;
            if (idx < 3 && freshEl && freshHidden) prefixOk = false;
            if (idx >= 3 && freshEl && !freshHidden) prefixOk = false;
            if (idx < 3 && runServerChip && runServerHidden) prefixOk = false;
            if (idx >= 3 && runServerChip && !runServerHidden) prefixOk = false;
            if (idx < 4 && verIconOnly) prefixOk = false;
            if (idx >= 4 && verLabel && !verIconOnly) prefixOk = false;
            if (idx < 5 && agentCut) prefixOk = false;
            if (idx < 6 && crewEl && crewHidden) prefixOk = false;
            if (idx >= 6 && crewEl && !crewHidden) prefixOk = false;
            if (idx < 7 && discardEl && discardHidden) prefixOk = false;
            if (idx >= 7 && discardEl && !discardHidden) prefixOk = false;

            if (idx > 0) {
              const prev = order[idx - 1];
              head.dataset.give = prev;
              head.dataset.giveLeft = leftOfUnified(prev);
              head.dataset.giveRight = rightOfUnified(prev);
              prevStepFits = rowFitsNow();
              head.dataset.give = give;
              head.dataset.giveLeft = giveLeft;
              head.dataset.giveRight = giveRight;
            }
          }

          const step7Ok = give !== "7" || Boolean(seg && lvlRow?.contains(seg) && agentHidden);
          const lastUnifiedStepFits = !inOwnRow || (give !== "6" && give !== "7") || rowFitsNow();

          // Switch placement check: below limit MUST be in own row; above limit, only if safeguard applied.
          let switchPlaceOk = true;
          let safeguardApplied = false;
          if (!seg) {
            switchPlaceOk = !inOwnRow;
          } else if (head.clientWidth < limit) {
            switchPlaceOk = inOwnRow;
          } else if (inOwnRow) {
            safeguardApplied = true;
            const prevGive = head.dataset.give;
            const prevGiveL = head.dataset.giveLeft;
            const prevGiveR = head.dataset.giveRight;
            const prevLevelRow = head.dataset.levelRow;
            const actionsNode = row.querySelector(":scope > .page-actions");
            if (actionsNode) row.insertBefore(seg, actionsNode);
            else row.append(seg);
            head.dataset.levelRow = "0";
            head.removeAttribute("data-give");
            head.dataset.giveLeft = "5";
            head.dataset.giveRight = "6";
            const fitsInRowAtLast = leftHalfFitsNow(seg, "5") && rightHalfFitsNow(seg) && row.scrollWidth <= row.clientWidth;
            lvlRow.append(seg);
            head.dataset.levelRow = prevLevelRow;
            if (prevGive !== undefined) head.dataset.give = prevGive;
            if (prevGiveL !== undefined) head.dataset.giveLeft = prevGiveL;
            if (prevGiveR !== undefined) head.dataset.giveRight = prevGiveR;
            switchPlaceOk = !fitsInRowAtLast;
          }

          const parts = {};
          for (const [k, sel] of [
            ["agent", ".page-agent"], ["seg", ".level-seg"], ["state", ".space-state"],
            ["ver", ".space-ver-btn"], ["comment", ".comment-btn"],
            ["chips", ".app-chips"], ["appActions", ".app-actions"],
            ["send", ".tool-pill .send"], ["toolSeg", ".tool-pill .tool-seg"],
            ["more", '.page-actions > [aria-label="More"]'],
          ]) {
            const el = head.querySelector(sel);
            if (el && getComputedStyle(el).display !== "none") parts[k] = Math.round(el.getBoundingClientRect().width);
          }

          const expectedHeadH = inOwnRow ? (coarse ? 100 : 92) : 56;
          return {
            coarse,
            coarseOk: coarse === wantCoarse,
            splitMode,
            give,
            giveLeft,
            giveRight,
            inOwnRow,
            safeguardApplied,
            headH: Math.round(hr.height),
            expectedHeadH,
            headCW: head.clientWidth,
            rowSW: row.scrollWidth,
            headOverflow,
            rowOverflow,
            docOverflow,
            overlaps,
            tapFails,
            segCount,
            segInHead,
            segCountsHidden,
            centreDiff,
            leftGap,
            rightGap,
            centreOk,
            gapsOk,
            levelRowOk,
            switchPlaceOk,
            moreInHead,
            agentW,
            agentCut,
            step7Ok,
            lastUnifiedStepFits,
            prefixOk,
            prevStepFits,
            parts,
          };
        }, expectCoarse);
      };

      const stepCounts = {};
      const placeCounts = { inRow: 0, ownRowLimit: 0, ownRowSafeguard: 0 };
      const structuralFails = [];
      const overflowCells = [];
      let totalCells = 0;

      try {
        await Promise.all([p, pCoarse].map(async (curPage) => {
          await curPage.setViewportSize({ width: 1440, height: 800 });
          await curPage.evaluate(() => {
            localStorage.setItem("peers.treeMode", "floating");
            localStorage.setItem("peers.companionPinned", "0");
          });
          await curPage.goto(`${baseUrl}/#/tasks`);
          await curPage.reload();
          await curPage.waitForSelector("#app");
        }));

        const paneStates = [
          [false, false],
          [false, true],
          [true, true],
          [true, false],
        ];

        for (const nameMode of ["demo", "long60"]) {
          const wantWebName = nameMode === "long60" ? LONG_NAME : "Website Relaunch";
          const wantFinName = nameMode === "long60" ? LONG_NAME : "Finances";
          await setBotName(webBotId, wantWebName);
          await setBotName(finBotId, wantFinName);
          await waitForAsync(p, async ({ wId, wName, fId, fName }) => {
            const d = await (await fetch("/api/state")).json();
            const wb = d.bots.find((b) => b.id === wId);
            const fb = d.bots.find((b) => b.id === fId);
            return wb?.name === wName && fb?.name === fName;
          }, { wId: webBotId, wName: wantWebName, fId: finBotId, fName: wantFinName },
          `both agent names to match the ${nameMode} fixture`);

          const viewDefs = [
            {
              name: "fresh-space",
              expectAgent: wantWebName,
              setup: async () => {
                writeFileSync(webSpacePath, freshWebSpace);
                writeFileSync(finBudgetPath, origFinBudget);
                writeFileSync(finSpacePath, origFinSpace);
              },
              hash: `#/p/${encodeURI("Projects/Website Relaunch/Space/index.html")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".space-ver-btn", { timeout: 10000 });
                await curPage.waitForSelector(".space-state:not(.stale):not(.problems)", { state: "attached", timeout: 10000 });
              },
            },
            {
              name: "stale-space",
              expectAgent: wantFinName,
              setup: async () => {
                writeFileSync(finSpacePath, origFinSpace);
                writeFileSync(finBudgetPath, `${origFinBudget}\n- L4 matrix stale ${Date.now()}\n`);
              },
              hash: `#/p/${encodeURI("Areas/Finances/Space/index.html")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".space-ver-btn", { timeout: 10000 });
                await curPage.waitForSelector(".space-state.stale", { state: "visible", timeout: 10000 });
              },
            },
            {
              name: "problems-space",
              expectAgent: wantFinName,
              setup: async () => {
                writeFileSync(finBudgetPath, origFinBudget);
                writeFileSync(finSpacePath, brokenFinSpace);
              },
              hash: `#/p/${encodeURI("Areas/Finances/Space/index.html")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".space-ver-btn", { timeout: 10000 });
                await curPage.waitForSelector(".space-state.problems", { state: "visible", timeout: 10000 });
              },
            },
            {
              name: "note",
              expectAgent: wantWebName,
              setup: async () => { await setLaunchDrafts(0); },
              hash: `#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".page-body .md-block", { timeout: 10000 });
                await curPage.waitForSelector(".tool-pill .send", { state: "detached", timeout: 5000 });
              },
            },
            {
              name: "note-12drafts",
              expectAgent: wantWebName,
              setup: async () => { await setLaunchDrafts(12); },
              hash: `#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".page-body .md-block", { timeout: 10000 });
                await curPage.waitForSelector(".tool-pill .send", { state: "visible", timeout: 10000 });
                await curPage.waitForFunction(() => document.querySelector(".tool-pill .send")?.textContent?.includes("Send 12"));
              },
            },
            {
              name: "note-123drafts",
              expectAgent: wantWebName,
              setup: async () => { await setLaunchDrafts(123); },
              hash: `#/p/${encodeURI("Projects/Website Relaunch/Launch plan.md")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".page-body .md-block", { timeout: 10000 });
                await curPage.waitForSelector(".tool-pill .send", { state: "visible", timeout: 10000 });
                await curPage.waitForFunction(() => document.querySelector(".tool-pill .send")?.getAttribute("aria-label")?.startsWith("Send 50 of 123 comments"));
              },
            },
            {
              name: "app-running",
              expectAgent: wantFinName,
              setup: async () => {
                probing = false;
                writeFileSync(expenseServerPath, origExpenseServer);
                await p.evaluate(async () => {
                  await fetch("/api/apps/grant", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Peers": "1" },
                    body: JSON.stringify({ root: "Areas/Finances/Expense log", network: [], server: true }),
                  });
                  await fetch("/api/apps/server/restart", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Peers": "1" },
                    body: JSON.stringify({ root: "Areas/Finances/Expense log" }),
                  });
                });
              },
              hash: `#/p/${encodeURI("Areas/Finances/Expense log/index.html")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".app-chip.server.running", { state: "attached", timeout: 15000 });
                await curPage.waitForSelector(".app-chip-reads", { state: "attached", timeout: 5000 });
              },
              afterLoad: async (curPage) => {
                await curPage.locator(".page-head .page-actions [aria-label='More']").click();
                await curPage.waitForSelector('.menu[role="menu"] button >> text=Permissions', { timeout: 5000 });
                await curPage.locator('.menu[role="menu"] button', { hasText: "Permissions" }).click();
                await curPage.waitForSelector(".modal .app-perms", { timeout: 5000 });
                await curPage.locator(".modal .actions button", { hasText: "Close" }).click();
                await curPage.waitForSelector(".modal", { state: "detached", timeout: 5000 });
              },
            },
            {
              name: "app-crashed",
              expectAgent: wantFinName,
              setup: async () => {
                probing = true;
                writeFileSync(expenseServerPath, "import sys\nsys.exit(1)\n");
                await p.evaluate(async () => {
                  await fetch("/api/apps/server/stop", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Peers": "1" },
                    body: JSON.stringify({ root: "Areas/Finances/Expense log" }),
                  });
                  await fetch("/api/apps/server/restart", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Peers": "1" },
                    body: JSON.stringify({ root: "Areas/Finances/Expense log" }),
                  }).catch(() => {});
                });
              },
              hash: `#/p/${encodeURI("Areas/Finances/Expense log/index.html")}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".app-chip.server.crashed", { state: "visible", timeout: 15000 });
              },
              cleanup: async () => {
                writeFileSync(expenseServerPath, origExpenseServer);
                probing = false;
              },
            },
            {
              name: "sources",
              expectAgent: wantWebName,
              setup: async () => {},
              hash: `#/sources/${encodeURIComponent(webBotId)}`,
              wait: async (curPage) => {
                await curPage.waitForSelector(".sources-view", { timeout: 10000 });
              },
            },
          ];

          for (const v of viewDefs) {
            await v.setup();
            await Promise.all([["fine", p], ["coarse", pCoarse]].map(async ([ptrMode, curPage]) => {
              const isCoarseMode = ptrMode === "coarse";
              await curPage.setViewportSize({ width: 1440, height: 800 });
              await curPage.goto(`${baseUrl}/#/tasks`);
              await curPage.goto(`${baseUrl}/${v.hash}`);
              await v.wait(curPage);
              await curPage.waitForFunction(
                (expected) => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === expected,
                v.expectAgent,
                { timeout: 10000 },
              );
              if (v.afterLoad && ptrMode === "fine" && nameMode === "demo") await v.afterLoad(curPage);

              for (const width of [1440, 1181, 1000, 820]) {
                await curPage.setViewportSize({ width, height: 800 });
                for (const [panelPinned, compOpen] of paneStates) {
                  const curComp = await curPage.evaluate(() => document.getElementById("app").classList.contains("companion-open"));
                  if (compOpen && !curComp) {
                    await curPage.locator(".companion-dock").click();
                    await curPage.waitForSelector("#app.companion-open");
                  } else if (!compOpen && curComp) {
                    await curPage.locator(".bot-pane .companion-close-btn:visible").first().click();
                    await curPage.waitForSelector("#app:not(.companion-open)");
                  }
                  const wantPinnedNow = panelPinned && !(width < 1181 && compOpen);
                  const curPinned = await curPage.evaluate(() => document.getElementById("app").classList.contains("panel-pinned"));
                  if (wantPinnedNow && !curPinned) {
                    const curPeek = await curPage.evaluate(() => document.getElementById("app").classList.contains("panel-peek"));
                    if (!curPeek) {
                      await curPage.locator(".app-rail .ar-toggle").click();
                      await curPage.waitForSelector("#app.panel-peek");
                    }
                    await curPage.locator(".tree-pane .tree-pin-btn").click();
                    await curPage.waitForSelector("#app.panel-pinned");
                  } else if (!wantPinnedNow && curPinned) {
                    await curPage.locator(".tree-pane .tree-pin-btn").click();
                    await curPage.waitForSelector("#app:not(.panel-pinned)");
                  }

                  const m = await measureCell(curPage, isCoarseMode);
                  totalCells++;
                  const stepKey = m.splitMode ? `${m.giveLeft}/${m.giveRight}` : m.give;
                  stepCounts[stepKey] = (stepCounts[stepKey] ?? 0) + 1;
                  if (!m.inOwnRow) placeCounts.inRow++;
                  else if (m.safeguardApplied) placeCounts.ownRowSafeguard++;
                  else placeCounts.ownRowLimit++;
                  const key = `${ptrMode} ${nameMode} ${width}px pin=${panelPinned ? 1 : 0} comp=${compOpen ? 1 : 0} ${v.name}`;
                  if (
                    !m.coarseOk
                    || Math.abs(m.headH - m.expectedHeadH) > 1
                    || m.overlaps.length > 0
                    || m.tapFails.length > 0
                    || m.segCount > 1
                    || m.segCountsHidden
                    || !m.centreOk
                    || !m.gapsOk
                    || !m.levelRowOk
                    || !m.switchPlaceOk
                    || !m.step7Ok
                    || !m.lastUnifiedStepFits
                    || !m.prefixOk
                    || m.prevStepFits
                    || (m.agentCut && m.agentW < 64)
                  ) {
                    structuralFails.push(`${key}: ${JSON.stringify(m)}`);
                  }
                  if (m.headOverflow > 0 || m.rowOverflow > 0 || m.docOverflow > 0 || !m.segInHead || !m.moreInHead) {
                    overflowCells.push(`${key} (step=${stepKey}, ownRow=${m.inOwnRow ? 1 : 0}, canvas=${m.headCW}px, rowSW=${m.rowSW}px, docOver=${m.docOverflow}px, parts=${JSON.stringify(m.parts)})`);
                  }
                }
              }
            }));
            if (v.cleanup) await v.cleanup();
          }
        }
      } finally {
        await coarseCtx.close().catch(() => {});
      }

      console.log(`    matrix: ${totalCells} cells, steps=${JSON.stringify(stepCounts)}, place=${JSON.stringify(placeCounts)}, structuralFails=${structuralFails.length}, notFitting=${overflowCells.length}`);
      for (const line of overflowCells) console.log(`    overflow: ${line}`);
      ok(totalCells === 576, `expected 576 matrix cells, got ${totalCells}`);
      ok(structuralFails.length === 0, `header matrix structural failures (${structuralFails.length}): ${structuralFails.slice(0, 5).join(" | ")}`);
      ok(overflowCells.length === 0, `${overflowCells.length} of ${totalCells} cells still do not fit (see overflow lines above)`);
    } finally {
      probing = false;
      await setLaunchDrafts(0).catch(() => {});
      if (webBotId) await setBotName(webBotId, "Website Relaunch").catch(() => {});
      if (finBotId) await setBotName(finBotId, "Finances").catch(() => {});
      writeFileSync(webSpacePath, origWebSpace);
      writeFileSync(finBudgetPath, origFinBudget);
      writeFileSync(finSpacePath, origFinSpace);
      writeFileSync(expenseServerPath, origExpenseServer);
      await p.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
      }).catch(() => {});
      await p.close();
    }
  });

  await stage("L4: level switch keeps its place across clicks, states, centre and safeguard (C9.1)", async () => {
    const LONG40 = "Website Relaunch And Launch Coordination";
    const NOTE_PATH = "Projects/Website Relaunch/Launch plan.md";
    const WEB_SPACE_PATH = "Projects/Website Relaunch/Space/index.html";
    const FIN_SPACE_PATH = "Areas/Finances/Space/index.html";
    const finBudgetPath = join(vault, "Areas/Finances/Budget 2026.md");
    const finSpacePath = join(vault, FIN_SPACE_PATH);
    const webSpacePath = join(vault, WEB_SPACE_PATH);
    const origFinBudget = readFileSync(finBudgetPath, "utf8");
    const origFinSpace = readFileSync(finSpacePath, "utf8");
    const origWebSpace = readFileSync(webSpacePath, "utf8");
    const brokenFinSpace = origFinSpace.replace(/\sdata-from="Areas\/Finances\/Budget 2026\.md#Kitchen fund"/, "");

    const pFine = await desktop.newPage();
    watch(pFine, "l4-switch-fine");
    const coarseCtx = await browser.newContext({
      viewport: { width: 1440, height: 800 },
      deviceScaleFactor: 2,
      isMobile: false,
      hasTouch: true,
      colorScheme: "light",
    });
    await coarseCtx.addCookies(await desktop.cookies());
    const pCoarse = await coarseCtx.newPage();
    watch(pCoarse, "l4-switch-coarse");

    let webBotId = null;
    let finBotId = null;
    const setBotName = async (pageObj, id, name) => {
      await pageObj.evaluate(async ({ id, name }) => {
        await fetch(`/api/bots/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-Peers": "1" },
          body: JSON.stringify({ name }),
        });
      }, { id, name });
    };
    const setDrafts = async (pageObj, count, path = NOTE_PATH) => {
      await pageObj.evaluate(async ({ path, n }) => {
        const res = await fetch(`/api/annotations?path=${encodeURIComponent(path)}`);
        const existing = await res.json();
        await Promise.all((existing.notes ?? []).map((a) =>
          fetch(`/api/annotations/${a.annotation_id}`, { method: "DELETE", headers: { "X-Peers": "1" } })));
        const stamp = Date.now();
        for (let i = 0; i < n; i += 20) {
          const batch = [];
          for (let j = i; j < Math.min(n, i + 20); j++) {
            batch.push(fetch("/api/annotations", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Peers": "1" },
              body: JSON.stringify({
                path,
                client_key: `l4-sw-${stamp}-${j + 1}`,
                tool: "select",
                anchor: { lines: [1, 1], quote: { exact: "Launch" } },
                instruction: `Switch stability note ${j + 1}`,
              }),
            }));
          }
          await Promise.all(batch);
        }
      }, { path, n: count });
    };
    const setCanvas = async (curPage, targetCanvas, compOpen) => {
      const curComp = await curPage.evaluate(() => document.getElementById("app").classList.contains("companion-open"));
      if (compOpen && !curComp) {
        await curPage.keyboard.press("Meta+j");
        await curPage.waitForSelector("#app.companion-open", { timeout: 5000 });
      } else if (!compOpen && curComp) {
        await curPage.locator(".bot-pane .companion-close-btn:visible").first().click();
        await curPage.waitForSelector("#app:not(.companion-open)", { timeout: 5000 });
      }
      const guess = compOpen ? targetCanvas + 472 : targetCanvas + 100;
      await curPage.setViewportSize({ width: Math.max(820, guess), height: 800 });
      await curPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const actual = await curPage.evaluate(() => document.querySelector("header.page-head")?.clientWidth ?? 0);
      if (actual > 0 && actual !== targetCanvas) {
        await curPage.setViewportSize({ width: Math.max(820, guess + (targetCanvas - actual)), height: 800 });
        await curPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
    };
    const inspectSwitchRow = async (curPage, expectCoarse) => {
      await curPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      return curPage.evaluate((wantCoarse) => {
        const head = document.querySelector("header.page-head");
        const row = head.querySelector(":scope > .page-head-row");
        const seg = head.querySelector(".level-seg");
        const rr = row.getBoundingClientRect();
        const hr = head.getBoundingClientRect();
        const sr = seg?.getBoundingClientRect();
        const csRow = getComputedStyle(row);
        const minL = rr.left + (parseFloat(csRow.paddingLeft) || 0) - 0.5;
        const maxR = rr.right - (parseFloat(csRow.paddingRight) || 0) + 0.5;
        const rowMid = (rr.left + rr.right) / 2;
        const segMid = sr ? (sr.left + sr.right) / 2 : 0;
        const idEl = row.querySelector(":scope > .page-head-id");
        const actEl = row.querySelector(":scope > .page-actions");

        const visRects = (root, sel) => {
          if (!root) return [];
          const out = [];
          for (const el of root.querySelectorAll(sel)) {
            let okEl = true;
            for (let c = el; c && c !== row; c = c.parentElement) {
              const cs = getComputedStyle(c);
              if (cs.display === "none" || cs.visibility === "hidden") { okEl = false; break; }
            }
            if (!okEl) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) out.push({ el, r });
          }
          return out;
        };

        const leftItems = visRects(idEl, ".crew, .crumbs-path, .page-agent, .crumbs .current");
        const rightItems = visRects(actEl, ".space-state, .space-ver-btn, .comment-btn, .tool-pill .send, .tool-pill .discard, .tool-pill .tool, .page-actions > [aria-label='More']");
        const leftGap = sr && leftItems.length ? +(sr.left - Math.max(...leftItems.map((x) => x.r.right))).toFixed(2) : null;
        const rightGap = sr && rightItems.length ? +(Math.min(...rightItems.map((x) => x.r.left)) - sr.right).toFixed(2) : null;

        const problems = [];
        if (document.documentElement.scrollWidth > window.innerWidth) problems.push("docOverflow");
        if (head.scrollWidth > head.clientWidth) problems.push("headOverflow");
        if (row.scrollWidth > row.clientWidth) problems.push("rowOverflow");
        if (document.querySelectorAll(".level-seg").length !== 1) problems.push("segCount");
        if (sr && (sr.left < hr.left - 0.5 || sr.right > hr.right + 0.5 || sr.top < hr.top - 0.5 || sr.bottom > hr.bottom + 0.5)) problems.push("segOutside");
        for (const b of seg ? seg.querySelectorAll("button") : []) {
          if (b.scrollWidth > b.clientWidth + 1) problems.push(`segCut:${b.textContent.trim()}`);
        }
        const allBoxes = [
          ...leftItems.map((x) => x.r),
          ...(sr && seg?.parentElement === row ? [sr] : []),
          ...rightItems.map((x) => x.r),
        ];
        for (const b of allBoxes) {
          if (b.left < minL || b.right > maxR || b.top < rr.top - 0.5 || b.bottom > rr.bottom + 0.5) problems.push("controlOutside");
        }
        for (let i = 0; i < allBoxes.length; i++) {
          for (let j = i + 1; j < allBoxes.length; j++) {
            const a = allBoxes[i], b = allBoxes[j];
            if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) problems.push("overlap");
          }
        }
        if (wantCoarse) {
          for (const el of head.querySelectorAll('button, a[href], [role="tab"]')) {
            let okEl = true;
            for (let c = el; c && c instanceof HTMLElement; c = c.parentElement) {
              const cs = getComputedStyle(c);
              if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) { okEl = false; break; }
            }
            if (!okEl) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (r.width < 43.95 || r.height < 43.95) problems.push(`tapSmall:${Math.round(r.width)}x${Math.round(r.height)}`);
          }
        }
        for (const el of actEl ? actEl.querySelectorAll("button, .tool-seg") : []) {
          let okEl = true;
          for (let c = el; c && c !== row; c = c.parentElement) {
            if (getComputedStyle(c).display === "none") { okEl = false; break; }
          }
          if (okEl && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) problems.push("actionCut");
        }

        const crewEl = idEl?.querySelector(":scope > .crew");
        const pathEl = idEl?.querySelector(".crumbs-path");
        const agentEl = idEl?.querySelector(".page-agent, .crumbs .current");
        return {
          canvas: head.clientWidth,
          levelRow: head.dataset.levelRow ?? (seg?.parentElement?.classList.contains("level-row") ? "1" : "0"),
          giveLeft: head.dataset.giveLeft ?? "",
          segLeft: sr ? Math.round(sr.left) : null,
          segWidth: sr ? Math.round(sr.width) : null,
          notesCountText: seg?.querySelector('[data-level="notes"] .count')?.textContent?.trim() ?? null,
          sourcesCountText: seg?.querySelector('[data-level="sources"] .count')?.textContent?.trim() ?? null,
          centreDiff: sr ? +Math.abs(segMid - rowMid).toFixed(3) : null,
          leftGap,
          rightGap,
          problems,
          leftView: {
            crewVis: crewEl ? getComputedStyle(crewEl).display !== "none" : false,
            pathVis: pathEl ? getComputedStyle(pathEl).display !== "none" : false,
            agentText: agentEl?.textContent?.trim() ?? "",
            agentW: agentEl ? Math.round(agentEl.getBoundingClientRect().width) : 0,
            agentCut: agentEl ? agentEl.scrollWidth > agentEl.clientWidth + 1 : false,
          },
        };
      }, expectCoarse);
    };

    try {
      await Promise.all([pFine, pCoarse].map(async (curPage) => {
        await curPage.setViewportSize({ width: 1440, height: 800 });
        await curPage.goto(`${baseUrl}/#/tasks`);
        await curPage.evaluate(() => {
          localStorage.setItem("peers.treeMode", "floating");
          localStorage.setItem("peers.companionPinned", "0");
        });
        await curPage.reload();
        await curPage.waitForSelector("#app");
      }));

      const ids = await pFine.evaluate(async () => {
        const d = await (await fetch("/api/state")).json();
        return {
          web: d.bots.find((b) => b.path === "Projects/Website Relaunch")?.id ?? null,
          fin: d.bots.find((b) => b.path === "Areas/Finances")?.id ?? null,
        };
      });
      webBotId = ids.web;
      finBotId = ids.fin;
      ok(Boolean(webBotId && finBotId), `resolved bot ids (${JSON.stringify(ids)})`);

      const LIMIT_FINE = 1048;
      const LIMIT_COARSE = 1070;

      // A) Clicks + Centre + Matrix check: canvases from fixed width to 1340 step 20,
      //    short name and 40-char name, companion closed and open, Space -> Notes -> Sources -> Notes -> Space.
      const lastClickWidth = 1340;
      const clickWidthStep = 20;
      await setDrafts(pFine, 12);
      const clickFails = [];
      let clickCells = 0;
      let clickMoved = 0;
      for (const [nm, nv] of [["short", "Website Relaunch"], ["long40", LONG40]]) {
        await setBotName(pFine, webBotId, nv);
        for (let dl = Date.now() + 8000; Date.now() < dl;) {
          const synced = await pFine.evaluate(async ({ id, want }) => {
            const d = await (await fetch("/api/state")).json();
            return d.bots.find((b) => b.id === id)?.name === want;
          }, { id: webBotId, want: nv });
          if (synced) break;
          await pFine.waitForTimeout(50);
        }
        await Promise.all([["fine", pFine, false, LIMIT_FINE], ["coarse", pCoarse, true, LIMIT_COARSE]].map(async ([ptr, curPage, isCoarse, limit]) => {
          await curPage.goto(`${baseUrl}/#/p/${encodeURI(WEB_SPACE_PATH)}`);
          await curPage.waitForSelector(".space-ver-btn", { timeout: 10000 });
          await curPage.waitForFunction((want) => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === want, nv, { timeout: 10000 });
          for (const comp of [false, true]) {
            for (let cw = limit; cw <= lastClickWidth; cw += clickWidthStep) {
              await setCanvas(curPage, cw, comp);
              const seq = [{ at: "space0", ...(await inspectSwitchRow(curPage, isCoarse)) }];
              for (const [lvl, waitSel] of [
                ["notes", ".page-body .md-block"],
                ["sources", ".sources-view"],
                ["notes", ".page-body .md-block"],
                ["space", ".space-ver-btn"],
              ]) {
                await curPage.locator(`.level-seg button[data-level="${lvl}"]`).click();
                await curPage.waitForSelector(waitSel, { timeout: 10000 });
                seq.push({ at: lvl, ...(await inspectSwitchRow(curPage, isCoarse)) });
              }
              clickCells++;
              const ref = seq[0];
              const bad = [];
              let moved = false;
              for (const x of seq) {
                if (x.levelRow !== "0") { bad.push(`${x.at}:ownRow=${x.levelRow}`); moved = true; }
                if (x.segLeft !== ref.segLeft) { bad.push(`${x.at}:left ${ref.segLeft}->${x.segLeft}`); moved = true; }
                if (x.segWidth !== ref.segWidth) { bad.push(`${x.at}:width ${ref.segWidth}->${x.segWidth}`); moved = true; }
                if (x.centreDiff > 0.5) bad.push(`${x.at}:centre=${x.centreDiff}`);
                if (x.leftGap !== null && x.leftGap < 15.5) bad.push(`${x.at}:leftGap=${x.leftGap}`);
                if (x.rightGap !== null && x.rightGap < 15.5) bad.push(`${x.at}:rightGap=${x.rightGap}`);
                if (x.problems.length) bad.push(`${x.at}:${x.problems.join(",")}`);
                if (JSON.stringify(x.leftView) !== JSON.stringify(ref.leftView)) {
                  bad.push(`${x.at}:leftChanged(${JSON.stringify(ref.leftView)}->${JSON.stringify(x.leftView)})`);
                }
              }
              if (moved) clickMoved++;
              if (bad.length) clickFails.push(`${ptr} ${nm} comp=${comp ? 1 : 0} cw=${cw}: ${bad.slice(0, 4).join("; ")}`);
            }
          }
        }));
      }
      console.log(`    clicks: ${clickCells} cells, moved=${clickMoved}, fails=${clickFails.length}`);
      const widthsFrom = (limit) => Math.floor((lastClickWidth - limit) / clickWidthStep) + 1;
      const expectedClickCells = 2 * 2 * (widthsFrom(LIMIT_FINE) + widthsFrom(LIMIT_COARSE));
      ok(clickCells === expectedClickCells, `expected ${expectedClickCells} click cells, got ${clickCells}`);
      ok(clickFails.length === 0, `clicks stability/centre/matrix failed (${clickFails.length}): ${clickFails.slice(0, 5).join(" | ")}`);

      // B) States + Centre + Matrix check:
      //    - Space: fresh -> stale -> problems (mouse & touch, short & 40-char name, canvases [limit, 1200, 1340])
      //    - Notes: 0 -> 1 -> 3 -> 12 drafts arriving live with companion open (mouse & touch, short & 40-char name, canvases [limit, 1200])
      const stateFails = [];
      let stateCells = 0;
      let stateMoved = 0;
      for (const [nm, nv] of [["short", "Finances"], ["long40", LONG40]]) {
        await setBotName(pFine, finBotId, nv);
        await setBotName(pFine, webBotId, nm === "short" ? "Website Relaunch" : LONG40);

        // Space states: open once in fine & coarse, then walk fresh -> stale -> problems across all 3 widths per pointer.
        writeFileSync(finSpacePath, origFinSpace);
        writeFileSync(finBudgetPath, origFinBudget);
        await Promise.all([pFine, pCoarse].map(async (curPage) => {
          await curPage.goto(`${baseUrl}/#/p/${encodeURI(FIN_SPACE_PATH)}`);
          await curPage.waitForSelector(".space-state:not(.stale):not(.problems)", { state: "attached", timeout: 10000 });
          await curPage.waitForFunction((want) => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === want, nv, { timeout: 10000 });
        }));
        const freshByKey = new Map();
        const staleByKey = new Map();
        const probByKey = new Map();
        const ptrPages = [["fine", pFine, false, LIMIT_FINE], ["coarse", pCoarse, true, LIMIT_COARSE]];
        await Promise.all(ptrPages.map(async ([ptr, curPage, isCoarse, limit]) => {
          for (const cw of [limit, 1200, 1340]) {
            await setCanvas(curPage, cw, false);
            freshByKey.set(`${ptr}:${cw}`, await inspectSwitchRow(curPage, isCoarse));
          }
        }));
        writeFileSync(finBudgetPath, `${origFinBudget}\n- switch stale ${Date.now()}\n`);
        await Promise.all(ptrPages.map(async ([ptr, curPage, isCoarse, limit]) => {
          await curPage.waitForSelector(".space-state.stale", { state: "visible", timeout: 10000 });
          for (const cw of [limit, 1200, 1340]) {
            await setCanvas(curPage, cw, false);
            staleByKey.set(`${ptr}:${cw}`, await inspectSwitchRow(curPage, isCoarse));
          }
        }));
        writeFileSync(finBudgetPath, origFinBudget);
        writeFileSync(finSpacePath, brokenFinSpace);
        await Promise.all(ptrPages.map(async ([ptr, curPage, isCoarse, limit]) => {
          await curPage.waitForSelector(".space-state.problems", { state: "visible", timeout: 10000 });
          for (const cw of [limit, 1200, 1340]) {
            await setCanvas(curPage, cw, false);
            probByKey.set(`${ptr}:${cw}`, await inspectSwitchRow(curPage, isCoarse));
          }
        }));
        for (const [ptr, , , limit] of ptrPages) {
          for (const cw of [limit, 1200, 1340]) {
            const sFresh = freshByKey.get(`${ptr}:${cw}`);
            const sStale = staleByKey.get(`${ptr}:${cw}`);
            const sProb = probByKey.get(`${ptr}:${cw}`);
            stateCells++;
            const bad = [];
            let moved = false;
            for (const [lbl, s] of [["fresh", sFresh], ["stale", sStale], ["problems", sProb]]) {
              if (s.levelRow !== "0") { bad.push(`${lbl}:ownRow=${s.levelRow}`); moved = true; }
              if (s.segLeft !== sFresh.segLeft || s.segWidth !== sFresh.segWidth) {
                bad.push(`${lbl}:box ${sFresh.segLeft}/${sFresh.segWidth}->${s.segLeft}/${s.segWidth}`);
                moved = true;
              }
              if (s.centreDiff > 0.5) bad.push(`${lbl}:centre=${s.centreDiff}`);
              if (s.leftGap !== null && s.leftGap < 15.5) bad.push(`${lbl}:leftGap=${s.leftGap}`);
              if (s.rightGap !== null && s.rightGap < 15.5) bad.push(`${lbl}:rightGap=${s.rightGap}`);
              if (s.problems.length) bad.push(`${lbl}:${s.problems.join(",")}`);
            }
            if (moved) stateMoved++;
            if (bad.length) stateFails.push(`space ${ptr} ${nm} cw=${cw}: ${bad.join("; ")}`);
          }
        }

        // Notes states: drafts 0 -> 1 -> 3 -> 12 arriving live with companion open at [limit, 1200].
        const webWant = nm === "short" ? "Website Relaunch" : LONG40;
        await Promise.all([pFine, pCoarse].map(async (curPage) => {
          await curPage.goto(`${baseUrl}/#/p/${encodeURI(NOTE_PATH)}`);
          await curPage.waitForSelector(".page-body .md-block", { timeout: 10000 });
          await curPage.waitForFunction((want) => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === want, webWant, { timeout: 10000 });
        }));
        for (const idxW of [0, 1]) {
          const cwFine = idxW === 0 ? LIMIT_FINE : 1200;
          const cwCoarse = idxW === 0 ? LIMIT_COARSE : 1200;
          await setDrafts(pFine, 0);
          await Promise.all([
            (async () => {
              await pFine.waitForSelector(".tool-pill .send", { state: "detached", timeout: 10000 });
              await setCanvas(pFine, cwFine, true);
            })(),
            (async () => {
              await pCoarse.waitForSelector(".tool-pill .send", { state: "detached", timeout: 10000 });
              await setCanvas(pCoarse, cwCoarse, true);
            })(),
          ]);
          const seqFine = [["0", await inspectSwitchRow(pFine, false)]];
          const seqCoarse = [["0", await inspectSwitchRow(pCoarse, true)]];
          for (const n of [1, 3, 12]) {
            await setDrafts(pFine, n);
            await Promise.all([
              pFine.waitForFunction((want) => document.querySelector(".tool-pill .send")?.textContent?.includes(`Send ${want}`), n, { timeout: 10000 }),
              pCoarse.waitForFunction((want) => document.querySelector(".tool-pill .send")?.textContent?.includes(`Send ${want}`), n, { timeout: 10000 }),
            ]);
            seqFine.push([String(n), await inspectSwitchRow(pFine, false)]);
            seqCoarse.push([String(n), await inspectSwitchRow(pCoarse, true)]);
          }
          for (const [ptr, cw, seq] of [["fine", cwFine, seqFine], ["coarse", cwCoarse, seqCoarse]]) {
            const s0 = seq[0][1];
            stateCells++;
            const bad = [];
            let moved = false;
            for (const [lbl, s] of seq) {
              if (s.canvas !== s0.canvas) bad.push(`d${lbl}:canvas ${s0.canvas}->${s.canvas}`);
              if (s.levelRow !== "0") { bad.push(`d${lbl}:ownRow=${s.levelRow}`); moved = true; }
              if (s.segLeft !== s0.segLeft || s.segWidth !== s0.segWidth) {
                bad.push(`d${lbl}:box ${s0.segLeft}/${s0.segWidth}->${s.segLeft}/${s.segWidth}`);
                moved = true;
              }
              if (s.centreDiff > 0.5) bad.push(`d${lbl}:centre=${s.centreDiff}`);
              if (s.leftGap !== null && s.leftGap < 15.5) bad.push(`d${lbl}:leftGap=${s.leftGap}`);
              if (s.rightGap !== null && s.rightGap < 15.5) bad.push(`d${lbl}:rightGap=${s.rightGap}`);
              if (s.problems.length) bad.push(`d${lbl}:${s.problems.join(",")}`);
            }
            if (moved) stateMoved++;
            if (bad.length) stateFails.push(`notes ${ptr} ${nm} cw=${cw}: ${bad.join("; ")}`);
          }
        }
      }
      console.log(`    states: ${stateCells} cells, moved=${stateMoved}, fails=${stateFails.length}`);
      ok(stateCells === 20, `expected 20 state cells, got ${stateCells}`);
      ok(stateFails.length === 0, `states stability/centre/matrix failed (${stateFails.length}): ${stateFails.slice(0, 5).join(" | ")}`);

      // C) Largest switch ("Notes 99+" / "Sources 99+" with 99 drafts), count cap (99, 100, 236, 1204),
      //    and safeguard (123 drafts at the mouse limit 1048 px), all with real vault pages in an isolated server.
      await withIsolatedServer("", async ({ baseUrl: isoUrl, pairUrl: isoPair, vaultDir: isoVault, workDir: isoWork }) => {
        const isoFineCtx = await browser.newContext({
          viewport: { width: 1440, height: 800 },
          deviceScaleFactor: 2,
          colorScheme: "light",
        });
        const isoCoarseCtx = await browser.newContext({
          viewport: { width: 1440, height: 800 },
          deviceScaleFactor: 2,
          isMobile: false,
          hasTouch: true,
          colorScheme: "light",
        });
        const pIsoFine = await isoFineCtx.newPage();
        watch(pIsoFine, "l4-max-switch-fine");
        const pIsoCoarse = await isoCoarseCtx.newPage();
        watch(pIsoCoarse, "l4-max-switch-coarse");
        const cdpIso = await isoFineCtx.newCDPSession(pIsoFine);
        const axNameOfIso = async (sel) => {
          const doc = await cdpIso.send("DOM.getDocument", { depth: -1 });
          const { nodeId } = await cdpIso.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: sel });
          if (!nodeId) return null;
          const { nodes } = await cdpIso.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
          return { role: nodes[0]?.role?.value ?? "", name: nodes[0]?.name?.value ?? "" };
        };
        const waitOwnedNotes = async (curPage, want) => {
          await waitForAsync(curPage, async (target) => {
            const { tree } = await (await fetch("/api/tree")).json();
            const walk = (node) => {
              if (!node) return 0;
              if (node.type === "file") {
                return Number(node.kind === "page" && node.path.startsWith("Projects/Website Relaunch/"));
              }
              return (node.children ?? []).reduce((count, child) => count + walk(child), 0);
            };
            return walk(tree) === target;
          }, want, `the Website Relaunch tree to contain exactly ${want} pages`, 20_000);
        };

        try {
          await pIsoFine.goto(isoPair);
          await pIsoFine.waitForSelector(".today h1.home-title, .app-rail", { timeout: 20000 });
          await isoCoarseCtx.addCookies(await isoFineCtx.cookies());
          await Promise.all([pIsoFine, pIsoCoarse].map(async (curPage) => {
            await curPage.goto(`${isoUrl}/#/tasks`);
            await curPage.evaluate(() => {
              localStorage.setItem("peers.treeMode", "floating");
              localStorage.setItem("peers.companionPinned", "0");
            });
            await curPage.reload();
            await curPage.waitForSelector("#app");
          }));

          const isoWeb = await pIsoFine.evaluate(async () => {
            const d = await (await fetch("/api/state")).json();
            const b = d.bots.find((x) => x.path === "Projects/Website Relaunch");
            return b ? { id: b.id, front: b.front ?? null } : null;
          });
          const isoWebId = isoWeb?.id ?? null;
          const isoWebFront = isoWeb?.front ?? NOTE_PATH;
          ok(Boolean(isoWebId && isoWebFront), `isolated server resolved Website Relaunch bot (${JSON.stringify(isoWeb)})`);

          // C1) Cap at 99 notes (draws "99") and 100 sources (draws "99+", reader hears "Sources 100").
          await pIsoFine.goto(`${isoUrl}/#/sources/${encodeURIComponent(isoWebId)}`);
          await pIsoFine.waitForSelector(".sources-view", { timeout: 15000 });
          await pIsoFine.waitForSelector('.level-seg button[data-level="sources"] .count', { timeout: 10000 });
          const cap99 = {
            notesText: (await pIsoFine.locator('.level-seg button[data-level="notes"] .count').textContent()).trim(),
            notesAx: await axNameOfIso('.level-seg button[data-level="notes"]'),
            sourcesText: (await pIsoFine.locator('.level-seg button[data-level="sources"] .count').textContent()).trim(),
            sourcesAx: await axNameOfIso('.level-seg button[data-level="sources"]'),
          };
          ok(
            cap99.notesText === "99"
            && cap99.notesAx?.name === "Notes 99"
            && cap99.sourcesText === "99+"
            && cap99.sourcesAx?.name === "Sources 100",
            `level switch cap at 99 notes / 100 sources failed: ${JSON.stringify(cap99)}`,
          );

          // Add 1 real note -> 100 notes (draws "99+", reader hears "Notes 100").
          writeFileSync(join(isoVault, "Projects/Website Relaunch/Extra 096.md"), "# Extra 096\n\nx\n");
          await waitOwnedNotes(pIsoFine, 100);
          await pIsoFine.reload();
          await pIsoFine.waitForSelector(".sources-view", { timeout: 15000 });
          await pIsoFine.waitForSelector('.level-seg button[data-level="sources"] .count', { timeout: 10000 });
          const cap100 = {
            notesText: (await pIsoFine.locator('.level-seg button[data-level="notes"] .count').textContent()).trim(),
            notesAx: await axNameOfIso('.level-seg button[data-level="notes"]'),
            sourcesText: (await pIsoFine.locator('.level-seg button[data-level="sources"] .count').textContent()).trim(),
            sourcesAx: await axNameOfIso('.level-seg button[data-level="sources"]'),
          };
          ok(
            cap100.notesText === "99+"
            && cap100.notesAx?.name === "Notes 100"
            && cap100.sourcesText === "99+"
            && cap100.sourcesAx?.name === "Sources 100",
            `level switch cap at 100 notes / 100 sources failed: ${JSON.stringify(cap100)}`,
          );

          // C2) Largest switch ("Notes 99+", "Sources 99+") + 99 drafts on the agent's front note:
          //     canvases [limit - 2, limit, limit + 4, limit + 8, limit + 10, limit + 20],
          //     mouse & touch, short & 40-char name, stepping Space -> Notes -> Sources -> Notes -> Space.
          await setDrafts(pIsoFine, 99, isoWebFront);
          await pIsoCoarse.goto(`${isoUrl}/#/sources/${encodeURIComponent(isoWebId)}`);
          await pIsoCoarse.reload();
          await pIsoCoarse.waitForSelector(".sources-view", { timeout: 15000 });
          await pIsoCoarse.waitForSelector('.level-seg button[data-level="sources"] .count', { timeout: 10000 });

          const maxFails = [];
          let maxCells = 0;
          let maxInRowCells = 0;
          let maxBelowCells = 0;
          for (const [nm, nv] of [["short", "Website Relaunch"], ["long40", LONG40]]) {
            await setBotName(pIsoFine, isoWebId, nv);
            for (let dl = Date.now() + 8000; Date.now() < dl;) {
              const synced = await pIsoFine.evaluate(async ({ id, want }) => {
                const d = await (await fetch("/api/state")).json();
                return d.bots.find((b) => b.id === id)?.name === want;
              }, { id: isoWebId, want: nv });
              if (synced) break;
              await pIsoFine.waitForTimeout(50);
            }
            await Promise.all([["fine", pIsoFine, false, LIMIT_FINE], ["coarse", pIsoCoarse, true, LIMIT_COARSE]].map(async ([ptr, curPage, isCoarse, limit]) => {
              await curPage.goto(`${isoUrl}/#/p/${encodeURI(WEB_SPACE_PATH)}`);
              await curPage.waitForSelector(".space-ver-btn", { timeout: 15000 });
              await curPage.waitForFunction((want) => document.querySelector("header.page-head .page-agent")?.textContent?.trim() === want, nv, { timeout: 10000 });
              for (const delta of [-2, 0, 4, 8, 10, 20]) {
                const cw = limit + delta;
                const expectOwnRow = delta < 0;
                await setCanvas(curPage, cw, false);
                const seq = [{ at: "space0", ...(await inspectSwitchRow(curPage, isCoarse)) }];
                for (const [lvl, waitSel] of [
                  ["notes", ".page-body .md-block"],
                  ["sources", ".sources-view"],
                  ["notes", ".page-body .md-block"],
                  ["space", ".space-ver-btn"],
                ]) {
                  await curPage.locator(`.level-seg button[data-level="${lvl}"]`).click();
                  await curPage.waitForSelector(waitSel, { timeout: 15000 });
                  if (lvl === "notes") {
                    await curPage.waitForFunction(() => /^Send 50 of 99 comments/.test(document.querySelector(".tool-pill .send")?.getAttribute("aria-label") ?? ""), null, { timeout: 10000 });
                  }
                  seq.push({ at: lvl, ...(await inspectSwitchRow(curPage, isCoarse)) });
                }
                maxCells++;
                if (expectOwnRow) maxBelowCells++;
                else maxInRowCells++;
                const ref = seq[0];
                const bad = [];
                for (const x of seq) {
                  if (x.canvas !== cw) bad.push(`${x.at}:canvas=${x.canvas}!=${cw}`);
                  if (x.notesCountText !== "99+" || x.sourcesCountText !== "99+") {
                    bad.push(`${x.at}:counts=${x.notesCountText}/${x.sourcesCountText}`);
                  }
                  if (expectOwnRow) {
                    if (x.levelRow !== "1") bad.push(`${x.at}:expectedOwnRow(got ${x.levelRow})`);
                  } else {
                    if (x.levelRow !== "0") bad.push(`${x.at}:ownRow=${x.levelRow}`);
                    if (x.segLeft !== ref.segLeft) bad.push(`${x.at}:left ${ref.segLeft}->${x.segLeft}`);
                    if (x.segWidth !== ref.segWidth) bad.push(`${x.at}:width ${ref.segWidth}->${x.segWidth}`);
                    if (x.centreDiff > 0.5) bad.push(`${x.at}:centre=${x.centreDiff}`);
                    if (x.leftGap !== null && x.leftGap < 16) bad.push(`${x.at}:leftGap=${x.leftGap}`);
                    if (x.rightGap !== null && x.rightGap < 16) bad.push(`${x.at}:rightGap=${x.rightGap}`);
                    if (JSON.stringify(x.leftView) !== JSON.stringify(ref.leftView)) {
                      bad.push(`${x.at}:leftChanged(${JSON.stringify(ref.leftView)}->${JSON.stringify(x.leftView)})`);
                    }
                  }
                  if (x.problems.length) bad.push(`${x.at}:${x.problems.join(",")}`);
                }
                if (bad.length) maxFails.push(`${ptr} ${nm} cw=${cw}: ${bad.slice(0, 4).join("; ")}`);
              }
            }));
          }
          console.log(`    largest-switch: ${maxCells} cells (inRow=${maxInRowCells}, below=${maxBelowCells}), fails=${maxFails.length}`);
          ok(maxCells === 24, `expected 24 largest-switch cells, got ${maxCells}`);
          ok(maxFails.length === 0, `largest-switch checks failed (${maxFails.length}): ${maxFails.slice(0, 5).join(" | ")}`);

          // C3) Safeguard: on a 1048 px canvas (at the new mouse limit) with "Notes 99+" / "Sources 99+"
          //     and 123 drafts, enlarge the capped send target by a digit to exercise overflow at step 6. The switch leaves the row once
          //     and stays out across Space/Sources/Notes until the agent or canvas width changes.
          await setBotName(pIsoFine, isoWebId, "Website Relaunch");
          await setDrafts(pIsoFine, 123, isoWebFront);
          await pIsoFine.goto(`${isoUrl}/#/p/${encodeURI(isoWebFront)}`);
          await pIsoFine.reload();
          await pIsoFine.waitForSelector(".tool-pill .send", { timeout: 15000 });
          await pIsoFine.waitForFunction(() =>
            document.querySelector(".tool-pill .send")?.getAttribute("aria-label")?.startsWith("Send 50 of 123 comments")
            && document.querySelector('.level-seg button[data-level="sources"] .count')?.textContent?.trim() === "99+",
          null, { timeout: 15000 });
          await pIsoFine.evaluate(() => {
            const probe = new CSSStyleSheet();
            probe.replaceSync('header.page-head:is([data-give-right="3"], [data-give-right="6"]) .tool-pill .send { padding-inline-end: 42px; }');
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, probe];
          });
          await setCanvas(pIsoFine, LIMIT_FINE, false);
          const sgNotes = await inspectSwitchRow(pIsoFine, false);
          await pIsoFine.locator('.level-seg button[data-level="space"]').click();
          await pIsoFine.waitForSelector(".space-ver-btn", { timeout: 15000 });
          const sgSpace = await inspectSwitchRow(pIsoFine, false);
          await pIsoFine.locator('.level-seg button[data-level="sources"]').click();
          await pIsoFine.waitForSelector(".sources-view", { timeout: 15000 });
          const sgSources = await inspectSwitchRow(pIsoFine, false);
          // Changing the agent at the same 1048 px canvas resets the safeguard.
          await pIsoFine.goto(`${isoUrl}/#/p/${encodeURI(FIN_SPACE_PATH)}`);
          await pIsoFine.waitForSelector(".space-ver-btn", { timeout: 15000 });
          const sgOtherAgent = await inspectSwitchRow(pIsoFine, false);
          // Returning to Website Relaunch Notes at 1048 px triggers the safeguard again; widening to 1068 px resets it.
          await pIsoFine.goto(`${isoUrl}/#/p/${encodeURI(isoWebFront)}`);
          await pIsoFine.waitForFunction(() =>
            document.querySelector(".tool-pill .send")?.getAttribute("aria-label")?.startsWith("Send 50 of 123 comments")
            && document.querySelector('.level-seg button[data-level="sources"] .count')?.textContent?.trim() === "99+",
          null, { timeout: 15000 });
          await pIsoFine.evaluate(() => {
            const probe = new CSSStyleSheet();
            probe.replaceSync('header.page-head:is([data-give-right="3"], [data-give-right="6"]) .tool-pill .send { padding-inline-end: 42px; }');
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, probe];
          });
          const sgBackNote = await inspectSwitchRow(pIsoFine, false);
          await setCanvas(pIsoFine, LIMIT_FINE + 20, false);
          const sgWider = await inspectSwitchRow(pIsoFine, false);
          ok(
            sgNotes.levelRow === "1"
            && sgSpace.levelRow === "1"
            && sgSources.levelRow === "1"
            && sgOtherAgent.levelRow === "0"
            && sgBackNote.levelRow === "1"
            && sgWider.levelRow === "0",
            `safeguard latches across levels and resets on agent or width change at ${LIMIT_FINE}px: ${JSON.stringify({
              sgNotes: sgNotes.levelRow,
              sgSpace: sgSpace.levelRow,
              sgSources: sgSources.levelRow,
              sgOtherAgent: sgOtherAgent.levelRow,
              sgBackNote: sgBackNote.levelRow,
              sgWider: sgWider.levelRow,
            })}`,
          );

          // C4) Cap at 236 and 1204 real notes (plus phone screen check at 1204 notes).
          const addNotesBatch = async (batchName, count, targetTotal) => {
            const stageDir = join(isoWork, batchName);
            mkdirSync(stageDir, { recursive: true });
            for (let i = 1; i <= count; i++) {
              writeFileSync(join(stageDir, `N${String(i).padStart(4, "0")}.md`), `# ${batchName} ${i}\n`);
            }
            renameSync(stageDir, join(isoVault, "Projects/Website Relaunch", batchName));
            await waitOwnedNotes(pIsoFine, targetTotal);
            await pIsoFine.reload();
            await pIsoFine.waitForSelector('.level-seg button[data-level="notes"] .count', { timeout: 15000 });
            return {
              notesText: (await pIsoFine.locator('.level-seg button[data-level="notes"] .count').textContent()).trim(),
              notesAx: await axNameOfIso('.level-seg button[data-level="notes"]'),
            };
          };

          const cap236 = await addNotesBatch("Batch236", 136, 236);
          ok(
            cap236.notesText === "99+" && cap236.notesAx?.name === "Notes 236",
            `level switch cap at 236 notes failed: ${JSON.stringify(cap236)}`,
          );

          const cap1204 = await addNotesBatch("Batch1204", 968, 1204);
          ok(
            cap1204.notesText === "99+" && cap1204.notesAx?.name === "Notes 1204",
            `level switch cap at 1204 notes failed: ${JSON.stringify(cap1204)}`,
          );

          // Phone screen uses the same levelSwitch() function and gets the same cap and reader name.
          await pIsoFine.setViewportSize({ width: 390, height: 844 });
          await pIsoFine.waitForSelector('header.page-head .level-row .level-seg button[data-level="notes"] .count', { timeout: 10000 });
          const capPhone1204 = {
            notesText: (await pIsoFine.locator('header.page-head .level-row .level-seg button[data-level="notes"] .count').textContent()).trim(),
            notesAx: await axNameOfIso('header.page-head .level-row .level-seg button[data-level="notes"]'),
          };
          ok(
            capPhone1204.notesText === "99+" && capPhone1204.notesAx?.name === "Notes 1204",
            `phone level switch cap at 1204 notes failed: ${JSON.stringify(capPhone1204)}`,
          );
          console.log("    cap: 99->99, 100->99+ (Notes 100 / Sources 100), 236->99+ (Notes 236), 1204->99+ (Notes 1204, desktop & phone)");
        } finally {
          await cdpIso.detach().catch(() => {});
          await isoCoarseCtx.close().catch(() => {});
          await isoFineCtx.close().catch(() => {});
        }
      }, (isoVault) => {
        // Pre-seed 97 extra sources and 95 extra notes (4 demo + 95 = 99 notes, 3 demo + 97 = 100 sources).
        const links = [];
        for (let i = 1; i <= 97; i++) {
          const n = String(i).padStart(3, "0");
          writeFileSync(join(isoVault, `Sources/Extra src ${n}.md`), `# Extra src ${n}\n`);
          links.push(`- [[Sources/Extra src ${n}]]`);
        }
        for (let i = 1; i <= 95; i++) {
          const n = String(i).padStart(3, "0");
          writeFileSync(join(isoVault, `Projects/Website Relaunch/Extra ${n}.md`), `# Extra ${n}\n\n${i === 1 ? links.join("\n") : "x"}\n`);
        }
      });
    } finally {
      await setDrafts(pFine, 0).catch(() => {});
      if (webBotId) await setBotName(pFine, webBotId, "Website Relaunch").catch(() => {});
      if (finBotId) await setBotName(pFine, finBotId, "Finances").catch(() => {});
      writeFileSync(webSpacePath, origWebSpace);
      writeFileSync(finBudgetPath, origFinBudget);
      writeFileSync(finSpacePath, origFinSpace);
      await pFine.evaluate(() => {
        localStorage.removeItem("peers.treeMode");
        localStorage.removeItem("peers.companionPinned");
      }).catch(() => {});
      await coarseCtx.close().catch(() => {});
      await pFine.close().catch(() => {});
    }
  });

  await stage("duo folded-l: Home capture shows at once in the visible Vault chat", async () => {
    const duoCtx = await browser.newContext({
      viewport: { width: 669, height: 867 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    await duoCtx.addInitScript(() => {
      try {
        Object.defineProperty(window, "viewport", {
          configurable: true,
          value: {
            segments: [
              { left: 0, top: 0, width: 669, height: 424 },
              { left: 0, top: 444, width: 669, height: 423 },
            ],
          },
        });
        Object.defineProperty(navigator, "devicePosture", {
          configurable: true,
          value: { type: "folded", addEventListener() {}, removeEventListener() {} },
        });
      } catch { /* ignore */ }
    });
    const duoPage = await duoCtx.newPage();
    watch(duoPage, "duo-folded-l");
    try {
      await duoPage.goto(`${baseUrl}/?pair=${pairingCode()}`);
      await duoPage.waitForSelector('#app[data-duo-mode="folded-l"]');
      await duoPage.waitForSelector(".today.home-v2");
      ok((await duoPage.locator(".capture").count()) === 0, "folded-l Home has no .capture");
      // Capture via command bar opened from deck Search -> toast shows, route stays on Home.
      await duoPage.locator(".duo-deck-bar button", { hasText: "Search" }).click();
      await duoPage.waitForSelector(".palette.command-bar .cb-input");
      await duoPage.locator('.palette.command-bar .cb-modes button[data-mode="capture"]').click();
      await duoPage.fill(".palette.command-bar .cb-input", "Check folded-l capture");
      await duoPage.locator(".palette.command-bar .cb-input").press("Enter");
      await duoPage.waitForSelector(".palette.command-bar", { state: "detached" });
      await duoPage.waitForSelector(".toast:not(.out) >> text=Sent to Vault to file", { timeout: 10000 });
      const afterCapture = await duoPage.evaluate(async () => {
        const s = await import("/web/state.ts");
        const home = document.querySelector(".today.home-v2");
        const r = home ? home.getBoundingClientRect() : null;
        return {
          hash: location.hash,
          view: s.store.get().route.view,
          homeVisible: Boolean(r && r.width > 0 && r.height > 0),
        };
      });
      const isHomeHash = (h) => h === "" || h === "#" || h === "#/" || h === "#/today";
      ok(
        isHomeHash(afterCapture.hash) && afterCapture.view === "today" && afterCapture.homeVisible,
        `folded-l capture stays on Home (${JSON.stringify(afterCapture)})`,
      );
      // Ask Vault via command bar -> message appears immediately in the visible lower Vault chat pane.
      await duoPage.locator(".duo-deck-bar button", { hasText: "Search" }).click();
      await duoPage.waitForSelector(".palette.command-bar .cb-input");
      await duoPage.locator('.palette.command-bar .cb-modes button[data-mode="ask"]').click();
      await duoPage.fill(".palette.command-bar .cb-input", "Check folded-l ask");
      await duoPage.locator(".palette.command-bar .cb-input").press("Enter");
      await duoPage.waitForSelector(".palette.command-bar", { state: "detached" });
      await duoPage.waitForFunction(() => {
        const name = document.querySelector(".bot-pane .bot-id .name")?.textContent ?? "";
        const bubble = [...document.querySelectorAll(".bot-pane .msg.mine .bubble")].find((b) =>
          (b.textContent ?? "").includes("Check folded-l ask"),
        );
        if (!name.includes("Vault") || !bubble) return false;
        const r = bubble.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top >= 444;
      }, null, { timeout: 10000 });
      await duoPage.waitForSelector(".bot-pane .msg .bot-text >> text=Demo mode", { timeout: 15000 });
    } finally {
      await duoCtx.close();
    }
  });
}

try {
  const url = await waitForServer(() => log, "server");
  const baseUrl = new URL(url).origin;
  console.log(`Peers e2e on ${baseUrl}/`);
  if (searchOnly) await runPhoneSearchOnly(baseUrl, url);
  else await runJourney(baseUrl, url);
  ok(errors.length === 0, `no page errors (${errors.join(" | ")})`);
  const summary = searchOnly ? "Phone search stage passed (one stage)" : "All steps passed";
  console.log(`\n${summary} in ${((Date.now() - t0) / 1000).toFixed(1)} s. Screenshots: ${SHOTS}`);
} catch (err) {
  if (!failures.length) console.log(`  ✖ ${step}: ${safeDiagnostic(err.message)}`);
  if (errors.length) console.log(`Browser errors:\n  ${safeDiagnostic(errors.join("\n  "))}`);
  console.log(`\nServer log:\n${safeDiagnostic(log).slice(-2000)}`);
  process.exitCode = 1;
} finally {
  await Promise.race([
    Promise.allSettled([webkit?.close(), browser?.close()]),
    new Promise((r) => setTimeout(r, 5000).unref()),
  ]);
  for (const child of demoServers.keys()) child.kill("SIGTERM");
  await Promise.race([
    Promise.all([...demoServers.keys()].map((child) =>
      child.exitCode !== null || child.signalCode !== null ? undefined : new Promise((r) => child.once("exit", r)),
    )),
    new Promise((r) => setTimeout(r, 2000)),
  ]);
  for (const [child, dir] of demoServers) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  clearTimeout(watchdog);
  if (stageTimedOut) process.exit(1);
}
void readFileSync;
