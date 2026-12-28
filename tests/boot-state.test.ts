/// <reference lib="dom" />
/** The state request that starts before the client script arrives (ADR 0069). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const place = { search: "", hash: "" };
Object.defineProperties(globalThis, {
  window: { value: { innerWidth: 1440, innerHeight: 900 } },
  location: { value: place },
  screen: { value: {} },
  matchMedia: { value: () => ({ matches: false }) },
});
const { routeFromHash } = await import("../web/state.ts");
const { api, ApiError } = await import("../web/lib/api.ts");

type Early = { path: string; response: Promise<Response>; abort: () => void };
const holder = globalThis as { peersEarlyState?: Early };
const script = readFileSync(join(import.meta.dirname, "../web/boot-state.js"), "utf8");
function start(hash: string, reply: (init: RequestInit) => Promise<Response> = async () => new Response("{}"), stage?: string) {
  const sent: { path: string; init: RequestInit }[] = [];
  const window: { peersEarlyState?: Early } = {};
  runInNewContext(script, {
    window, location: { hash }, AbortController, decodeURIComponent,
    document: { documentElement: { dataset: stage ? { peersBootStage: stage } : {} } },
    fetch: (path: string, init: RequestInit) => { sent.push({ path, init }); return reply(init); },
  });
  return { sent, early: window.peersEarlyState! };
}

test("the early request follows the route the client will open", () => {
  for (const hash of ["", "#", "#/", "#/today", "#today", "#/tasks", "#/tasks?agenda=week", "#/tasksx", "#/settings", "#/settings/x",
    "#/needs", "#/needs/updates", "#/needs/other", "#/p/Projects/Plan.md", "#/p%2FProjects%2FPlan.md", "#/p/%E0%A4%A",
    "#/sources/bot-1", "#/bot/bot-1", "#/bot/bot-1/trigger/t", "#/chat/bot-1/thread-1", "#/%", "#/unknown"]) {
    place.hash = hash;
    const { sent } = start(hash);
    assert.equal(sent.length, 1, hash);
    assert.equal(sent[0]!.path, routeFromHash().view === "today" ? "/api/state?home=1" : "/api/state", hash);
    assert.equal(sent[0]!.init.credentials, "same-origin");
  }
});

test("a script that arrives after the client asks for nothing", () => {
  const { sent, early } = start("#/today", undefined, "module");
  assert.equal(sent.length, 0);
  assert.equal(early, undefined);
});

test("the client takes the early answer once, and only for the same request", async (t) => {
  let asked = 0;
  t.mock.method(globalThis, "fetch", async () => { asked++; return new Response('{"from":"client"}'); });
  const early = async () => new Response('{"from":"early"}');

  holder.peersEarlyState = start("#/today", early).early;
  assert.deepEqual(await api.get("/api/tree"), { from: "client" }, "another request leaves it alone");
  assert.deepEqual(await api.get("/api/state?home=1"), { from: "early" });
  assert.deepEqual(await api.get("/api/state?home=1"), { from: "client" }, "a later read is a new request");
  assert.equal(asked, 2);

  let aborted = false;
  holder.peersEarlyState = start("#/today", (init) => {
    init.signal!.addEventListener("abort", () => { aborted = true; });
    return early();
  }).early;
  assert.deepEqual(await api.get("/api/state"), { from: "client" });
  assert.equal(aborted, true, "an answer to a different question is dropped");
  assert.equal(holder.peersEarlyState, undefined);
});

test("a lost early request is asked again; a refusal and a time limit are reported", { timeout: 2_000 }, async (t) => {
  let asked = 0;
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => {
    if (init.signal?.aborted) throw init.signal.reason;
    asked++;
    return new Response('{"from":"client"}');
  });
  holder.peersEarlyState = start("", async () => { throw new TypeError("network"); }).early;
  assert.deepEqual(await api.get("/api/state?home=1"), { from: "client" });
  assert.equal(asked, 1);

  holder.peersEarlyState = start("", async () => new Response("{}", { status: 401 })).early;
  await assert.rejects(api.get("/api/state?home=1"), (err) => err instanceof ApiError && err.status === 401);
  assert.equal(asked, 1, "an unpaired device is not asked twice");

  holder.peersEarlyState = start("", (init) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
  })).early;
  await assert.rejects(api.get("/api/state?home=1", { timeoutMs: 20 }), (err) => err instanceof ApiError && err.status === 504);
  assert.equal(asked, 1);
});
