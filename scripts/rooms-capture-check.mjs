#!/usr/bin/env node
/**
 * Browser probe for the Rooms New sheet (?rooms=all) on a disposable demo vault copy:
 * - disabled: the plus still opens the legacy New sheet
 * - phone: Note / Tasks / Ask tabs, named destination, confirmed receipt, guarded undo
 * - Tasks: one checked write of two tasks to a chosen page
 * - Ask: names the agent and the vault-wide audience before sending
 * - a dropped write keeps the words, marks the plus on close and offers them back
 * - Escape closes and returns focus; 44px targets; no overflow at 320px
 * - desktop: the command bar's "New note" opens the same sheet as a dialog
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/rooms-capture-check.mjs
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const fx = await fixture({ prepare(root) {
  writeFileSync(join(root, "Inbox", "Errands.md"), "# Errands\n\n- [ ] Post the parcel\n");
} });
const { vault, origin } = fx;

/** The trial must load the actual stylesheet without help from the test. */
async function ensureStyles(page) {
  const linked = await page.evaluate(() => [...document.styleSheets].some((s) => /rooms-capture\.css|\/web\/rooms\/style\.css/.test(s.href ?? "")));
  assert.equal(linked, true, "the selected capture styles are loaded");
}

async function primaryText(page) {
  return (await page.locator(".rc-sheet .rc-primary").innerText()).trim();
}

async function run() {
  const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
  const notes = [];
  try {
    const { page, ctx, errors } = await fx.connect(browser, { rooms: "off", hasTouch: true, isMobile: true });
    const calls = [];
    page.on("response", async (r) => {
      if (!r.url().includes("/api/capture")) return;
      let body = "";
      try { body = (await r.text()).slice(0, 300); } catch { /* aborted */ }
      calls.push(`${r.request().method()} ${new URL(r.url()).pathname} ${r.status()} ${body}`);
    });
    globalThis.__diag = async () => {
      const text = await page.locator(".rc-sheet").innerText().catch(() => "(no sheet)");
      return `sheet:\n${text}\ncalls:\n${calls.join("\n")}\nerrors: ${errors.join("; ")}`;
    };

    // 1. Disabled: the legacy sheet still opens from the plus.
    await page.locator("button.tab-new").click();
    await page.waitForSelector(".new-sheet-scrim", { timeout: 5000 });
    assert.equal(await page.locator(".rc-sheet").count(), 0, "no Rooms sheet while disabled");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".new-sheet-scrim", { state: "detached", timeout: 5000 });
    notes.push("disabled: legacy New sheet");

    // 2. Enabled: Note to the inbox, confirmed receipt, undo.
    await page.goto(`${origin}/?rooms=all#/`, { waitUntil: "networkidle" });
    await ensureStyles(page);
    const plus = page.locator("button.tab-new");
    await plus.click();
    const sheet = page.locator(".rc-sheet[role='dialog']");
    await sheet.waitFor({ timeout: 5000 });
    assert.ok(await sheet.evaluate((el) => el.classList.contains("is-sheet")), "phone uses the bottom sheet form");
    assert.deepEqual(await page.locator(".rc-mode").allInnerTexts(), ["Note", "Tasks", "Ask"]);
    assert.equal(await page.locator("#rc-mode-note").getAttribute("aria-selected"), "true");
    const blankAction = sheet.getByRole("button", { name: "Write a note to save", exact: true });
    assert.ok(await blankAction.isDisabled(), "a blank note explains how to enable Save");
    // Refocusing the same node would conceal a lost selection, composition or
    // iOS tap. Observe the actual removals through typing and the async preview.
    const watch = await sheet.evaluateHandle((root) => {
      const removed = [];
      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) for (const node of m.removedNodes) {
          if (!(node instanceof Element)) continue;
          const controls = ".rc-mode, .rc-input, .rc-field-input";
          if (node.matches(controls) || node.querySelector(controls)) removed.push(node.className);
        }
      });
      observer.observe(root, { childList: true, subtree: true });
      return { removed, observer };
    });
    await page.locator(".rc-input").fill("Ideas for the garden\nRaised beds by the fence");
    await page.locator(".rc-field-input").fill("Ideas for the garden");
    await page.locator(".rc-field-input").evaluate((el) => el.setSelectionRange(6, 9));
    await sheet.locator(".rc-exact").waitFor({ timeout: 5000 });
    assert.deepEqual(await watch.evaluate(({ observer, removed }) => {
      observer.disconnect();
      const field = document.querySelector(".rc-field-input");
      return [removed, document.activeElement === field, field.selectionStart, field.selectionEnd];
    }), [[], true, 6, 9], "typing and preview preserve controls, focus and selection");
    await watch.dispose();
    await page.waitForFunction(() => /Save note/.test(document.querySelector(".rc-sheet .rc-primary")?.textContent ?? ""), null, { timeout: 5000 });
    const destText = await page.locator(".rc-dest").first().innerText();
    assert.match(destText, /Inbox/, "destination named before saving");
    const small = await page.evaluate(() => [...document.querySelectorAll(".rc-sheet button, .rc-sheet [role='tab'], .rc-sheet input, .rc-sheet textarea")]
      .filter((el) => el.getClientRects().length)
      .map((el) => ({ c: el.className, h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width }))
      .filter((r) => r.h < 44 || r.w < 44));
    assert.deepEqual(small, [], "every visible control is at least 44px");
    await page.locator(".rc-primary").click();
    await page.waitForSelector(".rc-receipt-path", { timeout: 8000 });
    const saved = join(vault, "Inbox", "Ideas for the garden.md");
    assert.ok(existsSync(saved), "the note exists after the receipt");
    assert.match(await page.locator("#rc-title").innerText(), /Note saved/);
    // The vault never offers undo for a new file (can_undo is false), so no Undo button may appear.
    assert.equal(await page.locator(".rc-receipt-actions button", { hasText: "Undo" }).count(), 0, "no undo for a new note");
    assert.equal(await page.locator(".rc-receipt-actions button", { hasText: "Open note" }).count(), 1);
    notes.push("note: named inbox, confirmed receipt, no undo for a new file");

    // 3. Tasks to a chosen page: two tasks, markers stripped.
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached", timeout: 5000 });
    await plus.click();
    await sheet.waitFor({ timeout: 5000 });
    await page.locator("#rc-mode-tasks").click();
    await page.locator(".rc-input").fill("- [ ] Buy compost\n- [ ] Fix the gate");
    await page.waitForFunction(() => /2 tasks/.test(document.querySelector(".rc-sheet .rc-primary")?.textContent ?? ""), null, { timeout: 5000 });
    if (/Choose a page/.test(await primaryText(page))) {
      await page.locator(".rc-primary").click();
      await page.locator(".rc-filter").fill("Errands");
      await page.locator(".rc-options button", { hasText: "Errands" }).first().click();
    }
    await page.waitForFunction(() => /^Add 2 tasks$/.test((document.querySelector(".rc-sheet .rc-primary")?.textContent ?? "").trim()), null, { timeout: 5000 });
    await page.waitForSelector(".rc-tasklist", { timeout: 5000 });
    await page.locator(".rc-primary").click();
    await page.waitForSelector(".rc-receipt-path", { timeout: 8000 });
    const errands = readFileSync(join(vault, "Inbox", "Errands.md"), "utf8");
    assert.match(errands, /Buy compost/);
    assert.match(errands, /Fix the gate/);
    assert.ok(!/\[ \] \[ \]/.test(errands), "markers are not doubled");
    await page.locator(".rc-receipt-actions button", { hasText: "Undo" }).click();
    await page.waitForFunction(() => /undone/i.test(document.querySelector("#rc-title")?.textContent ?? ""), null, { timeout: 8000 });
    assert.ok(!/Buy compost/.test(readFileSync(join(vault, "Inbox", "Errands.md"), "utf8")), "undo removed the tasks");
    notes.push("tasks: 2 tasks to Errands.md, undone");

    // 4. Ask names its audience; a dropped note write keeps the words and marks the plus.
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached", timeout: 5000 });
    await plus.click();
    await sheet.waitFor({ timeout: 5000 });
    // Put a real server response between press and release. WebKit may
    // suppress the click entirely if the preview redraws during the tap.
    const ask = page.locator("#rc-mode-ask");
    await page.locator("#rc-mode-note").click();
    await ask.hover();
    const response = page.waitForResponse("**/api/capture/preview", { timeout: 7000 });
    await page.locator(".rc-input").fill("Draft between tabs");
    await page.mouse.down();
    const checked = await response;
    assert.equal(checked.status(), 200);
    await checked.finished();
    assert.equal(await sheet.locator(".rc-exact").count(), 0, "no preview replaces content under a press");
    await page.mouse.up();
    await page.locator('#rc-mode-ask[aria-selected="true"]').waitFor({ timeout: 5000 });
    assert.equal(await sheet.locator(".rc-exact").count(), 0, "the note preview cannot appear on Ask");
    assert.equal(await sheet.locator(".rc-input").inputValue(), "Draft between tabs");
    assert.match(await page.locator(".rc-sheet").innerText(), /Everyone in this vault can read your message/);
    await page.locator("#rc-mode-note").click();
    await page.route("**/api/capture", (route) => route.abort("connectionreset"));
    await page.locator(".rc-input").fill("Lost on the way");
    await page.waitForFunction(() => /Save note/.test(document.querySelector(".rc-sheet .rc-primary")?.textContent ?? ""), null, { timeout: 5000 });
    await page.locator(".rc-primary").click();
    await page.waitForSelector(".rc-notice", { timeout: 15000 });
    assert.equal(await page.locator(".rc-input").inputValue(), "Lost on the way", "words stay in the editor");
    await page.unroute("**/api/capture");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached", timeout: 5000 });
    const focused = await page.evaluate(() => document.activeElement?.classList.contains("tab-new") ?? false);
    assert.ok(focused, `focus returns to the plus (now ${await page.evaluate(() => { const a = document.activeElement; return a ? a.tagName + "." + a.className + " connectedPlus=" + document.querySelectorAll("button.tab-new").length : "none"; })})`);
    const plusLabel = await plus.getAttribute("aria-label");
    assert.match(plusLabel ?? "", /unsent|not|need/i, `plus marks unsent work (${plusLabel})`);
    await plus.click();
    await sheet.waitFor({ timeout: 5000 });
    assert.match(await page.locator(".rc-unsent").innerText(), /Lost on the way|not (saved|confirmed)/);
    notes.push("failure: words kept, plus marked, offered back");

    // 5. Narrow phone: no sideways scroll.
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForFunction(() => innerWidth === 320, null, { timeout: 4000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "no overflow at 320px");
    await page.keyboard.press("Escape");
    assert.deepEqual(errors, [], "no page errors");
    const cookies = await ctx.cookies();
    await ctx.close();

    // 6. Desktop: the command bar opens the same sheet as a dialog.
    const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await desk.addCookies(cookies);
    const dp = await desk.newPage();
    await dp.goto(`${origin}/?rooms=all#/`, { waitUntil: "networkidle" });
    await ensureStyles(dp);
    await dp.keyboard.press("ControlOrMeta+k");
    await dp.keyboard.type("New note");
    await dp.getByText("Save a file in the vault").click();
    const dsheet = dp.locator(".rc-sheet[role='dialog']");
    await dsheet.waitFor({ timeout: 5000 });
    assert.ok(await dsheet.evaluate((el) => el.classList.contains("is-dialog")), "desktop uses the dialog form");
    assert.equal(await dp.locator("#rc-mode-note").getAttribute("aria-selected"), "true");
    await dp.keyboard.press("Escape");
    await dsheet.waitFor({ state: "detached", timeout: 5000 });
    await desk.close();
    notes.push("desktop: command bar opens the dialog");

    const left = readdirSync(join(vault, "Inbox")).filter((f) => /Lost on the way/.test(f));
    assert.deepEqual(left, [], "the dropped write never landed");
    console.log(`rooms-capture-check: PASS\n- ${notes.join("\n- ")}`);
  } finally {
    await browser.close();
  }
}

let failed = false;
try {
  await run();
} catch (err) {
  failed = true;
  console.error("rooms-capture-check: FAIL\n", err);
  if (globalThis.__diag) console.error(await globalThis.__diag().catch((e) => String(e)));
} finally {
  await fx.close();
}
process.exit(failed ? 1 : 0);
