import assert from "node:assert/strict";
import { test } from "node:test";
import { T3Engine } from "../src/vault/engine.ts";
import { latestLiveStep, liveStepSummary, redactLivePaths } from "../src/vault/runs.ts";
import type { T3ThreadSummary, T3TurnItem } from "../src/vault/t3/client.ts";
import { within } from "./timing.ts";

test("R2 live steps share the run log's kinds and switch tense after a step ends", () => {
  const cases: [T3TurnItem, string, string][] = [
    [{ kind: "file_change", changes: [{ path: "/vault/Notes/Plan.md", additions: 3, deletions: 1 }] }, "Editing Plan.md", "Edited Plan.md (+3 −1)"],
    [{ kind: "command_execution", command: "npm test" }, "Running npm test", "Ran npm test"],
    [{ kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/Notes/Plan.md" } }, "Reading Plan.md", "Read Plan.md"],
    [{ kind: "dynamic_tool", toolName: "Write", input: { path: "Plan.md" } }, "Editing Plan.md", "Wrote Plan.md"],
    [{ kind: "dynamic_tool", toolName: "List_dir", input: { dir: "Notes" } }, "Listing Notes", "Listed Notes"],
    [{ kind: "dynamic_tool", toolName: "Grep", input: { pattern: "draft" } }, "Searching files for draft", "Searched files for draft"],
    [{ kind: "dynamic_tool", toolName: "WebSearch", input: { query: "example" } }, "Searching the web for example", "Searched the web for example"],
    [{ kind: "dynamic_tool", toolName: "WebFetch", input: { url: "https://example.org/private?key=hidden" } }, "Fetching example.org", "Fetched example.org"],
    [{ kind: "dynamic_tool", toolName: "Bash", input: { command: "pwd" } }, "Running pwd", "Ran pwd"],
    [{ kind: "dynamic_tool", toolName: "Calendar" }, "Using Calendar", "Used Calendar"],
    [{ kind: "file_search", query: "updates" }, "Searching files for updates", "Searched files for updates"],
    [{ kind: "file_search" }, "Searching files", "Searched files"],
    [{ kind: "web_search" }, "Searching the web", "Searched the web"],
    [{ kind: "approval_request", title: "Open this file?" }, "Asking you: Open this file?", "Asked you: Open this file?"],
    [{ type: "user_input_request", question: "Which file?" }, "Asking you: Which file?", "Asked you: Which file?"],
    [{ kind: "subagent", role: "Review" }, "Running subagent: Review", "Ran subagent: Review"],
    [{ kind: "error", message: "Missing /private/owner/plan.md: stderr raw trace" }, "Failed: Missing plan.md", "Failed: Missing plan.md"],
  ];
  for (const [item, active, done] of cases) {
    assert.equal(liveStepSummary({ ...item, status: "running" }, "/vault"), active);
    assert.equal(liveStepSummary({ ...item, status: "completed" }, "/vault"), done);
  }
  for (const status of ["completed", "succeeded", "done", "failed", "error", "errored", "interrupted", "cancelled", "canceled", "aborted", "stopped"]) {
    assert.equal(liveStepSummary({ kind: "command_execution", command: "pwd", status }), "Ran pwd", status);
  }
  for (const kind of ["reasoning", "thinking", "user_message", "assistant_message", "message", "system_notice", "notice", "plan", "checkpoint", "compaction", "future_kind"]) {
    assert.equal(liveStepSummary({ kind, summary: "private", output: "private" }), undefined, kind);
  }
});

test("R2 live steps mask secrets and paths before cutting, and omit outputs", () => {
  const command = {
    kind: "command_execution",
    command: "bash -lc 'OPENAI_API_KEY=private-value cat /Users/example/private/notes.md /vault/Notes/Plan.md'\nraw-second-line",
    output: "raw-output",
  };
  const line = liveStepSummary(command, "/vault")!;
  assert.match(line, /cat notes\.md Notes\/Plan\.md/);
  assert.doesNotMatch(line, /private-value|\/Users\/example|\/vault\/|raw-second-line|raw-output/);
  const secretFile = liveStepSummary({ kind: "file_change", path: "/vault/Notes/token=secret-in-name" }, "/vault")!;
  assert.doesNotMatch(secretFile, /secret-in-name/);
  const long = liveStepSummary({ kind: "web_search", query: "x".repeat(93) + " password=never-show-this" })!;
  assert.equal(long.length, 120);
  assert.doesNotMatch(long, /never-show/);
});

test("R2 live text redacts outside paths in flags, lists, shell paths and file URIs (§20.2)", () => {
  const cases = [
    ["gcc -I/Users/alice/private/include -L/opt/vendor/lib x.c", "gcc -Iinclude -Llib x.c"],
    ["tool -f/a/b -o/a/c -C/a/d", "tool -fb -oc -Cd"],
    ["scp host:/Users/alice/private/x.txt .", "scp host:x.txt ."],
    ["PATH=/a/b:/c/d make", "PATH=b:d make"],
    ["cp a,/Users/alice/private/x .", "cp a,x ."],
    ["cat $HOME/private/dir/x.md", "cat x.md"],
    ["cat ${HOME}/private/dir/x.md", "cat x.md"],
    ["cat ~alice/private/x.md", "cat x.md"],
    ["open file:///Users/alice/private/doc.md", "open doc.md"],
    ["open FILE://host/Users/alice/private/doc.md", "open doc.md"],
    ["cat notes/../../../Users/alice/secret.md", "cat secret.md"],
    ["cat notes\\..\\..\\Users\\alice\\secret.md", "cat secret.md"],
    ['cat "notes/private folder/../../../Users/alice/secret.md"', 'cat "secret.md"'],
    ['cat "private folder\\..\\..\\Users\\alice\\secret.md"', 'cat "secret.md"'],
    ["cat -C../outside/x.md", "cat -Cx.md"],
    ['cat "/Users/Alice Smith/private/file.txt"', 'cat "file.txt"'],
    ['cat "/Users/Private, Folder/notes (old)/a=b.txt"', 'cat "a=b.txt"'],
    ['gcc -I"/Users/Alice Smith/include" x.c', 'gcc -I"include" x.c'],
    ["cat /Users/Alice\\ Smith/private/a.md", "cat a.md"],
    ["cat C:\\Users\\alice\\private\\x.md", "cat x.md"],
    ["cat \\\\server\\share\\private\\x.md", "cat x.md"],
    ["cat /vault/Notes/a.md Notes/b.md", "cat Notes/a.md Notes/b.md"],
    ["curl https://example.org/a/b http://example.org/a/b", "curl https://example.org/a/b http://example.org/a/b"],
    ['curl "https://example.org:8443/a?x=/a/b&y=/c/d"', 'curl "https://example.org:8443/a?x=/a/b&y=/c/d"'],
  ];
  for (const [command, expected] of cases) {
    assert.equal(liveStepSummary({ kind: "command_execution", command }, "/vault"), "Running " + expected, command);
  }
});

test("R2 live path scanning scales linearly before the mask's input cap", () => {
  const times = [20_000, 40_000, 80_000].map((size) => {
    // The old tilde expression repeatedly searched the remaining input for a slash.
    const input = "=~".repeat(size / 2);
    const samples = Array.from({ length: 5 }, () => {
      const start = performance.now();
      const output = redactLivePaths(input, "/vault");
      const elapsed = performance.now() - start;
      assert.equal(output, input);
      return elapsed;
    });
    const elapsed = Math.min(...samples);
    assert.ok(elapsed < 40, size + " characters took " + elapsed + " ms");
    return elapsed;
  });
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i]! <= 3 * times[i - 1]! + 2, "scan timings in ms: " + times.join(", "));
  }
});

test("R2 live text redacts paths attached to clustered and dash-only options (§20.2)", () => {
  const cases = [
    ["tar -xzf/Users/alice/a.tgz", "tar -xzfa.tgz"],
    ["ls -la/Users/alice/x", "ls -lax"],
    ["sed -i.bak/Users/alice/x", "sed -i.bakx"],
    ["cat -/Users/alice/x", "cat -x"],
    ["cmd --dir/Users/alice/x", "cmd --dirx"],
    ["tar -xzf~/private/a.tgz", "tar -xzfa.tgz"],
    ["tar -xzf$HOME/private/a.tgz", "tar -xzfa.tgz"],
    ["tar -xzf${HOME}/private/a.tgz", "tar -xzfa.tgz"],
    ["tar -xzffile:///Users/alice/a.tgz", "tar -xzfa.tgz"],
    [String.raw`tar -xzfC:\Users\alice\a.tgz`, "tar -xzfa.tgz"],
    [String.raw`tar -xzf\\server\share\a.tgz`, "tar -xzfa.tgz"],
    ["tar -xzf../outside/a.tgz", "tar -xzfa.tgz"],
    ['tar "-xzf/Users/Alice Smith/a.tgz"', 'tar "-xzfa.tgz"'],
    ["tar --verbose -xzf Notes/a.tgz", "tar --verbose -xzf Notes/a.tgz"],
    ["tar -xzf./Notes/a.tgz", "tar -xzf./Notes/a.tgz"],
    ["tar -xzf/vault/Notes/a.tgz", "tar -xzfNotes/a.tgz"],
    ["curl -Ohttps://example.org/a/b", "curl -Ohttps://example.org/a/b"],
    ["curl -sShttp://example.org/a/b", "curl -sShttp://example.org/a/b"],
  ];
  for (const [command, expected] of cases) {
    assert.equal(liveStepSummary({ kind: "command_execution", command }, "/vault"), "Running " + expected, command);
  }
});

test("R2 repeated dash flags scan in linear time", () => {
  for (const flag of ["-xzf", "-", "--verbose "]) {
    const times = [20_000, 40_000, 80_000].map((size) => {
      const input = flag.repeat(Math.ceil(size / flag.length));
      const samples = Array.from({ length: 5 }, () => {
        const start = performance.now();
        const output = redactLivePaths(input, "/vault");
        const elapsed = performance.now() - start;
        assert.equal(output, input);
        return elapsed;
      });
      const elapsed = Math.min(...samples);
      assert.ok(elapsed < 100, flag + " at " + size + " characters took " + elapsed + " ms");
      return elapsed;
    });
    for (let i = 1; i < times.length; i++) {
      assert.ok(times[i]! <= 3 * times[i - 1]! + 2, flag + " scan timings in ms: " + times.join(", "));
    }
  }
});

test("R2 snapshot seeds the latest safe step and leaves older runs behind", () => {
  const old = { kind: "command_execution", runId: "old", command: "old" };
  const current = { kind: "file_search", providerTurnId: "turn", query: "active" };
  const projection = {
    messages: [], runs: [{ id: "old", status: "completed" }, { id: "new", status: "running" }],
    providerTurns: [{ id: "turn", runId: "new" }],
    turnItems: [current, old, { kind: "reasoning", runId: "new" }],
  };
  assert.equal(latestLiveStep(projection), "Searching files for active");
  assert.equal(latestLiveStep({ ...projection, turnItems: [old] }), undefined);
  assert.equal(latestLiveStep({ messages: [], turnItems: [old, { ...current, turnId: "turn" }] }), "Searching files for active");
  assert.equal(latestLiveStep({ messages: [] }), undefined);
});

type Frame = { _tag: string; tag?: string; id?: string; requestId?: string; payload?: { threadId: string } };

test("R2 T3 opens each working stream once, deduplicates updates, and interrupts it when idle, archived or stopped", async (t) => {
  const at = "2026-12-05T10:00:00.000Z";
  const thread = (id: string, status: string, activeRunId?: string): T3ThreadSummary => ({
    id, projectId: "project", title: id, status, activeRunId, createdAt: at, updatedAt: at,
  });
  const frames: Frame[] = [];
  const replies = new EventTarget();
  let ws: MockSocket;
  class MockSocket extends EventTarget {
    static OPEN = 1;
    readyState = MockSocket.OPEN;
    constructor() {
      super();
      ws = this;
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(data: string) {
      const frame = JSON.parse(data) as Frame;
      frames.push(frame);
      replies.dispatchEvent(new Event(frame.tag ?? frame._tag));
      if (frame.tag && !frame.tag.startsWith("orchestration.subscribe")) {
        queueMicrotask(() => this.message({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: {} } }));
      }
    }
    message(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
  }
  const nextFrame = (tag: string) => within(new Promise<void>((done) => {
    replies.addEventListener(tag, () => done(), { once: true });
  }), `mock socket did not send ${tag}`);
  const nativeSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: MockSocket });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", nativeSocket));
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(
    url.endsWith("/shell") ? { threads: [thread("one", "running", "active"), thread("two", "completed")] } : { ticket: "fixture" },
  ));
  const engine = new T3Engine({ baseDir: "/state", vaultRoot: "/vault", homes: { claude: "/state/claude", codex: "/state/codex" }, bin: "fixture" });
  t.mock.method(engine.runtime, "start", async () => "fixture");
  t.mock.method(engine.runtime, "stop", async () => {});
  t.mock.method(engine.runtime, "token", async () => "fixture");
  const changes: [string, string | undefined][] = [];
  engine.onActivity((id, step) => changes.push([id, step]));

  const subscription = (id: string) => frames.findLast((f) => f.tag === "orchestration.subscribeThread" && f.payload?.threadId === id)?.id;
  const chunk = (id: string, ...values: unknown[]) => ws.message({ _tag: "Chunk", requestId: id, values });
  const step = (sequence: number, payload: unknown) => ({
    kind: "event", sequence, event: { type: "turn-item.updated", threadId: "one", runId: "active", occurredAt: at, payload },
  });
  const update = (summary: T3ThreadSummary, location?: string) => chunk(
    frames.find((f) => f.tag === "orchestration.subscribeShell")!.id!, { kind: "thread.updated", thread: summary, location },
  );

  const shellOpen = nextFrame("orchestration.subscribeShell");
  await engine.start();
  try {
    await shellOpen;
    const one = subscription("one")!;
    assert.ok(one);
    assert.equal(subscription("two"), undefined);
    update(thread("one", "running", "active"));
    assert.equal(frames.filter((f) => f.payload?.threadId === "one").length, 1);
    chunk(one, { kind: "synchronized" }, {
      kind: "snapshot", snapshotSequence: 10,
      projection: { turnItems: [{ kind: "command_execution", command: "npm test", runId: "active" }] },
    }, step(10, { kind: "file_search", query: "stale" }));
    const reading = { kind: "dynamic_tool", toolName: "read", input: { path: "/vault/plan.md" } };
    chunk(one, { kind: "unknown-event" }, step(11, { item: reading }), step(12, reading), step(13, { kind: "assistant_message" }));
    assert.equal(engine.activity("one"), "Reading plan.md");
    assert.deepEqual(changes, [["one", "Running npm test"], ["one", "Reading plan.md"]]);
    update(thread("one", "completed"));
    assert.equal(engine.activity("one"), undefined);
    assert.ok(frames.some((f) => f._tag === "Interrupt" && f.requestId === one), "idle thread stream interrupted");
    chunk(one, step(14, reading));
    assert.deepEqual(changes.at(-1), ["one", undefined]);

    await engine.send("two", "next");
    assert.ok(subscription("two"), "send discovered a working thread");
    update(thread("two", "running"), "archived");
    assert.ok(frames.some((f) => f._tag === "Interrupt" && f.requestId === subscription("two")));

    const id = await engine.launch({ threadId: "three", projectId: "project", title: "three", model: {}, text: "work" });
    assert.equal(id, "three");
    assert.ok(subscription(id), "launch discovered a working thread");
    await engine.stop();
    assert.ok(frames.some((f) => f._tag === "Interrupt" && f.requestId === subscription(id)));
  } finally {
    await engine.stop();
  }
});
