/**
 * Crew picture loading: a crew asset request that never answers must not block
 * the first screen, and repeated redraws must not re-request crew pictures.
 */
import assert from "node:assert/strict";
import { fixture, playwright } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const deadline = setTimeout(() => { console.error("Crew check timed out"); process.exit(1); }, 90_000);
deadline.unref();

const fx = await fixture();
const browser = await playwright()[engine].launch();

try {
  // 1. A crew picture request that never answers must not block mounting the first screen.
  {
    let held = false;
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 393,
      height: 852,
      hasTouch: true,
      isMobile: true,
      serviceWorkers: "block",
      init: async (p) => {
        await p.route(/\/web\/crew\/ball-quiet\.(?:png|webp)(?:\?|$)/, () => {
          held = true;
          // Leave unanswered until context closes.
        });
      },
    });
    try {
      await page.locator('[data-peers-app="1"]').waitFor({ timeout: 3_500 });
      await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: 5_000 });
      assert.ok(held, "expected ball-quiet crew request to be held open while the first screen mounted");
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · hung crew picture never blocks first screen`);
    } finally {
      await ctx.close();
    }
  }

  // 2. All 18 crew pictures load cleanly (HTTP 200) and repeated Home/Team redraws make zero new requests.
  {
    const loaded = new Map();
    let countAfterLoad = false;
    const extraRequests = [];
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 393,
      height: 852,
      hasTouch: true,
      isMobile: true,
      serviceWorkers: "block",
      init: (p) => {
        p.on("request", (req) => {
          const path = new URL(req.url()).pathname;
          if (countAfterLoad && path.startsWith("/web/crew/")) extraRequests.push(path);
        });
        p.on("response", (res) => {
          const path = new URL(res.url()).pathname;
          if (path.startsWith("/web/crew/")) loaded.set(path, res.status());
        });
      },
    });
    try {
      await page.locator(".rooms-home .crew-fig").first().waitFor({ timeout: 10_000 });
      // Wait for preloadCrew() to finish downloading all 18 assets (HTTP 200).
      const deadlineAt = Date.now() + 10_000;
      while (loaded.size < 18 && Date.now() < deadlineAt) {
        await page.waitForTimeout(50);
      }
      assert.equal(loaded.size, 18, `expected 18 crew assets loaded, got ${loaded.size}`);
      for (const [asset, status] of loaded) {
        assert.equal(status, 200, `${asset} returned HTTP ${status}`);
      }
      // The first screen can be drawn before the pictures are ready. Announce a change until Home
      // is drawn with the local copies. Changes in quick succession share one redraw, so allow each
      // announcement time to land.
      let local = false;
      for (let attempt = 0; attempt < 10 && !local; attempt++) {
        fx.app.bus.publish("today.changed", {});
        local = await page.waitForFunction(() => {
          const figs = [...document.querySelectorAll(".rooms-home .crew")];
          return figs.length > 0 && figs.every((el) => el.style.getPropertyValue("--crew-img").includes("blob:"));
        }, null, { timeout: 1_000 }).then(() => true, () => false);
      }
      assert.ok(local, "Home never switched to the local copies of the crew pictures");

      // Now trigger repeated Home redraws via live server events and tab switches.
      countAfterLoad = true;
      let replaced = 0;
      for (let i = 0; i < 8; i++) {
        await page.evaluate(() => {
          const el = document.querySelector(".rooms-home .crew");
          if (el) el.dataset.probeOld = "1";
        });
        fx.app.bus.publish("today.changed", {});
        fx.app.bus.publish("bots.changed", {});
        const didReplace = await page.waitForFunction(
          () => {
            const el = document.querySelector(".rooms-home .crew");
            return Boolean(el && el.dataset.probeOld !== "1");
          },
          null,
          { timeout: 3_000 },
        ).then(() => true, () => false);
        if (didReplace) replaced++;
      }
      assert.ok(replaced >= 4, `expected Home crew to redraw during live events, saw ${replaced} replacements`);

      await page.locator('.tabbar [data-tab="agents"]').click();
      await page.locator(".tree-pane .agent-row .crew-fig").first().waitFor({ timeout: 5_000 });
      await page.locator('.tabbar [data-tab="home"]').click();
      await page.locator(".rooms-home .crew-fig").first().waitFor({ timeout: 5_000 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      assert.deepEqual(extraRequests, [], `redraws should make zero crew requests, got ${extraRequests.join(", ")}`);
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · all 18 crew pictures loaded once and zero re-requests across redraws`);
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
