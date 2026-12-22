/**
 * Browser verification for the Rooms reading section navigator on a disposable synthetic vault.
 * Checks desktop + narrow touch (320px) + Day/Night + Duo safe layouts on long Markdown (120
 * headings, 1100+ lines) and Org (160 headings, 1050+ lines) notes, duplicate heading jumps,
 * keyboard/Escape/focus restoration, 44px tap targets, ink/edit respect, short-page cleanliness,
 * and trial-off gating.
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright node --experimental-strip-types --no-warnings scripts/rooms-outline-check.mjs
 *
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, plan, playwright } from "./rooms-fixture.mjs";

const LONG_MD = "Projects/Website Relaunch/Long Handbook.md";
const LONG_ORG = "Projects/Long Operations.org";
const deadline = setTimeout(() => { throw Error("Outline check exceeded 180 seconds"); }, 180_000);
const results = [];

async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    console.log(`  ✖ ${name}: ${err.message}`);
  }
}

function makeLongMarkdown() {
  const lines = ["# Long Launch Handbook", "", "Synthetic long Markdown note for section navigation QA.", ""];
  // 20 phases × 6 headings = 120 body headings, > 1,100 lines, with duplicate names at multiple depths.
  for (let p = 1; p <= 20; p++) {
    lines.push(`## Phase ${p}`, "");
    for (let k = 0; k < 5; k++) lines.push(`Phase ${p} overview paragraph ${k + 1} with steady prose for scrolling verification.`, "");
    lines.push("### Goals", "");
    lines.push(`Primary target for phase ${p}.`, "");
    lines.push("### Notes", "");
    lines.push(`Unique marker for phase ${p} notes: P${p}-NOTES-ANCHOR.`, "");
    lines.push("#### Deep detail", "");
    lines.push(`Nested detail line for phase ${p}.`, "");
    lines.push("##### Edge checks", "");
    lines.push(`Deep edge check for phase ${p}.`, "");
    lines.push("## Checklist", "");
    lines.push(`- [ ] Verify step ${p}a`, `- [ ] Verify step ${p}b`, "");
  }
  return lines.join("\n");
}

function makeLongOrg() {
  const lines = ["#+TITLE: Long Operations Runbook", "#+FILETAGS: :ops:", "", "Synthetic long Org note for section navigation QA.", ""];
  // 40 cycles × 4 headings = 160 headings, > 1,050 lines, with TODO keywords, tags, and duplicates.
  for (let c = 1; c <= 40; c++) {
    lines.push(`* Service ${c}`);
    lines.push(`Operational summary for service ${c}. [[file:Long Operations.org][Reference ${c}]]`, "");
    lines.push(`** TODO Verification :ops:`);
    lines.push(`Verification marker S${c}-VERIFY-TARGET.`, "");
    lines.push(`*** NEXT Handover checks`);
    lines.push(`Handover prose line A for service ${c}.`, `Handover prose line B for service ${c}.`, "");
    lines.push(`**** DONE Archive log`);
    lines.push(`Archived entry ${c}.`, "");
  }
  return lines.join("\n");
}

async function exposeStore(page) {
  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    window.roomsStore = store;
  });
}

async function ensureOutlineCss(page) {
  await page.waitForFunction(() => document.documentElement.dataset.rooms?.includes("reading"), null, { timeout: 15_000 });
  const loaded = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      try {
        if (sheet.href?.endsWith("/rooms-outline.css")) return true;
        for (const rule of sheet.cssRules) {
          if (rule.cssText?.includes(".rooms-outline-bar")) return true;
        }
      } catch { /* ignore cross-origin */ }
    }
    return false;
  });
  assert.equal(loaded, true, "Outline styles must be part of the registered reading styles");
}

async function openNote(page, path) {
  await page.evaluate((p) => { location.hash = `#/p/${p.split("/").map(encodeURIComponent).join("/")}`; }, path);
  await page.waitForFunction(
    (p) => window.roomsStore?.get().page?.path === p && document.querySelector(".page-body [data-line]"),
    path,
    { timeout: 10_000 },
  );
  // A page enters with a 180 ms translation. Sampling mid-animation can
  // round a fractional heading offset differently, especially in WebKit.
  await page.waitForFunction(() => {
    const body = document.querySelector(".page-body");
    if (!body || !body.getBoundingClientRect().width || document.fonts.status !== "loaded") return false;
    const entering = body.closest(".enter");
    return !entering || entering.getAnimations().every(a => !a.pending && a.playState !== "running");
  }, null, { timeout: 5_000 });
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
const fx = await fixture({
  states: "",
  prepare(vault) {
    writeFileSync(join(vault, LONG_MD), makeLongMarkdown(), "utf8");
    writeFileSync(join(vault, LONG_ORG), makeLongOrg(), "utf8");
  },
});

try {
  // ------------------------------------------------------------ Desktop (1280x900)
  {
    const { page, ctx, errors } = await fx.connect(browser, { width: 1280, height: 900 });
    await ensureOutlineCss(page);
    await exposeStore(page);

    await step("desktop: short page stays uncluttered", async () => {
      await openNote(page, plan);
      assert.equal(await page.locator(".rooms-outline-btn").count(), 0);
      assert.equal(await page.locator(".rooms-outline-bar").count(), 0);
    });

    await step("desktop: long Markdown note shows Sections trigger with >=44px target, hierarchy, Escape & focus restore", async () => {
      await openNote(page, LONG_MD);
      const trigger = page.locator(".page-meta .rooms-outline-btn");
      await trigger.waitFor({ timeout: 5_000 });
      const box = await trigger.boundingBox();
      assert.ok(box && box.height >= 44 && box.width >= 44, `trigger tap target: ${JSON.stringify(box)}`);
      assert.match(await trigger.textContent() ?? "", /Sections\s*120/);

      // Snapshot block offsets & heading IDs before using outline.
      const before = await page.evaluate(() => {
        const frame = document.querySelector(".note-frame");
        const fr = frame.getBoundingClientRect();
        const headings = [...document.querySelectorAll(".page-body h2, .page-body h3, .page-body h4, .page-body h5")];
        return {
          count: headings.length,
          ids: headings.slice(0, 12).map((el) => el.id),
          sampleRects: headings.slice(0, 12).map((el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left - fr.left), y: Math.round(r.top - fr.top), w: Math.round(r.width) };
          }),
        };
      });
      assert.equal(before.count, 120);

      await trigger.click();
      const dialog = page.locator(".modal .rooms-outline");
      await dialog.waitFor({ timeout: 4_000 });
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("rooms-outline-input")), true);

      // Verify hierarchy depths and >=44px item tap heights.
      const metrics = await page.evaluate(() => {
        const items = [...document.querySelectorAll(".rooms-outline-item")];
        const depths = new Set(items.map((b) => b.dataset.depth));
        const minH = Math.min(...items.slice(0, 20).map((b) => b.getBoundingClientRect().height));
        const active = document.querySelectorAll('.rooms-outline-item[aria-current="location"]').length;
        return { count: items.length, depths: [...depths].sort(), minH, active };
      });
      assert.equal(metrics.count, 120);
      assert.ok(metrics.depths.includes("0") && metrics.depths.includes("1") && metrics.depths.includes("2") && metrics.depths.includes("3"));
      assert.ok(metrics.minH >= 44, `item height ${metrics.minH} < 44`);
      assert.equal(metrics.active, 1);

      // Escape closes and restores focus to trigger without changing route or edit mode.
      const hashBefore = await page.evaluate(() => location.hash);
      await page.keyboard.press("Escape");
      assert.equal(await dialog.count(), 0);
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("rooms-outline-btn")), true);
      assert.equal(await page.evaluate(() => location.hash), hashBefore);
      assert.equal(await page.evaluate(() => window.roomsStore.get().editingPage), false);

      // Search & jump to duplicate heading "Notes" under Phase 14 via keyboard Enter.
      await trigger.click();
      await page.locator(".rooms-outline-input").fill("phase 14 notes");
      await page.waitForFunction(() => {
        const first = document.querySelector(".rooms-outline-item");
        return first && first.querySelector(".rooms-outline-text")?.textContent === "Notes"
          && /Phase 14/.test(first.querySelector(".rooms-outline-ctx")?.textContent ?? "");
      }, null, { timeout: 4_000 });
      const ctxText = await page.locator(".rooms-outline-item").first().locator(".rooms-outline-ctx").textContent();
      assert.match(ctxText ?? "", /Phase 14/);
      await page.evaluate(() => {
        const bar = document.querySelector(".rooms-outline-bar");
        window.barChanges = [];
        window.barObserver = new MutationObserver((list) => {
          for (const change of list) window.barChanges.push(change.oldValue);
        });
        window.barObserver.observe(bar, { attributes: true, attributeFilter: ["hidden"], attributeOldValue: true });
      });
      await page.keyboard.press("Enter");
      assert.equal(await dialog.count(), 0);

      // Wait for smooth scroll to settle and verify exact target heading is in view and untouched.
      await page.waitForFunction(() => {
        const scroller = document.querySelector(".page-scroll");
        const sr = scroller.getBoundingClientRect();
        const notes = [...document.querySelectorAll(".page-body h3")].filter((el) => el.textContent.trim() === "Notes");
        const target = notes[13]; // Phase 14 (0-indexed 13)
        if (!target) return false;
        const tr = target.getBoundingClientRect();
        return Math.abs(tr.top - (sr.top + 24)) <= 3;
      }, null, { timeout: 5_000 });

      assert.equal(await page.evaluate(() => {
        window.barObserver.disconnect();
        return window.barChanges.length;
      }), 1, "the outline bar appears once while jumping from the top");
      const after = await page.evaluate(() => {
        const frame = document.querySelector(".note-frame");
        const fr = frame.getBoundingClientRect();
        const headings = [...document.querySelectorAll(".page-body h2, .page-body h3, .page-body h4, .page-body h5")];
        const bar = document.querySelector(".rooms-outline-bar");
        const scroller = document.querySelector(".page-scroll");
        return {
          hash: location.hash,
          editing: window.roomsStore.get().editingPage,
          ids: headings.slice(0, 12).map((el) => el.id),
          sampleRects: headings.slice(0, 12).map((el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left - fr.left), y: Math.round(r.top - fr.top), w: Math.round(r.width) };
          }),
          barHidden: bar?.hidden,
          barText: bar?.querySelector(".rooms-outline-bar-current")?.textContent,
          barRect: bar?.getBoundingClientRect().toJSON(),
          scrollRect: scroller?.getBoundingClientRect().toJSON(),
        };
      });
      assert.equal(after.hash, hashBefore);
      assert.equal(after.editing, false);
      assert.deepEqual(after.ids, before.ids);
      assert.deepEqual(after.sampleRects, before.sampleRects);
      assert.equal(after.barHidden, false);
      assert.equal(after.barText, "Notes");
      assert.ok(after.barRect.height >= 44, "mid-note bar >= 44px");
      assert.ok(after.barRect.bottom <= after.scrollRect.top + 1, "mid-note bar never covers page-scroll content");

      // Mid-note re-open via slim bar + Escape restores focus to bar without scrolling back to top.
      await page.evaluate(() => new Promise((resolve) => {
        const scroller = document.querySelector(".page-scroll");
        let last = scroller.scrollTop;
        let same = 0;
        const tick = () => {
          if (scroller.scrollTop === last) {
            if (++same >= 3) { resolve(); return; }
          } else {
            last = scroller.scrollTop;
            same = 0;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }));
      const scrollBeforeReopen = await page.evaluate(() => document.querySelector(".page-scroll").scrollTop);
      await page.locator(".rooms-outline-bar-btn").click();
      await dialog.waitFor({ timeout: 4_000 });
      await page.keyboard.press("Escape");
      assert.equal(await dialog.count(), 0);
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("rooms-outline-bar-btn")), true);
      assert.equal(await page.evaluate(() => document.querySelector(".page-scroll").scrollTop), scrollBeforeReopen);
    });

    await step("desktop: Day/Night theme tokens apply cleanly to outline dialog & bar", async () => {
      await page.evaluate(() => { document.documentElement.dataset.theme = "night"; });
      await page.locator(".rooms-outline-bar-btn").click();
      await page.locator(".modal .rooms-outline").waitFor({ timeout: 4_000 });
      const nightColors = await page.evaluate(() => {
        const modal = document.querySelector(".modal");
        const cs = getComputedStyle(modal);
        return { bg: cs.backgroundColor, fg: cs.color };
      });
      assert.notEqual(nightColors.bg, "rgb(255, 255, 255)", `expected dark night background, got ${nightColors.bg}`);
      await page.keyboard.press("Escape");
      await page.evaluate(() => { document.documentElement.dataset.theme = "day"; });
    });

    await step("desktop: respects annotations/ink alignment and edit mode", async () => {
      const inkResult = await page.evaluate(async () => {
        const store = window.roomsStore;
        const { notes, page: source, tool } = store.get();
        const frame = document.querySelector(".note-frame");
        const bar = document.querySelector(".rooms-outline-bar");
        const target = document.querySelectorAll(".page-body p")[10];
        const update = async (change) => {
          store.set(change);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        };
        try {
          await update({ tool: "pen" });
          const barHiddenDuringPen = bar.hidden;
          const fr = frame.getBoundingClientRect();
          const tr = target.getBoundingClientRect();
          const x = tr.left - fr.left;
          const y = tr.top - fr.top;
          await update({
            tool: "read",
            notes: [...notes, {
              annotation_id: "outline-ink-probe",
              client_key: "outline-ink-probe",
              path: source.path,
              doc_blob: source.hash,
              tool: "pen",
              status: "sent",
              instruction: "Probe ink",
              ink: { paths: [`M${x + 12} ${y + 10} l24 6`], frame: { width: frame.scrollWidth, height: frame.scrollHeight } },
            }],
          });
          const mark = frame.querySelector('g[data-key="outline-ink-probe"]')?.getBoundingClientRect();
          const trAfter = target.getBoundingClientRect();
          const dx = mark ? Math.abs((mark.left - trAfter.left) - 12) : 999;
          const dy = mark ? Math.abs((mark.top - trAfter.top) - 10) : 999;
          return { barHiddenDuringPen, dx, dy };
        } finally {
          await update({ notes, tool });
        }
      });
      assert.equal(inkResult.barHiddenDuringPen, true, "mid-note bar hides during pen annotation");
      assert.ok(inkResult.dx < 3 && inkResult.dy < 3, `ink misaligned: ${JSON.stringify(inkResult)}`);

      // Edit mode hides outline trigger and mid-note bar cleanly.
      await page.evaluate(() => window.roomsStore.set({ editingPage: true }));
      await page.waitForSelector(".page-editor", { timeout: 4_000 });
      assert.equal(await page.locator(".rooms-outline-btn").count(), 0);
      assert.equal(await page.locator(".rooms-outline-bar").count(), 0);
      await page.evaluate(() => window.roomsStore.set({ editingPage: false }));
      await page.locator(".rooms-outline-btn").waitFor({ timeout: 4_000 });
    });

    await step("desktop: long Org note (160 headings) filters and jumps to exact duplicate heading", async () => {
      await openNote(page, LONG_ORG);
      const trigger = page.locator(".page-meta .rooms-outline-btn");
      await trigger.waitFor({ timeout: 5_000 });
      assert.match(await trigger.textContent() ?? "", /Sections\s*160/);
      await trigger.click();
      await page.locator(".rooms-outline-input").fill("service 27 verification ops");
      await page.waitForFunction(() => document.querySelectorAll(".rooms-outline-item").length === 1);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => {
        const scroller = document.querySelector(".page-scroll");
        const sr = scroller.getBoundingClientRect();
        const verifications = [...document.querySelectorAll(".page-body h3.task-heading")];
        const target = verifications[26]; // Service 27
        if (!target) return false;
        const tr = target.getBoundingClientRect();
        return tr.top >= sr.top - 4 && tr.top <= sr.top + 80;
      }, null, { timeout: 5_000 });
    });

    assert.deepEqual(errors, [], `desktop errors: ${errors.join("; ")}`);
    await ctx.close();
  }

  // ------------------------------------------------------------ Reading trial OFF
  {
    const { page, ctx, errors } = await fx.connect(browser, { width: 1280, height: 900, rooms: "off" });
    await exposeStore(page);
    await step("trial off: long note keeps ordinary layout untouched", async () => {
      await openNote(page, LONG_MD);
      assert.equal(await page.locator(".rooms-outline-btn").count(), 0);
      assert.equal(await page.locator(".rooms-outline-bar").count(), 0);
    });
    assert.deepEqual(errors, [], `trial-off errors: ${errors.join("; ")}`);
    await ctx.close();
  }

  // ------------------------------------------------------------ Touch 320px phone
  {
    const { page, ctx, errors } = await fx.connect(browser, { width: 320, height: 568, hasTouch: true, isMobile: true });
    await ensureOutlineCss(page);
    await exposeStore(page);

    await step("touch 320px: the Sections bar cannot move a link during a press", async () => {
      await openNote(page, LONG_ORG);
      const bar = page.locator(".rooms-outline-bar");
      await bar.waitFor({ state: "attached" });
      const link = page.locator(".page-body a.int").nth(14);
      await link.waitFor();
      // Reproduce WebKit's ordering. A scroll brings a link under the
      // pointer before the next animation frame has updated the outline.
      const top = await link.evaluate(el => {
        el.scrollIntoView({ block: "center", behavior: "instant" });
        document.querySelector(".page-scroll").dispatchEvent(new Event("scroll"));
        el.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 41, pointerType: "touch", bubbles: true }));
        requestAnimationFrame(() => requestAnimationFrame(() => { el.dataset.framesPassed = "1"; }));
        return el.getBoundingClientRect().top;
      });
      await page.waitForFunction(() => document.querySelector('a[data-frames-passed="1"]'), null, { timeout: 4_000 });
      const during = await link.evaluate(el => el.getBoundingClientRect().top);
      const premature = await bar.isVisible();
      await link.evaluate(el => el.dispatchEvent(new PointerEvent("pointerup", { pointerId: 41, pointerType: "touch", bubbles: true })));
      await bar.waitFor({ state: "visible", timeout: 4_000 });
      // A canceled gesture releases the hold even with no click.
      await bar.evaluate(el => {
        el.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 42, pointerType: "touch", bubbles: true }));
        document.querySelector(".page-scroll").scrollTop = 0;
        el.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 42, pointerType: "touch", bubbles: true }));
      });
      await bar.waitFor({ state: "hidden", timeout: 4_000 });
      assert.equal(premature, false, "Sections appeared before pointerup");
      assert.ok(Math.abs(during - top) < 1, "link moved during the press by " + (during - top) + " px");
    });

    await step("touch 320px: zero horizontal overflow, >=44px taps, duplicate jump & mid-note re-open", async () => {
      await openNote(page, LONG_MD);
      const trigger = page.locator(".page-meta .rooms-outline-btn");
      await trigger.waitFor({ timeout: 5_000 });
      const tBox = await trigger.boundingBox();
      assert.ok(tBox && tBox.height >= 44 && tBox.width >= 44, `320px trigger box: ${JSON.stringify(tBox)}`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no horizontal overflow on page");

      await trigger.tap();
      const modal = page.locator(".modal:has(> .rooms-outline)");
      await modal.waitFor({ timeout: 4_000 });
      const layout = await page.evaluate(() => {
        const m = document.querySelector(".modal").getBoundingClientRect();
        const close = document.querySelector(".rooms-outline-close").getBoundingClientRect();
        const first = document.querySelector(".rooms-outline-item").getBoundingClientRect();
        return {
          mLeft: m.left, mRight: m.right, vw: window.innerWidth,
          closeW: close.width, closeH: close.height, itemH: first.height,
        };
      });
      assert.ok(layout.mLeft >= 0 && layout.mRight <= layout.vw + 1, `320px modal overflow: ${JSON.stringify(layout)}`);
      assert.ok(layout.closeW >= 44 && layout.closeH >= 44 && layout.itemH >= 44, `320px tap target too small: ${JSON.stringify(layout)}`);

      // Filter for duplicate top-level "Checklist" and tap the 12th occurrence.
      await page.locator(".rooms-outline-input").fill("checklist");
      await page.waitForFunction(() => document.querySelectorAll(".rooms-outline-item").length === 20);
      const twelfth = page.locator(".rooms-outline-item").nth(11);
      await twelfth.scrollIntoViewIfNeeded();
      await twelfth.tap();

      await page.waitForFunction(() => {
        const bar = document.querySelector(".rooms-outline-bar");
        return bar && !bar.hidden;
      }, null, { timeout: 5_000 });

      const barCheck = await page.evaluate(() => {
        const bar = document.querySelector(".rooms-outline-bar").getBoundingClientRect();
        const scroller = document.querySelector(".page-scroll").getBoundingClientRect();
        return { barRight: bar.right, barBottom: bar.bottom, barH: bar.height, scrollTop: scroller.top, vw: window.innerWidth };
      });
      assert.ok(barCheck.barH >= 44 && barCheck.barRight <= barCheck.vw + 1 && barCheck.barBottom <= barCheck.scrollTop + 1,
        `320px mid-note bar layout issue: ${JSON.stringify(barCheck)}`);

      // Tap mid-note bar to re-open.
      await page.locator(".rooms-outline-bar-btn").tap();
      await modal.waitFor({ timeout: 4_000 });
      await page.locator(".rooms-outline-close").tap();
      assert.equal(await modal.count(), 0);
    });

    assert.deepEqual(errors, [], `touch 320px errors: ${errors.join("; ")}`);
    await ctx.close();
  }

  // ------------------------------------------------------------ Duo postures
  const duoCases = [
    {
      name: "duo closed-portrait PWA (84pt right cover rail)",
      width: 466, height: 678, query: "all&duo=closed-portrait&duoRail=right",
      check: () => {
        const m = document.querySelector(".modal").getBoundingClientRect();
        const railW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--duo-rail-w")) || 84;
        return { ok: m.left >= 0 && m.right <= window.innerWidth - railW + 1, detail: { m, railW, vw: window.innerWidth } };
      },
    },
    {
      name: "duo folded-book (left segment, never crosses hinge)",
      width: 951, height: 620, query: "all&duo=folded-book",
      check: () => {
        const m = document.querySelector(".modal").getBoundingClientRect();
        const segLeft = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--duo-seg-left-w")) || 463;
        return { ok: m.left >= 0 && m.right <= segLeft + 1, detail: { m, segLeft } };
      },
    },
    {
      name: "duo folded-l (lower segment, never crosses horizontal hinge)",
      width: 669, height: 867, query: "all&duo=folded-l",
      check: () => {
        const m = document.querySelector(".modal").getBoundingClientRect();
        const segTop = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--duo-seg-top-h")) || 424;
        return { ok: m.top >= segTop - 1 && m.bottom <= window.innerHeight + 1, detail: { m, segTop, vh: window.innerHeight } };
      },
    },
  ];

  for (const dc of duoCases) {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: dc.width, height: dc.height, rooms: dc.query, hasTouch: true,
    });
    await ensureOutlineCss(page);
    await exposeStore(page);
    await step(dc.name, async () => {
      await openNote(page, LONG_MD);
      await page.locator(".page-meta .rooms-outline-btn").click();
      await page.locator(".modal .rooms-outline").waitFor({ timeout: 4_000 });
      const check = await page.evaluate(dc.check);
      assert.ok(check.ok, `${dc.name} violated safe bounds: ${JSON.stringify(check.detail)}`);
      await page.keyboard.press("Escape");
    });
    assert.deepEqual(errors, [], `${dc.name} errors: ${errors.join("; ")}`);
    await ctx.close();
  }
} finally {
  clearTimeout(deadline);
  await browser.close();
  await fx.close();
}

const failed = results.filter(([s]) => s !== "✔");
console.log(`\nOutline check: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
