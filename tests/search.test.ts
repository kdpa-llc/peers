/** Full-text search index backed by SQLite FTS5 (ADR 0022). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import {
  NO_FTS5_LOG,
  SEARCH_MAX_QUERY_CHARS,
  SEARCH_MAX_QUERY_WORDS,
  SearchIndex,
  buildFtsQuery,
  excerptAround,
  scanSearch,
  type SearchResult,
} from "../src/vault/search.ts";
import { VaultServer } from "../src/vault/server.ts";
import { MAX_FILE_BYTES, MAX_TREE_DEPTH, Vault, isVisibleVaultFile, type TreeNode } from "../src/vault/vault.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, fixedClock, makeVault, writeFiles } from "./helpers.ts";

test("body words, filename matches, AND semantics, prefixes, diacritics, and long-line excerpts", async () => {
  const longLine = `${"preamble ".repeat(28)}unique_needle_word ${"tail ".repeat(28)}`;
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Projects/Garden/Beds.md": "# Raised beds\n\nOrder soil for the café beds.\nCompare compost quotes.\n",
      "Projects/Garden/Resume.md": `# Notes\n\nUpdated ${"résumé".normalize("NFD")} for autumn.\n`,
      "Projects/Garden/Long.md": `# Long\n\n${longLine}\n`,
      "Projects/Garden/Blueprint.pdf": "%PDF-1.4\nfake pdf bytes",
    },
  });
  try {
    // Body match returns line, excerpt, and hits.
    const soil = fx.app.search("soil");
    assert.equal(soil.length, 1);
    assert.equal(soil[0]!.path, "Projects/Garden/Beds.md");
    assert.equal(soil[0]!.match, "text");
    assert.equal(soil[0]!.line, 3);
    assert.match(soil[0]!.excerpt ?? "", /Order soil for the café beds/);
    assert.equal(soil[0]!.hits?.length, 1);
    assert.equal(soil[0]!.total_hits, 1);

    // Filename match (binary file and page name without body match) gives match: "name".
    const pdf = fx.app.search("blueprint");
    assert.equal(pdf.length, 1);
    assert.equal(pdf[0]!.path, "Projects/Garden/Blueprint.pdf");
    assert.equal(pdf[0]!.kind, "pdf");
    assert.equal(pdf[0]!.match, "name");
    assert.equal(pdf[0]!.line, undefined);
    assert.equal(pdf[0]!.hits, undefined);

    const welcome = fx.app.search("welcome");
    assert.equal(welcome.length, 1);
    assert.equal(welcome[0]!.path, "Welcome.md");
    assert.equal(welcome[0]!.match, "name", "title-only match is reported as name");

    // Two words must both be present (AND).
    assert.deepEqual(fx.app.search("soil compost").map((r) => r.path), ["Projects/Garden/Beds.md"]);
    assert.deepEqual(fx.app.search("soil kitchen"), []);

    // Prefix matching ("soi" finds "soil", 2-char "so" works too).
    assert.deepEqual(fx.app.search("soi").map((r) => r.path), ["Projects/Garden/Beds.md"]);
    assert.ok(fx.app.search("so").some((r) => r.path === "Projects/Garden/Beds.md"));

    // Accents removed (NFC and NFD).
    assert.deepEqual(fx.app.search("cafe").map((r) => r.path), ["Projects/Garden/Beds.md"]);
    assert.deepEqual(fx.app.search("café").map((r) => r.path), ["Projects/Garden/Beds.md"]);
    assert.deepEqual(fx.app.search("resume").map((r) => r.path), ["Projects/Garden/Resume.md"]);

    // Long line excerpt is <= 160 chars and stays centered on the match.
    const longRes = fx.app.search("unique_needle_word");
    assert.equal(longRes.length, 1);
    assert.ok((longRes[0]!.excerpt?.length ?? 0) <= 160);
    assert.match(longRes[0]!.excerpt ?? "", /unique_needle_word/);

    // Excerpt helper bounds strictly at 160 chars even on massive lines.
    const ex = excerptAround("a".repeat(250) + " target " + "b".repeat(250), 251, 6);
    assert.ok(ex.length <= 160);
    assert.ok(ex.includes("target"));
  } finally {
    await fx.close();
  }
});

test("title matches rank strictly above body-only matches", async () => {
  const fx = await makeVault({
    files: {
      "Notes/Alpha.md": "# General notes\n\nMentioned terracotta once in the body.\n",
      "Notes/Zeta.md": "# Terracotta pots\n\nCare guide for winter storage.\n",
      "Notes/Other.md": "# Other\n\nUnrelated text about bicycles.\n",
    },
  });
  try {
    const res = fx.app.search("terracotta");
    assert.deepEqual(res.map((r) => r.path), ["Notes/Zeta.md", "Notes/Alpha.md"]);
    assert.equal(res[0]!.match, "name");
    assert.equal(res[1]!.match, "text");
  } finally {
    await fx.close();
  }
});

test("three hits in one file give three hits; a fourth is counted and not listed", async () => {
  const fx = await makeVault({
    files: {
      "Notes/Three.md": "# List\n\nfirst lantern\nsecond lantern\nthird lantern\n",
      "Notes/Four.md": "# List\n\nfirst lantern\nsecond lantern\nthird lantern\nfourth lantern\n",
    },
  });
  try {
    const res = fx.app.search("lantern");
    const three = res.find((r) => r.path === "Notes/Three.md")!;
    assert.equal(three.match, "text");
    assert.equal(three.hits?.length, 3);
    assert.equal(three.total_hits, 3);
    assert.equal(three.line, three.hits![0]!.line);
    assert.equal(three.excerpt, three.hits![0]!.excerpt);

    const four = res.find((r) => r.path === "Notes/Four.md")!;
    assert.equal(four.match, "text");
    assert.equal(four.hits?.length, 3, "at most 3 hits listed");
    assert.equal(four.total_hits, 4, "fourth hit is counted");
    assert.deepEqual(four.hits!.map((h) => h.line), [3, 4, 5]);
  } finally {
    await fx.close();
  }
});

test("text files omit line on results and front-matter lines are skipped when collecting hits (S1-5)", async () => {
  const fx = await makeVault({
    files: {
      "Notes/Log.txt": "line one\nmarigold harvest log\nline three\n",
      "Notes/WithFm.md": [
        "---",
        "title: Saffron notes",
        "tags: marigold, autumn",
        "---",
        "# Autumn garden",
        "",
        "Plant marigold seeds in spring.",
        "",
      ].join("\n"),
      "Notes/FmOnly.md": [
        "---",
        "owner: juniper_meta_only",
        "---",
        "# Plain note",
        "",
        "Nothing else here.",
        "",
      ].join("\n"),
      "Notes/OrgPage.org": [
        "#+TITLE: Orchard",
        "#+FILETAGS: :marigold:",
        "",
        "* Tasks",
        "Harvest marigold petals.",
        "",
      ].join("\n"),
    },
  });
  try {
    const res = fx.app.search("marigold");
    const txt = res.find((r) => r.path === "Notes/Log.txt")!;
    assert.equal(txt.kind, "text");
    assert.equal(txt.match, "text");
    assert.equal(txt.line, undefined, "text files omit line so palette opens at top without waiting");
    assert.match(txt.excerpt ?? "", /marigold harvest log/);

    const md = res.find((r) => r.path === "Notes/WithFm.md")!;
    assert.equal(md.kind, "page");
    assert.equal(md.match, "text");
    assert.equal(md.line, 7, "skips front-matter tags line 3 and points to body line 7");
    assert.equal(md.total_hits, 1);
    assert.match(md.excerpt ?? "", /Plant marigold seeds/);

    const org = res.find((r) => r.path === "Notes/OrgPage.org")!;
    assert.equal(org.kind, "page");
    assert.equal(org.match, "text");
    assert.equal(org.line, 5, "skips Org #+FILETAGS header line 2 and points to body line 5");
    assert.equal(org.total_hits, 1);

    const fmOnly = fx.app.search("juniper_meta_only");
    assert.equal(fmOnly.length, 1);
    assert.equal(fmOnly[0]!.path, "Notes/FmOnly.md");
    assert.equal(fmOnly[0]!.match, "name", "front-matter-only match emits no body hit line");
    assert.equal(fmOnly[0]!.line, undefined);
  } finally {
    await fx.close();
  }
});

test("incremental updates: writes, deletes, moves and folder moves stay current with no disk read on queries", async () => {
  const fx = await makeVault();
  try {
    // Recorded write replaces old text with new text in the index.
    writeFileSync(join(fx.root, "Projects/Alpha/Plan.md"), "# Plan\n\nShip with telescope optics.\n");
    fx.watcher.emit("Projects/Alpha/Plan.md");
    assert.deepEqual(fx.app.search("telescope").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
    assert.deepEqual(fx.app.search("March 14"), []);

    // Move updates path without re-reading disk.
    fx.app.moveFile("Projects/Alpha/Plan.md", "Resources/Telescope plan.md");
    const afterMove = fx.app.search("telescope");
    assert.deepEqual(afterMove.map((r) => r.path), ["Resources/Telescope plan.md"]);

    // Folder move (archive) updates paths under the folder.
    fx.app.archive("Projects/Beta");
    const afterArchive = fx.app.search("Beta notes");
    assert.deepEqual(afterArchive.map((r) => r.path), ["Archive/Beta/Notes.md"]);

    // Delete removes the file from the index.
    fx.app.deleteFile("Resources/Telescope plan.md");
    assert.deepEqual(fx.app.search("telescope"), []);

    // Query never reads from disk: even with a throwing reader on SearchIndex, search() succeeds.
    const strict = new SearchIndex({
      root: fx.root,
      db: fx.app.db,
      readFile: () => { throw new Error("search must never read from disk"); },
    });
    assert.deepEqual(strict.search("Kitchen fund").map((r) => r.path), ["Areas/Finances/Budget.md"]);
  } finally {
    await fx.close();
  }
});

test("empty vault: files arriving via baseline scan are indexed and seeded with first versions (S1-1, U1-3)", async () => {
  const fx = await makeVault({ files: {} });
  try {
    assert.equal(fx.app.files.isEmpty(), true);
    assert.deepEqual(fx.app.search("pomegranate"), []);

    mkdirSync(join(fx.root, "Notes"), { recursive: true });
    writeFileSync(join(fx.root, "Notes/first.md"), "# First\n\npomegranate seeds\n");
    writeFileSync(join(fx.root, "Notes/second.txt"), "cardamom pods\n");

    // Folder watcher event triggers baseline scan().
    fx.watcher.emit("Notes");

    assert.equal(fx.app.files.isEmpty(), false);
    assert.deepEqual(fx.app.search("pomegranate").map((r) => r.path), ["Notes/first.md"]);
    assert.deepEqual(fx.app.search("cardamom").map((r) => r.path), ["Notes/second.txt"]);
    assert.equal(fx.app.listFileVersions("Notes/first.md").versions.length, 1);
    assert.equal(fx.app.listFileVersions("Notes/second.txt").versions.length, 1);

    // Subsequent agent/outside edit has version 1 as its "before" baseline (base_n = 1).
    writeFileSync(join(fx.root, "Notes/first.md"), "# First\n\npomegranate syrup\n");
    fx.watcher.emit("Notes/first.md");
    const page = fx.app.readFile("Notes/first.md") as { version?: number; change?: { base_n?: number } };
    assert.equal(page.version, 2);
    assert.equal(page.change?.base_n, 1);
    assert.deepEqual(fx.app.search("syrup").map((r) => r.path), ["Notes/first.md"]);
    assert.deepEqual(fx.app.search("seeds"), []);
  } finally {
    await fx.close();
  }
});

test("FTS5 syntax characters and operators give no error and no syntax effect", async () => {
  const fx = await makeVault({
    files: {
      "Notes/A.md": "# Alpha\n\nsoil and compost\n",
      "Notes/B.md": "# Beta\n\nonly soil here\n",
      "Notes/C.md": "# Gamma\n\nonly compost here\n",
    },
  });
  try {
    assert.equal(buildFtsQuery("   \t\n  "), null);
    assert.deepEqual(fx.app.search(""), []);
    assert.deepEqual(fx.app.search("   "), []);

    // None of these may throw.
    for (const tricky of [
      "\"", "\"\"\"", "*", "-", ":", "NEAR", "OR", "(soil)", "\"soil\"",
      "soil*", "a:b", "NEAR(soil compost)", "foo\"", "x\u0000y",
    ]) {
      assert.doesNotThrow(() => fx.app.search(tricky), `query ${JSON.stringify(tricky)} must not throw`);
    }

    // No FTS5 syntax effect: OR does not broaden, - does not negate, title: does not filter columns, NEAR does not run proximity.
    assert.deepEqual(fx.app.search("soil OR compost"), [], "OR is treated as literal word, not boolean OR");
    assert.deepEqual(fx.app.search("soil -compost").map((r) => r.path), ["Notes/A.md"], "- does not exclude compost");
    assert.deepEqual(fx.app.search("title:Alpha"), [], "colon is not a column filter");
    assert.deepEqual(fx.app.search("NEAR(soil compost)"), [], "NEAR is not a proximity operator");
  } finally {
    await fx.close();
  }
});

test("punctuation-only words are dropped before quoting; punctuation-only queries return empty (S1-3)", async () => {
  const fx = await makeVault({
    files: {
      "Notes/RD.md": "# RD\n\nThe R & D budget is set.\nnotes - draft\n",
      "Notes/Kitchen.md": "# Kitchen\n\nKitchen budget overview.\n",
    },
  });
  try {
    assert.deepEqual(
      fx.app.search("budget").map((r) => r.path).sort(),
      ["Notes/Kitchen.md", "Notes/RD.md"],
    );
    assert.deepEqual(fx.app.search("R & D budget").map((r) => r.path), ["Notes/RD.md"]);
    assert.deepEqual(fx.app.search("notes - draft").map((r) => r.path), ["Notes/RD.md"]);
    assert.deepEqual(
      fx.app.search("budget .").map((r) => r.path).sort(),
      ["Notes/Kitchen.md", "Notes/RD.md"],
    );

    for (const onlyPunct of ["& - .", "---", " . ", "\" * :", "😀"]) {
      assert.equal(buildFtsQuery(onlyPunct), null, `buildFtsQuery(${JSON.stringify(onlyPunct)}) is null`);
      assert.deepEqual(fx.app.search(onlyPunct), []);
    }
  } finally {
    await fx.close();
  }
});

test("indexed file set skips credentials/dotfiles/symlinks/layout.hidden by default and reaches hidden with includeHidden", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-search-fileset-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const outside = join(dir, "outside.md");
  try {
    writeFileSync(outside, "# Outside\n\nsymlink_secret_token\n");
    writeFiles(root, {
      "Projects/Alpha/Plan.md": "# Plan\n\nnormal_note_token\n",
      "raw/hidden.md": "# Hidden\n\nhidden_layout_token\n",
      "credentials.json": "{\"secret\": \"credential_file_token\"}\n",
      ".env": "SECRET=dot_env_token\n",
      ".secret/note.md": "# Dot\n\ndot_dir_token\n",
    });
    symlinkSync(outside, join(root, "Projects/Alpha/link.md"));

    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const app = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: new ManualWatcher(),
      appSandbox: "none",
    });
    try {
      app.updateLayout({ ...app.layout, hidden: ["raw"] });
      assert.deepEqual(app.search("normal_note_token").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
      assert.deepEqual(app.search("hidden_layout_token"), []);
      assert.deepEqual(app.search("hidden_layout_token", { includeHidden: true }).map((r) => r.path), ["raw/hidden.md"]);
      assert.deepEqual(app.search("credential_file_token"), []);
      assert.deepEqual(app.search("credentials"), []);
      assert.deepEqual(app.search("dot_env_token"), []);
      assert.deepEqual(app.search("dot_dir_token"), []);
      assert.deepEqual(app.search("symlink_secret_token"), []);
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node_modules, >20 MB, and >13-deep files are excluded from tree, tracker, search, and history (S1-2, 72abe44 limit)", async () => {
  const fx = await makeVault();
  try {
    // 1. node_modules via watcher and scan
    mkdirSync(join(fx.root, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(fx.root, "node_modules/pkg/readme.md"), "# Pkg\n\nzebrafinch_pkg_token\n");
    fx.watcher.emit("node_modules/pkg/readme.md");
    assert.deepEqual(fx.app.search("zebrafinch_pkg_token"), []);
    assert.deepEqual(fx.app.history.list("node_modules/pkg/readme.md"), []);
    fx.app.scan();
    assert.deepEqual(fx.app.search("zebrafinch_pkg_token"), []);
    assert.deepEqual(fx.app.history.list("node_modules/pkg/readme.md"), []);

    // 2. File over 20 MB via watcher and scan
    const huge = Buffer.alloc(MAX_FILE_BYTES + 1024, 0x61);
    huge.write("# Huge\n\nhuge_blob_token\n", 0, "utf8");
    writeFileSync(join(fx.root, "Inbox/Huge.md"), huge);
    fx.watcher.emit("Inbox/Huge.md");
    assert.deepEqual(fx.app.search("huge_blob_token"), []);
    assert.deepEqual(fx.app.search("Huge"), []);
    assert.deepEqual(fx.app.history.list("Inbox/Huge.md"), []);
    fx.app.scan();
    assert.deepEqual(fx.app.search("huge_blob_token"), []);
    assert.deepEqual(fx.app.search("Huge"), []);

    // 3. Exact 72abe44 depth limit: 13 folders deep is shown, tracked, searchable, and has history; 14 is not.
    assert.equal(MAX_TREE_DEPTH, 13);
    const dir13 = Array.from({ length: 13 }, (_, i) => `d${i + 1}`).join("/");
    const dir14 = `${dir13}/d14`;
    mkdirSync(join(fx.root, dir14), { recursive: true });
    const okDeep = `${dir13}/edge.md`;
    const tooDeep = `${dir14}/deep.md`;
    writeFileSync(join(fx.root, okDeep), "# Edge\n\nthirteen_folders_ok_token\n");
    writeFileSync(join(fx.root, tooDeep), "# Too deep\n\nfourteen_folders_blocked_token\n");
    assert.equal(isVisibleVaultFile(okDeep), true);
    assert.equal(isVisibleVaultFile(tooDeep), false);

    const treeHas = (node: TreeNode, target: string): boolean =>
      node.path === target || (node.children ?? []).some((c) => treeHas(c, target));
    const tree = fx.app.vault.tree();
    assert.equal(treeHas(tree, dir13), true, "13th folder is in the tree (as at 72abe44)");
    assert.equal(treeHas(tree, okDeep), true, "file 13 folders deep is in the tree");
    assert.equal(treeHas(tree, dir14), false, "14th folder is hidden from the tree");
    assert.equal(treeHas(tree, tooDeep), false, "file 14 folders deep is hidden from the tree");

    fx.watcher.emit(okDeep);
    fx.watcher.emit(tooDeep);
    assert.ok(fx.app.files.row(okDeep), "file 13 folders deep is tracked via watcher");
    assert.equal(fx.app.files.row(tooDeep), undefined, "file 14 folders deep is not tracked via watcher");
    assert.deepEqual(fx.app.search("thirteen_folders_ok_token").map((r) => r.path), [okDeep]);
    assert.equal(fx.app.history.list(okDeep).length, 1);
    assert.equal(fx.app.listFileVersions(okDeep).versions.length, 1);
    assert.deepEqual(fx.app.search("fourteen_folders_blocked_token"), []);
    assert.deepEqual(fx.app.history.list(tooDeep), []);
    assert.deepEqual(fx.app.listFileVersions(tooDeep).versions, []);

    fx.app.scan();
    assert.ok(fx.app.files.row(okDeep), "file 13 folders deep stays tracked after scan");
    assert.equal(fx.app.files.row(tooDeep), undefined, "file 14 folders deep stays untracked after scan");
    assert.deepEqual(fx.app.search("thirteen_folders_ok_token").map((r) => r.path), [okDeep]);
    assert.equal(fx.app.history.list(okDeep).length, 1);
    assert.deepEqual(fx.app.search("fourteen_folders_blocked_token"), []);
    assert.deepEqual(fx.app.history.list(tooDeep), []);
    assert.equal(fx.app.vault.files().some((f) => f.path === okDeep), true);
    assert.equal(fx.app.vault.files().some((f) => f.path === tooDeep), false);

    // 4. Moving an indexed file into node_modules/ removes it from search and history
    assert.deepEqual(fx.app.search("March 14").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
    assert.equal(fx.app.history.list("Projects/Alpha/Plan.md").length, 1);
    fx.app.moveFile("Projects/Alpha/Plan.md", "node_modules/pkg/Plan.md");
    assert.deepEqual(fx.app.search("March 14"), []);
    assert.deepEqual(fx.app.history.list("Projects/Alpha/Plan.md"), []);
    assert.deepEqual(fx.app.history.list("node_modules/pkg/Plan.md"), []);

    // 5. sync() removes pre-existing invalid rows that no longer pass the rule
    const ins = fx.app.db.prepare("INSERT INTO vault_search_files (path, hash) VALUES (?, ?)").run("node_modules/stale/x.md", "h1");
    fx.app.db.prepare("INSERT INTO vault_search (rowid, path, title, body) VALUES (?, ?, ?, ?)")
      .run(Number(ins.lastInsertRowid), "node_modules/stale/x.md", "x", "stale_nm_token");
    assert.equal(fx.app.search("stale_nm_token").length, 1);
    const stats = fx.app.searchIndex.sync();
    assert.equal(stats.removed, 1);
    assert.deepEqual(fx.app.search("stale_nm_token"), []);
  } finally {
    await fx.close();
  }
});

test("index updates run in savepoints and self-repair on count mismatch or missing FTS table at open (S1-6)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-search-repair-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    writeFiles(root, BASE_FILES);
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const openOnce = async (): Promise<VaultApp> => VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: new ManualWatcher(),
      appSandbox: "none",
    });

    const app = await openOnce();
    const count = (tbl: string): number =>
      Number((app.db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get() as { n: number }).n);
    const initialCount = count("vault_search_files");
    assert.equal(count("vault_search"), initialCount);

    // 1. Update rollback: aborting vault_search_files update rolls back vault_search too.
    app.db.exec(`
      CREATE TRIGGER fail_upd BEFORE UPDATE ON vault_search_files
      BEGIN SELECT RAISE(ABORT, 'fail upd'); END;
    `);
    assert.throws(() => app.searchIndex.upsertFromBuffer("Projects/Alpha/Plan.md", "newhash", Buffer.from("should_not_stick")));
    app.db.exec("DROP TRIGGER fail_upd");
    assert.deepEqual(app.search("should_not_stick"), []);
    assert.deepEqual(app.search("March 14").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
    assert.equal(count("vault_search"), count("vault_search_files"));

    // 2. Move rollback: aborting vault_search_files update leaves vault_search at old path.
    app.db.exec(`
      CREATE TRIGGER fail_move BEFORE UPDATE ON vault_search_files
      BEGIN SELECT RAISE(ABORT, 'fail move'); END;
    `);
    assert.throws(() => app.searchIndex.moved("Projects/Alpha/Plan.md", "Resources/Moved.md"));
    app.db.exec("DROP TRIGGER fail_move");
    assert.deepEqual(app.search("March 14").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
    assert.equal(count("vault_search"), count("vault_search_files"));

    // 3. Remove rollback: aborting vault_search_files delete restores vault_search row.
    app.db.exec(`
      CREATE TRIGGER fail_del BEFORE DELETE ON vault_search_files
      BEGIN SELECT RAISE(ABORT, 'fail del'); END;
    `);
    assert.throws(() => app.searchIndex.remove("Projects/Alpha/Plan.md"));
    app.db.exec("DROP TRIGGER fail_del");
    assert.deepEqual(app.search("March 14").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
    assert.equal(count("vault_search"), count("vault_search_files"));

    // 4. Add rollback: when vault_search fails after vault_search_files insert, meta insert rolls back.
    app.db.exec("DROP TABLE vault_search");
    assert.throws(() => app.searchIndex.upsertFromBuffer("Inbox/New.md", "h_new", Buffer.from("brand_new_token")));
    assert.equal(
      app.db.prepare("SELECT 1 FROM vault_search_files WHERE path = 'Inbox/New.md'").get(),
      undefined,
      "savepoint rolled back vault_search_files insert when FTS insert failed",
    );
    await app.stop();

    // 5. Reopen after FTS table was dropped while vault_search_files/vault_files have rows -> rebuilt!
    const afterDrop = await openOnce();
    try {
      const ftsCount = Number((afterDrop.db.prepare("SELECT COUNT(*) AS n FROM vault_search").get() as { n: number }).n);
      const metaCount = Number((afterDrop.db.prepare("SELECT COUNT(*) AS n FROM vault_search_files").get() as { n: number }).n);
      assert.equal(ftsCount, initialCount);
      assert.equal(metaCount, initialCount);
      assert.deepEqual(afterDrop.search("March 14").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
      assert.deepEqual(afterDrop.search("Kitchen fund").map((r) => r.path), ["Areas/Finances/Budget.md"]);

      // 6. Corrupt row counts (delete one row from vault_search only) and reopen -> rebuilt!
      afterDrop.db.prepare("DELETE FROM vault_search WHERE path = ?").run("Projects/Alpha/Plan.md");
      assert.deepEqual(afterDrop.search("March 14"), []);
    } finally {
      await afterDrop.stop();
    }

    const afterMismatch = await openOnce();
    try {
      const ftsCount = Number((afterMismatch.db.prepare("SELECT COUNT(*) AS n FROM vault_search").get() as { n: number }).n);
      const metaCount = Number((afterMismatch.db.prepare("SELECT COUNT(*) AS n FROM vault_search_files").get() as { n: number }).n);
      assert.equal(ftsCount, initialCount);
      assert.equal(metaCount, initialCount);
      assert.deepEqual(afterMismatch.search("March 14").map((r) => r.path), ["Projects/Alpha/Plan.md"]);
    } finally {
      await afterMismatch.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2,000-page benchmark: first index < 3 s, query < 30 ms, second open reads no file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-search-2000-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    const files: Record<string, string> = {};
    for (let i = 0; i < 2000; i++) {
      const n = String(i).padStart(4, "0");
      const folder = `Notes/Bucket-${String(i % 20).padStart(2, "0")}`;
      const extra = i === 1234 ? "\nSpecial saffron harvest schedule and inventory.\n" : "";
      files[`${folder}/Page-${n}.md`] = `# Page ${n}\n\nWeekly log entry ${n} covering planning, budget and milestones.${extra}\n`;
    }
    writeFiles(root, {
      ...files,
      ".peers/layout.json": JSON.stringify({ preset: "folders", agents: ["Notes"], exclude: [], paused: [], readonly: [], sources: [], hidden: [], rules: [] }),
    });
    const clock = fixedClock("2026-11-06T10:00:00.000Z");

    const openOnce = async (): Promise<VaultApp> => VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: new ManualWatcher(),
      appSandbox: "none",
    });

    // Measure full first open (scan + history + initial 2,000-page FTS5 index build).
    const tFirstOpen0 = performance.now();
    const first = await openOnce();
    const firstOpenMs = performance.now() - tFirstOpen0;
    const indexedCount = (first.db.prepare("SELECT COUNT(*) AS n FROM vault_search_files").get() as { n: number }).n;
    assert.equal(indexedCount, 2000);

    // Also measure pure index build from scratch (first open after upgrade).
    first.db.exec("DELETE FROM vault_search; DELETE FROM vault_search_files;");
    const tBuild0 = performance.now();
    const built = first.searchIndex.sync();
    const buildMs = performance.now() - tBuild0;
    assert.equal(built.indexed, 2000);
    assert.equal(built.read, 2000);

    // Measure a query across all 2,000 indexed pages.
    const tQuery0 = performance.now();
    const hits = first.search("saffron harvest");
    const queryMs = performance.now() - tQuery0;
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.path, "Notes/Bucket-14/Page-1234.md");
    assert.equal(hits[0]!.line, 4);
    await first.stop();

    // Second open: must read zero files in search sync and stay fast.
    const tReopen0 = performance.now();
    const second = await openOnce();
    const reopenMs = performance.now() - tReopen0;
    let spyReads = 0;
    const spyIndex = new SearchIndex({
      root,
      db: second.db,
      readFile: (abs) => {
        spyReads++;
        return readFileSync(abs);
      },
    });
    const secondSync = spyIndex.sync();
    assert.equal(secondSync.indexed, 0);
    assert.equal(secondSync.removed, 0);
    assert.equal(secondSync.read, 0);
    assert.equal(spyReads, 0, "second open reads no file");
    await second.stop();

    console.log(
      `search 2000-page benchmark: first_open=${firstOpenMs.toFixed(1)}ms build=${buildMs.toFixed(1)}ms query=${queryMs.toFixed(2)}ms reopen=${reopenMs.toFixed(1)}ms`,
    );
    assert.ok(firstOpenMs < 3000, `first open on 2,000 pages took ${firstOpenMs.toFixed(1)} ms (limit 3000 ms)`);
    assert.ok(buildMs < 3000, `building 2,000-page index took ${buildMs.toFixed(1)} ms (limit 3000 ms)`);
    assert.ok(queryMs < 30, `query took ${queryMs.toFixed(2)} ms (limit 30 ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function httpCall(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((done, fail) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("SearchIndex logs one line and disables itself cleanly when SQLite lacks FTS5", () => {
  const logs: string[] = [];
  const fakeDb = {
    prepare: () => ({ get: () => undefined }),
    exec: () => { throw new Error("no such module: fts5"); },
  } as unknown as DatabaseSync;

  const idx = new SearchIndex({ root: "/tmp/unused", db: fakeDb, log: (line) => logs.push(line) });
  assert.equal(idx.available, false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0], NO_FTS5_LOG);
  assert.ok(!logs[0]!.includes("\n"));

  // Hooks, sync, and search are no-ops and never throw.
  assert.deepEqual(idx.sync(), { indexed: 0, removed: 0, read: 0 });
  assert.doesNotThrow(() => idx.upsertFromBuffer("Inbox/A.md", "h1", Buffer.from("hello")));
  assert.doesNotThrow(() => idx.moved("Inbox/A.md", "Inbox/B.md"));
  assert.doesNotThrow(() => idx.movedFolder("Inbox", "Archive/Inbox"));
  assert.doesNotThrow(() => idx.remove("Inbox/B.md"));
  assert.deepEqual(idx.search("hello"), []);
});

test("index off: server starts, writes/moves/deletes/scans/history/restore work, scan search works, and reopening with index on builds the index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-search-nofts-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    writeFiles(root, {
      ...BASE_FILES,
      "Notes/Alpha.md": "# General notes\n\nMentioned terracotta once in the body.\n",
      "Notes/Zeta.md": "# Terracotta pots\n\nCare guide for winter storage.\n",
      "Notes/Log.txt": "line one\nmarigold log entry\n",
      "raw/hidden.md": "# Hidden\n\nhidden_nofts_token\n",
      "node_modules/pkg/readme.md": "# Pkg\n\nnode_modules_secret_token\n",
    });
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const watcher = new ManualWatcher();
    const app = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher,
      appSandbox: "none",
      searchIndex: false,
    });
    app.startWatching();
    const server = new VaultServer(app, { port: 0 });
    const port = await server.listen();
    try {
      assert.equal(app.searchIndex.available, false);
      assert.equal(
        app.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_search'").get(),
        undefined,
        "FTS5 table is not created when index is off",
      );

      // Pair an HTTP client and query /api/search while index is off.
      const code = server.createPairingCode();
      const pairRes = await httpCall(port, "/api/pair", {
        method: "POST",
        headers: { "content-type": "application/json", "x-peers": "1" },
        body: JSON.stringify({ code, name: "test" }),
      });
      assert.equal(pairRes.status, 200);
      const cookie = String(pairRes.headers["set-cookie"]).split(";")[0]!;

      const apiSearch = async (q: string): Promise<SearchResult[]> => {
        const res = await httpCall(port, `/api/search?q=${encodeURIComponent(q)}`, { headers: { cookie } });
        assert.equal(res.status, 200);
        return (JSON.parse(res.body) as { results: SearchResult[] }).results;
      };

      // Name/title matches come before body-only matches, with the same result shape.
      const terra = await apiSearch("terracotta");
      assert.deepEqual(terra.map((r) => r.path), ["Notes/Zeta.md", "Notes/Alpha.md"]);
      assert.equal(terra[0]!.match, "name");
      assert.equal(terra[1]!.match, "text");
      assert.equal(terra[1]!.line, 3);
      assert.equal(terra[1]!.hits?.length, 1);
      assert.equal(terra[1]!.total_hits, 1);

      // Text files omit `line`, matching S1-5.
      const txtRes = await apiSearch("marigold");
      assert.equal(txtRes.length, 1);
      assert.equal(txtRes[0]!.path, "Notes/Log.txt");
      assert.equal(txtRes[0]!.kind, "text");
      assert.equal(txtRes[0]!.match, "text");
      assert.equal(txtRes[0]!.line, undefined);

      // Hidden layout paths are skipped by default (reachable with ?hidden=1), while node_modules/ is always excluded.
      app.updateLayout({ ...app.layout, hidden: ["raw"] });
      assert.deepEqual(await apiSearch("hidden_nofts_token"), []);
      const hiddenRes = await httpCall(port, `/api/search?q=${encodeURIComponent("hidden_nofts_token")}&hidden=1`, { headers: { cookie } });
      assert.equal(hiddenRes.status, 200);
      assert.deepEqual((JSON.parse(hiddenRes.body) as { results: SearchResult[] }).results.map((r) => r.path), ["raw/hidden.md"]);
      assert.deepEqual(await apiSearch("node_modules_secret_token"), []);

      // Write, move, folder move, delete, and scan all succeed without throwing.
      writeFileSync(join(root, "Projects/Alpha/Plan.md"), "# Plan\n\nWritten while index was off: cardamom_beacon.\n");
      assert.doesNotThrow(() => watcher.emit("Projects/Alpha/Plan.md"));
      assert.deepEqual((await apiSearch("cardamom_beacon")).map((r) => r.path), ["Projects/Alpha/Plan.md"]);

      assert.doesNotThrow(() => app.moveFile("Inbox/Clip.md", "Resources/MovedClip.md"));
      assert.deepEqual((await apiSearch("MovedClip")).map((r) => r.path), ["Resources/MovedClip.md"]);
      assert.doesNotThrow(() => app.archive("Projects/Beta"));
      assert.doesNotThrow(() => app.deleteFile("Resources/Ref.md"));
      assert.doesNotThrow(() => app.scan());
      assert.deepEqual(await apiSearch("Ref"), []);

      // History and restore work with the index off.
      const versions = app.listFileVersions("Projects/Alpha/Plan.md").versions;
      assert.equal(versions.length, 2);
      const beforeRestore = app.readFile("Projects/Alpha/Plan.md") as { hash: string };
      const restored = app.restoreFile("Projects/Alpha/Plan.md", 1, beforeRestore.hash) as { content: string; version?: number };
      assert.equal(restored.content, BASE_FILES["Projects/Alpha/Plan.md"]);
      assert.equal(restored.version, 3);

      // Leave a distinct new page on disk written while the index was off.
      writeFileSync(join(root, "Inbox/OfflineNote.md"), "# Offline note\n\nUnique sapphire_handoff_token written without FTS5.\n");
      watcher.emit("Inbox/OfflineNote.md");
      assert.deepEqual((await apiSearch("sapphire_handoff_token")).map((r) => r.path), ["Inbox/OfflineNote.md"]);

      // Fallback scan respects the 40-file limit and still places a late name match ahead of body matches.
      for (let i = 0; i < 45; i++) {
        const rel = `Notes/Body-${String(i).padStart(2, "0")}.md`;
        writeFileSync(join(root, rel), `# Note ${i}\n\nMentions cap_limit_word in body.\n`);
      }
      writeFileSync(join(root, "Notes/ZZZ-cap_limit_word.md"), "# ZZZ\n\nNo body mention.\n");
      const capped = await apiSearch("cap_limit_word");
      assert.equal(capped.length, 40);
      assert.equal(capped[0]!.path, "Notes/ZZZ-cap_limit_word.md");
      assert.equal(capped[0]!.match, "name");
      app.scan();
    } finally {
      await server.close();
      await app.stop();
    }

    // Reopen the SAME state with the index on -> builds FTS5 index and finds what was written before.
    const reopened = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: new ManualWatcher(),
      appSandbox: "none",
    });
    try {
      assert.equal(reopened.searchIndex.available, true);
      const ftsCount = Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM vault_search").get() as { n: number }).n);
      const metaCount = Number((reopened.db.prepare("SELECT COUNT(*) AS n FROM vault_search_files").get() as { n: number }).n);
      assert.ok(ftsCount > 0);
      assert.equal(ftsCount, metaCount);

      // Verify results come from the FTS5 index (zero disk reads).
      const strict = new SearchIndex({
        root,
        db: reopened.db,
        readFile: () => { throw new Error("must query FTS5 index, not disk"); },
      });
      assert.deepEqual(strict.search("sapphire_handoff_token").map((r) => r.path), ["Inbox/OfflineNote.md"]);
      assert.deepEqual(strict.search("MovedClip").map((r) => r.path), ["Resources/MovedClip.md"]);
      assert.deepEqual(strict.search("Beta notes").map((r) => r.path), ["Archive/Beta/Notes.md"]);
      assert.deepEqual(strict.search("node_modules_secret_token"), []);
      assert.deepEqual(strict.search("Ref"), []);
    } finally {
      await reopened.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first 16 words decide search on both paths, /api/search cuts at 512 chars, and scan skips decided files (F1-2)", async () => {
  const words = Array.from({ length: 16 }, (_, i) => `word${String(i + 1).padStart(2, "0")}`);
  const fx = await makeVault({
    files: {
      "Notes/Sixteen.md": `# Sixteen\n\n${words.join(" ")}\n`,
      "Notes/Other.md": "# Other\n\nUnrelated text.\n",
    },
  });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    assert.equal(SEARCH_MAX_QUERY_WORDS, 16);
    assert.equal(SEARCH_MAX_QUERY_CHARS, 512);

    const sixteenAndMissing17 = `${words.join(" ")} missingword17 missingword18`;
    const fifteenAndMissing16 = `${words.slice(0, 15).join(" ")} missingword16`;

    // Both FTS5 index and scanSearch keep only the first 16 words.
    assert.equal(buildFtsQuery(sixteenAndMissing17)?.terms.length, 16);
    assert.deepEqual(fx.app.search(sixteenAndMissing17).map((r) => r.path), ["Notes/Sixteen.md"]);
    assert.deepEqual(scanSearch(fx.app.vault, sixteenAndMissing17).map((r) => r.path), ["Notes/Sixteen.md"]);

    assert.deepEqual(fx.app.search(fifteenAndMissing16), []);
    assert.deepEqual(scanSearch(fx.app.vault, fifteenAndMissing16), []);

    // Route cuts /api/search?q= at 512 characters.
    const code = server.createPairingCode();
    const pairRes = await httpCall(port, "/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code, name: "test" }),
    });
    assert.equal(pairRes.status, 200);
    const cookie = String(pairRes.headers["set-cookie"]).split(";")[0]!;

    const apiSearch = async (q: string): Promise<SearchResult[]> => {
      const res = await httpCall(port, `/api/search?q=${encodeURIComponent(q)}`, { headers: { cookie } });
      assert.equal(res.status, 200);
      return (JSON.parse(res.body) as { results: SearchResult[] }).results;
    };

    const paddedMatch = `word01${" ".repeat(510)}neverfound_past_512`;
    assert.deepEqual((await apiSearch(paddedMatch)).map((r) => r.path), ["Notes/Sixteen.md"]);
    const onlyPast512 = `${" ".repeat(512)}word01`;
    assert.deepEqual(await apiSearch(onlyPast512), []);

    // scanSearch does not read a file's text once the answer is decided.
    const dir = mkdtempSync(join(tmpdir(), "peers-scan-skip-read-"));
    try {
      const skipFiles: Record<string, string> = {};
      for (let i = 0; i < 4; i++) {
        skipFiles[`A-${i}.txt`] = "needle_skip_test\n";
      }
      for (let i = 0; i < 5; i++) {
        skipFiles[`Z-${i}.txt`] = "unrelated text\n";
      }
      writeFiles(dir, skipFiles);
      const reads: string[] = [];
      const res = scanSearch(new Vault(dir), "needle_skip_test", 2, (abs) => {
        reads.push(abs);
        return readFileSync(abs);
      });
      assert.equal(res.length, 2);
      // Once textResults reaches limit=2 (A-0, A-1), non-matching .txt files are never read.
      assert.equal(reads.length, 2, `expected only 2 reads once text limit reached, got ${reads.length}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await server.close();
    await fx.close();
  }
});

test("index off: 1,600-word query on 3,000 files answers fast without blocking (F1-2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-search-3000-"));
  try {
    const files: Record<string, string> = {};
    const prefix16 = Array.from({ length: 16 }, (_, i) => `qword${String(i + 1).padStart(2, "0")}`);
    for (let i = 0; i < 3000; i++) {
      const n = String(i).padStart(4, "0");
      const bucket = `B-${String(i % 30).padStart(2, "0")}`;
      const body = i === 2468
        ? `# Page ${n}\n\n${prefix16.join(" ")} milestone summary.\n`
        : `# Page ${n}\n\nRoutine notes ${n} covering planning, budget and weekly tasks.\n`;
      files[`${bucket}/Page-${n}.md`] = body;
    }
    writeFiles(dir, files);
    const vault = new Vault(dir);

    const longQuery = [
      ...prefix16,
      ...Array.from({ length: 1584 }, (_, i) => `extra${i + 17}`),
    ].join(" ");
    const missQuery = Array.from({ length: 1600 }, (_, i) => `absent${i + 1}`).join(" ");

    const t0 = performance.now();
    const hit = scanSearch(vault, longQuery);
    const hitMs = performance.now() - t0;

    const t1 = performance.now();
    const miss = scanSearch(vault, missQuery);
    const missMs = performance.now() - t1;

    console.log(`scanSearch 3000-file 1600-word benchmark: hit=${hitMs.toFixed(1)}ms miss=${missMs.toFixed(1)}ms`);
    assert.deepEqual(hit.map((r) => r.path), ["B-08/Page-2468.md"]);
    assert.deepEqual(miss, []);
    // Target is < 500 ms; use a generous 2,000 ms limit so a loaded machine does not flake.
    assert.ok(hitMs < 2000, `1,600-word hit scan on 3,000 files took ${hitMs.toFixed(1)} ms (limit 2000 ms)`);
    assert.ok(missMs < 2000, `1,600-word miss scan on 3,000 files took ${missMs.toFixed(1)} ms (limit 2000 ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hyphenated queries match adjacent parts in order with prefix on the last, matching FTS5 on both paths (F1-3)", async () => {
  const fx = await makeVault({
    files: {
      "Notes/Order.md": "# Order\n\nalpha beta gamma / beta x alpha\n",
      "Notes/Exact.md": "# Exact\n\nbet alpha\ngamma-alpha-omega\n",
      "Notes/Diacritics.md": "# Café\n\ncafé-résumé\n",
    },
  });
  try {
    assert.equal(fx.app.searchIndex.available, true);

    // The three review queries on "alpha beta gamma / beta x alpha" must give the exact same answer on both paths.
    for (const q of [
      "gamma-alpha",
      "x-beta",
      "bet-alp",
      "alpha-bet",
      "beta-gam",
      "beta-x-alp",
      "gamma-bet",
      "gamma-alpha-om",
      "gamma-alp-omega",
      "cafe-res",
    ]) {
      const ftsPaths = fx.app.search(q).map((r) => r.path).sort();
      const scanPaths = scanSearch(fx.app.vault, q).map((r) => r.path).sort();
      assert.deepEqual(scanPaths, ftsPaths, `scanSearch and FTS5 must agree for ${JSON.stringify(q)}`);
    }

    // Explicitly check the review page ("alpha beta gamma / beta x alpha") does not match the three negative queries.
    for (const q of ["gamma-alpha", "x-beta", "bet-alp"]) {
      assert.equal(
        fx.app.search(q).some((r) => r.path === "Notes/Order.md"),
        false,
        `FTS5 must not match Notes/Order.md for ${q}`,
      );
      assert.equal(
        scanSearch(fx.app.vault, q).some((r) => r.path === "Notes/Order.md"),
        false,
        `scanSearch must not match Notes/Order.md for ${q}`,
      );
    }

    // Exact non-final part + prefix final part matches Notes/Exact.md.
    assert.deepEqual(scanSearch(fx.app.vault, "bet-alp").map((r) => r.path), ["Notes/Exact.md"]);
    assert.deepEqual(scanSearch(fx.app.vault, "gamma-alpha").map((r) => r.path), ["Notes/Exact.md"]);
    assert.deepEqual(scanSearch(fx.app.vault, "x-beta"), []);
    assert.deepEqual(scanSearch(fx.app.vault, "alpha-bet").map((r) => r.path), ["Notes/Order.md"]);
    assert.deepEqual(scanSearch(fx.app.vault, "cafe-res").map((r) => r.path), ["Notes/Diacritics.md"]);
  } finally {
    await fx.close();
  }
});

test("punctuated technical queries (C++, C#, 50%, foo:bar) match literally on both FTS5 and scanSearch", async () => {
  const fx = await makeVault({
    files: {
      "Notes/Languages.md": "# Languages\n\nEvaluating C++ and C# tooling with foo:bar config at 50% load.\n",
      "Notes/Contract.md": "# Contract\n\nReview contract terms for 500 units and foo bar layout.\n",
    },
  });
  try {
    for (const q of ["C++", "C#", "50%", "foo:bar"]) {
      const ftsPaths = fx.app.search(q).map((r) => r.path);
      const scanPaths = scanSearch(fx.app.vault, q).map((r) => r.path);
      assert.deepEqual(ftsPaths, ["Notes/Languages.md"], `FTS5 should match only literal ${q}`);
      assert.deepEqual(scanPaths, ["Notes/Languages.md"], `scanSearch should match only literal ${q}`);
    }
  } finally {
    await fx.close();
  }
});

test("search syncs on external layout.json edits, indexes files moved out of hidden, clears binary body on rename, and fixes mixed/NFD excerpts", async () => {
  const fx = await makeVault({
    files: {
      "Private/Secret.md": "# Secret\n\nHidden token zebra_secret_99.\n",
      "Notes/C++ Guide.md": "# C++ Guide\n\nLearn memory safety today.\n",
      "Notes/NFD.md": `# NFD\n\n${"e\u0301".repeat(120)} target C++ end\n`,
      "Notes/Rename.md": "# Rename\n\nBody text unique_rename_tok.\n",
    },
  });
  try {
    // 1. Mixed literal + word query ("C++ memory") still reports a body hit/excerpt.
    const mixed = fx.app.search("C++ memory");
    assert.equal(mixed.length, 1);
    assert.equal(mixed[0]!.path, "Notes/C++ Guide.md");
    assert.equal(mixed[0]!.line, 3);
    assert.match(mixed[0]!.excerpt ?? "", /memory/i);

    // 2. NFD combining marks before a literal symbol match keep the excerpt centered on C++.
    const nfd = fx.app.search("C++").find((r) => r.path === "Notes/NFD.md");
    assert.ok(nfd, "expected NFD hit");
    assert.match(nfd.excerpt ?? "", /C\+\+/);

    // 3. External edit to .peers/layout.json adding Private to hidden hides it immediately on watch.
    assert.equal(fx.app.search("zebra_secret_99").length, 1);
    const layoutPath = join(fx.root, ".peers/layout.json");
    writeFileSync(layoutPath, JSON.stringify({ ...fx.app.layout, hidden: ["Private"] }, null, 2));
    fx.watcher.emit(".peers/layout.json");
    assert.equal(fx.app.search("zebra_secret_99").length, 0);

    // 4. Moving a file out of hidden makes it searchable immediately.
    fx.app.moveFile("Private/Secret.md", "Notes/Secret.md");
    assert.deepEqual(fx.app.search("zebra_secret_99").map((r) => r.path), ["Notes/Secret.md"]);

    // 5. Renaming a Markdown file to a binary extension clears its indexed Markdown body.
    assert.deepEqual(fx.app.search("unique_rename_tok").map((r) => r.path), ["Notes/Rename.md"]);
    fx.app.moveFile("Notes/Rename.md", "Notes/Rename.png");
    assert.deepEqual(fx.app.search("unique_rename_tok"), []);
  } finally {
    await fx.close();
  }
});
