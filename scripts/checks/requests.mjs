/**
 * Approval and question cards in chat, Review (#/needs), sidebar request cards,
 * and across folded Book and L-Mode postures: double-press / slide / rest guards,
 * fixed action positions, external answers / expiry, dismissal guard, and fold bounds.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot, waitForSteadyLayout } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const deadline = setTimeout(() => { console.error("Requests check timed out"); process.exit(1); }, 150_000);
deadline.unref();

const STEP = 10_000;
const STATES = "Projects/Website Relaunch=asks;Areas/Health=asks;Projects/Q1 Tax Filing=waiting;Areas/Finances=replied";
const NOTE_HASH = "#/p/Areas/Health/Weekly%20review.md";
const NOTE_LINK = "Open the budget note";

function installFoldEnv(initial) {
  return (page) => page.addInitScript((start) => {
    let env = start;
    window.__setFoldEnv = (next) => { env = next; };
    Object.defineProperty(navigator, "standalone", { configurable: true, get: () => true });
    Object.defineProperty(navigator, "devicePosture", {
      configurable: true,
      value: {
        get type() { return env.segments ? "folded" : "continuous"; },
        addEventListener() {},
        removeEventListener() {},
      },
    });
    Object.defineProperty(window, "viewport", {
      configurable: true,
      value: { get segments() { return env.segments; } },
    });
    Object.defineProperty(screen, "orientation", {
      configurable: true,
      value: {
        get angle() { return env.angle ?? 0; },
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const computed = window.getComputedStyle;
    window.getComputedStyle = function (el, ...rest) {
      const cs = computed.call(this, el, ...rest);
      if (!el?.style?.cssText.includes("safe-area-inset")) return cs;
      return new Proxy(cs, {
        get(target, key) {
          if (key === "paddingRight") return `${env.right ?? 0}px`;
          if (key === "paddingBottom") return `${env.bottom ?? 0}px`;
          if (key === "paddingTop" || key === "paddingLeft") return "0px";
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
  }, initial);
}

/** Allow time for a send that must not come. */
const lateSend = (page) => page.waitForTimeout(300);

function recordMessagePosts(page) {
  const posts = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(new URL(req.url()).pathname)) {
      posts.push(req.postDataJSON());
    }
  });
  return posts;
}

async function waitForEvents(page) {
  await page.waitForResponse(
    (res) => new URL(res.url()).pathname === "/api/events" && res.status() === 200,
    { timeout: STEP },
  ).catch(() => {});
}

async function assert44Targets(locator, label) {
  const count = await locator.count();
  assert.ok(count > 0, `${label}: expected buttons`);
  for (let i = 0; i < count; i++) {
    const btn = locator.nth(i);
    await btn.scrollIntoViewIfNeeded();
    const box = await btn.boundingBox();
    assert.ok(box && box.width >= 43.9 && box.height >= 43.9,
      `${label}[${i}]: expected >=44x44 target, got ${JSON.stringify(box)}`);
  }
}

const browser = await playwright()[engine].launch();

try {
  // ------------------------------------------------------------------ 1. Chat question card guards & external answer
  {
    const fx = await fixture({ states: STATES });
    const asks = fx.app.conversations.openAsks();
    const websiteAsk = asks.find((a) => a.bot_id.includes("website-relaunch"));
    const healthAsk = asks.find((a) => a.bot_id.includes("health"));
    assert.ok(websiteAsk && healthAsk, "expected two open asks in fixture");

    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1440,
      height: 900,
      reducedMotion: "reduce",
      hash: `#/chat/${encodeURIComponent(websiteAsk.bot_id)}/${encodeURIComponent(websiteAsk.thread_id)}`,
    });
    try {
      const posts = recordMessagePosts(page);
      const card = page.locator(".bot-pane .room-chat-question");
      await card.waitFor({ timeout: STEP });
      const choices = card.locator('[data-ask-choice="1"]');
      assert.equal(await choices.count(), 2, "chat question card should show primary and refusing actions");
      await page.waitForFunction(() => !document.querySelector(".bot-pane .thread.choices-resting"), null, { timeout: STEP });

      // Primary and refusing action positions remain fixed across a live refresh.
      const measureChoices = () => choices.evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent?.trim(), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
        }),
      );
      const beforeBoxes = await measureChoices();
      const todayRefresh = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/today", { timeout: STEP });
      fx.app.bus.publish("today.changed", {});
      await todayRefresh;
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.deepEqual(await measureChoices(), beforeBoxes, "chat primary and refusing actions moved across live refresh");

      // A sliding press off the button never sends an answer.
      const firstBox = await choices.first().boundingBox();
      assert.ok(firstBox);
      await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height + 70);
      await page.mouse.up();
      await lateSend(page);
      assert.equal(posts.length, 0, "sliding off a chat question button should send nothing");
      assert.equal(fx.app.conversations.openAsks().length, 2);

      // A rapid double/multi-press across both buttons never sends two answers.
      let releasePost;
      const heldPost = new Promise((r) => { releasePost = r; });
      await page.route("**/api/bots/*/messages", async (route) => {
        await heldPost;
        await route.continue();
      }, { times: 1 });
      const secondBox = await choices.nth(1).boundingBox();
      assert.ok(secondBox);
      const postDone = page.waitForResponse("**/api/bots/*/messages", { timeout: STEP });
      try {
        for (let i = 0; i < 3; i++) {
          await page.mouse.click(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
        }
        await page.mouse.click(secondBox.x + secondBox.width / 2, secondBox.y + secondBox.height / 2);
      } finally {
        releasePost();
      }
      assert.equal((await postDone).status(), 200);
      await choices.first().waitFor({ state: "detached", timeout: STEP });
      assert.equal(posts.length, 1, `rapid multi-press sent ${posts.length} answers instead of 1`);
      assert.equal(posts[0].ask_message_id, websiteAsk.message_id);
      assert.equal(posts[0].thread_id, websiteAsk.thread_id);
      assert.equal(fx.app.conversations.openAsks().length, 1);

      // A request answered on another device updates the open chat card and blocks a second dispatch.
      await page.evaluate(
        (h) => { location.hash = h; },
        `#/chat/${encodeURIComponent(healthAsk.bot_id)}/${encodeURIComponent(healthAsk.thread_id)}`,
      );
      await card.waitFor({ timeout: STEP });
      await page.waitForFunction(() => !document.querySelector(".bot-pane .thread.choices-resting"), null, { timeout: STEP });

      // Simulate the request expiring / being answered on another device before this client's click arrives.
      let engineDispatches = 0;
      const origSend = fx.engine.send.bind(fx.engine);
      fx.engine.send = async (...args) => { engineDispatches++; return origSend(...args); };

      // Sever SSE briefly so the card is still displayed when another device answers.
      const otherUser = fx.app.createUser("Jo", "member");
      await page.route("**/api/events*", (r) => r.fulfill({ status: 503, body: "" }));
      for (const entry of [...fx.server.sse]) entry.close();
      await fx.app.send({
        botId: healthAsk.bot_id,
        threadId: healthAsk.thread_id,
        text: healthAsk.answers[1],
        askMessageId: healthAsk.message_id,
        clientKey: "other-device-chat",
        actor: otherUser,
      });
      await fx.engine.idle();
      assert.equal(engineDispatches, 1, "other device answer should dispatch once");

      // Now this client clicks the stale card: server rejects (409), toast reports Already answered,
      // the thread refreshes to show the other device's answer, and the engine never dispatches twice.
      const staleRes = page.waitForResponse("**/api/bots/*/messages", { timeout: STEP });
      await choices.first().click();
      assert.equal((await staleRes).status(), 409, "stale answer on an already-answered request must return 409");
      await choices.first().waitFor({ state: "detached", timeout: STEP });
      await page.locator(".toast").getByText(/Already answered/i).first().waitFor({ timeout: STEP });
      await page.locator(".bot-pane .thread").getByText(healthAsk.answers[1], { exact: false }).first().waitFor({ timeout: STEP });
      assert.equal(engineDispatches, 1, "stale click must not dispatch a second answer on the engine");
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · chat question card (fixed actions, slide/double-press guard, answered elsewhere)`);
    } catch (err) {
      await shot(page, `requests-chat-${engine}`).catch(() => {});
      throw err;
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await ctx.close();
      await fx.close();
    }
  }

  // ------------------------------------------------------------------ 2. Review (#/needs) & Updates (#/needs/updates)
  {
    const fx = await fixture({ states: STATES });
    // Add one failed run so Review exercises asks + approval (waiting) + failure.
    const kitchen = fx.app.registry.byPath("Projects/Kitchen Renovation");
    const { thread_id: failThread } = await fx.app.send({ botId: kitchen.def.id, text: "Check kitchen quote." });
    await fx.engine.idle();
    fx.engine.failNext = "Demo failure for review check.";
    await fx.app.send({ botId: kitchen.def.id, threadId: failThread, text: "Run kitchen quote again." });
    await fx.engine.idle();

    const today = fx.app.today(fx.app.primaryOwnerId).needs_you;
    assert.equal(today.asks.length, 2, "expected 2 asks");
    assert.equal(today.waiting.length, 1, "expected 1 waiting approval");
    assert.equal(today.replies.length, 1, "expected 1 unread reply");
    const [firstAsk, secondAsk] = today.asks;
    const reply = today.replies[0];

    let releaseFirstCtx, releaseSecondCtx;
    const firstCtxGate = new Promise((r) => { releaseFirstCtx = r; });
    const secondCtxGate = new Promise((r) => { releaseSecondCtx = r; });
    let failSecondCtx = true;

    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1440,
      height: 900,
      reducedMotion: "reduce",
      hash: "#/needs",
      init: async (p) => {
        await p.route(/\/api\/state(?:\?|$)/, async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: { ...await res.json(), t3: { available: true } } });
        });
        await p.route(`**/api/threads/${firstAsk.thread_id}`, async (route) => {
          await firstCtxGate;
          await route.continue();
        }, { times: 1 });
        await p.route(`**/api/threads/${secondAsk.thread_id}`, async (route) => {
          await secondCtxGate;
          if (failSecondCtx) return route.fulfill({ status: 500, json: { error: "Simulated context failure" } });
          return route.continue();
        });
      },
    });
    try {
      const posts = recordMessagePosts(page);
      const screen = page.locator(".needs-screen");
      const firstChoice = screen.locator(".needs-choice").first();
      const nextBtn = screen.locator(".needs-next");
      const prevBtn = screen.locator(".needs-prev");

      const frameBoxes = () => screen.evaluate((el) =>
        [".needs-head", ".needs-nav", ".needs-foot"].map((sel) => {
          const r = el.querySelector(sel).getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom) };
        }),
      );
      const anchors = ([head, nav, foot]) => [head, nav, { x: foot.x, w: foot.w, b: foot.b }];

      // Skeleton loads while keeping head/nav/foot anchored.
      await screen.locator(".needs-context .skeleton").waitFor({ timeout: STEP });
      await firstChoice.waitFor({ timeout: STEP });
      const beforeFrame = await frameBoxes();
      releaseFirstCtx();
      await screen.locator(".needs-context .bot-text").first().waitFor({ timeout: STEP });
      assert.deepEqual(await frameBoxes(), beforeFrame, "context arrival shifted Review head/nav/foot");
      await page.locator(".needs-screen:not(.choices-resting) .needs-choice").first().waitFor({ timeout: STEP });

      // Press begun on Leave pending (Next) then clicking a choice is rejected.
      await page.evaluate(() => {
        const nav = document.querySelector(".needs-next");
        const choice = document.querySelector(".needs-choice");
        const init = { bubbles: true, pointerType: "mouse", button: 0, isPrimary: true };
        nav.dispatchEvent(new PointerEvent("pointerdown", init));
        nav.dispatchEvent(new PointerEvent("pointerup", init));
        choice.click();
      });
      await lateSend(page);
      assert.equal(posts.length, 0, "Review choice accepted a click whose press began on Leave pending");

      // Slide off choice sends nothing.
      const choiceBox = await firstChoice.boundingBox();
      assert.ok(choiceBox);
      await page.mouse.move(choiceBox.x + choiceBox.width / 2, choiceBox.y + choiceBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(choiceBox.x + choiceBox.width / 2, choiceBox.y - 60);
      await page.mouse.up();
      await lateSend(page);
      assert.equal(posts.length, 0, "sliding off a Review choice sent an answer");

      // Rapid multi-press (keyboard + clicks while first POST is held) sends only one answer.
      let releaseSend;
      const sendGate = new Promise((r) => { releaseSend = r; });
      await page.route("**/api/bots/*/messages", async (route) => {
        await sendGate;
        await route.continue();
      }, { times: 1 });
      try {
        await page.keyboard.press("1");
        for (let i = 0; i < 3; i++) {
          await page.mouse.click(choiceBox.x + choiceBox.width / 2, choiceBox.y + choiceBox.height / 2);
        }
      } finally {
        releaseSend();
      }
      await screen.getByText(`Sent: ${firstAsk.answers[0]}`, { exact: true }).waitFor({ timeout: STEP });
      assert.equal(posts.length, 1, `Review multi-press sent ${posts.length} answers`);
      assert.equal(posts[0].ask_message_id, firstAsk.message_id);
      assert.deepEqual(anchors(await frameBoxes()), anchors(beforeFrame), "answering shifted Review anchors");
      assert.ok(await nextBtn.evaluate((el) => el === document.activeElement), "focus should move to Next after answering");

      // Step to item 2: immediate 500ms rest blocks clicks and repeating keys.
      await page.evaluate(() => {
        window.__realNow = Date.now;
        Date.now = () => 1_000_000;
      });
      await page.keyboard.press("j");
      assert.ok((await screen.locator(".needs-place").innerText()).startsWith("2 of "), "expected item 2");
      await page.evaluate(() => { Date.now = () => 1_000_499; });
      const secondChoiceBox = await firstChoice.boundingBox();
      assert.ok(secondChoiceBox);
      await page.mouse.click(secondChoiceBox.x + secondChoiceBox.width / 2, secondChoiceBox.y + secondChoiceBox.height / 2);
      await page.keyboard.press("1");
      await firstChoice.dispatchEvent("keydown", { key: "1", repeat: true, bubbles: true });
      await lateSend(page);
      assert.equal(posts.length, 1, "Review choice fired during 500ms rest or repeat key");
      await page.evaluate(() => { Date.now = window.__realNow; });

      // Context failure + Try again keep head/nav/foot anchored.
      releaseSecondCtx();
      await screen.getByText("Could not load the conversation.").waitFor({ timeout: STEP });
      assert.deepEqual(await frameBoxes(), beforeFrame, "context failure shifted Review anchors");
      failSecondCtx = false;
      await screen.getByRole("button", { name: "Try again" }).click();
      await screen.locator(".needs-context .bot-text").first().waitFor({ timeout: STEP });
      assert.deepEqual(await frameBoxes(), beforeFrame, "context retry shifted Review anchors");

      // External answer on another device settles item 2 in place without jumping away.
      const otherUser = fx.app.createUser("Jo", "member");
      await fx.app.send({
        botId: secondAsk.bot_id,
        threadId: secondAsk.thread_id,
        text: secondAsk.answers[1],
        askMessageId: secondAsk.message_id,
        clientKey: "other-device-review",
        actor: otherUser,
      });
      await fx.engine.idle();
      await screen.getByText("Already answered", { exact: true }).waitFor({ timeout: STEP });
      assert.ok((await screen.locator(".needs-place").innerText()).startsWith("2 of "), "external answer jumped off slot 2");

      // Step to item 3 (waiting approval in T3) and verify approval card stays anchored.
      await nextBtn.click();
      await screen.getByText(/Waiting in T3/i).first().waitFor({ timeout: STEP });
      assert.deepEqual(anchors(await frameBoxes()), anchors(beforeFrame), "approval item shifted Review anchors");

      // Step to finish and verify Previous/k returns from the end screen.
      while ((await nextBtn.innerText()) !== "Finish") await nextBtn.click();
      await nextBtn.click();
      await screen.getByText("Review finished", { exact: true }).waitFor({ timeout: STEP });
      await prevBtn.click();
      assert.equal(await screen.getByText("Review finished").count(), 0, "Previous should return from Review finished");

      // Updates (#/needs/updates): a newer reply on the displayed unread thread shows
      // "There is a newer reply" and leaves the thread unread until opened.
      await page.evaluate(() => { location.hash = "#/needs/updates"; });
      await screen.locator(".needs-read").waitFor({ timeout: STEP });
      const topReply = fx.app.today(fx.app.primaryOwnerId).needs_you.replies[0];
      assert.ok(topReply, "expected an unread reply in Updates");
      fx.clock.advance(5_000);
      await fx.app.conversations.post(topReply.thread_id, "Follow up for a newer reply in updates.", { markRead: false });
      await fx.engine.idle();
      await screen.getByText("There is a newer reply", { exact: true }).waitFor({ timeout: STEP });
      assert.equal(fx.app.requireThread(topReply.thread_id).unread, true, "newer reply must stay unread until opened");
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · Review cards (multi-press/rest/anchors, context retry, external answer, approval, newer reply)`);
    } catch (err) {
      await shot(page, `requests-review-${engine}`).catch(() => {});
      throw err;
    } finally {
      releaseFirstCtx?.();
      releaseSecondCtx?.();
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await ctx.close();
      await fx.close();
    }
  }

  // ------------------------------------------------------------------ 3. Sidebar .request-card popover & dismissal guard
  {
    const fx = await fixture({
      states: "Projects/Website Relaunch=asks",
      prepare: (vault) => {
        const noteFile = join(vault, "Areas", "Health", "Weekly review.md");
        writeFileSync(noteFile, `[${NOTE_LINK}](../Finances/Budget%202026.md)\n\n${readFileSync(noteFile, "utf8")}`);
      },
    });
    const [ask] = fx.app.conversations.openAsks();
    assert.ok(ask, "expected open ask for sidebar card");

    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1440,
      height: 900,
      reducedMotion: "reduce",
      hash: NOTE_HASH,
      init: (p) => p.addInitScript(() => localStorage.setItem("peers.treeMode", "floating")),
    });
    try {
      await page.locator(".page-body .md-block").first().waitFor({ timeout: STEP });
      const posts = recordMessagePosts(page);
      const trigger = page.locator(`.app-rail [data-request-anchor="face:${ask.bot_id}"][aria-haspopup="dialog"]`);
      await trigger.waitFor({ timeout: STEP });
      const card = page.locator(".request-card");

      // Open via keyboard, check 320px box, 44x44 targets, Tab cycle, Escape focus restore.
      await trigger.focus();
      await page.keyboard.press("Enter");
      await card.waitFor({ timeout: STEP });
      const cardBox = await card.boundingBox();
      assert.ok(cardBox && Math.round(cardBox.width) === 320, `expected 320px sidebar request card, got ${JSON.stringify(cardBox)}`);
      await assert44Targets(card.locator("button"), "sidebar request card");
      await page.keyboard.press("Tab");
      assert.ok(await card.evaluate((el) => el.contains(document.activeElement)), "Tab should move focus into sidebar request card");
      await page.keyboard.press("Escape");
      await card.waitFor({ state: "detached", timeout: STEP });
      assert.ok(await trigger.evaluate((el) => document.activeElement === el), "Escape should return focus to sidebar trigger");

      // Rapid double/triple click on the asking face never sends an answer.
      const trigBox = await trigger.boundingBox();
      assert.ok(trigBox);
      await page.mouse.click(trigBox.x + trigBox.width / 2, trigBox.y + trigBox.height / 2, { clickCount: 3 });
      await lateSend(page);
      assert.equal(posts.length, 0, "triple-clicking sidebar face should never send an answer");
      if (await card.count()) {
        await page.keyboard.press("Escape");
        await card.waitFor({ state: "detached", timeout: STEP });
      }

      // Dismissal guard: clicking a note link outside the open card closes it without navigating,
      // and a follow-up click inside the 500ms dismissal window at the same point is also swallowed.
      await trigger.click();
      await card.waitFor({ timeout: STEP });
      const noteLink = page.getByRole("link", { name: NOTE_LINK });
      const linkBox = await noteLink.boundingBox();
      assert.ok(linkBox);
      const lx = linkBox.x + linkBox.width / 2;
      const ly = linkBox.y + linkBox.height / 2;
      await page.mouse.click(lx, ly);
      await card.waitFor({ state: "detached", timeout: STEP });
      assert.equal(new URL(page.url()).hash, NOTE_HASH, "dismissing request card leaked click to underlying note link");
      // Immediate second click inside the 500ms dismissal guard window must also be swallowed.
      await page.mouse.click(lx, ly);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.equal(new URL(page.url()).hash, NOTE_HASH, "second click inside 500ms dismissal guard leaked to note link");

      // After the 500ms dismissal guard expires, clicking the note link navigates normally.
      await page.waitForTimeout(560);
      await page.mouse.click(lx, ly);
      await page.waitForFunction((h) => location.hash !== h, NOTE_HASH, { timeout: STEP });

      // Navigate back, open sidebar card, and expire the question (superseded by a new turn without answering it).
      await page.evaluate((h) => { location.hash = h; }, NOTE_HASH);
      await trigger.waitFor({ timeout: STEP });
      await trigger.click();
      await card.waitFor({ timeout: STEP });
      await fx.app.send({ botId: ask.bot_id, threadId: ask.thread_id, text: "Moving on without answering the expired ask." });
      await fx.engine.idle();
      await card.getByText(/Question no longer available|Already answered/i).waitFor({ timeout: STEP });
      assert.equal(posts.length, 0, "sidebar dismissal/expiry check sent an unwanted POST");
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · sidebar request card (targets, triple-click, dismissal guard, external answer)`);
    } catch (err) {
      await shot(page, `requests-sidebar-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
      await fx.close();
    }
  }

  // ------------------------------------------------------------------ 4. Cards on both sides of Book & L-Mode folds + fold handoff
  {
    const fx = await fixture({ states: STATES });
    const websiteAsk = fx.app.conversations.openAsks().find((a) => a.bot_id.includes("website-relaunch"));
    assert.ok(websiteAsk, "expected Website Relaunch ask");

    // 4a. Folded Book (951x620: left 0..464, hinge 464..487, right 487..951)
    {
      const bookEnv = {
        angle: 90,
        segments: [
          { left: 0, top: 0, width: 464, height: 620 },
          { left: 487, top: 0, width: 464, height: 620 },
        ],
      };
      const { page, ctx, errors } = await fx.connect(browser, {
        width: 951,
        height: 620,
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
        init: async (p) => {
          await p.addInitScript(() => localStorage.setItem("peers.treeMode", "floating"));
          await installFoldEnv(bookEnv)(p);
        },
      });
      try {
        await page.locator('#app[data-duo-mode="folded-book"]').waitFor({ state: "attached", timeout: STEP });
        await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });

        // Left side: Home question card stays strictly left of the hinge (x <= 464).
        const homeCard = page.locator(".rooms-home .room-question").first();
        const homeCardBox = await homeCard.boundingBox();
        assert.ok(homeCardBox && homeCardBox.x + homeCardBox.width <= 464.5,
          `Book left Home question card crossed hinge: ${JSON.stringify(homeCardBox)}`);
        await assert44Targets(page.locator(".rooms-home .room-choice"), "Book Home choices");

        // Right side: open chat on Website Relaunch's ask thread and verify chat question card stays strictly right of the hinge (x >= 487).
        await page.evaluate(
          (h) => { location.hash = h; },
          `#/chat/${encodeURIComponent(websiteAsk.bot_id)}/${encodeURIComponent(websiteAsk.thread_id)}`,
        );
        const rightCard = page.locator(".bot-pane .room-chat-question");
        await rightCard.waitFor({ timeout: STEP });
        const rightBox = await rightCard.boundingBox();
        assert.ok(rightBox && rightBox.x >= 486.5 && rightBox.x + rightBox.width <= 951.5,
          `Book right chat question card crossed hinge: ${JSON.stringify(rightBox)}`);
        await assert44Targets(rightCard.locator('[data-ask-choice="1"]'), "Book right chat choices");

        // Left side: Review (#/needs) stays strictly left of the hinge.
        await page.evaluate(() => { location.hash = "#/needs"; });
        const needsScreen = page.locator(".needs-screen");
        await needsScreen.locator(".needs-choice").first().waitFor({ timeout: STEP });
        const needsBox = await needsScreen.boundingBox();
        assert.ok(needsBox && needsBox.x + needsBox.width <= 464.5,
          `Book Review card crossed hinge: ${JSON.stringify(needsBox)}`);
        await assert44Targets(needsScreen.locator(".needs-choice, .needs-next"), "Book Review targets");

        // Left side: Sidebar .request-card popover on a note stays strictly left of the hinge.
        await page.evaluate((h) => { location.hash = h; }, NOTE_HASH);
        await page.locator(".page-body .md-block").first().waitFor({ timeout: STEP });
        const face = page.locator(`.app-rail [data-request-anchor="face:${websiteAsk.bot_id}"][aria-haspopup="dialog"]`);
        await face.waitFor({ timeout: STEP });
        await face.tap();
        const pop = page.locator(".request-card");
        await pop.waitFor({ timeout: STEP });
        const popBox = await pop.boundingBox();
        assert.ok(popBox && popBox.x + popBox.width <= 464.5,
          `Book sidebar request card crossed hinge: ${JSON.stringify(popBox)}`);
        assert.deepEqual(errors, []);
      } catch (err) {
        await shot(page, `requests-book-${engine}`).catch(() => {});
        throw err;
      } finally {
        await ctx.close();
      }
    }

    // 4b. Folded L-Mode (669x867: top 0..424, hinge 424..444, bottom 444..867)
    {
      const lEnv = {
        angle: 0,
        segments: [
          { left: 0, top: 0, width: 669, height: 424 },
          { left: 0, top: 444, width: 669, height: 423 },
        ],
      };
      const { page, ctx, errors } = await fx.connect(browser, {
        width: 669,
        height: 867,
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
        hash: "#/needs",
        init: installFoldEnv(lEnv),
      });
      try {
        await page.locator('#app[data-duo-mode="folded-l"]').waitFor({ state: "attached", timeout: STEP });
        const needsScreen = page.locator(".needs-screen");
        await needsScreen.locator(".needs-choice").first().waitFor({ timeout: STEP });
        const topBox = await needsScreen.boundingBox();
        assert.ok(topBox && topBox.y + topBox.height <= 424.5,
          `L-Mode top Review card crossed horizontal hinge: ${JSON.stringify(topBox)}`);

        // Bottom side: chat pane, thread scroller, and visible question card stay strictly below the horizontal hinge (y >= 444).
        await page.evaluate(
          (h) => { location.hash = h; },
          `#/chat/${encodeURIComponent(websiteAsk.bot_id)}/${encodeURIComponent(websiteAsk.thread_id)}`,
        );
        const bottomCard = page.locator(".bot-pane .room-chat-question");
        await bottomCard.waitFor({ timeout: STEP });
        const bottomMetrics = await page.evaluate(() => {
          const pane = document.querySelector(".bot-pane").getBoundingClientRect();
          const thread = document.querySelector(".bot-pane .thread").getBoundingClientRect();
          const card = document.querySelector(".bot-pane .room-chat-question").getBoundingClientRect();
          return {
            paneTop: pane.top,
            paneBottom: pane.bottom,
            threadTop: thread.top,
            threadBottom: thread.bottom,
            visibleCardTop: Math.max(card.top, thread.top),
            visibleCardBottom: Math.min(card.bottom, thread.bottom),
          };
        });
        assert.ok(
          bottomMetrics.paneTop >= 443.5 && bottomMetrics.paneBottom <= 867.5
            && bottomMetrics.threadTop >= 443.5 && bottomMetrics.threadBottom <= 867.5
            && bottomMetrics.visibleCardTop >= 443.5 && bottomMetrics.visibleCardBottom <= 867.5,
          `L-Mode bottom chat question card crossed horizontal hinge: ${JSON.stringify(bottomMetrics)}`,
        );
        await assert44Targets(bottomCard.locator('[data-ask-choice="1"]'), "L-Mode bottom chat choices");
        assert.deepEqual(errors, []);
      } catch (err) {
        await shot(page, `requests-lmode-${engine}`).catch(() => {});
        throw err;
      } finally {
        await ctx.close();
      }
    }

    // 4c. Fold transition focus handoff: open-horizontal with .request-card open -> closed-portrait cover.
    {
      const openHoriz = { angle: 90, right: 0, bottom: 0 };
      const closedCover = { angle: 0, right: 84, bottom: 34 };
      const { page, ctx, errors } = await fx.connect(browser, {
        width: 951,
        height: 620,
        hasTouch: true,
        isMobile: true,
        reducedMotion: "reduce",
        hash: NOTE_HASH,
        init: async (p) => {
          await p.addInitScript(() => localStorage.setItem("peers.treeMode", "floating"));
          await installFoldEnv(openHoriz)(p);
        },
      });
      try {
        await page.locator('#app[data-duo-mode="open-horizontal"]').waitFor({ state: "attached", timeout: STEP });
        await page.locator(".page-body .md-block").first().waitFor({ timeout: STEP });
        const face = page.locator(`.app-rail [data-request-anchor="face:${websiteAsk.bot_id}"][aria-haspopup="dialog"]`);
        await face.waitFor({ timeout: STEP });
        await face.focus();
        await page.keyboard.press("Enter");
        await page.locator(".request-card").waitFor({ timeout: STEP });
        await page.keyboard.press("Tab");
        assert.ok(await page.locator(".request-card").evaluate((el) => el.contains(document.activeElement)), "focus starts inside request card");

        await page.evaluate((env) => window.__setFoldEnv(env), closedCover);
        await page.setViewportSize({ width: 466, height: 678 });
        await page.locator('#app[data-duo-mode="closed-portrait"][data-duo-rail="right"]').waitFor({ state: "attached", timeout: STEP });
        await page.locator(".request-card").waitFor({ state: "detached", timeout: STEP });
        await page.waitForFunction(
          () => document.activeElement?.matches('.duo-rail-nav button[aria-label="Team"]'),
          null,
          { timeout: STEP },
        );
        assert.deepEqual(errors, []);
      } finally {
        await ctx.close();
      }
    }

    await fx.close();
    console.log(`  ✔ ${engine} · cards on both sides of Book & L-Mode folds + fold focus handoff`);
  }
} finally {
  await browser.close();
  clearTimeout(deadline);
}
