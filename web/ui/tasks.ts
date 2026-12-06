/** Tasks screen and shared task row (SPEC S3.6, S4.5, LOOK L4.8). */
import { h, replace } from "../lib/dom.ts";
import { dueLabel, taskTag } from "../lib/tasks.ts";
import { botById, fail, go, loadTasks, selectBot, store } from "../state.ts";
import type { TaskView } from "../types.ts";
import { skeletonLines } from "./common.ts";
import { crew } from "./crew.ts";
import { scrollToLine } from "./page.ts";

type FilterId = "next" | "week" | "waiting" | "all";
type FilterDef = { id: FilterId; label: string; match: (task: TaskView, weekEnd: string) => boolean };

const FILTERS: readonly FilterDef[] = [
  { id: "next", label: "Next", match: (t) => t.todo?.toUpperCase() === "NEXT" },
  { id: "week", label: "Due this week", match: (t, weekEnd) => Boolean(t.date && t.date <= weekEnd) },
  { id: "waiting", label: "Waiting", match: (t) => t.todo?.toUpperCase() === "WAITING" || t.todo?.toUpperCase() === "HOLD" },
  { id: "all", label: "All", match: () => true },
];

/** Active filter choice while the app stays open; null picks the first non-empty filter. */
let chosenFilter: FilterId | null = null;

function datePlusDays(now: Date, days: number): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function taskRow(task: TaskView, opts: { showAgent?: boolean } = {}): HTMLElement {
  const showAgent = opts.showAgent !== false;
  const tag = taskTag(task.todo);
  const due = dueLabel(task.date, new Date());
  const bot = botById(task.bot_id);
  return h("button", {
    class: "task-row",
    type: "button",
    onclick: () => {
      go({ view: "page", path: task.path });
      scrollToLine(task.path, task.line);
    },
  },
    h("span", { class: "task-ring", "aria-hidden": "true" }),
    tag ? h("span", { class: ["tag", tag.tone || undefined] }, tag.text) : null,
    h("span", { class: "t" }, task.title),
    showAgent ? h("span", { class: "where" }, crew(bot, 22), bot?.name ?? task.bot) : null,
    due ? h("span", { class: ["due", due.overdue && "overdue"] }, due.text) : null);
}

type TaskGroup = { bot_id: string; bot: string; tasks: TaskView[] };

function groupByAgent(tasks: TaskView[]): TaskGroup[] {
  const order: TaskGroup[] = [];
  const map = new Map<string, TaskGroup>();
  for (const t of tasks) {
    let g = map.get(t.bot_id);
    if (!g) {
      g = { bot_id: t.bot_id, bot: t.bot, tasks: [] };
      map.set(t.bot_id, g);
      order.push(g);
    }
    g.tasks.push(t);
  }
  return order;
}

function openGroupOwner(group: TaskGroup): void {
  const bot = botById(group.bot_id);
  if (bot) {
    selectBot(bot.id);
    if (bot.front) go({ view: "page", path: bot.front });
    else go({ view: "bot", id: bot.id });
    return;
  }
  const first = group.tasks[0];
  if (first) go({ view: "page", path: first.path });
}

function tasksSkeleton(): Node {
  return h("div", { class: "tasks-view tasks-skeleton" },
    h("h1", null, "Tasks"),
    h("div", { class: "task-groups" },
      h("section", { class: "card" },
        skeletonLines(["78%", "92%", "64%"], { title: true, label: "Loading tasks" })),
      h("section", { class: "card", "aria-hidden": "true" },
        skeletonLines(["84%", "70%"], { title: true }))));
}

export function renderTasks(): Node {
  const s = store.get();
  const data = s.tasks;
  if (!data) {
    if (s.tasksError) {
      return h("div", { class: "tasks-view" },
        h("h1", null, "Tasks"),
        h("section", { class: "card", role: "alert" },
          h("p", { class: "muted", style: { margin: "0 0 var(--sp-4)" } }, s.tasksError),
          h("button", {
            type: "button",
            class: "btn primary",
            onclick: () => {
              store.set({ tasksError: null });
              void loadTasks().catch(fail);
            },
          }, "Try again")));
    }
    void loadTasks().catch(fail);
    return tasksSkeleton();
  }

  if (data.tasks.length === 0) {
    return h("div", { class: "tasks-view" },
      h("h1", null, "Tasks"),
      h("p", { class: "tasks-empty" }, "No open tasks. Tasks are checkboxes in Markdown pages and TODO headings in Org pages."));
  }

  const weekEnd = datePlusDays(new Date(), 7);
  const buckets = new Map<FilterId, TaskView[]>();
  for (const f of FILTERS) {
    buckets.set(f.id, data.tasks.filter((t) => f.match(t, weekEnd)));
  }

  if (chosenFilter === null) {
    const firstNonEmpty = FILTERS.find((f) => (buckets.get(f.id)?.length ?? 0) > 0);
    chosenFilter = firstNonEmpty?.id ?? "all";
  }

  const root = h("div", { class: "tasks-view" });
  const chipsHost = h("div", { class: "chips", role: "radiogroup", "aria-label": "Filter tasks" });
  const groupsHost = h("div", { class: "task-groups" });

  const renderFiltered = (): void => {
    const current = chosenFilter ?? "all";
    const chipButtons = FILTERS.map((f, idx) => {
      const count = buckets.get(f.id)?.length ?? 0;
      const checked = f.id === current;
      const btn = h("button", {
        class: "chip",
        type: "button",
        role: "radio",
        dataset: { tap: "extended" },
        "aria-checked": checked ? "true" : "false",
        onclick: () => {
          chosenFilter = f.id;
          renderFiltered();
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const nextIdx = (idx + (e.key === "ArrowRight" ? 1 : -1) + FILTERS.length) % FILTERS.length;
          chosenFilter = FILTERS[nextIdx]!.id;
          renderFiltered();
          chipsHost.querySelectorAll<HTMLButtonElement>("button.chip")[nextIdx]?.focus();
        },
      }, h("span", null, f.label), h("span", { class: "count" }, String(count))) as HTMLButtonElement;
      return btn;
    });
    replace(chipsHost, chipButtons);

    const visible = buckets.get(current) ?? [];
    if (!visible.length) {
      replace(groupsHost, h("p", { class: "tasks-empty" }, "No tasks in this view."));
      return;
    }
    const groups = groupByAgent(visible);
    replace(groupsHost, groups.map((group) => {
      const bot = botById(group.bot_id);
      return h("section", { class: "card" },
        h("button", {
          class: "task-group",
          type: "button",
          onclick: () => openGroupOwner(group),
        }, crew(bot, 22), bot?.name ?? group.bot),
        group.tasks.map((task) => taskRow(task, { showAgent: false })));
    }));
  };

  renderFiltered();
  root.append(h("h1", null, "Tasks"), chipsHost, groupsHost);
  if (data.truncated) {
    root.append(h("p", { class: "tasks-more" }, `Showing the first ${data.tasks.length} of ${data.total}.`));
  }
  return root;
}
