/** Path policy (CONTRACT_TESTS #1) and PARA detection. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { frontPage } from "../src/vault/layout.ts";
import { checkBotWrite, checkRead, normalize, PolicyError, readVaultFileNoFollow, rootKindOf } from "../src/vault/paths.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, fixedClock, writeFiles } from "./helpers.ts";

test("PARA roots are recognised with numbered variants", () => {
  assert.equal(rootKindOf("Projects"), "projects");
  assert.equal(rootKindOf("1. Projects"), "projects");
  assert.equal(rootKindOf("01-Projects"), "projects");
  assert.equal(rootKindOf("2 Areas"), "areas");
  assert.equal(rootKindOf("4_Archives"), "archive");
  assert.equal(rootKindOf("inbox"), "inbox");
  assert.equal(rootKindOf("Projects old"), undefined);
});

test("normalize rejects traversal, hidden components, control characters and secrets (#1)", () => {
  assert.equal(normalize("/vault/Projects/A/x.md"), "Projects/A/x.md");
  assert.equal(normalize("Projects//A/./x.md"), "Projects/A/x.md");
  for (const bad of ["../x.md", "Projects/../../etc/passwd", "Projects/A/.bot.json", ".peers/vault.json",
    ".git/config", "a/.obsidian/x", "a\u0000b.md", "keys/server.pem", ".env", "a/.env.local", "creds/credentials.json"]) {
    assert.throws(() => normalize(bad), PolicyError, bad);
  }
  assert.throws(() => normalize(""), PolicyError);
  assert.equal(normalize("", { allowRoot: true }), "");
});

test("a symbolic link anywhere in a path is refused, even inside the vault (#1)", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-paths-"));
  mkdirSync(join(root, "Projects", "A"), { recursive: true });
  mkdirSync(join(root, "Areas", "Finances"), { recursive: true });
  writeFileSync(join(root, "Areas", "Finances", "Budget.md"), "x");
  symlinkSync(join(root, "Areas", "Finances"), join(root, "Projects", "A", "alias"));
  symlinkSync(join(root, "Areas", "Finances", "Budget.md"), join(root, "Projects", "A", "budget.md"));
  assert.throws(() => checkRead(root, "Projects/A/alias/Budget.md"), PolicyError);
  assert.throws(() => checkRead(root, "Projects/A/budget.md"), PolicyError);
  assert.equal(checkRead(root, "Areas/Finances/Budget.md"), "Areas/Finances/Budget.md");
  // A path that does not exist yet is fine as long as its existing parents are real folders.
  assert.equal(checkRead(root, "Projects/A/new/page.md"), "Projects/A/new/page.md");
});

test("bots write only text pages", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-paths-"));
  assert.equal(checkBotWrite(root, "A/page.md"), "A/page.md");
  assert.equal(checkBotWrite(root, "A/data.csv"), "A/data.csv");
  for (const bad of ["A/page.html", "A/script.js", "A/image.png", "A/doc.pdf", "A/noext"]) {
    assert.throws(() => checkBotWrite(root, bad), PolicyError, bad);
  }
});

test("a symbolic link that leaves the vault is not served, stored in versions, or indexed (#1)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-symlink-outside-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const outside = join(dir, "outside");
  try {
    mkdirSync(outside, { recursive: true });
    const secretFile = join(outside, "secret.md");
    const secretToken = "OUTSIDE_VAULT_SECRET_CARDAMOM_9042";
    writeFileSync(secretFile, `# Secret Title ${secretToken}\n\nNever read ${secretToken}.\n`);
    const dirToken = "OUTSIDE_DIR_SECRET_SAFFRON_7721";
    writeFileSync(join(outside, "Notes.md"), `# Outside ${dirToken}\n\n${dirToken}\n`);

    writeFiles(root, BASE_FILES);
    symlinkSync(secretFile, join(root, "Inbox/OutsideLink.md"));
    symlinkSync(secretFile, join(root, "Inbox/README.md"));

    // A symlinked README.md is never treated as a folder's front page.
    assert.equal(frontPage(root, "Inbox"), undefined);

    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const watcher = new ManualWatcher();
    const app = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher, appSandbox: "none", log: () => {},
    });
    app.startWatching();
    try {
      // Pre-existing link: refused on read, never tracked, never stored in history or search.
      assert.throws(() => app.readFile("Inbox/OutsideLink.md"), PolicyError);
      assert.throws(() => app.listFileVersions("Inbox/OutsideLink.md"), PolicyError);
      assert.equal(app.files.row("Inbox/OutsideLink.md"), undefined);
      assert.equal(app.history.list("Inbox/OutsideLink.md").length, 0);
      assert.deepEqual(app.search(secretToken), []);

      // Direct watcher or tracker touch on the link still stores nothing.
      watcher.emit("Inbox/OutsideLink.md");
      app.files.touch("Inbox/OutsideLink.md");
      assert.equal(app.files.row("Inbox/OutsideLink.md"), undefined);
      assert.equal(app.history.list("Inbox/OutsideLink.md").length, 0);
      assert.deepEqual(app.search(secretToken), []);

      // Replacing a previously tracked file with a symlink to an outside file:
      // neither watcher nor scan reads, stores, or indexes the outside text.
      const plan = "Projects/Alpha/Plan.md";
      rmSync(join(root, plan));
      symlinkSync(secretFile, join(root, plan));
      assert.throws(() => app.readFile(plan), PolicyError);
      watcher.emit(plan);
      app.scan();
      assert.equal(app.files.row(plan), undefined);
      assert.deepEqual(app.search(secretToken), []);

      // Replacing a tracked folder with a symlink to an outside directory:
      // scan never reads, stores, or indexes files inside the outside folder.
      const betaDir = join(root, "Projects/Beta");
      rmSync(betaDir, { recursive: true, force: true });
      symlinkSync(outside, betaDir);
      app.scan();
      assert.equal(app.files.row("Projects/Beta/Notes.md"), undefined);
      assert.deepEqual(app.search(dirToken), []);

      // Verify no blob in history/ or seen/ contains either outside secret.
      for (const sub of ["history", "seen"]) {
        const subDir = join(state, sub);
        for (const f of readdirSync(subDir)) {
          const text = readFileSync(join(subDir, f), "utf8");
          assert.equal(text.includes(secretToken), false, `${sub}/${f} must not contain outside file text`);
          assert.equal(text.includes(dirToken), false, `${sub}/${f} must not contain outside dir text`);
        }
      }
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2 fix 5: readVaultFileNoFollow with trustAncestors refuses a symlink leaf via O_NOFOLLOW (#1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-nofollow-"));
  const root = join(dir, "vault");
  const outside = join(dir, "outside");
  try {
    mkdirSync(join(root, "Notes"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const secretFile = join(outside, "secret.md");
    writeFileSync(secretFile, "# Outside Secret\n\nTOP_SECRET_NOFOLLOW_GUARD\n");
    symlinkSync(secretFile, join(root, "Notes", "Swap.md"));

    // With trustAncestors: true (as FileTracker.scan() uses after readdirSync), assertNoSymlink
    // is skipped; only O_NOFOLLOW in openSync stops it from reading the outside file.
    assert.throws(
      () => readVaultFileNoFollow(root, "Notes/Swap.md", { trustAncestors: true }),
      PolicyError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
