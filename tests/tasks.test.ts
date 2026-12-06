/** Open tasks index, ordering, caching, next_actions, and GET /api/tasks (T5.1). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pageTasks, parsePage } from "../src/vault/apps.ts";
import { VaultServer } from "../src/vault/server.ts";
import { MAX_TASK_FILES, MAX_TASKS, TaskIndex, type TaskView } from "../src/vault/tasks.ts";
import { BASE_FILES, botFor, makeVault } from "./helpers.ts";

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("tasks: collects open Markdown checkboxes and Org headings with owner and date, skips done", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Projects/Alpha/Plan.md": "# Plan\n\n- [ ] Write copy\n- [x] Shipped item\n- [ ] Test on phones\n",
      "Projects/Garden.org": [
        "#+TITLE: Garden",
        "* NEXT [#A] Order soil :shopping:",
        "SCHEDULED: <2026-11-09 Mon> DEADLINE: <2026-11-14 Sat>",
        "* TODO Water plants",
        "SCHEDULED: <2026-11-12 Thu>",
        "* DONE Measure beds",
        "* WAITING Timber quote",
        "- [X] Pick spot",
        "- [ ] Build frames",
      ].join("\n"),
    },
  });
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const gardenId = botFor(fx.app, "Projects/Garden.org");
    const res = fx.app.tasks();
    assert.equal(res.truncated, false);
    assert.equal(res.total, res.tasks.length);

    const soil = res.tasks.find((t) => t.title === "Order soil");
    assert.ok(soil);
    assert.equal(soil.bot_id, gardenId);
    assert.equal(soil.bot, "Garden");
    assert.equal(soil.todo, "NEXT");
    assert.equal(soil.date, "2026-11-14");

    const water = res.tasks.find((t) => t.title === "Water plants");
    assert.ok(water);
    assert.equal(water.date, "2026-11-12", "scheduled is used when there is no deadline");

    const copy = res.tasks.find((t) => t.title === "Write copy");
    assert.ok(copy);
    assert.equal(copy.bot_id, alphaId);
    assert.equal(copy.date, undefined);
    assert.equal("date" in copy, false);

    assert.equal(res.tasks.some((t) => t.title === "Shipped item"), false, "ticked md checkbox omitted");
    assert.equal(res.tasks.some((t) => t.title === "Measure beds"), false, "DONE org heading omitted");
    assert.equal(res.tasks.some((t) => t.title === "Pick spot"), false, "ticked org checkbox omitted");
  } finally {
    await fx.close();
  }
});

test("tasks: ordering puts dated earliest first, then NEXT, then rest, by path then line", async () => {
  const fx = await makeVault({
    files: {
      "Projects/A/One.org": [
        "#+TITLE: One",
        "* TODO Undated todo",
        "* NEXT Undated next A2",
        "* TODO Late deadline",
        "DEADLINE: <2026-11-20 Fri>",
        "* TODO Same date line 6",
        "DEADLINE: <2026-11-10 Tue>",
        "* NEXT Undated next A1",
      ].join("\n"),
      "Projects/B/Two.org": [
        "#+TITLE: Two",
        "* TODO Early deadline",
        "DEADLINE: <2026-11-08 Sun>",
        "* TODO Same date B",
        "DEADLINE: <2026-11-10 Tue>",
        "* NEXT Undated next B",
      ].join("\n"),
      "Projects/A/Two.md": "# Two\n- [ ] Plain checkbox 1\n- [ ] Plain checkbox 2\n",
    },
  });
  try {
    const titles = fx.app.tasks().tasks.map((t) => t.title);
    assert.deepEqual(titles, [
      // Group 0: dated earliest first, tie-break path then line
      "Early deadline",
      "Same date line 6",
      "Same date B",
      "Late deadline",
      // Group 1: undated NEXT, by path then line
      "Undated next A2",
      "Undated next A1",
      "Undated next B",
      // Group 2: rest, by path then line
      "Undated todo",
      "Plain checkbox 1",
      "Plain checkbox 2",
    ]);
  } finally {
    await fx.close();
  }
});

test("tasks: skips archive, hidden, and read-only pages", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Archive/Old/Notes.md": "# Old\n- [ ] Archived task\n",
      "Projects/Alpha/Plan.md": "# Plan\n- [ ] Active task\n",
      "Generated/Out.md": "# Out\n- [ ] Readonly task\n",
      "Raw/Dump.md": "# Dump\n- [ ] Hidden task\n",
    },
  });
  try {
    fx.app.updateLayout({
      ...fx.app.layout,
      archive: "Archive",
      readonly: ["Generated/**"],
      hidden: ["Raw"],
    });
    const titles = fx.app.tasks().tasks.map((t) => t.title);
    assert.deepEqual(titles, ["Active task"]);
  } finally {
    await fx.close();
  }
});

test("tasks: cache parses only modified files, drops deleted files, and skips parse failures", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Alpha/One.md": "# One\n- [ ] Task one\n",
      "Projects/Alpha/Two.md": "# Two\n- [ ] Task two\n",
      "Projects/Alpha/Bad.md": "# Bad\n- [ ] Broken\n",
    },
  });
  try {
    const calls = new Map<string, number>();
    const index = new TaskIndex({
      root: fx.root,
      listFiles: () => fx.app.vault.files().filter((f) => f.path.endsWith(".md")),
      skip: () => false,
      ownerOf: () => ({ id: "bot-alpha", name: "Alpha" }),
      parse: (root, path) => {
        calls.set(path, (calls.get(path) ?? 0) + 1);
        if (path.endsWith("Bad.md")) throw new Error("boom");
        return pageTasks(path, parsePage(root, path).blocks);
      },
    });

    const first = index.open();
    assert.deepEqual(first.map((t) => t.title), ["Task one", "Task two"]);
    assert.equal(calls.get("Projects/Alpha/One.md"), 1);
    assert.equal(calls.get("Projects/Alpha/Two.md"), 1);

    // Second call with no edits: untouched files are not parsed again.
    index.open();
    assert.equal(calls.get("Projects/Alpha/One.md"), 1);
    assert.equal(calls.get("Projects/Alpha/Two.md"), 1);

    // Edit One.md (different size and mtime); Two.md stays untouched.
    writeFileSync(join(fx.root, "Projects/Alpha/One.md"), "# One\n- [ ] Task one updated\n- [ ] Added task\n");
    const afterEdit = index.open();
    assert.deepEqual(afterEdit.map((t) => t.title), ["Task one updated", "Added task", "Task two"]);
    assert.equal(calls.get("Projects/Alpha/One.md"), 2);
    assert.equal(calls.get("Projects/Alpha/Two.md"), 1);

    // Remove Two.md; its cached tasks disappear.
    rmSync(join(fx.root, "Projects/Alpha/Two.md"));
    const afterDelete = index.open();
    assert.deepEqual(afterDelete.map((t) => t.title), ["Task one updated", "Added task"]);
    assert.equal(calls.get("Projects/Alpha/Two.md"), 1);
  } finally {
    await fx.close();
  }
});

test("tasks: caps inspected files at 2,000 most recently changed", () => {
  const parsed: string[] = [];
  const totalFiles = MAX_TASK_FILES + 25;
  const files = Array.from({ length: totalFiles }, (_, i) => ({
    path: `p/${String(i).padStart(4, "0")}.md`,
    mtime: i,
    size: 10,
  }));
  const index = new TaskIndex({
    root: "/unused",
    listFiles: () => files,
    skip: () => false,
    ownerOf: () => ({ id: "bot-v", name: "Vault" }),
    parse: (_root, path) => {
      parsed.push(path);
      return [];
    },
  });
  const { tasks, filesTruncated } = index.openWithMeta();
  assert.deepEqual(tasks, []);
  assert.equal(filesTruncated, true, "reports filesTruncated when eligible files exceed MAX_TASK_FILES");
  assert.equal(parsed.length, MAX_TASK_FILES);
  assert.equal(parsed[0], `p/${String(totalFiles - 1).padStart(4, "0")}.md`, "newest file first");
  assert.equal(parsed.includes("p/0000.md"), false, "oldest files past cap are not parsed");

  const smallIndex = new TaskIndex({
    root: "/unused",
    listFiles: () => files.slice(0, MAX_TASK_FILES),
    skip: () => false,
    ownerOf: () => ({ id: "bot-v", name: "Vault" }),
    parse: () => [],
  });
  assert.equal(smallIndex.openWithMeta().filesTruncated, false);
});

test("tasks: today() next_actions holds overdue and <=14d tasks, then NEXT, max 6, leaves out +30d, respects tz", async () => {
  // 2026-11-06T23:30:00Z is 2026-11-06 in UTC and 2026-11-07 in Asia/Tokyo (+09:00).
  const fx = await makeVault({
    start: "2026-11-06T23:30:00.000Z",
    files: {
      "Projects/Alpha/Tasks.org": [
        "#+TITLE: Tasks",
        "* TODO Overdue item",
        "DEADLINE: <2026-11-01 Sun>",
        "* TODO Due in 10 days",
        "DEADLINE: <2026-11-16 Mon>",
        "* TODO Due on day 15 UTC (day 14 Tokyo)",
        "DEADLINE: <2026-11-21 Sat>",
        "* TODO Due in 30 days",
        "DEADLINE: <2026-12-06 Sun>",
        "* NEXT Undated next 1",
        "* NEXT Undated next 2",
        "* NEXT Undated next 3",
        "* NEXT Undated next 4",
        "* NEXT Undated next 5",
        "* TODO Plain todo",
      ].join("\n"),
    },
  });
  try {
    fx.app.updateSettings({ tz: "UTC" });
    const utcToday = fx.app.today() as { next_actions: TaskView[]; tasks_open: number };
    assert.equal(utcToday.tasks_open, 10);
    assert.deepEqual(utcToday.next_actions.map((t) => t.title), [
      "Overdue item",
      "Due in 10 days",
      "Undated next 1",
      "Undated next 2",
      "Undated next 3",
      "Undated next 4",
    ]);
    assert.equal(utcToday.next_actions.some((t) => t.title === "Due in 30 days"), false);
    assert.equal(utcToday.next_actions.some((t) => t.title === "Due on day 15 UTC (day 14 Tokyo)"), false);

    // In Asia/Tokyo, today is 2026-11-07 so +14 days is 2026-11-21.
    fx.app.updateSettings({ tz: "Asia/Tokyo" });
    const tokyoToday = fx.app.today() as { next_actions: TaskView[]; tasks_open: number };
    assert.deepEqual(tokyoToday.next_actions.map((t) => t.title), [
      "Overdue item",
      "Due in 10 days",
      "Due on day 15 UTC (day 14 Tokyo)",
      "Undated next 1",
      "Undated next 2",
      "Undated next 3",
    ]);
  } finally {
    await fx.close();
  }
});

test("tasks: GET /api/tasks caps at 500 with total and truncated, and requires a session", async () => {
  const lines = ["# Big", ...Array.from({ length: 600 }, (_, i) => `- [ ] Task ${String(i + 1).padStart(3, "0")}`)];
  const fx = await makeVault({ files: { ...BASE_FILES, "Projects/Alpha/Big.md": `${lines.join("\n")}\n` } });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    assert.equal((await call(port, "/api/tasks")).status, 401);

    const code = server.createPairingCode();
    const pair = await call(port, "/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code, name: "test" }),
    });
    const cookie = String(pair.headers["set-cookie"]).split(";")[0]!;

    const res = await call(port, "/api/tasks", { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { tasks: TaskView[]; total: number; truncated: boolean };
    assert.equal(body.tasks.length, MAX_TASKS);
    assert.equal(body.truncated, true);
    assert.equal(body.total, 602, "600 checkboxes in Big.md plus 2 in BASE_FILES Plan.md");
    assert.equal(body.tasks[0]!.path, "Projects/Alpha/Big.md");
    assert.ok(body.tasks[0]!.bot_id);
    assert.ok(body.tasks[0]!.bot);

    const todayRes = await call(port, "/api/today", { headers: { cookie } });
    assert.equal(todayRes.status, 200);
    const todayBody = JSON.parse(todayRes.body) as { next_actions: TaskView[]; tasks_open: number };
    assert.equal(todayBody.tasks_open, 602);
    assert.deepEqual(todayBody.next_actions, []);
  } finally {
    await server.close();
    await fx.close();
  }
});
