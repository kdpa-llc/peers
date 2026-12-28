/** #2, #5, #11. Keep an open trigger current without discarding a local draft. */
import assert from "node:assert/strict";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const fx = await fixture({ states: "" });
const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();
const { app } = fx;
const id = app.registry.byPath("Projects/Website Relaunch").def.id;
const owner = app.createUser("Taylor", "owner");
const device = {
  width: 466, height: 678, isMobile: true, hasTouch: true, deviceScaleFactor: 2, reducedMotion: "reduce",
  init: installPosture({ standalone: true, safe: { right: 84, bottom: 34 } }),
};
const hash = "#/bot/" + id + "/trigger/daily";
const draft = "Keep this draft while the other owner edits.";

try {
  app.updateSettings({ tz: "America/New_York" });
  app.updateBot(id, { triggers: [
    { id: "daily", kind: "schedule", every: "day", at: "13:16", prompt: "Review the plan", enabled: true, fresh_thread: true },
    { id: "legacy", kind: "schedule", every: "hours", n: 48, prompt: "Check", enabled: false },
  ] });
  // Only a person-started chat can hand off to another agent.
  const { thread_id: chat } = await app.send({ botId: id, text: "Pass the budget to Finances." });
  await fx.engine.idle();
  const reply = (await fx.engine.messages(chat)).findLast(m => m.role === "assistant");
  reply.text = "Passed along.\n```peers-handoff\n- to: Finances\n  message: Review the budget.\n```";
  assert.equal(await app.conversations.processHandoffs(chat), 1);
  await fx.engine.idle();
  assert.equal(await app.triggers.tick(), 0, "a new trigger does not run retroactively");
  const admin = await fx.connect(browser, { ...device, hash });
  const row = admin.page.locator('[data-trigger-id="daily"] details[open]');
  await row.waitFor();
  assert.match(await row.locator(".next").textContent(), /11 Dec 13:16/);
  assert.match(await admin.page.locator('[data-trigger-id="legacy"] .when').innerText(), /Daily at midnight.*48-hour interval/);
  await admin.page.getByRole("button", { name: "Add trigger" }).tap();
  const interval = admin.page.getByLabel("Every", { exact: true });
  const preview = admin.page.locator(".trigger-preview");
  await admin.page.getByRole("radio", { name: "Hours", exact: true }).tap();
  await interval.fill("48");
  assert.equal(await interval.evaluate(el => el.validity.rangeOverflow), true);
  assert.match(await preview.textContent(), /Hourly schedules restart at midnight/);
  await interval.fill("5");
  assert.equal(await preview.textContent(), "Every 5 hours from midnight · America/New York");
  await admin.page.getByRole("radio", { name: "Minutes", exact: true }).tap();
  await interval.fill("1440");
  assert.equal(await interval.evaluate(el => el.validity.valid), true);
  await admin.page.getByRole("radio", { name: "Daily", exact: true }).tap();
  const local = admin.page.getByLabel("Do", { exact: true });
  await local.fill(draft);
  fx.clock.advance(60_000);
  await app.triggers.tick();
  await fx.engine.idle();
  await row.locator(".trigger-conversation").waitFor();
  await row.locator(".next").filter({ hasText: /12 Dec 13:16/ }).waitFor();
  app.updateSettings({ tz: "America/Los_Angeles" });
  await row.locator(".trigger-context").filter({ hasText: "America/Los Angeles" }).waitFor();
  assert.match(await row.locator(".next").textContent(), /11 Dec 13:16/);
  assert.match(await admin.page.locator(".trigger-preview").textContent(), /America\/Los Angeles/);
  assert.equal(await local.inputValue(), draft);
  assert.ok(await local.evaluate(el => el === document.activeElement), "a new run should not disturb typing");
  await shot(admin.page, "new-time-keeps-draft");

  const firstThread = await row.locator(".trigger-conversation").getAttribute("data-thread");
  await admin.page.getByRole("button", { name: "Ask Website Relaunch", exact: true }).tap();
  await admin.page.locator(".handoff-chip").filter({ hasText: "Passed to Finances" }).tap();
  await admin.page.locator(".bot-pane:visible .msg").filter({ hasText: "Review the budget." }).first().waitFor();
  await admin.page.getByRole("button", { name: "Back to the page", exact: true }).tap();
  await row.waitFor();
  fx.clock.advance(3 * 3600_000);
  await app.triggers.tick();
  await fx.engine.idle();
  const latest = app.conversations.triggerThread(id, "daily").id;
  assert.notEqual(latest, firstThread);
  await row.locator(`[data-thread="${latest}"]`).waitFor();
  assert.equal(await local.inputValue(), draft, "following a handoff does not invalidate the original agent's draft");
  app.updateBot(id, { triggers: app.requireBot(id).def.triggers.map(t => ({ ...t, prompt: "New instructions from the owner" })) });
  const changes = admin.page.getByRole("button", { name: "Review changes", exact: true });
  await changes.waitFor();
  assert.equal(await row.locator(".review-prompt").textContent(), "Review the plan");
  await changes.tap();
  await row.locator(".review-prompt").filter({ hasText: "New instructions from the owner" }).waitFor();
  assert.equal(await row.locator(".trigger-conversation").getAttribute("data-thread"), latest);
  assert.equal(await local.inputValue(), draft);
  const { page, errors, ctx } = await fx.connect(browser, { ...device, user: owner.id, hash });
  await page.locator('[data-trigger-id="daily"] details[open]').waitFor();
  await page.getByRole("button", { name: "Add trigger" }).tap();
  await page.getByLabel("Do", { exact: true }).fill(draft);

  // The first response still says owner. The newer event must cause a
  // follow-up read even if the previous /state request is still in flight.
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/state", async route => {
    const previous = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response: previous });
  }, { times: 1 });
  try {
    app.bus.publish("state.changed", {});
    await Promise.race([held.promise, new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Missing state read")), 8000).unref();
    })]);
    const updated = page.waitForResponse("**/api/today");
    const response = await admin.ctx.request.patch(fx.origin + "/api/users/" + owner.id, {
      data: { role: "member" }, headers: { "X-Peers": "1" },
    });
    assert.equal(response.status(), 200);
    await updated;
  } finally { release.resolve(); }
  const notice = page.getByRole("status").filter({ hasText: "Your role changed" });
  await notice.waitFor();
  await page.locator('[data-trigger-id="daily"] summary').waitFor();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await notice.locator("textarea[readonly]").inputValue(), draft);
  assert.ok(await notice.evaluate(el => el === document.activeElement && el.getBoundingClientRect().top < innerHeight),
    "a delayed trigger reveal must not hide the draft");
  assert.equal(await page.locator("#bot-triggers .switch, #bot-triggers .add-trigger").count(), 0);
  await shot(page, "role-change");
  assert.deepEqual([...admin.errors, ...errors], []);
  await ctx.close();
  await admin.ctx.close();
  console.log("Live schedules, time zones, handoffs, remote edits and role changes with unsaved drafts passed");
} catch (error) {
  for (const [i, ctx] of browser.contexts().entries()) await shot(ctx.pages()[0], "live-fail-" + i).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await fx.close();
}
