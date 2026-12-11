/**
 * Direct edits to individual Markdown and Org tasks from the Tasks triage view.
 *
 * Pure source-text transforms keep file formatting intact: Org headings get `DONE` +
 * `CLOSED:` (or advance repeating timestamps), planning lines update in place preserving
 * times/repeaters/warnings, checkboxes flip `[ ]` -> `[x]`/`[X]`, and deletes guard against
 * accidentally removing Org headings that hold subheadings or substantial notes.
 */
import { pageTasks, type Task } from "./apps.ts";
import { parseMarkdown } from "./markdown.ts";
import { DEFAULT_DONE, DEFAULT_TODO, isOrgPath, parseOrg } from "./org.ts";
import { partsIn, validTimeZone } from "./schedules.ts";

export type TaskActionKind = "done" | "delete" | "postpone" | "state";

export class TaskConfirmNeededError extends Error {
  readonly status = 409;
  readonly detail: string;
  constructor(message: string, detail?: string) {
    super(message);
    this.name = "TaskConfirmNeededError";
    this.detail = detail ?? message;
  }
}

export type TaskActionInput = {
  action: TaskActionKind;
  /** 1-based line number of the task when listed. */
  line: number;
  /** Exact parsed task title used to verify identity if lines shifted. */
  title: string;
  /** Target YYYY-MM-DD date for `postpone`, or `null` to clear SCHEDULED/DEADLINE. */
  date?: string | null;
  /** Target Org TODO keyword for `state` (e.g. NEXT, TODO, WAITING, HOLD, SOMEDAY). */
  todo?: string;
  /** Allow deleting an Org heading with subheadings/notes or a checkbox with nested items. */
  force?: boolean;
};

export type TaskActionResult =
  | {
      ok: true;
      text: string;
      changed: boolean;
      repeated?: boolean;
      nextDate?: string;
    }
  | {
      ok: false;
      reason: "not_found" | "ambiguous" | "unsupported" | "needs_confirm" | "invalid";
      message: string;
      detail?: string;
    };

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PLANNING_LINE = /^\s*(?:(?:SCHEDULED|DEADLINE|CLOSED):\s*[<[][^>\]]*[>\]]\s*)+$/;
const PLANNING_TOKEN = /(SCHEDULED|DEADLINE|CLOSED):\s*([<[])([^>\]]*)([>\]])/g;
const ORG_HEADING = /^(\*+)(\s+)(.*)$/;
const ORG_DRAWER_START = /^\s*:([A-Za-z][\w-]*):\s*$/;
const ORG_DRAWER_END = /^\s*:end:\s*$/i;
const CHECKBOX_LINE = /^(\s*(?:[-+*]|\d+[.)])\s+\[)([ xX-])(\].*)$/;
const ALLOWED_STATES = new Set(["TODO", "NEXT", "WAITING", "HOLD", "STARTED", "SOMEDAY"]);

/** Parse a strict YYYY-MM-DD calendar date into UTC parts, returning undefined if invalid. */
export function parseIsoDate(raw: string): { y: number; m: number; d: number } | undefined {
  const m = ISO_DATE.exec(raw);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return undefined;
  return { y, m: mo, d };
}

/** Format a YYYY-MM-DD date with its 3-letter English weekday (e.g. `2026-12-07 Mon`). */
export function formatOrgDate(iso: string): string {
  const p = parseIsoDate(iso);
  if (!p) return iso;
  const utc = new Date(Date.UTC(p.y, p.m - 1, p.d));
  return `${iso} ${DAYS[utc.getUTCDay()]}`;
}

/** Add a repeater step (`+1w`, `++1m`, `.+3d`) once to an ISO date string. */
function stepIsoDate(iso: string, amount: number, unit: string): string {
  const p = parseIsoDate(iso);
  if (!p) return iso;
  let y = p.y;
  let m = p.m - 1;
  let d = p.d;
  if (unit === "d" || unit === "h") {
    d += unit === "h" ? Math.max(1, Math.ceil(amount / 24)) : amount;
  } else if (unit === "w") {
    d += amount * 7;
  } else if (unit === "m") {
    const targetMonth = m + amount;
    const probe = new Date(Date.UTC(y, targetMonth, 1));
    const maxDay = new Date(Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth() + 1, 0)).getUTCDate();
    y = probe.getUTCFullYear();
    m = probe.getUTCMonth();
    d = Math.min(d, maxDay);
  } else if (unit === "y") {
    y += amount;
    const maxDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    d = Math.min(d, maxDay);
  }
  const out = new Date(Date.UTC(y, m, d));
  return `${String(out.getUTCFullYear()).padStart(4, "0")}-${String(out.getUTCMonth() + 1).padStart(2, "0")}-${String(out.getUTCDate()).padStart(2, "0")}`;
}

/** Advance an Org repeating date according to `+`, `++`, or `.+` semantics relative to `todayIso`. */
export function advanceOrgRepeater(stampIso: string, repeater: string, todayIso: string): string {
  const m = /^(\+\+|\.\+|\+)(\d+)([hdwmy])$/.exec(repeater);
  if (!m) return stampIso;
  const kind = m[1]!;
  const amount = Math.max(1, Number(m[2]));
  const unit = m[3]!;
  if (kind === ".+") return stepIsoDate(todayIso, amount, unit);
  if (kind === "+") return stepIsoDate(stampIso, amount, unit);
  // `++`: step from stamped date until strictly after today.
  let next = stepIsoDate(stampIso, amount, unit);
  let guard = 0;
  while (next <= todayIso && guard < 1000) {
    next = stepIsoDate(next, amount, unit);
    guard++;
  }
  return next;
}

/** Replace the YYYY-MM-DD (and optional weekday) inside an Org timestamp body, keeping time/repeater/warning. */
function replaceOrgStampDate(body: string, newIso: string): string {
  const formatted = formatOrgDate(newIso);
  const replaced = body.replace(/^\d{4}-\d{2}-\d{2}(?:\s+[A-Za-z]{2,4})?/, formatted);
  return replaced === body ? formatted : replaced;
}

/** Format `CLOSED: [YYYY-MM-DD Day HH:MM]` in the vault's timezone. */
function formatClosedStamp(now: Date, tz?: string): string {
  const p = partsIn(validTimeZone(tz), now);
  const iso = `${String(p.y).padStart(4, "0")}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
  const hh = String(p.hh).padStart(2, "0");
  const mm = String(p.mm).padStart(2, "0");
  return `CLOSED: [${formatOrgDate(iso)} ${hh}:${mm}]`;
}

function todayIsoIn(now: Date, tz?: string): string {
  const p = partsIn(validTimeZone(tz), now);
  return `${String(p.y).padStart(4, "0")}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Read custom `#+TODO:` / `#+SEQ_TODO:` keywords at the top of an Org file. */
function orgKeywords(lines: string[]): { open: string[]; done: string[] } {
  const open = [...DEFAULT_TODO];
  const done = [...DEFAULT_DONE];
  let customDone: string[] | undefined;
  for (const line of lines) {
    if (ORG_HEADING.test(line)) break;
    const m = /^#\+(?:TODO|SEQ_TODO|TYP_TODO):\s*(.*)$/i.exec(line);
    if (!m) continue;
    const parts = m[1]!.split("|").map((part) =>
      part.trim().split(/\s+/).map((w) => w.replace(/\(.*\)$/, "")).filter(Boolean),
    );
    for (const w of parts[0] ?? []) if (!open.includes(w)) open.push(w);
    if (parts[1]?.length) {
      customDone ??= [];
      for (const w of parts[1]) {
        if (!customDone.includes(w)) customDone.push(w);
        if (!done.includes(w)) done.push(w);
      }
    }
  }
  return { open, done: customDone ? [...customDone, ...done.filter((w) => !customDone!.includes(w))] : done };
}

/** Find the target open task in `tasks`, tolerating line shifts only when the title match is unique. */
function locateTask(tasks: Task[], line: number, title: string): { task?: Task; reason?: "not_found" | "ambiguous" } {
  const open = tasks.filter((t) => !t.done);
  const exact = open.find((t) => t.line === line && t.title === title);
  if (exact) return { task: exact };
  const byTitle = open.filter((t) => t.title === title);
  if (byTitle.length === 1) return { task: byTitle[0]! };
  if (byTitle.length > 1) return { reason: "ambiguous" };
  return { reason: "not_found" };
}

/** Locate the inclusive 0-based line range `[start, end]` of an Org heading subtree, plus child/body counts. */
function orgSubtreeInfo(lines: string[], startIdx: number, level: number): {
  endIdx: number;
  childHeadings: number;
  bodyLines: number;
} {
  let endIdx = lines.length - 1;
  let childHeadings = 0;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const hm = ORG_HEADING.exec(lines[i]!);
    if (hm) {
      if (hm[1]!.length <= level) {
        endIdx = i - 1;
        break;
      }
      childHeadings++;
    }
  }
  // Count non-blank content lines excluding planning lines and drawers directly under this heading.
  let bodyLines = 0;
  let i = startIdx + 1;
  while (i <= endIdx) {
    const l = lines[i]!;
    if (PLANNING_LINE.test(l)) { i++; continue; }
    if (ORG_DRAWER_START.test(l)) {
      i++;
      while (i <= endIdx && !ORG_DRAWER_END.test(lines[i]!)) i++;
      if (i <= endIdx) i++;
      continue;
    }
    break;
  }
  for (; i <= endIdx; i++) {
    const l = lines[i]!;
    if (l.trim() && !ORG_HEADING.test(l)) bodyLines++;
  }
  return { endIdx, childHeadings, bodyLines };
}

/** Locate the inclusive 0-based line range of a checkbox list item and count any nested sub-items. */
function listItemInfo(lines: string[], startIdx: number): { endIdx: number; nestedLines: number } {
  const first = lines[startIdx] ?? "";
  const baseIndent = first.length - first.trimStart().length;
  let endIdx = startIdx;
  let nestedLines = 0;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === "") break;
    if (ORG_HEADING.test(l) || /^#+\s/.test(l)) break;
    const ind = l.length - l.trimStart().length;
    if (ind > baseIndent) {
      endIdx = i;
      nestedLines++;
      continue;
    }
    break;
  }
  return { endIdx, nestedLines };
}

/** Replace the TODO keyword on an Org heading line while preserving stars, spacing, priority, title, and tags. */
function replaceOrgHeadingKeyword(line: string, currentTodo: string, nextTodo: string): string | undefined {
  const m = ORG_HEADING.exec(line);
  if (!m) return undefined;
  const [, stars, space, rest] = m;
  if (!rest!.startsWith(currentTodo)) return undefined;
  const after = rest!.slice(currentTodo.length);
  if (after.length > 0 && !/^\s/.test(after)) return undefined;
  return `${stars}${space}${nextTodo}${after}`;
}

/** Apply one quick action to a Markdown or Org page's text, returning the updated text or a structured refusal. */
export function applyTaskAction(
  source: string,
  path: string,
  input: TaskActionInput,
  opts: { now?: Date; tz?: string } = {},
): TaskActionResult {
  const now = opts.now ?? new Date();
  const isOrg = isOrgPath(path);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = source.endsWith("\n");
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = trailingNewline ? normalized.slice(0, -1).split("\n") : normalized.split("\n");

  const doc = isOrg ? parseOrg(normalized) : parseMarkdown(normalized);
  const tasks = pageTasks(path, doc.blocks);
  const found = locateTask(tasks, input.line, input.title);
  if (!found.task) {
    return {
      ok: false,
      reason: found.reason ?? "not_found",
      message: found.reason === "ambiguous"
        ? "More than one task has that title after the page changed. Open the page to edit it."
        : "This task moved or changed. Refreshing tasks.",
    };
  }

  const task = found.task;
  const idx = task.line - 1;
  if (idx < 0 || idx >= lines.length) {
    return { ok: false, reason: "not_found", message: "This task moved or changed. Refreshing tasks." };
  }

  const isOrgHeading = isOrg && typeof task.level === "number" && typeof task.todo === "string";
  const rebuild = (nextLines: string[]): string => {
    const joined = nextLines.join(eol);
    if (!nextLines.length) return "";
    return trailingNewline ? `${joined}${eol}` : joined;
  };

  if (input.action === "done") {
    if (isOrgHeading) {
      const todayIso = todayIsoIn(now, opts.tz);
      const nextLine = idx + 1 < lines.length ? lines[idx + 1]! : "";
      const hasPlanning = idx + 1 < lines.length && PLANNING_LINE.test(nextLine);
      // Respect Org repeaters: advance repeating timestamps instead of closing the task.
      if (task.repeater && hasPlanning) {
        let nextDate: string | undefined;
        const updatedPlanning = nextLine.replace(PLANNING_TOKEN, (full, kind: string, openBr: string, body: string, closeBr: string) => {
          if (kind !== "SCHEDULED" && kind !== "DEADLINE") return full;
          const repMatch = /(?:^|\s)((?:\+\+|\.\+|\+)\d+[hdwmy])(?:\s|$)/.exec(body);
          const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(body);
          if (!repMatch || !dateMatch) return full;
          const advanced = advanceOrgRepeater(dateMatch[1]!, repMatch[1]!, todayIso);
          if (!nextDate || kind === "DEADLINE") nextDate = advanced;
          return `${kind}: ${openBr}${replaceOrgStampDate(body, advanced)}${closeBr}`;
        });
        if (nextDate) {
          const nextLines = [...lines];
          nextLines[idx + 1] = updatedPlanning;
          return { ok: true, text: rebuild(nextLines), changed: updatedPlanning !== nextLine, repeated: true, nextDate };
        }
      }

      const kw = orgKeywords(lines);
      const doneWord = kw.done[0] ?? "DONE";
      const updatedHeading = replaceOrgHeadingKeyword(lines[idx]!, task.todo!, doneWord);
      if (!updatedHeading) {
        return { ok: false, reason: "not_found", message: "Could not locate the task keyword on that line." };
      }
      const nextLines = [...lines];
      nextLines[idx] = updatedHeading;
      const closedStamp = formatClosedStamp(now, opts.tz);
      if (hasPlanning) {
        const cleaned = nextLine.replace(/\s*CLOSED:\s*[<[][^>\]]*[>\]]/g, "").trim();
        const indent = /^(\s*)/.exec(nextLine)?.[1] ?? "";
        nextLines[idx + 1] = cleaned ? `${indent}${closedStamp} ${cleaned}` : `${indent}${closedStamp}`;
      } else {
        nextLines.splice(idx + 1, 0, closedStamp);
      }
      return { ok: true, text: rebuild(nextLines), changed: true };
    }

    // Checkbox (Markdown or Org list item).
    const line = lines[idx]!;
    const cm = CHECKBOX_LINE.exec(line);
    if (!cm) {
      return { ok: false, reason: "not_found", message: "Could not locate that checkbox on the page." };
    }
    const mark = isOrg ? "X" : "x";
    const nextLines = [...lines];
    nextLines[idx] = `${cm[1]}${mark}${cm[3]}`;
    return { ok: true, text: rebuild(nextLines), changed: nextLines[idx] !== line };
  }

  if (input.action === "state") {
    if (!isOrgHeading) {
      return { ok: false, reason: "unsupported", message: "Only Org tasks have status tags like Next or Waiting." };
    }
    const nextTodo = typeof input.todo === "string" ? input.todo.trim().toUpperCase() : "";
    const kw = orgKeywords(lines);
    if (!nextTodo || (!ALLOWED_STATES.has(nextTodo) && !kw.open.includes(nextTodo))) {
      return { ok: false, reason: "invalid", message: "Choose a valid task status (TODO, NEXT, WAITING, HOLD, or SOMEDAY)." };
    }
    const updatedHeading = replaceOrgHeadingKeyword(lines[idx]!, task.todo!, nextTodo);
    if (!updatedHeading) {
      return { ok: false, reason: "not_found", message: "Could not locate the task keyword on that line." };
    }
    const nextLines = [...lines];
    nextLines[idx] = updatedHeading;
    return { ok: true, text: rebuild(nextLines), changed: nextLines[idx] !== lines[idx] };
  }

  if (input.action === "postpone") {
    if (!isOrgHeading) {
      return { ok: false, reason: "unsupported", message: "Only Org tasks support scheduled dates or deadlines." };
    }
    const targetDate = input.date === null ? null : typeof input.date === "string" ? input.date.trim() : "";
    if (targetDate !== null && !parseIsoDate(targetDate)) {
      return { ok: false, reason: "invalid", message: "Choose a valid date in YYYY-MM-DD format." };
    }
    const nextLines = [...lines];
    const hasPlanning = idx + 1 < lines.length && PLANNING_LINE.test(lines[idx + 1]!);
    if (targetDate === null) {
      if (!hasPlanning) return { ok: true, text: source, changed: false };
      const indent = /^(\s*)/.exec(lines[idx + 1]!)?.[1] ?? "";
      const kept: string[] = [];
      for (const m of lines[idx + 1]!.matchAll(PLANNING_TOKEN)) {
        if (m[1] !== "DEADLINE" && m[1] !== "SCHEDULED") kept.push(m[0]);
      }
      if (kept.length) nextLines[idx + 1] = `${indent}${kept.join(" ")}`;
      else nextLines.splice(idx + 1, 1);
      return { ok: true, text: rebuild(nextLines), changed: true };
    }

    if (hasPlanning) {
      const planLine = lines[idx + 1]!;
      const tokens = [...planLine.matchAll(PLANNING_TOKEN)];
      const hasDeadline = tokens.some((t) => t[1] === "DEADLINE");
      const hasScheduled = tokens.some((t) => t[1] === "SCHEDULED");
      if (hasDeadline || hasScheduled) {
        // Update DEADLINE when present (it governs due date), else SCHEDULED.
        const targetKind = hasDeadline ? "DEADLINE" : "SCHEDULED";
        let updated = false;
        nextLines[idx + 1] = planLine.replace(PLANNING_TOKEN, (full, kind: string, openBr: string, body: string, closeBr: string) => {
          if (kind !== targetKind || updated) return full;
          updated = true;
          return `${kind}: ${openBr}${replaceOrgStampDate(body, targetDate)}${closeBr}`;
        });
        return { ok: true, text: rebuild(nextLines), changed: nextLines[idx + 1] !== planLine, nextDate: targetDate };
      }
      // Planning line exists (e.g. only CLOSED) — append SCHEDULED.
      nextLines[idx + 1] = `${planLine.trimEnd()} SCHEDULED: <${formatOrgDate(targetDate)}>`;
      return { ok: true, text: rebuild(nextLines), changed: true, nextDate: targetDate };
    }

    nextLines.splice(idx + 1, 0, `SCHEDULED: <${formatOrgDate(targetDate)}>`);
    return { ok: true, text: rebuild(nextLines), changed: true, nextDate: targetDate };
  }

  if (input.action === "delete") {
    if (isOrgHeading) {
      const info = orgSubtreeInfo(lines, idx, task.level!);
      if (!input.force && (info.childHeadings > 0 || info.bodyLines > 2)) {
        const parts: string[] = [];
        if (info.childHeadings > 0) {
          parts.push(`${info.childHeadings} subheading${info.childHeadings === 1 ? "" : "s"}`);
        }
        if (info.bodyLines > 2) {
          parts.push(`${info.bodyLines} lines of notes`);
        }
        return {
          ok: false,
          reason: "needs_confirm",
          message: `This task includes ${parts.join(" and ")}.`,
          detail: `Deleting it will also remove ${parts.join(" and ")} under this heading.`,
        };
      }
      // Trim trailing blank lines inside the subtree while preserving one blank separator if another heading follows.
      let removeEnd = info.endIdx;
      while (removeEnd > idx && lines[removeEnd]!.trim() === "" && removeEnd + 1 < lines.length && lines[removeEnd + 1]!.trim() !== "") {
        removeEnd--;
      }
      const nextLines = [...lines.slice(0, idx), ...lines.slice(removeEnd + 1)];
      return { ok: true, text: rebuild(nextLines), changed: true };
    }

    // Checkbox deletion.
    const cm = CHECKBOX_LINE.exec(lines[idx]!);
    if (!cm) {
      return { ok: false, reason: "not_found", message: "Could not locate that checkbox on the page." };
    }
    const info = listItemInfo(lines, idx);
    if (!input.force && info.nestedLines > 0) {
      return {
        ok: false,
        reason: "needs_confirm",
        message: `This task has ${info.nestedLines} indented line${info.nestedLines === 1 ? "" : "s"} underneath it.`,
        detail: `Deleting it will also remove ${info.nestedLines} nested line${info.nestedLines === 1 ? "" : "s"}.`,
      };
    }
    const nextLines = [...lines.slice(0, idx), ...lines.slice(info.endIdx + 1)];
    return { ok: true, text: rebuild(nextLines), changed: true };
  }

  return { ok: false, reason: "invalid", message: "Unknown task action." };
}

/** Append a new open task to an Org or Markdown page while preserving line endings. */
export function appendTask(
  source: string,
  path: string,
  input: { title: string; todo?: string; date?: string },
): { ok: true; text: string } | { ok: false; message: string } {
  const title = input.title.replace(/[\r\n]+/g, " ").trim();
  if (!title) return { ok: false, message: "Task title is required." };
  if (title.length > 300) return { ok: false, message: "Task title is too long (max 300 characters)." };
  const date = input.date?.trim() || undefined;
  if (date && !parseIsoDate(date)) return { ok: false, message: "Date must be YYYY-MM-DD." };

  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const prefix = source.length === 0
    ? ""
    : source.endsWith("\n")
      ? (source.endsWith("\n\n") || source.endsWith("\r\n\r\n") ? "" : eol)
      : `${eol}${eol}`;

  if (isOrgPath(path)) {
    const rawTodo = (input.todo?.trim() || "TODO").toUpperCase();
    if (!ALLOWED_STATES.has(rawTodo)) return { ok: false, message: `Unsupported task status: ${rawTodo}` };
    const lines = [`* ${rawTodo} ${title}`];
    if (date) lines.push(`DEADLINE: <${formatOrgDate(date)}>`);
    return { ok: true, text: `${source}${prefix}${lines.join(eol)}${eol}` };
  }

  const line = date ? `- [ ] ${title} (${date})` : `- [ ] ${title}`;
  return { ok: true, text: `${source}${prefix}${line}${eol}` };
}
