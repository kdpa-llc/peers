/**
 * Reproduce the isolated Rooms browser suite without pointing at a running Peers.
 * npm run test:rooms [-- --browser chromium|webkit] [-- --only tasks,account]
 * A PEERS_ROOMS_BASE with the frozen fixture enables the worker/API upgrade check.
 * Keep the timed relay separate so other browser tests cannot skew it.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { browser: { type: "string" }, only: { type: "string" } } });
const browsers = values.browser ? [values.browser] : ["chromium", "webkit"];
for (const engine of browsers) if (!["chromium", "webkit"].includes(engine)) throw Error("Choose chromium or webkit.");
const source = ["reading", "team", "search", "outline", "spaces"]; // These also exercise the shared modules by URL.
const released = ["start", "core", "location", "board", "handles", "project-tasks", "agenda", "dates", "pins", "checkbox-context", "recent", "decisions", "capture", "write", "tasks", "task-outcomes", "scale", "account", "connections", "private-preview", "connector", "shell", "switches", "access", "motion", "layout"];
const journeys = new Set(["core", "chat", "project"]);
const suite = [...source, ...released, "project", "chat"];
if (process.env.PEERS_ROOMS_BASE) suite.push("upgrade");
const chosen = values.only?.split(",") ?? suite;
if (chosen.includes("upgrade") && !process.env.PEERS_ROOMS_BASE) throw Error("Set PEERS_ROOMS_BASE to a prepared baseline.");
for (const name of chosen) if (!suite.includes(name)) throw Error("Unknown suite " + name + ". Choose " + suite.join(", "));
if (!existsSync(join(cwd, "dist/rooms/index.html"))) throw Error("Run npm run build before testing the packaged trial.");

let passed = 0;
const failures = [];
for (const engine of browsers) {
  for (const name of chosen) {
    const file = "scripts/rooms-" + name + (journeys.has(name) ? "-journeys" : name === "connector" ? "-journey" : "-check") + ".mjs";
    const args = ["--experimental-strip-types", "--no-warnings", file];
    if (name === "layout") args.push("--browser", engine);
    if (name === "project") args.push("--strict");
    const env = { ...process.env, ROOMS_BROWSER: engine, PEERS_ROOMS_ASSETS: source.includes(name) ? "source" : "built" };
    delete env.PEERS_ROOMS_DISABLE;
    delete env.PEERS_ROOMS_DEFAULT;
    for (const key of ["ROOMS_JOB", "ROOMS_ONLY", "ROOMS_WIDTHS", "ROOMS_ACCESS", "PEERS_ROOMS_REPORT"]) delete env[key];
    if (env.PEERS_ROOMS_SHOTS) {
      const shots = resolve(env.PEERS_ROOMS_SHOTS, engine, name);
      mkdirSync(shots, { recursive: true });
      env.PEERS_ROOMS_SHOTS = env.ROOMS_SHOTS = shots;
    }
    const label = [engine, name, env.PEERS_ROOMS_ASSETS].join(" · ");
    console.log("\nRunning " + label);
    const result = spawnSync(process.execPath, args, {
      cwd, env, stdio: "inherit", timeout: name === "layout" ? 600_000 : 360_000,
    });
    if (result.status === 0 && !result.error) passed++;
    else {
      failures.push(label);
      if (result.error) console.error(result.error.message);
    }
  }
}
console.log("\nRooms browser checks", passed, "passed,", failures.length, "failed");
if (failures.length) {
  for (const name of failures) console.error("Failed", name);
  process.exitCode = 1;
}
if (!process.env.PEERS_ROOMS_BASE) console.log("For the separate upgrade check, see the Rooms implementation guide.");
