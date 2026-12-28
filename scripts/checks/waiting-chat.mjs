/** #11. A completed review and an approval can belong to different chats. */
import assert from "node:assert/strict";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const fx = await fixture({ states: "" });
const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();
const { app } = fx;
const agent = app.registry.byPath("Projects/Q1 Tax Filing");
const id = agent.def.id;
const member = app.createUser("Taylor", "member");
const devices = [
  { width: 466, height: 678, env: { standalone: true, safe: { right: 84, bottom: 34 } } },
  { width: 320, height: 600, env: {}, user: member.id },
  { width: 594, height: 406, env: { angle: 90 } },
  { width: 951, height: 620, env: { segments: [
    { left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 },
  ] } },
];

async function pickFiles(page, pane, ...names) {
  const add = pane.locator(".composer-add");
  const menu = await add.isVisible();
  if (menu) await add.tap();
  const attach = menu
    ? page.locator(".menu:visible button").filter({ hasText: /^Attach image or file/ })
    : pane.locator(".attach-btn");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), attach.tap()]);
  await chooser.setFiles(names.map(name => ({ name, mimeType: "text/plain", buffer: Buffer.from("Sample receipts") })));
}

try {
  app.updateBot(id, { triggers: [
    { id: "weekly", kind: "schedule", every: "week", day: "mon", at: "09:00", prompt: "Read the weekly report", enabled: true },
  ] });
  const waiting = await app.conversations.hold(agent, "waiting");
  fx.clock.advance(60_000);
  await app.triggers.fire(id, "weekly", "Read the weekly report", "Weekly review", { fresh: true });
  await fx.engine.idle();
  const review = app.conversations.triggerThread(id, "weekly").id;
  for (const { width, height, user, env } of devices) {
    // A working sibling must not hide the pending action from either chat.
    if (user) await app.conversations.hold(agent, "working");
    const { page, ctx, errors } = await fx.connect(browser, {
      width, height, user, isMobile: true, hasTouch: true, deviceScaleFactor: 2, reducedMotion: "reduce",
      hash: "#/bot/" + id + "/trigger/weekly", init: installPosture(env),
    });
    const writes = [];
    page.on("request", r => {
      if (/\/api\/t3\/link|\/messages$|\/run$/.test(r.url()) && r.method() === "POST") writes.push(r.method());
    });
    await page.locator(".trigger-conversation").tap();
    const pane = page.locator(".bot-pane:visible");
    const button = pane.locator("button.bot-alert");
    const input = pane.locator(".composer textarea");
    const reviewTitle = pane.locator(".conv-title").filter({ hasText: "Weekly review" });
    await reviewTitle.waitFor();
    await button.waitFor();
    assert.equal(await button.innerText(), user ? "Another chat is waiting on an owner" : "Another chat needs approval in T3");
    assert.equal(await pane.locator(".conv-current .needs").count(), 0, "the finished review has no approval");
    assert.ok(await button.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.height >= 44 && el.scrollWidth <= el.clientWidth + 1 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), "visible, tappable alert");
    await shot(page, "other-chat-" + width);
    const draft = user ? "" : "Keep this with the weekly report";
    await input.fill(draft);
    const send = pane.locator(".send-btn");
    const back = async () => {
      await pane.locator(".conv-current").tap();
      await pane.locator(`.conv-row[data-thread-id="${review}"] .conv-open`).tap();
      await reviewTitle.waitFor();
    };
    await pickFiles(page, pane, "weekly.txt");
    const file = pane.locator(".att-chips .att-name").filter({ hasText: "weekly.txt" });
    await file.waitFor();
    if (user) {
      // The next file in this batch starts after we have left the review.
      const release = Promise.withResolvers();
      await page.route("**/api/chat/attachments?name=late.txt", async route => {
        await release.promise;
        await route.continue();
      });
      const last = page.waitForResponse(r => r.url().endsWith("name=last.txt") && r.ok());
      try {
        await pickFiles(page, pane, "late.txt", "last.txt");
        await pane.locator(".att-chip.is-uploading").waitFor();
        assert.ok(await send.isDisabled());
        await button.tap();
        await pane.locator("div.bot-alert").waitFor();
      } finally { release.resolve(); }
      await last;
    } else await button.tap();
    await pane.locator(".conv-title").filter({ hasText: "Check the income summary" }).waitFor();
    await pane.locator("div.bot-alert").filter({ hasText: user ? "Waiting on an owner" : "Waiting for an approval in T3" }).waitFor();
    if (user) assert.equal(await pane.locator(".conv-current .needs").count(), 0, "an owner must decide this");
    assert.equal(await button.count(), 0, "the current thread cannot redirect to itself");
    assert.equal(await input.inputValue(), "");
    assert.equal(await pane.locator(".att-chip").count(), 0, "a different chat cannot send these files");
    assert.ok(await send.isDisabled());
    await back();
    await page.waitForFunction(text => document.querySelector(".bot-pane .composer textarea")?.value === text, draft);
    await file.waitFor();
    if (user) {
      await pane.locator(".att-name").filter({ hasText: "last.txt" }).waitFor();
      assert.deepEqual(await pane.locator(".att-name").allTextContents(), ["weekly.txt", "late.txt", "last.txt"]);
    }
    assert.ok(await send.isEnabled());
    assert.equal(app.conversations.view(waiting).state, "waiting");
    if (width === devices.at(-1).width) {
      const hold = fx.engine.hold.bind(fx.engine);
      fx.engine.hold = data => hold({ ...data, key: data.key + "-second", title: "Second approval" });
      fx.clock.advance(60_000);
      const other = await app.conversations.hold(agent, "waiting");
      await button.filter({ hasText: "2 other chats" }).tap();
      await pane.locator(`.conv-row[data-thread-id="${other}"]`).waitFor();
      assert.ok(await pane.locator(`.conv-row[data-thread-id="${review}"]`).evaluate(el => el.classList.contains("current")),
        "multiple waits show the list without selecting a different conversation");
      assert.equal(app.conversations.view(other).state, "waiting");
      await pane.locator(`.conv-row[data-thread-id="${review}"] .conv-open`).tap();
      await file.waitFor();
      assert.equal(await input.inputValue(), draft);
    }
    assert.deepEqual(writes, []);
    if (width === 466 || width === 594) {
      const more = Array.from({ length: 6 }, (_, i) => `Receipt for the weekly report ${i}.txt`);
      if (width === 466) {
        // Hold the send, add a new batch and switch chats before the failure.
        const release = Promise.withResolvers();
        const endpoint = "**/api/bots/" + id + "/messages";
        await page.route(endpoint, async route => {
          await release.promise;
          await route.fulfill({ status: 503, json: { error: "Sample send failed" } });
        });
        try {
          const [request] = await Promise.all([page.waitForRequest(endpoint), send.tap()]);
          assert.equal(request.postDataJSON().thread_id, review);
          assert.equal(request.postDataJSON().context.attachment_ids.length, 1);
          await pickFiles(page, pane, ...more);
          await pane.locator(".att-name").last().filter({ hasText: more.at(-1) }).waitFor();
          await button.tap();
          await pane.locator("div.bot-alert").waitFor();
        } finally { release.resolve(); }
        await page.getByText("Sample send failed", { exact: true }).waitFor();
        assert.equal(await pane.locator(".att-chip").count(), 0);
        assert.equal(await input.inputValue(), "");
        await back();
        await file.waitFor();
        assert.equal(await input.inputValue(), draft);
        assert.deepEqual(await pane.locator(".att-name").allTextContents(), ["weekly.txt", ...more]);
        assert.ok(await send.isDisabled());
        await shot(page, "failed-send");
        await pane.getByRole("button", { name: "Remove weekly.txt" }).tap();
      } else {
        await pickFiles(page, pane, ...more.slice(1));
        await pane.locator(".att-name").last().filter({ hasText: more.at(-1) }).waitFor();
      }
      assert.ok(await send.isEnabled());
      assert.equal(await pane.locator(".att-count").innerText(), "6 files");
      await shot(page, "files-" + width);
      const size = await pane.evaluate(el => {
        const rect = selector => el.querySelector(selector).getBoundingClientRect();
        const btn = rect(".send-btn");
        const pane = el.getBoundingClientRect();
        const count = rect(".att-count");
        return {
          thread: rect(".thread").height, left: pane.left, right: pane.right,
          count: count.left >= 0 && count.right <= innerWidth && count.bottom <= innerHeight,
          hit: !!document.elementFromPoint(btn.x + btn.width / 2, btn.y + btn.height / 2)?.closest(".send-btn"),
          overflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      assert.ok(size.thread >= 56 && size.hit && size.count && size.left >= -1 && size.right <= width + 1
        && size.overflow <= 1, JSON.stringify(size));
      await pane.getByRole("button", { name: "Remove " + more.at(-1) }).tap();
      assert.equal(await pane.locator(".att-count").innerText(), "5 files");
      assert.equal(await pane.locator(".att-name").filter({ hasText: more.at(-1) }).count(), 0);
      assert.equal(await input.inputValue(), draft);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  console.log("Approval links stay in the right conversation and preserve drafts for owners and members");
} catch (err) {
  for (const ctx of browser.contexts()) await shot(ctx.pages()[0], "waiting-fail").catch(() => {});
  throw err;
} finally {
  await browser.close();
  await fx.close();
}
