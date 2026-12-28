/** First launch, a script that never arrives, an interrupted connection and a quiet day. */
import assert from "node:assert/strict";
import { fixture, plan, playwright } from "./fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const browser = await playwright()[engine].launch();
const deadline = setTimeout(() => { throw Error("Launch checks exceeded two minutes"); }, 120_000);
process.env.PEERS_WEB_ASSETS = "built";
const fx = await fixture({ states: "" });

try {
  // Exact same start URL the installed app uses. Its worker should store the
  // shell and the crew artwork, and never pairing or data requests.
  const { ctx, page, errors } = await fx.connect(browser, { serviceWorkers: "allow", hasTouch: true, isMobile: true });
  const start = page.locator(".room-start");
  const sheet = page.locator(".rc-sheet");
  await start.waitFor({ timeout: 15_000 });
  assert.equal(new URL(page.url()).search, "");
  assert.match(await start.innerText(), /Find in your vault/);
  assert.equal(await page.locator(".room-choice").count(), 0);
  await waitForAsync(page, async () => {
    const shell = (await caches.keys()).find((k) => k.startsWith("peers-shell-"));
    if (!navigator.serviceWorker.controller || !shell) return false;
    const saved = (await (await caches.open(shell)).keys()).map((r) => new URL(r.url));
    return saved.some((u) => u.pathname === "/" && !u.search)
      && saved.filter((u) => u.pathname.startsWith("/web/crew/")).length === 18;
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
  console.log(engine, "start, quiet shortcuts, search, editor and resume passed");
  await ctx.close();

  // A delivered HTML document cannot guarantee its packaged JS arrives. The
  // guard is a separate script: it says so, and Reload returns to the same page.
  const broken = await fx.connect(browser, { width: 320, height: 640, hash: "#/tasks",
    init: (p) => p.route("**/web/client.js*", (route) => route.abort("failed")),
  });
  await broken.page.locator(".boot-error-card").waitFor({ timeout: 15_000 });
  assert.match(await broken.page.locator(".boot-error-card").innerText(), /didn't finish loading/);
  await broken.page.unroute("**/web/client.js*");
  await broken.page.getByRole("button", { name: "Reload" }).click();
  await broken.page.locator(".rooms-tasks").waitFor({ timeout: 15_000 });
  assert.equal(new URL(broken.page.url()).hash, "#/tasks");
  await broken.ctx.close();
  console.log(engine, "a script that never arrives says so, and Reload returns to the same page");

  // Start leaving Tasks while its first live handshake is still pending.
  // Dispatching beforeunload without navigating models a cancelled departure.
  // The retained document needs exactly one healthy replacement stream.
  const events = [];
  let stateReads = 0;
  let resume, pending;
  const holdFirst = new Promise((resolve) => { resume = resolve; });
  const retained = await fx.connect(browser, { hash: "#/tasks",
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

  // The app still starts when session storage is blocked.
  const blocked = await fx.connect(browser, { init: (p) => p.addInitScript(() => {
      Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("Blocked", "SecurityError"); } });
    }),
  });
  await blocked.page.locator(".room-start").waitFor({ timeout: 10_000 });
  assert.deepEqual(blocked.errors, []);
  await blocked.ctx.close();
  console.log(engine, "starts with blocked session storage");
} finally {
  clearTimeout(deadline);
  await browser.close();
  await fx.close();
}
