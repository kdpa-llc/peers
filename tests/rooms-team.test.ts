/** Rooms Team & Chat trial (SPEC §7): state words, active thread links, Stop scoping, mentions, model scope & provider availability. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BotStatus, Conversation, ModelChoice } from "../web/types.ts";
import {
  assignedPlaceLabel,
  canEditSharedBotSettings,
  composerAudienceNote,
  extractMentionedBots,
  failedRunSummary,
  modelScopePresentation,
  ModelSaveQueue,
  resolveProviderAvailability,
  roomsDockContent,
  roomsWorkLabel,
  recordedStop,
  StopTracker,
  teamAgentSummary,
  teamAgentThreads,
  teamAttentionIssues,
} from "../web/lib/rooms-team.ts";

test("#31 model saves keep their order across pickers and do not block another agent", async () => {
  const queue = new ModelSaveQueue();
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const provider = queue.run("web", async () => {
    seen.push("provider");
    await gate;
  });
  const effort = queue.run("web", async () => { seen.push("effort"); });
  const defaults = queue.run("web", async () => { seen.push("defaults"); });
  await queue.run("garden", async () => { seen.push("garden"); });
  const reopened = queue.pending("web");
  assert.ok(reopened);
  assert.equal(queue.pending("garden"), undefined);
  assert.deepEqual(seen, ["provider", "garden"]);
  release();
  await reopened;
  assert.equal(queue.pending("web"), undefined);
  await Promise.all([provider, effort, defaults]);
  assert.deepEqual(seen, ["provider", "garden", "effort", "defaults"]);
});

test("#31 a failed choice releases the next save without replaying a write", async () => {
  const queue = new ModelSaveQueue();
  const seen: string[] = [];
  const failure = queue.run("web", async () => {
    seen.push("declined");
    throw new Error("declined");
  });
  const next = queue.run("web", async () => { seen.push("next"); });
  await assert.rejects(failure, /declined/);
  await next;
  await queue.run("web", async () => { seen.push("later"); });
  assert.deepEqual(seen, ["declined", "next", "later"]);
});

function makeBot(overrides: Partial<BotStatus> = {}): BotStatus {
  return {
    id: "web",
    name: "Website Relaunch",
    color: "teal",
    kind: "folder",
    path: "Projects/Website Relaunch",
    archived: false,
    paused: false,
    needs_review: false,
    state: "idle",
    unread: 0,
    conversations: 1,
    model: { provider: "claude", model: "claude-sonnet-4-6" },
    ...overrides,
  };
}

test("teamAgentSummary gives every agent a distinct state word and never hides approval behind working", () => {
  const quiet = teamAgentSummary(makeBot());
  assert.equal(quiet.stateWord, "Quiet");
  assert.equal(quiet.place, "Projects/Website Relaunch");

  const vault = teamAgentSummary(makeBot({ id: "vault", name: "Vault", kind: "vault", path: "" }));
  assert.equal(vault.place, "Whole vault");
  assert.equal(assignedPlaceLabel(makeBot({ kind: "vault", path: "" })), "Whole vault");

  const review = teamAgentSummary(makeBot({ needs_review: true, state: "working", activity: "Reading notes" }));
  assert.equal(review.stateWord, "Review definition");
  assert.equal(review.tone, "attention");

  // A working thread must never hide a separate approval in T3.
  const workingAndWaiting = teamAgentSummary(
    makeBot({
      id: "tax",
      name: "Q1 Tax Filing",
      state: "working",
      activity: "Checking receipts",
      active_threads: [
        { thread_id: "t-wait", state: "waiting" },
        { thread_id: "t-work", state: "working", activity: "Checking receipts" },
      ],
    }),
    {
      needs_you: {
        waiting: [{ bot_id: "tax", thread_id: "t-wait", title: "Income summary" }],
      },
      working: [{ bot_id: "tax", thread_id: "t-work", title: "Receipt check", activity: "Checking receipts" }],
    },
  );
  assert.equal(workingAndWaiting.stateWord, "Waiting in T3");
  assert.equal(workingAndWaiting.hasSeparateApproval, true);
  assert.match(workingAndWaiting.detail, /Income summary/);
  assert.match(workingAndWaiting.detail, /Also working/);

  const asks = teamAgentSummary(makeBot({ open_asks: 2, ask_question: "Move mobile QA?" }));
  assert.equal(asks.stateWord, "Asks you");
  assert.match(asks.detail, /\+1 more/);

  const failed = teamAgentSummary(makeBot({ last_error: "Provider disconnected" }));
  assert.equal(failed.stateWord, "Failed run");
  assert.equal(failed.tone, "error");

  const paused = teamAgentSummary(makeBot({ paused: true, state: "paused" }));
  assert.equal(paused.stateWord, "Paused");

  const archived = teamAgentSummary(makeBot({ archived: true }));
  assert.equal(archived.stateWord, "Archived");

  const workingNoStep = teamAgentSummary(makeBot({ state: "working", activity: undefined }));
  assert.equal(workingNoStep.stateWord, "Working");
  assert.equal(workingNoStep.detail, "");
});

test("teamAgentThreads surfaces review, approval, question, failure and working before unread replies", () => {
  const bot = makeBot({
    id: "tax",
    name: "Q1 Tax Filing",
    needs_review: true,
    state: "working",
    active_threads: [
      { thread_id: "t-wait", state: "waiting" },
      { thread_id: "t-work-1", state: "working", activity: "Reading receipts" },
      { thread_id: "t-work-2", state: "working" },
    ],
  });
  const links = teamAgentThreads(bot, {
    needs_you: {
      waiting: [{ bot_id: "tax", thread_id: "t-wait", title: "Income summary" }],
      asks: [{ bot_id: "tax", thread_id: "t-ask", question: "Confirm filing date?" }],
      failures: [{ bot_id: "tax", thread_id: "t-fail", title: "Export CSV" }],
      replies: [{ bot_id: "tax", thread_id: "t-reply", title: "Draft ready" }],
    },
    working: [
      { bot_id: "tax", thread_id: "t-work-1", title: "Receipt check", activity: "Reading receipts" },
      { bot_id: "tax", thread_id: "t-work-2", title: "Summary check" },
    ],
  });
  assert.deepEqual(
    links.map((l) => [l.kind, l.threadId ?? null]),
    [
      ["review", null],
      ["waiting", "t-wait"],
      ["ask", "t-ask"],
      ["failure", "t-fail"],
      ["working", "t-work-1"],
      ["working", "t-work-2"],
      ["reply", "t-reply"],
    ],
  );
  // Deduplicates a thread appearing in both today.working and active_threads.
  assert.equal(links.filter((l) => l.threadId === "t-work-1").length, 1);
  // Archived agents expose no active thread links.
  assert.deepEqual(teamAgentThreads(makeBot({ archived: true, state: "working" }), {}), []);
});

test("teamAttentionIssues separates invalid definitions and missing assignments and hides them from members", () => {
  const today = {
    needs_you: {
      invalid: [{ folder: "Projects/Broken", reason: "Invalid YAML" }],
      lost: [{ bot_id: "old", bot: "Old Project", path: "Projects/Gone" }],
    },
  };
  const ownerIssues = teamAttentionIssues(today, true);
  assert.equal(ownerIssues.length, 2);
  assert.equal(ownerIssues[0]!.label, "Invalid definition");
  assert.equal(ownerIssues[1]!.label, "Missing assignment");
  assert.deepEqual(teamAttentionIssues(today, false), []);
});

test("roomsWorkLabel falls back to Working when step is missing and never leaks private thinking", () => {
  assert.equal(roomsWorkLabel("working", null, undefined, undefined, false), "Working");
  assert.equal(
    roomsWorkLabel("working", { startedAt: "2026-12-11T09:00:00Z", steps: [], thinking: "Secret chain of thought" }, undefined, undefined, false),
    "Working",
  );
  assert.equal(
    roomsWorkLabel(
      "working",
      { startedAt: "2026-12-11T09:00:00Z", steps: [{ id: "1", summary: "Reading notes", status: "running" }] },
      undefined,
      undefined,
      false,
    ),
    "Reading notes",
  );
  assert.equal(
    roomsWorkLabel("working", { startedAt: "2026-12-11T09:00:00Z", steps: [], text: "Drafting reply" }, undefined, undefined, false),
    "Writing",
  );
  assert.equal(roomsWorkLabel("working", null, "Reading notes", undefined, true), "Stopping…");
  assert.equal(roomsWorkLabel("sending", null, undefined, undefined, false), "Sending…");
});

test("a stop requires a recorded system event or an interrupted run on the last message", () => {
  const event = { role: "system" as const, text: "Stopped.", streaming: false };
  assert.ok(recordedStop(event));
  assert.ok(!recordedStop({ ...event, role: "owner" }));
  assert.ok(!recordedStop({ ...event, role: "bot" }));
  assert.ok(!recordedStop({ ...event, text: "Sent." }));
  const run = { run_id: "1", status: "interrupted", duration_ms: 1250, tokens: null, usage_status: "unavailable" as const, steps: 0 };
  assert.ok(recordedStop({ ...event, role: "bot", run }));
  assert.ok(!recordedStop({ ...event, role: "bot", run: { ...run, status: "completed" } }));
  assert.ok(!recordedStop({ ...event, role: "bot", run, streaming: true }));
});

test("StopTracker scopes stopping to one conversation and lets late completion win over stale Stopping", () => {
  const tracker = new StopTracker();
  tracker.markStopping("thread-a", 1000);
  assert.equal(tracker.isStopping("thread-a"), true);
  assert.equal(tracker.isStopping("thread-b"), false);

  // Late completion arrives on thread-a: clears stale Stopping without recording stopped.
  assert.equal(tracker.reconcile("thread-a", "idle", { settledStatus: "completed" }), true);
  assert.equal(tracker.isStopping("thread-a"), false);
  assert.equal(tracker.stoppedInfo("thread-a"), undefined);

  // Confirmed stop on thread-b records stopped info and clears when a new turn starts.
  tracker.markStopping("thread-b", 2000);
  assert.equal(tracker.reconcile("thread-b", "idle", { settledStatus: "stopped", durationMs: 4300, now: 3000 }), true);
  assert.equal(tracker.isStopping("thread-b"), false);
  assert.deepEqual(tracker.stoppedInfo("thread-b"), { at: 3000, durationMs: 4300 });
  assert.equal(tracker.reconcile("thread-b", "working"), true);
  assert.equal(tracker.stoppedInfo("thread-b"), undefined);
});

test("extractMentionedBots and composerAudienceNote surface recipients before dispatch", () => {
  const bots = [
    makeBot({ id: "web", name: "Website Relaunch" }),
    makeBot({ id: "fin", name: "Finances" }),
    makeBot({ id: "kit", name: "Kitchen Renovation" }),
    makeBot({ id: "old", name: "Old Archive", archived: true }),
  ];
  const found = extractMentionedBots(
    "Check with @Finances and @Kitchen Renovation (skip @Website Relaunch and @Old Archive)",
    bots,
    "web",
  );
  assert.deepEqual(found.map((b) => b.id), ["fin", "kit"]);
  assert.equal(composerAudienceNote(found.map((b) => b.name), 1), "Also sends to Finances, Kitchen Renovation");
  assert.equal(
    composerAudienceNote(found.map((b) => b.name), 3),
    "Also sends to Finances, Kitchen Renovation · Sent messages are shared with this vault",
  );
  assert.equal(composerAudienceNote([], 3), "Sent messages are shared with this vault");
  assert.equal(composerAudienceNote([], 1), "");
});

test("model scope separates current conversation from agent defaults, locks working turns and hides shared edits from members", () => {
  assert.equal(canEditSharedBotSettings({ role: "owner" }), true);
  assert.equal(canEditSharedBotSettings({ role: "member" }), false);

  const locked = modelScopePresentation({
    botName: "Kitchen Renovation",
    hasOpenThread: true,
    threadWorking: true,
    canEditDefaults: true,
    userCount: 2,
  });
  assert.equal(locked.canChangeCurrent, false);
  assert.match(locked.currentScopeNote, /Wait for the current turn to finish/);
  assert.match(locked.defaultsNote, /Affects everyone/);

  const memberScope = modelScopePresentation({
    botName: "Website Relaunch",
    hasOpenThread: true,
    threadWorking: false,
    canEditDefaults: false,
    userCount: 2,
  });
  assert.equal(memberScope.canChangeCurrent, true);
  assert.equal(memberScope.canEditDefaults, false);
  assert.match(memberScope.defaultsNote, /Only an owner/);

  const models: ModelChoice[] = [
    { provider: "claude", model: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true, efforts: [{ id: "high", label: "High" }] },
  ];
  const avail = resolveProviderAvailability(
    [
      { provider: "claude", ready: true },
      { provider: "codex", ready: false, message: "Sign in under Settings" },
    ],
    models,
  );
  assert.equal(avail.length, 2);
  assert.equal(avail[0]!.ready, true);
  assert.equal(avail[1]!.ready, false);
  assert.equal(avail[1]!.statusText, "Sign in under Settings");
});

test("roomsDockContent distinguishes multiple pending topics and falls back to Working", () => {
  const multi = roomsDockContent(
    makeBot({
      id: "tax",
      name: "Q1 Tax Filing",
      state: "working",
      active_threads: [
        { thread_id: "t1", state: "waiting" },
        { thread_id: "t2", state: "working" },
      ],
    }),
    { needs_you: { waiting: [{ bot_id: "tax", thread_id: "t1", title: "Income summary" }] } },
    undefined,
    "Projects/Q1 Tax Filing/Summary.md",
  );
  assert.equal(multi.dot, "needs");
  assert.match(multi.text, /Waiting in T3/);
  assert.match(multi.text, /Working/);

  const quiet = roomsDockContent(makeBot(), undefined, undefined, "Projects/Website Relaunch/Launch plan.md");
  assert.equal(quiet.dot, "");
  assert.equal(quiet.text, "Ask Website Relaunch about this note");
});

test("failedRunSummary states the interruption without claiming files stayed unchanged", () => {
  const conv: Conversation = {
    thread: {
      id: "t-fail",
      bot_id: "kit",
      title: "Delivery quotes",
      origin: "chat",
      state: "failed",
      activity: "Reading the oven shortlist",
      error: "Provider disconnected",
      created_at: "2026-12-11T09:00:00Z",
      updated_at: "2026-12-11T09:01:00Z",
      unread: false,
      archived: false,
    },
    messages: [],
    notes: [],
  };
  const summary = failedRunSummary(conv)!;
  assert.equal(summary.heading, "The run stopped early");
  assert.equal(summary.detail, "Provider disconnected");
  assert.equal(summary.lastActivity, "Reading the oven shortlist");
  assert.equal(summary.caveat, "We could not confirm whether files changed.");
});

test("Rooms Team wiring is strictly gated, preserves quickReplies untouched, has no HTML parsing, and scopes all CSS", () => {
  const readWeb = (p: string): string => readFileSync(new URL(`../web/${p}`, import.meta.url), "utf8");
  assert.match(readWeb("ui/agents.ts"), /roomsEnabled\("team"\)/);
  assert.match(readWeb("ui/dock.ts"), /roomsEnabled\("team"\)/);
  assert.match(readWeb("ui/work-turn.ts"), /roomsEnabled\("team"\)/);
  assert.match(readWeb("ui/botsettings.ts"), /roomsEnabled\("team"\)/);
  const botSrc = readWeb("ui/bot.ts");
  assert.match(botSrc, /roomsEnabled\("team"\)/);
  // quickReplies() keeps its existing contract.
  assert.match(
    botSrc,
    /function quickReplies\(bot: BotStatus, conv: Conversation\): HTMLElement \{\s*const answers = conv\.thread\.ask\?\.answers \?\? \[\];/,
  );

  for (const file of ["lib/rooms-team.ts", "ui/rooms-team.ts"]) {
    assert.doesNotMatch(readWeb(file), /innerHTML|insertAdjacentHTML|outerHTML/);
  }
  assert.doesNotMatch(readWeb("lib/rooms-team.ts"), /localStorage|sessionStorage|indexedDB/);

  // Every selector in rooms-team.css must be scoped under :root[data-rooms~="team"].
  const css = readWeb("styles/rooms-team.css");
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // Both wrappers contain actual selectors, which we still check individually.
  const withoutWrappers = stripped.replace(/@(?:media|container)\b[^{]*\{/g, "");
  for (const block of withoutWrappers.split("}")) {
    const idx = block.indexOf("{");
    if (idx < 0) continue;
    const selector = block.slice(0, idx).trim();
    if (!selector) continue;
    // Ignore commas inside selector functions like :is(...) or :not(...).
    // Every top-level selector still needs its own feature boundary.
    let top = selector;
    while (/\([^()]*\)/.test(top)) top = top.replace(/\([^()]*\)/g, "");
    for (const part of top.split(",")) {
      assert.match(part.trim(), /^:root\[data-rooms~="team"\]/, `unscoped selector: ${part.trim()}`);
    }
  }
});

test("a single unanswered message cannot also count as a separate update in the dock", () => {
  const bot = makeBot({ id: "launch", name: "Launch", unread: 1, open_asks: 1, last_line: "Outdated message" });
  const asks = [{ bot_id: bot.id, thread_id: "t1", question: "Move QA?" }];
  const one = roomsDockContent(bot, { needs_you: { asks, replies: [] } }, "An old reply");
  assert.equal(one.text, "Launch asks: Move QA?");
  const other = roomsDockContent(bot, { needs_you: { asks, replies: [{ bot_id: bot.id, thread_id: "t2", title: "Staffing" }] } });
  assert.equal(other.text, "Launch asks: Move QA? · Staffing");
});
