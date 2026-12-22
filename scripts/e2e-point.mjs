/** C16.3 Point on notes, using a disposable demo vault. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, playwright, startDemo } from "./ink-probe.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const folder = "Projects/Website Relaunch";
const replacement = "The selected twin now has completely different words.";
const twin = "The identical paragraph about a shared deadline.";
const longNote = Array.from({ length: 44 }, (_, i) => `Extra paragraph ${i + 1} gives the page enough room for an ordinary vertical swipe.`);
const markdown = [
  "# Point fixture", "", "Point at this whole paragraph.", "", "## A heading near the top", "",
  "> - Outer list item", ">   - Nested list item", "", "- [ ] Point at the checkbox", "",
  "| Heading cell | Second heading |", "| ------------ | -------------- |", "| Body cell | Body value |", "",
  "```text", "A line inside a code block.", "```", "",
  "[[Point link destination|Open linked note]]", "",
  "[Open outside](https://example.test/point) and [Jump to heading](#a-heading-near-the-top).", "",
  ...longNote.flatMap((text) => [text, ""]),
].join("\n");
const org = ["#+TITLE: Org Point fixture", "* In-body Org heading", "", "| Head | Cost |", "|------+------|", "| Row | 1 |", "|------+------|", "| Next | 2 |", ""].join("\n");
const twins = [twin, "", "Distinguishing text just before the chosen twin.", "", twin, "", "Distinguishing text just after the chosen twin.", ""].join("\n");
const engines = ["chromium", "webkit"];
const forms = [
  { name: "desktop", viewport: { width: 1440, height: 900 } },
  { name: "phone", viewport: { width: 393, height: 852 }, touch: true },
  { name: "open Duo", viewport: { width: 669, height: 867 }, touch: true, duo: "open-vertical" },
  { name: "Duo Book", viewport: { width: 951, height: 620 }, touch: true, duo: "folded-book" },
];
const tools = ["Point", "Pen", "Arrow", "Erase"];
const notePath = (tag, file) => `${folder}/Point ${tag} ${file}`;
const dialog = (page) => page.getByRole("dialog", { name: "Comment", exact: true });
const field = (page) => dialog(page).getByRole("textbox", { name: "Instruction" });
const scroller = (page) => page.locator(".page-scroll");
const paint = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
const firstParagraph = '.page-body p[data-line="3-3"]';

async function getTool(page) {
  return page.evaluate(async () => (await import("/web/state.ts")).store.get().tool);
}

async function keyboard(page, key, tool) {
  await page.keyboard.press(key);
  assert.equal(await getTool(page), tool, `${key} chooses ${tool}`);
}

async function tapTarget(page, target, touch) {
  if (touch) await target.tap();
  else await target.click();
  await dialog(page).waitFor();
}

async function draft(page, instruction) {
  await field(page).fill(instruction);
  await dialog(page).getByRole("button", { name: "Add to batch" }).click();
  await dialog(page).waitFor({ state: "detached" });
}

function sendFromTray(page) {
  const tray = page.locator(".tool-pill .send:visible, .dock .done:visible, .duo-deck-bar .deck-send:visible").first();
  return Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()), tray.click(),
  ]).then(([response]) => response.json());
}

function delivered(demo, id) {
  const { threads } = JSON.parse(readFileSync(join(dirname(demo.vault), "state", "demo-engine.json"), "utf8"));
  return threads.find((t) => t.id === id)?.messages.find((m) => m.role === "user")?.text ?? "";
}

function checkDelivery(demo, result, expected, parseNotesMessage) {
  assert.deepEqual(result.unresolved, []);
  const message = parseNotesMessage(delivered(demo, result.thread_id));
  assert.ok(message, "the demo agent got the annotation message");
  assert.deepEqual(message.notes.map((n) => [n.instruction, n.lines, n.quote]), expected);
}

async function verifyPointLinks(page, tag) {
  const name = "Point blocks middle and modified link clicks";
  const url = page.url();
  const context = page.context();
  const pages = context.pages().length;
  const popups = [];
  const collectPopup = (popup) => popups.push(popup);
  page.on("popup", collectPopup);
  await context.route("https://example.test/**", (route) => route.fulfill({ body: "Outside fixture" }));
  try {
    for (const label of ["Open linked note", "Open outside", "Jump to heading"]) {
      const link = page.locator(".page-body a").filter({ hasText: label });
      await page.evaluate(() => {
        window.pointLinkEvents = [];
        window.pointLinkObserver?.abort();
        const observer = window.pointLinkObserver = new AbortController();
        for (const type of ["click", "auxclick", "contextmenu"]) {
          document.addEventListener(type, (event) => window.pointLinkEvents.push(event), { capture: true, signal: observer.signal });
        }
      });
      await link.click({ button: "middle" });
      await paint(page);
      const middle = await page.evaluate(() => window.pointLinkEvents.every((e) => e.defaultPrevented));
      assert.ok(middle, `${name}: ${label} middle click default was allowed`);
      // A file refresh may replace the body after the real click.
      const auxiliary = await page.evaluate((text) => {
        const link = [...document.querySelectorAll(".page-body a")].find((el) => el.textContent.includes(text));
        if (!link?.isConnected) return { connected: false, cancelled: false };
        const event = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
        return { connected: true, cancelled: !link.dispatchEvent(event) };
      }, label);
      assert.ok(auxiliary.connected, `${name}: ${label} was connected for auxiliary activation`);
      assert.ok(auxiliary.cancelled, `${name}: ${label} auxiliary activation was allowed`);
      for (const modifier of ["Meta", "Control", "Shift", "Alt"]) {
        await link.click({ modifiers: [modifier] });
        assert.equal(await dialog(page).count(), 0, `${name}: ${label} with ${modifier} did not pick`);
      }
      await link.click({ button: "right" });
      assert.ok(await page.evaluate(() => window.pointLinkEvents.some((e) => e.type === "contextmenu" && !e.defaultPrevented)),
        `${name}: browser context menu remains available`);
      await paint(page);
      assert.equal(page.url(), url, `${name}: ${label} did not navigate`);
      assert.equal(popups.length, 0, `${name}: ${label} did not open a popup`);
      assert.equal(context.pages().length, pages, `${name}: ${label} did not open a tab`);
      assert.equal(await dialog(page).count(), 0, `${name}: ${label} did not pick`);
    }
    const link = page.getByRole("link", { name: "Open linked note" });
    await link.press("Enter");
    await page.getByText("The link opened.", { exact: true }).waitFor();
    console.log(`✔ ${tag} ${name}; right click and Enter stay available`);
  } finally {
    await page.evaluate(() => window.pointLinkObserver?.abort());
    page.off("popup", collectPopup);
    await context.unroute("https://example.test/**");
  }
}

async function verifyHeaderRow(page, mode, tag) {
  const name = "Point tools stay in the header row without moving controls";
  const snapshot = () => page.evaluate(() => {
    const row = document.querySelector(".page-head-row");
    const box = (el) => el.getBoundingClientRect().toJSON();
    const buttons = [...row.querySelectorAll(".tool-pill button, .head-back-btn, .page-actions > button")];
    return {
      row: box(row),
      controls: buttons.map(box),
      firstLines: [...document.querySelectorAll(".page-title, .page-body p")].slice(0, 3).map(box),
      tools: buttons.filter((el) => el.matches(".tool")).map(box),
    };
  });
  const before = await snapshot();
  await mode.click();
  await paint(page);
  const active = await snapshot();
  assert.equal(active.tools.length, 4, name);
  assert.ok(active.tools.every((box) =>
    box.left >= active.row.left && box.right <= active.row.right
    && box.top >= active.row.top && box.bottom <= active.row.bottom), name);
  assert.deepEqual(active, before, name);
  await mode.click();
  await paint(page);
  assert.deepEqual(await snapshot(), before, name);
  console.log(`✔ ${tag} ${name}`);
}

async function verifyBookHeader(page, demo, tag) {
  const name = "Duo Book header controls fit and take a tap after step 7";
  const path = notePath(tag, "blocks.md");
  await page.goto(`${demo.origin}/?duo=folded-book#/p/${encodeURI(path)}`);
  const head = page.locator("header.page-head[data-level-row='1']");
  const agent = head.locator(".page-agent");
  await agent.waitFor();
  await paint(page);
  assert.notEqual(await head.getAttribute("data-give"), "7", "Book keeps the name while there is room");
  const saved = await page.evaluate(async (path) => {
    const response = await fetch("/api/annotations", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({ client_key: "book-header-draft", path, tool: "select", instruction: "Check this paragraph" }),
    });
    return response.ok;
  }, path);
  assert.ok(saved, "Book has a saved draft");
  await head.locator(".send").waitFor();
  await paint(page);

  const row = ".page-head-row";
  const mark = head.locator(`${row} .note-comment`);
  const more = head.locator(row).getByRole("button", { name: "More", exact: true });
  const hit = async (controls) => {
    await page.evaluate(() => {
      window.bookHeaderHit = (event) => {
        const expected = document.querySelector(window.bookHeaderExpected);
        window.bookHeaderReached = expected?.contains(event.target) ?? false;
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      window.addEventListener("click", window.bookHeaderHit, true);
    });
    try {
      for (const selector of controls) {
        const point = await page.evaluate(({ row, selector }) => {
          const el = document.querySelector(selector);
          if (!el?.isConnected) return null;
          const box = el.getBoundingClientRect();
          const bounds = el.closest(row).getBoundingClientRect();
          if (box.left < bounds.left || box.right > bounds.right
            || box.top < bounds.top || box.bottom > bounds.bottom) return null;
          window.bookHeaderExpected = selector;
          window.bookHeaderReached = false;
          return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
        }, { row, selector });
        assert.ok(point, name);
        await page.touchscreen.tap(...point);
        assert.ok(await page.evaluate(() => window.bookHeaderReached), name);
      }
    } finally {
      await page.evaluate(() => window.removeEventListener("click", window.bookHeaderHit, true));
    }
  };
  const verifyFit = async () => {
    const widths = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      return [el.scrollWidth, el.clientWidth];
    }, row);
    assert.ok(widths[0] <= widths[1], `${name}: row needs ${widths[0]} px and has ${widths[1]} px`);
    assert.equal(await head.getAttribute("data-give"), "7", name);
    assert.equal(await agent.isVisible(), false, name);
  };
  await verifyFit();
  assert.match(await head.locator(".page-who").ariaSnapshot(), /group.*Website Relaunch/, name);
  const trayControls = [".send", ".note-comment", 'button[aria-label="More"]'].map((selector) => `${row} ${selector}`);
  await hit(trayControls);
  await verifyHeaderRow(page, mark, tag);
  await mark.tap();
  await verifyFit();
  assert.equal(await head.locator(`${row} button.tool:visible`).count(), 4, name);
  const toolControls = ["point", "pen", "arrow", "eraser"].map((tool) => `${row} button.tool[data-tool="${tool}"]`);
  await hit([...trayControls, ...toolControls]);
  await more.tap();
  await page.getByRole("menuitem", { name: "Reveal in Files", exact: true }).tap();
  await page.locator(`.tree-scroll .tree-row[data-path="${folder}"]`).waitFor();
  console.log(`✔ ${tag} ${name}; More opens Files at the note`);
}

async function fingerDrag(page, text, engine) {
  await scroller(page).getByText(text, { exact: true }).scrollIntoViewIfNeeded();
  const gesture = await page.evaluate(({ text, simulate }) => {
    const target = [...document.querySelectorAll(".page-scroll .page-body p")].find((el) => el.textContent === text);
    if (!target?.isConnected) return null;
    const scroll = target.closest(".page-scroll");
    const { x, y, width, height } = target.getBoundingClientRect();
    const start = { x: Math.round(x + width / 2), y: Math.round(y + height / 2), before: scroll.scrollTop };
    if (!simulate) return start;

    // Mobile WebKit automation exposes tap only. Exercise the whole cancellation
    // sequence on the same mounted paragraph.
    const actions = [];
    for (let node = target; node; node = node.parentElement) actions.push(getComputedStyle(node).touchAction);
    const dispatch = (type, clientY) => target.dispatchEvent(new PointerEvent(type, {
      pointerId: 11, pointerType: "touch", isPrimary: true, button: 0, clientX: start.x, clientY,
      bubbles: true, cancelable: true, composed: true,
    }));
    dispatch("pointerdown", start.y);
    const openedOnDown = Boolean(document.querySelector(".comment-pop, .point-picked"));
    dispatch("pointermove", start.y - 140);
    dispatch("pointercancel", start.y - 140);
    scroll.scrollBy({ top: 140, behavior: "instant" });
    return { ...start, actions, openedOnDown };
  }, { text, simulate: engine === "webkit" });
  assert.ok(gesture, "the swipe starts on a connected paragraph");
  const { x, y, before } = gesture;
  if (engine === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    try {
      const dispatch = (type, pos) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pos === undefined ? [] : [{ x, y: pos }] });
      await dispatch("touchStart", y);
      assert.equal(await dialog(page).count(), 0, "finger down never picks");
      assert.equal(await page.locator(".point-picked").count(), 0, "finger down has no outline");
      for (let i = 1; i <= 8; i++) await dispatch("touchMove", y - i * 17);
      await dispatch("touchEnd");
    } finally {
      await cdp.detach();
    }
  } else {
    assert.ok(!gesture.actions.includes("none"), "Point leaves the touch scroll gesture enabled");
    assert.equal(gesture.openedOnDown, false, "finger down opens no sheet and has no outline");
  }
  await page.waitForFunction((top) => document.querySelector(".page-scroll").scrollTop > top + 10, before);
  assert.equal(await dialog(page).count(), 0, "a drag scrolls without picking a block");
  assert.equal(await page.locator(".point-picked").count(), 0);
}

async function selectParagraph(page, drag = false) {
  await page.locator(firstParagraph).scrollIntoViewIfNeeded();
  const point = await page.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (!el?.isConnected) return null;
    const range = document.createRange();
    range.selectNodeContents(el);
    const r = range.getBoundingClientRect();
    return [r.left + 2, r.top + r.height / 2, r.right - 3];
  }, firstParagraph);
  assert.ok(point, "the selection starts on a connected paragraph");
  const [x, y, end] = point;
  if (drag) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(end, y, { steps: 8 });
    await page.mouse.up();
  } else await page.mouse.click(x, y, { clickCount: 3 });
  await dialog(page).getByText("Selection", { exact: true }).waitFor();
  assert.match(await page.evaluate(() => window.getSelection().toString()), /this whole paragraph/);
  assert.equal(await dialog(page).getByRole("button", { name: "Explain", exact: true }).count(), 1);
}

async function verifyRoom(page, text) {
  const target = scroller(page).getByText(text, { exact: true });
  // Put the target in the part of the phone the unopened sheet will cover.
  await page.waitForFunction((words) => {
    const el = [...document.querySelectorAll(".page-scroll .page-body p")].find((p) => p.textContent === words);
    if (!el) return false;
    const scroll = el.closest(".page-scroll");
    const bottom = scroll.getBoundingClientRect().bottom;
    scroll.scrollTop += el.getBoundingClientRect().top - (bottom - 93);
    return true;
  }, text);
  const scrollTop = () => page.evaluate(() => document.querySelector(".page-scroll").scrollTop);
  const before = await scrollTop();
  await tapTarget(page, target, true);
  await paint(page);
  const room = await page.evaluate((words) => {
    const picked = [...document.querySelectorAll(".page-scroll .page-body p")].find((el) => el.textContent === words);
    const sheet = document.querySelector(".comment-pop");
    if (!picked?.isConnected || !sheet?.isConnected) return null;
    return {
      visible: picked.getBoundingClientRect().bottom <= sheet.getBoundingClientRect().top,
      top: picked.closest(".page-scroll").scrollTop,
    };
  }, text);
  assert.ok(room?.visible, "the pointed paragraph is visible above the phone sheet");
  assert.ok(room.top > before, "room is made on opening");
  await field(page).fill("Typing must keep the page at its place.");
  await paint(page);
  assert.equal(await scrollTop(), room.top);
  await page.touchscreen.tap(2, 2);
  await dialog(page).waitFor({ state: "detached" });
}

async function runForm(page, form, engine, demo, parseNotesMessage) {
  const tag = `${engine} ${form.name}`;
  const query = `?duo=${form.duo ?? "none"}`;
  const openNote = async (file) => {
    const path = notePath(tag, file);
    await page.goto(`${demo.origin}/${query}#/p/${encodeURI(path)}`);
    await page.locator(".page-body [data-line]").first().waitFor();
    return path;
  };
  const mode = () => page.locator(form.name === "phone" ? ".dock .comment-btn" : "header.page-head .note-comment");
  const pointControls = () => page.locator(form.name === "phone" ? ".dock .tool-tab:visible" : "header.page-head .tool:visible");
  const close = async () => {
    await page.keyboard.press("Escape");
    await dialog(page).waitFor({ state: "detached" });
  };
  const openPoint = async () => {
    assert.equal(await getTool(page), "read", "a note opens in Read");
    await mode().click();
    assert.equal(await getTool(page), "point");
    assert.deepEqual(await pointControls().evaluateAll((buttons) => buttons.map((el) => el.getAttribute("aria-label"))), tools,
      form.name === "phone" ? "Point is the first dock tool" : "Point is the first header tool");
  };
  await openNote("blocks.md");
  await page.locator('.level-seg [data-level="notes"] .count').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await paint(page);
  if (form.name === "desktop") {
    await page.setViewportSize({ width: 1080, height: form.viewport.height });
    await page.locator(".page-head[data-level-row='1']").waitFor();
    await paint(page);
    await verifyHeaderRow(page, mode(), `${tag} at 1080 px`);
    await page.setViewportSize(form.viewport);
    await page.locator(".page-head[data-level-row='0']").waitFor();
    await paint(page);
  } else if (form.name === "open Duo") {
    await verifyHeaderRow(page, mode(), tag);
  }
  const paragraph = page.locator(".page-body p").getByText("Point at this whole paragraph.", { exact: true });
  const geometry = () => page.evaluate(() => {
    const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON();
    return [box(".page-body"), box(".page-body p"), box(".level-seg"), box(".comment-btn:not([hidden])"), document.querySelector(".page-scroll").scrollTop];
  });
  const atRest = await geometry();
  await openPoint();
  await paint(page);
  assert.deepEqual(await geometry(), atRest, "entering Point does not move the page or its controls");
  if (form.touch) {
    await fingerDrag(page, longNote[4], engine);
  } else {
    await keyboard(page, "p", "pen");
    await keyboard(page, "a", "arrow");
    await keyboard(page, "e", "eraser");
    await keyboard(page, "c", "point");
    await keyboard(page, "v", "read");
    await keyboard(page, "c", "point");
    await selectParagraph(page, true);
    await close();
    await selectParagraph(page);
    await close();
    await openPoint();
  }
  const targets = [
    [paragraph, "Point at this whole paragraph.", [3, 3], "Point at this whole paragraph."],
    [page.getByRole("heading", { name: "A heading near the top" }), "A heading near the top", [5, 5], "A heading near the top"],
    [page.locator(".page-body li li").getByText("Nested list item"), "Nested list item", [8, 8], "- Nested list item"],
    [page.locator(".page-body .task-box"), "Point at the checkbox", [10, 10], "Point at the checkbox"],
    [page.getByRole("columnheader", { name: "Heading cell" }), "Heading cell Second heading", [12, 12], "Heading cell Second heading"],
    [page.getByRole("cell", { name: "Body cell" }), "Body cell Body value", [14, 14], "Body cell Body value"],
    [page.locator(".md-code code"), "text A line inside a code block.", [16, 18], "text A line inside a code block."],
    [page.getByRole("link", { name: "Open linked note" }), "Open linked note", [20, 20], "Open linked note"],
  ];
  const expected = [];
  for (const [i, [target, label, lines, quote]] of targets.entries()) {
    await target.scrollIntoViewIfNeeded();
    const blockSelector = `.page-body :is(p,h2,li,tr,.md-code)[data-line="${lines.join("-")}"]`;
    const block = page.locator(blockSelector).first();
    if (!form.touch) {
      const blockBox = () => page.evaluate((selector) =>
        document.querySelector(selector)?.getBoundingClientRect().toJSON(), blockSelector);
      const before = await blockBox();
      assert.ok(before, "the outlined block is in the page");
      await target.hover();
      await block.and(page.locator(".point-hover")).waitFor();
      assert.deepEqual(await blockBox(), before, "Point outline does not change the block's geometry");
    }
    const url = page.url();
    if (i === targets.length - 1) {
      if (form.touch) await target.tap();
      else await target.click();
      assert.equal(page.url(), url, "Point intercepts the link under the tap");
      await dialog(page).waitFor();
    } else await tapTarget(page, target, form.touch);
    await dialog(page).locator(".target strong").getByText(label, { exact: true }).waitFor();
    assert.match(await dialog(page).locator(".target").textContent(), /Website Relaunch/);
    assert.equal(await dialog(page).locator(".chip").count(), 6);
    await block.and(page.locator(".point-picked")).waitFor();
    if (i === 0 && process.env.PEERS_POINT_SHOTS) {
      mkdirSync(process.env.PEERS_POINT_SHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.PEERS_POINT_SHOTS, `${tag.replaceAll(" ", "-")}.png`), animations: "disabled" });
    }
    const instruction = `Point probe ${i + 1}`;
    await draft(page, instruction);
    expected.push([instruction, lines, quote]);
    if (i === 0) {
      await tapTarget(page, target, form.touch);
      assert.equal(await field(page).inputValue(), instruction, "pointing again opens the same draft");
      await dialog(page).getByRole("button", { name: "Add to batch" }).click();
      await page.locator(".pin.draft").first().click();
      assert.equal(await dialog(page).locator(".target strong").textContent(), label, "the draft pin names its block");
      await dialog(page).getByRole("button", { name: "Add to batch" }).click();
    }
  }
  checkDelivery(demo, await sendFromTray(page), expected, parseNotesMessage);
  // The response can arrive while Point still owns the link. The demo edit
  // also replaces that link. Click the new one once the page is back in Read.
  await waitForAsync(page, async () => (await import("/web/state.ts")).store.get().tool === "read",
    null, "leaving Point after sending the batch", 10_000);
  await page.locator(".page-body").getByText(`Noted: Point probe ${targets.length}`).first().waitFor();
  const link = page.getByRole("link", { name: "Open linked note" });
  if (form.touch) await link.tap();
  else await link.click();
  await page.getByText("The link opened.", { exact: true }).waitFor();
  console.log(`✔ ${tag} Point geometry, ${expected.length} Markdown blocks, links, draft reuse, agent lines`);

  if (!form.touch) {
    await openNote("blocks.md");
    await openPoint();
    await verifyPointLinks(page, tag);
  }

  await openNote("rows.org");
  await openPoint();
  for (const [i, [role, name]] of [["columnheader", "Head"], ["cell", "Row"], ["cell", "Next"]].entries()) {
    await tapTarget(page, page.getByRole(role, { name, exact: true }), form.touch);
    await draft(page, `Org row ${i + 1}`);
  }
  checkDelivery(demo, await sendFromTray(page), [["Org row 1", [4, 4], "Head Cost"], ["Org row 2", [6, 6], "Row 1"], ["Org row 3", [8, 8], "Next 2"]], parseNotesMessage);

  for (const [file, change, lines] of [
    ["twin.md", twins, [5, 5]],
    ["moved.md", "New paragraph inserted at the top.\n\n" + twins, [7, 7]],
    ["rewritten.md", twins.replace(`${twin}\n\nDistinguishing text just after`, `${replacement}\n\nDistinguishing text just after`), null],
    ["twin-and-between-deleted.md", twins.replace(`Distinguishing text just before the chosen twin.\n\n${twin}\n\n`, ""), null],
  ]) {
    const path = await openNote(file);
    await openPoint();
    await tapTarget(page, page.getByText(twin, { exact: true }).last(), form.touch);
    const instruction = `Second twin in ${file}`;
    await draft(page, instruction);
    await waitForAsync(page, async ({ path, instruction }) => {
      const response = await fetch(`/api/annotations?path=${encodeURIComponent(path)}`);
      return response.ok && (await response.json()).notes.some((note) => note.instruction === instruction);
    }, { path, instruction }, `the second twin's draft to be saved`, 10_000);
    if (change !== twins) writeFileSync(join(demo.vault, path), change);
    if (file === "moved.md") {
      await page.getByText("New paragraph inserted at the top.", { exact: true }).waitFor();
      if (await getTool(page) === "read") await openPoint();
      await tapTarget(page, page.getByText(twin, { exact: true }).last(), form.touch);
      assert.equal(await field(page).inputValue(), instruction, "the draft follows its identified block after an insertion");
      await dialog(page).getByRole("button", { name: "Add to batch" }).click();
    }
    const result = await sendFromTray(page);
    if (lines) checkDelivery(demo, result, [[instruction, lines, twin]], parseNotesMessage);
    else {
      const name = file === "rewritten.md" ? "Rewritten twin is place lost" : "Twin deleted with intervening text is place lost";
      assert.deepEqual(result.sent.map((note) => note.anchor?.lines), [], name);
      assert.equal(result.thread_id, undefined, name);
      assert.equal(result.unresolved[0]?.status, "unresolved");
      await page.getByText("The page changed here. Comment again.", { exact: true }).first().waitFor();
      console.log(`✔ ${tag} ${name}`);
    }
  }
  console.log(`✔ ${tag} three Org rows; second twin sent on line 5, moved to 7, lost after rewrite`);

  if (form.name === "phone") {
    await openNote("room.md");
    await openPoint();
    await verifyRoom(page, longNote[28]);
    console.log(`✔ ${tag} ${engine === "webkit" ? "touch cancellation and scrolling" : "swipe scrolls"}; the sheet gives the block room once`);
  }
}

export async function runPointJourney(root, pw) {
  const { parseNotesMessage } = await import(pathToFileURL(join(root, "src/vault/messages.ts")));
  const demo = await startDemo(root, Number(process.env.PEERS_POINT_TEST_PORT ?? 29503), (vault) => {
    writeFileSync(join(vault, folder, "Point link destination.md"), "# Linked file\n\nThe link opened.\n");
    for (const engine of engines) for (const { name } of forms) {
      const tag = `${engine} ${name}`;
      for (const [file, source] of [["blocks.md", markdown], ["rows.org", org], ["twin.md", twins], ["moved.md", twins], ["rewritten.md", twins], ["twin-and-between-deleted.md", twins], ["room.md", markdown]]) {
        writeFileSync(join(vault, notePath(tag, file)), source);
      }
    }
  });
  try {
    for (const engine of engines) {
      const browser = await pw[engine].launch();
      try {
        for (const form of forms) {
          const context = await browser.newContext({
            viewport: form.viewport, isMobile: !!form.touch, hasTouch: !!form.touch,
            serviceWorkers: "block", reducedMotion: "reduce", colorScheme: "dark",
          });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(10_000);
            await page.goto(demo.pair());
            await page.locator(".today").first().waitFor();
            if (form.duo === "folded-book") await verifyBookHeader(page, demo, `${engine} ${form.name}`);
            else await runForm(page, form, engine, demo, parseNotesMessage);
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await demo.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runPointJourney(ROOT, playwright());
}
