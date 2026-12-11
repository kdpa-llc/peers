#!/usr/bin/env node
/** Compare crew pixels with a checkout or archive of the start revision.
 * PEERS_PLAYWRIGHT=/path/to/playwright node scripts/crew-pixel-probe.mjs START [OUT]
 * Requires ffmpeg only if two PNGs use different encodings.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = resolve(process.env.PEERS_CREW_ROOT ?? ".");
assert.ok(process.argv[2], "give the path to the start revision");
const start = resolve(process.argv[2]);
const out = resolve(process.argv[3] ?? mkdtempSync(join(tmpdir(), "peers-crew-pixels-")));
mkdirSync(out, { recursive: true });
const pw = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "noop.js"))("playwright-core");
const sizes = [22, 28, 30, 32, 34, 36, 38, 40, 42, 44, 52, 56, 96];
const devices = [
  { name: "phone", options: { viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true } },
  { name: "desktop", options: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 } },
];

async function fixture(source, port) {
  const [{ VaultApp }, { VaultServer }] = await Promise.all(["app", "server"].map((name) =>
    import(pathToFileURL(join(source, "src", "vault", `${name}.ts`)).href)));
  const dir = mkdtempSync(join(tmpdir(), "peers-crew-atlas-"));
  const vault = join(dir, "vault");
  cpSync(join(source, "examples", "vault"), vault, { recursive: true });
  const app = await VaultApp.open({ root: vault, stateDir: join(dir, "state"), watcher: false, engine: "demo" });
  const server = new VaultServer(app, { port });
  try {
    await server.listen();
    return {
      url: `${server.localOrigin}/crew-pixel-fixture`,
      close: async () => {
        await server.close();
        await app.stop();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function difference(a, b) {
  const pixels = a.readUInt32BE(16) * a.readUInt32BE(20);
  if (a.equals(b)) return { pixels, changed: 0 };
  assert.equal(a.readUInt32BE(16), b.readUInt32BE(16), "different PNG widths");
  assert.equal(a.readUInt32BE(20), b.readUInt32BE(20), "different PNG heights");
  const raw = (png) => execFileSync("ffmpeg", [
    "-loglevel", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgba", "-threads", "1", "pipe:1",
  ], { input: png, maxBuffer: pixels * 4 + 1024 });
  const x = raw(a);
  const y = raw(b);
  let changed = 0;
  for (let i = 0; i < x.length; i += 4) {
    if (x.readUInt32LE(i) !== y.readUInt32LE(i)) changed++;
  }
  return { pixels, changed };
}

async function open(browser, app, device) {
  const ctx = await browser.newContext({ ...device.options, serviceWorkers: "block", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  await page.route(app.url, (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/web/styles/tokens.css">
    <link rel="stylesheet" href="/web/styles/base.css">
    <link rel="stylesheet" href="/web/styles/crew.css">
    <body></body>` }));
  await page.goto(app.url);
  await page.evaluate(async () => {
    const { preloadCrew } = await import("/web/ui/crew.ts");
    await preloadCrew();
    document.body.style.height = "auto";
    document.body.style.overflow = "visible";
  });
  await wait(900);
  return { ctx, page };
}

async function render(page, theme, size, from, count) {
  await page.evaluate(async ({ theme, size, from, count }) => {
    const { h } = await import("/web/lib/dom.ts");
    const { crew } = await import("/web/ui/crew.ts");
    const { COLOR_VAR, store } = await import("/web/state.ts");
    document.documentElement.dataset.theme = theme;
    const all = Object.keys(COLOR_VAR);
    let i = 0;
    const cells = [];
    for (const shape of ["cube", "ball", "arch", "pebble"]) {
      for (const pose of ["needs", "working", "replied", "quiet"]) {
        for (const paused of [false, true]) {
          const bot = { ...store.get().bots[0], color: all[i++ % all.length], paused };
          cells.push(h("div", {
            class: "pixel-crew-cell", style: { display: "grid", placeItems: "center", height: `${size * 2}px` },
          }, crew(bot, size, { shape, pose, grounded: true })));
        }
      }
    }
    const atlasWidth = Math.floor(innerWidth / (size * 2)) * size * 2;
    document.querySelector("#crew-atlas")?.remove();
    document.body.append(h("div", {
      id: "crew-atlas",
      style: {
        display: "grid", marginTop: "8px", width: `${atlasWidth}px`, background: "var(--bg)",
        gridTemplateColumns: `repeat(auto-fill, ${size * 2}px)`,
      },
    }, cells.slice(from, from + count)));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, { theme, size, from, count });
  const atlas = page.locator("#crew-atlas");
  // On the reference, the external mask and background may still be in flight.
  await wait(700);
  return atlas.screenshot({ caret: "initial" });
}

async function poseFrames(page) {
  const n = 20;
  await page.evaluate(async () => {
    const { h } = await import("/web/lib/dom.ts");
    const { crew, syncCrew } = await import("/web/ui/crew.ts");
    const { store } = await import("/web/state.ts");
    const shapes = ["cube", "ball", "arch", "pebble"];
    const poses = ["quiet", "working", "replied", "needs"];
    const bot = { ...store.get().bots[0], color: "rose", paused: false };
    const slot = h("div", { id: "crew-frames", style: {
      display: "grid", gridTemplateColumns: "repeat(2, 120px)", placeItems: "center",
      height: "120px", marginTop: "8px", width: "240px", background: "var(--bg)",
    } });
    document.querySelector("#crew-atlas")?.remove();
    document.body.append(slot);
    slot.append(crew(bot, 36));
    window.setCrewFrame = (i) => new Promise((resolve) => requestAnimationFrame(() => {
      const shape = shapes[i % 4];
      const pose = poses[Math.floor(i / 4) % 4];
      syncCrew(slot.firstElementChild, bot, 36, { shape, pose });
      const replacement = crew(bot, 56, { shape, pose, grounded: true });
      if (slot.lastElementChild === slot.firstElementChild) slot.append(replacement);
      else slot.lastElementChild.replaceWith(replacement);
      resolve();
    }));
  });
  const clip = await page.locator("#crew-frames").boundingBox();
  const reference = [];
  for (let i = 0; i < 16; i++) {
    await page.evaluate((i) => window.setCrewFrame(i), i);
    await wait(400);
    reference.push(await page.screenshot({ clip, caret: "initial" }));
  }
  let different = 0;
  let firstDifferent;
  for (let i = 0; i < n; i++) {
    const index = (i * 7) % 16;
    await page.evaluate((index) => window.setCrewFrame(index), index);
    const frame = await page.screenshot({ clip, caret: "initial" });
    if (difference(reference[index], frame).changed) {
      different++;
      firstDifferent ??= { frame, expected: reference[index] };
    }
  }
  return { different, sampled: n, reference, firstDifferent };
}

async function collect(browser, app, device, sampleFrames) {
  const { ctx, page } = await open(browser, app, device);
  try {
    const atlas = new Map();
    for (const theme of ["day", "night"]) {
      for (const size of sizes) {
        const { width, height } = device.options.viewport;
        const count = Math.floor(width / (size * 2)) * Math.floor((height - 8) / (size * 2));
        for (let from = 0; from < 32; from += count) {
          atlas.set(`${theme}-${size}-${from}`, await render(page, theme, size, from, count));
        }
      }
    }
    return { atlas, frames: sampleFrames ? await poseFrames(page) : null };
  } finally {
    await ctx.close();
  }
}

const reference = await fixture(start, 20100);
try {
  const changedApp = await fixture(root, 20101);
  try {
    for (const engine of ["webkit", "chromium"]) {
      const browser = await pw[engine].launch();
      try {
        for (const device of devices) {
          const before = await collect(browser, reference, device, true);
          const repeated = await collect(browser, reference, device, false);
          const control = [...before.atlas].reduce((n, [key, png]) => n + difference(png, repeated.atlas.get(key)).changed, 0);
          assert.equal(control, 0, `${engine} ${device.name}: the reference differs from itself`);
          const b = await collect(browser, changedApp, device, true);
          const result = { control, changed: 0, pixels: 0, sizes: sizes.length, faces: sizes.length * 64 };
          for (const [key, first] of before.atlas) {
            const diff = difference(first, b.atlas.get(key));
            result.changed += diff.changed;
            result.pixels += diff.pixels;
            if (key === "day-96-0" || diff.changed) {
              for (const [label, png] of [["before", first], ["after", b.atlas.get(key)]]) {
                writeFileSync(join(out, `${engine}-${device.name}-${key}-${label}.png`), png);
              }
            }
          }
          result.frames = { before: before.frames.different, after: b.frames.different, sampled: b.frames.sampled };
          result.framePixelsChanged = before.frames.reference.reduce((n, png, i) => n + difference(png, b.frames.reference[i]).changed, 0);
          for (const [label, capture] of [["before", before], ["after", b]]) {
            const first = capture.frames.firstDifferent;
            if (first) {
              writeFileSync(join(out, `${engine}-${device.name}-pose-${label}-first.png`), first.frame);
              writeFileSync(join(out, `${engine}-${device.name}-pose-${label}-settled.png`), first.expected);
            }
          }
          console.log(JSON.stringify({ engine, device: device.name, ...result }));
          assert.equal(result.changed, 0, "crew atlas pixels changed");
          assert.equal(result.framePixelsChanged, 0, "crew pose fixture pixels changed");
          assert.equal(result.frames.after, 0, "a pose frame differs from its settled pixels");
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await changedApp.close();
  }
} finally {
  await reference.close();
}
console.log(`Atlases in ${out}`);
