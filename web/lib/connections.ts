/**
 * Pure types, validation, filtering, formatting and error classification for owner-only
 * outside assistant Connections (CONTRACT_TESTS #35). No DOM or browser storage so unit
 * tests import this module directly.
 */
import type { TreeNode, UserInfo } from "../types.ts";

export type ConnectionClient = "grok" | "claude";
export type ConnectionState = "pending" | "linked" | "paused" | "revoked" | "expired";
export type ShareState = "current" | "outdated";
export type ProposalState =
  | "pending"
  | "saved"
  | "reverted"
  | "outdated"
  | "declined"
  | "cancelled"
  | "expired"
  | "uncertain"
  | "applying";
export type ProposalKind = "note" | "task" | "done" | "reschedule";

export type ConnectionShare = {
  id: string;
  path: string;
  label: string;
  heading?: number;
  state: ShareState;
  capture: boolean;
  changes: boolean;
};

export type ConnectionRecord = {
  id: string;
  client: ConnectionClient;
  label: string;
  state: ConnectionState;
  expires_at: number;
  used: number;
  limit: number;
  last_read?: number;
  shares: ConnectionShare[];
};

export type ConnectionProposal = {
  id: string;
  connection_id: string;
  client: ConnectionClient | string;
  label: string;
  path: string;
  summary: string;
  reason?: string;
  state: ProposalState;
  created_at: number;
  expires_at: number;
  edited?: boolean;
  can_undo?: boolean;
};

export type ConnectionActivity = {
  id: string;
  connection_id: string;
  at: number;
  action: string;
  outcome: string;
};

export type ConnectionsResponse = {
  endpoint: string | null;
  connections: ConnectionRecord[];
  proposals: ConnectionProposal[];
  activity: ConnectionActivity[];
};

export type LinkResponse = {
  id: string;
  client_id: string;
  client_secret: string;
  code: string;
  expires_at: number;
  endpoint: string;
};

export type PreviewHeading = { line: number; title: string };

export type PreviewTask = {
  title: string;
  line: number;
  todo?: string;
  deadline?: string;
  scheduled?: string;
  repeater?: string;
};

export type PrivateExcerpt = {
  path: string;
  heading?: number;
  headings: PreviewHeading[];
  start: number;
  end: number;
  text: string;
};

export type SharePreview = PrivateExcerpt & {
  tasks: PreviewTask[];
  writable: boolean;
  warning?: string;
  version: string;
};

export type ProposalReview = {
  proposal: ConnectionProposal;
  before: string;
  after: string;
  kind: ProposalKind;
  original?: string;
  review: string;
  competing: ConnectionProposal[];
  affected: string[];
};

export type ShareableNote = {
  path: string;
  name: string;
  title: string;
  folder: string;
};

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

// ------------------------------------------------------------------ feature & role gate

/** Older servers omit `vault.connections`. */
export function hasConnectionsFeature(vault: unknown): boolean {
  if (!vault || typeof vault !== "object") return false;
  return (vault as { connections?: unknown }).connections === true;
}

/** Private owner API is available only to paired owners on servers advertising `vault.connections === true`. */
export function canUseConnections(state: {
  vault: unknown;
  user: Pick<UserInfo, "role"> | null | undefined;
}): boolean {
  return state.user?.role === "owner" && hasConnectionsFeature(state.vault);
}

/** Pending Home proposals from `today.connection_reviews`, strictly suppressed for non-owners or old servers. */
export function pendingConnectionReviews(
  today: unknown,
  state: { vault: unknown; user: Pick<UserInfo, "role"> | null | undefined },
): ConnectionProposal[] {
  if (!canUseConnections(state) || !today || typeof today !== "object") return [];
  const raw = (today as { connection_reviews?: unknown }).connection_reviews;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is ConnectionProposal =>
    Boolean(
      item && typeof item === "object"
      && typeof (item as ConnectionProposal).id === "string"
      && typeof (item as ConnectionProposal).path === "string"
      && typeof (item as ConnectionProposal).summary === "string"
      && (item as ConnectionProposal).state === "pending",
    ));
}

// ------------------------------------------------------------------ plain-language copy & labels

export function clientLabel(client: string): string {
  const key = client.trim().toLowerCase();
  if (key === "grok") return "Grok Bot";
  if (key === "claude") return "Claude";
  return client.trim() ? client.trim()[0]!.toUpperCase() + client.trim().slice(1) : "Assistant";
}

/** Fixed OAuth callback host for each supported outside assistant (ADR 0057). */
export function clientCallbackHost(client: string): string {
  const key = client.trim().toLowerCase();
  if (key === "claude") return "claude.ai";
  if (key === "grok") return "www.cursor.com";
  return "";
}

/** Account-wide scope and OAuth callback host warning required before linking and on share previews (#34, #35). */
export function clientScopeCaveat(client: string): string {
  const key = client.trim().toLowerCase();
  if (key === "grok") {
    return "Account-wide (OAuth callback via www.cursor.com): Peers cannot limit access to one bot — other Grok bots in the same Grok account can also use this connection.";
  }
  if (key === "claude") {
    return "Account-wide (OAuth callback via claude.ai): Peers cannot limit access to one chat or Duet instance — other Claude sessions in the same Claude account, including Duet, can also use this connection.";
  }
  return "Account-wide: other sessions in the same account may be able to use this connection.";
}

export function connectionTitle(client: string, label: string): string {
  const name = clientLabel(client);
  const clean = label.trim();
  if (!clean || clean.toLowerCase() === name.toLowerCase()) return name;
  return `${name} · ${clean}`;
}

export function connectionStateLabel(state: ConnectionState): string {
  switch (state) {
    case "pending": return "Waiting to link";
    case "linked": return "Connected";
    case "paused": return "Paused";
    case "revoked": return "Disconnected";
    case "expired": return "Expired";
  }
}

export function proposalStateLabel(state: ProposalState, edited?: boolean): string {
  switch (state) {
    case "pending": return "Waiting for review";
    case "applying": return "Applying…";
    case "saved": return edited ? "Saved with owner edits" : "Saved";
    case "reverted": return "Reverted";
    case "outdated": return "Outdated";
    case "declined": return "Declined";
    case "cancelled": return "Cancelled";
    case "expired": return "Expired";
    case "uncertain": return "Uncertain — check note";
  }
}

export function proposalKindLabel(kind: ProposalKind): string {
  switch (kind) {
    case "note": return "Note draft";
    case "task": return "New task";
    case "done": return "Complete task";
    case "reschedule": return "Reschedule task";
  }
}

export function canEditProposalKind(kind: ProposalKind): boolean {
  return kind === "note" || kind === "task" || kind === "reschedule";
}

export function sharePermissionsLabel(share: Pick<ConnectionShare, "capture" | "changes">): string {
  if (!share.capture && !share.changes) return "Read only";
  const parts = ["Read"];
  if (share.capture) parts.push("Capture");
  if (share.changes) parts.push("Task changes");
  return parts.join(" · ");
}

export function effectiveConnectionState(
  conn: Pick<ConnectionRecord, "state" | "expires_at">,
  now = Date.now(),
): ConnectionState {
  if (conn.state === "revoked" || conn.state === "expired") return conn.state;
  if (Number.isFinite(conn.expires_at) && conn.expires_at <= now) return "expired";
  return conn.state;
}

/** Renewing a grant is only valid while a connection is actively linked and not expired (#35). */
export function canRenewConnection(
  conn: Pick<ConnectionRecord, "state" | "expires_at">,
  now = Date.now(),
): boolean {
  return effectiveConnectionState(conn, now) === "linked";
}

/** Human-readable expiry line that never displays a future countdown for expired or revoked accounts. */
export function connectionExpiryText(
  conn: Pick<ConnectionRecord, "state" | "expires_at">,
  now = Date.now(),
): string {
  const state = effectiveConnectionState(conn, now);
  if (state === "revoked") return "";
  if (state === "expired") return "Expired · new link required";
  if (state === "pending") return "Link pending";
  return formatExpiry(conn.expires_at, now);
}

export function connectionsSectionHint(data: ConnectionsResponse | null, now = Date.now()): string {
  if (!data) return "Outside assistants";
  const pendingReviews = data.proposals.filter((p) => p.state === "pending").length;
  if (pendingReviews > 0) {
    return pendingReviews === 1 ? "1 waiting for review" : `${pendingReviews} waiting for review`;
  }
  const linked = data.connections.filter((c) => effectiveConnectionState(c, now) === "linked");
  const outdatedShares = linked.reduce((n, c) => n + c.shares.filter((s) => s.state === "outdated").length, 0);
  if (linked.length > 0) {
    const base = `${linked.length} connected`;
    return outdatedShares > 0
      ? `${base} · ${outdatedShares === 1 ? "1 share paused" : `${outdatedShares} shares paused`}`
      : base;
  }
  const paused = data.connections.filter((c) => effectiveConnectionState(c, now) === "paused").length;
  if (paused > 0) return `${paused} paused`;
  const pendingLinks = data.connections.filter((c) => effectiveConnectionState(c, now) === "pending").length;
  if (pendingLinks > 0) return pendingLinks === 1 ? "1 link pending" : `${pendingLinks} links pending`;
  if (data.endpoint === null) return "Private preview only";
  return "None connected";
}

export function formatUsageLine(used: number, limit: number): string {
  const u = Number.isFinite(used) ? Math.max(0, Math.floor(used)) : 0;
  const l = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  return `${u} of ${l} daily requests used`;
}

export function usageRatio(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.max(0, Math.min(1, used / limit));
}

const ACTION_LABELS: Record<string, string> = {
  peers_list_spaces: "Listed shared notes",
  list_spaces: "Listed shared notes",
  peers_search: "Searched shared notes",
  search: "Searched shared notes",
  peers_read: "Read note",
  read: "Read note",
  peers_list_tasks: "Listed tasks",
  list_tasks: "Listed tasks",
  peers_propose_capture: "Proposed capture",
  propose_capture: "Proposed capture",
  peers_propose_task_change: "Proposed task change",
  propose_task_change: "Proposed task change",
  peers_proposal_status: "Checked proposal status",
  proposal_status: "Checked proposal status",
  link: "Created link",
  linked: "Account linked",
  pause: "Paused",
  resume: "Resumed",
  revoke: "Revoked",
  disconnect_all: "Disconnected all",
  renew: "Renewed grant",
  share: "Shared note",
  unshare: "Stopped sharing",
  apply: "Applied proposal",
  decline: "Declined proposal",
  undo: "Reverted edit",
};

export function formatActivityAction(action: string): string {
  const clean = action.trim();
  if (!clean) return "Activity";
  return ACTION_LABELS[clean] ?? clean.replace(/^peers_/, "").replace(/_/g, " ");
}

export function formatActivityOutcome(outcome: string): string {
  const clean = outcome.trim();
  if (!clean) return "Recorded";
  const key = clean.toLowerCase();
  if (key === "ok" || key === "success" || key === "allowed") return "Allowed";
  if (key === "denied" || key === "forbidden" || key === "blocked") return "Blocked";
  if (key === "rate_limited" || key === "limit") return "Limit reached";
  if (key === "paused") return "Paused";
  if (key === "expired") return "Expired";
  if (key === "outdated") return "Outdated";
  if (key === "saved") return "Saved";
  if (key === "saved_edited") return "Saved with edits";
  if (key === "declined") return "Declined";
  if (key === "reverted") return "Reverted";
  if (key === "uncertain") return "Uncertain";
  return clean[0]!.toUpperCase() + clean.slice(1).replace(/_/g, " ");
}

// ------------------------------------------------------------------ validation

export function validateLinkInput(input: {
  client: string;
  label: string;
  days: number;
  limit: number;
}): ValidationResult<{ client: ConnectionClient; label: string; days: number; limit: number }> {
  if (input.client !== "grok" && input.client !== "claude") {
    return { ok: false, error: "Choose Grok Bot or Claude." };
  }
  const label = input.label.trim();
  if (!label) return { ok: false, error: "Enter a label for this account." };
  if (Array.from(label).length > 60) return { ok: false, error: "Account label must be 60 characters or fewer." };
  if (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(label)) {
    return { ok: false, error: "Account label contains an unsupported character." };
  }
  const renew = validateRenewInput({ days: input.days, limit: input.limit });
  if (!renew.ok) return renew;
  return { ok: true, value: { client: input.client, label, ...renew.value } };
}

export function validateRenewInput(input: {
  days: number;
  limit: number;
}): ValidationResult<{ days: number; limit: number }> {
  const days = Number(input.days);
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    return { ok: false, error: "Expiry must be a whole number of days between 1 and 30." };
  }
  const limit = Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    return { ok: false, error: "Daily request limit must be a whole number between 1 and 1000." };
  }
  return { ok: true, value: { days, limit } };
}

export function validateShareLabel(label: string): ValidationResult<string> {
  const clean = label.trim();
  if (!clean) return { ok: false, error: "Enter a public label for this share." };
  if (Array.from(clean).length > 80) return { ok: false, error: "Public label must be 80 characters or fewer." };
  if (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(clean)) {
    return { ok: false, error: "Public label contains an unsupported character." };
  }
  return { ok: true, value: clean };
}

/** Strict calendar date check for YYYY-MM-DD reschedule edits. */
export function isValidIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, mo - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d;
}

export function validateProposalEdit(kind: ProposalKind, value: string): ValidationResult<string> {
  if (kind === "done") {
    return { ok: false, error: "Completion proposals cannot be edited." };
  }
  const trimmed = value.trim();
  if (kind === "reschedule") {
    if (!isValidIsoDate(trimmed)) {
      return { ok: false, error: "Enter a valid calendar date as YYYY-MM-DD." };
    }
    return { ok: true, value: trimmed };
  }
  if (!trimmed) {
    return { ok: false, error: kind === "task" ? "Task text cannot be empty." : "Draft text cannot be empty." };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, error: "Draft text contains an unsupported character." };
  }
  if (/[\r\n]/.test(trimmed) || Array.from(trimmed).length > 500) {
    return { ok: false, error: "Use one line of plain text, up to 500 characters." };
  }
  return { ok: true, value: trimmed };
}

// ------------------------------------------------------------------ note picker & share conflicts

export function isShareableNotePath(path: string): boolean {
  return /\.(org|md|markdown)$/i.test(path);
}

export function noteTitleFromPath(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.(org|md|markdown)$/i, "");
}

export function folderFromPath(path: string): string {
  const parts = path.split("/");
  return parts.length > 1 ? parts.slice(0, -1).join(" / ") : "Vault root";
}

/** Collect visible .org/.md/.markdown files from the current vault tree, sorted by path. */
export function collectShareableNotes(tree: TreeNode | null): ShareableNote[] {
  const out: ShareableNote[] = [];
  const walk = (node: TreeNode | null): void => {
    if (!node) return;
    if (node.type === "file") {
      if (isShareableNotePath(node.path)) {
        out.push({
          path: node.path,
          name: node.name,
          title: noteTitleFromPath(node.path),
          folder: folderFromPath(node.path),
        });
      }
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  out.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base" }));
  return out;
}

/** Multi-token case-insensitive filter with title matches ranked ahead of folder/path matches. */
export function filterShareableNotes(notes: readonly ShareableNote[], query: string): ShareableNote[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...notes];
  const scored: { note: ShareableNote; score: number }[] = [];
  for (const note of notes) {
    const title = note.title.toLowerCase();
    const path = note.path.toLowerCase();
    const folder = note.folder.toLowerCase();
    const hay = `${title} ${note.name.toLowerCase()} ${folder} ${path}`;
    if (!terms.every((t) => hay.includes(t))) continue;
    let score = 3;
    if (terms.every((t) => title.startsWith(t))) score = 0;
    else if (terms.every((t) => title.includes(t))) score = 1;
    else if (terms.some((t) => title.includes(t))) score = 2;
    scored.push({ note, score });
  }
  scored.sort((a, b) => a.score - b.score || a.note.path.localeCompare(b.note.path, undefined, { sensitivity: "base" }));
  return scored.map((entry) => entry.note);
}

/**
 * Explicit public label starting value (#33, #35): blank for new shares (never auto-filled from path),
 * preserving an existing share's public label only when reviewing that exact same share.
 */
export function initialShareLabel(
  existing?: Pick<ConnectionShare, "path" | "heading" | "label"> | null,
  target?: { path: string; heading?: number },
): string {
  if (!existing || !target) return "";
  if (existing.path !== target.path || existing.heading !== target.heading) return "";
  return existing.label.trim();
}

/**
 * Keep the initial whole-page heading outline available when selecting a single section,
 * so the owner can move directly between sibling headings without returning to Whole note.
 */
export function mergeOutlineHeadings(
  wholeOutline: readonly PreviewHeading[] | null,
  currentHeadings: readonly PreviewHeading[],
): PreviewHeading[] {
  if (!wholeOutline?.length) return [...currentHeadings];
  const byLine = new Map<number, PreviewHeading>();
  for (const hd of wholeOutline) byLine.set(hd.line, hd);
  for (const hd of currentHeadings) byLine.set(hd.line, hd);
  return [...byLine.values()].sort((a, b) => a.line - b.line);
}

/** Detect whether saving a share replaces an existing share on the same path or moves capture. */
export function shareConflicts(
  shares: readonly ConnectionShare[],
  path: string,
  capture: boolean,
): { samePath: ConnectionShare | null; replacedCapture: ConnectionShare | null } {
  const samePath = shares.find((s) => s.path === path) ?? null;
  const replacedCapture = capture ? (shares.find((s) => s.capture && s.path !== path) ?? null) : null;
  return { samePath, replacedCapture };
}

// ------------------------------------------------------------------ epoch ms time formatting

export function formatEpochAgo(ms: number | undefined, now = Date.now()): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const diffSec = Math.round((now - ms) / 1000);
  if (diffSec < 45) return "just now";
  const min = Math.round(diffSec / 60);
  if (min < 60) return `${min} min ago`;
  const hrs = Math.round(min / 60);
  if (hrs < 24) return `${hrs} h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days} d ago`;
  return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export function formatExpiry(expiresAt: number, now = Date.now()): string {
  if (!Number.isFinite(expiresAt)) return "";
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return "Expired";
  const min = Math.ceil(remainingMs / 60_000);
  if (min <= 1) return "Expires in <1 min";
  if (min < 60) return `Expires in ${min} min`;
  const hrs = Math.round(remainingMs / 3_600_000);
  if (hrs < 24) return hrs === 1 ? "Expires in 1 hour" : `Expires in ${hrs} hours`;
  const days = Math.round(remainingMs / 86_400_000);
  return days === 1 ? "Expires in 1 day" : `Expires in ${days} days`;
}

export function formatActivityStamp(ms: number, now = Date.now(), tz?: string): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const ref = new Date(now);
  const dayKey = (dt: Date): string => {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        year: "numeric", month: "2-digit", day: "2-digit", ...(tz ? { timeZone: tz } : {}),
      }).format(dt);
    } catch {
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    }
  };
  const timeText = (() => {
    try {
      return new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(tz ? { timeZone: tz } : {}),
      }).format(d);
    } catch {
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
  })();
  const today = dayKey(ref);
  const yesterday = dayKey(new Date(now - 86_400_000));
  const target = dayKey(d);
  if (target === today) return `Today ${timeText}`;
  if (target === yesterday) return `Yesterday ${timeText}`;
  try {
    const datePart = new Intl.DateTimeFormat("en-GB", {
      day: "numeric", month: "short", ...(tz ? { timeZone: tz } : {}),
    }).format(d);
    return `${datePart} ${timeText}`;
  } catch {
    return `${target} ${timeText}`;
  }
}

// ------------------------------------------------------------------ errors & diff lines

export type ConnectionErrorKind =
  | "conflict"
  | "ambiguous"
  | "unauthorized"
  | "forbidden"
  | "validation"
  | "error";

/** Classify API and network errors so conflict and ambiguous failures never trigger blind retries. */
export function classifyConnectionError(err: unknown): { kind: ConnectionErrorKind; message: string } {
  const status = typeof (err as { status?: unknown })?.status === "number"
    ? (err as { status: number }).status
    : null;
  const rawMessage = err instanceof Error ? err.message : String(err ?? "");
  const message = rawMessage.trim() || "Request failed";
  if (status === 401) return { kind: "unauthorized", message: "Sign in as an owner to manage connections." };
  if (status === 403) return { kind: "forbidden", message: "Only a vault owner can manage outside connections." };
  if (status === 409 || status === 410 || status === 412 || /\b(changed|stale|outdated|conflict|mismatch|already)\b/i.test(message)) {
    return { kind: "conflict", message };
  }
  if (
    status === null
    || status === 0
    || status === 502
    || status === 503
    || status === 504
    || status === 408
    || (err instanceof TypeError)
    || /\b(timed out|timeout|network|failed to fetch|load failed|aborted)\b/i.test(message)
  ) {
    return { kind: "ambiguous", message: "The connection was interrupted before Peers received a confirmation." };
  }
  if (status === 400 || status === 422) return { kind: "validation", message };
  return { kind: "error", message };
}

export type DiffLine = { text: string; changed: boolean };

/** Highlight changed lines between `before` and `after` using common prefix/suffix matching. */
export function diffPreviewLines(before: string, after: string): {
  beforeLines: DiffLine[];
  afterLines: DiffLine[];
} {
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    beforeLines: a.map((text, idx) => ({ text, changed: idx >= prefix && idx < a.length - suffix })),
    afterLines: b.map((text, idx) => ({ text, changed: idx >= prefix && idx < b.length - suffix })),
  };
}
