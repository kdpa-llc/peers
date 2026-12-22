/** Contract 34. Check the shipping TLS proxy with a disposable certificate
 * and a recording Unix socket. No provider, Peers account, or real DNS. */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { createServer as tcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (process.getuid?.() === 0) throw Error("Run the edge check as an unprivileged user.");
const cwd = mkdtempSync(join(tmpdir(), "peers-tls-"));
const socket = join(cwd, "edge.sock");
const host = "relay.example.test";
const env = { HOME: cwd, PATH: process.env.PATH };
const received = [];
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const bytes of req) chunks.push(bytes);
  received.push({ headers: req.headers, method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
  res.writeHead(200, { "cache-control": "no-store" });
  res.end("ok");
});
const reserve = tcp();
let nginx, stopped;
try {
  await new Promise((ok, fail) => reserve.once("error", fail).listen(0, "127.0.0.1", ok));
  const port = reserve.address().port;
  const cert = join(cwd, "tls.pem");
  const key = join(cwd, "tls.key");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=" + host, "-addext", "subjectAltName=DNS:" + host,
    "-out", cert, "-keyout", key], { cwd, env, stdio: "ignore", timeout: 15_000 });
  const ca = readFileSync(cert);
  const sample = readFileSync(new URL("../docs/assistant-edge.conf", import.meta.url), "utf8");
  assert.equal(sample.match(/\blisten\b/g)?.length, 2);
  assert.equal(sample.match(/listen 443 ssl/g)?.length, 2);
  const local = sample.replaceAll("listen 443 ssl", "listen 127.0.0.1:" + port + " ssl")
    .replace("/etc/peers/tls/fullchain.pem", cert).replace("/etc/peers/tls/privkey.pem", key)
    .replace("/run/peers-edge/edge.sock", socket);
  writeFileSync(join(cwd, "nginx.conf"), `
    daemon off;
    worker_processes 1;
    pid nginx.pid;
    error_log stderr warn;
    events { worker_connections 128; }
    http {
      access_log off;
      client_body_temp_path body;
      proxy_temp_path proxy;
      fastcgi_temp_path fastcgi;
      uwsgi_temp_path uwsgi;
      scgi_temp_path scgi;
      ${local}
    }
  `);
  const args = ["-p", cwd + "/", "-c", "nginx.conf", "-e", "stderr"];
  execFileSync("nginx", ["-t", ...args], { cwd, env, stdio: "inherit", timeout: 10_000 });
  await new Promise((ok, fail) => upstream.once("error", fail).listen(socket, ok));
  await new Promise(ok => reserve.close(ok));
  nginx = spawn("nginx", args, { env, cwd, stdio: ["ignore", "ignore", "inherit"] });
  stopped = once(nginx, "close");
  async function send(path, { method = "GET", headers = {}, body, servername = host } = {}) {
    return new Promise((ok, fail) => {
      const req = request({ hostname: "127.0.0.1", port, path, method, servername, ca, agent: false,
        headers: { host, ...headers }, signal: AbortSignal.timeout(5000) }, res => {
        res.resume();
        res.on("end", () => ok(res));
        res.on("error", fail);
      });
      req.on("error", fail);
      req.end(body);
    });
  }
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const meta = await send("/.well-known/oauth-protected-resource/mcp");
      assert.equal(meta.statusCode, 200);
      assert.equal(meta.headers["cache-control"], "no-store");
      assert.ok(meta.headers["strict-transport-security"]);
      break;
    } catch (err) {
      if (err.code !== "ECONNREFUSED" || Date.now() >= deadline || nginx.exitCode !== null) throw err;
      await delay(50);
    }
  }
  for (const path of ["/", "/api/state", "/api/pair", "/api/connections", "/api/file", "/register", "/apps/"]) {
    assert.equal((await send(path)).statusCode, 404);
  }
  await assert.rejects(send("/mcp", { servername: "wrong.example.test" }), /alert|handshake/i);
  assert.equal((await send("/mcp", { headers: { host: "wrong.example.test" } })).statusCode, 421);
  assert.equal(received.length, 1);
  const consent = "__Host-peers-consent=" + "x".repeat(43);
  const extra = { cookie: "unrelated=a; " + consent + "; other=b",
    "x-forwarded-for": "192.0.2.1", "x-peers-edge-address": "198.51.100.2", "x-peers": "1" };
  const form = "choice=cancel";
  assert.equal((await send("/authorize", { method: "POST", headers: { ...extra,
    origin: "https://" + host, "content-type": "application/x-www-form-urlencoded" }, body: form })).statusCode, 200);
  assert.equal(received.at(-1).headers.cookie, consent);
  assert.equal(received.at(-1).headers.origin, "https://" + host);
  assert.equal(received.at(-1).body, form);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal((await send("/mcp", { method: "POST", headers: { ...extra,
    "content-type": "application/json", "mcp-method": "tools/list" }, body })).statusCode, 200);
  const mcp = received.at(-1);
  assert.equal(mcp.body, body);
  assert.equal(mcp.headers.cookie, undefined);
  assert.equal(mcp.headers["mcp-method"], "tools/list");
  assert.equal(mcp.headers["x-peers-edge-address"], "127.0.0.1");
  assert.equal(mcp.headers["x-forwarded-for"], undefined);
  assert.equal(mcp.headers["x-peers"], undefined);
  assert.equal(received.length, 3);
  console.log("PASS isolated TLS edge, dedicated hostname, route limits, cookie isolation and source address");
} finally {
  if (nginx) {
    nginx.kill("SIGTERM");
    const limit = setTimeout(() => nginx.kill("SIGKILL"), 5000);
    try { await stopped; } finally { clearTimeout(limit); }
  }
  if (reserve.listening) reserve.close();
  upstream.closeAllConnections();
  if (upstream.listening) await new Promise(ok => upstream.close(ok));
  rmSync(cwd, { recursive: true, force: true });
}
