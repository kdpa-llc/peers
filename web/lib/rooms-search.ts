/**
 * Pure rules behind the Rooms search trial (SPEC §1 Search):
 * - rank an exact title before a title prefix, then other title and path matches; body hits after
 * - one result per path, whichever list it arrived in
 * - duplicate titles get the shortest folder suffix that tells them apart
 * - a command whose name is exactly the query sits above the hits
 * - a result opened from search remembers its list, so the page can offer Next and Results
 * - a path that changed since the search resolves before anything opens; a file of the same
 *   name elsewhere is offered as that, never called "moved", because a name alone proves nothing
 * - open tasks are their own hits, one per task (path, line and text), never merged by path
 * - Browser Back from an opened result reopens the list it came from, once
 *
 * Nothing here is persisted: queries and paths live in this tab's memory only. The browser
 * history holds an opaque key at most, which means nothing after a reload or sign-out.
 */
import { stripPageExt } from "./agents.ts";
import { taskFileScope, taskRef, type TaskWindow } from "./tasks.ts";

export type SearchFile = { path: string; name: string; kind?: string };

/** 0 exact title · 1 title prefix · 2 a title word starts with it · 3 inside the title · 4 a folder word · 5 letters in order. */
export type NameTier = 0 | 1 | 2 | 3 | 4 | 5;
export const BEST_MATCH_TIER: NameTier = 1;
/** Folder and letter-order matches are listed after body hits: they are weaker than words in the text. */
export const WEAK_TIER: NameTier = 4;

export type RankedFile<F extends SearchFile = SearchFile> = {
  file: F;
  title: string;
  folder: string;
  tier: NameTier;
};

/** Case- and accent-insensitive comparison form, with runs of whitespace collapsed. */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

const APP_INDEX = /^index\.(html?|openui)$/i;

/** The name a person knows a file by: an app's folder, otherwise the file name without its note extension. */
export function titleOf(file: SearchFile): string {
  const parts = file.path.split("/");
  if (file.kind === "app" && parts.length > 1 && APP_INDEX.test(parts.at(-1)!)) return parts.at(-2)!;
  return stripPageExt(file.name) || file.name;
}

/** The folder the file lives in, exactly as in the vault; "" for the vault's top level. */
export function folderOf(file: SearchFile): string {
  const parts = file.path.split("/");
  const isAppIndex = file.kind === "app" && parts.length > 1 && APP_INDEX.test(parts.at(-1)!);
  return (isAppIndex ? parts.slice(0, -2) : parts.slice(0, -1)).join("/");
}

/** How well a title (and its folder) answers a query, or null when it does not. */
export function nameTier(title: string, folder: string, query: string): NameTier | null {
  const q = fold(query);
  if (!q) return null;
  const t = fold(title);
  if (t === q) return 0;
  if (t.startsWith(q)) return 1;
  if (t.split(/[^\p{L}\p{N}]+/u).some((word, i) => i > 0 && word.startsWith(q)) || t.includes(" " + q)) return 2;
  if (t.includes(q)) return 3;
  // A folder counts only where one of its words starts with the query ("relaunch" is not "launch"),
  // or when the query itself names a path.
  const where = fold(folder ? `${folder}/${title}` : title);
  if (q.includes("/") ? where.includes(q) : fold(folder).split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(q))) return 4;
  if (q.length >= 3 && !q.includes(" ")) {
    let i = 0;
    for (const ch of t) if (ch === q[i]) i++;
    if (i === q.length) return 5;
  }
  return null;
}

/**
 * Rank files by name. Ties keep a stable, explainable order: more recently opened first,
 * then the shorter title, then the path. Each path appears once.
 */
export function rankFiles<F extends SearchFile>(
  files: readonly F[],
  query: string,
  opts: { recent?: readonly string[]; limit?: number } = {},
): RankedFile<F>[] {
  const recent = new Map((opts.recent ?? []).map((p, i) => [p, i]));
  const seen = new Set<string>();
  const out: RankedFile<F>[] = [];
  for (const file of files) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    const title = titleOf(file);
    const folder = folderOf(file);
    const tier = nameTier(title, folder, query);
    if (tier !== null) out.push({ file, title, folder, tier });
  }
  out.sort((a, b) =>
    a.tier - b.tier
    || (recent.get(a.file.path) ?? Infinity) - (recent.get(b.file.path) ?? Infinity)
    || a.title.length - b.title.length
    || a.file.path.localeCompare(b.file.path));
  return out.slice(0, opts.limit ?? 8);
}

/** Body hits that add a new path: one per path, and never a path already listed by name. */
export function bodyOnly<R extends { path: string }>(rows: readonly R[], named: Iterable<string>): R[] {
  const seen = new Set(named);
  const out: R[] = [];
  for (const row of rows) {
    if (seen.has(row.path)) continue;
    seen.add(row.path);
    out.push(row);
  }
  return out;
}

/**
 * For each row, the folder suffix that tells a repeated title apart ("" when the title is unique
 * in the list). Uses as few trailing folder names as needed; the top level reads "Vault".
 */
export function disambiguators(rows: readonly { title: string; folder: string }[]): string[] {
  const byTitle = new Map<string, number[]>();
  rows.forEach((row, i) => {
    const key = fold(row.title);
    byTitle.set(key, [...(byTitle.get(key) ?? []), i]);
  });
  const out = rows.map(() => "");
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    const parts = group.map((i) => (rows[i]!.folder ? rows[i]!.folder.split("/") : []));
    const longest = Math.max(...parts.map((p) => p.length));
    for (let take = 1; take <= Math.max(1, longest); take++) {
      const labels = parts.map((p) => (p.length ? p.slice(-take).join("/") : "Vault"));
      if (new Set(labels.map(fold)).size === labels.length || take >= longest) {
        group.forEach((rowIndex, j) => { out[rowIndex] = labels[j]!; });
        break;
      }
    }
  }
  return out;
}

/** The command whose name is exactly the query, so it can sit above the hits. */
export function exactCommand<C extends { label: string }>(commands: readonly C[], query: string): C | undefined {
  const q = fold(query);
  if (!q) return undefined;
  return commands.find((c) => fold(c.label) === q);
}

/** Readable folder for a result's second line: the real path, or "Vault" at the top level. */
export function folderLabel(folder: string): string {
  return folder || "Vault";
}

/**
 * An excerpt as words: Markdown emphasis, code ticks, quote and list markers removed, so a row
 * never shows "**Sam:**" or "> ". The stored text is untouched.
 */
export function plainExcerpt(text: string): string {
  return text
    .replace(/^\s*(?:>\s*)+/, "")
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX-]\]\s+)?/, "")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?!\w)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Notes are pages and text; everything else that opens is a file. */
export function isNoteKind(kind: string | undefined): boolean {
  return kind === "page" || kind === "text" || kind === undefined;
}

// ------------------------------------------------------------------ paths that changed after the search

export type PathCheck =
  | { state: "present" }
  | { state: "elsewhere"; path: string }
  | { state: "missing" };

/**
 * Is a result's path still in the tree? A single file elsewhere with the same name is reported
 * as exactly that ("elsewhere"): it may be the same file moved, or a different file that shares
 * the name, and the tree cannot tell which. Several, or none, leave it missing.
 */
export function checkPath(path: string, files: readonly SearchFile[]): PathCheck {
  if (files.some((f) => f.path === path)) return { state: "present" };
  const name = path.split("/").pop() ?? path;
  const same = files.filter((f) => f.name === name);
  return same.length === 1 ? { state: "elsewhere", path: same[0]!.path } : { state: "missing" };
}

// ------------------------------------------------------------------ the list a result was opened from

/** `id` tells entries apart when one file holds several (tasks); otherwise the path does. */
export type TrailEntry = { key: string; path: string; line?: number; title: string; id?: string; taskVersion?: SearchTaskVersion };

const entryId = (e: TrailEntry): string => e.id ?? e.path;

export type SearchTrail = {
  query: string;
  hidden: boolean;
  entries: TrailEntry[];
  index: number;
  /** The filter and the recent-pages order the list was ranked with, so Results shows it again as it was. */
  filter?: string;
  recent?: readonly string[];
};

let trail: SearchTrail | null = null;
const listeners = new Set<() => void>();

/** Remember the results a file was opened from. Entries keep display order and one per identity. */
export function startTrail(
  query: string, hidden: boolean, entries: readonly TrailEntry[], key: string,
  extra: { filter?: string; recent?: readonly string[] } = {},
): SearchTrail | null {
  const unique: TrailEntry[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(entryId(e))) continue;
    seen.add(entryId(e));
    unique.push(e);
  }
  const index = unique.findIndex((e) => e.key === key);
  trail = index >= 0 && query.trim() ? { query: query.trim(), hidden, entries: unique, index, ...extra } : null;
  for (const fn of listeners) fn();
  return trail;
}

export function currentTrail(): SearchTrail | null {
  return trail;
}

export function clearTrail(): void {
  if (!trail) return;
  trail = null;
  for (const fn of listeners) fn();
}

/** Move to another entry of the remembered list (the page then shows that result). */
export function moveTrail(index: number): TrailEntry | null {
  if (!trail || index < 0 || index >= trail.entries.length) return null;
  trail = { ...trail, index };
  for (const fn of listeners) fn();
  return trail.entries[index]!;
}

/** Replace one entry's path after it was resolved to where it moved. */
export function retargetTrail(index: number, path: string): void {
  if (!trail || !trail.entries[index]) return;
  const entries = trail.entries.slice();
  entries[index] = { ...entries[index]!, path, line: undefined };
  trail = { ...trail, entries };
  for (const fn of listeners) fn();
}

export function onTrail(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** "2 of 6" and the next title, or null on the last entry. */
export function trailPosition(t: SearchTrail): { label: string; next: TrailEntry | null; previous: TrailEntry | null } {
  return {
    label: `${t.index + 1} of ${t.entries.length}`,
    next: t.entries[t.index + 1] ?? null,
    previous: t.index > 0 ? t.entries[t.index - 1]! : null,
  };
}

// ------------------------------------------------------------------ keeping a row still

/**
 * The scroll change that keeps an anchored row where it was after the list re-renders:
 * add it to the list's scrollTop. Zero when the row is gone.
 */
export function anchorShift(before: number | null, after: number | null): number {
  if (before === null || after === null) return 0;
  return after - before;
}

// ------------------------------------------------------------------ open tasks as hits

export type SearchTaskVersion = { source_hash?: string; duplicate_title?: true };
export type SearchTask = SearchTaskVersion & {
  path: string;
  line: number;
  title: string;
  todo?: string;
  level?: number;
  tags?: string[];
  bot?: string;
  properties?: Record<string, string>;
  /** Display context only for an unchecked Org checkbox under a closed heading (contract #23). */
  closed_heading?: string;
};

/** One identity per task: the file, its line and its text, as on the Tasks screen. */
export function taskId(task: { path: string; line: number; title: string }): string {
  return JSON.stringify([task.path, task.line, task.title]);
}

/**
 * Open tasks that answer a query, best first: an exact valid TID reference first, then the task
 * text by name tier (with TID prefixes before title infixes), then a keyword, tag, TID substring
 * or the file's name. Every task stays its own row; two tasks in one file (or sharing a TID) are
 * two hits.
 */
export function rankTasks<T extends SearchTask>(tasks: readonly T[], query: string, limit = 6): T[] {
  const q = fold(query);
  if (!q) return [];
  const seen = new Set<string>();
  const scored: { task: T; score: number; i: number }[] = [];
  tasks.forEach((task, i) => {
    const id = taskId(task);
    if (seen.has(id)) return;
    seen.add(id);
    const ref = taskRef(task);
    const foldedRef = ref ? fold(ref) : "";
    const tier = nameTier(task.title, "", query);
    let score: number | null = null;
    if (foldedRef && foldedRef === q) score = 0;
    else if (tier === 0 || tier === 1 || tier === 2) score = tier + 1;
    else if (foldedRef && foldedRef.startsWith(q)) score = 4;
    else if (tier === 3) score = 5;
    if (score === null) {
      const extra = fold([
        ref ?? "",
        task.todo ?? "",
        ...(task.tags ?? []),
        titleOf({ path: task.path, name: task.path.split("/").pop() ?? task.path }),
      ].join(" "));
      const words = q.split(" ");
      if (words.every((w) => extra.includes(w) || fold(task.title).includes(w))) score = 6;
    }
    if (score !== null) scored.push({ task, score, i });
  });
  scored.sort((a, b) => a.score - b.score || a.i - b.i);
  return scored.slice(0, limit).map((s) => s.task);
}

/**
 * Where a task stands now, from the latest open-task list: still at its line, at another line
 * of the same file (only when exactly one open task there has the same text), or no longer open
 * here. Null tasks mean the list is unknown, which is not evidence either way.
 */
export function relocateTask(
  task: SearchTask,
  latest: readonly SearchTask[] | null,
): { state: "same" } | { state: "line"; line: number } | { state: "gone" } | { state: "unknown" } {
  if (!latest) return { state: "unknown" };
  const exact = latest.find(t => taskId(t) === taskId(task));
  if (exact) {
    if ((task.duplicate_title || exact.duplicate_title) && task.source_hash !== exact.source_hash) return { state: "gone" };
    return { state: "same" };
  }
  const same = latest.filter((t) => t.path === task.path && t.title === task.title);
  return same.length === 1 && !task.duplicate_title && !same[0]!.duplicate_title
    ? { state: "line", line: same[0]!.line } : { state: "gone" };
}

/** The honest scope line under task hits, or "" when every open task was searched. */
export function taskScope(list: TaskWindow | null, error: string | null): string {
  if (error && !list) return "Tasks did not load, so tasks were not searched.";
  if (!list) return "Loading tasks…";
  if (list.truncated) {
    const scope = taskFileScope(list);
    const range = list.total > list.tasks.length
      ? `Searched the first ${list.tasks.length} of ${list.total} open tasks.`
      : list.tasks.length ? `Searched ${list.tasks.length} open ${list.tasks.length === 1 ? "task" : "tasks"}.` : "";
    return [range, scope].filter(Boolean).join(" ");
  }
  return "";
}

// ------------------------------------------------------------------ Browser Back to the result list

export type SearchSnapshot = {
  query: string;
  hidden: boolean;
  filter: string;
  focusKey: string;
  /** The focused row's distance from the top of the list, so it returns to the same place. */
  offset: number | null;
  /** The recent-pages order the list was ranked with: opening a result makes it recent, which must not reorder the list. */
  recent?: readonly string[];
};

const snapshots = new Map<string, SearchSnapshot>();
let snapSeq = 0;
const SNAP_LIMIT = 24;

/** Keep a list in memory and return the opaque key the history entry carries. */
export function rememberSearch(snap: SearchSnapshot): string {
  const key = `rs${Date.now().toString(36)}.${++snapSeq}`;
  snapshots.set(key, snap);
  while (snapshots.size > SNAP_LIMIT) snapshots.delete(snapshots.keys().next().value!);
  return key;
}

/** The list for a key, once: a second Back through the same entry goes on back. */
export function takeSearch(key: unknown): SearchSnapshot | null {
  if (typeof key !== "string") return null;
  const snap = snapshots.get(key) ?? null;
  snapshots.delete(key);
  return snap;
}

/** Drop every remembered list (sign-out, or a person leaving the trial). */
export function forgetSearches(): void {
  snapshots.clear();
}

// ------------------------------------------------------------------ where the trail sits

export type Box = { left: number; top: number; right: number; bottom: number };

/**
 * The trail sits inside the visible part of the reading pane, above its bottom edge (and the
 * on-screen keyboard), centred on that part, never wider than it. Null when there is no room.
 */
export function trailPlace(
  pane: Box | null, view: Box, layoutHeight: number, gap = 12,
): { x: number; bottom: number; maxWidth: number } | null {
  const box = pane
    ? { left: Math.max(pane.left, view.left), right: Math.min(pane.right, view.right), top: Math.max(pane.top, view.top), bottom: Math.min(pane.bottom, view.bottom) }
    : view;
  const width = box.right - box.left;
  if (width < 120 || box.bottom - box.top < 120) return null;
  return {
    x: Math.round(box.left + width / 2),
    bottom: Math.max(0, Math.round(layoutHeight - box.bottom + gap)),
    maxWidth: Math.floor(width - gap * 2),
  };
}
