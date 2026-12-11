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

const { refreshPage, store } = await import("../web/state.ts");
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
