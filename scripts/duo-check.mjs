#!/usr/bin/env node
/**
 * Browser verification across all six iPhone Duo views and postures:
 *   - Closed · Vertical (466x678 standalone cover rail, installed upright/180deg/keyboard, Safari full-bleed & 382x618 constrained, 464x620 inner Split View)
 *   - Closed · Horizontal (594x406 Safari constrained, 678x466 standalone cover rail, installed sideways & 270deg)
 *   - Open · Vertical (669x867)
 *   - Open · Horizontal (951x620)
 *   - Folded · Book (951x620 with 2 horizontal segments)
 *   - Folded · L-Mode (669x867 & 951x669 with 2 vertical segments)
 *   - Quiet + 27-agent vault checks (no asking face when nothing waits, +N overflow)
 *   - Settings switcher + regression checks on 393x852 & 1440x900
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/duo-check.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForAsync } from "./wait-for-async.mjs";
import { financesFixture } from "./space-fixture.mjs";
import { checkNeedsPositions } from "./needs-journey.mjs";

import { assertPeekBox, assertSharedSidebarBoxes, assertSidebarContents, checkDuoSidebarColumn, openDuoSidebars, sidebarBoxes } from "./duo-sidebar.mjs";
import { assertRequestCardBox } from "./request-card-journey.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

let pw;
for (const base of [process.env.PEERS_PLAYWRIGHT, ROOT].filter(Boolean)) {
  try { pw = createRequire(join(base, "noop.js"))("playwright-core"); break; } catch { /* next */ }
}
if (!pw) {
  console.error("playwright-core not found. Install it and set PEERS_PLAYWRIGHT to its folder.");
  process.exit(2);
}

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

const cli = ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli", "main.ts")];
const PAGE_HASH = "#/p/Projects/Website%20Relaunch/Launch%20plan.md";
const SPACE_HASH = "#/p/Projects/Website%20Relaunch/Space/index.html";

function ok(cond, msg) {
  if (!cond) throw new Error(msg);
}

let nextDuoPort = Number(process.env.PEERS_DUO_PORT ?? process.env.PEERS_TEST_PORT ?? 0);
function freePort() {
  const probePort = nextDuoPort ? nextDuoPort++ : 0;
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(probePort, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolvePort(port));
    });
  });
}

function startDemoServer({ port, demoStates = "", extraAgents = false }) {
  const work = mkdtempSync(join(tmpdir(), "peers-duo-"));
  const vault = join(work, "vault");
  const state = join(work, "state");
  cpSync(join(ROOT, "examples", "vault"), vault, { recursive: true });
  if (extraAgents) {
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
  const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: demoStates },
  });
  let log = "";
  server.stdout.on("data", (d) => { log += d; });
  server.stderr.on("data", (d) => { log += d; });

  const baseUrl = `http://127.0.0.1:${port}`;
  let initialPairUrl = null;
  let usedInitial = false;

  async function waitForServer() {
    for (let i = 0; i < 100; i++) {
      const m = /\?pair=(\w{6})/.exec(log);
      if (m) {
        initialPairUrl = `${baseUrl}/?pair=${m[1]}`;
        return initialPairUrl;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`server did not start:\n${log}`);
  }

  function pairingUrl() {
    if (initialPairUrl && !usedInitial) {
      usedInitial = true;
      return initialPairUrl;
    }
    const r = spawnSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], { cwd: ROOT, encoding: "utf8" });
    const m = /Pairing code: (\w{6})/.exec(r.stdout);
    if (!m) throw new Error(`could not mint pairing code: ${r.stdout}${r.stderr}`);
    return `${baseUrl}/?pair=${m[1]}`;
  }

  async function stop() {
    if (server.exitCode === null) {
      server.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => server.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return { baseUrl, vault, waitForServer, pairingUrl, stop };
}

async function settled(page) {
  await page.evaluate(async () => {
    const running = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([
      Promise.all(running.map((a) => a.finished.catch(() => {}))),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  });
}

async function holdCaptureFailure(page, message) {
  const messages = /\/api\/bots\/[^/]+\/messages$/;
  const release = Promise.withResolvers();
  let held = false;
  const handle = async (route) => {
    if (held || route.request().method() !== "POST") return route.continue();
    held = true;
    await release.promise;
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: message }),
    });
  };
  await page.route(messages, handle);
  return {
    fail: release.resolve,
    async dispose() {
      release.resolve();
      await page.unroute(messages, handle);
    },
  };
}

async function openPairedContext(browser, srv, opts, initEnv) {
  const ctx = await browser.newContext(opts);
  if (initEnv) {
    await ctx.addInitScript((env) => {
      try {
        if (env.safe) {
          const orig = window.getComputedStyle;
          window.getComputedStyle = function (el, ...rest) {
            const cs = orig.call(this, el, ...rest);
            if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
              const s = env.safe;
              return new Proxy(cs, {
                get(target, prop) {
                  if (prop === "paddingTop") return `${s.top}px`;
                  if (prop === "paddingRight") return `${s.right}px`;
                  if (prop === "paddingBottom") return `${s.bottom}px`;
                  if (prop === "paddingLeft") return `${s.left}px`;
                  const v = target[prop];
                  return typeof v === "function" ? v.bind(target) : v;
                },
              });
            }
            return cs;
          };
        }
        if (env.standalone === true) {
          Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
        }
        if (typeof env.angle === "number") {
          Object.defineProperty(screen, "orientation", {
            configurable: true,
            value: { angle: env.angle, type: "portrait-primary", addEventListener() {}, removeEventListener() {} },
          });
        }
        if (env.segments) {
          Object.defineProperty(window, "viewport", {
            configurable: true,
            value: { segments: env.segments },
          });
          Object.defineProperty(navigator, "devicePosture", {
            configurable: true,
            value: { type: env.posture ?? "folded", addEventListener() {}, removeEventListener() {} },
          });
        }
      } catch { /* ignore */ }
    }, initEnv);
  }
  const page = await ctx.newPage();
  await page.goto(srv.pairingUrl());
  await page.waitForSelector("#app[data-duo-mode]");
  await page.waitForSelector("h1.home-title");
  await page.waitForFunction(() => {
    const t = document.querySelector(".today h1.home-title")?.textContent?.trim();
    return Boolean(t && t !== "Catching up…");
  });
  return { ctx, page };
}

async function checkOpenRail(page, expectedWidth, label) {
  await page.waitForSelector("nav.app-rail .ar-face");
  const res = await page.evaluate(async () => {
    const { needsCount, railOrder } = await import("/web/lib/agents.ts");
    const [state, today, tasks] = await Promise.all([
      fetch("/api/state").then((r) => r.json()),
      fetch("/api/today").then((r) => r.json()),
      fetch("/api/tasks").then((r) => r.json()),
    ]);
    const ordered = railOrder(state.bots ?? []);
    const vaultBot = ordered.find((b) => b.kind === "vault") ?? null;
    const rail = document.querySelector("nav.app-rail");
    const r = rail.getBoundingClientRect();
    const btns = [...rail.querySelectorAll("button")].filter((b) => {
      const cs = getComputedStyle(b);
      return b.getClientRects().length > 0 && cs.visibility !== "hidden";
    });
    const labels = btns.map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "");
    const faceIds = [...rail.querySelectorAll(".ar-face")].map((b) => b.dataset.bot ?? "");
    const expectedShown = ordered.slice(0, faceIds.length);
    if (vaultBot && faceIds.length > 0 && !expectedShown.some((b) => b.id === vaultBot.id)) {
      expectedShown[expectedShown.length - 1] = vaultBot;
    }
    const expectedIds = expectedShown.map((b) => b.id);
    const moreBtn = rail.querySelector(".ar-more");
    const moreText = moreBtn ? moreBtn.textContent?.trim() ?? null : null;
    const moreCount = moreText && /^\+(\d+)$/.test(moreText) ? Number(moreText.slice(1)) : 0;
    const smallBtns = btns.filter((b) => {
      const br = b.getBoundingClientRect();
      return br.width < 43.5 || br.height < 43.5;
    }).map((b) => ({
      label: b.getAttribute("aria-label") ?? b.textContent?.trim(),
      w: Math.round(b.getBoundingClientRect().width * 10) / 10,
      h: Math.round(b.getBoundingClientRect().height * 10) / 10,
    }));
    const tabbarDisplay = getComputedStyle(document.querySelector(".tabbar")).display;
    const topOrder = btns.slice(0, 5).map((b) => {
      if (b.classList.contains("ar-mark")) return "MARK";
      const aria = b.getAttribute("aria-label") ?? "";
      return aria.split(",")[0].trim();
    });
    const lastIsSettings = btns[btns.length - 1]?.classList.contains("ar-settings")
      && btns[btns.length - 1]?.getAttribute("aria-label") === "Settings";
    const forbidden = labels.filter((l) => /^(Inbox|Chat|Files)(\b|,)/i.test(l));
    const facesMatchOrder = faceIds.length > 0
      && faceIds.every((id, idx) => id === expectedIds[idx]);
    const hasVaultFace = !vaultBot || faceIds.includes(vaultBot.id);
    const nonArchivedTotal = (state.bots ?? []).filter((b) => !b.archived).length;
    const countMatchesTotal = faceIds.length + moreCount === nonArchivedTotal;
    const readBadge = (nav) => {
      const el = rail.querySelector(`[data-nav="${nav}"] .ar-count`);
      if (!el || el.classList.contains("hidden")) return 0;
      return Number(el.textContent?.trim() || "0");
    };
    const expectedHomeBadge = needsCount(today);
    const expectedTasksBadge = typeof tasks.total === "number" ? tasks.total : 0;
    const homeBadge = readBadge("home");
    const tasksBadge = readBadge("tasks");
    return {
      width: Math.round(r.width * 10) / 10,
      scrollH: rail.scrollHeight,
      clientH: rail.clientHeight,
      topOrder,
      lastIsSettings,
      forbidden,
      faceIds,
      expectedIds,
      vaultId: vaultBot?.id ?? null,
      hasVaultFace,
      facesMatchOrder,
      moreText,
      moreCount,
      nonArchivedTotal,
      countMatchesTotal,
      smallBtns,
      tabbarDisplay,
      expectedHomeBadge,
      homeBadge,
      expectedTasksBadge,
      tasksBadge,
    };
  });
  ok(
    Math.abs(res.width - expectedWidth) <= 1.5
    && res.scrollH <= res.clientH + 1
    && res.tabbarDisplay === "none"
    && JSON.stringify(res.topOrder) === JSON.stringify(["MARK", "Home", "Tasks", "Search", "Team"])
    && res.lastIsSettings
    && res.forbidden.length === 0
    && res.facesMatchOrder
    && res.hasVaultFace
    && res.countMatchesTotal
    && res.smallBtns.length === 0
    && res.homeBadge === res.expectedHomeBadge
    && res.tasksBadge === res.expectedTasksBadge,
    `${label} open rail invalid (expected width ${expectedWidth}): ${JSON.stringify(res)}`,
  );
  await assertSidebarContents(page, "narrow", label, ok);
  return res;
}

async function checkDuoPeek(page, label) {
  const mode = await page.getAttribute("#app", "data-duo-mode");
  const { before, after } = await sidebarBoxes(page, () => page.locator(".app-rail .ar-toggle").click());
  await page.waitForSelector("#app.panel-peek");
  await settled(page);
  await assertSidebarContents(page, "wide", label, ok);
  assertPeekBox(before, after, openDuoSidebars.find((c) => c.mode === mode), label, ok);
  assertSharedSidebarBoxes(before, after, label, ok);
}

async function checkTapFaceOpensPlaceAndChat(page, label) {
  const firstFace = page.locator("nav.app-rail .ar-face").first();
  const botId = await firstFace.getAttribute("data-bot");
  const botName = (await firstFace.getAttribute("aria-label"))?.split(",")[0]?.trim() ?? "";
  ok(await firstFace.getAttribute("aria-haspopup") === "dialog", `${label} first face opens the asking agent's card`);
  await firstFace.tap();
  const box = await assertRequestCardBox(page, label);
  const config = openDuoSidebars.find(({ mode }) => mode === label);
  ok(box.x >= 8 && box.y >= 8 && box.x + box.w <= (config.fold ?? config.width) - 8
    && box.y + box.h <= config.height - 8, `${label} request card stays clear of the fold and screen edges: ${JSON.stringify(box)}`);
  await page.locator(".request-card").getByRole("button", { name: `Go to ${botName}`, exact: true }).tap();
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("home"));
  await page.waitForSelector(".bot-pane .bot-head .name");
  await settled(page);
  const after = await page.evaluate((id) => {
    const app = document.querySelector("#app");
    const face = document.querySelector(`nav.app-rail .ar-face[data-bot="${CSS.escape(id)}"]`);
    const botPane = document.querySelector(".bot-pane").getBoundingClientRect();
    const botTitle = document.querySelector(".bot-pane .bot-head .name")?.textContent?.trim() ?? "";
    const pagePane = document.querySelector(".page-pane").getBoundingClientRect();
    return {
      home: app.classList.contains("home"),
      botCollapsed: app.classList.contains("bot-collapsed"),
      faceActive: Boolean(face?.classList.contains("active") || face?.getAttribute("aria-current") === "true"),
      botW: Math.round(botPane.width),
      botH: Math.round(botPane.height),
      pageW: Math.round(pagePane.width),
      pageH: Math.round(pagePane.height),
      botTitle,
    };
  }, botId);
  ok(
    !after.home
    && !after.botCollapsed
    && after.faceActive
    && after.botW >= 200
    && after.botH >= 200
    && after.pageW >= 200
    && after.pageH >= 200
    && (!botName || after.botTitle.includes(botName)),
    `${label} tap face (${botName}) failed to open place + chat: ${JSON.stringify(after)}`,
  );
}

async function assertNoFoldCrossing(page, axis, hingeStart, hingeEnd, label) {
  const offenders = await page.evaluate(({ axis: ax, start, end }) => {
    const skipTags = new Set(["HTML", "BODY", "HEAD", "SCRIPT", "STYLE", "LINK", "META", "TITLE"]);
    const clips = (val) => val === "hidden" || val === "clip" || val === "auto" || val === "scroll";
    const bad = [];
    for (const el of document.querySelectorAll("*")) {
      if (!(el instanceof HTMLElement)) continue;
      if (skipTags.has(el.tagName)) continue;
      if (el.id === "root" || el.id === "app" || el.classList.contains("duo-hinge") || el.classList.contains("banner")) continue;
      let hidden = false;
      const r0 = el.getBoundingClientRect();
      let left = r0.left;
      let right = r0.right;
      let top = r0.top;
      let bottom = r0.bottom;
      const elCs = getComputedStyle(el);
      if (elCs.display === "none" || elCs.visibility === "hidden" || parseFloat(elCs.opacity) === 0) continue;
      const isFixed = elCs.position === "fixed";
      for (let cur = el.parentElement; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) {
          hidden = true;
          break;
        }
        if (!isFixed) {
          const cr = cur.getBoundingClientRect();
          if (clips(cs.overflowX)) {
            left = Math.max(left, cr.left);
            right = Math.min(right, cr.right);
          }
          if (clips(cs.overflowY)) {
            top = Math.max(top, cr.top);
            bottom = Math.min(bottom, cr.bottom);
          }
        }
      }
      if (hidden) continue;
      if (right - left <= 0.5 || bottom - top <= 0.5) continue;
      if (right <= 0 || bottom <= 0 || left >= window.innerWidth || top >= window.innerHeight) continue;
      const crosses = ax === "vertical"
        ? (left < end - 0.5 && right > start + 0.5)
        : (top < end - 0.5 && bottom > start + 0.5);
      if (crosses) {
        bad.push({
          tag: el.tagName.toLowerCase(),
          cls: [...el.classList].slice(0, 3).join("."),
          left: Math.round(left * 10) / 10,
          right: Math.round(right * 10) / 10,
          top: Math.round(top * 10) / 10,
          bottom: Math.round(bottom * 10) / 10,
        });
        if (bad.length >= 6) break;
      }
    }
    return bad;
  }, { axis, start: hingeStart, end: hingeEnd });
  ok(offenders.length === 0, `${label} element(s) crossed ${axis} fold [${hingeStart}..${hingeEnd}]: ${JSON.stringify(offenders)}`);
}

async function assertHomeV2(page, label) {
  const res = await page.evaluate(() => {
    const root = document.querySelector(".today.home-v2");
    const forbiddenSels = [".stage", ".more-asks", ".working-now", ".your-spaces", ".capture", ".duo-book-tabs"];
    const foundForbidden = forbiddenSels.filter((sel) => document.querySelector(sel) !== null);
    const smallHomeBtns = [...document.querySelectorAll(".home-v2 button")].filter((b) => {
      const cs = getComputedStyle(b);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = b.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      // The request text button keeps the original text block's size and extends its hit area.
      // The painted-box minimum below still applies to the existing Home controls.
      if (b.matches("button.req-copy")) {
        const target = getComputedStyle(b, "::after");
        if (r.width < 44 || target.position !== "absolute" || target.pointerEvents === "none"
          || target.content === "none" || parseFloat(target.height) < 44) return true;
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const hit = (dx, dy) => b.contains(document.elementFromPoint(x + dx, y + dy));
        const scroller = b.closest(".home-book-right, .page-scroll")?.getBoundingClientRect();
        const inside = x >= 22 && x <= innerWidth - 22 && y >= 22 && y <= innerHeight - 22
          && (!scroller || (y - 22 >= scroller.top && y + 22 <= scroller.bottom));
        return inside && ![[-21, -21], [-21, 21], [21, -21], [21, 21], [0, 0]].every(([dx, dy]) => hit(dx, dy));
      }
      return r.width < 43.5 || r.height < 43.5;
    }).map((b) => {
      const r = b.getBoundingClientRect();
      return {
        cls: [...b.classList].join("."),
        text: (b.textContent ?? b.getAttribute("aria-label") ?? "").trim().slice(0, 32),
        w: Math.round(r.width * 10) / 10,
        h: Math.round(r.height * 10) / 10,
      };
    });
    return {
      hasRoot: Boolean(root),
      foundForbidden,
      smallHomeBtns,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  ok(
    res.hasRoot && res.foundForbidden.length === 0 && res.smallHomeBtns.length === 0 && !res.overflow,
    `${label} Home v2 check failed: ${JSON.stringify(res)}`,
  );
}

async function gridColCount(page) {
  return page.evaluate(() => {
    const g = document.querySelector(".today.home-v2 .home-grid");
    if (!g) return 0;
    return getComputedStyle(g).gridTemplateColumns.split(" ").filter(Boolean).length;
  });
}

async function assertCommandBarOpensInPlace(page, label) {
  const sample = await page.evaluate(async () => {
    const m = await import("/web/ui/palette.ts");
    m.closePalette({ restoreFocus: false });
    const frames = [];
    m.openPalette("");
    for (let i = 0; i < 18; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      const el = document.querySelector(".palette.command-bar");
      if (!el) continue;
      const r = el.getBoundingClientRect();
      frames.push({ left: r.left, top: r.top, width: r.width, height: r.height });
    }
    m.closePalette({ restoreFocus: false });
    if (frames.length < 2) return { count: frames.length, dx: 999, dy: 999, dw: 999, dh: 999 };
    const lefts = frames.map((f) => f.left);
    const tops = frames.map((f) => f.top);
    const widths = frames.map((f) => f.width);
    const heights = frames.map((f) => f.height);
    return {
      count: frames.length,
      x0: Math.round(frames[0].left * 10) / 10,
      xEnd: Math.round(frames[frames.length - 1].left * 10) / 10,
      dx: Math.round((Math.max(...lefts) - Math.min(...lefts)) * 10) / 10,
      y0: Math.round(frames[0].top * 10) / 10,
      yEnd: Math.round(frames[frames.length - 1].top * 10) / 10,
      dy: Math.round((Math.max(...tops) - Math.min(...tops)) * 10) / 10,
      w0: Math.round(frames[0].width * 10) / 10,
      wEnd: Math.round(frames[frames.length - 1].width * 10) / 10,
      dw: Math.round((Math.max(...widths) - Math.min(...widths)) * 10) / 10,
      h0: Math.round(frames[0].height * 10) / 10,
      hEnd: Math.round(frames[frames.length - 1].height * 10) / 10,
      dh: Math.round((Math.max(...heights) - Math.min(...heights)) * 10) / 10,
    };
  });
  ok(
    sample.count >= 2 && sample.dx <= 1 && sample.dy <= 1 && sample.dw <= 1 && sample.dh <= 1,
    `${label} command bar moved during opening: ${JSON.stringify(sample)}`,
  );
}

async function checkCommandBar(page, opts) {
  const {
    label,
    openViaSearch,
    openViaField,
    areaLeft,
    areaRight,
    areaTop = 0,
    areaBottom,
    expectFoot,
    foldAxis,
    foldStart,
    foldEnd,
    checkScrim,
    testKbOpen = false,
  } = opts;
  const areaWidth = areaRight - areaLeft;

  await openViaSearch();
  await page.waitForSelector(".palette.command-bar .cb-input");
  await settled(page);

  await page.fill(".palette.command-bar .cb-input", "la");
  await page.waitForSelector(".palette.command-bar .group >> text=In pages", { timeout: 10000 });
  await settled(page);

  if (foldAxis) {
    await assertNoFoldCrossing(page, foldAxis, foldStart, foldEnd, `${label} command bar open`);
  }

  const bar = await page.evaluate(({ aLeft, aRight, aTop, aBottom, aWidth }) => {
    const pal = document.querySelector(".palette.command-bar");
    const pr = pal.getBoundingClientRect();
    const scrim = document.querySelector(".scrim")?.getBoundingClientRect() ?? null;
    const chips = [...pal.querySelectorAll(".cb-modes .chip")];
    const chipTops = chips.map((c) => Math.round(c.getBoundingClientRect().top));
    const chipsSingleRow = chipTops.length === 0 || Math.max(...chipTops) - Math.min(...chipTops) <= 2;
    const hasFoot = Boolean(pal.querySelector(".cb-foot"));
    let inPagesExcerpt = "";
    let inPagesSection = false;
    for (const el of pal.querySelectorAll(".results > *")) {
      if (el.classList.contains("group")) {
        inPagesSection = el.textContent?.trim() === "In pages";
      } else if (inPagesSection && el.classList.contains("item")) {
        inPagesExcerpt = el.querySelector("span:not(.sub):not(.crew):not(.icon)")?.textContent?.trim() ?? "";
        if (inPagesExcerpt) break;
      }
    }
    const smallBtns = [...pal.querySelectorAll(".palette-head button, .cb-modes button")].filter((b) => {
      const cs = getComputedStyle(b);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (r.width < 43.5 || r.height < 43.5);
    }).map((b) => ({
      text: (b.textContent ?? b.getAttribute("aria-label") ?? "").trim(),
      w: Math.round(b.getBoundingClientRect().width * 10) / 10,
      h: Math.round(b.getBoundingClientRect().height * 10) / 10,
    }));
    return {
      left: Math.round(pr.left * 10) / 10,
      right: Math.round(pr.right * 10) / 10,
      top: Math.round(pr.top * 10) / 10,
      bottom: Math.round(pr.bottom * 10) / 10,
      width: Math.round(pr.width * 10) / 10,
      fitsArea: pr.left >= aLeft - 1 && pr.right <= aRight + 1 && pr.top >= aTop - 1 && pr.bottom <= aBottom + 1,
      widthOk: pr.width <= 640.5 && pr.width <= aWidth - 15.5,
      chipsCount: chips.length,
      chipsSingleRow,
      hasFoot,
      inPagesExcerpt,
      smallBtns,
      scrim: scrim ? {
        left: Math.round(scrim.left * 10) / 10,
        right: Math.round(scrim.right * 10) / 10,
        top: Math.round(scrim.top * 10) / 10,
        bottom: Math.round(scrim.bottom * 10) / 10,
      } : null,
    };
  }, { aLeft: areaLeft, aRight: areaRight, aTop: areaTop, aBottom: areaBottom, aWidth: areaWidth });

  ok(
    bar.fitsArea
    && bar.widthOk
    && bar.chipsCount === 3
    && bar.chipsSingleRow
    && bar.hasFoot === expectFoot
    && bar.inPagesExcerpt.length > 0
    && bar.smallBtns.length === 0
    && (!checkScrim || (bar.scrim && checkScrim(bar.scrim))),
    `${label} command bar invalid: ${JSON.stringify(bar)}`,
  );

  if (testKbOpen) {
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--duo-vvh", "320px");
      document.documentElement.style.setProperty("--duo-vvt", "0px");
      document.querySelector("#app").classList.add("kb-open");
    });
    await settled(page);
    const kbBar = await page.evaluate(() => {
      const field = document.querySelector(".palette.command-bar .cb-field")?.getBoundingClientRect();
      const firstItem = document.querySelector(".palette.command-bar .results .item")?.getBoundingClientRect();
      const pal = document.querySelector(".palette.command-bar")?.getBoundingClientRect();
      return {
        fieldBottom: field ? Math.round(field.bottom * 10) / 10 : 999,
        firstItemBottom: firstItem ? Math.round(firstItem.bottom * 10) / 10 : 999,
        palBottom: pal ? Math.round(pal.bottom * 10) / 10 : 999,
      };
    });
    ok(
      kbBar.fieldBottom <= 320 && kbBar.firstItemBottom <= 320 && kbBar.palBottom <= 321,
      `${label} command bar did not stay in view with .kb-open: ${JSON.stringify(kbBar)}`,
    );
    if (foldAxis) {
      await assertNoFoldCrossing(page, foldAxis, foldStart, foldEnd, `${label} command bar (.kb-open)`);
    }
    await page.evaluate(() => {
      document.querySelector("#app").classList.remove("kb-open");
      document.documentElement.style.removeProperty("--duo-vvh");
      document.documentElement.style.removeProperty("--duo-vvt");
    });
    await settled(page);
  }

  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".palette.command-bar"));

  if (openViaField) {
    await openViaField();
    await page.waitForSelector(".palette.command-bar .cb-input");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".palette.command-bar"));
  }
}

const [portMain, portStress] = await Promise.all([freePort(), freePort()]);
const mainSrv = startDemoServer({
  port: portMain,
  demoStates: "Projects/Website Relaunch=asks",
  extraAgents: false,
});
const stressSrv = startDemoServer({
  port: portStress,
  demoStates: "",
  extraAgents: true,
});

let browser;
try {
  await Promise.all([mainSrv.waitForServer(), stressSrv.waitForServer()]);
  browser = await pw.chromium.launch();
  await checkNeedsPositions({ root: ROOT, drivers: [["Chromium", browser]] });
  const baseUrl = mainSrv.baseUrl;

  // 1a. Closed · Vertical Standalone / Right Menu Bar (466x678)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 466, height: 678 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    const rail = await page.getAttribute("#app", "data-duo-rail");
    ok(mode === "closed-portrait" && rail === "right", `expected closed-portrait + right rail, got ${mode} / ${rail}`);
    await assertHomeV2(page, "466x678 cover upright");
    ok((await gridColCount(page)) === 1, "466x678 cover upright Home must be 1 column");

    const check = await page.evaluate(async () => {
      const { needsCount, railOrder } = await import("/web/lib/agents.ts");
      const [today, state] = await Promise.all([
        fetch("/api/today").then((r) => r.json()),
        fetch("/api/state").then((r) => r.json()),
      ]);
      const navBtns = [...document.querySelectorAll(".duo-rail-nav button")];
      const navLabels = navBtns.map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "");
      const actionBtns = [...document.querySelectorAll(".duo-rail-actions button")];
      const actionLabels = actionBtns.map((b) => b.getAttribute("aria-label") ?? "");
      const actionBoxes = actionBtns.map((b) => {
        const r = b.getBoundingClientRect();
        return { w: r.width, h: r.height, top: r.top };
      });
      const allRailBtns = [...document.querySelectorAll(".tabbar button")];
      const needsBtn = document.querySelector(".duo-rail-needs");
      const needsBadge = needsBtn?.querySelector(".duo-rail-badge")?.textContent?.trim() ?? null;
      const firstAsk = today.needs_you?.asks?.[0] ?? null;
      const leadRow = document.querySelector(".today.home-v2 .home-needs .req-row.lead");
      const ask = leadRow?.getBoundingClientRect();
      const below = document.querySelector(".home-team-strip, .home-changes, .next-actions")?.getBoundingClientRect();
      const homeSettings = document.querySelector(".duo-home-settings")?.getBoundingClientRect();
      const headline = document.querySelector(".today h1.home-title")?.textContent?.trim() ?? "";
      const hasCommandField = Boolean(document.querySelector(".today.home-v2 .command-field"));
      const strip = document.querySelector(".home-team-strip .team-strip");
      const stripIds = [...document.querySelectorAll(".team-strip .team-face")].map((b) => b.dataset.bot ?? "");
      const expectedStripIds = railOrder(state.bots ?? []).map((b) => b.id);
      const stripAriaOk = [...document.querySelectorAll(".team-strip .team-face")].every((b) => {
        const lbl = b.getAttribute("aria-label") ?? "";
        return lbl.includes(",");
      });
      const colChildren = [...document.querySelectorAll(".today.home-v2 .home-col > *")].map((el) =>
        el.classList.contains("home-needs") ? "needs"
          : el.classList.contains("home-team-strip") ? "team"
          : el.classList.contains("home-changes") ? "changes"
          : el.classList.contains("next-actions") ? "next"
          : "other",
      );
      return {
        navLabels,
        actionLabels,
        minActionTop: actionBoxes.length ? Math.min(...actionBoxes.map((b) => b.top)) : 999,
        maxNavBottom: navBtns.length ? Math.max(...navBtns.map((b) => b.getBoundingClientRect().bottom)) : 0,
        badCircles: actionBoxes.filter((b) =>
          Math.abs(b.w - 46) > 1.5 || Math.abs(b.h - 46) > 1.5 || Math.abs(b.w - b.h) > 1.5,
        ).length,
        smallBtns: allRailBtns.filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width < 43.5 || r.height < 43.5;
        }).length,
        hasColumnGear: Boolean(document.querySelector(".duo-rail-actions button[aria-label='Vault and settings']")),
        homeSettingsOk: Boolean(homeSettings && homeSettings.width >= 43.5 && homeSettings.height >= 43.5),
        hasCommandField,
        todayNeedsCount: needsCount(today),
        headline,
        needsBadge,
        needsAria: needsBtn?.getAttribute("aria-label") ?? null,
        needsBotId: needsBtn?.dataset.bot ?? null,
        expectedFirstBotId: firstAsk?.bot_id ?? null,
        expectedFirstBotName: firstAsk?.bot ?? null,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        exactDocWidth: document.documentElement.scrollWidth === window.innerWidth,
        hasAsk: Boolean(ask),
        heroAskFits: ask ? ask.bottom <= 678 : false,
        peekBelowFoldTop: below ? below.top : 0,
        stripScrolls: Boolean(strip && strip.scrollWidth > strip.clientWidth + 1),
        stripMatchesRail: JSON.stringify(stripIds) === JSON.stringify(expectedStripIds),
        stripAriaOk,
        stripSecond: colChildren[0] === "needs" && colChildren[1] === "team",
      };
    });
    const expectedNeedsAria = check.todayNeedsCount === 1
      ? `${check.expectedFirstBotName} needs you`
      : `${check.expectedFirstBotName} and ${check.todayNeedsCount - 1} more need you`;
    ok(
      JSON.stringify(check.navLabels) === JSON.stringify(["Home", "Team", "Files", "Search"])
      && check.actionLabels.length === 2
      && check.actionLabels[0] === "New"
      && check.minActionTop >= 186
      && check.maxNavBottom <= 638
      && check.badCircles === 0
      && check.smallBtns === 0
      && !check.hasColumnGear
      && check.homeSettingsOk
      && !check.hasCommandField
      && check.todayNeedsCount > 0
      && check.needsBadge === String(check.todayNeedsCount)
      && check.needsBotId === check.expectedFirstBotId
      && check.needsAria === expectedNeedsAria
      && !check.overflow
      && check.exactDocWidth
      && check.hasAsk
      && check.heroAskFits
      && check.peekBelowFoldTop < 678
      && check.stripScrolls
      && check.stripMatchesRail
      && check.stripAriaOk
      && check.stripSecond,
      `466x678 cover right-rail invalid: ${JSON.stringify(check)}`,
    );

    // Tapping a face in the team strip opens that agent's place
    await page.locator(".team-strip .team-face", { hasText: "Health" }).click();
    await page.waitForSelector(".bot-pane .bot-head .name");
    await settled(page);
    ok(
      (await page.locator(".bot-pane .bot-head .name").textContent())?.includes("Health"),
      "466x678 team strip tap did not open Health's place",
    );
    await page.locator(".duo-rail-nav button[aria-label='Home']").click();
    await page.waitForSelector(".today.home-v2 .home-team-strip");
    await settled(page);

    // Command bar via Search: lives inside [0..382], <= 366 wide, no key hints, chips single row, live "In pages", stays visible with .kb-open
    await checkCommandBar(page, {
      label: "466x678 cover upright",
      openViaSearch: () => page.locator(".duo-rail-nav button[aria-label='Search']").click(),
      areaLeft: 0,
      areaRight: 382,
      areaBottom: 678,
      expectFoot: false,
      checkScrim: (s) => s.right <= 384,
      testKbOpen: true,
    });

    // "New" in the cover column opens command bar in "Capture a note" mode, Enter sends, toast shows, route unchanged
    const routeBeforeCapture = await page.evaluate(() => location.hash);
    await page.locator(".duo-rail-actions button[aria-label='New']").click();
    await page.waitForSelector(".palette.command-bar .cb-modes button[data-mode='capture'][aria-pressed='true']");
    await page.fill(".palette.command-bar .cb-input", "Cover capture via command bar");
    await page.locator(".palette.command-bar .cb-input").press("Enter");
    await page.waitForSelector(".palette.command-bar", { state: "detached" });
    await page.waitForSelector(".toast:not(.out) >> text=Sent to Vault to file", { timeout: 8000 });
    ok((await page.evaluate(() => location.hash)) === routeBeforeCapture, "466x678 capture must not change route");

    // Capture failure recovery: error toast offers "Put it back" when bar is reopened, restoring text & mode
    const failure = await holdCaptureFailure(page, "Simulated send failure");
    try {
      await page.locator(".duo-rail-actions button[aria-label='New']").click();
      await page.waitForSelector(".palette.command-bar .cb-modes button[data-mode='capture'][aria-pressed='true']");
      await page.fill(".palette.command-bar .cb-input", "Retry this cover note");
      await page.locator(".palette.command-bar .cb-input").press("Enter");
      await page.waitForSelector(".palette.command-bar", { state: "detached" });
      await page.locator(".duo-rail-nav button[aria-label='Search']").click();
      await page.waitForSelector(".palette.command-bar .cb-input");
      failure.fail();
      await page.waitForSelector(".toast.error button >> text=Put it back", { timeout: 5000 });
      await page.locator(".toast.error button", { hasText: "Put it back" }).click();
      await page.waitForSelector(".palette.command-bar .cb-modes button[data-mode='capture'][aria-pressed='true']");
      ok(
        (await page.locator(".palette.command-bar .cb-input").inputValue()) === "Retry this cover note",
        "466x678 Put it back did not restore capture text",
      );
    } finally {
      await failure.dispose();
    }
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".palette.command-bar"));

    // Settings / Vault menu is in Home's head, opens left of rail
    await page.locator(".duo-home-settings").click();
    await page.waitForSelector(".menu[role='menu']");
    const vaultMenuCheck = await page.evaluate(() => {
      const menu = document.querySelector(".menu[role='menu']");
      const settingsBtn = [...menu.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Settings");
      return {
        right: menu.getBoundingClientRect().right,
        settingsHasGear: Boolean(settingsBtn?.querySelector("svg path[d^='M12 15a3 3']")),
      };
    });
    ok(
      vaultMenuCheck.right <= 384 && vaultMenuCheck.settingsHasGear,
      `466x678 cover Home vault menu check failed: ${JSON.stringify(vaultMenuCheck)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".menu[role='menu']"));

    // Files and Team tabs keep New + asking-agent face in the column (no gear)
    await page.locator(".duo-rail-nav button[aria-label='Files']").click();
    await settled(page);
    const filesRail = await page.evaluate(() => ({
      actions: [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? ""),
      hasNeeds: Boolean(document.querySelector(".duo-rail-needs")),
    }));
    ok(filesRail.actions[0] === "New" && filesRail.hasNeeds, `466x678 Files cover rail invalid: ${JSON.stringify(filesRail)}`);

    await page.locator(".duo-rail-nav button[aria-label='Team']").click();
    await settled(page);
    const agentsCheck = await page.evaluate(() => {
      const n = document.querySelector(".agent-row .n");
      return {
        firstAgent: n ? { text: n.textContent, scrollW: n.scrollWidth, clientW: n.clientWidth } : null,
        hasNew: Boolean(document.querySelector(".duo-rail-actions button[aria-label='New']")),
        hasNeeds: Boolean(document.querySelector(".duo-rail-needs")),
      };
    });
    ok(
      agentsCheck.firstAgent
      && agentsCheck.firstAgent.scrollW <= agentsCheck.firstAgent.clientW + 1
      && agentsCheck.hasNew
      && agentsCheck.hasNeeds,
      `466x678 Team cover rail invalid: ${JSON.stringify(agentsCheck)}`,
    );

    // Tap the asking-agent face from Team -> goes Home to top and puts focus on first request's first button
    await page.locator(".duo-rail-needs").click();
    await page.waitForSelector(".today.home-v2 .home-needs .req-row.lead");
    await settled(page);
    const focusedAsk = await page.evaluate(() => {
      const firstBtn = document.querySelector(".today.home-v2 .home-needs .req-row.lead .req-actions button");
      const sc = document.querySelector(".page-pane .page-scroll");
      return {
        tab: document.querySelector("#app").getAttribute("data-tab"),
        askName: document.querySelector(".today.home-v2 .home-needs .req-row.lead .req-who")?.textContent?.trim() ?? "",
        answerCount: document.querySelectorAll(".today.home-v2 .home-needs .req-row.lead .req-actions button").length,
        scrollTop: sc ? sc.scrollTop : -1,
        focusedFirstBtn: Boolean(firstBtn && document.activeElement === firstBtn),
      };
    });
    ok(
      focusedAsk.tab === "home"
      && focusedAsk.askName.includes(check.expectedFirstBotName)
      && focusedAsk.answerCount >= 1
      && focusedAsk.scrollTop === 0
      && focusedAsk.focusedFirstBtn,
      `466x678 tapping asking-agent face did not focus first request button at top of Home: ${JSON.stringify(focusedAsk)}`,
    );

    // Direct chat from Team keeps 4 capsule buttons (Home, Team, Files, Search)
    await page.locator(".duo-rail-nav button[aria-label='Team']").click();
    await settled(page);
    await page.locator(".agent-row", { hasText: "Health" }).locator(".agent-main").click();
    await page.waitForSelector(".bot-pane .composer textarea");
    await settled(page);
    const directChatNav = await page.evaluate(() => ({
      navLabels: [...document.querySelectorAll(".duo-rail-nav button")].map((b) => b.getAttribute("aria-label") ?? ""),
      actionLabels: [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? ""),
    }));
    ok(
      JSON.stringify(directChatNav.navLabels) === JSON.stringify(["Home", "Team", "Files", "Search"])
      && directChatNav.actionLabels.length === 2
      && directChatNav.actionLabels[1] === "New conversation",
      `466x678 Chat opened from Team invalid: ${JSON.stringify(directChatNav)}`,
    );
    await page.locator(".bot-head button[aria-label='More']").click();
    await page.waitForSelector(".menu[role='menu']");
    const healthMenuCheck = await page.evaluate(() => {
      const btns = [...document.querySelectorAll(".menu[role='menu'] button")];
      const labels = btns.map((b) => b.textContent?.trim() ?? "");
      const agentSettings = btns.find((b) => b.textContent?.trim() === "Agent settings");
      return {
        hasBrowse: labels.includes("Browse files"),
        hasAgentSettingsSliders: Boolean(agentSettings?.querySelector("svg path[d='M5 7h9']")),
      };
    });
    ok(
      healthMenuCheck.hasBrowse && healthMenuCheck.hasAgentSettingsSliders,
      `466x678 Health chat menu invalid: ${JSON.stringify(healthMenuCheck)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".menu[role='menu']"));

    // Cover on an agent's page: Back, agent's face, More (no edit button); More holds marking
    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".duo-rail-ask");
    const pageMetrics = await page.evaluate(() => {
      const dockDisplay = getComputedStyle(document.querySelector(".dock")).display;
      const actionBtns = [...document.querySelectorAll(".duo-rail-actions button")];
      const actionOrder = actionBtns.map((b) => {
        if (b.classList.contains("duo-rail-ask")) return "FACE";
        return b.getAttribute("aria-label") ?? "";
      });
      const actionBoxes = actionBtns.map((b) => {
        const r = b.getBoundingClientRect();
        return { w: r.width, h: r.height, top: r.top };
      });
      const navBtns = [...document.querySelectorAll(".duo-rail-nav button")];
      const navLabels = navBtns.map((b) => b.getAttribute("aria-label") ?? "");
      return {
        dockDisplay,
        actionOrder,
        minTop: Math.min(...actionBoxes.map((b) => b.top)),
        maxNavBottom: Math.max(...navBtns.map((b) => b.getBoundingClientRect().bottom)),
        badCircles: actionBoxes.filter((b) =>
          Math.abs(b.w - 46) > 1.5 || Math.abs(b.h - 46) > 1.5 || Math.abs(b.w - b.h) > 1.5,
        ).length,
        navLabels,
      };
    });
    ok(
      pageMetrics.dockDisplay === "none"
      && JSON.stringify(pageMetrics.actionOrder) === JSON.stringify(["Back", "FACE", "More"])
      && pageMetrics.minTop >= 186
      && pageMetrics.maxNavBottom <= 638
      && pageMetrics.badCircles === 0
      && JSON.stringify(pageMetrics.navLabels) === JSON.stringify(["Home", "Team", "Files", "Search"]),
      `466x678 cover page rail invalid: ${JSON.stringify(pageMetrics)}`,
    );

    // More menu holds marking, agent actions, Reveal in Files
    await page.locator(".duo-rail-actions button[aria-label='More']").click();
    await page.waitForSelector(".menu[role='menu']");
    const pageMenuCheck = await page.evaluate(() => {
      const btns = [...document.querySelectorAll(".menu[role='menu'] button")];
      const labels = btns.map((b) => b.textContent?.trim() ?? "");
      const agentSettings = btns.find((b) => b.textContent?.trim() === "Agent settings");
      return {
        hasMarkPage: labels.includes("Comment"),
        hasChatWith: labels.some((t) => t.startsWith("Chat with ")),
        hasAgentSettingsSliders: Boolean(agentSettings?.querySelector("svg path[d='M5 7h9']")),
        hasReveal: labels.includes("Reveal in Files"),
      };
    });
    ok(
      pageMenuCheck.hasMarkPage && pageMenuCheck.hasChatWith && pageMenuCheck.hasAgentSettingsSliders && pageMenuCheck.hasReveal,
      `466x678 page menu missing marking/agent/file actions: ${JSON.stringify(pageMenuCheck)}`,
    );
    await page.locator(".menu[role='menu'] .comment-btn").click();
    await page.waitForSelector(".duo-rail-actions button[aria-label='Stop commenting']");
    await page.locator(".duo-rail-actions button[aria-label='Stop commenting']").click();
    await page.waitForSelector(".duo-rail-ask");

    // Agent face opens chat; chat column has Back to the page + New conversation
    await page.locator(".duo-rail-ask").click();
    await page.waitForSelector(".bot-pane .composer textarea");
    await settled(page);
    const chatMetrics = await page.evaluate(() => {
      const box = document.querySelector(".composer-box").getBoundingClientRect();
      const mentionBtn = [...document.querySelectorAll(".composer-box button")].find((b) =>
        b.textContent?.includes("@") || (b.getAttribute("aria-label") || "").toLowerCase().includes("mention"),
      );
      const mentionRect = mentionBtn?.getBoundingClientRect();
      const convTitle = document.querySelector(".conv-current .conv-title");
      const convRect = convTitle?.getBoundingClientRect();
      const actionLabels = [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? "");
      const navLabels = [...document.querySelectorAll(".duo-rail-nav button")].map((b) => b.getAttribute("aria-label") ?? "");
      return {
        boxHeight: box.height,
        inert: document.querySelector(".tabbar").inert,
        actionLabels,
        navLabels,
        mentionVisible: Boolean(mentionRect && mentionRect.width >= 28 && mentionRect.height >= 28),
        convTitleVisible: Boolean(convTitle && (convTitle.textContent?.trim().length ?? 0) > 0 && convRect && convRect.width > 0 && convRect.height > 0),
      };
    });
    ok(
      chatMetrics.boxHeight <= 84
      && !chatMetrics.inert
      && JSON.stringify(chatMetrics.actionLabels) === JSON.stringify(["Back to the page", "New conversation"])
      && JSON.stringify(chatMetrics.navLabels) === JSON.stringify(["Home", "Team", "Files", "Search"])
      && chatMetrics.mentionVisible
      && chatMetrics.convTitleVisible,
      `466x678 cover chat invalid: ${JSON.stringify(chatMetrics)}`,
    );
    await page.locator(".bot-head button[aria-label='More']").click();
    await page.waitForSelector(".menu[role='menu']");
    const spaceChatMenuCheck = await page.evaluate(() => {
      const btns = [...document.querySelectorAll(".menu[role='menu'] button")];
      const labels = btns.map((b) => b.textContent?.trim() ?? "");
      const agentSettings = btns.find((b) => b.textContent?.trim() === "Agent settings");
      return {
        hasOpenSpace: labels.includes("Open space"),
        hasBrowse: labels.includes("Browse files"),
        hasAgentSettingsSliders: Boolean(agentSettings?.querySelector("svg path[d='M5 7h9']")),
      };
    });
    ok(
      spaceChatMenuCheck.hasOpenSpace && spaceChatMenuCheck.hasBrowse && spaceChatMenuCheck.hasAgentSettingsSliders,
      `466x678 Website Relaunch chat menu invalid: ${JSON.stringify(spaceChatMenuCheck)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".menu[role='menu']"));
    await page.locator(".duo-rail-actions button[aria-label='Back to the page']").click();
    await settled(page);
    ok((await page.getAttribute("#app", "data-screen")) === "page", "466x678 cover chat closes cleanly via right rail");
    await ctx.close();
    console.log("  ✔ closed-portrait right-rail (466x678)");
  }

  // 1a-limits. Cover column vertical limits without scrolling: Safari full-bleed on a page & installed marking with a draft note
  {
    const measureCoverColumn = (page) => page.evaluate(() => {
      const tabbar = document.querySelector(".tabbar");
      const actions = [...document.querySelectorAll(".duo-rail-actions button")].map((b) => {
        const r = b.getBoundingClientRect();
        return {
          label: b.getAttribute("aria-label") ?? "",
          top: Math.round(r.top * 10) / 10,
          bottom: Math.round(r.bottom * 10) / 10,
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
        };
      });
      const nav = document.querySelector(".duo-rail-nav");
      const navRect = nav ? nav.getBoundingClientRect() : null;
      const navBtns = [...document.querySelectorAll(".duo-rail-nav button")].map((b) => {
        const r = b.getBoundingClientRect();
        return {
          label: b.getAttribute("aria-label") ?? b.textContent?.trim() ?? "",
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
        };
      });
      const lastActionBottom = actions.length ? Math.max(...actions.map((a) => a.bottom)) : 0;
      const allBtns = [...tabbar.querySelectorAll("button")].filter((b) => getComputedStyle(b).display !== "none");
      return {
        scrollH: tabbar.scrollHeight,
        clientH: tabbar.clientHeight,
        scrolls: tabbar.scrollHeight > tabbar.clientHeight + 1,
        actions,
        minActionTop: actions.length ? Math.min(...actions.map((a) => a.top)) : 999,
        badCircles: actions.filter((a) =>
          Math.abs(a.w - 46) > 1.5 || Math.abs(a.h - 46) > 1.5 || Math.abs(a.w - a.h) > 1.5,
        ).length,
        navTop: navRect ? Math.round(navRect.top * 10) / 10 : 0,
        navBottom: navRect ? Math.round(navRect.bottom * 10) / 10 : 0,
        gap: navRect ? Math.round((navRect.top - lastActionBottom) * 10) / 10 : 0,
        navLabels: navBtns.map((b) => b.label),
        smallBtns: allBtns.filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width < 43.5 || r.height < 43.5;
        }).length,
      };
    });

    // State 1: Safari with side column (right 84, bottom 34, not installed), on a page -> limit 526
    const safariPage = await openPairedContext(
      browser,
      mainSrv,
      { viewport: { width: 466, height: 678 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
      { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: false },
    );
    await safariPage.page.goto(`${baseUrl}/${PAGE_HASH}`);
    await safariPage.page.waitForSelector(".duo-rail-ask");
    await settled(safariPage.page);
    const s1 = await measureCoverColumn(safariPage.page);
    ok(
      !s1.scrolls
      && s1.minActionTop >= 187.5
      && s1.navBottom <= 526.5
      && s1.gap >= 7.5
      && s1.badCircles === 0
      && s1.smallBtns === 0
      && JSON.stringify(s1.actions.map((a) => a.label)) === JSON.stringify(["Back", "Ask Website Relaunch", "More"])
      && JSON.stringify(s1.navLabels) === JSON.stringify(["Home", "Team", "Files"]),
      `Safari side-column page overflowed limits or kept wrong capsule items: ${JSON.stringify(s1)}`,
    );
    // Also verify marking without drafts in Safari drops to 2 capsule places (Home, Team) and never scrolls
    await safariPage.page.locator(".duo-rail-actions button[aria-label='More']").click();
    await safariPage.page.waitForSelector(".menu[role='menu']");
    await safariPage.page.locator(".menu[role='menu'] .comment-btn").click();
    await safariPage.page.waitForSelector(".duo-rail-actions button[aria-label='Stop commenting']");
    await settled(safariPage.page);
    const s1Mark = await measureCoverColumn(safariPage.page);
    ok(
      !s1Mark.scrolls
      && s1Mark.minActionTop >= 187.5
      && s1Mark.navBottom <= 526.5
      && s1Mark.gap >= 7.5
      && s1Mark.badCircles === 0
      && s1Mark.smallBtns === 0
      && JSON.stringify(s1Mark.navLabels) === JSON.stringify(["Home", "Team"]),
      `Safari side-column marking overflowed limits or dropped below 2 capsule places: ${JSON.stringify(s1Mark)}`,
    );
    await safariPage.ctx.close();

    // State 2: Installed cover upright (right 84, bottom 34, standalone), marking a page with one note drafted -> limit 634
    const instMark = await openPairedContext(
      browser,
      mainSrv,
      { viewport: { width: 466, height: 678 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
      { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true },
    );
    await instMark.page.goto(`${baseUrl}/${PAGE_HASH}`);
    await instMark.page.waitForSelector(".duo-rail-ask");
    await settled(instMark.page);
    await instMark.page.locator(".duo-rail-actions button[aria-label='More']").click();
    await instMark.page.waitForSelector(".menu[role='menu']");
    await instMark.page.locator(".menu[role='menu'] .comment-btn").click();
    await instMark.page.waitForSelector(".duo-rail-actions button[aria-label='Stop commenting']");
    // One waiting comment shows Send and Discard alongside Stop and the three drawing tools.
    await instMark.page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const s = store.get();
      store.set({
        notes: [
          ...s.notes,
          { id: "duo-check-draft", path: s.page.path, status: "draft", body: "Check launch dates", anchor: {} },
        ],
      });
    });
    const coverSend = instMark.page.getByRole("button", { name: "Send 1 comment to Website Relaunch", exact: true });
    await coverSend.waitFor();
    ok((await coverSend.textContent()) === "Send 1", "cover Send button shows its count");
    await settled(instMark.page);
    const s2 = await measureCoverColumn(instMark.page);
    ok(
      !s2.scrolls
      && s2.minActionTop >= 187.5
      && s2.navBottom <= 634.5
      && s2.gap >= 7.5
      && s2.badCircles === 0
      && s2.smallBtns === 0
      && JSON.stringify(s2.actions.map((a) => a.label)) === JSON.stringify(["Stop commenting", "Point", "Pen", "Arrow", "Erase", "Send 1 comment to Website Relaunch", "Discard 1 comment"])
      && JSON.stringify(s2.navLabels) === JSON.stringify(["Home", "Team"]),
      `Installed cover marking+draft overflowed limits or kept wrong capsule items: ${JSON.stringify(s2)}`,
    );
    await instMark.ctx.close();
    console.log("  ✔ closed-portrait cover column stays within clearances without scrolling");
  }

  // 1a-real-cover. Installed cover with real safe areas across upright (0deg), 180deg, sideways (90deg), 270deg, and keyboard open (.kb-open)
  {
    const installedCoverViews = [
      {
        name: "installed upright (0deg, right 84, bottom 34)",
        viewport: { width: 466, height: 678 },
        env: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 },
      },
      {
        name: "installed upright turned 180deg (left 84, bottom 34)",
        viewport: { width: 466, height: 678 },
        env: { safe: { top: 0, right: 0, bottom: 34, left: 84 }, standalone: true, angle: 180 },
      },
      {
        name: "installed sideways (90deg, right 84, bottom 21)",
        viewport: { width: 678, height: 466 },
        env: { safe: { top: 0, right: 84, bottom: 21, left: 0 }, standalone: true, angle: 90 },
      },
      {
        name: "installed sideways turned 270deg (right 84, bottom 21)",
        viewport: { width: 678, height: 466 },
        env: { safe: { top: 0, right: 84, bottom: 21, left: 0 }, standalone: true, angle: 270 },
      },
    ];

    for (const view of installedCoverViews) {
      const { ctx, page } = await openPairedContext(
        browser,
        mainSrv,
        { viewport: view.viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        view.env,
      );
      await settled(page);
      await assertCommandBarOpensInPlace(page, view.name);
      const res = await page.evaluate(async ({ vp, env }) => {
        const { detectDuoGeometry } = await import("/web/lib/duo.ts");
        const expected = detectDuoGeometry({
          width: vp.width,
          height: vp.height,
          coarsePointer: true,
          posture: "continuous",
          horizontalSegments: 1,
          verticalSegments: 1,
          segments: null,
          preference: "auto",
          safeArea: env.safe,
          standalone: env.standalone,
          orientationAngle: env.angle,
        });
        const app = document.querySelector("#app");
        const tabbar = document.querySelector(".tabbar");
        const tabRect = tabbar.getBoundingClientRect();
        const pageRect = document.querySelector(".page-pane").getBoundingClientRect();
        const actions = [...document.querySelectorAll(".duo-rail-actions button")].map((b) => {
          const r = b.getBoundingClientRect();
          return {
            label: b.getAttribute("aria-label") ?? "",
            top: Math.round(r.top * 10) / 10,
            bottom: Math.round(r.bottom * 10) / 10,
            w: Math.round(r.width * 10) / 10,
            h: Math.round(r.height * 10) / 10,
          };
        });
        const navRect = document.querySelector(".duo-rail-nav")?.getBoundingClientRect() ?? null;
        const allBtns = [...tabbar.querySelectorAll("button")].filter((b) => getComputedStyle(b).display !== "none");
        const lastActionBottom = actions.length ? Math.max(...actions.map((a) => a.bottom)) : 0;
        const cs = getComputedStyle(document.documentElement);
        return {
          expected: {
            mode: expected.mode,
            rail: expected.coverRail,
            topClear: expected.coverRailTopClear,
            bottomClear: expected.coverRailBottomClear,
            maxCapsuleBottom: vp.height - expected.coverRailBottomClear,
          },
          actual: {
            mode: app.dataset.duoMode,
            rail: app.dataset.duoRail,
            standalone: app.dataset.duoStandalone,
            cssTopClear: cs.getPropertyValue("--duo-rail-top-clear").trim(),
            cssBottomClear: cs.getPropertyValue("--duo-rail-bottom-clear").trim(),
            tabLeft: Math.round(tabRect.left * 10) / 10,
            tabRight: Math.round(tabRect.right * 10) / 10,
            pageLeft: Math.round(pageRect.left * 10) / 10,
            pageRight: Math.round(pageRect.right * 10) / 10,
            firstActionTop: actions.length ? Math.min(...actions.map((a) => a.top)) : -1,
            capsuleBottom: navRect ? Math.round(navRect.bottom * 10) / 10 : 9999,
            gap: navRect ? Math.round((navRect.top - lastActionBottom) * 10) / 10 : -1,
            scrolls: tabbar.scrollHeight > tabbar.clientHeight + 1,
            badCircles: actions.filter((a) =>
              Math.abs(a.w - 46) > 1.5 || Math.abs(a.h - 46) > 1.5 || Math.abs(a.w - a.h) > 1.5,
            ).length,
            smallBtns: allBtns.filter((b) => {
              const r = b.getBoundingClientRect();
              return r.width < 43.5 || r.height < 43.5;
            }).length,
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          },
        };
      }, { vp: view.viewport, env: view.env });

      const sideOk = res.expected.rail === "left"
        ? (res.actual.tabLeft <= 1 && res.actual.tabRight <= 85 && res.actual.pageLeft >= res.actual.tabRight - 0.5)
        : (res.actual.tabRight >= view.viewport.width - 1 && res.actual.pageRight <= res.actual.tabLeft + 0.5);
      ok(
        res.actual.mode === res.expected.mode
        && res.actual.rail === res.expected.rail
        && res.actual.standalone === "1"
        && res.actual.cssTopClear === `${res.expected.topClear}px`
        && res.actual.cssBottomClear === `${res.expected.bottomClear}px`
        && sideOk
        && res.actual.firstActionTop >= res.expected.topClear - 0.5
        && res.actual.firstActionTop <= res.expected.topClear + 1
        && res.actual.capsuleBottom <= res.expected.maxCapsuleBottom + 0.5
        && res.actual.capsuleBottom >= res.expected.maxCapsuleBottom - 1
        && res.actual.gap >= 7.5
        && !res.actual.scrolls
        && res.actual.badCircles === 0
        && res.actual.smallBtns === 0
        && !res.actual.overflow,
        `installed cover ${view.name} clearance check failed: ${JSON.stringify(res)}`,
      );

      // On the upright installed view, also verify .kb-open hides the lower column without overlaps
      if (view.env.angle === 0) {
        await page.goto(`${baseUrl}/${PAGE_HASH}`);
        await page.waitForSelector(".duo-rail-ask");
        await page.locator(".duo-rail-ask").click();
        await page.waitForSelector(".bot-pane .composer textarea");
        await settled(page);
        await page.locator(".bot-pane .composer textarea").focus();
        await page.evaluate(() => document.querySelector("#app").classList.add("kb-open"));
        await settled(page);
        const kb = await page.evaluate(() => {
          const tabbar = document.querySelector(".tabbar");
          const tabRect = tabbar.getBoundingClientRect();
          const bottomEl = document.querySelector(".duo-rail-bottom");
          const bottomDisplay = bottomEl ? getComputedStyle(bottomEl).display : "missing";
          const visibleNavBtns = [...document.querySelectorAll(".duo-rail-nav button")].filter((b) => b.offsetParent !== null);
          const actions = [...document.querySelectorAll(".duo-rail-actions button")].map((b) => {
            const r = b.getBoundingClientRect();
            return {
              label: b.getAttribute("aria-label") ?? "",
              top: Math.round(r.top * 10) / 10,
              bottom: Math.round(r.bottom * 10) / 10,
              left: Math.round(r.left * 10) / 10,
              right: Math.round(r.right * 10) / 10,
              w: Math.round(r.width * 10) / 10,
              h: Math.round(r.height * 10) / 10,
            };
          });
          let overlap = false;
          for (let i = 1; i < actions.length; i++) {
            if (actions[i].top < actions[i - 1].bottom - 0.5) overlap = true;
          }
          const composer = document.querySelector(".composer-box").getBoundingClientRect();
          return {
            bottomDisplay,
            visibleNavCount: visibleNavBtns.length,
            actions,
            overlap,
            composerRight: Math.round(composer.right * 10) / 10,
            tabLeft: Math.round(tabRect.left * 10) / 10,
            scrolls: tabbar.scrollHeight > tabbar.clientHeight + 1,
            badCircles: actions.filter((a) =>
              Math.abs(a.w - 46) > 1.5 || Math.abs(a.h - 46) > 1.5 || Math.abs(a.w - a.h) > 1.5,
            ).length,
          };
        });
        ok(
          kb.bottomDisplay === "none"
          && kb.visibleNavCount === 0
          && kb.actions.length === 2
          && kb.actions[0].top >= 187.5
          && !kb.overlap
          && kb.composerRight <= kb.tabLeft + 0.5
          && !kb.scrolls
          && kb.badCircles === 0,
          `installed cover .kb-open check failed: ${JSON.stringify(kb)}`,
        );
        await page.evaluate(() => document.querySelector("#app").classList.remove("kb-open"));
      }
      await ctx.close();
    }
    console.log("  ✔ installed cover with real safe areas (0deg, 180deg, 90deg, 270deg) + .kb-open");
  }

  // 1b. Closed · Vertical Safari Constrained (382x618) — L5a C14
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 382, height: 618 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    const rail = await page.getAttribute("#app", "data-duo-rail");
    ok(mode === "closed-portrait" && rail === "none", `expected closed-portrait + rail=none, got ${mode} / ${rail}`);
    await assertHomeV2(page, "382x618 cover portrait Safari");
    await assertCommandBarOpensInPlace(page, "382x618 cover portrait Safari");
    await page.locator(".tabbar button", { hasText: "Search" }).click();
    await page.waitForSelector(".palette.command-bar.is-phone-search .cb-input");
    const phoneSearchState = await page.evaluate(() => {
      const box = document.querySelector(".palette.command-bar.is-phone-search");
      const r = box?.getBoundingClientRect();
      return {
        exists: Boolean(box),
        fullW: r ? Math.abs(r.width - window.innerWidth) <= 1 : false,
        fullH: r ? Math.abs(r.height - window.innerHeight) <= 1 : false,
        modes: document.querySelectorAll(".palette .cb-modes").length,
        foot: document.querySelectorAll(".palette .cb-foot").length,
      };
    });
    ok(
      phoneSearchState.exists && phoneSearchState.fullW && phoneSearchState.fullH && phoneSearchState.modes === 0 && phoneSearchState.foot === 0,
      `382x618 phone command-bar Search invalid: ${JSON.stringify(phoneSearchState)}`,
    );
    await page.locator(".palette .palette-cancel").click();
    await page.waitForFunction(() => !document.querySelector(".palette"));
    const check = await page.evaluate(() => {
      const buttons = [...document.querySelectorAll(".tabbar button")];
      const names = buttons.map((b) => b.getAttribute("aria-label") || b.textContent?.trim() || "");
      const tabRect = document.querySelector(".tabbar")?.getBoundingClientRect();
      const newBtn = document.querySelector(".tabbar button.tab-new")?.getBoundingClientRect();
      const homeSettings = document.querySelector(".duo-home-settings")?.getBoundingClientRect();
      const treeDisplay = getComputedStyle(document.querySelector(".tree-pane")).display;
      const homeTop = document.querySelector("h1.home-title")?.getBoundingClientRect().top ?? 999;
      return {
        count: buttons.length,
        names: names.join(","),
        atBottom: tabRect ? tabRect.bottom >= window.innerHeight - 2 : false,
        newBtnOk: newBtn ? (Math.round(newBtn.width) === 44 && Math.round(newBtn.height) === 44) : false,
        settingsOk: homeSettings ? (homeSettings.width >= 44 && homeSettings.height >= 44) : false,
        treeDisplay,
        homeTop,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    ok(
      check.count === 5
      && check.names === "Home,Team,New,Files,Search"
      && check.atBottom
      && check.newBtnOk
      && check.settingsOk
      && check.treeDisplay === "none"
      && check.homeTop <= 80
      && !check.overflow,
      `closed-portrait layout invalid: ${JSON.stringify(check)}`,
    );
    await page.locator(".tabbar button.tab-new").click();
    await page.waitForSelector(".new-sheet .new-actions .btn");
    await settled(page);
    const sheet382 = await page.evaluate(() => {
      const s = document.querySelector(".new-sheet")?.getBoundingClientRect();
      const btns = [...document.querySelectorAll(".new-sheet .new-actions .btn")].map((b) => b.getBoundingClientRect());
      return {
        inside: Boolean(s && s.left >= -1 && s.right <= window.innerWidth + 1 && s.top >= 0 && s.bottom <= window.innerHeight + 1),
        btnsInView: btns.length === 2 && btns.every((b) => b.top >= 0 && b.bottom <= window.innerHeight + 1 && b.height >= 47.5),
      };
    });
    ok(sheet382.inside && sheet382.btnsInView, `382x618 new sheet must stay inside screen with buttons in view: ${JSON.stringify(sheet382)}`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".new-sheet", { state: "detached" });
    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".dock .field");
    await page.locator(".dock .field").click();
    await page.waitForSelector(".bot-pane .composer textarea");
    await settled(page);
    const boxH = await page.evaluate(() => document.querySelector(".composer-box").getBoundingClientRect().height);
    ok(boxH <= 84, `382x618 1-row composer too tall: ${boxH}`);
    await page.locator(".bot-head button[aria-label='Close chat']").click();
    await settled(page);
    ok((await page.getAttribute("#app", "data-screen")) === "page", "closed-portrait chat closes cleanly");
    await ctx.close();
    console.log("  ✔ closed-portrait Safari constrained (382x618)");
  }

  // 1c. Inner Split View (464x620 inside 951x620 inner screen must NOT trigger cover rail)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 464, height: 620 },
      screen: { width: 951, height: 620 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    const rail = await page.getAttribute("#app", "data-duo-rail");
    ok(mode === "closed-portrait" && rail === "none", `Split View 464x620 triggered false cover rail: ${mode} / ${rail}`);
    await ctx.close();
    console.log("  ✔ inner Split View no false cover rail (464x620)");
  }

  // 2a. Closed · Horizontal Safari Constrained (594x406)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 594, height: 406 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    const railSide = await page.getAttribute("#app", "data-duo-rail");
    ok(mode === "closed-landscape" && railSide === "none", `expected closed-landscape + rail=none, got ${mode} / ${railSide}`);
    await assertHomeV2(page, "594x406 cover landscape Safari");
    ok((await gridColCount(page)) === 2, "594x406 cover landscape Safari Home must be 2 columns");
    const rail = await page.evaluate(() => {
      const r = document.querySelector(".tabbar").getBoundingClientRect();
      const leadBtns = [...document.querySelectorAll(".home-needs .req-row.lead .req-actions button")].map((b) => Math.round(b.getBoundingClientRect().bottom * 10) / 10);
      const teamRows = [...document.querySelectorAll(".home-team .team-row")];
      const thirdRowBottom = teamRows[2] ? Math.round(teamRows[2].getBoundingClientRect().bottom * 10) / 10 : 999;
      const hasGreyLine = Boolean(document.querySelector(".home-team .team-sub"));
      const nextCard = document.querySelector(".home-v2 .next-actions");
      const nextH2 = nextCard?.querySelector("h2.sec");
      const nextBtn = nextCard?.querySelector(".card-head > .btn");
      let nextLines = 0;
      if (nextH2?.firstChild?.nodeType === Node.TEXT_NODE) {
        const range = document.createRange();
        range.selectNodeContents(nextH2.firstChild);
        nextLines = range.getClientRects().length;
      }
      const nextFits = Boolean(
        nextCard && nextH2 && nextBtn
        && nextLines === 1
        && nextBtn.getBoundingClientRect().right <= nextCard.getBoundingClientRect().right + 0.5
        && nextBtn.getBoundingClientRect().height >= 43.5,
      );
      const tabButtons = [...document.querySelectorAll(".tabbar button")];
      const tabNames = tabButtons.map((b) => b.getAttribute("aria-label") || b.textContent?.trim() || "");
      const newBtnRect = document.querySelector(".tabbar button.tab-new")?.getBoundingClientRect();
      return {
        width: r.width,
        height: r.height,
        left: r.left,
        tabCount: tabButtons.length,
        tabNames: tabNames.join(","),
        newBtnOk: Boolean(newBtnRect && Math.round(newBtnRect.width) === 44 && Math.round(newBtnRect.height) === 44),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        leadBtnCount: leadBtns.length,
        leadButtonsFit: leadBtns.length >= 2 && Math.max(...leadBtns) <= window.innerHeight + 0.5,
        teamRowCount: teamRows.length,
        thirdRowBottom,
        thirdRowFits: thirdRowBottom <= window.innerHeight + 0.5,
        hasGreyLine,
        nextLines,
        nextFits,
      };
    });
    ok(
      rail.width <= 72 && rail.height >= 360 && rail.left <= 2 && !rail.overflow
      && rail.tabCount === 5 && rail.tabNames === "Home,Team,New,Files,Search" && rail.newBtnOk
      && rail.leadButtonsFit && rail.teamRowCount >= 3 && rail.teamRowCount <= 4
      && rail.thirdRowFits && !rail.hasGreyLine && rail.nextFits,
      `closed-landscape Safari Home/rail invalid: ${JSON.stringify(rail)}`,
    );
    await page.locator(".tabbar button.tab-new").click();
    await page.waitForSelector(".new-sheet .new-actions .btn");
    await settled(page);
    const sheet594 = await page.evaluate(() => {
      const s = document.querySelector(".new-sheet")?.getBoundingClientRect();
      const btns = [...document.querySelectorAll(".new-sheet .new-actions .btn")].map((b) => b.getBoundingClientRect());
      return {
        inside: Boolean(s && s.left >= -1 && s.right <= window.innerWidth + 1 && s.top >= 0 && s.bottom <= window.innerHeight + 1),
        btnsInView: btns.length === 2 && btns.every((b) => b.top >= 0 && b.bottom <= window.innerHeight + 1 && b.height >= 47.5),
      };
    });
    ok(sheet594.inside && sheet594.btnsInView, `594x406 new sheet must stay inside screen with buttons in view: ${JSON.stringify(sheet594)}`);
    const sheet594Kb = await page.evaluate(async () => {
      const vv = window.visualViewport;
      Object.defineProperty(vv, "height", { configurable: true, get: () => 200 });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
      vv.dispatchEvent(new Event("resize"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const s = document.querySelector(".new-sheet")?.getBoundingClientRect();
      const btns = [...document.querySelectorAll(".new-sheet .new-actions .btn")].map((b) => b.getBoundingClientRect());
      const compact = document.querySelector(".new-sheet")?.classList.contains("is-compact");
      const stacked = document.querySelector(".new-actions")?.classList.contains("is-stacked");
      delete vv.height;
      delete vv.offsetTop;
      vv.dispatchEvent(new Event("resize"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        compact,
        stacked,
        topOk: Boolean(s && s.top >= 23.5),
        bottomOk: Boolean(s && s.bottom <= 200.5),
        btnsInView: btns.length === 2 && btns.every((b) => b.top >= (s?.top ?? 0) - 0.5 && b.bottom <= 200.5 && b.height >= 43.95),
      };
    });
    ok(
      sheet594Kb.compact && !sheet594Kb.stacked && sheet594Kb.topOk && sheet594Kb.bottomOk && sheet594Kb.btnsInView,
      `594x406 new sheet with 200 px keyboard room invalid: ${JSON.stringify(sheet594Kb)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".new-sheet", { state: "detached" });

    // L5a-fix-2 point 1: Duo sideways cover in Safari shows dot + reader label on button.tab-new while unsent waits,
    // shows div.new-unsent inside the compact 200 px keyboard sheet, and clears dot after Put it back.
    {
      const failure = await holdCaptureFailure(page, "Simulated sideways fail");
      try {
        await page.locator(".tabbar button.tab-new").click();
        await page.waitForSelector(".new-sheet .new-sheet-input");
        await page.fill(".new-sheet-input", "  Sideways unsent A  ");
        await page.locator(".new-save-btn").click();
        await page.waitForSelector(".new-sheet", { state: "detached" });

        await page.locator(".tabbar button.tab-new").click();
        await page.waitForSelector(".new-sheet .new-sheet-input");
        await page.fill(".new-sheet-input", "Sideways draft B");
        failure.fail();
        await page.waitForSelector(".new-sheet .new-unsent .new-unsent-btn", { timeout: 5000 });
        await settled(page);

        const sideUnsentKb = await page.evaluate(async () => {
          const vv = window.visualViewport;
          Object.defineProperty(vv, "height", { configurable: true, get: () => 200 });
          Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
          vv.dispatchEvent(new Event("resize"));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const s = document.querySelector(".new-sheet")?.getBoundingClientRect();
          const row = document.querySelector(".new-unsent");
          const rowBtn = row?.querySelector("button")?.getBoundingClientRect();
          const btns = [...document.querySelectorAll(".new-sheet .new-actions .btn")].map((b) => b.getBoundingClientRect());
          const out = {
            role: row?.getAttribute("role"),
            text: row?.querySelector(".new-unsent-text")?.textContent?.trim() ?? "",
            btnOk: Boolean(rowBtn && rowBtn.width >= 43.95 && rowBtn.height >= 43.95),
            topOk: Boolean(s && s.top >= 23.5),
            bottomOk: Boolean(s && s.bottom <= 200.5),
            btnsInView: btns.length === 2 && btns.every((b) => b.top >= (s?.top ?? 0) - 0.5 && b.bottom <= 200.5 && b.height >= 43.95),
          };
          delete vv.height;
          delete vv.offsetTop;
          vv.dispatchEvent(new Event("resize"));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return out;
        });
        ok(
          sideUnsentKb.role === "status"
          && sideUnsentKb.text === "1 message was not sent"
          && sideUnsentKb.btnOk && sideUnsentKb.topOk && sideUnsentKb.bottomOk && sideUnsentKb.btnsInView,
          `594x406 new sheet with unsent row invalid: ${JSON.stringify(sideUnsentKb)}`,
        );

        await page.keyboard.press("Escape");
        await page.waitForSelector(".new-sheet", { state: "detached" });
        await settled(page);

        const dotOn = await page.evaluate(() => {
          const btn = document.querySelector(".tabbar button.tab-new");
          const dot = btn?.querySelector(".tab-dot");
          const br = btn?.getBoundingClientRect();
          const dr = dot?.getBoundingClientRect();
          return {
            label: btn?.getAttribute("aria-label") ?? "",
            hasDot: Boolean(dot && dr && dr.width >= 8 && dr.height >= 8),
            insideBtn: Boolean(br && dr && dr.left >= br.left - 1 && dr.right <= br.right + 1 && dr.top >= br.top - 1 && dr.bottom <= br.bottom + 1),
          };
        });
        ok(
          dotOn.label === "New, 1 not sent" && dotOn.hasDot && dotOn.insideBtn,
          `594x406 tab-new dot/label invalid while unsent waits: ${JSON.stringify(dotOn)}`,
        );

        await page.locator(".tabbar button.tab-new").click();
        await page.waitForSelector(".new-sheet .new-unsent .new-unsent-btn");
        await page.locator(".new-sheet .new-unsent .new-unsent-btn").click();
        await page.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
        const restored = await page.evaluate(() => document.querySelector(".new-sheet-input")?.value ?? "");
        ok(
          restored === "Sideways draft B\n\n  Sideways unsent A  ",
          `594x406 Put it back mismatch: ${JSON.stringify(restored)}`,
        );
        await page.fill(".new-sheet-input", "");
        await page.keyboard.press("Escape");
        await page.waitForSelector(".new-sheet", { state: "detached" });
        const dotOff = await page.evaluate(() => ({
          label: document.querySelector(".tabbar button.tab-new")?.getAttribute("aria-label") ?? "",
          hasDot: Boolean(document.querySelector(".tabbar button.tab-new .tab-dot")),
        }));
        ok(
          dotOff.label === "New" && !dotOff.hasDot,
          `594x406 tab-new dot/label did not clear when list emptied: ${JSON.stringify(dotOff)}`,
        );
      } finally {
        await failure.dispose();
      }
    }
    await assertCommandBarOpensInPlace(page, "594x406 cover landscape Safari");
    await checkCommandBar(page, {
      label: "594x406 cover landscape Safari",
      openViaSearch: () => page.locator(".tabbar button", { hasText: "Search" }).click(),
      openViaField: () => page.locator(".today.home-v2 .command-field").click(),
      areaLeft: 0,
      areaRight: 594,
      areaBottom: 406,
      expectFoot: false,
    });
    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".dock .field");
    await page.locator(".dock .field").click();
    await page.waitForSelector(".bot-pane .composer textarea");
    await settled(page);
    const side = await page.evaluate(() => {
      const r = document.querySelector(".bot-pane").getBoundingClientRect();
      const box = document.querySelector(".composer-box").getBoundingClientRect();
      return { left: r.left, right: r.right, height: r.height, boxHeight: box.height, handleDisplay: getComputedStyle(document.querySelector(".sheet-handle")).display };
    });
    ok(side.right >= 590 && side.left >= 200 && side.height >= 390 && side.boxHeight <= 84 && side.handleDisplay === "none", `closed-landscape side drawer invalid: ${JSON.stringify(side)}`);
    await page.locator(".bot-head button[aria-label='Close chat']").click();
    await settled(page);
    ok((await page.getAttribute("#app", "data-screen")) === "page", "closed-landscape side drawer closes via X button");
    await ctx.close();
    console.log("  ✔ closed-landscape Safari constrained (594x406)");
  }

  // 2b. Closed · Horizontal Standalone / Right Rail (678x466)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 678, height: 466 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    const railSide = await page.getAttribute("#app", "data-duo-rail");
    ok(mode === "closed-landscape" && railSide === "right", `expected closed-landscape + rail=right, got ${mode} / ${railSide}`);
    await assertHomeV2(page, "678x466 cover landscape right-rail");
    const check = await page.evaluate(() => {
      const actionBtns = [...document.querySelectorAll(".duo-rail-actions button")];
      const actionLabels = actionBtns.map((b) => b.getAttribute("aria-label") ?? "");
      const actionBoxes = actionBtns.map((b) => {
        const r = b.getBoundingClientRect();
        return { w: r.width, h: r.height, top: r.top };
      });
      const navBtns = [...document.querySelectorAll(".duo-rail-nav button")];
      const navLabels = navBtns.map((b) => b.getAttribute("aria-label") ?? "");
      const navBottoms = navBtns.map((b) => b.getBoundingClientRect().bottom);
      const tabbar = document.querySelector(".tabbar");
      const tabbarOverflowY = tabbar ? tabbar.scrollHeight > tabbar.clientHeight + 1 : false;
      const homeSettings = document.querySelector(".duo-home-settings")?.getBoundingClientRect();
      const leadBtns = [...document.querySelectorAll(".home-needs .req-row.lead .req-actions button")].map((b) => Math.round(b.getBoundingClientRect().bottom * 10) / 10);
      const teamRows = [...document.querySelectorAll(".home-team .team-row")];
      const thirdRowBottom = teamRows[2] ? Math.round(teamRows[2].getBoundingClientRect().bottom * 10) / 10 : 999;
      const nextCard = document.querySelector(".home-v2 .next-actions");
      const nextH2 = nextCard?.querySelector("h2.sec");
      const nextBtn = nextCard?.querySelector(".card-head > .btn");
      let nextLines = 0;
      if (nextH2?.firstChild?.nodeType === Node.TEXT_NODE) {
        const range = document.createRange();
        range.selectNodeContents(nextH2.firstChild);
        nextLines = range.getClientRects().length;
      }
      const nextFits = Boolean(
        nextCard && nextH2 && nextBtn
        && nextLines === 1
        && nextBtn.getBoundingClientRect().right <= nextCard.getBoundingClientRect().right + 0.5
        && nextBtn.getBoundingClientRect().height >= 43.5,
      );
      return {
        actionLabels,
        navLabels,
        minTop: Math.min(...actionBoxes.map((b) => b.top)),
        badCircles: actionBoxes.filter((b) =>
          Math.abs(b.w - 46) > 1.5 || Math.abs(b.h - 46) > 1.5 || Math.abs(b.w - b.h) > 1.5,
        ).length,
        maxBottom: Math.max(...navBottoms),
        homeSettingsOk: Boolean(homeSettings && homeSettings.width >= 43.5 && homeSettings.height >= 43.5),
        spreadCols: getComputedStyle(document.querySelector(".today.home-v2 .home-grid")).gridTemplateColumns.split(" ").filter(Boolean).length,
        leadButtonsFit: leadBtns.length >= 2 && Math.max(...leadBtns) <= window.innerHeight + 0.5,
        teamRowCount: teamRows.length,
        thirdRowBottom,
        thirdRowFits: thirdRowBottom <= window.innerHeight + 0.5,
        hasGreyLine: Boolean(document.querySelector(".home-team .team-sub")),
        nextLines,
        nextFits,
        tabbarOverflowY,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    ok(
      JSON.stringify(check.actionLabels) === JSON.stringify(["New"])
      && JSON.stringify(check.navLabels) === JSON.stringify(["Home", "Team", "Files", "Search"])
      && check.minTop >= 130
      && check.badCircles === 0
      && check.maxBottom <= 448
      && check.homeSettingsOk
      && check.spreadCols === 2
      && check.leadButtonsFit
      && check.teamRowCount >= 3
      && check.teamRowCount <= 4
      && check.thirdRowFits
      && !check.hasGreyLine
      && check.nextFits
      && !check.tabbarOverflowY
      && !check.overflow,
      `678x466 cover landscape invalid: ${JSON.stringify(check)}`,
    );
    await checkCommandBar(page, {
      label: "678x466 cover landscape",
      openViaSearch: () => page.locator(".duo-rail-nav button[aria-label='Search']").click(),
      openViaField: () => page.locator(".today.home-v2 .command-field").click(),
      areaLeft: 0,
      areaRight: 594,
      areaBottom: 466,
      expectFoot: false,
      checkScrim: (s) => s.right <= 596,
      testKbOpen: true,
    });
    // "New" on sideways cover opens Capture mode
    await page.locator(".duo-rail-actions button[aria-label='New']").click();
    await page.waitForSelector(".palette.command-bar .cb-modes button[data-mode='capture'][aria-pressed='true']");
    await page.locator(".duo-rail-actions button[aria-label='New']").click();
    await page.waitForFunction(() => !document.querySelector(".palette.command-bar"));

    // Sideways on a page: ONE 46pt circle button ("Back") + 4-item capsule; dock opens side chat drawer left of rail
    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".dock .field");
    const landPageRail = await page.evaluate(() => {
      const tabbar = document.querySelector(".tabbar");
      const actionBtns = [...document.querySelectorAll(".duo-rail-actions button")];
      const actionBoxes = actionBtns.map((b) => {
        const r = b.getBoundingClientRect();
        return { w: r.width, h: r.height, top: r.top };
      });
      return {
        actionLabels: actionBtns.map((b) => b.getAttribute("aria-label") ?? ""),
        navLabels: [...document.querySelectorAll(".duo-rail-nav button")].map((b) => b.getAttribute("aria-label") ?? ""),
        minTop: Math.min(...actionBoxes.map((b) => b.top)),
        badCircles: actionBoxes.filter((b) =>
          Math.abs(b.w - 46) > 1.5 || Math.abs(b.h - 46) > 1.5 || Math.abs(b.w - b.h) > 1.5,
        ).length,
        scrollH: tabbar.scrollHeight,
        clientH: tabbar.clientHeight,
      };
    });
    ok(
      JSON.stringify(landPageRail.actionLabels) === JSON.stringify(["Back"])
      && JSON.stringify(landPageRail.navLabels) === JSON.stringify(["Home", "Team", "Files", "Search"])
      && landPageRail.minTop >= 130
      && landPageRail.badCircles === 0
      && landPageRail.scrollH <= landPageRail.clientH + 1,
      `678x466 Page rail invalid: ${JSON.stringify(landPageRail)}`,
    );
    await page.locator(".dock .field").click();
    await page.waitForSelector(".bot-pane .composer textarea");
    await settled(page);
    const landChat = await page.evaluate(() => ({
      botRight: document.querySelector(".bot-pane").getBoundingClientRect().right,
      actionLabels: [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? ""),
    }));
    ok(
      landChat.botRight <= 596 && landChat.actionLabels.length === 1 && landChat.actionLabels[0].startsWith("Back"),
      `678x466 chat drawer invalid: ${JSON.stringify(landChat)}`,
    );
    await page.locator(".duo-rail-actions button").first().click();
    await settled(page);
    ok((await page.getAttribute("#app", "data-screen")) === "page", "678x466 drawer closes cleanly via right rail");
    await ctx.close();
    console.log("  ✔ closed-landscape right-rail (678x466)");
  }

  // 3. Open · Vertical (669x867)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 669, height: 867 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    ok(mode === "open-vertical", `expected open-vertical, got ${mode}`);
    await checkOpenRail(page, 64, "open-vertical");
    await assertHomeV2(page, "669x867 open-vertical");
    ok((await gridColCount(page)) === 1, "669x867 open-vertical Home must be 1 column");

    await assertCommandBarOpensInPlace(page, "669x867 open-vertical");
    await checkCommandBar(page, {
      label: "669x867 open-vertical",
      openViaSearch: () => page.locator("nav.app-rail button[aria-label='Search']").click(),
      openViaField: () => page.locator(".today.home-v2 .command-field").click(),
      areaLeft: 64,
      areaRight: 669,
      areaBottom: 867,
      expectFoot: true,
      testKbOpen: true,
    });

    const layout = await page.evaluate(() => {
      const pageRect = document.querySelector(".page-pane").getBoundingClientRect();
      const collapsed = document.querySelector("#app").classList.contains("bot-collapsed");
      return { pageHeight: pageRect.height, collapsed };
    });
    ok(layout.pageHeight >= 800 && layout.collapsed, `open-vertical Home layout invalid: ${JSON.stringify(layout)}`);

    await checkDuoPeek(page, "open-vertical Home");
    await page.locator("nav.app-rail button[aria-label='Team']").click();
    await settled(page);

    // Tap a crew face -> opens agent's place + split chat below
    await checkTapFaceOpensPlaceAndChat(page, "open-vertical");
    const chatState = await page.evaluate(() => {
      const p = document.querySelector(".page-pane").getBoundingClientRect();
      const r = document.querySelector(".bot-pane").getBoundingClientRect();
      return { pageHeight: p.height, pageBottom: p.bottom, height: r.height, bottom: r.bottom };
    });
    ok(
      chatState.pageHeight >= 360 && chatState.height >= 280 && chatState.bottom >= chatState.pageBottom,
      `open-vertical non-modal split chat invalid: ${JSON.stringify(chatState)}`,
    );
    await page.locator(".bot-head button[aria-label='Close chat']").click();
    await settled(page);
    ok(await page.evaluate(() => document.querySelector("#app").classList.contains("bot-collapsed")), "open-vertical chat closes via X button");

    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".page-body .md-block");
    await settled(page);
    const ovHeadH = await page.evaluate(() => document.querySelector(".page-head").getBoundingClientRect().height);
    ok(ovHeadH <= 86.5, `open-vertical page-head too tall (expected <= 86): ${ovHeadH}`);
    await ctx.close();
    console.log("  ✔ open-vertical (669x867)");
  }

  // 4. Open · Horizontal (951x620)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 951, height: 620 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    const mode = await page.getAttribute("#app", "data-duo-mode");
    ok(mode === "open-horizontal", `expected open-horizontal, got ${mode}`);
    await checkOpenRail(page, 58, "open-horizontal");
    await assertHomeV2(page, "951x620 open-horizontal");
    ok((await gridColCount(page)) === 2, "951x620 open-horizontal Home must be 2 columns without chat");

    const ohHome = await page.evaluate(() => ({
      hasInlineTree: document.querySelector("#app").classList.contains("duo-inline-tree"),
      treeOpen: document.querySelector("#app").classList.contains("tree-open"),
    }));
    ok(!ohHome.hasInlineTree && !ohHome.treeOpen, `open-horizontal Home must use overlay team drawer, not inline tree: ${JSON.stringify(ohHome)}`);

    // Team peeks over Home and keeps row More visible.
    await checkDuoPeek(page, "open-horizontal Home");
    const ohDrawer = await page.evaluate(() => {
      const app = document.querySelector("#app");
      const tree = document.querySelector(".app-rail")?.getBoundingClientRect();
      const rowMore = document.querySelector(".agent-row .row-more") || document.querySelector(".tree-item > .row-more");
      const rmCs = rowMore ? getComputedStyle(rowMore) : null;
      return {
        treeOpen: app.classList.contains("tree-open"),
        treeLeft: tree ? tree.left : -1,
        treeRight: tree ? tree.right : 999,
        rowMoreOpacity: rmCs?.opacity,
        rowMorePointer: rmCs?.pointerEvents,
      };
    });
    ok(
      ohDrawer.treeOpen
      && ohDrawer.treeLeft === 0
      && ohDrawer.treeRight === 280
      && ohDrawer.rowMoreOpacity === "1"
      && ohDrawer.rowMorePointer === "auto",
      `open-horizontal Home Team drawer invalid: ${JSON.stringify(ohDrawer)}`,
    );
    await page.locator("nav.app-rail button[aria-label='Team']").click();
    await settled(page);
    ok(await page.evaluate(() => !document.querySelector("#app").classList.contains("tree-open")), "open-horizontal Team closes overlay drawer");

    // Command bar in open-horizontal
    await assertCommandBarOpensInPlace(page, "951x620 open-horizontal");
    await checkCommandBar(page, {
      label: "951x620 open-horizontal",
      openViaSearch: () => page.locator("nav.app-rail button[aria-label='Search']").click(),
      openViaField: () => page.locator(".today.home-v2 .command-field").click(),
      areaLeft: 58,
      areaRight: 951,
      areaBottom: 620,
      expectFoot: true,
    });

    // Opening Vault chat from command bar on Home narrows Home to 1 column (< 700px); closing restores 2 columns
    await page.locator(".today.home-v2 .command-field").click();
    await page.waitForSelector(".palette.command-bar .cb-input");
    await page.locator('.palette.command-bar .cb-modes button[data-mode="ask"]').click();
    await page.fill(".palette.command-bar .cb-input", "Check open-horizontal columns");
    await page.locator(".palette.command-bar .cb-input").press("Enter");
    await page.waitForSelector(".palette.command-bar", { state: "detached" });
    await page.waitForFunction(() => !document.querySelector("#app").classList.contains("home") && !document.querySelector("#app").classList.contains("bot-collapsed"));
    await settled(page);
    ok((await gridColCount(page)) === 1, "951x620 open-horizontal Home must become 1 column beside open chat");
    await page.locator(".bot-head .duo-home-chat-close").click();
    await page.waitForFunction(() => document.querySelector("#app").classList.contains("home"));
    await settled(page);
    ok((await gridColCount(page)) === 2, "951x620 open-horizontal Home must return to 2 columns when chat closes");

    // Tap a face opens agent's place and right-pane chat
    await checkTapFaceOpensPlaceAndChat(page, "open-horizontal");

    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".page-body .md-block");
    await settled(page);
    const spread = await page.evaluate(() => {
      const p = document.querySelector(".page-pane").getBoundingClientRect();
      const b = document.querySelector(".bot-pane").getBoundingClientRect();
      const headH = document.querySelector(".page-head").getBoundingClientRect().height;
      const rowH = document.querySelector(".page-head > .page-head-row")?.getBoundingClientRect().height ?? 0;
      const levelRowH = document.querySelector(".page-head > .level-row")?.getBoundingClientRect().height ?? 0;
      return {
        pageRight: p.right,
        botLeft: b.left,
        botWidth: b.width,
        headH,
        rowH,
        levelRowH,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    ok(
      spread.botWidth >= 300
      && spread.pageRight <= spread.botLeft + 4
      && Math.abs(spread.rowH - 46) <= 0.5
      && Math.abs(spread.levelRowH - 36) <= 0.5
      && Math.abs(spread.headH - 82) <= 0.5
      && !spread.overflow,
      `open-horizontal spread invalid: ${JSON.stringify(spread)}`,
    );
    await checkDuoPeek(page, "open-horizontal agent page");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await checkDuoSidebarColumn(page, ok);
    await ctx.close();
    console.log("  ✔ open-horizontal (951x620)");
  }

  // 5. Folded · Book (951x620, 2 horizontal segments 464 | 23 | 464)
  {
    const { ctx, page } = await openPairedContext(
      browser,
      mainSrv,
      { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
      {
        posture: "folded",
        segments: [
          { left: 0, top: 0, width: 464, height: 620 },
          { left: 487, top: 0, width: 464, height: 620 },
        ],
      },
    );
    const mode = await page.getAttribute("#app", "data-duo-mode");
    ok(mode === "folded-book", `expected folded-book, got ${mode}`);
    await checkOpenRail(page, 58, "folded-book");
    await assertHomeV2(page, "951x620 folded-book");

    const book = await page.evaluate(() => {
      const rail = document.querySelector("nav.app-rail").getBoundingClientRect();
      const p = document.querySelector(".page-pane").getBoundingClientRect();
      const h = document.querySelector(".duo-hinge").getBoundingClientRect();
      const b = document.querySelector(".bot-pane").getBoundingClientRect();
      const leftCol = document.querySelector('.page-pane .today.home-v2 .home-col[data-col="left"]')?.getBoundingClientRect();
      const leftHasField = Boolean(document.querySelector(".page-pane .command-field"));
      const rightField = document.querySelector(".bot-pane .home-book-right .command-field")?.getBoundingClientRect();
      const rightCol = document.querySelector('.bot-pane .home-book-right .home-col[data-col="right"]')?.getBoundingClientRect();
      return {
        railRight: rail.right,
        pageLeft: p.left,
        pageRight: p.right,
        hingeLeft: h.left,
        hingeRight: h.right,
        botLeft: b.left,
        botWidth: b.width,
        leftColOk: Boolean(leftCol && leftCol.left >= 57 && leftCol.right <= 465),
        leftHasField,
        rightFieldOk: Boolean(rightField && rightField.left >= 487 && rightField.right <= 951),
        rightColOk: Boolean(rightCol && rightCol.left >= 487 && rightCol.right <= 951),
        tabCount: document.querySelectorAll(".duo-book-tabs").length,
      };
    });
    ok(
      book.railRight <= 60
      && book.pageLeft >= 57
      && book.pageRight <= 466
      && book.hingeRight >= 485
      && book.botLeft >= 487
      && book.botWidth >= 400
      && book.leftColOk
      && !book.leftHasField
      && book.rightFieldOk
      && book.rightColOk
      && book.tabCount === 0,
      `folded-book Home split invalid: ${JSON.stringify(book)}`,
    );

    // Fold crossing check on Home with team panel closed & open
    await assertNoFoldCrossing(page, "vertical", 464, 487, "folded-book Home (panel closed)");
    await checkDuoPeek(page, "folded-book Home");
    await assertNoFoldCrossing(page, "vertical", 464, 487, "folded-book Home (panel open)");
    await page.locator("nav.app-rail button[aria-label='Team']").click();
    await settled(page);

    // Command bar in Book: stays inside left half, veil dims ONLY left half, no fold crossing
    await assertCommandBarOpensInPlace(page, "951x620 folded-book");
    await checkCommandBar(page, {
      label: "951x620 folded-book",
      openViaSearch: () => page.locator("nav.app-rail button[aria-label='Search']").click(),
      openViaField: () => page.locator(".bot-pane .home-book-right .command-field").click(),
      areaLeft: 0,
      areaRight: 464,
      areaBottom: 620,
      expectFoot: true,
      foldAxis: "vertical",
      foldStart: 464,
      foldEnd: 487,
      checkScrim: (s) => s.left <= 1 && s.right <= 465,
    });

    // "Ask Vault" puts Vault chat in right half; close button brings Home's right column back
    await page.locator(".bot-pane .home-book-right .command-field").click();
    await page.waitForSelector(".palette.command-bar .cb-input");
    await page.locator('.palette.command-bar .cb-modes button[data-mode="ask"]').click();
    await page.fill(".palette.command-bar .cb-input", "Book right-half check");
    await page.locator(".palette.command-bar .cb-input").press("Enter");
    await page.waitForSelector(".palette.command-bar", { state: "detached" });
    await page.waitForFunction(() => document.querySelector(".bot-pane .bot-head .name")?.textContent?.includes("Vault"));
    await settled(page);
    await assertNoFoldCrossing(page, "vertical", 464, 487, "folded-book Home with Vault chat in right half");
    await page.locator(".bot-pane .bot-head .duo-home-chat-close").click();
    await page.waitForSelector(".bot-pane .home-book-right .command-field");
    await settled(page);
    ok(
      await page.evaluate(() => Boolean(document.querySelector(".bot-pane.is-book-home .home-book-right"))),
      "folded-book close button did not bring Home's right column back",
    );

    // Tap a face opens agent's place in left half and chat in right half
    await checkTapFaceOpensPlaceAndChat(page, "folded-book");
    await assertNoFoldCrossing(page, "vertical", 464, 487, "folded-book after tapping face");

    await page.goto(`${baseUrl}/${SPACE_HASH}`);
    await page.waitForSelector(".app-frame");
    await settled(page);
    const spaceHeadH = await page.evaluate(() => document.querySelector(".page-head").getBoundingClientRect().height);
    ok(spaceHeadH <= 80.5, `folded-book Space page-head too tall (expected <= 80): ${spaceHeadH}`);
    await page.locator(".page-actions button[aria-label='More']").click();
    await page.waitForSelector(".menu[role='menu']");
    const menuRight = await page.evaluate(() => document.querySelector(".menu[role='menu']").getBoundingClientRect().right);
    ok(menuRight <= 466, `folded-book page actions menu crossed hinge: right=${menuRight}`);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".menu[role='menu']"));

    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".page-body .md-block");
    await settled(page);
    await assertNoFoldCrossing(page, "vertical", 464, 487, "folded-book page (panel closed)");
    await checkDuoPeek(page, "folded-book agent page");
    await assertNoFoldCrossing(page, "vertical", 464, 487, "folded-book page (panel open)");
    await page.locator("nav.app-rail button[aria-label='Team']").click();
    await settled(page);

    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await page.waitForSelector(".palette .cb-input");
    const palRect = await page.evaluate(() => document.querySelector(".palette").getBoundingClientRect());
    ok(palRect.right <= 466, `folded-book palette crossed hinge: right=${palRect.right}`);
    await page.keyboard.press("Escape");
    const bookHeadH = await page.evaluate(() => document.querySelector(".page-head").getBoundingClientRect().height);
    ok(bookHeadH <= 80.5, `folded-book page-head too tall (expected <= 80): ${bookHeadH}`);
    await ctx.close();
    console.log("  ✔ folded-book (951x620, 464 | 23 | 464)");
  }

  // 6. Folded · L-Mode (669x867, 2 vertical segments 424 / 20 / 423)
  {
    const { ctx, page } = await openPairedContext(
      browser,
      mainSrv,
      { viewport: { width: 669, height: 867 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
      {
        posture: "folded",
        segments: [
          { left: 0, top: 0, width: 669, height: 424 },
          { left: 0, top: 444, width: 669, height: 423 },
        ],
      },
    );
    const mode = await page.getAttribute("#app", "data-duo-mode");
    ok(mode === "folded-l", `expected folded-l, got ${mode}`);
    await assertHomeV2(page, "669x867 folded-l");
    ok((await gridColCount(page)) === 2, "669x867 folded-l Home must be 2 columns");
    const lGeo = await page.evaluate(() => {
      const p = document.querySelector(".page-pane").getBoundingClientRect();
      const sc = document.querySelector(".page-pane .page-scroll");
      const h = document.querySelector(".duo-hinge").getBoundingClientRect();
      const b = document.querySelector(".bot-pane").getBoundingClientRect();
      const d = document.querySelector(".duo-deck-bar").getBoundingClientRect();
      const firstDeckBtn = document.querySelector(".duo-deck-bar button")?.textContent?.trim() ?? "";
      const hasField = Boolean(document.querySelector(".today.home-v2 .command-field"));
      const scCs = sc ? getComputedStyle(sc) : null;
      return {
        pageBottom: p.bottom,
        hingeTop: h.top,
        hingeBottom: h.bottom,
        botTop: b.top,
        deckTop: d.top,
        deckHeight: d.height,
        firstDeckBtn,
        hasField,
        topScrollsInside: Boolean(sc && (scCs.overflowY === "auto" || scCs.overflowY === "scroll") && sc.getBoundingClientRect().bottom <= 426),
      };
    });
    ok(
      lGeo.pageBottom <= 426
      && lGeo.hingeTop >= 422
      && lGeo.hingeBottom <= 446
      && lGeo.botTop >= 444
      && lGeo.deckTop >= 444
      && lGeo.deckHeight >= 36
      && lGeo.deckHeight <= 44
      && lGeo.firstDeckBtn === "Team"
      && !lGeo.hasField
      && lGeo.topScrollsInside,
      `folded-l geometry/deck invalid: ${JSON.stringify(lGeo)}`,
    );
    await assertNoFoldCrossing(page, "horizontal", 424, 444, "folded-l Home (panel closed)");

    // Command bar in Laptop opens inside bottom half, veil stays below fold, never crosses fold
    await assertCommandBarOpensInPlace(page, "669x867 folded-l");
    await checkCommandBar(page, {
      label: "669x867 folded-l",
      openViaSearch: () => page.locator(".duo-deck-bar button", { hasText: "Search" }).click(),
      areaLeft: 0,
      areaRight: 669,
      areaTop: 444,
      areaBottom: 867,
      expectFoot: true,
      foldAxis: "horizontal",
      foldStart: 424,
      foldEnd: 444,
      checkScrim: (s) => s.top >= 443,
      testKbOpen: true,
    });

    // Capture & Ask Vault via command bar in Laptop
    await page.locator(".duo-deck-bar button", { hasText: "Search" }).click();
    await page.waitForSelector(".palette.command-bar .cb-input");
    await page.locator('.palette.command-bar .cb-modes button[data-mode="capture"]').click();
    await page.fill(".palette.command-bar .cb-input", "Check folded-l capture");
    await page.locator(".palette.command-bar .cb-input").press("Enter");
    await page.waitForSelector(".palette.command-bar", { state: "detached" });
    await page.waitForSelector(".toast:not(.out) >> text=Sent to Vault to file", { timeout: 8000 });
    await page.locator(".toast:not(.out) button", { hasText: "Open" }).click();
    await page.waitForFunction(() => {
      const bubble = [...document.querySelectorAll(".bot-pane .msg.mine .bubble")].find((b) =>
        (b.textContent ?? "").includes("Check folded-l capture"),
      );
      if (!bubble) return false;
      const r = bubble.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 444;
    }, null, { timeout: 8000 });
    await assertNoFoldCrossing(page, "horizontal", 424, 444, "folded-l Home (after capture Open)");

    // First button is "Team", opens panel inside bottom half, vault menu stays in bottom half
    await page.locator(".duo-deck-bar button", { hasText: "Team" }).click();
    await settled(page);
    const drawerTop = await page.evaluate(() => document.querySelector(".tree-pane").getBoundingClientRect().top);
    ok(drawerTop >= 444, `folded-l Team drawer crossed horizontal hinge: top=${drawerTop}`);
    await assertNoFoldCrossing(page, "horizontal", 424, 444, "folded-l Home (panel open)");
    await page.locator(".tree-pane .vault-btn").click();
    await page.waitForSelector(".menu[role='menu']");
    const vaultMenuTop = await page.evaluate(() => document.querySelector(".menu[role='menu']").getBoundingClientRect().top);
    ok(vaultMenuTop >= 444, `folded-l vault menu crossed horizontal hinge: top=${vaultMenuTop}`);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".menu[role='menu']"));
    await page.locator(".tree-pane .tree-collapse-btn").click();
    await settled(page);

    ok(
      await page.evaluate(() => Boolean([...document.querySelectorAll(".duo-deck-bar button")].find((b) => b.textContent?.includes("Tasks")))),
      "folded-l deck bar includes Tasks button",
    );
    await page.locator(".duo-deck-bar button", { hasText: "Search" }).click();
    await page.waitForSelector(".palette .cb-input");
    const palTop = await page.evaluate(() => document.querySelector(".palette").getBoundingClientRect().top);
    ok(palTop >= 444, `folded-l Search palette crossed horizontal hinge: top=${palTop}`);
    await page.keyboard.press("Escape");

    await page.goto(`${baseUrl}/${SPACE_HASH}`);
    await page.waitForSelector(".app-frame");
    await settled(page);
    const lSpace = await page.evaluate(() => {
      const deckText = document.querySelector(".duo-deck-bar")?.textContent ?? "";
      const headText = document.querySelector(".page-head")?.textContent ?? "";
      return {
        deckHasVersion: /v\d+|Version/i.test(deckText),
        deckHasComment: deckText.includes("Comment"),
        headHasComment: headText.includes("Comment"),
      };
    });
    ok(
      lSpace.deckHasVersion && lSpace.deckHasComment && !lSpace.headHasComment,
      `folded-l Space controls misplaced: ${JSON.stringify(lSpace)}`,
    );
    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".page-body .md-block");
    await settled(page);
    await assertNoFoldCrossing(page, "horizontal", 424, 444, "folded-l page (panel closed)");
    const lPage = await page.evaluate(() => {
      const headH = document.querySelector(".page-head").getBoundingClientRect().height;
      const agentText = document.querySelector(".page-agent")?.textContent?.trim() ?? "";
      const pageTitle = document.querySelector(".page-title");
      const pageTitleVisible = Boolean(pageTitle && getComputedStyle(pageTitle).display !== "none" && pageTitle.textContent?.includes("Launch plan"));
      const hasHeadToolPill = Boolean(document.querySelector(".page-head .tool-pill"));
      const threadH = document.querySelector(".bot-pane .thread")?.getBoundingClientRect().height ?? 0;
      const boxH = document.querySelector(".composer-box")?.getBoundingClientRect().height ?? 999;
      return { headH, agentText, pageTitleVisible, hasHeadToolPill, threadH, boxH };
    });
    ok(
      Math.abs(lPage.headH - 42) <= 0.5
      && lPage.agentText === "Website Relaunch"
      && lPage.pageTitleVisible
      && !lPage.hasHeadToolPill
      && lPage.threadH >= 190
      && lPage.boxH <= 84,
      `folded-l page metrics invalid: ${JSON.stringify(lPage)}`,
    );
    await ctx.close();
    console.log("  ✔ folded-l (669x867, 424 / 20 / 423)");

    // 6b. Folded · Laptop L-Mode (951x669, 2 vertical segments 324 / 20 / 325)
    const laptop = await openPairedContext(
      browser,
      mainSrv,
      { viewport: { width: 951, height: 669 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
      {
        posture: "folded",
        segments: [
          { left: 0, top: 0, width: 951, height: 324 },
          { left: 0, top: 344, width: 951, height: 325 },
        ],
      },
    );
    ok((await laptop.page.getAttribute("#app", "data-duo-mode")) === "folded-l", "expected 951x669 to enter folded-l");
    await assertHomeV2(laptop.page, "951x669 folded-l laptop");
    ok((await gridColCount(laptop.page)) === 2, "951x669 folded-l laptop Home must be 2 columns");
    await assertNoFoldCrossing(laptop.page, "horizontal", 324, 344, "folded-l laptop Home");
    await laptop.page.goto(`${baseUrl}/${PAGE_HASH}`);
    await laptop.page.waitForSelector(".page-body .md-block");
    await settled(laptop.page);
    await assertNoFoldCrossing(laptop.page, "horizontal", 324, 344, "folded-l laptop page (panel closed)");
    await laptop.page.locator(".duo-deck-bar button", { hasText: "Team" }).click();
    await settled(laptop.page);
    await assertNoFoldCrossing(laptop.page, "horizontal", 324, 344, "folded-l laptop page (panel open)");
    await laptop.page.locator(".tree-pane .tree-collapse-btn").click();
    await settled(laptop.page);
    const laptopL = await laptop.page.evaluate(() => {
      const threadH = document.querySelector(".bot-pane .thread")?.getBoundingClientRect().height ?? 0;
      const boxH = document.querySelector(".composer-box")?.getBoundingClientRect().height ?? 999;
      return { threadH, boxH };
    });
    ok(laptopL.threadH >= 130 && laptopL.boxH <= 84, `folded-l 951x669 thread/composer metrics invalid: ${JSON.stringify(laptopL)}`);
    await laptop.ctx.close();
    console.log("  ✔ folded-l laptop (951x669, 324 / 20 / 325)");
  }

  // 7. Quiet vault (nothing waits) + 27-agent vault (+N overflow in open positions)
  {
    // Quiet Home (C8.7) on cover upright (466x678), cover sideways (678x466), and book (951x620)
    const quietCover = await openPairedContext(browser, stressSrv, {
      viewport: { width: 466, height: 678 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    await assertHomeV2(quietCover.page, "466x678 quiet cover upright");
    const quietCheck = await quietCover.page.evaluate(async () => {
      const { homeHeadline, needsCount } = await import("/web/lib/agents.ts");
      const [today, state] = await Promise.all([
        fetch("/api/today").then((r) => r.json()),
        fetch("/api/state").then((r) => r.json()),
      ]);
      const actionsEl = document.querySelector(".duo-rail-actions");
      const actionsRect = actionsEl?.getBoundingClientRect();
      const subEl = document.querySelector(".today.home-v2 .home-head .sub");
      const subVisible = Boolean(subEl && getComputedStyle(subEl).display !== "none" && subEl.textContent?.trim());
      return {
        asks: needsCount(today),
        expectedHeadline: homeHeadline(0),
        headline: document.querySelector(".today.home-v2 h1.home-title")?.textContent?.trim() ?? "",
        subVisible,
        hasNeedsCard: Boolean(document.querySelector(".home-needs")),
        hasTeamStrip: Boolean(document.querySelector(".home-team-strip .team-strip")),
        botCount: state.bots?.length ?? 0,
        actionLabels: [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? ""),
        actionChildCount: actionsEl?.children.length ?? 0,
        actionsHeight: actionsRect ? Math.round(actionsRect.height * 10) / 10 : 0,
        hasNeedsFace: Boolean(document.querySelector(".duo-rail-needs")),
      };
    });
    ok(
      quietCheck.asks === 0
      && quietCheck.headline === quietCheck.expectedHeadline
      && quietCheck.subVisible
      && !quietCheck.hasNeedsCard
      && quietCheck.hasTeamStrip
      && quietCheck.botCount >= 27
      && !quietCheck.hasNeedsFace
      && quietCheck.actionChildCount === 1
      && Math.abs(quietCheck.actionsHeight - 46) <= 1.5
      && JSON.stringify(quietCheck.actionLabels) === JSON.stringify(["New"]),
      `466x678 quiet cover Home invalid: ${JSON.stringify(quietCheck)}`,
    );
    await quietCover.ctx.close();

    const quietLand = await openPairedContext(browser, stressSrv, {
      viewport: { width: 678, height: 466 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    await assertHomeV2(quietLand.page, "678x466 quiet cover sideways");
    const quietLandInfo = await quietLand.page.evaluate(async () => {
      const { homeHeadline } = await import("/web/lib/agents.ts");
      const subEl = document.querySelector(".today.home-v2 .home-head .sub");
      return {
        expectedHeadline: homeHeadline(0),
        headline: document.querySelector(".today.home-v2 h1.home-title")?.textContent?.trim() ?? "",
        subVisible: Boolean(subEl && getComputedStyle(subEl).display !== "none" && subEl.textContent?.trim()),
        hasNeedsCard: Boolean(document.querySelector(".home-needs")),
        teamRows: document.querySelectorAll(".home-team .team-row").length,
      };
    });
    ok(
      quietLandInfo.headline === quietLandInfo.expectedHeadline
      && quietLandInfo.subVisible
      && !quietLandInfo.hasNeedsCard
      && quietLandInfo.teamRows === 10,
      `678x466 quiet cover sideways invalid: ${JSON.stringify(quietLandInfo)}`,
    );
    await quietLand.ctx.close();

    const quietBook = await openPairedContext(
      browser,
      stressSrv,
      { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
      {
        posture: "folded",
        segments: [
          { left: 0, top: 0, width: 464, height: 620 },
          { left: 487, top: 0, width: 464, height: 620 },
        ],
      },
    );
    await assertHomeV2(quietBook.page, "951x620 quiet book");
    const quietBookInfo = await quietBook.page.evaluate(async () => {
      const { homeHeadline } = await import("/web/lib/agents.ts");
      const subEl = document.querySelector(".page-pane .today.home-v2 .home-head .sub");
      const leftHasChanges = Boolean(document.querySelector('.page-pane [data-col="left"] .home-changes'));
      const leftHasTeam = Boolean(document.querySelector('.page-pane [data-col="left"] .home-team'));
      const rightHasTeam = Boolean(document.querySelector('.bot-pane .home-book-right .home-team'));
      const rightHasField = Boolean(document.querySelector(".bot-pane .home-book-right .command-field"));
      return {
        expectedHeadline: homeHeadline(0),
        headline: document.querySelector(".page-pane .today.home-v2 h1.home-title")?.textContent?.trim() ?? "",
        subVisible: Boolean(subEl && getComputedStyle(subEl).display !== "none" && subEl.textContent?.trim()),
        hasNeedsCard: Boolean(document.querySelector(".home-needs")),
        teamPlacementOk: leftHasChanges ? rightHasTeam : leftHasTeam,
        teamRows: document.querySelectorAll(".home-team .team-row").length,
        rightHasField,
      };
    });
    ok(
      quietBookInfo.headline === quietBookInfo.expectedHeadline
      && quietBookInfo.subVisible
      && !quietBookInfo.hasNeedsCard
      && quietBookInfo.teamPlacementOk
      && quietBookInfo.teamRows === 10
      && quietBookInfo.rightHasField,
      `951x620 quiet book invalid: ${JSON.stringify(quietBookInfo)}`,
    );
    await assertNoFoldCrossing(quietBook.page, "vertical", 464, 487, "951x620 quiet book");
    await quietBook.ctx.close();

    // No vault agent: no "New" in cover column, no mode chips / Actions in command bar, command field reads "Search"
    {
      const stripVault = async (route) => {
        const res = await route.fetch();
        const data = await res.json();
        if (Array.isArray(data.bots)) data.bots = data.bots.filter((b) => b.kind !== "vault");
        await route.fulfill({ response: res, json: data });
      };
      const noVaultCover = await openPairedContext(browser, mainSrv, {
        viewport: { width: 466, height: 678 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      });
      await noVaultCover.page.route("**/api/state", stripVault);
      await noVaultCover.page.route("**/api/today", stripVault);
      await noVaultCover.page.reload();
      await noVaultCover.page.waitForSelector(".today.home-v2");
      await settled(noVaultCover.page);
      const nvCover = await noVaultCover.page.evaluate(() => ({
        actionLabels: [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? ""),
      }));
      ok(!nvCover.actionLabels.includes("New"), `no vault agent: cover column must not draw New: ${JSON.stringify(nvCover)}`);
      await noVaultCover.page.locator(".duo-rail-nav button[aria-label='Search']").click();
      await noVaultCover.page.waitForSelector(".palette.command-bar .cb-input");
      ok((await noVaultCover.page.locator(".palette.command-bar .cb-modes").count()) === 0, "no vault agent: no mode chips on cover");
      await noVaultCover.page.fill(".palette.command-bar .cb-input", "la");
      await noVaultCover.page.waitForSelector(".palette.command-bar .group >> text=In pages", { timeout: 10000 });
      ok((await noVaultCover.page.locator(".palette.command-bar .group", { hasText: "Actions" }).count()) === 0, "no vault agent: no Actions group");
      await noVaultCover.ctx.close();

      const noVaultLand = await openPairedContext(browser, mainSrv, {
        viewport: { width: 678, height: 466 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
      });
      await noVaultLand.page.route("**/api/state", stripVault);
      await noVaultLand.page.route("**/api/today", stripVault);
      await noVaultLand.page.reload();
      await noVaultLand.page.waitForSelector(".today.home-v2 button.command-field");
      await settled(noVaultLand.page);
      const nvLand = await noVaultLand.page.evaluate(() => ({
        actionLabels: [...document.querySelectorAll(".duo-rail-actions button")].map((b) => b.getAttribute("aria-label") ?? ""),
        fieldText: document.querySelector(".today.home-v2 button.command-field .command-field-text")?.textContent?.trim() ?? "",
      }));
      ok(
        !nvLand.actionLabels.includes("New") && nvLand.fieldText === "Search",
        `no vault agent: sideways cover invalid: ${JSON.stringify(nvLand)}`,
      );
      await noVaultLand.ctx.close();
    }

    // Cover upright badge matches Home's first request even when another agent is working, and updates after answering
    {
      const [portReplied, portTwoAsks] = await Promise.all([freePort(), freePort()]);
      const repliedSrv = startDemoServer({
        port: portReplied,
        demoStates: "Areas/Health=working;Projects/Website Relaunch=replied",
        extraAgents: false,
      });
      const twoAsksSrv = startDemoServer({
        port: portTwoAsks,
        demoStates: "Areas/Health=working;Projects/Website Relaunch=asks;Projects/Q1 Tax Filing=asks",
        extraAgents: false,
      });
      try {
        await Promise.all([repliedSrv.waitForServer(), twoAsksSrv.waitForServer()]);

        // Case 1: Health working + Website Relaunch replied -> face is Website Relaunch (not Health), badge=1
        const c1 = await openPairedContext(browser, repliedSrv, {
          viewport: { width: 466, height: 678 },
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
        });
        const r1 = await c1.page.evaluate(async () => {
          const { needsCount } = await import("/web/lib/agents.ts");
          const today = await fetch("/api/today").then((r) => r.json());
          const btn = document.querySelector(".duo-rail-needs");
          return {
            needs: needsCount(today),
            headline: document.querySelector(".today.home-v2 h1.home-title")?.textContent?.trim() ?? "",
            leadName: document.querySelector(".today.home-v2 .home-needs .req-row.lead .req-who")?.textContent?.trim() ?? "",
            aria: btn?.getAttribute("aria-label") ?? null,
            badge: btn?.querySelector(".duo-rail-badge")?.textContent?.trim() ?? null,
            botId: btn?.dataset.bot ?? null,
            replyBotId: today.needs_you?.replies?.[0]?.bot_id ?? null,
          };
        });
        ok(
          r1.needs === 1
          && r1.headline === "1 thing needs you"
          && r1.leadName === "Website Relaunch"
          && r1.aria === "Website Relaunch needs you"
          && r1.badge === "1"
          && r1.botId === r1.replyBotId,
          `cover badge with working+replied must show Website Relaunch: ${JSON.stringify(r1)}`,
        );
        await c1.page.locator(".duo-rail-nav button[aria-label='Team']").click();
        await settled(c1.page);
        await c1.page.locator(".duo-rail-needs").click();
        await settled(c1.page);
        const f1 = await c1.page.evaluate(() => {
          const lead = document.querySelector(".today.home-v2 .home-needs .req-row.lead");
          const firstBtn = lead?.querySelector(".req-actions button");
          const sc = document.querySelector(".page-pane .page-scroll");
          return {
            tab: document.querySelector("#app").getAttribute("data-tab"),
            scrollTop: sc ? sc.scrollTop : -1,
            focused: Boolean(firstBtn && document.activeElement === firstBtn),
            leadName: lead?.querySelector(".req-who")?.textContent?.trim() ?? "",
          };
        });
        ok(
          f1.tab === "home" && f1.scrollTop === 0 && f1.focused && f1.leadName === "Website Relaunch",
          `cover badge tap did not focus Website Relaunch's request button: ${JSON.stringify(f1)}`,
        );
        await c1.ctx.close();

        // Case 2: 2 asks on cover upright -> lead geometry (>= 48pt, full card width), compact "Answer" promotes & focuses, column face resets lead, failure recovery, answering removes lead & promotes next
        const c2 = await openPairedContext(browser, twoAsksSrv, {
          viewport: { width: 466, height: 678 },
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
        });
        await assertHomeV2(c2.page, "466x678 two asks");
        const before = await c2.page.evaluate(async () => {
          const { needsCount } = await import("/web/lib/agents.ts");
          const today = await fetch("/api/today").then((r) => r.json());
          const btn = document.querySelector(".duo-rail-needs");
          const asks = today.needs_you?.asks ?? [];
          const card = document.querySelector(".today.home-v2 .home-needs");
          const cardCs = getComputedStyle(card);
          const cardInnerW = card.getBoundingClientRect().width
            - (parseFloat(cardCs.paddingLeft) || 0)
            - (parseFloat(cardCs.paddingRight) || 0);
          const leadBtns = [...document.querySelectorAll(".home-needs .req-row.lead .req-actions button")].map((b) => {
            const r = b.getBoundingClientRect();
            return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10 };
          });
          const compactBtnText = document.querySelector(".home-needs .req-row.compact .req-compact-btn")?.textContent?.trim() ?? "";
          return {
            needs: needsCount(today),
            headline: document.querySelector(".today.home-v2 h1.home-title")?.textContent?.trim() ?? "",
            firstBot: asks[0]?.bot ?? null,
            firstBotId: asks[0]?.bot_id ?? null,
            secondBot: asks[1]?.bot ?? null,
            secondBotId: asks[1]?.bot_id ?? null,
            aria: btn?.getAttribute("aria-label") ?? null,
            badge: btn?.querySelector(".duo-rail-badge")?.textContent?.trim() ?? null,
            botId: btn?.dataset.bot ?? null,
            cardInnerW: Math.round(cardInnerW * 10) / 10,
            leadBtns,
            compactCount: document.querySelectorAll(".home-needs .req-row.compact").length,
            compactBtnText,
          };
        });
        const stackedLeadOk = before.leadBtns.length >= 2
          && before.leadBtns.every((b) => Math.abs(b.w - before.cardInnerW) <= 4 && b.h >= 47.5)
          && before.leadBtns[1].top >= before.leadBtns[0].bottom - 0.5;
        ok(
          before.needs === 2
          && before.headline === "2 things need you"
          && before.firstBot
          && before.secondBot
          && before.firstBotId !== before.secondBotId
          && before.botId === before.firstBotId
          && before.badge === "2"
          && before.aria === `${before.firstBot} and 1 more need you`
          && stackedLeadOk
          && before.compactCount === 1
          && before.compactBtnText === "Answer",
          `cover 2 asks lead/compact layout invalid: ${JSON.stringify(before)}`,
        );

        // "Answer" on compact 2nd question makes it the lead and puts focus on its first answer
        await c2.page.locator(".home-needs .req-row.compact .req-compact-btn").click();
        await c2.page.waitForFunction((expectedSecond) => {
          const who = document.querySelector(".home-needs .req-row.lead .req-who")?.textContent ?? "";
          return who.includes(expectedSecond);
        }, before.secondBot);
        await settled(c2.page);
        const promoted = await c2.page.evaluate(() => {
          const leadWho = document.querySelector(".home-needs .req-row.lead .req-who")?.textContent?.trim() ?? "";
          const firstAns = document.querySelector(".home-needs .req-row.lead .req-actions button");
          return {
            leadWho,
            focusedFirstAns: Boolean(firstAns && document.activeElement === firstAns),
          };
        });
        ok(
          promoted.leadWho.includes(before.secondBot) && promoted.focusedFirstAns,
          `compact Answer did not promote 2nd request and focus its first answer: ${JSON.stringify(promoted)}`,
        );

        // Tapping the face in the cover column resets the lead back to the first request and focuses its first button
        await c2.page.locator(".duo-rail-needs").click();
        await c2.page.waitForFunction((expectedFirst) => {
          const who = document.querySelector(".home-needs .req-row.lead .req-who")?.textContent ?? "";
          return who.includes(expectedFirst);
        }, before.firstBot);
        await settled(c2.page);
        const resetCheck = await c2.page.evaluate(() => {
          const leadWho = document.querySelector(".home-needs .req-row.lead .req-who")?.textContent?.trim() ?? "";
          const firstAns = document.querySelector(".home-needs .req-row.lead .req-actions button");
          return {
            leadWho,
            focusedFirstAns: Boolean(firstAns && document.activeElement === firstAns),
          };
        });
        ok(
          resetCheck.leadWho.includes(before.firstBot) && resetCheck.focusedFirstAns,
          `tapping column face did not reset lead back to 1st request: ${JSON.stringify(resetCheck)}`,
        );

        // Wait for the 500 ms post-move choice rest (C8.9 rule 3) to end before tapping the answer.
        await c2.page.waitForSelector(".today.home-v2:not(.choices-resting)", { timeout: 2000 });

        // Failure while answering keeps busy/disabled during flight and recovers cleanly
        let failAnswerOnce = true;
        await c2.page.route("**/api/bots/*/messages", async (route) => {
          if (failAnswerOnce && route.request().method() === "POST") {
            failAnswerOnce = false;
            await new Promise((r) => setTimeout(r, 200));
            await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Answer failed" }) });
            return;
          }
          await route.continue();
        });
        const firstLeadBtn = c2.page.locator(".home-needs .req-row.lead .req-actions button").first();
        await firstLeadBtn.click();
        await c2.page.waitForSelector(".home-needs .req-row.lead .req-actions button[aria-busy='true']");
        const duringFlight = await c2.page.evaluate(() => {
          const btns = [...document.querySelectorAll(".home-needs .req-row.lead .req-actions button")];
          return { allDisabled: btns.length >= 2 && btns.every((b) => b.disabled) };
        });
        ok(duringFlight.allDisabled, `sibling choices must be disabled while answering: ${JSON.stringify(duringFlight)}`);
        await c2.page.waitForFunction(() => {
          const btns = [...document.querySelectorAll(".home-needs .req-row.lead .req-actions button")];
          return btns.length >= 2 && btns.every((b) => !b.disabled && !b.hasAttribute("aria-busy"));
        }, null, { timeout: 5000 });
        await c2.page.unroute("**/api/bots/*/messages");

        // Answering from the lead removes it, promotes next request to lead, and lowers headline count
        await firstLeadBtn.click();
        await c2.page.waitForFunction((expectedId) => {
          const btn = document.querySelector(".duo-rail-needs");
          return btn && btn.dataset.bot === expectedId;
        }, before.secondBotId, { timeout: 10000 });
        await settled(c2.page);
        const after = await c2.page.evaluate(async () => {
          const { needsCount } = await import("/web/lib/agents.ts");
          const today = await fetch("/api/today").then((r) => r.json());
          const btn = document.querySelector(".duo-rail-needs");
          return {
            needs: needsCount(today),
            headline: document.querySelector(".today.home-v2 h1.home-title")?.textContent?.trim() ?? "",
            leadName: document.querySelector(".today.home-v2 .home-needs .req-row.lead .req-who")?.textContent?.trim() ?? "",
            aria: btn?.getAttribute("aria-label") ?? null,
            badge: btn?.querySelector(".duo-rail-badge")?.textContent?.trim() ?? null,
            botId: btn?.dataset.bot ?? null,
          };
        });
        const expectedAfterAria = after.needs === 1
          ? `${before.secondBot} needs you`
          : `${before.secondBot} and ${after.needs - 1} more need you`;
        ok(
          after.needs === 1
          && after.headline === "1 thing needs you"
          && after.botId === before.secondBotId
          && after.badge === String(after.needs)
          && after.aria === expectedAfterAria
          && after.leadName.includes(before.secondBot),
          `answering lead did not promote next request and lower headline count: ${JSON.stringify(after)}`,
        );
        await c2.ctx.close();
      } finally {
        await Promise.all([repliedSrv.stop(), twoAsksSrv.stop()]);
      }
    }

    // Open-vertical, open-horizontal, and folded-book with 27 agents -> +N appears, never scrolls, opens team panel
    for (const cfg of [
      {
        name: "open-vertical",
        width: 64,
        opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        seg: null,
      },
      {
        name: "open-horizontal",
        width: 58,
        opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        seg: null,
      },
      {
        name: "folded-book",
        width: 58,
        opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        seg: {
          posture: "folded",
          segments: [
            { left: 0, top: 0, width: 464, height: 620 },
            { left: 487, top: 0, width: 464, height: 620 },
          ],
        },
      },
    ]) {
      const { ctx, page } = await openPairedContext(browser, stressSrv, cfg.opts, cfg.seg);
      if (cfg.name === "open-horizontal") {
        // Navigate to a page so team panel starts closed, proving +N opens it
        await page.goto(`${stressSrv.baseUrl}/${PAGE_HASH}`);
        await page.waitForSelector(".page-body .md-block");
        await settled(page);
      }
      const railInfo = await checkOpenRail(page, cfg.width, `${cfg.name} (27 agents)`);
      ok(
        Boolean(railInfo.moreText && /^\+\d+$/.test(railInfo.moreText))
        && railInfo.hasVaultFace
        && Boolean(railInfo.vaultId)
        && railInfo.countMatchesTotal,
        `${cfg.name} 27-agent vault missing +N overflow or vault face: ${JSON.stringify(railInfo)}`,
      );
      // One tap on the vault's face opens its chat
      await page.locator(`nav.app-rail .ar-face[data-bot="${railInfo.vaultId}"]`).click();
      await page.waitForFunction(() => {
        const app = document.querySelector("#app");
        const title = document.querySelector(".bot-pane .bot-head .name")?.textContent?.trim() ?? "";
        return !app.classList.contains("bot-collapsed") && title.includes("Vault");
      });
      await settled(page);
      const vaultChat = await page.evaluate(() => {
        const bp = document.querySelector(".bot-pane").getBoundingClientRect();
        return {
          title: document.querySelector(".bot-pane .bot-head .name")?.textContent?.trim() ?? "",
          w: Math.round(bp.width),
          h: Math.round(bp.height),
          collapsed: document.querySelector("#app").classList.contains("bot-collapsed"),
        };
      });
      ok(
        !vaultChat.collapsed && vaultChat.w >= 200 && vaultChat.h >= 200 && vaultChat.title.includes("Vault"),
        `${cfg.name} one tap on vault face did not open vault chat: ${JSON.stringify(vaultChat)}`,
      );

      // Close chat where collapsible, open team panel via +N, then tap an agent row -> opens its place and chat
      if (cfg.name === "open-vertical" || cfg.name === "open-horizontal") {
        const closeBtn = page.locator(".bot-head button[aria-label='Close chat']");
        if (await closeBtn.isVisible()) {
          await closeBtn.click();
          await settled(page);
          ok(
            await page.evaluate(() => document.querySelector("#app").classList.contains("bot-collapsed")),
            `${cfg.name} chat should collapse before panel-row check`,
          );
        }
      }
      await page.locator("nav.app-rail .ar-more").click();
      await settled(page);
      const panelVisible = await page.evaluate(() => {
        const app = document.querySelector("#app");
        const r = document.querySelector(".app-rail").getBoundingClientRect();
        return {
          treeOpen: app.classList.contains("panel-peek") || app.classList.contains("duo-inline-tree"),
          width: r.width,
        };
      });
      ok(panelVisible.treeOpen && panelVisible.width >= 180, `${cfg.name} +N did not open team panel: ${JSON.stringify(panelVisible)}`);

      const row = page.locator(".app-rail .agent-row", { hasText: "Finances" }).locator(".agent-main");
      await row.scrollIntoViewIfNeeded();
      await row.click();
      await page.waitForFunction(() => {
        const app = document.querySelector("#app");
        const title = document.querySelector(".bot-pane .bot-head .name")?.textContent?.trim() ?? "";
        return !app.classList.contains("bot-collapsed") && title.includes("Finances");
      }, null, { timeout: 5000 });
      await settled(page);
      const rowChat = await page.evaluate(() => {
        const app = document.querySelector("#app");
        const bp = document.querySelector(".bot-pane").getBoundingClientRect();
        return {
          title: document.querySelector(".bot-pane .bot-head .name")?.textContent?.trim() ?? "",
          w: Math.round(bp.width),
          h: Math.round(bp.height),
          collapsed: app.classList.contains("bot-collapsed"),
          treeOpen: app.classList.contains("tree-open"),
        };
      });
      ok(
        !rowChat.collapsed && !rowChat.treeOpen && rowChat.w >= 200 && rowChat.h >= 200 && rowChat.title.includes("Finances"),
        `${cfg.name} tapping a panel row did not open the agent's chat: ${JSON.stringify(rowChat)}`,
      );
      await ctx.close();
    }
    // Scroll preservation over redraw (100 px on cover strip, 36 px on book right half, plus book left half)
    // and CDP touch drag holding redraws until finger lift within 4 px of no-update drag (C8.9 rules 2 & 4).
    {
      const cdpDrag = async (cdp, x0, y0, x1, y1, steps, stepMs, midFn, beforeLiftFn) => {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t }],
          });
          if (midFn && i === Math.floor(steps / 2)) midFn();
          await new Promise((r) => setTimeout(r, stepMs));
        }
        await new Promise((r) => setTimeout(r, 60));
        const beforeLift = beforeLiftFn ? await beforeLiftFn() : null;
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        return beforeLift;
      };

      // Cover upright team strip (27 agents)
      const stripCtx = await openPairedContext(
        browser,
        stressSrv,
        { viewport: { width: 466, height: 678 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
        { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 },
      );
      try {
        await stripCtx.page.waitForSelector(".today.home-v2 .team-strip .team-face");
        const keep100 = await stripCtx.page.evaluate(async () => {
          const strip = document.querySelector(".team-strip");
          strip.scrollLeft = 100;
          const s = await import("/web/state.ts");
          await s.loadToday();
          s.store.set({ layoutTick: s.store.get().layoutTick + 1 });
          await new Promise((r) => setTimeout(r, 120));
          const after = document.querySelector(".team-strip");
          return { left: after?.scrollLeft ?? -1, sameNode: after === strip };
        });
        ok(
          Math.abs(keep100.left - 100) <= 1 && keep100.sameNode,
          `cover team strip lost scroll or detached on redraw (${JSON.stringify(keep100)})`,
        );

        const cdp = await stripCtx.ctx.newCDPSession(stripCtx.page);
        const sb = await stripCtx.page.locator(".team-strip").boundingBox();
        ok(sb, "team strip bounding box");
        const sy = sb.y + sb.height / 2;
        await stripCtx.page.evaluate(() => { document.querySelector(".team-strip").scrollLeft = 0; });
        await cdpDrag(cdp, sb.x + sb.width - 30, sy, sb.x + 30, sy, 10, 20, null, null);
        await stripCtx.page.waitForTimeout(250);
        const stripBaseline = await stripCtx.page.evaluate(() => document.querySelector(".team-strip").scrollLeft);
        await stripCtx.page.evaluate(() => {
          document.querySelector(".team-strip").scrollLeft = 0;
          window.__stripMuts = 0;
          new MutationObserver(() => { window.__stripMuts++; }).observe(document.querySelector(".team-strip"), { childList: true });
        });
        const stripMutsBeforeLift = await cdpDrag(
          cdp,
          sb.x + sb.width - 30,
          sy,
          sb.x + 30,
          sy,
          10,
          20,
          () => {
            void stripCtx.page.evaluate(() => import("/web/state.ts").then((s) => s.store.set({ layoutTick: s.store.get().layoutTick + 1 })));
          },
          () => stripCtx.page.evaluate(() => window.__stripMuts),
        );
        await stripCtx.page.waitForTimeout(250);
        const stripWithUpdate = await stripCtx.page.evaluate(() => ({
          left: document.querySelector(".team-strip").scrollLeft,
          muts: window.__stripMuts,
        }));
        ok(
          stripMutsBeforeLift === 0 && stripBaseline > 50 && Math.abs(stripWithUpdate.left - stripBaseline) <= 4 && stripWithUpdate.muts >= 1,
          `cover strip CDP drag diverged or redrew while finger down (baseline=${stripBaseline}, beforeLift=${stripMutsBeforeLift}, withUpdate=${JSON.stringify(stripWithUpdate)})`,
        );
      } finally {
        await stripCtx.ctx.close();
      }

      // Folded book right half (and left half) with 27 agents
      const bookCtx = await openPairedContext(
        browser,
        stressSrv,
        { viewport: { width: 951, height: 620 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
        {
          posture: "folded",
          segments: [
            { left: 0, top: 0, width: 464, height: 620 },
            { left: 487, top: 0, width: 464, height: 620 },
          ],
        },
      );
      try {
        // Populate asks and changes so Needs you + Changes sit in the left half and 27-agent Your team sits in the right half.
        await bookCtx.ctx.route("**/api/today*", async (route) => {
          const resp = await route.fetch();
          const data = await resp.json();
          const folderBots = (data.bots ?? []).filter((b) => b.kind !== "vault");
          const now = new Date().toISOString();
          data.needs_you = {
            ...data.needs_you,
            asks: folderBots.slice(0, 4).map((b, idx) => ({
              bot_id: b.id,
              bot: b.name,
              thread_id: `scroll-t-${idx}`,
              message_id: `scroll-m-${idx}`,
              question: `Book scroll question ${idx + 1}: confirm next step?`,
              answers: ["Proceed", "Hold"],
              at: now,
            })),
          };
          data.changes = Array.from({ length: 8 }, (_, idx) => ({
            path: `Projects/Website Relaunch/Scroll${idx}.md`,
            author: folderBots[0]?.id ?? "vault",
            author_name: folderBots[0]?.name ?? "Agent",
            at: now,
          }));
          await route.fulfill({ response: resp, json: data });
        });
        await bookCtx.page.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
        await bookCtx.page.waitForSelector(".home-book-right .team-toggle");
        await bookCtx.page.locator(".home-book-right .team-toggle").click();
        await bookCtx.page.waitForTimeout(100);
        const keepBook = await bookCtx.page.evaluate(async () => {
          const right = document.querySelector(".home-book-right");
          const left = document.querySelector(".page-pane .page-scroll");
          right.scrollTop = 36;
          left.scrollTop = 36;
          const s = await import("/web/state.ts");
          await s.loadToday();
          s.store.set({ layoutTick: s.store.get().layoutTick + 1 });
          await new Promise((r) => setTimeout(r, 120));
          const afterRight = document.querySelector(".home-book-right");
          return {
            rightTop: afterRight?.scrollTop ?? -1,
            sameRight: afterRight === right,
            leftTop: left.scrollTop,
          };
        });
        ok(
          Math.abs(keepBook.rightTop - 36) <= 1 && keepBook.sameRight && Math.abs(keepBook.leftTop - 36) <= 1,
          `book halves lost scroll or detached on redraw (${JSON.stringify(keepBook)})`,
        );

        const cdp = await bookCtx.ctx.newCDPSession(bookCtx.page);
        const rb = await bookCtx.page.locator(".home-book-right").boundingBox();
        ok(rb, "book right half bounding box");
        const rx = rb.x + rb.width / 2;
        await bookCtx.page.evaluate(() => { document.querySelector(".home-book-right").scrollTop = 0; });
        await cdpDrag(cdp, rx, rb.y + rb.height - 80, rx, rb.y + 120, 10, 20, null, null);
        await bookCtx.page.waitForTimeout(250);
        const bookBaseline = await bookCtx.page.evaluate(() => document.querySelector(".home-book-right").scrollTop);
        await bookCtx.page.evaluate(() => {
          document.querySelector(".home-book-right").scrollTop = 0;
          window.__bookMuts = 0;
          new MutationObserver(() => { window.__bookMuts++; }).observe(document.querySelector(".home-book-right"), { childList: true });
        });
        const bookMutsBeforeLift = await cdpDrag(
          cdp,
          rx,
          rb.y + rb.height - 80,
          rx,
          rb.y + 120,
          10,
          20,
          () => {
            void bookCtx.page.evaluate(() => import("/web/state.ts").then((s) => s.store.set({ layoutTick: s.store.get().layoutTick + 1 })));
          },
          () => bookCtx.page.evaluate(() => window.__bookMuts),
        );
        await bookCtx.page.waitForTimeout(250);
        const bookWithUpdate = await bookCtx.page.evaluate(() => ({
          top: document.querySelector(".home-book-right").scrollTop,
          muts: window.__bookMuts,
        }));
        ok(
          bookMutsBeforeLift === 0 && bookBaseline > 50 && Math.abs(bookWithUpdate.top - bookBaseline) <= 4 && bookWithUpdate.muts >= 1,
          `book right half CDP drag diverged or redrew while finger down (baseline=${bookBaseline}, beforeLift=${bookMutsBeforeLift}, withUpdate=${JSON.stringify(bookWithUpdate)})`,
        );
      } finally {
        await bookCtx.ctx.close();
      }
    }
    console.log("  ✔ quiet cover (no waiting face), 27-agent +N overflow, and scroll/drag preservation");
  }

  // 7b. Long choice labels (2x60 chars and 1x200 chars) wrap without truncation or card overflow in every Duo position (C8.9 rule 5)
  {
    const choice60A = "Yes, move the launch date to 12 January and tell the agency!";
    const choice60B = "No, keep the launch date as planned and ask me again Monday!";
    const choice200 = (
      "Yes, move the launch of the redesigned website to the second week of January so the agency has time for mobile QA, the copy review, the final accessibility fixes, and a calm handoff before we ship."
    ).padEnd(200, "!").slice(0, 200);
    const duoPositions = [
      { id: "cover-upright", minH: 48, opts: { viewport: { width: 466, height: 678 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 } },
      { id: "cover-safari", minH: 44, opts: { viewport: { width: 382, height: 618 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: null },
      { id: "cover-sideways", minH: 44, opts: { viewport: { width: 678, height: 466 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: { safe: { top: 0, right: 84, bottom: 21, left: 0 }, standalone: true, angle: 90 } },
      { id: "cover-sideways-safari", minH: 44, opts: { viewport: { width: 594, height: 406 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: null },
      { id: "open-vertical", minH: 44, opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: null },
      { id: "open-horizontal", minH: 44, opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: null, withChat: true },
      { id: "folded-book", minH: 44, opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: { posture: "folded", segments: [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }] } },
      { id: "folded-l", minH: 44, opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, env: { posture: "folded", segments: [{ left: 0, top: 0, width: 669, height: 424 }, { left: 0, top: 444, width: 669, height: 423 }] } },
    ];
    const checkChoiceBoxes = async (page, label, minH) => {
      const res = await page.evaluate((minHeight) => {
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
          if (cs.textOverflow === "ellipsis") issues.push(`ellipsis on "${b.textContent?.slice(0, 20)}"`);
          if (cs.whiteSpace === "nowrap") issues.push(`nowrap on "${b.textContent?.slice(0, 20)}"`);
          if (b.scrollWidth > b.clientWidth + 1) issues.push(`scrollWidth ${b.scrollWidth} > clientWidth ${b.clientWidth}`);
          if (b.scrollHeight > b.clientHeight + 1) issues.push(`scrollHeight ${b.scrollHeight} > clientHeight ${b.clientHeight}`);
          if (r.height < minHeight - 0.5) issues.push(`height ${r.height.toFixed(1)} < ${minHeight}`);
          if (cr && (r.left < cr.left - 0.5 || r.right > cr.right + 0.5)) {
            issues.push(`button [${r.left.toFixed(1)}..${r.right.toFixed(1)}] outside card [${cr.left.toFixed(1)}..${cr.right.toFixed(1)}]`);
          }
        }
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i];
            const b = rects[j];
            if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) {
              issues.push(`choice buttons ${i} and ${j} overlap`);
            }
          }
        }
        const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        if (docOverflow) issues.push(`document overflow ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
        return { count: btns.length, issues };
      }, minH);
      ok(res.count >= 1 && res.issues.length === 0, `${label} long choices check failed: ${JSON.stringify(res)}`);
    };

    for (const pos of duoPositions) {
      const { ctx, page } = await openPairedContext(browser, mainSrv, pos.opts, pos.env);
      let answers = [choice60A, choice60B];
      try {
        await ctx.route("**/api/today*", async (route) => {
          const resp = await route.fetch();
          const data = await resp.json();
          const folderBot = (data.bots ?? []).find((b) => b.kind !== "vault");
          data.needs_you = {
            ...data.needs_you,
            asks: [{
              bot_id: folderBot.id,
              bot: folderBot.name,
              thread_id: "long-choice-t",
              message_id: "long-choice-m",
              question: "How should we handle the website launch timeline?",
              answers,
              at: new Date().toISOString(),
            }],
          };
          await route.fulfill({ response: resp, json: data });
        });
        for (const [caseName, nextAnswers] of [["2x60", [choice60A, choice60B]], ["1x200", [choice200]]]) {
          answers = nextAnswers;
          await page.evaluate(() => import("/web/state.ts").then((s) => s.loadToday()));
          await page.waitForFunction(
            (expected) => document.querySelector('button[data-ask-choice="1"]')?.textContent?.trim() === expected,
            nextAnswers[0],
            { timeout: 5000 },
          );
          await checkChoiceBoxes(page, `${pos.id} (${caseName})`, pos.minH);
          if (pos.withChat) {
            await page.evaluate(async () => {
              const s = await import("/web/state.ts");
              const v = s.store.get().bots.find((b) => b.kind === "vault");
              s.selectBot(v.id);
              s.showChat();
            });
            await page.waitForTimeout(150);
            await checkChoiceBoxes(page, `${pos.id}+chat (${caseName})`, pos.minH);
            await page.evaluate(async () => {
              const s = await import("/web/state.ts");
              s.store.set({ homeChat: false, botCollapsed: true });
            });
            await page.waitForTimeout(100);
          }
        }
      } finally {
        await ctx.close();
      }
    }
    console.log("  ✔ long choice labels (2x60 & 1x200 chars) wrap cleanly in every Duo position");
  }

  // 7c. With reduced motion, the working line is plain text in --working with no background image (cover & book)
  {
    const rmPositions = [
      { id: "cover-safari", openTeam: true, sel: ".tree-pane .agent-row .last.shimmer-text.working", opts: { viewport: { width: 382, height: 618 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: "reduce" }, env: null },
      { id: "open-vertical", openTeam: false, sel: ".home-v2 .home-team .team-line.shimmer-text.working", opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: "reduce" }, env: null },
      { id: "folded-book", openTeam: false, sel: ".home-book-right .home-team .team-line.shimmer-text.working", opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: "reduce" }, env: { posture: "folded", segments: [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }] } },
    ];
    for (const pos of rmPositions) {
      const { ctx, page } = await openPairedContext(browser, mainSrv, pos.opts, pos.env);
      try {
        if (pos.openTeam) {
          await page.locator(".tabbar button", { hasText: "Team" }).click();
          await page.waitForSelector(".tree-pane .agent-row");
        }
        await page.evaluate(async () => {
          const s = await import("/web/state.ts");
          const bots = s.store.get().bots.map((b) => (b.name === "Health" ? { ...b, state: "working" } : b));
          const health = bots.find((b) => b.name === "Health");
          s.store.set({
            bots,
            activity: health ? { ...s.store.get().activity, [health.id]: "Reading Training log.md" } : s.store.get().activity,
          });
        });
        await page.waitForSelector(pos.sel, { timeout: 5000 });
        const rm = await page.evaluate((selector) => {
          const line = document.querySelector(selector);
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
        }, pos.sel);
        ok(
          rm && rm.bgImage === "none" && rm.anim === "none" && rm.color === rm.expected && rm.fill === rm.expected,
          `${pos.id} reduced-motion working line invalid: ${JSON.stringify(rm)}`,
        );
      } finally {
        await ctx.close();
      }
    }
    console.log("  ✔ reduced-motion working line has no background image and uses working colour (cover & book)");
  }

  // 8. Settings switcher + untouched standard Phone (393x852) & Desktop (1440x900)
  {
    const { ctx, page } = await openPairedContext(browser, mainSrv, {
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      isMobile: false,
      hasTouch: false,
    });
    ok((await page.getAttribute("#app", "data-duo-mode")) === "none", "desktop starts in standard none mode");
    ok((await page.getAttribute("#app", "data-duo-rail")) === "none", "desktop starts with rail=none");
    await page.goto(`${baseUrl}/#/settings`);
    await page.waitForSelector(".duo-mode-chips");
    await page.locator(".duo-mode-chips button", { hasText: "Folded · L-Mode" }).click();
    await settled(page);
    ok((await page.getAttribute("#app", "data-duo-mode")) === "folded-l", "Settings switches to folded-l");
    await page.locator(".duo-mode-chips button", { hasText: "Auto" }).click();
    await settled(page);
    ok((await page.getAttribute("#app", "data-duo-mode")) === "none", "Settings restores Auto -> none on desktop");
    await ctx.close();

    const phone = await openPairedContext(browser, mainSrv, {
      viewport: { width: 393, height: 852 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    ok((await phone.page.getAttribute("#app", "data-duo-mode")) === "none", "standard 393x852 iPhone stays in standard none mode");
    ok((await phone.page.getAttribute("#app", "data-duo-rail")) === "none", "standard 393x852 iPhone keeps rail=none");
    await phone.ctx.close();
    console.log("  ✔ Settings switcher + standard phone & desktop regression");
  }

  // 9. Deleted page address, Recently deleted list, and row menu across Duo modes (ADR 0024)
  {
    const delPath = "Projects/Website Relaunch/Launch plan.md";
    const prep = await openPairedContext(browser, mainSrv, {
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      isMobile: false,
      hasTouch: false,
    });
    const delStatus = await prep.page.evaluate(async (p) => {
      const r = await fetch("/api/files/delete", {
        method: "POST",
        headers: { "content-type": "application/json", "x-peers": "1" },
        body: JSON.stringify({ path: p }),
      });
      return r.status;
    }, delPath);
    ok(delStatus === 200, `failed to delete page for Duo deleted checks (${delStatus})`);
    await prep.ctx.close();

    const measureBoxes = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)]
      .filter((el) => el instanceof HTMLElement && el.getClientRects().length > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 32),
          w: Math.round(r.width * 10) / 10,
          h: Math.round(r.height * 10) / 10,
          left: Math.round(r.left * 10) / 10,
          right: Math.round(r.right * 10) / 10,
          top: Math.round(r.top * 10) / 10,
          bottom: Math.round(r.bottom * 10) / 10,
        };
      }), sel);

    const checkNoFold = (boxes, fold, label) => {
      if (!fold) return;
      const crossed = boxes.filter((b) => fold.axis === "x"
        ? (b.left < fold.end - 0.5 && b.right > fold.start + 0.5)
        : (b.top < fold.end - 0.5 && b.bottom > fold.start + 0.5));
      ok(crossed.length === 0, `${label} crossed fold ${JSON.stringify(fold)}: ${JSON.stringify(crossed)}`);
    };

    const duoDeletedModes = [
      {
        name: "closed-portrait",
        opts: { viewport: { width: 466, height: 678 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        env: null,
        fold: null,
      },
      {
        name: "closed-landscape",
        opts: { viewport: { width: 678, height: 466 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        env: null,
        fold: null,
      },
      {
        name: "open-vertical",
        opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        env: null,
        fold: null,
      },
      {
        name: "open-horizontal",
        opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        env: null,
        fold: null,
      },
      {
        name: "folded-book",
        opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        env: {
          posture: "folded",
          segments: [
            { left: 0, top: 0, width: 464, height: 620 },
            { left: 487, top: 0, width: 464, height: 620 },
          ],
        },
        fold: { axis: "x", start: 464, end: 487 },
      },
      {
        name: "folded-l",
        opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
        env: {
          posture: "folded",
          segments: [
            { left: 0, top: 0, width: 669, height: 424 },
            { left: 0, top: 444, width: 669, height: 423 },
          ],
        },
        fold: { axis: "y", start: 424, end: 444 },
      },
    ];

    for (const cfg of duoDeletedModes) {
      const { ctx, page } = await openPairedContext(browser, mainSrv, cfg.opts, cfg.env);
      const vw = cfg.opts.viewport.width;
      const vh = cfg.opts.viewport.height;

      // 1) Deleted page's address
      await page.goto(`${baseUrl}/${PAGE_HASH}`);
      await page.waitForSelector(".deleted-page-card .deleted-page-actions button");
      await settled(page);
      const addrBtns = await measureBoxes(page, ".deleted-page-actions button");
      const addrCard = await measureBoxes(page, ".deleted-page-card");
      ok(
        addrBtns.length === 2 && addrBtns.every((b) => b.w >= 43.95 && b.h >= 43.95),
        `${cfg.name} deleted page buttons must be >=44x44: ${JSON.stringify(addrBtns)}`,
      );
      checkNoFold([...addrCard, ...addrBtns], cfg.fold, `${cfg.name} deleted page`);

      // 2) Navigate to Files view -> "Recently deleted" row
      const row = page.locator(".recently-deleted-row");
      if (!(await row.isVisible().catch(() => false))) {
        if (cfg.name === "closed-portrait") {
          await page.locator(".duo-rail-nav button[aria-label='Files']").click();
        } else if (cfg.name === "closed-landscape") {
          await page.goto(`${baseUrl}/#/today`);
          await page.waitForSelector(".duo-rail-nav button[aria-label='Files'], .tabbar button");
          const filesNav = page.locator(".duo-rail-nav button[aria-label='Files']");
          if (await filesNav.isVisible().catch(() => false)) {
            await filesNav.click();
          } else {
            await page.locator(".tabbar button", { hasText: "Files" }).click();
          }
        } else if (cfg.name === "folded-l") {
          await page.locator(".duo-deck-bar button", { hasText: "Team" }).click();
          await page.waitForSelector(".seg.side-switch button");
          await page.locator(".seg.side-switch button", { hasText: "Files" }).click();
        } else {
          await page.locator("nav.app-rail button[aria-label='Team']").click();
          await page.waitForSelector(".seg.side-switch button");
          await page.locator(".seg.side-switch button", { hasText: "Files" }).click();
        }
        await settled(page);
      }
      await row.waitFor({ state: "visible", timeout: 10000 });
      await settled(page);
      const rowBox = await measureBoxes(page, ".recently-deleted-row");
      ok(
        rowBox.length === 1 && rowBox[0].h >= 43.95 && rowBox[0].w >= 43.95,
        `${cfg.name} Recently deleted row must be >=44px: ${JSON.stringify(rowBox)}`,
      );

      // 3) Open "Recently deleted" list
      await row.click();
      await page.waitForSelector(".deleted-menu .deleted-row");
      await settled(page);
      const listBoxes = await measureBoxes(page, ".deleted-menu");
      const listBtns = await measureBoxes(page, ".deleted-menu button");
      ok(
        listBtns.length >= 3 && listBtns.every((b) => b.w >= 43.95 && b.h >= 43.95),
        `${cfg.name} Recently deleted list buttons must be >=44x44: ${JSON.stringify(listBtns)}`,
      );
      ok(
        listBoxes.every((m) => m.left >= -0.5 && m.right <= vw + 0.5 && m.top >= -0.5 && m.bottom <= vh + 0.5),
        `${cfg.name} Recently deleted menu outside viewport (${vw}x${vh}): ${JSON.stringify(listBoxes)}`,
      );
      checkNoFold(listBoxes, cfg.fold, `${cfg.name} Recently deleted menu`);

      // 4) Open row More menu -> "Delete for good"
      await page.locator(".deleted-menu .deleted-row-more").first().click();
      await page.waitForSelector(".deleted-row-menu button");
      await settled(page);
      const rowMenuBoxes = await measureBoxes(page, ".deleted-row-menu");
      const rowMenuBtns = await measureBoxes(page, ".deleted-row-menu button");
      ok(
        rowMenuBtns.length >= 1 && rowMenuBtns.every((b) => b.w >= 43.95 && b.h >= 43.95),
        `${cfg.name} row menu buttons must be >=44x44: ${JSON.stringify(rowMenuBtns)}`,
      );
      ok(
        rowMenuBoxes.every((m) => m.left >= -0.5 && m.right <= vw + 0.5 && m.top >= -0.5 && m.bottom <= vh + 0.5),
        `${cfg.name} row menu outside viewport (${vw}x${vh}): ${JSON.stringify(rowMenuBoxes)}`,
      );
      checkNoFold(rowMenuBoxes, cfg.fold, `${cfg.name} row menu`);

      await ctx.close();
    }
    console.log("  ✔ deleted page, Recently deleted list and row menu across 6 Duo modes");
  }

  // 14. Command bar opens in place (no horizontal slide or scale jump) on wider ordinary screens (1440 and 1000 px).
  {
    for (const vp of [{ width: 1440, height: 900 }, { width: 1000, height: 800 }]) {
      const { ctx, page } = await openPairedContext(browser, mainSrv, {
        viewport: vp,
        deviceScaleFactor: 2,
        isMobile: false,
        hasTouch: false,
      });
      await settled(page);
      await assertCommandBarOpensInPlace(page, `${vp.width}x${vp.height} ordinary`);
      await ctx.close();
    }
    console.log("  ✔ command bar opens in place at 1440x900 and 1000x800");
  }

  // ------------------------------------------------------------------ L7c: Unified page header, matrix, menus, marking & live-CSS capsule
  {
    const l7cPort = await freePort();
    const l7cSrv = startDemoServer({ port: l7cPort, demoStates: "" });
    const l7cUrl = l7cSrv.baseUrl;
    const l7cVault = l7cSrv.vault;
    const LONG60 = "International Brand Redesign and Content Architecture System";
    ok(LONG60.length === 60, `LONG60 must be 60 chars, got ${LONG60.length}`);

    try {
      await l7cSrv.waitForServer();

      // Seed helper context for API calls (bot IDs, drafts, renames).
      const apiCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const apiPage = await apiCtx.newPage();
      await apiPage.goto(l7cSrv.pairingUrl());
      await apiPage.waitForSelector("#app");
      const l7cCookies = await apiCtx.cookies();

      const { webId, finId } = await apiPage.evaluate(async () => {
        const d = await (await fetch("/api/state")).json();
        return {
          webId: d.bots.find((b) => b.path === "Projects/Website Relaunch")?.id,
          finId: d.bots.find((b) => b.path === "Areas/Finances")?.id,
        };
      });
      ok(Boolean(webId && finId), `L7c resolved bots webId=${webId} finId=${finId}`);

      const WEB_SPACE = "#/p/Projects/Website%20Relaunch/Space/index.html";
      const WEB_NOTE_PATH = "Projects/Website Relaunch/Launch plan.md";
      const WEB_NOTE = `#/p/${encodeURI(WEB_NOTE_PATH)}`;
      const WEB_SOURCES = `#/sources/${encodeURIComponent(webId)}`;
      const FIN_SPACE = "#/p/Areas/Finances/Space/index.html";
      const setBotName = async (botId, name) => {
        await apiPage.evaluate(async ({ id, n }) => {
          const r = await fetch(`/api/bots/${encodeURIComponent(id)}`, {
            method: "PATCH",
            headers: { "content-type": "application/json", "x-peers": "1" },
            body: JSON.stringify({ name: n }),
          });
          if (!r.ok) throw new Error(`rename bot failed: ${r.status}`);
        }, { id: botId, n: name });
      };

      const setDrafts = async (count, path = "Projects/Website Relaunch/Launch plan.md") => {
        await apiPage.evaluate(async ({ p, n }) => {
          const cur = await (await fetch(`/api/annotations?path=${encodeURIComponent(p)}`)).json();
          for (const note of cur.notes ?? []) {
            if (note.status === "draft" || note.status === "unresolved") {
              const delId = note.annotation_id ?? note.id;
              const dr = await fetch(`/api/annotations/${encodeURIComponent(delId)}`, {
                method: "DELETE",
                headers: { "x-peers": "1" },
              });
              if (!dr.ok) throw new Error(`delete draft ${delId} failed: ${dr.status}`);
            }
          }
          for (let i = 1; i <= n; i++) {
            const pr = await fetch("/api/annotations", {
              method: "POST",
              headers: { "content-type": "application/json", "x-peers": "1" },
              body: JSON.stringify({
                path: p,
                client_key: `l7c-draft-${Date.now()}-${i}`,
                tool: "select",
                anchor: { lines: [1, 1], quote: { exact: "Launch" } },
                instruction: `L7c note ${i}`,
              }),
            });
            if (!pr.ok) throw new Error(`create draft failed: ${pr.status}`);
          }
        }, { p: path, n: count });
      };

      const openL7cPos = async (cfg) => {
        const ctx = await browser.newContext(cfg.opts);
        if (cfg.init) {
          await ctx.addInitScript((env) => {
            try {
              if (env.safe) {
                const orig = window.getComputedStyle;
                window.getComputedStyle = function (el, ...rest) {
                  const cs = orig.call(this, el, ...rest);
                  if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
                    const s = env.safe;
                    return new Proxy(cs, {
                      get(target, prop) {
                        if (prop === "paddingTop") return `${s.top}px`;
                        if (prop === "paddingRight") return `${s.right}px`;
                        if (prop === "paddingBottom") return `${s.bottom}px`;
                        if (prop === "paddingLeft") return `${s.left}px`;
                        const v = target[prop];
                        return typeof v === "function" ? v.bind(target) : v;
                      },
                    });
                  }
                  return cs;
                };
              }
              if (env.standalone === true) {
                Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
              }
              if (typeof env.angle === "number") {
                Object.defineProperty(screen, "orientation", {
                  configurable: true,
                  value: { angle: env.angle, type: "portrait-primary", addEventListener() {}, removeEventListener() {} },
                });
              }
              if (env.segments) {
                Object.defineProperty(window, "viewport", { configurable: true, value: { segments: env.segments } });
                Object.defineProperty(navigator, "devicePosture", {
                  configurable: true,
                  value: { type: "folded", addEventListener() {}, removeEventListener() {} },
                });
              }
            } catch { /* ignore */ }
          }, cfg.init);
        }
        await ctx.addCookies(l7cCookies);
        const page = await ctx.newPage();
        await page.goto(`${l7cUrl}/${WEB_SPACE}`);
        await page.waitForSelector(`#app[data-duo-mode="${cfg.mode}"]`);
        await page.waitForSelector("header.page-head .page-head-row");
        return { ctx, page };
      };

      const L7C_POSITIONS = [
        {
          name: "cover-upright",
          mode: "closed-portrait",
          form: "two-row",
          titleH: 44,
          hasMoreInRow: false,
          railW: 84,
          opts: { viewport: { width: 466, height: 678 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 },
        },
        {
          name: "cover-sideways-pwa",
          mode: "closed-landscape",
          form: "one-row",
          titleH: 42,
          hasMoreInRow: true,
          railW: 84,
          opts: { viewport: { width: 678, height: 466 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: { safe: { top: 0, right: 84, bottom: 21, left: 0 }, standalone: true, angle: 90 },
        },
        {
          name: "cover-sideways-safari",
          mode: "closed-landscape",
          form: "one-row",
          titleH: 42,
          hasMoreInRow: true,
          railW: 0,
          opts: { viewport: { width: 594, height: 406 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 90 },
        },
        {
          name: "cover-sideways-safari-538",
          mode: "closed-landscape",
          form: "one-row",
          titleH: 42,
          hasMoreInRow: true,
          railW: 0,
          opts: { viewport: { width: 538, height: 406 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 90 },
        },
        {
          name: "open-vertical",
          mode: "open-vertical",
          form: "two-row",
          titleH: 50,
          hasMoreInRow: true,
          railW: 0,
          opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 0 },
        },
        {
          name: "open-horizontal",
          mode: "open-horizontal",
          form: "two-row",
          titleH: 46,
          hasMoreInRow: true,
          railW: 0,
          opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 90 },
        },
        {
          name: "folded-book",
          mode: "folded-book",
          form: "two-row",
          titleH: 44,
          hasMoreInRow: true,
          railW: 0,
          fold: { axis: "vertical", start: 464, end: 487 },
          opts: { viewport: { width: 951, height: 620 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: {
            safe: { top: 0, right: 0, bottom: 21, left: 0 },
            standalone: false,
            angle: 90,
            segments: [
              { left: 0, top: 0, width: 464, height: 620 },
              { left: 487, top: 0, width: 464, height: 620 },
            ],
          },
        },
        {
          name: "folded-l",
          mode: "folded-l",
          form: "one-row",
          titleH: 42,
          hasMoreInRow: true,
          railW: 0,
          fold: { axis: "horizontal", start: 424, end: 444 },
          opts: { viewport: { width: 669, height: 867 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
          init: {
            safe: { top: 0, right: 0, bottom: 21, left: 0 },
            standalone: false,
            angle: 0,
            segments: [
              { left: 0, top: 0, width: 669, height: 424 },
              { left: 0, top: 444, width: 669, height: 423 },
            ],
          },
        },
      ];

      const inspectHeader = async (page, cfg, expectMore = cfg.hasMoreInRow) => {
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        return page.evaluate(({ form, titleH, wantMore }) => {
          const head = document.querySelector("header.page-head");
          const row = head?.querySelector(":scope > .page-head-row");
          const levelRow = head?.querySelector(":scope > .level-row");
          const segs = [...document.querySelectorAll(".level-seg")];
          const seg = segs[0] ?? null;
          const legacyCount = document.querySelectorAll(".space-subbar, .tree-toggle-inline, .duo-book-nav, .tablet-quick-nav").length;
          const hr = head.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          const sr = seg ? seg.getBoundingClientRect() : null;
          const lrr = levelRow ? levelRow.getBoundingClientRect() : null;
          const expectedTotalH = form === "two-row" && seg ? titleH + 36 : titleH;

          const visibleBox = (el) => {
            if (el.classList.contains("sr-only")) return null;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") return null;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? r : null;
          };
          const inspectRow = () => {
            const boxes = [];
            const collect = (parent) => {
              for (const child of parent.children) {
                if (getComputedStyle(child).display === "contents") collect(child);
                else {
                  const r = visibleBox(child);
                  if (r) boxes.push({ sel: child.className || child.tagName.toLowerCase(), r });
                }
              }
            };
            collect(row);
            let overlap = null;
            for (let i = 0; i < boxes.length; i++) {
              for (let j = i + 1; j < boxes.length; j++) {
                const a = boxes[i].r;
                const b = boxes[j].r;
                if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
                  overlap = `${boxes[i].sel} vs ${boxes[j].sel}`;
                }
              }
            }
            const padding = getComputedStyle(row);
            const left = rr.left + parseFloat(padding.paddingLeft);
            const right = rr.right - parseFloat(padding.paddingRight);
            const inside = (r) => r.left >= left - 0.5 && r.right <= right + 0.5
              && r.top >= rr.top - 0.5 && r.bottom <= rr.bottom + 0.5;
            const actions = row.querySelector(":scope > .page-actions");
            const actionBoxes = [...(actions?.querySelectorAll(".app-head, .app-chips, .app-chip, .app-actions, .tool-pill, button") ?? [])]
              .map(visibleBox).filter(Boolean);
            const fits = !overlap && row.scrollWidth <= row.clientWidth
              && (!actions || actions.scrollWidth <= actions.clientWidth)
              && boxes.every(({ r }) => inside(r)) && actionBoxes.every(inside);
            return { overlap, fits };
          };
          const rowLayout = inspectRow();
          const give = head.dataset.give ?? null;
          let step6Fits = false;
          if (give === "7" && form === "two-row") {
            // Steps 6 and 7 share the same left and right attributes.
            head.dataset.give = "6";
            try { step6Fits = inspectRow().fits; } finally { head.dataset.give = give; }
          }

          const more = row.querySelector('.page-actions > [aria-label="More"]');
          const mr = more && getComputedStyle(more).display !== "none" ? more.getBoundingClientRect() : null;
          const agent = row.querySelector(".page-agent");
          const ar = agent && getComputedStyle(agent).display !== "none" ? agent.getBoundingClientRect() : null;
          const agentCut = Boolean(agent && agent.scrollWidth > agent.clientWidth + 0.5);

          let centerDelta = null;
          let leftGap = null;
          let rightGap = null;
          if (form === "one-row" && sr) {
            centerDelta = Math.round(Math.abs(((sr.left + sr.right) / 2) - ((rr.left + rr.right) / 2)) * 100) / 100;
            const idEl = row.querySelector(":scope > .page-head-id");
            if (idEl) {
              let maxL = -Infinity;
              for (const el of idEl.querySelectorAll("button, .crew, .crumbs-path, .page-agent, .crumbs .current")) {
                if (!(el instanceof HTMLElement)) continue;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0) maxL = Math.max(maxL, r.right);
              }
              if (maxL > -Infinity) leftGap = Math.round((sr.left - maxL) * 10) / 10;
            }
            const actEl = row.querySelector(":scope > .page-actions");
            if (actEl) {
              let minR = Infinity;
              for (const el of actEl.querySelectorAll("button, .app-chip, .tool-seg")) {
                if (!(el instanceof HTMLElement)) continue;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0) minR = Math.min(minR, r.left);
              }
              if (minR < Infinity) rightGap = Math.round((minR - sr.right) * 10) / 10;
            }
          }

          const pane = document.querySelector(".page-pane");
          return {
            headH: Math.round(hr.height * 10) / 10,
            rowH: Math.round(rr.height * 10) / 10,
            levelRowH: lrr ? Math.round(lrr.height * 10) / 10 : null,
            expectedTotalH,
            dataLevelRow: head.dataset.levelRow ?? null,
            give,
            giveLeft: head.dataset.giveLeft ?? null,
            giveRight: head.dataset.giveRight ?? null,
            segCount: segs.length,
            segInLevelRow: Boolean(levelRow && seg && levelRow.contains(seg)),
            segInRow: Boolean(seg && row.contains(seg)),
            legacyCount,
            sidewaysScroll: document.documentElement.scrollWidth > window.innerWidth + 1
              || (pane ? pane.scrollWidth > pane.clientWidth + 1 : false),
            rowOverflows: row.scrollWidth > row.clientWidth + 0.5,
            rowScrollW: row.scrollWidth,
            rowClientW: row.clientWidth,
            overlap: rowLayout.overlap,
            lastUnifiedStepFits: (give !== "6" && give !== "7") || rowLayout.fits,
            step6Fits,
            segInsideHead: Boolean(sr && sr.left >= hr.left - 0.5 && sr.right <= hr.right + 0.5 && sr.top >= hr.top - 0.5 && sr.bottom <= hr.bottom + 0.5),
            moreInsideHead: wantMore
              ? Boolean(mr && mr.left >= hr.left - 0.5 && mr.right <= hr.right + 0.5 && mr.top >= hr.top - 0.5 && mr.bottom <= hr.bottom + 0.5)
              : true,
            agentCut,
            agentW: ar ? Math.round(ar.width * 10) / 10 : null,
            agentHidden: Boolean(agent && !ar),
            centerDelta,
            leftGap,
            rightGap,
            segBox: sr ? { x: Math.round(sr.x), y: Math.round(sr.y), w: Math.round(sr.width), h: Math.round(sr.height) } : null,
            segCountsText: [...(seg?.querySelectorAll(".count") ?? [])].map((c) => c.textContent?.trim()),
            crewVisible: Boolean(row.querySelector(".crew") && getComputedStyle(row.querySelector(".crew")).display !== "none"),
          };
        }, { form: cfg.form, titleH: cfg.titleH, wantMore: expectMore });
      };

      const validGive = new Set(["0", "1a", "1", "2", "3", "4", "5", "6", "7"]);
      const validLeft = new Set(["0", "1a", "1", "4", "5"]);
      const validRight = new Set(["0", "1", "2", "3", "6"]);
      const assertHeaderCell = (m, cfg, label, expectMore = cfg.hasMoreInRow) => {
        ok(m.segCount === 1, `${label}: expected 1 .level-seg, got ${m.segCount}`);
        ok(m.legacyCount === 0, `${label}: found legacy elements (${m.legacyCount})`);
        ok(Math.abs(m.headH - m.expectedTotalH) <= 0.5, `${label}: head height ${m.headH} !== ${m.expectedTotalH} (±0.5)`);
        ok(Math.abs(m.rowH - cfg.titleH) <= 0.5, `${label}: title row height ${m.rowH} !== ${cfg.titleH} (±0.5)`);
        if (m.give === "7") {
          ok(cfg.form === "two-row" && m.segInLevelRow, `${label}: step 7 needs the switch in its own row`);
          ok(m.agentHidden, `${label}: step 7 must hide the agent name`);
          ok(!m.step6Fits, `${label}: step 7 taken even though the row fits at step 6`);
        }
        if (cfg.form === "two-row") {
          ok(
            m.dataLevelRow === "1" && m.segInLevelRow && m.levelRowH !== null && Math.abs(m.levelRowH - 36) <= 0.5,
            `${label}: expected two-row level-row height 36 (±0.5): ${JSON.stringify(m)}`,
          );
          ok(validGive.has(m.give), `${label}: invalid data-give=${m.give}`);
        } else {
          ok(m.dataLevelRow === "0" && m.segInRow && m.levelRowH === null, `${label}: expected one-row switch: ${JSON.stringify(m)}`);
          ok(m.centerDelta !== null && m.centerDelta <= 0.5, `${label}: switch not centred (${m.centerDelta} px)`);
          ok(m.leftGap === null || m.leftGap >= 15.5, `${label}: left gap ${m.leftGap} < 16`);
          ok(m.rightGap === null || m.rightGap >= 15.5, `${label}: right gap ${m.rightGap} < 16`);
          ok(m.segCountsText.length === 0, `${label}: one-row switch must draw no counts (${JSON.stringify(m.segCountsText)})`);
        }
        ok(validLeft.has(m.giveLeft) && validRight.has(m.giveRight), `${label}: invalid steps L=${m.giveLeft} R=${m.giveRight}`);
        ok(!m.sidewaysScroll, `${label}: sideways scroll detected`);
        ok(!m.rowOverflows, `${label}: row overflowed (${m.rowScrollW} > ${m.rowClientW})`);
        ok(m.lastUnifiedStepFits, `${label}: row does not fit at step ${m.give}`);
        ok(!m.overlap, `${label}: overlap ${m.overlap}`);
        ok(m.segInsideHead, `${label}: level switch outside header`);
        ok(m.moreInsideHead, `${label}: More outside header`);
        if (m.agentCut) {
          ok(m.agentW !== null && m.agentW >= 63.5, `${label}: cut agent name ${m.agentW} < 64 px`);
        }
      };

      // Checks 1, 2, 3: Every position on Space/Note/Sources, full matrix (demo + 60-char name, 6 states), tap stability & centering.
      const matrixOverflows = [];
      let matrixCells = 0;

      const { set: setFinFixture, read: readFinState } = financesFixture(l7cVault, finId);
      const setFinState = (kind) => setFinFixture(apiPage, kind);

      // Open one context per position for matrix + level-tap stability checks.
      const posSessions = [];
      for (const cfg of L7C_POSITIONS) {
        posSessions.push({ cfg, ...(await openL7cPos(cfg)) });
      }

      try {
        // Check 1 & 3: tap each level in every position -> switch box pixel-identical; check centering on one-row (incl. Safari 538 pt).
        for (const { cfg, page } of posSessions) {
          await page.goto(`${l7cUrl}/${WEB_SPACE}`);
          await page.waitForSelector(".app-frame");
          await page.waitForSelector("header.page-head .level-seg");
          await settled(page);
          const mSpace = await inspectHeader(page, cfg, cfg.hasMoreInRow);
          assertHeaderCell(mSpace, cfg, `check1 ${cfg.name} space`);
          if (cfg.name !== "cover-sideways-safari-538") {
            ok(mSpace.crewVisible, `check1 ${cfg.name} space needlessly hid character (give=${mSpace.give} L=${mSpace.giveLeft} R=${mSpace.giveRight})`);
          }
          if (cfg.name === "open-vertical") {
            ok(
              mSpace.give === "0" || mSpace.give === "1a" || mSpace.give === "1" || mSpace.give === "2",
              `check1 open-vertical space needlessly collapsed Version/Comment (give=${mSpace.give})`,
            );
          }

          await page.locator('.level-seg button[data-level="notes"]').click();
          await page.waitForSelector(".page-body .md-block");
          await settled(page);
          const mNote = await inspectHeader(page, cfg, cfg.hasMoreInRow);
          assertHeaderCell(mNote, cfg, `check1 ${cfg.name} note`);
          ok(JSON.stringify(mSpace.segBox) === JSON.stringify(mNote.segBox), `check3 ${cfg.name} switch moved space->notes: ${JSON.stringify(mSpace.segBox)} vs ${JSON.stringify(mNote.segBox)}`);

          await page.locator('.level-seg button[data-level="sources"]').click();
          await page.waitForSelector(".sources-view");
          await settled(page);
          const mSrc = await inspectHeader(page, cfg, false);
          assertHeaderCell(mSrc, cfg, `check1 ${cfg.name} sources`, false);
          ok(JSON.stringify(mSpace.segBox) === JSON.stringify(mSrc.segBox), `check3 ${cfg.name} switch moved space->sources: ${JSON.stringify(mSpace.segBox)} vs ${JSON.stringify(mSrc.segBox)}`);

          await page.locator('.level-seg button[data-level="space"]').click();
          await page.waitForSelector(".app-frame");
          await settled(page);
          const mBack = await inspectHeader(page, cfg, cfg.hasMoreInRow);
          ok(JSON.stringify(mSpace.segBox) === JSON.stringify(mBack.segBox), `check3 ${cfg.name} switch moved sources->space: ${JSON.stringify(mSpace.segBox)} vs ${JSON.stringify(mBack.segBox)}`);
        }
        console.log("  ✔ L7c check 1 & 3a: every Duo position form/height, 1 .level-seg, zero legacy, pixel-identical switch across level taps (incl. Safari 538 pt)");

        // Check 2 & 3b: Full matrix (demo names + 60-char name) x 6 states across every position.
        for (const [nameTag, webName, finName] of [
          ["demo", "Website Relaunch", "Finances"],
          ["long60", LONG60, LONG60],
        ]) {
          await setBotName(webId, webName);
          await setBotName(finId, finName);
          await apiPage.waitForTimeout(200);

          // 1) Fresh space
          await setFinState("fresh");
          for (const { cfg, page } of posSessions) {
            await page.goto(`${l7cUrl}/${WEB_SPACE}`);
            await page.waitForSelector(".app-frame");
            if (cfg.mode !== "folded-l" && cfg.mode !== "closed-landscape") {
              await page.waitForSelector("header.page-head .space-state", { state: "attached", timeout: 10000 });
            }
            await settled(page);
            const m = await inspectHeader(page, cfg, cfg.hasMoreInRow);
            matrixCells++;
            if (m.rowOverflows) matrixOverflows.push({ cell: `${cfg.name} fresh-space ${nameTag}`, scrollW: m.rowScrollW, clientW: m.rowClientW });
            assertHeaderCell(m, cfg, `matrix ${cfg.name} fresh-space ${nameTag}`);
          }

          // 2) Stale space (Finances) + check switch stability fresh -> stale -> problems
          const freshFinBoxes = new Map();
          for (const { cfg, page } of posSessions) {
            await page.goto(`${l7cUrl}/${FIN_SPACE}`);
            await page.waitForSelector(".app-frame");
            await settled(page);
            freshFinBoxes.set(cfg.name, (await inspectHeader(page, cfg, cfg.hasMoreInRow)).segBox);
          }

          await setFinState("stale");
          for (const { cfg, page } of posSessions) {
            await page.reload();
            await page.waitForSelector(".app-frame");
            if (cfg.mode !== "folded-l") {
              await page.waitForSelector("header.page-head .space-state.stale", { timeout: 10000 });
            } else {
              await page.waitForSelector(".duo-deck-bar .space-state.stale", { timeout: 10000 });
            }
            await settled(page);
            const m = await inspectHeader(page, cfg, cfg.hasMoreInRow);
            matrixCells++;
            if (m.rowOverflows) matrixOverflows.push({ cell: `${cfg.name} stale-space ${nameTag}`, scrollW: m.rowScrollW, clientW: m.rowClientW });
            assertHeaderCell(m, cfg, `matrix ${cfg.name} stale-space ${nameTag}`);
            ok(JSON.stringify(m.segBox) === JSON.stringify(freshFinBoxes.get(cfg.name)), `check3 ${cfg.name} switch moved on stale (${nameTag})`);
          }

          // 3) Problems space (Finances)
          await setFinState("problems");
          for (const { cfg, page } of posSessions) {
            await page.reload();
            await page.waitForSelector(".app-frame");
            if (cfg.mode !== "folded-l") {
              await page.waitForSelector("header.page-head .space-state.problems", { timeout: 10000 });
            } else {
              await page.waitForSelector(".duo-deck-bar .space-state.problems", { timeout: 10000 });
            }
            await settled(page);
            const m = await inspectHeader(page, cfg, cfg.hasMoreInRow);
            matrixCells++;
            if (m.rowOverflows) matrixOverflows.push({ cell: `${cfg.name} problems-space ${nameTag}`, scrollW: m.rowScrollW, clientW: m.rowClientW });
            assertHeaderCell(m, cfg, `matrix ${cfg.name} problems-space ${nameTag}`);
            ok(JSON.stringify(m.segBox) === JSON.stringify(freshFinBoxes.get(cfg.name)), `check3 ${cfg.name} switch moved on problems (${nameTag})`);
          }
          await setFinState("fresh");

          // 4) Note (0 drafts)
          await setDrafts(0);
          const zeroDraftBoxes = new Map();
          for (const { cfg, page } of posSessions) {
            await page.goto(`${l7cUrl}/${WEB_NOTE}`);
            await page.waitForSelector(".page-body .md-block");
            await settled(page);
            const m = await inspectHeader(page, cfg, cfg.hasMoreInRow);
            matrixCells++;
            zeroDraftBoxes.set(cfg.name, m.segBox);
            if (m.rowOverflows) matrixOverflows.push({ cell: `${cfg.name} note ${nameTag}`, scrollW: m.rowScrollW, clientW: m.rowClientW });
            assertHeaderCell(m, cfg, `matrix ${cfg.name} note ${nameTag}`);
          }

          // 5) Note with 12 drafts waiting + switch stability when notes drafted & cleared
          await setDrafts(12);
          for (const { cfg, page } of posSessions) {
            await page.reload();
            await page.waitForSelector(".page-body .md-block");
            if (cfg.mode === "open-vertical" || cfg.mode === "open-horizontal" || cfg.mode === "folded-book") {
              await page.waitForSelector("header.page-head .tool-pill .send", { timeout: 10000 });
            }
            await settled(page);
            const m = await inspectHeader(page, cfg, cfg.hasMoreInRow);
            matrixCells++;
            if (m.rowOverflows) matrixOverflows.push({ cell: `${cfg.name} note-12-drafts ${nameTag}`, scrollW: m.rowScrollW, clientW: m.rowClientW });
            assertHeaderCell(m, cfg, `matrix ${cfg.name} note-12-drafts ${nameTag}`);
            ok(JSON.stringify(m.segBox) === JSON.stringify(zeroDraftBoxes.get(cfg.name)), `check3 ${cfg.name} switch moved on 12 drafts (${nameTag})`);
          }
          await setDrafts(0);

          // 6) Sources list
          for (const { cfg, page } of posSessions) {
            await page.goto(`${l7cUrl}/${WEB_SOURCES}`);
            await page.waitForSelector(".sources-view");
            await settled(page);
            const m = await inspectHeader(page, cfg, false);
            matrixCells++;
            if (m.rowOverflows) matrixOverflows.push({ cell: `${cfg.name} sources ${nameTag}`, scrollW: m.rowScrollW, clientW: m.rowClientW });
            assertHeaderCell(m, cfg, `matrix ${cfg.name} sources ${nameTag}`, false);
          }
        }
        await setBotName(webId, "Website Relaunch");
        await setBotName(finId, "Finances");
        console.log(`  ✔ L7c check 2 & 3b: matrix passed (${matrixCells} cells, overflows=${matrixOverflows.length})`);

        // Check 4: Open sideways two rows with & without chat pane + focus kept; Cover sideways short form + menu inside content + full reader name.
        {
          const oh = posSessions.find((x) => x.cfg.name === "open-horizontal").page;
          await oh.goto(`${l7cUrl}/${WEB_NOTE}`);
          await oh.waitForSelector(".page-body .md-block");
          await settled(oh);
          // Focus the Notes tab in the level switch, then close and reopen the chat pane via keyboard (Cmd+Shift+\)
          await oh.locator('header.page-head .level-seg button[data-level="notes"]').focus();
          const beforeChatToggle = await oh.evaluate(() => ({
            levelRow: document.querySelector("header.page-head")?.dataset.levelRow,
            botCollapsed: document.getElementById("app")?.classList.contains("bot-collapsed"),
            focusedLevel: document.activeElement?.dataset?.level ?? null,
          }));
          await oh.keyboard.press(process.platform === "darwin" ? "Meta+Shift+Backslash" : "Control+Shift+Backslash");
          await settled(oh);
          const afterToggle1 = await oh.evaluate(() => ({
            levelRow: document.querySelector("header.page-head")?.dataset.levelRow,
            headH: document.querySelector("header.page-head")?.getBoundingClientRect().height,
            rowH: document.querySelector("header.page-head > .page-head-row")?.getBoundingClientRect().height,
            levelRowH: document.querySelector("header.page-head > .level-row")?.getBoundingClientRect().height,
            botCollapsed: document.getElementById("app")?.classList.contains("bot-collapsed"),
            focusedLevel: document.activeElement?.dataset?.level ?? null,
          }));
          ok(
            afterToggle1.botCollapsed !== beforeChatToggle.botCollapsed
            && afterToggle1.levelRow === "1"
            && Math.abs(afterToggle1.rowH - 46) <= 0.5
            && Math.abs(afterToggle1.levelRowH - 36) <= 0.5
            && Math.abs(afterToggle1.headH - 82) <= 0.5
            && afterToggle1.focusedLevel === "notes",
            `check4 open-horizontal toggle 1 failed: ${JSON.stringify({ beforeChatToggle, afterToggle1 })}`,
          );
          await oh.keyboard.press(process.platform === "darwin" ? "Meta+Shift+Backslash" : "Control+Shift+Backslash");
          await settled(oh);
          const afterToggle2 = await oh.evaluate(() => ({
            levelRow: document.querySelector("header.page-head")?.dataset.levelRow,
            headH: document.querySelector("header.page-head")?.getBoundingClientRect().height,
            rowH: document.querySelector("header.page-head > .page-head-row")?.getBoundingClientRect().height,
            levelRowH: document.querySelector("header.page-head > .level-row")?.getBoundingClientRect().height,
            botCollapsed: document.getElementById("app")?.classList.contains("bot-collapsed"),
            focusedLevel: document.activeElement?.dataset?.level ?? null,
          }));
          ok(
            afterToggle2.botCollapsed === beforeChatToggle.botCollapsed
            && afterToggle2.levelRow === "1"
            && Math.abs(afterToggle2.rowH - 46) <= 0.5
            && Math.abs(afterToggle2.levelRowH - 36) <= 0.5
            && Math.abs(afterToggle2.headH - 82) <= 0.5
            && afterToggle2.focusedLevel === "notes",
            `check4 open-horizontal toggle 2 failed: ${JSON.stringify(afterToggle2)}`,
          );

          // Cover sideways short form on fresh (none), stale (short + menu + reader name), problems (short + menu + reader name + status).
          const cs = posSessions.find((x) => x.cfg.name === "cover-sideways-pwa").page;
          await setFinState("fresh");
          await cs.goto(`${l7cUrl}/${FIN_SPACE}`);
          await cs.waitForSelector(".app-frame");
          await settled(cs);
          const freshShortCount = await cs.locator("header.page-head .space-state").count();
          ok(freshShortCount === 0, `cover-sideways fresh space must draw no .space-state, got ${freshShortCount}`);

          await setFinState("stale");
          await cs.reload();
          await cs.waitForSelector("header.page-head button.space-state.stale.short", { timeout: 10000 });
          const staleShortInfo = await cs.evaluate(() => {
            const btn = document.querySelector("header.page-head button.space-state.stale.short");
            const badge = btn?.querySelector(".space-state-badge");
            return {
              ariaLabel: btn?.getAttribute("aria-label") ?? "",
              badgeHidden: badge?.getAttribute("aria-hidden") ?? "",
              badgeText: badge?.textContent?.trim() ?? "",
            };
          });
          ok(
            /\d+ cards? to update/.test(staleShortInfo.ariaLabel) && staleShortInfo.badgeHidden === "true" && /^\d+$/.test(staleShortInfo.badgeText),
            `cover-sideways stale short form invalid: ${JSON.stringify(staleShortInfo)}`,
          );
          await cs.locator("header.page-head button.space-state.stale.short").click();
          await cs.waitForSelector(".menu[role='menu']");
          const staleMenuBox = await cs.evaluate(() => {
            const m = document.querySelector(".menu[role='menu']");
            const r = m.getBoundingClientRect();
            return { left: r.left, right: r.right, text: m.textContent ?? "" };
          });
          ok(
            staleMenuBox.left >= 8 && staleMenuBox.right <= 678 - 84 && staleMenuBox.text.includes("Ask Finances to update"),
            `cover-sideways stale menu invalid: ${JSON.stringify(staleMenuBox)}`,
          );
          await cs.keyboard.press("Escape");

          await setFinState("problems");
          await cs.reload();
          await cs.waitForSelector("header.page-head button.space-state.problems.short", { timeout: 10000 });
          const probShortInfo = await cs.evaluate(() => {
            const btn = document.querySelector("header.page-head button.space-state.problems.short");
            const live = document.querySelector("header.page-head .space-state-live[role='status']");
            return {
              ariaLabel: btn?.getAttribute("aria-label") ?? "",
              liveText: live?.textContent?.trim() ?? "",
            };
          });
          ok(
            /\d+ problems?/.test(probShortInfo.ariaLabel) && /\d+ problems?/.test(probShortInfo.liveText),
            `cover-sideways problems short form invalid: ${JSON.stringify(probShortInfo)}`,
          );
          await cs.locator("header.page-head button.space-state.problems.short").click();
          await cs.waitForSelector(".menu[role='menu']");
          const probMenuBox = await cs.evaluate(() => {
            const r = document.querySelector(".menu[role='menu']").getBoundingClientRect();
            return { left: r.left, right: r.right };
          });
          ok(probMenuBox.left >= 8 && probMenuBox.right <= 678 - 84, `cover-sideways problems menu under column: ${JSON.stringify(probMenuBox)}`);
          await cs.keyboard.press("Escape");
        }
        console.log("  ✔ L7c check 4: open-horizontal two-row & focus preservation + cover-sideways short space state");

        // Check 5: Cover upright — no Version N / Comment in title row, More holds both above page ops, state menu inside content area.
        {
          await setFinState("stale");
          const cu = posSessions.find((x) => x.cfg.name === "cover-upright").page;
          await cu.goto(`${l7cUrl}/${FIN_SPACE}`);
          await cu.waitForSelector("header.page-head button.space-state.stale", { timeout: 10000 });
          await settled(cu);
          const cuHead = await cu.evaluate(() => ({
            hasVer: Boolean(document.querySelector("header.page-head .space-ver-btn")),
            hasComment: Boolean(document.querySelector("header.page-head .comment-btn")),
            hasMore: Boolean(document.querySelector('header.page-head [aria-label="More"]')),
          }));
          ok(!cuHead.hasVer && !cuHead.hasComment && !cuHead.hasMore, `check5 cover-upright title row has forbidden controls: ${JSON.stringify(cuHead)}`);

          await cu.locator("header.page-head button.space-state.stale").click();
          await cu.waitForSelector(".menu[role='menu']");
          const stateMenuR = await cu.evaluate(() => document.querySelector(".menu[role='menu']").getBoundingClientRect());
          ok(stateMenuR.left >= 7 && stateMenuR.right <= 466 - 84, `check5 cover-upright state menu went under column: ${JSON.stringify(stateMenuR)}`);
          await cu.keyboard.press("Escape");

          await cu.locator('.duo-rail-actions button[aria-label="More"]').click();
          await cu.waitForSelector(".menu[role='menu']");
          const moreInfo = await cu.evaluate(() => {
            const m = document.querySelector(".menu[role='menu']");
            const r = m.getBoundingClientRect();
            const labels = [...m.querySelectorAll("button[role='menuitem']")].map((b) => b.textContent?.trim() ?? "");
            return { left: r.left, right: r.right, labels };
          });
          const verIdx = moreInfo.labels.findIndex((l) => /^Version \d+$/.test(l));
          const comIdx = moreInfo.labels.findIndex((l) => l.startsWith("Comment"));
          const permIdx = moreInfo.labels.findIndex((l) => l.startsWith("Permissions"));
          ok(
            moreInfo.right <= 466 - 84 && verIdx >= 0 && comIdx > verIdx && (permIdx < 0 || comIdx < permIdx),
            `check5 cover-upright More menu invalid: ${JSON.stringify(moreInfo)}`,
          );
          await cu.keyboard.press("Escape");
        }
        console.log("  ✔ L7c check 5: cover-upright title row, More items (Version N + Comment), and content-bounded state menu");

        // Check 6: Menus containment & scrolling on laptop (header More above fold & scrolls; deck menus in bottom half) and book (left half).
        {
          await setFinState("stale");
          const fl = posSessions.find((x) => x.cfg.name === "folded-l").page;
          await fl.goto(`${l7cUrl}/${FIN_SPACE}`);
          await fl.waitForSelector(".duo-deck-bar .space-state.stale", { timeout: 10000 }).catch(async (cause) => {
            const last = await readFinState(apiPage, 1000).catch((error) => ({ error: error.message }));
            throw new Error(`check6 folded laptop did not show the Finances stale badge after 10000 ms (last server response ${JSON.stringify(last)})`, { cause });
          });
          await settled(fl);
          // Header More menu (tall space menu with every item) must end above fold (424) and scroll inside itself.
          await fl.locator('header.page-head [aria-label="More"]').click();
          await fl.waitForSelector(".menu[role='menu']");
          await settled(fl);
          const lMore = await fl.evaluate(() => {
            const m = document.querySelector(".menu[role='menu']");
            const r = m.getBoundingClientRect();
            const cs = getComputedStyle(m);
            return { top: r.top, bottom: r.bottom, scrollH: m.scrollHeight, clientH: m.clientHeight, ovY: cs.overflowY };
          });
          ok(
            lMore.top >= 7 && lMore.bottom <= 424 - 7 && (lMore.ovY === "auto" || lMore.ovY === "scroll"),
            `check6 laptop header More crossed fold or not scrollable: ${JSON.stringify(lMore)}`,
          );
          await assertNoFoldCrossing(fl, "horizontal", 424, 444, "L7c laptop header More open");
          await fl.keyboard.press("Escape");

          // Short-top laptop (951x669, top half 324 pt) & 669x867 tall 10-item More menu (note + draft):
          // menu exceeds the top half, caps at half less 8 pt each end, and scrolls inside itself (scrollH > clientH).
          await setDrafts(1);
          await fl.goto(`${l7cUrl}/${WEB_NOTE}`);
          await fl.waitForSelector(".page-body .md-block", { timeout: 10000 });
          await settled(fl);
          await fl.locator('header.page-head [aria-label="More"]').click();
          await fl.waitForSelector(".menu[role='menu']");
          await settled(fl);
          const tallMore = await fl.evaluate(() => {
            const m = document.querySelector(".menu[role='menu']");
            const r = m.getBoundingClientRect();
            const cs = getComputedStyle(m);
            return { top: r.top, bottom: r.bottom, scrollH: m.scrollHeight, clientH: m.clientHeight, ovY: cs.overflowY };
          });
          ok(
            tallMore.top >= 7 && tallMore.bottom <= 424 - 7 && tallMore.scrollH > tallMore.clientH && (tallMore.ovY === "auto" || tallMore.ovY === "scroll"),
            `check6 laptop tall More must cap above fold and scroll internally: ${JSON.stringify(tallMore)}`,
          );
          await assertNoFoldCrossing(fl, "horizontal", 424, 444, "L7c laptop tall More open");
          await fl.keyboard.press("Escape");
          await setDrafts(0);
          await fl.goto(`${l7cUrl}/${FIN_SPACE}`);
          await fl.waitForSelector(".duo-deck-bar .space-state.stale", { timeout: 10000 });
          await settled(fl);

          // Deck state menu stays in bottom half (>= 444).
          await fl.locator(".duo-deck-bar .space-state.stale").click();
          await fl.waitForSelector(".menu[role='menu']");
          await settled(fl);
          const deckStateR = await fl.evaluate(() => document.querySelector(".menu[role='menu']").getBoundingClientRect());
          ok(deckStateR.top >= 444 && deckStateR.bottom <= 867, `check6 laptop deck state menu left bottom half: ${JSON.stringify(deckStateR)}`);
          await assertNoFoldCrossing(fl, "horizontal", 424, 444, "L7c laptop deck state menu open");
          await fl.keyboard.press("Escape");

          // Deck Version menu stays in bottom half (>= 444).
          await fl.locator(".duo-deck-bar .space-ver-btn").click();
          await fl.waitForSelector(".space-ver-menu");
          await settled(fl);
          const deckVerR = await fl.evaluate(() => document.querySelector(".space-ver-menu").getBoundingClientRect());
          ok(deckVerR.top >= 444 && deckVerR.bottom <= 867, `check6 laptop deck version menu left bottom half: ${JSON.stringify(deckVerR)}`);
          await assertNoFoldCrossing(fl, "horizontal", 424, 444, "L7c laptop deck version menu open");
          await fl.keyboard.press("Escape");

          // Folded book: every header menu (state, version, More) stays in left half (<= 464).
          const fb = posSessions.find((x) => x.cfg.name === "folded-book").page;
          await fb.goto(`${l7cUrl}/${FIN_SPACE}`);
          await fb.waitForSelector("header.page-head .space-state.stale", { timeout: 10000 });
          await settled(fb);
          for (const [label, sel, menuSel] of [
            ["state", "header.page-head .space-state.stale", ".menu[role='menu']"],
            ["version", "header.page-head .space-ver-btn", ".space-ver-menu"],
            ["more", 'header.page-head [aria-label="More"]', ".menu[role='menu']"],
          ]) {
            await fb.locator(sel).click();
            await fb.waitForSelector(menuSel);
            await settled(fb);
            const r = await fb.evaluate((s) => document.querySelector(s).getBoundingClientRect(), menuSel);
            ok(r.left >= 7 && r.right <= 464, `check6 book ${label} menu crossed fold: ${JSON.stringify(r)}`);
            await assertNoFoldCrossing(fb, "vertical", 464, 487, `L7c book ${label} menu open`);
            await fb.keyboard.press("Escape");
          }

          // Check 6b: Outside the Duo (1440x900 and 1000x800), More, state, Versions, History and chat More
          // open at their exact pre-L7c (ae26439) boxes (LAYOUT.md C13.4).
          const ORD_MENU_EXPECTED = [
            {
              vp: { width: 1440, height: 900 },
              state: { l: 1158, t: 40, r: 1380, b: 90 },
              versions: { l: 1079, t: 60, r: 1439, b: 115, belowBtn4: true },
              moreSpace: { l: 1201, t: 40, r: 1436, b: 300 },
              moreNote: { l: 1184, t: 40, r: 1438, b: 396 },
              history: { l: 1067, t: 62, r: 1427, b: 161, belowBtn4: true },
              chatMore: { l: 1191, t: 41, r: 1437, b: 365 },
            },
            {
              vp: { width: 1000, height: 800 },
              state: { l: 562, t: 40, r: 784, b: 90 },
              versions: { l: 639, t: 60, r: 999, b: 115, belowBtn4: true },
              moreSpace: { l: 761, t: 40, r: 996, b: 300 },
              moreNote: { l: 744, t: 40, r: 998, b: 396 },
              history: { l: 627, t: 62, r: 987, b: 161, belowBtn4: true },
              chatMore: { l: 751, t: 41, r: 997, b: 365 },
            },
          ];
          const assertMenuBox = (label, got, exp, btn) => {
            ok(
              Boolean(got)
              && Math.abs(got.l - exp.l) <= 1
              && Math.abs(got.t - exp.t) <= 1
              && Math.abs(got.r - exp.r) <= 1
              && Math.abs(got.b - exp.b) <= 1,
              `check6b ordinary menu ${label} moved: got ${JSON.stringify(got)}, expected ${JSON.stringify(exp)}`,
            );
            if (exp.belowBtn4 && btn) {
              ok(
                Math.abs(got.t - (btn.b + 4)) <= 1,
                `check6b ordinary menu ${label} must open 4 px below button bottom (${btn.b + 4}), got top=${got.t}`,
              );
            }
          };
          for (const spec of ORD_MENU_EXPECTED) {
            const oCtx = await browser.newContext({
              viewport: spec.vp,
              deviceScaleFactor: 1,
              isMobile: false,
              hasTouch: false,
              reducedMotion: "reduce",
              serviceWorkers: "block",
            });
            await oCtx.addCookies(l7cCookies);
            const op = await oCtx.newPage();
            try {
              const boxOf = (sel) => op.evaluate((s) => {
                const el = document.querySelector(s);
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) };
              }, sel);
              await op.goto(`${l7cUrl}/${FIN_SPACE}`);
              await op.waitForSelector("header.page-head .space-state.stale", { timeout: 10000 });
              await settled(op);

              const stateBtn = await boxOf("header.page-head .space-state.stale");
              await op.locator("header.page-head .space-state.stale").click();
              await op.waitForSelector(".menu[role='menu']");
              await settled(op);
              assertMenuBox(`${spec.vp.width} state`, await boxOf(".menu[role='menu']"), spec.state, stateBtn);
              await op.keyboard.press("Escape");

              const verBtn = await boxOf("header.page-head .space-ver-btn");
              await op.locator("header.page-head .space-ver-btn").click();
              await op.waitForSelector(".space-ver-menu");
              await settled(op);
              assertMenuBox(`${spec.vp.width} versions`, await boxOf(".space-ver-menu"), spec.versions, verBtn);
              await op.keyboard.press("Escape");

              const moreSpaceBtn = await boxOf('header.page-head [aria-label="More"]');
              await op.locator('header.page-head [aria-label="More"]').click();
              await op.waitForSelector(".menu[role='menu']");
              await settled(op);
              assertMenuBox(`${spec.vp.width} More(space)`, await boxOf(".menu[role='menu']"), spec.moreSpace, moreSpaceBtn);
              await op.keyboard.press("Escape");

              await op.goto(`${l7cUrl}/${WEB_NOTE}`);
              await op.waitForSelector(".page-body .md-block", { timeout: 10000 });
              await settled(op);

              const moreNoteBtn = await boxOf('header.page-head [aria-label="More"]');
              await op.locator('header.page-head [aria-label="More"]').click();
              await op.waitForSelector(".menu[role='menu']");
              await settled(op);
              assertMenuBox(`${spec.vp.width} More(note)`, await boxOf(".menu[role='menu']"), spec.moreNote, moreNoteBtn);

              await op.locator('.menu [role="menuitem"]', { hasText: /^History$/ }).click();
              await op.waitForSelector(".page-ver-menu");
              await settled(op);
              assertMenuBox(`${spec.vp.width} History`, await boxOf(".page-ver-menu"), spec.history, moreNoteBtn);
              await op.keyboard.press("Escape");

              await op.locator(".companion-dock").click();
              await op.waitForSelector('#app.companion-open .bot-pane .bot-head [aria-label="More"]');
              await settled(op);
              const chatMoreBtn = await boxOf('.bot-pane .bot-head [aria-label="More"]');
              await op.locator('.bot-pane .bot-head [aria-label="More"]').click();
              await op.waitForSelector(".menu[role='menu']");
              await settled(op);
              assertMenuBox(`${spec.vp.width} chat More`, await boxOf(".menu[role='menu']"), spec.chatMore, chatMoreBtn);
              await op.keyboard.press("Escape");
            } finally {
              await oCtx.close();
            }
          }

          await setFinState("fresh");
        }
        console.log("  ✔ L7c check 6: laptop & book header/deck menus contained in area, scrolling internally, zero fold crossings; ordinary menus at ae26439 boxes");

        // Check 7 & 8: Safari side-column marking hides capsule (<526 pt), Stop commenting restores it; installed unchanged; capsule follows live CSS.
        {
          await setDrafts(1);
          const safCol = await openL7cPos({
            name: "safari-side-col",
            mode: "closed-portrait",
            opts: { viewport: { width: 466, height: 678 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
            init: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: false, angle: 0 },
          });
          try {
            const p = safCol.page;
            await p.goto(`${l7cUrl}/${WEB_NOTE}`);
            await p.waitForSelector(".page-body .md-block");
            await settled(p);
            await p.locator('.duo-rail-actions button[aria-label="More"]').click();
            await p.waitForSelector(".menu[role='menu']");
            await p.locator(".menu[role='menu'] .comment-btn").click();
            await p.waitForSelector('.duo-rail-actions button[aria-label="Stop commenting"]');
            await settled(p);
            const safMark = await p.evaluate(() => {
              const nav = document.querySelector(".duo-rail-nav");
              const btns = [...document.querySelectorAll(".tabbar .duo-rail-actions button")];
              const maxBottom = btns.length ? Math.max(...btns.map((b) => b.getBoundingClientRect().bottom)) : 0;
              return { hasCapsule: Boolean(nav), actionCount: btns.length, maxBottom };
            });
            ok(
              !safMark.hasCapsule && safMark.actionCount === 7 && safMark.maxBottom <= 526,
              `check7 Safari side-column marking must omit capsule & stay <=526: ${JSON.stringify(safMark)}`,
            );
            await p.locator('.duo-rail-actions button[aria-label="Stop commenting"]').click();
            await p.waitForSelector(".duo-rail-nav");
            const safRestored = await p.evaluate(() => {
              const nav = document.querySelector(".duo-rail-nav");
              const r = nav.getBoundingClientRect();
              return { places: nav.querySelectorAll("button").length, bottom: r.bottom };
            });
            ok(
              safRestored.places === 2 && safRestored.bottom <= 526
                && await p.locator('.duo-rail-actions button[aria-label^="Send 1 comment"]').isVisible(),
              `check7 Safari Stop commenting must restore a two-place capsule with the waiting tray <=526: ${JSON.stringify(safRestored)}`,
            );
          } finally {
            await safCol.ctx.close();
          }

          // Installed cover upright with a waiting tray keeps two places. Check 8 changes their height.
          const cu = posSessions.find((x) => x.cfg.name === "cover-upright").page;
          await cu.goto(`${l7cUrl}/${WEB_NOTE}`);
          await cu.waitForSelector(".page-body .md-block");
          await settled(cu);
          await cu.locator('.duo-rail-actions button[aria-label="More"]').click();
          await cu.waitForSelector(".menu[role='menu']");
          await cu.locator(".menu[role='menu'] .comment-btn").click();
          await cu.waitForSelector('.duo-rail-actions button[aria-label="Stop commenting"]');
          await settled(cu);
          const instMark = await cu.evaluate(() => ({
            places: document.querySelectorAll(".duo-rail-nav button").length,
            bottom: document.querySelector(".duo-rail-nav")?.getBoundingClientRect().bottom ?? 999,
          }));
          ok(instMark.places === 2 && instMark.bottom <= 638, `check7 installed commenting expected 2 capsule places <=638: ${JSON.stringify(instMark)}`);
          await cu.locator('.duo-rail-actions button[aria-label="Stop commenting"]').click();
          await cu.waitForSelector('.duo-rail-actions button[aria-label="More"]');

          // Check 8: serve duo.css with a taller .duo-rail-nav button (110 px) in a fresh context (SW blocked so route intercepts CSS)
          // and confirm the rendered capsule count follows duo.css at run time!
          const cssProbe = await openL7cPos({
            name: "css-probe",
            mode: "closed-portrait",
            opts: { viewport: { width: 466, height: 678 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: "block" },
            init: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 },
          });
          try {
            const cp = cssProbe.page;
            await cp.goto(`${l7cUrl}/${WEB_NOTE}`);
            await cp.waitForSelector(".duo-rail-nav button");
            await settled(cp);
            const placesBefore = await cp.locator(".duo-rail-nav button").count();
            await cp.route("**/web/styles/duo.css*", async (route) => {
              const resp = await route.fetch();
              const css = await resp.text();
              await route.fulfill({
                response: resp,
                headers: { ...resp.headers(), "cache-control": "no-store" },
                body: `${css}\n.app .tabbar .duo-rail-nav button { height: 110px; min-height: 110px; max-height: 110px; }\n`,
              });
            });
            await cp.reload({ waitUntil: "domcontentloaded" });
            await cp.waitForSelector(".duo-rail-nav button");
            await settled(cp);
            const afterInfo = await cp.evaluate(() => {
              const btns = [...document.querySelectorAll(".duo-rail-nav button")];
              return { count: btns.length, btnH: btns[0] ? Math.round(btns[0].getBoundingClientRect().height) : 0 };
            });
            ok(
              afterInfo.btnH === 110 && afterInfo.count < placesBefore,
              `check8 capsule count did not follow duo.css (before=${placesBefore}, after=${JSON.stringify(afterInfo)})`,
            );
            await cp.unroute("**/web/styles/duo.css*");
            await cp.reload({ waitUntil: "domcontentloaded" });
            await cp.waitForSelector(".duo-rail-nav button");
            // The rail can appear before the note finishes opening and draws its ink layer.
            await cp.waitForSelector(".page-body .md-block");
            await settled(cp);
            const placesRestored = await cp.locator(".duo-rail-nav button").count();
            ok(placesRestored === placesBefore, `check8 capsule count did not restore (${placesRestored} vs ${placesBefore})`);

            // Detached cover column must not trigger a continuous requestAnimationFrame loop.
            const detachedRafCalls = await cp.evaluate(async () => {
              const tb = document.querySelector(".tabbar");
              if (!tb || !tb.parentNode) return -1;
              const parent = tb.parentNode;
              const next = tb.nextSibling;
              let calls = 0;
              const orig = window.requestAnimationFrame;
              window.requestAnimationFrame = (cb) => { calls++; return orig(cb); };
              parent.removeChild(tb);
              window.dispatchEvent(new Event("resize"));
              await new Promise((r) => setTimeout(r, 500));
              const total = calls;
              parent.insertBefore(tb, next);
              window.requestAnimationFrame = orig;
              return total;
            });
            ok(detachedRafCalls >= 0 && detachedRafCalls <= 1, `check8 detached cover column ran ${detachedRafCalls} rAF calls in 500ms (expected <= 1)`);
          } finally {
            await cssProbe.ctx.close();
          }
          await setDrafts(0);
        }
        console.log("  ✔ L7c check 7 & 8: Safari side-column hides capsule while marking (<526 pt), Stop restores it, and count follows live CSS");

        // Check 9: Marking end-to-end from each position's place -> draw note -> "Send 1" shows -> sending reaches agent.
        {
          const runMarkingE2E = async (page, posName, enterMarking, sendSel) => {
            await setDrafts(0);
            await page.goto(`${l7cUrl}/${WEB_NOTE}`);
            await page.reload();
            await page.waitForSelector(".page-body .md-block");
            await settled(page);
            await enterMarking();
            await page.waitForSelector(".page-frame.drawing .ink-layer");
            // Draw an ellipse around a visible paragraph block so pen recognition opens the note popover cleanly.
            const target = await page.evaluate(() => {
              const el = [...document.querySelectorAll(".page-body [data-line]")].find(
                (e) => (e.textContent ?? "").includes("Content locks on March 6"),
              );
              if (!el) return null;
              el.scrollIntoView({ block: "center", inline: "nearest" });
              const b = el.getBoundingClientRect();
              return { x: b.left, y: b.top, w: b.width, h: b.height };
            });
            ok(Boolean(target && target.w > 20), `check9 ${posName}: target paragraph missing`);
            const cx = target.x + Math.min(target.w / 2, 90);
            const cy = target.y + target.h / 2;
            const rx = Math.min(target.w / 2, 56);
            const ry = Math.min(Math.max(target.h / 2 + 6, 16), 28);
            await page.mouse.move(cx + rx, cy);
            await page.mouse.down();
            for (let i = 1; i <= 36; i++) {
              const a = (i / 36) * Math.PI * 2.08;
              await page.mouse.move(cx + rx * Math.cos(a), cy + ry * Math.sin(a), { steps: 1 });
            }
            await page.mouse.up();
            await page.waitForSelector(".comment-pop textarea", { timeout: 8000 }).catch((err) => {
              throw new Error(`check9 ${posName}: drawing did not open the comment sheet (${err.message})`);
            });
            const tag = `Mark from ${posName}`;
            await page.fill(".popover textarea", tag);
            await page.locator(".popover button", { hasText: "Add to batch" }).click();
            await page.waitForSelector(".popover", { state: "detached", timeout: 8000 });
            await page.waitForSelector(sendSel, { timeout: 8000 });
            await page.locator(sendSel).click();
            await waitForAsync(page, async (instruction) => {
              const { store } = await import("/web/state.ts");
              const { pendingCommentDrafts } = await import("/web/ui/comment-drafts.ts");
              const { page: note, notes } = store.get();
              if (!note || pendingCommentDrafts(note.path).length || notes.some((n) => n.status === "draft")) return false;
              // The server sets this outcome only after this comment's agent run ends.
              if (!notes.some((n) => n.path === note.path && n.instruction === instruction && n.thread_id
                && ["applied", "answered", "done"].includes(n.status))) return false;
              // A file change can reach the client after the outcome. Wait for that version to render.
              const response = await fetch(`/api/file?path=${encodeURIComponent(note.path)}`);
              if (!response.ok) throw new Error(`Could not read ${note.path} after sending "${instruction}": HTTP ${response.status}`);
              const { hash } = await response.json();
              const frame = document.querySelector(".page-frame");
              if (!frame || store.get().page?.hash !== hash) return false;
              await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
              return frame.isConnected && store.get().page?.hash === hash;
            }, tag, `${tag} to be answered with no draft annotations left and the note at rest`, 15_000);
            const { notes } = await page.evaluate(async (path) => {
              const response = await fetch(`/api/annotations?path=${encodeURIComponent(path)}`);
              if (!response.ok) throw new Error(`Could not read sent comments: HTTP ${response.status}`);
              return response.json();
            }, WEB_NOTE_PATH);
            const anchor = notes.find((note) => note.instruction === tag && note.thread_id)?.anchor;
            const lines = anchor?.lines;
            ok(lines?.[0] === 7 && lines?.[1] === 7,
              `check9 ${posName}: expected anchor [7,7] ("Content locks on March 6"), got ${JSON.stringify({ lines: lines ?? null, quote: anchor?.quote?.exact ?? null })}`);
          };

          // Cover upright: More in column -> Comment -> Send 1 in column
          const cu = posSessions.find((x) => x.cfg.name === "cover-upright").page;
          await runMarkingE2E(cu, "cover-upright", async () => {
            await cu.locator('.duo-rail-actions button[aria-label="More"]').click();
            await cu.waitForSelector(".menu[role='menu']");
            await cu.locator(".menu[role='menu'] .comment-btn").click();
            await cu.locator('.duo-rail-actions [aria-label="Pen"]').click();
          }, '.duo-rail-actions button[aria-label="Send 1 comment to Website Relaunch"]');

          // Cover sideways: More in header -> Comment -> Send 1 in dock
          const cs = posSessions.find((x) => x.cfg.name === "cover-sideways-pwa").page;
          await runMarkingE2E(cs, "cover-sideways", async () => {
            await cs.locator('header.page-head [aria-label="More"]').click();
            await cs.waitForSelector(".menu[role='menu']");
            await cs.locator(".menu[role='menu'] .comment-btn").click();
            await cs.locator('header.page-head [aria-label="More"]').click();
            await cs.getByRole("menuitemcheckbox", { name: "Pen", exact: true }).click();
          }, ".dock.is-active button.done:not(.hidden)");

          // Open upright, open sideways, book: pen tool in title row -> Send 1 in title row
          for (const posName of ["open-vertical", "open-horizontal", "folded-book"]) {
            const p = posSessions.find((x) => x.cfg.name === posName).page;
            await runMarkingE2E(p, posName, async () => {
              await p.locator("header.page-head .comment-btn").click();
              await p.locator('header.page-head .tool[data-tool="pen"]').click();
            }, "header.page-head .tool-pill .send");
          }

          // Laptop: Mark in deck -> Send 1 in deck
          const fl = posSessions.find((x) => x.cfg.name === "folded-l").page;
          await runMarkingE2E(fl, "folded-l", async () => {
            await fl.locator(".duo-deck-bar .comment-btn").click();
            await fl.locator('.duo-deck-bar .deck-tools [aria-label="Pen"]').click();
          }, '.duo-deck-bar button:has-text("Send 1")');
        }
        console.log("  ✔ L7c check 9: marking end-to-end works from every position's place and reaches the agent");

        // Check 10 (C13.3): Laptop deck at 669 pt and 951 pt across fresh/stale/broken space,
        // space with open comments, note, and marking with 1 and 12 notes waiting.
        {
          const laptopWidths = [
            {
              tag: "669",
              viewport: { width: 669, height: 867 },
              segments: [
                { left: 0, top: 0, width: 669, height: 424 },
                { left: 0, top: 444, width: 669, height: 423 },
              ],
            },
            {
              tag: "951",
              viewport: { width: 951, height: 669 },
              segments: [
                { left: 0, top: 0, width: 951, height: 324 },
                { left: 0, top: 344, width: 951, height: 325 },
              ],
            },
          ];

          const inspectDeck = (p) => p.evaluate(() => {
            const bar = document.querySelector(".duo-deck-bar");
            const sc = bar?.querySelector(".duo-deck-scroll");
            if (!bar || !sc) return null;
            const br = bar.getBoundingClientRect();
            const sr = sc.getBoundingClientRect();
            const scCs = getComputedStyle(sc);
            const visBtns = [...bar.querySelectorAll("button")].filter((b) => {
              const cs = getComputedStyle(b);
              if (cs.display === "none" || cs.visibility === "hidden") return false;
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const firstFour = [...sc.querySelectorAll(":scope > button.deck-btn")].slice(0, 4).map((b) => ({
              text: (b.textContent ?? "").trim(),
              hasIcon: Boolean(b.querySelector("svg")),
            }));
            const hitHOf = (el) => {
              const r = el.getBoundingClientRect();
              const cx = (r.left + r.right) / 2;
              const cy = (r.top + r.bottom) / 2;
              const own = (x, y) => {
                if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
                const hit = document.elementFromPoint(x, y);
                return Boolean(hit && (hit === el || el.contains(hit)));
              };
              if (!own(cx, cy)) return 0;
              let t = cy;
              let b = cy;
              while (t - 0.5 >= 0 && own(cx, t - 0.5)) t -= 0.5;
              while (b + 0.5 < window.innerHeight && own(cx, b + 0.5)) b += 0.5;
              return Math.round((b - t + 0.5) * 10) / 10;
            };
            const sendEl = bar.querySelector("button.deck-send");
            const sendR = sendEl ? sendEl.getBoundingClientRect() : null;
            const sendInfo = sendEl && sendR ? {
              text: (sendEl.textContent ?? "").replace(/\s+/g, " ").trim(),
              aria: sendEl.getAttribute("aria-label") ?? "",
              inView: sendR.left >= br.left - 0.5 && sendR.right <= br.right + 0.5 && sendR.top >= br.top - 0.5 && sendR.bottom <= br.bottom + 0.5,
              hitH: hitHOf(sendEl),
            } : null;
            const cutBtns = [];
            let minHitH = Infinity;
            for (const b of visBtns) {
              const r = b.getBoundingClientRect();
              const inTrack = sc.contains(b);
              const bound = inTrack ? sr : br;
              if (r.left < bound.left - 0.5 || r.right > bound.right + 0.5) {
                cutBtns.push((b.getAttribute("aria-label") || b.textContent || "").trim());
              } else {
                const hh = hitHOf(b);
                if (hh < minHitH) minHitH = hh;
              }
            }
            const mask = (scCs.maskImage && scCs.maskImage !== "none")
              ? scCs.maskImage
              : (scCs.webkitMaskImage || "none");
            return {
              barH: Math.round(br.height * 10) / 10,
              scrollW: sc.scrollWidth,
              clientW: sc.clientWidth,
              scrolls: sc.scrollWidth > sc.clientWidth + 1,
              deckGive: bar.dataset.deckGive ?? "",
              deckScroll: bar.dataset.deckScroll ?? "",
              deckFade: bar.dataset.deckFade ?? "",
              mask,
              firstFour,
              cutBtns,
              minHitH: Number.isFinite(minHitH) ? minHitH : 0,
              sendInfo,
              hasDiscard: Boolean(bar.querySelector("button.deck-discard") && getComputedStyle(bar.querySelector("button.deck-discard")).display !== "none"),
              commentCount: bar.querySelector(".comment-btn .count")?.textContent?.trim() ?? "",
            };
          });

          const seedSpaceComments = async (count) => {
            await apiPage.evaluate(async (n) => {
              const cur = await (await fetch("/api/annotations?path=Areas%2FFinances%2FSpace%2Findex.html")).json();
              for (const item of cur.notes ?? []) {
                if (item.anchor?.card && (item.status === "draft" || item.status === "unresolved")) {
                  const delId = item.annotation_id ?? item.id;
                  const dr = await fetch(`/api/annotations/${encodeURIComponent(delId)}`, {
                    method: "DELETE",
                    headers: { "x-peers": "1" },
                  });
                  if (!dr.ok) throw new Error(`delete comment ${delId} failed: ${dr.status}`);
                }
              }
              const keys = [];
              const stamp = Date.now();
              for (let i = 1; i <= n; i++) {
                const k = `l7c-deck-c-${stamp}-${i}`;
                keys.push(k);
                const pr = await fetch("/api/annotations", {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-peers": "1" },
                  body: JSON.stringify({
                    path: "Areas/Finances/Space/index.html",
                    client_key: k,
                    tool: "select",
                    anchor: {
                      card: "kitchen-fund",
                      label: "Kitchen fund",
                      quote: { exact: `nonexistent-quote-deck-${i}` },
                    },
                    instruction: `Deck comment ${i}`,
                  }),
                });
                if (!pr.ok) throw new Error(`create space comment failed: ${pr.status}`);
              }
              if (keys.length) {
                const sr = await fetch("/api/annotations/send", {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-peers": "1" },
                  body: JSON.stringify({
                    path: "Areas/Finances/Space/index.html",
                    keys,
                    idempotency_key: `deck-c-send-${stamp}-${Math.random()}`,
                  }),
                });
                if (!sr.ok) throw new Error(`send space comments failed: ${sr.status}`);
              }
            }, count);
          };

          const assertDeckBase = (d, label) => {
            ok(d !== null, `check10 ${label}: missing .duo-deck-bar / .duo-deck-scroll`);
            ok(d.barH >= 36 && d.barH <= 44, `check10 ${label}: deck bar height ${d.barH} outside 36..44`);
            ok(
              d.firstFour.map((x) => x.text).join(",") === "Team,Home,Tasks,Search"
              && d.firstFour.every((x) => x.hasIcon),
              `check10 ${label}: first four buttons changed: ${JSON.stringify(d.firstFour)}`,
            );
            ok(d.minHitH >= 43.95, `check10 ${label}: deck button real hit height ${d.minHitH} < 44`);
          };

          for (const lw of laptopWidths) {
            const ctx = await openL7cPos({
              mode: "folded-l",
              opts: { viewport: lw.viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
              init: {
                safe: { top: 0, right: 0, bottom: 21, left: 0 },
                standalone: false,
                angle: lw.viewport.width > lw.viewport.height ? 90 : 0,
                segments: lw.segments,
              },
            });
            try {
              const p = ctx.page;
              // 1) Fresh space
              await setFinState("fresh");
              await seedSpaceComments(0);
              await p.goto(`${l7cUrl}/${FIN_SPACE}`);
              await p.waitForSelector(".app-frame");
              await p.waitForSelector(".duo-deck-bar .space-ver-btn", { timeout: 10000 });
              await settled(p);
              const dFresh = await inspectDeck(p);
              assertDeckBase(dFresh, `${lw.tag} fresh-space`);
              ok(!dFresh.scrolls && dFresh.cutBtns.length === 0 && dFresh.deckFade === "none",
                `check10 ${lw.tag} fresh-space must fit without scrolling: ${JSON.stringify(dFresh)}`);

              // 2) Stale space
              await setFinState("stale");
              await p.reload();
              await p.waitForSelector(".duo-deck-bar .space-state.stale", { timeout: 10000 });
              await settled(p);
              const dStale = await inspectDeck(p);
              assertDeckBase(dStale, `${lw.tag} stale-space`);
              ok(!dStale.scrolls && dStale.cutBtns.length === 0 && dStale.deckFade === "none",
                `check10 ${lw.tag} stale-space must fit via give-way steps without scrolling: ${JSON.stringify(dStale)}`);

              // 3) Broken (problems) space
              await setFinState("problems");
              await p.reload();
              await p.waitForSelector(".duo-deck-bar .space-state.problems", { timeout: 10000 });
              await settled(p);
              const dProb = await inspectDeck(p);
              assertDeckBase(dProb, `${lw.tag} problems-space`);
              ok(!dProb.scrolls && dProb.cutBtns.length === 0 && dProb.deckFade === "none",
                `check10 ${lw.tag} problems-space must fit without scrolling: ${JSON.stringify(dProb)}`);

              // 4) Space with comments open (stale + 2 open comments)
              await setFinState("stale");
              await seedSpaceComments(2);
              await p.reload();
              await p.waitForSelector(".duo-deck-bar .comment-btn .count", { timeout: 10000 });
              await settled(p);
              const dComm = await inspectDeck(p);
              assertDeckBase(dComm, `${lw.tag} comments-open-space`);
              ok(dComm.commentCount === "2", `check10 ${lw.tag} expected 2 open comments, got ${dComm.commentCount}`);
              ok(!dComm.scrolls && dComm.cutBtns.length === 0 && dComm.deckFade === "none",
                `check10 ${lw.tag} space with open comments must fit without scrolling: ${JSON.stringify(dComm)}`);
              const comments = p.getByRole("tab", { name: /^Comments/ });
              await comments.click();
              await p.locator(".comments-list .comment-row").first().waitFor();
              const firstComment = await p.locator(".comments-list .comment-row").first().boundingBox();
              const hingeBottom = lw.segments[1].top;
              ok(firstComment && firstComment.height >= 44 && firstComment.y >= hingeBottom,
                `check10 ${lw.tag} comment row is tappable in the deck (${JSON.stringify(firstComment)})`);
              await p.getByRole("tab", { name: "Chat", exact: true }).click();
              await seedSpaceComments(0);
              await setFinState("fresh");

              // 5) Note (0 drafts)
              await setDrafts(0);
              await p.goto(`${l7cUrl}/${WEB_NOTE}`);
              await p.waitForSelector(".page-body .md-block");
              await settled(p);
              const dNote = await inspectDeck(p);
              assertDeckBase(dNote, `${lw.tag} note`);
              ok(!dNote.scrolls && dNote.cutBtns.length === 0 && dNote.deckFade === "none",
                `check10 ${lw.tag} note must fit without scrolling: ${JSON.stringify(dNote)}`);

              // 6 & 7) Note while marking with 1 and 12 notes waiting
              for (const nDrafts of [1, 12]) {
                await setDrafts(nDrafts);
                await p.reload();
                await p.waitForSelector(".page-body .md-block");
                await p.waitForSelector(".duo-deck-bar .deck-send", { timeout: 10000 });
                await settled(p);
                // Click Mark to enter marking mode
                await p.locator(".duo-deck-bar .comment-btn").click();
                await p.waitForSelector('.duo-deck-bar .comment-btn[aria-pressed="true"]', { timeout: 10000 });
                await settled(p);
                const dMark = await inspectDeck(p);
                assertDeckBase(dMark, `${lw.tag} mark-${nDrafts}`);
                ok(
                  dMark.sendInfo && dMark.sendInfo.inView && dMark.sendInfo.hitH >= 43.95
                  && dMark.sendInfo.text.includes(`Send ${nDrafts}`),
                  `check10 ${lw.tag} mark-${nDrafts}: Send ${nDrafts} must be fully in view and >=44pt: ${JSON.stringify(dMark.sendInfo)}`,
                );
                if (lw.tag === "951") {
                  ok(!dMark.scrolls && dMark.cutBtns.length === 0 && dMark.deckFade === "none",
                    `check10 951 mark-${nDrafts}: must fit without scrolling: ${JSON.stringify(dMark)}`);
                } else {
                  if (dMark.scrolls) {
                    ok(dMark.deckGive === "6", `check10 669 mark-${nDrafts}: must take last give-way step (6) before scrolling, got ${dMark.deckGive}`);
                    ok(!dMark.hasDiscard, `check10 669 mark-${nDrafts}: discard must move to More at step 6`);
                    ok(dMark.deckScroll === "1" && dMark.deckFade === "right" && dMark.mask.includes("gradient"),
                      `check10 669 mark-${nDrafts}: cut right edge must fade: ${JSON.stringify({ deckScroll: dMark.deckScroll, deckFade: dMark.deckFade, mask: dMark.mask })}`);
                    // Scroll right to verify fade tracks both/left edges
                    await p.evaluate(() => {
                      const sc = document.querySelector(".duo-deck-scroll");
                      if (sc) sc.scrollLeft = sc.scrollWidth;
                    });
                    await p.waitForTimeout(80);
                    const dScrolled = await inspectDeck(p);
                    ok(dScrolled.deckFade === "left" && dScrolled.mask.includes("gradient"),
                      `check10 669 mark-${nDrafts}: scrolled to right end must fade left edge: ${JSON.stringify({ deckFade: dScrolled.deckFade, mask: dScrolled.mask })}`);
                    ok(dScrolled.sendInfo && dScrolled.sendInfo.inView,
                      `check10 669 mark-${nDrafts}: Send ${nDrafts} must stay in view after scrolling`);
                    // Verify More holds "Discard N comments" when step 6 hid discard
                    if (nDrafts === 12) {
                      await p.locator('header.page-head button[aria-label="More"]').click();
                      await p.waitForSelector('.menu[role="menu"]');
                      const hasDiscardItem = await p.evaluate(() =>
                        [...document.querySelectorAll('.menu[role="menu"] button')].some((b) => (b.textContent ?? "").includes("Discard 12 comments")),
                      );
                      ok(hasDiscardItem, `check10 669 mark-12: More menu missing "Discard 12 comments" at step 6`);
                      await p.keyboard.press("Escape");
                      await p.waitForSelector('.menu[role="menu"]', { state: "detached", timeout: 5000 });
                    }
                  }
                }
              }
              await setDrafts(0);
            } finally {
              await ctx.ctx.close().catch(() => {});
            }
          }
        }
        console.log("  ✔ L7c check 10: laptop deck self-measures at 669/951 pt, keeps Send N in view, and fades cut edges when scrolling");

        // Check 2b: 120 notes and 150 sources -> "99+" in two-row forms, no counts in one-row forms.
        {
          const links = [];
          for (let i = 1; i <= 147; i++) {
            const n = String(i).padStart(3, "0");
            writeFileSync(join(l7cVault, `Sources/L7c src ${n}.md`), `# L7c src ${n}\n`);
            links.push(`- [[Sources/L7c src ${n}]]`);
          }
          for (let i = 1; i <= 116; i++) {
            const n = String(i).padStart(3, "0");
            writeFileSync(join(l7cVault, `Projects/Website Relaunch/L7c note ${n}.md`), `# L7c note ${n}\n\n${i === 1 ? links.join("\n") : "x"}\n`);
          }
          // Wait for server to see 120 notes
          await waitForAsync(apiPage, async () => {
            const d = await (await fetch("/api/tree")).json();
            let count = 0;
            const walk = (n) => {
              if (!n) return;
              if (n.type === "file" && n.kind === "page" && n.path.startsWith("Projects/Website Relaunch/")) count++;
              for (const c of n.children ?? []) walk(c);
            };
            walk(d.tree);
            return count >= 120;
          }, undefined, "the tree to contain 120 Website Relaunch pages", 15_000);

          for (const { cfg, page } of posSessions) {
            await page.goto(`${l7cUrl}/${WEB_SOURCES}`);
            await page.reload();
            await page.waitForSelector(".sources-view", { timeout: 15000 });
            if (cfg.form === "two-row") {
              await page.waitForSelector('.level-seg button[data-level="sources"] .count', { timeout: 10000 });
            }
            await settled(page);
            const m = await inspectHeader(page, cfg, false);
            assertHeaderCell(m, cfg, `check2-99+ ${cfg.name} sources`, false);
            if (cfg.form === "two-row") {
              const info = await page.evaluate(() => ({
                notesCount: document.querySelector('.level-seg button[data-level="notes"] .count')?.textContent?.trim(),
                notesAria: document.querySelector('.level-seg button[data-level="notes"]')?.getAttribute("aria-label"),
                sourcesCount: document.querySelector('.level-seg button[data-level="sources"] .count')?.textContent?.trim(),
                sourcesAria: document.querySelector('.level-seg button[data-level="sources"]')?.getAttribute("aria-label"),
              }));
              ok(
                info.notesCount === "99+" && info.sourcesCount === "99+"
                && /^Notes 12\d$/.test(info.notesAria ?? "") && /^Sources 15\d$/.test(info.sourcesAria ?? ""),
                `check2-99+ ${cfg.name} expected 99+ with full reader counts: ${JSON.stringify(info)}`,
              );
            } else {
              ok(m.segCountsText.length === 0, `check2-99+ ${cfg.name} one-row must draw no counts`);
            }
          }
        }
        console.log("  ✔ L7c check 2b: 120 notes / 150 sources show 99+ in two-row forms and no counts in one-row forms");
      } finally {
        for (const s of posSessions) await s.ctx.close().catch(() => {});
        await apiCtx.close().catch(() => {});
      }
    } finally {
      await l7cSrv.stop();
    }
  }

  // L8. Home's gutters scroll inside their exposed segments.
  {
    const book = { posture: "folded", segments: [
      { left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 },
    ] };
    const laptop = (width, split, height) => ({ posture: "folded", segments: [
      { left: 0, top: 0, width, height: split }, { left: 0, top: split + 20, width, height: height - split - 20 },
    ] });
    const views = [
      ["open-vertical", 669, 867, null],
      ["open-vertical", 669, 867, null, true],
      ["open-horizontal", 951, 620, null],
      ["folded-book", 951, 620, book],
      ["folded-l", 951, 669, laptop(951, 324, 669)],
      ["folded-l", 669, 867, laptop(669, 424, 867)],
    ];
    for (const engine of ["Chromium", "WebKit"]) {
      const driver = engine === "Chromium" ? browser : await pw.webkit.launch();
      try {
        for (const [mode, width, height, env, splitChat] of views) {
          const { ctx, page } = await openPairedContext(driver, mainSrv, {
            viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
            serviceWorkers: "block", reducedMotion: "reduce",
          }, env);
          try {
            await page.waitForSelector(`#app[data-duo-mode="${mode}"] .home-needs .req-row`);
            if (splitChat) {
              await page.evaluate(async () => {
                const { store } = await import("/web/state.ts");
                store.set({ homeChat: true, botCollapsed: false });
              });
              await page.waitForSelector("#app:not(.bot-collapsed) .bot-pane");
            }
            const scrolls = [".page-pane.is-home > .page-scroll"];
            if (mode === "folded-book") scrolls.push(".home-book-right");
            const edges = splitChat ? await page.evaluate(() => {
              const app = document.querySelector("#app");
              const gap = parseFloat(getComputedStyle(app).rowGap);
              return { top: gap, bottom: app.querySelector(".bot-pane").getBoundingClientRect().top - gap };
            }) : { top: 0, bottom: mode === "folded-l" ? env.segments[0].height - 6 : height };
            for (const selector of scrolls) {
              const scroll = page.locator(selector);
              await scroll.locator(".card").first().waitFor();
              const result = await scroll.evaluate(async (el) => {
                const { top, bottom } = el.getBoundingClientRect();
                el.scrollTop = el.scrollHeight;
                await new Promise(requestAnimationFrame);
                const cards = [...el.querySelectorAll(".card")].filter((card) => card.getClientRects().length);
                const last = cards.reduce((a, b) => a.getBoundingClientRect().bottom > b.getBoundingClientRect().bottom ? a : b);
                const r = last.getBoundingClientRect();
                const clear = r.bottom <= bottom && [0.25, 0.5, 0.75].every((f) =>
                  last.contains(document.elementFromPoint(r.left + f * r.width, r.bottom - 2)));
                return { top, bottom, lastBottom: r.bottom, clear };
              });
              const label = `L8 ${engine} ${mode} ${width}${splitChat ? " with split chat" : ""} ${selector}`;
              ok(result.top === edges.top && result.bottom === edges.bottom && result.clear,
                `${label}: expected edges ${edges.top}–${edges.bottom} and a clear last card (${JSON.stringify(result)})`);
              console.log(`  ✔ ${label}: edges ${edges.top}–${edges.bottom}, last card clear at ${result.lastBottom}px`);
            }
          } finally {
            await ctx.close();
          }
        }
      } finally {
        await driver.close();
        if (driver === browser) browser = undefined;
      }
    }
  }

  console.log("duo check: all views passed");
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await Promise.all([mainSrv.stop(), stressSrv.stop()]);
}
