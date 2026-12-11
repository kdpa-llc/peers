import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { liveStepSummary } from "../src/vault/runs.ts";
import { VaultServer } from "../src/vault/server.ts";

const RUN_MS = 9_000;
const NOTE = "Plans/README.md";
const SPACE = "Plans/Space/index.html";
const STEP = /Searching files|Reading notes|Editing notes/;
const VIEWS = [
  { name: "desktop", viewport: { width: 1440, height: 900 }, query: "duo=none" },
  { name: "phone", viewport: { width: 393, height: 852 }, query: "duo=none", touch: true },
  { name: "Duo open sideways", viewport: { width: 951, height: 620 }, query: "duo=open-horizontal", touch: true, duo: true },
];

async function stepVisible(locator, step = STEP) {
  const line = locator.filter({ hasText: step });
  await line.waitFor({ timeout: 10_000 });
  assert.notEqual((await line.textContent()).trim(), "", "working step has text");
  return line;
}

async function waitForLive(page) {
  await page.evaluate(async () => { window.r2Store = (await import("/web/state.ts")).store; });
  await page.waitForFunction(() => window.r2Store.get().connection === "live");
}

function watchReads(...pages) {
  const reads = [];
  const record = (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && /^\/api\/(?:state|bots|today|threads)(?:\/|$)/.test(path)) reads.push(path);
  };
  for (const page of pages) page.on("request", record);
  return (where) => {
    for (const page of pages) page.off("request", record);
    assert.deepEqual(reads, [], where + " refetched data during activity updates");
  };
}

async function snapshotNote(page, selectText = true) {
  const before = await page.locator(".page-body").evaluate((body, shouldSelect) => {
    const scroll = body.closest(".page-scroll");
    const selection = getSelection();
    if (shouldSelect) {
      document.activeElement?.blur();
      const range = document.createRange();
      range.selectNodeContents(body.querySelectorAll("p")[8]);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    scroll.scrollTop = 300;
    window.r2Note = { body, scroll, anchor: selection.anchorNode, focus: selection.focusNode };
    return { text: selection.toString(), top: scroll.scrollTop, left: scroll.scrollLeft };
  }, selectText);
  assert.ok(before.top > 0, "the note is scrolled");
  if (selectText) assert.ok(before.text, "there is an active note selection");
  return before;
}

async function assertNoteHeld(page, before, where) {
  const after = await page.evaluate((hadSelection) => {
    const { body, scroll, anchor, focus } = window.r2Note;
    const current = document.querySelector(".page-body");
    const selection = getSelection();
    return {
      sameBody: current === body,
      sameScroll: current?.closest(".page-scroll") === scroll,
      sameSelection: !hadSelection || (selection.anchorNode === anchor && selection.focusNode === focus),
      text: selection.toString(),
      top: scroll.scrollTop,
      left: scroll.scrollLeft,
    };
  }, !!before.text);
  assert.deepEqual(after, { sameBody: true, sameScroll: true, sameSelection: true, ...before },
    where + " keeps the note's DOM, selection and scroll position");
}

async function assertEllipsis(line, rowSelector) {
  const metrics = await line.evaluate((el, selector) => {
    const row = el.closest(selector);
    const style = getComputedStyle(el);
    return {
      length: el.textContent.length,
      clipped: el.clientWidth > 0 && el.scrollWidth > el.clientWidth,
      ellipsis: style.textOverflow,
      overflowX: style.overflowX,
      whiteSpace: style.whiteSpace,
      rowOverflow: row.scrollWidth - row.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  }, rowSelector);
  assert.equal(metrics.length, 120);
  assert.ok(metrics.clipped && metrics.ellipsis === "ellipsis" && metrics.overflowX === "hidden"
    && metrics.whiteSpace === "nowrap" && metrics.rowOverflow <= 1 && metrics.pageOverflow <= 1,
    "the long step fits on one line without horizontal overflow: " + JSON.stringify(metrics));
}

async function checkDockAndChat(page, url, app, bot, title, touch, shots) {
  await page.goto(url(`p/${NOTE}`));
  const dock = page.locator(touch ? ".dock.is-floating .field" : ".companion-dock");
  await dock.locator(".dock-text").waitFor();
  await waitForLive(page);
  const chatTitle = `${title} in chat`;
  const id = await app.conversations.start(bot, "Show scripted steps in chat", { title: chatTitle, origin: "chat" });

  await stepVisible(dock.locator(".dock-text"), "Reading notes");
  await dock.locator(".dock-dot.working").waitFor({ timeout: 5000 });
  if (shots && touch) await page.screenshot({ path: join(shots, "r2-phone-dock.png") });

  const dockNote = await snapshotNote(page);
  const checkDockReads = watchReads(page);
  const longStep = liveStepSummary({ kind: "file_search", query: "W".repeat(160) });
  assert.ok(longStep.endsWith("…"), "the server cuts the long step with an ellipsis");
  // Publish through the demo engine's activity stream with the thread already working.
  app.engine.live.set(id, longStep);
  const dockLine = await stepVisible(dock.locator(".dock-text"), longStep);
  await assertEllipsis(dockLine, touch ? ".field" : ".companion-dock");
  await page.waitForTimeout(500);
  await assertNoteHeld(page, dockNote, "The closed chat");
  checkDockReads("The dock");

  await dock.click();
  await page.locator(".bot-head .conv-current").click();
  const row = page.locator(".conv-row", { hasText: chatTitle });
  await stepVisible(row.locator(".conv-meta .shimmer-text.working"));
  await row.locator(".conv-open").click();
  const live = page.locator(".work-line .work-label.shimmer-text.working");
  await stepVisible(live);
  assert.equal(await page.locator(".chat-live, .live-steps, .live-thinking-body").count(), 0, "legacy stacked live boxes must not exist");
  await page.waitForFunction(() => {
    const line = document.querySelector(".work-line .work-label.shimmer-text.working");
    return line && getComputedStyle(line).animationName === "none";
  });
  if (shots && !touch) await page.screenshot({ path: join(shots, "r2-chat.png") });
  await stepVisible(live, "Editing notes");
  // Start just after a scheduled conversation poll. It runs every 1.5 seconds
  // independently of activity, so the next half-second isolates activity updates.
  const poll = await page.waitForResponse((res) => res.request().method() === "GET"
    && new URL(res.url()).pathname === "/api/threads/" + id, { timeout: 2000 });
  await poll.finished();
  // The modal phone sheet makes the underlying note inert.
  if (touch) assert.equal(await page.locator(".page-pane").evaluate((pane) => pane.inert), true);
  const chatNote = await snapshotNote(page, !touch);
  const checkChatReads = watchReads(page);
  // Tag settled .msg nodes so we prove live activity ticks do not tear down the thread DOM.
  await page.evaluate(() => {
    let idx = 0;
    for (const el of document.querySelectorAll(".thread-body .msg:not(.work-turn)")) {
      el.__peersStableMsg = ++idx;
    }
  });
  const chatStep = liveStepSummary({ kind: "web_search", query: "M".repeat(160) });
  app.engine.live.set(id, chatStep);
  const chatLine = await stepVisible(live, chatStep);
  await assertEllipsis(chatLine, ".work-line");
  await page.waitForTimeout(500);
  const preserved = await page.evaluate(() => {
    const msgs = [...document.querySelectorAll(".thread-body .msg:not(.work-turn)")];
    return msgs.length > 0 && msgs.every((el, i) => el.__peersStableMsg === i + 1);
  });
  assert.equal(preserved, true, "settled chat message DOM nodes must stay identical across live activity updates");
  await assertNoteHeld(page, chatNote, "The open chat");
  checkChatReads("The chat");

  await live.waitFor({ state: "hidden", timeout: 10_000 });
  await page.locator(".bot-head [aria-label='Close chat'], .bot-head [aria-label='Close companion']").click();
  await dock.locator(".dock-text").waitFor();
  assert.equal(await dock.locator(".dock-dot.working").count(), 0);
  assert.match(await dock.locator(".dock-text").textContent(), /^Ask Plans…$|^Demo mode:|^Live steps on /);
  assert.equal(app.conversations.view(id).activity, undefined, "chat live step cleared on the server");
}

async function checkSpaceDock(page, url, app, bot, title, touch) {
  await page.goto(url(`p/${SPACE}`));
  const dock = page.locator(touch ? ".dock.is-floating .field" : ".companion-dock");
  const line = dock.locator(".dock-text");
  await page.locator(".app-view[data-space-cards]").waitFor();
  await page.locator(".space-controls .space-state").waitFor();
  await line.waitFor();
  await waitForLive(page);

  const id = await app.conversations.start(bot, "Show live steps in the space", { title: `${title} in the space`, origin: "chat" });
  await stepVisible(line, "Reading notes");
  await dock.locator(".dock-dot.working").waitFor();
  // The working transition may refresh bot and space data. Let those reads settle first.
  await page.waitForTimeout(500);

  const checkReads = watchReads(page);
  for (const step of ["Checking the space", "Reviewing space cards", "Updating the space"]) {
    app.engine.live.set(id, step);
    await stepVisible(line, step);
  }
  await page.waitForTimeout(500);
  checkReads("The space dock");

  const checkUnrelatedReads = watchReads(page);
  const updated = await page.evaluate((id) => {
    const { bots } = window.r2Store.get();
    const other = bots.find((bot) => bot.id !== id);
    if (!other) return false;
    window.r2Store.set({ bots: bots.map((bot) => {
      if (bot === other) return { ...bot, paused: !bot.paused };
      // A fresh bot list can carry a new object for the same space metadata.
      return bot.id === id ? { ...bot, space: { ...bot.space } } : bot;
    }) });
    return true;
  }, bot.def.id);
  assert.ok(updated, "the fixture has an unrelated bot");
  await stepVisible(line, "Updating the space");
  await page.waitForTimeout(500);
  checkUnrelatedReads("The space dock after an unrelated bot changed");

  await dock.locator(".dock-dot.working").waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(app.conversations.view(id).activity, undefined, "space live step cleared on the server");
}

async function checkSpaceVersion(page, app, bot) {
  const number = app.listSpaceVersions(bot.def.id).versions[0].n;
  const version = page.locator(".space-ver-btn");
  await version.getByText(`Version ${number}`, { exact: true }).waitFor();
  app.asActor(bot.def.id, () => {
    appendFileSync(join(app.root, SPACE), "\n<!-- Saved agent edit -->");
    app.scan();
  });
  try {
    await version.getByText(`Version ${number + 1}`, { exact: true }).waitFor({ timeout: 8_000 });
  } catch (cause) {
    throw new Error("The space header shows the next version after the save debounce", { cause });
  }
}

async function checkView(browser, browserName, view, app, server, shots) {
  const { viewport, touch, duo } = view;
  const context = await browser.newContext({
    viewport, hasTouch: !!touch, isMobile: !!touch, reducedMotion: "reduce", serviceWorkers: "block",
  });
  try {
    const bot = app.registry.byPath("Plans");
    const url = (route) => `${server.localOrigin}/?${view.query}#/${route}`;
    const home = await context.newPage();
    await home.goto(`${server.localOrigin}/?pair=${server.createPairingCode()}&${view.query}#/today`);
    await home.locator(".home-title").waitFor();
    await home.locator(`[data-bot="${bot.def.id}"]`).first().waitFor({ state: "attached" });
    const homeLine = home.locator(`[data-bot="${bot.def.id}"] .team-line.shimmer-text.working`);
    let team = home;
    if (touch && !duo) {
      team = await context.newPage();
      await team.goto(url("today"));
      await team.locator(".tabbar button", { hasText: "Team" }).click();
    } else if (duo) {
      await home.getByRole("button", { name: "Team", exact: true }).click();
    }
    const sidebar = team.locator(".agent-row", { hasText: "Plans" });
    await sidebar.locator(".agent-main").waitFor();

    await home.bringToFront();
    for (const tab of new Set([home, team])) await waitForLive(tab);

    const title = `Live steps on ${browserName} ${view.name}`;
    const id = await app.conversations.start(bot, "Show these scripted steps", { title, origin: "chat" });

    // The first normal state refresh establishes working. Subsequent step-only events
    // must update an already loaded Home, sidebar and dock without another fetch.
    const line = await stepVisible(homeLine, "Reading notes");
    assert.equal(await line.evaluate((el) => getComputedStyle(el).animationName), "none", "reduced motion stops the shimmer");
    const sidebarLine = await stepVisible(sidebar.locator(".last.shimmer-text.working"));
    assert.match(await sidebarLine.textContent(), touch && !duo ? STEP : /^Working: /);
    if (shots && !touch) await home.screenshot({ path: join(shots, "r2-home-sidebar.png") });

    const checkReads = watchReads(...new Set([home, team]));
    await stepVisible(homeLine, "Editing notes");
    // Leave time for the existing debounced refetch handlers to fire if miswired.
    await home.waitForTimeout(500);
    checkReads(view.name + " Home and Team");
    await homeLine.waitFor({ state: "hidden", timeout: 10_000 });
    await sidebar.locator(".last.shimmer-text.working").waitFor({ state: "hidden" });
    assert.equal(app.conversations.view(id).activity, undefined, "step cleared on the server");
    if (!duo) {
      await checkDockAndChat(home, url, app, bot, title, touch, shots);
      await checkSpaceDock(home, url, app, bot, title, touch);
      if (browserName === "chromium" && !touch) await checkSpaceVersion(home, app, bot);
    }
  } finally {
    await context.close();
  }
}

export async function runLiveStepsJourney(pw, shots) {
  const dir = mkdtempSync(join(tmpdir(), "peers-r2-"));
  const root = join(dir, "vault");
  let app, server;
  try {
    mkdirSync(join(root, "Plans", "Space"), { recursive: true });
    const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} has text to select.`);
    writeFileSync(join(root, NOTE), "# Plans\n\n" + paragraphs.join("\n\n") + "\n");
    writeFileSync(join(root, "Plans", "Space", "peers.app.json"), JSON.stringify({ name: "Plan", space: true }));
    writeFileSync(join(root, SPACE), `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<script src="_peers/peers.js"></script><script defer src="_peers/kit.js"></script>
<main class="pk-space"><section class="pk-card" data-card="plan"><h2>Plan</h2></section></main>`);
    const engine = new DemoEngine({ vaultRoot: root, delayMs: RUN_MS });
    app = await VaultApp.open({ root, stateDir: join(dir, "state"), engine, watcher: false, spaceSnapshotMs: 1_500 });
    server = new VaultServer(app, { port: Number(process.env.PEERS_LIVE_STEPS_PORT ?? 45535) });
    await server.listen();
    for (const name of ["chromium", "webkit"]) {
      const browser = await pw[name].launch();
      try {
        for (const view of VIEWS) {
          try {
            await checkView(browser, name, view, app, server, name === "chromium" ? shots : undefined);
            console.log(`  ✓ R2 live steps (${name}, ${view.name})`);
          } catch (cause) {
            throw new Error(`R2 live steps (${name}, ${view.name}): ${cause.message}`, { cause });
          }
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await server?.close();
    await app?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
