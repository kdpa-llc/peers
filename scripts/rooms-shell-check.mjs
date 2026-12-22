/** Rooms navigation and draft retention, with a fresh example vault on each engine. */
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const folder = "Projects/Website Relaunch";
const target = folder + "/Trial 30.md";
const original = "# Trial 30\r\n\r\nInitial copy\r\n";
const moved = folder + "/Moved example.md";
const timeout = setTimeout(() => { throw new Error("Shell checks exceeded 180 seconds"); }, 180_000);

async function run(engine) {
  const fx = await fixture({ prepare(vault) {
    for (let i = 1; i <= 38; i++) writeFileSync(join(vault, folder, "Trial " + i + ".md"), i === 30 ? original : "# Trial " + i + "\n");
  } });
  const browser = await playwright()[engine].launch();
  const { page, errors, ctx } = await fx.connect(browser, { width: 393, height: 852, hasTouch: true, isMobile: true });
  const tab = (key) => page.locator(".tabbar [data-tab=" + key + "]");
  const tree = page.locator(".tree-pane .tree-scroll");
  const row = (path) => tree.locator('.room-file-item .tree-row[data-path="' + path + '"]');
  const active = (path) => page.waitForFunction((p) => document.activeElement?.dataset.path === p, path);
  const heading = page.locator(".room-directory-heading h1");
  const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const note = page.locator(".room-page-name h1");
  const edit = page.locator(".room-page-name .edit-btn");
  const body = page.locator(".page-editor-input");
  const save = page.locator(".page-editor-actions .primary");
  const returnToDraft = page.getByRole("button", { name: "Return to my draft" });
  const checkText = () => readFileSync(join(fx.vault, target), "utf8");
  const topic = (label) => console.log(engine, "✔", label);
  const fileMenu = async (path, action) => {
    await row(path).locator("..").locator(".row-more").click();
    await page.locator(".menu:visible").getByText(action, { exact: true }).click();
  };
  try {
    await page.locator(".room-choice").first().waitFor();
    assert.equal(await page.locator(".tabbar .tab-item:not(.tab-new)").count(), 4);
    await tab("tasks").click();
    await page.locator(".rooms-tasks").waitFor();
    assert.equal(await tab("tasks").getAttribute("aria-current"), "page");
    await tab("files").click();
    await row("Projects").waitFor();
    assert.match(await tree.innerText(), /New notes go here/);
    await row("Projects").click();
    await row(folder).click();
    await row(target).scrollIntoViewIfNeeded();
    await frame();
    const position = await tree.evaluate((el) => el.scrollTop);
    assert.ok(position > 250);
    assert.equal(await heading.innerText(), "Website Relaunch");
    const key = await page.evaluate(() => JSON.stringify(history.state));
    assert.ok(!key.includes("Website") && !key.includes("Projects"));
    await row(target).click();
    await note.waitFor();
    assert.equal(await note.innerText(), "Trial 30");
    const comment = page.locator(".room-note-comment");
    await comment.click();
    await page.locator(".dock.is-active").waitFor();
    await page.locator(".dock .comment-btn").click();
    await page.locator(".room-chat-link").waitFor();
    assert.equal(checkText(), original);
    await page.goBack();
    await active(target);
    await frame();
    const restored = await tree.evaluate((el) => el.scrollTop);
    assert.ok(Math.abs(restored - position) < 2, "return to row at " + position + ", got " + restored);
    await page.goBack();
    await active(folder);
    assert.equal(await heading.innerText(), "Projects");
    await page.goForward();
    await row(target).waitFor();
    await page.locator(".room-parent").click();
    await active(folder);
    await page.locator(".room-parent").click();
    await active("Projects");
    topic("Tasks → Files, nested folders, comment mode, Back and Forward restore focus and scroll");

    await row("Projects").click();
    await row(folder).click();
    await row(target).click();
    await edit.click();
    const text = (await body.inputValue()) + "Not sent\n";
    await body.fill(text);
    await page.locator(".head-back-btn:visible").click();
    await active(target);
    assert.equal(checkText(), original);
    await row(target).click();
    await returnToDraft.click();
    assert.equal(await body.inputValue(), text);
    assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]).includes("Not sent")), false);
    const after = text + "After pressing Save\n";
    let release;
    const gate = new Promise((ok) => { release = ok; });
    const limit = setTimeout(() => release(), 8000);
    let dispatched;
    const sent = new Promise((ok) => { dispatched = ok; });
    await page.route(/\/api\/file$/, async (route) => {
      const res = await route.fetch();
      dispatched();
      await gate;
      await route.fulfill({ response: res });
    }, { times: 1 });
    try {
      await save.click();
      await Promise.race([sent, gate]);
      await body.fill(after);
    } finally { release(); clearTimeout(limit); }
    await page.getByText(/^Earlier edits saved\. Newer changes/).waitFor();
    assert.equal(await body.inputValue(), after);
    assert.equal(checkText(), text.replaceAll("\n", "\r\n"));
    await body.fill(text);
    assert.ok(await save.isDisabled(), "the confirmed text is now the saved baseline");
    await body.fill(original.replaceAll("\r\n", "\n"));
    assert.ok(await save.isEnabled(), "reverting to older text is also an edit");
    await body.fill(after);
    await save.click();
    await note.waitFor();
    assert.equal(checkText(), after.replaceAll("\n", "\r\n"));
    assert.equal(await returnToDraft.count(), 0);
    topic("Back keeps a local draft, delayed Save preserves newer input, CRLF survives both writes");

    await page.locator('.page-head [aria-label="More"]').click();
    await page.locator(".menu:visible").getByText("Reveal in Files", { exact: true }).click();
    await active(target);
    await fileMenu(target, "Move to…");
    await page.locator(".modal:visible input").first().fill(moved);
    await page.locator(".modal:visible").getByRole("button", { name: "Move", exact: true }).click();
    await row(moved).waitFor();
    assert.equal(existsSync(join(fx.vault, target)), false);
    assert.equal(readFileSync(join(fx.vault, moved), "utf8"), after.replaceAll("\n", "\r\n"));
    await fileMenu(moved, "Delete");
    await page.locator(".modal:visible").getByRole("button", { name: "Delete", exact: true }).click();
    await row(moved).waitFor({ state: "detached" });
    assert.equal(existsSync(join(fx.vault, moved)), false);
    await page.locator(".room-parent").click();
    await heading.filter({ hasText: "Projects" }).waitFor();
    await page.locator(".room-parent").click();
    await page.locator(".room-deleted").click();
    const deleted = page.locator(".deleted-row").filter({ hasText: "Moved example" });
    await deleted.getByRole("button", { name: "Bring back" }).click();
    await note.filter({ hasText: /Trial 30/ }).waitFor();
    assert.equal(readFileSync(join(fx.vault, moved), "utf8"), after.replaceAll("\n", "\r\n"));
    await page.locator(".head-back-btn:visible").click();
    await row("Projects").waitFor();
    topic("Reveal, Move, Delete and Bring back preserve the exact bytes in the right folder");

    await tab("agents").click();
    await page.locator(".room-team-toggle").click();
    await page.locator('#room-team-filter-list [data-group="Areas"]').click();
    await page.locator(".tree-pane .agent-main").filter({ hasText: "Finances" }).waitFor();
    assert.equal(await page.locator(".tree-pane .agent-main").filter({ hasText: "Website Relaunch" }).count(), 0);
    await page.locator('#room-team-filter-list [data-filter="all"]').click();
    await page.locator(".tree-pane .agent-main").filter({ hasText: "Website Relaunch" }).waitFor();
    assert.deepEqual(errors, []);
    topic("Team filters switch in place without opening chat");

    const yard = "Projects/Garden beds.org";
    const contents = readFileSync(join(fx.vault, yard), "utf8");
    const posts = [];
    const countSends = (r) => {
      if (r.method() === "POST" && r.url().endsWith("/messages")) posts.push(r.method());
    };
    page.on("request", countSends);
    const garden = page.locator(".tree-pane .agent-main").filter({ hasText: "Garden beds" });
    const gardenChat = page.getByRole("button", { name: "Chat with Garden beds", exact: true });
    await tree.evaluate((el) => { el.scrollTop = 50; });
    const top = await tree.evaluate((el) => el.scrollTop);
    await garden.focus();
    await garden.press("Enter");
    await page.locator(".room-page-name h1").filter({ hasText: "Garden beds" }).waitFor();
    assert.ok(decodeURIComponent(new URL(page.url()).hash).endsWith(yard));
    await page.locator(".head-back-btn:visible").click();
    await garden.waitFor();
    await frame();
    assert.equal(await garden.evaluate((el) => document.activeElement === el), true);
    assert.equal(await tree.evaluate((el) => el.scrollTop), top);
    topic("the assigned page opens by name and Back restores the Team row and scroll");

    const legacy = await fx.connect(browser, { rooms: "off", width: 393, height: 852, hasTouch: true, isMobile: true });
    try {
      legacy.page.on("request", countSends);
      await tab("home").tap();
      for (const p of [legacy.page, page]) {
        const search = p.getByRole("button", { name: "Search", exact: true });
        await search.tap();
        await p.locator(".cb-input:focus").waitFor({ timeout: 8_000 });
        await p.keyboard.press("Escape");
        await p.locator(".cb-input:visible").waitFor({ state: "hidden" });
        if (p === page) {
          await tab("agents").tap();
          await gardenChat.tap();
        } else {
          const face = p.locator(".team-face").filter({ hasText: "Garden beds" });
          await face.waitFor();
          const box = await face.boundingBox();
          assert.ok(box && box.x >= 393, "the quiet agent starts beyond the first strip viewport");
          await face.scrollIntoViewIfNeeded();
          await face.tap();
        }
        await p.locator(".bot-pane .composer textarea:visible").waitFor();
        assert.match(await p.locator(".bot-pane").innerText(), /Garden beds/);
        await p.locator('.bot-pane [aria-label="Back"]:visible').click();
      }
      await gardenChat.waitFor();
      await frame();
      assert.equal(await gardenChat.evaluate((el) => document.activeElement === el), true);
      assert.deepEqual(posts, []);
      assert.equal(readFileSync(join(fx.vault, yard), "utf8"), contents);
      assert.deepEqual(legacy.errors, []);
      assert.deepEqual(errors, []);
      topic("Search takes one tap in either design, quiet chat takes Team + Chat or a strip scroll + tap");
    } finally {
      await legacy.ctx.close();
    }
  } catch (error) {
    await shot(page, "shell-failed-" + engine).catch(() => {});
    throw error;
  } finally {
    await ctx.close();
    await browser.close();
    await fx.close();
  }
}

try {
  for (const engine of process.env.ROOMS_BROWSER ? [process.env.ROOMS_BROWSER] : ["chromium", "webkit"]) await run(engine);
} finally { clearTimeout(timeout); }
