/** A damaged Org drawer must never swallow a second heading or change its identity. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOrg } from "../src/vault/org.ts";
import { pageTasks } from "../src/vault/apps.ts";
import { applyTaskAction } from "../src/vault/task-actions.ts";
import { inspectTaskDeletionImpact } from "../web/lib/tasks.ts";

const path = "Workshop.org";
const src = [
  "** TODO First",
  ":PROPERTIES:",
  ":TID: A12",
  "Notes that still count",
  "Second line",
  "Third line",
  "** NEXT Second",
  ":PROPERTIES:",
  ":TID: B34",
  ":END:",
  "",
].join("\r\n");

test("a later drawer does not donate its closing marker or TID to a broken drawer", () => {
  const doc = parseOrg(src);
  const tasks = pageTasks(path, doc.blocks);
  assert.deepEqual(tasks.map(t => [t.line, t.properties?.TID, t.title]), [[1, "A12", "First"], [7, "B34", "Second"]]);
  assert.deepEqual(doc.blocks.map(b => [b.t, ...b.line]), [
    ["heading", 1, 1], ["drawer", 2, 3], ["para", 4, 6], ["heading", 7, 7], ["drawer", 8, 10],
  ]);
  const result = applyTaskAction(src, path, { action: "state", line: 7, title: "Second", todo: "WAITING" });
  assert.ok(result.ok);
  assert.equal(result.text, src.replace("** NEXT Second", "** WAITING Second"));
});

test("unclosed drawers retain delete review for the text below them in the client and server", () => {
  const preview = inspectTaskDeletionImpact(src, path, 1, "First", true);
  assert.equal(preview.needsForce, true);
  assert.equal(preview.bodyLines, 5);
  const result = applyTaskAction(src, path, { action: "delete", line: 1, title: "First" });
  assert.ok(!result.ok);
  assert.equal(result.reason, "needs_confirm");
});

test("an unterminated ordinary drawer stops at a child heading and a final broken property remains discoverable", () => {
  const lines = "* TODO Parent\n:LOGBOOK:\nUnfinished log\n** TODO Child\n:PROPERTIES:\n:TID: C56";
  const tasks = pageTasks(path, parseOrg(lines).blocks);
  assert.deepEqual(tasks.map(t => [t.line, t.title, t.properties?.TID]), [[1, "Parent", undefined], [4, "Child", "C56"]]);
});
