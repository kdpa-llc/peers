import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { api, ApiError } from "../web/lib/api.ts";
import { deferred } from "./timing.ts";

function mockFetch(t: TestContext) {
  const requests: { signal: AbortSignal; reply: (response: Response) => void }[] = [];
  t.mock.method(globalThis, "fetch", (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    const response = deferred<Response>();
    requests.push({ signal, reply: response.resolve });
    const reject = () => response.reject(
      signal.reason === undefined ? new DOMException("The operation was aborted.", "AbortError") : signal.reason,
    );
    if (signal.aborted) reject();
    else signal.addEventListener("abort", reject, { once: true });
    return response.promise.finally(() => signal.removeEventListener("abort", reject));
  });
  return requests;
}

for (const timeoutMs of [100, 0]) {
  for (const reason of [new Error("caller closed"), undefined]) {
    const mode = timeoutMs ? "timed" : "untimed";
    const cancellation = reason ? "custom reason" : "default reason";
    test(`API caller abort reaches a pending ${mode} request with a ${cancellation}`, { timeout: 2_000 }, async (t) => {
      t.mock.method(AbortSignal, "any", () => { throw new Error("API must not use AbortSignal.any"); });
      const requests = mockFetch(t);
      const caller = new AbortController();
      const result = api.get("/api/search", { signal: caller.signal, timeoutMs });
      const cancelled = assert.rejects(result, (error) => error === caller.signal.reason);
      // Keep the rejection handled even if the signal assertion fails first.
      void cancelled.catch(() => {});
      caller.abort(reason);
      assert.ok(requests[0]?.signal.aborted, "caller abort reaches fetch");
      assert.equal(requests[0].signal.reason, caller.signal.reason, "fetch sees the caller's abort reason");
      await cancelled;
    });

    test(`API forwards an already aborted caller to a new ${mode} request with a ${cancellation}`, { timeout: 2_000 }, async (t) => {
      const requests = mockFetch(t);
      const caller = new AbortController();
      caller.abort(reason);
      const cancelled = assert.rejects(
        api.get("/api/search", { signal: caller.signal, timeoutMs }),
        (error) => error === caller.signal.reason,
      );
      void cancelled.catch(() => {});
      assert.ok(requests[0]?.signal.aborted, "already aborted caller reaches the new fetch");
      assert.equal(requests[0].signal.reason, caller.signal.reason);
      await cancelled;
    });
  }
}

test("API timeout reaches fetch as a 504 and removes the caller listener", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = mockFetch(t);
  const caller = new AbortController();
  const removeListener = t.mock.method(caller.signal, "removeEventListener");
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  const timedOut = assert.rejects(
    api.get("/api/search", { signal: caller.signal, timeoutMs: 100 }),
    (error) => error instanceof ApiError && error.status === 504 && error.message === "request timed out",
  );
  void timedOut.catch(() => {});
  t.mock.timers.tick(100);
  assert.ok(requests[0]?.signal.aborted, "time limit aborts fetch");
  await timedOut;
  assert.equal(caller.signal.aborted, false, "timeout does not abort the caller's controller");
  assert.equal(removeListener.mock.callCount(), 1, "timeout removes the forwarded abort listener");

  const previousClears = clearTimer.mock.callCount();
  const result = api.get("/api/search", { signal: caller.signal, timeoutMs: 100 });
  requests[1]!.reply(new Response('{"results":[]}'));
  assert.deepEqual(await result, { results: [] });
  assert.equal(removeListener.mock.callCount(), 2, "successful response removes the forwarded abort listener");
  assert.equal(clearTimer.mock.callCount(), previousClears + 1, "successful response clears the request deadline");
});
