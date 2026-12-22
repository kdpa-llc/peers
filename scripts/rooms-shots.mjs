/** Matched Rooms reference captures. Both sides use the same fixtures and scripted roles. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, instant, plan, playwright, shot } from "./rooms-fixture.mjs";

const out = process.env.PEERS_ROOMS_SHOTS;
if (!out) throw new Error("Set PEERS_ROOMS_SHOTS to a temporary output folder.");
mkdirSync(out, { recursive: true });
const browserName = process.env.ROOMS_BROWSER || "chromium";
const browser = await playwright()[browserName].launch();
const sizes = [[320, 640], [360, 780], [393, 852], [820, 1024], [1180, 840], [1440, 900]];
const results = [];
// Optional axe-core script from a local development install. Only the
// disposable fixture runs it. It is never packaged with the web client.
const axe = process.env.PEERS_AXE ? readFileSync(process.env.PEERS_AXE, "utf8") : null;
const audits = [];
async function audit(page, stem) {
  if (!axe) return;
  if (await page.evaluate(() => !window.axe)) await page.evaluate(axe);
  const report = await page.evaluate(async () => {
    const { violations, incomplete, passes, testEngine } = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    });
    return {
      engine: testEngine.version,
      passes: passes.length,
      violations: violations.map(({ id, nodes }) => ({ id, targets: nodes.map((n) => n.target) })),
      review: incomplete.map(({ id, nodes }) => ({ id, targets: nodes.map((n) => n.target) })),
    };
  });
  audits.push({ stem, ...report });
  if (report.violations.length) {
    console.error(stem, report.violations.map((v) => v.id + " × " + v.targets.length).join(", "));
    process.exitCode = 1;
  }
}
const matched = !process.env.ROOMS_CONTEXT;
const themes = (process.env.ROOMS_THEMES ?? "day,night").split(",");
const chosen = (process.env.ROOMS_VARIANTS ?? "off,all").split(",");
const limit = process.env.ROOMS_WIDTHS?.split(",").map(Number);

function fingerprint(fx) {
  const today = fx.app.today();
  const files = fx.app.db.prepare("SELECT path,hash FROM vault_files ORDER BY path").all();
  const facts = {
    files, tz: fx.app.settings.tz,
    jobs: ["asks", "waiting", "replies"].map((key) =>
      today.needs_you[key].map((item) => [item.bot, item.title ?? item.question, item.answers])),
    working: today.bots.filter((b) => b.state === "working").map((b) => b.name),
    changes: today.changes.map((c) => c.path), tasks: today.tasks_open,
  };
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex");
}
async function capture(width, height, theme, rooms) {
  const fx = await fixture({ context: !matched });
  const signature = fingerprint(fx);
  const user = process.env.ROOMS_MEMBER ? fx.app.createUser("Jo", "member").id : undefined;
  const start = Date.now();
  const { page, errors, ctx } = await fx.connect(browser, {
    width, height, rooms: rooms === "default" ? "" : rooms, user, hasTouch: width < 820, colorScheme: theme === "night" ? "dark" : "light",
    init: async (p) => {
      // Show the same elapsed time on live work in every comparison. Animations
      // and timers continue to run while the wall clock stays fixed.
      await p.clock.setFixedTime(new Date(Date.parse(instant) + 5000));
      await p.addInitScript((mode) => { localStorage.setItem("peers.theme", mode); }, theme);
    },
  });
  const save = async (state, selector) => {
    await page.locator(selector).first().waitFor({ timeout: 12_000 });
    // Compare resting views. Keep editable focus in New, and remove any
    // residual tab focus from pointer navigation on both sides of the pair.
    await page.evaluate(async () => {
      if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
      await document.fonts.ready;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    // Measure and photograph the same resting frame. A quicker boot can
    // otherwise change the reported hit boxes while a panel is entering.
    await page.waitForFunction(() => document.getAnimations().every((a) =>
      (!a.pending && a.playState !== "running") || !Number.isFinite(a.effect?.getComputedTiming().endTime)
    ), null, { timeout: 5000 });
    const stem = [rooms, browserName, theme, width, state].join("-");
    const info = await page.evaluate(() => {
      const active = document.activeElement;
      const bounds = (node) => {
        const r = node.getBoundingClientRect();
        return [r.x, r.y, r.width, r.height].map(Math.round);
      };
      const controls = Array.from(document.querySelectorAll("button, [role=button], input, a[href], [role=tab]"))
        .filter((el) => !el.closest("[inert], [aria-hidden=true]") && el.getClientRects().length > 0);
      return {
        overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
        theme: document.documentElement.dataset.theme,
        focus: active?.tagName ?? "none",
        targets: controls.filter((el) => {
          const [x, y, w, h] = bounds(el);
          return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && (w < 44 || h < 44);
        }).map((b) => ({ name: b.className?.baseVal ?? String(b.className), box: bounds(b) })),
      };
    });
    results.push({ stem, rooms, width, height, state, signature, role: user ? "member" : "owner", ...info });
    assert.equal(info.theme, theme);
    await shot(page, stem);
    await audit(page, stem);
  };
  try {
    const trial = rooms !== "off" && rooms !== "default";
    await save("home", trial ? ".room-choice" : ".home-needs");
    if (process.env.ROOMS_HOME_ONLY) return;
    if (width < 820) {
      await page.locator(".tabbar [data-tab=agents]").click();
      await save("team", ".tree-pane .agent-main");
      await page.locator(".tabbar [data-tab=files]").click();
      await save("files", ".tree-pane .tree-scroll");
      await page.locator(".tabbar [data-tab=home]").click();
      await page.locator(".tabbar .tab-new").click();
      await save("new", trial ? ".rc-sheet" : ".new-sheet");
      await page.keyboard.press("Escape");
      await page.locator(trial ? ".rc-sheet" : ".new-sheet").waitFor({ state: "detached", timeout: 5000 });
    }
    const navigate = async (hash) => page.evaluate((h) => { location.hash = h; }, hash);
    // Use the actual control when leaving Home. Escape restored keyboard
    // focus to New. A synthetic hash jump alone would leave that ring behind.
    if (width < 820) {
      const tasks = trial ? page.locator('.tabbar [data-tab="tasks"]')
        : page.getByRole("button", { name: /^(?:All|See all) 13 tasks$/i });
      await tasks.first().click();
    } else await navigate("#/tasks");
    await save("tasks", trial ? ".rooms-tasks .rt-row-main" : ".tasks-view");
    await navigate("#/settings");
    await save("settings", trial ? ".rooms-settings-row" : ".settings-col");
    await navigate("#/p/" + plan.split("/").map(encodeURIComponent).join("/"));
    await save("note", ".page-body [data-line]");
    await navigate("#/today");
    await page.locator(trial ? ".room-choice" : ".home-needs").first().waitFor({ timeout: 8000 });
    if (trial) {
      await page.locator(".room-row").filter({ hasText: "Kitchen Renovation" }).first().click();
    } else {
      const bot = fx.app.today().bots.find((b) => b.state === "working");
      const thread = bot.active_threads.find((t) => t.state === "working");
      await navigate("#/chat/" + encodeURIComponent(bot.id) + "/" + encodeURIComponent(thread.thread_id));
    }
    await save("working", ".bot-pane .work-turn .work-label");
    assert.deepEqual(errors, []);
  } finally {
    await ctx.close();
    await fx.close();
    console.log(rooms, theme, width, Date.now() - start, "ms");
  }
}
try {
  for (const [width, height] of sizes) {
    if (limit && !limit.includes(width)) continue;
    for (const theme of themes) for (const rooms of chosen) await capture(width, height, theme, rooms);
  }
  assert.equal(new Set(results.map((s) => s.signature)).size, 1, "matched starting content, work, tasks and files");
} finally {
  writeFileSync(join(out, "geometry-" + browserName + ".json"), JSON.stringify(results, null, 2) + "\n");
  if (axe) {
    writeFileSync(join(out, "access-" + browserName + ".json"), JSON.stringify(audits, null, 2) + "\n");
    console.log(audits.length + " screens scanned, " + audits.filter((r) => r.violations.length).length + " with violations. Review unresolved rules in access-" + browserName + ".json.");
  }
  await browser.close();
}
