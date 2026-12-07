/** Pure task formatting helpers: taskTag and dueLabel (SPEC S3.5, S3.6, T5.2). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { dueLabel, isOrgHeadingTask, matchesTaskQuery, postponePresets, taskKey, taskTag } from "../web/lib/tasks.ts";

test("taskTag maps keywords to sentence-case labels and tones", () => {
  assert.equal(taskTag(undefined), null);
  assert.equal(taskTag(""), null);
  assert.equal(taskTag("   "), null);
  assert.equal(taskTag("TODO"), null);
  assert.equal(taskTag("todo"), null);
  assert.deepEqual(taskTag("NEXT"), { text: "Next", tone: "next" });
  assert.deepEqual(taskTag("next"), { text: "Next", tone: "next" });
  assert.deepEqual(taskTag("WAITING"), { text: "Waiting", tone: "waiting" });
  assert.deepEqual(taskTag("HOLD"), { text: "Hold", tone: "waiting" });
  assert.deepEqual(taskTag("SOMEDAY"), { text: "Someday", tone: "" });
  assert.deepEqual(taskTag("REVIEW"), { text: "Review", tone: "" });
});

test("dueLabel formats fixed English dates, adds year when different, and flags overdue", () => {
  const now = new Date(2026, 10, 26, 12, 0, 0); // Thu 26 Nov 2026
  assert.equal(dueLabel(undefined, now), null);
  assert.equal(dueLabel("", now), null);
  assert.equal(dueLabel("not-a-date", now), null);
  assert.equal(dueLabel("2026-02-30", now), null);

  assert.deepEqual(dueLabel("2026-11-28", now), { text: "Sat 28 Nov", overdue: false });
  assert.deepEqual(dueLabel("2026-11-26", now), { text: "Thu 26 Nov", overdue: false });
  assert.deepEqual(dueLabel("2026-11-14", now), { text: "Sat 14 Nov", overdue: true });
  assert.deepEqual(dueLabel("2026-12-01", now), { text: "Tue 1 Dec", overdue: false });
  assert.deepEqual(dueLabel("2027-01-05", now), { text: "Tue 5 Jan 2027", overdue: false });
  assert.deepEqual(dueLabel("2025-12-31", new Date(2026, 0, 2, 12, 0, 0)), { text: "Wed 31 Dec 2025", overdue: true });
});

test("postponePresets builds deduplicated relative dates from local today", () => {
  const mon = new Date(2026, 11, 7, 10, 0, 0); // Mon 7 Dec 2026
  const presets = postponePresets(mon);
  assert.equal(presets[0]!.date, "2026-12-08");
  assert.equal(presets[1]!.date, "2026-12-10");
  assert.ok(presets.some((p) => p.label === "Next Monday" && p.date === "2026-12-14"));
  assert.ok(presets.some((p) => p.label === "Next month" && p.date === "2027-01-07"));
  // Deduplicates when Next Monday equals Tomorrow (Sunday).
  const sun = new Date(2026, 11, 6, 10, 0, 0); // Sun 6 Dec 2026
  const sunPresets = postponePresets(sun);
  const dates = sunPresets.map((p) => p.date);
  assert.equal(new Set(dates).size, dates.length);
});

test("matchesTaskQuery, isOrgHeadingTask, and taskKey handle mixed Org and Markdown tasks", () => {
  const orgTask = { path: "Projects/Garden.org", line: 4, title: "Order soil", bot: "Garden", todo: "NEXT", level: 1, tags: ["shopping"] };
  const mdTask = { path: "Projects/Alpha/Plan.md", line: 3, title: "Write copy", bot: "Alpha" };
  assert.equal(isOrgHeadingTask(orgTask), true);
  assert.equal(isOrgHeadingTask(mdTask), false);
  assert.equal(isOrgHeadingTask({ path: "Projects/Garden.org" }), false);
  assert.equal(matchesTaskQuery(orgTask, "soil shopping"), true);
  assert.equal(matchesTaskQuery(orgTask, "garden next"), true);
  assert.equal(matchesTaskQuery(orgTask, "soil plumber"), false);
  assert.notEqual(taskKey(orgTask), taskKey(mdTask));
});
