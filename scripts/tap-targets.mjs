#!/usr/bin/env node
/**
 * Phone touch-target audit (T6.2).
 * Starts the demo server as scripts/shots.mjs does, opens every phone screen at 393x852,
 * and flags any visible interactive control smaller than 44x44 CSS px (unless extended with
 * a pseudo-element and marked data-tap="extended", or a link inside page text .md a).
 *
 *   PEERS_PLAYWRIGHT=/path/with/node_modules node scripts/tap-targets.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForAsync } from "./wait-for-async.mjs";
import { financesFixture } from "./space-fixture.mjs";
import { checkNeedsPositions } from "./needs-journey.mjs";

import { openDuoSidebars } from "./duo-sidebar.mjs";
import { assertRequestCardBox } from "./request-card-journey.mjs";

const DEMO_STATES = "Projects/Website Relaunch=working;Projects/Q1 Tax Filing=waiting;Areas/Finances=replied;Areas/Health=asks";
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

let pw;
for (const base of [process.env.PEERS_PLAYWRIGHT, ROOT].filter(Boolean)) {
  try { pw = createRequire(join(base, "noop.js"))("playwright-core"); break; } catch { /* next */ }
}
if (!pw) {
  console.error("playwright-core not found. Install it and set PEERS_PLAYWRIGHT to its folder.");
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), "peers-tap-"));
const vault = join(work, "vault");
const state = join(work, "state");
cpSync(join(ROOT, "examples", "vault"), vault, { recursive: true });

const port = Number(process.env.PEERS_TEST_PORT ?? (5600 + Math.floor(Math.random() * 200)));
const cli = ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli", "main.ts")];
const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off", PEERS_DEMO_STATES: DEMO_STATES },
});
let log = "";
server.stdout.on("data", (d) => { log += d; });
server.stderr.on("data", (d) => { log += d; });

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    const m = /\?pair=(\w{6})/.exec(log);
    if (m) return `http://127.0.0.1:${port}/?pair=${m[1]}`;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${log}`);
}

const baseUrl = `http://127.0.0.1:${port}`;
const PAGE_HASH = "#/p/Projects/Website%20Relaunch/Launch%20plan.md";
const HEALTH_PAGE_HASH = "#/p/Areas/Health/Weekly%20review.md";
const FINANCES_PAGE_HASH = "#/p/Areas/Finances/Budget%202026.md";
const SPACE_PROJECT_HASH = "#/p/Projects/Website%20Relaunch/Space/index.html";
const SPACE_AREA_HASH = "#/p/Areas/Finances/Space/index.html";

async function settled(page) {
  await page.evaluate(async () => {
    const running = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([
      Promise.all(running.map((a) => a.finished.catch(() => {}))),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  });
}

async function auditScreen(page, screenName, rootSelector) {
  await settled(page);
  return page.evaluate(({ screen, rootSel }) => {
    const scopes = rootSel ? [...document.querySelectorAll(rootSel)] : [document];
    if (!scopes.length) return [];
    const QUERY = 'button, a[href], input, select, textarea, [role="tab"], [role="radio"], [role="menuitem"]';
    const seen = new Set();
    const els = [];
    for (const scope of scopes) {
      for (const el of scope.querySelectorAll(QUERY)) {
        if (!seen.has(el)) {
          seen.add(el);
          els.push(el);
        }
      }
    }
    const findings = [];

    function selectorFor(el) {
      const parts = [];
      let cur = el;
      for (let depth = 0; cur && cur !== document.body && depth < 3; depth++, cur = cur.parentElement) {
        let s = cur.tagName.toLowerCase();
        if (cur.id) s += `#${cur.id}`;
        const cls = [...cur.classList].filter((c) => c && c !== "active" && c !== "selected").slice(0, 2);
        if (cls.length) s += `.${cls.join(".")}`;
        parts.unshift(s);
      }
      const label = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
      return label ? `${parts.join(" > ")} ["${label}"]` : parts.join(" > ");
    }

    function isVisible(el) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (getComputedStyle(el).pointerEvents === "none") return false;
      for (let cur = el; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) {
          return false;
        }
      }
      return true;
    }

    function effectiveBox(el) {
      const rect = el.getBoundingClientRect();
      if (el.dataset.tap !== "extended") {
        return { width: rect.width, height: rect.height };
      }
      let left = rect.left;
      let right = rect.right;
      let top = rect.top;
      let bottom = rect.bottom;
      const elCs = getComputedStyle(el);
      if (elCs.position !== "static") {
        const cbLeft = rect.left + (parseFloat(elCs.borderLeftWidth) || 0);
        const cbRight = rect.right - (parseFloat(elCs.borderRightWidth) || 0);
        const cbTop = rect.top + (parseFloat(elCs.borderTopWidth) || 0);
        const cbBottom = rect.bottom - (parseFloat(elCs.borderBottomWidth) || 0);
        const px = (v) => (v && v !== "auto" && v.endsWith("px") ? parseFloat(v) : null);

        for (const pseudo of ["::before", "::after"]) {
          const ps = getComputedStyle(el, pseudo);
          if (!ps || !ps.content || ps.content === "none" || ps.content === "normal") continue;
          if (ps.display === "none" || ps.visibility === "hidden" || ps.pointerEvents === "none") continue;
          if (ps.position !== "absolute") continue;

          const t = px(ps.top);
          const r = px(ps.right);
          const b = px(ps.bottom);
          const l = px(ps.left);
          const w = px(ps.width);
          const h = px(ps.height);

          let pLeft = null;
          let pRight = null;
          if (l !== null && r !== null) {
            pLeft = cbLeft + l;
            pRight = cbRight - r;
          } else if (l !== null && w !== null) {
            pLeft = cbLeft + l;
            pRight = pLeft + w;
          } else if (r !== null && w !== null) {
            pRight = cbRight - r;
            pLeft = pRight - w;
          } else if (w !== null) {
            const cx = (cbLeft + cbRight) / 2;
            pLeft = cx - w / 2;
            pRight = cx + w / 2;
          }

          let pTop = null;
          let pBottom = null;
          if (t !== null && b !== null) {
            pTop = cbTop + t;
            pBottom = cbBottom - b;
          } else if (t !== null && h !== null) {
            pTop = cbTop + t;
            pBottom = pTop + h;
          } else if (b !== null && h !== null) {
            pBottom = cbBottom - b;
            pTop = pBottom - h;
          } else if (h !== null) {
            const cy = (cbTop + cbBottom) / 2;
            pTop = cy - h / 2;
            pBottom = cy + h / 2;
          }

          if (pLeft !== null && pRight !== null && pRight > pLeft) {
            left = Math.min(left, pLeft);
            right = Math.max(right, pRight);
          }
          if (pTop !== null && pBottom !== null && pBottom > pTop) {
            top = Math.min(top, pTop);
            bottom = Math.max(bottom, pBottom);
          }
        }
      }
      return { width: right - left, height: bottom - top };
    }

    for (const el of els) {
      if (!(el instanceof HTMLElement)) continue;
      if (el.matches(".md a")) continue;
      if (!isVisible(el)) continue;
      const box = effectiveBox(el);
      if (box.width < 43.95 || box.height < 43.95) {
        findings.push({
          screen,
          selector: selectorFor(el),
          width: Math.round(box.width * 10) / 10,
          height: Math.round(box.height * 10) / 10,
        });
      }
    }
    return findings;
  }, { screen: screenName, rootSel: rootSelector ?? null });
}

async function auditSidebar(drivers, cookies) {
  const findings = [];
  const viewports = [
    ...[[1000, 800], [1440, 900]].flatMap(([width, height]) =>
      [false, true].map((coarse) => ({ width, height, coarse, mode: "none" }))),
    ...openDuoSidebars.map((config) => ({ ...config, coarse: true })),
  ];
  for (const [engine, driver] of drivers) {
    for (const { width, height, coarse, mode } of viewports) {
      const duo = mode !== "none";
      const ctx = await driver.newContext({
        viewport: { width, height }, hasTouch: coarse, isMobile: coarse,
        reducedMotion: "reduce", serviceWorkers: "block",
      });
      try {
        await ctx.addCookies(cookies);
        await ctx.addInitScript(() => localStorage.setItem("peers.treeMode", "floating"));
        const page = await ctx.newPage();
        await page.goto(`${baseUrl}/?duo=${mode}`);
        const rail = page.locator(".app-rail");
        await rail.locator(".ar-face").first().waitFor();
        const pointer = coarse ? "coarse" : "fine";
        if (!await page.evaluate((pointer) => matchMedia(`(pointer: ${pointer})`).matches, pointer)) {
          throw new Error(`${engine} did not emulate a ${pointer} pointer`);
        }
        const askingFace = rail.locator('.ar-face[title="Health"][aria-haspopup="dialog"]');
        await askingFace[coarse ? "tap" : "click"]();
        const requestLabel = `${engine} ${width}x${height} ${pointer} ${mode} request card`;
        await assertRequestCardBox(page, requestLabel);
        await page.keyboard.press("Escape");
        await page.locator(".request-card").waitFor({ state: "detached" });
        console.log(`  ✔ ${requestLabel}: four hit-tested 44×44 pt targets`);
        // Fine-pointer boxes are the demo's original sizes at d43effe.
        const paintedSizes = duo ? [] : [
          [".side-switch button, .grp-filter .chip, .tree-row", null, 44],
          [".agent-row > .row-more", 44, 44],
          [".archived-agents summary", null, coarse ? 44 : 24.390625],
          [".section-head", null, coarse ? 44 : 38],
          [".section-head button", coarse ? 44 : 18, coarse ? 44 : 18],
          [".section-link", null, coarse ? 44 : 14.390625],
          [".tree-item > .row-more", coarse ? 44 : 24, coarse ? 44 : 24],
          [".recently-deleted-row", null, coarse ? 44 : 36],
        ];
        const measure = async (form) => {
          const screen = `${engine} ${width}x${height} ${pointer} ${duo ? mode + " " : ""}sidebar ${form}`;
          await settled(page);
          await page.keyboard.press("Tab");
          if (form === "pinned Agents") {
            await page.waitForFunction(() => {
              const archive = document.querySelector(".app-rail .archived-agents[open]");
              const rows = [...(archive?.querySelectorAll(".agent-row") ?? [])];
              return rows.length > 0 && rows.every((row) => {
                const controls = [...row.querySelectorAll(".agent-main, .row-more")];
                return controls.length === 2 && controls.every((control) => {
                  const { width, height } = control.getBoundingClientRect();
                  return width > 0 && height > 0;
                });
              });
            }).catch((cause) => {
              throw new Error(`${screen}: archived rows did not open with measurable controls`, { cause });
            });
          }
          const { targets, paint } = await rail.evaluate((rail, { coarse, paintedSizes, duo }) => {
            const targets = [];
            const undersized = [];
            const railBox = rail.getBoundingClientRect();
            const selector = "button, summary, a[href]";
            const fineSmall = ".section-head button, .section-link, .tree-item > .row-more, .archived-agents summary, .recently-deleted-row";
            const name = (el) => (el.getAttribute("aria-label") || el.textContent || el.title).trim().replace(/\s+/g, " ");
            // Count reachable pixels on the device grid. Fractional probes can report
            // the adjacent wrapper before the next row's first reachable pixel.
            const sample = 1 / devicePixelRatio;
            const pixel = (n) => Math.round(n / sample) * sample;
            for (const el of rail.querySelectorAll(selector)) {
              if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
              if (el.closest(".tree-scroll")) el.scrollIntoView({ block: "center" });
              if (el.matches(".row-more")) el.focus({ preventScroll: true });
              const r = el.getBoundingClientRect();
              if (duo && (r.width < 44 || r.height < 44)) {
                undersized.push({ selector: `${name(el)} painted box, expected ≥44×44`, width: r.width, height: r.height });
              }
              const owners = new Set();
              const controlsAt = (x, y) => [...new Set(document.elementsFromPoint(x, y).flatMap((hit) => {
                const control = hit.closest(selector);
                if (!control || !rail.contains(control)) return [];
                if (!coarse && hit.closest(".crew")) {
                  // Keep the fine-pointer character art's existing spill outside its row.
                  const box = control.getBoundingClientRect();
                  if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return [];
                }
                return [control];
              }))];
              const hit = (x, y) => {
                const controls = controlsAt(x, y);
                if (controls.includes(el)) {
                  for (const other of controls) {
                    if (other === el || owners.has(name(other))) continue;
                    // With a mouse, the original More sits on the row it belongs to.
                    if (!coarse && el.parentElement === other.parentElement && (
                      (el.matches(".row-more") && other.matches(".agent-main, .tree-row")) ||
                      (other.matches(".row-more") && el.matches(".agent-main, .tree-row"))
                    )) continue;
                    // The browser can report both shapes along a shared raster edge.
                    // A shared interior reaches both sides of that edge.
                    if ([[-0.5, 0], [0.5, 0], [0, -0.5], [0, 0.5]].every(([dx, dy]) => {
                      const nearby = controlsAt(x + dx, y + dy);
                      return nearby.includes(el) && nearby.includes(other);
                    })) owners.add(name(other));
                  }
                }
                return el.contains(document.elementFromPoint(x, y));
              };
              const span = (point, at) => {
                let before = at, after = at;
                while (point(before - sample)) before -= sample;
                while (point(after + sample)) after += sample;
                return { size: Math.round((after - before + sample) / sample) * sample, before, after };
              };
              const xs = [pixel(r.left + r.width / 2)];
              for (let x = railBox.left + 5; x < railBox.right; x += 11) xs.push(pixel(x));
              xs.sort((a, b) => a - b);
              const vertical = new Map();
              let width = 0, height = 0;
              for (const y of [0.2, 0.5, 0.8].map((f) => pixel(r.top + f * r.height))) {
                let swept = -Infinity;
                for (const x of xs) {
                  if (!hit(x, y)) continue;
                  const prior = vertical.get(x);
                  if (!prior || y < prior.before || y > prior.after) {
                    const measured = span((probe) => hit(x, probe), y);
                    height = Math.max(height, measured.size);
                    vertical.set(x, measured);
                  }
                  if (x > swept) {
                    const horizontal = span((probe) => hit(probe, y), x);
                    width = Math.max(width, horizontal.size);
                    swept = horizontal.after;
                  }
                }
              }
              const minimumHeight = !coarse && el.matches(fineSmall) ? sample : 44;
              // The fine-pointer agent menu's 44px box sits under the native scroll thumb.
              const minimumWidth = !coarse && el.matches(".agent-row > .row-more") ? sample : minimumHeight;
              targets.push({ selector: name(el), width, height, overlaps: [...owners], minimumWidth, minimumHeight });
              if (document.activeElement === el) el.blur();
            }
            const paint = paintedSizes.flatMap(([selector, expectedWidth, expectedHeight]) =>
              [...rail.querySelectorAll(selector)].filter((el) => el.getClientRects().length).flatMap((el) => {
                const { width, height } = el.getBoundingClientRect();
                if ((expectedWidth === null || width === expectedWidth) && height === expectedHeight) return [];
                return [{ selector: `${name(el) || selector} painted box, expected ${expectedWidth ?? width}×${expectedHeight}`,
                  width, height }];
              }));
            return { targets, paint: [...paint, ...undersized] };
          }, { coarse, paintedSizes, duo });
          if (targets.length < 7) throw new Error(`${screen} found only ${targets.length} controls`);
          console.log(`  ${screen}: ${targets.map((t) => `${t.selector}=${t.width}×${t.height}`).join(", ")} px`);
          for (const t of targets) {
            if (t.width < t.minimumWidth || t.height < t.minimumHeight) findings.push({ screen, ...t });
            if (t.overlaps.length) findings.push({ screen, ...t, selector: `${t.selector} overlaps ${t.overlaps.join(", ")}` });
          }
          findings.push(...paint.map((item) => ({ screen, ...item })));
        };
        await measure(duo ? "narrow Agents" : "narrow");
        await rail.locator(".ar-toggle").click();
        await rail.locator(".demo-pill").waitFor();
        await rail.locator(".archived-agents summary").click();
        await measure("peek Agents");
        await rail.getByRole("tab", { name: "Files" }).click();
        await page.evaluate(async () => {
          const { store } = await import("/web/state.ts");
          store.set({ deletedCount: 1 });
        });
        await rail.locator(".recently-deleted-row").waitFor();
        await measure("peek Files");
        if (duo) {
          await rail.locator(".ar-toggle").click();
          await measure("narrow Files");
          continue;
        }
        await rail.locator(".tree-pin-btn").click();
        await page.waitForSelector("#app.panel-pinned");
        await measure("pinned Files");
        await rail.getByRole("tab", { name: "Agents" }).click();
        await rail.locator(".archived-agents summary").click();
        await measure("pinned Agents");
      } finally {
        await ctx.close();
      }
    }
  }
  return findings;
}

async function commentPinHits(pin, screen) {
  await pin.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
  const hit = await pin.evaluate((el) => {
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    const points = [
      [left + 1, top + height / 2], [right - 1, top + height / 2],
      [left + width / 2, top + 1], [left + width / 2, bottom - 1],
    ];
    if (el.closest(".note-frame")) {
      for (const x of [left + 1, right - 1]) for (const y of [top + 1, bottom - 1]) points.push([x, y]);
    }
    const blocked = points.flatMap(([x, y]) => {
      const target = document.elementFromPoint(x, y);
      return el.contains(target) ? [] : [target ? target.tagName + "." + target.className : "outside the viewport"];
    });
    return { width, height, blocked };
  });
  return hit.width >= 43.95 && hit.height >= 43.95 && !hit.blocked.length ? [] :
    [{ screen, selector: `comment pin (${hit.blocked.join(", ") || "too small"})`, width: hit.width, height: hit.height }];
}

/**
 * Local hit-tested tap-target check for the phone chat form (LAYOUT.md C13.2, C15.3).
 * Probes `document.elementFromPoint` on a 2 px grid over each visible control's target area
 * and verifies an unobstructed hit rectangle of at least 44x44 CSS px.
 * Kept local to these chat screens so it can later join L7c's shared hit-test helper.
 */
async function auditChatHitTargets(page, screenName, rootSelector = ".bot-pane", itemLabel) {
  await settled(page);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return page.evaluate(({ screen, rootSel, itemLabel }) => {
    const root = document.querySelector(rootSel);
    if (!root) return [{ screen, selector: `${rootSel} missing`, width: 0, height: 0 }];
    const QUERY = 'button, a[href], input, select, textarea, [role="tab"], [role="radio"], [role="menuitem"], [role="menuitemcheckbox"]';
    const findings = [];

    function selectorFor(el) {
      const parts = [];
      let cur = el;
      for (let depth = 0; cur && cur !== document.body && depth < 3; depth++, cur = cur.parentElement) {
        let s = cur.tagName.toLowerCase();
        if (cur.id) s += `#${cur.id}`;
        const cls = [...cur.classList].filter((c) => c && c !== "active" && c !== "selected").slice(0, 2);
        if (cls.length) s += `.${cls.join(".")}`;
        parts.unshift(s);
      }
      const label = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
      return label ? `${parts.join(" > ")} ["${label}"]` : parts.join(" > ");
    }

    function isVisible(el) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      for (let cur = el; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0 || cs.pointerEvents === "none") {
          return false;
        }
        if (cur !== el && (cs.overflowY === "auto" || cs.overflowY === "scroll")) {
          const cr = cur.getBoundingClientRect();
          if (rect.bottom <= cr.top + 1 || rect.top >= cr.bottom - 1) return false;
        }
      }
      return true;
    }

    function candidateRect(el) {
      const rect = el.getBoundingClientRect();
      let left = rect.left;
      let right = rect.right;
      let top = rect.top;
      let bottom = rect.bottom;
      const elCs = getComputedStyle(el);
      if (elCs.position !== "static") {
        const cbLeft = rect.left + (parseFloat(elCs.borderLeftWidth) || 0);
        const cbRight = rect.right - (parseFloat(elCs.borderRightWidth) || 0);
        const cbTop = rect.top + (parseFloat(elCs.borderTopWidth) || 0);
        const cbBottom = rect.bottom - (parseFloat(elCs.borderBottomWidth) || 0);
        const px = (v) => (v && v !== "auto" && v.endsWith("px") ? parseFloat(v) : null);
        for (const pseudo of ["::before", "::after"]) {
          const ps = getComputedStyle(el, pseudo);
          if (!ps || !ps.content || ps.content === "none" || ps.content === "normal") continue;
          if (ps.display === "none" || ps.visibility === "hidden" || ps.pointerEvents === "none") continue;
          if (ps.position !== "absolute") continue;
          const t = px(ps.top);
          const r = px(ps.right);
          const b = px(ps.bottom);
          const l = px(ps.left);
          if (l !== null && r !== null) {
            left = Math.min(left, cbLeft + l);
            right = Math.max(right, cbRight - r);
          }
          if (t !== null && b !== null) {
            top = Math.min(top, cbTop + t);
            bottom = Math.max(bottom, cbBottom - b);
          }
        }
      }
      return {
        left: Math.max(0, left),
        right: Math.min(window.innerWidth, right),
        top: Math.max(0, top),
        bottom: Math.min(window.innerHeight, bottom),
      };
    }

    function measureHitSpan(el) {
      const c = candidateRect(el);
      if (c.right <= c.left || c.bottom <= c.top) return { width: 0, height: 0, blocker: "clipped" };
      const cx = (c.left + c.right) / 2;
      const cy = (c.top + c.bottom) / 2;
      let blocker = "";

      // Longest contiguous hit span along the horizontal center line (1 px step).
      let maxW = 0;
      let runW = 0;
      for (let x = c.left + 0.5; x < c.right; x += 1) {
        const hit = document.elementFromPoint(x, cy);
        if (hit && (hit === el || el.contains(hit))) {
          runW += 1;
          if (runW > maxW) maxW = runW;
        } else {
          if (!blocker && hit) blocker = `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")}`;
          runW = 0;
        }
      }

      // Longest contiguous hit span along the vertical center line (1 px step).
      let maxH = 0;
      let runH = 0;
      for (let y = c.top + 0.5; y < c.bottom; y += 1) {
        const hit = document.elementFromPoint(cx, y);
        if (hit && (hit === el || el.contains(hit))) {
          runH += 1;
          if (runH > maxH) maxH = runH;
        } else {
          if (!blocker && hit) blocker = `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")}`;
          runH = 0;
        }
      }

      return { width: maxW, height: maxH, blocker };
    }

    for (const el of root.querySelectorAll(QUERY)) {
      if (!(el instanceof HTMLElement)) continue;
      if (itemLabel && el.textContent.trim() !== itemLabel) continue;
      if (el.matches(".md a")) continue;
      if (!isVisible(el)) continue;
      // Skip elements inside a scrollable thread whose target box is clipped at the top/bottom edge of the scrollport.
      const scroller = el.closest(".thread, .trail-steps, .comments-list");
      if (scroller) {
        const sr = scroller.getBoundingClientRect();
        const cr = candidateRect(el);
        if (cr.top < sr.top - 0.5 || cr.bottom > sr.bottom + 0.5) continue;
      }
      const hit = measureHitSpan(el);
      if (hit.width < 43.95 || hit.height < 43.95) {
        findings.push({
          screen,
          selector: `${selectorFor(el)} [hit-tested${hit.blocker ? `, blocked by ${hit.blocker}` : ""}]`,
          width: Math.round(hit.width * 10) / 10,
          height: Math.round(hit.height * 10) / 10,
        });
      }
    }
    return findings;
  }, { screen: screenName, rootSel: rootSelector, itemLabel });
}

async function auditPhoneChatSuite(page, labelPrefix, kbRoom) {
  const findings = [];
  // a) Chat sheet at rest (blurred, empty) + with chips (focused) + with keyboard up
  await page.goto(`${baseUrl}/${PAGE_HASH}`);
  await page.waitForSelector(".dock .field");
  await page.locator(".dock .field").click();
  await page.waitForSelector('.bot-pane[data-chat-form="phone"] .composer textarea');
  await settled(page);

  await page.evaluate(() => {
    const ta = document.querySelector(".bot-pane .composer textarea");
    if (ta instanceof HTMLElement) ta.blur();
  });
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: chat sheet at rest`));

  // With chips (textarea focused on a page)
  await page.locator(".bot-pane .composer textarea").focus();
  await page.waitForSelector(".bot-pane .ctx-chips:not(.hidden) .ctx-chip button");
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: chat sheet with chips`));

  // With keyboard up
  await page.evaluate((room) => {
    const vv = window.visualViewport;
    if (!vv) return;
    Object.defineProperty(vv, "height", { configurable: true, get: () => room });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
    vv.dispatchEvent(new Event("resize"));
  }, kbRoom);
  await page.waitForSelector(".bot-pane.kb-open");
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: chat sheet with keyboard`));
  await page.evaluate(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    delete vv.height;
    delete vv.offsetTop;
    vv.dispatchEvent(new Event("resize"));
  });
  await page.locator(".bot-head [aria-label='Close chat']").click();
  await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");

  // b) Chat sheet with a request (Areas/Health held in "asks")
  await page.goto(`${baseUrl}/${HEALTH_PAGE_HASH}`);
  await page.waitForSelector(".dock .field");
  await page.locator(".dock .field").click();
  await page.waitForSelector('.bot-pane[data-chat-form="phone"] .quick-replies button[data-ask-choice="1"]', { timeout: 10000 });
  await page.evaluate(() => {
    const ta = document.querySelector(".bot-pane .composer textarea");
    if (ta instanceof HTMLElement) ta.blur();
  });
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: chat sheet with request`));
  await page.locator(".bot-head [aria-label='Close chat']").click();
  await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");

  // c) Space comments & trail one-row heads
  await page.goto(`${baseUrl}/${SPACE_PROJECT_HASH}`);
  await page.waitForSelector(".app-view .app-frame");
  const fl = page.frameLocator(".app-frame");
  await fl.locator(".pk-title", { hasText: "Relaunch on March 14" }).waitFor({ timeout: 10000 });
  await page.evaluate(async (tag) => {
    const clientKey = `tap-space-comment-${tag}-${Date.now()}`;
    await fetch("/api/annotations", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({
        path: "Projects/Website Relaunch/Space/index.html",
        client_key: clientKey,
        tool: "select",
        anchor: { card: "timeline", label: "Timeline" },
        instruction: "Check milestone dates for mobile comments audit",
      }),
    });
    await fetch("/api/annotations/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({
        path: "Projects/Website Relaunch/Space/index.html",
        keys: [clientKey],
        idempotency_key: `send-${clientKey}`,
      }),
    });
  }, labelPrefix.replace(/\W+/g, "-"));
  const pin = fl.locator("[data-card='timeline'] .pk-pin-control");
  await pin.waitFor({ timeout: 10000 });
  findings.push(...await commentPinHits(pin, `${labelPrefix}: space pin`));
  await page.locator("header.page-head").getByRole("button", { name: "More", exact: true }).click();
  const commentsItem = page.getByRole("menu").getByRole("menuitem", { name: /^Comments \(\d+\)$/ });
  await commentsItem.scrollIntoViewIfNeeded({ timeout: 5000 });
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: Comments in More`, '.menu[role="menu"]', (await commentsItem.textContent()).trim()));
  await commentsItem.click();
  await page.waitForSelector('.bot-pane[data-chat-form="phone"] .comments-head', { timeout: 10000 });
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: space comments`));
  await page.locator(".comments-head .comments-close").click();
  await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");

  await fl.locator("[data-card='timeline'] .pk-from").click();
  await page.waitForSelector('.bot-pane[data-chat-form="phone"] .trail-head h2', { timeout: 10000 });
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: space trail`));
  await page.locator(".trail-head [aria-label='Close chat']").click();
  await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");

  // The note's More menu, pin and rows take the same touch targets.
  await page.goto(`${baseUrl}/${PAGE_HASH}`);
  await page.locator(".page-body .md-block").first().waitFor();
  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    const path = store.get().page.path;
    store.set({ notes: [{
      path, client_key: "tap-note-comment", annotation_id: "tap-note-comment", instruction: "Check note pin",
      status: "failed", tool: "select", anchor: { lines: [1, 1] }, created_at: "2026-01-01",
      user_id: store.get().user.id,
    }] });
  });
  findings.push(...await commentPinHits(page.locator(".pin.failed"), `${labelPrefix}: note pin`));
  await page.locator(".page-head").getByRole("button", { name: "More", exact: true }).click();
  const noteComments = page.getByRole("menu").getByRole("menuitem", { name: "Comments (1)" });
  await noteComments.click();
  await page.locator(".comments-list .comment-row").waitFor();
  assert.equal(await page.locator(".comment-row-actions button").count(), 2, "owned failure exposes both touch actions");
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: note comments`));
  await page.locator(".comments-head .comments-close").click();
  await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");

  // d) Chat as a screen (from Team tab: Back at left in place of Close)
  await page.goto(`${baseUrl}/#/today`);
  await page.waitForSelector(".tabbar");
  await page.locator(".tabbar button", { hasText: "Team" }).click();
  await page.waitForSelector(".tree-pane .agent-row");
  await page.locator(".tree-pane .agent-row", { hasText: "Health" }).locator(".agent-main").click();
  await page.waitForSelector('.bot-pane[data-chat-form="phone"] .bot-head [aria-label="Back"]', { timeout: 10000 });
  await page.evaluate(() => {
    const ta = document.querySelector(".bot-pane .composer textarea");
    if (ta instanceof HTMLElement) ta.blur();
  });
  findings.push(...await auditChatHitTargets(page, `${labelPrefix}: chat screen (Back)`));
  return findings;
}

let browser;
const allFindings = [];
try {
  const pairUrl = await waitForServer();
  browser = await pw.chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
  });
  const page = await ctx.newPage();
  await page.goto(pairUrl);
  await page.waitForSelector("#app");
  await page.waitForSelector(".tabbar");

  const websiteBotId = await page.evaluate(async () => {
    const r = await fetch("/api/state");
    const data = await r.json();
    const bot = (data.bots ?? []).find((b) => b.path === "Projects/Website Relaunch");
    if (!bot) throw new Error("Website Relaunch agent not found");
    return bot.id;
  });

  // 1. Home
  await page.goto(`${baseUrl}/#/today`);
  await page.locator(".tabbar button", { hasText: "Home" }).click();
  await page.waitForSelector(".today h1.home-title");
  await page.waitForFunction(() => {
    const t = document.querySelector(".today h1.home-title")?.textContent?.trim();
    return Boolean(t && t !== "Catching up…");
  });
  await page.locator(".home-needs .home-needs-link").waitFor();
  await page.locator(".home-needs .req-row.question button.req-copy").first().waitFor();
  allFindings.push(...await auditScreen(page, "Home"));

  // 2. Team tab (with "All", "Needs you" and group filter chips)
  await page.locator(".tabbar button", { hasText: "Team" }).click();
  await page.waitForSelector(".tree-pane .grp-filter .chip");
  await page.waitForSelector(".tree-pane .agent-row");
  allFindings.push(...await auditScreen(page, "Team"));

  // 2b & 2c. New sheet in both normal and compact (< 360 px room) forms
  await page.locator(".tabbar button.tab-new").click();
  await page.waitForSelector(".new-sheet .new-to-opt");
  await page.waitForSelector(".new-sheet .new-actions .btn");
  await page.waitForTimeout(550);
  allFindings.push(...await auditScreen(page, "New sheet", ".new-sheet"));

  await page.evaluate(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    Object.defineProperty(vv, "height", { configurable: true, get: () => 300 });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
    vv.dispatchEvent(new Event("resize"));
  });
  await page.waitForSelector(".new-sheet.is-compact");
  await page.waitForTimeout(80);
  allFindings.push(...await auditScreen(page, "New sheet (compact)", ".new-sheet"));
  await page.evaluate(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    delete vv.height;
    delete vv.offsetTop;
    vv.dispatchEvent(new Event("resize"));
  });
  await page.keyboard.press("Escape");
  await page.waitForSelector(".new-sheet", { state: "detached" });

  // 2d & 2e. New sheet with div.new-unsent row in full and compact forms (L5a-fix-2 point 1).
  {
    const heldFails = [];
    const failRoute = async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await new Promise((resolve) => {
        heldFails.push(() => {
          route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "Simulated send failure" }),
          }).then(resolve, resolve);
        });
      });
    };
    await page.route(/\/api\/bots\/[^/]+\/messages$/, failRoute);
    try {
      await page.locator(".tabbar button.tab-new").click();
      await page.waitForSelector(".new-sheet .new-sheet-input");
      await page.fill(".new-sheet-input", "Failed unsent message");
      await page.locator(".new-save-btn").click();
      await page.waitForSelector(".new-sheet", { state: "detached" });

      await page.locator(".tabbar button.tab-new").click();
      await page.waitForSelector(".new-sheet .new-sheet-input");
      await page.fill(".new-sheet-input", "Draft while unsent row shows");
      heldFails.shift()?.();
      await page.waitForSelector(".new-sheet .new-unsent .new-unsent-btn", { timeout: 5000 });
      await page.waitForTimeout(120);
      allFindings.push(...await auditScreen(page, "New sheet (with unsent row)", ".new-sheet"));

      await page.evaluate(() => {
        const vv = window.visualViewport;
        if (!vv) return;
        Object.defineProperty(vv, "height", { configurable: true, get: () => 300 });
        Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
        vv.dispatchEvent(new Event("resize"));
      });
      await page.waitForSelector(".new-sheet.is-compact .new-unsent .new-unsent-btn");
      await page.waitForTimeout(80);
      allFindings.push(...await auditScreen(page, "New sheet (compact, with unsent row)", ".new-sheet"));

      await page.evaluate(() => {
        const vv = window.visualViewport;
        if (!vv) return;
        delete vv.height;
        delete vv.offsetTop;
        vv.dispatchEvent(new Event("resize"));
      });
      await page.locator(".new-unsent .new-unsent-btn").click();
      await page.waitForSelector(".new-sheet .new-unsent", { state: "detached" });
      await page.fill(".new-sheet-input", "");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".new-sheet", { state: "detached" });
    } finally {
      while (heldFails.length) heldFails.shift()();
      await page.unroute(/\/api\/bots\/[^/]+\/messages$/, failRoute);
    }
  }

  // 3. Files tab
  await page.locator(".tabbar button", { hasText: "Files" }).click();
  await page.waitForSelector(".tree-pane .tree-row");
  allFindings.push(...await auditScreen(page, "Files"));

  // 4. Page
  await page.goto(`${baseUrl}/${PAGE_HASH}`);
  await page.waitForFunction(() => document.querySelector(".page-title")?.textContent === "Launch plan");
  await page.waitForSelector(".page-body .md-block");
  await page.waitForSelector(".dock .comment-btn");
  allFindings.push(...await auditScreen(page, "Page"));

  // 5. Page in marking state
  await page.locator(".dock .comment-btn").click();
  await page.waitForSelector(".dock.is-active");
  allFindings.push(...await auditScreen(page, "Page (marking)"));
  await page.locator(".dock [aria-label='Stop commenting']").click();
  await page.waitForSelector(".dock:not(.is-active)");

  // 6. Chat (plus hit-tested phone chat suite across rest, chips, keyboard, request, comments, trail, screen)
  await page.evaluate(() => { for (const t of document.querySelectorAll(".toast")) t.remove(); });
  await page.locator(".dock .field").click();
  await page.waitForSelector(".bot-pane .thread");
  await page.waitForSelector(".composer textarea");
  allFindings.push(...await auditScreen(page, "Chat"));
  await page.locator(".bot-head [aria-label='Close chat']").click();
  await page.waitForFunction(() => document.querySelector("#app")?.dataset.screen === "page");
  allFindings.push(...await auditPhoneChatSuite(page, "Phone 393x852", 360));

  // 7. Agent settings
  await page.goto(`${baseUrl}/#/bot/${encodeURIComponent(websiteBotId)}`);
  await page.waitForSelector(".bot-settings #bot-setup");
  await page.waitForSelector(".bot-settings #bot-memory");
  allFindings.push(...await auditScreen(page, "Agent settings"));

  // 8. Settings
  await page.goto(`${baseUrl}/#/settings`);
  await page.waitForSelector(".settings h1");
  await page.waitForSelector(".settings .device");
  allFindings.push(...await auditScreen(page, "Settings"));

  // 9. Search screen (fullscreen palette overlays the app on phone)
  await page.goto(`${baseUrl}/#/today`);
  await page.waitForSelector(".tabbar");
  await page.locator(".tabbar button", { hasText: "Search" }).click();
  await page.waitForSelector(".palette .cb-input");
  allFindings.push(...await auditScreen(page, "Search", ".palette"));
  await page.keyboard.press("Escape");
  await page.waitForSelector(".palette", { state: "detached" });

  // 10 & 11. The two demo spaces (shell chrome plus buttons and list rows inside the frame)
  for (const [label, hash, heading] of [
    ["Space (Website Relaunch)", SPACE_PROJECT_HASH, "Relaunch on March 14"],
    ["Space (Finances)", SPACE_AREA_HASH, "November finances"],
  ]) {
    await page.goto(`${baseUrl}/${hash}`);
    await page.waitForSelector(".app-view .app-frame");
    await page.waitForSelector("header.page-head .level-row .level-seg");
    const fl = page.frameLocator(".app-frame");
    await fl.locator(".pk-title", { hasText: heading }).waitFor({ timeout: 10000 });
    await fl.locator("[data-card]").first().waitFor({ timeout: 10000 });
    allFindings.push(...await auditScreen(page, label));
    const frame = page.frames().find((f) => f.url().includes("/apps/"));
    if (frame) {
      const innerFindings = await frame.evaluate((screen) => {
        const QUERY = 'button, a[href], input, select, textarea, [role="button"], .pk-li';
        const findings = [];
        function effectiveBox(el) {
          const rect = el.getBoundingClientRect();
          if (el.dataset.tap !== "extended") return { width: rect.width, height: rect.height };
          let left = rect.left;
          let right = rect.right;
          let top = rect.top;
          let bottom = rect.bottom;
          const elCs = getComputedStyle(el);
          if (elCs.position !== "static") {
            const cbLeft = rect.left + (parseFloat(elCs.borderLeftWidth) || 0);
            const cbRight = rect.right - (parseFloat(elCs.borderRightWidth) || 0);
            const cbTop = rect.top + (parseFloat(elCs.borderTopWidth) || 0);
            const cbBottom = rect.bottom - (parseFloat(elCs.borderBottomWidth) || 0);
            const px = (v) => (v && v !== "auto" && v.endsWith("px") ? parseFloat(v) : null);
            for (const pseudo of ["::before", "::after"]) {
              const ps = getComputedStyle(el, pseudo);
              if (!ps || !ps.content || ps.content === "none" || ps.content === "normal") continue;
              if (ps.display === "none" || ps.visibility === "hidden" || ps.pointerEvents === "none") continue;
              if (ps.position !== "absolute") continue;
              const t = px(ps.top);
              const r = px(ps.right);
              const b = px(ps.bottom);
              const l = px(ps.left);
              const w = px(ps.width);
              const h = px(ps.height);
              let pLeft = null;
              let pRight = null;
              if (l !== null && r !== null) {
                pLeft = cbLeft + l;
                pRight = cbRight - r;
              } else if (l !== null && w !== null) {
                pLeft = cbLeft + l;
                pRight = pLeft + w;
              } else if (r !== null && w !== null) {
                pRight = cbRight - r;
                pLeft = pRight - w;
              } else if (w !== null) {
                const cx = (cbLeft + cbRight) / 2;
                pLeft = cx - w / 2;
                pRight = cx + w / 2;
              }
              let pTop = null;
              let pBottom = null;
              if (t !== null && b !== null) {
                pTop = cbTop + t;
                pBottom = cbBottom - b;
              } else if (t !== null && h !== null) {
                pTop = cbTop + t;
                pBottom = pTop + h;
              } else if (b !== null && h !== null) {
                pBottom = cbBottom - b;
                pTop = pBottom - h;
              } else if (h !== null) {
                const cy = (cbTop + cbBottom) / 2;
                pTop = cy - h / 2;
                pBottom = cy + h / 2;
              }
              if (pLeft !== null && pRight !== null && pRight > pLeft) {
                left = Math.min(left, pLeft);
                right = Math.max(right, pRight);
              }
              if (pTop !== null && pBottom !== null && pBottom > pTop) {
                top = Math.min(top, pTop);
                bottom = Math.max(bottom, pBottom);
              }
            }
          }
          return { width: right - left, height: bottom - top };
        }
        for (const el of document.querySelectorAll(QUERY)) {
          if (!(el instanceof HTMLElement)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          let visible = true;
          for (let cur = el; cur; cur = cur.parentElement) {
            const cs = getComputedStyle(cur);
            if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0 || cs.pointerEvents === "none") {
              visible = false;
              break;
            }
          }
          if (!visible) continue;
          const box = effectiveBox(el);
          if (box.width < 43.95 || box.height < 43.95) {
            const cls = [...el.classList].slice(0, 2).join(".");
            const text = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
            findings.push({
              screen,
              selector: `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}${text ? ` ["${text}"]` : ""}`,
              width: Math.round(box.width * 10) / 10,
              height: Math.round(box.height * 10) / 10,
            });
          }
        }
        return findings;
      }, label);
      allFindings.push(...innerFindings);
    }
  }

  // 12, 13 & 14. Deleted page address, Recently deleted list, and row More menu (ADR 0024)
  {
    const delPath = "Projects/Website Relaunch/Launch plan.md";
    const delStatus = await page.evaluate(async (p) => {
      const r = await fetch("/api/files/delete", {
        method: "POST",
        headers: { "content-type": "application/json", "x-peers": "1" },
        body: JSON.stringify({ path: p }),
      });
      return r.status;
    }, delPath);
    if (delStatus !== 200) throw new Error(`delete for tap-targets failed (${delStatus})`);

    await page.goto(`${baseUrl}/${PAGE_HASH}`);
    await page.waitForSelector(".deleted-page-card .deleted-page-actions button");
    allFindings.push(...await auditScreen(page, "Deleted page"));

    await page.goto(`${baseUrl}/#/today`);
    await page.waitForSelector(".tabbar");
    await page.locator(".tabbar button", { hasText: "Files" }).click();
    await page.waitForSelector(".recently-deleted-row");
    allFindings.push(...await auditScreen(page, "Files (with Recently deleted)"));

    await page.locator(".recently-deleted-row").click();
    await page.waitForSelector(".deleted-menu .deleted-row");
    allFindings.push(...await auditScreen(page, "Recently deleted", ".deleted-menu"));

    await page.locator(".deleted-menu .deleted-row-more").first().click();
    await page.waitForSelector(".deleted-row-menu button");
    allFindings.push(...await auditScreen(page, "Recently deleted (row menu)", ".deleted-row-menu"));

    // The tablet screens below open this page again: bring it back.
    const backStatus = await page.evaluate(async (p) => {
      const list = await (await fetch("/api/file/deleted", { headers: { "x-peers": "1" } })).json();
      const row = (list.pages ?? []).find((x) => x.path === p);
      if (!row) return -1;
      const r = await fetch("/api/file/restore", {
        method: "POST",
        headers: { "content-type": "application/json", "x-peers": "1" },
        body: JSON.stringify({ path: p, n: row.last_n }),
      });
      return r.status;
    }, delPath);
    if (backStatus !== 200) throw new Error(`restore for tap-targets failed (${backStatus})`);
    await page.keyboard.press("Escape").catch(() => {});
  }

  const phoneCookies = await ctx.cookies();
  await ctx.close();

  // 15. Duo sideways cover in Safari (594x406): New sheet with keyboard up (~200 px room, L5a-fix-1 point 3).
  {
    const sideCtx = await browser.newContext({
      viewport: { width: 594, height: 406 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: "light",
    });
    await sideCtx.addCookies(phoneCookies);
    const sidePage = await sideCtx.newPage();
    await sidePage.goto(`${baseUrl}/#/today`);
    await sidePage.waitForSelector('#app[data-duo-mode="closed-landscape"][data-duo-rail="none"]');
    await sidePage.waitForSelector(".tabbar button.tab-new");
    await sidePage.locator(".tabbar button.tab-new").click();
    await sidePage.waitForSelector(".new-sheet .new-actions .btn");
    await sidePage.waitForTimeout(550);
    await sidePage.evaluate(async () => {
      const vv = window.visualViewport;
      if (!vv) return;
      Object.defineProperty(vv, "height", { configurable: true, get: () => 200 });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 0 });
      vv.dispatchEvent(new Event("resize"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    await sidePage.waitForSelector(".new-sheet.is-compact");
    await sidePage.waitForTimeout(80);
    const sideRoomOk = await sidePage.evaluate(() => {
      const sh = document.querySelector(".new-sheet")?.getBoundingClientRect();
      const btns = [...document.querySelectorAll(".new-actions .btn")].map((b) => b.getBoundingClientRect());
      return Boolean(
        sh && sh.top >= 23.5 && sh.bottom <= 200.5
        && btns.length === 2 && btns.every((b) => b.top >= sh.top - 0.5 && b.bottom <= 200.5 && b.height >= 43.95),
      );
    });
    if (!sideRoomOk) {
      allFindings.push({ screen: "New sheet (Safari sideways, keyboard)", selector: ".new-sheet / .new-actions", width: 0, height: 0 });
    }
    allFindings.push(...await auditScreen(sidePage, "New sheet (Safari sideways, keyboard)", ".new-sheet"));
    await sidePage.keyboard.press("Escape");
    await sidePage.waitForSelector(".new-sheet", { state: "detached" });
    await sidePage.evaluate(() => {
      const vv = window.visualViewport;
      if (!vv) return;
      delete vv.height;
      delete vv.offsetTop;
      vv.dispatchEvent(new Event("resize"));
    });
    allFindings.push(...await auditPhoneChatSuite(sidePage, "Duo cover Safari sideways 594x406", 220));
    await sideCtx.close();
  }

  // 15b. Duo upright cover in Safari (382x618): hit-tested phone chat suite (L5c).
  {
    const upCtx = await browser.newContext({
      viewport: { width: 382, height: 618 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: "light",
    });
    await upCtx.addCookies(phoneCookies);
    const upPage = await upCtx.newPage();
    await upPage.goto(`${baseUrl}/#/today`);
    await upPage.waitForSelector('#app[data-duo-mode="closed-portrait"][data-duo-rail="none"]');
    allFindings.push(...await auditPhoneChatSuite(upPage, "Duo cover Safari upright 382x618", 300));
    await upCtx.close();
  }

  // Wide iPhone Duo touch postures (951x620): open-horizontal and folded-book
  // Open Areas/Finances (held in "replied") so run-line and expanded run-step-link are audited.
  for (const duo of [
    {
      name: "Duo open-horizontal",
      expectedMode: "open-horizontal",
      segments: null,
    },
    {
      name: "Duo folded-book",
      expectedMode: "folded-book",
      segments: {
        posture: "folded",
        segments: [
          { left: 0, top: 0, width: 464, height: 620 },
          { left: 487, top: 0, width: 464, height: 620 },
        ],
      },
    },
  ]) {
    const duoCtx = await browser.newContext({
      viewport: { width: 951, height: 620 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      colorScheme: "light",
    });
    if (duo.segments) {
      await duoCtx.addInitScript(({ segments, posture }) => {
        try {
          Object.defineProperty(window, "viewport", { configurable: true, value: { segments } });
          Object.defineProperty(navigator, "devicePosture", {
            configurable: true,
            value: { type: posture, addEventListener() {}, removeEventListener() {} },
          });
        } catch { /* ignore */ }
      }, duo.segments);
    }
    await duoCtx.addCookies(phoneCookies);
    const duoPage = await duoCtx.newPage();
    await duoPage.goto(`${baseUrl}/${FINANCES_PAGE_HASH}`);
    await duoPage.waitForSelector(`#app[data-duo-mode="${duo.expectedMode}"]`);
    const runLine = duoPage.locator(".bot-pane button.run-line").last();
    await runLine.waitFor({ timeout: 10000 });
    await runLine.click();
    await duoPage.locator(".bot-pane ol.run-steps button.run-step-link").first().waitFor({ timeout: 10000 });
    allFindings.push(...await auditScreen(duoPage, duo.name, ".bot-pane .run-block"));
    await duoCtx.close();
  }

  // Tablet (ordinary mode, coarse pointer): 820x1180 and 1180x820,
  // stale space, note with notes waiting, sources list, and Expense log app,
  // with team panel closed and open (16 screens, real >= 44x44 boxes, no overlaps).
  appendFileSync(join(vault, "Areas/Finances/Budget 2026.md"), "\n- tap target stale check\n");
  const tabletCtx = await browser.newContext({
    viewport: { width: 820, height: 1180 },
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: true,
    colorScheme: "light",
  });
  await tabletCtx.addCookies(phoneCookies);
  const tpage = await tabletCtx.newPage();
  await tpage.goto(`${baseUrl}/#/today`);
  await tpage.waitForSelector("#app");
  await tpage.evaluate(async () => {
    for (let i = 1; i <= 3; i++) {
      await fetch("/api/annotations", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Peers": "1" },
        body: JSON.stringify({
          path: "Projects/Website Relaunch/Launch plan.md",
          client_key: `tap-tablet-draft-${Date.now()}-${i}`,
          tool: "select",
          anchor: { lines: [1, 1], quote: { exact: "Launch" } },
          instruction: `Tablet tap note ${i}`,
        }),
      });
    }
    await fetch("/api/apps/grant", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({ root: "Areas/Finances/Expense log", network: [], server: true }),
    });
    await fetch("/api/apps/server/restart", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: JSON.stringify({ root: "Areas/Finances/Expense log" }),
    });
  });

  const tabletViews = [
    ["stale space", SPACE_AREA_HASH, ".space-state.stale"],
    ["note with drafts", PAGE_HASH, ".tool-pill .send"],
    ["sources", `#/sources/${encodeURIComponent(websiteBotId)}`, ".sources-view"],
    ["app (Expense log)", "#/p/Areas/Finances/Expense%20log/index.html", ".app-chip.server.running"],
  ];
  const minByControl = new Map();
  let tabletScreens = 0;

  for (const [vw, vh] of [[820, 1180], [1180, 820]]) {
    await tpage.setViewportSize({ width: vw, height: vh });
    for (const [viewLabel, hash, waitSel] of tabletViews) {
      await tpage.evaluate(() => {
        localStorage.setItem("peers.treeMode", "floating");
        localStorage.setItem("peers.companionPinned", "0");
      });
      await tpage.goto(`${baseUrl}/${hash}`);
      await tpage.reload();
      await tpage.waitForSelector(waitSel, { state: "attached", timeout: 15000 });
      if (await tpage.evaluate(() => document.getElementById("app").classList.contains("companion-open"))) {
        await tpage.locator(".bot-pane .companion-close-btn:visible").first().click();
        await tpage.waitForSelector("#app:not(.companion-open)");
      }

      for (const panelOpen of [false, true]) {
        const curPinned = await tpage.evaluate(() => document.getElementById("app").classList.contains("panel-pinned"));
        if (panelOpen && !curPinned) {
          const curPeek = await tpage.evaluate(() => document.getElementById("app").classList.contains("panel-peek"));
          if (!curPeek) {
            await tpage.locator(".app-rail .ar-toggle").click();
            await tpage.waitForSelector("#app.panel-peek");
          }
          await tpage.locator(".tree-pane .tree-pin-btn").click();
          await tpage.waitForSelector("#app.panel-pinned");
        } else if (!panelOpen && curPinned) {
          await tpage.locator(".tree-pane .tree-pin-btn").click();
          await tpage.waitForSelector("#app:not(.panel-pinned)");
        }
        await settled(tpage);
        await tpage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const screenName = `Tablet ${vw}x${vh} ${viewLabel} (panel ${panelOpen ? "open" : "closed"})`;
        const marking = viewLabel === "note with drafts";
        const mark = tpage.locator("header.page-head .note-comment");
        if (marking) {
          await mark.click();
          const tools = tpage.locator("header.page-head .page-head-row .tool-seg > button.tool:visible");
          assert.equal(await tools.count(), 4, `${screenName} offers four tools in the header row`);
          await settled(tpage);
        }
        tabletScreens++;

        const audit = await tpage.evaluate((screen) => {
          const coarse = matchMedia("(pointer: coarse)").matches;
          const duoMode = document.documentElement.dataset.duoMode;
          const head = document.querySelector("header.page-head");
          const findings = [];
          const boxes = [];
          if (!coarse) findings.push({ screen, selector: "media (pointer: coarse)", width: 0, height: 0 });
          if (duoMode !== "none") findings.push({ screen, selector: `duoMode=${duoMode}`, width: 0, height: 0 });
          if (!head) {
            findings.push({ screen, selector: "header.page-head missing", width: 0, height: 0 });
            return { findings, boxes };
          }
          const QUERY = 'button, a[href], input, select, textarea, [role="tab"], [role="radio"], [role="menuitem"]';
          const visible = [];
          for (const el of head.querySelectorAll(QUERY)) {
            if (!(el instanceof HTMLElement)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            let okVis = true;
            for (let cur = el; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
              const cs = getComputedStyle(cur);
              if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0 || cs.pointerEvents === "none") {
                okVis = false;
                break;
              }
            }
            if (!okVis) continue;
            const kind = el.matches(".crumbs-path a") ? "crumb-link"
              : el.matches("a.page-agent") ? "page-agent"
              : el.matches(".level-seg button") ? "level-seg"
              : el.matches(".space-state") ? "space-state"
              : el.matches(".space-ver-btn") ? "space-ver"
              : el.matches(".comment-btn") ? "space-comment"
              : el.matches("button.app-chip") ? "app-server-chip"
              : el.matches(".app-actions button") ? "app-action"
              : el.matches(".tool-pill .send") ? "send"
              : el.matches(".tool-pill .discard") ? "discard"
              : el.matches(".tool-pill .tool") ? "tool"
              : el.matches('.page-actions > [aria-label="More"]') ? "more"
              : el.className || el.tagName.toLowerCase();
            const label = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
            const w = Math.round(r.width * 10) / 10;
            const h = Math.round(r.height * 10) / 10;
            visible.push({ kind, label, r, w, h });
            boxes.push({ kind, w, h });
            if (r.width < 43.95 || r.height < 43.95) {
              findings.push({ screen, selector: `${kind} ["${label}"]`, width: w, height: h });
            }
          }
          for (let i = 0; i < visible.length; i++) {
            for (let j = i + 1; j < visible.length; j++) {
              const a = visible[i].r;
              const b = visible[j].r;
              if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
                findings.push({
                  screen,
                  selector: `overlap ${visible[i].kind}["${visible[i].label}"] vs ${visible[j].kind}["${visible[j].label}"]`,
                  width: Math.round((Math.min(a.right, b.right) - Math.max(a.left, b.left)) * 10) / 10,
                  height: Math.round((Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) * 10) / 10,
                });
              }
            }
          }
          return { findings, boxes };
        }, screenName);

        allFindings.push(...audit.findings);
        for (const b of audit.boxes) {
          const prev = minByControl.get(b.kind);
          if (!prev || b.w < prev.w || b.h < prev.h) {
            minByControl.set(b.kind, {
              w: prev ? Math.min(prev.w, b.w) : b.w,
              h: prev ? Math.min(prev.h, b.h) : b.h,
            });
          }
        }
        if (marking) await mark.click();
      }
    }
  }
  await tabletCtx.close();

  // Real hit-test audit (LAYOUT.md C13.2): walks horizontal and vertical lines through each control's
  // centre with elementFromPoint so anything covering a button (another row, a neighbour, the page,
  // or the character picture) reduces its measured target. Also delivers real touch taps at each end.
  async function auditHitTargets(page, screenName, rootSelector, opts = {}) {
    const minW = opts.minW ?? 43.95;
    const minH = opts.minH ?? 43.95;
    const verifyEndTaps = opts.verifyEndTaps ?? false;
    const skipOffScroll = opts.skipOffScroll ?? false;
    const maxOverhangB = opts.maxOverhangB ?? null;
    const minProbes = opts.minProbes ?? 0;
    await settled(page);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const result = await page.evaluate(({ screen, rootSel, minW, minH, skipOffScroll, maxOverhangB, only }) => {
      const scopes = [...document.querySelectorAll(rootSel)];
      if (!scopes.length) return { findings: [], probes: [] };
      const QUERY = 'button, a[href], input, select, textarea, [role="tab"], [role="radio"], [role="menuitem"]';
      const seen = new Set();
      const findings = [];
      const probes = [];

      function selectorFor(el) {
        const parts = [];
        let cur = el;
        for (let depth = 0; cur && cur !== document.body && depth < 3; depth++, cur = cur.parentElement) {
          let s = cur.tagName.toLowerCase();
          if (cur.id) s += `#${cur.id}`;
          const cls = [...cur.classList].filter((c) => c && c !== "active" && c !== "selected").slice(0, 2);
          if (cls.length) s += `.${cls.join(".")}`;
          parts.unshift(s);
        }
        const label = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 28);
        return label ? `${parts.join(" > ")} ["${label}"]` : parts.join(" > ");
      }

      function isVisible(el, checkPointer = true) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0.5 || rect.height <= 0.5) return false;
        if (checkPointer && getComputedStyle(el).pointerEvents === "none") return false;
        for (let cur = el; cur && cur instanceof HTMLElement; cur = cur.parentElement) {
          const cs = getComputedStyle(cur);
          if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) {
            return false;
          }
        }
        return true;
      }

      let probeIdx = 0;
      for (const scope of scopes) {
        if (!isVisible(scope, false)) continue;
        const scR = scope.getBoundingClientRect();
        for (const el of scope.querySelectorAll(QUERY)) {
          if (!(el instanceof HTMLElement) || seen.has(el)) continue;
          seen.add(el);
          if (only && !el.matches(only)) continue;
          if (el.matches(".md a")) continue;
          if (!isVisible(el, true)) continue;
          const r = el.getBoundingClientRect();
          const clipBox = (skipOffScroll && el.closest(".duo-deck-scroll")) ? el.closest(".duo-deck-scroll").getBoundingClientRect() : scR;
          if (skipOffScroll && (r.left < clipBox.left - 0.5 || r.right > clipBox.right + 0.5)) continue;
          if (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= 0 || r.top >= window.innerHeight) {
            findings.push({ screen, selector: `${selectorFor(el)} (off-screen)`, width: 0, height: 0 });
            continue;
          }
          const cx = (r.left + r.right) / 2;
          const cy = (r.top + r.bottom) / 2;
          const own = (x, y) => {
            if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return false;
            const t = document.elementFromPoint(x, y);
            return Boolean(t && (t === el || el.contains(t)));
          };
          if (!own(cx, cy)) {
            const blocker = document.elementFromPoint(cx, cy);
            const by = blocker ? `${blocker.tagName.toLowerCase()}.${blocker.className}` : "null";
            findings.push({ screen, selector: `${selectorFor(el)} (blocked by ${by})`, width: 0, height: 0 });
            continue;
          }
          let l = cx;
          let rr = cx;
          let t = cy;
          let b = cy;
          while (l - 0.5 >= 0 && own(l - 0.5, cy)) l -= 0.5;
          while (rr + 0.5 < window.innerWidth && own(rr + 0.5, cy)) rr += 0.5;
          while (t - 0.5 >= 0 && own(cx, t - 0.5)) t -= 0.5;
          while (b + 0.5 < window.innerHeight && own(cx, b + 0.5)) b += 0.5;
          const hitW = Math.round((rr - l + 0.5) * 10) / 10;
          const hitH = Math.round((b - t + 0.5) * 10) / 10;
          const overhangB = Math.round(((b + 0.5) - scR.bottom) * 10) / 10;
          const levelRowEl = el.closest(".level-row");
          const reachesUp = levelRowEl ? Math.round((levelRowEl.getBoundingClientRect().top - t) * 10) / 10 : 0;
          if (hitW < minW || hitH < minH) {
            findings.push({ screen, selector: `${selectorFor(el)} (hit-test)`, width: hitW, height: hitH });
          } else if (maxOverhangB !== null && overhangB > maxOverhangB) {
            findings.push({ screen, selector: `${selectorFor(el)} (hit overhang ${overhangB}pt > ${maxOverhangB}pt)`, width: hitW, height: hitH });
          } else if (reachesUp > 0.5) {
            findings.push({ screen, selector: `${selectorFor(el)} (reaches ${reachesUp}pt up into title row)`, width: hitW, height: hitH });
          } else {
            const id = `tap-probe-${probeIdx++}`;
            el.dataset.tapProbeId = id;
            probes.push({
              id,
              selector: selectorFor(el),
              cx,
              cy,
              l,
              rr,
              t,
              b,
              hitW,
              hitH,
            });
          }
        }
      }
      return { findings, probes };
    }, { screen: screenName, rootSel: rootSelector, minW, minH, skipOffScroll, maxOverhangB, only: opts.only ?? null });

    const findings = [...result.findings];
    if (minProbes > 0 && result.probes.length + findings.length < minProbes) {
      findings.push({
        screen: screenName,
        selector: `${rootSelector} (expected >= ${minProbes} visible targets, hit-tested ${result.probes.length})`,
        width: 0,
        height: 0,
      });
    }
    if (verifyEndTaps && result.probes.length > 0) {
      await page.evaluate(() => {
        window.__tapSpyHit = null;
        window.__tapSpyHandler = (e) => {
          window.__tapSpyHit = e.target;
          e.preventDefault();
          e.stopImmediatePropagation();
        };
        window.addEventListener("click", window.__tapSpyHandler, true);
      });
      try {
        for (const p of result.probes) {
          const cx = Math.round(p.cx);
          const cy = Math.round(p.cy);
          const pts = [
            ["left", Math.min(cx, Math.floor(p.l) + 1), cy],
            ["right", Math.max(cx, Math.floor(p.rr)), cy],
            ["top", cx, Math.min(cy, Math.max(1, Math.floor(p.t) + 1))],
            ["bottom", cx, Math.max(cy, Math.floor(p.b))],
          ];
          for (const [edge, x, y] of pts) {
            await page.evaluate(() => { window.__tapSpyHit = null; });
            await page.touchscreen.tap(x, y);
            const reached = await page.evaluate((id) => {
              const el = document.querySelector(`[data-tap-probe-id="${id}"]`);
              const hit = window.__tapSpyHit;
              return Boolean(el && hit && (hit === el || el.contains(hit)));
            }, p.id);
            if (!reached) {
              findings.push({
                screen: screenName,
                selector: `${p.selector} (${edge} end tap at ${Math.round(x * 10) / 10},${Math.round(y * 10) / 10} missed)`,
                width: p.hitW,
                height: p.hitH,
              });
            }
          }
        }
      } finally {
        await page.evaluate(() => {
          if (window.__tapSpyHandler) {
            window.removeEventListener("click", window.__tapSpyHandler, true);
            delete window.__tapSpyHandler;
          }
          delete window.__tapSpyHit;
          for (const el of document.querySelectorAll("[data-tap-probe-id]")) {
            delete el.dataset.tapProbeId;
          }
        });
      }
    } else if (result.probes.length > 0) {
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("[data-tap-probe-id]")) {
          delete el.dataset.tapProbeId;
        }
      });
    }
    return findings;
  }

  // iPhone Duo page headers, deck bar, cover column, and docks across every Duo position (LAYOUT.md C13),
  // verified by real hit-testing in both Chromium and WebKit.
  const duoPositions = [
    {
      name: "Duo closed-portrait (PWA 466x678)",
      mode: "closed-portrait",
      viewport: { width: 466, height: 678 },
      init: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: true, angle: 0 },
    },
    {
      name: "Duo closed-portrait (Safari col 466x678)",
      mode: "closed-portrait",
      viewport: { width: 466, height: 678 },
      init: { safe: { top: 0, right: 84, bottom: 34, left: 0 }, standalone: false, angle: 0 },
    },
    {
      name: "Duo closed-landscape (PWA 678x466)",
      mode: "closed-landscape",
      viewport: { width: 678, height: 466 },
      init: { safe: { top: 0, right: 84, bottom: 21, left: 0 }, standalone: true, angle: 90 },
    },
    {
      name: "Duo closed-landscape (Safari 594x406)",
      mode: "closed-landscape",
      viewport: { width: 594, height: 406 },
      init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 90 },
    },
    {
      name: "Duo closed-landscape (Safari 538x406)",
      mode: "closed-landscape",
      viewport: { width: 538, height: 406 },
      init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 90 },
    },
    {
      name: "Duo open-vertical (669x867)",
      mode: "open-vertical",
      viewport: { width: 669, height: 867 },
      init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 0 },
    },
    {
      name: "Duo open-horizontal (951x620)",
      mode: "open-horizontal",
      viewport: { width: 951, height: 620 },
      init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 90 },
    },
    {
      name: "Duo folded-book (951x620)",
      mode: "folded-book",
      viewport: { width: 951, height: 620 },
      init: {
        safe: { top: 0, right: 0, bottom: 21, left: 0 },
        standalone: false,
        angle: 90,
        segments: [
          { left: 0, top: 0, width: 464, height: 620 },
          { left: 487, top: 0, width: 464, height: 620 },
        ],
      },
    },
    {
      name: "Duo folded-l (669x867)",
      mode: "folded-l",
      viewport: { width: 669, height: 867 },
      init: {
        safe: { top: 0, right: 0, bottom: 21, left: 0 },
        standalone: false,
        angle: 0,
        segments: [
          { left: 0, top: 0, width: 669, height: 424 },
          { left: 0, top: 444, width: 669, height: 423 },
        ],
      },
    },
  ];
  async function auditCommentSheet(page, label) {
    await page.frameLocator(".app-frame").locator("[data-card='timeline']").click();
    const sheet = page.locator(".comment-pop");
    const input = sheet.locator("textarea");
    await input.fill("Target audit");
    const opts = { minProbes: 1 };
    allFindings.push(...await auditHitTargets(page, label, ".comment-pop", { ...opts, only: "textarea, .actions button", minProbes: 3 }));
    const chips = sheet.locator(".chip");
    for (let i = 0; i < await chips.count(); i++) {
      const chip = chips.nth(i);
      await chip.scrollIntoViewIfNeeded();
      allFindings.push(...await auditHitTargets(page, label, ".comment-pop", { ...opts, only: `.chip:nth-child(${i + 1})` }));
    }
    await input.fill("");
    await input.press("Escape");
    await sheet.waitFor({ state: "detached" });
  }
  let duoHeaderScreens = 0;
  let l5bHitScreens = 0;

  // Seed up to 123 drafts on Launch plan.md (3 exist from tablet setup) and 2 open space comments
  // on Website Relaunch so Send 50, Comment badge, and "2 open" are hit-tested on phone & Safari covers.
  let finBotId = "";
  {
    const seedCtx = await browser.newContext({ viewport: { width: 393, height: 852 }, serviceWorkers: "block" });
    await seedCtx.addCookies(phoneCookies);
    const seedPage = await seedCtx.newPage();
    await seedPage.goto(`${baseUrl}/#/today`);
    await seedPage.waitForSelector("#app");
    finBotId = await seedPage.evaluate(async () => {
      const st = await (await fetch("/api/state", { headers: { "X-Peers": "1" } })).json();
      const fin = (st.bots ?? []).find((b) => b.name === "Finances");
      for (let i = 4; i <= 123; i++) {
        await fetch("/api/annotations", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Peers": "1" },
          body: JSON.stringify({
            path: "Projects/Website Relaunch/Launch plan.md",
            client_key: `tap-l5b-draft-${Date.now()}-${i}`,
            tool: "select",
            anchor: { lines: [1, 1], quote: { exact: "Launch" } },
            instruction: `Phone tap note ${i}`,
          }),
        });
      }
      const commentKeys = [];
      for (let i = 1; i <= 2; i++) {
        const key = `tap-l5b-comment-${Date.now()}-${i}`;
        commentKeys.push(key);
        await fetch("/api/annotations", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Peers": "1" },
          body: JSON.stringify({
            path: "Projects/Website Relaunch/Space/index.html",
            client_key: key,
            tool: "select",
            anchor: {
              card: "timeline",
              label: "Timeline",
              quote: { exact: `nonexistent-quote-tap-${i}` },
            },
            instruction: `Check launch date item ${i}`,
          }),
        });
      }
      await fetch("/api/annotations/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Peers": "1" },
        body: JSON.stringify({
          path: "Projects/Website Relaunch/Space/index.html",
          keys: commentKeys,
          idempotency_key: `tap-l5b-send-${Date.now()}`,
        }),
      });
      return fin?.id ?? "";
    });
    await seedCtx.close();
  }

  const { set: setFinState } = financesFixture(vault, finBotId);

  const webSpacePath = join(vault, "Projects", "Website Relaunch", "Space", "index.html");
  const origWebSpaceHtml = readFileSync(webSpacePath, "utf8");
  const ensureWebFresh = async (apiPage) => {
    const cur = new Date(Date.now() + 2_000);
    // Change content hash slightly so spaceFileMeta uses the new mtime after Launch plan.md's restore.
    writeFileSync(webSpacePath, `${origWebSpaceHtml}\n<!-- tap-fresh ${cur.getTime()} -->\n`);
    utimesSync(webSpacePath, cur, cur);
    await waitForAsync(apiPage, async (id) => {
      const r = await (await fetch(`/api/bots/${encodeURIComponent(id)}/space`, { headers: { "X-Peers": "1" } })).json();
      const c = r.check;
      return Boolean(c && c.ok && (c.cards ?? []).every((x) => !x.stale));
    }, websiteBotId, "the Website Relaunch space API to report fresh cards", 10_000);
  };

  for (const engineName of ["chromium", "webkit"]) {
    const engBrowser = engineName === "chromium" ? browser : await pw.webkit.launch();
    try {
      for (const pos of duoPositions) {
        const dCtx = await engBrowser.newContext({
          viewport: pos.viewport,
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
          colorScheme: "light",
          serviceWorkers: "block",
        });
        await dCtx.addInitScript((env) => {
          try {
            if (env.safe) {
              const orig = window.getComputedStyle;
              window.getComputedStyle = function (el, ...rest) {
                const cs = orig.call(this, el, ...rest);
                if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
                  const s = env.safe;
                  return new Proxy(cs, {
                    get(target, prop) {
                      if (prop === "paddingTop") return `${s.top}px`;
                      if (prop === "paddingRight") return `${s.right}px`;
                      if (prop === "paddingBottom") return `${s.bottom}px`;
                      if (prop === "paddingLeft") return `${s.left}px`;
                      const v = target[prop];
                      return typeof v === "function" ? v.bind(target) : v;
                    },
                  });
                }
                return cs;
              };
            }
            if (env.standalone === true) {
              Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
            }
            if (typeof env.angle === "number") {
              Object.defineProperty(screen, "orientation", {
                configurable: true,
                value: { angle: env.angle, type: "portrait-primary", addEventListener() {}, removeEventListener() {} },
              });
            }
            if (env.segments) {
              Object.defineProperty(window, "viewport", { configurable: true, value: { segments: env.segments } });
              Object.defineProperty(navigator, "devicePosture", {
                configurable: true,
                value: { type: "folded", addEventListener() {}, removeEventListener() {} },
              });
            }
          } catch { /* ignore */ }
        }, pos.init);
        await dCtx.addCookies(phoneCookies);
        const dPage = await dCtx.newPage();
        for (const [viewLabel, hash, waitSel, testTaps] of [
          ["stale space", SPACE_AREA_HASH, pos.mode === "folded-l" ? ".duo-deck-bar .space-state.stale" : "header.page-head .space-state.stale", true],
          ["fresh space", SPACE_PROJECT_HASH, ".app-frame", pos.mode === "closed-portrait"],
          ["note with drafts", PAGE_HASH, ".page-body .md-block", false],
          ["sources", `#/sources/${encodeURIComponent(websiteBotId)}`, ".sources-view", false],
        ]) {
          await dPage.goto(`${baseUrl}/${hash}`);
          await dPage.waitForSelector(`#app[data-duo-mode="${pos.mode}"]`);
          await dPage.waitForSelector(waitSel, { timeout: 15000 });
          if (viewLabel === "stale space" || viewLabel === "fresh space") {
            await dPage.waitForSelector(".app-view[data-space-cards]", { timeout: 15000 });
          }
          await dPage.waitForSelector(".level-seg", { timeout: 15000 });
          await settled(dPage);
          duoHeaderScreens++;
          const label = `[${engineName}] ${pos.name} ${viewLabel}`;
          allFindings.push(...await auditHitTargets(dPage, label, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: testTaps }));
          const headerMark = dPage.locator("header.page-head .note-comment:visible");
          if (viewLabel === "note with drafts" && await headerMark.count()) {
            await headerMark.click();
            const rowTools = dPage.locator("header.page-head .page-head-row .tool-seg > button.tool:visible");
            assert.deepEqual(await rowTools.evaluateAll((buttons) => buttons.map((el) => el.getAttribute("aria-label"))),
              ["Point", "Pen", "Arrow", "Erase"], `${label} offers four tools in the header row`);
            await settled(dPage);
            allFindings.push(...await auditHitTargets(dPage, `${label} header marking`, "header.page-head",
              { only: ".tool", minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 4 }));
            await headerMark.click();
          }
          if (pos.mode === "folded-l") {
            allFindings.push(...await auditHitTargets(dPage, label, ".duo-deck-bar", { minW: 43.95, minH: 43.95, skipOffScroll: true, verifyEndTaps: testTaps }));
            if (viewLabel === "note with drafts") {
              await dPage.locator(".duo-deck-bar .comment-btn").click();
              await dPage.waitForSelector('.duo-deck-bar button:has-text("Send ")', { timeout: 10000 });
              await settled(dPage);
              allFindings.push(...await auditHitTargets(dPage, `${label} (marking)`, ".duo-deck-bar", { minW: 43.95, minH: 43.95, skipOffScroll: true, verifyEndTaps: true }));
            }
          }
          if (viewLabel === "note with drafts" && pos.mode === "closed-portrait") {
            const rail = dPage.locator(".duo-rail-actions");
            await rail.getByRole("button", { name: /^Send 50 of 123 comments/ }).waitFor();
            allFindings.push(...await auditHitTargets(dPage, `${label} cover Send`, ".duo-rail-actions", {
              only: ".duo-rail-send", minProbes: 1, verifyEndTaps: true,
            }));
            await rail.getByRole("button", { name: "More", exact: true }).click();
            const menu = dPage.locator(".menu");
            await menu.locator(".comment-discard").scrollIntoViewIfNeeded();
            allFindings.push(...await auditHitTargets(dPage, `${label} More`, ".menu", { only: ".comment-discard", minProbes: 1 }));
            const comment = menu.locator(".comment-btn");
            await comment.scrollIntoViewIfNeeded();
            allFindings.push(...await auditHitTargets(dPage, `${label} More`, ".menu", { only: ".comment-btn", minProbes: 1 }));
            await comment.click();
            await rail.getByRole("button", { name: "Discard 123 comments", exact: true }).waitFor();
            allFindings.push(...await auditHitTargets(dPage, `${label} cover commenting`, ".duo-rail-actions", {
              minProbes: 6, verifyEndTaps: true,
            }));
            await rail.getByRole("button", { name: "Stop commenting", exact: true }).click();
          }
          if (pos.name === "Duo closed-landscape (Safari 594x406)") {
            if (viewLabel === "fresh space") {
              await dPage.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 10000 });
              allFindings.push(...await auditHitTargets(dPage, `${label} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 2 }));
              await dPage.locator(".dock .comment-btn").click();
              await dPage.waitForSelector(".dock.is-active .dock-open-comments:not(.hidden)", { timeout: 10000 });
              allFindings.push(...await auditHitTargets(dPage, `${label} (commenting) dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 2 }));
              await dPage.locator('.dock [aria-label="Stop commenting"]').click();
              await dPage.waitForSelector(".dock:not(.is-active)", { timeout: 5000 });
            } else if (viewLabel === "stale space") {
              await dPage.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 10000 });
              allFindings.push(...await auditHitTargets(dPage, `${label} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 2 }));
            } else if (viewLabel === "note with drafts") {
              await dPage.waitForSelector(".dock.is-floating .done:not(.hidden)", { timeout: 10000 });
              allFindings.push(...await auditHitTargets(dPage, `${label} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 3 }));
              await dPage.locator(".dock .comment-btn").click();
              await dPage.waitForSelector(".dock.is-active .done:not(.hidden)", { timeout: 10000 });
              assert.deepEqual(await dPage.locator(".dock .tool-tab:visible").evaluateAll((buttons) =>
                buttons.map((button) => button.getAttribute("aria-label"))), ["Point", "Pen", "Arrow", "Erase"], "Point is the first dock tool");
              allFindings.push(...await auditHitTargets(dPage, `${label} (marking 12) dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 6 }));
              await dPage.locator('header.page-head [aria-label="More"]').click();
              const tools = dPage.getByRole("menuitemcheckbox").filter({ hasText: /^(Point|Pen|Arrow|Erase)$/ });
              assert.deepEqual(await tools.allTextContents(), ["Point", "Pen", "Arrow", "Erase"], "sideways More offers all four tools");
              assert.equal(await tools.first().getAttribute("aria-checked"), "true");
              await dPage.keyboard.press("Escape");
              await dPage.locator('.dock [aria-label="Stop commenting"]').click();
              await dPage.waitForSelector(".dock:not(.is-active)", { timeout: 5000 });
            }
          }
          if (engineName === "chromium") {
            allFindings.push(...await auditScreen(dPage, `${pos.name} ${viewLabel}`, ".tabbar, .dock"));
          }
          if (viewLabel === "fresh space") {
            const toggle = dPage.locator(".page-head .comment-btn:visible, .dock .comment-btn:visible, .duo-deck-bar .comment-btn:visible");
            if (await toggle.count()) await toggle.first().click();
            else {
              await dPage.getByRole("button", { name: "More", exact: true }).filter({ visible: true }).first().click();
              const comment = dPage.locator(".menu .comment-btn");
              await comment.scrollIntoViewIfNeeded();
              allFindings.push(...await auditHitTargets(dPage, `${label} More`, ".menu", { only: ".comment-btn", minProbes: 1 }));
              await comment.click();
            }
            await dPage.frameLocator(".app-frame").locator("html.pk-commenting").waitFor();
            await auditCommentSheet(dPage, `${label} comment sheet`);
          }
        }
        await dCtx.close();
      }

      // L5b phone & Duo upright cover Safari hit-target audit (LAYOUT.md C15.1, C15.2):
      // header + floating dock across fresh, stale, broken space, space while commenting,
      // note with 123 waiting drafts (at rest & marking), sources list, and Settings.
      const l5bPositions = [
        { name: "Phone 320x694", expectedMode: "none", viewport: { width: 320, height: 694 }, init: null },
        { name: "Phone 393x852", expectedMode: "none", viewport: { width: 393, height: 852 }, init: null },
        {
          name: "Duo upright cover Safari 382x618",
          expectedMode: "closed-portrait",
          viewport: { width: 382, height: 618 },
          init: { safe: { top: 0, right: 0, bottom: 21, left: 0 }, standalone: false, angle: 0 },
        },
      ];
      for (const pos of l5bPositions) {
        const pCtx = await engBrowser.newContext({
          viewport: pos.viewport,
          deviceScaleFactor: 3,
          isMobile: true,
          hasTouch: true,
          colorScheme: "light",
          serviceWorkers: "block",
        });
        if (pos.init) {
          await pCtx.addInitScript((env) => {
            try {
              if (env.safe) {
                const orig = window.getComputedStyle;
                window.getComputedStyle = function (el, ...rest) {
                  const cs = orig.call(this, el, ...rest);
                  if (el && el instanceof HTMLElement && /safe-area-inset/.test(el.style.cssText || "")) {
                    const s = env.safe;
                    return new Proxy(cs, {
                      get(target, prop) {
                        if (prop === "paddingTop") return `${s.top}px`;
                        if (prop === "paddingRight") return `${s.right}px`;
                        if (prop === "paddingBottom") return `${s.bottom}px`;
                        if (prop === "paddingLeft") return `${s.left}px`;
                        const v = target[prop];
                        return typeof v === "function" ? v.bind(target) : v;
                      },
                    });
                  }
                  return cs;
                };
              }
              if (typeof env.angle === "number") {
                Object.defineProperty(screen, "orientation", {
                  configurable: true,
                  value: { angle: env.angle, type: "portrait-primary", addEventListener() {}, removeEventListener() {} },
                });
              }
            } catch { /* ignore */ }
          }, pos.init);
        }
        await pCtx.addCookies(phoneCookies);
        const pPage = await pCtx.newPage();

        // 1) Fresh space while reading and commenting (Website Relaunch, 2 open comments)
        await pPage.goto(`${baseUrl}/${SPACE_PROJECT_HASH}`);
        await ensureWebFresh(pPage);
        await pPage.reload();
        await pPage.waitForSelector(`#app[data-duo-mode="${pos.expectedMode}"]`);
        await pPage.waitForSelector('header.page-head[data-who="stacked"] .space-state:not(.stale):not(.problems)', { timeout: 15000 });
        await pPage.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 15000 });
        await settled(pPage);
        l5bHitScreens++;
        const freshLabel = `[${engineName}] ${pos.name} fresh space`;
        allFindings.push(...await auditHitTargets(pPage, `${freshLabel} header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: true, minProbes: 6 }));
        allFindings.push(...await auditHitTargets(pPage, `${freshLabel} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 2 }));
        const subline = pPage.locator("header.page-head .page-who .space-state-label:visible");
        const freshSubline = await subline.innerText();

        await pPage.locator(".dock .comment-btn").click();
        await pPage.waitForSelector(".dock.is-active .dock-open-comments:not(.hidden)", { timeout: 10000 });
        await settled(pPage);
        l5bHitScreens++;
        const commentLabel = `[${engineName}] ${pos.name} space commenting`;
        assert.equal(await subline.innerText(), freshSubline, `${commentLabel} keeps the space subline`);
        const tools = await pPage.locator(".dock .tool-tab:visible").evaluateAll((buttons) => buttons.map((button) => button.dataset.tool));
        assert.deepEqual(tools, ["point", "pen", "arrow", "eraser"], `${commentLabel} shows all four tools`);
        allFindings.push(...await auditHitTargets(pPage, `${commentLabel} header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: true, minProbes: 6 }));
        allFindings.push(...await auditHitTargets(pPage, `${commentLabel} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 6 }));
        await pPage.locator('.dock [aria-label="Stop commenting"]').click();
        await pPage.waitForSelector(".dock:not(.is-active)", { timeout: 5000 });
        assert.equal(await subline.innerText(), freshSubline, `${commentLabel} keeps the space subline after stopping`);

        await pPage.locator(".dock .comment-btn").click();
        await pPage.frameLocator(".app-frame").locator("html.pk-commenting").waitFor();
        await auditCommentSheet(pPage, `${freshLabel} comment sheet`);

        // 2) Stale space (Finances)
        await setFinState(pPage, "stale");
        await pPage.goto(`${baseUrl}/${SPACE_AREA_HASH}`);
        await pPage.waitForSelector('header.page-head[data-who="stacked"] .space-state.stale', { timeout: 15000 });
        await pPage.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 15000 });
        await settled(pPage);
        l5bHitScreens++;
        const staleLabel = `[${engineName}] ${pos.name} stale space`;
        allFindings.push(...await auditHitTargets(pPage, `${staleLabel} header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: true, minProbes: 6 }));
        allFindings.push(...await auditHitTargets(pPage, `${staleLabel} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 2 }));

        // 3) Broken space (Finances with problem)
        await setFinState(pPage, "problems");
        await pPage.reload();
        await pPage.waitForSelector('header.page-head[data-who="stacked"] .space-state.problems', { timeout: 15000 });
        await pPage.waitForSelector(".dock.is-floating .comment-btn:not(.hidden)", { timeout: 15000 });
        await settled(pPage);
        l5bHitScreens++;
        const brokenLabel = `[${engineName}] ${pos.name} broken space`;
        allFindings.push(...await auditHitTargets(pPage, `${brokenLabel} header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: true, minProbes: 6 }));
        allFindings.push(...await auditHitTargets(pPage, `${brokenLabel} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 2 }));
        await setFinState(pPage, "stale");

        // 4) Note with 123 comments waiting (at rest and while marking)
        await pPage.goto(`${baseUrl}/${PAGE_HASH}`);
        await pPage.waitForSelector('header.page-head[data-who="stacked"] .page-sub.is-path', { timeout: 15000 });
        await pPage.waitForSelector('.dock.is-floating .done[aria-label^="Send 50 of 123 comments"]', { timeout: 15000 });
        await settled(pPage);
        l5bHitScreens++;
        const noteLabel = `[${engineName}] ${pos.name} note (123 drafts)`;
        allFindings.push(...await auditHitTargets(pPage, `${noteLabel} header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: true, minProbes: 5 }));
        allFindings.push(...await auditHitTargets(pPage, `${noteLabel} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 3 }));

        await pPage.locator(".dock .comment-btn").click();
        await pPage.waitForSelector('.dock.is-active .done:not(.hidden)', { timeout: 10000 });
        await settled(pPage);
        l5bHitScreens++;
        const markLabel = `[${engineName}] ${pos.name} note commenting (123 drafts)`;
        allFindings.push(...await auditHitTargets(pPage, `${markLabel} header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: false, minProbes: 5 }));
        allFindings.push(...await auditHitTargets(pPage, `${markLabel} dock`, ".dock", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 5 }));
        await pPage.locator('.dock [aria-label="Stop commenting"]').click();
        await pPage.waitForSelector(".dock:not(.is-active)", { timeout: 5000 });

        // 5) Sources list (Back + 3 level segments = 4 header targets; Sources has no More button)
        await pPage.goto(`${baseUrl}/#/sources/${encodeURIComponent(websiteBotId)}`);
        await pPage.waitForSelector(".sources-view", { timeout: 15000 });
        await pPage.waitForSelector('header.page-head[data-who="stacked"] .level-row .level-seg', { timeout: 15000 });
        await settled(pPage);
        l5bHitScreens++;
        allFindings.push(...await auditHitTargets(pPage, `[${engineName}] ${pos.name} sources header`, "header.page-head", { minW: 43.95, minH: 43.95, maxOverhangB: 8.5, verifyEndTaps: true, minProbes: 4 }));

        // 6) Settings
        await pPage.goto(`${baseUrl}/#/settings`);
        await pPage.waitForSelector('header.page-head[data-who="stacked"] .head-back-btn', { timeout: 15000 });
        await settled(pPage);
        l5bHitScreens++;
        allFindings.push(...await auditHitTargets(pPage, `[${engineName}] ${pos.name} settings header`, "header.page-head", { minW: 43.95, minH: 43.95, verifyEndTaps: true, minProbes: 1 }));

        await pCtx.close();
      }
      const label = engineName === "chromium" ? "Chromium" : "WebKit";
      await checkNeedsPositions({ root: ROOT, drivers: [[label, engBrowser]], targets: true });
      allFindings.push(...await auditSidebar([[label, engBrowser]], phoneCookies));
    } finally {
      await engBrowser.close();
      if (engBrowser === browser) browser = undefined;
    }
  }

  if (allFindings.length) {
    for (const f of allFindings) {
      console.log(`${f.screen} | ${f.selector} | ${f.width}x${f.height}`);
    }
    process.exitCode = 1;
  } else {
    const summary = [...minByControl.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v.w}x${v.h}`)
      .join(", ");
    console.log(`tap targets: ok (19 phone + 21 hit-tested phone chat + ${l5bHitScreens} L5b hit-tested + ${3 + duoHeaderScreens} Duo + ${tabletScreens} tablet screens; min header boxes: ${summary})`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => server.once("exit", r)),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
  }
  try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
}
