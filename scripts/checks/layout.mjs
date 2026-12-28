#!/usr/bin/env node
/**
 * Layout regression (SPEC §9) against a throwaway example vault and
 * the scripted demo engine (scripts/checks/fixture.mjs). No account, network or provider is used.
 *
 * Covers, in Chromium and WebKit:
 *   - the ten layout studies: desk Home, desk reading, desk Tasks (1280×900), tablet with chat (1024×820),
 *     Book (464 | 23 | 464 × 620), cover (466×678 + 382×618 browser strip + 180° mirror), Laptop
 *     (669 × 424 | 20 | 423), sideways cover (678×466 + 594×406 browser strip + 270° mirror),
 *     upright (669×867, 626×890) and flat (951×620, 890×626)
 *   - ordinary phone (393×852, 320×568) and negative non-fold controls (fine pointer at fold sizes, iPad sizes)
 *   - 819/820, 1180/1181, 1439/1440 with chat open mid-draft: route, draft, focus, selection and scroll anchor
 *   - posture changes mid-draft (upright → Laptop → Book → flat → cover → sideways → upright)
 *   - sheet focus and hinge containment, physical keyboard (Tab, Escape layering), 44 pt usable hit areas,
 *     horizontal scroll and one sidebar per posture
 *
 *   PEERS_PLAYWRIGHT=/path/with/playwright-core node scripts/checks/layout.mjs [--browser chromium|webkit|all] [--only text]
 *   CHECK_SHOTS=/tmp/rooms-shots   saves a PNG per view
 *   CHECK_REPORT=/tmp/rooms.json   writes a short JSON report of every failure
 *
 * Exit code 1 when any check fails. A screenshot cannot verify the virtual keyboard or a real hinge: these are
 * simulator fixtures, never device claims.
 */
import { writeFileSync } from "node:fs";
import { fixture, playwright, shot } from "./fixture.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const browsers = arg("--browser", "all") === "all" ? ["chromium", "webkit"] : arg("--browser", "all").split(",");
const only = arg("--only", "");
const CASE_DEADLINE = 120_000;
const STEP = 8_000;
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const HOME = "#/today";
const NOTE = "#/p/Projects/Website%20Relaunch/Launch%20plan.md";
const TASKS = "#/tasks";
const BOOK = [{ left: 0, top: 0, width: 464, height: 620 }, { left: 487, top: 0, width: 464, height: 620 }];
const LAPTOP = [{ left: 0, top: 0, width: 669, height: 424 }, { left: 0, top: 444, width: 669, height: 423 }];

// ------------------------------------------------------------------ results

const results = [];
let current = { browser: "", view: "" };

function check(name, pass, { selector = "", expected = "", actual = "", repro = "" } = {}) {
  const row = { browser: current.browser, view: current.view, check: name, pass: Boolean(pass) };
  const text = (v) => typeof v === "string" ? v : JSON.stringify(v);
  if (!pass) Object.assign(row, { selector, expected: text(expected), actual: text(actual), repro: repro || current.repro });
  results.push(row);
  console.log(`  ${pass ? "✔" : "✖"} ${current.view}: ${name}${pass ? "" : `\n      selector: ${selector}\n      expected: ${row.expected}\n      actual:   ${row.actual}`}`);
}

async function withDeadline(label, ms, fn) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`deadline ${ms} ms passed in ${label}`)), ms); });
  try {
    return await Promise.race([fn(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ simulated posture

/** Mutable posture fixture, as in request-card-fold-check: segments, posture, standalone, angle and safe edges. */
function installPosture(env) {
  return (page) => page.addInitScript((initial) => {
    let env = initial;
    window.setRoomsPosture = (next) => { env = next; };
    Object.defineProperty(navigator, "standalone", { configurable: true, get: () => Boolean(env.standalone) });
    Object.defineProperty(navigator, "devicePosture", { configurable: true, value: {
      get type() { return env.segments ? "folded" : "continuous"; }, addEventListener() {}, removeEventListener() {},
    } });
    Object.defineProperty(window, "viewport", { configurable: true, value: { get segments() { return env.segments; } } });
    Object.defineProperty(screen, "orientation", { configurable: true, value: {
      get angle() { return env.angle ?? 0; }, type: "portrait-primary", addEventListener() {}, removeEventListener() {},
    } });
    const computed = window.getComputedStyle;
    window.getComputedStyle = function (el, ...rest) {
      const style = computed.call(this, el, ...rest);
      if (!el?.style?.cssText.includes("safe-area-inset")) return style;
      const s = env.safe ?? {};
      return new Proxy(style, { get(target, key) {
        if (key === "paddingTop") return `${s.top ?? 0}px`;
        if (key === "paddingRight") return `${s.right ?? 0}px`;
        if (key === "paddingBottom") return `${s.bottom ?? 0}px`;
        if (key === "paddingLeft") return `${s.left ?? 0}px`;
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
  }, env);
}

async function setPosture(page, g) {
  await page.evaluate((env) => window.setRoomsPosture(env), g.env ?? {});
  const size = page.viewportSize();
  if (size.width === g.width && size.height === g.height) await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  else await page.setViewportSize({ width: g.width, height: g.height });
  await page.waitForFunction((mode) => document.querySelector("#app")?.dataset.duoMode === mode, g.mode, { timeout: STEP });
  await settle(page);
}

// ------------------------------------------------------------------ geometries

const touch = { isMobile: true, hasTouch: true };
const G = {
  deskHome: { id: "desk-home", width: 1280, height: 900, mode: "none", hash: HOME },
  deskReading: { id: "desk-reading", width: 1280, height: 900, mode: "none", hash: NOTE },
  deskTasks: { id: "desk-tasks", width: 1280, height: 900, mode: "none", hash: TASKS },
  tablet: { id: "tablet-chat", width: 1024, height: 820, mode: "none", hash: NOTE, ...touch },
  book: { id: "book", width: 951, height: 620, mode: "folded-book", env: { segments: BOOK }, fold: { axis: "x", start: 464, end: 487 }, ...touch },
  cover: { id: "cover", width: 466, height: 678, mode: "closed-portrait", rail: "right", env: { standalone: true, safe: { right: 84, bottom: 34 } }, strip: { side: "right", width: 84, top: 188, bottom: 44 }, ...touch },
  coverBrowser: { id: "cover-browser-strip", width: 382, height: 618, mode: "closed-portrait", rail: "none", env: {}, ...touch },
  coverMirror: { id: "cover-180", width: 466, height: 678, mode: "closed-portrait", rail: "left", env: { standalone: true, angle: 180, safe: { left: 84, top: 34 } }, strip: { side: "left", width: 84, top: 44, bottom: 188 }, ...touch },
  laptop: { id: "laptop", width: 669, height: 867, mode: "folded-l", env: { segments: LAPTOP }, fold: { axis: "y", start: 424, end: 444 }, ...touch },
  sideways: { id: "sideways", width: 678, height: 466, mode: "closed-landscape", rail: "right", env: { standalone: true, angle: 90, safe: { right: 84, bottom: 21 } }, strip: { side: "right", width: 84, top: 132, bottom: 24 }, ...touch },
  sidewaysBrowser: { id: "sideways-browser-strip", width: 594, height: 406, mode: "closed-landscape", rail: "none", env: {}, ...touch },
  sidewaysMirror: { id: "sideways-270", width: 678, height: 466, mode: "closed-landscape", rail: "left", env: { standalone: true, angle: 270, safe: { left: 84, bottom: 21 } }, strip: { side: "left", width: 84, top: 24, bottom: 132 }, ...touch },
  upright: { id: "upright", width: 669, height: 867, mode: "open-vertical", env: {}, railWidth: 64, peek: 300, ...touch },
  uprightPwa: { id: "upright-626", width: 626, height: 890, mode: "open-vertical", env: { standalone: true }, railWidth: 64, peek: 300, ...touch },
  flat: { id: "flat", width: 951, height: 620, mode: "open-horizontal", env: {}, railWidth: 58, peek: 280, ...touch },
  flatPwa: { id: "flat-890", width: 890, height: 626, mode: "open-horizontal", env: { standalone: true }, railWidth: 58, peek: 280, ...touch },
  phone: { id: "phone-393", width: 393, height: 852, mode: "none", ...touch },
  phoneSmall: { id: "phone-320", width: 320, height: 568, mode: "none", ...touch },
};
G.book.railWidth = 58;
G.book.peek = 320;

// ------------------------------------------------------------------ page helpers

async function open(browser, fx, g, hash = g.hash ?? HOME) {
  const { isMobile = false, hasTouch = false } = g;
  const init = g.env ? installPosture(g.env) : undefined;
  const session = await fx.connect(browser, {
    width: g.width, height: g.height, hash, isMobile, hasTouch, reducedMotion: "reduce", deviceScaleFactor: isMobile ? 2 : 1, init,
  });
  current.repro = `PEERS_PLAYWRIGHT=… node scripts/checks/layout.mjs --browser ${current.browser} --only "${current.view}"`
    + `  (${g.width}×${g.height}${isMobile ? " touch" : " fine pointer"}${g.env?.segments ? " segments " + JSON.stringify(g.env.segments) : ""}`
    + `${g.env?.safe ? " safe " + JSON.stringify(g.env.safe) : ""}${g.env?.angle ? " angle " + g.env.angle : ""} ${hash})`;
  const { page } = session;
  await page.waitForSelector("#app[data-duo-mode]", { state: "attached", timeout: 15_000 });
  await ready(page, hash);
  return session;
}

async function ready(page, hash) {
  if (hash === NOTE) await page.waitForSelector(".page-pane .page-body .md-block", { timeout: STEP });
  else if (hash === TASKS) await page.waitForSelector(".rooms-tasks, .tasks-view", { timeout: STEP });
  else await page.waitForSelector(".page-pane .today, .page-pane [class*='room']", { timeout: STEP });
  await settle(page);
}

async function settle(page) {
  await page.evaluate(async () => {
    const running = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([Promise.all(running.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, 1200))]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

/** Opens chat with the physical-keyboard shortcut (Mod+J) and waits for a visible composer. */
async function openChat(page) {
  const visible = () => page.evaluate(() => {
    const t = document.querySelector(".bot-pane .composer textarea");
    return Boolean(t && t.getClientRects().length && !t.closest("[inert]"));
  });
  if (!await visible()) {
    await page.keyboard.press(`${MOD}+j`);
    await page.waitForFunction(() => {
      const t = document.querySelector(".bot-pane .composer textarea");
      return Boolean(t && t.getClientRects().length && !t.closest("[inert]"));
    }, null, { timeout: STEP });
  }
  await settle(page);
}

async function typeDraft(page, text) {
  const box = page.locator(".bot-pane .composer textarea");
  await box.focus();
  await box.fill("");
  await page.keyboard.type(text);
  await page.evaluate(() => document.activeElement.setSelectionRange?.(2, 7));
}

const readDraft = (page) => page.evaluate(() => {
  const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && !el.closest("[inert]");
  const boxes = [...document.querySelectorAll(".composer textarea")];
  const t = boxes.find(vis) ?? null;
  const a = document.activeElement;
  const r = t?.getBoundingClientRect();
  return {
    visible: Boolean(t), value: t?.value ?? null, focused: Boolean(t && a === t),
    selection: t ? [t.selectionStart, t.selectionEnd] : null,
    active: a === document.body ? "BODY" : `${a?.tagName.toLowerCase()}.${[...(a?.classList ?? [])].join(".")} "${a?.getAttribute("aria-label") ?? ""}"`,
    box: r ? { x: Math.round(r.x), y: Math.round(r.y), right: Math.round(r.right), bottom: Math.round(r.bottom) } : null,
    hash: decodeURI(location.hash),
  };
});

/** Topmost reading anchor: the first block whose bottom is below the reading pane's top edge. */
const readingAnchor = (page) => page.evaluate(() => {
  const sc = document.querySelector(".page-pane .page-scroll");
  if (!sc || !sc.getClientRects().length) return null;
  const top = sc.getBoundingClientRect().top;
  const block = [...sc.querySelectorAll(".md-block")].find((b) => b.getBoundingClientRect().bottom > top + 4);
  return { scrollTop: Math.round(sc.scrollTop), text: block?.textContent.trim().slice(0, 50) ?? null, offset: block ? Math.round(block.getBoundingClientRect().top - top) : null };
});

// ------------------------------------------------------------------ shared invariants

async function invariants(page, g, label) {
  const facts = await page.evaluate(({ g }) => {
    const vis = (el) => {
      if (!el || !el.getClientRects().length) return false;
      for (let c = el; c instanceof Element; c = c.parentElement) {
        const cs = getComputedStyle(c);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
      }
      return true;
    };
    const app = document.querySelector("#app");
    const se = document.scrollingElement;
    se.scrollLeft = 9999;
    const scrollLeft = se.scrollLeft;
    se.scrollLeft = 0;
    const wideRegions = ["#app", ".page-pane", ".page-scroll", ".bot-pane", ".app-rail", ".tabbar", ".page-head", ".bot-head", ".composer-box"]
      .flatMap((s) => [...document.querySelectorAll(s)].filter(vis).map((el) => ({ s, el })))
      .filter(({ el }) => { const cs = getComputedStyle(el); return /auto|scroll/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1; })
      .map(({ s, el }) => `${s} scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}`);
    const offRight = [...document.querySelectorAll("#app button, #app [role=tab], #app a[href]")].filter(vis)
      .filter((el) => !el.closest(".page-scroll, .thread, [class*='scroll']"))
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.right > innerWidth + 0.5 || r.left < -0.5)
      .map(({ el, r }) => `${el.tagName.toLowerCase()}.${[...el.classList].slice(0, 2).join(".")} "${(el.getAttribute("aria-label") ?? el.textContent).trim().slice(0, 30)}" x ${Math.round(r.left)}..${Math.round(r.right)}`);
    const sidebars = [...document.querySelectorAll("#app > nav.app-rail, #app > aside.tree-pane")].filter(vis)
      .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}`);
    const teamTriggers = [...document.querySelectorAll("#app button")].filter(vis).filter((b) => !b.closest("[inert]"))
      .filter((b) => b.getAttribute("role") !== "tab" && !b.closest(".side-switch, [role=tablist]"))
      .filter((b) => /^Team\b/.test((b.getAttribute("aria-label") ?? b.textContent).trim()))
      .map((b) => `${b.tagName.toLowerCase()}.${[...b.classList].join(".")}`);
    const active = document.activeElement;
    return {
      mode: app.dataset.duoMode, rail: app.dataset.duoRail, scrollLeft, docWidth: se.scrollWidth, innerWidth,
      wideRegions, offRight, sidebars, teamTriggers,
      navShown: ["#app > nav.app-rail", "#app > .tabbar", ".duo-deck-bar"].some((q) => [...document.querySelectorAll(q)].some(vis)),
      lostFocus: Boolean(active && active !== document.body && (active.closest("[inert]") || !active.getClientRects().length)),
      activeDesc: active ? `${active.tagName.toLowerCase()}.${[...active.classList].join(".")}` : "none",
    };
  }, { g });
  check(`${label}: posture resolves to ${g.mode}`, facts.mode === g.mode,
    { selector: "#app[data-duo-mode]", expected: g.mode, actual: facts.mode });
  if (g.rail) check(`${label}: cover strip is ${g.rail}`, facts.rail === g.rail,
    { selector: "#app[data-duo-rail]", expected: g.rail, actual: facts.rail });
  check(`${label}: no horizontal page scroll`, facts.scrollLeft === 0 && facts.docWidth <= facts.innerWidth,
    { selector: "document.scrollingElement", expected: `scrollLeft 0, scrollWidth ≤ ${facts.innerWidth}`, actual: `scrollLeft ${facts.scrollLeft}, scrollWidth ${facts.docWidth}` });
  check(`${label}: no pane scrolls sideways`, facts.wideRegions.length === 0,
    { selector: facts.wideRegions[0]?.split(" ")[0] ?? "", expected: "scrollWidth ≤ clientWidth", actual: facts.wideRegions });
  check(`${label}: chrome controls stay inside the viewport`, facts.offRight.length === 0,
    { selector: "#app button outside scrollers", expected: `0 ≤ x and right ≤ ${g.width}`, actual: facts.offRight });
  check(`${label}: one sidebar`, facts.sidebars.length <= 1,
    { selector: "#app > nav.app-rail, #app > aside.tree-pane", expected: "at most one visible", actual: facts.sidebars });
  check(`${label}: one Team trigger`, facts.navShown ? facts.teamTriggers.length === 1 : facts.teamTriggers.length <= 1,
    { selector: "visible button named Team (tabs excluded)", expected: facts.navShown ? "exactly 1 while navigation shows" : "at most 1", actual: facts.teamTriggers });
  check(`${label}: focus is not lost in an inert or hidden layer`, !facts.lostFocus,
    { selector: "document.activeElement", expected: "visible, outside [inert]", actual: facts.activeDesc });
  if (g.isMobile) await hitAreas(page, label);
  else await reachable(page, label);
  if (g.fold) await foldContainment(page, g, label);
  if (g.strip) await stripClearance(page, g, label);
}

/** Usable target: contiguous hit-test run through the centre that resolves to the control itself. */
const HIT_SCAN = ({ scope, min }) => {
  const vis = (el) => {
    if (!el.getClientRects().length || el.closest("[inert], [aria-hidden='true']")) return false;
    for (let c = el; c instanceof Element; c = c.parentElement) {
      const cs = getComputedStyle(c);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0 || cs.pointerEvents === "none") return false;
    }
    return true;
  };
  const desc = (el) => {
    const parts = [];
    if (el.id) return `#${el.id}`;
    for (let c = el, i = 0; c && c.id !== "app" && i < 3; c = c.parentElement, i++) {
      parts.unshift(c.tagName.toLowerCase() + [...c.classList].filter((k) => k !== "active").slice(0, 2).map((k) => "." + k).join(""));
    }
    return `${parts.join(" > ")} "${(el.getAttribute("aria-label") ?? el.textContent).trim().replace(/\s+/g, " ").slice(0, 32)}"`;
  };
  const owns = (el, x, y) => {
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === el || el.contains(hit)));
  };
  const out = { small: [], blocked: [] };
  const controls = [...document.querySelectorAll(`${scope} :is(button, a[href], [role=tab], [role=menuitem], [role=button], select, input[type=checkbox], input[type=radio], textarea, input:not([type]), input[type=text], input[type=search])`)];
  for (const el of controls) {
    if (!vis(el) || el.disabled) continue;
    if (el.closest(".md-block, .page-body p, .msg .bubble, .md")) continue; // links inside prose are text
    const r = el.getBoundingClientRect();
    // Clip by scrolling ancestors: a row scrolled out of its list is not on screen.
    let { left, right, top, bottom } = r;
    for (let c = el.parentElement; c && c !== document.body; c = c.parentElement) {
      const cs = getComputedStyle(c);
      const cr = c.getBoundingClientRect();
      if (/hidden|clip|auto|scroll/.test(cs.overflowX)) { left = Math.max(left, cr.left); right = Math.min(right, cr.right); }
      if (/hidden|clip|auto|scroll/.test(cs.overflowY)) { top = Math.max(top, cr.top); bottom = Math.min(bottom, cr.bottom); }
      if (cs.position === "fixed") break;
    }
    if (right - left < r.width - 1 || bottom - top < r.height - 1) continue; // partly scrolled away
    const cx = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1);
    const cy = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
    if (!owns(el, cx, cy)) {
      const hit = document.elementFromPoint(cx, cy);
      out.blocked.push(`${desc(el)} covered by ${hit ? desc(hit) : "nothing"}`);
      continue;
    }
    if (min === 0 || /^(TEXTAREA|INPUT)$/.test(el.tagName) && !/checkbox|radio/.test(el.type)) continue;
    const run = (dx, dy) => {
      let n = 0;
      for (let d = 1; d <= 40; d++) {
        const x = cx + dx * d;
        const y = cy + dy * d;
        if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !owns(el, x, y)) break;
        n = d;
      }
      return n;
    };
    const w = run(-1, 0) + run(1, 0) + 1;
    const h = run(0, -1) + run(0, 1) + 1;
    if (w < min - 0.5 || h < min - 0.5) out.small.push(`${desc(el)} usable ${w >= 81 ? "≥81" : w}×${h >= 81 ? "≥81" : h} (box ${Math.round(r.width)}×${Math.round(r.height)} at ${Math.round(r.x)},${Math.round(r.y)})`);
  }
  return out;
};

async function hitAreas(page, label) {
  const out = await page.evaluate(HIT_SCAN, { scope: "body", min: 44 });
  check(`${label}: every touch control has a 44×44 usable target`, out.small.length === 0,
    { selector: out.small[0]?.split(" usable")[0] ?? "", expected: "usable hit-test run ≥ 44 × 44 CSS px through the centre", actual: out.small });
  check(`${label}: no visible control is covered by another layer`, out.blocked.length === 0,
    { selector: out.blocked[0]?.split(" covered")[0] ?? "", expected: "elementFromPoint(centre) is the control", actual: out.blocked });
}

async function reachable(page, label) {
  const out = await page.evaluate(HIT_SCAN, { scope: "body", min: 0 });
  check(`${label}: no visible control is covered by another layer`, out.blocked.length === 0,
    { selector: out.blocked[0]?.split(" covered")[0] ?? "", expected: "elementFromPoint(centre) is the control", actual: out.blocked });
  const rail = await page.evaluate(HIT_SCAN, { scope: ".app-rail :is(.ar-nav, .ar-head, .ar-crew, .ar-foot, .ar-switch-row)", min: 44 })
    .then(async (a) => {
      const b = await page.evaluate(HIT_SCAN, { scope: "#app > nav.app-rail", min: 44 });
      // Direct rail chrome (mark, Team, New, Settings) plus the nav groups; file-tree rows keep desktop density.
      const chrome = b.small.filter((x) => /ar-mark|ar-toggle|room-new|ar-settings|ar-btn|ar-face|ar-more|side-switch|section-head/.test(x) && !/tree-row/.test(x));
      return { small: [...new Set([...a.small.filter((x) => !/tree-row/.test(x)), ...chrome])] };
    });
  check(`${label}: rail controls keep 44×44 usable targets`, rail.small.length === 0,
    { selector: rail.small[0]?.split(" usable")[0] ?? "", expected: "≥ 44 × 44", actual: rail.small });
}

/** Nothing interactive and no overlay, notice or scrim may span the hinge band. */
async function foldContainment(page, g, label) {
  const bad = await page.evaluate(({ axis, start, end }) => {
    const vis = (el) => {
      if (!el.getClientRects().length) return false;
      for (let c = el; c instanceof Element; c = c.parentElement) {
        const cs = getComputedStyle(c);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
      }
      return true;
    };
    const clip = (el) => {
      const r = el.getBoundingClientRect();
      let { left, right, top, bottom } = r;
      if (getComputedStyle(el).position !== "fixed") {
        for (let c = el.parentElement; c && c !== document.body; c = c.parentElement) {
          const cs = getComputedStyle(c);
          const cr = c.getBoundingClientRect();
          if (/hidden|clip|auto|scroll/.test(cs.overflowX)) { left = Math.max(left, cr.left); right = Math.min(right, cr.right); }
          if (/hidden|clip|auto|scroll/.test(cs.overflowY)) { top = Math.max(top, cr.top); bottom = Math.min(bottom, cr.bottom); }
          if (cs.position === "fixed") break;
        }
      }
      return { left, right, top, bottom };
    };
    const sel = "button, a[href], input, textarea, select, [role=tab], [role=menuitem], [role=dialog], [role=menu], .menu, .palette, .popover, .toast, .request-card, .scrim, .new-sheet-scrim, .companion-scrim, .chat-scrim, .modal, .new-sheet";
    return [...document.querySelectorAll(sel)].filter(vis).flatMap((el) => {
      const b = clip(el);
      if (b.right - b.left <= 0.5 || b.bottom - b.top <= 0.5) return [];
      const crosses = axis === "x" ? b.left < end - 0.5 && b.right > start + 0.5 : b.top < end - 0.5 && b.bottom > start + 0.5;
      return crosses ? [`${el.tagName.toLowerCase()}.${[...el.classList].slice(0, 3).join(".")} "${(el.getAttribute("aria-label") ?? el.textContent).trim().slice(0, 24)}" ${Math.round(b.left)},${Math.round(b.top)}–${Math.round(b.right)},${Math.round(b.bottom)}`] : [];
    }).slice(0, 12);
  }, g.fold);
  check(`${label}: nothing interactive or overlaid spans the hinge (${g.fold.axis} ${g.fold.start}–${g.fold.end})`, bad.length === 0,
    { selector: bad[0]?.split(" ")[0] ?? "", expected: "no control, menu, dialog, notice or scrim crosses the hinge band", actual: bad });
}

/** Cover strip: navigation within the strip, clear of the reserved start and the trailing edge. */
async function stripClearance(page, g, label) {
  const s = g.strip;
  const facts = await page.evaluate(() => {
    const bar = document.querySelector("#app > .tabbar");
    const r = bar?.getBoundingClientRect();
    const buttons = bar ? [...bar.querySelectorAll("button")].filter((b) => b.getClientRects().length && getComputedStyle(b).visibility !== "hidden")
      .map((b) => { const q = b.getBoundingClientRect(); return { name: (b.getAttribute("aria-label") ?? b.textContent).trim().slice(0, 24), x: q.left, right: q.right, top: q.top, bottom: q.bottom }; }) : [];
    const navButtons = bar ? [...bar.querySelectorAll(".duo-rail-nav button")].filter((b) => b.getClientRects().length && getComputedStyle(b).visibility !== "hidden")
      .map((b) => (b.getAttribute("aria-label") ?? b.textContent).trim()) : [];
    return { bar: r ? { x: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width } : null, buttons, navButtons };
  });
  const stripX = s.side === "right" ? g.width - s.width : 0;
  check(`${label}: navigation owns the ${s.side} strip (${s.width} wide)`, facts.bar && Math.abs(facts.bar.x - stripX) <= 1 && Math.abs(facts.bar.width - s.width) <= 1,
    { selector: "#app > .tabbar", expected: `x ${stripX}, width ${s.width}`, actual: facts.bar });
  const intrude = facts.buttons.filter((b) => b.top < s.top - 0.5 || b.bottom > g.height - s.bottom + 0.5 || b.x < stripX - 0.5 || b.right > stripX + s.width + 0.5);
  check(`${label}: strip keeps the first ${s.top} and last ${s.bottom} clear`, facts.buttons.length > 0 && intrude.length === 0,
    { selector: "#app > .tabbar button", expected: `${s.top} ≤ top, bottom ≤ ${g.height - s.bottom}, inside the strip`, actual: intrude.length ? intrude : facts.buttons });
  check(`${label}: cover capsule keeps at most 4 primary icons (ADR 0060)`, facts.navButtons.length <= 4,
    { selector: "#app > .tabbar .duo-rail-nav button", expected: "≤ 4 icons", actual: facts.navButtons });
}

/** ADR 0060: every posture exposes one visible >= 44x44 Settings gear from Home. */
async function settingsOnHome(page, label) {
  const found = await page.evaluate(() => {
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
  const ok = found.length === 1 && found[0].hasSvg && found[0].hitW >= 44 && found[0].hitH >= 44;
  check(`${label}: visible >= 44x44 Settings gear on Home (ADR 0060)`, ok,
    { selector: '#app button[aria-label="Settings"]', expected: "1 visible button with SVG and usable hit >= 44x44", actual: found });
  if (ok) {
    await page.locator('#app button[aria-label="Settings"]:visible').first().click();
    await page.locator(".rooms-settings").waitFor({ timeout: STEP });
    check(`${label}: Settings opens in 1 tap from Home (ADR 0060)`, decodeURI(new URL(page.url()).hash) === "#/settings",
      { selector: ".rooms-settings", expected: "#/settings", actual: new URL(page.url()).hash });
  }
}

// ------------------------------------------------------------------ overlays

/** Opens an overlay, checks focus moves in, Tab stays in, it fits the area, Escape closes it and focus returns. */
async function overlay(page, g, label, { open, selector, area, trap = true, returnTo }) {
  const trigger = await open();
  await page.waitForSelector(selector, { timeout: STEP });
  await settle(page);
  const box = await page.locator(selector).last().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), focusIn: el.contains(document.activeElement) };
  });
  check(`${label}: ${selector} fits ${JSON.stringify(area)}`, box.x >= area.left - 0.5 && box.right <= area.right + 0.5 && box.y >= area.top - 0.5 && box.bottom <= area.bottom + 0.5,
    { selector, expected: `inside x ${area.left}–${area.right}, y ${area.top}–${area.bottom}`, actual: box });
  check(`${label}: ${selector} takes focus on open`, box.focusIn, { selector, expected: "document.activeElement inside", actual: await describeActive(page) });
  if (trap) {
    const escaped = [];
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press(i % 5 === 4 ? "Shift+Tab" : "Tab");
      const inside = await page.locator(selector).last().evaluate((el) => el.contains(document.activeElement));
      if (!inside) { escaped.push(`${i + 1}: ${await describeActive(page)}`); break; }
    }
    check(`${label}: Tab stays inside ${selector}`, escaped.length === 0, { selector, expected: "focus trapped while open", actual: escaped });
  }
  await page.keyboard.press("Escape");
  const closed = await page.waitForSelector(selector, { state: "detached", timeout: 3000 }).then(() => true, () => false)
    || await page.locator(selector).last().isHidden();
  check(`${label}: Escape closes ${selector}`, closed, { selector, expected: "detached or hidden after one Escape", actual: "still shown" });
  if (closed && (returnTo ?? trigger)) {
    await page.waitForTimeout(60);
    const back = await page.evaluate((sel) => {
      const a = document.activeElement;
      return Boolean(a && a !== document.body && a.matches(sel));
    }, returnTo ?? trigger);
    check(`${label}: focus returns to the trigger after ${selector}`, back, { selector: returnTo ?? trigger, expected: "focused", actual: await describeActive(page) });
  }
  if (!closed) await page.keyboard.press("Escape");
}

const describeActive = (page) => page.evaluate(() => {
  const a = document.activeElement;
  if (!a || a === document.body) return "BODY";
  return `${a.tagName.toLowerCase()}.${[...a.classList].slice(0, 3).join(".")} "${(a.getAttribute("aria-label") ?? a.textContent).trim().slice(0, 30)}"${a.closest("[inert]") ? " (inside inert)" : ""}`;
});

async function tabWalk(page, label, { forbid, steps = 30 }) {
  const bad = [];
  await page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press("Tab");
    const s = await page.evaluate((forbid) => {
      const a = document.activeElement;
      if (!a || a === document.body) return null;
      const r = a.getBoundingClientRect();
      const hidden = !a.getClientRects().length || getComputedStyle(a).visibility === "hidden";
      const inert = Boolean(a.closest("[inert], [aria-hidden='true']"));
      const banned = forbid ? Boolean(a.closest(forbid)) : false;
      const off = r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth;
      return hidden || inert || banned || off
        ? `${a.tagName.toLowerCase()}.${[...a.classList].slice(0, 2).join(".")} "${(a.getAttribute("aria-label") ?? a.textContent).trim().slice(0, 24)}" ${hidden ? "hidden" : ""}${inert ? "inert" : ""}${banned ? "behind the open layer" : ""}${off ? "off-screen" : ""}`
        : "";
    }, forbid ?? null);
    if (s) bad.push(`Tab ${i + 1}: ${s}`);
  }
  check(`${label}: Tab never lands on hidden, inert, covered or off-screen controls`, bad.length === 0,
    { selector: forbid ?? "document.activeElement", expected: "every Tab stop visible and operable", actual: bad.slice(0, 6) });
}

// ------------------------------------------------------------------ cases

const cases = [];
const add = (name, fn) => cases.push({ name, fn });

// Ten layout studies and their variants.
for (const g of [G.deskHome, G.deskReading, G.deskTasks]) {
  add(g.id, async (b, fx) => {
    const { page, ctx, errors } = await open(b, fx, g);
    try {
      if (g === G.deskReading) {
        await openChat(page);
        const d = await page.evaluate(() => {
          const app = document.querySelector("#app");
          const p = document.querySelector(".page-pane").getBoundingClientRect();
          const c = document.querySelector(".bot-pane").getBoundingClientRect();
          return { drawer: app.classList.contains("companion-drawer"), open: app.classList.contains("companion-open"), pageInert: document.querySelector(".page-pane").inert, pageRight: Math.round(p.right), chatLeft: Math.round(c.left), chatWidth: Math.round(c.width) };
        });
        check("chat is a column beside the note, not a drawer", d.open && !d.drawer && !d.pageInert && d.chatLeft >= d.pageRight - 0.5 && d.chatWidth >= 320,
          { selector: "#app.companion-open .bot-pane / .page-pane", expected: "companion-open, no companion-drawer, page not inert, chat.left ≥ page.right, chat ≥ 320", actual: d });
        const cpl = await page.evaluate(() => {
          const ps = [...document.querySelectorAll(".page-pane .page-body .md-block p")].filter((p) => p.textContent.length > 160);
          const p = ps[0];
          if (!p) return null;
          const range = document.createRange();
          const text = p.firstChild?.nodeType === 3 ? p.firstChild : null;
          if (!text) return null;
          let n = 0;
          const top = (() => { range.setStart(text, 0); range.setEnd(text, 1); return range.getBoundingClientRect().top; })();
          for (let i = 1; i < text.length; i++) {
            range.setStart(text, i); range.setEnd(text, i + 1);
            if (range.getBoundingClientRect().top > top + 2) break;
            n = i + 1;
          }
          return n;
        });
        check("reading line holds 55–75 characters with chat open", cpl === null || (cpl >= 55 && cpl <= 75),
          { selector: ".page-body .md-block p (first line)", expected: "55–75 characters", actual: cpl });
      }
      if (g === G.deskTasks) {
        const d = await page.evaluate(() => {
          const list = document.querySelector(".rooms-tasks .rt-list, .rooms-tasks [data-date-group]")?.closest(".rooms-tasks")?.querySelector(".rt-row-main")?.getBoundingClientRect();
          const pane = document.querySelector(".rooms-tasks .rt-detail-pane")?.getBoundingClientRect();
          return { list: list && { right: Math.round(list.right), width: Math.round(list.width) }, pane: pane && { left: Math.round(pane.left), width: Math.round(pane.width) } };
        });
        check("selected task opens beside the list", d.list && d.pane && d.pane.left >= d.list.right - 0.5 && d.pane.width >= 280,
          { selector: ".rooms-tasks .rt-detail-pane / .rt-row-main", expected: "detail.left ≥ row.right, detail ≥ 280 wide", actual: d });
      }
      await invariants(page, g, g.id);
      await tabWalk(page, g.id, {});
      await shot(page, `${current.browser}-${g.id}`);
      if (g === G.deskHome) await settingsOnHome(page, g.id);
      check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
    } finally { await ctx.close(); }
  });
}

add("tablet-chat", async (b, fx) => {
  const g = G.tablet;
  const { page, ctx, errors } = await open(b, fx, g);
  try {
    // Close chat first so the line breaks without chat are the baseline.
    if (await page.locator("#app.companion-open").count()) {
      await page.keyboard.press("Escape");
      await page.waitForSelector("#app:not(.companion-open)", { timeout: STEP });
    }
    await settle(page);
    const lines = () => page.evaluate(() => [...document.querySelectorAll(".page-pane .page-body .md-block")].slice(0, 8)
      .map((el) => Math.round(el.getBoundingClientRect().height) + ":" + Math.round(el.getBoundingClientRect().width)).join(","));
    const before = await lines();
    await openChat(page);
    const after = await lines();
    check("opening chat keeps the note's line breaks", before === after,
      { selector: ".page-body .md-block heights:widths", expected: before, actual: after });
    const d = await page.evaluate(() => {
      const app = document.querySelector("#app");
      const rail = document.querySelector(".app-rail").getBoundingClientRect();
      const scrim = document.querySelector(".companion-scrim").getBoundingClientRect();
      const bot = document.querySelector(".bot-pane").getBoundingClientRect();
      return { drawer: app.classList.contains("companion-drawer"), pageInert: document.querySelector(".page-pane").inert, railRight: Math.round(rail.right), scrimLeft: Math.round(scrim.left), botRight: Math.round(bot.right), w: innerWidth };
    });
    check("chat opens as a right drawer over an inert canvas", d.drawer && d.pageInert && Math.abs(d.scrimLeft - d.railRight) <= 1 && d.botRight >= d.w - 13,
      { selector: "#app.companion-drawer .bot-pane, .companion-scrim, .page-pane[inert]", expected: "drawer, page inert, scrim starts at rail edge, drawer at right", actual: d });
    // Cross the level switch's row boundary twice in both directions.
    // Changing the header height during resize delivery used to trip WebKit's loop guard.
    const levelRows = [];
    for (const width of [g.width, 1100, 1180, g.width, 1180, g.width]) {
      await page.setViewportSize({ width, height: g.height });
      await settle(page);
      const edges = await page.evaluate(() => {
        const right = (selector) => document.querySelector(selector)?.getBoundingClientRect().right;
        return {
          text: right(".note-frame .md.page-body"),
          history: right(".note-frame .rooms-history-btn"),
          levels: right(".page-head .level-seg"),
          ownRow: Boolean(document.querySelector(".page-head > .level-row > .level-seg")),
          chat: document.querySelector(".bot-pane").getBoundingClientRect().left,
        };
      });
      check(`full note and history visible beside the drawer at ${width}`,
        edges.text < edges.chat && edges.history < edges.chat && edges.levels < edges.chat,
        { selector: ".page-body, .rooms-history-btn, .level-seg", expected: "all end before the drawer", actual: edges });
      levelRows.push(edges.ownRow);
    }
    const expectedRows = [true, true, false, true, false, true];
    check("the level switch returns to its own row on every narrow resize",
      levelRows.every((ownRow, i) => ownRow === expectedRows[i]),
      { selector: ".page-head > .level-row > .level-seg", expected: expectedRows, actual: levelRows });
    await invariants(page, g, "tablet chat open");
    await tabWalk(page, "tablet chat open", { forbid: ".page-pane" });
    await shot(page, `${current.browser}-tablet-chat`);
    // Team peek above the drawer, Escape one layer at a time.
    await page.locator(".app-rail .ar-toggle").click();
    await page.waitForSelector("#app.panel-peek", { timeout: STEP });
    await settle(page);
    const peek = await page.evaluate(() => {
      const r = document.querySelector(".app-rail").getBoundingClientRect();
      const hit = document.elementFromPoint(r.right - 20, r.top + r.height / 2);
      return { railRight: Math.round(r.right), onTop: Boolean(hit?.closest(".app-rail")), botInert: document.querySelector(".bot-pane").inert };
    });
    check("Team peek sits above the chat drawer and makes chat inert", peek.onTop && peek.botInert,
      { selector: "#app.panel-peek .app-rail / .bot-pane[inert]", expected: "rail hit-tests on top, chat inert", actual: peek });
    await page.keyboard.press("Escape");
    await page.waitForSelector("#app:not(.panel-peek)", { timeout: STEP });
    const stillOpen = await page.locator("#app.companion-drawer.companion-open").count();
    check("first Escape closes only the Team peek", stillOpen === 1, { selector: "#app.companion-open", expected: "chat drawer still open", actual: stillOpen ? "open" : "closed" });
    await page.keyboard.press("Escape");
    await page.waitForSelector("#app:not(.companion-open)", { timeout: STEP });
    await page.waitForTimeout(80);
    const focus = await describeActive(page);
    check("second Escape closes the drawer and returns focus to the page dock or rail", focus !== "BODY" && !focus.includes("inert"),
      { selector: "document.activeElement", expected: "page dock or current rail button", actual: focus });
    check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
  } finally { await ctx.close(); }
});

for (const g of [G.book, G.laptop, G.cover, G.coverBrowser, G.coverMirror, G.sideways, G.sidewaysBrowser, G.sidewaysMirror, G.upright, G.uprightPwa, G.flat, G.flatPwa]) {
  for (const hash of [HOME, NOTE]) {
    const screen = hash === HOME ? "home" : "note";
    add(`${g.id} ${screen}`, async (b, fx) => {
      const { page, ctx, errors } = await open(b, fx, g, hash);
      try {
        await invariants(page, g, `${g.id} ${screen}`);
        if (g.railWidth) await railAndPeek(page, g, `${g.id} ${screen}`);
        if (!g.strip && g.rail === "none" && hash === HOME) {
          const bar = await page.evaluate(() => {
            const t = document.querySelector("#app > .tabbar");
            const r = t?.getBoundingClientRect();
            return r && t.getClientRects().length ? { y: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width) } : null;
          });
          if (g.mode === "closed-portrait") {
            check(`${g.id} ${screen}: browser-owned strip falls back to bottom controls`, bar && Math.abs(bar.bottom - g.height) <= 1 && Math.abs(bar.width - g.width) <= 1,
              { selector: "#app > .tabbar", expected: `bottom ${g.height}, width ${g.width}`, actual: bar });
          } else {
            check(`${g.id} ${screen}: browser-owned strip still shows navigation`, Boolean(bar),
              { selector: "#app > .tabbar", expected: "a visible navigation bar", actual: bar });
          }
        }
        if (g === G.sideways && hash === HOME) {
          const newBtn = await page.evaluate(() => [...document.querySelectorAll("#app button")]
            .filter((b) => b.getClientRects().length && !b.closest(".tabbar") && /^New\b/.test((b.getAttribute("aria-label") ?? b.textContent).trim()))
            .map((b) => Math.round(b.getBoundingClientRect().top)));
          const head = await page.evaluate(() => [...document.querySelectorAll("#app button")]
            .filter((b) => b.getClientRects().length && !b.closest(".tabbar") && b.getBoundingClientRect().top < 72)
            .map((b) => (b.getAttribute("aria-label") ?? b.textContent).trim().slice(0, 24)));
          check("sideways Home: New is in the header", newBtn.some((y) => y < 72),
            { selector: "header button named New (outside the strip)", expected: "one visible New with top < 72", actual: { newTops: newBtn, headerButtons: head } });
        }
        if (g === G.laptop && hash === NOTE) {
          const lv = await page.evaluate(() => {
            const segs = [...document.querySelectorAll(".level-seg")].filter((s) => s.getClientRects().length);
            return { switches: segs.length, counts: segs.flatMap((s) => [...s.querySelectorAll(".count")].filter((c) => c.getClientRects().length).map((c) => c.textContent)), bottom: segs[0] ? Math.round(segs[0].getBoundingClientRect().bottom) : null };
          });
          check("laptop: one compact count-free level switch above the hinge", lv.switches === 1 && lv.counts.length === 0 && lv.bottom <= 424,
            { selector: ".level-seg", expected: "1 switch, no .count, bottom ≤ 424", actual: lv });
        }
        if (g === G.book) {
          const d = await page.evaluate(() => {
            const p = document.querySelector(".page-pane").getBoundingClientRect();
            const c = document.querySelector(".bot-pane");
            const cr = c.getBoundingClientRect();
            return { page: [Math.round(p.left), Math.round(p.right)], chat: c.getClientRects().length ? [Math.round(cr.left), Math.round(cr.right)] : null };
          });
          check(`book ${screen}: reading page left of the hinge, chat right of it`, d.page[1] <= 464.5 && (!d.chat || d.chat[0] >= 486.5),
            { selector: ".page-pane / .bot-pane", expected: "page.right ≤ 464, chat.left ≥ 487", actual: d });
        }
        if (g === G.laptop) {
          const d = await page.evaluate(() => {
            const p = document.querySelector(".page-pane").getBoundingClientRect();
            const c = document.querySelector(".bot-pane");
            const cr = c.getBoundingClientRect();
            return { pageBottom: Math.round(p.bottom), chatTop: c.getClientRects().length ? Math.round(cr.top) : null };
          });
          check(`laptop ${screen}: reading above the hinge, controls and reply below`, d.pageBottom <= 424.5 && (d.chatTop === null || d.chatTop >= 443.5),
            { selector: ".page-pane / .bot-pane", expected: "page.bottom ≤ 424, chat.top ≥ 444", actual: d });
        }
        if ((g === G.upright || g === G.uprightPwa) && hash === NOTE) {
          await openChat(page);
          const d = await page.evaluate(() => {
            const p = document.querySelector(".page-pane").getBoundingClientRect();
            const c = document.querySelector(".bot-pane").getBoundingClientRect();
            return { page: [Math.round(p.top), Math.round(p.bottom), Math.round(p.height)], chat: [Math.round(c.top), Math.round(c.bottom), Math.round(c.height)], pageInert: document.querySelector(".page-pane").inert, scrim: [...document.querySelectorAll(".companion-scrim, .chat-scrim, .scrim")].some((s) => s.getClientRects().length && getComputedStyle(s).display !== "none" && getComputedStyle(s).opacity !== "0") };
          });
          check(`${g.id}: reading and non-modal chat share the height`, d.page[1] <= d.chat[0] + 0.5 && d.page[2] >= 200 && d.chat[2] >= 200 && !d.pageInert && !d.scrim,
            { selector: ".page-pane above .bot-pane", expected: "page above chat, both ≥ 200 tall, page not inert, no scrim", actual: d });
          await invariants(page, g, `${g.id} note chat open`);
        }
        if ((g === G.flat || g === G.flatPwa) && hash === NOTE) {
          await openChat(page);
          await page.evaluate(() => { const sc = document.querySelector(".page-pane .page-scroll"); sc.scrollTop = Math.min(320, sc.scrollHeight - sc.clientHeight); });
          await settle(page);
          const before = await readingAnchor(page);
          await page.locator(".bot-pane .chat-collapse-btn, .bot-pane [aria-label='Close chat']").first().click();
          await page.waitForFunction(() => !document.querySelector(".bot-pane")?.getClientRects().length || document.querySelector("#app").classList.contains("bot-collapsed"), null, { timeout: STEP });
          await settle(page);
          const after = await readingAnchor(page);
          check(`${g.id}: closing chat keeps the reading position`, before && after && before.text === after.text && Math.abs(before.offset - after.offset) <= 24,
            { selector: ".page-scroll first visible .md-block", expected: before, actual: after });
        }
        await shot(page, `${current.browser}-${g.id}-${screen}`);
        if (hash === HOME) await settingsOnHome(page, `${g.id} home`);
        if (g === G.sidewaysBrowser && hash === HOME) {
          await page.evaluate(() => { location.hash = "#/tasks"; });
          await page.waitForSelector(".rooms-tasks", { timeout: STEP });
          await settle(page);
          const bar = await page.evaluate(() => {
            const t = document.querySelector("#app > .tabbar");
            const r = t?.getBoundingClientRect();
            const clipped = t ? [...t.querySelectorAll("button")].filter((b) => {
              const q = b.getBoundingClientRect();
              return b.getClientRects().length && (q.left < -0.5 || q.right > innerWidth + 0.5);
            }).length : -1;
            return { w: r ? Math.round(r.width) : 0, overflow: t ? t.scrollWidth > t.clientWidth + 1 : true, clipped };
          });
          check("sideways-browser Tasks: left tabbar stays visible and unclipped", bar.w >= 50 && !bar.overflow && bar.clipped === 0,
            { selector: "#app > .tabbar on #/tasks", expected: "width >= 50, no overflow, 0 clipped buttons", actual: bar });
        }
        if (g === G.sideways && hash === NOTE) {
          await openChat(page);
          const scrim = await page.evaluate(() => {
            const el = document.querySelector(".chat-scrim");
            if (!el || !el.getClientRects().length || getComputedStyle(el).display === "none") return null;
            const r = el.getBoundingClientRect();
            return { left: Math.round(r.left), right: Math.round(r.right) };
          });
          check("sideways Note chat: scrim stops before the 84pt cover rail", !scrim || scrim.right <= g.width - 84 + 1,
            { selector: ".chat-scrim", expected: `right <= ${g.width - 84}`, actual: scrim });
        }
        check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
      } finally { await ctx.close(); }
    });
  }
}

async function railAndPeek(page, g, label) {
  const narrow = await page.evaluate(() => {
    const r = document.querySelector(".app-rail").getBoundingClientRect();
    return { x: Math.round(r.left), width: Math.round(r.width), safe: parseFloat(getComputedStyle(document.querySelector(".app-rail")).paddingLeft) || 0 };
  });
  check(`${label}: one ${g.railWidth} rail`, narrow.x === 0 && Math.abs(narrow.width - g.railWidth - narrow.safe) <= 1,
    { selector: "nav.app-rail", expected: `x 0, width ${g.railWidth} + safe`, actual: narrow });
  const toggle = page.locator(".app-rail .ar-toggle");
  await toggle.tap();
  await page.waitForSelector("#app.panel-peek", { timeout: STEP });
  await settle(page);
  const cap = Math.min(g.peek + narrow.safe, g.fold ? g.fold.start - 14 : g.width - 16);
  const peek = await page.evaluate(() => {
    const r = document.querySelector(".app-rail").getBoundingClientRect();
    return { width: Math.round(r.width), focus: document.activeElement?.matches(".ar-toggle") ?? false };
  });
  check(`${label}: Team peek width is ${cap}`, Math.abs(peek.width - cap) <= 1,
    { selector: "#app.panel-peek nav.app-rail", expected: `${cap} (min(peek ${g.peek} + safe, ${g.fold ? "segment − 14" : "width − 16"}))`, actual: peek.width });
  await invariants(page, g, `${label} Team peek`);
  await page.keyboard.press("Escape");
  await page.waitForSelector("#app:not(.panel-peek)", { timeout: STEP });
  const back = await page.evaluate(() => document.activeElement?.matches(".ar-toggle") ?? false);
  check(`${label}: Escape closes the peek and focus returns to Team`, back, { selector: ".app-rail .ar-toggle", expected: "focused", actual: await describeActive(page) });
}

// Book: sheet focus and hinge containment.
add("book sheets", async (b, fx) => {
  const g = G.book;
  const { page, ctx, errors } = await open(b, fx, g, NOTE);
  try {
    const left = { left: 0, right: 464, top: 0, bottom: 620 };
    await overlay(page, g, "book page menu", {
      open: async () => { await page.locator(".page-pane .page-head button[aria-label='More']").first().focus(); await page.keyboard.press("Enter"); return ".page-pane .page-head button[aria-label='More']"; },
      selector: ".menu[role='menu']", area: { ...left, left: 8, right: 456, top: 8, bottom: 612 }, trap: false,
    });
    await overlay(page, g, "book command bar", {
      open: async () => { await page.locator(".app-rail [data-nav='search']").focus(); await page.keyboard.press(`${MOD}+k`); return ".app-rail [data-nav='search']"; },
      selector: ".palette", area: left,
    });
    await overlay(page, g, "book New sheet", {
      open: async () => { await page.locator(".app-rail .room-new").focus(); await page.keyboard.press("Enter"); return ".app-rail .room-new"; },
      selector: "[role='dialog'][aria-modal='true']", area: left,
    });
    const face = page.locator(".app-rail .ar-face[aria-haspopup='dialog']").first();
    if (await face.count()) {
      await overlay(page, g, "book question card", {
        open: async () => { await face.focus(); await page.keyboard.press("Enter"); return ".app-rail .ar-face[aria-haspopup='dialog']"; },
        selector: ".request-card", area: { left: 8, right: 456, top: 8, bottom: 612 },
      });
    }
    await foldContainment(page, g, "book after sheets");
    check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
  } finally { await ctx.close(); }
});

// Laptop: typing keeps draft, recipient, Send and keyboard below the hinge.
add("laptop draft", async (b, fx) => {
  const g = G.laptop;
  const { page, ctx, errors } = await open(b, fx, g, NOTE);
  try {
    await openChat(page);
    await typeDraft(page, "Laptop draft keeps its place");
    const d = await page.evaluate(() => {
      const top = (s) => { const el = [...document.querySelectorAll(s)].find((e) => e.getClientRects().length); return el ? Math.round(el.getBoundingClientRect().top) : null; };
      return { composer: top(".bot-pane .composer-box"), send: top(".bot-pane .send-btn"), recipient: top(".bot-pane .rooms-head-agent-link, .bot-pane .bot-head .name"), focused: document.activeElement?.matches(".composer textarea") };
    });
    check("laptop: draft, recipient and Send stay together below the hinge while typing", d.focused && [d.composer, d.send, d.recipient].every((y) => y !== null && y >= 444),
      { selector: ".bot-pane .composer-box, .send-btn, .rooms-head-agent-link", expected: "all top ≥ 444, composer focused", actual: d });
    await invariants(page, g, "laptop typing");
    await page.keyboard.press(`${MOD}+k`);
    await page.waitForSelector(".palette", { timeout: STEP });
    const pal = await page.locator(".palette").last().evaluate((el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; });
    check("laptop: command bar opens below the hinge", pal.top >= 444 && pal.bottom <= 867, { selector: ".palette", expected: "444 ≤ top, bottom ≤ 867", actual: pal });
    await foldContainment(page, g, "laptop command bar");
    await page.keyboard.press("Escape");
    check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
  } finally { await ctx.close(); }
});

// Ordinary phone: four roots and plus, separate rows, chat sheet keeps close and Send visible.
for (const g of [G.phone, G.phoneSmall]) {
  for (const hash of [HOME, NOTE]) {
    const screen = hash === HOME ? "home" : "note";
    add(`${g.id} ${screen}`, async (b, fx) => {
      const { page, ctx, errors } = await open(b, fx, g, hash);
      try {
        const bar = await page.evaluate(() => {
          const t = document.querySelector("#app > .tabbar");
          const vis = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
          const p = document.querySelector(".page-pane").getBoundingClientRect();
          const r = t.getBoundingClientRect();
          return {
            shown: Boolean(vis(t)), tabs: [...t.querySelectorAll("button")].filter(vis).map((x) => x.dataset.tab ?? (x.classList.contains("tab-new") ? "new" : x.className)),
            rail: Boolean(vis(document.querySelector(".app-rail"))), pageBottom: Math.round(p.bottom), barTop: Math.round(r.top),
          };
        });
        if (hash === HOME) check(`${g.id} ${screen}: four roots and plus in a bottom bar, no rail`, bar.shown && !bar.rail && bar.tabs.join(",") === "home,agents,tasks,files,new" && bar.pageBottom <= bar.barTop + 0.5,
          { selector: "#app > .tabbar button", expected: "home,agents,tasks,files,new; page above the bar; no .app-rail", actual: bar });
        await invariants(page, g, `${g.id} ${screen}`);
        if (hash === NOTE) {
          await openChat(page);
          await typeDraft(page, "Phone draft stays visible");
          const d = await page.evaluate(() => {
            const vis = (el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
            const box = (s) => { const el = [...document.querySelectorAll(s)].find(vis); if (!el) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
            return { h: innerHeight, send: box(".bot-pane .send-btn"), close: box(".bot-pane .bot-head button[aria-label^='Back'], .bot-pane .bot-head .back-btn, .bot-pane .bot-head button[aria-label^='Close']"), composer: box(".bot-pane .composer-box") };
          });
          check(`${g.id}: chat keeps close, draft and Send in the visible viewport`, d.send && d.close && d.composer && d.send.bottom <= d.h && d.composer.bottom <= d.h && d.close.top >= 0,
            { selector: ".bot-pane .send-btn, .composer-box, .bot-head back/close", expected: `all inside 0–${d.h}`, actual: d });
          await invariants(page, g, `${g.id} chat`);
          const draft = await readDraft(page);
          for (const room of [Math.floor(g.height * .61), 213, g.height]) {
            // Simulate an occluded viewport without replacing the focused input.
            await page.evaluate((height) => {
              const vv = window.visualViewport;
              Object.defineProperties(vv, {
                height: { value: height, configurable: true },
                offsetTop: { value: 0, configurable: true },
                scale: { value: 1, configurable: true },
              });
              vv.dispatchEvent(new Event("resize"));
            }, room);
            await settle(page);
            const next = await readDraft(page);
            const controls = await page.evaluate(() => {
              const bar = document.querySelector(".bot-pane .room-compose");
              const usable = (selector) => {
                const button = bar.querySelector(selector);
                const r = button.getBoundingClientRect();
                return r.width >= 44 && r.height >= 44 && r.top >= 0 && r.bottom <= visualViewport.height + 1
                  && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
              };
              return {
                send: usable(".send-btn") && !bar.querySelector(".send-btn").disabled,
                add: usable(".composer-add"), model: Boolean(bar.querySelector(".model-chip").getClientRects().length),
              };
            });
            check(`${g.id}: ${room}px leaves draft, selection and controls in reach`,
              next.focused && next.value === draft.value && String(next.selection) === String(draft.selection)
                && next.box?.y >= 0 && next.box.bottom <= room + 1 && controls.add && controls.send && controls.model === (room === g.height),
              { selector: ".room-compose", expected: "visible selection, Add and Send. Model returns on dismiss",
                actual: { focused: next.focused, selection: next.selection, box: next.box, controls } });
          }
        }
        await shot(page, `${current.browser}-${g.id}-${screen}`);
        if (hash === HOME) await settingsOnHome(page, `${g.id} home`);
        check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
      } finally { await ctx.close(); }
    });
  }
}

// Negative controls: ordinary devices and fine pointers at fold sizes must stay in the ordinary layout.
const negatives = [
  { id: "neg phone touch 393×852", width: 393, height: 852, ...touch },
  { id: "neg fine 669×867", width: 669, height: 867 },
  { id: "neg fine 951×620", width: 951, height: 620 },
  { id: "neg fine 466×678", width: 466, height: 678 },
  { id: "neg fine 678×466", width: 678, height: 466 },
  { id: "neg iPad touch 768×1024", width: 768, height: 1024, ...touch },
  { id: "neg iPad touch 820×1180", width: 820, height: 1180, ...touch },
  { id: "neg iPad touch 1024×768", width: 1024, height: 768, ...touch },
  { id: "neg iPad touch 1180×820", width: 1180, height: 820, ...touch },
];
for (const n of negatives) {
  add(n.id, async (b, fx) => {
    const g = { ...n, mode: "none" };
    const { page, ctx, errors } = await open(b, fx, g, HOME);
    try {
      const d = await page.evaluate(() => {
        const vis = (s) => [...document.querySelectorAll(s)].some((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none");
        return { mode: document.querySelector("#app").dataset.duoMode, rail: document.documentElement.dataset.duoRail, hinge: vis(".duo-hinge"), coverRail: vis(".duo-cover-rail, .duo-rail-nav"), deck: vis(".duo-deck-bar"), ar: vis(".app-rail.ar-duo") };
      });
      check(`${n.id}: stays ordinary (no fold or cover layout)`, d.mode === "none" && d.rail === "none" && !d.hinge && !d.coverRail && !d.deck && !d.ar,
        { selector: "#app[data-duo-mode], .duo-hinge, .duo-cover-rail, .duo-deck-bar, .app-rail.ar-duo", expected: "mode none, rail none, none of the Duo layers", actual: d });
      await invariants(page, g, n.id);
      check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
    } finally { await ctx.close(); }
  });
}

// Breakpoints with chat open mid-draft (fine pointer).
for (const [a, z] of [[819, 820], [1180, 1181], [1439, 1440]]) {
  add(`breakpoint ${a}/${z}`, async (b, fx) => {
    const expectAt = (w) => ({
      phone: w <= 819, drawer: w >= 820 && w <= 1180, column: w >= 1181, pinned: w >= 1440,
    });
    const g = { width: z, height: 900, mode: "none" };
    const { page, ctx, errors } = await open(b, fx, g, NOTE);
    try {
      await page.evaluate(() => { const sc = document.querySelector(".page-pane .page-scroll"); sc.scrollTop = Math.min(360, sc.scrollHeight - sc.clientHeight); });
      await settle(page);
      const anchor = await readingAnchor(page);
      await openChat(page);
      const text = `Breakpoint draft ${a}/${z}`;
      await typeDraft(page, text);
      for (const w of [a, z, a]) {
        await page.setViewportSize({ width: w, height: 900 });
        await settle(page);
        const d = await readDraft(page);
        const layout = await page.evaluate(() => {
          const app = document.querySelector("#app");
          const vis = (s) => { const el = document.querySelector(s); return Boolean(el && el.getClientRects().length && getComputedStyle(el).display !== "none"); };
          return { drawer: app.classList.contains("companion-drawer"), open: app.classList.contains("companion-open"), pinned: app.classList.contains("panel-pinned"), rail: vis("#app > nav.app-rail"), screen: app.dataset.screen };
        });
        const e = expectAt(w);
        const layoutOk = e.phone ? !layout.rail : layout.rail && layout.open && layout.drawer === e.drawer && (w < 1439 || layout.pinned === e.pinned);
        check(`${w}: layout form is ${e.phone ? "phone" : e.drawer ? "drawer" : "column"}${w >= 1439 ? (e.pinned ? ", sidebar pinned" : ", sidebar not pinned") : ""}`, layoutOk,
          { selector: "#app classes", expected: e, actual: layout });
        check(`${w}: route, draft, focus and selection survive the resize`, d.hash === decodeURI(NOTE) && d.value === text && d.focused && d.selection?.join() === "2,7",
          { selector: ".composer textarea", expected: { hash: decodeURI(NOTE), value: text, focused: true, selection: [2, 7] }, actual: d });
        await invariants(page, { ...g, width: w }, `${w}`);
      }
      // Close chat on the original side and check the reading anchor.
      if (expectAt(a).phone) await page.setViewportSize({ width: z, height: 900 });
      await settle(page);
      // The visible close control, not Mod+J: Mod+J only closes when the composer still has focus.
      await page.locator(".bot-pane .chat-collapse-btn").first().click();
      await page.waitForFunction(() => !document.querySelector("#app").classList.contains("companion-open"), null, { timeout: STEP });
      await settle(page);
      const after = await readingAnchor(page);
      check(`${a}/${z}: reading anchor survives resizes`, anchor && after && anchor.text === after.text,
        { selector: ".page-scroll first visible .md-block", expected: anchor, actual: after });
      await shot(page, `${current.browser}-breakpoint-${a}-${z}`);
      if (a === 819) {
        // Chromium may hide the composer and fire focusout before resize arrives.
        // Exercise that boundary repeatedly, then prove an intentional blur stays put.
        await openChat(page);
        const box = page.locator(".bot-pane .composer textarea");
        await box.focus();
        await box.evaluate((el) => el.setSelectionRange(2, 7, "backward"));
        for (let i = 0; i < 8; i++) {
          const width = i % 2 ? z : a;
          await page.setViewportSize({ width, height: 900 });
          await settle(page);
          const draft = await readDraft(page);
          check(`crossing ${i + 1} at ${width}: selected draft still focused`,
            draft.value === text && draft.focused && draft.selection?.join() === "2,7",
            { selector: ".composer textarea", expected: { value: text, focused: true, selection: [2, 7] }, actual: draft });
        }
        await box.evaluate((el) => el.blur());
        await page.setViewportSize({ width: a, height: 900 });
        await settle(page);
        const released = await readDraft(page);
        check("intentional blur does not refocus the editor", !released.focused,
          { selector: ".composer textarea", expected: "focus stays outside", actual: released });
      }
      check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
    } finally { await ctx.close(); }
  });
}

// Posture changes mid-draft.
add("posture mid-draft", async (b, fx) => {
  let from = G.upright.id;
  const { page, ctx, errors } = await open(b, fx, G.upright, NOTE);
  try {
    await openChat(page);
    const text = "Fold draft keeps every word";
    await typeDraft(page, text);
    for (const g of [G.laptop, G.book, G.flat, G.cover, G.sideways, G.upright]) {
      await setPosture(page, g);
      let d = await readDraft(page);
      check(`${from} → ${g.id}: route, draft, focus and selection survive`, d.hash === decodeURI(NOTE) && d.visible && d.value === text && d.focused && d.selection?.join() === "2,7",
        { selector: ".composer textarea", expected: { hash: decodeURI(NOTE), visible: true, value: text, focused: true, selection: [2, 7] }, actual: d });
      if (!d.visible) {
        // Reopen to tell a hidden draft from a lost one.
        await page.keyboard.press(`${MOD}+j`);
        await page.waitForTimeout(300);
        d = await readDraft(page);
        check(`${g.id}: draft is still there after reopening chat`, d.value === text, { selector: ".composer textarea", expected: text, actual: d });
        if (d.visible) await page.locator(".composer textarea").first().focus();
      }
      if (g.fold?.axis === "y") check(`${g.id}: draft stays below the hinge`, d.box && d.box.y >= 444, { selector: ".composer textarea", expected: "top ≥ 444", actual: d.box });
      if (g.fold?.axis === "x") check(`${g.id}: draft stays in the right segment`, d.box && d.box.x >= 487, { selector: ".composer textarea", expected: "left ≥ 487", actual: d.box });
      if (g.strip) check(`${g.id}: draft is clear of the cover strip`, d.box && (g.strip.side === "right" ? d.box.right <= g.width - g.strip.width : d.box.x >= g.strip.width),
        { selector: ".composer textarea", expected: `clear of ${g.strip.side} strip`, actual: d.box });
      await invariants(page, g, `mid-draft ${g.id}`);
      await shot(page, `${current.browser}-mid-draft-${g.id}`);
      if (!d.focused && d.visible) await page.locator(".composer textarea").first().focus().catch(() => {});
      from = g.id;
    }
    check("no page errors", errors.length === 0, { selector: "pageerror", expected: "none", actual: errors });
  } finally { await ctx.close(); }
});

// ------------------------------------------------------------------ run

const pw = playwright();
const fx = await fixture();
let fatal = 0;
try {
  for (const name of browsers) {
    const browser = await pw[name].launch();
    current.browser = name;
    console.log(`\n${name}`);
    try {
      for (const c of cases) {
        if (only && !c.name.includes(only)) continue;
        current.view = c.name;
        current.repro = `node scripts/checks/layout.mjs --browser ${name} --only "${c.name}"`;
        try {
          await withDeadline(c.name, CASE_DEADLINE, () => c.fn(browser, fx));
        } catch (err) {
          fatal++;
          check("case ran to the end", false, { selector: "", expected: "no exception", actual: String(err?.message ?? err).split("\n").slice(0, 4).join(" | ") });
        }
      }
    } finally { await browser.close(); }
  }
} finally {
  await fx.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${fatal ? ` (${fatal} cases stopped early)` : ""}`);
if (process.env.CHECK_REPORT) {
  writeFileSync(process.env.CHECK_REPORT, JSON.stringify({ when: new Date().toISOString(), browsers, passed: results.length - failed.length, failed: failed.length, failures: failed }, null, 2));
  console.log(`report: ${process.env.CHECK_REPORT}`);
}
process.exitCode = failed.length ? 1 : 0;
