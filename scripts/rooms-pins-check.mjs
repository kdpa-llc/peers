/** Contract 27. Personal pins across a phone, a desktop and an independent account. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, plan, playwright, shot } from "./rooms-fixture.mjs";

const watchdog = setTimeout(() => { console.error("Home pins check timed out"); process.exit(1); }, 180_000);
watchdog.unref();
const wait = { timeout: 12_000 };
const board = "Boards/Field book/views/start.html";
const space = "Projects/Website Relaunch/Space/index.html";
const fx = await fixture({ states: "", prepare(vault) {
  mkdirSync(join(vault, "Boards/Field book/views"), { recursive: true });
  writeFileSync(join(vault, "Boards/Field book/peers.app.json"), JSON.stringify({ entry: "views/start.html" }));
  writeFileSync(join(vault, board), "<!doctype html><h1>Field book</h1>");
} });
const browser = await playwright()[process.env.ROOMS_BROWSER ?? "chromium"].launch();
const reader = fx.app.createUser("Taylor", "member");
const urlPath = path => "#/p/" + path.split("/").map(encodeURIComponent).join("/");
const pinned = (page, path) => page.locator('.room-pins [data-pin-path="' + path + '"]');
const more = 'header.page-head button[aria-label="More"]';
const getButton = (page, label) => page.locator(".menu").getByText(label, { exact: true });
const home = (page) => page.locator(".rooms-home").waitFor({ timeout: 25_000 });

async function checkGeometry(page, selector) {
  const violations = await page.locator(selector).evaluate(root => {
    const failures = [];
    for (const b of root.querySelectorAll("button")) {
      const r = b.getBoundingClientRect();
      if (r.width && (r.width < 43.9 || r.height < 43.9)) failures.push(b.className);
    }
    if (document.documentElement.scrollWidth > innerWidth + 1 || root.scrollWidth > root.clientWidth + 1) failures.push("overflow");
    return failures;
  });
  assert.deepEqual(violations, []);
}

let phone;
try {
  const desktop = await fx.connect(browser, { user: reader.id, width: 1440, height: 900 });
  await home(desktop.page);
  phone = await fx.connect(browser, { user: reader.id, width: 320, height: 640, hasTouch: true, isMobile: true, hash: urlPath(plan) });
  const { page } = phone;
  await page.locator(more).click();
  await getButton(page, "Pin to Home").click();
  await pinned(desktop.page, plan).waitFor(wait);
  assert.deepEqual(fx.app.homePins.list(reader.id), [plan]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(more).click();
  await getButton(page, "Unpin from Home").waitFor(wait);
  await page.keyboard.press("Escape");
  await page.evaluate(() => { location.hash = "#/today"; });
  await home(page);
  await pinned(page, plan).waitFor(wait);
  assert.equal(await page.locator(".room-start").getByText("Launch plan").count(), 0);
  console.log("✓ A note pinned on a cold phone page arrives on the other device and survives a reload");

  const sent = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/api\/(file|capture|seen|bots|apps|threads)/.test(req.url())) sent.push(req.method());
  });
  await page.locator(".room-spaces-all").click();
  const pinFor = (path) => page.locator('.rsp-body [data-pin-path="' + path + '"]');
  await pinFor(space).tap();
  await page.locator('.rsp-body .room-pin.is-pinned[data-pin-path="' + space + '"]').waitFor(wait);
  await page.locator('[data-filter-kind="dashboards"]').tap();
  await pinFor(board).focus();
  await page.keyboard.press("Enter");
  await page.locator('.rsp-body .room-pin.is-pinned[data-pin-path="' + board + '"]').waitFor(wait);
  await page.waitForFunction(path => document.activeElement?.dataset.pinPath === path, board, wait);
  await checkGeometry(page, ".rsp-body");
  await shot(page, "board-dialog-320");
  await page.keyboard.press("Escape");
  await pinned(page, board).waitFor(wait);
  await pinned(desktop.page, board).waitFor(wait);
  assert.equal(await page.locator('.room-space-row[data-space-entry="' + space + '"]').count(), 0);
  assert.deepEqual(fx.app.homePins.list(reader.id), [board, space, plan]);
  assert.deepEqual(sent, []);
  await checkGeometry(page, ".room-pins");
  await page.locator(".room-pins").evaluate(el => el.scrollIntoView({ block: "center" }));
  await shot(page, "three-320");
  await shot(desktop.page, "three-desktop");
  console.log("✓ Space and nested dashboard pins retain keyboard focus, private order and 44px targets");

  const owner = await fx.connect(browser);
  await home(owner.page);
  assert.equal(await owner.page.locator(".room-pins").count(), 0);
  assert.deepEqual(fx.app.homePins.list(fx.app.primaryOwnerId), []);
  assert.deepEqual(owner.errors, []);
  await owner.ctx.close();
  console.log("✓ Other readers do not inherit pins");

  await page.locator(".room-pinned-link .room-row").first().tap();
  await page.locator(".app-view iframe").waitFor(wait);
  assert.equal(new URL(page.url()).hash, urlPath(board));
  await page.goBack({ waitUntil: "domcontentloaded", ...wait });
  await pinned(page, board).tap();
  await pinned(desktop.page, board).waitFor({ state: "detached", ...wait });
  assert.deepEqual(fx.app.homePins.list(reader.id), [space, plan]);
  await page.locator(".room-pinned-link .room-row").last().tap();
  await page.locator(".page-body").waitFor(wait);
  assert.equal(new URL(page.url()).hash, urlPath(plan));
  await page.locator(more).tap();
  await getButton(page, "Unpin from Home").tap();
  await pinned(desktop.page, plan).waitFor({ state: "detached", ...wait });
  assert.deepEqual(fx.app.homePins.list(reader.id), [space]);
  assert.deepEqual([...phone.errors, ...desktop.errors], []);
  console.log("✓ Direct navigation opens the right dashboard and note, and removing pins syncs both ways");

  // The phone unpins an item. Hold its HTTP response until the other device
  // has made a second change and the first device has received that update.
  await page.goBack({ waitUntil: "domcontentloaded", ...wait });
  await home(page);
  const other = desktop.page;
  await other.locator(".room-spaces-all").click();
  await other.locator('[data-filter-kind="dashboards"]').click();
  await other.locator('.rsp-body [data-pin-path="' + board + '"]').click();
  await other.keyboard.press("Escape");
  await pinned(page, board).waitFor(wait);
  const latch = Promise.withResolvers();
  await page.route("**/api/home/pins", async route => {
    const response = await route.fetch({ timeout: 9500 });
    const timer = setTimeout(() => latch.reject(new Error("Pin race timed out")), 14_000);
    try { await latch.promise; await route.fulfill({ response }); }
    finally { clearTimeout(timer); }
  }, { times: 1 });
  try {
    await pinned(page, board).tap();
    await pinned(other, board).waitFor({ state: "detached", ...wait });
    await pinned(other, space).click();
    await page.locator(".room-pins").waitFor({ state: "detached", ...wait });
    const latest = page.waitForResponse(r => r.url().includes("/api/today?rooms=1"), wait);
    latch.resolve();
    await latest;
    await page.getByText("Pin again", { exact: true }).last().waitFor(wait);
    assert.equal(await page.locator(".room-pins").count(), 0);
    assert.deepEqual(fx.app.homePins.list(reader.id), []);
    assert.deepEqual([...phone.errors, ...desktop.errors], []);
  } finally { latch.resolve(); }
  await desktop.ctx.close();
  console.log("✓ A delayed pin response cannot bring back an item removed on another device");

  const old = await fx.connect(browser, { user: reader.id, rooms: "off", hash: urlPath(plan) });
  await old.page.locator(more).click();
  await old.page.locator('.menu[role="menu"]').waitFor(wait);
  assert.equal(await old.page.locator(".menu").getByText(/pin .*Home/i).count(), 0);
  assert.deepEqual(old.errors, []);
  await old.ctx.close();
  console.log("✓ Old screens have no new controls");
} catch (error) {
  if (phone) await shot(phone.page, "error");
  throw error;
} finally { await browser.close(); await fx.close(); clearTimeout(watchdog); }
