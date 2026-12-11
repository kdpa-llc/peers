#!/usr/bin/env node
/**
 * Static check for CSS motion rules in web/styles/ (T6.1):
 * 1. No transition or animation shorter than 150 ms may animate opacity.
 * 2. Every @keyframes name used by a rule must have a counterpart inside a prefers-reduced-motion block.
 * 3. No transition may animate layout properties (width, height, top, left, margin, padding).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const STYLES_DIR = join(ROOT, "web", "styles");
const LAYOUT_RE = /(?<![a-z0-9-])(width|height|top|left|margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?)(?![a-z0-9-])/i;
const TIME_RE = /(?:^|[\s,])(\d*\.?\d+)(ms|s)(?=$|[\s,])/i;

function stripCommentsPreserveLines(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function lineAt(src, idx) {
  let line = 1;
  for (let i = 0; i < idx; i++) if (src[i] === "\n") line++;
  return line;
}

function normalizeSelector(sel) {
  return sel.replace(/\s+/g, " ").trim();
}

function resolveVars(val, vars, depth = 0) {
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
    const replacement = vars.has(name) ? vars.get(name) : fallback;
    out += replacement ? resolveVars(replacement, vars, depth + 1) : val.slice(idx, j);
    i = j;
  }
  return out;
}

function evalSimpleCalc(expr) {
  let hasTime = false;
  const converted = expr.replace(/(\d*\.?\d+)(ms|s)\b/gi, (_, n, unit) => {
    hasTime = true;
    return String(unit.toLowerCase() === "s" ? Number(n) * 1000 : Number(n));
  });
  if (!hasTime) return null;
  const tokens = converted.match(/\d*\.?\d+|[()+\-*/]/g);
  if (!tokens || tokens.join("") !== converted.replace(/\s+/g, "")) return null;
  let pos = 0;
  const parseExpr = () => {
    let v = parseTerm();
    while (pos < tokens.length && (tokens[pos] === "+" || tokens[pos] === "-")) {
      const op = tokens[pos++];
      const r = parseTerm();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const parseTerm = () => {
    let v = parseFactor();
    while (pos < tokens.length && (tokens[pos] === "*" || tokens[pos] === "/")) {
      const op = tokens[pos++];
      const r = parseFactor();
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const parseFactor = () => {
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

function parseMs(val, vars = new Map()) {
  let resolved = resolveVars(val, vars);
  let prev;
  do {
    prev = resolved;
    resolved = resolved.replace(/calc\(([^()]+)\)/gi, (full, inner) => {
      const ms = evalSimpleCalc(inner);
      return ms === null ? full : `${ms}ms`;
    });
  } while (resolved !== prev);
  const m = TIME_RE.exec(resolved);
  if (!m) return null;
  const num = Number(m[1]);
  return m[2].toLowerCase() === "s" ? num * 1000 : num;
}

function findMatchingBrace(src, openIdx) {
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

function parseBlocks(src, start = 0, end = src.length, ctx = { reduced: false }, out = { keyframes: [], rules: [] }) {
  let i = start;
  while (i < end) {
    while (i < end && /\s/.test(src[i])) i++;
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
      out.keyframes.push({ name, setsOpacity: /\bopacity\s*:/i.test(body), offset: i });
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

function parseDeclarations(body, bodyOffset) {
  const decls = [];
  const re = /(--[a-z0-9_-]+|[a-z-]+)\s*:\s*([^;{}]+)/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    decls.push({
      prop: m[1].toLowerCase(),
      value: m[2].trim(),
      offset: bodyOffset + m.index,
    });
  }
  return decls;
}

const cssFiles = readdirSync(STYLES_DIR)
  .filter((f) => f.endsWith(".css"))
  .sort()
  .map((f) => join(STYLES_DIR, f));

const keyframes = new Map();
const allRules = [];

for (const file of cssFiles) {
  const raw = readFileSync(file, "utf8");
  const clean = stripCommentsPreserveLines(raw);
  const parsed = parseBlocks(clean);
  for (const kf of parsed.keyframes) keyframes.set(kf.name, kf);
  for (const r of parsed.rules) allRules.push({ ...r, file, clean });
}

const customProps = new Map();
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

const REDUCED_ANIM_PROPS = new Set(["animation", "animation-name", "animation-duration"]);
const reducedSelectors = new Set();
for (const rule of allRules) {
  if (!rule.reduced) continue;
  const decls = parseDeclarations(rule.body, rule.bodyOffset);
  if (!decls.some((d) => REDUCED_ANIM_PROPS.has(d.prop))) continue;
  for (const sel of rule.selectors) reducedSelectors.add(sel);
}

const findings = [];

for (const rule of allRules) {
  const rel = relative(ROOT, rule.file);
  const decls = parseDeclarations(rule.body, rule.bodyOffset);
  const hasOpacityTransition = decls.some(
    (d) => d.prop === "transition" && /\b(opacity|all)\b/i.test(d.value),
  );

  for (const d of decls) {
    const line = lineAt(rule.clean, d.offset);

    if (d.prop === "transition" || d.prop === "transition-property") {
      for (const part of d.value.split(",")) {
        const lm = LAYOUT_RE.exec(part);
        if (lm) {
          findings.push(`${rel}:${line}: transition animates layout property "${lm[1]}" (${rule.selectors.join(", ")})`);
        }
        if (d.prop === "transition" && /\b(opacity|all)\b/i.test(part)) {
          const ms = parseMs(part, customProps);
          if (ms !== null && ms < 150) {
            findings.push(`${rel}:${line}: opacity transition is ${ms}ms (< 150ms) (${rule.selectors.join(", ")})`);
          }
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
        const tokens = part.trim().split(/\s+/);
        const kfName = tokens.find((t) => keyframes.has(t));
        if (!kfName) continue;
        const kf = keyframes.get(kfName);
        const ms = parseMs(part, customProps);
        if (kf.setsOpacity && ms !== null && ms < 150) {
          findings.push(`${rel}:${line}: opacity animation "${kfName}" is ${ms}ms (< 150ms) (${rule.selectors.join(", ")})`);
        }
        if (!rule.reduced) {
          for (const sel of rule.selectors) {
            if (!reducedSelectors.has(sel)) {
              findings.push(`${rel}:${line}: @keyframes "${kfName}" on "${sel}" has no prefers-reduced-motion counterpart`);
            }
          }
        }
      }
    }
  }
}

if (findings.length) {
  for (const f of findings) console.error(f);
  process.exit(1);
}
console.log("motion check: ok");
