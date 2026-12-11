/** Pure formatting helpers for task tags and due dates (SPEC S3.5, S3.6). */

export type TaskTag = { text: string; tone: "next" | "waiting" | "" };
export type DueLabel = { text: string; overdue: boolean };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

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

/** Short English due date ("Sat 28 Nov", with year when not this year) and overdue flag. */
export function dueLabel(date: string | undefined, now: Date): DueLabel | null {
  if (!date) return null;
  const m = ISO_DATE.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return null;
  const base = `${DAYS[utc.getUTCDay()]} ${d} ${MONTHS[mo - 1]}`;
  const text = y === now.getFullYear() ? base : `${base} ${y}`;
  const today = `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return { text, overdue: date < today };
}

export type PostponePreset = { id: string; label: string; date: string; hint: string };

function localIso(d: Date): string {
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function shortDateHint(d: Date, nowYear: number): string {
  const base = `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === nowYear ? base : `${base} ${d.getFullYear()}`;
}

/** Quick postpone date presets relative to `now` in local calendar time. */
export function postponePresets(now: Date): PostponePreset[] {
  const year = now.getFullYear();
  const addDays = (days: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const tomorrow = addDays(1);
  const inThree = addDays(3);
  const dow = now.getDay();
  const daysToNextMon = dow === 0 ? 1 : 8 - dow;
  const nextMon = addDays(daysToNextMon);
  const nextWeek = addDays(7);
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const presets: PostponePreset[] = [
    { id: "tomorrow", label: "Tomorrow", date: localIso(tomorrow), hint: shortDateHint(tomorrow, year) },
    { id: "3d", label: "In 3 days", date: localIso(inThree), hint: shortDateHint(inThree, year) },
  ];
  if (localIso(nextMon) !== localIso(tomorrow) && localIso(nextMon) !== localIso(inThree)) {
    presets.push({ id: "next-mon", label: "Next Monday", date: localIso(nextMon), hint: shortDateHint(nextMon, year) });
  }
  if (localIso(nextWeek) !== localIso(nextMon)) {
    presets.push({ id: "next-week", label: "Next week", date: localIso(nextWeek), hint: shortDateHint(nextWeek, year) });
  }
  presets.push({ id: "next-month", label: "Next month", date: localIso(nextMonth), hint: shortDateHint(nextMonth, year) });
  return presets;
}

/** Stable key identifying a task across renders. */
export function taskKey(task: { path: string; line: number; title: string }): string {
  return JSON.stringify([task.path, task.line, task.title]);
}

/** Case-insensitive multi-term search across a task's title, agent, path, keyword, and tags. */
export function matchesTaskQuery(
  task: { title: string; bot: string; path: string; todo?: string; tags?: string[] },
  rawQuery: string,
): boolean {
  const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${task.title} ${task.bot} ${task.path} ${task.todo ?? ""} ${(task.tags ?? []).join(" ")}`.toLowerCase();
  return terms.every((term) => hay.includes(term));
}

/** True when a task is an Org heading (supports dates and TODO keywords). */
export function isOrgHeadingTask(task: { level?: number; todo?: string; path: string }): boolean {
  return /\.org$/i.test(task.path) && (typeof task.level === "number" || Boolean(task.todo));
}
