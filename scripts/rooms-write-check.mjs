/** Rooms New. A retry names the original write. Check the actual files and the requests, not just the wording. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const base = "#+title: Field notes\r\n\r\n* Earlier\r\n:PROPERTIES:\r\n:ID: older\r\n:END:\r\n";
const target = "Inbox/Field notes.org";
const deferred = () => {
  let resolve;
  const ready = new Promise((done) => { resolve = done; });
  const timer = setTimeout(() => resolve(false), 8000);
  return { ready, done: () => { clearTimeout(timer); resolve(true); } };
};
const deadline = setTimeout(() => { throw new Error("Rooms save journeys exceeded 200 seconds"); }, 200_000);
const endpoint = /\/api\/capture$/;
const status = /\/api\/capture\/status\?/;

async function run(engine, browser) {
  async function check(name, exercise) {
    const fx = await fixture({ prepare(root) { writeFileSync(join(root, target), base); } });
    const { page, errors, ctx } = await fx.connect(browser, { isMobile: true, hasTouch: true });
    const sheet = page.locator(".rc-sheet");
    const words = sheet.locator(".rc-input");
    const primary = sheet.locator(".rc-primary");
    const button = (name) => sheet.getByRole("button", { name, exact: true });
    const preview = () => sheet.locator(".rc-exact").waitFor();
    const open = async () => {
      await page.locator(".tab-new:visible").first().click();
      await words.waitFor();
    };
    const close = async () => {
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
    };
    const usePage = async () => {
      await sheet.locator(".rc-dest").click();
      await sheet.locator(".rc-filter").fill("Field notes");
      await sheet.locator(".rc-option", { hasText: "Field notes" }).last().click();
      await sheet.locator(".rc-dest", { hasText: "Field notes" }).waitFor();
    };
    const file = (path = target) => join(fx.vault, path);
    const unloadPrompt = () => page.evaluate(() => !dispatchEvent(new Event("beforeunload", { cancelable: true })));
    const writes = [], checks = [], asks = [], undos = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (req.method() === "GET" && status.test(req.url())) checks.push(url.searchParams.get("id"));
      if (req.method() !== "POST") return;
      if (endpoint.test(url.pathname)) writes.push(req.postDataJSON());
      if (/\/api\/bots\/[^/]+\/messages$/.test(url.pathname)) asks.push(req.postDataJSON());
      if (url.pathname === "/api/capture/undo") undos.push(req.postDataJSON());
    });
    try {
      await open();
      await exercise({ fx, page, sheet, words, primary, button, file, preview, open, close, usePage, unloadPrompt, writes, checks, asks, undos });
      assert.deepEqual(errors, []);
      console.log(engine, "✔", name);
    } catch (err) {
      console.error(engine, name, await sheet.innerText({ timeout: 500 }).catch(() => "Closed"));
      await shot(page, "write-failure-" + engine).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
      await fx.close();
    }
  }

  await check("one key after a missing write, restored through a second draft", async (x) => {
    const { page, sheet, words, primary, file, preview, button, close, open, unloadPrompt, writes, checks, asks } = x;
    await page.route(endpoint, (route) => route.abort("connectionreset"), { times: 1 });
    await words.fill("Café garden");
    await preview();
    assert.equal(await unloadPrompt(), true, "an ordinary draft is also protected");
    await primary.click();
    await button("Retry this save").waitFor();
    assert.equal(await primary.innerText(), "Check previous save");
    assert.equal(existsSync(file("Inbox/Café garden.md")), false);
    await close();
    await open();
    assert.match(await sheet.locator(".rc-unsent-head").innerText(), /needs confirmation/);
    await words.fill("Later idea");
    await sheet.locator(".rc-field-input").fill("My title");
    await button("Restore").click();
    await button("Retry this save").waitFor();
    assert.equal(await words.inputValue(), "Café garden");
    await button("Retry this save").click();
    await sheet.locator(".rc-receipt").waitFor();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], writes[1], "retry the exact request, including id and version");
    assert.deepEqual(checks, Array(3).fill(writes[0].id), "lost, restored, and explicit retry each check the same save");
    assert.match(readFileSync(file(writes[0].draft.path), "utf8"), /Café garden/);
    assert.equal(asks.length, 0);
    await close();
    assert.equal(await unloadPrompt(), true, "the other parked draft has no durable copy");
    await open();
    await button("Restore draft").click();
    assert.equal(await words.inputValue(), "Later idea");
    assert.equal(await sheet.locator(".rc-field-input").inputValue(), "My title");
    await words.fill("");
    assert.equal(await unloadPrompt(), false);
  });

  await check("a dropped append and a dropped Undo both reconcile without replay", async (x) => {
    const { page, sheet, words, primary, button, file, usePage, preview, checks, writes, undos, asks } = x;
    const afterCommit = async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort("connectionreset");
    };
    await page.route(endpoint, afterCommit, { times: 1 });
    await page.route(/\/api\/capture\/undo$/, afterCommit, { times: 1 });
    await words.fill("Visit the old pier\nCarry spare paper");
    await usePage();
    await sheet.locator(".rc-field-input").fill("Friday walk");
    await preview();
    await primary.click();
    await button("Undo").waitFor();
    const first = readFileSync(file(), "utf8");
    assert.ok(first.startsWith(base));
    assert.match(first, /\* Friday walk\r\nVisit the old pier\r\nCarry spare paper/);
    assert.equal(first.split("Friday walk").length, 2);
    assert.equal(asks.length, 0);
    assert.equal(writes.length, 1);
    await button("Undo").click();
    await button("Edit the note").waitFor();
    assert.deepEqual(undos, [{ id: writes[0].id }]);
    assert.deepEqual(checks, [writes[0].id, writes[0].id]);
    assert.equal(readFileSync(file(), "utf8"), base);
    await button("Edit the note").click();
    assert.equal(await words.inputValue(), "Visit the old pier\nCarry spare paper");
    assert.equal(await sheet.locator(".rc-field-input").inputValue(), "Friday walk");
  });

  await check("three tasks survive reload and a blocked Undo opens an exact comparison", async (x) => {
    const { page, words, primary, button, file, sheet, usePage, preview, writes, asks, fx } = x;
    const jobs = ["Buy primer", "Choose paint", "Bring two brushes"];
    await sheet.locator("#rc-mode-tasks").click();
    await words.fill(jobs[0]);
    await usePage();
    assert.equal(await sheet.locator(".rc-dest-main").innerText(), "Inbox / Field notes.org");
    assert.equal(await sheet.locator(".rc-dest-sub").innerText(), "1 Org heading");
    await words.fill(jobs.join("\n"));
    await preview();
    assert.equal(await sheet.locator(".rc-dest-sub").innerText(), "3 Org headings");
    assert.equal(await primary.innerText(), "Add 3 tasks");
    await primary.click();
    await button("Undo").waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].draft.items, jobs);
    assert.deepEqual(asks, []);
    const added = base + "\r\n" + jobs.map((job) => "* TODO " + job + "\r\n").join("");
    assert.equal(readFileSync(file(), "utf8"), added);
    const changed = added + "\r\n* Later edit by somebody else\r\n";
    writeFileSync(file(), changed);
    fx.app.scan();
    await button("Undo").click();
    await button("Review change").waitFor();
    assert.equal(readFileSync(file(), "utf8"), changed);
    await button("Review change").click();
    const review = page.locator(".rooms-change");
    await review.getByText(/Later edit by somebody else/).first().waitFor();
    await review.getByRole("button", { name: "Open note" }).click();
    await page.locator(".page-body").getByText(/Buy primer/).first().waitFor();
    await page.reload();
    for (const job of jobs) await page.locator(".page-body").getByText(job, { exact: false }).first().waitFor();
    assert.equal(readFileSync(file(), "utf8"), changed);
    assert.equal(writes.length, 1);
  });

  await check("unknown stays unknown, then a late first receipt wins", async (x) => {
    const { page, words, primary, file, sheet, preview, button, writes, checks } = x;
    await page.route(endpoint, async (route) => { await route.fetch(); await route.abort("connectionreset"); }, { times: 1 });
    await page.route(status, (route) => route.fulfill({ json: { state: "unknown" } }), { times: 1 });
    await words.fill("Check original");
    await preview();
    await primary.click();
    await button("Check again").waitFor();
    assert.equal(await button("Retry this save").count(), 0);
    await primary.click();
    await sheet.locator(".rc-receipt").waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(checks, [writes[0].id, writes[0].id]);
    assert.ok(existsSync(file(writes[0].draft.path)));
  });

  await check("changing words while preview is pending cancels the queued submit", async (x) => {
    const { page, words, primary, sheet, writes, file } = x;
    const gate = deferred(), entered = deferred();
    await page.route(/\/api\/capture\/preview$/, async (route) => {
      entered.done();
      await gate.ready;
      await route.continue().catch(() => {});
    }, { times: 1 });
    try {
      await words.fill("This is obsolete");
      await primary.click();
      assert.equal(await entered.ready, true);
      await words.fill("Keep this instead");
    } finally { gate.done(); }
    await sheet.locator(".rc-exact").filter({ hasText: "Keep this instead" }).waitFor();
    assert.deepEqual(writes, []);
    assert.equal(await primary.getAttribute("aria-disabled"), null);
    await primary.click();
    await sheet.locator(".rc-receipt").waitFor();
    assert.equal(writes.length, 1);
    assert.ok(!existsSync(file("Inbox/This is obsolete.md")));
    assert.ok(existsSync(file("Inbox/Keep this instead.md")));
  });

  await check("new target required after the chosen destination moves", async (x) => {
    const { words, primary, usePage, file, sheet, writes, open, close, fx } = x;
    await words.fill("Keep where I put it");
    await usePage();
    await close();
    renameSync(file(), file("Inbox/Changed.org"));
    fx.app.scan();
    await open();
    await sheet.getByText(/isn't available any more/).waitFor();
    assert.equal(await words.inputValue(), "Keep where I put it");
    assert.equal(await primary.innerText(), "Choose where to save");
    await primary.click();
    await sheet.locator(".rc-option").first().waitFor();
    assert.deepEqual(writes, []);
  });

  await check("restoring an unconfirmed question keeps the first message key and the newer note", async (x) => {
    const { page, words, primary, sheet, asks, writes, close, open, button } = x;
    await sheet.locator("#rc-mode-ask").click();
    await words.fill("List the bookshops near the pier");
    await page.route(/\/api\/bots\/[^/]+\/messages$/, async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort("connectionreset");
    }, { times: 1 });
    await page.clock.fastForward(500);
    await primary.click();
    await button("Send again").waitFor();
    await close();
    await open();
    await words.fill("Another thought");
    await button("Restore question").click();
    assert.equal(await words.inputValue(), "List the bookshops near the pier");
    await primary.click();
    await sheet.waitFor({ state: "detached" });
    await page.locator(".bot-pane:visible").getByText("List the bookshops near the pier", { exact: true }).first().waitFor();
    assert.equal(asks.length, 2);
    assert.ok(asks[0].client_key);
    assert.deepEqual(asks[1], asks[0]);
    assert.deepEqual(writes, []);
    await page.locator(".bot-pane:visible [aria-label=\"Back\"]:visible, .bot-pane:visible [aria-label=\"Close chat\"]:visible").first().click();
    await open();
    await button("Restore draft").click();
    assert.equal(await words.inputValue(), "Another thought");
  });
}

try {
  for (const engine of process.env.ROOMS_BROWSER ? [process.env.ROOMS_BROWSER] : ["chromium", "webkit"]) {
    const browser = await playwright()[engine].launch();
    try { await run(engine, browser); }
    finally { await browser.close(); }
  }
} finally { clearTimeout(deadline); }
