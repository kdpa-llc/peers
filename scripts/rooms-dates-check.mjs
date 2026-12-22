/** Contracts 25, 26 and 30. Plan a work day, preserve the due date, Undo and reject a replaced file. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const watchdog = setTimeout(() => { console.error("Date editor exceeded its deadline"); process.exit(1); }, 160_000);
watchdog.unref();
const path = "Projects/Website Relaunch/Work.org";
const title = "Check the printed proofs";
const original = ["* NEXT " + title, "SCHEDULED: <2026-12-11 Fri 11:00 +1w>", "DEADLINE: <2026-12-16 Wed -2d>",
  ":PROPERTIES:", ":TID: R12", ":END:", "** TODO Read the footnotes", ""].join("\r\n");
const hash = createHash("sha256").update(original).digest("hex");
const engine = process.env.ROOMS_BROWSER ?? "chromium";
const browser = await playwright()[engine].launch();

async function check(width) {
  const fx = await fixture({ states: "", prepare(vault) { writeFileSync(join(vault, path), original); } });
  const file = join(fx.vault, path);
  const read = () => readFileSync(file, "utf8");
  try {
    const { page, ctx, errors } = await fx.connect(browser, { width, height: width === 320 ? 568 : 852,
      colorScheme: width === 393 ? "dark" : "light", hash: "#/tasks?agenda=week",
      ...(width < 700 ? { isMobile: true, hasTouch: true } : {}) });
    try {
      const writes = [];
      page.on("request", req => {
        if (req.method() === "POST" && req.url().endsWith("/api/tasks/action")) writes.push(req.postDataJSON());
      });
      const row = page.locator(".rt-row-main").filter({ hasText: title });
      const edit = page.locator(".rt-action-row").filter({ hasText: "Plan dates" });
      const editor = page.getByRole("dialog", { name: "Plan dates" });
      const commit = editor.getByRole("button", { name: "Save dates" });
      const scheduled = editor.locator('[name="scheduled"]');
      const deadline = editor.locator('[name="deadline"]');
      const receipt = page.locator(".rt-receipt");
      await row.waitFor({ timeout: 23_000 });
      await row.click();
      await edit.click();
      assert.equal(await scheduled.inputValue(), "2026-12-11");
      assert.equal(await deadline.inputValue(), "2026-12-16");
      assert.equal(await commit.isDisabled(), true);
      await editor.getByRole("button", { name: "Clear scheduled date" }).click();
      assert.match(await editor.innerText(), /repeat and warning/);
      await editor.getByRole("button", { name: "Reset" }).click();
      assert.equal(await commit.isDisabled(), true);
      await scheduled.fill("2026-12-17");
      assert.match(await editor.innerText(), /after the deadline/);
      await page.keyboard.press("Escape");
      await editor.waitFor({ state: "hidden" });
      assert.equal(await edit.evaluate(el => el === document.activeElement), true);
      assert.equal(writes.length, 0);
      assert.equal(read(), original);

      await edit.click();
      await editor.getByRole("button", { name: /Scheduled · Tomorrow/ }).click();
      assert.equal(await scheduled.inputValue(), "2026-12-12");
      await shot(page, "plan-" + width);
      assert.deepEqual(await editor.evaluate(root => {
        const faults = [];
        if (root.scrollWidth > root.clientWidth + 1) faults.push("overflow");
        for (const el of root.querySelectorAll("input,button")) {
          const r = el.getBoundingClientRect();
          if (Math.min(r.width, r.height) < 43.99 || r.left < 0 || r.right > innerWidth + 1) faults.push([el.tagName, r.width, r.height]);
        }
        return faults;
      }), []);
      await commit.click();
      await receipt.getByText("Dates updated").waitFor();
      assert.equal(read(), original.replace("11 Fri", "12 Sat"));
      assert.deepEqual(writes, [{ path, title, line: 1, dates: { scheduled: "2026-12-12" }, action: "dates",
        rooms: true, expect_hashes: { [path]: hash } }]);
      await page.locator('.ra-day[data-agenda="2026-12-12"] .ra-quantity').filter({ hasText: /[1-9]/ }).waitFor();
      await receipt.getByRole("button", { name: "Undo", exact: true }).click();
      await page.locator(".rt-row-main").filter({ hasText: title }).filter({ hasText: /Scheduled today/ }).waitFor();
      assert.equal(read(), original);

      // A different editor changes the same heading after we see its dates.
      await row.click();
      await edit.click();
      await deadline.fill("2026-12-15");
      const modified = original.replace("16 Wed", "17 Thu");
      // Make the edit after the browser dispatches Save. This always tests the
      // server guard, even when a client refresh can detect a local edit first.
      await page.route("**/api/tasks/action", async route => {
        writeFileSync(file, modified);
        await route.continue();
      }, { times: 1 });
      await commit.click();
      await receipt.getByText("Could not update task").waitFor();
      assert.equal(read(), modified);
      assert.deepEqual(writes[1].dates, { deadline: "2026-12-15" });
      assert.equal(await receipt.locator("button").filter({ hasText: /retry/i }).count(), 0);
      assert.deepEqual(errors, []);
      console.log("  ✔ " + engine + " " + width + " independent planning, Cancel, Undo, stale guard");
    } finally { await ctx.close(); }
  } finally { await fx.close(); }
}

try {
  for (const width of [393, 1440, 320]) await check(width);
} finally { await browser.close(); clearTimeout(watchdog); }
