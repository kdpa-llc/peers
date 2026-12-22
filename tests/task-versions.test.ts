import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Conflict } from "../src/vault/app.ts";
import { sha256 } from "../src/vault/files.ts";
import { makeVault } from "./helpers.ts";

const org = "Projects/Alpha/Tasks.org";
const md = "Projects/Alpha/Tasks.md";
const files = {
  [org]: "* TODO Parent\n** TODO Child\n",
  [md]: "- [ ] Order tea\n- [ ] Order tea\n",
};
const parent = { path: org, line: 1, title: "Parent" };
const tea = { path: md, line: 2, title: "Order tea" };
const hashes = { [org]: sha256(files[org]!), [md]: sha256(files[md]!) };

test("#19 a fresh descendant invalidates reviewed consent even with the same parent at the same line", async () => {
  const fx = await makeVault({ files });
  try {
    const latest = files[org] + "** TODO A child written after review\n";
    writeFileSync(join(fx.root, org), latest);
    assert.throws(() => fx.app.actOnTask({ ...parent, action: "delete", force: true, expect_hashes: hashes }), Conflict);
    assert.equal(readFileSync(join(fx.root, org), "utf8"), latest);
    const result = fx.app.actOnTasksBatch({ items: [parent, tea], action: "delete", force: true, expect_hashes: hashes });
    assert.deepEqual(result.confirmed, [tea]);
    assert.equal(result.applied, 1);
    assert.equal(result.failed[0]?.path, org);
    assert.equal(readFileSync(join(fx.root, org), "utf8"), latest);
    assert.equal(readFileSync(join(fx.root, md), "utf8"), "- [ ] Order tea\n");
    assert.equal(result.undo.length, 1);
    assert.equal(result.undo[0]!.path, md);
  } finally { await fx.close(); }
});

test("#19 a missing file version blocks its deletion and versioned consent only applies once", async () => {
  const fx = await makeVault({ files });
  try {
    const result = fx.app.actOnTasksBatch({ action: "delete", items: [parent, tea], force: true, expect_hashes: { [org]: hashes[org]! } });
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0]?.path, md);
    assert.deepEqual(result.confirmed, [parent]);
    assert.equal(readFileSync(join(fx.root, md), "utf8"), files[md]);
    assert.equal(readFileSync(join(fx.root, org), "utf8").trim(), "");
    assert.throws(() => fx.app.actOnTask({ ...parent, action: "delete", force: true, expect_hashes: hashes }), Conflict);
  } finally { await fx.close(); }
});
