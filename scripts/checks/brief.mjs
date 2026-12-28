/**
 * Morning brief lifecycle: off by default, owner Settings controls, Home press hold
 * and non-interference with decisions/unread, phone collapse/expand persistence,
 * Ask about this opening the exact brief thread with literal text, Hide persistence,
 * midnight removal and next-morning rollover, toggle off, and owner-only visibility.
 */
import assert from "node:assert/strict";
import { fixture, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const deadline = setTimeout(() => { console.error("Morning brief check timed out"); process.exit(1); }, 120_000);
deadline.unref();

const STEP = 10_000;
const START = "2026-12-11T16:00:00.000Z"; // 08:00 America/Los_Angeles
const NEXT_MIDNIGHT = "2026-12-12T08:00:00.000Z"; // 00:00 next day in America/Los_Angeles
const NEXT_MORNING = "2026-12-12T15:00:00.000Z"; // 07:00 next day in America/Los_Angeles

async function fetchToday(page) {
  return page.evaluate(async () => (await fetch("/api/today")).json());
}

async function openBriefSettings(page, isPhone) {
  await page.evaluate(() => { location.hash = "#/settings"; });
  const row = page.locator('.rooms-settings-row[data-section="brief"]');
  await row.waitFor({ timeout: STEP });
  if (isPhone || !(await page.locator("#settings-morning-brief").isVisible())) {
    await row.click();
  }
  const card = page.locator("#settings-morning-brief");
  await card.waitFor({ timeout: STEP });
  return card;
}

async function assert44Target(locator, label, extended = false) {
  await locator.scrollIntoViewIfNeeded();
  const m = await locator.evaluate((el, allowExtended) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const owns = (px, py) => {
      const hit = document.elementFromPoint(px, py);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    const pts = [[x, y], [x - 21, y], [x + 21, y], [x, y - 21], [x, y + 21]];
    return {
      w: r.width,
      h: r.height,
      allHit: pts.every(([px, py]) => owns(px, py)),
      allowExtended,
    };
  }, extended);
  if (extended) {
    assert.ok(m.allHit, `${label}: extended hit area did not cover 44x44 (${JSON.stringify(m)})`);
  } else {
    assert.ok(m.w >= 43.9 && m.h >= 43.9 && m.allHit, `${label}: target < 44x44 or covered (${JSON.stringify(m)})`);
  }
}

const fx = await fixture({ states: "Projects/Website Relaunch=asks", start: START });
const browser = await playwright()[engine].launch();

try {
  fx.app.updateSettings({ tz: "America/Los_Angeles" });
  const member = fx.app.createUser("Jo", "member");

  const desktop = await fx.connect(browser, {
    width: 1440,
    height: 900,
    reducedMotion: "reduce",
  });
  const settingsPage = await desktop.ctx.newPage();
  settingsPage.setDefaultTimeout(8500);
  const settingsErrors = [];
  settingsPage.on("pageerror", (e) => settingsErrors.push(e.message));
  await settingsPage.clock.install({ time: new Date(START) });

  try {
    const page = desktop.page;
    const headline = page.locator(".rooms-home .home-title");
    await headline.waitFor({ timeout: STEP });
    await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });

    // 1. Off by default: no brief region on Home.
    const beforeTitle = await headline.innerText();
    const beforeToday = await fetchToday(page);
    const unreadOf = (t) => t.bots.map((b) => [b.id, b.unread]);
    assert.equal(await page.getByRole("region", { name: "This morning" }).count(), 0, "brief must be off by default");

    // 2. Enable in Settings and check default controls + 44x44 hit targets.
    await settingsPage.goto(fx.origin + "/#/settings", { waitUntil: "domcontentloaded" });
    const card = await openBriefSettings(settingsPage, false);
    const toggle = card.getByRole("switch", { name: "Write a brief each morning" });
    const timeField = card.getByLabel("Morning brief time");
    assert.equal(await toggle.getAttribute("aria-checked"), "false", "brief switch defaults to off");
    assert.equal(await timeField.inputValue(), "07:00", "brief time defaults to 07:00");
    await assert44Target(toggle, "Settings brief switch", true);
    await assert44Target(timeField, "Settings brief time");

    await toggle.click();
    const writeNow = card.getByRole("button", { name: "Write today's now" });
    await writeNow.waitFor({ timeout: STEP });
    await assert44Target(writeNow, "Settings Write today's now");

    // 3. Home press hold: pressing down on a Home choice holds the new brief back until release,
    //    and once shown it leaves Home headline, needs_you, and unread counts unchanged.
    //    A press holds redraws for one second at most, so on a busy computer the brief must be on its way first.
    await page.bringToFront();
    const firstChoice = page.locator(".rooms-home .room-choice").first();
    let briefArrived = () => {}, deliver = () => {};
    const arrived = new Promise((resolve) => { briefArrived = resolve; });
    const delivery = new Promise((resolve) => { deliver = resolve; });
    await page.route("**/api/today*", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      if (JSON.parse(body).brief) { briefArrived(); await delivery; }
      await route.fulfill({ status: response.status(), contentType: "application/json", body });
    });
    await writeNow.evaluate((el) => el.click());
    await arrived;
    // Let the redraws that the setting itself caused pass.
    await page.waitForTimeout(500);
    const beforeChoiceBox = await firstChoice.boundingBox();
    assert.ok(beforeChoiceBox);
    const todayWithBrief = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/today", { timeout: STEP });
    await firstChoice.dispatchEvent("pointerdown", { button: 0, pointerType: "mouse", isPrimary: true });
    deliver();
    await todayWithBrief;
    // Allow time for the redraw that must not come.
    await page.waitForTimeout(300);

    const briefRegion = page.getByRole("region", { name: "This morning" });
    assert.equal(await briefRegion.count(), 0, "new brief must wait while a Home choice is pressed");
    assert.deepEqual(await firstChoice.boundingBox(), beforeChoiceBox, "pressed Home choice shifted when brief arrived");

    await firstChoice.dispatchEvent("pointerup", { button: 0, pointerType: "mouse", isPrimary: true });
    await briefRegion.waitFor({ timeout: STEP });
    await page.unroute("**/api/today*");

    assert.equal(await headline.innerText(), beforeTitle, "brief changed Home headline");
    const afterToday = await fetchToday(page);
    assert.deepEqual(afterToday.needs_you, beforeToday.needs_you, "brief altered needs_you");
    assert.deepEqual(unreadOf(afterToday), unreadOf(beforeToday), "brief altered unread flags");
    assert.ok(afterToday.brief && afterToday.brief.lines.length >= 2, "expected multi-line demo brief");
    assert.equal(await briefRegion.locator("li:visible").count(), afterToday.brief.lines.length,
      "desktop Home should show all brief lines");

    // 4. Inject markup into the brief reply and create a newer ordinary chat on the vault agent.
    const literalMarkup = "[brief link](https://example.test/) <em>literal text</em>";
    const origMessages = fx.engine.messages.bind(fx.engine);
    fx.engine.messages = async (id) => {
      const msgs = await origMessages(id);
      if (id !== afterToday.brief.thread_id) return msgs;
      return msgs.map((m) => (m.role === "assistant" ? { ...m, text: `${m.text}\n\n${literalMarkup}` } : m));
    };
    fx.clock.advance(1_000);
    const vaultBot = fx.app.registry.vaultBot();
    const newerThread = await fx.app.conversations.start(vaultBot, "A newer ordinary conversation", { origin: "chat" });
    await fx.engine.idle();
    assert.notEqual(newerThread, afterToday.brief.thread_id);

    // 5. Phone (393x852): collapse/expand persistence, Ask about this exact thread & literal text, Hide persistence.
    const phone = await fx.connect(browser, {
      width: 393,
      height: 852,
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    try {
      const p = phone.page;
      const pBrief = p.getByRole("region", { name: "This morning" });
      await pBrief.waitFor({ timeout: STEP });
      const lines = pBrief.locator("li:visible");
      assert.equal(await lines.count(), 1, "phone should collapse brief to 1 visible line");

      const showAll = pBrief.getByRole("button", { name: `Show all ${afterToday.brief.lines.length}` });
      const askAbout = pBrief.getByRole("button", { name: "Ask about this" });
      const hideBtn = pBrief.getByRole("button", { name: "Hide", exact: true });
      assert.equal(await showAll.getAttribute("aria-expanded"), "false");
      await assert44Target(showAll, "phone brief Show all");
      await assert44Target(askAbout, "phone brief Ask about this");
      await assert44Target(hideBtn, "phone brief Hide");

      // Expand persists across reload; Show less collapses again.
      await showAll.click();
      await pBrief.getByRole("button", { name: "Show less" }).waitFor({ timeout: STEP });
      assert.equal(await lines.count(), afterToday.brief.lines.length);
      await p.reload({ waitUntil: "domcontentloaded" });
      const showLess = pBrief.getByRole("button", { name: "Show less" });
      await showLess.waitFor({ timeout: STEP });
      assert.equal(await lines.count(), afterToday.brief.lines.length, "Show all did not persist across reload");
      await showLess.click();
      await showAll.waitFor({ timeout: STEP });
      assert.equal(await lines.count(), 1, "Show less did not collapse brief");

      // Ask about this opens the exact brief thread (not the newer chat) and renders literal text.
      await askAbout.click();
      const briefReply = p.locator(".bot-pane .brief-reply").filter({ hasText: literalMarkup });
      await briefReply.waitFor({ timeout: STEP });
      assert.equal(await briefReply.locator("a, em").count(), 0, "brief reply must render markup as literal text");

      // Return to Home and Hide: persists across reload.
      await p.locator('.bot-head [aria-label="Back"]:visible, .bot-head [aria-label="Close chat"]:visible').first().click();
      await pBrief.waitFor({ timeout: STEP });
      await hideBtn.click();
      await pBrief.waitFor({ state: "hidden", timeout: STEP });
      const phoneLive = p.waitForResponse(
        (res) => new URL(res.url()).pathname === "/api/events" && res.status() === 200,
        { timeout: STEP },
      );
      await p.reload({ waitUntil: "domcontentloaded" });
      await phoneLive;
      await p.locator(".rooms-home .home-title").waitFor({ timeout: STEP });
      assert.equal(await pBrief.count(), 0, "Hide did not persist across reload");

      // 6. Midnight rollover removes brief in place without reload; next morning's brief clears Hide.
      await page.evaluate(() => { window.__briefSamePage = true; });
      fx.clock.advance(Date.parse(NEXT_MIDNIGHT) - fx.clock.now().getTime());
      await fx.app.tick();
      await briefRegion.waitFor({ state: "hidden", timeout: STEP });
      assert.equal((await fetchToday(page)).brief, undefined, "brief should leave /api/today at midnight");
      assert.equal(await page.evaluate(() => window.__briefSamePage), true, "midnight removal should happen in place");

      fx.clock.advance(Date.parse(NEXT_MORNING) - fx.clock.now().getTime());
      await fx.app.tick();
      await briefRegion.waitFor({ timeout: STEP });
      await pBrief.waitFor({ timeout: STEP });
      const nextToday = await fetchToday(p);
      assert.ok(nextToday.brief && nextToday.brief.day !== afterToday.brief.day,
        "next morning should publish a new day's brief and expire Hide");
      assert.deepEqual(phone.errors, []);
    } finally {
      await phone.ctx.close();
    }

    // 7. Member user never sees the morning brief on Home or in Settings.
    const memberConn = await fx.connect(browser, {
      user: member.id,
      width: 1440,
      height: 900,
      reducedMotion: "reduce",
    });
    try {
      await memberConn.page.locator(".rooms-home .home-title").waitFor({ timeout: STEP });
      assert.equal(await memberConn.page.getByRole("region", { name: "This morning" }).count(), 0,
        "member must not see owner's morning brief on Home");
      await memberConn.page.evaluate(() => { location.hash = "#/settings"; });
      await memberConn.page.locator(".rooms-settings-row").first().waitFor({ timeout: STEP });
      assert.equal(await memberConn.page.locator('.rooms-settings-row[data-section="brief"]').count(), 0,
        "member must not see morning brief section in Settings");
      assert.deepEqual(memberConn.errors, []);
    } finally {
      await memberConn.ctx.close();
    }

    // 8. Turning off the brief in Settings removes it from Home.
    await settingsPage.bringToFront();
    await toggle.click();
    await briefRegion.waitFor({ state: "hidden", timeout: STEP });
    assert.equal((await fetchToday(page)).brief, undefined, "toggling brief off did not remove it");

    assert.deepEqual(desktop.errors, []);
    assert.deepEqual(settingsErrors, []);
    console.log(`  ✔ ${engine} · morning brief (settings, hold, phone collapse/ask/hide, rollover, member privacy, off)`);
  } catch (err) {
    await shot(desktop.page, `brief-fail-${engine}`).catch(() => {});
    throw err;
  } finally {
    await settingsPage.close().catch(() => {});
    await desktop.ctx.close();
  }
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
