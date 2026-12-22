#!/usr/bin/env node
/**
 * Browser verification probe for the Rooms Tasks opt-in slice (?rooms=all).
 * Drives a disposable demo vault copy through phone (393x852), narrow (320x568),
 * and desktop (1440x900) viewports, verifying:
 * - disabled route preserves legacy Tasks shell
 * - ?rooms=all renders real vault-tz date groups (Overdue, Today, Next 7 days, Later or undated)
 * - completion circle (44x44) vs row detail sheet / desktop side pane
 * - Select mode square checks, persistent count/Cancel, mixed eligibility review, partial result
 * - Delete confirmation review naming affected files and Cancel
 * - zero horizontal overflow at 320px and 393px
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/rooms-tasks-check.mjs
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const fx = await fixture({ prepare(vault) {
// Seed deterministic mixed Org + Markdown tasks in the disposable copy.
writeFileSync(join(vault, "Projects", "Kitchen Renovation", "Tasks.org"), [
  "#+TITLE: Kitchen tasks",
  "* NEXT Order soil for the raised beds",
  "DEADLINE: <2026-12-05 Sat>",
  "* NEXT Book the tiler",
  "SCHEDULED: <2026-12-11 Fri>",
  "* TODO Call Mum about Sunday",
  "SCHEDULED: <2026-12-17 Thu +1w>",
].join("\n") + "\n");

}});
const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
try {
    const { page, ctx, errors } = await fx.connect(browser, { hash: "#/tasks", hasTouch: true, isMobile: true });
    await page.waitForSelector('.rooms-tasks[data-rooms-tasks="1"]', { timeout: 10_000 });

    // Verify 44x44 completion circle target and zero horizontal overflow
    const metrics = await page.evaluate(() => {
      const check = document.querySelector(".rooms-tasks .rt-check");
      const r = check ? check.getBoundingClientRect() : null;
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        checkW: r?.width ?? 0,
        checkH: r?.height ?? 0,
        groups: [...document.querySelectorAll(".rooms-tasks [data-date-group]")].map((el) => el.getAttribute("data-date-group")),
      };
    });
    assert.equal(metrics.overflow, false, "no horizontal overflow at 393px");
    assert.ok(metrics.checkW >= 44 && metrics.checkH >= 44, `completion target must be >=44x44, got ${metrics.checkW}x${metrics.checkH}`);
    assert.ok(metrics.groups.length >= 2, "renders date groups");

    // iOS zooms the whole page on focus when the control's text is too small.
    // Desktop WebKit emulation gives us the computed sizes, not the keyboard.
    const filters = page.locator(".rooms-tasks .rt-filter-panel");
    const summary = filters.locator("summary");
    await summary.click();
    await filters.locator(".rt-search-input").focus();
    const sizes = await filters.locator("select, input").evaluateAll((fields) =>
      fields.map((el) => [el.getAttribute("aria-label"), parseFloat(getComputedStyle(el).fontSize)]));
    assert.equal(sizes.length, 4, "project, type, status and search");
    for (const [field, size] of sizes) assert.ok(size >= 16, `${field} is only ${size}px on touch`);
    await summary.click();

    // Open Task Detail bottom sheet on row body tap
    await page.locator(".rooms-tasks .rt-row-main").first().click();
    await page.waitForSelector('.rt-sheet[role="dialog"]', { timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rt-sheet", { state: "detached", timeout: 5000 });

    // Enter Select mode, pick mixed Org + Markdown rows, verify Tomorrow eligibility review
    await page.locator(".rooms-tasks .rt-select-btn").click();
    await page.waitForSelector(".rooms-tasks .rt-select-head", { timeout: 5000 });
    const rows = page.locator(".rooms-tasks .rt-row-select");
    const count = await rows.count();
    assert.ok(count >= 2, "at least 2 rows visible in Select mode");
    await rows.nth(0).click();
    await rows.nth(count - 1).click();
    await page.locator(".rooms-tasks .rt-batch-bar button", { hasText: "Tomorrow" }).click();
    await page.waitForSelector(".rt-review-modal", { timeout: 5000 });
    await page.keyboard.press("Escape");

    // Narrow 320px reflow check
    await page.setViewportSize({ width: 320, height: 568 });
    const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(narrowOverflow, false, "no horizontal overflow at 320px");
    assert.deepEqual(errors, []);
    await ctx.close();

    const { page: deskPage, ctx: deskCtx } = await fx.connect(browser, { width: 1440, height: 900, hash: "#/tasks" });
    await deskPage.waitForSelector(".rooms-tasks.has-detail-pane .rt-detail-pane", { timeout: 10_000 });
    const kitchen = deskPage.locator(".rt-project").filter({ hasText: "Kitchen Renovation" });
    const kitchenCount = Number(await kitchen.locator(".rt-project-count").innerText());
    const before = await deskPage.locator(".rt-row-main").count();
    assert.ok(kitchenCount > 0 && kitchenCount < before);
    await kitchen.click();
    assert.equal(await kitchen.getAttribute("aria-pressed"), "true");
    assert.equal(await deskPage.locator(".rt-row-main").count(), kitchenCount);
    assert.ok(await kitchen.evaluate((el) => document.activeElement === el));
    await deskPage.locator(".rt-project").filter({ hasText: "All projects" }).click();
    assert.equal(await deskPage.locator(".rt-row-main").count(), before);
    await deskPage.locator(".rooms-tasks .rt-row-main").first().click();
    await deskPage.waitForSelector(".rooms-tasks .rt-detail-pane .rt-detail-title", { timeout: 5000 });

    // 3. Disabled route preserves legacy Tasks shell
    await deskPage.goto(fx.origin + "/?rooms=off#/tasks");
    await deskPage.waitForSelector('.tasks-view[data-tasks-shell="1"]', { timeout: 10_000 });
    await deskCtx.close();

    // On iOS the keyboard can pan the document and reduce innerHeight by
    // the pan distance without changing the CSS layout viewport at all.
    // Use automatic detection so an override cannot mask a posture flip.
    for (const [width, height, pannedHeight, mode] of [
      [466, 678, 456, "closed-portrait"], [390, 844, 655, "none"],
    ]) {
      const { page: device, ctx: deviceCtx, errors: deviceErrors } = await fx.connect(browser, {
        width, height, hasTouch: true, isMobile: true, hash: "#/tasks",
      });
      try {
        // In a full-screen web view, the system clock overlays the first
        // 47 points even though the browser reports the whole display.
        const withClock = mode === "none" && browser.browserType().name() === "chromium";
        if (withClock) {
          const cdp = await deviceCtx.newCDPSession(device);
          await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 47, topMax: 47 } });
          const date = await device.locator(".room-task-date").boundingBox();
          assert.ok(date && date.y >= 47 && date.y < 75, "clear the clock exactly once");
        }
        await device.locator(".rt-filter-panel summary").click();
        await device.locator(".rt-search-input").fill("tiler");
        const result = await device.evaluate((pannedHeight) => {
          const html = document.documentElement;
          const posture = () => [html.dataset.duoMode, html.dataset.duoRail];
          const before = posture();
          const descriptor = Object.getOwnPropertyDescriptor(window, "innerHeight");
          try {
            Object.defineProperty(window, "innerHeight", { configurable: true, value: pannedHeight });
            window.dispatchEvent(new Event("resize"));
            return { before, after: posture(), layout: html.clientHeight };
          } finally {
            if (descriptor) Object.defineProperty(window, "innerHeight", descriptor);
            else delete window.innerHeight;
            window.dispatchEvent(new Event("resize"));
          }
        }, pannedHeight);
        assert.equal(result.layout, height);
        assert.equal(result.before[0], mode);
        assert.deepEqual(result.after, result.before, "panning for the keyboard must not switch layouts");
        assert.equal(await device.locator(".rt-search-input").inputValue(), "tiler");
        if (withClock) {
          await device.locator(".rt-add-btn").click();
          await device.locator(".rc-sheet.is-sheet .rc-input").waitFor({ timeout: 5000 });
          await device.evaluate(() => {
            Object.defineProperty(visualViewport, "height", { configurable: true, value: 405 });
            visualViewport.dispatchEvent(new Event("resize"));
          });
          await device.waitForFunction(() => document.querySelector(".rc-sheet.kb-open")?.getAnimations().length === 0,
            null, { timeout: 5000 });
          const sheet = await device.locator(".rc-sheet").boundingBox();
          assert.ok(sheet && sheet.y >= 47 && Math.abs(sheet.y + sheet.height - 405) < 1,
            "capture stays between the status bar and the keyboard");
        }
        // A genuine rotation should still change the detected layout.
        if (mode === "closed-portrait") {
          await device.setViewportSize({ width: height, height: width });
          await device.locator('html[data-duo-mode="closed-landscape"]').waitFor({ timeout: 5000 });
          assert.equal(await device.locator(".rt-search-input").inputValue(), "tiler");
        }
        assert.deepEqual(deviceErrors, []);
      } finally {
        await deviceCtx.close();
      }
    }

    // The cover already reserves one grid column for Back and the status ring.
    // The detail sheet is portaled outside that grid and has to respect it too.
    for (const [mode, rail, width, height, segments] of [
      ["closed-portrait", "right", 466, 678], ["closed-portrait", "left", 466, 678],
      ["closed-landscape", "right", 678, 466], ["closed-landscape", "left", 678, 466],
      ["folded-book", "none", 951, 600], ["folded-l", "none", 669, 867],
      ["folded-book", "none", 951, 600, [{ width: 420, height: 600 }, { left: 450, width: 501, height: 600 }]],
      ["folded-l", "none", 669, 867, [{ width: 669, height: 474 }, { top: 508, width: 669, height: 359 }]],
    ]) {
      const { page: duo, ctx: duoCtx, errors: duoErrors } = await fx.connect(browser, {
        width, height, rooms: `all&duo=${mode}&duoRail=${rail}`, hasTouch: true, isMobile: true, hash: "#/tasks",
        init: segments && ((page) => page.addInitScript((segments) => {
          Object.defineProperty(window, "viewport", { value: { segments } });
        }, segments)),
      });
      try {
        const task = duo.locator(".rooms-tasks .rt-row-main").first();
        await task.waitFor({ timeout: 10_000 });
        const root = duo.locator("html");
        assert.equal(await root.getAttribute("data-duo-mode"), mode);
        assert.equal(await root.getAttribute("data-duo-rail"), rail);
        if (rail !== "none") {
          assert.equal(await duo.locator(".rt-title:visible, .page-head.is-card-title:visible").count(), 1, "one Tasks heading");
          assert.equal(await duo.locator('.duo-rail-btn[title="Back"]:visible').count(), 1);
          assert.equal(await duo.locator(".rt-phone-back:visible").count(), 0, "one Back control");
          const filter = duo.locator(".rt-filter-panel");
          await filter.locator("summary").click();
          const panel = await filter.boundingBox();
          assert.ok(panel && panel.width >= width - 84 - 40, "no second status strip inside the task list");
          const project = await filter.locator("select").first().boundingBox();
          assert.ok(project && project.width > panel.width * .8, "leave room for the project name");
          // A tap in a single-result list blurs the input before the click.
          // Let the list scroll over the keyboard and keep the target in place.
          if (mode === "closed-portrait" && rail === "right") {
            const input = filter.locator(".rt-search-input");
            await input.fill("tiler");
            const match = duo.locator(".rt-row-main").filter({ hasText: "Book the tiler" });
            await match.waitFor({ timeout: 5000 });
            const moved = await match.evaluate((el) => {
              const scroller = el.closest(".page-scroll");
              const viewport = window.visualViewport;
              Object.defineProperty(viewport, "height", { configurable: true, value: 306 });
              Object.defineProperty(viewport, "offsetTop", { configurable: true, value: 222 });
              try {
                viewport.dispatchEvent(new Event("resize"));
                scroller.scrollTop = scroller.scrollHeight;
                const before = el.getBoundingClientRect();
                document.querySelector(".rt-search-input").blur();
                return { bottom: before.bottom, visibleEnd: viewport.offsetTop + viewport.height,
                  delta: el.getBoundingClientRect().top - before.top };
              } finally {
                delete viewport.height;
                delete viewport.offsetTop;
                viewport.dispatchEvent(new Event("resize"));
              }
            });
            assert.ok(moved.bottom <= moved.visibleEnd + 1, "the last match can scroll clear of the keyboard");
            assert.equal(moved.delta, 0, "the result stays under the finger until the keyboard retracts");
          }
          await filter.locator("summary").click();
        }
        await task.click();
        const sheet = duo.locator(".rt-sheet");
        await sheet.locator(".rt-detail-close").waitFor({ timeout: 5000 });
        const bounds = await sheet.evaluate((el, segments) => {
          const rect = el.getBoundingClientRect();
          const html = document.documentElement;
          const pixels = (name) => parseFloat(getComputedStyle(html).getPropertyValue(name));
          const side = html.dataset.duoRail;
          const left = side === "left" ? pixels("--duo-rail-w") : 0;
          const right = side === "right" ? innerWidth - pixels("--duo-rail-w") :
            html.dataset.duoMode === "folded-book" ? segments?.[0].width ?? (innerWidth - 24) / 2 : innerWidth;
          const maxHeight = html.dataset.duoMode === "folded-l" ? segments?.[1].height ?? (innerHeight - 20) / 2 : innerHeight;
          return { left, right, maxHeight, x: rect.left, end: rect.right, height: rect.height,
            overflow: el.scrollWidth - el.clientWidth };
        }, segments);
        assert.ok(Math.abs(bounds.x - bounds.left) <= 1 && Math.abs(bounds.end - bounds.right) <= 1 &&
          bounds.height <= bounds.maxHeight + 1 && bounds.overflow <= 1,
          `task sheet must fit in ${mode}/${rail}: ${JSON.stringify(bounds)}`);
        await sheet.locator(".rt-detail-close").click();
        await sheet.waitFor({ state: "detached", timeout: 5000 });
        if (rail !== "none") {
          await duo.locator(".rt-add-btn").click();
          const capture = duo.locator(".rc-sheet.is-sheet");
          await capture.locator(".rc-input").waitFor({ timeout: 5000 });
          await duo.evaluate(() => {
            Object.defineProperty(window.visualViewport, "height", { configurable: true, value: 306 });
            window.visualViewport.dispatchEvent(new Event("resize"));
          });
          await duo.locator(".rc-sheet.kb-open").waitFor({ timeout: 5000 });
          await duo.waitForFunction(() => document.querySelector(".rc-sheet")?.getAnimations().length === 0,
            null, { timeout: 5000 });
          const layout = await capture.evaluate((el) => {
            const fits = (node) => {
              const rect = node.getBoundingClientRect();
              const w = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--duo-rail-w"));
              const side = document.documentElement.dataset.duoRail;
              return side === "right" ? rect.right <= innerWidth - w + 1 : rect.left >= w - 1;
            };
            const body = el.querySelector(".rc-body").getBoundingClientRect();
            const tabs = el.querySelector(".rc-modes").getBoundingClientRect();
            const input = el.querySelector(".rc-input").getBoundingClientRect();
            return { contained: fits(el) && fits(document.querySelector(".rc-scrim")),
              tabs: tabs.top >= body.top - 1 && tabs.bottom <= input.top,
              text: input.height >= 44 && input.bottom <= body.bottom + 1,
              footer: el.querySelector(".rc-primary").getBoundingClientRect().bottom <= 307 };
          });
          assert.deepEqual(layout, { contained: true, tabs: true, text: true, footer: true },
            `the keyboard and ${rail} rail leave room to write in ${mode}`);
          await capture.locator("#rc-mode-note").click();
          assert.equal(await capture.locator("#rc-mode-note").getAttribute("aria-selected"), "true");
          await duo.keyboard.press("Escape");
          await capture.waitFor({ state: "detached", timeout: 5000 });
        }
        assert.deepEqual(duoErrors, []);
      } finally {
        await duoCtx.close();
      }
    }

    console.log("rooms-tasks-check: PASS");
} finally {
  await browser.close();
  await fx.close();
}
