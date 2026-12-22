/**
 * Rooms reading trial (SPEC §6): pure helpers for version comparison, change passages,
 * edit-conflict review and the words the reading surfaces use. No DOM and no network here, so
 * the rules can be tested directly.
 */

export type LineRow = { kind: "ctx" | "add" | "del"; text: string; before?: number; after?: number };

/** Longest-common-subsequence line diff from `before` to `after`. `null` when too large to compare. */
export function lineDiff(before: string, after: string, limit = 400_000): LineRow[] | null {
  const a = splitLines(before);
  const b = splitLines(after);
  // Trim the shared head and tail so long notes with one changed sentence stay cheap.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ai = a.slice(head, a.length - tail);
  const bi = b.slice(head, b.length - tail);
  const n = ai.length;
  const m = bi.length;
  if (n * m > limit) return null;
  const w = m + 1;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = ai[i] === bi[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const rows: LineRow[] = [];
  for (let k = 0; k < head; k++) rows.push({ kind: "ctx", text: a[k]!, before: k + 1, after: k + 1 });
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ai[i] === bi[j]) {
      rows.push({ kind: "ctx", text: ai[i]!, before: head + i + 1, after: head + j + 1 });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) {
      rows.push({ kind: "del", text: ai[i]!, before: head + i + 1 });
      i++;
    } else {
      rows.push({ kind: "add", text: bi[j]!, after: head + j + 1 });
      j++;
    }
  }
  while (i < n) { rows.push({ kind: "del", text: ai[i]!, before: head + i + 1 }); i++; }
  while (j < m) { rows.push({ kind: "add", text: bi[j]!, after: head + j + 1 }); j++; }
  for (let k = 0; k < tail; k++) {
    rows.push({ kind: "ctx", text: a[a.length - tail + k]!, before: a.length - tail + k + 1, after: b.length - tail + k + 1 });
  }
  return rows;
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** One changed passage: the removed and added lines with enough surrounding lines to read a deletion. */
export type ChangePassage = {
  /** Lines shown before the change, unchanged in both versions. */
  lead: string[];
  removed: string[];
  added: string[];
  trail: string[];
  /** 1-based line range in the newer text; an empty range points at the line after a deletion. */
  afterLines: [number, number];
  /** Context beside a deletion can be used for navigation, never as an automatic comment target. */
  hasNewText: boolean;
  beforeLines: [number, number];
};

/** Shared whole words can make a one-line replacement easy to miss. Keep
 * whitespace exactly as written. Return the smallest different run of tokens
 * on each side. When the line is entirely new the passage style is enough. */
export function changedWords(before: string, after: string): [string, string, string][] | undefined {
  if (!before || !after || before === after || before.length + after.length > 16_384) return;
  const left = before.match(/\s+|\S+/gu)!;
  const right = after.match(/\s+|\S+/gu)!;
  const limit = Math.min(left.length, right.length);
  let first = 0;
  while (first < limit && left[first] === right[first]) first++;
  let tail = 0;
  while (tail < limit - first && left.at(-1 - tail) === right.at(-1 - tail)) tail++;
  if (!first && !tail) return;
  return [left, right].map((tokens) => {
    const end = tokens.length - tail;
    return [tokens.slice(0, first).join(""), tokens.slice(first, end).join(""), tokens.slice(end).join("")];
  });
}

/** Group a diff into passages. Changes separated by `context` or fewer unchanged lines read as one. */
export function changePassages(rows: LineRow[], context = 2): ChangePassage[] {
  const groups: [number, number][] = [];
  let k = 0;
  while (k < rows.length) {
    if (rows[k]!.kind === "ctx") { k++; continue; }
    const start = k;
    while (k < rows.length && rows[k]!.kind !== "ctx") k++;
    const last = groups[groups.length - 1];
    if (last && start - last[1] <= context) last[1] = k;
    else groups.push([start, k]);
  }
  return groups.map(([start, end]) => {
    const group = rows.slice(start, end);
    // Unchanged lines inside a merged passage belong to both sides.
    const removed = group.filter((r) => r.kind !== "add").map((r) => r.text);
    const added = group.filter((r) => r.kind !== "del").map((r) => r.text);
    const firstAfter = group.find((r) => r.after !== undefined)?.after
      ?? nextLine(rows, end, "after") ?? previousLine(rows, start, "after") ?? 1;
    const lastAfter = [...group].reverse().find((r) => r.after !== undefined)?.after ?? firstAfter;
    const firstBefore = group.find((r) => r.before !== undefined)?.before
      ?? nextLine(rows, end, "before") ?? previousLine(rows, start, "before") ?? 1;
    const lastBefore = [...group].reverse().find((r) => r.before !== undefined)?.before ?? firstBefore;
    return {
      lead: contextBefore(rows, start, context),
      removed,
      added,
      trail: contextAfter(rows, end, context),
      afterLines: [firstAfter, lastAfter] as [number, number],
      hasNewText: group.some((r) => r.kind === "add" && r.text.trim().length > 0),
      beforeLines: [firstBefore, lastBefore] as [number, number],
    };
  });
}

function contextBefore(rows: LineRow[], start: number, n: number): string[] {
  const got: string[] = [];
  for (let i = start - 1; i >= 0 && got.length < n; i--) {
    if (rows[i]!.kind !== "ctx") break;
    if (rows[i]!.text.trim()) got.unshift(rows[i]!.text);
  }
  return got;
}

function contextAfter(rows: LineRow[], end: number, n: number): string[] {
  const got: string[] = [];
  for (let i = end; i < rows.length && got.length < n; i++) {
    if (rows[i]!.kind !== "ctx") break;
    if (rows[i]!.text.trim()) got.push(rows[i]!.text);
  }
  return got;
}

function nextLine(rows: LineRow[], from: number, side: "before" | "after"): number | undefined {
  for (let i = from; i < rows.length; i++) if (rows[i]![side] !== undefined) return rows[i]![side];
  return undefined;
}

function previousLine(rows: LineRow[], from: number, side: "before" | "after"): number | undefined {
  for (let i = from - 1; i >= 0; i--) if (rows[i]![side] !== undefined) return rows[i]![side];
  return undefined;
}

/** SHA-256 of the text's UTF-8 bytes as lowercase hex: the same hash the vault keeps for a file. */
export async function textHash(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type RetainedVersion = { n: number; author: string; author_name: string; at: string; current: boolean };

/**
 * Find the kept version whose text has `hash`, newest first, reading at most `limit` versions.
 * Returns `undefined` when the history no longer holds it: callers fall back to History.
 */
export async function findRetained<V extends RetainedVersion>(
  versions: readonly V[],
  hash: string,
  read: (n: number) => Promise<string | undefined>,
  limit = 25,
): Promise<{ version: V; text: string } | undefined> {
  const want = hash.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(want)) return undefined;
  let tried = 0;
  for (const version of versions) {
    if (tried++ >= limit) break;
    const text = await read(version.n);
    if (text === undefined) continue;
    if (await textHash(text) === want) return { version, text };
  }
  return undefined;
}

/** The watcher matches recent agent activity or a running app to a file path
 * (VaultApp.attribute). History keeps that hint, even for independent disk edits.
 * Only explicit user tags identify a writer. The external marker names nobody. */
export function inferredWriter(tag: string): boolean {
  return !!tag && tag !== "external" && tag !== "human" && !tag.startsWith("user:");
}

export function versionAuthor(v: { author: string; author_name: string } | undefined): string {
  if (!v || !v.author) return "Author not recorded";
  if (v.author === "external") return "Changed outside Peers";
  if (inferredWriter(v.author)) return "Author unverified";
  if (v.author_name === "you") return "You";
  return v.author_name || "Author not recorded";
}

/** Short clock time for today, otherwise day and time, in the reader's locale. */
export function versionTime(at: string | undefined, now = new Date()): string {
  if (!at) return "Time not recorded";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "Time not recorded";
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (sameDay) return time;
  const day = d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
  return `${day}, ${time}`;
}

/** "Lines 4–6" or "Line 4", the range a passage covers in the newer text. */
export function lineRangeLabel([a, b]: [number, number]): string {
  return a === b ? `Line ${a}` : `Lines ${a}–${b}`;
}

/** The comment sheet's audience line: drafts are private; sent comments are readable by everyone who can open the file. */
export function commentAudience(viewers: number, agent: string): string {
  return viewers > 1
    ? "Drafts are private to you. Everyone who can open this file can read a sent comment."
    : `Drafts are private to you. A sent comment goes to ${agent}.`;
}

export type ConflictSide = { mine: string[]; theirs: string[] };

/** The lines where the local draft and the vault version differ, both kept in full. Never merged. */
export function conflictPassages(mine: string, theirs: string, context = 1): (ChangePassage & ConflictSide)[] | null {
  const rows = lineDiff(theirs, mine);
  if (!rows) return null;
  return changePassages(rows, context).map((p) => ({ ...p, mine: p.added, theirs: p.removed }));
}

/** Whether a level switch stays inside one project (replace history) or leaves it (push). */
export function isInProjectSwitch(fromBot: string | undefined, toBot: string | undefined): boolean {
  return Boolean(fromBot && toBot && fromBot === toBot);
}

/** In-memory local drafts kept after a save conflict; never written to storage. */
const keptDrafts = new Map<string, { text: string; baseHash: string | null; at: number }>();

export function keepDraft(path: string, text: string, baseHash: string | null, now = Date.now()): void {
  keptDrafts.set(path, { text, baseHash, at: now });
}

export function keptDraft(path: string): { text: string; baseHash: string | null; at: number } | undefined {
  return keptDrafts.get(path);
}

export function dropDraft(path: string): void {
  keptDrafts.delete(path);
}

export function clearReadingDrafts(): void { keptDrafts.clear(); }
export function hasReadingDrafts(): boolean { return keptDrafts.size > 0; }
