/** #2, #4, #5. Each trigger owns its next time. Exercise the full owner and member views. */
import assert from "node:assert/strict";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const fx = await fixture({ states: "" });
const browser = await playwright()[engine].launch();
const { app } = fx;
const id = app.registry.list().find(b => b.path === "Projects/Website Relaunch").def.id;
const copy = "Check <strong>progress</strong>\n" + "FollowItem".repeat(24) + "\nCheck the final deadline.";
app.updateSettings({ tz: "America/New_York" });
app.updateBot(id, { triggers: [
  { id: "evening", kind: "schedule", every: "day", at: "18:30", prompt: copy, enabled: true, fresh_thread: true },
  { id: "morning", kind: "schedule", every: "day", at: "08:00", prompt: "Check the morning plan", enabled: true },
  { id: "files", kind: "file_change", path: "Inbox", prompt: "Organize new items", enabled: false },
] });
const member = app.createUser("Taylor", "member").id;
const devices = [
  { width: 466, height: 678, env: { standalone: true, safe: { right: 84, bottom: 34 } } },
  { width: 594, height: 406, env: {} },
  { width: 320, height: 640, env: {} },
];

async function settings(device, user) {
  const { width, height, env } = device;
  const conn = await fx.connect(browser, {
    user, hash: "#/bot/" + id, width, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    reducedMotion: "reduce", init: installPosture(env),
  });
  const { page } = conn;
  await page.locator(".trigger-row").first().waitFor();
  await page.getByRole("tab", { name: "Triggers" }).click();
  await page.waitForFunction(() => {
    const r = document.querySelector("#bot-triggers").getBoundingClientRect();
    return r.top < innerHeight && r.bottom > 0;
  });
  return conn;
}
try {
  for (const [device, user] of [[devices[0]], [devices[1]], [devices[2], member]]) {
    const { width, height, env } = device;
    const { page, ctx, errors } = await fx.connect(browser, {
      user, width, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
      reducedMotion: "reduce", init: installPosture(env),
    });
    const link = page.locator('[data-trigger-link="morning"]');
    await link.waitFor();
    assert.equal(await page.locator(".upcoming-head small").textContent(), "America/New York");
    assert.equal(await page.locator('[data-trigger-link="evening"] time strong').textContent(), "18:30");
    assert.equal(await link.locator("time strong").textContent(), "08:00");
    assert.match(await link.locator("time span").textContent(), /12 Dec/);
    assert.equal(await link.locator(".room-description small").textContent(), "Every day");
    assert.equal(await page.locator('[data-trigger-link="files"]').count(), 0);
    if (user) {
      // This phone is in Los Angeles. A different device changes the vault zone.
      app.updateSettings({ tz: "Pacific/Kiritimati" });
      await page.locator(".upcoming-head small").filter({ hasText: "Pacific/Kiritimati" }).waitFor();
      assert.equal(await link.locator("time strong").textContent(), "08:00");
      assert.match(await link.locator("time span").textContent(), /13 Dec/);
      app.updateSettings({ tz: "America/New_York" });
      await page.locator(".upcoming-head small").filter({ hasText: "America/New York" }).waitFor();
    }
    const before = app.botDetail(id).version;
    await link.scrollIntoViewIfNeeded();
    await shot(page, "upcoming-" + width);
    await link.tap();
    const row = page.locator('[data-trigger-id="morning"] details[open]');
    await row.waitFor();
    assert.equal(new URL(page.url()).hash, "#/bot/" + id + "/trigger/morning");
    assert.equal(await row.locator(".review-prompt").textContent(), "Check the morning plan");
    assert.equal(await row.locator(".trigger-context").textContent(), "Website Relaunch · America/New York");
    assert.equal(await page.locator(".trigger-row details[open]").count(), 1);
    assert.equal(await page.locator('.bot-settings [role="tab"][aria-selected="true"]').textContent(), "Triggers");
    if (user) assert.equal(await page.locator("#bot-triggers button").count(), 0);
    await page.waitForFunction(() => {
      const summary = document.querySelector(".trigger-row details[open] summary");
      const rect = summary.getBoundingClientRect();
      return summary === document.activeElement && rect.top >= document.querySelector(".seg-bar").getBoundingClientRect().bottom - 1
        && rect.bottom <= innerHeight;
    });
    await shot(page, "upcoming-details-" + width);
    await page.evaluate(() => { location.hash = location.hash.replace(/morning$/, "gone"); });
    await page.getByRole("status").filter({ hasText: "no longer on this agent" }).waitFor();
    assert.equal(await page.locator(".trigger-row details[open]").count(), 0);
    assert.equal(app.botDetail(id).version, before, "links only inspect the schedule");
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  for (const device of devices) {
    const { page, ctx, errors } = await settings(device);
    const first = page.locator('[data-trigger-id="evening"]');
    assert.match(await first.locator(".next").innerText(), /11 Dec.*18:30/);
    assert.match(await page.locator('[data-trigger-id="morning"] .next').innerText(), /12 Dec.*08:00/);
    assert.match(await page.locator("#bot-triggers .perm-line").innerText(), /America\/New York/);
    assert.equal(await page.locator('[data-trigger-id="files"] .next').innerText(), "Paused");
    await shot(page, "triggers-" + device.width);
    await first.locator("summary").click();
    assert.equal(await first.locator(".review-prompt").textContent(), copy);
    assert.equal(await first.locator(".review-prompt strong").count(), 0, "#3 prompt stays text");
    assert.ok((await first.innerText()).includes("Starts a new conversation each run"));
    const size = await first.evaluate(el => {
      const summary = el.querySelector("summary").getBoundingClientRect();
      const toggle = el.querySelector(".switch").getBoundingClientRect();
      return {
        overlap: summary.right > toggle.left - 5,
        height: summary.height, overflow: el.scrollWidth - el.clientWidth,
      };
    });
    assert.ok(!size.overlap && size.height >= 44 && size.overflow <= 1, JSON.stringify(size));
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await page.locator('.bot-settings [role="tab"][aria-selected="true"]').textContent(), "Triggers",
      "an expanding prompt must not highlight Memory");
    await shot(page, "instructions-" + device.width);
    await first.getByRole("button", { name: "Remove trigger" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    assert.equal(app.requireBot(id).def.triggers.length, 3);
    await first.getByRole("switch").click();
    await first.getByText("Paused", { exact: true }).waitFor();
    assert.equal(await first.locator("details[open]").count(), 1);
    assert.equal(await first.getByRole("switch").getAttribute("aria-checked"), "false");
    await first.getByRole("switch").click();
    await first.getByText(/Next run.*18:30/).waitFor();
    await page.getByRole("button", { name: "Pause triggers", exact: true }).click();
    await first.getByText("Agent paused").waitFor();
    await page.getByRole("button", { name: "Resume triggers", exact: true }).click();
    await first.getByText(/Next run.*18:30/).waitFor();
    const tab = page.getByRole("tab", { name: "Triggers" });
    await tab.click();
    await tab.press("ArrowLeft");
    const memory = page.getByRole("tab", { name: "Memory" });
    assert.ok(await memory.evaluate(el => el === document.activeElement && el.getAttribute("aria-selected") === "true"));
    await memory.press("End");
    assert.equal(await page.getByRole("tab", { name: "Use" }).getAttribute("aria-selected"), "true");
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  const owner = await settings(devices[0]);
  const { page } = owner;
  const morning = page.locator('[data-trigger-id="morning"]');
  await page.getByRole("button", { name: "Add trigger" }).click();
  const prompt = page.getByLabel("Do", { exact: true });
  await prompt.fill("Check titles");
  await page.getByRole("radio", { name: "File changes" }).click();
  const folder = page.getByLabel("Folder", { exact: true });
  await folder.fill("/");
  assert.match(await page.locator(".trigger-preview").textContent(), /relative folder/);
  await folder.fill("Inbox/");
  assert.equal(await page.locator(".trigger-preview").textContent(), "When a file changes in Projects/Website Relaunch/Inbox");
  await page.getByRole("radio", { name: "Weekly" }).click();
  await page.getByLabel("Day", { exact: true }).selectOption("sun");
  await page.getByLabel("At", { exact: true }).fill("10:15");
  assert.equal(await page.locator(".trigger-preview").textContent(), "Every Sunday at 10:15 · America/New York");
  await shot(page, "add-weekly");
  // A second owner has changed the list being edited. Preserve both their
  // changes and the local draft, and require an explicit retry.
  app.updateSettings({ tz: "America/Los_Angeles" });
  app.updateBot(id, { triggers: app.requireBot(id).def.triggers.map(t => t.id === "morning"
    ? { ...t, prompt: "Changed on the other phone" } : t) });
  const add = page.locator(".trigger-form-actions .primary");
  await add.click();
  await page.locator(".trigger-notice").getByText(/changed elsewhere/).waitFor();
  assert.equal(await morning.locator(".do").textContent(), "Changed on the other phone");
  assert.equal(await prompt.inputValue(), "Check titles");
  assert.equal(await page.locator(".trigger-preview").textContent(), "Every Sunday at 10:15 · America/Los Angeles");
  assert.equal(app.requireBot(id).def.triggers.length, 3);
  await add.click();
  const added = page.locator(".trigger-row").filter({ hasText: "Every Sunday at 10:15" });
  await added.locator(".next").getByText(/13 Dec.*10:15/).waitFor();
  assert.equal(app.requireBot(id).def.triggers.length, 4);
  await added.locator("summary").click();
  await added.getByRole("button", { name: "Remove trigger" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  await added.waitFor({ state: "detached" });
  assert.equal(app.requireBot(id).def.triggers.length, 3);
  assert.equal(app.requireBot(id).def.triggers[1].prompt, "Changed on the other phone");
  assert.deepEqual(owner.errors, []);
  await owner.ctx.close();
  const other = await settings(devices[0], member);
  await other.page.locator(".trigger-row summary").first().click();
  assert.equal(await other.page.locator("#bot-triggers button").count(), 0, "members can inspect but never modify triggers");
  assert.equal(await other.page.locator(".trigger-row .review-prompt").first().innerText(), copy);
  assert.deepEqual(other.errors, []);
  await other.ctx.close();

  // #2, #4. Open a trigger before its first run, then let fresh threads
  // arrive. A reply to an older one moves it ahead in ordinary chat history.
  const run = async (trigger, text) => {
    fx.clock.advance(60_000);
    await app.triggers.fire(id, trigger, text, "Test review", { fresh: true });
    await fx.engine.idle();
    return app.conversations.triggerThread(id, trigger).id;
  };
  const watching = await settings(devices[0]);
  const form = watching.page;
  const evening = form.locator('[data-trigger-id="evening"]');
  await evening.locator("summary").click();
  await form.getByRole("button", { name: "Add trigger" }).click();
  const draft = form.getByLabel("Do", { exact: true });
  await draft.fill("Keep my draft while a review arrives");
  const link = evening.locator(".trigger-conversation");
  assert.equal(await link.count(), 0);
  const older = await run("evening", "First scheduled review");
  await evening.locator(`[data-thread="${older}"]`).waitFor();
  const instructions = "Second scheduled review\n" + "Check the plan.\n".repeat(40) + "Read <b>all</b> " + "items".repeat(32);
  const newer = await run("evening", instructions);
  await evening.locator(`[data-thread="${newer}"]`).waitFor();
  fx.clock.advance(60_000);
  await app.conversations.post(older, "Question about the first review");
  await fx.engine.idle();
  const fileThread = await run("files", "A different trigger");
  const attachment = app.saveChatAttachment(Buffer.from("Notes"), "review.org", "text/plain");
  await app.send({ botId: id, threadId: newer, actor: app.getUser(member), text: "Here are my notes.",
    context: { attachment_ids: [attachment.id] } });
  await fx.engine.idle();
  await form.locator(`[data-trigger-id="files"] [data-thread="${fileThread}"]`).waitFor({ state: "attached" });
  assert.equal(await link.getAttribute("data-thread"), newer);
  assert.equal(await draft.inputValue(), "Keep my draft while a review arrives");
  assert.equal(await evening.locator("details[open]").count(), 1);
  assert.equal(await form.locator('[data-trigger-id="morning"] .trigger-conversation').count(), 0);
  assert.deepEqual(watching.errors, []);
  await watching.ctx.close();
  for (const [device, user] of [[devices[0]], [devices[2], member]]) {
    const { width, height, env } = device;
    const { page: reader, ctx, errors } = await fx.connect(browser, {
      user, width, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
      reducedMotion: "reduce", init: installPosture(env),
    });
    await reader.locator('[data-trigger-link="evening"]').tap();
    const first = reader.locator('[data-trigger-id="evening"]');
    const open = first.getByRole("button", { name: /Latest conversation/ });
    await open.waitFor();
    const rect = await open.boundingBox();
    assert.ok(rect.height >= 44 && rect.y > 0 && rect.y + rect.height <= height, JSON.stringify(rect));
    assert.equal(await open.getAttribute("data-thread"), newer);
    if (user) assert.equal(await reader.locator("#bot-triggers .switch, #bot-triggers .danger").count(), 0);
    await shot(reader, "history-" + device.width);
    await open.tap();
    await reader.locator(".bot-pane:visible .card-body").filter({ hasText: "Second scheduled review" }).waitFor();
    await reader.locator(".bot-pane:visible .msg-att-file").filter({ hasText: "review.org" }).waitFor();
    assert.equal(await reader.locator(".bot-pane:visible .trigger-message").count(), 1);
    if (!user) assert.match(await reader.locator(".bot-pane:visible .thread").innerText(), /Taylor/);
    assert.equal(await reader.locator(".bot-pane:visible .card-body").filter({ hasText: "First scheduled review" }).count(), 0);
    const input = reader.locator(".bot-pane:visible .composer textarea");
    assert.equal(await input.getAttribute("aria-label"), "Message Website Relaunch");
    if (env.standalone) assert.equal(await input.getAttribute("placeholder"), "Message", "a narrow composer must fit the hint");
    const card = reader.locator(".bot-pane:visible .trigger-message");
    const toggle = card.getByRole("button", { name: "Show all", exact: true });
    await toggle.scrollIntoViewIfNeeded();
    assert.ok((await toggle.boundingBox()).height >= 44);
    await shot(reader, "history-chat-" + width);
    await toggle.tap();
    const collapse = card.getByRole("button", { name: "Show less", exact: true });
    await collapse.waitFor();
    await reader.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await card.locator(".card-body").textContent(), instructions);
    assert.equal(await card.locator(".card-body b").count(), 0, "#3 instructions are text");
    assert.ok(await collapse.evaluate(el => {
      const box = el.getBoundingClientRect();
      const thread = el.closest(".thread");
      const pane = thread.getBoundingClientRect();
      return box.top >= pane.top - 1 && box.bottom <= pane.bottom + 1 && thread.scrollWidth <= thread.clientWidth + 1;
    }), "the start of a long prompt stays visible and its long words wrap");
    await collapse.tap();
    await toggle.waitFor();
    // The Duo cover carries Back on its rail. A phone sheet has a close control.
    const close = env.standalone
      ? reader.getByRole("button", { name: "Back to the page", exact: true })
      : reader.locator(".bot-pane").getByRole("button", { name: /^(Back|Close chat)$/ });
    await close.tap();
    await open.waitFor();
    assert.equal(await first.locator("details[open]").count(), 1);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  console.log("Upcoming runs, history, pause, resume, two-owner edits, removal and member view passed");
} catch (err) {
  for (const ctx of browser.contexts()) await shot(ctx.pages()[0], "triggers-fail").catch(() => {});
  throw err;
} finally {
  await browser.close();
  await fx.close();
}
