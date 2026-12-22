/**
 * Real no-mock browser check for owner-only Private preview when outside access is off
 * (endpoint === null; Contracts #33 and #35). Uses rooms-fixture.mjs with a normal
 * disposable vault, zero route stubs, zero CSS injection, and zero external requests.
 *
 *   PEERS_PLAYWRIGHT=/path/to/node_modules/playwright \
 *   ROOMS_BROWSER=chromium PEERS_ROOMS_ASSETS=source \
 *   node --experimental-strip-types --no-warnings scripts/rooms-private-preview-check.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const ENGINE = process.env.ROOMS_BROWSER || "chromium";
const ORG_PATH = "Projects/Garden beds.org";
const MD_PATH = "Projects/Website Relaunch/Launch plan.md";

const deadline = setTimeout(() => {
  console.error("Private preview check exceeded 180 seconds");
  process.exit(1);
}, 180_000);
deadline.unref();

const results = [];
const pageErrors = [];
const serverErrors = [];
const externalRequests = [];

async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    const msg = String(err?.message ?? err).split("\n")[0];
    results.push(["✖", name, msg]);
    console.log(`  ✖ ${name}: ${msg}`);
    if (process.env.DEBUG_ROOMS && err?.stack) console.log(err.stack);
  }
}

function attachWatches(page, origin, label, onRequest) {
  page.on("pageerror", (err) => pageErrors.push(`${label}: ${err.message}`));
  page.on("response", (res) => {
    if (res.status() >= 500) serverErrors.push(`${label}: ${res.status()} ${res.url()}`);
  });
  page.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith(origin) && !/^(?:about:|data:|blob:)/.test(url)) {
      externalRequests.push(`${label}: ${url}`);
    }
    onRequest?.(req);
  });
}

async function verifyRealStyles(page) {
  const styles = await page.evaluate(() => {
    const pane = document.querySelector("#settings-connections");
    const toolbar = document.querySelector("#settings-connections .conn-toolbar");
    return {
      rooms: document.documentElement.dataset.rooms ?? "",
      paneDisplay: pane ? getComputedStyle(pane).display : "",
      toolbarDisplay: toolbar ? getComputedStyle(toolbar).display : "",
    };
  });
  assert.ok(styles.rooms.includes("account"), `Rooms account active (got "${styles.rooms}")`);
  assert.equal(styles.paneDisplay, "flex", "real rooms-connections.css loaded (pane)");
  assert.equal(styles.toolbarDisplay, "flex", "real rooms-connections.css loaded (toolbar)");
}

const browser = await playwright()[ENGINE].launch();
const fx = await fixture({ states: "" });
const { origin } = fx;

const orgFile = join(fx.vault, ORG_PATH);
const mdFile = join(fx.vault, MD_PATH);
const initialOrg = readFileSync(orgFile, "utf8");
const initialMd = readFileSync(mdFile, "utf8");

// Ensure inspected notes start unseen so we can confirm private preview never marks them seen (#35).
fx.app.db.prepare("DELETE FROM vault_user_seen WHERE path IN (?, ?)").run(ORG_PATH, MD_PATH);
fx.app.db.prepare("DELETE FROM vault_seen WHERE path IN (?, ?)").run(ORG_PATH, MD_PATH);

try {
  assert.equal(fx.app.assistants.store.endpoint, null, "normal vault has endpoint === null");

  let desktopGets = 0;
  const { page: desk, ctx: deskCtx } = await fx.connect(browser, {
    width: 1280,
    height: 900,
    rooms: "all",
    hash: "#/settings",
    init: (p) => attachWatches(p, origin, "desktop", (req) => {
      if (req.method() === "GET" && new URL(req.url()).pathname === "/api/connections") desktopGets++;
    }),
  });

  try {
    await step("desktop owner: lazy-fetches Connections, inspects & locally edits filtered Org excerpt, switches sibling headings, and leaving clears everything", async () => {
      await desk.locator(".rooms-settings").waitFor({ state: "visible", timeout: 15_000 });
      assert.equal(desktopGets, 0, "opening Settings on Appearance makes zero /api/connections requests");

      await desk.locator('.rooms-settings-row[data-section="connections"]').click();
      const pane = desk.locator("#settings-connections");
      await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });
      await verifyRealStyles(desk);
      assert.equal(desktopGets, 1, "entering Connections fetches /api/connections once");

      const paneText = await pane.innerText();
      assert.match(paneText, /Outside access is off/);
      assert.equal(await pane.getByRole("button", { name: "Link assistant" }).count(), 0, "Link assistant hidden when endpoint is null");

      await pane.getByRole("button", { name: "Preview privately" }).click();
      const modal = desk.locator('[data-conn-modal="inspect"]');
      await modal.waitFor({ state: "visible", timeout: 8_000 });
      assert.equal(await modal.getByRole("button", { name: "Share this preview" }).count(), 0, "no Share button in private preview");

      await modal.getByLabel("Filter vault notes").fill("garden");
      const gardenOpt = modal.locator(`[data-share-path="${ORG_PATH}"]`);
      await gardenOpt.waitFor({ state: "visible", timeout: 8_000 });
      await gardenOpt.click();

      const excerpt = modal.getByLabel("Private excerpt");
      await excerpt.waitFor({ state: "visible", timeout: 8_000 });
      const filteredWhole = await excerpt.inputValue();
      assert.match(filteredWhole, /Two cubic metres of mixed topsoil and compost/);
      assert.doesNotMatch(filteredWhole, /:PROPERTIES:|:COST:|Reading Notes|\[\[/, "private drawers and links filtered out");
      assert.match(await modal.innerText(), /clipboard may sync/i);

      // Local edit stays in browser memory only; Select text selects without sending or saving.
      await excerpt.fill(`${filteredWhole}\nLOCAL SYNTHETIC SCRATCH EDIT`);
      assert.match(await excerpt.inputValue(), /LOCAL SYNTHETIC SCRATCH EDIT/);
      await modal.getByRole("button", { name: "Select text" }).click();
      const selectedLen = await desk.evaluate(() => {
        const ta = document.querySelector('textarea[aria-label="Private excerpt"]');
        return ta ? ta.selectionEnd - ta.selectionStart : 0;
      });
      assert.ok(selectedLen > 0, "Select text highlights local excerpt");

      // Select heading (line 15 · Plan): local edit clears and sibling headings stay in outline.
      const scope = modal.getByLabel("Section to preview");
      await scope.selectOption("15");
      await desk.waitForFunction(() => {
        const ta = document.querySelector('textarea[aria-label="Private excerpt"]');
        return Boolean(ta && ta.value.includes("Build the frames") && !ta.value.includes("Order soil"));
      }, null, { timeout: 8_000 });
      const planExcerpt = await modal.getByLabel("Private excerpt").inputValue();
      assert.ok(!planExcerpt.includes("LOCAL SYNTHETIC SCRATCH EDIT"), "switching section clears local edit");

      const headingValues = await modal.getByLabel("Section to preview").locator("option").evaluateAll((els) => els.map((e) => e.value));
      assert.ok(headingValues.includes("4") && headingValues.includes("12") && headingValues.includes("15"),
        `whole-page sibling headings preserved (got ${headingValues.join(",")})`);

      // Switch directly to sibling heading (line 4 · Order soil).
      await modal.getByLabel("Section to preview").selectOption("4");
      await desk.waitForFunction(() => {
        const ta = document.querySelector('textarea[aria-label="Private excerpt"]');
        return Boolean(ta && ta.value.includes("Two cubic metres") && !ta.value.includes("Build the frames"));
      }, null, { timeout: 8_000 });

      // Local edit before navigating away from Settings: modal and excerpt dispose immediately.
      await modal.getByLabel("Private excerpt").fill("DISPOSABLE SCRATCH BEFORE LEAVE");
      await desk.evaluate(() => { location.hash = "#/today"; });
      await desk.locator(".rooms-home").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await desk.locator('[data-conn-modal="inspect"]').count(), 0, "private preview modal disposed on route leave");
      assert.equal(await desk.evaluate(() => document.body.textContent?.includes("DISPOSABLE SCRATCH BEFORE LEAVE") ?? false), false);

      // Re-entering Settings → Connections then switching to People clears sensitive DOM.
      await desk.locator(".app-rail .ar-settings").click();
      await desk.locator(".rooms-settings").waitFor({ state: "visible", timeout: 10_000 });
      await desk.locator('.rooms-settings-row[data-section="connections"]').click();
      await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });
      await desk.locator('.rooms-settings-row[data-section="people"]').click();
      assert.equal((await pane.locator(".conn-body").textContent() ?? "").trim(), "", "leaving Connections clears conn-body");
    });

    await step("320px narrow phone owner: inspects filtered Markdown excerpt, edits locally, selects heading, zero overflow, and leaving clears it", async () => {
      const phoneCtx = await browser.newContext({
        viewport: { width: 320, height: 640 },
        serviceWorkers: "block",
        storageState: await deskCtx.storageState(),
      });
      const phone = await phoneCtx.newPage();
      phone.setDefaultTimeout(8500);
      attachWatches(phone, origin, "phone320");
      try {
        await phone.goto(`${origin}/?rooms=all#/settings`, { waitUntil: "domcontentloaded" });
        await phone.locator(".rooms-settings").waitFor({ state: "visible", timeout: 15_000 });
        await phone.locator('.rooms-settings-row[data-section="connections"]').click();
        const pane = phone.locator("#settings-connections");
        await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });
        await verifyRealStyles(phone);

        const paneLayout = await phone.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          smallBtns: [...document.querySelectorAll("#settings-connections .conn-btn")]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && r.height < 43.5;
            })
            .map((el) => el.textContent?.trim()),
        }));
        assert.ok(paneLayout.overflow <= 1, `320px Connections overflow=${paneLayout.overflow}`);
        assert.deepEqual(paneLayout.smallBtns, [], `320px buttons >= 44px (${paneLayout.smallBtns.join(", ")})`);

        await pane.getByRole("button", { name: "Preview privately" }).click();
        const modal = phone.locator('[data-conn-modal="inspect"]');
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        await modal.getByLabel("Filter vault notes").fill("Launch plan");
        await modal.locator(`[data-share-path="${MD_PATH}"]`).click();

        const excerpt = modal.getByLabel("Private excerpt");
        await excerpt.waitFor({ state: "visible", timeout: 8_000 });
        const change = modal.getByRole("button", { name: "Change note" });
        assert.ok(await change.isVisible(), "narrow preview offers a way back to the picker");
        assert.ok((await change.boundingBox()).height >= 44, "Change note is a full touch target");
        assert.equal(await modal.getByLabel("Filter vault notes").isVisible(), false, "one screen at a time");
        const visibleTextHeight = await excerpt.evaluate((el) => {
          const body = el.closest(".conn-modal-body").getBoundingClientRect();
          const rect = el.getBoundingClientRect();
          return Math.min(body.bottom, rect.bottom) - Math.max(body.top, rect.top);
        });
        assert.ok(visibleTextHeight >= 80, `excerpt readable immediately on a small phone (${visibleTextHeight}px)`);
        const wholeMd = await excerpt.inputValue();
        assert.match(wholeMd, /Launch the new website on March 14/);
        assert.doesNotMatch(wholeMd, /Sources\/Kickoff notes|\[\[/, "wiki-links filtered out of Markdown excerpt");

        await excerpt.fill(`${wholeMd}\nPHONE SYNTHETIC EDIT`);
        await modal.getByLabel("Section to preview").selectOption("17");
        await phone.waitForFunction(() => {
          const ta = document.querySelector('textarea[aria-label="Private excerpt"]');
          return Boolean(ta && ta.value.includes("Content lock on March 6") && !ta.value.includes("PHONE SYNTHETIC EDIT"));
        }, null, { timeout: 8_000 });

        const headingValues = await modal.getByLabel("Section to preview").locator("option").evaluateAll((els) => els.map((e) => e.value));
        assert.ok(headingValues.includes("9") && headingValues.includes("17") && headingValues.includes("37"),
          `320px whole-page outline preserved (got ${headingValues.join(",")})`);

        const modalOverflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(modalOverflow <= 1, `320px private preview modal overflow=${modalOverflow}`);

        const previous = await excerpt.elementHandle();
        await excerpt.fill("Private scratch edit");
        await change.click();
        assert.equal(await previous.evaluate((el) => el.value), "", "old preview cleared before removal");
        assert.equal(await excerpt.count(), 0, "private text area removed on returning to the picker");
        const filter = modal.getByLabel("Filter vault notes");
        assert.equal(await filter.inputValue(), "Launch plan", "return keeps the filter");
        assert.ok(await filter.evaluate((el) => document.activeElement === el), "focus returns to the filter");
        await modal.locator(`[data-share-path="${MD_PATH}"]`).click();
        await excerpt.waitFor({ state: "visible", timeout: 8_000 });
        assert.equal(await excerpt.inputValue(), wholeMd, "reopened excerpt contains no previous local edits");
        await modal.getByRole("button", { name: "Close preview" }).click();
        await modal.waitFor({ state: "detached", timeout: 8_000 });
        await phone.locator(".rooms-settings-back").click();
        assert.equal((await pane.locator(".conn-body").textContent() ?? "").trim(), "", "phone back clears Connections body");
      } finally {
        await phoneCtx.close();
      }
    });

    await step("member cannot see Connections or private preview, and API refuses member with 403", async () => {
      const jo = fx.app.createUser("Jo", "member");
      const { page: mp, ctx: memberCtx } = await fx.connect(browser, {
        user: jo.id,
        width: 1280,
        height: 900,
        rooms: "all",
        hash: "#/settings",
        init: (p) => attachWatches(p, origin, "member"),
      });
      try {
        await mp.locator(".rooms-settings").waitFor({ state: "visible", timeout: 15_000 });
        assert.equal(await mp.locator('.rooms-settings-row[data-section="connections"]').count(), 0);
        assert.equal(await mp.locator("#settings-connections").count(), 0);
        const statuses = await mp.evaluate(async (p) => {
          const getRes = await fetch("/api/connections", { credentials: "same-origin", headers: { "X-Peers": "1" } });
          const inspectRes = await fetch("/api/connections/inspect", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({ path: p }),
          });
          return { get: getRes.status, inspect: inspectRes.status };
        }, ORG_PATH);
        assert.equal(statuses.get, 403, "GET /api/connections refuses member");
        assert.equal(statuses.inspect, 403, "POST /api/connections/inspect refuses member");
      } finally {
        await memberCtx.close();
      }
    });

    await step("legacy UI (?rooms=off) keeps Connections hidden without loading Rooms CSS", async () => {
      await desk.goto("about:blank");
      await desk.goto(`${origin}/?rooms=off#/settings`, { waitUntil: "domcontentloaded" });
      await desk.locator(".settings-nav").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await desk.locator("#settings-connections").count(), 0);
      assert.equal(await desk.locator('link[href$="rooms-connections.css"]').count(), 0);
    });
  } finally {
    await deskCtx.close();
  }

  await step("no saved file changes, no grants, no agent runs, no notes marked seen, no external requests or errors", async () => {
    assert.equal(readFileSync(orgFile, "utf8"), initialOrg, "Org file unchanged on disk");
    assert.equal(readFileSync(mdFile, "utf8"), initialMd, "Markdown file unchanged on disk");
    assert.equal(fx.app.files.seenHash(ORG_PATH, fx.app.primaryOwnerId), undefined, "Org file never marked seen");
    assert.equal(fx.app.files.seenHash(MD_PATH, fx.app.primaryOwnerId), undefined, "Markdown file never marked seen");
    for (const table of [
      "assistant_connections",
      "assistant_shares",
      "assistant_proposals",
      "assistant_oauth",
      "assistant_clients",
      "vault_runs",
    ]) {
      const count = fx.app.db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
      assert.equal(count, 0, `${table} has 0 rows`);
    }
    assert.deepEqual(externalRequests, [], `no external requests: ${externalRequests.join("; ")}`);
    assert.deepEqual(serverErrors, [], `no 5xx responses: ${serverErrors.join("; ")}`);
    assert.deepEqual(pageErrors, [], `no page errors: ${pageErrors.join("; ")}`);
  });
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}

const failed = results.filter(([mark]) => mark === "✖");
console.log(`\nRooms private preview check (${ENGINE}): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
