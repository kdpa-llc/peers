/** Owner review of the exact settings returned by the server (contract #5). */
import { api, ApiError } from "../lib/api.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { fail, loadState, loadToday, store, toast } from "../state.ts";
import { describeTrigger } from "../lib/triggers.ts";
import type { BotDetail } from "../types.ts";
import { stateText, withButtonLoading } from "./common.ts";

function assignment(d: BotDetail): string {
  if (d.def.write_scope === "vault") return "The whole vault";
  if (d.kind === "vault") return "Pages without another agent";
  return d.kind === "page" ? d.writable.join(" and ") : d.path;
}

function triggerSummary(d: BotDetail): string {
  if (d.archived) return "Archived. Triggers will stay paused.";
  if (d.def.paused) return "This agent will stay paused.";
  const count = d.def.triggers?.filter(t => t.enabled).length ?? 0;
  if (!count) return "No triggers will run";
  return count === 1 ? "1 trigger will be active" : `${count} triggers will be active`;
}

function reviewDetails(d: BotDetail, tz: string): HTMLDetailsElement {
  const triggers = d.def.triggers ?? [];
  return h("details", { class: "review-details" },
    h("summary", null, icon("chevronRight", 16), "View details"),
    h("p", null, "These settings came from outside Peers. The agent can read the vault. Peers flags edits outside its assignment on Home."),
    triggers.some(t => t.kind === "schedule")
      ? h("p", null, `Time zone · ${tz.replaceAll("_", " ")}`) : null,
    ...triggers.map(t => h("div", { class: "review-trigger" },
      h("strong", null, describeTrigger(t, d)),
      !t.enabled ? h("span", { class: "review-paused" }, "Paused") : null,
      t.kind === "schedule" && t.fresh_thread ? h("small", null, "New conversation each run") : null,
      h("div", { class: "review-prompt", dir: "auto" },
        t.kind === "schedule" && t.heartbeat ? "Heartbeat check: " : "", t.prompt))),
    d.def.instructions?.trim() ? h("div", { class: "review-trigger" },
      h("strong", null, "Agent instructions"), h("div", { class: "review-prompt", dir: "auto" }, d.def.instructions)) : null);
}

/** Keep a single card through local edits. A conflicting confirmation needs
 * a fresh read and a new decision, never an automatic retry. */
export function agentSettings(id: string) {
  const card = h("section", { class: "card bot-review-card", dataset: { reviewCard: id }, "aria-labelledby": "review-title" });
  const reader = store.get().user?.id;
  const vault = store.get().vault?.id;
  const current = () => card.isConnected && store.get().user?.id === reader
    && store.get().user?.role === "owner" && store.get().vault?.id === vault;
  const endpoint = `/api/bots/${id}`;
  const readers: ((latest: BotDetail, reload: boolean) => void)[] = [];
  let latest: BotDetail;
  const snapshot = api.get<BotDetail>(endpoint).then(detail => update(detail));
  function onChange(render: (data: BotDetail, reload: boolean) => void): void {
    readers.push(render);
    render(latest, true);
  }

  function update(data: BotDetail, reload = false): void {
    const reviewed = latest?.def.needs_review && !data.def.needs_review;
    latest = data;
    if (data.def.needs_review && store.get().user?.role === "owner") renderReview(data);
    if (reviewed && current()) clearReview(data);
    for (const render of readers) render(data, reload || !!reviewed);
  }

  // A different owner can confirm a pending definition while this editor is open.
  function clearReview(data: BotDetail): void {
    const root = card.closest<HTMLElement>(".bot-settings");
    root?.querySelector<HTMLElement>(".bot-settings-head h1")?.focus();
    card.remove();
    const row = root?.querySelector<HTMLElement>(".rooms-bot-active-links .kind-review");
    const group = row?.closest(".rooms-thread-links");
    row?.remove();
    if (group && !group.childElementCount) group.closest(".rooms-bot-active-links")?.remove();
    const status = root?.querySelector<HTMLElement>(".bot-settings-head .status");
    if (status) {
      const conversations = `${data.conversations} conversation${data.conversations === 1 ? "" : "s"}`;
      status.title = `${stateText(data)} · ${conversations}`;
      replace(status, stateText(data) + " · ", h("span", { class: "nowrap" }, conversations));
    }
    void Promise.all([loadState(), loadToday(true)]).catch(fail);
  }

  function stale(previous: string): void {
    const message = h("p", { role: "status" }, "Check the latest settings before confirming.");
    const refresh = h("button", {
      type: "button", class: "btn", dataset: { reviewRefresh: "1" },
      onclick: () => void withButtonLoading(refresh, async () => {
        try {
          const latest = await api.get<BotDetail>(endpoint);
          if (!current()) return;
          if (!latest.def.needs_review) {
            update(latest, true);
            toast("This agent no longer needs review.");
            return;
          }
          if (latest.version === previous) {
            // A sync can reach disk ahead of the watcher. Don't show the rejected
            // version again while the new definition is still being read.
            message.textContent = "Peers hasn’t loaded the changed file yet. Try again in a moment.";
            return;
          }
          update(latest, true);
          card.querySelector<HTMLElement>("#review-title")?.focus();
        } catch (err) { fail(err); }
      }, "Loading…"),
    }, "Review latest") as HTMLButtonElement;
    replace(card, h("div", { class: "card-head", id: "review-title", role: "alert" }, "Settings changed"),
      message, refresh);
    refresh.focus();
  }

  function renderReview(data: BotDetail): void {
    const version = data.version;
    if (!version) {
      replace(card, h("div", { class: "card-head", id: "review-title" }, "Reopen Peers to review this agent."));
      return;
    }
    const confirm = h("button", {
      type: "button", class: "btn primary", dataset: { reviewConfirm: "1" },
      "aria-describedby": "review-title review-scope review-triggers",
      onclick: () => void withButtonLoading(confirm, async () => {
        if (!current()) return;
        try {
          const result = await api.patch<BotDetail>(endpoint, { needs_review: false, if_version: version });
          if (!current()) return;
          update(result, true);
          toast("Confirmed");
        } catch (err) {
          if (!current() || !confirm.isConnected) return;
          if (err instanceof ApiError && err.status === 409) stale(version);
          else fail(err);
        }
      }, "Confirming…"),
    }, "Confirm") as HTMLButtonElement;
    const details = reviewDetails(data, data.schedule?.tz ?? store.get().vault?.tz ?? "UTC");
    details.open = !!card.querySelector("details[open]");
    replace(card,
      h("h3", { class: "card-head", id: "review-title", tabindex: -1 },
        icon("alert", 18), h("span", null, "Review ", h("bdi", null, data.def.name))),
      h("div", { class: "review-fact", id: "review-scope" }, icon("edit", 16),
        h("span", null, "Can edit · ", h("strong", null, h("bdi", null, assignment(data))))),
      h("div", { class: "review-fact", id: "review-triggers" }, icon("clock", 16), h("span", null, triggerSummary(data))),
      h("div", { class: "review-actions" }, details, confirm));
  }
  return { snapshot, card, update, onChange };
}

export type AgentSettings = ReturnType<typeof agentSettings>;
