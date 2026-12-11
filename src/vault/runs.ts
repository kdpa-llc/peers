/**
 * Agent run history and usage tracking (ADR 0023).
 *
 * Records finished runs from the engine into `vault_runs` and `vault_run_steps`, storing
 * only what each step was (never reasoning, outputs, file diffs, or message text), and
 * aggregates runs, duration, and tokens by day in the vault's configured time zone.
 *
 * Recording is strictly best-effort: every runtime field is optional, and failures never
 * stop a conversation from loading, a run from ending, or the server from starting.
 */
import { createHash } from "node:crypto";
import { posix as posixPath } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { maskSecrets } from "./mask.ts";
import { partsIn, validTimeZone } from "./schedules.ts";
import type { T3Projection, T3ProviderTurn, T3Run, T3RuntimeRequest, T3TokenUsage, T3TurnItem } from "./t3/client.ts";

export type UsageStatus = "reported" | "partial" | "unavailable";
export type BucketUsageStatus = UsageStatus | "none";

export type EngineRunStep = {
  itemId: string;
  seq: number;
  kind: string;
  toolName?: string;
  targetPath?: string;
  inVault?: boolean;
  summary?: string;
  status?: string;
  exitCode?: number;
  additions?: number;
  deletions?: number;
  startedAt?: string;
  completedAt?: string;
};

export type EngineRun = {
  runId: string;
  provider?: string;
  model?: string;
  status: string;
  errorClass?: string;
  errorMessage?: string;
  requestedAt?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  usageStatus: UsageStatus;
  steps: EngineRunStep[];
};

export type StoredRun = {
  run_id: string;
  thread_id: string;
  thread_title?: string;
  bot_id: string;
  origin: string;
  provider: string | null;
  model: string | null;
  status: string;
  error_class: string | null;
  error_message: string | null;
  requested_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  usage_status: UsageStatus;
  steps: number;
};

export type StoredRunStep = {
  run_id: string;
  item_id: string;
  seq: number;
  kind: string;
  tool_name: string | null;
  target_path: string | null;
  in_vault: boolean | null;
  summary: string | null;
  status: string | null;
  exit_code: number | null;
  additions: number | null;
  deletions: number | null;
  started_at: string | null;
  completed_at: string | null;
};

export type RunMessageSummary = {
  run_id: string;
  status: string;
  duration_ms: number | null;
  tokens: number | null;
  usage_status: UsageStatus;
  steps: number;
  error_message?: string;
};

/** Ephemeral in-memory live step/thinking/text state while a run is working (never persisted). */
export type LiveStep = {
  id: string;
  summary: string;
  status: "running" | "done" | "failed";
  kind?: string;
};

export type LiveWork = {
  startedAt: string;
  steps: LiveStep[];
  thinking?: string;
  text?: string;
};

export type UsageBucket = {
  runs: number;
  duration_ms: number;
  tokens: number | null;
  usage_status: BucketUsageStatus;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_tokens: number;
  reasoning_tokens: number;
};

export type DayUsage = {
  date: string;
  runs: number;
  duration_ms: number;
  tokens: number | null;
  usage_status: BucketUsageStatus;
};

export type BotUsageReport = {
  bot_id: string;
  tz: string;
  today: UsageBucket;
  last_7_days: UsageBucket;
  this_month: UsageBucket;
  days: DayUsage[];
};

export type AgentUsageRow = {
  bot_id: string;
  name: string;
  runs: number;
  duration_ms: number;
  tokens: number | null;
  usage_status: BucketUsageStatus;
};

export type VaultUsageReport = {
  tz: string;
  month: string;
  total: UsageBucket;
  agents: AgentUsageRow[];
};

export const STEP_RETENTION_DAYS = 30;
export const RUN_RETENTION_DAYS = 400;
export const LIVE_STEPS_MAX = 25;
export const LIVE_THINKING_MAX_CHARS = 2000;
const LIVE_THINKING_SCAN_TAIL = 12_000;
const TEXT_MAX_CHARS = 120;
const SUMMARY_MAX_CHARS = 240;
const PATH_MAX_CHARS = 4096;
const DAY_MS = 24 * 3600_000;

const SKIP_STEP_KINDS = new Set([
  "reasoning",
  "thinking",
  "user_message",
  "assistant_message",
  "message",
  "system_notice",
  "notice",
  "plan",
  "checkpoint",
  "compaction",
]);

const KNOWN_STEP_KINDS = new Set([
  "file_change",
  "command_execution",
  "dynamic_tool",
  "file_search",
  "web_search",
  "approval_request",
  "user_input_request",
  "subagent",
  "error",
]);

const ACTIVE_RUN_STATUSES = new Set([
  "running",
  "starting",
  "queued",
  "requested",
  "pending",
  "streaming",
  "active",
  "waiting",
  "in_progress",
]);

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "succeeded",
  "done",
  "failed",
  "error",
  "errored",
  "interrupted",
  "cancelled",
  "canceled",
  "aborted",
  "stopped",
]);

const READ_TOOLS = new Set(["read", "read_file", "view_file", "readfile", "cat", "get_file"]);
const EDIT_TOOLS = new Set(["edit", "edit_file", "multiedit", "write", "write_file", "notebookedit", "patch", "apply_patch"]);
const LIST_TOOLS = new Set(["ls", "list_dir", "list_files", "listdir"]);
const SEARCH_TOOLS = new Set(["glob", "grep", "grep_search", "find_by_name", "file_search", "find", "ripgrep", "rg"]);
const WEB_SEARCH_TOOLS = new Set(["websearch", "web_search", "search_web"]);
const WEB_FETCH_TOOLS = new Set(["webfetch", "web_fetch", "fetch_url", "read_url_content"]);
const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "exec", "terminal"]);

// ------------------------------------------------------------------ sanitization & helpers

/** Return only the first non-empty line of a multi-line string (used for commands and errors). */
export function firstLine(raw: string): string {
  let start = 0;
  while (start < raw.length && (raw.charCodeAt(start) === 10 || raw.charCodeAt(start) === 13)) start++;
  let end = start;
  while (end < raw.length && raw.charCodeAt(end) !== 10 && raw.charCodeAt(end) !== 13) end++;
  return raw.slice(start, end).trim();
}

/** Collapse newlines/tabs/repeated spaces into a single plain line. */
export function singleLine(raw: string): string {
  let out = "";
  let inSpace = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      if (!inSpace) {
        out += " ";
        inSpace = true;
      }
    } else {
      out += raw[i]!;
      inSpace = false;
    }
  }
  return out.endsWith(" ") ? out.slice(0, -1) : out;
}

/** Truncate to at most `max` characters with a trailing ellipsis when cut. */
export function cut(raw: string, max: number): string {
  const s = singleLine(raw);
  if (max <= 0) return "";
  if (s.length <= max) return s;
  if (max === 1) return "…";
  return `${s.slice(0, max - 1).trimEnd()}…`;
}

/** Truncate to at most `max` characters without collapsing internal spaces (for vault filenames). */
function cutPreserveSpaces(raw: string, max: number): string {
  if (max <= 0) return "";
  if (raw.length <= max) return raw;
  if (max === 1) return "…";
  return `${raw.slice(0, max - 1)}…`;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

function replaceControlChars(s: string): string {
  let out = "";
  let copyFrom = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) {
      out += s.slice(copyFrom, i) + " ";
      copyFrom = i + 1;
    }
  }
  if (copyFrom === 0) return s;
  return out + s.slice(copyFrom);
}

/** Mask secrets BEFORE cutting so truncation can never reveal half of a secret. */
export function maskAndCut(raw: string, max = TEXT_MAX_CHARS): string {
  return cut(maskSecrets(raw), max);
}

const RE_ERROR_OUTPUT = /\b(?:stdout|stderr|output)\b/i;
const ERROR_SCAN_MAX = 1000;

function isAbsoluteErrorPath(s: string): boolean {
  if (s.length === 0) return false;
  const c0 = s.charCodeAt(0);
  if (c0 === 47 /* / */) return s.length > 1;
  if (c0 === 126 /* ~ */) {
    if (s.length === 1) return false;
    const c1 = s.charCodeAt(1);
    if (c1 === 47 /* / */ || c1 === 92 /* \ */) return true;
    let j = 1;
    while (j < s.length) {
      const ch = s.charCodeAt(j);
      const ok = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95 || ch === 46 || ch === 45;
      if (!ok) break;
      j++;
    }
    return j < s.length && (s.charCodeAt(j) === 47 || s.charCodeAt(j) === 92);
  }
  if (c0 === 92 /* \ */) return s.length >= 2 && s.charCodeAt(1) === 92;
  if (s.length >= 3 && ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) && s.charCodeAt(1) === 58 /* : */) {
    const c2 = s.charCodeAt(2);
    return c2 === 47 /* / */ || c2 === 92 /* \ */;
  }
  return false;
}

function replaceErrorPathCandidate(candidate: string, vaultRoot?: string): string {
  if (!isAbsoluteErrorPath(candidate)) return candidate;
  const norm = normalizeStepPath(candidate, vaultRoot);
  if (norm) return norm.targetPath;
  if (candidate === "~/" || candidate === "~\\") return candidate;
  return "…";
}

function isErrorSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 11 || c === 12;
}

function isTrailingErrorPunct(c: number): boolean {
  return c === 58 /* : */ || c === 44 /* , */ || c === 59 /* ; */ || c === 46 /* . */ || c === 41 /* ) */ || c === 93 /* ] */;
}

/** Exact character set of `/[\s:;,\-([\]]/` for linear-time trimming from the end. */
function isErrorCutTrimChar(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0x7f) {
    return c === 40 /* ( */ || c === 44 /* , */ || c === 45 /* - */
      || c === 58 /* : */ || c === 59 /* ; */ || c === 91 /* [ */ || c === 93 /* ] */;
  }
  return c === 0x00a0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
    || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f
    || c === 0x3000 || c === 0xfeff;
}

/**
 * Redact absolute paths in an error line: every word that starts with `/`, `~`, a drive
 * letter (`C:\` / `C:/`), or `\\` (also inside quotes) becomes vault-relative when inside
 * the vault, and its file name when outside.
 */
function redactErrorPaths(line: string, vaultRoot?: string): string {
  const n = line.length;
  let out = "";
  let i = 0;
  let noCloseSq = false;
  let noCloseDq = false;

  while (i < n) {
    if (isErrorSpace(line.charCodeAt(i))) {
      out += line[i]!;
      i++;
      continue;
    }

    const start = i;
    let lead = "";
    if (line.charCodeAt(i) === 40 /* ( */ || line.charCodeAt(i) === 91 /* [ */) {
      lead = line[i]!;
      i++;
    }

    if (i < n && (line.charCodeAt(i) === 39 /* ' */ || line.charCodeAt(i) === 34 /* " */)) {
      const qChar = line[i]!;
      const isSq = qChar === "'";
      const closeIdx = (isSq ? noCloseSq : noCloseDq) ? -1 : line.indexOf(qChar, i + 1);
      if (closeIdx > i) {
        const inner = line.slice(i + 1, closeIdx);
        const replaced = replaceErrorPathCandidate(inner, vaultRoot);
        out += lead + qChar + replaced + qChar;
        i = closeIdx + 1;
        continue;
      }
      if (isSq) noCloseSq = true;
      else noCloseDq = true;
      const rest = line.slice(i + 1);
      if (isAbsoluteErrorPath(rest)) {
        out += lead + qChar + replaceErrorPathCandidate(rest, vaultRoot);
        i = n;
        continue;
      }
      out += lead + qChar;
      i++;
      continue;
    }

    i = start;
    while (i < n && !isErrorSpace(line.charCodeAt(i))) i++;
    const tok = line.slice(start, i);

    let pStart = 0;
    if (tok.length > 0 && (tok.charCodeAt(0) === 40 || tok.charCodeAt(0) === 91)) pStart = 1;
    let pEnd = tok.length;
    while (pEnd > pStart && isTrailingErrorPunct(tok.charCodeAt(pEnd - 1))) pEnd--;

    const cand = tok.slice(pStart, pEnd);
    const replaced = replaceErrorPathCandidate(cand, vaultRoot);
    out += tok.slice(0, pStart) + replaced + tok.slice(pEnd);
  }

  return out;
}

const LIVE_WORD_BOUNDARY = /[\s'"`<>{}|;&()[\]=:,]/;
const LIVE_PATH_BOUNDARY = /[\s'"`<>|;&()]/;
const LIVE_URL_END = /[\s'"`<>]/;
const LIVE_WEB_URL = /^https?:\/\//i;
const LIVE_PATH_START = /^(?:\/|\\\\|[a-z]:[\\/]|file:\/\/|[~$])/i;
const LIVE_OPTION_CHAR = /[a-z0-9_.+-]/i;
const LIVE_OPTION_PATH = /^(?:[a-z]:[\\/]|file:\/\/|https?:\/\/|\.{1,2}[\\/])/i;
const LIVE_PARENT_COMPONENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const LIVE_BACKSLASH_PARENT = /(?:\\\.\.(?:[\\/]|$)|(?:^|\/)\.\.\\)/;

/** Scan masked step text once, keeping shell prefixes and ordinary web URLs. */
export function redactLivePaths(line: string, vaultRoot?: string): string {
  const parts: string[] = [];
  let copied = 0;
  let quotedThrough = -1;
  const unclosedQuotes = new Set<string>();
  for (let start = 0; start < line.length;) {
    const first = line[start]!;
    // An escaping relative path can have spaces in a quoted argument. Inspect each
    // quoted span once so the separate words cannot leave part of its directory visible.
    if ((first === "'" || first === '"') && start > quotedThrough && !unclosedQuotes.has(first)) {
      const close = line.indexOf(first, start + 1);
      if (close < 0) {
        unclosedQuotes.add(first);
      } else {
        quotedThrough = close;
        const word = line.slice(start + 1, close);
        if (!LIVE_PATH_START.test(word) && !/https?:\/\//i.test(word) && LIVE_PARENT_COMPONENT.test(word)) {
          const candidate = LIVE_BACKSLASH_PARENT.test(word) ? word.replaceAll("\\", "/") : word;
          const normalized = normalizeStepPath(candidate, vaultRoot);
          if (!normalized?.inVault) {
            parts.push(line.slice(copied, start + 1), normalized?.targetPath ?? "…");
            copied = close;
            start = close + 1;
            continue;
          }
        }
      }
    }
    if (LIVE_WORD_BOUNDARY.test(first)) {
      start++;
      continue;
    }

    // Keep the option prefix and start the path scan at its attached argument.
    // Slashes, backslashes, tilde and dollar already end an option prefix.
    let pathStart = start;
    if (first === "-") {
      pathStart++;
      while (pathStart < line.length && LIVE_OPTION_CHAR.test(line[pathStart]!)
        && !LIVE_OPTION_PATH.test(line.slice(pathStart, pathStart + 8))) {
        pathStart++;
      }
      if (pathStart === line.length || LIVE_WORD_BOUNDARY.test(line[pathStart]!)) {
        start = pathStart;
        continue;
      }
    }
    const head = line.slice(pathStart, pathStart + 8);
    if (LIVE_WEB_URL.test(head)) {
      start = pathStart + head.indexOf("/") + 2;
      while (start < line.length && !LIVE_URL_END.test(line[start]!)) start++;
      continue;
    }

    const explicit = LIVE_PATH_START.test(head);
    const prev = line[start - 1];
    const quote = explicit && (prev === "'" || prev === '"') ? prev : undefined;
    // Keep drive letters, file URI prefixes and braced HOME in the candidate.
    const prefix = /^(?:[a-z]:[\\/]|file:\/\/|\$\{HOME\})/i.exec(head);
    let end = pathStart + (prefix?.[0].length ?? 0);
    while (end < line.length) {
      const ch = line[end]!;
      if (ch === "\\" && /\s/.test(line[end + 1] ?? "")) {
        end += 2;
        continue;
      }
      if (!explicit && LIVE_WORD_BOUNDARY.test(ch)) break;
      if (explicit && (quote ? ch === quote : LIVE_PATH_BOUNDARY.test(ch))) break;
      // A path list can start another path after a colon or comma. Otherwise these
      // characters can be part of the filename, such as in a quoted path with spaces.
      if ((ch === ":" || ch === ",") && LIVE_PATH_START.test(line.slice(end + 1, end + 9))) break;
      end++;
    }

    const word = line.slice(pathStart, end);
    const homeOrVariable = word.startsWith("~") || word.startsWith("$");
    const traversal = word !== ".." && LIVE_PARENT_COMPONENT.test(word);
    if ((explicit && (!homeOrVariable || /[\\/]/.test(word))) || traversal) {
      const candidate = homeOrVariable || LIVE_BACKSLASH_PARENT.test(word) ? word.replaceAll("\\", "/") : word;
      parts.push(line.slice(copied, pathStart), normalizeStepPath(candidate, vaultRoot)?.targetPath ?? "…");
      copied = end;
    }
    start = Math.max(end, start + 1);
  }
  parts.push(line.slice(copied));
  return parts.join("");
}

/**
 * Sanitise an error message: keep only the first line, drop everything from the first
 * `stdout`, `stderr`, or `output` onward, redact absolute paths outside/inside the vault,
 * mask secrets, and cut at 120 characters.
 */
export function sanitizeErrorMessage(raw: string, max = TEXT_MAX_CHARS, vaultRoot?: string, live = false): string | undefined {
  let start = 0;
  while (start < raw.length && (raw.charCodeAt(start) === 10 || raw.charCodeAt(start) === 13)) start++;
  let end = start;
  const limit = Math.min(raw.length, start + ERROR_SCAN_MAX + 1);
  while (end < limit && raw.charCodeAt(end) !== 10 && raw.charCodeAt(end) !== 13) end++;
  let wasLonger = end - start > ERROR_SCAN_MAX;
  let line = raw.slice(start, wasLonger ? start + ERROR_SCAN_MAX : end).trim();
  if (!line) return undefined;

  const cutAt = line.search(RE_ERROR_OUTPUT);
  if (cutAt >= 0) {
    let trimEnd = cutAt;
    while (trimEnd > 0 && isErrorCutTrimChar(line.charCodeAt(trimEnd - 1))) trimEnd--;
    line = line.slice(0, trimEnd).trim();
    wasLonger = false;
  }
  if (!line) return undefined;

  if (wasLonger) {
    // Drop the trailing word inside the 1,000-char slice (may be half a secret or path).
    let lastSpace = line.length - 1;
    while (lastSpace >= 0 && !isErrorSpace(line.charCodeAt(lastSpace))) lastSpace--;
    line = lastSpace >= 0 ? line.slice(0, lastSpace).trimEnd() : "";
    if (!line) return "…";
  }

  const masked = live
    ? redactLivePaths(maskSecrets(line), vaultRoot)
    : maskSecrets(redactErrorPaths(line, vaultRoot));
  const withEllipsis = wasLonger
    ? (masked ? (masked.endsWith("…") ? masked : `${masked} …`) : "…")
    : masked;
  const safe = cut(withEllipsis, max);
  return safe || undefined;
}

function outsideFileName(raw: string): string | undefined {
  const isWindowsPath = /(?:^|[\\/])[A-Za-z]:/.test(raw) || raw.startsWith("\\\\");
  let s = isWindowsPath ? raw.replace(/\\/g, "/") : raw;
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(s);
  if (scheme) {
    s = s.slice(scheme[0].length);
    const qIdx = s.search(/[?#]/);
    if (qIdx >= 0) s = s.slice(0, qIdx);
    if (!s.startsWith("/")) {
      const slash = s.indexOf("/");
      if (slash < 0) return undefined;
      s = s.slice(slash);
    }
  }
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* / */) end--;
  if (end < s.length) s = s.slice(0, end);
  s = s.replace(/^\/?[A-Za-z]:/, "");
  if (!s || s === "/" || s === "." || s === "..") return undefined;
  if (!s.includes("/") && (s.startsWith("~") || s.startsWith("$"))) return undefined;
  const lastSlash = s.lastIndexOf("/");
  const name = lastSlash >= 0 ? s.slice(lastSlash + 1) : s;
  if (!name || name === "." || name === ".." || name.startsWith("~") || name.includes("$")) return undefined;
  return name;
}

function outsideResult(name: string): { targetPath: string; displayName: string; inVault: boolean } | undefined {
  const cleaned = replaceControlChars(name);
  const safe = maskAndCut(cleaned, TEXT_MAX_CHARS);
  if (!safe) return undefined;
  return { targetPath: safe, displayName: safe, inVault: false };
}

function insideResult(rel: string): { targetPath: string; displayName: string; inVault: boolean } {
  const lastSlash = rel.lastIndexOf("/");
  const displayName = lastSlash >= 0 ? rel.slice(lastSlash + 1) : rel;
  return { targetPath: rel, displayName: displayName || rel, inVault: true };
}

/**
 * Normalise a file path from a step: a path is inside the vault only when it holds no
 * control characters and resolves, as an absolute path or relative to `vaultRoot`, to a
 * place under that root, with no `~`, no `$`, no drive letter, no UNC prefix, no URI
 * scheme, and no `..` that leaves the vault. A path inside the vault is never masked and
 * never changed (spaces and literal `\` stay intact). Everything else is stored as its
 * masked file name only (with control characters turned into spaces) and marked
 * `inVault: false`.
 */
export function normalizeStepPath(
  rawPath: string | null | undefined,
  vaultRoot?: string,
): { targetPath: string; displayName: string; inVault: boolean } | undefined {
  if (typeof rawPath !== "string" || rawPath.length > PATH_MAX_CHARS || !rawPath.trim()) return undefined;

  if (hasControlChar(rawPath)) {
    const name = outsideFileName(rawPath);
    return name ? outsideResult(name) : undefined;
  }

  if (rawPath === "." || rawPath === "/") return undefined;

  const isExplicitlyOutside =
    rawPath.includes("~")
    || rawPath.includes("$")
    || /(?:^|[\\/])[A-Za-z]:/.test(rawPath)
    || rawPath.startsWith("//")
    || rawPath.startsWith("\\\\")
    || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawPath);

  if (isExplicitlyOutside) {
    const name = outsideFileName(rawPath);
    return name ? outsideResult(name) : undefined;
  }

  if (vaultRoot) {
    const rootAbs = posixPath.resolve(vaultRoot);
    const abs = posixPath.isAbsolute(rawPath) ? posixPath.resolve(rawPath) : posixPath.resolve(rootAbs, rawPath);
    const rel = posixPath.relative(rootAbs, abs);
    if (rel && rel !== "." && rel !== ".." && !rel.startsWith("../") && !posixPath.isAbsolute(rel)) {
      return insideResult(rel);
    }
    const name = outsideFileName(abs) ?? outsideFileName(rawPath);
    return name ? outsideResult(name) : undefined;
  }

  if (posixPath.isAbsolute(rawPath)) {
    const name = outsideFileName(rawPath);
    return name ? outsideResult(name) : undefined;
  }

  const fakeRoot = "/__peers_vault_root__";
  const resolved = posixPath.resolve(fakeRoot, rawPath);
  const rel = posixPath.relative(fakeRoot, resolved);
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || posixPath.isAbsolute(rel)) {
    const name = outsideFileName(rawPath);
    return name ? outsideResult(name) : undefined;
  }
  return insideResult(rel);
}

function asRawPath(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asNonNegInt(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return undefined;
  return Math.round(v);
}

function asInt(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.round(v);
}

function asIso(v: unknown): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const s = v.trim();
  return Number.isFinite(Date.parse(s)) ? s : undefined;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function mapProviderName(raw: unknown): string | undefined {
  const s = asString(raw);
  if (!s) return undefined;
  if (s === "claudeAgent" || s === "claude-code") return "claude";
  if (s === "codex" || s === "openai") return "codex";
  if (s === "antigravity") return "antigravity";
  const masked = maskAndCut(s, 40);
  return masked ? masked.toLowerCase() : undefined;
}

function normalizeRunStatus(raw: unknown): string {
  const rawStr = asString(raw);
  if (!rawStr) return "completed";
  const s = rawStr.toLowerCase();
  if (s === "completed" || s === "succeeded" || s === "done") return "completed";
  if (s === "failed" || s === "error" || s === "errored") return "failed";
  if (s === "interrupted" || s === "cancelled" || s === "canceled" || s === "aborted" || s === "stopped") return "interrupted";
  const masked = maskAndCut(rawStr, 40);
  return masked ? masked.toLowerCase() : "completed";
}

const RE_NORMALIZED_ITEM_ID = /^(?:[0-9a-f]{16}|step-\d{1,12})(?:-\d{1,12})?$/;

function sha256Hex16(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Hash a raw runtime step id to the first 16 hexadecimal characters of its SHA-256,
 * or `step-<seq>` when the runtime gave none. Step ids never pass through `maskSecrets`.
 */
export function hashItemId(
  raw: string | undefined,
  seq: number,
  hashFn: (raw: string) => string = sha256Hex16,
): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return `step-${seq}`;
  return hashFn(trimmed);
}

function ensureHashedItemId(
  raw: string | undefined,
  seq: number,
  hashFn: (raw: string) => string = sha256Hex16,
): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return `step-${seq}`;
  if (trimmed.length <= 40 && RE_NORMALIZED_ITEM_ID.test(trimmed)) return trimmed;
  return hashFn(trimmed);
}

function uniqueItemId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  const candidate = `${base}-${n}`;
  used.add(candidate);
  return candidate;
}

function isRunFinished(run: T3Run): boolean {
  const s = (asString(run.status) ?? "").toLowerCase();
  if (ACTIVE_RUN_STATUSES.has(s)) return false;
  if (TERMINAL_RUN_STATUSES.has(s)) return true;
  return Boolean(asIso(run.completedAt));
}

function formatDiffCounts(additions?: number, deletions?: number): string {
  const parts: string[] = [];
  if (additions !== undefined && (additions > 0 || (deletions !== undefined && deletions > 0))) {
    parts.push(`+${additions}`);
  }
  if (deletions !== undefined && (deletions > 0 || (additions !== undefined && additions > 0))) {
    parts.push(`−${deletions}`);
  }
  return parts.length ? ` (${parts.join(" ")})` : "";
}

function extractCommandText(item: T3TurnItem): string | undefined {
  const direct = asString(item.command);
  if (direct) return direct;
  if (typeof item.input === "string" && item.input.trim()) return item.input.trim();
  const inp = asRecord(item.input);
  if (!inp) return undefined;
  const cmd = asString(inp.command) ?? asString(inp.cmd);
  if (cmd) return cmd;
  if (Array.isArray(inp.args)) {
    const joined = inp.args.filter((x): x is string => typeof x === "string").join(" ").trim();
    if (joined) return joined;
  }
  return undefined;
}

function extractPathFromInput(input: unknown): string | undefined {
  if (typeof input === "string" && input.trim()) return input;
  const inp = asRecord(input);
  if (!inp) return undefined;
  return asRawPath(inp.file_path)
    ?? asRawPath(inp.filePath)
    ?? asRawPath(inp.path)
    ?? asRawPath(inp.file)
    ?? asRawPath(inp.fileName)
    ?? asRawPath(inp.target)
    ?? asRawPath(inp.directory)
    ?? asRawPath(inp.dir);
}

function mapTurnItemToStep(
  item: T3TurnItem,
  seq: number,
  vaultRoot?: string,
  hashId?: (raw: string) => string,
  live = false,
): EngineRunStep | undefined {
  const rawKindOrig = asString(item.kind) ?? asString(item.type) ?? "";
  const rawKind = rawKindOrig.toLowerCase();
  if (!rawKind || SKIP_STEP_KINDS.has(rawKind)) return undefined;

  const itemId = hashItemId(asString(item.id) ?? asString(item.itemId), seq, hashId);
  const rawStatus = asString(item.status);
  const status = rawStatus ? (maskAndCut(rawStatus, 40).toLowerCase() || undefined) : undefined;
  const active = live && !TERMINAL_RUN_STATUSES.has((rawStatus ?? "").toLowerCase());
  // Mask secrets on the original text before rewriting paths or cutting the live line.
  const describe = (raw: string, max = TEXT_MAX_CHARS): string => live
    ? cut(replaceControlChars(redactLivePaths(maskSecrets(raw), vaultRoot)), max)
    : maskAndCut(raw, max);
  const path = (raw: string | undefined) => normalizeStepPath(live && raw ? maskSecrets(raw) : raw, vaultRoot);
  const startedAt = asIso(item.startedAt);
  const completedAt = asIso(item.completedAt);

  if (!KNOWN_STEP_KINDS.has(rawKind)) {
    // Unknown kinds are stored with their masked kind and no summary (tolerance & privacy).
    const maskedKind = maskAndCut(rawKindOrig, 60).toLowerCase() || "unknown";
    return {
      itemId,
      seq,
      kind: maskedKind,
      ...(status ? { status } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
    };
  }

  let toolName: string | undefined;
  let targetPath: string | undefined;
  let inVault: boolean | undefined;
  let summary: string | undefined;
  let preserveSummary = false;
  let exitCode: number | undefined;
  let additions: number | undefined;
  let deletions: number | undefined;

  if (rawKind === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes.map(asRecord).filter((c): c is Record<string, unknown> => !!c) : [];
    const rawPath = asRawPath(item.fileName)
      ?? asRawPath(item.path)
      ?? asRawPath(item.filePath)
      ?? asRawPath(changes[0]?.fileName)
      ?? asRawPath(changes[0]?.path)
      ?? asRawPath(changes[0]?.filePath);
    const norm = path(rawPath);
    targetPath = norm?.targetPath;
    if (norm) inVault = norm.inVault;
    if (norm?.inVault) preserveSummary = true;
    additions = asNonNegInt(item.additions);
    deletions = asNonNegInt(item.deletions);
    if (additions === undefined && deletions === undefined && changes.length > 0) {
      let addSum = 0;
      let delSum = 0;
      let hasAny = false;
      for (const ch of changes) {
        const a = asNonNegInt(ch.additions);
        const d = asNonNegInt(ch.deletions);
        if (a !== undefined) { addSum += a; hasAny = true; }
        if (d !== undefined) { delSum += d; hasAny = true; }
      }
      if (hasAny) {
        additions = addSum;
        deletions = delSum;
      }
    }
    const actionRaw = (asString((item as Record<string, unknown>).changeKind)
      ?? asString((item as Record<string, unknown>).action)
      ?? asString(changes[0]?.kind)
      ?? asString(changes[0]?.action)
      ?? "").toLowerCase();
    const verb = active ? "Editing" : actionRaw === "create" || actionRaw === "created" || actionRaw === "add" || actionRaw === "added"
      ? "Created"
      : actionRaw === "delete" || actionRaw === "deleted" || actionRaw === "remove" || actionRaw === "removed"
        ? "Deleted"
        : "Edited";
    const diff = active ? "" : formatDiffCounts(additions, deletions);
    if (norm?.displayName) {
      const extra = changes.length > 1 ? ` and ${changes.length - 1} more` : "";
      summary = `${verb} ${norm.displayName}${extra}${diff}`;
    } else {
      summary = `${verb} files${diff}`;
    }
  } else if (rawKind === "command_execution") {
    const rawCmd = extractCommandText(item);
    const masked = rawCmd ? describe(firstLine(rawCmd)) : undefined;
    summary = `${active ? "Running" : "Ran"} ${masked || "a command"}`;
    exitCode = asInt(item.exitCode);
  } else if (rawKind === "dynamic_tool") {
    const rawTool = asString(item.toolName) ?? asString(item.name);
    toolName = rawTool ? describe(rawTool, 80) : undefined;
    const lower = (rawTool ?? "").toLowerCase();
    const inp = asRecord(item.input);
    const rawPath = (live ? asRawPath(item.path) ?? asRawPath(item.filePath) ?? asRawPath(item.fileName) : undefined)
      ?? extractPathFromInput(item.input);
    if (READ_TOOLS.has(lower)) {
      const norm = path(rawPath);
      targetPath = norm?.targetPath;
      if (norm) inVault = norm.inVault;
      if (norm?.inVault) preserveSummary = true;
      summary = active ? `Reading ${norm?.displayName ?? "a file"}`
        : norm?.displayName ? `Read ${norm.displayName}` : toolName ? `Used ${toolName}` : "Read a file";
    } else if (EDIT_TOOLS.has(lower)) {
      const norm = path(rawPath);
      targetPath = norm?.targetPath;
      if (norm) inVault = norm.inVault;
      if (norm?.inVault) preserveSummary = true;
      const verb = lower === "write" || lower === "write_file" ? "Wrote" : "Edited";
      summary = active ? `Editing ${norm?.displayName ?? "a file"}`
        : norm?.displayName ? `${verb} ${norm.displayName}` : toolName ? `Used ${toolName}` : "Edited a file";
    } else if (LIST_TOOLS.has(lower)) {
      const norm = path(rawPath);
      targetPath = norm?.targetPath;
      if (norm) inVault = norm.inVault;
      if (norm?.inVault) preserveSummary = true;
      summary = `${active ? "Listing" : "Listed"} ${norm?.displayName ?? "files"}`;
    } else if (SEARCH_TOOLS.has(lower)) {
      const pat = asString(inp?.pattern) ?? asString(inp?.query) ?? asString(inp?.glob);
      const norm = path(rawPath);
      if (norm?.inVault) { targetPath = norm.targetPath; inVault = true; }
      summary = `${active ? "Searching" : "Searched"} files${pat ? ` for ${describe(pat)}` : ""}`;
    } else if (WEB_SEARCH_TOOLS.has(lower)) {
      const q = asString(inp?.query) ?? asString(inp?.q) ?? asString(inp?.search_term) ?? asString(item.input);
      summary = `${active ? "Searching" : "Searched"} the web${q ? ` for ${describe(q)}` : ""}`;
    } else if (WEB_FETCH_TOOLS.has(lower)) {
      const rawUrl = asString(inp?.url);
      let host: string | undefined;
      if (rawUrl) {
        try { host = new URL(rawUrl).hostname || undefined; } catch { host = undefined; }
      }
      summary = `${active ? "Fetching" : "Fetched"} ${host ? describe(host) : "a web page"}`;
    } else if (SHELL_TOOLS.has(lower)) {
      const rawCmd = asString(inp?.command) ?? asString(inp?.cmd) ?? asString(item.input);
      const masked = rawCmd ? describe(firstLine(rawCmd)) : undefined;
      summary = `${active ? "Running" : "Ran"} ${masked || "a command"}`;
    } else {
      summary = `${active ? "Using" : "Used"} ${toolName || "a tool"}`;
    }
  } else if (rawKind === "file_search") {
    const inp = asRecord(item.input);
    const pat = asString(item.pattern) ?? asString(item.query) ?? asString(inp?.pattern) ?? asString(inp?.query);
    const norm = path(asRawPath(item.path) ?? extractPathFromInput(item.input));
    if (norm?.inVault) { targetPath = norm.targetPath; inVault = true; }
    summary = `${active ? "Searching" : "Searched"} files${pat ? ` for ${describe(pat)}` : ""}`;
  } else if (rawKind === "web_search") {
    const inp = asRecord(item.input);
    const q = asString(item.query) ?? asString(item.pattern) ?? asString(inp?.query) ?? asString(inp?.q) ?? asString(item.input);
    summary = `${active ? "Searching" : "Searched"} the web${q ? ` for ${describe(q)}` : ""}`;
  } else if (rawKind === "approval_request" || rawKind === "user_input_request") {
    const inp = asRecord(item.input);
    const text = asString(item.question)
      ?? asString(item.prompt)
      ?? asString(item.title)
      ?? asString(item.summary)
      ?? asString(inp?.question)
      ?? asString(inp?.prompt)
      ?? asString(item.toolName)
      ?? asString(item.input);
    summary = text
      ? `${active ? "Asking" : "Asked"} you: ${describe(text)}`
      : rawKind === "approval_request"
        ? (active ? "Asking for your approval" : "Asked for your approval")
        : (active ? "Asking you a question" : "Asked you a question");
  } else if (rawKind === "subagent") {
    const label = asString(item.role) ?? asString(item.title) ?? asString(item.name) ?? asString(item.description);
    summary = `${active ? "Running" : "Ran"} ${label ? `subagent: ${describe(label)}` : "a subagent"}`;
  } else if (rawKind === "error") {
    const rawCls = asString(item.failure?.class) ?? asString(item.failure?.code) ?? asString(item.code);
    const cleanCls = rawCls ? sanitizeErrorMessage(rawCls, 80, vaultRoot, live) : undefined;
    const rawMsg = asString(item.failure?.message) ?? asString(item.message);
    const cleanMsg = rawMsg ? sanitizeErrorMessage(rawMsg, TEXT_MAX_CHARS, vaultRoot, live) : undefined;
    const combined = cleanCls && cleanMsg && !cleanMsg.toLowerCase().startsWith(cleanCls.toLowerCase())
      ? `${cleanCls}: ${cleanMsg}`
      : (cleanMsg ?? cleanCls);
    summary = combined ? `Failed: ${cut(combined, TEXT_MAX_CHARS)}` : "Failed";
  }

  const finalSummary = summary
    ? (preserveSummary ? cutPreserveSpaces(summary, SUMMARY_MAX_CHARS) : cut(summary, SUMMARY_MAX_CHARS))
    : undefined;
  return {
    itemId,
    seq,
    kind: rawKind,
    ...(toolName ? { toolName } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(inVault !== undefined ? { inVault } : {}),
    ...(finalSummary ? { summary: finalSummary } : {}),
    ...(status ? { status } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  };
}

/** Only safe text from the R1 mapper reaches the live UI. */
export function liveStepSummary(item: T3TurnItem, vaultRoot?: string): string | undefined {
  const summary = mapTurnItemToStep(item, 0, vaultRoot, undefined, true)?.summary;
  return summary ? cut(replaceControlChars(maskSecrets(summary)), TEXT_MAX_CHARS) : undefined;
}

const LIVE_FAILED_STATUSES = new Set([
  "failed",
  "error",
  "errored",
  "interrupted",
  "cancelled",
  "canceled",
  "aborted",
  "stopped",
]);

/** Structured ephemeral step for the live working feed (reuses R1/R2 sanitization). */
export function liveStepEntry(item: T3TurnItem, vaultRoot?: string): LiveStep | undefined {
  const summary = liveStepSummary(item, vaultRoot);
  if (!summary) return undefined;
  const rawKind = (asString(item.kind) ?? asString(item.type) ?? "").toLowerCase();
  const rawId = asString(item.id) ?? asString(item.itemId);
  const id = rawId ? hashItemId(rawId, 0) : `step-${sha256Hex16(`${rawKind}:${summary}`)}`;
  const rawStatus = (asString(item.status) ?? "").toLowerCase();
  const status: LiveStep["status"] = rawKind === "error" || LIVE_FAILED_STATUSES.has(rawStatus)
    ? "failed"
    : TERMINAL_RUN_STATUSES.has(rawStatus)
      ? "done"
      : "running";
  return { id, summary, status, ...(rawKind ? { kind: rawKind } : {}) };
}

function splitLongThinkingLine(line: string, maxChunk = 900): string[] {
  if (line.length <= maxChunk) return [line];
  const chunks: string[] = [];
  let rest = line;
  while (rest.length > maxChunk) {
    // Prefer a sentence boundary so flag-value or key=value pairs stay together for maskSecrets.
    let splitAt = rest.lastIndexOf(". ", maxChunk);
    if (splitAt < Math.floor(maxChunk * 0.4)) splitAt = rest.lastIndexOf("; ", maxChunk);
    if (splitAt >= Math.floor(maxChunk * 0.4)) {
      chunks.push(rest.slice(0, splitAt + 1));
      rest = rest.slice(splitAt + 2);
    } else {
      // Leave maskSecrets to handle single uninterrupted chunks safely.
      chunks.push(rest.slice(0, maxChunk));
      rest = rest.slice(maxChunk);
      break;
    }
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

/**
 * Sanitize ephemeral live reasoning/thinking text before sending over SSE:
 * masks secrets per line/chunk, redacts paths outside the vault, preserves readable
 * paragraphs, and trims to the trailing `LIVE_THINKING_MAX_CHARS`. Never persisted.
 */
export function sanitizeLiveThinking(raw: unknown, vaultRoot?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let src = raw.replace(/\r\n?/g, "\n");
  if (!src.trim()) return undefined;
  let truncatedHead = false;
  if (src.length > LIVE_THINKING_SCAN_TAIL) {
    // Drop any partial leading line so slicing never cuts a secret token in half.
    const tail = src.slice(src.length - LIVE_THINKING_SCAN_TAIL);
    const firstNl = tail.indexOf("\n");
    src = firstNl >= 0 ? tail.slice(firstNl + 1) : tail.replace(/^\S+\s+/, "");
    truncatedHead = true;
  }
  const outLines: string[] = [];
  let prevBlank = true;
  for (const rawLine of src.split("\n")) {
    const cleaned = replaceControlChars(rawLine).trim();
    if (!cleaned) {
      if (!prevBlank) {
        outLines.push("");
        prevBlank = true;
      }
      continue;
    }
    const pieces = splitLongThinkingLine(cleaned);
    const safe = pieces
      .map((piece) => redactLivePaths(maskSecrets(piece), vaultRoot))
      .filter(Boolean)
      .join(" ");
    if (safe) {
      outLines.push(safe);
      prevBlank = false;
    }
  }
  while (outLines.length > 0 && outLines[outLines.length - 1] === "") outLines.pop();
  if (outLines.length === 0) return undefined;
  let joined = outLines.join("\n");
  if (joined.length > LIVE_THINKING_MAX_CHARS) {
    const sliceStart = joined.length - (LIVE_THINKING_MAX_CHARS - 2);
    const nl = joined.indexOf("\n", sliceStart);
    const sp = joined.indexOf(" ", sliceStart);
    const cutAt = nl >= sliceStart && nl - sliceStart < 120
      ? nl + 1
      : sp >= sliceStart && sp - sliceStart < 80
        ? sp + 1
        : sliceStart;
    joined = `…\n${joined.slice(cutAt).trimStart()}`;
  } else if (truncatedHead) {
    joined = `…\n${joined}`;
  }
  return joined.trim() ? joined : undefined;
}

function readThinkingText(item: T3TurnItem): string | undefined {
  const candidates: unknown[] = [
    (item as Record<string, unknown>).text,
    item.summary,
    (item as Record<string, unknown>).content,
    item.message,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
    if (Array.isArray(c)) {
      const parts = c
        .map((part) => typeof part === "string" ? part : asString(asRecord(part)?.text))
        .filter((p): p is string => !!p);
      if (parts.length > 0) return parts.join("\n");
    }
  }
  return undefined;
}

/** Extract sanitized ephemeral thinking text from a reasoning/thinking turn item. */
export function extractLiveThinking(item: T3TurnItem, vaultRoot?: string): string | undefined {
  const rawKind = (asString(item.kind) ?? asString(item.type) ?? "").toLowerCase();
  if (rawKind !== "reasoning" && rawKind !== "thinking") return undefined;
  return sanitizeLiveThinking(readThinkingText(item), vaultRoot);
}

/**
 * Strip trailing `peers-ask` / `peers-handoff` fenced directive blocks (including partial ones
 * mid-stream) from a streaming assistant reply preview so raw directives never flash in chat.
 */
export function cleanLiveAssistantText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inDirective = false;
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (inDirective) {
      if (trimmed === "```") inDirective = false;
      continue;
    }
    if (inCode) {
      out.push(line);
      if (trimmed === "```") inCode = false;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const info = trimmed.slice(3).trim().toLowerCase();
      const isLastLine = i === lines.length - 1;
      if (
        info === "peers-ask"
        || info === "peers-handoff"
        || (isLastLine && info.length > 0 && ("peers-ask".startsWith(info) || "peers-handoff".startsWith(info)))
      ) {
        inDirective = true;
        continue;
      }
      inCode = true;
      out.push(line);
      continue;
    }
    out.push(line);
  }
  const text = out.join("\n").trimEnd();
  return text.length > 0 ? text : undefined;
}

/** Extract live streaming assistant reply text from an assistant_message turn item. */
export function extractLiveAssistantText(item: T3TurnItem): string | undefined {
  const rawKind = (asString(item.kind) ?? asString(item.type) ?? "").toLowerCase();
  if (rawKind !== "assistant_message" && rawKind !== "message") return undefined;
  if (rawKind === "message" && asString(item.role)?.toLowerCase() === "user") return undefined;
  const raw = typeof (item as Record<string, unknown>).text === "string"
    ? (item as Record<string, unknown>).text
    : typeof (item as Record<string, unknown>).content === "string"
      ? (item as Record<string, unknown>).content
      : undefined;
  return cleanLiveAssistantText(raw);
}

/** Seed a new subscription from the active run, or from the last turn in a sparse projection. */
export function latestLiveStep(
  projection: T3Projection,
  vaultRoot?: string,
  activeRunId?: string,
): string | undefined {
  const runs = Array.isArray(projection.runs) ? projection.runs : [];
  const activeRun = activeRunId
    ? runs.find((run) => run?.id === activeRunId)
    : runs.findLast((run) => ACTIVE_RUN_STATUSES.has(asString(run?.status)?.toLowerCase() ?? ""));
  if (!activeRunId && !activeRun && runs.length && runs.every((run) => TERMINAL_RUN_STATUSES.has(asString(run?.status)?.toLowerCase() ?? ""))) {
    return undefined;
  }
  const runId = activeRunId ?? asString(activeRun?.id);
  const items = Array.isArray(projection.turnItems) ? projection.turnItems.filter(asRecord) : [];
  const turns = Array.isArray(projection.providerTurns) ? projection.providerTurns : [];
  const runOfTurn = new Map(turns.filter((turn) => turn?.id).map((turn) => [turn.id, turn.runId ?? turn.orchestrationRunId]));
  const turnOf = (item: T3TurnItem) => asString(item.turnId) ?? asString(item.providerTurnId);
  const runOf = (item: T3TurnItem) => asString(item.runId) ?? asString(item.orchestrationRunId) ?? runOfTurn.get(turnOf(item));
  const lastTurnId = asString(turns.at(-1)?.id) ?? turnOf(items.at(-1) ?? {});
  let latest: { summary: string; at: string } | undefined;
  for (const item of items) {
    const itemRun = runOf(item);
    if (runId && itemRun && itemRun !== runId) continue;
    if (lastTurnId && (!runId || !itemRun) && turnOf(item) !== lastTurnId) continue;
    const at = asIso(item.updatedAt) ?? asIso(item.completedAt) ?? asIso(item.startedAt) ?? "";
    if (activeRun?.startedAt && !itemRun && at && at < activeRun.startedAt) continue;
    const summary = liveStepSummary(item, vaultRoot);
    if (summary && (!latest || !at || !latest.at || at >= latest.at)) latest = { summary, at };
  }
  return latest?.summary;
}

/**
 * Extract full ephemeral `LiveWork` (steps + sanitized thinking + streaming reply text) for
 * the active run in a T3 thread snapshot. Never leaks prior finished runs.
 */
export function extractLiveWorkFromProjection(
  projection: T3Projection,
  vaultRoot?: string,
  activeRunId?: string,
  nowIso?: string,
): LiveWork | undefined {
  const runs = Array.isArray(projection.runs) ? projection.runs : [];
  const activeRun = activeRunId
    ? runs.find((run) => run?.id === activeRunId)
    : runs.findLast((run) => ACTIVE_RUN_STATUSES.has(asString(run?.status)?.toLowerCase() ?? ""));
  if (!activeRunId && !activeRun && runs.length && runs.every((run) => TERMINAL_RUN_STATUSES.has(asString(run?.status)?.toLowerCase() ?? ""))) {
    return undefined;
  }
  const runId = activeRunId ?? asString(activeRun?.id);
  const startedAt = asIso(activeRun?.workStartedAt)
    ?? asIso(activeRun?.startedAt)
    ?? asIso(activeRun?.requestedAt)
    ?? nowIso
    ?? new Date().toISOString();
  const items = Array.isArray(projection.turnItems) ? projection.turnItems.filter(asRecord) : [];
  const turns = Array.isArray(projection.providerTurns) ? projection.providerTurns : [];
  const runOfTurn = new Map(turns.filter((turn) => turn?.id).map((turn) => [turn.id, turn.runId ?? turn.orchestrationRunId]));
  const turnOf = (item: T3TurnItem) => asString(item.turnId) ?? asString(item.providerTurnId);
  const runOf = (item: T3TurnItem) => asString(item.runId) ?? asString(item.orchestrationRunId) ?? runOfTurn.get(turnOf(item));
  const lastTurnId = asString(turns.at(-1)?.id) ?? turnOf(items.at(-1) ?? {});

  const stepMap = new Map<string, LiveStep>();
  let thinking: string | undefined;
  let text: string | undefined;

  for (const item of items) {
    const itemRun = runOf(item);
    if (runId && itemRun && itemRun !== runId) continue;
    if (lastTurnId && (!runId || !itemRun) && turnOf(item) !== lastTurnId) continue;
    const at = asIso(item.updatedAt) ?? asIso(item.completedAt) ?? asIso(item.startedAt) ?? "";
    if (activeRun?.startedAt && !itemRun && at && at < activeRun.startedAt) continue;

    const thought = extractLiveThinking(item, vaultRoot);
    if (thought) {
      thinking = thought;
      continue;
    }
    const msgText = extractLiveAssistantText(item);
    if (msgText) {
      text = msgText;
      continue;
    }
    const entry = liveStepEntry(item, vaultRoot);
    if (entry) stepMap.set(entry.id, entry);
  }

  // Also check live streaming assistant messages on the projection itself.
  const messages = Array.isArray(projection.messages) ? projection.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant") continue;
    const mRun = asString(m.runId);
    if (runId && mRun && mRun !== runId) continue;
    if (!m.streaming && !runId) break;
    if (!m.streaming && runId && mRun !== runId) continue;
    const cleaned = cleanLiveAssistantText(m.text);
    if (cleaned) {
      text = cleaned;
      break;
    }
  }

  const allSteps = [...stepMap.values()];
  const steps = allSteps.length > LIVE_STEPS_MAX ? allSteps.slice(allSteps.length - LIVE_STEPS_MAX) : allSteps;
  if (steps.length === 0 && !thinking && !text && !activeRun) return undefined;
  return {
    startedAt,
    steps,
    ...(thinking ? { thinking } : {}),
    ...(text ? { text } : {}),
  };
}

function mapRuntimeRequestToItem(req: T3RuntimeRequest): T3TurnItem | undefined {
  const id = asString(req.id) ?? asString(req.requestId);
  if (!id) return undefined;
  const rawKind = (asString(req.kind) ?? asString(req.type) ?? "").toLowerCase();
  const kind = rawKind.includes("input") || rawKind.includes("question") ? "user_input_request" : "approval_request";
  return {
    id,
    ...(req.runId ? { runId: req.runId } : {}),
    kind,
    ...(req.status ? { status: req.status } : {}),
    ...(req.question ? { question: req.question } : {}),
    ...(req.prompt ? { prompt: req.prompt } : {}),
    ...(req.title ? { title: req.title } : {}),
    ...(req.toolName ? { toolName: req.toolName } : {}),
    ...(req.startedAt ?? req.createdAt ? { startedAt: req.startedAt ?? req.createdAt } : {}),
    ...(req.completedAt ?? req.resolvedAt ? { completedAt: req.completedAt ?? req.resolvedAt } : {}),
  };
}

function extractUsage(u: T3TokenUsage | null | undefined): {
  status: UsageStatus;
  input?: number;
  output?: number;
  cachedInput?: number;
  cacheCreation?: number;
  reasoning?: number;
  model?: string;
} {
  if (!u || typeof u !== "object") return { status: "unavailable" };
  const rawStatus = (asString(u.usageStatus) ?? "").toLowerCase();
  const status: UsageStatus = rawStatus === "complete"
    ? "reported"
    : rawStatus === "partial"
      ? "partial"
      : "unavailable";
  const model = Array.isArray(u.models) ? asString(u.models[0]) : undefined;
  if (status === "unavailable") return { status: "unavailable", ...(model ? { model } : {}) };
  const input = asNonNegInt(u.inputTokens);
  const output = asNonNegInt(u.outputTokens);
  if (input === undefined || output === undefined) {
    return { status: "unavailable", ...(model ? { model } : {}) };
  }
  const cachedInput = asNonNegInt(u.cachedInputTokens);
  const cacheCreation = asNonNegInt(u.cacheCreationTokens);
  const reasoning = asNonNegInt(u.reasoningTokens);
  return {
    status,
    input,
    output,
    ...(cachedInput !== undefined ? { cachedInput } : {}),
    ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(model ? { model } : {}),
  };
}

function inRunWindow(ts: string | undefined, startMs: number, endMs: number): boolean {
  if (!ts) return false;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return false;
  return ms >= startMs - 2000 && ms <= endMs + 2000;
}

/**
 * Map a T3 `/api/orchestration/threads/:id/bounded` projection into finished `EngineRun[]`.
 * Tolerates any missing or partial fields and never throws.
 */
export function mapT3ProjectionRuns(
  projection: T3Projection | null | undefined,
  opts: { vaultRoot?: string; hashId?: (raw: string) => string } = {},
): { runs: EngineRun[]; missingRuns: boolean } {
  if (!projection || typeof projection !== "object" || !Array.isArray(projection.runs)) {
    return { runs: [], missingRuns: true };
  }
  const rawRuns = projection.runs.filter((r): r is T3Run => !!r && typeof r === "object" && typeof r.id === "string" && r.id.trim().length > 0);
  const rawTurns = Array.isArray(projection.providerTurns)
    ? projection.providerTurns.filter((t): t is T3ProviderTurn => !!t && typeof t === "object")
    : [];
  const rawItems = Array.isArray(projection.turnItems)
    ? projection.turnItems.filter((i): i is T3TurnItem => !!i && typeof i === "object")
    : [];
  const rawRequests = Array.isArray(projection.runtimeRequests)
    ? projection.runtimeRequests.filter((r): r is T3RuntimeRequest => !!r && typeof r === "object")
    : [];

  const sortedRuns = [...rawRuns].sort((a, b) => {
    const oa = typeof a.ordinal === "number" ? a.ordinal : Number.MAX_SAFE_INTEGER;
    const ob = typeof b.ordinal === "number" ? b.ordinal : Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return (asIso(a.completedAt) ?? asIso(a.startedAt) ?? "").localeCompare(asIso(b.completedAt) ?? asIso(b.startedAt) ?? "");
  });

  const singleRun = sortedRuns.length === 1;
  const turnToRun = new Map<string, string>();
  const turnsByRun = new Map<string, T3ProviderTurn[]>();
  for (const r of sortedRuns) turnsByRun.set(r.id, []);

  // Associate provider turns with runs.
  for (const turn of rawTurns) {
    let rid = asString(turn.runId) ?? asString(turn.orchestrationRunId);
    if (!rid || !turnsByRun.has(rid)) {
      if (singleRun) {
        rid = sortedRuns[0]!.id;
      } else {
        const ts = asIso(turn.startedAt) ?? asIso(turn.completedAt);
        const matched = sortedRuns.find((r) => {
          const s = Date.parse(asIso(r.requestedAt) ?? asIso(r.startedAt) ?? "");
          const e = Date.parse(asIso(r.completedAt) ?? "");
          return Number.isFinite(s) && Number.isFinite(e) && inRunWindow(ts, s, e);
        });
        rid = matched?.id;
      }
    }
    if (!rid || !turnsByRun.has(rid)) continue;
    turnsByRun.get(rid)!.push(turn);
    const tid = asString(turn.id);
    if (tid) turnToRun.set(tid, rid);
  }

  // Associate turn items with runs.
  const itemsByRun = new Map<string, T3TurnItem[]>();
  for (const r of sortedRuns) itemsByRun.set(r.id, []);
  const seenItemIds = new Set<string>();

  for (const item of rawItems) {
    const turnRef = asString(item.turnId) ?? asString(item.providerTurnId);
    let rid = asString(item.runId) ?? asString(item.orchestrationRunId) ?? (turnRef ? turnToRun.get(turnRef) : undefined);
    if (!rid || !itemsByRun.has(rid)) {
      if (singleRun) {
        rid = sortedRuns[0]!.id;
      } else {
        const ts = asIso(item.startedAt) ?? asIso(item.completedAt);
        const matched = sortedRuns.find((r) => {
          const s = Date.parse(asIso(r.requestedAt) ?? asIso(r.startedAt) ?? "");
          const e = Date.parse(asIso(r.completedAt) ?? "");
          return Number.isFinite(s) && Number.isFinite(e) && inRunWindow(ts, s, e);
        });
        rid = matched?.id;
      }
    }
    if (!rid || !itemsByRun.has(rid)) continue;
    itemsByRun.get(rid)!.push(item);
    const id = asString(item.id) ?? asString(item.itemId);
    if (id) seenItemIds.add(`${rid}\0${id}`);
  }

  // Include runtimeRequests linked to a run only when not already represented in turnItems.
  for (const req of rawRequests) {
    const rid = asString(req.runId);
    if (!rid || !itemsByRun.has(rid)) continue;
    const reqId = asString(req.id) ?? asString(req.requestId);
    if (reqId && seenItemIds.has(`${rid}\0${reqId}`)) continue;
    const mapped = mapRuntimeRequestToItem(req);
    if (mapped) itemsByRun.get(rid)!.push(mapped);
  }

  const threadModelSel = projection.thread?.modelSelection ?? undefined;
  const out: EngineRun[] = [];

  for (const run of sortedRuns) {
    try {
      if (!isRunFinished(run)) continue;
      const runId = run.id.trim();
      const turns = turnsByRun.get(runId) ?? [];
      const items = itemsByRun.get(runId) ?? [];

      const steps: EngineRunStep[] = [];
      const usedItemIds = new Set<string>();
      let seq = 0;
      let firstErrorClass: string | undefined;
      let firstErrorMessage: string | undefined;

      for (const item of items) {
        const rawKind = (asString(item.kind) ?? asString(item.type) ?? "").toLowerCase();
        if (rawKind === "error" && !firstErrorMessage) {
          const rawCls = asString(item.failure?.class) ?? asString(item.failure?.code) ?? asString(item.code);
          firstErrorClass = rawCls ? sanitizeErrorMessage(rawCls, 80, opts.vaultRoot) : undefined;
          const msg = asString(item.failure?.message) ?? asString(item.message);
          if (msg) firstErrorMessage = sanitizeErrorMessage(msg, TEXT_MAX_CHARS, opts.vaultRoot);
        }
        const step = mapTurnItemToStep(item, seq + 1, opts.vaultRoot, opts.hashId);
        if (step) {
          seq++;
          step.itemId = uniqueItemId(step.itemId, usedItemIds);
          steps.push(step);
        }
      }

      // Usage aggregation across providerTurns (or run-level turnTokenUsage when turns are absent).
      // Never fall back to `tokenUsage`, which may be the thread's running total.
      const usageSources: (T3TokenUsage | null | undefined)[] = turns.length > 0
        ? turns.map((t) => t.turnTokenUsage)
        : [run.turnTokenUsage];

      let reportedCount = 0;
      let partialCount = 0;
      let unavailableCount = 0;
      let inputSum = 0;
      let outputSum = 0;
      let cachedInputSum = 0;
      let cacheCreationSum = 0;
      let reasoningSum = 0;
      let hasInput = false;
      let hasOutput = false;
      let hasCached = false;
      let hasCacheCreate = false;
      let hasReasoning = false;
      let usageModel: string | undefined;

      for (const src of usageSources) {
        const parsed = extractUsage(src);
        if (parsed.model && !usageModel) usageModel = parsed.model;
        if (parsed.status === "reported") reportedCount++;
        else if (parsed.status === "partial") partialCount++;
        else unavailableCount++;

        if (parsed.status !== "unavailable") {
          if (parsed.input !== undefined) { inputSum += parsed.input; hasInput = true; }
          if (parsed.output !== undefined) { outputSum += parsed.output; hasOutput = true; }
          if (parsed.cachedInput !== undefined) { cachedInputSum += parsed.cachedInput; hasCached = true; }
          if (parsed.cacheCreation !== undefined) { cacheCreationSum += parsed.cacheCreation; hasCacheCreate = true; }
          if (parsed.reasoning !== undefined) { reasoningSum += parsed.reasoning; hasReasoning = true; }
        }
      }

      const hasTotals = hasInput && hasOutput;
      let usageStatus: UsageStatus = "unavailable";
      if (hasTotals && (reportedCount > 0 || partialCount > 0)) {
        if (partialCount > 0 || unavailableCount > 0) usageStatus = "partial";
        else usageStatus = "reported";
      }

      const provider = mapProviderName(
        run.providerInstanceId
        ?? run.modelSelection?.instanceId
        ?? turns.find((t) => asString(t.providerInstanceId))?.providerInstanceId
        ?? threadModelSel?.instanceId,
      );
      const rawModel =
        asString(run.modelSelection?.model)
        ?? turns.map((t) => asString(t.model)).find(Boolean)
        ?? usageModel
        ?? asString(threadModelSel?.model);
      const model = rawModel ? (maskAndCut(rawModel, TEXT_MAX_CHARS) || undefined) : undefined;

      const requestedAt = asIso(run.requestedAt);
      const workStartedAt = asIso(run.workStartedAt);
      const startedAt = asIso(run.startedAt)
        ?? workStartedAt
        ?? turns.map((t) => asIso(t.startedAt)).find(Boolean)
        ?? steps.map((s) => s.startedAt).find(Boolean)
        ?? requestedAt;
      const completedAt = asIso(run.completedAt)
        ?? turns.map((t) => asIso(t.completedAt)).filter(Boolean).pop()
        ?? steps.map((s) => s.completedAt).filter(Boolean).pop();

      const startBase = workStartedAt ?? startedAt ?? requestedAt;
      let durationMs: number | undefined;
      if (startBase && completedAt) {
        const diff = Date.parse(completedAt) - Date.parse(startBase);
        if (Number.isFinite(diff) && diff >= 0) durationMs = Math.round(diff);
      }

      const status = normalizeRunStatus(run.status);
      const rawErrCls = asString(run.failure?.class) ?? asString(run.failure?.code) ?? firstErrorClass;
      const errorClass = rawErrCls ? sanitizeErrorMessage(rawErrCls, 80, opts.vaultRoot) : undefined;
      const rawErr = asString(run.failure?.message) ?? asString(run.errorMessage) ?? asString(run.error);
      const errorMessage = rawErr !== undefined ? sanitizeErrorMessage(rawErr, TEXT_MAX_CHARS, opts.vaultRoot) : firstErrorMessage;

      out.push({
        runId,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        status,
        ...(errorClass ? { errorClass } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        ...(requestedAt ? { requestedAt } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(completedAt ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(usageStatus !== "unavailable" && hasInput ? { inputTokens: inputSum } : {}),
        ...(usageStatus !== "unavailable" && hasOutput ? { outputTokens: outputSum } : {}),
        ...(usageStatus !== "unavailable" && hasCached ? { cachedInputTokens: cachedInputSum } : {}),
        ...(usageStatus !== "unavailable" && hasCacheCreate ? { cacheCreationTokens: cacheCreationSum } : {}),
        ...(usageStatus !== "unavailable" && hasReasoning ? { reasoningTokens: reasoningSum } : {}),
        usageStatus,
        steps,
      });
    } catch {
      // Never let a single malformed run break the projection mapping.
    }
  }

  return { runs: out, missingRuns: false };
}

// ------------------------------------------------------------------ token totals & buckets

export function computeTotalTokens(r: {
  usage_status: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens?: number | null;
  cache_creation_tokens?: number | null;
  reasoning_tokens?: number | null;
}): number | null {
  if (r.usage_status === "unavailable") return null;
  if (r.input_tokens === null || r.output_tokens === null) return null;
  if (!Number.isFinite(r.input_tokens) || !Number.isFinite(r.output_tokens)) return null;
  if (r.input_tokens < 0 || r.output_tokens < 0) return null;
  return r.input_tokens + r.output_tokens;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function dateKeyIn(tz: string, date: Date): string {
  const p = partsIn(tz, date);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

type RunDbRow = {
  run_id: string;
  thread_id: string;
  bot_id: string;
  origin: string;
  provider: string | null;
  model: string | null;
  status: string;
  error_class: string | null;
  error_message: string | null;
  requested_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_tokens: number | null;
  reasoning_tokens: number | null;
  usage_status: string;
  steps: number;
};

type StepDbRow = {
  run_id: string;
  item_id: string;
  seq: number;
  kind: string;
  tool_name: string | null;
  target_path: string | null;
  in_vault: number | null;
  summary: string | null;
  status: string | null;
  exit_code: number | null;
  additions: number | null;
  deletions: number | null;
  started_at: string | null;
  completed_at: string | null;
};

function normalizeUsageStatus(raw: string): UsageStatus {
  if (raw === "reported" || raw === "partial" || raw === "unavailable") return raw;
  return "unavailable";
}

function toStoredRun(row: RunDbRow, threadTitle?: string): StoredRun {
  const total_tokens = computeTotalTokens(row);
  const usage_status: UsageStatus = total_tokens === null ? "unavailable" : normalizeUsageStatus(row.usage_status);
  return {
    run_id: row.run_id,
    thread_id: row.thread_id,
    ...(threadTitle ? { thread_title: threadTitle } : {}),
    bot_id: row.bot_id,
    origin: row.origin,
    provider: row.provider,
    model: row.model,
    status: row.status,
    error_class: row.error_class,
    error_message: row.error_message,
    requested_at: row.requested_at,
    started_at: row.started_at,
    completed_at: row.completed_at,
    duration_ms: row.duration_ms,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cached_input_tokens: row.cached_input_tokens,
    cache_creation_tokens: row.cache_creation_tokens,
    reasoning_tokens: row.reasoning_tokens,
    total_tokens,
    usage_status,
    steps: Number(row.steps) || 0,
  };
}

export function toRunMessageSummary(run: StoredRun): RunMessageSummary {
  return {
    run_id: run.run_id,
    status: run.status,
    duration_ms: run.duration_ms,
    tokens: run.total_tokens,
    usage_status: run.usage_status,
    steps: run.steps,
    ...(run.status === "failed" && run.error_message ? { error_message: run.error_message } : {}),
  };
}

const RUN_PAIR_WINDOW_MS = 5_000;

/**
 * Pair stored runs to finished bot replies:
 * - Replies with an explicit `run_id` match by id first.
 * - Replies without a `run_id` take the unused run whose `completed_at` is nearest to the
 *   reply's time within 5 seconds, with each run belonging to at most one reply.
 * - Runs paired with no reply show nowhere in the conversation.
 */
export function pairRunsToMessages<
  T extends { role: string; streaming: boolean; at: string; run_id?: string; run?: RunMessageSummary },
>(
  msgs: readonly T[],
  stored: readonly StoredRun[],
): { messages: T[]; missingRun: boolean } {
  const byId = new Map(stored.map((r) => [r.run_id, r]));
  const usedRuns = new Set<string>();
  const paired = new Map<number, StoredRun>();
  let missingRun = false;

  const unmatchedReplies: { idx: number; atMs: number }[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role !== "bot" || m.streaming) continue;
    if (m.run_id) {
      const hit = byId.get(m.run_id);
      if (hit) {
        usedRuns.add(hit.run_id);
        paired.set(i, hit);
      } else {
        missingRun = true;
      }
    } else {
      const atMs = Date.parse(m.at);
      if (Number.isFinite(atMs)) {
        unmatchedReplies.push({ idx: i, atMs });
      }
    }
  }

  if (unmatchedReplies.length > 0 && stored.length > 0) {
    type Candidate = { msgIdx: number; runIdx: number; run: StoredRun; diff: number };
    const candidates: Candidate[] = [];
    for (let rIdx = 0; rIdx < stored.length; rIdx++) {
      const r = stored[rIdx]!;
      if (usedRuns.has(r.run_id)) continue;
      const endMs = Date.parse(r.completed_at ?? "");
      if (!Number.isFinite(endMs)) continue;
      for (const reply of unmatchedReplies) {
        const diff = Math.abs(reply.atMs - endMs);
        if (diff <= RUN_PAIR_WINDOW_MS) {
          candidates.push({ msgIdx: reply.idx, runIdx: rIdx, run: r, diff });
        }
      }
    }
    candidates.sort((a, b) => {
      if (a.diff !== b.diff) return a.diff - b.diff;
      const aOk = a.run.status === "completed" ? 0 : 1;
      const bOk = b.run.status === "completed" ? 0 : 1;
      if (aOk !== bOk) return aOk - bOk;
      if (a.msgIdx !== b.msgIdx) return a.msgIdx - b.msgIdx;
      return a.runIdx - b.runIdx;
    });
    for (const c of candidates) {
      if (paired.has(c.msgIdx) || usedRuns.has(c.run.run_id)) continue;
      paired.set(c.msgIdx, c.run);
      usedRuns.add(c.run.run_id);
    }
  }

  for (const reply of unmatchedReplies) {
    if (!paired.has(reply.idx)) missingRun = true;
  }

  const messages = msgs.map((m, i) => {
    const hit = paired.get(i);
    if (!hit) return m;
    return { ...m, run_id: hit.run_id, run: toRunMessageSummary(hit) };
  });

  return { messages, missingRun };
}

function emptyBucket(): UsageBucket {
  return {
    runs: 0,
    duration_ms: 0,
    tokens: 0,
    usage_status: "none",
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    reasoning_tokens: 0,
  };
}

function aggregateRuns(rows: readonly RunDbRow[]): UsageBucket {
  if (rows.length === 0) return emptyBucket();
  let duration = 0;
  let input = 0;
  let output = 0;
  let cached = 0;
  let created = 0;
  let reasoning = 0;
  let total = 0;
  let reported = 0;
  let partial = 0;
  let unavailable = 0;

  for (const r of rows) {
    if (typeof r.duration_ms === "number" && Number.isFinite(r.duration_ms) && r.duration_ms > 0) {
      duration += r.duration_ms;
    }
    const st = normalizeUsageStatus(r.usage_status);
    const t = computeTotalTokens(r);
    if (st === "unavailable" || t === null) {
      unavailable++;
    } else {
      if (st === "partial") partial++;
      else reported++;
      total += t;
      input += r.input_tokens ?? 0;
      output += r.output_tokens ?? 0;
      cached += r.cached_input_tokens ?? 0;
      created += r.cache_creation_tokens ?? 0;
      reasoning += r.reasoning_tokens ?? 0;
    }
  }

  let usage_status: BucketUsageStatus;
  let tokens: number | null;
  if (reported === 0 && partial === 0) {
    usage_status = "unavailable";
    tokens = null;
  } else if (partial > 0 || unavailable > 0) {
    usage_status = "partial";
    tokens = total;
  } else {
    usage_status = "reported";
    tokens = total;
  }

  return {
    runs: rows.length,
    duration_ms: duration,
    tokens,
    usage_status,
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cached,
    cache_creation_tokens: created,
    reasoning_tokens: reasoning,
  };
}

// ------------------------------------------------------------------ RunRecorder

export type RunEngineLike = {
  runs(threadId: string, opts?: { signal?: AbortSignal }): Promise<EngineRun[]>;
  threads(): { id: string; title?: string; updatedAt?: string; lastRunAt?: string; latestRunId?: string }[];
  thread(id: string): { id: string; title?: string } | undefined;
};

export type TimerHandle = { unref?: () => unknown };

export type TimerScheduler = {
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
};

const DEFAULT_TIMERS: TimerScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

const LOAD_RETRY_COOLDOWN_MS = 10 * 60_000;
const USAGE_RETRY_FIRST_MS = 30_000;
const USAGE_RETRY_SECOND_MS = 5 * 60_000;

type RunUsageCheckRow = {
  run_id: string;
  thread_id: string;
  usage_status: string;
  input_tokens: number | null;
  output_tokens: number | null;
  completed_at: string | null;
  started_at: string | null;
  requested_at: string | null;
};

/** A stored run waits for its usage when it reported none and ended less than 24 hours ago. */
function isWaitingForUsage(
  run: Omit<RunUsageCheckRow, "run_id" | "thread_id">,
  nowMs: number,
): boolean {
  if (computeTotalTokens(run) !== null) return false;
  const ts = run.completed_at ?? run.started_at ?? run.requested_at;
  if (!ts) return false;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && nowMs - ms < DAY_MS;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

function safeErrorClassName(raw: unknown): string {
  if (typeof raw === "string" && /^[A-Za-z0-9_$.-]+$/.test(raw)) return raw.slice(0, 60);
  return "Error";
}

function formatRuntimeReadError(err: unknown): string {
  if (err instanceof Error) {
    const cls = safeErrorClassName(err.name && err.name !== "Error" ? err.name : err.constructor?.name);
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) {
      return `${cls} (status ${Math.trunc(status)})`;
    }
    return cls;
  }
  if (err && typeof err === "object") {
    const rec = err as { name?: unknown; status?: unknown };
    const cls = safeErrorClassName(rec.name);
    if (typeof rec.status === "number" && Number.isFinite(rec.status)) {
      return `${cls} (status ${Math.trunc(rec.status)})`;
    }
    return cls;
  }
  return "Error";
}

function usageStatusRank(raw: string): number {
  if (raw === "reported") return 2;
  if (raw === "partial") return 1;
  return 0;
}

function maxNullable(a: number | null, b: number | null | undefined): number | null {
  if (b === undefined || b === null || !Number.isFinite(b) || b < 0) return a;
  const rounded = Math.round(b);
  return a === null ? rounded : Math.max(a, rounded);
}

function isVaultPathSummaryStep(s: EngineRunStep): boolean {
  if (s.inVault !== true || !s.targetPath || hasControlChar(s.targetPath)) return false;
  if (s.kind === "file_change") return true;
  if (s.kind === "dynamic_tool") {
    const lower = (s.toolName ?? "").toLowerCase();
    return READ_TOOLS.has(lower) || EDIT_TOOLS.has(lower) || LIST_TOOLS.has(lower);
  }
  return false;
}

function sanitizeStepSummary(s: EngineRunStep, vaultRoot?: string): string | null {
  if (!s.summary) return null;
  if (s.kind === "error") {
    const body = s.summary.startsWith("Failed: ") ? s.summary.slice(8) : s.summary;
    const clsMatch = /^([A-Za-z0-9_.-]+):\s+(\S.*)$/.exec(body);
    if (clsMatch) {
      const c = sanitizeErrorMessage(clsMatch[1]!, 80, vaultRoot);
      const m = sanitizeErrorMessage(clsMatch[2]!, TEXT_MAX_CHARS, vaultRoot);
      const joined = c && m ? `${c}: ${m}` : (m ?? c);
      return joined ? `Failed: ${cut(joined, TEXT_MAX_CHARS)}` : "Failed";
    }
    const clean = sanitizeErrorMessage(body, TEXT_MAX_CHARS, vaultRoot);
    return clean ? `Failed: ${clean}` : "Failed";
  }
  if (isVaultPathSummaryStep(s) && !hasControlChar(s.summary)) {
    return cutPreserveSpaces(s.summary, SUMMARY_MAX_CHARS);
  }
  return cut(maskSecrets(s.summary), SUMMARY_MAX_CHARS);
}

function toInsertableStep(
  s: EngineRunStep,
  seq: number,
  itemIdOverride?: string,
  vaultRoot?: string,
  hashId?: (raw: string) => string,
): {
  itemId: string;
  seq: number;
  kind: string;
  toolName: string | null;
  targetPath: string | null;
  inVault: number | null;
  summary: string | null;
  status: string | null;
  exitCode: number | null;
  additions: number | null;
  deletions: number | null;
  startedAt: string | null;
  completedAt: string | null;
} {
  const safeItemId = itemIdOverride ?? ensureHashedItemId(s.itemId, seq, hashId);
  const safeKind = KNOWN_STEP_KINDS.has(s.kind) ? s.kind : (maskAndCut(s.kind, 60) || "unknown");
  const safeTool = s.toolName ? (maskAndCut(s.toolName, 80) || null) : null;
  let safeTarget: string | null = null;
  let safeInVault: number | null = s.inVault === undefined ? null : s.inVault ? 1 : 0;
  if (s.targetPath) {
    if (s.inVault === true && !hasControlChar(s.targetPath)) {
      safeTarget = s.targetPath;
      safeInVault = 1;
    } else {
      const name = hasControlChar(s.targetPath) ? (outsideFileName(s.targetPath) ?? s.targetPath) : s.targetPath;
      safeTarget = maskAndCut(replaceControlChars(name), TEXT_MAX_CHARS) || null;
      safeInVault = 0;
    }
  }
  const safeStatus = s.status ? (maskAndCut(s.status, 40) || null) : null;
  return {
    itemId: safeItemId,
    seq,
    kind: safeKind,
    toolName: safeTool,
    targetPath: safeTarget,
    inVault: safeInVault,
    summary: sanitizeStepSummary(s, vaultRoot),
    status: safeStatus,
    exitCode: s.exitCode ?? null,
    additions: s.additions ?? null,
    deletions: s.deletions ?? null,
    startedAt: s.startedAt ?? null,
    completedAt: s.completedAt ?? null,
  };
}

export class RunRecorder {
  private readonly db: DatabaseSync;
  private readonly engine: RunEngineLike;
  private readonly now: () => Date;
  private readonly tz: () => string;
  private readonly threadMeta: (threadId: string) => { botId: string; origin: string } | undefined;
  private readonly onRecorded?: (botId: string, threadId: string, origin: string) => void;
  private readonly log: (line: string) => void;
  private readonly catchUpDelayMs: number;
  private readonly vaultRoot?: string;
  private readonly timers: TimerScheduler;
  private readonly hashId: (raw: string) => string;
  private readonly inFlight = new Map<string, Promise<number>>();
  private readonly lastLoadAttempt = new Map<string, number>();
  private readonly usageRetryTimers = new Map<string, TimerHandle>();
  private readonly abortController = new AbortController();
  private loggedReadError = false;
  private catchUpTimer?: TimerHandle;
  private stopped = false;
  private lastPruneAt = 0;

  constructor(args: {
    db: DatabaseSync;
    engine: RunEngineLike;
    now: () => Date;
    tz: () => string;
    threadMeta: (threadId: string) => { botId: string; origin: string } | undefined;
    onRecorded?: (botId: string, threadId: string, origin: string) => void;
    log?: (line: string) => void;
    catchUpDelayMs?: number;
    vaultRoot?: string;
    timers?: TimerScheduler;
    hashId?: (raw: string) => string;
  }) {
    this.db = args.db;
    this.engine = args.engine;
    this.now = args.now;
    this.tz = args.tz;
    this.threadMeta = args.threadMeta;
    this.onRecorded = args.onRecorded;
    this.log = args.log ?? ((line) => console.error(line));
    this.catchUpDelayMs = args.catchUpDelayMs ?? 1000;
    this.vaultRoot = args.vaultRoot;
    this.timers = args.timers ?? DEFAULT_TIMERS;
    this.hashId = args.hashId ?? sha256Hex16;
  }

  /** Record all finished runs of one thread not yet stored. Idempotent and never throws. */
  recordThread(threadId: string): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    const existing = this.inFlight.get(threadId);
    if (existing) return existing;
    const p = this.doRecordThread(threadId).finally(() => {
      if (this.inFlight.get(threadId) === p) this.inFlight.delete(threadId);
    });
    this.inFlight.set(threadId, p);
    return p;
  }

  /** Best-effort recording triggered by loading a conversation: at most once per 10 minutes per thread. */
  recordOnLoad(threadId: string): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    const nowMs = this.now().getTime();
    const prev = this.lastLoadAttempt.get(threadId);
    if (prev !== undefined && nowMs - prev < LOAD_RETRY_COOLDOWN_MS) {
      return Promise.resolve(0);
    }
    this.lastLoadAttempt.set(threadId, nowMs);
    return this.recordThread(threadId);
  }

  /** Wait briefly for an in-flight recording of a thread (used by GET /api/threads/:id). */
  async waitIfRecording(threadId: string, maxWaitMs = 200): Promise<void> {
    const p = this.inFlight.get(threadId);
    if (!p) return;
    let t: TimerHandle | undefined;
    try {
      await Promise.race([
        p.catch(() => 0),
        new Promise<void>((r) => {
          t = this.timers.setTimeout(r, maxWaitMs);
          t.unref?.();
        }),
      ]);
    } finally {
      if (t) this.timers.clearTimeout(t);
    }
  }

  private threadHasRunWaitingForUsage(threadId: string): boolean {
    try {
      const nowMs = this.now().getTime();
      const rows = this.db.prepare(
        `SELECT usage_status, input_tokens, output_tokens, completed_at, started_at, requested_at
         FROM vault_runs
         WHERE thread_id = ?`,
      ).all(threadId) as Omit<RunUsageCheckRow, "run_id" | "thread_id">[];
      return rows.some((r) => isWaitingForUsage(r, nowMs));
    } catch {
      return false;
    }
  }

  private clearUsageRetry(threadId: string): void {
    const prev = this.usageRetryTimers.get(threadId);
    if (prev) {
      this.timers.clearTimeout(prev);
      this.usageRetryTimers.delete(threadId);
    }
  }

  private scheduleUsageRetry(threadId: string, storedAtMs: number, stage: 0 | 1): void {
    this.clearUsageRetry(threadId);
    if (this.stopped) return;
    const delay = stage === 0
      ? USAGE_RETRY_FIRST_MS
      : Math.max(0, storedAtMs + USAGE_RETRY_SECOND_MS - this.now().getTime());
    const handle = this.timers.setTimeout(() => {
      if (this.usageRetryTimers.get(threadId) === handle) {
        this.usageRetryTimers.delete(threadId);
      }
      if (this.stopped) return;
      void this.recordThread(threadId).finally(() => {
        if (this.stopped) return;
        if (this.usageRetryTimers.has(threadId)) return;
        if (stage === 0 && this.threadHasRunWaitingForUsage(threadId)) {
          this.scheduleUsageRetry(threadId, storedAtMs, 1);
        }
      });
    }, delay);
    handle.unref?.();
    this.usageRetryTimers.set(threadId, handle);
  }

  /** Wait for every in-flight recording (tests & shutdown). */
  async flush(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight.values()].map((p) => p.catch(() => 0)));
    }
  }

  private async doRecordThread(threadId: string): Promise<number> {
    try {
      const meta = this.threadMeta(threadId);
      if (!meta) return 0;
      const runs = await raceAbort(
        this.engine.runs(threadId, { signal: this.abortController.signal }),
        this.abortController.signal,
      );
      if (this.stopped || !Array.isArray(runs) || runs.length === 0) return 0;

      const nowMs = this.now().getTime();
      const stepCutoffMs = nowMs - STEP_RETENTION_DAYS * DAY_MS;
      const runCutoffMs = nowMs - RUN_RETENTION_DAYS * DAY_MS;

      const selectExisting = this.db.prepare("SELECT * FROM vault_runs WHERE run_id = ?");
      const selectExistingSteps = this.db.prepare("SELECT item_id, seq FROM vault_run_steps WHERE run_id = ?");
      const insertRun = this.db.prepare(
        `INSERT OR IGNORE INTO vault_runs (
          run_id, thread_id, bot_id, origin, provider, model, status,
          error_class, error_message, requested_at, started_at, completed_at, duration_ms,
          input_tokens, output_tokens, cached_input_tokens, cache_creation_tokens, reasoning_tokens,
          usage_status, steps
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateRun = this.db.prepare(
        `UPDATE vault_runs SET
          provider = ?, model = ?, error_class = ?, error_message = ?,
          requested_at = ?, started_at = ?, completed_at = ?, duration_ms = ?,
          input_tokens = ?, output_tokens = ?, cached_input_tokens = ?, cache_creation_tokens = ?, reasoning_tokens = ?,
          usage_status = ?, steps = ?
        WHERE run_id = ?`,
      );
      const insertStep = this.db.prepare(
        `INSERT OR IGNORE INTO vault_run_steps (
          run_id, item_id, seq, kind, tool_name, target_path, in_vault, summary,
          status, exit_code, additions, deletions, started_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      let changed = 0;
      let newlyStoredWaiting = false;
      for (const run of runs) {
        if (this.stopped) break;
        if (!run || typeof run.runId !== "string" || !run.runId.trim()) continue;

        const ts = run.completedAt ?? run.startedAt ?? run.requestedAt;
        const tsMs = ts ? Date.parse(ts) : NaN;
        if (Number.isFinite(tsMs) && tsMs < runCutoffMs) continue;
        const keepSteps = !Number.isFinite(tsMs) || tsMs >= stepCutoffMs;
        const steps = Array.isArray(run.steps) ? run.steps : [];

        const safeProvider = run.provider ? (maskAndCut(run.provider, 40) || null) : null;
        const safeModel = run.model ? (maskAndCut(run.model, TEXT_MAX_CHARS) || null) : null;
        const safeRunStatus = run.status ? (maskAndCut(run.status, 40) || "completed") : "completed";
        const safeErrorClass = run.errorClass ? sanitizeErrorMessage(run.errorClass, 80, this.vaultRoot) ?? null : null;
        const safeErrorMessage = run.errorMessage ? sanitizeErrorMessage(run.errorMessage, TEXT_MAX_CHARS, this.vaultRoot) ?? null : null;
        const existing = selectExisting.get(run.runId) as RunDbRow | undefined;

        if (!existing) {
          this.db.exec("BEGIN IMMEDIATE");
          try {
            const r = insertRun.run(
              run.runId,
              threadId,
              meta.botId,
              meta.origin,
              safeProvider,
              safeModel,
              safeRunStatus,
              safeErrorClass,
              safeErrorMessage,
              run.requestedAt ?? null,
              run.startedAt ?? null,
              run.completedAt ?? null,
              run.durationMs ?? null,
              run.inputTokens ?? null,
              run.outputTokens ?? null,
              run.cachedInputTokens ?? null,
              run.cacheCreationTokens ?? null,
              run.reasoningTokens ?? null,
              run.usageStatus ?? "unavailable",
              steps.length,
            );
            if (Number(r.changes) === 1) {
              changed++;
              if (keepSteps) {
                const usedIds = new Set<string>();
                for (let idx = 0; idx < steps.length; idx++) {
                  const s = steps[idx];
                  if (!s) continue;
                  const seq = Number.isFinite(s.seq) && s.seq > 0 ? Math.trunc(s.seq) : idx + 1;
                  const itemId = uniqueItemId(ensureHashedItemId(s.itemId, seq, this.hashId), usedIds);
                  const row = toInsertableStep(s, seq, itemId, this.vaultRoot, this.hashId);
                  insertStep.run(
                    run.runId, row.itemId, row.seq, row.kind, row.toolName, row.targetPath,
                    row.inVault, row.summary, row.status, row.exitCode, row.additions,
                    row.deletions, row.startedAt, row.completedAt,
                  );
                }
              }
              // Only a newly inserted row can schedule the initial usage retry. The row
              // itself prevents duplicate scheduling, including after both retries finish.
              if (isWaitingForUsage(
                  {
                    usage_status: run.usageStatus ?? "unavailable",
                    input_tokens: run.inputTokens ?? null,
                    output_tokens: run.outputTokens ?? null,
                    completed_at: run.completedAt ?? null,
                    started_at: run.startedAt ?? null,
                    requested_at: run.requestedAt ?? null,
                  },
                  nowMs,
              )) {
                newlyStoredWaiting = true;
              }
            }
            this.db.exec("COMMIT");
          } catch (err) {
            try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
            throw err;
          }
          continue;
        }

        // Existing run: monotonically merge newly arrived usage or steps without ever
        // deleting steps or lowering any stored number.
        const existingSteps = selectExistingSteps.all(run.runId) as { item_id: string; seq: number }[];
        const existingStepIds = new Set(existingSteps.map((s) => s.item_id));
        let maxSeq = existingSteps.reduce((m, s) => Math.max(m, Number(s.seq) || 0), 0);
        const newSteps: { step: EngineRunStep; itemId: string }[] = [];
        if (keepSteps) {
          const batchIds = new Set<string>();
          for (let idx = 0; idx < steps.length; idx++) {
            const s = steps[idx];
            if (!s) continue;
            const stepSeq = Number.isFinite(s.seq) && s.seq > 0 ? Math.trunc(s.seq) : idx + 1;
            const safeId = uniqueItemId(ensureHashedItemId(s.itemId, stepSeq, this.hashId), batchIds);
            if (existingStepIds.has(safeId)) continue;
            existingStepIds.add(safeId);
            newSteps.push({ step: s, itemId: safeId });
          }
        }

        const existingHasTotal = computeTotalTokens(existing) !== null;
        const existingRank = existingHasTotal ? usageStatusRank(existing.usage_status) : 0;
        const incomingStatus = normalizeUsageStatus(run.usageStatus ?? "unavailable");
        const incomingHasUsage = incomingStatus !== "unavailable"
          && run.inputTokens !== undefined && run.outputTokens !== undefined;
        const incomingRank = incomingHasUsage ? usageStatusRank(incomingStatus) : 0;

        // A run already marked as reported is never altered by a partial or unavailable reading.
        const acceptIncomingUsage = incomingHasUsage && incomingRank >= existingRank;

        const nextUsageStatus: UsageStatus = incomingRank > existingRank
          ? incomingStatus
          : (existingHasTotal ? normalizeUsageStatus(existing.usage_status) : "unavailable");
        const nextInput = acceptIncomingUsage ? maxNullable(existing.input_tokens, run.inputTokens) : existing.input_tokens;
        const nextOutput = acceptIncomingUsage ? maxNullable(existing.output_tokens, run.outputTokens) : existing.output_tokens;
        const nextCached = acceptIncomingUsage ? maxNullable(existing.cached_input_tokens, run.cachedInputTokens) : existing.cached_input_tokens;
        const nextCacheCreate = acceptIncomingUsage ? maxNullable(existing.cache_creation_tokens, run.cacheCreationTokens) : existing.cache_creation_tokens;
        const nextReasoning = acceptIncomingUsage ? maxNullable(existing.reasoning_tokens, run.reasoningTokens) : existing.reasoning_tokens;

        const nextProvider = existing.provider ?? safeProvider;
        const nextModel = existing.model ?? safeModel;
        const nextErrorClass = existing.error_class ?? safeErrorClass;
        const nextErrorMessage = existing.error_message ?? safeErrorMessage;
        const nextRequestedAt = existing.requested_at ?? run.requestedAt ?? null;
        const nextStartedAt = existing.started_at ?? run.startedAt ?? null;
        const nextCompletedAt = existing.completed_at ?? run.completedAt ?? null;
        const nextDurationMs = maxNullable(existing.duration_ms, run.durationMs);
        const nextSteps = Math.max(Number(existing.steps) || 0, steps.length, existingStepIds.size);

        const rowChanged =
          nextProvider !== existing.provider
          || nextModel !== existing.model
          || nextErrorClass !== existing.error_class
          || nextErrorMessage !== existing.error_message
          || nextRequestedAt !== existing.requested_at
          || nextStartedAt !== existing.started_at
          || nextCompletedAt !== existing.completed_at
          || nextDurationMs !== existing.duration_ms
          || nextInput !== existing.input_tokens
          || nextOutput !== existing.output_tokens
          || nextCached !== existing.cached_input_tokens
          || nextCacheCreate !== existing.cache_creation_tokens
          || nextReasoning !== existing.reasoning_tokens
          || nextUsageStatus !== existing.usage_status
          || nextSteps !== (Number(existing.steps) || 0);

        if (!rowChanged && newSteps.length === 0) continue;

        this.db.exec("BEGIN IMMEDIATE");
        try {
          let didChange = false;
          if (rowChanged) {
            const u = updateRun.run(
              nextProvider, nextModel, nextErrorClass, nextErrorMessage,
              nextRequestedAt, nextStartedAt, nextCompletedAt, nextDurationMs,
              nextInput, nextOutput, nextCached, nextCacheCreate, nextReasoning,
              nextUsageStatus, nextSteps, run.runId,
            );
            if (Number(u.changes) > 0) didChange = true;
          }
          for (const { step: s, itemId } of newSteps) {
            const seq = s.seq > maxSeq ? s.seq : maxSeq + 1;
            if (seq > maxSeq) maxSeq = seq;
            const row = toInsertableStep(s, seq, itemId, this.vaultRoot, this.hashId);
            const ir = insertStep.run(
              run.runId, row.itemId, row.seq, row.kind, row.toolName, row.targetPath,
              row.inVault, row.summary, row.status, row.exitCode, row.additions,
              row.deletions, row.startedAt, row.completedAt,
            );
            if (Number(ir.changes) > 0) didChange = true;
          }
          this.db.exec("COMMIT");
          if (didChange) changed++;
        } catch (err) {
          try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
          throw err;
        }
      }

      if (!this.stopped) {
        if (newlyStoredWaiting) {
          this.scheduleUsageRetry(threadId, nowMs, 0);
        } else if (!this.threadHasRunWaitingForUsage(threadId)) {
          this.clearUsageRetry(threadId);
        }
      }

      if (changed > 0) {
        try { this.onRecorded?.(meta.botId, threadId, meta.origin); } catch { /* ignore */ }
      }
      return changed;
    } catch (err) {
      if (!this.stopped && !this.loggedReadError) {
        this.loggedReadError = true;
        this.log(`runs: failed to record runs from runtime (further read failures will not be logged): ${formatRuntimeReadError(err)}`);
      }
      return 0;
    }
  }

  /** Remove steps older than 30 days and runs older than 400 days. Never throws. */
  prune(): { runsDeleted: number; stepsDeleted: number } {
    try {
      const nowMs = this.now().getTime();
      this.lastPruneAt = nowMs;
      const stepsCutoff = new Date(nowMs - STEP_RETENTION_DAYS * DAY_MS).toISOString();
      const runsCutoff = new Date(nowMs - RUN_RETENTION_DAYS * DAY_MS).toISOString();
      const sRes = this.db.prepare(
        `DELETE FROM vault_run_steps
         WHERE run_id IN (
           SELECT run_id FROM vault_runs
           WHERE COALESCE(completed_at, started_at, requested_at) IS NOT NULL
             AND COALESCE(completed_at, started_at, requested_at) < ?
         )`,
      ).run(stepsCutoff);
      const rRes = this.db.prepare(
        `DELETE FROM vault_runs
         WHERE COALESCE(completed_at, started_at, requested_at) IS NOT NULL
           AND COALESCE(completed_at, started_at, requested_at) < ?`,
      ).run(runsCutoff);
      return {
        runsDeleted: Number(rRes.changes) || 0,
        stepsDeleted: Number(sRes.changes) || 0,
      };
    } catch (err) {
      this.log(`runs: prune failed: ${err instanceof Error ? err.message : String(err)}`);
      return { runsDeleted: 0, stepsDeleted: 0 };
    }
  }

  /** Run daily retention check from the vault's periodic tick. */
  maybePruneDaily(): void {
    if (this.stopped) return;
    const nowMs = this.now().getTime();
    if (nowMs - this.lastPruneAt >= DAY_MS) {
      this.prune();
    }
  }

  /**
   * Catch up in the background on threads active in the last 30 days, one thread a second,
   * never holding up startup. Does not skip threads whose latest stored run waits for its usage.
   */
  startCatchUp(): void {
    if (this.stopped) return;
    if (this.catchUpTimer) {
      this.timers.clearTimeout(this.catchUpTimer);
      this.catchUpTimer = undefined;
    }
    let queue: string[] = [];
    try {
      const nowMs = this.now().getTime();
      const cutoffIso = new Date(nowMs - STEP_RETENTION_DAYS * DAY_MS).toISOString();
      const engineById = new Map(this.engine.threads().map((t) => [t.id, t]));
      const rows = this.db.prepare("SELECT thread_id, created_at FROM vault_threads").all() as { thread_id: string; created_at: string }[];
      const allStoredRuns = this.db.prepare(
        `SELECT run_id, thread_id, usage_status, input_tokens, output_tokens,
                completed_at, started_at, requested_at
         FROM vault_runs
         ORDER BY COALESCE(completed_at, started_at, requested_at) DESC, rowid DESC`,
      ).all() as RunUsageCheckRow[];
      const latestByThread = new Map<string, RunUsageCheckRow>();
      const byRunId = new Map<string, RunUsageCheckRow>();
      for (const sr of allStoredRuns) {
        if (!latestByThread.has(sr.thread_id)) latestByThread.set(sr.thread_id, sr);
        byRunId.set(sr.run_id, sr);
      }
      const candidates: { id: string; at: string }[] = [];
      for (const r of rows) {
        const et = engineById.get(r.thread_id);
        const at = et?.lastRunAt ?? et?.updatedAt ?? r.created_at;
        if (!at || at < cutoffIso) continue;
        const latestStored = latestByThread.get(r.thread_id);
        const latestWaits = latestStored ? isWaitingForUsage(latestStored, nowMs) : false;
        if (!latestWaits) {
          if (et?.latestRunId) {
            const matchedRun = byRunId.get(et.latestRunId);
            if (matchedRun && !isWaitingForUsage(matchedRun, nowMs)) continue;
          } else {
            const storedAt = latestStored
              ? (latestStored.completed_at ?? latestStored.started_at ?? latestStored.requested_at)
              : null;
            if (storedAt) {
              const storedMs = Date.parse(storedAt);
              const expectedMs = Date.parse(at);
              if (Number.isFinite(storedMs) && Number.isFinite(expectedMs) && storedMs >= expectedMs) {
                continue;
              }
            }
          }
        }
        candidates.push({ id: r.thread_id, at });
      }
      candidates.sort((a, b) => b.at.localeCompare(a.at));
      queue = candidates.map((c) => c.id);
    } catch {
      return;
    }
    if (queue.length === 0) return;

    let idx = 0;
    const scheduleNext = (): void => {
      if (this.stopped || idx >= queue.length) return;
      this.catchUpTimer = this.timers.setTimeout(() => {
        this.catchUpTimer = undefined;
        if (this.stopped || idx >= queue.length) return;
        const threadId = queue[idx++]!;
        void this.recordThread(threadId).finally(() => {
          scheduleNext();
        });
      }, this.catchUpDelayMs);
      this.catchUpTimer.unref?.();
    };
    scheduleNext();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.catchUpTimer) {
      this.timers.clearTimeout(this.catchUpTimer);
      this.catchUpTimer = undefined;
    }
    for (const handle of this.usageRetryTimers.values()) {
      this.timers.clearTimeout(handle);
    }
    this.usageRetryTimers.clear();
    this.abortController.abort();
    await this.flush();
  }

  // ------------------------------------------------------------------ queries

  /** Stored runs for one thread, oldest first. */
  forThread(threadId: string): StoredRun[] {
    const rows = this.db.prepare(
      `SELECT * FROM vault_runs
       WHERE thread_id = ?
       ORDER BY COALESCE(completed_at, started_at, requested_at) ASC, rowid ASC`,
    ).all(threadId) as RunDbRow[];
    const title = this.engine.thread(threadId)?.title;
    return rows.map((r) => toStoredRun(r, title));
  }

  /** Latest runs for one agent, newest first, without steps. */
  listForBot(botId: string, limit = 20, includeBrief = true): StoredRun[] {
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db.prepare(
      `SELECT * FROM vault_runs
       WHERE bot_id = ? ${includeBrief ? "" : "AND origin != 'brief'"}
       ORDER BY COALESCE(completed_at, started_at, requested_at) DESC, rowid DESC
       LIMIT ?`,
    ).all(botId, n) as RunDbRow[];
    return rows.map((r) => toStoredRun(r, this.engine.thread(r.thread_id)?.title));
  }

  /** One run with its steps. */
  get(runId: string): { run: StoredRun; steps: StoredRunStep[]; steps_pruned: boolean } | undefined {
    const row = this.db.prepare("SELECT * FROM vault_runs WHERE run_id = ?").get(runId) as RunDbRow | undefined;
    if (!row) return undefined;
    const stepRows = this.db.prepare(
      "SELECT * FROM vault_run_steps WHERE run_id = ? ORDER BY seq ASC, rowid ASC",
    ).all(runId) as StepDbRow[];
    const run = toStoredRun(row, this.engine.thread(row.thread_id)?.title);
    const steps: StoredRunStep[] = stepRows.map((s) => ({
      run_id: s.run_id,
      item_id: s.item_id,
      seq: Number(s.seq),
      kind: s.kind,
      tool_name: s.tool_name,
      target_path: s.target_path,
      in_vault: s.in_vault === null || s.in_vault === undefined ? null : Boolean(s.in_vault),
      summary: s.summary,
      status: s.status,
      exit_code: s.exit_code,
      additions: s.additions,
      deletions: s.deletions,
      started_at: s.started_at,
      completed_at: s.completed_at,
    }));
    return { run, steps, steps_pruned: run.steps > 0 && steps.length === 0 };
  }

  /** Runs, duration, and tokens for one agent: today, last 7 days, this month, and last 30 days. */
  usageForBot(botId: string, includeBrief = true): BotUsageReport {
    const tz = validTimeZone(this.tz());
    const now = this.now();
    const todayParts = partsIn(tz, now);
    const todayKey = `${todayParts.y}-${pad2(todayParts.m)}-${pad2(todayParts.d)}`;
    const monthPrefix = `${todayParts.y}-${pad2(todayParts.m)}-`;

    const dayKeys: string[] = [];
    for (let back = 29; back >= 0; back--) {
      const d = new Date(Date.UTC(todayParts.y, todayParts.m - 1, todayParts.d - back));
      dayKeys.push(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`);
    }
    const last7Set = new Set(dayKeys.slice(-7));
    const byDay = new Map<string, RunDbRow[]>(dayKeys.map((k) => [k, []]));

    // Pull a 35-day buffer so any time zone offset and 31-day month stay covered.
    const bufferIso = new Date(now.getTime() - 35 * DAY_MS).toISOString();
    const rows = this.db.prepare(
      `SELECT * FROM vault_runs
       WHERE bot_id = ? ${includeBrief ? "" : "AND origin != 'brief'"}
         AND COALESCE(completed_at, started_at, requested_at) >= ?
       ORDER BY COALESCE(completed_at, started_at, requested_at) ASC`,
    ).all(botId, bufferIso) as RunDbRow[];

    const todayRows: RunDbRow[] = [];
    const last7Rows: RunDbRow[] = [];
    const monthRows: RunDbRow[] = [];

    for (const r of rows) {
      const ts = r.completed_at ?? r.started_at ?? r.requested_at;
      if (!ts) continue;
      const ms = Date.parse(ts);
      if (!Number.isFinite(ms)) continue;
      const key = dateKeyIn(tz, new Date(ms));
      if (key === todayKey) todayRows.push(r);
      if (last7Set.has(key)) last7Rows.push(r);
      if (key.startsWith(monthPrefix) && key <= todayKey) monthRows.push(r);
      const list = byDay.get(key);
      if (list) list.push(r);
    }

    const days: DayUsage[] = dayKeys.map((date) => {
      const b = aggregateRuns(byDay.get(date) ?? []);
      return {
        date,
        runs: b.runs,
        duration_ms: b.duration_ms,
        tokens: b.tokens,
        usage_status: b.usage_status,
      };
    });

    return {
      bot_id: botId,
      tz,
      today: aggregateRuns(todayRows),
      last_7_days: aggregateRuns(last7Rows),
      this_month: aggregateRuns(monthRows),
      days,
    };
  }

  /** This month's usage per visible agent, ordered most tokens first. */
  usageByAgent(agents: readonly { id: string; name: string }[], includeBrief = true): VaultUsageReport {
    const tz = validTimeZone(this.tz());
    const now = this.now();
    const todayParts = partsIn(tz, now);
    const todayKey = `${todayParts.y}-${pad2(todayParts.m)}-${pad2(todayParts.d)}`;
    const month = `${todayParts.y}-${pad2(todayParts.m)}`;
    const monthPrefix = `${month}-`;

    const bufferIso = new Date(now.getTime() - 35 * DAY_MS).toISOString();
    const rows = this.db.prepare(
      `SELECT * FROM vault_runs
       WHERE COALESCE(completed_at, started_at, requested_at) >= ? ${includeBrief ? "" : "AND origin != 'brief'"}`,
    ).all(bufferIso) as RunDbRow[];

    const allowed = new Set(agents.map((a) => a.id));
    const byBot = new Map<string, RunDbRow[]>(agents.map((a) => [a.id, []]));
    const allMonthRows: RunDbRow[] = [];

    for (const r of rows) {
      if (!allowed.has(r.bot_id)) continue;
      const ts = r.completed_at ?? r.started_at ?? r.requested_at;
      if (!ts) continue;
      const ms = Date.parse(ts);
      if (!Number.isFinite(ms)) continue;
      const key = dateKeyIn(tz, new Date(ms));
      if (!key.startsWith(monthPrefix) || key > todayKey) continue;
      byBot.get(r.bot_id)!.push(r);
      allMonthRows.push(r);
    }

    const agentRows: AgentUsageRow[] = agents.map((a) => {
      const b = aggregateRuns(byBot.get(a.id) ?? []);
      return {
        bot_id: a.id,
        name: a.name,
        runs: b.runs,
        duration_ms: b.duration_ms,
        tokens: b.tokens,
        usage_status: b.usage_status,
      };
    });

    agentRows.sort((a, b) => {
      const ta = a.runs > 0 && a.tokens !== null ? a.tokens : -1;
      const tb = b.runs > 0 && b.tokens !== null ? b.tokens : -1;
      if (tb !== ta) return tb - ta;
      if (b.runs !== a.runs) return b.runs - a.runs;
      if (b.duration_ms !== a.duration_ms) return b.duration_ms - a.duration_ms;
      return a.name.localeCompare(b.name);
    });

    return {
      tz,
      month,
      total: aggregateRuns(allMonthRows),
      agents: agentRows,
    };
  }
}
