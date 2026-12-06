/** "Changed since you last looked": seen versions, changed lines, who changed what (ADR 0003). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, botFor, fixedClock, makeVault, writeFiles } from "./helpers.ts";

type Change = { created: boolean; hunks: { bStart: number; bEnd: number }[]; author: string; author_name: string; outside_scope: boolean; base_n?: number };
type FileView = { hash: string; content: string; version?: number; change?: Change };

const PLAN = "Projects/Alpha/Plan.md";

test("a new vault counts everything as seen", async () => {
  const fx = await makeVault();
  try {
    assert.equal((fx.app.readFile(PLAN) as FileView).change, undefined);
    assert.deepEqual(fx.app.files.unseen(), []);
  } finally {
    await fx.close();
  }
});

test("an outside edit shows its changed lines until the owner has looked", async () => {
  const fx = await makeVault();
  try {
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nShip on March 21.\n\n- [ ] Write copy\n- [ ] Test on phones\n");
    fx.watcher.emit(PLAN);
    const page = fx.app.readFile(PLAN) as FileView;
    assert.equal(page.change!.author_name, "outside Peers");
    assert.deepEqual(page.change!.hunks.map((h) => [h.bStart, h.bEnd]), [[3, 3]]);
    assert.deepEqual(fx.app.files.unseen().map((f) => f.path), [PLAN]);
    // A stale hash (the page changed again while it was on screen) is not marked seen.
    assert.equal(fx.app.markSeen(PLAN, "0".repeat(64)), false);
    assert.equal(fx.app.markSeen(PLAN, page.hash), true);
    assert.equal((fx.app.readFile(PLAN) as FileView).change, undefined);
    assert.deepEqual(fx.app.files.unseen(), []);
  } finally {
    await fx.close();
  }
});

test("a page a bot wrote is credited to it; one outside its folder is flagged", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const { thread_id } = await fx.app.send({ botId: alpha, text: "Write a page" });
    // While the bot is working, it writes in its folder and, wrongly, in another one.
    writeFileSync(join(fx.root, "Projects/Alpha/Launch email.md"), "# Launch email\n\nHi all.\n");
    fx.watcher.emit("Projects/Alpha/Launch email.md");
    writeFileSync(join(fx.root, "Areas/Finances/Budget.md"), "# Budget\n\nKitchen fund: $1.\n");
    fx.watcher.emit("Areas/Finances/Budget.md");
    await fx.settle();
    const email = fx.app.readFile("Projects/Alpha/Launch email.md") as FileView;
    assert.equal(email.change!.created, true);
    assert.equal(email.change!.author, alpha);
    assert.equal(email.change!.outside_scope, false);
    const budget = fx.app.readFile("Areas/Finances/Budget.md") as FileView;
    assert.equal(budget.change!.author, alpha);
    assert.equal(budget.change!.outside_scope, true);
    const today = fx.app.today() as { needs_you: { outside_scope: { path: string }[] }; changes: { path: string }[] };
    assert.deepEqual(today.needs_you.outside_scope.map((o) => o.path), ["Areas/Finances/Budget.md"]);
    assert.equal(today.changes.length, 2);
    assert.ok(thread_id);
    // Long after the run, edits are someone else's again.
    fx.clock.advance!(60_000);
    writeFileSync(join(fx.root, "Projects/Beta/Notes.md"), "# Notes\n\nEdited in an editor.\n");
    fx.watcher.emit("Projects/Beta/Notes.md");
    assert.equal(fx.app.files.row("Projects/Beta/Notes.md")!.author, "external");
    assert.equal(fx.app.seeAll(), 3);
    assert.deepEqual(fx.app.files.unseen(), []);
  } finally {
    await fx.close();
  }
});

test("moves and deletes by the owner keep tracking straight", async () => {
  const fx = await makeVault();
  try {
    fx.app.moveFile("Inbox/Clip.md", "Resources/Clip.md");
    assert.equal((fx.app.readFile("Resources/Clip.md") as FileView).change, undefined, "a moved page is not new");
    fx.app.deleteFile("Resources/Ref.md");
    assert.equal(fx.app.files.row("Resources/Ref.md"), undefined);
    // Pages with history keep their seen marks for 30 days until forgotten or expired (ADR 0024).
    assert.ok(fx.app.files.seenHash("Resources/Ref.md"), "seen mark kept while deleted page history survives");
    fx.app.forgetDeletedFile("Resources/Ref.md");
    assert.equal(fx.app.files.seenHash("Resources/Ref.md"), undefined, "seen mark cleared after forget");
    const restored = fx.app.archive("Projects/Beta") as { folder: string };
    assert.equal(restored.folder, "Archive/Beta");
    assert.equal((fx.app.readFile("Archive/Beta/Notes.md") as FileView).change, undefined, "archiving is not a change");
  } finally {
    await fx.close();
  }
});

test("change.base_n names the matching history version and is absent for newly created pages (ADR 0021)", async () => {
  const fx = await makeVault();
  try {
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nShip on March 28.\n");
    fx.watcher.emit(PLAN);
    const edited = fx.app.readFile(PLAN) as FileView;
    assert.equal(edited.version, 2);
    assert.equal(edited.change?.base_n, 1);

    writeFileSync(join(fx.root, "Projects/Alpha/Brand new.md"), "# Brand new\n");
    fx.watcher.emit("Projects/Alpha/Brand new.md");
    const created = fx.app.readFile("Projects/Alpha/Brand new.md") as FileView;
    assert.equal(created.version, 1);
    assert.equal(created.change?.created, true);
    assert.equal(created.change?.base_n, undefined);
  } finally {
    await fx.close();
  }
});

test("failing history hook does not throw, still publishes file.changed, and recovers on scan (U1-2, S1-4)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-hook-fail-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const historyDir = join(state, "history");
  const logs: string[] = [];
  writeFiles(root, BASE_FILES);
  const clock = fixedClock("2026-11-06T10:00:00.000Z");
  const watcher = new ManualWatcher();
  const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
  const app = await VaultApp.open({
    root, stateDir: state, clock, engine, watcher, appSandbox: "none",
    log: (line) => logs.push(line),
  });
  app.startWatching();
  try {
    const alpha = botFor(app, "Projects/Alpha");
    await app.send({ botId: alpha, text: "Edit plan" });

    const events: { type: string; data: Record<string, unknown> }[] = [];
    const unsub = app.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));

    // Make history/ unwritable and emit a change.
    chmodSync(historyDir, 0o500);
    writeFileSync(join(root, PLAN), "# Plan\n\nNew words kumquat.\n");
    assert.doesNotThrow(() => watcher.emit(PLAN));
    unsub();

    // One-line log with path and error kind; change event still published; search hook still ran.
    assert.equal(logs.length, 1);
    assert.ok(!logs[0]!.includes("\n"), "log must be a single line");
    assert.ok(logs[0]!.includes(PLAN), `log mentions path: ${logs[0]}`);
    assert.match(logs[0]!, /EACCES|EPERM/, `log mentions error kind: ${logs[0]}`);
    assert.ok(events.some((e) => e.type === "file.changed" && (e.data.paths as string[]).includes(PLAN)), "file.changed published");
    assert.equal(app.history.list(PLAN).length, 1, "history version not written while unwritable");
    assert.deepEqual(app.search("kumquat").map((r) => r.path), [PLAN], "search hook was not blocked by history failure");
    assert.equal(app.files.row(PLAN)?.hooks_pending, 1);

    // Restore permissions and run a scan -> version and search entry both exist and pending clears.
    chmodSync(historyDir, 0o700);
    await engine.idle();
    clock.advance(60_000);
    app.scan();

    const versions = app.history.list(PLAN);
    assert.equal(versions.length, 2);
    assert.equal(versions[0]!.author, alpha, "recovered version keeps original author");
    assert.equal(app.history.readContent(versions[0]!.hash)?.toString("utf8"), "# Plan\n\nNew words kumquat.\n");
    assert.deepEqual(app.search("kumquat").map((r) => r.path), [PLAN]);
    assert.equal(app.files.row(PLAN)?.hooks_pending, 0);
  } finally {
    try { chmodSync(historyDir, 0o700); } catch { /* ignore */ }
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failing search hook does not throw, still records history and file.changed, and recovers on scan (S1-4)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-search-hook-fail-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const logs: string[] = [];
  writeFiles(root, BASE_FILES);
  const clock = fixedClock("2026-11-06T10:00:00.000Z");
  const watcher = new ManualWatcher();
  const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
  const app = await VaultApp.open({
    root, stateDir: state, clock, engine, watcher, appSandbox: "none",
    log: (line) => logs.push(line),
  });
  app.startWatching();
  try {
    app.db.exec(`
      CREATE TRIGGER fail_search_update BEFORE UPDATE ON vault_search_files
      BEGIN SELECT RAISE(ABORT, 'simulated search failure'); END;
    `);
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const unsub = app.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));

    writeFileSync(join(root, PLAN), "# Plan\n\nNew words persimmon.\n");
    assert.doesNotThrow(() => watcher.emit(PLAN));
    unsub();

    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes(PLAN));
    assert.ok(events.some((e) => e.type === "file.changed" && (e.data.paths as string[]).includes(PLAN)));
    assert.equal(app.history.list(PLAN).length, 2, "history hook still succeeded");
    assert.deepEqual(app.search("persimmon"), [], "search failed during trigger");
    assert.equal(app.files.row(PLAN)?.hooks_pending, 1);

    app.db.exec("DROP TRIGGER fail_search_update");
    app.scan();

    assert.deepEqual(app.search("persimmon").map((r) => r.path), [PLAN], "scan retries pending search hook");
    assert.equal(app.files.row(PLAN)?.hooks_pending, 0);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hook that keeps failing logs once per path across five scans until its hooks succeed again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-hook-dedupe-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const historyDir = join(state, "history");
  const logs: string[] = [];
  writeFiles(root, BASE_FILES);
  const clock = fixedClock("2026-11-06T10:00:00.000Z");
  const watcher = new ManualWatcher();
  const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
  const app = await VaultApp.open({
    root, stateDir: state, clock, engine, watcher, appSandbox: "none",
    log: (line) => logs.push(line),
  });
  app.startWatching();
  try {
    const budget = "Areas/Finances/Budget.md";
    chmodSync(historyDir, 0o500);
    writeFileSync(join(root, PLAN), "# Plan\n\nEdit while history unwritable.\n");
    writeFileSync(join(root, budget), "# Budget\n\nEdit while history unwritable.\n");

    for (let i = 0; i < 5; i++) {
      app.scan();
    }
    assert.equal(logs.length, 2, `expected one line per file across five scans, got ${logs.length}: ${logs.join(" | ")}`);
    assert.equal(logs.filter((l) => l.includes(PLAN)).length, 1);
    assert.equal(logs.filter((l) => l.includes(budget)).length, 1);

    // Once hooks succeed on a scan, the path can log again if it later fails anew.
    chmodSync(historyDir, 0o700);
    app.scan();
    assert.equal(app.files.row(PLAN)?.hooks_pending, 0);
    assert.equal(app.files.row(budget)?.hooks_pending, 0);

    chmodSync(historyDir, 0o500);
    writeFileSync(join(root, PLAN), "# Plan\n\nSecond edit while history unwritable again.\n");
    for (let i = 0; i < 5; i++) {
      app.scan();
    }
    assert.equal(logs.filter((l) => l.includes(PLAN)).length, 2, "logs once again after an intervening success");
    assert.equal(logs.filter((l) => l.includes(budget)).length, 1);

    // Pending delete hook failures also log once across five scans until they succeed.
    chmodSync(historyDir, 0o700);
    app.scan();
    const logsBeforeDelete = logs.length;
    app.db.exec(`
      CREATE TRIGGER fail_search_delete BEFORE DELETE ON vault_search_files
      BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;
    `);
    rmSync(join(root, "Resources/Ref.md"));
    for (let i = 0; i < 5; i++) {
      app.scan();
    }
    const deleteLogs = logs.slice(logsBeforeDelete);
    assert.equal(deleteLogs.length, 1, `expected one line for failing delete hook across five scans, got ${deleteLogs.length}`);
    assert.ok(deleteLogs[0]!.includes("Resources/Ref.md"));
    app.db.exec("DROP TRIGGER fail_search_delete");
    app.scan();
  } finally {
    try { chmodSync(historyDir, 0o700); } catch { /* ignore */ }
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "an unreadable file (mode 000) and folder (mode 000) do not stop open, log once per path, and recover after chmod (F1-1)",
  { skip: typeof process.getuid === "function" && process.getuid() === 0 ? "root can read mode 000 paths" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "peers-unreadable-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const lockedFile = "Projects/Alpha/Locked.md";
    const lockedDir = "Projects/LockedFolder";
    const lockedInside = `${lockedDir}/Inside.md`;
    const lockedFileAbs = join(root, lockedFile);
    const lockedDirAbs = join(root, lockedDir);
    const logs: string[] = [];

    writeFiles(root, {
      ...BASE_FILES,
      [lockedFile]: "# Locked\n\nSecret tamarind recipe.\n",
      [lockedInside]: "# Inside\n\nHidden starfruit notes.\n",
    });
    mkdirSync(lockedDirAbs, { recursive: true });
    chmodSync(lockedFileAbs, 0o000);
    chmodSync(lockedDirAbs, 0o000);

    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const watcher = new ManualWatcher();
    const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
    let app: VaultApp | undefined;
    try {
      app = await VaultApp.open({
        root, stateDir: state, clock, engine, watcher, appSandbox: "none",
        log: (line) => logs.push(line),
      });
      app.startWatching();

      // Other files are tracked, searchable, and have history.
      assert.ok(app.files.row(PLAN), "readable files are tracked at open");
      assert.deepEqual(app.search("March 14").map((r) => r.path), [PLAN]);
      assert.equal(app.listFileVersions(PLAN).versions.length, 1);
      assert.equal(app.files.row(lockedFile), undefined, "unreadable file is skipped");
      assert.equal(app.files.row(lockedInside), undefined, "file inside unreadable folder is skipped");

      // Two more scans (three scans in all, counting open) and watcher hints keep one log line per path.
      app.scan();
      app.scan();
      assert.doesNotThrow(() => watcher.emit(lockedFile));
      assert.doesNotThrow(() => watcher.emit(lockedDir));
      assert.equal(logs.length, 2, `expected one line per unreadable path after three scans, got: ${logs.join(" | ")}`);
      assert.equal(logs.filter((l) => l.includes(lockedFile)).length, 1);
      assert.equal(logs.filter((l) => l.includes(lockedDir)).length, 1);
      for (const line of logs) {
        assert.ok(!line.includes("\n"), "log entry must be a single line");
        assert.match(line, /EACCES|EPERM/, `log mentions permission error: ${line}`);
      }

      // After chmod and a scan, the file and folder's file are tracked, searchable, and have history.
      chmodSync(lockedFileAbs, 0o644);
      chmodSync(lockedDirAbs, 0o755);
      app.scan();

      assert.ok(app.files.row(lockedFile), "file is tracked after chmod and scan");
      assert.deepEqual(app.search("tamarind").map((r) => r.path), [lockedFile]);
      assert.equal(app.listFileVersions(lockedFile).versions.length, 1);

      assert.ok(app.files.row(lockedInside), "file inside unlocked folder is tracked after chmod and scan");
      assert.deepEqual(app.search("starfruit").map((r) => r.path), [lockedInside]);
      assert.equal(app.listFileVersions(lockedInside).versions.length, 1);
    } finally {
      try { chmodSync(lockedDirAbs, 0o755); } catch { /* ignore */ }
      try { chmodSync(lockedFileAbs, 0o644); } catch { /* ignore */ }
      if (app) await app.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
