/** Matched, disposable Rooms trials. No server credentials, real vault or provider is needed. */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { VaultServer } from "../src/vault/server.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { fixedClock } from "../tests/helpers.ts";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const instant = "2026-12-11T18:15:00.000Z";
export const plan = "Projects/Website Relaunch/Launch plan.md";
export const source = "Sources/Email - Maya mobile QA update.md";
const holds = "Projects/Website Relaunch=asks;Projects/Q1 Tax Filing=waiting;Areas/Finances=replied;Projects/Kitchen Renovation=working";
export function playwright() {
  for (const base of [process.env.PEERS_PLAYWRIGHT, root].filter(Boolean)) {
    try { return createRequire(join(base, "noop.js"))("playwright-core"); } catch { /* next */ }
  }
  throw new Error("Install playwright-core or set PEERS_PLAYWRIGHT to a project containing it.");
}

export async function fixture({ context = true, states = holds, prepare, assistantExchange = false, start = instant } = {}) {
  const work = mkdtempSync(join(tmpdir(), "peers-rooms-trial-"));
  const vault = join(work, "vault");
  const clock = fixedClock(start);
  const engine = new DemoEngine({ vaultRoot: vault, delayMs: 0, now: () => clock.now() });
  const old = process.env.PEERS_ROOMS_DEMO;
  const close = async () => {
    await server?.close();
    await app?.stop();
    rmSync(work, { recursive: true, force: true });
  };
  let app, server;
  try {
    if (assistantExchange) {
      mkdirSync(vault, { mode: 0o700 });
      mkdirSync(join(work, "state"), { mode: 0o700 });
      // Loaded on demand: the upgrade check runs this file on a source without the exchange.
      const { prepareExchange } = await import("../src/vault/assistant-exchange.ts");
      prepareExchange(vault, join(work, "state"));
    }
    cpSync(join(root, "examples", "vault"), vault, { recursive: true });
    prepare?.(vault, engine);
    app = await VaultApp.open({ root: vault, assistantExchange, stateDir: join(work, "state"), engine, clock, watcher: new ManualWatcher(), appSandbox: "none" });
    app.updateUser(app.primaryOwnerId, { name: "Sam" });
    app.startWatching();
    process.env.PEERS_ROOMS_DEMO = context ? "1" : "0";
    assert.deepEqual(await app.applyDemoStates(states), []);
    server = new VaultServer(app, { port: 0 });
    const origin = "http://127.0.0.1:" + await server.listen();
    const connect = async (browser, { user, width = 393, height = 852, rooms = "all", hash = "#/today",
      pair = true, init, serviceWorkers = "block", ...options } = {}) => {
      const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: "America/Los_Angeles", serviceWorkers, ...options });
      const page = await ctx.newPage();
      page.setDefaultTimeout(8500);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      if (pair) {
        const response = await ctx.request.post(origin + "/api/pair", {
          data: { code: server.createPairingCode(user), name: "Rooms browser" }, headers: { "X-Peers": "1" },
        });
        assert.equal(response.status(), 200);
      }
      await page.clock.install({ time: new Date(start) });
      await init?.(page);
      const url = origin + "/" + (rooms ? "?rooms=" + rooms : "") + hash;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return { page, errors, ctx, url };
    };
    return { app, engine, server, origin, clock, vault, connect, close };
  } catch (err) {
    await close();
    throw err;
  } finally {
    if (old === undefined) delete process.env.PEERS_ROOMS_DEMO;
    else process.env.PEERS_ROOMS_DEMO = old;
  }
}

// Translating a 44px control can make WebKit round the two edges differently.
// Wait on the control and its containers so the test measures the final target.
// Infinite activity indicators elsewhere on the page cannot block this.
export async function waitForSteadyLayout(page, selector, options = { timeout: 10_000 }) {
  await page.waitForFunction((selector) => {
    const control = document.querySelector(selector);
    if (!control?.getClientRects().length) return false;
    for (let el = control; el; el = el.parentElement) {
      if (el.getAnimations().some((a) =>
        (a.pending || a.playState === "running") && a.effect?.getComputedTiming().iterations !== Infinity)) return false;
    }
    return true;
  }, selector, options);
}

export async function shot(page, name) {
  const out = process.env.PEERS_ROOMS_SHOTS;
  if (!out) return;
  mkdirSync(out, { recursive: true });
  await page.screenshot({ path: join(out, name + ".png"), animations: "disabled" });
}
