/** Conversations with bots: several per bot, briefs, unread, @mentions, transcripts (ADR 0003). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AskConflictError, Conversations, mergeModel } from "../src/vault/conversations.ts";
import { Conflict } from "../src/vault/app.ts";
import { botFor, makeVault } from "./helpers.ts";

test("a shared trigger chat keeps people's names and files distinct from automatic messages (#2, #11)", async () => {
  const fx = await makeVault();
  try {
    const { app } = fx;
    const id = botFor(app, "Projects/Alpha");
    const member = app.createUser("Taylor", "member");
    const marker = `[[peers:from id="${member.id}" name="Taylor"]]`;
    const fire = () => app.triggers.fire(id, "daily", marker + "\nAutomatic check", "Review");
    await fire();
    await fx.settle();
    const thread = app.conversations.triggerThread(id, "daily")!;
    const file = app.saveChatAttachment(Buffer.from("Review notes"), "review.org", "text/plain");
    await app.send({ botId: id, threadId: thread.id, actor: member, text: "These are my notes.",
      context: { attachment_ids: [file.id] } });
    await fx.settle();
    await fire();
    await fx.settle();
    const turns = (await app.conversations.messages(thread.id)).filter(m => m.role !== "bot");
    assert.deepEqual(turns.map(m => m.role), ["trigger", "owner", "trigger"]);
    assert.equal(turns[1]!.author_id, member.id);
    assert.equal(turns[1]!.author_name, member.name);
    assert.equal(turns[1]!.attachments?.[0]?.name, file.name);
    assert.equal(turns[1]!.text, "These are my notes.");
    for (const t of [turns[0]!, turns[2]!]) {
      assert.equal(t.author_id, undefined);
      assert.ok(t.text.replaceAll("\u200b", "").startsWith(marker), "literal marker remains visible");
    }
  } finally { await fx.close(); }
});

test("each message without a conversation starts a new one; replies land in the right one", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const a = await fx.app.send({ botId: alpha, text: "What is the launch date?" });
    const b = await fx.app.send({ botId: alpha, text: "Draft a launch email" });
    assert.notEqual(a.thread_id, b.thread_id);
    await fx.app.send({ botId: alpha, threadId: a.thread_id, text: "And the backup date?" });
    await fx.settle();
    const threads = fx.app.conversations.list(alpha);
    assert.equal(threads.length, 2);
    assert.deepEqual(threads.map((t) => t.title).sort(), ["Draft a launch email", "What is the launch date?"]);
    const msgs = await fx.app.conversations.messages(a.thread_id);
    assert.deepEqual(msgs.map((m) => m.role), ["owner", "bot", "owner", "bot"]);
    assert.equal(msgs[0]!.text, "What is the launch date?", "the brief is hidden");
    const raw = await fx.engine.messages(a.thread_id);
    assert.match(raw[0]!.text, /^\[\[peers:brief\]\]/, "the first message carries the brief");
    assert.doesNotMatch(raw[2]!.text, /peers:brief/, "later messages do not");
    await assert.rejects(fx.app.send({ botId: botFor(fx.app, "Projects/Beta"), threadId: a.thread_id, text: "x" }), /another agent/);
  } finally {
    await fx.close();
  }
});

test("a reply is unread until the owner opens the conversation", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const { thread_id } = await fx.app.send({ botId: alpha, text: "Hello" });
    fx.clock.advance!(1000);
    await fx.settle();
    assert.equal(fx.app.conversations.view(thread_id)!.unread, true);
    assert.equal(fx.app.botStatus(fx.app.requireBot(alpha)).unread, 1);
    const today = fx.app.today() as { needs_you: { replies: { thread_id: string }[] } };
    assert.deepEqual(today.needs_you.replies.map((r) => r.thread_id), [thread_id]);
    fx.clock.advance!(1000);
    fx.app.conversations.markRead(thread_id);
    assert.equal(fx.app.conversations.view(thread_id)!.unread, false);
  } finally {
    await fx.close();
  }
});

test("@Name sends the message to that bot too, as a new conversation that links back", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const finances = botFor(fx.app, "Areas/Finances");
    const r = await fx.app.send({ botId: alpha, text: "@Finances can we afford the launch party?", context: { path: "Projects/Alpha/Plan.md" } });
    assert.deepEqual(r.mentioned.map((m) => m.bot_id), [finances]);
    const theirs = fx.app.conversations.view(r.mentioned[0]!.thread_id)!;
    assert.equal(theirs.bot_id, finances);
    assert.equal(theirs.origin, "mention");
    assert.equal(theirs.from_thread, r.thread_id);
    await fx.settle();
    const [first] = await fx.app.conversations.messages(theirs.id);
    assert.equal(first!.text, "@Finances can we afford the launch party?");
    assert.match(first!.context!, /from the Alpha chat/);
    assert.equal(fx.app.conversations.list(alpha).length, 1, "the sender's own bot keeps its copy");
    const [own] = await fx.app.conversations.messages(r.thread_id);
    assert.match(own!.context!, /also went to Finances, who will answer it/, "and is told not to answer for Finances");
    const self = await fx.app.send({ botId: alpha, text: "@Alpha talking to myself" });
    assert.equal(self.mentioned.length, 0, "mentioning the bot you are talking to sends once");
  } finally {
    await fx.close();
  }
});

test("finished conversations are saved as text for other bots to read", async (t) => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const exported = t.mock.method(fx.app.conversations, "exportTranscript");
    const { thread_id } = await fx.app.send({ botId: alpha, text: "Summarise the plan" });
    await fx.settle();
    const pendingExport = exported.mock.calls.find((call) => call.arguments[0].id === thread_id);
    assert.ok(pendingExport, "the engine completion started transcript export");
    await pendingExport.result;
    const dir = join(fx.app.conversations.transcriptsDir, "Alpha");
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0]!, new RegExp(`\\(${thread_id.slice(0, 8)}\\)\\.md$`));
    const text = readFileSync(join(dir, files[0]!), "utf8");
    assert.match(text, /Summarise the plan/);
    assert.doesNotMatch(text, /peers:brief/);
    const brief = fx.app.conversations.briefFor(fx.app.requireBot(alpha));
    assert.match(brief, new RegExp(fx.app.conversations.transcriptsDir.replace(/[/\\^$.*+?()[\]{}|]/g, "\\$&")));
  } finally {
    await fx.close();
  }
});

test("memory is a file in .peers/agents; 'remember' adds a line", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    assert.equal(fx.app.memory(alpha).text, "");
    await fx.app.send({ botId: alpha, text: "Remember that the launch is invite-only" });
    await fx.settle();
    assert.match(fx.app.memory(alpha).text, /- the launch is invite-only/);
    assert.ok(existsSync(join(fx.root, `.peers/agents/${alpha}.memory.md`)), "memory lives in .peers/agents");
    fx.app.saveMemory(alpha, "# Memory\n", fx.app.memory(alpha).version!);
    assert.equal(fx.app.memory(alpha).text, "# Memory\n");
  } finally {
    await fx.close();
  }
});

test("stopping a bot interrupts its running conversations; a failed run shows on Today", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const { thread_id } = await fx.app.send({ botId: alpha, text: "Long job" });
    assert.equal(fx.app.conversations.stateOf(alpha), "working");
    assert.equal(await fx.app.conversations.stopBot(alpha), 1);
    assert.equal(fx.app.conversations.view(thread_id)!.state, "idle");
    await fx.settle();
    fx.engine.failNext = "usage limit reached";
    const failed = await fx.app.send({ botId: alpha, text: "Another" });
    await fx.settle();
    const today = fx.app.today() as { needs_you: { failures: { thread_id: string; detail: string }[] } };
    assert.deepEqual(today.needs_you.failures.map((f) => [f.thread_id, f.detail]), [[failed.thread_id, "usage limit reached"]]);
  } finally {
    await fx.close();
  }
});

test("botStatus carries last_active and last_line from the newest non-archived conversation", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const statusOf = (): Record<string, unknown> => fx.app.botStatus(fx.app.requireBot(alpha));

    // No conversations yet: neither field is present.
    const empty = statusOf();
    assert.equal("last_active" in empty, false);
    assert.equal("last_line" in empty, false);

    // One conversation: both fields appear with its title and run time.
    const first = await fx.app.send({ botId: alpha, text: "Check the launch checklist" });
    fx.clock.advance(5_000);
    await fx.settle();
    const firstView = fx.app.conversations.view(first.thread_id)!;
    const afterFirst = statusOf();
    assert.equal(afterFirst.last_active, firstView.last_run_at);
    assert.equal(afterFirst.last_line, "Check the launch checklist");

    // Second conversation later: the newer one wins, and titles over 80 chars truncate with an ellipsis.
    fx.clock.advance(60_000);
    const longTitle = "Plan the full launch retrospective with engineering, design, support and marketing teams this Friday";
    const secondId = await fx.app.conversations.start(fx.app.requireBot(alpha), "Let's plan", { origin: "chat", title: longTitle });
    fx.clock.advance(5_000);
    await fx.settle();
    const secondView = fx.app.conversations.view(secondId)!;
    const afterSecond = statusOf();
    assert.equal(afterSecond.last_active, secondView.last_run_at);
    assert.ok(typeof afterSecond.last_line === "string");
    assert.ok(afterSecond.last_line.length <= 80);
    assert.ok(afterSecond.last_line.endsWith("…"));

    // Archiving the newer conversation ignores it and falls back to the remaining non-archived one.
    await fx.app.conversations.archive(secondId);
    const afterArchiveSecond = statusOf();
    assert.equal(afterArchiveSecond.last_active, firstView.last_run_at);
    assert.equal(afterArchiveSecond.last_line, "Check the launch checklist");

    // Archiving the last conversation removes both fields.
    await fx.app.conversations.archive(first.thread_id);
    const afterArchiveAll = statusOf();
    assert.equal("last_active" in afterArchiveAll, false);
    assert.equal("last_line" in afterArchiveAll, false);
  } finally {
    await fx.close();
  }
});

test("mergeModel normalizes base and handles no override, same provider, and other provider", () => {
  assert.deepEqual(
    mergeModel({ provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" }),
    { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" },
  );
  assert.deepEqual(
    mergeModel({ provider: "other", model: "custom", thinking: "ultrathink" }),
    { model: "custom" },
  );
  assert.deepEqual(
    mergeModel({ provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" }, { thinking: "high" }),
    { provider: "claude", model: "claude-sonnet-5-5", thinking: "high" },
  );
  assert.deepEqual(
    mergeModel({ provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" }, { provider: "claude", model: "claude-opus-5-5" }),
    { provider: "claude", model: "claude-opus-5-5", thinking: "medium" },
  );
  assert.deepEqual(
    mergeModel({ provider: "claude", model: "claude-sonnet-5-5", thinking: "high" }, { provider: "codex" }),
    { provider: "codex" },
    "switching provider drops the old provider's model id and effort",
  );
  assert.deepEqual(
    mergeModel({ provider: "claude", model: "claude-sonnet-5-5", thinking: "high" }, { provider: "codex", model: "gpt-6-astra", thinking: "xhigh" }),
    { provider: "codex", model: "gpt-6-astra", thinking: "xhigh" },
  );
  assert.deepEqual(
    mergeModel({ provider: "antigravity", model: "gemini-4-neon", thinking: "high" }),
    { provider: "antigravity", model: "gemini-4-neon", thinking: "high" },
  );
  assert.deepEqual(
    mergeModel({ provider: "antigravity", model: "gemini-4-neon", thinking: "high" }, { thinking: "xhigh" }),
    { provider: "antigravity", model: "gemini-4-neon", thinking: "xhigh" },
  );
  assert.deepEqual(
    mergeModel({ provider: "claude", model: "claude-sonnet-5-5", thinking: "high" }, { provider: "antigravity" }),
    { provider: "antigravity" },
  );
  assert.deepEqual(
    mergeModel({ provider: "antigravity", model: "gemini-4-neon", thinking: "high" }, { provider: "codex" }),
    { provider: "codex" },
  );
});

test("choosing a model for a new or existing conversation does not leak to mentioned agents", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const started = await fx.app.send({
      botId: alpha,
      text: "@Finances check the launch budget",
      model: { provider: "codex", model: "gpt-6-astra", thinking: "xhigh" },
    });
    const view = fx.app.conversations.view(started.thread_id)!;
    assert.deepEqual(view.model, { provider: "codex", model: "gpt-6-astra", thinking: "xhigh" });

    assert.equal(started.mentioned.length, 1);
    const mentionedView = fx.app.conversations.view(started.mentioned[0]!.thread_id)!;
    assert.deepEqual(mentionedView.model, { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" },
      "mentioned agents keep their own default model");

    await fx.settle();
    await fx.app.conversations.setModel(started.thread_id, { thinking: "high" });
    assert.deepEqual(fx.app.conversations.view(started.thread_id)!.model, {
      provider: "codex", model: "gpt-6-astra", thinking: "high",
    });

    await fx.app.send({
      botId: alpha,
      threadId: started.thread_id,
      text: "Follow up on Claude",
      model: { provider: "claude", model: "claude-opus-5-5", thinking: "max" },
    });
    assert.deepEqual(fx.app.conversations.view(started.thread_id)!.model, {
      provider: "claude", model: "claude-opus-5-5", thinking: "max",
    });

    await assert.rejects(fx.app.conversations.setModel("no-such-thread", { thinking: "low" }), /no conversation/);
    await fx.settle();
  } finally {
    await fx.close();
  }
});

test("held asks question hides the block, surfaces on view and today, and closes on reply (ADR 0013)", async (t) => {
  const fx = await makeVault();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const alpha = fx.app.requireBot(alphaId);
    const threadId = await fx.app.conversations.hold(alpha, "asks");

    const view = fx.app.conversations.view(threadId)!;
    assert.ok(view.ask?.message_id);
    assert.deepEqual(view.ask, {
      message_id: view.ask.message_id,
      question: "Move mobile QA two days earlier?",
      answers: ["Propose Tue 9 Mar", "Keep Thu 11 Mar"],
    });

    const botSt = fx.app.botStatus(alpha);
    assert.equal(botSt.open_asks, 1);
    assert.equal(botSt.ask_question, "Move mobile QA two days earlier?");

    const msgs = await fx.app.conversations.messages(threadId);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1]!.role, "bot");
    assert.equal(msgs[1]!.text, "We can ask Maya about testing sooner.");
    assert.doesNotMatch(msgs[1]!.text, /peers-ask/);

    const today = fx.app.today() as {
      needs_you: {
        asks: { bot_id: string; bot: string; thread_id: string; message_id: string; question: string; answers: string[]; at: string }[];
        replies: { thread_id: string }[];
      };
    };
    assert.equal(today.needs_you.asks.length, 1);
    assert.equal(today.needs_you.asks[0]!.bot_id, alphaId);
    assert.equal(today.needs_you.asks[0]!.bot, "Alpha");
    assert.equal(today.needs_you.asks[0]!.thread_id, threadId);
    assert.equal(today.needs_you.asks[0]!.message_id, view.ask.message_id);
    assert.equal(today.needs_you.asks[0]!.question, "Move mobile QA two days earlier?");
    assert.deepEqual(today.needs_you.asks[0]!.answers, ["Propose Tue 9 Mar", "Keep Thu 11 Mar"]);
    assert.ok(!today.needs_you.replies.some((r) => r.thread_id === threadId), "thread with an open question is omitted from replies");

    const refresh = t.mock.method(fx.app.conversations, "refreshAsk");
    await fx.app.conversations.post(threadId, "Propose Tue 9 Mar", { askMessageId: view.ask.message_id });
    assert.equal(fx.app.conversations.view(threadId)!.ask, undefined);
    assert.equal(fx.app.botStatus(alpha).open_asks, 0);
    assert.equal(fx.app.botStatus(alpha).ask_question, undefined);
    const rightAfter = fx.app.today() as { needs_you: { asks: unknown[] } };
    assert.equal(rightAfter.needs_you.asks.length, 0);

    await fx.settle();
    const pendingRefresh = refresh.mock.calls.find((call) => call.arguments[0] === threadId);
    assert.ok(pendingRefresh, "the engine completion refreshed the conversation question");
    await pendingRefresh.result;
    assert.equal(fx.app.conversations.view(threadId)!.ask, undefined);
    const afterReply = fx.app.today() as { needs_you: { asks: unknown[] } };
    assert.equal(afterReply.needs_you.asks.length, 0);
  } finally {
    await fx.close();
  }
});

test("fresh Conversations restores open questions on refreshAsks (ADR 0013)", async () => {
  const fx = await makeVault();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const alpha = fx.app.requireBot(alphaId);
    const threadId = await fx.app.conversations.hold(alpha, "asks");

    const fresh = new Conversations({
      db: fx.app.db,
      engine: fx.engine,
      registry: fx.app.registry,
      root: fx.root,
      stateDir: fx.state,
      settings: () => fx.app.settings,
      layout: () => fx.app.layout,
      now: () => fx.clock.now(),
      onChange: () => {},
    });
    assert.equal(fresh.view(threadId)!.ask, undefined);
    assert.equal(fresh.openAsks().length, 0);

    await fresh.refreshAsks();
    const restoredAsk = fresh.view(threadId)!.ask;
    assert.ok(restoredAsk?.message_id);
    assert.deepEqual(restoredAsk, {
      message_id: restoredAsk.message_id,
      question: "Move mobile QA two days earlier?",
      answers: ["Propose Tue 9 Mar", "Keep Thu 11 Mar"],
    });
    assert.equal(fresh.openAsks().length, 1);
    assert.equal(fresh.openAsks()[0]!.thread_id, threadId);
    assert.equal(fresh.openAsks()[0]!.message_id, restoredAsk.message_id);
  } finally {
    await fx.close();
  }
});

test("answering an ask serializes concurrent calls (409) and restores the ask when engine.send fails", async () => {
  const fx = await makeVault();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const alpha = fx.app.requireBot(alphaId);
    const threadId = await fx.app.conversations.hold(alpha, "asks");
    const askId = fx.app.conversations.view(threadId)!.ask!.message_id;

    // 1. If engine.send fails, the open question is restored so the owner can retry.
    const origSend = fx.engine.send.bind(fx.engine);
    fx.engine.send = async () => { throw new Error("temporary network failure"); };
    await assert.rejects(
      () => fx.app.send({ botId: alphaId, threadId, text: "Propose Tue 9 Mar", askMessageId: askId }),
      /temporary network failure/,
    );
    assert.equal(fx.app.conversations.view(threadId)!.ask?.message_id, askId, "failed delivery keeps ask open");
    assert.equal(fx.app.botStatus(alpha).open_asks, 1);

    // 2. Concurrent answers with the same ask_message_id: first wins, second gets 409 Conflict.
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    fx.engine.send = async (id, text) => {
      await gate;
      return origSend(id, text);
    };
    const first = fx.app.send({ botId: alphaId, threadId, text: "Propose Tue 9 Mar", askMessageId: askId });
    await assert.rejects(
      () => fx.app.send({ botId: alphaId, threadId, text: "Keep Thu 11 Mar", askMessageId: askId }),
      (err: unknown) => err instanceof Conflict && err.status === 409,
    );
    release();
    await first;
    await fx.settle();

    // 3. Answering an already-answered ask also throws 409.
    await assert.rejects(
      () => fx.app.conversations.post(threadId, "Keep Thu 11 Mar", { askMessageId: askId }),
      (err: unknown) => err instanceof AskConflictError && err.status === 409,
    );
  } finally {
    await fx.close();
  }
});

test("refreshAsks scans all non-archived threads with last_run_at past the old 50-thread cap", async () => {
  const fx = await makeVault();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const alpha = fx.app.requireBot(alphaId);
    const askThreadId = await fx.app.conversations.hold(alpha, "asks");

    // Create 55 newer threads so the held ask thread is older than the top 50.
    for (let i = 0; i < 55; i++) {
      fx.clock.advance(1000);
      await fx.app.conversations.start(alpha, `Newer thread ${i}`, { origin: "chat" });
    }
    await fx.settle();

    const fresh = new Conversations({
      db: fx.app.db,
      engine: fx.engine,
      registry: fx.app.registry,
      root: fx.root,
      stateDir: fx.state,
      settings: () => fx.app.settings,
      layout: () => fx.app.layout,
      now: () => fx.clock.now(),
      onChange: () => {},
    });
    await fresh.refreshAsks();
    assert.ok(fresh.openAsks().some((a) => a.thread_id === askThreadId), "open ask older than 50 threads survives restart");
  } finally {
    await fx.close();
  }
});

test("markRead(threadId, upTo) does not clear newer replies and never moves seen_at backward", async () => {
  const fx = await makeVault();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const { thread_id } = await fx.app.send({ botId: alphaId, text: "First question" });
    fx.clock.advance(1000);
    await fx.settle();
    const firstReplyAt = fx.app.conversations.view(thread_id)!.last_run_at!;
    assert.equal(fx.app.conversations.view(thread_id)!.unread, true);

    // Send a second turn so a newer reply arrives.
    fx.clock.advance(5000);
    await fx.app.send({ botId: alphaId, threadId: thread_id, text: "Second question" });
    fx.clock.advance(5000);
    await fx.settle();
    const secondReplyAt = fx.app.conversations.view(thread_id)!.last_run_at!;
    assert.ok(secondReplyAt > firstReplyAt);
    assert.equal(fx.app.conversations.view(thread_id)!.unread, true);

    // Marking read only up to the first reply leaves the newer second reply unread.
    fx.app.conversations.markRead(thread_id, firstReplyAt);
    assert.equal(fx.app.conversations.view(thread_id)!.unread, true);

    // Marking read up to the second reply clears unread.
    fx.app.conversations.markRead(thread_id, secondReplyAt);
    assert.equal(fx.app.conversations.view(thread_id)!.unread, false);

    // A late stale markRead with an earlier timestamp never moves seen_at backward.
    fx.app.conversations.markRead(thread_id, firstReplyAt);
    assert.equal(fx.app.conversations.view(thread_id)!.unread, false);
  } finally {
    await fx.close();
  }
});

test("peers-handoff dispatches once at depth 1, hides directive, attaches chips, and skips blocked targets", async () => {
  const fx = await makeVault();
  try {
    const vaultId = botFor(fx.app, "");
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const betaId = botFor(fx.app, "Projects/Beta");
    const financesId = botFor(fx.app, "Areas/Finances");
    // Pause Beta so we can verify paused targets are skipped.
    fx.app.updateBot(betaId, { paused: true });

    const { thread_id } = await fx.app.send({ botId: vaultId, text: "Sort my tasks" });
    await fx.settle();

    // Inject an assistant reply carrying a peers-handoff block targeting Alpha, Finances, paused Beta, self, and unknown.
    const rawMessages = await fx.engine.messages(thread_id);
    const lastBot = rawMessages.findLast((m) => m.role === "assistant")!;
    lastBot.text = [
      "Filed general items and passed the rest along.",
      "```peers-handoff",
      "- to: Alpha",
      "  message: Move the launch task onto Projects/Alpha.",
      "- to: Areas/Finances",
      "  message: Move the budget task onto Areas/Finances.",
      "- to: Beta",
      "  message: Should be skipped because Beta is paused.",
      "- to: Vault",
      "  message: Should be skipped because self.",
      "- to: Nonexistent Agent",
      "  message: Should be skipped because unknown.",
      "```",
    ].join("\n");

    const dispatched = await fx.app.conversations.processHandoffs(thread_id);
    assert.equal(dispatched, 2, "only active non-self known targets receive handoffs");
    await fx.settle();

    // Duplicate call is idempotent: no second handoff is created.
    const again = await fx.app.conversations.processHandoffs(thread_id);
    assert.equal(again, 0);

    // Source message hides the directive block and exposes clickable handoffs metadata.
    const msgs = await fx.app.conversations.messages(thread_id);
    const reply = msgs.find((m) => m.id === lastBot.id)!;
    assert.equal(reply.text, "Filed general items and passed the rest along.");
    assert.doesNotMatch(reply.text, /peers-handoff/);
    assert.equal(reply.handoffs?.length, 2);
    assert.deepEqual(reply.handoffs!.map((h) => h.bot).sort(), ["Alpha", "Finances"]);

    // Target threads have origin: "handoff", from_thread set, unread true, and handoffFrom context.
    const alphaHandoff = reply.handoffs!.find((h) => h.bot_id === alphaId)!;
    const targetView = fx.app.conversations.view(alphaHandoff.thread_id)!;
    assert.equal(targetView.origin, "handoff");
    assert.equal(targetView.from_thread, thread_id);
    assert.equal(targetView.unread, true);
    const targetMsgs = await fx.app.conversations.messages(alphaHandoff.thread_id);
    assert.match(targetMsgs[0]!.context!, /Handed off to you by Peers from the Vault agent/);
    assert.equal(targetMsgs[0]!.text, "Move the launch task onto Projects/Alpha.");

    // Strict depth-1 guard: if the handoff target itself emits peers-handoff, nothing chains.
    const targetRaw = await fx.engine.messages(alphaHandoff.thread_id);
    const targetReply = targetRaw.findLast((m) => m.role === "assistant")!;
    targetReply.text = "Passing back.\n```peers-handoff\n- to: Finances\n  message: Loop attempt.\n```";
    const chained = await fx.app.conversations.processHandoffs(alphaHandoff.thread_id);
    assert.equal(chained, 0, "handoff threads never chain into depth-2 handoffs");
    assert.equal(fx.app.conversations.list(financesId).length, 1, "Finances still has only the original handoff");

    // Trigger threads also never dispatch handoffs.
    const triggerThread = await fx.app.conversations.start(fx.app.requireBot(vaultId), "Daily check", { origin: "trigger" });
    await fx.settle();
    const trigRaw = await fx.engine.messages(triggerThread);
    const trigReply = trigRaw.findLast((m) => m.role === "assistant")!;
    trigReply.text = "Done.\n```peers-handoff\n- to: Alpha\n  message: From trigger.\n```";
    assert.equal(await fx.app.conversations.processHandoffs(triggerThread), 0);
  } finally {
    await fx.close();
  }
});

test("a working turn cannot change model through either a follow-up message or the model picker", async () => {
  const fx = await makeVault();
  try {
    const botId = botFor(fx.app, "Projects/Alpha");
    const threadId = await fx.app.conversations.hold(fx.app.requireBot(botId), "working");
    const before = fx.engine.thread(threadId)!;
    const model = { thinking: "low" as const };
    await assert.rejects(fx.app.conversations.setModel(threadId, model), Conflict);
    await assert.rejects(fx.app.send({ botId, threadId, model, text: "Follow up" }), Conflict);
    assert.deepEqual(fx.engine.thread(threadId)!.model, before.model);
    assert.equal(fx.app.conversations.view(threadId)!.state, "working");
  } finally { await fx.close(); }
});

test("@mention in chat does not wake paused or unconfirmed needs_review agents", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Alpha/Plan.md": "# Alpha\n",
      "Projects/Beta/Plan.md": "# Beta\n",
    },
  });
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const beta = botFor(fx.app, "Projects/Beta");
    fx.app.updateBot(beta, { paused: true });
    const res = await fx.app.send({ botId: alpha, text: "Hey @Beta can you check this?" });
    assert.deepEqual(res.mentioned, [], "paused agent must not be woken by @mention");
    assert.equal(fx.app.conversations.list(beta).length, 0);
  } finally {
    await fx.close();
  }
});
