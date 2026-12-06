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
