/** Agent schedules and file triggers (contracts #2, #4, #5). */
import { api, ApiError } from "../lib/api.ts";
import { h, replace, setText } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { canEditSharedBotSettings } from "../lib/team.ts";
import { describeTrigger, latestTriggerThreads, runClock, scheduleTimes, triggerDays } from "../lib/triggers.ts";
import { fail, loadState, openThread, showChat, store, toast } from "../state.ts";
import type { BotDetail, ThreadView, Trigger } from "../types.ts";
import type { AgentSettings } from "./agent-review.ts";
import { rememberSheetOpener } from "./bot.ts";
import { confirmDialog, skeletonLines, wireRadioGroup, withButtonLoading } from "./common.ts";

type Frequency = Extract<Trigger, { kind: "schedule" }>["every"] | "file_change";
const frequencies: [Frequency, string][] = [
  ["minutes", "Minutes"], ["hours", "Hours"], ["day", "Daily"],
  ["weekday", "Weekdays"], ["week", "Weekly"], ["file_change", "File changes"],
];

function openTriggerForm(
  form: HTMLElement, detail: BotDetail, add: (t: Trigger) => Promise<void>, cancel: () => void,
): (latest: BotDetail) => void {
  let everyVal: Frequency = "minutes";
  let isHeartbeat = false;
  let isFresh = false;

  const at = h("input", { type: "time", required: true, value: "08:00", "aria-label": "At" }) as HTMLInputElement;
  const n = h("input", { type: "number", required: true, min: "1", max: "1440", value: "2", "aria-label": "Every" }) as HTMLInputElement;
  const unit = h("span", { class: "unit" }, "minutes");
  const day = h("select", { "aria-label": "Day" }, triggerDays.map(([v, label]) => h("option", { value: v }, label))) as HTMLSelectElement;
  const path = h("input", { placeholder: "Optional subfolder", "aria-label": "Folder" }) as HTMLInputElement;
  const folder = () => detail.kind === "page" ? "" : path.value.trim().replace(/\/+$/, "");
  const prompt = h("textarea", { rows: 2, placeholder: "What should the agent do? For example: prepare today's brief in Brief.md", "aria-label": "Do" }) as HTMLTextAreaElement;

  const makeSwitchRow = (label: string, desc: string, get: () => boolean, set: (v: boolean) => void): HTMLElement => {
    const sw = h("button", {
      type: "button",
      class: ["switch", get() && "on"],
      role: "switch",
      dataset: { tap: "extended" },
      "aria-checked": get() ? "true" : "false",
      "aria-label": label,
      onclick: () => {
        const next = !get();
        set(next);
        sw.classList.toggle("on", next);
        sw.setAttribute("aria-checked", next ? "true" : "false");
      },
    }) as HTMLButtonElement;
    return h("div", { class: "switch-row" },
      h("div", { class: "switch-info" },
        h("div", { class: "switch-label" }, label),
        h("span", { class: "switch-desc" }, desc)),
      sw);
  };

  const atField = h("div", { class: "field" }, h("label", null, "At"), at);
  const everyField = h("div", { class: "field" }, h("label", null, "Every"), h("div", { class: "input-unit" }, n, unit));
  const dayField = h("div", { class: "field" }, h("label", null, "Day"), day);
  const smallRow = h("div", { class: "field-row" }, dayField, atField, everyField);
  const pathField = h("div", { class: "field" }, h("label", null, "Folder"), path);
  const heartbeatField = makeSwitchRow("Heartbeat", "A short checklist. Tell me only if something needs me.", () => isHeartbeat, (v) => { isHeartbeat = v; });
  const freshField = makeSwitchRow("New conversation each run", "Start a new conversation on each run.", () => isFresh, (v) => { isFresh = v; });

  const preview = h("p", { class: "trigger-preview", role: "status" });
  const hint = h("span", { class: "hint" });
  const describe = () => {
    const id = "preview";
    const invalidPath = everyVal === "file_change" && detail.kind !== "page"
      && (path.value.trim().startsWith("/") || path.value.includes(".."));
    path.setCustomValidity(invalidPath ? "Use a relative folder, such as Inbox." : "");
    const trigger: Trigger = everyVal === "file_change"
      ? { id, kind: "file_change", path: folder(), prompt: "" }
      : { id, kind: "schedule", every: everyVal, n: Number(n.value), day: day.value, at: at.value, prompt: "" };
    const showZone = ["hours", "day", "weekday", "week"].includes(everyVal);
    const zone = detail.schedule?.tz ?? store.get().vault?.tz;
    preview.textContent = !everyField.classList.contains("hidden") && !n.validity.valid
      ? everyVal === "hours" ? "Enter 1 to 24 whole hours. Hourly schedules restart at midnight."
        : "Enter a whole number from 1 to 1440."
      : !atField.classList.contains("hidden") && !at.validity.valid ? "Choose a time."
      : invalidPath ? path.validationMessage
      : describeTrigger(trigger, detail) + (showZone && zone ? " · " + zone.replaceAll("_", " ") : "");
  };
  for (const input of [at, n, day, path]) input.addEventListener("input", describe);
  const sync = (): void => {
    const showAt = ["day", "weekday", "week"].includes(everyVal);
    const showN = ["minutes", "hours"].includes(everyVal);
    const showDay = everyVal === "week";
    const isFile = everyVal === "file_change";
    atField.classList.toggle("hidden", !showAt);
    everyField.classList.toggle("hidden", !showN);
    dayField.classList.toggle("hidden", !showDay);
    smallRow.classList.toggle("hidden", !showAt && !showN && !showDay);
    unit.textContent = everyVal === "hours" ? "hours" : "minutes";
    n.max = everyVal === "hours" ? "24" : "1440";
    pathField.classList.toggle("hidden", !isFile || detail.kind === "page");
    heartbeatField.classList.toggle("hidden", isFile);
    freshField.classList.toggle("hidden", isFile);
    hint.textContent = detail.def.needs_review ? "Runs after you confirm this agent."
      : detail.archived || detail.paused ? "Runs when this agent resumes." : "Enabled as soon as you add it.";
    describe();
  };

  const whenItems = frequencies.map(([value, label]) => ({ value, el: h("button", { class: "chip" }, label) }));
  wireRadioGroup(whenItems, everyVal, value => {
    everyVal = value;
    sync();
  });
  const whenGroup = h("div", { class: "chips", role: "radiogroup", "aria-label": "When" },
    whenItems.map((i) => i.el));

  const addBtn = h("button", {
    type: "button",
    class: "btn primary",
    disabled: true,
    onclick: () => {
      if (!prompt.value.trim()) { toast("Say what the agent should do", { error: true }); return; }
      if ((everyVal === "minutes" || everyVal === "hours") && !n.reportValidity()) {
        n.focus();
        return;
      }
      if (!atField.classList.contains("hidden") && !at.reportValidity()) return;
      if (!pathField.classList.contains("hidden") && !path.reportValidity()) return;
      const id = `t${Date.now().toString(36)}`;
      const t: Trigger = everyVal === "file_change"
        ? { id, kind: "file_change", path: folder(), prompt: prompt.value.trim(), enabled: true }
        : {
            id, kind: "schedule", every: everyVal, prompt: prompt.value.trim(), enabled: true,
            ...(["day", "weekday", "week"].includes(everyVal) ? { at: at.value || "08:00" } : {}),
            ...(["minutes", "hours"].includes(everyVal) ? { n: Number(n.value) || 1 } : {}),
            ...(everyVal === "week" ? { day: day.value } : {}),
            ...(isHeartbeat ? { heartbeat: true } : {}),
            ...(isFresh ? { fresh_thread: true } : {}),
          };
      void withButtonLoading(addBtn, () => add(t), "Adding…");
    },
  }, "Add trigger") as HTMLButtonElement;
  prompt.addEventListener("input", () => { addBtn.disabled = !prompt.value.trim(); });

  replace(form,
    h("div", { class: "field" }, h("span", { class: "label" }, "When"), whenGroup),
    smallRow,
    pathField,
    preview,
    h("div", { class: "field" }, h("label", null, "Do"), prompt),
    heartbeatField,
    freshField,
    hint,
    h("div", { class: "trigger-form-actions" },
      h("button", { type: "button", class: "btn quiet", onclick: cancel }, "Cancel"),
      addBtn));
  sync();
  form.classList.remove("hidden");
  // Keep the schedule choices in view. Opening the soft keyboard here would
  // immediately hide them on a short phone.
  whenGroup.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
  form.scrollIntoView({ block: "start" });
  return latest => {
    detail = latest;
    sync();
  };
}

function runLabel(d: BotDetail, t: Trigger, next?: string): string {
  if (!t.enabled) return "Paused";
  if (d.archived) return "Archived";
  if (d.paused) return "Agent paused";
  if (d.needs_review) return "Waiting for review";
  if (t.kind === "file_change") return "After changes settle";
  return next ? `Next run · ${next}` : "Enabled";
}

function triggerRow(
  data: BotDetail, t: Trigger, next: string | undefined, zone: string, open: boolean,
  save?: (next: Trigger[], focusId?: string) => Promise<boolean>,
): HTMLElement {
  const description = describeTrigger(t, data);
  const triggers = data.def.triggers ?? [];
  const on = !!t.enabled;
  const details = h("details", { class: "what", open },
    h("summary", null,
      icon(t.kind === "file_change" ? "folder" : "clock", 18),
      h("span", { class: "trigger-summary" },
        h("span", { class: "when" }, description),
        h("span", { class: "do", dir: "auto" }, t.prompt),
        h("span", { class: "next" }, runLabel(data, t, next))),
      icon("chevronRight", 16, "disclosure")),
    h("div", { class: "trigger-full" },
      h("p", { class: "trigger-context" }, h("bdi", null, data.name),
        t.kind === "schedule" ? h("span", { class: "trigger-zone" }, " · " + zone) : null),
      h("div", { class: "trigger-history", dataset: { source: t.id, kind: t.kind } }),
      h("strong", null, t.kind === "schedule" && t.heartbeat ? "Heartbeat checklist" : "Instructions"),
      h("div", { class: "review-prompt", dir: "auto" }, t.prompt),
      h("p", null, t.kind === "schedule" && t.fresh_thread
        ? "Starts a new conversation each run." : "Continues in the same conversation."),
      save ? h("button", {
        type: "button", class: "btn danger",
        onclick: async () => {
          const ok = await confirmDialog("Remove this trigger?",
            `${description}. Earlier conversations will stay available.`, "Remove", true);
          if (ok && details.isConnected && await save(triggers.filter(item => item.id !== t.id))) toast("Trigger removed");
        },
      }, icon("trash", 15), "Remove trigger") : null));
  return h("div", { class: ["trigger-row", !on && "off", !!save && "editable"], dataset: { triggerId: t.id } },
    details,
    save ? h("button", {
      type: "button", class: ["switch", on && "on"], role: "switch", "aria-checked": String(on),
      "aria-label": description, dataset: { tap: "extended" },
      onclick: () => void save(triggers.map(item => item.id === t.id ? { ...t, enabled: !on } : item), t.id),
    }) : null);
}

export function triggersView(settings: AgentSettings, signal: AbortSignal): Node {
  const host = h("div", { class: "tab-scroll" }, skeletonLines(["55%", "88%", "70%"], { compact: true, label: "Loading triggers" }));
  const rows = h("div", { class: "trigger-list" });
  const form = h("div", { class: "trigger-form hidden" });
  const notice = h("div", { class: "trigger-notice", role: "status" });
  const updateNotice = h("div", { class: "trigger-update", role: "status" });
  const openingCursor = store.get().eventCursor;
  let data: BotDetail;
  let saving = false;
  let history = new Map<string, ThreadView>();
  let refreshDraft: ((latest: BotDetail) => void) | undefined;

  // Thread updates can arrive while the owner is editing a draft. Patch only
  // the links, leaving the form, disclosures and focused controls in place.
  const syncHistory = (fallback?: ThreadView[]) => {
    const { threads, threadsBot, vault } = store.get();
    if (!data || signal.aborted) return;
    const visible = threadsBot === data.id ? threads : fallback;
    // A handoff can move chat to another agent. Keep this page's links
    // through a settings redraw while the other conversation is selected.
    if (visible) history = latestTriggerThreads(data.id, visible);
    const clock = runClock(data.schedule?.tz ?? vault?.tz);
    for (const slot of rows.querySelectorAll<HTMLElement>(".trigger-history")) {
      const thread = history.get(slot.dataset.source!);
      if (!thread) {
        if (slot.firstChild) replace(slot);
        continue;
      }
      const when = new Date(thread.updated_at);
      const state = thread.state === "working" ? "Working" : thread.state === "waiting" ? "Waiting for approval"
        : thread.state === "failed" ? "Failed" : thread.ask ? "Needs an answer" : "Updated";
      const zone = data.schedule?.tz?.replaceAll("_", " ");
      const suffix = clock.label === zone && slot.dataset.kind === "schedule" ? "" : " · " + clock.label;
      const status = `${state} · ${clock.date.format(when)} ${clock.time.format(when)}${suffix}`;
      let link = slot.querySelector<HTMLButtonElement>("button");
      if (!link) {
        link = h("button", {
          type: "button", class: "trigger-conversation",
          onclick: (event: MouseEvent) => {
            const opener = event.currentTarget as HTMLButtonElement;
            rememberSheetOpener(() => opener);
            openThread(data.id, opener.dataset.thread!);
            showChat();
          },
        }, icon("comment", 17), h("span", null, "Latest conversation", h("small")), icon("chevronRight", 16));
        replace(slot, link);
      }
      link.dataset.thread = thread.id;
      const caption = link.querySelector("small")!;
      if (caption.textContent !== status) caption.textContent = status;
    }
  };
  signal.addEventListener("abort", store.on(["threads", "threadsBot"], () => syncHistory()), { once: true });

  // A state snapshot after dispatch, reconnect or a remote edit can move the
  // next slot. Don't rebuild an open form or replace the version under an
  // owner's draft or confirmation. A changed definition needs an explicit read.
  let generation = 0;
  const refresh = async () => {
    if (!data || signal.aborted) return;
    const gen = ++generation;
    const path = `/api/bots/${data.id}`;
    try {
      const [latest, other] = await Promise.all([
        api.get<BotDetail>(path),
        // Chat can switch agents while the settings page stays on this one.
        store.get().botId !== data.id ? api.get<{ threads: ThreadView[] }>(path + "/threads") : undefined,
      ]);
      if (signal.aborted || gen !== generation) return;
      if (data.archived !== latest.archived || data.kind !== latest.kind || data.path !== latest.path
        || JSON.stringify(data.def) !== JSON.stringify(latest.def)) {
        replace(updateNotice, "This agent changed elsewhere. ", h("button", {
          type: "button", class: "btn", onclick: () => {
            if (saving || signal.aborted) return;
            settings.update(latest, true);
            notice.textContent = "Triggers updated. Check the changes before saving.";
            notice.focus();
          },
        }, "Review changes"));
        for (const line of rows.querySelectorAll(".next")) setText(line, "Check updated settings");
      } else {
        replace(updateNotice);
        const zoneChanged = latest.schedule?.tz !== data.schedule?.tz;
        data = { ...data, schedule: latest.schedule };
        const { label, times } = scheduleTimes(data, store.get().vault?.tz);
        setText(rows.querySelector(".trigger-timezone")!, "Time zone · " + label);
        for (const row of rows.querySelectorAll<HTMLElement>("[data-trigger-id]")) {
          const t = data.def.triggers?.find(t => t.id === row.dataset.triggerId);
          if (!t) continue;
          setText(row.querySelector(".next")!, runLabel(data, t, times.get(t.id)));
          const zone = row.querySelector(".trigger-zone");
          if (zone) setText(zone, " · " + label);
        }
        if (zoneChanged) refreshDraft?.(data);
      }
      syncHistory(other?.threads);
    } catch {
      if (signal.aborted || gen !== generation) return;
      replace(updateNotice, "Couldn’t refresh triggers. ", h("button", {
        type: "button", class: "btn", onclick: () => void refresh(),
      }, "Retry"));
    }
  };
  signal.addEventListener("abort", store.on(["eventCursor"], () => void refresh()), { once: true });
  const closeForm = () => {
    refreshDraft = undefined;
    replace(form);
    form.classList.add("hidden");
    start.classList.remove("hidden");
    start.focus();
  };
  const start = h("button", {
    type: "button", class: "btn add-trigger",
    onclick: () => {
      start.classList.add("hidden");
      refreshDraft = openTriggerForm(form, data, async t => {
        if (await save([...(data.def.triggers ?? []), t])) {
          closeForm();
          toast("Trigger added");
        }
      }, closeForm);
    },
  }, icon("plus", 16), "Add trigger");

  async function save(next: Trigger[], focusId?: string): Promise<boolean> {
    if (saving || !host.isConnected || !canEditSharedBotSettings(store.get().user)) return false;
    const path = `/api/bots/${data.id}`;
    const version = data.version;
    saving = true;
    rows.setAttribute("aria-busy", "true");
    const controls = rows.querySelectorAll<HTMLButtonElement>("button:enabled");
    for (const control of controls) control.disabled = true;
    form.inert = true;
    notice.textContent = "";
    try {
      const result = await api.patch<BotDetail>(path, { triggers: next, if_version: version });
      if (!host.isConnected) return false;
      settings.update(result);
      if (focusId) rows.querySelector<HTMLButtonElement>(`[data-trigger-id="${CSS.escape(focusId)}"] .switch`)?.focus({ preventScroll: true });
      else if (form.classList.contains("hidden")) start.focus({ preventScroll: true });
      void loadState().catch(fail);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        try {
          const latest = await api.get<BotDetail>(path);
          if (!host.isConnected) return false;
          settings.update(latest, true);
          notice.textContent = latest.version === version
            ? "The settings file changed and Peers is still reading it. Try again shortly."
            : "Settings changed elsewhere. Check the updated triggers before trying again.";
          notice.focus();
        } catch (error) { fail(error); }
      } else fail(err);
      return false;
    } finally {
      saving = false;
      for (const control of controls) control.disabled = false;
      form.inert = false;
      rows.removeAttribute("aria-busy");
    }
  }

  void settings.snapshot.then(() => {
    const canEdit = canEditSharedBotSettings(store.get().user);
    notice.tabIndex = -1;
    replace(host, notice, updateNotice, rows, canEdit ? start : null, canEdit ? form : null);
    settings.onChange(latest => {
      // A delayed PATCH (or a review of an earlier snapshot) can arrive
      // after the event for a *newer* edit. That cursor won't fire twice.
      // Recheck replaced snapshots, including any read cancelled below.
      const recheck = !!data || openingCursor !== store.get().eventCursor;
      generation++;
      replace(updateNotice);
      data = latest;
      refreshDraft?.(latest);
      const triggers = latest.def.triggers ?? [];
      const { label, times } = scheduleTimes(latest, store.get().vault?.tz);
      const expanded = new Set([...rows.querySelectorAll("details[open]")].map(el => el.parentElement?.dataset.triggerId));
      replace(rows,
        h("div", { class: "perm-line" }, icon("clock", 14), h("span", { class: "trigger-timezone" }, `Time zone · ${label}`)),
        triggers.length
          ? triggers.map(t => triggerRow(data, t, times.get(t.id), label, expanded.has(t.id), canEdit ? save : undefined))
          : h("p", { class: "muted" }, "No triggers yet."));
      syncHistory();
      if (recheck) void refresh();
    });
  }).catch(() => replace(host, h("p", { class: "muted" }, "Couldn’t load triggers. Reopen the agent to try again.")));
  return host;
}
