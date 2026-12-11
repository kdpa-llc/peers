/** LAYOUT §21: drawer geometry, overlay focus, note stability, Point and the command bar. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { auditContrast } from "./e2e-finish-contrast.mjs";
import { playwright, ROOT, startDemo } from "./ink-probe.mjs";

const NOTE = "Areas/Health/A long note.md";
const SPACE = "Projects/Website Relaunch/Space/index.html";
const ENGINES = ["chromium", "webkit"];
const contrastNote = (engine) => `Areas/Health/Contrast sample (${engine}).md`;
const paragraphs = Array.from({ length: 48 }, (_, i) =>
  `Paragraph ${i + 1} has a distinct sentence for checking note selection and scrolling.`);
const mod = process.platform === "darwin" ? "Meta" : "Control";
const viewport = (width) => ({ width, height: 850 });
const pageFocus = (page, selector) => page.waitForFunction((target) => document.activeElement?.matches(target), selector);
const dock = (page) => page.locator(".companion-dock");
const scrim = (page) => page.locator(".companion-scrim");
const composer = (page) => page.locator(".bot-pane .composer textarea");
const team = (page) => page.locator(".app-rail .ar-toggle");
const pressed = (page, key) => page.keyboard.press(key);
const pageInert = (page) => page.locator("main.page-pane").evaluate((pane) => pane.inert);
const botInert = (page) => page.locator(".bot-pane").evaluate((pane) => pane.inert);
const viewNote = async (page, origin) => {
  await page.goto(`${origin}/?duo=none#/p/${encodeURI(NOTE)}`);
  await page.locator(".page-body p").last().waitFor({ state: "attached" });
  await dock(page).waitFor();
};
const canvas = (page) => page.locator("main.page-pane").evaluate((pane) => {
  const { left, width } = pane.getBoundingClientRect();
  return { left, width };
});

async function checkDrawerGeometry(page, origin) {
  await viewNote(page, origin);
  for (const width of [820, 1000, 1024, 1180, 1181, 1440]) {
    await page.setViewportSize(viewport(width));
    const tablet = width < 1181;
    const form = tablet ? ".companion-drawer" : ":not(.companion-drawer)";
    const sidebar = width >= 1440 ? ".panel-pinned" : ":not(.panel-pinned)";
    await page.locator(`#app${form}${sidebar}`).waitFor();
    const before = await canvas(page);
    await dock(page).click();
    await page.locator(`#app.companion-open${form}`).waitFor();
    const after = await canvas(page);
    if (tablet) {
      assert.deepEqual(after, before, `${width}px drawer keeps the canvas box`);
      assert.equal(await page.locator(".bot-pane").evaluate((pane) => getComputedStyle(pane).position), "fixed");
      assert.equal(await page.locator(".resizer[data-for='bot']").isVisible(), false);
      assert.equal(await page.locator(".bot-pane").evaluate((pane) => getComputedStyle(pane).transitionDuration), "0s",
        "reduced motion opens the drawer instantly");
      await scrim(page).click({ position: { x: 12, y: 120 } });
    } else {
      assert.ok(after.width < before.width, `${width}px companion takes a column`);
      assert.equal(await scrim(page).isVisible(), false);
      assert.equal(await pageInert(page), false);
      await page.locator(".bot-head .companion-close-btn").click();
    }
    await pageFocus(page, ".companion-dock");
    assert.deepEqual(await canvas(page), before, `${width}px canvas box after close`);
  }
}

async function checkOverlayInertness(page, origin) {
  await viewNote(page, origin);
  await dock(page).click();
  await pageFocus(page, ".bot-pane .composer textarea");
  assert.equal(await pageInert(page), true, "drawer makes the canvas inert");
  assert.equal(await botInert(page), false);
  for (const key of ["Tab", "Tab", "Tab", "Shift+Tab"]) {
    await pressed(page, key);
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest("main.page-pane")), false,
      "Tab stays out of the dimmed canvas");
  }
  await team(page).click();
  assert.equal(await pageInert(page), true, "Team peek makes the canvas inert");
  assert.equal(await botInert(page), true, "Team peek makes the drawer inert");
  const hit = await page.evaluate(() => {
    const box = document.querySelector(".bot-pane").getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + 24)?.id;
  });
  assert.equal(hit, "app", "the Team scrim takes clicks above the drawer");
  await pressed(page, "Escape");
  await pageFocus(page, ".app-rail .ar-toggle");
  assert.equal(await page.locator("#app.companion-open:not(.panel-peek)").count(), 1);
  assert.equal(await pageInert(page), true);
  assert.equal(await botInert(page), false);
  await composer(page).focus();
  await pressed(page, "Escape");
  await pageFocus(page, ".companion-dock");
  assert.equal(await pageInert(page), false, "Escape releases the canvas");

  await team(page).click();
  assert.equal(await pageInert(page), true, "Team peek alone makes the canvas inert");
  await pressed(page, "Escape");
  assert.equal(await pageInert(page), false, "closing the Team peek releases the canvas");
  await dock(page).click();
  await composer(page).fill("Draft across the breakpoint");
  await page.setViewportSize(viewport(1181));
  await page.locator("#app.companion-open:not(.companion-drawer)").waitFor();
  assert.equal(await pageInert(page), false, "column form releases the canvas");
  assert.equal(await botInert(page), false);
  assert.equal(await composer(page).inputValue(), "Draft across the breakpoint");
  await page.setViewportSize(viewport(820));
  await page.locator("#app.companion-open.companion-drawer").waitFor();
  assert.equal(await pageInert(page), true);
  await team(page).click();
  await page.setViewportSize(viewport(819));
  await page.locator("#app:not(.companion-drawer):not(.panel-peek)").waitFor();
  assert.equal(await scrim(page).isVisible(), false);
  assert.equal(await pageInert(page), false, "phone layout releases the canvas");
  assert.equal(await botInert(page), false, "phone layout releases the companion");

  for (const [duo, width] of [["open-vertical", 669], ["open-horizontal", 951], ["folded-book", 951]]) {
    await page.setViewportSize(viewport(width));
    await page.goto(`${origin}/?duo=${duo}#/p/${encodeURI(NOTE)}`);
    await page.locator(".page-body p").first().waitFor();
    await team(page).click();
    await page.locator("#app.panel-peek").waitFor();
    assert.equal(await pageInert(page), true, `${duo} peek makes the canvas inert`);
    assert.equal(await botInert(page), true, `${duo} peek makes the bot pane inert`);
    await pressed(page, "Escape");
    await page.locator("#app:not(.panel-peek)").waitFor();
    assert.equal(await pageInert(page), false);
    assert.equal(await botInert(page), false);
  }
}

async function checkGlobalFocus(page, origin) {
  for (const [route, action] of [["today", "scrim"], ["today", "Escape"], ["tasks", "button"], ["settings", "shortcut"]]) {
    await page.goto(`${origin}/?duo=none#/${route}`);
    const activeRail = ".app-rail :is(.ar-btn, .ar-settings)[aria-current='page']";
    await page.locator(activeRail).waitFor();
    await pressed(page, `${mod}+j`);
    await pageFocus(page, ".bot-pane .composer textarea");
    if (action === "scrim") await scrim(page).click({ position: { x: 12, y: 120 } });
    else if (action === "button") await page.locator(".bot-head .companion-close-btn").click();
    else await pressed(page, action === "Escape" ? action : `${mod}+Shift+Backslash`);
    await pageFocus(page, activeRail);
  }
}

async function checkNoteBody(page, origin) {
  await viewNote(page, origin);
  const result = await page.evaluate(async () => {
    const { store, loadState } = await import("/web/state.ts");
    const body = document.querySelector(".page-body");
    const scroll = body.closest(".page-scroll");
    const target = body.querySelectorAll("p")[12];
    target.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(target);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const before = { top: scroll.scrollTop, left: scroll.scrollLeft, anchor: selection.anchorNode,
      focus: selection.focusNode, text: selection.toString() };
    const batches = [];
    const stop = store.on(null, (_state, changed) => batches.push([...changed]));
    // Coalesce the interaction with the real state response in the same Store.flush().
    const set = store.set;
    store.set = function (patch) {
      if (typeof patch !== "function" && "vault" in patch) set.call(this, { tool: "point", threads: [] });
      set.call(this, patch);
    };
    try {
      const loaded = await loadState();
      return {
        loaded, batched: batches.some((keys) => ["vault", "bots", "tool", "threads"].every((key) => keys.includes(key))),
        sameBody: document.querySelector(".page-body") === body,
        sameScroll: scroll.scrollTop === before.top && scroll.scrollLeft === before.left && before.top > 0,
        sameSelection: selection.anchorNode === before.anchor && selection.focusNode === before.focus
          && selection.toString() === before.text && before.text.length > 0,
      };
    } finally {
      store.set = set;
      stop();
    }
  });
  assert.deepEqual(result, { loaded: true, batched: true, sameBody: true, sameScroll: true, sameSelection: true },
    "batched loadState keeps the same note body, scroll and selection");
}

async function checkPoint(page, origin, shots) {
  for (const width of [1048, 1440]) {
    await page.setViewportSize(viewport(width));
    await page.goto(`${origin}/?duo=none#/p/${encodeURI(SPACE)}`);
    await page.locator(".app-view[data-space-cards]").waitFor();
    await page.locator(`#app${width >= 1440 ? ".panel-pinned" : ":not(.panel-pinned)"}`).waitFor();
    await page.evaluate(async () => {
      const { closeCompanion, store } = await import("/web/state.ts");
      closeCompanion();
      store.set({ tool: "point" });
    });
    const frame = page.frameLocator(".app-frame");
    await frame.locator("html[data-pk-tool='point']").waitFor({ state: "attached" });
    const card = frame.locator("[data-card='narrow']");
    assert.equal((await card.boundingBox()).width, 180);
    await card.click();
    const pop = page.locator(".comment-pop");
    await pop.waitFor();
    const [box, pane] = await Promise.all([pop.boundingBox(), page.locator("main.page-pane").boundingBox()]);
    assert.ok(box.x >= pane.x + 7 && box.x + box.width <= pane.x + pane.width - 7,
      `${width}px narrow-card Point stays inside the canvas (popover left ${box.x}, canvas left ${pane.x})`);
    if (shots && width === 1440) await page.screenshot({ path: join(shots, "narrow-card-point.png") });
    await pressed(page, "Escape");
  }
}

async function checkCommandBar(page, origin) {
  await page.goto(`${origin}/?duo=none#/today`);
  await team(page).waitFor();
  const bar = page.locator(".command-bar");
  const input = bar.locator(".cb-input");
  await pressed(page, `${mod}+k`);
  await input.waitFor();
  assert.equal(await input.getAttribute("role"), "combobox");
  assert.equal(await input.getAttribute("aria-expanded"), "true");
  const active = () => input.getAttribute("aria-activedescendant");
  const first = await active();
  await pressed(page, "ArrowDown");
  const second = await active();
  assert.ok(first && second && first !== second, "the active descendant follows ArrowDown");
  assert.equal(await bar.locator("[aria-selected='true']").getAttribute("id"), second);
  assert.equal(await input.getAttribute("aria-controls"), "command-bar-results");
  await pressed(page, "ArrowUp");
  assert.equal(await active(), first, "the option keeps its ID across redraws");
  for (const shortcut of ["b", "Backslash"]) await pressed(page, `${mod}+${shortcut}`);
  assert.equal(await page.locator("#app.panel-peek").count(), 0, "a command bar owns the sidebar shortcuts");
  await pressed(page, "Tab");
  assert.equal(await active(), null, "no option is active in Ask Vault");
  await pressed(page, "Tab");
  assert.equal(await bar.locator(".cb-modes button[data-mode='capture']").getAttribute("aria-pressed"), "true");
  await input.type("- First task");
  await pressed(page, "Shift+Enter");
  await input.type("- Second task");
  assert.equal(await bar.isVisible(), true, "Shift+Enter inserts a newline instead of submitting");
  assert.equal(await input.inputValue(), "- First task\n- Second task");
  assert.equal(await input.getAttribute("rows"), "2", "multiline capture grows textarea rows");
  await input.fill("");
  await pressed(page, "Shift+Tab");
  assert.equal(await bar.locator(".cb-modes button[data-mode='ask']").getAttribute("aria-pressed"), "true");

  let finish;
  const wait = new Promise((resolve) => { finish = resolve; });
  await page.route("**/api/bots/*/messages", async (route) => {
    await wait;
    await route.fulfill({ status: 500, json: { error: "Test failure" } });
  });
  try {
    await input.fill("Failed question");
    await pressed(page, "Enter");
    await bar.waitFor({ state: "detached" });
    await pressed(page, `${mod}+k`);
    await input.fill("New text");
    finish();
    await page.getByRole("button", { name: "Put it back" }).click();
    assert.equal(await input.inputValue(), "New text\n\nFailed question");
    await pageFocus(page, ".command-bar .cb-input");
  } finally {
    finish();
    await page.unrouteAll({ behavior: "wait" });
  }
  await pressed(page, "Escape");

  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    store.set({ bots: store.get().bots.filter((bot) => bot.kind !== "vault") });
  });
  await pressed(page, `${mod}+k`);
  await input.waitFor();
  assert.equal(await bar.locator(".cb-modes").count(), 0);
  for (const key of ["Tab", "Shift+Tab"]) {
    await pressed(page, key);
    assert.equal(await input.evaluate((el) => el === document.activeElement), true,
      "a command bar without a vault agent keeps Tab inside");
  }
}

const checks = {
  "drawer geometry": checkDrawerGeometry,
  "overlay inertness": checkOverlayInertness,
  "global companion focus": checkGlobalFocus,
  "note body stability": checkNoteBody,
  "narrow-card Point": checkPoint,
  "command bar": checkCommandBar,
  "Day and Night contrast": (page, origin, _shots, engine) => auditContrast(page, origin, NOTE, mod, contrastNote(engine)),
};

export async function runTabletFinishJourney(root, pw, shots) {
  const demo = await startDemo(root, Number(process.env.PEERS_TABLET_FINISH_PORT ?? 47500), (vault) => {
    writeFileSync(join(vault, NOTE), paragraphs.join("\n\n") + "\n");
    for (const engine of ENGINES) writeFileSync(join(vault, contrastNote(engine)), `# ${engine} contrast sample\n`);
    mkdirSync(dirname(join(vault, SPACE)), { recursive: true });
    writeFileSync(join(vault, SPACE), `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="_peers/kit.css"><script src="_peers/peers.js"></script>
<script defer src="_peers/kit.js"></script>
<main><section class="pk-card" data-card="narrow" data-title="Narrow card" style="width:180px">
<h2>Narrow card</h2><p>Point at the whole card.</p></section></main>`);
  }, { demoStates: "Projects/Website Relaunch=asks;Projects/Kitchen Renovation=working" });
  const failures = [];
  try {
    for (const engine of ENGINES) {
      const browser = await pw[engine].launch();
      try {
        for (const [name, check] of Object.entries(checks)) {
          if (process.env.PEERS_TABLET_FINISH_CHECK && name !== process.env.PEERS_TABLET_FINISH_CHECK) continue;
          const context = await browser.newContext({
            viewport: viewport(1000), reducedMotion: "reduce", serviceWorkers: "block",
          });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(7000);
            await page.goto(demo.pair() + "&duo=none");
            await page.locator(".home-v2:not(.today-skeleton)").waitFor();
            await check(page, demo.origin, shots, engine);
            console.log(`  ✔ L6 ${engine} ${name}`);
          } catch (error) {
            console.error(`  ✖ L6 ${engine} ${name}: ${error.message}`);
            failures.push(error);
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await demo.stop();
  }
  if (failures.length) throw new AggregateError(failures, "Tablet and finish checks failed");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runTabletFinishJourney(ROOT, playwright());
}
