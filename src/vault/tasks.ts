/**
 * Open tasks across the vault's Markdown and Org pages.
 *
 * Parses each eligible page with `parsePage` + `pageTasks`, caches open tasks per path by
 * `(mtime, size)`, drops removed or skipped entries, and returns tasks ordered by date,
 * then `NEXT`, then the rest.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { pageTasks, readRegularFile, type Task } from "./apps.ts";
import { parseMarkdown } from "./markdown.ts";
import { isOrgPath, orgKeywords, parseOrg } from "./org.ts";
import { partsIn, validTimeZone } from "./schedules.ts";
import { MAX_FILE_BYTES } from "./vault.ts";

const PATH_COLLATOR = new Intl.Collator();
const ORG_POTENTIAL_TASK = /\[[ -]\]|^[ \t]*#\+(?:TODO|SEQ_TODO|TYP_TODO):|^\s*\*+\s+(?:TODO|NEXT|WAITING|HOLD|STARTED|SOMEDAY)\b/mi;

export const MAX_TASKS = 500;
export const MAX_TASK_FILES = 2000;
export const NEXT_ACTIONS_LIMIT = 6;
export const NEXT_ACTIONS_DAYS = 14;

type IndexedTask = Task & {
  /** Version parsed by this index. Shared by tasks on the same page. */
  source_hash?: string;
  /** Includes completed items and titles that fall outside the response window. */
  duplicate_title?: true;
  open_keywords?: string[];
};

export type TaskView = IndexedTask & {
  /** The agent that looks after the task's page. */
  bot_id: string;
  bot: string;
  /** The date that matters: the deadline, else the scheduled date, as YYYY-MM-DD. */
  date?: string;
};

/** Contract #20. The file window and the row window are independent. */
export type TaskList = { tasks: TaskView[]; total: number; truncated: boolean; task_file_limit?: number };

export type PageFile = { path: string; mtime: number; size: number };
export type TaskOwner = { id: string; name: string };

export type TaskIndexOptions = {
  root: string;
  listFiles: () => PageFile[];
  skip: (path: string) => boolean;
  ownerOf: (path: string) => TaskOwner;
  ownerVersion?: () => number;
  parse?: (root: string, path: string) => Task[];
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The first ten characters of `deadline`, or `scheduled` when there is no deadline, if YYYY-MM-DD. */
export function taskDate(task: Pick<Task, "deadline" | "scheduled">): string | undefined {
  const raw = task.deadline || task.scheduled;
  if (!raw) return undefined;
  const head = raw.slice(0, 10);
  return ISO_DATE.test(head) ? head : undefined;
}

function rank(t: TaskView): number {
  if (t.date) return 0;
  if (t.todo === "NEXT") return 1;
  return 2;
}

export function compareTasks(a: TaskView, b: TaskView): number {
  const dr = rank(a) - rank(b);
  if (dr) return dr;
  if (a.date && b.date && a.date !== b.date) return a.date < b.date ? -1 : 1;
  const dp = PATH_COLLATOR.compare(a.path, b.path);
  if (dp) return dp;
  return a.line - b.line;
}

/** Calendar YYYY-MM-DD that is `days` after `now` in the vault's IANA time zone. */
export function dateAfterDays(now: Date, tz: string | undefined, days: number): string {
  const p = partsIn(validTimeZone(tz), now);
  const d = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Up to six tasks from an ordered list: dated within 14 days (including overdue), then NEXT. */
export function nextActions(ordered: TaskView[], now: Date, tz?: string): TaskView[] {
  const cutoff = dateAfterDays(now, tz, NEXT_ACTIONS_DAYS);
  const out: TaskView[] = [];
  for (const t of ordered) {
    if (t.date ? t.date <= cutoff : t.todo === "NEXT") {
      out.push(t);
      if (out.length >= NEXT_ACTIONS_LIMIT) break;
    }
  }
  return out;
}

type CacheEntry = { mtime: number; size: number; tasks: IndexedTask[] };

function defaultParseOpenTasks(root: string, path: string): IndexedTask[] {
  const bytes = readRegularFile(join(root, path), MAX_FILE_BYTES);
  const org = isOrgPath(path);
  if (!org) {
    // Markdown open tasks strictly require literal "[ ]" (markdown.ts).
    if (!bytes.includes("[ ]")) return [];
    const text = bytes.toString("utf8");
    const doc = parseMarkdown(text);
    const rows = pageTasks(path, doc.blocks);
    if (!rows.some((r) => !r.done)) return [];
    const hash = createHash("sha256").update(bytes).digest("hex");
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.title, (counts.get(row.title) ?? 0) + 1);
    return rows.filter((r) => !r.done).map((row) => ({
      ...row,
      source_hash: hash,
      ...(counts.get(row.title)! > 1 ? { duplicate_title: true as const } : {}),
    }));
  }
  const text = bytes.toString("utf8");
  if (!ORG_POTENTIAL_TASK.test(text)) return [];
  const doc = parseOrg(text);
  const rows = pageTasks(path, doc.blocks);
  if (!rows.some((r) => !r.done)) return [];
  const hash = createHash("sha256").update(bytes).digest("hex");
  const openKeywords = /^[ \t]*#\+(?:TODO|SEQ_TODO|TYP_TODO):/mi.test(text)
    ? orgKeywords(text.split(/\r\n?|\n/)).open.filter((w) => w.length <= 64).slice(0, 64)
    : undefined;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.title, (counts.get(row.title) ?? 0) + 1);
  return rows.filter((r) => !r.done).map((row) => ({
    ...row,
    source_hash: hash,
    ...(row.todo && openKeywords ? { open_keywords: openKeywords } : {}),
    ...(counts.get(row.title)! > 1 ? { duplicate_title: true as const } : {}),
  }));
}

export class TaskIndex {
  private readonly root: string;
  private readonly listFiles: () => PageFile[];
  private readonly skip: (path: string) => boolean;
  private readonly ownerOf: (path: string) => TaskOwner;
  private readonly ownerVersion?: () => number;
  private readonly parse: (root: string, path: string) => IndexedTask[];
  private readonly cache = new Map<string, CacheEntry>();
  private lastSnapshot?: {
    ownerVer: number;
    filesTruncated: boolean;
    fileCount: number;
    tasks: TaskView[];
  };

  constructor(opts: TaskIndexOptions) {
    this.root = opts.root;
    this.listFiles = opts.listFiles;
    this.skip = opts.skip;
    this.ownerOf = opts.ownerOf;
    this.ownerVersion = opts.ownerVersion;
    this.parse = opts.parse ?? defaultParseOpenTasks;
  }

  openWithMeta(): { tasks: TaskView[]; filesTruncated: boolean } {
    const eligible = this.listFiles()
      .filter((f) => !this.skip(f.path))
      .sort((a, b) => b.mtime - a.mtime || PATH_COLLATOR.compare(a.path, b.path));
    const filesTruncated = eligible.length > MAX_TASK_FILES;
    const candidates = filesTruncated ? eligible.slice(0, MAX_TASK_FILES) : eligible;

    const seen = new Set<string>();
    let anyChanged = false;
    for (const f of candidates) {
      seen.add(f.path);
      const entry = this.cache.get(f.path);
      if (!entry || entry.mtime !== f.mtime || entry.size !== f.size) {
        anyChanged = true;
        try {
          const parsed = this.parse(this.root, f.path).filter((t) => !t.done);
          this.cache.set(f.path, { mtime: f.mtime, size: f.size, tasks: parsed });
        } catch {
          this.cache.delete(f.path);
        }
      }
    }
    for (const k of this.cache.keys()) {
      if (!seen.has(k)) {
        this.cache.delete(k);
        anyChanged = true;
      }
    }
    const ownerVer = this.ownerVersion ? this.ownerVersion() : -1;
    if (
      !anyChanged
      && this.lastSnapshot
      && this.ownerVersion !== undefined
      && this.lastSnapshot.ownerVer === ownerVer
      && this.lastSnapshot.filesTruncated === filesTruncated
      && this.lastSnapshot.fileCount === candidates.length
    ) {
      return { tasks: this.lastSnapshot.tasks, filesTruncated };
    }
    const out: TaskView[] = [];
    for (const f of candidates) {
      const entry = this.cache.get(f.path);
      if (!entry || !entry.tasks.length) continue;
      const owner = this.ownerOf(f.path);
      for (const t of entry.tasks) {
        const date = taskDate(t);
        out.push({ ...t, bot_id: owner.id, bot: owner.name, ...(date ? { date } : {}) });
      }
    }
    out.sort(compareTasks);
    if (this.ownerVersion !== undefined) {
      this.lastSnapshot = { ownerVer, filesTruncated, fileCount: candidates.length, tasks: out };
    }
    return { tasks: out, filesTruncated };
  }

  invalidate(path: string): void {
    this.cache.delete(path);
    this.lastSnapshot = undefined;
  }

  open(): TaskView[] {
    return this.openWithMeta().tasks;
  }
}
