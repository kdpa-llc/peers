/** Mixed shell and trial installations, including an operator pause with an open draft. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright } from "./rooms-fixture.mjs";

const engine = process.env.ROOMS_BROWSER || "chromium";
const features = ["decisions", "capture", "tasks", "reading", "team", "account", "shell", "search"];
const previous = process.env.PEERS_ROOMS_DISABLE;
const deadline = setTimeout(() => { throw new Error("Rooms switch checks exceeded 180 seconds"); }, 180_000);
const fx = await fixture();
const browser = await playwright()[engine].launch();
let passed = 0;

async function visit(rooms, disabled, run) {
  process.env.PEERS_ROOMS_DISABLE = disabled;
  const { page, ctx, errors } = await fx.connect(browser, {
    rooms, width: 320, height: 720, isMobile: true, hasTouch: true,
  });
  page.setDefaultTimeout(12_000);
  try {
    const requested = rooms === "all" ? features : rooms.split(",");
    const allowed = features.filter((key) => requested.includes(key) && !disabled.split(",").includes(key) && disabled !== "all");
    await page.locator(allowed.includes("decisions") ? ".room-choice" : ".home-needs").first().waitFor();
    assert.equal(await page.locator("html").getAttribute("data-rooms"), allowed.join(" ") || null);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    if (run) await run(page);
    assert.deepEqual(errors, []);
    console.log("✔", ++passed, "requested", rooms, "paused", disabled || "none");
  } finally { await ctx.close(); }
}

async function rootTools(page) {
  const tools = page.locator(".room-tools:visible");
  const search = tools.getByRole("button", { name: "Search", exact: true });
  await search.waitFor();
  assert.equal(await tools.getByRole("button", { name: /^Settings/ }).count(), 1);
  // A fresh Home response can replace the header between Playwright resolving
  // a locator and measuring it. Select and hit-test the live buttons together.
  const targets = await page.evaluate(() => {
    const headers = [...document.querySelectorAll(".room-tools")].filter((el) =>
      el.getClientRects().length && getComputedStyle(el).visibility === "visible");
    return headers.flatMap((el) => [...el.querySelectorAll("button")].map((button) => {
      const r = button.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        r.width >= 44 && r.height >= 44 &&
        button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }));
  });
  assert.deepEqual(targets, [true, true], "both controls are visible and tappable");
  await search.click();
  await page.locator(".palette .cb-input").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".palette").waitFor({ state: "hidden" });
}

async function shell(page) {
  await rootTools(page);
  for (const key of ["tasks", "agents", "files", "home"]) {
    await page.locator('.tabbar [data-tab="' + key + '"]').click();
    if (key === "tasks") await page.locator(".tasks-head, .rooms-tasks").first().waitFor();
    await rootTools(page);
  }
}

try {
  await visit("shell", "", shell);
  await visit("all", "decisions,tasks,search", shell);
  await visit("decisions", "", async (page) => {
    assert.equal(await page.locator('.tabbar [aria-label="Search"]:visible').count(), 1);
    assert.equal(await page.locator('[data-focus="home:search"]:visible').count(), 0);
  });
  await visit("tasks", "", async (page) => {
    await page.evaluate(() => { location.hash = "#/tasks"; });
    await page.locator(".rooms-tasks").waitFor();
    const back = page.getByRole("button", { name: "Back", exact: true });
    assert.equal(await back.count(), 1);
    await back.click();
    await page.locator(".home-needs").first().waitFor();
  });
  await visit("capture", "", async (page) => {
    await page.locator(".tab-new").click();
    await page.locator(".rc-input").waitFor();
  });
  await visit("all", "capture", async (page) => {
    await page.locator(".tab-new").click();
    await page.locator(".new-sheet-scrim").waitFor();
    assert.equal(await page.locator(".rc-sheet").count(), 0);
  });
  await visit("all", "all");
  await visit("all", "", async (page) => {
    const draft = "Keep this until I decide";
    const field = page.locator(".rc-input");
    await page.locator(".tab-new").click();
    await field.fill(draft);
    await page.locator(".rc-primary:enabled").waitFor();
    const commits = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/api\/(capture|bots\/[^/]+\/messages)$/.test(new URL(r.url()).pathname)) {
        commits.push(r.method());
      }
    });
    process.env.PEERS_ROOMS_DISABLE = "capture";
    fx.app.bus.publish("state.changed", {});
    await page.getByText("Saving paused", { exact: true }).waitFor();
    assert.ok(await page.locator(".rc-primary").isDisabled());
    assert.equal(await field.inputValue(), draft);
    assert.equal(await page.locator(".rc-sheet").evaluate((el) => getComputedStyle(el).position), "fixed");
    await page.keyboard.press("Escape");
    await page.locator(".rc-sheet").waitFor({ state: "detached" });
    await page.locator(".room-withdrawn").waitFor();
    await page.locator(".tab-new").click();
    assert.equal(await field.inputValue(), draft);
    await field.press("Control+Enter");
    assert.deepEqual(commits, [], "a paused save cannot write or silently ask");
    assert.equal(existsSync(join(fx.vault, "Inbox", draft + ".md")), false);
    // The server must check the capability again even for a stale client.
    const response = await page.request.post(fx.origin + "/api/capture", { data: {}, headers: { "X-Peers": "1" } });
    assert.equal(response.status(), 403);
    await field.fill("");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".room-choice").first().waitFor();
    assert.ok(!(await page.locator("html").getAttribute("data-rooms")).split(" ").includes("capture"));
  });
  console.log(passed, "switch checks passed on", engine);
} finally {
  if (previous === undefined) delete process.env.PEERS_ROOMS_DISABLE;
  else process.env.PEERS_ROOMS_DISABLE = previous;
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
