/** #11. A valid new pairing in the same browser cannot inherit another person's drafts. */
import assert from "node:assert/strict";
import { fixture, playwright } from "./fixture.mjs";

const fx = await fixture({ states: "" });
const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();
const owner = fx.app.primaryOwnerId;
const member = fx.app.createUser("Taylor", "member").id;
const agent = fx.app.registry.byPath("Projects/Website Relaunch").def.id;
const path = "/api/bots/" + agent + "/messages";

async function pair(ctx, user) {
  const result = await ctx.request.post(fx.origin + "/api/pair", {
    data: { code: fx.server.createPairingCode(user), name: "Sample phone" }, headers: { "X-Peers": "1" },
  });
  assert.equal(result.status(), 200);
}

try {
  const { thread_id } = await fx.app.send({ botId: agent, text: "A conversation everyone can read" });
  await fx.engine.idle();
  const hash = "#/chat/" + agent + "/" + thread_id;
  const baseline = fx.app.conversations.list(agent).length;
  for (const scenario of ["tab", "send", "foreground"]) {
    const { page, ctx, errors } = await fx.connect(browser, {
      hash, isMobile: true, hasTouch: true, reducedMotion: "reduce",
    });
    try {
      const pane = page.locator(".bot-pane:visible");
      const input = pane.locator(".composer textarea");
      const current = pane.locator(".conv-current");
      const name = "unsent.txt";
      await input.fill("Private text draft");
      await current.tap();
      await pane.locator(".conv-row-new .conv-open").tap();
      await pane.locator(".composer-add").tap();
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator(".menu:visible button").filter({ hasText: /^Attach image or file/ }).tap(),
      ]);
      await picker.setFiles({ name, mimeType: "text/plain", buffer: Buffer.from("Sample file") });
      await pane.locator(".att-name").filter({ hasText: name }).waitFor();
      const send = pane.locator(".send-btn");
      assert.ok(await send.isEnabled());
      assert.equal(await input.inputValue(), "");

      if (scenario === "tab") {
        await current.tap();
        const local = pane.locator(".conv-row-draft .conv-open").filter({ hasText: name });
        await local.waitFor();
        await pair(ctx, owner);
        const same = page.waitForResponse(r => new URL(r.url()).pathname === "/api/state");
        const other = await ctx.newPage();
        await other.goto(fx.origin, { waitUntil: "domcontentloaded" });
        assert.equal((await same).status(), 200, "another tab for the same person keeps the draft");
        await local.waitFor();
        await pair(ctx, member);
        await Promise.all([
          page.waitForEvent("domcontentloaded"),
          other.reload({ waitUntil: "domcontentloaded" }),
        ]);
      } else {
        // No other document broadcasts the change. The next send, or an
        // ordinary return to the foreground, has to reject the previous view.
        await pair(ctx, member);
        const [rejected] = await Promise.all([
          page.waitForResponse(r => new URL(r.url()).pathname === (scenario === "send" ? path : "/api/state")),
          page.waitForEvent("domcontentloaded"),
          scenario === "send" ? send.tap() : page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
        ]);
        assert.equal(rejected.status(), 401);
      }
      await page.locator(".rooms-home").waitFor();
      assert.equal((await (await ctx.request.get(fx.origin + "/api/state")).json()).user.id, member);
      assert.equal(fx.app.conversations.list(agent).length, baseline, "no draft was dispatched");
      await page.evaluate(hash => { location.hash = hash; }, hash);
      await input.waitFor();
      assert.equal(await input.inputValue(), "");
      assert.equal(await pane.locator(".att-chip").count(), 0);
      await current.tap();
      await pane.locator(`.conv-row[data-thread-id="${thread_id}"]`).waitFor();
      assert.equal(await pane.locator(".conv-row-draft").count(), 0);
      assert.deepEqual(errors, []);
      console.log("Reader change clears drafts on " + scenario);
    } finally { await ctx.close(); }
  }
} finally {
  await browser.close();
  await fx.close();
}
