/**
 * Comments made inside a Space, which is a sandboxed frame: selected text, pen and arrow, what the
 * agent receives, edits that remove the marked place, and messages from frames that are not trusted.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const watchdog = setTimeout(() => { console.error("Space comments check timed out"); process.exit(1); }, 150_000);
watchdog.unref();

const SPACE = "Projects/Website Relaunch/Space/index.html";
const original = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="peers-status" content="Ready for comments">
<link rel="stylesheet" href="_peers/kit.css"><script src="_peers/peers.js"></script>
<script defer src="_peers/kit.js"></script></head><body><main class="pk-space">
<section class="pk-card" data-card="a" data-title="Alpha"><h2>Alpha</h2>
<p><span id="start">Start &amp; plan here.</span></p></section>
<section class="pk-card" data-card="b" data-title="Beta"><h2>Beta</h2>
<p><span id="tip">Land the arrow here.</span></p></section>
<section class="pk-card" data-card="twins"><p>First words.</p><p>Same sentence.</p>
<p>Between the twins.</p><p><span id="second">Same sentence.</span></p><p>Last words.</p></section>
<section class="pk-card" data-card="entities"><p><span id="entities">Launch &mdash; it&rsquo;s soon &hellip; &copy; &AMP; &Nbsp;</span></p></section>
</main><iframe title="Nested" src="Nested.html" width="1" height="1"></iframe></body></html>`;

const sheet = (page) => page.locator(".comment-pop");
const field = (page) => sheet(page).locator("textarea");
const view = (page) => page.frameLocator(".app-frame");
const tool = (page, name) => view(page).locator(`html[data-pk-tool="${name}"]`).waitFor();

async function focusFrame(page) {
  await view(page).locator("body").evaluate((body) => { body.tabIndex = -1; body.focus({ preventScroll: true }); });
}

async function take(page, key, name) {
  await focusFrame(page);
  await page.keyboard.press(key);
  await tool(page, name);
}

async function box(page, selector) {
  const found = await view(page).locator(selector).boundingBox();
  assert.ok(found, `${selector} is on screen`);
  return found;
}

async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 16 });
  await page.mouse.up();
}

async function selectText(page, selector) {
  const b = await box(page, selector);
  await drag(page, { x: b.x + 0.1, y: b.y + b.height / 2 }, { x: b.x + b.width - 0.1, y: b.y + b.height / 2 });
  await field(page).waitFor();
}

async function draw(page, key, name, from, to = from) {
  await take(page, key, name);
  const a = await box(page, from);
  const b = await box(page, to);
  await drag(page, { x: a.x + 1, y: a.y + a.height / 2 }, { x: b.x + b.width - 2, y: b.y + b.height / 2 });
  await field(page).waitFor();
}

/** Each check gets its own vault, because they edit the Space's file. */
async function check(name, run) {
  const messages = [];
  const fx = await fixture({ states: "", prepare: (vault, demo) => {
    writeFileSync(join(vault, SPACE), original);
    writeFileSync(join(vault, dirname(SPACE), "Nested.html"), "<!doctype html><p>A frame inside the Space</p>");
    demo.launch = async (args) => {
      args.beforeDispatch?.();
      messages.push(args.text);
      return demo.hold({ key: `space-${messages.length}`, projectId: args.projectId, title: args.title, state: "idle",
        messages: [{ role: "user", text: args.text }] });
    };
  } });
  const notes = () => fx.app.notes.forPath(SPACE);
  const until = async (read, what) => {
    for (const end = Date.now() + 8_000; Date.now() < end; await delay(50)) {
      const value = read();
      if (value) return value;
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  const { page, ctx, errors } = await fx.connect(browser, { width: 1148, height: 900, reducedMotion: "reduce",
    hash: "#/p/" + SPACE.split("/").map(encodeURIComponent).join("/") });
  const ready = () => page.locator(".app-view[data-space-cards]").waitFor();
  const save = async (text) => {
    await field(page).fill(text);
    await sheet(page).getByRole("button", { name: "Add to batch", exact: true }).click();
    await sheet(page).waitFor({ state: "detached" });
    return until(() => notes().find((n) => n.status === "draft" && n.instruction === text), `the draft "${text}"`);
  };
  const send = async () => {
    await focusFrame(page);
    const result = page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok());
    await page.keyboard.press("Control+Enter");
    return (await result).json();
  };
  try {
    await ready();
    await run({ page, fx, messages, notes, until, save, send, ready, write: (html) => writeFileSync(join(fx.vault, SPACE), html) });
    assert.deepEqual(errors, []);
    console.log(`  ✔ ${engine} · ${name}`);
  } catch (error) {
    await shot(page, `space-comments-${name.replaceAll(" ", "-")}-${engine}`).catch(() => {});
    throw new Error(`${name}: ${error.message}`, { cause: error });
  } finally {
    await ctx.close();
    await fx.close();
  }
}

const browser = await playwright()[engine].launch();
try {
  await check("selected text reaches the agent", async ({ page, messages, save, send }) => {
    await selectText(page, "#start");
    assert.equal(await page.evaluate(() => document.activeElement.tagName), "IFRAME", "the focus stays in the Space");
    assert.equal(await view(page).locator("body").evaluate(() => getSelection().toString()), "Start & plan here.");
    const first = await save("Rewrite the start");
    assert.equal(first.anchor.card, "a");
    assert.equal(first.anchor.quote.exact, "Start & plan here.");
    // The file holds entities, the page shows characters.
    await selectText(page, "#entities");
    const second = await save("Tighten the launch copy");
    assert.equal(second.anchor.quote.exact, "Launch — it’s soon … © & &Nbsp;");
    const result = await send();
    assert.deepEqual(result.unresolved, []);
    assert.deepEqual(result.sent.map((n) => n.annotation_id).sort(), [first.annotation_id, second.annotation_id].sort());
    assert.match(messages.at(-1), /card a \(Alpha\)[\s\S]*Marked text: "Start & plan here\."/);
  });

  await check("pen and arrow persist, erase and send", async ({ page, messages, notes, until, save, send, ready }) => {
    const uploads = [];
    page.on("request", (r) => { if (/\/api\/attachments/.test(r.url())) uploads.push(r.url()); });
    await draw(page, "p", "pen", "#start");
    const pen = await save("Underline the start");
    assert.equal(pen.anchor.card, "a");
    await draw(page, "a", "arrow", "#start", "#tip");
    const arrow = await save("Connect the start to the end");
    assert.equal(arrow.anchor.to.card, "b");
    assert.match(arrow.anchor.to.quote.exact, /here/);
    await page.reload();
    await ready();
    const marks = view(page).locator(".pk-mark[data-key]");
    await marks.nth(1).waitFor({ state: "attached" });
    assert.equal(await marks.count(), 2, "both drawings come back after a reload");

    await take(page, "e", "eraser");
    const at = await box(page, "#start");
    await drag(page, { x: at.x + at.width / 2, y: at.y - 14 }, { x: at.x + at.width / 2, y: at.y + 10 });
    await view(page).locator(`[data-key="${pen.client_key}"]`).waitFor({ state: "detached" });
    await page.locator(".toast:not(.out)").getByRole("button", { name: "Undo", exact: true }).last().click();
    await until(() => notes().find((n) => n.instruction === pen.instruction && n.status === "draft"), "Undo to bring the drawing back");

    const result = await send();
    assert.equal(result.sent.length, 2);
    assert.deepEqual(uploads, [], "a drawing in a Space is not sent as a picture");
    assert.match(messages.at(-1), /arrow to card b \(Beta\)/);
    assert.match(messages.at(-1), /Arrow points at: "here\."/);
  });

  await check("a removed place is never sent to its neighbour", async ({ page, fx, until, save, send, ready, write }) => {
    await selectText(page, "#second");
    const twin = await save("Change only the second twin");
    await take(page, "c", "point");
    await view(page).locator('[data-card="b"] h2').click();
    await field(page).waitFor();
    const card = await save("Keep my instruction for Beta");
    write(original
      .replace('<p>Between the twins.</p><p><span id="second">Same sentence.</span></p>', "")
      .replace(/<section class="pk-card" data-card="b"[\s\S]*?<\/section>/, ""));
    const result = await send();
    assert.deepEqual(result.sent, [], "neither comment is sent to what is left");
    assert.deepEqual(result.unresolved.map((n) => n.annotation_id).sort(), [twin.annotation_id, card.annotation_id].sort());

    // Redo places the same comment again.
    await page.reload();
    await ready();
    await page.locator(".companion-dock").click();
    await page.locator(".bot-pane").getByRole("tab", { name: /^Comments/ }).click();
    await page.locator(`[data-comment-key="${card.client_key}"][data-comment-action="redo"]`).click();
    await selectText(page, "#start");
    const again = await until(() => {
      const note = fx.app.notes.byKey(card.client_key);
      return note?.status === "draft" && note;
    }, "the comment to become a draft again");
    assert.equal(again.annotation_id, card.annotation_id);
    assert.equal(again.anchor.card, "a");
    assert.equal(await field(page).inputValue(), card.instruction);
  });

  await check("malformed and nested messages are ignored", async ({ page, notes }) => {
    await take(page, "p", "pen");
    const drawing = { peers: 1, type: "comment-drawing", tool: "pen", target: { card: "a" }, rect: { x: 10, y: 100, w: 80, h: 8 },
      ink: { paths: ["M1 2 L50 5"], frame: { width: 300, height: 200 } } };
    for (const message of [
      { ...drawing, target: { card: "bad card id" } },
      { ...drawing, rect: { ...drawing.rect, w: 0 } },
      { ...drawing, ink: { ...drawing.ink, paths: ["M1 2 H50"] } },
    ]) await view(page).locator("body").evaluate((_, m) => parent.postMessage(m, "*"), message);
    await view(page).frameLocator('iframe[title="Nested"]').locator("body").evaluate((_, m) => top.postMessage(m, "*"), drawing);
    // Messages arrive in order, so an answered key means that the others were read.
    await view(page).locator("body").evaluate(() => parent.postMessage({ peers: 1, type: "comment-key", command: "point" }, "*"));
    await tool(page, "point");
    assert.equal(await sheet(page).count(), 0);
    assert.equal(notes().length, 0);
    // The same drawing in good order from the Space itself is accepted.
    await take(page, "p", "pen");
    await view(page).locator("body").evaluate((_, m) => parent.postMessage(m, "*"), drawing);
    await field(page).waitFor();
  });
} finally {
  await browser.close();
}
