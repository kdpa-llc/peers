/**
 * WCAG 2 contrast checks for every text and mark colour pair in LOOK.md L1.1.
 *
 * Not tested here:
 * - --hover, --highlight, --scrim (fills that sit under text already tested on its ground)
 * - --line and --line-strong (hairlines and card borders, not marks)
 * - --shadow-rest, --shadow-lift, --shadow-card, --shadow-pop, --crew-shadow (shadows)
 * - the twelve --hue-* tokens (character colours, never text or a line, LOOK L1.2; there is no --on-hue)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TOKENS_PATH = join(import.meta.dirname, "..", "web", "styles", "tokens.css");
const KIT_PATH = join(import.meta.dirname, "..", "web", "kit", "kit.css");
const LOOK_PATH = join(import.meta.dirname, "..", "docs", "design", "redesign", "LOOK.md");

type RGB = [number, number, number];
type Theme = "day" | "night";

interface Pair {
  fg: string;
  bg: string;
  min: number;
}

const PAIRS: Pair[] = [
  ...["--bg", "--panel", "--surface", "--surface-2", "--active"].map((bg) => ({ fg: "--text", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--surface-2", "--active", "--code-bg"].map((bg) => ({ fg: "--text-2", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--surface-2", "--active"].map((bg) => ({ fg: "--muted", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--accent-soft"].map((bg) => ({ fg: "--accent-text", bg, min: 4.5 })),
  { fg: "--accent-contrast", bg: "--accent", min: 4.5 },
  ...["--bg", "--panel", "--surface", "--attention-soft"].map((bg) => ({ fg: "--attention", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--danger-soft"].map((bg) => ({ fg: "--danger", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--working", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--info", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--success", bg, min: 4.5 })),
  { fg: "--toast-fg", bg: "--toast-bg", min: 4.5 },
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--faint", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--field-line", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--attention-dot", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--working-dot", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--info-dot", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--accent", bg, min: 3 })),
  { fg: "--ink", bg: "--surface", min: 3 },
  ...["--bg", "--surface", "--surface-2", "--accent-soft", "--active"].flatMap((bg) => [
    ...["--text", "--muted", "--accent-text", "--danger", "--info"].map((fg) => ({ fg, bg, min: 4.5 })),
    ...["--edge", "--field-line"].map((fg) => ({ fg, bg, min: 3 })),
  ]),
  ...["--text", "--muted", "--accent-text"].map((fg) => ({ fg, bg: "--sky", min: 4.5 })),
  ...["--text", "--accent-text"].map((fg) => ({ fg, bg: "--answer", min: 4.5 })),
  { fg: "--edge", bg: "--answer", min: 3 },
  { fg: "--warning-ink", bg: "--warning", min: 4.5 },
  { fg: "--on-message", bg: "--message", min: 4.5 },
];

function extractBlock(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `missing block ${selector} in tokens.css`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  assert.ok(open >= 0 && close > open, `malformed block ${selector}`);
  const body = css.slice(open + 1, close);
  const map = new Map<string, string>();
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(m[1]!, m[2]!.trim());
  }
  return map;
}

function parseHex(hex: string): RGB {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    return [
      parseInt(clean[0]! + clean[0]!, 16),
      parseInt(clean[1]! + clean[1]!, 16),
      parseInt(clean[2]! + clean[2]!, 16),
    ];
  }
  assert.equal(clean.length, 6, `invalid hex colour: ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function parseColor(value: string, surface: RGB): RGB {
  if (value.startsWith("#")) return parseHex(value);
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value);
  assert.ok(m, `unsupported colour format: ${value}`);
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] === undefined ? 1 : Number(m[4]);
  return [
    r * a + surface[0] * (1 - a),
    g * a + surface[1] * (1 - a),
    b * a + surface[2] * (1 - a),
  ];
}

function luminance(rgb: RGB): number {
  const lin = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function ratio(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

test("all LOOK L1.1 colour pairs meet WCAG 2 contrast in day and night themes", () => {
  const css = readFileSync(TOKENS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const themes: Record<Theme, Map<string, string>> = {
    day: extractBlock(css, ":root {"),
    night: extractBlock(css, ':root[data-theme="night"] {'),
  };

  const failures: string[] = [];
  for (const theme of ["day", "night"] as const) {
    const own = themes[theme];
    const tokens = { get: (name: string): string | undefined => {
      const value = own.get(name) ?? themes.day.get(name);
      const alias = /^var\((--[a-z0-9-]+)\)$/.exec(value ?? "");
      return alias ? own.get(alias[1]!) : value;
    } };
    const surfaceRaw = tokens.get("--surface");
    assert.ok(surfaceRaw, `missing --surface in ${theme}`);
    const surface = parseHex(surfaceRaw);

    for (const pair of PAIRS) {
      const fgRaw = tokens.get(pair.fg);
      const bgRaw = tokens.get(pair.bg);
      assert.ok(fgRaw, `missing ${pair.fg} in ${theme}`);
      assert.ok(bgRaw, `missing ${pair.bg} in ${theme}`);
      const fg = parseColor(fgRaw, surface);
      const bg = parseColor(bgRaw, surface);
      const r = ratio(fg, bg);
      if (r < pair.min) {
        failures.push(`${theme}: ${pair.fg} (${fgRaw}) on ${pair.bg} (${bgRaw}) = ${r.toFixed(2)}:1 (needs >= ${pair.min}:1)`);
      }
    }
  }

  assert.deepEqual(failures, [], `Contrast failures:\n${failures.join("\n")}`);
});

const KIT_PAIRS: Pair[] = [
  ...["--bg", "--panel", "--surface", "--surface-2", "--active", "--accent-soft"].map((bg) => ({ fg: "--text", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--surface-2", "--active", "--accent-soft", "--code-bg"].map((bg) => ({ fg: "--text-2", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--surface-2", "--active", "--accent-soft"].map((bg) => ({ fg: "--muted", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--accent-soft"].map((bg) => ({ fg: "--accent-text", bg, min: 4.5 })),
  { fg: "--accent-contrast", bg: "--accent", min: 4.5 },
  { fg: "--surface", bg: "--success", min: 4.5 },
  ...["--bg", "--panel", "--surface", "--attention-soft"].map((bg) => ({ fg: "--attention", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface", "--danger-soft"].map((bg) => ({ fg: "--danger", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--working", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--info", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--success", bg, min: 4.5 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--faint", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--field-line", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--attention-dot", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--working-dot", bg, min: 3 })),
  ...["--bg", "--panel", "--surface"].map((bg) => ({ fg: "--info-dot", bg, min: 3 })),
  ...["--bg", "--panel", "--surface", "--surface-2"].map((bg) => ({ fg: "--accent", bg, min: 3 })),
  { fg: "--danger", bg: "--surface-2", min: 3 },
  { fg: "--text", bg: "--surface-2", min: 3 },
];

test("all space kit (web/kit/kit.css) colour pairs meet WCAG 2 contrast in day and night themes", () => {
  const css = readFileSync(KIT_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const themes = {
    day: extractBlock(css, ':root, html[data-theme="day"] {'),
    night: extractBlock(css, 'html[data-theme="night"] {'),
  };

  const failures: string[] = [];
  for (const [theme, tokens] of Object.entries(themes)) {
    const surfaceRaw = tokens.get("--surface");
    assert.ok(surfaceRaw, `missing --surface in kit.css ${theme}`);
    const surface = parseHex(surfaceRaw);

    for (const pair of KIT_PAIRS) {
      const fgRaw = tokens.get(pair.fg);
      const bgRaw = tokens.get(pair.bg);
      assert.ok(fgRaw, `missing ${pair.fg} in kit.css ${theme}`);
      assert.ok(bgRaw, `missing ${pair.bg} in kit.css ${theme}`);
      const fg = parseColor(fgRaw, surface);
      const bg = parseColor(bgRaw, surface);
      const r = ratio(fg, bg);
      if (r < pair.min) {
        failures.push(`kit ${theme}: ${pair.fg} (${fgRaw}) on ${pair.bg} (${bgRaw}) = ${r.toFixed(2)}:1 (needs >= ${pair.min}:1)`);
      }
    }
  }

  assert.deepEqual(failures, [], `Kit contrast failures:\n${failures.join("\n")}`);
});

test("space kit .pk-d semantic note colours meet WCAG 2 AA contrast on --surface in day and night", () => {
  const css = readFileSync(KIT_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const themes: Record<Theme, Map<string, string>> = {
    day: extractBlock(css, ':root, html[data-theme="day"] {'),
    night: extractBlock(css, 'html[data-theme="night"] {'),
  };
  const semanticRules: { selector: string; token: string }[] = [
    { selector: ".pk-d", token: "--muted" },
    { selector: ".pk-d.pk-up", token: "--success" },
    { selector: ".pk-d.pk-warn", token: "--attention" },
    { selector: ".pk-d.pk-down", token: "--danger" },
  ];

  const failures: string[] = [];
  for (const rule of semanticRules) {
    const escaped = rule.selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`${escaped}\\s*\\{[^}]*color:\\s*var\\((--[a-z0-9-]+)\\)`, "i").exec(css);
    assert.ok(m, `missing ${rule.selector} color declaration in kit.css`);
    assert.equal(m[1], rule.token, `${rule.selector} should use ${rule.token}, got ${m[1]}`);
    for (const theme of ["day", "night"] as const) {
      const tokens = themes[theme];
      const surfaceRaw = tokens.get("--surface")!;
      const fgRaw = tokens.get(rule.token)!;
      const surface = parseHex(surfaceRaw);
      const fg = parseColor(fgRaw, surface);
      const r = ratio(fg, surface);
      if (r < 4.5) {
        failures.push(`kit ${theme}: ${rule.selector} (${rule.token}=${fgRaw}) on --surface (${surfaceRaw}) = ${r.toFixed(2)}:1 (needs >= 4.5:1)`);
      }
    }
  }

  assert.deepEqual(failures, [], `Kit .pk-d contrast failures:\n${failures.join("\n")}`);
});

test("space kit .pk-ms .pk-pt upcoming marker uses --field-line and clears 3:1 on --surface in day and night", () => {
  const css = readFileSync(KIT_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const m = /\.pk-ms\s+\.pk-pt\s*\{[^}]*border:\s*2px\s+solid\s+var\((--[a-z0-9-]+)\)/i.exec(css);
  assert.ok(m, "missing .pk-ms .pk-pt border declaration in kit.css");
  assert.equal(m[1], "--field-line", `.pk-ms .pk-pt should use --field-line, got ${m[1]}`);

  const themes: Record<Theme, Map<string, string>> = {
    day: extractBlock(css, ':root, html[data-theme="day"] {'),
    night: extractBlock(css, 'html[data-theme="night"] {'),
  };
  const failures: string[] = [];
  for (const theme of ["day", "night"] as const) {
    const tokens = themes[theme];
    const surfaceRaw = tokens.get("--surface")!;
    const fgRaw = tokens.get("--field-line")!;
    const surface = parseHex(surfaceRaw);
    const fg = parseColor(fgRaw, surface);
    const r = ratio(fg, surface);
    if (r < 3) {
      failures.push(`kit ${theme}: --field-line (${fgRaw}) on --surface (${surfaceRaw}) = ${r.toFixed(2)}:1 (needs >= 3:1)`);
    }
  }
  assert.deepEqual(failures, [], `Kit .pk-ms .pk-pt contrast failures:\n${failures.join("\n")}`);
});

test("the tables in LOOK.md give the values in tokens.css", () => {
  const css = readFileSync(TOKENS_PATH, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const day = extractBlock(css, ":root {");
  const night = extractBlock(css, ':root[data-theme="night"] {');
  const phone = extractBlock(css.slice(css.indexOf("@media (max-width: 819px)")), ":root {");
  const rows = readFileSync(LOOK_PATH, "utf8").split("\n").filter((line) => line.startsWith("| "))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim().replace(/^`|`$/g, "")));
  const px = (value: string | undefined): number => parseFloat(value ?? "") * 16;
  let colours = 0;
  let sizes = 0;
  for (const [name, first, second] of rows) {
    if (!name?.startsWith("--")) continue;
    if (name.startsWith("--fs-")) {
      sizes++;
      assert.equal(Number(first), px(day.get(name)), `LOOK.md: ${name} on a desktop`);
      assert.equal(Number(second), px(phone.get(name) ?? day.get(name)), `LOOK.md: ${name} on a phone`);
    } else if (night.has(name)) {
      colours++;
      assert.equal(first, day.get(name), `LOOK.md: ${name} in day`);
      assert.equal(second, night.get(name), `LOOK.md: ${name} in night`);
    } else if (name.startsWith("--r-")) {
      assert.equal(first, day.get(name), `LOOK.md: ${name}`);
    }
  }
  assert.ok(colours > 30 && sizes === 10, `read ${colours} colours and ${sizes} sizes`);
});
