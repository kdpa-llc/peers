#!/usr/bin/env node
/**
 * Focused synthetic Playwright probe for contract #23 (ADR 0048: unchecked checkboxes in closed Org sections).
 * Uses scripts/rooms-fixture.mjs and supports ROOMS_BROWSER ("chromium" | "webkit") and
 * PEERS_ROOMS_ASSETS ("source" | "built") with zero runtime module imports.
 * Covers desktop (1440x900), narrow touch (320x568), and legacy (?rooms=off):
 * - real CANCELLED, DONE, custom closed keyword (SHELVED), unusual HTML-like keyword, and long custom keyword
 * - intervening ordinary subheading (retains context), top-level ordinary heading, nearer open child, and Markdown
 * - browse/select row badges, accessible names, task detail explanation + Open source, and Search Open tasks hits
 * - "Under closed headings" type filter while keeping normal "Checkboxes" inclusive and existing counts unchanged
 * - write identity safety (no closed_heading in write payloads), no auto-selection/auto-completion/suppression
 * - 320px narrow touch target sizing (>=44px) and zero horizontal overflow, plus zero HTML parsing (#3)
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright PEERS_ROOMS_ASSETS=source node --experimental-strip-types --no-warnings scripts/rooms-checkbox-context-check.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, waitForSteadyLayout } from "./rooms-fixture.mjs";

const WAIT = { timeout: 10_000 };
const FIRST_LOAD = { timeout: 25_000 };
const DEADLINE_MS = 180_000;
const watchdog = setTimeout(() => {
  console.error(`rooms-checkbox-context-check: timed out after ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

const ORG_FILE = "Operations/Checklist.org";
const MD_FILE = "Notes/Release.md";
const UNUSUAL_KW = "<IMG/ONERROR=1>";
const LONG_KW = "SUPER_LONG_CUSTOM_CLOSED_KEYWORD_FOR_NARROW_TOUCH_CHECK";

const EXPECTED_CLOSED = new Map([
  ["Archive retired deployment script", "CANCELLED"],
  ["Review rollback notes under plain subheading", "CANCELLED"],
  ["Export legacy staging snapshot", "SHELVED"],
  ["Verify post-cutover archive bucket", "DONE"],
  ["Inspect escaped keyword checkbox", UNUSUAL_KW],
  ["Confirm narrow layout checkbox fit", LONG_KW],
]);

const EXPECTED_NO_CONTEXT = [
  "Active follow-up child",
  "Keep active migration monitor running",
  "Check ordinary org list item",
  "Publish ordinary markdown checkbox",
];

const fx = await fixture({
  states: "",
  prepare(vault) {
    mkdirSync(join(vault, "Operations"), { recursive: true });
    mkdirSync(join(vault, "Notes"), { recursive: true });

    writeFileSync(join(vault, ORG_FILE), [
      "#+TITLE: Operations checklist",
      `#+TODO: TODO NEXT | DONE CANCELLED SHELVED(s) ${UNUSUAL_KW} ${LONG_KW}`,
      "",
      "* CANCELLED Retired rollout",
      "- [ ] Archive retired deployment script",
      "** Sub-notes without keyword",
      "- [ ] Review rollback notes under plain subheading",
      "** TODO Active follow-up child",
      "- [ ] Keep active migration monitor running",
      "",
      "* Plain top-level heading",
      "- [ ] Check ordinary org list item",
      "",
      "* SHELVED Deferred migration",
      "- [ ] Export legacy staging snapshot",
      "",
      "* DONE Completed cutover",
      "- [ ] Verify post-cutover archive bucket",
      "",
      `* ${UNUSUAL_KW} Unusual keyword heading`,
      "- [ ] Inspect escaped keyword checkbox",
      "",
      `* ${LONG_KW} Long keyword section`,
      "- [ ] Confirm narrow layout checkbox fit",
    ].join("\n") + "\n", "utf8");

    writeFileSync(join(vault, MD_FILE), [
      "# DONE Markdown heading is not Org",
      "- [ ] Publish ordinary markdown checkbox",
    ].join("\n") + "\n", "utf8");
  },
});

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

async function openFilterPanel(page) {
  const isOpen = await page.locator(".rooms-tasks .rt-filter-panel").evaluate((el) => el.open);
  if (!isOpen) await page.locator(".rooms-tasks .rt-filter-panel > summary").click();
  await page.waitForSelector('.rooms-tasks select[aria-label="Filter by task type"]', WAIT);
}

async function assertNoInjectedHtml(page, where) {
  const bad = await page.evaluate(() => ({
    injectedImgs: document.querySelectorAll("img[onerror]").length,
    badgeChildren: [...document.querySelectorAll(".rt-closed-ctx, .rs-task-closed")].filter((el) => el.children.length > 0).length,
  }));
  assert.equal(bad.injectedImgs, 0, `${where}: no injected <img> elements (#3)`);
  assert.equal(bad.badgeChildren, 0, `${where}: closed-heading badges render plain text nodes only (#3)`);
}

async function searchRows(page) {
  return page.evaluate(() => {
    const out = [];
    let group = "";
    for (const el of document.querySelectorAll(".palette .results > *")) {
      if (el.classList.contains("group")) group = el.textContent.trim();
      if (el.classList.contains("item")) {
        const closedEl = el.querySelector(".rs-task-closed");
        out.push({
          key: el.dataset.key,
          group,
          state: el.querySelector(".rs-task-state")?.textContent?.trim() ?? null,
          closed: closedEl?.textContent?.trim() ?? null,
          closedChildCount: closedEl?.children.length ?? 0,
          text: el.innerText.replace(/\s+/g, " ").trim(),
        });
      }
    }
    return out;
  });
}

async function waitSearchSettled(page) {
  await page.waitForFunction(() => !document.querySelector(".palette .rs-searching"), null, WAIT);
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
try {
  // ------------------------------------------------------------ Desktop 1440x900
  const desk = await fx.connect(browser, {
    width: 1440,
    height: 900,
    hash: "#/tasks",
  });

  await step("desktop 1440: Browse rows show exact closed-heading context, accessible names, undated placement, and escaped keywords", async () => {
    const { page } = desk;
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', FIRST_LOAD);
    await page.waitForSelector(".rooms-tasks.has-detail-pane .rt-detail-pane", WAIT);

    const rows = await page.evaluate(() => [...document.querySelectorAll(".rooms-tasks .rt-row")].map((row) => ({
      title: row.querySelector(".rt-row-title")?.textContent?.trim() ?? "",
      group: row.closest(".rt-group")?.dataset.dateGroup ?? null,
      closed: row.querySelector(".rt-closed-ctx")?.textContent?.trim() ?? null,
      checkLabel: row.querySelector(".rt-check")?.getAttribute("aria-label") ?? "",
      mainLabel: row.querySelector(".rt-row-main")?.getAttribute("aria-label") ?? "",
    })));

    for (const [title, kw] of EXPECTED_CLOSED) {
      const row = rows.find((r) => r.title === title);
      assert.ok(row, `expected closed-heading checkbox "${title}" to remain open and visible`);
      assert.equal(row.group, "later", `"${title}" stays undated in Later or undated`);
      assert.equal(row.closed, `Under ${kw}`, `"${title}" shows Under ${kw}`);
      assert.ok(row.checkLabel.includes(`Under ${kw}`), `"${title}" completion button accessible name includes Under ${kw}`);
      assert.ok(row.mainLabel.includes(`Under ${kw}`), `"${title}" row button accessible name includes Under ${kw}`);
      assert.ok(row.mainLabel.includes("No date (plain checkbox)"), `"${title}" stays an undated plain checkbox`);
    }

    for (const title of EXPECTED_NO_CONTEXT) {
      const row = rows.find((r) => r.title === title);
      assert.ok(row, `expected task "${title}" to render`);
      assert.equal(row.closed, null, `"${title}" must not show a closed-heading badge`);
      assert.ok(!row.mainLabel.includes("Under "), `"${title}" accessible name must not claim closed-heading context`);
    }

    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "no horizontal overflow at 1440px");
    await assertNoInjectedHtml(page, "desktop browse list");
  });

  await step("desktop 1440: Type filters keep Checkboxes inclusive, existing counts unchanged, and Under closed headings exact", async () => {
    const { page } = desk;
    const apiData = await page.evaluate(() => fetch("/api/tasks").then((r) => r.json()));
    const allCount = apiData.tasks.length;
    const orgCount = apiData.tasks.filter((t) => /\.org$/i.test(t.path) && (typeof t.level === "number" || Boolean(t.todo))).length;
    const boxCount = allCount - orgCount;

    const totalsText = (await page.locator(".rooms-tasks .rt-totals").innerText()).trim();
    assert.ok(totalsText.startsWith(`${apiData.total} open`), `totals preserve open count (${apiData.total} open), got "${totalsText}"`);
    assert.equal(await page.locator(".rooms-tasks .rt-row").count(), allCount, "All types renders every open task");

    await openFilterPanel(page);
    const typeSelect = page.locator('.rooms-tasks select[aria-label="Filter by task type"]');

    // Normal Checkboxes filter stays inclusive of closed-heading checkboxes and ordinary checkboxes.
    await typeSelect.selectOption("checkbox");
    const checkboxTitles = await page.locator(".rooms-tasks .rt-row-title").allInnerTexts();
    assert.equal(checkboxTitles.length, boxCount, `Checkboxes filter count unchanged (${boxCount})`);
    for (const title of EXPECTED_CLOSED.keys()) {
      assert.ok(checkboxTitles.includes(title), `Checkboxes filter includes "${title}"`);
    }
    assert.ok(checkboxTitles.includes("Keep active migration monitor running"), "Checkboxes includes open-child box");
    assert.ok(checkboxTitles.includes("Check ordinary org list item"), "Checkboxes includes ordinary Org box");
    assert.ok(checkboxTitles.includes("Publish ordinary markdown checkbox"), "Checkboxes includes Markdown box");
    assert.ok(!checkboxTitles.includes("Active follow-up child"), "Checkboxes excludes Org headings");

    // Org headings filter is unchanged.
    await typeSelect.selectOption("org");
    assert.equal(await page.locator(".rooms-tasks .rt-row").count(), orgCount, `Org headings count unchanged (${orgCount})`);

    // Specific "Under closed headings" filter isolates exactly the closed-heading checkboxes.
    await typeSelect.selectOption("closed-heading");
    const closedTitles = await page.locator(".rooms-tasks .rt-row-title").allInnerTexts();
    assert.deepEqual(
      closedTitles.slice().sort(),
      [...EXPECTED_CLOSED.keys()].sort(),
      `Under closed headings isolates exact subset, got ${JSON.stringify(closedTitles)}`,
    );

    // Clear back to all types.
    await page.locator(".rooms-tasks .rt-filter-active button", { hasText: "Clear filters" }).click();
    assert.equal(await page.locator(".rooms-tasks .rt-row").count(), allCount);
  });

  await step("desktop 1440: Select mode shows closed-heading context without auto-selecting and preserves batch actions", async () => {
    const { page } = desk;
    await page.locator(".rooms-tasks .rt-select-btn").click();
    await page.waitForSelector(".rooms-tasks.is-select-mode .rt-row-select", WAIT);

    const selState = await page.evaluate(() => ({
      heading: document.querySelector(".rooms-tasks .rt-select-count")?.textContent?.trim() ?? "",
      checkedCount: document.querySelectorAll('.rooms-tasks .rt-row-select[aria-checked="true"]').length,
      rows: [...document.querySelectorAll(".rooms-tasks .rt-row.is-select-mode")].map((row) => ({
        title: row.querySelector(".rt-row-title")?.textContent?.trim() ?? "",
        closed: row.querySelector(".rt-closed-ctx")?.textContent?.trim() ?? null,
        btnText: row.querySelector(".rt-row-select")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
      })),
    }));
    assert.equal(selState.heading, "Select tasks");
    assert.equal(selState.checkedCount, 0, "never auto-selects closed-heading checkboxes");

    for (const [title, kw] of EXPECTED_CLOSED) {
      const row = selState.rows.find((r) => r.title === title);
      assert.ok(row, `select mode lists "${title}"`);
      assert.equal(row.closed, `Under ${kw}`, `select mode shows Under ${kw} for "${title}"`);
      assert.ok(row.btnText.includes(`Under ${kw}`), `select mode accessible text includes Under ${kw}`);
      assert.ok(row.btnText.includes("Checkbox"), `select mode still labels "${title}" as Checkbox`);
    }

    // Selecting a custom-keyword checkbox keeps Mark done available and eligible (never suppressed).
    await page.locator(".rooms-tasks .rt-row-select", { hasText: "Export legacy staging snapshot" }).click();
    await page.locator(".rooms-tasks .rt-batch-bar button", { hasText: "Mark done" }).click();
    await page.waitForSelector(".rt-review-modal", WAIT);
    const modalText = await page.locator(".rt-review-modal").innerText();
    assert.match(modalText, /Mark 1 task done\?/);
    assert.match(modalText, /Export legacy staging snapshot/);
    assert.match(modalText, /Checks off checkbox/);
    await page.locator(".rt-review-modal button", { hasText: "Cancel" }).click();
    await page.waitForSelector(".rt-review-modal", { state: "detached", ...WAIT });

    await page.locator(".rooms-tasks .rt-select-cancel").click();
    await page.waitForSelector(".rooms-tasks:not(.is-select-mode) .rt-row-main", WAIT);
    await assertNoInjectedHtml(page, "desktop select mode");
  });

  await step("desktop 1440: Task detail explains closed section context and Open source inspects the file without mutating disk", async () => {
    const { page } = desk;
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Export legacy staging snapshot" }).click();
    await page.waitForSelector(".rooms-tasks .rt-detail-pane .rt-closed-note", WAIT);

    const detail = await page.evaluate(() => {
      const pane = document.querySelector(".rooms-tasks .rt-detail-pane");
      return {
        sectionBadge: pane.querySelector(".rt-detail-closed-row .rt-closed-ctx")?.textContent?.trim() ?? null,
        noteText: pane.querySelector(".rt-closed-note")?.innerText?.replace(/\s+/g, " ").trim() ?? "",
        fullText: pane.innerText,
      };
    });
    assert.equal(detail.sectionBadge, "Under SHELVED");
    assert.match(detail.noteText, /Under SHELVED heading/);
    assert.match(detail.noteText, /still open.*SHELVED/i);
    assert.match(detail.noteText, /Open the source/i);
    assert.match(detail.fullText, /Status\s+Open checkbox/);
    assert.match(detail.fullText, /No date \(plain checkbox\)/);

    // Ordinary open-child checkbox shows NO closed-section row or explanation.
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Keep active migration monitor running" }).click();
    await page.waitForFunction(
      () => /Keep active migration monitor running/.test(document.querySelector(".rooms-tasks .rt-detail-pane .rt-detail-title")?.textContent ?? ""),
      null,
      WAIT,
    );
    assert.equal(await page.locator(".rooms-tasks .rt-detail-pane .rt-detail-closed-row").count(), 0);
    assert.equal(await page.locator(".rooms-tasks .rt-detail-pane .rt-closed-note").count(), 0);

    // Reopen closed-heading checkbox and use Open source to inspect the file directly.
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Archive retired deployment script" }).click();
    await page.waitForSelector(".rooms-tasks .rt-detail-pane .rt-closed-note", WAIT);
    const beforeOrg = readFileSync(join(fx.vault, ORG_FILE), "utf8");
    await page.locator(".rooms-tasks .rt-detail-pane .rt-action-row", { hasText: "Open source" }).click();
    await page.waitForSelector(".page-body", WAIT);
    assert.ok((await page.evaluate(() => decodeURIComponent(location.hash))).includes(ORG_FILE), "Open source opens Checklist.org");
    assert.equal(readFileSync(join(fx.vault, ORG_FILE), "utf8"), beforeOrg, "Open source never writes to disk");

    await page.evaluate(() => { location.hash = "#/tasks"; });
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
  });

  await step("desktop 1440: Completing a closed-heading checkbox preserves (path, line, title) write identity and leaves heading/siblings intact", async () => {
    const { page } = desk;
    const payloads = [];
    const onReq = (req) => {
      if (req.method() === "POST" && req.url().endsWith("/api/tasks/action")) {
        try { payloads.push(JSON.parse(req.postData() ?? "{}")); } catch { /* ignore */ }
      }
    };
    page.on("request", onReq);
    try {
      const beforeOrg = readFileSync(join(fx.vault, ORG_FILE), "utf8");
      const row = page.locator(".rooms-tasks .rt-row", { hasText: "Archive retired deployment script" });
      await row.locator(".rt-check").click();
      await page.waitForSelector(".rooms-tasks .rt-receipt.is-ok", WAIT);

      assert.equal(payloads.length, 1);
      assert.equal(payloads[0].path, ORG_FILE);
      assert.equal(payloads[0].line, 5);
      assert.equal(payloads[0].title, "Archive retired deployment script");
      assert.equal(payloads[0].action, "done");
      assert.equal("closed_heading" in payloads[0], false, "never sends closed_heading in write payload");

      const afterOrg = readFileSync(join(fx.vault, ORG_FILE), "utf8");
      assert.ok(afterOrg.includes("* CANCELLED Retired rollout"), "enclosing heading stays unchanged");
      assert.ok(afterOrg.includes("- [X] Archive retired deployment script"), "only the targeted checkbox was checked");
      assert.ok(afterOrg.includes("- [ ] Review rollback notes under plain subheading"), "sibling checkbox stays open");
      assert.ok(afterOrg.includes("- [ ] Keep active migration monitor running"), "open-child checkbox stays open");

      // Undo restores exact file bytes so 320px and legacy passes see the full fixture.
      await page.locator(".rooms-tasks .rt-receipt button", { hasText: "Undo" }).click();
      await page.waitForSelector('.rooms-tasks .rt-row:has-text("Archive retired deployment script")', WAIT);
      assert.equal(readFileSync(join(fx.vault, ORG_FILE), "utf8"), beforeOrg, "Undo restores original Org file cleanly");
    } finally {
      page.off("request", onReq);
    }
  });

  await step("desktop 1440: Rooms Search shows closed-heading context on Open tasks hits as display context only", async () => {
    const { page } = desk;
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector(".palette.rs-bar", WAIT);
    await page.locator(".palette .rs-filters .chip", { hasText: "Tasks" }).click();

    const queryAndGetTasks = async (qStr) => {
      await page.locator(".palette .cb-input").fill(qStr);
      await waitSearchSettled(page);
      await page.waitForFunction(
        () => document.querySelectorAll('.palette .item[data-key^="task:"]').length > 0 || Boolean(document.querySelector(".palette .rs-empty")),
        null,
        WAIT,
      );
      return (await searchRows(page)).filter((r) => r.group === "Open tasks");
    };

    const cancelledHits = await queryAndGetTasks("Archive retired");
    assert.equal(cancelledHits.length, 1);
    assert.equal(cancelledHits[0].state, "Open");
    assert.equal(cancelledHits[0].closed, "Under CANCELLED");
    assert.ok(cancelledHits[0].text.includes("Under CANCELLED"));

    const customHits = await queryAndGetTasks("legacy staging");
    assert.equal(customHits.length, 1);
    assert.equal(customHits[0].state, "Open");
    assert.equal(customHits[0].closed, "Under SHELVED");

    const escapedHits = await queryAndGetTasks("escaped keyword");
    assert.equal(escapedHits.length, 1);
    assert.equal(escapedHits[0].state, "Open");
    assert.equal(escapedHits[0].closed, `Under ${UNUSUAL_KW}`);
    assert.equal(escapedHits[0].closedChildCount, 0);
    await assertNoInjectedHtml(page, "desktop search escaped keyword");

    for (const plainQuery of ["active migration", "ordinary org", "ordinary markdown"]) {
      const hits = await queryAndGetTasks(plainQuery);
      assert.equal(hits.length, 1, `expected 1 hit for "${plainQuery}"`);
      assert.equal(hits[0].state, "Open");
      assert.equal(hits[0].closed, null, `"${plainQuery}" hit must not show closed-heading context`);
    }

    // Display context only: querying a closed heading keyword does not match checkboxes under it.
    for (const kwQuery of ["CANCELLED", "SHELVED"]) {
      const hits = await queryAndGetTasks(kwQuery);
      assert.equal(hits.length, 0, `Tasks search for "${kwQuery}" must not match closed_heading display context`);
    }

    await page.keyboard.press("Escape");
    await page.waitForSelector(".palette.rs-bar", { state: "detached", ...WAIT });
  });

  assert.deepEqual(desk.errors, [], `desktop page errors: ${desk.errors.join("; ")}`);
  await desk.ctx.close();

  // ------------------------------------------------------------ Narrow Touch 320x568
  const narrow = await fx.connect(browser, {
    width: 320,
    height: 568,
    hash: "#/tasks",
    hasTouch: true,
    isMobile: true,
  });

  await step("narrow 320: Long custom keyword fits in browse, filter, select, detail bottom sheet, and Search with >=44px targets and zero overflow", async () => {
    const { page } = narrow;
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    await waitForSteadyLayout(page, ".rooms-tasks .rt-check", WAIT);
    const browseMetrics = await page.evaluate(() => {
      const longRow = [...document.querySelectorAll(".rooms-tasks .rt-row")]
        .find((el) => /Confirm narrow layout checkbox fit/.test(el.textContent ?? ""));
      const check = longRow?.querySelector(".rt-check")?.getBoundingClientRect();
      const main = longRow?.querySelector(".rt-row-main")?.getBoundingClientRect();
      const badges = [...document.querySelectorAll(".rooms-tasks .rt-closed-ctx")].map((el) => ({
        text: el.textContent?.trim(),
        right: el.getBoundingClientRect().right,
      }));
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        vw: window.innerWidth,
        checkW: check?.width ?? 0,
        checkH: check?.height ?? 0,
        mainH: main?.height ?? 0,
        badges,
      };
    });
    assert.equal(browseMetrics.overflow, false, "no horizontal overflow on 320px Tasks browse list");
    assert.ok(browseMetrics.checkW >= 44 && browseMetrics.checkH >= 44, `320px completion target >=44x44, got ${browseMetrics.checkW}x${browseMetrics.checkH}`);
    assert.ok(browseMetrics.mainH >= 44, `320px row button >=44px tall, got ${browseMetrics.mainH}`);
    assert.equal(browseMetrics.badges.length, EXPECTED_CLOSED.size, "all 6 closed-heading badges visible at 320px");
    assert.ok(browseMetrics.badges.every((b) => b.right <= browseMetrics.vw + 0.5), `all badges stay inside 320px: ${JSON.stringify(browseMetrics.badges)}`);
    await assertNoInjectedHtml(page, "320px browse list");

    // Filter at 320px.
    await openFilterPanel(page);
    await page.locator('.rooms-tasks select[aria-label="Filter by task type"]').selectOption("closed-heading");
    assert.equal(await page.locator(".rooms-tasks .rt-row").count(), EXPECTED_CLOSED.size);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "no overflow with Under closed headings filter at 320px");
    await page.locator(".rooms-tasks .rt-filter-active button", { hasText: "Clear filters" }).click();

    // Select mode at 320px.
    await page.locator(".rooms-tasks .rt-select-btn").click();
    await page.waitForSelector(".rooms-tasks.is-select-mode .rt-row-select", WAIT);
    await waitForSteadyLayout(page, ".rooms-tasks .rt-row-select", WAIT);
    const select320 = await page.evaluate(() => {
      const longBtn = [...document.querySelectorAll(".rooms-tasks .rt-row-select")]
        .find((el) => /Confirm narrow layout checkbox fit/.test(el.textContent ?? ""));
      const badges = [...document.querySelectorAll(".rooms-tasks .rt-closed-ctx")].map((el) => el.getBoundingClientRect().right);
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        vw: window.innerWidth,
        longBtnH: longBtn?.getBoundingClientRect().height ?? 0,
        maxBadgeRight: Math.max(0, ...badges),
      };
    });
    assert.equal(select320.overflow, false, "no horizontal overflow in 320px Select mode");
    assert.ok(select320.longBtnH >= 44, `320px select row >=44px tall, got ${select320.longBtnH}`);
    assert.ok(select320.maxBadgeRight <= select320.vw + 0.5, `320px select badges fit inside 320px (${select320.maxBadgeRight} <= ${select320.vw})`);
    await page.locator(".rooms-tasks .rt-select-cancel").click();
    await page.waitForSelector(".rooms-tasks:not(.is-select-mode) .rt-row-main", WAIT);

    // Phone detail bottom sheet at 320px on the long custom keyword row.
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Confirm narrow layout checkbox fit" }).click();
    await page.waitForSelector('.rt-sheet[role="dialog"] .rt-closed-note', WAIT);
    await waitForSteadyLayout(page, ".rt-sheet .rt-closed-note", WAIT);
    const sheet320 = await page.evaluate(() => {
      const sheet = document.querySelector(".rt-sheet");
      const badge = sheet.querySelector(".rt-detail-closed-row .rt-closed-ctx");
      const note = sheet.querySelector(".rt-closed-note");
      const smallBtns = [...sheet.querySelectorAll("button")]
        .filter((el) => el.getClientRects().length)
        .filter((el) => el.getBoundingClientRect().height < 44)
        .map((el) => ({ text: el.textContent?.trim(), h: el.getBoundingClientRect().height }));
      return {
        badgeText: badge?.textContent?.trim() ?? "",
        badgeRight: badge?.getBoundingClientRect().right ?? 0,
        noteText: note?.innerText ?? "",
        sheetOverflow: sheet.scrollWidth > sheet.clientWidth + 1,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        vw: window.innerWidth,
        smallBtns,
      };
    });
    assert.equal(sheet320.badgeText, `Under ${LONG_KW}`);
    assert.ok(sheet320.noteText.includes(LONG_KW), "320px detail explanation shows full long keyword");
    assert.ok(sheet320.badgeRight <= sheet320.vw + 0.5, `320px detail badge fits within viewport (${sheet320.badgeRight})`);
    assert.equal(sheet320.sheetOverflow || sheet320.docOverflow, false, "no overflow in 320px detail sheet");
    assert.deepEqual(sheet320.smallBtns, [], `all 320px detail buttons >=44px: ${JSON.stringify(sheet320.smallBtns)}`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rt-sheet", { state: "detached", ...WAIT });

    // Rooms Search at 320px via the real UI Search button (no runtime module imports).
    await page.locator('button[data-focus="tasks:search"]').click();
    await page.waitForSelector(".palette.rs-bar.is-phone-search", WAIT);
    await page.locator(".palette .rs-filters .chip", { hasText: "Tasks" }).click();
    await page.locator(".palette .cb-input").fill("narrow layout");
    await page.waitForSelector('.palette .item[data-key^="task:"]', WAIT);

    await waitForSteadyLayout(page, ".palette .rs-task-closed", WAIT);
    const search320 = await page.evaluate(() => {
      const badge = document.querySelector(".palette .rs-task-closed");
      const row = badge?.closest(".rs-row");
      return {
        closedText: badge?.textContent?.trim() ?? null,
        badgeRight: badge?.getBoundingClientRect().right ?? 0,
        rowRight: row?.getBoundingClientRect().right ?? 0,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        vw: window.innerWidth,
        smallButtons: [...document.querySelectorAll(".palette button")]
          .filter((el) => el.getClientRects().length)
          .filter((el) => el.getBoundingClientRect().height < 44).length,
      };
    });
    assert.equal(search320.closedText, `Under ${LONG_KW}`);
    assert.equal(search320.overflow, false, "no horizontal overflow in 320px Search");
    assert.ok(search320.badgeRight <= search320.vw + 0.5, `320px Search badge stays inside viewport (${search320.badgeRight})`);
    assert.ok(search320.rowRight <= search320.vw + 0.5, `320px Search row stays inside viewport (${search320.rowRight})`);
    assert.equal(search320.smallButtons, 0, "all visible 320px Search buttons >=44px");

    // Escaped keyword in 320px Search.
    await page.locator(".palette .cb-input").fill("escaped keyword");
    await page.waitForFunction(
      () => /Inspect escaped keyword checkbox/.test(document.querySelector(".palette .results")?.textContent ?? ""),
      null,
      WAIT,
    );
    await assertNoInjectedHtml(page, "320px Search escaped keyword");
    await page.keyboard.press("Escape");
  });

  assert.deepEqual(narrow.errors, [], `narrow 320px page errors: ${narrow.errors.join("; ")}`);
  await narrow.ctx.close();

  // ------------------------------------------------------------ Legacy UI (?rooms=off)
  const legacy = await fx.connect(browser, { width: 1440, height: 900, rooms: "off", hash: "#/tasks" });
  await step("legacy (?rooms=off): Tasks and Search stay unchanged without Rooms closed-heading pills or HTML injection", async () => {
    const { page } = legacy;
    await page.waitForSelector('.tasks-view[data-tasks-shell="1"]', WAIT);
    assert.equal(await page.locator(".rooms-tasks").count(), 0);
    assert.equal(await page.locator(".rt-closed-ctx").count(), 0);
    assert.equal(await page.locator(".rt-closed-note").count(), 0);

    // Switch legacy Tasks filter to "All" so undated checkboxes are visible and still open.
    const allChip = page.locator(".tasks-view button", { hasText: /^All\b/ }).first();
    if (await allChip.count()) await allChip.click();
    const legacyText = await page.locator(".tasks-view").innerText();
    assert.ok(legacyText.includes("Archive retired deployment script"), "legacy Tasks keeps checkbox open");
    assert.ok(!legacyText.includes("Under CANCELLED"), "legacy Tasks stays unchanged");
    assert.equal(await page.evaluate(() => document.querySelectorAll("img[onerror]").length), 0);

    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector(".palette.command-bar", WAIT);
    assert.equal(await page.locator(".palette.rs-bar").count(), 0);
    assert.equal(await page.locator(".rs-task-closed").count(), 0);
  });
  assert.deepEqual(legacy.errors, [], `legacy page errors: ${legacy.errors.join("; ")}`);
  await legacy.ctx.close();
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await fx.close();
}

const failed = results.filter(([s]) => s !== "✔");
console.log(`\nRooms checkbox context check (${process.env.ROOMS_BROWSER || "chromium"} · ${process.env.PEERS_ROOMS_ASSETS || "default"}): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
