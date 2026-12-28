/**
 * Live chat behaviour: streaming work steps in dock and thread without refetching
 * or tearing down settled messages, scroll follow vs detached reading when a reply
 * arrives, conversation/draft/scroll survival across page refresh and lost connection
 * mid-turn, and keeping the page beside chat (and lists across 819/820) steady.
 */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liveStepSummary } from "../../src/vault/runs.ts";
import { fixture, playwright, shot, waitForSteadyLayout } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const deadline = setTimeout(() => { console.error("Chat-live check timed out"); process.exit(1); }, 150_000);
deadline.unref();

const TALL_NOTE = "Projects/Website Relaunch/Live steps note.md";
const TALL_HASH = "#/p/" + TALL_NOTE.split("/").map(encodeURIComponent).join("/");
const TARGET_PATH = "Projects/Website Relaunch";
const STEP = 10_000;

function prepareVault(vault) {
  const paragraphs = Array.from(
    { length: 55 },
    (_, i) => `Paragraph ${i + 1} holds a steady sentence for live chat verification.`,
  );
  writeFileSync(join(vault, TALL_NOTE), `# Live steps note\n\n${paragraphs.join("\n\n")}\n`);
  for (let i = 1; i <= 36; i++) {
    const n = String(i).padStart(2, "0");
    writeFileSync(join(vault, `List place note ${n}.md`), `# List place note ${n}\n\nBody.\n`);
  }
}

async function connectLive(fx, browser, opts) {
  let eventsOk;
  const ready = new Promise((resolve) => { eventsOk = resolve; });
  const conn = await fx.connect(browser, {
    ...opts,
    init: async (p) => {
      p.on("response", (res) => {
        if (new URL(res.url()).pathname === "/api/events" && res.status() === 200) eventsOk();
      });
      await opts?.init?.(p);
    },
  });
  await Promise.race([ready, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE /api/events did not connect")), STEP))]);
  return conn;
}

function watchActivityRefetches(page) {
  const reads = [];
  const onReq = (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && /^\/api\/(?:state|bots|today|threads)$/.test(path)) {
      reads.push(path);
    }
  };
  page.on("request", onReq);
  return (where) => {
    page.off("request", onReq);
    assert.deepEqual(reads, [], `${where}: unexpected refetch during live step updates`);
  };
}

async function snapshotNote(page, selectText) {
  const before = await page.locator(".page-body").evaluate((body, shouldSelect) => {
    const scroll = body.closest(".page-scroll");
    const selection = getSelection();
    if (shouldSelect) {
      document.activeElement?.blur();
      const range = document.createRange();
      const p = body.querySelectorAll("p")[6];
      if (p) {
        range.selectNodeContents(p);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    scroll.scrollTop = 260;
    window.__peersNoteSnap = { body, scroll, anchor: selection.anchorNode, focus: selection.focusNode };
    return { text: selection.toString(), top: scroll.scrollTop, left: scroll.scrollLeft };
  }, selectText);
  assert.ok(before.top > 0, "expected scrolled note");
  if (selectText) assert.ok(before.text.length > 0, "expected active text selection in note");
  return before;
}

async function assertNoteHeld(page, before, where) {
  const after = await page.evaluate((hadSelection) => {
    const snap = window.__peersNoteSnap;
    const current = document.querySelector(".page-body");
    const selection = getSelection();
    return {
      sameBody: current === snap.body,
      sameScroll: current?.closest(".page-scroll") === snap.scroll,
      sameSelection: !hadSelection || (selection.anchorNode === snap.anchor && selection.focusNode === snap.focus),
      text: selection.toString(),
      top: snap.scroll.scrollTop,
      left: snap.scroll.scrollLeft,
    };
  }, Boolean(before.text));
  assert.deepEqual(after, { sameBody: true, sameScroll: true, sameSelection: true, ...before },
    `${where}: note DOM, selection, or scroll changed`);
}

async function assertStepFits(page, textSelector, containerSelector, expectedText, { singleLine }) {
  const handle = await page.waitForFunction(
    ({ sel, expected, containerSel }) => {
      const el = document.querySelector(sel);
      if (!el || !el.isConnected || el.textContent !== expected) return null;
      const row = el.closest(containerSel);
      const style = getComputedStyle(el);
      return {
        length: el.textContent.length,
        clipped: el.clientWidth > 0 && el.scrollWidth > el.clientWidth,
        ellipsis: style.textOverflow,
        overflowX: style.overflowX,
        whiteSpace: style.whiteSpace,
        overflowWrap: style.overflowWrap,
        rowOverflow: row ? row.scrollWidth - row.clientWidth : 0,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      };
    },
    { sel: textSelector, expected: expectedText, containerSel: containerSelector },
    { timeout: STEP },
  );
  const m = await handle.jsonValue();
  assert.equal(m.length, 120, `expected 120-char server-truncated step, got ${m.length}`);
  assert.ok(m.rowOverflow <= 1 && m.pageOverflow <= 1, `long step caused horizontal overflow: ${JSON.stringify(m)}`);
  if (singleLine) {
    assert.ok(
      m.clipped && m.ellipsis === "ellipsis" && m.overflowX === "hidden" && m.whiteSpace === "nowrap",
      `dock step did not truncate to one line: ${JSON.stringify(m)}`,
    );
  } else {
    assert.ok(
      m.overflowWrap === "anywhere" || (m.ellipsis === "ellipsis" && m.overflowX === "hidden"),
      `chat work-label did not contain long step cleanly: ${JSON.stringify(m)}`,
    );
  }
}

async function waitForThreadIdle(page) {
  await page.locator(".bot-pane .work-turn").waitFor({ state: "hidden", timeout: STEP });
}

async function scrollThreadUpByWheel(page) {
  const thread = page.locator(".bot-pane .thread");
  const box = await thread.boundingBox();
  assert.ok(box && box.height > 100, "expected visible chat thread");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, -450);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const dist = await thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    if (dist > 220) break;
  }
  // Wait for smooth/async wheel scrolling to stop moving before capturing the anchor.
  await thread.evaluate(async (el) => {
    let prev = el.scrollTop;
    for (let same = 0, tries = 0; same < 3 && tries < 30; tries++) {
      await new Promise((r) => requestAnimationFrame(r));
      const now = el.scrollTop;
      same = Math.abs(now - prev) < 0.5 ? same + 1 : 0;
      prev = now;
    }
  });
  const dist = await thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  assert.ok(dist > 150, `expected wheel to scroll thread up, distFromBottom=${dist}`);
  await page.locator(".bot-pane .jump-latest:not(.is-hidden)").waitFor({ timeout: STEP });
}

async function readVisibleThreadAnchor(page) {
  return page.locator(".bot-pane .thread").evaluate((thread) => {
    const tr = thread.getBoundingClientRect();
    const msgs = [...thread.querySelectorAll(".thread-body .msg:not(.work-turn)")];
    for (let i = 0; i < msgs.length; i++) {
      const r = msgs[i].getBoundingClientRect();
      if (r.bottom > tr.top + 8 && r.top < tr.bottom - 8) {
        return { index: i, top: r.top - tr.top, scrollTop: thread.scrollTop, count: msgs.length };
      }
    }
    return null;
  });
}

async function waitForMessageCount(page, minCount) {
  await page.waitForFunction(
    (n) => document.querySelectorAll(".bot-pane .thread-body .msg:not(.work-turn)").length >= n,
    minCount,
    { timeout: STEP },
  );
}

async function seedLongThread(fx, bot, title, pairs) {
  fx.engine.delayMs = 0;
  const id = await fx.app.conversations.start(bot, "Earlier question 1: reviewing launch schedule details.", {
    title,
    origin: "chat",
  });
  await fx.engine.idle();
  for (let i = 2; i <= pairs; i++) {
    await fx.app.conversations.post(id, `Earlier question ${i}: confirming deliverables and milestones for section ${i}.`);
    await fx.engine.idle();
  }
  return id;
}

const fx = await fixture({ states: "", prepare: prepareVault });
const browser = await playwright()[engine].launch();

try {
  const bot = fx.app.registry.byPath(TARGET_PATH);
  assert.ok(bot, "target agent missing");

  // ------------------------------------------------------------------ 1. Live steps (desktop + phone)
  for (const form of [
    { name: "desktop", width: 1440, height: 900, touch: false },
    { name: "phone", width: 393, height: 852, touch: true },
  ]) {
    const { page, ctx, errors } = await connectLive(fx, browser, {
      width: form.width,
      height: form.height,
      hasTouch: form.touch,
      isMobile: form.touch,
      reducedMotion: "reduce",
      hash: TALL_HASH,
    });
    try {
      await page.locator(".page-body p").nth(10).waitFor({ timeout: STEP });
      if (!form.touch) {
        // Ensure companion pane starts closed so the floating dock is visible.
        const closeBtn = page.locator('.bot-head [aria-label="Close companion"]:visible');
        if (await closeBtn.count()) await closeBtn.click();
      }
      const dock = page.locator(form.touch ? ".dock.is-floating .field" : ".companion-dock");
      await dock.locator(".dock-text").waitFor({ timeout: STEP });

      fx.engine.delayMs = 5_000;
      const runTitle = `Live steps ${form.name}`;
      // thread.updated refreshes the agent list once when a run starts. Wait
      // for that read before measuring the subsequent bot.activity events.
      const [, id] = await Promise.all([
        page.waitForResponse(async r => new URL(r.url()).pathname === "/api/state"
          && (await r.json()).bots.some(b => b.id === bot.def.id && b.state === "working"), { timeout: STEP }),
        fx.app.conversations.start(bot, "Show live steps in dock and chat", {
          title: runTitle,
          origin: "chat",
        }),
      ]);

      await dock.locator(".dock-dot.working").waitFor({ timeout: STEP });
      await dock.locator(".dock-text").filter({ hasText: /Searching files|Reading notes/ }).waitFor({ timeout: STEP });

      const noteSnap = await snapshotNote(page, !form.touch);
      const checkDockReads = watchActivityRefetches(page);
      const longDockStep = liveStepSummary({ kind: "file_search", query: "W".repeat(160) });
      assert.ok(longDockStep.endsWith("…"), "server should truncate long step with ellipsis");
      fx.engine.live.set(id, longDockStep);
      await assertStepFits(
        page,
        form.touch ? ".dock.is-floating .field .dock-text" : ".companion-dock .dock-text",
        form.touch ? ".field" : ".companion-dock",
        longDockStep,
        { singleLine: true },
      );
      await assertNoteHeld(page, noteSnap, `${form.name} dock live step`);
      checkDockReads(`${form.name} dock`);

      // Open chat and switch to the active working conversation.
      await dock.click();
      await page.locator(".bot-head .conv-current").waitFor({ timeout: STEP });
      await page.locator(".bot-head .conv-current").click();
      const row = page.locator(".conv-row", { hasText: runTitle });
      await row.locator(".conv-meta .shimmer-text.working").waitFor({ timeout: STEP });
      await row.locator(".conv-open").click();

      const liveLabel = page.locator(".work-turn .work-line .work-label.shimmer-text.working");
      await liveLabel.waitFor({ timeout: STEP });

      // Expand the live-work disclosure to inspect live step rows.
      const workLine = page.locator(".work-turn .work-line");
      await page.waitForFunction(
        () => document.querySelector(".work-turn .work-line")?.getAttribute("aria-disabled") === "false",
        null,
        { timeout: STEP },
      );
      await workLine.click();
      await page.locator(".work-detail .work-steps .work-step").first().waitFor({ timeout: STEP });
      assert.equal(await workLine.getAttribute("aria-expanded"), "true");

      // Tag settled messages, push another long step, verify DOM stability and ellipsis.
      const chatNoteSnap = await snapshotNote(page, !form.touch);
      await page.evaluate(() => {
        let i = 0;
        for (const el of document.querySelectorAll(".thread-body .msg:not(.work-turn)")) {
          el.__peersStable = ++i;
        }
      });
      const checkChatReads = watchActivityRefetches(page);
      const longChatStep = liveStepSummary({ kind: "web_search", query: "M".repeat(160) });
      fx.engine.live.set(id, longChatStep);
      await assertStepFits(
        page,
        ".work-turn .work-line .work-label.shimmer-text.working",
        ".work-line",
        longChatStep,
        { singleLine: false },
      );

      const stable = await page.evaluate(() => {
        const msgs = [...document.querySelectorAll(".thread-body .msg:not(.work-turn)")];
        return msgs.length > 0 && msgs.every((el, idx) => el.__peersStable === idx + 1);
      });
      assert.equal(stable, true, `${form.name}: settled message DOM nodes changed during live step`);
      await assertNoteHeld(page, chatNoteSnap, `${form.name} open chat live step`);
      checkChatReads(`${form.name} open chat`);

      // Wait for the turn to complete and verify working indicators clear.
      await waitForThreadIdle(page);
      await page.locator('.bot-head [aria-label="Close chat"], .bot-head [aria-label="Close companion"]').first().click();
      await dock.locator(".dock-text").waitFor({ timeout: STEP });
      assert.equal(await dock.locator(".dock-dot.working").count(), 0, `${form.name}: dock kept working dot after finish`);
      assert.equal(fx.app.conversations.view(id).activity, undefined, "server activity did not clear");
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · live steps in dock and chat (${form.name})`);
    } catch (err) {
      await shot(page, `chat-live-steps-${form.name}-${engine}`).catch(() => {});
      throw err;
    } finally {
      fx.engine.delayMs = 0;
      await fx.engine.idle();
      await ctx.close();
    }
  }

  // ------------------------------------------------------------------ 2. Scroll follow vs detached reading
  {
    const pairs = 12;
    const scrollThreadId = await seedLongThread(fx, bot, "Long scroll conversation", pairs);

    const { page, ctx, errors } = await connectLive(fx, browser, {
      width: 1440,
      height: 900,
      reducedMotion: "reduce",
      hash: `#/chat/${encodeURIComponent(bot.def.id)}/${encodeURIComponent(scrollThreadId)}`,
    });
    try {
      const thread = page.locator(".bot-pane .thread");
      await waitForMessageCount(page, pairs * 2);
      await page.waitForFunction(() => {
        const el = document.querySelector(".bot-pane .thread");
        return Boolean(el && el.scrollHeight - el.clientHeight > 250);
      }, null, { timeout: STEP });
      // Ensure we start pinned at the bottom in follow mode.
      const atBottomDist = await thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(atBottomDist <= 4, `expected thread to open at bottom, dist=${atBottomDist}`);
      assert.equal(await page.locator(".bot-pane .jump-latest.is-hidden").count(), 1, "jump-latest should be hidden at bottom");

      // A reply arriving while at the bottom must follow to the new bottom.
      fx.engine.delayMs = 200;
      const countBeforeFollow = await page.locator(".bot-pane .thread-body .msg:not(.work-turn)").count();
      await fx.app.conversations.post(scrollThreadId, "Follow at bottom check");
      await waitForMessageCount(page, countBeforeFollow + 2);
      await waitForThreadIdle(page);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const afterFollowDist = await thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(afterFollowDist <= 4, `expected thread to follow reply at bottom, dist=${afterFollowDist}`);
      assert.equal(await page.locator(".bot-pane .jump-latest.is-hidden").count(), 1, "jump-latest should stay hidden in follow mode");

      // Scroll up with the wheel: reader's place must not move when a reply arrives.
      await scrollThreadUpByWheel(page);
      const anchorBefore = await readVisibleThreadAnchor(page);
      assert.ok(anchorBefore, "expected a visible anchor message while scrolled up");

      const countBeforeDetached = anchorBefore.count;
      await fx.app.conversations.post(scrollThreadId, "Reply arriving while reader scrolled up");
      await waitForMessageCount(page, countBeforeDetached + 2);
      await waitForThreadIdle(page);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const afterDetached = await thread.evaluate((el, idx) => {
        const tr = el.getBoundingClientRect();
        const msg = el.querySelectorAll(".thread-body .msg:not(.work-turn)")[idx];
        return {
          scrollTop: el.scrollTop,
          top: msg ? msg.getBoundingClientRect().top - tr.top : null,
        };
      }, anchorBefore.index);
      assert.ok(
        Math.abs(afterDetached.scrollTop - anchorBefore.scrollTop) <= 2,
        `scrolled-up place moved: ${anchorBefore.scrollTop} -> ${afterDetached.scrollTop}`,
      );
      assert.ok(
        afterDetached.top !== null && Math.abs(afterDetached.top - anchorBefore.top) <= 2,
        `anchor message moved: ${anchorBefore.top} -> ${afterDetached.top}`,
      );
      await page.locator(".bot-pane .jump-latest.has-new:not(.is-hidden)").waitFor({ timeout: STEP });

      // Clicking Jump to latest returns to bottom and clears the pill.
      await page.locator(".bot-pane .jump-latest").click();
      await page.locator(".bot-pane .jump-latest.is-hidden").waitFor({ state: "attached", timeout: STEP });
      const jumpedDist = await thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(jumpedDist <= 4, `jump-latest did not scroll to bottom, dist=${jumpedDist}`);
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · reply follows at bottom and preserves place when scrolled up`);
    } catch (err) {
      await shot(page, `chat-live-scroll-${engine}`).catch(() => {});
      throw err;
    } finally {
      fx.engine.delayMs = 0;
      await fx.engine.idle();
      await ctx.close();
    }
  }

  // ------------------------------------------------------------------ 3. Refresh & lost connection mid-turn
  {
    const survivalPairs = 10;
    const survivalThreadId = await seedLongThread(fx, bot, "Survival mid-turn thread", survivalPairs);

    const { page, ctx, errors } = await connectLive(fx, browser, {
      width: 1440,
      height: 900,
      reducedMotion: "reduce",
      hash: TALL_HASH,
    });
    try {
      await page.locator(".page-body p").nth(10).waitFor({ timeout: STEP });
      // Open chat if closed, then switch to the seeded conversation.
      const composer = page.locator(".bot-pane .composer textarea");
      if (!(await composer.isVisible())) {
        await page.locator(".companion-dock").click();
        await composer.waitFor({ timeout: STEP });
      }
      await page.locator(".bot-head .conv-current").click();
      await page.locator(".conv-row", { hasText: "Survival mid-turn thread" }).locator(".conv-open").click();
      await waitForMessageCount(page, survivalPairs * 2);

      // Scroll both the note and the chat thread away from their edges.
      await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = 200; });
      await scrollThreadUpByWheel(page);
      const savedThreadTop = await page.locator(".bot-pane .thread").evaluate((el) => el.scrollTop);
      const countBeforeTurn = await page.locator(".bot-pane .thread-body .msg:not(.work-turn)").count();

      // Start a genuinely slow turn so refresh and connection drop happen while working.
      fx.engine.delayMs = 6_000;
      await fx.app.conversations.post(survivalThreadId, "Keep working during refresh and disconnect");
      await page.locator(".bot-pane .work-turn").waitFor({ timeout: STEP });

      const draft = "Draft that must survive refresh and disconnect";
      await composer.fill(draft);
      await composer.evaluate((el) => { el.focus(); el.setSelectionRange(10, 10); });

      const readState = () => composer.evaluate((el) => ({
        title: document.querySelector(".bot-head .conv-title")?.textContent?.trim(),
        draft: el.value,
        caret: [el.selectionStart, el.selectionEnd],
        focused: document.activeElement === el,
        pageScroll: document.querySelector(".page-scroll")?.scrollTop,
        threadScroll: document.querySelector(".bot-pane .thread")?.scrollTop,
        working: Boolean(document.querySelector(".bot-pane .work-turn")),
      }));
      const before = await readState();
      assert.equal(before.title, "Survival mid-turn thread");
      assert.equal(before.draft, draft);
      assert.deepEqual(before.caret, [10, 10]);
      assert.equal(before.pageScroll, 200);
      assert.equal(before.working, true);

      // 3a. Live file.changed refresh while turn is running.
      const liveMarker = "Live edit written while the agent is working.";
      appendFileSync(join(fx.vault, TALL_NOTE), `\n${liveMarker}\n`);
      fx.app.scan();
      await page.locator(".page-scroll").getByText(liveMarker, { exact: true }).waitFor({ timeout: STEP });
      const afterFile = await readState();
      assert.equal(afterFile.title, before.title, "file.changed switched conversation");
      assert.equal(afterFile.draft, draft, "file.changed dropped draft");
      assert.deepEqual(afterFile.caret, [10, 10], "file.changed moved caret");
      assert.equal(afterFile.focused, true, "file.changed stole composer focus");
      assert.equal(afterFile.pageScroll, 200, "file.changed moved page scroll");
      assert.ok(Math.abs(afterFile.threadScroll - savedThreadTop) <= 2,
        `file.changed moved thread scroll: ${savedThreadTop} -> ${afterFile.threadScroll}`);
      assert.equal(afterFile.working, true, "file.changed hid running turn");

      // 3b. Lost connection while turn is running -> offline banner -> reconnect -> reply lands.
      await page.route("**/api/events*", (route) => route.fulfill({ status: 503, body: "" }));
      for (const entry of [...fx.server.sse]) entry.close();
      await page.locator(".conn-banner").waitFor({ timeout: STEP });

      const duringOffline = await readState();
      assert.equal(duringOffline.title, before.title, "disconnect switched conversation");
      assert.equal(duringOffline.draft, draft, "disconnect dropped draft");
      assert.deepEqual(duringOffline.caret, [10, 10], "disconnect moved caret");
      assert.equal(duringOffline.pageScroll, 200, "disconnect moved page scroll");
      assert.ok(Math.abs(duringOffline.threadScroll - savedThreadTop) <= 2,
        `disconnect moved thread scroll: ${savedThreadTop} -> ${duringOffline.threadScroll}`);

      await page.unroute("**/api/events*");
      const reconnected = page.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/events" && res.status() === 200,
        { timeout: STEP },
      );
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await reconnected;
      await page.locator(".conn-banner").waitFor({ state: "hidden", timeout: STEP });

      // The working turn finishes and the reply lands without losing draft or scroll place.
      await waitForMessageCount(page, countBeforeTurn + 2);
      await waitForThreadIdle(page);
      const afterReconnect = await readState();
      assert.equal(afterReconnect.title, before.title, "reconnect switched conversation");
      assert.equal(afterReconnect.draft, draft, "reconnect dropped draft");
      assert.equal(afterReconnect.pageScroll, 200, "reconnect moved page scroll");
      assert.ok(Math.abs(afterReconnect.threadScroll - savedThreadTop) <= 2,
        `reconnect moved thread scroll: ${savedThreadTop} -> ${afterReconnect.threadScroll}`);

      // 3c. Explicit More -> Reload while another turn is running.
      fx.engine.delayMs = 3_500;
      await fx.app.conversations.post(survivalThreadId, "Keep working during explicit Reload");
      await page.locator(".bot-pane .work-turn").waitFor({ timeout: STEP });
      const reloadMarker = "Reload marker written before clicking Reload.";
      appendFileSync(join(fx.vault, TALL_NOTE), `\n${reloadMarker}\n`);
      await page.locator('.page-head [aria-label="More"]').click();
      await page.locator('.menu[role="menu"]').getByRole("menuitem", { name: "Reload", exact: true }).click();
      await page.locator(".page-scroll").getByText(reloadMarker, { exact: true }).waitFor({ timeout: STEP });
      const afterReload = await readState();
      assert.equal(afterReload.title, before.title, "Reload switched conversation");
      assert.equal(afterReload.draft, draft, "Reload dropped draft");
      assert.equal(afterReload.pageScroll, 200, "Reload moved page scroll");
      assert.ok(Math.abs(afterReload.threadScroll - savedThreadTop) <= 2,
        `Reload moved thread scroll: ${savedThreadTop} -> ${afterReload.threadScroll}`);
      assert.equal(afterReload.working, true, "Reload hid running turn");

      await waitForThreadIdle(page);
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · conversation, draft and scroll survive refresh and lost connection mid-turn`);
    } catch (err) {
      await shot(page, `chat-live-survival-${engine}`).catch(() => {});
      throw err;
    } finally {
      fx.engine.delayMs = 0;
      await fx.engine.idle();
      await ctx.close();
    }
  }

  // ------------------------------------------------------------------ 4. Opening/closing chat & breakpoint list scroll
  {
    // 4a. Tablet drawer (1000x850): opening and closing chat never moves or narrows the page beside it.
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1000,
      height: 850,
      hasTouch: true,
      reducedMotion: "reduce",
      hash: TALL_HASH,
    });
    try {
      await page.locator(".page-body p").nth(10).waitFor({ timeout: STEP });
      await page.locator(".companion-dock").waitFor({ timeout: STEP });
      await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = 260; });

      const measure = () => page.evaluate(() => {
        const pane = document.querySelector(".page-pane").getBoundingClientRect();
        const sc = document.querySelector(".page-scroll");
        const scRect = sc.getBoundingClientRect();
        const p = [...document.querySelectorAll(".page-body p")].find((el) => el.getBoundingClientRect().bottom > scRect.top + 8);
        const pr = p?.getBoundingClientRect();
        return {
          pane: [pane.x, pane.y, pane.width, pane.height],
          scrollTop: sc.scrollTop,
          text: p?.textContent ?? "",
          pTop: pr?.top ?? 0,
          pLeft: pr?.left ?? 0,
        };
      });
      const before = await measure();
      await page.locator(".companion-dock").click();
      await page.locator(".bot-pane .composer textarea").waitFor({ timeout: STEP });
      await waitForSteadyLayout(page, ".bot-pane");
      const open = await measure();
      for (let i = 0; i < 4; i++) {
        assert.ok(Math.abs(open.pane[i] - before.pane[i]) <= 1, `tablet chat open moved .page-pane[${i}]: ${before.pane[i]} -> ${open.pane[i]}`);
      }
      assert.equal(open.text, before.text, "tablet chat open changed visible paragraph");
      assert.ok(Math.abs(open.pTop - before.pTop) <= 1, `tablet chat open moved paragraph vertically: ${before.pTop} -> ${open.pTop}`);
      assert.ok(Math.abs(open.pLeft - before.pLeft) <= 1, `tablet chat open moved paragraph horizontally: ${before.pLeft} -> ${open.pLeft}`);

      await page.keyboard.press("Escape");
      await page.locator(".companion-dock").waitFor({ timeout: STEP });
      await waitForSteadyLayout(page, ".companion-dock");
      const closed = await measure();
      for (let i = 0; i < 4; i++) {
        assert.ok(Math.abs(closed.pane[i] - before.pane[i]) <= 1, `tablet chat close moved .page-pane[${i}]`);
      }
      assert.ok(Math.abs(closed.scrollTop - before.scrollTop) <= 1, `tablet chat close changed scrollTop: ${before.scrollTop} -> ${closed.scrollTop}`);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }

    // 4b. Desktop (1440x900): closing/reopening companion preserves reading anchor and pane geometry.
    {
      const { page, ctx, errors } = await fx.connect(browser, {
        width: 1440,
        height: 900,
        reducedMotion: "reduce",
        hash: TALL_HASH,
      });
      try {
        await page.locator(".page-body p").nth(10).waitFor({ timeout: STEP });
        const closeBtn = page.locator('.bot-head [aria-label="Close companion"]:visible');
        if (await closeBtn.count()) {
          await closeBtn.click();
          await page.locator(".companion-dock").waitFor({ timeout: STEP });
        }
        await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = 300; });
        const anchor = () => page.evaluate(() => {
          const pane = document.querySelector(".page-pane").getBoundingClientRect();
          const sc = document.querySelector(".page-scroll");
          const scRect = sc.getBoundingClientRect();
          const p = [...document.querySelectorAll(".page-body p")].find((el) => el.getBoundingClientRect().bottom > scRect.top + 8);
          return {
            paneWidth: pane.width,
            text: p?.textContent ?? "",
            offset: p ? p.getBoundingClientRect().top - scRect.top : 0,
            scrollTop: sc.scrollTop,
          };
        });
        const before = await anchor();
        await page.locator(".companion-dock").click();
        await page.locator(".bot-pane .composer textarea").waitFor({ timeout: STEP });
        await waitForSteadyLayout(page, ".bot-pane");
        const whileOpen = await anchor();
        assert.equal(whileOpen.text, before.text, "desktop chat open lost the reader's paragraph");

        await page.locator('.bot-head [aria-label="Close companion"]').click();
        await page.locator(".companion-dock").waitFor({ timeout: STEP });
        await waitForSteadyLayout(page, ".companion-dock");
        const afterClose = await anchor();
        assert.ok(Math.abs(afterClose.paneWidth - before.paneWidth) <= 1, "desktop .page-pane width did not restore");
        assert.equal(afterClose.text, before.text, "desktop chat close lost the reader's paragraph");
        assert.ok(Math.abs(afterClose.offset - before.offset) <= 4,
          `desktop reading anchor shifted: ${before.offset} -> ${afterClose.offset}`);
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    }

    // 4c. Phone (393x852): opening/closing chat sheet preserves note scroll.
    {
      const { page, ctx, errors } = await fx.connect(browser, {
        width: 393,
        height: 852,
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
        hash: TALL_HASH,
      });
      try {
        await page.locator(".page-body p").nth(10).waitFor({ timeout: STEP });
        await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = 280; });
        await page.locator(".dock .field:visible").click();
        await page.locator(".bot-pane .composer textarea").waitFor({ timeout: STEP });
        await page.locator('.bot-head [aria-label="Close chat"]').click();
        await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen !== "chat", null, { timeout: STEP });
        const scrollTop = await page.locator(".page-scroll").evaluate((el) => el.scrollTop);
        assert.ok(Math.abs(scrollTop - 280) <= 2, `phone chat close changed note scrollTop: 280 -> ${scrollTop}`);
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    }

    // 4d. Files list scroll position survives crossing the 819/820 layout breakpoint.
    {
      const { page, ctx, errors } = await fx.connect(browser, {
        width: 1000,
        height: 800,
        reducedMotion: "reduce",
      });
      try {
        await page.locator(".app-rail .ar-toggle").click();
        await page.locator(".app-rail").getByRole("tab", { name: "Files" }).click();
        const list = page.locator(".tree-scroll");
        await list.waitFor({ timeout: STEP });
        await page.waitForFunction(
          () => {
            const el = document.querySelector(".tree-scroll");
            return Boolean(el && el.scrollHeight - el.clientHeight > 420);
          },
          null,
          { timeout: STEP },
        );
        await list.evaluate(async (el) => {
          el.scrollTop = 400;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        });
        assert.equal(await list.evaluate((el) => el.scrollTop), 400);

        await page.setViewportSize({ width: 819, height: 800 });
        await page.locator('.tabbar [data-tab="files"]').click();
        await page.locator('#app[data-tab="files"] .tree-pane:not(.app-rail) .tree-scroll').waitFor({ timeout: STEP });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.equal(await list.evaluate((el) => el.scrollTop), 400, "Files scroll lost crossing 1000 -> 819");

        await page.setViewportSize({ width: 820, height: 800 });
        await page.locator(".app-rail .tree-scroll").waitFor({ state: "attached", timeout: STEP });
        await page.locator(".app-rail .ar-toggle").click();
        await page.locator(".app-rail").getByRole("tab", { name: "Files" }).click();
        await list.waitFor({ timeout: STEP });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.equal(await list.evaluate((el) => el.scrollTop), 400, "Files scroll lost crossing 819 -> 820");
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    }
    console.log(`  ✔ ${engine} · opening/closing chat keeps page steady and list place survives 819/820 resize`);
  }

  // ------------------------------------------------------------------ 5. A live update during a click
  {
    const { page, ctx, errors } = await connectLive(fx, browser, { width: 1440, height: 900, hash: TALL_HASH });
    try {
      await page.locator(".page-body [data-line]").first().waitFor({ timeout: STEP });
      await page.locator(".companion-dock").click();
      const chip = page.locator(".bot-pane .model-chip");
      await chip.waitFor({ timeout: STEP });
      await waitForSteadyLayout(page, ".bot-pane .model-chip");
      /** Press, let an update redraw the page, then release. */
      const slowClick = async (target) => {
        const box = await target.boundingBox();
        assert.ok(box);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        const update = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/state", { timeout: STEP });
        fx.app.bus.publish("bots.changed", {});
        await (await update).finished();
        await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
        await page.mouse.up();
      };
      await slowClick(chip);
      await page.locator(".model-pop").waitFor({ timeout: 2_000 });
      await page.keyboard.press("Escape");

      const tab = (name) => page.locator(".app-rail").getByRole("tab", { name, exact: true });
      await tab("Files").click();
      await page.waitForFunction((el) => el.getAttribute("aria-selected") === "false", await tab("Team").elementHandle(), { timeout: STEP });
      await slowClick(tab("Team"));
      await page.waitForFunction((el) => el.getAttribute("aria-selected") === "true", await tab("Team").elementHandle(), { timeout: 2_000 });
      assert.deepEqual(errors, []);
    } catch (err) {
      await shot(page, `chat-live-click-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
    console.log(`  ✔ ${engine} · an update between press and release keeps the click`);
  }
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
