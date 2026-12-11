/**
 * Pure formatting and layout helpers for agent runs and usage views (R1, ADR 0023).
 * No DOM dependencies so unit tests can import directly under Node.
 */
import type { BucketUsageStatus, DayUsage, RunMessageSummary, RunRecord, RunStep, RunUsageStatus, TreeNode } from "../types.ts";

export const EMPTY_RUNS_COPY = "No runs recorded yet. Peers records them from now on.";

function formatShortCount(n: number): string {
  const v = Math.max(0, n);
  if (v < 1000) return String(Math.round(v));
  if (v < 10_000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (v < 999_500) return `${Math.round(v / 1000)}k`;
  return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function formatTokens(
  tokens: number | null | undefined,
  usageStatus?: RunUsageStatus | BucketUsageStatus,
): string {
  if (usageStatus === "unavailable" || tokens === null || tokens === undefined || !Number.isFinite(tokens)) {
    return "tokens not reported";
  }
  const base = `${formatShortCount(tokens)} tokens`;
  return usageStatus === "partial" ? `${base} or more` : base;
}

/**
 * Concise cached / uncached / output breakdown shown inside an expanded run trail:
 * e.g. "81k cached · 26k cache write · 4 new in · 379 out" or "1.2k in · 420 out".
 */
export function formatTokenBreakdown(
  run: Pick<
    RunRecord,
    "usage_status" | "input_tokens" | "output_tokens" | "cached_input_tokens" | "cache_creation_tokens" | "reasoning_tokens"
  >,
): string | null {
  if (run.usage_status === "unavailable") return null;
  const input = typeof run.input_tokens === "number" && Number.isFinite(run.input_tokens) && run.input_tokens >= 0
    ? Math.round(run.input_tokens)
    : null;
  const output = typeof run.output_tokens === "number" && Number.isFinite(run.output_tokens) && run.output_tokens >= 0
    ? Math.round(run.output_tokens)
    : null;
  if (input === null || output === null) return null;
  const cached = typeof run.cached_input_tokens === "number" && Number.isFinite(run.cached_input_tokens) && run.cached_input_tokens > 0
    ? Math.round(run.cached_input_tokens)
    : 0;
  const cacheWrite = typeof run.cache_creation_tokens === "number" && Number.isFinite(run.cache_creation_tokens) && run.cache_creation_tokens > 0
    ? Math.round(run.cache_creation_tokens)
    : 0;
  const reasoning = typeof run.reasoning_tokens === "number" && Number.isFinite(run.reasoning_tokens) && run.reasoning_tokens > 0
    ? Math.round(run.reasoning_tokens)
    : 0;

  const parts: string[] = [];
  if (cached > 0 || cacheWrite > 0) {
    if (cached > 0) parts.push(`${formatShortCount(cached)} cached`);
    if (cacheWrite > 0) parts.push(`${formatShortCount(cacheWrite)} cache write`);
    const freshInput = Math.max(0, input - cached - cacheWrite);
    if (freshInput > 0) parts.push(`${formatShortCount(freshInput)} new in`);
  } else {
    parts.push(`${formatShortCount(input)} in`);
  }
  const outLabel = reasoning > 0
    ? `${formatShortCount(output)} out (${formatShortCount(reasoning)} thinking)`
    : `${formatShortCount(output)} out`;
  parts.push(outLabel);
  const line = parts.join(" · ");
  return run.usage_status === "partial" ? `${line} (partial)` : line;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "<1 s";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs} s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min`;
  const hours = ms / 3_600_000;
  return `${hours.toFixed(1).replace(/\.0$/, "")} h`;
}

export function formatRunsCount(n: number): string {
  return `${n} ${n === 1 ? "run" : "runs"}`;
}

export function formatRunOrigin(origin: string): string {
  return origin === "trigger" ? "Trigger" : origin === "handoff" ? "Handoff" : "You";
}

export function formatRunStatus(status: string): string {
  const s = status.toLowerCase();
  if (s === "completed") return "Done";
  if (s === "failed") return "Failed";
  if (s === "interrupted") return "Stopped";
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Done";
}

/**
 * Quiet summary line shown under an agent's finished reply:
 * "7 steps · 48 s · 31k tokens", or "7 steps · 48 s" when tokens are not reported.
 */
export function formatRunLine(run: RunMessageSummary): string {
  const parts: string[] = [];
  if (run.status === "failed") parts.push("Failed");
  else if (run.status === "interrupted") parts.push("Stopped");

  if (run.steps > 0) {
    parts.push(`${run.steps} ${run.steps === 1 ? "step" : "steps"}`);
  }
  const dur = formatDuration(run.duration_ms);
  if (dur) parts.push(dur);

  if (run.usage_status !== "unavailable" && run.tokens !== null && run.tokens !== undefined) {
    parts.push(formatTokens(run.tokens, run.usage_status));
  }

  if (parts.length === 0) return "Run details";
  return parts.join(" · ");
}

export function stepDuration(step: Pick<RunStep, "started_at" | "completed_at">): string {
  if (!step.started_at || !step.completed_at) return "";
  const a = Date.parse(step.started_at);
  const b = Date.parse(step.completed_at);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return "";
  return formatDuration(b - a);
}

const READ_TOOLS = new Set(["read", "read_file", "view_file", "readfile", "cat", "get_file"]);
const EDIT_TOOLS = new Set(["edit", "edit_file", "multiedit", "write", "write_file", "notebookedit", "patch", "apply_patch"]);
const SEARCH_TOOLS = new Set(["glob", "grep", "grep_search", "find_by_name", "file_search", "find", "ripgrep", "rg", "ls", "list_dir", "list_files", "listdir"]);
const WEB_TOOLS = new Set(["websearch", "web_search", "search_web", "webfetch", "web_fetch", "fetch_url", "read_url_content"]);
const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "exec", "terminal"]);

export function stepIconName(kind: string, toolName?: string | null): string {
  const k = kind.toLowerCase();
  if (k === "file_change") return "edit";
  if (k === "command_execution") return "terminal";
  if (k === "file_search") return "search";
  if (k === "web_search") return "globe";
  if (k === "approval_request" || k === "user_input_request") return "comment";
  if (k === "subagent") return "bot";
  if (k === "error") return "alert";
  if (k === "dynamic_tool") {
    const t = (toolName ?? "").toLowerCase();
    if (READ_TOOLS.has(t)) return "file";
    if (EDIT_TOOLS.has(t)) return "edit";
    if (SEARCH_TOOLS.has(t)) return "search";
    if (WEB_TOOLS.has(t)) return "globe";
    if (SHELL_TOOLS.has(t)) return "terminal";
    return "zap";
  }
  return "layers";
}

/** Whether `targetPath` names an actual file in the current vault tree. */
export function treeHasFile(tree: TreeNode | null, targetPath: string | null | undefined): boolean {
  if (!tree || !targetPath) return false;
  if (targetPath.startsWith("/") || targetPath.includes("..") || targetPath.split("/").some((seg) => seg.startsWith("."))) {
    return false;
  }
  const walk = (node: TreeNode): boolean => {
    if (node.type === "file") return node.path === targetPath;
    for (const child of node.children ?? []) {
      if (child.path === targetPath && child.type === "file") return true;
      if (child.type === "dir" && targetPath.startsWith(`${child.path}/`)) {
        return walk(child);
      }
    }
    return false;
  };
  return walk(tree);
}

/** Whether a step's path may open as a vault page link (never for paths outside the vault). */
export function stepIsLinkable(
  tree: TreeNode | null,
  step: Pick<RunStep, "target_path" | "in_vault">,
): boolean {
  if (step.in_vault === false) return false;
  return treeHasFile(tree, step.target_path);
}

export type DayBarVisual = {
  percent: number;
  state: "empty" | "reported" | "unreported";
};

/** Pick metric values (tokens if any day reported them, otherwise runs) and bar states for the 30-day strip. */
export function dayBarSeries(days: readonly DayUsage[]): {
  metric: "tokens" | "runs";
  max: number;
  values: number[];
  bars: DayBarVisual[];
} {
  const hasTokens = days.some((d) => d.runs > 0 && d.usage_status !== "unavailable" && (d.tokens ?? 0) > 0);
  const metric = hasTokens ? "tokens" : "runs";
  const values = days.map((d) => (metric === "tokens" ? (d.usage_status !== "unavailable" ? (d.tokens ?? 0) : 0) : d.runs));
  const max = values.reduce((m, v) => (v > m ? v : m), 0);
  const bars: DayBarVisual[] = days.map((d, idx) => {
    if (d.runs <= 0) return { percent: 0, state: "empty" };
    const v = values[idx] ?? 0;
    if (v > 0 && max > 0) return { percent: barPercent(v, max), state: "reported" };
    // A day with runs whose tokens were not reported still draws as a day with runs.
    return { percent: 20, state: "unreported" };
  });
  return { metric, max, values, bars };
}

export function barPercent(value: number, max: number): number {
  if (value <= 0 || max <= 0) return 0;
  return Math.max(10, Math.min(100, Math.round((value / max) * 100)));
}

export function formatDayTooltip(day: DayUsage): string {
  if (day.runs === 0) return `${day.date} · no runs`;
  const parts = [day.date, formatRunsCount(day.runs)];
  const dur = formatDuration(day.duration_ms);
  if (dur) parts.push(dur);
  parts.push(formatTokens(day.tokens, day.usage_status));
  return parts.join(" · ");
}

/** One accessible summary of the 30-day strip naming every day with runs and its figure. */
export function formatBarStripSummary(days: readonly DayUsage[]): string {
  const active = days.filter((d) => d.runs > 0);
  if (active.length === 0) return "No runs in the last 30 days.";
  const items = active.map((d) => {
    const parts = [formatRunsCount(d.runs)];
    const dur = formatDuration(d.duration_ms);
    if (dur) parts.push(dur);
    parts.push(formatTokens(d.tokens, d.usage_status));
    return `${d.date}: ${parts.join(", ")}`;
  });
  return `Last 30 days: ${items.join("; ")}.`;
}
