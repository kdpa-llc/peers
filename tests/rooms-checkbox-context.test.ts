/**
 * Rooms UI and helper checks for contract #23 (ADR 0048: unchecked boxes in closed Org sections):
 * - taskClosedHeading / taskClosedHeadingLabel accept exact closed Org keywords on checkboxes only
 * - never applies to Org headings, Markdown files, or malformed/missing hints (older servers)
 * - keeps checkboxes open, undated, and unchanged in counts, existing filters, state, dates, and actions
 * - adds one specific "closed-heading" type filter while keeping "checkbox" inclusive
 * - treats closed_heading as display context only in Search and write/relocation identities
 * - enforces h()-only rendering (#3), narrow-width CSS containment, and untouched legacy views
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pageTasks } from "../src/vault/apps.ts";
import { parseMarkdown } from "../src/vault/markdown.ts";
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
  buildBatchOutcome,
  countDateBuckets,
  DEFAULT_TASK_FILTERS,
  filterTasks,
  groupTasksByDate,
  hasActiveTaskFilters,
  matchesTaskQuery,
  partitionBatchEligibility,
  revalidateFailedItems,
  selectionFormatSummary,
  taskClosedHeading,
  taskClosedHeadingLabel,
  taskDateMeta,
  taskKey,
  taskMatchesState,
  taskMatchesType,
  taskScheduleField,
} from "../web/lib/tasks.ts";
import type { TaskView } from "../web/types.ts";

function makeBox(overrides: Partial<TaskView> = {}): TaskView {
  return {
    path: "Operations/Checklist.org",
    line: 6,
    title: "Archive retired deployment script",
    done: false,
    bot_id: "bot-ops",
    bot: "Operations",
    ...overrides,
  };
}

function makeHeading(overrides: Partial<TaskView> = {}): TaskView {
  return {
    path: "Operations/Checklist.org",
    line: 2,
    title: "Review failover runbook",
    done: false,
    todo: "NEXT",
    level: 1,
    bot_id: "bot-ops",
    bot: "Operations",
    ...overrides,
  };
}

test("contract #23: taskClosedHeading accepts exact closed Org keywords on checkboxes only", () => {
  for (const kw of [
    "DONE",
    "CANCELLED",
    "CANCELED",
    "SHELVED",
    "WONT-FIX",
    "<IMG/ONERROR=1>",
    "SUPER_LONG_CUSTOM_CLOSED_KEYWORD_FOR_NARROW_TOUCH_CHECK",
  ]) {
    const box = makeBox({ closed_heading: kw });
    assert.equal(taskClosedHeading(box), kw, `accepts ${kw}`);
    assert.equal(taskClosedHeadingLabel(box), `Under ${kw}`);
  }

  // Older servers omit closed_heading; invalid or whitespace values are ignored.
  assert.equal(taskClosedHeading(makeBox()), null);
  assert.equal(taskClosedHeadingLabel(makeBox()), null);
  assert.equal(taskClosedHeading(makeBox({ closed_heading: "" })), null);
  assert.equal(taskClosedHeading(makeBox({ closed_heading: "   " })), null);
  assert.equal(taskClosedHeading(makeBox({ closed_heading: "CANCELLED LATER" })), null);
  assert.equal(taskClosedHeading(makeBox({ closed_heading: "DONE\nNEXT" })), null);
  assert.equal(taskClosedHeading(makeBox({ closed_heading: 42 as unknown as string })), null);
  assert.equal(taskClosedHeading(null), null);
  assert.equal(taskClosedHeading(undefined), null);

  // Never applies to Org headings or Markdown files, even if closed_heading is present in a payload.
  assert.equal(taskClosedHeading(makeHeading({ closed_heading: "CANCELLED" })), null);
  assert.equal(taskClosedHeading(makeBox({ todo: "TODO", closed_heading: "CANCELLED" })), null);
  assert.equal(taskClosedHeading(makeBox({ level: 2, closed_heading: "DONE" })), null);
  assert.equal(taskClosedHeading(makeBox({ path: "Notes/Release.md", closed_heading: "DONE" })), null);
  assert.equal(taskClosedHeading(makeBox({ path: "Notes/Release.markdown", closed_heading: "CANCELLED" })), null);
});

test("contract #23: real Org custom keywords, ordinary headings, open children, and Markdown stay faithful", () => {
  const org = [
    "#+TITLE: Operations checklist",
    "#+TODO: TODO NEXT | DONE CANCELLED SHELVED(s) <IMG/ONERROR=1>",
    "",
    "* CANCELLED Retired rollout",
    "- [ ] Archive retired deployment script",
    "** Sub-notes without keyword",
    "- [ ] Review rollback notes under plain subheading",
    "** TODO Active follow-up child",
    "- [ ] Keep active migration monitor running",
    "",
    "* Plain top-level heading",
    "- [ ] Check ordinary org list item",
    "",
    "* SHELVED Deferred migration",
    "- [ ] Export shelved staging snapshot",
    "",
    "* <IMG/ONERROR=1> Unusual keyword section",
    "- [ ] Inspect escaped keyword checkbox",
  ].join("\n") + "\n";

  const orgTasks = pageTasks("Operations/Checklist.org", parseOrg(org).blocks).filter((t) => !t.done);
  const byTitle = new Map(orgTasks.map((t) => [t.title, t] as const));

  assert.equal(taskClosedHeadingLabel(byTitle.get("Archive retired deployment script")), "Under CANCELLED");
  assert.equal(taskClosedHeadingLabel(byTitle.get("Review rollback notes under plain subheading")), "Under CANCELLED");
  assert.equal(taskClosedHeadingLabel(byTitle.get("Active follow-up child")), null);
  assert.equal(taskClosedHeadingLabel(byTitle.get("Keep active migration monitor running")), null);
  assert.equal(taskClosedHeadingLabel(byTitle.get("Check ordinary org list item")), null);
  assert.equal(taskClosedHeadingLabel(byTitle.get("Export shelved staging snapshot")), "Under SHELVED");
  assert.equal(taskClosedHeadingLabel(byTitle.get("Inspect escaped keyword checkbox")), "Under <IMG/ONERROR=1>");

  const md = [
    "# DONE Markdown heading is not Org",
    "- [ ] Publish ordinary markdown checkbox",
  ].join("\n") + "\n";
  const mdTasks = pageTasks("Notes/Release.md", parseMarkdown(md).blocks).filter((t) => !t.done);
  assert.equal(mdTasks.length, 1);
  assert.equal(taskClosedHeadingLabel(mdTasks[0]), null);
});

test("contract #23: closed-heading filter isolates the subset while existing filters, counts, dates, and actions stay unchanged", () => {
  const today = "2026-12-11";
  const orgHeading = makeHeading({ line: 2, title: "Active follow-up child", todo: "TODO", scheduled: "2026-12-11", date: "2026-12-11" });
  const underCancelled = makeBox({ line: 5, title: "Archive retired deployment script", closed_heading: "CANCELLED" });
  const underShelved = makeBox({ line: 14, title: "Export shelved staging snapshot", closed_heading: "SHELVED" });
  const underOpenChild = makeBox({ line: 9, title: "Keep active migration monitor running" });
  const mdBox = makeBox({
    path: "Notes/Release.md",
    line: 2,
    title: "Publish ordinary markdown checkbox",
    bot_id: "bot-notes",
    bot: "Notes",
  });
  const tasks = [orgHeading, underCancelled, underShelved, underOpenChild, mdBox];
  const byBot = (t: TaskView, id: string) => t.bot_id === id;

  // Existing filters and date bucket counts are unchanged; Checkboxes remains inclusive.
  assert.equal(filterTasks(tasks, DEFAULT_TASK_FILTERS, today, byBot).length, 5);
  assert.deepEqual(countDateBuckets(tasks, today), { all: 5, overdue: 0, today: 1, next7: 0, later: 4 });
  assert.deepEqual(
    filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, kind: "org" }, today, byBot).map((t) => t.title),
    ["Active follow-up child"],
  );
  assert.deepEqual(
    filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, kind: "checkbox" }, today, byBot).map((t) => t.title),
    [
      "Archive retired deployment script",
      "Export shelved staging snapshot",
      "Keep active migration monitor running",
      "Publish ordinary markdown checkbox",
    ],
  );

  // Specific type filter selects only checkboxes under closed Org headings.
  const closedFilter = { ...DEFAULT_TASK_FILTERS, kind: "closed-heading" as const };
  assert.equal(hasActiveTaskFilters(closedFilter), true);
  assert.deepEqual(
    filterTasks(tasks, closedFilter, today, byBot).map((t) => t.title),
    ["Archive retired deployment script", "Export shelved staging snapshot"],
  );
  assert.equal(taskMatchesType(orgHeading, "closed-heading"), false);
  assert.equal(taskMatchesType(underOpenChild, "closed-heading"), false);
  assert.equal(taskMatchesType(mdBox, "closed-heading"), false);
  assert.equal(taskMatchesType(underCancelled, "closed-heading"), true);

  // State, date, grouping, and action eligibility keep closed-heading boxes open and undated.
  assert.equal(taskMatchesState(underCancelled, "todo"), true);
  assert.equal(taskMatchesState(underCancelled, "other"), false);
  const meta = taskDateMeta(underCancelled, today);
  assert.equal(meta.effectiveField, null);
  assert.equal(meta.effectiveDate, undefined);
  assert.equal(meta.overdue, false);
  assert.equal(meta.bucket, "later");
  assert.equal(meta.rowLabel, "Checkbox");
  assert.equal(taskScheduleField(underCancelled), null);

  const groups = groupTasksByDate([underCancelled, underShelved], today);
  assert.deepEqual(groups.map((g) => g.id), ["later"]);
  assert.equal(selectionFormatSummary([orgHeading, underCancelled, mdBox]), "1 Org heading and 2 checkboxes selected.");

  const doneElig = partitionBatchEligibility([underCancelled, underShelved], { kind: "done" }, today);
  assert.equal(doneElig.eligible.length, 2);
  assert.equal(doneElig.skipped.length, 0);
  assert.equal(doneElig.eligible[0]!.detail, "Checks off checkbox");

  const deleteElig = partitionBatchEligibility([underCancelled], { kind: "delete" }, today);
  assert.equal(deleteElig.eligible.length, 1);
  assert.equal(deleteElig.skipped.length, 0);

  const postponeElig = partitionBatchEligibility([orgHeading, underCancelled], { kind: "postpone", date: "2026-12-12" }, today);
  assert.deepEqual(postponeElig.eligible.map((e) => e.task.title), ["Active follow-up child"]);
  assert.deepEqual(postponeElig.skipped.map((s) => s.task.title), ["Archive retired deployment script"]);

  const stateElig = partitionBatchEligibility([orgHeading, underCancelled], { kind: "state", todo: "WAITING", todoLabel: "Waiting" }, today);
  assert.deepEqual(stateElig.eligible.map((e) => e.task.title), ["Active follow-up child"]);
  assert.deepEqual(stateElig.skipped.map((s) => s.task.title), ["Archive retired deployment script"]);
});

test("contract #23: closed_heading is display context only in Search and never affects write identity or relocation", () => {
  const plain = makeBox({ line: 5, title: "Archive retired deployment script" });
  const contextual = makeBox({ line: 5, title: "Archive retired deployment script", closed_heading: "CANCELLED" });
  const custom = makeBox({ line: 14, title: "Export shelved staging snapshot", closed_heading: "SHELVED" });

  // Identity is strictly (path, line, title), never closed_heading.
  assert.equal(taskKey(contextual), taskKey(plain));
  assert.equal(taskId(contextual), taskId(plain));
  assert.deepEqual(relocateTask(contextual, [plain]), { state: "same" });
  assert.deepEqual(relocateTask(contextual, [{ ...plain, line: 8 }]), { state: "line", line: 8 });

  const reval = revalidateFailedItems([contextual], [{ ...plain, line: 9 }]);
  assert.deepEqual(reval.retryable.map((t) => [t.title, t.line]), [["Archive retired deployment script", 9]]);
  assert.equal(reval.dropped.length, 0);

  const outcome = buildBatchOutcome({
    action: { kind: "done" },
    sent: [contextual],
    skipped: [],
    response: {
      applied: 1,
      confirmed: [{ path: contextual.path, line: contextual.line, title: contextual.title }],
      repeated: 0,
      needs_confirm: [],
      failed: [],
      undo: [{ path: contextual.path, n: 1, hash: "abc" }],
    },
    todayIso: "2026-12-11",
  });
  assert.equal(outcome.confirmed.length, 1);
  assert.equal(outcome.safeUndoAvailable, true);

  // Display context only: does not turn closed_heading into a matched search keyword or alter ranking.
  assert.equal(matchesTaskQuery(contextual, "CANCELLED"), false);
  assert.equal(matchesTaskQuery(contextual, "CANCELLED", { includeRef: true }), false);
  assert.equal(matchesTaskQuery(contextual, "retired", { includeRef: true }), true);

  const searchTasks: SearchTask[] = [contextual, custom];
  assert.deepEqual(rankTasks(searchTasks, "CANCELLED"), []);
  assert.deepEqual(rankTasks(searchTasks, "SHELVED"), [custom], "matches 'shelved' in title, not closed_heading");
  const archiveHits = rankTasks(searchTasks, "archive");
  assert.equal(archiveHits.length, 1);
  assert.equal(archiveHits[0]!.closed_heading, "CANCELLED", "preserves closed_heading on returned hit");

  // Trail keeps distinct entries per (path, line, title) across checkboxes in the same file.
  const trail = startTrail("checklist", false, [
    { key: `task:${taskId(contextual)}`, path: contextual.path, line: contextual.line, title: contextual.title, id: taskId(contextual) },
    { key: `task:${taskId(custom)}`, path: custom.path, line: custom.line, title: custom.title, id: taskId(custom) },
  ], `task:${taskId(contextual)}`)!;
  assert.equal(trail.entries.length, 2);
  assert.equal(trailPosition(trail).label, "1 of 2");
  clearTrail();
});

test("contract #23 & #3: guardrails for h()-only rendering, no closed_heading writes, narrow fit CSS, and unchanged legacy view", () => {
  const root = join(import.meta.dirname, "..");
  const tasksUi = readFileSync(join(root, "web", "ui", "rooms-tasks.ts"), "utf8");
  const searchUi = readFileSync(join(root, "web", "ui", "rooms-search.ts"), "utf8");
  const legacyTasksUi = readFileSync(join(root, "web", "ui", "tasks.ts"), "utf8");
  const tasksCss = readFileSync(join(root, "web", "styles", "rooms-tasks.css"), "utf8");
  const searchCss = readFileSync(join(root, "web", "styles", "rooms-search.css"), "utf8");

  for (const [name, src] of [["rooms-tasks.ts", tasksUi], ["rooms-search.ts", searchUi]] as const) {
    assert.doesNotMatch(src, /\.innerHTML\b|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment/, `${name} uses h() only (#3)`);
  }
  assert.doesNotMatch(tasksUi, /\/api\/tasks\/(?:action|batch)[\s\S]{0,400}\bclosed_heading\b/, "never sends closed_heading in write payloads");
  assert.match(tasksUi, /Under closed headings/);
  assert.match(tasksUi, /rt-closed-ctx/);
  assert.match(tasksUi, /rt-closed-note/);
  assert.match(searchUi, /rs-task-closed/);

  assert.match(tasksCss, /\.rooms-tasks\s+\.rt-closed-ctx[\s\S]*max-width:/);
  assert.match(tasksCss, /\.rt-detail-closed-row\s+\.rt-closed-ctx[\s\S]*overflow-wrap:\s*anywhere/);
  assert.match(searchCss, /:root\[data-rooms~="search"\]\s+\.rs-task-closed[\s\S]*max-width:\s*100%/);

  assert.doesNotMatch(legacyTasksUi, /closed_heading|rt-closed-ctx/, "legacy Tasks view stays unchanged");
});
