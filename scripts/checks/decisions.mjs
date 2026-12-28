/** Decision journeys against a private, disposable scripted vault. Never contacts T3. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, installPosture, plan, playwright, shot, source, waitForSteadyLayout } from "./fixture.mjs";
import { T3Refusal } from "../../src/vault/t3/client.ts";

const browserName = process.env.CHECK_BROWSER ?? "chromium";
const browser = await playwright()[browserName].launch();
const home = (p) => p.locator(".rooms-home");
const title = (p) => home(p).locator(".home-title");
const answer = (p) => home(p).getByRole("button", { name: "Propose Tue 9 Mar", exact: true });
async function journey(label, run, opts) {
  const fx = await fixture(opts);
  const connections = [];
  const connect = async (args) => {
    const connection = await fx.connect(browser, args);
    connections.push(connection);
    await home(connection.page).waitFor({ timeout: 12_000 });
    return connection.page;
  };
  try {
    await run(fx, connect);
    for (const connection of connections) assert.deepEqual(connection.errors, []);
    console.log("  ✔ " + browserName + " · " + label);
  } catch (err) {
    console.error("  ✖ " + label);
    for (const { page } of connections) await shot(page, "failed-decision-" + browserName).catch(() => {});
    throw err;
  } finally {
    // The final Home refresh can still be reading a routed /api/state response.
    // Closing its context first disposes the response underneath the handler.
    try {
      await Promise.all(connections.map(({ page }) => page.unrouteAll({ behavior: "wait" })));
    } finally {
      for (const { ctx } of connections) await ctx.close();
      await fx.close();
    }
  }
}

try {
  await journey("exact excerpt, Back to the question, one send and an independent later edit", async (fx, connect) => {
    const page = await connect();
    assert.equal(await title(page).innerText(), "1 decision");
    const posts = [];
    page.on("request", (r) => { if (/\/messages$/.test(r.url()) && r.method() === "POST") posts.push(r.postDataJSON()); });
    const original = readFileSync(join(fx.vault, plan), "utf8");
    await shot(page, "decision-" + browserName);
    await home(page).getByRole("button", { name: "See 2 sources" }).click();
    const email = home(page).locator(".room-source").filter({ hasText: "March 11" });
    await email.waitFor({ timeout: 5000 });
    await shot(page, "sources-" + browserName);
    await email.click();
    await page.locator(".page-body").getByText(/still on track/).first().waitFor({ timeout: 8000 });
    assert.ok(decodeURIComponent(new URL(page.url()).hash).endsWith(source));
    await page.goBack();
    await email.waitFor({ timeout: 7500 });
    await home(page).getByRole("button", { name: "Hide sources" }).click();
    await answer(page).focus();
    await page.keyboard.press("Enter");
    await home(page).locator(".room-receipt").getByText(/No edit confirmed yet/).first().waitFor({ timeout: 8500 });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text, "Propose Tue 9 Mar");
    assert.ok(posts[0].ask_message_id && posts[0].thread_id && posts[0].client_key);
    assert.equal(await title(page).innerText(), "No decisions waiting");
    assert.equal(readFileSync(join(fx.vault, plan), "utf8"), original);
    await shot(page, "sent-" + browserName);
    fx.clock.advance(10_000);
    const changed = original.replace("Maya will finish mobile QA by March 11.", "Maya will check whether March 9 works. March 11 is still the plan.");
    assert.notEqual(original, changed);
    writeFileSync(join(fx.vault, plan), changed);
    fx.app.scan();
    const review = home(page).getByRole("button", { name: "Review change" });
    await review.waitFor({ timeout: 8500 });
    await shot(page, "changed-" + browserName);
    await review.click();
    const dialog = page.locator('.rooms-change[data-state="change"]');
    await dialog.waitFor({ timeout: 8000 });
    assert.match(await dialog.innerText(), /Maya will finish mobile QA/);
    assert.match(await dialog.innerText(), /Maya will check whether/);
    // The watcher guesses from recent activity. This write came from the test editor.
    assert.match(await dialog.locator(".rooms-change-side").last().innerText(), /Author unverified|Changed outside Peers/);
    await shot(page, "comparison-" + browserName);
    await dialog.getByRole("button", { name: /Comment on this change/ }).click();
    await page.getByPlaceholder("Tell Website Relaunch what to change…").waitFor({ timeout: 5500 });
    await page.getByText(/Content locks on March 6\. Maya will check/).last().waitFor({ timeout: 5000 });
    assert.doesNotMatch(await page.locator(".page-meta").innerText(), /by Website Relaunch/i);
    await shot(page, "correction-" + browserName);
    assert.equal(posts.length, 1);
  });

  await journey("stale and unavailable sources never reuse a quotation", async (fx, connect) => {
    const page = await connect({ width: 320, height: 640 });
    const file = join(fx.vault, source);
    writeFileSync(file, "\n" + readFileSync(file, "utf8"));
    await home(page).locator(".room-see").click();
    await home(page).getByText(/Source changed/).waitFor({ timeout: 5000 });
    assert.doesNotMatch(await home(page).innerText(), /still on track/);
    await home(page).locator(".room-see").click();
    const { unlinkSync } = await import("node:fs");
    unlinkSync(file);
    await home(page).locator(".room-see").click();
    await home(page).locator(".room-source-missing").waitFor({ timeout: 5000 });
    assert.doesNotMatch(await home(page).innerText(), /still on track|Maya mobile QA update/);
  });

  await journey("owner and member without T3 keep an unreachable wait separate", async (fx, connect) => {
    const jo = fx.app.createUser("Jo", "member");
    for (const user of [undefined, jo.id]) {
      const page = await connect({ user });
      assert.equal(await title(page).innerText(), "1 decision");
      await home(page).getByRole("button", { name: /Details/ }).click();
      const dialog = page.locator(".room-wait");
      assert.match(await dialog.innerText(), user ? /Waiting on an owner/ : /can’t open T3/);
      assert.equal(await dialog.getByRole("button", { name: "Open in T3" }).count(), 0);
      await page.keyboard.press("Escape");
      assert.equal(await page.locator(".room-wait").count(), 0);
    }
  });

  await journey("only the connected owner can confirm a conversation-specific handoff and it leaves the wait pending", async (fx, connect) => {
    const waiting = () => fx.app.today(fx.app.primaryOwnerId).needs_you.waiting;
    const [original] = waiting();
    const links = [];
    const init = async (page) => {
      await page.route(/\/api\/state(?:\?|$)/, async (route) => {
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...await res.json(), t3: { available: true } } });
      });
      await page.route("**/api/t3/link", async (route) => {
        links.push(route.request().postDataJSON());
        await route.fulfill({ json: { pair_url: "about:blank", thread_url: "about:blank", url: "about:blank" } });
      });
    };
    const jo = fx.app.createUser("Jo", "member");
    const member = await connect({ user: jo.id, init });
    assert.equal(await title(member).innerText(), "1 decision");
    await home(member).getByRole("button", { name: /Details/ }).click();
    assert.match(await member.locator(".room-wait").innerText(), /Waiting on an owner/);
    assert.equal(await member.getByRole("button", { name: "Open in T3" }).count(), 0);

    const page = await connect({ init });
    assert.equal(await title(page).innerText(), "2 decisions");
    const warning = page.locator(".modal").filter({ hasText: /terminal/ });
    const start = async () => {
      await home(page).getByRole("button", { name: /Q1 Tax Filing.*Review/ }).click();
      await page.locator(".room-wait").getByRole("button", { name: "Open in T3" }).click();
      await warning.waitFor({ timeout: 5000 });
    };
    await start();
    await warning.getByRole("button", { name: "Cancel" }).click();
    await start();
    assert.deepEqual(links, []);
    await Promise.all([
      page.waitForResponse("**/api/t3/link", { timeout: 5000 }),
      warning.getByRole("button", { name: "Open T3" }).click(),
    ]);
    assert.deepEqual(links, [{ thread_id: original.thread_id }]);
    assert.deepEqual(waiting(), [original]);
    const hold = fx.engine.hold.bind(fx.engine);
    const replacement = "Review the revised filing request";
    fx.engine.hold = (input) => hold({ ...input, title: replacement });
    fx.clock.advance(1000);
    await fx.app.conversations.hold(fx.app.registry.byPath("Projects/Q1 Tax Filing"), "waiting");
    fx.app.bus.publish("today.changed", {});
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await home(page).getByText(replacement, { exact: false }).first().waitFor({ timeout: 8000 });
    assert.equal(waiting()[0].thread_id, original.thread_id);
    assert.equal(await title(page).innerText(), "2 decisions");
    assert.equal(links.length, 1);
  });

  await journey("the conversation names its question and recipient and keeps a separate typed draft", async (fx, connect) => {
    const page = await connect();
    const posts = [];
    page.on("request", (r) => { if (/\/messages$/.test(r.url()) && r.method() === "POST") posts.push(r.postDataJSON()); });
    await home(page).locator(".room-caption").click();
    const card = page.locator(".bot-pane:visible .room-chat-question");
    await card.waitFor();
    assert.match(await card.locator(".room-question-title").innerText(), /mobile QA/i);
    assert.match(await card.locator(".room-explanation").innerText(), /Maya/);
    assert.match(await card.locator(".room-recipient").innerText(), /Website Relaunch/);
    const draft = page.locator(".bot-pane:visible .composer textarea");
    await draft.fill("These words are a different question");
    await card.getByRole("button", { name: "See 2 sources" }).click();
    await card.locator(".room-source").filter({ hasText: "March 11" }).waitFor();
    await shot(page, "chat-sources-" + browserName);
    await card.getByRole("button", { name: "Hide sources" }).click();
    const choice = card.getByRole("button", { name: "Propose Tue 9 Mar" });
    await choice.focus();
    await page.keyboard.press("Enter");
    await choice.waitFor({ state: "detached" });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].text, "Propose Tue 9 Mar");
    assert.ok(posts[0].ask_message_id && posts[0].thread_id);
    assert.equal(await draft.inputValue(), "These words are a different question");
    assert.equal(fx.app.conversations.openAsks().length, 0);
  });

  await journey("short chat shows the question before its choices, even after a resize", async (_fx, connect) => {
    const segments = [{ left: 0, top: 0, width: 669, height: 424 }, { left: 0, top: 444, width: 669, height: 423 }];
    for (const [name, width, height, env] of [
      ["landscape", 594, 406, {}],
      ["folded", 669, 867, { segments }],
    ]) {
      const page = await connect({ width, height, hasTouch: true, isMobile: true, reducedMotion: "reduce",
        deviceScaleFactor: 2, init: installPosture(env) });
      await home(page).locator(".room-caption").click();
      const selector = ".bot-pane .room-chat-question";
      const card = page.locator(selector);
      await waitForSteadyLayout(page, selector);
      await page.evaluate(() => document.fonts.ready);
      const layout = await card.evaluate(el => {
        const thread = el.closest(".thread");
        const view = thread.getBoundingClientRect();
        const inside = node => {
          const r = node.getBoundingClientRect();
          return r.top >= view.top - 1 && r.bottom <= view.bottom + 1 && r.left >= view.left && r.right <= view.right;
        };
        const buttons = [...el.querySelectorAll("button")];
        return {
          title: inside(el.querySelector(".room-question-title")),
          why: inside(el.querySelector(".room-explanation")),
          recipient: inside(el.querySelector(".room-recipient")),
          visible: buttons.filter(inside).length,
          usable: buttons.every(b => {
            const r = b.getBoundingClientRect();
            return r.height >= 44 && r.width >= 44 && b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
          }),
          trail: !!thread.querySelector(".msg .run-block") && el === el.parentElement.lastElementChild,
        };
      });
      assert.deepEqual(layout, { title: true, why: true, recipient: true, visible: 3, usable: true, trail: true }, name);
      await shot(page, "chat-question-" + name);
      await card.getByRole("button", { name: "See 2 sources" }).click();
      await card.locator(".room-source").first().waitFor();
      const heading = card.locator(".room-question-title");
      await page.waitForFunction(() => {
        const el = document.querySelector(".bot-pane .room-question-title");
        const view = el.closest(".thread");
        const inset = el.getBoundingClientRect().top - view.getBoundingClientRect().top;
        // Wait for the resize caused by the source excerpts before scrolling.
        return view.scrollHeight - view.clientHeight - view.scrollTop > 48 && inset >= 0 && inset <= 20;
      });
      const reading = await heading.evaluate(async el => {
        const thread = el.closest(".thread");
        thread.dispatchEvent(new WheelEvent("wheel", { deltaY: 46 }));
        thread.scrollTop += 46;
        const top = thread.scrollTop;
        thread.style.paddingBottom = "18px";
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { top, after: thread.scrollTop };
      });
      assert.ok(Math.abs(reading.top - reading.after) < 2, "resizing while reading sources must not pull the reader back");
      await card.getByRole("button", { name: "Hide sources" }).click();
      assert.equal(await card.locator(".chat-answers button").count(), 2);
      const contained = await card.locator(".chat-answers button").evaluateAll(buttons => {
        for (const b of buttons) b.querySelector(".room-pick > span").textContent = "W".repeat(40);
        return buttons.every(b => {
          const box = b.getBoundingClientRect();
          const label = b.querySelector(".room-pick > span").getBoundingClientRect();
          return box.top <= label.top && label.bottom <= box.bottom && b.scrollWidth <= b.clientWidth + 1;
        });
      });
      assert.ok(contained, name + " long answers must fit in their buttons");
    }
  });

  await journey("lost acknowledgement is reconciled once by identity", async (fx, connect) => {
    let sends = 0;
    const page = await connect();
    await page.route("**/api/bots/*/messages", async (route) => {
      sends++;
      const sent = await route.fetch();
      assert.equal(sent.status(), 200);
      await route.abort("failed");
    });
    await answer(page).click();
    await home(page).getByText(/Answer sent to Website Relaunch/).first().waitFor({ timeout: 8500 });
    assert.equal(sends, 1);
    assert.equal(fx.app.conversations.openAsks().length, 0);
    await page.reload();
    await home(page).locator(".room-receipt").waitFor({ timeout: 8500 });
    assert.equal(await answer(page).count(), 0);
  });

  await journey("unknown dispatch never creates a second answer", async (fx, connect) => {
    let sends = 0;
    fx.engine.send = async (_id, _choice, options) => {
      sends++;
      options.beforeDispatch();
      throw new Error("simulated disconnect");
    };
    const page = await connect();
    await answer(page).click();
    await home(page).getByRole("button", { name: "Check status" }).waitFor({ timeout: 8500 });
    await home(page).getByRole("button", { name: "Check status" }).click();
    await page.reload();
    await home(page).locator(".room-receipt").waitFor({ timeout: 8500 });
    assert.match(await home(page).innerText(), /Delivery unknown/);
    assert.equal(await answer(page).count(), 0);
    assert.equal(sends, 1);
  });

  await journey("a definite refusal keeps the question open for a deliberate second choice", async (fx, connect) => {
    const original = fx.engine.send.bind(fx.engine);
    let attempts = 0;
    fx.engine.send = async (...args) => {
      if (++attempts > 1) return original(...args);
      args[2].beforeDispatch();
      throw new T3Refusal("No dispatch");
    };
    const page = await connect();
    await answer(page).click();
    await page.getByText(/Answer not sent/).first().waitFor();
    assert.equal(fx.app.conversations.openAsks().length, 1);
    await page.waitForFunction(() => document.querySelector(".room-choice:enabled") && !document.querySelector(".choices-resting"));
    await answer(page).click();
    await home(page).locator(".room-receipt").first().waitFor();
    assert.equal(attempts, 2);
    assert.equal(fx.app.conversations.openAsks().length, 0);
  });

  await journey("two devices answering the same question cannot dispatch twice", async (fx, connect) => {
    const [left, right] = await Promise.all([connect(), connect({ user: fx.app.createUser("Jo", "member").id })]);
    const original = fx.engine.send.bind(fx.engine);
    let dispatches = 0;
    fx.engine.send = async (...args) => { dispatches++; return original(...args); };
    const requests = [];
    let release;
    const barrier = new Promise((ok) => { release = ok; });
    const timer = setTimeout(() => release(), 4500);
    try {
      for (const page of [left, right]) {
        await page.route("**/api/bots/*/messages", async (route) => {
          requests.push(route.request().postDataJSON());
          if (requests.length === 2) release();
          await barrier;
          await route.continue();
        });
      }
      const results = await Promise.all([left, right].map(async (page) => {
        const response = page.waitForResponse("**/api/bots/*/messages");
        await answer(page).click();
        return (await response).status();
      }));
      assert.equal(requests.length, 2);
      assert.equal(requests[0].ask_message_id, requests[1].ask_message_id);
      assert.equal(requests[0].thread_id, requests[1].thread_id);
      assert.equal(results.filter((s) => s === 200).length, 1);
      assert.equal(dispatches, 1);
      for (const page of [left, right]) await answer(page).waitFor({ state: "detached" });
    } finally { clearTimeout(timer); release(); }
  });

  await journey("cancelled and sliding presses cannot send, and an arrival cannot retarget a held choice", async (fx, connect) => {
    const { app } = fx;
    const original = app.conversations.openAsks()[0];
    const page = await connect({ width: 1440, height: 900 });
    const posts = [];
    page.on("request", (r) => { if (/\/messages$/.test(r.url()) && r.method() === "POST") posts.push(r.postDataJSON()); });
    const button = answer(page);
    await button.waitFor();
    const press = async () => {
      const box = await button.boundingBox();
      assert.ok(box);
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      return { x, y };
    };
    const verifyOpen = async () => {
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(posts.length, 0, "a cancelled press sent nothing");
      assert.equal(app.conversations.openAsks().length, 1);
    };
    await press();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.mouse.up();
    await verifyOpen();
    await press();
    await button.dispatchEvent("pointercancel", { isPrimary: true, pointerType: "mouse" });
    await page.mouse.up();
    await verifyOpen();
    const { x, y } = await press();
    await page.mouse.move(x, y + 80);
    await page.mouse.move(x, y);
    await page.mouse.up();
    await verifyOpen();

    const hold = fx.engine.hold.bind(fx.engine);
    fx.engine.hold = (input) => hold({ ...input, key: input.key + "-new-topic" });
    const bot = app.registry.byPath("Projects/Website Relaunch");
    await press();
    const arrived = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/today", { timeout: 8000 });
    fx.clock.advance(1_000);
    await app.conversations.hold(bot, "asks");
    app.bus.publish("today.changed", {});
    await arrived;
    assert.equal(app.conversations.openAsks().length, 2);
    const response = page.waitForResponse("**/api/bots/*/messages", { timeout: 8000 });
    await page.mouse.up();
    assert.equal((await response).status(), 200);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].thread_id, original.thread_id);
    assert.equal(posts[0].ask_message_id, original.message_id);
    assert.equal(posts[0].text, original.answers[0]);
    await home(page).locator(".room-receipt").first().waitFor({ timeout: 8000 });
    assert.equal(app.conversations.openAsks().length, 1);
    assert.notEqual(app.conversations.openAsks()[0].thread_id, original.thread_id);
  });

  await journey("the review visit stays on its item and separates pending work from read replies", async (fx, connect) => {
    const { app } = fx;
    const bot = app.registry.byPath("Projects/Website Relaunch");
    // Demo holds normally reuse one thread per (bot, state). Make two
    // additional topics for this same agent to exercise review identity.
    const hold = fx.engine.hold.bind(fx.engine);
    let topic = 0;
    fx.engine.hold = (args) => hold({ ...args, key: args.key + "-" + ++topic });
    await app.conversations.hold(bot, "asks");
    const page = await connect();
    assert.equal(await title(page).innerText(), "2 decisions");
    await home(page).getByRole("button", { name: "Review all" }).click();
    await page.locator(".needs-place").filter({ hasText: "1 of 2" }).waitFor();
    // A longer request must not move the last control: the pointer would then rest on an answer
    // for somebody else, and a second click would send it.
    const viewport = page.viewportSize();
    for (const width of [393, 852, 1024, 1440]) {
      await page.setViewportSize({ width, height: width === 852 ? 393 : 900 });
      const place = () => page.locator(".needs-next").evaluate((el) => new Promise((done) => requestAnimationFrame(() => {
        const r = el.getBoundingClientRect(); done([r.top, r.left]);
      })));
      // The sidebar opens and closes with the new width. Measure once it has settled.
      let before = await place();
      for (let same = 0, tries = 0; same < 4 && tries < 60; tries++) {
        await page.waitForTimeout(50);
        const now = await place();
        same = now.join() === before.join() ? same + 1 : 0;
        before = now;
      }
      const detail = page.locator(".needs-body .needs-request");
      const words = await detail.innerText();
      await detail.evaluate((el, text) => { el.textContent = text + " and more detail to read first".repeat(12); }, words);
      assert.deepEqual(await place(), before, "Leave pending moved with a longer request at " + width);
      await detail.evaluate((el, text) => { el.textContent = text; }, words);
    }
    await page.setViewportSize(viewport);
    await page.getByRole("button", { name: "Leave pending" }).click();
    await page.locator(".needs-place").filter({ hasText: "2 of 2" }).waitFor();
    const next = page.locator(".needs-next");
    assert.equal(await next.innerText(), "Finish");
    await app.conversations.hold(bot, "asks");
    app.bus.publish("today.changed", {});
    await page.locator(".needs-place").filter({ hasText: "2 of 3" }).waitFor();
    assert.equal(await next.innerText(), "Finish", "arrival did not change the last control");
    await next.click();
    await page.getByText(/0 answered · 0 read · 3 still pending/).waitFor();
    assert.equal(app.conversations.openAsks().length, 3);
    await page.evaluate(() => { location.hash = "#/needs/updates"; });
    await page.locator(".needs-read:enabled").waitFor();
    await page.waitForFunction(() => !document.querySelector(".needs-screen.choices-resting"));
    await page.locator(".needs-read").click();
    await page.locator(".needs-result").filter({ hasText: "Marked as read" }).waitFor();
    await next.click();
    await page.getByText(/0 answered · 1 read · 0 still pending/).waitFor();
    assert.equal(app.conversations.openAsks().length, 3);
  });

  await journey("opening a flagged source never acknowledges it, and a stale version stays pending", async (fx, connect) => {
    const { app } = fx;
    app.db.prepare("DELETE FROM vault_user_seen WHERE path=?").run(source);
    app.db.prepare("UPDATE vault_files SET outside_scope=1,author=? WHERE path=?").run(
      app.registry.byPath("Projects/Website Relaunch").def.id, source);
    const page = await connect();
    const pending = () => app.today(app.primaryOwnerId).needs_you.outside_scope;
    await home(page).locator(".room-question-title").filter({ hasText: /Source changed/ }).waitFor();
    await home(page).getByText(/author of the change is unverified/).waitFor();
    await home(page).locator(".room-open").click();
    const mark = page.locator(".room-mark-seen");
    await mark.waitFor();
    assert.equal(pending().length, 1);
    const path = join(fx.vault, source);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("\nA later version.\n")]));
    const seen = page.waitForResponse("**/api/seen");
    await mark.click();
    assert.equal((await (await seen).json()).ok, false);
    assert.equal(app.files.seenHash(source), undefined);
    writeFileSync(path, original);
    await mark.click();
    await page.getByText("This version marked seen").waitFor();
    assert.equal(pending().length, 0);
  });

  await journey("revocation clears the old page, dialog, draft and route", async (fx, connect) => {
    const member = fx.app.createUser("Jo", "member");
    const page = await connect({ user: member.id });
    await home(page).locator(".room-see").click();
    await home(page).locator(".room-source").first().waitFor({ timeout: 5000 });
    await page.locator(".tab-new").click();
    await page.locator(".rc-sheet textarea, .rooms-capture textarea, [role=dialog] textarea").first().fill("private unsent draft");
    fx.app.updateUser(member.id, { disabled: true });
    await page.locator(".rooms-pair").waitFor({ timeout: 15_000 });
    assert.doesNotMatch(await page.locator("body").innerText(), /private unsent|mobile QA|Website Relaunch/);
    assert.equal(await page.locator(".rooms-home, .app, textarea").count(), 0);
    assert.equal(new URL(page.url()).hash, "");
    assert.match(await page.locator(".rooms-pair").innerText(), /Pair this device again/);
  });
} finally { await browser.close(); }
