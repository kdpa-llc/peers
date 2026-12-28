/**
 * Shared UI pieces for Team and Chat (SPEC §7).
 * Built exclusively with h(); never parses HTML.
 */
import { api } from "../lib/api.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import {
  failedRunSummary,
  StopTracker,
  type ProviderAvailability,
  type TeamAttentionIssue,
  type TeamThreadLink,
} from "../lib/team.ts";
import { fail, go, loadConversation, loadThreads, openThread, showChat, store } from "../state.ts";
import type { BotStatus, Conversation } from "../types.ts";
import { openBotReview } from "./bot.ts";

export const stopTracker = new StopTracker();

const stopListeners = new Set<() => void>();

export function onStopStateChange(listener: () => void): () => void {
  stopListeners.add(listener);
  return () => stopListeners.delete(listener);
}

function notifyStopStateChange(): void {
  for (const listener of stopListeners) listener();
}

/**
 * Stop one specific running conversation (`POST /api/threads/:id/stop`), never its sibling threads.
 * Transitions to "Stopping…" immediately and lets the authoritative terminal state win on reconcile.
 */
export async function stopConversationThread(threadId: string, bot: BotStatus): Promise<boolean> {
  if (!threadId || stopTracker.isStopping(threadId)) return false;
  stopTracker.markStopping(threadId);
  notifyStopStateChange();
  try {
    await api.post(`/api/threads/${encodeURIComponent(threadId)}/stop`);
    const cur = store.get();
    if (cur.botId === bot.id) {
      await Promise.all([
        loadThreads(bot.id).catch(() => {}),
        cur.threadId === threadId ? loadConversation(threadId).catch(() => {}) : Promise.resolve(),
      ]);
    }
    return true;
  } catch (err) {
    stopTracker.clearStopping(threadId);
    notifyStopStateChange();
    fail(err);
    return false;
  }
}

/** Distinct owner-only Team notices for invalid definitions and missing assignments (SPEC §7). */
export function renderTeamAttentionBanner(issues: readonly TeamAttentionIssue[]): HTMLElement | null {
  if (!issues.length) return null;
  return h("div", { class: "rooms-team-issues", role: "region", "aria-label": "Configuration notices" },
    issues.map((issue) => {
      if (issue.kind === "invalid") {
        return h("div", { class: "rooms-team-issue is-invalid" },
          h("span", { class: "rooms-team-issue-ico", "aria-hidden": "true" }, icon("alert", 15)),
          h("div", { class: "rooms-team-issue-body" },
            h("div", { class: "rooms-team-issue-title" }, `${issue.label} · ${issue.target}`),
            h("div", { class: "rooms-team-issue-desc" }, issue.reason)),
          h("button", {
            type: "button",
            class: "btn small",
            dataset: { tap: "extended" },
            onclick: () => go({ view: "settings" }),
          }, "Settings"));
      }
      return h("div", { class: "rooms-team-issue is-lost" },
        h("span", { class: "rooms-team-issue-ico", "aria-hidden": "true" }, icon("alert", 15)),
        h("div", { class: "rooms-team-issue-body" },
          h("div", { class: "rooms-team-issue-title" }, `${issue.label} · ${issue.target}`),
          h("div", { class: "rooms-team-issue-desc" },
            issue.path ? `Assigned place "${issue.path}" could not be found.` : "Assigned folder or page could not be found.")),
        h("button", {
          type: "button",
          class: "btn small",
          dataset: { tap: "extended" },
          onclick: () => go(issue.botId ? { view: "bot", id: issue.botId } : { view: "settings" }),
        }, "Review"));
    }));
}

/**
 * Direct active/priority thread links rendered as sibling controls (never nested inside a row button).
 * Clicking a thread link opens that exact conversation directly.
 */
export function renderTeamThreadLinks(bot: BotStatus, links: readonly TeamThreadLink[]): HTMLElement | null {
  if (!links.length) return null;
  const canConfirm = store.get().user?.role === "owner";
  return h("div", { class: "rooms-thread-links", role: "group", "aria-label": `Active conversations for ${bot.name}` },
    links.map((link) => {
      if (link.kind === "review" && !canConfirm) {
        return h("div", {
          class: ["rooms-thread-link", "is-static", `tone-${link.tone}`, `kind-${link.kind}`],
          dataset: {
            roomsThreadLink: link.kind,
            roomsThreadKind: link.kind,
          },
        },
          h("span", { class: ["rooms-thread-badge", `tone-${link.tone}`] }, link.badge),
          h("span", { class: "rooms-thread-label" }, link.label));
      }
      return h("button", {
        type: "button",
        class: ["rooms-thread-link", `tone-${link.tone}`, `kind-${link.kind}`],
        dataset: {
          tap: "extended",
          teamTarget: "thread:" + bot.id + ":" + (link.threadId ?? link.kind),
          roomsThreadLink: link.threadId ?? link.kind,
          roomsThreadKind: link.kind,
        },
        "aria-label": `${link.badge}: ${link.label} (${bot.name})`,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          if (link.kind === "review") {
            openBotReview(bot.id);
            return;
          }
          if (!link.threadId) {
            go({ view: "bot", id: bot.id });
            return;
          }
          openThread(bot.id, link.threadId);
          showChat();
        },
      },
        h("span", { class: ["rooms-thread-badge", `tone-${link.tone}`] }, link.badge),
        h("span", { class: "rooms-thread-label" }, link.label),
        h("span", { class: "rooms-thread-chev", "aria-hidden": "true" }, icon("chevronRight", 13)));
    }));
}

/** Failure card inside chat when a run ends in an error (SPEC §7). */
export function renderFailedRunCard(
  bot: BotStatus,
  conv: Conversation,
  onReviewFiles: () => void,
): HTMLElement | null {
  const info = failedRunSummary(conv);
  if (!info) return null;
  return h("div", { class: "rooms-run-notice is-failed", role: "status", dataset: { roomsNotice: "failed" } },
    h("div", { class: "rooms-run-notice-head" },
      icon("alert", 16),
      h("span", { class: "rooms-run-notice-title" }, info.heading)),
    h("p", { class: "rooms-run-notice-detail" }, info.detail),
    info.lastActivity
      ? h("p", { class: "rooms-run-notice-meta" }, `Last known activity: ${info.lastActivity}.`)
      : null,
    h("p", { class: "rooms-run-notice-caveat" }, info.caveat),
    h("div", { class: "rooms-run-notice-actions" },
      h("button", {
        type: "button",
        class: "btn small",
        dataset: { tap: "extended" },
        onclick: onReviewFiles,
      }, bot.kind === "vault" ? "Browse files" : "Review files")));
}

/** Honest stopped-run note after a run is confirmed stopped (SPEC §7). */
export function renderStoppedRunCard(
  bot: BotStatus,
  durationMs: number | null | undefined,
  onReviewFiles: () => void,
): HTMLElement {
  const secs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
    ? Math.max(1, Math.round(durationMs / 1000))
    : null;
  const lead = secs !== null
    ? `This conversation stopped after ${secs} second${secs === 1 ? "" : "s"}.`
    : "This conversation stopped.";
  return h("div", { class: "rooms-run-notice is-stopped", role: "status", dataset: { roomsNotice: "stopped" } },
    h("div", { class: "rooms-run-notice-head" },
      icon("stop", 14),
      h("span", { class: "rooms-run-notice-title" }, "Stopped")),
    h("p", { class: "rooms-run-notice-detail" }, lead),
    h("p", { class: "rooms-run-notice-caveat" }, "Stopping a run leaves saved changes in place."),
    h("div", { class: "rooms-run-notice-actions" },
      h("button", {
        type: "button",
        class: "btn small",
        dataset: { tap: "extended" },
        onclick: onReviewFiles,
      }, bot.kind === "vault" ? "Browse files" : "Review files")));
}

/** Compact provider availability summary (connected vs unavailable, no invented providers). */
export function renderProviderAvailability(availability: readonly ProviderAvailability[]): HTMLElement | null {
  const unavailable = availability.filter((p) => !p.ready);
  if (!unavailable.length) return null;
  return h("div", { class: "rooms-provider-notes", role: "note" },
    unavailable.map((p) => h("div", { class: "rooms-provider-note" },
      h("span", { class: "rooms-provider-name" }, p.label),
      h("span", { class: "rooms-provider-state" }, p.statusText))));
}

