#!/usr/bin/env node
/** Run the phone close cases in fresh demo vaults. Pass --observe to record failures. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkOtherMotionCleanups, checkPhoneSheetCloses, checkSheetJourney, phoneOptions } from "./sheet-close-check.mjs";
import { checkChatStays } from "./chat-refresh-check.mjs";

const args = process.argv.slice(2);
const root = join(import.meta.dirname, "..");
const require = createRequire(join(process.env.PEERS_PLAYWRIGHT ?? root, "noop.js"));
const playwright = require("playwright-core");
const work = mkdtempSync(join(tmpdir(), "peers-k1-"));
const vault = join(work, "vault");
cpSync(join(root, "examples", "vault"), vault, { recursive: true });
const port = Number(process.env.PEERS_TEST_PORT ?? 19514);
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [
  "--experimental-strip-types", "--no-warnings", join(root, "src", "cli", "main.ts"), "serve", vault,
  "--scripted", "--port", String(port), "--state-dir", join(work, "state"),
], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, USER: "sam" } });
const exited = once(server, "exit");
let log = "";
for (const stream of [server.stdout, server.stderr]) stream.on("data", (data) => { log += data; });
try {
  for (let i = 0; i < 100 && !log.includes("?pair="); i++) await delay(100);
  const pairing = /\?pair=(\w{6})/.exec(log)?.[1];
  if (!pairing) throw new Error("Demo server never printed a pairing link");
  let session;
  const engines = ["chromium", "webkit"].filter((engine) => !args.includes("--engine") || args.includes(engine));
  for (const engine of engines) {
    const browser = await playwright[engine].launch();
    try {
      const side = args.includes("--side");
      const context = await browser.newContext({
        ...phoneOptions,
        storageState: session,
        ...(side ? { viewport: { width: 594, height: 406 } } : {}),
      });
      const page = await context.newPage();
      await page.goto(session ? baseUrl : baseUrl + "/?pair=" + pairing);
      await page.locator(".tabbar .tab-new").waitFor();
      // A browser pairing link is single use. Carry this demo-only session between engines.
      session = await context.storageState();
      const observe = args.includes("--observe") ? (label, result) => console.log(engine, label, JSON.stringify(result)) : undefined;
      const other = args.includes("--other");
      const select = side || args.includes("--chat") ? "Chat" : args.includes("--new") ? "New" : undefined;
      const sweep = args.includes("--sweep");
      if (args.includes("--chat-refresh")) {
        await context.close();
        await checkChatStays(browser, baseUrl, { storageState: session, vault, observe: console.log });
      } else if (other) {
        await checkOtherMotionCleanups(page, baseUrl, args.find((arg) => ["toast", "rail", "flash"].includes(arg)));
      } else if (select || sweep) {
        await checkPhoneSheetCloses(context, baseUrl, { observe, select, sweep, variant: side ? "side" : undefined });
      } else {
        await context.close();
        await checkSheetJourney(browser, baseUrl, {
          storageState: session, observe, onlyCover: args.includes("--cover"), onlyRefresh: args.includes("--refresh"),
        });
      }
      console.log(engine + " finished");
    } finally {
      await browser.close();
    }
  }
} finally {
  server.kill();
  await exited;
  rmSync(work, { recursive: true, force: true });
}
