/** Memory and instructions share the same comparison. Rebuilding Setup must
 * preserve both the draft and the text it started from (contracts #5, #38). */
import { api, ApiError } from "../lib/api.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { appendedMemory, EMPTY_MEMORY, includeMemoryLines } from "../lib/memory.ts";
import { canEditSharedBotSettings } from "../lib/team.ts";
import { fail, loadState, store, toast } from "../state.ts";
import type { BotDetail, BotStatus } from "../types.ts";
import type { AgentSettings } from "./agent-review.ts";
import { skeletonLines, withButtonLoading } from "./common.ts";

type Markdown = (text: string) => HTMLElement;
type Memory = { version?: string; text: string; path: string };

export function agentInstructions(settings: AgentSettings, markdown: Markdown): HTMLElement {
  const editor = textEditor<BotDetail>({
    name: "Instructions", markdown, text: d => d.def.instructions ?? "",
    empty: "No instructions yet. The agent follows its folder's purpose.",
    read: d => api.get("/api/bots/" + d.id),
    write: (d, instructions) => api.patch("/api/bots/" + d.id, { instructions, if_version: d.version }),
    apply: (d, reload) => settings.update(d, reload),
  });
  settings.onChange(editor.update);
  return editor.host;
}

export function agentMemory(bot: BotStatus, markdown: Markdown): HTMLElement {
  const host = h("div", { class: "tab-scroll field" },
    skeletonLines(["92%", "78%", "64%"], { compact: true, label: "Loading memory" }));
  const path = "/api/bots/" + bot.id + "/memory";
  const read = () => api.get<Memory>(path);
  const edit = canEditSharedBotSettings(store.get().user);
  const load = async (): Promise<void> => {
    try {
      const first = await read();
      const editor = textEditor<Memory>({
        name: "Memory", markdown, text: d => d.text,
        empty: bot.name + " has not written anything down yet. Say “remember …” in a conversation"
          + (edit ? ", or add it here." : "."),
        read, write: (d, text) => api.put(path, { text, if_version: d.version }),
      });
      editor.update(first);
      replace(host, editor.host,
        h("span", { class: "hint memory-path" }, "Kept in " + first.path + ". The agent reads it at the start of every conversation."));
    } catch {
      replace(host, h("p", { role: "status" }, "Couldn’t load memory."),
        h("button", { type: "button", class: "btn", onclick: (e: Event) =>
          void withButtonLoading(e.currentTarget as HTMLButtonElement, load, "Loading…") }, "Retry"));
    }
  };
  void load();
  return host;
}

function textEditor<T extends { version?: string }>(field: {
  name: "Instructions" | "Memory"; markdown: Markdown; text: (d: T) => string; empty: string;
  read: (d: T) => Promise<T>; write: (d: T, text: string) => Promise<T>;
  apply?: (d: T, reload: boolean) => void;
}) {
  const memory = field.name === "Memory";
  const host = h("div", { class: "agent-text" });
  const notice = h("div", { class: "instructions-notice", role: "status", tabindex: -1 });
  const area = h("textarea", { rows: 8, "aria-label": field.name });
  const limit = memory ? 200000 : 20000;
  const lengthWarning = h("span", { class: "hint", role: "status", id: "limit-" + field.name });
  function checkLength() {
    // Keep the entire paste. A maxlength attribute can silently truncate it.
    const excess = area.value.length - limit;
    lengthWarning.textContent = excess > 0 ? "Shorten by " + excess.toLocaleString() + (excess === 1 ? " character." : " characters.") : "";
    area.setCustomValidity(lengthWarning.textContent);
    area.setAttribute("aria-invalid", String(excess > 0));
    area.setAttribute("aria-describedby", lengthWarning.id);
  }
  area.addEventListener("input", checkLength);
  const actions = h("div", { class: "instructions-actions" });
  let current: T;
  let original: string | undefined;
  const saved = () => field.text(current);
  const apply = field.apply ?? update;

  function view(): void {
    original = undefined;
    const text = saved();
    const edit = canEditSharedBotSettings(store.get().user)
      ? h("button", {
        type: "button", class: "btn small", onclick: () => {
          original = saved();
          area.value = original || (memory ? EMPTY_MEMORY : "");
          replace(host, notice, area, lengthWarning, actions);
          checkLength();
          compare();
          area.focus();
        },
      }, icon("edit", 13), "Edit") : null;
    const refresh = memory ? h("button", {
      type: "button", class: "btn small quiet",
      onclick: () => void withButtonLoading(refresh!, async () => {
        try {
          const latest = await field.read(current);
          if (refresh?.isConnected) update(latest);
        } catch (err) { fail(err); }
      }, "Reading…"),
    }, icon("refresh", 14), "Refresh") : null;
    replace(host,
      h("div", { class: "instructions-view" }, text.trim() ? field.markdown(text) : h("span", { class: "muted" }, field.empty)),
      h("div", { class: "agent-text-tools" }, edit, refresh));
  }

  function compare(message?: string): void {
    const displayed = saved();
    const changed = original !== displayed;
    const lines = memory && changed ? appendedMemory(original!, displayed) : undefined;
    const copy = (text: string) => h("div", { class: "instructions-saved", dir: "auto", tabindex: 0 }, text);
    const full = copy(displayed || "No " + field.name.toLowerCase() + " saved.");
    const include = lines ? h("button", {
      type: "button", class: "btn small", onclick: () => {
        if (area.readOnly || !include?.isConnected) return;
        const combined = includeMemoryLines(area.value, lines, original!);
        if (combined.length > limit) {
          compare("Shorten your draft to make room for the new lines.");
          notice.focus();
          return;
        }
        area.value = combined;
        checkLength();
        original = displayed;
        compare("New lines included. Check your draft before saving.");
        area.focus();
        area.setSelectionRange(combined.length, combined.length);
        area.scrollTop = area.scrollHeight;
      },
    }, icon("plus", 14), "Include new lines") : null;
    replace(notice,
      message ? h("p", null, message) : null,
      changed ? [
        h("strong", null, field.name + " changed elsewhere"),
        lines ? [copy(lines), h("details", null, h("summary", null, "Full saved memory"), full), include] : full,
        h("strong", null, "Your draft"),
      ] : null);
    const cancel = h("button", { type: "button", class: "btn small", onclick: view }, changed ? "Use saved" : "Cancel");
    const save = h("button", {
      type: "button", class: "btn small primary",
      onclick: () => void withButtonLoading(save, async () => {
        if (!save.isConnected || !canEditSharedBotSettings(store.get().user)) return;
        if (!area.reportValidity()) { area.focus(); return; }
        area.readOnly = cancel.disabled = true;
        if (include) include.disabled = true;
        const version = current.version;
        try {
          const result = await field.write(current, area.value);
          if (!host.isConnected) return;
          original = undefined;
          apply(result, false);
          toast(field.name + " saved");
          void loadState().catch(fail);
        } catch (err) {
          if (!host.isConnected) return;
          if (!(err instanceof ApiError && err.status === 409)) { fail(err); return; }
          try {
            const latest = await field.read(current);
            if (!host.isConnected) return;
            apply(latest, true);
            compare(memory && original === saved() ? "The memory file changed. Check your draft before saving again."
              : latest.version === version ? "Peers is still reading the changed file. Try again shortly."
              : original === saved() ? "Other settings changed. Check them before saving again." : undefined);
            notice.focus();
            notice.scrollIntoView({ block: "start" });
          } catch (error) { fail(error); }
        } finally {
          area.readOnly = cancel.disabled = false;
          if (include) include.disabled = false;
          // An update during a failed save can also change the comparison.
          if (save.isConnected && displayed !== saved()) compare();
        }
      }, "Saving…"),
    }, changed ? "Replace saved" : "Save");
    replace(actions, cancel, save);
  }

  function update(latest: T): void {
    const previous = current && saved();
    current = latest;
    if (original === undefined) {
      if (!host.firstChild || area.parentNode === host || previous !== saved()) view();
    } else if (!area.readOnly && previous !== saved()) compare();
  }
  return { host, update };
}
