/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageData } from "../web/types.ts";

Object.defineProperties(globalThis, {
  window: { value: { innerWidth: 1440, innerHeight: 900 } },
  location: { value: { search: "" } },
  screen: { value: {} },
  matchMedia: { value: () => ({ matches: false }) },
});

const { loadNotes, loadState, openPage, refreshPage, store } = await import("../web/state.ts");
const path = "Page.md";
const change = {
  created: false, author: "external", author_name: "External", at: "",
  hunks: [{ aStart: 1, aEnd: 1, bStart: 1, bEnd: 2 }], outside_scope: false,
};
const original: PageData = {
  path, kind: "page", hash: "first", content: "Original text", owner: "old",
  author: "external", author_name: "External", updated_at: "", change,
};

for (const { name, botId, pinned, reply, expected } of [
  {
    name: "a text edit keeps an unpinned chat with another agent",
    botId: "other", pinned: false,
    reply: { ...original, hash: "second", content: "Edited text" }, expected: "other",
  },
  {
    name: "a same-hash owner change follows the former owner",
    botId: "old", pinned: false,
    reply: { ...original, owner: "new", change: undefined }, expected: "new",
  },
  {
    name: "an owner change and text edit keep a chat with another agent",
    botId: "other", pinned: false,
    reply: { ...original, owner: "new", hash: "second", content: "Edited text" }, expected: "other",
  },
  {
    name: "a same-hash owner change keeps a pinned chat with the former owner",
    botId: "old", pinned: true,
    reply: { ...original, owner: "new", change: undefined }, expected: "old",
  },
]) {
  test(`K2: ${name}`, async (t) => {
    const threadId = "draft:existing";
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      requests.push(url);
      if (url === "/api/file?path=Page.md") return Response.json(reply);
      if (url === "/api/annotations?path=Page.md") return Response.json({ notes: [] });
      if (url === "/api/bots/new/threads") return Response.json({ threads: [] });
      if (url === "/api/seen") return Response.json({});
      throw new Error(`Unexpected request ${url}`);
    });
    store.set({
      page: original, route: { view: "page", path }, botId, pinned, threadId,
      threadsBot: botId, screen: "chat",
    });

    await refreshPage();

    const state = store.get();
    assert.equal(state.botId, expected);
    assert.equal(state.screen, "chat");
    assert.equal(state.pinned, pinned);
    assert.equal(state.page?.owner, reply.owner);
    assert.equal(state.page?.content, reply.content);
    assert.deepEqual(state.page?.change, change);
    assert.equal(requests.includes("/api/seen"), reply.hash !== original.hash);
    assert.deepEqual(requests.filter((url) => url.endsWith("/threads")),
      expected === botId ? [] : ["/api/bots/new/threads"]);
    if (expected === botId) assert.equal(state.threadId, threadId);
  });
}

test("overlapping same-path openPage and refreshPage cannot revert newer content or exit commenting", async (t) => {
  let releaseFirst!: () => void;
  let fileCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/file?path=Page.md") {
      fileCalls++;
      if (fileCalls === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return Response.json({ ...original, hash: "stale", content: "Stale text" });
      }
      return Response.json({ ...original, hash: "fresh", content: "Fresh text" });
    }
    if (url === "/api/annotations?path=Page.md") return Response.json({ notes: [] });
    if (url === "/api/seen") return Response.json({});
    throw new Error(`Unexpected request ${url}`);
  });
  store.set({
    page: original, route: { view: "page", path }, tool: "point",
    botId: "old", pinned: true,
  });

  const first = openPage(path);
  const second = refreshPage();
  await second;
  assert.equal(store.get().page?.hash, "fresh");
  assert.equal(store.get().tool, "point");

  releaseFirst();
  await first;
  assert.equal(store.get().page?.hash, "fresh", "stale first openPage must not overwrite newer refresh");
  assert.equal(store.get().page?.content, "Fresh text");
  assert.equal(store.get().tool, "point", "stale openPage must not kick reader out of commenting mode");
});

test("direct loadState coalesces a trailing read and clears private brief state on owner->member demotion", async (t) => {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { documentElement: { dataset: {} }, querySelector: () => null },
  });
  t.after(() => {
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
    else delete (globalThis as { document?: unknown }).document;
  });
  let releaseFirst!: () => void;
  let stateCalls = 0;
  const makeState = (role: "owner" | "member", enabled: boolean) => ({
    vault: { id: "v1", name: "Vault", owner: "Sam", tz: "UTC" },
    user: { id: "u1", name: "Sam", role },
    users: [{ id: "u1", name: "Sam", role }],
    layout: { agents: [], exclude: [], generated: [], readonly: [], sources: [], hidden: [] },
    settings: {
      default_model: { provider: "claude" },
      ...(role === "owner" ? { brief: { enabled, at: "07:00" } } : {}),
    },
    engine: { kind: "demo", providers: [] },
    t3: { available: false },
    demo: true,
    bots: [],
    home_pins: [],
    epoch: "e1",
    seq: stateCalls,
  });

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/state") {
      stateCalls++;
      if (stateCalls === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return Response.json(makeState("owner", false));
      }
      return Response.json(makeState("member", true));
    }
    throw new Error(`Unexpected request ${url}`);
  });

  const briefThread = {
    id: "brief-1", bot_id: "vault", title: "Morning brief", origin: "brief" as const,
    state: "idle" as const, created_at: "2026-11-06T07:00:00Z", updated_at: "2026-11-06T07:00:00Z",
    unread: false, archived: false,
  };
  const normalThread = { ...briefThread, id: "chat-1", title: "Chat", origin: "chat" as const };
  store.set({
    vault: { id: "v1", name: "Vault", owner: "Sam", tz: "UTC" },
    user: { id: "u1", name: "Sam", role: "owner" },
    threads: [briefThread, normalThread],
    threadId: briefThread.id,
    conversation: { thread: briefThread, messages: [], notes: [] },
    briefSettings: { enabled: false, at: "07:00" },
    needsPairing: false,
  });

  const first = loadState();
  const second = loadState();
  releaseFirst();
  await Promise.all([first, second]);

  assert.equal(stateCalls, 2, "concurrent loadState must trigger one trailing read");
  const next = store.get();
  assert.equal(next.user?.role, "member");
  assert.equal(next.conversation, null, "open private brief conversation must clear on demotion");
  assert.equal(next.threadId, null);
  assert.deepEqual(next.threads.map((x) => x.id), ["chat-1"]);
  assert.equal(next.briefSettings, null);
});

test("loadNotes runs a fresh read instead of reusing a stale in-flight annotation fetch", async (t) => {
  let releaseFirst!: () => void;
  let noteCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/file?path=Page.md") return Response.json(original);
    if (url === "/api/annotations?path=Page.md") {
      noteCalls++;
      if (noteCalls === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return Response.json({ notes: [] });
      }
      return Response.json({ notes: [{ id: "n1", path, status: "draft", text: "Fresh note" }] });
    }
    if (url === "/api/seen") return Response.json({});
    throw new Error(`Unexpected request ${url}`);
  });
  store.set({ page: original, route: { view: "page", path }, notes: [] });

  const openP = openPage(path, { keepScroll: true });
  const freshP = loadNotes();
  await freshP;
  assert.equal(store.get().notes.length, 1);

  releaseFirst();
  await openP;
  assert.equal(noteCalls, 2);
  assert.equal(store.get().notes.length, 1, "stale annotation fetch must not clear fresher notes");
});
