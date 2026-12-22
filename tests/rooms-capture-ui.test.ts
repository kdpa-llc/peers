/**
 * Pure rules behind the Rooms New sheet (SPEC §4): task splitting, names and
 * destinations, failure classification, receipts, and the per-session unsent store.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../web/lib/api.ts";
import {
  CaptureSession,
  MAX_TASK_CHARS,
  MAX_TASKS,
  attemptId,
  classifyCommitError,
  defaultNoteDestination,
  destinationAvailable,
  displayPath,
  draftSignature,
  emptyDraft,
  keepAsOneTask,
  mentionedAgents,
  noteFilePath,
  pageChoices,
  planTasks,
  primaryLabel,
  receiptOpenLabel,
  receiptTitle,
  restorePlan,
  statusNextStep,
  suggestNoteName,
  unsentItemTitle,
  unsentSummary,
  validateEntryTitle,
  validateNoteName,
  type UnsentItem,
} from "../web/lib/rooms-capture.ts";

test("planTasks: one task per non-empty line, CRLF and blank lines, markers stripped", () => {
  const p = planTasks("- [ ] Call the bank\r\n\r\n* Pay rent\r1. Book flights\n  \nTODO Renew passport\nPlain line");
  assert.deepEqual(p.items, ["Call the bank", "Pay rent", "Book flights", "Renew passport", "Plain line"]);
  assert.equal(p.stripped, 4);
  assert.deepEqual(p.review, []);
  assert.deepEqual(p.invalid, []);
  assert.equal(p.tooMany, false);
  assert.deepEqual(p.lines.map((l) => l.line), [1, 3, 4, 6, 7]);
});

test("planTasks: shared indent is not structure, deeper indent and checked items are flagged", () => {
  const shared = planTasks("    one\n    two");
  assert.deepEqual(shared.review, []);
  const p = planTasks("- Plan trip\n  - Book hotel\n- [x] Already done\n* DONE Org done");
  assert.deepEqual(p.review.map((l) => [l.line, l.issue]), [[2, "indented"], [3, "checked"], [4, "checked"]]);
  assert.equal(p.items.length, 4);
});

test("planTasks: empty markers and over-long lines block the save; Unicode survives", () => {
  const p = planTasks(`- \n${"é".repeat(MAX_TASK_CHARS + 1)}\nCafé ☕ 日本`);
  assert.deepEqual(p.invalid.map((l) => l.issue), ["empty", "too-long"]);
  assert.ok(p.items.includes("Café ☕ 日本"));
  assert.ok(!p.items.includes(""));
  const many = planTasks(Array.from({ length: MAX_TASKS + 1 }, (_, i) => `t${i}`).join("\n"));
  assert.equal(many.tooMany, true);
  assert.equal(planTasks("").items.length, 0);
});

test("keepAsOneTask joins words, refuses when too long", () => {
  assert.equal(keepAsOneTask("- Plan trip\n  - Book hotel"), "Plan trip Book hotel");
  assert.equal(keepAsOneTask("x".repeat(MAX_TASK_CHARS + 1)), null);
  assert.equal(keepAsOneTask("   "), null);
});

test("note names: suggestion, validation and the file path", () => {
  assert.equal(suggestNoteName("\n# Groceries: milk/eggs\nmore"), "Groceries milk eggs");
  assert.equal(suggestNoteName("- [ ] Ring Ana"), "Ring Ana");
  assert.ok(suggestNoteName("word ".repeat(40)).length <= 60);
  assert.equal(validateNoteName("Ideas"), null);
  assert.match(validateNoteName("")!, /name/);
  assert.match(validateNoteName("a/b")!, /\//);
  assert.match(validateNoteName(".hidden")!, /dot/);
  assert.match(validateNoteName("x".repeat(200))!, /under/);
  assert.equal(validateEntryTitle("Thursday call"), null);
  assert.match(validateEntryTitle("a\nb")!, /one line/);
  assert.equal(noteFilePath("Inbox", "Ideas"), "Inbox/Ideas.md");
  assert.equal(noteFilePath("Inbox", "Ideas.md"), "Inbox/Ideas.md");
  assert.equal(noteFilePath("", "Ideas"), "Ideas.md");
});

test("destinations: the inbox only when it is writable; pages disambiguated", () => {
  assert.equal(defaultNoteDestination(null), null);
  assert.equal(defaultNoteDestination({ folders: [], pages: [] }), null);
  assert.deepEqual(defaultNoteDestination({ inbox: "Inbox", folders: ["Inbox"], pages: [] }), { kind: "folder", folder: "Inbox" });
  assert.deepEqual(defaultNoteDestination({ inbox: "Inbox.org", folders: [], pages: ["Inbox.org"] }), { kind: "page", path: "Inbox.org" });
  assert.equal(defaultNoteDestination({ inbox: "Inbox", folders: [], pages: [] }), null);
  assert.equal(destinationAvailable({ kind: "page", path: "a.md" }, { folders: [], pages: ["b.md"] }), false);
  const c = pageChoices(["Work/Overview.md", "Home/Overview.md", "Tasks.org"]);
  assert.deepEqual(c.map((x) => [x.where, x.name, x.duplicate]), [
    ["Home", "Overview.md", true],
    ["Vault", "Tasks.org", false],
    ["Work", "Overview.md", true],
  ]);
  assert.equal(displayPath("Projects/Home"), "Projects / Home");
});

test("commit failures: only an explicit 4xx proves nothing was written", () => {
  assert.deepEqual(classifyCommitError(new ApiError(409, "conflict", null)), { kind: "rejected", stale: true, message: "The page changed since it was checked." });
  const r = classifyCommitError(new ApiError(403, "not allowed", null));
  assert.equal(r.kind, "rejected");
  assert.equal(classifyCommitError(new ApiError(408, "timeout", null)).kind, "uncertain");
  assert.equal(classifyCommitError(new ApiError(500, "boom", null)).kind, "uncertain");
  assert.equal(classifyCommitError(new TypeError("fetch failed")).kind, "uncertain");
  assert.equal(statusNextStep({ state: "missing" } as never), "retry-same");
  assert.equal(statusNextStep({ state: "unknown" } as never), "unknown");
});

test("labels name the operation and the destination", () => {
  assert.equal(primaryLabel({ mode: "note", note: null }), "Choose where to save");
  assert.equal(primaryLabel({ mode: "note", note: { kind: "folder", folder: "Inbox" } }), "Save note");
  assert.equal(primaryLabel({ mode: "note", note: { kind: "page", path: "Inbox.org" } }), "Add entry to Inbox.org");
  assert.equal(primaryLabel({ mode: "tasks", taskCount: 3, taskPage: null }), "Choose a page for 3 tasks");
  assert.equal(primaryLabel({ mode: "tasks", taskCount: 1, taskPage: "Tasks.org" }), "Add 1 task");
  assert.equal(primaryLabel({ mode: "ask", agentName: "Finances" }), "Ask Finances");
  assert.equal(receiptTitle({ kind: "tasks", path: "Tasks.org", count: 3, undone: false }), "3 tasks added");
  assert.equal(receiptTitle({ kind: "append", path: "Home/Inbox.org", count: 1, undone: false }), "Entry added to Inbox.org");
  assert.equal(receiptTitle({ kind: "create", path: "Inbox/A.md", count: 1, undone: true }), "Note removed");
});

test("long vault names stay in the destination without displacing the editor or receipt", () => {
  const name = "ProjetsEtComptesPourUneTrèsLongueSemaineSansEspaces".repeat(2);
  const path = `Inbox/${name}.org`;
  assert.equal(displayPath(path), `Inbox / ${name}.org`);
  assert.equal(primaryLabel({ mode: "note", note: { kind: "page", path } }), "Add entry");
  assert.equal(primaryLabel({ mode: "ask", agentName: name }), "Ask selected agent");
  assert.equal(receiptTitle({ kind: "append", path, count: 1, undone: false }), "Entry added");
  assert.equal(receiptOpenLabel({ kind: "tasks", path }), "Open page");
  assert.equal(receiptOpenLabel({ kind: "tasks", path: "Inbox/Tasks.org" }), "Open Tasks.org");
});

test("attempt ids match the contract and signatures follow the exact draft", () => {
  assert.match(attemptId(), /^[a-zA-Z0-9_-]{16,96}$/);
  assert.notEqual(attemptId(), attemptId());
  const a = draftSignature({ kind: "tasks", path: "T.org", items: ["a"] });
  assert.notEqual(a, draftSignature({ kind: "tasks", path: "T.org", items: ["a", "b"] }));
});

test("mentions name every other agent the text reaches", () => {
  const bots = [{ id: "fin", name: "Finances" }, { id: "fin2", name: "Finances Pro" }, { id: "h", name: "Health" }];
  assert.deepEqual(mentionedAgents("ask @Finances Pro and @health, not me@finances", bots, "h").map((b) => b.id), ["fin2"]);
  assert.deepEqual(mentionedAgents("@Finances.", bots, null).map((b) => b.id), ["fin"]);
});

test("CaptureSession: per viewer, cleared on change, parked drafts don't mark the plus", () => {
  const s = new CaptureSession();
  let changes = 0;
  s.onChange(() => changes++);
  assert.equal(s.ensureOwner("v1:u1"), true);
  s.draft.text = "secret";
  const failed: UnsentItem = { id: "u1", kind: "note", text: "a", state: "failed", reason: "x" };
  s.addUnsent(failed);
  s.addUnsent({ id: "u2", kind: "note", text: "b", state: "failed", reason: "", parked: true });
  assert.equal(s.unsentCount(), 1);
  assert.equal(s.ensureOwner("v1:u1"), false);
  assert.equal(s.ensureOwner("v1:u2"), true);
  assert.equal(s.draft.text, "");
  assert.equal(s.unsent.length, 0);
  s.addUnsent(failed);
  s.clear();
  assert.equal(s.unsentCount(), 0);
  assert.equal(s.owner, null);
  assert.ok(changes >= 4);
  assert.equal(unsentSummary([failed]), "1 note was not saved");
  assert.equal(unsentSummary([{ ...failed, state: "unknown" }]), "1 item needs confirmation");
  assert.equal(unsentItemTitle({ ...failed, draft: { kind: "create", path: "Inbox/Idea.md", text: "a" } }), "Note not saved in Inbox");
  assert.equal(unsentItemTitle({ ...failed, state: "unknown", draft: { kind: "append", path: "Home/Inbox.org", title: "t", text: "a" } }), "Save to Inbox.org · not confirmed");
});

test("restorePlan parks newer words and brings back the destination", () => {
  const cur = { ...emptyDraft(), text: "newer" };
  const r = restorePlan(cur, { id: "u", kind: "tasks", text: "a\nb", state: "failed", reason: "", draft: { kind: "tasks", path: "T.org", items: ["a", "b"] } });
  assert.equal(r.park, true);
  assert.equal(r.next.mode, "tasks");
  assert.equal(r.next.taskPage, "T.org");
  const same = restorePlan({ ...emptyDraft(), text: "x" }, { id: "u", kind: "note", text: "x", state: "failed", reason: "", draft: { kind: "create", path: "Inbox/Idea.md", text: "x" } });
  assert.equal(same.park, false);
  assert.deepEqual(same.next.noteDest, { kind: "folder", folder: "Inbox" });
  assert.equal(same.next.noteName, "Idea");
  const editor = { ...emptyDraft(), text: "earlier", nameEdited: true, noteName: "My custom name" };
  const parked = restorePlan(cur, { id: "p", kind: "note", text: editor.text, editor, reason: "", parked: true, state: "failed" });
  assert.deepEqual(parked.next, editor);
  assert.notEqual(parked.next, editor);
});
