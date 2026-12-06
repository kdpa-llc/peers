/**
 * Agent colours (LOOK L1.2, task C2): 12 names, stored colours preserved,
 * schema enum, CSS tokens and client COLOR_VAR stay in sync.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COLORS, colorFor, validateDef } from "../src/vault/bots.ts";

const ROOT = join(import.meta.dirname, "..");

test("COLORS has 12 names in the specified order", () => {
  assert.equal(COLORS.length, 12);
  assert.deepEqual(
    COLORS.slice(0, 8),
    ["teal", "indigo", "amber", "rose", "green", "violet", "slate", "orange"],
  );
  assert.deepEqual(
    COLORS.slice(8),
    ["red", "sky", "brown", "yellow"],
  );
});

test("validateDef accepts all 12 colours and rejects unknown ones", () => {
  const base = { id: "bot-test-123", name: "Test" };
  assert.equal(validateDef({ ...base, color: "orange" }).color, "orange");
  for (const color of COLORS) {
    assert.equal(validateDef({ ...base, color }).color, color);
  }
  assert.throws(() => validateDef({ ...base, color: "purple" }), /invalid color/);
});

test("colorFor returns valid deterministic colours including all four new ones", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const path = `Projects/P${i}`;
    const c1 = colorFor(path);
    const c2 = colorFor(path);
    assert.ok((COLORS as readonly string[]).includes(c1), `unexpected color ${c1}`);
    assert.equal(c1, c2);
    seen.add(c1);
  }
  for (const added of ["red", "sky", "brown", "yellow"]) {
    assert.ok(seen.has(added), `expected ${added} to appear among 200 paths`);
  }
});

test("a stored colour in validateDef wins over colorFor(path)", () => {
  let path = "Projects/P0";
  for (let i = 0; i < 100; i++) {
    const candidate = `Projects/P${i}`;
    if (colorFor(candidate) !== "teal") {
      path = candidate;
      break;
    }
  }
  assert.notEqual(colorFor(path), "teal");
  const def = validateDef({ id: "bot-test-123", name: "Test", path, color: "teal" });
  assert.equal(def.color, "teal");
});

test("tokens.css and web/state.ts define all 12 crew colours", () => {
  const tokensCss = readFileSync(join(ROOT, "web", "styles", "tokens.css"), "utf8");
  const stateTs = readFileSync(join(ROOT, "web", "state.ts"), "utf8");
  for (const name of COLORS) {
    assert.ok(tokensCss.includes(`--hue-${name}:`), `tokens.css missing --hue-${name}:`);
    assert.ok(stateTs.includes(`${name}: "var(--hue-${name})"`), `state.ts missing ${name}: "var(--hue-${name})"`);
  }
});

test("docs/specs/bot.schema.json colour enum equals COLORS", () => {
  const schema = JSON.parse(readFileSync(join(ROOT, "docs", "specs", "bot.schema.json"), "utf8"));
  assert.deepEqual(schema.properties.color.enum, [...COLORS]);
});
