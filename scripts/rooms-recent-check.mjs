#!/usr/bin/env node
/**
 * Focused synthetic Playwright probe for contract #24 (ADR 0049: keep recent notes visible during dashboard updates).
 * Uses scripts/rooms-fixture.mjs and supports ROOMS_BROWSER ("chromium" | "webkit") and
 * PEERS_ROOMS_ASSETS ("source" | "built") with zero runtime module imports.
 *
 * Covers desktop (1440x900), narrow touch phone (320x568), uncapped/single-list edge cases, and legacy (?rooms=off):
 * - synthetic demo vault with hidden files + 40 dashboard html/css/manifest files newer than 34 visible notes (.md/.org/.markdown)
 * - real /api/today?rooms=1 and /api/today responses with realistic unread state (created + modified, real authors, tie-break)
 * - Rooms Home starts on Notes, toggles to All files and back without marking anything seen
 * - accurate 4-row initial preview, expansion counts, and independent 30-item caps + cap captions
 * - stable focus after clicking or keyboard-activating the Notes / All files toggle
 * - opening a note marks only that note seen and returning via Back refreshes the list and slides the 31st unread note in
 * - choice kept for the Home visit on Back, skipped switch when lists coincide, and ?rooms=off original fallback
 * - zero page errors, zero horizontal overflow, and >=44px toggle targets at 320px
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright PEERS_ROOMS_ASSETS=source node --experimental-strip-types --no-warnings scripts/rooms-recent-check.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, instant, playwright } from "./rooms-fixture.mjs";

const WAIT = { timeout: 10_000 };
const FIRST_LOAD = { timeout: 25_000 };
const DEADLINE_MS = 180_000;
const watchdog = setTimeout(() => {
  console.error(`rooms-recent-check: timed out after ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

const HIDDEN_COUNT = 12;
const DASHBOARD_DIR_COUNT = 13; // 13 * 3 + 1 extra manifest = 40 dashboard files
const NOTE_COUNT = 34;
const NOTE_EXTS = ["md", "org", "markdown"];

const HIDDEN_PATHS = Array.from({ length: HIDDEN_COUNT }, (_, i) =>
  `Hidden/Secret-${String(i).padStart(2, "0")}.${i % 2 === 0 ? "org" : "md"}`,
);

const DASHBOARD_PATHS = [];
for (let d = 0; d < DASHBOARD_DIR_COUNT; d++) {
  const id = String(d).padStart(2, "0");
  const base = `Dashboards/Pulse-${id}`;
  DASHBOARD_PATHS.push(
    `${base}/index.html`,
    `${base}/theme.css`,
    `${base}/peers.app.json`,
  );
}
DASHBOARD_PATHS.push("Dashboards/Pulse-00/manifest.json");
assert.equal(DASHBOARD_PATHS.length, 40);

const NOTE_PATHS = Array.from({ length: NOTE_COUNT }, (_, i) => {
  const id = String(i).padStart(2, "0");
  return `Notes/Note-${id}.${NOTE_EXTS[i % NOTE_EXTS.length]}`;
});

function isoMinutesBefore(baseIso, minutes) {
  return new Date(Date.parse(baseIso) - minutes * 60_000).toISOString();
}

function makeNoteBody(index, path) {
  const id = String(index).padStart(2, "0");
  if (path.endsWith(".org")) {
    return `#+TITLE: Recent Note ${id}\n\n* Summary\nVisible unread org note ${id} for recent-changes probe.\n`;
  }
  return `# Recent Note ${id}\n\nVisible unread markdown note ${id} for recent-changes probe.\n`;
}

function makeDashboardContent(path) {
  if (path.endsWith(".html")) {
    const name = path.split("/")[1];
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name}</title><link rel="stylesheet" href="theme.css"></head><body><main><h1>${name}</h1><p>Dashboard build artifact.</p></main></body></html>\n`;
  }
  if (path.endsWith(".css")) {
    return `:root { --pulse-accent: #1d5b79; }\nbody { margin: 0; font-family: system-ui, sans-serif; color: #1d2b35; }\n`;
  }
  if (path.endsWith("peers.app.json")) {
    const name = path.split("/")[1];
    return JSON.stringify({ name, entry: "index.html" }, null, 2) + "\n";
  }
  return JSON.stringify({ name: "Pulse 00", short_name: "Pulse00", display: "standalone" }, null, 2) + "\n";
}

const fx = await fixture({
  prepare(vault) {
    mkdirSync(join(vault, "Hidden"), { recursive: true });
    mkdirSync(join(vault, "Notes"), { recursive: true });
    for (let d = 0; d < DASHBOARD_DIR_COUNT; d++) {
      mkdirSync(join(vault, "Dashboards", `Pulse-${String(d).padStart(2, "0")}`), { recursive: true });
    }
    for (const rel of HIDDEN_PATHS) {
      writeFileSync(join(vault, rel), `# Hidden ${rel}\nNot visible on Home.\n`, "utf8");
    }
    for (const rel of DASHBOARD_PATHS) {
      writeFileSync(join(vault, rel), makeDashboardContent(rel), "utf8");
    }
    for (let i = 0; i < NOTE_PATHS.length; i++) {
      writeFileSync(join(vault, NOTE_PATHS[i]), makeNoteBody(i, NOTE_PATHS[i]), "utf8");
    }
  },
});

const engine = process.env.ROOMS_BROWSER || "chromium";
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

function recentCard(page) {
  return page.locator(".rooms-home section.card.home-card", {
    has: page.locator("h2.sec", { hasText: /^Recent changes$/ }),
  });
}

async function readRecentCard(page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll(".rooms-home section.card.home-card")];
    const card = cards.find((el) => el.querySelector("h2.sec")?.textContent?.trim() === "Recent changes");
    if (!card) return null;
    const filter = card.querySelector(".room-recent-filter");
    const notesBtn = card.querySelector('button[data-focus="home:recent:notes"]');
    const filesBtn = card.querySelector('button[data-focus="home:recent:files"]');
    const cap = card.querySelector(".room-recent-head p")?.textContent?.trim() ?? null;
    const moreBtn = card.querySelector('button[data-focus="home:changes:more"]');
    const seenBtn = card.querySelector('button[data-focus="home:changes:seen"]');
    const rows = [...card.querySelectorAll(".queue-row")].map((row) => {
      const btn = row.querySelector('button[data-focus^="home:change:"]');
      const focusKey = btn?.getAttribute("data-focus") ?? "";
      return {
        path: focusKey.startsWith("home:change:") ? focusKey.slice("home:change:".length) : "",
        title: row.querySelector(".body .t")?.textContent?.trim() ?? "",
        detail: row.querySelector(".body .d")?.textContent?.trim() ?? "",
        age: row.querySelector(".age")?.textContent?.trim() ?? "",
      };
    });
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const activeFocus = active?.getAttribute("data-focus") ?? null;
    const activeConnected = Boolean(active?.isConnected);
    const notesRect = notesBtn?.getBoundingClientRect() ?? null;
    const filesRect = filesBtn?.getBoundingClientRect() ?? null;
    const cardRect = card.getBoundingClientRect();
    return {
      hasFilter: Boolean(filter),
      filterRole: filter?.getAttribute("role") ?? null,
      filterLabel: filter?.getAttribute("aria-label") ?? null,
      notesPressed: notesBtn?.getAttribute("aria-pressed") ?? null,
      filesPressed: filesBtn?.getAttribute("aria-pressed") ?? null,
      notesBox: notesRect ? { x: notesRect.x, y: notesRect.y, width: notesRect.width, height: notesRect.height, right: notesRect.right } : null,
      filesBox: filesRect ? { x: filesRect.x, y: filesRect.y, width: filesRect.width, height: filesRect.height, right: filesRect.right } : null,
      cap,
      moreText: moreBtn?.textContent?.trim() ?? null,
      hasSeenAll: Boolean(seenBtn),
      rows,
      activeFocus,
      activeConnected,
      cardOverflow: card.scrollWidth > card.clientWidth + 1,
      cardRight: cardRect.right,
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      vw: window.innerWidth,
    };
  });
}

function trackSeenCalls(page) {
  const calls = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (req.method() === "POST" && (url.pathname === "/api/seen" || url.pathname === "/api/seen/all")) {
      let body = null;
      try { body = req.postDataJSON(); } catch { body = req.postData(); }
      calls.push({ path: url.pathname, body });
    }
  });
  return calls;
}

function assertCleanGeometry(state, where, { narrow = false } = {}) {
  assert.equal(state.docOverflow, false, `${where}: no document horizontal overflow`);
  assert.equal(state.cardOverflow, false, `${where}: no Recent changes card horizontal overflow`);
  assert.ok(state.cardRight <= state.vw + 1, `${where}: Recent changes card fits viewport (${state.cardRight} <= ${state.vw})`);
  if (state.hasFilter) {
    assert.ok(state.notesBox && state.filesBox, `${where}: both filter buttons have geometry`);
    assert.ok(state.notesBox.right <= state.vw + 0.5, `${where}: Notes button stays inside viewport`);
    assert.ok(state.filesBox.right <= state.vw + 0.5, `${where}: All files button stays inside viewport`);
    assert.ok(state.notesBox.right <= state.filesBox.x + 1, `${where}: Notes and All files buttons do not overlap`);
    if (narrow) {
      assert.ok(state.notesBox.height >= 44, `${where}: Notes button >=44px tall (${state.notesBox.height})`);
      assert.ok(state.filesBox.height >= 44, `${where}: All files button >=44px tall (${state.filesBox.height})`);
    }
  }
}

let browser;
try {
  const { app } = fx;
  const hiddenLayout = [...new Set([...(app.layout.hidden ?? []), "Hidden"])];
  app.updateLayout({ ...app.layout, hidden: hiddenLayout });

  const desktopUser = app.primaryOwnerId;
  const phoneUser = app.createUser("Rin", "owner").id;
  const mixedShortUser = app.createUser("Tessa", "member").id;
  const notesOnlyUser = app.createUser("Owen", "member").id;
  const filesOnlyUser = app.createUser("Mina", "member").id;
  const legacyUser = app.createUser("Pat", "owner").id;
  const botAuthor = app.registry.list().find((b) => b.def.kind !== "vault")?.def.id ?? "external";

  // Set deterministic timestamps and authors on the synthetic vault files:
  // Hidden (newest) > Dashboards (next 40) > Notes (next 34, with an explicit timestamp tie on Note-03 & Note-04).
  const updateFile = app.db.prepare("UPDATE vault_files SET updated_at = ?, author = ?, outside_scope = 0 WHERE path = ?");
  let minuteOffset = 2;
  for (const rel of HIDDEN_PATHS) {
    updateFile.run(isoMinutesBefore(instant, minuteOffset++), "external", rel);
  }
  for (let i = 0; i < DASHBOARD_PATHS.length; i++) {
    const author = i % 3 === 0 ? botAuthor : "external";
    updateFile.run(isoMinutesBefore(instant, minuteOffset++), author, DASHBOARD_PATHS[i]);
  }
  for (let i = 0; i < NOTE_PATHS.length; i++) {
    // Note-03 and Note-04 intentionally share updated_at to verify path-ascending tie breaking.
    const slot = i === 4 ? minuteOffset - 1 : minuteOffset++;
    const author = i % 3 === 0 ? "external" : i % 3 === 1 ? `user:${phoneUser}` : botAuthor;
    updateFile.run(isoMinutesBefore(instant, slot), author, NOTE_PATHS[i]);
  }

  // Inject realistic unread state per user: mix of brand-new (no seen row -> created: true)
  // and modified (older seen hash -> created: false). Leave unrelated demo vault files seen.
  const delSeen = app.db.prepare("DELETE FROM vault_user_seen WHERE user_id = ? AND path = ?");
  const staleSeen = app.db.prepare("UPDATE vault_user_seen SET hash = ? WHERE user_id = ? AND path = ?");
  function seedUnread(userId, { hidden = [], dashboards = [], notes = [] }) {
    for (const rel of hidden) delSeen.run(userId, rel);
    for (let i = 0; i < dashboards.length; i++) {
      if (i % 2 === 0) delSeen.run(userId, dashboards[i]);
      else staleSeen.run(`prev-dashboard-hash-${i}`, userId, dashboards[i]);
    }
    for (let i = 0; i < notes.length; i++) {
      if (i % 2 === 0) delSeen.run(userId, notes[i]);
      else staleSeen.run(`prev-note-hash-${i}`, userId, notes[i]);
    }
  }

  seedUnread(desktopUser, { hidden: HIDDEN_PATHS, dashboards: DASHBOARD_PATHS, notes: NOTE_PATHS });
  seedUnread(phoneUser, { hidden: HIDDEN_PATHS, dashboards: DASHBOARD_PATHS, notes: NOTE_PATHS });
  // 25 dashboards + 7 notes = 32 unread visible files: All files caps at 30 (25 dashboards + 5 newest notes),
  // proving All files includes notes while Notes stays uncapped at 7.
  seedUnread(mixedShortUser, { hidden: HIDDEN_PATHS, dashboards: DASHBOARD_PATHS.slice(0, 25), notes: NOTE_PATHS.slice(0, 7) });
  seedUnread(notesOnlyUser, { hidden: HIDDEN_PATHS, dashboards: [], notes: NOTE_PATHS.slice(0, 6) });
  seedUnread(filesOnlyUser, { hidden: HIDDEN_PATHS, dashboards: DASHBOARD_PATHS.slice(0, 6), notes: [] });
  seedUnread(legacyUser, { hidden: HIDDEN_PATHS, dashboards: DASHBOARD_PATHS, notes: NOTE_PATHS });

  browser = await playwright()[engine].launch();

  // ------------------------------------------------------------ Desktop (1440x900) in Rooms
  const desktop = await fx.connect(browser, { width: 1440, height: 900, user: desktopUser, rooms: "all", hash: "#/today" });
  const desktopSeen = trackSeenCalls(desktop.page);
  try {
    await step("desktop: actual /api/today?rooms=1 separates 30 unread notes from 30 newer dashboard files and excludes hidden", async () => {
      const res = await desktop.ctx.request.get(fx.origin + "/api/today?rooms=1");
      assert.equal(res.status(), 200);
      const data = await res.json();
      assert.equal(data.changes.length, 30, "changes capped at 30");
      assert.ok(data.changes.every((c) => c.path.startsWith("Dashboards/")), "all 30 newest visible files are dashboard artifacts");
      assert.ok(data.changes.some((c) => c.path.endsWith(".html")) && data.changes.some((c) => c.path.endsWith(".css")) && data.changes.some((c) => c.path.endsWith(".json")),
        "dashboard sample includes html, css, and manifest json");
      assert.ok(data.changes.every((c) => !c.path.startsWith("Hidden/")), "hidden files excluded before limit");
      assert.equal(data.recent_notes?.length, 30, "recent_notes independently capped at 30");
      assert.deepEqual(data.recent_notes.map((c) => c.path), NOTE_PATHS.slice(0, 30), "exact order including timestamp tie-break");
      assert.ok(data.recent_notes.every((c) => c.kind === "page"), "recent_notes contains only normal page kind");
      assert.equal(data.recent_notes[0].created, true, "Note-00 keeps created=true");
      assert.equal(data.recent_notes[1].created, false, "Note-01 keeps created=false");
      assert.equal(data.recent_notes[1].author, `user:${phoneUser}`, "Note-01 keeps recorded author");
      assert.equal(data.recent_notes[1].author_name, "Rin", "Note-01 keeps recorded author_name");
      assert.equal(data.recent_notes[3].at, data.recent_notes[4].at, "Note-03 and Note-04 share timestamp");
    });

    await step("desktop: Rooms Home starts on Notes with 4 rows, cap caption, no Mark all seen, and clean layout", async () => {
      await recentCard(desktop.page).locator(".room-recent-filter").waitFor(FIRST_LOAD);
      const state = await readRecentCard(desktop.page);
      assert.ok(state, "Recent changes card rendered");
      assert.equal(state.hasFilter, true);
      assert.equal(state.filterRole, "group");
      assert.equal(state.filterLabel, "Recent changes");
      assert.equal(state.notesPressed, "true", "starts on Notes");
      assert.equal(state.filesPressed, "false");
      assert.equal(state.cap, "Latest 30 unread notes");
      assert.equal(state.hasSeenAll, false, "Rooms Home omits Mark all seen");
      assert.equal(state.moreText, "Show 26 more");
      assert.deepEqual(state.rows.map((r) => r.path), NOTE_PATHS.slice(0, 4));
      assert.ok(state.rows[0].detail.startsWith("New outside Peers"), `Note-00 detail preserves created/author: ${state.rows[0].detail}`);
      assert.ok(state.rows[1].detail.startsWith("Changed by Rin"), `Note-01 detail preserves modified/author: ${state.rows[1].detail}`);
      assertCleanGeometry(state, "desktop Notes initial");
    });

    await step("desktop: All files toggle and keyboard return preserve stable focus and mark nothing seen", async () => {
      const beforePayload = await (await desktop.ctx.request.get(fx.origin + "/api/today?rooms=1")).json();

      await desktop.page.locator('button[data-focus="home:recent:files"]').click();
      await desktop.page.waitForFunction(
        () => document.querySelector('button[data-focus="home:recent:files"]')?.getAttribute("aria-pressed") === "true"
          && document.activeElement?.getAttribute("data-focus") === "home:recent:files",
        null,
        WAIT,
      );
      const filesState = await readRecentCard(desktop.page);
      assert.equal(filesState.notesPressed, "false");
      assert.equal(filesState.filesPressed, "true");
      assert.equal(filesState.activeFocus, "home:recent:files", "focus stays stably on All files button after click");
      assert.equal(filesState.activeConnected, true);
      assert.equal(filesState.cap, "Latest 30 unread files");
      assert.equal(filesState.moreText, "Show 26 more");
      assert.deepEqual(filesState.rows.map((r) => r.path), DASHBOARD_PATHS.slice(0, 4));
      assertCleanGeometry(filesState, "desktop All files collapsed");

      // Keyboard-activate Notes button and verify stable focus.
      const notesBtn = desktop.page.locator('button[data-focus="home:recent:notes"]');
      await notesBtn.focus();
      await desktop.page.keyboard.press("Enter");
      await desktop.page.waitForFunction(
        () => document.querySelector('button[data-focus="home:recent:notes"]')?.getAttribute("aria-pressed") === "true"
          && document.activeElement?.getAttribute("data-focus") === "home:recent:notes",
        null,
        WAIT,
      );
      const notesAgain = await readRecentCard(desktop.page);
      assert.equal(notesAgain.activeFocus, "home:recent:notes", "focus stays stably on Notes button after keyboard toggle");
      assert.equal(notesAgain.cap, "Latest 30 unread notes");
      assert.deepEqual(notesAgain.rows.map((r) => r.path), NOTE_PATHS.slice(0, 4));
      assert.deepEqual(desktopSeen, [], "switching between Notes and All files must not POST /api/seen");

      const afterPayload = await (await desktop.ctx.request.get(fx.origin + "/api/today?rooms=1")).json();
      assert.deepEqual(afterPayload.changes.map((c) => c.path), beforePayload.changes.map((c) => c.path));
      assert.deepEqual(afterPayload.recent_notes.map((c) => c.path), beforePayload.recent_notes.map((c) => c.path));
    });

    await step("desktop: opening Note-00 marks only that note seen and Back refreshes Notes and shifts Note-30 into the 30-cap", async () => {
      const seenDone = desktop.page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/seen" && res.request().method() === "POST" && res.status() === 200,
        WAIT,
      );
      await desktop.page.locator(`button[data-focus="home:change:${NOTE_PATHS[0]}"]`).click();
      await desktop.page.locator(".page-body").getByText("Visible unread markdown note 00", { exact: false }).waitFor(WAIT);
      await seenDone;

      assert.equal(desktopSeen.length, 1, "exactly one /api/seen call when opening one note");
      assert.equal(desktopSeen[0].path, "/api/seen");
      assert.equal(desktopSeen[0].body?.path, NOTE_PATHS[0]);

      const todayRefresh = desktop.page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/today" && res.status() === 200,
        WAIT,
      );
      await desktop.page.goBack();
      const refreshRes = await todayRefresh;
      const refreshUrl = new URL(refreshRes.url());
      assert.equal(refreshUrl.searchParams.get("rooms"), "1", "Rooms Home refreshes via /api/today?rooms=1");

      await desktop.page.waitForFunction(
        (expectedFirst) => {
          const btn = document.querySelector('.rooms-home button[data-focus^="home:change:"]');
          return btn?.getAttribute("data-focus") === "home:change:" + expectedFirst;
        },
        NOTE_PATHS[1],
        WAIT,
      );
      const returned = await readRecentCard(desktop.page);
      assert.equal(returned.notesPressed, "true", "Notes filter remains active on Back");
      assert.deepEqual(returned.rows.map((r) => r.path), NOTE_PATHS.slice(1, 5));
      assert.equal(returned.moreText, "Show 26 more", "31st unread note fills the 30-note cap");
      assert.equal(returned.cap, "Latest 30 unread notes");

      // Confirm viewer isolation: phoneUser still has Note-00 unread.
      const phoneToday = app.today(phoneUser, { rooms: true });
      assert.equal(phoneToday.recent_notes?.[0]?.path, NOTE_PATHS[0], "opening a note as Sam does not mark it seen for Rin");
    });

    await step("desktop: expanding Notes shows 30 notes (Note-01..Note-30), focuses 5th row, and All files shows 30 dashboards", async () => {
      await desktop.page.locator('button[data-focus="home:changes:more"]').click();
      await desktop.page.waitForFunction(
        () => document.querySelectorAll('.rooms-home button[data-focus^="home:change:"]').length === 30,
        null,
        WAIT,
      );
      const expandedNotes = await readRecentCard(desktop.page);
      assert.equal(expandedNotes.rows.length, 30, "expanded Notes capped at 30");
      assert.equal(expandedNotes.moreText, null, "Show more button removed after expansion");
      assert.deepEqual(expandedNotes.rows.map((r) => r.path), NOTE_PATHS.slice(1, 31), "Note-30 entered cap; Note-31..33 excluded");
      assert.equal(expandedNotes.activeFocus, `home:change:${NOTE_PATHS[5]}`, "focus moves to first newly revealed row");
      assertCleanGeometry(expandedNotes, "desktop Notes expanded");

      await desktop.page.locator('button[data-focus="home:recent:files"]').click();
      await desktop.page.waitForFunction(
        (firstDash) => document.querySelector('button[data-focus="home:recent:files"]')?.getAttribute("aria-pressed") === "true"
          && document.querySelector('.rooms-home button[data-focus^="home:change:"]')?.getAttribute("data-focus") === "home:change:" + firstDash,
        DASHBOARD_PATHS[0],
        WAIT,
      );
      const expandedFiles = await readRecentCard(desktop.page);
      assert.equal(expandedFiles.activeFocus, "home:recent:files", "focus stays stably on All files after toggle");
      assert.equal(expandedFiles.rows.length, 30, "All files capped at 30");
      assert.deepEqual(expandedFiles.rows.map((r) => r.path), DASHBOARD_PATHS.slice(0, 30));
      assert.equal(desktopSeen.length, 1, "expanding and switching marks nothing additional seen");
      assertCleanGeometry(expandedFiles, "desktop All files expanded");
    });

    assert.deepEqual(desktop.errors, [], `desktop page errors: ${desktop.errors.join("; ")}`);
  } finally {
    await desktop.ctx.close();
  }

  // ------------------------------------------------------------ 320px Phone in Rooms
  const phone = await fx.connect(browser, {
    width: 320, height: 568, hasTouch: true, isMobile: true,
    user: phoneUser, rooms: "all", hash: "#/today",
  });
  const phoneSeen = trackSeenCalls(phone.page);
  try {
    await step("320px phone: Notes first, 44px touch targets, All files toggle & expansion, zero overflow, nothing marked seen", async () => {
      await recentCard(phone.page).locator(".room-recent-filter").waitFor(FIRST_LOAD);
      const initial = await readRecentCard(phone.page);
      assert.ok(initial, "Recent changes card rendered at 320px");
      assert.equal(initial.notesPressed, "true");
      assert.equal(initial.filesPressed, "false");
      assert.equal(initial.cap, "Latest 30 unread notes");
      assert.equal(initial.moreText, "Show 26 more");
      assert.deepEqual(initial.rows.map((r) => r.path), NOTE_PATHS.slice(0, 4));
      assertCleanGeometry(initial, "320px Notes initial", { narrow: true });

      // Toggle to All files before expanding, verify 4 rows + Show 26 more + stable focus + zero overflow.
      await phone.page.locator('button[data-focus="home:recent:files"]').click();
      await phone.page.waitForFunction(
        () => document.querySelector('button[data-focus="home:recent:files"]')?.getAttribute("aria-pressed") === "true"
          && document.activeElement?.getAttribute("data-focus") === "home:recent:files",
        null,
        WAIT,
      );
      const filesCollapsed = await readRecentCard(phone.page);
      assert.equal(filesCollapsed.filesPressed, "true");
      assert.equal(filesCollapsed.activeFocus, "home:recent:files", "320px focus stays on All files button");
      assert.equal(filesCollapsed.cap, "Latest 30 unread files");
      assert.equal(filesCollapsed.moreText, "Show 26 more");
      assert.deepEqual(filesCollapsed.rows.map((r) => r.path), DASHBOARD_PATHS.slice(0, 4));
      assertCleanGeometry(filesCollapsed, "320px All files collapsed", { narrow: true });

      // Expand All files directly from 4 -> 30 rows at 320px.
      await phone.page.locator('button[data-focus="home:changes:more"]').click();
      await phone.page.waitForFunction(
        () => document.querySelectorAll('.rooms-home button[data-focus^="home:change:"]').length === 30,
        null,
        WAIT,
      );
      const filesExpanded = await readRecentCard(phone.page);
      assert.equal(filesExpanded.rows.length, 30, "320px All files expands to 30");
      assert.equal(filesExpanded.moreText, null);
      assert.deepEqual(filesExpanded.rows.map((r) => r.path), DASHBOARD_PATHS.slice(0, 30));
      assert.equal(filesExpanded.activeFocus, `home:change:${DASHBOARD_PATHS[4]}`, "focus moves to 5th dashboard row");
      assertCleanGeometry(filesExpanded, "320px All files expanded", { narrow: true });
      assert.deepEqual(phoneSeen, [], "320px switching and expanding marks nothing seen");
    });

    await step("320px phone: keep All files choice across file open + Back, and Note open + Back refreshes Notes", async () => {
      // Open a manifest file while on All files, then go Back: All files stays selected for this Home visit.
      const manifestPath = DASHBOARD_PATHS[2]; // Dashboards/Pulse-00/peers.app.json (kind: "text")
      const manifestSeen = phone.page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/seen" && res.request().method() === "POST" && res.status() === 200,
        WAIT,
      );
      await phone.page.locator(`button[data-focus="home:change:${manifestPath}"]`).click();
      await phone.page.locator(".page-body .plain-text").getByText('"entry": "index.html"', { exact: false }).waitFor(WAIT);
      await manifestSeen;

      const backToFiles = phone.page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/today" && res.status() === 200,
        WAIT,
      );
      await phone.page.goBack();
      await backToFiles;
      await phone.page.waitForFunction(
        (seenPath) => document.querySelector('button[data-focus="home:recent:files"]')?.getAttribute("aria-pressed") === "true"
          && !document.querySelector(`button[data-focus="home:change:${seenPath}"]`),
        manifestPath,
        WAIT,
      );
      const afterManifestBack = await readRecentCard(phone.page);
      assert.equal(afterManifestBack.filesPressed, "true", "All files choice kept for Home visit after Back");
      assert.equal(afterManifestBack.rows.length, 30, "31st dashboard file slid into the 30-file cap");
      assert.ok(!afterManifestBack.rows.some((r) => r.path === manifestPath), "opened manifest file is now seen");
      assertCleanGeometry(afterManifestBack, "320px All files after Back", { narrow: true });

      // Switch to Notes, open Note-00, return via Back.
      await phone.page.locator('button[data-focus="home:recent:notes"]').click();
      await phone.page.waitForFunction(
        () => document.querySelector('button[data-focus="home:recent:notes"]')?.getAttribute("aria-pressed") === "true"
          && document.activeElement?.getAttribute("data-focus") === "home:recent:notes",
        null,
        WAIT,
      );
      const noteSeen = phone.page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/seen" && res.request().method() === "POST" && res.status() === 200,
        WAIT,
      );
      await phone.page.locator(`button[data-focus="home:change:${NOTE_PATHS[0]}"]`).click();
      await phone.page.locator(".page-body").getByText("Visible unread markdown note 00", { exact: false }).waitFor(WAIT);
      await noteSeen;

      const backToNotes = phone.page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/today" && res.status() === 200,
        WAIT,
      );
      await phone.page.goBack();
      await backToNotes;
      await phone.page.waitForFunction(
        (expectedFirst) => document.querySelector('button[data-focus="home:recent:notes"]')?.getAttribute("aria-pressed") === "true"
          && document.querySelector('.rooms-home button[data-focus^="home:change:"]')?.getAttribute("data-focus") === "home:change:" + expectedFirst,
        NOTE_PATHS[1],
        WAIT,
      );
      const afterNoteBack = await readRecentCard(phone.page);
      assert.equal(afterNoteBack.notesPressed, "true");
      assert.equal(afterNoteBack.rows.length, 30);
      assert.deepEqual(afterNoteBack.rows.map((r) => r.path), NOTE_PATHS.slice(1, 31));
      assert.deepEqual(phoneSeen.map((c) => c.body?.path), [manifestPath, NOTE_PATHS[0]], "only the two actually opened files were marked seen");
      assertCleanGeometry(afterNoteBack, "320px Notes after Back", { narrow: true });
    });

    assert.deepEqual(phone.errors, [], `320px phone page errors: ${phone.errors.join("; ")}`);
  } finally {
    await phone.ctx.close();
  }

  // ------------------------------------------------------------ Uncapped Notes + Capped All files (All files includes notes)
  const mixedShort = await fx.connect(browser, { width: 1440, height: 900, user: mixedShortUser, rooms: "all", hash: "#/today" });
  const mixedSeen = trackSeenCalls(mixedShort.page);
  try {
    await step("mixed (7 notes, 25 dashboards): uncapped Notes vs 30-capped All files that includes notes", async () => {
      await recentCard(mixedShort.page).locator(".room-recent-filter").waitFor(FIRST_LOAD);
      const notesState = await readRecentCard(mixedShort.page);
      assert.equal(notesState.notesPressed, "true");
      assert.equal(notesState.cap, null, "no 30-cap caption when only 7 unread notes exist");
      assert.equal(notesState.moreText, "Show 3 more", "accurate remaining count for 7 notes");
      assert.deepEqual(notesState.rows.map((r) => r.path), NOTE_PATHS.slice(0, 4));

      await mixedShort.page.locator('button[data-focus="home:recent:files"]').click();
      await mixedShort.page.waitForFunction(
        () => document.querySelector('button[data-focus="home:recent:files"]')?.getAttribute("aria-pressed") === "true"
          && document.activeElement?.getAttribute("data-focus") === "home:recent:files",
        null,
        WAIT,
      );
      const filesState = await readRecentCard(mixedShort.page);
      assert.equal(filesState.cap, "Latest 30 unread files", "30-cap caption appears for capped All files");
      assert.equal(filesState.moreText, "Show 26 more");
      assert.deepEqual(filesState.rows.map((r) => r.path), DASHBOARD_PATHS.slice(0, 4));

      // Expand All files and confirm it includes the 5 newest notes alongside the 25 dashboards (30 total).
      await mixedShort.page.locator('button[data-focus="home:changes:more"]').click();
      await mixedShort.page.waitForFunction(
        () => document.querySelectorAll('.rooms-home button[data-focus^="home:change:"]').length === 30,
        null,
        WAIT,
      );
      const filesExpanded = await readRecentCard(mixedShort.page);
      assert.deepEqual(
        filesExpanded.rows.map((r) => r.path),
        [...DASHBOARD_PATHS.slice(0, 25), ...NOTE_PATHS.slice(0, 5)],
        "All files view includes notes up to the 30-file cap",
      );

      await mixedShort.page.locator('button[data-focus="home:recent:notes"]').click();
      await mixedShort.page.waitForFunction(
        () => document.querySelector('button[data-focus="home:recent:notes"]')?.getAttribute("aria-pressed") === "true"
          && document.querySelectorAll('.rooms-home button[data-focus^="home:change:"]').length === 7,
        null,
        WAIT,
      );
      const notesExpanded = await readRecentCard(mixedShort.page);
      assert.equal(notesExpanded.cap, null);
      assert.deepEqual(notesExpanded.rows.map((r) => r.path), NOTE_PATHS.slice(0, 7));
      assert.equal(notesExpanded.moreText, null);
      assert.deepEqual(mixedSeen, [], "mixed uncapped check marks nothing seen");
    });
    assert.deepEqual(mixedShort.errors, [], `mixedShort page errors: ${mixedShort.errors.join("; ")}`);
  } finally {
    await mixedShort.ctx.close();
  }

  // ------------------------------------------------------------ Single-list (notes only or no notes -> skip switch)
  const notesOnly = await fx.connect(browser, { width: 1440, height: 900, user: notesOnlyUser, rooms: "all", hash: "#/today" });
  try {
    await step("notes-only: /api/today?rooms=1 omits recent_notes and Rooms Home skips the toggle switch", async () => {
      const apiRes = await notesOnly.ctx.request.get(fx.origin + "/api/today?rooms=1");
      assert.equal(apiRes.status(), 200);
      const payload = await apiRes.json();
      assert.equal("recent_notes" in payload, false, "recent_notes omitted when lists coincide");
      assert.deepEqual(payload.changes.map((c) => c.path), NOTE_PATHS.slice(0, 6));

      await recentCard(notesOnly.page).waitFor(FIRST_LOAD);
      const state = await readRecentCard(notesOnly.page);
      assert.equal(state.hasFilter, false, "switch is omitted when only notes are unread");
      assert.equal(state.cap, null);
      assert.equal(state.moreText, "Show 2 more");
      assert.deepEqual(state.rows.map((r) => r.path), NOTE_PATHS.slice(0, 4));
      assertCleanGeometry(state, "notes-only");
    });
    assert.deepEqual(notesOnly.errors, [], `notesOnly page errors: ${notesOnly.errors.join("; ")}`);
  } finally {
    await notesOnly.ctx.close();
  }

  const filesOnly = await fx.connect(browser, { width: 1440, height: 900, user: filesOnlyUser, rooms: "all", hash: "#/today" });
  try {
    await step("files-only (no unread notes): /api/today?rooms=1 omits recent_notes and Rooms Home skips the switch", async () => {
      const apiRes = await filesOnly.ctx.request.get(fx.origin + "/api/today?rooms=1");
      assert.equal(apiRes.status(), 200);
      const payload = await apiRes.json();
      assert.equal("recent_notes" in payload, false, "recent_notes omitted when there are no unread notes");
      assert.deepEqual(payload.changes.map((c) => c.path), DASHBOARD_PATHS.slice(0, 6));

      await recentCard(filesOnly.page).waitFor(FIRST_LOAD);
      const state = await readRecentCard(filesOnly.page);
      assert.equal(state.hasFilter, false, "switch is omitted when no unread notes exist");
      assert.equal(state.cap, null);
      assert.equal(state.moreText, "Show 2 more");
      assert.deepEqual(state.rows.map((r) => r.path), DASHBOARD_PATHS.slice(0, 4));
      assertCleanGeometry(state, "files-only");
    });
    assert.deepEqual(filesOnly.errors, [], `filesOnly page errors: ${filesOnly.errors.join("; ")}`);
  } finally {
    await filesOnly.ctx.close();
  }

  // ------------------------------------------------------------ Legacy fallback (?rooms=off)
  let legacyTodayPromise;
  const legacy = await fx.connect(browser, {
    width: 1440, height: 900, user: legacyUser, rooms: "off", hash: "#/today",
    init(page) {
      legacyTodayPromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/today" && res.status() === 200,
        FIRST_LOAD,
      );
    },
  });
  try {
    await step("legacy (?rooms=off): original /api/today omits recent_notes and Home keeps original Changes card", async () => {
      const legacyTodayRes = await legacyTodayPromise;
      const legacyTodayUrl = new URL(legacyTodayRes.url());
      const legacyTodayBody = await legacyTodayRes.json();
      assert.equal(legacyTodayUrl.searchParams.has("rooms"), false, "legacy browser request omits rooms param");
      assert.equal("recent_notes" in legacyTodayBody, false, "legacy /api/today response omits recent_notes");
      assert.equal(legacyTodayBody.changes.length, 30);

      await legacy.page.locator("section.card.home-card.home-changes").waitFor(FIRST_LOAD);

      const legacyState = await legacy.page.evaluate(() => {
        const card = document.querySelector("section.card.home-card.home-changes");
        return {
          heading: card?.querySelector("h2.sec")?.textContent?.trim() ?? "",
          filterCount: document.querySelectorAll(".room-recent-filter").length,
          headCount: document.querySelectorAll(".room-recent-head").length,
          hasSeenAll: Boolean(card?.querySelector('button[data-focus="home:changes:seen"]')),
          rowCount: card?.querySelectorAll(".queue-row").length ?? 0,
          moreText: card?.querySelector('button[data-focus="home:changes:more"]')?.textContent?.trim() ?? null,
          docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.ok(legacyState.heading.includes("Changed since you looked"), `original heading preserved: ${legacyState.heading}`);
      assert.equal(legacyState.filterCount, 0, "no Rooms recent filter in ?rooms=off");
      assert.equal(legacyState.headCount, 0, "no Rooms recent head in ?rooms=off");
      assert.equal(legacyState.hasSeenAll, true, "original Mark all seen button preserved");
      assert.equal(legacyState.rowCount, 4);
      assert.equal(legacyState.moreText, "Show 26 more");
      assert.equal(legacyState.docOverflow, false, "no overflow in ?rooms=off");

      await legacy.page.locator('button[data-focus="home:changes:more"]').click();
      await legacy.page.waitForFunction(
        () => document.querySelectorAll("section.card.home-card.home-changes .queue-row").length === 30,
        null,
        WAIT,
      );
    });
    assert.deepEqual(legacy.errors, [], `legacy page errors: ${legacy.errors.join("; ")}`);
  } finally {
    await legacy.ctx.close();
  }
} finally {
  clearTimeout(watchdog);
  await browser?.close();
  await fx.close();
}

const failed = results.filter(([s]) => s !== "✔");
console.log(`\nRooms recent changes check (${engine} · ${process.env.PEERS_ROOMS_ASSETS || "default"}): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
