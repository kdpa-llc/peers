/**
 * Pure rules behind the Rooms search trial: ranking, one row per path,
 * duplicate titles, the exact command, paths that changed, and the remembered result list.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchorShift,
  bodyOnly,
  checkPath,
  clearTrail,
  currentTrail,
  disambiguators,
  exactCommand,
  folderOf,
  moveTrail,
  nameTier,
  onTrail,
  forgetSearches,
  plainExcerpt,
  rankFiles,
  rankTasks,
  relocateTask,
  rememberSearch,
  retargetTrail,
  startTrail,
  takeSearch,
  taskId,
  taskScope,
  titleOf,
  trailPlace,
  trailPosition,
  type SearchFile,
} from "../web/lib/rooms-search.ts";

const file = (path: string, kind = "page"): SearchFile => ({ path, name: path.split("/").pop()!, kind });

const vault = [
  file("Projects/Website Relaunch/Launch plan.md"),
  file("Projects/Website Relaunch/Overview.md"),
  file("Projects/Q1 Tax Filing/Overview.md"),
  file("Projects/Kitchen Renovation/Overview.md"),
  file("Sources/Kickoff notes - Website Relaunch.md"),
  file("Inbox/Launch.md"),
  file("Projects/Website Relaunch/Launch checklist.md"),
  file("Areas/Finances/Launch budget.xlsx", "other"),
  file("Dashboards/Projects board/index.html", "app"),
];

test("job 10: exact title, then title prefix, then other title matches", () => {
  const ranked = rankFiles(vault, "launch").map((r) => r.file.path);
  assert.equal(ranked[0], "Inbox/Launch.md");
  assert.deepEqual(ranked.slice(1, 3).sort(), [
    "Projects/Website Relaunch/Launch checklist.md",
    "Projects/Website Relaunch/Launch plan.md",
  ]);
  assert.ok(ranked.indexOf("Sources/Kickoff notes - Website Relaunch.md") > 2, "an infix comes after prefixes");
  assert.ok(!ranked.includes("Projects/Website Relaunch/Overview.md"), "a folder infix (Re-launch) is not a match");
});

test("nameTier: case, accents and word starts", () => {
  assert.equal(nameTier("Launch plan", "", "LAUNCH PLAN"), 0);
  assert.equal(nameTier("Café notes", "", "cafe"), 1);
  assert.equal(nameTier("Kickoff notes", "", "notes"), 2);
  assert.equal(nameTier("Relaunch", "", "launch"), 3);
  assert.equal(nameTier("Overview", "Projects/Q1 Tax Filing", "tax"), 4, "a folder word");
  assert.equal(nameTier("Overview", "Projects/Website Relaunch", "launch"), null);
  assert.equal(nameTier("Weeknight dal", "", "wkdl"), 5, "letters in order");
  assert.equal(nameTier("Weeknight dal", "", "wk"), null, "too short to guess");
  assert.equal(nameTier("x", "", "  "), null);
});

test("rankFiles: ties prefer what was opened recently, and each path appears once", () => {
  const files = [file("A/Overview.md"), file("B/Overview.md"), file("A/Overview.md")];
  const ranked = rankFiles(files, "overview", { recent: ["B/Overview.md"] });
  assert.deepEqual(ranked.map((r) => r.file.path), ["B/Overview.md", "A/Overview.md"]);
  assert.equal(rankFiles(vault, "o", { limit: 2 }).length, 2);
});

test("titleOf and folderOf: an app is known by its folder; the path stays exact", () => {
  const app = file("Dashboards/Projects board/index.html", "app");
  assert.equal(titleOf(app), "Projects board");
  assert.equal(folderOf(app), "Dashboards");
  assert.equal(titleOf(file("Inbox/Launch.md")), "Launch");
  assert.equal(folderOf(file("Welcome.md")), "");
});

test("bodyOnly: a late body hit never repeats a path listed by name or by another hit", () => {
  const rows = [{ path: "a.md", line: 3 }, { path: "b.md", line: 1 }, { path: "a.md", line: 9 }, { path: "c.md" }];
  assert.deepEqual(bodyOnly(rows, ["b.md"]).map((r) => r.path), ["a.md", "c.md"]);
});

test("disambiguators: the shortest folder suffix that tells repeated titles apart", () => {
  const rows = [
    { title: "Overview", folder: "Projects/Website Relaunch" },
    { title: "Overview", folder: "Projects/Q1 Tax Filing" },
    { title: "Launch plan", folder: "Projects/Website Relaunch" },
    { title: "overview", folder: "" },
  ];
  assert.deepEqual(disambiguators(rows), ["Website Relaunch", "Q1 Tax Filing", "", "Vault"]);
  const deep = disambiguators([
    { title: "Notes", folder: "Work/2025/Q1" },
    { title: "Notes", folder: "Home/2025/Q1" },
  ]);
  assert.deepEqual(deep, ["Work/2025/Q1", "Home/2025/Q1"]);
});

test("exactCommand: only a whole-name match is lifted above the hits", () => {
  const commands = [{ label: "New note" }, { label: "Settings" }, { label: "Theme: Day" }];
  assert.equal(exactCommand(commands, "  new   NOTE ")?.label, "New note");
  assert.equal(exactCommand(commands, "new"), undefined);
  assert.equal(exactCommand(commands, ""), undefined);
});

test("checkPath: present, one file of the same name elsewhere (never called moved), or missing without a guess", () => {
  const files = [file("Inbox/Scratch.md"), file("A/Same.md"), file("B/Same.md")];
  assert.deepEqual(checkPath("Inbox/Scratch.md", files), { state: "present" });
  assert.deepEqual(checkPath("Old/Scratch.md", files), { state: "elsewhere", path: "Inbox/Scratch.md" });
  assert.ok(!JSON.stringify(checkPath("Old/Scratch.md", files)).includes("moved"), "a shared name is not proof of a move");
  assert.deepEqual(checkPath("Old/Same.md", files), { state: "missing" }, "two candidates: no guess");
  assert.deepEqual(checkPath("Gone.md", files), { state: "missing" });
});

test("plainExcerpt: words only, stored text untouched", () => {
  assert.equal(plainExcerpt("> **Sam:** We are `locking` the [plan](x.md) *today*"), "Sam: We are locking the plan today");
  assert.equal(plainExcerpt("- [ ] Write the launch email"), "Write the launch email");
  assert.equal(plainExcerpt("2 * 3 = 6"), "2 * 3 = 6");
});

test("trail: remembers order, one entry per path, Next and Previous, and forgets on clear", () => {
  let calls = 0;
  const off = onTrail(() => calls++);
  const entries = [
    { key: "file:a.md", path: "a.md", title: "A" },
    { key: "text:a.md", path: "a.md", title: "A" },
    { key: "text:b.md", path: "b.md", line: 4, title: "B" },
    { key: "file:c.md", path: "c.md", title: "C" },
  ];
  assert.equal(startTrail("   ", false, entries, "file:a.md"), null, "no trail without a query");
  const t = startTrail(" launch ", true, entries, "text:b.md")!;
  assert.equal(t.query, "launch");
  assert.equal(t.entries.length, 3);
  assert.deepEqual(trailPosition(t), { label: "2 of 3", next: entries[3], previous: entries[0] });
  assert.equal(moveTrail(2)?.path, "c.md");
  assert.equal(trailPosition(currentTrail()!).next, null);
  assert.equal(moveTrail(7), null);
  retargetTrail(0, "moved/a.md");
  assert.equal(currentTrail()!.entries[0]!.path, "moved/a.md");
  clearTrail();
  assert.equal(currentTrail(), null);
  assert.ok(calls >= 4);
  off();
});

test("anchorShift: the scroll change that keeps a row where it was", () => {
  assert.equal(anchorShift(120, 190), 70);
  assert.equal(anchorShift(null, 190), 0);
  assert.equal(anchorShift(120, null), 0);
});

const task = (path: string, line: number, title: string, extra: { todo?: string; tags?: string[] } = {}) => ({ path, line, title, ...extra });

test("trail: tasks in one file stay distinct entries; notes stay one per path", () => {
  const t = startTrail("redirects", false, [
    { key: "task:1", path: "p.md", line: 3, title: "Redirects", id: taskId(task("p.md", 3, "Redirects")) },
    { key: "task:2", path: "p.md", line: 9, title: "Redirect copy", id: taskId(task("p.md", 9, "Redirect copy")) },
    { key: "file:p.md", path: "p.md", title: "P" },
    { key: "text:p.md", path: "p.md", title: "P" },
  ], "task:2")!;
  assert.deepEqual(t.entries.map((e) => e.key), ["task:1", "task:2", "file:p.md"]);
  assert.equal(trailPosition(t).label, "2 of 3");
  clearTrail();
});

test("rankTasks: task text by name tier, then keyword, tag or file; every task its own hit", () => {
  const tasks = [
    task("Projects/Website Relaunch/Launch plan.md", 12, "Write the launch email"),
    task("Projects/Website Relaunch/Launch plan.md", 14, "Launch party"),
    task("Inbox/Launch.md", 3, "Book a room", { tags: ["launch"] }),
    task("Areas/Home.md", 1, "Fix the sink"),
    task("Projects/Website Relaunch/Launch plan.md", 14, "Launch party"),
  ];
  const hits = rankTasks(tasks, "launch");
  assert.deepEqual(hits.map((t) => `${t.path}:${t.line}`), [
    "Projects/Website Relaunch/Launch plan.md:14",
    "Projects/Website Relaunch/Launch plan.md:12",
    "Inbox/Launch.md:3",
  ], "prefix, then a word, then a tag or file; the duplicate task counted once");
  assert.deepEqual(rankTasks(tasks, ""), []);
  assert.deepEqual(rankTasks(tasks, "sink fix").map((t) => t.line), [1], "every word, any order");
  assert.equal(rankTasks(tasks, "launch", 1).length, 1);
});

test("relocateTask: same line, a single move within the file, gone, or unknown", () => {
  const t = task("p.md", 4, "Redirects");
  assert.deepEqual(relocateTask(t, [task("p.md", 4, "Redirects")]), { state: "same" });
  assert.deepEqual(relocateTask(t, [task("p.md", 7, "Redirects")]), { state: "line", line: 7 });
  assert.deepEqual(relocateTask(t, [task("p.md", 7, "Redirects"), task("p.md", 9, "Redirects")]), { state: "gone" }, "two candidates: no guess");
  assert.deepEqual(relocateTask(t, [task("q.md", 4, "Redirects")]), { state: "gone" }, "another file is not this task");
  assert.deepEqual(relocateTask(t, null), { state: "unknown" });
});

test("contract #20: task search separates a row limit from a partial file scan", () => {
  assert.equal(taskScope({ tasks: [1, 2], total: 2, truncated: false }, null), "");
  assert.equal(taskScope({ tasks: [1, 2], total: 9, truncated: true }, null), "Searched the first 2 of 9 open tasks.");
  const limited = { tasks: [1, 2], total: 2, truncated: true };
  assert.equal(taskScope(limited, null), "Searched 2 open tasks. Some files were not checked for tasks.");
  const scope = "Only the 2,000 most recently changed files were checked for tasks.";
  assert.equal(taskScope({ ...limited, task_file_limit: 2000 }, null), "Searched 2 open tasks. " + scope);
  assert.equal(taskScope({ ...limited, total: 9, task_file_limit: 2000 }, null), "Searched the first 2 of 9 open tasks. " + scope);
  assert.equal(taskScope({ tasks: [], total: 0, truncated: true, task_file_limit: 2000 }, null), scope);
  assert.match(taskScope(null, "offline"), /did not load/);
  assert.equal(taskScope(null, null), "Loading tasks…");
});

test("Back snapshots: opaque keys, used once, nothing after forget", () => {
  const snap = { query: "launch", hidden: false, filter: "tasks", focusKey: "task:x", offset: 40 };
  const key = rememberSearch(snap);
  assert.ok(!key.includes("launch"), "the history key carries no query");
  assert.deepEqual(takeSearch(key), snap);
  assert.equal(takeSearch(key), null, "a second Back through the entry goes on back");
  const again = rememberSearch(snap);
  forgetSearches();
  assert.equal(takeSearch(again), null, "sign-out forgets every list");
  assert.equal(takeSearch(undefined), null);
  for (let i = 0; i < 40; i++) rememberSearch(snap);
  forgetSearches();
});

test("trailPlace: inside the visible pane, above its bottom and the keyboard, never wider", () => {
  const view = { left: 0, top: 0, right: 393, bottom: 852 };
  assert.deepEqual(trailPlace({ left: 0, top: 92, right: 393, bottom: 778 }, view, 852), { x: 197, bottom: 86, maxWidth: 369 });
  const desk = trailPlace({ left: 88, top: 104, right: 876, bottom: 808 }, { left: 0, top: 0, right: 1280, bottom: 820 }, 820)!;
  assert.equal(desk.x, 482, "centred on the page, not across the chat beside it");
  assert.equal(desk.bottom, 24);
  const keyboard = trailPlace({ left: 0, top: 92, right: 393, bottom: 778 }, { left: 0, top: 0, right: 393, bottom: 480 }, 852)!;
  assert.equal(keyboard.bottom, 852 - 480 + 12, "above the on-screen keyboard");
  assert.equal(trailPlace({ left: 0, top: 0, right: 100, bottom: 800 }, view, 852), null, "too narrow: no trail");
  assert.equal(trailPlace(null, view, 852)!.maxWidth, 369);
});
