/**
 * Isolated, paired 393 × 852 trial over a loopback-only, shared-rate relay.
 * Copy this and rooms-fixture.mjs to the frozen source for --legacy. The same script
 * runs against either checkout, without real T3, an account or a person's notes.
 * Set PEERS_PLAYWRIGHT and PEERS_ROOMS_REPORT. --samples 1 --quick skips the shift window.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, playwright } from "./rooms-fixture.mjs";

const flags = process.argv.slice(2);
const flag = (name, fallback) => flags.includes(name) ? flags[flags.indexOf(name) + 1] : fallback;
const legacy = flags.includes("--legacy");
const count = Number(flag("--samples", 5));
const quick = flags.includes("--quick");
const report = process.env.PEERS_ROOMS_REPORT;
assert.ok(report && count > 0 && count <= 20 && Number.isInteger(count));
const config = { width: 393, height: 852, cpu: 4, byteRate: 1_250_000, eachWay: 40, samples: count,
  variant: legacy ? "legacy" : flag("--rooms", "all"), shiftSeconds: quick ? 0 : 20 };
const browser = await playwright().chromium.launch();
const data = { config, browser: browser.version(), samples: [] };
const frame = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
const goal = "Move QA to Tue 9 Mar";
const ms = () => Math.round(performance.now());

// All responses share a single queue at 10 Mbit/s. One chunk per active response
// per pass prevents the largest module from blocking every other connection.
async function relay(origin) {
  let queue = [];
  let due = performance.now(), scheduled = false;
  let requests = [], active = 0, touched = ms(), zero = ms();
  const clients = new Set();
  const target = new URL(origin);
  const pump = () => {
    scheduled = false;
    const row = queue.shift();
    if (!row) return;
    if (!row.res.destroyed) {
      const part = row.bytes.subarray(0, 12_500);
      due = Math.max(performance.now(), due) + part.length * 1000 / config.byteRate;
      row.bytes = row.bytes.subarray(part.length);
      if (row.bytes.length) { row.res.write(part); queue.push(row); }
      else row.res.end(part);
    }
    if (queue.length || due > performance.now()) {
      scheduled = true;
      setTimeout(pump, Math.max(0, due - performance.now()));
    }
  };
  const server = createServer((incoming, res) => {
    const path = new URL(incoming.url, origin).pathname;
    const sse = path === "/api/events";
    // No query, credential, file contents, ids or pairing codes in the output.
    const row = { path: path.replace(/\/(threads|bots)\/[^/]+/g, "/$1/*"), start: ms() - zero, status: 0, bytes: 0 };
    requests.push(row);
    if (!sse) active++;
    let finished = false;
    const done = (cancel = false) => {
      if (finished) return;
      finished = true;
      if (cancel) row.cancelled = true;
      row.end = ms() - zero;
      if (!sse) { active--; touched = ms(); }
    };
    res.on("finish", () => done());
    res.on("close", () => done(!res.writableFinished && !sse));
    const headers = { ...incoming.headers, host: target.host };
    if (headers.origin) headers.origin = origin;
    const chunks = [];
    incoming.on("data", (c) => chunks.push(c));
    incoming.on("end", () => setTimeout(() => {
      if (res.destroyed) return;
      // The fixture server is the only target: the path never becomes part of a URL.
      const req = request({ host: target.hostname, port: target.port, path: incoming.url, method: incoming.method, headers }, (out) => {
        row.status = out.statusCode;
        const response = { ...out.headers };
        delete response.connection;
        delete response["keep-alive"];
        delete response["transfer-encoding"];
        if (sse) {
          res.writeHead(row.status, response);
          res.flushHeaders();
          res.once("close", () => out.destroy());
          out.on("data", (bytes) => setTimeout(() => { if (!res.destroyed) res.write(bytes); }, 2 * config.eachWay));
          out.on("end", () => res.end());
          return;
        }
        const parts = [];
        out.on("data", (c) => parts.push(c));
        out.on("end", () => setTimeout(() => {
          if (res.destroyed) return;
          const bytes = Buffer.concat(parts);
          res.writeHead(row.status, response);
          row.startBody = ms() - zero;
          row.bytes = bytes.length + Buffer.byteLength(res._header ?? "");
          queue.push({ res, bytes });
          if (!scheduled) pump();
        }, config.eachWay));
      });
      clients.add(req);
      req.on("close", () => clients.delete(req));
      req.on("error", () => res.destroy());
      req.end(Buffer.concat(chunks));
    }, config.eachWay));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    reset() { requests = []; zero = touched = ms(); },
    async quiet() {
      const until = ms() + 15_000;
      while (active || ms() - touched < 400) {
        if (ms() > until) throw Error("Home failed to settle");
        await delay(75);
      }
      const sizes = (rows) => rows.reduce((sum, r) => sum + r.bytes, 0);
      return { count: requests.length, bytes: sizes(requests), cancelled: requests.filter((r) => r.cancelled).length,
        pictures: sizes(requests.filter((r) => /\.(png|webp|avif|jpg|svg)$/.test(r.path))),
        reads: requests.filter((r) => /^\/api\/(state|today)$/.test(r.path)), requests: requests.slice() };
    },
    async close() {
      for (const req of clients) req.destroy();
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    },
  };
}

function measureHome() {
  // Installed before navigation so Playwright polling time isn't charged to the product.
  window.__shifts = [];
  new PerformanceObserver((records) => {
    for (const e of records.getEntries()) if (!e.hadRecentInput) window.__shifts.push([Math.round(e.startTime), e.value]);
  }).observe({ type: "layout-shift", buffered: true });
  const needle = "[data-focus$=':ans:0'], .room-choice";
  const good = () => {
    const answer = [...document.querySelectorAll(needle)].find((el) =>
      el.textContent.trim() === "Move QA to Tue 9 Mar" && el.getClientRects().length);
    if (!answer || answer.disabled || answer.closest("[inert], .choices-resting")) return null;
    const box = answer.getBoundingClientRect();
    return answer.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) ? answer : null;
  };
  let first, ticks = 0;
  const probe = () => {
    const current = good();
    if (!current || current !== first) { first = current; ticks = 0; }
    else if (++ticks === 2) { window.__ready = Math.round(performance.now()); return; }
    requestAnimationFrame(probe);
  };
  requestAnimationFrame(probe);
  addEventListener("click", (e) => {
    if (e.target.closest(".req-copy,.room-caption")) window.__open = performance.now();
    if (e.target.closest(needle)) {
      window.__pick = performance.now();
      const button = e.target.closest(needle);
      // Register on the button after its own handler. The original two-frame
      // sample includes arbitrary vsync alignment. Record the event work and
      // verify that the first frame already has an observable pending state.
      button.addEventListener("click", () => {
        window.__handler = performance.now() - window.__pick;
      }, { once: true });
      requestAnimationFrame(() => {
        window.__first = performance.now() - window.__pick;
        window.__pending = Boolean(document.querySelector("[data-ask-choice][aria-busy=true]"));
        requestAnimationFrame(() => { window.__paint = performance.now() - window.__pick; });
      });
    }
  }, true);
}

async function run(warm, index) {
  const fx = await fixture({ context: false });
  const r = await relay(fx.origin);
  const ctx = await browser.newContext({ viewport: { width: config.width, height: config.height }, hasTouch: true,
    isMobile: true, deviceScaleFactor: 2, timezoneId: "America/Los_Angeles", serviceWorkers: warm ? "allow" : "block" });
  const sample = { cache: warm ? "worker" : "cold", index };
  try {
    const p = await ctx.newPage();
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    p.setDefaultTimeout(15_000);
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: config.cpu });
    await p.addInitScript(measureHome);
    const paired = await ctx.request.post(fx.origin + "/api/pair", {
      headers: { "X-Peers": "1" }, data: { code: fx.server.createPairingCode(), name: "Speed test" },
    });
    assert.equal(paired.status(), 200);
    const url = r.url + (legacy ? "/" : "/?rooms=" + config.variant) + "#/today";
    if (warm) {
      await p.goto(url, { waitUntil: "domcontentloaded" });
      await p.waitForFunction(() => !!navigator.serviceWorker.controller && !!window.__ready);
      await r.quiet();
    }
    r.reset();
    if (warm) await p.reload({ waitUntil: "domcontentloaded" });
    else await p.goto(url, { waitUntil: "domcontentloaded" });
    try { await p.waitForFunction(() => !!window.__ready); }
    catch (err) {
      console.error("Answer unavailable", await p.evaluate(() => ({
        text: document.querySelector("h1")?.textContent, buttons: [...document.querySelectorAll(".today button")].slice(0, 9).map((b) => b.textContent.slice(0,40)),
        stage: document.documentElement.dataset.peersBootStage, classes: document.querySelector(".today")?.className,
      })), errors);
      throw err;
    }
    Object.assign(sample, await p.evaluate(() => ({
      home: window.__ready, worker: Boolean(navigator.serviceWorker?.controller),
      dom: Math.round(performance.getEntriesByType("navigation")[0].domContentLoadedEventEnd),
      js: Math.round(performance.getEntriesByType("resource").filter((e) => /[.](js|ts)$/.test(e.name))
        .reduce((sum, e) => sum + e.decodedBodySize, 0)),
    })));
    assert.equal(sample.worker, warm);
    sample.network = await r.quiet();
    await p.locator(legacy ? ".req-row.question .req-copy" : ".room-caption").first().tap();
    await p.waitForFunction(() => {
      const body = document.querySelector(".bot-pane");
      const input = body?.querySelector(".composer textarea");
      return input?.getClientRects().length && body.querySelector(".quick-replies button")?.getClientRects().length
        && body.textContent.includes("Move QA to Tue 9 Mar") && !body.closest("[inert]")
        && body.getBoundingClientRect().width > 200;
    });
    sample.chat = await p.evaluate(async () => {
      const pane = document.querySelector(".bot-pane");
      await new Promise(requestAnimationFrame);
      const motion = pane.getAnimations({ subtree: true }).filter((a) =>
        a.playState === "running" && Number.isFinite(a.effect.getComputedTiming().endTime));
      await Promise.race([Promise.allSettled(motion.map((a) => a.finished)),
        new Promise((_, fail) => setTimeout(() => fail(Error("chat motion stalled")), 5000))]);
      let prev, ticks = 0;
      while (ticks < 2) {
        await new Promise(requestAnimationFrame);
        const box = pane.getBoundingClientRect();
        const reply = pane.querySelector(".quick-replies button")?.getBoundingClientRect();
        const key = [box.x, box.y, box.width, box.height, reply?.top, reply?.left].join(",");
        ticks = key === prev ? ticks + 1 : 0;
        if (performance.now() - window.__open > 8000) throw Error("Chat never settled");
        prev = key;
      }
      return Math.round(performance.now() - window.__open);
    });
    assert.ok(Number.isFinite(sample.chat));
    if (!quick && !warm) {
      const start = await p.evaluate(() => performance.now());
      const begin = ms();
      const ask = fx.app.conversations.openAsks()[0];
      for (let i = 1; i <= 5; i++) {
        await delay(Math.max(0, begin + i * 3500 - ms()));
        fx.app.bus.publish("thread.updated", { bot_id: ask.bot_id, thread_id: ask.thread_id });
      }
      await delay(Math.max(0, begin + 20_000 - ms()));
      sample.shifts = await p.evaluate((t) => window.__shifts.filter(([at]) => at >= t && at < t + 20_000), start);
      sample.shift = sample.shifts.reduce((n, [, value]) => n + value, 0);
    }
    await p.locator(".bot-pane [aria-label='Back']:visible").first().tap();
    await p.getByRole("button", { name: goal, exact: true }).first().waitFor();
    await p.waitForFunction(() => !!document.querySelector(".home-v2:not(.choices-resting)"));
    await p.evaluate(frame);
    let posts = 0;
    p.on("request", (req) => { if (req.method() === "POST" && req.url().endsWith("/messages")) posts++; });
    const sent = p.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith("/messages"));
    await p.getByRole("button", { name: goal, exact: true }).first().tap();
    assert.equal((await sent).status(), 200);
    await p.waitForFunction(() => Boolean(window.__paint));
    Object.assign(sample, await p.evaluate(() => ({
      inputPaint: Math.round(window.__paint),
      clickWork: Number(window.__handler?.toFixed(1)),
      firstFrame: Number(window.__first.toFixed(1)),
      frameInterval: Number((window.__paint - window.__first).toFixed(1)),
      pending: window.__pending,
    })));
    assert.ok(Number.isFinite(sample.clickWork));
    assert.ok(sample.pending, "the first frame must expose the pending choice");
    sample.accepted = posts;
    assert.equal(posts, 1);
    assert.deepEqual(errors, []);
    console.log(index, sample.cache, "answer", sample.home, "chat", sample.chat, "input", sample.inputPaint, "ms",
      sample.network.count, "requests", sample.network.bytes, "bytes", sample.network.pictures, "picture bytes", "shift", sample.shift ?? "n/a");
    data.samples.push(sample);
    writeFileSync(report, JSON.stringify(data, null, 2) + "\n");
  } finally {
    await ctx.close();
    await r.close();
    await fx.close();
  }
}

try {
  for (let i = 0; i < count; i++) {
    await run(false, i + 1);
    await run(true, i + 1);
  }
} finally { await browser.close(); }
