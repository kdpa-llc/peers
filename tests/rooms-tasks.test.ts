/** Rooms Tasks: vault-tz date groups, filters, eligibility, delete preview, outcomes & guardrails (SPEC §5). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildBatchOutcome,
  classifyMutationError,
  countDateBuckets,
  DEFAULT_TASK_FILTERS,
  describeBatchActionReview,
  dueLabel,
  filterTasks,
  formatAbsoluteDate,
  formatVaultHeadingDate,
  groupTasksByDate,
  hasActiveTaskFilters,
  inspectTaskDeletionImpact,
  orgDateLabel,
  partitionBatchEligibility,
  postponePresets,
  postponePresetsForToday,
  revalidateFailedItems,
  selectionFormatSummary,
  selectionScopeLabel,
  shiftIsoDate,
  taskDateMeta,
  taskListScope,
  taskScheduleField,
  vaultTodayIso,
} from "../web/lib/tasks.ts";
import { roomsEnabled } from "../web/lib/rooms.ts";
import type { TaskView } from "../web/types.ts";

function makeTask(overrides: Partial<TaskView>): TaskView {
  return {
    path: "Projects/Kitchen/Tasks.org",
    line: 2,
    title: "Book the tiler",
    done: false,
    todo: "NEXT",
    level: 1,
    bot_id: "bot-kitchen",
    bot: "Kitchen Renovation",
    ...overrides,
  };
}

test("contract #20: row and file limits qualify Tasks even when the scanned files have no open tasks", () => {
  const full = { tasks: [1, 2], total: 2, truncated: false };
  assert.deepEqual(taskListScope(full), { count: "2 open", note: "" });
  const partial = { ...full, truncated: true, task_file_limit: 2000 };
  assert.match(taskListScope(partial).note, /2,000 most recently changed files/);
  assert.equal(taskListScope(partial).count, "2 found");
  const none = taskListScope({ ...partial, tasks: [], total: 0 });
  assert.match(none.note, /checked for tasks/);
  assert.doesNotMatch(none.note, /Filters|0 of 0/);
  assert.equal(taskListScope({ ...partial, total: 8 }).count, "2 of 8 found");
  assert.match(taskListScope({ ...partial, total: 8 }).note, /2,000 .*first 2 of 8/);
  const older = taskListScope({ ...full, truncated: true });
  assert.match(older.note, /Some files were not checked/);
});

test("rooms-tasks: vaultTodayIso and date groups respect vault timezone and midnight rollover", () => {
  // 2026-12-11T23:30:00Z is Fri 11 Dec in UTC, Sat 12 Dec in Asia/Tokyo, Fri 11 Dec in America/Los_Angeles.
  const instant = new Date("2026-12-11T23:30:00.000Z");
  const utcToday = vaultTodayIso(instant, "UTC");
  const tokyoToday = vaultTodayIso(instant, "Asia/Tokyo");
  const laToday = vaultTodayIso(instant, "America/Los_Angeles");

  assert.equal(utcToday, "2026-12-11");
  assert.equal(tokyoToday, "2026-12-12");
  assert.equal(laToday, "2026-12-11");
  assert.equal(formatVaultHeadingDate(utcToday), "Friday 11 December");
  assert.equal(formatVaultHeadingDate(tokyoToday), "Saturday 12 December");

  const tasks: TaskView[] = [
    makeTask({ title: "Order soil", line: 2, deadline: "2026-12-10", date: "2026-12-10" }),
    makeTask({ title: "Book the tiler", line: 4, scheduled: "2026-12-11", date: "2026-12-11" }),
    makeTask({ title: "Call Mum", line: 6, scheduled: "2026-12-12", date: "2026-12-12" }),
    makeTask({ title: "Next week check", line: 8, scheduled: "2026-12-18", date: "2026-12-18" }),
    makeTask({ title: "Far future", line: 10, scheduled: "2026-12-25", date: "2026-12-25" }),
    makeTask({ title: "Write the launch email", path: "Projects/Web/Launch plan.md", line: 5, todo: undefined, level: undefined }),
  ];

  // In UTC (Fri 11 Dec): 10th overdue, 11th today, 12th & 18th next7 (<= +7d), 25th & checkbox later.
  const utcGroups = groupTasksByDate(tasks, utcToday);
  assert.deepEqual(
    utcGroups.map((g) => [g.id, g.tasks.map((t) => t.title)]),
    [
      ["overdue", ["Order soil"]],
      ["today", ["Book the tiler"]],
      ["next7", ["Call Mum", "Next week check"]],
      ["later", ["Far future", "Write the launch email"]],
    ],
  );

  // In Tokyo (Sat 12 Dec — past midnight): 11th becomes overdue, 12th becomes today!
  const tokyoGroups = groupTasksByDate(tasks, tokyoToday);
  assert.deepEqual(
    tokyoGroups.map((g) => [g.id, g.tasks.map((t) => t.title)]),
    [
      ["overdue", ["Order soil", "Book the tiler"]],
      ["today", ["Call Mum"]],
      ["next7", ["Next week check"]],
      ["later", ["Far future", "Write the launch email"]],
    ],
  );

  // dueLabel & postponePresets also honour explicit vault tz while keeping legacy defaults.
  assert.equal(dueLabel("2026-12-11", instant, "UTC")?.overdue, false);
  assert.equal(dueLabel("2026-12-11", instant, "Asia/Tokyo")?.overdue, true);
  assert.equal(postponePresets(instant, "UTC")[0]!.date, "2026-12-12");
  assert.equal(postponePresets(instant, "Asia/Tokyo")[0]!.date, "2026-12-13");
  assert.equal(formatAbsoluteDate("2027-01-05", "2026-12-11"), "Tue 5 Jan 2027");
  assert.equal(shiftIsoDate("2026-12-31", 1), "2027-01-01");
});

test("rooms-tasks: preserves deadline vs scheduled distinction and never invents dates for checkboxes", () => {
  const today = "2026-12-11";

  const bothDates = makeTask({
    title: "Order soil",
    scheduled: "2026-12-09",
    deadline: "2026-12-14",
    date: "2026-12-14",
  });
  const bothMeta = taskDateMeta(bothDates, today);
  assert.equal(bothMeta.effectiveField, "deadline");
  assert.equal(bothMeta.effectiveDate, "2026-12-14");
  assert.equal(bothMeta.deadlineIso, "2026-12-14");
  assert.equal(bothMeta.scheduledIso, "2026-12-09");
  assert.equal(bothMeta.bucket, "next7");
  assert.equal(bothMeta.rowLabel, "Due Mon 14 Dec");
  assert.equal(bothMeta.lateLabel, undefined);
  assert.equal(taskScheduleField(bothDates), "deadline");

  const scheduledOnly = makeTask({
    title: "Book the tiler",
    scheduled: "2026-12-11",
    date: "2026-12-11",
  });
  const schedMeta = taskDateMeta(scheduledOnly, today);
  assert.equal(schedMeta.effectiveField, "scheduled");
  assert.equal(schedMeta.bucket, "today");
  assert.equal(schedMeta.rowLabel, "Scheduled today");
  assert.equal(taskDateMeta(makeTask({ title: "Pay rent", deadline: today, date: today }), today).rowLabel, "Due today");

  // An overdue row leads with how late it is and keeps the exact date.
  const late = taskDateMeta(makeTask({ title: "Order grout", deadline: "2026-12-09", date: "2026-12-09" }), today);
  assert.equal(late.lateLabel, "2 days late");
  assert.equal(late.rowLabel, "2 days late · Wed 9 Dec");
  assert.equal(late.reviewLabel, "Deadline overdue since Wed 9 Dec");
  const missed = taskDateMeta(makeTask({ title: "Call Mum", scheduled: "2026-12-10", date: "2026-12-10" }), today);
  assert.equal(missed.rowLabel, "Scheduled 1 day ago · Thu 10 Dec");
  // Calendar days, not elapsed hours, across a clock change and a year end.
  assert.equal(taskDateMeta(makeTask({ title: "x", deadline: "2026-03-28", date: "2026-03-28" }), "2026-03-30").lateLabel, "2 days late");
  assert.equal(taskDateMeta(makeTask({ title: "x", deadline: "2025-12-31", date: "2025-12-31" }), "2026-01-01").rowLabel, "1 day late · Wed 31 Dec 2025");
  assert.match(schedMeta.reviewLabel, /Fri 11 Dec/);
  assert.equal(taskScheduleField(scheduledOnly), "scheduled");

  const undatedOrg = makeTask({ title: "Plan shed", todo: "TODO" });
  const undatedOrgMeta = taskDateMeta(undatedOrg, today);
  assert.equal(undatedOrgMeta.effectiveDate, undefined);
  assert.equal(undatedOrgMeta.bucket, "later");
  assert.equal(undatedOrgMeta.rowLabel, "Undated");
  assert.equal(taskScheduleField(undatedOrg), "new_scheduled");

  const mdCheckbox = makeTask({
    path: "Projects/Web/Launch plan.md",
    title: "Write the launch email",
    todo: undefined,
    level: undefined,
  });
  const boxMeta = taskDateMeta(mdCheckbox, today);
  assert.equal(boxMeta.effectiveDate, undefined);
  assert.equal(boxMeta.effectiveField, null);
  assert.equal(boxMeta.overdue, false);
  assert.equal(boxMeta.bucket, "later");
  assert.equal(boxMeta.rowLabel, "Checkbox");
  assert.equal(taskScheduleField(mdCheckbox), null);
});

test("rooms-tasks: independent project, type, state, date, and search filters plus truthful scope labels", () => {
  const today = "2026-12-11";
  const tasks: TaskView[] = [
    makeTask({ title: "Order soil", bot_id: "bot-garden", bot: "Garden", path: "Projects/Garden/Tasks.org", todo: "NEXT", deadline: "2026-12-05", date: "2026-12-05" }),
    makeTask({ title: "Waiting quote", bot_id: "bot-garden", bot: "Garden", path: "Projects/Garden/Tasks.org", line: 5, todo: "WAITING", scheduled: "2026-12-11", date: "2026-12-11" }),
    makeTask({ title: "Write launch email", bot_id: "bot-web", bot: "Web", path: "Projects/Web/Launch plan.md", line: 3, todo: undefined, level: undefined }),
    makeTask({ title: "Someday idea", bot_id: "bot-web", bot: "Web", path: "Projects/Web/Tasks.org", line: 7, todo: "SOMEDAY" }),
  ];
  const byBot = (t: TaskView, botId: string) => t.bot_id === botId;

  assert.equal(hasActiveTaskFilters(DEFAULT_TASK_FILTERS), false);

  const onlyBoxes = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, kind: "checkbox" }, today, byBot);
  assert.deepEqual(onlyBoxes.map((t) => t.title), ["Write launch email"]);

  const gardenOrg = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, botId: "bot-garden", kind: "org" }, today, byBot);
  assert.equal(gardenOrg.length, 2);
  assert.deepEqual(countDateBuckets(gardenOrg, today), { all: 2, overdue: 1, today: 1, next7: 0, later: 0 });

  const waitingOnly = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, state: "waiting" }, today, byBot);
  assert.deepEqual(waitingOnly.map((t) => t.title), ["Waiting quote"]);

  const otherState = filterTasks(tasks, { ...DEFAULT_TASK_FILTERS, state: "other" }, today, byBot);
  assert.deepEqual(otherState.map((t) => t.title), ["Someday idea"]);

  // Truthful group / visible selection labels never call a filtered or truncated view "Select all"
  assert.equal(selectionScopeLabel({ count: 4, allSelected: false, filtered: false, truncated: false }), "Select all 4");
  assert.equal(selectionScopeLabel({ count: 2, allSelected: false, filtered: true, truncated: false }), "Select 2 matching");
  assert.equal(selectionScopeLabel({ count: 500, allSelected: false, filtered: false, truncated: true }), "Select 500 shown");
  assert.equal(
    selectionScopeLabel({ count: 2, allSelected: false, groupLabel: "Today", filtered: true, truncated: false }),
    "Select 2 matching in Today",
  );
  assert.equal(selectionFormatSummary(tasks), "3 Org headings and 1 checkbox selected.");
});

test("rooms-tasks: mixed eligibility review names skipped checkboxes, exact dates, repeaters, and zero-eligible cases", () => {
  const today = "2026-12-11";
  const tomorrow = postponePresetsForToday(today)[0]!.date;
  assert.equal(tomorrow, "2026-12-12");

  const tiler = makeTask({ title: "Book the tiler", path: "Projects/Kitchen/Tasks.org", line: 2, scheduled: "2026-12-11", date: "2026-12-11" });
  const email = makeTask({ title: "Write the launch email", path: "Projects/Web/Launch plan.md", line: 8, todo: undefined, level: undefined });
  const mum = makeTask({ title: "Call Mum about Sunday", path: "Areas/Family/Tasks.org", line: 4, deadline: "2026-12-17", date: "2026-12-17", repeater: "+1w" });

  // Mixed schedule: 2 Org headings eligible (one scheduled, one deadline), 1 checkbox skipped
  const sched = partitionBatchEligibility([tiler, email, mum], { kind: "postpone", date: tomorrow }, today);
  assert.equal(sched.eligible.length, 2);
  assert.equal(sched.skipped.length, 1);
  assert.equal(sched.eligible[0]!.detail, "Moves scheduled date to Sat 12 Dec");
  assert.equal(sched.eligible[1]!.detail, "Moves deadline to Sat 12 Dec");
  assert.equal(sched.skipped[0]!.task.title, "Write the launch email");
  assert.match(sched.skipped[0]!.reason, /Launch plan\.md/);

  const review = describeBatchActionReview({ kind: "postpone", date: tomorrow }, 2, 3, today);
  assert.equal(review.heading, "Move 2 of 3 tasks?");
  assert.equal(review.commitLabel, "Move 2 to Sat 12 Dec");

  // None eligible: only checkboxes selected for scheduling
  const noneSched = partitionBatchEligibility([email], { kind: "postpone", date: tomorrow }, today);
  assert.equal(noneSched.eligible.length, 0);
  assert.equal(noneSched.skipped.length, 1);

  // Clear date skips both checkboxes and already-undated Org headings
  const undatedOrg = makeTask({ title: "Undated heading", line: 9, todo: "TODO" });
  const clear = partitionBatchEligibility([tiler, undatedOrg, email], { kind: "postpone", date: null }, today);
  assert.deepEqual(clear.eligible.map((e) => e.task.title), ["Book the tiler"]);
  assert.deepEqual(clear.skipped.map((s) => s.task.title), ["Undated heading", "Write the launch email"]);

  // Done flags repeating Org task honestly
  const doneElig = partitionBatchEligibility([mum, email], { kind: "done" }, today);
  assert.equal(doneElig.eligible[0]!.repeating, true);
  assert.match(doneElig.eligible[0]!.detail, /advances/i);
  assert.equal(doneElig.eligible[1]!.repeating, undefined);
});

test("rooms-tasks: inspectTaskDeletionImpact detects nested Org subtrees, indented checkbox lines, and stale moves", () => {
  const orgSource = [
    "#+TITLE: Work",
    "* TODO Simple leaf",
    "* TODO Big project",
    "SCHEDULED: <2026-12-11 Fri>",
    ":PROPERTIES:",
    ":ID: abc",
    ":END:",
    "Note line 1",
    "Note line 2",
    "Note line 3",
    "** TODO Subtask",
  ].join("\n") + "\n";

  const leaf = inspectTaskDeletionImpact(orgSource, "Work.org", 2, "Simple leaf", true);
  assert.equal(leaf.found, true);
  assert.equal(leaf.needsForce, false);
  assert.equal(leaf.summary, null);

  const big = inspectTaskDeletionImpact(orgSource, "Work.org", 3, "Big project", true);
  assert.equal(big.found, true);
  assert.equal(big.childHeadings, 1);
  assert.equal(big.bodyLines, 3);
  assert.equal(big.needsForce, true);
  assert.match(big.summary ?? "", /1 subheading and 3 lines of notes/);

  const stale = inspectTaskDeletionImpact(orgSource, "Work.org", 2, "Renamed heading", true);
  assert.equal(stale.found, false);

  const mdSource = [
    "# Kitchen",
    "- [ ] Parent item",
    "  - [ ] Nested child 1",
    "  - Nested detail 2",
    "- [ ] Sibling item",
  ].join("\n") + "\n";

  const nestedBox = inspectTaskDeletionImpact(mdSource, "Kitchen.md", 2, "Parent item", false);
  assert.equal(nestedBox.found, true);
  assert.equal(nestedBox.nestedLines, 2);
  assert.equal(nestedBox.needsForce, true);
  assert.match(nestedBox.summary ?? "", /2 indented lines/);

  const plainBox = inspectTaskDeletionImpact(mdSource, "Kitchen.md", 5, "Sibling item", false);
  assert.equal(plainBox.found, true);
  assert.equal(plainBox.nestedLines, 0);
  assert.equal(plainBox.needsForce, false);
});

test("rooms-tasks: batch outcomes separate confirmed, skipped, failed, needs_confirm, and unknown; never retry unknown or replay successes", () => {
  const today = "2026-12-11";
  const a = makeTask({ title: "Book the tiler", path: "A.org", line: 2 });
  const b = makeTask({ title: "Call Mum", path: "B.org", line: 4 });
  const c = makeTask({ title: "Locked item", path: "C.org", line: 6 });
  const box = makeTask({ title: "Write launch email", path: "Plan.md", line: 3, todo: undefined, level: undefined });

  // 1. Mixed partial outcome: 2 confirmed, 1 skipped, 1 confirmed failure
  const partial = buildBatchOutcome({
    action: { kind: "postpone", date: "2026-12-12" },
    sent: [a, b, c],
    skipped: [{ task: box, reason: "Checkbox has no date." }],
    response: {
      applied: 2,
      repeated: 0,
      needs_confirm: [],
      failed: [{ path: "C.org", line: 6, title: "Locked item", error: "This page is read-only." }],
      undo: [
        { path: "A.org", n: 1, hash: "h1" },
        { path: "B.org", n: 2, hash: "h2" },
      ],
    },
    todayIso: today,
  });

  assert.equal(partial.confirmed.length, 2);
  assert.equal(partial.skipped.length, 1);
  assert.equal(partial.failed.length, 1);
  assert.equal(partial.unknown.length, 0);
  assert.equal(partial.safeUndoAvailable, true);
  assert.equal(partial.headline, "2 moved · 1 unchanged · 1 failed");

  // 2. Missing undo snapshot for one touched file disables safe automatic undo honestly
  const incompleteUndo = buildBatchOutcome({
    action: { kind: "done" },
    sent: [a, b],
    skipped: [],
    response: {
      applied: 2,
      repeated: 0,
      needs_confirm: [],
      failed: [],
      undo: [{ path: "A.org", n: 1, hash: "h1" }],
    },
    todayIso: today,
  });
  assert.equal(incompleteUndo.safeUndoAvailable, false);
  assert.match(incompleteUndo.undoNote, /No safe automatic reversal/);

  // 3. Discrepancy in server applied count -> never fabricates confirmation
  const mismatch = buildBatchOutcome({
    action: { kind: "done" },
    sent: [a, b],
    skipped: [],
    response: {
      applied: 1,
      repeated: 0,
      needs_confirm: [],
      failed: [],
      undo: [],
    },
    todayIso: today,
  });
  assert.equal(mismatch.confirmed.length, 0);
  assert.equal(mismatch.unknown.length, 2);
  assert.equal(mismatch.safeUndoAvailable, false);

  // 4. Transport/timeout failure -> unknown (no blind retry, no optimistic success)
  assert.equal(classifyMutationError({ status: 409, message: "Read-only" }).kind, "failed");
  assert.equal(classifyMutationError({ status: 504, message: "request timed out" }).kind, "unknown");
  assert.equal(classifyMutationError(new TypeError("Failed to fetch")).kind, "unknown");

  const dropped = buildBatchOutcome({
    action: { kind: "done" },
    sent: [a, b],
    skipped: [],
    error: new TypeError("Failed to fetch"),
    todayIso: today,
  });
  assert.equal(dropped.confirmed.length, 0);
  assert.equal(dropped.failed.length, 0);
  assert.equal(dropped.unknown.length, 2);
  assert.equal(dropped.safeUndoAvailable, false);
  assert.match(dropped.undoNote, /Do not retry blindly/);

  // 5. Revalidating confirmed failures keeps only still-open tasks (updating shifted line) and drops closed ones
  const shiftedC = makeTask({ title: "Locked item", path: "C.org", line: 9 });
  const { retryable, dropped: droppedRetry } = revalidateFailedItems([c, a], [shiftedC]);
  assert.deepEqual(retryable.map((t) => [t.title, t.line]), [["Locked item", 9]]);
  assert.deepEqual(droppedRetry.map((d) => d.task.title), ["Book the tiler"]);
});

test("rooms-tasks: opt-in flag stays disabled by default and UI/CSS preserve safety & tap target rules", () => {
  assert.equal(roomsEnabled("tasks"), false, "disabled route keeps legacy Tasks unchanged");

  const uiCode = readFileSync(join(import.meta.dirname, "..", "web", "ui", "rooms-tasks.ts"), "utf8");
  assert.doesNotMatch(uiCode, /\.innerHTML\b|insertAdjacentHTML|DOMParser/, "builds DOM with h() only (#3)");

  const css = readFileSync(join(import.meta.dirname, "..", "web", "styles", "rooms-tasks.css"), "utf8");
  assert.match(css, /\.rooms-tasks\s+\.rt-check[\s\S]*min-width:\s*var\(--tap\)/);
  assert.match(css, /\.rooms-tasks\s+\.rt-check[\s\S]*min-height:\s*var\(--tap\)/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/);
});

test("Org dates read as plain dates and keep times and repeaters", () => {
  const now = new Date(2026, 11, 11, 12);
  assert.equal(orgDateLabel("2026-12-14 Mon", now), "Mon 14 Dec");
  assert.equal(orgDateLabel("2026-12-14 Mon 09:30 +1w", now), "Mon 14 Dec · 09:30 +1w");
  assert.equal(orgDateLabel("2026-12-14 +1m -3d", now), "Mon 14 Dec · +1m -3d");
  assert.equal(orgDateLabel("2027-01-04 Mon", now), "Mon 4 Jan 2027");
  assert.equal(orgDateLabel("2026-12-14 seg. 09:30", now), "Mon 14 Dec · 09:30", "a weekday may be abbreviated with a full stop");
  // Anything that is not a real date stays as the source wrote it.
  assert.equal(orgDateLabel("2026-02-31 Tue", now), "2026-02-31 Tue");
  assert.equal(orgDateLabel("next week", now), "next week");
});
