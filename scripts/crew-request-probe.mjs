#!/usr/bin/env node
/** Count actual crew loads at the HTTP server, in the worker and at the page.
 * PEERS_PLAYWRIGHT=/path/to/playwright node scripts/crew-request-probe.mjs
 * Optional: PEERS_CREW_ROOT, PEERS_CREW_PORT, PEERS_CREW_REDRAWS, PEERS_CREW_ACTIVITY=0.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = process.env.PEERS_CREW_ROOT ?? fileURLToPath(new URL("..", import.meta.url));
const pw = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "noop.js"))("playwright-core");
const port = Number(process.env.PEERS_CREW_PORT ?? 20080);
const redraws = Number(process.env.PEERS_CREW_REDRAWS ?? 20);
const work = mkdtempSync(join(tmpdir(), "peers-crew-"));
const vault = join(work, "vault");
const state = join(work, "state");
cpSync(join(root, "examples", "vault"), vault, { recursive: true });
const cli = [join(root, "src", "cli", "main.ts")];
const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
  cwd: root,
  env: { ...process.env, USER: "sam", PEERS_DEMO_STATES: "Projects/Website Relaunch=asks" },
  stdio: ["ignore", "pipe", "pipe"],
});
let pairingLink;
server.stdout.on("data", (data) => { pairingLink ??= /\?pair=\w{6}/.exec(String(data))?.[0]; });
server.stderr.resume();

const workerProbe = `
  const crewProbe = {};
  self.addEventListener("fetch", ({ request }) => {
    if (!new URL(request.url).pathname.startsWith("/web/crew/")) return;
    const key = [request.mode, request.credentials, request.destination].join("/");
    crewProbe[key] = (crewProbe[key] || 0) + 1;
  });
  self.addEventListener("message", (event) => {
    if (event.data === "crew-probe") event.ports[0].postMessage(crewProbe);
  });
`;
let wire = [];
const proxy = http.createServer((req, res) => {
  const origin = `http://127.0.0.1:${port}`;
  const crew = req.url.startsWith("/web/crew/");
  const upstream = http.request(`${origin}${req.url}`, {
    method: req.method,
    headers: { ...req.headers, host: `127.0.0.1:${port}`, ...(req.headers.origin ? { origin } : {}) },
  }, (response) => {
    if (crew) {
      wire.push({
        url: req.url, status: response.statusCode, bytes: Number(response.headers["content-length"] ?? 0),
        mode: req.headers["sec-fetch-mode"] ?? null, validator: Boolean(req.headers["if-none-match"]),
      });
    }
    const headers = { ...response.headers };
    if (req.url.split("?")[0] === "/sw.js") {
      delete headers["content-length"];
      res.writeHead(response.statusCode, headers);
      res.write(workerProbe);
    } else {
      res.writeHead(response.statusCode, headers);
    }
    response.pipe(res);
  });
  upstream.on("error", () => res.destroy());
  req.pipe(upstream);
});

const base = `http://127.0.0.1:${port + 1}`;
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const home = ".home-v2 .home-needs .crew-fig";
const sum = (counts) => Object.values(counts).reduce((total, value) => total + value, 0);

async function run(browser, engine, serviceWorkers) {
  const ctx = await browser.newContext({
    viewport: { width: 393, height: 852 }, deviceScaleFactor: 3,
    isMobile: true, hasTouch: true, userAgent: iphone, serviceWorkers, reducedMotion: "reduce",
  });
  // Every context gets a new page and worker. Copy only the demo session from the first one.
  if (session.length) await ctx.addCookies(session);
  const page = await ctx.newPage();
  let pageRequests = 0;
  page.on("request", (req) => { if (new URL(req.url()).pathname.startsWith("/web/crew/")) pageRequests++; });
  const snapshot = async () => {
    const modes = await page.evaluate(() => {
      const controller = navigator.serviceWorker?.controller;
      if (!controller) return {};
      return new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => reject(new Error("no worker counter reply")), 5000);
        channel.port1.onmessage = ({ data }) => { clearTimeout(timer); channel.port1.close(); resolve(data); };
        controller.postMessage("crew-probe", [channel.port2]);
      });
    });
    return { page: pageRequests, wire: wire.length, worker: sum(modes), modes };
  };
  const report = { engine, serviceWorkers };
  const delta = (a, b) => ({
    wire: b.wire - a.wire, worker: b.worker - a.worker, page: b.page - a.page,
    wire200: wire.slice(a.wire, b.wire).filter(({ status }) => status === 200).length,
    wire304: wire.slice(a.wire, b.wire).filter(({ status }) => status === 304).length,
    bytes: wire.slice(a.wire, b.wire).reduce((total, row) => total + row.bytes, 0),
    workerModes: Object.fromEntries(Object.entries(b.modes).flatMap(([key, value]) => {
      const n = value - (a.modes[key] ?? 0);
      return n ? [[key, n]] : [];
    })),
  });
  async function screen(name, selector, count, frames = false) {
    await page.locator(selector).first().waitFor();
    await wait(1000);
    const before = await snapshot();
    const clip = frames ? await page.locator(selector).first().boundingBox() : null;
    const shot = () => page.screenshot({ clip });
    const still = frames ? await shot() : null;
    let same = 0;
    let replaced = 0;
    for (let i = 0; i < count; i++) {
      replaced += await page.evaluate(async (selector) => {
        const { store } = await import("/web/state.ts");
        const old = document.querySelector(selector);
        store.set({ bots: [...store.get().bots] });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return Number(Boolean(old && old !== document.querySelector(selector)));
      }, selector);
      if (frames && i < 20 && still.equals(await shot())) same++;
    }
    await wait(1000);
    assert.equal(replaced, count, `${name}: target did not redraw every time`);
    report[name] = { redraws: replaced, ...delta(before, await snapshot()), ...(frames ? { sameFrame: same, sampled: Math.min(20, count) } : {}) };
  }
  try {
    wire = [];
    await page.goto(base + (session.length ? "/" : pairingLink));
    await page.locator(home).first().waitFor();
    if (!session.length) session = await ctx.cookies();
    if (serviceWorkers === "allow") {
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15000 });
      // Measure both first load and a newly opened, already controlled document.
      await page.reload();
      await page.locator(home).first().waitFor();
    }
    await wait(1000);
    report.load = await snapshot();
    report.loadWireModes = Object.fromEntries([...new Set(wire.map(({ mode }) => mode))].map((mode) => [mode, wire.filter((r) => r.mode === mode).length]));
    await screen("home", home, redraws, true);

    if (process.env.PEERS_CREW_ACTIVITY !== "0") {
      await page.evaluate(() => {
        let draws = 0;
        window.crewDrawCount = () => draws;
        new MutationObserver((records) => {
          draws += records.flatMap((record) => [...record.addedNodes])
            .filter((node) => node instanceof HTMLElement && node.matches(".home-head")).length;
        }).observe(document.querySelector(".home-v2 .home-inner"), { childList: true });
      });
      const before = await snapshot();
      const start = Date.now();
      for (let i = 0; i < 10; i++) {
        await wait(Math.max(0, start + i * 6000 - Date.now()));
        await page.evaluate(async (i) => {
          const { store, sendNewMessage } = await import("/web/state.ts");
          const vaultBot = store.get().bots.find((bot) => bot.kind === "vault");
          await sendNewMessage(vaultBot.id, `Crew probe turn ${i + 1}`);
        }, i);
      }
      await wait(Math.max(0, start + 60_000 - Date.now()));
      report.activeMinute = { redraws: await page.evaluate(() => window.crewDrawCount()), ...delta(before, await snapshot()) };
    }

    await page.locator(".tabbar button").getByText("Team").click();
    await screen("team", "#app[data-tab=agents] .agent-row .crew-fig", 20);
    await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const { openAgentChat } = await import("/web/ui/today.ts");
      openAgentChat(store.get().bots.find((bot) => bot.kind === "vault").id);
    });
    await screen("conversation", "#app[data-screen=chat] .bot-head .crew-fig", 20);
    console.log(JSON.stringify(report));
  } finally {
    await ctx.close();
  }
}

let session = [];
try {
  for (let i = 0; i < 150 && !pairingLink && server.exitCode === null; i++) await wait(100);
  assert.ok(pairingLink, "demo did not start");
  proxy.listen(port + 1, "127.0.0.1");
  await once(proxy, "listening");
  for (const engine of ["webkit", "chromium"]) {
    const browser = await pw[engine].launch();
    try {
      for (const mode of ["block", "allow"]) await run(browser, engine, mode);
      for (const serviceWorkers of ["block", "allow"]) {
        const ctx = await browser.newContext({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2, serviceWorkers });
        try {
          await ctx.addCookies(session);
          const page = await ctx.newPage();
          await page.goto(base);
          if (serviceWorkers === "allow") {
            await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15000 });
          }
          for (const [form, width, selector] of [
            ["narrow", 1120, ".ar-crew .crew-fig"], ["wide", 1440, ".panel-pinned .agent-row .crew-fig"],
          ]) {
            await page.setViewportSize({ width, height: 900 });
            if (form === "wide") await page.locator(".side-switch button").getByText("Agents").click();
            await page.locator(selector).first().waitFor();
            await wait(1000);
            const before = wire.length;
            const counts = await page.evaluate(async (selector) => {
              const { store } = await import("/web/state.ts");
              const read = async () => {
                const controller = navigator.serviceWorker?.controller;
                if (!controller) return {};
                const channel = new MessageChannel();
                return new Promise((resolve) => {
                  channel.port1.onmessage = ({ data }) => { channel.port1.close(); resolve(data); };
                  controller.postMessage("crew-probe", [channel.port2]);
                });
              };
              const first = await read();
              let replaced = 0;
              for (let i = 0; i < 20; i++) {
                const old = document.querySelector(selector);
                store.set({ bots: store.get().bots.map((bot) => ({ ...bot, color: i % 2 ? "teal" : "slate" })) });
                await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                replaced += Number(Boolean(old && old !== document.querySelector(selector)));
              }
              await new Promise((resolve) => setTimeout(resolve, 1000));
              return { replaced, first, last: await read() };
            }, selector);
            assert.equal(counts.replaced, 20, `${form}: target did not redraw every time`);
            console.log(JSON.stringify({ engine, serviceWorkers, form, redraws: counts.replaced, wire: wire.length - before, worker: sum(counts.last) - sum(counts.first) }));
          }
        } finally { await ctx.close(); }
      }
    } finally { await browser.close(); }
  }
} finally {
  proxy.closeAllConnections();
  proxy.close();
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  rmSync(work, { force: true, recursive: true });
}
