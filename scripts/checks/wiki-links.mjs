/** #39. A note can load before the tree, and its targets can change during a visit. */
import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const folder = "Projects/Website Relaunch";
const note = folder + "/Start here.md";
const org = folder + "/Studio report.org";
const future = folder + "/New review.md";
const hash = "#/p/" + note.split("/").map(encodeURIComponent).join("/");
const fx = await fixture({
  states: "",
  prepare(root) {
    writeFileSync(join(root, note), [
      "# Start here", "", "[[Launch plan|Read the plan]] and [[Studio report|Read the report]].", "",
      "[[New review|Next review]] and [[Elsewhere/Launch plan|Wrong folder]].", "",
      "![[Homepage wireframe.png|Website sketch]]", "",
    ].join("\n"));
    writeFileSync(join(root, org), "#+title: Studio report\n\nReport from an Org file.\n");
  },
});
const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();

async function delayedTree(options) {
  const release = Promise.withResolvers();
  const session = await fx.connect(browser, {
    hash, reducedMotion: "reduce", ...options,
    init: async page => {
      if (options.isMobile) await installPosture({ standalone: true, safe: { right: 84, bottom: 34 } })(page);
      await page.addInitScript(() => {
        window.treeChanges = 0;
        window.EventSource = class extends EventSource {
          constructor(...args) {
            super(...args);
            this.addEventListener("tree.changed", () => window.treeChanges++);
          }
        };
      });
      await page.route("**/api/tree", async route => {
        await release.promise;
        await route.continue();
      }, { times: 1 });
    },
  });
  return { ...session, release: release.resolve };
}

try {
  const desk = await delayedTree({ width: 1440, height: 900 });
  const { page } = desk;
  const body = page.locator(".md.page-body");
  const plan = body.getByRole("link", { name: "Read the plan" });
  const report = body.getByRole("link", { name: "Read the report" });
  const review = body.getByRole("link", { name: "Next review" });
  try {
    await plan.waitFor();
    assert.equal(await plan.getAttribute("title"), "Loading files…");
    await plan.focus();
    const original = await plan.elementHandle();
    const stream = page.waitForResponse(r => new URL(r.url()).pathname === "/api/events");
    desk.release();
    await stream;
    await body.locator('a[title="Projects/Website Relaunch/Launch plan.md"]').waitFor();
    await body.locator('img[alt="Website sketch"]').waitFor();
    assert.ok(await original.evaluate(el => el.isConnected && el === document.activeElement));
    assert.equal(await report.getAttribute("title"), org);
    assert.equal(await body.locator("a.missing").count(), 2);
    await shot(page, "ready");

    // An external create and rename change only the resolved links.
    writeFileSync(join(fx.vault, future), "# New review\n\nFirst draft.\n");
    fx.app.scan();
    await body.locator('a[title="Projects/Website Relaunch/New review.md"]').waitFor();
    assert.equal(await review.getAttribute("title"), future);
    // Another file list is on its way when the file is renamed. Let the
    // real refresh timer fire before returning that older snapshot.
    const captured = Promise.withResolvers();
    const releaseOld = Promise.withResolvers();
    await page.route("**/api/tree", async route => {
      const response = await route.fetch();
      captured.resolve(response);
      await releaseOld.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      fx.app.bus.publish("tree.changed");
      const old = await Promise.race([captured.promise, new Promise((_, reject) => {
        setTimeout(() => reject(new Error("No tree refresh")), 8000).unref();
      })]);
      assert.ok((await old.text()).includes(future));
      const changes = await page.evaluate(() => window.treeChanges);
      renameSync(join(fx.vault, future), join(fx.vault, folder, "Archive copy.md"));
      fx.app.scan();
      await page.waitForFunction(n => window.treeChanges > n, changes);
      await page.clock.fastForward(350);
    } finally { releaseOld.resolve(); }
    await body.locator("a.missing").filter({ hasText: "Next review" }).waitFor();
    assert.ok(await original.evaluate(el => el.isConnected && el === document.activeElement));
    await review.click();
    await page.getByText(/No matching heading or page for .New review/).waitFor();
    assert.equal(new URL(page.url()).hash, hash);
    await plan.click();
    await page.waitForFunction(() => decodeURIComponent(location.hash).endsWith("/Launch plan.md"));
    assert.deepEqual(desk.errors, []);
  } finally {
    desk.release();
    await desk.ctx.close();
  }

  const phone = await delayedTree({ width: 466, height: 678, hasTouch: true, isMobile: true });
  try {
    const early = phone.page.getByRole("link", { name: "Read the report" });
    await early.tap();
    assert.equal(await early.getAttribute("aria-busy"), "true");
    phone.release();
    await phone.page.getByText("Report from an Org file.", { exact: true }).waitFor();
    assert.equal(decodeURIComponent(new URL(phone.page.url()).hash), "#/p/" + org);
    assert.deepEqual(phone.errors, []);
  } finally {
    phone.release();
    await phone.ctx.close();
  }

  const agent = fx.app.registry.byPath(folder);
  const { thread_id } = await fx.app.send({ botId: agent.def.id, text: "Read [[New review|Review from chat]]." });
  await fx.engine.idle();
  const chat = await fx.connect(browser, { width: 1440, height: 900,
    hash: "#/chat/" + agent.def.id + "/" + thread_id });
  try {
    const thread = chat.page.locator(".bot-pane .thread");
    const link = thread.locator("a.wiki").filter({ hasText: "Review from chat" }).first();
    await thread.locator("a.wiki.missing").first().waitFor();
    const draft = chat.page.locator(".bot-pane .composer textarea");
    await draft.fill("Unsent reply");
    await draft.evaluate(el => el.setSelectionRange(2, 6));
    const oldLink = await link.elementHandle();
    writeFileSync(join(fx.vault, future), "# New review\n\nChat destination.\n");
    fx.app.scan();
    await thread.locator('a[title="Projects/Website Relaunch/New review.md"]').first().waitFor();
    assert.ok(await oldLink.evaluate(el => el.isConnected));
    assert.deepEqual(await draft.evaluate(el => [el.value, el.selectionStart, el.selectionEnd]), ["Unsent reply", 2, 6]);
    await link.click();
    await chat.page.getByText("Chat destination.", { exact: true }).waitFor();
    assert.deepEqual(chat.errors, []);
  } finally { await chat.ctx.close(); }
  console.log("Wiki links resolve on late trees, live edits, early taps and chat updates");
} finally {
  await browser.close();
  await fx.close();
}
