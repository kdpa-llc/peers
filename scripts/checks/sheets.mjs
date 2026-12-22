/**
 * Phone sheets and menus: close by button, backdrop, Escape, browser Back and
 * swipe where supported; no touch falling through; focus returns to the opener;
 * virtual keyboard never hides the field; stalled exit motion still finishes;
 * plus tablet drawer/Team-peek overlay inertness and Escape layering.
 */
import assert from "node:assert/strict";
import { fixture, plan, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const deadline = setTimeout(() => { console.error("Sheets check timed out"); process.exit(1); }, 150_000);
deadline.unref();

const NOTE_HASH = "#/p/" + plan.split("/").map(encodeURIComponent).join("/");
const STEP = 10_000;

function installKeyboardMock(page) {
  return page.addInitScript(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const nativeHeight = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")?.get;
    let override = null;
    Object.defineProperty(vv, "height", {
      configurable: true,
      get() { return override ?? (nativeHeight ? nativeHeight.call(vv) : window.innerHeight); },
    });
    window.__setKeyboardHeight = (height) => {
      override = height;
      vv.dispatchEvent(new Event("resize"));
    };
  });
}

async function setKeyboard(page, height) {
  await page.evaluate((h) => window.__setKeyboardHeight?.(h), height);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function swipeDown(page, handleSelector, fraction, holdMs = 0) {
  await page.evaluate(async ({ sel, frac, hold }) => {
    const handle = document.querySelector(sel);
    if (!handle) throw new Error(`Missing swipe handle ${sel}`);
    const sheet = handle.closest(".rc-sheet, .rsp-sheet, .bot-pane, .rt-sheet") ?? handle.parentElement;
    const r = handle.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + Math.min(8, r.height / 2);
    const dy = (sheet?.offsetHeight || 400) * frac;
    const base = { pointerId: 1, pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true };
    handle.dispatchEvent(new PointerEvent("pointerdown", { ...base, clientX: x, clientY: y }));
    handle.dispatchEvent(new PointerEvent("pointermove", { ...base, clientX: x, clientY: y + dy / 2 }));
    handle.dispatchEvent(new PointerEvent("pointermove", { ...base, clientX: x, clientY: y + dy }));
    if (hold > 0) await new Promise((resolve) => setTimeout(resolve, hold));
    handle.dispatchEvent(new PointerEvent("pointerup", { ...base, clientX: x, clientY: y + dy }));
  }, { sel: handleSelector, frac: fraction, hold: holdMs });
}

async function assertNoFallthroughTap(page, scrimSelector, behindSelector, tapPoint) {
  await page.evaluate((sel) => {
    window.__fallthroughHits = 0;
    const el = document.querySelector(sel);
    if (el) el.addEventListener("click", () => { window.__fallthroughHits++; }, { once: true });
  }, behindSelector);
  if (tapPoint) {
    await page.touchscreen.tap(tapPoint.x, tapPoint.y);
  } else {
    const box = await page.locator(scrimSelector).boundingBox();
    assert.ok(box, `expected visible scrim ${scrimSelector}`);
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 24);
  }
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const hits = await page.evaluate(() => window.__fallthroughHits);
  assert.equal(hits, 0, `backdrop tap on ${scrimSelector} fell through to ${behindSelector}`);
}

async function assertFocusMatches(page, selector, label) {
  await page.waitForFunction(
    (sel) => Boolean(document.activeElement?.matches(sel)),
    selector,
    { timeout: STEP },
  ).catch(async (cause) => {
    const actual = await page.evaluate(() => {
      const a = document.activeElement;
      return a ? `${a.tagName.toLowerCase()}.${[...a.classList].join(".")}[aria-label="${a.getAttribute("aria-label") ?? ""}"]` : "null";
    });
    throw new Error(`${label}: expected focus on ${selector}, got ${actual}`, { cause });
  });
}

async function assertFieldAboveKeyboard(page, fieldSelector, kbHeight, label) {
  const box = await page.locator(fieldSelector).boundingBox();
  assert.ok(box && box.height > 0, `${label}: field ${fieldSelector} not visible with keyboard open`);
  assert.ok(box.y >= -1 && box.y + box.height <= kbHeight + 1,
    `${label}: keyboard (${kbHeight}px) hid ${fieldSelector} (box ${JSON.stringify(box)})`);
}

const fx = await fixture();
const browser = await playwright()[engine].launch();

try {
  // ------------------------------------------------------------------ 1. Phone sheets: New, Spaces, Tasks
  {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 393,
      height: 852,
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
      init: installKeyboardMock,
    });
    try {
      await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });

      // 1a. New sheet (.rc-sheet): button, backdrop (no fall-through), Escape, swipe (snap-back + close), keyboard.
      const newOpener = ".tabbar .tab-new";
      const openNew = async () => {
        await page.locator(newOpener).tap();
        await page.locator(".rc-sheet .rc-input").waitFor({ timeout: STEP });
      };

      // Close by button
      await openNew();
      assert.equal(await page.locator('[data-peers-app="1"]').evaluate((el) => el.inert), true, "New sheet must make app inert");
      await page.locator(".rc-sheet .rc-close").tap();
      await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });
      assert.equal(await page.locator('[data-peers-app="1"]').evaluate((el) => el.inert), false);
      await assertFocusMatches(page, newOpener, "New sheet close button");

      // Close by backdrop without fall-through
      await openNew();
      await assertNoFallthroughTap(page, ".rc-scrim", ".rooms-home .room-choice");
      await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, newOpener, "New sheet backdrop");

      // Close by Escape
      await openNew();
      await page.keyboard.press("Escape");
      await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, newOpener, "New sheet Escape");

      // Short swipe snaps back; full swipe (>25%) closes
      await openNew();
      await swipeDown(page, ".rc-sheet .rc-handle", 0.08);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.equal(await page.locator(".rc-sheet").isVisible(), true, "short drag should keep New sheet open");
      await swipeDown(page, ".rc-sheet .rc-handle", 0.45);
      await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, newOpener, "New sheet swipe");

      // Virtual keyboard does not hide field or primary action
      await openNew();
      await setKeyboard(page, 340);
      await page.locator(".rc-sheet.kb-open").waitFor({ timeout: STEP });
      await assertFieldAboveKeyboard(page, ".rc-sheet .rc-input", 340, "New sheet input");
      await assertFieldAboveKeyboard(page, ".rc-sheet .rc-primary", 340, "New sheet primary button");
      await setKeyboard(page, null);
      await page.keyboard.press("Escape");
      await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });

      // 1b. Spaces sheet (.rsp-sheet): button, backdrop (no fall-through), Escape, swipe, keyboard.
      const spacesOpener = ".room-spaces-all";
      const openSpaces = async () => {
        await page.locator(spacesOpener).tap();
        await page.locator(".rsp-sheet .rsp-search").waitFor({ timeout: STEP });
      };

      await openSpaces();
      assert.equal(await page.locator('[data-peers-app="1"]').evaluate((el) => el.inert), true, "Spaces sheet must make app inert");
      await page.locator(".rsp-sheet .rsp-close").tap();
      await page.locator(".rsp-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, spacesOpener, "Spaces sheet close button");

      await openSpaces();
      await assertNoFallthroughTap(page, ".rsp-scrim", ".rooms-home .room-choice");
      await page.locator(".rsp-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, spacesOpener, "Spaces sheet backdrop");

      await openSpaces();
      await page.keyboard.press("Escape");
      await page.locator(".rsp-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, spacesOpener, "Spaces sheet Escape");

      await openSpaces();
      await swipeDown(page, ".rsp-sheet .rsp-handle", 0.45);
      await page.locator(".rsp-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, spacesOpener, "Spaces sheet swipe");

      await openSpaces();
      await setKeyboard(page, 340);
      await page.locator(".rsp-sheet.kb-open").waitFor({ timeout: STEP });
      await assertFieldAboveKeyboard(page, ".rsp-sheet .rsp-search", 340, "Spaces sheet search");
      await setKeyboard(page, null);
      await page.keyboard.press("Escape");
      await page.locator(".rsp-sheet").waitFor({ state: "detached", timeout: STEP });

      // 1c. Task detail sheet (.rt-sheet): button, backdrop (no fall-through), Escape, browser Back.
      await page.evaluate(() => { location.hash = "#/tasks"; });
      const taskRow = ".rooms-tasks .rt-row-main";
      await page.locator(taskRow).first().waitFor({ timeout: STEP });
      const openTask = async () => {
        await page.locator(taskRow).first().tap();
        await page.locator(".rt-sheet").waitFor({ timeout: STEP });
      };

      await openTask();
      assert.equal(await page.locator('[data-peers-app="1"]').evaluate((el) => el.inert), true, "Task sheet must make app inert");
      await page.locator(".rt-sheet .rt-detail-close").tap();
      await page.locator(".rt-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, taskRow, "Task sheet close button");

      await openTask();
      await assertNoFallthroughTap(page, ".rt-sheet-scrim", ".rooms-tasks .rt-row-main");
      await page.locator(".rt-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, taskRow, "Task sheet backdrop");

      await openTask();
      await page.keyboard.press("Escape");
      await page.locator(".rt-sheet").waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, taskRow, "Task sheet Escape");

      await openTask();
      await page.goBack();
      await page.locator(".rt-sheet").waitFor({ state: "detached", timeout: STEP });
      assert.equal(await page.locator('[data-peers-app="1"]').evaluate((el) => el.inert), false, "Back released inert on Task sheet");

      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · phone New, Spaces, and Task sheets (button/backdrop/Escape/Back/swipe/focus/keyboard)`);
    } catch (err) {
      await shot(page, `sheets-home-tasks-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }

  // ------------------------------------------------------------------ 2. Chat sheet, Note menus, History sheet, Comment sheet
  {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 393,
      height: 852,
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
      init: installKeyboardMock,
    });
    try {
      await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });
      const goToNote = async () => {
        await page.evaluate((h) => { location.hash = h; }, NOTE_HASH);
        await page.locator(".page-body [data-line]").first().waitFor({ timeout: STEP });
        await page.locator(".dock .field:visible").waitFor({ timeout: STEP });
      };
      await goToNote();

      // 2a. Chat sheet (.bot-pane): button, backdrop (no fall-through), Escape, swipe, keyboard, browser Back.
      const chatOpener = ".dock .field";
      const openChat = async () => {
        await page.locator(chatOpener).tap();
        await page.locator('.bot-pane[aria-modal="true"] .composer textarea').waitFor({ timeout: STEP });
      };
      const waitChatClosed = () => page.waitForFunction(
        () => !document.querySelector('.bot-pane[aria-modal="true"]'),
        null,
        { timeout: STEP },
      );

      await openChat();
      assert.equal(await page.locator(".page-pane").evaluate((el) => el.inert), true, "Chat sheet must make note inert");
      await page.locator('.bot-pane [aria-label="Close chat"]').tap();
      await waitChatClosed();
      assert.equal(await page.locator(".page-pane").evaluate((el) => el.inert), false);
      await assertFocusMatches(page, chatOpener, "Chat sheet close button");

      await openChat();
      await assertNoFallthroughTap(page, ".chat-scrim", ".page-body");
      await waitChatClosed();
      await assertFocusMatches(page, chatOpener, "Chat sheet backdrop");

      await openChat();
      await page.keyboard.press("Escape");
      await waitChatClosed();
      await assertFocusMatches(page, chatOpener, "Chat sheet Escape");

      // Short slow swipe snaps back; >25% closes; drag off screen (>100%) finishes immediately.
      await openChat();
      await swipeDown(page, ".bot-pane .sheet-handle", 0.08, 160);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.equal(await page.locator('.bot-pane[aria-modal="true"]').count(), 1, "short drag should keep Chat sheet open");
      await swipeDown(page, ".bot-pane .sheet-handle", 0.45);
      await waitChatClosed();
      await assertFocusMatches(page, chatOpener, "Chat sheet swipe");

      await openChat();
      await swipeDown(page, ".bot-pane .bot-head", 1.1);
      await waitChatClosed();
      await assertFocusMatches(page, chatOpener, "Chat sheet drag off screen");

      // A menu opened from inside the sheet gives the focus back to its button, not to the sheet around it.
      await openChat();
      const chatMore = '.bot-head button[aria-label="More"]';
      await page.locator(chatMore).tap();
      await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
      await page.keyboard.press("Escape");
      await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, chatMore, "Chat More menu Escape");
      await page.keyboard.press("Escape");
      await waitChatClosed();

      // Virtual keyboard does not hide composer textarea or Send button.
      await openChat();
      await setKeyboard(page, 340);
      await page.locator(".bot-pane.kb-open").waitFor({ timeout: STEP });
      await assertFieldAboveKeyboard(page, ".bot-pane .composer textarea", 340, "Chat composer");
      await assertFieldAboveKeyboard(page, ".bot-pane .send-btn", 340, "Chat Send button");
      await setKeyboard(page, null);
      await page.keyboard.press("Escape");
      await waitChatClosed();

      // Browser Back while chat sheet is open navigates away and closes sheet cleanly.
      await openChat();
      await page.goBack();
      await waitChatClosed();
      assert.equal(await page.locator(".page-pane").evaluate((el) => el.inert), false, "Back released inert on Chat sheet");

      await goToNote();

      // 2b. Note More menu (.menu.sheet[role="menu"]): backdrop (no fall-through) & Escape + focus return.
      const moreOpener = '.page-head button[aria-label="More"]';
      await page.locator(moreOpener).tap();
      await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
      await assertNoFallthroughTap(page, ".scrim", ".page-body");
      await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, moreOpener, "Note More menu backdrop");

      await page.locator(moreOpener).focus();
      await page.keyboard.press("Enter");
      await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
      await page.keyboard.press("Escape");
      await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });
      await assertFocusMatches(page, moreOpener, "Note More menu Escape");

      // 2c. History sheet (.page-ver-menu.sheet): backdrop (no fall-through), Escape + focus return, browser Back.
      const histOpener = ".rooms-history-btn";
      if (await page.locator(histOpener).isVisible()) {
        await page.locator(histOpener).tap();
        await page.locator(".page-ver-menu").waitFor({ timeout: STEP });
        await assertNoFallthroughTap(page, ".scrim", ".page-body");
        await page.locator(".page-ver-menu").waitFor({ state: "detached", timeout: STEP });
        await assertFocusMatches(page, histOpener, "History sheet backdrop");

        await page.locator(histOpener).focus();
        await page.keyboard.press("Enter");
        await page.locator(".page-ver-menu").waitFor({ timeout: STEP });
        await page.keyboard.press("Escape");
        await page.locator(".page-ver-menu").waitFor({ state: "detached", timeout: STEP });
        await assertFocusMatches(page, histOpener, "History sheet Escape");

        await page.locator(histOpener).tap();
        await page.locator(".page-ver-menu").waitFor({ timeout: STEP });
        await page.goBack();
        await page.locator(".page-ver-menu").waitFor({ state: "detached", timeout: STEP });
        await goToNote();
      }

      // 2d. Comment sheet (.comment-pop): Add to batch button, outside tap, Escape, browser Back, keyboard.
      const openComment = async () => {
        if (!(await page.locator(".dock.is-active").count())) {
          await page.locator(".dock .comment-btn:visible, .room-note-comment:visible").first().tap();
          await page.locator(".dock.is-active").waitFor({ state: "attached", timeout: STEP });
        }
        await page.locator(".page-body .md-block").filter({ hasText: "Content locks on March 6." }).first().tap();
        await page.locator(".comment-pop textarea").waitFor({ timeout: STEP });
      };

      await openComment();
      await setKeyboard(page, 340);
      await assertFieldAboveKeyboard(page, ".comment-pop textarea", 340, "Comment sheet textarea");
      await setKeyboard(page, null);
      await page.locator(".comment-pop textarea").fill("Check this date");
      await page.locator(".comment-pop").getByRole("button", { name: "Add to batch" }).tap();
      await page.locator(".comment-pop").waitFor({ state: "detached", timeout: STEP });

      await openComment();
      await page.keyboard.press("Escape");
      await page.locator(".comment-pop").waitFor({ state: "detached", timeout: STEP });

      await openComment();
      await page.touchscreen.tap(24, 24);
      await page.locator(".comment-pop").waitFor({ state: "detached", timeout: STEP });

      await openComment();
      await page.goBack();
      await page.locator(".comment-pop").waitFor({ state: "detached", timeout: STEP });

      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · phone Chat sheet, menus, History sheet, and Comment sheet`);
    } catch (err) {
      await shot(page, `sheets-note-chat-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }

  // ------------------------------------------------------------------ 3. Stalled exit motion & reopen mid-close (animations on)
  {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 393,
      height: 852,
      hasTouch: true,
      isMobile: true,
      reducedMotion: "no-preference",
      init: installKeyboardMock,
    });
    try {
      await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });

      // 3a. New sheet: stalled exit animation still finishes cleanly and preserves draft.
      await page.locator(".tabbar .tab-new").tap();
      await page.locator(".rc-sheet .rc-input").waitFor({ timeout: STEP });
      await page.locator(".rc-sheet .rc-input").fill("Keep draft on stalled close");
      await page.waitForFunction(() => [".rc-sheet", ".rc-scrim"].every((s) =>
        document.querySelector(s)?.getAnimations().every((a) => a.playState !== "running")));
      const newStalled = await page.evaluate(async () => {
        const sheet = document.querySelector(".rc-sheet");
        const scrim = document.querySelector(".rc-scrim");
        const swallow = (e) => { if (e.target === sheet || e.target === scrim) e.stopImmediatePropagation(); };
        document.addEventListener("transitionend", swallow, true);
        document.addEventListener("transitioncancel", swallow, true);
        try {
          const t0 = performance.now();
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          for (const a of [...sheet.getAnimations(), ...scrim.getAnimations()]) a.pause();
          while ((sheet.isConnected || scrim.isConnected) && performance.now() - t0 < 1200) {
            await new Promise((r) => setTimeout(r, 15));
          }
          return {
            gone: !sheet.isConnected && !scrim.isConnected,
            inert: document.querySelector('[data-peers-app="1"]')?.inert,
            ms: Math.round(performance.now() - t0),
          };
        } finally {
          document.removeEventListener("transitionend", swallow, true);
          document.removeEventListener("transitioncancel", swallow, true);
        }
      });
      assert.equal(newStalled.gone, true, `stalled New sheet never closed (${JSON.stringify(newStalled)})`);
      assert.equal(newStalled.inert, false, "stalled New sheet left app inert");
      await assertFocusMatches(page, ".tabbar .tab-new", "stalled New sheet focus");
      await page.locator(".tabbar .tab-new").tap();
      await page.locator(".rc-sheet .rc-input").waitFor({ timeout: STEP });
      assert.equal(await page.locator(".rc-sheet .rc-input").inputValue(), "Keep draft on stalled close");
      await page.keyboard.press("Escape");
      await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });

      // 3b. Chat sheet: stalled exit animation + keyboard dismissal mid-close still closes and returns focus.
      await page.evaluate((h) => { location.hash = h; }, NOTE_HASH);
      await page.locator(".dock .field:visible").waitFor({ timeout: STEP });
      await page.locator(".dock .field").tap();
      await page.locator('.bot-pane[aria-modal="true"] .composer textarea').waitFor({ timeout: STEP });
      await page.locator(".bot-pane .composer textarea").fill("Chat draft survives close");
      await page.waitForFunction(() => [".bot-pane", ".chat-scrim"].every((s) =>
        document.querySelector(s)?.getAnimations().every((a) => a.playState !== "running")));
      await setKeyboard(page, 350);
      const chatStalled = await page.evaluate(async () => {
        const pane = document.querySelector(".bot-pane");
        const scrim = document.querySelector(".chat-scrim");
        const input = pane.querySelector(".composer textarea");
        const swallow = (e) => { if (e.target === pane || e.target === scrim) e.stopImmediatePropagation(); };
        document.addEventListener("transitionend", swallow, true);
        document.addEventListener("transitioncancel", swallow, true);
        try {
          const t0 = performance.now();
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          for (const a of [...pane.getAnimations(), ...scrim.getAnimations()]) a.pause();
          await new Promise((r) => setTimeout(r, 35));
          input.blur();
          window.__setKeyboardHeight?.(null);
          while (pane.hasAttribute("aria-modal") && performance.now() - t0 < 1200) {
            await new Promise((r) => setTimeout(r, 15));
          }
          return {
            gone: !pane.hasAttribute("aria-modal") && getComputedStyle(scrim).display === "none",
            inert: document.querySelector(".page-pane")?.inert,
            ms: Math.round(performance.now() - t0),
          };
        } finally {
          document.removeEventListener("transitionend", swallow, true);
          document.removeEventListener("transitioncancel", swallow, true);
        }
      });
      assert.equal(chatStalled.gone, true, `stalled Chat sheet never closed (${JSON.stringify(chatStalled)})`);
      assert.equal(chatStalled.inert, false, "stalled Chat sheet left note inert");
      await assertFocusMatches(page, ".dock .field", "stalled Chat sheet focus");

      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · stalled sheet exit motion fallback and keyboard-down close`);
    } catch (err) {
      await shot(page, `sheets-stalled-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }

  // ------------------------------------------------------------------ 4. Tablet (1000x850) drawer + Team peek layering
  {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1000,
      height: 850,
      reducedMotion: "reduce",
      hash: NOTE_HASH,
    });
    try {
      await page.locator(".page-body [data-line]").first().waitFor({ timeout: STEP });
      // Wait for initial layout: if companion drawer auto-opened, close it so we exercise opening via dock.
      await page.waitForFunction(
        () => Boolean(document.querySelector("#app.companion-open") || document.querySelector(".companion-dock")),
        null,
        { timeout: STEP },
      );
      if (await page.locator("#app.companion-open").count()) {
        await page.keyboard.press("Escape");
      }
      await page.locator("#app:not(.companion-open) .companion-dock").waitFor({ timeout: STEP });

      await page.locator(".companion-dock").click();
      await assertFocusMatches(page, ".bot-pane .composer textarea", "tablet chat drawer open");
      assert.equal(await page.locator("main.page-pane").evaluate((el) => el.inert), true, "drawer makes canvas inert");
      assert.equal(await page.locator(".bot-pane").evaluate((el) => el.inert), false, "drawer itself is active");

      for (const key of ["Tab", "Tab", "Shift+Tab"]) {
        await page.keyboard.press(key);
        const inCanvas = await page.evaluate(() => Boolean(document.activeElement?.closest("main.page-pane")));
        assert.equal(inCanvas, false, "Tab escaped tablet drawer into inert canvas");
      }

      // Opening Team peek above the drawer makes BOTH canvas and drawer inert.
      await page.locator(".app-rail .ar-toggle").click();
      await page.locator("#app.panel-peek").waitFor({ timeout: STEP });
      assert.equal(await page.locator("main.page-pane").evaluate((el) => el.inert), true);
      assert.equal(await page.locator(".bot-pane").evaluate((el) => el.inert), true, "Team peek must make chat drawer inert");

      // First Escape closes Team peek only and returns focus to Team toggle.
      await page.keyboard.press("Escape");
      await assertFocusMatches(page, ".app-rail .ar-toggle", "tablet Escape Team peek");
      assert.equal(await page.locator("#app.companion-open:not(.panel-peek)").count(), 1);
      assert.equal(await page.locator(".bot-pane").evaluate((el) => el.inert), false);
      assert.equal(await page.locator("main.page-pane").evaluate((el) => el.inert), true);

      // Second Escape closes chat drawer and returns focus to companion dock.
      await page.locator(".bot-pane .composer textarea").focus();
      await page.keyboard.press("Escape");
      await assertFocusMatches(page, ".companion-dock", "tablet Escape chat drawer");
      assert.equal(await page.locator("main.page-pane").evaluate((el) => el.inert), false);
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · tablet drawer and Team peek overlay inertness & Escape layering`);
    } catch (err) {
      await shot(page, `sheets-tablet-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
