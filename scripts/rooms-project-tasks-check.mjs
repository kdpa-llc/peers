#!/usr/bin/env node
/**
 * Focused Playwright probe for opening Rooms Tasks scoped from a page or Space overflow menu.
 * Uses scripts/rooms-fixture.mjs and supports ROOMS_BROWSER and PEERS_ROOMS_ASSETS ("source" | "built").
 * Verifies desktop (1440x900), phone (393x852 touch), narrow (320x568), and legacy (?rooms=off):
 * - project note, agent Space, and page-agent overflow menus open Tasks scoped via opaque bot ID
 * - vault-owned pages do not offer a scoped Tasks menu item
 * - browser Back returns directly to the originating note or Space
 * - zero-count agents, completing the last task, reload, and /api/tasks error stay scoped and offer All tasks
 * - ordinary Tasks openings never inherit a previous scoped filter
 * - 44px hit targets and zero horizontal overflow
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright PEERS_ROOMS_ASSETS=source node --experimental-strip-types --no-warnings scripts/rooms-project-tasks-check.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, plan, playwright, waitForSteadyLayout } from "./rooms-fixture.mjs";

const WAIT = { timeout: 10_000 };
const FIRST_LOAD = { timeout: 25_000 };
const DEADLINE_MS = 180_000;
const watchdog = setTimeout(() => {
  console.error(`rooms-project-tasks-check: timed out after ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

const WEB_NOTE = plan; // Projects/Website Relaunch/Launch plan.md
const WEB_SPACE = "Projects/Website Relaunch/Space/index.html";
const FIN_SPACE = "Areas/Finances/Space/index.html";
const PAGE_AGENT = "Projects/Garden beds.org";
const ZERO_NOTE = "Projects/Kitchen Renovation/Overview.md";
const SOLO_NOTE = "Projects/Solo Sprint/Overview.md";
const VAULT_NOTE = "Welcome.md";

function pageHash(path) {
  return "#/p/" + path.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

const fx = await fixture({
  states: "",
  prepare(vault) {
    mkdirSync(join(vault, "Projects", "Solo Sprint"), { recursive: true });
    writeFileSync(join(vault, SOLO_NOTE), [
      "# Solo Sprint",
      "",
      "- [ ] Complete the final sprint handoff",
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

async function openPage(page, path, { space = false } = {}) {
  const hash = pageHash(path);
  await page.evaluate((h) => { location.hash = h; }, hash);
  await page.waitForFunction((expected) => location.hash === expected, hash, WAIT);
  if (space) {
    await page.waitForSelector(".app-view iframe", WAIT);
  } else {
    await page.waitForSelector(".page-body", WAIT);
  }
  await page.waitForSelector('header.page-head button[aria-label="More"]', WAIT);
}

async function openMoreMenu(page) {
  const more = page.locator('header.page-head button[aria-label="More"]');
  await more.waitFor({ state: "visible", ...WAIT });
  await more.click();
  await page.waitForSelector('.menu[role="menu"]', WAIT);
}

async function visibleTaskMeta(page) {
  return page.evaluate(() => ({
    hash: location.hash,
    scopedBot: document.querySelector(".rooms-tasks")?.getAttribute("data-scoped-bot") ?? null,
    scopedBar: document.querySelector(".rooms-tasks .rt-filter-active.is-scoped")?.innerText?.replace(/\s+/g, " ").trim() ?? null,
    rows: [...document.querySelectorAll(".rooms-tasks .rt-row")].map((row) => ({
      title: row.querySelector(".rt-row-title")?.textContent?.trim() ?? "",
      place: row.querySelector(".rt-row-place")?.textContent?.trim() ?? "",
    })),
    empty: document.querySelector(".rooms-tasks .rt-empty")?.innerText?.replace(/\s+/g, " ").trim() ?? null,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }));
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
try {
  // ------------------------------------------------------------ Desktop 1440x900
  const desk = await fx.connect(browser, {
    width: 1440,
    height: 900,
    hash: pageHash(WEB_NOTE),
  });

  await step("desktop 1440: project note overflow menu opens scoped Tasks (opaque bot ID, no counts) and Back returns to note", async () => {
    const { page } = desk;
    await page.waitForSelector(".page-body", FIRST_LOAD);
    await openMoreMenu(page);

    const item = page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Website Relaunch" });
    assert.equal(await item.count(), 1, "scoped Tasks item appears in project note overflow menu");
    const label = (await item.innerText()).trim();
    assert.equal(label, "Tasks for Website Relaunch", "label has no unreliable numbers");

    await item.click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    await page.waitForSelector(".rooms-tasks.has-detail-pane .rt-detail-pane", WAIT);

    const meta = await visibleTaskMeta(page);
    assert.match(meta.hash, /^#\/tasks\?bot=[A-Za-z0-9._-]+$/, `opaque bot route hash: ${meta.hash}`);
    assert.ok(!meta.hash.includes("Projects"), "route hash contains no content path");
    assert.ok(meta.scopedBot, "data-scoped-bot is set");
    assert.ok(meta.rows.length === 3, `expected 3 Website Relaunch tasks, got ${JSON.stringify(meta.rows)}`);
    assert.ok(meta.rows.every((r) => r.place === "Website Relaunch"), `only Website Relaunch tasks shown: ${JSON.stringify(meta.rows)}`);
    assert.match(meta.scopedBar ?? "", /Tasks for Website Relaunch/);
    assert.equal(meta.overflow, false, "no horizontal overflow at 1440px");

    // During the entry translation WebKit rounds the two edges separately.
    // Measure the actual target at rest and keep the full 44px requirement.
    const allSelector = '.rooms-tasks button[data-action="all-tasks"]';
    await waitForSteadyLayout(page, allSelector, WAIT);
    const allBtnBox = await page.locator(allSelector).first().boundingBox();
    assert.ok(allBtnBox && allBtnBox.width >= 44 && allBtnBox.height >= 44, `All tasks button >=44x44, got ${JSON.stringify(allBtnBox)}`);

    const pressed = await page.locator(".rooms-tasks .rt-project", { hasText: "Website Relaunch" }).getAttribute("aria-pressed");
    assert.equal(pressed, "true", "desktop side pane highlights Website Relaunch");
    await page.locator(".rooms-tasks .rt-project", { hasText: "Finances" }).click();
    await page.locator('.rooms-tasks [role="status"]').filter({ hasText: "Finances, 4 matching tasks" }).waitFor({ state: "attached", ...WAIT });
    assert.equal((await visibleTaskMeta(page)).rows.length, 4, "announced count belongs to the new project");

    await page.goBack();
    await page.waitForSelector(".page-body", WAIT);
    assert.equal(await page.evaluate(() => location.hash), pageHash(WEB_NOTE), "browser Back returns to the project note");
  });

  await step("desktop 1440: agent Space overflow menu opens scoped Tasks and Back returns to Space", async () => {
    const { page } = desk;
    await openPage(page, WEB_SPACE, { space: true });
    await openMoreMenu(page);

    const item = page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Website Relaunch" });
    assert.equal(await item.count(), 1, "Space overflow menu offers Tasks for Website Relaunch");
    await item.click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    const meta = await visibleTaskMeta(page);
    assert.ok(meta.rows.length === 3 && meta.rows.every((r) => r.place === "Website Relaunch"));

    await page.goBack();
    await page.waitForSelector(".app-view iframe", WAIT);
    assert.equal(await page.evaluate(() => location.hash), pageHash(WEB_SPACE), "browser Back returns to the agent Space");
  });

  await step("desktop 1440: page agent scopes to its tasks and vault note hides scoped Tasks item", async () => {
    const { page } = desk;
    await openPage(page, PAGE_AGENT);
    await openMoreMenu(page);
    const pageItem = page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Garden beds" });
    assert.equal(await pageItem.count(), 1, "page agent overflow menu offers Tasks for Garden beds");
    await pageItem.click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    const meta = await visibleTaskMeta(page);
    assert.ok(meta.rows.length >= 1 && meta.rows.every((r) => r.place === "Garden beds"), `only Garden beds tasks: ${JSON.stringify(meta.rows)}`);
    await page.goBack();
    await page.waitForSelector(".page-body", WAIT);
    assert.equal(await page.evaluate(() => location.hash), pageHash(PAGE_AGENT));

    // Vault-owned page must NOT show a scoped Tasks item.
    await openPage(page, VAULT_NOTE);
    await openMoreMenu(page);
    assert.equal(await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: /^Tasks for / }).count(), 0, "vault note hides Tasks for <agent>");
    await page.keyboard.press("Escape");
  });

  await step("desktop 1440: zero-count agent stays scoped across open, reload, and /api/tasks error, and offers All tasks", async () => {
    const { page } = desk;
    await openPage(page, ZERO_NOTE);
    await openMoreMenu(page);
    await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Kitchen Renovation" }).click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-empty', WAIT);

    const zero = await visibleTaskMeta(page);
    assert.equal(zero.rows.length, 0, "zero-count agent shows no unrelated tasks");
    assert.match(zero.scopedBar ?? "", /Tasks for Kitchen Renovation/);
    assert.match(zero.empty ?? "", /No open tasks for Kitchen Renovation/);
    const sideCount = await page.locator(".rooms-tasks .rt-project", { hasText: "Kitchen Renovation" }).locator(".rt-project-count").innerText();
    assert.equal(sideCount.trim(), "0", "desktop side pane keeps zero-count agent selected with 0");
    assert.equal(await page.locator(".rooms-tasks .rt-project", { hasText: "Kitchen Renovation" }).getAttribute("aria-pressed"), "true");

    // Reload stays scoped with 0 tasks.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-empty', WAIT);
    const afterReload = await visibleTaskMeta(page);
    assert.equal(afterReload.rows.length, 0, "reload never widens zero-count scoped view");
    assert.match(afterReload.scopedBar ?? "", /Tasks for Kitchen Renovation/);

    // Reload during /api/tasks error stays scoped and offers Try again + All tasks.
    const failTasks = (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Tasks temporarily unavailable" }) });
    await page.route("**/api/tasks", failTasks);
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('.rooms-tasks .rt-receipt.is-danger[role="alert"]', WAIT);
      const errMeta = await visibleTaskMeta(page);
      assert.equal(errMeta.rows.length, 0);
      assert.match(errMeta.scopedBar ?? "", /Tasks for Kitchen Renovation/, "error state remains scoped");
      assert.ok(await page.locator('.rooms-tasks button[data-action="all-tasks"]').count() >= 1, "error state offers All tasks");
    } finally {
      await page.unroute("**/api/tasks", failTasks);
    }

    // Try again recovers STILL scoped to Kitchen Renovation.
    await page.locator(".rooms-tasks .rt-receipt.is-danger button", { hasText: "Try again" }).click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-empty', WAIT);
    assert.equal((await visibleTaskMeta(page)).rows.length, 0, "Try again stays scoped");

    // Explicit All tasks widens and updates hash to #/tasks.
    await page.locator('.rooms-tasks .rt-empty button[data-action="all-tasks"]').click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    const widened = await visibleTaskMeta(page);
    assert.equal(widened.hash, "#/tasks", "All tasks clears scoped route hash in place");
    assert.equal(widened.scopedBot, null);
    assert.ok(widened.rows.length >= 6, `widened shows vault tasks, got ${widened.rows.length}`);
  });

  await step("desktop 1440: completing last task of scoped agent stays scoped (no silent widening), survives reload, and ordinary Tasks does not inherit scope", async () => {
    const { page } = desk;
    await openPage(page, SOLO_NOTE);
    await openMoreMenu(page);
    await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Solo Sprint" }).click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    const beforeDone = await visibleTaskMeta(page);
    assert.deepEqual(beforeDone.rows.map((r) => r.title), ["Complete the final sprint handoff"]);

    await page.locator(".rooms-tasks .rt-row .rt-check").click();
    await page.waitForSelector(".rooms-tasks .rt-receipt.is-ok", WAIT);
    await page.waitForSelector(".rooms-tasks .rt-empty", WAIT);

    const afterDone = await visibleTaskMeta(page);
    assert.equal(afterDone.rows.length, 0, "completing last task stays scoped and never widens to unrelated tasks");
    assert.match(afterDone.scopedBar ?? "", /Tasks for Solo Sprint/);
    assert.match(afterDone.empty ?? "", /No open tasks for Solo Sprint/);

    // Reload stays scoped with 0 tasks.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-empty', WAIT);
    assert.equal((await visibleTaskMeta(page)).rows.length, 0);

    // Ordinary Tasks opening via desktop Rail clears scope and shows all vault tasks.
    await page.locator('.app-rail .ar-btn[data-nav="tasks"]').click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    const ordinary = await visibleTaskMeta(page);
    assert.equal(ordinary.hash, "#/tasks");
    assert.equal(ordinary.scopedBot, null);
    assert.ok(ordinary.rows.length >= 6, "ordinary Rail Tasks shows all vault tasks");

    // Re-enter scoped Tasks, go Back to note, then open ordinary Tasks via Rail -> must NOT inherit scope.
    await openPage(page, WEB_NOTE);
    await openMoreMenu(page);
    await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Website Relaunch" }).click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    assert.equal((await visibleTaskMeta(page)).rows.length, 3);
    await page.goBack();
    await page.waitForSelector(".page-body", WAIT);
    await page.locator('.app-rail .ar-btn[data-nav="tasks"]').click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    const ordinaryAfterBack = await visibleTaskMeta(page);
    assert.equal(ordinaryAfterBack.hash, "#/tasks");
    assert.equal(ordinaryAfterBack.scopedBot, null);
    assert.ok(ordinaryAfterBack.rows.length >= 6, "ordinary Tasks after Back must not inherit Website Relaunch scope");
  });

  assert.deepEqual(desk.errors, [], `desktop page errors: ${desk.errors.join("; ")}`);
  await desk.ctx.close();

  // ------------------------------------------------------------ Phone 393x852 & Narrow 320x568
  const phone = await fx.connect(browser, {
    width: 393,
    height: 852,
    hash: pageHash(WEB_NOTE),
    hasTouch: true,
    isMobile: true,
  });

  await step("phone 393 & narrow 320: scoped note, Space, zero-count agent, Back, 44px targets, zero overflow, and ordinary Tasks tab", async () => {
    const { page } = phone;
    await page.waitForSelector(".page-body", WAIT);

    // 1. Project note -> More -> Tasks for Website Relaunch -> Back
    await openMoreMenu(page);
    const noteItem = page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Website Relaunch" });
    await waitForSteadyLayout(page, '.menu[role="menu"] button[role="menuitem"]', WAIT);
    const noteBox = await noteItem.boundingBox();
    assert.ok(noteBox && noteBox.height >= 44, `phone menu item >=44px tall, got ${JSON.stringify(noteBox)}`);
    await noteItem.click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    await waitForSteadyLayout(page, ".rooms-tasks .rt-phone-back", WAIT);
    const noteMeta = await visibleTaskMeta(page);
    assert.equal(noteMeta.rows.length, 3);
    assert.ok(noteMeta.rows.every((r) => r.place === "Website Relaunch"));
    assert.equal(noteMeta.overflow, false, "no horizontal overflow at 393px");
    const checkBox = await page.locator(".rooms-tasks .rt-check").first().boundingBox();
    assert.ok(checkBox && checkBox.width >= 44 && checkBox.height >= 44, "completion target >=44x44 on phone");
    const phoneAllBox = await page.locator('.rooms-tasks button[data-action="all-tasks"]').first().boundingBox();
    assert.ok(phoneAllBox && phoneAllBox.width >= 44 && phoneAllBox.height >= 44, "All tasks button >=44x44 on phone");

    const phoneBack = page.getByRole("button", { name: "Back", exact: true }).filter({ visible: true });
    assert.equal(await phoneBack.count(), 1, "phone offers one in-app Back from a project");
    const backBox = await phoneBack.boundingBox();
    assert.ok(backBox && backBox.width >= 44 && backBox.height >= 44, `Back target >=44x44, got ${JSON.stringify(backBox)}`);
    await phoneBack.tap();
    await page.waitForSelector(".page-body", WAIT);
    assert.equal(await page.evaluate(() => location.hash), pageHash(WEB_NOTE), "phone Back returns to note");

    // 2. Agent Space -> More -> Tasks for Finances -> Back
    await openPage(page, FIN_SPACE, { space: true });
    await openMoreMenu(page);
    await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Finances" }).click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);

    const finMeta = await visibleTaskMeta(page);
    assert.equal(finMeta.rows.length, 4, `expected 4 Finances tasks, got ${JSON.stringify(finMeta.rows)}`);
    assert.ok(finMeta.rows.every((r) => r.place === "Finances"));
    assert.equal(finMeta.overflow, false, "no horizontal overflow for Finances scoped tasks at 393px");

    await phoneBack.tap();
    await page.waitForSelector(".app-view iframe", WAIT);
    assert.equal(await page.evaluate(() => location.hash), pageHash(FIN_SPACE), "phone Back returns to Finances Space");

    // 3. Zero-count agent at 393px and 320px narrow touch
    await openPage(page, ZERO_NOTE);
    await openMoreMenu(page);
    await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: "Tasks for Kitchen Renovation" }).click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-empty', WAIT);

    await page.setViewportSize({ width: 320, height: 568 });
    assert.ok(await phoneBack.isVisible(), "zero tasks still offers Back");
    const narrowMeta = await visibleTaskMeta(page);
    assert.equal(narrowMeta.rows.length, 0);
    assert.equal(narrowMeta.overflow, false, "no horizontal overflow at 320px for zero-count scoped view");
    // WebKit can detach the first empty state as resize triggers a redraw.
    // Measure the currently visible button after the new viewport is applied.
    await page.waitForFunction(() => innerWidth === 320 && !!document.querySelector('.rooms-tasks .rt-empty button[data-action="all-tasks"]'), null, WAIT);
    await waitForSteadyLayout(page, '.rooms-tasks .rt-empty button[data-action="all-tasks"]', WAIT);
    const narrowAllBox = await page.evaluate(() => {
      const box = document.querySelector('.rooms-tasks .rt-empty button[data-action="all-tasks"]').getBoundingClientRect();
      return { width: box.width, height: box.height, left: box.left, right: box.right };
    });
    assert.ok(narrowAllBox.width >= 44 && narrowAllBox.height >= 44
      && narrowAllBox.left >= 0 && narrowAllBox.right <= 320, "320px empty All tasks button: " + JSON.stringify(narrowAllBox));

    // 4. Ordinary phone Tasks tab clears scope
    await page.locator('.tabbar button[data-tab="tasks"]').click();
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"] .rt-row', WAIT);
    const phoneOrd = await visibleTaskMeta(page);
    assert.equal(phoneOrd.hash, "#/tasks");
    assert.equal(await page.locator(".rt-phone-back:visible").count(), 0, "root tasks is a tab");
    assert.equal(phoneOrd.scopedBot, null);
    assert.ok(phoneOrd.rows.length >= 6, "phone Tasks tab opens all vault tasks");
  });

  await step("opening a push chat preserves the task route and scope across reload", async () => {
    const { page } = phone;
    const agent = fx.app.registry.byPath("Projects/Website Relaunch");
    const threadId = await fx.app.conversations.hold(agent, "replied");
    const hash = "#/tasks?bot=" + encodeURIComponent(agent.def.id);
    await page.evaluate(h => { location.hash = h; }, hash);
    await page.waitForFunction(id => document.querySelector(".rooms-tasks")?.dataset.scopedBot === id, agent.def.id, WAIT);
    // The hash is restored synchronously. Wait for the unread conversation
    // and its subsequent state refresh before reloading a fully open chat.
    const stateRefresh = page.waitForResponse(r => new URL(r.url()).pathname === "/api/state", WAIT);
    await page.evaluate(h => { location.hash = h; }, "#/chat/" + encodeURIComponent(agent.def.id) + "/" + encodeURIComponent(threadId));
    await page.waitForFunction(h => document.querySelector('#app[data-screen="chat"] .bot-pane .thread-body .msg')
      && location.hash === h, hash, WAIT);
    const response = await stateRefresh;
    assert.equal(response.status(), 200);
    await response.finished();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".rooms-tasks .rt-row", WAIT);
    const after = await visibleTaskMeta(page);
    assert.equal(after.scopedBot, agent.def.id);
    assert.equal(after.rows.length, 3);
    assert.ok(after.rows.every(row => row.place === "Website Relaunch"));
  });

  assert.deepEqual(phone.errors, [], `phone page errors: ${phone.errors.join("; ")}`);
  await phone.ctx.close();

  // ------------------------------------------------------------ Trial Off (?rooms=off)
  const legacy = await fx.connect(browser, {
    width: 1440,
    height: 900,
    rooms: "off",
    hash: pageHash(WEB_NOTE),
  });

  await step("trial off (?rooms=off): note & Space overflow menus stay unchanged and legacy Tasks handles scoped hash safely", async () => {
    const { page } = legacy;
    await page.waitForSelector(".page-body", WAIT);
    await openMoreMenu(page);
    assert.equal(await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: /^Tasks for / }).count(), 0, "legacy note menu hides Tasks for <agent>");
    await page.keyboard.press("Escape");

    await openPage(page, WEB_SPACE, { space: true });
    await openMoreMenu(page);
    assert.equal(await page.locator('.menu[role="menu"] button[role="menuitem"]', { hasText: /^Tasks for / }).count(), 0, "legacy Space menu hides Tasks for <agent>");
    await page.keyboard.press("Escape");

    await page.evaluate(() => { location.hash = "#/tasks?bot=website-relaunch"; });
    await page.waitForSelector('.tasks-view[data-tasks-shell="1"]', WAIT);
    assert.equal(await page.locator(".rooms-tasks").count(), 0, "legacy Tasks shell stays active when rooms=off");
  });

  assert.deepEqual(legacy.errors, [], `legacy page errors: ${legacy.errors.join("; ")}`);
  await legacy.ctx.close();
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await fx.close();
}

const failed = results.filter(([s]) => s !== "✔");
console.log(`\nRooms project tasks check (${process.env.ROOMS_BROWSER || "chromium"} · ${process.env.PEERS_ROOMS_ASSETS || "default"}): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
