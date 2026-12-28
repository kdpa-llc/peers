/**
 * CONTRACT_TESTS #3: the web client never parses vault content as HTML. Checked by
 * scanning the client source for every API that turns a string into markup or code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..", "web");
const BANNED = [
  /\.innerHTML\b/, /\.outerHTML\b/, /insertAdjacentHTML/, /\bDOMParser\b/, /createContextualFragment/,
  /\bsrcdoc\b/, /document\.write/, /\beval\s*\(/, /new\s+Function\s*\(/, /setAttribute\(\s*["']style["']/,
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|js|html)$/.test(name) ? [p] : [];
  });
}

test("no HTML-parsing or code-evaluating API appears in the web client (#3)", () => {
  const offenders: string[] = [];
  const shared = ["markdown", "wiki"].map(name => join(WEB, "..", "src", "vault", name + ".ts"));
  for (const file of [...files(WEB), ...shared]) {
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const pattern of BANNED) if (pattern.test(text)) offenders.push(`${file}: ${pattern}`);
  }
  assert.deepEqual(offenders, []);
});

test("index.html has no inline script or style", () => {
  const html = readFileSync(join(WEB, "index.html"), "utf8");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
  assert.doesNotMatch(html, /<style\b|style=/);
});

test("responsive.css carries no dead .chat-expand-inline selector and TECHNICAL.md documents Duo headers & menus", () => {
  const responsive = readFileSync(join(WEB, "styles", "responsive.css"), "utf8");
  assert.doesNotMatch(responsive, /\.chat-expand-inline\b/);
  const technical = readFileSync(join(WEB, "..", "docs", "design", "TECHNICAL.md"), "utf8");
  assert.match(technical, /pageHeaderFor\(mode,\s*coverRailOwned\)/);
  assert.match(technical, /placeOverlayInDuo/);
});
