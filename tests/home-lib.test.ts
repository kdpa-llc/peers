/** Pure Home helpers for L2: homeColumns (C8.2), teamVisibleCount and teamRowInfo (C8.5). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  homeColumns, homeLayoutFor, leadAfterAnswer, resolveLeadAskKey, sliceNeedsWithLead, teamRowInfo, teamVisibleCount,
} from "../web/lib/agents.ts";
import {
  AskFlightTracker, ChoicePressGuard, didChoiceButtonsMove, parseTransformOffset, RedrawHold, type ChoiceButtonBox, type HoldClock,
} from "../web/lib/redraw-hold.ts";
import type { BotStatus } from "../web/types.ts";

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

test("homeColumns assigns cards to Left and Right, omits empty, promotes team, and spans single card (C8.2)", () => {
  // All five cards present
  assert.deepEqual(
    homeColumns({ needs: true, changes: true, team: true, next: true, coming: true }),
    { left: ["needs", "changes"], right: ["team", "next", "coming"], spanAll: false },
  );

  // Quiet Home with changes: changes stays left, team stays right
  assert.deepEqual(
    homeColumns({ needs: false, changes: true, team: true, next: true, coming: false }),
    { left: ["changes"], right: ["team", "next"], spanAll: false },
  );

  // Quiet Home without changes: Your team moves to the left column
  assert.deepEqual(
    homeColumns({ needs: false, changes: false, team: true, next: true, coming: true }),
    { left: ["team"], right: ["next", "coming"], spanAll: false },
  );

  // Only Your team exists -> spans both columns
  assert.deepEqual(
    homeColumns({ needs: false, changes: false, team: true, next: false, coming: false }),
    { left: ["team"], right: [], spanAll: true },
  );

  // Only Needs you exists -> spans both columns
  assert.deepEqual(
    homeColumns({ needs: true, changes: false, team: false, next: false, coming: false }),
    { left: ["needs"], right: [], spanAll: true },
  );

  // Only Next actions exists -> spans both columns
  assert.deepEqual(
    homeColumns({ needs: false, changes: false, team: false, next: true, coming: false }),
    { left: ["next"], right: [], spanAll: true },
  );

  // Nothing present
  assert.deepEqual(
    homeColumns({ needs: false, changes: false, team: false, next: false, coming: false }),
    { left: [], right: [], spanAll: false },
  );

  // Needs + Team only (no changes, no next, no coming)
  assert.deepEqual(
    homeColumns({ needs: true, changes: false, team: true, next: false, coming: false }),
    { left: ["needs"], right: ["team"], spanAll: false },
  );

  // Needs + Team + Next (no changes): Next balances the left column under Needs
  assert.deepEqual(
    homeColumns({ needs: true, changes: false, team: true, next: true, coming: false }),
    { left: ["needs", "next"], right: ["team"], spanAll: false },
  );
});

test("teamVisibleCount shows 6 with Needs you, 10 without, and all when expanded (C8.5)", () => {
  assert.equal(teamVisibleCount(0, true, false), 0);
  assert.equal(teamVisibleCount(-2, false, false), 0);
  assert.equal(teamVisibleCount(4, true, false), 4);
  assert.equal(teamVisibleCount(6, true, false), 6);
  assert.equal(teamVisibleCount(9, true, false), 6);
  assert.equal(teamVisibleCount(9, true, true), 9);
  assert.equal(teamVisibleCount(9, false, false), 9);
  assert.equal(teamVisibleCount(10, false, false), 10);
  assert.equal(teamVisibleCount(14, false, false), 10);
  assert.equal(teamVisibleCount(14, false, true), 14);
  // Short card (C12.4): 4 rows with Needs you, 10 when quiet, all when expanded.
  assert.equal(teamVisibleCount(9, true, false, 4), 4);
  assert.equal(teamVisibleCount(9, true, true, 4), 9);
  assert.equal(teamVisibleCount(9, false, false, 4), 9);
  assert.equal(teamVisibleCount(14, false, false, 4), 10);
});

test("homeLayoutFor maps ordinary mode and every iPhone Duo position to its C8/C12 layout", () => {
  // Ordinary mode (C8): 2 columns >= 960, 1 column below; rows, full card, command field in head.
  const desktopWide = homeLayoutFor("none", false, 1100);
  assert.equal(desktopWide.useNewHome, true);
  assert.equal(desktopWide.columns, 2);
  assert.equal(desktopWide.columnRatio, "58fr 42fr");
  assert.equal(desktopWide.requests, "rows");
  assert.equal(desktopWide.team, "card");
  assert.equal(desktopWide.teamRows, 6);
  assert.equal(desktopWide.commandField, "head");
  assert.equal(desktopWide.headSettings, false);
  assert.equal(desktopWide.teamStripAllBtn, false);
  assert.equal(desktopWide.showDemoCard, false);

  const desktopNarrow = homeLayoutFor("none", false, 959);
  assert.equal(desktopNarrow.columns, 1);
  assert.equal(desktopNarrow.columnRatio, null);
  assert.equal(desktopNarrow.requests, "rows");
  assert.equal(desktopNarrow.team, "card");

  // Ordinary phone (< 820 px): C12.3 layout (1 col, lead-stack + compact, team strip with "All N", Settings, demo card, no command field).
  const phoneLayout = homeLayoutFor("none", false, 393, true);
  assert.equal(phoneLayout.useNewHome, true);
  assert.equal(phoneLayout.columns, 1);
  assert.equal(phoneLayout.splitHalves, false);
  assert.equal(phoneLayout.columnRatio, null);
  assert.equal(phoneLayout.requests, "lead-compact");
  assert.equal(phoneLayout.leadButtons, "stack");
  assert.equal(phoneLayout.team, "strip");
  assert.equal(phoneLayout.teamRows, Number.POSITIVE_INFINITY);
  assert.equal(phoneLayout.quietTeamRows, Number.POSITIVE_INFINITY);
  assert.equal(phoneLayout.commandField, "none");
  assert.equal(phoneLayout.headForm, "stacked");
  assert.equal(phoneLayout.headSettings, true);
  assert.equal(phoneLayout.teamStripAllBtn, true);
  assert.equal(phoneLayout.showDemoCard, true);

  // Upright cover without owned column (Safari 382x618, Inner Split View 464x620): C12.3 + phone's "All N" and demo notice (C14.2).
  const coverSafari = homeLayoutFor("closed-portrait", false, 382);
  assert.equal(coverSafari.useNewHome, true);
  assert.equal(coverSafari.columns, 1);
  assert.equal(coverSafari.requests, "lead-compact");
  assert.equal(coverSafari.leadButtons, "stack");
  assert.equal(coverSafari.team, "strip");
  assert.equal(coverSafari.commandField, "none");
  assert.equal(coverSafari.headForm, "stacked");
  assert.equal(coverSafari.headSettings, true);
  assert.equal(coverSafari.teamStripAllBtn, true);
  assert.equal(coverSafari.showDemoCard, true);

  // Upright cover with owned column (466x678 installed / Safari full-bleed): 1 col, lead-stack + compact, team strip, no command field, no All N / demo.
  const coverUpright = homeLayoutFor("closed-portrait", true, 382);
  assert.equal(coverUpright.useNewHome, true);
  assert.equal(coverUpright.columns, 1);
  assert.equal(coverUpright.requests, "lead-compact");
  assert.equal(coverUpright.leadButtons, "stack");
  assert.equal(coverUpright.team, "strip");
  assert.equal(coverUpright.teamRows, Number.POSITIVE_INFINITY);
  assert.equal(coverUpright.commandField, "none");
  assert.equal(coverUpright.headForm, "stacked");
  assert.equal(coverUpright.headSettings, true);
  assert.equal(coverUpright.teamStripAllBtn, false);
  assert.equal(coverUpright.showDemoCard, false);

  // Cover sideways (678x466 rail owned & 594x406 Safari): 2 cols 54/46, lead-inline + compact, short card (4 rows), command field in inline head.
  for (const [owned, width] of [[true, 594], [false, 538]] as const) {
    const coverLand = homeLayoutFor("closed-landscape", owned, width);
    assert.equal(coverLand.useNewHome, true);
    assert.equal(coverLand.columns, 2);
    assert.equal(coverLand.columnRatio, "54fr 46fr");
    assert.equal(coverLand.requests, "lead-compact");
    assert.equal(coverLand.leadButtons, "inline");
    assert.equal(coverLand.team, "short-card");
    assert.equal(coverLand.teamRows, 4);
    assert.equal(coverLand.quietTeamRows, 10);
    assert.equal(coverLand.commandField, "head");
    assert.equal(coverLand.headForm, "inline");
    assert.equal(coverLand.headSettings, true);
  }

  // Open upright (669x867, canvas 605): 1 col, rows, full card, command field in head.
  const openVert = homeLayoutFor("open-vertical", false, 605);
  assert.equal(openVert.useNewHome, true);
  assert.equal(openVert.columns, 1);
  assert.equal(openVert.requests, "rows");
  assert.equal(openVert.team, "card");
  assert.equal(openVert.teamRows, 6);
  assert.equal(openVert.commandField, "head");
  assert.equal(openVert.headForm, "stacked");
  assert.equal(openVert.headSettings, false);

  // Open sideways (951x620): 2 cols 58/42 at >= 700, 1 col below (beside chat).
  const openHorizWide = homeLayoutFor("open-horizontal", false, 893);
  assert.equal(openHorizWide.useNewHome, true);
  assert.equal(openHorizWide.columns, 2);
  assert.equal(openHorizWide.columnRatio, "58fr 42fr");
  assert.equal(openHorizWide.requests, "rows");
  assert.equal(openHorizWide.team, "card");
  assert.equal(openHorizWide.commandField, "head");

  assert.equal(homeLayoutFor("open-horizontal", false, 700).columns, 2);
  const openHorizChat = homeLayoutFor("open-horizontal", false, 530);
  assert.equal(openHorizChat.columns, 1);
  assert.equal(openHorizChat.columnRatio, null);

  // Book (folded-book): 2 cols split across halves, command field in right half.
  const book = homeLayoutFor("folded-book", false, 406);
  assert.equal(book.useNewHome, true);
  assert.equal(book.columns, 2);
  assert.equal(book.splitHalves, true);
  assert.equal(book.requests, "rows");
  assert.equal(book.team, "card");
  assert.equal(book.teamRows, 6);
  assert.equal(book.commandField, "right-half");
  assert.equal(book.headForm, "stacked");
  assert.equal(book.headSettings, false);

  // Laptop (folded-l): 2 cols 54/46, lead-inline + compact, short card (4 rows), no command field, inline head.
  const laptop = homeLayoutFor("folded-l", false, 669);
  assert.equal(laptop.useNewHome, true);
  assert.equal(laptop.columns, 2);
  assert.equal(laptop.splitHalves, false);
  assert.equal(laptop.columnRatio, "54fr 46fr");
  assert.equal(laptop.requests, "lead-compact");
  assert.equal(laptop.leadButtons, "inline");
  assert.equal(laptop.team, "short-card");
  assert.equal(laptop.teamRows, 4);
  assert.equal(laptop.commandField, "none");
  assert.equal(laptop.headForm, "inline");
  assert.equal(laptop.headSettings, false);
});

test("resolveLeadAskKey, leadAfterAnswer, and sliceNeedsWithLead follow C12.3 lead stability rules", () => {
  const asks = [
    { key: "ask:a:t1:m1" },
    { key: "ask:b:t2:m2" },
    { key: "ask:c:t3:m3" },
    { key: "ask:d:t4:m4" },
    { key: "ask:e:t5:m5" },
  ];
  assert.equal(resolveLeadAskKey([], null), null);
  assert.equal(resolveLeadAskKey([], "ask:a:t1:m1"), null);

  // First request becomes lead when Home comes into view.
  const initial = resolveLeadAskKey(asks.slice(0, 3), null);
  assert.equal(initial, "ask:a:t1:m1");

  // A new first request arrives before the lead: the lead stays and the new one is a compact row.
  const withNewFirst = [{ key: "ask:new:t9:m9" }, ...asks.slice(0, 3)];
  assert.equal(resolveLeadAskKey(withNewFirst, initial), "ask:a:t1:m1");

  // Picking C via "Answer" makes C the lead.
  assert.equal(resolveLeadAskKey(asks.slice(0, 3), "ask:c:t3:m3"), "ask:c:t3:m3");

  // The lead is answered somewhere else (disappears): the first remaining request becomes the lead.
  assert.equal(resolveLeadAskKey([asks[1]!, asks[2]!], "ask:a:t1:m1"), "ask:b:t2:m2");
  assert.equal(resolveLeadAskKey([asks[0]!, asks[2]!], "ask:b:t2:m2"), "ask:a:t1:m1");

  // C picked while B's answer is in flight: when B finishes, C stays the lead.
  assert.equal(leadAfterAnswer("ask:c:t3:m3", "ask:b:t2:m2"), "ask:c:t3:m3");
  // When the current lead itself finishes, lead resets so the first remaining request takes over.
  assert.equal(leadAfterAnswer("ask:b:t2:m2", "ask:b:t2:m2"), null);

  // Home left and opened again, or cover column face tapped (`null`): first request is the lead.
  assert.equal(resolveLeadAskKey(withNewFirst, null), "ask:new:t9:m9");

  // Five requests with the lead pushed to the fifth place: it takes the fourth place when cut to four,
  // and expanding inserts restBeforeLead before the lead and restAfterLead after to restore list order at once.
  const cutFifth = sliceNeedsWithLead(asks, "ask:e:t5:m5", 4);
  assert.deepEqual(cutFifth.shown.map((a) => a.key), [
    "ask:a:t1:m1",
    "ask:b:t2:m2",
    "ask:c:t3:m3",
    "ask:e:t5:m5",
  ]);
  assert.deepEqual(cutFifth.rest.map((a) => a.key), ["ask:d:t4:m4"]);
  assert.deepEqual(cutFifth.restBeforeLead.map((a) => a.key), ["ask:d:t4:m4"]);
  assert.deepEqual(cutFifth.restAfterLead.map((a) => a.key), []);

  // Eight requests with the lead at index 4: expanding reproduces exact list order without moving lead on next tick.
  const eight = [...asks, { key: "ask:f:t6:m6" }, { key: "ask:g:t7:m7" }, { key: "ask:h:t8:m8" }];
  const cutEight = sliceNeedsWithLead(eight, "ask:e:t5:m5", 4);
  const expanded = [
    ...cutEight.shown.slice(0, -1),
    ...cutEight.restBeforeLead,
    cutEight.shown[cutEight.shown.length - 1]!,
    ...cutEight.restAfterLead,
  ];
  assert.deepEqual(expanded.map((a) => a.key), eight.map((a) => a.key));

  // Lead already among the first four keeps normal slicing order.
  const cutFirstFour = sliceNeedsWithLead(asks, "ask:b:t2:m2", 4);
  assert.deepEqual(cutFirstFour.shown.map((a) => a.key), [
    "ask:a:t1:m1",
    "ask:b:t2:m2",
    "ask:c:t3:m3",
    "ask:d:t4:m4",
  ]);
  assert.deepEqual(cutFirstFour.rest.map((a) => a.key), ["ask:e:t5:m5"]);
  assert.deepEqual(cutFirstFour.restBeforeLead.map((a) => a.key), []);
  assert.deepEqual(cutFirstFour.restAfterLead.map((a) => a.key), ["ask:e:t5:m5"]);
});

test("teamRowInfo follows C8.5 line precedence, state, shimmer and stale tag", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");

  // 1a. Open question beats waiting, failure, working, unread, space status and last_active
  assert.deepEqual(
    teamRowInfo(
      bot({
        open_asks: 1,
        ask_question: "Move mobile QA\ntwo days earlier?",
        state: "waiting",
        last_error: "boom",
        unread: 2,
        last_line: "Mobile QA date",
        last_active: "2026-12-01T11:00:00Z",
        space: { root: "Projects/Alpha/Space", entry: "Projects/Alpha/Space/index.html", status: "On track", stale: 2 },
      }),
      { activity: "Checking", now },
    ),
    {
      line: "Move mobile QA two days earlier?",
      shimmer: false,
      state: "needs",
      stateLabel: "Needs you",
      staleLabel: "2 cards to update",
    },
  );
  assert.deepEqual(
    teamRowInfo(bot({ open_asks: 1 }), { now }),
    { line: "Waiting for your answer", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );

  // 1b. Waiting for approval uses waitingTitle or last_line
  assert.deepEqual(
    teamRowInfo(
      bot({ state: "waiting", last_line: "Tax filing run", unread: 1 }),
      { waitingTitle: "Approve IRS draft", now },
    ),
    { line: "Waits for your OK: Approve IRS draft", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ state: "waiting", last_line: "Tax filing run" }), { now }),
    { line: "Waits for your OK: Tax filing run", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ state: "waiting" }), { now }),
    { line: "Waits for your OK", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );

  // 1c. Failed run uses failureTitle or last_line
  assert.deepEqual(
    teamRowInfo(
      bot({ last_error: "timed out", last_line: "Nightly sync", state: "working" }),
      { failureTitle: "Broken build", activity: "Retrying", now },
    ),
    { line: "A run failed: Broken build", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ last_error: "timed out", last_line: "Nightly sync" }), { now }),
    { line: "A run failed: Nightly sync", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ last_error: "timed out" }), { now }),
    { line: "A run failed", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );

  // 1d. Needs review
  assert.deepEqual(
    teamRowInfo(bot({ needs_review: true, last_active: "2026-12-01T10:00:00Z" }), { now }),
    { line: "Review its new definition", shimmer: false, state: "needs", stateLabel: "Needs you", staleLabel: "" },
  );

  // 2. Working shows live activity or "Working…" with shimmer
  assert.deepEqual(
    teamRowInfo(
      bot({ state: "working", unread: 1, last_line: "Old title", space: { root: "r", entry: "e", status: "Status" } }),
      { activity: "Reading Income summary revised.pdf", now },
    ),
    {
      line: "Reading Income summary revised.pdf",
      shimmer: true,
      state: "working",
      stateLabel: "Working",
      staleLabel: "",
    },
  );
  assert.deepEqual(
    teamRowInfo(bot({ state: "working" }), { now }),
    { line: "Working…", shimmer: true, state: "working", stateLabel: "Working", staleLabel: "" },
  );

  // 3. Unread reply shows replyTitle, then last_line, then count fallback
  assert.deepEqual(
    teamRowInfo(
      bot({ unread: 1, last_line: "Budget thread", space: { root: "r", entry: "e", status: "On budget" } }),
      { replyTitle: "November budget check", now },
    ),
    { line: "November budget check", shimmer: false, state: "replied", stateLabel: "Replied", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ unread: 1, last_line: "November is $5 over budget" }), { now }),
    { line: "November is $5 over budget", shimmer: false, state: "replied", stateLabel: "Replied", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ unread: 1 }), { now }),
    { line: "1 new reply", shimmer: false, state: "replied", stateLabel: "Replied", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ unread: 3 }), { now }),
    { line: "3 new replies", shimmer: false, state: "replied", stateLabel: "Replied", staleLabel: "" },
  );

  // 4. Space status line beats last_active; singular stale tag says "1 card to update"
  assert.deepEqual(
    teamRowInfo(
      bot({
        last_active: "2026-12-01T10:00:00Z",
        space: { root: "r", entry: "e", status: "On track for March 14", stale: 1 },
      }),
      { now },
    ),
    {
      line: "On track for March 14",
      shimmer: false,
      state: "",
      stateLabel: "",
      staleLabel: "1 card to update",
    },
  );

  // 5. Latest activity formats "Active <ago>" without doubling "ago"
  assert.deepEqual(
    teamRowInfo(bot({ last_active: "2026-12-01T10:00:00Z" }), { now }),
    { line: "Active 2 h ago", shimmer: false, state: "", stateLabel: "", staleLabel: "" },
  );
  assert.deepEqual(
    teamRowInfo(bot({ last_active: "2026-12-01T11:59:45Z" }), { now }),
    { line: "Active just now", shimmer: false, state: "", stateLabel: "", staleLabel: "" },
  );

  // 6. None of them: empty line, no state
  assert.deepEqual(
    teamRowInfo(bot(), { now }),
    { line: "", shimmer: false, state: "", stateLabel: "", staleLabel: "" },
  );
});

class FakeHoldClock implements HoldClock {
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

test("RedrawHold holds until click, 350 ms after lift without click, or 1 s at most (C8.9 rule 2)", () => {
  const clock = new FakeHoldClock();
  let onHome = true;
  let pageFlushes = 0;
  let rightFlushes = 0;
  const hold = new RedrawHold({ maxHoldMs: 1000, postReleaseMs: 350, isActive: () => onHome, clock });

  // Not held: redraws run immediately.
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), false);
  assert.equal(pageFlushes, 0);

  // Held without any release event: coalesces per key and flushes each root once at 1000 ms.
  hold.hold();
  assert.equal(hold.isHeld(), true);
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  assert.equal(hold.defer(() => { rightFlushes++; }, "book-right"), true);
  clock.advance(999);
  assert.equal(hold.isHeld(), true);
  assert.equal(pageFlushes, 0);
  assert.equal(rightFlushes, 0);

  clock.advance(1);
  assert.equal(hold.isHeld(), false);
  assert.equal(pageFlushes, 1);
  assert.equal(rightFlushes, 1);
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), false);

  // Lift at 200 ms with no click: waits 350 ms after lift (550 ms total), not setTimeout(0).
  hold.hold();
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  clock.advance(200);
  hold.releaseSoon();
  clock.advance(0);
  assert.equal(hold.isHeld(), true);
  assert.equal(pageFlushes, 1);
  clock.advance(349);
  assert.equal(hold.isHeld(), true);
  assert.equal(pageFlushes, 1);
  clock.advance(1);
  assert.equal(hold.isHeld(), false);
  assert.equal(pageFlushes, 2);
  clock.advance(2000);
  assert.equal(pageFlushes, 2);

  // Lift at 800 ms with no click: 1 s ceiling from press start wins over 800 + 350 = 1150 ms.
  hold.hold();
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  clock.advance(800);
  hold.releaseSoon();
  clock.advance(199);
  assert.equal(hold.isHeld(), true);
  assert.equal(pageFlushes, 2);
  clock.advance(1);
  assert.equal(hold.isHeld(), false);
  assert.equal(pageFlushes, 3);
  clock.advance(2000);
  assert.equal(pageFlushes, 3);

  // Lift at 300 ms, then click delivered at 350 ms: click's own handlers run first, flush runs on next turn.
  hold.hold();
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  clock.advance(300);
  hold.releaseSoon();
  clock.advance(50);
  hold.releaseAfterClick();
  assert.equal(hold.isHeld(), true);
  assert.equal(pageFlushes, 3);
  clock.advance(0);
  assert.equal(hold.isHeld(), false);
  assert.equal(pageFlushes, 4);
  clock.advance(2000);
  assert.equal(pageFlushes, 4);

  // Immediate release (contextmenu / non-scroll pointercancel) flushes at once and cancels timers.
  hold.hold();
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  hold.releaseNow();
  assert.equal(hold.isHeld(), false);
  assert.equal(pageFlushes, 5);
  clock.advance(2000);
  assert.equal(pageFlushes, 5);

  // Leaving Home before the hold ends suppresses deferred redraws completely.
  hold.hold();
  assert.equal(hold.defer(() => { pageFlushes++; }, "page"), true);
  onHome = false;
  clock.advance(1000);
  assert.equal(hold.isHeld(), false);
  assert.equal(pageFlushes, 5);
});

test("RedrawHold applies pane work after the thread is replaced (C15.3)", () => {
  const clock = new FakeHoldClock();
  let threadPresent = true;
  let panePresent = true;
  const flushed: string[] = [];
  const hold = new RedrawHold({ isActive: () => threadPresent, clock });
  hold.hold();
  hold.defer(() => flushed.push("old viewport"), "viewport", () => panePresent);
  hold.defer(() => flushed.push("viewport"), "viewport", () => panePresent);
  hold.defer(() => flushed.push("thread"), "thread");
  threadPresent = false;
  hold.releaseAfterClick();
  assert.equal(flushed.length, 0);
  clock.advance(0);
  assert.deepEqual(flushed, ["viewport"]);

  hold.hold();
  hold.defer(() => flushed.push("detached pane"), "viewport", () => panePresent);
  panePresent = false;
  hold.releaseNow();
  assert.deepEqual(flushed, ["viewport"]);
});

test("RedrawHold holds a touch scroll past 1 s until finger lift and scroll rest, at most 10 s (C8.9 rule 2)", () => {
  const clock = new FakeHoldClock();
  let flushes = 0;

  // Browser with scrollend support: waits until lift + scrollend, surviving past 1 s.
  const withScrollEnd = new RedrawHold({
    maxHoldMs: 1000,
    maxScrollHoldMs: 10_000,
    postReleaseMs: 350,
    scrollRestMs: 150,
    hasScrollEnd: true,
    isActive: () => true,
    clock,
  });

  // Resting finger (no scroll): still flushes at 1 s.
  withScrollEnd.hold();
  withScrollEnd.defer(() => { flushes++; }, "page");
  clock.advance(1000);
  assert.equal(flushes, 1);

  // Touch scroll for 3 s, request arrives at 1.5 s: held until lift and scrollend.
  withScrollEnd.hold();
  clock.advance(100);
  withScrollEnd.holdScroll();
  withScrollEnd.onScroll();
  clock.advance(1400);
  assert.equal(withScrollEnd.defer(() => { flushes++; }, "page"), true);
  clock.advance(1500);
  assert.equal(withScrollEnd.isHeld(), true);
  assert.equal(flushes, 1);
  // scrollend while finger is still down does not flush.
  withScrollEnd.onScrollEnd();
  assert.equal(withScrollEnd.isHeld(), true);
  assert.equal(flushes, 1);
  withScrollEnd.onScroll();
  // Finger lifts: still held during momentum until scrollend arrives.
  withScrollEnd.releaseAfterScroll();
  assert.equal(withScrollEnd.isHeld(), true);
  assert.equal(withScrollEnd.isScrollSettling(), true);
  clock.advance(300);
  assert.equal(flushes, 1);
  withScrollEnd.onScrollEnd();
  assert.equal(withScrollEnd.isHeld(), false);
  assert.equal(flushes, 2);

  // Clamped drag (pointercancel with zero scroll events): settles in 150 ms after lift instead of waiting 10 s.
  withScrollEnd.hold();
  withScrollEnd.holdScroll();
  withScrollEnd.defer(() => { flushes++; }, "page");
  clock.advance(1500);
  assert.equal(flushes, 2);
  withScrollEnd.releaseAfterScroll();
  clock.advance(149);
  assert.equal(flushes, 2);
  clock.advance(1);
  assert.equal(withScrollEnd.isHeld(), false);
  assert.equal(flushes, 3);

  // Hard ceiling of 10 s bounds a scroll that never ends.
  withScrollEnd.hold();
  withScrollEnd.holdScroll();
  withScrollEnd.onScroll();
  withScrollEnd.defer(() => { flushes++; }, "page");
  clock.advance(9999);
  assert.equal(withScrollEnd.isHeld(), true);
  assert.equal(flushes, 3);
  clock.advance(1);
  assert.equal(withScrollEnd.isHeld(), false);
  assert.equal(flushes, 4);

  // Browser without scrollend: waits 150 ms without a scroll event after finger lifts.
  const withoutScrollEnd = new RedrawHold({
    maxHoldMs: 1000,
    maxScrollHoldMs: 10_000,
    postReleaseMs: 350,
    scrollRestMs: 150,
    hasScrollEnd: false,
    isActive: () => true,
    clock,
  });
  let fallbackFlushes = 0;
  withoutScrollEnd.hold();
  withoutScrollEnd.holdScroll();
  withoutScrollEnd.onScroll();
  clock.advance(1500);
  assert.equal(withoutScrollEnd.defer(() => { fallbackFlushes++; }, "page"), true);
  clock.advance(1500);
  assert.equal(fallbackFlushes, 0);
  withoutScrollEnd.releaseAfterScroll();
  clock.advance(100);
  withoutScrollEnd.onScroll(); // momentum scroll resets 150 ms quiet window
  clock.advance(149);
  assert.equal(fallbackFlushes, 0);
  clock.advance(1);
  assert.equal(withoutScrollEnd.isHeld(), false);
  assert.equal(fallbackFlushes, 1);
});

test("a cancelled answer cannot dispatch after returning to its button (contract #18)", () => {
  const guard = new ChoicePressGuard<object>({ clock: new FakeHoldClock() });
  const button = {};
  const click = {};
  guard.onPointerDown(button, 90);
  guard.cancelPress();
  guard.onPointerUp();
  guard.onClickCapture(click);
  assert.deepEqual(guard.checkClick(click, button), { allowed: false, startedAt: 90 });
  guard.onPointerDown(button, 100);
  guard.cancelPress();
  guard.onKeyDown();
  const keyboard = {};
  guard.onClickCapture(keyboard);
  assert.deepEqual(guard.checkClick(keyboard, button), { allowed: true, startedAt: null });
});

test("ChoicePressGuard sends only for the button pressed at pointerdown, never another or non-button (C8.9 rule 1)", () => {
  const clock = new FakeHoldClock();
  const guard = new ChoicePressGuard<{ id: string }>({ clearAfterLiftMs: 1500, clock });
  const btnA = { id: "A" };
  const btnB = { id: "B" };

  // Normal press and click on the same button element -> allowed.
  guard.onPointerDown(btnA, 100);
  guard.onPointerUp();
  const clickSame = {};
  guard.onClickCapture(clickSame, true);
  assert.deepEqual(guard.checkClick(clickSame, btnA), { allowed: true, startedAt: 100 });

  // Press on btnA, redraw replaces it with btnB, click lands on btnB -> blocked.
  guard.onPointerDown(btnA, 200);
  clock.advance(1200);
  guard.onPointerUp();
  const clickOther = {};
  guard.onClickCapture(clickOther, true);
  assert.deepEqual(guard.checkClick(clickOther, btnB), { allowed: false, startedAt: 200 });

  // Press outside any choice button (null), redraw moves btnB under finger -> blocked.
  guard.onPointerDown(null, 300);
  guard.onPointerUp();
  const clickNonBtn = {};
  guard.onClickCapture(clickNonBtn, true);
  assert.deepEqual(guard.checkClick(clickNonBtn, btnB), { allowed: false, startedAt: 300 });

  // Click with no press before it (keyboard, screen reader, programmatic) -> allowed.
  const clickKeyboard = {};
  guard.onClickCapture(clickKeyboard, true);
  assert.deepEqual(guard.checkClick(clickKeyboard, btnB), { allowed: true, startedAt: null });

  // Aborted touch press (no click) followed by keyboard Enter -> onKeyDown clears lifted press so keyboard sends.
  guard.onPointerDown(btnA, 400);
  guard.onPointerUp();
  guard.onKeyDown();
  const clickAfterKey = {};
  guard.onClickCapture(clickAfterKey, true);
  assert.deepEqual(guard.checkClick(clickAfterKey, btnB), { allowed: true, startedAt: null });

  // Aborted touch press (no click) expires cleanly after clearAfterLiftMs so a screen reader click sends.
  guard.onPointerDown(btnA, 500);
  guard.onPointerUp();
  clock.advance(1500);
  const clickAfterExpiry = {};
  guard.onClickCapture(clickAfterExpiry, true);
  assert.deepEqual(guard.checkClick(clickAfterExpiry, btnB), { allowed: true, startedAt: null });

  // Programmatic untrusted click while a real finger is still down does not consume the live press.
  guard.onPointerDown(btnA, 600);
  const progClick = {};
  guard.onClickCapture(progClick, false);
  assert.deepEqual(guard.checkClick(progClick, btnB), { allowed: true, startedAt: null });
  guard.onPointerUp();
  const realClick = {};
  guard.onClickCapture(realClick, true);
  assert.deepEqual(guard.checkClick(realClick, btnB), { allowed: false, startedAt: 600 });
});

test("didChoiceButtonsMove detects moved or newly placed choice buttons and ignores first draw or steady boxes (C8.9 rule 3)", () => {
  const a0: ChoiceButtonBox = { key: "home:req:ask:a:t1:m1:ans:0", left: 20, top: 200, width: 140, height: 48 };
  const a1: ChoiceButtonBox = { key: "home:req:ask:a:t1:m1:ans:1", left: 20, top: 256, width: 140, height: 48 };
  const b0: ChoiceButtonBox = { key: "home:req:ask:b:t2:m2:ans:0", left: 20, top: 200, width: 140, height: 48 };

  // First draw of Home starts no rest.
  assert.equal(didChoiceButtonsMove(null, [a0, a1]), false);
  assert.equal(didChoiceButtonsMove(null, []), false);

  // Quiet Home -> first request arrives -> choice buttons appeared where none were before.
  assert.equal(didChoiceButtonsMove([], [a0, a1]), true);

  // Unchanged boxes (and within subpixel tolerance) start no rest.
  assert.equal(didChoiceButtonsMove([a0, a1], [a0, a1]), false);
  assert.equal(didChoiceButtonsMove([a0, a1], [{ ...a0, top: 201.5 }, { ...a1, left: 21 }]), false);

  // All requests gone -> no choice button placed.
  assert.equal(didChoiceButtonsMove([a0, a1], []), false);

  // Another request below disappears while upper request stays put -> no rest.
  const c0: ChoiceButtonBox = { key: "home:req:ask:c:t3:m3:ans:0", left: 20, top: 360, width: 140, height: 48 };
  assert.equal(didChoiceButtonsMove([a0, a1, c0], [a0, a1]), false);

  // New request arrives above and shifts existing choice buttons down -> rest.
  assert.equal(didChoiceButtonsMove([a0, a1], [{ ...a0, top: 280 }, { ...a1, top: 336 }]), true);

  // Lead switched by "Answer" or previous request answered -> new choice key takes the box -> rest.
  assert.equal(didChoiceButtonsMove([a0, a1], [b0]), true);

  // Box resized significantly -> rest.
  assert.equal(didChoiceButtonsMove([a0], [{ ...a0, height: 72 }]), true);

  // Entry fade-in transform offset is parsed accurately so `.enter` animation does not trigger a false rest.
  assert.deepEqual(parseTransformOffset("none"), { x: 0, y: 0 });
  assert.deepEqual(parseTransformOffset("matrix(1, 0, 0, 1, 0, 4)"), { x: 0, y: 4 });
  assert.deepEqual(parseTransformOffset("matrix(1, 0, 0, 1, -2.5, 3.25)"), { x: -2.5, y: 3.25 });
  assert.deepEqual(parseTransformOffset("matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1.5, 4, 0, 1)"), { x: 1.5, y: 4 });
});

test("AskFlightTracker ends Sending… when the request leaves the list or 5 s after the answer came, and immediately on failure (C8.9 rule 6)", () => {
  const clock = new FakeHoldClock();
  const expired: string[] = [];
  const tracker = new AskFlightTracker({
    settleMs: 5000,
    onExpire: (key) => expired.push(key),
    clock,
  });

  // 1. Slow POST (> 5 s) stays busy until answered; once answered and still listed, ends at 5 s.
  tracker.start("k1", 0);
  assert.equal(tracker.get("k1"), 0);
  clock.advance(8000);
  assert.equal(tracker.has("k1"), true);
  assert.deepEqual(expired, []);
  tracker.markSent("k1");
  // Next update still lists k1 -> stays busy.
  tracker.syncPresent(new Set(["k1", "k2"]));
  assert.equal(tracker.has("k1"), true);
  clock.advance(4999);
  assert.equal(tracker.has("k1"), true);
  assert.deepEqual(expired, []);
  clock.advance(1);
  assert.equal(tracker.has("k1"), false);
  assert.deepEqual(expired, ["k1"]);

  // 2. Send succeeds and the request leaves the list before 5 s -> ends immediately without firing onExpire.
  tracker.start("k2", 1);
  tracker.markSent("k2");
  tracker.syncPresent(new Set(["k2"]));
  assert.equal(tracker.has("k2"), true);
  clock.advance(1000);
  tracker.syncPresent(new Set());
  assert.equal(tracker.has("k2"), false);
  clock.advance(5000);
  assert.deepEqual(expired, ["k1"]);

  // 3. Failed send calls cancel -> clears at once and fires no expiry.
  tracker.start("k3", 0);
  tracker.cancel("k3");
  assert.equal(tracker.has("k3"), false);
  clock.advance(10_000);
  assert.deepEqual(expired, ["k1"]);
});
