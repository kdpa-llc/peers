import assert from "node:assert/strict";
import { symlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../src/vault/files.ts";
import { checkSpace } from "../src/vault/spaces.ts";
import { botFor, makeVault } from "./helpers.ts";

const project = "Projects/Alpha";
const root = project + "/Space";
const entry = root + "/index.html";
const plan = project + "/Plan.md";
const work = project + "/Work.org";
const bytes = "# Plan\r\n\r\nGâteau.\r\n";
const task = "* TODO Cake\n";
const hash = sha256(bytes);
const other = sha256(task);
function card(id: string, from: string, hashes?: string): string {
  return '<section data-card="' + id + '" data-from="' + from + '"'
    + (hashes === undefined ? "" : ' data-source-hashes="' + hashes + '"') + '><h2>Review</h2></section>';
}
function files(cards: string) {
  return {
    [plan]: bytes, [work]: task,
    [root + "/peers.app.json"]: JSON.stringify({ name: "Alpha", space: true, reads: [project + "/**"] }),
    [entry]: '<!doctype html><html><head><meta name="peers-status" content="Ready">'
      + '<link rel="stylesheet" href="_peers/kit.css"><script src="_peers/peers.js"></script>'
      + '<script src="_peers/kit.js"></script></head><body><main class="pk-space">' + cards + '</main></body></html>',
  };
}

test("#29 full note bytes override misleading times, absent evidence keeps the time rule", async () => {
  const two = plan + "#Plan; " + work;
  const fx = await makeVault({ files: files([
    card("exact", two, hash + "; " + other), card("legacy", plan),
    card("changed", plan, sha256(bytes.replaceAll("\r\n", "\n"))), card("wrong-order", two, other + ";" + hash),
    card("short", two, hash), card("missing", plan, ""), card("invalid", plan, hash.toUpperCase()),
    card("repeat", plan + "#Plan;" + plan, hash + ";" + hash),
    card("raw", plan).replace("><h2", " data-source-hashes=" + hash + "><h2"),
    card("bare", plan).replace("><h2", " data-source-hashes><h2"),
    card("duplicate", plan, hash).replace("><h2", " DATA-SOURCE-HASHES='" + hash + "'><h2"),
    card("caption", plan).replace("><h2", ' title="example data-source-hashes=missing"><h2'),
  ].join("")) });
  try {
    for (const newer of [true, false]) {
      const check = checkSpace(fx.root, { root, entry }, {
        canRead: () => true,
        updatedAt: p => p === entry ? "2026-01-02" : newer ? "2026-01-03" : "2026-01-01",
      });
      assert.deepEqual(check.problems, []);
      assert.deepEqual(check.cards.map(c => c.stale), [false, newer, true, true, true, true, true, false, false, true, true, newer]);
      assert.ok(!JSON.stringify(check).includes(hash));
    }
  } finally { await fx.close(); }
});

test("#29 cached evidence respects backdated saves, late layout changes, manifest reads and symlinks", async () => {
  const fx = await makeVault({ files: files(card("task", work, other)) });
  try {
    const app = fx.app;
    const path = join(fx.root, work);
    const bot = botFor(app, project);
    const check = () => app.spaceReport(bot).check;
    const stamp = new Date("2026-01-01T12:00:00Z");
    utimesSync(path, stamp, stamp);
    fx.app.files.touch(work);
    assert.equal(check().cards[0]!.stale, false);
    writeFileSync(path, task.replace("Cake", "Soup"));
    utimesSync(path, stamp, stamp);
    assert.equal(check().cards[0]!.stale, true);
    writeFileSync(path, task);
    const later = new Date("2029-10-05T15:00:00Z");
    utimesSync(path, later, later);
    assert.equal(check().cards[0]!.stale, false);
    app.updateLayout({ ...app.layout, hidden: [work] });
    assert.ok(check().problems.some(p => p.code === "from-unread"));
    app.updateLayout({ ...app.layout, hidden: [] });
    assert.equal(check().ok, true);
    const manifest = join(fx.root, root, "peers.app.json");
    writeFileSync(manifest, JSON.stringify({ space: true }));
    assert.ok(check().problems.some(p => p.code === "from-unread"));
    writeFileSync(manifest, JSON.stringify({ space: true, reads: [work] }));
    assert.equal(check().ok, true);
    rmSync(path);
    symlinkSync(join(fx.root, plan), path);
    assert.ok(check().problems.some(p => p.code === "from-missing"));
  } finally { await fx.close(); }
});
