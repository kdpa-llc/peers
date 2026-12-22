#!/usr/bin/env node
/**
 * Browser proof for Rooms Spaces on a disposable synthetic vault with 30 active Spaces,
 * 5 standalone ordinary dashboards, custom non-PARA layout groups, generated/custom entry
 * paths, duplicate titles, very long Space and Dashboard titles, hidden/archived/orphan/
 * unavailable safety fixtures, Home/Files/Palette triggers, Coming up, and Duo postures.
 *
 * Uses scripted DemoEngine only — no real accounts, no private vault, no network.
 * Depends strictly on main CSS wiring (fails if rooms-spaces.css is not loaded).
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright node scripts/rooms-spaces-check.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { VaultServer } from "../src/vault/server.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { fixedClock } from "../tests/helpers.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTANT = "2026-12-12T18:15:00.000Z";
const DEADLINE_MS = 180_000;
const WAIT = { timeout: 10_000 };
const FIRST_LOAD = { timeout: 25_000 };

const watchdog = setTimeout(() => {
  console.error(`rooms-spaces-check: timed out after ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

function loadPlaywright() {
  const envPath = process.env.PEERS_PLAYWRIGHT;
  const reqHere = createRequire(import.meta.url);
  if (envPath) {
    try { return reqHere(envPath); } catch { /* try as base dir */ }
    for (const pkg of ["playwright-core", "playwright"]) {
      try { return createRequire(join(envPath, "noop.js"))(pkg); } catch { /* next */ }
    }
  }
  for (const pkg of ["playwright-core", "playwright"]) {
    try { return createRequire(join(ROOT, "noop.js"))(pkg); } catch { /* next */ }
  }
  throw new Error("Set PEERS_PLAYWRIGHT to playwright/playwright-core or its containing project.");
}

function writeRel(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function spaceHtml(title, noteRel, status) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="peers-status" content="${status}">
  <title>${title}</title>
  <link rel="stylesheet" href="_peers/kit.css">
  <script src="_peers/peers.js"></script>
  <script src="_peers/kit.js"></script>
</head>
<body>
  <main class="pk-space">
    <section class="pk-card" data-card="overview" data-from="${noteRel}">
      <h2>${title}</h2>
      <p>${status}</p>
    </section>
  </main>
</body>
</html>\n`;
}

function openUiSpace(title, noteRel, status) {
  return [
    "root = Space({",
    `  title: ${JSON.stringify(title)},`,
    `  status: ${JSON.stringify(status)},`,
    "  children: [",
    `    Card("Overview", [Text(${JSON.stringify(status)})], { id: "overview", from: ${JSON.stringify(noteRel)} })`,
    "  ]",
    "})",
    "",
  ].join("\n");
}

async function createSyntheticVault() {
  const work = mkdtempSync(join(tmpdir(), "peers-rooms-spaces-"));
  const vault = join(work, "vault");
  const clock = fixedClock(INSTANT);
  const engine = new DemoEngine({ vaultRoot: vault, delayMs: 0, now: () => clock.now() });

  const layout = {
    preset: "custom",
    agents: ["Work/*", "Clients/*/*", "Studios/*", "SoloSpace", "VaultArchive/*"],
    exclude: ["VaultArchive/Orphaned"],
    paused: ["VaultArchive/**"],
    archive: "VaultArchive",
    readonly: [],
    sources: [],
    hidden: ["Secret/**"],
    rules: [],
  };
  writeRel(vault, ".peers/layout.json", JSON.stringify(layout, null, 2));

  const staleTargets = [];

  // 11 spaces in Work/* (including custom board.html entry, broken missing-entry space,
  // .openui entry, stale space, and very long unbroken title)
  for (let i = 1; i <= 11; i++) {
    const label = i === 10
      ? "EnterpriseInfrastructureMigrationAndMultiRegionReadinessBoard2026"
      : `Initiative ${String(i).padStart(2, "0")}`;
    const folder = `Work/${label}`;
    const noteRel = `${folder}/Overview.md`;
    writeRel(vault, noteRel, `# ${label}\n\nNotes for ${label}.\n`);

    const isCustomHtml = i === 1;
    const isBroken = i === 2;
    const isOpenUi = i === 3;
    const isStale = i === 4;
    const entryFile = isCustomHtml ? "board.html" : isOpenUi ? "index.openui" : "index.html";
    writeRel(vault, `${folder}/Space/peers.app.json`, JSON.stringify({
      name: label,
      entry: entryFile,
      space: true,
      reads: [`${folder}/**`],
    }, null, 2));

    if (!isBroken) {
      const entryAbs = writeRel(
        vault,
        `${folder}/Space/${entryFile}`,
        isOpenUi
          ? openUiSpace(label, noteRel, `Live OpenUI status ${i}`)
          : spaceHtml(label, noteRel, isCustomHtml ? "Custom board entry ready" : `Tracking milestone ${i}`),
      );
      if (isStale) staleTargets.push({ entryAbs, noteAbs: join(vault, noteRel) });
    }
  }

  // 9 spaces in Clients/*/* (including colliding "Roadmap" titles across Northwind & Contoso)
  const clientSpecs = [
    ["Northwind", "Roadmap", "Release candidate Friday"],
    ["Contoso", "Roadmap", "Drafting Q2 milestones"],
    ["Northwind", "Billing", "Invoices reconciled"],
    ["Contoso", "Support", "Queue below 5 tickets"],
    ["Fabrikam", "Launch", "Checklist 80% done"],
    ["Fabrikam", "Migration", "Schema frozen"],
    ["Tailspin", "Onboarding", "3 partners active"],
    ["Wingtip", "Analytics", "Funnel steady"],
    ["Adatum", "Security", "Audit prep open"],
  ];
  for (const [client, name, status] of clientSpecs) {
    const folder = `Clients/${client}/${name}`;
    const noteRel = `${folder}/Notes.md`;
    writeRel(vault, noteRel, `# ${name}\n\nClient: ${client}.\n`);
    writeRel(vault, `${folder}/Space/peers.app.json`, JSON.stringify({
      name,
      entry: "index.html",
      space: true,
      reads: [`${folder}/**`],
    }, null, 2));
    const entryAbs = writeRel(vault, `${folder}/Space/index.html`, spaceHtml(name, noteRel, status));
    if (client === "Contoso" && name === "Roadmap") {
      staleTargets.push({ entryAbs, noteAbs: join(vault, noteRel) });
    }
  }

  // 9 spaces in Studios/* (including accented title Café Operations)
  const studioNames = [
    "Café Operations", "Brand Refresh", "Print Room", "Audio Lab",
    "Film Archive", "Type Foundry", "Color Study", "Exhibition", "Sound Stage",
  ];
  for (let i = 0; i < studioNames.length; i++) {
    const name = studioNames[i];
    const folder = `Studios/${name}`;
    const noteRel = `${folder}/Brief.md`;
    writeRel(vault, noteRel, `# ${name}\n\nStudio brief.\n`);
    writeRel(vault, `${folder}/Space/peers.app.json`, JSON.stringify({
      name,
      entry: "index.html",
      space: true,
      reads: [`${folder}/**`],
    }, null, 2));
    writeRel(vault, `${folder}/Space/index.html`, spaceHtml(name, noteRel, `Studio cadence ${i + 1}`));
  }

  // 1 top-level root agent space -> groups under "Vault" (total active = 11 + 9 + 9 + 1 = 30)
  writeRel(vault, "SoloSpace/Overview.md", "# Solo Space\n\nRoot level notes.\n");
  writeRel(vault, "SoloSpace/Space/peers.app.json", JSON.stringify({
    name: "Solo Space",
    entry: "index.html",
    space: true,
    reads: ["SoloSpace/**"],
  }, null, 2));
  writeRel(vault, "SoloSpace/Space/index.html", spaceHtml("Solo Space", "SoloSpace/Overview.md", "Root summary ready"));

  // Hidden space & hidden standalone app (must never surface anywhere)
  writeRel(vault, "Secret/Classified/Overview.md", "# Classified\n");
  writeRel(vault, "Secret/Classified/Space/peers.app.json", JSON.stringify({
    name: "Classified",
    entry: "index.html",
    space: true,
  }, null, 2));
  writeRel(vault, "Secret/Classified/Space/index.html", spaceHtml("Classified", "Secret/Classified/Overview.md", "Hidden"));
  writeRel(vault, "Secret/HiddenBoard/peers.app.json", JSON.stringify({
    name: "HiddenBoard",
    entry: "index.html",
  }, null, 2));
  writeRel(vault, "Secret/HiddenBoard/index.html", "<!doctype html><html><body><h1>HiddenBoard</h1></body></html>\n");

  // Archived space (paused layout folder -> excluded from active total, available in Archived)
  writeRel(vault, "VaultArchive/Retired Board/Overview.md", "# Retired Board\n");
  writeRel(vault, "VaultArchive/Retired Board/Space/peers.app.json", JSON.stringify({
    name: "Retired Board",
    entry: "index.html",
    space: true,
  }, null, 2));
  writeRel(vault, "VaultArchive/Retired Board/Space/index.html", spaceHtml("Retired Board", "VaultArchive/Retired Board/Overview.md", "Archived summary"));

  // Archived orphan Space folder (excluded from agents -> must never surface as Space OR Dashboard)
  writeRel(vault, "VaultArchive/Orphaned/Space/peers.app.json", JSON.stringify({
    name: "Orphaned",
    entry: "index.html",
    space: true,
  }, null, 2));
  writeRel(vault, "VaultArchive/Orphaned/Space/index.html", spaceHtml("Orphaned", "VaultArchive/Retired Board/Overview.md", "Orphan"));

  // Unavailable standalone app (missing entry file -> must never surface)
  writeRel(vault, "Dashboards/BrokenDash/peers.app.json", JSON.stringify({
    name: "BrokenDash",
    entry: "missing.html",
  }, null, 2));

  // Five standalone ordinary non-space dashboards (Coming up + Dashboards section/filter; never counted as Spaces)
  const longDashTitle = "QuarterlyReviewAndCrossDepartmentResourceAllocationSummaryBoard2026";
  writeRel(vault, "Dashboards/Weekly Pulse/peers.app.json", JSON.stringify({
    name: "Weekly Pulse",
    entry: "pulse.html",
  }, null, 2));
  writeRel(vault, "Dashboards/Weekly Pulse/pulse.html", "<!doctype html><html><body><h1>Weekly Pulse</h1></body></html>\n");

  writeRel(vault, "Work/Initiative 01/Estimator/peers.app.json", JSON.stringify({
    name: "Estimator",
    entry: "index.html",
  }, null, 2));
  writeRel(vault, "Work/Initiative 01/Estimator/index.html", "<!doctype html><html><body><h1>Estimator</h1></body></html>\n");

  writeRel(vault, "Reports/Metrics/peers.app.json", JSON.stringify({
    name: "Metrics",
    entry: "views/metrics.openui",
  }, null, 2));
  writeRel(vault, "Reports/Metrics/views/metrics.openui", openUiSpace("Metrics", "SoloSpace/Overview.md", "Quarterly KPIs steady"));

  writeRel(vault, `Tools/${longDashTitle}/peers.app.json`, JSON.stringify({
    name: "Quarterly Review",
    entry: "index.html",
  }, null, 2));
  writeRel(vault, `Tools/${longDashTitle}/index.html`, "<!doctype html><html><body><h1>Quarterly Review</h1></body></html>\n");

  writeRel(vault, "Clients/Northwind/Tracker/peers.app.json", JSON.stringify({
    name: "Tracker",
    entry: "index.html",
  }, null, 2));
  writeRel(vault, "Clients/Northwind/Tracker/index.html", "<!doctype html><html><body><h1>Northwind Tracker</h1></body></html>\n");

  // Make stale targets genuinely older than their cited notes so checkSpace marks them stale.
  const older = new Date("2026-12-10T10:00:00.000Z");
  const newer = new Date("2026-12-12T10:00:00.000Z");
  for (const { entryAbs, noteAbs } of staleTargets) {
    utimesSync(entryAbs, older, older);
    utimesSync(noteAbs, newer, newer);
  }

  const app = await VaultApp.open({
    root: vault,
    stateDir: join(work, "state"),
    engine,
    clock,
    watcher: new ManualWatcher(),
    appSandbox: "none",
  });
  app.updateUser(app.primaryOwnerId, { name: "Sam" });
  app.startWatching();

  // Add one scheduled trigger so Coming up renders alongside ordinary Dashboards.
  const firstBot = app.registry.byPath("Work/Initiative 01");
  if (firstBot) {
    app.updateBot(firstBot.def.id, {
      triggers: [{
        id: "weekly-check",
        kind: "schedule",
        every: "day",
        at: "20:00",
        prompt: "Review initiative notes",
        enabled: true,
      }],
    });
  }

  // Advance clock and update the two cited notes after initial scan so checkSpace sees 2 genuinely stale spaces.
  clock.advance(60 * 60 * 1000);
  for (const { noteAbs } of staleTargets) {
    writeFileSync(noteAbs, `# Updated note\n\nRevised after the space was built.\n`);
  }
  app.scan();

  const server = new VaultServer(app, { port: 0 });
  const origin = "http://127.0.0.1:" + await server.listen();

  const close = async () => {
    await server.close();
    await app.stop();
    rmSync(work, { recursive: true, force: true });
  };

  const connect = async (browser, {
    width = 1280,
    height = 820,
    rooms = "all",
    query = "",
    hash = "#/today",
    hasTouch = false,
    isMobile = false,
  } = {}) => {
    const ctx = await browser.newContext({
      viewport: { width, height },
      timezoneId: "America/Los_Angeles",
      serviceWorkers: "block",
      hasTouch,
      isMobile,
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const pairRes = await ctx.request.post(`${origin}/api/pair`, {
      data: { code: server.createPairingCode(), name: "Spaces browser check" },
      headers: { "X-Peers": "1" },
    });
    assert.equal(pairRes.status(), 200);
    await page.clock.install({ time: new Date(INSTANT) });

    const params = new URLSearchParams(query);
    if (rooms) params.set("rooms", rooms);
    const qs = params.toString();
    const url = `${origin}/${qs ? `?${qs}` : ""}${hash}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    return { ctx, page, errors };
  };

  return { app, server, origin, connect, close };
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    console.log(`  ✖ ${name}: ${err.stack ?? err.message}`);
  }
}

const fx = await createSyntheticVault();
const browser = await loadPlaywright()[process.env.ROOMS_BROWSER || "chromium"].launch();

try {
  // ---------------------------------------------------------------- 1. Trial off
  await step("trial off preserves legacy Home without mounting Rooms Spaces", async () => {
    const { ctx, page, errors } = await fx.connect(browser, { rooms: "off", width: 1280, height: 820 });
    await page.waitForSelector(".app .today", FIRST_LOAD);
    assert.equal(await page.locator(".room-spaces").count(), 0);
    assert.equal(await page.locator(".rsp-sheet").count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // ---------------------------------------------------------------- 2. Desktop Day & Night + Home/Files/Palette triggers + Dashboards
  await step("desktop Home shows <=4 shortcuts, real total 30, layout groups, and 5 non-duplicated Dashboards", async () => {
    const { ctx, page, errors } = await fx.connect(browser, { width: 1280, height: 820 });
    await page.waitForSelector(".rooms-home .room-spaces", FIRST_LOAD);

    const homeStats = await page.evaluate(() => {
      const allBtn = document.querySelector(".room-spaces-all")?.textContent?.trim();
      const rows = [...document.querySelectorAll(".room-space-row")].map((el) => ({
        bot: el.dataset.spaceBot,
        entry: el.dataset.spaceEntry,
        text: el.textContent.replace(/\s+/g, " ").trim(),
        h: Math.round(el.getBoundingClientRect().height),
      }));
      const groups = [...document.querySelectorAll(".room-spaces-chip")].map((el) => ({
        group: el.dataset.spaceGroup,
        text: el.textContent.replace(/\s+/g, " ").trim(),
        h: Math.round(el.getBoundingClientRect().height),
      }));
      const comingButtons = [...document.querySelectorAll(".room-continue .card button.soon-row")].map((el) =>
        el.textContent.replace(/\s+/g, " ").trim(),
      );
      const hasComingHeading = Boolean(document.querySelector(".room-continue .card h2.sec"));
      const bodyText = document.body.textContent ?? "";
      return {
        allBtn,
        rows,
        groups,
        comingButtons,
        hasComingHeading,
        hasLeaks: /Classified|HiddenBoard|BrokenDash|Orphaned/.test(bodyText),
      };
    });

    assert.equal(homeStats.allBtn, "All 30", "ordinary dashboards must never inflate Spaces total");
    assert.ok(homeStats.rows.length >= 3 && homeStats.rows.length <= 4, `expected 3-4 shortcuts, got ${homeStats.rows.length}`);
    assert.deepEqual(homeStats.groups.map((g) => g.group), ["Work", "Clients", "Studios", "Vault"]);
    for (const g of homeStats.groups) assert.ok(g.h >= 44, `group chip >= 44px (${g.group}: ${g.h})`);
    for (const r of homeStats.rows) assert.ok(r.h >= 44, `space row >= 44px (${r.h})`);
    assert.equal(homeStats.hasLeaks, false, "hidden/unavailable/orphan apps must never render on Home");
    assert.equal(homeStats.hasComingHeading, true, "Coming up card preserved");
    assert.deepEqual(
      homeStats.comingButtons.sort(),
      [
        "Estimator",
        "Metrics",
        "QuarterlyReviewAndCrossDepartmentResourceAllocationSummaryBoard2026",
        "Tracker",
        "Weekly Pulse",
      ],
      "Coming up Dashboards keeps all 5 standalone ordinary apps with zero Spaces or leaks",
    );

    // Open "All 30" dialog from Home and verify CSS wiring, inert, distinct Dashboards section/filter, focus & search.
    await page.locator('[data-focus="home:spaces:all"]').click();
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);

    const dialogCheck = await page.evaluate(() => {
      const sheet = document.querySelector(".rsp-sheet");
      const app = document.querySelector('[data-peers-app="1"]');
      const cs = getComputedStyle(sheet);
      const count = document.querySelector(".rsp-count")?.textContent?.trim();
      const spaceHeads = [...document.querySelectorAll(".rsp-group:not(.is-dashboards) > .rsp-group-head h3")]
        .map((el) => el.textContent.trim());
      const dashHead = document.querySelector(".rsp-group.is-dashboards .rsp-group-head h3")?.textContent?.trim();
      const dashCount = document.querySelector(".rsp-group.is-dashboards .rsp-group-count")?.textContent?.trim();
      const spaceRows = [...document.querySelectorAll('.rsp-row[data-space-kind="space"]')];
      const dashRows = [...document.querySelectorAll('.rsp-row[data-space-kind="dashboard"]')];
      const archivedText = document.querySelector(".rsp-archived-summary")?.textContent?.trim();
      const activeIsInput = document.activeElement?.classList.contains("rsp-search-input");
      const text = sheet.textContent ?? "";
      return {
        position: cs.position,
        zIndex: cs.zIndex,
        appInert: Boolean(app?.inert),
        count,
        spaceHeads,
        dashHead,
        dashCount,
        activeSpaceRowCount: spaceRows.filter((r) => !r.closest("details:not([open])")).length,
        dashRowCount: dashRows.length,
        archivedText,
        activeIsInput,
        hasLeaks: /Classified|HiddenBoard|BrokenDash|Orphaned/.test(text),
      };
    });

    assert.equal(dialogCheck.position, "fixed", "rooms-spaces.css must be loaded (position: fixed)");
    assert.equal(dialogCheck.zIndex, "80", "rooms-spaces.css must be loaded (z-index: 80)");
    assert.equal(dialogCheck.appInert, true, "background app must be inert while dialog is open");
    assert.equal(dialogCheck.count, "30 spaces", "dialog header must count only Spaces, not dashboards");
    assert.deepEqual(dialogCheck.spaceHeads, ["Work", "Clients", "Studios", "Vault"]);
    assert.equal(dialogCheck.dashHead, "Dashboards");
    assert.equal(dialogCheck.dashCount, "5");
    assert.equal(dialogCheck.activeSpaceRowCount, 30);
    assert.equal(dialogCheck.dashRowCount, 5);
    assert.match(dialogCheck.archivedText ?? "", /Archived spaces \(1\)/);
    assert.equal(dialogCheck.activeIsInput, true, "search input focused on open");
    assert.equal(dialogCheck.hasLeaks, false, "hidden/unavailable/orphan items must never appear in dialog");

    // Filter switching keeps working focus inside the dialog and supports keyboard arrow navigation into results.
    await page.locator('[data-filter-state="attention"]').click();
    assert.equal(await page.locator(".rsp-count").innerText(), "1 of 30");
    assert.match(await page.locator(".rsp-row").first().innerText(), /Initiative 02/);
    const afterAttention = await page.evaluate(() => ({
      inSheet: Boolean(document.querySelector(".rsp-sheet")?.contains(document.activeElement)),
      chip: document.activeElement?.getAttribute("data-filter-state"),
    }));
    assert.equal(afterAttention.inSheet, true, "focus must stay inside dialog after filter switch");
    assert.equal(afterAttention.chip, "attention");
    await page.keyboard.press("ArrowDown");
    const focusedAfterDown = await page.evaluate(() => ({
      isRow: document.activeElement?.classList.contains("rsp-row"),
      text: document.activeElement?.textContent?.replace(/\s+/g, " ").trim(),
    }));
    assert.equal(focusedAfterDown.isRow, true, "ArrowDown from filter chip focuses first filtered row");
    assert.match(focusedAfterDown.text ?? "", /Initiative 02/);

    await page.locator('[data-filter-state="stale"]').click();
    assert.equal(await page.locator(".rsp-count").innerText(), "2 of 30");

    // Dashboards filter chip shows only the 5 ordinary dashboards, keeps working focus, and searches cleanly.
    await page.locator('[data-filter-kind="dashboards"]').click();
    const dashFilterState = await page.evaluate(() => ({
      count: document.querySelector(".rsp-count")?.textContent?.trim(),
      pressed: document.querySelector('[data-filter-kind="dashboards"]')?.getAttribute("aria-pressed"),
      spaceRows: document.querySelectorAll('.rsp-row[data-space-kind="space"]').length,
      dashRows: document.querySelectorAll('.rsp-row[data-space-kind="dashboard"]').length,
      focusedKind: document.activeElement?.getAttribute("data-filter-kind"),
    }));
    assert.equal(dashFilterState.count, "5 dashboards");
    assert.equal(dashFilterState.pressed, "true");
    assert.equal(dashFilterState.spaceRows, 0);
    assert.equal(dashFilterState.dashRows, 5);
    assert.equal(dashFilterState.focusedKind, "dashboards", "focus stays on Dashboards chip after switch");

    await page.keyboard.press("ArrowDown");
    const focusedDashRow = await page.evaluate(() => ({
      kind: document.activeElement?.getAttribute("data-space-kind"),
      root: document.activeElement?.getAttribute("data-dashboard-root"),
    }));
    assert.equal(focusedDashRow.kind, "dashboard", "ArrowDown from Dashboards chip focuses first dashboard row");
    assert.ok(focusedDashRow.root, "focused dashboard row has root");

    // Slash shortcut jumps back to search input and filters within Dashboards.
    await page.keyboard.press("/");
    const input = page.locator(".rsp-search-input");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("rsp-search-input")), true);
    await input.fill("pulse");
    assert.equal(await page.locator(".rsp-count").innerText(), "1 of 5 dashboards");
    assert.equal(await page.locator('.rsp-row[data-space-kind="dashboard"]').count(), 1);
    await page.locator(".rsp-clear").click();
    await page.locator('[data-filter-chip="all"]').click();
    assert.equal(await page.locator(".rsp-count").innerText(), "30 spaces");

    // Search colliding Space title "roadmap": verifies disambiguating locations Northwind & Contoso.
    await input.fill("roadmap");
    const roadmapHits = await page.evaluate(() => ({
      count: document.querySelector(".rsp-count")?.textContent?.trim(),
      rows: [...document.querySelectorAll(".rsp-row")].map((el) => ({
        entry: el.dataset.spaceEntry,
        text: el.textContent.replace(/\s+/g, " ").trim(),
      })),
    }));
    assert.equal(roadmapHits.count, "2 of 30");
    assert.equal(roadmapHits.rows.length, 2);
    assert.ok(roadmapHits.rows.some((r) => /Northwind/.test(r.text)));
    assert.ok(roadmapHits.rows.some((r) => /Contoso/.test(r.text)));

    // Search in All for an ordinary dashboard finds it in the distinct Dashboards section without counting it as a Space.
    await input.fill("Weekly Pulse");
    const pulseHits = await page.evaluate(() => ({
      count: document.querySelector(".rsp-count")?.textContent?.trim(),
      spaceRows: document.querySelectorAll('.rsp-row[data-space-kind="space"]').length,
      dashRows: document.querySelectorAll('.rsp-row[data-space-kind="dashboard"]').length,
      dashEntry: document.querySelector('.rsp-row[data-space-kind="dashboard"]')?.getAttribute("data-dashboard-entry"),
    }));
    assert.equal(pulseHits.count, "1 dashboard");
    assert.equal(pulseHits.spaceRows, 0);
    assert.equal(pulseHits.dashRows, 1);
    assert.equal(pulseHits.dashEntry, "Dashboards/Weekly Pulse/pulse.html");

    // Accent-insensitive search "cafe" matches "Café Operations".
    await input.fill("cafe");
    assert.equal(await page.locator(".rsp-row").count(), 1);
    assert.match(await page.locator(".rsp-row").first().innerText(), /Café Operations/);

    // Zero-match state + Clear filters button.
    await input.fill("zzzz-no-such-space");
    assert.equal(await page.locator(".rsp-row").count(), 0);
    await page.locator(".rsp-reset-btn").click();
    assert.equal(await page.locator(".rsp-count").innerText(), "30 spaces");

    // Escape closes dialog, releases inert, and restores focus to Home opener.
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const afterEscape = await page.evaluate(() => ({
      appInert: Boolean(document.querySelector('[data-peers-app="1"]')?.inert),
      focused: document.activeElement?.getAttribute("data-focus"),
    }));
    assert.equal(afterEscape.appInert, false);
    assert.equal(afterEscape.focused, "home:spaces:all");

    // Actual UI proof: Files -> Spaces, filter navigation, and Escape focus back to Files Spaces trigger.
    await page.locator(".ar-btn.room-files").click();
    await page.waitForSelector(".room-files-spaces", WAIT);
    assert.equal(await page.locator(".room-files-spaces > span").innerText(), "30", "Files shortcut counts only Spaces");
    await page.locator(".room-files-spaces").click();
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    await page.locator('[data-filter-kind="dashboards"]').click();
    assert.equal(await page.locator(".rsp-count").innerText(), "5 dashboards");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-space-kind")), "dashboard");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const afterFilesEscape = await page.evaluate(() => ({
      appInert: Boolean(document.querySelector('[data-peers-app="1"]')?.inert),
      backOnFilesBtn: Boolean(document.activeElement?.classList.contains("room-files-spaces")),
    }));
    assert.equal(afterFilesEscape.appInert, false);
    assert.equal(afterFilesEscape.backOnFilesBtn, true, "Escape from Files -> Spaces restores focus to Files shortcut");

    // Actual UI proof: Exact Command Palette 'Spaces' command -> filter navigation -> Escape focus.
    const searchBtn = page.locator('.ar-btn[data-nav="search"]');
    await searchBtn.focus();
    await searchBtn.click();
    await page.waitForSelector(".palette.command-bar .cb-input", WAIT);
    await page.locator(".palette.command-bar .cb-input").fill("Spaces");
    await page.waitForSelector('.palette.command-bar .item[data-key="cmd:spaces"].active', WAIT);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    await page.locator('[data-filter-group="Clients"]').click();
    assert.equal(await page.locator(".rsp-count").innerText(), "9 of 30");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-filter-group")), "Clients");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const afterPaletteEscape = await page.evaluate(() => ({
      appInert: Boolean(document.querySelector('[data-peers-app="1"]')?.inert),
      focusedNotBody: Boolean(document.activeElement && document.activeElement !== document.body),
      nav: document.activeElement?.getAttribute("data-nav"),
      focusKey: document.activeElement?.getAttribute("data-focus"),
    }));
    assert.equal(afterPaletteEscape.appInert, false);
    assert.equal(afterPaletteEscape.focusedNotBody, true, "Escape from Palette -> Spaces lands on a live control");
    assert.ok(afterPaletteEscape.nav === "search" || afterPaletteEscape.focusKey === "home:spaces:all");

    // Actual UI proof: click an ordinary standalone dashboard app -> ordinary navigation, zero agent side effects.
    const botBeforeDash = await page.evaluate(async () => (await import("/web/state.ts")).store.get().botId);
    await page.locator(".room-files-spaces").click();
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    await page.locator('[data-filter-kind="dashboards"]').click();
    await page.locator('.rsp-row[data-dashboard-root="Dashboards/Weekly Pulse"]').click();
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const afterDashClick = await page.evaluate(async () => {
      const s = (await import("/web/state.ts")).store.get();
      return { route: s.route, botId: s.botId };
    });
    assert.deepEqual(afterDashClick.route, { view: "page", path: "Dashboards/Weekly Pulse/pulse.html" });
    assert.equal(afterDashClick.botId, botBeforeDash, "clicking an ordinary dashboard must not alter selected agent");

    // Also verify clicking a nested .openui ordinary dashboard via exact Palette -> Spaces.
    await searchBtn.click();
    await page.waitForSelector(".palette.command-bar .cb-input", WAIT);
    await page.locator(".palette.command-bar .cb-input").fill("Spaces");
    await page.waitForSelector('.palette.command-bar .item[data-key="cmd:spaces"].active', WAIT);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    await page.locator(".rsp-search-input").fill("metrics.openui");
    assert.equal(await page.locator('.rsp-row[data-dashboard-root="Reports/Metrics"]').count(), 1);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const openUiDashRoute = await page.evaluate(async () => (await import("/web/state.ts")).store.get().route);
    assert.deepEqual(openUiDashRoute, { view: "page", path: "Reports/Metrics/views/metrics.openui" });

    // Keyboard open of custom generated Space entry path (`board.html`) and `.openui` Space entry.
    await page.evaluate(async () => {
      const mod = await import("/web/ui/rooms-spaces.ts");
      mod.openRoomsSpaces({ query: "Custom board entry" });
    });
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const routeAfterEnter = await page.evaluate(async () => (await import("/web/state.ts")).store.get().route);
    assert.deepEqual(routeAfterEnter, { view: "page", path: "Work/Initiative 01/Space/board.html" });

    await page.evaluate(async () => {
      const mod = await import("/web/ui/rooms-spaces.ts");
      mod.openRoomsSpaces({ query: "Live OpenUI" });
    });
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    await page.keyboard.press("Enter");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const openUiRoute = await page.evaluate(async () => (await import("/web/state.ts")).store.get().route);
    assert.deepEqual(openUiRoute, { view: "page", path: "Work/Initiative 03/Space/index.openui" });

    // Night theme verification on Home + dialog (including Dashboards).
    await page.evaluate(async () => {
      const st = await import("/web/state.ts");
      st.setTheme("night");
      st.go({ view: "today" });
    });
    await page.waitForSelector(".rooms-home .room-spaces", WAIT);
    await page.locator('[data-focus="home:spaces:group:Clients"]').click();
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    const nightClients = await page.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      count: document.querySelector(".rsp-count")?.textContent?.trim(),
      pressed: document.querySelector('[data-filter-group="Clients"]')?.getAttribute("aria-pressed"),
      hasDashChip: Boolean(document.querySelector('[data-filter-kind="dashboards"]')),
    }));
    assert.equal(nightClients.theme, "night");
    assert.equal(nightClients.count, "9 of 30");
    assert.equal(nightClients.pressed, "true");
    assert.equal(nightClients.hasDashChip, true);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });

    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // ---------------------------------------------------------------- 3. Narrow 320px phone (touch, long Space & Dashboard titles, Files -> Spaces)
  await step("320px narrow phone has zero sideways overflow, >=44px targets, long Space & Dashboard titles, and touch Files -> Spaces", async () => {
    const { ctx, page, errors } = await fx.connect(browser, {
      width: 320,
      height: 660,
      hasTouch: true,
      isMobile: true,
    });
    await page.waitForSelector(".rooms-home .room-spaces", WAIT);

    const homeFit = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      targets: [...document.querySelectorAll(".room-spaces button")].map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.textContent.trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) };
      }),
    }));
    assert.ok(homeFit.scrollW <= homeFit.innerW + 1, `Home horizontal overflow at 320px: ${homeFit.scrollW} > ${homeFit.innerW}`);
    for (const t of homeFit.targets) assert.ok(t.h >= 44, `Home target < 44px: ${JSON.stringify(t)}`);

    await page.locator('[data-focus="home:spaces:all"]').tap();
    await page.waitForSelector(".rsp-sheet.is-sheet", WAIT);

    // Search the very long unbroken Space title to verify zero horizontal overflow in sheet.
    await page.locator(".rsp-search-input").fill("EnterpriseInfrastructure");
    const sheetFit = await page.evaluate(() => {
      const sheet = document.querySelector(".rsp-sheet");
      const r = sheet.getBoundingClientRect();
      const closeR = document.querySelector(".rsp-close").getBoundingClientRect();
      const clearR = document.querySelector(".rsp-clear").getBoundingClientRect();
      const rowR = document.querySelector(".rsp-row").getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        sheetOverflow: sheet.scrollWidth > sheet.clientWidth + 1,
        sheetRight: Math.round(r.right),
        innerW: window.innerWidth,
        closeMin: Math.min(Math.round(closeR.width), Math.round(closeR.height)),
        clearMin: Math.min(Math.round(clearR.width), Math.round(clearR.height)),
        rowH: Math.round(rowR.height),
      };
    });

    assert.equal(sheetFit.docOverflow, false, "no document overflow at 320px");
    assert.equal(sheetFit.sheetOverflow, false, "no sheet overflow with long unbroken Space title at 320px");
    assert.ok(sheetFit.sheetRight <= sheetFit.innerW + 1);
    assert.ok(sheetFit.closeMin >= 44, `close button >= 44px (${sheetFit.closeMin})`);
    assert.ok(sheetFit.clearMin >= 44, `clear button >= 44px (${sheetFit.clearMin})`);
    assert.ok(sheetFit.rowH >= 44, `row >= 44px (${sheetFit.rowH})`);

    // Clear search, touch-tap Dashboards filter, and verify the very long unbroken Dashboard title fits cleanly at 320px.
    await page.locator(".rsp-clear").tap();
    await page.locator('[data-filter-kind="dashboards"]').tap();
    await page.locator(".rsp-search-input").fill("QuarterlyReviewAndCross");
    const longDashFit = await page.evaluate(() => {
      const sheet = document.querySelector(".rsp-sheet");
      const chipR = document.querySelector('[data-filter-kind="dashboards"]').getBoundingClientRect();
      const row = document.querySelector('.rsp-row[data-space-kind="dashboard"]');
      const rowR = row.getBoundingClientRect();
      return {
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        sheetOverflow: sheet.scrollWidth > sheet.clientWidth + 1,
        chipH: Math.round(chipR.height),
        rowH: Math.round(rowR.height),
        rowW: Math.round(rowR.width),
        sheetW: Math.round(sheet.clientWidth),
      };
    });
    assert.equal(longDashFit.docOverflow, false, "no doc overflow with long Dashboard title at 320px");
    assert.equal(longDashFit.sheetOverflow, false, "no sheet overflow with long Dashboard title at 320px");
    assert.ok(longDashFit.chipH >= 44, `Dashboards chip >= 44px (${longDashFit.chipH})`);
    assert.ok(longDashFit.rowH >= 44, `Dashboard row >= 44px (${longDashFit.rowH})`);
    assert.ok(longDashFit.rowW <= longDashFit.sheetW + 1);

    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });

    // Phone Files tab -> Spaces shortcut -> tap ordinary dashboard app.
    await page.locator('.tabbar [data-tab="files"]').tap();
    await page.waitForSelector(".room-files-spaces", WAIT);
    assert.equal(await page.locator(".room-files-spaces > span").innerText(), "30");
    await page.locator(".room-files-spaces").tap();
    await page.waitForSelector(".rsp-sheet.is-sheet", WAIT);
    await page.locator('[data-filter-kind="dashboards"]').tap();
    await page.locator('.rsp-row[data-dashboard-root="Work/Initiative 01/Estimator"]').tap();
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    const phoneDashRoute = await page.evaluate(async () => (await import("/web/state.ts")).store.get().route);
    assert.deepEqual(phoneDashRoute, { view: "page", path: "Work/Initiative 01/Estimator/index.html" });

    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // ---------------------------------------------------------------- 4. Duo closed-portrait cover rail
  await step("Duo closed-portrait keeps <=3 Home shortcuts and sheet/scrim clear of the 84pt cover rail", async () => {
    const { ctx, page, errors } = await fx.connect(browser, {
      width: 466,
      height: 678,
      query: "duo=closed-portrait&duoRail=right",
      hasTouch: true,
      isMobile: true,
    });
    await page.waitForSelector(".rooms-home .room-spaces", WAIT);
    const shortcutCount = await page.locator(".room-space-row").count();
    assert.ok(shortcutCount >= 1 && shortcutCount <= 3, `expected <=3 shortcuts on Duo cover, got ${shortcutCount}`);

    await page.locator('[data-focus="home:spaces:all"]').click();
    await page.waitForSelector(".rsp-sheet", WAIT);
    const geom = await page.evaluate(() => {
      const sheet = document.querySelector(".rsp-sheet").getBoundingClientRect();
      const scrim = document.querySelector(".rsp-scrim").getBoundingClientRect();
      return { sheetRight: sheet.right, scrimRight: scrim.right, maxRight: window.innerWidth - 84 };
    });
    assert.ok(geom.sheetRight <= geom.maxRight + 1, `sheet must clear 84pt cover rail: ${JSON.stringify(geom)}`);
    assert.ok(geom.scrimRight <= geom.maxRight + 1, `scrim must clear 84pt cover rail: ${JSON.stringify(geom)}`);

    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // ---------------------------------------------------------------- 5. Duo folded-book
  await step("Duo folded-book renders Spaces in right pane and confines dialog to left segment", async () => {
    const { ctx, page, errors } = await fx.connect(browser, {
      width: 951,
      height: 600,
      query: "duo=folded-book",
      hasTouch: true,
    });
    await page.waitForSelector(".rooms-book .room-spaces", WAIT);
    await page.locator('.rooms-book [data-focus="home:spaces:all"]').click();
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    const geom = await page.evaluate(async () => {
      const duo = (await import("/web/state.ts")).store.get().duo;
      const sheet = document.querySelector(".rsp-sheet").getBoundingClientRect();
      const leftMax = duo.segments?.[0]?.width ?? Math.floor((window.innerWidth - duo.hingePx) / 2);
      return { sheetLeft: sheet.left, sheetRight: sheet.right, leftMax };
    });
    assert.ok(geom.sheetLeft >= 0 && geom.sheetRight <= geom.leftMax + 1, `dialog must stay in left book segment: ${JSON.stringify(geom)}`);

    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // ---------------------------------------------------------------- 6. Duo folded-l
  await step("Duo folded-l confines All spaces dialog to the lower segment without crossing hinge", async () => {
    const { ctx, page, errors } = await fx.connect(browser, {
      width: 669,
      height: 867,
      query: "duo=folded-l",
      hasTouch: true,
    });
    await page.waitForSelector(".rooms-home .room-spaces", WAIT);
    await page.evaluate(async () => {
      const mod = await import("/web/ui/rooms-spaces.ts");
      mod.openRoomsSpaces({});
    });
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    const geom = await page.evaluate(async () => {
      const duo = (await import("/web/state.ts")).store.get().duo;
      const sheet = document.querySelector(".rsp-sheet").getBoundingClientRect();
      const lowerTop = duo.segments?.[1]?.top ?? (window.innerHeight - Math.floor((window.innerHeight - duo.hingePx) / 2));
      return { sheetTop: sheet.top, sheetBottom: sheet.bottom, lowerTop, innerH: window.innerHeight };
    });
    assert.ok(geom.sheetTop >= lowerTopBound(geom.lowerTop) && geom.sheetBottom <= geom.innerH + 1,
      `dialog must stay in lower L-mode segment: ${JSON.stringify(geom)}`);

    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    assert.deepEqual(errors, []);
    await ctx.close();
  });

  // ---------------------------------------------------------------- 7. Member viewer permissions
  await step("member viewer respects real permissions and hidden paths without errors", async () => {
    const member = fx.app.createUser("Jo", "member");
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 820 },
      timezoneId: "America/Los_Angeles",
      serviceWorkers: "block",
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const pairRes = await ctx.request.post(`${fx.origin}/api/pair`, {
      data: { code: fx.server.createPairingCode(member.id), name: "Member browser" },
      headers: { "X-Peers": "1" },
    });
    assert.equal(pairRes.status(), 200);
    await page.clock.install({ time: new Date(INSTANT) });
    await page.goto(`${fx.origin}/?rooms=all#/today`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".rooms-home .room-spaces", WAIT);
    assert.equal((await page.locator(".room-spaces-all").innerText()).trim(), "All 30");
    assert.equal(
      await page.evaluate(() => /Classified|HiddenBoard|BrokenDash|Orphaned/.test(document.body.textContent ?? "")),
      false,
    );
    await page.locator('[data-focus="home:spaces:all"]').click();
    await page.waitForSelector(".rsp-sheet.is-dialog", WAIT);
    assert.equal(await page.locator(".rsp-count").innerText(), "30 spaces");
    assert.equal(await page.locator('.rsp-row[data-space-kind="dashboard"]').count(), 5);
    assert.equal(
      await page.evaluate(() => /Classified|HiddenBoard|BrokenDash|Orphaned/.test(document.querySelector(".rsp-sheet")?.textContent ?? "")),
      false,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rsp-sheet", { state: "detached", ...WAIT });
    assert.deepEqual(errors, []);
    await ctx.close();
  });
} finally {
  await browser.close();
  await fx.close();
}

function lowerTopBound(top) {
  return top - 1;
}

const failed = results.filter(([ok]) => ok !== "✔");
console.log(`\nrooms-spaces-check: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
