/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Conversation } from "../web/types.ts";

const polls = new Set<ReturnType<typeof setTimeout>>();
const fakeWindow = {
  innerWidth: 1440, innerHeight: 900,
  setTimeout(callback: () => void, ms: number) {
    const timer = setTimeout(callback, ms);
    timer.unref();
    if (ms === 1500) polls.add(timer);
    return timer;
  },
};
Object.defineProperties(globalThis, {
  window: { value: fakeWindow },
  location: { value: { search: "" } },
  screen: { value: {} },
  navigator: { value: { onLine: true } },
  matchMedia: { value: () => ({ matches: false }) },
});

const { answerAsk, forgetDecisions, loadConversation, loadState, loadThreads, loadToday, store } = await import("../web/state.ts");
const viewer = { id: "r1", name: "Reader", role: "owner" as const };

function transcript(text: string, working = false): Conversation {
  return {
    thread: {
      id: "c1", bot_id: "a1", title: "Planning", origin: "chat",
      state: working ? "working" : "idle", unread: false, archived: false,
      created_at: "", updated_at: "",
    },
    messages: [{ id: "m1", text, at: "", role: "bot", streaming: false }],
    notes: [],
  };
}

function control(t: TestContext) {
  store.set({ botId: "a1", threadId: "c1", user: viewer, conversation: null });
  const pending: ((response: Response) => void)[] = [];
  t.mock.method(globalThis, "fetch", (path: string) => {
    assert.equal(path, "/api/threads/c1");
    return new Promise<Response>((resolve) => pending.push(resolve));
  });
  const cancel = globalThis.clearTimeout;
  t.mock.method(globalThis, "clearTimeout", (timer: ReturnType<typeof setTimeout>) => {
    polls.delete(timer);
    cancel(timer);
  });
  t.after(() => {
    for (const timer of polls) cancel(timer);
    polls.clear();
  });
  return pending;
}

for (const status of [200, 409]) {
  test(`#32 Home requests a fresh list after answer response ${status}`, async (t) => {
    forgetDecisions();
    store.set({ botId: "a1", threadId: null, user: viewer, needsPairing: false, today: null });
    let previous!: (response: Response) => void;
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", (path: string) => {
      requests.push(path);
      if (requests.length === 1) return new Promise<Response>((resolve) => { previous = resolve; });
      if (path === "/api/bots/a1/messages") return Promise.resolve(Response.json({ thread_id: "c1" }, { status }));
      if (path.startsWith("/api/threads/c1/decision?")) return Promise.resolve(Response.json({ state: "already-answered" }));
      return Promise.resolve(Response.json({ needs_you: { asks: [] } }));
    });
    const oldList = loadToday();
    const answer = answerAsk("a1", "c1", "Yes", "q1", undefined, { notify: false });
    await new Promise<void>((resolve) => setImmediate(resolve));
    previous(Response.json({ needs_you: { asks: [{ message_id: "q1", thread_id: "c1" }] } }));
    await Promise.all([answer, oldList]);
    // A conflict checks the question first: it can also mean superseded or still being sent.
    const sent = requests.map((path) => path.split("?")[0]);
    assert.deepEqual(sent, ["/api/today", "/api/bots/a1/messages", ...(status === 409 ? ["/api/threads/c1/decision"] : []), "/api/today"]);
    assert.deepEqual(store.get().today?.needs_you.asks, []);
  });
}

test("#32 a late list of conversations cannot replace a newer one or change the open conversation", async (t) => {
  const row = (id: string) => ({ ...transcript("").thread, id });
  store.set({ botId: "a1", threadId: "new", user: viewer, conversation: null, threads: [row("new"), row("old")], threadsBot: "a1" });
  const lists: ((response: Response) => void)[] = [];
  t.mock.method(globalThis, "fetch", (path: string) => path === "/api/bots/a1/threads"
    ? new Promise<Response>((resolve) => lists.push(resolve))
    : Promise.resolve(Response.json({ ...transcript("Hello"), thread: row(path.split("/").at(-1)!) })));
  const before = loadThreads("a1"), after = loadThreads("a1");
  lists[1]!(Response.json({ threads: [row("new"), row("old")] }));
  await after;
  lists[0]!(Response.json({ threads: [row("old")] }));
  await before;
  assert.equal(store.get().threadId, "new");
  assert.deepEqual(store.get().threads.map((x) => x.id), ["new", "old"]);
});

test("#32 returning to Home keeps a question on screen while its answer is being sent", async (t) => {
  forgetDecisions();
  t.after(() => { forgetDecisions(); store.set({ today: null, vault: null }); });
  // Reading the state applies the theme.
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, querySelector: () => null, querySelectorAll: () => [],
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); });
  const ask = { bot_id: "a1", thread_id: "c1", message_id: "q1", question: "Ship it?" };
  const today = (asks: unknown[]) => ({ needs_you: { asks }, bots: [], receipts: [] });
  const vault = { id: "v", name: "V", owner: "Reader", tz: "UTC" };
  store.set({ route: { view: "today" }, today: today([ask]) as never, vault, user: viewer, needsPairing: false });
  let sent = (_: Response): void => {};
  t.mock.method(globalThis, "fetch", (path: string, options?: RequestInit) => {
    if (options?.method === "POST") return new Promise<Response>((resolve) => { sent = resolve; });
    if (path === "/api/state?home=1") {
      return Promise.resolve(Response.json({ vault, user: viewer, users: [], bots: [], settings: {}, today: today([]) }));
    }
    return Promise.resolve(Response.json(today([])));
  });
  const answer = answerAsk("a1", "c1", "Yes", "q1", undefined, { notify: false }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  await loadState({ includeHome: true });
  assert.deepEqual(store.get().today?.needs_you?.asks?.map((x: { message_id: string }) => x.message_id), ["q1"]);
  sent(Response.json({ error: "no" }, { status: 409 }));
  await answer;
  await loadState({ includeHome: true });
  assert.deepEqual(store.get().today?.needs_you?.asks, [], "once the answer settled, the server decides");
});

test("#32 a late conversation response cannot erase a reply, mark it read, or resume polling", async (t) => {
  const reads = control(t);
  const older = loadConversation("c1");
  const newer = loadConversation("c1");
  reads[1]!(Response.json(transcript("Reply")));
  await newer;
  const old = transcript("Working", true);
  old.thread.unread = true;
  reads[0]!(Response.json(old));
  await older;
  assert.deepEqual(store.get().conversation, transcript("Reply"));
  assert.equal(reads.length, 2);
  assert.equal(polls.size, 0);
});

test("#32 a newer failed refresh leaves the older successful read usable", async (t) => {
  const reads = control(t);
  const earlier = loadConversation("c1");
  const latest = loadConversation("c1");
  reads[1]!(Response.json({ error: "Temporary problem" }, { status: 503 }));
  await assert.rejects(latest, /Temporary problem/);
  reads[0]!(Response.json(transcript("Kept")));
  await earlier;
  assert.deepEqual(store.get().conversation, transcript("Kept"));
});

test("#32 only one poll runs after overlapping working responses and none after settlement", async (t) => {
  const reads = control(t);
  const first = loadConversation("c1");
  const second = loadConversation("c1");
  reads[0]!(Response.json(transcript("Step one", true)));
  await first;
  assert.equal(polls.size, 1);
  reads[1]!(Response.json(transcript("Step two", true)));
  await second;
  assert.equal(polls.size, 1);
  const last = loadConversation("c1");
  reads[2]!(Response.json(transcript("Finished")));
  await last;
  assert.equal(polls.size, 0);
});

test("#32 changing reader, role, vault, agent or thread discards an in-flight transcript", async (t) => {
  const reads = control(t);
  const start = store.get();
  for (const change of [
    { user: { ...viewer, id: "r2" } }, { user: { ...viewer, role: "member" as const } },
    { vault: { id: "v2", name: "Other", owner: "r2", tz: "UTC" } }, { botId: "a2" }, { threadId: "c2" },
  ]) {
    store.set(start);
    const result = loadConversation("c1");
    store.set(change);
    reads.at(-1)!(Response.json(transcript("From the previous view", true)));
    await result;
    assert.equal(store.get().conversation, null);
    assert.equal(polls.size, 0);
  }
});
