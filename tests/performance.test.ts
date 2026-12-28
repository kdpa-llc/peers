/** Correctness & cache-invalidation tests for backend performance optimizations. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { CitationIndex } from "../src/vault/citations.ts";
import { frontPage, frontPageFromNames, within } from "../src/vault/layout.ts";
import { VaultServer } from "../src/vault/server.ts";
import { TaskIndex } from "../src/vault/tasks.ts";
import { countTasksByAgent, matchesTaskAgent, taskAgentFilterOptions, taskDateMeta } from "../web/lib/tasks.ts";
import type { TaskView } from "../web/types.ts";
import { BASE_FILES, botFor, makeVault } from "./helpers.ts";

test("within() prefix-regex cache handles exact, nested, glob, regex-special chars, and non-prefix siblings", () => {
  assert.equal(within("Archive", ["Archive"]), true);
  assert.equal(within("Archive/Old.md", ["Archive"]), true);
  assert.equal(within("Archive 2/Old.md", ["Archive"]), false);
  assert.equal(within("Projects/A+B (1)/Notes.md", ["Projects/A+B (1)"]), true);
  assert.equal(within("Projects/A+B (1)x/Notes.md", ["Projects/A+B (1)"]), false);
  assert.equal(within("Projects/Alpha/file.md", ["Projects/*/file.md"]), true);
  assert.equal(within("Projects/Alpha/sub/file.md", ["Projects/*/file.md"]), false);
  assert.equal(within("Projects/Alpha/sub/file.md", ["Projects/**/file.md"]), true);
  assert.equal(within("Projects/Alpha/a.md", ["Projects/Alpha/?.md"]), true);
  assert.equal(within("Projects/Alpha/ab.md", ["Projects/Alpha/?.md"]), false);
});

test("TaskIndex pre-filter and snapshot cache preserve duplicate_title and invalidate on edits and owner changes", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Projects/Alpha/NoTasks.md": "# Just prose\n\n- [x] Done item\n",
      "Projects/Alpha/CustomOrg.org": "#+TITLE: Custom\n\n* Plain heading\nNo tasks here yet.\n",
    },
  });
  try {
    let ownerVer = 1;
    let ownerName = "Alpha";
    const idx = new TaskIndex({
      root: fx.root,
      listFiles: () => fx.app.vault.files({ fileFilter: (n) => /\.(md|markdown|org)$/i.test(n) }),
      skip: () => false,
      ownerOf: () => ({ id: "alpha", name: ownerName }),
      ownerVersion: () => ownerVer,
    });

    const r1 = idx.openWithMeta();
    assert.equal(r1.tasks.some((t) => t.path === "Projects/Alpha/NoTasks.md"), false);
    assert.equal(r1.tasks.some((t) => t.path === "Projects/Alpha/CustomOrg.org"), false);

    // Warm snapshot cache hit returns equivalent data.
    const r2 = idx.openWithMeta();
    assert.deepEqual(r2, r1);

    // Owner version bump invalidates snapshot even with zero file edits.
    ownerName = "Alpha Renamed";
    ownerVer = 2;
    const r3 = idx.openWithMeta();
    assert.ok(r3.tasks.length > 0);
    assert.ok(r3.tasks.every((t) => t.bot === "Alpha Renamed"));

    // Adding an open checkbox that duplicates an existing completed title must mark duplicate_title (#20).
    const noTasksPath = join(fx.root, "Projects/Alpha/NoTasks.md");
    writeFileSync(noTasksPath, "# Just prose\n\n- [x] Done item\n- [ ] Done item\n");
    const future = new Date(Date.now() + 5_000);
    utimesSync(noTasksPath, future, future);

    // Adding a custom Org #+TODO keyword must bypass the pre-filter and index the custom task.
    const orgPath = join(fx.root, "Projects/Alpha/CustomOrg.org");
    writeFileSync(orgPath, "#+TITLE: Custom\n#+TODO: REVIEW | DONE\n\n* REVIEW Check specs\n");
    utimesSync(orgPath, future, future);

    const r4 = idx.openWithMeta();
    const dupTask = r4.tasks.find((t) => t.path === "Projects/Alpha/NoTasks.md");
    assert.ok(dupTask, "newly added Markdown task must be indexed");
    assert.equal(dupTask.duplicate_title, true, "completed duplicate still sets duplicate_title (#20)");

    const customTask = r4.tasks.find((t) => t.path === "Projects/Alpha/CustomOrg.org");
    assert.ok(customTask, "custom Org #+TODO task must be indexed");
    assert.equal(customTask.todo, "REVIEW");
  } finally {
    await fx.close();
  }
});

test("CitationIndex.snapshot reuses WikiIndex for unchanged path lists and rebuilds on change", async () => {
  const fx = await makeVault();
  try {
    const idx = new CitationIndex({ root: fx.root });
    const a = idx.snapshot(["Projects/Alpha/Plan.md", "Welcome.md"]);
    const b = idx.snapshot(["Projects/Alpha/Plan.md", "Welcome.md"]);
    assert.strictEqual(a, b, "identical file list reuses WikiIndex");

    const c = idx.snapshot(["Projects/Alpha/Plan.md", "Welcome.md", "Resources/Ref.md"]);
    assert.notStrictEqual(a, c, "added file rebuilds WikiIndex");
    assert.equal(c.has("Resources/Ref.md"), true);
  } finally {
    await fx.close();
  }
});

test("Conversations single-JOIN list/all enforces brief owner isolation and per-user unread state", async () => {
  const fx = await makeVault();
  try {
    const ownerId = fx.app.primaryOwnerId;
    const member = fx.app.createUser("Alex", "member");
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const alpha = fx.app.requireBot(alphaId);

    // Create a normal conversation and an owner-only brief conversation.
    const normalId = await fx.app.conversations.start(alpha, "Hello alpha", { origin: "chat" });
    await fx.settle();
    const briefId = await fx.app.conversations.start(alpha, "Morning brief", { origin: "brief" });
    await fx.settle();

    // Mark normal conversation read for owner only.
    const ownerViewBefore = fx.app.conversations.view(normalId, ownerId);
    assert.ok(ownerViewBefore?.last_run_at);
    fx.app.conversations.markRead(normalId, ownerViewBefore.last_run_at, ownerId);

    const ownerAll = fx.app.conversations.all(ownerId);
    const memberAll = fx.app.conversations.all(member.id);
    assert.equal(ownerAll.some((t) => t.id === briefId), true, "owner sees brief in all()");
    assert.equal(memberAll.some((t) => t.id === briefId), false, "member never sees brief in all()");

    const ownerList = fx.app.conversations.list(alphaId, {}, ownerId);
    const memberList = fx.app.conversations.list(alphaId, {}, member.id);
    assert.equal(ownerList.some((t) => t.id === briefId), true, "owner sees brief in list()");
    assert.equal(memberList.some((t) => t.id === briefId), false, "member never sees brief in list()");

    assert.equal(ownerList.find((t) => t.id === normalId)?.unread, false, "owner marked thread read");
    assert.equal(memberList.find((t) => t.id === normalId)?.unread, true, "member still sees thread unread");
  } finally {
    await fx.close();
  }
});

test("VaultServer SSE authSnapshot invalidates immediately on direct and cross-connection SQLite revocation", async () => {
  const fx = await makeVault();
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  let sseReq: ReturnType<typeof request> | undefined;
  try {
    const code = server.createPairingCode();
    const session = await new Promise<string>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, path: `/?pair=${code}`, method: "GET",
        headers: { host: `127.0.0.1:${port}` },
      }, (res) => {
        res.resume();
        const cookie = res.headers["set-cookie"]?.[0]?.split(";")[0];
        if (cookie) resolve(cookie);
        else reject(new Error("no session cookie"));
      });
      req.on("error", reject);
      req.end();
    });

    const received: string[] = [];
    const connected = new Promise<void>((resolve, reject) => {
      sseReq = request({
        host: "127.0.0.1", port, path: "/api/events", method: "GET",
        headers: { host: `127.0.0.1:${port}`, cookie: session },
      }, (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          received.push(chunk);
          if (chunk.includes("event: hello")) resolve();
        });
      });
      sseReq.on("error", reject);
      sseReq.end();
    });
    await connected;

    // Publish one event while active -> delivered.
    fx.app.bus.publish("today.changed", { step: 1 });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(received.join("").includes('"step":1'), "active SSE stream receives event");

    // Revoke the device from a SEPARATE SQLite connection (simulating external CLI process).
    const otherDb = new DatabaseSync(join(fx.state, "vault.db"));
    try {
      otherDb.prepare("UPDATE vault_devices SET revoked_at = ?").run(new Date().toISOString());
    } finally {
      otherDb.close();
    }

    // Publish another event -> cross-connection PRAGMA data_version change must invalidate authSnapshot immediately.
    fx.app.bus.publish("today.changed", { step: 2 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(received.join("").includes('"step":2'), false, "revoked SSE stream must not receive event");
  } finally {
    sseReq?.destroy();
    await server.close();
    await fx.close();
  }
});

test("every commit reaches the disk before Peers answers", async () => {
  const fx = await makeVault();
  try {
    // NORMAL can lose the last commits in a power cut, such as a revoked device coming back. FULL is 2.
    assert.equal((fx.app.db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous, 2);
  } finally { await fx.close(); }
});

test("a failed Mark all as seen keeps every page's earlier copy, and a complete one drops them", async (t) => {
  const pages = ["a1.md", "a2.md", "a3.md"];
  const fx = await makeVault({ files: { ...BASE_FILES, ...Object.fromEntries(pages.map((p) => [p, `${p}\ntwo\n`])) } });
  try {
    fx.app.files.seeAll();
    fx.clock.advance(1000);
    for (const p of pages) writeFileSync(join(fx.root, p), `${p}\nchanged\n`);
    fx.app.scan();
    const mark = fx.app.files.markSeen.bind(fx.app.files);
    let calls = 0;
    const failing = t.mock.method(fx.app.files, "markSeen", (...args: Parameters<typeof mark>) => {
      if (++calls === 3) throw new Error("disk full");
      return mark(...args);
    });
    assert.throws(() => fx.app.files.seeAll(), /disk full/);
    failing.mock.restore();
    for (const p of pages) {
      const { change } = fx.app.readFile(p) as { change?: { created?: boolean; hunks: unknown[] } };
      assert.ok(change && !change.created && change.hunks.length > 0, `${p} still shows what changed`);
    }
    fx.app.files.seeAll();
    for (const p of pages) assert.equal((fx.app.readFile(p) as { change?: unknown }).change ?? null, null, `${p} is seen`);
    assert.equal(fx.app.files.pruneOrphanSeenBlobs(), 0, "the earlier copies are gone");
  } finally { await fx.close(); }
});

test("a replaced picture or web page is told apart when its size and time stay the same", async () => {
  const rel = "Projects/Alpha/report.html";
  const fx = await makeVault({ files: { ...BASE_FILES, [rel]: "<p>1</p>" } });
  try {
    const file = join(fx.root, rel), when = new Date("2026-11-01T00:00:00Z");
    utimesSync(file, when, when);
    fx.app.scan();
    const before = statSync(file).mtimeMs, hash = fx.app.readFile(rel).hash;
    writeFileSync(file, "<p>2</p>");
    utimesSync(file, when, when);
    assert.equal(statSync(file).mtimeMs, before);
    assert.notEqual(fx.app.readFile(rel).hash, hash);
  } finally { await fx.close(); }
});

test("one front page is chosen however the folder is listed", async () => {
  const names = ["index.md", "Index.org", "README.md"];
  assert.equal(frontPageFromNames("Projects/Gamma", names), "Projects/Gamma/Index.org");
  assert.equal(frontPageFromNames("Projects/Gamma", [...names].reverse()), "Projects/Gamma/Index.org");
  const fx = await makeVault({ files: { ...BASE_FILES, ...Object.fromEntries(names.map((n) => [`Projects/Gamma/${n}`, "x\n"])) } });
  try {
    const front = frontPage(fx.root, "Projects/Gamma");
    assert.equal(front, "Projects/Gamma/Index.org");
    assert.equal((fx.app.treeView().fronts as Record<string, string>)["Projects/Gamma"], front);
    assert.equal(fx.app.registry.byPath("Projects/Gamma")?.front, front);
  } finally { await fx.close(); }
});

test("countTasksByAgent matches matchesTaskAgent across nested folders, page companions, and unknown agents", () => {
  const bots = [
    { id: "vault", name: "Vault", kind: "vault" as const, path: "" },
    { id: "parent", name: "Projects", kind: "folder" as const, path: "Projects" },
    { id: "child", name: "Alpha", kind: "folder" as const, path: "Projects/Alpha" },
    { id: "page-bot", name: "Launch", kind: "page" as const, path: "Projects/Launch.org" },
    { id: "empty", name: "Empty", kind: "folder" as const, path: "Areas/Empty" },
  ];
  const tasks: TaskView[] = [
    { path: "Projects/Alpha/Plan.md", line: 3, title: "Child task", done: false, bot_id: "child", bot: "Alpha", source_hash: "h1" },
    { path: "Projects/Launch.org", line: 4, title: "Page task", done: false, bot_id: "page-bot", bot: "Launch", source_hash: "h2" },
    { path: "Projects/Launch/notes.org", line: 5, title: "Companion task", done: false, bot_id: "page-bot", bot: "Launch", source_hash: "h3" },
    { path: "Projects/Launch/sub/deep.md", line: 6, title: "Deep companion", done: false, bot_id: "other-missing", bot: "Retired", source_hash: "h4" },
    { path: "Welcome.md", line: 2, title: "Root task", done: false, bot_id: "vault", bot: "Vault", source_hash: "h5" },
  ];

  const counts = countTasksByAgent(tasks, bots);
  for (const bot of bots) {
    const expected = tasks.filter((t) => matchesTaskAgent(t, bot.id, bot)).length;
    assert.equal(counts.get(bot.id) ?? 0, expected, `count mismatch for ${bot.id}`);
  }
  assert.equal(counts.get("other-missing"), 1);

  const opts = taskAgentFilterOptions(tasks, bots, "empty");
  assert.equal(opts.find((o) => o.id === "parent")?.count, 4);
  assert.equal(opts.find((o) => o.id === "page-bot")?.count, 3);
  assert.equal(opts.find((o) => o.id === "child")?.count, 1);
  assert.equal(opts.find((o) => o.id === "empty")?.count, 0);
  assert.equal(opts.find((o) => o.id === "other-missing")?.count, 1);

  // taskDateMeta memoizes identical reads and recomputes cleanly on midnight rollover.
  const dated: TaskView = { path: "Projects/Launch.org", line: 4, title: "Ship", done: false, bot_id: "page-bot", bot: "Launch", deadline: "2026-12-28", todo: "NEXT", level: 1, source_hash: "h" };
  const m1 = taskDateMeta(dated, "2026-12-28");
  const m2 = taskDateMeta(dated, "2026-12-28");
  assert.strictEqual(m1, m2);
  assert.equal(m1.bucket, "today");
  const m3 = taskDateMeta(dated, "2026-12-29");
  assert.equal(m3.bucket, "overdue");
  assert.equal(m3.overdue, true);
});
