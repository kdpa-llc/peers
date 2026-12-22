/** Real keyboard events through sheet entry, exit and subsequent navigation.
 * PEERS_ROOMS_VIDEO=/tmp/rooms-motion keeps the optional scripted recordings. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const engine = process.env.ROOMS_BROWSER || "chromium";
const videoDir = process.env.PEERS_ROOMS_VIDEO;
const draft = "Plan the next kitchen visit";
const deadline = setTimeout(() => { throw Error("Rooms motion checks exceeded 120 seconds"); }, 120_000);

function bytes(vault) {
  return {
    inbox: readdirSync(join(vault, "Inbox")).sort(),
    garden: readFileSync(join(vault, "Projects/Garden beds.org")),
  };
}

async function settle(page, selector) {
  await page.locator(selector).waitFor({ state: "visible" });
  await page.waitForFunction((key) => {
    const sheet = document.querySelector(key);
    return sheet && !sheet.getAnimations().some((a) => a.playState === "running" || a.pending);
  }, selector, { timeout: 5000 });
}

async function dismiss(page, selector, opener, reduced) {
  await page.evaluate((key) => {
    // Observe the same Escape event after the component's capture listener,
    // before a frame can blur its last focused button or finish the animation.
    document.addEventListener("keydown", () => {
      const pane = document.querySelector(key);
      window.atDismissal = {
        held: document.querySelector('[data-peers-app="1"]').inert,
        inactive: pane.inert,
        focused: pane.contains(document.activeElement),
      };
    }, { capture: true, once: true });
  }, selector);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await page.locator(selector).waitFor({ state: "detached" });
  const state = await page.evaluate((key) => ({
    instant: window.atDismissal,
    unlocked: !document.querySelector('[data-peers-app="1"]').inert,
    transitions: window.sheetTransitions.filter((t) => t.selector === key),
  }), selector);
  assert.deepEqual(state.instant, { held: true, inactive: true, focused: false }, selector + " the first key retires the action");
  assert.ok(state.unlocked, selector + " released the app");
  assert.ok(await opener.evaluate((button) => button === document.activeElement), selector + " lost its opener");
  for (const out of [false, true]) {
    const seen = state.transitions.filter((t) => t.out === out).map((t) => t.prop);
    assert.ok(seen.includes(reduced ? "opacity" : "transform"), selector + " motion " + (out ? "out " : "in ") + JSON.stringify(state.transitions));
    if (reduced) assert.ok(seen.every((name) => name === "opacity"), selector + " must not travel");
  }
}

async function exercise(browser, width, reduced) {
  const phone = width < 820;
  const height = phone ? 852 : 900;
  const label = [engine, width, reduced ? "reduced" : "normal"].join("-");
  const fx = await fixture({ context: false });
  try {
    const { ctx, page, errors } = await fx.connect(browser, {
      hash: "#/tasks", width, height, hasTouch: phone,
      reducedMotion: reduced ? "reduce" : "no-preference",
      recordVideo: videoDir ? { dir: join(videoDir, label), size: { width: width + width % 2, height } } : undefined,
    });
    try {
      const before = bytes(fx.vault);
      const writes = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && (/^\/api\/(tasks\/|capture$)/.test(path) || path.endsWith("/messages"))) writes.push(path);
      });
      await page.locator(".rt-row-main").first().waitFor({ timeout: 25_000 });
      await page.evaluate(() => {
        window.sheetTransitions = [];
        document.addEventListener("transitionstart", (e) => {
          const el = e.target;
          if (!el.matches(".rc-sheet, .rt-sheet")) return;
          window.sheetTransitions.push({
            selector: el.matches(".rc-sheet") ? ".rc-sheet" : ".rt-sheet",
            out: el.matches(".is-out, .sheet-out"), prop: e.propertyName,
          });
        }, true);
      });
      const row = page.locator(".rt-row-main").first();
      assert.ok((await row.innerText()).includes("Order soil"), "check the task backed by the watched file");
      await row.press("Enter");
      if (phone) {
        await settle(page, ".rt-sheet");
        await page.locator(".rt-sheet .rt-action-row").first().focus();
        await dismiss(page, ".rt-sheet", row, reduced);
      } else {
        await page.locator(".rt-detail-pane .rt-action-row").first().focus();
        await page.keyboard.press("Escape");
        assert.ok(await row.evaluate((el) => el === document.activeElement), "desktop returns to the row");
      }
      const plus = page.locator(phone ? ".tab-new" : ".app-rail .room-new");
      await plus.press("Enter");
      await page.locator(".rc-input").fill(draft);
      await page.waitForFunction(() => {
        const button = document.querySelector(".rc-sheet .rc-primary");
        return button && !button.disabled && button.getAttribute("aria-disabled") !== "true";
      }, null, { timeout: 8000 });
      await settle(page, ".rc-sheet");
      await page.locator(".rc-primary").focus();
      await page.keyboard.press("d"); // an underlying Tasks shortcut must not complete the last row
      await dismiss(page, ".rc-sheet", plus, reduced);
      await plus.press("Enter");
      await settle(page, ".rc-sheet");
      assert.equal(await page.locator(".rc-input").inputValue(), draft, "preserved the unsaved draft");
      await page.keyboard.press("Escape");
      await page.locator(".rc-sheet").waitFor({ state: "detached" });
      assert.deepEqual(writes, [], "no action after dismissal or under a modal");
      assert.deepEqual(bytes(fx.vault), before, "no file changed");
      assert.deepEqual(errors, []);
      console.log(label + " task details, New, draft recovery and exit motion passed");
    } finally { await ctx.close(); }
  } finally { await fx.close(); }
}

try {
  const browser = await playwright()[engine].launch();
  try {
    for (const width of [393, 1440]) for (const reduced of [false, true]) await exercise(browser, width, reduced);
  } finally { await browser.close(); }
} finally { clearTimeout(deadline); }
