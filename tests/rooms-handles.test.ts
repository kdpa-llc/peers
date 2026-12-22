/**
 * Rooms task reference handle (:TID:) tests:
 * - strict validation of short TID labels (accepts T042, OPS-12, etc.; rejects arbitrary/long/malformed values)
 * - private non-TID properties stay hidden and unsearchable
 * - Rooms Tasks filtering finds valid TIDs while legacy matchesTaskQuery default stays unchanged
 * - Rooms Search ranks exact TID references first in Open tasks while keeping duplicate references distinct
 * - task/action/trail/relocation identities stay anchored to (path, line, title), never TID
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pageTasks } from "../src/vault/apps.ts";
import { parseOrg } from "../src/vault/org.ts";
import {
  clearTrail,
  rankTasks,
  relocateTask,
  startTrail,
  taskId,
  trailPosition,
  type SearchTask,
} from "../web/lib/rooms-search.ts";
import {
  DEFAULT_TASK_FILTERS,
  filterTasks,
  matchesTaskQuery,
  taskKey,
  taskRef,
} from "../web/lib/tasks.ts";
import type { TaskView } from "../web/types.ts";

function makeTask(overrides: Partial<TaskView>): TaskView {
  return {
    path: "Operations/Runbook.org",
    line: 2,
    title: "Verify failover checklist",
    done: false,
    todo: "NEXT",
    level: 1,
    bot_id: "bot-ops",
    bot: "Operations",
    ...overrides,
  };
}

test("taskRef accepts only valid short Org :TID: labels and ignores all other properties", () => {
  for (const valid of ["T042", "T171", "T1", "t042", "OPS-12", "FIN_2026-07", "042", "A1-B2_C3", "PROJ-2026-000142"]) {
    assert.equal(taskRef({ properties: { TID: valid } }), valid, `accepts ${valid}`);
  }
  assert.equal(taskRef({ properties: { TID: "  T042  " } }), "T042", "trims outer spaces");
  assert.equal(taskRef({ properties: { tid: "T099" } }), "T099", "reads lowercase :tid: drawer key");
  assert.equal(taskRef({ properties: { Tid: "K-7", OWNER: "PrivateOwner", SECRET: "Token123" } }), "K-7");

  for (const invalid of [
    "",
    "   ",
    "T",
    "7",
    "TBD",
    "NONE",
    "TODO",
    "T042 extra",
    "T042\nT043",
    "550e8400-e29b-41d4-a716-446655440000",
    "PROJ-2026-0001420",
    "-T042",
    "T042-",
    "T--42",
    "T__42",
    "<T042>",
    "T042/sub",
    ":T042:",
    "T042?x",
    "https://example.com/T042",
  ]) {
    assert.equal(taskRef({ properties: { TID: invalid } }), null, `rejects ${JSON.stringify(invalid)}`);
  }

  // Non-TID properties are never exposed or treated as TID.
  assert.equal(taskRef({ properties: { ID: "T042", CUSTOM_ID: "T043", OWNER: "T044", SECRET: "T045", NEEDS: "T046" } }), null);
  assert.equal(taskRef({}), null);
  assert.equal(taskRef(undefined), null);
  assert.equal(taskRef(null), null);
  assert.equal(taskRef({ properties: Object.create({ TID: "T042" }) as Record<string, string> }), null, "ignores prototype keys");
  assert.equal(taskRef({ properties: { TID: 42 as unknown as string } }), null, "ignores non-string runtime values");
});

test("taskRef reads real Org :PROPERTIES: output from parseOrg + pageTasks without leaking non-TID keys", () => {
  const org = [
    "#+TITLE: Runbook",
    "* NEXT Verify failover checklist",
    "SCHEDULED: <2026-12-11 Fri>",
    ":PROPERTIES:",
    ":TID: T042",
    ":OWNER: PrivateOwnerX9",
    ":SECRET: PrivateTokenZ88",
    ":ID: 550e8400-e29b-41d4-a716-446655440000",
    ":END:",
    "* TODO Plain Org heading",
    ":PROPERTIES:",
    ":OWNER: HiddenOnlyOwner",
    ":END:",
    "- [ ] Plain checkbox",
  ].join("\n") + "\n";

  const parsed = pageTasks("Operations/Runbook.org", parseOrg(org).blocks);
  assert.equal(parsed.length, 3);
  assert.equal(taskRef(parsed[0]), "T042");
  assert.equal(taskRef(parsed[1]), null);
  assert.equal(taskRef(parsed[2]), null);
});

test("Tasks filtering finds valid TIDs in Rooms while keeping legacy default and private properties intact", () => {
  const today = "2026-12-11";
  const t1 = makeTask({
    path: "Operations/Runbook.org",
    line: 2,
    title: "Verify failover checklist",
    properties: { TID: "T042", OWNER: "PrivateOwnerX9", SECRET: "PrivateTokenZ88" },
  });
  const t2 = makeTask({
    path: "Client Work/Delivery.org",
    line: 4,
    title: "Audit failover logs",
    bot_id: "bot-client",
    bot: "Client Work",
    properties: { TID: "T042", SECRET: "DuplicateSecret66" },
  });
  const tInvalid = makeTask({
    path: "Operations/Runbook.org",
    line: 14,
    title: "Check legacy UUID entry",
    properties: { TID: "550e8400-e29b-41d4-a716-446655440000", SECRET: "InvalidTidSecret55" },
  });
  const tPrivateOnly = makeTask({
    path: "Client Work/Delivery.org",
    line: 18,
    title: "Follow up without handle",
    properties: { OWNER: "HiddenOnlyOwner33", SECRET: "NeverShowMe44" },
  });
  const tasks = [t1, t2, tInvalid, tPrivateOnly];
  const byBot = (t: TaskView, id: string) => t.bot_id === id;

  // Legacy default matchesTaskQuery does not match hidden TIDs.
  assert.equal(matchesTaskQuery(t1, "T042"), false);
  assert.equal(matchesTaskQuery(t1, "T042", { includeRef: true }), true);
  assert.equal(matchesTaskQuery(t1, "t042 runbook", { includeRef: true }), true);

  // Rooms filterTasks finds both duplicate T042 rows (case-insensitive & partial) and preserves distinct taskKeys.
  const exact = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, query: "t042" }, today, byBot);
  assert.deepEqual(exact.map((t) => t.title), ["Verify failover checklist", "Audit failover logs"]);
  assert.notEqual(taskKey(exact[0]!), taskKey(exact[1]!), "duplicate TID tasks keep distinct taskKeys");

  const multi = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, query: "T042 delivery" }, today, byBot);
  assert.deepEqual(multi.map((t) => t.title), ["Audit failover logs"]);

  // Private non-TID properties and invalid TIDs never match.
  for (const secret of ["PrivateOwnerX9", "PrivateTokenZ88", "DuplicateSecret66", "550e8400", "InvalidTidSecret55", "HiddenOnlyOwner33", "NeverShowMe44"]) {
    assert.deepEqual(
      filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, query: secret }, today, byBot),
      [],
      `must not match ${secret}`,
    );
  }
});

test("rankTasks ranks exact TID references first, preserves duplicates, and ignores non-TID or invalid values", () => {
  const tasks: SearchTask[] = [
    { path: "Notes/General.org", line: 2, title: "T042", todo: "TODO" },
    { path: "Notes/General.org", line: 5, title: "T042 summary review", todo: "TODO" },
    { path: "Notes/General.org", line: 8, title: "Discuss T042 in standup", todo: "TODO" },
    { path: "Operations/Next.org", line: 3, title: "Sibling prefix task", todo: "NEXT", properties: { TID: "T0421" } },
    {
      path: "Operations/Runbook.org",
      line: 2,
      title: "Verify failover checklist",
      todo: "NEXT",
      properties: { TID: "T042", OWNER: "PrivateOwnerX9", SECRET: "PrivateTokenZ88" },
    },
    {
      path: "Client Work/Delivery.org",
      line: 4,
      title: "Audit failover logs",
      todo: "NEXT",
      properties: { TID: "T042", SECRET: "DuplicateSecret66" },
    },
    {
      path: "Operations/Bad.org",
      line: 9,
      title: "Invalid handle item",
      todo: "TODO",
      properties: { TID: "550e8400-e29b-41d4-a716-446655440000", SECRET: "NeverMatch99" },
    },
  ];

  const hits = rankTasks(tasks, "t042", 10);
  assert.deepEqual(
    hits.map((t) => `${t.path}:${t.line}`),
    [
      "Operations/Runbook.org:2",
      "Client Work/Delivery.org:4",
      "Notes/General.org:2",
      "Notes/General.org:5",
      "Notes/General.org:8",
      "Operations/Next.org:3",
    ],
    "exact TID references lead (both duplicates in order), then exact title, prefix, word, and TID prefix",
  );

  // Whitespace-padded and multi-term queries work cleanly.
  assert.equal(rankTasks(tasks, "  T042  ", 2)[0]!.path, "Operations/Runbook.org");
  assert.deepEqual(
    rankTasks(tasks, "T042 audit", 5).map((t) => t.title),
    ["Audit failover logs"],
  );
  assert.ok(
    rankTasks(tasks, "042", 10).some((t) => t.path === "Operations/Runbook.org"),
    "substring of valid TID still finds the task",
  );

  // Private properties and invalid TIDs never match.
  for (const hidden of ["PrivateOwnerX9", "PrivateTokenZ88", "DuplicateSecret66", "550e8400", "NeverMatch99"]) {
    assert.deepEqual(rankTasks(tasks, hidden, 10), [], `rankTasks must not match ${hidden}`);
  }
});

test("duplicate TID tasks stay distinct in taskId, Search trail, and relocateTask", () => {
  const first = { path: "Operations/Runbook.org", line: 2, title: "Verify failover checklist", properties: { TID: "T042" } };
  const second = { path: "Client Work/Delivery.org", line: 4, title: "Audit failover logs", properties: { TID: "T042" } };
  assert.notEqual(taskId(first), taskId(second));

  const trail = startTrail("T042", false, [
    { key: `task:${taskId(first)}`, path: first.path, line: first.line, title: first.title, id: taskId(first) },
    { key: `task:${taskId(second)}`, path: second.path, line: second.line, title: second.title, id: taskId(second) },
  ], `task:${taskId(first)}`)!;
  assert.equal(trail.entries.length, 2);
  assert.equal(trailPosition(trail).label, "1 of 2");
  assert.equal(trailPosition(trail).next?.path, second.path);
  clearTrail();

  // Relocation uses (path, line, title), never guessing another file that shares TID.
  assert.deepEqual(relocateTask(first, [second]), { state: "gone" });
  assert.deepEqual(relocateTask(first, [{ ...first, line: 9 }, second]), { state: "line", line: 9 });
});

test("safety guardrails: h() only (#3), no TID writes, 44px copy target, and scoped styles", () => {
  const root = join(import.meta.dirname, "..");
  const tasksUi = readFileSync(join(root, "web", "ui", "rooms-tasks.ts"), "utf8");
  const searchUi = readFileSync(join(root, "web", "ui", "rooms-search.ts"), "utf8");
  const tasksCss = readFileSync(join(root, "web", "styles", "rooms-tasks.css"), "utf8");
  const searchCss = readFileSync(join(root, "web", "styles", "rooms-search.css"), "utf8");

  for (const [name, src] of [["rooms-tasks.ts", tasksUi], ["rooms-search.ts", searchUi]] as const) {
    assert.doesNotMatch(src, /\.innerHTML\b|insertAdjacentHTML|DOMParser/, `${name} uses h() only (#3)`);
  }
  assert.doesNotMatch(tasksUi, /\/api\/tasks\/(?:action|batch)[\s\S]{0,400}\b(?:tid|properties)\b/, "never sends TID or properties in task write payloads");
  assert.match(tasksCss, /\.rt-ref-copy[\s\S]*min-width:\s*var\(--tap\)/);
  assert.match(tasksCss, /\.rt-ref-copy[\s\S]*min-height:\s*var\(--tap\)/);
  assert.match(tasksCss, /\.rooms-tasks\s+\.rt-ref\b/);
  assert.match(searchCss, /:root\[data-rooms~="search"\]\s+\.rs-task-ref\b/);
});
