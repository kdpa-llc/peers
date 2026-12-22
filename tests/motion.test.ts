import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { finishAfterMotion } from "../web/lib/motion.ts";

const ROOT = join(import.meta.dirname, "..");
const STYLES_DIR = join(ROOT, "web", "styles");
const LAYOUT_RE = /(?<![a-z0-9-])(width|height|top|left|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?)(?![a-z0-9-])/i;
const TIME_RE = /(?:^|[\s,])(\d*\.?\d+)(ms|s)(?=$|[\s,])/i;

type KeyframeInfo = { name: string; setsOpacity: boolean; onlyOpacity: boolean; offset: number };
type CssRule = {
  selectors: string[];
  body: string;
  bodyOffset: number;
  offset: number;
  reduced: boolean;
  file: string;
  clean: string;
};
type CssDecl = { prop: string; value: string; offset: number };

function stripCommentsPreserveLines(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function lineAt(src: string, idx: number): number {
  let line = 1;
  for (let i = 0; i < idx; i++) if (src[i] === "\n") line++;
  return line;
}

function normalizeSelector(sel: string): string {
  return sel.replace(/\s+/g, " ").trim();
}

function resolveVars(val: string, vars: Map<string, string>, depth = 0): string {
  if (depth > 8 || !val.includes("var(")) return val;
  let out = "";
  let i = 0;
  while (i < val.length) {
    const idx = val.indexOf("var(", i);
    if (idx < 0) {
      out += val.slice(i);
      break;
    }
    out += val.slice(i, idx);
    let j = idx + 4;
    let paren = 1;
    while (j < val.length && paren > 0) {
      if (val[j] === "(") paren++;
      else if (val[j] === ")") paren--;
      j++;
    }
    const inner = val.slice(idx + 4, j - 1).trim();
    let comma = -1;
    let p = 0;
    for (let k = 0; k < inner.length; k++) {
      if (inner[k] === "(") p++;
      else if (inner[k] === ")") p--;
      else if (inner[k] === "," && p === 0) { comma = k; break; }
    }
    const name = (comma >= 0 ? inner.slice(0, comma) : inner).trim().toLowerCase();
    const fallback = comma >= 0 ? inner.slice(comma + 1).trim() : "";
    const replacement = vars.has(name) ? vars.get(name)! : fallback;
    out += replacement ? resolveVars(replacement, vars, depth + 1) : val.slice(idx, j);
    i = j;
  }
  return out;
}

function evalSimpleCalc(expr: string): number | null {
  let hasTime = false;
  const converted = expr.replace(/(\d*\.?\d+)(ms|s)\b/gi, (_, n: string, unit: string) => {
    hasTime = true;
    return String(unit.toLowerCase() === "s" ? Number(n) * 1000 : Number(n));
  });
  if (!hasTime) return null;
  const tokens = converted.match(/\d*\.?\d+|[()+\-*/]/g);
  if (!tokens || tokens.join("") !== converted.replace(/\s+/g, "")) return null;
  let pos = 0;
  const parseExpr = (): number => {
    let v = parseTerm();
    while (pos < tokens.length && (tokens[pos] === "+" || tokens[pos] === "-")) {
      const op = tokens[pos++];
      const r = parseTerm();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const parseTerm = (): number => {
    let v = parseFactor();
    while (pos < tokens.length && (tokens[pos] === "*" || tokens[pos] === "/")) {
      const op = tokens[pos++];
      const r = parseFactor();
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const parseFactor = (): number => {
    if (tokens[pos] === "(") {
      pos++;
      const v = parseExpr();
      if (tokens[pos] === ")") pos++;
      return v;
    }
    if (tokens[pos] === "-") {
      pos++;
      return -parseFactor();
    }
    if (tokens[pos] === "+") {
      pos++;
      return parseFactor();
    }
    return Number(tokens[pos++]);
  };
  const result = parseExpr();
  if (pos !== tokens.length || !Number.isFinite(result)) return null;
  return result;
}

function parseMs(val: string, vars: Map<string, string>): number | null {
  let resolved = resolveVars(val, vars);
  let prev: string;
  do {
    prev = resolved;
    resolved = resolved.replace(/calc\(([^()]+)\)/gi, (full, inner: string) => {
      const ms = evalSimpleCalc(inner);
      return ms === null ? full : `${ms}ms`;
    });
  } while (resolved !== prev);
  const m = TIME_RE.exec(resolved);
  if (!m) return null;
  const num = Number(m[1]);
  return m[2]!.toLowerCase() === "s" ? num * 1000 : num;
}

function findMatchingBrace(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length - 1;
}

function parseBlocks(
  src: string,
  start = 0,
  end = src.length,
  ctx = { reduced: false },
  out: { keyframes: KeyframeInfo[]; rules: Omit<CssRule, "file" | "clean">[] } = { keyframes: [], rules: [] },
) {
  let i = start;
  while (i < end) {
    while (i < end && /\s/.test(src[i]!)) i++;
    if (i >= end) break;
    let j = i;
    while (j < end && src[j] !== "{" && src[j] !== ";") j++;
    if (j >= end) break;
    if (src[j] === ";") {
      i = j + 1;
      continue;
    }
    const header = src.slice(i, j).trim();
    const closeIdx = findMatchingBrace(src, j);
    const bodyStart = j + 1;
    const bodyEnd = closeIdx;

    if (header.startsWith("@keyframes")) {
      const name = header.replace(/^@keyframes\s+/, "").trim();
      const body = src.slice(bodyStart, bodyEnd);
      const props = [...body.matchAll(/[{;]\s*([a-z-]+)\s*:/gi)].map((m) => m[1]!.toLowerCase());
      out.keyframes.push({ name, setsOpacity: props.includes("opacity"), onlyOpacity: props.every((p) => p === "opacity"), offset: i });
    } else if (header.startsWith("@media") || header.startsWith("@supports") || header.startsWith("@starting-style")) {
      const reduced = ctx.reduced || /prefers-reduced-motion\s*:\s*reduce/i.test(header);
      parseBlocks(src, bodyStart, bodyEnd, { reduced }, out);
    } else if (!header.startsWith("@")) {
      out.rules.push({
        selectors: header.split(",").map(normalizeSelector).filter(Boolean),
        body: src.slice(bodyStart, bodyEnd),
        bodyOffset: bodyStart,
        offset: i,
        reduced: ctx.reduced,
      });
    }
    i = closeIdx + 1;
  }
  return out;
}

function parseDeclarations(body: string, bodyOffset: number): CssDecl[] {
  const decls: CssDecl[] = [];
  const re = /(--[a-z0-9_-]+|[a-z-]+)\s*:\s*([^;{}]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    decls.push({
      prop: m[1]!.toLowerCase(),
      value: m[2]!.trim(),
      offset: bodyOffset + m.index,
    });
  }
  return decls;
}

function loadStylesheets() {
  const cssFiles = readdirSync(STYLES_DIR)
    .filter((f) => f.endsWith(".css"))
    .sort()
    .map((f) => join(STYLES_DIR, f));
  const keyframes = new Map<string, KeyframeInfo>();
  const allRules: CssRule[] = [];
  for (const file of cssFiles) {
    const raw = readFileSync(file, "utf8");
    const clean = stripCommentsPreserveLines(raw);
    const parsed = parseBlocks(clean);
    for (const kf of parsed.keyframes) keyframes.set(kf.name, kf);
    for (const r of parsed.rules) allRules.push({ ...r, file, clean });
  }
  const customProps = new Map<string, string>();
  for (const rule of allRules) {
    if (rule.reduced) continue;
    if (!rule.selectors.some((s) => s === ":root" || s === "html")) continue;
    for (const d of parseDeclarations(rule.body, rule.bodyOffset)) {
      if (d.prop.startsWith("--")) customProps.set(d.prop, d.value);
    }
  }
  for (const rule of allRules) {
    if (rule.reduced) continue;
    for (const d of parseDeclarations(rule.body, rule.bodyOffset)) {
      if (d.prop.startsWith("--") && !customProps.has(d.prop)) customProps.set(d.prop, d.value);
    }
  }
  const reducedAnimProps = new Set(["animation", "animation-name", "animation-duration"]);
  const reducedSelectors = new Set<string>();
  for (const rule of allRules) {
    if (!rule.reduced) continue;
    const decls = parseDeclarations(rule.body, rule.bodyOffset);
    if (!decls.some((d) => reducedAnimProps.has(d.prop))) continue;
    for (const sel of rule.selectors) reducedSelectors.add(sel);
  }
  return { cssFiles, keyframes, allRules, customProps, reducedSelectors };
}

function animationFor(endTime: number) {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const finished = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return {
    finished,
    effect: { getComputedTiming: () => ({ endTime }) },
    resolve,
    reject,
  };
}

test("C14.4: a missing completion ends the close after the motion and a short margin", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  finishAfterMotion([animationFor(150), animationFor(350)], () => finishes++);
  t.mock.timers.tick(350);
  assert.equal(finishes, 0);
  t.mock.timers.tick(50);
  assert.equal(finishes, 1);
});

test("C14.4: a motion that finishes or is cancelled can end the close before the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  const pane = animationFor(350);
  const veil = animationFor(350);
  finishAfterMotion([pane, veil], () => finishes++);
  pane.resolve();
  veil.reject(new Error("transition cancelled"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(finishes, 1);
  t.mock.timers.tick(400);
  assert.equal(finishes, 1);
});

test("C14.4: a taken-back close ignores its old motion and timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  const oldExit = animationFor(350);
  const cancel = finishAfterMotion([oldExit], () => finishes++);
  t.mock.timers.tick(80);
  cancel();
  const newExit = animationFor(350);
  finishAfterMotion([newExit], () => finishes++);
  oldExit.resolve();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(320);
  assert.equal(finishes, 0);
  t.mock.timers.tick(80);
  assert.equal(finishes, 1);
});

test("C14.4: a close with no motion ends directly", async () => {
  let finishes = 0;
  finishAfterMotion([], () => finishes++);
  await Promise.resolve();
  assert.equal(finishes, 1);
});

test("C14.4: a stalled one-second motion gets its full time before cleanup", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finishes = 0;
  finishAfterMotion([animationFor(1_000)], () => finishes++);
  t.mock.timers.tick(1_049);
  assert.equal(finishes, 0, "the fallback must wait for the actual motion plus its margin");
  t.mock.timers.tick(1);
  assert.equal(finishes, 1);
});

test("C14.4: showing a sheet checks its deadline while the timer is suspended", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);

  class Transition {
    readonly transitionProperty = "transform";
    readonly effect = animationFor(1_000).effect;
    readonly finished = new Promise<never>(() => {});
  }
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  for (const [name, value] of Object.entries({ document: visibility, CSSTransition: Transition })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  // Load the browser helper with the test's DOM globals in place.
  const moduleUrl = new URL("../web/ui/sheet-motion.ts", import.meta.url);
  const { finishAfterSheetExit } = await import(moduleUrl.href);
  let finishes = 0;
  const transition = new Transition();
  finishAfterSheetExit({ getAnimations: () => [transition] }, { getAnimations: () => [] }, () => finishes++);

  const show = (at: number, hidden: boolean): void => {
    now = at;
    visibility.hidden = hidden;
    visibility.dispatchEvent(new Event("visibilitychange"));
  };
  show(100, true);
  show(200, false);
  assert.equal(finishes, 0, "showing the page before the deadline must leave the close running");
  show(1_050, true);
  assert.equal(finishes, 0, "a hidden page must wait to check the deadline");
  show(1_051, false);
  assert.equal(finishes, 1, "showing the page after the deadline must finish before its timer runs");
  t.mock.timers.tick(1_051);
  assert.equal(finishes, 1);
});

test("no CSS transition animates layout properties", () => {
  const { allRules } = loadStylesheets();
  const findings: string[] = [];
  for (const rule of allRules) {
    const rel = relative(ROOT, rule.file);
    for (const d of parseDeclarations(rule.body, rule.bodyOffset)) {
      if (d.prop !== "transition" && d.prop !== "transition-property") continue;
      for (const part of d.value.split(",")) {
        const lm = LAYOUT_RE.exec(part);
        if (lm) {
          findings.push(`${rel}:${lineAt(rule.clean, d.offset)}: transition animates "${lm[1]}" (${rule.selectors.join(", ")})`);
        }
      }
    }
  }
  assert.deepEqual(findings, []);
});

test("no opacity transition or animation is shorter than 150 ms", () => {
  const { allRules, keyframes, customProps } = loadStylesheets();
  const findings: string[] = [];
  for (const rule of allRules) {
    const rel = relative(ROOT, rule.file);
    const decls = parseDeclarations(rule.body, rule.bodyOffset);
    const hasOpacityTransition = decls.some(
      (d) => d.prop === "transition" && /\b(opacity|all)\b/i.test(d.value),
    );
    for (const d of decls) {
      const line = lineAt(rule.clean, d.offset);
      if (d.prop === "transition") {
        for (const part of d.value.split(",")) {
          if (!/\b(opacity|all)\b/i.test(part)) continue;
          const ms = parseMs(part, customProps);
          if (ms !== null && ms < 150) {
            findings.push(`${rel}:${line}: opacity transition is ${ms}ms (< 150ms) (${rule.selectors.join(", ")})`);
          }
        }
      }
      if (d.prop === "transition-duration" && (hasOpacityTransition || rule.selectors.some((s) => s.includes(".toast")))) {
        for (const part of d.value.split(",")) {
          const ms = parseMs(part, customProps);
          if (ms !== null && ms < 150) {
            findings.push(`${rel}:${line}: opacity transition-duration is ${ms}ms (< 150ms) (${rule.selectors.join(", ")})`);
          }
        }
      }
      if (d.prop === "animation" && !/^none\b/i.test(d.value)) {
        for (const part of d.value.split(",")) {
          const kfName = part.trim().split(/\s+/).find((t) => keyframes.has(t));
          if (!kfName) continue;
          const kf = keyframes.get(kfName)!;
          const ms = parseMs(part, customProps);
          if (kf.setsOpacity && ms !== null && ms < 150) {
            findings.push(`${rel}:${line}: opacity animation "${kfName}" is ${ms}ms (< 150ms) (${rule.selectors.join(", ")})`);
          }
        }
      }
    }
  }
  assert.deepEqual(findings, []);
});

test("every animation that moves or repeats has a prefers-reduced-motion counterpart", () => {
  const { allRules, keyframes, reducedSelectors } = loadStylesheets();
  const findings: string[] = [];
  for (const rule of allRules) {
    if (rule.reduced) continue;
    const rel = relative(ROOT, rule.file);
    for (const d of parseDeclarations(rule.body, rule.bodyOffset)) {
      if (d.prop !== "animation" || /^none\b/i.test(d.value)) continue;
      const line = lineAt(rule.clean, d.offset);
      for (const part of d.value.split(",")) {
        const kfName = part.trim().split(/\s+/).find((t) => keyframes.has(t));
        // A single fade is already what reduced motion asks for (MOTION.md).
        if (!kfName || (keyframes.get(kfName)!.onlyOpacity && !/\binfinite\b/.test(part))) continue;
        for (const sel of rule.selectors) {
          if (!reducedSelectors.has(sel)) {
            findings.push(`${rel}:${line}: @keyframes "${kfName}" on "${sel}" has no prefers-reduced-motion counterpart`);
          }
        }
      }
    }
  }
  assert.deepEqual(findings, []);
});
