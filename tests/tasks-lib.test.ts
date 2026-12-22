/** Pure task formatting helpers. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isOrgHeadingTask, matchesTaskQuery, taskKey, taskTag } from "../web/lib/tasks.ts";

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
