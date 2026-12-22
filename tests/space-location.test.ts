import { test } from "node:test";
import assert from "node:assert/strict";
import { spaceLocation } from "../web/lib/space-location.ts";

const hash = "a1".repeat(32);

test("contract #21: a Space line refers to one exact file version", () => {
  for (const line of [1, 5194, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(spaceLocation({ line, hash }), { line, hash });
  }
});

test("contract #21: unversioned and malformed locations are plain page links", () => {
  for (const value of [
    undefined, null, [], false, "", { line: 5 }, { hash }, Object.create({ line: 1, hash }),
    { line: 1, hash, text: "untrusted" },
    ...[0, -1, Infinity, NaN, "42", {}, [1], 2.5, Number.MAX_SAFE_INTEGER + 1].map(line => ({ line, hash })),
    ...[undefined, {}, hash + "\n", hash.toUpperCase(), hash.slice(1), "g".repeat(64), "0"].map(hash => ({ line: 1, hash })),
  ]) assert.equal(spaceLocation(value), undefined);
});
