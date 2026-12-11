/** Demo states (T0.3): PEERS_DEMO_STATES holds demo agents in fixed states for screenshots. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DemoEngine, parseDemoStates } from "../src/vault/engine.ts";
import { botFor, makeVault } from "./helpers.ts";

test("parseDemoStates parses valid entries, skips blanks and duplicates, and reports malformed ones", () => {
  assert.deepEqual(parseDemoStates(undefined), { holds: [], errors: [] });
  assert.deepEqual(parseDemoStates("   "), { holds: [], errors: [] });

  assert.deepEqual(
    parseDemoStates(" Projects/Alpha = working ; ; Areas/Finances = replied ; Projects/Beta=waiting "),
    {
      holds: [
        { path: "Projects/Alpha", state: "working" },
        { path: "Areas/Finances", state: "replied" },
        { path: "Projects/Beta", state: "waiting" },
      ],
      errors: [],
    },
  );

  assert.deepEqual(
    parseDemoStates("Projects/Alpha=unknown"),
    {
      holds: [],
      errors: ['PEERS_DEMO_STATES: "Projects/Alpha=unknown" should be <agent path>=working, waiting, replied or asks'],
    },
  );

  assert.deepEqual(
    parseDemoStates("Projects/Alpha"),
    {
      holds: [],
      errors: ['PEERS_DEMO_STATES: "Projects/Alpha" should be <agent path>=working, waiting, replied or asks'],
    },
  );

  assert.deepEqual(
    parseDemoStates("=working"),
    {
      holds: [],
      errors: ['PEERS_DEMO_STATES: "=working" should be <agent path>=working, waiting, replied or asks'],
    },
  );

  assert.deepEqual(
    parseDemoStates("Projects/Alpha=asks"),
    {
      holds: [{ path: "Projects/Alpha", state: "asks" }],
      errors: [],
    },
  );

  assert.deepEqual(
    parseDemoStates("Projects/Alpha=working; Projects/Alpha = working; Projects/Alpha=waiting"),
    {
      holds: [
        { path: "Projects/Alpha", state: "working" },
        { path: "Projects/Alpha", state: "waiting" },
      ],
      errors: [],
    },
  );
});

test("applyDemoStates holds working, waiting, and replied states on botStatus and today", async () => {
  const fx = await makeVault();
  try {
    const warnings = await fx.app.applyDemoStates(
      "Projects/Alpha=working; Projects/Beta=waiting; Areas/Finances=replied",
    );
    assert.deepEqual(warnings, []);

    const alphaId = botFor(fx.app, "Projects/Alpha");
    const betaId = botFor(fx.app, "Projects/Beta");
    const financesId = botFor(fx.app, "Areas/Finances");

    const alpha = fx.app.botStatus(fx.app.requireBot(alphaId));
    const beta = fx.app.botStatus(fx.app.requireBot(betaId));
    const finances = fx.app.botStatus(fx.app.requireBot(financesId));

    assert.equal(alpha.state, "working");
    assert.equal(alpha.unread, 0);
    assert.equal(beta.state, "waiting");
    assert.equal(beta.unread, 0);
    assert.equal(finances.state, "idle");
    assert.equal(finances.unread, 1);

    const today = fx.app.today() as {
      needs_you: {
        waiting: { bot_id: string; title: string }[];
        replies: { bot_id: string; title: string }[];
      };
    };
    assert.equal(today.needs_you.waiting.length, 1);
    assert.equal(today.needs_you.waiting[0]!.bot_id, betaId);
    assert.equal(today.needs_you.replies.length, 1);
    assert.equal(today.needs_you.replies[0]!.bot_id, financesId);
  } finally {
    await fx.close();
  }
});

test("calling applyDemoStates twice reuses each held conversation", async () => {
  const fx = await makeVault();
  try {
    const spec = "Projects/Alpha=working; Projects/Beta=waiting; Areas/Finances=replied";
    assert.deepEqual(await fx.app.applyDemoStates(spec), []);
    assert.deepEqual(await fx.app.applyDemoStates(spec), []);

    assert.equal(fx.app.conversations.list(botFor(fx.app, "Projects/Alpha")).length, 1);
    assert.equal(fx.app.conversations.list(botFor(fx.app, "Projects/Beta")).length, 1);
    assert.equal(fx.app.conversations.list(botFor(fx.app, "Areas/Finances")).length, 1);
  } finally {
    await fx.close();
  }
});

test("missing agent produces a warning while valid entries still apply", async () => {
  const fx = await makeVault();
  try {
    const warnings = await fx.app.applyDemoStates("Projects/Gone=working;Projects/Alpha=working");
    assert.deepEqual(warnings, ['PEERS_DEMO_STATES: no active agent at "Projects/Gone"']);
    const alphaId = botFor(fx.app, "Projects/Alpha");
    assert.equal(fx.app.botStatus(fx.app.requireBot(alphaId)).state, "working");
  } finally {
    await fx.close();
  }
});

test("stopping a held working conversation turns the agent idle", async () => {
  const fx = await makeVault();
  try {
    assert.deepEqual(await fx.app.applyDemoStates("Projects/Alpha=working"), []);
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const [thread] = fx.app.conversations.list(alphaId);
    assert.ok(thread);
    assert.equal(fx.app.botStatus(fx.app.requireBot(alphaId)).state, "working");
    await fx.app.conversations.stop(thread.id);
    assert.equal(fx.app.botStatus(fx.app.requireBot(alphaId)).state, "idle");
  } finally {
    await fx.close();
  }
});

test("applyDemoStates is ignored outside demo mode", async () => {
  const fx = await makeVault();
  try {
    Object.defineProperty(fx.engine, "kind", { value: "t3" });
    const warnings = await fx.app.applyDemoStates("Projects/Alpha=working");
    assert.deepEqual(warnings, ["PEERS_DEMO_STATES is ignored: the agents are not scripted."]);
    assert.equal(fx.app.conversations.list(botFor(fx.app, "Projects/Alpha")).length, 0);
  } finally {
    await fx.close();
  }
});

test("restarting a DemoEngine turns a previously held waiting thread idle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-demo-hold-restart-"));
  try {
    const file = join(dir, "demo-engine.json");
    const first = new DemoEngine({ vaultRoot: dir, file, delayMs: 0 });
    const projectId = await first.ensureProject(dir, "Test");
    const threadId = first.hold({
      key: "Projects/Beta=waiting",
      projectId,
      title: "Check the income summary",
      state: "waiting",
      messages: [{ role: "user", text: "Check the income summary against last year's." }],
    });
    assert.equal(first.thread(threadId)?.state, "waiting");

    const second = new DemoEngine({ vaultRoot: dir, file, delayMs: 0 });
    assert.equal(second.thread(threadId)?.state, "idle");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyDemoStates with asks puts one open question in today().needs_you.asks (A5)", async () => {
  const fx = await makeVault();
  try {
    const warnings = await fx.app.applyDemoStates("Projects/Alpha=asks");
    assert.deepEqual(warnings, []);
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const today = fx.app.today() as {
      needs_you: {
        asks: { bot_id: string; bot: string; thread_id: string; question: string; answers: string[]; at: string }[];
        replies: { bot_id: string; thread_id: string }[];
      };
    };
    assert.equal(today.needs_you.asks.length, 1);
    assert.equal(today.needs_you.asks[0]!.bot_id, alphaId);
    assert.equal(today.needs_you.asks[0]!.bot, "Alpha");
    assert.equal(today.needs_you.asks[0]!.question, "Move mobile QA two days earlier?");
    assert.deepEqual(today.needs_you.asks[0]!.answers, ["Move QA to Tue 9 Mar", "Keep Thu 11 Mar"]);
    assert.equal(today.needs_you.replies.length, 0);
  } finally {
    await fx.close();
  }
});
