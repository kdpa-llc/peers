#!/usr/bin/env node
/** Compare crew from whole-screen paints, including Home → Team at five scroll positions.
 * PEERS_PLAYWRIGHT=/path/to/playwright node scripts/crew-screen-probe.mjs BASE [OUT]
 * BASE must be a checkout of 5a3ed45. Each side gets a temporary demo vault.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, cpSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
assert.ok(process.argv[2], "give the base checkout");
const base = resolve(process.argv[2]);
const out = resolve(process.argv[3] ?? mkdtempSync(join(tmpdir(), "peers-crew-screens-")));
mkdirSync(out, { recursive: true });
const require = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "noop.js"));
const pw = require("playwright-core");
const { PNG } = require("playwright-core/lib/utilsBundle");
const now = "2026-12-03T12:00:00Z";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const duo = [
  ["cover", 466, 678, "closed-portrait", "right"],
  ["sideways-cover", 678, 466, "closed-landscape", "bottom"],
  ["open-upright", 669, 867, "open-vertical"],
  ["open-sideways", 951, 620, "open-horizontal"],
  ["book", 951, 620, "folded-book"],
  ["laptop", 669, 867, "folded-l"],
];

async function fixture(source, port) {
  const [{ VaultApp }, { DemoEngine }, { VaultServer }] = await Promise.all(
    ["app", "engine", "server"].map((name) => import(pathToFileURL(join(source, "src", "vault", `${name}.ts`)).href)),
  );
  const dir = mkdtempSync(join(tmpdir(), "peers-crew-screens-"));
  const vault = join(dir, "vault");
  cpSync(join(source, "examples", "vault"), vault, { recursive: true });
  const clock = { now: () => new Date(now) };
  const engine = new DemoEngine({ vaultRoot: vault, now: clock.now });
  const app = await VaultApp.open({ root: vault, stateDir: join(dir, "state"), engine, clock, watcher: false });
  const server = new VaultServer(app, { port });
  try {
    app.updateSettings({ name: "Peers demo", owner: "Sam", tz: "America/Los_Angeles" });
    assert.deepEqual(await app.applyDemoStates("Projects/Website Relaunch=asks"), []);
    await server.listen();
    return {
      url: (search) => `${server.localOrigin}/?pair=${server.createPairingCode()}${search}`,
      origin: server.localOrigin,
      close: async () => {
        await server.close();
        await app.stop();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await server.close();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Capture the actual page compositor output. Rectangles only select pixels from that image. */
async function capture(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const faces = await page.locator(".crew").evaluateAll((elements) => {
    const dpr = devicePixelRatio;
    return elements.flatMap((el) => {
      const figure = el.querySelector(".crew-fig");
      const r = figure.getBoundingClientRect();
      let left = Math.max(0, r.left);
      let top = Math.max(0, r.top);
      let right = Math.min(innerWidth, r.right);
      let bottom = Math.min(innerHeight, r.bottom);
      for (let node = el.parentElement; node; node = node.parentElement) {
        const css = getComputedStyle(node);
        if (css.visibility === "hidden" || Number(css.opacity) === 0) return [];
        const box = node.getBoundingClientRect();
        if (css.overflowX !== "visible") {
          left = Math.max(left, box.left + node.clientLeft);
          right = Math.min(right, box.left + node.clientLeft + node.clientWidth);
        }
        if (css.overflowY !== "visible") {
          top = Math.max(top, box.top + node.clientTop);
          bottom = Math.min(bottom, box.top + node.clientTop + node.clientHeight);
        }
      }
      if (right <= left || bottom <= top) return [];
      return [{
        name: `${el.className} ${el.style.getPropertyValue("--crew-size")} ${el.style.getPropertyValue("--crew-color")}`,
        box: [left, top, right, bottom].map((v) => Math.round(v * dpr)),
      }];
    });
  });
  return { faces, png: await page.screenshot({ caret: "initial" }) };
}

const redraw = (page) => page.evaluate(async () => {
  const [{ store }, { preloadCrew }] = await Promise.all([import("/web/state.ts"), import("/web/ui/crew.ts")]);
  await preloadCrew();
  store.set({ bots: [...store.get().bots] });
});

async function screenshots(browser, app, dpr, theme, selection = process.env.PEERS_CREW_SCREEN?.split(",")) {
  const shots = new Map();
  const only = selection;
  const shot = async (page, name) => {
    if (only && !only.includes(name.split("@")[0])) return;
    await redraw(page);
    await wait(500);
    let previous = await capture(page);
    for (let attempt = 0; attempt < 6; attempt++) {
      await wait(180);
      const current = await capture(page);
      if (previous.png.equals(current.png)) {
        assert.ok(current.faces.length, `${name}: no crew in viewport`);
        shots.set(name, current);
        return;
      }
      previous = current;
    }
    throw new Error(`${name}: the screen did not settle`);
  };
  async function open(width, height, mobile, query, visit) {
    const ctx = await browser.newContext({
      viewport: { width, height }, deviceScaleFactor: dpr, colorScheme: theme === "night" ? "dark" : "light",
      reducedMotion: "reduce", serviceWorkers: "block",
      ...(mobile ? { isMobile: true, hasTouch: true, userAgent: iphone } : {}),
    });
    try {
      const page = await ctx.newPage();
      await page.clock.setFixedTime(new Date(now));
      // Redeeming a pairing code drops the query. Apply the posture in a second navigation.
      await page.request.get(app.url(""));
      await page.goto(app.origin + query);
      await page.locator(".home-v2 .crew-fig").first().waitFor();
      await redraw(page);
      await visit(page);
    } finally {
      await ctx.close();
    }
  }
  if (!only || only.some((name) => ["phone-home", "team", "phone-conversation"].includes(name))) {
    await open(393, 852, true, "/", async (page) => {
      await shot(page, "phone-home");
      await page.getByRole("button", { name: "Team", exact: true }).click();
      await page.locator("#app[data-tab=agents] .agent-row").first().waitFor();
      for (const y of [0, 60, 120, 200, 400]) {
        await page.locator(".tree-pane .tree-scroll").evaluate((el, y) => { el.scrollTop = y; }, y);
        await shot(page, `team@${y}`);
      }
      await openConversation(page);
      await shot(page, "phone-conversation");
    });
  }
  if (!only || only.some((name) => ["narrow-sidebar", "wide-sidebar", "desktop-conversation"].includes(name))) {
    await open(1120, 900, false, "/", async (page) => {
      await page.locator(".ar-crew .crew-fig").first().waitFor();
      await shot(page, "narrow-sidebar");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator(".panel-pinned .agent-row .crew-fig").first().waitFor();
      await shot(page, "wide-sidebar");
      await openConversation(page);
      await shot(page, "desktop-conversation");
    });
  }
  for (const [name, width, height, mode, rail] of duo) {
    if (only && !only.includes(name)) continue;
    const query = `/?duo=${mode}${rail ? `&duoRail=${rail}` : ""}`;
    await open(width, height, true, query, async (page) => {
      await page.locator(`#app[data-duo-mode="${mode}"]`).waitFor();
      await shot(page, name);
    });
  }
  return shots;
}

async function openConversation(page) {
  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    const { openAgentChat } = await import("/web/ui/today.ts");
    openAgentChat(store.get().bots.find((bot) => bot.kind === "vault").id);
  });
  await page.locator(".bot-pane .bot-head .crew").first().waitFor();
}

function compare(a, b, outPrefix, label) {
  assert.deepEqual([...a.keys()], [...b.keys()]);
  const stats = { screens: a.size, faces: 0, pixels: 0, changed: 0, wholeScreensChanged: 0 };
  for (const [name, first] of a) {
    const second = b.get(name);
    assert.deepEqual(first.faces, second.faces, `${outPrefix} ${name}: visible faces or their positions differ`);
    const x = PNG.sync.read(first.png);
    const y = PNG.sync.read(second.png);
    assert.equal(x.width, y.width);
    assert.equal(x.height, y.height);
    if (!x.data.equals(y.data)) stats.wholeScreensChanged++;
    let changed = 0;
    for (const { box: [left, top, right, bottom] } of first.faces) {
      stats.faces++;
      stats.pixels += (right - left) * (bottom - top);
      for (let row = top; row < bottom; row++) {
        for (let col = left; col < right; col++) {
          const offset = (row * x.width + col) * 4;
          if (x.data.readUInt32LE(offset) !== y.data.readUInt32LE(offset)) changed++;
        }
      }
    }
    stats.changed += changed;
    if (changed || (label === "fixed" && name === "team@0")) {
      writeFileSync(join(out, `${outPrefix}-${name}-base.png`), first.png);
      writeFileSync(join(out, `${outPrefix}-${name}-${label}.png`), second.png);
    }
    if (changed) console.log(JSON.stringify({ outPrefix, label, name, changed }));
  }
  return stats;
}

function faceFingerprint(shot) {
  const hash = createHash("sha256").update(JSON.stringify(shot.faces));
  const png = PNG.sync.read(shot.png);
  for (const { box: [left, top, right, bottom] } of shot.faces) {
    for (let row = top; row < bottom; row++) {
      hash.update(png.data.subarray((row * png.width + left) * 4, (row * png.width + right) * 4));
    }
  }
  return hash.digest("hex");
}

// The original WebKit loader can settle on two rasters for one face. A reference must
// match exactly across two independent runs. Record every such reference before judging
// the patch, with the same exact comparison and no pixel tolerance.
async function baseline(browser, app, dpr, theme) {
  const references = new Map();
  function add(shots) {
    for (const [name, shot] of shots) {
      const key = faceFingerprint(shot);
      const variants = references.get(name) ?? new Map();
      const pair = variants.get(key) ?? [];
      if (pair.length < 2) pair.push(shot);
      variants.set(key, pair);
      references.set(name, variants);
    }
  }
  add(await screenshots(browser, app, dpr, theme));
  add(await screenshots(browser, app, dpr, theme));
  const missing = () => [...references].filter(([, variants]) => ![...variants.values()].some((pair) => pair.length === 2));
  const groups = (names) => [...new Set(names.map((name) => name.split("@")[0]))];
  for (let attempt = 0; attempt < 6; attempt++) {
    const unsettled = [...references].filter(([, variants]) =>
      variants.size > 1 && [...variants.values()].some((pair) => pair.length < 2));
    if (!unsettled.length) break;
    add(await screenshots(browser, app, dpr, theme, groups(unsettled.map(([name]) => name))));
  }
  assert.deepEqual(missing().map(([name]) => name), [], "base could not reproduce its own face pixels");
  return { references, add, groups };
}

async function compareScreens(browser, original, current, dpr, theme, label) {
  const base = await baseline(browser, original, dpr, theme);
  const fix = await screenshots(browser, current, dpr, theme);
  const keys = new Map([...fix].map(([name, shot]) => [name, faceFingerprint(shot)]));
  const matching = (name) => base.references.get(name)?.get(keys.get(name));
  // If the first two runs picked the same raster, an alternate base raster may not
  // have appeared yet. Test additional controls only for a screen with a difference.
  for (let attempt = 0; attempt < 4; attempt++) {
    const names = [...keys.keys()].filter((name) => matching(name)?.length !== 2);
    if (!names.length) break;
    base.add(await screenshots(browser, original, dpr, theme, base.groups(names)));
  }
  const first = new Map();
  const repeated = new Map();
  for (const [name, variants] of base.references) {
    const pair = matching(name)?.length === 2 ? matching(name) :
      [...variants.values()].find((pair) => pair.length === 2);
    first.set(name, pair[0]);
    repeated.set(name, pair[1]);
  }
  const control = compare(first, repeated, label, "control");
  assert.equal(control.changed, 0, `${label}: base differs from itself`);
  const fixed = compare(first, fix, label, "fixed");
  const variableBaseScreens = [...base.references].filter(([, variants]) => variants.size > 1).map(([name]) => name);
  return { control, fixed, variableBaseScreens };
}

const original = await fixture(base, 20120);
try {
  const current = await fixture(root, 20121);
  try {
    for (const engine of process.env.PEERS_CREW_ENGINES?.split(",") ?? ["webkit", "chromium"]) {
      const browser = await pw[engine].launch();
      try {
        for (const dpr of [2, 3]) {
          for (const theme of ["day", "night"]) {
            const label = `${engine}-${dpr}x-${theme}`;
            const result = await compareScreens(browser, original, current, dpr, theme, label);
            console.log(JSON.stringify({ engine, dpr, theme, ...result }));
            assert.equal(result.fixed.changed, 0, `${label}: crew pixels differ`);
          }
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await current.close();
  }
} finally {
  await original.close();
}
