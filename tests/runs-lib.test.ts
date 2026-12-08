/** Pure client helpers for run lines, steps, and usage displays (R1, ADR 0023). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  barPercent, dayBarSeries, formatBarStripSummary, formatDayTooltip, formatDuration,
  formatRunLine, formatRunOrigin, formatRunsCount, formatRunStatus, formatTokenBreakdown, formatTokens,
  stepDuration, stepIconName, stepIsLinkable, treeHasFile,
} from "../web/lib/runs.ts";
import type { DayUsage, TreeNode } from "../web/types.ts";

test("formatTokens formats short honest numbers and reports unavailable tokens honestly", () => {
  assert.equal(formatTokens(420, "reported"), "420 tokens");
  assert.equal(formatTokens(1500, "reported"), "1.5k tokens");
  assert.equal(formatTokens(31_200, "reported"), "31k tokens");
  assert.equal(formatTokens(1_240_000, "reported"), "1.2M tokens");
  assert.equal(formatTokens(null, "unavailable"), "tokens not reported");
  assert.equal(formatTokens(0, "unavailable"), "tokens not reported");
  assert.equal(formatTokens(undefined), "tokens not reported");
});

test("formatDuration formats short durations cleanly without 60 s rounding glitch", () => {
  assert.equal(formatDuration(250), "<1 s");
  assert.equal(formatDuration(48_000), "48 s");
  assert.equal(formatDuration(59_600), "1 min");
  assert.equal(formatDuration(180_000), "3 min");
  assert.equal(formatDuration(5_400_000), "1.5 h");
  assert.equal(formatDuration(null), "");
});

test("formatRunLine builds quiet reply summary with or without tokens and flags failures", () => {
  assert.equal(
    formatRunLine({ run_id: "r1", status: "completed", duration_ms: 48_000, tokens: 31_200, usage_status: "reported", steps: 7 }),
    "7 steps · 48 s · 31k tokens",
  );
  assert.equal(
    formatRunLine({ run_id: "r2", status: "completed", duration_ms: 48_000, tokens: null, usage_status: "unavailable", steps: 7 }),
    "7 steps · 48 s",
  );
  assert.equal(
    formatRunLine({ run_id: "r3", status: "failed", duration_ms: 12_000, tokens: null, usage_status: "unavailable", steps: 1 }),
    "Failed · 1 step · 12 s",
  );
  assert.equal(
    formatRunLine({ run_id: "r4", status: "interrupted", duration_ms: 5_000, tokens: 1200, usage_status: "partial", steps: 2 }),
    "Stopped · 2 steps · 5 s · 1.2k tokens or more",
  );
});

test("stepIconName, stepDuration, origin/status labels, and treeHasFile handle all cases", () => {
  assert.equal(stepIconName("file_change"), "edit");
  assert.equal(stepIconName("command_execution"), "terminal");
  assert.equal(stepIconName("dynamic_tool", "Read"), "file");
  assert.equal(stepIconName("dynamic_tool", "Edit"), "edit");
  assert.equal(stepIconName("dynamic_tool", "Grep"), "search");
  assert.equal(stepIconName("web_search"), "globe");
  assert.equal(stepIconName("error"), "alert");
  assert.equal(stepIconName("future_widget"), "layers");

  assert.equal(
    stepDuration({ started_at: "2026-11-06T10:00:00.000Z", completed_at: "2026-11-06T10:00:04.200Z" }),
    "4 s",
  );
  assert.equal(formatRunOrigin("trigger"), "Trigger");
  assert.equal(formatRunOrigin("handoff"), "Handoff");
  assert.equal(formatRunOrigin("chat"), "You");
  assert.equal(formatRunStatus("completed"), "Done");
  assert.equal(formatRunStatus("failed"), "Failed");
  assert.equal(formatRunsCount(1), "1 run");
  assert.equal(formatRunsCount(3), "3 runs");

  const tree: TreeNode = {
    name: "",
    path: "",
    type: "dir",
    children: [
      { name: "Welcome.md", path: "Welcome.md", type: "file", kind: "page" },
      {
        name: "Areas",
        path: "Areas",
        type: "dir",
        children: [
          { name: "Budget.md", path: "Areas/Budget.md", type: "file", kind: "page" },
        ],
      },
    ],
  };
  assert.equal(treeHasFile(tree, "Welcome.md"), true);
  assert.equal(treeHasFile(tree, "Areas/Budget.md"), true);
  assert.equal(treeHasFile(tree, "Areas"), false);
  assert.equal(treeHasFile(tree, "secrets.conf"), false);
  assert.equal(treeHasFile(tree, ".peers/agents/a.memory.md"), false);
  assert.equal(treeHasFile(tree, "../outside.md"), false);
  assert.equal(stepIsLinkable(tree, { target_path: "Welcome.md", in_vault: true }), true);
  assert.equal(stepIsLinkable(tree, { target_path: "Welcome.md", in_vault: false }), false);
  assert.equal(stepIsLinkable(tree, { target_path: "Welcome.md", in_vault: null }), true);
});

test("dayBarSeries scales by tokens when reported, falls back to runs otherwise, and formats day tooltips", () => {
  const days: DayUsage[] = [
    { date: "2026-11-05", runs: 0, duration_ms: 0, tokens: 0, usage_status: "none" },
    { date: "2026-11-06", runs: 2, duration_ms: 30_000, tokens: 12_000, usage_status: "reported" },
  ];
  const s1 = dayBarSeries(days);
  assert.equal(s1.metric, "tokens");
  assert.equal(s1.max, 12_000);
  assert.equal(barPercent(0, s1.max), 0);
  assert.equal(barPercent(100, s1.max), 10);
  assert.equal(barPercent(12_000, s1.max), 100);
  assert.equal(formatDayTooltip(days[0]!), "2026-11-05 · no runs");
  assert.equal(formatDayTooltip(days[1]!), "2026-11-06 · 2 runs · 30 s · 12k tokens");

  const noTok: DayUsage[] = [
    { date: "2026-11-06", runs: 3, duration_ms: 40_000, tokens: null, usage_status: "unavailable" },
  ];
  const s2 = dayBarSeries(noTok);
  assert.equal(s2.metric, "runs");
  assert.equal(s2.max, 3);
  assert.equal(formatDayTooltip(noTok[0]!), "2026-11-06 · 3 runs · 40 s · tokens not reported");
});

test("fix 10: partial token figures say 'or more', no-token days draw as active bars, and strip has one reader summary", () => {
  // Partial token figure reads "31k tokens or more".
  assert.equal(formatTokens(31_200, "partial"), "31k tokens or more");
  assert.equal(
    formatRunLine({ run_id: "r-part", status: "completed", duration_ms: 48_000, tokens: 31_200, usage_status: "partial", steps: 7 }),
    "7 steps · 48 s · 31k tokens or more",
  );

  // Mixed days: empty day, reported day, partial day, and day with runs but no reported tokens.
  const mixed: DayUsage[] = [
    { date: "2026-11-03", runs: 0, duration_ms: 0, tokens: 0, usage_status: "none" },
    { date: "2026-11-04", runs: 3, duration_ms: 30_000, tokens: null, usage_status: "unavailable" },
    { date: "2026-11-05", runs: 2, duration_ms: 48_000, tokens: 31_200, usage_status: "partial" },
    { date: "2026-11-06", runs: 1, duration_ms: 15_000, tokens: 62_000, usage_status: "reported" },
  ];
  const series = dayBarSeries(mixed);
  assert.equal(series.metric, "tokens");
  assert.equal(series.max, 62_000);
  assert.equal(series.bars[0]!.state, "empty");
  assert.equal(series.bars[0]!.percent, 0);
  assert.equal(series.bars[1]!.state, "unreported");
  assert.ok(series.bars[1]!.percent > 0, "day with runs but no tokens draws with non-zero height");
  assert.equal(series.bars[2]!.state, "reported");
  assert.ok(series.bars[2]!.percent > 0);
  assert.equal(series.bars[3]!.state, "reported");
  assert.equal(series.bars[3]!.percent, 100);

  // Accessible 30-day strip summary lists only days with runs and their figures.
  assert.equal(
    formatBarStripSummary(mixed),
    "Last 30 days: 2026-11-04: 3 runs, 30 s, tokens not reported; 2026-11-05: 2 runs, 48 s, 31k tokens or more; 2026-11-06: 1 run, 15 s, 62k tokens.",
  );
  assert.equal(
    formatBarStripSummary([{ date: "2026-11-03", runs: 0, duration_ms: 0, tokens: 0, usage_status: "none" }]),
    "No runs in the last 30 days.",
  );
});

test("formatTokenBreakdown separates cached reads, cache writes, fresh input, output, and reasoning", () => {
  assert.equal(
    formatTokenBreakdown({
      usage_status: "reported",
      input_tokens: 106_979,
      output_tokens: 379,
      cached_input_tokens: 80_683,
      cache_creation_tokens: 26_292,
      reasoning_tokens: null,
    }),
    "81k cached · 26k cache write · 4 new in · 379 out",
  );
  assert.equal(
    formatTokenBreakdown({
      usage_status: "reported",
      input_tokens: 12_500,
      output_tokens: 820,
      cached_input_tokens: 12_000,
      cache_creation_tokens: 0,
      reasoning_tokens: 310,
    }),
    "12k cached · 500 new in · 820 out (310 thinking)",
  );
  assert.equal(
    formatTokenBreakdown({
      usage_status: "reported",
      input_tokens: 1_200,
      output_tokens: 420,
      cached_input_tokens: null,
      cache_creation_tokens: null,
      reasoning_tokens: null,
    }),
    "1.2k in · 420 out",
  );
  assert.equal(
    formatTokenBreakdown({
      usage_status: "partial",
      input_tokens: 5_000,
      output_tokens: 200,
      cached_input_tokens: 4_000,
      cache_creation_tokens: 0,
      reasoning_tokens: null,
    }),
    "4k cached · 1k new in · 200 out (partial)",
  );
  assert.equal(
    formatTokenBreakdown({
      usage_status: "unavailable",
      input_tokens: 1000,
      output_tokens: 200,
      cached_input_tokens: 500,
      cache_creation_tokens: 0,
      reasoning_tokens: null,
    }),
    null,
  );
});
