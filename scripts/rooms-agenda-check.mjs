/** Contract 26. The real Home and Agenda, served over a disposable demo vault. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const watchdog = setTimeout(() => { console.error("Agenda check exceeded its deadline"); process.exit(1); }, 180_000);
watchdog.unref();
const wait = { timeout: 9500 };
const note = "Projects/Website Relaunch/Calendar.org";
const body = [
  ...Array.from({ length: 9 }, (_, i) => "* TODO Earlier " + i + "\nDEADLINE: <2026-11-30 Mon>"),
  "* NEXT Select a cover photo", "SCHEDULED: <2026-12-11 Fri> DEADLINE: <2026-12-15 Tue>",
  ":PROPERTIES:", ":TID: B21", ":END:",
  "* TODO Review captions", "DEADLINE: <2026-12-12 Sat>",
  "* TODO Call the photographer", "SCHEDULED: <2026-12-10 Thu> DEADLINE: <2026-12-14 Mon>",
  "* NEXT Check alt text", "* NEXT Plan a second shoot", "SCHEDULED: <2026-12-18 Fri>",
  "* DONE A finished job", "DEADLINE: <2026-12-11 Fri>",
].join("\n") + "\n";
const fx = await fixture({ states: "", prepare(vault) { writeFileSync(join(vault, note), body); } });
const engine = process.env.ROOMS_BROWSER ?? "chromium";
const browser = await playwright()[engine].launch();
const device = (width) => ({ width, height: width === 320 ? 568 : width === 393 ? 852 : 900,
  ...(width < 700 ? { hasTouch: true, isMobile: true } : {}) });

async function fits(page, selector) {
  const violations = await page.locator(selector).evaluate(root => {
    const failures = [...root.querySelectorAll("button")].filter(el => {
      const b = el.getBoundingClientRect();
      return b.width > 0 && (b.width < 43.9 || b.height < 43.9);
    }).map(el => el.className);
    for (const el of [root, document.documentElement, document.querySelector(".page-scroll")]) {
      if (el && el.scrollWidth > el.clientWidth + 1) failures.push([el.className, el.scrollWidth, el.clientWidth]);
    }
    return failures;
  });
  assert.deepEqual(violations, [], selector + " at " + page.viewportSize().width + "px");
}
const visible = (page, selector) => page.locator(selector).first().waitFor({ state: "visible", ...wait });
const label = "Select a cover photo";
const entries = ".ra-home .ra-opening";
const detail = ".rt-detail-inner .rt-detail-title";

try {
  for (const width of [393, 1440, 320, 820]) {
    const { page, ctx, errors } = await fx.connect(browser, device(width));
    try {
      const writes = [];
      page.on("request", req => {
        if (req.method() !== "GET" && /\/api\/(tasks|file|capture|bots|threads)/.test(req.url())) writes.push(req.method());
      });
      await page.locator(".ra-home").waitFor({ timeout: 25_000 });
      await fits(page, ".ra-home");
      const first = page.locator(entries).filter({ hasText: label });
      await first.scrollIntoViewIfNeeded();
      await shot(page, "home-" + width);
      assert.match(await first.innerText(), /B21/);
      assert.match(await first.innerText(), /Scheduled today/);
      assert.match(await first.innerText(), /Due Tue 15 Dec/);
      await first.click();
      await visible(page, detail);
      assert.equal(await page.locator(detail).innerText(), label);
      assert.equal(new URL(page.url()).hash, "#/tasks?agenda=week");
      await page.locator(".rt-detail-close").click();
      // The list stays inert through the sheet's exit. A screenshot can
      // finish that transition, so wait explicitly even on runs without one.
      await page.locator(".rt-sheet").waitFor({ state: "detached", ...wait });
      await visible(page, ".ra-calendar");
      await fits(page, ".ra-host");
      await page.locator(".ra-host").scrollIntoViewIfNeeded();
      await shot(page, "week-" + width);
      const covers = page.locator(".rt-row").filter({ hasText: label });
      assert.equal(await covers.count(), 1);
      if (width === 320) {
        const exposed = await covers.locator(".rt-row-main").evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 22));
        });
        assert.equal(exposed, true, "a short phone can reach the first task below the calendar");
      }
      assert.equal(await page.locator('.rt-row:has-text("Earlier ")').count(), 0);
      const day = page.locator('.ra-day[data-agenda="2026-12-15"]');
      await day.click();
      await visible(page, '.ra-day[data-agenda="2026-12-15"][aria-pressed="true"]');
      assert.equal(await covers.count(), 1);
      assert.match(await covers.innerText(), /Due Tue 15 Dec.*Scheduled today/s);
      assert.equal(new URL(page.url()).hash, "#/tasks?agenda=week&from=2026-12-11&day=2026-12-15");
      await page.reload({ waitUntil: "domcontentloaded" });
      await visible(page, '.ra-day[data-agenda="2026-12-15"][aria-pressed="true"]');
      await visible(page, '.rt-row:has-text("Select a cover photo")');
      await page.locator('.ra-nav[data-agenda="forward"]').click();
      await visible(page, '.rt-row:has-text("Plan a second shoot")');
      assert.equal(await covers.count(), 0);
      await page.locator(".ra-today").click();
      await visible(page, '.ra-day.is-today[aria-pressed="true"]');
      assert.equal(await covers.count(), 1);
      await page.locator('.ra-review[data-agenda="deadlines"]').click();
      await visible(page, '.rt-row:has-text("Earlier 1")');
      await page.locator('.ra-review[data-agenda="scheduled"]').click();
      await visible(page, '.rt-row:has-text("Call the photographer")');
      assert.equal(await page.locator('.rt-row:has-text("Earlier ")').count(), 0);
      await page.locator('.ra-review[data-agenda="next"]').click();
      await visible(page, '.rt-row:has-text("Check alt text")');
      assert.equal(await page.locator('.rt-row:has-text("Plan a second shoot")').count(), 0);
      await page.locator('[data-agenda="list"]').click();
      await visible(page, '.rt-row:has-text("Earlier 1")');
      assert.equal(new URL(page.url()).hash, "#/tasks");
      await page.goBack({ waitUntil: "domcontentloaded", ...wait });
      await visible(page, ".ra-home");
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      console.log("✓ Agenda, dates, reviewed details, day reload, review filters and Back at", width);
    } catch (e) {
      await shot(page, "error-" + width);
      throw e;
    } finally { await ctx.close(); }
  }

  const stale = await fx.connect(browser, { ...device(393), init: async page => {
    await page.route("**/api/tasks", async route => {
      const response = await route.fetch();
      const payload = await response.json();
      for (const task of payload.tasks) if (task.path === note) task.source_hash = "a".repeat(64);
      await route.fulfill({ response, json: payload });
    });
  } });
  await stale.page.locator(entries).filter({ hasText: label }).click();
  await stale.page.getByText("That version is no longer in this list.", { exact: false }).first().waitFor(wait);
  assert.equal(await stale.page.locator(detail).count(), 0);
  assert.deepEqual(stale.errors, []);
  await stale.ctx.close();
  console.log("✓ Changed revision cannot open a namesake");

  const legacy = await fx.connect(browser, { rooms: "off" });
  await visible(legacy.page, ".next-actions");
  assert.equal(await legacy.page.locator(".ra-home").count(), 0);
  assert.deepEqual(legacy.errors, []);
  await legacy.ctx.close();
  assert.equal(readFileSync(join(fx.vault, note), "utf8"), body);
  console.log("✓ Legacy fallback and unchanged note bytes");
} finally { await browser.close(); await fx.close(); clearTimeout(watchdog); }
