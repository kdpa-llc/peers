/** Pure shell helpers for L1: railOrder, railVisibleCount, companion rules (C4) and dockLine (C2.2). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeHeadingIndex,
  agentNeedsCompanion,
  citedSourcesForPage,
  COMPACT_TREE_COLLAPSED_KEY,
  coverCapsuleCount,
  coverNeedsLabel,
  dockLine,
  formatLevelCount,
  HEADER_GIVE_LEFT_STEPS,
  HEADER_GIVE_RIGHT_STEPS,
  HEADER_GIVE_STEPS,
  HEADER_LEVEL_ROW_MAX_COARSE,
  HEADER_LEVEL_ROW_MAX_FINE,
  headerLeftStepOf,
  headerRightStepOf,
  LEVEL_COUNT_MAX,
  levelRowThreshold,
  levelTabAriaLabel,
  migrateTreeStorage,
  nextCompanionState,
  pageHeaderFor,
  pageSubline,
  railCrewBudget,
  railCrewSignature,
  railOrder,
  railRouteFocusSelector,
  railVisibleCount,
  railVisibleFaces,
  selectGiveStepFrom,
  selectHeaderGiveStep,
  shouldSplitLevelSwitch,
  type CoverCapsuleMetrics,
} from "../web/lib/agents.ts";
import type { BotStatus, SourceRow } from "../web/types.ts";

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

test("railOrder sorts needs, working, replied, latest activity, vault last, and omits archived (C2.1)", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const list: BotStatus[] = [
    bot({ id: "vault", name: "Vault", kind: "vault", path: "", last_active: "2026-12-01T11:59:00Z" }),
    bot({ id: "arch", name: "Archived", archived: true, state: "waiting", open_asks: 2 }),
    bot({ id: "idle-none", name: "Quiet Zeta" }),
    bot({ id: "idle-none-a", name: "Quiet Alpha" }),
    bot({ id: "idle-old", name: "Old Activity", last_active: "2026-11-28T08:00:00Z" }),
    bot({ id: "idle-new", name: "Recent Activity", last_active: "2026-12-01T10:00:00Z" }),
    bot({ id: "replied-old", name: "Replied Older", unread: 1, last_active: "2026-12-01T08:00:00Z" }),
    bot({ id: "replied-new", name: "Replied Newer", unread: 2, last_active: "2026-12-01T11:00:00Z" }),
    bot({ id: "working", name: "Worker", state: "working", last_active: "2026-12-01T09:00:00Z" }),
    bot({ id: "failed", name: "Failed", last_error: "timed out" }),
    bot({ id: "review", name: "Needs Review", needs_review: true }),
    bot({ id: "asks", name: "Asker", open_asks: 1, ask_question: "Ship?", last_active: "2026-12-01T07:00:00Z" }),
    bot({ id: "wait", name: "Waiter", state: "waiting", last_active: "2026-12-01T11:30:00Z" }),
  ];

  const ordered = railOrder(list, now);
  assert.deepEqual(
    ordered.map((b) => b.id),
    [
      "wait",
      "asks",
      "review",
      "failed",
      "working",
      "replied-new",
      "replied-old",
      "idle-new",
      "idle-old",
      "idle-none-a",
      "idle-none",
      "vault",
    ],
  );
  // Does not mutate input
  assert.equal(list[0]!.id, "vault");
  assert.equal(list.length, 13);
});

test("railOrder puts scheduled idle agent behind a more recently active idle agent and keeps vault last", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const list: BotStatus[] = [
    bot({ id: "vault", name: "Vault", kind: "vault", path: "", last_active: "2026-12-01T11:50:00Z" }),
    bot({ id: "sched", name: "Scheduled", next_run: { at: "2026-12-02T09:00:00Z", label: "Daily" } }),
    bot({ id: "active-2d", name: "Two Days Ago", last_active: "2026-11-29T10:00:00Z" }),
  ];
  assert.deepEqual(
    railOrder(list, now).map((b) => b.id),
    ["active-2d", "sched", "vault"],
  );
});

test("railVisibleCount fits all faces when tall enough and reserves room for +N when overflowing", () => {
  assert.equal(railVisibleCount(0, 5), 0);
  assert.equal(railVisibleCount(500, 0), 0);
  // 9 faces * 44 + 8 gaps * 4 = 428px -> all 9 fit in 428px
  assert.equal(railVisibleCount(428, 9), 9);
  assert.equal(railVisibleCount(531, 9), 9);
  // 427px cannot fit all 9 -> reserves 40px for +N: floor((427 - 40) / 48) = 8 faces + "+1"
  assert.equal(railVisibleCount(427, 9), 8);
  // 399px (e.g. 1024x768): floor((399 - 40) / 48) = 7 faces + "+2"
  assert.equal(railVisibleCount(399, 9), 7);
  // Very tiny space: 40px fits 0 faces + "+N"; 39px fits 0
  assert.equal(railVisibleCount(40, 5), 0);
  assert.equal(railVisibleCount(88, 5), 1);
  assert.equal(railVisibleCount(39, 5), 0);
  // Short window with 27 agents (e.g. 1440x380 -> 57px space, 38px more slot): 0 faces fit so +27 shows.
  assert.equal(railVisibleCount(57, 27, 44, 4, 38), 0);
  assert.equal(railVisibleCount(86, 27, 44, 4, 38), 1);
  assert.equal(railVisibleCount(85, 27, 44, 4, 38), 0);
});

test("ordinary-mode railCrewBudget matches e84bfd0 face counts for every window height 380..900 px (9 and 27 agents)", () => {
  // Exact face-count transitions measured in Chromium at commit e84bfd0 (1000 x H, ordinary mode):
  //   railHeight = H - 24 (12 px top/bottom --gutter).
  //   At H <= 440 (rail.css @media (max-height: 440px)): padY=0, railGap=2, fixedH=289 (40+166+3+40+40).
  //   At H > 440: padY=16, railGap=8, fixedH=297 (40+172+5+40+40).
  const expectedAt = (h: number, transitions: readonly [number, number][]): number => {
    let faces = transitions[0]![1];
    for (const [start, count] of transitions) {
      if (h >= start) faces = count;
    }
    return faces;
  };
  const e84bfd0_9: readonly [number, number][] = [
    [380, 0], [409, 1], [441, 0], [469, 1], [517, 2],
    [565, 3], [613, 4], [661, 5], [709, 6], [757, 7], [805, 9],
  ];
  const e84bfd0_27: readonly [number, number][] = [
    [380, 0], [409, 1], [441, 0], [469, 1], [517, 2],
    [565, 3], [613, 4], [661, 5], [709, 6], [757, 7], [805, 8], [853, 9],
  ];

  for (let h = 380; h <= 900; h++) {
    const short = h <= 440;
    const budget = railCrewBudget({
      railHeight: h - 24,
      padY: short ? 0 : 16,
      fixedHeight: short ? 289 : 297,
      railGap: short ? 2 : 8,
      gapCount: 5,
      crewGap: 4,
      duoOpen: false,
    });
    assert.equal(
      railVisibleCount(budget.totalSpace, 9, 44, 4, budget.moreSize),
      expectedAt(h, e84bfd0_9),
      `ordinary rail with 9 agents at height ${h}px`,
    );
    assert.equal(
      railVisibleCount(budget.totalSpace, 27, 44, 4, budget.moreSize),
      expectedAt(h, e84bfd0_27),
      `ordinary rail with 27 agents at height ${h}px`,
    );
  }

  // Duo open positions reserve at least 44 pt for "+N" even when railGap <= crewGap.
  const duoShortGap = railCrewBudget({
    railHeight: 620,
    padY: 16,
    fixedHeight: 277,
    railGap: 4,
    gapCount: 4,
    crewGap: 4,
    duoOpen: true,
  });
  assert.equal(duoShortGap.moreSize, 44);
  const duoTallGap = railCrewBudget({
    railHeight: 867,
    padY: 16,
    fixedHeight: 289,
    railGap: 8,
    gapCount: 4,
    crewGap: 4,
    duoOpen: true,
  });
  assert.equal(duoTallGap.moreSize, 48);
});

test("agentNeedsCompanion is true only for waiting or open_asks (C4.1)", () => {
  assert.equal(agentNeedsCompanion(undefined), false);
  assert.equal(agentNeedsCompanion(bot()), false);
  assert.equal(agentNeedsCompanion(bot({ state: "working" })), false);
  assert.equal(agentNeedsCompanion(bot({ unread: 3 })), false);
  assert.equal(agentNeedsCompanion(bot({ needs_review: true })), false);
  assert.equal(agentNeedsCompanion(bot({ last_error: "failed" })), false);
  assert.equal(agentNeedsCompanion(bot({ state: "waiting" })), true);
  assert.equal(agentNeedsCompanion(bot({ open_asks: 1 })), true);
});

test("nextCompanionState enforces all six C4 rules", () => {
  const pageWeb = { view: "page" as const, path: "Projects/Web/Launch plan.md" };
  const pageWeb2 = { view: "page" as const, path: "Projects/Web/Decisions.md" };
  const sourcesWeb = { view: "sources" as const, bot: "web" };
  const botWeb = { view: "bot" as const, id: "web" };
  const pageFin = { view: "page" as const, path: "Areas/Finances/Budget.md" };
  const home = { view: "today" as const };
  const tasks = { view: "tasks" as const };
  const settings = { view: "settings" as const };

  // Rule 1: entering an agent's place when unpinned and not needing -> closed with dock
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: pageWeb,
      agentId: "web",
      agentNeeds: false,
      pinned: false,
      lastAgent: null,
      lastOpen: false,
      lastHomeChat: false,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: "web", hasDock: true },
  );

  // Rule 1: entering an agent's place when companionPinned is true -> open, no dock
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: pageWeb,
      agentId: "web",
      agentNeeds: false,
      pinned: true,
      lastAgent: null,
      lastOpen: false,
      lastHomeChat: false,
    }),
    { open: true, pinned: true, homeChat: false, lastAgent: "web", hasDock: false },
  );

  // Rule 1: entering an agent's place when agent waits/asks -> open, no dock
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: pageWeb,
      agentId: "web",
      agentNeeds: true,
      pinned: false,
      lastAgent: null,
      lastOpen: false,
      lastHomeChat: false,
    }),
    { open: true, pinned: false, homeChat: false, lastAgent: "web", hasDock: false },
  );

  // Rule 2: owner opens via dock / key / showChat()
  assert.deepEqual(
    nextCompanionState({
      action: "open",
      route: pageWeb,
      agentId: "web",
      agentNeeds: false,
      pinned: false,
      lastAgent: "web",
      lastOpen: false,
      lastHomeChat: false,
    }),
    { open: true, pinned: false, homeChat: false, lastAgent: "web", hasDock: false },
  );

  // Rule 3: closing a pinned companion also unpins it, and dock returns on an agent's place
  assert.deepEqual(
    nextCompanionState({
      action: "close",
      route: pageWeb,
      agentId: "web",
      agentNeeds: true,
      pinned: true,
      lastAgent: "web",
      lastOpen: true,
      lastHomeChat: false,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: "web", hasDock: true },
  );

  // Rule 3: pin toggle keeps open state and flips pinned
  assert.deepEqual(
    nextCompanionState({
      action: "pin",
      route: pageWeb,
      agentId: "web",
      agentNeeds: false,
      pinned: false,
      lastAgent: "web",
      lastOpen: true,
      lastHomeChat: false,
    }),
    { open: true, pinned: true, homeChat: false, lastAgent: "web", hasDock: false },
  );

  // Rule 4: staying with the same agent (page -> another page / sources / bot settings) keeps open or closed
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: pageWeb2,
      agentId: "web",
      agentNeeds: false,
      pinned: false,
      lastAgent: "web",
      lastOpen: true,
      lastHomeChat: false,
    }),
    { open: true, pinned: false, homeChat: false, lastAgent: "web", hasDock: false },
  );
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: sourcesWeb,
      agentId: "web",
      agentNeeds: true,
      pinned: false,
      lastAgent: "web",
      lastOpen: false,
      lastHomeChat: false,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: "web", hasDock: true },
  );
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: botWeb,
      agentId: "web",
      agentNeeds: false,
      pinned: false,
      lastAgent: "web",
      lastOpen: true,
      lastHomeChat: false,
    }),
    { open: true, pinned: false, homeChat: false, lastAgent: "web", hasDock: false },
  );

  // Rule 4: switching to a different agent applies rule 1 again (closes if unpinned & not needing)
  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: pageFin,
      agentId: "fin",
      agentNeeds: false,
      pinned: false,
      lastAgent: "web",
      lastOpen: true,
      lastHomeChat: false,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: "fin", hasDock: true },
  );

  // Rule 5: Home, Tasks, Settings have no companion and no dock (even if companionPinned is true)
  for (const r of [home, tasks, settings]) {
    assert.deepEqual(
      nextCompanionState({
        action: "route",
        route: r,
        agentId: null,
        agentNeeds: false,
        pinned: true,
        lastAgent: "web",
        lastOpen: true,
        lastHomeChat: false,
      }),
      { open: false, pinned: true, homeChat: false, lastAgent: null, hasDock: false },
    );
  }

  // Rule 5: opening chat on Home sets homeChat; closing leaves no dock; route change closes it
  const homeOpened = nextCompanionState({
    action: "open",
    route: home,
    agentId: null,
    agentNeeds: false,
    pinned: false,
    lastAgent: null,
    lastOpen: false,
    lastHomeChat: false,
  });
  assert.deepEqual(homeOpened, { open: true, pinned: false, homeChat: true, lastAgent: null, hasDock: false });

  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: home,
      agentId: null,
      agentNeeds: false,
      pinned: false,
      lastAgent: null,
      lastOpen: true,
      lastHomeChat: true,
      routeChanged: false,
    }),
    { open: true, pinned: false, homeChat: true, lastAgent: null, hasDock: false },
  );

  assert.deepEqual(
    nextCompanionState({
      action: "route",
      route: tasks,
      agentId: null,
      agentNeeds: false,
      pinned: false,
      lastAgent: null,
      lastOpen: true,
      lastHomeChat: true,
      routeChanged: true,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: null, hasDock: false },
  );

  assert.deepEqual(
    nextCompanionState({
      action: "close",
      route: home,
      agentId: null,
      agentNeeds: false,
      pinned: false,
      lastAgent: null,
      lastOpen: true,
      lastHomeChat: true,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: null, hasDock: false },
  );

  // Rule 6: live updates never open or close the companion
  assert.deepEqual(
    nextCompanionState({
      action: "live",
      route: pageWeb,
      agentId: "web",
      agentNeeds: true,
      pinned: false,
      lastAgent: "web",
      lastOpen: false,
      lastHomeChat: false,
    }),
    { open: false, pinned: false, homeChat: false, lastAgent: "web", hasDock: true },
  );
  assert.deepEqual(
    nextCompanionState({
      action: "live",
      route: pageWeb,
      agentId: "web",
      agentNeeds: false,
      pinned: false,
      lastAgent: "web",
      lastOpen: true,
      lastHomeChat: false,
    }),
    { open: true, pinned: false, homeChat: false, lastAgent: "web", hasDock: false },
  );
});

test("dockLine follows precedence: open question, waiting, working, unread reply, default (C2.2)", () => {
  // 1. Open question beats waiting and unread
  assert.deepEqual(
    dockLine(
      bot({
        name: "Website Relaunch",
        open_asks: 1,
        ask_question: "Move mobile QA two days earlier?",
        state: "waiting",
        unread: 2,
        last_line: "Timeline update",
      }),
      "First reply line\nSecond line",
    ),
    { text: "Website Relaunch asks: Move mobile QA two days earlier?", dot: "needs" },
  );

  assert.deepEqual(
    dockLine(bot({ name: "Website Relaunch", open_asks: 1 })),
    { text: "Website Relaunch asks…", dot: "needs" },
  );

  // 2. Waiting beats unread
  assert.deepEqual(
    dockLine(
      bot({ name: "Q1 Tax Filing", state: "waiting", unread: 1, last_line: "Receipts" }),
      "Reply text",
    ),
    { text: "Needs your OK", dot: "needs" },
  );

  // A waiting sibling takes priority over a working thread (LAYOUT §2.2).
  const reading = { thread_id: "a", state: "working", activity: "Reading notes" } as const;
  const working = bot({ state: "working", activity: "Reading notes" });
  assert.deepEqual(
    dockLine({ ...working, active_threads: [reading, { thread_id: "b", state: "waiting" }] }),
    { text: "Needs your OK", dot: "needs" },
  );
  assert.deepEqual(
    dockLine({ ...working, active_threads: [reading] }),
    { text: "Reading notes", dot: "working" },
  );

  // 3. Working beats unread and has a fallback before the first step.
  assert.deepEqual(
    dockLine(bot({ name: "Kitchen Renovation", state: "working", unread: 1, activity: "Editing plan.md" })),
    { text: "Editing plan.md", dot: "working" },
  );
  assert.deepEqual(
    dockLine(bot({ name: "Kitchen Renovation", state: "working" })),
    { text: "Working…", dot: "working" },
  );

  // 4. Unread reply uses first non-empty line of replyText, then last_line, then count fallback
  assert.deepEqual(
    dockLine(
      bot({ name: "Finances", unread: 1, last_line: "Budget thread" }),
      "\n  November is $5 over budget.\nMore details here.",
    ),
    { text: "November is $5 over budget.", dot: "replied" },
  );
  assert.deepEqual(
    dockLine(bot({ name: "Finances", unread: 1, last_line: "November budget" })),
    { text: "November budget", dot: "replied" },
  );
  assert.deepEqual(
    dockLine(bot({ name: "Finances", unread: 1 })),
    { text: "1 new reply", dot: "replied" },
  );
  assert.deepEqual(
    dockLine(bot({ name: "Finances", unread: 3 })),
    { text: "3 new replies", dot: "replied" },
  );

  // 5. Default for a quiet agent.
  assert.deepEqual(
    dockLine(bot({ name: "Health" })),
    { text: "Ask Health…", dot: "" },
  );
});

test("migrateTreeStorage migrates legacy treeCollapsed regardless of saved treeMode and isolates compact flag", () => {
  const makeStorage = (init: Record<string, string>) => {
    const map = new Map(Object.entries(init));
    return {
      map,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
    };
  };

  // Saved treeMode "pinned" + legacy treeCollapsed "1" -> becomes "floating", removes legacy key, copies compact key.
  const s1 = makeStorage({ "peers.treeMode": "pinned", "peers.treeCollapsed": "1" });
  assert.deepEqual(migrateTreeStorage(s1), { treeMode: "floating", compactTreeCollapsed: true });
  assert.equal(s1.map.get("peers.treeMode"), "floating");
  assert.equal(s1.map.has("peers.treeCollapsed"), false);
  assert.equal(s1.map.get(`peers.${COMPACT_TREE_COLLAPSED_KEY}`), "1");

  // Second boot after user re-pins desktop panel keeps desktop pinned and compact flag intact.
  s1.setItem("peers.treeMode", "pinned");
  assert.deepEqual(migrateTreeStorage(s1), { treeMode: "pinned", compactTreeCollapsed: true });

  // Legacy treeCollapsed "true" with no saved treeMode -> "floating", removes legacy key.
  const s2 = makeStorage({ "peers.treeCollapsed": "true" });
  assert.deepEqual(migrateTreeStorage(s2), { treeMode: "floating", compactTreeCollapsed: true });
  assert.equal(s2.map.has("peers.treeCollapsed"), false);
  assert.equal(s2.map.get(`peers.${COMPACT_TREE_COLLAPSED_KEY}`), "1");

  // Legacy treeCollapsed "0" with treeMode "pinned" keeps "pinned" and copies "0" once.
  const s3 = makeStorage({ "peers.treeMode": "pinned", "peers.treeCollapsed": "0" });
  assert.deepEqual(migrateTreeStorage(s3), { treeMode: "pinned", compactTreeCollapsed: false });
  assert.equal(s3.map.get("peers.treeMode"), "pinned");
  assert.equal(s3.map.get(`peers.${COMPACT_TREE_COLLAPSED_KEY}`), "0");
});

test("railCrewSignature changes only on order, state, visible/total count, or active agent", () => {
  const a = bot({ id: "a", name: "Alpha", path: "Projects/Alpha" });
  const b = bot({ id: "b", name: "Beta", path: "Areas/Beta" });
  const groups = ["Projects", "Areas"];
  const base = railCrewSignature([a, b], 2, "a", groups);
  // Same visible data with cloned objects -> identical signature
  assert.equal(railCrewSignature([{ ...a }, { ...b }], 2, "a", groups), base);
  // Order change -> different
  assert.notEqual(railCrewSignature([b, a], 2, "a", groups), base);
  // State change -> different
  assert.notEqual(railCrewSignature([{ ...a, state: "working" }, b], 2, "a", groups), base);
  // Visible count change -> different
  assert.notEqual(railCrewSignature([a, b], 1, "a", groups), base);
  // Active agent change -> different
  assert.notEqual(railCrewSignature([a, b], 2, "b", groups), base);
});

test("railRouteFocusSelector maps Home, Tasks, Settings and fallback routes to their rail buttons (L4 leftover 1)", () => {
  assert.equal(railRouteFocusSelector({ view: "today" }), '.app-rail .ar-btn[data-nav="home"]');
  assert.equal(railRouteFocusSelector({ view: "tasks" }), '.app-rail .ar-btn[data-nav="tasks"]');
  assert.equal(railRouteFocusSelector({ view: "settings" }), ".app-rail .ar-settings");
  assert.equal(
    railRouteFocusSelector({ view: "page", path: "Welcome.md" }),
    '.app-rail [aria-current="page"], .app-rail .ar-toggle',
  );
});

test("citedSourcesForPage filters sourceList to sources cited by the current owned page (C9.2)", () => {
  const rows: SourceRow[] = [
    {
      path: "Projects/Website Relaunch/Sources/Kickoff notes.md",
      title: "Kickoff notes",
      kind: "page",
      inside: true,
      updated_at: "2026-12-01T00:00:00Z",
      cited_by: [
        { path: "Projects/Website Relaunch/Launch plan.md", title: "Launch plan" },
        { path: "Projects/Website Relaunch/Decisions.md", title: "Decisions" },
      ],
    },
    {
      path: "Projects/Website Relaunch/Sources/Pricing sheet.pdf",
      title: "Pricing sheet",
      kind: "pdf",
      inside: true,
      updated_at: "2026-12-01T00:00:00Z",
      cited_by: [
        { path: "Projects/Website Relaunch/Decisions.md", title: "Decisions" },
      ],
    },
  ];
  const sourceList = { bot: "web", sources: rows };
  assert.deepEqual(
    citedSourcesForPage("Projects/Website Relaunch/Launch plan.md", "web", sourceList).map((s) => s.title),
    ["Kickoff notes"],
  );
  assert.deepEqual(
    citedSourcesForPage("Projects/Website Relaunch/Decisions.md", "web", sourceList).map((s) => s.title),
    ["Kickoff notes", "Pricing sheet"],
  );
  assert.deepEqual(citedSourcesForPage("Projects/Website Relaunch/Launch plan.md", undefined, sourceList), []);
  assert.deepEqual(citedSourcesForPage("Projects/Website Relaunch/Launch plan.md", "other", sourceList), []);
  assert.deepEqual(citedSourcesForPage("Projects/Website Relaunch/Launch plan.md", "web", null), []);
});

test("activeHeadingIndex picks the last heading at or above the offset, or 0 when all are below (C9.2)", () => {
  assert.equal(activeHeadingIndex([]), -1);
  assert.equal(activeHeadingIndex([120, 420, 820], 48), 0);
  assert.equal(activeHeadingIndex([40, 320, 720], 48), 0);
  assert.equal(activeHeadingIndex([-220, 30, 410], 48), 1);
  assert.equal(activeHeadingIndex([-600, -180, -10], 48), 2);
  // At the end of a page whose last two sections are short, both tops are in view: mark the last one (section 8).
  assert.equal(
    activeHeadingIndex([-3009, -2452, -1895, -1338, -781, -224, 333, 434], 48, { atEnd: true, viewportHeight: 620 }),
    7,
  );
  // When not at the end, the same positions mark section 6 (last heading <= threshold).
  assert.equal(
    activeHeadingIndex([-3009, -2452, -1895, -1338, -781, -224, 333, 434], 48, { atEnd: false, viewportHeight: 620 }),
    5,
  );
  // At the end of a page whose final heading scrolled above the viewport, fall back to the last heading above threshold.
  assert.equal(
    activeHeadingIndex([-1800, -1200, -600, -150], 48, { atEnd: true, viewportHeight: 620 }),
    3,
  );
});

test("selectHeaderGiveStep and per-side step helpers walk C9.1 steps in order, stop at first fit, and cap at last step", () => {
  assert.deepEqual([...HEADER_GIVE_STEPS], ["0", "1a", "1", "2", "3", "4", "5", "6", "7"]);
  assert.deepEqual([...HEADER_GIVE_LEFT_STEPS], ["0", "1a", "1", "4", "5"]);
  assert.deepEqual([...HEADER_GIVE_RIGHT_STEPS], ["0", "1", "2", "3", "6"]);

  assert.deepEqual(
    HEADER_GIVE_STEPS.map((s) => [s, headerLeftStepOf(s), headerRightStepOf(s)]),
    [
      ["0", "0", "0"],
      ["1a", "1a", "0"],
      ["1", "1", "1"],
      ["2", "1", "2"],
      ["3", "1", "3"],
      ["4", "4", "3"],
      ["5", "5", "3"],
      ["6", "5", "6"],
      ["7", "5", "6"],
    ],
  );

  const tried0: string[] = [];
  assert.equal(selectHeaderGiveStep((s) => { tried0.push(s); return true; }, true), "0");
  assert.deepEqual(tried0, ["0"]);

  const tried3: string[] = [];
  assert.equal(selectHeaderGiveStep((s) => { tried3.push(s); return s === "3" || s === "4"; }, true), "3");
  assert.deepEqual(tried3, ["0", "1a", "1", "2", "3"]);

  const triedNone: string[] = [];
  assert.equal(selectHeaderGiveStep((s) => { triedNone.push(s); return false; }, false), "6");
  assert.deepEqual(triedNone, ["0", "1a", "1", "2", "3", "4", "5", "6"]);
  assert.equal(selectHeaderGiveStep((s) => s === "6" || s === "7", true), "6");
  assert.equal(selectHeaderGiveStep(() => false, true), "7");

  const triedLeft: string[] = [];
  assert.deepEqual(
    selectGiveStepFrom(HEADER_GIVE_LEFT_STEPS, (s) => { triedLeft.push(s); return s === "4"; }),
    { step: "4", fitted: true },
  );
  assert.deepEqual(triedLeft, ["0", "1a", "1", "4"]);

  const triedRight: string[] = [];
  assert.deepEqual(
    selectGiveStepFrom(HEADER_GIVE_RIGHT_STEPS, (s) => { triedRight.push(s); return false; }),
    { step: "6", fitted: false },
  );
  assert.deepEqual(triedRight, ["0", "1", "2", "3", "6"]);
});

test("formatLevelCount and levelTabAriaLabel cap drawn counts at 99+ while keeping full screen-reader labels (C9.1)", () => {
  assert.equal(LEVEL_COUNT_MAX, 99);
  assert.equal(formatLevelCount(0), "0");
  assert.equal(formatLevelCount(4), "4");
  assert.equal(formatLevelCount(99), "99");
  assert.equal(formatLevelCount(100), "99+");
  assert.equal(formatLevelCount(236), "99+");
  assert.equal(formatLevelCount(1204), "99+");

  assert.equal(levelTabAriaLabel("Space", undefined), undefined);
  assert.equal(levelTabAriaLabel("Notes", 0), undefined);
  assert.equal(levelTabAriaLabel("Notes", 99), undefined);
  assert.equal(levelTabAriaLabel("Notes", 100), "Notes 100");
  assert.equal(levelTabAriaLabel("Notes", 236), "Notes 236");
  assert.equal(levelTabAriaLabel("Notes", 1204), "Notes 1204");
  assert.equal(levelTabAriaLabel("Sources", 100), "Sources 100");
});

test("levelRowThreshold and shouldSplitLevelSwitch follow C9.1 width limits, no-switch rule and safeguard latch", () => {
  assert.equal(levelRowThreshold(false), HEADER_LEVEL_ROW_MAX_FINE);
  assert.equal(levelRowThreshold(true), HEADER_LEVEL_ROW_MAX_COARSE);
  assert.equal(HEADER_LEVEL_ROW_MAX_FINE, 1048);
  assert.equal(HEADER_LEVEL_ROW_MAX_COARSE, 1070);

  // Page without a level switch never gets a second row.
  assert.equal(shouldSplitLevelSwitch(420, false, false, false), false);
  assert.equal(shouldSplitLevelSwitch(420, true, false, true), false);

  // Below the measured width limits, the switch always stands in its own row.
  assert.equal(shouldSplitLevelSwitch(HEADER_LEVEL_ROW_MAX_FINE - 1, false, true, false), true);
  assert.equal(shouldSplitLevelSwitch(HEADER_LEVEL_ROW_MAX_FINE, false, true, false), false);
  assert.equal(shouldSplitLevelSwitch(HEADER_LEVEL_ROW_MAX_COARSE - 1, true, true, false), true);
  assert.equal(shouldSplitLevelSwitch(HEADER_LEVEL_ROW_MAX_COARSE, true, true, false), false);

  // Above the limit, a latched safeguard keeps the switch out until the agent or canvas width changes.
  assert.equal(shouldSplitLevelSwitch(HEADER_LEVEL_ROW_MAX_FINE + 40, false, true, true), true);
  assert.equal(shouldSplitLevelSwitch(HEADER_LEVEL_ROW_MAX_COARSE + 40, true, true, true), true);
});

test("coverNeedsLabel formats single and multi-request cover column labels (C11.3)", () => {
  assert.equal(coverNeedsLabel("Website Relaunch", 1), "Website Relaunch needs you");
  assert.equal(coverNeedsLabel("Website Relaunch", 2), "Website Relaunch and 1 more need you");
  assert.equal(coverNeedsLabel("Finances", 4), "Finances and 3 more need you");
});

test("railVisibleFaces keeps the vault agent visible in Duo open positions without changing ordinary mode (C11.1)", () => {
  const a = bot({ id: "a", name: "Alpha", path: "Projects/Alpha" });
  const b = bot({ id: "b", name: "Beta", path: "Projects/Beta" });
  const c = bot({ id: "c", name: "Gamma", path: "Projects/Gamma" });
  const v = bot({ id: "vault", name: "Vault", kind: "vault", path: "" });
  const ordered = [a, b, c, v];

  // Ordinary mode (keepVault = false) leaves vault out when truncated.
  assert.deepEqual(railVisibleFaces(ordered, 2, false).map((x) => x.id), ["a", "b"]);
  // Duo open positions (keepVault = true) put vault in the last shown slot.
  assert.deepEqual(railVisibleFaces(ordered, 2, true).map((x) => x.id), ["a", "vault"]);
  // When all fit, nothing changes.
  assert.deepEqual(railVisibleFaces(ordered, 4, true).map((x) => x.id), ["a", "b", "c", "vault"]);
  // When vault is already among the shown faces (e.g. needs you), order stays intact.
  assert.deepEqual(railVisibleFaces([v, a, b, c], 2, true).map((x) => x.id), ["vault", "a"]);
  // When visible is 0, returns empty.
  assert.deepEqual(railVisibleFaces(ordered, 0, true), []);
  // When no vault exists, slices normally.
  assert.deepEqual(railVisibleFaces([a, b, c], 2, true).map((x) => x.id), ["a", "b"]);

  // railCrewSignature with keepVault = true reflects vault state changes in the kept last slot.
  const groups = ["Projects"];
  const sigQuiet = railCrewSignature([a, b, c, v], 2, null, groups, true);
  const sigPaused = railCrewSignature([a, b, c, { ...v, paused: true }], 2, null, groups, true);
  assert.notEqual(sigQuiet, sigPaused);
  // Ordinary signature (keepVault = false) ignores the hidden vault's state change.
  assert.equal(
    railCrewSignature([a, b, c, v], 2, null, groups, false),
    railCrewSignature([a, b, c, { ...v, paused: true }], 2, null, groups, false),
  );

  // Active agent beyond visible slots is swapped in so the active face stays visible.
  assert.deepEqual(railVisibleFaces(ordered, 2, false, "c").map((x) => x.id), ["a", "c"]);
  assert.deepEqual(railVisibleFaces(ordered, 3, true, "c").map((x) => x.id), ["a", "c", "vault"]);
  assert.deepEqual(railVisibleFaces(ordered, 2, true, "c").map((x) => x.id), ["c", "vault"]);
  assert.notEqual(
    railCrewSignature([a, b, c, v], 2, "c", groups, false),
    railCrewSignature([a, b, { ...c, state: "working" }, v], 2, "c", groups, false),
  );
});

function readCoverCapsuleMetricsFromCss(): CoverCapsuleMetrics {
  const tokensCss = readFileSync(resolve("web/styles/tokens.css"), "utf8");
  const duoCss = readFileSync(resolve("web/styles/duo.css"), "utf8");
  const vars = new Map<string, number>();
  for (const m of tokensCss.matchAll(/(--[\w-]+)\s*:\s*([0-9.]+)px\s*;/g)) {
    if (!vars.has(m[1]!)) vars.set(m[1]!, Number(m[2]!));
  }
  const resolvePx = (raw: string): number => {
    const trimmed = raw.trim();
    const v = /^var\((--[\w-]+)\)$/.exec(trimmed);
    if (v) {
      const val = vars.get(v[1]!);
      assert.ok(val !== undefined, `CSS token ${v[1]} missing from tokens.css`);
      return val;
    }
    const px = /^([0-9.]+)px$/.exec(trimmed);
    assert.ok(px, `Expected px or var(--token), got ${trimmed}`);
    return Number(px[1]!);
  };
  const ruleProp = (selectorPattern: RegExp, prop: string): number => {
    const m = selectorPattern.exec(duoCss);
    assert.ok(m, `Rule matching ${selectorPattern} not found in duo.css`);
    const body = m[1]!;
    const pm = new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+);`).exec(body);
    assert.ok(pm, `Property ${prop} not found in rule ${selectorPattern}`);
    return resolvePx(pm[1]!);
  };
  const actionSize = ruleProp(/\.app\s+\.tabbar\s+\.duo-rail-btn,\s*\.app\s+\.tabbar\s+\.duo-rail-ask\s*\{([^}]*)\}/, "height");
  const actionGap = ruleProp(/\.duo-rail-actions\s*\{([^}]*)\}/, "gap");
  const minGap = ruleProp(/\.duo-rail-spacer\s*\{([^}]*)\}/, "min-height");
  const placeSize = ruleProp(/\.app\s+\.tabbar\s+\.duo-rail-nav\s+button\s*\{([^}]*)\}/, "height");
  const capsuleGap = ruleProp(/\.duo-rail-nav\s*\{([^}]*)\}/, "gap");
  const capsulePad = ruleProp(/\.duo-rail-nav\s*\{([^}]*)\}/, "padding");
  return {
    actionSize,
    actionGap,
    minGap,
    placeSize,
    capsuleGap,
    capsulePadY: capsulePad * 2,
  };
}

test("coverCapsuleCount follows live duo.css metrics, drops places down to 2, and returns 0 while marking when 2 do not fit (C11.3, C13.5)", () => {
  const m = readCoverCapsuleMetricsFromCss();

  // Installed cover upright (678, top 188, bottom 44 -> avail 446):
  assert.equal(coverCapsuleCount(678, 188, 44, 2, m), 4);
  assert.equal(coverCapsuleCount(678, 188, 44, 3, m), 4);
  assert.equal(coverCapsuleCount(678, 188, 44, 4, m), 4);
  assert.equal(coverCapsuleCount(678, 188, 44, 5, m), 3);
  assert.equal(coverCapsuleCount(678, 188, 44, 5, m, { allowZero: true }), 3);

  // Safari with side column (678, top 188, bottom 152 -> avail 338):
  assert.equal(coverCapsuleCount(678, 188, 152, 2, m), 4);
  assert.equal(coverCapsuleCount(678, 188, 152, 3, m), 3);
  assert.equal(coverCapsuleCount(678, 188, 152, 4, m, { allowZero: true }), 2);
  // Marking with a draft waiting (5 actions): 2 places do not fit -> 0 with allowZero (C13.5)
  assert.equal(coverCapsuleCount(678, 188, 152, 5, m, { allowZero: true }), 0);
  // Outside marking (allowZero: false), never drops below minPlaces (2)
  assert.equal(coverCapsuleCount(678, 188, 152, 5, m), 2);

  // Exact boundary derived from CSS metrics rather than hardcoded numbers
  const actions5H = 5 * m.actionSize + 4 * m.actionGap;
  const capsule4H = 4 * m.placeSize + 3 * m.capsuleGap + m.capsulePadY;
  const exact4 = 188 + 44 + actions5H + m.minGap + capsule4H;
  assert.equal(coverCapsuleCount(exact4, 188, 44, 5, m), 4);
  assert.equal(coverCapsuleCount(exact4 - 1, 188, 44, 5, m), 3);

  // Changing CSS metrics changes the returned count (proves no hardcoded sizes)
  const tallerPlaces: CoverCapsuleMetrics = { ...m, placeSize: m.placeSize + 12 };
  assert.equal(coverCapsuleCount(exact4, 188, 44, 5, tallerPlaces), 3);

  // Installed sideways (466, top 132, bottom 29) & 270deg (466, top 24, bottom 132), 1 button
  assert.equal(coverCapsuleCount(466, 132, 29, 1, m), 4);
  assert.equal(coverCapsuleCount(466, 24, 132, 1, m), 4);
});

test("pageHeaderFor maps every Duo position, desktop/tablet, and phone to its C9.1/C13.2/C13.3/C15.1 header setting", () => {
  const fullRight = {
    spaceState: "long" as const,
    spaceVersion: true,
    comment: true,
    appControls: true,
    more: true,
  };
  const phoneRight = {
    spaceState: "none" as const,
    spaceVersion: false,
    comment: false,
    appControls: true,
    more: true,
  };

  // Ordinary desktop/tablet mode: unchanged (inline who, full right end)
  assert.deepEqual(pageHeaderFor("none", false), {
    useUnified: true,
    form: "auto",
    titleHeight: 56,
    switchCounts: true,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: fullRight,
  });
  assert.deepEqual(pageHeaderFor("none", false, false), pageHeaderFor("none", false));

  // Ordinary phone (< 820 px): unified two-row 56 px, Back, stacked name + sub-line, space state in sub-line, More + app chips
  assert.deepEqual(pageHeaderFor("none", false, true), {
    useUnified: true,
    form: "two-row",
    titleHeight: 56,
    switchCounts: true,
    showBack: true,
    whoForm: "stacked",
    spaceStateInSubline: true,
    rightEnd: phoneRight,
  });

  // Upright cover without owned column (Safari constrained): unified two-row 53 pt, stacked name + sub-line
  assert.deepEqual(pageHeaderFor("closed-portrait", false), {
    useUnified: true,
    form: "two-row",
    titleHeight: 53,
    switchCounts: true,
    showBack: true,
    whoForm: "stacked",
    spaceStateInSubline: true,
    rightEnd: phoneRight,
  });
  assert.deepEqual(pageHeaderFor("closed-portrait", false, true), pageHeaderFor("closed-portrait", false));

  // Upright cover with owned column: unchanged (two rows, 44 pt, inline who, space state only)
  assert.deepEqual(pageHeaderFor("closed-portrait", true), {
    useUnified: true,
    form: "two-row",
    titleHeight: 44,
    switchCounts: true,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: {
      spaceState: "long",
      spaceVersion: false,
      comment: false,
      appControls: false,
      more: false,
    },
  });

  // Sideways cover with owned column: unchanged (one row, 42 pt, no counts, short space state + More, Back in column)
  assert.deepEqual(pageHeaderFor("closed-landscape", true), {
    useUnified: true,
    form: "one-row",
    titleHeight: 42,
    switchCounts: false,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: {
      spaceState: "short",
      spaceVersion: false,
      comment: false,
      appControls: false,
      more: true,
    },
  });

  // Sideways cover in Safari (no owned column): unchanged (one row, 42 pt, no counts, Back in row, short space state + More)
  assert.deepEqual(pageHeaderFor("closed-landscape", false), {
    useUnified: true,
    form: "one-row",
    titleHeight: 42,
    switchCounts: false,
    showBack: true,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: {
      spaceState: "short",
      spaceVersion: false,
      comment: false,
      appControls: false,
      more: true,
    },
  });
  assert.deepEqual(pageHeaderFor("closed-landscape", false, true), pageHeaderFor("closed-landscape", false));

  // Open upright: unchanged (two rows, 50 pt, full C9.1 right end)
  assert.deepEqual(pageHeaderFor("open-vertical", false), {
    useUnified: true,
    form: "two-row",
    titleHeight: 50,
    switchCounts: true,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: fullRight,
  });

  // Open sideways: unchanged (two rows, 46 pt, full C9.1 right end)
  assert.deepEqual(pageHeaderFor("open-horizontal", false), {
    useUnified: true,
    form: "two-row",
    titleHeight: 46,
    switchCounts: true,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: fullRight,
  });

  // Book: unchanged (two rows, 44 pt, full C9.1 right end)
  assert.deepEqual(pageHeaderFor("folded-book", false), {
    useUnified: true,
    form: "two-row",
    titleHeight: 44,
    switchCounts: true,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: fullRight,
  });

  // Laptop: unchanged (one row, 42 pt, no counts, More only)
  assert.deepEqual(pageHeaderFor("folded-l", false), {
    useUnified: true,
    form: "one-row",
    titleHeight: 42,
    switchCounts: false,
    showBack: false,
    whoForm: "inline",
    spaceStateInSubline: false,
    rightEnd: {
      spaceState: "none",
      spaceVersion: false,
      comment: false,
      appControls: false,
      more: true,
    },
  });
});

test("pageSubline produces C15.1 words for Space, Notes, unowned pages, and Sources", () => {
  // Space: Fresh, Stale, Problems (with and without version / time)
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 0, builtWhen: "2 min ago", version: 3 }),
    { text: "Fresh · 2 min ago · Version 3", tone: "fresh" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 0, builtWhen: "just now", version: 1 }),
    { text: "Fresh · just now · Version 1", tone: "fresh" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 0, version: 4 }),
    { text: "Fresh · Version 4", tone: "fresh" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 0 }),
    { text: "Fresh", tone: "fresh" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 1, version: 3 }),
    { text: "1 card to update · Version 3", tone: "stale" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 4, version: 7 }),
    { text: "4 cards to update · Version 7", tone: "stale" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 2 }),
    { text: "2 cards to update", tone: "stale" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: true, problemCount: 1, staleCount: 3, version: 5 }),
    { text: "1 problem · Version 5", tone: "problems" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: true, problemCount: 2, staleCount: 0, version: 5 }),
    { text: "2 problems · Version 5", tone: "problems" },
  );
  assert.deepEqual(
    pageSubline({ kind: "space", hasProblems: true, problemCount: 3, staleCount: 0 }),
    { text: "3 problems", tone: "problems" },
  );

  // Notes: path inside the agent's folder
  assert.deepEqual(
    pageSubline({
      kind: "page",
      path: "Projects/Website Relaunch/Launch plan.md",
      pageKind: "page",
      owner: { kind: "folder", path: "Projects/Website Relaunch" },
    }),
    { text: "Launch plan", tone: "path" },
  );
  assert.deepEqual(
    pageSubline({
      kind: "page",
      path: "Projects/Website Relaunch/Design/Specs/Pricing.org",
      pageKind: "page",
      owner: { kind: "folder", path: "Projects/Website Relaunch" },
    }),
    { text: "Design/Specs/Pricing", tone: "path" },
  );
  assert.deepEqual(
    pageSubline({
      kind: "page",
      path: "Projects/Website Relaunch/Assets/brief.pdf",
      pageKind: "pdf",
      owner: { kind: "folder", path: "Projects/Website Relaunch" },
    }),
    { text: "Assets/brief.pdf", tone: "path" },
  );
  assert.deepEqual(
    pageSubline({
      kind: "page",
      path: "Areas/Finances/Expense log/index.html",
      pageKind: "app",
      owner: { kind: "folder", path: "Areas/Finances" },
    }),
    { text: "Expense log", tone: "path" },
  );
  // Vault agent: path inside vault root
  assert.deepEqual(
    pageSubline({
      kind: "page",
      path: "Notes/Reading list.md",
      pageKind: "page",
      owner: { kind: "vault", path: "" },
    }),
    { text: "Notes/Reading list", tone: "path" },
  );
  // Single-page agent: parent folder
  assert.deepEqual(
    pageSubline({
      kind: "page",
      path: "Notes/Inbox.md",
      pageKind: "page",
      owner: { kind: "page", path: "Notes/Inbox.md" },
    }),
    { text: "Notes", tone: "path" },
  );

  // Page with no owner: its folder's path (none at root)
  assert.deepEqual(
    pageSubline({ kind: "page", path: "Sources/Budget.pdf", pageKind: "pdf" }),
    { text: "Sources", tone: "path" },
  );
  assert.deepEqual(
    pageSubline({ kind: "page", path: "Dashboards/Projects board/index.html", pageKind: "app" }),
    { text: "Dashboards", tone: "path" },
  );
  assert.deepEqual(
    pageSubline({ kind: "page", path: "README.md", pageKind: "page" }),
    { text: "", tone: "none" },
  );

  // Sources: none
  assert.deepEqual(pageSubline({ kind: "sources" }), { text: "", tone: "none" });
});
