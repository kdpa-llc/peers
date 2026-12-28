/** #40. Preferences are per reader, even on a phone in another time zone. */
import assert from "node:assert/strict";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const fx = await fixture({ states: "" });
const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();
const owner = fx.app.primaryOwnerId;
const member = fx.app.createUser("Taylor", "member");
const push = fx.app.push;
const endpoint = fx.origin + "/api/push/prefs";
const pacific = "America/Los_Angeles";
const berlin = { from: "22:00", to: "07:00", tz: "Europe/Berlin" };

async function open(user, options) {
  const session = await fx.connect(browser, {
    user, isMobile: true, hasTouch: true, reducedMotion: "reduce", ...options,
  });
  const { page } = session;
  await page.locator('#app button[aria-label="Settings"]:visible').tap();
  await page.locator('.rooms-settings-row[data-section="notifications"]').tap();
  const block = page.locator("#settings-notifications .push-quiet");
  await block.waitFor();
  return {
    ...session, block,
    from: block.getByLabel("Quiet hours from"),
    to: block.getByLabel("Quiet hours to"),
    zone: block.locator(".push-quiet-tz"),
    toggle: block.getByRole("switch", { name: "Quiet hours" }),
    use: block.getByRole("button", { name: /^Use / }),
    idle: () => page.locator('#settings-notifications [aria-busy="true"]').first().waitFor({ state: "hidden" }),
  };
}

async function revisitSettings(page) {
  await page.locator('.duo-rail-nav button[aria-label="Home"]').tap();
  await page.locator(".rooms-home").waitFor();
  await page.locator('#app button[aria-label="Settings"]:visible').tap();
}

try {
  push.updatePrefs(owner, { quiet: berlin });
  const first = await open(owner, { width: 466, height: 678, deviceScaleFactor: 2, timezoneId: pacific,
    init: installPosture({ standalone: true, safe: { right: 84, bottom: 34 } }) });
  const { page, from, to, zone, toggle, use, idle } = first;
  try {
    assert.equal(await from.inputValue(), berlin.from);
    assert.ok((await zone.innerText()).includes(berlin.tz));
    assert.equal(await use.innerText(), "Use " + pacific);
    await use.scrollIntoViewIfNeeded();
    assert.ok(await use.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.height >= 44 && r.right <= innerWidth - 84 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    await shot(page, "travel");
    await from.fill("23:15");
    await idle();
    const changed = { ...berlin, from: "23:15" };
    assert.deepEqual(push.getPrefs(owner).quiet, changed);
    await to.fill(changed.from);
    assert.equal(await to.inputValue(), changed.to);
    await from.fill("");
    assert.equal(await from.inputValue(), changed.from);
    assert.deepEqual(push.getPrefs(owner).quiet, changed);
    const otherPhone = await open(owner, { width: 382, height: 618, timezoneId: berlin.tz });

    // Hold an edit in transit, change a different switch, then select
    // the phone's clock. The first edit must reach the server first.
    const entered = page.waitForRequest(endpoint);
    const release = Promise.withResolvers();
    await page.route(endpoint, async route => {
      await release.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await to.fill("08:30");
      assert.equal((await entered).postDataJSON().quiet.tz, berlin.tz);
      // A visit to Home rebuilds Settings. The new editor must join the
      // same save even though its GET returned the previous time.
      await revisitSettings(page);
      await first.block.waitFor();
      assert.equal(await to.inputValue(), "08:30");
      assert.equal(await first.block.getAttribute("aria-busy"), "true");
      const reply = page.getByRole("switch", { name: "An agent replied" });
      const otherSaved = page.waitForResponse(r => r.url() === endpoint && r.request().postDataJSON().replies === false);
      await reply.tap();
      assert.equal((await otherSaved).status(), 200);
      await use.tap();
      assert.ok((await zone.innerText()).includes(pacific));
      assert.deepEqual(push.getPrefs(owner).quiet, changed);
    } finally { release.resolve(); }
    await idle();
    const moved = { ...changed, to: "08:30", tz: pacific };
    assert.deepEqual(push.getPrefs(owner).quiet, moved);
    assert.equal(push.getPrefs(owner).replies, false);
    assert.equal(await use.count(), 0);

    // The second device still shows Berlin. Its edits to both times are
    // based on the old window. Neither may silently undo the zone change.
    const resume = Promise.withResolvers();
    const stale = otherPhone.page.waitForResponse(endpoint);
    const dispatched = otherPhone.page.waitForRequest(endpoint);
    await otherPhone.page.route(endpoint, async route => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await otherPhone.from.fill("21:30");
      assert.deepEqual((await dispatched).postDataJSON().if_quiet, changed);
      await otherPhone.to.fill("06:00");
    } finally { resume.resolve(); }
    assert.equal((await stale).status(), 409);
    await otherPhone.idle();
    assert.ok((await otherPhone.zone.innerText()).includes(pacific));
    assert.equal(await otherPhone.from.inputValue(), moved.from);
    assert.equal(await otherPhone.to.inputValue(), moved.to);
    assert.deepEqual(push.getPrefs(owner).quiet, moved);
    await otherPhone.from.fill("23:30");
    await otherPhone.idle();
    assert.deepEqual(push.getPrefs(owner).quiet, { ...moved, from: "23:30" });
    assert.deepEqual(otherPhone.errors, []);
    await otherPhone.ctx.close();

    // Re-open the current values before simulating a transient failure.
    await revisitSettings(page);
    await first.block.waitFor();
    assert.equal(await from.inputValue(), "23:30");
    await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: "Save failed" } }), { times: 1 });
    await toggle.tap();
    await idle();
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    assert.ok(await from.isEnabled());
    assert.equal(await to.inputValue(), moved.to);
    assert.deepEqual(push.getPrefs(owner).quiet, { ...moved, from: "23:30" });

    // The opposite order. This GET leaves the server before a save
    // completes, but reaches the new editor after the queue has drained.
    const oldBlock = await first.block.elementHandle();
    const send = Promise.withResolvers();
    const saving = page.waitForRequest(endpoint);
    const overlap = async route => {
      if (route.request().url() === endpoint) {
        await send.promise;
        return route.continue();
      }
      const response = await route.fetch();
      assert.equal((await response.json()).prefs.quiet.from, "23:30");
      send.resolve();
      await page.waitForFunction(el => !el.hasAttribute("aria-busy"), oldBlock);
      await route.fulfill({ response });
    };
    await page.route("**/api/push**", overlap);
    try {
      await from.fill("22:45");
      await saving;
      await revisitSettings(page);
      await first.block.waitFor();
      assert.equal(await from.inputValue(), "22:45");
      assert.equal(push.getPrefs(owner).quiet.from, "22:45");
    } finally {
      send.resolve();
      await page.unroute("**/api/push**", overlap);
    }
    assert.deepEqual(first.errors, []);
  } finally { await first.ctx.close(); }

  const second = await open(member.id, { width: 320, height: 568, timezoneId: "Asia/Tokyo" });
  try {
    assert.equal(await second.page.getByRole("switch", { name: "Morning brief" }).count(), 0);
    assert.ok(await second.from.isDisabled());
    await second.toggle.tap();
    await second.idle();
    assert.deepEqual(push.getPrefs(member.id).quiet, { from: "22:00", to: "07:00", tz: "Asia/Tokyo" });
    assert.equal(await second.use.count(), 0);
    assert.equal(await second.page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    await second.toggle.tap();
    await second.idle();
    assert.equal(push.getPrefs(member.id).quiet, null);
    assert.equal(push.getPrefs(owner).quiet.tz, pacific);
    assert.deepEqual(second.errors, []);
  } finally { await second.ctx.close(); }
  console.log("Quiet hours retain the saved zone, support explicit moves, and recover failed writes.");
} finally {
  await browser.close();
  await fx.close();
}
