/** Pure functions for agent lines, sorting and Home summaries. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentDestination,
  agentGroup,
  agentLine,
  agentScopeDir,
  agentTreeAncestorsOf,
  agentTreeDescendantCount,
  agentTreeDescendantState,
  agentTreeHasBot,
  agentTreeHasDescendant,
  applyBotActivity,
  buildAgentTree,
  dockLine,
  teamRowInfo,
  agentNeedsYou,
  findTreeNode,
  groupAgents,
  groupOrder,
  levelFor,
  needsCount,
  needsYouAgentCount,
  ownerOfPath,
  sendToOrder,
  sidebarFormFor,
  companionFormFor,
  sidebarScrollEventTop,
  stripPageExt,
} from "../web/lib/agents.ts";
import { latestTriggerThreads, runClock } from "../web/lib/triggers.ts";
import type { BotStatus, ThreadView, TreeNode } from "../web/types.ts";

test("trigger links use the newest unarchived conversation started for this agent and trigger (#2, #4)", () => {
  const review: ThreadView = {
    id: "current", bot_id: "project", origin: "trigger", trigger_id: "weekly",
    created_at: "2026-12-13T09:00:00.000Z", updated_at: "2026-12-13T09:00:00.000Z",
    title: "Weekly review", archived: false, state: "idle", unread: true,
  };
  const earlier = { ...review, id: "older", created_at: "2026-12-06T09:00:00.000Z", updated_at: "2026-12-15T09:00:00.000Z" };
  const newer = { ...review, created_at: "2026-12-20T09:00:00.000Z" };
  const threads: ThreadView[] = [
    earlier, review, { ...newer, id: "other-agent", bot_id: "other" },
    { ...newer, id: "archived", archived: true }, { ...newer, id: "chat", origin: "chat" },
    { ...newer, id: "files", trigger_id: "file" },
  ];
  for (const list of [threads, threads.toReversed()]) {
    const latest = latestTriggerThreads("project", list);
    assert.equal(latest.get("weekly")?.id, "current");
    assert.equal(latest.get("file")?.id, "files");
    assert.equal(latest.size, 2);
  }
  assert.equal(runClock("Missing/Zone").label, "UTC");
  assert.equal(runClock("America/Los_Angeles").label, "America/Los Angeles");
});

function bot(overrides: Partial<BotStatus> = {}): BotStatus {
  return {
    id: "b1",
    name: "Alpha",
    color: "teal",
    kind: "folder",
    path: "Projects/Alpha",
    archived: false,
    paused: false,
    needs_review: false,
    state: "idle",
    unread: 0,
    conversations: 1,
    model: {},
    ...overrides,
  };
}

test("agentLine covers every row of the priority table", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const recent = "2026-11-26T10:00:00Z";
  const stale = "2026-11-25T11:00:00Z";
  const nextAt = "2026-11-26T15:30:00Z";

  // Row 1: waiting beats everything else; open_asks also sorts into row 1 with attention tone
  assert.deepEqual(
    agentLine(bot({ state: "waiting", open_asks: 1, ask_question: "Ship?", needs_review: true, last_error: "boom", unread: 2 }), "editing", now),
    { text: "Waiting for your approval", tone: "attention", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ open_asks: 1, ask_question: "Move QA to Monday?", needs_review: true, unread: 1 }), undefined, now),
    { text: "Asks you: Move QA to Monday?", tone: "attention", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ open_asks: 1 }), undefined, now),
    { text: "Waiting for your answer", tone: "attention", quiet: false },
  );

  // Row 2: needs_review
  assert.deepEqual(
    agentLine(bot({ needs_review: true, last_error: "boom" }), undefined, now),
    { text: "Review its new definition", tone: "attention", quiet: false },
  );

  // Row 3: last_error
  assert.deepEqual(
    agentLine(bot({ last_error: "timed out", state: "working" }), "editing", now),
    { text: "Last run failed", tone: "error", quiet: false },
  );

  // Row 4: working with and without activity
  assert.deepEqual(
    agentLine(bot({ state: "working" }), "Updating launch plan", now),
    { text: "Working: Updating launch plan", tone: "working", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ state: "working" }), "", now),
    { text: "Working…", tone: "working", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ state: "working" }), undefined, now),
    { text: "Working…", tone: "working", quiet: false },
  );

  // Row 5: unread with last_line, and without (singular / plural)
  assert.deepEqual(
    agentLine(bot({ unread: 2, last_line: "Timeline update" }), undefined, now),
    { text: "Timeline update", tone: "unread", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ unread: 1 }), undefined, now),
    { text: "1 new reply", tone: "unread", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ unread: 3 }), undefined, now),
    { text: "3 new replies", tone: "unread", quiet: false },
  );

  // Row 6: last_line + last_active within 24 hours vs outside 24 hours
  assert.deepEqual(
    agentLine(bot({ last_line: "Checked milestones", last_active: recent }), undefined, now),
    { text: "Checked milestones · 2 h ago", tone: "", quiet: false },
  );
  assert.deepEqual(
    agentLine(bot({ last_line: "Old chat", last_active: stale }), undefined, now),
    { text: "", tone: "", quiet: true },
  );

  // Row 7: next_run
  const expectedTime = new Date(nextAt).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  assert.deepEqual(
    agentLine(bot({ next_run: { at: nextAt, label: "Daily review" } }), undefined, now),
    { text: `Next run ${expectedTime} · Daily review`, tone: "", quiet: false },
  );
  assert.equal(agentLine(bot({ next_run: {
    at: "2026-12-12T00:00:00Z", label: "Every day at 19:00", tz: "America/New_York",
  } }), undefined, now).text, "Next run Fri 11 Dec 19:00 · America/New York · Every day at 19:00");

  // Row 8: quiet
  assert.deepEqual(
    agentLine(bot(), undefined, now),
    { text: "", tone: "", quiet: true },
  );
});

test("groupAgents partitions and sorts active, quiet and archived agents", () => {
  const bots: BotStatus[] = [
    bot({ id: "q2", name: "Zebra" }),
    bot({ id: "arch", name: "Old Project", archived: true, state: "waiting" }),
    bot({ id: "w", name: "Beta", state: "working", last_active: "2026-11-26T08:00:00Z" }),
    bot({ id: "u1", name: "Delta", unread: 1, last_active: "2026-11-26T09:00:00Z" }),
    bot({ id: "u2", name: "Gamma", unread: 1, last_active: "2026-11-26T11:00:00Z" }),
    bot({ id: "att", name: "Epsilon", state: "waiting" }),
    bot({ id: "q1", name: "Aardvark" }),
  ];

  const grouped = groupAgents(bots, { w: "Drafting notes" });
  assert.deepEqual(
    grouped.active.map((b) => b.id),
    ["att", "w", "u2", "u1"],
  );
  assert.deepEqual(
    grouped.quiet.map((b) => b.id),
    ["q1", "q2"],
  );
  assert.deepEqual(
    grouped.archived.map((b) => b.id),
    ["arch"],
  );
});

test("needsCount sums all nine needs_you lists and ignores changes and missing keys", () => {
  assert.equal(needsCount(null), 0);
  assert.equal(needsCount({}), 0);
  assert.equal(needsCount({ changes: [1, 2, 3] }), 0);
  assert.equal(
    needsCount({
      needs_you: {
        replies: [1, 2],
        waiting: [1],
        failures: [],
        notes: [1],
        review: [1],
        outside_scope: [1],
        lost: [1],
        spaces: [1, 2],
        invalid: [1],
      },
      changes: [1, 2, 3, 4],
    }),
    10,
  );
  assert.equal(
    needsCount({
      needs_you: {
        replies: [1],
        waiting: [1, 2],
      },
    }),
    3,
  );
  assert.equal(
    needsCount({
      needs_you: {
        asks: [{ bot_id: "b1", thread_id: "t1", question: "Ship?", answers: ["Yes", "No"] }],
        replies: [1],
        waiting: [1, 2],
      },
    }),
    4,
  );
});

test("agentNeedsYou and needsYouAgentCount count open questions, approvals, reviews, and failed runs (C14.3)", () => {
  const bots = [
    bot({ id: "q", open_asks: 1 }),
    bot({ id: "w", state: "waiting" }),
    bot({ id: "r", needs_review: true }),
    bot({ id: "f", last_error: "timed out" }),
    bot({ id: "work", state: "working" }),
    bot({ id: "rep", unread: 2 }),
    bot({ id: "idle" }),
    bot({ id: "arch", archived: true, open_asks: 2, state: "waiting", needs_review: true, last_error: "boom" }),
  ];
  assert.deepEqual(
    bots.filter(agentNeedsYou).map((b) => b.id),
    ["q", "w", "r", "f"],
  );
  assert.equal(needsYouAgentCount(bots), 4);
  assert.equal(needsYouAgentCount([bot({ id: "work", state: "working" }), bot({ id: "rep", unread: 1 }), bot({ id: "idle" })]), 0);
});

test("sendToOrder puts the vault agent first, then others by latest activity, omitting archived (C14.4)", () => {
  const bots = [
    bot({ id: "old", name: "Beta", last_active: "2026-11-20T10:00:00Z" }),
    bot({ id: "arch", name: "Archived", archived: true, last_active: "2026-11-26T12:00:00Z" }),
    bot({ id: "fresh", name: "Gamma", last_active: "2026-11-26T11:00:00Z" }),
    bot({ id: "vault", name: "Vault", kind: "vault", path: "", last_active: "2026-11-19T08:00:00Z" }),
    bot({ id: "never-b", name: "Zeta" }),
    bot({ id: "never-a", name: "Alpha" }),
  ];
  assert.deepEqual(
    sendToOrder(bots).map((b) => b.id),
    ["vault", "fresh", "old", "never-a", "never-b"],
  );
  // Without a vault agent, the most recently active non-archived agent stands first.
  assert.deepEqual(
    sendToOrder(bots.filter((b) => b.kind !== "vault")).map((b) => b.id),
    ["fresh", "old", "never-a", "never-b"],
  );
  // With no non-archived agents, the list is empty.
  assert.deepEqual(sendToOrder([bot({ id: "arch", archived: true })]), []);
});

test("agentGroup extracts the top folder for nested agents and null otherwise", () => {
  assert.equal(agentGroup(bot({ kind: "vault", path: "" })), null);
  assert.equal(agentGroup(bot({ kind: "folder", path: "Health" })), null);
  assert.equal(agentGroup(bot({ kind: "folder", path: "Projects/Car" })), "Projects");
  assert.equal(agentGroup(bot({ kind: "page", path: "Projects/car.org" })), "Projects");
  assert.equal(agentGroup(bot({ kind: "folder", path: "Areas/Home/Garden" })), "Areas");
});

test("groupOrder keeps layout pattern order, appends unlisted groups sorted, and deduplicates", () => {
  const patterns = ["Projects/*", "Areas/*", "Wiki"];

  assert.deepEqual(
    groupOrder(
      [
        bot({ id: "a", path: "Areas/Home" }),
        bot({ id: "p", path: "Projects/Car" }),
        bot({ id: "c", path: "Clients/Acme" }),
      ],
      patterns,
    ),
    ["Projects", "Areas", "Clients"],
  );

  // Empty groups named in layout keep their position so later agents stay stable
  assert.deepEqual(
    groupOrder([bot({ id: "a", path: "Areas/Home" })], patterns),
    ["Projects", "Areas"],
  );

  // Two agents in the same group produce that group once
  assert.deepEqual(
    groupOrder(
      [
        bot({ id: "p1", path: "Projects/Car" }),
        bot({ id: "p2", path: "Projects/House" }),
      ],
      ["Projects/*"],
    ),
    ["Projects"],
  );

  // Wildcard first segment adds no group
  assert.deepEqual(
    groupOrder([bot({ id: "x", path: "Clients/Acme" })], ["*/Notes"]),
    ["Clients"],
  );
});

test("groupAgents places agents active within 24 h in active and two days ago in quiet", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const recentA = bot({ id: "r1", name: "Recent older", last_line: "Reviewed budget", last_active: "2026-11-26T06:00:00Z" });
  const recentB = bot({ id: "r2", name: "Recent newer", last_line: "Drafted memo", last_active: "2026-11-26T11:55:00Z" });
  const twoDaysAgo = bot({ id: "old", name: "Two days ago", last_line: "Old chat", last_active: "2026-11-24T10:00:00Z" });
  const oldUnread = bot({ id: "old-u", name: "Old unread", unread: 1, last_line: "Unread note", last_active: "2026-11-20T10:00:00Z" });
  const oldScheduled = bot({
    id: "old-s",
    name: "Old scheduled",
    last_line: "Older run",
    last_active: "2026-11-20T10:00:00Z",
    next_run: { at: "2026-11-27T09:00:00Z", label: "Daily check" },
  });

  const grouped = groupAgents([twoDaysAgo, recentA, oldScheduled, recentB, oldUnread], {}, now);
  assert.deepEqual(
    grouped.active.map((b) => b.id),
    ["old-u", "r2", "r1", "old-s"],
  );
  assert.deepEqual(
    grouped.quiet.map((b) => b.id),
    ["old"],
  );

  // Slight clock skew (server timestamp a few seconds ahead of browser clock) still shows as Row 6 "just now".
  assert.deepEqual(
    agentLine(bot({ last_line: "Fresh reply", last_active: "2026-11-26T12:00:05Z" }), undefined, now),
    { text: "Fresh reply · just now", tone: "", quiet: false },
  );
});

test("levelFor resolves space, notes, sources, and null across all route and agent shapes", () => {
  const withSpace = bot({
    id: "bot-web",
    name: "Website Relaunch",
    path: "Projects/Website Relaunch",
    space: { root: "Projects/Website Relaunch/Space", entry: "Projects/Website Relaunch/Space/index.html" },
  });
  const withoutSpace = bot({
    id: "bot-health",
    name: "Health",
    path: "Areas/Health",
  });
  const bots = [withSpace, withoutSpace];

  // Sources route of an agent with a space -> sources; without a space or unknown -> null
  assert.deepEqual(levelFor({ view: "sources", bot: "bot-web" }, null, bots), { bot: withSpace, level: "sources" });
  assert.equal(levelFor({ view: "sources", bot: "bot-health" }, null, bots), null);
  assert.equal(levelFor({ view: "sources", bot: "bot-missing" }, null, bots), null);

  // Page inside space.root -> space
  assert.deepEqual(
    levelFor(
      { view: "page", path: "Projects/Website Relaunch/Space/index.html" },
      { path: "Projects/Website Relaunch/Space/index.html", owner: "bot-web" },
      bots,
    ),
    { bot: withSpace, level: "space" },
  );
  // Page in a subfolder of space.root -> space
  assert.deepEqual(
    levelFor(
      { view: "page", path: "Projects/Website Relaunch/Space/sub/view.html" },
      { path: "Projects/Website Relaunch/Space/sub/view.html", owner: "bot-web" },
      bots,
    ),
    { bot: withSpace, level: "space" },
  );

  // Page outside space.root owned by agent with a space -> notes (including prefix-similar folder)
  assert.deepEqual(
    levelFor(
      { view: "page", path: "Projects/Website Relaunch/Launch plan.md" },
      { path: "Projects/Website Relaunch/Launch plan.md", owner: "bot-web" },
      bots,
    ),
    { bot: withSpace, level: "notes" },
  );
  assert.deepEqual(
    levelFor(
      { view: "page", path: "Projects/Website Relaunch/Space2/notes.md" },
      { path: "Projects/Website Relaunch/Space2/notes.md", owner: "bot-web" },
      bots,
    ),
    { bot: withSpace, level: "notes" },
  );

  // Page owned by agent without a space -> null
  assert.equal(
    levelFor(
      { view: "page", path: "Areas/Health/Weekly review.md" },
      { path: "Areas/Health/Weekly review.md", owner: "bot-health" },
      bots,
    ),
    null,
  );

  // Missing or mismatched page while loading -> null
  assert.equal(levelFor({ view: "page", path: "Projects/Website Relaunch/Launch plan.md" }, null, bots), null);
  assert.equal(
    levelFor(
      { view: "page", path: "Projects/Website Relaunch/Decisions.md" },
      { path: "Projects/Website Relaunch/Launch plan.md", owner: "bot-web" },
      bots,
    ),
    null,
  );

  // Other routes -> null
  assert.equal(levelFor({ view: "today" }, null, bots), null);
  assert.equal(levelFor({ view: "tasks" }, null, bots), null);
  assert.equal(levelFor({ view: "settings" }, null, bots), null);
  assert.equal(levelFor({ view: "bot", id: "bot-web" }, null, bots), null);
});

test("stripPageExt removes markdown, org, and html extensions", () => {
  assert.equal(stripPageExt("Launch plan.md"), "Launch plan");
  assert.equal(stripPageExt("Notes.MARKDOWN"), "Notes");
  assert.equal(stripPageExt("Garden beds.org"), "Garden beds");
  assert.equal(stripPageExt("index.html"), "index");
  assert.equal(stripPageExt("view.htm"), "view");
  assert.equal(stripPageExt("report.pdf"), "report.pdf");
});

test("ownerOfPath resolves direct, companion folder, ancestor folder, and vault fallback", () => {
  const owners: Record<string, string> = {
    "Projects/Garden beds.org": "bot-garden",
    "Projects/Website Relaunch": "bot-web",
    "Projects/Website Relaunch/Launch plan.md": "bot-launch",
  };
  const bots: Pick<BotStatus, "id" | "kind">[] = [
    { id: "vault", kind: "vault" },
    { id: "bot-garden", kind: "page" },
    { id: "bot-web", kind: "folder" },
    { id: "bot-launch", kind: "page" },
  ];

  assert.equal(ownerOfPath("Projects/Website Relaunch/Launch plan.md", owners, bots), "bot-launch");
  assert.equal(ownerOfPath("Projects/Garden beds/soil.md", owners, bots), "bot-garden");
  assert.equal(ownerOfPath("Projects/Website Relaunch/notes/draft.md", owners, bots), "bot-web");
  assert.equal(ownerOfPath("Inbox/random.md", owners, bots), "vault");
  assert.equal(ownerOfPath("Inbox/random.md", owners, []), undefined);

  // Deepest nested agent beats an outer page agent's companion folder and outer folder agents.
  const nestedOwners: Record<string, string> = {
    projects: "bot-projects",
    "projects/launch.org": "bot-launch-parent",
    "projects/launch/tracks/north": "bot-north",
    "projects/launch/tracks/north/spec.org": "bot-north-spec",
  };
  const nestedBots: Pick<BotStatus, "id" | "kind">[] = [
    { id: "vault", kind: "vault" },
    { id: "bot-projects", kind: "folder" },
    { id: "bot-launch-parent", kind: "page" },
    { id: "bot-north", kind: "folder" },
    { id: "bot-north-spec", kind: "page" },
  ];
  assert.equal(ownerOfPath("projects/launch/tracks/north/README.org", nestedOwners, nestedBots), "bot-north");
  assert.equal(ownerOfPath("projects/launch/tracks/north/spec.org", nestedOwners, nestedBots), "bot-north-spec");
  assert.equal(ownerOfPath("projects/launch/tracks/north/spec/diagram.md", nestedOwners, nestedBots), "bot-north-spec");
  assert.equal(ownerOfPath("projects/launch/tracks/README.md", nestedOwners, nestedBots), "bot-launch-parent");
  assert.equal(ownerOfPath("projects/launch.org", nestedOwners, nestedBots), "bot-launch-parent");
  assert.equal(ownerOfPath("projects/projects.org", nestedOwners, nestedBots), "bot-projects");
});

test("buildAgentTree nests inner agents by deepest path ancestor, promotes active subtrees, and summarizes descendants", () => {
  const parent = bot({ id: "parent", name: "Launch", kind: "page", path: "projects/launch.org" });
  const childA = bot({ id: "child-a", name: "North", kind: "folder", path: "projects/launch/tracks/north" });
  const childB = bot({
    id: "child-b",
    name: "South",
    kind: "folder",
    path: "projects/launch/tracks/south",
    state: "working",
    activity: "Reviewing notes",
  });
  const grandChild = bot({
    id: "grand",
    name: "North QA",
    kind: "page",
    path: "projects/launch/tracks/north/qa.org",
    open_asks: 1,
  });
  const sibling = bot({ id: "sib", name: "Budget", kind: "page", path: "projects/budget.org" });
  const vault = bot({ id: "vault", name: "Vault", kind: "vault", path: "" });

  assert.equal(agentScopeDir(parent), "projects/launch");
  assert.equal(agentScopeDir(childA), "projects/launch/tracks/north");
  assert.equal(agentScopeDir(vault), "");

  // Active descendant (childB, rank 0) bubbles quiet parent above quiet sibling, while vault never parents others.
  const ordered = [childB, sibling, parent, childA, grandChild, vault];
  const activeIds = new Set(["child-b", "grand"]);
  const tree = buildAgentTree(ordered, activeIds);

  assert.deepEqual(tree.map((n) => n.bot.id), ["parent", "sib", "vault"]);
  assert.equal(tree[0]!.depth, 0);
  assert.deepEqual(tree[0]!.children.map((n) => [n.bot.id, n.depth]), [["child-b", 1], ["child-a", 1]]);
  assert.deepEqual(tree[0]!.children[1]!.children.map((n) => [n.bot.id, n.depth]), [["grand", 2]]);
  assert.equal(agentTreeDescendantCount(tree[0]!), 3);
  assert.equal(agentTreeDescendantCount(tree[0]!.children[1]!), 1);
  assert.equal(agentTreeDescendantState(tree[0]!), "needs");
  assert.equal(agentTreeDescendantState(tree[0]!.children[1]!), "needs");
  assert.equal(agentTreeDescendantState(tree[0]!.children[0]!), "");
  assert.equal(agentTreeHasBot(tree[0]!, "grand"), true);
  assert.equal(agentTreeHasDescendant(tree[0]!, "parent"), false);
  assert.equal(agentTreeHasDescendant(tree[0]!, "grand"), true);
  assert.deepEqual(agentTreeAncestorsOf(tree, "grand"), ["parent", "child-a"]);
  assert.deepEqual(agentTreeAncestorsOf(tree, "child-b"), ["parent"]);
  assert.deepEqual(agentTreeAncestorsOf(tree, "parent"), []);
  assert.deepEqual(agentTreeAncestorsOf(tree, "missing"), []);

  // Quiet children do NOT reorder quiet parents ahead of alphabetically earlier quiet siblings.
  const quietTree = buildAgentTree([sibling, parent, childA]);
  assert.deepEqual(quietTree.map((n) => n.bot.id), ["sib", "parent"]);
  assert.deepEqual(quietTree[1]!.children.map((n) => n.bot.id), ["child-a"]);
});

test("findTreeNode finds nested nodes and handles empty/missing paths", () => {
  const leaf: TreeNode = { name: "Launch plan.md", path: "Projects/Web/Launch plan.md", type: "file" };
  const dir: TreeNode = { name: "Web", path: "Projects/Web", type: "dir", children: [leaf] };
  const root: TreeNode = { name: "Projects", path: "Projects", type: "dir", children: [dir] };

  assert.equal(findTreeNode(root, "Projects"), root);
  assert.equal(findTreeNode(root, "Projects/Web"), dir);
  assert.equal(findTreeNode(root, "Projects/Web/Launch plan.md"), leaf);
  assert.equal(findTreeNode(root, "Projects/Missing"), undefined);
  assert.equal(findTreeNode(root, ""), undefined);
  assert.equal(findTreeNode(null, "Projects"), undefined);
});

test("agentDestination prefers space entry, then front page, then page-agent path", () => {
  assert.equal(
    agentDestination({
      kind: "folder",
      path: "Projects/Web",
      front: "Projects/Web/README.md",
      space: { root: "Projects/Web/Space", entry: "Projects/Web/Space/index.html" },
    }),
    "Projects/Web/Space/index.html",
  );
  assert.equal(
    agentDestination({ kind: "folder", path: "Projects/Web", front: "Projects/Web/README.md" }),
    "Projects/Web/README.md",
  );
  assert.equal(
    agentDestination({ kind: "page", path: "Projects/Garden beds.org" }),
    "Projects/Garden beds.org",
  );
  assert.equal(
    agentDestination({ kind: "folder", path: "Areas/Health" }),
    null,
  );
  assert.equal(agentDestination(undefined), null);
});

test("companion form follows LAYOUT §21.1 at both breakpoints", () => {
  assert.equal(companionFormFor({ ordinary: false, width: 819 }), "compact");
  for (const width of [820, 1000, 1024, 1180]) {
    assert.equal(companionFormFor({ ordinary: true, width }), "drawer");
  }
  for (const width of [1181, 1440]) {
    assert.equal(companionFormFor({ ordinary: true, width }), "column");
  }
  assert.equal(companionFormFor({ ordinary: false, width: 951 }), "compact");
});

test("sidebar form follows LAYOUT §17.1 across layout and companion states", () => {
  const base = { ordinary: true, floating: true, treeOpen: false, companionBlocksPin: false };
  assert.equal(sidebarFormFor({ ...base, ordinary: false, floating: false }), "compact");
  assert.equal(sidebarFormFor({ ...base, ordinary: false, treeOpen: true }), "compact");
  assert.equal(sidebarFormFor(base), "narrow");
  assert.equal(sidebarFormFor({ ...base, treeOpen: true }), "peek");
  assert.equal(sidebarFormFor({ ...base, floating: false }), "pinned");
  assert.equal(sidebarFormFor({ ...base, floating: false, treeOpen: true }), "pinned");
  assert.equal(sidebarFormFor({ ...base, floating: false, companionBlocksPin: true }), "narrow");
  assert.equal(sidebarFormFor({ ...base, floating: false, companionBlocksPin: true, treeOpen: true }), "peek");
});

test("sidebar saves a genuine scroll to zero and skips clamps during a move", () => {
  const list = { clientHeight: 500, scrollHeight: 1500, scrollTop: 300 };
  const atTop = { ...list, scrollTop: 0 };
  assert.equal(sidebarScrollEventTop(list, false), 300);
  assert.equal(sidebarScrollEventTop(atTop, false), 0);
  assert.equal(sidebarScrollEventTop({ ...atTop, clientHeight: 1500 }, false), undefined);
  assert.equal(sidebarScrollEventTop({ ...atTop, clientHeight: 0 }, false), undefined);
  assert.equal(sidebarScrollEventTop(atTop, true), undefined);
});

test("Duo sidebar form follows LAYOUT §17.5 across positions, routes and chat states", () => {
  const base = { ordinary: false, floating: false, treeOpen: false, companionBlocksPin: false };
  for (const mode of ["open-vertical", "open-horizontal", "folded-book"] as const) {
    for (const view of ["today", "tasks", "settings", "page", "bot", "sources"] as const) {
      for (const chatClosed of [true, false]) {
        const duo = { mode, view, chatClosed, columnHidden: false };
        const column = mode === "open-horizontal" && (view === "tasks" || view === "settings") && chatClosed;
        assert.equal(sidebarFormFor({ ...base, duo }), column ? "column" : "narrow");
        assert.equal(sidebarFormFor({ ...base, duo, treeOpen: true }), column ? "column" : "peek");
        assert.equal(sidebarFormFor({ ...base, duo: { ...duo, columnHidden: true } }), "narrow");
      }
    }
  }
  for (const mode of ["none", "closed-portrait", "closed-landscape", "folded-l"] as const) {
    assert.equal(sidebarFormFor({
      ...base, treeOpen: true, duo: { mode, view: "tasks", chatClosed: true, columnHidden: false },
    }), "compact");
  }
});

test("R2 agent lines and dock show the latest working step below requests and above unread replies", () => {
  const planner: BotStatus = {
    id: "one", name: "Planner", color: "teal", kind: "folder", path: "Notes",
    archived: false, paused: false, needs_review: false, state: "working", unread: 1,
    last_line: "Previous reply", conversations: 2, model: {},
  };
  const first = applyBotActivity(planner, { bot_id: "one", thread_id: "a", activity: "Reading notes" });
  const latest = applyBotActivity(first, { bot_id: "one", thread_id: "b", activity: "Editing notes" });
  assert.equal(agentLine(latest).text, "Working: Editing notes");
  assert.equal(teamRowInfo(latest).line, "Editing notes");
  assert.equal(teamRowInfo(latest).shimmer, true);
  assert.equal(teamRowInfo({ ...latest, open_asks: 1, ask_question: "Confirm?" }).line, "Confirm?");
  assert.deepEqual(dockLine(latest), { dot: "working", text: "Editing notes" });
  assert.deepEqual(dockLine({ ...latest, open_asks: 1, ask_question: "Confirm?" }), { dot: "needs", text: "Planner asks: Confirm?" });
  assert.deepEqual(dockLine({ ...latest, state: "waiting" }), { dot: "needs", text: "Needs your OK" });
  assert.deepEqual(dockLine({ ...latest, state: "idle" }), { dot: "replied", text: "Previous reply" });
  assert.deepEqual(dockLine({ ...latest, state: "idle", unread: 0 }), { dot: "", text: "Ask Planner…" });
  const fallback = applyBotActivity(latest, { bot_id: "one", thread_id: "b", activity: null });
  assert.equal(fallback.activity, "Reading notes");
  const cleared = applyBotActivity(fallback, { bot_id: "one", thread_id: "a", activity: null });
  assert.deepEqual(dockLine(cleared), { dot: "working", text: "Working…" });
  const stillWorking = applyBotActivity(latest, { bot_id: "one", thread_id: "b", state: "waiting" });
  assert.equal(stillWorking.state, "working");
  assert.deepEqual(dockLine(stillWorking), { dot: "needs", text: "Needs your OK" });
  const approvalFinished = applyBotActivity(stillWorking, { bot_id: "one", thread_id: "b", state: "idle" });
  assert.deepEqual(dockLine(approvalFinished), { dot: "working", text: "Reading notes" });
  const waiting = applyBotActivity(stillWorking, { bot_id: "one", thread_id: "a", state: "idle" });
  assert.deepEqual(dockLine(waiting), { dot: "needs", text: "Needs your OK" });
  const done = applyBotActivity(waiting, { bot_id: "one", thread_id: "b", state: "idle" });
  assert.deepEqual(dockLine(done), { dot: "replied", text: "Previous reply" });
});
