/**
 * Comments on a note across desktop (1440×900) and phone (393×852, touch).
 * Covers selection and paragraph comments, draft persistence, edit, delete with Undo,
 * failed send and retry, filters and page ordering, list-to-passage round-trips,
 * single- and multi-user audience lines, and owner/member visibility and attribution
 * (Contracts #11, #13, #14, #15).
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const watchdog = setTimeout(() => { console.error("Comments check timed out"); process.exit(1); }, 180_000);
watchdog.unref();

const FOLDER = "Projects/Website Relaunch";
const DESK_NOTE = `${FOLDER}/Comments desktop check.md`;
const SHARED_NOTE = `${FOLDER}/Comments shared check.md`;
const PHONE_NOTE = `${FOLDER}/Comments phone check.md`;
const WAIT = { timeout: 12_000 };

const PARAGRAPHS = [
  "Opening summary for the website rollout schedule.",
  "Select the launch date phrase here for a focused comment.",
  "Paragraph three describes the mobile review checklist and sign-off.",
  "Paragraph four tracks redirect rules for older articles.",
  ...Array.from({ length: 14 }, (_, i) => `Filler section ${i + 5} keeps the note scrollable on desktop and phone.`),
  "Final paragraph near the bottom verifies scrolling between list and passage.",
];

const noteMarkdown = (title) => `# ${title}\n\n${PARAGRAPHS.join("\n\n")}\n`;
const urlPath = (path) => "#/p/" + path.split("/").map(encodeURIComponent).join("/");
const sheet = (page) => page.getByRole("dialog", { name: "Comment", exact: true });
const field = (page) => sheet(page).locator("textarea");
const rows = (page) => page.locator(".comments-list .comment-row");
const action = (page, key, name) => page.locator(`[data-comment-key="${key}"][data-comment-action="${name}"]`);
const toastUndo = (page) => page.locator(".toast:not(.out)").getByRole("button", { name: "Undo", exact: true });

async function openNote(page, path) {
  await page.evaluate((hash) => { location.hash = hash; }, urlPath(path));
  await page.locator(".page-body [data-line]").first().waitFor(WAIT);
}

async function selectPhrase(page, paragraphText, phrase) {
  const para = page.locator(".page-body p").filter({ hasText: paragraphText }).first();
  await para.scrollIntoViewIfNeeded();
  await para.evaluate((el, target) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    let index = -1;
    while ((node = walker.nextNode())) {
      index = (node.textContent ?? "").indexOf(target);
      if (index >= 0) break;
    }
    if (!node || index < 0) throw new Error("Phrase not found: " + target);
    const range = document.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + target.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true, button: 0 }));
  }, phrase);
  await sheet(page).waitFor(WAIT);
}

async function waitForServerNotes(page, path, check, description) {
  await waitForAsync(page, async ({ p, count, status, instruction, clientKey }) => {
    const res = await fetch("/api/annotations?path=" + encodeURIComponent(p), { headers: { "X-Peers": "1" }, cache: "no-store" });
    if (!res.ok) return false;
    const { notes } = await res.json();
    const matched = notes.filter((n) => (status === undefined || n.status === status)
      && (instruction === undefined || n.instruction === instruction)
      && (clientKey === undefined || n.client_key === clientKey));
    return count === undefined ? matched.length > 0 : matched.length === count;
  }, { p: path, ...check }, description, 12_000);
}

async function fetchNotes(page, path) {
  const res = await page.request.get(fx.origin + "/api/annotations?path=" + encodeURIComponent(path));
  assert.equal(res.status(), 200);
  return (await res.json()).notes;
}

async function openDesktopComments(page) {
  const tab = page.locator(".bot-pane").getByRole("tab", { name: /^Comments/ });
  if (!(await tab.isVisible().catch(() => false))) {
    await page.locator("button.companion-dock").click();
    await tab.waitFor(WAIT);
  }
  await tab.click();
  await page.locator(".comments-view").waitFor(WAIT);
}

async function waitForFlashedBlock(page, text) {
  const para = page.locator(".page-body p").filter({ hasText: text }).first();
  await para.and(page.locator(".flash")).waitFor({ timeout: 5_000 });
}

const fx = await fixture({
  states: "",
  prepare(vault) {
    writeFileSync(join(vault, DESK_NOTE), noteMarkdown("Comments desktop check"));
    writeFileSync(join(vault, SHARED_NOTE), noteMarkdown("Comments shared check"));
    writeFileSync(join(vault, PHONE_NOTE), noteMarkdown("Comments phone check"));
  },
});

const browser = await playwright()[engine].launch();
const owner = { id: fx.app.primaryOwnerId, name: "Sam" };
let activePage;

try {
  // Seed a finished comment on an earlier revision of DESK_NOTE so Open vs All differs genuinely.
  const priorComment = fx.app.notes.upsert({
    path: DESK_NOTE, client_key: "comments-prior-done", tool: "select",
    anchor: { lines: [3, 3], quote: { exact: PARAGRAPHS[0] }, label: PARAGRAPHS[0] },
    instruction: "Older finished comment",
  }, owner);
  const priorSend = await fx.app.notes.send(
    { path: DESK_NOTE, keys: [priorComment.client_key], idempotency_key: "comments-prior-send" },
    async () => "comments-prior-thread",
    owner,
  );
  assert.equal(priorSend.sent.length, 1);
  fx.app.notes.onThread({
    id: "comments-prior-thread", projectId: "demo", title: "Older finished", state: "idle",
    createdAt: "2026-12-11T18:10:00.000Z", updatedAt: "2026-12-11T18:16:00.000Z", lastRunAt: "2026-12-11T18:16:00.000Z", archived: false,
  });
  assert.equal(fx.app.notes.byKey(priorComment.client_key)?.status, "answered");
  // Advance the file to a new revision so the prior finished comment becomes stale (All only).
  writeFileSync(join(fx.vault, DESK_NOTE), noteMarkdown("Comments desktop check") + "\nRevised copy.\n");
  fx.app.scan();

  // ---------------------------------------------------------------- desktop (1440x900)
  const desk = await fx.connect(browser, { width: 1440, height: 900, hash: urlPath(DESK_NOTE) });
  activePage = desk.page;
  const page = desk.page;
  await page.locator(".page-body [data-line]").first().waitFor(WAIT);
  // Reload once so the initial revision is marked seen and has no active change banner.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".page-body [data-line]").first().waitFor(WAIT);

  // Single-user audience line + comment on a paragraph (created first on a lower line
  // so the later comment above it proves list ordering follows page position).
  await page.locator("header.page-head .note-comment").click();
  const bottomPara = page.locator(".page-body p").filter({ hasText: PARAGRAPHS.at(-1) });
  await bottomPara.scrollIntoViewIfNeeded();
  await bottomPara.click();
  await sheet(page).waitFor(WAIT);
  assert.match(await sheet(page).locator(".target strong").innerText(), /Final paragraph near the bottom/);
  assert.equal(
    (await sheet(page).locator(".comment-audience").innerText()).trim(),
    "Drafts are private to you. A sent comment goes to Website Relaunch.",
  );
  // Closing an empty draft drops it cleanly.
  await page.keyboard.press("Escape");
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  assert.equal((await fetchNotes(page, DESK_NOTE)).filter((n) => n.status === "draft").length, 0);

  // Reopen the lower paragraph and save a draft by clicking outside the sheet.
  await page.locator("header.page-head .note-comment").click();
  await bottomPara.click();
  await sheet(page).waitFor(WAIT);
  const paraDraftText = "Bottom paragraph draft text";
  await field(page).fill(paraDraftText);
  await page.mouse.click(12, 12);
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await waitForServerNotes(
    page, DESK_NOTE, { status: "draft", instruction: paraDraftText },
    "paragraph draft saved after closing sheet",
  );

  // Comment on selected text above the paragraph comment.
  await page.keyboard.press("v");
  await selectPhrase(page, PARAGRAPHS[1], "launch date phrase");
  assert.equal((await sheet(page).locator(".target strong").innerText()).trim(), "Selection");
  assert.equal(
    await sheet(page).evaluate((el) => el.contains(document.activeElement)),
    false,
    "selection sheet leaves initial focus outside so copy works",
  );
  await page.keyboard.press("Tab");
  assert.equal(await field(page).evaluate((el) => el === document.activeElement), true, "Tab moves focus into instruction");
  await sheet(page).getByRole("button", { name: "Explain", exact: true }).click();
  assert.equal(await field(page).inputValue(), "Explain");
  const selDraftText = "Clarify the selected launch date";
  await field(page).fill(selDraftText);
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await waitForServerNotes(page, DESK_NOTE, { status: "draft", count: 2 }, "two drafts saved");

  // Draft survives a full reload and reopens with its text from the draft pin.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".pin.draft").first().waitFor(WAIT);
  await page.locator(".pin.draft").first().click();
  await sheet(page).waitFor(WAIT);
  assert.equal(await field(page).inputValue(), selDraftText);
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  console.log(`✓ ${engine} desktop: selection and paragraph comments, single-user audience line, draft survives close and reload`);

  const serverDrafts = (await fetchNotes(page, DESK_NOTE)).filter((n) => n.status === "draft");
  const selKey = serverDrafts.find((n) => n.instruction === selDraftText).client_key;
  const paraKey = serverDrafts.find((n) => n.instruction === paraDraftText).client_key;

  // Filters (Open vs All) and page order (selection on line 5 precedes paragraph on bottom line,
  // even though the bottom paragraph draft was created first).
  await openDesktopComments(page);
  const openBtn = page.locator('.comments-filter [data-comment-filter="open"]');
  const allBtn = page.locator('.comments-filter [data-comment-filter="all"]');
  assert.equal(await openBtn.getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    await rows(page).locator(".comment-text").allTextContents(),
    [selDraftText, paraDraftText],
  );
  assert.equal(await page.locator('.pane-tabs [data-pane-tab="comments"] .count').textContent(), "2");
  await allBtn.click();
  assert.equal(await allBtn.getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    await rows(page).locator(".comment-text").allTextContents(),
    ["Older finished comment", selDraftText, paraDraftText],
  );
  await openBtn.click();
  assert.deepEqual(await rows(page).locator(".comment-text").allTextContents(), [selDraftText, paraDraftText]);

  // Edit a draft from the Comments list and verify focus returns to its Edit button on desktop.
  await action(page, paraKey, "edit").click();
  await sheet(page).waitFor(WAIT);
  assert.equal(await field(page).inputValue(), paraDraftText);
  const editedText = "Make this bold for final review";
  await field(page).fill(editedText);
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await rows(page).filter({ hasText: editedText }).waitFor(WAIT);
  await page.waitForFunction(
    (key) => document.activeElement?.dataset.commentKey === key && document.activeElement?.dataset.commentAction === "edit",
    paraKey, WAIT,
  );

  // Delete uses immediate removal with Undo (no confirmation modal). Undo restores it,
  // and deleting without Undo removes it from the server.
  await action(page, selKey, "delete").click();
  assert.equal(await page.locator(".modal").count(), 0, "delete does not open a confirmation dialog");
  await page.locator(`.comment-row[data-comment-key="${selKey}"]`).waitFor({ state: "detached", ...WAIT });
  await toastUndo(page).waitFor(WAIT);
  await toastUndo(page).click();
  await rows(page).filter({ hasText: selDraftText }).waitFor(WAIT);
  const restoredKey = await rows(page).filter({ hasText: selDraftText }).getAttribute("data-comment-key");
  assert.notEqual(restoredKey, selKey, "Undo restores under a fresh client key");
  await action(page, restoredKey, "delete").click();
  await page.locator(`.comment-row[data-comment-key="${restoredKey}"]`).waitFor({ state: "detached", ...WAIT });
  await waitForServerNotes(page, DESK_NOTE, { status: "draft", count: 1 }, "deleted draft removed on server");
  console.log(`✓ ${engine} desktop: filters, page order, edit with focus return, delete with Undo`);

  // Failed send (HTTP 503) keeps the draft words intact; retrying succeeds and gets the agent reply.
  const sendRoute = "**/api/annotations/send";
  await page.route(sendRoute, (r) => r.fulfill({ status: 503, json: { error: "Temporary check outage" } }));
  const sendBtn = page.locator("header.page-head .tool-pill .send");
  await sendBtn.click();
  await page.locator(".toast").filter({ hasText: /Comments were not sent\. Your drafts are kept/ }).last().waitFor(WAIT);
  assert.equal(await sendBtn.isVisible(), true);
  assert.equal((await fetchNotes(page, DESK_NOTE)).find((n) => n.client_key === paraKey)?.instruction, editedText);
  await page.unroute(sendRoute);

  const [sendReply] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    sendBtn.click(),
  ]);
  const sentPayload = await sendReply.json();
  assert.equal(sentPayload.sent.length, 1);
  assert.equal(sentPayload.sent[0].instruction, editedText);
  await waitForServerNotes(
    page, DESK_NOTE, { clientKey: paraKey, status: "applied" },
    "sent comment applied by scripted agent",
  );
  await page.locator(".page-body strong").filter({ hasText: PARAGRAPHS.at(-1) }).waitFor(WAIT);

  // Chat shows the comment card and the agent's reply.
  await page.locator('.pane-tabs [data-pane-tab="chat"]').click();
  await page.locator(".bot-pane .note-card .card-head").filter({ hasText: /1 comment on Comments desktop check/ }).waitFor(WAIT);
  await page.locator(".bot-pane .msg .bot-text").filter({ hasText: /Done \(demo mode\)/ }).waitFor(WAIT);

  // Seed a failed comment run to verify Send again keeps words on failure and succeeds online (Contract #13).
  const failedNote = fx.app.notes.upsert({
    path: DESK_NOTE, client_key: "comments-failed-run", tool: "select",
    anchor: { lines: [9, 9], quote: { exact: PARAGRAPHS[3] }, label: PARAGRAPHS[3] },
    instruction: "Retry failed run text",
  }, owner);
  await fx.app.notes.send(
    { path: DESK_NOTE, keys: [failedNote.client_key], idempotency_key: "comments-failed-send" },
    async () => "comments-failed-thread",
    owner,
  );
  fx.app.notes.onThread({
    id: "comments-failed-thread", projectId: "demo", title: "Failed run", state: "failed",
    error: "Scripted run failure",
    createdAt: "2026-12-11T18:10:00.000Z", updatedAt: "2026-12-11T18:16:30.000Z", lastRunAt: "2026-12-11T18:16:30.000Z", archived: false,
  });
  assert.equal(fx.app.notes.byKey(failedNote.client_key)?.status, "failed");

  // Reload to display the seeded failed comment alongside the applied comment.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".pin.failed").first().waitFor(WAIT);
  await openDesktopComments(page);
  const failedRow = page.locator(`.comment-row[data-comment-key="${failedNote.client_key}"]`);
  await failedRow.waitFor(WAIT);
  assert.match(await failedRow.locator(".comment-reason").innerText(), /Scripted run failure/);
  await page.route(sendRoute, (r) => r.abort("failed"));
  await action(page, failedNote.client_key, "send-again").click();
  await page.locator(".toast").filter({ hasText: "Comment was not sent. You can send it again." }).last().waitFor(WAIT);
  assert.equal(fx.app.notes.byKey(failedNote.client_key)?.status, "failed");
  await page.unroute(sendRoute);
  const [retryRes] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    action(page, failedNote.client_key, "send-again").click(),
  ]);
  assert.equal((await retryRes.json()).sent[0].client_key, failedNote.client_key);
  await waitForServerNotes(page, DESK_NOTE, { clientKey: failedNote.client_key, status: "applied" }, "retried failed comment applied");

  // Going from a Comments list row to the passage and back via its pin.
  await openDesktopComments(page);
  await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = 0; });
  await page.locator(`.comment-row[data-comment-key="${paraKey}"]`).click();
  await waitForFlashedBlock(page, PARAGRAPHS.at(-1));
  const scrolledTop = await page.locator(".page-scroll").evaluate((el) => el.scrollTop);
  assert.ok(scrolledTop > 100, "list row scrolled down to the bottom passage");
  await page.locator(".pin.applied").last().click();
  await page.locator(`.comment-row[data-comment-key="${paraKey}"]`).waitFor(WAIT);
  await page.waitForFunction((key) => document.activeElement?.dataset.commentKey === key, paraKey, WAIT);
  await shot(page, "comments-desktop");
  console.log(`✓ ${engine} desktop: failed send keeps words, retry delivers agent reply, row <-> passage round-trip`);

  // ---------------------------------------------------------------- multi-user (owner + member)
  const member = fx.app.createUser("Taylor", "member");
  const memberCtx = await fx.connect(browser, { user: member.id, width: 1440, height: 900, hash: urlPath(SHARED_NOTE) });
  try {
    await memberCtx.page.locator(".page-body [data-line]").first().waitFor(WAIT);
    await openNote(page, SHARED_NOTE);
    // Reload so the owner's user list includes Taylor for the multi-user audience line.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".page-body [data-line]").first().waitFor(WAIT);

    // Owner writes a draft and sees the multi-user audience line.
    await page.locator("header.page-head .note-comment").click();
    await page.locator(".page-body p").filter({ hasText: PARAGRAPHS[2] }).click();
    await sheet(page).waitFor(WAIT);
    assert.equal(
      (await sheet(page).locator(".comment-audience").innerText()).trim(),
      "Drafts are private to you. Everyone who can open this file can read a sent comment.",
    );
    const ownerComment = "Owner review note for Taylor";
    await field(page).fill(ownerComment);
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await sheet(page).waitFor({ state: "detached", ...WAIT });
    await waitForServerNotes(
      page, SHARED_NOTE, { status: "draft", instruction: ownerComment },
      "owner draft saved",
    );

    // Contract #11: member cannot see owner's unsent draft.
    assert.equal((await fetchNotes(memberCtx.page, SHARED_NOTE)).length, 0);
    assert.equal(await memberCtx.page.locator(".pin").count(), 0);

    // Owner sends -> member sees the comment attributed to Sam with no owner-only actions.
    await page.locator("header.page-head .tool-pill .send").click();
    await memberCtx.page.locator(".pin").first().waitFor(WAIT);
    await openDesktopComments(memberCtx.page);
    const samRow = rows(memberCtx.page).filter({ hasText: ownerComment });
    await samRow.waitFor(WAIT);
    assert.match(await samRow.locator(".comment-author").innerText(), /^Sam\b/);
    assert.equal(await memberCtx.page.locator(".comment-row-actions button").count(), 0);

    // Member writes and sends a comment -> owner sees it attributed to Taylor.
    await memberCtx.page.locator("header.page-head .note-comment").click();
    await memberCtx.page.locator(".page-body p").filter({ hasText: PARAGRAPHS[3] }).click();
    await sheet(memberCtx.page).waitFor(WAIT);
    const memberComment = "Member follow-up on redirects";
    await field(memberCtx.page).fill(memberComment);
    await sheet(memberCtx.page).locator(".actions .btn.primary").click();
    await sheet(memberCtx.page).waitFor({ state: "detached", ...WAIT });

    await openDesktopComments(page);
    const taylorRow = rows(page).filter({ hasText: memberComment });
    await taylorRow.waitFor(WAIT);
    assert.match(await taylorRow.locator(".comment-author").innerText(), /^Taylor\b/);
    assert.deepEqual(memberCtx.errors, []);
    console.log(`✓ ${engine} multi-user: audience line, private drafts, owner and member attribution`);
  } finally {
    await memberCtx.ctx.close();
  }

  // ---------------------------------------------------------------- phone (393x852, touch)
  const phone = await fx.connect(browser, {
    width: 393, height: 852, hasTouch: true, isMobile: true, hash: urlPath(PHONE_NOTE),
  });
  try {
    activePage = phone.page;
    const p = phone.page;
    await p.locator(".page-body [data-line]").first().waitFor(WAIT);

    // Resting Comment button sits in the phone note header; tapping it enters Point mode in the dock.
    await p.locator("header.page-head button.room-note-comment").tap();
    await p.locator('.dock.is-active .tool-tab[data-tool="point"][aria-pressed="true"]').waitFor(WAIT);

    const phoneTarget = p.locator(".page-body p").filter({ hasText: PARAGRAPHS[2] });
    await phoneTarget.tap();
    await sheet(p).and(p.locator(".is-phone-sheet")).waitFor(WAIT);
    assert.equal(
      (await sheet(p).locator(".comment-audience").innerText()).trim(),
      "Drafts are private to you. Everyone who can open this file can read a sent comment.",
    );

    // Enter adds a newline on touch phones instead of submitting.
    await field(p).press("Enter");
    assert.equal(await field(p).inputValue(), "\n");
    const phoneDraft = "Phone draft note on mobile review";
    await field(p).fill(phoneDraft);
    // Tap outside the bottom sheet to close it and keep the draft.
    await p.touchscreen.tap(16, 16);
    await sheet(p).waitFor({ state: "detached", ...WAIT });
    await waitForServerNotes(
      p, PHONE_NOTE, { status: "draft", instruction: phoneDraft },
      "phone draft saved on sheet dismiss",
    );

    // Reopen from draft pin, edit, verify surviving text, then test failed send + retry.
    await p.locator(".pin.draft").first().tap();
    await sheet(p).waitFor(WAIT);
    assert.equal(await field(p).inputValue(), phoneDraft);
    const phoneEdited = "Make this bold on phone";
    await field(p).fill(phoneEdited);
    await sheet(p).getByRole("button", { name: "Add to batch", exact: true }).tap();
    await sheet(p).waitFor({ state: "detached", ...WAIT });

    await p.route(sendRoute, (r) => r.fulfill({ status: 503, json: { error: "Phone send failed" } }));
    await p.locator(".dock .done").tap();
    await p.locator(".toast").filter({ hasText: /Comments were not sent\. Your drafts are kept/ }).last().waitFor(WAIT);
    assert.equal((await fetchNotes(p, PHONE_NOTE)).find((n) => n.status === "draft")?.instruction, phoneEdited);
    await p.unroute(sendRoute);

    await p.locator(".dock .done").tap();
    await p.locator(".pin.applied").first().waitFor(WAIT);

    // Tap the pin to open the phone Comments sheet, then tap the row to return and flash the passage.
    await p.locator(".pin.applied").first().tap();
    await p.locator(".comments-head").waitFor(WAIT);
    const phoneRow = rows(p).filter({ hasText: phoneEdited });
    await phoneRow.waitFor(WAIT);
    const phoneKey = await phoneRow.getAttribute("data-comment-key");
    await p.waitForFunction((key) => document.activeElement?.dataset.commentKey === key, phoneKey, WAIT);
    await phoneRow.tap();
    await p.locator('#app[data-screen="page"]').waitFor(WAIT);
    await waitForFlashedBlock(p, PARAGRAPHS[2]);

    // Return to Comments list from the More menu, verify touch targets, Edit, and Delete with Undo.
    await p.locator('header.page-head [aria-label="More"]').tap();
    await p.getByRole("menuitem", { name: /^Comments \(1\)$/ }).tap();
    await rows(p).filter({ hasText: phoneEdited }).waitFor(WAIT);
    await p.locator(".comments-head .comments-close").tap();
    await p.locator('#app[data-screen="page"]').waitFor(WAIT);

    // Create a second draft on phone to exercise Edit and Delete + Undo from the phone Comments sheet.
    await p.locator("header.page-head button.room-note-comment").tap();
    await p.locator(".page-body p").filter({ hasText: PARAGRAPHS[3] }).tap();
    await sheet(p).waitFor(WAIT);
    const phoneSecond = "Phone second draft for edit and delete";
    await field(p).fill(phoneSecond);
    await sheet(p).getByRole("button", { name: "Add to batch", exact: true }).tap();
    await sheet(p).waitFor({ state: "detached", ...WAIT });
    await waitForServerNotes(p, PHONE_NOTE, { status: "draft", instruction: phoneSecond }, "phone second draft saved");
    await p.locator(".dock .dock-open-comments").tap();
    await rows(p).filter({ hasText: phoneSecond }).waitFor(WAIT);
    const secondKey = await rows(p).filter({ hasText: phoneSecond }).getAttribute("data-comment-key");
    for (const act of ["edit", "delete"]) {
      const box = await action(p, secondKey, act).boundingBox();
      assert.ok(box && box.width >= 43.95 && box.height >= 43.95, `phone ${act} button >= 44x44 (${JSON.stringify(box)})`);
    }
    await action(p, secondKey, "delete").tap();
    await p.locator(`.comment-row[data-comment-key="${secondKey}"]`).waitFor({ state: "detached", ...WAIT });
    await toastUndo(p).tap();
    await rows(p).filter({ hasText: phoneSecond }).waitFor(WAIT);
    await shot(p, "comments-phone");
    assert.deepEqual(phone.errors, []);
    console.log(`✓ ${engine} phone: sheet draft, newline on Enter, edit, failed send retry, pin <-> list round-trip`);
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
