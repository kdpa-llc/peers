import assert from "node:assert/strict";
import { test } from "node:test";
import { commentActionTarget, commentPlace, commentPlaceLabel, groupCommentPins, ownsComment, pageCommentPlaces, pinOpensDraft } from "../web/lib/comment-places.ts";
import { commentsForBatch } from "../web/lib/comments.ts";
import type { Note, PageData, SpaceCard } from "../web/types.ts";

const page: PageData = {
  path: "note.md", kind: "page", hash: "current", owner: "agent", author: "owner", author_name: "Owner", updated_at: "4",
};
function note(client_key: string, status: Note["status"], anchor: Note["anchor"], more: Partial<Note> = {}): Note {
  return { path: page.path, annotation_id: client_key, client_key, created_at: client_key, tool: "select", status, anchor, ...more };
}

test("C16.6: Open, All and the send batch use page order", () => {
  const notes = [
    note("3", "draft", { lines: [2, 5] }),
    note("5", "done", { lines: [1, 1] }, { doc_blob: "old", updated_at: "1" }),
    note("2", "sent", { lines: [2, 2] }),
    note("4", "applied", { lines: [8, 9] }, { doc_blob: "old", updated_at: "4" }),
    note("1", "unresolved", { lines: [2, 3] }),
  ];
  const current = { ...page, change: { created: false, author: "agent", author_name: "Agent", at: "3", hunks: [], outside_scope: false } };
  const view = pageCommentPlaces(current, notes);
  assert.deepEqual(view.all.map((n) => n.client_key), ["5", "1", "2", "3", "4"]);
  assert.deepEqual(view.open.map((n) => n.client_key), ["1", "2", "3", "4"]);
  assert.deepEqual(commentsForBatch(notes, page.path).map((n) => n.client_key), ["1", "3"]);
  assert.deepEqual(view.pins.map(({ state, count, mark, label }) => ({ state, count, mark, label })), [
    { state: "unresolved", count: 3, mark: "3", label: "3 comments: 1 place lost, 1 draft, 1 sent" },
    { state: "applied", count: 1, mark: "✓", label: "1 comment: Applied" },
  ]);
  assert.deepEqual(pageCommentPlaces(current, notes.filter((n) => n.status !== "sent")).pins.map((p) => pinOpensDraft(p)), [false, false]);
  assert.equal(pinOpensDraft(pageCommentPlaces(page, [note("1", "draft", {}, { user_id: "other" })]).pins[0]!, "owner"), false);
});

test("C16.6: the author and this device's unsaved drafts have actions", () => {
  const failed = note("1", "failed", {}, { user_id: "author", instruction: " First\nwords  of the instruction. " });
  assert.equal(ownsComment(failed, "author"), true);
  assert.equal(ownsComment(failed, "reader"), false);
  assert.equal(ownsComment(note("2", "draft", {}, { annotation_id: "" }), "author"), true);
  assert.equal(ownsComment(note("3", "failed", {}), "author"), false);
  assert.equal(commentActionTarget(failed, "Whole page"), "First words of the instruction.");
});

test("C16.6: places group by card, starting block or exact region, with readable labels", () => {
  const cards: SpaceCard[] = [{ id: "one", title: "First card", from: [] }, { id: "two", title: "Second card", from: [] }];
  const space: PageData = { ...page, kind: "app" };
  const view = pageCommentPlaces(space, [
    note("1", "failed", { card: "two" }),
    note("2", "draft", { card: "one", label: "Old title" }),
    note("3", "sent", { card: "missing" }),
    note("4", "applied", { card: "one" }),
  ], cards);
  assert.deepEqual(view.all.map((n) => n.client_key), ["2", "4", "1", "3"]);
  assert.deepEqual(view.open.map((n) => n.client_key), ["2", "1"]);
  assert.equal(view.pins[0]?.mark, "");
  assert.equal(view.pins[1]?.mark, "!");
  assert.equal(commentPlaceLabel(view.all[0]!, cards[0]), "First card");

  const multiLine = groupCommentPins([
    note("1", "sent", { lines: [6, 6] }),
    note("2", "failed", { lines: [7, 7] }),
  ], (item) => item.anchor?.lines?.[0] === 6 || item.anchor?.lines?.[0] === 7 ? "block:6-8" : commentPlace(item));
  assert.deepEqual(multiLine.map((pin) => [pin.key, pin.state, pin.mark]), [["block:6-8", "failed", "2"]]);
  const region: [number, number, number, number] = [0.2, 0.3, 0.4, 0.5];
  const a = note("a", "draft", { page: 1, region, label: "Page 1" }, { tool: "pen" });
  const b = note("b", "working", { page: 1, region });
  const c = note("c", "sent", { page: 2, region });
  assert.equal(commentPlace(a), commentPlace(b));
  assert.notEqual(commentPlace(a), commentPlace(c));
  assert.equal(commentPlaceLabel(a), "Drawing · Page 1");
  const pdf = pageCommentPlaces({ ...page, kind: "pdf" }, [c, b, a]);
  assert.deepEqual(pdf.pins.map((p) => [p.state, p.count, p.mark]), [["draft", 2, "2"], ["sent", 1, ""]]);
});

test("C16.8: whole-space and lost-card comments stay in Open for a space", () => {
  const app: PageData = { ...page, kind: "app" };
  const whole = note("whole", "draft", { label: "Whole space" });
  const lost = note("lost", "unresolved", { card: "deleted" });
  assert.deepEqual(pageCommentPlaces(app, [whole, lost], [], false, true).open, [whole, lost]);
  assert.deepEqual(pageCommentPlaces(app, [whole, lost]).open, []);
});

test("C16.6: an applied card stays open while its entry change is on screen", () => {
  const cards = [{ id: "card", title: "A card", from: [] }];
  const applied = note("3", "applied", { card: "card" }, { doc_blob: "before", sent_at: "1", updated_at: "3" });
  const space: PageData = {
    ...page, kind: "app", change: { created: false, author: "agent", author_name: "Agent", at: "2", hunks: [], outside_scope: false },
  };
  assert.equal(pageCommentPlaces(space, [applied], cards).pins[0]?.mark, "✓");
  const legacy = pageCommentPlaces(space, [applied], cards, false);
  assert.equal(legacy.all.length, 1);
  assert.equal(legacy.open.length, 0);
  assert.equal(legacy.pins.length, 0);
  assert.equal(pageCommentPlaces({ ...space, hash: "before" }, [applied], cards).open.length, 0);
  assert.equal(pageCommentPlaces({ ...space, change: undefined }, [applied], cards).open.length, 0);
});
