/**
 * Drawing (Pen, Arrow, Erase) on a note and on a picture across mouse, stylus pen
 * (with pressure) and touch input, plus Undo via Delete/Discard, reload persistence
 * with exact SVG strokes, unloaded-media guard, and live sync to a second device.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot, waitForSteadyLayout } from "./fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const watchdog = setTimeout(() => { console.error("Drawing check timed out"); process.exit(1); }, 180_000);
watchdog.unref();

const NOTE = "Projects/Website Relaunch/Drawing check.md";
const PICTURE = "Projects/Website Relaunch/Homepage wireframe.png";
const WAIT = { timeout: 12_000 };

const PARAGRAPHS = [
  "First paragraph for mouse freehand drawing and stroke grouping.",
  "Second paragraph for stylus pressure stroke testing.",
  "Third paragraph acts as the start of an arrow mark.",
  "Fourth paragraph receives the tip of the arrow mark.",
  "Fifth paragraph for touch drawing on a phone viewport.",
  ...Array.from({ length: 8 }, (_, i) => `Extra paragraph ${i + 6} keeps the note body full height.`),
];
const NOTE_TEXT = `# Drawing check\n\n${PARAGRAPHS.join("\n\n")}\n`;

const urlPath = (path) => "#/p/" + path.split("/").map(encodeURIComponent).join("/");
const sheet = (page) => page.getByRole("dialog", { name: "Comment", exact: true });
const field = (page) => sheet(page).locator("textarea");
const paint = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function openPicture(page) {
  await page.evaluate((hash) => { location.hash = hash; }, urlPath(PICTURE));
  await page.locator(".page-body img.image-target[data-ink-ready]").waitFor(WAIT);
  await paint(page);
}

/** The saved drawings on a page. */
async function fetchDrawings(page, path) {
  const res = await page.request.get(fx.origin + "/api/annotations?path=" + encodeURIComponent(path));
  assert.equal(res.status(), 200);
  return (await res.json()).notes.filter((note) => note.ink);
}

async function waitForDraftSettled(page, path, instruction) {
  await waitForAsync(page, async ({ p, text }) => {
    const res = await fetch("/api/annotations?path=" + encodeURIComponent(p), { headers: { "X-Peers": "1" }, cache: "no-store" });
    if (!res.ok) return false;
    const { notes } = await res.json();
    return notes.some((n) => n.status === "draft" && n.instruction === text && Boolean(n.attachment_id));
  }, { p: path, text: instruction }, `settled draft "${instruction}" on ${path}`, 12_000);
  await paint(page);
}

async function waitForDraftCount(page, path, count) {
  await waitForAsync(page, async ({ p, want }) => {
    const res = await fetch("/api/annotations?path=" + encodeURIComponent(p), { headers: { "X-Peers": "1" }, cache: "no-store" });
    if (!res.ok) return false;
    const { notes } = await res.json();
    return notes.filter((n) => n.status === "draft").length === want;
  }, { p: path, want: count }, `${count} saved drafts on ${path}`, 12_000);
}

async function readSvgMarks(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".ink-layer g.mark[data-key]")].map((g) => ({
      key: g.dataset.key,
      classes: [...g.classList].sort(),
      paths: [...g.querySelectorAll("path")].map((p) => p.getAttribute("d")),
      widths: [...g.querySelectorAll("path")].map((p) => p.style.strokeWidth || ""),
    })),
  );
}

async function drawMouseStroke(page, points) {
  await page.mouse.move(points[0].x, points[0].y);
  await page.mouse.down();
  for (let i = 1; i < points.length; i++) {
    await page.mouse.move(points[i].x, points[i].y, { steps: 4 });
  }
  await page.mouse.up();
}

/**
 * Dispatch a pen (with pressure) or touch stroke through the ink layer's hit test.
 * Untrusted pointer events have no browser pointer ID to capture, so stub setPointerCapture
 * only for the duration of the synthetic stroke.
 */
async function drawPointerStroke(page, points, { pointerType, pressure = 0.5 }) {
  const strokeWidth = await page.evaluate(({ pts, pointerType, pressure }) => {
    const svg = document.querySelector(".page-frame.drawing .ink-layer");
    if (!svg) throw new Error("Expected active drawing ink layer");
    const hit = document.elementFromPoint(pts[0].x, pts[0].y);
    if (!svg.contains(hit)) throw new Error("Start point did not hit ink layer: " + hit?.tagName);
    const make = (type, pt, buttons) => new PointerEvent(type, {
      bubbles: true, cancelable: true, isPrimary: true, pointerId: 77, button: 0,
      pointerType, pressure: type === "pointerup" ? 0 : pressure,
      clientX: pt.x, clientY: pt.y, buttons,
    });
    svg.setPointerCapture = () => {};
    try {
      hit.dispatchEvent(make("pointerdown", pts[0], 1));
      for (let i = 1; i < pts.length; i++) svg.dispatchEvent(make("pointermove", pts[i], 1));
      const path = svg.querySelector("g.mark.draft:not([data-key]) path:last-of-type");
      const width = path?.style.strokeWidth ?? "";
      svg.dispatchEvent(make("pointerup", pts.at(-1), 0));
      return width;
    } finally {
      delete svg.setPointerCapture;
    }
  }, { pts: points, pointerType, pressure });
  return strokeWidth;
}

async function eraseMarkByKey(page, key) {
  const pt = await page.locator(`.ink-layer g.mark[data-key="${key}"] path`).first().evaluate((path) => {
    const pos = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
    return { x: pos.x, y: pos.y };
  });
  await page.mouse.click(pt.x, pt.y);
  await page.locator(`.ink-layer g.mark[data-key="${key}"]`).waitFor({ state: "detached", ...WAIT });
}

const fx = await fixture({
  states: "",
  prepare(vault) {
    writeFileSync(join(vault, NOTE), NOTE_TEXT);
  },
});

const owner = { id: fx.app.primaryOwnerId, name: "Sam" };
const browser = await playwright()[engine].launch();
let activePage;

try {
  // ---------------------------------------------------------------- desktop: draw on a note
  const desk = await fx.connect(browser, { width: 1440, height: 900, hash: urlPath(NOTE) });
  activePage = desk.page;
  const page = desk.page;
  await page.locator(".page-body [data-line]").first().waitFor(WAIT);
  await waitForSteadyLayout(page, ".page-body [data-line]");

  // Entering Pen mode expands note prose width to full ink coordinates (.has-text-ink).
  await page.keyboard.press("p");
  await page.locator(".page-frame.drawing.has-text-ink").waitFor(WAIT);
  const p0 = await page.locator(".page-body p").nth(0).boundingBox();

  // Escape on a fresh empty drawing cancels it and removes both the SVG mark and draft.
  await drawMouseStroke(page, [
    { x: p0.x + 12, y: p0.y + 8 },
    { x: p0.x + 90, y: p0.y + 18 },
  ]);
  await sheet(page).waitFor(WAIT);
  await page.locator(".target-hl:not(.hidden)").waitFor(WAIT);
  await page.keyboard.press("Escape");
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await page.locator(".ink-layer g.mark").waitFor({ state: "detached", ...WAIT });
  await waitForDraftCount(page, NOTE, 0);

  // Mouse multi-stroke pen drawing (two strokes within 700ms group into one mark with 2 paths).
  await page.keyboard.press("p");
  await page.locator(".page-frame.drawing").waitFor(WAIT);
  const uploadPromise = page.waitForResponse((r) => r.url().endsWith("/api/attachments") && r.ok());
  await drawMouseStroke(page, [
    { x: p0.x + 16, y: p0.y + 6 },
    { x: p0.x + 84, y: p0.y + 12 },
    { x: p0.x + 132, y: p0.y + 8 },
  ]);
  await drawMouseStroke(page, [
    { x: p0.x + 20, y: p0.y + 20 },
    { x: p0.x + 120, y: p0.y + 20 },
  ]);
  await sheet(page).waitFor(WAIT);
  assert.match(await sheet(page).locator(".target strong").innerText(), /^Drawing/);
  await field(page).fill("Mouse multi-stroke mark");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  const uploaded = await (await uploadPromise).json();
  assert.match(uploaded.attachment_id, /^att-[a-f0-9]{20}$/);
  await waitForDraftCount(page, NOTE, 1);

  // Pen (stylus) stroke with high pressure produces a wider stroke than default mouse width (2.6).
  const p1 = await page.locator(".page-body p").nth(1).boundingBox();
  const stylusWidth = await drawPointerStroke(page, [
    { x: p1.x + 18, y: p1.y + 8 },
    { x: p1.x + 76, y: p1.y + 16 },
    { x: p1.x + 140, y: p1.y + 10 },
  ], { pointerType: "pen", pressure: 0.9 });
  assert.ok(parseFloat(stylusWidth) > 3.5, `pen pressure scaled strokeWidth (${stylusWidth})`);
  await sheet(page).waitFor(WAIT);
  await field(page).fill("Stylus pen mark");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await waitForDraftSettled(page, NOTE, "Stylus pen mark");
  await waitForDraftCount(page, NOTE, 2);

  // Arrow stroke between two paragraphs renders a shaft and an arrowhead.
  await page.keyboard.press("a");
  await page.locator('header.page-head .tool[data-tool="arrow"][aria-pressed="true"]').waitFor(WAIT);
  const p2 = await page.locator(".page-body p").nth(2).boundingBox();
  const p3 = await page.locator(".page-body p").nth(3).boundingBox();
  await page.mouse.move(p2.x + 24, p2.y + p2.height / 2);
  await page.mouse.down();
  await page.mouse.move(p3.x + 90, p3.y + p3.height / 2, { steps: 4 });
  // A comment from somebody else arrives while the arrow is still in hand.
  fx.app.notes.upsert({
    path: NOTE, client_key: "drawing-meanwhile", tool: "select",
    anchor: { lines: [13, 13], quote: { exact: PARAGRAPHS[5] }, label: "Extra paragraph" }, instruction: "Arrives mid-arrow",
  }, owner);
  await fx.app.notes.send({ path: NOTE, keys: ["drawing-meanwhile"], idempotency_key: "send-meanwhile" }, async () => "drawing-thread", owner);
  await page.locator(".pin.sent").waitFor(WAIT);
  assert.equal(await page.locator(".ink-layer g.mark.draft:not([data-key])").count(), 1, "an arriving comment keeps the arrow being drawn");
  await page.mouse.move(p3.x + 160, p3.y + p3.height / 2, { steps: 4 });
  await page.mouse.up();
  await sheet(page).waitFor(WAIT);
  assert.match(await sheet(page).locator(".target strong").innerText(), /→/);
  assert.equal(await page.locator(".ink-layer g.mark path.arrowhead").count(), 1);
  await field(page).fill("Arrow connecting two paragraphs");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await waitForDraftCount(page, NOTE, 3);
  console.log(`✓ ${engine} desktop note: mouse multi-stroke, stylus pressure pen, and arrow drawings`);

  // Touch stroke on the same note from a phone viewport (393x852, touch).
  const phone = await fx.connect(browser, {
    width: 393, height: 852, hasTouch: true, isMobile: true, hash: urlPath(NOTE),
  });
  try {
    activePage = phone.page;
    const p = phone.page;
    await p.locator(".page-body [data-line]").first().waitFor(WAIT);
    await waitForSteadyLayout(p, ".page-body [data-line]");
    await p.locator("header.page-head button.room-note-comment").tap();
    await p.locator('.dock.is-active .tool-tab[data-tool="pen"]').tap();
    await p.locator(".page-frame.drawing").waitFor(WAIT);
    const p4 = await p.locator(".page-body p").nth(4).boundingBox();
    const touchWidth = await drawPointerStroke(p, [
      { x: p4.x + 14, y: p4.y + 8 },
      { x: p4.x + 100, y: p4.y + 14 },
      { x: p4.x + 180, y: p4.y + 10 },
    ], { pointerType: "touch" });
    assert.equal(touchWidth, "2.6");
    await sheet(p).and(p.locator(".is-phone-sheet")).waitFor(WAIT);
    await field(p).fill("Touch phone drawing");
    await sheet(p).getByRole("button", { name: "Add to batch", exact: true }).tap();
    await sheet(p).waitFor({ state: "detached", ...WAIT });
    await waitForDraftCount(p, NOTE, 4);
    assert.deepEqual(phone.errors, []);
    console.log(`✓ ${engine} phone note: touch stroke drawing saved`);
  } finally {
    await phone.ctx.close();
  }

  // Reload on desktop and verify all 4 marks return with the exact same SVG paths.
  activePage = page;
  await waitForAsync(page, () => document.querySelectorAll(".ink-layer g.mark[data-key]").length === 4, null, "4 marks on desktop", 12_000);
  const noteServerBefore = await fetchDrawings(page, NOTE);
  const mouseNote = noteServerBefore.find((n) => n.instruction === "Mouse multi-stroke mark");
  const stylusNote = noteServerBefore.find((n) => n.instruction === "Stylus pen mark");
  const arrowNote = noteServerBefore.find((n) => n.instruction === "Arrow connecting two paragraphs");
  assert.equal(mouseNote.ink.paths.length, 2, "two quick pen strokes grouped into one mark");
  const beforeReloadNote = await readSvgMarks(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".ink-layer g.mark[data-key]").nth(3).waitFor(WAIT);
  const afterReloadNote = await readSvgMarks(page);
  assert.deepEqual(
    afterReloadNote.map((m) => [m.key, m.paths]).sort(),
    beforeReloadNote.map((m) => [m.key, m.paths]).sort(),
    "note strokes match exactly after reload",
  );

  // Erase the arrow mark with the Eraser tool.
  await page.keyboard.press("e");
  await page.locator(".page-frame.erasing").waitFor(WAIT);
  await eraseMarkByKey(page, arrowNote.client_key);
  await waitForDraftCount(page, NOTE, 3);
  assert.equal((await fetchDrawings(page, NOTE)).some((n) => n.client_key === arrowNote.client_key), false);

  // Undo via Comments list Delete + Undo restores the deleted drawing with its exact ink paths.
  await page.keyboard.press("v");
  await page.locator("button.companion-dock").click();
  await page.locator(".bot-pane").getByRole("tab", { name: /^Comments/ }).click();
  await page.locator(`[data-comment-key="${stylusNote.client_key}"][data-comment-action="delete"]`).click();
  await page.locator(`.ink-layer g.mark[data-key="${stylusNote.client_key}"]`).waitFor({ state: "detached", ...WAIT });
  const undoBtn = page.locator(".toast:not(.out)").getByRole("button", { name: "Undo", exact: true });
  await undoBtn.waitFor(WAIT);
  await undoBtn.click();
  await waitForDraftCount(page, NOTE, 3);
  await waitForAsync(page, () => document.querySelectorAll(".ink-layer g.mark[data-key]").length === 3, null, "Undo restores mark", 12_000);
  const restoredStylus = (await fetchDrawings(page, NOTE)).find((n) => n.instruction === "Stylus pen mark");
  assert.deepEqual(restoredStylus.ink.paths, stylusNote.ink.paths, "Undo restored identical ink paths");

  // Undo via header Discard + Undo also restores all discarded drawing drafts.
  await page.locator("header.page-head .tool-pill .discard").click();
  await waitForAsync(page, () => document.querySelectorAll(".ink-layer g.mark[data-key]").length === 0, null, "Discard clears marks", 12_000);
  await undoBtn.waitFor(WAIT);
  await undoBtn.click();
  await waitForDraftCount(page, NOTE, 3);
  await waitForAsync(page, () => document.querySelectorAll(".ink-layer g.mark[data-key]").length === 3, null, "Discard Undo restores 3 marks", 12_000);
  await page.locator(".bot-pane .companion-close-btn:visible").first().click();
  console.log(`✓ ${engine} desktop note: reload preserves exact strokes, erase removes mark, Delete/Discard Undo restores strokes`);

  // ---------------------------------------------------------------- desktop: draw on a picture
  // Hold the image bytes first to verify unloaded media refuses ink.
  let releaseImage;
  const imageHeld = new Promise((resolve) => { releaseImage = resolve; });
  let imageRequested;
  const imageStarted = new Promise((resolve) => { imageRequested = resolve; });
  const picRoute = (url) => url.pathname === "/api/raw" && url.searchParams.get("path") === PICTURE;
  const picHandler = async (route) => {
    imageRequested();
    await imageHeld;
    await route.continue().catch(() => {});
  };
  await page.route(picRoute, picHandler);
  try {
    await page.evaluate((hash) => { location.hash = hash; }, urlPath(PICTURE));
    await imageStarted;
    await page.locator(".image-target").waitFor(WAIT);
    await page.keyboard.press("p");
    const placeholderBox = await page.locator(".image-target").boundingBox();
    await drawMouseStroke(page, [
      { x: placeholderBox.x + 1, y: placeholderBox.y + 1 },
      { x: placeholderBox.x + 40, y: placeholderBox.y + 20 },
    ]);
    assert.equal(await page.locator(".ink-layer g.mark").count(), 0, "unloaded picture ignores ink");
    releaseImage();
    await page.locator(".image-target[data-ink-ready]").waitFor(WAIT);
  } finally {
    releaseImage();
    await page.unroute(picRoute, picHandler);
  }
  await paint(page);

  const imgBox = await page.locator(".image-target").boundingBox();
  assert.ok(imgBox && imgBox.width > 200 && imgBox.height > 200);

  // Mouse Pen drawing on the picture.
  await page.keyboard.press("p");
  await page.locator(".page-frame.drawing").waitFor(WAIT);
  const picUpload = page.waitForResponse((r) => r.url().endsWith("/api/attachments") && r.ok());
  await drawMouseStroke(page, [
    { x: imgBox.x + 50, y: imgBox.y + 60 },
    { x: imgBox.x + 140, y: imgBox.y + 90 },
    { x: imgBox.x + 200, y: imgBox.y + 65 },
  ]);
  await sheet(page).waitFor(WAIT);
  assert.match(await sheet(page).locator(".target strong").innerText(), /Region of the image/);
  await field(page).fill("Picture mouse pen mark");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  assert.match((await (await picUpload).json()).attachment_id, /^att-[a-f0-9]{20}$/);

  // Stylus Pen stroke on the picture.
  const stylusImg = await page.locator(".image-target").boundingBox();
  assert.ok(stylusImg);
  const picStylusWidth = await drawPointerStroke(page, [
    { x: stylusImg.x + 60, y: stylusImg.y + 180 },
    { x: stylusImg.x + 170, y: stylusImg.y + 210 },
  ], { pointerType: "pen", pressure: 0.85 });
  assert.ok(parseFloat(picStylusWidth) > 3.4);
  await sheet(page).waitFor(WAIT);
  await field(page).fill("Picture stylus mark");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await waitForDraftSettled(page, PICTURE, "Picture stylus mark");

  // Arrow stroke on the picture.
  await page.keyboard.press("a");
  await page.locator('header.page-head .tool[data-tool="arrow"][aria-pressed="true"]').waitFor(WAIT);
  const arrowImg = await page.locator(".image-target").boundingBox();
  assert.ok(arrowImg);
  await drawMouseStroke(page, [
    { x: arrowImg.x + 70, y: arrowImg.y + 300 },
    { x: arrowImg.x + 240, y: arrowImg.y + 340 },
  ]);
  await sheet(page).waitFor(WAIT);
  await field(page).fill("Picture arrow mark");
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  await sheet(page).waitFor({ state: "detached", ...WAIT });
  await waitForDraftCount(page, PICTURE, 3);

  // Reload the picture and confirm the exact same 3 marks and SVG paths render.
  const beforePicReload = await readSvgMarks(page);
  assert.equal(beforePicReload.length, 3);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".image-target[data-ink-ready]").waitFor(WAIT);
  await page.locator(".ink-layer g.mark[data-key]").nth(2).waitFor(WAIT);
  const afterPicReload = await readSvgMarks(page);
  assert.deepEqual(
    afterPicReload.map((m) => [m.key, m.paths]).sort(),
    beforePicReload.map((m) => [m.key, m.paths]).sort(),
    "picture strokes match exactly after reload",
  );

  // Erase the arrow on the picture and confirm it stays gone across reload.
  const picArrow = (await fetchDrawings(page, PICTURE)).find((n) => n.instruction === "Picture arrow mark");
  await page.keyboard.press("e");
  await eraseMarkByKey(page, picArrow.client_key);
  await waitForDraftCount(page, PICTURE, 2);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".image-target[data-ink-ready]").waitFor(WAIT);
  await page.locator(".ink-layer g.mark[data-key]").nth(1).waitFor(WAIT);
  assert.equal(await page.locator(".ink-layer g.mark[data-key]").count(), 2);
  console.log(`✓ ${engine} desktop picture: unloaded guard, mouse/stylus/arrow strokes, reload persistence, erase`);

  // ---------------------------------------------------------------- second device sees saved drawings
  const device2 = await fx.connect(browser, { width: 1440, height: 900, hash: urlPath(NOTE) });
  try {
    const d2 = device2.page;
    await d2.locator(".ink-layer g.mark[data-key]").nth(2).waitFor(WAIT);
    const d2NoteMarks = await readSvgMarks(d2);
    const d1NoteNotes = await fetchDrawings(page, NOTE);
    assert.deepEqual(
      d2NoteMarks.map((m) => m.paths).sort(),
      d1NoteNotes.map((n) => n.ink.paths).sort(),
      "second device renders the exact saved note strokes",
    );

    // Open the picture on Device 2, verify existing 2 marks, then draw a new stroke on Device 1
    // and verify Device 2 receives it live without reloading.
    await openPicture(d2);
    await d2.locator(".ink-layer g.mark[data-key]").nth(1).waitFor(WAIT);
    const d1PicBefore = await readSvgMarks(page);
    const d2PicBefore = await readSvgMarks(d2);
    assert.deepEqual(
      d2PicBefore.map((m) => [m.key, m.paths]).sort(),
      d1PicBefore.map((m) => [m.key, m.paths]).sort(),
      "second device renders the exact saved picture strokes",
    );

    await page.keyboard.press("p");
    await page.locator(".page-frame.drawing").waitFor(WAIT);
    const box1 = await page.locator(".image-target").boundingBox();
    await drawMouseStroke(page, [
      { x: box1.x + 260, y: box1.y + 120 },
      { x: box1.x + 360, y: box1.y + 170 },
    ]);
    await sheet(page).waitFor(WAIT);
    await field(page).fill("Live synced picture drawing");
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await sheet(page).waitFor({ state: "detached", ...WAIT });

    await d2.locator(".ink-layer g.mark[data-key]").nth(2).waitFor(WAIT);
    const d1PicAfter = await readSvgMarks(page);
    const d2PicAfter = await readSvgMarks(d2);
    assert.deepEqual(
      d2PicAfter.map((m) => [m.key, m.paths]).sort(),
      d1PicAfter.map((m) => [m.key, m.paths]).sort(),
      "second device received the new drawing live with identical strokes",
    );

    // Send the picture drawings and confirm both devices keep rendering the sent strokes.
    await page.locator("header.page-head .tool-pill .send").click();
    await d2.locator(".ink-layer g.mark.final").nth(2).waitFor(WAIT);
    await shot(d2, "drawing-device2-picture");
    assert.deepEqual(device2.errors, []);
    console.log(`✓ ${engine} second device: sees saved note and picture drawings and live updates`);
  } finally {
    await device2.ctx.close();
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
