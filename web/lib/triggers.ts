/** Use the vault schedule and file assignment in both Setup and Triggers. */
import type { BotDetail, BotStatus, ThreadView, Trigger } from "../types.ts";

export const triggerDays = [
  ["mon", "Monday"], ["tue", "Tuesday"], ["wed", "Wednesday"], ["thu", "Thursday"],
  ["fri", "Friday"], ["sat", "Saturday"], ["sun", "Sunday"],
] as const;
const days = Object.fromEntries(triggerDays);

/** Recent replies reorder the list, but a new trigger run can start a new thread. */
export function latestTriggerThreads(bot: string, threads: ThreadView[]): Map<string, ThreadView> {
  const latest = new Map<string, ThreadView>();
  for (const thread of threads) {
    if (thread.bot_id !== bot || thread.origin !== "trigger" || thread.archived || !thread.trigger_id) continue;
    const prev = latest.get(thread.trigger_id);
    if (!prev || Date.parse(thread.created_at) > Date.parse(prev.created_at)) latest.set(thread.trigger_id, thread);
  }
  return latest;
}

export function describeTrigger(t: Trigger, bot: BotDetail): string {
  if (t.kind === "file_change") {
    if (bot.kind === "page") return `When ${bot.path} changes`;
    const path = [bot.path, t.path].filter(Boolean).join("/");
    return path ? `When a file changes in ${path}` : "When a file changes in the vault";
  }
  if (t.every === "minutes") return t.n === 1 ? "Every minute" : `Every ${t.n ?? 30} minutes`;
  if (t.every === "hours") {
    const n = t.n ?? 1;
    if (n > 24) return `Daily at midnight · The saved ${n}-hour interval resets each day`;
    return n === 1 ? "Every hour" : `Every ${n} hours from midnight`;
  }
  if (t.every === "week") return `Every ${days[t.day ?? "mon"] ?? "Monday"} at ${t.at ?? "09:00"}`;
  return `${t.every === "weekday" ? "Every weekday" : "Every day"} at ${t.at ?? "09:00"}`;
}

function formatClock(tz: string) {
  return {
    label: tz.replaceAll("_", " "),
    date: new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }),
    time: new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  };
}

// A vault uses one clock, shared by every agent line and Home row.
let cached: { zone: string; clock: ReturnType<typeof formatClock> } | undefined;
export function runClock(zone = "UTC") {
  if (cached?.zone === zone) return cached.clock;
  // Older phones can lack a recently added zone. Label the fallback explicitly.
  try { cached = { zone, clock: formatClock(zone) }; }
  catch { cached = { zone, clock: formatClock("UTC") }; }
  return cached.clock;
}

export function nextRunTime(run: NonNullable<BotStatus["next_run"]>): string {
  const next = new Date(run.at);
  if (!run.tz) return next.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const clock = runClock(run.tz);
  return `${clock.date.format(next)} ${clock.time.format(next)} · ${clock.label}`;
}

/** Match by ID, including when two triggers have identical prompts or times. */
export function scheduleTimes(bot: BotDetail, fallback?: string) {
  const tz = bot.schedule?.tz ?? fallback ?? "UTC";
  const label = tz.replaceAll("_", " ");
  const times = new Map<string, string>();
  if (bot.schedule?.next.length) {
    const clock = runClock(tz);
    for (const { trigger_id, at } of bot.schedule.next) {
      const next = new Date(at);
      const suffix = clock.label === label ? "" : " · " + clock.label;
      times.set(trigger_id, `${clock.date.format(next)} ${clock.time.format(next)}${suffix}`);
    }
  }
  return { label, times };
}
