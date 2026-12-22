/** Repeat the core Rooms routes on isolated demo copies. Counts are scripted, not usability results.
 * PEERS_PLAYWRIGHT=<project>/node_modules/playwright node scripts/rooms-core-journeys.mjs
 * ROOMS_JOB=06 and ROOMS_WIDTHS=393 restrict an investigation. No vault data goes into the report.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, plan, shot } from "./rooms-fixture.mjs";

const kitchen = "Projects/Kitchen Renovation/Overview.md";
const org = "Projects/Kitchen Renovation/Friday.org";
const primer = ["Buy primer", "Pick up brushes", "Cover the floor"];
const thought = "Garden sketch\nMove the herbs by the door";
const work = ["One", "Two", "Three", "Four", "Five"].map((n) => "Friday " + n);
const day = "<2026-12-11 Fri>";
const tomorrow = "<2026-12-12 Sat>";
const prepare = (root) => writeFileSync(join(root, org), work.map((t) => "* TODO " + t + "\nSCHEDULED: " + day + "\n").join(""));
const engine = process.env.ROOMS_BROWSER || "chromium";
const browser = await playwright()[engine].launch();
const report = [];
const timeout = setTimeout(() => { throw Error("Core journeys exceeded 280 s"); }, 280_000);
const forJob = new Set((process.env.ROOMS_JOB || "").split(",").filter(Boolean));

async function job(id, width, run, rooms = "all") {
  if (forJob.size && !forJob.has(id)) return;
  const phone = width < 820;
  const fx = await fixture({ context: false, prepare: id === "06" ? prepare : undefined });
  const actions = [];
  const requests = [];
  const { page, ctx, errors } = await fx.connect(browser, {
    width, height: phone ? 852 : 900, rooms, hasTouch: phone, isMobile: phone,
  });
  const read = (path) => readFileSync(join(fx.vault, path), "utf8");
  const click = async (label, locator) => {
    if (typeof locator === "string") locator = page.locator(locator);
    await locator.click();
    actions.push(label);
  };
  const input = async (label, locator, words) => { await page.locator(locator).fill(words); actions.push(label); };
  const startTasks = () => click("Tasks", phone ? '.tabbar [data-tab="tasks"]' : '.app-rail [data-nav="tasks"]');
  const deadlines = [];
  const checkpoint = () => deadlines.push(actions.length);
  const readToday = () => fx.app.today(fx.app.primaryOwnerId, { rooms: true }).needs_you;
  const request = (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "POST" && (path.endsWith("/messages") || path === "/api/capture" || path.startsWith("/api/tasks/"))) {
      requests.push({ path, body: r.postDataJSON() });
    }
  };
  const entry = { id, width, engine, rooms, actions, checkpointAt: deadlines };
  try {
    await page.locator(rooms === "off" ? ".home-needs" : ".rooms-home .room-choice").first().waitFor({ timeout: 20_000 });
    assert.equal(fx.app.tasks().total, id === "06" ? 18 : 13);
    assert.deepEqual(["asks", "replies", "waiting"].map((key) => readToday()[key].length), [1, 1, 1]);
    page.on("request", request);
    if (process.env.ROOMS_DEBUG) page.on("pageerror", (err) => console.error("browser", err.name, err.message, err.stack));
    const press = async (key, locator) => { await page.locator(locator).press(key); actions.push(key); };
    entry.result = await run({ fx, page, phone, read, click, input, startTasks, readToday, requests, checkpoint, press });
    assert.deepEqual(errors, [], "no runtime errors");
    console.log(engine, width, rooms, id, actions.length, entry.result);
  } catch (err) {
    entry.result = "failed";
    console.error(engine, width, rooms, id, "after", actions.join(" → "), String(err).split("\n")[0]);
    await shot(page, [engine, width, rooms, id, "failed"].join("-")).catch(() => {});
    process.exitCode = 1;
  } finally {
    report.push(entry);
    await ctx.close();
    await fx.close();
  }
}

async function capture(id, { fx, page, phone, read, click, input, requests, checkpoint }) {
  const before = read(kitchen);
  const items = id === "01" ? primer.slice(0, 1) : id === "03" ? primer : null;
  const inboxBefore = readdirSync(join(fx.vault, "Inbox"));
  await click("New", phone ? ".tabbar .tab-new" : ".app-rail .room-new");
  if (items) await click("Tasks mode", "#rc-mode-tasks");
  await input(items?.length > 1 ? "Paste" : "Type", ".rc-sheet textarea.rc-input", items ? items.join("\n") : thought);
  if (items) {
    await click("Choose page", ".rc-dest");
    await click("Choose project page", page.locator(".rc-option").filter({ hasText: "Kitchen Renovation" }).filter({ hasText: "Overview.md" }));
    assert.equal(await page.locator(".rc-tasklist li").count(), items.length);
    assert.equal(await page.locator(".rc-dest-main").innerText(), "Projects / Kitchen Renovation / Overview.md");
    assert.equal(await page.locator(".rc-dest-sub").innerText(), items.length === 1 ? "1 checkbox" : "3 checkboxes");
  }
  await page.locator(".rc-exact").waitFor();
  await click(items ? "Add tasks" : "Save note", ".rc-primary");
  await page.locator(".rc-receipt-path").waitFor();
  checkpoint();
  const saved = items ? kitchen : "Inbox/Garden sketch.md";
  const disk = read(saved);
  if (items) {
    assert.ok(disk.startsWith(before));
    assert.deepEqual(disk.slice(before.length).trim().split("\n"), items.map((t) => "- [ ] " + t));
  } else {
    assert.equal(readdirSync(join(fx.vault, "Inbox")).length, inboxBefore.length + 1);
    assert.equal(disk.trim(), thought);
    assert.ok(read(kitchen) === before);
  }
  await click(items ? "Open page" : "Open note", ".rc-receipt-actions .rc-strong");
  await page.locator(".page-body").getByText(items ? items[0] : "Move the herbs by the door", { exact: false }).first().waitFor();
  await page.reload();
  await page.locator(".page-body [data-line]").first().waitFor();
  assert.ok(decodeURIComponent(new URL(page.url()).hash).endsWith(saved));
  assert.ok(read(saved) === disk);
  assert.equal(fx.app.tasks().total, 13 + (items?.length || 0));
  assert.deepEqual(requests.map((r) => r.path), ["/api/capture"]);
  return items ? (items.length + " task(s) in order, reopened") : "one note reopened";
}

async function answer({ page, fx, click, read, readToday, requests }) {
  const ask = readToday().asks[0];
  const initial = read(plan);
  await page.waitForFunction(() => document.querySelector(".room-choice:enabled") && !document.querySelector(".choices-resting"));
  await click("Choose answer", page.locator(".rooms-home .room-choice").first());
  await page.locator(".room-receipt").getByText(/No edit confirmed yet/).first().waitFor();
  await fx.engine.idle();
  await fx.app.runs.flush();
  assert.equal(requests.length, 1);
  const sent = requests[0].body;
  assert.ok(sent.client_key && sent.thread_id === ask.thread_id && sent.ask_message_id === ask.message_id);
  assert.equal(sent.text, ask.answers[0]);
  assert.equal(readToday().asks.length, 0);
  assert.ok(initial === read(plan));
  return "one exact reply, no edit";
}

async function review(ctx) {
  const { page, click, readToday, checkpoint } = ctx;
  const before = readToday();
  await answer(ctx);
  checkpoint();
  const home = page.locator(".rooms-home");
  await click("Pending details", home.getByRole("button", { name: /Details/ }));
  assert.match(await page.locator(".room-wait").innerText(), /can’t open T3/);
  assert.equal(await page.locator(".room-wait").getByRole("button", { name: "Open in T3" }).count(), 0);
  await click("Close details", page.locator(".room-wait").getByRole("button", { name: "Close", exact: true }));
  const reply = before.replies[0];
  const markRead = page.waitForResponse((response) =>
    response.url().endsWith("/api/threads/" + encodeURIComponent(reply.thread_id) + "/read") && response.ok());
  await Promise.all([markRead, click("Read update", home.locator(".room-row").filter({ hasText: reply.title }))]);
  await page.locator(".bot-pane .thread:visible").waitFor();
  await page.waitForFunction(() => document.querySelector(".bot-pane .thread")?.innerText.trim().length > 0);
  const after = readToday();
  assert.ok(!after.replies.some((r) => r.thread_id === reply.thread_id), "the original update became read");
  assert.ok(after.waiting.length === 1 && after.waiting[0].thread_id === before.waiting[0].thread_id);
  assert.equal(after.asks.length, 0);
  return "answered, read original update, left T3 pending";
}

async function search({ page, phone, click, input, read }) {
  const original = read(plan);
  await click("Search", phone ? '.room-tools [aria-label="Search"]:visible' : '.app-rail [data-nav="search"]');
  const body = page.waitForResponse(/\/api\/search\?/);
  await input("Type", ".cb-input", "launch");
  await body;
  const result = page.locator('.palette .item[data-key="file:' + plan + '"]');
  await result.waitFor();
  assert.equal(await result.count(), 1);
  assert.equal(await page.locator('.palette .item[data-key="text:' + plan + '"]').count(), 0);
  await click("Title result", result);
  await page.locator(".page-body [data-line]").first().waitFor();
  assert.ok(decodeURIComponent(new URL(page.url()).hash).endsWith(plan) && read(plan) === original);
  return "one title result, opened unchanged";
}

// These two older attempts are controls. Make a future improvement visible
// rather than requiring the former limitations to persist.
async function formerNote({ fx, page, phone, click, input, requests, checkpoint, press }) {
  const before = readdirSync(join(fx.vault, "Inbox"));
  if (phone) {
    await click("New", ".tab-new");
    await input("Type", ".new-sheet-input", thought);
    await click("Save as note", ".new-save-btn");
  } else {
    await click("Search", '.ar-nav [data-nav="search"]');
    await click("Capture a note", page.locator(".cb-modes button").filter({ hasText: "Capture a note" }));
    await input("Type", ".cb-input", thought.split("\n").join(" "));
    await press("Enter", ".cb-input");
  }
  await page.locator(".toasts button").filter({ hasText: /^Open$/ }).first().waitFor();
  checkpoint();
  await click("Open", page.locator(".toasts button").filter({ hasText: /^Open$/ }).first());
  await fx.engine.idle();
  await fx.app.runs.flush();
  await page.locator(".bot-pane .thread:visible").waitFor();
  assert.equal(requests.filter((r) => r.path.endsWith("/messages")).length, 1);
  const now = readdirSync(join(fx.vault, "Inbox"));
  return now.length === before.length ? "conversation opened, no new inbox file" : "inbox changed, inspect";
}

async function formerPaste({ fx, page, phone, click, input, checkpoint }) {
  await click("Tasks", phone ? ".next-actions .btn" : '.ar-nav [data-nav="tasks"]');
  await click("Add task", page.getByRole("button", { name: "Add task", exact: true }));
  await input("Paste", '.modal [aria-label="Task title"]', primer.join("\n"));
  const accepted = page.waitForResponse((r) => r.url().endsWith("/api/tasks/add"));
  await click("Add task", ".modal button[type=submit]");
  assert.ok((await accepted).ok());
  checkpoint();
  const all = fx.app.tasks().tasks;
  const found = all.filter((task) => primer.some((part) => task.title.includes(part)));
  assert.ok(primer.every((part) => found.some((t) => t.title.includes(part))));
  return found.length + " separate item(s) from the paste";
}

// Five Org headings share the same scheduled day. After one completion, one move
// and one deletion, today's pair is D/E and tomorrow's pair will be B/D.
async function workThrough({ page, read, click, startTasks, requests, checkpoint }) {
  const row = (i) => page.locator(".rooms-tasks .rt-row").filter({ hasText: work[i] });
  const detail = (name) => page.locator(".rt-detail-actions .rt-action-row").filter({ hasText: name });
  const group = (name) => page.locator('[data-date-group="' + name + '"]');
  const confirm = () => click("Confirm", ".rt-review-modal .rt-btn-commit:enabled");
  const current = () => read(org);
  const line = (i, when) => "* TODO " + work[i] + "\nSCHEDULED: " + when;
  async function selectExcept(bucket, excluded, action) {
    await click("Select", ".rt-select-btn");
    assert.equal(await group(bucket).locator(".rt-row-select").count(), 2);
    await click("Group", group(bucket).locator(".rt-group-select"));
    assert.equal(await page.locator('.rt-row-select[aria-checked="true"]').count(), 2);
    await click("Unpick", row(excluded).locator(".rt-row-select"));
    assert.equal(await page.locator('.rt-row-select[aria-checked="true"]').count(), 1);
    await click(action, page.locator(".rt-batch-btn").filter({ hasText: action }));
    await confirm();
    await page.locator(".rt-select-btn:visible").waitFor();
  }
  await startTasks();
  await click("Complete", row(0).locator(".rt-check"));
  await row(0).waitFor({ state: "detached" });
  assert.ok(current().includes("* DONE " + work[0]));
  await click("Open second task", row(1).locator(".rt-row-main"));
  await click("Tomorrow", detail("Tomorrow"));
  await group("next7").locator(".rt-row").filter({ hasText: work[1] }).waitFor();
  assert.ok(current().includes(line(1, tomorrow)));
  await click("Open third task", row(2).locator(".rt-row-main"));
  await click("Delete task", detail("Delete task"));
  await confirm();
  await row(2).waitFor({ state: "detached" });
  assert.ok(!current().includes(work[2]));
  const beforeBatch = current();
  await selectExcept("today", 4, "Mark done");
  await row(3).waitFor({ state: "detached" });
  assert.ok(current().includes("* DONE " + work[3]));
  await click("Undo", page.locator(".rt-receipt button").filter({ hasText: "Undo" }));
  await row(3).locator(".rt-check").waitFor();
  assert.ok(current() === beforeBatch);
  checkpoint();
  await selectExcept("today", 4, "Tomorrow");
  await group("next7").locator(".rt-row").filter({ hasText: work[3] }).waitFor();
  assert.ok(current().includes(line(3, tomorrow)));
  await selectExcept("next7", 1, "Delete");
  await row(3).waitFor({ state: "detached" });
  assert.ok(current() === beforeBatch.replace(line(3, day) + "\n", ""));
  assert.ok(current().includes(line(4, day)));
  const batches = requests.filter((r) => r.path === "/api/tasks/batch");
  assert.equal(batches.length, 3);
  assert.ok(batches.every(({ body }) => body.items.length === 1 && body.items[0].title === work[3]));
  return "five tasks, six writes and a verified Undo";
}

try {
  for (const width of (process.env.ROOMS_WIDTHS ?? "393,1440").split(",").map(Number)) {
    const former = async () => {
      await job("02", width, formerNote, "off");
      await job("03", width, formerPaste, "off");
    };
    if (width < 820) await former();
    for (const id of ["01", "02", "03"]) await job(id, width, (ctx) => capture(id, ctx));
    if (width >= 820) await former();
    await job("04", width, answer);
    await job("05", width, review);
    await job("06", width, workThrough);
    await job("10", width, search);
  }
} finally {
  clearTimeout(timeout);
  await browser.close();
  if (process.env.PEERS_ROOMS_REPORT) writeFileSync(process.env.PEERS_ROOMS_REPORT, JSON.stringify(report, null, 2));
}
