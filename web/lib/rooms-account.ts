/**
 * Rooms account trial (SPEC §7 "Setup and privacy", "Use"): pairing input, settings
 * sections by role and usage you can verify. Pure helpers, no DOM, so tests import them directly.
 */
import type { BucketUsageStatus, UsageBucket, UserInfo } from "../types.ts";

// ------------------------------------------------------------------ pairing

const CODE_LENGTH = 6;

/**
 * One paste-friendly field: accept the code typed with spaces or dashes, or a whole pairing link.
 * Returns the six characters the server compares, or "" when the text is not one code.
 */
export function pairCodeFrom(text: string): string {
  const raw = text.trim();
  if (!raw) return "";
  const fromLink = /[?&#]pair=([^&#\s]+)/i.exec(raw);
  const candidate = fromLink ? decodeSafe(fromLink[1]!) : raw;
  const clean = candidate.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return clean.length === CODE_LENGTH ? clean : "";
}

function decodeSafe(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

export type PairFailure = "code" | "network" | "server";

/** A single invalid-code response cannot say why the code failed: never guess, never repeat it. */
export function pairFailureCopy(kind: PairFailure): { title: string; text: string; action: string } {
  if (kind === "network") {
    return {
      title: "Couldn’t reach the vault",
      text: "Check this device’s connection and the vault address, then try again. Your code was not used.",
      action: "Try again",
    };
  }
  if (kind === "server") {
    return {
      title: "The vault couldn’t pair this device",
      text: "Try again in a moment. If it keeps failing, ask the vault owner for a fresh code.",
      action: "Try again",
    };
  }
  return {
    title: "Try a new code",
    text: "That code didn’t work. Check the vault address and ask its owner for a fresh code.",
    action: "Enter a new code",
  };
}

export function pairFailureKind(status: number | null): PairFailure {
  if (status === null) return "network";
  if (status === 403 || status === 400 || status === 404 || status === 409 || status === 410) return "code";
  return "server";
}

// ------------------------------------------------------------------ who you are here

export function initialOf(name: string | null | undefined): string {
  const first = [...(name ?? "").trim()][0];
  return first ? first.toLocaleUpperCase() : "?";
}

export function roleLabel(role: UserInfo["role"] | null | undefined): string {
  return role === "member" ? "Member" : "Owner";
}

/** "Owner · Sam’s vault"; a single-person vault without accounts still reads as its owner. */
export function accountLine(user: Pick<UserInfo, "role"> | null, vaultName: string | null | undefined): string {
  const vault = vaultName?.trim();
  return vault ? `${roleLabel(user?.role)} · ${vault}` : roleLabel(user?.role);
}

// ------------------------------------------------------------------ sections by role

export type SectionId =
  | "appearance" | "you" | "notifications" | "usage" | "brief"
  | "agents" | "connections" | "people" | "layout" | "trial";

export type Section = { id: SectionId; group: string; title: string; hint: string };

/**
 * Personal preferences first, then activity, then administration. Owner-only sections are absent
 * for members rather than shown as locked (SPEC §7).
 */
export function settingsSections(opts: { owner: boolean; brief: boolean; trial: boolean; connections?: boolean }): Section[] {
  const list: (Section | false)[] = [
    { id: "appearance", group: "On this device", title: "Appearance", hint: "Day, night and fold" },
    { id: "you", group: "On this device", title: "You", hint: "Your name for agents" },
    { id: "notifications", group: "On this device", title: "Notifications", hint: "This device" },
    { id: "usage", group: "Activity", title: "Usage", hint: "Time and reported tokens" },
    opts.owner && opts.brief && { id: "brief", group: "Activity", title: "Morning brief", hint: "Private to owners" },
    opts.owner && { id: "agents", group: "Vault", title: "Agents", hint: "Sign-in and providers" },
    opts.owner && Boolean(opts.connections) && { id: "connections", group: "Vault", title: "Connections", hint: "Outside assistants" },
    { id: "people", group: "Vault", title: "People and devices", hint: opts.owner ? "Access and pairing" : "Pair or remove your own device" },
    opts.owner && { id: "layout", group: "Vault", title: "Layout", hint: "Agent folders and inbox" },
    opts.trial && { id: "trial", group: "Trial", title: "Rooms trial", hint: "On in this tab" },
  ];
  return list.filter((s): s is Section => Boolean(s));
}

/** Legacy card ids still open the matching section, so old links and scroll targets keep working. */
export function sectionFromAnchor(anchor: string | null | undefined): SectionId | null {
  const id = (anchor ?? "").replace(/^#/, "");
  const map: Record<string, SectionId> = {
    "settings-appearance": "appearance",
    "settings-you": "you",
    "settings-notifications": "notifications",
    "settings-use": "usage",
    "settings-morning-brief": "brief",
    "settings-agents": "agents",
    "settings-connections": "connections",
    "settings-people": "people",
    "settings-layout": "layout",
    "settings-rooms": "trial",
  };
  return map[id] ?? null;
}

export function themeLabel(theme: string): string {
  return theme === "day" ? "Day" : theme === "night" ? "Night" : "System";
}

// ------------------------------------------------------------------ usage you can verify

export type UsageTotal = {
  runs: number;
  duration_ms: number;
  /** Reported tokens; null when no run reported any. */
  tokens: number | null;
  /** "partial" when any run or agent is missing its report: the number is then a lower bound. */
  usage_status: BucketUsageStatus;
  /** Agents whose figures could not be loaded: their runs are not in the totals. */
  missing: number;
};

/**
 * Sum the agents' buckets the way the server sums runs (ADR 0023): reported plus partial tokens,
 * a lower bound as soon as anything is missing, and never zero for an unreported run.
 */
export function combineUsage(buckets: readonly Pick<UsageBucket, "runs" | "duration_ms" | "tokens" | "usage_status">[], missing = 0): UsageTotal {
  let runs = 0;
  let duration = 0;
  let tokens = 0;
  let counted = 0;
  let incomplete = missing > 0;
  for (const b of buckets) {
    if (b.runs <= 0) continue;
    runs += b.runs;
    if (Number.isFinite(b.duration_ms) && b.duration_ms > 0) duration += b.duration_ms;
    if (b.usage_status === "unavailable" || b.tokens === null || !Number.isFinite(b.tokens)) {
      incomplete = true;
      continue;
    }
    tokens += b.tokens;
    counted++;
    if (b.usage_status === "partial") incomplete = true;
  }
  let usage_status: BucketUsageStatus;
  if (runs === 0) usage_status = missing > 0 ? "unavailable" : "none";
  else if (counted === 0) usage_status = "unavailable";
  else usage_status = incomplete ? "partial" : "reported";
  return {
    runs,
    duration_ms: duration,
    tokens: counted > 0 ? tokens : runs === 0 && missing === 0 ? 0 : null,
    usage_status,
    missing,
  };
}

/** Full numbers in the summary: "25,000 tokens reported", "at least 13,000 tokens reported". */
export function tokensSentence(tokens: number | null, status: BucketUsageStatus, locale?: string): string {
  if (status === "none") return "No tokens used";
  if (status === "unavailable" || tokens === null) return "Tokens not reported";
  const n = Math.round(tokens).toLocaleString(locale ?? "en-GB");
  return status === "partial" ? `At least ${n} tokens reported` : `${n} tokens reported`;
}

/** One agent's tokens in a row: full number, a lower bound, or plainly not reported. */
export function agentTokens(b: Pick<UsageBucket, "runs" | "tokens" | "usage_status">, locale?: string): string {
  if (b.runs <= 0) return "No runs";
  if (b.usage_status === "unavailable" || b.tokens === null || !Number.isFinite(b.tokens)) return "tokens not reported";
  const n = Math.round(b.tokens).toLocaleString(locale ?? "en-GB");
  return b.usage_status === "partial" ? `at least ${n} tokens` : `${n} tokens`;
}

export function completedRunsLabel(runs: number): string {
  return `${runs} completed ${runs === 1 ? "run" : "runs"}`;
}

/** "Friday 11 December" in the vault's time zone: the day the server counts. */
export function vaultDayLabel(now: Date, tz: string, locale?: string): string {
  try {
    return new Intl.DateTimeFormat(locale ?? "en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(now);
  } catch {
    return new Intl.DateTimeFormat(locale ?? "en-GB", { weekday: "long", day: "numeric", month: "long" }).format(now);
  }
}

/** What the totals cover, said plainly; members never see owner-only runs. */
export function usageScopeLine(owner: boolean): string {
  return owner
    ? "Every agent in this vault, counted in the vault’s time zone."
    : "Agents you can open, counted in the vault’s time zone. Owner-only runs are not included.";
}

export const USAGE_FOOTNOTE = "Usage appears here after each run finishes. Subscription costs aren’t reported.";

// ------------------------------------------------------------------ Rooms trial switch

export const TRIAL_RELOAD_WARNING =
  "Peers reloads this tab to switch. Save anything you are writing first: unsaved text in an open editor or message box can be lost. "
  + "Only this tab changes. Your vault, files and other devices stay as they are.";
