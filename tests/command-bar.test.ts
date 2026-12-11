/**
 * Pure unit tests for L3 command bar logic (LAYOUT.md C10):
 * mode cycling, placeholders & key hints, debounced full-text search with
 * out-of-order rejection, and the shared Vault sending flow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CAPTURE_STARTERS,
  COMMAND_BAR_MODES,
  commandFieldLabel,
  modeKeyHints,
  modePlaceholder,
  nextCommandMode,
  resolveSearchActiveIndex,
  sendToVault,
  TextSearchController,
  vaultMessageText,
  type SearchClock,
} from "../web/lib/command-bar.ts";
import type { SearchResult } from "../web/types.ts";

class FakeClock implements SearchClock {
  now = 0;
  private nextId = 1;
  private tasks = new Map<number, { at: number; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.now + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(Number(handle));
  }

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, task] of this.tasks) {
        if (task.at <= target && (!next || task.at < next.at || (task.at === next.at && id < next.id))) {
          next = { id, ...task };
        }
      }
      if (!next) break;
      this.tasks.delete(next.id);
      this.now = next.at;
      next.fn();
    }
    this.now = target;
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function textHit(path: string, line: number, excerpt: string): SearchResult {
  return { path, kind: "page", match: "text", line, excerpt, total_hits: 1 };
}

test("command bar modes, placeholders, starters and key hints match C10.2–C10.5", () => {
  assert.deepEqual(
    COMMAND_BAR_MODES.map((m) => [m.id, m.label, m.placeholder]),
    [
      ["search", "Search", "Search pages, agents and commands"],
      ["ask", "Ask Vault", "Ask Vault…"],
      ["capture", "Capture a note", "Capture a note…"],
    ],
  );
  assert.equal(CAPTURE_STARTERS.length, 3);
  assert.equal(modePlaceholder("search"), "Search pages, agents and commands");
  assert.equal(modePlaceholder("ask"), "Ask Vault…");
  assert.equal(modePlaceholder("capture"), "Capture a note…");
  assert.equal(commandFieldLabel(true), "Ask, capture or search");
  assert.equal(commandFieldLabel(false), "Search");

  assert.deepEqual(modeKeyHints("search", true), ["↑↓ move", "↵ open", "tab mode", "esc close"]);
  assert.deepEqual(modeKeyHints("ask", true), ["↵ send", "⇧↵ new line", "tab mode", "esc close"]);
  assert.deepEqual(modeKeyHints("capture", true), ["↵ send", "⇧↵ new line", "tab mode", "esc close"]);
  assert.deepEqual(modeKeyHints("search", false), ["↑↓ move", "↵ open", "esc close"]);
});

test("nextCommandMode cycles Tab forward, Shift+Tab backward, and locks to search without a vault agent", () => {
  assert.equal(nextCommandMode("search", false, true), "ask");
  assert.equal(nextCommandMode("ask", false, true), "capture");
  assert.equal(nextCommandMode("capture", false, true), "search");

  assert.equal(nextCommandMode("search", true, true), "capture");
  assert.equal(nextCommandMode("capture", true, true), "ask");
  assert.equal(nextCommandMode("ask", true, true), "search");

  assert.equal(nextCommandMode("search", false, false), "search");
  assert.equal(nextCommandMode("ask", false, false), "search");
  assert.equal(nextCommandMode("capture", true, false), "search");
});

test("TextSearchController debounces at 150 ms from 2 characters and coalesces rapid typing (C10.3)", async () => {
  const clock = new FakeClock();
  const fetched: string[] = [];
  const delivered: { query: string; paths: string[] }[] = [];

  const ctrl = new TextSearchController({
    clock,
    delayMs: 150,
    minLength: 2,
    search: async (q) => {
      fetched.push(q);
      return [
        { path: "Projects/Ignored.md", kind: "page", match: "name" },
        textHit("Areas/Finances/Budget 2026.md", 15, `hit for ${q}`),
      ];
    },
    onResults: (query, res) => {
      delivered.push({ query, paths: res.map((r) => r.path) });
    },
  });

  // Single letter clears results and never hits the server.
  ctrl.update("b");
  clock.advance(500);
  assert.deepEqual(fetched, []);
  assert.deepEqual(delivered, [{ query: "b", paths: [] }]);

  // Rapid typing resets the 150 ms timer: only the final query runs.
  ctrl.update("bu");
  clock.advance(100);
  ctrl.update("bud");
  clock.advance(100);
  ctrl.update("budget");
  clock.advance(149);
  assert.deepEqual(fetched, []);

  clock.advance(1);
  await Promise.resolve();
  assert.deepEqual(fetched, ["budget"]);
  assert.deepEqual(delivered[delivered.length - 1], {
    query: "budget",
    paths: ["Areas/Finances/Budget 2026.md"],
  });
});

test("TextSearchController never lets an older answer overwrite a newer one (C10.3)", async () => {
  const clock = new FakeClock();
  const pending = new Map<string, ReturnType<typeof deferred<SearchResult[]>>>();
  const delivered: { query: string; excerpts: string[] }[] = [];

  const ctrl = new TextSearchController({
    clock,
    delayMs: 150,
    search: (q) => {
      const d = deferred<SearchResult[]>();
      pending.set(q, d);
      return d.promise;
    },
    onResults: (query, res) => {
      delivered.push({ query, excerpts: res.map((r) => r.excerpt ?? "") });
    },
  });

  // First query starts and is held back.
  ctrl.update("so");
  clock.advance(150);
  assert.ok(pending.has("so"));

  // User types more; newer query starts and resolves FIRST.
  ctrl.update("soil");
  clock.advance(150);
  assert.ok(pending.has("soil"));

  pending.get("soil")!.resolve([textHit("Projects/Garden beds.org", 10, "Order soil for raised beds")]);
  await Promise.resolve();
  assert.deepEqual(delivered, [{ query: "soil", excerpts: ["Order soil for raised beds"] }]);

  // Now the older query finally resolves: it MUST be ignored.
  pending.get("so")!.resolve([textHit("Areas/Health/Routines.md", 4, "Some unrelated match")]);
  await Promise.resolve();
  assert.deepEqual(delivered, [{ query: "soil", excerpts: ["Order soil for raised beds"] }]);
});

test("TextSearchController gives a slow search one retry, and ignores the abandoned answer (C10.3)", async () => {
  const clock = new FakeClock();
  const requests: Array<{ signal: AbortSignal; answer: ReturnType<typeof deferred<SearchResult[]>> }> = [];
  const delivered: string[] = [];
  const ctrl = new TextSearchController({
    clock,
    search: (_query, signal) => {
      const answer = deferred<SearchResult[]>();
      requests.push({ signal, answer });
      return answer.promise;
    },
    onResults: (_query, rows) => delivered.push(...rows.map((row) => row.path)),
    onError: (err) => assert.fail(String(err)),
  });
  ctrl.update("soil");
  clock.advance(150 + 3_999);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.signal.aborted, false);
  clock.advance(1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.signal.aborted, true);
  assert.equal(ctrl.isPending(), true);
  requests[0]!.answer.resolve([textHit("Late.md", 1, "Old result")]);
  await Promise.resolve();
  assert.deepEqual(delivered, []);
  requests[1]!.answer.resolve([textHit("Garden.md", 2, "Soil")]);
  await Promise.resolve();
  assert.deepEqual(delivered, ["Garden.md"]);
  assert.equal(ctrl.isPending(), false);
});

test("TextSearchController stops waiting after two timeouts and Try again starts a new search (C10.3)", async () => {
  const clock = new FakeClock();
  const requests: Array<{ query: string; signal: AbortSignal; answer: ReturnType<typeof deferred<SearchResult[]>> }> = [];
  const errors: unknown[] = [];
  const delivered: string[] = [];
  const ctrl = new TextSearchController({
    clock,
    search: (query, signal) => {
      const answer = deferred<SearchResult[]>();
      requests.push({ query, signal, answer });
      return answer.promise;
    },
    onResults: (query) => delivered.push(query),
    onError: (err) => errors.push(err),
  });
  ctrl.update("soil");
  clock.advance(150 + 4_000 + 7_999);
  assert.equal(ctrl.isPending(), true);
  assert.deepEqual(errors, []);
  clock.advance(1);
  assert.equal(ctrl.isPending(), false);
  assert.equal(errors.length, 1);
  assert.equal(requests[1]!.signal.aborted, true);
  clock.advance(30_000);
  assert.equal(requests.length, 2);
  assert.deepEqual(delivered, []);

  const retry = ctrl.runNow("soil");
  assert.deepEqual(requests.map(({ query }) => query), ["soil", "soil", "soil"]);
  const hit = textHit("Garden.md", 2, "Soil");
  requests[2]!.answer.resolve([hit]);
  assert.deepEqual(await retry, [hit]);
  assert.equal(ctrl.isPending(), false);
  assert.deepEqual(delivered, ["soil"]);
});

test("TextSearchController retries a rejected request once and reports a second rejection immediately (C10.3)", async () => {
  const clock = new FakeClock();
  const errors: unknown[] = [];
  const gone = new Error("server unavailable");
  let requests = 0;
  const ctrl = new TextSearchController({
    clock,
    search: async () => { requests++; throw gone; },
    onResults: () => assert.fail("a rejected search returned results"),
    onError: (err) => errors.push(err),
  });
  assert.equal(await ctrl.runNow("soil"), null);
  assert.equal(requests, 2);
  assert.deepEqual(errors, [gone]);
  assert.equal(ctrl.isPending(), false);
});

test("TextSearchController ignores stale errors and responses after pause or cancel", async () => {
  const clock = new FakeClock();
  const first = deferred<SearchResult[]>();
  const second = deferred<SearchResult[]>();
  let call = 0;
  const errors: unknown[] = [];
  const delivered: string[] = [];

  const ctrl = new TextSearchController({
    clock,
    delayMs: 150,
    search: () => (++call === 1 ? first.promise : second.promise),
    onResults: (q) => delivered.push(q),
    onError: (err) => errors.push(err),
  });

  // Start first search, then pause (e.g. switched to Ask Vault mode).
  ctrl.update("soil");
  clock.advance(150);
  ctrl.pause();
  first.reject(new Error("stale network error"));
  await Promise.resolve();
  assert.deepEqual(errors, []);
  assert.deepEqual(delivered, []);

  // Start second search, then cancel (bar closed).
  ctrl.update("budget");
  clock.advance(150);
  ctrl.cancel();
  second.resolve([textHit("Areas/Finances/Budget 2026.md", 15, "monthly budget")]);
  await Promise.resolve();
  assert.deepEqual(delivered, []);
});

test("sendToVault shares one path for Ask Vault, Capture a note, and Home capture (C10.4–C10.6)", async () => {
  assert.equal(vaultMessageText("ask", "  Check inbox  "), "Check inbox");
  assert.equal(vaultMessageText("home", "  Check inbox  "), "Check inbox");
  assert.equal(vaultMessageText("capture", "  Order compost  "), "Capture this as a note: Order compost");
  assert.equal(vaultMessageText("capture", "   "), "");

  // 1. Ask Vault: sends raw text and opens the vault chat immediately with no toast.
  const sent: { botId: string; text: string }[] = [];
  const opened: { botId: string; threadId?: string }[] = [];
  const toasts: { text: string; label: string; run: () => void }[] = [];
  const errs: unknown[] = [];
  const deps = {
    sendNew: async (botId: string, text: string) => {
      sent.push({ botId, text });
      return { threadId: `th-${sent.length}` };
    },
    openChat: (botId: string, threadId?: string) => opened.push({ botId, threadId }),
    notify: (text: string, action: { label: string; run: () => void }) => toasts.push({ text, ...action }),
    onError: (err: unknown) => errs.push(err),
  };

  assert.equal(await sendToVault({ botId: "vault", kind: "ask", text: "What changed?" }, deps), true);
  assert.deepEqual(sent[0], { botId: "vault", text: "What changed?" });
  assert.deepEqual(opened, [{ botId: "vault", threadId: "th-1" }]);
  assert.equal(toasts.length, 0);

  // 2. Capture a note: sends prefixed text, does NOT open chat, shows "Sent to Vault to file" with Open action.
  assert.equal(await sendToVault({ botId: "vault", kind: "capture", text: "Buy seeds" }, deps), true);
  assert.deepEqual(sent[1], { botId: "vault", text: "Capture this as a note: Buy seeds" });
  assert.equal(opened.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0]!.text, "Sent to Vault to file");
  assert.equal(toasts[0]!.label, "Open");
  toasts[0]!.run();
  assert.deepEqual(opened[1], { botId: "vault", threadId: "th-2" });

  // 3. Home capture (phone/Duo) uses its own injected sender (e.g. into the open Vault chat) and shows "Sent to Vault" with Open.
  const openChatSent: { botId: string; text: string }[] = [];
  assert.equal(
    await sendToVault(
      { botId: "vault", kind: "home", text: "Plan my week" },
      {
        ...deps,
        sendNew: async (botId, text) => {
          openChatSent.push({ botId, text });
          return {};
        },
      },
    ),
    true,
  );
  assert.deepEqual(openChatSent, [{ botId: "vault", text: "Plan my week" }]);
  assert.equal(sent.length, 2);
  assert.equal(toasts.length, 2);
  assert.equal(toasts[1]!.text, "Sent to Vault");
  assert.equal(toasts[1]!.label, "Open");
  toasts[1]!.run();
  assert.deepEqual(opened[2], { botId: "vault", threadId: undefined });

  // 4. Whitespace-only text does nothing.
  assert.equal(await sendToVault({ botId: "vault", kind: "ask", text: "   " }, deps), false);
  assert.equal(sent.length, 2);

  // 5. Failed send calls onFail with raw user text (never prefixed) and onError without action when bar is closed.
  const failedCalls: { text: string; msg: string }[] = [];
  const boom = new Error("server unavailable");
  const ok = await sendToVault(
    {
      botId: "vault",
      kind: "capture",
      text: "  Keep this safe  ",
      onFail: (rawText, err) => { failedCalls.push({ text: rawText, msg: (err as Error).message }); },
    },
    {
      ...deps,
      sendNew: async () => { throw boom; },
    },
  );
  assert.equal(ok, false);
  assert.deepEqual(errs, [boom]);
  assert.deepEqual(failedCalls, [{ text: "Keep this safe", msg: "server unavailable" }]);

  // 6. When the bar is open, onFail attaches a "Put it back" action to the error toast (C10.6).
  const errActions: { msg: string; label?: string; run?: () => void }[] = [];
  let putBackRan = "";
  const ok2 = await sendToVault(
    {
      botId: "vault",
      kind: "capture",
      text: "FIRST NOTE TEXT",
      onFail: (rawText, _err, setAction) => {
        setAction({ label: "Put it back", run: () => { putBackRan = rawText; } });
      },
    },
    {
      ...deps,
      sendNew: async () => { throw boom; },
      onError: (err, action) => errActions.push({ msg: (err as Error).message, label: action?.label, run: action?.run }),
    },
  );
  assert.equal(ok2, false);
  assert.equal(errActions.length, 1);
  assert.equal(errActions[0]!.msg, "server unavailable");
  assert.equal(errActions[0]!.label, "Put it back");
  errActions[0]!.run!();
  assert.equal(putBackRan, "FIRST NOTE TEXT");
});

test("resolveSearchActiveIndex never auto-marks Actions and preserves user arrow choice across results (C10.3)", () => {
  const onlyActions = [
    { key: "action:ask", group: "Actions" },
    { key: "action:capture", group: "Actions" },
  ];
  const withTextHit = [
    { key: "text:Areas/Health/Routines.md:12", group: "In pages" },
    { key: "action:ask", group: "Actions" },
    { key: "action:capture", group: "Actions" },
  ];

  // Ordinary mode: only Actions -> nothing marked (-1).
  assert.deepEqual(
    resolveSearchActiveIndex(onlyActions, { ordinary: true, preserveSelection: false, userMoved: false, prevActive: 0 }),
    { active: -1, userMoved: false },
  );

  // Ordinary mode: text result arrives without user arrowing -> marks the first non-Actions row (0).
  assert.deepEqual(
    resolveSearchActiveIndex(withTextHit, { ordinary: true, preserveSelection: true, userMoved: false, prevActive: -1 }),
    { active: 0, userMoved: false },
  );

  // Ordinary mode: user arrowed to "Capture" before results arrived -> mark stays on "Capture" (index 2).
  assert.deepEqual(
    resolveSearchActiveIndex(withTextHit, {
      ordinary: true,
      preserveSelection: true,
      userMoved: true,
      prevKey: "action:capture",
      prevActive: 1,
    }),
    { active: 2, userMoved: true },
  );

  // Ordinary mode: if previously chosen row disappeared, fall back to default (never auto-mark Actions).
  assert.deepEqual(
    resolveSearchActiveIndex(onlyActions, {
      ordinary: true,
      preserveSelection: true,
      userMoved: true,
      prevKey: "text:gone.md:1",
      prevActive: 0,
    }),
    { active: -1, userMoved: false },
  );

  // Non-ordinary mode keeps legacy behavior (marks row 0).
  assert.deepEqual(
    resolveSearchActiveIndex([{ key: "search:manual", group: "Search" }], {
      ordinary: false,
      preserveSelection: false,
      userMoved: false,
      prevActive: 0,
    }),
    { active: 0, userMoved: false },
  );
});

test("TextSearchController tracks pending state across debounce and fetch and supports flush() (C10.3)", async () => {
  const clock = new FakeClock();
  const pending = deferred<SearchResult[]>();
  const fetched: string[] = [];
  const delivered: string[] = [];

  const ctrl = new TextSearchController({
    clock,
    delayMs: 150,
    minLength: 2,
    search: (q) => {
      fetched.push(q);
      return pending.promise;
    },
    onResults: (q) => delivered.push(q),
  });

  assert.equal(ctrl.isPending(), false);
  ctrl.update("z");
  assert.equal(ctrl.isPending(), false);

  ctrl.update("zy");
  assert.equal(ctrl.isPending(), true);
  assert.deepEqual(fetched, []);

  // flush() starts the search immediately without waiting for the debounce timer, and a second flush() does not duplicate it.
  ctrl.flush();
  ctrl.flush();
  assert.deepEqual(fetched, ["zy"]);
  assert.equal(ctrl.isPending(), true);

  pending.resolve([textHit("Areas/Health/Routines.md", 12, "Listen to zydeco")]);
  await Promise.resolve();
  assert.equal(ctrl.isPending(), false);
  assert.deepEqual(delivered, ["z", "zy"]);
});

test("sendToVault names any chosen agent in Save as note toast and opens its thread (C14.4)", async () => {
  const sent: { botId: string; text: string }[] = [];
  const opened: { botId: string; threadId?: string }[] = [];
  const toasts: { text: string; label: string; run: () => void }[] = [];
  const deps = {
    sendNew: async (botId: string, text: string) => {
      sent.push({ botId, text });
      return { threadId: `th-${botId}-${sent.length}` };
    },
    openChat: (botId: string, threadId?: string) => opened.push({ botId, threadId }),
    notify: (text: string, action: { label: string; run: () => void }) => toasts.push({ text, ...action }),
    onError: () => {},
  };

  assert.equal(await sendToVault({ botId: "health", botName: "Health", kind: "capture", text: "Ran 5k" }, deps), true);
  assert.deepEqual(sent[0], { botId: "health", text: "Capture this as a note: Ran 5k" });
  assert.equal(toasts[0]!.text, "Sent to Health to file");
  assert.equal(toasts[0]!.label, "Open");
  toasts[0]!.run();
  assert.deepEqual(opened[0], { botId: "health", threadId: "th-health-1" });

  assert.equal(await sendToVault({ botId: "health", botName: "Health", kind: "ask", text: "How is my week?" }, deps), true);
  assert.deepEqual(sent[1], { botId: "health", text: "How is my week?" });
  assert.deepEqual(opened[1], { botId: "health", threadId: "th-health-2" });
});
