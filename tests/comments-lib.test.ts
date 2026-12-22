import type { Note } from "../web/types.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { commentChips, commentTrayCounts, commentToolsFor, commentsForBatch, isCommenting } from "../web/lib/comments.ts";

test("C16.3: comment tools follow the page kind", () => {
  assert.deepEqual(commentToolsFor("page", false), ["point", "pen", "arrow", "eraser"]);
  for (const kind of ["pdf", "image", "svg", "text", "other"] as const) {
    assert.deepEqual(commentToolsFor(kind, false), ["pen", "arrow", "eraser"]);
  }
  assert.deepEqual(commentToolsFor("app", true), ["point"]);
  assert.deepEqual(commentToolsFor("app", true, true), ["point", "pen", "arrow", "eraser"]);
  assert.deepEqual(commentToolsFor("app", false, true), []);
  assert.deepEqual(commentToolsFor("app", false), []);
  assert.deepEqual(commentToolsFor(undefined, false), []);
});

test("C16.3: reading and each comment tool share one mode field", () => {
  assert.equal(isCommenting({ tool: "read" }), false);
  for (const tool of [...commentToolsFor("page", false), ...commentToolsFor("app", true)]) {
    assert.equal(isCommenting({ tool }), true);
  }
});

test("C16.4: the sheet shows chips for the kind of target", () => {
  assert.deepEqual(commentChips("note"), ["Rewrite", "Shorten", "Expand", "Make a table", "Delete this", "Check facts"]);
  assert.deepEqual(commentChips("note", true), ["Rewrite", "Shorten", "Explain", "Expand", "Make a table", "Delete this", "Check facts"]);
  assert.deepEqual(commentChips("file"), ["What is this?", "Summarize", "Extract to notes"]);
  assert.deepEqual(commentChips("card"), ["Update this", "Shorten", "Add detail", "Remove this", "Check facts"]);
});

test("C16.5: a send takes 50 in page order and makes room for the open comment", () => {
  const drafts = Array.from({ length: 51 }, (_, i): Note => ({
    path: "note.md", tool: "select", status: "draft", annotation_id: String(i), client_key: String(i),
    anchor: { lines: [51 - i, 51 - i] }, created_at: "2026-12-02",
  }));
  assert.deepEqual(commentsForBatch(drafts, "note.md").map((note) => note.client_key), drafts.slice(1).reverse().map((note) => note.client_key));
  const withOpen = commentsForBatch(drafts, "note.md", [], "0");
  assert.equal(withOpen.length, 50);
  assert.equal(withOpen.at(-1)?.client_key, "0");
  assert.equal(commentsForBatch(drafts, "different.md").length, 0);
});

test("C16.5: tray caps sends and counts every draft for discard", () => {
  const row = (status: Note["status"], i: number, path = "note.md"): Note => ({
    path, status, client_key: String(i), annotation_id: String(i), tool: "select", created_at: "2026-12-02",
  });
  const notes = Array.from({ length: 123 }, (_, i) => row("draft", i));
  notes.push(row("unresolved", 124), row("sent", 125), row("draft", 126, "other.md"));
  assert.deepEqual(commentTrayCounts(notes, "note.md"), { total: 124, send: 50, discard: 123 });
});
