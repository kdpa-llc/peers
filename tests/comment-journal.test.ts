import assert from "node:assert/strict";
import { test } from "node:test";
import { commentTextStamp, isRemovedComment, outcomeForCommentSave, readCommentEdit, restoredCommentKey, type CommentEdit } from "../web/lib/comment-journal.ts";
import type { Note } from "../web/types.ts";

const edit: CommentEdit = { draft: { path: "note.md", client_key: "test-comment", instruction: "New text" } };

test("C16.4: device entries keep their text and target across reloads, including a failed save", () => {
  assert.deepEqual(readCommentEdit(JSON.stringify(edit)), edit);
  const failed = { ...edit, error: "Page moved" };
  assert.deepEqual(readCommentEdit(JSON.stringify(failed)), failed);
});

test("C16.4: a removed draft matches its old write after a reload, while new text from elsewhere can stay", () => {
  const entry = { draft: { path: edit.draft.path, client_key: edit.draft.client_key }, drop: true,
    annotationId: "old-id", attempted: [commentTextStamp(edit.draft.instruction)] };
  const removal = readCommentEdit(JSON.stringify(entry))!;
  const arrived: Note = { ...edit.draft, tool: "select", annotation_id: "late-id", status: "draft", created_at: "" };
  assert.equal(isRemovedComment(removal, arrived), true);
  assert.equal(isRemovedComment(removal, { ...arrived, instruction: "Another window's new text" }), false);
  assert.equal(isRemovedComment(removal, { ...arrived, status: "sent" }), false);
  assert.ok(!JSON.stringify(entry).includes(edit.draft.instruction!));
});

test("C16.4: an unreadable device entry is rejected", () => {
  for (const raw of ["{}", "null", "{", '{"draft":{}}', '{"draft":{"path":7,"client_key":"test-comment"}}']) {
    assert.equal(readCommentEdit(raw), undefined);
  }
});

test("C16.4: an acknowledged edit ends, and new text on a sent draft needs a separate draft", () => {
  const saved: Note = { ...edit.draft, tool: "select", annotation_id: "ann-test", status: "draft", created_at: "" };
  assert.equal(outcomeForCommentSave(edit, saved), "saved");
  assert.equal(outcomeForCommentSave(edit, { ...saved, status: "sent" }), "already-sent");
  assert.equal(outcomeForCommentSave(edit, { ...saved, status: "sent", instruction: "Original text" }), "new-draft");
});

test("C16.6: the journal keeps a redo and the order of a removal followed by Undo", () => {
  const redo = { ...edit, redo: { from: "2026-12-03T20:01:00Z", attempt: "redo-choice" } };
  assert.deepEqual(readCommentEdit(JSON.stringify(redo)), redo);
  assert.equal(readCommentEdit(JSON.stringify({ ...redo, redo: { from: "missing attempt" } })), undefined);
  const clientKey = restoredCommentKey(edit.draft.client_key);
  assert.equal(restoredCommentKey(edit.draft.client_key), clientKey);
  assert.notEqual(restoredCommentKey("other-comment"), clientKey);
  const restored = { draft: { ...edit.draft, client_key: clientKey }, restoreAfter: edit.draft.client_key };
  assert.deepEqual(readCommentEdit(JSON.stringify(restored)), restored);
});
