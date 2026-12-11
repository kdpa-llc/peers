/** C16.4, C16.6 and C16.9: comment targets and controls stay in reach. */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { playwright, ROOT, startDemo } from "./ink-probe.mjs";

const folder = "Projects/Website Relaunch";
const note = `${folder}/Comment layout.md`;
const other = `${folder}/Another comment page.md`;
const redrawNote = (form) => `${folder}/Redraw comment ${form}.md`;
const picture = `${folder}/Homepage wireframe.png`;
const pdf = "Projects/Q1 Tax Filing/Income summary revised.pdf";
const paragraphs = Array.from({ length: 32 }, (_, i) => `Paragraph ${i + 1} has enough words to wrap on a narrow screen and to make the place of the comment clear.`);
const forms = {
  desktop: [1440, 900],
  phone: [393, 852],
  "upright cover": [466, 678, "closed-portrait", 84],
  "Safari upright cover": [382, 618, "closed-portrait"],
  "sideways cover": [678, 466, "closed-landscape", 84],
  "Safari sideways cover": [594, 406, "closed-landscape"],
  "open upright": [669, 900, "open-vertical"],
  "open sideways": [951, 620, "open-horizontal"],
  book: [951, 620, "folded-book"],
  laptop: [669, 867, "folded-l"],
};
const field = (page) => page.locator(".comment-pop textarea");
const add = (page) => page.locator(".comment-pop").getByRole("button", { name: "Add to batch" });
const paragraph = (page, index) => page.locator(".page-body p").getByText(paragraphs[index], { exact: true });
const render = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function screen(browser, demo, form, fn, { desktopWheel = false } = {}) {
  const [width, height, duo, safe] = forms[form];
  const touch = form !== "desktop";
  const context = await browser.newContext({
    viewport: { width, height }, isMobile: touch && !desktopWheel, hasTouch: touch,
    colorScheme: "light", serviceWorkers: "block", reducedMotion: "reduce",
  });
  try {
    if (safe) await context.addInitScript(({ safe, angle }) => {
      Object.defineProperty(navigator, "standalone", { value: true });
      Object.defineProperty(screen, "orientation", { value: { angle, addEventListener() {}, removeEventListener() {} } });
      const style = getComputedStyle;
      window.getComputedStyle = (el, ...args) => {
        const value = style(el, ...args);
        if (!el.style?.cssText.includes("safe-area-inset")) return value;
        return new Proxy(value, { get(target, key) {
          if (key === "paddingRight") return `${safe}px`;
          if (key === "paddingBottom") return "34px";
          const item = target[key];
          return typeof item === "function" ? item.bind(target) : item;
        } });
      };
    }, { safe, angle: width > height ? 90 : 0 });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(demo.pair() + (duo ? `&duo=${duo}` : ""));
    await page.locator(".today.home-v2").waitFor();
    const open = async (path = note) => {
      await page.goto(`${demo.origin}/${duo ? `?duo=${duo}` : ""}#/p/${encodeURI(path)}`);
      await page.locator(".page-frame .ink-layer").waitFor({ state: "attached" });
    };
    await fn(page, open, touch);
  } finally {
    await context.close();
  }
}

async function seed(page, items) {
  await page.evaluate(async (items) => {
    const { store } = await import("/web/state.ts");
    const { page, user } = store.get();
    store.set({ notes: items.map((item, i) => ({
      path: page.path, doc_blob: page.hash, user_id: user.id,
      status: "draft", tool: "select", created_at: "2026-12-03",
      client_key: `layout-note-${i}`, annotation_id: `layout-note-${i}`,
      instruction: `Comment ${i + 1}`, ...item,
    })) });
  }, items);
}

async function tool(page, tool) {
  await page.evaluate(async (tool) => (await import("/web/state.ts")).store.set({ tool }), tool);
}

async function pinClearance(browser, demo, report) {
  const faults = [];
  for (const form of Object.keys(forms)) await screen(browser, demo, form, async (page, open) => {
    await open();
    await paragraph(page, 4).evaluate((el) => el.scrollIntoView({ block: "center" }));
    const measure = () => page.evaluate(() => {
      const bounds = (selector) => document.querySelector(selector)?.getBoundingClientRect();
      const body = bounds(".page-body");
      const frame = bounds(".page-frame");
      const mark = bounds(".pin-mark");
      const tap = bounds(".pin");
      const right = bounds(".page-scroll").right;
      const pin = document.querySelector(".pin");
      const points = !tap ? [] : [tap.left + 1, tap.right - 1].flatMap((x) =>
        [tap.top + 1, tap.bottom - 1, tap.top + tap.height / 2].map((y) => [x, y]));
      if (mark) points.push([(mark.left + mark.right) / 2, (mark.top + mark.bottom) / 2]);
      const blocked = points.flatMap(([x, y]) => {
        const target = document.elementFromPoint(x, y);
        return pin.contains(target) ? [] : [{ x, y, target: target?.getAttribute("class") }];
      });
      return { width: body.width, right: body.right, mark: mark?.left, gap: mark ? mark.left - body.right : null,
        frameRight: frame.right, frameWidth: frame.width, tapRight: tap?.right, edge: tap ? right - tap.right : null, size: tap && [tap.width, tap.height], hit: !blocked.length, blocked };
    });
    const rest = await measure();
    const item = { anchor: { lines: [9, 9] } };
    await seed(page, [item]);
    const one = await measure();
    await seed(page, [item, item]);
    const two = await measure();
    report(form, { rest: rest.width, one, two });
    if (![one, two].every((box) => box.gap >= 1.99 && box.hit && box.edge >= 9.99
      && box.size.every((side) => side >= 43.99) && box.width === rest.width)) faults.push(form);
  });
  assert.ok(!faults.length, `pin mark, tap and text column: ${faults.join(", ")}`);
}

async function movedBlock(browser, demo, report) {
  await screen(browser, demo, "desktop", async (page, open) => {
    const path = `${folder}/Moved comment.md`;
    await open(path);
    const moved = { doc_blob: "previous-source", anchor: { lines: [5, 5], label: "The same paragraph.",
      quote: { exact: "The same paragraph.", prefix: "The same paragraph. Different words between.", suffix: "Last words." } } };
    await seed(page, [moved]);
    const place = () => page.locator(".pin").getAttribute("data-comment-place");
    const pin = await place();
    await page.locator(".pin").click();
    const outline = await page.locator(".point-picked").getAttribute("data-line");
    await page.keyboard.press("Escape");
    await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const { openPageCommentsAt } = await import("/web/ui/bot.ts");
      const note = store.get().notes[0];
      openPageCommentsAt(note, () => null);
    });
    await page.evaluate(() => {
      window.commentFlashes = [];
      new MutationObserver((records) => {
        for (const { target, oldValue } of records) if (target.matches(".flash") || oldValue?.split(" ").includes("flash")) {
          window.commentFlashes.push(target.dataset.line);
        }
      }).observe(document.querySelector(".page-scroll"), { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
    });
    await page.locator(".comment-row[data-comment-key='layout-note-0']").click();
    await page.waitForFunction(() => window.commentFlashes.length);
    const flash = await page.evaluate(() => window.commentFlashes[0]);
    await seed(page, [{ ...moved, anchor: { ...moved.anchor, quote: { exact: "The same paragraph.", prefix: "Unavailable context." } } }]);
    const ambiguous = await place();
    await seed(page, [{ ...moved, anchor: { ...moved.anchor, label: "Last words.",
      quote: { exact: "Last words.", prefix: "Earlier text.", suffix: "Later text." } } }]);
    const unique = await place();
    report("desktop", { pin, outline, flash, ambiguous, unique });
    assert.deepEqual({ pin, outline, flash, ambiguous, unique },
      { pin: "block:7-7", outline: "7-7", flash: "7-7", ambiguous: "block:5-5", unique: "block:9-9" });
  });
}

const pageScroll = (page) => page.locator(".page-scroll");
const scrollPosition = (page) => pageScroll(page).evaluate((el) => ({
  top: el.scrollTop, end: el.scrollHeight - el.clientHeight,
}));

async function openSheet(page, index) {
  const target = paragraph(page, index);
  await target.waitFor();
  await tool(page, "point");
  const before = await target.evaluate((el, align) => {
    el.scrollIntoView({ block: align, behavior: "instant" });
    const top = el.closest(".page-scroll").scrollTop;
    const box = el.getBoundingClientRect();
    const event = { bubbles: true, button: 0, clientX: box.x + 12, clientY: box.y + box.height / 2 };
    const pointer = { ...event, isPrimary: true, pointerId: 1, pointerType: "mouse" };
    el.dispatchEvent(new PointerEvent("pointerdown", pointer));
    el.dispatchEvent(new PointerEvent("pointerup", pointer));
    el.dispatchEvent(new MouseEvent("click", { ...event, detail: 1 }));
    return top;
  }, index === 15 ? "end" : "center");
  await field(page).evaluate((el) => {
    el.value = "Keep this draft.";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await render(page);
  const { top: opened, end } = await scrollPosition(page);
  const visible = await target.evaluate((el) => {
    const block = el.getBoundingClientRect();
    const scroller = el.closest(".page-scroll").getBoundingClientRect();
    const sheet = document.querySelector(".comment-pop").getBoundingClientRect();
    return block.top >= scroller.top - 1 && block.bottom <= Math.min(scroller.bottom, sheet.top) + 1;
  });
  return { before, opened, end, visible };
}

async function closeSheet(page, close) {
  if (close === "batch") {
    // Activate the action without scrolling the desktop popover into view.
    await add(page).evaluate((button) => button.click());
  } else if (close === "outside") {
    await pageScroll(page).dispatchEvent("pointerdown", { isPrimary: true, pointerType: "touch", button: 0 });
  } else await page.keyboard.press("Escape");
  await field(page).waitFor({ state: "detached" });
  await render(page);
}

async function sheetClose(browser, demo, report) {
  const faults = [];
  for (const form of ["phone", "desktop"]) await screen(browser, demo, form, async (page, open) => {
    try {
      await open();
      const measurements = [];
      for (const index of [0, 15, 29, 30, 31]) for (const close of ["batch", "outside", "Escape"]) {
        const opened = await openSheet(page, index);
        await closeSheet(page, close);
        measurements.push({ index, close, ...opened, after: (await scrollPosition(page)).top });
      }
      report(form, measurements);
      assert.ok(measurements.every(({ before, after }) => before === after), `${form}: sheet close restores scroll`);
      assert.ok(measurements.every(({ visible }) => visible), `${form}: pointed block is above the sheet`);
    } catch (error) { faults.push(error.message); }
  });
  assert.ok(!faults.length, faults.join(". "));
}

async function scrollWithSheet(page, delta, method) {
  if (method === "script") {
    await pageScroll(page).evaluate((el, delta) => el.scrollBy({ top: delta, behavior: "instant" }), delta);
  } else {
    const { x, y, target } = await pageScroll(page).evaluate((el, delta) => {
      const box = el.getBoundingClientRect();
      return { x: box.x + 12, y: box.y + 14, target: Math.max(0, Math.min(el.scrollTop + delta, el.scrollHeight - el.clientHeight)) };
    }, delta);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, delta);
    await page.waitForFunction((target) => Math.abs(document.querySelector(".page-scroll").scrollTop - target) <= 1, target);
  }
  await render(page);
  return (await scrollPosition(page)).top;
}

function expectedAfterClose({ before, opened }, owner, end) {
  return Math.max(0, Math.min(end, owner - (opened - before)));
}

async function sheetOwnerScroll(browser, demo, report) {
  const faults = [];
  for (const form of ["phone", "desktop"]) for (const method of ["wheel", "script"]) {
    // WebKit rejects wheel input in a mobile context. Keep the touch-capable
    // phone viewport for the wheel cases and use mobile emulation for the rest.
    const desktopWheel = method === "wheel" && form === "phone" && browser.browserType().name() === "webkit";
    await screen(browser, demo, form, async (page, open) => {
      try {
        await open();
        const measurements = [];
        for (const index of [15, 31]) for (const delta of [300, -200]) {
          for (const close of ["batch", "outside", "Escape"]) {
            // Start each gesture with the note's own scroll range. Chromium
            // can keep the previous range when a popover is reopened at the end.
            await page.reload({ waitUntil: "domcontentloaded" });
            const opened = await openSheet(page, index);
            const owner = await scrollWithSheet(page, delta, method);
            const requested = Math.max(0, Math.min(opened.end, opened.opened + delta));
            assert.ok(Math.abs(owner - requested) <= 1, `${form} ${method} moves the page while the sheet is open`);
            await closeSheet(page, close);
            const { top: after, end } = await scrollPosition(page);
            measurements.push({ index, delta, method, close, ...opened, owner, after, expected: expectedAfterClose(opened, owner, end) });
          }
        }
        report(form, measurements);
        const wrong = measurements.filter(({ after, expected }) => after !== expected);
        if (wrong.length) {
          const { index, delta, close, after, expected } = wrong[0];
          faults.push(`${form} ${method}: close lost the owner’s scroll in ${wrong.length} cases (block ${index + 1}, ${delta}, ${close}: expected ${expected}, got ${after})`);
        }
      } catch (error) { faults.push(`${form} ${method}: ${error.message}`); }
    }, { desktopWheel });
  }
  assert.ok(!faults.length, faults.join(". "));
}

async function sheetCloseDuringPageChange(browser, demo, report) {
  for (const form of ["phone", "desktop"]) await screen(browser, demo, form, async (page, open) => {
    await open(redrawNote(form));
    await page.getByRole("heading", { name: `Redraw comment ${form}`, exact: true }).waitFor();
    const redraw = await openSheet(page, 15);
    const redrawOwner = await scrollWithSheet(page, 120, "script");
    await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const hash = store.get().page.hash;
      window.commentPageRefreshed = false;
      const off = store.on(["page"], ({ page }) => {
        if (page?.hash !== hash) {
          window.commentPageRefreshed = true;
          off();
        }
      });
    });
    appendFileSync(join(demo.vault, redrawNote(form)), "\nA line added while the sheet is open.\n");
    await page.waitForFunction(() => window.commentPageRefreshed);
    // The page defers replacing the note while its sheet holds a draft.
    await closeSheet(page, "Escape");
    await page.getByText("A line added while the sheet is open.", { exact: true }).waitFor();
    const redrawn = await scrollPosition(page);
    report(`${form} redraw`, { ...redraw, owner: redrawOwner, after: redrawn.top });
    assert.equal(redrawn.top, expectedAfterClose(redraw, redrawOwner, redrawn.end), "redraw keeps the owner’s scroll");

    const sent = await openSheet(page, 15);
    const sentOwner = await scrollWithSheet(page, 300, "script");
    const response = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/annotations/send");
    const afterSend = await page.locator(".comment-pop .actions .primary").evaluate((button) => {
      button.click();
      const el = document.querySelector(".page-scroll");
      return { top: el.scrollTop, end: el.scrollHeight - el.clientHeight };
    });
    assert.ok((await response).ok(), "the sheet sends the demo comment");
    report(`${form} send`, { ...sent, owner: sentOwner, after: afterSend.top });
    assert.equal(afterSend.top, expectedAfterClose(sent, sentOwner, afterSend.end), "send keeps the owner’s scroll");

    await open();
    await page.getByRole("heading", { name: "Comment layout", exact: true }).waitFor();
    const route = await openSheet(page, 15);
    const routeOwner = await scrollWithSheet(page, 300, "script");
    await pageScroll(page).evaluate((el, path) => {
      const scrollTo = el.scrollTo.bind(el);
      window.commentRouteScrolls = [];
      el.scrollTo = (...args) => {
        window.commentRouteScrolls.push(args);
        scrollTo(...args);
      };
      location.hash = `#/p/${encodeURI(path)}`;
    }, other);
    await page.getByText("Another page.", { exact: true }).waitFor();
    await field(page).waitFor({ state: "detached" });
    const next = await scrollPosition(page);
    const writes = await page.evaluate(() => window.commentRouteScrolls);
    report(`${form} route`, { ...route, owner: routeOwner, after: next.top, writes });
    assert.equal(next.top, 0, "the next page starts at the top");
    assert.deepEqual(writes, [], "the old sheet does not set scroll on the new page");
  });
}

async function uprightList(browser, demo, report) {
  await screen(browser, demo, "open upright", async (page, open) => {
    await open();
    await seed(page, [{ status: "sent", anchor: { lines: [31, 31] } }]);
    await page.evaluate(async () => (await import("/web/state.ts")).closeCompanion());
    const measurements = [];
    for (const fraction of [0.2, 0.5, 0.85]) {
      const before = await paragraph(page, 15).evaluate((el, fraction) => {
        const scroller = el.closest(".page-scroll");
        const canvas = scroller.getBoundingClientRect();
        scroller.scrollTop += el.getBoundingClientRect().top - canvas.top - canvas.height * fraction;
        return el.getBoundingClientRect().top;
      }, fraction);
      await page.locator(".pin").tap();
      await page.locator(".comment-row[data-comment-key='layout-note-0']").waitFor();
      await render(page);
      const after = await paragraph(page, 15).evaluate((el) => {
        const target = el.getBoundingClientRect();
        const canvas = el.closest(".page-scroll").getBoundingClientRect();
        return { top: target.top, bottom: target.bottom, canvasTop: canvas.top, canvasBottom: canvas.bottom };
      });
      measurements.push({ before, ...after });
      await page.evaluate(async () => (await import("/web/state.ts")).closeCompanion());
    }
    report("open upright", measurements);
    assert.ok(measurements.every(({ top, bottom, canvasTop, canvasBottom }) => top >= canvasTop && bottom <= canvasBottom + .01),
      "open upright: list keeps the entire tapped block above it");
  });
}

async function draftSwitch(browser, demo, report) {
  const faults = [];
  for (const form of ["sideways cover", "Safari sideways cover"]) await screen(browser, demo, form, async (page, open) => {
    try {
      await open();
      const recovered = await page.evaluate(async () => {
        const { recoveredCommentKey } = await import("/web/lib/comment-journal.ts");
        return recoveredCommentKey({ draft: { client_key: "layout-note-0", instruction: "Second text" } });
      });
      const anchor = { lines: [9, 9], label: paragraphs[4], quote: { exact: paragraphs[4] } };
      await seed(page, [{ anchor }, { anchor, client_key: recovered }]);
      await paragraph(page, 4).evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.locator(".pin").tap();
      await field(page).waitFor();
      await page.evaluate(() => {
        const viewport = window.visualViewport;
        Object.defineProperty(viewport, "height", { configurable: true, value: 132 });
        viewport.dispatchEvent(new Event("resize"));
      });
      const result = await page.locator(".comment-pop").evaluate((sheet) => {
        const rect = (selector) => {
          const el = sheet.querySelector(selector);
          const box = el.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, height: box.height, shown: getComputedStyle(el).display !== "none" };
        };
        return { switch: rect(".comment-versions"), field: rect("textarea"), send: rect(".primary"),
          sheet: sheet.clientHeight, scroll: sheet.scrollHeight };
      });
      report(form, result);
      assert.ok(result.switch.shown, `${form}: draft switch is reachable with the keyboard up`);
      assert.ok(result.field.top >= -1 && result.field.bottom <= 133 && result.field.height >= 44
        && result.send.bottom <= 133, `${form}: textarea and Send stay above the keyboard`);
      const before = await field(page).inputValue();
      const select = page.getByLabel("Draft at this target");
      const takesTap = await select.evaluate((el) => {
        el.scrollIntoView({ block: "nearest" });
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
      assert.ok(takesTap, `${form}: scroll within the sheet to reach the draft switch`);
      await select.selectOption(before === "Comment 1" ? recovered : "layout-note-0");
      assert.notEqual(await field(page).inputValue(), before);
    } catch (error) { faults.push(error.message); }
  });
  assert.ok(!faults.length, faults.join("; "));
}

async function unloadedMedia(browser, demo, report) {
  const faults = [];
  for (const path of [picture, pdf]) await screen(browser, demo, "desktop", async (page, open) => {
    const isPicture = path === picture;
    if (!isPicture) await page.evaluate(() => {
      const Observer = window.IntersectionObserver;
      const pending = [];
      window.finishPdfPaint = () => { for (const paint of pending.splice(0)) paint(); };
      window.IntersectionObserver = class extends Observer {
        constructor(callback, options) {
          super((entries, instance) => {
            if (entries.some(({ target }) => target.matches(".pdf-page"))) {
              pending.push(() => callback(entries, instance));
              document.documentElement.dataset.pdfPaintHeld = "";
            } else callback(entries, instance);
          }, options);
        }
      };
    });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let requested;
    const started = new Promise((resolve) => { requested = resolve; });
    await page.route((url) => url.pathname === "/api/raw" && url.searchParams.get("path") === path, async (route) => {
      requested();
      await held;
      await route.continue();
    });
    const stroke = async ([x, y], [endX, endY]) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(endX, endY);
      await page.mouse.up();
    };
    const marks = () => page.locator(".ink-layer .mark").count();
    const before = [];
    try {
      await open(path);
      await started;
      const box = await page.locator(isPicture ? ".image-target" : ".pdf-pages").boundingBox();
      await tool(page, "arrow");
      await stroke([box.x + (isPicture ? .5 : 30), box.y + (isPicture ? .5 : 15)], [box.x + 90, box.y + 20]);
      before.push(await marks());
      await tool(page, "pen");
      await stroke([box.x + .5, box.y + .5], [box.x + 1.5, box.y + 1.5]);
      before.push(await marks());
      await tool(page, "eraser");
      await page.mouse.click(box.x + .5, box.y + .5);
      before.push(await marks());
    } finally {
      release();
    }
    const media = page.locator(isPicture ? ".image-target" : ".pdf-page").first();
    await media.waitFor();
    if (!isPicture) {
      await page.locator("html[data-pdf-paint-held]").waitFor({ state: "attached" });
      const box = await media.boundingBox();
      await tool(page, "arrow");
      await stroke([box.x + 40, box.y + 35], [box.x + 140, box.y + 85]);
      before.push(await marks());
      await page.evaluate(() => window.finishPdfPaint());
    }
    report(path, { before });
    if (before.some(Boolean)) {
      faults.push(`${isPicture ? "picture" : "PDF"} placeholder takes ink (${before.join(", ")})`);
      return;
    }
    await page.waitForFunction((isPicture) => {
      if (isPicture) return document.querySelector(".image-target")?.naturalWidth > 0;
      const canvas = document.querySelector(".pdf-page canvas");
      return canvas?.getContext("2d").getImageData(8, 8, 1, 1).data[3] > 0;
    }, isPicture);
    await tool(page, "arrow");
    const box = await media.boundingBox();
    await stroke([box.x + 40, box.y + 35], [box.x + 140, box.y + 85]);
    await field(page).waitFor();
    assert.match(await page.locator(".comment-pop .target").innerText(), isPicture ? /Region of the image/ : /Page 1/);
  });
  assert.ok(!faults.length, faults.join(". "));
}

const checks = {
  "1 Pin clears the text": pinClearance,
  "2 Pin, flash and sheet follow the moved block": movedBlock,
  "3 Closing the sheet restores scroll": sheetClose,
  "3 Closing the sheet keeps the owner’s scroll": sheetOwnerScroll,
  "3 Redraw, send and navigation keep the right scroll": sheetCloseDuringPageChange,
  "4 The upright list leaves the pin in view": uprightList,
  "6 The keyboard leaves the draft switch reachable": draftSwitch,
  "7 Ink waits for media": unloadedMedia,
};

export async function runCommentLayoutJourney(root, pw) {
  const failures = [];
  for (const engine of ["chromium", "webkit"]) {
    if (process.env.PEERS_COMMENT_LAYOUT_ENGINE && process.env.PEERS_COMMENT_LAYOUT_ENGINE !== engine) continue;
    const demo = await startDemo(root, Number(process.env.PEERS_COMMENT_LAYOUT_PORT ?? 30601), (vault) => {
      for (const path of [note, redrawNote("phone"), redrawNote("desktop")]) {
        writeFileSync(join(vault, path), paragraphs.join("\n\n") + "\n");
      }
      writeFileSync(join(vault, other), "Another page.\n\n" + paragraphs.join("\n\n") + "\n");
      writeFileSync(join(vault, folder, "Moved comment.md"),
        "Inserted paragraph.\n\nThe same paragraph.\n\nDifferent words between.\n\nThe same paragraph.\n\nLast words.\n");
    });
    try {
      const browser = await pw[engine].launch();
      try {
        for (const [name, check] of Object.entries(checks)) {
          if (process.env.PEERS_COMMENT_LAYOUT_POINT && !name.startsWith(process.env.PEERS_COMMENT_LAYOUT_POINT + " ")) continue;
          const report = (form, values) => {
            if (process.env.PEERS_COMMENT_LAYOUT_MEASURE) console.log(engine, name, form, JSON.stringify(values));
          };
          try {
            await check(browser, demo, report);
            console.log(`  ✔ C1e ${engine} ${name}`);
          } catch (error) {
            console.error(`  ✖ C1e ${engine} ${name}: ${error.message}`);
            failures.push(error);
          }
        }
      } finally {
        await browser.close();
      }
    } finally {
      await demo.stop();
    }
  }
  if (failures.length) throw new AggregateError(failures, "Comment layout checks failed");
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  await runCommentLayoutJourney(process.env.PEERS_COMMENT_LAYOUT_ROOT ?? ROOT, playwright());
}
