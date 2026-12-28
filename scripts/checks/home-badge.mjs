/** #37. Exercise the installed-app badge against the real Home and a disposable vault. */
import assert from "node:assert/strict";
import { fixture, installPosture, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const fx = await fixture({ states: "Projects/Q1 Tax Filing=waiting;Areas/Finances=replied" });
const browser = await playwright()[engine].launch();
const { app } = fx;
const owner = app.primaryOwnerId;
const member = app.createUser("Jo", "member").id;
const agent = app.registry.list().find(b => b.path === "Projects/Website Relaunch").def.id;
let proposal = true;
app.assistants.proposals.list = id => proposal && id === owner ? [{
  id: "p1", path: "Projects/Notes.md", summary: "Check the proposed notes", state: "pending",
  label: "Notes", client: "local", expires_at: fx.clock.now().getTime() + 3600_000,
}] : [];

async function device(user, hash = "#/today", delayStream) {
  return fx.connect(browser, {
    user, hash, width: 466, height: 678, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    reducedMotion: "reduce",
    init: async page => {
      if (delayStream) await page.route("**/api/events*", async route => {
        await delayStream;
        await route.continue();
      });
      await installPosture({ standalone: true, safe: { right: 84, bottom: 34 } })(page);
      await page.addInitScript(() => {
        window.writes = [];
        window.failNext = false;
        Object.defineProperties(navigator, {
          setAppBadge: { value: async n => {
            if (window.failNext) {
              window.failNext = false;
              throw new Error("Temporary badge failure");
            }
            window.writes.push(n);
          } },
          clearAppBadge: { value: async () => { window.writes.push(0); } },
        });
      });
    },
  });
}

async function expectBadge(page, count, title) {
  await page.waitForFunction(n => window.writes.at(-1) === n, count);
  await page.waitForFunction(text => document.querySelector(".home-title")?.textContent === text, title);
  if (count) assert.equal(await page.locator(".duo-rail-badge").textContent(), String(count));
  else assert.equal(await page.locator(".duo-rail-badge").count(), 0);
}

try {
  const { page, errors } = await device(owner);
  await expectBadge(page, 1, "1 assistant review");
  assert.equal(await page.locator(".room-main .conn-home-row").count(), 1);
  assert.equal(await page.locator(".room-activity .room-row").count(), 2, "wait and reply still visible as activity");
  const shortcut = page.locator(".duo-rail-needs");
  assert.equal(await shortcut.getAttribute("aria-label"), "1 assistant review");
  assert.equal(await shortcut.getAttribute("data-bot"), null, "an unrelated reply cannot stand in for an assistant");
  await shot(page, "assistant-review-" + engine);
  await shortcut.click();
  await page.waitForFunction(() => document.activeElement?.classList.contains("conn-home-row"));

  // The worker can change the badge while the phone is asleep. Foregrounding
  // must restore the same Home count even if no work changed.
  await page.evaluate(() => {
    window.writes.push(17);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expectBadge(page, 1, "1 assistant review");
  await page.evaluate(() => { window.failNext = true; });
  app.updateBot(agent, { needs_review: true });
  await page.waitForFunction(() => !window.failNext);
  app.bus.publish("today.changed", {});
  await expectBadge(page, 2, "2 need attention");
  const other = await device(member);
  await expectBadge(other.page, 0, "No decisions waiting");
  assert.equal(await other.page.locator(".conn-home-row").count(), 0);
  assert.ok((await other.page.evaluate(() => window.writes)).every(n => !n), "owner decisions never reach member badge");
  // Hold the first live handshake until after the review is resolved. The
  // event between the initial read and subscription must be replayed.
  const stream = Promise.withResolvers();
  const settings = await device(owner, "#/settings", stream.promise);
  await settings.page.waitForFunction(() => window.writes.at(-1) === 2);
  proposal = false;
  app.updateBot(agent, { needs_review: false, if_version: app.botDetail(agent).version });
  stream.resolve();
  await expectBadge(page, 0, "No decisions waiting");
  await settings.page.waitForFunction(() => window.writes.at(-1) === 0);
  // The old Home snapshot is already on the wire when the next phone adds
  // a review. The live update must start a new read that supersedes it.
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = Promise.withResolvers();
  await page.route("**/api/today*", async route => {
    const previous = await route.fetch();
    captured.resolve();
    await release.promise;
    await route.fulfill({ response: previous });
    done.resolve();
  }, { times: 1 });
  try {
    app.bus.publish("today.changed", {});
    await Promise.race([captured.promise, new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Missing Home read")), 8000).unref();
    })]);
    app.updateBot(agent, { needs_review: true });
    await expectBadge(page, 1, "1 needs attention");
  } finally {
    release.resolve();
  }
  await done.promise;
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expectBadge(page, 1, "1 needs attention");
  assert.deepEqual([...errors, ...other.errors, ...settings.errors], []);
  console.log("Home, Duo shortcut and installed-app badge agree for owners, members and background changes");
} catch (error) {
  for (const [i, ctx] of browser.contexts().entries()) {
    const p = ctx.pages()[0];
    if (!p) continue;
    console.error(await p.evaluate(() => ({ writes: window.writes, title: document.querySelector(".home-title")?.textContent })));
    await shot(p, "badge-failure-" + engine + "-" + i).catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
  await fx.close();
}
