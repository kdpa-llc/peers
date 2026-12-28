/**
 * Run trail under chat replies, Agent Settings "Use" card, and Settings "Use by agent" card (R1, ADR 0023).
 */
import { api } from "../lib/api.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import {
  barPercent, dayBarSeries, EMPTY_RUNS_COPY, formatBarStripSummary, formatDayTooltip,
  formatDuration, formatRunLine, formatRunOrigin, formatRunsCount, formatRunStatus,
  formatTokenBreakdown, formatTokens, stepDuration, stepIconName, stepIsLinkable,
} from "../lib/runs.ts";
import {
  agentTokens, combineUsage, completedRunsLabel, tokensSentence, USAGE_FOOTNOTE, usageScopeLine, vaultDayLabel,
} from "../lib/account.ts";
import { ago } from "../lib/time.ts";
import { preserveInActiveThread, requestThreadDetach } from "../lib/thread-scroll.ts";
import { botById, fail, go, openThread, showChat, store } from "../state.ts";
import type {
  BotStatus, BotUsageReport, RunDetailResponse, RunMessageSummary, RunRecord, RunStep,
  UsageBucket, VaultUsageReport,
} from "../types.ts";
import { skeletonLines } from "./common.ts";
import { crew } from "./crew.ts";

const expandedRuns = new Set<string>();
const detailCache = new Map<string, RunDetailResponse>();
const loadingRuns = new Set<string>();
let runsCacheUserKey = "";
store.on(["user"], (s) => {
  const key = `${s.user?.id ?? ""}:${s.user?.role ?? ""}`;
  if (key === runsCacheUserKey) return;
  runsCacheUserKey = key;
  detailCache.clear();
  expandedRuns.clear();
});
let pendingFocusRunId: string | null = null;

/** Mark a run to scroll into view once its conversation renders (used by "Latest runs" rows). */
function focusRunInChat(runId: string): void {
  pendingFocusRunId = runId;
}

/** Expand a run trail proactively (used when carrying open live-work disclosure into completion). */
export function openRunTrail(runId: string): void {
  expandedRuns.add(runId);
}

// ------------------------------------------------------------------ 1. Chat reply run line & steps

function renderStepRow(step: RunStep): HTMLElement {
  const tree = store.get().tree;
  const openable = stepIsLinkable(tree, step);
  const label = step.summary ?? step.kind;
  const dur = stepDuration(step);
  const failed = step.kind === "error" || step.status === "failed";

  const body = openable && step.target_path
    ? h("button", {
        type: "button",
        class: "run-step-link",
        dataset: { tap: "extended", stepPath: step.target_path },
        title: `Open ${step.target_path}`,
        onclick: () => go({ view: "page", path: step.target_path! }),
      }, label)
    : h("span", { class: ["run-step-summary", !step.summary && "muted"] }, label);

  return h("li", { class: ["run-step", failed && "failed"] },
    h("span", { class: "run-step-icon", "aria-hidden": "true" }, icon(stepIconName(step.kind, step.tool_name), 14)),
    body,
    dur ? h("span", { class: "run-step-time" }, dur) : null);
}

/**
 * Render the quiet expandable run line (`button.run-line`) and its lazy-loaded step list
 * (`ol.run-steps`) under an agent's finished reply.
 */
export function renderRunTrail(run: RunMessageSummary): HTMLElement {
  const runId = run.run_id;
  const failed = run.status === "failed";
  const block = h("div", { class: "run-block", dataset: { runId } });
  const listSlot = h("div", { class: "run-steps-slot" });
  const caret = h("span", { class: "run-line-caret", "aria-hidden": "true" }, icon("chevronDown", 12));
  const lineText = formatRunLine(run);
  const btn = h("button", {
    type: "button",
    class: ["run-line", failed && "failed"],
    dataset: { tap: "extended", runId },
    "aria-expanded": expandedRuns.has(runId) ? "true" : "false",
    title: failed && run.error_message ? run.error_message : "Show steps for this reply",
  }, h("span", { class: "run-line-text" }, lineText), caret) as HTMLButtonElement;

  const paintSteps = (detail?: RunDetailResponse, errorText?: string): void => {
    const open = expandedRuns.has(runId);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (!open) {
      replace(listSlot);
      return;
    }
    if (errorText) {
      replace(listSlot, h("div", { class: "run-steps-note muted" }, errorText));
      return;
    }
    if (!detail) {
      replace(listSlot, h("div", { class: "run-steps-loading" },
        skeletonLines(["70%", "54%"], { compact: true, label: "Loading steps" })));
      return;
    }
    const breakdown = formatTokenBreakdown(detail.run);
    const modelLabel = detail.run.model?.trim() || "";
    if (breakdown && !failed) btn.title = modelLabel ? `${breakdown} · ${modelLabel}` : breakdown;
    const usageBar = breakdown || modelLabel
      ? h("div", { class: "run-usage-bar" },
          breakdown ? h("span", { class: "run-usage-breakdown" }, breakdown) : null,
          modelLabel ? h("span", { class: "run-usage-model" }, modelLabel) : null)
      : null;
    if (detail.steps.length === 0) {
      const msg = detail.steps_pruned
        ? "Step details are kept for 30 days."
        : "No tool steps were recorded for this reply.";
      replace(listSlot, h("div", { class: "run-detail-card" },
        usageBar,
        h("ol", { class: "run-steps empty" },
          h("li", { class: "run-step muted" }, msg))));
      return;
    }
    replace(listSlot, h("div", { class: "run-detail-card" },
      usageBar,
      h("ol", { class: "run-steps" }, detail.steps.map(renderStepRow))));
  };

  const loadSteps = async (): Promise<void> => {
    const cached = detailCache.get(runId);
    if (cached) {
      paintSteps(cached);
      return;
    }
    paintSteps(undefined);
    if (loadingRuns.has(runId)) return;
    loadingRuns.add(runId);
    try {
      const detail = await api.get<RunDetailResponse>(`/api/runs/${encodeURIComponent(runId)}`);
      detailCache.set(runId, detail);
      if (block.isConnected && expandedRuns.has(runId)) {
        const msg = block.closest(".msg");
        const isLastMsg = Boolean(msg && msg.parentElement && msg === msg.parentElement.lastElementChild);
        if (isLastMsg) paintSteps(detail);
        else preserveInActiveThread(btn, () => paintSteps(detail));
      }
    } catch {
      if (block.isConnected && expandedRuns.has(runId)) {
        paintSteps(undefined, "Couldn't load steps.");
      }
    } finally {
      loadingRuns.delete(runId);
    }
  };

  btn.addEventListener("click", () => {
    const toggle = (): void => {
      if (expandedRuns.has(runId)) {
        expandedRuns.delete(runId);
        paintSteps(detailCache.get(runId));
      } else {
        expandedRuns.add(runId);
        void loadSteps();
      }
    };
    const msg = block.closest(".msg");
    const isLastMsg = Boolean(msg && msg.parentElement && msg === msg.parentElement.lastElementChild);
    if (isLastMsg) {
      toggle();
    } else {
      preserveInActiveThread(btn, toggle);
    }
  });

  block.append(btn, listSlot);
  if (expandedRuns.has(runId)) {
    const cached = detailCache.get(runId);
    if (cached) paintSteps(cached);
    else void loadSteps();
  }

  if (pendingFocusRunId === runId) {
    pendingFocusRunId = null;
    queueMicrotask(() => {
      if (!block.isConnected) return;
      requestThreadDetach();
      const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      block.closest(".msg")?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
      btn.focus();
    });
  }

  return block;
}

// ------------------------------------------------------------------ 2. Agent settings "Use" card

function renderStatTile(label: string, bucket: UsageBucket): HTMLElement {
  const primary = bucket.runs === 0
    ? "0 runs"
    : bucket.usage_status === "unavailable"
      ? "tokens not reported"
      : formatTokens(bucket.tokens, bucket.usage_status);
  const subParts: string[] = [];
  if (bucket.runs > 0) {
    subParts.push(formatRunsCount(bucket.runs));
    const dur = formatDuration(bucket.duration_ms);
    if (dur) subParts.push(dur);
  }
  return h("div", { class: "use-stat" },
    h("div", { class: "use-stat-label" }, label),
    h("div", { class: ["use-stat-value", (bucket.runs === 0 || bucket.usage_status === "unavailable") && "muted"] }, primary),
    subParts.length > 0 ? h("div", { class: "use-stat-meta" }, subParts.join(" · ")) : null);
}

function renderBarStrip(usage: BotUsageReport): HTMLElement {
  const { metric, max, bars } = dayBarSeries(usage.days);
  const scaleHint = max === 0
    ? "No activity"
    : metric === "tokens"
      ? `Peak ${formatTokens(max, "reported")}/day`
      : `Peak ${formatRunsCount(max)}/day`;
  const cols = usage.days.map((day, idx) => {
    const vis = bars[idx] ?? { percent: 0, state: "empty" };
    const bar = h("span", {
      class: ["use-bar", vis.state === "empty" && "zero", vis.state === "unreported" && "unreported"],
      style: vis.percent > 0 ? { height: `${vis.percent}%` } : undefined,
    });
    return h("div", { class: "use-bar-col", title: formatDayTooltip(day) }, bar);
  });
  return h("div", { class: "use-bars" },
    h("div", { class: "use-bars-head" },
      h("span", { class: "use-bars-title" }, "Last 30 days"),
      h("span", { class: "use-bars-scale muted" }, scaleHint)),
    h("p", { class: "sr-only use-bars-summary" }, formatBarStripSummary(usage.days)),
    h("div", { class: "use-bar-strip", "aria-hidden": "true" }, cols),
    h("div", { class: "use-bars-axis muted", "aria-hidden": "true" },
      h("span", null, "30 days ago"),
      h("span", null, "Today")));
}

function renderLatestRunRow(bot: BotStatus, run: RunRecord): HTMLElement {
  const when = ago(run.completed_at ?? run.started_at ?? run.requested_at ?? undefined) || "Earlier";
  const originLabel = formatRunOrigin(run.origin);
  const statusLabel = formatRunStatus(run.status);
  const failed = run.status === "failed";
  const dur = formatDuration(run.duration_ms);
  const tok = formatTokens(run.total_tokens, run.usage_status);
  const titleText = run.thread_title?.trim() || "Conversation";

  return h("button", {
    type: "button",
    class: "use-run-row",
    dataset: { runId: run.run_id },
    onclick: () => {
      focusRunInChat(run.run_id);
      openThread(bot.id, run.thread_id);
      showChat();
    },
  },
    h("div", { class: "use-run-main" },
      h("div", { class: "use-run-title" }, titleText),
      h("div", { class: "use-run-meta" },
        h("span", { title: run.completed_at ?? run.started_at ?? "" }, when),
        h("span", { "aria-hidden": "true" }, "·"),
        h("span", null, originLabel),
        h("span", { "aria-hidden": "true" }, "·"),
        h("span", { class: ["use-run-status", failed && "failed"] }, statusLabel))),
    h("div", { class: "use-run-metrics" },
      dur ? h("span", { class: "use-run-dur" }, dur) : null,
      h("span", { class: ["use-run-tok", run.usage_status === "unavailable" && "muted"] }, tok)));
}

/** Agent settings "Use" card (three figures, 30-day bar strip, latest 10 runs). */
export function renderBotUsageCard(bot: BotStatus, isDisposed: () => boolean): HTMLElement {
  const host = h("div", { class: "use-card" },
    skeletonLines(["44%", "88%", "72%", "64%"], { compact: true, label: "Loading usage" }));

  let seq = 0;
  const load = async (): Promise<void> => {
    const gen = ++seq;
    try {
      const [usage, list] = await Promise.all([
        api.get<BotUsageReport>(`/api/usage?bot=${encodeURIComponent(bot.id)}`),
        api.get<{ runs: RunRecord[] }>(`/api/runs?bot=${encodeURIComponent(bot.id)}&limit=10`),
      ]);
      if (isDisposed() || gen !== seq) return;
      const runs = list.runs ?? [];
      const hasAny = runs.length > 0 || usage.this_month.runs > 0 || usage.days.some((d) => d.runs > 0);
      if (!hasAny) {
        replace(host, h("p", { class: "use-empty muted" }, EMPTY_RUNS_COPY));
        return;
      }
      replace(host,
        h("div", { class: "use-stats" },
          renderStatTile("Today", usage.today),
          renderStatTile("7 days", usage.last_7_days),
          renderStatTile("This month", usage.this_month)),
        renderBarStrip(usage),
        h("div", { class: "use-runs" },
          h("h3", { class: "sub-sec" }, "Latest runs"),
          runs.length > 0
            ? h("div", { class: "use-runs-list" }, runs.map((r) => renderLatestRunRow(bot, r)))
            : h("p", { class: "muted" }, "No runs yet.")));
    } catch (err) {
      if (isDisposed() || gen !== seq) return;
      fail(err);
      replace(host,
        h("p", { class: "muted" }, "Couldn't load usage."),
        h("button", { type: "button", class: "btn small", onclick: () => void load() }, "Try again"));
    }
  };

  void load();
  let lastActive = bot.last_active ?? "";
  const unsub = store.on(["bots"], (s) => {
    if (isDisposed() || !host.isConnected) {
      unsub();
      return;
    }
    const fresh = s.bots.find((b) => b.id === bot.id);
    const next = fresh?.last_active ?? "";
    if (next !== lastActive) {
      lastActive = next;
      void load();
    }
  });
  return host;
}

// ------------------------------------------------------------------ 3. Settings "Use by agent" card

/** Vault Settings card: "Use by agent" for this month, ordered most tokens first. */
export function renderVaultUsageCard(isDisposed: () => boolean, opts: { title?: string } = {}): HTMLElement {
  const body = h("div", { class: "use-agents-body" },
    skeletonLines(["48%", "84%", "68%"], { compact: true, label: "Loading usage by agent" }));

  let seq = 0;
  const load = async (): Promise<void> => {
    const gen = ++seq;
    try {
      const report = await api.get<VaultUsageReport>("/api/usage");
      if (isDisposed() || gen !== seq) return;
      if (report.total.runs === 0) {
        replace(body, h("p", { class: "use-empty muted" }, EMPTY_RUNS_COPY));
        return;
      }
      const totalParts = [
        formatRunsCount(report.total.runs),
        formatDuration(report.total.duration_ms),
        formatTokens(report.total.tokens, report.total.usage_status),
      ].filter(Boolean);

      const maxTokens = report.agents.reduce((m, a) => (a.tokens !== null && a.tokens > m ? a.tokens : m), 0);
      const maxRuns = report.agents.reduce((m, a) => (a.runs > m ? a.runs : m), 0);
      const byTokens = maxTokens > 0;

      const activeAgents = report.agents.filter((r) => r.runs > 0);
      const idleAgents = report.agents.filter((r) => r.runs === 0);
      const renderRow = (row: VaultUsageReport["agents"][number]): HTMLElement => {
        const bot = botById(row.bot_id);
        const pct = byTokens
          ? barPercent(row.usage_status !== "unavailable" ? (row.tokens ?? 0) : 0, maxTokens)
          : barPercent(row.runs, maxRuns);
        const metaParts = row.runs > 0
          ? [formatRunsCount(row.runs), formatDuration(row.duration_ms)].filter(Boolean).join(" · ")
          : "";
        const tokText = row.runs === 0
          ? "0 runs"
          : formatTokens(row.tokens, row.usage_status);
        return h("button", {
          type: "button",
          class: ["use-agent-row", row.runs === 0 && "is-zero"],
          dataset: { botId: row.bot_id },
          onclick: () => go({ view: "bot", id: row.bot_id }),
        },
          h("div", { class: "use-agent-top" },
            h("div", { class: "use-agent-id" },
              crew(bot, 28),
              h("span", { class: "use-agent-name" }, row.name)),
            h("div", { class: "use-agent-figs" },
              h("span", { class: ["use-agent-tok", (row.runs === 0 || row.usage_status === "unavailable") && "muted"] }, tokText),
              metaParts ? h("span", { class: "use-agent-meta muted" }, metaParts) : null)),
          h("div", { class: "use-agent-track", "aria-hidden": "true" },
            h("div", { class: "use-agent-fill", style: { width: `${pct}%` } })));
      };

      const listChildren: HTMLElement[] = activeAgents.map(renderRow);
      if (idleAgents.length >= 2) {
        listChildren.push(
          h("details", { class: "use-idle-details" },
            h("summary", { class: "use-idle-summary" }, `${idleAgents.length} other agents · 0 runs`),
            h("div", { class: "use-idle-list" }, idleAgents.map(renderRow))),
        );
      } else {
        listChildren.push(...idleAgents.map(renderRow));
      }

      replace(body,
        h("p", { class: "use-total muted" }, `This month · ${totalParts.join(" · ")}`),
        h("div", { class: "use-agents-list" }, listChildren));
    } catch (err) {
      if (isDisposed() || gen !== seq) return;
      fail(err);
      replace(body,
        h("p", { class: "muted" }, "Couldn't load usage."),
        h("button", { type: "button", class: "btn small", onclick: () => void load() }, "Try again"));
    }
  };

  const card = h("section", { class: "card use-vault-card", id: "settings-use" },
    h(opts.title ? "h3" : "h2", { class: opts.title ? "sub-sec" : "sec" }, opts.title ?? "Use by agent"),
    body);
  void load();
  const activeSig = (bots: BotStatus[]): string => bots.map((b) => `${b.id}:${b.last_active ?? ""}`).join("|");
  let lastSig = activeSig(store.get().bots);
  const unsub = store.on(["bots"], (s) => {
    if (isDisposed() || !card.isConnected) {
      unsub();
      return;
    }
    const next = activeSig(s.bots);
    if (next !== lastSig) {
      lastSig = next;
      void load();
    }
  });
  return card;
}

// ------------------------------------------------------------------ 4. Usage today (SPEC §7 "Use")

type TodayRow = { bot_id: string; name: string; today: UsageBucket | null };

/**
 * Today's completed runs in the vault's day: the sum of the agents' own buckets, so the summary
 * always reconciles with the rows under it. Missing or partial reports stay labelled and are
 * never shown as zero; live runs are listed apart and not counted (ADR 0023).
 */
export function renderUsageToday(
  isDisposed: () => boolean,
  opts: { owner: boolean; onSummary?: (text: string) => void },
): HTMLElement {
  const body = h("div", { class: "rooms-usage-body" },
    skeletonLines(["40%", "70%", "84%"], { compact: true, label: "Loading today's usage" }));
  const live = h("div", { class: "rooms-usage-live" });
  let generation = 0;

  const paintLive = (bots: BotStatus[]): void => {
    const running = bots.filter((b) => b.state === "working" || b.active_threads?.some((t) => t.state === "working"));
    if (!running.length) {
      replace(live);
      return;
    }
    replace(live,
      h("h3", { class: "sub-sec" }, "Still running"),
      h("p", { class: "muted rooms-usage-note" }, "Not counted until each run finishes."),
      h("div", { class: "rooms-usage-list" }, running.map((bot) =>
        h("button", {
          type: "button", class: "rooms-usage-row is-live", dataset: { botId: bot.id },
          onclick: () => go({ view: "bot", id: bot.id }),
        },
          h("span", { class: "rooms-usage-face" }, crew(bot, 28)),
          h("span", { class: "rooms-usage-name" }, bot.name),
          h("span", { class: "rooms-usage-figs muted" }, bot.activity?.trim() || "Working")))));
  };

  const load = async (): Promise<void> => {
    const mine = ++generation;
    try {
      const month = await api.get<VaultUsageReport>("/api/usage");
      if (isDisposed() || mine !== generation) return;
      // Today is inside this month, so only agents with runs this month can have runs today.
      const candidates = month.agents.filter((a) => a.runs > 0);
      const settled = await Promise.allSettled(candidates.map((a) =>
        api.get<BotUsageReport>(`/api/usage?bot=${encodeURIComponent(a.bot_id)}`)));
      if (isDisposed() || mine !== generation) return;
      const rows: TodayRow[] = candidates.map((a, idx) => {
        const r = settled[idx]!;
        return { bot_id: a.bot_id, name: a.name, today: r.status === "fulfilled" ? r.value.today : null };
      });
      const missing = rows.filter((r) => r.today === null);
      const done = rows.filter((r): r is TodayRow & { today: UsageBucket } => r.today !== null && r.today.runs > 0);
      const total = combineUsage(done.map((r) => r.today), missing.length);
      const day = vaultDayLabel(new Date(), month.tz);
      const duration = formatDuration(total.duration_ms);

      const summary = total.runs > 0
        ? `Today · ${[duration, completedRunsLabel(total.runs)].filter(Boolean).join(" · ")}`
        : missing.length ? "Today · not fully loaded" : "No runs today";
      opts.onSummary?.(summary);

      replace(body,
        h("p", { class: "rooms-usage-day" },
          h("span", null, `Today · ${day}`),
          h("span", { class: "muted", title: month.tz }, " · Vault time")),
        total.runs > 0
          ? h("div", { class: "rooms-usage-total", dataset: { usageStatus: total.usage_status } },
              h("span", { class: "rooms-usage-big" }, duration || "Under a second"),
              h("span", { class: "rooms-usage-sub" }, completedRunsLabel(total.runs)),
              h("span", { class: ["rooms-usage-sub", total.usage_status !== "reported" && "is-partial"] },
                tokensSentence(total.tokens, total.usage_status)))
          : h("p", { class: "rooms-usage-empty" }, missing.length
              ? "Today’s figures could not all be loaded, so no total is shown."
              : "No completed runs yet today."),
        done.length
          ? h("div", { class: "rooms-usage-group" },
              h("h3", { class: "sub-sec" }, "Completed runs"),
              h("div", { class: "rooms-usage-list" }, done.map((r) => {
                const bot = botById(r.bot_id);
                const parts = [formatDuration(r.today.duration_ms), agentTokens(r.today)].filter(Boolean);
                return h("button", {
                  type: "button", class: "rooms-usage-row", dataset: { botId: r.bot_id, usageStatus: r.today.usage_status },
                  onclick: () => go({ view: "bot", id: r.bot_id }),
                },
                  h("span", { class: "rooms-usage-face" }, crew(bot, 28)),
                  h("span", { class: "rooms-usage-name" }, r.name),
                  h("span", { class: "rooms-usage-figs" }, parts.join(" · ")),
                  h("span", { class: "rooms-usage-runs muted" }, formatRunsCount(r.today.runs)));
              })))
          : null,
        missing.length
          ? h("div", { class: "rooms-usage-missing", role: "status" },
              h("p", null, `Couldn’t load today’s figures for ${missing.map((r) => r.name).join(", ")}. They are not in the total above.`),
              h("button", { type: "button", class: "btn small", onclick: () => void load() }, "Try again"))
          : null,
        h("p", { class: "muted rooms-usage-note" }, usageScopeLine(opts.owner)),
        h("p", { class: "muted rooms-usage-note" }, "Time adds up each run’s duration, so it can be more than the clock time that passed."),
        h("p", { class: "muted rooms-usage-note" }, USAGE_FOOTNOTE));
    } catch (err) {
      if (isDisposed() || mine !== generation) return;
      fail(err);
      opts.onSummary?.("Usage not loaded");
      replace(body,
        h("p", { class: "muted" }, "Couldn't load today's usage. Nothing is shown rather than a guess."),
        h("button", { type: "button", class: "btn small", onclick: () => void load() }, "Try again"));
    }
  };

  void load();
  paintLive(store.get().bots);
  const activeSig = (bots: BotStatus[]): string => bots.map((b) => `${b.id}:${b.last_active ?? ""}:${b.state}`).join("|");
  let lastSig = activeSig(store.get().bots);
  const host = h("div", { class: "rooms-usage", dataset: { usageToday: "today" } }, body, live);
  const unsub = store.on(["bots"], (cur) => {
    if (isDisposed()) {
      unsub();
      return;
    }
    paintLive(cur.bots);
    const next = activeSig(cur.bots);
    if (next !== lastSig) {
      lastSig = next;
      void load();
    }
  });
  return host;
}
