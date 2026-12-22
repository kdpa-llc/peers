#!/usr/bin/env node
/**
 * Browser check of Rooms task outcomes (?rooms=all, SPEC §5) against the real
 * vault files of a disposable demo copy at a fixed vault date (Fri 11 Dec 2026, Los Angeles).
 *
 * The fixture mixes three Org headings with repeaters, a deadline and nested subheadings, an Org
 * checkbox under a plain heading, nested Markdown checkboxes and a CRLF Markdown file. Each step
 * reseeds the files (as a hand edit the watcher reports) and checks the bytes on disk:
 * - groups keep scheduled and deadline apart; checkboxes get no invented date
 * - mixed Tomorrow: 3 Org headings move, 2 checkboxes stay byte for byte; guarded Undo restores
 * - Mark done across 4 files: repeaters advance, a nested heading closes, CRLF survives;
 *   Undo after a later hand edit keeps that file and restores only the unchanged ones
 * - partial failure: confirmed, skipped and failed buckets; retry sends only failures that are
 *   still open after a refresh and never replays a success
 * - lost connection before and after the server write: unknown, no Undo or retry, one write
 * - nested deletes: Cancel holds focus, a changed preview must be confirmed again, an edit
 *   between the preview GET and the POST is refused, Undo restores both files
 * - project/type filters, group scope, hidden-selection warning and keyboard selection
 * - 320 px phone: no sideways scroll, 44 px targets, review fits; 1440 desktop
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/rooms-task-outcomes-check.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const DEADLINE_MS = 240_000;
const FIRST_LOAD = { timeout: 25_000 };
const watchdog = setTimeout(() => {
  console.error(`rooms-task-outcomes-check: no result within ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

const K = "Projects/Kitchen Renovation/Tasks.org";
const E = "Areas/Family/Errands.org";
const M = "Projects/Website Relaunch/Launch tasks.md";
const N = "Inbox/Errands.md";
const lines = (...l) => l.join("\n") + "\n";
const K0 = lines(
  "#+TITLE: Kitchen tasks",
  "* NEXT Book the tiler",
  "SCHEDULED: <2026-12-11 Fri>",
  "* TODO Call Mum about Sunday",
  "SCHEDULED: <2026-12-10 Thu +1w>",
  "* TODO Order grout :shop:",
  "DEADLINE: <2026-12-09 Wed -2d>",
  "* TODO Plan the splashback",
  "** TODO Pick tile colour",
  "** TODO Measure wall",
  "   Notes about the wall.",
  "* WAITING Plumber quote",
  ":PROPERTIES:",
  ":ID: plumber-1",
  ":END:",
);
const E0 = lines(
  "#+TODO: TODO NEXT WAITING | DONE CANCELLED",
  "* NEXT Water the plants",
  "SCHEDULED: <2026-12-11 Fri .+2d>",
  "* TODO Renew passport",
  "DEADLINE: <2026-12-14 Mon>",
  "* Groceries",
  "- [ ] Buy stamps",
);
const M0 = lines(
  "# Launch tasks",
  "",
  "- [ ] Write the launch email",
  "- [ ] Check redirects",
  "  - [ ] Old blog URLs",
  "  - [ ] Old shop URLs",
  "- [x] Book the photographer",
);
const N0 = "# Errands\r\n\r\n- [ ] Post the parcel\r\n- [ ] Return library books\r\n";
const SEED = { [K]: K0, [E]: E0, [M]: M0, [N]: N0 };
/** Replace whole lines (1-based) of a seed; `null` removes, an array inserts several. */
function edit(text, changes) {
  const out = text.slice(0, -1).split("\n");
  for (const [n, v] of Object.entries(changes).sort((a, b) => Number(b[0]) - Number(a[0]))) {
    out.splice(Number(n) - 1, 1, ...(v === null ? [] : Array.isArray(v) ? v : [v]));
  }
  return out.join("\n") + "\n";
}
const CLOSED = "CLOSED: [2026-12-11 Fri 10:15]";

const fx = await fixture({
  prepare(vault) {
    for (const [rel, text] of Object.entries(SEED)) writeFileSync(join(vault, rel), text);
  },
});
const abs = (rel) => join(fx.vault, rel);
const read = (rel) => readFileSync(abs(rel), "utf8");
const sha = (rel) => createHash("sha256").update(readFileSync(abs(rel))).digest("hex");
/** A hand edit, reported the way the file watcher reports one unless `quiet`. */
function handEdit(rel, text, { quiet = false } = {}) {
  writeFileSync(abs(rel), text);
  if (!quiet) fx.app.watcher.emit(rel);
}
function reseed() {
  for (const [rel, text] of Object.entries(SEED)) handEdit(rel, text);
  assert.equal(fx.app.tasks().tasks.filter((t) => t.path === K).length, 7, "seeded Kitchen tasks indexed");
}
function sameFiles(expected, label) {
  for (const [rel, text] of Object.entries({ ...SEED, ...expected })) {
    assert.equal(read(rel), text, `${label}: bytes of ${rel}`);
  }
}
async function until(fn, description, timeout = 8_000) {
  const end = performance.now() + timeout;
  for (;;) {
    let last;
    try { if (await fn()) return; } catch (err) { last = err; }
    if (performance.now() > end) throw new Error(`Timed out after ${timeout} ms waiting for ${description}${last ? `: ${last.message}` : ""}`);
    await delay(50);
  }
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
const results = [];
const bugs = [];
let soft = [];
/** Record a failed expectation and keep going, so later checks in the step still run. */
async function expectSoft(fn) {
  try { await fn(); } catch (err) { soft.push(err.message.split("\n")[0]); }
}
async function step(name, fn) {
  const open = [];
  const open1 = async (opts) => {
    const c = await fx.connect(browser, { hash: "#/tasks", ...opts });
    open.push(c);
    const posts = [];
    c.page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (r.method() === "POST" && /^\/api\/(tasks\/(batch|action)|file\/restore)$/.test(path)) {
        posts.push({ path, body: r.postDataJSON() });
      }
    });
    await c.page.locator('.rooms-tasks[data-rooms-tasks="1"] .rt-row').first().waitFor(FIRST_LOAD);
    return { ...c, posts };
  };
  soft = [];
  try {
    reseed();
    await fn(open1);
    if (soft.length) throw new Error(soft.join("; "));
    for (const c of open) assert.deepEqual(c.errors, [], "no page errors");
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    bugs.push(`${name}: ${err.message.split("\n").slice(0, 6).join(" ")}`);
    console.log(`  ✖ ${name}\n      ${err.message.split("\n").slice(0, 8).join("\n      ")}`);
    for (const c of open) await shot(c.page, "task-outcomes-fail-" + results.length).catch(() => {});
  } finally {
    for (const c of open) await c.ctx.close().catch(() => {});
    try { renameSync(join(dirname(fx.vault), "Errands.org.away"), abs(E)); } catch { /* not moved */ }
  }
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const row = (page, title) => page.locator(".rooms-tasks .rt-row")
  .filter({ has: page.locator(".rt-row-title", { hasText: new RegExp(`^${esc(title)}$`) }) });
const txt = async (loc) => (await loc.textContent()).replace(/\s+/g, " ");
const review = (page) => page.locator(".modal .rt-review-modal");
const receipt = (page) => page.locator(".rooms-tasks .rt-receipt");
const batchBtn = (page, label) => page.locator(".rooms-tasks .rt-batch-bar button", { hasText: label });
const receiptBtn = (page, label) => receipt(page).locator("button", { hasText: label });
async function enterSelect(page) {
  await page.locator(".rooms-tasks .rt-select-btn").click();
  await page.locator(".rooms-tasks .rt-select-head").waitFor();
}
async function pick(page, ...titles) {
  for (const t of titles) {
    const r = row(page, t);
    await r.locator(".rt-row-select").click();
    assert.equal(await r.locator(".rt-row-select").getAttribute("aria-checked"), "true", `${t} selected`);
  }
}
async function receiptHeading(page, text) {
  const heading = receipt(page).locator(".rt-receipt-heading");
  await heading.filter({ hasText: text }).waitFor();
  return (await heading.innerText()).trim();
}
async function groupOf(page, title) {
  return row(page, title).evaluate((el) => el.closest("[data-date-group]")?.getAttribute("data-date-group"));
}
async function openFilters(page) {
  const panel = page.locator(".rooms-tasks .rt-filter-panel");
  if (!(await panel.evaluate((el) => el.open))) await panel.locator("summary").click();
}
async function chooseProject(page, name) {
  const sel = page.locator('.rooms-tasks select[aria-label="Filter by project"]');
  const value = await sel.evaluate((el, n) => [...el.options].find((o) => o.text.startsWith(n + " ("))?.value, name);
  assert.ok(value, `project option ${name}`);
  await sel.selectOption(value);
}

try {
  await step("phone 393: groups keep deadline and scheduled apart; mixed Tomorrow moves 3 Org headings, leaves 2 checkboxes, Undo restores", async (open) => {
    const { page, posts } = await open({ hasTouch: true, isMobile: true });
    assert.equal(await groupOf(page, "Order grout"), "overdue");
    assert.equal(await groupOf(page, "Call Mum about Sunday"), "overdue");
    assert.equal(await groupOf(page, "Book the tiler"), "today");
    assert.equal(await groupOf(page, "Water the plants"), "today");
    assert.equal(await groupOf(page, "Renew passport"), "next7");
    assert.equal(await groupOf(page, "Write the launch email"), "later");
    assert.equal(await groupOf(page, "Buy stamps"), "later");
    const meta = async (t) => (await row(page, t).locator(".rt-row-meta").innerText()).trim();
    assert.match(await meta("Order grout"), /2 days late\s*· Wed 9 Dec/);
    assert.match(await meta("Call Mum about Sunday"), /Scheduled 1 day ago\s*· Thu 10 Dec/);
    assert.match(await meta("Renew passport"), /Due Mon 14 Dec/);
    assert.equal(await row(page, "Write the launch email").locator(".rt-row-date").count(), 0, "no invented date for a checkbox");
    assert.match(await row(page, "Write the launch email").locator(".rt-row-main").getAttribute("aria-label"), /No date \(plain checkbox\)/);
    const total = await page.locator(".rt-row-main").count();
    const late = await page.locator('[data-date-group="overdue"] .rt-row-main').count();
    assert.equal(late, 3, "two seeded deadlines and the example vault's overdue task");
    assert.equal(await page.locator(".rt-totals").innerText(), `${total} open · ${late} overdue`);
    assert.match(await row(page, "Call Mum about Sunday").innerText(), /\+1w/, "repeater shown");

    await enterSelect(page);
    await pick(page, "Book the tiler", "Call Mum about Sunday", "Order grout", "Write the launch email", "Buy stamps");
    assert.equal((await page.locator(".rt-select-count").innerText()).trim(), "5 selected");
    assert.match(await page.locator(".rt-select-summary").innerText(), /3 Org headings and 2 checkboxes selected/);
    sameFiles({}, "selecting changes nothing");

    await batchBtn(page, "Tomorrow").click();
    const r = review(page);
    await r.waitFor();
    assert.equal((await r.locator("h3").innerText()).trim(), "Move 3 of 5 tasks?");
    const text = await txt(r);
    assert.match(text, /Will update \(3\)/);
    assert.match(text, /Order grout[\s\S]*Moves deadline to Sat 12 Dec/);
    assert.match(text, /Book the tiler[\s\S]*Moves scheduled date to Sat 12 Dec/);
    const unchanged = text.slice(text.indexOf("Will stay unchanged (2)"));
    assert.match(unchanged, /^Will stay unchanged \(2\)/);
    assert.match(unchanged, /Write the launch email.*will stay in Launch tasks\.md/);
    assert.match(unchanged, /Buy stamps.*will stay in Errands\.org/);
    await r.locator(".rt-btn-commit", { hasText: "Move 3 to Sat 12 Dec" }).click();
    assert.equal(await receiptHeading(page, "moved"), "3 moved · 2 unchanged");
    const sent = posts.filter((p) => p.path === "/api/tasks/batch");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body.items.map((i) => i.title).sort(), ["Book the tiler", "Call Mum about Sunday", "Order grout"]);
    assert.equal(sent[0].body.date, "2026-12-12");
    sameFiles({
      [K]: edit(K0, { 3: "SCHEDULED: <2026-12-12 Sat>", 5: "SCHEDULED: <2026-12-12 Sat +1w>", 7: "DEADLINE: <2026-12-12 Sat -2d>" }),
    }, "after mixed Tomorrow");
    const box = await txt(receipt(page));
    assert.match(box, /Unchanged \(skipped\) \(2\)/);
    assert.equal(await page.locator(".rooms-tasks .rt-select-head").count(), 0, "a clean result leaves Select");

    await receiptBtn(page, "Undo").click();
    await until(() => read(K) === K0, "Undo to restore Tasks.org");
    sameFiles({}, "after Undo");
    const restore = posts.filter((p) => p.path === "/api/file/restore");
    assert.equal(restore.length, 1);
    assert.equal(typeof restore[0].body.expect_hash, "string", "Undo names the version it expects");
  });

  await step("Mark done across 4 files: repeaters advance, nested heading closes, CRLF kept; Undo after a hand edit keeps that file", async (open) => {
    const { page } = await open({ hasTouch: true, isMobile: true });
    await enterSelect(page);
    await pick(page, "Call Mum about Sunday", "Water the plants", "Pick tile colour", "Old blog URLs", "Post the parcel");
    await batchBtn(page, "Mark done").click();
    const r = review(page);
    await r.waitFor();
    assert.match(await txt(r), /Call Mum about Sunday[\s\S]*Repeating \(\+1w\)/);
    await r.locator(".rt-btn-commit", { hasText: "Mark 5 done" }).click();
    assert.equal(await receiptHeading(page, "completed"), "5 completed");
    const box = await txt(receipt(page));
    assert.match(box, /2 repeating Org tasks advanced/);
    assert.match(box, /Call Mum about Sunday[\s\S]*Advanced to Thu 17 Dec/);
    assert.match(box, /Water the plants[\s\S]*Advanced to Sun 13 Dec/);
    const done = {
      [K]: edit(K0, { 5: "SCHEDULED: <2026-12-17 Thu +1w>", 9: ["** DONE Pick tile colour", CLOSED] }),
      [E]: edit(E0, { 3: "SCHEDULED: <2026-12-13 Sun .+2d>" }),
      [M]: edit(M0, { 5: "  - [x] Old blog URLs" }),
      [N]: "# Errands\r\n\r\n- [x] Post the parcel\r\n- [ ] Return library books\r\n",
    };
    sameFiles(done, "after Mark done");
    assert.equal(await row(page, "Call Mum about Sunday").count(), 1, "a repeating task stays open");
    assert.equal(await row(page, "Pick tile colour").count(), 0);

    const later = done[M] + "- [ ] Added by hand\n";
    handEdit(M, later);
    await receiptBtn(page, "Undo").click();
    await receipt(page).locator(".rt-receipt-heading", { hasText: "Undo could not restore every file" }).waitFor();
    assert.match(await txt(receipt(page)), /Launch tasks\.md: File changed since this edit/);
    sameFiles({ [M]: later }, "after a guarded Undo");
  });

  await step("partial failure: buckets name each item; retry revalidates and sends only the still-open failure", async (open) => {
    const { page, posts } = await open({ hasTouch: true, isMobile: true });
    await enterSelect(page);
    await pick(page, "Book the tiler", "Order grout", "Renew passport", "Water the plants", "Write the launch email", "Buy stamps");
    await batchBtn(page, "Tomorrow").click();
    await review(page).waitFor();
    assert.equal((await review(page).locator("h3").innerText()).trim(), "Move 4 of 6 tasks?");
    const handDone = edit(E0, { 2: "* DONE Water the plants" });
    // Errands.org is moved away while the server handles the write, then comes back with
    // Water the plants finished by hand. The response is the server's own.
    await page.route("**/api/tasks/batch", async (route) => {
      renameSync(abs(E), join(dirname(fx.vault), "Errands.org.away"));
      try {
        const response = await route.fetch();
        renameSync(join(dirname(fx.vault), "Errands.org.away"), abs(E));
        handEdit(E, handDone);
        await route.fulfill({ response });
      } catch (err) {
        await route.abort().catch(() => {});
        throw err;
      }
    }, { times: 1 });
    await review(page).locator(".rt-btn-commit", { hasText: "Move 4 to Sat 12 Dec" }).click();
    assert.equal(await receiptHeading(page, "failed"), "2 moved · 2 unchanged · 2 failed");
    const box = await txt(receipt(page));
    assert.match(box, /Confirmed \(2\)/);
    const skippedPart = box.slice(box.indexOf("Unchanged (skipped) (2)"), box.indexOf("Failed (2)"));
    assert.match(skippedPart, /Write the launch email/);
    assert.match(skippedPart, /Buy stamps/);
    assert.match(box.slice(box.indexOf("Failed (2)")), /Renew passport.*Water the plants|Water the plants.*Renew passport/);
    const moved = edit(K0, { 3: "SCHEDULED: <2026-12-12 Sat>", 7: "DEADLINE: <2026-12-12 Sat -2d>" });
    sameFiles({ [K]: moved, [E]: handDone }, "after a partial write");
    // The response lists no Errands.org rows (the file was away); the next refresh brings
    // Renew passport back. It is still a confirmed failure, so it stays selected and marked.
    const renew = row(page, "Renew passport");
    await renew.waitFor();
    await expectSoft(async () => assert.equal(await renew.locator(".rt-row-select").getAttribute("aria-checked"), "true",
      "failed Renew passport stays selected after the list refreshes"));
    await expectSoft(async () => assert.equal(await renew.locator(".rt-unresolved-pill").count(), 1,
      "failed Renew passport keeps its Unresolved marker after the list refreshes"));
    assert.equal(await row(page, "Book the tiler").locator(".rt-row-select").getAttribute("aria-checked"), "false", "a success is deselected");

    await receiptBtn(page, "Revalidate & retry 2 failed").click();
    const r = review(page);
    await r.waitFor();
    assert.equal((await r.locator("h3").innerText()).trim(), "Move 1 task?");
    assert.doesNotMatch(await txt(r), /Water the plants|Book the tiler|Order grout/);
    await r.locator(".rt-btn-commit", { hasText: "Move 1 to Sat 12 Dec" }).click();
    assert.equal(await receiptHeading(page, /^1 moved$/), "1 moved");
    const sent = posts.filter((p) => p.path === "/api/tasks/batch");
    assert.equal(sent.length, 2, "one retry request");
    assert.deepEqual(sent[1].body.items, [{ path: E, line: 4, title: "Renew passport" }]);
    sameFiles({ [K]: moved, [E]: edit(handDone, { 5: "DEADLINE: <2026-12-12 Sat>" }) }, "after the retry");
  });

  await step("lost connection: before the server nothing changes; after the write it is unknown, written once, never replayed", async (open) => {
    const { page, posts } = await open({ hasTouch: true, isMobile: true });
    await enterSelect(page);
    await pick(page, "Order grout", "Plumber quote");
    await page.route("**/api/tasks/batch", (route) => route.abort("internetdisconnected"), { times: 1 });
    await batchBtn(page, "Mark done").click();
    await review(page).locator(".rt-btn-commit", { hasText: "Mark 2 done" }).click();
    assert.equal(await receiptHeading(page, "unknown"), "2 unresolved (result unknown)");
    const actions = async () => (await receipt(page).locator(".rt-receipt-actions button").allInnerTexts()).map((s) => s.trim());
    assert.deepEqual(await actions(), ["Check current tasks"], "no Undo or retry when the result is unknown");
    assert.equal(await page.locator(".rooms-tasks .rt-unresolved-pill").count(), 2);
    assert.equal(await batchBtn(page, "Mark done").isDisabled(), true, "lost response cannot be retried as a batch");
    sameFiles({}, "after a refused connection");
    await receiptBtn(page, "Check current tasks").click();
    await receipt(page).waitFor({ state: "detached" });
    assert.equal(await page.locator(".rooms-tasks .rt-unresolved-pill").count(), 0);
    assert.equal(await row(page, "Order grout").count(), 1, "still open after the check");
    assert.equal(await page.locator('.rt-row-select[aria-checked="true"]').count(), 0, "reviewed rows must be chosen again");
    await pick(page, "Order grout", "Plumber quote");

    await page.route("**/api/tasks/batch", async (route) => {
      const response = await route.fetch();
      await response.body();
      await route.abort("connectionreset");
    }, { times: 1 });
    await batchBtn(page, "Mark done").click();
    await review(page).locator(".rt-btn-commit", { hasText: "Mark 2 done" }).click();
    assert.equal(await receiptHeading(page, "unknown"), "2 unresolved (result unknown)");
    assert.deepEqual(await actions(), ["Check current tasks"]);
    const written = edit(K0, {
      6: "* DONE Order grout :shop:",
      7: `${CLOSED} DEADLINE: <2026-12-09 Wed -2d>`,
      12: ["* DONE Plumber quote", CLOSED],
    });
    sameFiles({ [K]: written }, "after a lost response");
    await page.waitForTimeout(600);
    assert.equal(posts.filter((p) => p.path === "/api/tasks/batch").length, 2, "no automatic replay");
    await receiptBtn(page, "Check current tasks").click();
    await row(page, "Order grout").waitFor({ state: "detached" });
    assert.equal(await row(page, "Plumber quote").count(), 0);
    sameFiles({ [K]: written }, "checking changes nothing");
  });

  await step("desktop 1440: nested delete review, Enter cancels, changed preview reconfirmed, Undo restores both files", async (open) => {
    const { page, posts } = await open({ width: 1440, height: 900 });
    await enterSelect(page);
    await pick(page, "Plan the splashback", "Check redirects");
    await batchBtn(page, "Delete").click();
    const r = review(page);
    const commit = r.locator(".rt-btn-commit");
    await commit.and(page.locator(":enabled")).waitFor();
    const text = await txt(r);
    assert.match(text, /Delete 2 tasks\?/);
    assert.match(text, /Affects 2 files/);
    assert.match(text, /Nested content will also be removed/);
    assert.match(text, new RegExp(`Plan the splashback[\\s\\S]*${esc(K)} · line 8`));
    assert.match(text, new RegExp(`Check redirects[\\s\\S]*${esc(M)} · line 4`));
    await until(() => page.evaluate(() => document.activeElement?.classList.contains("rt-btn-cancel")), "Cancel to hold focus");
    await page.keyboard.press("Enter");
    await r.waitFor({ state: "detached" });
    sameFiles({}, "Enter on the review deletes nothing");
    assert.equal(posts.length, 0);

    await batchBtn(page, "Delete").click();
    await commit.and(page.locator(":enabled")).waitFor();
    const handK = K0 + "* TODO Added by hand\n";
    handEdit(K, handK);
    await commit.click();
    await r.locator(".rt-alert", { hasText: "Preview changed" }).waitFor();
    assert.equal(posts.length, 0, "a changed preview is not sent");
    await commit.and(page.locator(":enabled")).waitFor();
    const before = { [K]: sha(K), [M]: sha(M) };
    await commit.click();
    assert.equal(await receiptHeading(page, "deleted"), "2 deleted");
    assert.equal(posts[0].body.force, true);
    assert.deepEqual(posts[0].body.expect_hashes, before, "the POST names the reviewed versions");
    const deleted = {
      [K]: edit(handK, { 8: null, 9: null, 10: null, 11: null }),
      [M]: edit(M0, { 4: null, 5: null, 6: null }),
    };
    sameFiles(deleted, "after the nested delete");
    await receiptBtn(page, "Undo").click();
    await until(() => read(K) === handK && read(M) === M0, "Undo to restore both files");
    sameFiles({ [K]: handK }, "after Undo of the delete");
  });

  await step("desktop 1440: an edit between the preview GET and the delete POST is refused; retry reviews again", async (open) => {
    const { page, posts } = await open({ width: 1440, height: 900 });
    await enterSelect(page);
    await pick(page, "Plumber quote");
    await batchBtn(page, "Delete").click();
    const commit = review(page).locator(".rt-btn-commit");
    await commit.and(page.locator(":enabled")).waitFor();
    const late = K0 + "* TODO Late edit\n";
    await page.route("**/api/tasks/batch", async (route) => {
      handEdit(K, late, { quiet: true });
      await route.continue();
    }, { times: 1 });
    await commit.click();
    assert.equal(await receiptHeading(page, "failed"), "1 failed");
    assert.match(await txt(receipt(page)), /Plumber quote[\s\S]*Page changed\. Review the deletion again\./);
    sameFiles({ [K]: late }, "a stale delete changes nothing");
    fx.app.watcher.emit(K);

    await receiptBtn(page, "Revalidate & retry 1 failed").click();
    await commit.and(page.locator(":enabled")).waitFor();
    assert.match(await txt(review(page)), /Delete this task\?[\s\S]*Plumber quote/);
    await commit.click();
    assert.equal(await receiptHeading(page, "deleted"), "1 deleted");
    assert.equal(posts.filter((p) => p.path === "/api/tasks/batch").length, 2);
    sameFiles({ [K]: edit(late, { 12: null, 13: null, 14: null, 15: null }) }, "after the reviewed retry");
  });

  await step("desktop 1440: keyboard single delete with an edit before the POST is refused; d advances a repeater", async (open) => {
    const { page, posts } = await open({ width: 1440, height: 900 });
    await openFilters(page);
    await page.locator(".rooms-tasks .rt-search-input").fill("library");
    await until(async () => (await page.locator(".rooms-tasks .rt-row").count()) === 1, "one search result");
    await page.locator(".rooms-tasks .rt-title").click();
    await page.keyboard.press("j");
    await page.keyboard.press("Delete");
    const commit = review(page).locator(".rt-btn-commit");
    await commit.and(page.locator(":enabled")).waitFor();
    assert.match(await txt(review(page)), /Delete this task\?[\s\S]*Return library books[\s\S]*Inbox\/Errands\.md · line 4/);
    const late = N0 + "- [ ] Late hand edit\r\n";
    await page.route("**/api/tasks/action", async (route) => {
      handEdit(N, late, { quiet: true });
      await route.continue();
    }, { times: 1 });
    await commit.click();
    await receiptHeading(page, "Could not update task");
    assert.match(await txt(receipt(page)), /page changed/i);
    sameFiles({ [N]: late }, "a stale single delete changes nothing");
    assert.equal(posts[0].body.expect_hashes[N], createHash("sha256").update(N0).digest("hex"));
    fx.app.watcher.emit(N);

    await page.locator(".rooms-tasks .rt-search-input").fill("plants");
    await until(async () => (await page.locator(".rooms-tasks .rt-row").count()) === 1, "one plants row");
    await page.locator(".rooms-tasks .rt-title").click();
    await page.keyboard.press("j");
    await page.keyboard.press("d");
    await receiptHeading(page, "Repeated to Sun 13 Dec");
    sameFiles({ [N]: late, [E]: edit(E0, { 3: "SCHEDULED: <2026-12-13 Sun .+2d>" }) }, "after d on a repeater");
  });

  await step("#25: custom Org keywords are the available choices and a change keeps the file workflow", async (open) => {
    const original = lines(":PROPERTIES:", ":ID: topic", ":END:", "#+TODO: DRAFT REVIEW SHIPPED", "* DRAFT Review options");
    handEdit(K, original);
    const before = sha(K);
    const { page, posts } = await open({ width: 1440, height: 900 });
    await row(page, "Review options").locator(".rt-row-main").click();
    await page.locator(".rt-action-row", { hasText: "Change status" }).click();
    const menu = page.getByRole("menuitemcheckbox");
    await menu.first().waitFor();
    assert.deepEqual(await menu.allTextContents(), ["DRAFT", "REVIEW"]);
    assert.equal(await menu.first().getAttribute("aria-checked"), "true");
    await menu.filter({ hasText: "REVIEW" }).click();
    await receiptHeading(page, "Marked REVIEW");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.todo, "REVIEW");
    assert.equal(posts[0].body.expect_hashes[K], before);
    sameFiles({ [K]: original.replace("* DRAFT", "* REVIEW") }, "only the heading changed");
  });

  await step("#25: an outside edit never redirects a stale completion to a same-named box", async (open) => {
    const original = lines("* CANCELLED Old launch", "- [ ] Check DNS", "* TODO New launch", "- [ ] Check DNS");
    handEdit(K, original);
    const before = sha(K);
    const { page, posts } = await open({ width: 393, height: 852, hasTouch: true });
    const changed = original.replace("- [ ] Check DNS", "- [X] Check DNS");
    await page.route("**/api/tasks/action", async route => {
      handEdit(K, changed, { quiet: true });
      await route.continue();
    }, { times: 1 });
    await row(page, "Check DNS").filter({ hasText: "Under CANCELLED" }).locator(".rt-check").click();
    await receiptHeading(page, "Could not update task");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.expect_hashes[K], before);
    assert.match(await txt(receipt(page)), /page changed/i);
    sameFiles({ [K]: changed }, "active box remained unchecked");
  });

  for (const width of [393, 1440]) {
    await step("#25: live edits clear stale detail and selection at " + width, async (open) => {
      const original = lines("* CANCELLED Old launch", "- [ ] Check DNS", "* TODO New launch", "- [ ] Check DNS");
      const changed = lines("* TODO New launch", "- [ ] Check DNS");
      handEdit(K, original);
      const { page, posts } = await open({ width, height: 852, hasTouch: width === 393 });
      const rows = row(page, "Check DNS");
      const past = rows.filter({ hasText: "Under CANCELLED" });
      const detail = page.locator(".rt-detail-actions");
      await past.locator(".rt-row-main").click();
      await detail.first().waitFor();
      handEdit(K, changed);
      await past.waitFor({ state: "detached" });
      await detail.first().waitFor({ state: "detached" });
      assert.equal(await rows.count(), 1);
      handEdit(K, original);
      await past.waitFor();
      await enterSelect(page);
      await past.locator(".rt-row-select").click();
      assert.equal(await past.locator(".rt-row-select").getAttribute("aria-checked"), "true");
      handEdit(K, changed);
      await past.waitFor({ state: "detached" });
      assert.equal(await rows.locator(".rt-row-select").getAttribute("aria-checked"), "false");
      assert.equal(await batchBtn(page, "Mark done").isDisabled(), true);
      assert.equal(posts.length, 0);
      sameFiles({ [K]: changed }, "live replacement did not acquire old selection or detail");
    });
  }

  await step("#25: a batch conflict cannot select a same-line replacement from the response", async (open) => {
    const original = lines("* CANCELLED Old launch", "- [ ] Check DNS", "* TODO New launch", "- [ ] Check DNS");
    const changed = lines("* TODO New launch", "- [ ] Check DNS");
    handEdit(K, original);
    const before = sha(K);
    const { page, posts } = await open({ width: 1440, height: 900 });
    const rows = row(page, "Check DNS");
    const past = rows.filter({ hasText: "Under CANCELLED" });
    await enterSelect(page);
    await past.locator(".rt-row-select").click();
    await batchBtn(page, "Mark done").click();
    await page.route("**/api/tasks/batch", async route => {
      handEdit(K, changed, { quiet: true });
      await route.continue();
    }, { times: 1 });
    await review(page).locator(".rt-btn-commit", { hasText: "Mark 1 done" }).click();
    await receiptHeading(page, "failed");
    await past.waitFor({ state: "detached" });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.expect_hashes[K], before);
    assert.equal(await rows.locator(".rt-row-select").getAttribute("aria-checked"), "false");
    assert.equal(await rows.locator(".rt-unresolved-pill").count(), 0);
    assert.equal(await batchBtn(page, "Mark done").isDisabled(), true);
    sameFiles({ [K]: changed }, "batch conflict left the replacement alone");
  });

  await step("#19 #25: deletion matches the rendered link and ends at the next seven-star heading", async (open) => {
    const keep = "******* TODO Other checklist\n- [ ] Keep this box\n";
    const original = "****** Launch\n******* TODO Check [[https://example.org][DNS preview]]\n" + keep;
    handEdit(K, original);
    const { page, posts } = await open({ width: 1440, height: 900 });
    await openFilters(page);
    await page.locator(".rooms-tasks .rt-search-input").fill("DNS preview");
    await until(async () => (await page.locator(".rooms-tasks .rt-row").count()) === 1, "one linked heading");
    await page.locator(".rooms-tasks .rt-title").click();
    await page.keyboard.press("j");
    await page.keyboard.press("Delete");
    const commit = review(page).locator(".rt-btn-commit:enabled");
    await commit.waitFor();
    assert.match(await txt(review(page)), /Check DNS preview/);
    await commit.click();
    await receiptHeading(page, "deleted");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.action, "delete");
    assert.ok(!posts[0].body.force);
    sameFiles({ [K]: "****** Launch\n" + keep }, "seven-star sibling kept");
  });

  await step("desktop 1440: filters, group scope, hidden selection and keyboard range never write", async (open) => {
    const { page, posts } = await open({ width: 1440, height: 900 });
    await openFilters(page);
    await chooseProject(page, "Kitchen Renovation");
    await page.locator('.rooms-tasks select[aria-label="Filter by task type"]').selectOption("org");
    await until(async () => (await page.locator(".rooms-tasks .rt-row").count()) === 7, "7 Kitchen Org headings");
    await enterSelect(page);
    assert.equal((await page.locator(".rt-scope-btn").innerText()).trim(), "Select 7 matching");
    const overdue = page.locator('.rooms-tasks [data-date-group="overdue"] .rt-group-select');
    assert.equal((await overdue.innerText()).trim(), "Select 2 matching in Overdue");
    await overdue.click();
    assert.equal((await page.locator(".rt-select-count").innerText()).trim(), "2 selected");
    await chooseProject(page, "Family");
    await until(async () => /\(2 hidden by current filters\)/.test(await page.locator(".rt-select-summary").innerText()), "hidden count");
    await batchBtn(page, "Mark done").click();
    const text = await txt(review(page));
    assert.match(text, /2 selected tasks hidden by current filters/);
    assert.match(text, /Call Mum about Sunday/);
    assert.match(text, /Order grout/);
    await page.keyboard.press("Escape");
    await review(page).waitFor({ state: "detached" });
    await page.locator(".rt-select-cancel").click();

    await page.locator('.rooms-tasks select[aria-label="Filter by task type"]').selectOption("all");
    await until(async () => (await page.locator(".rooms-tasks .rt-row").count()) === 3, "3 Family tasks");
    await page.locator(".rooms-tasks .rt-title").click();
    await page.keyboard.press("j");
    await page.keyboard.press("s");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    assert.equal((await page.locator(".rt-select-count").innerText()).trim(), "3 selected");
    await page.keyboard.press("d");
    await page.keyboard.press("x");
    await page.waitForTimeout(400);
    assert.equal(posts.length, 0, "d and x in Select never complete");
    await page.keyboard.press("Escape");
    await page.locator(".rooms-tasks .rt-select-head").waitFor({ state: "detached" });
    sameFiles({}, "filters and selection");
  });

  await step("phone 320: no sideways scroll, 44 px targets, review fits, circle completes one checkbox", async (open) => {
    const { page } = await open({ width: 320, height: 568, hasTouch: true, isMobile: true });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.ok(await fits(), "browse fits 320");
    await row(page, "Write the launch email").locator(".rt-check").click();
    await receiptHeading(page, "Task completed");
    sameFiles({ [M]: edit(M0, { 3: "- [x] Write the launch email" }) }, "circle at 320");
    assert.ok(await fits(), "receipt fits 320");
    await enterSelect(page);
    await pick(page, "Book the tiler", "Buy stamps", "Post the parcel");
    assert.ok(await fits(), "Select fits 320");
    const small = await page.evaluate(() => [...document.querySelectorAll(".rooms-tasks .rt-batch-bar button, .rooms-tasks .rt-row-select, .rooms-tasks .rt-select-cancel")]
      .map((el) => [el.textContent.trim().slice(0, 24), el.getBoundingClientRect()])
      .filter(([, r]) => r.height < 44 || r.right > window.innerWidth + 0.5)
      .map(([t, r]) => `${t} ${Math.round(r.width)}x${Math.round(r.height)} right ${Math.round(r.right)}`));
    assert.deepEqual(small, [], "targets at least 44 px tall and inside the screen");
    await batchBtn(page, "Tomorrow").click();
    await review(page).waitFor();
    await until(() => page.evaluate(() => document.getAnimations().every((a) => a.playState !== "running")), "review to settle");
    const modal = await page.locator(".modal").boundingBox();
    assert.ok(modal && modal.x >= 0 && modal.x + modal.width <= 320.5, `review inside 320, got x ${modal?.x} width ${modal?.width}`);
    await review(page).locator(".rt-btn-commit").scrollIntoViewIfNeeded();
    assert.ok(await review(page).locator(".rt-btn-commit").isVisible());
    await page.keyboard.press("Escape");
    await review(page).waitFor({ state: "detached" });
    sameFiles({ [M]: edit(M0, { 3: "- [x] Write the launch email" }) }, "Escape at 320");
  });
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(watchdog);
}

const failed = results.filter(([mark]) => mark === "✖").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (bugs.length) console.log("\nFailures:\n- " + bugs.join("\n- "));
process.exit(failed ? 1 : 0);
