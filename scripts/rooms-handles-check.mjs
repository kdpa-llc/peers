#!/usr/bin/env node
/**
 * Focused synthetic Playwright probe for Rooms Org :TID: task reference discoverability.
 * Uses scripts/rooms-fixture.mjs and supports ROOMS_BROWSER and PEERS_ROOMS_ASSETS ("source" | "built").
 * Exercises 1440px desktop and 320px narrow touch layouts, a duplicate :TID: reference across two
 * generic folders, an invalid :TID:, non-TID properties that must stay private, detail copy
 * affordance, write identity safety, global search exact-reference ranking, and legacy (?rooms=off).
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright PEERS_ROOMS_ASSETS=source node --experimental-strip-types --no-warnings scripts/rooms-handles-check.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const WAIT = { timeout: 10_000 };
const FIRST_LOAD = { timeout: 25_000 };
const DEADLINE_MS = 180_000;
const watchdog = setTimeout(() => {
  console.error(`rooms-handles-check: timed out after ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

const OPS_FILE = "Operations/Runbook.org";
const CLIENT_FILE = "Client Work/Delivery.org";
const NOTES_FILE = "Notes/Plain.md";

const PRIVATE_TOKENS = [
  "PrivateOwnerX9",
  "PrivateTokenZ88",
  "550e8400-e29b-41d4-a716-446655440000",
  "confidential-signoff",
  "InvalidTidSecret55",
  "T099 with spaces",
  "DuplicateOwnerQ2",
  "PrivateDupSecret66",
  "HiddenOnlyOwner33",
  "NeverShowMe44",
];

const fx = await fixture({
  states: "",
  prepare(vault) {
    mkdirSync(join(vault, "Operations"), { recursive: true });
    mkdirSync(join(vault, "Client Work"), { recursive: true });
    mkdirSync(join(vault, "Notes"), { recursive: true });

    writeFileSync(join(vault, OPS_FILE), [
      "#+TITLE: Operations runbook",
      "* NEXT Verify failover checklist",
      "SCHEDULED: <2026-12-11 Fri>",
      ":PROPERTIES:",
      ":TID: T042",
      ":OWNER: PrivateOwnerX9",
      ":SECRET: PrivateTokenZ88",
      ":ID: 550e8400-e29b-41d4-a716-446655440000",
      ":NEEDS: confidential-signoff",
      ":END:",
      "* TODO T042 summary review",
      "SCHEDULED: <2026-12-12 Sat>",
      "* TODO Check legacy UUID entry",
      "SCHEDULED: <2026-12-13 Sun>",
      ":PROPERTIES:",
      ":TID: 550e8400-e29b-41d4-a716-446655440000",
      ":SECRET: InvalidTidSecret55",
      ":END:",
      "* TODO Check spaced TID entry",
      "SCHEDULED: <2026-12-14 Mon>",
      ":PROPERTIES:",
      ":TID: T099 with spaces",
      ":END:",
    ].join("\n") + "\n", "utf8");

    writeFileSync(join(vault, CLIENT_FILE), [
      "#+TITLE: Client delivery",
      "* NEXT Audit failover logs",
      "DEADLINE: <2026-12-10 Thu>",
      ":PROPERTIES:",
      ":TID: T042",
      ":OWNER: DuplicateOwnerQ2",
      ":SECRET: PrivateDupSecret66",
      ":END:",
      "* TODO Follow up without handle",
      "SCHEDULED: <2026-12-15 Tue>",
      ":PROPERTIES:",
      ":OWNER: HiddenOnlyOwner33",
      ":SECRET: NeverShowMe44",
      ":END:",
    ].join("\n") + "\n", "utf8");

    writeFileSync(join(vault, NOTES_FILE), [
      "# Release notes",
      "- [ ] Confirm release notes",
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

async function installClipboardProbe(page) {
  await page.addInitScript(() => {
    window.__copiedRefs = [];
    const mock = {
      writeText: async (text) => {
        window.__copiedRefs.push(String(text));
      },
    };
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        get: () => mock,
      });
    } catch { /* fallback if non-configurable */ }
    document.addEventListener("copy", () => {
      const sel = document.getSelection()?.toString()
        || (document.activeElement && "value" in document.activeElement ? String(document.activeElement.value) : "");
      if (sel) window.__copiedRefs.push(sel);
    });
  });
}

async function assertNoPrivateLeak(page, context) {
  const text = await page.evaluate(() => document.body.innerText);
  for (const token of PRIVATE_TOKENS) {
    assert.ok(!text.includes(token), `${context}: leaked private/invalid value "${token}"`);
  }
}

async function openFilterPanel(page) {
  const open = await page.locator(".rooms-tasks .rt-filter-panel").evaluate((el) => el.open);
  if (!open) await page.locator(".rooms-tasks .rt-filter-panel > summary").click();
  await page.waitForSelector(".rooms-tasks .rt-search-input", WAIT);
}

async function searchRows(page) {
  return page.evaluate(() => {
    const out = [];
    let group = "";
    for (const el of document.querySelectorAll(".palette .results > *")) {
      if (el.classList.contains("group")) group = el.textContent.trim();
      if (el.classList.contains("item")) {
        const ref = el.querySelector(".rs-task-ref")?.textContent?.trim() ?? null;
        out.push({
          key: el.dataset.key,
          group,
          ref,
          text: el.textContent.replace(/\s+/g, " ").trim(),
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
    init: installClipboardProbe,
  });

  await step("desktop 1440: Tasks list shows valid short TIDs on both duplicates and keeps non-TID/invalid properties private", async () => {
    const { page } = desk;
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', FIRST_LOAD);
    await page.waitForSelector(".rooms-tasks.has-detail-pane .rt-detail-pane", WAIT);

    const rows = await page.evaluate(() => [...document.querySelectorAll(".rooms-tasks .rt-row")].map((row) => ({
      key: row.dataset.taskKey,
      title: row.querySelector(".rt-row-title")?.textContent?.trim() ?? "",
      ref: row.querySelector(".rt-ref")?.textContent?.trim() ?? null,
    })));

    const t042Rows = rows.filter((r) => r.ref === "T042");
    assert.equal(t042Rows.length, 2, `both duplicate T042 rows should render: ${JSON.stringify(t042Rows)}`);
    assert.deepEqual(
      t042Rows.map((r) => r.title).sort(),
      ["Audit failover logs", "Verify failover checklist"],
    );
    assert.notEqual(t042Rows[0].key, t042Rows[1].key, "duplicate TID tasks keep distinct task keys");

    for (const noRefTitle of ["T042 summary review", "Check legacy UUID entry", "Check spaced TID entry", "Follow up without handle", "Confirm release notes"]) {
      const row = rows.find((r) => r.title === noRefTitle);
      assert.ok(row, `expected seeded row "${noRefTitle}"`);
      assert.equal(row.ref, null, `"${noRefTitle}" must not show a TID label`);
    }

    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "no horizontal overflow at 1440px");
    await assertNoPrivateLeak(page, "desktop tasks list");
  });

  await step("desktop 1440: Tasks filter finds valid TIDs case-insensitively and ignores private/invalid properties", async () => {
    const { page } = desk;
    await openFilterPanel(page);
    const input = page.locator(".rooms-tasks .rt-search-input");

    await input.fill("t042");
    const titles = await page.locator(".rooms-tasks .rt-row-title").allInnerTexts();
    assert.ok(titles.includes("Verify failover checklist"), "filter matches first T042 task");
    assert.ok(titles.includes("Audit failover logs"), "filter matches duplicate T042 task");
    assert.ok(titles.includes("T042 summary review"), "filter still matches title text");
    assert.ok(!titles.includes("Confirm release notes"), "unrelated task filtered out");

    await input.fill("T042 audit");
    assert.deepEqual(await page.locator(".rooms-tasks .rt-row-title").allInnerTexts(), ["Audit failover logs"]);

    for (const secret of ["PrivateTokenZ88", "NeverShowMe44", "550e8400"]) {
      await input.fill(secret);
      assert.equal(await page.locator(".rooms-tasks .rt-row").count(), 0, `filter must not match "${secret}"`);
    }

    await page.locator(".rooms-tasks .rt-search-clear").click();
  });

  await step("desktop 1440: Detail pane shows Reference + >=44px Copy affordance without leaking private properties", async () => {
    const { page } = desk;
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Verify failover checklist" }).click();
    await page.waitForSelector(".rooms-tasks .rt-detail-pane .rt-detail-ref", WAIT);

    const detail = await page.evaluate(() => {
      const pane = document.querySelector(".rooms-tasks .rt-detail-pane");
      const ref = pane.querySelector(".rt-detail-ref")?.textContent?.trim();
      const copy = pane.querySelector(".rt-ref-copy");
      const rect = copy?.getBoundingClientRect();
      return {
        ref,
        copyW: rect?.width ?? 0,
        copyH: rect?.height ?? 0,
        text: pane.innerText,
      };
    });
    assert.equal(detail.ref, "T042");
    assert.ok(detail.copyW >= 44 && detail.copyH >= 44, `desktop copy button >=44x44, got ${detail.copyW}x${detail.copyH}`);
    assert.ok(detail.text.includes(OPS_FILE), "detail still shows real file path");
    assert.doesNotMatch(detail.text, /\bunique\b/i, "detail never implies uniqueness");
    await assertNoPrivateLeak(page, "desktop detail pane");

    await page.locator(".rooms-tasks .rt-detail-pane .rt-ref-copy").click();
    await page.waitForSelector(".rooms-tasks .rt-detail-pane .rt-ref-copy.is-copied", WAIT);
    const copied = await page.evaluate(() => window.__copiedRefs.slice());
    assert.ok(copied.includes("T042"), `expected copied refs to include T042, got ${JSON.stringify(copied)}`);

    // Task with only private properties shows NO Reference row.
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Follow up without handle" }).click();
    await page.waitForFunction(() => /Follow up without handle/.test(document.querySelector(".rooms-tasks .rt-detail-pane .rt-detail-title")?.textContent ?? ""), null, WAIT);
    assert.equal(await page.locator(".rooms-tasks .rt-detail-pane .rt-detail-ref-row").count(), 0);
    await assertNoPrivateLeak(page, "desktop private-only detail");
  });

  await step("desktop 1440: Global search Open tasks shows TIDs, ranks exact reference first, keeps duplicates & hides private props", async () => {
    const { page } = desk;
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector(".palette.rs-bar", WAIT);

    // All filter: Open tasks shows both exact T042 tasks before the T042 title-only task.
    await page.locator(".palette .cb-input").fill("T042");
    await waitSearchSettled(page);
    await page.waitForSelector('.palette .item[data-key^="task:"]', WAIT);
    const allRows = await searchRows(page);
    const allTasks = allRows.filter((r) => r.group === "Open tasks");
    assert.ok(allTasks.length >= 3, `expected >=3 Open tasks for T042, got ${JSON.stringify(allTasks)}`);
    assert.equal(allTasks[0].ref, "T042", "first Open task is an exact TID reference");
    assert.equal(allTasks[1].ref, "T042", "second Open task is the duplicate exact TID reference");
    assert.notEqual(allTasks[0].key, allTasks[1].key, "duplicate TIDs stay distinct rows");
    assert.match(allTasks[2].text, /T042 summary review/, "title-only match ranks after exact TID references");
    assert.equal(allTasks[2].ref, null, "title-only match shows no TID badge");
    await assertNoPrivateLeak(page, "desktop search All for T042");

    // Tasks filter: private properties and invalid TIDs return zero Open tasks.
    await page.locator(".palette .rs-filters .chip", { hasText: "Tasks" }).click();
    for (const secret of ["PrivateTokenZ88", "NeverShowMe44", "550e8400"]) {
      await page.locator(".palette .cb-input").fill(secret);
      await page.waitForSelector(".palette .rs-empty", WAIT);
      assert.equal(await page.locator('.palette .item[data-key^="task:"]').count(), 0, `Tasks filter must not match "${secret}"`);
    }

    // Clicking a duplicate T042 hit opens its exact file without modifying disk.
    await page.locator(".palette .cb-input").fill("t042");
    await page.waitForSelector('.palette .item[data-key^="task:"]', WAIT);
    const beforeClient = readFileSync(join(fx.vault, CLIENT_FILE), "utf8");
    await page.locator('.palette .item[data-key^="task:"]', { hasText: "Audit failover logs" }).click();
    await page.waitForSelector(".rs-trail:not(.hidden)", WAIT);
    assert.equal(readFileSync(join(fx.vault, CLIENT_FILE), "utf8"), beforeClient, "opening from search never modifies disk");
    await page.locator(".rs-trail .rs-trail-close").click();
  });

  await step("desktop 1440: Completing one duplicate T042 task writes by (path, line, title), never TID, leaving sibling untouched", async () => {
    const { page } = desk;
    await page.evaluate(() => { location.hash = "#/tasks"; });
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    const payloads = [];
    const onReq = (req) => {
      if (req.method() === "POST" && req.url().endsWith("/api/tasks/action")) {
        try { payloads.push(JSON.parse(req.postData() ?? "{}")); } catch { /* ignore */ }
      }
    };
    page.on("request", onReq);
    try {
      const beforeClient = readFileSync(join(fx.vault, CLIENT_FILE), "utf8");
      const opsRow = page.locator(".rooms-tasks .rt-row", { hasText: "Verify failover checklist" });
      await opsRow.locator(".rt-check").click();
      await page.waitForSelector(".rooms-tasks .rt-receipt.is-ok", WAIT);
      assert.equal(payloads.length, 1, "one task action request sent");
      assert.equal(payloads[0].path, OPS_FILE);
      assert.equal(payloads[0].title, "Verify failover checklist");
      assert.equal("tid" in payloads[0], false, "never sends tid in write payload");
      assert.equal("properties" in payloads[0], false, "never sends properties in write payload");
      assert.equal(readFileSync(join(fx.vault, CLIENT_FILE), "utf8"), beforeClient, "duplicate T042 task in other file stays untouched");
      assert.equal(
        await page.locator(".rooms-tasks .rt-row", { hasText: "Audit failover logs" }).locator(".rt-ref").innerText(),
        "T042",
        "remaining duplicate T042 task stays open with its reference",
      );
      // Undo so narrow 320px run sees both duplicates cleanly.
      await page.locator(".rooms-tasks .rt-receipt button", { hasText: "Undo" }).click();
      await page.waitForSelector('.rooms-tasks .rt-row:has-text("Verify failover checklist")', WAIT);
    } finally {
      page.off("request", onReq);
    }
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
    init: installClipboardProbe,
  });

  await step("narrow 320: Tasks list, detail bottom sheet copy affordance, and search fit with >=44px targets and zero overflow", async () => {
    const { page } = narrow;
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    const listMetrics = await page.evaluate(() => {
      const check = document.querySelector(".rooms-tasks .rt-check")?.getBoundingClientRect();
      const refs = [...document.querySelectorAll(".rooms-tasks .rt-ref")].map((el) => ({
        text: el.textContent?.trim(),
        right: el.getBoundingClientRect().right,
      }));
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        checkW: check?.width ?? 0,
        checkH: check?.height ?? 0,
        refs,
        vw: window.innerWidth,
      };
    });
    assert.equal(listMetrics.overflow, false, "no horizontal overflow on 320px Tasks list");
    assert.ok(listMetrics.checkW >= 44 && listMetrics.checkH >= 44, "completion hit target >= 44x44 at 320px");
    assert.equal(listMetrics.refs.filter((r) => r.text === "T042").length, 2, "both duplicate T042 labels visible at 320px");
    assert.ok(listMetrics.refs.every((r) => r.right <= listMetrics.vw + 0.5), "TID pills stay within 320px viewport");
    await assertNoPrivateLeak(page, "320px tasks list");

    // Open phone detail bottom sheet and verify Reference + >=44px Copy affordance + zero overflow.
    await page.locator(".rooms-tasks .rt-row-main", { hasText: "Audit failover logs" }).click();
    await page.waitForSelector('.rt-sheet[role="dialog"] .rt-detail-ref', WAIT);
    const sheetMetrics = await page.evaluate(() => {
      const sheet = document.querySelector(".rt-sheet");
      const copy = sheet.querySelector(".rt-ref-copy").getBoundingClientRect();
      const ref = sheet.querySelector(".rt-detail-ref").textContent?.trim();
      return {
        ref,
        copyW: copy.width,
        copyH: copy.height,
        copyRight: copy.right,
        sheetOverflow: sheet.scrollWidth > sheet.clientWidth + 1,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        vw: window.innerWidth,
      };
    });
    assert.equal(sheetMetrics.ref, "T042");
    assert.ok(sheetMetrics.copyW >= 44 && sheetMetrics.copyH >= 44, `320px copy button >=44x44, got ${sheetMetrics.copyW}x${sheetMetrics.copyH}`);
    assert.ok(sheetMetrics.copyRight <= sheetMetrics.vw + 0.5, "320px copy button stays inside viewport");
    assert.equal(sheetMetrics.sheetOverflow || sheetMetrics.docOverflow, false, "no overflow in 320px detail sheet");
    await assertNoPrivateLeak(page, "320px detail sheet");

    await page.locator(".rt-sheet .rt-ref-copy").click();
    await page.waitForSelector(".rt-sheet .rt-ref-copy.is-copied", WAIT);
    const copied320 = await page.evaluate(() => window.__copiedRefs.slice());
    assert.ok(copied320.includes("T042"), `320px copied refs should include T042, got ${JSON.stringify(copied320)}`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rt-sheet", { state: "detached", ...WAIT });

    // Open Rooms Search at 320px via the real UI Search button (works in both source and built assets).
    await page.locator('button[data-focus="tasks:search"]').click();
    await page.waitForSelector(".palette.rs-bar.is-phone-search", WAIT);
    await page.locator(".palette .rs-filters .chip", { hasText: "Tasks" }).click();
    await page.locator(".palette .cb-input").fill("T042");
    await page.waitForSelector('.palette .item[data-key^="task:"]', WAIT);

    const search320 = await searchRows(page);
    const taskHits320 = search320.filter((r) => r.group === "Open tasks");
    assert.ok(taskHits320.length >= 3);
    assert.equal(taskHits320[0].ref, "T042");
    assert.equal(taskHits320[1].ref, "T042");
    assert.match(taskHits320[2].text, /T042 summary review/);
    const searchFit320 = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      rowOverflow: [...document.querySelectorAll(".palette .rs-row")].some((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5),
      smallButtons: [...document.querySelectorAll(".palette button")]
        .filter((el) => el.getClientRects().length)
        .filter((el) => el.getBoundingClientRect().height < 44).length,
    }));
    assert.equal(searchFit320.overflow || searchFit320.rowOverflow, false, `320px search fit: ${JSON.stringify(searchFit320)}`);
    assert.equal(searchFit320.smallButtons, 0, "all visible search buttons >=44px at 320px");
    await assertNoPrivateLeak(page, "320px search");
    await page.keyboard.press("Escape");
  });

  assert.deepEqual(narrow.errors, [], `narrow 320px page errors: ${narrow.errors.join("; ")}`);
  await narrow.ctx.close();

  // ------------------------------------------------------------ Legacy UI (?rooms=off)
  const legacy = await fx.connect(browser, { width: 1440, height: 900, rooms: "off", hash: "#/tasks" });
  await step("legacy (?rooms=off): Tasks and Search stay unchanged without Rooms TID chips or private property leaks", async () => {
    const { page } = legacy;
    await page.waitForSelector('.tasks-view[data-tasks-shell="1"]', WAIT);
    assert.equal(await page.locator(".rooms-tasks").count(), 0);
    assert.equal(await page.locator(".rt-ref").count(), 0);
    await assertNoPrivateLeak(page, "legacy tasks");

    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector(".palette.command-bar", WAIT);
    assert.equal(await page.locator(".palette.rs-bar").count(), 0);
    await page.locator(".palette .cb-input").fill("T042");
    await page.waitForSelector(".palette .item", WAIT);
    assert.equal(await page.locator(".rs-task-ref").count(), 0);
    await assertNoPrivateLeak(page, "legacy command bar");
  });
  assert.deepEqual(legacy.errors, [], `legacy page errors: ${legacy.errors.join("; ")}`);
  await legacy.ctx.close();
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await fx.close();
}

const failed = results.filter(([s]) => s !== "✔");
console.log(`\nRooms handles check (${process.env.ROOMS_BROWSER || "chromium"} · ${process.env.PEERS_ROOMS_ASSETS || "default"}): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
