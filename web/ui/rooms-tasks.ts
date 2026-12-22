/**
 * Rooms Tasks experience (SPEC §5): real vault-timezone date groups, independent filters,
 * separate completion vs detail stops, desktop side detail & phone bottom sheet, distinct
 * selection mode with persistent count/Cancel, mixed eligibility & delete confirmations with
 * stale-preview recheck, and truthful multi-outcome receipts with no optimistic success.
 */
import type { OrgDateEdit } from "../../src/vault/agenda.ts";
import { openTaskDates } from "./rooms-dates.ts";
import { taskAgenda, type AgendaRange } from "../../src/vault/agenda.ts";
import { agendaControls, agendaDates, agendaGroups, type AgendaData } from "./rooms-agenda.ts";
import { parseOrg } from "../../src/vault/org.ts";
import { ApiError, api, q } from "../lib/api.ts";
import { h, isTyping, replace, type Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomDay, roomTools } from "./rooms-tools.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import {
  buildBatchOutcome,
  classifyMutationError,
  countDateBuckets,
  DEFAULT_TASK_FILTERS,
  describeBatchActionReview,
  filterTasks,
  formatAbsoluteDate,
  formatVaultHeadingDate,
  groupTasksByDate,
  hasActiveTaskFilters,
  inspectTaskDeletionImpact,
  isOrgHeadingTask,
  matchesTaskAgent,
  partitionBatchEligibility,
  postponePresetsForToday,
  revalidateFailedItems,
  selectionFormatSummary,
  selectionScopeLabel,
  shiftIsoDate,
  STATUS_OPTIONS,
  taskAgentFilterOptions,
  taskClosedHeading,
  taskClosedHeadingLabel,
  taskDateMeta,
  taskFormatLabel,
  taskKey,
  taskReviewMatches,
  taskSourceHashes,
  taskListScope,
  taskRef,
  taskScheduleField,
  taskTag,
  vaultTodayIso,
  type BatchOutcomeReceipt,
  type BatchOutcomeUndoEntry,
  type RoomsBatchAction,
  type ServerBatchResultShape,
  type SkippedTaskItem,
  type TaskDateFilter,
  type TaskDeleteImpact,
  type TaskFilterState,
  type TaskStateFilter,
  type TaskTypeFilter,
} from "../lib/tasks.ts";
import { botById, fail, go, goBack, loadTasks, loadToday, replaceRoute, selectBot, store, toast } from "../state.ts";
import type { PageData, Route, TaskList as TasksPayload, TaskView } from "../types.ts";
import { openMenu, openModal, skeletonLines, type MenuItem } from "./common.ts";
import { crew } from "./crew.ts";
import { openNewSheet } from "./newsheet.ts";
import { scrollToLine } from "./page.ts";
import { deactivateSheet, finishAfterSheetExit, holdSheetBackground } from "./sheet-motion.ts";

type TaskActionKind = "done" | "delete" | "postpone" | "state";
type UndoRecord = { entries: BatchOutcomeUndoEntry[]; label: string };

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

type BatchResponse = ServerBatchResultShape & {
  ok: true;
  tasks: TasksPayload;
};

type SingleReceipt = {
  kind: "single";
  tone: "confirmed" | "failed" | "unknown";
  heading: string;
  title: string;
  path: string;
  line: number;
  detail: string;
  undo: UndoRecord | null;
  undoNote: string;
  retryTask?: TaskView;
  retryAction?: TaskActionKind;
  retryExtra?: { date?: string | null; todo?: string; force?: boolean };
};

type BatchReceipt = {
  kind: "batch";
  receipt: BatchOutcomeReceipt;
  undo: UndoRecord | null;
};

type ActiveReceipt = SingleReceipt | BatchReceipt;

const DATE_CHIPS: readonly { id: TaskDateFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "overdue", label: "Overdue" },
  { id: "today", label: "Today" },
  { id: "next7", label: "Next 7 days" },
  { id: "later", label: "Later or undated" },
];

const TYPE_OPTIONS: readonly { id: TaskTypeFilter; label: string }[] = [
  { id: "all", label: "All types" },
  { id: "org", label: "Org headings" },
  { id: "checkbox", label: "Checkboxes" },
  { id: "closed-heading", label: "Under closed headings" },
];

const STATE_OPTIONS: readonly { id: TaskStateFilter; label: string }[] = [
  { id: "all", label: "All states" },
  { id: "next", label: "Next" },
  { id: "waiting", label: "Waiting / Hold" },
  { id: "todo", label: "To do" },
  { id: "other", label: "Other statuses" },
];

let filters: TaskFilterState = { ...DEFAULT_TASK_FILTERS };
let appliedRoute: Route | null = null;
let selectMode = false;
const selectedByKey = new Map<string, TaskView>();
const unresolvedByKey = new Map<string, TaskView>();
const busyKeys = new Set<string>();
let focusedKey: string | null = null;
let detailReview: TaskView | null = null;
function detailKey(): string | null { return detailReview && taskKey(detailReview); }
let lastSelectedKey: string | null = null;
let lastUndo: UndoRecord | null = null;
let activeReceipt: ActiveReceipt | null = null;
let actionQueue: Promise<void> = Promise.resolve();

type ActiveRoomsView = {
  root: HTMLElement;
  searchInput: HTMLInputElement;
  visibleTasks: () => TaskView[];
  allTasks: () => TaskView[];
  todayIso: () => string;
  redraw: () => void;
  announce: (msg: string) => void;
  focusRow: (key: string) => void;
  openDetail: (task: TaskView, opener?: HTMLElement | null) => void;
  closeDetail: (opts?: { restoreFocus?: boolean; immediate?: boolean }) => void;
  isDetailSheetOpen: () => boolean;
  anchorForKey: (key: string) => HTMLElement | null;
};

let activeView: ActiveRoomsView | null = null;
let keyHandlerBound = false;

/** A reader picked a specific task in Home or a dashboard. Resolve the exact
 * source version again on entry. No lookup by title, moved row or reference. */
export function openReviewedTask(
  requested: Pick<TaskView, "path" | "line" | "source_hash">, range: AgendaRange = {},
): void {
  const source = store.get();
  if (!requested.source_hash || source.route.view === "tasks" || !roomsEnabled("tasks")) return;
  const origin = source.route;
  const user = source.user?.id;
  const vault = source.vault?.id;
  const stop = store.on(["route", "needsPairing", "user", "vault"], (state) => {
    if (state.needsPairing || state.user?.id !== user || state.vault?.id !== vault) { stop(); return; }
    if (state.route === origin) return;
    stop();
    const route = state.route;
    if (route.view !== "tasks" || route.agenda !== range.agenda || route.bot) return;
    void loadTasks().then(() => requestAnimationFrame(() => {
      const current = store.get();
      const view = activeView;
      if (current.route !== route || current.needsPairing || current.user?.id !== user || current.vault?.id !== vault
        || !view?.root.isConnected || selectMode || detailReview) return;
      const task = view.visibleTasks().find(t => t.path === requested.path && t.line === requested.line && t.source_hash === requested.source_hash);
      if (!task) {
        toast("That version is no longer in this list. Check the source before acting.");
        return;
      }
      const key = taskKey(task);
      view.focusRow(key);
      view.openDetail(task, view.anchorForKey(key));
      if (!view.isDetailSheetOpen()) view.root.querySelector<HTMLElement>(".rt-detail-close")?.focus({ preventScroll: true });
    })).catch(() => { /* Tasks already displays the load error. */ });
  });
  go({ view: "tasks", ...range });
}

function currentTodayIso(): string {
  return vaultTodayIso(new Date(), store.get().vault?.tz);
}

function enqueue(fn: () => Promise<void>): Promise<void> {
  const next = actionQueue.then(fn, fn);
  actionQueue = next.catch(() => {});
  return next;
}

function matchesAgentFilter(task: TaskView, botId: string): boolean {
  return matchesTaskAgent(task, botId, botById(botId));
}

function hasExtraNonAgentFilters(f: TaskFilterState): boolean {
  return f.date !== "all" || f.kind !== "all" || f.state !== "all" || Boolean(f.query.trim());
}

/** Sync route-level agent scope on navigation without disturbing in-view manual filtering or receipts. */
function syncRouteScope(route: Route): void {
  if (route === appliedRoute) return;
  appliedRoute = route;
  if (route.view !== "tasks") return;
  const scopedBot = route.bot?.trim() || "";
  filters = scopedBot ? { ...DEFAULT_TASK_FILTERS, botId: scopedBot } : { ...DEFAULT_TASK_FILTERS };
  selectMode = false;
  selectedByKey.clear();
  lastSelectedKey = null;
  unresolvedByKey.clear();
  detailReview = null;
  focusedKey = null;
  activeReceipt = null;
}

/** Keep a scoped route URL truthful in place when the user changes or clears the agent filter. */
function syncScopedRouteUrl(botId: string): boolean {
  const cur = store.get().route;
  if (cur.view !== "tasks" || (!cur.bot && !cur.agenda)) return false;
  const clean = botId.trim();
  if (cur.bot === clean) return false;
  const { bot: _old, ...base } = cur;
  const next: Route = clean ? { ...base, bot: clean } : base;
  appliedRoute = next;
  replaceRoute(next);
  return true;
}

function widenToAllTasks(opts: { retryOnError?: boolean } = {}): void {
  filters = { ...DEFAULT_TASK_FILTERS };
  if (activeView) activeView.searchInput.value = "";
  const cur = store.get().route;
  if (cur.view === "tasks" && (cur.bot || cur.agenda)) {
    const next: Route = { view: "tasks" };
    appliedRoute = next;
    replaceRoute(next);
  } else {
    activeView?.redraw();
  }
  if (opts.retryOnError && store.get().tasksError) {
    store.set({ tasksError: null });
    void loadTasks().catch(fail);
  }
  activeView?.announce("Showing all tasks");
}

function scopedAgentMeta(botId: string, tasks?: readonly TaskView[]): { bot: ReturnType<typeof botById>; name: string | null } {
  const bot = botById(botId);
  const fromTask = tasks?.find((t) => t.bot_id === botId)?.bot;
  return { bot, name: bot?.name ?? fromTask ?? null };
}

function renderScopedBar(
  botId: string,
  opts: {
    tasks?: readonly TaskView[];
    detail?: string;
    extraFilters?: boolean;
    onClearExtra?: () => void;
    retryOnError?: boolean;
  } = {},
): HTMLElement {
  const { bot, name } = scopedAgentMeta(botId, opts.tasks);
  const title = name ? `Tasks for ${name}` : "Filtered to an unavailable agent";
  return h("div", { class: "rt-filter-active is-scoped", dataset: { scopedBar: botId } },
    h("span", { class: "rt-scope-label" },
      bot ? crew(bot, 22, { pose: "quiet" }) : null,
      h("span", { class: "rt-scope-text" }, title),
      opts.detail ? h("span", { class: "rt-scope-sub" }, `· ${opts.detail}`) : null),
    h("div", { class: "rt-scope-actions" },
      opts.extraFilters && opts.onClearExtra
        ? h("button", {
            type: "button",
            class: "rt-link-btn",
            onclick: opts.onClearExtra,
          }, "Clear filters")
        : null,
      h("button", {
        type: "button",
        class: "rt-link-btn",
        dataset: { action: "all-tasks" },
        onclick: () => widenToAllTasks({ retryOnError: opts.retryOnError }),
      }, "All tasks")));
}

function openTaskSource(task: Pick<TaskView, "path" | "line">): void {
  go({ view: "page", path: task.path });
  scrollToLine(task.path, task.line);
}

function openTaskOwner(botId: string, fallbackPath?: string): void {
  const bot = botById(botId);
  if (bot) {
    selectBot(bot.id);
    if (bot.front) go({ view: "page", path: bot.front });
    else go({ view: "bot", id: bot.id });
    return;
  }
  if (fallbackPath) go({ view: "page", path: fallbackPath });
}

function anchorFrom(el: HTMLElement | null): { x: number; y: number } {
  if (!el) return { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 3) };
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.bottom + 6) };
}

function isWideDesktopLayout(root: HTMLElement): boolean {
  const s = store.get();
  if (s.duo.mode !== "none") return false;
  const width = root.getBoundingClientRect().width || window.innerWidth;
  return width >= 1040 && window.innerWidth >= 1181;
}

function focusablesIn(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((node) => {
    if (node.closest(".hidden")) return false;
    const cs = getComputedStyle(node);
    return cs.display !== "none" && cs.visibility !== "hidden";
  });
}

async function copyPlainText(text: string, host: HTMLElement): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const ta = h("textarea", {
    readonly: true,
    tabindex: -1,
    "aria-hidden": "true",
    style: { position: "fixed", opacity: "0", pointerEvents: "none" },
  });
  ta.value = text;
  host.append(ta);
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
    if (prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
  }
}

function pickCustomDate(title: string, initialDate?: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value?: string): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const todayIso = currentTodayIso();
    openModal((close) => {
      const fallback = initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate)
        ? initialDate
        : shiftIsoDate(todayIso, 1);
      const input = h("input", {
        type: "date",
        value: fallback,
        "aria-label": "Target date",
      }) as HTMLInputElement;
      const preview = h("p", { class: "rt-modal-sub" }, `Selected date: ${formatAbsoluteDate(fallback, todayIso)}`) as HTMLElement;
      input.addEventListener("input", () => {
        const val = input.value.trim();
        preview.textContent = /^\d{4}-\d{2}-\d{2}$/.test(val)
          ? `Selected date: ${formatAbsoluteDate(val, currentTodayIso())}`
          : "Choose a valid date (YYYY-MM-DD).";
      });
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
      return h("div", { class: "rt-modal-body" },
        h("h3", null, title),
        h("div", { class: "field" }, h("label", null, "Date"), input),
        preview,
        h("div", { class: "actions" },
          h("button", { type: "button", class: "btn", onclick: () => { close(); done(undefined); } }, "Cancel"),
          h("button", { type: "button", class: "btn primary", onclick: submit }, "Apply")));
    }, { label: title, onClose: () => done(undefined) });
  });
}

function openPostponeMenu(
  anchor: HTMLElement | null,
  currentDate: string | undefined,
  onPick: (date: string | null) => void,
  opts: { allowClear?: boolean; bothDates?: boolean } = {},
): void {
  const todayIso = currentTodayIso();
  const presets = postponePresetsForToday(todayIso);
  const items: MenuItem[] = presets.map((p) => ({
    label: `${p.label} (${p.hint})`,
    icon: "clock",
    run: () => onPick(p.date),
  }));
  items.push("divider");
  items.push({
    label: "Choose date…",
    icon: "edit",
    run: () => {
      void pickCustomDate("Choose date", currentDate).then((picked) => {
        if (picked) onPick(picked);
      });
    },
  });
  if (opts.allowClear || currentDate !== undefined) {
    items.push({
      label: opts.bothDates ? "Clear schedule and deadline" : "Clear date",
      icon: "x",
      run: () => onPick(null),
    });
  }
  openMenu(items, anchorFrom(anchor));
}

function openStatusMenu(
  anchor: HTMLElement | null,
  tasks: TaskView[],
  onPick: (todo: string, label: string) => void,
): void {
  const headings = tasks.filter(isOrgHeadingTask);
  const current = tasks.length === 1 ? tasks[0]?.todo : undefined;
  const defaults = !headings.length || headings.some(t => !t.open_keywords);
  const words = new Set(headings.flatMap(t => t.open_keywords ?? []));
  const choices = STATUS_OPTIONS.filter(opt => defaults || words.has(opt.todo));
  for (const todo of words) {
    if (!choices.some(opt => opt.todo === todo)) choices.push({ todo, label: todo });
  }
  if (!choices.length) {
    toast("Open the source to review this file’s task states.");
    return;
  }
  const items: MenuItem[] = choices.map((opt) => ({
    label: opt.label,
    checked: current !== undefined ? current === opt.todo : false,
    run: () => onPick(opt.todo, opt.label),
  }));
  openMenu(items, anchorFrom(anchor));
}

/** Contextual Add task: prefers Rooms Capture sheet when enabled, else truthful local modal. */
function openAddTask(opener: HTMLElement): void {
  const s = store.get();
  const filterBot = filters.botId ? botById(filters.botId) : undefined;
  const filterTarget = filterBot?.front ?? (filterBot?.kind === "page" ? filterBot.path : undefined);
  const contextualPath = filterTarget && /\.(org|md|markdown)$/i.test(filterTarget) ? filterTarget : undefined;

  if (roomsEnabled("capture")) {
    openNewSheet({ opener,
      mode: "tasks",
      ...(contextualPath ? { path: contextualPath } : {}),
    });
    return;
  }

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
  const initialPath = (contextualPath && seen.has(contextualPath)) ? contextualPath : options[0]!.path;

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
    const todoSelect = h("select", { "aria-label": "Status" }) as HTMLSelectElement;
    const todoField = h("div", { class: "field" }, h("label", null, "Status"), todoSelect);
    const dateInput = h("input", { type: "date", "aria-label": "Due date (optional)" }) as HTMLInputElement;
    const syncOrgFields = (): void => {
      const org = /\.org$/i.test(pageSelect.value);
      todoField.classList.toggle("hidden", !org);
      if (!org) return;
      const heading = s.tasks?.tasks.find(t => t.path === pageSelect.value && isOrgHeadingTask(t));
      const choices = heading?.open_keywords?.map(todo => ({ todo, label: todo }))
        ?? (heading ? STATUS_OPTIONS : [{ todo: "", label: "Use this file’s default" }]);
      todoSelect.replaceChildren(...choices.map(opt => h("option", { value: opt.todo }, opt.label)));
    };
    pageSelect.addEventListener("change", syncOrgFields);
    syncOrgFields();

    const submitBtn = h("button", { type: "submit", class: "btn primary" }, "Add task") as HTMLButtonElement;
    const submit = async (): Promise<void> => {
      const title = titleInput.value.trim();
      if (!title) { titleInput.focus(); return; }
      const targetPath = pageSelect.value;
      const isOrg = /\.org$/i.test(targetPath);
      const todo = isOrg ? todoSelect.value : undefined;
      const date = dateInput.value.trim() || undefined;
      submitBtn.disabled = true;
      submitBtn.textContent = "Adding…";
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
        activeReceipt = {
          kind: "single",
          tone: "confirmed",
          heading: "Task added",
          title,
          path: res.path,
          line: 1,
          detail: `Added to ${res.path}`,
          undo,
          undoNote: undo
            ? "Undo checks the file’s current version before restoring."
            : "No prior version available for automatic undo.",
        };
        close();
        activeView?.announce(`Added task ${title} to ${res.path}`);
        activeView?.redraw();
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Add task";
        fail(err);
      }
    };
    queueMicrotask(() => titleInput.focus());
    return h("form", { class: "rt-modal-body", onsubmit: (e: Event) => { e.preventDefault(); void submit(); } },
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

async function runSafeUndo(record: UndoRecord): Promise<void> {
  if (!record.entries.length) return;
  await enqueue(async () => {
    const restoredPaths: string[] = [];
    const conflictPaths: { path: string; reason: string }[] = [];
    for (const entry of record.entries) {
      try {
        await api.post("/api/file/restore", {
          path: entry.path,
          n: entry.n,
          expect_hash: entry.hash,
        });
        restoredPaths.push(entry.path);
      } catch (err) {
        const msg = err instanceof ApiError && err.status === 409
          ? "File changed since this edit — kept current file intact."
          : (err instanceof Error ? err.message : String(err));
        conflictPaths.push({ path: entry.path, reason: msg });
      }
    }
    if (lastUndo === record) lastUndo = null;
    await Promise.all([loadTasks().catch(() => {}), loadToday().catch(() => {})]);
    if (conflictPaths.length === 0) {
      activeReceipt = null;
      const msg = restoredPaths.length === 1
        ? `Restored ${restoredPaths[0]}`
        : `Restored ${restoredPaths.length} files`;
      toast(msg);
      activeView?.announce(msg);
    } else {
      const summary = restoredPaths.length > 0
        ? `Restored ${restoredPaths.length} of ${record.entries.length} files. ${conflictPaths.map((c) => `${c.path}: ${c.reason}`).join(" ")}`
        : `Undo blocked: ${conflictPaths.map((c) => `${c.path}: ${c.reason}`).join(" ")}`;
      activeReceipt = {
        kind: "single",
        tone: "failed",
        heading: "Undo could not restore every file",
        title: conflictPaths[0]!.path,
        path: conflictPaths[0]!.path,
        line: 1,
        detail: summary,
        undo: null,
        undoNote: "Open the file to review both edits before restoring a version.",
      };
      activeView?.announce(summary);
    }
    activeView?.redraw();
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

/** Read-only file inspection for delete confirmation previews (never mutates vault files). */
type DeletePreviewEntry = {
  task: TaskView;
  impact: TaskDeleteImpact;
  readError?: string;
};

type DeletePreviewSnapshot = {
  entries: DeletePreviewEntry[];
  hashes: Map<string, string | null>;
  files: string[];
  stale: boolean;
  warning?: string;
};

async function buildDeletePreview(tasks: TaskView[]): Promise<DeletePreviewSnapshot> {
  const files = [...new Set(tasks.map((t) => t.path))];
  const hashes = new Map<string, string | null>();
  const contents = new Map<string, string>();
  const errors = new Map<string, string>();

  await Promise.all(files.map(async (path) => {
    try {
      const page = await api.get<PageData>(`/api/file?path=${q(path)}`);
      hashes.set(path, page.hash ?? null);
      if (!page.hash || typeof page.content !== "string") throw new Error("No verifiable preview available.");
      contents.set(path, page.content);
    } catch (err) {
      errors.set(path, err instanceof Error ? err.message : String(err));
      hashes.set(path, null);
    }
  }));

  // Re-read the index only on drift. A repeated name can survive after the
  // original checkbox was completed. Do not substitute its namesake.
  const changed = tasks.filter(t => t.source_hash && hashes.get(t.path) !== t.source_hash);
  const current = changed.length
    ? (await api.get<TasksPayload>("/api/tasks").catch(() => null))?.tasks ?? []
    : [];
  const parsed = new Map<string, ReturnType<typeof parseOrg>["blocks"]>();
  const entries: DeletePreviewEntry[] = tasks.map((task) => {
    const readError = errors.get(task.path);
    if (readError) {
      return {
        task,
        readError,
        impact: {
          found: true,
          childHeadings: 0,
          bodyLines: 0,
          nestedLines: 0,
          needsForce: false,
          summary: "Preview unavailable. Reopen this file before deleting.",
        },
      };
    }
    const text = contents.get(task.path);
    if (text === undefined) {
      return {
        task,
        impact: {
          found: true,
          childHeadings: 0,
          bodyLines: 0,
          nestedLines: 0,
          needsForce: false,
          summary: null,
        },
      };
    }
    const checked = changed.includes(task) ? revalidateFailedItems([task], current).retryable[0] : task;
    if (!checked || checked.line !== task.line || (checked.source_hash && checked.source_hash !== hashes.get(task.path))) {
      return { task, impact: {
        found: false, childHeadings: 0, bodyLines: 0, nestedLines: 0, needsForce: false,
        summary: "Task changed. Refresh Tasks and review it again.",
      } };
    }
    const heading = isOrgHeadingTask(task);
    if (heading && !parsed.has(task.path)) parsed.set(task.path, parseOrg(text).blocks);
    return {
      task,
      impact: inspectTaskDeletionImpact(text, task.path, task.line, task.title, heading, !!checked.source_hash, parsed.get(task.path)),
    };
  });

  const stale = entries.some((e) => e.readError || !e.impact.found) || files.some((path) => !hashes.get(path));
  return { entries, hashes, files, stale };
}

/** Dedicated delete confirmation dialog (single or batch) with stale-preview hash recheck. */
function openDeleteReviewDialog(
  tasks: TaskView[],
  opts: {
    mode: "single" | "batch";
    onConfirmed: (force: boolean, hashes: Record<string, string>) => Promise<void>;
  },
): void {
  if (!tasks.length) return;
  const label = tasks.length === 1 ? `Delete "${tasks[0]!.title}"?` : `Delete ${tasks.length} tasks?`;

  openModal((close) => {
    const body = h("div", { class: "rt-modal-body rt-review-modal" });
    let snapshot: DeletePreviewSnapshot | null = null;
    let checking = true;
    let submitting = false;

    const renderModal = (): void => {
      const count = tasks.length;
      const heading = count === 1 ? "Delete this task?" : `Delete ${count} tasks?`;
      const cancelBtn = h("button", {
        type: "button",
        class: "btn rt-btn-cancel",
        disabled: submitting,
        onclick: () => close(),
      }, "Cancel") as HTMLButtonElement;

      const anyMissing = Boolean(snapshot?.stale);
      const anyNeedsForce = Boolean(snapshot?.entries.some((e) => e.impact.needsForce));
      const confirmBtn = h("button", {
        type: "button",
        class: "btn danger rt-btn-commit",
        disabled: checking || submitting || anyMissing,
        onclick: () => { void verifyAndDelete(); },
      }, submitting
        ? "Checking file…"
        : count === 1 ? "Delete task" : `Delete ${count} tasks`) as HTMLButtonElement;

      const itemsList = snapshot
        ? h("ul", { class: "rt-review-list" }, snapshot.entries.map((entry) => {
            const warningText = entry.impact.summary;
            return h("li", { class: ["rt-review-item", (!entry.impact.found || entry.impact.needsForce) && "is-warn"] },
              h("div", { class: "rt-review-title" }, entry.task.title),
              h("div", { class: "rt-review-meta" }, `${entry.task.path} · line ${entry.task.line}`),
              warningText
                ? h("div", { class: "rt-review-warn" }, warningText)
                : null);
          }))
        : h("div", { class: "rt-review-loading", role: "status" },
            h("span", { class: "spinner", "aria-hidden": "true" }),
            "Checking affected files and nested content…");

      const fileCount = new Set(tasks.map((t) => t.path)).size;
      const summaryLine = fileCount === 1
        ? `Affects 1 file: ${tasks[0]!.path}`
        : `Affects ${fileCount} files.`;

      replace(
        body,
        h("h3", null, heading),
        h("p", { class: "rt-modal-sub" }, summaryLine),
        snapshot?.warning
          ? h("div", { class: "rt-alert is-warn", role: "alert" },
              h("strong", null, "Preview changed"),
              h("p", null, snapshot.warning))
          : null,
        anyNeedsForce
          ? h("div", { class: "rt-alert is-danger", role: "alert" },
              h("strong", null, "Nested content will also be removed"),
              h("p", null, "Check the items highlighted below before confirming."))
          : null,
        itemsList,
        anyMissing
          ? h("div", { class: "rt-alert is-warn", role: "alert" },
              h("strong", null, "Task changed on disk"),
              h("p", null, "One or more selected tasks moved or changed. Refresh Tasks to review current items."),
              h("button", {
                type: "button",
                class: "btn small",
                onclick: () => {
                  close();
                  void loadTasks().catch(fail);
                },
              }, "Refresh tasks"))
          : null,
        h("p", { class: "rt-modal-note" },
          "This removes the task from its file. Undo is only offered when a matching prior file version is available."),
        h("div", { class: "actions rt-review-actions" }, cancelBtn, confirmBtn),
      );

      if (!checking && !submitting) {
        // Focus Cancel first so accidental Enter cannot delete.
        queueMicrotask(() => {
          if (cancelBtn.isConnected) cancelBtn.focus();
        });
      }
    };

    const verifyAndDelete = async (): Promise<void> => {
      if (!snapshot || snapshot.stale || submitting) return;
      submitting = true;
      renderModal();
      // Recheck file hashes before executing delete (SPEC §5: a changed preview must be checked again).
      const fresh = await buildDeletePreview(tasks);
      let hashChanged = false;
      for (const path of fresh.files) {
        const before = snapshot.hashes.get(path);
        const after = fresh.hashes.get(path);
        if (before !== null && after !== null && before !== after) {
          hashChanged = true;
          break;
        }
      }
      if (hashChanged || fresh.stale) {
        submitting = false;
        snapshot = {
          ...fresh,
          warning: hashChanged
            ? "A file changed while you were reviewing. Inspect the updated preview and confirm again if you still want to delete."
            : "A selected task moved or changed on disk. Refresh Tasks before deleting.",
        };
        renderModal();
        activeView?.announce("File changed during delete review. Check the updated preview.");
        return;
      }
      const force = fresh.entries.some((e) => e.impact.needsForce);
      close();
      await opts.onConfirmed(force, Object.fromEntries(fresh.files.map((path) => [path, fresh.hashes.get(path)!])));
    };

    renderModal();
    void buildDeletePreview(tasks).then((res) => {
      snapshot = res;
      checking = false;
      renderModal();
    });

    return body;
  }, { label });
}

/** Single-task server action with truthful busy state, receipt, and zero optimistic removal. */
function runSingleAction(
  task: TaskView,
  action: TaskActionKind | "dates",
  extra: { dates?: OrgDateEdit; date?: string | null; todo?: string; todoLabel?: string; force?: boolean; hashes?: Record<string, string> } = {},
): Promise<void> {
  const key = taskKey(task);
  if (busyKeys.has(key)) return Promise.resolve();
  busyKeys.add(key);
  activeView?.redraw();

  return enqueue(async () => {
    const todayIso = currentTodayIso();
    try {
      const res = await api.post<ActionResponse>("/api/tasks/action", {
        path: task.path,
        line: task.line,
        title: task.title,
        action,
        ...(extra.dates ? { dates: extra.dates } : {}),
        ...(extra.date !== undefined ? { date: extra.date } : {}),
        ...(extra.todo !== undefined ? { todo: extra.todo } : {}),
        rooms: true, ...(extra.force ? { force: true } : {}),
        expect_hashes: extra.hashes ?? taskSourceHashes([task]),
      });
      if (action === "done" || action === "delete") advanceFocusFrom(key);
      selectedByKey.delete(key);
      unresolvedByKey.delete(key);
      if ((action === "done" && !res.repeated) || action === "delete") {
        if (detailKey() === key) {
          detailReview = null;
          activeView?.closeDetail({ restoreFocus: false, immediate: true });
        }
      }
      store.set({ tasks: res.tasks, tasksError: null });
      void loadToday().catch(() => {});

      const undo: UndoRecord | null = res.changed && res.previous_version !== undefined
        ? { entries: [{ path: res.path, n: res.previous_version, hash: res.hash }], label: task.title }
        : null;
      if (undo) lastUndo = undo;

      let heading = "Task updated";
      let detail = `${task.bot} · ${res.path}`;
      if (action === "done") {
        if (res.repeated) {
          const nextAbs = res.next_date ? formatAbsoluteDate(res.next_date, todayIso) : "next occurrence";
          heading = `Repeated to ${nextAbs}`;
          detail = `Repeating Org task advanced in ${res.path}.`;
        } else {
          heading = "Task completed";
          detail = `${task.bot} · ${res.path}`;
        }
      } else if (action === "delete") {
        heading = "Task deleted";
        detail = `Removed from ${res.path}`;
      } else if (action === "dates") {
        heading = res.changed ? "Dates updated" : "Dates unchanged";
        detail = (["scheduled", "deadline"] as const).flatMap(k => {
          const date = extra.dates?.[k];
          return date === undefined ? [] : [(k === "scheduled" ? "Scheduled" : "Deadline")
            + (date ? " · " + formatAbsoluteDate(date, todayIso) : " removed")];
        }).join(" · ");
      } else if (action === "postpone") {
        heading = extra.date === null
          ? "Date cleared"
          : `Moved to ${formatAbsoluteDate(extra.date ?? "", todayIso)}`;
        detail = `${task.bot} · ${res.path}`;
      } else if (action === "state") {
        const label = extra.todoLabel ?? STATUS_OPTIONS.find((s) => s.todo === extra.todo)?.label ?? extra.todo ?? "Updated";
        heading = `Marked ${label}`;
        detail = `${task.bot} · ${res.path}`;
      }

      activeReceipt = {
        kind: "single",
        tone: "confirmed",
        heading,
        title: task.title,
        path: res.path,
        line: task.line,
        detail,
        undo,
        undoNote: undo
          ? "Undo checks the file’s current version before restoring."
          : "No prior version available for automatic undo.",
      };
      activeView?.announce(`${heading}: ${task.title}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const body = err.body as { needs_confirm?: boolean; detail?: string } | undefined;
        if (action === "delete" && body?.needs_confirm && !extra.force) {
          busyKeys.delete(key);
          activeView?.redraw();
          openDeleteReviewDialog([task], {
            mode: "single",
            onConfirmed: (_force, hashes) => runSingleAction(task, "delete", { force: true, hashes }),
          });
          return;
        }
      }
      const classified = classifyMutationError(err);
      if (classified.kind === "unknown") {
        unresolvedByKey.set(key, task);
        activeReceipt = {
          kind: "single",
          tone: "unknown",
          heading: "Result unknown",
          title: task.title,
          path: task.path,
          line: task.line,
          detail: classified.message,
          undo: null,
          undoNote: "Do not retry blindly. Check current tasks to see whether the file changed.",
        };
        activeView?.announce(`Result unknown for ${task.title}. Check current tasks.`);
      } else {
        activeReceipt = {
          kind: "single",
          tone: "failed",
          heading: "Could not update task",
          title: task.title,
          path: task.path,
          line: task.line,
          detail: classified.message,
          undo: null,
          undoNote: "The file was not changed.",
          retryTask: task,
          retryAction: action === "dates" ? undefined : action,
          retryExtra: extra,
        };
        activeView?.announce(`Could not update ${task.title}: ${classified.message}`);
        if (err instanceof ApiError && err.status === 409) {
          await loadTasks().catch(() => {});
        }
      }
    } finally {
      busyKeys.delete(key);
      activeView?.redraw();
    }
  });
}

function hasUnknownSelection(tasks: TaskView[]): boolean {
  if (activeReceipt?.kind !== "batch") return false;
  const unknown = new Set(activeReceipt.receipt.unknown.map(({ task }) => taskKey(task)));
  return tasks.some(t => unknown.has(taskKey(t)));
}

function forgetUnknownSelection(receipt: BatchOutcomeReceipt): void {
  for (const { task } of receipt.unknown) {
    const key = taskKey(task);
    selectedByKey.delete(key);
    unresolvedByKey.delete(key);
    if (lastSelectedKey === key) lastSelectedKey = null;
  }
}

/** Batch review dialog for mixed eligibility, hidden selected items, and crossed-midnight recheck. */
function openBatchEligibilityReview(
  selectedTasks: TaskView[],
  visibleTasks: TaskView[],
  action: RoomsBatchAction,
): void {
  if (!selectedTasks.length) return;
  if (hasUnknownSelection(selectedTasks)) {
    toast("Check current tasks before choosing another action.");
    return;
  }
  if (action.kind === "delete") {
    openDeleteReviewDialog(selectedTasks, {
      mode: "batch",
      onConfirmed: (force, hashes) => runBatchExecution(selectedTasks, [], action, { force, hashes }),
    });
    return;
  }

  const openedTodayIso = currentTodayIso();
  const { eligible, skipped } = partitionBatchEligibility(selectedTasks, action, openedTodayIso);
  const visibleSet = new Set(visibleTasks.map(taskKey));
  const hiddenCount = selectedTasks.filter((t) => !visibleSet.has(taskKey(t))).length;

  // None eligible: explain clearly and offer safe alternative without making any API call.
  if (eligible.length === 0) {
    const title = action.kind === "postpone"
      ? (action.date === null ? "No selected tasks have a date to clear" : "No selected tasks can be scheduled")
      : "No selected tasks can change status";
    openModal((close) => {
      return h("div", { class: "rt-modal-body rt-review-modal" },
        h("h3", null, title),
        h("p", { class: "rt-modal-sub" },
          action.kind === "postpone"
            ? "Scheduling applies to Org headings. Plain checkboxes stay undated in their files."
            : "Status keywords like Next and Waiting apply to Org headings."),
        h("div", { class: "rt-alert is-warn" },
          h("strong", null, `${skipped.length} task${skipped.length === 1 ? "" : "s"} cannot be updated`),
          h("ul", { class: "rt-review-list compact" }, skipped.map((s) =>
            h("li", { class: "rt-review-item" },
              h("div", { class: "rt-review-title" }, s.task.title),
              h("div", { class: "rt-review-meta" }, `${s.task.path} · ${s.reason}`))))),
        h("div", { class: "actions rt-review-actions" },
          h("button", { type: "button", class: "btn", onclick: close }, "Keep selection"),
          h("button", {
            type: "button",
            class: "btn primary",
            onclick: () => {
              close();
              openBatchEligibilityReview(selectedTasks, visibleTasks, { kind: "done" });
            },
          }, `Mark ${selectedTasks.length} done instead`)));
    }, { label: title });
    return;
  }

  const copy = describeBatchActionReview(action, eligible.length, selectedTasks.length, openedTodayIso);
  openModal((close) => {
    const body = h("div", { class: "rt-modal-body rt-review-modal" });
    let midnightWarn: string | null = null;
    let activeTodayIso = openedTodayIso;

    const renderReview = (): void => {
      const currentCopy = describeBatchActionReview(action, eligible.length, selectedTasks.length, activeTodayIso);
      const cancelBtn = h("button", { type: "button", class: "btn", onclick: close }, "Cancel") as HTMLButtonElement;
      const commitBtn = h("button", {
        type: "button",
        class: "btn primary rt-btn-commit",
        onclick: () => {
          const nowToday = currentTodayIso();
          if (nowToday !== activeTodayIso) {
            activeTodayIso = nowToday;
            midnightWarn = `The vault date rolled over to ${formatVaultHeadingDate(nowToday)}. Review the target date before continuing.`;
            renderReview();
            activeView?.announce(midnightWarn);
            return;
          }
          close();
          void runBatchExecution(eligible.map((e) => e.task), skipped, action);
        },
      }, currentCopy.commitLabel) as HTMLButtonElement;

      replace(
        body,
        h("h3", null, currentCopy.heading),
        h("p", { class: "rt-modal-sub" }, currentCopy.summary),
        midnightWarn
          ? h("div", { class: "rt-alert is-warn", role: "alert" },
              h("strong", null, "Date changed across midnight"),
              h("p", null, midnightWarn))
          : null,
        hiddenCount > 0
          ? h("div", { class: "rt-alert is-warn" },
              h("strong", null, `${hiddenCount} selected task${hiddenCount === 1 ? "" : "s"} hidden by current filters`),
              h("p", null, "All selected tasks are listed below so nothing changes invisibly."))
          : null,
        h("div", { class: "rt-review-section-label" },
          `Will update (${eligible.length})`),
        h("ul", { class: "rt-review-list" }, eligible.map((item) =>
          h("li", { class: "rt-review-item" },
            h("div", { class: "rt-review-title" }, item.task.title),
            h("div", { class: "rt-review-meta" }, `${item.task.bot} · ${item.task.path}`),
            h("div", { class: ["rt-review-detail", item.repeating && "is-repeat"] }, item.detail)))),
        skipped.length > 0
          ? h("div", { class: "rt-alert is-warn" },
              h("strong", null, `Will stay unchanged (${skipped.length})`),
              h("ul", { class: "rt-review-list compact" }, skipped.map((s) =>
                h("li", { class: "rt-review-item" },
                  h("div", { class: "rt-review-title" }, s.task.title),
                  h("div", { class: "rt-review-meta" }, s.reason)))))
          : null,
        h("div", { class: "actions rt-review-actions" }, cancelBtn, commitBtn),
      );
    };

    renderReview();
    return body;
  }, { label: copy.heading });
}

/** Execute a confirmed batch mutation with truthful multi-bucket outcomes and unresolved retention. */
function runBatchExecution(
  sentTasks: TaskView[],
  skipped: SkippedTaskItem[],
  action: RoomsBatchAction,
  opts: { force?: boolean; hashes?: Record<string, string> } = {},
): Promise<void> {
  if (!sentTasks.length) return Promise.resolve();
  const sentKeys = sentTasks.map(taskKey);
  for (const k of sentKeys) busyKeys.add(k);
  activeView?.redraw();

  return enqueue(async () => {
    const todayIso = currentTodayIso();
    try {
      const res = await api.post<BatchResponse>("/api/tasks/batch", {
        action: action.kind,
        ...(action.kind === "postpone" ? { date: action.date } : {}),
        ...(action.kind === "state" ? { todo: action.todo } : {}),
        rooms: true, ...(opts.force ? { force: true } : {}),
        expect_hashes: opts.hashes ?? taskSourceHashes(sentTasks),
        items: sentTasks.map((t) => ({ path: t.path, line: t.line, title: t.title })),
      });

      const receipt = buildBatchOutcome({
        action,
        sent: sentTasks,
        skipped,
        response: res,
        todayIso,
      });

      // Deselect ONLY confirmed items; keep unresolved (failed, needsConfirm, unknown) selected!
      for (const c of receipt.confirmed) {
        const k = taskKey(c.task);
        selectedByKey.delete(k);
        unresolvedByKey.delete(k);
      }
      const unresolved = [...receipt.failed, ...receipt.needsConfirm, ...receipt.unknown];
      for (const { task } of unresolved) {
        selectedByKey.set(taskKey(task), task);
        unresolvedByKey.set(taskKey(task), task);
      }
      // If everything resolved cleanly (no failures/needsConfirm/unknown), exit select mode.
      if (unresolved.length === 0) {
        for (const s of skipped) selectedByKey.delete(taskKey(s.task));
        selectMode = false;
      } else {
        selectMode = true;
      }

      store.set({ tasks: res.tasks, tasksError: null });
      void loadToday().catch(() => {});

      const undo: UndoRecord | null = receipt.safeUndoAvailable
        ? { entries: receipt.undo, label: `${receipt.confirmed.length} tasks` }
        : null;
      if (undo) lastUndo = undo;

      activeReceipt = { kind: "batch", receipt, undo };
      activeView?.announce(receipt.headline);
    } catch (err) {
      const receipt = buildBatchOutcome({
        action,
        sent: sentTasks,
        skipped,
        error: err,
        todayIso,
      });
      // Keep every failed or unknown item selected & marked unresolved.
      for (const item of [...receipt.failed, ...receipt.unknown]) {
        const k = taskKey(item.task);
        selectedByKey.set(k, item.task);
        unresolvedByKey.set(k, item.task);
      }
      selectMode = true;
      activeReceipt = { kind: "batch", receipt, undo: null };
      activeView?.announce(receipt.headline);
      if (receipt.failed.length > 0 && receipt.unknown.length === 0) {
        await loadTasks().catch(() => {});
      }
    } finally {
      for (const k of sentKeys) busyKeys.delete(k);
      activeView?.redraw();
    }
  });
}

/** Revalidate confirmed-failed items against fresh `/api/tasks` before retrying (never replays successes or unknowns). */
async function revalidateAndRetryFailed(receipt: BatchOutcomeReceipt): Promise<void> {
  if (!receipt.failed.length || receipt.unknown.length > 0) return;
  try {
    await loadTasks();
  } catch (err) {
    fail(err);
    return;
  }
  const freshTasks = store.get().tasks?.tasks ?? [];
  const { retryable, dropped } = revalidateFailedItems(
    receipt.failed.map((f) => f.task),
    freshTasks,
  );
  if (!retryable.length) {
    activeReceipt = {
      kind: "single",
      tone: "confirmed",
      heading: "Nothing left to retry",
      title: dropped[0]?.task.title ?? "Failed tasks",
      path: dropped[0]?.task.path ?? "",
      line: dropped[0]?.task.line ?? 1,
      detail: dropped.map((d) => `${d.task.title}: ${d.reason}`).join(" "),
      undo: null,
      undoNote: "All previously failed items are no longer open or need manual review.",
    };
    activeView?.redraw();
    return;
  }
  const visible = activeView?.visibleTasks() ?? freshTasks;
  openBatchEligibilityReview(retryable, visible, receipt.action);
}

function renderReceiptBanner(): HTMLElement | null {
  if (!activeReceipt) return null;
  const dismissBtn = h("button", {
    type: "button",
    class: "rt-icon-btn rt-receipt-close",
    "aria-label": "Dismiss notice",
    onclick: () => {
      if (activeReceipt?.kind === "batch") forgetUnknownSelection(activeReceipt.receipt);
      activeReceipt = null;
      activeView?.redraw();
    },
  }, icon("x", 16));

  if (activeReceipt.kind === "single") {
    const r = activeReceipt;
    const toneClass = r.tone === "unknown" ? "is-warn" : r.tone === "failed" ? "is-danger" : "is-ok";
    const actionBtns: Child[] = [];
    if (r.undo) {
      const rec = r.undo;
      actionBtns.push(h("button", {
        type: "button",
        class: "btn small",
        onclick: () => { void runSafeUndo(rec); },
      }, icon("undo", 14), "Undo"));
    }
    if (r.tone === "unknown") {
      actionBtns.push(h("button", {
        type: "button",
        class: "btn small primary",
        onclick: () => {
          void loadTasks().then(() => {
            unresolvedByKey.clear();
            activeReceipt = null;
            activeView?.announce("Refreshed tasks from vault.");
            activeView?.redraw();
          }).catch(fail);
        },
      }, icon("refresh", 14), "Check current tasks"));
    } else if (r.tone === "failed" && r.retryTask && r.retryAction) {
      const retryTask = r.retryTask;
      const retryAction = r.retryAction;
      const retryExtra = r.retryExtra;
      actionBtns.push(h("button", {
        type: "button",
        class: "btn small",
        onclick: async () => {
          await loadTasks().catch(() => {});
          const fresh = store.get().tasks?.tasks ?? [];
          const { retryable } = revalidateFailedItems([retryTask], fresh);
          if (!retryable.length) {
            toast("Task is no longer open after refresh.");
            activeReceipt = null;
            activeView?.redraw();
            return;
          }
          if (retryAction === "delete") {
            openDeleteReviewDialog(retryable, {
              mode: "single",
              onConfirmed: (force, hashes) => runSingleAction(retryable[0]!, "delete", { force, hashes }),
            });
          } else {
            await runSingleAction(retryable[0]!, retryAction, retryExtra);
          }
        },
      }, icon("refresh", 14), "Revalidate & retry"));
    }
    if (r.path) {
      actionBtns.push(h("button", {
        type: "button",
        class: "btn small",
        onclick: () => openTaskSource({ path: r.path, line: r.line }),
      }, "Open file"));
    }

    return h("section", { class: ["rt-receipt", toneClass], "aria-label": r.heading },
      h("div", { class: "rt-receipt-head" },
        h("div", { class: "rt-receipt-titles" },
          h("h2", { class: "rt-receipt-heading" }, r.heading),
          h("div", { class: "rt-receipt-item-title" }, r.title),
          h("p", { class: "rt-receipt-meta" }, r.detail)),
        dismissBtn),
      r.undoNote ? h("p", { class: "rt-receipt-note" }, r.undoNote) : null,
      actionBtns.length ? h("div", { class: "rt-receipt-actions" }, ...actionBtns) : null);
  }

  // Batch outcome receipt
  const { receipt, undo } = activeReceipt;
  const toneClass = receipt.unknown.length > 0
    ? "is-warn"
    : (receipt.failed.length > 0 || receipt.needsConfirm.length > 0)
      ? "is-danger"
      : receipt.skipped.length > 0
        ? "is-mixed"
        : "is-ok";

  const bucketList = (
    label: string,
    items: { title: string; path: string; line: number; detail: string }[],
    tone?: string,
  ): HTMLElement | null => {
    if (!items.length) return null;
    return h("div", { class: ["rt-receipt-group", tone] },
      h("div", { class: "rt-receipt-group-label" }, `${label} (${items.length})`),
      h("ul", { class: "rt-receipt-list" }, items.map((it) =>
        h("li", { class: "rt-receipt-li" },
          h("div", { class: "rt-receipt-li-main" },
            h("span", { class: "rt-receipt-li-title" }, it.title),
            h("span", { class: "rt-receipt-li-sub" }, `${it.path} · ${it.detail}`)),
          h("button", {
            type: "button",
            class: "rt-link-btn",
            onclick: () => openTaskSource({ path: it.path, line: it.line }),
          }, "Open")))));
  };

  const actionBtns: Child[] = [];
  if (undo && receipt.safeUndoAvailable) {
    actionBtns.push(h("button", {
      type: "button",
      class: "btn small",
      onclick: () => { void runSafeUndo(undo); },
    }, icon("undo", 14), "Undo"));
  }
  if (receipt.unknown.length > 0) {
    actionBtns.push(h("button", {
      type: "button",
      class: "btn small primary",
      onclick: () => {
        // A lost response may hide a successful write. Do not hand a refreshed
        // selection to the next click, even if its words and line still match.
        forgetUnknownSelection(receipt);
        activeView?.redraw();
        void loadTasks().then(() => {
          activeReceipt = null;
          activeView?.announce("Refreshed tasks from vault. Review the current list.");
          activeView?.redraw();
        }).catch(fail);
      },
    }, icon("refresh", 14), "Check current tasks"));
  }
  if (receipt.failed.length > 0 && receipt.unknown.length === 0) {
    actionBtns.push(h("button", {
      type: "button",
      class: "btn small primary",
      onclick: () => { void revalidateAndRetryFailed(receipt); },
    }, icon("refresh", 14), `Revalidate & retry ${receipt.failed.length} failed`));
  }
  if (receipt.needsConfirm.length > 0) {
    actionBtns.push(h("button", {
      type: "button",
      class: "btn small danger",
      onclick: () => {
        const targets = receipt.needsConfirm.map((c) => c.task);
        openDeleteReviewDialog(targets, {
          mode: "batch",
          onConfirmed: (_force, hashes) => runBatchExecution(targets, [], { kind: "delete" }, { force: true, hashes }),
        });
      },
    }, `Review ${receipt.needsConfirm.length} needing confirmation`));
  }

  return h("section", { class: ["rt-receipt", toneClass], "aria-label": receipt.headline },
    h("div", { class: "rt-receipt-head" },
      h("div", { class: "rt-receipt-titles" },
        h("h2", { class: "rt-receipt-heading" }, receipt.headline),
        receipt.repeatedCount > 0
          ? h("p", { class: "rt-receipt-meta" },
              `${receipt.repeatedCount} repeating Org task${receipt.repeatedCount === 1 ? "" : "s"} advanced to next occurrence.`)
          : null,
        h("p", { class: "rt-receipt-note" }, receipt.undoNote)),
      dismissBtn),
    bucketList("Confirmed", receipt.confirmed.map((c) => ({ title: c.task.title, path: c.task.path, line: c.task.line, detail: c.detail })), "is-ok"),
    bucketList("Unchanged (skipped)", receipt.skipped.map((s) => ({ title: s.task.title, path: s.task.path, line: s.task.line, detail: s.reason })), "is-muted"),
    bucketList("Needs confirmation", receipt.needsConfirm.map((c) => ({ title: c.task.title, path: c.task.path, line: c.task.line, detail: c.detail })), "is-warn"),
    bucketList("Failed", receipt.failed.map((f) => ({ title: f.task.title, path: f.task.path, line: f.task.line, detail: f.detail })), "is-danger"),
    bucketList("Unknown (unresolved)", receipt.unknown.map((u) => ({ title: u.task.title, path: u.task.path, line: u.task.line, detail: u.detail })), "is-warn"),
    actionBtns.length ? h("div", { class: "rt-receipt-actions" }, ...actionBtns) : null);
}

/** Build the Task Detail content (shared between wide desktop side pane and phone bottom sheet). */
function buildTaskDetailContent(
  task: TaskView,
  todayIso: string,
  opts: { isModalSheet: boolean; onClose: (closeOpts?: { restoreFocus?: boolean; immediate?: boolean }) => void },
): HTMLElement {
  const bot = botById(task.bot_id);
  const ref = taskRef(task);
  const closedHeading = taskClosedHeading(task);
  const closedLabel = taskClosedHeadingLabel(task);
  const orgHeading = isOrgHeadingTask(task);
  const meta = taskDateMeta(task, todayIso);
  const format = taskFormatLabel(task);
  const scheduleField = taskScheduleField(task);
  const tomorrowIso = shiftIsoDate(todayIso, 1);
  const tomorrowAbs = formatAbsoluteDate(tomorrowIso, todayIso);
  const isBusy = busyKeys.has(taskKey(task));

  const tomorrowSub = scheduleField === "deadline"
    ? `Move deadline to ${tomorrowAbs}`
    : scheduleField === "scheduled"
      ? `Move scheduled date to ${tomorrowAbs}`
      : `Set scheduled date to ${tomorrowAbs}`;

  const currentStatusLabel = orgHeading
    ? (STATUS_OPTIONS.find((s) => s.todo === (task.todo ?? "TODO"))?.label ?? task.todo ?? "To do")
    : "Open checkbox";

  const dateRows: Child[] = [];
  if (meta.deadlineIso) {
    const abs = formatAbsoluteDate(meta.deadlineIso, todayIso);
    const over = meta.deadlineIso < todayIso;
    dateRows.push(h("div", { class: ["rt-detail-kv", over && "is-overdue"] },
      h("span", { class: "rt-detail-k" }, "Deadline"),
      h("span", { class: "rt-detail-v" }, over ? `Overdue since ${abs}` : meta.deadlineIso === todayIso ? `Today (${abs})` : abs)));
  }
  if (meta.scheduledIso) {
    const abs = formatAbsoluteDate(meta.scheduledIso, todayIso);
    const over = meta.scheduledIso < todayIso;
    dateRows.push(h("div", { class: ["rt-detail-kv", over && "is-overdue"] },
      h("span", { class: "rt-detail-k" }, "Scheduled"),
      h("span", { class: "rt-detail-v" }, over ? `Earlier · ${abs}` : meta.scheduledIso === todayIso ? `Today (${abs})` : abs)));
  }
  if (!meta.deadlineIso && !meta.scheduledIso) {
    dateRows.push(h("div", { class: "rt-detail-kv" },
      h("span", { class: "rt-detail-k" }, "Date"),
      h("span", { class: "rt-detail-v" }, meta.reviewLabel)));
  }

  let refRow: HTMLElement | null = null;
  if (ref) {
    let resetTimer: number | undefined;
    const iconSlot = h("span", { class: "rt-ref-copy-ic", "aria-hidden": "true" }, icon("copy", 15));
    const textSlot = h("span", null, "Copy");
    const copyBtn = h("button", {
      type: "button",
      class: "rt-ref-copy",
      "aria-label": `Copy reference ${ref}`,
      onclick: () => {
        void copyPlainText(ref, copyBtn.parentElement ?? document.body).then((ok) => {
          if (ok) {
            if (resetTimer !== undefined) window.clearTimeout(resetTimer);
            if (copyBtn.isConnected) {
              copyBtn.classList.add("is-copied");
              copyBtn.setAttribute("aria-label", `Copied reference ${ref}`);
              replace(iconSlot, icon("check", 15));
              textSlot.textContent = "Copied";
              resetTimer = window.setTimeout(() => {
                resetTimer = undefined;
                if (!copyBtn.isConnected) return;
                copyBtn.classList.remove("is-copied");
                copyBtn.setAttribute("aria-label", `Copy reference ${ref}`);
                replace(iconSlot, icon("copy", 15));
                textSlot.textContent = "Copy";
              }, 1800);
            }
            toast(`Copied ${ref}`);
            activeView?.announce(`Copied reference ${ref}`);
          } else {
            toast(`Could not copy ${ref}. Select it to copy manually.`, { error: true });
            activeView?.announce(`Could not copy reference ${ref}`);
          }
        });
      },
    }, iconSlot, textSlot) as HTMLButtonElement;

    refRow = h("div", { class: "rt-detail-kv rt-detail-ref-row" },
      h("span", { class: "rt-detail-k" }, "Reference"),
      h("span", { class: "rt-detail-v rt-detail-ref-val" },
        h("code", { class: "rt-detail-ref" }, ref),
        copyBtn));
  }

  return h("div", { class: "rt-detail-inner" },
    h("div", { class: "rt-detail-head" },
      h("button", {
        type: "button",
        class: "rt-plain-btn rt-detail-close",
        "aria-label": "Close task details",
        onclick: () => opts.onClose({ restoreFocus: true }),
      }, opts.isModalSheet ? "Close" : icon("x", 18)),
      h("span", { class: "rt-detail-head-title" }, "Task"),
      h("span", { class: "rt-detail-head-spacer", "aria-hidden": "true" })),
    h("div", { class: "rt-detail-scroll" },
      h("button", {
        type: "button",
        class: "rt-detail-owner",
        onclick: () => {
          if (opts.isModalSheet) opts.onClose({ restoreFocus: false, immediate: true });
          openTaskOwner(task.bot_id, task.path);
        },
      }, crew(bot, 36), h("span", { class: "rt-detail-owner-name" }, bot?.name ?? task.bot), icon("chevronRight", 15)),
      h("h2", { class: "rt-detail-title" }, task.title),
      h("div", { class: "rt-detail-facts" },
        refRow,
        h("div", { class: "rt-detail-kv" },
          h("span", { class: "rt-detail-k" }, "File"),
          h("span", { class: "rt-detail-v rt-detail-path" }, `${task.path} · line ${task.line}`)),
        h("div", { class: "rt-detail-kv" },
          h("span", { class: "rt-detail-k" }, "Format"),
          h("span", { class: "rt-detail-v" }, format)),
        h("div", { class: "rt-detail-kv" },
          h("span", { class: "rt-detail-k" }, "Status"),
          h("span", { class: "rt-detail-v" }, currentStatusLabel)),
        closedLabel
          ? h("div", { class: "rt-detail-kv rt-detail-closed-row" },
              h("span", { class: "rt-detail-k" }, "Section"),
              h("span", { class: "rt-detail-v" },
                h("span", { class: "rt-closed-ctx" }, closedLabel)))
          : null,
        ...dateRows,
        task.priority
          ? h("div", { class: "rt-detail-kv" },
              h("span", { class: "rt-detail-k" }, "Priority"),
              h("span", { class: "rt-detail-v" }, `[#${task.priority}]`))
          : null,
        task.tags?.length
          ? h("div", { class: "rt-detail-kv" },
              h("span", { class: "rt-detail-k" }, "Tags"),
              h("span", { class: "rt-detail-v" }, task.tags.map((t) => `:${t}:`).join(" ")))
          : null),
      closedHeading
        ? h("div", { class: "rt-alert is-warn rt-closed-note" },
            h("strong", null, `Under ${closedHeading} heading`),
            h("p", null,
              `This checkbox is still open inside an Org section marked ${closedHeading}. Closing the heading does not check off or date list items. Open the source below to inspect it before marking it done or deleting it.`))
        : null,
      task.repeater
        ? h("div", { class: "rt-alert is-info" },
            h("strong", null, `Repeating task (${task.repeater})`),
            h("p", null, "Completing this Org task advances its date to the next occurrence instead of closing it."))
        : null,
      !orgHeading
        ? h("p", { class: "rt-detail-note" },
            "Plain checkboxes stay undated in Markdown or Org lists and do not support scheduling or Org status keywords.")
        : null,
      h("div", { class: "rt-detail-actions", role: "group", "aria-label": "Task actions" },
        h("button", {
          type: "button",
          class: "rt-action-row",
          disabled: isBusy,
          onclick: () => {
            if (opts.isModalSheet) opts.onClose({ restoreFocus: true, immediate: true });
            void runSingleAction(task, "done");
          },
        },
          icon("check", 18),
          h("span", { class: "rt-action-row-body" },
            h("span", { class: "rt-action-row-name" }, task.repeater ? "Complete & advance" : "Mark done"),
            task.repeater ? h("span", { class: "rt-action-row-sub" }, `Advances repeating date (${task.repeater})`) : null),
          icon("chevronRight", 16)),
        orgHeading
          ? h("button", {
              type: "button",
              class: "rt-action-row",
              disabled: isBusy,
              onclick: () => {
                if (currentTodayIso() !== todayIso) {
                  const nowToday = currentTodayIso();
                  toast(`Date rolled over to ${formatVaultHeadingDate(nowToday)}. Review the new Tomorrow date before moving.`);
                  if (opts.isModalSheet) opts.onClose({ restoreFocus: true, immediate: true });
                  activeView?.redraw();
                  return;
                }
                if (opts.isModalSheet) opts.onClose({ restoreFocus: true, immediate: true });
                void runSingleAction(task, "postpone", { date: tomorrowIso });
              },
            },
              icon("clock", 18),
              h("span", { class: "rt-action-row-body" },
                h("span", { class: "rt-action-row-name" }, "Tomorrow"),
                h("span", { class: "rt-action-row-sub" }, tomorrowSub)),
              icon("chevronRight", 16))
          : null,
        orgHeading
          ? h("button", {
              type: "button",
              class: "rt-action-row",
              disabled: isBusy,
              onclick: (e: MouseEvent) => {
                (e.currentTarget as HTMLElement).focus({ preventScroll: true });
                openTaskDates(task, currentTodayIso(), dates => {
                  if (opts.isModalSheet) opts.onClose({ restoreFocus: true, immediate: true });
                  void runSingleAction(task, "dates", { dates });
                });
              },
            },
              icon("calendar", 18),
              h("span", { class: "rt-action-row-body" },
                h("span", { class: "rt-action-row-name" }, "Plan dates…"),
                h("span", { class: "rt-action-row-sub" }, "Set the work date and deadline separately")),
              icon("chevronRight", 16))
          : null,
        orgHeading
          ? h("button", {
              type: "button",
              class: "rt-action-row",
              disabled: isBusy,
              onclick: (e: MouseEvent) => {
                openStatusMenu(e.currentTarget as HTMLElement, [task], (todo, label) => {
                  if (opts.isModalSheet) opts.onClose({ restoreFocus: true, immediate: true });
                  void runSingleAction(task, "state", { todo, todoLabel: label });
                });
              },
            },
              icon("zap", 18),
              h("span", { class: "rt-action-row-body" },
                h("span", { class: "rt-action-row-name" }, "Change status…"),
                h("span", { class: "rt-action-row-sub" }, `Currently ${currentStatusLabel}`)),
              icon("chevronRight", 16))
          : null,
        h("button", {
          type: "button",
          class: "rt-action-row",
          onclick: () => {
            if (opts.isModalSheet) opts.onClose({ restoreFocus: false, immediate: true });
            openTaskSource(task);
          },
        },
          icon("file", 18),
          h("span", { class: "rt-action-row-body" },
            h("span", { class: "rt-action-row-name" }, "Open source"),
            h("span", { class: "rt-action-row-sub" }, task.path)),
          icon("chevronRight", 16)),
        h("button", {
          type: "button",
          class: "rt-action-row is-danger",
          disabled: isBusy,
          onclick: () => {
            if (opts.isModalSheet) opts.onClose({ restoreFocus: false, immediate: true });
            openDeleteReviewDialog([task], {
              mode: "single",
              onConfirmed: (force, hashes) => runSingleAction(task, "delete", { force, hashes }),
            });
          },
        },
          icon("trash", 18),
          h("span", { class: "rt-action-row-body" },
            h("span", { class: "rt-action-row-name" }, "Delete task"),
            h("span", { class: "rt-action-row-sub" }, "Review file and nested content first")),
          icon("chevronRight", 16)))));
}

function bindRoomsGlobalKeys(): void {
  if (keyHandlerBound) return;
  keyHandlerBound = true;
  document.addEventListener("keydown", (e) => {
    if (!roomsEnabled("tasks")) return;
    if (store.get().route.view !== "tasks" || !activeView || !activeView.root.isConnected || activeView.root.closest("[inert]")) return;
    if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector(".modal:not(.hidden), .menu:not(.hidden), .palette:not(.hidden)")) return;
    if (activeView.isDetailSheetOpen() || e.defaultPrevented) return;
    // Let native activation, selects and disclosure controls handle their own keys, even if
    // the list retained a previously focused task.
    if (e.target instanceof Element && e.target.closest("button, summary, select, a")
      && (e.key === "Enter" || e.key === " " || e.target.closest("select"))) return;

    if (isTyping(e.target)) {
      if (e.key === "Escape" && e.target === activeView.searchInput) {
        if (filters.query) {
          filters = { ...filters, query: "" };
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
      const panel = activeView.searchInput.closest("details");
      if (panel) panel.open = true;
      activeView.searchInput.focus();
      activeView.searchInput.select();
      return;
    }
    if (e.key === "z" && lastUndo) {
      e.preventDefault();
      void runSafeUndo(lastUndo);
      return;
    }
    if (e.key === "Escape") {
      if (detailReview) {
        e.preventDefault();
        activeView.closeDetail({ restoreFocus: true });
        return;
      }
      if (selectMode || selectedByKey.size > 0) {
        e.preventDefault();
        selectMode = false;
        selectedByKey.clear();
        lastSelectedKey = null;
        unresolvedByKey.clear();
        activeView.redraw();
        return;
      }
      if (focusedKey) {
        e.preventDefault();
        focusedKey = null;
        activeView.redraw();
        return;
      }
      return;
    }

    const visible = activeView.visibleTasks();
    if (!visible.length) return;
    const curIdx = focusedKey ? visible.findIndex((t) => taskKey(t) === focusedKey) : -1;

    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      const nextIdx = curIdx < 0 ? 0 : Math.min(visible.length - 1, curIdx + 1);
      const next = visible[nextIdx]!;
      const nextKey = taskKey(next);
      if (selectMode && e.shiftKey) {
        if (curIdx >= 0) selectedByKey.set(taskKey(visible[curIdx]!), visible[curIdx]!);
        selectedByKey.set(nextKey, next);
        lastSelectedKey = nextKey;
        focusedKey = nextKey;
        activeView.redraw();
      } else {
        activeView.focusRow(nextKey);
      }
      return;
    }
    if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      const prevIdx = curIdx <= 0 ? 0 : curIdx - 1;
      const prev = visible[prevIdx]!;
      const prevKey = taskKey(prev);
      if (selectMode && e.shiftKey) {
        if (curIdx >= 0) selectedByKey.set(taskKey(visible[curIdx]!), visible[curIdx]!);
        selectedByKey.set(prevKey, prev);
        lastSelectedKey = prevKey;
        focusedKey = prevKey;
        activeView.redraw();
      } else {
        activeView.focusRow(prevKey);
      }
      return;
    }

    const target = curIdx >= 0 ? visible[curIdx]! : visible[0]!;
    const key = taskKey(target);
    if (busyKeys.has(key)) return;

    if (e.key === "s") {
      e.preventDefault();
      selectMode = true;
      if (selectedByKey.has(key)) selectedByKey.delete(key);
      else selectedByKey.set(key, target);
      lastSelectedKey = key;
      focusedKey = key;
      activeView.redraw();
      return;
    }

    if (selectMode) {
      if (e.key === " " || e.key === "Enter") {
        if (curIdx < 0) return;
        e.preventDefault();
        if (selectedByKey.has(key)) selectedByKey.delete(key);
        else selectedByKey.set(key, target);
        lastSelectedKey = key;
        activeView.redraw();
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedByKey.size > 0) {
        e.preventDefault();
        const selectedTasks = activeView.allTasks().filter((t) => selectedByKey.has(taskKey(t)));
        openBatchEligibilityReview(selectedTasks, visible, { kind: "delete" });
        return;
      }
      // In Select mode, never accidentally complete a task via d/x!
      return;
    }

    if (e.key === "d" || e.key === "x") {
      e.preventDefault();
      focusedKey = key;
      void runSingleAction(target, "done");
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      focusedKey = key;
      openDeleteReviewDialog([target], {
        mode: "single",
        onConfirmed: (force, hashes) => runSingleAction(target, "delete", { force, hashes }),
      });
    } else if (e.key === "p") {
      if (!isOrgHeadingTask(target)) {
        toast("Only Org headings support scheduled dates or deadlines.");
        return;
      }
      e.preventDefault();
      focusedKey = key;
      openPostponeMenu(activeView.anchorForKey(key), taskDateMeta(target, activeView.todayIso()).effectiveDate, (date) => {
        void runSingleAction(target, "postpone", { date });
      }, { bothDates: !!target.deadline && !!target.scheduled });
    } else if (e.key === "n" || e.key === "w" || e.key === "u") {
      if (!isOrgHeadingTask(target)) {
        toast("Only Org headings support status keywords.");
        return;
      }
      e.preventDefault();
      focusedKey = key;
      const todo = e.key === "n" ? "NEXT" : e.key === "w" ? "WAITING" : "TODO";
      if (target.open_keywords && !target.open_keywords.includes(todo)) {
        toast(`This file does not use ${todo}. Open task details to choose its status.`);
        return;
      }
      const label = STATUS_OPTIONS.find((s) => s.todo === todo)?.label ?? todo;
      void runSingleAction(target, "state", { todo, todoLabel: label });
    } else if (e.key === "Enter" || e.key === "o") {
      if (curIdx < 0) return;
      e.preventDefault();
      activeView.openDetail(target, activeView.anchorForKey(key));
    }
  });
}

type RoomsTasksShell = {
  root: HTMLElement;
  update: (data: TasksPayload) => void;
};

const roomsShells = new WeakMap<HTMLElement, RoomsTasksShell>();

function createRoomsTasksShell(): RoomsTasksShell {
  bindRoomsGlobalKeys();

  let currentData: TasksPayload = { tasks: [], total: 0, truncated: false };
  let currentVisible: TaskView[] = [];
  let lastTodayIso = currentTodayIso();
  let sheetCloseFn: ((opts?: { restoreFocus?: boolean; immediate?: boolean }) => void) | null = null;
  let detailOpener: HTMLElement | null = null;

  const root = h("div", { class: "tasks-view rooms-tasks", dataset: { roomsTasks: "1" } });
  const liveRegion = h("div", { class: "sr-only", role: "status", "aria-live": "polite", "aria-atomic": "true" }) as HTMLElement;

  const announce = (msg: string): void => {
    liveRegion.textContent = "";
    queueMicrotask(() => { liveRegion.textContent = msg; });
  };

  // Top heading & primary bar (browse mode)
  const dateLine = h("div", { class: "rt-date-line" }, roomDay(formatVaultHeadingDate(lastTodayIso))) as HTMLElement;
  const addTaskBtn = h("button", {
    type: "button",
    class: "btn primary rt-add-btn",
    onclick: (event: MouseEvent) => openAddTask(event.currentTarget as HTMLElement),
  }, icon("plus", 16), "Add task") as HTMLButtonElement;
  const selectToggleBtn = h("button", {
    type: "button",
    class: "btn rt-select-btn",
    onclick: () => {
      selectMode = true;
      closeDetail({ restoreFocus: false, immediate: true });
      redraw();
    },
  }, "Select") as HTMLButtonElement;

  const browseHeader = h("header", { class: "rt-head" },
    roomsEnabled("shell") ? h("div", { class: "room-task-date" }, dateLine, roomTools("tasks")) : dateLine,
    h("div", { class: "rt-head-row" },
      ...taskHeading(),
      h("div", { class: "rt-head-actions" }, addTaskBtn, selectToggleBtn)));

  // Sticky selection header (replaces browse header while in Select mode)
  const selectHeaderHost = h("div", { class: "rt-select-head-slot" }) as HTMLElement;

  // Independent filter controls
  const agendaHost = h("div", { class: "ra-host" });
  const dateChipsHost = h("div", { class: "rt-date-chips", role: "radiogroup", "aria-label": "Filter by date" });
  const agentSelect = h("select", {
    class: "rt-filter-select",
    "aria-label": "Filter by project",
    onchange: () => {
      filters = { ...filters, botId: agentSelect.value };
      if (!syncScopedRouteUrl(filters.botId)) redraw();
    },
  }) as HTMLSelectElement;
  const typeSelect = h("select", {
    class: "rt-filter-select",
    "aria-label": "Filter by task type",
    onchange: () => {
      filters = { ...filters, kind: typeSelect.value as TaskTypeFilter };
      redraw();
    },
  }, TYPE_OPTIONS.map((o) => h("option", { value: o.id }, o.label))) as HTMLSelectElement;
  const stateSelect = h("select", {
    class: "rt-filter-select",
    "aria-label": "Filter by status",
    onchange: () => {
      filters = { ...filters, state: stateSelect.value as TaskStateFilter };
      redraw();
    },
  }, STATE_OPTIONS.map((o) => h("option", { value: o.id }, o.label))) as HTMLSelectElement;

  const searchInput = h("input", {
    type: "search",
    class: "rt-search-input",
    placeholder: "Search tasks…",
    "aria-label": "Search tasks",
    value: filters.query,
    oninput: () => {
      filters = { ...filters, query: searchInput.value };
      clearSearchBtn.classList.toggle("hidden", !filters.query);
      redraw();
    },
  }) as HTMLInputElement;
  const clearSearchBtn = h("button", {
    type: "button",
    class: ["rt-search-clear", !filters.query && "hidden"],
    "aria-label": "Clear search",
    onclick: () => {
      filters = { ...filters, query: "" };
      searchInput.value = "";
      clearSearchBtn.classList.add("hidden");
      redraw();
      searchInput.focus();
    },
  }, icon("x", 15)) as HTMLButtonElement;
  const searchWrap = h("div", { class: "rt-search" },
    icon("search", 16, "rt-search-ic"),
    searchInput,
    clearSearchBtn);

  const selectWrap = (sel: HTMLSelectElement): HTMLElement =>
    h("div", { class: "rt-select-wrap" }, sel, icon("chevronDown", 14, "rt-select-ic"));

  const filterSummaryHost = h("div", { class: "rt-filter-summary" });
  const filterLabel = h("span", null, "Filter tasks");
  const taskTotals = h("span", { class: "rt-totals" });
  const filterPanel = h("details", { class: "rt-filter-panel" },
    h("summary", null, taskTotals, h("span", { class: "rt-filter-prompt" }, icon("sliders", 18), filterLabel, icon("chevronDown", 15))),
    dateChipsHost,
    h("div", { class: "rt-filter-row" },
      selectWrap(agentSelect),
      selectWrap(typeSelect),
      selectWrap(stateSelect),
      searchWrap));
  const filtersBar = h("section", { class: "rt-filters", "aria-label": "Task filters" },
    filterPanel, filterSummaryHost);

  const errorHost = h("div", { class: "rt-error-slot" });
  const receiptHost = h("div", { class: "rt-receipt-slot" });
  const groupsHost = h("div", { class: "rt-groups" });
  const scopeNote = h("p", { class: "rt-truncated-note" });
  const batchBarHost = h("div", { class: "rt-batch-bar-slot" });
  const kbdHint = h("details", { class: "rt-kbd-details" },
    h("summary", null, "Keyboard shortcuts"),
    h("p", { class: "rt-kbd-hint" },
      "j/k or arrows move · Enter details · d done · p schedule · n next · w waiting · del review delete · s select · Shift+arrows range · z undo · / search · Esc back"));

  const listCol = h("div", { class: "rt-list-col" },
    browseHeader,
    selectHeaderHost,
    agendaHost,
    filtersBar,
    errorHost,
    receiptHost,
    scopeNote,
    groupsHost,
    kbdHint,
    batchBarHost);

  const detailPane = h("aside", { class: "rt-detail-pane", "aria-label": "Task details" });
  const layout = h("div", { class: "rt-layout" }, listCol, detailPane);
  root.append(liveRegion, layout);

  const finishDetail = (key: string | null, restore: boolean): void => {
    const opener = detailOpener;
    detailOpener = null;
    if (!root.isConnected) return;
    // Rebuilding the rows detaches the old button. Focus its replacement only
    // after redraw, or a stable control when the task has left the list.
    redraw();
    if (!restore) return;
    const target = (opener?.isConnected ? opener : null)
      ?? (key ? anchorForKey(key) : null) ?? addTaskBtn;
    target.focus({ preventScroll: true });
  };

  const closeDetail = (opts: { restoreFocus?: boolean; immediate?: boolean } = {}): void => {
    if (sheetCloseFn) { sheetCloseFn(opts); return; }
    const prevKey = detailKey();
    detailReview = null;
    finishDetail(prevKey, opts.restoreFocus !== false);
  };

  const openPhoneDetailSheet = (task: TaskView): void => {
    let closed = false;
    let closing = false;
    let stopExit: (() => void) | undefined;

    const scrim = h("div", { class: "rt-sheet-scrim", "aria-hidden": "true" });
    const sheet = h("div", {
      class: "rt-sheet",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": `Task details: ${task.title}`,
      tabindex: -1,
    });

    const finish = (restoreFocus: boolean): void => {
      if (closed) return;
      closed = true;
      stopExit?.();
      document.removeEventListener("keydown", onKey, true);
      scrim.remove();
      sheet.remove();
      releaseBackground();
      if (sheetCloseFn === closeSheet) sheetCloseFn = null;
      finishDetail(taskKey(task), restoreFocus);
    };

    const closeSheet = (closeOpts: { restoreFocus?: boolean; immediate?: boolean } = {}): void => {
      if (closed || (closing && !closeOpts.immediate)) return;
      const restore = closeOpts.restoreFocus !== false;
      detailReview = null;
      if (closeOpts.immediate) { finish(restore); return; }
      // Neither this sheet nor the underlying task shortcuts can act during exit.
      closing = true;
      deactivateSheet(sheet);
      void getComputedStyle(sheet).transform;
      sheet.classList.add("sheet-out");
      scrim.classList.add("sheet-out");
      stopExit = finishAfterSheetExit(sheet, scrim, () => finish(restore));
    };

    const onKey = (e: KeyboardEvent): void => {
      if (closed || closing) return;
      if (document.querySelector(".modal:not(.hidden), .menu:not(.hidden), .palette:not(.hidden)")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeSheet({ restoreFocus: true });
        return;
      }
      if (e.key === "Tab") {
        const list = focusablesIn(sheet);
        if (!list.length) { e.preventDefault(); sheet.focus(); return; }
        const first = list[0]!;
        const last = list[list.length - 1]!;
        const cur = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!cur || cur === first || !sheet.contains(cur)) { e.preventDefault(); last.focus(); }
        } else if (!cur || cur === last || !sheet.contains(cur)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    scrim.addEventListener("click", () => closeSheet({ restoreFocus: true }));
    sheet.append(buildTaskDetailContent(task, currentTodayIso(), {
      isModalSheet: true,
      onClose: (closeOpts) => closeSheet({ restoreFocus: true, ...closeOpts }),
    }));
    const releaseBackground = holdSheetBackground(sheet);
    document.body.append(scrim, sheet);
    document.addEventListener("keydown", onKey, true);
    sheetCloseFn = closeSheet;
    const firstBtn = sheet.querySelector<HTMLElement>(".rt-detail-close, button");
    queueMicrotask(() => (firstBtn ?? sheet).focus());
  };

  const openDetail = (task: TaskView, opener?: HTMLElement | null): void => {
    sheetCloseFn?.({ restoreFocus: false, immediate: true });
    const key = taskKey(task);
    detailReview = task;
    focusedKey = key;
    detailOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    redraw();
    if (detailReview === task && !isWideDesktopLayout(root)) openPhoneDetailSheet(task);
  };

  const toggleSelect = (task: TaskView, shiftKey: boolean): void => {
    const key = taskKey(task);
    selectMode = true;
    if (shiftKey && lastSelectedKey) {
      const a = currentVisible.findIndex((t) => taskKey(t) === lastSelectedKey);
      const b = currentVisible.findIndex((t) => taskKey(t) === key);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        const nextChecked = !selectedByKey.has(key);
        for (let i = lo; i <= hi; i++) {
          const k = taskKey(currentVisible[i]!);
          if (nextChecked) selectedByKey.set(k, currentVisible[i]!);
          else selectedByKey.delete(k);
        }
        lastSelectedKey = key;
        focusedKey = key;
        redraw();
        return;
      }
    }
    if (selectedByKey.has(key)) selectedByKey.delete(key);
    else selectedByKey.set(key, task);
    lastSelectedKey = key;
    focusedKey = key;
    redraw();
  };

  const renderRow = (task: TaskView, todayIso: string, agendaDate?: string): HTMLElement => {
    const key = taskKey(task);
    const ref = taskRef(task);
    const closedHeading = taskClosedHeading(task);
    const closedLabel = taskClosedHeadingLabel(task);
    const meta = taskDateMeta(task, todayIso);
    if (agendaDate) {
      meta.rowLabel = agendaDates({ task, date: agendaDate, deadline: meta.deadlineIso, scheduled: meta.scheduledIso }, todayIso);
      meta.overdue = !!meta.deadlineIso && meta.deadlineIso < todayIso;
      delete meta.lateLabel;
    }
    const tag = taskTag(task.todo);
    const isSelected = selectedByKey.has(key);
    const isBusy = busyKeys.has(key);
    const isFocused = focusedKey === key;
    const isDetail = detailKey() === key && !selectMode;
    const isUnresolved = unresolvedByKey.has(key);

    const place = selectMode ? task.path.split("/").pop() ?? task.path : task.bot;
    // Keep an absolute date together. Name the format in Select, in the
    // accessible name and in Details, where action eligibility matters.
    const owner = selectMode ? undefined : botById(task.bot_id);
    const subtitle = h("span", { class: "rt-row-meta" },
      h("span", { class: "rt-row-place" }, owner ? crew(owner, 18, { pose: "quiet" }) : null, place),
      ref ? [" ", h("span", { class: "rt-ref", title: `Task reference ${ref}` }, ref)] : null,
      tag ? [" ", h("span", { class: ["tag", tag.tone || undefined] }, tag.text)] : null,
      closedLabel
        ? [" ", h("span", {
            class: "rt-closed-ctx",
            title: `Unchecked checkbox under a ${closedHeading} Org heading`,
          }, closedLabel)]
        : null,
      task.repeater ? [" ", h("span", { class: "rt-rep", title: `Repeats ${task.repeater}` }, task.repeater)] : null,
      meta.effectiveField ? " " : null,
      meta.effectiveField
        ? h("span", { class: ["rt-row-date", meta.overdue && "is-overdue"] }, meta.lateLabel
            ? [h("span", null, meta.lateLabel), h("span", { class: "rt-row-when" }, meta.rowLabel.slice(meta.lateLabel.length))]
            : meta.rowLabel)
        : selectMode ? " · " + meta.rowLabel : null);

    if (selectMode) {
      return h("div", {
        class: [
          "rt-row",
          "is-select-mode",
          isSelected && "is-selected",
          isBusy && "is-busy",
          isFocused && "is-focused",
          isUnresolved && "is-unresolved",
        ],
        dataset: { taskKey: key },
      },
        h("button", {
          type: "button",
          role: "checkbox",
          class: "rt-row-select",
          "aria-checked": isSelected ? "true" : "false",
          disabled: isBusy,
          onclick: (e: MouseEvent) => {
            toggleSelect(task, e.shiftKey);
          },
        },
          h("span", { class: ["rt-pick-box", isSelected && "is-checked"], "aria-hidden": "true" },
            icon("check", 14)),
          h("span", { class: "rt-row-body" },
            h("span", { class: "rt-row-title" }, task.title), " ", subtitle),
          isUnresolved
            ? h("span", { class: "rt-unresolved-pill" }, "Unresolved")
            : null));
    }

    const completeLabel = task.repeater
      ? `Complete and repeat (${task.repeater}): ${task.title}`
      : closedLabel
        ? `Mark done (${closedLabel}): ${task.title}`
        : `Mark done: ${task.title}`;

    const checkBtn = h("button", {
      type: "button",
      class: ["rt-check", isBusy && "is-busy"],
      disabled: isBusy,
      "aria-label": completeLabel,
      title: completeLabel,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        if (e.shiftKey) {
          toggleSelect(task, true);
          return;
        }
        focusedKey = key;
        void runSingleAction(task, "done");
      },
    },
      isBusy
        ? h("span", { class: "spinner", "aria-hidden": "true" })
        : h("span", { class: "rt-check-circle", "aria-hidden": "true" }, icon("check", 13))) as HTMLButtonElement;

    const mainBtn = h("button", {
      type: "button",
      class: "rt-row-main",
      // Keep visible words in order for voice control. Add extra context only
      // after the visible title, project, reference, state and date.
      "aria-label": [task.title, place, ref ?? undefined, tag?.text, closedLabel ?? undefined, task.repeater, meta.effectiveField ? meta.rowLabel : undefined,
        isUnresolved ? "Unresolved" : undefined, !meta.effectiveField ? meta.reviewLabel : undefined,
        task.repeater ? "Repeating task" : undefined, "Open details"].filter(Boolean).join(", "),
      "aria-expanded": isDetail ? "true" : undefined,
      onclick: (e: MouseEvent) => {
        if (e.shiftKey) {
          toggleSelect(task, true);
          return;
        }
        openDetail(task, e.currentTarget as HTMLElement);
      },
    },
      h("span", { class: "rt-row-body" },
        h("span", { class: "rt-row-title" }, task.title), " ", subtitle),
      isUnresolved ? [" ", h("span", { class: "rt-unresolved-pill" }, "Unresolved")] : null,
      h("span", { class: "rt-row-chev", "aria-hidden": "true" }, icon("chevronRight", 16))) as HTMLButtonElement;

    return h("div", {
      class: [
        "rt-row",
        isDetail && "is-detail",
        isBusy && "is-busy",
        isFocused && "is-focused",
        isUnresolved && "is-unresolved",
      ],
      dataset: { taskKey: key },
    }, checkBtn, mainBtn);
  };

  const redraw = (): void => {
    const data = currentData;
    const todayIso = currentTodayIso();
    lastTodayIso = todayIso;
    dateLine.replaceChildren(roomDay(formatVaultHeadingDate(todayIso)));

    const byKey = new Map(data.tasks.map(t => [taskKey(t), t]));
    // A sync tool can briefly remove a whole file. Remember only unresolved
    // identities from the current receipt, never an absent row as an action
    // target. All counts and writes below intersect with the latest open tasks.
    const batch = activeReceipt?.kind === "batch" ? activeReceipt.receipt : null;
    const pending = new Set(batch
      ? [...batch.failed, ...batch.needsConfirm, ...batch.unknown].map(({ task }) => taskKey(task))
      : []);
    const failures = new Set(batch?.failed.map(({ task }) => taskKey(task)));
    let changed = false;
    for (const [key, seen] of unresolvedByKey) {
      const live = byKey.get(key);
      if (!live ? !pending.has(key) : !taskReviewMatches(seen, live, failures.has(key))) {
        unresolvedByKey.delete(key);
      }
    }
    for (const [key, seen] of selectedByKey) {
      const live = byKey.get(key);
      const failed = failures.has(key) && unresolvedByKey.get(key) === seen;
      if (!live ? !unresolvedByKey.has(key) : !taskReviewMatches(seen, live, failed)) {
        selectedByKey.delete(key);
        if (lastSelectedKey === key) lastSelectedKey = null;
        if (live && !busyKeys.has(key)) changed = true;
      }
    }
    if (focusedKey && !byKey.has(focusedKey)) focusedKey = null;
    if (detailReview) {
      const key = taskKey(detailReview);
      const live = byKey.get(key);
      if (!live || !taskReviewMatches(detailReview, live)) {
        if (live && !busyKeys.has(key)) changed = true;
        detailReview = null;
        sheetCloseFn?.({ restoreFocus: false, immediate: true });
      }
    }
    if (changed) toast("The source changed. Review the task again before acting.");

    const scopedBotId = filters.botId;
    if (scopedBotId) root.dataset.scopedBot = scopedBotId;
    else delete root.dataset.scopedBot;

    const loadError = store.get().tasksError;
    replace(errorHost,
      loadError
        ? h("section", { class: "rt-receipt is-danger", role: "alert" },
            h("p", { class: "rt-receipt-meta" }, loadError),
            h("div", { class: "rt-receipt-actions" },
              h("button", {
                type: "button",
                class: "btn primary",
                onclick: () => {
                  store.set({ tasksError: null });
                  void loadTasks().catch(fail);
                },
              }, "Try again"),
              scopedBotId
                ? h("button", {
                    type: "button",
                    class: "btn",
                    dataset: { action: "all-tasks" },
                    onclick: () => widenToAllTasks({ retryOnError: true }),
                  }, "All tasks")
                : null))
        : null);

    const coverage = taskListScope(data);
    scopeNote.textContent = coverage.note;
    const hasTasks = data.tasks.length > 0;
    if (!hasTasks && selectedByKey.size === 0) selectMode = false;
    root.classList.toggle("is-select-mode", selectMode && hasTasks);
    browseHeader.classList.toggle("hidden", selectMode && hasTasks);
    selectToggleBtn.classList.toggle("hidden", !hasTasks);
    filterPanel.classList.toggle("hidden", !hasTasks);
    filtersBar.classList.toggle("hidden", !hasTasks && !scopedBotId);
    kbdHint.classList.toggle("hidden", !hasTasks);

    replace(receiptHost, renderReceiptBanner());

    const route = store.get().route;
    const range: AgendaRange = route.view === "tasks" ? route : {};
    const mode = range.agenda;
    const chooseRange = (next: AgendaRange): void => {
      filters = { ...filters, date: "all" };
      detailReview = null;
      focusedKey = null;
      const dest: Route = { view: "tasks", ...(filters.botId ? { bot: filters.botId } : {}), ...next };
      appliedRoute = dest;
      replaceRoute(dest);
    };
    const drawCalendar = (calendar?: AgendaData) => {
      const active = document.activeElement;
      const prev = active instanceof HTMLElement && agendaHost.contains(active) ? active.dataset.agenda : null;
      replace(agendaHost, agendaControls(range, calendar, todayIso, chooseRange));
      if (prev) {
        const buttons = [...agendaHost.querySelectorAll<HTMLButtonElement>("button")];
        const b = buttons.find(b => b.dataset.agenda === prev) ?? buttons.find(b => b.getAttribute("aria-pressed") === "true");
        b?.focus({ preventScroll: true });
      }
    };
    if (!hasTasks) {
      if (mode) drawCalendar(taskAgenda([], todayIso, range));
      else replace(agendaHost);
      replace(selectHeaderHost);
      replace(batchBarHost);
      if (scopedBotId) {
        const { bot, name } = scopedAgentMeta(scopedBotId, data.tasks);
        replace(filterSummaryHost, renderScopedBar(scopedBotId, {
          tasks: data.tasks,
          detail: data.truncated ? "No listed tasks" : "No open tasks",
        }));
        const emptyMsg = name
          ? (data.truncated
            ? `No open tasks for ${name} in the files checked.`
            : `No open tasks for ${name}.`)
          : "No open tasks for this agent.";
        replace(groupsHost,
          h("div", { class: "rt-empty" },
            h("p", null, emptyMsg),
            h("div", { class: "rt-empty-actions" },
              h("button", {
                type: "button",
                class: "btn",
                dataset: { action: "all-tasks" },
                onclick: () => widenToAllTasks(),
              }, "All tasks"),
              bot && !bot.archived
                ? h("button", {
                    type: "button",
                    class: "btn primary",
                    onclick: (event: MouseEvent) => openAddTask(event.currentTarget as HTMLElement),
                  }, icon("plus", 16), "Add task")
                : null)));
      } else {
        replace(filterSummaryHost);
        replace(groupsHost,
          h("div", { class: "rt-empty" },
            h("p", null, data.truncated ? "No open tasks found in the files checked."
              : "No open tasks. Tasks come from checkboxes in Markdown pages and TODO headings in Org pages."),
            h("button", { type: "button", class: "btn primary", onclick: (event: MouseEvent) => openAddTask(event.currentTarget as HTMLElement) }, icon("plus", 16), "Add task")));
      }
      replace(detailPane);
      root.classList.remove("has-detail-pane");
      currentVisible = [];
      return;
    }

    // Rebuild project/agent filter choices, keeping any active scoped agent even at 0 tasks.
    const agentOpts = taskAgentFilterOptions(data.tasks, store.get().bots, filters.botId);
    replace(
      agentSelect,
      h("option", { value: "" }, "All projects"),
      ...agentOpts.map((o) => h("option", { value: o.id }, `${o.name} (${o.count})`)),
    );
    agentSelect.value = filters.botId;
    agentSelect.closest(".rt-select-wrap")?.classList.toggle("hidden", agentOpts.length <= 1 && !filters.botId);
    typeSelect.value = filters.kind;
    stateSelect.value = filters.state;
    if (searchInput.value !== filters.query) searchInput.value = filters.query;
    clearSearchBtn.classList.toggle("hidden", !filters.query);

    // Independent filtering: compute date chip counts against the other active filters
    const nonDateFiltered = filterTasks(data.tasks, filters, todayIso, matchesAgentFilter, { ignoreDate: true });
    const dateCounts = countDateBuckets(nonDateFiltered, todayIso);
    const calendar = mode ? taskAgenda(nonDateFiltered, todayIso, range) : undefined;
    drawCalendar(calendar);
    dateChipsHost.classList.toggle("hidden", !!mode);
    const visible = mode && calendar ? calendar[mode].map(row => row.task)
      : filterTasks(data.tasks, filters, todayIso, matchesAgentFilter);
    currentVisible = visible;
    selectToggleBtn.classList.toggle("hidden", !hasTasks || (!visible.length && !selectMode));
    const filtered = hasActiveTaskFilters(filters);
    const extraFilters = hasExtraNonAgentFilters(filters);
    const clearExtraFilters = (): void => {
      filters = { ...DEFAULT_TASK_FILTERS, botId: filters.botId };
      searchInput.value = "";
      redraw();
    };
    filterLabel.textContent = filtered ? "Edit filters" : "Filter tasks";
    const { overdue } = filtered ? countDateBuckets(data.tasks, todayIso) : dateCounts;
    taskTotals.textContent = mode
      ? visible.length + (data.truncated ? " listed" : "") + (visible.length === 1 ? " task" : " tasks")
      : coverage.count + (!data.truncated && overdue ? ` · ${overdue} overdue` : "");

    replace(dateChipsHost, DATE_CHIPS.map((chip, idx) => {
      const checked = filters.date === chip.id;
      const count = dateCounts[chip.id];
      return h("button", {
        type: "button",
        role: "radio",
        class: ["rt-chip", chip.id === "overdue" && count > 0 && "is-overdue"],
        "aria-checked": checked ? "true" : "false",
        onclick: () => {
          filters = { ...filters, date: chip.id };
          redraw();
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const nextIdx = (idx + (e.key === "ArrowRight" ? 1 : -1) + DATE_CHIPS.length) % DATE_CHIPS.length;
          filters = { ...filters, date: DATE_CHIPS[nextIdx]!.id };
          redraw();
          dateChipsHost.querySelectorAll<HTMLButtonElement>("button.rt-chip")[nextIdx]?.focus();
        },
      }, h("span", null, chip.label), h("span", { class: "rt-chip-count" }, String(count)));
    }));

    replace(filterSummaryHost,
      filters.botId
        ? renderScopedBar(filters.botId, {
            tasks: data.tasks,
            detail: extraFilters
              ? `${visible.length} matching ${data.truncated ? "listed " : ""}${visible.length === 1 ? "task" : "tasks"}`
              : visible.length === 0
                ? (data.truncated ? "No listed tasks" : "No open tasks")
                : `${visible.length} ${data.truncated ? "listed " : ""}${visible.length === 1 ? "task" : "tasks"}`,
            extraFilters,
            onClearExtra: clearExtraFilters,
          })
        : filtered
          ? h("div", { class: "rt-filter-active" },
              h("span", null, `Showing ${visible.length} of ${data.tasks.length} ${data.truncated ? "listed " : ""}tasks`),
              h("button", {
                type: "button",
                class: "rt-link-btn",
                onclick: () => {
                  filters = { ...DEFAULT_TASK_FILTERS };
                  searchInput.value = "";
                  redraw();
                },
              }, "Clear filters"))
          : null);

    // Sticky Selection Header & Bottom Batch Bar
    const selectedTasks = data.tasks.filter((t) => selectedByKey.has(taskKey(t)));
    if (selectMode) {
      const visibleAllSelected = visible.length > 0 && visible.every((t) => selectedByKey.has(taskKey(t)));
      const visibleKeySet = new Set(visible.map(taskKey));
      const hiddenSelected = selectedTasks.filter((t) => !visibleKeySet.has(taskKey(t))).length;
      const tomorrowIso = shiftIsoDate(todayIso, 1);
      const tomorrowAbs = formatAbsoluteDate(tomorrowIso, todayIso);
      const noneSelected = selectedTasks.length === 0;
      const disableActions = noneSelected || hasUnknownSelection(selectedTasks);

      replace(selectHeaderHost,
        h("div", { class: "rt-select-head", role: "region", "aria-label": "Selection controls" },
          h("div", { class: "rt-select-head-top" },
            h("button", {
              type: "button",
              class: "rt-plain-btn rt-select-cancel",
              onclick: () => {
                selectMode = false;
                selectedByKey.clear();
                lastSelectedKey = null;
                unresolvedByKey.clear();
                redraw();
              },
            }, "Cancel"),
            h("span", { class: "rt-select-mode-label" }, "Selection mode"),
            selectedTasks.length > 0
              ? h("button", {
                  type: "button",
                  class: "rt-link-btn",
                  onclick: () => {
                    selectedByKey.clear();
                    lastSelectedKey = null;
                    unresolvedByKey.clear();
                    redraw();
                  },
                }, "Clear")
              : h("span", { class: "rt-select-spacer", "aria-hidden": "true" })),
          h("div", { class: "rt-select-head-main" },
            h("h2", { class: "rt-select-count" },
              noneSelected ? "Select tasks" : `${selectedTasks.length} selected`),
            visible.length > 0
              ? h("button", {
                  type: "button",
                  class: "btn small rt-scope-btn",
                  onclick: () => {
                    if (visibleAllSelected) {
                      for (const t of visible) selectedByKey.delete(taskKey(t));
                    } else {
                      for (const t of visible) selectedByKey.set(taskKey(t), t);
                    }
                    redraw();
                  },
                }, selectionScopeLabel({
                  count: visible.length,
                  allSelected: visibleAllSelected,
                  filtered: filtered || !!mode,
                  truncated: data.truncated,
                }))
              : null),
          h("p", { class: "rt-select-summary" },
            selectionFormatSummary(selectedTasks),
            hiddenSelected > 0 ? ` (${hiddenSelected} hidden by current filters)` : "")));

      replace(batchBarHost,
        h("div", { class: "rt-batch-bar", role: "toolbar", "aria-label": "Batch task actions" },
          h("button", {
            type: "button",
            class: "btn rt-batch-btn",
            disabled: disableActions,
            onclick: () => openBatchEligibilityReview(selectedTasks, visible, { kind: "done" }),
          }, icon("check", 16), h("span", null, "Mark done")),
          h("button", {
            type: "button",
            class: "btn rt-batch-btn",
            disabled: disableActions,
            title: `Move eligible Org tasks to ${tomorrowAbs}`,
            onclick: () => openBatchEligibilityReview(selectedTasks, visible, { kind: "postpone", date: tomorrowIso }),
          }, icon("clock", 16), h("span", null, "Tomorrow")),
          h("button", {
            type: "button",
            class: "btn rt-batch-btn",
            disabled: disableActions,
            onclick: (e: MouseEvent) => {
              openPostponeMenu(e.currentTarget as HTMLElement, undefined, (date) => {
                openBatchEligibilityReview(selectedTasks, visible, { kind: "postpone", date });
              }, { allowClear: true, bothDates: selectedTasks.some(t => t.deadline && t.scheduled) });
            },
          }, icon("edit", 16), h("span", null, "Date…")),
          h("button", {
            type: "button",
            class: "btn rt-batch-btn",
            disabled: disableActions,
            onclick: (e: MouseEvent) => {
              openStatusMenu(e.currentTarget as HTMLElement, selectedTasks, (todo, label) => {
                openBatchEligibilityReview(selectedTasks, visible, { kind: "state", todo, todoLabel: label });
              });
            },
          }, icon("zap", 16), h("span", null, "Status…")),
          h("button", {
            type: "button",
            class: "btn danger rt-batch-btn",
            disabled: disableActions,
            onclick: () => openBatchEligibilityReview(selectedTasks, visible, { kind: "delete" }),
          }, icon("trash", 16), h("span", null, "Delete"))));
    } else {
      replace(selectHeaderHost);
      replace(batchBarHost);
    }

    // Real Date Groups: Overdue, Today, Next 7 days, Later or undated
    if (!visible.length && mode && calendar) {
      const which = mode === "next" ? "undated next actions" : mode === "deadlines" ? "past deadlines"
        : mode === "scheduled" ? "past schedules" : range.day ? "tasks on " + formatAbsoluteDate(range.day, todayIso) : "tasks in these seven days";
      replace(groupsHost, h("div", { class: "rt-empty" },
        h("p", null, "No " + which + (data.truncated ? " in the listed tasks" : "") + (filtered ? " match these filters." : ".")),
        h("button", { type: "button", class: "btn", onclick: () => chooseRange(range.day
          ? { agenda: "week", from: range.from } : mode !== "week" ? { agenda: "week" } : {}) },
          range.day ? "Show the week" : mode !== "week" ? "Show this week" : "Show the list")));
    } else if (!visible.length) {
      if (filters.botId) {
        const { bot, name } = scopedAgentMeta(filters.botId, data.tasks);
        const msg = extraFilters
          ? (name
            ? (data.truncated
              ? `No listed tasks for ${name} match the current filters.`
              : `No tasks for ${name} match the current filters.`)
            : "No tasks for this agent match the current filters.")
          : (name
            ? (data.truncated
              ? `No open tasks for ${name} in the files checked.`
              : `No open tasks for ${name}.`)
            : "No open tasks for this agent.");
        replace(groupsHost,
          h("div", { class: "rt-empty" },
            h("p", null, msg),
            h("div", { class: "rt-empty-actions" },
              extraFilters
                ? h("button", {
                    type: "button",
                    class: "btn",
                    onclick: clearExtraFilters,
                  }, "Clear filters")
                : null,
              h("button", {
                type: "button",
                class: "btn",
                dataset: { action: "all-tasks" },
                onclick: () => widenToAllTasks(),
              }, "All tasks"),
              !extraFilters && bot && !bot.archived
                ? h("button", {
                    type: "button",
                    class: "btn primary",
                    onclick: (event: MouseEvent) => openAddTask(event.currentTarget as HTMLElement),
                  }, icon("plus", 16), "Add task")
                : null)));
      } else {
        replace(groupsHost,
          h("div", { class: "rt-empty" },
            h("p", null, data.truncated ? "No tasks in this list match the current filters."
              : filtered ? "No tasks match the current filters." : "No open tasks."),
            filtered
              ? h("button", {
                  type: "button",
                  class: "btn",
                  onclick: () => {
                    filters = { ...DEFAULT_TASK_FILTERS };
                    searchInput.value = "";
                    redraw();
                  },
                }, "Show all tasks")
              : null));
      }
    } else {
      const groups = calendar ? agendaGroups(calendar, range, todayIso) : groupTasksByDate(visible, todayIso);
      replace(groupsHost, groups.map((group) => {
        const allInGroup = group.tasks.every((t) => selectedByKey.has(taskKey(t)));
        return h("section", { class: ["rt-group", group.id === "overdue" && "is-overdue"], dataset: { dateGroup: group.id } },
          h("div", { class: "rt-group-head" },
            h("h2", { class: "rt-group-title" },
              group.label,
              h("span", { class: "rt-group-count" }, String(group.tasks.length))),
            selectMode
              ? h("button", {
                  type: "button",
                  class: "rt-group-select",
                  onclick: () => {
                    for (const t of group.tasks) {
                      const k = taskKey(t);
                      if (allInGroup) selectedByKey.delete(k);
                      else selectedByKey.set(k, t);
                    }
                    redraw();
                  },
                }, selectionScopeLabel({
                  count: group.tasks.length,
                  allSelected: allInGroup,
                  groupLabel: group.label,
                  filtered: filtered || !!mode,
                  truncated: data.truncated,
                }))
              : null),
          h("div", { class: "rt-group-list" }, group.tasks.map((t) => renderRow(t, todayIso, mode && mode !== "next" ? group.id : undefined))));
      }));
    }

    // Desktop side detail pane
    const wide = isWideDesktopLayout(root);
    const detailTask = detailReview ?? undefined;
    if (wide && !selectMode) {
      root.classList.add("has-detail-pane");
      detailPane.setAttribute("aria-label", detailTask ? "Task details" : "Tasks by project");
      if (detailTask) {
        replace(detailPane, buildTaskDetailContent(detailTask, todayIso, {
          isModalSheet: false,
          onClose: (closeOpts) => closeDetail({ restoreFocus: true, ...closeOpts }),
        }));
      } else {
        const unscoped = filterTasks(data.tasks, { ...filters, botId: "" }, todayIso, matchesAgentFilter, { ignoreDate: !!mode });
        const available = mode ? taskAgenda(unscoped, todayIso, range)[mode].map(row => row.task) : unscoped;
        const projects = [{ id: "", name: "All projects" }, ...agentOpts];
        const focused = detailPane.contains(document.activeElement)
          ? (document.activeElement as HTMLElement).dataset.project : undefined;
        replace(detailPane, h("div", { class: "rt-projects" },
          h("h2", null, "By project"),
          data.truncated || available.length !== data.tasks.length
            ? h("p", null, `Of ${available.length} ${data.truncated ? "shown" : "matching"} tasks`) : null,
          projects.map(({ id, name }) => {
            const count = id ? available.filter((t) => matchesAgentFilter(t, id)).length : available.length;
            return h("button", {
              type: "button", class: "rt-project", dataset: { project: id },
              "aria-pressed": id === filters.botId ? "true" : "false",
              onclick: (event: MouseEvent) => {
                (event.currentTarget as HTMLElement).focus({ preventScroll: true });
                filters = { ...filters, botId: id };
                if (!syncScopedRouteUrl(filters.botId)) redraw();
                announce(`${name}, ${count} matching ${count === 1 ? "task" : "tasks"}`);
              },
            }, id ? crew(botById(id), 30) : icon("roomsTasks", 22),
            h("span", { class: "rt-project-name" }, name), h("span", { class: "rt-project-count" }, String(count)));
          })));
        if (focused !== undefined) {
          [...detailPane.querySelectorAll<HTMLButtonElement>(".rt-project")]
            .find((button) => button.dataset.project === focused)?.focus({ preventScroll: true });
        }
      }
    } else {
      root.classList.remove("has-detail-pane");
      replace(detailPane);
    }
  };

  const focusRow = (key: string): void => {
    focusedKey = key;
    root.querySelector<HTMLElement>(".rt-row.is-focused")?.classList.remove("is-focused");
    const row = [...root.querySelectorAll<HTMLElement>(".rt-row")].find((el) => el.dataset.taskKey === key);
    if (row) {
      row.classList.add("is-focused");
      row.scrollIntoView({ block: "nearest" });
      const btn = row.querySelector<HTMLElement>(".rt-row-select, .rt-row-main");
      btn?.focus({ preventScroll: true });
    }
  };

  const anchorForKey = (key: string): HTMLElement | null => {
    const row = [...root.querySelectorAll<HTMLElement>(".rt-row")].find((el) => el.dataset.taskKey === key);
    return row?.querySelector<HTMLElement>(".rt-row-main, .rt-row-select") ?? row ?? null;
  };

  // Midnight rollover check while the Tasks view stays open.
  const midnightTimer = window.setInterval(() => {
    if (!root.isConnected) {
      clearInterval(midnightTimer);
      return;
    }
    const nowToday = currentTodayIso();
    if (nowToday !== lastTodayIso) {
      redraw();
    }
  }, 30_000);

  // Keep desktop split vs phone sheet synchronized on viewport resize.
  const onResize = (): void => {
    if (!root.isConnected) {
      window.removeEventListener("resize", onResize);
      return;
    }
    if (detailReview && isWideDesktopLayout(root) && sheetCloseFn) {
      const keepReview = detailReview;
      sheetCloseFn({ restoreFocus: false, immediate: true });
      detailReview = keepReview;
    }
    redraw();
  };
  window.addEventListener("resize", onResize);

  // Close any open modal detail sheet cleanly if the user navigates away from Tasks.
  const unsubRoute = store.on(["route"], (s) => {
    if (s.route.view !== "tasks") {
      appliedRoute = s.route;
      sheetCloseFn?.({ restoreFocus: false, immediate: true });
    }
    if (!root.isConnected) {
      sheetCloseFn?.({ restoreFocus: false, immediate: true });
      unsubRoute();
    }
  });

  const update = (data: TasksPayload): void => {
    currentData = data;
    activeView = {
      root,
      searchInput,
      visibleTasks: () => currentVisible,
      allTasks: () => currentData.tasks,
      todayIso: () => currentTodayIso(),
      redraw,
      announce,
      focusRow,
      openDetail,
      closeDetail,
      isDetailSheetOpen: () => sheetCloseFn !== null,
      anchorForKey,
    };
    redraw();
  };

  const shell: RoomsTasksShell = { root, update };
  roomsShells.set(root, shell);
  return shell;
}

// Scoped Tasks is a destination from a note or Space. Keep its return
// control available even while fetching or after a load failure.
function taskHeading(): HTMLElement[] {
  return [
    h("button", { type: "button", class: "icon-btn rt-phone-back", "aria-label": "Back", onclick: goBack },
      icon("chevronLeft", 20)),
    h("h1", { class: "rt-title" }, "Tasks"),
  ];
}

function roomsTasksSkeleton(scopedBotId?: string): HTMLElement {
  return h("div", {
    class: "tasks-view rooms-tasks tasks-skeleton",
    dataset: scopedBotId ? { scopedBot: scopedBotId } : undefined,
  },
    h("div", { class: "rt-list-col" },
      h("div", { class: "rt-date-line" }, formatVaultHeadingDate(currentTodayIso())),
      h("div", { class: "rt-head-row" }, ...taskHeading()),
      scopedBotId ? renderScopedBar(scopedBotId, { detail: "Loading…" }) : null,
      h("section", { class: "rt-group" },
        skeletonLines(["76%", "88%", "62%"], { title: true, label: "Loading tasks" }))));
}

export function renderRoomsTasks(prev?: HTMLElement | null): HTMLElement {
  const s = store.get();
  syncRouteScope(s.route);
  const scopedBotId = filters.botId || undefined;
  const data = s.tasks;
  if (!data) {
    activeView = null;
    if (s.tasksError) {
      return h("div", {
        class: "tasks-view rooms-tasks tasks-error",
        dataset: scopedBotId ? { scopedBot: scopedBotId } : undefined,
      },
        h("div", { class: "rt-list-col" },
          h("div", { class: "rt-date-line" }, formatVaultHeadingDate(currentTodayIso())),
          h("div", { class: "rt-head-row" }, ...taskHeading()),
          scopedBotId ? renderScopedBar(scopedBotId, { detail: "Couldn’t load tasks", retryOnError: true }) : null,
          h("section", { class: "rt-receipt is-danger", role: "alert" },
            h("p", { class: "rt-receipt-meta" }, s.tasksError),
            h("div", { class: "rt-receipt-actions" },
              h("button", {
                type: "button",
                class: "btn primary",
                onclick: () => {
                  store.set({ tasksError: null });
                  void loadTasks().catch(fail);
                },
              }, "Try again"),
              scopedBotId
                ? h("button", {
                    type: "button",
                    class: "btn",
                    dataset: { action: "all-tasks" },
                    onclick: () => widenToAllTasks({ retryOnError: true }),
                  }, "All tasks")
                : null))));
    }
    void loadTasks().catch(fail);
    return roomsTasksSkeleton(scopedBotId);
  }

  const existing = prev ? roomsShells.get(prev) : undefined;
  const shell = existing ?? createRoomsTasksShell();
  shell.update(data);
  return shell.root;
}
