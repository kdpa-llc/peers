/**
 * Comment pins across all four page kinds: note, picture, PDF and sandboxed Space.
 * Verifies target alignment, stability across scroll, resize and text zoom,
 * pin count/state agreement with the Comments list, pin <-> list navigation,
 * and 44x44 touch targets on phone (393x852, touch).
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const watchdog = setTimeout(() => { console.error("Comment pins check timed out"); process.exit(1); }, 180_000);
watchdog.unref();

const NOTE = "Projects/Website Relaunch/Pin check.md";
const PICTURE = "Projects/Website Relaunch/Homepage wireframe.png";
const PDF = "Projects/Q1 Tax Filing/Income summary revised.pdf";
const SPACE = "Projects/Website Relaunch/Space/index.html";
const WAIT = { timeout: 15_000 };

const FILLER = Array.from(
  { length: 14 },
  (_, i) => `Filler paragraph ${i + 1} has enough words to wrap across multiple lines when the viewport narrows.`,
);
const GROUP_LINE_A = "Grouped target paragraph line one with enough text to wrap cleanly.";
const GROUP_LINE_B = "Grouped target paragraph line two stays inside the same block.";
const LOST_LINE = "Unresolved target paragraph below the grouped target.";
const ANSWERED_LINE = "Answered target paragraph near the bottom of the note.";
const NOTE_TEXT = [
  "# Pin check",
  "First draft target paragraph at the top.",
  ...FILLER.slice(0, 11),
  `${GROUP_LINE_A}\n${GROUP_LINE_B}`,
  LOST_LINE,
  ANSWERED_LINE,
  ...FILLER.slice(11),
].join("\n\n") + "\n";

const GROUP_START = 27;
const LOST_START = 30;
const ANSWERED_START = 32;

const urlPath = (path) => "#/p/" + path.split("/").map(encodeURIComponent).join("/");
const sheet = (page) => page.getByRole("dialog", { name: "Comment", exact: true });
const paint = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function waitForPageReady(page, kind) {
  if (kind === "note") {
    await page.locator(`.page-body [data-line="${GROUP_START}-${GROUP_START + 1}"]`).waitFor(WAIT);
    await page.locator(".pin").first().waitFor(WAIT);
  } else if (kind === "picture") {
    await page.waitForFunction(() => {
      const img = document.querySelector(".page-body img.image-target");
      return Boolean(img && img.complete && img.naturalWidth > 0 && document.querySelector(".pin"));
    }, null, WAIT);
  } else if (kind === "PDF") {
    await page.waitForFunction(() => {
      const box = document.querySelector('.pdf-page[data-page="1"]');
      const canvas = box?.querySelector("canvas");
      return Boolean(box && canvas && box.clientHeight > 100 && document.querySelector(".pin"));
    }, null, WAIT);
  } else if (kind === "space") {
    await page.locator(".app-view[data-space-cards]").waitFor(WAIT);
    // Verify the Space runs in an opaque sandboxed iframe without allow-same-origin.
    const sandbox = await page.locator("iframe.app-frame").getAttribute("sandbox");
    assert.ok(sandbox && sandbox.includes("allow-scripts") && !sandbox.includes("allow-same-origin"),
      `Space iframe must be sandboxed without allow-same-origin (${sandbox})`);
    await page.frameLocator("iframe.app-frame").locator(".pk-pin-control").first().waitFor(WAIT);
  }
  await paint(page);
}

/** Measure after a resize or scroll. On a busy computer the pins can follow a few frames later. */
async function settledAlignment(page, kind) {
  for (let tries = 0; ; tries++) {
    await paint(page);
    const m = await measureAlignment(page, kind);
    if (!m || (m.dy <= 3 && (m.dx ?? 0) <= 3) || tries >= 30) return m;
  }
}

/** Measure how closely a pin sits vertically on its target (within frame coordinates). */
async function measureAlignment(page, kind) {
  if (kind === "space") {
    return page.frameLocator("iframe.app-frame").locator('[data-card="timeline"]').evaluate((card) => {
      const pin = card.querySelector(":scope > .pk-pin-control");
      if (!pin) return null;
      const c = card.getBoundingClientRect();
      const p = pin.getBoundingClientRect();
      // kit.css places .pk-pin-control at top: -19px, right: -13px on its card.
      return {
        scrollY: window.scrollY,
        cardWidth: c.width,
        cardTop: c.top,
        dy: Math.abs(p.top - (c.top - 19)),
        dx: Math.abs(p.right - (c.right + 13)),
      };
    });
  }
  return page.evaluate((kind) => {
    const pin = [...document.querySelectorAll(".pin")].find((el) => el.textContent?.trim() === "2");
    if (!pin) return null;
    const p = pin.getBoundingClientRect();
    let targetY;
    let targetWidth;
    if (kind === "note") {
      const block = document.querySelector('.page-body [data-line="27-28"]');
      if (!block) return null;
      const b = block.getBoundingClientRect();
      targetY = b.top;
      targetWidth = b.width;
    } else if (kind === "picture") {
      const img = document.querySelector(".page-body img.image-target");
      if (!img) return null;
      const b = img.getBoundingClientRect();
      targetY = b.top + 0.44 * b.height;
      targetWidth = b.width;
    } else {
      const pdfPage = document.querySelector('.pdf-page[data-page="1"]');
      if (!pdfPage) return null;
      const b = pdfPage.getBoundingClientRect();
      targetY = b.top + 0.44 * b.height;
      targetWidth = b.width;
    }
    const scroll = document.querySelector(".page-scroll");
    const body = document.querySelector(".page-body")?.getBoundingClientRect();
    const mark = pin.querySelector(".pin-mark")?.getBoundingClientRect();
    // page.css translates .pin by -11px vertically so its 44px box centres on the target line.
    return {
      scrollTop: scroll?.scrollTop ?? 0,
      scrollMax: scroll ? scroll.scrollHeight - scroll.clientHeight : 0,
      targetY,
      targetWidth,
      pinTop: p.top,
      dy: Math.abs((p.top + 11) - targetY),
      textGap: kind === "note" && body && mark ? mark.left - body.right : null,
      rightEdgeGap: scroll ? scroll.getBoundingClientRect().right - p.right : null,
    };
  }, kind);
}

async function checkPinTapTargets(page, kind) {
  const root = kind === "space" ? page.frameLocator("iframe.app-frame") : page;
  const selector = kind === "space" ? ".pk-pin-control" : ".pin";
  const count = await root.locator(selector).count();
  assert.ok(count >= 3, `${kind}: expected at least 3 pins, got ${count}`);
  for (let i = 0; i < count; i++) {
    const pin = root.locator(selector).nth(i);
    await pin.scrollIntoViewIfNeeded();
    await paint(page);
    const info = await pin.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const pts = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.left + 2, r.top + r.height / 2],
        [r.right - 2, r.top + r.height / 2],
        [r.left + r.width / 2, r.top + 2],
        [r.left + r.width / 2, r.bottom - 2],
      ];
      const hit = pts.every(([x, y]) => el.contains(document.elementFromPoint(x, y)));
      return { width: r.width, height: r.height, hit, label: el.getAttribute("aria-label") };
    });
    assert.ok(info.width >= 43.95 && info.height >= 43.95,
      `${kind} pin ${i} (${info.label}) must be >= 44x44, got ${JSON.stringify(info)}`);
    assert.equal(info.hit, true, `${kind} pin ${i} (${info.label}) hit area unobstructed`);
  }
}

async function checkPage(page, kind, path, expected, touch) {
  const press = (target) => (touch ? target.tap() : target.click());
  const root = kind === "space" ? page.frameLocator("iframe.app-frame") : page;
  const pinSelector = kind === "space" ? ".pk-pin-control" : ".pin";
  const pins = root.locator(pinSelector);

  await page.goto(fx.origin + "/" + urlPath(path), { waitUntil: "domcontentloaded" });
  await waitForPageReady(page, kind);

  // 1. Pin count, grouped pin count/state/colour, and Comment button open count agree.
  assert.equal(await pins.count(), expected.pinCount, `${kind}: expected ${expected.pinCount} pins`);
  const group = pins.filter({ hasText: /^2$/ });
  await group.waitFor(WAIT);
  assert.equal(await group.getAttribute("aria-label"), "2 comments: 1 failed, 1 sent");
  assert.match(await group.getAttribute("class"), /\bfailed\b/);
  const markSel = kind === "space" ? ".pk-pin-mark" : ".pin-mark";
  assert.equal(await group.locator(markSel).evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    el.append(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(el).backgroundColor === want;
  }), true, `${kind}: grouped pin uses failed priority colour`);
  for (const mark of await root.locator(markSel).all()) {
    const { width, height } = await mark.evaluate((el) => { const r = el.getBoundingClientRect(); return { width: r.width, height: r.height }; });
    assert.ok(width >= 15 && height >= 15, `${kind}: the pin's mark is big enough to see (${width} x ${height})`);
  }
  assert.equal(await page.locator(".comment-btn:visible .count").first().textContent(), String(expected.openCount));

  // 2. Pin sits on its target.
  const initial = await measureAlignment(page, kind);
  assert.ok(initial, `${kind}: measured initial alignment`);
  if (kind === "space") {
    assert.ok(initial.dy <= 3 && initial.dx <= 3, `${kind}: pin sits on card corner (${JSON.stringify(initial)})`);
  } else {
    assert.ok(initial.dy <= 4, `${kind}: pin sits on its target (${JSON.stringify(initial)})`);
    if (kind === "note") {
      assert.ok(initial.textGap >= 1.9, `${kind}: pin mark clears prose (${JSON.stringify(initial)})`);
    }
  }

  // 3. Pin stays on its target after scroll, resize and (on a note) text zoom.
  if (!touch) {
    // Stay in desktop layout (>= 820px) so resize tests live ResizeObserver/CSS repositioning
    // without triggering a compact-mode page rebuild. Pin the sidebar if needed so width shrinks.
    await page.setViewportSize({ width: 840, height: 520 });
    const resized = await settledAlignment(page, kind);
    assert.ok(resized, `${kind}: measured alignment after resize`);
    if (kind === "space") {
      assert.ok(resized.dy <= 3 && resized.dx <= 3, `${kind}: pin stays on card after resize (${JSON.stringify(resized)})`);
    } else {
      assert.ok(resized.dy <= 5, `${kind}: pin stays on target after resize (${JSON.stringify(resized)})`);
    }

    // Scroll the page/frame and verify the pin moves with its target.
    if (kind === "space") {
      await page.frameLocator("iframe.app-frame").locator("body").evaluate(() => window.scrollTo(0, 220));
      const scrolled = await settledAlignment(page, kind);
      assert.ok(scrolled.scrollY >= 100, `${kind}: frame scrolled (${scrolled.scrollY})`);
      assert.ok(scrolled.dy <= 3 && scrolled.dx <= 3, `${kind}: pin stays on card after scroll (${JSON.stringify(scrolled)})`);
    } else {
      await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = Math.min(200, el.scrollHeight - el.clientHeight); });
      const scrolled = await settledAlignment(page, kind);
      assert.ok(scrolled.scrollTop >= 80, `${kind}: page scrolled (${scrolled.scrollTop})`);
      assert.ok(scrolled.dy <= 5, `${kind}: pin stays on target after scroll (${JSON.stringify(scrolled)})`);
    }

    // Text zoom on a note shifts every paragraph; ResizeObserver keeps the pin aligned.
    if (kind === "note") {
      const beforeZoom = await measureAlignment(page, kind);
      await page.evaluate(() => { document.documentElement.style.fontSize = "22px"; });
      await page.waitForFunction(
        (prevY) => {
          const b = document.querySelector('.page-body [data-line="27-28"]');
          return Boolean(b && Math.abs(b.getBoundingClientRect().top - prevY) > 15);
        },
        beforeZoom.targetY,
        WAIT,
      );
      const zoomed = await settledAlignment(page, kind);
      assert.ok(zoomed.dy <= 5, `note: pin stays on target after text zoom (${JSON.stringify(zoomed)})`);
      await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    const restored = await settledAlignment(page, kind);
    assert.ok(restored && restored.dy <= 5, `${kind}: pin stays aligned after restoring viewport (${JSON.stringify(restored)})`);
  } else {
    // On touch phone, check 44x44 tap targets, live ResizeObserver width shrink (393 -> 320 -> 393), and scroll.
    await checkPinTapTargets(page, kind);
    await page.setViewportSize({ width: 320, height: 600 });
    const narrow = await settledAlignment(page, kind);
    assert.ok(narrow, `phone ${kind}: measured alignment at 320px`);
    if (kind === "space") {
      assert.ok(Math.abs(narrow.cardWidth - initial.cardWidth) > 20, `phone space resized (${initial.cardWidth} -> ${narrow.cardWidth})`);
      assert.ok(narrow.dy <= 3 && narrow.dx <= 3, `phone ${kind}: pin tracks live resize to 320px (${JSON.stringify(narrow)})`);
    } else {
      assert.ok(Math.abs(narrow.targetWidth - initial.targetWidth) > 20, `phone ${kind} resized (${initial.targetWidth} -> ${narrow.targetWidth})`);
      assert.ok(narrow.dy <= 5, `phone ${kind}: pin tracks live resize to 320px (${JSON.stringify(narrow)})`);
    }
    await page.setViewportSize({ width: 393, height: 852 });
    await paint(page);
    if (kind === "space") {
      await page.frameLocator("iframe.app-frame").locator("body").evaluate(() => window.scrollTo(0, 180));
      const scrolled = await settledAlignment(page, kind);
      assert.ok(scrolled.scrollY >= 80 && scrolled.dy <= 3 && scrolled.dx <= 3,
        `phone ${kind}: pin follows scroll (${JSON.stringify(scrolled)})`);
    } else if (initial.scrollMax >= 80) {
      await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = Math.min(180, el.scrollHeight - el.clientHeight); });
      const scrolled = await settledAlignment(page, kind);
      assert.ok(scrolled.scrollTop >= 80 && scrolled.dy <= 5,
        `phone ${kind}: pin follows scroll (${JSON.stringify(scrolled)})`);
    }
  }

  // 4. Tapping the draft pin opens the Comment sheet with the draft's words.
  const draftPin = pins.and(root.locator(".draft"));
  await draftPin.scrollIntoViewIfNeeded();
  await paint(page);
  await press(draftPin);
  await sheet(page).waitFor(WAIT);
  assert.equal(await sheet(page).locator("textarea").inputValue(), expected.draftText);
  await press(sheet(page).getByRole("button", { name: "Add to batch", exact: true }));
  await sheet(page).waitFor({ state: "detached", ...WAIT });

  // 5. Tapping the grouped "2" pin opens the Comments list focused on its row and matching list rows.
  await group.scrollIntoViewIfNeeded();
  await paint(page);
  await press(group);
  const pane = page.locator(".bot-pane");
  const listRows = pane.locator(".comments-list .comment-row");
  await listRows.filter({ hasText: expected.sentText }).waitFor(WAIT);
  assert.deepEqual(await listRows.locator(".comment-text").allTextContents(), expected.openOrder);
  if (!touch) {
    assert.equal(await pane.getByRole("tab", { name: /^Comments/ }).locator(".count").textContent(), String(expected.openCount));
  } else {
    assert.equal(await pane.locator(".comments-head .count").textContent(), String(expected.openCount));
  }
  await page.waitForFunction(
    (key) => document.activeElement?.getAttribute("data-comment-key") === key,
    expected.sentKey,
    WAIT,
  );

  // 6. Tapping a list row reveals and flashes its target on the page.
  const sentRow = listRows.filter({ hasText: expected.sentText });
  await press(sentRow);
  if (touch) await page.locator('#app[data-screen="page"]').waitFor(WAIT);
  if (kind === "note") {
    await page.locator(`.page-body [data-line="${GROUP_START}-${GROUP_START + 1}"].flash`).waitFor({ timeout: 5_000 });
  } else if (kind === "picture" || kind === "PDF") {
    await page.locator(".comment-region-flash.flash").waitFor({ timeout: 5_000 });
  } else {
    await page.frameLocator("iframe.app-frame").locator('[data-card="timeline"]').evaluate((el) => new Promise((resolve, reject) => {
      if (el.getAnimations().length) return resolve();
      const end = performance.now() + 3_000;
      const check = () => {
        if (el.getAnimations().length) resolve();
        else if (performance.now() > end) reject(new Error("Space card did not flash"));
        else requestAnimationFrame(check);
      };
      check();
    }));
  }

  // Close the companion on desktop before navigating to the next page.
  if (!touch) {
    const closeBtn = pane.locator(".companion-close-btn:visible").first();
    if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click();
  }
  console.log(`✓ ${engine} ${touch ? "phone" : "desktop"} ${kind}: pin alignment, scroll/resize, count agreement, pin <-> list`);
}

const fx = await fixture({
  states: "",
  prepare(vault) {
    writeFileSync(join(vault, NOTE), NOTE_TEXT);
  },
});

const owner = { id: fx.app.primaryOwnerId, name: "Sam" };
let tick = 0;
async function seedKinds() {
  const stamp = () => {
    tick += 1000;
    fx.clock.advance(1000);
    return fx.clock.now().toISOString();
  };
  const sendAs = async (path, key, outcome) => {
    const tid = `pin-thread-${key}`;
    await fx.app.notes.send({ path, keys: [key], idempotency_key: `send-${key}` }, async () => tid, owner);
    if (outcome === "failed" || outcome === "idle") {
      const at = stamp();
      fx.app.notes.onThread({
        id: tid, projectId: "demo", title: key, state: outcome,
        ...(outcome === "failed" ? { error: "Pin check failure" } : {}),
        createdAt: at, updatedAt: at, lastRunAt: at, archived: false,
      });
    }
  };

  // Note: 4 pins (draft, grouped 2 = sent+failed, unresolved, answered) -> 5 open comments.
  fx.app.notes.upsert({
    path: NOTE, client_key: "pin-note-draft", tool: "select",
    anchor: { lines: [3, 3], quote: { exact: "First draft target paragraph at the top." }, label: "First draft target paragraph at the top." },
    instruction: "Note draft comment",
  }, owner);
  stamp();
  fx.app.notes.upsert({
    path: NOTE, client_key: "pin-note-sent", tool: "select",
    anchor: { lines: [GROUP_START, GROUP_START], quote: { exact: GROUP_LINE_A }, label: GROUP_LINE_A },
    instruction: "Note sent comment",
  }, owner);
  stamp();
  fx.app.notes.upsert({
    path: NOTE, client_key: "pin-note-failed", tool: "select",
    anchor: { lines: [GROUP_START + 1, GROUP_START + 1], quote: { exact: GROUP_LINE_B }, label: GROUP_LINE_B },
    instruction: "Note failed comment",
  }, owner);
  stamp();
  fx.app.notes.upsert({
    path: NOTE, client_key: "pin-note-lost", tool: "select", doc_blob: "stale-note-hash",
    anchor: { lines: [LOST_START, LOST_START], quote: { exact: "Missing quote for unresolved pin." }, label: LOST_LINE },
    instruction: "Note lost comment",
  }, owner);
  stamp();
  fx.app.notes.upsert({
    path: NOTE, client_key: "pin-note-answered", tool: "select",
    anchor: { lines: [ANSWERED_START, ANSWERED_START], quote: { exact: ANSWERED_LINE }, label: ANSWERED_LINE },
    instruction: "Note answered comment",
  }, owner);
  await sendAs(NOTE, "pin-note-sent", "sent");
  await sendAs(NOTE, "pin-note-failed", "failed");
  await sendAs(NOTE, "pin-note-lost", "sent");
  await sendAs(NOTE, "pin-note-answered", "idle");

  // Picture and PDF: 3 pins (draft, grouped 2 = sent+failed, answered) -> 4 open comments each.
  for (const [tag, path, pageNum] of [["pic", PICTURE, undefined], ["pdf", PDF, 1]]) {
    const anchor = (y) => ({
      ...(pageNum ? { page: pageNum, label: `Page ${pageNum}` } : { label: "Region of the image" }),
      region: [0.12, y, 0.24, 0.08],
    });
    fx.app.notes.upsert({ path, client_key: `pin-${tag}-draft`, tool: "pen", anchor: anchor(0.14), instruction: `${tag} draft comment` }, owner);
    stamp();
    fx.app.notes.upsert({ path, client_key: `pin-${tag}-sent`, tool: "pen", anchor: anchor(0.44), instruction: `${tag} sent comment` }, owner);
    stamp();
    fx.app.notes.upsert({ path, client_key: `pin-${tag}-failed`, tool: "pen", anchor: anchor(0.44), instruction: `${tag} failed comment` }, owner);
    stamp();
    fx.app.notes.upsert({ path, client_key: `pin-${tag}-answered`, tool: "pen", anchor: anchor(0.74), instruction: `${tag} answered comment` }, owner);
    await sendAs(path, `pin-${tag}-sent`, "sent");
    await sendAs(path, `pin-${tag}-failed`, "failed");
    await sendAs(path, `pin-${tag}-answered`, "idle");
  }

  // Space: 4 pins (draft on decision, grouped 2 = sent+failed on timeline, unresolved on next-actions, sent on closed-week) -> 5 open.
  fx.app.notes.upsert({ path: SPACE, client_key: "pin-space-draft", tool: "select", anchor: { card: "decision", label: "Pricing page decision" }, instruction: "Space draft comment" }, owner);
  stamp();
  fx.app.notes.upsert({ path: SPACE, client_key: "pin-space-sent", tool: "select", anchor: { card: "timeline", label: "Timeline" }, instruction: "Space sent comment" }, owner);
  stamp();
  fx.app.notes.upsert({ path: SPACE, client_key: "pin-space-failed", tool: "select", anchor: { card: "timeline", label: "Timeline" }, instruction: "Space failed comment" }, owner);
  stamp();
  fx.app.notes.upsert({
    path: SPACE, client_key: "pin-space-lost", tool: "select",
    anchor: { card: "next-actions", label: "Next actions", quote: { exact: "Sentence removed from card" } },
    instruction: "Space lost comment",
  }, owner);
  stamp();
  fx.app.notes.upsert({ path: SPACE, client_key: "pin-space-other", tool: "select", anchor: { card: "closed-week", label: "Closed this week" }, instruction: "Space closed comment" }, owner);
  await sendAs(SPACE, "pin-space-sent", "sent");
  await sendAs(SPACE, "pin-space-failed", "failed");
  await sendAs(SPACE, "pin-space-lost", "sent");
  await sendAs(SPACE, "pin-space-other", "sent");
}

const cases = [
  ["note", NOTE, {
    pinCount: 4, openCount: 5, draftText: "Note draft comment",
    sentKey: "pin-note-sent", sentText: "Note sent comment",
    openOrder: ["Note draft comment", "Note sent comment", "Note failed comment", "Note lost comment", "Note answered comment"],
  }],
  ["picture", PICTURE, {
    pinCount: 3, openCount: 4, draftText: "pic draft comment",
    sentKey: "pin-pic-sent", sentText: "pic sent comment",
    openOrder: ["pic draft comment", "pic sent comment", "pic failed comment", "pic answered comment"],
  }],
  ["PDF", PDF, {
    pinCount: 3, openCount: 4, draftText: "pdf draft comment",
    sentKey: "pin-pdf-sent", sentText: "pdf sent comment",
    openOrder: ["pdf draft comment", "pdf sent comment", "pdf failed comment", "pdf answered comment"],
  }],
  ["space", SPACE, {
    pinCount: 4, openCount: 5, draftText: "Space draft comment",
    sentKey: "pin-space-sent", sentText: "Space sent comment",
    openOrder: ["Space draft comment", "Space sent comment", "Space failed comment", "Space lost comment", "Space closed comment"],
  }],
];

const browser = await playwright()[engine].launch();
let activePage;

try {
  await seedKinds();
  const desk = await fx.connect(browser, { width: 1440, height: 900 });
  activePage = desk.page;
  for (const [kind, path, expected] of cases) {
    await checkPage(desk.page, kind, path, expected, false);
  }
  await shot(desk.page, "comment-pins-desktop");
  assert.deepEqual(desk.errors, []);
  await desk.ctx.close();

  const phone = await fx.connect(browser, { width: 393, height: 852, hasTouch: true, isMobile: true });
  activePage = phone.page;
  for (const [kind, path, expected] of cases) {
    await checkPage(phone.page, kind, path, expected, true);
  }
  await shot(phone.page, "comment-pins-phone");
  assert.deepEqual(phone.errors, []);
  await phone.ctx.close();
} catch (error) {
  if (activePage) await shot(activePage, "error");
  throw error;
} finally {
  clearTimeout(watchdog);
  await browser.close();
  await fx.close();
}
