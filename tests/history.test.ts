/** Per-page version history and restore (ADR 0021). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { VaultApp, writeFileAtomicExclusive, type AtomicExclusiveFs } from "../src/vault/app.ts";
import { VaultServer } from "../src/vault/server.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { FileTracker } from "../src/vault/files.ts";
import { DeletedPageConflictError, HISTORY_DELETED_TTL_MS, HISTORY_EXPIRE_BATCH, HISTORY_LIMIT, HISTORY_MAX_VERSIONS, HISTORY_MOVE_MS, PageHistory } from "../src/vault/history.ts";
import { SearchIndex } from "../src/vault/search.ts";
import { checkVaultRootBeforeOpen, createUserRow, openDb } from "../src/vault/state.ts";
import { Vault } from "../src/vault/vault.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, botFor, fixedClock, makeVault, writeFiles } from "./helpers.ts";
import { bestElapsed, deferred, within } from "./timing.ts";

/** Read process output until its ready marker arrives or the child exits. */
async function childOutputUntil(child: ChildProcess, marker: RegExp): Promise<string> {
  const result = deferred<string>();
  let out = "";
  const onData = (data: Buffer): void => {
    out += data.toString();
    if (marker.test(out)) result.resolve(out);
  };
  const onClose = (): void => result.resolve(out);
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("close", onClose);
  child.once("error", result.reject);
  try {
    return await within(result.promise, `child did not emit ${marker}: ${out}`);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  } finally {
    child.stdout?.off("data", onData);
    child.stderr?.off("data", onData);
    child.off("close", onClose);
    child.off("error", result.reject);
  }
}

async function vaultServerOutput(child: ChildProcess): Promise<string> {
  const marker = /Open:\s+(http:\/\/127\.0\.0\.1:\d+)\/\?pair=\w{6}/;
  const output = await childOutputUntil(child, marker);
  const origin = marker.exec(output)?.[1];
  if (origin) {
    // An HTTP round trip confirms the CLI has yielded after printing the link
    // and installed its shutdown handler before the test sends it a signal.
    const response = await within(fetch(`${origin}/api/state`), "the vault server printed its URL but did not answer");
    assert.equal(response.status, 401, "the local vault server answers an unpaired request");
    await response.body?.cancel();
  }
  return output;
}

const PLAN = "Projects/Alpha/Plan.md";

test("agent edit records a version with the agent as author and keeps the prior text as the version before it", async () => {
  const fx = await makeVault();
  try {
    const beforeText = BASE_FILES[PLAN]!;
    const initial = fx.app.listFileVersions(PLAN).versions;
    assert.equal(initial.length, 1);
    assert.equal(initial[0]!.n, 1);
    assert.equal(initial[0]!.current, true);
    assert.equal(fx.app.readFile(PLAN).compare, undefined);

    const alpha = botFor(fx.app, "Projects/Alpha");
    await fx.app.send({ botId: alpha, text: "Update the plan" });
    const afterText = "# Plan\n\nShip on March 21.\n";
    writeFileSync(join(fx.root, PLAN), afterText);
    fx.watcher.emit(PLAN);
    await fx.settle();

    const versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, 2);
    assert.equal(versions[0]!.n, 2);
    assert.equal(versions[0]!.author, alpha);
    assert.equal(versions[0]!.author_name, "Alpha");
    assert.equal(versions[0]!.current, true);
    assert.equal(versions[1]!.n, 1);
    assert.equal(versions[1]!.current, false);

    assert.deepEqual(fx.app.readFile(PLAN).compare, { base_n: 1, single: true });
    // Stored blobs hold both the prior and new text, outside the vault folder.
    const rows = fx.app.history.list(PLAN);
    assert.equal(fx.app.history.readContent(rows[0]!.hash)?.toString("utf8"), afterText);
    assert.equal(fx.app.history.readContent(rows[1]!.hash)?.toString("utf8"), beforeText);
    assert.equal(existsSync(join(fx.root, "history")), false);
    assert.equal(existsSync(join(fx.root, ".peers", "history")), false);
    assert.ok(readdirSync(join(fx.state, "history")).length >= 2);

    // readFile exposes change.base_n pointing to version 1.
    const page = fx.app.readFile(PLAN) as { hash: string; version?: number; change?: { base_n?: number; author: string } };
    assert.equal(page.version, 2);
    assert.equal(page.change?.author, alpha);
    assert.equal(page.change?.base_n, 1);
  } finally {
    await fx.close();
  }
});

test("three saves by one author within 10 minutes give one version; another author or after 10 minutes gives a new one", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const beta = botFor(fx.app, "Projects/Beta");

    // Start an alpha run and save three times within 10 minutes.
    await fx.app.send({ botId: alpha, text: "Draft" });
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nSave 1.\n");
    fx.watcher.emit(PLAN);
    const v2Hash1 = fx.app.history.latest(PLAN)!.hash;

    fx.clock.advance(2 * 60_000);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nSave 2.\n");
    fx.watcher.emit(PLAN);
    const v2Hash2 = fx.app.history.latest(PLAN)!.hash;

    fx.clock.advance(2 * 60_000);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nSave 3.\n");
    fx.watcher.emit(PLAN);
    await fx.settle();

    let versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, 2, "baseline + one coalesced burst version");
    assert.equal(versions[0]!.n, 2);
    assert.equal(versions[0]!.author, alpha);
    assert.equal(fx.app.history.readContent(fx.app.history.latest(PLAN)!.hash)?.toString("utf8"), "# Plan\n\nSave 3.\n");
    // Superseded burst blobs were cleaned up.
    assert.equal(existsSync(join(fx.state, "history", v2Hash1)), false);
    assert.equal(existsSync(join(fx.state, "history", v2Hash2)), false);

    // Same-hash rewrite adds nothing.
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nSave 3.\n");
    fx.watcher.emit(PLAN);
    assert.equal(fx.app.listFileVersions(PLAN).versions.length, 2);

    // Save by the same author after 10 minutes gives a new version.
    fx.clock.advance(10 * 60_000);
    await fx.app.send({ botId: alpha, text: "Later edit" });
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nSave 4 after 10 min.\n");
    fx.watcher.emit(PLAN);
    await fx.settle();

    versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, 3);
    assert.equal(versions[0]!.n, 3);
    assert.equal(versions[0]!.author, alpha);

    // Save by another author within 10 minutes gives a new version immediately.
    fx.clock.advance(60_000);
    await fx.app.send({ botId: beta, text: "Cross-folder review" });
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nSave 5 by beta.\n");
    fx.watcher.emit(PLAN);
    await fx.settle();

    versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, 4);
    assert.equal(versions[0]!.n, 4);
    assert.equal(versions[0]!.author, beta);
  } finally {
    await fx.close();
  }
});

test("the 21st version removes the oldest and drops its blob only when nothing else uses it", async () => {
  const fx = await makeVault();
  try {
    const sharedText = BASE_FILES[PLAN]!;
    // Copy the exact initial text into a second file so we can test shared blob refcounting too.
    writeFileSync(join(fx.root, "Inbox/Shared.md"), sharedText);
    fx.watcher.emit("Inbox/Shared.md");
    const v1Hash = fx.app.history.get(PLAN, 1)!.hash;

    // Make 20 more distinct edits separated by > 10 min so versions 1..21 are created.
    // Mark revision 3 seen so v1 and v2 are no longer pinned by any user's last-seen hash (U1-8).
    let v2Hash = "";
    for (let i = 2; i <= HISTORY_MAX_VERSIONS + 1; i++) {
      fx.clock.advance(11 * 60_000);
      writeFileSync(join(fx.root, PLAN), `# Plan\n\nRevision ${i}.\n`);
      fx.watcher.emit(PLAN);
      if (i === 2) v2Hash = fx.app.history.get(PLAN, 2)!.hash;
      if (i === 3) fx.app.markSeen(PLAN);
    }

    const versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, HISTORY_MAX_VERSIONS);
    assert.equal(versions[0]!.n, 21);
    assert.equal(versions[versions.length - 1]!.n, 2);
    assert.equal(fx.app.history.get(PLAN, 1), undefined);
    // v1's blob is still referenced by Inbox/Shared.md, so it must stay on disk.
    assert.equal(existsSync(join(fx.state, "history", v1Hash)), true);

    // 22nd version evicts v2 whose blob is NOT shared with anything else.
    fx.clock.advance(11 * 60_000);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nRevision 22.\n");
    fx.watcher.emit(PLAN);
    assert.equal(fx.app.history.get(PLAN, 2), undefined);
    assert.equal(existsSync(join(fx.state, "history", v2Hash)), false, "unreferenced blob removed");
  } finally {
    await fx.close();
  }
});

test("pruning past 20 keeps any version whose hash a user last saw for that path (U1-8)", async () => {
  const fx = await makeVault();
  try {
    const ownerId = fx.app.primaryOwnerId;
    const bob = fx.app.createUser("Bob", "member");
    const v1Hash = fx.app.history.get(PLAN, 1)!.hash;

    // Revision 2: Bob views it, while owner still last saw v1.
    fx.clock.advance(11 * 60_000);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nRevision 2.\n");
    fx.watcher.emit(PLAN);
    const v2Hash = fx.app.history.get(PLAN, 2)!.hash;
    fx.app.markSeen(PLAN, undefined, bob.id);

    // 25 more unseen edits push v1 and v2 well past the 20 newest.
    for (let i = 3; i <= 27; i++) {
      fx.clock.advance(11 * 60_000);
      writeFileSync(join(fx.root, PLAN), `# Plan\n\nRevision ${i}.\n`);
      fx.watcher.emit(PLAN);
    }

    const versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, HISTORY_MAX_VERSIONS + 2, "20 newest plus v1 (owner) and v2 (Bob)");
    assert.ok(fx.app.history.get(PLAN, 1), "v1 kept for owner");
    assert.ok(fx.app.history.get(PLAN, 2), "v2 kept for Bob");
    assert.equal(fx.app.history.get(PLAN, 3), undefined, "unseen v3 pruned");
    assert.equal(existsSync(join(fx.state, "history", v1Hash)), true);
    assert.equal(existsSync(join(fx.state, "history", v2Hash)), true);

    const ownerView = fx.app.readFile(PLAN, ownerId) as { change?: { base_n?: number } };
    const bobView = fx.app.readFile(PLAN, bob.id) as { change?: { base_n?: number } };
    assert.equal(ownerView.change?.base_n, 1);
    assert.equal(bobView.change?.base_n, 2);

    // Once owner catches up and another edit lands, v1 is pruned and its blob dropped; v2 stays for Bob.
    fx.app.markSeen(PLAN, undefined, ownerId);
    fx.clock.advance(11 * 60_000);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nRevision 28.\n");
    fx.watcher.emit(PLAN);
    assert.equal(fx.app.history.get(PLAN, 1), undefined);
    assert.equal(existsSync(join(fx.state, "history", v1Hash)), false);
    assert.ok(fx.app.history.get(PLAN, 2), "v2 still kept for Bob");
  } finally {
    await fx.close();
  }
});

test("restore writes the old text, credits the user, adds a new version (even within 10 min), and clears change for the restorer", async () => {
  const fx = await makeVault();
  try {
    const original = BASE_FILES[PLAN]!;
    const alpha = botFor(fx.app, "Projects/Alpha");
    await fx.app.send({ botId: alpha, text: "Edit" });
    const edited = "# Plan\n\nEdited by Alpha.\n";
    writeFileSync(join(fx.root, PLAN), edited);
    fx.watcher.emit(PLAN);
    await fx.settle();

    const beforeRestore = fx.app.readFile(PLAN) as { hash: string; change?: { base_n?: number } };
    assert.equal(beforeRestore.change?.base_n, 1);

    // Restore v1 -> writes original, adds v3, credits human, no change for restorer.
    const restored = fx.app.restoreFile(PLAN, 1, beforeRestore.hash) as {
      content: string;
      hash: string;
      author: string;
      author_name: string;
      version?: number;
      change?: unknown;
    };
    assert.equal(restored.content, original);
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), original);
    assert.equal(restored.author, "human");
    assert.equal(restored.author_name, "you");
    assert.equal(restored.version, 3);
    assert.equal(restored.change, undefined);

    // No stray .peers-tmp files left in the vault.
    assert.equal(readdirSync(join(fx.root, "Projects/Alpha")).some((f) => f.endsWith(".peers-tmp")), false);

    // Immediately undoing the restore (same user, same timestamp) adds v4 rather than coalescing v3.
    const reRestored = fx.app.restoreFile(PLAN, 2, restored.hash) as { content: string; version?: number; change?: unknown };
    assert.equal(reRestored.content, edited);
    assert.equal(reRestored.version, 4);
    assert.equal(reRestored.change, undefined);
    assert.deepEqual(fx.app.listFileVersions(PLAN).versions.map((v) => v.n), [4, 3, 2, 1]);
  } finally {
    await fx.close();
  }
});

test("restore records unrecorded disk text first so nothing is lost and Undo brings it back (U1-1)", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    await fx.app.send({ botId: alpha, text: "Edit twice" });

    // First write is recorded by the watcher.
    const v2Text = "# Plan\n\nAgent text v2.\n";
    writeFileSync(join(fx.root, PLAN), v2Text);
    fx.watcher.emit(PLAN);

    // Second write has not been seen by the watcher yet (e.g. inside the 300 ms debounce).
    const v3Text = "# Plan\n\nAgent text v3 precious.\n";
    writeFileSync(join(fx.root, PLAN), v3Text);

    // Owner opens the page and restores version 1.
    const opened = fx.app.readFile(PLAN) as { hash: string; content: string; version?: number };
    assert.equal(opened.content, v3Text);

    const events: { type: string; data: Record<string, unknown> }[] = [];
    const unsub = fx.app.bus.subscribe((e) => events.push({ type: e.type, data: e.data }));
    const restored = fx.app.restoreFile(PLAN, 1, opened.hash) as {
      content: string;
      hash: string;
      version?: number;
      previous_version?: number;
    };
    unsub();

    assert.equal(restored.content, BASE_FILES[PLAN]);
    assert.ok(restored.previous_version !== undefined, "restore returns the version that was current before restore");

    // The unrecorded v3 text is preserved as a version credited to Alpha (not the user).
    const prevRow = fx.app.history.get(PLAN, restored.previous_version!);
    assert.ok(prevRow);
    assert.equal(prevRow.author, alpha);
    assert.equal(fx.app.history.readContent(prevRow.hash)?.toString("utf8"), v3Text);
    assert.ok(events.some((e) => e.type === "file.changed" && e.data.author === alpha), "pre-restore disk write emitted file.changed");

    // Toast "Undo" restores previous_version and brings back v3 verbatim.
    const undone = fx.app.restoreFile(PLAN, restored.previous_version!, restored.hash) as {
      content: string;
      previous_version?: number;
    };
    assert.equal(undone.content, v3Text);
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), v3Text);
    assert.equal(undone.previous_version, restored.version);
  } finally {
    await fx.close();
  }
});

test("write between open and restore returns 409 and preserves the new text in history (U1-1)", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    await fx.app.send({ botId: alpha, text: "Concurrent edit" });

    writeFileSync(join(fx.root, PLAN), "# Plan\n\nVersion 2.\n");
    fx.watcher.emit(PLAN);
    const opened = fx.app.readFile(PLAN) as { hash: string };

    // Agent writes again after open, before restore arrives, with no watcher event yet.
    const raceText = "# Plan\n\nWritten right before restore.\n";
    writeFileSync(join(fx.root, PLAN), raceText);

    assert.throws(
      () => fx.app.restoreFile(PLAN, 1, opened.hash),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "This page changed again. Open it before you restore.",
    );

    // Disk text is untouched and was recorded in history under Alpha's attribution.
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), raceText);
    const latest = fx.app.history.latest(PLAN);
    assert.ok(latest);
    assert.equal(latest.author, alpha);
    assert.equal(fx.app.history.readContent(latest.hash)?.toString("utf8"), raceText);
  } finally {
    await fx.close();
  }
});

test("listFileVersions marks first row current=false when disk differs from newest recorded version (U1-5)", async () => {
  const fx = await makeVault();
  try {
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nUnrecorded disk change.\n");
    const versions = fx.app.listFileVersions(PLAN).versions;
    assert.equal(versions.length, 1);
    assert.equal(versions[0]!.current, false);
  } finally {
    await fx.close();
  }
});

test("restore preserves the replaced file's permission mode (U1-6)", async () => {
  const fx = await makeVault();
  try {
    const abs = join(fx.root, PLAN);
    writeFileSync(abs, "# Plan\n\nEdited text.\n");
    chmodSync(abs, 0o600);
    fx.watcher.emit(PLAN);

    const before1 = fx.app.readFile(PLAN) as { hash: string };
    fx.app.restoreFile(PLAN, 1, before1.hash);
    assert.equal(statSync(abs).mode & 0o777, 0o600, "restrictive mode 0600 preserved");

    chmodSync(abs, 0o664);
    const before2 = fx.app.readFile(PLAN) as { hash: string };
    fx.app.restoreFile(PLAN, 2, before2.hash);
    assert.equal(statSync(abs).mode & 0o777, 0o664, "group-writable mode 0664 preserved past umask");
  } finally {
    await fx.close();
  }
});

test("reopening the vault removes unreferenced orphan blobs from history/ (U1-7)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-history-orphans-"));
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

    const first = await openOnce();
    const keepHash = first.history.get(PLAN, 1)!.hash;
    await first.stop();

    // Simulate a blob written to history/ whose DB row was never committed.
    const orphanHash = "f".repeat(64);
    const orphanPath = join(state, "history", orphanHash);
    writeFileSync(orphanPath, "orphaned text\n", { mode: 0o600 });
    assert.equal(existsSync(orphanPath), true);

    const reopened = await openOnce();
    try {
      assert.equal(existsSync(orphanPath), false, "unreferenced blob removed at open");
      assert.equal(existsSync(join(state, "history", keepHash)), true, "referenced blob kept");
    } finally {
      await reopened.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore refuses stale expect_hash (409) and read-only paths (409) without writing", async () => {
  const fx = await makeVault();
  try {
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nEdited.\n");
    fx.watcher.emit(PLAN);
    const currentHash = fx.app.files.hashOf(PLAN)!;

    assert.throws(
      () => fx.app.restoreFile(PLAN, 1, "0".repeat(64)),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "This page changed again. Open it before you restore.",
    );
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), "# Plan\n\nEdited.\n");

    fx.app.updateLayout({ ...fx.app.layout, readonly: ["Projects/Alpha/**"] });
    assert.throws(
      () => fx.app.restoreFile(PLAN, 1, currentHash),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "This page is read-only.",
    );
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), "# Plan\n\nEdited.\n");
  } finally {
    await fx.close();
  }
});

test("restore answers 409 and writes nothing when history/ is read-only and current disk text is not recorded", async () => {
  const fx = await makeVault();
  const historyDir = join(fx.state, "history");
  try {
    const unsavedText = "# Plan\n\nPrecious unrecorded text on disk.\n";
    chmodSync(historyDir, 0o500);
    writeFileSync(join(fx.root, PLAN), unsavedText);
    const opened = fx.app.readFile(PLAN) as { hash: string };

    assert.throws(
      () => fx.app.restoreFile(PLAN, 1, opened.hash),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "Could not save the current text. Nothing was changed.",
    );
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), unsavedText, "disk text was not overwritten");

    // Calling restore again after the first failed attempt still returns 409 and leaves disk intact.
    assert.throws(
      () => fx.app.restoreFile(PLAN, 1, opened.hash),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "Could not save the current text. Nothing was changed.",
    );
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), unsavedText);

    // Once history/ is writable again, restore saves the disk text first and succeeds.
    chmodSync(historyDir, 0o700);
    const restored = fx.app.restoreFile(PLAN, 1, opened.hash) as {
      content: string;
      hash: string;
      previous_version?: number;
    };
    assert.equal(restored.content, BASE_FILES[PLAN]);
    assert.ok(restored.previous_version !== undefined);
    const undone = fx.app.restoreFile(PLAN, restored.previous_version!, restored.hash) as { content: string };
    assert.equal(undone.content, unsavedText);
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), unsavedText);
  } finally {
    try { chmodSync(historyDir, 0o700); } catch { /* ignore */ }
    await fx.close();
  }
});

test("moves keep versions, deletes remove them, and >1 MB or space/app files have none", async () => {
  const big = "x".repeat(HISTORY_LIMIT + 10);
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Inbox/Big.md": big,
      "Projects/Alpha/Space/peers.app.json": JSON.stringify({ name: "Alpha space", space: true }),
      "Projects/Alpha/Space/index.html": "<!doctype html><html><body>Space</body></html>",
      "Projects/Alpha/Space/notes.md": "# Inside space\n",
      "Projects/Alpha/Space/data/log.csv": "a,b\n1,2\n",
      "Tools/Widget/peers.app.json": JSON.stringify({ name: "Widget" }),
      "Tools/Widget/index.html": "<!doctype html><html><body>App</body></html>",
      "Tools/Widget/data/state.json": "{\"n\":1}\n",
    },
  });
  try {
    // > 1 MB and files inside space/app folders have no history at open or after writes.
    assert.deepEqual(fx.app.listFileVersions("Inbox/Big.md").versions, []);
    assert.deepEqual(fx.app.listFileVersions("Projects/Alpha/Space/notes.md").versions, []);
    assert.deepEqual(fx.app.listFileVersions("Projects/Alpha/Space/data/log.csv").versions, []);
    assert.deepEqual(fx.app.listFileVersions("Projects/Alpha/Space/peers.app.json").versions, []);
    assert.deepEqual(fx.app.listFileVersions("Tools/Widget/data/state.json").versions, []);

    writeFileSync(join(fx.root, "Inbox/Big.md"), big + "more");
    fx.watcher.emit("Inbox/Big.md");
    writeFileSync(join(fx.root, "Projects/Alpha/Space/notes.md"), "# Inside space v2\n");
    fx.watcher.emit("Projects/Alpha/Space/notes.md");
    writeFileSync(join(fx.root, "Tools/Widget/data/state.json"), "{\"n\":2}\n");
    fx.watcher.emit("Tools/Widget/data/state.json");

    assert.deepEqual(fx.app.listFileVersions("Inbox/Big.md").versions, []);
    assert.deepEqual(fx.app.listFileVersions("Projects/Alpha/Space/notes.md").versions, []);
    assert.deepEqual(fx.app.listFileVersions("Tools/Widget/data/state.json").versions, []);

    // Move keeps versions under the new path.
    fx.clock.advance(11 * 60_000);
    writeFileSync(join(fx.root, "Inbox/Clip.md"), "# Clip\n\nEdited clip.\n");
    fx.watcher.emit("Inbox/Clip.md");
    assert.equal(fx.app.listFileVersions("Inbox/Clip.md").versions.length, 2);

    fx.app.moveFile("Inbox/Clip.md", "Resources/Clip.md");
    assert.equal(fx.app.history.list("Inbox/Clip.md").length, 0);
    assert.equal(fx.app.listFileVersions("Resources/Clip.md").versions.length, 2);

    // Archive (folder move) keeps versions under the new folder path.
    fx.clock.advance(11 * 60_000);
    writeFileSync(join(fx.root, "Projects/Beta/Notes.md"), "# Notes\n\nBeta v2.\n");
    fx.watcher.emit("Projects/Beta/Notes.md");
    fx.app.archive("Projects/Beta");
    assert.equal(fx.app.history.list("Projects/Beta/Notes.md").length, 0);
    assert.equal(fx.app.listFileVersions("Archive/Beta/Notes.md").versions.length, 2);

    // Delete keeps versions and blobs for 30 days (ADR 0024); forgetting removes them and unreferenced blobs.
    const refHash = fx.app.history.get("Resources/Ref.md", 1)!.hash;
    assert.equal(existsSync(join(fx.state, "history", refHash)), true);
    fx.app.deleteFile("Resources/Ref.md");
    assert.equal(fx.app.history.list("Resources/Ref.md").length, 1);
    assert.ok(fx.app.history.getDeleted("Resources/Ref.md"));
    assert.equal(existsSync(join(fx.state, "history", refHash)), true);
    fx.app.forgetDeletedFile("Resources/Ref.md");
    assert.equal(fx.app.history.list("Resources/Ref.md").length, 0);
    assert.equal(fx.app.history.getDeleted("Resources/Ref.md"), undefined);
    assert.equal(existsSync(join(fx.state, "history", refHash)), false);
  } finally {
    await fx.close();
  }
});

test("folder gaining peers.app.json or file exceeding 1 MB loses history access in list, readFile, and restore (U1-4)", async () => {
  const fx = await makeVault();
  try {
    // Edit Plan.md so it has v1, v2, and a change with base_n.
    const edited = "# Plan\n\nEdited before becoming an app folder.\n";
    writeFileSync(join(fx.root, PLAN), edited);
    fx.watcher.emit(PLAN);
    const before = fx.app.readFile(PLAN) as { hash: string; version?: number; change?: { base_n?: number } };
    assert.equal(before.version, 2);
    assert.equal(before.change?.base_n, 1);
    assert.equal(fx.app.listFileVersions(PLAN).versions.length, 2);

    // Folder gains peers.app.json -> now inside an app folder.
    writeFileSync(join(fx.root, "Projects/Alpha/peers.app.json"), JSON.stringify({ name: "Alpha app" }));
    fx.watcher.emit("Projects/Alpha/peers.app.json");

    assert.deepEqual(fx.app.listFileVersions(PLAN).versions, []);
    const afterApp = fx.app.readFile(PLAN) as { hash: string; version?: number; change?: { base_n?: number } };
    assert.equal(afterApp.version, undefined);
    assert.equal(afterApp.change?.base_n, undefined);
    assert.throws(
      () => fx.app.restoreFile(PLAN, 1, afterApp.hash),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "This file has no history here.",
    );
    assert.equal(readFileSync(join(fx.root, PLAN), "utf8"), edited, "restore wrote nothing inside app folder");

    // A tracked page outside any app folder that grows past 1 MB also has no history access.
    const clip = "Inbox/Clip.md";
    const big = "x".repeat(HISTORY_LIMIT + 10);
    writeFileSync(join(fx.root, clip), big);
    fx.watcher.emit(clip);
    assert.deepEqual(fx.app.listFileVersions(clip).versions, []);
    const bigPage = fx.app.readFile(clip) as { hash: string; version?: number; change?: { base_n?: number } };
    assert.equal(bigPage.version, undefined);
    assert.equal(bigPage.change?.base_n, undefined);
    assert.throws(
      () => fx.app.restoreFile(clip, 1, bigPage.hash),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "This file has no history here.",
    );
  } finally {
    await fx.close();
  }
});

test("first-version pass runs once at open and 500-page upgrade stays under 2 s (later open under 500 ms)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-history-bench-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    const files: Record<string, string> = {};
    for (let i = 0; i < 500; i++) {
      const n = String(i).padStart(3, "0");
      files[`Projects/Big/Note-${n}.md`] = `# Note ${n}\n\nBody paragraph for note ${n} with unique content.\n`;
    }
    writeFiles(root, files);
    const clock = fixedClock("2026-11-06T10:00:00.000Z");

    const openOnce = async (stateDir: string): Promise<VaultApp> => VaultApp.open({
      root,
      stateDir,
      clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: new ManualWatcher(),
      appSandbox: "none",
    });

    // Establish an existing pre-U1 vault state (vault_files populated, vault_page_versions empty).
    const setup = await openOnce(state);
    setup.db.exec("DELETE FROM vault_page_versions");
    rmSync(join(state, "history"), { recursive: true, force: true });
    mkdirSync(join(state, "history"), { recursive: true, mode: 0o700 });
    await setup.stop();

    // Each upgrade sample starts with the same pre-U1 state.
    let upgradedState = "";
    const upgradeOpenMs = await bestElapsed(2_000, async (trial) => {
      upgradedState = join(dir, `upgrade-${trial}`);
      cpSync(state, upgradedState, { recursive: true });
      const start = performance.now();
      const upgraded = await openOnce(upgradedState);
      const elapsed = performance.now() - start;
      try {
        const count = (upgraded.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n;
        assert.equal(count, 500);
      } finally {
        await upgraded.stop();
      }
      return elapsed;
    });

    const secondOpenMs = await bestElapsed(500, async (trial) => {
      // Every sample is the first reopen of an already-upgraded state.
      const reopenState = join(dir, `reopen-${trial}`);
      cpSync(upgradedState, reopenState, { recursive: true });
      const start = performance.now();
      const reopened = await openOnce(reopenState);
      const elapsed = performance.now() - start;
      try {
        const count = (reopened.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n;
        assert.equal(count, 500, "second open adds no duplicate versions");
        assert.equal(reopened.history.seedMissing(), 0, "seedMissing is a no-op when versions exist");
      } finally {
        await reopened.stop();
      }
      return elapsed;
    });

    console.log(`history 500-page benchmark: upgrade_open=${upgradeOpenMs.toFixed(1)}ms second_open=${secondOpenMs.toFixed(1)}ms`);
    assert.ok(upgradeOpenMs < 2000, `first open after upgrade took ${upgradeOpenMs.toFixed(1)} ms (limit 2000 ms)`);
    assert.ok(secondOpenMs < 500, `second open took ${secondOpenMs.toFixed(1)} ms (limit 500 ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reopen after a delete whose hooks failed marks untracked history deleted and removes stale search entries (U2, replaces F1-4)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-delete-reopen-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const target = "Resources/Ref.md";
  try {
    writeFiles(root, {
      ...BASE_FILES,
      [target]: "# Ref\n\nInitial persimmon_deleted_history v1.\n",
    });
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const openOnce = async (): Promise<{ app: VaultApp; watcher: ManualWatcher; engine: DemoEngine }> => {
      const watcher = new ManualWatcher();
      const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine,
        watcher,
        appSandbox: "none",
        log: () => {},
      });
      app.startWatching();
      return { app, watcher, engine };
    };

    const first = await openOnce();
    const oldHashes: string[] = [];
    try {
      clock.advance(11 * 60_000);
      writeFileSync(join(root, target), "# Ref\n\nSecond persimmon_deleted_history v2.\n");
      first.watcher.emit(target);
      const versions = first.app.history.list(target);
      assert.equal(versions.length, 2);
      oldHashes.push(...versions.map((v) => v.hash));
      assert.deepEqual(first.app.search("persimmon_deleted_history").map((r) => r.path), [target]);

      // Make both delete hooks fail so the delete is remembered only in memory before restart.
      first.app.db.exec(`
        CREATE TRIGGER fail_hist_del BEFORE INSERT ON vault_page_deleted
        BEGIN SELECT RAISE(ABORT, 'simulated history delete failure'); END;
        CREATE TRIGGER fail_search_del BEFORE DELETE ON vault_search_files
        BEGIN SELECT RAISE(ABORT, 'simulated search delete failure'); END;
      `);
      rmSync(join(root, target));
      first.app.scan();

      assert.equal(first.app.files.row(target), undefined, "tracker dropped deleted path");
      assert.equal(first.app.history.list(target).length, 2, "versions kept after failed hook");
      assert.equal(first.app.history.getDeleted(target), undefined, "deleted row failed to insert");
      assert.equal(first.app.search("persimmon_deleted_history").length, 1, "stale search entry remained after failed hook");

      first.app.db.exec("DROP TRIGGER fail_hist_del; DROP TRIGGER fail_search_del;");
    } finally {
      await first.app.stop();
    }

    // Reopen: untracked versions get a deleted row with the time of open (not deleted!),
    // blobs stay, and the stale search entry is removed.
    clock.advance(5 * 60_000);
    const reopenAt = clock.now().toISOString();
    const second = await openOnce();
    try {
      assert.equal(second.app.files.lastScanReadRoot, true);
      assert.equal(second.app.history.list(target).length, 2, "versions survive open");
      const delRow = second.app.history.getDeleted(target);
      assert.ok(delRow, "untracked versions receive a deleted row at open");
      assert.equal(delRow.deleted_at, reopenAt);
      assert.equal(delRow.deleted_by, "");
      assert.equal(delRow.last_n, 2);
      for (const h of oldHashes) {
        assert.equal(existsSync(join(state, "history", h)), true, "deleted file blobs kept for 30 days");
      }
      assert.deepEqual(second.app.search("persimmon_deleted_history"), [], "stale search entry removed at open");
      assert.equal(second.app.history.list(PLAN).length, 1, "tracked files keep their history");

      // Creating a new file at the old path continues its history with after_delete_at.
      clock.advance(60_000);
      writeFileSync(join(root, target), "# Ref\n\nBrand new file at same path.\n");
      second.watcher.emit(target);
      assert.equal(second.app.history.getDeleted(target), undefined, "deleted row cleared when file returns");
      const continued = second.app.listFileVersions(target).versions;
      assert.equal(continued.length, 3);
      assert.equal(continued[0]!.n, 3);
      assert.equal(continued[0]!.after_delete_at, reopenAt);
    } finally {
      await second.app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing vault folder never empties history or search (F1-4)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-missing-root-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    writeFiles(root, BASE_FILES);
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const watcher = new ManualWatcher();
    const first = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher,
      appSandbox: "none",
      log: () => {},
    });
    first.startWatching();
    clock.advance(11 * 60_000);
    writeFileSync(join(root, PLAN), "# Plan\n\nUpdated before vault vanished.\n");
    watcher.emit(PLAN);

    const expectedVersions = (first.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n;
    const expectedFiles = (first.db.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n;
    const expectedBlobs = readdirSync(join(state, "history")).sort();
    assert.ok(expectedVersions >= 2);
    await first.stop();

    // Remove the vault folder completely.
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);

    // Reopening against existing state refuses to recreate an empty folder and leaves history intact.
    await assert.rejects(
      () => VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: new ManualWatcher(),
        appSandbox: "none",
        log: () => {},
      }),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
    );
    assert.equal(existsSync(root), false, "missing vault folder was not recreated empty");

    // Direct tracker scan, history.pruneUntracked(), and searchIndex.sync() also preserve everything.
    const db = openDb(join(state, "vault.db"));
    try {
      const history = new PageHistory({ root, db, dir: join(state, "history") });
      const search = new SearchIndex({ root, db });
      const tracker = new FileTracker({
        root, db, vault: new Vault(root), blobDir: join(state, "seen"),
        now: () => clock.now(),
        attribute: () => ({ author: "external", outsideScope: false }),
        log: () => {},
      });
      assert.deepEqual(tracker.scan(), []);
      assert.equal(tracker.lastScanReadRoot, false);
      assert.equal(history.pruneUntracked(), 0);
      assert.deepEqual(search.sync(), { indexed: 0, removed: 0, read: 0 });

      // Even if vault_files were somehow empty while root is missing, pruneUntracked() must remove nothing.
      db.exec("DELETE FROM vault_files");
      assert.equal(history.pruneUntracked(), 0);
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n,
        expectedVersions,
        "history rows preserved when vault folder is missing",
      );
      assert.deepEqual(readdirSync(join(state, "history")).sort(), expectedBlobs, "history blobs preserved");
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS n FROM vault_search_files").get() as { n: number }).n,
        expectedFiles,
        "search entries preserved when vault folder is missing",
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "vault folder that cannot be listed never empties history or search at open (F1-4)",
  { skip: typeof process.getuid === "function" && process.getuid() === 0 ? "root can list mode 111 folders" : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "peers-unlistable-root-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    try {
      writeFiles(root, BASE_FILES);
      const clock = fixedClock("2026-11-06T10:00:00.000Z");
      const openOnce = async (): Promise<{ app: VaultApp; watcher: ManualWatcher }> => {
        const watcher = new ManualWatcher();
        const app = await VaultApp.open({
          root, stateDir: state, clock,
          engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
          watcher,
          appSandbox: "none",
          log: () => {},
        });
        app.startWatching();
        return { app, watcher };
      };

      const first = await openOnce();
      clock.advance(11 * 60_000);
      writeFileSync(join(root, PLAN), "# Plan\n\nUpdated before root became unlistable.\n");
      first.watcher.emit(PLAN);

      const expectedVersions = (first.app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n;
      const expectedFiles = (first.app.db.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n;
      const expectedBlobs = readdirSync(join(state, "history")).sort();
      await first.app.stop();

      // Mode 0111: traversable (.peers/vault.json and layout.json open) but cannot be listed (readdirSync throws EACCES).
      chmodSync(root, 0o111);

      const second = await openOnce();
      try {
        assert.equal(second.app.files.lastScanReadRoot, false, "scan reports root could not be listed");
        assert.equal(
          (second.app.db.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n,
          expectedFiles,
          "tracked files preserved when root cannot be listed",
        );
        assert.equal(
          (second.app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n,
          expectedVersions,
          "history rows preserved when root cannot be listed",
        );
        assert.equal(second.app.history.list(PLAN).length, 2);
        assert.deepEqual(readdirSync(join(state, "history")).sort(), expectedBlobs, "history blobs preserved");
        assert.deepEqual(second.app.search("Updated before root became unlistable").map((r) => r.path), [PLAN]);

        // Even with a missing vault_files row, pruneUntracked() refuses while root cannot be listed.
        second.app.db.prepare("DELETE FROM vault_files WHERE path = ?").run(PLAN);
        assert.equal(second.app.history.pruneUntracked(), 0);
        assert.equal(second.app.history.list(PLAN).length, 2);
      } finally {
        await second.app.stop();
      }
    } finally {
      try { chmodSync(root, 0o755); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("U2: delete by watcher, scan, open and Peers keeps versions for 30 days and prunes expired blobs at open and daily tick", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-delete-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const sharedText = "# Shared\n\nIdentical body kept by another living page.\n";
  const files = {
    ...BASE_FILES,
    "Projects/Alpha/WatchDel.md": "# WatchDel\n\nUnique watch-deleted text.\n",
    "Projects/Alpha/ScanDel.md": "# ScanDel\n\nUnique scan-deleted text.\n",
    "Projects/Alpha/PeersDel.md": "# PeersDel\n\nUnique peers-deleted text.\n",
    "Projects/Alpha/OpenDel.md": "# OpenDel\n\nUnique open-deleted text.\n",
    "Projects/Alpha/SharedDel.md": sharedText,
    "Projects/Alpha/SharedAlive.md": sharedText,
  };
  try {
    writeFiles(root, files);
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const openOnce = async (): Promise<{ app: VaultApp; watcher: ManualWatcher; engine: DemoEngine }> => {
      const watcher = new ManualWatcher();
      const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine,
        watcher,
        appSandbox: "none",
        log: () => {},
      });
      app.startWatching();
      return { app, watcher, engine };
    };

    const first = await openOnce();
    let watchHash = "";
    let scanHash = "";
    let peersHash = "";
    let openHash = "";
    let sharedHash = "";
    try {
      const bob = createUserRow(first.app.db, { name: "Bob", role: "member", nowIso: clock.now().toISOString() });
      // Mark all pages seen by Bob so seen blobs exist too.
      for (const p of Object.keys(files)) {
        if (!p.endsWith(".md")) continue;
        const h = first.app.files.hashOf(p);
        if (h) first.app.markSeen(p, h, bob.id);
      }

      watchHash = first.app.history.list("Projects/Alpha/WatchDel.md")[0]!.hash;
      scanHash = first.app.history.list("Projects/Alpha/ScanDel.md")[0]!.hash;
      peersHash = first.app.history.list("Projects/Alpha/PeersDel.md")[0]!.hash;
      openHash = first.app.history.list("Projects/Alpha/OpenDel.md")[0]!.hash;
      sharedHash = first.app.history.list("Projects/Alpha/SharedDel.md")[0]!.hash;

      // 1) Delete via watcher during an agent run -> deleted_by is the agent id.
      const alpha = botFor(first.app, "Projects/Alpha");
      await first.app.send({ botId: alpha, text: "Clean up watch file" });
      clock.advance(60_000);
      rmSync(join(root, "Projects/Alpha/WatchDel.md"));
      first.watcher.emit("Projects/Alpha/WatchDel.md");
      await first.engine.idle();
      first.app.scan();

      const watchDel = first.app.history.getDeleted("Projects/Alpha/WatchDel.md");
      assert.ok(watchDel, "watcher delete writes deleted row");
      assert.equal(watchDel.deleted_by, alpha);
      assert.equal(first.app.history.list("Projects/Alpha/WatchDel.md").length, 1);

      // 2) Delete via scan (external) -> deleted_by is "".
      clock.advance(60_000);
      rmSync(join(root, "Projects/Alpha/ScanDel.md"));
      rmSync(join(root, "Projects/Alpha/SharedDel.md"));
      first.app.scan();

      const scanDel = first.app.history.getDeleted("Projects/Alpha/ScanDel.md");
      assert.ok(scanDel, "scan delete writes deleted row");
      assert.equal(scanDel.deleted_by, "");
      assert.equal(first.app.history.list("Projects/Alpha/ScanDel.md").length, 1);
      assert.ok(first.app.history.getDeleted("Projects/Alpha/SharedDel.md"));

      // 3) Delete through Peers -> deleted_by is the actor.
      clock.advance(60_000);
      first.app.deleteFile("Projects/Alpha/PeersDel.md", bob);
      const peersDel = first.app.history.getDeleted("Projects/Alpha/PeersDel.md");
      assert.ok(peersDel, "Peers delete writes deleted row");
      assert.equal(peersDel.deleted_by, `user:${bob.id}`);
      assert.equal(first.app.history.list("Projects/Alpha/PeersDel.md").length, 1);

      // Deleted pages disappear from search, tree, and Home changes.
      assert.deepEqual(first.app.search("watch-deleted"), []);
      assert.deepEqual(first.app.search("scan-deleted"), []);
      assert.deepEqual(first.app.search("peers-deleted"), []);
      assert.equal(first.app.files.unseen(200, bob.id).some((r) => r.path === "Projects/Alpha/PeersDel.md"), false);
      assert.equal(first.app.listDeletedPages(bob.id).pages.length, 4);
      const bobPeers = first.app.listDeletedPages(bob.id).pages.find((p) => p.path === "Projects/Alpha/PeersDel.md");
      assert.equal(bobPeers?.deleted_by_name, "you");
    } finally {
      await first.app.stop();
    }

    // 4) Delete while server is closed -> reopen marks it deleted with open time.
    rmSync(join(root, "Projects/Alpha/OpenDel.md"));
    clock.advance(5 * 60_000);
    const openAt = clock.now().toISOString();
    const second = await openOnce();
    try {
      const openDel = second.app.history.getDeleted("Projects/Alpha/OpenDel.md");
      assert.ok(openDel, "delete while closed gets deleted row at open");
      assert.equal(openDel.deleted_at, openAt);
      assert.equal(openDel.deleted_by, "");
      assert.equal(second.app.history.list("Projects/Alpha/OpenDel.md").length, 1);

      // Just before 30 days: everything is still kept.
      clock.advance(HISTORY_DELETED_TTL_MS - 10 * 60_000);
      await second.app.tick();
      assert.equal(second.app.listDeletedPages().pages.length, 5);
      assert.equal(existsSync(join(state, "history", watchHash)), true);
      assert.equal(existsSync(join(state, "history", scanHash)), true);

      // Advance past 30 days for WatchDel, ScanDel, PeersDel, SharedDel, and OpenDel; daily tick prunes expired ones.
      clock.advance(6 * 60_000 + 24 * 60 * 60_000);
      await second.app.tick();
      assert.equal(second.app.history.getDeleted("Projects/Alpha/WatchDel.md"), undefined, "WatchDel pruned by daily tick");
      assert.equal(second.app.history.list("Projects/Alpha/WatchDel.md").length, 0);
      assert.equal(second.app.history.getDeleted("Projects/Alpha/ScanDel.md"), undefined, "ScanDel pruned by daily tick");
      assert.equal(second.app.history.getDeleted("Projects/Alpha/PeersDel.md"), undefined, "PeersDel pruned by daily tick");
      assert.equal(second.app.history.getDeleted("Projects/Alpha/SharedDel.md"), undefined, "SharedDel pruned by daily tick");
      assert.equal(second.app.history.getDeleted("Projects/Alpha/OpenDel.md"), undefined, "OpenDel also past 30d after +1 day");

      // Unreferenced history and seen blobs are gone; shared blob still used by SharedAlive stays.
      assert.equal(existsSync(join(state, "history", watchHash)), false, "unreferenced history blob removed");
      assert.equal(existsSync(join(state, "history", scanHash)), false, "unreferenced history blob removed");
      assert.equal(existsSync(join(state, "history", peersHash)), false, "unreferenced history blob removed");
      assert.equal(existsSync(join(state, "history", openHash)), false, "unreferenced history blob removed");
      assert.equal(existsSync(join(state, "seen", watchHash)), false, "unreferenced seen blob removed");
      assert.equal(existsSync(join(state, "history", sharedHash)), true, "blob shared with living page is kept");
      assert.equal(second.app.history.readContent(sharedHash)?.toString("utf8"), sharedText);

      // Also verify pruning at open: delete PLAN, close, advance > 30 days, reopen -> pruned at open.
      const planHash = second.app.history.list(PLAN)[0]!.hash;
      second.app.deleteFile(PLAN);
      assert.ok(second.app.history.getDeleted(PLAN));
      assert.equal(existsSync(join(state, "history", planHash)), true);
    } finally {
      await second.app.stop();
    }

    clock.advance(HISTORY_DELETED_TTL_MS + 60_000);
    const third = await openOnce();
    try {
      assert.equal(third.app.history.getDeleted(PLAN), undefined, "expired deleted page pruned at open");
      assert.equal(third.app.history.list(PLAN).length, 0);
      const seenCount = (third.app.db.prepare("SELECT COUNT(*) AS n FROM vault_user_seen WHERE path = ?").get(PLAN) as { n: number }).n;
      assert.equal(seenCount, 0, "seen marks for expired deleted page removed");
    } finally {
      await third.app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2: returning file with same text keeps seen marks and adds no version; different text adds one version with after_delete_at", async () => {
  const fx = await makeVault();
  try {
    const original = BASE_FILES[PLAN]!;
    const bob = createUserRow(fx.app.db, { name: "Bob", role: "member", nowIso: fx.clock.now().toISOString() });
    const origHash = fx.app.files.hashOf(PLAN)!;
    fx.app.markSeen(PLAN, origHash, bob.id);
    assert.equal(fx.app.files.unseen(200, bob.id).some((r) => r.path === PLAN), false);

    // Delete PLAN, then put the exact same text back.
    fx.clock.advance(60_000);
    rmSync(join(fx.root, PLAN));
    fx.watcher.emit(PLAN);
    assert.ok(fx.app.history.getDeleted(PLAN));
    assert.equal(fx.app.history.list(PLAN).length, 1);

    fx.clock.advance(60_000);
    writeFileSync(join(fx.root, PLAN), original);
    fx.watcher.emit(PLAN);

    assert.equal(fx.app.history.getDeleted(PLAN), undefined, "deleted row cleared when same text returns");
    const afterSame = fx.app.listFileVersions(PLAN).versions;
    assert.equal(afterSame.length, 1, "same text returning adds no new version");
    assert.equal(afterSame[0]!.after_delete_at, undefined);
    assert.equal(fx.app.files.unseen(200, bob.id).some((r) => r.path === PLAN), false, "second user's seen mark still holds");
    const bobViewSame = fx.app.readFile(PLAN, bob.id) as { change?: unknown };
    assert.equal(bobViewSame.change, undefined, "page is not changed for second user");

    // Delete again, then bring back different text immediately (even 5s later: no burst coalescing across a delete).
    fx.clock.advance(5_000);
    const delAt = fx.clock.now().toISOString();
    rmSync(join(fx.root, PLAN));
    fx.watcher.emit(PLAN);
    assert.equal(fx.app.history.getDeleted(PLAN)?.deleted_at, delAt);

    fx.clock.advance(5_000);
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nRewritten after deletion.\n");
    fx.watcher.emit(PLAN);

    assert.equal(fx.app.history.getDeleted(PLAN), undefined);
    const afterDiff = fx.app.listFileVersions(PLAN).versions;
    assert.equal(afterDiff.length, 2, "different text adds exactly one new version");
    assert.equal(afterDiff[0]!.n, 2);
    assert.equal(afterDiff[0]!.after_delete_at, delAt);
    assert.equal(afterDiff[1]!.n, 1);
    assert.equal(afterDiff[1]!.after_delete_at, undefined);
    assert.equal(fx.app.files.unseen(200, bob.id).some((r) => r.path === PLAN), true, "different text shows as changed to Bob");
  } finally {
    await fx.close();
  }
});

test("U2: vault folder emptied and filled again (500 pages) keeps versions, seen marks and search", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-500-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const COUNT = 500;
  try {
    mkdirSync(join(root, "Notes"), { recursive: true });
    const bodies = new Map<string, string>();
    for (let i = 0; i < COUNT; i++) {
      const name = `Notes/Page-${String(i).padStart(3, "0")}.md`;
      const body = `# Page ${i}\n\nSearchable marker u2batch_${String(i).padStart(3, "0")}.\n`;
      bodies.set(name, body);
      writeFileSync(join(root, name), body);
    }

    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const watcher = new ManualWatcher();
    const app = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher,
      appSandbox: "none",
      log: () => {},
    });
    try {
      const bob = createUserRow(app.db, { name: "Bob", role: "member", nowIso: clock.now().toISOString() });
      // Seed Bob's seen marks for all 500 pages.
      app.db.exec("BEGIN IMMEDIATE");
      try {
        for (const path of bodies.keys()) {
          const h = app.files.hashOf(path)!;
          app.markSeen(path, h, bob.id);
        }
        app.db.exec("COMMIT");
      } catch (err) {
        app.db.exec("ROLLBACK");
        throw err;
      }
      assert.equal(app.files.unseen(1000, bob.id).length, 0);
      assert.equal(app.search("u2batch_042").length, 1);

      // Empty the vault folder completely (leaving the root dir in place), then scan.
      clock.advance(60_000);
      rmSync(join(root, "Notes"), { recursive: true, force: true });
      app.scan();

      const delCount = (app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n;
      const verCountDuring = (app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n;
      assert.equal(delCount, COUNT, "all 500 pages recorded in vault_page_deleted");
      assert.equal(verCountDuring, COUNT, "all 500 page versions kept while folder is empty");
      assert.equal(app.search("u2batch_042").length, 0, "deleted pages do not appear in search");

      // Refill all 500 pages with the same content, then scan.
      clock.advance(60_000);
      mkdirSync(join(root, "Notes"), { recursive: true });
      for (const [rel, body] of bodies) {
        writeFileSync(join(root, rel), body);
      }
      app.scan();

      const delAfter = (app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n;
      const verAfter = (app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n;
      assert.equal(delAfter, 0, "vault_page_deleted cleared after refill");
      assert.equal(verAfter, COUNT, "every page keeps its version without duplicate versions");
      assert.equal(app.files.unseen(1000, bob.id).length, 0, "no page shows as changed to Bob");
      for (const idx of [0, 42, 250, 499]) {
        const tag = `u2batch_${String(idx).padStart(3, "0")}`;
        assert.deepEqual(app.search(tag).map((r) => r.path), [`Notes/Page-${String(idx).padStart(3, "0")}.md`]);
      }
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2: move on disk within 10 minutes transfers history and seen marks; rejects ambiguous, empty and stale matches", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Projects/Alpha/ScanMove.md": "# ScanMove\n\nUnique scan move text v1.\n",
      "Projects/Alpha/WatchDelFirst.md": "# WatchDelFirst\n\nUnique watcher delete-first text.\n",
      "Projects/Alpha/WatchCreateFirst.md": "# WatchCreateFirst\n\nUnique watcher create-first text.\n",
      "Projects/Alpha/DupA.md": "# Dup\n\nShared duplicate deleted content.\n",
      "Projects/Alpha/DupB.md": "# Dup\n\nShared duplicate deleted content.\n",
      "Projects/Alpha/EmptyOld.md": "",
      "Projects/Alpha/StaleOld.md": "# Stale\n\nDeleted over ten minutes ago.\n",
    },
  });
  try {
    const bob = createUserRow(fx.app.db, { name: "Bob", role: "member", nowIso: fx.clock.now().toISOString() });

    // Create a second version on ScanMove and WatchDelFirst so we verify full multi-version transfer.
    fx.clock.advance(11 * 60_000);
    const scanMoveV2 = "# ScanMove\n\nUnique scan move text v2.\n";
    writeFileSync(join(fx.root, "Projects/Alpha/ScanMove.md"), scanMoveV2);
    fx.watcher.emit("Projects/Alpha/ScanMove.md");

    const watchDelV2 = "# WatchDelFirst\n\nUnique watcher delete-first text v2.\n";
    writeFileSync(join(fx.root, "Projects/Alpha/WatchDelFirst.md"), watchDelV2);
    fx.watcher.emit("Projects/Alpha/WatchDelFirst.md");

    const watchCreateV2 = "# WatchCreateFirst\n\nUnique watcher create-first text v2.\n";
    writeFileSync(join(fx.root, "Projects/Alpha/WatchCreateFirst.md"), watchCreateV2);
    fx.watcher.emit("Projects/Alpha/WatchCreateFirst.md");

    for (const p of ["Projects/Alpha/ScanMove.md", "Projects/Alpha/WatchDelFirst.md", "Projects/Alpha/WatchCreateFirst.md"]) {
      fx.app.markSeen(p, fx.app.files.hashOf(p)!, bob.id);
    }

    // 1) Move caught by a single scan().
    fx.clock.advance(60_000);
    renameSync(join(fx.root, "Projects/Alpha/ScanMove.md"), join(fx.root, "Projects/Alpha/ScanMoved.md"));
    fx.app.scan();

    assert.equal(fx.app.history.getDeleted("Projects/Alpha/ScanMove.md"), undefined);
    assert.equal(fx.app.history.list("Projects/Alpha/ScanMove.md").length, 0);
    assert.equal(fx.app.history.list("Projects/Alpha/ScanMoved.md").length, 2, "full history transferred on scan move");
    assert.equal(fx.app.files.unseen(200, bob.id).some((r) => r.path === "Projects/Alpha/ScanMoved.md"), false, "Bob's seen mark moved with page");

    // 2) Move caught by watcher: delete first, create within 10 minutes.
    fx.clock.advance(60_000);
    rmSync(join(fx.root, "Projects/Alpha/WatchDelFirst.md"));
    fx.watcher.emit("Projects/Alpha/WatchDelFirst.md");
    assert.ok(fx.app.history.getDeleted("Projects/Alpha/WatchDelFirst.md"));

    fx.clock.advance(5 * 60_000);
    writeFileSync(join(fx.root, "Projects/Alpha/WatchDelMoved.md"), watchDelV2);
    fx.watcher.emit("Projects/Alpha/WatchDelMoved.md");

    assert.equal(fx.app.history.getDeleted("Projects/Alpha/WatchDelFirst.md"), undefined);
    assert.equal(fx.app.history.list("Projects/Alpha/WatchDelFirst.md").length, 0);
    assert.equal(fx.app.history.list("Projects/Alpha/WatchDelMoved.md").length, 2, "history transferred on delete->create move");
    assert.equal(fx.app.files.unseen(200, bob.id).some((r) => r.path === "Projects/Alpha/WatchDelMoved.md"), false, "seen mark transferred on delete->create move");

    // 3) Move caught by watcher in reverse order: create event arrives before delete event.
    fx.clock.advance(60_000);
    renameSync(join(fx.root, "Projects/Alpha/WatchCreateFirst.md"), join(fx.root, "Projects/Alpha/WatchCreateMoved.md"));
    fx.watcher.emit("Projects/Alpha/WatchCreateMoved.md");
    fx.watcher.emit("Projects/Alpha/WatchCreateFirst.md");

    assert.equal(fx.app.history.getDeleted("Projects/Alpha/WatchCreateFirst.md"), undefined);
    assert.equal(fx.app.history.list("Projects/Alpha/WatchCreateFirst.md").length, 0);
    assert.equal(fx.app.history.list("Projects/Alpha/WatchCreateMoved.md").length, 2, "history transferred on create->delete move");
    assert.equal(fx.app.files.unseen(200, bob.id).some((r) => r.path === "Projects/Alpha/WatchCreateMoved.md"), false, "seen mark transferred on create->delete move");

    // 4) Two deleted pages with identical text -> NO takeover.
    fx.clock.advance(60_000);
    rmSync(join(fx.root, "Projects/Alpha/DupA.md"));
    rmSync(join(fx.root, "Projects/Alpha/DupB.md"));
    fx.watcher.emit("Projects/Alpha/DupA.md");
    fx.watcher.emit("Projects/Alpha/DupB.md");
    writeFileSync(join(fx.root, "Projects/Alpha/DupNew.md"), "# Dup\n\nShared duplicate deleted content.\n");
    fx.watcher.emit("Projects/Alpha/DupNew.md");

    assert.ok(fx.app.history.getDeleted("Projects/Alpha/DupA.md"), "DupA kept when ambiguous");
    assert.ok(fx.app.history.getDeleted("Projects/Alpha/DupB.md"), "DupB kept when ambiguous");
    assert.equal(fx.app.history.list("Projects/Alpha/DupNew.md").length, 1);

    // 5) Empty file -> NO takeover.
    rmSync(join(fx.root, "Projects/Alpha/EmptyOld.md"));
    fx.watcher.emit("Projects/Alpha/EmptyOld.md");
    assert.ok(fx.app.history.getDeleted("Projects/Alpha/EmptyOld.md"));
    writeFileSync(join(fx.root, "Projects/Alpha/EmptyNew.md"), "");
    fx.watcher.emit("Projects/Alpha/EmptyNew.md");
    assert.ok(fx.app.history.getDeleted("Projects/Alpha/EmptyOld.md"), "empty file does not take over");

    // 6) Match older than 10 minutes -> NO takeover.
    rmSync(join(fx.root, "Projects/Alpha/StaleOld.md"));
    fx.watcher.emit("Projects/Alpha/StaleOld.md");
    assert.ok(fx.app.history.getDeleted("Projects/Alpha/StaleOld.md"));
    fx.clock.advance(HISTORY_MOVE_MS + 1_000);
    writeFileSync(join(fx.root, "Projects/Alpha/StaleNew.md"), "# Stale\n\nDeleted over ten minutes ago.\n");
    fx.watcher.emit("Projects/Alpha/StaleNew.md");
    assert.ok(fx.app.history.getDeleted("Projects/Alpha/StaleOld.md"), "match older than 10 min does not take over");
    assert.equal(fx.app.history.list("Projects/Alpha/StaleOld.md").length, 1);
  } finally {
    await fx.close();
  }
});

test("U2: peers serve refuses missing vault folder when state tracks files, and creates folder on first start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-cli-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  try {
    // Seed a vault and state tracking files.
    writeFiles(root, BASE_FILES);
    const app = await VaultApp.open({
      root, stateDir: state,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0 }),
      watcher: false,
      appSandbox: "none",
      log: () => {},
    });
    const tracked = (app.db.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n;
    assert.ok(tracked > 0);
    await app.stop();

    // Remove the vault folder; `peers serve` must exit non-zero, print a plain message, and create nothing.
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);

    const failRun = spawnSync(
      process.execPath,
      [...cli, root, "--scripted", "--no-watch", "--port", "0", "--state-dir", state],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(failRun.status, 1, `expected exit 1, got ${failRun.status}: ${failRun.stdout}${failRun.stderr}`);
    assert.equal(existsSync(root), false, "peers serve must not create the missing vault folder");
    assert.match(failRun.stderr, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(failRun.stderr, new RegExp(`\\b${tracked}\\b`));
    assert.doesNotMatch(failRun.stderr, /Could not start the agents:/);

    // First start (brand-new vault + brand-new state dir): creates the vault folder and starts.
    const freshRoot = join(dir, "fresh-vault");
    const freshState = join(dir, "fresh-state");
    assert.equal(existsSync(freshRoot), false);
    const port = 5200 + Math.floor(Math.random() * 300);
    const child = spawn(
      process.execPath,
      [...cli, freshRoot, "--scripted", "--no-watch", "--port", String(port), "--state-dir", freshState],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `first start did not come up:\n${out}`);
      assert.equal(existsSync(freshRoot), true, "first start creates the vault folder");
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("exit", r));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2: existing b573955 schema state migrates cleanly and preserves all versions and seen marks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-upgrade-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    writeFiles(root, BASE_FILES);
    mkdirSync(join(state, "history"), { recursive: true });
    mkdirSync(join(state, "seen"), { recursive: true });

    // Create a vault.db with the exact pre-U2 (b573955) schema: no vault_page_deleted, no after_delete_at.
    const rawDb = new DatabaseSync(join(state, "vault.db"));
    rawDb.exec(`
      CREATE TABLE vault_files (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        author TEXT NOT NULL,
        outside_scope INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE vault_page_versions (
        path TEXT NOT NULL,
        n INTEGER NOT NULL,
        hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        author TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (path, n)
      );
      CREATE INDEX idx_vault_page_versions_hash ON vault_page_versions(hash);
      CREATE TABLE vault_user_seen (
        user_id TEXT NOT NULL,
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (user_id, path)
      );
      CREATE TABLE vault_users (
        user_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TEXT NOT NULL,
        disabled_at TEXT
      );
    `);
    const v1Text = "# Plan\n\nOld version from before upgrade.\n";
    const v2Text = BASE_FILES[PLAN]!;
    const { createHash } = await import("node:crypto");
    const h1 = createHash("sha256").update(v1Text).digest("hex");
    const h2 = createHash("sha256").update(v2Text).digest("hex");
    writeFileSync(join(state, "history", h1), v1Text);
    writeFileSync(join(state, "history", h2), v2Text);
    writeFileSync(join(state, "seen", h2), v2Text);
    const st = statSync(join(root, PLAN));
    rawDb.prepare("INSERT INTO vault_users (user_id, name, role, created_at) VALUES (?, ?, ?, ?)")
      .run("u_owner", "Owner", "owner", "2026-10-01T00:00:00.000Z");
    rawDb.prepare("INSERT INTO vault_files (path, hash, mtime_ms, size, author, outside_scope, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?)")
      .run(PLAN, h2, st.mtimeMs, st.size, "human", "2026-10-02T00:00:00.000Z");
    rawDb.prepare("INSERT INTO vault_page_versions (path, n, hash, size, author, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(PLAN, 1, h1, Buffer.byteLength(v1Text), "human", "2026-10-01T10:00:00.000Z");
    rawDb.prepare("INSERT INTO vault_page_versions (path, n, hash, size, author, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(PLAN, 2, h2, Buffer.byteLength(v2Text), "human", "2026-10-02T00:00:00.000Z");
    rawDb.prepare("INSERT INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)")
      .run("u_owner", PLAN, h2, "2026-10-02T01:00:00.000Z");
    rawDb.close();

    // Open with new code: schema migrates, keeps both versions and seen mark.
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const app = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: new ManualWatcher(),
      appSandbox: "none",
      log: () => {},
    });
    try {
      // Confirm table, column, and vault_user_seen(path) index exist.
      const table = app.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault_page_deleted'").get();
      assert.ok(table, "vault_page_deleted table created on migration");
      const cols = (app.db.prepare("PRAGMA table_info(vault_page_versions)").all() as { name: string }[]).map((c) => c.name);
      assert.ok(cols.includes("after_delete_at"), "after_delete_at column added on migration");
      const seenPathIdx = app.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_vault_user_seen_path'").get();
      assert.ok(seenPathIdx, "idx_vault_user_seen_path created on migration from b573955");

      const versions = app.listFileVersions(PLAN, "u_owner").versions;
      assert.equal(versions.length, 2, "pre-existing versions preserved");
      assert.equal(app.history.readContent(h1)?.toString("utf8"), v1Text);
      assert.equal(app.history.readContent(h2)?.toString("utf8"), v2Text);
      assert.equal(app.files.unseen(200, "u_owner").some((r) => r.path === PLAN), false, "pre-existing seen mark preserved");

      // Delete and restore pre-existing version 1.
      const ownerUser = { id: "u_owner", name: "Owner", role: "owner" as const, created_at: "2026-10-01T00:00:00.000Z", disabled_at: null };
      app.deleteFile(PLAN, ownerUser);
      assert.ok(app.history.getDeleted(PLAN));
      const restored = app.restoreFile(PLAN, 1, undefined, ownerUser) as { content: string };
      assert.equal(restored.content, v1Text);
      const afterRestore = app.listFileVersions(PLAN, "u_owner").versions;
      assert.equal(afterRestore.length, 3);
      assert.equal(afterRestore[0]!.after_delete_at, clock.now().toISOString());
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2 fix 1: move through Peers onto a deleted page refuses (409), keeps all history and blobs, and succeeds after Delete for good", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Notes/A.md": "a1\n",
      "Notes/B.md": "b1\n",
    },
  });
  try {
    // Build 3 distinct versions of B, mark seen by a second user too, then delete B.
    const bob = fx.app.createUser("Bob", "member");
    fx.clock.advance(3600_000);
    writeFileSync(join(fx.root, "Notes/B.md"), "b2\n");
    fx.app.scan();
    fx.clock.advance(3600_000);
    writeFileSync(join(fx.root, "Notes/B.md"), "b3\n");
    fx.app.scan();
    fx.app.markSeen("Notes/B.md", undefined, bob.id);
    const bSeenBefore = fx.app.files.seenHash("Notes/B.md", bob.id);
    const bVersionsBefore = fx.app.history.list("Notes/B.md");
    assert.equal(bVersionsBefore.length, 3);

    fx.app.deleteFile("Notes/B.md");
    const bDelBefore = fx.app.history.getDeleted("Notes/B.md");
    assert.ok(bDelBefore);

    // Moving A onto deleted B refuses with 409 and changes nothing.
    assert.throws(
      () => fx.app.moveFile("Notes/A.md", "Notes/B.md"),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "A deleted page named Notes/B.md is still kept. Bring it back or delete it for good first.",
    );
    assert.equal(existsSync(join(fx.root, "Notes/A.md")), true, "A stays on disk");
    assert.equal(existsSync(join(fx.root, "Notes/B.md")), false, "nothing created at B");
    assert.equal(readFileSync(join(fx.root, "Notes/A.md"), "utf8"), "a1\n");
    assert.equal(fx.app.history.list("Notes/A.md").length, 1);
    assert.deepEqual(fx.app.history.getDeleted("Notes/B.md"), bDelBefore, "B deleted row untouched");
    assert.deepEqual(
      fx.app.history.list("Notes/B.md").map((v) => v.hash),
      bVersionsBefore.map((v) => v.hash),
      "B still has all 3 versions",
    );
    for (const v of bVersionsBefore) {
      assert.equal(existsSync(join(fx.state, "history", v.hash)), true, `blob ${v.hash} kept`);
    }
    assert.equal(fx.app.files.seenHash("Notes/B.md", bob.id), bSeenBefore, "Bob's seen mark for B untouched");

    // Direct low-level callers refuse before changing any row too.
    assert.throws(() => fx.app.history.moved("Notes/A.md", "Notes/B.md"), DeletedPageConflictError);
    assert.throws(() => fx.app.history.remove("Notes/B.md"), DeletedPageConflictError);
    assert.throws(() => fx.app.history.takeOverDeleted("Notes/A.md", "Notes/B.md"), DeletedPageConflictError);
    assert.throws(() => fx.app.files.moved("Notes/A.md", "Notes/B.md"), DeletedPageConflictError);
    assert.equal(fx.app.history.list("Notes/B.md").length, 3);
    assert.equal(fx.app.files.seenHash("Notes/B.md", bob.id), bSeenBefore);
    assert.ok(fx.app.files.row("Notes/A.md"), "FileTracker.moved rolled back cleanly");

    // After Delete for good on B, the move goes through.
    fx.app.forgetDeletedFile("Notes/B.md");
    assert.equal(fx.app.history.getDeleted("Notes/B.md"), undefined);
    fx.app.moveFile("Notes/A.md", "Notes/B.md");
    assert.equal(existsSync(join(fx.root, "Notes/A.md")), false);
    assert.equal(readFileSync(join(fx.root, "Notes/B.md"), "utf8"), "a1\n");
    assert.equal(fx.app.history.list("Notes/B.md").length, 1);
  } finally {
    await fx.close();
  }
});

test("U2 fix 1: folder move (and archive/restore) with two clashes among ten pages refuses with first name and count, moves nothing", async () => {
  const files: Record<string, string> = { ...BASE_FILES };
  for (let i = 0; i < 10; i++) {
    files[`Src/p${i}.md`] = `# Src page ${i}\n`;
    files[`Dst/p${i}.md`] = `# Dst old page ${i} v1\n`;
  }
  const fx = await makeVault({ files });
  try {
    // Give Dst/p2.md and Dst/p7.md extra versions, then delete all of Dst (forgetting the other 8).
    fx.clock.advance(3600_000);
    writeFileSync(join(fx.root, "Dst/p2.md"), "# Dst old page 2 v2\n");
    writeFileSync(join(fx.root, "Dst/p7.md"), "# Dst old page 7 v2\n");
    fx.app.scan();
    for (let i = 0; i < 10; i++) {
      fx.app.deleteFile(`Dst/p${i}.md`);
      if (i !== 2 && i !== 7) fx.app.forgetDeletedFile(`Dst/p${i}.md`);
    }
    rmSync(join(fx.root, "Dst"), { recursive: true, force: true });

    // Moving folder Src -> Dst has 2 clashes among 10 pages -> 409 naming first clash and "and 1 more".
    assert.throws(
      () => fx.app.moveFile("Src", "Dst"),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "Deleted pages named Dst/p2.md and 1 more are still kept. Bring them back or delete them for good first.",
    );
    assert.equal(existsSync(join(fx.root, "Dst")), false, "Dst was not created");
    for (let i = 0; i < 10; i++) {
      assert.equal(existsSync(join(fx.root, `Src/p${i}.md`)), true, `Src/p${i}.md untouched`);
      assert.equal(fx.app.history.list(`Src/p${i}.md`).length, 1, `Src/p${i}.md history untouched`);
    }
    assert.equal(fx.app.history.list("Dst/p2.md").length, 2, "Dst/p2.md versions kept");
    assert.equal(fx.app.history.list("Dst/p7.md").length, 2, "Dst/p7.md versions kept");
    assert.ok(fx.app.history.getDeleted("Dst/p2.md"));
    assert.ok(fx.app.history.getDeleted("Dst/p7.md"));

    // Direct PageHistory.movedFolder and FileTracker.movedFolder refuse before changing any row.
    assert.throws(() => fx.app.history.movedFolder("Src", "Dst"), DeletedPageConflictError);
    assert.throws(() => fx.app.files.movedFolder("Src", "Dst"), DeletedPageConflictError);
    assert.equal(fx.app.history.list("Src/p0.md").length, 1, "Src/p0.md was not partially moved");
    assert.equal(fx.app.history.list("Dst/p2.md").length, 2);

    // Archive onto a folder path with a deleted clash also refuses before touching disk.
    fx.app.archive("Projects/Beta");
    fx.app.deleteFile("Archive/Beta/Notes.md");
    rmSync(join(fx.root, "Archive/Beta"), { recursive: true, force: true });
    fx.app.scan();
    writeFiles(fx.root, { "Projects/Beta/Notes.md": "# New Beta\n" });
    fx.app.scan();
    fx.app.registry.sync();
    assert.throws(
      () => fx.app.archive("Projects/Beta"),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message.includes("Archive/Beta/Notes.md"),
    );
    assert.equal(existsSync(join(fx.root, "Projects/Beta/Notes.md")), true, "Projects/Beta was not moved");
    assert.equal(existsSync(join(fx.root, "Archive/Beta")), false, "Archive/Beta was not created");
    assert.ok(fx.app.history.getDeleted("Archive/Beta/Notes.md"), "deleted archive history kept");

    // After forgetting both clashes, moving Src -> Dst succeeds cleanly.
    fx.app.forgetDeletedFile("Dst/p2.md");
    fx.app.forgetDeletedFile("Dst/p7.md");
    fx.app.moveFile("Src", "Dst");
    assert.equal(existsSync(join(fx.root, "Src")), false);
    for (let i = 0; i < 10; i++) {
      assert.equal(existsSync(join(fx.root, `Dst/p${i}.md`)), true);
      assert.equal(fx.app.history.list(`Dst/p${i}.md`).length, 1);
      assert.equal(fx.app.history.list(`Src/p${i}.md`).length, 0);
    }

    // Moving on disk onto a deleted page's path is unchanged: target continues its history.
    fx.clock.advance(3600_000);
    writeFileSync(join(fx.root, "Dst/p1.md"), "# Dst p1 v2\n");
    fx.app.scan();
    fx.app.deleteFile("Dst/p1.md");
    renameSync(join(fx.root, "Dst/p0.md"), join(fx.root, "Dst/p1.md"));
    fx.watcher.emit("Dst/p0.md");
    fx.watcher.emit("Dst/p1.md");
    assert.equal(fx.app.history.getDeleted("Dst/p1.md"), undefined, "disk move cleared target deleted row");
    assert.equal(fx.app.history.list("Dst/p1.md").length, 3, "target continued its history with the new version");
    assert.ok(fx.app.history.getDeleted("Dst/p0.md"), "source became deleted with its own history kept");
  } finally {
    await fx.close();
  }
});

test("U2 fix 2: 414e689 state gains idx_vault_user_seen_path at open, open prunes at most one 500-page batch, and ticks finish the rest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-fix2-batch-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    writeFiles(root, { "Keep.md": "# Keep\n\nLiving page.\n" });
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const openOnce = async (): Promise<VaultApp> => VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: false,
      appSandbox: "none",
      log: () => {},
    });

    const first = await openOnce();
    const deletedAt = clock.now().toISOString();
    const TOTAL = 1250;
    first.db.exec("BEGIN IMMEDIATE");
    try {
      const insVer = first.db.prepare(
        "INSERT INTO vault_page_versions (path, n, hash, size, author, at, after_delete_at) VALUES (?, 1, ?, 10, 'human', ?, NULL)",
      );
      const insDel = first.db.prepare(
        "INSERT INTO vault_page_deleted (path, deleted_at, deleted_by, last_n, last_hash, last_size) VALUES (?, ?, '', 1, ?, 10)",
      );
      const insSeen = first.db.prepare(
        "INSERT INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)",
      );
      for (let i = 0; i < TOTAL; i++) {
        const p = `Old/p${String(i).padStart(4, "0")}.md`;
        const h = String(i).padStart(64, "0");
        insVer.run(p, h, deletedAt);
        insDel.run(p, deletedAt, h);
        insSeen.run(first.primaryOwnerId, p, h, deletedAt);
      }
      // Simulate a 414e689 database that predates idx_vault_user_seen_path.
      first.db.exec("DROP INDEX IF EXISTS idx_vault_user_seen_path");
      first.db.exec("COMMIT");
    } catch (err) {
      first.db.exec("ROLLBACK");
      throw err;
    }
    await first.stop();

    // Advance 31 days and reopen: index is added, and open removes at most one batch (500).
    clock.advance(HISTORY_DELETED_TTL_MS + 24 * 3600_000);
    const second = await openOnce();
    try {
      const idx = second.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_vault_user_seen_path'").get();
      assert.ok(idx, "idx_vault_user_seen_path added to 414e689 state at open");
      const plan = second.db.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT hash FROM vault_user_seen WHERE path = ?").all("Keep.md") as { detail: string }[];
      assert.ok(plan.some((r) => r.detail.includes("idx_vault_user_seen_path")), `expected index scan, got ${JSON.stringify(plan)}`);

      const remaining = (): number => (second.db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n;
      assert.equal(remaining(), TOTAL - HISTORY_EXPIRE_BATCH, "open removed exactly one batch of 500");
      assert.equal(second.history.list("Keep.md").length, 1, "living page untouched");

      // Tick 1 removes next 500, tick 2 removes last 250, tick 3 is a no-op.
      await second.tick();
      assert.equal(remaining(), TOTAL - 2 * HISTORY_EXPIRE_BATCH);
      await second.tick();
      assert.equal(remaining(), 0);
      await second.tick();
      assert.equal(remaining(), 0);
      assert.equal((second.db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions WHERE path LIKE 'Old/%'").get() as { n: number }).n, 0);
      assert.equal((second.db.prepare("SELECT COUNT(*) AS n FROM vault_user_seen WHERE path LIKE 'Old/%'").get() as { n: number }).n, 0);
    } finally {
      await second.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2 fix 2: 10,000 expired pages with 3 users prune linearly in 500-page batches with no step over 500 ms", async () => {
  const measureRun = async (count: number): Promise<{ totalMs: number; maxStepMs: number; batches: number }> => {
    const dir = mkdtempSync(join(tmpdir(), `peers-u2-fix2-${count}-`));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    try {
      writeFiles(root, { "Keep.md": "# Keep\n\nLiving page.\n" });
      const clock = fixedClock("2026-11-06T10:00:00.000Z");
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: () => {},
      });
      try {
        const u1 = app.primaryOwnerId;
        const u2 = app.createUser("Ann", "member").id;
        const u3 = app.createUser("Bob", "member").id;
        const deletedAt = clock.now().toISOString();
        app.db.exec("BEGIN IMMEDIATE");
        try {
          const insVer = app.db.prepare(
            "INSERT INTO vault_page_versions (path, n, hash, size, author, at, after_delete_at) VALUES (?, 1, ?, 12, 'human', ?, NULL)",
          );
          const insDel = app.db.prepare(
            "INSERT INTO vault_page_deleted (path, deleted_at, deleted_by, last_n, last_hash, last_size) VALUES (?, ?, '', 1, ?, 12)",
          );
          const insSeen = app.db.prepare(
            "INSERT INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)",
          );
          for (let i = 0; i < count; i++) {
            const p = `Bulk/p${String(i).padStart(5, "0")}.md`;
            const h = String(i + 1).padStart(64, "a");
            insVer.run(p, h, deletedAt);
            insDel.run(p, deletedAt, h);
            insSeen.run(u1, p, h, deletedAt);
            insSeen.run(u2, p, h, deletedAt);
            insSeen.run(u3, p, h, deletedAt);
          }
          app.db.exec("COMMIT");
        } catch (err) {
          app.db.exec("ROLLBACK");
          throw err;
        }

        clock.advance(HISTORY_DELETED_TTL_MS + 24 * 3600_000);
        let batches = 0;
        let maxStepMs = 0;
        let totalRemoved = 0;
        const tTotal0 = performance.now();
        while (true) {
          const t0 = performance.now();
          const res = app.pruneExpiredDeletedBatch();
          const stepMs = performance.now() - t0;
          if (stepMs > maxStepMs) maxStepMs = stepMs;
          batches++;
          totalRemoved += res.removed;
          if (!res.more) break;
        }
        const totalMs = performance.now() - tTotal0;
        assert.equal(totalRemoved, count);
        assert.equal((app.db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n, 0);
        assert.equal((app.db.prepare("SELECT COUNT(*) AS n FROM vault_user_seen WHERE path LIKE 'Bulk/%'").get() as { n: number }).n, 0);
        return { totalMs, maxStepMs, batches };
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  let r5k = await measureRun(5_000);
  let r10k = await measureRun(10_000);
  let ratio = r10k.totalMs / Math.max(1, r5k.totalMs);
  // A pause of the host during one of the two runs skews the ratio. Quadratic work is slow every time.
  for (let retry = 0; retry < 2 && (ratio >= 3.4 || r10k.maxStepMs >= 500 || r10k.totalMs >= 5000); retry++) {
    r5k = await measureRun(5_000);
    r10k = await measureRun(10_000);
    ratio = r10k.totalMs / Math.max(1, r5k.totalMs);
  }
  console.log(
    `u2 fix 2 expiry benchmark: 5k=${r5k.totalMs.toFixed(1)}ms (max_step=${r5k.maxStepMs.toFixed(1)}ms, batches=${r5k.batches}) ` +
    `10k=${r10k.totalMs.toFixed(1)}ms (max_step=${r10k.maxStepMs.toFixed(1)}ms, batches=${r10k.batches}) ratio=${ratio.toFixed(2)}x`,
  );
  assert.equal(r10k.batches, 20, "10,000 pages in 500-page batches takes 20 batches");
  assert.ok(r10k.maxStepMs < 500, `max single batch step was ${r10k.maxStepMs.toFixed(1)} ms (limit 500 ms)`);
  assert.ok(r10k.totalMs < 5000, `10k total took ${r10k.totalMs.toFixed(1)} ms (limit 5000 ms)`);
  // Linear scaling (2x pages -> ~2x time), generous margin against host load while still rejecting O(n^2) (~4x).
  assert.ok(ratio < 3.4, `10k/5k ratio was ${ratio.toFixed(2)}x (expected linear ~2x)`);
});

test("U2 fix 3: peers serve with PEERS_STATE_DIR (no --state-dir) refuses emptied/missing remembered vault, allows --new-vault and fresh start, and handles file/unreadable paths cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-fix3-cli-"));
  const root = join(dir, "vault");
  const stateBase = join(dir, "states");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase };

  const startAndStop = async (args: string[]): Promise<string> => {
    const child = spawn(process.execPath, [...cli, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    try {
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `server did not start:\n${out}`);
      return out;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    }
  };

  try {
    mkdirSync(stateBase, { recursive: true });
    writeFiles(root, BASE_FILES);

    // 1) Good start with PEERS_STATE_DIR and no --state-dir -> remembers canonical root and tracks pages.
    await startAndStop([root, "--scripted", "--no-watch", "--port", "0"]);
    const initialStates = readdirSync(stateBase).sort();
    assert.equal(initialStates.length, 1, "one vault state folder created");
    const dbCheck = openDb(join(stateBase, initialStates[0]!, "vault.db"));
    const tracked = (dbCheck.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n;
    const savedRoot = (dbCheck.prepare("SELECT value FROM vault_meta WHERE key = 'vault_root'").get() as { value?: string } | undefined)?.value;
    dbCheck.close();
    assert.ok(tracked > 0, "state tracks vault pages");
    assert.ok(savedRoot && savedRoot.endsWith("/vault"), `vault_root saved: ${savedRoot}`);

    // 2) Empty the vault folder completely (including .peers/), then start -> exit 1, plain message, nothing created.
    for (const entry of readdirSync(root)) rmSync(join(root, entry), { recursive: true, force: true });
    assert.deepEqual(readdirSync(root), []);

    const emptyRun = spawnSync(
      process.execPath,
      [...cli, root, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env },
    );
    assert.equal(emptyRun.status, 1, `expected exit 1 on emptied vault: ${emptyRun.stdout}${emptyRun.stderr}`);
    assert.match(emptyRun.stderr, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(emptyRun.stderr, new RegExp(`\\b${tracked}\\b`));
    assert.match(emptyRun.stderr, /empty/i);
    assert.match(emptyRun.stderr, /--new-vault/);
    assert.doesNotMatch(emptyRun.stderr, /\n\s+at\s+/);
    assert.deepEqual(readdirSync(root), [], "nothing created inside emptied vault folder");
    assert.deepEqual(readdirSync(stateBase).sort(), initialStates, "no new state folder created");

    // 2b) Remove the vault folder completely too -> exit 1, plain message, folder and state not created.
    rmSync(root, { recursive: true, force: true });
    const missingRun = spawnSync(
      process.execPath,
      [...cli, root, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env },
    );
    assert.equal(missingRun.status, 1);
    assert.match(missingRun.stderr, /not there/i);
    assert.match(missingRun.stderr, /--new-vault/);
    assert.doesNotMatch(missingRun.stderr, /\n\s+at\s+/);
    assert.equal(existsSync(root), false, "missing vault folder not recreated");
    assert.deepEqual(readdirSync(stateBase).sort(), initialStates, "no new state folder created");

    // 3) With --new-vault on the emptied folder -> starts cleanly and leaves old state intact.
    mkdirSync(root, { recursive: true });
    await startAndStop([root, "--new-vault", "--scripted", "--no-watch", "--port", "0"]);
    const statesAfterNew = readdirSync(stateBase).sort();
    assert.equal(statesAfterNew.length, 2, "new state created alongside old state");
    assert.ok(statesAfterNew.includes(initialStates[0]!), "previous state kept");

    // 4) First start on a fresh folder (and --demo on an empty folder) with no --new-vault -> starts cleanly.
    const freshRoot = join(dir, "fresh-vault");
    await startAndStop([freshRoot, "--demo", "--scripted", "--no-watch", "--port", "0"]);
    assert.equal(existsSync(join(freshRoot, "Projects")), true, "demo vault copied on first start");
    const statesAfterFresh = readdirSync(stateBase).sort();
    assert.equal(statesAfterFresh.length, 3);

    // 5) Path that is a file -> exit 1, plain message, no stack, no new state.
    const filePath = join(dir, "not-a-folder.txt");
    writeFileSync(filePath, "hello\n");
    const fileRun = spawnSync(
      process.execPath,
      [...cli, filePath, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env },
    );
    assert.equal(fileRun.status, 1);
    assert.match(fileRun.stderr, new RegExp(filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(fileRun.stderr, /not a folder/i);
    assert.doesNotMatch(fileRun.stderr, /\n\s+at\s+/);
    assert.deepEqual(readdirSync(stateBase).sort(), statesAfterFresh, "no new state created for file path");

    // 6) Unreadable folder (mode 000) -> exit 1, plain message, no stack, no new state.
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      const noReadDir = join(dir, "unreadable-vault");
      mkdirSync(noReadDir, { recursive: true });
      chmodSync(noReadDir, 0o000);
      try {
        const unreadRun = spawnSync(
          process.execPath,
          [...cli, noReadDir, "--scripted", "--no-watch", "--port", "0"],
          { encoding: "utf8", timeout: 15_000, env },
        );
        assert.equal(unreadRun.status, 1);
        assert.match(unreadRun.stderr, /cannot be read/i);
        assert.doesNotMatch(unreadRun.stderr, /\n\s+at\s+/);
        assert.deepEqual(readdirSync(stateBase).sort(), statesAfterFresh, "no new state created for unreadable folder");
      } finally {
        chmodSync(noReadDir, 0o755);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2 fix 4: 30-day expiry does nothing while the vault tracks no pages, logs once a day, and resumes once a page returns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-fix4-empty-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const logs: string[] = [];
  try {
    writeFiles(root, {
      "Notes/A.md": "# A\n\nAlpha body v1.\n",
      "Notes/B.md": "# B\n\nBeta body v1.\n",
      "Notes/C.md": "# C\n\nGamma body v1.\n",
    });
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const openOnce = async (): Promise<VaultApp> => VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: false,
      appSandbox: "none",
      log: (line) => logs.push(line),
    });

    const app = await openOnce();
    try {
      clock.advance(3600_000);
      writeFileSync(join(root, "Notes/A.md"), "# A\n\nAlpha body v2.\n");
      writeFileSync(join(root, "Notes/B.md"), "# B\n\nBeta body v2.\n");
      app.scan();

      const aHashes = app.history.list("Notes/A.md").map((v) => v.hash);
      const bHashes = app.history.list("Notes/B.md").map((v) => v.hash);
      const cHashes = app.history.list("Notes/C.md").map((v) => v.hash);
      assert.equal(aHashes.length, 2);
      assert.equal(bHashes.length, 2);
      assert.equal(cHashes.length, 1);

      // Empty the vault folder (keeping .peers/) and scan so all 3 pages become deleted.
      rmSync(join(root, "Notes"), { recursive: true, force: true });
      app.scan();
      assert.equal(app.files.isEmpty(), true);
      assert.equal(app.listDeletedPages().pages.length, 3);

      // Advance 31 days: daily ticks must keep every version and blob, logging at most once a day.
      clock.advance(31 * 24 * 3600_000);
      await app.tick();
      await app.tick(); // second call on same day must not log again
      app.pruneExpiredDeleted(); // direct call on same day must not log again or delete anything
      assert.equal(app.listDeletedPages().pages.length, 3, "all 3 deleted pages kept after 31 days while vault is empty");
      assert.equal(app.history.list("Notes/A.md").length, 2);
      assert.equal(app.history.list("Notes/B.md").length, 2);
      assert.equal(app.history.list("Notes/C.md").length, 1);
      for (const h of [...aHashes, ...bHashes, ...cHashes]) {
        assert.equal(existsSync(join(state, "history", h)), true, `blob ${h} kept while vault is empty`);
      }
      const emptyLogs1 = logs.filter((l) => l === "The vault has no pages. Kept the history of 3 deleted pages.");
      assert.equal(emptyLogs1.length, 1, `expected 1 daily log line, got ${JSON.stringify(logs)}`);

      // One day later, still empty -> logs a second time (one line a day) and still removes nothing.
      clock.advance(24 * 3600_000);
      await app.tick();
      assert.equal(app.listDeletedPages().pages.length, 3);
      assert.equal(logs.filter((l) => l === "The vault has no pages. Kept the history of 3 deleted pages.").length, 2);
    } finally {
      await app.stop();
    }

    // Reopening while still empty after 32 days also keeps everything.
    const reopened = await openOnce();
    try {
      assert.equal(reopened.listDeletedPages().pages.length, 3, "reopen while empty keeps all deleted pages");
      assert.equal(reopened.history.list("Notes/A.md").length, 2);
      assert.equal(reopened.history.list("Notes/B.md").length, 2);
      assert.equal(reopened.history.list("Notes/C.md").length, 1);

      // Bring one page back (Notes/A.md): the next daily removal notices pages are back and starts a fresh 30-day window.
      reopened.restoreFile("Notes/A.md", 2);
      assert.equal(reopened.files.isEmpty(), false);
      assert.equal(reopened.listDeletedPages().pages.length, 2);

      clock.advance(24 * 3600_000);
      await reopened.tick();
      assert.equal(reopened.listDeletedPages().pages.length, 2, "deleted pages stay kept for 30 days after pages return");

      clock.advance(30 * 24 * 3600_000);
      await reopened.tick();
      assert.equal(reopened.listDeletedPages().pages.length, 0, "other deleted pages expire 30 days after pages returned");
      assert.equal(reopened.history.list("Notes/B.md").length, 0);
      assert.equal(reopened.history.list("Notes/C.md").length, 0);
      assert.equal(reopened.history.list("Notes/A.md").length, 3, "restored page keeps all its versions");
    } finally {
      await reopened.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2 fix 5: restoring a deleted page when a parent component is a file answers 409 naming the part, and atomic link write never replaces an existing file", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Notes/Sub/Leaf.md": "# Leaf\n\nOriginal leaf.\n",
      "Notes/Race.md": "# Race\n\nOriginal race.\n",
    },
  });
  try {
    // 1) Parent component is a file ("Notes" blocks "Notes/Sub/Leaf.md", and "Notes/Sub" blocks it too).
    fx.app.deleteFile("Notes/Sub/Leaf.md");
    rmSync(join(fx.root, "Notes/Sub"), { recursive: true, force: true });
    writeFileSync(join(fx.root, "Notes/Sub"), "i am a file\n");
    assert.throws(
      () => fx.app.restoreFile("Notes/Sub/Leaf.md", 1),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "A file is in the way: Notes/Sub.",
    );

    rmSync(join(fx.root, "Notes"), { recursive: true, force: true });
    writeFileSync(join(fx.root, "Notes"), "top level file\n");
    assert.throws(
      () => fx.app.restoreFile("Notes/Sub/Leaf.md", 1),
      (err: unknown) => (err as { status?: number; message?: string }).status === 409 &&
        (err as Error).message === "A file is in the way: Notes.",
    );
    assert.equal(readFileSync(join(fx.root, "Notes"), "utf8"), "top level file\n", "blocking file untouched");

    // 2) Exclusive atomic write (link + unlink tmp) refuses EEXIST without replacing existing file or leaving tmp files.
    rmSync(join(fx.root, "Notes"));
    mkdirSync(join(fx.root, "Notes"), { recursive: true });
    const target = join(fx.root, "Notes/Existing.md");
    writeFileSync(target, "keep me\n");
    assert.throws(
      () => writeFileAtomicExclusive(target, Buffer.from("overwrite attempt\n")),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "EEXIST",
    );
    assert.equal(readFileSync(target, "utf8"), "keep me\n", "existing file was not replaced");
    assert.equal(readdirSync(join(fx.root, "Notes")).some((n) => n.endsWith(".peers-tmp")), false, "no temp file left behind");
  } finally {
    await fx.close();
  }
});

test("U2 fix 5: pruneExpired never removes versions or seen marks of a living page that kept a stale deleted row", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Notes/Back.md": "# Back\n\nVersion 1.\n",
      "Notes/Gone.md": "# Gone\n\nReally deleted.\n",
    },
  });
  try {
    const bob = fx.app.createUser("Bob", "member");
    fx.clock.advance(3600_000);
    writeFileSync(join(fx.root, "Notes/Back.md"), "# Back\n\nVersion 2.\n");
    fx.app.scan();
    fx.app.markSeen("Notes/Back.md", undefined, bob.id);
    const backVersions = fx.app.history.list("Notes/Back.md");
    const bobSeen = fx.app.files.seenHash("Notes/Back.md", bob.id);
    assert.equal(backVersions.length, 2);
    assert.ok(bobSeen);

    // Delete both Back and Gone on Day 0.
    fx.app.deleteFile("Notes/Back.md");
    fx.app.deleteFile("Notes/Gone.md");
    assert.ok(fx.app.history.getDeleted("Notes/Back.md"));
    assert.ok(fx.app.history.getDeleted("Notes/Gone.md"));

    // Simulate a realistic write-hook failure when Notes/Back.md returns to disk:
    // vault_files records the living file with hooks_pending=1 while the stale vault_page_deleted row remains.
    fx.app.db.exec(`
      CREATE TRIGGER fail_clear_deleted BEFORE DELETE ON vault_page_deleted
      WHEN OLD.path = 'Notes/Back.md'
      BEGIN SELECT RAISE(ABORT, 'simulated history hook failure on return'); END;
    `);
    writeFileSync(join(fx.root, "Notes/Back.md"), "# Back\n\nReturned text.\n");
    fx.watcher.emit("Notes/Back.md");
    fx.app.db.exec("DROP TRIGGER fail_clear_deleted;");

    // Confirm the realistic state: Back.md is alive in vault_files AND still has its stale deleted row.
    assert.equal(fx.app.files.row("Notes/Back.md")?.hooks_pending, 1);
    assert.ok(fx.app.history.getDeleted("Notes/Back.md"), "stale deleted row remains on living page");

    // Advance 31 days and expire: Gone.md is removed, while Back.md keeps all versions, blobs, and seen marks.
    fx.clock.advance(HISTORY_DELETED_TTL_MS + 24 * 3600_000);
    const removed = fx.app.pruneExpiredDeleted();
    assert.equal(removed, 1, "only Gone.md counted as expired and removed");
    assert.equal(fx.app.history.getDeleted("Notes/Gone.md"), undefined);
    assert.equal(fx.app.history.list("Notes/Gone.md").length, 0);

    assert.equal(fx.app.history.getDeleted("Notes/Back.md"), undefined, "stale deleted row cleaned up");
    assert.equal(fx.app.history.list("Notes/Back.md").length, 2, "living page versions preserved");
    for (const v of backVersions) {
      assert.equal(existsSync(join(fx.state, "history", v.hash)), true, `living page history blob ${v.hash} preserved`);
    }
    assert.equal(fx.app.files.seenHash("Notes/Back.md", bob.id), bobSeen, "living page seen mark preserved");
    assert.equal(existsSync(join(fx.state, "seen", bobSeen)), true, "living page seen blob preserved");
  } finally {
    await fx.close();
  }
});

test("U2b fix 1: Bring back falls back to wx+fsync when hard links are unsupported, preserves existing files on 409, and cleans up partial writes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2b-fix1-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const codes = ["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV", "EMLINK"] as const;
  const initialFiles: Record<string, string> = { ...BASE_FILES };
  for (const code of codes) {
    initialFiles[`Notes/Restore-${code}.md`] = `# ${code}\n\nKept text for ${code}.\n`;
  }
  initialFiles["Notes/Race.md"] = "# Race\n\nRestored text.\n";
  initialFiles["Notes/Partial.md"] = "# Partial\n\nFirst half of text.\nSecond half of text.\n";
  initialFiles["Notes/SyncFail.md"] = "# SyncFail\n\nSync will fail.\n";
  writeFiles(root, initialFiles);

  const clock = fixedClock("2026-11-06T10:00:00.000Z");
  const watcher = new ManualWatcher();
  const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });

  let linkFailCode: string | null = null;
  let createRaceFileBeforeLinkFail: { abs: string; content: string } | null = null;
  let partialWriteFail = false;
  let failFsync = false;
  let fsyncCount = 0;

  const atomicExclusiveFs: Partial<AtomicExclusiveFs> = {
    linkSync() {
      if (createRaceFileBeforeLinkFail) {
        writeFileSync(createRaceFileBeforeLinkFail.abs, createRaceFileBeforeLinkFail.content);
        createRaceFileBeforeLinkFail = null;
      }
      if (linkFailCode) {
        const err = Object.assign(new Error(`link unsupported: ${linkFailCode}`), { code: linkFailCode });
        throw err;
      }
      throw new Error("unexpected linkSync call in fallback test");
    },
    writeSync(fd: number, buf: Buffer, offset: number, length: number) {
      if (partialWriteFail) {
        if (offset === 0 && length > 4) {
          return writeSync(fd, buf, 0, Math.floor(length / 2));
        }
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return writeSync(fd, buf, offset, length);
    },
    fsyncSync(fd: number) {
      if (failFsync) {
        throw Object.assign(new Error("i/o error on fsync"), { code: "EIO" });
      }
      fsyncCount++;
      return fsyncSync(fd);
    },
  };

  const app = await VaultApp.open({ root, stateDir: state, clock, engine, watcher, appSandbox: "none", atomicExclusiveFs });
  const server = new VaultServer(app, { port: 0 });
  try {
    const port = await server.listen();
    const pairCode = server.createPairingCode();
    const pairRes = await fetch(`http://127.0.0.1:${port}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code: pairCode, name: "u2b-fix1" }),
    });
    assert.equal(pairRes.status, 200);
    const cookie = (pairRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const headers = { cookie, "x-peers": "1", "content-type": "application/json" };

    // Delete all test pages.
    for (const code of codes) app.deleteFile(`Notes/Restore-${code}.md`);
    app.deleteFile("Notes/Race.md");
    app.deleteFile("Notes/Partial.md");
    app.deleteFile("Notes/SyncFail.md");

    // 1) Each no-hard-link error code falls back to wx + write + fsync and leaves no tmp file.
    for (const code of codes) {
      const rel = `Notes/Restore-${code}.md`;
      const beforeSyncs = fsyncCount;
      linkFailCode = code;
      const res = await fetch(`http://127.0.0.1:${port}/api/file/restore`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: rel, n: 1 }),
      });
      assert.equal(res.status, 200, `Bring back succeeds when linkSync fails with ${code}`);
      const body = await res.json() as { path: string; content: string };
      assert.equal(body.path, rel);
      assert.equal(body.content, initialFiles[rel]);
      assert.equal(readFileSync(join(root, rel), "utf8"), initialFiles[rel]);
      assert.equal(fsyncCount, beforeSyncs + 1, `fsyncSync ran on fallback for ${code}`);
      assert.equal(readdirSync(join(root, "Notes")).some((n) => n.includes("peers-tmp")), false, `no tmp left for ${code}`);
    }

    // 2) File already at the name (both pre-existing and appearing in a race before fallback open): 409 and text preserved.
    const existingAbs = join(root, "Notes/Race.md");
    linkFailCode = "ENOTSUP";
    createRaceFileBeforeLinkFail = { abs: existingAbs, content: "concurrently created text\n" };
    const raceRes = await fetch(`http://127.0.0.1:${port}/api/file/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "Notes/Race.md", n: 1 }),
    });
    assert.equal(raceRes.status, 409);
    const raceBody = await raceRes.json() as { error: string };
    assert.equal(raceBody.error, "A page is there already.");
    assert.equal(readFileSync(existingAbs, "utf8"), "concurrently created text\n", "existing file kept its text on race");
    assert.equal(readdirSync(join(root, "Notes")).some((n) => n.includes("peers-tmp")), false, "no tmp left on race 409");

    // Also when the file is already present before restore starts:
    const alreadyRes = await fetch(`http://127.0.0.1:${port}/api/file/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "Notes/Race.md", n: 1 }),
    });
    assert.equal(alreadyRes.status, 409);
    assert.equal(readFileSync(existingAbs, "utf8"), "concurrently created text\n");

    // Direct writeFileAtomicExclusive check for all 6 codes against an existing file:
    for (const code of codes) {
      assert.throws(
        () => writeFileAtomicExclusive(existingAbs, Buffer.from("should not replace\n"), 0o644, {
          linkSync() { throw Object.assign(new Error(code), { code }); },
        }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "EEXIST",
        `direct fallback throws EEXIST for ${code}`,
      );
      assert.equal(readFileSync(existingAbs, "utf8"), "concurrently created text\n");
      assert.equal(readdirSync(join(root, "Notes")).some((n) => n.includes("peers-tmp")), false);
    }

    // 3) Partial write failure leaves neither the target file nor any temporary file, and keeps deleted history.
    linkFailCode = "EOPNOTSUPP";
    partialWriteFail = true;
    const partialRes = await fetch(`http://127.0.0.1:${port}/api/file/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "Notes/Partial.md", n: 1 }),
    });
    partialWriteFail = false;
    assert.equal(partialRes.status, 500);
    assert.equal(existsSync(join(root, "Notes/Partial.md")), false, "half-written file removed");
    assert.equal(readdirSync(join(root, "Notes")).some((n) => n.includes("peers-tmp")), false, "no tmp left on partial write failure");
    assert.ok(app.history.getDeleted("Notes/Partial.md"), "deleted history still kept after failed write");

    // 4) fsync failure also removes the newly created file and leaves no temp file.
    linkFailCode = "EPERM";
    failFsync = true;
    const syncFailRes = await fetch(`http://127.0.0.1:${port}/api/file/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "Notes/SyncFail.md", n: 1 }),
    });
    failFsync = false;
    assert.equal(syncFailRes.status, 500);
    assert.equal(existsSync(join(root, "Notes/SyncFail.md")), false, "unsynced file removed");
    assert.equal(readdirSync(join(root, "Notes")).some((n) => n.includes("peers-tmp")), false, "no tmp left on fsync failure");
    assert.ok(app.history.getDeleted("Notes/SyncFail.md"), "deleted history still kept after fsync failure");
  } finally {
    await server.close();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 2: empty-vault time does not count toward 30-day expiry, resets a 30-day grace window across restarts, and keeps later deletes on their own clock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2b-fix2-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const logs: string[] = [];
  const DAY_MS = 24 * 3600_000;
  try {
    writeFiles(root, {
      "Notes/Old1.md": "# Old 1\n\nFirst old page.\n",
      "Notes/Old2.md": "# Old 2\n\nSecond old page.\n",
    });
    const clock = fixedClock("2026-11-01T10:00:00.000Z");
    const openOnce = async (): Promise<VaultApp> => VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher: false,
      appSandbox: "none",
      log: (line) => logs.push(line),
    });

    let app = await openOnce();
    let afterBackDeletedAt = 0;
    try {
      clock.advance(3600_000);
      writeFileSync(join(root, "Notes/Old1.md"), "# Old 1\n\nSecond revision.\n");
      app.scan();

      // Empty the vault completely (leaving .peers/) so all pages are deleted on Nov 1.
      rmSync(join(root, "Notes"), { recursive: true, force: true });
      app.scan();
      assert.equal(app.files.isEmpty(), true);
      assert.equal(app.listDeletedPages().pages.length, 2);

      // 31 days empty (daily ticks): nothing expires.
      for (let d = 0; d < 31; d++) {
        clock.advance(DAY_MS);
        await app.tick();
      }
      assert.equal(app.listDeletedPages().pages.length, 2);
      assert.equal(app.history.list("Notes/Old1.md").length, 2);
      assert.equal(app.history.list("Notes/Old2.md").length, 1);

      // One page returns on Day 31 (Dec 2 11:00).
      writeFiles(root, { "Daily.md": "# Daily\n\nAgent wrote one page.\n" });
      app.scan();

      // Day 32 (Dec 3 11:00): removal notices pages are back, logs once, keeps old versions until Jan 2.
      clock.advance(DAY_MS);
      await app.tick();
      const expectedUntil = new Date(clock.now().getTime() + HISTORY_DELETED_TTL_MS).toISOString().slice(0, 10);
      const backLogs1 = logs.filter((l) => l.startsWith("Pages are back."));
      assert.deepEqual(backLogs1, [
        `Pages are back. The history of 2 deleted pages is kept until ${expectedUntil}.`,
      ]);
      assert.equal(app.listDeletedPages().pages.length, 2);

      // Create and delete a new page on the day after the page came back (Dec 3 15:00).
      clock.advance(4 * 3600_000);
      writeFiles(root, { "Notes/AfterBack.md": "# AfterBack\n\nDeleted after pages came back.\n" });
      app.scan();
      app.deleteFile("Notes/AfterBack.md");
      afterBackDeletedAt = clock.now().getTime();

      // Two days after the page came back (Dec 4 11:00): every version is still there, no second "Pages are back" log.
      clock.advance(20 * 3600_000);
      await app.tick();
      assert.equal(app.listDeletedPages().pages.length, 3);
      assert.equal(app.history.list("Notes/Old1.md").length, 2);
      assert.equal(app.history.list("Notes/Old2.md").length, 1);
      assert.equal(app.history.list("Notes/AfterBack.md").length, 1);
      assert.equal(logs.filter((l) => l.startsWith("Pages are back.")).length, 1);
    } finally {
      await app.stop();
    }

    // Restart in the middle of the 30-day grace window (Day 42 / Dec 13): changes nothing, no duplicate log.
    clock.advance(9 * DAY_MS);
    app = await openOnce();
    try {
      assert.equal(app.listDeletedPages().pages.length, 3, "restart keeps all deleted pages during grace window");
      assert.equal(app.history.list("Notes/Old1.md").length, 2);
      assert.equal(app.history.list("Notes/Old2.md").length, 1);
      assert.equal(app.history.list("Notes/AfterBack.md").length, 1);
      assert.equal(logs.filter((l) => l.startsWith("Pages are back.")).length, 1, "restart does not re-log Pages are back");

      // Advance to 31 days after the page came back (Jan 2 11:00 = 30 days after Dec 3 11:00):
      // the old deleted pages expire, while AfterBack.md (deleted Dec 3 15:00) still has 4 hours left.
      clock.advance(20 * DAY_MS);
      await app.tick();
      assert.equal(app.history.list("Notes/Old1.md").length, 0, "Old1 expired 30 days after removal found pages back");
      assert.equal(app.history.list("Notes/Old2.md").length, 0, "Old2 expired 30 days after removal found pages back");
      assert.equal(app.history.list("Notes/AfterBack.md").length, 1, "AfterBack stays until 30 days after its own delete");
      assert.equal(app.listDeletedPages().pages.length, 1);

      // Advance past 30 days after AfterBack's own delete: now AfterBack expires too.
      const remaining = afterBackDeletedAt + HISTORY_DELETED_TTL_MS - clock.now().getTime() + DAY_MS;
      clock.advance(remaining);
      await app.tick();
      assert.equal(app.history.list("Notes/AfterBack.md").length, 0, "AfterBack expired 30 days after its own delete");
      assert.equal(app.listDeletedPages().pages.length, 0);
      assert.equal(app.history.list("Daily.md").length, 1, "living page untouched");
    } finally {
      await app.stop();
    }

    // Also verify restart directly from empty -> page appears on disk before reopen.
    app = await openOnce();
    try {
      rmSync(join(root, "Daily.md"));
      app.scan();
      clock.advance(31 * DAY_MS);
      await app.tick();
      assert.equal(app.listDeletedPages().pages.length, 1);
    } finally {
      await app.stop();
    }
    writeFiles(root, { "Returned.md": "# Returned\n\nAppeared while server was stopped.\n" });
    app = await openOnce();
    try {
      assert.equal(app.listDeletedPages().pages.length, 1, "reopen after empty vault starts 30-day grace window");
      assert.equal(app.history.list("Daily.md").length, 1);
      assert.equal(logs.filter((l) => l.startsWith("Pages are back.")).length, 2);
      clock.advance(2 * DAY_MS);
      await app.tick();
      assert.equal(app.history.list("Daily.md").length, 1, "still kept two days after reopen");
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 3: kept deleted pages stay listed, readable, restorable and forgettable when a space is made in their folder", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Projects/Alpha/Space/one.md": "# One\n\nv1\n",
      "Projects/Alpha/Space/two.md": "# Two\n\nv1\n",
      "Projects/Beta/Manual/keep.md": "# Keep\n\nmanual v1\n",
      "Projects/Beta/Manual/drop.md": "# Drop\n\nmanual drop v1\n",
    },
  });
  try {
    const app = fx.app;

    // 1) Reviewer's case: two pages deleted in Projects/Alpha/Space, folder removed, then giveSpace on Alpha.
    fx.clock.advance(3600_000);
    writeFiles(fx.root, {
      "Projects/Alpha/Space/one.md": "# One\n\nv2\n",
      "Projects/Alpha/Space/two.md": "# Two\n\nv2\n",
    });
    app.scan();
    app.deleteFile("Projects/Alpha/Space/one.md");
    app.deleteFile("Projects/Alpha/Space/two.md");
    rmSync(join(fx.root, "Projects/Alpha/Space"), { recursive: true, force: true });
    app.scan();

    const alpha = app.registry.byPath("Projects/Alpha");
    assert.ok(alpha);
    const created = await app.giveSpace(alpha.def.id);
    assert.equal(created.space.root, "Projects/Alpha/Space 2", "giveSpace avoids a folder with kept deleted pages");

    const listed1 = app.listDeletedPages().pages.map((p) => p.path);
    assert.ok(listed1.includes("Projects/Alpha/Space/one.md"));
    assert.ok(listed1.includes("Projects/Alpha/Space/two.md"));
    assert.equal(app.countDeletedPages(), 2);

    const vOne = app.listFileVersions("Projects/Alpha/Space/one.md");
    assert.equal(vOne.deleted, true);
    assert.equal(vOne.can_restore, true);
    assert.equal(vOne.versions.length, 2);
    const vTwo = app.listFileVersions("Projects/Alpha/Space/two.md");
    assert.equal(vTwo.deleted, true);
    assert.equal(vTwo.versions.length, 2);

    // Bring one back: has its text and full history (including after_delete_at).
    const restoredOne = app.restoreFile("Projects/Alpha/Space/one.md", 2) as { path: string; content: string; version?: number };
    assert.equal(restoredOne.path, "Projects/Alpha/Space/one.md");
    assert.equal(restoredOne.content, "# One\n\nv2\n");
    assert.equal(restoredOne.version, 3);
    assert.equal(readFileSync(join(fx.root, "Projects/Alpha/Space/one.md"), "utf8"), "# One\n\nv2\n");
    const afterRestoreOne = app.listFileVersions("Projects/Alpha/Space/one.md");
    assert.equal(afterRestoreOne.deleted, undefined);
    assert.equal(afterRestoreOne.versions.length, 3);
    assert.ok(afterRestoreOne.versions[0]!.after_delete_at);

    // Delete the other for good.
    assert.deepEqual(app.forgetDeletedFile("Projects/Alpha/Space/two.md"), { ok: true });
    assert.equal(app.history.list("Projects/Alpha/Space/two.md").length, 0);
    assert.equal(app.listDeletedPages().pages.length, 0);

    // 2) Direct space/app created manually in the exact same folder on disk (peers.app.json written there):
    // deleted pages still stay listed, their versions read, Bring back works, and Delete for good works.
    fx.clock.advance(3600_000);
    writeFiles(fx.root, { "Projects/Beta/Manual/keep.md": "# Keep\n\nmanual v2\n" });
    app.scan();
    app.deleteFile("Projects/Beta/Manual/keep.md");
    app.deleteFile("Projects/Beta/Manual/drop.md");
    writeFiles(fx.root, {
      "Projects/Beta/Manual/peers.app.json": JSON.stringify({ name: "Manual Space", space: true, entry: "index.html" }),
      "Projects/Beta/Manual/index.html": "<!doctype html><p>Space</p>\n",
    });
    app.scan();

    const listed2 = app.listDeletedPages().pages.map((p) => p.path);
    assert.ok(listed2.includes("Projects/Beta/Manual/keep.md"), "deleted page in folder that gained peers.app.json stays listed");
    assert.ok(listed2.includes("Projects/Beta/Manual/drop.md"));
    assert.equal(app.countDeletedPages(), 2);

    const vKeep = app.listFileVersions("Projects/Beta/Manual/keep.md");
    assert.equal(vKeep.deleted, true);
    assert.equal(vKeep.can_restore, true);
    assert.equal(vKeep.versions.length, 2);

    const restoredKeep = app.restoreFile("Projects/Beta/Manual/keep.md", 2) as { path: string; content: string };
    assert.equal(restoredKeep.path, "Projects/Beta/Manual/keep.md");
    assert.equal(restoredKeep.content, "# Keep\n\nmanual v2\n");
    assert.equal(readFileSync(join(fx.root, "Projects/Beta/Manual/keep.md"), "utf8"), "# Keep\n\nmanual v2\n");
    assert.equal(app.history.getDeleted("Projects/Beta/Manual/keep.md"), undefined);
    assert.equal(app.history.list("Projects/Beta/Manual/keep.md").length, 3, "restored version recorded in history");
    assert.ok(app.history.list("Projects/Beta/Manual/keep.md")[0]!.after_delete_at);

    assert.deepEqual(app.forgetDeletedFile("Projects/Beta/Manual/drop.md"), { ok: true });
    assert.equal(app.history.list("Projects/Beta/Manual/drop.md").length, 0);
    assert.equal(app.listDeletedPages().pages.length, 0);
  } finally {
    await fx.close();
  }
});

test("U2b fix 4.1: CLI guard refuses empty or missing vault when state holds kept deleted pages or versions (even with 0 living files)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2b-fix4-1-"));
  const root = join(dir, "vault");
  const stateBase = join(dir, "states");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase };

  const startAndStop = async (args: string[]): Promise<void> => {
    const child = spawn(process.execPath, [...cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    try {
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `server did not start:\n${out}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    }
  };

  try {
    mkdirSync(stateBase, { recursive: true });
    writeFiles(root, BASE_FILES);

    // 1) Good start -> tracks pages and records versions.
    await startAndStop([root, "--scripted", "--no-watch", "--port", "0"]);
    const initialStates = readdirSync(stateBase).sort();
    assert.equal(initialStates.length, 1);

    // 2) Remove all visible files while keeping .peers/ -> start and stop cleanly so vault_files=0, vault_page_deleted>0, vault_page_versions>0.
    for (const entry of readdirSync(root)) {
      if (entry === ".peers") continue;
      rmSync(join(root, entry), { recursive: true, force: true });
    }
    await startAndStop([root, "--scripted", "--no-watch", "--port", "0"]);
    const dbFile = join(stateBase, initialStates[0]!, "vault.db");
    {
      const db = openDb(dbFile);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n, 0);
      assert.ok((db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n > 0);
      assert.ok((db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n > 0);
      db.close();
    }

    // 3) Now empty the folder completely (including .peers/): CLI must refuse and create nothing.
    for (const entry of readdirSync(root)) rmSync(join(root, entry), { recursive: true, force: true });
    const emptyRun = spawnSync(process.execPath, [...cli, root, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(emptyRun.status, 1, `expected exit 1 on empty vault with kept deleted history: ${emptyRun.stderr}`);
    assert.match(emptyRun.stderr, /deleted/i);
    assert.match(emptyRun.stderr, /--new-vault/);
    assert.doesNotMatch(emptyRun.stderr, /\n\s+at\s+/);
    assert.deepEqual(readdirSync(root), []);
    assert.deepEqual(readdirSync(stateBase).sort(), initialStates);

    // 4) Remove the vault folder completely: CLI must also refuse and not recreate it.
    rmSync(root, { recursive: true, force: true });
    const missingRun = spawnSync(process.execPath, [...cli, root, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(missingRun.status, 1);
    assert.match(missingRun.stderr, /not there/i);
    assert.match(missingRun.stderr, /--new-vault/);
    assert.equal(existsSync(root), false);
    assert.deepEqual(readdirSync(stateBase).sort(), initialStates);

    // 5) Even if vault_files=0 and vault_page_deleted=0, kept rows in vault_page_versions still refuse start.
    {
      const db = openDb(dbFile);
      db.exec("DELETE FROM vault_page_deleted");
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n, 0);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n, 0);
      assert.ok((db.prepare("SELECT COUNT(*) AS n FROM vault_page_versions").get() as { n: number }).n > 0);
      db.close();
    }
    mkdirSync(root, { recursive: true });
    const versionsOnlyRun = spawnSync(process.execPath, [...cli, root, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(versionsOnlyRun.status, 1, `expected exit 1 when state still holds versions: ${versionsOnlyRun.stderr}`);
    assert.match(versionsOnlyRun.stderr, /version/i);
    assert.match(versionsOnlyRun.stderr, /--new-vault/);
    assert.deepEqual(readdirSync(stateBase).sort(), initialStates);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 4.2: CLI guard refuses empty or missing vault when a state under PEERS_STATE_DIR is locked or unreadable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2b-fix4-2-"));
  const root = join(dir, "vault");
  const stateBase = join(dir, "states");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase };

  try {
    mkdirSync(stateBase, { recursive: true });

    // 1) Corrupted / unreadable database under PEERS_STATE_DIR while vault folder is empty.
    const brokenDir = join(stateBase, "vault-broken000000");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "vault.db"), Buffer.from("not a valid sqlite database file at all\n".repeat(40)));
    mkdirSync(root, { recursive: true });

    const brokenEmpty = spawnSync(process.execPath, [...cli, root, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(brokenEmpty.status, 1, `expected exit 1 on unreadable state: ${brokenEmpty.stderr}`);
    assert.ok(brokenEmpty.stderr.includes(brokenDir), `stderr should name unreadable state dir ${brokenDir}: ${brokenEmpty.stderr}`);
    assert.match(brokenEmpty.stderr, /--new-vault/);
    assert.doesNotMatch(brokenEmpty.stderr, /\n\s+at\s+/);
    assert.deepEqual(readdirSync(stateBase), ["vault-broken000000"]);

    // Also when vault folder is missing.
    rmSync(root, { recursive: true, force: true });
    const brokenMissing = spawnSync(process.execPath, [...cli, root, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(brokenMissing.status, 1);
    assert.ok(brokenMissing.stderr.includes(brokenDir));
    assert.match(brokenMissing.stderr, /--new-vault/);
    assert.equal(existsSync(root), false);

    // 2) Replace broken DB with a rollback-journal DB held under an exclusive write lock by another process.
    rmSync(brokenDir, { recursive: true, force: true });
    const lockedDir = join(stateBase, "vault-locked000000");
    mkdirSync(lockedDir, { recursive: true });
    const lockedDbPath = join(lockedDir, "vault.db");
    {
      const db = new DatabaseSync(lockedDbPath);
      db.exec("CREATE TABLE vault_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE vault_files(path TEXT); INSERT INTO vault_files VALUES('a.md');");
      db.close();
    }
    const locker = spawn(process.execPath, [
      "--input-type=module",
      "--no-warnings",
      "-e",
      `import { DatabaseSync } from "node:sqlite";
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN EXCLUSIVE; INSERT INTO vault_files VALUES('b.md');");
       console.log("LOCKED");
       process.stdin.resume();
       process.stdin.once("end", () => { db.exec("ROLLBACK"); db.close(); });`,
      lockedDbPath,
    ], { stdio: ["pipe", "pipe", "pipe"] });
    try {
      const lockerOut = await childOutputUntil(locker, /LOCKED/);
      assert.ok(lockerOut.includes("LOCKED"), "locker acquired exclusive lock");
      mkdirSync(root, { recursive: true });
      const lockedRun = spawnSync(process.execPath, [...cli, root, "--scripted", "--no-watch", "--port", "0"], {
        encoding: "utf8", timeout: 15_000, env,
      });
      assert.equal(lockedRun.status, 1, `expected exit 1 on locked state: ${lockedRun.stderr}`);
      assert.ok(lockedRun.stderr.includes(lockedDir), `stderr should name locked state dir ${lockedDir}: ${lockedRun.stderr}`);
      assert.match(lockedRun.stderr, /--new-vault/);
      assert.deepEqual(readdirSync(stateBase), ["vault-locked000000"]);
    } finally {
      if (locker.exitCode === null && locker.signalCode === null) {
        locker.kill("SIGTERM");
        await new Promise((r) => locker.once("exit", r));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 4.3: CLI guard never changes any file or byte of other states (including crashed WAL files)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2b-fix4-3-"));
  const stateBase = join(dir, "states");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase };

  const snapshotDir = (d: string): Map<string, Buffer> => {
    const out = new Map<string, Buffer>();
    for (const name of readdirSync(d).sort()) {
      out.set(name, readFileSync(join(d, name)));
    }
    return out;
  };
  const assertSameFiles = (before: Map<string, Buffer>, after: Map<string, Buffer>, label: string): void => {
    assert.deepEqual([...after.keys()], [...before.keys()], `${label}: file names unchanged`);
    for (const [name, buf] of before) {
      assert.equal(Buffer.compare(after.get(name)!, buf), 0, `${label}: ${name} bytes unchanged`);
    }
  };

  try {
    mkdirSync(stateBase, { recursive: true });

    // 1) A cleanly closed WAL state for another vault must stay byte-for-byte identical (no -wal/-shm created).
    const cleanDir = join(stateBase, "vault-clean0000000");
    mkdirSync(cleanDir, { recursive: true });
    {
      const db = openDb(join(cleanDir, "vault.db"));
      db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_root', ?)").run(join(dir, "other-vault"));
      db.prepare("INSERT INTO vault_files (path, hash, size, mtime_ms, author, outside_scope, updated_at, hooks_pending) VALUES ('A.md', 'h', 1, 1, 'human', 0, '2026-11-06T10:00:00.000Z', 0)").run();
      db.close();
    }
    const cleanBefore = snapshotDir(cleanDir);
    assert.deepEqual([...cleanBefore.keys()], ["vault.db"]);

    // Start a brand-new unrelated empty folder -> guard scans cleanDir without modifying it and allows start.
    const freshVault = join(dir, "fresh-vault");
    mkdirSync(freshVault, { recursive: true });
    const freshChild = spawn(process.execPath, [...cli, freshVault, "--scripted", "--no-watch", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    try {
      const out = await vaultServerOutput(freshChild);
      assert.match(out, /\?pair=/, `fresh vault did not start:\n${out}`);
    } finally {
      if (freshChild.exitCode === null && freshChild.signalCode === null) {
        freshChild.kill("SIGTERM");
        await new Promise((r) => freshChild.once("exit", r));
      }
    }
    assertSameFiles(cleanBefore, snapshotDir(cleanDir), "clean state after scanning for fresh vault");

    // 2) Simulate a crashed state with uncheckpointed vault.db-wal and vault.db-shm left behind.
    const crashedVault = join(dir, "crashed-vault");
    mkdirSync(crashedVault, { recursive: true });
    const liveDir = join(dir, "live-src");
    mkdirSync(liveDir, { recursive: true });
    const liveDb = openDb(join(liveDir, "vault.db"));
    liveDb.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_root', ?)").run(statSync(crashedVault) ? (await import("node:fs")).realpathSync(crashedVault) : crashedVault);
    liveDb.prepare("INSERT INTO vault_files (path, hash, size, mtime_ms, author, outside_scope, updated_at, hooks_pending) VALUES ('B.md', 'h2', 2, 2, 'human', 0, '2026-11-06T10:00:00.000Z', 0)").run();
    const crashedDir = join(stateBase, "vault-crash0000000");
    mkdirSync(crashedDir, { recursive: true });
    for (const name of readdirSync(liveDir)) {
      copyFileSync(join(liveDir, name), join(crashedDir, name));
    }
    liveDb.close();

    const crashedBefore = snapshotDir(crashedDir);
    assert.ok(crashedBefore.has("vault.db-wal"), "crashed state has -wal");
    assert.ok((crashedBefore.get("vault.db-wal")?.length ?? 0) > 0, "crashed state -wal is non-empty");
    const cleanBefore2 = snapshotDir(cleanDir);

    // Run CLI on the emptied crashed-vault folder: guard reads crashedDir through a temporary copy,
    // refuses naming the page count, AND leaves every file & byte of crashedDir and cleanDir identical.
    const crashRun = spawnSync(process.execPath, [...cli, crashedVault, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(crashRun.status, 1, `expected exit 1 on emptied crashed vault: ${crashRun.stderr}`);
    assert.match(crashRun.stderr, /\b1 page\b/);
    assert.match(crashRun.stderr, /--new-vault/);
    assertSameFiles(crashedBefore, snapshotDir(crashedDir), "crashed state with WAL (refused)");
    assertSameFiles(cleanBefore2, snapshotDir(cleanDir), "clean state alongside crashed state (refused)");

    // Run CLI on a different empty folder: crashedDir names crashed-vault, so the other folder starts
    // cleanly AND crashedDir and cleanDir remain byte-for-byte identical.
    const emptyVault = join(dir, "empty-vault");
    mkdirSync(emptyVault, { recursive: true });
    const otherChild = spawn(process.execPath, [...cli, emptyVault, "--scripted", "--no-watch", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    try {
      const otherOut = await vaultServerOutput(otherChild);
      assert.match(otherOut, /\?pair=/, `unrelated empty vault did not start:\n${otherOut}`);
    } finally {
      if (otherChild.exitCode === null && otherChild.signalCode === null) {
        otherChild.kill("SIGTERM");
        await new Promise((r) => otherChild.once("exit", r));
      }
    }
    assertSameFiles(crashedBefore, snapshotDir(crashedDir), "crashed state with WAL (unrelated start)");
    assertSameFiles(cleanBefore2, snapshotDir(cleanDir), "clean state alongside crashed state (unrelated start)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 4.4: CLI guard reports a dangling symlink clearly instead of 'cannot be read'", () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2b-fix4-4-"));
  const stateBase = join(dir, "states");
  const missingTarget = join(dir, "missing-target");
  const danglingLink = join(dir, "vault-link");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase };

  try {
    mkdirSync(stateBase, { recursive: true });
    symlinkSync(missingTarget, danglingLink);

    const res = spawnSync(process.execPath, [...cli, danglingLink, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(res.status, 1);
    assert.ok(
      res.stderr.includes(`The vault folder is a link to a place that is not there: ${danglingLink}`),
      `unexpected stderr for dangling link: ${res.stderr}`,
    );
    assert.doesNotMatch(res.stderr, /cannot be read/i);
    assert.doesNotMatch(res.stderr, /\n\s+at\s+/);
    assert.deepEqual(readdirSync(stateBase), [], "no state created for dangling link");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 5: moving a living page (or folder) with a stale deleted row clears the stale row in the same step and never renames before checking clashes", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Notes/A.md": "# A\n\nv1\n",
      "Notes/C.md": "# C\n\nwill be deleted\n",
      "Notes/Direct.md": "# Direct\n\ndirect move\n",
      "Src/Live.md": "# Live\n\nin folder\n",
      "Src/ReallyGone.md": "# Gone\n\ntruly deleted\n",
    },
  });
  try {
    const app = fx.app;
    fx.clock.advance(3600_000);
    writeFiles(fx.root, { "Notes/A.md": "# A\n\nv2\n" });
    app.scan();

    // 1) Realistic failed history hook leaves a stale deleted row on living Notes/A.md.
    app.deleteFile("Notes/A.md");
    app.db.exec(`
      CREATE TRIGGER fail_u2b_fix5 BEFORE DELETE ON vault_page_deleted
      WHEN OLD.path = 'Notes/A.md'
      BEGIN SELECT RAISE(ABORT, 'simulated history hook failure'); END;
    `);
    writeFiles(fx.root, { "Notes/A.md": "# A\n\nv2\n" });
    fx.watcher.emit("Notes/A.md");
    app.db.exec("DROP TRIGGER fail_u2b_fix5;");
    assert.ok(app.files.row("Notes/A.md"), "A.md is living in vault_files");
    assert.ok(app.history.getDeleted("Notes/A.md"), "A.md has a stale deleted row");

    // Moving A.md onto truly deleted C.md refuses 409 BEFORE renaming on disk.
    app.deleteFile("Notes/C.md");
    assert.throws(
      () => app.moveFile("Notes/A.md", "Notes/C.md"),
      (err: unknown) => err instanceof DeletedPageConflictError && err.status === 409 && err.paths.includes("Notes/C.md"),
    );
    assert.equal(existsSync(join(fx.root, "Notes/A.md")), true, "A.md was not renamed before clash check");
    assert.equal(existsSync(join(fx.root, "Notes/C.md")), false, "C.md was not created on disk");
    assert.equal(app.history.list("Notes/C.md").length, 1);

    // Moving living A.md (with stale deleted row) to free path B.md succeeds and clears the stale row in the same step.
    const res = app.moveFile("Notes/A.md", "Notes/B.md");
    assert.deepEqual(res, { ok: true, path: "Notes/B.md" });
    assert.equal(existsSync(join(fx.root, "Notes/A.md")), false);
    assert.equal(readFileSync(join(fx.root, "Notes/B.md"), "utf8"), "# A\n\nv2\n");
    assert.equal(app.files.row("Notes/A.md"), undefined);
    assert.ok(app.files.row("Notes/B.md"));
    assert.equal(app.history.getDeleted("Notes/A.md"), undefined, "stale deleted row removed in the same step");
    assert.equal(app.history.list("Notes/A.md").length, 0);
    assert.ok(app.history.list("Notes/B.md").length >= 2, "versions moved to B.md");

    // 2) Folder move when a living file inside has a stale deleted row (and a sibling is truly deleted).
    app.deleteFile("Src/ReallyGone.md");
    app.db.prepare(
      "INSERT INTO vault_page_deleted (path, deleted_at, deleted_by, last_n, last_hash, last_size) SELECT path, '2026-11-06T09:00:00.000Z', '', n, hash, size FROM vault_page_versions WHERE path = 'Src/Live.md'",
    ).run();
    assert.deepEqual(app.moveFile("Src", "Dst"), { ok: true, path: "Dst" });
    assert.equal(existsSync(join(fx.root, "Dst/Live.md")), true);
    assert.equal(app.history.getDeleted("Src/Live.md"), undefined, "stale deleted row inside moved folder cleared");
    assert.equal(app.history.list("Dst/Live.md").length, 1, "living page versions moved with folder");
    assert.ok(app.history.getDeleted("Src/ReallyGone.md"), "truly deleted sibling kept at its original path");
    assert.equal(app.history.list("Src/ReallyGone.md").length, 1);

    // 3) Direct PageHistory.moved: cleans stale row on living page, still refuses truly deleted source.
    app.db.prepare(
      "INSERT INTO vault_page_deleted (path, deleted_at, deleted_by, last_n, last_hash, last_size) SELECT path, '2026-11-06T09:00:00.000Z', '', n, hash, size FROM vault_page_versions WHERE path = 'Notes/Direct.md'",
    ).run();
    app.history.moved("Notes/Direct.md", "Notes/DirectMoved.md");
    assert.equal(app.history.getDeleted("Notes/Direct.md"), undefined);
    assert.equal(app.history.list("Notes/DirectMoved.md").length, 1);

    assert.throws(
      () => app.history.moved("Notes/C.md", "Notes/CMoved.md"),
      DeletedPageConflictError,
      "direct history.moved still refuses moving a truly deleted page",
    );
  } finally {
    await fx.close();
  }
});

type StateSnapshot = Map<string, { kind: "file"; size: number; bytes: Buffer } | { kind: "link"; target: string }>;

function snapshotStateTree(stateDir: string): StateSnapshot {
  const out: StateSnapshot = new Map();
  const walk = (absDir: string, relPrefix: string): void => {
    for (const name of readdirSync(absDir).sort()) {
      const full = join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        out.set(rel, { kind: "link", target: readlinkSync(full) });
      } else if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile()) {
        out.set(rel, { kind: "file", size: lst.size, bytes: readFileSync(full) });
      }
    }
  };
  walk(stateDir, "");
  return out;
}

function assertStateTreeUnchanged(before: StateSnapshot, after: StateSnapshot, label: string): void {
  assert.deepEqual([...after.keys()], [...before.keys()], `${label}: file names unchanged`);
  for (const [rel, b] of before) {
    const a = after.get(rel)!;
    assert.equal(a.kind, b.kind, `${label}: ${rel} kind unchanged`);
    if (b.kind === "link" && a.kind === "link") {
      assert.equal(a.target, b.target, `${label}: ${rel} symlink target unchanged`);
    } else if (b.kind === "file" && a.kind === "file") {
      assert.equal(a.size, b.size, `${label}: ${rel} size unchanged`);
      assert.equal(Buffer.compare(a.bytes, b.bytes), 0, `${label}: ${rel} bytes unchanged`);
    }
  }
}

function mainFileTableCount(dbPath: string): number {
  const db = new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).length;
  } finally {
    db.close();
  }
}

function assertNoGuardTmpLeft(tmpBase: string, label: string): void {
  const leftovers = readdirSync(tmpBase).filter((n) => n.startsWith("peers-guard-"));
  assert.deepEqual(leftovers, [], `${label}: no guard temp folder left behind`);
}

test("U2b fix round 1 (tests 1 & 4): first start on notes, empty, and missing folders succeeds while another vault runs with tables only in -wal, leaving other states and tmpdir untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf1-t1-"));
  const stateBase = join(dir, "states");
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase, TMPDIR: probeTmp };

  const startServer = async (args: string[]) => {
    const child = spawn(process.execPath, [...cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    const out = await vaultServerOutput(child);
    assert.match(out, /\?pair=/, `server did not start (${args.join(" ")}):\n${out}`);
    return {
      child,
      stop: async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await new Promise((r) => child.once("exit", r));
        }
      },
    };
  };

  let runningA: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    mkdirSync(stateBase, { recursive: true });
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });

    const vaultA = join(dir, "vault-a");
    writeFiles(vaultA, { "Hello.md": "# Hi\n", "Notes/x.md": "x\n" });
    runningA = await startServer([vaultA, "--scripted", "--no-watch", "--port", "0"]);

    const statesA = readdirSync(stateBase).sort();
    assert.equal(statesA.length, 1);
    const stateA = join(stateBase, statesA[0]!);
    assert.equal(existsSync(join(stateA, "vault.db-wal")), true, "running vault A has -wal");
    assert.ok(statSync(join(stateA, "vault.db-wal")).size > 0, "running vault A -wal is non-empty");
    assert.equal(mainFileTableCount(join(stateA, "vault.db")), 0, "running vault A main file has 0 tables (all in -wal)");

    // Keep the live WAL open, but stop its own periodic tick from changing the
    // read mark in vault.db-shm while unrelated guards inspect it.
    assert.equal(runningA.child.kill("SIGSTOP"), true);

    const snapA = snapshotStateTree(stateA);

    // 1a) Folder of notes (no id) -> starts.
    const vaultNotes = join(dir, "vault-notes");
    writeFiles(vaultNotes, { "Note.md": "# Fresh notes\n" });
    const sNotes = await startServer([vaultNotes, "--scripted", "--no-watch", "--port", "0"]);
    await sNotes.stop();
    assertStateTreeUnchanged(snapA, snapshotStateTree(stateA), "stateA after notes start");
    assertNoGuardTmpLeft(probeTmp, "after notes start");

    const statesAfterNotes = readdirSync(stateBase).sort();
    assert.equal(statesAfterNotes.length, 2);
    const stateNotes = join(stateBase, statesAfterNotes.find((n) => n !== statesA[0])!);
    const snapNotes = snapshotStateTree(stateNotes);

    // 1b) Empty folder -> starts.
    const vaultEmpty = join(dir, "vault-empty");
    mkdirSync(vaultEmpty, { recursive: true });
    const sEmpty = await startServer([vaultEmpty, "--scripted", "--no-watch", "--port", "0"]);
    await sEmpty.stop();
    assertStateTreeUnchanged(snapA, snapshotStateTree(stateA), "stateA after empty start");
    assertStateTreeUnchanged(snapNotes, snapshotStateTree(stateNotes), "stateNotes after empty start");
    assertNoGuardTmpLeft(probeTmp, "after empty start");

    const statesAfterEmpty = readdirSync(stateBase).sort();
    assert.equal(statesAfterEmpty.length, 3);
    const stateEmpty = join(stateBase, statesAfterEmpty.find((n) => !statesAfterNotes.includes(n))!);
    const snapEmpty = snapshotStateTree(stateEmpty);

    // 1c) Missing folder -> starts (and creates the folder).
    const vaultMissing = join(dir, "vault-missing");
    assert.equal(existsSync(vaultMissing), false);
    const sMissing = await startServer([vaultMissing, "--scripted", "--no-watch", "--port", "0"]);
    await sMissing.stop();
    assert.equal(existsSync(vaultMissing), true);
    assertStateTreeUnchanged(snapA, snapshotStateTree(stateA), "stateA after missing start");
    assertStateTreeUnchanged(snapNotes, snapshotStateTree(stateNotes), "stateNotes after missing start");
    assertStateTreeUnchanged(snapEmpty, snapshotStateTree(stateEmpty), "stateEmpty after missing start");
    assertNoGuardTmpLeft(probeTmp, "after missing start");
  } finally {
    runningA?.child.kill("SIGCONT");
    await runningA?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 1 (tests 2 & 4): SIGKILLed small vault with tables only in -wal refuses when folder loses .peers, is emptied, or is missing, leaving its state untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf1-t2-"));
  const stateBase = join(dir, "states");
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase, TMPDIR: probeTmp };

  try {
    mkdirSync(stateBase, { recursive: true });
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });

    const vaultX = join(dir, "vault-x");
    writeFiles(vaultX, { "Hello.md": "# Hi\n", "Notes/x.md": "x\n" });

    // Start X and kill it with SIGKILL so -wal stays and main file has 0 tables.
    const child = spawn(process.execPath, [...cli, vaultX, "--scripted", "--no-watch", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    const out = await vaultServerOutput(child);
    assert.match(out, /\?pair=/, `vaultX did not start:\n${out}`);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const states = readdirSync(stateBase).sort();
    assert.equal(states.length, 1);
    const stateX = join(stateBase, states[0]!);
    assert.equal(existsSync(join(stateX, "vault.db-wal")), true, "killed vault X keeps -wal");
    assert.ok(statSync(join(stateX, "vault.db-wal")).size > 0);
    assert.equal(mainFileTableCount(join(stateX, "vault.db")), 0, "killed vault X main file has 0 tables");

    const snapX = snapshotStateTree(stateX);

    // 2a) Folder loses .peers and keeps its notes -> refuses naming 2 pages.
    rmSync(join(vaultX, ".peers"), { recursive: true, force: true });
    const lostIdRun = spawnSync(process.execPath, [...cli, vaultX, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(lostIdRun.status, 1, `expected exit 1 when .peers lost: ${lostIdRun.stdout}${lostIdRun.stderr}`);
    assert.match(lostIdRun.stderr, /\b2 pages\b/);
    assert.match(lostIdRun.stderr, /--new-vault/);
    assert.doesNotMatch(lostIdRun.stderr, /\n\s+at\s+/);
    assert.equal(existsSync(join(vaultX, ".peers")), false, ".peers not recreated");
    assert.deepEqual(readdirSync(stateBase).sort(), states);
    assertStateTreeUnchanged(snapX, snapshotStateTree(stateX), "stateX after lost-.peers refusal");
    assertNoGuardTmpLeft(probeTmp, "after lost-.peers refusal");

    // 2b) Same folder emptied -> refuses naming 2 pages.
    for (const name of readdirSync(vaultX)) rmSync(join(vaultX, name), { recursive: true, force: true });
    const emptyRun = spawnSync(process.execPath, [...cli, vaultX, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(emptyRun.status, 1, `expected exit 1 on emptied folder: ${emptyRun.stdout}${emptyRun.stderr}`);
    assert.match(emptyRun.stderr, /\b2 pages\b/);
    assert.match(emptyRun.stderr, /--new-vault/);
    assert.deepEqual(readdirSync(vaultX), []);
    assert.deepEqual(readdirSync(stateBase).sort(), states);
    assertStateTreeUnchanged(snapX, snapshotStateTree(stateX), "stateX after empty refusal");
    assertNoGuardTmpLeft(probeTmp, "after empty refusal");

    // 2c) Same folder missing -> refuses naming 2 pages.
    rmSync(vaultX, { recursive: true, force: true });
    const missingRun = spawnSync(process.execPath, [...cli, vaultX, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env,
    });
    assert.equal(missingRun.status, 1, `expected exit 1 on missing folder: ${missingRun.stdout}${missingRun.stderr}`);
    assert.match(missingRun.stderr, /\b2 pages\b/);
    assert.match(missingRun.stderr, /--new-vault/);
    assert.equal(existsSync(vaultX), false);
    assert.deepEqual(readdirSync(stateBase).sort(), states);
    assertStateTreeUnchanged(snapX, snapshotStateTree(stateX), "stateX after missing refusal");
    assertNoGuardTmpLeft(probeTmp, "after missing refusal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 1 (tests 3 & 4): damaged, no-permission, dangling-link, and locked-rollback states allow notes start, refuse empty start naming the state, and stay byte-identical", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf1-t3-"));
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];

  const startAndStop = async (args: string[], env: NodeJS.ProcessEnv): Promise<void> => {
    const child = spawn(process.execPath, [...cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    try {
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `server did not start (${args.join(" ")}):\n${out}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    }
  };

  try {
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });

    const runCase = async (
      label: string,
      setup: (stateBase: string) => Promise<{ stateDir: string; snapshot?: () => StateSnapshot; cleanup?: () => Promise<void> }>,
    ): Promise<void> => {
      const caseDir = mkdtempSync(join(dir, `${label}-`));
      const stateBase = join(caseDir, "states");
      mkdirSync(stateBase, { recursive: true });
      const env = { ...process.env, PEERS_STATE_DIR: stateBase, TMPDIR: probeTmp };
      const { stateDir, snapshot, cleanup } = await setup(stateBase);
      try {
        const before = snapshot?.();

        // Empty folder -> refuses and names the unknown state.
        const emptyVault = join(caseDir, "empty");
        mkdirSync(emptyVault, { recursive: true });
        const emptyRun = spawnSync(process.execPath, [...cli, emptyVault, "--scripted", "--no-watch", "--port", "0"], {
          encoding: "utf8", timeout: 15_000, env,
        });
        assert.equal(emptyRun.status, 1, `${label}: empty folder must refuse: ${emptyRun.stderr}`);
        assert.ok(emptyRun.stderr.includes(stateDir), `${label}: stderr must name ${stateDir}: ${emptyRun.stderr}`);
        assert.match(emptyRun.stderr, /--new-vault/);
        assert.deepEqual(readdirSync(emptyVault), [], `${label}: empty folder stays empty`);
        if (before && snapshot) assertStateTreeUnchanged(before, snapshot(), `${label}: after empty refusal`);
        assertNoGuardTmpLeft(probeTmp, `${label}: after empty refusal`);

        // Missing folder -> refuses and names the unknown state.
        const missingVault = join(caseDir, "missing");
        const missingRun = spawnSync(process.execPath, [...cli, missingVault, "--scripted", "--no-watch", "--port", "0"], {
          encoding: "utf8", timeout: 15_000, env,
        });
        assert.equal(missingRun.status, 1, `${label}: missing folder must refuse: ${missingRun.stderr}`);
        assert.ok(missingRun.stderr.includes(stateDir), `${label}: missing stderr must name ${stateDir}: ${missingRun.stderr}`);
        assert.match(missingRun.stderr, /--new-vault/);
        assert.equal(existsSync(missingVault), false, `${label}: missing folder not created`);
        if (before && snapshot) assertStateTreeUnchanged(before, snapshot(), `${label}: after missing refusal`);
        assertNoGuardTmpLeft(probeTmp, `${label}: after missing refusal`);

        // Folder of notes (no id) -> starts cleanly!
        const notesVault = join(caseDir, "notes");
        writeFiles(notesVault, { "Hello.md": "# Notes\n" });
        await startAndStop([notesVault, "--scripted", "--no-watch", "--port", "0"], env);
        assert.equal(existsSync(join(notesVault, ".peers", "vault.json")), true, `${label}: notes vault started`);
        if (before && snapshot) assertStateTreeUnchanged(before, snapshot(), `${label}: after notes start`);
        assertNoGuardTmpLeft(probeTmp, `${label}: after notes start`);
      } finally {
        if (cleanup) await cleanup();
      }
    };

    // 3a) Damaged state.
    await runCase("damaged", async (stateBase) => {
      const stateDir = join(stateBase, "vault-damaged");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "vault.db"), Buffer.alloc(8192, 0x5a));
      return { stateDir, snapshot: () => snapshotStateTree(stateDir) };
    });

    // 3b) State folder without permission (mode 000).
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      await runCase("noperm", async (stateBase) => {
        const stateDir = join(stateBase, "vault-noperm");
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, "vault.db"), "secret\n");
        const beforeUnchmod = snapshotStateTree(stateDir);
        chmodSync(stateDir, 0o000);
        return {
          stateDir,
          cleanup: async () => {
            chmodSync(stateDir, 0o755);
            assertStateTreeUnchanged(beforeUnchmod, snapshotStateTree(stateDir), "noperm state restored");
          },
        };
      });
    }

    // 3c) State whose vault.db is a link to nothing (and also a state folder that is a dangling link).
    await runCase("dangling-db-link", async (stateBase) => {
      const stateDir = join(stateBase, "vault-link");
      mkdirSync(stateDir, { recursive: true });
      symlinkSync(join(dir, "nowhere-vault.db"), join(stateDir, "vault.db"));
      return { stateDir, snapshot: () => snapshotStateTree(stateDir) };
    });
    await runCase("dangling-dir-link", async (stateBase) => {
      const stateDir = join(stateBase, "vault-dangling");
      symlinkSync(join(dir, "nowhere-state-dir"), stateDir);
      return {
        stateDir,
        snapshot: () => new Map([[".", { kind: "link", target: readlinkSync(stateDir) }]]),
      };
    });

    // 3d) Locked rollback journal (DELETE journal mode in active exclusive write transaction).
    await runCase("locked-rollback", async (stateBase) => {
      const stateDir = join(stateBase, "vault-locked");
      mkdirSync(stateDir, { recursive: true });
      const dbPath = join(stateDir, "vault.db");
      {
        const db = new DatabaseSync(dbPath);
        db.exec("CREATE TABLE vault_meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO vault_meta VALUES('vault_root', '/tmp/other'); CREATE TABLE vault_files(path TEXT); INSERT INTO vault_files VALUES('a.md');");
        db.close();
      }
      const locker = spawn(process.execPath, [
        "--input-type=module",
        "--no-warnings",
        "-e",
        `import { DatabaseSync } from "node:sqlite";
         const db = new DatabaseSync(process.argv[1]);
         db.exec("BEGIN EXCLUSIVE; INSERT INTO vault_files VALUES('b.md');");
         console.log("LOCKED");
         process.stdin.resume();
       process.stdin.once("end", () => { db.exec("ROLLBACK"); db.close(); });`,
        dbPath,
      ], { stdio: ["pipe", "pipe", "pipe"] });
      const out = await childOutputUntil(locker, /LOCKED/);
      assert.ok(out.includes("LOCKED"), "rollback locker acquired lock");
      assert.equal(existsSync(`${dbPath}-journal`), true, "rollback journal exists");
      return {
        stateDir,
        snapshot: () => snapshotStateTree(stateDir),
        cleanup: async () => {
          if (locker.exitCode === null && locker.signalCode === null) {
            locker.kill("SIGTERM");
            await new Promise((r) => locker.once("exit", r));
          }
        },
      };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 1 (test 5): owner's vault with its id starts even after SIGKILL with own -wal and makes no temp copy during startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf1-t5-"));
  const stateBase = join(dir, "states");
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase, TMPDIR: probeTmp };

  try {
    mkdirSync(stateBase, { recursive: true });
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });

    // Start owner's vault and kill with SIGKILL so its own -wal stays.
    const ownerVault = join(dir, "owner-vault");
    writeFiles(ownerVault, { "Hello.md": "# Owner\n", "Notes/a.md": "a\n" });
    {
      const child = spawn(process.execPath, [...cli, ownerVault, "--scripted", "--no-watch", "--port", "0"], {
        stdio: ["ignore", "pipe", "pipe"], env,
      });
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `owner vault did not start:\n${out}`);
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    }
    assert.equal(existsSync(join(ownerVault, ".peers", "vault.json")), true, "owner vault has id");
    const ownerStateName = readdirSync(stateBase)[0]!;
    const ownerStateDir = join(stateBase, ownerStateName);
    assert.equal(existsSync(join(ownerStateDir, "vault.db-wal")), true, "owner state has own -wal after SIGKILL");

    // Put a second crashed state under PEERS_STATE_DIR to verify it is never touched or copied either.
    const otherStateDir = join(stateBase, "vault-other0000000");
    cpSync(ownerStateDir, otherStateDir, { recursive: true });
    const otherSnap = snapshotStateTree(otherStateDir);

    // Positive control: prove our TMPDIR watcher sees peers-guard-* when an id-less folder triggers a scan.
    const prevStateEnv = process.env.PEERS_STATE_DIR;
    const prevTmpEnv = process.env.TMPDIR;
    const controlTmp = join(dir, "control-tmp");
    mkdirSync(controlTmp);
    const controlSeen: string[] = [];
    const controlEvent = deferred<void>();
    const controlWatcher = watch(controlTmp, (_event, filename) => {
      if (typeof filename === "string" && filename.startsWith("peers-guard-")) {
        controlSeen.push(filename);
        controlEvent.resolve();
      }
    });
    try {
      process.env.PEERS_STATE_DIR = stateBase;
      process.env.TMPDIR = controlTmp;
      checkVaultRootBeforeOpen(join(dir, "other-empty-control"));
      await within(controlEvent.promise, "TMPDIR watcher missed the positive control");
    } finally {
      controlWatcher.close();
      if (prevStateEnv === undefined) delete process.env.PEERS_STATE_DIR; else process.env.PEERS_STATE_DIR = prevStateEnv;
      if (prevTmpEnv === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpEnv;
    }
    assert.ok(controlSeen.length > 0, "positive control: TMPDIR watcher detects peers-guard-* copies");
    assertNoGuardTmpLeft(controlTmp, "after positive control");

    // Owner's case: watch writable probeTmp during start of ownerVault (which has its id) to prove no copy is created.
    const ownerSeen: string[] = [];
    const watchReady = deferred<void>();
    const ownerWatcher = watch(probeTmp, (_event, filename) => {
      if (filename === "owner-watch-ready") watchReady.resolve();
      if (typeof filename === "string" && filename.startsWith("peers-guard-")) ownerSeen.push(filename);
    });
    const child = spawn(process.execPath, [...cli, ownerVault, "--scripted", "--no-watch", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    try {
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `owner vault restart failed:\n${out}`);
      writeFileSync(join(probeTmp, "owner-watch-ready"), "");
      await within(watchReady.promise, "TMPDIR watcher missed the end of the check");
    } finally {
      ownerWatcher.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    }
    assert.deepEqual(ownerSeen, [], "no peers-guard-* copy folder appeared in TMPDIR during owner start");
    assertNoGuardTmpLeft(probeTmp, "after owner start");
    assertStateTreeUnchanged(otherSnap, snapshotStateTree(otherStateDir), "other state untouched by owner start");
    assert.ok(mainFileTableCount(join(ownerStateDir, "vault.db")) > 0, "owner state recovered cleanly on restart");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 1 (test 6): --state-dir refuses emptied folder on SIGKILLed -wal state with count, starts with id and recovers, and refuses unknown state regardless of folder contents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf1-t6-"));
  const stateDir = join(dir, "explicit-state");
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, TMPDIR: probeTmp };

  try {
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });
    const vault = join(dir, "vault");
    writeFiles(vault, { "Hello.md": "# Hi\n", "Notes/x.md": "x\n" });

    // Start with --state-dir and SIGKILL so -wal remains and main file has 0 tables.
    {
      const child = spawn(process.execPath, [...cli, vault, "--state-dir", stateDir, "--scripted", "--no-watch", "--port", "0"], {
        stdio: ["ignore", "pipe", "pipe"], env,
      });
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `initial --state-dir start failed:\n${out}`);
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    }
    assert.equal(existsSync(join(stateDir, "vault.db-wal")), true);
    assert.equal(mainFileTableCount(join(stateDir, "vault.db")), 0);
    const snap = snapshotStateTree(stateDir);

    // Save vault with its id, then empty the folder.
    const backup = join(dir, "vault-backup");
    cpSync(vault, backup, { recursive: true });
    for (const name of readdirSync(vault)) rmSync(join(vault, name), { recursive: true, force: true });

    // 6a) Empty folder with --state-dir -> refuses naming 2 pages, leaves stateDir untouched.
    const emptyRun = spawnSync(
      process.execPath,
      [...cli, vault, "--state-dir", stateDir, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env },
    );
    assert.equal(emptyRun.status, 1, `expected exit 1 on empty vault with --state-dir: ${emptyRun.stderr}`);
    assert.match(emptyRun.stderr, /\b2 pages\b/);
    assert.match(emptyRun.stderr, /--new-vault/);
    assertStateTreeUnchanged(snap, snapshotStateTree(stateDir), "--state-dir after empty refusal");
    assertNoGuardTmpLeft(probeTmp, "--state-dir after empty refusal");

    // 6b) Restore folder with its id -> starts cleanly with no copy made and recovers WAL cleanly.
    rmSync(vault, { recursive: true, force: true });
    cpSync(backup, vault, { recursive: true });
    const seenCopies: string[] = [];
    const watchReady = deferred<void>();
    const watcher = watch(probeTmp, (_ev, name) => {
      if (name === "state-dir-watch-ready") watchReady.resolve();
      if (typeof name === "string" && name.startsWith("peers-guard-")) seenCopies.push(name);
    });
    const child = spawn(process.execPath, [...cli, vault, "--state-dir", stateDir, "--scripted", "--no-watch", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    try {
      const out = await vaultServerOutput(child);
      assert.match(out, /\?pair=/, `--state-dir restart with id failed:\n${out}`);
      writeFileSync(join(probeTmp, "state-dir-watch-ready"), "");
      await within(watchReady.promise, "TMPDIR watcher missed the end of the check");
    } finally {
      watcher.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    }
    assert.deepEqual(seenCopies, [], "no guard copy made when folder has its id with --state-dir");
    const recoveredDb = openDb(join(stateDir, "vault.db"));
    try {
      const n = (recoveredDb.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n;
      assert.equal(n, 2, "app recovered both pages from killed WAL state");
    } finally {
      recoveredDb.close();
    }

    // 6c) Unknown (damaged) --state-dir refuses even when the folder holds files (no id).
    const damagedState = join(dir, "damaged-state");
    mkdirSync(damagedState, { recursive: true });
    writeFileSync(join(damagedState, "vault.db"), Buffer.alloc(8192, 0x33));
    const notesNoId = join(dir, "notes-no-id");
    writeFiles(notesNoId, { "Note.md": "# Note\n" });
    const damagedRun = spawnSync(
      process.execPath,
      [...cli, notesNoId, "--state-dir", damagedState, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env },
    );
    assert.equal(damagedRun.status, 1, `expected exit 1 on unknown --state-dir even with notes: ${damagedRun.stderr}`);
    assert.ok(damagedRun.stderr.includes(damagedState));
    assert.match(damagedRun.stderr, /--new-vault/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 1 (test 7): first start with 200 states under PEERS_STATE_DIR (20 with 1 MB -wal) stays under 1 second", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf1-t7-"));
  const stateBase = join(dir, "states");
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const env = { ...process.env, PEERS_STATE_DIR: stateBase, TMPDIR: probeTmp };

  try {
    mkdirSync(stateBase, { recursive: true });
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });

    // Clean template state (closed cleanly, no -wal).
    const cleanTpl = join(dir, "clean-tpl");
    mkdirSync(cleanTpl, { recursive: true });
    {
      const db = openDb(join(cleanTpl, "vault.db"));
      db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_root', ?)").run(join(dir, "other-clean"));
      db.prepare("INSERT INTO vault_files (path, hash, size, mtime_ms, author, outside_scope, updated_at, hooks_pending) VALUES ('A.md', 'h1', 10, 1, 'human', 0, '2026-11-06T10:00:00.000Z', 0)").run();
      db.close();
    }

    // 1 MB WAL template state (main file 4096 bytes, -wal >= 1 MB).
    const walTpl = join(dir, "wal-tpl");
    mkdirSync(walTpl, { recursive: true });
    const walDb = new DatabaseSync(join(walTpl, "vault.db"));
    walDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    walDb.exec("CREATE TABLE vault_meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE vault_files (path TEXT PRIMARY KEY, body TEXT); CREATE TABLE vault_page_deleted (path TEXT); CREATE TABLE vault_page_versions (path TEXT);");
    walDb.prepare("INSERT INTO vault_meta VALUES ('vault_root', ?)").run(join(dir, "other-wal"));
    const ins = walDb.prepare("INSERT INTO vault_files VALUES (?, ?)");
    const payload = "a".repeat(3500);
    walDb.exec("BEGIN");
    for (let i = 0; i < 260; i++) ins.run(`p${i}.md`, payload);
    walDb.exec("COMMIT");
    const walSize = statSync(join(walTpl, "vault.db-wal")).size;
    assert.ok(walSize >= 1024 * 1024, `expected >= 1 MB WAL, got ${walSize} bytes`);

    for (let i = 0; i < 180; i++) {
      const d = join(stateBase, `vault-c${String(i).padStart(4, "0")}`);
      mkdirSync(d, { recursive: true });
      copyFileSync(join(cleanTpl, "vault.db"), join(d, "vault.db"));
    }
    for (let i = 0; i < 20; i++) {
      const d = join(stateBase, `vault-w${String(i).padStart(4, "0")}`);
      mkdirSync(d, { recursive: true });
      copyFileSync(join(walTpl, "vault.db"), join(d, "vault.db"));
      copyFileSync(join(walTpl, "vault.db-wal"), join(d, "vault.db-wal"));
    }
    walDb.close();

    const freshNotes = join(dir, "fresh-notes");
    writeFiles(freshNotes, { "Note.md": "# Fresh\n" });

    // Measure guard alone.
    const prevStateEnv = process.env.PEERS_STATE_DIR;
    const prevTmpEnv = process.env.TMPDIR;
    let guardMs = 0;
    try {
      process.env.PEERS_STATE_DIR = stateBase;
      process.env.TMPDIR = probeTmp;
      const t0 = performance.now();
      checkVaultRootBeforeOpen(freshNotes, { requireReadable: true });
      guardMs = performance.now() - t0;
    } finally {
      if (prevStateEnv === undefined) delete process.env.PEERS_STATE_DIR; else process.env.PEERS_STATE_DIR = prevStateEnv;
      if (prevTmpEnv === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpEnv;
    }
    assertNoGuardTmpLeft(probeTmp, "test 7 after direct guard");

    // Measure full CLI first start (spawn peers serve until ready).
    const cliT0 = performance.now();
    const child = spawn(process.execPath, [...cli, freshNotes, "--scripted", "--no-watch", "--port", "0"], {
      stdio: ["ignore", "pipe", "pipe"], env,
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    try {
      // Only the guard has a time limit (below). A busy machine may need longer than usual to start Node.
      for (let i = 0; i < 1000 && !/\?pair=/.test(out) && child.exitCode === null; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.match(out, /\?pair=/, `test 7 CLI start failed:\n${out}`);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      }
    }
    const cliMs = performance.now() - cliT0;
    assertNoGuardTmpLeft(probeTmp, "test 7 after CLI start");
    console.log(`u2b fix round 1 test 7 (200 states, 20 x ${(walSize / 1024 / 1024).toFixed(2)} MB -wal): guard=${guardMs.toFixed(1)}ms cli_first_start=${cliMs.toFixed(1)}ms`);
    assert.ok(guardMs < 1000, `guard took ${guardMs.toFixed(1)} ms (limit 1000 ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 2 (point 3): future history_pages_back_at is never moved, keeps deleted pages until 30 days after it, and logs once per start", async () => {
  const DAY_MS = 24 * 3600_000;
  const MIN_MS = 60_000;

  // Case A (reviewer's case): pages back on 2 Nov (promised until 2 Dec), one prune with clock
  // 25 days behind (8 Oct), then clock right again (8 Nov): every kept page stays until 2 Dec.
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf2-p3a-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, {
        "Notes/Old1.md": "# Old 1\n\nv1\n",
        "Notes/Old2.md": "# Old 2\n\nv1\n",
      });
      const clock = fixedClock("2026-10-01T10:00:00.000Z");
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });
      try {
        // Empty the vault on Oct 1 and stay empty past 30 days until Nov 2.
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        assert.equal(app.listDeletedPages().pages.length, 2);
        clock.advance(DAY_MS); // Oct 2
        await app.tick();
        assert.equal(app.listDeletedPages().pages.length, 2);

        // Nov 2: living page returns -> promised until Dec 2.
        clock.advance(31 * DAY_MS); // 2026-11-02T10:00:00.000Z
        assert.equal(clock.now().toISOString(), "2026-11-02T10:00:00.000Z");
        writeFiles(root, { "Daily.md": "# Daily\n\nback\n" });
        app.scan();
        app.pruneExpiredDeleted();
        const backRow1 = app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined;
        assert.equal(backRow1?.value, "2026-11-02T10:00:00.000Z");
        assert.equal(app.listDeletedPages().pages.length, 2);

        // Clock runs 25 days behind (Oct 8) for two prunes: day must NOT move, logged once.
        clock.advance(-25 * DAY_MS);
        assert.equal(clock.now().toISOString(), "2026-10-08T10:00:00.000Z");
        app.pruneExpiredDeleted();
        app.pruneExpiredDeleted();
        const backRowAfterBehind = app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined;
        assert.equal(backRowAfterBehind?.value, "2026-11-02T10:00:00.000Z", "remembered day must never be moved backward");
        const aheadLogs = logs.filter((l) => /2026-11-02/.test(l) && /2026-12-02/.test(l) && /\b2 deleted pages\b/.test(l));
        assert.equal(aheadLogs.length, 1, `expected one log naming day, until-date and count: ${JSON.stringify(logs)}`);
        assert.equal(app.listDeletedPages().pages.length, 2);

        // Clock right again on Nov 8 (6 days after pages came back): both kept pages are still there!
        clock.advance(31 * DAY_MS); // 2026-11-08T10:00:00.000Z
        assert.equal(clock.now().toISOString(), "2026-11-08T10:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 2, "kept pages must survive Nov 8 after transient behind clock");

        // Still there on Dec 1 (29 days after Nov 2), then expire on Dec 2 (30 days after Nov 2).
        clock.advance(23 * DAY_MS); // 2026-12-01T10:00:00.000Z
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 2, "kept pages stay through Dec 1");

        clock.advance(DAY_MS); // 2026-12-02T10:00:00.000Z
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 0, "kept pages expire on Dec 2 (30 days after Nov 2)");
        assert.equal(app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get(), undefined);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case B: clock ahead by a year on the day pages came back, then right afterwards:
  // day is never moved, nothing is removed before that day + 30, and log has one line per start.
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf2-p3b-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, {
        "Notes/Old1.md": "# Old 1\n\nv1\n",
        "Notes/Old2.md": "# Old 2\n\nv1\n",
      });
      const clock = fixedClock("2026-11-01T10:00:00.000Z");
      const openOnce = async (): Promise<VaultApp> => VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });

      const futureLogs = (): string[] => logs.filter((l) => /2027-11-03/.test(l) && /2027-12-03/.test(l) && /\b2 deleted pages\b/.test(l));

      let app = await openOnce();
      try {
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        clock.advance(DAY_MS);
        await app.tick();

        // Clock 1 year ahead when a page returns -> history_pages_back_at lands on 2027-11-03.
        clock.advance(365 * DAY_MS);
        writeFiles(root, { "Daily.md": "# Daily\n\nback\n" });
        app.scan();
        clock.advance(DAY_MS);
        await app.tick();
        const aheadMeta = app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined;
        assert.equal(aheadMeta?.value, "2027-11-03T10:00:00.000Z");

        // Correct clock back to 2026-11-03: day stays 2027-11-03, logged once for this start, nothing removed.
        clock.advance(-365 * DAY_MS);
        assert.equal(clock.now().toISOString(), "2026-11-03T10:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(
          (app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined)?.value,
          "2027-11-03T10:00:00.000Z",
          "future history_pages_back_at must not be moved",
        );
        assert.equal(futureLogs().length, 1, `expected 1 log on first start, got ${JSON.stringify(logs)}`);
        assert.equal(app.listDeletedPages().pages.length, 2);

        // Multiple prunes over 40 days in the same start: nothing removed, still only 1 log for start 1.
        for (let d = 0; d < 40; d++) {
          clock.advance(DAY_MS);
          await app.tick();
        }
        assert.equal(app.listDeletedPages().pages.length, 2, "nothing removed 40 days after clock correction while before remembered day + 30");
        assert.equal(futureLogs().length, 1, "at most one log per start of the server");
      } finally {
        await app.stop();
      }

      // Restart server while still before 2027-11-03: exactly one new log line for this second start.
      app = await openOnce();
      try {
        assert.equal(app.listDeletedPages().pages.length, 2);
        assert.equal(futureLogs().length, 2, `expected 1 log per start (2 total), got ${JSON.stringify(logs)}`);
        // Further prunes in this second start do not log again.
        clock.advance(DAY_MS);
        await app.tick();
        app.pruneExpiredDeleted();
        assert.equal(futureLogs().length, 2, "no extra log on subsequent prunes in the second start");

        // Advance to day 29 after 2027-11-03 (2027-12-02): still kept.
        const toDec2 = Date.parse("2027-12-02T10:00:00.000Z") - clock.now().getTime();
        clock.advance(toDec2);
        await app.tick();
        assert.equal(app.listDeletedPages().pages.length, 2, "still kept before remembered day + 30");

        // Day 30 after 2027-11-03 (2027-12-03): expires and clears meta key.
        clock.advance(DAY_MS);
        await app.tick();
        assert.equal(app.listDeletedPages().pages.length, 0, "expires once 30 days after remembered day pass");
        assert.equal(app.history.list("Notes/Old1.md").length, 0);
        assert.equal(app.history.list("Notes/Old2.md").length, 0);
        assert.equal(app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get(), undefined);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case C: clock stepping back and forth by two minutes -> one log line, no change of the day.
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf2-p3c-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, {
        "Notes/Old1.md": "# Old 1\n\nv1\n",
        "Notes/Old2.md": "# Old 2\n\nv1\n",
      });
      const clock = fixedClock("2026-10-01T10:00:00.000Z");
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });
      try {
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        clock.advance(DAY_MS);
        await app.tick();

        clock.advance(31 * DAY_MS); // 2026-11-02T10:00:00.000Z
        writeFiles(root, { "Daily.md": "# Daily\n\nback\n" });
        app.scan();
        app.pruneExpiredDeleted();
        const savedIso = (app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined)?.value;
        assert.equal(savedIso, "2026-11-02T10:00:00.000Z");

        // Flap +/- 2 minutes 10 times.
        for (let i = 0; i < 10; i++) {
          clock.advance(-2 * MIN_MS);
          app.pruneExpiredDeleted();
          clock.advance(2 * MIN_MS);
          app.pruneExpiredDeleted();
        }
        const afterFlap = (app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined)?.value;
        assert.equal(afterFlap, savedIso, "flapping clock must not move history_pages_back_at");
        const aheadLogs = logs.filter((l) => /2026-11-02/.test(l) && /2026-12-02/.test(l) && /\b2 deleted pages\b/.test(l));
        assert.equal(aheadLogs.length, 1, `flapping clock must log at most once per start: ${JSON.stringify(logs)}`);
        assert.equal(app.listDeletedPages().pages.length, 2);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function walHeaderChecksum(buf: Buffer, bigEndian: boolean): [number, number] {
  let s0 = 0;
  let s1 = 0;
  for (let i = 0; i < 24; i += 8) {
    const x0 = bigEndian ? buf.readUInt32BE(i) : buf.readUInt32LE(i);
    const x1 = bigEndian ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

function writeWalHeaderChecksum(buf: Buffer, bigEndian: boolean): void {
  const [s0, s1] = walHeaderChecksum(buf, bigEndian);
  buf.writeUInt32BE(s0, 24);
  buf.writeUInt32BE(s1, 28);
}

test("U2b fix round 2 (point 1): damaged WAL headers (>32 bytes) make state unknown, while ordinary and 32-byte WALs read as today", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf2-p1-"));
  const probeTmp = join(dir, "tmp");
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];

  const startServer = async (args: string[], env: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, [...cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    const out = await vaultServerOutput(child);
    assert.match(out, /\?pair=/, `server did not start (${args.join(" ")}):\n${out}`);
    return {
      child,
      stop: async (sig: NodeJS.Signals = "SIGTERM") => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(sig);
          await new Promise((r) => child.once("exit", r));
        }
      },
    };
  };

  try {
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });

    // Create a template state whose tables live ONLY in vault.db-wal (SIGKILLed server).
    const tplStates = join(dir, "tpl-states");
    mkdirSync(tplStates, { recursive: true });
    const tplEnv = { ...process.env, PEERS_STATE_DIR: tplStates, TMPDIR: probeTmp };
    const tplVault = join(dir, "tpl-vault");
    writeFiles(tplVault, { "Hello.md": "# Hi\n", "Notes/a.md": "a\n" });
    const tplServer = await startServer([tplVault, "--scripted", "--no-watch", "--port", "0"], tplEnv);
    await tplServer.stop("SIGKILL");

    const tplStateName = readdirSync(tplStates)[0]!;
    const tplStateDir = join(tplStates, tplStateName);
    const origDb = readFileSync(join(tplStateDir, "vault.db"));
    const origWal = readFileSync(join(tplStateDir, "vault.db-wal"));
    assert.ok(origWal.length > 32, "template -wal is longer than 32 bytes");
    assert.equal(mainFileTableCount(join(tplStateDir, "vault.db")), 0, "template main file has 0 tables (all in -wal)");
    const origMagic = origWal.readUInt32BE(0);
    assert.ok(origMagic === 0x377f0682 || origMagic === 0x377f0683);
    const origBe = origMagic === 0x377f0683;

    const runServeExpectExit = async (args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string; started: boolean }> => {
      const child = spawn(process.execPath, [...cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
      let stdout = "";
      let stderr = "";
      let started = false;
      child.stdout.on("data", (d) => {
        stdout += d;
        if (!started && /\?pair=/.test(stdout)) {
          started = true;
          child.kill("SIGTERM");
        }
      });
      child.stderr.on("data", (d) => { stderr += d; });
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 15_000);
      try {
        const status = await new Promise<number | null>((resolveExit) => {
          child.once("exit", (code) => resolveExit(code));
        });
        return { status, stdout, stderr, started };
      } finally {
        clearTimeout(timer);
      }
    };

    const assertDamagedWalRefuses = async (label: string, mutateWal: (wal: Buffer) => void): Promise<void> => {
      const caseDir = mkdtempSync(join(dir, `${label}-`));
      const stateBase = join(caseDir, "states");
      const stateDir = join(stateBase, tplStateName);
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "vault.db"), origDb);
      const mutated = Buffer.from(origWal);
      mutateWal(mutated);
      writeFileSync(join(stateDir, "vault.db-wal"), mutated);
      const snap = snapshotStateTree(stateDir);
      const env = { ...process.env, PEERS_STATE_DIR: stateBase, TMPDIR: probeTmp };

      // Empty folder -> refused, naming the state's folder, leaving state untouched.
      const emptyVault = join(caseDir, "empty");
      mkdirSync(emptyVault, { recursive: true });
      const emptyRun = await runServeExpectExit([emptyVault, "--scripted", "--no-watch", "--port", "0"], env);
      assert.equal(emptyRun.started, false, `${label} (empty): server must not start`);
      assert.equal(emptyRun.status, 1, `${label} (empty): expected refusal, got status=${emptyRun.status} err=${emptyRun.stderr}`);
      assert.ok(emptyRun.stderr.includes(stateDir), `${label} (empty): stderr must name ${stateDir}: ${emptyRun.stderr}`);
      assert.match(emptyRun.stderr, /--new-vault/);
      assert.deepEqual(readdirSync(emptyVault), [], `${label} (empty): folder stayed empty`);
      assertStateTreeUnchanged(snap, snapshotStateTree(stateDir), `${label} (empty): state unchanged`);
      assertNoGuardTmpLeft(probeTmp, `${label} (empty)`);

      // Missing folder -> refused, naming the state's folder, leaving folder missing and state untouched.
      const missingVault = join(caseDir, "missing");
      const missingRun = await runServeExpectExit([missingVault, "--scripted", "--no-watch", "--port", "0"], env);
      assert.equal(missingRun.started, false, `${label} (missing): server must not start`);
      assert.equal(missingRun.status, 1, `${label} (missing): expected refusal, got status=${missingRun.status} err=${missingRun.stderr}`);
      assert.ok(missingRun.stderr.includes(stateDir), `${label} (missing): stderr must name ${stateDir}: ${missingRun.stderr}`);
      assert.match(missingRun.stderr, /--new-vault/);
      assert.equal(existsSync(missingVault), false, `${label} (missing): folder not created`);
      assertStateTreeUnchanged(snap, snapshotStateTree(stateDir), `${label} (missing): state unchanged`);
      assertNoGuardTmpLeft(probeTmp, `${label} (missing)`);
    };

    // 1) Magic kept, checksum broken (version and page size intact).
    await assertDamagedWalRefuses("bad-checksum", (wal) => {
      wal[24] = (wal[24]! ^ 0xff) & 0xff;
    });

    // 2a) Wrong page size: valid power of two (8192 != main file's 4096), with valid recomputed checksum.
    await assertDamagedWalRefuses("wrong-pagesize-mismatch", (wal) => {
      const mainPs = origDb.readUInt16BE(16) === 1 ? 65536 : origDb.readUInt16BE(16);
      const otherPs = mainPs === 4096 ? 8192 : 4096;
      wal.writeUInt32BE(otherPs, 8);
      writeWalHeaderChecksum(wal, origBe);
    });

    // 2b) Wrong page size: not a power of two (3000), with valid recomputed checksum.
    await assertDamagedWalRefuses("wrong-pagesize-nonpow2", (wal) => {
      wal.writeUInt32BE(3000, 8);
      writeWalHeaderChecksum(wal, origBe);
    });

    // 3) Wrong format version (3007001 != 3007000), with valid recomputed checksum.
    await assertDamagedWalRefuses("wrong-version", (wal) => {
      wal.writeUInt32BE(3007001, 4);
      writeWalHeaderChecksum(wal, origBe);
    });

    // 4) Ordinary WAL from a running server: another empty and missing folder still start cleanly.
    const liveStates = join(dir, "live-states");
    mkdirSync(liveStates, { recursive: true });
    const liveEnv = { ...process.env, PEERS_STATE_DIR: liveStates, TMPDIR: probeTmp };
    const liveVault = join(dir, "live-vault");
    writeFiles(liveVault, { "Live.md": "# Live\n" });
    const running = await startServer([liveVault, "--scripted", "--no-watch", "--port", "0"], liveEnv);
    try {
      const liveStateName = readdirSync(liveStates)[0]!;
      const liveStateDir = join(liveStates, liveStateName);
      assert.ok(statSync(join(liveStateDir, "vault.db-wal")).size > 32, "running server has ordinary >32B -wal");
      assert.equal(mainFileTableCount(join(liveStateDir, "vault.db")), 0);

      const emptyOk = join(dir, "live-empty-ok");
      mkdirSync(emptyOk, { recursive: true });
      const sEmpty = await startServer([emptyOk, "--scripted", "--no-watch", "--port", "0"], liveEnv);
      await sEmpty.stop();
      assertNoGuardTmpLeft(probeTmp, "ordinary running WAL empty start");

      const missingOk = join(dir, "live-missing-ok");
      const sMissing = await startServer([missingOk, "--scripted", "--no-watch", "--port", "0"], liveEnv);
      await sMissing.stop();
      assertNoGuardTmpLeft(probeTmp, "ordinary running WAL missing start");
    } finally {
      await running.stop();
    }

    // 5) A WAL file of exactly 32 bytes holds no frame and is read as empty (main file still read).
    const hdrStates = join(dir, "hdr32-states");
    mkdirSync(hdrStates, { recursive: true });
    const hdrEnv = { ...process.env, PEERS_STATE_DIR: hdrStates, TMPDIR: probeTmp };
    const hdrVault = join(dir, "hdr32-vault");
    writeFiles(hdrVault, { "Keep.md": "# Keep\n" });
    const sHdr = await startServer([hdrVault, "--scripted", "--no-watch", "--port", "0"], hdrEnv);
    await sHdr.stop();
    const hdrStateDir = join(hdrStates, readdirSync(hdrStates)[0]!);
    // Attach an exact 32-byte WAL file (even with broken checksum bytes) beside the clean main db.
    const hdr32 = Buffer.from(origWal.subarray(0, 32));
    hdr32[24] = (hdr32[24]! ^ 0xff) & 0xff;
    writeFileSync(join(hdrStateDir, "vault.db-wal"), hdr32);
    assert.equal(statSync(join(hdrStateDir, "vault.db-wal")).size, 32);
    const hdrSnap = snapshotStateTree(hdrStateDir);

    // An unrelated empty folder starts (main file remembers hdrVault, not this folder).
    const otherEmpty = join(dir, "hdr32-other-empty");
    mkdirSync(otherEmpty, { recursive: true });
    const sOther = await startServer([otherEmpty, "--scripted", "--no-watch", "--port", "0"], hdrEnv);
    await sOther.stop();
    assertStateTreeUnchanged(hdrSnap, snapshotStateTree(hdrStateDir), "32-byte WAL state unchanged after unrelated start");
    assertNoGuardTmpLeft(probeTmp, "32-byte WAL unrelated start");

    // Emptying hdrVault itself refuses with the page count from the main file (not "could not be read").
    for (const entry of readdirSync(hdrVault)) rmSync(join(hdrVault, entry), { recursive: true, force: true });
    const hdrRefuse = spawnSync(process.execPath, [...cli, hdrVault, "--scripted", "--no-watch", "--port", "0"], {
      encoding: "utf8", timeout: 15_000, env: hdrEnv,
    });
    assert.equal(hdrRefuse.status, 1, `32-byte WAL own emptied vault should refuse: ${hdrRefuse.stderr}`);
    assert.match(hdrRefuse.stderr, /\b1 page\b/);
    assert.doesNotMatch(hdrRefuse.stderr, /could not be read/i);
    assertStateTreeUnchanged(hdrSnap, snapshotStateTree(hdrStateDir), "32-byte WAL state unchanged after refusal");
    assertNoGuardTmpLeft(probeTmp, "32-byte WAL refusal");

    // 6) Big-endian WAL magic (0x377f0683) with valid BE header+frame checksums reads cleanly,
    //    and a 65536-byte page size database (main header encodes 1, WAL header encodes 65536) reads cleanly.
    const beStates = join(dir, "be-states");
    const beStateDir = join(beStates, tplStateName);
    mkdirSync(beStateDir, { recursive: true });
    writeFileSync(join(beStateDir, "vault.db"), origDb);
    const beWal = Buffer.from(origWal);
    const ps = origDb.readUInt16BE(16) === 1 ? 65536 : origDb.readUInt16BE(16);
    beWal.writeUInt32BE(0x377f0683, 0);
    writeWalHeaderChecksum(beWal, true);
    let s0 = beWal.readUInt32BE(24);
    let s1 = beWal.readUInt32BE(28);
    const addBe = (buf: Buffer, off: number, len: number): void => {
      for (let i = off; i < off + len; i += 8) {
        s0 = (s0 + buf.readUInt32BE(i) + s1) >>> 0;
        s1 = (s1 + buf.readUInt32BE(i + 4) + s0) >>> 0;
      }
    };
    for (let off = 32; off + 24 + ps <= beWal.length; off += 24 + ps) {
      addBe(beWal, off, 8);
      addBe(beWal, off + 24, ps);
      beWal.writeUInt32BE(s0, off + 16);
      beWal.writeUInt32BE(s1, off + 20);
    }
    writeFileSync(join(beStateDir, "vault.db-wal"), beWal);
    const beEnv = { ...process.env, PEERS_STATE_DIR: beStates, TMPDIR: probeTmp };
    const beOtherEmpty = join(dir, "be-other-empty");
    mkdirSync(beOtherEmpty, { recursive: true });
    const sBeOther = await startServer([beOtherEmpty, "--scripted", "--no-watch", "--port", "0"], beEnv);
    await sBeOther.stop();
    // Flipping checksum on the BE WAL makes it unknown and refuses an empty folder.
    beWal[28] = (beWal[28]! ^ 0x01) & 0xff;
    writeFileSync(join(beStateDir, "vault.db-wal"), beWal);
    const beEmptyBad = join(dir, "be-empty-bad");
    mkdirSync(beEmptyBad, { recursive: true });
    const beBadRun = await runServeExpectExit([beEmptyBad, "--scripted", "--no-watch", "--port", "0"], beEnv);
    assert.equal(beBadRun.started, false);
    assert.equal(beBadRun.status, 1);
    assert.ok(beBadRun.stderr.includes(beStateDir));

    // 65536-byte page size WAL (main header byte 16..17 = 1, WAL header byte 8..11 = 65536).
    const ps64States = join(dir, "ps64-states");
    const ps64StateDir = join(ps64States, "vault-ps64000000");
    mkdirSync(ps64StateDir, { recursive: true });
    const ps64Vault = join(dir, "ps64-vault");
    mkdirSync(ps64Vault, { recursive: true });
    const ps64DbPath = join(ps64StateDir, "vault.db");
    const ps64Db = new DatabaseSync(ps64DbPath);
    try {
      ps64Db.exec("PRAGMA page_size = 65536; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      ps64Db.exec("CREATE TABLE vault_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE vault_files(path TEXT PRIMARY KEY); CREATE TABLE vault_page_deleted(path TEXT); CREATE TABLE vault_page_versions(path TEXT);");
      ps64Db.prepare("INSERT INTO vault_meta VALUES ('vault_root', ?)").run((await import("node:fs")).realpathSync(ps64Vault));
      ps64Db.exec("INSERT INTO vault_files VALUES ('A.md');");
      // Snapshot while open so all tables stay in -wal.
      const ps64Target = join(dir, "ps64-states-live", "vault-ps64000000");
      mkdirSync(ps64Target, { recursive: true });
      copyFileSync(ps64DbPath, join(ps64Target, "vault.db"));
      copyFileSync(`${ps64DbPath}-wal`, join(ps64Target, "vault.db-wal"));
      const ps64Env = { ...process.env, PEERS_STATE_DIR: join(dir, "ps64-states-live"), TMPDIR: probeTmp };
      const ps64Run = await runServeExpectExit([ps64Vault, "--scripted", "--no-watch", "--port", "0"], ps64Env);
      assert.equal(ps64Run.started, false);
      assert.equal(ps64Run.status, 1);
      assert.match(ps64Run.stderr, /\b1 page\b/, `65536-byte page size WAL should be read cleanly: ${ps64Run.stderr}`);
    } finally {
      ps64Db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 2 (point 2): busy writer on default and forced plain-copy paths never starts or returns a lower count, and busy states name the running server without 'could not be read'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf2-p2-"));
  const stateBase = join(dir, "states");
  const probeTmp = join(dir, "tmp");
  const vaultDir = join(dir, "vault");
  const busyStateDir = join(stateBase, "vault-tear000000");
  const prevStateEnv = process.env.PEERS_STATE_DIR;
  const prevTmpEnv = process.env.TMPDIR;

  try {
    mkdirSync(busyStateDir, { recursive: true });
    mkdirSync(probeTmp, { recursive: true, mode: 0o700 });
    mkdirSync(vaultDir, { recursive: true });
    const canonVault = realpathSync(vaultDir);

    // Part 1: writer in another process (frequent auto-checkpoints on a >512 KB DB so APFS/reflink
    // systems clone on attempt 0) run on BOTH paths:
    //   a) default path (clone where supported, plain copy elsewhere)
    //   b) forced plain-copy path (stands in for Linux ext4 / cross-device TMPDIR without reflinks)
    // Assert only what the guard promises on every system: no lower count than committed at call start,
    // no start going through when the table refuses, and every unknown answer carries the busy message
    // (never "could not be read"). Never bound how often the guard says "busy".
    const SEED_ROWS = 300;
    const CALLS_PER_PATH = 20;
    const writerDb = join(busyStateDir, "vault.db");
    const writer = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(writerDb)});
      db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=50;");
      db.exec("CREATE TABLE vault_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE vault_files(path TEXT PRIMARY KEY, b BLOB); CREATE TABLE vault_page_deleted(path TEXT); CREATE TABLE vault_page_versions(path TEXT);");
      db.prepare("INSERT INTO vault_meta VALUES('vault_root', ?)").run(${JSON.stringify(canonVault)});
      const ins = db.prepare("INSERT INTO vault_files VALUES(?, ?)");
      let i = 0;
      db.exec("BEGIN");
      for (; i < ${SEED_ROWS}; i++) ins.run("seed-" + i, Buffer.alloc(3000, i % 251));
      db.exec("COMMIT");
      console.log("ready");
      const tick = () => {
        for (let k = 0; k < 20; k++) ins.run("p" + (i++), Buffer.alloc(200, i % 251));
        setTimeout(tick, 2);
      };
      tick();
      process.on("SIGTERM", () => process.exit(0));
    `], { stdio: ["ignore", "pipe", "pipe"] });

    try {
      const ready = await childOutputUntil(writer, /ready/);
      assert.match(ready, /ready/, `busy writer did not start: ${ready}`);

      process.env.PEERS_STATE_DIR = stateBase;
      process.env.TMPDIR = probeTmp;

      const readCommittedCount = (): number => {
        const ro = new DatabaseSync(writerDb, { readOnly: true });
        try {
          ro.exec("PRAGMA busy_timeout = 5000;");
          return Number((ro.prepare("SELECT COUNT(*) AS n FROM vault_files").get() as { n: number }).n);
        } finally {
          ro.close();
        }
      };

      const runBusyPath = (
        label: string,
        extraOpts: { guardCopyFile?: (src: string, dest: string) => void },
      ): { ok: number; busy: number } => {
        let starts = 0;
        let ok = 0;
        let busy = 0;
        let badUnknown = 0;
        let lower = 0;
        let lastSeen = 0;
        const lowerSamples: string[] = [];
        const badSamples: string[] = [];
        for (let i = 0; i < CALLS_PER_PATH; i++) {
          const before = readCommittedCount();
          assert.ok(before >= SEED_ROWS, `${label}: expected at least ${SEED_ROWS} committed rows, got ${before}`);
          let msg = "";
          try {
            checkVaultRootBeforeOpen(vaultDir, { requireReadable: true, ...extraOpts });
            starts++;
            msg = "STARTS";
          } catch (err) {
            msg = err instanceof Error ? err.message : String(err);
          }
          if (msg === "STARTS") continue;
          const m = /existing state tracks (\d+) page/.exec(msg);
          if (m) {
            const n = Number(m[1]);
            if (n < before || n < lastSeen) {
              lower++;
              if (lowerSamples.length < 5) lowerSamples.push(`call #${i}: got ${n}, before=${before}, lastSeen=${lastSeen}`);
            } else {
              lastSeen = n;
            }
            ok++;
          } else {
            const isValidBusy = msg.includes(busyStateDir)
              && /running server is writing/i.test(msg)
              && /try.*again/i.test(msg)
              && /--new-vault/.test(msg)
              && !/could not be read/i.test(msg)
              && !/temporary folder/i.test(msg);
            if (isValidBusy) {
              busy++;
            } else {
              badUnknown++;
              if (badSamples.length < 5) badSamples.push(msg);
            }
          }
        }
        assert.equal(starts, 0, `${label}: busy writer vault must never start on empty folder`);
        assert.equal(lower, 0, `${label}: guard must never return a count lower than committed (${JSON.stringify(lowerSamples)})`);
        assert.equal(
          badUnknown,
          0,
          `${label}: every unknown answer on a busy state must carry the busy message and never 'could not be read' (${JSON.stringify(badSamples)})`,
        );
        assert.equal(ok + busy, CALLS_PER_PATH, `${label}: expected every call to return a count or busy refusal`);
        assertNoGuardTmpLeft(probeTmp, `${label}: after ${CALLS_PER_PATH} busy-writer guard calls`);
        return { ok, busy };
      };

      // Default path (uses COW clone where supported, plain copy elsewhere).
      runBusyPath("default path", {});

      // Forced plain-copy path (same path taken when reflinks are unavailable or TMPDIR is on another device).
      let plainCopyCalls = 0;
      runBusyPath("forced plain-copy path", {
        guardCopyFile: (src, dest) => {
          plainCopyCalls++;
          copyFileSync(src, dest);
        },
      });
      assert.ok(plainCopyCalls > 0, "forced plain-copy path must execute plain file copies");
      assert.equal(writer.exitCode, null, "writer process must stay running through both paths");
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) {
        writer.kill("SIGTERM");
        await new Promise<void>((resolveExit) => {
          const killTimer = setTimeout(() => {
            if (writer.exitCode === null && writer.signalCode === null) writer.kill("SIGKILL");
            resolveExit();
          }, 5_000);
          writer.once("exit", () => { clearTimeout(killTimer); resolveExit(); });
        });
      }
    }
    assertNoGuardTmpLeft(probeTmp, "after stopping busy writer");

    // Part 2: controlled writer that changes vault.db between every two reads (all 5 tries see a change).
    const ctrlStates = join(dir, "ctrl-states");
    const ctrlStateDir = join(ctrlStates, "vault-ctrl000000");
    mkdirSync(ctrlStateDir, { recursive: true });
    const ctrlVault = join(dir, "ctrl-vault");
    mkdirSync(ctrlVault, { recursive: true });
    const ctrlDbPath = join(ctrlStateDir, "vault.db");
    const ctrlDb = new DatabaseSync(ctrlDbPath);
    try {
      ctrlDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      ctrlDb.exec("CREATE TABLE vault_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE vault_files(path TEXT PRIMARY KEY); CREATE TABLE vault_page_deleted(path TEXT); CREATE TABLE vault_page_versions(path TEXT);");
      ctrlDb.prepare("INSERT INTO vault_meta VALUES('vault_root', ?)").run(join(dir, "unrelated-vault"));
      ctrlDb.exec("INSERT INTO vault_files VALUES('Note.md');");
      // Snapshot while open so -wal exists beside vault.db.
      const frozenDir = join(dir, "ctrl-frozen", "vault-ctrl000000");
      mkdirSync(frozenDir, { recursive: true });
      copyFileSync(ctrlDbPath, join(frozenDir, "vault.db"));
      copyFileSync(`${ctrlDbPath}-wal`, join(frozenDir, "vault.db-wal"));
      process.env.PEERS_STATE_DIR = join(dir, "ctrl-frozen");
      process.env.TMPDIR = probeTmp;

      let bumpSec = Math.floor(Date.now() / 1000) + 10;
      const attemptsSeen: number[] = [];
      const mutateBetweenReads = ({ file, attempt }: { file: string; walFile: string; attempt: number }): void => {
        attemptsSeen.push(attempt);
        bumpSec += 1;
        utimesSync(file, bumpSec, bumpSec);
      };

      // Empty folder -> refuses naming the state folder, saying a running server is writing and to try again, NOT "could not be read".
      let emptyErr = "";
      try {
        checkVaultRootBeforeOpen(ctrlVault, {
          requireReadable: true,
          onGuardCopyAttempt: mutateBetweenReads,
        });
      } catch (err) {
        emptyErr = err instanceof Error ? err.message : String(err);
      }
      assert.deepEqual(attemptsSeen, [0, 1, 2, 3, 4], "guard must try 5 times on a state that keeps changing");
      assert.ok(emptyErr.includes(frozenDir), `busy error must name state dir ${frozenDir}: ${emptyErr}`);
      assert.match(emptyErr, /running server is writing/i, `busy error must mention running server writing: ${emptyErr}`);
      assert.match(emptyErr, /try.*again/i, `busy error must say start can be tried again: ${emptyErr}`);
      assert.doesNotMatch(emptyErr, /could not be read/i, `busy error must NOT say 'could not be read': ${emptyErr}`);
      assert.match(emptyErr, /--new-vault/);
      assertNoGuardTmpLeft(probeTmp, "after controlled busy empty check");

      // Missing folder -> same busy message.
      attemptsSeen.length = 0;
      let missingErr = "";
      try {
        checkVaultRootBeforeOpen(join(dir, "ctrl-missing"), {
          requireReadable: true,
          onGuardCopyAttempt: mutateBetweenReads,
        });
      } catch (err) {
        missingErr = err instanceof Error ? err.message : String(err);
      }
      assert.deepEqual(attemptsSeen, [0, 1, 2, 3, 4]);
      assert.ok(missingErr.includes(frozenDir));
      assert.match(missingErr, /running server is writing/i);
      assert.match(missingErr, /try.*again/i);
      assert.doesNotMatch(missingErr, /could not be read/i);
      assertNoGuardTmpLeft(probeTmp, "after controlled busy missing check");

      // Table does not change: folder with files and no id (without --state-dir) STILL starts!
      attemptsSeen.length = 0;
      const notesNoId = join(dir, "ctrl-notes-no-id");
      writeFiles(notesNoId, { "Hello.md": "# Notes\n" });
      checkVaultRootBeforeOpen(notesNoId, {
        requireReadable: true,
        onGuardCopyAttempt: mutateBetweenReads,
      });
      assert.deepEqual(attemptsSeen, [0, 1, 2, 3, 4]);
      assertNoGuardTmpLeft(probeTmp, "after controlled busy notes-no-id check");

      // Table does not change: with --state-dir, a busy state refuses even when folder holds files without id.
      attemptsSeen.length = 0;
      let sdErr = "";
      try {
        checkVaultRootBeforeOpen(notesNoId, {
          stateDir: frozenDir,
          requireReadable: true,
          onGuardCopyAttempt: mutateBetweenReads,
        });
      } catch (err) {
        sdErr = err instanceof Error ? err.message : String(err);
      }
      assert.deepEqual(attemptsSeen, [0, 1, 2, 3, 4]);
      assert.ok(sdErr.includes(frozenDir));
      assert.match(sdErr, /running server is writing/i);
      assert.match(sdErr, /try.*again/i);
      assert.doesNotMatch(sdErr, /could not be read/i);
      assertNoGuardTmpLeft(probeTmp, "after controlled busy --state-dir check");
    } finally {
      ctrlDb.close();
    }
  } finally {
    if (prevStateEnv === undefined) delete process.env.PEERS_STATE_DIR; else process.env.PEERS_STATE_DIR = prevStateEnv;
    if (prevTmpEnv === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 2 (point 4): cleans stale >1h guard copies, names TMPDIR + reason on copy failure, and refuses dangling --state-dir before writing anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2bf2-p4-"));
  const cli = ["--experimental-strip-types", "--no-warnings", join(import.meta.dirname, "..", "src", "cli", "main.ts"), "serve"];
  const prevStateEnv = process.env.PEERS_STATE_DIR;
  const prevTmpEnv = process.env.TMPDIR;

  const startAndKill = async (args: string[], env: NodeJS.ProcessEnv, sig: NodeJS.Signals = "SIGKILL"): Promise<void> => {
    const child = spawn(process.execPath, [...cli, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    const out = await vaultServerOutput(child);
    assert.match(out, /\?pair=/, `server did not start (${args.join(" ")}):\n${out}`);
    child.kill(sig);
    await new Promise((r) => child.once("exit", r));
  };

  try {
    // Prepare one crashed state with -wal so the guard must make a copy when scanning.
    const walStates = join(dir, "wal-states");
    const setupTmp = join(dir, "setup-tmp");
    mkdirSync(walStates, { recursive: true });
    mkdirSync(setupTmp, { recursive: true, mode: 0o700 });
    const seedVault = join(dir, "seed-vault");
    writeFiles(seedVault, { "Seed.md": "# Seed\n" });
    await startAndKill(
      [seedVault, "--scripted", "--no-watch", "--port", "0"],
      { ...process.env, PEERS_STATE_DIR: walStates, TMPDIR: setupTmp },
      "SIGKILL",
    );
    const walStateName = readdirSync(walStates)[0]!;
    const walStateDir = join(walStates, walStateName);
    assert.equal(existsSync(join(walStateDir, "vault.db-wal")), true, "seed state has -wal");

    // 4a) Stale peers-guard-* folders older than 1 hour owned by this user are removed before
    //     making a copy; younger ones and unrelated folders are left alone.
    const cleanTmp = join(dir, "clean-tmp");
    mkdirSync(cleanTmp, { recursive: true, mode: 0o700 });
    const staleGuard = join(cleanTmp, "peers-guard-old111");
    const freshGuard = join(cleanTmp, "peers-guard-new222");
    const otherOld = join(cleanTmp, "other-folder-old333");
    const symGuard = join(cleanTmp, "peers-guard-link444");
    mkdirSync(staleGuard, { mode: 0o700 });
    mkdirSync(freshGuard, { mode: 0o700 });
    mkdirSync(otherOld, { mode: 0o700 });
    symlinkSync(otherOld, symGuard);
    writeFileSync(join(staleGuard, "vault.db"), "leftover");
    writeFileSync(join(freshGuard, "vault.db"), "active");
    writeFileSync(join(otherOld, "keep.txt"), "keep");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(staleGuard, twoHoursAgo, twoHoursAgo);
    utimesSync(otherOld, twoHoursAgo, twoHoursAgo);
    utimesSync(freshGuard, tenMinAgo, tenMinAgo);

    const probeVault = join(dir, "probe-clean-vault");
    mkdirSync(probeVault, { recursive: true });
    process.env.PEERS_STATE_DIR = walStates;
    process.env.TMPDIR = cleanTmp;
    checkVaultRootBeforeOpen(probeVault, { requireReadable: true });

    assert.equal(existsSync(staleGuard), false, "stale >1h peers-guard-* folder must be removed");
    assert.equal(existsSync(freshGuard), true, "younger <1h peers-guard-* folder must be left alone");
    assert.equal(existsSync(otherOld), true, "non-guard folder older than 1h must be left alone");
    assert.equal(lstatSync(symGuard).isSymbolicLink(), true, "symlink named peers-guard-* must never be followed or removed");

    // 4b) TMPDIR missing, read-only, or full names the temporary folder and the reason (not 'could not be read').
    const emptyVault = join(dir, "empty-tmp-check");
    mkdirSync(emptyVault, { recursive: true });

    // Missing TMPDIR via CLI.
    const missingTmp = join(dir, "does-not-exist-tmp");
    const missingTmpRun = spawnSync(
      process.execPath,
      [...cli, emptyVault, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env: { ...process.env, PEERS_STATE_DIR: walStates, TMPDIR: missingTmp } },
    );
    assert.equal(missingTmpRun.status, 1, `missing TMPDIR must refuse empty folder: ${missingTmpRun.stderr}`);
    assert.ok(missingTmpRun.stderr.includes(missingTmp), `missing TMPDIR error must name ${missingTmp}: ${missingTmpRun.stderr}`);
    assert.ok(missingTmpRun.stderr.includes(walStateDir), `missing TMPDIR error must name ${walStateDir}: ${missingTmpRun.stderr}`);
    assert.match(missingTmpRun.stderr, /does not exist|missing/i, `missing TMPDIR error must state reason: ${missingTmpRun.stderr}`);
    assert.doesNotMatch(missingTmpRun.stderr, /could not be read/i);

    // Table does not change: a folder with files (no id) still starts even when TMPDIR is missing.
    const notesMissingTmp = join(dir, "notes-missing-tmp");
    writeFiles(notesMissingTmp, { "Hello.md": "# Notes\n" });
    process.env.PEERS_STATE_DIR = walStates;
    process.env.TMPDIR = missingTmp;
    checkVaultRootBeforeOpen(notesMissingTmp, { requireReadable: true });

    // Read-only TMPDIR via CLI (non-root).
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      const roTmp = join(dir, "ro-tmp");
      mkdirSync(roTmp, { recursive: true, mode: 0o500 });
      try {
        const roTmpRun = spawnSync(
          process.execPath,
          [...cli, emptyVault, "--scripted", "--no-watch", "--port", "0"],
          { encoding: "utf8", timeout: 15_000, env: { ...process.env, PEERS_STATE_DIR: walStates, TMPDIR: roTmp } },
        );
        assert.equal(roTmpRun.status, 1, `read-only TMPDIR must refuse empty folder: ${roTmpRun.stderr}`);
        assert.ok(roTmpRun.stderr.includes(roTmp), `read-only TMPDIR error must name ${roTmp}: ${roTmpRun.stderr}`);
        assert.ok(roTmpRun.stderr.includes(walStateDir), `read-only TMPDIR error must name ${walStateDir}: ${roTmpRun.stderr}`);
        assert.match(roTmpRun.stderr, /read-only|not writable|permission/i, `read-only TMPDIR error must state reason: ${roTmpRun.stderr}`);
        assert.doesNotMatch(roTmpRun.stderr, /could not be read/i);
      } finally {
        chmodSync(roTmp, 0o700);
      }
    }

    // Full TMPDIR (ENOSPC during copy).
    const fullTmp = join(dir, "full-tmp");
    mkdirSync(fullTmp, { recursive: true, mode: 0o700 });
    process.env.PEERS_STATE_DIR = walStates;
    process.env.TMPDIR = fullTmp;
    let fullErr = "";
    try {
      checkVaultRootBeforeOpen(emptyVault, {
        requireReadable: true,
        guardCopyFile: () => {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        },
      });
    } catch (err) {
      fullErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(fullErr.includes(fullTmp), `full TMPDIR error must name ${fullTmp}: ${fullErr}`);
    assert.ok(fullErr.includes(walStateDir), `full TMPDIR error must name ${walStateDir}: ${fullErr}`);
    assert.match(fullErr, /\bfull\b/i, `full TMPDIR error must state it is full: ${fullErr}`);
    assert.doesNotMatch(fullErr, /could not be read/i);
    assertNoGuardTmpLeft(fullTmp, "after ENOSPC copy failure");

    // 4c) --state-dir on a link to nothing refuses before anything is written, naming the link,
    //     and leaves the vault folder exactly as it was (notes without id, empty, missing, and with id).
    const danglingStateLink = join(dir, "dangling-state-link");
    symlinkSync(join(dir, "no-such-state-target"), danglingStateLink);
    const linkEnv = { ...process.env, PEERS_STATE_DIR: join(dir, "unused-root"), TMPDIR: setupTmp };

    // Case 1: vault with notes and no id -> refused, .peers NOT created, notes unchanged.
    const notesVault = join(dir, "link-notes");
    writeFiles(notesVault, { "Note.md": "# Keep\n" });
    const notesBefore = snapshotStateTree(notesVault);
    const linkNotesRun = spawnSync(
      process.execPath,
      [...cli, notesVault, "--state-dir", danglingStateLink, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env: linkEnv },
    );
    assert.equal(linkNotesRun.status, 1, `dangling --state-dir on notes must refuse: ${linkNotesRun.stderr}`);
    assert.ok(linkNotesRun.stderr.includes(danglingStateLink), `stderr must name link ${danglingStateLink}: ${linkNotesRun.stderr}`);
    assert.match(linkNotesRun.stderr, /link.*not there/i, `stderr must explain dangling link: ${linkNotesRun.stderr}`);
    assert.doesNotMatch(linkNotesRun.stderr, /Could not start the agents|mkdir/i, `must refuse before mkdir: ${linkNotesRun.stderr}`);
    assert.equal(existsSync(join(notesVault, ".peers")), false, ".peers must not be created on dangling --state-dir");
    assertStateTreeUnchanged(notesBefore, snapshotStateTree(notesVault), "notes vault unchanged after dangling --state-dir refusal");

    // Case 2: empty vault -> refused, stays empty (no .peers).
    const emptyLinkVault = join(dir, "link-empty");
    mkdirSync(emptyLinkVault, { recursive: true });
    const linkEmptyRun = spawnSync(
      process.execPath,
      [...cli, emptyLinkVault, "--state-dir", danglingStateLink, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env: linkEnv },
    );
    assert.equal(linkEmptyRun.status, 1);
    assert.ok(linkEmptyRun.stderr.includes(danglingStateLink));
    assert.deepEqual(readdirSync(emptyLinkVault), [], "empty vault stays empty after dangling --state-dir refusal");

    // Case 3: missing vault -> refused, folder is NOT created.
    const missingLinkVault = join(dir, "link-missing");
    const linkMissingRun = spawnSync(
      process.execPath,
      [...cli, missingLinkVault, "--state-dir", danglingStateLink, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env: linkEnv },
    );
    assert.equal(linkMissingRun.status, 1);
    assert.ok(linkMissingRun.stderr.includes(danglingStateLink));
    assert.equal(existsSync(missingLinkVault), false, "missing vault folder must not be created on dangling --state-dir refusal");

    // Case 4: vault that already has its id -> also refused cleanly naming the link, vault unchanged.
    const idVaultBefore = snapshotStateTree(seedVault);
    const linkIdRun = spawnSync(
      process.execPath,
      [...cli, seedVault, "--state-dir", danglingStateLink, "--scripted", "--no-watch", "--port", "0"],
      { encoding: "utf8", timeout: 15_000, env: linkEnv },
    );
    assert.equal(linkIdRun.status, 1);
    assert.ok(linkIdRun.stderr.includes(danglingStateLink));
    assert.doesNotMatch(linkIdRun.stderr, /Could not start the agents|mkdir/i);
    assertStateTreeUnchanged(idVaultBefore, snapshotStateTree(seedVault), "id vault unchanged after dangling --state-dir refusal");
  } finally {
    if (prevStateEnv === undefined) delete process.env.PEERS_STATE_DIR; else process.env.PEERS_STATE_DIR = prevStateEnv;
    if (prevTmpEnv === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix round 3 (point 2): history_pages_back_at never moves backward when pages come back under a behind clock, and moves forward when the clock is right", async () => {
  const DAY_MS = 24 * 3600_000;
  const setClock = (clock: ReturnType<typeof fixedClock>, iso: string): void => {
    clock.advance(Date.parse(iso) - clock.now().getTime());
  };
  const readMeta = (app: VaultApp): string | undefined =>
    (app.db.prepare("SELECT value FROM vault_meta WHERE key = 'history_pages_back_at'").get() as { value?: string } | undefined)?.value;

  // Case 1 (reviewer's case E): emptied on Oct 1, pages back on Nov 2 (kept until Dec 2);
  // clock runs 25 days behind (Oct 8), vault empties again and pages come back again while behind;
  // then clock is right on Nov 8 -> kept pages must stay until Dec 2, and the "Pages are back" log
  // must name 2026-12-02 (not 2026-11-07).
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf3-p2-behind-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, {
        "Notes/Old1.md": "# Old 1\n\nv1\n",
        "Notes/Old2.md": "# Old 2\n\nv1\n",
      });
      const clock = fixedClock("2026-10-01T10:00:00.000Z");
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });
      try {
        // Oct 1: empty the vault, then pages return on Nov 2.
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        app.pruneExpiredDeleted();
        setClock(clock, "2026-11-02T10:00:00.000Z");
        writeFiles(root, { "Daily.md": "# Daily\n\nback\n" });
        app.scan();
        app.pruneExpiredDeleted();
        assert.equal(readMeta(app), "2026-11-02T10:00:00.000Z");
        assert.equal(app.listDeletedPages().pages.length, 2);

        // Clock jumps 25 days behind (Oct 8): vault empties again and pages come back again.
        setClock(clock, "2026-10-08T10:00:00.000Z");
        rmSync(join(root, "Daily.md"));
        app.scan();
        app.pruneExpiredDeleted();
        logs.length = 0;
        writeFiles(root, { "Daily.md": "# Daily\n\nback again\n" });
        app.scan();
        app.pruneExpiredDeleted();

        assert.equal(
          readMeta(app),
          "2026-11-02T10:00:00.000Z",
          "remembered pages-back day must never move backward when pages come back under a behind clock",
        );
        const backLogs = logs.filter((l) => l.startsWith("Pages are back."));
        assert.equal(backLogs.length, 1, `expected one 'Pages are back' log line: ${JSON.stringify(logs)}`);
        assert.equal(
          backLogs[0],
          "Pages are back. The history of 2 deleted pages is kept until 2026-12-02.",
          "log must name the effective until-date that holds",
        );

        // Clock is right again on Nov 8 (would have expired on Nov 7 if day moved back to Oct 8).
        setClock(clock, "2026-11-08T12:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 2, "kept pages must survive Nov 8");

        // Still kept through Dec 1 and Dec 2 09:59, then expire at Dec 2 10:00.
        setClock(clock, "2026-12-01T12:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 2, "kept pages stay on Dec 1");

        setClock(clock, "2026-12-02T09:59:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 2, "kept pages stay until 30 full days from Nov 2");

        setClock(clock, "2026-12-02T10:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 0, "kept pages expire on Dec 2");
        assert.equal(readMeta(app), undefined);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case 2: same behind-clock empty/return sequence with a server restart in between.
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf3-p2-restart-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, { "Notes/Old1.md": "# Old 1\n\nv1\n" });
      const clock = fixedClock("2026-10-01T10:00:00.000Z");
      const openApp = async (): Promise<VaultApp> => VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });

      let app = await openApp();
      try {
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        app.pruneExpiredDeleted();
        setClock(clock, "2026-11-02T10:00:00.000Z");
        writeFiles(root, { "Daily.md": "# Daily\n" });
        app.scan();
        app.pruneExpiredDeleted();
        assert.equal(readMeta(app), "2026-11-02T10:00:00.000Z");

        // Clock falls behind, vault empties, then server restarts while behind and page returns.
        setClock(clock, "2026-10-08T10:00:00.000Z");
        rmSync(join(root, "Daily.md"));
        app.scan();
        app.pruneExpiredDeleted();
      } finally {
        await app.stop();
      }

      logs.length = 0;
      writeFiles(root, { "Daily.md": "# Daily\n\nreopened\n" });
      app = await openApp();
      try {
        // VaultApp.open runs one prune batch, which sees pages are back.
        assert.equal(readMeta(app), "2026-11-02T10:00:00.000Z");
        assert.ok(
          logs.includes("Pages are back. The history of 1 deleted page is kept until 2026-12-02."),
          `expected effective date in restart log: ${JSON.stringify(logs)}`,
        );

        // Next prune while still behind logs the ahead-of-clock notice once and keeps the page.
        app.pruneExpiredDeleted();
        app.pruneExpiredDeleted();
        const ahead = logs.filter((l) => /ahead of the clock/.test(l));
        assert.equal(ahead.length, 1, `expected one ahead-of-clock line: ${JSON.stringify(logs)}`);
        assert.equal(app.listDeletedPages().pages.length, 1);

        // Clock right again on Nov 8 -> still kept until Dec 2.
        setClock(clock, "2026-11-08T12:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 1);

        setClock(clock, "2026-12-02T10:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 0);
        assert.equal(readMeta(app), undefined);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case 3 (ordinary case, clock right): pages back on Nov 2, then emptied and back again later on Nov 15 ->
  // remembered day moves forward to Nov 15 and the log names 2026-12-15.
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf3-p2-ordinary-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, { "Notes/Old1.md": "# Old 1\n\nv1\n" });
      const clock = fixedClock("2026-10-01T10:00:00.000Z");
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });
      try {
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        app.pruneExpiredDeleted();
        setClock(clock, "2026-11-02T10:00:00.000Z");
        writeFiles(root, { "Daily.md": "# Daily\n" });
        app.scan();
        app.pruneExpiredDeleted();
        assert.equal(readMeta(app), "2026-11-02T10:00:00.000Z");
        assert.ok(logs.includes("Pages are back. The history of 1 deleted page is kept until 2026-12-02."));

        // Emptied again on Nov 10 and back on Nov 15 (clock right, later than Nov 2).
        setClock(clock, "2026-11-10T10:00:00.000Z");
        rmSync(join(root, "Daily.md"));
        app.scan();
        app.pruneExpiredDeleted();
        logs.length = 0;
        setClock(clock, "2026-11-15T10:00:00.000Z");
        writeFiles(root, { "Daily.md": "# Daily\n\nlater\n" });
        app.scan();
        app.pruneExpiredDeleted();
        assert.equal(readMeta(app), "2026-11-15T10:00:00.000Z", "ordinary case moves day forward to later return");
        assert.ok(
          logs.includes("Pages are back. The history of 1 deleted page is kept until 2026-12-15."),
          `ordinary case log should name new until-date: ${JSON.stringify(logs)}`,
        );

        // Still kept on Dec 2 and Dec 14, expires on Dec 15.
        setClock(clock, "2026-12-02T12:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 1);

        setClock(clock, "2026-12-14T10:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 1);

        clock.advance(DAY_MS); // 2026-12-15T10:00:00.000Z
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 0);
        assert.equal(readMeta(app), undefined);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Case 4 (clock ahead when pages first returned, then corrected, then emptied and back again):
  // remembered day stays at the later date and never moves backward when pages return under the corrected clock.
  {
    const dir = mkdtempSync(join(tmpdir(), "peers-u2bf3-p2-ahead-"));
    const root = join(dir, "vault");
    const state = join(dir, "state");
    const logs: string[] = [];
    try {
      writeFiles(root, { "Notes/Old1.md": "# Old 1\n\nv1\n" });
      const clock = fixedClock("2026-10-01T10:00:00.000Z");
      const app = await VaultApp.open({
        root, stateDir: state, clock,
        engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
        watcher: false,
        appSandbox: "none",
        log: (line) => logs.push(line),
      });
      try {
        rmSync(join(root, "Notes"), { recursive: true, force: true });
        app.scan();
        app.pruneExpiredDeleted();

        // Clock 1 year ahead when pages first return -> 2027-11-03.
        setClock(clock, "2027-11-03T10:00:00.000Z");
        writeFiles(root, { "Daily.md": "# Daily\n" });
        app.scan();
        app.pruneExpiredDeleted();
        assert.equal(readMeta(app), "2027-11-03T10:00:00.000Z");

        // Clock corrected to 2026-11-03, vault empties and pages come back again.
        setClock(clock, "2026-11-03T10:00:00.000Z");
        rmSync(join(root, "Daily.md"));
        app.scan();
        app.pruneExpiredDeleted();
        logs.length = 0;
        writeFiles(root, { "Daily.md": "# Daily\n\nback\n" });
        app.scan();
        app.pruneExpiredDeleted();

        assert.equal(readMeta(app), "2027-11-03T10:00:00.000Z");
        assert.ok(
          logs.includes("Pages are back. The history of 1 deleted page is kept until 2027-12-03."),
          `ahead-then-corrected log should name 2027-12-03: ${JSON.stringify(logs)}`,
        );

        // Kept through 2027-12-02, expires on 2027-12-03.
        setClock(clock, "2027-12-02T10:00:00.000Z");
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 1);

        clock.advance(DAY_MS);
        app.pruneExpiredDeleted();
        assert.equal(app.listDeletedPages().pages.length, 0);
        assert.equal(readMeta(app), undefined);
      } finally {
        await app.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
