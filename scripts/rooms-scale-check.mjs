/** Contract #20. Large vault, actual file cap, installed default and ordinary browser controls. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paraLayout } from "../src/vault/layout.ts";
import { MAX_TASK_FILES } from "../src/vault/tasks.ts";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const target = "Highland Crossing";
const label = (n) => "Mountain Garden " + String(n).padStart(2, "0");
const filename = (n, k) => n === 40 && k === 125 ? target : `Notebook ${n} ${k}`;
const scope = "Only the 2,000 most recently changed files were checked for tasks.";
const deadline = setTimeout(() => { throw Error("Large-vault check exceeded 180 seconds"); }, 180_000);
deadline.unref();

function prepare(root) {
  // This is an already configured vault. Do not depend on first-run layout suggestions.
  mkdirSync(join(root, ".peers"), { recursive: true });
  writeFileSync(join(root, ".peers", "layout.json"), JSON.stringify(paraLayout()));
  for (let n = 1; n <= 40; n++) {
    const dir = join(root, "Projects", label(n));
    mkdirSync(dir);
    for (let k = 1; k <= 125; k++) {
      const name = filename(n, k);
      const path = join(dir, name + ".org");
      const task = k > 16 ? "" : `* TODO Book site ${n} ${k}\nSCHEDULED: <2026-12-15 Tue>\n`;
      writeFileSync(path, "#+TITLE: " + name + "\n\n* Visitors\nMeeting with the planning team.\n\n" + task);
      const stamp = 1_700_000_000 + n * 125 + k;
      utimesSync(path, stamp, stamp);
    }
  }
}

async function check(fx, browser, width, count) {
  const phone = width < 820;
  const { page, errors, ctx } = await fx.connect(browser, {
    rooms: "", width, height: width === 393 ? 852 : width === 320 ? 640 : 900,
    hasTouch: phone, isMobile: phone,
  });
  page.setDefaultTimeout(12_000);
  const first = (selector) => page.locator(selector).first();
  const fit = async (selector) => {
    await first(selector).waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, selector);
  };
  try {
    await fit(".rooms-home .room-start");
    assert.equal(await first(".next-actions .card-head button").innerText(), "View tasks");
    if (phone) {
      await first(".tabbar [data-tab=agents]").click();
      await fit(".tree-pane .agent-main");
      const agent = page.locator(".agent-main").filter({ hasText: label(40) }).first();
      await agent.scrollIntoViewIfNeeded();
      assert.ok(await agent.isVisible());
      await first(".tabbar [data-tab=home]").click();
    }
    await first(phone ? ".rooms-home .room-tools [aria-label=Search]:visible" : ".ar-nav [data-nav=search]").click();
    await first(".cb-input").fill(target);
    await fit(".palette .rs-title");
    await page.locator(".palette").getByText(scope, { exact: false }).first().waitFor();
    await page.locator(".rs-row").filter({ hasText: target }).first().click();
    await fit(".page-body [data-line]");
    assert.ok(decodeURIComponent(new URL(page.url()).hash).includes(target));
    await page.goBack();
    await fit(".palette .rs-title");
    assert.equal(await first(".cb-input").inputValue(), target);
    await page.keyboard.press("Escape");
    await first(".palette").waitFor({ state: "detached" });
    await first(phone ? ".tabbar [data-tab=tasks]" : ".ar-nav [data-nav=tasks]").click();
    await fit(".rt-row-main");
    assert.equal(await first(".rt-totals").innerText(), count + " found");
    const note = first(".rt-truncated-note");
    assert.ok((await note.innerText()).includes(scope));
    assert.ok(await note.evaluate((p) => p.getBoundingClientRect().bottom < innerHeight), "limit visible before scrolling");
    assert.equal(await page.locator(".rt-row-main").count(), count);
    await shot(page, "tasks-limit-" + width);
    const last = page.locator(".rt-row-main").last();
    await last.scrollIntoViewIfNeeded();
    assert.ok(await last.isVisible());
    assert.deepEqual(errors, []);
    console.log(width, "Home, Team, search and Back, partial task count and last row passed");
  } finally {
    await ctx.close();
  }
}

const saved = process.env.PEERS_ROOMS_DEFAULT;
process.env.PEERS_ROOMS_DEFAULT = "1";
const fx = await fixture({ context: false, states: "", prepare });
try {
  const active = join(fx.vault, "Projects", label(40), target + ".org");
  const before = readFileSync(active);
  const indexed = fx.app.db.prepare("select count(*) as n from vault_files").get().n;
  const home = fx.app.today(fx.app.primaryOwnerId, { rooms: true });
  const list = fx.app.tasks();
  assert.ok(indexed > 5000 && home.bots.length >= 40);
  assert.equal(list.task_file_limit, MAX_TASK_FILES);
  assert.equal(home.task_file_limit, MAX_TASK_FILES);
  assert.ok(!("tasks_overdue" in home));
  assert.equal(list.truncated, true);
  assert.ok(list.total >= 100 && list.total < 500);
  assert.equal(list.total, home.tasks_open);
  assert.equal(list.total, list.tasks.length, "file cap only");
  console.log(indexed, "indexed files,", home.bots.length, "agents,", list.total, "open tasks in the scanned files");
  const browser = await playwright()[process.env.ROOMS_BROWSER ?? "chromium"].launch();
  try {
    for (const width of [320, 393, 1440]) await check(fx, browser, width, list.total);
  } finally { await browser.close(); }
  assert.deepEqual(readFileSync(active), before);
} finally {
  await fx.close();
  if (saved === undefined) delete process.env.PEERS_ROOMS_DEFAULT;
  else process.env.PEERS_ROOMS_DEFAULT = saved;
  clearTimeout(deadline);
}
