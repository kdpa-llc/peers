// Opt in with NODE_OPTIONS=--import=/absolute/path/to/this/file and
// PEERS_NAV_TRACE=/absolute/path/to/trace.jsonl. Use a distinct PEERS_TEST_PORT
// for each journey. Without PEERS_NAV_TRACE, only the companion test ports move.
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import { Server as NetServer } from "node:net";
import { loadavg } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";

const port = Number(process.env.PEERS_TEST_PORT);
const trace = process.env.PEERS_NAV_TRACE;
if (!Number.isInteger(port) || port < 24500 || port > 24895) {
  throw new Error("Set PEERS_TEST_PORT to this journey's reserved port (24500–24895)");
}

// App-server fixtures also ask the OS for a port. Keep those in the same lane.
const listen = NetServer.prototype.listen;
const netEmit = NetServer.prototype.emit;
const ephemeral = Symbol("ephemeral test port");
const first = port + 4;
const count = Math.min(21, 24901 - first);
let offset = process.pid % count;
function nextPort() {
  for (let i = 0; i < count; i++) {
    const number = first + offset;
    offset = (offset + 1) % count;
    if (!process.env.PEERS_NAV_PORT_LEASES) return number;
    const lease = join(process.env.PEERS_NAV_PORT_LEASES, String(number));
    try {
      writeFileSync(lease, String(process.pid), { flag: "wx" });
      process.once("exit", () => { try { unlinkSync(lease); } catch {} });
      return number;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("Navigation probe ran out of app-server ports");
}
NetServer.prototype.listen = function (number, ...args) {
  if (number !== 0) return listen.call(this, number, ...args);
  this[ephemeral] = { args: typeof args.at(-1) === "function" ? args.slice(0, -1) : args, retries: 0 };
  return listen.call(this, nextPort(), ...args);
};
NetServer.prototype.emit = function (event, ...args) {
  const attempt = this[ephemeral];
  if (event === "listening") delete this[ephemeral];
  if (event === "error" && attempt && args[0]?.code === "EADDRINUSE" && ++attempt.retries < count) {
    listen.call(this, nextPort(), ...attempt.args);
    return true;
  }
  return netEmit.call(this, event, ...args);
};

function report(event, fields = {}) {
  appendFileSync(trace, JSON.stringify({ event, at: Date.now(), ...fields }) + "\n");
}

function counts(values, key) {
  const result = Object.create(null);
  for (const value of values) {
    const name = key(value);
    result[name] = (result[name] ?? 0) + 1;
  }
  return result;
}

const phoneAgent = (agent) => agent?.includes("Mobile/15E148 Safari/");
const crewPath = (path) => path.startsWith("/web/crew/");

if (trace) {
  // Install only on the fixture's primary listening server.
  const emit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (event, ...args) {
    if (event === "listening" && this.address()?.port === port) observeServer(this);
    return emit.call(this, event, ...args);
  };
}

function observeServer(server) {
  const sockets = new Map();
  const active = new Map();
  const documents = new WeakMap();
  const loop = monitorEventLoopDelay({ resolution: 20 });
  let requests = 0;
  let crew = 0;
  let phoneCrew = 0;
  let accepted = 0;
  loop.enable();

  server.prependListener("connection", (socket) => {
    const peer = socket.remotePort;
    const connection = { peer, at: Date.now(), requests: 0 };
    accepted++;
    sockets.set(socket, connection);
    socket.once("data", () => { connection.firstReadAt = Date.now(); });
    socket.once("close", () => sockets.delete(socket));

    // Node sets _httpMessage to the response owning the HTTP/1 socket. Record
    // the first write to that socket, rather than the earlier header preparation.
    const write = socket.write;
    socket.write = function (...args) {
      const response = this._httpMessage;
      const document = documents.get(response);
      if (document) {
        documents.delete(response);
        report("server document first write", { ...document, status: response.statusCode, writeQueueBytes: this.writableLength });
      }
      return write.apply(this, args);
    };
  });

  server.prependListener("request", (request, response) => {
    const path = request.url.split("?", 1)[0];
    const phone = phoneAgent(request.headers["user-agent"]) === true;
    const connection = sockets.get(request.socket);
    if (connection) connection.requests++;
    const entry = { id: ++requests, path, phone, peer: request.socket.remotePort, receivedAt: Date.now() };
    if (crewPath(path)) {
      crew++;
      if (phone) phoneCrew++;
    }
    active.set(response, entry);
    const document = path === "/";
    const stream = path === "/api/events";
    if (document || stream) report("server request", { ...entry, acceptedAt: connection?.at, firstReadAt: connection?.firstReadAt });
    if (document) documents.set(response, entry);
    response.once("close", () => {
      active.delete(response);
      if (document || stream) report("server response close", { ...entry, finished: response.writableFinished });
    });
  });

  const samples = setInterval(() => {
    const pending = [...active.values()];
    const phone = pending.filter((request) => request.phone);
    report("server sample", {
      requests, crew, phoneCrew, accepted, sockets: sockets.size,
      awaitingRequest: [...sockets.values()].filter((socket) => socket.requests === 0),
      active: counts(pending, (request) => request.path),
      phoneActive: counts(phone, (request) => request.path),
      phoneRequests: phone.map(({ id, peer, path }) => ({ id, peer, path })),
      loopMaxMs: Number.isFinite(loop.max) ? Math.round(loop.max / 1e6) : null,
    });
    loop.reset();
  }, 1000).unref();
  server.once("close", () => {
    clearInterval(samples);
    loop.disable();
  });
}

const browser = Symbol.for("peers.phone-navigation-probe");
const contexts = new WeakMap();
let navigating = false;

function observeContext(context) {
  const pending = new Map();
  const stats = { pending, requests: 0, crew: 0, failed: 0, crewFailed: 0 };
  contexts.set(context, stats);
  context.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    pending.set(request, path);
    stats.requests++;
    if (crewPath(path)) stats.crew++;
    if (navigating && request.isNavigationRequest() && path === "/") report("browser document request");
  });
  context.on("response", (response) => {
    if (navigating && response.request().isNavigationRequest() && new URL(response.url()).pathname === "/") {
      report("browser document response", { status: response.status() });
    }
  });
  context.on("requestfinished", (request) => pending.delete(request));
  context.on("requestfailed", (request) => {
    if (pending.has(request)) {
      stats.failed++;
      if (crewPath(pending.get(request))) stats.crewFailed++;
      pending.delete(request);
    }
    if (navigating && request.isNavigationRequest() && new URL(request.url()).pathname === "/") {
      report("browser document request failed", { reason: request.failure()?.errorText });
    }
  });
}

function reportContext(event, context) {
  const { pending, ...stats } = contexts.get(context);
  report(event, { ...stats, pending: counts(pending.values(), (path) => path) });
}

function sampleTcp() {
  // Passive socket sample. Keep addresses, queue sizes and states for the fixture port.
  execFile("/usr/sbin/lsof", ["-nP", "-iTCP:" + port, "-Tqs", "-F", "pcfnT"], { timeout: 2000 },
    (error, stdout) => report("tcp sample", error ? { code: String(error.code) } : { rows: stdout.trim().split("\n") }));
}

async function checkServerAfterTimeout() {
  const started = Date.now();
  await new Promise((done) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/", agent: false, timeout: 1200 }, (response) => {
      report("independent HTTP response after timeout", { elapsedMs: Date.now() - started, status: response.statusCode });
      response.destroy();
      done();
    });
    request.on("timeout", () => request.destroy(new Error("deadline")));
    request.on("error", (error) => {
      report("independent HTTP request failed after timeout", { elapsedMs: Date.now() - started, reason: error.code ?? error.message });
      done();
    });
  });
}

if (trace) {
  globalThis[browser] = {
    observeContext,
    reportContext,
    report,
    protocol(event, url) {
      if (navigating && new URL(url).pathname === "/") report(event);
    },
    async goto(page, url, context) {
      const commit = (frame) => {
        if (frame === page.mainFrame()) report("browser frame committed");
      };
      page.on("framenavigated", commit);
      const sampling = setInterval(() => {
        reportContext("browser sample", context);
        sampleTcp();
      }, 5000).unref();
      navigating = true;
      report("goto start", { path: new URL(url).pathname, load: loadavg()[0] });
      try {
        const response = await page.goto(url, { waitUntil: "commit" });
        report("goto returned", { status: response?.status() });
      } catch (error) {
        reportContext("goto failed", context);
        sampleTcp();
        await checkServerAfterTimeout();
        throw error;
      } finally {
        navigating = false;
        clearInterval(sampling);
        page.off("framenavigated", commit);
      }
    },
  };
}

function replaceOnce(source, before, after) {
  if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
    throw new Error("Unable to attach navigation probe at " + before);
  }
  return source.replace(before, after);
}

registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  const transform = (edit) => ({ ...result, source: edit(result.source?.toString() ?? readFileSync(new URL(url), "utf8")) });
  if (url.endsWith("/scripts/e2e-comments.mjs")) {
    return transform((source) => replaceOnce(source, "8200 + (start + i) % 301", String(port + 2)));
  }
  if (url.endsWith("/scripts/morning-brief-check.mjs")) {
    return transform((source) => replaceOnce(source, "const first = 10600;", "const first = " + (port + 3) + ";")
      .replace("const count = 301;", "const count = 1;"));
  }
  if (!trace) return result;
  if (url.endsWith("/playwright-core/lib/coreBundle.js")) {
    return transform((source) => {
      const send = 'const result2 = await this._pageProxySession.connection.browserSession.send("Playwright.navigate", { url: url3, pageProxyId, frameId: frame._id, referrer });';
      const probe = 'globalThis[Symbol.for("peers.phone-navigation-probe")]?.protocol';
      return replaceOnce(source, send, `${probe}("WebKit protocol navigate sent", url3); ${send} ${probe}("WebKit protocol navigate replied", url3);`);
    });
  }
  if (!url.endsWith("/scripts/e2e.mjs")) return result;
  return transform((source) => {
    const anchor = "async function reopenPhoneForSearch(phone, mobile) {";
    const start = source.indexOf(anchor);
    const end = source.indexOf("async function checkPhoneSearch", start);
    if (start < 0 || end < 0) throw new Error("Unable to find phone search reopen");
    const observe = 'const navProbe = globalThis[Symbol.for("peers.phone-navigation-probe")];';
    const contextStart = source.indexOf("function newPhoneContext(storageState) {");
    const contextFactory = source.slice(contextStart, start)
      .replace("function newPhoneContext", "async function newPhoneContext")
      .replace("return webkit.newContext({", "const context = await webkit.newContext({")
      .replace("  });\n}", "  });\n  navProbe.observeContext(context);\n  return context;\n}");
    const body = source.slice(start, end)
      .replace("  const url = mobile.url();", '  navProbe.reportContext("reopen start", phone);\n  const url = mobile.url();')
      .replace("  await phone.close();", '  navProbe.reportContext("old context close start", phone);\n  await phone.close();\n  navProbe.reportContext("old context close returned", phone);')
      .replace("  const context = await newPhoneContext(storageState);", '  const context = await newPhoneContext(storageState);\n  navProbe.report("fresh context created");')
      .replace('  await page.goto(url, { waitUntil: "commit" });', '  await navProbe.goto(page, url, context);')
      .replace("  return { phone: context, mobile: page };", '  navProbe.report("tab bar ready");\n  return { phone: context, mobile: page };');
    if (!contextFactory.includes("navProbe.observeContext(context)") || !body.includes("navProbe.goto(page, url, context)")) {
      throw new Error("Unable to attach probe at the phone contexts");
    }
    return source.slice(0, contextStart) + observe + "\n" + contextFactory + body + source.slice(end);
  });
}});
