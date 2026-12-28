/** #5, #38. Two owners editing an agent, including a fact learned while editing. */
import assert from "node:assert/strict";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const fx = await fixture({ states: "" });
const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();
const { app } = fx;
const id = app.registry.byPath("Projects/Website Relaunch").def.id;
const other = app.createUser("Taylor", "owner");
const endpoint = fx.origin + "/api/bots/" + id;
const phone = {
  width: 466, height: 678, isMobile: true, hasTouch: true, deviceScaleFactor: 2, reducedMotion: "reduce",
  init: installPosture({ standalone: true, safe: { right: 84, bottom: 34 } }),
};
const hash = "#/bot/" + id + "/trigger/daily";
const daily = { id: "daily", kind: "schedule", every: "day", at: "08:00", prompt: "Plan today", enabled: true };

try {
  app.updateBot(id, { instructions: "Check dates.", triggers: [daily] });
  const { page, ctx, errors } = await fx.connect(browser, { ...phone, hash });
  const second = await fx.connect(browser, { ...phone, hash, user: other.id });
  const row = page.locator('[data-trigger-id="daily"]');
  const changes = page.getByRole("button", { name: "Review changes", exact: true });
  await row.locator("details[open]").waitFor();
  await second.page.locator(".trigger-row").waitFor();

  // Only hold the response. The server has committed this change and
  // can already send newer settings to the first phone.
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(endpoint, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const response = await route.fetch();
    held.resolve(response);
    await release.promise;
    await route.fulfill({ response });
  });
  const newer = { ...daily, enabled: false, prompt: "Plan tomorrow" };
  try {
    await row.getByRole("switch").tap();
    const earlier = await Promise.race([held.promise, new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Missing trigger save")), 8000).unref();
    })]);
    assert.equal(earlier.status(), 200);
    const nextRead = page.waitForResponse(async r => r.url() === endpoint && r.request().method() === "GET"
      && (await r.json()).def.triggers[0].prompt === newer.prompt);
    const saved = await second.ctx.request.patch(endpoint, {
      data: { triggers: [newer], if_version: (await earlier.json()).version }, headers: { "X-Peers": "1" },
    });
    assert.equal(saved.status(), 200);
    await nextRead;
    await changes.waitFor();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  } finally { release.resolve(); }
  await row.locator('[role="switch"][aria-checked="false"]').waitFor();
  await changes.tap();
  await row.locator(".review-prompt").filter({ hasText: newer.prompt }).waitFor();
  await page.unroute(endpoint);

  const setup = page.locator("#bot-setup");
  const secondSetup = second.page.locator("#bot-setup");
  const editor = setup.getByLabel("Instructions", { exact: true });
  const edit = (root) => root.getByRole("button", { name: "Edit", exact: true }).tap();
  const save = (root) => root.getByRole("button", { name: "Save", exact: true }).tap();
  const replace = setup.getByRole("button", { name: "Replace saved" });
  const current = setup.locator(".instructions-saved");
  const mine = "Do not move the originals.";
  const theirs = "Keep a <strong>copy</strong> of " + "NewFile".repeat(18) + "\nVerify dates.";
  await edit(setup);
  const long = "x".repeat(20001);
  await editor.fill(long);
  assert.equal(await editor.inputValue(), long, "a long paste must not be silently clipped");
  assert.equal(await editor.evaluate(el => el.validity.valid), false);
  await editor.fill(mine);
  assert.equal(await editor.evaluate(el => el.validity.valid), true);
  await second.page.getByRole("button", { name: "Review changes", exact: true }).tap();
  await edit(secondSetup);
  await secondSetup.getByLabel("Instructions", { exact: true }).fill(theirs);
  await save(secondSetup);
  await secondSetup.locator(".instructions-view").filter({ hasText: "Verify dates" }).waitFor();
  await changes.tap();
  await current.waitFor();
  assert.equal(await current.textContent(), theirs);
  assert.equal(await current.locator("strong").count(), 0, "saved text is literal");
  assert.equal(await editor.inputValue(), mine);
  assert.equal(await setup.getByRole("button", { name: "Save", exact: true }).count(), 0);
  await current.evaluate(el => el.parentElement.scrollIntoView({ block: "start" }));
  assert.ok(await setup.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot(page, "compare-instructions");

  // Replacement itself must check the version on screen. The owner
  // has to see this third revision before deciding again.
  const third = "Keep the originals and check dates.";
  await edit(secondSetup);
  await secondSetup.getByLabel("Instructions", { exact: true }).fill(third);
  await save(secondSetup);
  await secondSetup.locator(".instructions-view").filter({ hasText: third }).waitFor();
  await replace.tap();
  await current.filter({ hasText: third }).waitFor();
  assert.equal(await editor.inputValue(), mine);
  assert.equal(app.botDetail(id).def.instructions, third);
  await replace.tap();
  await setup.locator(".instructions-view").filter({ hasText: mine }).waitFor();
  assert.equal(app.botDetail(id).def.instructions, mine);

  // Saving a stale draft directly, without tapping Review changes, must
  // also offer both copies. Choosing the saved one sends no other patch.
  await edit(setup);
  await editor.fill("Local draft");
  app.updateBot(id, { instructions: "" });
  await save(setup);
  await current.filter({ hasText: "No instructions saved." }).waitFor();
  assert.equal(await editor.inputValue(), "Local draft");
  const version = app.botDetail(id).version;
  await setup.getByRole("button", { name: "Use saved" }).tap();
  await setup.locator(".instructions-view").filter({ hasText: "No instructions yet." }).waitFor();
  assert.equal(app.botDetail(id).version, version);

  // Memory is also written by the agent, independently of definition sync.
  const remember = async text => {
    await app.send({ botId: id, text: "Remember that " + text });
    await fx.engine.idle();
  };
  const memory = page.locator("#bot-memory");
  const notes = memory.getByLabel("Memory", { exact: true });
  const include = memory.getByRole("button", { name: "Include new lines" });
  await page.getByRole("tab", { name: "Memory" }).tap();
  await remember("the project uses local time");
  await memory.getByRole("button", { name: "Refresh" }).tap();
  await memory.locator(".instructions-view").filter({ hasText: "the project uses local time" }).waitFor();
  await edit(memory);
  await notes.fill("# Memory\n- Use Pacific time.");
  await remember("the team meets on Mondays");
  await save(memory);
  await include.waitFor();
  assert.equal(await notes.inputValue(), "# Memory\n- Use Pacific time.");
  const before = app.memory(id).text;
  assert.match(before, /uses local time/);
  assert.match(before, /team meets on Mondays/);
  await memory.locator("summary").tap();
  assert.equal(await memory.locator("details .instructions-saved").textContent(), before);
  await memory.locator("summary").tap();
  await memory.locator(".instructions-notice").evaluate(el => el.scrollIntoView({ block: "start" }));
  assert.ok(await notes.evaluate(el => el.offsetWidth >= el.parentElement.clientWidth - 1));
  await page.locator(".toast").first().waitFor({ state: "hidden" });
  await shot(page, "memory-new-lines");
  await include.tap();
  const merged = "# Memory\n- Use Pacific time.\n- the team meets on Mondays\n";
  assert.equal(await notes.inputValue(), merged);
  assert.equal(app.memory(id).text, before, "including the new lines only changes the draft");
  await remember("reviews go out on Fridays");
  await save(memory);
  await include.tap();
  assert.equal(await notes.inputValue(), merged + "- reviews go out on Fridays\n");
  await save(memory);
  await memory.locator(".instructions-view").filter({ hasText: "Use Pacific time" }).waitFor();
  assert.equal(app.memory(id).text, merged + "- reviews go out on Fridays\n");
  await edit(memory);
  await notes.fill("My revised memory");
  app.saveMemory(id, "Different file contents", app.memory(id).version);
  await save(memory);
  await memory.locator(".instructions-saved").filter({ hasText: "Different file contents" }).waitFor();
  assert.equal(await include.count(), 0, "a rewrite cannot be treated as an append");
  assert.equal(await notes.inputValue(), "My revised memory");
  await memory.getByRole("button", { name: "Use saved" }).tap();
  assert.equal(app.memory(id).text, "Different file contents");

  const twoTeams = "## Alpha\n- Mondays\n## Beta\n";
  const editedTeams = twoTeams.replace("## Beta", "- Fridays\n## Beta");
  app.saveMemory(id, twoTeams, app.memory(id).version);
  await memory.getByRole("button", { name: "Refresh" }).tap();
  await memory.locator(".instructions-view").filter({ hasText: "Alpha" }).waitFor();
  await edit(memory);
  await notes.fill(editedTeams);
  await remember("Mondays");
  await save(memory);
  await include.tap();
  await save(memory);
  await memory.locator(".instructions-view").filter({ hasText: "Fridays" }).waitFor();
  assert.equal(app.memory(id).text, editedTeams + "- Mondays\n", "both sections have their own Mondays entry");

  assert.deepEqual([...errors, ...second.errors], []);
  await ctx.close();
  await second.ctx.close();
  console.log("Concurrent owner edits passed");
} catch (error) {
  for (const [i, ctx] of browser.contexts().entries()) await shot(ctx.pages()[0], "edits-fail-" + i).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await fx.close();
}
