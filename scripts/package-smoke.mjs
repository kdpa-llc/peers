import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rewriteDeclarationText } from "./fix-declaration-imports.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

const declarationFixture = [
  'export { One } from "./one.ts";',
  'import "./side-effect.ts";',
  'type Lazy = typeof import("./lazy.ts");',
  'type Required = typeof require("./required.ts");',
  'export type { Declaration } from "./declaration.d.ts";',
].join("\n");
const rewrittenFixture = rewriteDeclarationText(declarationFixture, "package smoke fixture");
for (const specifier of ["one.js", "side-effect.js", "lazy.js", "required.js"]) {
  assert.match(rewrittenFixture, new RegExp(specifier.replace(".", "\\.")));
}
assert.match(rewrittenFixture, /declaration\.d\.ts/);
assert.doesNotMatch(rewrittenFixture, /declaration\.d\.js/);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${result.status}\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

function packResult(output) {
  // npm 10 prints an array of results; npm 12 prints an object keyed by package name.
  const first = Math.min(...["[", "{"].map((c) => output.indexOf(c)).filter((i) => i >= 0));
  const parsed = JSON.parse(output.slice(first));
  const results = Array.isArray(parsed) ? parsed : Object.values(parsed);
  assert.equal(results.length, 1, "npm pack should create exactly one tarball");
  return results[0];
}

const temporaryRoot = await mkdtemp(join(tmpdir(), "peers-package-smoke-"));
const cache = join(temporaryRoot, "npm-cache");
const installRoot = join(temporaryRoot, "consumer");

try {
  const packed = packResult(run(npm, [
    "pack", "--json", "--pack-destination", temporaryRoot, "--cache", cache,
  ], { cwd: root }));

  const paths = new Set(packed.files.map(({ path }) => path));
  for (const expected of [
    "bin/peers.js",
    "dist/cli/main.js",
    "dist/vault/server.js",
    "dist/vault/assistant-relay.js",
    "dist/vault/assistant-ipc.js",
    "docs/ASSISTANTS.md",
    "docs/assistant-edge.conf",
    "docs/specs/assistant-access.schema.json",
    "docs/specs/assistant-bridge.schema.json",
    "docs/specs/assistant-networks.schema.json",
    "docs/specs/assistant-tools.schema.json",
    "dist/vault/markdown.js",
    "dist/vault/org.js",
    "dist/web/index.html",
    "dist/web/client.js",
    "dist/web/style.css",
    "dist/web/client.js.br",
    "dist/web/style.css.br",
    "web/boot-state.js",
    "dist/web/crew/cube-needs.webp",
    "web/index.html",
    "web/app.ts",
    "web/ui/rail.ts",
    "web/ui/dock.ts",
    "web/ui/home.ts",
    "web/ui/margin.ts",
    "web/ui/deleted.ts",
    "web/ui/runs.ts",
    "web/lib/runs.ts",
    "web/styles/base.css",
    "web/styles/runs.css",
    "web/styles/rail.css",
    "web/styles/deleted.css",
    "examples/vault/Welcome.md",
    "container/Containerfile",
    "docs/specs/layout.schema.json",
    "docs/specs/task-list.schema.json",
    "docs/ASSISTANTS.md",
    "docs/CONFIGURATION.md",
    "docs/GUIDE.md",
    "LICENSE",
    "README.md",
  ]) {
    assert.ok(paths.has(expected), `packed artifact is missing ${expected}`);
  }
  // The package holds the built client and its source files (ADRs 0002, 0043).
  // Server TypeScript sources and tests stay out.
  assert.ok(![...paths].some((p) => p.startsWith("src/") || p.startsWith("tests/")),
    "packed artifact must not contain Node TypeScript sources or tests");

  await mkdir(installRoot, { recursive: true });
  await writeFile(join(installRoot, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run(npm, ["install", "--cache", cache, "--no-audit", "--no-fund", join(temporaryRoot, packed.filename)], { cwd: installRoot });
  const executable = join(installRoot, "node_modules", ".bin", process.platform === "win32" ? "peers.cmd" : "peers");

  if (process.platform !== "win32") {
    const check = join(root, "scripts", "assistant-isolation-check.mjs");
    const pkg = join(installRoot, "node_modules", "peers-vault");
    console.log(run(process.execPath, [check, pkg], { cwd: installRoot, timeout: 180_000 }).trim());
  }

  const help = run(executable, ["--help"], { cwd: installRoot });
  assert.match(help, /peers up \[dir\]/);
  assert.match(run(executable, ["--version"], { cwd: installRoot }).trim(), /^\d+\.\d+\.\d+/);

  // The installed package serves a vault with demo agents: the shell, a client module
  // stripped of types, and the shared parsers compiled to JavaScript.
  const vaultDir = join(temporaryRoot, "vault");
  const port = Number(process.env.PEERS_TEST_PORT ?? (5600 + Math.floor(Math.random() * 300)));
  const stateDir = join(temporaryRoot, "vault-state");
  const serve = () => spawn(executable, ["serve", vaultDir, "--demo", "--scripted", "--no-watch", "--port", String(port),
    "--state-dir", stateDir], { cwd: installRoot, stdio: ["ignore", "pipe", "pipe"] });
  async function stop(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
  const vault = serve();
  let vaultLog = "";
  vault.stdout.on("data", (d) => { vaultLog += d; });
  vault.stderr.on("data", (d) => { vaultLog += d; });
  try {
    for (let i = 0; i < 100 && !/\?pair=/.test(vaultLog); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(vaultLog.includes("?pair="), "vault did not start before the deadline");
    const base = `http://127.0.0.1:${port}`;
    const shell = await (await fetch(base + "/")).text();
    const versions = Object.fromEntries([...shell.matchAll(/"\/web\/(client\.js|style\.css|boot-guard\.js|boot-state\.js)\?v=([a-f0-9]{16})"/g)]
      .map((match) => [match[1], match[2]]));
    assert.equal(Object.keys(versions).length, 4);
    for (const [file, version] of Object.entries(versions)) {
      const named = await fetch(`${base}/web/${file}?v=${version}`, { headers: { "Accept-Encoding": "br" } });
      assert.match(named.headers.get("cache-control"), /immutable/, file);
      assert.equal(named.headers.get("content-encoding"), "br", file);
      const bytes = Number(named.headers.get("content-length"));
      if (file === "client.js" || file === "style.css") {
        assert.equal(bytes, packed.files.find(({ path }) => path === `dist/web/${file}.br`).size, `${file} uses the packaged Brotli copy`);
      }
      assert.equal(await named.text(), await (await fetch(`${base}/web/${file}`)).text());
    }
    assert.doesNotMatch(shell, /src="\/web\/app\.ts"/);
    assert.equal(await (await fetch(base + "/index.html")).text(), shell);
    for (const [file, type] of [["client.js", /javascript/], ["style.css", /text\/css/]]) {
      const url = base + "/web/" + file;
      const response = await fetch(url, { headers: { "Accept-Encoding": "gzip" } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), type);
      assert.equal(response.headers.get("content-encoding"), "gzip");
      const body = await response.text();
      assert.ok(body.length > 10_000);
      const etag = response.headers.get("etag");
      assert.ok(etag);
      assert.equal((await fetch(url, { headers: { "Accept-Encoding": "gzip", "If-None-Match": etag } })).status, 304);
      if (file !== "style.css") continue;
      const art = new Set(body.match(/\/web\/crew\/[a-z-]+\.webp\?v=[a-f0-9]{16}/g));
      assert.equal(art.size, 18);
      for (const path of art) {
        const image = await fetch(base + path);
        assert.equal(image.status, 200);
        assert.equal(image.headers.get("content-type"), "image/webp");
        assert.match(image.headers.get("cache-control"), /immutable/);
        assert.equal(Buffer.from(await image.arrayBuffer()).toString("ascii", 8, 12), "WEBP");
      }
    }
    for (const [path, type] of [["/", /text\/html/], ["/web/app.ts", /javascript/], ["/src/vault/markdown.ts", /javascript/],
      ["/src/vault/agenda.ts", /javascript/], ["/src/vault/org.ts", /javascript/], ["/src/vault/wiki.ts", /javascript/],
      ["/src/vault/markdown.js", /javascript/]]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.equal(res.status, 200, `${path} from the installed package`);
      assert.match(String(res.headers.get("content-type")), type);
    }
    // #36 onboarding is the last automatic owner link, even if the device is revoked.
    const code = /\?pair=(\w{6})/.exec(vaultLog)?.[1];
    assert.ok(code);
    const paired = await fetch(base + "/api/pair", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({ code, name: "Package check" }),
    });
    assert.equal(paired.status, 200);
    const cookie = paired.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const { device } = await (await fetch(base + "/api/state", { headers: { cookie } })).json();
    assert.ok(device);
    const revoked = await fetch(base + "/api/devices/" + device, {
      method: "DELETE", headers: { cookie, "X-Peers": "1" },
    });
    assert.equal(revoked.status, 200);
  } finally {
    await stop(vault);
  }
  const again = serve();
  let restarted = "";
  for (const stream of [again.stdout, again.stderr]) stream.on("data", d => { restarted += d; });
  try {
    const url = "http://127.0.0.1:" + port + "/";
    for (let i = 0; i < 150 && !restarted.includes(url); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(restarted.includes(url), "paired vault did not report its local address");
    assert.equal((await fetch(url + "api/state")).status, 401);
  } finally {
    await stop(again);
  }
  assert.ok(!restarted.includes("?pair="), "no pairing token in logs after first device");
  const db = new DatabaseSync(join(stateDir, "vault.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM vault_pairing WHERE used_at IS NULL").get().n, 0);
  } finally { db.close(); }

  console.log(`Package smoke passed: ${packed.filename} (${packed.size} bytes)`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
