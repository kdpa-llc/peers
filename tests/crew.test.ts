/**
 * Crew stylesheet checks (LOOK L2.3, task C4): all 16 shape/pose rules point to existing
 * pictures, hard-light blending is used, and no literal hex colour appears in crew.css.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const CSS_PATH = join(ROOT, "web", "styles", "crew.css");
const CREW_DIR = join(ROOT, "web", "crew");
const SHAPES = ["cube", "ball", "arch", "pebble"] as const;
const POSES = ["needs", "working", "replied", "quiet"] as const;

test("crew.css has one --crew-img rule for each of the 16 shape and pose pairs, and every file exists", () => {
  const css = readFileSync(CSS_PATH, "utf8");
  for (const shape of SHAPES) {
    for (const pose of POSES) {
      const re = new RegExp(`\\.crew\\.${shape}\\.${pose}\\s*\\{[^}]*--crew-img:\\s*url\\(["']?/web/crew/([^"')]+)["']?\\)`, "g");
      const matches = [...css.matchAll(re)];
      assert.equal(matches.length, 1, `expected exactly one --crew-img rule for .crew.${shape}.${pose}`);
      const filename = matches[0]![1]!;
      assert.ok(existsSync(join(CREW_DIR, filename)), `missing crew picture web/crew/${filename}`);
    }
  }
});

test("crew.css uses hard-light blending and contains no hex colour values", () => {
  const css = readFileSync(CSS_PATH, "utf8");
  assert.ok(css.includes("background-blend-mode: hard-light"), "crew.css must use background-blend-mode: hard-light");
  assert.doesNotMatch(css, /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/);
});
