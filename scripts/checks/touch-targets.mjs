/**
 * Touch-target audit at phone (393x852) and folded cover sizes (466x678, 678x466).
 * Hit-tests every visible interactive control on every main screen to verify a
 * 44x44 CSS px unobstructed target. Exceptions are limited to links inside running
 * prose and controls marked data-tap="extended" whose pseudo-element reaches 44x44.
 */
import assert from "node:assert/strict";
import { fixture, plan, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const deadline = setTimeout(() => { console.error("Touch targets check timed out"); process.exit(1); }, 180_000);
deadline.unref();

const SPACE_HASH = "#/p/Projects/Website%20Relaunch/Space/index.html";
const NOTE_HASH = "#/p/" + plan.split("/").map(encodeURIComponent).join("/");
const STEP = 10_000;

/** Screens reached through a control that one of the sizes may not have. Every other size must reach them. */
const OPTIONAL = ["Chat (question card)", "Files (folder)", "History menu", "Chat More menu", "Chat composer menu", "Space More menu"];
// A folding phone shows folders open in Files and the attach and mention buttons in the composer.
const FOLD_WITHOUT = ["Files (folder)", "Chat composer menu"];

const VIEWPORTS = [
  { name: "phone 393x852", width: 393, height: 852, mode: "none", rail: "none", env: null, without: [] },
  {
    name: "cover 466x678",
    width: 466,
    height: 678,
    mode: "closed-portrait",
    rail: "right",
    env: { standalone: true, angle: 0, safe: { right: 84, bottom: 34 } },
    without: FOLD_WITHOUT,
  },
  {
    name: "sideways 678x466",
    width: 678,
    height: 466,
    mode: "closed-landscape",
    rail: "right",
    env: { standalone: true, angle: 90, safe: { right: 84, bottom: 21 } },
    without: FOLD_WITHOUT,
  },
];

function installPosture(env) {
  return (page) => page.addInitScript((initial) => {
    Object.defineProperty(navigator, "standalone", { configurable: true, get: () => Boolean(initial.standalone) });
    Object.defineProperty(screen, "orientation", {
      configurable: true,
      value: {
        get angle() { return initial.angle ?? 0; },
        type: initial.angle === 90 ? "landscape-primary" : "portrait-primary",
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const computed = window.getComputedStyle;
    window.getComputedStyle = function (el, ...rest) {
      const style = computed.call(this, el, ...rest);
      if (!el?.style?.cssText.includes("safe-area-inset")) return style;
      const s = initial.safe ?? {};
      return new Proxy(style, {
        get(target, key) {
          if (key === "paddingTop") return `${s.top ?? 0}px`;
          if (key === "paddingRight") return `${s.right ?? 0}px`;
          if (key === "paddingBottom") return `${s.bottom ?? 0}px`;
          if (key === "paddingLeft") return `${s.left ?? 0}px`;
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
  }, env);
}

async function settle(page) {
  await page.evaluate(async () => {
    const running = document.getAnimations().filter(
      (a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity,
    );
    await Promise.race([
      Promise.all(running.map((a) => a.finished.catch(() => {}))),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

const HIT_AUDIT = ({ screen, scope, min }) => {
  const QUERY = [
    "button",
    "a[href]",
    "[role=tab]",
    "[role=radio]",
    "[role=menuitem]",
    "[role=menuitemcheckbox]",
    "[role=switch]",
    "[role=button]",
    "input",
    "select",
    "textarea",
    "summary",
  ].join(", ");

  const vis = (el) => {
    if (!el.getClientRects().length || el.closest("[inert], [aria-hidden='true'], .sr-only")) return false;
    for (let c = el; c instanceof Element; c = c.parentElement) {
      const cs = getComputedStyle(c);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0 || cs.pointerEvents === "none") {
        return false;
      }
    }
    return true;
  };

  const describe = (el) => {
    const parts = [];
    for (let c = el, i = 0; c && c !== document.body && i < 3; c = c.parentElement, i++) {
      let s = c.tagName.toLowerCase();
      if (c.id) s += "#" + c.id;
      const cls = [...c.classList].filter((k) => k && k !== "active" && k !== "selected").slice(0, 2);
      if (cls.length) s += "." + cls.join(".");
      parts.unshift(s);
    }
    const label = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "")
      .trim().replace(/\s+/g, " ").slice(0, 32);
    return label ? `${parts.join(" > ")} ["${label}"]` : parts.join(" > ");
  };

  const owns = (el, x, y) => {
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === el || el.contains(hit)));
  };

  const roots = [...document.querySelectorAll(scope)];
  const findings = [];
  let checked = 0;

  for (const root of roots) {
    if (!vis(root)) continue;
    for (const el of root.querySelectorAll(QUERY)) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
      if (!vis(el)) continue;
      // Exception: links inside running prose text.
      if (el.matches(".md a, .md-block a, .page-body p a, .msg .bubble a")) continue;

      const r = el.getBoundingClientRect();
      if (r.width <= 0.5 || r.height <= 0.5) continue;

      // Skip controls partially scrolled off the edge of a scrollable document/iframe.
      const scroller = document.scrollingElement;
      const docScrollableY = scroller ? scroller.scrollHeight > innerHeight + 1 : false;
      if (docScrollableY && (r.top < -0.5 || r.bottom > innerHeight + 0.5)) continue;

      // Clip by scrolling/overflow ancestors so rows scrolled out of a list are skipped.
      let { left, right, top, bottom } = r;
      let clippedByScroll = false;
      for (let c = el.parentElement; c && c !== document.body; c = c.parentElement) {
        const cs = getComputedStyle(c);
        const cr = c.getBoundingClientRect();
        if (/hidden|clip|auto|scroll/.test(cs.overflowX)) {
          if (r.left < cr.left - 1 || r.right > cr.right + 1) clippedByScroll = true;
          left = Math.max(left, cr.left);
          right = Math.min(right, cr.right);
        }
        if (/hidden|clip|auto|scroll/.test(cs.overflowY)) {
          if (r.top < cr.top - 1 || r.bottom > cr.bottom + 1) clippedByScroll = true;
          top = Math.max(top, cr.top);
          bottom = Math.min(bottom, cr.bottom);
        }
        if (cs.position === "fixed") break;
      }
      if (clippedByScroll && (right - left < r.width - 1 || bottom - top < r.height - 1)) continue;
      if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;

      const cx = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
      const cy = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
      checked++;

      if (!owns(el, cx, cy)) {
        const blocker = document.elementFromPoint(cx, cy);
        findings.push({
          screen,
          kind: "covered",
          selector: describe(el),
          detail: `covered by ${blocker ? describe(blocker) : "nothing"}`,
          box: `${Math.round(r.width)}x${Math.round(r.height)}`,
        });
        continue;
      }

      const run = (dx, dy) => {
        let n = 0;
        for (let d = 1; d <= 48; d++) {
          if (!owns(el, cx + dx * d, cy + dy * d)) break;
          n = d;
        }
        return n;
      };
      const w = run(-1, 0) + run(1, 0) + 1;
      const h = run(0, -1) + run(0, 1) + 1;
      // Controls without data-tap="extended" must also have a >= 44 box unless hit-tested >= 44.
      const extended = el.dataset.tap === "extended";
      const effW = extended ? w : Math.min(w, Math.round(r.width * 10) / 10);
      const effH = extended ? h : Math.min(h, Math.round(r.height * 10) / 10);
      if (effW < min - 0.1 || effH < min - 0.1) {
        findings.push({
          screen,
          kind: "small",
          selector: describe(el),
          detail: `hit ${w}x${h}, box ${Math.round(r.width * 10) / 10}x${Math.round(r.height * 10) / 10}${extended ? " [extended]" : ""}`,
        });
      }
    }
  }
  return { checked, findings };
};

async function audit(page, allFindings, screen, scope = "body") {
  await settle(page);
  const { checked, findings } = await page.evaluate(HIT_AUDIT, { screen, scope, min: 44 });
  assert.ok(checked > 0, `${screen}: expected visible interactive controls in ${scope}`);
  allFindings.push(...findings);
  return { checked, failed: findings.length };
}

async function auditSpaceFrame(page, allFindings, screen) {
  const frame = page.frames().find((f) => f.url().includes("/apps/"));
  assert.ok(frame, `${screen}: space iframe missing`);
  const firstBtn = frame.locator("button, a[href]").first();
  if (await firstBtn.count()) await firstBtn.scrollIntoViewIfNeeded();
  const { checked, findings } = await frame.evaluate(HIT_AUDIT, {
    screen: `${screen} (iframe)`,
    scope: "body",
    min: 44,
  });
  assert.ok(checked > 0, `${screen}: expected controls inside space iframe`);
  allFindings.push(...findings);
}

async function navigateHash(page, hash) {
  await page.evaluate((h) => { location.hash = h; }, hash);
}

async function runViewport(browser, fx, vp, allFindings) {
  const { page, ctx, errors } = await fx.connect(browser, {
    width: vp.width,
    height: vp.height,
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
    deviceScaleFactor: 2,
    init: vp.env ? installPosture(vp.env) : undefined,
  });
  const tag = (name) => `[${engine}] ${vp.name} · ${name}`;
  const screens = new Set();
  const check = async (name, scope = "body") => {
    screens.add(name);
    await audit(page, allFindings, tag(name), scope);
  };

  try {
    await page.locator(`#app[data-duo-mode="${vp.mode}"][data-duo-rail="${vp.rail}"]`).waitFor({ state: "attached", timeout: 15_000 });
    await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });

    // 1. Home
    await check("Home");

    // 1b. Chat with an open question card (when Home shows the caption link into the ask thread)
    const caption = page.locator(".rooms-home .room-caption:visible").first();
    if (await caption.count()) {
      await caption.click();
      await page.locator(".bot-pane .room-chat-question").waitFor({ timeout: STEP });
      await check("Chat (question card)", ".bot-pane");
      await page.locator('.bot-head [aria-label="Back"]:visible, .bot-head [aria-label="Close chat"]:visible, .duo-rail-actions button[aria-label="Back"]:visible, .tabbar [data-tab="home"]:visible').first().click();
      await page.locator(".rooms-home .room-choice").first().waitFor({ timeout: STEP });
    }

    // 2. Spaces list (opened from Home)
    await page.locator(".room-spaces-all").click();
    await page.locator(".rsp-sheet").waitFor({ timeout: STEP });
    await check("Spaces list", ".rsp-sheet");
    await page.keyboard.press("Escape");
    await page.locator(".rsp-sheet").waitFor({ state: "detached", timeout: STEP });

    // 3. New sheet
    if (vp.mode === "closed-landscape") {
      await page.locator(".room-sideways-new").click();
    } else if (vp.rail !== "none") {
      await page.locator('.duo-rail-actions button[aria-haspopup="dialog"]').first().click();
    } else {
      await page.locator(".tabbar .tab-new").click();
    }
    await page.locator(".rc-sheet").waitFor({ timeout: STEP });
    await check("New sheet", ".rc-sheet");
    await page.keyboard.press("Escape");
    await page.locator(".rc-sheet").waitFor({ state: "detached", timeout: STEP });

    // 4. Search
    if (vp.rail !== "none") {
      const railSearch = page.locator('.duo-rail-nav button[aria-label="Search"]');
      if (await railSearch.count()) await railSearch.click();
      else await page.keyboard.press("ControlOrMeta+k");
    } else {
      await page.locator('.rooms-home .room-tools button[aria-label="Search"]').first().click();
    }
    await page.locator(".palette .cb-input").waitFor({ timeout: STEP });
    await check("Search", ".palette");
    await page.keyboard.press("Escape");
    await page.locator(".palette").waitFor({ state: "detached", timeout: STEP });

    // 5. Team
    await page.locator('.tabbar button[aria-label="Team"], .tabbar [data-tab="agents"]').first().click();
    await page.locator(".tree-pane .agent-main").first().waitFor({ timeout: STEP });
    await check("Team");

    // 6. Files (root and inside Projects)
    await page.locator('.tabbar button[aria-label="Files"], .tabbar [data-tab="files"]').first().click();
    await page.locator(".tree-pane .tree-row").first().waitFor({ timeout: STEP });
    await check("Files");
    const projectsRow = page.locator('.tree-pane .tree-row[data-path="Projects"]').first();
    if (await projectsRow.isVisible()) {
      await projectsRow.click();
      await page.locator('.tree-pane .tree-row[data-path="Projects/Website Relaunch"]').waitFor({ timeout: STEP });
      await check("Files (folder)");
    }

    // 7. Tasks and a task
    await navigateHash(page, "#/tasks");
    await page.locator(".rooms-tasks .rt-row-main").first().waitFor({ timeout: STEP });
    await check("Tasks");
    await page.locator(".rooms-tasks .rt-row-main").first().click();
    await page.locator(".rt-sheet").waitFor({ timeout: STEP });
    await check("Task detail sheet", ".rt-sheet");
    await page.keyboard.press("Escape");
    await page.locator(".rt-sheet").waitFor({ state: "detached", timeout: STEP });

    // 8. Agenda
    await navigateHash(page, "#/tasks?agenda=week");
    await page.locator(".ra-calendar").waitFor({ timeout: STEP });
    await check("Agenda");

    // 9. Settings and each section
    await navigateHash(page, "#/settings");
    await page.locator(".rooms-settings-index .rooms-settings-row").first().waitFor({ timeout: STEP });
    await check("Settings index");
    const sections = await page.locator(".rooms-settings-row").evaluateAll((rows) =>
      rows.map((r) => r.dataset.section).filter(Boolean),
    );
    assert.ok(sections.length >= 6, `${vp.name}: expected settings sections, got ${sections.length}`);
    for (const id of sections) {
      await page.locator(`.rooms-settings-row[data-section="${id}"]`).click();
      await page.locator(`.rooms-settings[data-open="${id}"] .rooms-settings-pane`).waitFor({ timeout: STEP });
      await check(`Settings (${id})`);
      const back = page.locator(".rooms-settings-back:visible");
      if (await back.count()) {
        await back.click();
        await page.locator(".rooms-settings-index").waitFor({ timeout: STEP });
      }
    }

    // 10. Review (#/needs)
    await navigateHash(page, "#/needs");
    await page.locator(".needs-screen .needs-choice").first().waitFor({ timeout: STEP });
    await check("Review");

    // 11. Note + menus + comment sheet + marking mode
    await navigateHash(page, NOTE_HASH);
    await page.locator(".page-body [data-line]").first().waitFor({ timeout: STEP });
    await check("Note");

    // Note More menu
    const moreBtn = page.locator('.page-head button[aria-label="More"], .duo-rail-actions button[aria-label="More"]').first();
    await moreBtn.click();
    await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
    await check("Note More menu", '.menu[role="menu"]');
    await page.keyboard.press("Escape");
    await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });

    // History sheet/menu
    const histBtn = page.locator(".rooms-history-btn:visible");
    if (await histBtn.count()) {
      await histBtn.click();
      await page.locator(".page-ver-menu").waitFor({ timeout: STEP });
      await check("History menu", ".page-ver-menu");
      await page.keyboard.press("Escape");
      await page.locator(".page-ver-menu").waitFor({ state: "detached", timeout: STEP });
    }

    // Comment mode & Comment sheet on a note paragraph
    const commentTrigger = page.locator(".room-note-comment:visible, .dock .comment-btn:visible").first();
    if (await commentTrigger.count()) {
      await commentTrigger.click();
    } else {
      await moreBtn.click();
      await page.locator('.menu[role="menu"] .comment-btn, .menu[role="menu"] [role="menuitem"]').filter({ hasText: /Comment/ }).first().click();
    }
    await page.locator(".dock.is-active").waitFor({ state: "attached", timeout: STEP });
    await check("Note (commenting)");
    await page.locator(".page-body .md-block").filter({ hasText: "Content locks on March 6." }).first().click();
    await page.locator(".comment-pop").waitFor({ timeout: STEP });
    await check("Comment sheet", ".comment-pop");
    await page.keyboard.press("Escape");
    await page.locator(".comment-pop").waitFor({ state: "detached", timeout: STEP });

    // 12. Chat (opened from the note, plus agent menu and composer menu)
    const chatOpener = page.locator(".dock .field:visible, .duo-rail-ask:visible").first();
    await chatOpener.click();
    await page.locator(".bot-pane .composer textarea").waitFor({ timeout: STEP });
    await check("Chat", ".bot-pane");

    const chatMore = page.locator('.bot-head button[aria-label="More"]:visible, .bot-head button[aria-label="Agent menu"]:visible').first();
    if (await chatMore.count()) {
      await chatMore.click();
      await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
      await check("Chat More menu", '.menu[role="menu"]');
      await page.keyboard.press("Escape");
      await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });
    }

    // Chat composer + menu if present
    const compAdd = page.locator(".bot-pane .composer-add:visible");
    if (await compAdd.count()) {
      await compAdd.click();
      await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
      await check("Chat composer menu", '.menu[role="menu"]');
      await page.keyboard.press("Escape");
      await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });
    }
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen !== "chat", null, { timeout: STEP });

    // 13. Space (shell + More menu + iframe)
    await navigateHash(page, SPACE_HASH);
    await page.locator(".app-view iframe").waitFor({ timeout: STEP });
    await page.frameLocator(".app-view iframe").locator(".pk-title").first().waitFor({ timeout: STEP });
    await check("Space");
    const spaceMore = page.locator('.space-head button[aria-label="More"]:visible, .page-head button[aria-label="More"]:visible, .duo-rail-actions button[aria-label="More"]:visible').first();
    if (await spaceMore.count()) {
      await spaceMore.click();
      await page.locator('.menu[role="menu"]').waitFor({ timeout: STEP });
      await check("Space More menu", '.menu[role="menu"]');
      await page.keyboard.press("Escape");
      await page.locator('.menu[role="menu"]').waitFor({ state: "detached", timeout: STEP });
    }
    await auditSpaceFrame(page, allFindings, tag("Space"));

    assert.deepEqual(OPTIONAL.filter((name) => !screens.has(name)), vp.without, `${vp.name}: screens that were not reached`);
    assert.deepEqual(errors, [], `${vp.name}: unexpected page errors`);
    console.log(`  ✔ ${engine} · ${vp.name} (${screens.size} screens audited)`);
  } catch (err) {
    await shot(page, `touch-targets-fail-${engine}-${vp.width}x${vp.height}`).catch(() => {});
    throw err;
  } finally {
    await ctx.close();
  }
}

const fx = await fixture();
const browser = await playwright()[engine].launch();
const allFindings = [];
try {
  for (const vp of VIEWPORTS) {
    await runViewport(browser, fx, vp, allFindings);
  }
  if (allFindings.length) {
    for (const f of allFindings) {
      console.error(`FAIL ${f.screen} | ${f.kind} | ${f.selector} | ${f.detail}`);
    }
    assert.fail(`${allFindings.length} touch-target violation(s) found`);
  }
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
