/**
 * Settings discoverability across all Duo/phone/desktop postures (ADR 0060),
 * agent definition review visibility on Home and phone/Duo chat (CONTRACT_TESTS.md #5, ADR 0060),
 * and round-2 Duo/phone/desktop UI regression checks (items A–M).
 *
 *   PEERS_PLAYWRIGHT=/path/with/playwright-core node scripts/checks/review-surface.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, installPosture, plan, playwright, shot } from "./fixture.mjs";

const engine = process.env.CHECK_BROWSER ?? "chromium";
const STEP = 10_000;
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const deadline = setTimeout(() => { console.error("Review surface check timed out"); process.exit(1); }, 240_000);
deadline.unref();

const BOOK = [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }];
const LAPTOP = [{ left: 0, top: 0, width: 669, height: 424 }, { left: 0, top: 444, width: 669, height: 423 }];
const touch = { isMobile: true, hasTouch: true };

const POSTURES = [
  { id: "closed-portrait-pwa", width: 466, height: 678, mode: "closed-portrait", rail: "right", env: { standalone: true, safe: { right: 84, bottom: 34 } }, ...touch },
  { id: "closed-portrait-safari", width: 382, height: 618, mode: "closed-portrait", rail: "none", env: {}, ...touch },
  { id: "closed-landscape-pwa", width: 678, height: 466, mode: "closed-landscape", rail: "right", env: { standalone: true, angle: 90, safe: { right: 84, bottom: 21 } }, ...touch },
  { id: "closed-landscape-safari", width: 594, height: 406, mode: "closed-landscape", rail: "none", env: {}, ...touch },
  { id: "open-vertical", width: 669, height: 867, mode: "open-vertical", rail: "none", env: {}, ...touch },
  { id: "open-horizontal", width: 951, height: 620, mode: "open-horizontal", rail: "none", env: {}, ...touch },
  { id: "folded-book", width: 951, height: 620, mode: "folded-book", rail: "none", env: { segments: BOOK }, ...touch },
  { id: "folded-l", width: 669, height: 867, mode: "folded-l", rail: "none", env: { segments: LAPTOP }, ...touch },
  { id: "baseline-phone", width: 393, height: 852, mode: "none", rail: "none", ...touch },
  { id: "baseline-desktop", width: 1440, height: 900, mode: "none", rail: "none" },
];

async function settle(page) {
  await page.evaluate(async () => {
    const running = document.getAnimations().filter(
      (a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity,
    );
    await Promise.race([
      Promise.all(running.map((a) => a.finished.catch(() => {}))),
      new Promise((r) => setTimeout(r, 1200)),
    ]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

async function measureSettings(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el || !el.getClientRects().length || el.closest("[inert], [aria-hidden='true']")) return false;
      for (let c = el; c instanceof Element; c = c.parentElement) {
        const cs = getComputedStyle(c);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0 || cs.pointerEvents === "none") return false;
      }
      return true;
    };
    const owns = (el, x, y) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const hit = document.elementFromPoint(x, y);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    return [...document.querySelectorAll("#app button")].filter(vis).filter((b) => {
      const name = (b.getAttribute("aria-label") || b.textContent || "").trim();
      return name === "Settings";
    }).map((b) => {
      const r = b.getBoundingClientRect();
      const cx = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
      const cy = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
      const run = (dx, dy) => {
        let n = 0;
        for (let d = 1; d <= 48; d++) {
          if (!owns(b, cx + dx * d, cy + dy * d)) break;
          n = d;
        }
        return n;
      };
      return {
        cls: [...b.classList].join("."),
        hasSvg: Boolean(b.querySelector("svg")),
        hitW: owns(b, cx, cy) ? run(-1, 0) + run(1, 0) + 1 : 0,
        hitH: owns(b, cx, cy) ? run(0, -1) + run(0, 1) + 1 : 0,
      };
    });
  });
}

/** Item D: at most one nav button carries aria-current or selected/highlighted background. */
async function assertSingleSelectedNav(page, kind, contextLabel) {
  const res = await page.evaluate((navKind) => {
    const sel = navKind === "rail"
      ? "#app > .tabbar .duo-rail-nav button"
      : "#app .duo-deck-bar .duo-deck-scroll > button.deck-btn";
    const buttons = [...document.querySelectorAll(sel)].filter((b) => b.getClientRects().length);
    const items = buttons.map((b) => {
      const cs = getComputedStyle(b);
      return {
        label: (b.getAttribute("aria-label") || b.textContent || "").trim(),
        hasTabItem: b.classList.contains("tab-item"),
        active: b.classList.contains("active"),
        ariaCurrent: b.getAttribute("aria-current"),
        bg: cs.backgroundColor,
      };
    });
    const isTransparent = (bg) => !bg || bg === "transparent" || bg === "rgba(0, 0, 0, 0)";
    const baseBg = navKind === "rail"
      ? null
      : getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();
    // On folded-l deck bar, inactive buttons all share the same surface bg; count distinct non-base or active look.
    let highlighted;
    if (navKind === "rail") {
      highlighted = items.filter((i) => !isTransparent(i.bg));
    } else {
      // Find majority bg among inactive buttons, or check how many differ from the non-active surface color.
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--surface)";
      document.body.append(probe);
      const surfaceRgb = getComputedStyle(probe).backgroundColor;
      probe.remove();
      highlighted = items.filter((i) => i.bg !== surfaceRgb);
    }
    return {
      items,
      baseBg,
      ariaCurrentCount: items.filter((i) => i.ariaCurrent === "page").length,
      activeClassCount: items.filter((i) => i.active).length,
      highlightedCount: highlighted.length,
      highlighted,
      missingTabItem: navKind === "rail" ? items.filter((i) => !i.hasTabItem) : [],
    };
  }, kind);
  assert.deepEqual(res.missingTabItem, [], `${contextLabel}: every cover-rail button must carry .tab-item`);
  assert.ok(res.ariaCurrentCount <= 1, `${contextLabel}: at most 1 aria-current="page", got ${JSON.stringify(res.items)}`);
  assert.ok(res.activeClassCount <= 1, `${contextLabel}: at most 1 .active nav item, got ${JSON.stringify(res.items)}`);
  assert.ok(res.highlightedCount <= 1, `${contextLabel}: at most 1 visually highlighted nav item (no grey hover disc), got ${JSON.stringify(res.highlighted)}`);
}

/** Round 3 Item 1: Confirm button is fully inside the viewport (below sticky seg-bar) and focused. */
async function assertConfirmInViewAndFocused(page, contextLabel, { requireFocused = true } = {}) {
  const geom = await page.evaluate(() => {
    const btn = document.querySelector('.bot-settings [data-review-confirm="1"]');
    const card = btn?.closest(".bot-review-card");
    const scroller = btn?.closest(".page-scroll");
    const segBar = document.querySelector(".bot-settings .seg-bar");
    if (!btn || !card || !scroller) return null;
    const br = btn.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    const segRect = segBar && getComputedStyle(segBar).position === "sticky" ? segBar.getBoundingClientRect() : null;
    const minTop = Math.max(0, sr.top, segRect ? segRect.bottom - 1 : 0);
    const maxBottom = Math.min(window.innerHeight, sr.bottom);
    return {
      btnTop: br.top,
      btnBottom: br.bottom,
      btnLeft: br.left,
      btnRight: br.right,
      minTop,
      maxBottom,
      focused: document.activeElement === btn,
      activeTag: document.activeElement?.tagName ?? "",
      activeText: document.activeElement?.textContent?.trim()?.slice(0, 40) ?? "",
    };
  });
  assert.ok(geom, `${contextLabel}: Confirm button must be rendered`);
  assert.ok(
    geom.btnTop >= geom.minTop - 1 && geom.btnBottom <= geom.maxBottom + 1,
    `${contextLabel}: Confirm button must be fully inside viewport below sticky bar (${JSON.stringify(geom)})`,
  );
  if (requireFocused) {
    assert.equal(geom.focused, true, `${contextLabel}: Confirm button must be focused (${JSON.stringify(geom)})`);
  }
}

/** Item E: Review badge sits vertically centred on the agent name line. */
async function assertReviewBadgeAligned(page, contextLabel, { checkNoCut = false } = {}) {
  const geom = await page.evaluate(() => {
    const nameSpan = document.querySelector(".bot-pane .bot-head .rooms-head-agent-link > span");
    const badge = document.querySelector(".bot-pane .bot-head .name .badge");
    if (!nameSpan || !badge) return null;
    const nr = nameSpan.getBoundingClientRect();
    let lineRect = nr;
    if (nameSpan.firstChild) {
      const range = document.createRange();
      range.selectNodeContents(nameSpan.firstChild);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (rects.length) lineRect = rects[rects.length - 1];
    }
    const br = badge.getBoundingClientRect();
    return {
      nameText: nameSpan.textContent?.trim(),
      nameMidY: lineRect.top + lineRect.height / 2,
      badgeMidY: br.top + br.height / 2,
      lineTop: lineRect.top,
      lineBottom: lineRect.bottom,
      badgeTop: br.top,
      badgeBottom: br.bottom,
      scrollWidth: nameSpan.scrollWidth,
      clientWidth: nameSpan.clientWidth,
    };
  });
  assert.ok(geom, `${contextLabel}: Review badge and name span must be visible`);
  const diffY = Math.abs(geom.badgeMidY - geom.nameMidY);
  assert.ok(diffY <= 3, `${contextLabel}: Review badge must be vertically centred on the name line (diff=${diffY.toFixed(1)}px, geom=${JSON.stringify(geom)})`);
  if (checkNoCut) {
    assert.ok(geom.scrollWidth <= geom.clientWidth + 1, `${contextLabel}: 24-char name "${geom.nameText}" must not be cut while space remains (${geom.scrollWidth} > ${geom.clientWidth})`);
  }
}

const REVIEW_BOT_ID = "bot-audit-review";
const REVIEW_BOT_NAME = "Spring Half Marathon App"; // 24 characters
const REVIEW_PATH = `Projects/${REVIEW_BOT_NAME}/Plan.md`;
const BUDGET_PATH = "Areas/Finances/Budget 2026.md";
const LONG_URL = "https://example.com/archive/2026/quarterly-budget-statements/housing-and-utilities-breakdown-report-reference-0123456789";

assert.equal(REVIEW_BOT_NAME.length, 24);
assert.equal(LONG_URL.length, 120);

const fx = await fixture({
  prepare(vault) {
    mkdirSync(join(vault, "Projects", REVIEW_BOT_NAME), { recursive: true });
    writeFileSync(
      join(vault, REVIEW_PATH),
      `# ${REVIEW_BOT_NAME}\n\n| Category | Monthly | Reference | Notes |\n| --- | --- | --- | --- |\n| Housing | $2,100 | ${LONG_URL} | Fixed |\n| Food | $750 | \`monthly_food_allowance_identifier_token_2026\` | Includes eating out |\n`,
    );
    mkdirSync(join(vault, ".peers", "agents"), { recursive: true });
    // Contract test #5: definition copied in with enabled automation is marked needs_review.
    writeFileSync(join(vault, ".peers", "agents", `${REVIEW_BOT_ID}.json`), JSON.stringify({
      id: REVIEW_BOT_ID,
      name: REVIEW_BOT_NAME,
      path: `Projects/${REVIEW_BOT_NAME}`,
      triggers: [
        { id: "t1", kind: "schedule", every: "week", day: "sun", at: "09:00", fresh_thread: true, prompt: "Check <strong>progress</strong>", enabled: true },
        { id: "t2", kind: "file_change", path: "Inbox", prompt: "Summarize new pages", enabled: false },
      ],
    }));
  },
});

const member = fx.app.createUser("Taylor", "member");
const reviewBot = fx.app.registry.get(REVIEW_BOT_ID);
assert.equal(reviewBot?.def.needs_review, true, "#5 external definition with enabled schedule must require review");

const browser = await playwright()[engine].launch();
try {
  // 1. Every posture in the 10-posture matrix: Settings, Home review, plus posture-specific A/D/G/H/I/J/K/L/M checks.
  for (const p of POSTURES) {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: p.width,
      height: p.height,
      isMobile: Boolean(p.isMobile),
      hasTouch: Boolean(p.hasTouch),
      deviceScaleFactor: p.isMobile ? 2 : 1,
      init: p.env ? installPosture(p.env) : undefined,
    });
    try {
      await page.locator(`#app[data-duo-mode="${p.mode}"][data-duo-rail="${p.rail}"]`).waitFor({ state: "attached", timeout: 15_000 });
      await page.locator(".rooms-home").waitFor({ timeout: STEP });
      await settle(page);

      if (p.mode === "closed-landscape" || p.mode === "folded-l") {
        const top = await page.locator(".room-main .room-row").first().evaluate((next) => {
          const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
          return {
            next: next.getBoundingClientRect().bottom,
            bottom: next.closest(".page-scroll").getBoundingClientRect().bottom,
            day: rect(".room-day").top, title: rect(".home-title").bottom,
          };
        });
        assert.ok(top.day < top.title && top.next <= top.bottom,
          `${p.id}: the date shares the heading line and the next request clears the fold ${JSON.stringify(top)}`);
      }

      const settings = await measureSettings(page);
      assert.equal(settings.length, 1, `${p.id}: expected 1 visible Settings button on Home, got ${JSON.stringify(settings)}`);
      assert.equal(settings[0].hasSvg, true, `${p.id}: Settings button must show a gear SVG`);
      assert.ok(settings[0].hitW >= 44 && settings[0].hitH >= 44, `${p.id}: Settings target must be >= 44x44, got ${settings[0].hitW}x${settings[0].hitH}`);

      if (p.rail !== "none") {
        const navCount = await page.locator("#app > .tabbar .duo-rail-nav button:visible").count();
        assert.ok(navCount >= 2 && navCount <= 4, `${p.id}: cover-rail capsule must hold <= 4 primary icons, got ${navCount}`);
        await assertSingleSelectedNav(page, "rail", `${p.id} home`);

        // Round 4 Item 5: check :active pressed background of an inactive .duo-rail-nav button.
        if (p.id === "closed-portrait-pwa") {
          const teamBtn = page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Team"]');
          const box = await teamBtn.boundingBox();
          assert.ok(box, "closed-portrait-pwa: Team button in cover rail must have a box");
          const tokens = await page.evaluate(() => {
            const probe = document.createElement("div");
            probe.style.backgroundColor = "var(--active)";
            document.body.append(probe);
            const activeBg = getComputedStyle(probe).backgroundColor;
            probe.remove();
            const el = document.querySelector('#app > .tabbar .duo-rail-nav button[aria-label="Team"]');
            return { activeBg, restBg: el ? getComputedStyle(el).backgroundColor : "" };
          });
          assert.notEqual(tokens.restBg, tokens.activeBg, `cover-rail inactive Team button must not start with --active bg (${JSON.stringify(tokens)})`);
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          const pressed = await page.evaluate(() => {
            const el = document.querySelector('#app > .tabbar .duo-rail-nav button[aria-label="Team"]');
            return { isActive: Boolean(el?.matches(":active")), bg: el ? getComputedStyle(el).backgroundColor : "" };
          });
          await page.mouse.move(0, 0);
          await page.mouse.up();
          assert.equal(pressed.isActive, true, "cover-rail Team button must match :active while pressed");
          assert.equal(pressed.bg, tokens.activeBg, `Round 4 Item 5: cover-rail .duo-rail-nav button:active must use --active (${JSON.stringify({ pressed, tokens })})`);
        }

        // Item A: Search reachable in 1 tap from Home (root screen).
        await page.locator('#app button[aria-label="Search"]:visible').first().click();
        await page.locator(".palette").waitFor({ state: "visible", timeout: STEP });
        await assertSingleSelectedNav(page, "rail", `${p.id} search`);
        await page.keyboard.press("Escape");
        await page.locator(".palette").waitFor({ state: "detached", timeout: STEP });
      }

      // Item H: closed-landscape-pwa Home "+ New" grouped directly left of Search, same visual height.
      if (p.id === "closed-landscape-pwa") {
        const metrics = await page.evaluate(() => {
          const newBtn = document.querySelector(".rooms-home .room-sideways-new");
          const newPill = newBtn?.querySelector("span") ?? newBtn;
          const searchBtn = document.querySelector('.rooms-home .room-tools button[aria-label="Search"]');
          const searchDisc = searchBtn?.querySelector("span") ?? searchBtn;
          if (!newBtn || !newPill || !searchBtn || !searchDisc) return null;
          return {
            newRight: newBtn.getBoundingClientRect().right,
            searchLeft: searchBtn.getBoundingClientRect().left,
            pillH: newPill.getBoundingClientRect().height,
            discH: searchDisc.getBoundingClientRect().height,
          };
        });
        assert.ok(metrics, "closed-landscape-pwa: + New and Search must be visible on Home");
        const gap = metrics.searchLeft - metrics.newRight;
        assert.ok(gap >= -1 && gap <= 24, `closed-landscape-pwa: + New must sit directly left of Search (gap=${gap}px)`);
        assert.ok(Math.abs(metrics.pillH - metrics.discH) <= 2, `closed-landscape-pwa: + New pill height (${metrics.pillH}) must match round button (${metrics.discH})`);
      }

      // Item I: closed-landscape-safari Home must NOT show header + New (left tabbar already has +).
      if (p.id === "closed-landscape-safari") {
        assert.equal(await page.locator(".rooms-home .room-sideways-new:visible").count(), 0, "closed-landscape-safari: no duplicate header + New");
        assert.equal(await page.locator("#app > .tabbar .tab-new:visible").count(), 1, "closed-landscape-safari: left tabbar keeps green +");
      }

      // Item J: folded-l Home header has + New; drawer drops Search, Home, Tasks.
      if (p.id === "folded-l") {
        await assertSingleSelectedNav(page, "deck", "folded-l home");
        const newBtn = page.locator(".rooms-home .room-sideways-new:visible");
        assert.equal(await newBtn.count(), 1, "folded-l: Home header must expose + New");
        await newBtn.click();
        await page.locator(".new-sheet, [role='dialog']").first().waitFor({ state: "visible", timeout: STEP });
        await page.keyboard.press("Escape");
        await settle(page);

        // Open Team drawer via deck bar and verify Search, Home, Tasks links are gone.
        await page.locator('.duo-deck-bar button:has-text("Team")').click();
        await page.locator(".tree-pane .agent-main").first().waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertSingleSelectedNav(page, "deck", "folded-l team drawer");
        assert.equal(await page.locator(".tree-pane .search-btn:visible").count(), 0, "folded-l drawer: Search button removed");
        assert.equal(await page.locator(".tree-pane .nav-home:visible").count(), 0, "folded-l drawer: Home link removed");
        assert.equal(await page.locator(".tree-pane .nav-tasks:visible").count(), 0, "folded-l drawer: Tasks link removed");
        assert.equal(await page.locator(".tree-pane .side-settings-btn:visible").count(), 0, "Round 4 Item 9: folded-l drawer Settings gear removed");
        const inboxCount = await page.locator(".tree-pane .nav-inbox .count").innerText();
        await page.locator(".tree-pane .nav-inbox").click();
        await page.locator('.tree-pane[data-side-view="files"] .tree-row.nav-inbox[aria-expanded="true"]:focus').waitFor();
        assert.equal(await page.locator(".tree-pane .tree-item:has(> .nav-inbox) + .tree-children .tree-row:visible").count() > 0, true);
        await page.locator(".tree-pane .tree-row.nav-inbox").click();
        await page.locator('.tree-pane .side-switch button:has-text("Team")').click();
        await page.locator('.tree-pane .side-switch button:has-text("Files")').click();
        await page.locator(".tree-pane .nav-inbox").waitFor({ state: "visible", timeout: STEP });
        assert.equal(await page.locator(".tree-pane .side-nav .nav-inbox, .tree-pane .tree-row.nav-inbox").count(), 1, "one Inbox in Files");
        assert.equal(await page.locator(".tree-pane .tree-row.nav-inbox .count").innerText(), inboxCount);
        assert.equal(await page.locator(".tree-pane .side-settings-btn:visible").count(), 0, "Round 4 Item 9: folded-l Files drawer Settings gear removed");
        const inboxH = await page.locator(".tree-pane .nav-inbox").evaluate((el) => el.getBoundingClientRect().height);
        assert.ok(inboxH <= 56, `folded-l Files drawer: Inbox row must stay single-line (height=${inboxH})`);
        // Close drawer via its collapse control.
        await page.locator(".tree-pane .tree-collapse-btn").click();
        await settle(page);

        // Round 3 Item 8: folded-l Tasks must omit the label-only "Tasks" topbar.
        await page.locator('.duo-deck-bar button:has-text("Tasks")').click();
        await page.locator(".rooms-tasks .rt-title").waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertSingleSelectedNav(page, "deck", "folded-l tasks");
        assert.equal(await page.locator(".page-pane > .page-head:visible").count(), 0, "folded-l Tasks: no label-only topbar");
        assert.equal(await page.locator(".rooms-tasks .rt-title:visible").count(), 1, "folded-l Tasks: card Tasks title visible");
        await page.locator('.duo-deck-bar button:has-text("Home")').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await settle(page);
      }
      if (p.id === "baseline-desktop") {
        const counts = await page.evaluate(() => {
          const head = document.querySelector(".rooms-home h1")?.textContent?.trim() ?? "";
          const headN = Number(/(\d+)/.exec(head)?.[1] ?? "0");
          const navN = Number(document.querySelector(".app-rail [data-nav='home'] .ar-count, .tree-pane .nav-home .count")?.textContent?.trim() ?? "0");
          return { head, headN, navN };
        });
        assert.equal(counts.navN, counts.headN, `Home sidebar count must match Home headline (${JSON.stringify(counts)})`);
      }

      // Item G: cover-rail postures use Rooms phone Team & Files views with >= 16pt padding and no Inbox/Tasks pills.
      if (p.rail !== "none") {
        const contentW = p.width - 84;
        // Tap Home first (exposing any sticky :hover bug for Item D).
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await settle(page);
        // Team tab
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Team"]').click();
        await page.locator(".tree-pane .room-directory-top").waitFor({ state: "visible", timeout: STEP });
        await page.locator(".tree-pane .room-agent-group").first().waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertSingleSelectedNav(page, "rail", `${p.id} team`);
        assert.equal(await page.locator(".tree-pane .side-nav:visible").count(), 0, `${p.id} team: no Inbox/Tasks pills`);
        const teamPad = await page.evaluate((cw) => {
          const pane = document.querySelector(".tree-pane");
          const groups = [...document.querySelectorAll(".tree-pane .room-agent-group")];
          const minLeft = Math.min(...groups.map((g) => g.getBoundingClientRect().left));
          const maxRight = Math.max(...groups.map((g) => g.getBoundingClientRect().right));
          const labelLeft = document.querySelector(".tree-pane .sec-label")?.getBoundingClientRect().left ?? 999;
          return { overflowX: (pane?.scrollWidth ?? 0) > (pane?.clientWidth ?? 0) + 1, minLeft, maxRight, cw, labelLeft };
        }, contentW);
        assert.equal(teamPad.overflowX, false, `${p.id} team: no horizontal overflow`);
        assert.ok(teamPad.minLeft >= 16 && teamPad.labelLeft >= 16, `${p.id} team: >= 16pt left edge margin (${JSON.stringify(teamPad)})`);
        assert.ok(teamPad.maxRight <= contentW - 16 + 0.5, `${p.id} team: >= 16pt right edge margin (${JSON.stringify(teamPad)})`);
        // Filter team toggle works
        await page.locator(".tree-pane .room-team-toggle").click();
        await page.locator("#room-team-filter-list .chip").first().waitFor({ state: "visible", timeout: STEP });
        await page.locator(".tree-pane .room-team-toggle").click();

        // Files tab
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Files"]').click();
        await page.locator(".tree-pane .room-files-list").waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertSingleSelectedNav(page, "rail", `${p.id} files`);
        assert.equal(await page.locator(".tree-pane .side-nav:visible").count(), 0, `${p.id} files: no Inbox/Tasks pills`);
        assert.equal(await page.locator(".tree-pane .room-add-folder:visible").count(), 1, `${p.id} files: + New folder visible`);
        assert.ok(await page.locator(".tree-pane .room-files-list").getByText("Inbox").first().isVisible(), `${p.id} files: Inbox reachable`);
        assert.ok(await page.locator(".tree-pane .room-files-list").getByText("All spaces").first().isVisible(), `${p.id} files: All spaces reachable`);
        const filesPad = await page.evaluate((cw) => {
          const pane = document.querySelector(".tree-pane");
          const groups = [...document.querySelectorAll(".tree-pane .room-file-group")];
          const minLeft = Math.min(...groups.map((g) => g.getBoundingClientRect().left));
          const maxRight = Math.max(...groups.map((g) => g.getBoundingClientRect().right));
          return { overflowX: (pane?.scrollWidth ?? 0) > (pane?.clientWidth ?? 0) + 1, minLeft, maxRight, cw };
        }, contentW);
        assert.equal(filesPad.overflowX, false, `${p.id} files: no horizontal overflow`);
        assert.ok(filesPad.minLeft >= 16 && filesPad.maxRight <= contentW - 16 + 0.5, `${p.id} files: >= 16pt edge margin (${JSON.stringify(filesPad)})`);
        // Folder drill-down works and leaves no sticky touch hover tint on rows (Round 3 Item 9).
        await page.locator('.tree-pane .room-files-list .tree-row[data-path="Projects"]').click();
        await page.waitForFunction(() => document.querySelector(".tree-pane .room-directory-heading h1")?.textContent?.trim() === "Projects", { timeout: STEP });
        await settle(page);
        const stickyHoverRows = await page.evaluate(() => {
          const surfaceProbe = document.createElement("div");
          surfaceProbe.style.backgroundColor = "var(--surface-2)";
          document.body.append(surfaceProbe);
          const surface2 = getComputedStyle(surfaceProbe).backgroundColor;
          surfaceProbe.remove();
          return [...document.querySelectorAll(".tree-pane .room-files-list .tree-row")].filter(
            (el) => getComputedStyle(el).backgroundColor === surface2,
          ).map((el) => el.dataset.path);
        });
        assert.deepEqual(stickyHoverRows, [], `${p.id} files-folder: no row may keep a sticky hover tint on touch`);
        await page.locator(".tree-pane .room-parent").click();
        await page.waitForFunction(() => document.querySelector(".tree-pane .room-directory-heading h1")?.textContent?.trim() === "Files", { timeout: STEP });

        // Tap Home, then go to Tasks -> verify Item D (only Tasks highlighted, no grey disc on Home).
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await page.evaluate(() => { location.hash = "#/tasks"; });
        await page.locator(".rooms-tasks .rt-row-main").first().waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertSingleSelectedNav(page, "rail", `${p.id} tasks`);

        // Round 4 Item 8: Tasks opened from a note (.room-task-scoped) still shows Search and Settings gear in cover-rail postures.
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, BUDGET_PATH);
        await page.locator(".page-body").waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Tasks"]').click();
        await page.locator(".rooms-tasks .rt-row-main").first().waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        const scopedTasks = await page.evaluate(() => document.querySelector("#app")?.classList.contains("room-task-scoped"));
        assert.equal(scopedTasks, true, `${p.id}: opening Tasks from a note sets .room-task-scoped`);
        assert.equal(await page.locator('#app .room-task-date .room-tools button[aria-label="Search"]:visible').count(), 1, `${p.id} scoped Tasks: Search button visible`);
        const scopedSettings = await measureSettings(page);
        assert.equal(scopedSettings.length, 1, `${p.id} scoped Tasks: Settings gear visible (${JSON.stringify(scopedSettings)})`);
        assert.ok(scopedSettings[0].hitW >= 44 && scopedSettings[0].hitH >= 44, `${p.id} scoped Tasks: Settings target >= 44x44`);

        // Return to Home for the shared assertions below.
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await settle(page);
      }

      if (p.mode === "closed-landscape" || p.mode === "folded-l") {
        await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, plan);
        await page.locator(".page-head-row > .level-seg").waitFor();
        await settle(page);
        const name = await page.locator(".page-head-row .page-agent").evaluate((el) => {
          const label = el.querySelector(".page-agent-label") ?? el;
          const row = el.closest(".page-head-row");
          const r = row.getBoundingClientRect();
          const s = row.querySelector(".level-seg").getBoundingClientRect();
          return {
            text: el.textContent, clipped: label.scrollWidth > label.clientWidth + 1 || label.scrollHeight > label.clientHeight + 1,
            overlaps: el.getBoundingClientRect().right > s.left, offset: Math.abs(s.left + s.width / 2 - r.left - r.width / 2),
          };
        });
        assert.equal(name.text, "Website Relaunch");
        assert.ok(!name.clipped && !name.overlaps && name.offset < 1, `${p.id}: show the full name beside the centred switch ${JSON.stringify(name)}`);
        await shot(page, p.id + "-note");
        await page.evaluate(() => { location.hash = "#/today"; });
        await page.locator(".rooms-home").waitFor();
        await settle(page);
      }

      // Home lists the agent awaiting review (#5) and opens its settings with the Confirm card in view and focused (Round 3 Item 1).
      const homeText = await page.locator(".rooms-home").innerText();
      assert.match(homeText, new RegExp(REVIEW_BOT_NAME), `${p.id}: Home must list agent awaiting review (#5)`);
      const reviewAction = page.locator(`.rooms-home [data-focus="home:open:review:${REVIEW_BOT_ID}"], .rooms-home [data-focus="home:review:${REVIEW_BOT_ID}"]`).first();
      let agentLoads = 0;
      page.on("request", req => {
        if (req.method() === "GET" && new URL(req.url()).pathname === `/api/bots/${REVIEW_BOT_ID}`) agentLoads++;
      });
      await reviewAction.click();
      await page.locator(".bot-settings").waitFor({ timeout: STEP });
      assert.equal(decodeURI(new URL(page.url()).hash), `#/bot/${REVIEW_BOT_ID}`, `${p.id}: review action opens agent settings`);
      await page.locator(".bot-settings").getByRole("button", { name: "Confirm", exact: true }).waitFor({ timeout: STEP });
      await settle(page);
      // #5, ADR 0061. The scope, active count and decision fit together on the shortest screen.
      const card = page.locator(".bot-settings .bot-review-card");
      assert.equal(agentLoads, 1, `${p.id}: Setup and Triggers share a single read`);
      assert.equal(await card.locator(".card-head").textContent(), `Review ${REVIEW_BOT_NAME}`);
      assert.equal(await card.locator("#review-scope").textContent(), `Can edit · Projects/${REVIEW_BOT_NAME}`);
      assert.equal(await card.locator("#review-triggers").textContent(), "1 trigger will be active");
      const cardSize = await card.evaluate(el => {
        const rect = s => el.querySelector(s).getBoundingClientRect();
        const head = rect(".card-head"), icon = rect(".card-head svg");
        const top = Math.max(el.closest(".page-scroll").getBoundingClientRect().top,
          el.closest(".bot-settings").querySelector(".seg-bar").getBoundingClientRect().bottom);
        return {
          top, heading: head.top, iconInset: icon.top - head.top,
          summary: rect("summary").height, button: rect("button").height, overflow: el.scrollWidth - el.clientWidth,
        };
      });
      assert.ok(cardSize.heading >= cardSize.top - 1 && cardSize.iconInset >= 0 && cardSize.iconInset <= 6 &&
        cardSize.summary >= 44 && cardSize.button >= 44 && cardSize.overflow <= 1,
        `${p.id}: first-line icon, visible summary and touch targets ${JSON.stringify(cardSize)}`);
      await assertConfirmInViewAndFocused(page, `${p.id} from Home Review`);
      await shot(page, `review-${engine}-${p.id}`);
      const toggle = card.locator("summary");
      await toggle.click();
      await card.locator(".review-trigger").first().waitFor({ state: "visible" });
      const details = await card.locator("details").innerText();
      assert.match(details, /Every Sunday at 09:00/);
      assert.match(details, /Time zone · \S/);
      assert.match(details, /New conversation each run/);
      assert.match(details, /Check <strong>progress<\/strong>/);
      assert.ok(details.includes(`When a file changes in Projects/${REVIEW_BOT_NAME}/Inbox`));
      assert.equal(await card.locator(".review-paused").textContent(), "Paused");
      assert.equal(await card.locator(".review-prompt strong").count(), 0, "#3 review content must remain plain text");
      await toggle.click();

      // Round 4 Item 7: .seg button:hover is gated behind fine pointer (no sticky darker text on touch; desktop hover stays).
      if (p.id === "baseline-phone" || p.id === "baseline-desktop") {
        const triggersTab = page.locator('.bot-settings .seg-bar .seg button:has-text("Triggers")');
        const box = await triggersTab.boundingBox();
        assert.ok(box, `${p.id}: Triggers tab must be visible`);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await settle(page);
        const segColors = await page.evaluate(() => {
          const readColor = (varName) => {
            const probe = document.createElement("span");
            probe.style.color = `var(${varName})`;
            document.body.append(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          };
          const btn = [...document.querySelectorAll(".bot-settings .seg-bar .seg button")].find((b) => b.textContent?.trim() === "Triggers");
          return {
            muted: readColor("--muted"),
            text: readColor("--text"),
            isHover: Boolean(btn?.matches(":hover")),
            actual: btn ? getComputedStyle(btn).color : "",
          };
        });
        assert.notEqual(segColors.muted, segColors.text, "theme --muted and --text must differ");
        if (p.id === "baseline-phone") {
          assert.equal(segColors.actual, segColors.muted, `Round 4 Item 7: touch .seg button must not apply :hover color (${JSON.stringify(segColors)})`);
        } else {
          assert.equal(segColors.isHover, true, `Round 4 Item 7: desktop .seg button must match :hover (${JSON.stringify(segColors)})`);
          assert.equal(segColors.actual, segColors.text, `Round 4 Item 7: desktop .seg button must keep :hover color (${JSON.stringify(segColors)})`);
        }
        await page.mouse.move(0, 0);
      }

      // Item K: cover-rail & folded-l hide empty label-only topbar on agent settings.
      if (p.rail !== "none" || p.id === "folded-l") {
        assert.equal(await page.locator(".page-pane > .page-head:visible").count(), 0, `${p.id}: no empty topbar on agent settings`);
        assert.equal(await page.locator(".bot-settings-head h1:visible").count(), 1, `${p.id}: agent settings shows its own title`);
      }
      // Item C.2 & D on folded-l agent-settings: bottom chat pane must NOT render .bot-alert as a button when top pane is #/bot/<id>.
      if (p.id === "folded-l") {
        await assertSingleSelectedNav(page, "deck", "folded-l agent-settings");
        assert.equal(await page.locator(".bot-pane button.bot-alert").count(), 0, "folded-l agent-settings: review alert must not be a button on agent's own settings route");
        assert.equal(await page.locator('.bot-pane [role="status"] > div.bot-alert:visible').count(), 1, "folded-l agent-settings: plain status strip shown instead");
      }
      // Item L: baseline-desktop agent-settings colour swatches must clear the floating .companion-dock.
      if (p.id === "baseline-desktop") {
        const covered = await page.evaluate(() => {
          const dock = document.querySelector(".companion-dock");
          if (!dock || getComputedStyle(dock).visibility === "hidden") return ["companion-dock missing"];
          const scroller = document.querySelector(".page-pane > .page-scroll");
          const sr = scroller?.getBoundingClientRect();
          const buttons = [...document.querySelectorAll(".bot-settings button")];
          const bad = [];
          for (const b of buttons) {
            const r = b.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            if (sr && (r.bottom > sr.bottom - 1 || r.top < sr.top + 1)) continue;
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== b && !b.contains(hit))) {
              bad.push(`${b.getAttribute("aria-label") || b.textContent?.trim()} covered by ${hit?.className || hit?.tagName}`);
            }
          }
          return bad;
        });
        assert.deepEqual(covered, [], `baseline-desktop agent-settings: no visible control covered by companion dock`);
      }

      // Item A: from non-root agent-settings on cover-rail, Search is reachable in <= 2 taps (rail root tab -> header Search).
      if (p.rail !== "none") {
        await assertSingleSelectedNav(page, "rail", `${p.id} agent-settings`);
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await page.locator('#app button[aria-label="Search"]:visible').first().click();
        await page.locator(".palette").waitFor({ state: "visible", timeout: STEP });
        await page.keyboard.press("Escape");
        await page.locator(".palette").waitFor({ state: "detached", timeout: STEP });
      } else {
        await page.evaluate(() => { location.hash = "#/today"; });
        await page.locator(".rooms-home").waitFor({ timeout: STEP });
      }
      await settle(page);

      // Verify 1-tap Settings opens #/settings.
      if (p.id === "folded-l") {
        // Tap Home first so any sticky :hover would show on Settings!
        await page.locator('.duo-deck-bar button:has-text("Home")').click();
        await settle(page);
      }
      await page.locator('#app button[aria-label="Settings"]:visible').first().click();
      await page.locator(".rooms-settings").waitFor({ timeout: STEP });
      assert.equal(decodeURI(new URL(page.url()).hash), "#/settings", `${p.id}: Settings gear opens #/settings`);
      await settle(page);

      // Item K & D on Settings:
      if (p.rail !== "none" || p.id === "folded-l") {
        assert.equal(await page.locator(".page-pane > .page-head:visible").count(), 0, `${p.id}: no empty topbar on Settings`);
        assert.equal(await page.locator(".rooms-settings-head h1:visible").count(), 1, `${p.id}: Settings shows its own title`);
      }
      if (p.rail !== "none") {
        await assertSingleSelectedNav(page, "rail", `${p.id} settings`);
        // Item A: Search from Settings in 2 taps.
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await page.locator('#app button[aria-label="Search"]:visible').first().click();
        await page.locator(".palette").waitFor({ state: "visible", timeout: STEP });
        await page.keyboard.press("Escape");
        await page.locator(".palette").waitFor({ state: "detached", timeout: STEP });
      }
      if (p.id === "folded-l") {
        await assertSingleSelectedNav(page, "deck", "folded-l settings");
      }

      // Touch Duo wide postures: verify Notifications switches have >= 44x44 usable hit area.
      if (p.id === "open-horizontal" || p.id === "folded-book") {
        await page.locator('.rooms-settings-row[data-section="notifications"]').click();
        await page.locator("#settings-notifications .switch").first().waitFor({ timeout: STEP });
        await settle(page);
        const badSwitches = await page.evaluate(() => {
          const owns = (el, x, y) => {
            if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
            const hit = document.elementFromPoint(x, y);
            return Boolean(hit && (hit === el || el.contains(hit)));
          };
          return [...document.querySelectorAll("#settings-notifications button.switch")].flatMap((el) => {
            const r = el.getBoundingClientRect();
            if (!r.width || r.top < 20 || r.bottom > innerHeight - 20) return [];
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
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
            return w < 44 || h < 44 ? [`${el.getAttribute("aria-label")}: ${w}x${h}`] : [];
          });
        });
        assert.deepEqual(badSwitches, [], `${p.id}: Notifications switches must have >= 44x44 hit targets`);
      }

      // Round 3 Item 4: at 393 px wide, a 120-char URL in a table cell breaks without stretching the table >= 2x wrapper width, and headers never break mid-word.
      if (p.id === "baseline-phone") {
        await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, REVIEW_PATH);
        await page.locator(".page-body .md-table table td a").first().waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        const tbl = await page.evaluate(() => {
          const wrap = document.querySelector(".page-body .md-table");
          const table = wrap?.querySelector("table");
          if (!wrap || !table) return null;
          const headers = [...table.querySelectorAll("th")].map((th) => {
            const text = th.textContent?.trim() ?? "";
            let lines = 1;
            if (th.firstChild) {
              const r = document.createRange();
              r.selectNodeContents(th.firstChild);
              lines = r.getClientRects().length;
            }
            return { text, lines };
          });
          const ordinaryCells = [...table.querySelectorAll("td")].filter(
            (td) => td.textContent?.trim() === "Housing" || td.textContent?.trim() === "Fixed",
          ).map((td) => {
            const r = document.createRange();
            r.selectNodeContents(td.firstChild);
            return { text: td.textContent?.trim(), lines: r.getClientRects().length };
          });
          return {
            wrapW: wrap.clientWidth,
            tableScrollW: table.scrollWidth,
            headers,
            ordinaryCells,
          };
        });
        assert.ok(tbl, "baseline-phone: demo table with 120-char URL must render");
        assert.ok(
          tbl.tableScrollW < tbl.wrapW * 2,
          `baseline-phone table: scrollWidth (${tbl.tableScrollW}) must stay under 2x wrapper (${tbl.wrapW})`,
        );
        for (const h of tbl.headers) {
          assert.equal(h.lines, 1, `baseline-phone table header "${h.text}" must not break inside a word (${JSON.stringify(tbl)})`);
        }
        for (const c of tbl.ordinaryCells) {
          assert.equal(c.lines, 1, `baseline-phone table ordinary word "${c.text}" must stay whole (${JSON.stringify(tbl)})`);
        }

        // Round 3 Item 1: Needs view "Review" button also lands with Confirm in view and focused.
        await page.evaluate(() => { location.hash = "#/needs"; });
        const needsReviewBtn = page.locator(`.needs-actions button[data-focus="needs:review:${REVIEW_BOT_ID}:open"]`);
        await needsReviewBtn.waitFor({ state: "visible", timeout: STEP });
        await page.waitForFunction(() => !document.querySelector(".needs-screen.choices-resting"), null, { timeout: STEP });
        await settle(page);
        await needsReviewBtn.click();
        await page.locator('.bot-settings [data-review-confirm="1"]').waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertConfirmInViewAndFocused(page, "baseline-phone from Needs Review");
      }

      // Item M & E on folded-book: page header doesn't cut "Finances", table header "Monthly" stays unbroken, 24-char chat name fits with Review badge.
      if (p.id === "folded-book") {
        await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, BUDGET_PATH);
        await page.locator(".page-body table th").first().waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        const bookBudget = await page.evaluate(() => {
          const agent = document.querySelector(".page-head .page-agent");
          const th = [...document.querySelectorAll(".page-body table th")].find((el) => el.textContent?.trim() === "Monthly");
          let lines = 99;
          if (th?.firstChild) {
            const r = document.createRange();
            r.selectNodeContents(th.firstChild);
            lines = r.getClientRects().length;
          }
          return {
            agentText: agent?.textContent?.trim(),
            agentSw: agent?.scrollWidth ?? 0,
            agentCw: agent?.clientWidth ?? 0,
            monthlyLines: lines,
          };
        });
        assert.equal(bookBudget.agentText, "Finances");
        assert.ok(bookBudget.agentSw <= bookBudget.agentCw + 1, `folded-book: page title "Finances" must not be cut (${JSON.stringify(bookBudget)})`);
        assert.equal(bookBudget.monthlyLines, 1, `folded-book: table header "Monthly" must not break mid-word (${JSON.stringify(bookBudget)})`);

        // Also open the 24-character needs_review agent page -> chat header shows 24-char name + aligned Review badge without cutting.
        await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, REVIEW_PATH);
        await page.locator(".bot-pane .bot-head .badge").waitFor({ state: "visible", timeout: STEP });
        await settle(page);
        await assertReviewBadgeAligned(page, "folded-book 24-char chat", { checkNoCut: true });
      }

      assert.deepEqual(errors, [], `${p.id}: unexpected page errors`);
      console.log(`  ✔ ${engine} · ${p.id} (Settings + Home review + posture invariants)`);
    } catch (err) {
      await shot(page, `review-surface-fail-${engine}-${p.id}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }

  // 2. Item B (browser): empty thread in closed-landscape-pwa opens at top once, ignores wheel/resize while empty, and pins first message to bottom.
  {
    const p = POSTURES.find((x) => x.id === "closed-landscape-pwa");
    const { page, ctx, errors } = await fx.connect(browser, {
      width: p.width,
      height: p.height,
      hash: "#/p/" + REVIEW_PATH.split("/").map(encodeURIComponent).join("/"),
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      init: installPosture(p.env),
    });
    try {
      await page.locator(".page-body").waitFor({ timeout: STEP });
      await page.keyboard.press(`${MOD}+j`);
      await page.locator(".bot-pane .thread-empty").waitFor({ state: "visible", timeout: STEP });
      await settle(page);

      const initialTop = await page.evaluate(() => document.querySelector(".bot-pane .thread")?.scrollTop ?? -1);
      assert.equal(initialTop, 0, "closed-landscape-pwa empty thread opens at scrollTop = 0");

      const starters = page.locator(".bot-pane .thread-empty .suggestion");
      assert.equal(await starters.count(), 3);
      assert.ok(await starters.evaluateAll(buttons => buttons.every(button => {
        const r = button.getBoundingClientRect(), view = button.closest(".thread").getBoundingClientRect();
        return r.top >= view.top && r.bottom <= view.bottom && r.height >= 44 && r.width >= 44
          && button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })), "all three starters fit above the composer and can be tapped");
      const input = page.locator(".bot-pane .composer textarea");
      await input.fill("Check the deadline.");
      await starters.nth(1).click();
      assert.equal(await input.inputValue(), "Check the deadline.\nWhat should happen next here?");
      assert.equal(await page.locator(".bot-pane .msg.mine").count(), 0, "a starter never sends a message");
      await input.fill("");
      // Recreate a tall welcome for readers using much larger text.
      await page.locator(".bot-pane .thread-empty .lead").evaluate(el => { el.style.fontSize = "4rem"; });
      await settle(page);
      const afterEmptyEvents = await page.evaluate(async () => {
        const thread = document.querySelector(".bot-pane .thread");
        if (!thread) return null;
        // Make sure there is scroll range on the tall empty state, then scroll near the bottom.
        const maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
        if (maxScroll <= 10) return { maxScroll, skipped: true };
        const target = Math.max(10, maxScroll - 4);
        thread.scrollTop = target;
        thread.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
        // Trigger ResizeObserver via a tiny style bump on .thread-empty.
        const empty = thread.querySelector(".thread-empty");
        if (empty) empty.style.paddingBottom = "2px";
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { maxScroll, target, topAfter: thread.scrollTop };
      });
      assert.ok(afterEmptyEvents && !afterEmptyEvents.skipped, `expected tall empty thread in closed-landscape-pwa, got ${JSON.stringify(afterEmptyEvents)}`);
      assert.ok(afterEmptyEvents.topAfter >= afterEmptyEvents.target - 2, `empty thread must not jump back to top on wheel/resize (${JSON.stringify(afterEmptyEvents)})`);

      // Sending the first message must pin to the bottom.
      await input.fill("Hello");
      await page.locator(".bot-pane .composer .send-btn").click();
      await page.locator(".bot-pane .msg.mine").first().waitFor({ state: "visible", timeout: STEP });
      await settle(page);
      const distBottom = await page.evaluate(() => {
        const t = document.querySelector(".bot-pane .thread");
        return t ? Math.max(0, t.scrollHeight - t.scrollTop - t.clientHeight) : 999;
      });
      assert.ok(distBottom <= 2, `first message must pin to bottom (dist=${distBottom})`);
      assert.deepEqual(errors, [], "closed-landscape-pwa empty thread: unexpected page errors");
      console.log(`  ✔ ${engine} · closed-landscape-pwa (Item B empty thread scroll + first message pin)`);
    } finally {
      await ctx.close();
    }
  }

  // An owner editing a trigger sees the new count. Another owner's edit requires a fresh read
  // and a second, explicit decision (#5). An open instructions draft must survive this round trip.
  {
    const { page, ctx, errors } = await fx.connect(browser, {
      hash: `#/bot/${REVIEW_BOT_ID}`, ...touch, reducedMotion: "reduce",
    });
    try {
      const card = page.locator(".bot-review-card");
      const confirm = card.locator("[data-review-confirm]");
      await confirm.waitFor({ state: "visible" });
      const otherTrigger = page.locator(".trigger-row .switch").nth(1);
      await otherTrigger.click();
      await card.getByText("2 triggers will be active").waitFor();
      await otherTrigger.click();
      await card.getByText("1 trigger will be active").waitFor();
      await page.locator("#bot-setup").getByRole("button", { name: "Edit", exact: true }).click();
      const draft = page.getByLabel("Instructions", { exact: true });
      await draft.fill("Keep this unsaved draft");
      await page.locator("#bot-triggers").getByRole("button", { name: "Add trigger", exact: true }).click();
      const prompt = page.getByLabel("Do", { exact: true });
      await prompt.fill("Keep this trigger draft");
      const file = fx.app.registry.defFile(REVIEW_BOT_ID);
      const change = { ...fx.app.registry.get(REVIEW_BOT_ID).def, write_scope: "vault", paused: true };
      writeFileSync(file, JSON.stringify(change));
      await confirm.click();
      const refresh = card.getByRole("button", { name: "Review latest" });
      await refresh.waitFor();
      assert.ok(await refresh.evaluate(el => document.activeElement === el));
      assert.equal(fx.app.registry.get(REVIEW_BOT_ID).def.needs_review, true);
      assert.equal(await confirm.count(), 0, "a stale card cannot be confirmed twice");
      await refresh.click();
      await card.getByText(/hasn’t loaded the changed file/).waitFor();
      assert.equal(await confirm.count(), 0, "do not offer the old version again while the watcher catches up");
      fx.app.registry.sync();
      await refresh.click();
      await card.getByText("The whole vault").waitFor({ state: "visible" });
      assert.ok(await card.locator("#review-title").evaluate(el => document.activeElement === el));
      assert.equal(fx.app.registry.get(REVIEW_BOT_ID).def.needs_review, true, "a refresh must never approve");
      assert.equal(await card.locator("#review-triggers").textContent(), "This agent will stay paused.");
      assert.equal(await draft.inputValue(), "Keep this unsaved draft");
      assert.equal(await prompt.inputValue(), "Keep this trigger draft");
      assert.equal(await page.locator('.choice-row [aria-checked="true"] .choice-title').textContent(), "The whole vault");
      await page.getByRole("button", { name: "Resume triggers" }).waitFor();
      assert.deepEqual(errors, []);
      console.log(`  ✔ ${engine} · stale agent settings require a new decision (#5)`);
    } finally {
      await ctx.close();
      fx.app.updateBot(REVIEW_BOT_ID, { write_scope: "folder", paused: false });
    }
  }

  // 3. Item C.3 & Round 3 Item 1: Non-owner member gets plain status strip in chat AND non-interactive review row on agent settings.
  {
    const p = POSTURES.find((x) => x.id === "baseline-phone");
    const { page, ctx, errors } = await fx.connect(browser, {
      user: member.id,
      width: p.width,
      height: p.height,
      hash: "#/p/" + REVIEW_PATH.split("/").map(encodeURIComponent).join("/"),
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    });
    try {
      await page.locator(".page-body").waitFor({ timeout: STEP });
      await page.locator(".dock .field:visible").first().click();
      await page.locator(".bot-pane .bot-head").waitFor({ timeout: STEP });
      await settle(page);
      assert.equal(await page.locator(".bot-pane button.bot-alert").count(), 0, "member must not get clickable review button");
      await page.locator('.bot-pane [role="status"] > div.bot-alert').waitFor({ state: "visible", timeout: STEP });

      // Open agent settings as member: Review row must NOT be drawn as a button control and must not use role="status" (Round 4 Item 4).
      await page.evaluate((id) => { location.hash = `#/bot/${id}`; }, REVIEW_BOT_ID);
      await page.locator(".bot-settings").waitFor({ state: "visible", timeout: STEP });
      await settle(page);
      assert.equal(await page.locator(".bot-settings button.rooms-thread-link.kind-review").count(), 0, "member must not see Review row as a button on agent settings");
      const staticReviewRow = page.locator(".bot-settings div.rooms-thread-link.is-static.kind-review");
      assert.equal(await staticReviewRow.count(), 1, "member sees static Review notice on agent settings");
      assert.notEqual(await staticReviewRow.getAttribute("role"), "status", "Round 4 Item 4: member static Review row must not be a live region (role='status')");
      assert.equal(await page.locator('.bot-settings [data-review-confirm="1"]').count(), 0, "member must not see Confirm button");
      assert.deepEqual(errors, [], "member chat & settings: unexpected page errors");
      console.log(`  ✔ ${engine} · baseline-phone (Item C.3, Round 3 Item 1 & Round 4 Item 4: member status strip and non-live static review row)`);
    } finally {
      await ctx.close();
    }
  }

  // 3b. Round 4 Item 1 (phone chat sheet over agent settings focus restore) + Item 5b (negative cases: chat header name, Team menu, deep link do not focus Confirm or scroll).
  {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 393,
      height: 852,
      hash: `#/bot/${REVIEW_BOT_ID}`,
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    const assertNotScrolledOrFocusedConfirm = async (label) => {
      await page.locator('.bot-settings [data-review-confirm="1"]').waitFor({ state: "visible", timeout: STEP });
      await settle(page);
      const state = await page.evaluate(() => {
        const scroller = document.querySelector(".page-pane > .page-scroll");
        const confirmBtn = document.querySelector('.bot-settings [data-review-confirm="1"]');
        return {
          scrollTop: scroller?.scrollTop ?? -1,
          focusedConfirm: document.activeElement === confirmBtn,
          activeTag: document.activeElement?.tagName ?? "",
        };
      });
      assert.ok(state.scrollTop <= 1, `${label}: must not scroll agent settings (${JSON.stringify(state)})`);
      assert.equal(state.focusedConfirm, false, `${label}: must not focus Confirm button (${JSON.stringify(state)})`);
    };
    try {
      // Negative case 1: deep link #/bot/<id>
      await assertNotScrolledOrFocusedConfirm("Round 4 Item 5 deep link");

      // Round 4 Item 1: at 393 px, open #/bot/<id>, tap Chat, close with Escape -> focus returns to Chat button (not BODY).
      const chatBtnSel = ".bot-settings .bot-settings-actions .btn.primary";
      // iOS taps dispatch click without first focusing the button. Exercise
      // that path in Chromium too, then repeat with a real tap.
      await page.locator(chatBtnSel).evaluate((btn) => {
        document.activeElement?.blur();
        btn.click();
      });
      await page.locator('.bot-pane[aria-modal="true"] .composer textarea').waitFor();
      await page.keyboard.press("Escape");
      await page.locator(chatBtnSel + ":focus").waitFor();
      await page.locator(chatBtnSel).tap();
      await page.locator('.bot-pane[aria-modal="true"] .composer textarea').waitFor({ state: "visible", timeout: STEP });
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('.bot-pane[aria-modal="true"]'), null, { timeout: STEP });
      await page.waitForFunction(
        (sel) => Boolean(document.activeElement?.matches(sel)),
        chatBtnSel,
        { timeout: STEP },
      ).catch(async (cause) => {
        const actual = await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120) ?? "null");
        throw new Error(`Round 4 Item 1: Escape from chat sheet over agent settings must return focus to Chat button, got ${actual}`, { cause });
      });

      // Negative case 2: opening agent settings from the agent's name in the chat header.
      await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, REVIEW_PATH);
      await page.locator(".dock .field:visible").first().waitFor({ state: "visible", timeout: STEP });
      await page.locator(".dock .field:visible").first().tap();
      await page.locator(".bot-pane .bot-head .rooms-head-agent-link").waitFor({ state: "visible", timeout: STEP });
      await page.locator(".bot-pane .bot-head .rooms-head-agent-link").click();
      await assertNotScrolledOrFocusedConfirm("Round 4 Item 5 chat header agent name");

      // Negative case 3: opening agent settings from the Team row menu.
      await page.evaluate(() => { location.hash = "#/today"; });
      await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
      await page.locator('#app > .tabbar button[data-tab="agents"]').click();
      const moreBtn = page.locator(`.tree-pane button[aria-label="More for ${REVIEW_BOT_NAME}"]`);
      await moreBtn.waitFor({ state: "visible", timeout: STEP });
      await moreBtn.click();
      await page.locator('.menu[role="menu"]').getByRole("menuitem", { name: "Agent settings" }).click();
      await assertNotScrolledOrFocusedConfirm("Round 4 Item 5 Team row menu");

      assert.deepEqual(errors, [], "baseline-phone Item 1 & Item 5 negative cases: unexpected page errors");
      console.log(`  ✔ ${engine} · baseline-phone (Round 4 Item 1 chat-sheet Escape focus restore + Item 5 negative cases)`);
    } catch (err) {
      await shot(page, `review-surface-r4-focus-fail-${engine}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }

  // 3c. Round 4 Item 2: Team .rooms-thread-link.tone-attention keeps its tint background while hovered (mouse) and while pressed.
  {
    assert.deepEqual(await fx.app.applyDemoStates("Projects/Q1 Tax Filing=asks"), []);
    const { page, ctx, errors } = await fx.connect(browser, {
      width: 1440,
      height: 900,
    });
    try {
      const attnRow = page.locator(".app-rail .rooms-thread-links button.rooms-thread-link.tone-attention").first();
      await attnRow.waitFor({ state: "visible", timeout: STEP });
      await attnRow.scrollIntoViewIfNeeded();
      await settle(page);
      const tokens = await page.evaluate(() => {
        const readBg = (v) => {
          const p = document.createElement("div");
          p.style.backgroundColor = `var(${v})`;
          document.body.append(p);
          const bg = getComputedStyle(p).backgroundColor;
          p.remove();
          return bg;
        };
        const el = document.querySelector(".app-rail .rooms-thread-links button.rooms-thread-link.tone-attention");
        return {
          accentSoft: readBg("--accent-soft"),
          surface2: readBg("--surface-2"),
          restBg: el ? getComputedStyle(el).backgroundColor : "",
        };
      });
      assert.notEqual(tokens.accentSoft, tokens.surface2, "--accent-soft and --surface-2 must differ");
      assert.equal(tokens.restBg, tokens.accentSoft, `Team .tone-attention row must use --accent-soft at rest (${JSON.stringify(tokens)})`);

      const box = await attnRow.boundingBox();
      assert.ok(box, "Team .tone-attention row must have a bounding box");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const hovered = await page.evaluate(() => {
        const el = document.querySelector(".app-rail .rooms-thread-links button.rooms-thread-link.tone-attention");
        return { isHover: Boolean(el?.matches(":hover")), bg: el ? getComputedStyle(el).backgroundColor : "" };
      });
      assert.equal(hovered.isHover, true, "Team .tone-attention row must match :hover");
      assert.equal(hovered.bg, tokens.accentSoft, `Round 4 Item 2: hovered .tone-attention row must keep --accent-soft (${JSON.stringify({ hovered, tokens })})`);

      await page.mouse.down();
      const active = await page.evaluate(() => {
        const el = document.querySelector(".app-rail .rooms-thread-links button.rooms-thread-link.tone-attention");
        return { isActive: Boolean(el?.matches(":active")), bg: el ? getComputedStyle(el).backgroundColor : "",
          inset: getComputedStyle(el).boxShadow.includes("inset") };
      });
      await page.mouse.move(0, 0);
      await page.mouse.up();
      assert.equal(active.isActive, true, "Team .tone-attention row must match :active while pressed");
      assert.ok(active.inset, "pressing a tinted Team row must provide visible feedback");
      assert.equal(active.bg, tokens.accentSoft, `Round 4 Item 2: pressed .tone-attention row must keep --accent-soft (${JSON.stringify({ active, tokens })})`);

      assert.deepEqual(errors, [], "baseline-desktop Team .tone-attention tint: unexpected page errors");
      console.log(`  ✔ ${engine} · baseline-desktop (Round 4 Item 2: .tone-attention row keeps tint on hover and press)`);
    } finally {
      await ctx.close();
    }
  }

  // 4. Phone, cover-rail, Safari, folded-l, and desktop chat: Review badge alignment (Item E) + status region + focus key (Item C.1/C.4) + confirmation (#5).
  const chatPostures = POSTURES.filter((p) => [
    "baseline-desktop",
    "baseline-phone",
    "closed-portrait-safari",
    "closed-portrait-pwa",
    "closed-landscape-pwa",
    "folded-l",
  ].includes(p.id));
  for (const p of chatPostures) {
    const { page, ctx, errors } = await fx.connect(browser, {
      width: p.width,
      height: p.height,
      hash: "#/p/" + REVIEW_PATH.split("/").map(encodeURIComponent).join("/"),
      isMobile: Boolean(p.isMobile),
      hasTouch: Boolean(p.hasTouch),
      deviceScaleFactor: p.isMobile ? 2 : 1,
      init: p.env ? installPosture(p.env) : undefined,
    });
    try {
      await page.locator(`#app[data-duo-mode="${p.mode}"][data-duo-rail="${p.rail}"]`).waitFor({ state: "attached", timeout: 15_000 });
      await page.locator(".page-body").waitFor({ timeout: STEP });
      await settle(page);

      if (p.id !== "folded-l") {
        const opener = page.locator(".dock .field:visible, .duo-rail-ask:visible, .companion-dock:visible").first();
        if (await opener.count()) await opener.click();
        else await page.keyboard.press(`${MOD}+j`);
      }

      await page.locator(".bot-pane .bot-head").waitFor({ timeout: STEP });
      await settle(page);

      // Item E: badge vertically centred on name row.
      const badge = page.locator(".bot-pane .bot-head .badge").filter({ hasText: /^Review$/ });
      await badge.waitFor({ state: "visible", timeout: STEP });
      await assertReviewBadgeAligned(page, `${p.id} chat`);

      // Item D on cover-rail chat: no grey disc on Home.
      if (p.rail !== "none") {
        await assertSingleSelectedNav(page, "rail", `${p.id} chat`);
      }

      // Item C.1: button inside [role="status"] with >= 44px height and data-focus key.
      const alertBtn = page.locator(".bot-pane button.bot-alert");
      await alertBtn.waitFor({ state: "visible", timeout: STEP });
      const alertInfo = await alertBtn.evaluate((el) => ({
        inStatus: Boolean(el.closest('[role="status"]')),
        focusKey: el.dataset.focus ?? "",
        height: el.getBoundingClientRect().height,
      }));
      assert.equal(alertInfo.inStatus, true, `${p.id}: review alert button must live inside a role="status" region`);
      assert.equal(alertInfo.focusKey, `bot:review:${REVIEW_BOT_ID}`, `${p.id}: review alert button must have dataset.focus key`);
      assert.ok(alertInfo.height >= 44, `${p.id}: review alert button must be >= 44px tall, got ${alertInfo.height}`);

      // Item C.4 & Round 3 Item 3: 3 forced redraws with unchanged alert state keep the exact same status container DOM node and preserve focus.
      if (p.id === "closed-portrait-pwa") {
        await alertBtn.focus();
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-focus")), `bot:review:${REVIEW_BOT_ID}`);
        await page.evaluate(() => {
          const host = document.querySelector(".bot-pane .bot-alert-status[role='status']");
          window.__r3StatusHost = host;
          window.__r3StatusChild = host?.firstElementChild ?? null;
        });
        for (const color of ["sky", "violet", "teal"]) {
          fx.app.updateBot(REVIEW_BOT_ID, { color }, fx.app.primaryOwnerId);
          await page.waitForTimeout(200);
        }
        const stability = await page.evaluate(() => {
          const host = document.querySelector(".bot-pane .bot-alert-status[role='status']");
          return {
            sameHost: host === window.__r3StatusHost,
            sameChild: host?.firstElementChild === window.__r3StatusChild,
            focusKey: document.activeElement?.getAttribute("data-focus") ?? "",
          };
        });
        assert.equal(stability.sameHost, true, "Round 3 Item 3: status container must remain the exact same DOM node across 3 forced redraws");
        assert.equal(stability.sameChild, true, "Round 3 Item 3: unchanged alert child must not be replaced across 3 forced redraws");
        assert.equal(stability.focusKey, `bot:review:${REVIEW_BOT_ID}`, "live header redraw must preserve keyboard focus on review alert button");
      }

      // Item A: from chat in cover-rail postures, Search is reachable in 2 taps.
      if (p.rail !== "none") {
        await page.locator('#app > .tabbar .duo-rail-nav button[aria-label="Home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP });
        await page.locator('#app button[aria-label="Search"]:visible').first().click();
        await page.locator(".palette").waitFor({ state: "visible", timeout: STEP });
        await page.keyboard.press("Escape");
        await page.locator(".palette").waitFor({ state: "detached", timeout: STEP });
        // Re-open review page and chat to test tapping alert button.
        await page.evaluate((path) => { location.hash = "#/p/" + path.split("/").map(encodeURIComponent).join("/"); }, REVIEW_PATH);
        await page.locator(".page-body").waitFor({ timeout: STEP });
        const reopen = page.locator(".duo-rail-ask:visible").first();
        if (await reopen.count()) await reopen.click();
        else await page.keyboard.press(`${MOD}+j`);
        await alertBtn.waitFor({ state: "visible", timeout: STEP });
      }

      await alertBtn.click();
      await page.locator(".bot-settings").waitFor({ timeout: STEP });
      assert.equal(decodeURI(new URL(page.url()).hash), `#/bot/${REVIEW_BOT_ID}`, `${p.id}: tapping alert opens agent settings`);
      await page.locator('.bot-settings [data-review-confirm="1"]').waitFor({ state: "visible", timeout: STEP });
      await settle(page);

      // Round 3 Item 1 & Round 4 Item 5: in closed-portrait-pwa, closed-landscape-pwa, folded-l, and baseline-phone,
      // Confirm is fully in view and focused after one tap, and tapping the Review row on agent settings scrolls Confirm back into view and focuses it.
      if (["closed-portrait-pwa", "closed-landscape-pwa", "folded-l", "baseline-phone"].includes(p.id)) {
        await assertConfirmInViewAndFocused(page, `${p.id} from chat alert`);
        await page.evaluate(() => {
          const scroller = document.querySelector(".page-pane > .page-scroll");
          if (scroller) scroller.scrollTop = 0;
        });
        await page.locator(".bot-settings button.rooms-thread-link.kind-review").click();
        await page.waitForFunction(() => {
          const btn = document.querySelector('.bot-settings [data-review-confirm="1"]');
          const scroller = btn?.closest(".page-scroll");
          const seg = document.querySelector(".bot-settings .seg-bar");
          if (!btn || !scroller) return false;
          const br = btn.getBoundingClientRect();
          const sr = scroller.getBoundingClientRect();
          const minTop = Math.max(0, sr.top, seg ? seg.getBoundingClientRect().bottom - 1 : 0);
          return br.top >= minTop - 1 && br.bottom <= Math.min(window.innerHeight, sr.bottom) + 1;
        }, { timeout: STEP });
        await assertConfirmInViewAndFocused(page, `${p.id} after tapping Review row on settings`);
      }

      // Confirm on the final posture and verify the review state clears (#5), focus does not drop to <body> (Round 3 Item 2),
      // and a stale Home entry tapped after confirmation clears pendingReviewFocus so phone sheet focus restore still works (Round 4 Item 3).
      if (p.id === chatPostures[chatPostures.length - 1].id) {
        const stale = await fx.connect(browser, {
          width: 393,
          height: 852,
          hash: "#/today",
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 2,
          reducedMotion: "reduce",
        });
        try {
          const staleReviewBtn = stale.page.locator(`.rooms-home [data-focus="home:open:review:${REVIEW_BOT_ID}"], .rooms-home [data-focus="home:review:${REVIEW_BOT_ID}"]`).first();
          await staleReviewBtn.waitFor({ state: "visible", timeout: STEP });
          // This phone keeps getting the list from before the confirmation. A failed read would lock its buttons.
          const before = await stale.page.evaluate(async () => (await fetch("/api/today")).text());
          await stale.page.route("**/api/today*", (route) => route.fulfill({ contentType: "application/json", body: before }));

          const confirmCard = page.locator(".bot-settings .bot-review-card");
          const confirmBtn = confirmCard.locator('[data-review-confirm="1"]');
          await confirmBtn.focus();
          await confirmBtn.click();
          await confirmCard.waitFor({ state: "detached", timeout: STEP });
          assert.equal(fx.app.registry.get(REVIEW_BOT_ID)?.def.needs_review, false, "#5 confirming clears needs_review");
          const afterFocus = await page.evaluate(() => ({
            isBody: document.activeElement === document.body,
            tag: document.activeElement?.tagName ?? "",
            inSettings: Boolean(document.activeElement?.closest(".bot-settings")),
          }));
          assert.equal(afterFocus.isBody, false, `Round 3 Item 2: focus must not drop to <body> after Confirm (${JSON.stringify(afterFocus)})`);
          assert.equal(afterFocus.inSettings, true, `Round 3 Item 2: focus must move into agent settings heading/field (${JSON.stringify(afterFocus)})`);

          // Now tap the stale Home Review button on the other phone session: there is no Confirm card,
          // pendingReviewFocus must clear after one try, and closing a chat sheet must still restore focus to Chat.
          await staleReviewBtn.click();
          await stale.page.locator('.bot-settings input[aria-label="Name"]').waitFor({ state: "visible", timeout: STEP });
          await settle(stale.page);
          assert.equal(await stale.page.locator(".bot-settings .bot-review-card").count(), 0, "Round 4 Item 3: stale agent settings has no Confirm card");
          const chatBtnSel = ".bot-settings .bot-settings-actions .btn.primary";
          await stale.page.locator(chatBtnSel).tap();
          await stale.page.locator('.bot-pane[aria-modal="true"] .composer textarea').waitFor({ state: "visible", timeout: STEP });
          await stale.page.keyboard.press("Escape");
          await stale.page.waitForFunction(() => !document.querySelector('.bot-pane[aria-modal="true"]'), null, { timeout: STEP });
          await stale.page.waitForFunction(
            (sel) => Boolean(document.activeElement?.matches(sel)),
            chatBtnSel,
            { timeout: STEP },
          ).catch(async (cause) => {
            const actual = await stale.page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 120) ?? "null");
            throw new Error(`Round 4 Item 3: stale Home Review left pendingReviewFocus blocking sheet focus restore, got ${actual}`, { cause });
          });
          assert.deepEqual(stale.errors, [], "Round 4 Item 3 stale Home session: unexpected page errors");
          console.log(`  ✔ ${engine} · baseline-phone (Round 4 Item 3: stale Home Review clears pendingReviewFocus)`);
        } finally {
          await stale.ctx.close();
        }
      }

      assert.deepEqual(errors, [], `${p.id} chat: unexpected page errors`);
      console.log(`  ✔ ${engine} · ${p.id} (Chat review badge + alert button + focus)`);
    } catch (err) {
      await shot(page, `review-surface-chat-fail-${engine}-${p.id}`).catch(() => {});
      throw err;
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
