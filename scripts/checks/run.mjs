/**
 * Browser checks against disposable copies of the example vault, never a running Peers.
 * npm run test:browser [-- --browser chromium|webkit] [-- --only tasks,account] [-- --lanes 4]
 * Suites are independent processes. The layout suite is the longest, so it starts first.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: { browser: { type: "string" }, only: { type: "string" }, lanes: { type: "string" } } });
const browsers = values.browser ? [values.browser] : ["chromium", "webkit"];
for (const engine of browsers) if (!["chromium", "webkit"].includes(engine)) throw Error("Choose chromium or webkit.");

/** Support files, not suites. */
const support = new Set(["run", "fixture", "wait-for-async"]);
/** These import client modules by URL, so they run on the source files. The rest run on the build. */
const onSource = new Set(["reading", "team", "search", "outline", "spaces"]);
const suites = readdirSync(join(cwd, "scripts/checks")).filter((f) => f.endsWith(".mjs")).map((f) => f.slice(0, -4))
  .filter((name) => !support.has(name)).sort((a, b) => Number(b === "layout") - Number(a === "layout"));
const chosen = values.only?.split(",") ?? suites;
for (const name of chosen) if (!suites.includes(name)) throw Error("Unknown suite " + name + ". Choose " + suites.join(", "));
if (!existsSync(join(cwd, "dist/web/index.html"))) throw Error("Run npm run build first.");

const lanes = Math.max(1, Number(values.lanes ?? 4));
const queue = browsers.flatMap((engine) => chosen.map((name) => ({ engine, name })));
const failures = [];
let passed = 0;

function run({ engine, name }) {
  const args = ["--experimental-strip-types", "--no-warnings", `scripts/checks/${name}.mjs`];
  if (name === "layout") args.push("--browser", engine);
  if (name === "project") args.push("--strict");
  const env = { ...process.env, CHECK_BROWSER: engine, PEERS_WEB_ASSETS: onSource.has(name) ? "source" : "built" };
  if (env.CHECK_SHOTS) mkdirSync(env.CHECK_SHOTS = resolve(env.CHECK_SHOTS, engine, name), { recursive: true });
  const label = `${engine} · ${name}`;
  return new Promise((done) => {
    const started = Date.now();
    const output = [];
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), name === "layout" ? 600_000 : 360_000);
    child.stdout.on("data", (part) => output.push(part));
    child.stderr.on("data", (part) => output.push(part));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) passed++;
      else failures.push(label);
      console.log(`\n${code === 0 ? "ok" : "FAILED"} ${label} (${Math.round((Date.now() - started) / 1000)} s)`);
      if (code !== 0) console.log(Buffer.concat(output).toString());
      done();
    });
  });
}

await Promise.all(Array.from({ length: lanes }, async () => {
  for (let job = queue.shift(); job; job = queue.shift()) await run(job);
}));
console.log(`\nBrowser checks: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const label of failures) console.error("Failed", label);
  process.exitCode = 1;
}
