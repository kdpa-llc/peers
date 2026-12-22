/** Contract 30. The editor is local to one reviewed version of one task. */
import type { OrgDateEdit } from "../../src/vault/agenda.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { extractIsoDate, formatAbsoluteDate, parseIsoDateParts, shiftIsoDate } from "../lib/tasks.ts";
import { store } from "../state.ts";
import type { TaskView } from "../types.ts";
import { openModal } from "./common.ts";
import { holdSheetBackground } from "./sheet-motion.ts";

const fields = ["scheduled", "deadline"] as const;
type Field = typeof fields[number];
const labels = { scheduled: "Scheduled", deadline: "Deadline" };

export function openTaskDates(task: TaskView, today: string, save: (changes: OrgDateEdit) => void): void {
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const sheet = previous?.closest<HTMLElement>(".rt-sheet") ?? document.querySelector<HTMLElement>(".rt-sheet");
  const changes = h("div", { class: "rt-plan-summary", role: "status", "aria-live": "polite" });
  const reset = h("button", { type: "button", class: "rt-plan-quiet" }, "Reset");
  const commit = h("button", { type: "button", class: "btn primary", disabled: true }, "Save dates");
  const tomorrow = shiftIsoDate(today, 1);
  const original = (key: Field) => extractIsoDate(task[key]) ?? "";

  const controls = fields.map(key => {
    const label = labels[key];
    const id = "rt-date-" + key;
    const input = h("input", {
      type: "date", id, name: key, value: original(key), min: "0100-01-01", max: "9999-12-31",
      "aria-describedby": id + "-context",
    });
    const set = (iso: string): void => { input.value = iso; update(); };
    const clear = h("button", { type: "button", class: "rt-plan-quiet",
      "aria-label": "Clear " + (key === "scheduled" ? "scheduled date" : "deadline"),
      onclick: () => set("") }, "Clear");
    input.addEventListener("input", () => update());
    input.addEventListener("change", () => update());
    const hint = task[key] ? "Current · " + task[key] : key === "scheduled" ? "When you plan to work" : "When the task is due";
    const quick = (iso: string, text: string) => h("button", {
      type: "button", class: "rt-plan-quick", "aria-label": label + " · " + text + ", " + formatAbsoluteDate(iso, today),
      onclick: () => set(iso),
    }, text);
    return { key, input, clear, field: h("div", { class: "rt-plan-field" },
      h("div", { class: "rt-plan-label" }, h("label", { for: id }, label),
        quick(today, "Today"), quick(tomorrow, "Tomorrow")),
      h("div", { class: "rt-plan-input" }, input, clear),
      h("span", { id: id + "-context", class: "rt-plan-hint" }, hint)) };
  });

  function update(): OrgDateEdit | undefined {
    const current = store.get().tasks?.tasks.find(t => t.path === task.path && t.line === task.line && t.title === task.title);
    const stale = !task.source_hash || current?.source_hash !== task.source_hash;
    const edit: OrgDateEdit = {};
    const review: string[] = [];
    let valid = true;
    let timed = false;
    for (const { key, input, clear } of controls) {
      const iso = input.value;
      clear.disabled = !iso && !input.validity.badInput;
      if (!input.validity.valid || (iso && !parseIsoDateParts(iso)) || (task[key] !== undefined && !original(key))) {
        valid = false;
      } else if (iso !== original(key)) {
        edit[key] = iso || null;
        review.push(labels[key] + (iso ? " → " + formatAbsoluteDate(iso, today) : " removed"));
        if (!iso && /\d:\d|\+\d|-[0-9]+[hdwmy]/.test(task[key] ?? "")) timed = true;
      }
    }
    const [start, due] = controls.map(c => c.input.value);
    const warning = stale ? "The task changed. Reopen it to review the latest dates."
      : !valid ? "Check the dates or open the source to review the original."
      : timed ? "Clearing a date also removes its time, repeat and warning settings."
      : start && due && start > due ? "The scheduled date is after the deadline." : "";
    changes.classList.toggle("is-warning", !!warning);
    replace(changes, warning || (review.length ? review.join(" · ") : "Choose either date or set both."));
    reset.disabled = !review.length && valid;
    commit.disabled = stale || !valid || !review.length;
    return commit.disabled ? undefined : edit;
  }

  reset.onclick = () => {
    for (const { key, input } of controls) input.value = original(key);
    update();
  };
  const panel = h("div", { class: "rt-plan" });
  let release = () => {};
  let unsubscribe = () => {};
  const closeEditor = openModal(close => {
    commit.onclick = () => {
      const edit = update();
      if (!edit) return;
      close();
      save(edit);
    };
    panel.append(
      h("div", { class: "rt-plan-head" }, icon("calendar", 20), h("h3", null, "Plan dates"), reset),
      h("p", { class: "rt-plan-title" }, task.title),
      ...controls.map(c => c.field), changes,
      h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: close }, "Cancel"), commit),
    );
    update();
    return panel;
  }, { label: "Plan dates", onClose: () => {
    unsubscribe();
    release();
    if (sheet?.isConnected) sheet.inert = false;
    if (previous?.isConnected) previous.focus({ preventScroll: true });
  } });
  release = holdSheetBackground(panel);
  if (sheet) sheet.inert = true;
  unsubscribe = store.on(["route", "needsPairing", "tasks"], s => {
    if (s.needsPairing || s.route.view !== "tasks") closeEditor();
    else update();
  });
}
