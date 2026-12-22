/**
 * Exercise both clients, both workers and both servers on a single disposable
 * origin. PEERS_ROOMS_BASE points at the 5abda90d source (shell v54) plus the
 * two shared fixture scripts. See the Rooms IMPLEMENTATION.md for the steps.
 */
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixture, playwright, root } from "./rooms-fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const base = process.env.PEERS_ROOMS_BASE;
assert.ok(base && existsSync(join(base, "scripts/rooms-fixture.mjs")), "Set PEERS_ROOMS_BASE to the prepared baseline");
assert.ok(existsSync(join(root, "dist/rooms/index.html")), "Build the packaged client first");
const workerVersion = (dir) => Number(readFileSync(join(dir, "web/sw.js"), "utf8").match(/peers-shell-v(\d+)/)?.[1]);
const priorWorker = workerVersion(base);
const targetWorker = workerVersion(root);
assert.equal(priorWorker, 54, "Expected the reference build, shell v54");
assert.ok(targetWorker > priorWorker, "Upgrade must install a newer worker than the baseline");
const baseline = await import(pathToFileURL(join(base, "scripts/rooms-fixture.mjs")));
process.env.PEERS_ROOMS_ASSETS = "built";
delete process.env.PEERS_ROOMS_DISABLE;
delete process.env.PEERS_ROOMS_DEFAULT;
const deadline = setTimeout(() => { throw new Error("Upgrade checks exceeded 4 minutes"); }, 240_000);

async function run(name) {
  const browser = await playwright()[name].launch();
  const legacy = await baseline.fixture({ context: false });
  const current = await fixture({ context: false });
  let worker = legacy, client = legacy, api = current;
  const proxy = createServer((req, res) => {
    const path = new URL(req.url, current.origin).pathname;
    const target = path === "/sw.js" ? worker : path.startsWith("/api/") ? api : client;
    const headers = { ...req.headers, host: new URL(target.origin).host };
    if (headers.origin === origin) headers.origin = target.origin;
    const upstream = request(target.origin + req.url, { method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((ok) => proxy.listen(0, "127.0.0.1", ok));
  const origin = "http://127.0.0.1:" + proxy.address().port;
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "allow" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    const pair = async () => {
      const response = await ctx.request.post(origin + "/api/pair", {
        headers: { "X-Peers": "1" }, data: { code: api.server.createPairingCode(), name: "Upgrade check" },
      });
      assert.equal(response.status(), 200);
    };
    let visit = 0;
    const go = async (path, selector) => {
      const url = new URL(path, origin);
      // A hash-only change would keep running the previous document.
      url.searchParams.set("visit", String(++visit));
      await page.goto(url.href, { waitUntil: "domcontentloaded" });
      await page.locator(selector).first().waitFor();
    };
    const version = (v) => waitForAsync(page, async (key) => {
      const keys = await caches.keys();
      return !!navigator.serviceWorker.controller && keys.includes(key)
        && keys.filter((k) => k.startsWith("peers-shell-")).length === 1;
    }, "peers-shell-v" + v, "worker v" + v + " to control the page", 20_000);
    const settings = async (trial) => {
      const started = Date.now();
      await go((trial ? "/?rooms=all" : "/?rooms=off") + "#/settings", trial ? ".rooms-settings" : ".settings-col");
      const appearance = page.locator("#settings-appearance");
      await appearance.getByRole("tab", { name: "Night" }).click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === "night");
      await appearance.getByRole("tab", { name: "Day" }).click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === "day");
      assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller));
      console.log(name, trial ? "Rooms" : "original", "worker-controlled Settings and theme switches", Date.now() - started, "ms");
    };
    await pair();
    await go("/#/today", ".home-needs");
    await version(priorWorker);
    assert.equal(await page.locator(".rooms-trial-card").count(), 0);
    if (process.env.ROOMS_LEGACY_SETTINGS) {
      // Explicit baseline reproduction. WebKit 26 stalls inside the old
      // subscription lookup. Keep that result separate from candidate timings.
      await settings(false);
      return;
    }
    // A plain URL shares the compiled module but must keep the original
    // interface and picture set. Verify it under both prior and new workers.
    const standard = async () => {
      const pictures = [];
      const observe = (request) => {
        const path = new URL(request.url()).pathname;
        if (path.includes("/crew/")) pictures.push(path);
      };
      page.on("request", observe);
      try {
        await go("/#/today", ".home-needs .req-row.question");
        assert.equal(await page.getAttribute("html", "data-rooms"), null);
        assert.equal(await page.getAttribute("html", "data-rooms-assets"), null);
        assert.equal(await page.locator('script[src="/web/rooms/client.js"]').count(), 1);
        assert.equal(await page.locator('link[href*="/rooms/"],link[href*="/styles/rooms"]').count(), 0);
        assert.ok(pictures.length && pictures.every((path) => /^\/web\/crew\/[a-z-]+\.png$/.test(path)));
        assert.equal(await page.locator(".room-choice").count(), 0);
        assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller));
      } finally { page.off("request", observe); }
    };
    client = current;
    await standard();
    await go("/?rooms=all#/today", ".room-choice");
    assert.equal(await page.getAttribute("html", "data-rooms-assets"), "built");
    await version(priorWorker);
    await settings(false);
    await settings(true);

    await page.evaluate(() => caches.open("other-app"));
    await page.locator(".app-rail .room-new").click();
    await page.locator(".rc-input").fill("Draft held through the update");
    await page.locator(".rc-input").evaluate((t) => t.setSelectionRange(4, 9));
    worker = current;
    await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update(); });
    await version(targetWorker);
    assert.deepEqual(await page.locator(".rc-input").evaluate((t) => [t.value, t.selectionStart, t.selectionEnd]),
      ["Draft held through the update", 4, 9]);
    assert.ok(await page.evaluate(async () => (await caches.keys()).includes("other-app")));
    // Exercise feature withdrawal without discarding in-memory drafts.
    process.env.PEERS_ROOMS_DISABLE = "capture";
    const blocked = await ctx.request.post(origin + "/api/capture/preview", { headers: { "X-Peers": "1" }, data: {} });
    assert.ok([403, 404, 503].includes(blocked.status()));
    assert.equal(await page.locator(".rc-input").inputValue(), "Draft held through the update");
    delete process.env.PEERS_ROOMS_DISABLE;
    await page.keyboard.press("Escape");
    console.log(name, "old worker to new worker preserved draft text and selection");
    await settings(true);
    await go("/?rooms=all#/today", ".room-choice");
    const cache = await page.evaluate(async (v) => {
      const c = await caches.open("peers-shell-v" + v);
      return (await c.keys()).map((req) => {
        const u = new URL(req.url);
        return u.pathname + u.search;
      });
    }, targetWorker);
    assert.ok(cache.includes("/?rooms=all"));
    assert.ok(cache.includes("/web/rooms/style.css"));
    assert.ok(!cache.some((path) => /^(\/api\/|\/apps\/)|\.(ts|js|mjs)(\?|$)|pair=/.test(path)));
    assert.equal(cache.filter((path) => path.startsWith("/web/rooms/crew/")).length, 18);
    // A fresh deep link in a tab that opted in keeps that tab's selection.
    // The plain HTML has the standard CSS, so it must also load the chosen styles.
    await go("/#/today", ".room-choice");
    assert.equal(await page.locator('script[src="/web/rooms/client.js"]').count(), 1);
    assert.equal(await page.getAttribute("html", "data-rooms-assets"), null);
    assert.ok((await page.getAttribute("html", "data-rooms")).split(" ").includes("decisions"));
    await page.waitForFunction(() => [...document.styleSheets].some((s) =>
      s.href?.endsWith("/web/styles/rooms-decisions.css")), null, { timeout: 8000 });
    await go("/?rooms=off#/today", ".home-needs");
    assert.equal(await page.getAttribute("html", "data-rooms"), null);
    assert.equal(await page.locator('script[src="/web/app.ts"]').count(), 1);
    await standard();
    // A host can ask for Rooms on a fresh launch without overwriting an
    // explicit choice in this tab or changing the paired identity.
    process.env.PEERS_ROOMS_DEFAULT = "1";
    await go("/#/today", ".home-needs");
    assert.equal(await page.getAttribute("html", "data-rooms-default"), "all");
    assert.equal(await page.getAttribute("html", "data-rooms"), null, "a deliberate off survives bare navigation");
    await page.evaluate(() => sessionStorage.removeItem("peers.rooms"));
    await go("/#/today", ".room-choice");
    assert.equal(await page.locator(".room-coast").count(), 1);
    assert.equal(await page.getAttribute("html", "data-rooms-assets"), "built");
    assert.equal(await page.evaluate(() => sessionStorage.getItem("peers.rooms")), null);
    await go("/index.html#/tasks", ".rooms-tasks");
    delete process.env.PEERS_ROOMS_DEFAULT;
    await standard();
    process.env.PEERS_ROOMS_DEFAULT = "1";
    await go("/?rooms=decisions#/today", ".room-choice");
    assert.equal(await page.getAttribute("html", "data-rooms"), "decisions");
    await go("/#/today", ".room-choice");
    assert.equal(await page.getAttribute("html", "data-rooms"), "decisions");
    console.log(name, "preferred start, partial trial, tab opt-out, installed deep link and default rollback passed");
    process.env.PEERS_ROOMS_DISABLE = "decisions";
    await go("/?rooms=all#/today", ".home-needs");
    const active = (await page.getAttribute("html", "data-rooms")).split(" ");
    assert.ok(active.includes("tasks") && !active.includes("decisions"));
    process.env.PEERS_ROOMS_DISABLE = "all";
    await go("/#/today", ".home-needs");
    assert.equal(await page.locator('script[src="/web/app.ts"]').count(), 1);
    await go("/?rooms=all#/today", ".home-needs");
    assert.equal(await page.getAttribute("html", "data-rooms-assets"), null);
    assert.equal(await page.getAttribute("html", "data-rooms"), null);
    delete process.env.PEERS_ROOMS_DISABLE;
    delete process.env.PEERS_ROOMS_DEFAULT;
    await settings(false);
    client = legacy;
    await go("/#/today", ".home-needs");
    await version(targetWorker);
    // Detach the current live event reader before changing the entire API
    // fixture, including its session store, under the same proxy origin.
    await page.goto("about:blank");
    api = legacy;
    client = current;
    await pair();
    // v54 predates the Rooms API. Later reference builds already offer these capabilities.
    if (priorWorker === 54) {
      await go("/?rooms=all#/today", ".home-needs");
      assert.equal(await page.getAttribute("html", "data-rooms"), null);
      assert.equal(await page.locator(".room-choice").count(), 0);
    } else {
      await go("/?rooms=all#/today", ".room-choice");
      assert.ok((await page.getAttribute("html", "data-rooms")).split(" ").includes("decisions"));
    }
    assert.deepEqual(errors, []);
    console.log(name, "cache boundary, per-feature withdrawal, full rollback and old API fallback passed");
    await ctx.close();
  } finally {
    delete process.env.PEERS_ROOMS_DISABLE;
    delete process.env.PEERS_ROOMS_DEFAULT;
    await browser.close();
    proxy.closeAllConnections();
    await new Promise((ok) => proxy.close(ok));
    await Promise.all([legacy.close(), current.close()]);
  }
}

try {
  for (const name of process.env.ROOMS_BROWSER ? [process.env.ROOMS_BROWSER] : ["chromium", "webkit"]) await run(name);
} finally { clearTimeout(deadline); }
