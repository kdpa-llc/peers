/** Text reflow and interaction checks, SPEC §8. Devices and spoken output still need human testing. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, plan, shot } from "./rooms-fixture.mjs";

const reports = [];
const failures = [];
const stressName = "ProjetsEtComptesPourUneTrèsLongueSemaineSansEspaces".repeat(2);
const deadline = setTimeout(() => { throw new Error("Rooms access check exceeded 220 seconds"); }, 220_000);
const cases = [
  { id: "large", width: 320, scale: 2 },
  { id: "night", width: 393, scale: 1, night: true },
  { id: "neutral", width: 393, scale: 1, night: true, neutral: true },
  { id: "forced", width: 360, scale: 1, forced: true },
  { id: "wide", width: 1280, scale: 2 },
];

function inspect(scope) {
  const root = document.querySelector(scope);
  const clipped = [];
  const missing = [];
  const cut = [];
  const within = (el) => {
    const r = el.getBoundingClientRect();
    return r.width && r.height && r.y < innerHeight && r.bottom > 0 && !el.closest("[inert],[hidden],.sr-only")
      && getComputedStyle(el).visibility === "visible";
  };
  const describe = (el) => [el.tagName.toLowerCase(), String(el.className).slice(0, 68),
    Math.round(el.clientWidth), el.scrollWidth, Math.round(el.clientHeight), el.scrollHeight].join(" ");
  const buttons = [...root.querySelectorAll("button,[role=button],input,textarea,select,a[href],summary")].filter(within);
  for (const el of buttons) {
    const r = el.getBoundingClientRect();
    if (!(el.getAttribute("aria-label") || el.innerText?.trim() || el.title || el.labels?.length || el.getAttribute("aria-labelledby") || el.placeholder || el.querySelector("img[alt]"))) {
      missing.push(describe(el));
    }
    if (r.left < -1 || r.right > innerWidth + 1) {
      let scroller = el.parentElement;
      while (scroller !== root && scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement;
      if (!scroller || scroller === root) cut.push(describe(el));
    }
  }
  // Check the actual text runs, not scrollWidth. Hit slop, box decorations
  // and the character above a card can all extend beyond their parents.
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const reported = new Set();
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const owner = node.parentElement;
    // inset(50%) is the standard way to keep text for screen readers only.
    if (!node.textContent?.trim() || !owner || !within(owner) || getComputedStyle(owner).clipPath === "inset(50%)"
      || owner.closest('svg,option,select,textarea,[aria-hidden=true],.sr-only')) continue;
    range.selectNodeContents(node);
    const ranges = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!ranges.length) continue;
    for (let el = owner; el && root.contains(el); el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.textOverflow === "ellipsis" || Number(style.webkitLineClamp) > 0) break;
      const scrollX = /auto|scroll/.test(style.overflowX);
      const scrollY = /auto|scroll/.test(style.overflowY);
      if (style.display !== "inline" && style.display !== "contents") {
        const rect = el.getBoundingClientRect();
        const bounded = el.matches("button,summary,h1,h2,h3,p,.tab-item,.rt-detail-title,.room-project");
        const leak = ranges.find((r) =>
          ((bounded || /clip|hidden/.test(style.overflowX)) && (r.left < rect.left - 3 || r.right > rect.right + 3))
          || ((bounded || /clip|hidden/.test(style.overflowY)) && (r.top < rect.top - 4 || r.bottom > rect.bottom + 4)));
        if (leak && !reported.has(el)) {
          reported.add(el);
          clipped.push(describe(el) + " child " + String(owner.className).slice(0, 45));
        }
      }
      if (scrollX || scrollY) break;
    }
  }
  // Reachable controls may extend targets with pseudo-elements. A neighbouring
  // control must not take the centre of a fully visible target.
  for (const el of buttons) {
    const b = el.getBoundingClientRect();
    if (b.left < 0 || b.right > innerWidth || b.top < 0 || b.bottom > innerHeight
      || el.disabled || getComputedStyle(el).pointerEvents === "none") continue;
    let visible = true;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const r = parent.getBoundingClientRect();
      if ((style.overflowX !== "visible" && (b.left < r.left - 1 || b.right > r.right + 1))
        || (style.overflowY !== "visible" && (b.top < r.top - 1 || b.bottom > r.bottom + 1))) {
        visible = false;
        break;
      }
    }
    if (!visible) continue;
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    if (!el.contains(hit)) cut.push(describe(el) + " behind " + (hit ? describe(hit) : "edge"));
  }
  return { width: innerWidth, rootFont: getComputedStyle(document.documentElement).fontSize,
    overflow: document.documentElement.scrollWidth - innerWidth, buttons: buttons.length, clipped, cut, missing,
    motion: matchMedia("(prefers-reduced-motion: reduce)").matches };
}

// The shared Night .btn rule can override one side of a valid token pair.
// Check the browser's *winning* colours while the control is on screen.
function commitContrast(button, compareBorder = false) {
  const style = getComputedStyle(button);
  const light = (css) => {
    const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(css);
    if (!rgb) throw Error("Expected an opaque commit colour, found " + css);
    const [r, g, b] = rgb.slice(1).map((value) => {
      const c = Number(value) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const a = light(compareBorder ? style.borderTopColor : style.color);
  const b = light(style.backgroundColor);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function run(browser, engine, settings) {
  const { width, scale, id, neutral, night, forced } = settings;
  const phone = width < 820;
  const fx = await fixture({ prepare(root) {
    writeFileSync(join(root, "Inbox", stressName + ".md"), "# " + stressName + "\n\n- [ ] " + stressName + "\n");
  } });
  const { page, ctx, errors } = await fx.connect(browser, {
    width, height: phone ? 740 : 900, isMobile: phone, hasTouch: phone, reducedMotion: "reduce",
    colorScheme: night ? "dark" : "light", ...(forced ? { forcedColors: "active" } : {}),
    init: async (p) => {
      await p.addInitScript((neutral) => {
        if (neutral) sessionStorage.setItem("peers.rooms.neutral", "1");
      }, Boolean(neutral));
      // Content and actions must not depend on decorative graphics.
      await p.route(/\/crew\/[^?]+\.(?:png|webp)(?:\?|$)/, (route) => route.abort());
    },
  });
  const assess = async (name, scope, ready) => {
    await page.locator(ready || scope).first().waitFor({ timeout: 10_000 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const report = { id, name, engine, ...await page.evaluate(inspect, scope) };
    reports.push(report);
    if (report.overflow > 1 || report.cut.length || report.clipped.length || report.missing.length || !report.motion) failures.push(report);
    await shot(page, [engine, id, name].join("-"));
  };
  const clickTab = (tab) => page.locator('.tabbar [data-tab="' + tab + '"]').click();
  const route = async (hash) => page.evaluate((hash) => { location.hash = hash; }, hash);
  try {
    await page.locator(".room-choice").first().waitFor();
    await page.evaluate((scale) => document.documentElement.style.setProperty("font-size", 16 * scale + "px", "important"), scale);
    if (neutral) assert.ok(await page.evaluate(() => document.documentElement.hasAttribute("data-rooms-neutral")));
    if (forced) assert.ok(await page.evaluate(() => matchMedia("(forced-colors: active)").matches));
    await assess("home", ".rooms-home");
    const activity = page.locator(".room-activity");
    for (const label of ["Details", "Read", "View"]) {
      const action = activity.getByRole("button", { name: new RegExp("\\b" + label + "$") });
      assert.equal(await action.count(), 1, id + " exposes " + label + " at every width");
      const visible = action.locator(".room-action-text:visible, .room-action-icon:visible");
      assert.equal(await visible.count(), 1, "show either an action label or a chevron");
    }
    if (night) {
      const choices = page.locator(".room-question .room-choice");
      assert.equal(await choices.count(), 2);
      for (const button of await choices.all()) {
        assert.ok(await button.evaluate(commitContrast) >= 4.5, id + " answer text contrast");
        assert.ok(await button.evaluate(commitContrast, true) >= 3, id + " answer border contrast");
      }
    }
    await page.locator(".room-see").first().click();
    await assess("evidence", ".rooms-home", ".room-source");
    if (phone) {
      await assess("tabs", ".tabbar");
      await page.locator(".tabbar .tab-new").click();
      const sheet = page.locator(".rc-sheet");
      await sheet.locator(".rc-input").fill("Tomorrow’s project");
      await assess("new", ".rc-sheet", ".rc-exact");
      assert.equal(await sheet.getAttribute("aria-modal"), "true");
      if (id === "large") {
        // A long name belongs in the scrollable destination. In a fixed title
        // or button it can displace every field at 320 px with 200% text.
        const file = join(fx.vault, "Inbox", stressName + ".md");
        const original = readFileSync(file, "utf8");
        for (const mode of ["tasks", "note"]) {
          await sheet.locator("#rc-mode-" + mode).click();
          await sheet.locator(".rc-input").fill(mode === "tasks" ? "Enviar o café\nAção amanhã\n更新する" : "Field visit\nTake a notebook");
          await sheet.locator(".rc-dest").click();
          await sheet.locator(".rc-filter").fill("ProjetsEtComptes");
          await assess(mode + "-picker", ".rc-sheet", ".rc-option");
          await sheet.locator(".rc-option", { hasText: stressName }).first().click();
          await assess(mode + "-preview", ".rc-sheet", ".rc-exact");
          assert.ok((await sheet.locator(".rc-dest-main").innerText()).includes(stressName));
          assert.equal(await sheet.locator(".rc-primary").getAttribute("aria-describedby"), "rc-destination");
          assert.ok((await sheet.locator("#rc-destination").innerText()).includes(stressName));
          await sheet.getByRole("button", { name: "Show exact text" }).click();
          const exact = sheet.locator("#rc-exact-text");
          await exact.scrollIntoViewIfNeeded();
          await assess(mode + "-exact", ".rc-sheet", "#rc-exact-text");
          const insert = await exact.textContent();
          assert.equal(readFileSync(file, "utf8"), original);
          await sheet.locator(".rc-primary").click();
          await assess(mode + "-saved", ".rc-sheet", ".rc-receipt-path");
          assert.equal(await sheet.locator(".rc-primary").getAttribute("aria-describedby"), null);
          assert.equal(readFileSync(file, "utf8"), original + insert);
          assert.equal(await sheet.locator(".rc-body").evaluate((el) => el.scrollTop), 0);
          assert.ok((await sheet.locator(".rc-receipt-path").innerText()).includes(stressName));
          await sheet.locator(".rc-receipt-actions .rc-strong").scrollIntoViewIfNeeded();
          await assess(mode + "-open", ".rc-sheet", ".rc-receipt-actions .rc-strong");
          await sheet.getByRole("button", { name: "Undo", exact: true }).click();
          await assess(mode + "-undone", ".rc-sheet", ".rc-receipt.is-undone");
          assert.equal(readFileSync(file, "utf8"), original);
          if (mode === "tasks") await sheet.locator(".rc-primary").click();
        }
      }
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      assert.ok(await page.evaluate(() => document.activeElement.matches(".tab-new")));
      await page.locator('.room-tools:visible [aria-label="Search"]').first().click();
      await page.locator(".cb-input").fill("Projets");
      await assess("search", ".palette", ".rs-row");
      await page.keyboard.press("Escape");
      await page.locator(".palette").waitFor({ state: "detached" });
      await clickTab("agents");
      await assess("team", ".tree-pane", ".tree-pane .agent-main");
      await clickTab("files");
      await assess("files", ".tree-pane", ".room-directory-heading");
      await clickTab("tasks");
    } else {
      await route("#/tasks");
    }
    await assess("tasks", ".rooms-tasks", ".rt-row-main");
    if (!forced) {
      const commit = page.locator(".rooms-tasks .rt-add-btn");
      const ratio = await commit.evaluate(commitContrast);
      assert.ok(ratio >= 4.5, id + " Add task contrast " + ratio.toFixed(2));
    }
    await page.locator(".rt-row-main").first().click();
    await assess("detail", phone ? ".rt-sheet" : ".rt-detail-pane", ".rt-detail-inner");
    if (phone) {
      await page.keyboard.press("Escape");
      await page.locator(".rt-sheet").waitFor({ state: "detached" });
    }
    await route("#/settings");
    await assess("settings", ".page-pane", ".rooms-settings-row");
    await route("#/p/" + plan.split("/").map(encodeURIComponent).join("/"));
    await assess("reading", ".page-pane", ".page-body [data-line]");
    await route("#/today");
    if (phone) await clickTab("home");
    await page.locator(".room-caption:visible").first().click();
    await assess("chat", ".bot-pane", ".bot-pane .room-chat-question");
    assert.deepEqual(errors, []);
    console.log(engine, id, "finished");
  } finally {
    await ctx.close();
    await fx.close();
  }
}

try {
  for (const engine of process.env.ROOMS_BROWSER ? [process.env.ROOMS_BROWSER] : ["chromium", "webkit"]) {
    const browser = await playwright()[engine].launch();
    try {
      for (const settings of cases) {
        if (process.env.ROOMS_ACCESS && settings.id !== process.env.ROOMS_ACCESS) continue;
        if (engine === "webkit" && settings.forced) continue;
        await run(browser, engine, settings);
      }
    } finally { await browser.close(); }
  }
} finally {
  clearTimeout(deadline);
  if (process.env.PEERS_ROOMS_REPORT) writeFileSync(process.env.PEERS_ROOMS_REPORT, JSON.stringify(reports, null, 2));
  for (const row of failures) console.error(row.engine, row.id, row.name, JSON.stringify(row));
  console.log(reports.length, "screens checked.", failures.length, "need attention.");
}
if (failures.length) process.exitCode = 1;
