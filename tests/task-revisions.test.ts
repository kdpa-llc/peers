import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeVault } from "./helpers.ts";
import { Conflict } from "../src/vault/app.ts";
import { pageTasks } from "../src/vault/apps.ts";
import { sha256 } from "../src/vault/files.ts";
import { parseOrg } from "../src/vault/org.ts";
import { prepareInsert } from "../src/vault/capture.ts";
import { applyTaskAction, appendTask } from "../src/vault/task-actions.ts";
import { classifyMutationError, inspectTaskDeletionImpact, partitionBatchEligibility, revalidateFailedItems, taskReviewMatches, taskSourceHashes } from "../web/lib/tasks.ts";
import { relocateTask } from "../web/lib/rooms-search.ts";

const path = "Projects/Alpha/Launch.org";
const other = "Projects/Alpha/Other.md";
const title = "Check DNS";

test("#25: a stale click on an already closed item cannot complete another task", () => {
  const stale = "* CANCELLED Past\n- [X] Check DNS\n* TODO New\n- [ ] Check DNS\n";
  for (const line of [2, 45]) {
    for (const action of ["delete", "done"] as const) {
      assert.equal(applyTaskAction(stale, path, { line, title, action, force: true }).ok, false);
    }
  }
  const crossKind = "* DONE Check DNS\n- [ ] Check DNS\n";
  assert.equal(applyTaskAction(crossKind, path, { action: "done", line: 1, title }).ok, false);
  const moved = "\n\n- [ ] Check DNS\n";
  const request = { action: "done", line: 1, title } as const;
  assert.equal(applyTaskAction(moved, path, request, { exactOnly: true }).ok, false);
  assert.equal(applyTaskAction(moved, path, request).ok, true, "a unique move still works for old clients");
});

test("#25: versions protect a replacement at the very same line and leave other pages independent", async () => {
  const old = "* CANCELLED Past\r\n- [ ] Check DNS\r\n* TODO New\r\n- [ ] Check DNS\r\n";
  const fx = await makeVault({ files: { [path]: old, [other]: "- [ ] Finish\n" } });
  try {
    const items = fx.app.tasks().tasks;
    const first = items.find(t => t.path === path && t.line === 2)!;
    const rest = items.find(t => t.path === other)!;
    assert.equal(first.source_hash, sha256(Buffer.from(old)));
    assert.equal(first.duplicate_title, true);
    assert.equal(rest.duplicate_title, undefined);
    const replacement = "* TODO New\r\n- [ ] Check DNS\r\n";
    writeFileSync(join(fx.root, path), replacement);
    const expect_hashes = taskSourceHashes(items)!;
    for (const action of ["done", "delete"] as const) {
      assert.throws(() => fx.app.actOnTask({ ...first, action, expect_hashes, force: true }), Conflict);
    }
    const outcome = fx.app.actOnTasksBatch({ items: [first, rest], action: "done", expect_hashes });
    assert.equal(outcome.applied, 1);
    assert.equal(outcome.failed.length, 1);
    assert.match(outcome.failed[0]!.error, /changed/i);
    assert.doesNotMatch(outcome.failed[0]!.error, /deletion/i);
    assert.equal(readFileSync(join(fx.root, other), "utf8"), "- [x] Finish\n");
    assert.equal(readFileSync(join(fx.root, path), "utf8"), replacement);
    assert.equal(revalidateFailedItems([first], outcome.tasks.tasks).retryable.length, 0);
    assert.deepEqual(relocateTask(first, outcome.tasks.tasks), { state: "gone" });
    const newer = outcome.tasks.tasks.find(t => t.path === path && t.title === title)!;
    assert.throws(() => taskSourceHashes([first, newer]), (err: unknown) => {
      assert.equal(classifyMutationError(err).kind, "failed");
      return err instanceof Error && /different revisions/i.test(err.message);
    });
    assert.ok(newer.source_hash && newer.source_hash !== first.source_hash);
    assert.deepEqual(revalidateFailedItems([newer], [{ ...newer, line: 8 }]).retryable.map(t => t.line), [8]);
    assert.equal(revalidateFailedItems([newer], [{ ...newer, todo: "TODO" }]).retryable.length, 0);
    assert.equal(revalidateFailedItems([newer], [{ ...newer, closed_heading: "CANCELLED" }]).retryable.length, 0);
    assert.equal(taskSourceHashes([{ ...first, source_hash: undefined }]), undefined);
    assert.equal(taskReviewMatches(first, newer), false);
    assert.equal(taskReviewMatches(first, newer, true), false);
    assert.equal(taskReviewMatches(first, { ...first }), true);
    const changedFile = { ...newer, source_hash: "5".repeat(64) };
    assert.equal(taskReviewMatches(newer, changedFile), false, "no fresh hash for an old selection");
    assert.equal(taskReviewMatches(newer, changedFile, true), true, "a confirmed failure can revalidate an unchanged unique row");
    assert.equal(taskReviewMatches(newer, { ...changedFile, deadline: "2026-12-14" }, true), false);
    assert.equal(taskReviewMatches(newer, { ...changedFile, source_hash: undefined }, true), false);
  } finally { await fx.close(); }
});

test("#25: the index accounts for closed namesakes before dropping them", async () => {
  const source = "* CANCELLED Old\n- [X] Check DNS\n* TODO Current\n- [ ] Check DNS\n";
  const fx = await makeVault({ files: { [path]: source } });
  try {
    const fresh = fx.app.tasks().tasks.find(t => t.title === title)!;
    assert.equal(fresh.line, 4);
    assert.equal(fresh.duplicate_title, true);
    const original = { ...fresh, line: 2, source_hash: "7".repeat(64), duplicate_title: undefined };
    assert.equal(revalidateFailedItems([original], [fresh]).retryable.length, 0);
    assert.deepEqual(relocateTask(original, [fresh]), { state: "gone" });
    assert.equal(revalidateFailedItems([fresh], [fresh]).retryable.length, 1);
  } finally { await fx.close(); }
});

test("#19 #25: deletion preview and write stop before a sibling below h6", () => {
  const next = "******* TODO Second\r\n- [ ] Keep me\r\n";
  for (const body of ["", "one\r\ntwo\r\nthree\r\n******** TODO Nested\r\n"]) {
    const src = "****** Project\r\n******* TODO First\r\n" + body + next;
    const task = pageTasks(path, parseOrg(src).blocks)[0]!;
    assert.equal(task.level, 7);
    const preview = inspectTaskDeletionImpact(src, path, 2, "First", true);
    assert.equal(preview.childHeadings, body ? 1 : 0);
    assert.equal(preview.needsForce, !!body);
    const out = applyTaskAction(src, path, { action: "delete", line: 2, title: "First", force: preview.needsForce });
    assert.ok(out.ok);
    assert.equal(out.text, "****** Project\r\n" + next);
  }
});

test("#23 #25: an inner heading ends a quoted subtree without ending the surrounding one", () => {
  const src = "* CANCELLED Outer\n#+begin_quote\n* DONE Inside\n- [ ] A\n* Independent\n- [ ] B\n#+end_quote\n- [ ] C\n";
  const boxes = pageTasks(path, parseOrg(src).blocks).filter(t => !t.todo);
  assert.deepEqual(boxes.map(t => [t.title, t.closed_heading]), [["A", "DONE"], ["B", undefined], ["C", "CANCELLED"]]);
});

test("#25: normalized links, formatting, description lists and wrapped tasks preview on the parsed version", async () => {
  const src = "* TODO Check [[https://example.org][release notes]]\n- [ ] Review ~layout~ files\n- [ ] Stage :: scripts\n- [ ] Wrap across\n  two lines\n";
  const md = "- [ ] Check the [preview](https://example.org) twice\n- [ ] Run **full** test\n";
  const fx = await makeVault({ files: { [path]: src, [other]: md } });
  try {
    const tasks = fx.app.tasks().tasks.filter(t => [path, other].includes(t.path));
    assert.equal(tasks.length, 6);
    for (const t of tasks) {
      const text = t.path === path ? src : md;
      const match = t.source_hash === sha256(Buffer.from(text));
      assert.equal(inspectTaskDeletionImpact(text, t.path, t.line, t.title, !!t.todo, match).found, true, t.title);
    }
    assert.equal(inspectTaskDeletionImpact(src, path, 2, "No longer here", false).found, false);
  } finally { await fx.close(); }
});

test("#17 #23 #25: capture, Tasks and a hand edit use exactly the same Org states", async () => {
  const source = ":PROPERTIES:\n:ID: item\n:END:\n#+TODO: DRAFT REVIEW SHIPPED\n* DRAFT Launch\n- [ ] Verify\n";
  const fx = await makeVault({ files: { [path]: source } });
  try {
    const tasks = fx.app.tasks().tasks;
    const t = tasks.find(t => t.title === "Launch")!;
    assert.deepEqual(t.open_keywords, ["DRAFT", "REVIEW"]);
    assert.equal(tasks.find(t => t.title === "Verify")!.open_keywords, undefined);
    const choose = (todo: string) => partitionBatchEligibility([t], {kind: "state", todo, todoLabel: todo}, "2026-12-12");
    assert.equal(choose("NEXT").skipped.length, 1);
    assert.equal(choose("REVIEW").eligible.length, 1);
    const ordinary = { ...t, todo: "TODO", open_keywords: undefined, path: "Other.org" };
    const mixed = partitionBatchEligibility([t, ordinary], { kind: "state", todo: "REVIEW", todoLabel: "REVIEW" }, "2026-12-12");
    assert.deepEqual(mixed.eligible.map(x => x.task), [t]);
    assert.deepEqual(mixed.skipped.map(x => x.task), [ordinary]);
    const target = {line: 5, title: "Launch"};
    for (const todo of ["TODO", "NEXT", "SHIPPED"]) {
      assert.equal(applyTaskAction(source, path, { ...target, action: "state", todo }).ok, false);
      assert.equal(appendTask(source, path, { title: "New", todo }).ok, false);
    }
    const change = applyTaskAction(source, path, { ...target, action: "state", todo: "REVIEW" });
    assert.ok(change.ok);
    assert.equal(change.text, source.replace("* DRAFT", "* REVIEW"));
    const done = applyTaskAction(change.text, path, { ...target, action: "done" });
    assert.ok(done.ok);
    assert.match(done.text, /\* SHIPPED Launch\n/);
    const after = pageTasks(path, parseOrg(done.text).blocks);
    assert.equal(after[0]!.done, true);
    assert.equal(after[1]!.closed_heading, "SHIPPED");
    const added = appendTask(source, path, { title: "New" });
    assert.ok(added.ok);
    const prepared = prepareInsert({ kind: "tasks", path, items: ["New"] }, Buffer.from(source));
    assert.equal(added.text, source + prepared.insert);
    assert.match(added.text, /\* DRAFT New\n$/);
    assert.equal(readFileSync(join(fx.root, path), "utf8"), source);
  } finally { await fx.close(); }
});

test("#25: never fabricate a closed or open state missing from the workflow", () => {
  const active = "#+TODO: TODO DONE | ARCHIVED\n* DONE Review\n- [ ] Steps\n";
  const result = applyTaskAction(active, path, { action: "done", title: "Review", line: 2 });
  assert.ok(result.ok);
  assert.match(result.text, /\* ARCHIVED Review\n/);
  const noDone = "#+TODO: IDEA CHECK |\n* CHECK Review\n";
  assert.equal(applyTaskAction(noDone, path, { action: "done", title: "Review", line: 2 }).ok, false);
  const noOpen = "#+TODO: | FINISHED\n";
  assert.equal(appendTask(noOpen, path, { title: "New" }).ok, false);
  assert.throws(() => prepareInsert({ kind: "tasks", path, items: ["New"] }, Buffer.from(noOpen)), /no open task status/);
});

test("#25: completing a heading uses its own Org sequence and refuses conflicting choices", () => {
  const target = { action: "done", line: 3, title: "Measure" } as const;
  const source = "#+TODO: TODO | DONE\n#+SEQ_TODO: TRY TEST(t) | VALIDATED(v!) STOPPED\n* TEST Measure\n";
  const complete = applyTaskAction(source, path, target);
  assert.ok(complete.ok);
  assert.match(complete.text, /\n\* VALIDATED Measure\nCLOSED:/);
  const props = pageTasks(path, parseOrg(complete.text).blocks);
  assert.deepEqual(props.map(t => [t.todo,t.done]), [["VALIDATED", true]]);
  for (const first of ["#+TODO: TEST | OTHER", "#+TODO: TEST |"]) {
    const res = applyTaskAction(source.replace("#+TODO: TODO | DONE", first), path, target);
    assert.equal(res.ok, false);
    assert.ok(!res.ok && res.reason === "invalid");
  }
});

test("#25: deletion keeps quote boundaries, literal stars and late workflows intact", () => {
  for (const kind of ["QUOTE", "CENTER", "VERSE"]) {
    const src = "* Notes\n#+BEGIN_" + kind + "\n* TODO Quoted task\n#+END_" + kind + "\nReal note 1\n";
    const preview = inspectTaskDeletionImpact(src, path, 3, "Quoted task", true);
    assert.ok(preview.found);
    assert.equal(preview.bodyLines, 0);
    const deleted = applyTaskAction(src, path, { line: 3, action: "delete", title: "Quoted task" });
    assert.ok(deleted.ok);
    assert.equal(deleted.text, src.replace("* TODO Quoted task\n", ""));
  }
  for (const kind of ["QUOTE", "EXAMPLE", "SRC"]) {
    const src = "* TODO Outer\n#+BEGIN_" + kind + "\n* Literal heading\n#+END_" + kind + "\nKeep unless confirmed\n* TODO Next\n";
    const preview = inspectTaskDeletionImpact(src, path, 1, "Outer", true);
    assert.equal(preview.childHeadings, 0);
    assert.equal(preview.bodyLines, 4);
    assert.equal(preview.needsForce, true);
    const request = { action: "delete", line: 1, title: "Outer" } as const;
    const refused = applyTaskAction(src, path, request);
    assert.ok(!refused.ok && refused.reason === "needs_confirm");
    const deleted = applyTaskAction(src, path, { ...request, force: true });
    assert.ok(deleted.ok);
    assert.equal(deleted.text, "* TODO Next\n");
  }
  const workflow = "* DRAFT First\n* DRAFT Second\n  #+TODO: DRAFT REVIEW | SHIPPED\n";
  const change = applyTaskAction(workflow, path, { line: 2, action: "delete", title: "Second" });
  assert.ok(change.ok);
  assert.equal(change.text, workflow.replace("* DRAFT Second\n", ""));
  assert.deepEqual(pageTasks(path, parseOrg(change.text).blocks).map(t => t.title), ["First"]);
  const quotedBox = "#+begin_quote\n- [ ] Original\n  #+end_quote\nOutside\n";
  const preview = inspectTaskDeletionImpact(quotedBox, path, 2, "Original", false);
  assert.equal(preview.nestedLines, 0);
  const deleted = applyTaskAction(quotedBox, path, { line: 2, action: "delete", title: "Original" });
  assert.ok(deleted.ok);
  assert.equal(deleted.text, quotedBox.replace("- [ ] Original\n", ""));
});

test("#25: moving or completing a task edits the indexed planning rows across drawers", () => {
  const heading = "* TODO Water plants\n";
  const drawer = ":PROPERTIES:\n:TID: W72\n:END:\n";
  const scheduled = "SCHEDULED: <2026-12-10 Thu>\n";
  const deadline = "  DEADLINE:  <2026-12-12 Sat 09:00 +1w -2d>\n";
  const after = "Notes\n* TODO Other\nDEADLINE: <2026-12-12 Sat>\n";
  const ref = { line: 1, title: "Water plants" };
  for (const prefix of [scheduled, drawer, scheduled + drawer, drawer + scheduled]) {
    for (const eol of ["\n", "\r\n"]) {
      const src = (heading + prefix + deadline + after).replaceAll("\n", eol);
      const done = applyTaskAction(src, path, { ...ref, action: "done" });
      assert.ok(done.ok && done.repeated && done.changed);
      assert.equal(done.nextDate, "2026-12-19");
      assert.equal(done.text, src.replace("2026-12-12 Sat", "2026-12-19 Sat"));
      const moved = applyTaskAction(src, path, { ...ref, action: "postpone", date: "2026-12-15" });
      assert.ok(moved.ok);
      assert.equal(moved.text, src.replace("2026-12-12 Sat", "2026-12-15 Tue"));
      const same = applyTaskAction(src, path, { ...ref, action: "postpone", date: "2026-12-12" });
      assert.ok(same.ok && !same.changed);
      assert.equal(same.text, src);
      const cleared = applyTaskAction(src, path, { ...ref, action: "postpone", date: null });
      assert.ok(cleared.ok);
      assert.equal(cleared.text, (heading + prefix.replace(scheduled, "") + after).replaceAll("\n", eol));
    }
  }
  const old = "CLOSED: [2026-12-01 Tue 08:00]";
  const rows = heading + scheduled + drawer + old + "\n" + after;
  const closed = applyTaskAction(rows, path, { ...ref, action: "done" }, { now: new Date("2026-12-12T11:27:00Z"), tz: "UTC" });
  assert.ok(closed.ok);
  assert.equal(closed.text, rows.replace("* TODO", "* DONE").replace(old, "CLOSED: [2026-12-12 Sat 11:27]"));
  const dual = heading + "SCHEDULED: <2026-12-10 +1d> DEADLINE: <2026-12-12 Sat +1w>\n";
  const advanced = applyTaskAction(dual, path, { ...ref, action: "done" });
  assert.ok(advanced.ok && advanced.repeated);
  assert.equal(advanced.text, heading + "SCHEDULED: <2026-12-11 Fri +1d> DEADLINE: <2026-12-19 Sat +1w>\n");
  for (const text of [heading + scheduled + scheduled, heading + "DEADLINE: <not-a-date +1w>\n"]) {
    assert.equal(applyTaskAction(text, path, { ...ref, action: "done" }).ok, false);
  }
});
