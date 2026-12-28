/**
 * Direct edits to individual Markdown and Org tasks from the Tasks triage view.
 *
 * Pure source-text transforms keep file formatting intact: Org headings get `DONE` +
 * `CLOSED:` (or advance repeating timestamps), planning lines update in place preserving
 * times/repeaters/warnings, checkboxes flip `[ ]` -> `[x]`/`[X]`, and deletes guard against
 * accidentally removing Org headings that hold subheadings or substantial notes.
 */
import type { OrgDateEdit } from "./agenda.ts";
import { pageTasks, type Task } from "./apps.ts";
import { parseMarkdown } from "./markdown.ts";
import {
  isOrgPath, orgCompletionKeyword, orgHeadingContext, orgHeadingMetadata, orgKeywords,
  orgListBoundary, orgSubtreeInfo, parseOrg,
} from "./org.ts";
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
  action: TaskActionKind | "dates";
  /** A single reviewed heading. Omitted fields retain their complete timestamps. */
  dates?: OrgDateEdit;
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
const PLANNING_TOKEN = /(SCHEDULED|DEADLINE|CLOSED):\s*([<[])([^>\]]*)([>\]])/g;
const ORG_HEADING = /^(\*+)(\s+)(.*)$/;
const CHECKBOX_LINE = /^(\s*(?:[-+*]|\d+[.)])\s+\[)([ xX-])(\].*)$/;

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
  const m = /^(\+\+|\.\+|\+)(\d+)([hdwmy])(?:\/\d+[hdwmy])?$/.exec(repeater);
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
  // A replacement with the same date must also keep the time, warning and repeater.
  // Match English, dotted (lun.), and Unicode (Sáb, 月, Пн) Org weekday labels.
  return body.replace(/^\d{4}-\d{2}-\d{2}(?:\s+[^\s\d+.-]+\.?)?/, formatOrgDate(newIso));
}

type PlanToken = { row: number; kind: string; body: string; start: number; end: number };

/** Resolve the exact timestamp positions in the rows seen by pageTasks.
 * Substituting just the body preserves delimiters, indentation and alignment. */
function planningTokens(lines: string[], rows: number[]): PlanToken[] {
  return rows.flatMap(row => Array.from(lines[row]!.matchAll(PLANNING_TOKEN), m => ({
    row, kind: m[1]!, body: m[3]!, start: m.index!, end: m.index! + m[0].length,
  })));
}

function replacePlanDate(lines: string[], token: PlanToken, iso: string): void {
  const { row, body, end } = token;
  const line = lines[row]!;
  lines[row] = line.slice(0, end - 1 - body.length) + replaceOrgStampDate(body, iso) + line.slice(end - 1);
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

/** Find the target open task in `tasks`, tolerating line shifts only when the title match is unique. */
function locateTask(tasks: Task[], line: number, title: string, exactOnly = false): { task?: Task; reason?: "not_found" | "ambiguous" } {
  // A completed namesake is still a candidate for the original reference.
  // Removing it first can redirect a repeated click to a different task.
  const byTitle = tasks.filter((t) => t.title === title);
  const exact = byTitle.find((t) => t.line === line);
  if (exact) return exact.done ? { reason: "not_found" } : { task: exact };
  if (exactOnly) return { reason: "not_found" };
  if (byTitle.length === 1 && !byTitle[0]!.done) return { task: byTitle[0]! };
  if (byTitle.length > 1) return { reason: "ambiguous" };
  return { reason: "not_found" };
}

/** Locate the inclusive 0-based line range of a checkbox list item and count any nested sub-items. */
function listItemInfo(lines: string[], startIdx: number, isOrg: boolean): { endIdx: number; nestedLines: number } {
  const first = lines[startIdx] ?? "";
  const baseIndent = first.length - first.trimStart().length;
  let endIdx = startIdx;
  let nestedLines = 0;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === "") break;
    if (ORG_HEADING.test(l) || /^#+\s/.test(l) || (isOrg && orgListBoundary(l))) break;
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

/** #30. Only the explicitly edited fields may change. Keep the other
 * tokens, their spacing, and separate planning rows in the original file. */
function editDates(
  source: string, lines: string[], idx: number, rows: number[], tokens: PlanToken[],
  dates: OrgDateEdit | undefined, rebuild: (rows: string[]) => string,
): TaskActionResult {
  const invalid = (message: string): TaskActionResult => ({ ok: false, reason: "invalid", message });
  if (!dates || typeof dates !== "object" || Array.isArray(dates) || !Object.keys(dates).length
    || Object.entries(dates).some(([k, v]) => (k !== "scheduled" && k !== "deadline")
      || (v !== null && (typeof v !== "string" || !parseIsoDate(v))))) {
    return invalid("Choose a valid scheduled date or deadline.");
  }
  if (/\r(?!\n)/.test(source) || (source.includes("\r\n") && /(^|[^\r])\n/.test(source))) {
    return invalid("The note mixes line endings. Edit its dates in the source.");
  }
  const pending = new Map(Object.entries(dates).map(([key, value]) => [key.toUpperCase(), value]));
  const next = [...lines];
  for (const row of rows) {
    const original = lines[row]!;
    const here = tokens.filter(t => t.row === row);
    const first = here[0]!;
    let kept = "";
    let previous = first.start;
    for (const t of here) {
      const stamp = original.slice(t.start, t.end);
      const value = pending.get(t.kind);
      pending.delete(t.kind);
      if (t.kind !== "CLOSED" && (!parseIsoDate(t.body.slice(0, 10))
        || !/^\d{4}-\d\d-\d\d(?:\s|$)/.test(t.body)
        || !/:\s*(?:<[^<>[\]]+>|\[[^<>[\]]+\])$/.test(stamp))) {
        return invalid("Review the planning timestamps in the source.");
      }
      if (value !== null) {
        const gap = kept ? original.slice(previous, t.start) : original.slice(0, first.start);
        if (value && value !== t.body.slice(0, 10)) {
          const offset = stamp.length - 1 - t.body.length;
          kept += gap + stamp.slice(0, offset) + replaceOrgStampDate(t.body, value) + stamp.slice(-1);
        } else {
          kept += gap + stamp;
        }
      }
      previous = t.end;
    }
    next[row] = kept ? kept + original.slice(previous) : "";
  }
  const additions: string[] = [];
  for (const field of ["SCHEDULED", "DEADLINE"]) {
    const iso = pending.get(field);
    if (iso) additions.push(field + ": <" + formatOrgDate(iso) + ">");
  }
  if (additions.length) {
    // A field can be removed while the other is added. Keep its former
    // position when it was the only stamp on the line.
    const first = rows[0];
    if (first === undefined) next.splice(idx + 1, 0, additions.join(" "));
    else {
      const row = lines[first]!;
      if (!next[first]) next[first] = row.slice(0, row.length - row.trimStart().length) + additions.join(" ");
      else next[first] = next[first]!.replace(/[ \t]*$/, tail => " " + additions.join(" ") + tail);
    }
  }
  for (const row of [...rows].reverse()) if (!next[row]) next.splice(row, 1);
  const text = rebuild(next);
  return { ok: true, text, changed: text !== source };
}

/** Apply one quick action to a Markdown or Org page's text, returning the updated text or a structured refusal. */
export function applyTaskAction(
  source: string,
  path: string,
  input: TaskActionInput,
  opts: { now?: Date; tz?: string; exactOnly?: boolean } = {},
): TaskActionResult {
  const now = opts.now ?? new Date();
  const isOrg = isOrgPath(path);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = source.endsWith("\n");
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = trailingNewline ? normalized.slice(0, -1).split("\n") : normalized.split("\n");

  const doc = isOrg ? parseOrg(normalized) : parseMarkdown(normalized);
  const tasks = pageTasks(path, doc.blocks);
  const found = locateTask(tasks, input.line, input.title, opts.exactOnly || input.action === "dates");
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

  let planning: number[] = [];
  let tokens: PlanToken[] = [];
  if (isOrgHeading && (input.action === "done" || input.action === "postpone" || input.action === "dates")) {
    const ctx = orgHeadingContext(doc.blocks, task.line, lines.length);
    if (!ctx) return { ok: false, reason: "unsupported", message: "Review this heading in the source." };
    const metadata = Array.from(orgHeadingMetadata(ctx.blocks, ctx.index));
    if (input.action === "dates") {
      // A range or malformed stamp may have become prose. Never insert a
      // second schedule in front of it or consume its trailing explanation.
      const after = ctx.blocks[ctx.index + metadata.length + 1];
      if (after && /^\s*(?:SCHEDULED|DEADLINE|CLOSED):/i.test(lines[after.line[0] - 1]!)) {
        return { ok: false, reason: "invalid", message: "Review the planning lines in the source." };
      }
    }
    planning = metadata.filter(b => b.t === "planning").map(b => b.line[0] - 1);
    tokens = planningTokens(lines, planning);
    if (new Set(tokens.map(t => t.kind)).size !== tokens.length) {
      return { ok: false, reason: "invalid", message: "More than one date of the same kind. Review the planning lines in the source." };
    }
  }

  if (input.action === "dates") {
    if (!isOrgHeading) return { ok: false, reason: "unsupported", message: "Choose an open Org heading." };
    return editDates(source, lines, idx, planning, tokens, input.dates, rebuild);
  }

  if (input.action === "done") {
    if (isOrgHeading) {
      // Iterate backwards so an earlier replacement on the same line cannot
      // shift a later timestamp. Never close a repeater we could not advance.
      if (task.repeater) {
        const todayIso = todayIsoIn(now, opts.tz);
        const nextLines = [...lines];
        let nextDate: string | undefined;
        for (const t of [...tokens].reverse()) {
          if (t.kind === "CLOSED") continue;
          const repeat = /(?:^|\s)((?:\+\+|\.\+|\+)\d+[hdwmy](?:\/\d+[hdwmy])?)(?:\s|$)/.exec(t.body)?.[1];
          if (!repeat) continue;
          const stamp = t.body.slice(0, 10);
          const advanced = advanceOrgRepeater(stamp, repeat, todayIso);
          if (!parseIsoDate(stamp) || !parseIsoDate(advanced) || (repeat.startsWith("++") && advanced <= todayIso)) {
            return { ok: false, reason: "invalid", message: "Review this repeating date in the source." };
          }
          replacePlanDate(nextLines, t, advanced);
          if (!nextDate || t.kind === "DEADLINE") nextDate = advanced;
        }
        if (!nextDate) return { ok: false, reason: "invalid", message: "Review this repeating date in the source." };
        const text = rebuild(nextLines);
        return { ok: true, text, changed: text !== source, repeated: true, nextDate };
      }

      const doneWord = orgCompletionKeyword(lines, task.todo!);
      if (!doneWord) return { ok: false, reason: "invalid", message: "No single completion status fits this task. Review its Org keywords in the source." };
      const updatedHeading = replaceOrgHeadingKeyword(lines[idx]!, task.todo!, doneWord);
      if (!updatedHeading) {
        return { ok: false, reason: "not_found", message: "Could not locate the task keyword on that line." };
      }
      const nextLines = [...lines];
      nextLines[idx] = updatedHeading;
      const closedStamp = formatClosedStamp(now, opts.tz);
      const existing = tokens.find(t => t.kind === "CLOSED");
      if (existing) {
        const { row, start, end } = existing;
        const line = lines[row]!;
        nextLines[row] = line.slice(0, start) + closedStamp + line.slice(end);
      } else if (planning.length) {
        const row = planning[0]!;
        nextLines[row] = lines[row]!.replace(/^(\s*)/, (_, indent: string) => indent + closedStamp + " ");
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
    const requested = typeof input.todo === "string" ? input.todo.trim() : "";
    const { open } = orgKeywords(lines);
    const nextTodo = open.includes(requested) ? requested : requested.toUpperCase();
    if (!nextTodo || !open.includes(nextTodo)) {
      return { ok: false, reason: "invalid", message: "Choose an open task status used by this file." };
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
    if (targetDate === null) {
      for (const row of [...planning].reverse()) {
        const here = tokens.filter(t => t.row === row);
        if (!here.some(t => t.kind !== "CLOSED")) continue;
        const closed = here.find(t => t.kind === "CLOSED");
        if (closed) {
          const line = lines[row]!;
          nextLines[row] = line.slice(0, line.length - line.trimStart().length) + line.slice(closed.start, closed.end);
        } else {
          nextLines.splice(row, 1);
        }
      }
      const text = rebuild(nextLines);
      return { ok: true, text, changed: text !== source };
    }
    const due = tokens.find(t => t.kind === "DEADLINE") ?? tokens.find(t => t.kind === "SCHEDULED");
    if (due) {
      if (!parseIsoDate(due.body.slice(0, 10))) {
        return { ok: false, reason: "invalid", message: "Review this date in the source." };
      }
      replacePlanDate(nextLines, due, targetDate);
      return { ok: true, text: rebuild(nextLines), changed: nextLines[due.row] !== lines[due.row], nextDate: targetDate };
    }
    if (planning.length) {
      const row = planning[0]!;
      nextLines[row] = lines[row]!.trimEnd() + " SCHEDULED: <" + formatOrgDate(targetDate) + ">";
      return { ok: true, text: rebuild(nextLines), changed: true, nextDate: targetDate };
    }

    nextLines.splice(idx + 1, 0, `SCHEDULED: <${formatOrgDate(targetDate)}>`);
    return { ok: true, text: rebuild(nextLines), changed: true, nextDate: targetDate };
  }

  if (input.action === "delete") {
    if (isOrgHeading) {
      const info = orgSubtreeInfo(lines, idx, doc.blocks);
      if (!info) return { ok: false, reason: "unsupported", message: "Review this block in the source before deleting." };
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
      const directives = Array.from(info.keep, i => lines[i]!);
      const nextLines = [...lines.slice(0, idx), ...directives, ...lines.slice(removeEnd + 1)];
      return { ok: true, text: rebuild(nextLines), changed: true };
    }

    // Checkbox deletion.
    const cm = CHECKBOX_LINE.exec(lines[idx]!);
    if (!cm) {
      return { ok: false, reason: "not_found", message: "Could not locate that checkbox on the page." };
    }
    const info = listItemInfo(lines, idx, isOrg);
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
    const { open } = orgKeywords(source.split(/\r\n?|\n/));
    const requested = input.todo?.trim() || (open.includes("TODO") ? "TODO" : open[0]);
    if (!requested) return { ok: false, message: "This file has no open task status." };
    const rawTodo = open.includes(requested) ? requested : requested.toUpperCase();
    if (!open.includes(rawTodo)) return { ok: false, message: `Unsupported task status: ${rawTodo}` };
    const lines = [`* ${rawTodo} ${title}`];
    if (date) lines.push(`DEADLINE: <${formatOrgDate(date)}>`);
    return { ok: true, text: `${source}${prefix}${lines.join(eol)}${eol}` };
  }

  const line = date ? `- [ ] ${title} (${date})` : `- [ ] ${title}`;
  return { ok: true, text: `${source}${prefix}${line}${eol}` };
}
