/** New launches, explicit fallback and a quiet day, using only a temporary vault. */
import assert from "node:assert/strict";
import { fixture, plan, playwright } from "./rooms-fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const engine = process.env.ROOMS_BROWSER ?? "chromium";
const browser = await playwright()[engine].launch();
const deadline = setTimeout(() => { throw Error("Launch checks exceeded two minutes"); }, 120_000);
const keys = ["PEERS_ROOMS_ASSETS", "PEERS_ROOMS_DEFAULT", "PEERS_ROOMS_DISABLE"];
const env = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
process.env.PEERS_ROOMS_ASSETS = "built";
process.env.PEERS_ROOMS_DEFAULT = "1";
delete process.env.PEERS_ROOMS_DISABLE;
const fx = await fixture({ context: false, states: "" });

try {
  // Exact same start URL the installed app uses. Its worker should adopt
  // the preferred artwork and should never cache pairing or data requests.
  const { ctx, page, errors } = await fx.connect(browser, {
    rooms: "", serviceWorkers: "allow", width: 393, height: 852, hasTouch: true, isMobile: true,
  });
  const start = page.locator(".room-start");
  const sheet = page.locator(".rc-sheet");
  await start.waitFor({ timeout: 15_000 });
  assert.equal(new URL(page.url()).search, "");
  assert.equal(await page.getAttribute("html", "data-rooms-default"), "all");
  assert.match(await start.innerText(), /Find in your vault/);
  assert.equal(await page.locator(".room-choice").count(), 0);
  await waitForAsync(page, async () => {
    const keys = await caches.keys();
    if (!navigator.serviceWorker.controller || !keys.includes("peers-shell-v61")) return false;
    const saved = (await (await caches.open("peers-shell-v61")).keys()).map((r) => new URL(r.url));
    return saved.some((u) => u.pathname === "/" && !u.search)
      && saved.filter((u) => u.pathname.startsWith("/web/rooms/crew/")).length === 18;
  }, null, "bare launch cache and controller", 18_000);
  const posts = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/messages$|\/capture\/commit$|\/tasks\//.test(new URL(r.url()).pathname)) posts.push(r.method());
  });
  for (const [mode, label] of [["note", "New note"], ["tasks", "Add tasks"], ["ask", "Ask"]]) {
    const opener = page.locator(".room-create").getByRole("button", { name: label, exact: true });
    await opener.click();
    await sheet.waitFor({ timeout: 5000 });
    assert.equal(await sheet.locator('[aria-selected="true"]').getAttribute("id"), "rc-mode-" + mode);
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached", timeout: 5000 });
    await page.waitForFunction((key) => document.activeElement?.dataset.focus === key, "home:create:" + mode, { timeout: 2_000 });
    // Live refresh can replace the opener between Playwright resolving its
    // handle and evaluating it. Compare the current button and focus together.
    assert.ok(await page.evaluate((key) => {
      const openers = document.querySelectorAll('.room-create button[data-focus="' + key + '"]');
      return openers.length === 1 && openers[0] === document.activeElement
        && !openers[0].disabled && openers[0].getClientRects().length > 0;
    }, "home:create:" + mode), "focus returns to " + label);
  }
  await start.click();
  await page.locator(".palette .cb-input").fill("Launch plan");
  await page.locator('.palette .item[data-key="file:' + plan + '"]').click();
  await page.locator(".room-page-name").waitFor({ timeout: 7500 });
  await page.locator(".rooms-history-btn").click();
  const close = page.getByRole("button", { name: "Close history" });
  await close.waitFor({ timeout: 6500 });
  await page.waitForFunction(() => document.querySelector(".rooms-history-head .icon-btn")?.getBoundingClientRect().width === 44,
    null, { timeout: 2_000 });
  const button = await close.boundingBox();
  assert.equal(button.width, 44);
  assert.ok(button.x >= 0 && button.x + button.width <= 393);
  await page.keyboard.press("Shift+Tab");
  assert.ok(await page.evaluate(() => document.activeElement.closest(".page-ver-menu") !== null));
  await close.click();
  await page.locator(".room-page-name .edit-btn").click();
  await page.locator(".page-editor-input").waitFor({ timeout: 5000 });
  assert.deepEqual(await page.locator(".page-editor-input").evaluate((el) => [el.selectionStart, el.scrollTop]), [0, 0]);
  await page.locator(".page-editor-bar").getByRole("button", { name: "Cancel" }).click();
  await page.goto(fx.origin + "/#/today", { waitUntil: "domcontentloaded" });
  await start.getByText("Continue reading").waitFor({ timeout: 5000 });
  assert.match(await start.innerText(), /Launch plan/);
  await start.click();
  await page.locator(".room-page-name").waitFor({ timeout: 7500 });
  assert.ok(decodeURIComponent(new URL(page.url()).hash).endsWith(plan));
  assert.deepEqual(posts, []);
  assert.deepEqual(errors, []);
  console.log(engine, "preferred start, quiet shortcuts, search, editor and resume passed");
  await ctx.close();

  // A delivered HTML document cannot guarantee its packaged JS arrives.
  // Make the independent fallback genuinely necessary and keep the paired tab.
  const broken = await fx.connect(browser, {
    rooms: "", width: 320, height: 640, hash: "#/tasks",
    init: (p) => p.route("**/web/rooms/client.js", (route) => route.abort("failed")),
  });
  await broken.page.getByRole("button", { name: "Open original Peers" }).click({ timeout: 15_000 });
  await broken.page.waitForURL(/rooms=off#\/tasks$/, { timeout: 10_000 });
  await broken.page.locator(".app").waitFor({ timeout: 10_000 });
  assert.equal(await broken.page.getAttribute("html", "data-rooms"), null);
  assert.equal(await broken.page.locator('script[src="/web/app.ts"]').count(), 1);
  await broken.ctx.close();
  console.log(engine, "broken installed module opens the original client at the same destination");

  // Start leaving Tasks while its first live handshake is still pending.
  // Dispatching beforeunload without navigating models a cancelled departure.
  // The retained document needs exactly one healthy replacement stream.
  const events = [];
  let stateReads = 0;
  let resume, pending;
  const holdFirst = new Promise((resolve) => { resume = resolve; });
  const retained = await fx.connect(browser, {
    rooms: "", hash: "#/tasks",
    init: async (p) => {
      pending = p.waitForRequest("**/api/events*", { timeout: 15_000 });
      p.on("request", (r) => { if (new URL(r.url()).pathname === "/api/state") stateReads++; });
      await p.route("**/api/events*", async (route) => {
        events.push(route.request());
        if (events.length === 1) await holdFirst;
        await route.continue();
      });
    },
  });
  try {
    const p = retained.page;
    await p.locator(".rooms-tasks").waitFor({ timeout: 10_000 });
    const firstRequest = await pending;
    const connected = p.waitForResponse((r) => new URL(r.url()).pathname === "/api/events"
      && r.request() !== firstRequest && r.ok(), { timeout: 8_000 });
    await p.evaluate(() => window.dispatchEvent(new Event("beforeunload")));
    resume();
    await connected;
    assert.equal(events.length, 2);
    assert.equal(stateReads, 1, "the cancelled connection did not trigger another login check");
    assert.deepEqual(retained.errors, []);
  } finally {
    resume();
    await retained.ctx.close();
  }
  console.log(engine, "interrupted live handshake retries if navigation is cancelled");

  // No storage access is needed to honor either the marker or an opt-out.
  const blocked = await fx.connect(browser, {
    rooms: "", init: (p) => p.addInitScript(() => {
      Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("Blocked", "SecurityError"); } });
    }),
  });
  await blocked.page.locator(".room-start").waitFor({ timeout: 10_000 });
  await blocked.page.goto(fx.origin + "/?rooms=off#/today");
  await blocked.page.locator(".app").waitFor({ timeout: 10_000 });
  assert.equal(await blocked.page.getAttribute("html", "data-rooms"), null);
  assert.deepEqual(blocked.errors, []);
  await blocked.ctx.close();
  console.log(engine, "preferred and original views work with blocked session storage");
} finally {
  clearTimeout(deadline);
  for (const key of keys) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  await browser.close();
  await fx.close();
}
