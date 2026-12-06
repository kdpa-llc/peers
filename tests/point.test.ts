import assert from "node:assert/strict";
import { test } from "node:test";
import { locate } from "../src/vault/annotations.ts";
import { blockQuote } from "../web/lib/point.ts";

test("C16.3: a block anchor quotes only its own lines and keeps both neighbours", () => {
  const source = "Same **paragraph**.\n\nAn earlier block names [[Mars|the planet]].\n\nSame **paragraph**.\n\nA later block.\n";
  const quote = blockQuote(source, "Point.md", [5, 5]);
  assert.deepEqual(quote, {
    exact: "Same paragraph.",
    prefix: "Same paragraph. An earlier block names the planet.",
    suffix: "A later block.",
  });
  assert.deepEqual(locate("Inserted above.\n\n" + source, quote, "markdown", true), [7, 7]);
  assert.equal(locate(source.replace(/Same \*\*paragraph\*\*\.\n\nA later/, "A rewrite.\n\nA later"), quote, "markdown", true), undefined);
});

test("C16.3: an Org table row can carry context without quoting its rules", () => {
  const source = "| Head | Value |\n|------+-------|\n| Same | 1 |\n| Other | 2 |\n| Same | 1 |\n";
  const quote = blockQuote(source, "Point.org", [5, 5]);
  assert.deepEqual(quote, { exact: "Same 1", prefix: "Head Value Same 1 Other 2", suffix: "" });
  assert.deepEqual(locate("New line.\n" + source, quote, "org", true), [6, 6]);
});
