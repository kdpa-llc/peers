/** Tasks screen with rapid single & bulk triage, plus shared Home task row (SPEC S3.6, S4.5, LOOK L4.8). */
import { ApiError, api } from "../lib/api.ts";
import { h, isTyping, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { roomTools } from "./rooms-tools.ts";
import { dueLabel, isOrgHeadingTask, matchesTaskQuery, postponePresets, taskKey, taskTag } from "../lib/tasks.ts";
import { botById, fail, go, loadTasks, loadToday, selectBot, store, toast } from "../state.ts";
import type { TaskView } from "../types.ts";
import { confirmDialog, openMenu, openModal, skeletonLines, type MenuItem } from "./common.ts";
import { crew } from "./crew.ts";
import { scrollToLine } from "./page.ts";
import { renderRoomsTasks } from "./rooms-tasks.ts";

type FilterId = "next" | "week" | "waiting" | "all";
type FilterDef = { id: FilterId; label: string; match: (task: TaskView, weekEnd: string) => boolean };
type TaskActionKind = "done" | "delete" | "postpone" | "state";
type TasksPayload = { tasks: TaskView[]; total: number; truncated: boolean };
type UndoEntry = { path: string; n: number; hash: string };
type UndoRecord = { entries: UndoEntry[]; label: string };

type ActionResponse = {
  ok: true;
  path: string;
  hash: string;
  changed: boolean;
  previous_version?: number;
  repeated?: boolean;
  next_date?: string;
  tasks: TasksPayload;
};

type BatchResponse = {
  ok: true;
  applied: number;
  repeated: number;
  needs_confirm: { path: string; line: number; title: string; message: string; detail: string }[];
  failed: { path: string; line: number; title: string; error: string }[];
  undo: UndoEntry[];
  tasks: TasksPayload;
};

const FILTERS: readonly FilterDef[] = [
  { id: "all", label: "All", match: () => true },
  { id: "next", label: "Next", match: (t) => t.todo?.toUpperCase() === "NEXT" },
  { id: "week", label: "This week", match: (t, weekEnd) => Boolean(t.date && t.date <= weekEnd) },
  { id: "waiting", label: "Waiting", match: (t) => t.todo?.toUpperCase() === "WAITING" || t.todo?.toUpperCase() === "HOLD" },
];

const STATUS_OPTIONS: readonly { todo: string; label: string }[] = [
  { todo: "NEXT", label: "Next" },
  { todo: "TODO", label: "To do" },
  { todo: "WAITING", label: "Waiting" },
  { todo: "HOLD", label: "On hold" },
  { todo: "SOMEDAY", label: "Someday" },
];

/** Active filter choice while the app stays open; null picks the first non-empty filter. */
let chosenFilter: FilterId | null = null;
let searchQuery = "";
let selectedAgentId = "";
let selectMode = false;
const selectedKeys = new Set<string>();
const collapsedGroups = new Set<string>();
const busyKeys = new Set<string>();
let focusedKey: string | null = null;
let lastSelectedKey: string | null = null;
let lastUndo: UndoRecord | null = null;

/** Serializes task mutations so rapid clicks on the same file never race. */
let actionQueue: Promise<void> = Promise.resolve();

type ActiveViewApi = {
  root: HTMLElement;
  searchInput: HTMLInputElement;
  visibleTasks: () => TaskView[];
  redraw: () => void;
  focusRow: (key: string) => void;
  anchorForKey: (key: string) => HTMLElement | null;
};

let activeView: ActiveViewApi | null = null;
let keyHandlerBound = false;

function datePlusDays(now: Date, days: number): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function enqueue(fn: () => Promise<void>): Promise<void> {
  const next = actionQueue.then(fn, fn);
  actionQueue = next.catch(() => {});
  return next;
}

/** Shared compact task row used by Home's Next actions card. */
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
    due ? h("span", { class: ["due", due.overdue && "overdue"] }, due.overdue ? `Overdue · ${due.text}` : due.text) : null);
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

function openTaskSource(task: TaskView): void {
  go({ view: "page", path: task.path });
  scrollToLine(task.path, task.line);
}

function anchorFrom(el: HTMLElement | null): { x: number; y: number } {
  if (!el) return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 3) };
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.bottom + 6) };
}

function formatDueHint(iso: string | undefined): string {
  if (!iso) return "";
  return dueLabel(iso, new Date())?.text ?? iso;
}

/** Pick an exact date in a lightweight modal dialog. */
function pickCustomDate(title: string, initialDate?: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value?: string): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openModal((close) => {
      const fallback = initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)
        ? initialDate
        : datePlusDays(new Date(), 1);
      const input = h("input", {
        type: "date",
        value: fallback,
        "aria-label": "Target date",
      }) as HTMLInputElement;
      const submit = (): void => {
        const val = input.value.trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return;
        close();
        done(val);
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); submit(); }
      });
      queueMicrotask(() => input.focus());
      return h("div", null,
        h("h3", null, title),
        h("div", { class: "field" }, h("label", null, "Date"), input),
        h("div", { class: "actions" },
          h("button", { type: "button", class: "btn", onclick: () => { close(); done(undefined); } }, "Cancel"),
          h("button", { type: "button", class: "btn primary", onclick: submit }, "Apply")));
    }, { label: title, onClose: () => done(undefined) });
  });
}

async function runUndo(record: UndoRecord): Promise<void> {
  if (!record.entries.length) return;
  await enqueue(async () => {
    try {
      let restored = 0;
      for (const entry of record.entries) {
        await api.post("/api/file/restore", {
          path: entry.path,
          n: entry.n,
          expect_hash: entry.hash,
        });
        restored++;
      }
      if (lastUndo === record) lastUndo = null;
      await Promise.all([loadTasks(), loadToday().catch(() => {})]);
      toast(restored === 1 ? "Undone" : `Undid changes in ${restored} pages`);
    } catch (err) {
      fail(err);
      await loadTasks().catch(() => {});
    }
  });
}

function advanceFocusFrom(key: string): void {
  if (!activeView) return;
  const visible = activeView.visibleTasks();
  const idx = visible.findIndex((t) => taskKey(t) === key);
  if (idx < 0) return;
  const next = visible[idx + 1] ?? visible[idx - 1];
  focusedKey = next ? taskKey(next) : null;
}

function runSingleAction(
  task: TaskView,
  action: TaskActionKind,
  extra: { date?: string | null; todo?: string; force?: boolean } = {},
): Promise<void> {
  const key = taskKey(task);
  if (action === "done" || action === "delete") advanceFocusFrom(key);
  busyKeys.add(key);
  activeView?.redraw();

  return enqueue(async () => {
    try {
      const res = await api.post<ActionResponse>("/api/tasks/action", {
        path: task.path,
        line: task.line,
        title: task.title,
        action,
        ...(extra.date !== undefined ? { date: extra.date } : {}),
        ...(extra.todo !== undefined ? { todo: extra.todo } : {}),
        ...(extra.force ? { force: true } : {}),
      });
      selectedKeys.delete(key);
      store.set({ tasks: res.tasks, tasksError: null });
      void loadToday().catch(() => {});

      const undo: UndoRecord | null = res.changed && res.previous_version !== undefined
        ? { entries: [{ path: res.path, n: res.previous_version, hash: res.hash }], label: task.title }
        : null;
      if (undo) lastUndo = undo;

      let msg = "Updated";
      if (action === "done") {
        msg = res.repeated
          ? `Repeated to ${formatDueHint(res.next_date)}`
          : "Marked done";
      } else if (action === "delete") {
        msg = "Deleted task";
      } else if (action === "postpone") {
        msg = extra.date === null ? "Cleared date" : `Postponed to ${formatDueHint(extra.date)}`;
      } else if (action === "state") {
        const label = STATUS_OPTIONS.find((s) => s.todo === extra.todo)?.label ?? extra.todo ?? "Updated";
        msg = `Marked ${label}`;
      }
      toast(msg, undo ? { action: { label: "Undo", run: () => void runUndo(undo) } } : undefined);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { needs_confirm?: boolean; detail?: string } | undefined;
        if (action === "delete" && body?.needs_confirm && !extra.force) {
          busyKeys.delete(key);
          activeView?.redraw();
          const ok = await confirmDialog(
            `Delete "${task.title}"?`,
            body.detail ?? err.message,
            "Delete",
            true,
          );
          if (ok) {
            await runSingleAction(task, "delete", { force: true });
          }
          return;
        }
        fail(err);
        await loadTasks().catch(() => {});
        return;
      }
      fail(err);
    } finally {
      busyKeys.delete(key);
      activeView?.redraw();
    }
  });
}

function runBatchAction(
  tasks: TaskView[],
  action: TaskActionKind,
  extra: { date?: string | null; todo?: string; force?: boolean } = {},
): Promise<void> {
  const targets = action === "postpone" || action === "state"
    ? tasks.filter(isOrgHeadingTask)
    : tasks;
  const skippedCheckboxes = tasks.length - targets.length;
  if (!targets.length) {
    toast(action === "postpone"
      ? "Only Org tasks support dates."
      : "Only Org tasks have status tags.");
    return Promise.resolve();
  }

  const keys = targets.map(taskKey);
  for (const k of keys) busyKeys.add(k);
  activeView?.redraw();

  return enqueue(async () => {
    try {
      const res = await api.post<BatchResponse>("/api/tasks/batch", {
        action,
        ...(extra.date !== undefined ? { date: extra.date } : {}),
        ...(extra.todo !== undefined ? { todo: extra.todo } : {}),
        ...(extra.force ? { force: true } : {}),
        items: targets.map((t) => ({ path: t.path, line: t.line, title: t.title })),
      });
      for (const k of keys) selectedKeys.delete(k);
      store.set({ tasks: res.tasks, tasksError: null });
      void loadToday().catch(() => {});

      const undo: UndoRecord | null = res.undo.length
        ? { entries: res.undo, label: `${res.applied} tasks` }
        : null;
      if (undo) lastUndo = undo;

      if (res.applied > 0) {
        const noun = res.applied === 1 ? "1 task" : `${res.applied} tasks`;
        let msg = `Updated ${noun}`;
        if (action === "done") msg = res.repeated > 0 ? `Completed ${noun} (${res.repeated} repeated)` : `Marked ${noun} done`;
        else if (action === "delete") msg = `Deleted ${noun}`;
        else if (action === "postpone") msg = extra.date === null ? `Cleared date on ${noun}` : `Postponed ${noun} to ${formatDueHint(extra.date)}`;
        else if (action === "state") {
          const label = STATUS_OPTIONS.find((s) => s.todo === extra.todo)?.label ?? extra.todo ?? "Updated";
          msg = `Marked ${noun} ${label}`;
        }
        if (skippedCheckboxes > 0) msg += ` · skipped ${skippedCheckboxes} checkbox${skippedCheckboxes === 1 ? "" : "es"}`;
        toast(msg, undo ? { action: { label: "Undo", run: () => void runUndo(undo) } } : undefined);
      } else if (res.failed.length > 0 && res.needs_confirm.length === 0) {
        toast(res.failed[0]!.error, { error: true });
      }

      if (action === "delete" && res.needs_confirm.length > 0 && !extra.force) {
        const count = res.needs_confirm.length;
        const ok = await confirmDialog(
          `Also delete ${count} task${count === 1 ? "" : "s"} with notes?`,
          `${res.needs_confirm.slice(0, 3).map((c) => `• ${c.title} (${c.message})`).join("\n")}${count > 3 ? `\n…and ${count - 3} more` : ""}`,
          `Delete ${count}`,
          true,
        );
        if (ok) {
          const confirmTargets = res.needs_confirm.map((c) => {
            const orig = targets.find((t) => t.path === c.path && t.title === c.title);
            return orig ?? { ...targets[0]!, path: c.path, line: c.line, title: c.title };
          });
          await runBatchAction(confirmTargets, "delete", { force: true });
        }
      }
    } catch (err) {
      fail(err);
      await loadTasks().catch(() => {});
    } finally {
      for (const k of keys) busyKeys.delete(k);
      activeView?.redraw();
    }
  });
}

function openPostponeMenu(
  anchor: HTMLElement | null,
  currentDate: string | undefined,
  onPick: (date: string | null) => void,
): void {
  const presets = postponePresets(new Date());
  const items: MenuItem[] = presets.map((p) => ({
    label: `${p.label} (${p.hint})`,
    icon: "clock",
    run: () => onPick(p.date),
  }));
  items.push("divider");
  items.push({
    label: "Pick a date…",
    icon: "edit",
    run: () => {
      void pickCustomDate("Postpone to date", currentDate).then((picked) => {
        if (picked) onPick(picked);
      });
    },
  });
  if (currentDate !== undefined) {
    items.push({
      label: "Clear date",
      icon: "x",
      run: () => onPick(null),
    });
  }
  openMenu(items, anchorFrom(anchor));
}

function openStatusMenu(
  anchor: HTMLElement | null,
  currentTodo: string | undefined,
  onPick: (todo: string) => void,
): void {
  const current = currentTodo?.toUpperCase();
  const items: MenuItem[] = STATUS_OPTIONS.map((opt) => ({
    label: opt.label,
    checked: current !== undefined ? current === opt.todo : false,
    run: () => onPick(opt.todo),
  }));
  openMenu(items, anchorFrom(anchor));
}

function bindGlobalKeys(): void {
  if (keyHandlerBound) return;
  keyHandlerBound = true;
  document.addEventListener("keydown", (e) => {
    if (roomsEnabled("tasks")) return;
    if (store.get().route.view !== "tasks" || !activeView || !activeView.root.isConnected || activeView.root.closest("[inert]")) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Do not hijack keys while a visible modal, menu, or command palette is open.
    if (document.querySelector(".modal:not(.hidden), .menu:not(.hidden), .palette:not(.hidden)")) return;
    if (isTyping(e.target)) {
      if (e.key === "Escape" && e.target === activeView.searchInput) {
        if (searchQuery) {
          searchQuery = "";
          activeView.searchInput.value = "";
          activeView.redraw();
        } else {
          activeView.searchInput.blur();
        }
        e.preventDefault();
      }
      return;
    }

    if (e.key === "/") {
      e.preventDefault();
      activeView.searchInput.focus();
      activeView.searchInput.select();
      return;
    }
    if (e.key === "z" && lastUndo) {
      e.preventDefault();
      void runUndo(lastUndo);
      return;
    }
    if (e.key === "Escape" && (selectMode || selectedKeys.size > 0 || focusedKey)) {
      e.preventDefault();
      selectMode = false;
      selectedKeys.clear();
      focusedKey = null;
      activeView.redraw();
      return;
    }

    const visible = activeView.visibleTasks();
    if (!visible.length) return;
    const curIdx = focusedKey ? visible.findIndex((t) => taskKey(t) === focusedKey) : -1;

    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = visible[curIdx < 0 ? 0 : Math.min(visible.length - 1, curIdx + 1)]!;
      activeView.focusRow(taskKey(next));
      return;
    }
    if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      const prev = visible[curIdx <= 0 ? 0 : curIdx - 1]!;
      activeView.focusRow(taskKey(prev));
      return;
    }

    const target = curIdx >= 0 ? visible[curIdx]! : visible[0]!;
    const key = taskKey(target);
    if (busyKeys.has(key)) return;

    if (e.key === "d" || e.key === "x") {
      e.preventDefault();
      focusedKey = key;
      void runSingleAction(target, "done");
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      focusedKey = key;
      void runSingleAction(target, "delete");
    } else if (e.key === "p") {
      if (!isOrgHeadingTask(target)) { toast("Only Org tasks support dates."); return; }
      e.preventDefault();
      focusedKey = key;
      openPostponeMenu(activeView.anchorForKey(key), target.date, (date) => {
        void runSingleAction(target, "postpone", { date });
      });
    } else if (e.key === "n" || e.key === "w" || e.key === "u") {
      if (!isOrgHeadingTask(target)) { toast("Only Org tasks have status tags."); return; }
      e.preventDefault();
      focusedKey = key;
      const todo = e.key === "n" ? "NEXT" : e.key === "w" ? "WAITING" : "TODO";
      void runSingleAction(target, "state", { todo });
    } else if (e.key === "s") {
      e.preventDefault();
      selectMode = true;
      if (selectedKeys.has(key)) selectedKeys.delete(key);
      else selectedKeys.add(key);
      lastSelectedKey = key;
      focusedKey = key;
      activeView.redraw();
    } else if (e.key === "Enter" || e.key === "o") {
      if (curIdx < 0) return;
      e.preventDefault();
      openTaskSource(target);
    }
  });
}

function tasksSkeleton(): HTMLElement {
  return h("div", { class: "tasks-view tasks-skeleton" },
    h("h1", null, "Tasks"),
    h("div", { class: "task-groups" },
      h("section", { class: "card" },
        skeletonLines(["78%", "92%", "64%"], { title: true, label: "Loading tasks" })),
      h("section", { class: "card", "aria-hidden": "true" },
        skeletonLines(["84%", "70%"], { title: true }))));
}

type TasksShell = {
  root: HTMLElement;
  update: (data: TasksPayload) => void;
};

const shells = new WeakMap<HTMLElement, TasksShell>();

function agentBranchPrefix(botId: string): string | null {
  const bot = botById(botId);
  if (!bot || !bot.path) return null;
  if (bot.kind === "folder") return `${bot.path}/`;
  if (bot.kind === "page") return `${bot.path.replace(/\.(md|markdown|org)$/i, "")}/`;
  return null;
}

function matchesAgentFilter(task: TaskView, botId: string): boolean {
  if (!botId) return true;
  if (task.bot_id === botId) return true;
  const prefix = agentBranchPrefix(botId);
  return prefix !== null && task.path.startsWith(prefix);
}

/** Open a quick-add task dialog that appends a TODO/NEXT item to an Org or Markdown page. */
function openAddTaskModal(): void {
  const s = store.get();
  const options: { path: string; label: string }[] = [];
  const seen = new Set<string>();
  const addOpt = (path: string | undefined, label: string): void => {
    if (!path || seen.has(path) || !/\.(org|md|markdown)$/i.test(path)) return;
    seen.add(path);
    options.push({ path, label });
  };
  if (s.inbox && /\.(org|md|markdown)$/i.test(s.inbox)) {
    addOpt(s.inbox, `Inbox (${s.inbox})`);
  }
  const activeBots = s.bots
    .filter((b) => !b.archived)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const b of activeBots) {
    const target = b.front ?? (b.kind === "page" ? b.path : undefined);
    if (target) addOpt(target, `${b.name} (${target})`);
  }
  if (!options.length) {
    toast("No writable Org or Markdown page found to add a task.", { error: true });
    return;
  }
  const filterBot = selectedAgentId ? botById(selectedAgentId) : undefined;
  const filterTarget = filterBot?.front ?? (filterBot?.kind === "page" ? filterBot.path : undefined);
  const initialPath = (filterTarget && seen.has(filterTarget)) ? filterTarget : options[0]!.path;

  openModal((close) => {
    const titleInput = h("input", {
      type: "text",
      placeholder: "Order paint samples",
      maxlength: 300,
      "aria-label": "Task title",
    }) as HTMLInputElement;
    const pageSelect = h("select", { "aria-label": "Target page" },
      options.map((o) => h("option", { value: o.path }, o.label))) as HTMLSelectElement;
    pageSelect.value = initialPath;
    const todoSelect = h("select", { "aria-label": "Status" },
      STATUS_OPTIONS.map((opt) => h("option", { value: opt.todo }, opt.label))) as HTMLSelectElement;
    todoSelect.value = "NEXT";
    const todoField = h("div", { class: "field" }, h("label", null, "Status"), todoSelect);
    const dateInput = h("input", { type: "date", "aria-label": "Due date (optional)" }) as HTMLInputElement;
    const syncOrgFields = (): void => {
      todoField.classList.toggle("hidden", !/\.org$/i.test(pageSelect.value));
    };
    pageSelect.addEventListener("change", syncOrgFields);
    syncOrgFields();

    const submit = async (): Promise<void> => {
      const title = titleInput.value.trim();
      if (!title) { titleInput.focus(); return; }
      const targetPath = pageSelect.value;
      const isOrg = /\.org$/i.test(targetPath);
      const todo = isOrg ? todoSelect.value : undefined;
      const date = dateInput.value.trim() || undefined;
      submitBtn.disabled = true;
      try {
        const res = await api.post<{ ok: true; path: string; hash: string; previous_version?: number; tasks: TasksPayload }>("/api/tasks/add", {
          path: targetPath,
          title,
          ...(todo ? { todo } : {}),
          ...(date ? { date } : {}),
        });
        store.set({ tasks: res.tasks, tasksError: null });
        void loadToday().catch(() => {});
        const undo: UndoRecord | null = res.previous_version !== undefined
          ? { entries: [{ path: res.path, n: res.previous_version, hash: res.hash }], label: title }
          : null;
        if (undo) lastUndo = undo;
        close();
        toast("Added task", undo ? { action: { label: "Undo", run: () => void runUndo(undo) } } : undefined);
      } catch (err) {
        submitBtn.disabled = false;
        fail(err);
      }
    };
    const submitBtn = h("button", { type: "submit", class: "btn primary" }, "Add task") as HTMLButtonElement;
    queueMicrotask(() => titleInput.focus());
    return h("form", { onsubmit: (e: Event) => { e.preventDefault(); void submit(); } },
      h("h3", null, "Add task"),
      h("div", { class: "field" }, h("label", null, "Task"), titleInput),
      h("div", { class: "field" }, h("label", null, "Page"), pageSelect),
      todoField,
      h("div", { class: "field" }, h("label", null, "Due date (optional)"), dateInput),
      h("div", { class: "actions" },
        h("button", { type: "button", class: "btn", onclick: close }, "Cancel"),
        submitBtn));
  }, { label: "Add task" });
}

function createTasksShell(): TasksShell {
  bindGlobalKeys();

  let currentData: TasksPayload = { tasks: [], total: 0, truncated: false };
  let currentVisible: TaskView[] = [];

  const root = h("div", { class: "tasks-view", dataset: { tasksShell: "1" } });
  const addTaskBtn = h("button", {
    type: "button",
    class: "btn small primary tasks-add-btn",
    dataset: { tap: "extended" },
    onclick: () => openAddTaskModal(),
  }, icon("plus", 14), "Add task") as HTMLButtonElement;
  const selectToggleBtn = h("button", {
    type: "button",
    class: "btn small tasks-select-btn",
    dataset: { tap: "extended" },
    onclick: () => {
      selectMode = !selectMode;
      if (!selectMode) selectedKeys.clear();
      redraw();
    },
  }, "Select") as HTMLButtonElement;

  const phoneBackBtn = h("button", {
    type: "button",
    class: "icon-btn tasks-phone-back",
    "aria-label": "Back",
    onclick: () => go({ view: "today" }),
  }, icon("chevronLeft", 20)) as HTMLButtonElement;

  const headRow = h("div", { class: "tasks-head" },
    phoneBackBtn,
    h("h1", null, "Tasks"),
    roomsEnabled("shell") ? roomTools("tasks") : null,
    h("div", { class: "tasks-head-actions" }, addTaskBtn, selectToggleBtn));

  const agentSelect = h("select", {
    class: "tasks-agent-select",
    "aria-label": "Filter by agent",
    onchange: () => {
      selectedAgentId = agentSelect.value;
      redraw();
    },
  }) as HTMLSelectElement;

  const searchInput = h("input", {
    type: "search",
    class: "tasks-search-input",
    placeholder: "Filter tasks…",
    "aria-label": "Filter tasks",
    value: searchQuery,
    oninput: () => {
      searchQuery = searchInput.value;
      clearSearchBtn.classList.toggle("hidden", !searchQuery);
      redraw();
    },
  }) as HTMLInputElement;

  const clearSearchBtn = h("button", {
    type: "button",
    class: ["tasks-search-clear", !searchQuery && "hidden"],
    "aria-label": "Clear filter",
    onclick: () => {
      searchQuery = "";
      searchInput.value = "";
      clearSearchBtn.classList.add("hidden");
      redraw();
      searchInput.focus();
    },
  }, icon("x", 14)) as HTMLButtonElement;

  const searchWrap = h("div", { class: "tasks-search" },
    icon("search", 15, "tasks-search-ic"),
    searchInput,
    clearSearchBtn);

  const agentSelectWrap = h("div", { class: "tasks-select-wrap" },
    agentSelect,
    icon("chevronDown", 14, "tasks-select-ic"));

  const chipsHost = h("div", { class: "chips", role: "radiogroup", "aria-label": "Filter tasks" });
  const controlsRow = h("div", { class: "tasks-controls" }, chipsHost, agentSelectWrap, searchWrap);
  const bulkHost = h("div", { class: "tasks-bulk-slot" });
  const groupsHost = h("div", { class: "task-groups" });
  const moreHost = h("div", { class: "tasks-more-slot" });
  const kbdHint = h("details", { class: "tasks-kbd-details" },
    h("summary", null, "Keyboard shortcuts"),
    h("p", { class: "tasks-kbd-hint" },
      "j/k move · d done · p postpone · n next · w waiting · del delete · s select · z undo · / filter"));

  root.append(headRow, controlsRow, bulkHost, groupsHost, moreHost, kbdHint);

  const toggleSelect = (task: TaskView, shiftKey: boolean): void => {
    const key = taskKey(task);
    selectMode = true;
    if (shiftKey && lastSelectedKey) {
      const a = currentVisible.findIndex((t) => taskKey(t) === lastSelectedKey);
      const b = currentVisible.findIndex((t) => taskKey(t) === key);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const select = !selectedKeys.has(key);
        for (let i = lo; i <= hi; i++) {
          const k = taskKey(currentVisible[i]!);
          if (select) selectedKeys.add(k);
          else selectedKeys.delete(k);
        }
        lastSelectedKey = key;
        redraw();
        return;
      }
    }
    if (selectedKeys.has(key)) selectedKeys.delete(key);
    else selectedKeys.add(key);
    lastSelectedKey = key;
    redraw();
  };

  const renderTriageRow = (task: TaskView): HTMLElement => {
    const key = taskKey(task);
    const rawTag = taskTag(task.todo);
    const tag = chosenFilter === "next" && rawTag?.text === "Next" ? null : rawTag;
    const due = dueLabel(task.date, new Date());
    const orgHeading = isOrgHeadingTask(task);
    const isSelected = selectedKeys.has(key);
    const isBusy = busyKeys.has(key);
    const isFocused = focusedKey === key;

    const checkBtn = h("button", {
      type: "button",
      class: ["task-check", selectMode && "is-select", isSelected && "is-checked"],
      dataset: { tap: "extended" },
      disabled: isBusy,
      "aria-label": selectMode
        ? `${isSelected ? "Deselect" : "Select"} ${task.title}`
        : `Mark done: ${task.title}`,
      ...(selectMode ? { "aria-pressed": isSelected ? "true" : "false" } : {}),
      title: selectMode ? "Select (Shift-click for range)" : (task.repeater ? `Complete & repeat (${task.repeater})` : "Mark done (d)"),
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        if (selectMode || e.shiftKey) {
          toggleSelect(task, e.shiftKey);
        } else {
          focusedKey = key;
          void runSingleAction(task, "done");
        }
      },
    },
      h("span", { class: "task-check-box", "aria-hidden": "true" }, icon("check", 12))) as HTMLButtonElement;

    const dueEl = due
      ? h("span", {
          class: ["due", "task-due", due.overdue && "overdue"],
          onclick: (e: MouseEvent) => {
            if (selectMode || e.shiftKey) {
              toggleSelect(task, e.shiftKey);
              return;
            }
            focusedKey = key;
            openTaskSource(task);
          },
        }, due.overdue ? `Overdue · ${due.text}` : due.text)
      : null;

    const mainBtn = h("button", {
      type: "button",
      class: "task-main",
      onclick: (e: MouseEvent) => {
        if (selectMode || e.shiftKey) {
          toggleSelect(task, e.shiftKey);
          return;
        }
        focusedKey = key;
        openTaskSource(task);
      },
    },
      h("span", { class: "t" }, task.title),
      task.repeater ? h("span", { class: "task-rep", title: `Repeats ${task.repeater}` }, task.repeater) : null) as HTMLButtonElement;

    const tagEl = tag ? h("span", { class: ["tag", tag.tone || undefined] }, tag.text) : null;
    const metaEl = (tagEl || dueEl) ? h("div", { class: "task-meta" }, tagEl, dueEl) : null;

    const postponeBtn = orgHeading
      ? h("button", {
          type: "button",
          class: "task-act-btn",
          dataset: { tap: "extended" },
          disabled: isBusy,
          "aria-label": `Postpone ${task.title}`,
          title: "Postpone (p)",
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            focusedKey = key;
            const btn = e.currentTarget as HTMLElement;
            openPostponeMenu(btn, task.date, (date) => {
              void runSingleAction(task, "postpone", { date });
            });
          },
        }, icon("clock", 15)) as HTMLButtonElement
      : null;

    const statusBtn = orgHeading
      ? h("button", {
          type: "button",
          class: "task-act-btn",
          dataset: { tap: "extended" },
          disabled: isBusy,
          "aria-label": `Change status of ${task.title}`,
          title: "Change status (n Next · w Waiting)",
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            focusedKey = key;
            const btn = e.currentTarget as HTMLElement;
            openStatusMenu(btn, task.todo, (todo) => {
              void runSingleAction(task, "state", { todo });
            });
          },
        }, icon("zap", 15)) as HTMLButtonElement
      : null;

    const deleteBtn = h("button", {
      type: "button",
      class: "task-act-btn danger",
      dataset: { tap: "extended" },
      disabled: isBusy,
      "aria-label": `Delete ${task.title}`,
      title: "Delete",
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        focusedKey = key;
        void runSingleAction(task, "delete");
      },
    }, icon("trash", 15)) as HTMLButtonElement;

    const moreBtn = h("button", {
      type: "button",
      class: "task-more-btn",
      disabled: isBusy,
      "aria-label": `More actions for ${task.title}`,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        focusedKey = key;
        const anchor = e.currentTarget as HTMLElement;
        const items: MenuItem[] = [];
        if (orgHeading) {
          items.push({
            label: "Postpone…",
            icon: "clock",
            run: () => openPostponeMenu(anchor, task.date, (date) => {
              void runSingleAction(task, "postpone", { date });
            }),
          });
          items.push({
            label: "Change status…",
            icon: "zap",
            run: () => openStatusMenu(anchor, task.todo, (todo) => {
              void runSingleAction(task, "state", { todo });
            }),
          });
        }
        items.push({
          label: "Delete task",
          icon: "trash",
          danger: true,
          run: () => { void runSingleAction(task, "delete"); },
        });
        openMenu(items, anchorFrom(anchor));
      },
    }, icon("more", 16)) as HTMLButtonElement;

    return h("div", {
      class: ["task-item", isSelected && "is-selected", isBusy && "is-busy", isFocused && "is-focused"],
      dataset: { taskKey: key },
      onmouseenter: () => {
        if (focusedKey && focusedKey !== key) {
          root.querySelector<HTMLElement>(".task-item.is-focused")?.classList.remove("is-focused");
          focusedKey = null;
        }
      },
    },
      checkBtn,
      mainBtn,
      metaEl,
      h("div", { class: "task-actions" }, postponeBtn, statusBtn, deleteBtn, moreBtn));
  };

  const redraw = (): void => {
    const data = currentData;
    const allKeys = new Set(data.tasks.map(taskKey));
    for (const k of [...selectedKeys]) if (!allKeys.has(k)) selectedKeys.delete(k);
    if (focusedKey && !allKeys.has(focusedKey)) focusedKey = null;

    const hasTasks = data.tasks.length > 0;
    selectToggleBtn.classList.toggle("hidden", !hasTasks);
    selectToggleBtn.textContent = selectMode ? "Done selecting" : "Select";
    selectToggleBtn.setAttribute("aria-pressed", selectMode ? "true" : "false");
    controlsRow.classList.toggle("hidden", !hasTasks);
    kbdHint.classList.toggle("hidden", !hasTasks);

    if (!hasTasks) {
      replace(bulkHost);
      replace(groupsHost, h("p", { class: "tasks-empty" }, "No open tasks. Tasks are checkboxes in Markdown pages and TODO headings in Org pages."));
      replace(moreHost);
      currentVisible = [];
      return;
    }

    // Rebuild agent filter choices (includes direct owners + parent agents whose subtree has tasks).
    const allBots = store.get().bots;
    const candidateBotIds = new Set<string>();
    for (const t of data.tasks) candidateBotIds.add(t.bot_id);
    for (const b of allBots) {
      if (candidateBotIds.has(b.id)) continue;
      const prefix = agentBranchPrefix(b.id);
      if (prefix && data.tasks.some((t) => t.path.startsWith(prefix))) candidateBotIds.add(b.id);
    }
    const agentOpts = [...candidateBotIds]
      .map((id) => {
        const b = botById(id);
        const name = b?.name ?? data.tasks.find((t) => t.bot_id === id)?.bot ?? id;
        const count = data.tasks.filter((t) => matchesAgentFilter(t, id)).length;
        return { id, name, count };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    if (selectedAgentId && !candidateBotIds.has(selectedAgentId)) selectedAgentId = "";
    replace(
      agentSelect,
      h("option", { value: "" }, "All agents"),
      ...agentOpts.map((o) => h("option", { value: o.id }, `${o.name} (${o.count})`)),
    );
    agentSelect.value = selectedAgentId;
    agentSelect.classList.toggle("hidden", agentOpts.length <= 1);

    const weekEnd = datePlusDays(new Date(), 7);
    const agentFiltered = selectedAgentId
      ? data.tasks.filter((t) => matchesAgentFilter(t, selectedAgentId))
      : data.tasks;
    const queryFiltered = searchQuery.trim()
      ? agentFiltered.filter((t) => matchesTaskQuery(t, searchQuery))
      : agentFiltered;

    const buckets = new Map<FilterId, TaskView[]>();
    for (const f of FILTERS) {
      buckets.set(f.id, queryFiltered.filter((t) => f.match(t, weekEnd)));
    }

    if (chosenFilter === null) {
      const firstNonEmpty = FILTERS.find((f) => (buckets.get(f.id)?.length ?? 0) > 0);
      chosenFilter = firstNonEmpty?.id ?? "all";
    }

    const current = chosenFilter;
    const chipButtons = FILTERS.map((f, idx) => {
      const count = buckets.get(f.id)?.length ?? 0;
      const checked = f.id === current;
      return h("button", {
        class: "chip",
        type: "button",
        role: "radio",
        dataset: { tap: "extended" },
        "aria-checked": checked ? "true" : "false",
        onclick: () => {
          chosenFilter = f.id;
          redraw();
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const nextIdx = (idx + (e.key === "ArrowRight" ? 1 : -1) + FILTERS.length) % FILTERS.length;
          chosenFilter = FILTERS[nextIdx]!.id;
          redraw();
          chipsHost.querySelectorAll<HTMLButtonElement>("button.chip")[nextIdx]?.focus();
        },
      }, h("span", null, f.label), h("span", { class: "count" }, String(count))) as HTMLButtonElement;
    });
    replace(chipsHost, chipButtons);

    const visible = buckets.get(current) ?? [];
    currentVisible = visible;

    // Bulk bar whenever Select mode is on or items are selected.
    const selectedTasks = data.tasks.filter((t) => selectedKeys.has(taskKey(t)));
    if (selectMode || selectedTasks.length > 0) {
      const visibleAllSelected = visible.length > 0 && visible.every((t) => selectedKeys.has(taskKey(t)));
      const anyOrgSelected = selectedTasks.some(isOrgHeadingTask);
      const noneSelected = selectedTasks.length === 0;
      replace(bulkHost,
        h("div", { class: "tasks-bulk-bar", role: "toolbar", "aria-label": "Bulk task actions" },
          h("span", { class: "tasks-bulk-count" },
            noneSelected ? "Select tasks to act on" : `${selectedTasks.length} selected`),
          visible.length > 0
            ? h("button", {
                type: "button",
                class: "btn small",
                onclick: () => {
                  if (visibleAllSelected) {
                    for (const t of visible) selectedKeys.delete(taskKey(t));
                  } else {
                    for (const t of visible) selectedKeys.add(taskKey(t));
                  }
                  redraw();
                },
              }, visibleAllSelected ? "Deselect visible" : `Select all (${visible.length})`)
            : null,
          h("div", { class: "tasks-bulk-actions" },
            h("button", {
              type: "button",
              class: "btn small primary",
              disabled: noneSelected,
              onclick: () => { void runBatchAction(selectedTasks, "done"); },
            }, icon("check", 14), "Done"),
            h("button", {
              type: "button",
              class: "btn small",
              disabled: noneSelected || !anyOrgSelected,
              title: anyOrgSelected ? "Postpone selected Org tasks" : "Select an Org task to change dates",
              onclick: (e: MouseEvent) => {
                openPostponeMenu(e.currentTarget as HTMLElement, "", (date) => {
                  void runBatchAction(selectedTasks, "postpone", { date });
                });
              },
            }, icon("clock", 14), "Postpone"),
            h("button", {
              type: "button",
              class: "btn small",
              disabled: noneSelected || !anyOrgSelected,
              title: anyOrgSelected ? "Change status on selected Org tasks" : "Select an Org task to change status",
              onclick: (e: MouseEvent) => {
                openStatusMenu(e.currentTarget as HTMLElement, undefined, (todo) => {
                  void runBatchAction(selectedTasks, "state", { todo });
                });
              },
            }, icon("zap", 14), "Status"),
            h("button", {
              type: "button",
              class: "btn small danger",
              disabled: noneSelected,
              onclick: () => { void runBatchAction(selectedTasks, "delete"); },
            }, icon("trash", 14), "Delete"))));
    } else {
      replace(bulkHost);
    }

    if (!visible.length) {
      replace(groupsHost, h("p", { class: "tasks-empty" },
        searchQuery.trim() || selectedAgentId ? "No tasks match that filter." : "No tasks in this view."));
    } else {
      const groups = groupByAgent(visible);
      const canCollapse = groups.length > 1;
      replace(groupsHost, groups.map((group) => {
        const bot = botById(group.bot_id);
        const allInGroup = group.tasks.every((t) => selectedKeys.has(taskKey(t)));
        const isCollapsed = canCollapse && collapsedGroups.has(group.bot_id);
        return h("section", { class: ["card", isCollapsed && "is-collapsed"] },
          h("div", { class: "task-group-head" },
            canCollapse
              ? h("button", {
                  type: "button",
                  class: "task-group-toggle",
                  "aria-expanded": isCollapsed ? "false" : "true",
                  "aria-label": `${isCollapsed ? "Expand" : "Collapse"} ${bot?.name ?? group.bot}`,
                  onclick: () => {
                    if (collapsedGroups.has(group.bot_id)) collapsedGroups.delete(group.bot_id);
                    else collapsedGroups.add(group.bot_id);
                    redraw();
                  },
                }, icon(isCollapsed ? "chevronRight" : "chevronDown", 14))
              : null,
            h("button", {
              class: "task-group",
              type: "button",
              onclick: () => openGroupOwner(group),
            }, crew(bot, 22), bot?.name ?? group.bot, h("span", { class: "task-group-count" }, String(group.tasks.length))),
            selectMode && !isCollapsed
              ? h("button", {
                  type: "button",
                  class: "task-group-select",
                  onclick: () => {
                    for (const t of group.tasks) {
                      const k = taskKey(t);
                      if (allInGroup) selectedKeys.delete(k);
                      else selectedKeys.add(k);
                    }
                    redraw();
                  },
                }, allInGroup ? "Clear group" : `Select ${group.tasks.length}`)
              : null),
          isCollapsed ? null : group.tasks.map(renderTriageRow));
      }));
    }

    const allCount = buckets.get("all")?.length ?? 0;
    const moreInAll = current !== "all" && !searchQuery.trim() && allCount > visible.length
      ? allCount - visible.length
      : 0;
    replace(moreHost,
      moreInAll > 0
        ? h("p", { class: "tasks-more" },
            `Nothing else in ${FILTERS.find((f) => f.id === current)?.label ?? current}. `,
            h("button", {
              type: "button",
              class: "tasks-more-link",
              onclick: () => {
                chosenFilter = "all";
                redraw();
              },
            }, `View ${moreInAll} more in All`))
        : null,
      data.truncated
        ? h("p", { class: "tasks-more" }, `Showing the first ${data.tasks.length} of ${data.total}.`)
        : null);
  };

  const focusRow = (key: string): void => {
    focusedKey = key;
    root.querySelector<HTMLElement>(".task-item.is-focused")?.classList.remove("is-focused");
    const row = [...root.querySelectorAll<HTMLElement>(".task-item")].find((el) => el.dataset.taskKey === key);
    if (row) {
      row.classList.add("is-focused");
      row.scrollIntoView({ block: "nearest" });
    }
  };

  const anchorForKey = (key: string): HTMLElement | null => {
    const row = [...root.querySelectorAll<HTMLElement>(".task-item")].find((el) => el.dataset.taskKey === key);
    return row?.querySelector<HTMLElement>(".task-actions") ?? row ?? null;
  };

  const update = (data: TasksPayload): void => {
    currentData = data;
    activeView = {
      root,
      searchInput,
      visibleTasks: () => currentVisible,
      redraw,
      focusRow,
      anchorForKey,
    };
    redraw();
  };

  const shell: TasksShell = { root, update };
  shells.set(root, shell);
  return shell;
}

export function renderTasks(prev?: HTMLElement | null): HTMLElement {
  if (roomsEnabled("tasks")) {
    activeView = null;
    return renderRoomsTasks(prev);
  }
  const s = store.get();
  const data = s.tasks;
  if (!data) {
    activeView = null;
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

  const existing = prev ? shells.get(prev) : undefined;
  const shell = existing ?? createTasksShell();
  shell.update(data);
  return shell.root;
}
