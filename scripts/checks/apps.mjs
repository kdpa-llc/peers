/**
 * Apps in a real browser: an app frame cannot act as the reader or reach the network, it asks
 * the agent only through a dialog, and its server runs only after the owner allows it.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const watchdog = setTimeout(() => { console.error("Apps check timed out"); process.exit(1); }, 90_000);
watchdog.unref();

const BOARD = "Dashboards/Projects board/index.html";
const LOG = "Areas/Finances/Expense log";
const WAIT = { timeout: 10_000 };
const urlPath = (path) => "#/p/" + path.split("/").map(encodeURIComponent).join("/");

// The demo app's server runs without its sandbox here, because that needs the container.
const fx = await fixture({ appSandbox: "off" });
const browser = await playwright()[engine].launch();
try {
  // 1. The projects board reads the vault through Peers and can do nothing else.
  {
    // The internet probe must be refused by the frame's rules, so give it an address that would answer.
    const reached = [];
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1440, height: 900, hash: urlPath(BOARD), colorScheme: "dark",
      init: (p) => p.route("https://example.com/**", (route) => {
        reached.push(route.request().url());
        return route.fulfill({ status: 200, body: "reached", headers: { "access-control-allow-origin": "*" } });
      }),
    });
    try {
      const board = page.frameLocator(".app-frame");
      await board.locator(".card").first().waitFor(WAIT);
      assert.equal(await board.locator(".card").count(), 4, "one card for each project");
      assert.equal(await board.locator(".card li", { hasText: "Order soil" }).count(), 1, "the Org project's next task is on the board");
      const sandbox = await page.locator(".app-frame").getAttribute("sandbox");
      assert.ok(!/allow-same-origin|allow-top-navigation|allow-popups-to-escape-sandbox/.test(sandbox), `sandbox: ${sandbox}`);

      const frame = page.frames().find((f) => f.url().includes("/apps/"));
      assert.ok(frame, "the app has its own frame");
      const probe = await frame.evaluate(async () => {
        const attempt = async (run) => { try { return await run(); } catch { return "blocked"; } };
        return {
          cookie: await attempt(() => document.cookie),
          storage: await attempt(() => localStorage.length),
          parent: await attempt(() => parent.document.title),
          api: await attempt(async () => (await fetch("/api/state")).status),
          write: await attempt(async () => (await fetch("/api/pages", { method: "POST", body: "{}" })).status),
          internet: await attempt(async () => (await fetch("https://example.com/")).status),
          picture: await attempt(() => new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve("loaded");
            img.onerror = reject;
            img.src = "https://example.com/pixel.png";
          })),
        };
      });
      assert.deepEqual(probe, { cookie: "blocked", storage: "blocked", parent: "blocked", api: "blocked",
        write: "blocked", internet: "blocked", picture: "blocked" });
      assert.deepEqual(reached, [], "no request left for the internet");
      assert.equal(await frame.evaluate(() => document.documentElement.dataset.theme), "night", "the app follows the theme");

      // An app cannot send to the agent by itself.
      const sent = [];
      page.on("request", (req) => { if (req.method() === "POST" && /\/messages$/.test(new URL(req.url()).pathname)) sent.push(req.postDataJSON()); });
      await board.locator(".card .ask").first().click();
      const dialog = page.getByRole("dialog", { name: /^Send this to/ });
      await dialog.waitFor(WAIT);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "detached" });
      await page.waitForTimeout(300);
      assert.equal(sent.length, 0, "Cancel sends nothing");
      await board.locator(".card .ask").first().click();
      await dialog.getByRole("button", { name: "Send", exact: true }).click();
      await page.locator(".bot-pane").getByText("What should happen next").first().waitFor(WAIT);
      assert.equal(sent.length, 1);

      await board.locator(".card h2 a").first().click();
      await page.waitForFunction(() => decodeURIComponent(location.hash).startsWith("#/p/Projects/"));
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · the board is sandboxed and asks before it sends`);
    } catch (error) {
      await shot(page, `apps-board-${engine}`).catch(() => {});
      throw error;
    } finally { await ctx.close(); }
  }

  // 2. The expense log has a server. It starts after Allow and writes in its own folder.
  {
    const data = join(fx.vault, LOG, "data/expenses.csv");
    const { page, ctx, errors } = await fx.connect(browser, { width: 1440, height: 900, hash: urlPath(LOG + "/index.html") });
    try {
      const log = page.frameLocator(".app-frame");
      const ask = page.locator(".app-ask");
      await ask.getByText("run its server").waitFor(WAIT);
      await log.locator("#status").waitFor({ state: "attached", ...WAIT });
      assert.equal(await page.locator(".app-chip.server.running").count(), 0, "the server waits for the owner");
      await ask.getByRole("button", { name: "Allow" }).click();
      await ask.waitFor({ state: "hidden", ...WAIT });
      await log.locator("#totals", { hasText: "Nothing logged yet" }).waitFor({ timeout: 15_000 });
      assert.equal(existsSync(data), false);

      await log.locator("input[name=amount]").fill("42.50");
      await log.locator("input[name=category]").fill("groceries");
      await log.locator("input[name=note]").fill("market");
      await log.locator("button[type=submit]").click();
      await log.locator("#rows td", { hasText: "groceries" }).waitFor(WAIT);
      assert.match(readFileSync(data, "utf8"), /42\.50,groceries,market/, "saved in the app's own folder");

      await page.reload();
      await log.locator("#rows td", { hasText: "groceries" }).waitFor({ timeout: 15_000 });
      assert.equal(await ask.isVisible(), false, "the permission is remembered");
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · an app server runs after Allow and saves in its folder`);
    } catch (error) {
      await shot(page, `apps-server-${engine}`).catch(() => {});
      throw error;
    } finally { await ctx.close(); }
  }
} finally {
  await browser.close();
  await fx.close();
}
