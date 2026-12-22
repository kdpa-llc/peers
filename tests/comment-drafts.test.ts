/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { commentSaveMessage, recoveredCommentMessage, type CommentDraft, type CommentEdit } from "../web/lib/comment-journal.ts";
import type { Note } from "../web/types.ts";

const storage = new Map<string, string>();
Object.defineProperties(globalThis, {
  window: { value: Object.assign(new EventTarget(), {
    innerWidth: 1440, innerHeight: 900,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
  }) },
  location: { value: { search: "" } },
  screen: { value: {} },
  navigator: { value: { onLine: true } },
  localStorage: { value: {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } },
});

const journal = await import("../web/ui/comment-drafts.ts");
const { store } = await import("../web/state.ts");
const path = "page.md";

function note(client_key: string, instruction: string): Note {
  return { path, client_key, instruction, annotation_id: `ann-${client_key}`, tool: "select", status: "draft", created_at: "" };
}

function fixture(t: TestContext, initial: Note[] = []) {
  storage.clear();
  store.set({ route: { view: "today" }, notes: [], needsPairing: false });
  const scope = journal.draftScope();
  const notes = new Map(initial.map((item) => [item.client_key, item]));
  const requests: string[] = [];
  let refuse = false;
  const mock = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const method = options.method;
    requests.push(`${method} ${url}`);
    if (method === "GET") return Response.json({ notes: [...notes.values()] });
    if (method === "DELETE") {
      for (const [key, item] of notes) if (url.endsWith(item.annotation_id)) notes.delete(key);
      return Response.json({ removed: true });
    }
    const edit = JSON.parse(String(options.body)) as CommentDraft & { base_instruction?: string };
    if (refuse) return Response.json({ error: "Failed to fetch" }, { status: 503 });
    const prior = notes.get(edit.client_key);
    if (prior && prior.status !== "draft") return Response.json(prior);
    if (prior && edit.base_instruction !== undefined && prior.instruction !== edit.base_instruction) {
      return Response.json({ error: "The draft text changed", note: prior }, { status: 409 });
    }
    const saved = { ...note(edit.client_key, edit.instruction ?? ""), ...edit };
    notes.set(edit.client_key, saved);
    return Response.json(saved);
  });
  t.after(() => mock.mock.restore());
  return { scope, notes, requests, refuse(value: boolean) { refuse = value; } };
}

test("C16.4: removal records share one read, expire, and stay quiet after settling", async (t) => {
  const first = note("remove-first", "First");
  const second = note("remove-second", "Second");
  const { scope, notes, requests } = fixture(t, [first, second]);
  for (const item of [first, second]) {
    const removal: CommentEdit = { draft: { path, client_key: item.client_key }, drop: true, annotationId: item.annotation_id, expiresAt: Date.now() + 60_000 };
    storage.set(scope + item.client_key, JSON.stringify(removal));
  }
  await journal.flushPageComments(undefined, true);
  assert.equal(notes.size, 0);
  assert.equal(storage.size, 0);
  assert.equal(requests.filter((req) => req.startsWith("GET")).length, 1);
  const old: CommentEdit = { draft: { path, client_key: "old-removal" }, drop: true, settled: true, attempted: ["stamp"], expiresAt: Date.now() - 1 };
  storage.set(scope + "old-removal", JSON.stringify(old));
  storage.set(scope + "new-removal", JSON.stringify({ ...old, draft: { path, client_key: "new-removal" }, expiresAt: Date.now() + 60_000 }));
  await journal.flushPageComments(undefined, true);
  assert.equal(storage.has(scope + "old-removal"), false);
  assert.equal(storage.has(scope + "new-removal"), true);
  assert.equal(requests.filter((req) => req.startsWith("GET")).length, 1);
});

test("C16.4: a stale device edit keeps both versions without making a send", async (t) => {
  const initial = note("changed-elsewhere", "Other device");
  const { scope, notes, requests } = fixture(t, [initial]);
  const input = { draft: { path, client_key: initial.client_key, instruction: "This device" }, baseInstruction: "Old text" };
  const slot = journal.stageCommentDraft(scope, input);
  await journal.flushCommentDraft(slot, scope);
  assert.equal(notes.get(initial.client_key)?.instruction, "Other device");
  assert.deepEqual([...notes.values()].map((n) => n.instruction), ["Other device", "This device"]);
  assert.ok(requests.every((item) => !item.includes("/send")));
  assert.equal(storage.size, 0);
});

test("C16.4: two entries recovering the same sent comment produce one draft", async (t) => {
  const original = { ...note("sent-elsewhere", "Original"), status: "sent" as const };
  const { scope, notes } = fixture(t, [original]);
  const input = { draft: { path, client_key: original.client_key, instruction: "New text" }, baseInstruction: "Original" };
  const slots = ["tab-a", "tab-b"].map((tab) => journal.stageCommentDraft(scope, input, scope + tab));
  await Promise.all(slots.map((slot) => journal.flushCommentDraft(slot, scope)));
  const recovered = [...notes.values()].filter((n) => n.status === "draft");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]!.instruction, "New text");
  assert.equal(storage.size, 0);
  assert.match(recoveredCommentMessage(recovered[0]!.client_key, [...notes.values()]) ?? "", /already sent.*separate draft/);
});

test("C16.4: a refusal is shown, retry forgets the acknowledged edit, and a broken entry is removed", async (t) => {
  const { scope, notes, refuse } = fixture(t);
  const input = { draft: { path, client_key: "retry-device", instruction: "Keep this" }, baseInstruction: "" };
  const slot = journal.stageCommentDraft(scope, input);
  storage.set(scope + "broken-record", "{}");
  refuse(true);
  await journal.flushPageComments(undefined, true);
  assert.equal(storage.has(scope + "broken-record"), false);
  assert.equal(journal.failedCommentEdits().length, 1);
  const [visible] = journal.commentNotesAt(path, []);
  assert.equal(visible?.instruction, input.draft.instruction);
  assert.match(visible?.reason ?? "", /couldn’t be reached/);
  assert.match(commentSaveMessage("Load failed"), /couldn’t be reached/);
  refuse(false);
  await journal.flushCommentDraft(slot, scope);
  assert.equal(notes.get(input.draft.client_key)?.instruction, input.draft.instruction);
  assert.equal(storage.has(slot), false);
  assert.equal(journal.failedCommentEdits().length, 0);
});
