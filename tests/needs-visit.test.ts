import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyWork, type DecisionItem } from "../web/lib/decisions.ts";
import { finishNeeds, recordNeedsRead, reviewSummary, settleNeed, startNeeds, syncNeeds } from "../web/lib/needs.ts";
import { BASE_FILES, makeVault } from "./helpers.ts";

test("#18 actions, messages, role-gated waits and unresolved work have distinct identities", () => {
  const question = (key: string): DecisionItem => ({ key, kind: "question", answers: { messageId: key },
    conversation: { threadId: "t" + key } });
  const wait: DecisionItem = { key: "approval", needsKind: "waiting", conversation: { threadId: "ta" } };
  const items: DecisionItem[] = [question("a"), question("b"), wait, question("a"),
    { key: "read", needsKind: "reply" }, { key: "no-action", kind: "question" }];
  const owner = classifyWork(items, true, true);
  assert.equal(owner.headline, "3 decisions");
  assert.deepEqual(owner.action.map((i) => i.key), ["a", "b", "approval"]);
  assert.deepEqual(owner.updates.map((i) => i.key), ["read", "no-action"]);
  for (const [owns, available] of [[false, true], [true, false], [false, false]] as const) {
    const s = classifyWork(items, owns, available);
    assert.equal(s.headline, "2 decisions");
    assert.deepEqual(s.waiting, [wait]);
    assert.equal(classifyWork([wait], owns, available).headline, "No decisions waiting");
  }
  const repair = { key: "source", urgent: true, open: () => {} };
  const withLater = classifyWork([...items, repair], true, true, 61);
  assert.equal(withLater.action[0], repair);
  assert.equal(withLater.workCount, 65);
  assert.equal(withLater.count, 65);
  assert.equal(withLater.headline, "65 need attention");
});

test("Home sidebar count and headline share one count including pending assistant reviews", () => {
  const question = (key: string): DecisionItem => ({
    key,
    kind: "question",
    answers: { messageId: key },
    conversation: { threadId: "t" + key },
  });
  const repair: DecisionItem = { key: "review:a", urgent: true, open: () => {} };

  // 2 work items + 1 pending assistant review -> Home count 3 and "3 need attention" (never "Home 3" beside "2 need attention").
  const mixed = classifyWork([repair, question("q1")], true, true, 0, 1);
  assert.equal(mixed.workCount, 2);
  assert.equal(mixed.count, 3);
  assert.equal(mixed.headline, "3 need attention");

  // 2 questions + 1 pending assistant review -> also 3 need attention.
  const questionsPlusReview = classifyWork([question("q1"), question("q2")], true, true, 0, 1);
  assert.equal(questionsPlusReview.workCount, 2);
  assert.equal(questionsPlusReview.count, 3);
  assert.equal(questionsPlusReview.headline, "3 need attention");

  // Only pending assistant reviews -> specific assistant review headline with matching count.
  const oneReview = classifyWork([], true, true, 0, 1);
  assert.equal(oneReview.workCount, 0);
  assert.equal(oneReview.count, 1);
  assert.equal(oneReview.headline, "1 assistant review");

  const twoReviews = classifyWork([], true, true, 0, 2);
  assert.equal(twoReviews.workCount, 0);
  assert.equal(twoReviews.count, 2);
  assert.equal(twoReviews.headline, "2 assistant reviews");
});

test("a review counts answers, read updates and outstanding items separately and freezes on Finish", () => {
  const all = [{ key: "ask" }, { key: "leave" }, { key: "update", reply: { threadId: "same", at: "a" } }];
  const queue = settleNeed(startNeeds(all), "ask", { kind: "answered", choice: "Monday" });
  const read = recordNeedsRead(queue, { threadId: "same", at: "a" });
  assert.equal(read.current, "ask");
  const end = finishNeeds(read);
  assert.equal(reviewSummary(end), "1 answered · 1 read · 1 still pending");
  assert.equal(reviewSummary(syncNeeds(end, [...all, { key: "arrival" }])), reviewSummary(end));
});

test("#18 Home totals survive 60+ ordinary changes and keep a source first, with an exact per-reader continuation", async () => {
  const files: Record<string, string> = { ...BASE_FILES, "Sources/Original.md": "Primary", "Hidden/Secret.md": "Private" };
  for (let i = 0; i < 150; i++) files["Projects/Alpha/" + i + ".md"] = "Content " + i;
  const fx = await makeVault({ files });
  try {
    const { app } = fx;
    app.updateLayout({ ...app.layout, sources: ["Sources"], hidden: ["Hidden"] });
    const member = app.createUser("Jo", "member").id;
    // Simulate existing readers who have not inspected the newly arrived revisions.
    app.db.exec("DELETE FROM vault_user_seen");
    app.db.exec("UPDATE vault_files SET outside_scope=1, author='vault' WHERE path IN ('Sources/Original.md','Hidden/Secret.md')");
    const flag = app.db.prepare("UPDATE vault_files SET outside_scope=1, author='vault', updated_at='2026-11-08' WHERE path = ?");
    for (let i = 0; i < 76; i++) flag.run("Projects/Alpha/" + i + ".md");
    type Needs = { outside_scope: { hash: string; path: string }[]; outside_remaining: number };
    const needs = (user: string, visit = false) => app.today(user, { visit }).needs_you as Needs;
    const first = needs(member);
    assert.equal(first.outside_scope.length, 60);
    assert.equal(first.outside_scope[0]?.path, "Sources/Original.md");
    assert.equal(first.outside_remaining, 17);
    const all = needs(member, true);
    assert.equal(all.outside_scope.length, 77);
    assert.equal(all.outside_remaining, 0);
    assert.ok(!all.outside_scope.some((row) => row.path.includes("Secret")));
    assert.ok(!app.markSeen("Sources/Original.md", "stale", member));
    assert.equal(needs(member).outside_remaining, 17);
    assert.ok(app.markSeen("Sources/Original.md", first.outside_scope[0]!.hash, member));
    assert.equal(needs(member).outside_remaining, 16);
    assert.equal(needs(app.primaryOwnerId).outside_remaining, 17);
  } finally { await fx.close(); }
});
