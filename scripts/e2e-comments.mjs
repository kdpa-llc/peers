/** C16.4–C16.7 browser journey with disposable demo data. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkInkJourney } from "./ink-strokes.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

async function freeCommentPort() {
  const base = Number(process.env.PEERS_COMMENTS_PORT ?? 8200);
  const start = process.env.PEERS_COMMENTS_PORT ? 0 : Math.floor(Math.random() * 301);
  for (let i = 0; i < 301; i++) {
    const port = base + (start + i) % 301;
    const probe = createServer();
    try {
      await once(probe.listen(port, "127.0.0.1"), "listening");
    } catch (err) {
      if (err.code === "EADDRINUSE") continue;
      throw err;
    }
    await new Promise((resolve) => probe.close(resolve));
    return port;
  }
  throw new Error(`No free comment journey port from ${base} to ${base + 300}`);
}

export async function runCommentJourney(root, pw) {
  const port = await freeCommentPort();
  const work = mkdtempSync(join(tmpdir(), "peers-comments-"));
  const vault = join(work, "vault");
  const space = "Projects/Website Relaunch/Space/index.html";
  const note = "Projects/Website Relaunch/Launch plan.md";
  const copyNote = "Projects/Website Relaunch/Selection check.md";
  const removalNote = "Projects/Website Relaunch/Removal check.md";
  const origin = `http://127.0.0.1:${port}`;
  const state = join(work, "state");
  const cli = ["--experimental-strip-types", "--no-warnings", join(root, "src", "cli", "main.ts")];
  cpSync(join(root, "examples", "vault"), vault, { recursive: true });
  writeFileSync(join(vault, copyNote), "Content stays selected while you copy it.\n\nA second line stays outside it.\n");
  writeFileSync(join(vault, removalNote), "A quiet page for removal checks.\n");
  const spaceFile = join(vault, space);
  const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off" },
  });
  let output = "";
  server.stdout.on("data", (data) => { output += data; });
  const shots = process.env.PEERS_COMMENT_SHOTS ? resolve(process.env.PEERS_COMMENT_SHOTS) : undefined;
  if (shots) mkdirSync(shots, { recursive: true });
  let browser;

  async function openPage(page, path) {
    await page.goto(`${origin}/#/p/${encodeURI(path)}`);
    const selector = path === space ? ".app-view[data-space-cards]" : path.endsWith(".md") ? ".page-body .md-block" : ".page-body";
    await page.locator(selector).first().waitFor();
  }

  function drafts(page, path, want) { return waitForNotes(page, path, { want }); }

  async function capture(page, name) {
    if (!shots) return;
    await page.locator(".toast:not(.out)").first().waitFor({ state: "hidden" });
    await page.screenshot({ path: join(shots, name), animations: "disabled" });
  }

  async function checkKeyboardRoom(page, room) {
    const sheet = page.locator(".comment-pop");
    await page.evaluate((height) => {
      const viewport = window.visualViewport;
      Object.defineProperty(viewport, "height", { configurable: true, get: () => height });
      viewport.dispatchEvent(new Event("resize"));
    }, room);
    await sheet.and(page.locator(".over-keyboard")).waitFor();
    const bounds = await sheet.evaluate((dialog) => {
      const targets = [...dialog.querySelectorAll("textarea, .actions button")].map((control) => {
        const box = control.getBoundingClientRect().toJSON();
        const hit = (x, y) => control.contains(document.elementFromPoint(x, y));
        const hittable = [
          [box.left + 1, box.top + box.height / 2], [box.right - 1, box.top + box.height / 2],
          [box.left + box.width / 2, box.top + 1], [box.left + box.width / 2, box.bottom - 1],
        ].every(([x, y]) => hit(x, y));
        return { ...box, name: control.tagName, hittable };
      });
      return { box: dialog.getBoundingClientRect().toJSON(), targets };
    });
    assert.ok(bounds.box.top >= (room >= 120 ? 23.5 : 0) && bounds.box.bottom <= room + 0.5, `comment sheet fits above the keyboard (${room}px)`);
    assert.equal(bounds.targets.length, 3);
    for (const target of bounds.targets) {
      assert.ok(target.top >= bounds.box.top && target.bottom <= room + 0.5 && target.height >= 44 && target.width >= 44 && target.hittable,
        `${target.name} takes a tap across its target with ${room}px of room`);
    }
    await page.evaluate(() => {
      delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
  }

  try {
    for (let i = 0; i < 100 && !output.includes("?pair="); i++) await delay(100);
    assert.ok(output.includes("?pair="), "demo server started");
    for (const engine of ["chromium", "webkit"]) {
      const pairOutput = spawnSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], { encoding: "utf8" });
      const pair = /Pairing code: (\w{6})/.exec(pairOutput.stdout)?.[1];
      assert.ok(pair, "paired the demo browser");
      browser = await pw[engine].launch();
      const phone = engine === "webkit";
      const context = await browser.newContext({
        serviceWorkers: "block", isMobile: phone, hasTouch: phone, colorScheme: "dark", reducedMotion: "reduce",
        viewport: phone ? { width: 393, height: 852 } : { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(`${origin}/?pair=${pair}`);
      await page.locator(".today.home-v2").waitFor();
      await openPage(page, note);
      await checkInkJourney(page, engine);
      await openPage(page, space);
      if (!phone) await checkSpaceGlyph(page);
      const frame = page.frameLocator(".app-frame");
      const sheet = page.getByRole("dialog", { name: "Comment", exact: true });
      const field = sheet.locator("textarea");
      const button = page.locator(".comment-btn:visible").first();
      const enterPoint = async () => {
        if ((await button.getAttribute("aria-pressed")) !== "true") await button.click();
        await frame.locator("html.pk-commenting").waitFor();
      };
      const cards = await frame.locator("[data-card]").evaluateAll((items) => items.map((card) => card.getAttribute("data-card")));
      assert.ok(cards.length >= 2);
      const first = frame.locator(`[data-card="${cards[0]}"]`);
      const second = frame.locator(`[data-card="${cards[1]}"]`);
      const firstText = `First ${engine} card draft`;
      const secondText = `Second ${engine} card draft`;
      await page.keyboard.press("c");
      await frame.locator("html.pk-commenting").waitFor();
      assert.deepEqual(await page.evaluate(async () => {
        const { store } = await import("/web/state.ts");
        return { tool: store.get().tool, oldFlag: "commenting" in store.get() };
      }), { tool: "point", oldFlag: false }, "space entry uses the one tool field");
      assert.equal(await page.locator("button.comment-btn:visible").count(), 1, "one visible Comment button");
      await frame.locator("body").evaluate((body) => { body.tabIndex = -1; body.focus(); });
      await page.keyboard.press("Escape");
      await frame.locator("html:not(.pk-commenting)").waitFor();
      await waitForAsync(page, async () => (await import("/web/state.ts")).store.get().tool === "read",
        undefined, "Escape to restore the Read tool", 10_000);
      await enterPoint();
      await first.click();
      await sheet.getByRole("button", { name: "Update this", exact: true }).click();
      assert.equal(await field.inputValue(), "Update this");
      await field.fill(firstText);
      if (phone) await page.touchscreen.tap(2, 2);
      else await page.mouse.click(2, 2);
      await sheet.waitFor({ state: "detached" });
      await drafts(page, space, [firstText]);
      // The other browser may have left an applied pin at this card.
      await first.getByRole("button", { name: /^1 comment: Draft, not sent$|^\d+ comments: .*\b1 draft\b/ }).waitFor();
      await enterPoint();
      await first.click();
      assert.equal(await field.inputValue(), firstText);
      await sheet.getByRole("button", { name: "Add to batch", exact: true }).click();
      await enterPoint();
      if (phone) await capture(page, "phone-comment-dock.png");
      await second.click();
      if (phone) {
        await field.press("Enter");
        assert.equal(await field.inputValue(), "\n", "phone Enter inserts a newline");
        await checkKeyboardRoom(page, 340);
      }
      await field.fill(secondText);
      const marker = `data-c1a-reload="${engine}"`;
      const html = join(vault, space);
      writeFileSync(html, readFileSync(html, "utf8").replace("</body>", `<span hidden ${marker}></span></body>`));
      await frame.locator(`[${marker}]`).waitFor({ state: "attached" });
      assert.equal(await field.inputValue(), secondText, "live space update keeps sheet text");
      await field.press("Escape");
      await drafts(page, space, [firstText, secondText]);
      await page.reload();
      await page.locator(".app-view[data-space-cards]").waitFor();
      await enterPoint();
      await second.click();
      assert.equal(await field.inputValue(), secondText, "reload restores the card draft");
      if (phone && shots) {
        await first.click();
        assert.equal(await field.inputValue(), firstText);
        await capture(page, "phone-space-comment.png");
      }
      const route = "**/api/annotations/send";
      await page.route(route, (r) => r.fulfill({ status: 503, json: { error: "Check failed send" } }));
      await sheet.getByRole("button", { name: /^Send 2/ }).click();
      await page.getByText(/Comments were not sent. Your drafts are kept/).last().waitFor();
      await drafts(page, space, [firstText, secondText]);
      await page.getByRole("button", { name: /^Send 2 .*Website Relaunch$/ }).filter({ visible: true }).first().waitFor();
      await page.unroute(route);
      if (!phone && !shots) {
        await page.route(route, () => {});
        await enterPoint();
        await second.click();
        await sheet.getByRole("button", { name: /^Send 2/ }).click();
        await page.getByText(/Your drafts are kept. request timed out/).last().waitFor({ timeout: 20_000 });
        await drafts(page, space, [firstText, secondText]);
        await page.unroute(route);
      }
      await enterPoint();
      await second.click();
      const sentSpace = await nextSpaceRevision(page, 2);
      const [reply] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
        sheet.getByRole("button", { name: /^Send 2/ }).click(),
      ]);
      const sent = await reply.json();
      assert.ok(sent.thread_id);
      assert.deepEqual(new Set(sent.sent.map((n) => n.instruction)), new Set([firstText, secondText]));
      assert.ok(sent.sent.every((n) => n.thread_id === sent.thread_id), "the cards are in one conversation");
      const messages = await page.evaluate(async (thread) => {
        const response = await fetch(`/api/threads/${encodeURIComponent(thread)}`);
        return (await response.json()).messages.filter((message) => message.role === "owner");
      }, sent.thread_id);
      assert.equal(messages.length, 1);
      assert.deepEqual(messages[0].notes, { path: space, count: 2 });

      await page.locator('.comment-btn[aria-pressed="false"]:visible').first().waitFor();
      await sentSpace.waitFor({ state: "attached" });
      await checkDraftRecovery(page, { space, first, second, sheet, field, enterPoint });
      await checkCrossWindowDiscard(browser, context, page, { origin, space, first, firstCard: cards[0], field, enterPoint });

      await checkDesktopComments(browser, context, { origin, space, copyNote, removalNote, firstCard: cards[0], shots });
      await openPage(page, note);
      await page.locator(".page-body .md-block").first().evaluate((block) => {
        const selection = window.getSelection();
        const range = document.createRange();
        const words = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        let text;
        while ((text = words.nextNode()) && text.textContent.trim().length < 2) {}
        if (!text) throw new Error("Expected text in the note");
        range.selectNodeContents(text);
        selection.removeAllRanges();
        selection.addRange(range);
        block.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      });
      await sheet.getByRole("button", { name: "Explain", exact: true }).click();
      assert.equal(await field.inputValue(), "Explain", "selection chip writes into the sheet");
      await field.press("Escape");
      await drafts(page, note, ["Explain"]);
      await page.locator(".pin.draft").first().click();
      const [selectionSend] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
        sheet.getByRole("button", { name: /^Send 1 comment to / }).click(),
      ]);
      assert.equal((await selectionSend.json()).sent[0].instruction, "Explain");
      if (!phone) {
        await waitForAsync(page, async (path) => {
          const { store } = await import("/web/state.ts");
          return store.get().notes.some((item) => item.path === path && item.instruction === "Explain"
            && !["draft", "sent", "working"].includes(item.status));
        }, note, "the Explain comment to finish", 10_000);
        const boxes = () => page.evaluate(() => [".level-seg", "header.page-head .comment-btn", 'header.page-head [aria-label="More"]']
          .map((selector) => document.querySelector(selector).getBoundingClientRect().toJSON()));
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        const resting = await boxes();
        await page.keyboard.press("c");
        await page.locator("header.page-head .tool[data-tool='point'][aria-pressed='true']").waitFor();
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.deepEqual(await boxes(), resting, "header switch, Comment and More keep their boxes");
        await capture(page, "desktop-note-comment.png");
        await page.keyboard.press("a");
        await page.locator(".tool[data-tool='arrow'][aria-pressed='true']").waitFor();
        await page.keyboard.press("e");
        await page.locator(".tool[data-tool='eraser'][aria-pressed='true']").waitFor();
        await page.keyboard.press("p");
        await page.locator(".tool[data-tool='pen'][aria-pressed='true']").waitFor();
        await page.keyboard.press("v");
        await page.locator("header.page-head .comment-btn[aria-pressed='false']").waitFor();
        assert.deepEqual(await boxes(), resting, "leaving mode preserves the header boxes");
      }
      {
        const viewport = page.viewportSize();
        await page.setViewportSize({ width: 594, height: 406 });
        await page.goto(`${origin}/?duo=closed-landscape#/p/${encodeURI(space)}`);
        await frameReady(page);
        await page.locator('#app[data-duo-mode="closed-landscape"][data-duo-rail="none"]').waitFor();
        await enterPoint();
        await first.click();
        if (phone) {
          await field.press("Enter");
          assert.equal(await field.inputValue(), "\n", "sideways Safari Enter inserts a newline");
        }
        await checkKeyboardRoom(page, 166);
        await checkKeyboardRoom(page, 106);
        await field.press("Escape");
        await page.setViewportSize(viewport);
        console.log("✔ sideways keyboard leaves a 44px instruction and two tappable actions");
      }
      await openPage(page, space);
      await enterPoint();
      await first.click();
      const saveRoute = "**/api/annotations";
      const refuseSave = (r) => r.request().method() === "POST" ? r.abort("failed") : r.continue();
      await page.route(saveRoute, refuseSave);
      const recoveryText = `Unacknowledged ${engine} edit`;
      await field.fill(recoveryText);
      await page.reload();
      await page.unroute(saveRoute, refuseSave);
      await page.locator(".app-view[data-space-cards]").waitFor();
      await enterPoint();
      await first.click();
      assert.equal(await field.inputValue(), recoveryText, "reload recovers text before the server acknowledged it");
      await sheet.getByRole("button", { name: "Add to batch", exact: true }).click();
      await drafts(page, space, [recoveryText]);
      await enterPoint();
      await first.click();
      await field.fill("");
      await field.press("Escape");
      const validSpace = readFileSync(spaceFile, "utf8");
      writeFileSync(spaceFile, validSpace.replace("</body>",
        '<section data-card="Budget_2026" data-title="Budget 2026">Budget 2026</section></body>'));
      await frame.locator('[data-card="Budget_2026"]').waitFor();
      await enterPoint();
      const annotationCount = () => page.evaluate(async (path) => {
        const response = await fetch(`/api/annotations?path=${encodeURIComponent(path)}`);
        return (await response.json()).notes.length;
      }, space);
      const beforeInvalid = await annotationCount();
      await frame.locator('[data-card="Budget_2026"]').click();
      const refusal = page.getByText(/This card can’t take a comment/).last();
      await Promise.race([refusal.waitFor(), sheet.waitFor()]);
      assert.equal(await sheet.count(), 0, "invalid card id cannot open a sheet");
      await refusal.waitFor();
      assert.equal(await annotationCount(), beforeInvalid, "invalid card id saves nothing");
      writeFileSync(spaceFile, validSpace);
      if (!phone && !shots) {
        const capPage = "Projects/Website Relaunch/Decisions.md";
        await openPage(page, capPage);
        await page.evaluate(async (path) => {
          const headers = { "Content-Type": "application/json", "X-Peers": "1" };
          for (let n = 51; n >= 1; n--) {
            const r = await fetch("/api/annotations", {
              method: "POST", headers, body: JSON.stringify({
                path, client_key: `c1a-cap-draft-${n}`, tool: "select",
                anchor: { lines: [n, n] }, instruction: `Cap check ${n}`,
              }),
            });
            if (!r.ok) throw new Error(`Draft ${n} was refused`);
          }
          await (await import("/web/state.ts")).loadNotes();
        }, capPage);
        const limit = page.getByRole("button", { name: "Send 50 of 51 comments to Website Relaunch" });
        assert.equal(await limit.textContent(), "Send 50");
        const [batch] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
          limit.click(),
        ]);
        const keys = batch.request().postDataJSON().keys;
        assert.deepEqual(keys, Array.from({ length: 50 }, (_, i) => `c1a-cap-draft-${i + 1}`));
        await page.getByText("Sent 50 comments to Website Relaunch. 1 more waits.", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Send 1 comment to Website Relaunch" }).waitFor();
        await drafts(page, capPage, ["Cap check 51"]);
        console.log("✔ 51 drafts: the first 50 go in page order and one remains in the tray");
      }
      if (!shots) await checkCommentRemoval(page, (path) => openPage(page, path));
      await openPage(page, space);
      if (!shots) await checkSpaceGlyph(page);
      await enterPoint();
      await first.click();
      await checkLostSendReply(page, space, sheet, field);
      console.log(`✔ ${engine}: one sheet, card reopen, live update, reload, failure, batch, selection chips`);
      await browser.close();
      browser = undefined;
    }
  } finally {
    await browser?.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    rmSync(work, { recursive: true, force: true });
  }
}

const picturePath = "Projects/Website Relaunch/Homepage wireframe.png";
const saves = "**/api/annotations";
const uploads = "**/api/attachments";

async function drawComment(page, instruction) {
  await page.keyboard.press("p");
  await page.waitForFunction(() => {
    const frame = document.querySelector(".page-frame.drawing");
    const image = frame?.querySelector("img.image-target");
    const ink = frame?.querySelector(".ink-layer");
    if (!image?.complete || !image.naturalWidth || !ink) return false;
    const picture = image.getBoundingClientRect();
    const layer = ink.getBoundingClientRect();
    return picture.width > 0 && picture.height > 0
      && layer.left <= picture.left && layer.right >= picture.right
      && layer.top <= picture.top && layer.bottom >= picture.bottom;
  }).catch((cause) => {
    throw new Error("Picture removal check could not draw on a loaded image with a sized ink layer", { cause });
  });
  const body = await page.locator(".page-body").boundingBox();
  const x = body.x + 265;
  const y = body.y + 200;
  await page.mouse.move(x + 40, y);
  await page.mouse.down();
  for (let i = 1; i <= 18; i++) {
    await page.mouse.move(x + 40 * Math.cos(i / 18 * 2 * Math.PI), y + 24 * Math.sin(i / 18 * 2 * Math.PI));
  }
  await page.mouse.up();
  const sheet = page.getByRole("dialog", { name: "Comment", exact: true });
  await sheet.locator("textarea").fill(instruction);
  await sheet.getByRole("button", { name: "Add to batch" }).click();
  await sheet.waitFor({ state: "detached" });
}

async function eraseComment(page) {
  await page.keyboard.press("e");
  const point = await page.locator("svg g.mark path").first().evaluate((path) => {
    const position = path.getPointAtLength(path.getTotalLength() / 3).matrixTransform(path.getScreenCTM());
    return { x: position.x, y: position.y };
  });
  await page.mouse.click(point.x, point.y);
  await page.locator("svg g.mark").first().waitFor({ state: "detached" });
}

async function waitForNotes(page, path, { count, instruction, picture, absent, want = [], seconds = 0 }) {
  const check = await page.evaluateHandle(({ path, count, instruction, picture, absent, want, seconds }) => {
    const started = Date.now();
    let reading = false;
    let matched;
    let error;
    async function read() {
      const { notes } = await (await fetch(`/api/annotations?path=${encodeURIComponent(path)}`, { cache: "no-store" })).json();
      const drafts = notes.filter((note) => note.status === "draft");
      const matching = drafts.some((note) => note.instruction === instruction && (!picture || note.attachment_id));
      const released = !absent || !notes.some((note) => note.client_key === absent);
      if (seconds && !released) throw new Error("Removed draft returned after the upload");
      if ((count === undefined || drafts.length === count) && (instruction === undefined || matching) && released
        && want.every((text) => drafts.some((note) => note.instruction === text)) && Date.now() >= started + seconds * 1_000) matched = notes;
    }
    return () => {
      if (error) throw error;
      if (!matched && !reading) {
        reading = true;
        void read().catch((err) => { error = err; }).finally(() => { reading = false; });
      }
      return matched;
    };
  }, { path, count, instruction, picture, absent, want, seconds });
  try {
    const result = await page.waitForFunction((poll) => poll(), check, { polling: 120, timeout: 12_000 });
    try { return await result.jsonValue(); } finally { await result.dispose(); }
  } finally { await check.dispose(); }
}

async function holdRoute(page, pattern) {
  const started = page.waitForRequest((request) => request.url().endsWith("/api/attachments") && request.method() === "POST");
  void started.catch(() => {});
  const held = Promise.withResolvers();
  const response = page.waitForResponse((r) => r.url().endsWith("/api/attachments") && r.ok());
  void response.catch(() => {});
  const handle = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await held.promise;
    await route.continue().catch(() => {});
  };
  await page.route(pattern, handle);
  return {
    started,
    release: () => held.resolve(),
    finish: async () => { await response; await page.unroute(pattern, handle); },
    clear: async () => { held.resolve(); await page.unroute(pattern, handle); },
  };
}

async function checkCommentRemoval(page, openPath) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openPath(picturePath);
  for (const action of ["erase", "discard", "undo"]) {
    const held = await holdRoute(page, uploads);
    try {
      const instruction = "Drawing for " + action;
      await drawComment(page, instruction);
      await held.started;
      const [old] = await waitForNotes(page, picturePath, { count: 1, instruction });
      assert.equal(old.attachment_id, null);
      if (action === "erase") await eraseComment(page);
      else {
        await page.evaluate(async () => { void (await import("/web/ui/comments.ts")).discardDrafts(); });
        await page.getByText("Discarded 1 comment", { exact: false }).first().waitFor();
      }
      await waitForNotes(page, picturePath, { count: 0, absent: old.client_key });
      if (action === "undo") {
        await page.getByRole("button", { name: "Undo", exact: true }).last().click();
        const [restored] = await waitForNotes(page, picturePath, { count: 1, instruction, absent: old.client_key });
        assert.deepEqual(restored.anchor, old.anchor);
        assert.deepEqual(restored.ink, old.ink);
      }
      held.release();
      await held.finish();
      const restored = action === "undo";
      await waitForNotes(page, picturePath, {
        count: restored ? 1 : 0, absent: old.client_key,
        instruction: restored ? instruction : undefined, picture: restored, seconds: 5,
      });
      assert.equal(await page.locator("svg g.mark").count(), restored ? 1 : 0);
      if (restored) {
        await page.evaluate(async () => (await import("/web/ui/comments.ts")).discardDrafts());
        await waitForNotes(page, picturePath, { count: 0 });
      }
    } finally {
      await held.clear();
    }
  }

  const heldSave = page.waitForRequest((request) => request.url().endsWith("/api/annotations") && request.method() === "POST");
  void heldSave.catch(() => {});
  const releaseSave = Promise.withResolvers();
  const stoppedSave = Promise.withResolvers();
  const intercept = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await releaseSave.promise;
    try { await route.abort(); } finally { stoppedSave.resolve(); }
  };
  let payload;
  await page.route(saves, intercept);
  try {
    await drawComment(page, "Edit held through reload");
    payload = (await heldSave).postDataJSON();
    await eraseComment(page);
    assert.equal(decodeURI(new URL(page.url()).hash), `#/p/${picturePath}`, "erasing stays on the picture");
  } finally {
    releaseSave.resolve();
    if (payload) await stoppedSave.promise;
    await page.unroute(saves, intercept);
  }
  await page.reload();
  try {
    await page.locator(".page-body img").first().waitFor({ timeout: 15_000 });
  } catch (err) {
    const startup = await page.evaluate(() => ({ route: location.hash, stage: document.documentElement.dataset.peersBootStage }));
    throw new Error(`Image page did not return after reload: ${JSON.stringify(startup)}`, { cause: err });
  }
  const client = await page.evaluateHandle(async () => (await import("/web/state.ts")).store);
  try { await page.waitForFunction((store) => store.get().connection === "live", client); }
  finally { await client.dispose(); }
  const url = new URL("/api/annotations", page.url()).href;
  const delivered = await page.context().request.post(url, { headers: { "X-Peers": "1" }, data: payload });
  assert.equal(delivered.status(), 200);
  const key = (await delivered.json()).client_key;
  await waitForNotes(page, picturePath, { count: 0, absent: key });
  assert.equal(await page.locator("svg g.mark").count(), 0);
  console.log("✔ erase, discard, Undo with a late picture, and removal across reload");
}

function commentSend(page, count) {
  return page.getByRole("button", { name: new RegExp(`^Send ${count} comments? to Website Relaunch$`) })
    .filter({ visible: true }).first();
}

// A successful POST precedes the scripted agent's edit and iframe replacement.
// Wait for the actual revision before the next independent click. Otherwise
// replacing the document can cancel Point's pending native-selection timer.
async function nextSpaceRevision(page, added) {
  const frame = page.frameLocator(".app-frame");
  const previous = await frame.locator("body").evaluate((body) =>
    [...body.childNodes].filter((node) => node.nodeType === Node.COMMENT_NODE && node.data.includes("demo: comment on ")).length);
  return frame.locator(`xpath=//body[count(comment()[contains(., "demo: comment on ")]) >= ${previous + added}]`);
}

async function checkDraftRecovery(page, { space, first, second, sheet, field, enterPoint }) {
  const original = "Draft sent from another window";
  const newer = "Draft sent from another window, with a newer edit";
  await enterPoint();
  await first.click();
  await field.fill(original);
  const notes = await waitForNotes(page, space, { count: 1, instruction: original });
  const originalDraft = notes.find((note) => note.status === "draft" && note.instruction === original);
  const sentElsewhere = await nextSpaceRevision(page, 1);
  const result = await page.evaluate(async ({ path, key }) => {
    const response = await fetch("/api/annotations/send", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({ path, keys: [key], idempotency_key: `c1a-other-window-${key}` }),
    });
    return response.json();
  }, { path: space, key: originalDraft.client_key });
  assert.ok(result.thread_id);
  await field.fill(newer);
  const forked = await waitForNotes(page, space, { count: 1, instruction: newer });
  const next = forked.find((note) => note.status === "draft" && note.instruction === newer);
  assert.deepEqual(next.anchor, originalDraft.anchor);
  assert.notEqual(next.client_key, originalDraft.client_key);
  assert.equal(next.thread_id, undefined, "recovery never sends the new draft");
  assert.equal(forked.find((note) => note.client_key === originalDraft.client_key).thread_id, result.thread_id);
  await sheet.getByText(/Your new text is a separate draft/).waitFor();
  await sheet.getByRole("button", { name: "Add to batch" }).click();
  await commentSend(page, 1).waitFor();
  await sentElsewhere.waitFor({ state: "attached" });
  await enterPoint();
  await second.click();
  const otherText = "Another card can still be sent";
  await field.fill(otherText);
  await sheet.getByRole("button", { name: "Add to batch" }).click();
  const sentBatch = await nextSpaceRevision(page, 2);
  const [sent] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
    commentSend(page, 2).click(),
  ]);
  assert.deepEqual(new Set((await sent.json()).sent.map((note) => note.instruction)), new Set([newer, otherText]));
  await page.locator('.comment-btn[aria-pressed="false"]:visible').first().waitFor();
  await sentBatch.waitFor({ state: "attached" });

  const badText = "Edit temporarily refused by the server";
  const goodText = "A failed entry did not block this comment";
  const badSave = (route) => route.request().method() === "POST" && route.request().postDataJSON().instruction === badText
    ? route.fulfill({ status: 409, json: { error: "Test save conflict" } }) : route.continue();
  await page.route(saves, badSave);
  try {
    await enterPoint();
    await first.click();
    const oldText = "An acknowledged draft with a blocked edit";
    await field.fill(oldText);
    await waitForNotes(page, space, { count: 1, instruction: oldText });
    await field.fill(badText);
    await page.getByText("Unsaved comment. The vault couldn’t save the draft. You can retry or discard it.", { exact: true }).waitFor();
    await sheet.getByRole("button", { name: "Add to batch" }).click();
    await enterPoint();
    await second.click();
    await field.fill(goodText);
    await sheet.getByRole("button", { name: "Add to batch" }).click();
    await page.getByText("Couldn’t save 1 comment", { exact: true }).waitFor();
    const [goodSend] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()),
      commentSend(page, 1).click(),
    ]);
    assert.deepEqual((await goodSend.json()).sent.map((note) => note.instruction), [goodText]);
  } finally {
    await page.unroute(saves, badSave);
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await waitForNotes(page, space, { count: 1, instruction: badText });
  await page.evaluate(async () => (await import("/web/ui/comments.ts")).discardDrafts());
  await waitForNotes(page, space, { count: 0 });

  const offPage = "Projects/Website Relaunch/Overview.md";
  await page.evaluate(async (path) => {
    const { draftScope } = await import("/web/ui/comment-drafts.ts");
    localStorage.setItem(draftScope() + "corrupt-fixture", "{}");
    localStorage.setItem(draftScope() + "off-page-fixture", JSON.stringify({
      draft: { path, client_key: "off-page-fixture", instruction: "Startup retries another page" },
    }));
  }, offPage);
  await page.reload();
  await frameReady(page);
  await page.waitForFunction((path) => !location.hash.includes(encodeURI(path))
    && !Object.keys(localStorage).some((key) => key.endsWith("corrupt-fixture") || key.endsWith("off-page-fixture")), offPage);
  const offPageDraft = (await waitForNotes(page, offPage, { count: 1, instruction: "Startup retries another page" }))
    .find((note) => note.status === "draft" && note.instruction === "Startup retries another page");
  await page.evaluate((id) => fetch("/api/annotations/" + id, { method: "DELETE", headers: { "X-Peers": "1" } }), offPageDraft.annotation_id);
  console.log("✔ sent elsewhere, a failed save, reconnect and off-page startup recovery");
}

function frameReady(page) {
  return page.locator(".app-view[data-space-cards]").waitFor();
}

async function checkCrossWindowDiscard(browser, context, page, { origin, space, first, firstCard, field, enterPoint }) {
  const initial = "Draft waiting in two windows";
  const late = "New text saved after the other window discarded the draft";
  await enterPoint();
  await first.click();
  await field.fill(initial);
  const [old] = (await waitForNotes(page, space, { count: 1, instruction: initial })).filter((note) => note.status === "draft");
  const secondContext = await browser.newContext({
    storageState: { cookies: await context.cookies(), origins: [] },
    serviceWorkers: "block", viewport: { width: 1440, height: 900 },
  });
  const go = Promise.withResolvers();
  const hold = async (route) => {
    if (route.request().method() === "POST" && route.request().postDataJSON().instruction === late) {
      await go.promise;
    }
    await route.continue();
  };
  try {
    const other = await secondContext.newPage();
    await other.goto(`${origin}/#/p/${encodeURI(space)}`);
    await frameReady(other);
    await page.route(saves, hold);
    await Promise.all([
      page.waitForRequest((request) => request.url().endsWith("/api/annotations") && request.method() === "POST" && request.postDataJSON().instruction === late),
      field.fill(late),
    ]);
    await other.evaluate(async () => (await import("/web/ui/comments.ts")).discardDrafts());
    await waitForNotes(other, space, { count: 0, absent: old.client_key });
    go.resolve();
    const visible = await waitForNotes(other, space, { count: 1, instruction: late });
    const draft = visible.find((note) => note.instruction === late);
    assert.notEqual(draft.annotation_id, old.annotation_id);
    assert.deepEqual(draft.anchor, old.anchor);
    assert.equal(draft.thread_id, undefined);
    await commentSend(other, 1).waitFor();
    await other.locator("button.comment-btn:visible").first().click();
    await other.frameLocator(".app-frame").locator(`[data-card="${firstCard}"]`).click();
    assert.equal(await other.locator(".comment-pop textarea").inputValue(), late);
    await other.evaluate(async () => (await import("/web/ui/comments.ts")).discardDrafts());
    await waitForNotes(other, space, { count: 0, absent: old.client_key });
    await field.press("Escape");
  } finally {
    go.resolve();
    await page.unroute(saves, hold);
    await secondContext.close();
  }
  console.log("✔ cross-window late text is a counted draft and can be discarded again");
}

async function checkSelectionCopy(page, sheet) {
  const paragraph = page.locator(".page-body [data-line]").first();
  await paragraph.dblclick({ position: { x: 30, y: 10 } });
  await sheet.waitFor();
  const word = await page.evaluate(() => getSelection().toString());
  assert.match(word, /^\p{L}+$/u, "the note still has a selected word");
  assert.ok((await paragraph.textContent()).includes(word));
  assert.equal(await sheet.evaluate((dialog) => dialog.contains(document.activeElement)), false, "selection sheet leaves focus alone");
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("Tab");
  const field = sheet.locator("textarea");
  assert.equal(await field.evaluate((node) => node === document.activeElement), true, "Tab puts focus in the instruction");
  await page.keyboard.press("ControlOrMeta+v");
  assert.equal(await field.inputValue(), word, "the clipboard contains the note text");
  await field.fill("");
  await field.press("Escape");
  console.log("✔ double click, copy, Tab and paste with a comment sheet open");
}

async function checkDesktopComments(browser, paired, { origin, space, copyNote, removalNote, firstCard, shots }) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce", storageState: { cookies: await paired.cookies(), origins: [] } });
  try {
    const first = await context.newPage();
    first.setDefaultTimeout(10_000);
    await first.goto(`${origin}/#/p/${encodeURI(copyNote)}`);
    await checkSelectionCopy(first, first.getByRole("dialog", { name: "Comment", exact: true }));
    if (shots) return;

    const second = await context.newPage();
    second.setDefaultTimeout(10_000);
    const open = async (page) => {
      await page.goto(`${origin}/#/p/${encodeURI(space)}`);
      await frameReady(page);
    };
    await open(first);
    await open(second);
    await checkTwoEditors(first, second, space, firstCard);
    await second.close();
    await first.goto(`${origin}/#/p/${encodeURI(removalNote)}`);
    await checkRepeatedDiscards(first, removalNote);
    await checkRecoveryPlacement(first, origin, space);
  } finally {
    await context.close();
  }
}

async function seedDraft(page, draft) {
  return page.evaluate(async (draft) => {
    const res = await fetch("/api/annotations", { method: "POST", headers: { "Content-Type": "application/json", "X-Peers": "1" }, body: JSON.stringify(draft) });
    if (!res.ok) throw new Error(`Fixture draft returned ${res.status}`);
    return res.json();
  }, draft);
}

async function checkTwoEditors(first, second, path, card) {
  const base = { path, client_key: `c1a-edit-${Date.now()}`, tool: "select", anchor: { card }, instruction: "Both editors agree" };
  await seedDraft(first, base);
  async function point(page) {
    await waitForAsync(page, async (key) => (await import("/web/state.ts")).store.get().notes.some((n) => n.client_key === key),
      base.client_key, "the shared draft to reach the editor", 10_000);
    await page.keyboard.press("c");
    await page.frameLocator(".app-frame").locator(`[data-card="${card}"]`).click();
    const field = page.locator(".comment-pop textarea");
    assert.equal(await field.inputValue(), base.instruction);
    return field;
  }
  const left = await point(first);
  const right = await point(second);
  const agreed = "Second tab edited while first was idle";
  await right.fill(agreed);
  await first.waitForFunction((text) => document.querySelector(".comment-pop textarea")?.value === text, agreed);

  const local = "First tab typed while its save was held";
  const remote = "Second tab saved its own new text";
  const release = Promise.withResolvers();
  const hold = async (route) => {
    if (route.request().method() === "POST" && route.request().postDataJSON().client_key === base.client_key) await release.promise;
    await route.continue();
  };
  await first.route(saves, hold);
  try {
    await Promise.all([
      first.waitForRequest((request) => request.url().endsWith("/api/annotations") && request.method() === "POST" && request.postDataJSON().instruction === local),
      left.fill(local),
    ]);
    await right.fill(remote);
    await waitForNotes(second, path, { want: [remote] });
    release.resolve();
    const both = await waitForNotes(first, path, { count: 2, want: [local, remote] });
    const original = both.find((n) => n.client_key === base.client_key);
    const recovered = both.find((n) => n.instruction === local);
    assert.equal(original.instruction, remote);
    assert.deepEqual(recovered.anchor, original.anchor);
    assert.equal(recovered.thread_id, undefined);
    await first.locator(".comment-recovered-status:visible").filter({ hasText: /changed elsewhere/ }).waitFor();
    await left.press("Escape");
    await right.press("Escape");
    await first.reload();
    await frameReady(first);
    await first.keyboard.press("c");
    await first.frameLocator(".app-frame").locator(`[data-card="${card}"]`).click();
    const choices = first.getByLabel("Draft at this target");
    await choices.selectOption(recovered.client_key);
    await first.locator(".comment-recovered-status:visible").filter({ hasText: /changed elsewhere/ }).waitFor();
    assert.equal(await left.inputValue(), local);
    await left.press("Escape");
  } finally {
    release.resolve();
    await first.unroute(saves, hold);
  }
  await first.evaluate(async () => (await import("/web/ui/comments.ts")).discardDrafts());
  await waitForNotes(first, path, { count: 0 });
  console.log("✔ two tabs follow a clean sheet, keep both edits after a held save, and reopen the recovery line");

  const sent = await seedDraft(first, { ...base, client_key: `${base.client_key}-sent`, instruction: "Sent from another tab" });
  const launch = await second.evaluate(async (note) => (await fetch("/api/annotations/send", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Peers": "1" },
    body: JSON.stringify({ path: note.path, keys: [note.client_key], idempotency_key: `${note.client_key}-send` }),
  })).json(), sent);
  assert.ok(launch.thread_id);
  const text = "Both retries keep this text once";
  for (const [tab, page] of [["first", first], ["second", second]]) {
    await page.evaluate(async ({ note, tab, text }) => {
      const { draftScope } = await import("/web/ui/comment-drafts.ts");
      localStorage.setItem(draftScope() + `${note.client_key}.${tab}`, JSON.stringify({
        draft: { path: note.path, client_key: note.client_key, tool: note.tool, anchor: note.anchor, instruction: text },
        baseInstruction: note.instruction, annotationId: note.annotation_id,
      }));
    }, { note: sent, tab, text });
  }
  await Promise.all([first, second].map((page) => page.evaluate(async () => (await import("/web/ui/comment-drafts.ts")).flushPageComments(undefined, true))));
  const retried = await waitForNotes(first, path, { count: 1, instruction: text });
  assert.equal(retried.find((n) => n.status === "draft").thread_id, undefined);
  const [reply] = await Promise.all([
    first.waitForResponse((r) => r.url().endsWith("/api/annotations/send") && r.ok()), commentSend(first, 1).click(),
  ]);
  const sentAgain = await reply.json();
  assert.deepEqual(sentAgain.sent.map((n) => n.instruction), [text]);
  const messages = await first.evaluate(async (thread) => (await (await fetch(`/api/threads/${thread}`)).json()).messages.filter((m) => m.role === "owner"), sentAgain.thread_id);
  assert.equal(messages.length, 1);
  await waitForNotes(first, path, { count: 0 });
  console.log("✔ simultaneous recovery keeps one draft and Send makes one owner message");
}

async function checkRepeatedDiscards(page, path) {
  const fixture = page.locator(".page-body .md-block", { hasText: "A quiet page for removal checks." });
  // Let the first navigation finish before counting requests made by the reload.
  await fixture.waitFor();
  const requests = [];
  const track = (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/annotations" && url.searchParams.get("path") === path) requests.push(url.href);
  };
  page.on("request", track);
  async function reload() {
    requests.length = 0;
    await page.reload();
    await fixture.waitFor();
    const client = await page.evaluateHandle(async () => (await import("/web/state.ts")).store);
    try { await page.waitForFunction((store) => store.get().connection === "live", client); }
    finally { await client.dispose(); }
    return requests.length;
  }
  try {
    const baseline = await reload();
    for (let i = 0; i < 30; i++) {
      await page.evaluate(async ({ path, i }) => {
        const journal = await import("/web/ui/comment-drafts.ts");
        const scope = journal.draftScope();
        const draft = { path, client_key: `c1a-removal-${i}`, instruction: `Discard ${i}` };
        const slot = journal.stageCommentDraft(scope, { draft, baseInstruction: "" });
        const fetchOriginal = window.fetch;
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        const offline = i % 2 === 0;
        if (offline) Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
        window.fetch = async (url, options) => {
          if (url === "/api/annotations" && options?.method === "POST") {
            if (offline) throw new TypeError("Failed to fetch");
            started.resolve();
            await release.promise;
          }
          return fetchOriginal(url, options);
        };
        try {
          const write = journal.flushCommentDraft(slot, scope);
          if (offline) await write;
          else await started.promise;
          const remove = journal.removeCommentDraft(draft);
          release.resolve();
          await Promise.all([write, remove]);
        } finally {
          release.resolve();
          window.fetch = fetchOriginal;
          if (offline) delete navigator.onLine;
        }
      }, { path, i });
      await reload();
    }
    const kept = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("peers.comment-draft.")).length);
    assert.equal(kept, 0, "30 completed removals leave no device record");
    const after = await reload();
    assert.equal(after, baseline, "the empty page reads the same number of times after 30 removals");
    await waitForNotes(page, path, { count: 0 });
    console.log(`✔ 30 discards with reloads left ${kept} removal records and ${after} page reads per reload (${baseline} before)`);
  } finally {
    page.off("request", track);
  }
}

async function checkRecoveryPlacement(page, origin, path) {
  const refuse = (route) => route.request().method() === "POST" && route.request().postDataJSON().client_key === "placement-recovery"
    ? route.fulfill({ status: 503, json: { error: "Failed to fetch" } }) : route.continue();
  const show = async (mode, viewport, route, selector, rail, openChat = false) => {
    await page.setViewportSize(viewport);
    await page.goto(`${origin}/?duo=${mode}${rail ? `&duoRail=${rail}` : ""}${route}`);
    if (openChat) {
      await frameReady(page);
      await page.evaluate(async () => (await import("/web/state.ts")).showChat());
    }
    const control = page.locator(selector).filter({ visible: true }).first();
    await control.waitFor();
    await page.evaluate(async (path) => {
      const { draftScope } = await import("/web/ui/comment-drafts.ts");
      const key = draftScope() + "placement-recovery";
      localStorage.setItem(key, JSON.stringify({
        draft: { path, client_key: "placement-recovery", instruction: "Keep my unsaved text" }, error: "Failed to fetch",
      }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, path);
    const summary = page.locator(".comment-recovery summary");
    await summary.getByText("Couldn’t save 1 comment").waitFor();
    const hit = async () => {
      try {
        await page.waitForFunction((selector) => {
          const node = [...document.querySelectorAll(selector)].find((item) => item.getBoundingClientRect().width && getComputedStyle(item).visibility === "visible");
          if (!node) return false;
          node.scrollIntoView({ block: "nearest", inline: "nearest" });
          const box = node.getBoundingClientRect();
          const recovery = document.querySelector(".comment-recovery").getBoundingClientRect();
          const intersects = box.top < recovery.bottom && box.bottom > recovery.top && box.left < recovery.right && box.right > recovery.left;
          return !intersects && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }, selector);
      } catch (err) {
        throw new Error(`${mode} must keep ${selector} reachable with recovery present`, { cause: err });
      }
    };
    await hit();
    await summary.click();
    await page.getByText("The vault couldn’t be reached. Retry when you’re connected.").waitFor();
    await hit();
    await page.evaluate(async () => {
      const { draftScope } = await import("/web/ui/comment-drafts.ts");
      const key = draftScope() + "placement-recovery";
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
  };
  await page.route(saves, refuse);
  try {
    await show("closed-portrait", { width: 466, height: 678 }, "#/", '.tabbar button[aria-label="Files"]', "right");
    await show("closed-landscape", { width: 594, height: 406 }, `#/p/${encodeURI(path)}`, ".bot-pane .conv-current", "none", true);
    await show("open-horizontal", { width: 951, height: 620 }, `#/p/${encodeURI(path)}`, ".bot-pane .composer textarea");
    await show("none", { width: 1440, height: 900 }, "#/", ".task-row");
  } finally {
    await page.unroute(saves, refuse);
  }
  console.log("✔ recovery leaves cover navigation, the chat switcher, the message field, and Home tasks reachable");
}

async function checkLostSendReply(page, path, sheet, field) {
  const instruction = "Comment delivered despite a lost send reply";
  await field.fill(instruction);
  await waitForNotes(page, path, { count: 1, instruction });
  const routeName = "**/api/annotations/send";
  let delivered;
  const dropReply = async (route) => {
    const reply = await route.fetch();
    delivered = await reply.json();
    await route.abort();
  };
  await page.route(routeName, dropReply);
  try {
    await Promise.all([
      page.waitForRequest((request) => request.url().endsWith("/api/annotations/send")),
      sheet.getByRole("button", { name: "Send 1 comment to Website Relaunch" }).click(),
    ]);
    const confirmation = page.locator(".toast").filter({ hasText: "Sent 1 comment to Website Relaunch" }).last();
    await confirmation.waitFor();
    assert.equal(delivered.sent[0].instruction, instruction);
    assert.equal(await page.getByText(/Comments were not sent/).count(), 0);
    const notes = await waitForNotes(page, path, { count: 0 });
    assert.equal(notes.find((note) => note.client_key === delivered.sent[0].client_key).thread_id, delivered.thread_id);
  } finally {
    await page.unroute(routeName, dropReply);
  }
  console.log("✔ a delivered send is confirmed after its response is lost");
}

async function checkSpaceGlyph(page) {
  const glyph = page.locator("header.page-head button.comment-btn > svg");
  await glyph.waitFor();
  assert.equal(await glyph.evaluate((node) => node.getBoundingClientRect().width), 15,
    "the resting space has the original 15px Comment glyph");
}
