/** C16.8 in real opaque frames, with the ordinary comment API and a recording demo agent. */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { playwright, ROOT, SPACE } from "./ink-probe.mjs";

const legacy = SPACE.replace("index.html", "Legacy.html");
const kitless = SPACE.replace("index.html", "Kitless.html");
const original = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="peers-status" content="Ready for comments">
<link rel="stylesheet" href="_peers/kit.css"><script src="_peers/peers.js"></script>
<script defer src="_peers/kit.js"></script></head><body><main class="pk-space">
<section class="pk-card" data-card="a" data-title="Alpha"><h2>Alpha</h2>
<p><span id="start">Start &amp; plan here.</span></p><input aria-label="Local field">
<a href="Kitless.html">Go elsewhere</a><button data-ask="Don't send this">Ask</button></section>
<section class="pk-card" data-card="b" data-title="Beta"><h2>Beta</h2>
<p><span id="tip">Land the arrow here.</span></p></section>
<section class="pk-card" data-card="twins"><p>First words.</p><p>Same sentence.</p>
<p id="middle">Between the twins.</p><p><span id="second">Same sentence.</span></p><p>Last words.</p></section>
<section class="pk-card" data-card="entities"><p><span id="entities">Launch &mdash; it&rsquo;s soon &hellip; &copy; &AMP; &Nbsp;</span></p></section>
<div style="height: 560px"></div><section class="pk-card" data-card="last"><h2>At the bottom</h2>
<p id="bottom-text">Keep these words above the sheet.</p></section></main>
<iframe title="Nested fixture" src="Nested.html" width="1" height="1"></iframe></body></html>`;

const form = {
  mouse: { width: 1148, height: 900 },
  touch: { width: 1170, height: 900 },
  phone: { width: 320, height: 680 },
  phone393: { width: 393, height: 852 },
  cover: { width: 382, height: 618 },
  book: { width: 951, height: 620 },
};
const sheet = (page) => page.locator(".comment-pop");
const field = (page) => sheet(page).locator("textarea");
const view = (page) => page.frameLocator(".app-frame");
const go = (page, origin, path = SPACE) => page.goto(origin + "/#/p/" + encodeURI(path));
const findTool = (page, tool) => view(page).locator(`html[data-pk-tool="${tool}"]`);
const read = (page) => view(page).locator("html:not([data-pk-tool])");
const rowAction = (page, key, action) => page.locator(`[data-comment-key="${key}"][data-comment-action="${action}"]`);

async function poll(read, message) {
  const until = Date.now() + 8000;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < until);
  throw new Error(message);
}

async function open(browser, fixture, position = "mouse", path = SPACE) {
  const touch = position !== "mouse";
  const ctx = await browser.newContext({ baseURL: fixture.origin, viewport: form[position],
    hasTouch: touch, isMobile: touch, colorScheme: "dark", serviceWorkers: "block", reducedMotion: "reduce" });
  try {
    if (position === "book") await ctx.addInitScript(() => {
      Object.defineProperty(window, "viewport", { configurable: true, value: { segments: [
        { left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 },
      ] } });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(fixture.origin + "/?pair=" + fixture.server.createPairingCode() + (position === "book" ? "&duo=folded-book" : ""));
    await page.locator(".today.home-v2").waitFor();
    await go(page, fixture.origin, path);
    if (path === kitless) await view(page).getByText("A space without the kit").waitFor();
    else await page.locator(".app-view[data-space-cards]").waitFor();
    return { page, ctx };
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

async function within(browser, fixture, check, position, path) {
  const { page, ctx } = await open(browser, fixture, position, path);
  try { await check(page); } finally { await ctx.close(); }
}

async function capture(page, name) {
  if (!process.env.PEERS_C2_SHOTS) return;
  mkdirSync(process.env.PEERS_C2_SHOTS, { recursive: true });
  await page.screenshot({ path: join(process.env.PEERS_C2_SHOTS, page.context().browser().browserType().name() + "-" + name + ".png") });
}

async function focusFrame(page) {
  await view(page).locator("body").evaluate((body) => {
    body.tabIndex = -1;
    body.focus({ preventScroll: true });
  });
}

async function takeTool(page, key, tool) {
  await focusFrame(page);
  await page.keyboard.press(key);
  await findTool(page, tool).waitFor();
}

async function wordBox(page, selector) {
  const box = await view(page).locator(selector).boundingBox();
  assert.ok(box, `visible text ${selector}`);
  return box;
}

async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 16 });
  await page.mouse.up();
}

async function chooseText(page, selector) {
  const box = await wordBox(page, selector);
  await drag(page, { x: box.x + 0.1, y: box.y + box.height / 2 }, { x: box.x + box.width - 0.1, y: box.y + box.height / 2 });
  await field(page).waitFor();
}

async function save(page, fixture, text) {
  if (text) await field(page).fill(text);
  const write = page.waitForResponse((r) => r.url().endsWith("/api/annotations") && r.request().method() === "POST" && r.ok());
  await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
  if (text) await write;
  else void write.catch(() => {});
  await sheet(page).waitFor({ state: "detached" });
  if (text) return poll(() => fixture.app.notes.forPath(fixture.path).find((n) => n.status === "draft" && n.instruction === text), `draft saved: ${text}`);
}

async function send(page) {
  const result = page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok());
  await page.keyboard.press("Control+Enter");
  return (await result).json();
}

async function draw(page, key, tool, a, b = a) {
  await takeTool(page, key, tool);
  const from = await wordBox(page, a);
  const to = await wordBox(page, b);
  await drag(page, { x: from.x + 1, y: from.y + from.height / 2 },
    { x: to.x + to.width - 2, y: to.y + to.height / 2 });
  await field(page).waitFor();
  return from;
}

async function openRow(page, key) {
  await page.evaluate(async (key) => {
    const { store } = await import("/web/state.ts");
    const { openPageCommentsAt } = await import("/web/ui/bot.ts");
    const { pageComments } = await import("/web/ui/comment-places.ts");
    openPageCommentsAt(pageComments(store.get()).all.find((note) => note.client_key === key), () => null);
  }, key);
  await page.locator(`.comment-row[data-comment-key="${key}"]`).waitFor();
}

async function comparePixels(page, first, second) {
  if (first.equals(second)) return { changed: 0, max: 0 };
  return page.evaluate(async (images) => {
    const read = async (data) => {
      const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
      const img = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      img.close();
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const [a, b] = await Promise.all(images.map(read));
    if (a.length !== b.length) return { changed: a.length, max: 255 };
    let changed = 0;
    let max = 0;
    for (let i = 0; i < a.length; i += 4) {
      const difference = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (difference) changed++;
      max = Math.max(max, difference);
    }
    return { changed, max };
  }, [first.toString("base64"), second.toString("base64")]);
}

const checks = {
  "entity selection sends on an unchanged space": async (browser, fixture) => within(browser, fixture, async (page) => {
    await chooseText(page, "#entities");
    const draft = await save(page, fixture, "Tighten the launch copy");
    assert.equal(draft.anchor.quote.exact, "Launch — it’s soon … © & &Nbsp;");
    await focusFrame(page);
    const result = await send(page);
    assert.deepEqual(result.unresolved.map((note) => note.reason), [], "encoded text resolves on the original file");
    assert.equal(result.sent[0]?.annotation_id, draft.annotation_id);
    assert.equal(fixture.app.notes.byKey(draft.client_key)?.status, "sent");
  }),

  "selection keeps focus and reaches the agent": async (browser, fixture) => within(browser, fixture, async (page) => {
    await chooseText(page, "#start");
    assert.equal(await page.evaluate(() => document.activeElement.tagName), "IFRAME", "focus stays inside the space");
    assert.equal(await view(page).locator("body").evaluate(() => window.getSelection().toString()), "Start & plan here.");
    await capture(page, "selection");
    await sheet(page).getByRole("button", { name: "Check facts", exact: true }).waitFor();
    await view(page).locator("body").evaluate(() => window.getSelection().removeAllRanges());
    await sheet(page).waitFor({ state: "detached" });
    await takeTool(page, "c", "point");
    await view(page).locator("#start").click({ clickCount: 3 });
    await field(page).waitFor();
    assert.match(await sheet(page).locator(".target").innerText(), /Selection.*Alpha/);
    const selection = await save(page, fixture, "Please rewrite the start");
    assert.equal(selection.anchor.card, "a");
    assert.equal(selection.anchor.quote.exact, "Start & plan here.");
    await focusFrame(page);
    const result = await send(page);
    assert.equal(result.sent[0].annotation_id, selection.annotation_id);
    assert.match(fixture.messages.at(-1), /card a \(Alpha\)[\s\S]*Marked text: "Start & plan here\."/);
  }),

  "triple-click opens a selection on a pinned card's last paragraph": async (browser, fixture) => within(browser, fixture, async (page) => {
    const card = view(page).locator('[data-card="b"]');
    await takeTool(page, "c", "point");
    await card.getByRole("heading", { name: "Beta" }).click();
    await save(page, fixture, "Review the whole card");
    await draw(page, "p", "pen", "#tip");
    await save(page, fixture, "Review the drawing");
    await focusFrame(page);
    await page.keyboard.press("v");
    await read(page).waitFor();
    await card.locator(".pk-pin").getByText("2", { exact: true }).waitFor();

    await card.locator("#tip").click({ clickCount: 3 });
    const selected = await view(page).locator("body").evaluate(() => window.getSelection().toString().trim());
    assert.equal(selected, "Land the arrow here.");
    await field(page).waitFor();
    assert.match(await sheet(page).locator(".target").innerText(), /Selection.*Beta/);
    await capture(page, "pinned-triple-click");
    const draft = await save(page, fixture, "Review the paragraph");
    assert.equal(draft.anchor.quote.exact, "Land the arrow here.");
  }),

  "desktop space popover clears the rail, selection and drawing": async (browser, fixture) => within(browser, fixture, async (page) => {
    const rail = await page.locator("nav.app-rail").boundingBox();
    const pane = await page.locator("main.page-pane").boundingBox();
    assert.ok(rail && pane);
    assert.equal(rail.width, 64);
    const popover = () => page.locator(".comment-pop.is-positioned").boundingBox();
    const clearsRail = (box) => box.x >= rail.x + rail.width && box.x >= pane.x && box.x + box.width <= pane.x + pane.width;

    await chooseText(page, "#start");
    const frame = await page.locator(".app-frame").boundingBox();
    const selection = await view(page).locator("body").evaluate(() => window.getSelection().getRangeAt(0).getBoundingClientRect().toJSON());
    const markBottom = frame.y + selection.bottom;
    const selected = await popover();
    assert.ok(clearsRail(selected) && selected.y >= markBottom + 9,
      JSON.stringify({ rail, pane, selection: { x: frame.x + selection.x, bottom: markBottom }, popover: selected }));
    await capture(page, "desktop-popover");
    await view(page).locator("body").evaluate(() => window.getSelection().removeAllRanges());
    await sheet(page).waitFor({ state: "detached" });

    const upper = await draw(page, "p", "pen", "#start");
    const below = await popover();
    assert.ok(clearsRail(below) && below.y >= upper.y + upper.height / 2 + 9,
      JSON.stringify({ drawing: upper, popover: below }));
    await page.keyboard.press("Escape");
    await sheet(page).waitFor({ state: "detached" });

    await view(page).locator("#bottom-text").evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
    const lower = await draw(page, "p", "pen", "#bottom-text");
    const above = await popover();
    assert.ok(clearsRail(above) && above.y + above.height <= lower.y + lower.height / 2 - 9,
      JSON.stringify({ drawing: lower, popover: above }));
  }),

  "pen and cross-card arrow persist, erase, reveal and send": async (browser, fixture) => within(browser, fixture, async (page) => {
    const uploads = [];
    page.on("request", (request) => { if (/\/api\/attachments/.test(request.url())) uploads.push(request.url()); });
    await draw(page, "p", "pen", "#start");
    const pen = await save(page, fixture, "Underline the start");
    assert.equal(pen.anchor.card, "a");
    assert.match(pen.anchor.quote.exact, /plan/);
    await draw(page, "a", "arrow", "#start", "#tip");
    const arrow = await save(page, fixture, "Connect the start to the end");
    assert.equal(arrow.anchor.to.card, "b");
    assert.match(arrow.anchor.to.quote.exact, /here/);
    await page.reload();
    await view(page).locator(".pk-mark[data-key] path").first().waitFor({ state: "attached" });
    assert.equal(await view(page).locator(".pk-mark[data-key]").count(), 2);
    await takeTool(page, "e", "eraser");
    const from = await wordBox(page, "#start");
    await drag(page, { x: from.x + from.width / 2, y: from.y - 14 },
      { x: from.x + from.width / 2, y: from.y + 10 });
    await view(page).locator(`[data-key="${pen.client_key}"]`).waitFor({ state: "detached" });
    await page.locator(".toast:not(.out)").getByRole("button", { name: "Undo", exact: true }).last().click();
    const restored = await poll(() => fixture.app.notes.forPath(SPACE).find((n) => n.instruction === pen.instruction && n.status === "draft"),
      "Undo kept the drawing");
    await openRow(page, restored.client_key);
    await rowAction(page, restored.client_key, "edit").click();
    assert.equal(await field(page).inputValue(), pen.instruction);
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await focusFrame(page);
    const result = await send(page);
    assert.equal(result.sent.length, 2);
    assert.ok(result.sent.every((n) => n.attachment_id == null));
    assert.equal(uploads.length, 0);
    assert.match(fixture.messages.at(-1), /card a \(Alpha\) · arrow · arrow to card b \(Beta\)/);
    assert.match(fixture.messages.at(-1), /Arrow points at: "here\."/);
    assert.doesNotMatch(fixture.messages.at(-1), /a picture of/);
  }),

  "deleted card is place lost and Redo keeps its id": async (browser, fixture) => within(browser, fixture, async (page) => {
    await takeTool(page, "c", "point");
    await view(page).locator('[data-card="b"] h2').click();
    const draft = await save(page, fixture, "Keep my lost card instruction");
    fixture.write(original.replace(/<section class="pk-card" data-card="b"[\s\S]*?<\/section>/, ""));
    await focusFrame(page);
    const sent = await send(page);
    assert.deepEqual(sent.sent, [], "deleted card must never send");
    assert.equal(sent.unresolved[0].annotation_id, draft.annotation_id);
    await page.reload();
    await page.locator(".app-view[data-space-cards]").waitFor();
    await openRow(page, draft.client_key);
    await rowAction(page, draft.client_key, "redo").click();
    await page.locator("#app.companion-drawer:not(.companion-open)").waitFor();
    await chooseText(page, "#start");
    await poll(() => fixture.app.notes.byKey(draft.client_key)?.status === "draft", "redo saved its replacement");
    assert.equal(fixture.app.notes.byKey(draft.client_key).annotation_id, draft.annotation_id);
    assert.equal(fixture.app.notes.byKey(draft.client_key).anchor.card, "a");
    assert.equal(await field(page).inputValue(), draft.instruction);
  }),

  "the deleted twin cannot move to its surviving sentence": async (browser, fixture) => within(browser, fixture, async (page) => {
    await chooseText(page, "#second");
    const twin = await save(page, fixture, "Change only the second twin");
    assert.match(twin.anchor.quote.prefix, /Between the twins\./);
    fixture.write(original.replace('<p id="middle">Between the twins.</p><p><span id="second">Same sentence.</span></p>', ""));
    await focusFrame(page);
    const result = await send(page);
    assert.equal(result.sent.length, 0, "a surviving twin must never receive the instruction");
    assert.equal(result.unresolved[0].annotation_id, twin.annotation_id);
  }),

  "Send again checks the arrow destination and Redo accepts fresh ink": async (browser, fixture) => within(browser, fixture, async (page) => {
    await draw(page, "a", "arrow", "#start", "#tip");
    const arrow = await save(page, fixture, "Keep the arrow instruction");
    await focusFrame(page);
    const delivered = (await send(page)).sent[0];
    const ended = new Date(Date.parse(delivered.sent_at) + 1000).toISOString();
    fixture.app.notes.onThread({ id: delivered.thread_id, projectId: "test", title: "Failed run",
      state: "failed", createdAt: ended, updatedAt: ended, lastRunAt: ended, archived: false, error: "Fixture failure" });
    fixture.write(original.replace('id="tip">Land the arrow here.', 'id="tip">An edited destination.'));
    await page.reload();
    await page.locator(".app-view[data-space-cards]").waitFor();
    await openRow(page, arrow.client_key);
    const retry = page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok());
    await page.getByRole("button", { name: /^Send again/ }).click();
    const result = await (await retry).json();
    assert.equal(result.sent.length, 0);
    assert.equal(result.unresolved[0].annotation_id, arrow.annotation_id);
    await rowAction(page, arrow.client_key, "redo").click();
    await draw(page, "p", "pen", "#start");
    const redone = await poll(() => {
      const note = fixture.app.notes.byKey(arrow.client_key);
      return note?.status === "draft" && note;
    }, "the pen replaced the lost arrow");
    assert.equal(redone.annotation_id, arrow.annotation_id);
    assert.equal(redone.tool, "pen");
    assert.equal(redone.instruction, arrow.instruction);
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await openRow(page, redone.client_key);
    await rowAction(page, redone.client_key, "delete").click();
    await page.locator(".toast:not(.out)").getByRole("button", { name: "Undo", exact: true }).last().click();
    await poll(() => fixture.app.notes.forPath(SPACE).some((n) => n.status === "draft" && n.ink && n.instruction === arrow.instruction),
      "Delete and Undo restored the draft");
  }),

  "iframe keys and immediate Escape remove only a new empty mark": async (browser, fixture) => within(browser, fixture, async (page) => {
    await takeTool(page, "c", "point");
    await view(page).getByRole("textbox", { name: "Local field" }).press("a");
    assert.equal(await findTool(page, "point").count(), 1);
    await takeTool(page, "p", "pen");
    await takeTool(page, "a", "arrow");
    await takeTool(page, "e", "eraser");
    await page.keyboard.press("Escape");
    await read(page).waitFor();
    await draw(page, "p", "pen", "#start");
    await poll(() => fixture.app.notes.forPath(SPACE).some((n) => n.status === "draft" && n.ink && !n.instruction), "empty drawing saved");
    await page.keyboard.press("Escape");
    await sheet(page).waitFor({ state: "detached" });
    await read(page).waitFor();
    await poll(() => !fixture.app.notes.forPath(SPACE).some((n) => n.status === "draft" && n.ink && !n.instruction), "Escape removes empty drawing");
    await page.keyboard.press("c");
    await findTool(page, "point").waitFor();
    await page.keyboard.press("v");
    await read(page).waitFor();
  }),

  "untrusted frames and malformed comment payloads are ignored": async (browser, fixture) => within(browser, fixture, async (page) => {
    await takeTool(page, "p", "pen");
    const before = fixture.app.notes.forPath(SPACE).length;
    const target = { card: "a" };
    const rect = { x: 10, y: 100, w: 80, h: 8 };
    const drawing = { peers: 1, type: "comment-drawing", tool: "pen", target, rect,
      ink: { paths: ["M1 2 L50 5"], frame: { width: 300, height: 200 } } };
    for (const message of [
      { ...drawing, target: { card: "bad card id" } },
      { ...drawing, rect: { ...rect, width: 8, w: 0 } },
      { ...drawing, ink: { ...drawing.ink, paths: ["M1 2 H50"] } },
    ]) {
      await view(page).locator("body").evaluate((_, msg) => parent.postMessage(msg, "*"), message);
    }
    await view(page).frameLocator('iframe[title="Nested fixture"]').locator("body")
      .evaluate((_, message) => top.postMessage(message, "*"), drawing);
    // Message events are FIFO from the top frame, so a key acknowledgement closes the probe.
    await view(page).locator("body").evaluate(() => parent.postMessage({ peers: 1, type: "comment-key", command: "point" }, "*"));
    await findTool(page, "point").waitFor();
    assert.equal(await sheet(page).count(), 0);
    assert.equal(fixture.app.notes.forPath(SPACE).length, before);
  }),

  "kitless and previous-kit spaces retain Point": async (browser, fixture) => {
    await within(browser, fixture, async (page) => {
      await page.locator(".page-actions .comment-btn").click();
      await page.getByRole("button", { name: "Comment on the whole space" }).click();
      const draft = await save(page, { ...fixture, path: kitless }, "Comment on all of it");
      assert.deepEqual(draft.anchor, { label: "Whole space" });
      await openRow(page, draft.client_key);
    }, "mouse", kitless);
    await within(browser, fixture, async (page) => {
      await page.locator(".page-actions .comment-btn").click();
      assert.equal(await page.locator(".page-actions [data-tool]").count(), 0);
      await view(page).locator("[data-card]").click();
      const draft = await save(page, { ...fixture, path: legacy }, "Comment on this legacy card");
      assert.equal(draft.anchor.card, "legacy");
    }, "mouse", legacy);
  },

  "stacked space subline keeps its state and version while commenting": async (browser, fixture) => {
    const sizes = [];
    for (const position of ["phone", "phone393", "cover"]) {
      await within(browser, fixture, async (page) => {
        if (position === "cover") {
          await page.locator('#app[data-duo-mode="closed-portrait"][data-duo-rail="none"]').waitFor();
        }
        const subline = page.locator(".page-who :is(.space-state-label, .page-sub-text)");
        const snapshot = async () => ({ text: await subline.innerText(), box: await subline.boundingBox() });
        await subline.getByText(/Version 1$/).waitFor();
        const before = await snapshot();
        await page.locator(".dock > .comment-btn").tap();
        await findTool(page, "point").waitFor();
        const during = await snapshot();
        if (position === "phone") await capture(page, "phone320-subline");
        await page.locator(".dock").getByRole("button", { name: "Stop commenting" }).tap();
        await read(page).waitFor();
        sizes.push({ width: form[position].width, before, during, after: await snapshot() });
      }, position);
    }
    assert.ok(sizes.every(({ before, during, after }) =>
      JSON.stringify(before) === JSON.stringify(during) && JSON.stringify(before) === JSON.stringify(after)),
    JSON.stringify(sizes));
  },

  "header and 320px dock stay fitted and the phone reveals its target": async (browser, fixture) => {
    for (const position of ["mouse", "touch", "book", "phone"]) {
      await within(browser, fixture, async (page) => {
        const header = page.locator("header.page-head");
        const toggle = page.locator(position === "phone" ? ".dock > .comment-btn" : ".page-actions .comment-btn");
        const dimensions = async () => [await page.locator(".level-seg").boundingBox(), await page.locator(".app-frame").boundingBox(),
          await view(page).locator("html").evaluate(() => window.scrollY)];
        if (position !== "phone") await page.locator(".space-ver-btn").getByText(/^Version \d+$/).waitFor({ state: "attached" });
        await page.evaluate(() => document.fonts.ready.then(() => true));
        const before = await dimensions();
        const restText = await header.innerText();
        const rest = await header.screenshot();
        if (process.env.PEERS_C2_BASELINE_ROOT) {
          await fixtureAt(process.env.PEERS_C2_BASELINE_ROOT, (base) => within(browser, base, async (basePage) => {
            await basePage.evaluate(() => document.fonts.ready.then(() => true));
            await basePage.waitForFunction((text) => document.querySelector("header.page-head")?.innerText === text, restText);
            const reference = await basePage.locator("header.page-head").screenshot();
            const diff = await comparePixels(page, reference, rest);
            assert.ok(diff.max <= 2 && diff.changed <= 200, `${position}: start commit header pixels ${JSON.stringify(diff)}`);
          }, position), fixture.port + 1);
        }
        await focusFrame(page);
        await page.keyboard.press("c");
        await findTool(page, "point").waitFor();
        assert.deepEqual(await dimensions(), before, `${position}: switch and page keep their coordinates`);
        if (position !== "phone") assert.equal(await page.locator(".page-actions :is(.space-state, .space-ver-btn)").count(), 0);
        if (position === "mouse" || position === "touch") {
          assert.equal((await header.boundingBox()).width, position === "mouse" ? 1048 : 1070);
        }
        await page.keyboard.press("Escape");
        await read(page).waitFor();
        await page.mouse.move(2, 2);
        const returned = await header.screenshot();
        const pixels = await comparePixels(page, rest, returned);
        // Recreating the same controls can round a few antialiased edge pixels differently.
        const equal = pixels.max <= 2 && pixels.changed <= 200;
        if (!equal && process.env.PEERS_C2_SHOTS) {
          mkdirSync(process.env.PEERS_C2_SHOTS, { recursive: true });
          writeFileSync(join(process.env.PEERS_C2_SHOTS, position + "-before.png"), rest);
          writeFileSync(join(process.env.PEERS_C2_SHOTS, position + "-after.png"), returned);
        }
        assert.ok(equal, `${position}: rest header pixels ${JSON.stringify(pixels)} (${JSON.stringify(restText)} → ${JSON.stringify(await header.innerText())})`);
        if (position !== "phone") {
          await takeTool(page, "c", "point");
          await header.getByRole("button", { name: "More", exact: true }).click();
          await page.getByRole("menuitem", { name: "Version 1", exact: true }).waitFor();
          await page.getByRole("menuitem", { name: "Ask Website Relaunch to update", exact: true }).waitFor();
          return;
        }

        await toggle.tap();
        await page.evaluate(async () => {
          const { store } = await import("/web/state.ts");
          const { page } = store.get();
          store.set({ notes: Array.from({ length: 12 }, (_, i) => ({
            annotation_id: `geometry-${i}`, client_key: `geometry-${i}`, status: "draft", path: page.path,
            tool: "select", anchor: { card: "a" }, created_at: "", instruction: "Measure the dock",
          })) });
          document.querySelector(".dock .done span").textContent = "Send 99";
        });
        const targets = await page.locator(".dock.is-active button:visible").evaluateAll((buttons) => buttons.map((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return { label: button.textContent, width, height, hit: button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
        }));
        assert.equal(targets.length, 7);
        assert.ok(targets.every((button) => button.width >= 44 && button.height >= 44 && button.hit), JSON.stringify(targets));
        assert.ok(targets.some((button) => button.label === "12 open"));
        await capture(page, "phone-tools");
        await view(page).locator("#bottom-text").evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
        const top = await view(page).locator("html").evaluate(() => window.scrollY);
        const target = await wordBox(page, "#bottom-text");
        await page.touchscreen.tap(target.x + target.width / 2, target.y + target.height / 2);
        await field(page).waitFor();
        await poll(async () => (await view(page).locator("html").evaluate(() => window.scrollY)) > top, "the space advances to clear the phone sheet");
        const raised = await view(page).locator("html").evaluate(async () => {
          window.scrollBy(0, -20);
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return window.scrollY;
        });
        assert.ok(raised > top - 20);
        await page.keyboard.press("Escape");
        let final;
        await poll(async () => {
          final = await view(page).locator("html").evaluate(() => window.scrollY);
          return Math.abs(final - (top - 20)) <= 1;
        }, "close restores only the sheet's scroll").catch((cause) => {
          throw new Error(`close restores only the sheet's scroll (before=${top}, owner=${raised}, final=${final})`, { cause });
        });
      }, position);
    }
  },
};

async function fixtureAt(root, run, port = Number(process.env.PEERS_SPACE_COMMENTS_PORT ?? 45020)) {
  const dir = mkdtempSync(join(tmpdir(), "peers-c2-"));
  const vault = join(dir, "vault");
  const file = join(vault, SPACE);
  const write = (html) => writeFileSync(file, html);
  let app;
  let server;
  try {
    cpSync(join(root, "examples", "vault"), vault, { recursive: true });
    write(original);
    writeFileSync(join(vault, kitless), "<!doctype html><p>A space without the kit</p>");
    writeFileSync(join(dirname(file), "Nested.html"), "<!doctype html><p>Nested frame fixture</p>");
    writeFileSync(join(vault, legacy), '<!doctype html><section data-card="legacy">Legacy card</section><script src="legacy-kit.js"></script>');
    writeFileSync(join(dirname(file), "legacy-kit.js"), `
      const post = (type, data) => parent.postMessage({ peers: 1, type, ...data }, "*");
      const card = { id: "legacy", title: "Legacy card", from: [] };
      let on = false;
      addEventListener("message", e => { if (e.source === parent && e.data.type === "comment-mode") on = e.data.on; });
      document.querySelector("section").onclick = e => {
        const r = e.target.getBoundingClientRect();
        if (on) post("comment", { card, rect: { x: r.x, y: r.y, w: r.width, h: r.height } });
      };
      post("space-ready", { cards: [card], status: "" });
    `);
    const load = (name) => import(pathToFileURL(join(root, "src", "vault", name + ".ts")).href);
    const [{ VaultApp }, { DemoEngine }, { VaultServer }] = await Promise.all([load("app"), load("engine"), load("server")]);
    const engine = new DemoEngine({ vaultRoot: vault, delayMs: 0 });
    const messages = [];
    engine.launch = async (args) => {
      args.beforeDispatch?.();
      messages.push(args.text);
      return engine.hold({ key: `c2-${messages.length}`, projectId: args.projectId, title: args.title, state: "idle",
        messages: [{ role: "user", text: args.text }] });
    };
    app = await VaultApp.open({ root: vault, stateDir: join(dir, "state"), engine, watcher: false });
    server = new VaultServer(app, { port });
    await server.listen();
    await run({ app, server, origin: server.localOrigin, messages, write, path: SPACE, port });
  } finally {
    await server?.close();
    await app?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runSpaceCommentsJourney(root, pw) {
  const failures = [];
  let passed = 0;
  for (const engine of ["chromium", "webkit"]) {
    if (process.env.PEERS_C2_ENGINE && engine !== process.env.PEERS_C2_ENGINE) continue;
    const browser = await pw[engine].launch();
    try {
      for (const [name, check] of Object.entries(checks)) {
        if (process.env.PEERS_C2_CHECK && !name.startsWith(process.env.PEERS_C2_CHECK)) continue;
        try {
          await fixtureAt(root, (fixture) => check(browser, fixture));
          passed++;
          console.log(`  ✔ C2 ${engine}: ${name}`);
        } catch (error) {
          console.error(`  ✖ C2 ${engine}: ${name}: ${error.message}`);
          failures.push(error);
        }
      }
    } finally {
      await browser.close();
    }
  }
  if (failures.length) throw new AggregateError(failures, "Space comment checks failed");
  assert.ok(passed, "At least one space comment check ran");
  console.log(`C2 space comments: ${passed} checks passed`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await runSpaceCommentsJourney(ROOT, playwright());
