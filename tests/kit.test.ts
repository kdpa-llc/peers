/** Space kit stylesheet and script contract (ADR 0011). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appData, AppSessions, KIT_ROOT } from "../src/vault/apps.ts";

const KIT_CSS_PATH = join(KIT_ROOT, "kit.css");
const KIT_JS_PATH = join(KIT_ROOT, "kit.js");
const TOKENS_CSS_PATH = join(import.meta.dirname, "..", "web", "styles", "tokens.css");
const ROOMS_CSS_PATH = join(import.meta.dirname, "..", "web", "styles", "rooms.css");
const ROOMS_DAY = 'html:where([data-look="rooms"])[data-theme="day"]';
const ROOMS_NIGHT = 'html:where([data-look="rooms"])[data-theme="night"]';

/** Every class the space kit promises. */
const P4_CLASSES = [
  "pk-space",
  "pk-eyebrow", "pk-title", "pk-lead",
  "pk-stats", "pk-stat", "pk-k", "pk-v", "pk-d",
  "pk-grid", "pk-col",
  "pk-card", "pk-card-h", "pk-from",
  "pk-urgent", "pk-q", "pk-btns", "pk-btn", "pk-primary", "pk-quiet",
  "pk-list", "pk-li", "pk-t", "pk-when", "pk-amt", "pk-ok", "pk-due",
  "pk-timeline", "pk-ms", "pk-done", "pk-now",
  "pk-vbars", "pk-hbars", "pk-meter", "pk-ring",
  "pk-pill", "pk-avatar",
  "pk-sources",
  "pk-pin", "pk-picked", "pk-commenting",
];

function extractBlock(css: string, selector: string): { body: string; start: number; end: number } {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `missing block ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `malformed block ${selector}`);
  return { body: css.slice(open + 1, close), start, end: close + 1 };
}

function parseTokens(body: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

test("kit.css defines every class the kit promises", () => {
  const css = readFileSync(KIT_CSS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const missing = P4_CLASSES.filter((cls) => !new RegExp(`\\.${cls}(?![a-z0-9-])`).test(css));
  assert.deepEqual(missing, [], `missing P4 classes in kit.css: ${missing.join(", ")}`);
});

test("kit.css uses tokens only, with no hex colours, px font sizes, crew hues, or serif face", () => {
  const raw = readFileSync(KIT_CSS_PATH, "utf8");
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, "");

  assert.doesNotMatch(raw, /--hue-/, "kit.css must never reference crew colours (--hue-*)");
  assert.doesNotMatch(raw, /--font-serif/, "kit.css must never reference --font-serif");

  const dayBlock = extractBlock(css, ':root, html[data-theme="day"]');
  const nightBlock = extractBlock(css, 'html[data-theme="night"]');
  const tokenBlocks = [dayBlock, nightBlock, extractBlock(css, ROOMS_DAY), extractBlock(css, ROOMS_NIGHT)].sort((x, y) => y.start - x.start);
  const outside = tokenBlocks.reduce((rest, b) => rest.slice(0, b.start) + rest.slice(b.end), css);

  const hexOffenders: string[] = [];
  const pxFontOffenders: string[] = [];
  for (const line of outside.split("\n")) {
    const trimmed = line.trim();
    const isMaskLine = /^-webkit-mask\s*:|^mask\s*:/.test(trimmed);
    const hexMatches = trimmed.match(/#[0-9a-f]{3,8}\b/gi) ?? [];
    for (const hex of hexMatches) {
      if (!(isMaskLine && hex.toLowerCase() === "#000")) hexOffenders.push(`${hex} in "${trimmed}"`);
    }
    if (/\bfont(?:-size)?\s*:[^;]*\d+px\b/i.test(trimmed)) {
      pxFontOffenders.push(trimmed);
    }
  }
  assert.deepEqual(hexOffenders, [], `hex colours outside token blocks:\n${hexOffenders.join("\n")}`);
  assert.deepEqual(pxFontOffenders, [], `px font sizes outside token blocks:\n${pxFontOffenders.join("\n")}`);
});

test("kit.css token values match web/styles/tokens.css in day and night", () => {
  const kitCss = readFileSync(KIT_CSS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const tokensCss = readFileSync(TOKENS_CSS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

  const kitDay = parseTokens(extractBlock(kitCss, ':root, html[data-theme="day"]').body);
  const kitNight = parseTokens(extractBlock(kitCss, 'html[data-theme="night"]').body);
  const appDay = parseTokens(extractBlock(tokensCss, ":root {").body);
  const appNight = parseTokens(extractBlock(tokensCss, ':root[data-theme="night"] {').body);

  for (const [name, value] of kitDay) {
    assert.equal(value, appDay.get(name), `day token ${name} differs from tokens.css`);
  }
  for (const [name, value] of kitNight) {
    assert.equal(value, appNight.get(name), `night token ${name} differs from tokens.css`);
  }
});

test("a Space inside Rooms takes the Rooms colours, and only sets tokens the kit already has", () => {
  const strip = (path: string) => readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const kit = strip(KIT_CSS_PATH);
  const rooms = strip(ROOMS_CSS_PATH);
  const pairs: [string, string][] = [
    ["--bg", "canvas"], ["--panel", "paper"], ["--surface", "paper"], ["--surface-2", "soft"], ["--active", "tint"],
    ["--text", "ink"], ["--muted", "sub"], ["--line", "line"], ["--accent", "commit"], ["--accent-contrast", "on-commit"],
    ["--accent-text", "link"], ["--field-line", "control"], ["--info", "replied"], ["--info-dot", "edge"], ["--code-bg", "soft"],
  ];
  const long = (hex: string) => hex.toLowerCase().replace(/^#(.)(.)(.)$/, "#$1$1$2$2$3$3");
  for (const [base, look, app] of [
    [':root, html[data-theme="day"]', ROOMS_DAY, ":root[data-rooms] {"],
    ['html[data-theme="night"]', ROOMS_NIGHT, ':root[data-rooms][data-theme="night"] {'],
  ] as const) {
    const known = parseTokens(extractBlock(kit, base).body);
    const own = parseTokens(extractBlock(kit, look).body);
    const source = parseTokens(extractBlock(rooms, app).body);
    for (const name of own.keys()) assert.ok(known.has(name), `${look} sets ${name}, which the kit does not define`);
    for (const [token, room] of pairs) {
      const value = own.get(token) ?? known.get(token)!;
      assert.equal(long(value), long(source.get("--rooms-" + room)!), `${look} ${token} differs from --rooms-${room}`);
    }
  }
});

test("kit.js parses cleanly with node --check and avoids banned APIs (T7.5)", () => {
  const check = spawnSync(process.execPath, ["--check", KIT_JS_PATH], { encoding: "utf8" });
  assert.equal(check.status, 0, `node --check web/kit/kit.js failed:\n${check.stderr}`);

  const raw = readFileSync(KIT_JS_PATH, "utf8");
  const text = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const banned = [
    /\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML/, /\bDOMParser\b/, /createContextualFragment/,
    /\bsrcdoc\b/, /document\.write/, /\beval\s*\(/, /new\s+Function\s*\(/, /setAttribute\(\s*["']style["']/,
  ];
  for (const pattern of banned) {
    assert.doesNotMatch(text, pattern, `kit.js must not contain ${pattern}`);
  }
  assert.match(text, /window\.peersKit\s*=\s*\{\s*version\s*:\s*1\s*\}/);
});

test("appData serves _peers/kit.js as text/javascript from KIT_ROOT (T7.5)", () => {
  const sessions = new AppSessions();
  const session = sessions.open(
    { root: "Projects/Demo/Space", entry: "index.html", name: "Demo", manifest: true, reads: ["Projects/Demo/**"], network: [], space: true },
    "dev-test",
    { network: [], server: false },
    new Date("2026-11-27T00:00:00Z"),
  );
  const reply = appData(KIT_ROOT, session, "kit.js", new URLSearchParams());
  assert.equal(reply.status, 200);
  assert.match(reply.type, /^text\/javascript\b/);
  assert.equal(reply.body, readFileSync(KIT_JS_PATH, "utf8"));
});

test("kit.css and kit.js reserve bottom room via dock-inset messages from parent only (LAYOUT.md C9.3)", async () => {
  const css = readFileSync(KIT_CSS_PATH, "utf8");
  assert.match(css, /\.pk-space\s*\{[^}]*--pk-dock-inset,\s*0px/, "kit.css .pk-space adds --pk-dock-inset");

  const vm = await import("node:vm");
  const props = new Map<string, string>();
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const fakeParent = { postMessage: () => {} };
  const fakeWindow = {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    parent: fakeParent,
  };
  const fakeDoc = {
    readyState: "complete",
    body: {},
    createElementNS: () => ({ setAttribute: () => {}, addEventListener: () => {} }),
    documentElement: {
      classList: { toggle: () => {} },
      addEventListener: () => {},
      appendChild: () => {},
      style: {
        setProperty: (k: string, v: string) => props.set(k, v),
        removeProperty: (k: string) => props.delete(k),
      },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  class Observer { observe() {} }
  const sandbox = { window: fakeWindow, document: fakeDoc, parent: fakeParent, Object, Array, Number, String, Boolean, Math, isFinite,
    ResizeObserver: Observer, MutationObserver: Observer };
  vm.runInNewContext(readFileSync(KIT_JS_PATH, "utf8"), sandbox);
  const onMsg = (listeners.get("message") ?? [])[0];
  assert.ok(onMsg, "kit.js registers a message listener");

  // Messages not from parent are ignored.
  onMsg({ source: {}, data: { peers: 1, type: "dock-inset", px: 80 } });
  assert.equal(props.has("--pk-dock-inset"), false);

  // Valid parent message sets clamped --pk-dock-inset; zero or invalid clears it.
  onMsg({ source: fakeParent, data: { peers: 1, type: "dock-inset", px: 82.4 } });
  assert.equal(props.get("--pk-dock-inset"), "82px");
  onMsg({ source: fakeParent, data: { peers: 1, type: "dock-inset", px: 9999 } });
  assert.equal(props.get("--pk-dock-inset"), "400px");
  onMsg({ source: fakeParent, data: { peers: 1, type: "dock-inset", px: 0 } });
  assert.equal(props.has("--pk-dock-inset"), false);
});
