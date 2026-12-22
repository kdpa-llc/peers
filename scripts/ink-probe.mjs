// D1 measurement in Chromium and WebKit, using only a disposable demo vault.
// PEERS_PLAYWRIGHT=/path node scripts/ink-probe.mjs [checkout] [port] [chromium|webkit]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const NOTE = "Projects/Website Relaunch/Launch plan.md";
export const SPACE = "Projects/Website Relaunch/Space/index.html";

export const forms = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 393, height: 852, touch: true },
  upright: { width: 466, height: 678, touch: true, safe: { paddingRight: "84px", paddingBottom: "34px" }, angle: 0 },
  sideways: { width: 678, height: 466, touch: true, safe: { paddingRight: "84px", paddingBottom: "21px" }, angle: 90 },
};

export async function startDemo(root, port, prepare = () => {}, { demoStates = "" } = {}) {
  const work = mkdtempSync(join(tmpdir(), "peers-ink-"));
  const vault = join(work, "vault");
  const state = join(work, "state");
  const origin = `http://127.0.0.1:${port}`;
  cpSync(join(root, "examples/vault"), vault, { recursive: true });
  prepare(vault);
  const cli = ["--experimental-strip-types", "--no-warnings", join(root, "src/cli/main.ts")];
  const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: demoStates },
  });
  let output = "";
  server.stdout.on("data", (chunk) => { output += chunk; });
  async function stop() {
    if (server.exitCode === null && server.signalCode === null) {
      const finished = once(server, "exit");
      server.kill();
      await finished;
    }
    rmSync(work, { recursive: true, force: true });
  }
  try {
    for (let i = 0; i < 100 && !output.includes("?pair=") && server.exitCode === null; i++) await delay(100);
    assert.ok(output.includes("?pair="), "disposable demo server started");
    return {
      origin, vault, stop,
      pair() {
        const result = spawnSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], { cwd: root, encoding: "utf8" });
        const code = /Pairing code: (\w{6})/.exec(result.stdout ?? "")?.[1];
        assert.ok(code, "disposable demo pairing works");
        return origin + "/?pair=" + code;
      },
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

export function playwright(root = ROOT) {
  return createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "package.json"))("playwright-core");
}

export async function openForm(browser, form, demo) {
  const { width, height, touch, safe, angle } = forms[form];
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: Boolean(touch), hasTouch: Boolean(touch),
    serviceWorkers: "block", reducedMotion: "reduce", colorScheme: "dark",
  });
  await context.addInitScript(({ safe, angle }) => {
    window.inkProbeEvents = [];
    const add = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (type, fn, options) {
      add.call(this, type, () => window.inkProbeEvents.push([Math.round(performance.now()), type]), options);
      return add.call(this, type, fn, options);
    };
    if (!safe) return;
    const getStyle = window.getComputedStyle;
    window.setInkProbeOrientation = (angle) => Object.defineProperty(screen, "orientation", {
      configurable: true,
      value: { angle, addEventListener() {}, removeEventListener() {} },
    });
    window.setInkProbeOrientation(angle);
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    window.getComputedStyle = function (el, ...args) {
      const style = getStyle.call(this, el, ...args);
      if (!(el instanceof HTMLElement) || !el.style.cssText.includes("safe-area-inset")) return style;
      return new Proxy(style, { get(target, prop) {
        if (prop in safe) return safe[prop];
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
  }, { safe, angle });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  await page.goto(demo.pair());
  await page.locator(".today").first().waitFor();
  return page;
}

export async function openNote(page, demo, path = NOTE) {
  await page.goto(`${demo.origin}/#/p/${encodeURI(path)}`);
  await page.locator(".page-frame .ink-layer").waitFor({ state: "attached" });
}

async function geometry(page, tool) {
  return page.evaluate(async (tool) => {
    const { store } = await import("/web/state.ts");
    const paragraph = () => [...document.querySelectorAll(".page-body p[data-line]")].find((el) => el.textContent.includes("Content locks"));
    await document.fonts.ready;
    paragraph().scrollIntoView({ block: "center" });
    const line = Number(paragraph().dataset.line.split("-")[0]);
    const note = {
      annotation_id: "ink-probe", client_key: "ink-probe", path: store.get().page.path, tool: "select", status: "sent",
      anchor: { lines: [line, line] }, instruction: "Probe pin", created_at: "2026-12-01T00:00:00.000Z",
    };
    const page = {
      ...store.get().page, change: {
        at: "2026-12-01T00:00:00.000Z", author: "agent", created: false,
        hunks: [{ aStart: line, aEnd: line, bStart: line, bEnd: line - 1 }],
      },
    };
    store.set({ page, notes: [note], tool });
    const afterPaint = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)));
    await afterPaint();
    paragraph().scrollIntoView({ block: "center" });
    const bounds = (selector) => document.querySelector(selector)?.getBoundingClientRect();
    const atCenter = (rect) => [rect.x + rect.width / 2, rect.y + rect.height / 2];
    const pinPoint = atCenter(bounds(".pin"));
    const barPoint = atCenter(bounds(".change-bar.removed"));
    const entries = [];
    const hit = (x, y) => {
      const el = document.elementFromPoint(x, y);
      return el ? el.localName + "." + (el.getAttribute("class") ?? "").split(" ")[0] : "none";
    };
    const size = (rect) => rect ? [Math.round(rect.width), Math.round(rect.height)] : null;
    const record = (phase) => {
      const p = bounds(".page-body p[data-line='" + paragraph().dataset.line + "']");
      const ink = bounds(".ink-layer");
      const frame = bounds(".page-frame");
      const pin = bounds(".pin");
      const bar = bounds(".change-bar.removed");
      entries.push({
        phase, frame: size(frame), ink: size(ink), paragraph: hit(p.left + 25, p.top + p.height / 2),
        pin: [size(pin), hit(...(pin ? atCenter(pin) : pinPoint))],
        bar: [size(bar), hit(...(bar ? atCenter(bar) : barPoint))],
        highlight: [size(bounds(".target-hl")), getComputedStyle(document.querySelector(".target-hl")).pointerEvents],
      });
    };
    await new Promise((done) => {
      const off = store.on(["page"], () => {
        off();
        record("task");
        queueMicrotask(() => record("microtask"));
        requestAnimationFrame(() => {
          record("frame1");
          requestAnimationFrame(() => {
            record("frame2");
            requestAnimationFrame(() => { record("frame3"); done(); });
          });
        });
      });
      store.set({ page: { ...page } });
    });
    return entries;
  }, tool);
}

async function spaceHit(page, demo) {
  await page.goto(`${demo.origin}/#/p/${encodeURI(SPACE)}`);
  await page.locator(".app-view[data-space-cards]").waitFor();
  const frame = page.frameLocator(".app-frame");
  await page.evaluate(async () => (await import("/web/state.ts")).store.set({ tool: "point" }));
  await frame.locator("html.pk-commenting").waitFor();
  const parent = await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    const entries = [];
    const record = (phase) => {
      const stage = document.querySelector(".app-stage");
      const { x, y, width, height } = stage.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      entries.push({ phase, width, height, hit: hit?.className, loading: Boolean(stage.querySelector(".app-loading")) });
    };
    const finished = new Promise((done) => {
      const off = store.on(["page"], () => {
        off();
        record("task");
        queueMicrotask(() => record("microtask"));
        requestAnimationFrame(() => {
          record("frame1");
          requestAnimationFrame(() => { record("frame2"); done(); });
        });
      });
    });
    store.set({ page: { ...store.get().page, hash: "ink-probe-space-redraw" } });
    await finished;
    return entries;
  });
  await frame.locator("html.pk-commenting").waitFor();
  await frame.locator("[data-card]").first().scrollIntoViewIfNeeded();
  const card = await frame.locator("[data-card]").first().evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(x + 20, Math.min(y + height / 2, innerHeight - 12));
    return { width, height, hit: hit?.closest("[data-card]")?.getAttribute("data-card") };
  });
  return { parent, card };
}

async function traceEdit(page, demo) {
  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    window.editTrace = [];
    const original = store.set.bind(store);
    store.set = (patch) => {
      const state = store.get();
      if (typeof patch !== "function") {
        const keys = Object.keys(patch).filter((key) => patch[key] !== state[key]);
        if (keys.length) window.editTrace.push([Math.round(performance.now()), "set", keys, new Error().stack.split("\n").slice(1, 5).map((line) => line.trim().replace(/http:\/\/[^/]+/g, ""))]);
      }
      return original(patch);
    };
    let frame = document.querySelector(".page-frame");
    const scroll = document.querySelector(".page-scroll");
    new MutationObserver(() => {
      const next = scroll.querySelector(".page-frame");
      if (frame !== next) window.editTrace.push([Math.round(performance.now()), "new frame"]);
      frame = next;
    }).observe(scroll, { childList: true });
  });
  for (let index = 1; index <= 3; index++) {
    const line = `D1 edit ${index}.`;
    appendFileSync(join(demo.vault, NOTE), `\n${line}\n`);
    await page.locator(".page-body").getByText(line, { exact: true }).waitFor();
    // Observe the tail of the file change as well as its first redraw.
    await delay(720);
  }
  return page.evaluate(() => {
    const from = window.editTrace[0][0] - 150;
    return [...window.editTrace, ...window.inkProbeEvents.filter(([t]) => t >= from).map(([t, type]) => [t, "event", type])]
      .sort((a, b) => a[0] - b[0]);
  });
}

async function measure(root, port, engines) {
  const demo = await startDemo(root, port);
  try {
    for (const engine of engines) {
      const browser = await playwright(root)[engine].launch();
      try {
        for (const form of Object.keys(forms)) {
          const page = await openForm(browser, form, demo);
          await openNote(page, demo);
          const mode = await page.locator("#app").getAttribute("data-duo-mode");
          for (const tool of ["pen", "eraser", "read"]) {
            console.log(engine, form, mode, tool, JSON.stringify(await geometry(page, tool)));
          }
          console.log(engine, form, "space", JSON.stringify(await spaceHit(page, demo)));
          if (form === "sideways") {
            await openNote(page, demo);
            await page.evaluate(async () => (await import("/web/state.ts")).store.set({ tool: "pen" }));
            console.log(engine, "edit", JSON.stringify(await traceEdit(page, demo)));
          }
          await page.context().close();
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await demo.stop();
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const [root = ROOT, port = "22501", engine] = process.argv.slice(2);
  await measure(resolve(root), Number(port), engine ? [engine] : ["chromium", "webkit"]);
}
