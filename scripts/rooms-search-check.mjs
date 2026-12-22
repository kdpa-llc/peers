#!/usr/bin/env node
/**
 * Browser probe for Rooms search (?rooms=all) on a disposable example vault:
 * - trial off: the legacy command bar is unchanged
 * - no query: "Pages you open appear here", then Recent; a deleted recent resolves in its row
 * - "launch": exact title, then title prefix, then body hits; one row per path
 * - "new note": the exact command sits above the hits
 * - "overview": repeated titles carry the folder that tells them apart
 * - a late body result never moves a pressed row or the keyboard-focused row
 * - an opened result shows "2 of N · Next", and Results returns to the same list and row
 * - a deleted result resolves in place; a file of the same name elsewhere is offered as that,
 *   never called "moved"
 * - Tasks filter: open tasks are their own hits with state, file and real line; opening one
 *   changes nothing in the file and opens no chat
 * - Browser Back from an opened result reopens the list (query, filter, row and its place) once,
 *   and nothing comes back after sign-out
 * - the trail stays inside the visible reading pane and never covers its last line, on phone,
 *   desktop and Duo
 * - phone and desktop, day and night; 44 px targets and no sideways scroll at 320 px
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/rooms-search-check.mjs
 *   PEERS_ROOMS_SHOTS=/tmp/shots to keep screenshots
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const DEADLINE_MS = 240_000;
const WAIT = { timeout: 8_000 };
const FIRST_LOAD = { timeout: 25_000 }; // the first page load compiles the client modules
const TASKS_TEXT = "- [ ] Draft the launch email\n- [ ] Launch party invites\n- [x] Launch dry run\n";
const watchdog = setTimeout(() => {
  console.error(`rooms-search-check: no result within ${DEADLINE_MS / 1000}s`);
  process.exit(1);
}, DEADLINE_MS);
watchdog.unref();

const fx = await fixture({
  prepare(vault) {
    writeFileSync(join(vault, "Inbox", "Launch.md"), "# Launch\n\nA one-word title, to rank exactly.\n");
    writeFileSync(join(vault, "Projects", "Website Relaunch", "Launch checklist.md"), "# Launch checklist\n\n- [ ] Redirects\n");
    mkdirSync(join(vault, "Archive", "Old site"), { recursive: true });
    writeFileSync(join(vault, "Archive", "Old site", "Retired pages.md"), "# Retired pages\n\nWe will launch the new site after QA.\n");
    writeFileSync(join(vault, "Inbox", "Scratch idea.md"), "# Scratch idea\n\nNothing about the l-word here.\n");
    writeFileSync(join(vault, "Inbox", "Launch tasks.md"), TASKS_TEXT);
    writeFileSync(join(vault, "Inbox", "Launch long notes.md"),
      "# Launch long notes\n\n" + Array.from({ length: 70 }, (_, i) => `Paragraph ${i + 1} of the long launch notes.\n`).join("\n")
      + "\nFinal launch line, the last words on the page.\n");
  },
});
const TASKS_FILE = "Inbox/Launch tasks.md";

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    console.log(`  ✖ ${name}: ${err.stack ?? err.message}`);
  }
}

async function openBar(page) {
  await page.evaluate(async () => {
    const m = await import("/web/ui/palette.ts");
    if (!m.isPaletteOpen()) m.openPalette();
  });
  await page.waitForSelector(".palette.command-bar", WAIT);
}

async function closeBar(page) {
  if (await page.locator(".palette.command-bar").count()) {
    await page.keyboard.press("Escape");
    await page.waitForSelector(".palette.command-bar", { state: "detached", ...WAIT });
  }
}

async function typeQuery(page, text) {
  const input = page.locator(".palette .cb-input");
  await input.fill(text);
  // Body hits have arrived once the "Searching inside pages" line is gone.
  await page.waitForFunction(() => !document.querySelector(".palette .rs-searching"), null, WAIT);
}

/** Visible rows, top to bottom: key, group heading and the text people read. */
async function rows(page) {
  return page.evaluate(() => {
    const out = [];
    let group = "";
    for (const el of document.querySelectorAll(".palette .results > *")) {
      if (el.classList.contains("group")) group = el.textContent.trim();
      if (el.classList.contains("item")) {
        out.push({ key: el.dataset.key, group, text: el.textContent.replace(/\s+/g, " ").trim(), active: el.classList.contains("active") });
      }
    }
    return out;
  });
}

async function route(page) {
  return page.evaluate(async () => (await import("/web/state.ts")).store.get().route);
}

async function waitRoutePath(page, path) {
  await waitForAsync(page, async (p) => {
    const { store } = await import("/web/state.ts");
    const r = store.get().route;
    return r.view === "page" && r.path === p;
  }, path, `the route to reach ${path}`, WAIT.timeout);
}

async function setTheme(page, theme) {
  await page.evaluate(async (t) => (await import("/web/state.ts")).setTheme(t), theme);
}

/** Open the long note from search and measure the trail against the reading pane, scrolled to the end. */
async function trailFit(page, where) {
  await page.evaluate(async () => (await import("/web/state.ts")).go({ view: "today" }));
  await openBar(page);
  await typeQuery(page, "launch long");
  await page.locator('.palette .item[data-key="file:Inbox/Launch long notes.md"]').click();
  await waitRoutePath(page, "Inbox/Launch long notes.md");
  await page.waitForSelector(".rs-trail:not(.hidden)", WAIT);
  await page.waitForFunction(() => /Final launch line/.test(document.querySelector(".page-pane .page-body")?.textContent ?? ""), null, WAIT);
  const m = await page.evaluate(async () => {
    const pane = [...document.querySelectorAll(".page-pane .page-scroll")].find((el) => el.getClientRects().length);
    pane.scrollTop = pane.scrollHeight;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    pane.scrollTop = pane.scrollHeight;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const last = [...pane.querySelectorAll(".page-body *")].filter((el) => /Final launch line/.test(el.textContent) && !el.children.length).at(-1)
      ?? [...pane.querySelectorAll(".page-body .md-block")].at(-1);
    const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
    return { trail: box(document.querySelector(".rs-trail")), pane: box(pane), last: box(last), w: innerWidth, h: innerHeight,
      duo: document.querySelector("#app")?.dataset.duoMode };
  });
  const msg = `${where} ${JSON.stringify(m)}`;
  assert.ok(m.trail.l >= m.pane.l - 0.5 && m.trail.r <= m.pane.r + 0.5, `trail inside the pane's width: ${msg}`);
  assert.ok(m.trail.t >= m.pane.t && m.trail.b <= m.pane.b, `trail inside the pane's height: ${msg}`);
  assert.ok(m.trail.r <= m.w && m.trail.b <= m.h && m.trail.l >= 0, `trail on screen: ${msg}`);
  assert.ok(m.last.b <= m.trail.t + 0.5, `the last line scrolls clear of the trail: ${msg}`);
  return m;
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
try {
  // ---------------------------------------------------------------- trial off
  await step("trial off keeps the legacy command bar", async () => {
    const { page, ctx } = await fx.connect(browser, { rooms: "off", width: 1280, height: 820 });
    await page.waitForSelector(".app", FIRST_LOAD);
    await openBar(page);
    assert.equal(await page.locator(".palette.rs-bar").count(), 0);
    await page.locator(".palette .cb-input").fill("launch");
    await page.waitForSelector(".palette .item", WAIT);
    assert.equal(await page.locator(".palette .rs-row").count(), 0, "no Rooms rows");
    await ctx.close();
  });

  // ---------------------------------------------------------------- phone
  const phone = await fx.connect(browser, { hasTouch: true, isMobile: true });
  const { page } = phone;
  await page.waitForSelector(".app", WAIT);
  await page.waitForFunction(() => document.documentElement.dataset.rooms?.includes("search"), null, WAIT);

  await step("no query and nothing opened: a plain hint, then Team", async () => {
    await openBar(page);
    await page.waitForSelector(".palette.rs-bar.is-phone-search", WAIT);
    assert.match(await page.locator(".palette .rs-hint").first().innerText(), /Pages you open appear here/);
    const r = await rows(page);
    assert.ok(r.some((x) => x.group === "Team"), "agents listed");
    assert.deepEqual(await page.locator(".rs-filters .chip").allInnerTexts(), ["All", "Notes", "Files", "Tasks", "Team"]);
    await shot(page, "search-phone-empty-day");
  });

  await step("launch: exact title, then prefix, then body; one row per path", async () => {
    await typeQuery(page, "launch");
    const r = await rows(page);
    const keys = r.map((x) => x.key);
    assert.equal(r[0].group, "Best match");
    assert.equal(r[0].key, "file:Inbox/Launch.md", "the exact title leads");
    const plan = keys.indexOf("file:Projects/Website Relaunch/Launch plan.md");
    const checklist = keys.indexOf("file:Projects/Website Relaunch/Launch checklist.md");
    const body = keys.indexOf("text:Archive/Old site/Retired pages.md");
    assert.ok(plan > 0 && checklist > 0, "title prefixes listed");
    assert.ok(body > Math.max(plan, checklist), "body hits after title hits");
    assert.equal(r[body].group, "In text");
    assert.match(r[body].text, /launch/i, "body row shows the matching words");
    const paths = keys.filter((k) => /^(file|text):/.test(k)).map((k) => k.slice(k.indexOf(":") + 1));
    assert.equal(new Set(paths).size, paths.length, "one row per path");
    assert.ok(!keys.includes("text:Projects/Website Relaunch/Launch plan.md"), "a name hit is not repeated as a body hit");
    assert.ok(r.find((x) => x.key === "file:Projects/Website Relaunch/Launch plan.md").text.includes("Projects/Website Relaunch"), "the real folder is shown");
    await shot(page, "search-phone-launch-day");
  });

  await step("an exact command sits above the hits", async () => {
    await typeQuery(page, "new note");
    const r = await rows(page);
    assert.equal(r[0].key, "cmd:new:note");
    assert.equal(r[0].group, "Command");
    assert.ok(r[0].active, "Enter would run it");
  });

  await step("repeated titles carry the folder that tells them apart", async () => {
    await typeQuery(page, "overview");
    const over = (await rows(page)).filter((x) => /^Overview/.test(x.text));
    assert.ok(over.length >= 3, `three Overview pages (${over.length})`);
    const titles = await page.locator(".palette .rs-row .rs-title").allInnerTexts();
    const dupTitles = titles.filter((t) => /^Overview/.test(t));
    assert.equal(new Set(dupTitles).size, dupTitles.length, `distinct: ${dupTitles.join(" | ")}`);
    assert.ok(dupTitles.some((t) => /Website Relaunch/.test(t)) && dupTitles.some((t) => /Q1 Tax Filing/.test(t)));
  });

  await step("no result: says what was searched and offers New note", async () => {
    await typeQuery(page, "boilerplate");
    assert.match(await page.locator(".palette .rs-empty").innerText(), /Nothing found for “boilerplate”[\s\S]*Titles, text, file names and open tasks were searched/);
    const r = await rows(page);
    assert.ok(r.some((x) => /New note with "boilerplate"/.test(x.text)), "capture stays one press away");
    await shot(page, "search-phone-none-day");
  });

  await step("a late body result never moves a pressed row", async () => {
    let release;
    const held = new Promise((r) => { release = r; });
    await page.route(/\/api\/search\?/, async (r) => { await held; await r.continue(); });
    try {
      await page.locator(".palette .cb-input").fill("launch");
      await page.waitForSelector('.palette .item[data-key="agent:website-relaunch"], .palette .item[data-key^="agent:"]', WAIT);
      const target = page.locator('.palette .item[data-key^="agent:"]').first();
      const key = await target.getAttribute("data-key");
      await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      release();
      await page.waitForResponse(/\/api\/search\?/, WAIT);
      await page.waitForTimeout(150);
      const under = await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest(".item")?.dataset.key, [x, y]);
      const seen = await page.evaluate(([px, py]) => {
        const el = document.elementFromPoint(px, py);
        return `${el?.className} · ${document.querySelector(".palette .results")?.textContent.slice(0, 300)}`;
      }, [x, y]);
      assert.equal(under, key, `the pressed row stayed under the finger (${seen})`);
      assert.equal(await page.locator('.palette .item[data-key^="text:"]').count(), 0, "body hits wait for the release");
      await page.mouse.up();
      await page.waitForSelector(".palette.command-bar", { state: "detached", ...WAIT });
    } finally {
      await page.unroute(/\/api\/search\?/);
    }
  });

  await step("a late body result keeps the keyboard-focused row still", async () => {
    await page.evaluate(async () => (await import("/web/state.ts")).go({ view: "today" }));
    await openBar(page);
    let release;
    const held = new Promise((r) => { release = r; });
    await page.route(/\/api\/search\?/, async (r) => { await held; await r.continue(); });
    try {
      await page.locator(".palette .cb-input").fill("launch");
      await page.waitForSelector('.palette .item[data-key^="agent:"]', WAIT);
      const list = await page.locator(".palette .results").boundingBox();
      const x = Math.floor(list.x + list.width / 2);
      const y = Math.floor(list.y + list.height - 120);
      await page.mouse.move(x, y);
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press("ArrowDown");
        if ((await page.locator(".palette .item.active").getAttribute("data-key")).startsWith("agent:")) break;
      }
      const active = page.locator(".palette .item.active");
      const key = await active.getAttribute("data-key");
      const before = (await active.boundingBox()).y;
      release();
      await page.waitForSelector('.palette .item[data-key^="text:"]', WAIT);
      // Replay WebKit's layout-induced zero-distance mousemove deterministically
      // even on engines that don't normally emit one. A real move must still work.
      const underPointer = await page.evaluate(([x, y]) => {
        const row = document.elementFromPoint(x, y)?.closest(".item");
        if (!row) return null;
        row.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }));
        return row.dataset.key;
      }, [x, y]);
      assert.ok(underPointer && underPointer !== key, "parked cursor is over a different result");
      const after = (await page.locator(".palette .item.active").boundingBox()).y;
      assert.equal(await page.locator(".palette .item.active").getAttribute("data-key"), key, "focus stays on the same row");
      assert.ok(Math.abs(after - before) <= 1, `row stayed put (${before} → ${after})`);
      await page.mouse.move(x + 10, y);
      assert.equal(await active.getAttribute("data-key"), underPointer, "moving the mouse changes selection");
    } finally {
      release();
      await page.unroute(/\/api\/search\?/);
    }
  });

  await step("opened result: 2 of N, Next, and Results back to the same row", async () => {
    await typeQuery(page, "launch");
    await page.locator('.palette .item[data-key="file:Projects/Website Relaunch/Launch plan.md"]').click();
    await waitRoutePath(page, "Projects/Website Relaunch/Launch plan.md");
    const trail = page.locator(".rs-trail:not(.hidden)");
    await trail.waitFor(WAIT);
    const text = await trail.innerText();
    assert.match(text, /“launch”/);
    assert.match(text, /\d+ of \d+/);
    await shot(page, "search-phone-trail-day");
    const before = (await trail.locator(".rs-trail-pos").innerText()).trim();
    await trail.locator(".rs-trail-next").click();
    await page.waitForFunction((b) => document.querySelector(".rs-trail .rs-trail-pos")?.textContent.trim() !== b, before, WAIT);
    const now = await route(page);
    assert.notEqual(now.path, "Projects/Website Relaunch/Launch plan.md", "Next opened another result");
    await page.locator(".rs-trail .rs-trail-back").click();
    await page.waitForSelector(".palette.command-bar", WAIT);
    assert.equal(await page.locator(".palette .cb-input").inputValue(), "launch", "the same query");
    await page.waitForFunction((p) => document.querySelector(".palette .item.active")?.dataset.key.endsWith(":" + p), now.path, WAIT);
  });

  await step("a deleted result resolves in its row, then opens its kept version", async () => {
    await typeQuery(page, "checklist");
    const key = "file:Projects/Website Relaunch/Launch checklist.md";
    await page.waitForSelector(`.palette .item[data-key="${key}"]`, WAIT);
    const res = await page.evaluate(async () => {
      const r = await fetch("/api/files/delete", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Peers": "1" },
        body: JSON.stringify({ path: "Projects/Website Relaunch/Launch checklist.md" }),
      });
      return r.status;
    });
    assert.equal(res, 200);
    await waitForAsync(page, async () => {
      const { allFiles } = await import("/web/state.ts");
      return !allFiles().some((f) => f.path === "Projects/Website Relaunch/Launch checklist.md");
    }, null, "the tree to drop the deleted file", WAIT.timeout);
    const y0 = (await page.locator(`.palette .item[data-key="${key}"]`).boundingBox()).y;
    await page.locator(`.palette .item[data-key="${key}"]`).click();
    await page.waitForSelector(`.palette .item[data-key="${key}"] .rs-text.is-deleted`, WAIT);
    const y1 = (await page.locator(`.palette .item[data-key="${key}"]`).boundingBox()).y;
    assert.ok(Math.abs(y1 - y0) <= 1, "the row stayed in its slot");
    assert.match(await page.locator(`.palette .item[data-key="${key}"]`).innerText(), /Deleted .* bring it back/);
    await shot(page, "search-phone-deleted-day");
    await page.locator(`.palette .item[data-key="${key}"]`).click();
    await page.waitForSelector(".deleted-page", WAIT);
  });

  await step("same name elsewhere is said as that, never as moved, then opens on request", async () => {
    await page.evaluate(async () => (await import("/web/state.ts")).go({ view: "today" }));
    await openBar(page);
    await typeQuery(page, "scratch");
    const key = "file:Inbox/Scratch idea.md";
    await page.waitForSelector(`.palette .item[data-key="${key}"]`, WAIT);
    const status = await page.evaluate(async () => {
      const r = await fetch("/api/files/move", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Peers": "1" },
        body: JSON.stringify({ from: "Inbox/Scratch idea.md", to: "Resources/Scratch idea.md" }),
      });
      return r.status;
    });
    assert.equal(status, 200);
    await waitForAsync(page, async () => {
      const { allFiles } = await import("/web/state.ts");
      return allFiles().some((f) => f.path === "Resources/Scratch idea.md");
    }, null, "the tree to show the moved file", WAIT.timeout);
    await page.locator(`.palette .item[data-key="${key}"]`).click();
    await page.waitForSelector(`.palette .item[data-key="${key}"] .rs-text.is-elsewhere`, WAIT);
    const said = await page.locator(`.palette .item[data-key="${key}"]`).innerText();
    assert.match(said, /Not at this path now · a file with this name is in\s+Resources/);
    assert.doesNotMatch(said, /moved/i, "a shared name is not proof of a move");
    await page.locator(`.palette .item[data-key="${key}"]`).click();
    await waitRoutePath(page, "Resources/Scratch idea.md");
  });


  await step("Tasks filter: open tasks are their own hits, with state, file and line", async () => {
    await page.evaluate(async () => (await import("/web/state.ts")).go({ view: "today" }));
    await openBar(page);
    await page.locator(".rs-filters .chip", { hasText: "Tasks" }).click();
    await typeQuery(page, "launch");
    await page.waitForSelector('.palette .item[data-key^="task:"]', WAIT);
    const r = await rows(page);
    const tasks = r.filter((x) => x.key.startsWith("task:"));
    assert.ok(r.every((x) => x.key.startsWith("task:") || x.group === "Do"), `only tasks and Do: ${r.map((x) => x.key).join(", ")}`);
    assert.equal(new Set(tasks.map((x) => x.key)).size, tasks.length, "distinct identities");
    const mine = tasks.filter((x) => x.key.includes(TASKS_FILE));
    assert.equal(mine.length, 2, `two open tasks in one file stay two hits (${mine.map((x) => x.text).join(" | ")})`);
    assert.ok(mine.some((x) => /Draft the launch email/.test(x.text) && /Line 1 · Launch tasks/.test(x.text)), "file and real line");
    assert.ok(mine.some((x) => /Launch party invites/.test(x.text) && /Line 2 · Launch tasks/.test(x.text)));
    assert.ok(!tasks.some((x) => /Launch dry run/.test(x.text)), "a done task is not an open task");
    assert.equal(tasks[0].group, "Open tasks");
    await shot(page, "search-phone-tasks-day");
  });

  await step("opening a task changes nothing, opens no chat, and shows its line", async () => {
    const before = readFileSync(join(fx.vault, TASKS_FILE), "utf8");
    await page.locator('.palette .item[data-key^="task:"]', { hasText: "Launch party invites" }).click();
    await waitRoutePath(page, TASKS_FILE);
    await page.waitForSelector(".rs-trail:not(.hidden)", WAIT);
    assert.equal(readFileSync(join(fx.vault, TASKS_FILE), "utf8"), before, "the file is untouched");
    const s = await page.evaluate(async () => (await import("/web/state.ts")).store.get().screen);
    assert.notEqual(s, "chat", "no chat opened");
    await page.waitForFunction(() => [...document.querySelectorAll(".page-body *")].some((el) => /Launch party invites/.test(el.textContent ?? "") && el.getBoundingClientRect().bottom > 0), null, WAIT);
  });

  await step("Browser Back reopens the Tasks list: query, filter and the same row", async () => {
    await page.goBack();
    await page.waitForSelector(".palette.command-bar", WAIT);
    assert.equal(await page.locator(".palette .cb-input").inputValue(), "launch");
    assert.equal(await page.locator(".rs-filters .chip[aria-pressed=true]").innerText(), "Tasks", "the filter came back");
    await page.waitForFunction(() => /Launch party invites/.test(document.querySelector(".palette .item.active")?.textContent ?? ""), null, WAIT);
    await closeBar(page);
    const hash = await page.evaluate(() => location.hash);
    await page.goBack();
    await page.waitForTimeout(400);
    assert.equal(await page.locator(".palette.command-bar").count(), 0, `no second reopen (${hash} → ${await page.evaluate(() => location.hash)})`);
  });

  await step("Browser Back from a note result: the same row, in the same place", async () => {
    await page.evaluate(async () => (await import("/web/state.ts")).go({ view: "today" }));
    await openBar(page);
    await typeQuery(page, "launch");
    const key = "file:Projects/Website Relaunch/Launch plan.md";
    const offset = () => page.evaluate((k) => {
      const row = [...document.querySelectorAll(".palette .item")].find((el) => el.dataset.key === k);
      return row.getBoundingClientRect().top - document.querySelector(".palette .results").getBoundingClientRect().top;
    }, key);
    await page.evaluate(() => { document.querySelector(".palette .results").scrollTop = 30; });
    const before = await offset();
    const keysBefore = await page.evaluate(() => [...document.querySelectorAll(".palette .results > *")].map((el) => el.dataset.key ?? el.className).join(" | "));
    await page.locator(`.palette .item[data-key="${key}"]`).click();
    await waitRoutePath(page, "Projects/Website Relaunch/Launch plan.md");
    await page.goBack();
    await page.waitForSelector(".palette.command-bar", WAIT);
    assert.equal(await page.locator(".palette .cb-input").inputValue(), "launch");
    await page.waitForFunction((k) => document.querySelector(".palette .item.active")?.dataset.key === k, key, WAIT);
    await page.waitForFunction(() => !document.querySelector(".palette .rs-searching"), null, WAIT);
    const after = await offset();
    const keys = await page.evaluate(() => [...document.querySelectorAll(".palette .results > *")].map((el) => el.dataset.key ?? el.className).join(" | "));
    assert.ok(Math.abs(after - before) <= 2, `row in the same place (${before} → ${after}; ${keysBefore} ⇒ ${keys})`);
    assert.equal((await route(page)).view, "today", "Back went back, not forward");
    await closeBar(page);
  });

  await step("Recent lists opened pages; a deleted one resolves in place", async () => {
    await openBar(page);
    await page.locator(".palette .cb-input").fill("");
    await page.waitForSelector('.palette .item[data-key^="recent:"]', WAIT);
    const r = await rows(page);
    assert.equal(r[0].group, "Recent");
    const gone = page.locator('.palette .item[data-key="recent:Projects/Website Relaunch/Launch checklist.md"]');
    if (await gone.count()) {
      assert.match(await gone.innerText(), /Moved or deleted/);
      await gone.click();
      await page.waitForSelector('.palette .item[data-key="recent:Projects/Website Relaunch/Launch checklist.md"] .rs-text.is-deleted', WAIT);
    }
    await shot(page, "search-phone-recent-day");
  });

  await step("phone: the trail sits in the reading pane and never covers the last line", async () => {
    await trailFit(page, "phone 393");
    await shot(page, "search-phone-trail-end-day");
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForTimeout(150);
    await trailFit(page, "phone 320");
    await page.setViewportSize({ width: 393, height: 852 });
  });

  await step("phone: 44 px targets, no sideways scroll at 393 and 320 px", async () => {
    await openBar(page);
    await typeQuery(page, "launch");
    const check = () => page.evaluate(() => ({
      small: [...document.querySelectorAll(".palette button")]
        .filter((el) => el.getClientRects().length)
        .map((el) => ({ c: el.className, t: el.textContent.trim().slice(0, 30), h: el.getBoundingClientRect().height }))
        .filter((r) => r.h < 44),
      clipped: [...document.querySelectorAll(".palette .rs-filters .chip")].some((el) => {
        const rect = el.getBoundingClientRect();
        return rect.left < 0 || rect.right > innerWidth + 0.5 || rect.width < 44;
      }),
      stretchedIcon: [...document.querySelectorAll(".palette .rs-row .room-file-symbol")].some((el) => el.getBoundingClientRect().width > 40),
      wide: document.documentElement.scrollWidth > innerWidth || [...document.querySelectorAll(".palette .rs-row")].some((el) => el.getBoundingClientRect().right > innerWidth + 0.5),
    }));
    const a = await check();
    assert.deepEqual(a.small, []);
    assert.equal(a.wide || a.clipped || a.stretchedIcon, false, "filter targets and file names fit at 393");
    await page.setViewportSize({ width: 320, height: 640 });
    const b = await check();
    assert.deepEqual(b.small, []);
    assert.equal(b.wide || b.clipped || b.stretchedIcon, false, "filter targets and file names fit at 320");
    await page.setViewportSize({ width: 393, height: 852 });
  });

  await step("phone night", async () => {
    await setTheme(page, "night");
    await typeQuery(page, "launch");
    const bg = await page.evaluate(() => getComputedStyle(document.querySelector(".palette.rs-bar")).backgroundColor);
    assert.equal(bg, "rgb(20, 36, 50)", "night paper");
    await shot(page, "search-phone-launch-night");
    await closeBar(page);
    await setTheme(page, "day");
  });
  await phone.ctx.close();

  // ---------------------------------------------------------------- desktop
  const desk = await fx.connect(browser, { width: 1280, height: 820 });
  await desk.page.waitForSelector(".app", WAIT);
  await desk.page.waitForFunction(() => document.documentElement.dataset.rooms?.includes("search"), null, WAIT);
  await step("desktop: the command bar ranks the same way, day and night", async () => {
    const p = desk.page;
    await p.keyboard.press("ControlOrMeta+k");
    await p.waitForSelector(".palette.rs-bar:not(.is-phone-search)", WAIT);
    await typeQuery(p, "launch");
    const r = await rows(p);
    assert.equal(r[0].key, "file:Inbox/Launch.md");
    assert.ok(r.some((x) => x.group === "Do"), "actions are under Do");
    await shot(p, "search-desktop-launch-day");
    await p.keyboard.press("Escape");
    await setTheme(p, "night");
    await p.keyboard.press("ControlOrMeta+k");
    await typeQuery(p, "launch");
    await shot(p, "search-desktop-launch-night");
    await p.keyboard.press("ArrowDown");
    await p.keyboard.press("Enter");
    await p.waitForSelector(".rs-trail:not(.hidden)", WAIT);
    await shot(p, "search-desktop-trail-night");
  });
  await step("desktop: the trail stays in the page beside the chat and clears the last line", async () => {
    await setTheme(desk.page, "day");
    await trailFit(desk.page, "desktop 1280");
    await shot(desk.page, "search-desktop-trail-end-day");
  });
  assert.deepEqual(desk.errors, [], "no page errors on desktop");
  assert.deepEqual(phone.errors, [], "no page errors on phone");
  await desk.ctx.close();

  // ---------------------------------------------------------------- Duo, open flat and upright
  for (const g of [{ id: "duo-flat", width: 951, height: 620 }, { id: "duo-upright", width: 669, height: 867 }]) {
    const duo = await fx.connect(browser, { width: g.width, height: g.height, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    await duo.page.waitForSelector(".app", WAIT);
    await duo.page.waitForFunction(() => document.documentElement.dataset.rooms?.includes("search"), null, WAIT);
    await step(`${g.id}: the trail stays in the visible pane and clears the last line`, async () => {
      const m = await trailFit(duo.page, g.id);
      console.log(`    (${g.id}: duo mode ${m.duo})`);
      await shot(duo.page, `search-${g.id}-trail-end-day`);
    });
    assert.deepEqual(duo.errors, [], `no page errors on ${g.id}`);
    await duo.ctx.close();
  }

  // ---------------------------------------------------------------- sign-out
  await step("after sign-out, Back brings no search back and nothing was stored", async () => {
    const out = await fx.connect(browser, { hasTouch: true, isMobile: true });
    const p = out.page;
    await p.waitForSelector(".app", WAIT);
    await openBar(p);
    await typeQuery(p, "launch");
    await p.locator('.palette .item[data-key="file:Projects/Website Relaunch/Launch plan.md"]').click();
    await waitRoutePath(p, "Projects/Website Relaunch/Launch plan.md");
    // History holds an opaque key only; storage holds no query. (Recent pages are the app's own list.)
    const kept = await p.evaluate(() => ({ state: JSON.stringify(history.state), storage: JSON.stringify([{ ...localStorage }, { ...sessionStorage }]) }));
    assert.doesNotMatch(kept.state, /launch/i, "no query or path in history state");
    assert.doesNotMatch(kept.storage, /"launch"|roomsSearch|rs-snap/i, "no query in storage");
    // Revoke this device; the next refused request (or the closed stream) drops this person's
    // state and reloads to pairing. Either may win, so wait for the load whichever comes first.
    const loaded = p.waitForEvent("load", { timeout: 15_000 });
    await p.evaluate(async () => {
      const { devices, current } = await (await fetch("/api/devices", { headers: { "X-Peers": "1" } })).json();
      const id = typeof current === "string" ? current : current?.device_id ?? devices.at(-1).device_id;
      await fetch(`/api/devices/${id}`, { method: "DELETE", headers: { "X-Peers": "1" } });
      void import("/web/lib/api.ts").then(({ api }) => api.get("/api/tasks").catch(() => {}));
    }).catch(() => { /* the reload can land first */ });
    await loaded;
    await p.waitForTimeout(400);
    await p.goBack().catch(() => {});
    await p.waitForTimeout(600);
    assert.equal(await p.locator(".palette.command-bar").count(), 0, "no search reopened");
    assert.doesNotMatch(await p.evaluate(() => document.body.textContent), /“launch”|Launch plan/, "no result or query on screen");
    await out.ctx.close();
  });
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(watchdog);
}

const failed = results.filter(([mark]) => mark === "✖").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
