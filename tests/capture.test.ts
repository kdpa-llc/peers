/** Direct vault capture. See contracts #1, #11 and #17. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, statSync, chmodSync, existsSync, linkSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { VaultApp } from "../src/vault/app.ts";
import { Captures, type CaptureDraft } from "../src/vault/capture.ts";
import { BASE_FILES, makeVault } from "./helpers.ts";

const original = "#+TITLE: Thoughts\r\n#+TODO: INBOX | FINISHED\r\n* Garden\r\n:PROPERTIES:\r\n:ID: 1\r\n:END:\r\nMy text.  ";
const items = ["Call the tiler", "Medir a janela 🪟", "Order paint samples"];
const thought = { kind: "append", path: "Inbox.org", title: "Paint samples", text: "A line\nand a second.  " } as const;
const markdown = "Projects/Alpha/Plan.md";
async function fixture(t: TestContext) {
  const fx = await makeVault({ files: { ...BASE_FILES, "Inbox.org": original, "Notes.md": "First paragraph." } });
  t.after(() => fx.close());
  const { app } = fx;
  const user = app.getUser(app.primaryOwnerId)!;
  const api = app.captures;
  const request = (draft: CaptureDraft) => ({ draft, id: randomUUID(), version: api.preview(draft, user).version });
  return { ...fx, api, user, request, read: (path: string) => readFileSync(join(fx.root, path), "utf8") };
}

test("#17: preview, exclusive Markdown creation, capture identity and no agent dispatch", async (t) => {
  const { app, api, user, request, root, read } = await fixture(t);
  const draft = { kind: "create", path: "Inbox/美しい.md", text: "  • Sample text 😊\n" } as const;
  const req = request(draft);
  assert.ok(!existsSync(join(root, draft.path)));
  const count = () => app.db.prepare("SELECT count(*) AS n FROM vault_threads").get()!.n;
  const was = count();
  const first = api.commit(req, user);
  assert.equal(read(draft.path), draft.text);
  assert.equal(statSync(join(root, draft.path)).mode & 0o777, 0o644 & ~process.umask());
  assert.equal(app.files.row(draft.path)!.hash, first.hash);
  assert.deepEqual(api.commit(req, user), first);
  assert.equal(first.can_undo, false);
  assert.throws(() => api.undo({ id: first.id }, user), /Undo/);
  assert.throws(() => api.preview(draft, user), /in use/);
  assert.throws(() => api.commit({ ...req, draft: { ...draft, text: "Edited" } }, user), /another request/);
  assert.equal(count(), was);
  const other = request({ ...draft, path: "New.md" });
  writeFileSync(join(root, "New.md"), "Other person");
  assert.throws(() => api.commit(other, user), /in use/);
  assert.equal(read("New.md"), "Other person");
});

test("#17: Org appends preserve drawers, CRLF and final spaces, inverse and replay are guarded", async (t) => {
  const { app, api, user, request, read } = await fixture(t);
  app.updateLayout({ ...app.layout, inbox: thought.path });
  assert.equal(api.targets().inbox, thought.path);
  const req = request(thought);
  const preview = api.preview(thought, user);
  assert.deepEqual(preview.lines, [9]);
  const saved = api.commit(req, user);
  assert.equal(read(thought.path), original + "\r\n\r\n* Paint samples\r\nA line\r\nand a second.  \r\n");
  assert.equal(saved.can_undo, true);
  assert.ok(!app.tasks().tasks.some((a) => a.title === thought.title));
  const undo = api.undo({ id: saved.id }, user);
  assert.equal(undo.undone, true);
  assert.deepEqual(api.undo({ id: saved.id }, user), undo);
  assert.deepEqual(api.commit(req, user), undo);
  assert.equal(read(thought.path), original);
  assert.equal(api.status(saved.id, user).state, "undone");
  for (const title of ["TODO skip", "INBOX custom", "FINISHED task"]) {
    assert.throws(() => request({ ...thought, title }), /plain heading/);
  }
  api.commit(request({ ...thought, path: "Notes.md" }), user);
  assert.equal(read("Notes.md"), "First paragraph.\n\n## Paint samples\nA line\nand a second.  \n");
});

test("#17: one checked write produces three distinct tasks in each format and survives reopening", async (t) => {
  const { app, api, user, request, read, root, state } = await fixture(t);
  const n = app.tasks().total;
  const reqs = [markdown, thought.path].map((path) => request({ kind: "tasks", path, items }));
  for (const req of reqs) {
    const old = read(req.draft.path);
    const receipt = api.commit(req, user);
    assert.equal(receipt.count, 3);
    assert.ok(read(receipt.path).startsWith(old));
    assert.equal(api.commit(req, user).hash, receipt.hash);
    const tasks = app.tasks().tasks.filter((a) => a.path === receipt.path && receipt.lines.includes(a.line));
    assert.deepEqual(tasks.map((a) => a.title), items);
    assert.deepEqual(tasks.map((a) => a.line), receipt.lines);
  }
  assert.equal(app.tasks().total, n + 6);
  const reopened = await VaultApp.open({ root, stateDir: state, engine: "demo", watcher: false });
  try {
    for (const req of reqs) assert.equal(reopened.captures.commit(req, user).count, 3);
    assert.equal(reopened.tasks().total, n + 6);
  } finally { await reopened.stop(); }
});

test("#17: invalid middle lines, bad destination, and unfinished code blocks fail as a whole", async (t) => {
  const { api, user, request, root, read } = await fixture(t);
  const draft = { kind: "tasks", path: markdown, items } as const;
  for (const bad of ["", " ", "hello\nthere", "a\0b", "x".repeat(501), null, 3]) {
    assert.throws(() => api.preview({ ...draft, items: ["Valid", bad, "Last"] }, user), /Task 2/);
  }
  assert.equal(read(markdown), BASE_FILES[markdown]);
  assert.throws(() => api.preview({ ...draft, text: "another" }, user));
  assert.throws(() => api.preview({ ...draft, items: Array(101).fill("a") }, user));
  assert.throws(() => api.preview({ ...thought, text: "\uD800" }, user));
  assert.throws(() => request({ ...thought, path: "not-found.md" }), /no longer/);
  writeFileSync(join(root, markdown), "~~~js\nexample");
  assert.throws(() => request(draft), /open task/);
});

test("#17: another editor before commit, before publication or before Undo never loses its text", async (t) => {
  const { app, api, user, request, root, read } = await fixture(t);
  const a = request(thought);
  const file = join(root, thought.path);
  appendFileSync(file, "①");
  assert.throws(() => api.commit(a, user), /changed/);
  const b = request(thought);
  const concurrent = new Captures({
    db: app.db, vault: app.vault, layout: () => app.layout, now: () => "test",
    isDeleted: () => false, before: () => appendFileSync(file, "②"),
    after: () => assert.fail("must not publish stale text"),
  });
  assert.throws(() => concurrent.commit(b, user), /changed/);
  assert.equal(read(thought.path), original + "①②");
  const c = request(thought);
  renameSync(file, file + ".old");
  writeFileSync(file, original + "①②");
  assert.throws(() => api.commit(c, user), /changed/);
  const d = request(thought);
  api.commit(d, user);
  appendFileSync(file, "③");
  assert.equal(api.commit(d, user).can_undo, false);
  assert.throws(() => api.undo({ id: d.id }, user), /Undo/);
  assert.equal(read(thought.path).split("* Paint samples").length, 2);
  assert.ok(read(thought.path).endsWith("③"));
});

test("#1 #11 #17: recheck path and actor, skip aliases and protected files in the picker", async (t) => {
  const { api, app, user, request, root } = await fixture(t);
  const id = api.commit(request(thought), user).id;
  const other = app.createUser("Jo", "member");
  assert.equal(api.status(id, other).state, "missing");
  assert.throws(() => api.undo({ id }, other), /does not exist/);
  const req = request(thought);
  app.updateLayout({ ...app.layout, readonly: ["Inbox.org"], hidden: ["Projects/Alpha"], rules: ["Notes.md"] });
  assert.throws(() => api.commit(req, user), /unavailable/);
  assert.throws(() => api.status(id, user), /unavailable/);
  symlinkSync(join(root, "Projects/Alpha"), join(root, "Link"));
  linkSync(join(root, "Welcome.md"), join(root, "Alias.md"));
  chmodSync(join(root, "Inbox/Clip.md"), 0o444);
  for (const path of [".peers/layout.json", "Notes.md", "Link/Plan.md", "../X.org", "/X.org", "Alias.md", markdown, thought.path, "Inbox/Clip.md"]) {
    assert.throws(() => request({ ...thought, path }), path);
    assert.ok(!api.targets().pages.includes(path));
  }
});

test("#17: failure after publish reconciles by staged identity, ambiguous status never repeats the write", async (t) => {
  const { app, api, user, request, read, root } = await fixture(t);
  const crash = new Captures({
    db: app.db, vault: app.vault, layout: () => app.layout, now: () => "test", isDeleted: () => false,
    before() {}, after() { throw new Error("interrupted"); },
  });
  const req = request(thought);
  assert.throws(() => crash.commit(req, user), /interrupted/);
  assert.equal(api.status(req.id, user).state, "saved");
  assert.equal(api.commit(req, user).count, 1);
  const another = request({ ...thought, title: "Another" });
  assert.throws(() => crash.commit(another, user), /interrupted/);
  appendFileSync(join(root, thought.path), "last edit");
  assert.equal(api.status(another.id, user).state, "unknown");
  assert.throws(() => api.commit(another, user), /uncertain/);
  assert.equal(read(thought.path).split("* Another").length, 2);
  assert.ok(read(thought.path).endsWith("last edit"));
});

test("#17: a killed publisher can resume a pre-rename append or undo, and finish an exclusive link", async (t) => {
  const { api, user, request, root, state, read, app } = await fixture(t);
  // Exit the fixture process after the autocommit journal reservation but before
  // publication. No cleanup handlers run. A second case dies between link and unlink.
  const interrupt = (req: ReturnType<typeof request>, phase: "blank" | "write" | "undo" | "link") => {
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      import { linkSync } from "node:fs";
      import { join } from "node:path";
      import { Vault } from "./src/vault/vault.ts";
      import { Captures } from "./src/vault/capture.ts";
      const { req, root, state, layout, user, phase } = JSON.parse(process.argv[1]);
      const db = new DatabaseSync(join(state, "vault.db"));
      const api = new Captures({ db, vault: new Vault(root), layout: () => layout, isDeleted: () => false,
        now: () => new Date().toISOString(), before() {}, after() {} });
      if (phase === "blank") {
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          const statement = prepare(sql);
          if (sql.startsWith("INSERT OR IGNORE INTO vault_captures")) {
            const run = statement.run.bind(statement);
            statement.run = (...args) => { run(...args); process.exit(38); };
          }
          return statement;
        };
      }
      const exec = db.exec.bind(db);
      db.exec = (sql) => {
        if (sql === "BEGIN IMMEDIATE") {
          const row = db.prepare("SELECT stamp FROM vault_captures WHERE id=?").get(req.id);
          if (phase === "link") linkSync(join(root, JSON.parse(row.stamp).file), join(root, req.draft.path));
          process.exit(38);
        }
        exec(sql);
      };
      if (phase === "undo") api.undo({ id: req.id }, user);
      else api.commit(req, user);
    `, JSON.stringify({ req, root, state, user, layout: app.layout, phase })], { encoding: "utf8", timeout: 15_000 });
    assert.equal(run.status, 38, run.stderr);
  };
  const tmp = () => readdirSync(root).filter((name) => name.endsWith(".peers-tmp"));
  const keep = "." + "c".repeat(32) + ".peers-tmp";
  writeFileSync(join(root, keep), "Unrelated editor");
  const req = request(thought);
  interrupt(req, "blank");
  assert.equal(read(tmp().find((name) => name !== keep)!), "", "the reservation precedes the first note byte");
  assert.equal(api.status(req.id, user).state, "missing");
  assert.deepEqual(tmp(), [keep]);
  interrupt(req, "write");
  assert.equal(tmp().length, 2);
  assert.equal(read(thought.path), original);
  assert.equal(api.status(req.id, user).state, "missing");
  assert.deepEqual(tmp(), [keep]);
  assert.equal(api.commit(req, user).count, 1);
  interrupt(req, "undo");
  assert.equal(api.status(req.id, user).state, "saved");
  assert.equal(api.undo({ id: req.id }, user).undone, true);
  assert.equal(read(thought.path), original);
  const create = request({ kind: "create", path: "New note.md", text: "A single new file." });
  interrupt(create, "link");
  assert.equal(statSync(join(root, create.draft.path)).nlink, 2);
  assert.equal(api.status(create.id, user).state, "saved");
  assert.equal(statSync(join(root, create.draft.path)).nlink, 1);
  assert.equal(api.commit(create, user).count, 1);
  assert.equal(read(create.draft.path), "A single new file.");
  assert.deepEqual(tmp(), [keep]);
  assert.equal(read(keep), "Unrelated editor");

  const uncertain = request(thought);
  interrupt(uncertain, "write");
  const other = tmp().find((name) => name !== keep)!;
  writeFileSync(join(root, other), "Not the staged file.");
  assert.equal(api.status(uncertain.id, user).state, "unknown");
  assert.throws(() => api.commit(uncertain, user), /uncertain/);
  assert.equal(read(other), "Not the staged file.");
  assert.equal(read(thought.path), original);
});

test("#17: replacing or editing the temporary file cannot publish it or remove the replacement", async (t) => {
  const { api, user, app, root, request, read } = await fixture(t);
  const db = app.db;
  const exec = db.exec.bind(db);
  for (const mode of ["replace", "edit"]) {
    const req = request(thought);
    let file = "";
    db.exec = (sql) => {
      if (sql === "BEGIN IMMEDIATE" && !file) {
        const row = db.prepare("SELECT stamp FROM vault_captures WHERE id=?").get(req.id)!;
        file = JSON.parse(String(row.stamp)).file;
        if (mode === "replace") renameSync(join(root, file), join(root, "Staged copy.md"));
        writeFileSync(join(root, file), "Other writer");
      }
      exec(sql);
    };
    try {
      assert.throws(() => api.commit(req, user), /changed/i);
    } finally {
      db.exec = exec;
    }
    assert.ok(file);
    assert.equal(read(file), "Other writer");
    assert.equal(read(thought.path), original);
    assert.equal(api.status(req.id, user).state, "missing");
  }
});
