/**
 * The Point tool on a note (Markdown and Org) and in a Space (sandboxed frame),
 * across desktop (1440x900) and phone (393x852, touch).
 * Covers entering Point, hover/pick outline, block and card references in the comment sheet,
 * link interception, Escape cancellation and focus return, batch delivery with exact lines/cards,
 * and duplicate-paragraph anchoring.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseNotesMessage } from "../../src/vault/messages.ts";
import { fixture, playwright, shot, waitForSteadyLayout } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const watchdog = setTimeout(() => { console.error("Point check timed out"); process.exit(1); }, 180_000);
watchdog.unref();

const FOLDER = "Projects/Website Relaunch";
const MD_NOTE = `${FOLDER}/Point blocks.md`;
const PHONE_NOTE = `${FOLDER}/Point phone.md`;
const ORG_NOTE = `${FOLDER}/Point rows.org`;
const TWIN_NOTE = `${FOLDER}/Point twins.md`;
const LINK_TARGET = `${FOLDER}/Point link destination.md`;
const SPACE = `${FOLDER}/Space/index.html`;
const WAIT = { timeout: 12_000 };

const TWIN = "The identical paragraph about a shared deadline.";
const LONG_TAIL = Array.from({ length: 24 }, (_, i) => `Trailing paragraph ${i + 1} gives the note room to scroll above the sheet.`);
const MD_TEXT = [
  "# Point fixture", "",
  "Point at this whole paragraph.", "",
  "## A heading near the top", "",
  "> - Outer list item",
  ">   - Nested list item", "",
  "- [ ] Point at the checkbox", "",
  "| Heading cell | Second heading |",
  "| ------------ | -------------- |",
  "| Body cell | Body value |", "",
  "```text",
  "A line inside a code block.",
  "```", "",
  "[[Point link destination|Open linked note]]", "",
  ...LONG_TAIL.flatMap((line) => [line, ""]),
].join("\n");

const ORG_TEXT = [
  "#+TITLE: Org Point fixture",
  "* In-body Org heading", "",
  "| Head | Cost |",
  "|------+------|",
  "| Row | 1 |",
  "|------+------|",
  "| Next | 2 |", "",
].join("\n");

const TWIN_TEXT = [
  TWIN, "",
  "Distinguishing text just before the chosen twin.", "",
  TWIN, "",
  "Distinguishing text just after the chosen twin.", "",
].join("\n");

const urlPath = (path) => "#/p/" + path.split("/").map(encodeURIComponent).join("/");
const sheet = (page) => page.getByRole("dialog", { name: "Comment", exact: true });
const field = (page) => sheet(page).getByRole("textbox", { name: "Instruction" });
const paint = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function openNote(page, path) {
  const targetHash = urlPath(path);
  await page.evaluate((hash) => { location.hash = hash; }, targetHash);
  await page.waitForFunction(
    (want) => decodeURIComponent(location.hash) === decodeURIComponent(want) && Boolean(document.querySelector(".page-body [data-line]")),
    targetHash, WAIT,
  );
  await waitForSteadyLayout(page, ".page-body [data-line]");
  await paint(page);
}

async function openSpace(page) {
  const targetHash = urlPath(SPACE);
  await page.evaluate((hash) => { location.hash = hash; }, targetHash);
  await page.locator(".app-view[data-space-cards]").waitFor(WAIT);
  await paint(page);
}

async function fetchNotes(page, path) {
  const res = await page.request.get(fx.origin + "/api/annotations?path=" + encodeURIComponent(path));
  assert.equal(res.status(), 200);
  return (await res.json()).notes;
}

async function deliveredNoteLines(threadId) {
  const messages = await fx.engine.messages(threadId);
  const userMsg = messages.find((m) => m.role === "user")?.text ?? "";
  const parsed = parseNotesMessage(userMsg);
  assert.ok(parsed, "expected parsed annotation message in thread " + threadId);
  return parsed;
}

const fx = await fixture({
  states: "",
  prepare(vault) {
    writeFileSync(join(vault, MD_NOTE), MD_TEXT);
    writeFileSync(join(vault, PHONE_NOTE), MD_TEXT);
    writeFileSync(join(vault, ORG_NOTE), ORG_TEXT);
    writeFileSync(join(vault, TWIN_NOTE), TWIN_TEXT);
    writeFileSync(join(vault, LINK_TARGET), "# Linked file\n\nThe link opened.\n");
  },
});

const browser = await playwright()[engine].launch();
let activePage;

try {
  // ---------------------------------------------------------------- desktop: note
  const desk = await fx.connect(browser, { width: 1440, height: 900, hash: urlPath(MD_NOTE) });
  activePage = desk.page;
  const page = desk.page;
  await page.locator(".page-body [data-line]").first().waitFor(WAIT);
  await waitForSteadyLayout(page, ".page-body [data-line]");
  await paint(page);

  const commentBtn = page.locator("header.page-head .note-comment");
  const pointTool = page.locator('header.page-head .tool[data-tool="point"]');
  const paragraph = page.locator(".page-body p").getByText("Point at this whole paragraph.", { exact: true });

  // Entering Point keeps the page body and header controls in place.
  assert.equal(await commentBtn.getAttribute("aria-pressed"), "false");
  const atRest = await page.evaluate(() => {
    const box = (sel) => document.querySelector(sel)?.getBoundingClientRect().toJSON();
    return [box(".page-body"), box(".page-body p"), box(".level-seg"), box("header.page-head .note-comment")];
  });
  await commentBtn.click();
  await pointTool.and(page.locator('[aria-pressed="true"]')).waitFor(WAIT);
  await paint(page);
  assert.deepEqual(await page.evaluate(() => {
    const box = (sel) => document.querySelector(sel)?.getBoundingClientRect().toJSON();
    return [box(".page-body"), box(".page-body p"), box(".level-seg"), box("header.page-head .note-comment")];
  }), atRest, "entering Point must not shift page or header geometry");
  assert.deepEqual(
    await page.locator("header.page-head .tool:visible").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label"))),
    ["Point", "Pen", "Arrow", "Erase"],
  );

  // Escape while in Point mode (without a sheet) cancels Point and returns to Read.
  await page.keyboard.press("Escape");
  await commentBtn.and(page.locator('[aria-pressed="false"]')).waitFor(WAIT);

  // Hover shows .point-hover without changing block geometry; click opens sheet with reference;
  // Escape closes the sheet, drops the empty draft, and leaves Point mode.
  await page.keyboard.press("c");
  await pointTool.and(page.locator('[aria-pressed="true"]')).waitFor(WAIT);
  const paraBoxBefore = await paragraph.boundingBox();
  await paragraph.hover();
  await page.locator('.page-body p[data-line="3-3"].point-hover').waitFor(WAIT);
  assert.deepEqual(await paragraph.boundingBox(), paraBoxBefore, "Point hover outline does not shift block");
  await paragraph.click();
  await sheet(page).waitFor(WAIT);
  assert.equal((await sheet(page).locator(".target strong").innerText()).trim(), "Point at this whole paragraph.");
  assert.match(await sheet(page).locator(".target").innerText(), /Website Relaunch/);
  assert.equal(await field(page).evaluate((el) => el === document.activeElement), true, "instruction box gets focus");
  await page.locator('.page-body p[data-line="3-3"].point-picked').waitFor(WAIT);

  await page.keyboard.press("Escape");
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await commentBtn.and(page.locator('[aria-pressed="false"]')).waitFor(WAIT);
  assert.equal(await page.locator(".point-picked").count(), 0);
  assert.equal((await fetchNotes(page, MD_NOTE)).length, 0, "cancelling empty Point sheet saves nothing");

  // Focus return on Escape: activating a draft pin via keyboard opens the sheet, and Escape
  // returns focus back to that pin.
  await page.keyboard.press("c");
  await paragraph.click();
  await sheet(page).waitFor(WAIT);
  await field(page).fill("Focus return check draft");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  const draftPin = page.locator(".pin.draft").first();
  await draftPin.waitFor(WAIT);
  await draftPin.focus();
  await page.keyboard.press("Enter");
  await sheet(page).waitFor(WAIT);
  assert.equal(await field(page).evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await page.waitForFunction(() => document.activeElement?.classList.contains("pin"), null, WAIT);

  // Clear the focus-return draft before batch-testing all block kinds.
  await page.locator("header.page-head .tool-pill .discard").click();
  await draftPin.waitFor({ state: "detached", ...WAIT });

  // Point intercepts normal and modified link clicks without navigating; returning to Read restores links.
  await page.keyboard.press("c");
  const wikiLink = page.getByRole("link", { name: "Open linked note" });
  const beforeUrl = page.url();
  await wikiLink.click({ modifiers: ["Shift"] });
  assert.equal(page.url(), beforeUrl);
  assert.equal(await sheet(page).count(), 0);
  await wikiLink.click();
  assert.equal(page.url(), beforeUrl, "Point intercepts link click instead of navigating");
  await sheet(page).waitFor(WAIT);
  assert.equal((await sheet(page).locator(".target strong").innerText()).trim(), "Open linked note");
  await page.keyboard.press("Escape");
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await commentBtn.and(page.locator('[aria-pressed="false"]')).waitFor(WAIT);
  await wikiLink.click();
  await page.getByText("The link opened.", { exact: true }).waitFor(WAIT);

  // Choose all Markdown block kinds, verify each reference, batch and send.
  await openNote(page, MD_NOTE);
  await page.keyboard.press("c");
  const targets = [
    [page.locator(".page-body p").getByText("Point at this whole paragraph.", { exact: true }), "Point at this whole paragraph.", [3, 3]],
    [page.getByRole("heading", { name: "A heading near the top" }), "A heading near the top", [5, 5]],
    [page.locator(".page-body li li").getByText("Nested list item"), "Nested list item", [8, 8]],
    [page.locator(".page-body .task-box"), "Point at the checkbox", [10, 10]],
    [page.getByRole("columnheader", { name: "Heading cell" }), "Heading cell Second heading", [12, 12]],
    [page.getByRole("cell", { name: "Body cell" }), "Body cell Body value", [14, 14]],
    [page.locator(".md-code code"), "text A line inside a code block.", [16, 18]],
  ];
  for (const [i, [target, label]] of targets.entries()) {
    await target.scrollIntoViewIfNeeded();
    await target.click();
    await sheet(page).waitFor(WAIT);
    assert.equal((await sheet(page).locator(".target strong").innerText()).trim(), label);
    await field(page).fill(`Point block ${i + 1}`);
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await sheet(page).waitFor({ state: "detached", ...WAIT });
  }
  const [mdSendRes] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    page.locator("header.page-head .tool-pill .send").click(),
  ]);
  const mdSent = await mdSendRes.json();
  assert.deepEqual(mdSent.unresolved, []);
  const mdDelivered = await deliveredNoteLines(mdSent.thread_id);
  assert.deepEqual(
    mdDelivered.notes.map((n) => [n.instruction, n.lines]),
    targets.map(([, , lines], i) => [`Point block ${i + 1}`, lines]),
  );
  await commentBtn.and(page.locator('[aria-pressed="false"]')).waitFor(WAIT);
  console.log(`✓ ${engine} desktop note: Point blocks, Escape cancel, focus return, links, batch delivery`);

  // Org table rows.
  await openNote(page, ORG_NOTE);
  await page.keyboard.press("c");
  for (const [i, [role, name]] of [["columnheader", "Head"], ["cell", "Row"]].entries()) {
    await page.getByRole(role, { name, exact: true }).click();
    await sheet(page).waitFor(WAIT);
    await field(page).fill(`Org point ${i + 1}`);
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await sheet(page).waitFor({ state: "detached", ...WAIT });
  }
  const [orgSendRes] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    page.locator("header.page-head .tool-pill .send").click(),
  ]);
  const orgDelivered = await deliveredNoteLines((await orgSendRes.json()).thread_id);
  assert.deepEqual(orgDelivered.notes.map((n) => [n.instruction, n.lines]), [
    ["Org point 1", [4, 4]],
    ["Org point 2", [6, 6]],
  ]);

  // Duplicate paragraphs: pointing at the second twin follows it after an insertion above.
  await openNote(page, TWIN_NOTE);
  await page.keyboard.press("c");
  await page.locator(".page-body p").getByText(TWIN, { exact: true }).last().click();
  await sheet(page).waitFor(WAIT);
  await field(page).fill("Second twin note");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await page.locator(".pin.draft").waitFor(WAIT);
  writeFileSync(join(fx.vault, TWIN_NOTE), "Inserted opening paragraph.\n\n" + TWIN_TEXT);
  fx.app.watcher.emit(TWIN_NOTE);
  await page.getByText("Inserted opening paragraph.", { exact: true }).waitFor(WAIT);
  const [twinSendRes] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    page.locator("header.page-head .tool-pill .send").click(),
  ]);
  const twinDelivered = await deliveredNoteLines((await twinSendRes.json()).thread_id);
  assert.deepEqual(twinDelivered.notes.map((n) => [n.instruction, n.lines]), [["Second twin note", [7, 7]]]);
  console.log(`✓ ${engine} desktop note: Org table rows and moved twin re-anchoring`);

  // ---------------------------------------------------------------- desktop: Space (sandboxed frame)
  await openSpace(page);
  const frame = page.frameLocator("iframe.app-frame");
  const spaceCommentBtn = page.locator("header.page-head .comment-btn");

  // Enter Point mode via keyboard; focus inside the iframe and cancel with Escape.
  await page.keyboard.press("c");
  await frame.locator('html.pk-commenting[data-pk-tool="point"]').waitFor(WAIT);
  await frame.locator("body").evaluate((b) => { b.tabIndex = -1; b.focus(); });
  await page.keyboard.press("Escape");
  await frame.locator("html:not(.pk-commenting)").waitFor(WAIT);
  await spaceCommentBtn.and(page.locator('[aria-pressed="false"]')).waitFor(WAIT);

  // Choose a Space card, check the reference, cancel with Escape and confirm focus returns to iframe.
  await spaceCommentBtn.click();
  await frame.locator('html.pk-commenting[data-pk-tool="point"]').waitFor(WAIT);
  const timelineCard = frame.locator('[data-card="timeline"]');
  await timelineCard.hover();
  await frame.locator('[data-card="timeline"].pk-picked').waitFor(WAIT);
  await timelineCard.click();
  await sheet(page).waitFor(WAIT);
  assert.equal((await sheet(page).locator(".target strong").innerText()).trim(), "Timeline");
  assert.match(await sheet(page).locator(".target").innerText(), /Website Relaunch/);
  assert.equal(await field(page).evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await frame.locator("html:not(.pk-commenting)").waitFor(WAIT);
  assert.equal((await fetchNotes(page, SPACE)).length, 0);
  await page.waitForFunction(() => document.activeElement?.matches("iframe.app-frame"), null, WAIT);

  // Pick the Timeline card again, write an instruction, and send it to the agent.
  await page.keyboard.press("c");
  await frame.locator('html.pk-commenting[data-pk-tool="point"]').waitFor(WAIT);
  await timelineCard.click();
  await sheet(page).waitFor(WAIT);
  await field(page).fill("Show dates as weeks instead of days.");
  const [spaceSendRes] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    sheet(page).locator(".actions .btn.primary").click(),
  ]);
  const spaceSent = await spaceSendRes.json();
  assert.equal(spaceSent.sent.length, 1);
  assert.equal(spaceSent.sent[0].anchor.card, "timeline");
  const spaceDelivered = await deliveredNoteLines(spaceSent.thread_id);
  assert.equal(spaceDelivered.notes[0].card, "timeline");
  await frame.locator('[data-card="timeline"] .pk-pin.applied').waitFor(WAIT);
  await shot(page, "point-desktop-space");
  console.log(`✓ ${engine} desktop Space: Point card, Escape cancel with iframe focus return, send`);

  // ---------------------------------------------------------------- phone (393x852, touch)
  const phone = await fx.connect(browser, {
    width: 393, height: 852, hasTouch: true, isMobile: true, hash: urlPath(PHONE_NOTE),
  });
  try {
    activePage = phone.page;
    const p = phone.page;

    // Phone note: tap header Comment -> Point active in dock -> tap low paragraph -> room above sheet -> Escape restores scroll -> send.
    await p.locator(".page-body [data-line]").first().waitFor(WAIT);
    await waitForSteadyLayout(p, ".page-body [data-line]");
    await p.locator("header.page-head button.room-note-comment").tap();
    await p.locator('.dock.is-active .tool-tab[data-tool="point"][aria-pressed="true"]').waitFor(WAIT);

    const lowParaText = LONG_TAIL[12];
    const lowPara = p.locator(".page-body p").getByText(lowParaText, { exact: true });
    // Position above the floating dock (so tap does not auto-scroll) yet inside the taller phone sheet zone.
    await p.evaluate((words) => {
      const el = [...document.querySelectorAll(".page-scroll .page-body p")].find((node) => node.textContent === words);
      const scroll = el.closest(".page-scroll");
      scroll.scrollTop += el.getBoundingClientRect().top - (scroll.getBoundingClientRect().bottom - 140);
    }, lowParaText);
    await paint(p);
    const beforeScroll = await p.locator(".page-scroll").evaluate((el) => el.scrollTop);
    const lowBox = await lowPara.boundingBox();
    assert.ok(lowBox, "positioned low paragraph visible before tap");
    await p.touchscreen.tap(lowBox.x + lowBox.width / 2, lowBox.y + lowBox.height / 2);
    await sheet(p).and(p.locator(".is-phone-sheet")).waitFor(WAIT);
    await paint(p);
    assert.equal((await sheet(p).locator(".target strong").innerText()).trim(), lowParaText.slice(0, 57).trimEnd() + "…");
    const lifted = await p.evaluate((words) => {
      const el = [...document.querySelectorAll(".page-scroll .page-body p")].find((node) => node.textContent === words);
      const pop = document.querySelector(".comment-pop");
      return {
        aboveSheet: el.getBoundingClientRect().bottom <= pop.getBoundingClientRect().top + 1,
        top: el.closest(".page-scroll").scrollTop,
      };
    }, lowParaText);
    assert.ok(lifted.aboveSheet && lifted.top > beforeScroll, `phone sheet revealed paragraph (${JSON.stringify(lifted)})`);

    // Cancel with Escape restores scroll position and exits Point.
    await p.keyboard.press("Escape");
    await sheet(p).waitFor({ state: "detached", ...WAIT });
    await paint(p);
    const afterEscapeScroll = await p.locator(".page-scroll").evaluate((el) => el.scrollTop);
    assert.ok(Math.abs(afterEscapeScroll - beforeScroll) <= 2, `scroll restored after Escape (${beforeScroll} vs ${afterEscapeScroll})`);

    // Tap Comment again, pick a paragraph, write and send.
    await p.locator("header.page-head button.room-note-comment").tap();
    await p.locator('.dock.is-active .tool-tab[data-tool="point"][aria-pressed="true"]').waitFor(WAIT);
    await p.locator(".page-body p").getByText("Point at this whole paragraph.", { exact: true }).tap();
    await sheet(p).waitFor(WAIT);
    await field(p).fill("Phone point send");
    const [phoneNoteSend] = await Promise.all([
      p.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
      sheet(p).locator(".actions .btn.primary").tap(),
    ]);
    assert.equal((await phoneNoteSend.json()).sent.length, 1);

    // Phone Space: tap dock Comment -> tap card -> see card reference -> send.
    await openSpace(p);
    await p.locator(".dock > .comment-btn").tap();
    const pFrame = p.frameLocator("iframe.app-frame");
    await pFrame.locator('html.pk-commenting[data-pk-tool="point"]').waitFor(WAIT);
    await pFrame.locator('[data-card="decision"]').tap();
    await sheet(p).and(p.locator(".is-phone-sheet")).waitFor(WAIT);
    assert.equal((await sheet(p).locator(".target strong").innerText()).trim(), "Pricing page decision");
    await field(p).fill("Phone space point note");
    const [phoneSpaceSend] = await Promise.all([
      p.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
      sheet(p).locator(".actions .btn.primary").tap(),
    ]);
    assert.equal((await phoneSpaceSend.json()).sent[0].anchor.card, "decision");
    await shot(p, "point-phone-space");
    assert.deepEqual(phone.errors, []);
    console.log(`✓ ${engine} phone: Point on note (sheet room + Escape restore + send) and Space`);
  } finally {
    await phone.ctx.close();
  }

  assert.deepEqual(desk.errors, []);
  await desk.ctx.close();
} catch (error) {
  if (activePage) await shot(activePage, "error");
  throw error;
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await fx.close();
}
