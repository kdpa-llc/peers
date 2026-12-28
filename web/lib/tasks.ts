/** Pure formatting, date-grouping, filtering, eligibility, and outcome helpers for Tasks. */
import { extractIsoDate, parseIsoDateParts, shiftIsoDate, type AgendaRange } from "../../src/vault/agenda.ts";
export { extractIsoDate, parseIsoDateParts, shiftIsoDate };
import type { TaskList, TaskView } from "../types.ts";
import { isOrgPath, orgListBoundary, orgSubtreeInfo, parseOrg } from "../../src/vault/org.ts";

/** Contract #20. A file scan limit can apply even when all its results fit. */
export type TaskWindow = Omit<TaskList, "tasks"> & { tasks: readonly unknown[] };

export function taskFileScope(list: TaskWindow): string {
  if (list.task_file_limit) {
    const count = list.task_file_limit.toLocaleString("en-US");
    return `Only the ${count} most recently changed files were checked for tasks.`;
  }
  // Older servers returned one flag for both limits. Avoid inferring file size.
  return list.truncated && list.total === list.tasks.length ? "Some files were not checked for tasks." : "";
}

export function taskListScope(list: TaskWindow): { count: string; note: string } {
  const shown = list.tasks.length;
  if (!list.truncated) return { count: `${list.total} open`, note: "" };
  const coverage = taskFileScope(list);
  const limited = shown < list.total;
  const count = limited ? `${shown} of ${list.total} found` : `${shown} found`;
  const note = [
    coverage,
    limited ? `Showing the first ${shown} of ${list.total} open tasks found.` : "",
    shown ? "Filters apply to the tasks shown." : "",
  ].filter(Boolean).join(" ");
  return { count, note };
}

type TaskTag = { text: string; tone: "next" | "waiting" | "" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const LONG_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const LONG_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;
const ORG_HEADING = /^(\*+)(\s+)(.*)$/;
const CHECKBOX_LINE = /^(\s*(?:[-+*]|\d+[.)])\s+\[)([ xX-])(\].*)$/;
const SHORT_TID = /^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/;
const MAX_TID_LENGTH = 16;
const OPAQUE_BOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** Only calendar dates, known views and opaque bot identifiers enter task routes. */
function calendarRange(agenda?: string | null, from?: string | null, day?: string | null): AgendaRange {
  if (agenda === "deadlines" || agenda === "scheduled" || agenda === "next") return { agenda };
  if (agenda !== "week") return {};
  if (!from || from !== extractIsoDate(from) || from < "0100-01-01" || from > "9999-12-25") return { agenda };
  if (day && day === extractIsoDate(day) && day >= from && day <= shiftIsoDate(from, 6)) return { agenda, from, day };
  return { agenda, from };
}

export function parseTasksRouteHash(rawHash: string): ({ view: "tasks"; bot?: string } & AgendaRange) | null {
  const clean = rawHash.replace(/^#\/?/, "");
  if (clean === "tasks") return { view: "tasks" };
  if (!clean.startsWith("tasks?")) return null;
  const params = new URLSearchParams(clean.slice(6));
  const bot = params.get("bot")?.trim();
  return { view: "tasks", ...(bot && OPAQUE_BOT_ID.test(bot) ? { bot } : {}),
    ...calendarRange(params.get("agenda"), params.get("from"), params.get("day")) };
}

/** Build the canonical hash without search text, references or note paths. */
export function tasksRouteHash(bot?: string, range: AgendaRange = {}): string {
  const params = new URLSearchParams();
  if (bot && OPAQUE_BOT_ID.test(bot.trim())) params.set("bot", bot.trim());
  for (const [key, value] of Object.entries(calendarRange(range.agenda, range.from, range.day))) params.set(key, value);
  return params.size ? "#/tasks?" + params.toString() : "#/tasks";
}

/** Return the agent eligible for scoped page/Space Tasks navigation (known non-vault, non-archived). */
export function scopedTasksOwner<
  T extends { id: string; name: string; kind: "vault" | "folder" | "page"; archived?: boolean },
>(owner: T | null | undefined): T | null {
  if (!owner) return null;
  if (owner.kind !== "folder" && owner.kind !== "page") return null;
  if (owner.archived) return null;
  const id = owner.id?.trim();
  const name = owner.name?.trim();
  if (!id || !name || !OPAQUE_BOT_ID.test(id)) return null;
  return owner;
}

/** Unobtrusive page/Space overflow menu label for opening scoped Tasks (no unreliable counts). */
export function scopedTasksMenuLabel(agentName: string): string {
  return `Tasks for ${agentName.trim()}`;
}

/** Branch path prefix owned by a folder or page agent (matches existing Tasks project filter semantics). */
function agentBranchPrefixFor(
  bot: { kind: "vault" | "folder" | "page"; path?: string } | null | undefined,
): string | null {
  if (!bot || !bot.path) return null;
  if (bot.kind === "folder") return `${bot.path}/`;
  if (bot.kind === "page") return `${bot.path.replace(/\.(md|markdown|org)$/i, "")}/`;
  return null;
}

/** True when `task` belongs to `botId` directly or sits under that agent's folder/companion branch. */
export function matchesTaskAgent(
  task: Pick<TaskView, "bot_id" | "path">,
  botId: string,
  bot?: { kind: "vault" | "folder" | "page"; path?: string } | null,
): boolean {
  if (!botId) return true;
  if (task.bot_id === botId) return true;
  const prefix = agentBranchPrefixFor(bot);
  return prefix !== null && task.path.startsWith(prefix);
}

type TaskAgentFilterOption = {
  id: string;
  name: string;
  count: number;
  known: boolean;
};

/**
 * Count how many tasks belong to each agent (directly or under its branch prefix) in a single O(tasks × depth + bots) pass.
 */
export function countTasksByAgent(
  tasks: readonly Pick<TaskView, "bot_id" | "path">[],
  bots: readonly { id: string; kind: "vault" | "folder" | "page"; path?: string }[],
): Map<string, number> {
  const counts = new Map<string, number>();
  const byPrefix = new Map<string, string[]>();
  for (const b of bots) {
    const prefix = agentBranchPrefixFor(b);
    if (!prefix) continue;
    let list = byPrefix.get(prefix);
    if (!list) {
      list = [];
      byPrefix.set(prefix, list);
    }
    list.push(b.id);
  }
  for (const t of tasks) {
    counts.set(t.bot_id, (counts.get(t.bot_id) ?? 0) + 1);
    if (byPrefix.size > 0) {
      for (let i = t.path.indexOf("/"); i >= 0; i = t.path.indexOf("/", i + 1)) {
        const matched = byPrefix.get(t.path.slice(0, i + 1));
        if (!matched) continue;
        for (const bid of matched) {
          if (bid !== t.bot_id) counts.set(bid, (counts.get(bid) ?? 0) + 1);
        }
      }
    }
  }
  return counts;
}

/**
 * Build sorted project/agent filter options from live tasks and known bots.
 * Always preserves an active `activeBotId` even at 0 matching tasks so scoped views never silently widen.
 */
export function taskAgentFilterOptions(
  tasks: readonly TaskView[],
  bots: readonly { id: string; name: string; kind: "vault" | "folder" | "page"; path?: string }[],
  activeBotId: string,
): TaskAgentFilterOption[] {
  const byId = new Map(bots.map((b) => [b.id, b] as const));
  const nameFromTask = new Map<string, string>();
  for (const t of tasks) {
    if (!nameFromTask.has(t.bot_id) && t.bot) nameFromTask.set(t.bot_id, t.bot);
  }
  const counts = countTasksByAgent(tasks, bots);
  const candidateIds = new Set<string>(counts.keys());
  const active = activeBotId.trim();
  if (active) candidateIds.add(active);

  return [...candidateIds]
    .map((id) => {
      const bot = byId.get(id);
      const fromTask = nameFromTask.get(id);
      const name = bot?.name ?? fromTask ?? "Unavailable agent";
      return { id, name, count: counts.get(id) ?? 0, known: Boolean(bot || fromTask) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Valid short Org `:TID:` reference label (e.g. "T042", "OPS-12"), or null.
 * Reads only the `:TID:` property; never exposes arbitrary drawer properties,
 * invents IDs, or implies uniqueness.
 */
export function taskRef(task: { properties?: Record<string, string> } | null | undefined): string | null {
  const props = task?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return null;
  let raw: unknown;
  if (Object.prototype.hasOwnProperty.call(props, "TID")) {
    raw = props.TID;
  } else {
    for (const key of Object.keys(props)) {
      if (key.trim().toUpperCase() === "TID") {
        raw = props[key];
        break;
      }
    }
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > MAX_TID_LENGTH) return null;
  if (!/\d/.test(trimmed) || !SHORT_TID.test(trimmed)) return null;
  return trimmed;
}

/**
 * Exact closed Org heading keyword enclosing an unchecked checkbox, or null.
 * Context only (contract #23, ADR 0048): never applies to Org headings or Markdown files,
 * and never changes write identity, dates, or completion state.
 */
export function taskClosedHeading(
  task: { closed_heading?: string; todo?: string; level?: number; path?: string } | null | undefined,
): string | null {
  if (!task) return null;
  if (task.todo?.trim() || typeof task.level === "number") return null;
  if (typeof task.path === "string" && task.path && !/\.org$/i.test(task.path)) return null;
  if (typeof task.closed_heading !== "string") return null;
  const keyword = task.closed_heading.trim();
  if (!keyword || /\s/.test(keyword)) return null;
  return keyword;
}

/** Concise display label for an unchecked checkbox inside a closed Org section (e.g. "Under CANCELLED"). */
export function taskClosedHeadingLabel(
  task: { closed_heading?: string; todo?: string; level?: number; path?: string } | null | undefined,
): string | null {
  const keyword = taskClosedHeading(task);
  return keyword ? `Under ${keyword}` : null;
}

/** Sentence-case task tag and tone; plain TODO or absent keyword gets no tag. */
export function taskTag(todo?: string): TaskTag | null {
  const raw = todo?.trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper === "TODO") return null;
  if (upper === "NEXT") return { text: "Next", tone: "next" };
  if (upper === "WAITING") return { text: "Waiting", tone: "waiting" };
  if (upper === "HOLD") return { text: "Hold", tone: "waiting" };
  return { text: upper.charAt(0) + upper.slice(1).toLowerCase(), tone: "" };
}

const TZ_DATE_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

/** Calendar YYYY-MM-DD for `now` in the vault's IANA time zone (falling back to local calendar date). */
export function vaultTodayIso(now: Date, tz?: string): string {
  const cleanTz = tz?.trim();
  if (cleanTz) {
    try {
      let fmt = TZ_DATE_FMT_CACHE.get(cleanTz);
      if (!fmt) {
        fmt = new Intl.DateTimeFormat("en-US", {
          timeZone: cleanTz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        });
        if (TZ_DATE_FMT_CACHE.size < 32) TZ_DATE_FMT_CACHE.set(cleanTz, fmt);
      }
      const parts = fmt.formatToParts(now);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d && parseIsoDateParts(`${y}-${m}-${d}`)) {
        return `${y.padStart(4, "0")}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
      }
    } catch {
      /* invalid time zone falls back to local date */
    }
  }
  return localIso(now);
}

/** Shift a strict YYYY-MM-DD calendar date forward by `months` months, clamping day to month length. */
function shiftIsoMonths(iso: string, months: number): string {
  const p = parseIsoDateParts(iso);
  if (!p) return iso;
  const probe = new Date(Date.UTC(p.y, p.m - 1 + months, 1));
  const maxDay = new Date(Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth() + 1, 0)).getUTCDate();
  const d = Math.min(p.d, maxDay);
  return `${String(probe.getUTCFullYear()).padStart(4, "0")}-${String(probe.getUTCMonth() + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Day of week (0 = Sun .. 6 = Sat) for a strict YYYY-MM-DD calendar date. */
function isoWeekday(iso: string): number {
  const p = parseIsoDateParts(iso);
  if (!p) return 0;
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
}

/** Full English heading date for a vault calendar day (e.g. "Friday 11 December"). */
export function formatVaultHeadingDate(todayIso: string): string {
  const p = parseIsoDateParts(todayIso);
  if (!p) return todayIso;
  const dow = isoWeekday(todayIso);
  return `${LONG_DAYS[dow]} ${p.d} ${LONG_MONTHS[p.m - 1]}`;
}

/** Short English absolute date ("Sat 12 Dec", with year when different from `referenceIso`). */
export function formatAbsoluteDate(iso: string, referenceIso?: string): string {
  const p = parseIsoDateParts(iso);
  if (!p) return iso;
  const ref = parseIsoDateParts(referenceIso);
  const dow = isoWeekday(iso);
  const base = `${DAYS[dow]} ${p.d} ${MONTHS[p.m - 1]}`;
  return ref && p.y === ref.y ? base : (ref ? `${base} ${p.y}` : base);
}

/** Whole calendar days from one strict ISO date to a later one. */
function isoDaysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** A readable Org planning date. Any time, range or repeater stays as written. */
export function orgDateLabel(raw: string, now: Date): string {
  const m = /^(\d{4}-\d{2}-\d{2})(?:\s+[^\s\d+.-]+\.?)?(.*)$/.exec(raw.trim());
  if (!m || !parseIsoDateParts(m[1])) return raw;
  const rest = m[2]!.trim();
  return formatAbsoluteDate(m[1]!, vaultTodayIso(now)) + (rest ? " · " + rest : "");
}

type PostponePreset = { id: string; label: string; date: string; hint: string };

function localIso(d: Date): string {
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Quick postpone date presets relative to a vault `todayIso` (YYYY-MM-DD). */
export function postponePresetsForToday(todayIso: string): PostponePreset[] {
  const tomorrow = shiftIsoDate(todayIso, 1);
  const inThree = shiftIsoDate(todayIso, 3);
  const dow = isoWeekday(todayIso);
  const daysToNextMon = dow === 0 ? 1 : 8 - dow;
  const nextMon = shiftIsoDate(todayIso, daysToNextMon);
  const nextWeek = shiftIsoDate(todayIso, 7);
  const nextMonth = shiftIsoMonths(todayIso, 1);
  const presets: PostponePreset[] = [
    { id: "tomorrow", label: "Tomorrow", date: tomorrow, hint: formatAbsoluteDate(tomorrow, todayIso) },
    { id: "3d", label: "In 3 days", date: inThree, hint: formatAbsoluteDate(inThree, todayIso) },
  ];
  if (nextMon !== tomorrow && nextMon !== inThree) {
    presets.push({ id: "next-mon", label: "Next Monday", date: nextMon, hint: formatAbsoluteDate(nextMon, todayIso) });
  }
  if (nextWeek !== nextMon) {
    presets.push({ id: "next-week", label: "Next week", date: nextWeek, hint: formatAbsoluteDate(nextWeek, todayIso) });
  }
  presets.push({ id: "next-month", label: "Next month", date: nextMonth, hint: formatAbsoluteDate(nextMonth, todayIso) });
  return presets;
}

const TASK_KEY_CACHE = new WeakMap<object, { path: string; line: number; title: string; key: string }>();

/** Stable key identifying a task across renders. */
export function taskKey(task: { path: string; line: number; title: string }): string {
  const cached = TASK_KEY_CACHE.get(task);
  if (cached && cached.path === task.path && cached.line === task.line && cached.title === task.title) {
    return cached.key;
  }
  const key = JSON.stringify([task.path, task.line, task.title]);
  TASK_KEY_CACHE.set(task, { path: task.path, line: task.line, title: task.title, key });
  return key;
}

function matchesTaskTerms(
  task: { title: string; bot: string; path: string; todo?: string; tags?: string[]; properties?: Record<string, string> },
  terms: readonly string[],
): boolean {
  if (!terms.length) return true;
  const ref = taskRef(task);
  const hay = `${task.title} ${task.bot} ${task.path} ${task.todo ?? ""} ${(task.tags ?? []).join(" ")}${ref ? ` ${ref}` : ""}`.toLowerCase();
  return terms.every((term) => hay.includes(term));
}

/** Case-insensitive multi-term search across a task's title, agent, path, keyword, tags and valid TID reference. */
export function matchesTaskQuery(
  task: { title: string; bot: string; path: string; todo?: string; tags?: string[]; properties?: Record<string, string> },
  rawQuery: string,
): boolean {
  const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return matchesTaskTerms(task, terms);
}

/** True when a task is an Org heading (supports dates and TODO keywords). */
export function isOrgHeadingTask(task: { level?: number; todo?: string; path: string }): boolean {
  return /\.org$/i.test(task.path) && (typeof task.level === "number" || Boolean(task.todo));
}

/** Human-readable format label for a task without inventing capabilities. */
export function taskFormatLabel(task: { level?: number; todo?: string; path: string }): "Org heading" | "Org checkbox" | "Markdown checkbox" {
  if (isOrgHeadingTask(task)) return "Org heading";
  return /\.org$/i.test(task.path) ? "Org checkbox" : "Markdown checkbox";
}

type TaskDateGroupId = "overdue" | "today" | "next7" | "later";

type TaskScheduleField = "deadline" | "scheduled" | "new_scheduled" | null;

type TaskDateMeta = {
  /** Effective date used for grouping (deadline takes precedence over scheduled). */
  effectiveDate?: string;
  /** Governing date field for `effectiveDate`, or null for undated tasks. */
  effectiveField: "deadline" | "scheduled" | null;
  deadlineIso?: string;
  scheduledIso?: string;
  /** True when the effective date is strictly before `todayIso`. */
  overdue: boolean;
  bucket: TaskDateGroupId;
  /** Concise label for list rows (distinguishes due vs scheduled vs checkbox). */
  rowLabel: string;
  /** The leading part of an overdue `rowLabel`, for example "9 days late". */
  lateLabel?: string;
  /** Explicit label for review/detail sheets with absolute date. */
  reviewLabel: string;
};

/**
 * Which planning field `/api/tasks/action` (`postpone`) updates for an Org heading,
 * mirroring `src/vault/task-actions.ts`: DEADLINE if present, else SCHEDULED, else inserts SCHEDULED.
 */
export function taskScheduleField(task: Pick<TaskView, "path" | "level" | "todo" | "deadline" | "scheduled" | "date">): TaskScheduleField {
  if (!isOrgHeadingTask(task)) return null;
  if (extractIsoDate(task.deadline)) return "deadline";
  if (extractIsoDate(task.scheduled)) return "scheduled";
  if (extractIsoDate(task.date)) return "scheduled";
  return "new_scheduled";
}

let lastWeekToday = "";
let lastWeekEnd = "";

/** Classify a strict YYYY-MM-DD date against `todayIso` into the four SPEC §5 date groups. */
function dateBucketFor(iso: string | undefined, todayIso: string): TaskDateGroupId {
  if (!iso || !parseIsoDateParts(iso)) return "later";
  if (iso < todayIso) return "overdue";
  if (iso === todayIso) return "today";
  if (todayIso !== lastWeekToday) {
    lastWeekToday = todayIso;
    lastWeekEnd = shiftIsoDate(todayIso, 7);
  }
  if (iso <= lastWeekEnd) return "next7";
  return "later";
}

type DateMetaCacheEntry = {
  todayIso: string;
  path: string;
  level: number | undefined;
  todo: string | undefined;
  deadline: string | undefined;
  scheduled: string | undefined;
  date: string | undefined;
  meta: TaskDateMeta;
};
const TASK_DATE_META_CACHE = new WeakMap<object, DateMetaCacheEntry>();

/**
 * Compute truthful date metadata for a task relative to vault `todayIso`.
 * Preserves deadline vs scheduled distinction and never invents dates for checkboxes.
 */
export function taskDateMeta(
  task: Pick<TaskView, "path" | "level" | "todo" | "deadline" | "scheduled" | "date">,
  todayIso: string,
): TaskDateMeta {
  const cached = TASK_DATE_META_CACHE.get(task);
  if (
    cached
    && cached.todayIso === todayIso
    && cached.path === task.path
    && cached.level === task.level
    && cached.todo === task.todo
    && cached.deadline === task.deadline
    && cached.scheduled === task.scheduled
    && cached.date === task.date
  ) {
    return cached.meta;
  }
  const deadlineIso = extractIsoDate(task.deadline);
  const scheduledIso = extractIsoDate(task.scheduled);
  const fallbackIso = extractIsoDate(task.date);
  const effectiveDate = deadlineIso ?? scheduledIso ?? fallbackIso;
  const effectiveField: "deadline" | "scheduled" | null = deadlineIso
    ? "deadline"
    : (scheduledIso || fallbackIso)
      ? "scheduled"
      : null;

  let meta: TaskDateMeta;
  if (!effectiveDate || !effectiveField) {
    const isOrgHeading = isOrgHeadingTask(task);
    meta = {
      effectiveField: null,
      overdue: false,
      bucket: "later",
      rowLabel: isOrgHeading ? "Undated" : "Checkbox",
      reviewLabel: isOrgHeading ? "No scheduled date or deadline" : "No date (plain checkbox)",
    };
  } else {
    const bucket = dateBucketFor(effectiveDate, todayIso);
    const overdue = bucket === "overdue";
    const abs = formatAbsoluteDate(effectiveDate, todayIso);
    const fieldWord = effectiveField === "deadline" ? "Deadline" : "Scheduled";
    const rowWord = effectiveField === "deadline" ? "Due" : "Scheduled";
    let rowLabel: string;
    let reviewLabel: string;
    let lateLabel: string | undefined;
    if (overdue) {
      const days = isoDaysBetween(effectiveDate, todayIso);
      const span = days === 1 ? "1 day" : `${days} days`;
      lateLabel = effectiveField === "deadline" ? `${span} late` : `Scheduled ${span} ago`;
      rowLabel = `${lateLabel} · ${abs}`;
      reviewLabel = `${fieldWord} overdue since ${abs}`;
    } else if (bucket === "today") {
      rowLabel = `${rowWord} today`;
      reviewLabel = `${fieldWord} today (${abs})`;
    } else {
      rowLabel = `${rowWord} ${abs}`;
      reviewLabel = `${fieldWord} ${abs}`;
    }

    meta = {
      effectiveDate,
      effectiveField,
      ...(deadlineIso ? { deadlineIso } : {}),
      ...(scheduledIso ? { scheduledIso } : {}),
      overdue,
      bucket,
      rowLabel,
      ...(lateLabel ? { lateLabel } : {}),
      reviewLabel,
    };
  }
  TASK_DATE_META_CACHE.set(task, {
    todayIso,
    path: task.path,
    level: task.level,
    todo: task.todo,
    deadline: task.deadline,
    scheduled: task.scheduled,
    date: task.date,
    meta,
  });
  return meta;
}

type TaskDateGroup = {
  id: TaskDateGroupId;
  label: string;
  tasks: TaskView[];
};

const TASK_DATE_GROUPS: readonly { id: TaskDateGroupId; label: string }[] = [
  { id: "overdue", label: "Overdue" },
  { id: "today", label: "Today" },
  { id: "next7", label: "Next 7 days" },
  { id: "later", label: "Later or undated" },
];

/** Group tasks into Overdue, Today, Next 7 days, and Later or undated using vault `todayIso`. */
export function groupTasksByDate(tasks: TaskView[], todayIso: string): TaskDateGroup[] {
  const map = new Map<TaskDateGroupId, TaskView[]>([
    ["overdue", []],
    ["today", []],
    ["next7", []],
    ["later", []],
  ]);
  for (const t of tasks) {
    const bucket = taskDateMeta(t, todayIso).bucket;
    map.get(bucket)!.push(t);
  }
  return TASK_DATE_GROUPS
    .map((g) => ({ id: g.id, label: g.label, tasks: map.get(g.id)! }))
    .filter((g) => g.tasks.length > 0);
}

export type TaskDateFilter = "all" | TaskDateGroupId;
export type TaskTypeFilter = "all" | "org" | "checkbox" | "closed-heading";
export type TaskStateFilter = "all" | "next" | "waiting" | "todo" | "other";

export type TaskFilterState = {
  date: TaskDateFilter;
  botId: string;
  kind: TaskTypeFilter;
  state: TaskStateFilter;
  query: string;
};

export const DEFAULT_TASK_FILTERS: TaskFilterState = {
  date: "all",
  botId: "",
  kind: "all",
  state: "all",
  query: "",
};

export function hasActiveTaskFilters(f: TaskFilterState): boolean {
  return f.date !== "all" || Boolean(f.botId) || f.kind !== "all" || f.state !== "all" || Boolean(f.query.trim());
}

export function taskMatchesType(
  task: Pick<TaskView, "path" | "level" | "todo" | "closed_heading">,
  kind: TaskTypeFilter,
): boolean {
  if (kind === "all") return true;
  if (kind === "closed-heading") return taskClosedHeading(task) !== null;
  const org = isOrgHeadingTask(task);
  return kind === "org" ? org : !org;
}

export function taskMatchesState(task: Pick<TaskView, "path" | "level" | "todo">, state: TaskStateFilter): boolean {
  if (state === "all") return true;
  const upper = task.todo?.trim().toUpperCase() ?? "";
  if (state === "next") return upper === "NEXT";
  if (state === "waiting") return upper === "WAITING" || upper === "HOLD";
  if (state === "todo") return upper === "" || upper === "TODO";
  return upper !== "" && upper !== "TODO" && upper !== "NEXT" && upper !== "WAITING" && upper !== "HOLD";
}

/** Apply all independent filters (project, type, state, search, and optionally date). */
export function filterTasks(
  tasks: TaskView[],
  filters: TaskFilterState,
  todayIso: string,
  matchesBot: (task: TaskView, botId: string) => boolean,
  opts: { ignoreDate?: boolean } = {},
): TaskView[] {
  const terms = filters.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return tasks.filter((t) => {
    if (filters.botId && !matchesBot(t, filters.botId)) return false;
    if (!taskMatchesType(t, filters.kind)) return false;
    if (!taskMatchesState(t, filters.state)) return false;
    if (terms.length && !matchesTaskTerms(t, terms)) return false;
    if (!opts.ignoreDate && filters.date !== "all") {
      if (taskDateMeta(t, todayIso).bucket !== filters.date) return false;
    }
    return true;
  });
}

/** Count how many tasks fall into each date chip given the other active filters. */
export function countDateBuckets(
  tasksWithoutDateFilter: TaskView[],
  todayIso: string,
): Record<TaskDateFilter, number> {
  const counts: Record<TaskDateFilter, number> = {
    all: tasksWithoutDateFilter.length,
    overdue: 0,
    today: 0,
    next7: 0,
    later: 0,
  };
  for (const t of tasksWithoutDateFilter) {
    counts[taskDateMeta(t, todayIso).bucket]++;
  }
  return counts;
}

/** Truthful scope label for group or visible selection (SPEC §5). */
export function selectionScopeLabel(opts: {
  count: number;
  allSelected: boolean;
  groupLabel?: string;
  filtered: boolean;
  truncated: boolean;
}): string {
  const scope = opts.truncated
    ? "shown"
    : opts.filtered
      ? "matching"
      : "all";
  if (opts.allSelected) {
    return opts.groupLabel ? `Clear ${opts.groupLabel}` : `Clear ${opts.count} ${scope}`;
  }
  if (opts.groupLabel) {
    return scope === "all"
      ? `Select ${opts.count} in ${opts.groupLabel}`
      : `Select ${opts.count} ${scope} in ${opts.groupLabel}`;
  }
  return scope === "all"
    ? `Select all ${opts.count}`
    : `Select ${opts.count} ${scope}`;
}

/** Short breakdown of selected item formats (e.g. "2 Org headings and 1 checkbox selected."). */
export function selectionFormatSummary(tasks: TaskView[]): string {
  if (!tasks.length) return "Select tasks to act on. Selecting never completes or deletes a task.";
  let org = 0;
  let boxes = 0;
  for (const t of tasks) {
    if (isOrgHeadingTask(t)) org++;
    else boxes++;
  }
  const parts: string[] = [];
  if (org > 0) parts.push(`${org} Org heading${org === 1 ? "" : "s"}`);
  if (boxes > 0) parts.push(`${boxes} checkbox${boxes === 1 ? "" : "es"}`);
  return `${parts.join(" and ")} selected.`;
}

export const STATUS_OPTIONS: readonly { todo: string; label: string }[] = [
  { todo: "NEXT", label: "Next" },
  { todo: "TODO", label: "To do" },
  { todo: "WAITING", label: "Waiting" },
  { todo: "HOLD", label: "On hold" },
  { todo: "STARTED", label: "Started" },
  { todo: "SOMEDAY", label: "Someday" },
];
const defaultStates = STATUS_OPTIONS.map(({ todo }) => todo);

export type BatchAction =
  | { kind: "done" }
  | { kind: "postpone"; date: string | null }
  | { kind: "state"; todo: string; todoLabel: string }
  | { kind: "delete" };

type EligibleTaskItem = {
  task: TaskView;
  detail: string;
  repeating?: boolean;
};

export type SkippedTaskItem = {
  task: TaskView;
  reason: string;
};

type BatchEligibility = {
  eligible: EligibleTaskItem[];
  skipped: SkippedTaskItem[];
};

/**
 * Partition selected tasks into eligible and skipped items with exact reasons before dispatch.
 * Server still rechecks every item on write.
 */
export function partitionBatchEligibility(
  tasks: TaskView[],
  action: BatchAction,
  todayIso: string,
): BatchEligibility {
  const eligible: EligibleTaskItem[] = [];
  const skipped: SkippedTaskItem[] = [];

  for (const task of tasks) {
    const org = isOrgHeadingTask(task);
    const meta = taskDateMeta(task, todayIso);
    const fileName = task.path.split("/").pop() ?? task.path;

    if (action.kind === "postpone") {
      if (!org) {
        skipped.push({
          task,
          reason: action.date === null
            ? `Plain checkbox in ${fileName} has no scheduled date or deadline.`
            : `This checkbox has no scheduled date. It will stay in ${fileName}.`,
        });
        continue;
      }
      if (action.date === null) {
        if (!meta.effectiveDate) {
          skipped.push({
            task,
            reason: `Already has no scheduled date or deadline in ${fileName}.`,
          });
          continue;
        }
        const fieldText = meta.deadlineIso && meta.scheduledIso
          ? "Clears deadline and scheduled date"
          : meta.deadlineIso
            ? "Clears deadline"
            : "Clears scheduled date";
        eligible.push({ task, detail: fieldText });
        continue;
      }
      const field = taskScheduleField(task);
      const absTarget = formatAbsoluteDate(action.date, todayIso);
      const detail = field === "deadline"
        ? `Moves deadline to ${absTarget}`
        : field === "scheduled"
          ? `Moves scheduled date to ${absTarget}`
          : `Sets scheduled date to ${absTarget}`;
      eligible.push({ task, detail });
      continue;
    }

    if (action.kind === "state") {
      if (!org) {
        skipped.push({
          task,
          reason: `Plain checkbox in ${fileName} has no Org status keyword. It will stay unchanged.`,
        });
        continue;
      }
      if (!(task.open_keywords ?? defaultStates).includes(action.todo)) {
        skipped.push({ task, reason: `${fileName} does not use the ${action.todo} status. The task will stay unchanged.` });
        continue;
      }
      const current = task.todo ?? "TODO";
      if (current === action.todo) {
        skipped.push({
          task,
          reason: `Already marked ${action.todoLabel} in ${fileName}.`,
        });
        continue;
      }
      eligible.push({ task, detail: `Changes status to ${action.todoLabel}` });
      continue;
    }

    if (action.kind === "done") {
      if (org && task.repeater) {
        eligible.push({
          task,
          repeating: true,
          detail: `Repeating (${task.repeater}) — advances to next occurrence instead of closing`,
        });
      } else {
        eligible.push({
          task,
          detail: org ? "Marks DONE with CLOSED timestamp" : "Checks off checkbox",
        });
      }
      continue;
    }

    // delete
    eligible.push({ task, detail: `Removes task from ${task.path}` });
  }

  return { eligible, skipped };
}

/** Commit button wording and review title that always name the exact count, verb, and target date. */
export function describeBatchActionReview(
  action: BatchAction,
  eligibleCount: number,
  totalSelected: number,
  todayIso: string,
): { heading: string; summary: string; commitLabel: string } {
  const partial = eligibleCount < totalSelected;
  const ofTotal = partial ? ` of ${totalSelected}` : "";
  const noun = eligibleCount === 1 ? "task" : "tasks";

  if (action.kind === "postpone") {
    if (action.date === null) {
      return {
        heading: `Clear date on ${eligibleCount}${ofTotal} ${noun}?`,
        summary: "Removes scheduled dates and deadlines, including any repeaters on those dates.",
        commitLabel: `Clear date on ${eligibleCount}`,
      };
    }
    const abs = formatAbsoluteDate(action.date, todayIso);
    return {
      heading: `Move ${eligibleCount}${ofTotal} ${noun}?`,
      summary: `Eligible Org ${noun} will move to ${abs}.`,
      commitLabel: `Move ${eligibleCount} to ${abs}`,
    };
  }

  if (action.kind === "state") {
    return {
      heading: `Mark ${eligibleCount}${ofTotal} ${noun} as ${action.todoLabel}?`,
      summary: `Eligible Org ${noun} will be updated to ${action.todoLabel}.`,
      commitLabel: `Mark ${eligibleCount} ${action.todoLabel}`,
    };
  }

  if (action.kind === "done") {
    return {
      heading: `Mark ${eligibleCount} ${noun} done?`,
      summary: "Repeating Org tasks will advance to their next date instead of closing.",
      commitLabel: `Mark ${eligibleCount} done`,
    };
  }

  return {
    heading: `Delete ${eligibleCount} ${noun}?`,
    summary: "Review each task, file path, and any nested notes before deleting.",
    commitLabel: `Delete ${eligibleCount} ${noun}`,
  };
}

export type TaskDeleteImpact = {
  found: boolean;
  childHeadings: number;
  bodyLines: number;
  nestedLines: number;
  needsForce: boolean;
  summary: string | null;
};

/**
 * Inspect raw file text (from read-only GET /api/file) to preview nested content
 * affected by deleting a task, mirroring `src/vault/task-actions.ts`.
 */
export function inspectTaskDeletionImpact(
  source: string,
  path: string,
  line: number,
  title: string,
  orgHeading: boolean,
  parsedAtVersion = false,
  orgBlocks?: ReturnType<typeof parseOrg>["blocks"],
): TaskDeleteImpact {
  const normalized = source.replace(/\r\n?/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const lines = trailingNewline ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  const idx = line - 1;
  const lineText = idx >= 0 && idx < lines.length ? lines[idx]! : "";
  // A rendered link, formatted span or wrapped line need not contain the
  // plain title verbatim. Trust the parser only for these exact file bytes.
  const titleMatches = Boolean(lineText) && (parsedAtVersion || lineText.includes(title));

  if (!titleMatches) {
    return {
      found: false,
      childHeadings: 0,
      bodyLines: 0,
      nestedLines: 0,
      needsForce: false,
      summary: "Task moved or changed in file — refresh before deleting.",
    };
  }

  if (orgHeading) {
    const info = orgSubtreeInfo(lines, idx, orgBlocks ?? parseOrg(normalized).blocks);
    if (!info) {
      return {
        found: false, childHeadings: 0, bodyLines: 0, nestedLines: 0, needsForce: false,
        summary: "Review this heading in the source before deleting.",
      };
    }
    const { childHeadings, bodyLines } = info;
    const parts: string[] = [];
    if (childHeadings > 0) parts.push(`${childHeadings} subheading${childHeadings === 1 ? "" : "s"}`);
    if (bodyLines > 0) parts.push(`${bodyLines} line${bodyLines === 1 ? "" : "s"} of notes`);
    const needsForce = childHeadings > 0 || bodyLines > 2;
    return {
      found: true,
      childHeadings,
      bodyLines,
      nestedLines: 0,
      needsForce,
      summary: parts.length ? `Includes ${parts.join(" and ")} under this heading.` : null,
    };
  }

  // Checkbox (Markdown or Org list item)
  if (!CHECKBOX_LINE.test(lineText)) {
    return {
      found: false,
      childHeadings: 0,
      bodyLines: 0,
      nestedLines: 0,
      needsForce: false,
      summary: "Checkbox no longer found at this line — refresh before deleting.",
    };
  }
  const baseIndent = lineText.length - lineText.trimStart().length;
  let nestedLines = 0;
  for (let i = idx + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === "") break;
    if (ORG_HEADING.test(l) || /^#+\s/.test(l) || (isOrgPath(path) && orgListBoundary(l))) break;
    const ind = l.length - l.trimStart().length;
    if (ind > baseIndent) {
      nestedLines++;
      continue;
    }
    break;
  }
  return {
    found: true,
    childHeadings: 0,
    bodyLines: 0,
    nestedLines,
    needsForce: nestedLines > 0,
    summary: nestedLines > 0
      ? `Includes ${nestedLines} indented line${nestedLines === 1 ? "" : "s"} underneath it.`
      : null,
  };
}

/**
 * Classify a mutation transport/HTTP error into definitive rejection ("failed")
 * vs ambiguous delivery ("unknown", where the write may have committed on disk).
 */
export function classifyMutationError(err: unknown): { kind: "failed" | "unknown"; message: string } {
  if (err instanceof TaskRevisionError) return { kind: "failed", message: err.message };
  const status = typeof (err as { status?: unknown })?.status === "number"
    ? (err as { status: number }).status
    : undefined;
  const rawMessage = err instanceof Error ? err.message : String(err);
  if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
    return { kind: "failed", message: rawMessage || `Request rejected (${status}).` };
  }
  if (status === 504 || status === 408 || /timed out/i.test(rawMessage)) {
    return { kind: "unknown", message: "Timed out waiting for confirmation. Check current tasks before acting again." };
  }
  return {
    kind: "unknown",
    message: rawMessage
      ? `Result unknown (${rawMessage}). Check current tasks before acting again.`
      : "Result unknown — connection interrupted. Check current tasks before acting again.",
  };
}

export type BatchOutcomeUndoEntry = { path: string; n: number; hash: string };

type BatchOutcomeItem = {
  task: TaskView;
  detail: string;
};

export type BatchOutcomeReceipt = {
  action: BatchAction;
  headline: string;
  confirmed: BatchOutcomeItem[];
  repeatedCount: number;
  skipped: SkippedTaskItem[];
  failed: BatchOutcomeItem[];
  needsConfirm: { task: TaskView; message: string; detail: string }[];
  unknown: BatchOutcomeItem[];
  undo: BatchOutcomeUndoEntry[];
  touchedFiles: string[];
  safeUndoAvailable: boolean;
  undoNote: string;
};

export type ServerBatchResultShape = {
  applied: number;
  confirmed?: { path: string; line: number; title: string; repeated?: boolean; next_date?: string }[];
  repeated: number;
  needs_confirm: { path: string; line: number; title: string; message: string; detail: string }[];
  failed: { path: string; line: number; title: string; error: string }[];
  undo: BatchOutcomeUndoEntry[];
};

/**
 * Build a truthful multi-bucket batch outcome receipt from the server response,
 * naming confirmed, skipped, confirmed-failed, needs-confirm, and unknown items.
 */
export function buildBatchOutcome(params: {
  action: BatchAction;
  sent: TaskView[];
  skipped: SkippedTaskItem[];
  response?: ServerBatchResultShape;
  error?: unknown;
  todayIso: string;
}): BatchOutcomeReceipt {
  const { action, sent, skipped, response, error, todayIso } = params;
  const touchedFiles = [...new Set(sent.map((t) => t.path))];

  if (!response) {
    const classified = classifyMutationError(error);
    if (classified.kind === "failed") {
      return {
        action,
        headline: `0 updated · ${sent.length} failed`,
        confirmed: [],
        repeatedCount: 0,
        skipped,
        failed: sent.map((task) => ({ task, detail: classified.message })),
        needsConfirm: [],
        unknown: [],
        undo: [],
        touchedFiles,
        safeUndoAvailable: false,
        undoNote: "No files were changed.",
      };
    }
    return {
      action,
      headline: `${sent.length} unresolved (result unknown)`,
      confirmed: [],
      repeatedCount: 0,
      skipped,
      failed: [],
      needsConfirm: [],
      unknown: sent.map((task) => ({ task, detail: classified.message })),
      undo: [],
      touchedFiles,
      safeUndoAvailable: false,
      undoNote: "Outcome is unknown because confirmation was lost. Do not retry blindly — check current tasks first.",
    };
  }

  // Match failed and needs_confirm entries back to sent items (consume each entry at most once).
  const failedPool = [...response.failed];
  const confirmPool = [...response.needs_confirm];
  const failed: BatchOutcomeItem[] = [];
  const needsConfirm: { task: TaskView; message: string; detail: string }[] = [];
  const remaining: TaskView[] = [];

  const takeMatch = <T extends { path: string; line: number; title: string }>(pool: T[], task: TaskView): T | undefined => {
    const exactIdx = pool.findIndex((p) => p.path === task.path && p.line === task.line && p.title === task.title);
    if (exactIdx >= 0) return pool.splice(exactIdx, 1)[0];
    // A duplicate title on the same page is not evidence for this line.
    return undefined;
  };

  for (const task of sent) {
    const f = takeMatch(failedPool, task);
    if (f) {
      failed.push({ task, detail: f.error });
      continue;
    }
    const c = takeMatch(confirmPool, task);
    if (c) {
      needsConfirm.push({ task, message: c.message, detail: c.detail || c.message });
      continue;
    }
    remaining.push(task);
  }

  let confirmed: BatchOutcomeItem[];
  let unknown: BatchOutcomeItem[];
  const accepted = response.confirmed ? [...response.confirmed] : undefined;
  const matches = accepted ? remaining.map((task) => takeMatch(accepted, task)) : undefined;
  if (remaining.length === response.applied && !failedPool.length && !confirmPool.length
    && (!matches || (matches.every(Boolean) && !accepted?.length))) {
    const detail = action.kind === "postpone"
      ? (action.date === null ? "Date cleared" : `Moved to ${formatAbsoluteDate(action.date, todayIso)}`)
      : action.kind === "state"
        ? `Marked ${action.todoLabel}`
        : action.kind === "delete"
          ? "Removed from file"
          : "Completed";
    confirmed = remaining.map((task, i) => {
      const match = matches?.[i];
      const repeated = match ? match.repeated : isOrgHeadingTask(task) && task.repeater;
      return { task, detail: action.kind === "done" && repeated
        ? match?.next_date ? "Advanced to " + formatAbsoluteDate(match.next_date, todayIso)
          : task.repeater ? `Advanced repeating task (${task.repeater})` : "Advanced repeating task"
        : detail };
    });
    unknown = [];
  } else {
    // Discrepancy between sent count and server `applied` count: never fabricate confirmation.
    confirmed = [];
    unknown = remaining.map((task) => ({
      task,
      detail: "Server response count did not match sent items. Check current tasks.",
    }));
  }

  const confirmedFiles = [...new Set(confirmed.map((c) => c.task.path))];
  const undoPaths = new Set(response.undo.map((u) => u.path));
  const safeUndoAvailable = confirmed.length > 0
    && unknown.length === 0
    && response.undo.length > 0
    && confirmedFiles.every((p) => undoPaths.has(p));

  const undoNote = confirmed.length === 0
    ? (unknown.length > 0
      ? "Outcome is uncertain. Check current tasks before taking further action."
      : "No file changes were confirmed.")
    : safeUndoAvailable
      ? (response.undo.length === 1
        ? "Undo checks the file’s current version before restoring."
        : `Undo checks each of the ${response.undo.length} updated files before restoring.`)
      : "No safe automatic reversal is available for all updated files. Open each file to review.";

  const parts: string[] = [];
  if (confirmed.length > 0) {
    const verb = action.kind === "postpone"
      ? (action.date === null ? "cleared" : "moved")
      : action.kind === "delete"
        ? "deleted"
        : action.kind === "state"
          ? "updated"
          : "completed";
    parts.push(`${confirmed.length} ${verb}`);
  }
  if (skipped.length > 0) parts.push(`${skipped.length} unchanged`);
  if (failed.length > 0) parts.push(`${failed.length} failed`);
  if (needsConfirm.length > 0) parts.push(`${needsConfirm.length} need review`);
  if (unknown.length > 0) parts.push(`${unknown.length} unknown`);

  return {
    action,
    headline: parts.length ? parts.join(" · ") : "No changes",
    confirmed,
    repeatedCount: response.repeated,
    skipped,
    failed,
    needsConfirm,
    unknown,
    undo: response.undo,
    touchedFiles: confirmedFiles.length ? confirmedFiles : touchedFiles,
    safeUndoAvailable,
    undoNote,
  };
}

/** #25. A row key is a display position, not proof of a reviewed revision.
 * Only a confirmed failure can follow a unique, otherwise unchanged task
 * across a file edit. A retry can also follow a unique line shift. */
export function taskReviewMatches(previous: TaskView, current: TaskView, revalidate = false): boolean {
  if (previous.path !== current.path || previous.title !== current.title || current.done
      || Boolean(previous.todo) !== Boolean(current.todo)) return false;
  if (!revalidate && previous.line !== current.line) return false;
  const duplicate = previous.duplicate_title || current.duplicate_title;
  if (duplicate && (previous.line !== current.line || !previous.source_hash || previous.source_hash !== current.source_hash)) return false;
  if (!previous.source_hash) return !current.source_hash;
  if (!current.source_hash || (!revalidate && previous.source_hash !== current.source_hash)) return false;
  return previous.todo === current.todo && previous.level === current.level
    && previous.closed_heading === current.closed_heading
    && previous.scheduled === current.scheduled && previous.deadline === current.deadline
    && previous.repeater === current.repeater && previous.bot_id === current.bot_id;
}

/**
 * Revalidate confirmed-failed items against a fresh live task list before retrying.
 * Never retries missing/already-settled tasks, and updates shifted line numbers when unique.
 */
export function revalidateFailedItems(
  failedItems: TaskView[],
  freshTasks: TaskView[],
): { retryable: TaskView[]; dropped: { task: TaskView; reason: string }[] } {
  const retryable: TaskView[] = [];
  const dropped: { task: TaskView; reason: string }[] = [];
  for (const item of failedItems) {
    const exact = freshTasks.find((t) => t.path === item.path && t.line === item.line && t.title === item.title);
    const byPathAndTitle = freshTasks.filter((t) => t.path === item.path && t.title === item.title);
    const fresh = exact ?? (byPathAndTitle.length === 1 ? byPathAndTitle[0] : undefined);
    if (fresh) {
      const duplicate = item.duplicate_title || fresh.duplicate_title || byPathAndTitle.length > 1;
      const sameVersion = !!item.source_hash && item.source_hash === fresh.source_hash;
      if (duplicate && (!exact || !sameVersion)) {
        dropped.push({ task: item, reason: "Multiple tasks share this title. Review the source before retrying." });
      } else if (!taskReviewMatches(item, fresh, true)) {
        dropped.push({ task: item, reason: "Task changed. Open the file to review it." });
      } else {
        retryable.push(fresh);
      }
      continue;
    }
    if (byPathAndTitle.length > 1) {
      dropped.push({ task: item, reason: "Multiple tasks share this title after refresh. Open the file to edit." });
      continue;
    }
    dropped.push({ task: item, reason: "No longer open after refresh." });
  }
  return { retryable, dropped };
}

class TaskRevisionError extends Error {}

/** #25. A batch is reviewed against one version per file. All-unversioned
 * responses are still possible when pairing a new client to an older server. */
export function taskSourceHashes(items: readonly TaskView[]): Record<string, string> | undefined {
  if (!items.some(t => t.source_hash !== undefined)) return undefined;
  const hashes = new Map<string, string>();
  for (const task of items) {
    const hash = task.source_hash;
    if (!hash || !/^[a-f0-9]{64}$/.test(hash) || (hashes.has(task.path) && hashes.get(task.path) !== hash)) {
      throw new TaskRevisionError("These tasks come from different revisions. Refresh Tasks and review them again.");
    }
    hashes.set(task.path, hash);
  }
  return Object.fromEntries(hashes);
}
