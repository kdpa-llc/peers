/** A disposable demo vault behind a real server, for the browser checks. No credentials, real vault or provider is needed. */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VaultApp } from "../../src/vault/app.ts";
import { prepareExchange } from "../../src/vault/assistant-exchange.ts";
import { DemoEngine } from "../../src/vault/engine.ts";
import { VaultServer } from "../../src/vault/server.ts";
import { ManualWatcher } from "../../src/vault/watch.ts";
import { fixedClock } from "../../tests/helpers.ts";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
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

export async function fixture({ states = holds, prepare, assistantExchange = false, start = instant, appSandbox = "none" } = {}) {
  const work = mkdtempSync(join(tmpdir(), "peers-check-"));
  const vault = join(work, "vault");
  const clock = fixedClock(start);
  const engine = new DemoEngine({ vaultRoot: vault, delayMs: 0, now: () => clock.now() });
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
      prepareExchange(vault, join(work, "state"));
    }
    cpSync(join(root, "examples", "vault"), vault, { recursive: true });
    prepare?.(vault, engine);
    app = await VaultApp.open({ root: vault, assistantExchange, stateDir: join(work, "state"), engine, clock, watcher: new ManualWatcher(), appSandbox });
    app.updateUser(app.primaryOwnerId, { name: "Sam" });
    app.startWatching();
    assert.deepEqual(await app.applyDemoStates(states), []);
    server = new VaultServer(app, { port: 0 });
    const origin = "http://127.0.0.1:" + await server.listen();
    const connect = async (browser, { user, width = 393, height = 852, query = "", hash = "#/today",
      pair = true, init, serviceWorkers = "block", ...options } = {}) => {
      const ctx = await browser.newContext({ viewport: { width, height }, timezoneId: "America/Los_Angeles", serviceWorkers, ...options });
      const page = await ctx.newPage();
      page.setDefaultTimeout(8500);
      const errors = [];
      // WebKit reports a request that a reload cut off as an access control error.
      page.on("pageerror", (err) => { if (!err.message.endsWith("due to access control checks.")) errors.push(err.message); });
      if (pair) {
        const response = await ctx.request.post(origin + "/api/pair", {
          data: { code: server.createPairingCode(user), name: "Check browser" }, headers: { "X-Peers": "1" },
        });
        assert.equal(response.status(), 200);
      }
      await page.clock.install({ time: new Date(start) });
      await init?.(page);
      const url = origin + "/" + (query && "?" + query) + hash;
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return { page, errors, ctx, url };
    };
    return { app, engine, server, origin, clock, vault, connect, close };
  } catch (err) {
    await close();
    throw err;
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
  const out = process.env.CHECK_SHOTS;
  if (!out) return;
  mkdirSync(out, { recursive: true });
  await page.screenshot({ path: join(out, name + ".png"), animations: "disabled" });
}

/** Emulate fold segments and safe-area insets without changing browser identity. */
export function installPosture(env) {
  return (page) => page.addInitScript((initial) => {
    Object.defineProperty(navigator, "standalone", { configurable: true, get: () => Boolean(initial.standalone) });
    Object.defineProperty(navigator, "devicePosture", {
      configurable: true,
      value: {
        get type() { return initial.segments ? "folded" : "continuous"; },
        addEventListener() {},
        removeEventListener() {},
      },
    });
    Object.defineProperty(window, "viewport", {
      configurable: true,
      value: { get segments() { return initial.segments; } },
    });
    Object.defineProperty(screen, "orientation", {
      configurable: true,
      value: {
        get angle() { return initial.angle ?? 0; },
        type: initial.angle === 90 ? "landscape-primary" : "portrait-primary",
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const computed = window.getComputedStyle;
    window.getComputedStyle = function (el, ...rest) {
      const style = computed.call(this, el, ...rest);
      if (!el?.style?.cssText.includes("safe-area-inset")) return style;
      const s = initial.safe ?? {};
      return new Proxy(style, {
        get(target, key) {
          if (key === "paddingTop") return `${s.top ?? 0}px`;
          if (key === "paddingRight") return `${s.right ?? 0}px`;
          if (key === "paddingBottom") return `${s.bottom ?? 0}px`;
          if (key === "paddingLeft") return `${s.left ?? 0}px`;
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
  }, env);
}
