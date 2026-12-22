/** The calendar is shared by the Home preview and the existing checked Tasks flow. */
import { taskAgenda, type AgendaRange, type AgendaRow, type HomeAgenda } from "../../src/vault/agenda.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { formatAbsoluteDate, shiftIsoDate, taskRef } from "../lib/tasks.ts";
import { botById, go } from "../state.ts";
import type { TaskView } from "../types.ts";
import { crew } from "./crew.ts";

export type AgendaData = ReturnType<typeof taskAgenda<TaskView>>;
type Choose = (range: AgendaRange) => void;
const week: AgendaRange = { agenda: "week" };
const countLabel = (n: number) => n + (n === 1 ? " task" : " tasks");

export function agendaDates(row: AgendaRow<TaskView>, today: string): string {
  const date = (iso: string) => iso === today ? "today" : formatAbsoluteDate(iso, today);
  const due = row.deadline ? "Due " + date(row.deadline) : "";
  const plan = row.scheduled ? "Scheduled " + date(row.scheduled) : "";
  return (row.date === row.scheduled ? [plan, due] : [due, plan]).filter(Boolean).join(" · ");
}

function reviewLinks(
  counts: Pick<HomeAgenda<TaskView>, "deadlines" | "scheduled" | "next">,
  choose: Choose, active?: AgendaRange["agenda"],
): HTMLElement | null {
  const links = ([
    ["deadlines", "Past deadlines"], ["scheduled", "Past schedules"], ["next", "Undated NEXT"],
  ] as const).flatMap(([agenda, label]) => {
    const n = counts[agenda];
    if (!n && agenda !== active) return [];
    const on = agenda === active;
    return [h("button", {
      type: "button", class: "ra-review", dataset: { agenda },
      "aria-pressed": active ? String(on) : undefined, onclick: () => choose(on ? week : { agenda }),
    }, h("span", { class: "ra-number" }, n), " ",
      h("span", { class: "ra-review-label" }, n === 1 && agenda !== "next" ? label.slice(0, -1) : label))];
  });
  return links.length ? h("div", { class: "ra-reviews", role: "group", "aria-label": "Review open tasks" }, links) : null;
}

export function homeAgendaCard(
  data: HomeAgenda<TaskView>, total: number, fileLimit: number | undefined,
  open: (task: TaskView, range: AgendaRange) => void,
): HTMLElement | null {
  if (!data.listed && !fileLimit) return null;
  const limited = !!fileLimit || data.listed < total;
  const choose: Choose = range => go({ view: "tasks", ...range });
  const rows = taskAgenda(data.preview, data.today);
  const suggestions = !data.week && data.next > 0;
  const preview = suggestions ? rows.next : rows.week;
  const title = data.week ? countLabel(data.week) + " in the next 7 days"
    : suggestions ? "No dates in the next 7 days · Next actions" : "No tasks dated in the next 7 days";
  const weekLink = h("button", {
    type: "button", class: "ra-week-link", dataset: { focus: "home:agenda" },
    onclick: () => choose(week),
  }, h("span", null, title), icon("chevronRight", 17));
  let shownDate: string | undefined;
  return h("section", { class: "card next-actions ra-home", "aria-label": "Agenda" },
    h("div", { class: "card-head" },
      h("h2", { class: "sec" }, "Agenda"),
      h("button", {
        type: "button", class: "btn quiet small", dataset: { focus: "home:next:all" },
        onclick: () => choose({}),
      }, fileLimit ? "View tasks" : "All " + countLabel(total))),
    h("div", { class: "room-list" },
    // Undated suggestions need their reason first. Dated rows speak for themselves.
    suggestions ? weekLink : null,
    preview.map(row => {
      const t = row.task;
      const ref = taskRef(t);
      const bot = botById(t.bot_id);
      const status = [agendaDates(row, data.today), t.todo && !["NEXT","TODO"].includes(t.todo) ? t.todo : null, ref].filter(Boolean);
      const [weekday, day] = row.date ? formatAbsoluteDate(row.date, data.today).split(" ") : [];
      // One date block opens each day. The other rows of that day line up below it.
      const repeats = !!row.date && row.date === shownDate;
      shownDate = row.date;
      return h("button", {
        type: "button", class: ["ra-opening", row.date === data.today && "is-today", repeats && "is-same-day"],
        dataset: { focus: "home:task:" + t.path + ":" + t.line },
        onclick: () => open(t, suggestions ? { agenda: "next" } : week),
      },
      repeats ? h("span", { class: "ra-stamp is-blank", "aria-hidden": "true" })
        : row.date ? h("span", { class: "ra-stamp", "aria-hidden": "true" }, weekday, h("strong", null, day))
        : h("span", { class: "ra-stamp" }, icon("arrow", 19)),
      h("span", { class: "ra-subject" }, h("strong", null, t.title),
        h("span", { class: "ra-meta" }, bot ? crew(bot, 18) : null, t.bot, status.length ? " · " + status.join(" · ") : null)),
      icon("chevronRight", 17));
    }),
    suggestions ? null : weekLink,
    reviewLinks(data, choose)),
    limited ? h("p", { class: "ra-caption" }, fileLimit
      ? "From " + data.listed + " tasks in the most recent " + fileLimit.toLocaleString("en-US") + " files checked."
      : "Based on the first " + data.listed + " of " + total + " open tasks.") : null);
}

export function agendaGroups(data: AgendaData, range: AgendaRange, today: string) {
  const rows = data[range.agenda ?? "week"];
  const groups: { id: string; label: string; tasks: TaskView[] }[] = [];
  for (const row of rows) {
    const id = row.date ?? "next";
    const label = !row.date ? "Next actions without dates" : (row.date === today ? "Today · " : "") + formatAbsoluteDate(row.date, today);
    const last = groups.at(-1);
    if (last?.id === id) last.tasks.push(row.task);
    else groups.push({ id, label, tasks: [row.task] });
  }
  return groups;
}

/** Render an accessible short week. Distinct days may refer to the same task. */
export function agendaControls(
  range: AgendaRange, data: AgendaData | undefined, today: string, choose: Choose,
): HTMLElement {
  const mode = range.agenda;
  const modes = h("div", { class: "ra-modes", role: "group", "aria-label": "Task view" },
    h("button", { type: "button", "aria-pressed": String(!mode), dataset: { agenda: "list" },
      onclick: () => { if (mode) choose({}); } }, icon("roomsTasks", 18), "List"),
    h("button", { type: "button", "aria-pressed": String(!!mode), dataset: { agenda: "week" },
      onclick: () => choose(week) }, icon("calendar", 18), "Agenda"));
  if (!mode || !data) return modes;
  const first = data.days[0]!.iso;
  const last = data.days[6]!.iso;
  const date = (iso: string) => formatAbsoluteDate(iso, today).slice(4);
  const advance = (step: number) => {
    const from = shiftIsoDate(first, step);
    return h("button", {
      type: "button", class: "ra-nav", dataset: { agenda: step > 0 ? "forward" : "back" },
      "aria-label": step > 0 ? "Next seven days" : "Previous seven days",
      disabled: from < "0100-01-01" || from > "9999-12-25" || from.length !== 10,
      onclick: () => choose(from === today ? week : { ...week, from }),
    }, icon(step > 0 ? "chevronRight" : "chevronLeft", 19));
  };
  const days = data.days.map(({ iso, count }) => {
    const selected = mode === "week" && iso === range.day;
    const label = formatAbsoluteDate(iso, today);
    const [weekday, day] = label.split(" ");
    const name = (iso === today ? "Today, " : "") + label + ", " + countLabel(count);
    return h("button", {
      type: "button", class: ["ra-day", iso === today && "is-today", count > 0 && "has-work"],
      dataset: { agenda: iso }, "aria-pressed": String(selected),
      "aria-current": iso === today ? "date" : undefined, "aria-label": name, title: name,
      onclick: () => choose({ ...week, from: first, ...(!selected ? { day: iso } : {}) }),
    }, h("span", null, weekday), h("strong", null, day), h("span", { class: "ra-quantity" }, count || "–"));
  });
  const review = reviewLinks({ deadlines: data.deadlines.length, scheduled: data.scheduled.length, next: data.next.length }, choose, mode);
  const showRange = () => choose(first === today ? week : { ...week, from: first });
  return h("div", { class: "ra-calendar" }, modes,
    h("div", { class: "ra-strip" },
      h("div", { class: "ra-heading" }, advance(-7),
        h("button", { type: "button", class: "ra-range", dataset: { agenda: "range" }, onclick: showRange,
          "aria-label": "Show all seven days, " + date(first) + " to " + date(last) },
        date(first) + " – " + date(last)),
        h("button", { type: "button", class: "ra-today", dataset: { agenda: "today" },
          onclick: () => choose({ ...week, from: today, day: today }) }, "Today"), advance(7)),
      h("div", { class: "ra-days", role: "group", "aria-label": "Choose a date" },
        days, h("button", { type: "button", class: "ra-full-week", dataset: { agenda: "full" }, onclick: showRange }, "All 7")),
      review));
}
