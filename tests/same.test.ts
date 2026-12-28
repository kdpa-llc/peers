import assert from "node:assert/strict";
import { test } from "node:test";
import { same, unchanged } from "../web/lib/same.ts";
import { Store } from "../web/lib/store.ts";

test("same compares JSON values by content", () => {
  const tree = () => ({ name: "", children: [{ name: "A.md", size: 1 }, { name: "B", children: [] }], none: null });
  assert.ok(same(tree(), tree()));
  assert.ok(same({ a: 1, b: 2 }, { b: 2, a: 1 }), "the order of keys does not matter");
  for (const [a, b] of [[[1, 2], [2, 1]], [[1], [1, 2]], [[], {}], [{}, null], [{ a: undefined }, {}], [{ a: undefined }, { b: undefined }],
    [{ a: 1 }, { a: "1" }], [{ a: { b: [1] } }, { a: { b: [2] } }], [null, undefined], [0, false], ["", null]]) {
    assert.equal(same(a, b), false, JSON.stringify([a, b]));
    assert.equal(same(b, a), false, JSON.stringify([b, a]));
  }
});

test("a refresh tells listeners only about the values that changed", async () => {
  type S = { tree: { name: string }[]; apps: string[]; count: number };
  const store = new Store<S>({ tree: [{ name: "A" }], apps: ["x"], count: 1 });
  const heard: string[][] = [];
  store.on(null, (_s, changed) => { heard.push([...changed]); });
  const before = store.get();
  store.set(unchanged(before, { tree: [{ name: "A" }], apps: ["x"], count: 1 }));
  await Promise.resolve();
  assert.deepEqual(heard, []);
  assert.equal(store.get(), before);
  store.set(unchanged(store.get(), { tree: [{ name: "A" }], apps: ["y"] }));
  await Promise.resolve();
  assert.deepEqual(heard, [["apps"]]);
  assert.equal(store.get().tree, before.tree);
});
