/**
 * Rooms reading trial (SPEC §6) in a browser, against the example vault in a temp
 * folder with the scripted engine. Checks: change review (before → after, exact passage),
 * anchored comment with its audience line, History fallback for a missing version, the
 * unavailable state, edit conflict keeping the local draft, level switches that replace
 * history, and that nothing changes with the trial off.
 *
 *   PEERS_PLAYWRIGHT=/path/to/folder-with-playwright-core node scripts/rooms-reading-check.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const NOTE = "Projects/Website Relaunch/Launch plan.md";
const OLD = "Maya will finish mobile QA by March 11.";
const NEW = "Sam proposed March 9 for mobile QA. Maya's estimate is March 11. The earlier date is unconfirmed.";

const deadline = setTimeout(() => { throw Error("Reading check exceeded 180 seconds"); }, 180_000);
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

async function openNote(page) {
  await page.evaluate((path) => { location.hash = `#/p/${path.split("/").map(encodeURIComponent).join("/")}`; }, NOTE);
  await page.waitForFunction((path) => window.roomsStore?.get().page?.path === path && document.querySelector(".page-body [data-line]"), NOTE);
}

async function exposeStore(page) {
  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    window.roomsStore = store;
  });
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
const fx = await fixture({ states: "" });
const file = join(fx.vault, NOTE);
const original = readFileSync(file, "utf8");
try {
  const { page, ctx: context, errors } = await fx.connect(browser, { width: 1280, height: 900 });
  await page.waitForFunction(() => document.documentElement.dataset.rooms?.includes("reading"), null, { timeout: 15_000 });
  await page.waitForFunction(() => [...document.styleSheets].some((s) => s.href?.endsWith("/rooms-reading.css")), null, { timeout: 5000 });
  await exposeStore(page);
  await openNote(page);

  await step("band shows History under the title", async () => {
    await page.locator(".page-meta .rooms-history-btn").waitFor({ timeout: 5_000 });
  });

  await step("scrolling mid-entrance fixes the note in place before a menu opens", async () => {
    // Freeze an entrance mid-frame so this also covers fast machines.
    const scroller = page.locator(".page-pane .page-scroll");
    await scroller.evaluate((el) => {
      const note = el.firstElementChild;
      note.classList.remove("enter");
      void note.offsetHeight;
      note.classList.add("enter");
      for (const animation of note.getAnimations()) {
        animation.pause();
        animation.currentTime = 40;
      }
      el.scrollTop = 96;
    });
    await page.waitForFunction(() => {
      const el = document.querySelector(".page-pane .page-scroll");
      return el.scrollTop === 96 && !el.firstElementChild.classList.contains("enter");
    }, null, { timeout: 4_000 });
    await page.locator('.page-head [aria-label="More"]').click({ timeout: 4_000 });
    await page.getByRole("menu").waitFor({ timeout: 4_000 });
    await page.keyboard.press("Escape");
    assert.equal(await scroller.evaluate((el) => el.scrollTop), 96);
    await scroller.evaluate((el) => { el.scrollTop = 0; });
  });

  await step("desktop reading measure preserves the visible passage and full-width ink", async () => {
    const result = await page.evaluate(async () => {
      await document.fonts.ready;
      const store = window.roomsStore;
      const { notes, page: source, tool } = store.get();
      const frame = document.querySelector(".note-frame");
      const body = frame.querySelector(".md.page-body");
      const scroll = frame.closest(".page-scroll");
      const paragraph = body.querySelectorAll("p")[1];
      const fullLines = [];
      for (const p of body.querySelectorAll("p")) {
        const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        let y, count = 0;
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          for (let i = 0; i < text.length; i++) {
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            const top = range.getBoundingClientRect().top;
            if (y !== undefined && Math.abs(y - top) > 3) {
              fullLines.push(count);
              count = 0;
            }
            y = top;
            count++;
          }
        }
      }
      const update = async (change) => {
        store.set(change);
        await new Promise((done) => requestAnimationFrame(done));
      };
      const first = () => [...body.querySelectorAll(".md-block")]
        .find((b) => b.getBoundingClientRect().bottom > scroll.getBoundingClientRect().top + 4);
      scroll.scrollTop = Math.min(280, (scroll.scrollHeight - scroll.clientHeight) / 2);
      const passage = first();
      const geometry = () => {
        const rect = frame.getBoundingClientRect();
        const target = paragraph.getBoundingClientRect();
        const mark = frame.querySelector('g[data-key="reading-probe"]')?.getBoundingClientRect();
        return {
          width: body.clientWidth, frame: frame.scrollWidth,
          held: first() === passage, offset: passage.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
          x: target.left - rect.left, y: target.top - rect.top,
          dx: mark && mark.left - target.left, dy: mark && mark.top - target.top,
        };
      };
      const reading = geometry();
      try {
        await update({ tool: "pen" });
        const pen = geometry();
        // Re-display a stored stroke 14 px into the real paragraph, then
        // remove it. Never post the synthetic overlay to the annotation API.
        await update({ tool: "read", notes: [...notes, {
          annotation_id: "reading-probe", client_key: "reading-probe", path: source.path, doc_blob: source.hash,
          tool: "pen", status: "sent", instruction: "Check this paragraph",
          ink: {
            paths: [`M${pen.x + 14} ${pen.y + 12} l31 8 l23 -10`],
            frame: { width: frame.scrollWidth, height: frame.scrollHeight },
          },
        }] });
        const marked = geometry();
        await update({ notes });
        return { fullLines, reading, pen, marked, back: geometry() };
      } finally {
        await update({ notes, tool });
        scroll.scrollTop = 0;
      }
    });
    const { fullLines, reading, pen, marked, back } = result;
    const mean = fullLines.reduce((a, b) => a + b, 0) / fullLines.length;
    assert.ok(mean >= 55 && mean <= 75, "mean characters per full line " + mean);
    assert.ok(pen.width > reading.width && pen.width === marked.width && back.width === reading.width);
    for (const state of [pen, marked, back]) {
      assert.ok(state.frame === reading.frame && state.held && Math.abs(state.offset - reading.offset) < 2,
        "kept the reading anchor " + JSON.stringify(result));
    }
    assert.ok(Math.abs(marked.dx - 14) < 1 && Math.abs(marked.dy - 10) < 1, "mark kept its text coordinates");
  });

  const before = await page.evaluate(() => window.roomsStore.get().page.hash);
  writeFileSync(file, original.replace(OLD, NEW));
  fx.app.watcher.emit(NOTE);
  await page.waitForFunction((h) => window.roomsStore.get().page?.hash && window.roomsStore.get().page.hash !== h, before, { timeout: 15_000 });

  await step("change review shows before → after with the exact passage", async () => {
    await page.evaluate(async ([path, hash]) => (await import("/web/ui/menus.ts")).openRoomsChange(path, hash), [NOTE, before]);
    const box = page.locator('.rooms-change[data-state="change"]');
    await box.waitFor({ timeout: 10_000 });
    const text = await box.innerText();
    assert.match(text, /Review change/);
    assert.match(text, /Before ·/);
    assert.match(text, /After ·/);
    assert(text.includes(OLD), "before passage missing");
    assert(text.includes(NEW), "after passage missing");
    assert.doesNotMatch(text, /because|answered|your answer/i, "no causal attribution");
    for (const name of ["Open note", "Comment on this change", "History"]) {
      await box.getByRole("button", { name, exact: true }).waitFor();
    }
  });

  await step("comment on the change opens an anchored comment with its audience", async () => {
    await page.locator(".rooms-change").getByRole("button", { name: "Comment on this change" }).click();
    const pop = page.locator(".comment-pop");
    await pop.waitFor({ timeout: 10_000 });
    assert.match(await pop.locator(".target").innerText(), /Sam proposed March 9/);
    assert.match(await pop.locator(".comment-audience").innerText(), /Drafts are private to you/);
    await page.keyboard.press("Escape");
    await pop.waitFor({ state: "detached" });
  });

  await step("multi-block changes cannot silently attach a comment to the first paragraph", async () => {
    const anchored = await page.evaluate(async (path) => {
      const blocks = document.querySelectorAll(".page-frame .page-body p[data-line]");
      const start = Number(blocks[0].dataset.line.split("-")[0]);
      const end = Number(blocks[1].dataset.line.split("-")[1]);
      if (!(end > start)) throw Error("Expected two distinct paragraphs");
      return (await import("/web/ui/comments.ts")).commentOnLines(path, [start, end]);
    }, NOTE);
    assert.equal(anchored, false);
    assert.equal(await page.locator(".comment-pop").count(), 0);
  });

  await step("a version that was not kept falls back to History", async () => {
    await page.evaluate(async ([path]) => (await import("/web/ui/menus.ts")).openRoomsChange(path, "f".repeat(64)), [NOTE]);
    await page.locator(".page-ver-menu").waitFor({ timeout: 10_000 });
    await page.keyboard.press("Escape");
  });

  await step("an unreadable file shows no metadata", async () => {
    await page.evaluate(async () => (await import("/web/ui/menus.ts")).openRoomsChange("Projects/Gone/Missing.md", "a".repeat(64)));
    const box = page.locator('.rooms-change[data-state="unavailable"]');
    await box.waitFor({ timeout: 10_000 });
    assert.doesNotMatch(await box.innerText(), /Missing|Projects/);
    await page.keyboard.press("Escape");
  });

  await step("an edit conflict keeps both lines and the local draft", async () => {
    await page.locator(".room-page-name .edit-btn").click();
    const area = page.locator(".page-editor-input");
    await area.waitFor();
    const draft = (await area.inputValue()).replace(NEW, "Finish testing on March 11. Check tablet layouts too.");
    await area.fill(draft);
    writeFileSync(file, original.replace(OLD, "Mobile QA moved to March 10 by an outside edit."));
    fx.app.watcher.emit(NOTE);
    await page.locator(".page-editor-stale:not(.hidden)").waitFor({ timeout: 15_000 });
    await page.locator(".page-editor-bar").getByRole("button", { name: "Save" }).click();
    const box = page.locator(".rooms-conflict");
    await box.waitFor({ timeout: 10_000 });
    const text = await box.innerText();
    assert(text.includes("Finish testing on March 11. Check tablet layouts too."), "draft line missing");
    assert(text.includes("Mobile QA moved to March 10 by an outside edit."), "vault line missing");
    assert.equal(readFileSync(file, "utf8").includes("Finish testing"), false, "nothing was saved");
    await box.getByRole("button", { name: "Read the latest version" }).click();
    await page.locator(".rooms-kept-draft").waitFor({ timeout: 5_000 });
    await page.locator(".rooms-kept-draft").getByRole("button", { name: "Return to my draft" }).click();
    await area.waitFor();
    assert.equal(await page.locator(".page-editor-input").inputValue(), draft, "draft not restored");
    await page.locator(".page-editor-bar").getByRole("button", { name: "Save" }).click();
    await page.locator(".rooms-conflict").waitFor({ timeout: 10_000 });
    await page.locator(".rooms-conflict").getByRole("button", { name: "Return to my draft" }).click();
  });

  await step("level switches replace history inside the project", async () => {
    await page.evaluate(() => window.roomsStore.set({ editingPage: false }));
    await page.evaluate(() => { location.hash = "#/"; });
    await page.waitForFunction(() => window.roomsStore.get().route.view === "today");
    await openNote(page);
    const length = await page.evaluate(() => history.length);
    await page.locator('.level-seg [data-level="sources"]').click();
    await page.waitForFunction(() => window.roomsStore.get().route.view === "sources");
    await page.locator('.level-seg [data-level="notes"]').click();
    await page.waitForFunction(() => window.roomsStore.get().route.view === "page");
    assert.equal(await page.evaluate(() => history.length), length, "level switch pushed history");
    await page.goBack();
    await page.waitForFunction(() => window.roomsStore.get().route.view === "today", null, { timeout: 5_000 });
  });

  await step("with the trial off the old experience stays", async () => {
    const off = await context.newPage();
    await off.goto(`${fx.origin}/?rooms=off#/`);
    await exposeStore(off);
    await openNote(off);
    assert.equal(await off.locator(".rooms-history-btn").count(), 0);
    assert.equal(await off.evaluate(() => document.documentElement.dataset.rooms ?? ""), "");
    await off.close();
  });
  // A modal can fit the viewport while its passages and actions bleed out
  // through the shell's padding. Check their actual boxes in each segment.
  writeFileSync(file, original.replace(OLD, NEW).replace("Content lock on March 6, owned by Sam.", "Jo confirmed the copy on March 6."));
  fx.app.scan();
  for (const [view, width, height] of [
    ["phone", 393, 852], ["large type", 320, 568], ["book", 951, 620], ["laptop", 669, 867], ["desktop", 1440, 900],
  ]) {
    await step(view + " review and conflict stay inside the dialog, with both passages reachable", async () => {
      const segments = view === "book"
        ? [{ left: 0, top: 0, width: 464, height }, { left: 487, top: 0, width: 464, height }]
        : view === "laptop"
          ? [{ left: 0, top: 0, height: 424, width }, { left: 0, top: 444, height: 423, width }]
          : null;
      const { page: p, ctx, errors: issues } = await fx.connect(browser, {
        width, height, hasTouch: width < 1200, isMobile: width < 1200,
        init: (tab) => tab.addInitScript((segments) => {
          if (segments) Object.defineProperty(window, "viewport", { configurable: true, value: { segments } });
        }, segments),
      });
      try {
        await p.locator(".rooms-home").first().waitFor();
        if (view === "large type") await p.evaluate(() => document.documentElement.style.setProperty("font-size", "32px", "important"));
        await p.evaluate(async ([path, hash]) => (await import("/web/ui/menus.ts")).openRoomsChange(path, hash), [NOTE, before]);
        const dialog = p.getByRole("dialog");
        const checkFit = async () => {
          await dialog.waitFor();
          const info = await dialog.evaluate(async (el) => {
            await Promise.allSettled(el.getAnimations().map((a) => a.finished));
            const box = el.getBoundingClientRect();
            const outside = Array.from(el.querySelectorAll(".rooms-passage, h3, button")).filter((node) => {
              const r = node.getBoundingClientRect();
              return r.width && (r.left < box.left - 1 || r.right > box.right + 1 || (node.tagName === "BUTTON" && r.height < 44));
            });
            return {
              mode: document.documentElement.dataset.duoMode,
              left: box.left, right: box.right, top: box.top, bottom: box.bottom,
              extra: el.scrollWidth - el.clientWidth, outside: outside.map((node) => node.className),
            };
          });
          assert.deepEqual(info.outside, []);
          assert.ok(info.extra <= 1 && info.left >= 0 && info.right <= width && info.top >= 0 && info.bottom <= height, JSON.stringify(info));
          if (view === "book") assert.ok(info.mode === "folded-book" && info.right <= 464, JSON.stringify(info));
          if (view === "laptop") assert.ok(info.mode === "folded-l" && info.top >= 444, JSON.stringify(info));
          assert.equal(await dialog.locator(".rooms-change-title button").evaluate((el) => el === document.activeElement), true);
        };
        await checkFit();
        const pairs = dialog.locator(".rooms-change-pair");
        assert.equal(await pairs.count(), 2, "both independent changes are available");
        const context = pairs.first().getByRole("button", { name: "Show context" });
        assert.equal(await pairs.first().locator(".rooms-passage-ctx:visible").count(), 0);
        assert.ok(await pairs.first().locator(".rooms-passage mark").count() >= 1);
        await context.click();
        assert.ok(await pairs.first().locator(".rooms-passage-ctx:visible").count() > 0);
        await pairs.first().getByRole("button", { name: "Hide context" }).click();
        await pairs.last().getByRole("button", { name: /Comment on this change/ }).click();
        await p.locator(".comment-pop").waitFor();
        assert.match(await p.locator(".comment-pop .target").innerText(), /Jo confirmed/);
        await p.keyboard.press("Escape");
        await p.evaluate(async ({ path, draft }) => (await import("/web/ui/rooms-reading.ts")).openEditConflict({
          path, draft, onReadLatest() {}, onReturn() {}, async onSaveOver() {},
        }), { path: NOTE, draft: original.replace(OLD, "A long label " + "unbroken".repeat(32)) });
        await checkFit();
        const restore = dialog.getByRole("button", { name: "Replace with my draft" });
        await restore.scrollIntoViewIfNeeded();
        assert.ok(await restore.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        }), "the end of the dialog scrolls fully into view");
        await dialog.getByRole("button", { name: "Close review" }).click();
        assert.equal(await dialog.count(), 0);
        assert.deepEqual(issues, []);
      } finally { await ctx.close(); }
    });
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
const failed = results.filter(([mark]) => mark === "✖").length;
console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
