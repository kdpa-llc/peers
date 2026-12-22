/** Contract 26. This module also runs directly in the browser. */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse a strict YYYY-MM-DD calendar date into numeric parts, returning null if invalid. */
export function parseIsoDateParts(date: string | undefined): { y: number; m: number; d: number } | null {
  if (!date) return null;
  const m = ISO_DATE.exec(date.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

/** Extract a strict leading YYYY-MM-DD from an Org timestamp or ISO date string. */
export function extractIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const head = raw.trim().slice(0, 10);
  return parseIsoDateParts(head) ? head : undefined;
}

/** Shift a strict YYYY-MM-DD calendar date by `days` days without DST/TZ drift. */
export function shiftIsoDate(iso: string, days: number): string {
  const p = parseIsoDateParts(iso);
  if (!p) return iso;
  const utc = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return `${String(utc.getUTCFullYear()).padStart(4, "0")}-${String(utc.getUTCMonth() + 1).padStart(2, "0")}-${String(utc.getUTCDate()).padStart(2, "0")}`;
}

export type OrgDateEdit = { scheduled?: string | null; deadline?: string | null };
export type AgendaView = "week" | "deadlines" | "scheduled" | "next";
export type AgendaRange = { agenda?: AgendaView; from?: string; day?: string };

type Planned = { todo?: string; deadline?: string; scheduled?: string };
export type AgendaRow<T> = { task: T; date?: string; deadline?: string; scheduled?: string };
export type HomeAgenda<T> = {
  today: string; listed: number; week: number; deadlines: number; scheduled: number;
  next: number; preview: T[];
};

/** The same row may be due on Friday and scheduled on Monday. Within a
 * range give it one position, but keep both dates available to readers. */
export function taskAgenda<T extends Planned>(tasks: readonly T[], today: string, range: AgendaRange = {}) {
  const start = range.from ?? today;
  const days = Array.from({ length: 7 }, (_, i) => ({ iso: shiftIsoDate(start, i), count: 0 }));
  const byDate = new Map(days.map(d => [d.iso, d]));
  const week: AgendaRow<T>[] = [];
  const deadlines: AgendaRow<T>[] = [];
  const scheduled: AgendaRow<T>[] = [];
  const next: AgendaRow<T>[] = [];
  let weekCount = 0;
  for (const task of tasks) {
    const due = extractIsoDate(task.deadline);
    const plan = extractIsoDate(task.scheduled);
    if (!due && !plan) {
      if (!task.deadline && !task.scheduled && task.todo?.toUpperCase() === "NEXT") next.push({ task });
      continue;
    }
    const row = { task, deadline: due, scheduled: plan };
    if (due && due < today) deadlines.push({ ...row, date: due });
    if (plan && plan < today) scheduled.push({ ...row, date: plan });
    const a = due && byDate.get(due);
    const b = plan && byDate.get(plan);
    if (!a && !b) continue;
    weekCount++;
    if (a) a.count++;
    if (b && b !== a) b.count++;
    if (range.day && range.day !== due && range.day !== plan) continue;
    const first = a && b ? (a.iso < b.iso ? a : b) : a || b;
    if (first) week.push({ ...row, date: range.day ?? first.iso });
  }
  const byDay = (a: AgendaRow<T>, b: AgendaRow<T>) => a.date!.localeCompare(b.date!);
  week.sort((a, b) => byDay(a, b) || Number(b.date === b.deadline) - Number(a.date === a.deadline));
  deadlines.sort((a, b) => byDay(b, a));
  scheduled.sort((a, b) => byDay(b, a));
  return { days, weekCount, week, deadlines, scheduled, next };
}

export function homeAgenda<T extends Planned>(tasks: readonly T[], today: string): HomeAgenda<T> {
  const { week, deadlines, scheduled, next } = taskAgenda(tasks, today);
  return {
    today, listed: tasks.length, week: week.length, deadlines: deadlines.length,
    scheduled: scheduled.length, next: next.length,
    preview: (week.length ? week : next).slice(0, 3).map(row => row.task),
  };
}
