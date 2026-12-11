/** Relative and short absolute times. */

export function ago(isoTime: string | undefined, now = Date.now()): string {
  if (!isoTime) return "";
  const t = Date.parse(isoTime);
  if (!Number.isFinite(t)) return "";
  const s = Math.round((now - t) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d ago`;
  return new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** Spelled-out relative time for prose sentences ("3 hours ago", "2 days ago"). */
export function agoLong(isoTime: string | undefined, now = Date.now(), fallback = ""): string {
  if (!isoTime) return fallback;
  const t = Date.parse(isoTime);
  if (!Number.isFinite(t)) return fallback;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "1 minute ago" : `${m} minutes ago`;
  const hrs = Math.round(m / 60);
  if (hrs < 24) return hrs === 1 ? "1 hour ago" : `${hrs} hours ago`;
  const d = Math.round(hrs / 24);
  return d === 1 ? "1 day ago" : `${d} days ago`;
}

export function clock(isoTime: string): string {
  const d = new Date(isoTime);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return time;
  return `${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function stamp(isoTime: string, now = Date.now()): string {
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return "";
  const ref = new Date(now);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const time = `${hh}:${mm}`;
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const refStart = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime();
  const yesterday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1).getTime();
  if (dayStart === refStart) return `Today ${time}`;
  if (dayStart === yesterday) return `Yesterday ${time}`;
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${time}`;
}

export function money(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n === 0) return "$0";
  if (n < 0.01) return "<$0.01";
  return `$${n.toFixed(2)}`;
}
