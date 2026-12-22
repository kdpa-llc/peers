/**
 * Rooms account trial (SPEC §7) in a browser, against the example vault in a temp folder
 * with the scripted engine. Checks: Settings as an index with personal sections first, the phone
 * index → section → back, an owner and a member, usage that reconciles and labels missing figures,
 * the Rooms pairing screen with a generic error and a pasted link, the first-visit note, the
 * opt-in switch with its reload warning in both variants, and that nothing changes with it off.
 * Usage figures are served by a route stub, so partial and missing cases are exact.
 *
 *   PEERS_PLAYWRIGHT=/path/to/folder-with-playwright-core node scripts/rooms-account-check.mjs
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const deadline = setTimeout(() => { throw Error("Account check exceeded 200 seconds"); }, 200_000);
const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    console.log(`  ✖ ${name}: ${err.message.split("\n")[0]}`);
    if (process.env.DEBUG_ROOMS) console.log(err.stack);
  }
}

const pageErrors = [];
/** Set ROOMS_SHOTS to a folder to keep screenshots of the main states. */
async function shot(page, name) {
  if (process.env.ROOMS_SHOTS) await page.screenshot({ path: join(process.env.ROOMS_SHOTS, `${name}.png`) });
}
function watch(page) {
  page.on("pageerror", (err) => pageErrors.push(err.message));
}

async function api(page, method, path, body) {
  return page.evaluate(async ([m, p, b]) => {
    const res = await fetch(p, {
      method: m, credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }, [method, path, body]);
}

async function openSettings(page, query = "?rooms=all") {
  // A same-URL hash change would not rebuild Settings, so leave the app first.
  await page.goto("about:blank");
  await page.goto(`${origin}/${query}#/settings`);
  await page.locator(".settings").waitFor({ timeout: 15_000 });
}

async function rowNames(page) {
  return page.locator(".rooms-settings-row").evaluateAll((rows) => rows.map((r) => r.dataset.section));
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
const fx = await fixture({ states: "" });
const { origin } = fx;
const { port } = new URL(origin);
try {
  const { page, ctx: desk } = await fx.connect(browser, { width: 1280, height: 900, rooms: "off" });
  watch(page);
  await page.locator(".app-rail .ar-nav").waitFor({ timeout: 15_000 });

  await step("owner Settings opens as an index beside its first section", async () => {
    await openSettings(page);
    await page.waitForFunction(() => (document.documentElement.dataset.rooms ?? "").split(" ").includes("account"), null, { timeout: 15_000 });
    await page.locator(".rooms-settings").waitFor({ timeout: 10_000 });
    assert.deepEqual(await rowNames(page), ["appearance", "you", "notifications", "usage", "brief", "agents", "connections", "people", "layout", "trial"]);
    assert.match(await page.locator(".rooms-account-line").innerText(), /^Owner/);
    assert.equal(await page.locator(".settings-nav").count(), 0, "the legacy chip bar is not shown");
    assert(await page.locator("#settings-appearance").isVisible(), "first section open on a wide screen");
    assert.equal(await page.locator("#settings-layout").isVisible(), false);
  });

  await step("a section opens in place and its state shows under its name", async () => {
    await page.locator('.rooms-settings-row[data-section="appearance"]').click();
    await page.locator("#settings-appearance").getByRole("tab", { name: "Night" }).click();
    await page.waitForFunction(() => document.querySelector('[data-section="appearance"] .rooms-settings-hint')?.textContent === "Night");
    await page.locator("#settings-appearance").getByRole("tab", { name: "System" }).click();
    await page.locator('.rooms-settings-row[data-section="notifications"]').click();
    assert(await page.locator("#settings-notifications").isVisible());
    // Local HTTP: notifications are paused here, which is not a failed subscription.
    await page.waitForFunction(() => /Paused on this device|Off on this device|On for this device/.test(
      document.querySelector('[data-section="notifications"] .rooms-settings-hint')?.textContent ?? ""));
    await page.locator('.rooms-settings-row[data-section="agents"]').click();
    assert(await page.locator("#settings-agents").isVisible(), "owner agents section");
    await page.locator('.rooms-settings-row[data-section="layout"]').click();
    assert(await page.locator("#settings-layout textarea").first().isVisible(), "owner layout editor");
  });

  const bots = await page.evaluate(async () => {
    const r = await fetch("/api/state", { headers: { "X-Peers": "1" } });
    return (await r.json()).bots.map((b) => ({ id: b.id, name: b.name }));
  });
  const [a, b, c] = bots;
  const bucket = (runs, ms, tokens, status) => ({
    runs, duration_ms: ms, tokens, usage_status: status,
    input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_tokens: 0, reasoning_tokens: 0,
  });
  async function stubUsage(page, todays) {
    await page.unroute("**/api/usage*").catch(() => {});
    await page.route("**/api/usage*", async (route) => {
      const url = new URL(route.request().url());
      const bot = url.searchParams.get("bot");
      if (!bot) {
        return route.fulfill({ json: {
          tz: "Europe/London", month: "2026-12", total: bucket(4, 48_000, 25_000, "partial"),
          agents: bots.map((x) => ({ bot_id: x.id, name: x.name, ...(todays[x.id] ? bucket(2, 24_000, 13_000, "reported") : bucket(0, 0, 0, "none")) })),
        } });
      }
      const today = todays[bot];
      if (today === "fail") return route.fulfill({ status: 500, json: { error: "boom" } });
      return route.fulfill({ json: {
        bot_id: bot, tz: "Europe/London", today, last_7_days: today, this_month: today, days: [],
      } });
    });
  }

  await step("two completed runs reconcile with the summary and nothing is priced", async () => {
    await stubUsage(page, { [a.id]: bucket(1, 12_000, 13_000, "reported"), [b.id]: bucket(1, 12_000, 12_000, "reported") });
    await openSettings(page);
    await page.locator('.rooms-settings-row[data-section="usage"]').click();
    const pane = page.locator("#settings-usage");
    await pane.locator(".rooms-usage-total").waitFor({ timeout: 10_000 }).catch(async (e) => {
      if (process.env.DEBUG_ROOMS) console.log(await pane.innerText(), JSON.stringify(bots));
      throw e;
    });
    const text = await pane.innerText();
    assert.match(text, /24 s/);
    assert.match(text, /2 completed runs/);
    assert.match(text, /25,000 tokens reported/);
    assert.match(text, /13,000 tokens/);
    assert.match(text, /Vault time/);
    assert.match(text, /Subscription costs aren’t reported/);
    assert.doesNotMatch(text, /[$€£]|budget|cost of/i);
    assert.equal(await pane.locator(".rooms-usage-group .rooms-usage-row").count(), 2);
    assert.match(await page.locator('[data-section="usage"] .rooms-settings-hint').innerText(), /Today · 24 s · 2 completed runs/);
    await shot(page, "desktop-usage");
  });

  await step("a missing or unreported figure is labelled, never zero", async () => {
    await stubUsage(page, {
      [a.id]: bucket(1, 12_000, 13_000, "reported"),
      [b.id]: bucket(1, 12_000, null, "unavailable"),
      [c.id]: "fail",
    });
    await openSettings(page);
    await page.locator('.rooms-settings-row[data-section="usage"]').click();
    const pane = page.locator("#settings-usage");
    await pane.locator(".rooms-usage-missing").waitFor({ timeout: 10_000 });
    const text = await pane.innerText();
    assert.match(text, /At least 13,000 tokens reported/);
    assert.match(text, /tokens not reported/);
    assert(text.includes(`Couldn’t load today’s figures for ${c.name}`), "names the missing agent");
    assert.doesNotMatch(text, /\b0 tokens\b/);
    await page.unroute("**/api/usage*");
  });

  await step("the real vault's usage loads without a guess", async () => {
    await openSettings(page);
    await page.locator('.rooms-settings-row[data-section="usage"]').click();
    const pane = page.locator("#settings-usage .rooms-usage-body");
    await page.waitForFunction(() => !document.querySelector("#settings-usage .rooms-usage-body .skeleton"), null, { timeout: 10_000 });
    assert.match(await pane.innerText(), /Today ·/);
  });

  await step("phone: index first, then one section with a way back", async () => {
    const phone = await browser.newContext({ viewport: { width: 393, height: 852 }, serviceWorkers: "block", storageState: await desk.storageState() });
    const p = await phone.newPage();
    watch(p);
    await openSettings(p);
    await p.locator(".rooms-settings").waitFor({ timeout: 10_000 });
    assert(await p.locator(".rooms-settings-index").isVisible());
    assert.equal(await p.locator(".rooms-settings-detail").isVisible(), false);
    await shot(p, "phone-index");
    await p.locator('.rooms-settings-row[data-section="people"]').click();
    assert.equal(await p.locator(".rooms-settings-index").isVisible(), false);
    await shot(p, "phone-people");
    assert(await p.locator("#settings-people").isVisible());
    await p.locator(".rooms-settings-back").click();
    assert(await p.locator(".rooms-settings-index").isVisible());
    assert.equal(await p.evaluate(() => document.activeElement?.dataset.section), "people", "focus returns to the row");
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert(overflow <= 1, `no sideways scroll (${overflow})`);
    await phone.close();
  });

  let member;
  await step("a member sees personal sections and their own devices only", async () => {
    const jo = (await api(page, "POST", "/api/users", { name: "Jo", role: "member" })).json.user;
    const code = (await api(page, "POST", "/api/pairing-codes", { user_id: jo.id })).json.code;
    member = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const p = await member.newPage();
    watch(p);
    const redeemer = await member.request.post(origin + "/api/pair", {
      data: { code, name: "Member browser" }, headers: { "X-Peers": "1" },
    });
    assert.equal(redeemer.status(), 200);
    await openSettings(p);
    await p.locator(".rooms-settings").waitFor({ timeout: 10_000 });
    assert.deepEqual(await rowNames(p), ["appearance", "you", "notifications", "usage", "people", "trial"]);
    assert.match(await p.locator(".rooms-account-line").innerText(), /^Member/);
    assert.equal(await p.locator("#settings-agents, #settings-layout, #settings-morning-brief").count(), 0, "no owner screens, not even locked");
    await p.locator('.rooms-settings-row[data-section="people"]').click();
    const people = p.locator("#settings-people");
    assert.match(await people.innerText(), /My devices/);
    await shot(p, "desktop-member-people");
    assert.equal(await people.locator(".add-person-form").count(), 0);
    await people.getByRole("button", { name: "Pair another device" }).click();
    await people.locator(".code-box").waitFor({ timeout: 5_000 });
    assert.match(await people.locator(".pair-code-hint").innerText(), /For Jo/);
    await p.locator('.rooms-settings-row[data-section="usage"]').click();
    await p.waitForFunction(() => /Owner-only runs are not included/.test(document.querySelector("#settings-usage")?.textContent ?? ""), null, { timeout: 10_000 });
  });

  await step("a role change rebuilds Settings at once", async () => {
    const p = member.pages()[0];
    const jo = (await api(page, "GET", "/api/users")).json.users.find((u) => u.name === "Jo");
    await api(page, "PATCH", `/api/users/${jo.id}`, { role: "owner" });
    await p.waitForFunction(() => document.querySelector('.rooms-settings-row[data-section="layout"]'), null, { timeout: 15_000 });
    await api(page, "PATCH", `/api/users/${jo.id}`, { role: "member" });
    await p.waitForFunction(() => !document.querySelector('.rooms-settings-row[data-section="layout"]'), null, { timeout: 15_000 });
  });

  await step("Rooms pairing: one field, the vault address, a generic error that keeps the code to itself", async () => {
    const fresh = await browser.newContext({ viewport: { width: 393, height: 852 }, serviceWorkers: "block" });
    const p = await fresh.newPage();
    watch(p);
    await p.goto(`${origin}/?rooms=account`);
    const screen = p.locator(".pair-screen.rooms-pair");
    await screen.waitFor({ timeout: 15_000 }).catch(async (e) => {
      if (process.env.DEBUG_ROOMS) console.log(p.url(), await p.evaluate(() => [...document.body.children].map((x) => x.className).join(",")));
      throw e;
    });
    assert.equal(await screen.locator("h1").innerText(), "Connect to your vault");
    assert.match(await screen.locator(".rooms-pair-vault").innerText(), new RegExp(`127\\.0\\.0\\.1:${port}`));
    const input = screen.getByLabel("Pairing code");
    const go = screen.getByRole("button", { name: "Continue" });
    assert(await go.isDisabled());
    await input.fill("ZZ-ZZ-ZZ");
    await go.click();
    const err = screen.locator(".rooms-pair-error");
    await err.waitFor({ state: "visible", timeout: 10_000 });
    const errText = await err.innerText();
    assert.match(errText, /Try a new code/);
    assert.match(errText, /didn’t work/);
    assert(!errText.includes("ZZ"), "the code is not repeated");
    await shot(p, "phone-pair-error");
    assert.equal(await input.getAttribute("aria-invalid"), "true");
    await err.getByRole("button", { name: "Enter a new code" }).click();
    assert.equal(await input.inputValue(), "");
    assert.equal(await p.evaluate(() => document.activeElement?.id), "rooms-pair-code");

    // Paste the whole link from another device: only its code stays visible.
    const code = (await api(page, "POST", "/api/pairing-codes", {})).json.code;
    await input.fill(`${origin}/?pair=${code.toLowerCase()}`);
    assert.ok(await input.inputValue() === code, "only the code remains");
    await go.click();
    await screen.waitFor({ state: "detached", timeout: 15_000 });
    const welcome = p.locator(".rooms-first-visit");
    await welcome.waitFor({ timeout: 15_000 });
    const text = await welcome.innerText();
    await shot(p, "phone-first-visit");
    assert.match(text, /read its files and the messages you send/);
    assert.match(text, /provider/);
    assert.match(text, /Nothing starts because you paired/);
    await welcome.getByRole("button", { name: "Meet the team" }).waitFor({ timeout: 5000 });
    await welcome.getByRole("button", { name: "Browse files" }).click();
    await p.locator('.app[data-tab="files"] .tree-scroll').waitFor({ timeout: 5000 });
    await welcome.waitFor({ state: "detached" });
    assert(!p.url().includes("pair="));
    await fresh.close();
  });

  await step("with the trial off the old pairing screen stays", async () => {
    const fresh = await browser.newContext({ viewport: { width: 393, height: 852 }, serviceWorkers: "block" });
    const p = await fresh.newPage();
    await p.goto(`${origin}/?rooms=off`);
    await p.locator(".pair-card").waitFor({ timeout: 15_000 });
    assert.equal(await p.locator(".pair-card h1").innerText(), "Pair this device");
    assert.equal(await p.locator(".rooms-pair").count(), 0);
    assert.equal(await p.locator('link[href$="rooms-account.css"]').count(), 0);
    await fresh.close();
  });

  await step("old Settings keeps its layout and offers the trial with a reload warning", async () => {
    await openSettings(page, "?rooms=off");
    await page.locator(".settings-nav").waitFor();
    assert.equal(await page.locator(".rooms-settings").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.rooms ?? ""), "");
    const card = page.locator("#settings-rooms");
    const sw = card.getByRole("switch", { name: "Rooms trial in this tab" });
    assert.equal(await sw.getAttribute("aria-checked"), "false");
    assert.match(await card.innerText(), /Save anything you are writing first/);
    const before = page.url();
    await sw.click();
    const dialog = page.locator(".modal, [role=dialog]").filter({ hasText: "Turn on the Rooms trial?" }).last();
    await dialog.waitFor({ timeout: 5_000 });
    assert.match(await dialog.innerText(), /reloads this tab/);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.equal(page.url(), before, "cancel keeps the tab as it is");
    await sw.click();
    await Promise.all([
      page.waitForURL(/rooms=all/, { timeout: 15_000 }),
      page.locator(".modal, [role=dialog]").filter({ hasText: "Turn on the Rooms trial?" }).last().getByRole("button", { name: "Reload this tab" }).click(),
    ]);
    assert(!page.url().includes("pair="));
    assert(page.url().endsWith("#/settings"), "returns to Settings");
    await page.locator(".rooms-settings").waitFor({ timeout: 15_000 });
  });

  await step("the Rooms trial section switches back the same way", async () => {
    await page.locator('.rooms-settings-row[data-section="trial"]').click();
    const sw = page.locator("#settings-rooms").getByRole("switch", { name: "Rooms trial in this tab" });
    assert.equal(await sw.getAttribute("aria-checked"), "true");
    await sw.click();
    await Promise.all([
      page.waitForURL(/rooms=off/, { timeout: 15_000 }),
      page.locator(".modal, [role=dialog]").filter({ hasText: "Return to the original design?" }).last().getByRole("button", { name: "Reload this tab" }).click(),
    ]);
    await page.locator(".settings-nav").waitFor({ timeout: 15_000 });
    assert.equal(await page.locator(".rooms-settings").count(), 0);
  });

  await step("no page errors", async () => {
    assert.deepEqual(pageErrors, []);
  });
  await member?.close();
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
const failed = results.filter(([mark]) => mark === "✖").length;
console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
