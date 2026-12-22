import assert from "node:assert/strict";
import test from "node:test";
import { finishNeeds, needsIndex, needsKey, reviewSummary, recordNeedsRead, settleNeed, startNeeds, stepNeeds, syncNeeds } from "../web/lib/needs.ts";

const [ask, reply, failure, later] = ["ask", "reply", "failure", "later"].map((key) => ({ key }));
const oldReply = { key: "old", reply: { threadId: "thread", at: "2026-12-03T00:00:01Z" } };
const newReply = { key: "newer", reply: { threadId: "thread", at: "2026-12-03T00:00:02Z" } };

test("Needs you leaves its empty and finished screens in place when another item arrives", () => {
  const empty = startNeeds<{ key: string }>([]);
  assert.equal(syncNeeds(empty, [ask!]), empty);
  const finished = stepNeeds(startNeeds([ask!]), 1);
  const updated = syncNeeds(finished, [ask!, later!]);
  assert.equal(updated.current, null);
  assert.equal(updated.finished, true);
  assert.equal(updated.entries, finished.entries);
  assert.equal(reviewSummary(updated), reviewSummary(finished));
  assert.deepEqual(startNeeds([ask!, later!]).entries.map(({ item }) => item.key), ["ask", "later"]);
});

test("Needs you starts in Home order and appends arrivals without moving the current item", () => {
  const opened = startNeeds([ask!, reply!, failure!]);
  const after = syncNeeds(opened, [later!, failure!, reply!, ask!]);
  assert.equal(after.current, "ask");
  assert.deepEqual(after.entries.map(({ item }) => item.key), ["ask", "reply", "failure", "later"]);
  assert.equal(needsIndex(after), 0);
});

test("Needs you skips an item settled elsewhere and keeps the item being shown", () => {
  const opened = startNeeds([ask!, reply!, failure!]);
  const after = syncNeeds(opened, [failure!]);
  assert.equal(after.current, "ask");
  assert.deepEqual(after.entries[0]?.result, { kind: "settled" });
  assert.equal(stepNeeds(after, 1).current, "failure");
  assert.deepEqual(stepNeeds(after, 1).entries.map(({ item }) => item.key), ["ask", "failure"]);
  assert.equal(stepNeeds(after, -1), after);
});

test("Needs you changes the first number only when the owner steps", () => {
  const third = stepNeeds(stepNeeds(startNeeds([ask!, reply!, failure!]), 1), 1);
  const changed = syncNeeds(third, [reply!, failure!, later!]);
  assert.equal(needsIndex(changed), 2);
  assert.deepEqual(changed.entries.map(({ item }) => item.key), ["ask", "reply", "failure", "later"]);
  const previous = stepNeeds(changed, -1);
  assert.equal(needsIndex(previous), 1);
  const skipped = stepNeeds(previous, -1);
  assert.equal(skipped.current, "reply");
  assert.equal(needsIndex(skipped), 0);
  assert.deepEqual(skipped.entries.map(({ item }) => item.key), ["reply", "failure", "later"]);
});

test("Needs you keeps the same place when resuming the queue", () => {
  const viewed = stepNeeds(startNeeds([ask!, reply!, failure!]), 1);
  const returned = syncNeeds(viewed, [ask!, failure!, later!]);
  assert.equal(returned.current, "reply");
  assert.equal(needsIndex(returned), 1);
  assert.deepEqual(returned.entries[1]?.result, { kind: "settled" });
});

test("Needs you steps back from the finished screen to the last item in the visit", () => {
  const finished = stepNeeds(stepNeeds(startNeeds([ask!, reply!]), 1), 1);
  const updated = syncNeeds(finished, [ask!, reply!, later!]);
  assert.equal(stepNeeds(updated, 1), updated);
  const last = stepNeeds(updated, -1);
  assert.equal(last.current, "reply");
  assert.equal(last.finished, false);
  assert.equal(needsIndex(last), 1);
  assert.equal(syncNeeds(last, [ask!, reply!, later!]).entries.length, 2);
});

test("Needs you honors Finish when a new item arrived after the button appeared", () => {
  const withArrival = syncNeeds(startNeeds([ask!]), [ask!, later!]);
  const finished = finishNeeds(withArrival);
  assert.equal(finished.current, null);
  assert.equal(reviewSummary(finished), "0 answered · 0 read · 2 still pending");
  assert.equal(stepNeeds(finished, -1).current, "ask");
});

test("Needs you counts what this visit did and keeps skipped needs for later", () => {
  let queue = startNeeds([ask!, reply!, failure!, later!]);
  queue = settleNeed(queue, "ask", { kind: "answered", choice: "Yes" });
  queue = stepNeeds(queue, 1);
  queue = settleNeed(queue, "reply", { kind: "read" });
  queue = syncNeeds(queue, [later!]);
  assert.equal(stepNeeds(queue, -1).current, "ask");
  queue = stepNeeds(stepNeeds(queue, 1), 1);
  assert.equal(queue.finished, true);
  assert.equal(reviewSummary(queue), "1 answered · 1 read · 1 still pending");
});

test("Needs you keeps an older reply visible and appends a newer reply without marking either read", () => {
  const initial = startNeeds([oldReply, failure!]);
  const changed = syncNeeds(initial, [newReply, failure!]);
  assert.equal(changed.current, "old");
  assert.deepEqual(changed.entries.map(({ item, result }) => [item.key, result?.kind]), [
    ["old", "newer-reply"], ["failure", undefined], ["newer", undefined],
  ]);
  assert.equal(reviewSummary(changed), "0 answered · 0 read · 2 still pending");
  assert.equal(recordNeedsRead(changed, { threadId: "thread", at: "earlier" }), changed);
  const read = recordNeedsRead(changed, newReply.reply);
  assert.equal(reviewSummary(read), "0 answered · 1 read · 1 still pending");
  assert.equal(read.entries[0]?.result?.kind, "newer-reply");
});

test("Needs you skips a superseded reply that was offscreen when the newer reply arrived", () => {
  const initial = startNeeds([ask!, oldReply]);
  const changed = syncNeeds(initial, [ask!, newReply]);
  assert.equal(changed.current, "ask");
  assert.deepEqual(changed.entries[1], { item: oldReply, unavailable: true });
  assert.equal(stepNeeds(changed, 1).current, "newer");
});

test("Needs you keeps credit for a reply already read when a newer reply arrives", () => {
  const read = recordNeedsRead(startNeeds([oldReply]), oldReply.reply);
  const changed = syncNeeds(read, [newReply]);
  assert.deepEqual(changed.entries[0]?.result, { kind: "read" });
  assert.equal(reviewSummary(changed), "0 answered · 1 read · 1 still pending");
});

test("Needs you restores an unavailable entry when it becomes live again", () => {
  const initial = startNeeds([ask!, reply!, failure!]);
  const unavailable = syncNeeds(initial, [ask!, failure!]);
  assert.equal(unavailable.entries[1]?.unavailable, true);
  const restored = syncNeeds(unavailable, [ask!, reply!, failure!]);
  assert.equal(stepNeeds(restored, 1).current, "reply");
  assert.equal(reviewSummary(restored), "0 answered · 0 read · 3 still pending");
});

test("Needs you steps backward past an unavailable entry to the preceding item", () => {
  const third = stepNeeds(stepNeeds(startNeeds([ask!, reply!, failure!]), 1), 1);
  const unavailable = syncNeeds(third, [ask!, failure!]);
  const previous = stepNeeds(unavailable, -1);
  assert.equal(previous.current, "ask");
  assert.deepEqual(previous.entries.map(({ item }) => item.key), ["ask", "failure"]);
});

test("Needs you reports zero left when everything was settled elsewhere", () => {
  const settled = syncNeeds(startNeeds([ask!]), []);
  const finished = stepNeeds(settled, 1);
  assert.equal(finished.finished, true);
  assert.equal(reviewSummary(finished), "0 answered · 0 read · 0 still pending");
});

test("Needs you clears the unavailable flag when settling that entry", () => {
  const initial = startNeeds([ask!, reply!]);
  const unavailable = syncNeeds(initial, [ask!]);
  const read = settleNeed(unavailable, "reply", { kind: "read" });
  assert.equal(read.entries[0], unavailable.entries[0]);
  assert.deepEqual(read.entries[1], { item: reply, result: { kind: "read" } });
});

test("Needs you preserves an in-flight answer even when Home no longer lists its question", () => {
  const onReply = stepNeeds(startNeeds([ask!, reply!]), 1);
  const updated = syncNeeds(onReply, [reply!], new Set(["ask"]));
  assert.equal(stepNeeds(updated, -1).current, "ask");
  assert.equal(updated.entries[0]?.result, undefined);
  assert.equal(settleNeed(updated, "ask", { kind: "answered", choice: "Yes" }).entries[0]?.result?.kind, "answered");
});

test("Needs you leaves external settlements out of both totals before and after their turn", () => {
  const initial = startNeeds([ask!, reply!, failure!]);
  const updated = syncNeeds(initial, [failure!]);
  assert.equal(reviewSummary(updated), "0 answered · 0 read · 1 still pending");
  assert.equal(reviewSummary(stepNeeds(updated, 1)), "0 answered · 0 read · 1 still pending");
});

test("Needs you maps the navigation and answer keys only without modifiers, repeats or a field", () => {
  const event = { key: "", repeat: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  for (const [key, action] of Object.entries({
    j: "next", ArrowRight: "next", k: "previous", ArrowLeft: "previous",
    o: "open", Escape: "done", 1: 0, 2: 1, 3: 2,
  })) {
    assert.equal(needsKey({ ...event, key }, false), action);
    assert.equal(needsKey({ ...event, key }, true), null);
    for (const ignored of ["repeat", "altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      assert.equal(needsKey({ ...event, key, [ignored]: true }, false), null);
    }
  }
  assert.equal(needsKey({ ...event, key: "4" }, false), null);
});
