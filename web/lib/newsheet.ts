/**
 * Pure rules for the New sheet (SPEC §4): Note, Tasks and Ask as separate
 * operations with a named destination, a checked write, a confirmed receipt and recoverable text.
 * No DOM here, so every rule can be tested in Node. CONTRACT_TESTS #17 governs the write itself.
 */
import { ApiError } from "./api.ts";
import type { CaptureDraft, CaptureReceipt, CaptureStatus, CaptureTargets } from "./capture.ts";

export type CaptureMode = "note" | "tasks" | "ask";

export const CAPTURE_MODES: readonly { id: CaptureMode; label: string }[] = [
  { id: "note", label: "Note" },
  { id: "tasks", label: "Tasks" },
  { id: "ask", label: "Ask" },
];

export const MAX_TASKS = 100;
export const MAX_TASK_CHARS = 500;
const MAX_TITLE_CHARS = 180;
const MAX_NAME_CHARS = 120;
export const MAX_TEXT_CHARS = 65536;

// ------------------------------------------------------------------ paths and names

/** A page can receive an entry; anything else in targets is a folder. */
function isPagePath(path: string): boolean {
  return /\.(md|org)$/i.test(path);
}

export function pageFormat(path: string): "org" | "markdown" {
  return /\.org$/i.test(path) ? "org" : "markdown";
}

export function baseName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** "Inbox/Paint samples.md" → "Inbox / Paint samples.md"; the vault root is named. */
export function displayPath(path: string, rootName = "Vault"): string {
  if (!path) return rootName;
  return path.split("/").join(" / ");
}

/** Strip the extension for a heading-like label: "Projects/Kitchen/Overview.md" → "Overview". */
export function pageTitle(path: string): string {
  return baseName(path).replace(/\.(md|org)$/i, "");
}

/**
 * Where a note goes when nothing was chosen: the configured inbox, as a folder (new file) or a
 * page (appended entry). Null when no inbox exists or it is not writable: the reader must choose.
 */
export type NoteDestination = { kind: "folder"; folder: string } | { kind: "page"; path: string };

export function defaultNoteDestination(targets: CaptureTargets | null): NoteDestination | null {
  if (!targets || targets.inbox === undefined || targets.inbox === null) return null;
  const inbox = targets.inbox;
  if (isPagePath(inbox)) return targets.pages.includes(inbox) ? { kind: "page", path: inbox } : null;
  return targets.folders.includes(inbox) ? { kind: "folder", folder: inbox } : null;
}

/** True while a destination still appears in a fresh list of writable targets. */
export function destinationAvailable(dest: NoteDestination, targets: CaptureTargets | null): boolean {
  if (!targets) return false;
  return dest.kind === "folder" ? targets.folders.includes(dest.folder) : targets.pages.includes(dest.path);
}

/**
 * Labels for a list of pages: the name plus the folder it lives in, so two Overview pages in
 * different projects stay distinguishable (SPEC §4: disambiguate identical filenames).
 */
export function pageChoices(pages: readonly string[]): { path: string; name: string; where: string; duplicate: boolean }[] {
  const counts = new Map<string, number>();
  for (const p of pages) counts.set(baseName(p).toLowerCase(), (counts.get(baseName(p).toLowerCase()) ?? 0) + 1);
  return [...pages]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }))
    .map((path) => ({
      path,
      name: baseName(path),
      where: displayPath(parentPath(path)),
      duplicate: (counts.get(baseName(path).toLowerCase()) ?? 0) > 1,
    }));
}

const FORBIDDEN_NAME = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** First words of the first non-empty line, as a starting filename the reader can edit. */
export function suggestNoteName(text: string, max = 60): string {
  const first = text.split(/\r\n|\r|\n/).find((l) => l.trim()) ?? "";
  let name = first
    .replace(/^\s*(?:#{1,6}|\*+)\s+/, "")
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX-]\]\s+)?/, "")
    .replace(FORBIDDEN_NAME, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[.\s]+$/, "");
  if (name.length > max) {
    const cut = name.slice(0, max);
    const space = cut.lastIndexOf(" ");
    name = (space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[.\s,;:!-]+$/, "");
  }
  return name;
}

/** A heading for an appended entry: one line, no task keyword invented (SPEC §4). */
export function suggestEntryTitle(text: string): string {
  return suggestNoteName(text, 80);
}

/** Null when acceptable; otherwise a plain reason the reader can act on. */
export function validateNoteName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Give the note a name.";
  if (trimmed.length > MAX_NAME_CHARS) return `Keep the name under ${MAX_NAME_CHARS} characters.`;
  if (/[\\/]/.test(trimmed)) return "A name can't contain / or \\. Choose the folder with Change.";
  if (/[:*?"<>|\u0000-\u001f\u007f]/.test(trimmed)) return "Remove : * ? \" < > or | from the name.";
  if (trimmed.startsWith(".")) return "A name can't start with a dot.";
  return null;
}

export function validateEntryTitle(title: string): string | null {
  const trimmed = title.trim();
  if (!trimmed) return "Give the entry a heading.";
  if (/[\r\n]/.test(trimmed)) return "Keep the heading on one line.";
  if (trimmed.length > MAX_TITLE_CHARS) return `Keep the heading under ${MAX_TITLE_CHARS} characters.`;
  return null;
}

/** The new file's full relative path. A name typed with ".md" does not get a second one. */
export function noteFilePath(folder: string, name: string): string {
  const clean = name.trim().replace(/\.md$/i, "");
  return folder ? `${folder}/${clean}.md` : `${clean}.md`;
}

// ------------------------------------------------------------------ tasks

type TaskIssue = "indented" | "checked" | "too-long" | "empty";

type TaskLine = {
  /** 1-based line in the text as typed. */
  line: number;
  raw: string;
  /** What will be saved: the visible text without a list marker. */
  title: string;
  /** The list marker or checkbox to be removed, shown before saving. */
  marker: string | null;
  issue?: TaskIssue;
};

type TaskPlan = {
  lines: TaskLine[];
  items: string[];
  /** Lines whose marker will be stripped. */
  stripped: number;
  /** Structure the reader should confirm: indentation or an already-checked item. */
  review: TaskLine[];
  /** Lines that cannot be saved at all; nothing is written while any remain. */
  invalid: TaskLine[];
  tooMany: boolean;
};

const MARKER = /^\*+\s+(?:TODO|NEXT|WAITING|HOLD|DONE|CANCELLED|CANCELED)\s+|^(?:[-+*]|\d+[.)])\s+(?:\[[ xX-]\]\s+)?|^\[[ xX-]\]\s+|^\*+\s+|^(?:TODO|DONE)\s+/;
/** A list marker or checkbox with nothing after it, once the line is trimmed. */
const BARE_MARKER = /^(?:(?:[-+*]|\d+[.)])(?:\s+\[[ xX-]\])?|\[[ xX-]\]|TODO|DONE)$/;
const CHECKED = /\[[xX]\]|^\*+\s+(?:DONE|CANCELLED|CANCELED)\s|^DONE\s/;

/**
 * One task per non-empty line (SPEC §4). Blank lines are separators. CRLF and
 * Unicode survive. A shared indent is not structure; deeper indentation, an already-checked
 * item, an empty marker or an over-long line is flagged instead of silently changing meaning.
 */
export function planTasks(text: string): TaskPlan {
  const rows = text.split(/\r\n|\r|\n/);
  const content = rows.map((raw, i) => ({ raw, line: i + 1 })).filter((r) => r.raw.trim());
  const indentOf = (s: string): number => (/^[ \t]*/.exec(s)?.[0] ?? "").replace(/\t/g, "    ").length;
  const minIndent = content.length ? Math.min(...content.map((r) => indentOf(r.raw))) : 0;
  const lines: TaskLine[] = content.map(({ raw, line }) => {
    const body = raw.trim();
    const m = BARE_MARKER.test(body) ? [body] : MARKER.exec(body);
    const marker = m ? m[0] : null;
    const title = (marker ? body.slice(marker.length) : body).trim();
    let issue: TaskIssue | undefined;
    if (!title) issue = "empty";
    else if (title.length > MAX_TASK_CHARS) issue = "too-long";
    else if (marker && CHECKED.test(marker)) issue = "checked";
    else if (indentOf(raw) > minIndent) issue = "indented";
    return { line, raw, title, marker, ...(issue ? { issue } : {}) };
  });
  const invalid = lines.filter((l) => l.issue === "empty" || l.issue === "too-long");
  const review = lines.filter((l) => l.issue === "indented" || l.issue === "checked");
  const items = lines.filter((l) => l.issue !== "empty").map((l) => l.title);
  return {
    lines,
    items,
    stripped: lines.filter((l) => l.marker).length,
    review,
    invalid,
    tooMany: items.length > MAX_TASKS,
  };
}

/** "Keep as one": every line's words joined in order on one line. Null when too long for one task. */
export function keepAsOneTask(text: string): string | null {
  const joined = planTasks(text).lines.map((l) => l.title).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  if (!joined || joined.length > MAX_TASK_CHARS) return null;
  return joined;
}

export function issueText(l: TaskLine): string {
  switch (l.issue) {
    case "empty": return `Line ${l.line} is an empty list item. Add words or delete it.`;
    case "too-long": return `Line ${l.line} is longer than ${MAX_TASK_CHARS} characters. Shorten it or split it.`;
    case "checked": return `Line ${l.line} is already checked off. It will be added as an open task.`;
    case "indented": return `Line ${l.line} is indented under the line above. It will become its own task.`;
    default: return "";
  }
}

export function countTasks(n: number): string {
  return n === 1 ? "1 task" : `${n} tasks`;
}

// ------------------------------------------------------------------ drafts and identity

/** Stable signature of an operation, so a preview is only trusted for the exact draft it checked. */
export function draftSignature(draft: CaptureDraft): string {
  switch (draft.kind) {
    case "create": return JSON.stringify(["create", draft.path, draft.text]);
    case "append": return JSON.stringify(["append", draft.path, draft.title, draft.text]);
    case "tasks": return JSON.stringify(["tasks", draft.path, draft.items]);
  }
}

/** Ids for one deliberate attempt: CONTRACT_TESTS #17 accepts [a-zA-Z0-9_-]{16,96}. */
export function attemptId(random: (n: number) => Uint8Array = defaultRandom): string {
  const bytes = random(16);
  return `cap_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function defaultRandom(n: number): Uint8Array {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return bytes;
}

// ------------------------------------------------------------------ outcomes

type CommitFailure =
  /** The vault said no before writing. Safe to edit and try a fresh attempt. */
  | { kind: "rejected"; stale: boolean; message: string }
  /** The response was lost or the server failed mid-way: check status, never blindly retry. */
  | { kind: "uncertain"; message: string };

/** Classify a failed commit. Only an explicit 4xx answer proves nothing was written. */
export function classifyCommitError(err: unknown): CommitFailure {
  if (err instanceof ApiError) {
    const s = err.status;
    if (s === 409 || s === 412) {
      return { kind: "rejected", stale: true, message: "The page changed since it was checked." };
    }
    if (s >= 400 && s < 500 && s !== 408) {
      return { kind: "rejected", stale: false, message: humanReason(err.message) };
    }
    return { kind: "uncertain", message: s === 504 ? "The vault took too long to answer." : "The vault didn't confirm the save." };
  }
  return { kind: "uncertain", message: "The connection dropped before the vault answered." };
}

function humanReason(message: string): string {
  const m = message.trim();
  if (!m) return "The vault refused this save.";
  return /[.!?]$/.test(m) ? m.charAt(0).toUpperCase() + m.slice(1) : `${m.charAt(0).toUpperCase()}${m.slice(1)}.`;
}

/** What a status check means for the reader (web/lib/capture.ts: retry missing with the same id). */
export function statusNextStep(status: CaptureStatus): "saved" | "undone" | "retry-same" | "unknown" {
  if (status.state === "saved") return "saved";
  if (status.state === "undone") return "undone";
  if (status.state === "missing") return "retry-same";
  return "unknown";
}

// Keep the full name in the scrollable destination or receipt. Repeating a long
// filename in the fixed header or action can squeeze the editor off a phone.
function withName(prefix: string, name: string, fallback: string): string {
  return name.length <= 24 ? prefix + " " + name : fallback;
}

export function receiptTitle(r: Pick<CaptureReceipt, "kind" | "path" | "count" | "undone">): string {
  if (r.undone) {
    if (r.kind === "tasks") return r.count === 1 ? "Task addition undone" : `${r.count} additions undone`;
    return r.kind === "append" ? "Entry removed" : "Note removed";
  }
  if (r.kind === "create") return "Note saved";
  if (r.kind === "append") return withName("Entry added to", baseName(r.path), "Entry added");
  return `${countTasks(r.count)} added`;
}

export function receiptOpenLabel(r: Pick<CaptureReceipt, "kind" | "path">): string {
  if (r.kind === "create") return "Open note";
  if (r.kind === "append") return "Open entry";
  return withName("Open", baseName(r.path), "Open page");
}

/** The main button names the operation and its destination (SPEC §8 Language). */
export function primaryLabel(opts: {
  mode: CaptureMode;
  note?: NoteDestination | null;
  taskCount?: number;
  taskPage?: string | null;
  agentName?: string | null;
}): string {
  if (opts.mode === "note") {
    if (!opts.note) return "Choose where to save";
    return opts.note.kind === "folder" ? "Save note" : withName("Add entry to", baseName(opts.note.path), "Add entry");
  }
  if (opts.mode === "tasks") {
    const n = opts.taskCount ?? 0;
    if (!opts.taskPage) return n > 0 ? `Choose a page for ${countTasks(n)}` : "Choose a page";
    return n > 0 ? `Add ${countTasks(n)}` : "Add tasks";
  }
  return opts.agentName ? withName("Ask", opts.agentName, "Ask selected agent") : "Choose an agent";
}

// ------------------------------------------------------------------ unsent work

export type UnsentItem = {
  id: string;
  kind: CaptureMode;
  text: string;
  /** Ask: the recipient and the idempotency key that makes a deliberate resend safe. */
  botId?: string;
  botName?: string;
  clientKey?: string;
  /** Note or Tasks: the original destination and attempt, kept for a status check. */
  draft?: CaptureDraft;
  attempt?: { id: string; version: string };
  state: "failed" | "unknown";
  reason: string;
  /** An unsaved editor draft parked so a restore never overwrites newer words. */
  parked?: boolean;
  /** Park the destination and typed heading with the words, including on nested restores. */
  editor?: SheetDraft;
};

export function unsentSummary(items: readonly UnsentItem[]): string {
  if (!items.length) return "";
  if (items.some((u) => u.state === "unknown")) {
    return items.length === 1 ? "1 item needs confirmation" : `${items.length} items need a look`;
  }
  const kinds = new Set(items.map((i) => (i.parked ? "draft" : i.kind)));
  const n = items.length;
  if (kinds.size === 1) {
    const k = [...kinds][0]!;
    if (k === "ask") return n === 1 ? "1 question was not sent" : `${n} questions were not sent`;
    if (k === "draft") return n === 1 ? "1 earlier draft kept" : `${n} earlier drafts kept`;
    return n === 1 ? (k === "tasks" ? "1 task list was not saved" : "1 note was not saved") : `${n} saves need a look`;
  }
  return `${n} items were not sent or saved`;
}

export function unsentItemTitle(item: UnsentItem): string {
  if (item.parked) return "Earlier draft";
  if (item.kind === "ask") return item.state === "unknown" ? `Question to ${item.botName ?? "an agent"} · not confirmed` : `Unsent question to ${item.botName ?? "an agent"}`;
  // A new file is named by its folder (the file does not exist); an append or tasks by its page.
  const where = !item.draft ? "the vault" : item.draft.kind === "create" ? displayPath(parentPath(item.draft.path)) : baseName(item.draft.path);
  if (item.state === "unknown") return `Save to ${where} · not confirmed`;
  if (item.kind === "tasks") return `Tasks not added to ${where}`;
  return item.draft?.kind === "create" ? `Note not saved in ${where}` : `Entry not added to ${where}`;
}

/** "@Finances" in the text also reaches that agent: name it before sending (SPEC §7 Chat). */
export function mentionedAgents<B extends { id: string; name: string }>(text: string, bots: readonly B[], targetId: string | null): B[] {
  const sorted = [...bots].sort((a, b) => b.name.length - a.name.length);
  const found: B[] = [];
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i > 0 && /[\w.]/.test(text[i - 1]!)) continue;
    const rest = text.slice(i + 1).toLowerCase();
    const bot = sorted.find((b) => rest.startsWith(b.name.toLowerCase()) && !/\w/.test(rest[b.name.length] ?? " "));
    if (bot && bot.id !== targetId && !found.includes(bot)) found.push(bot);
  }
  return found;
}

// ------------------------------------------------------------------ the session

type SheetDraft = {
  mode: CaptureMode;
  text: string;
  noteName: string;
  /** True once the reader typed a name or heading: stop following the first line. */
  nameEdited: boolean;
  noteDest: NoteDestination | null;
  /** An explicit destination can become unavailable. In that case require another choice. */
  noteDestChosen: boolean;
  taskPage: string | null;
  botId: string | null;
};

export function emptyDraft(): SheetDraft {
  return { mode: "note", text: "", noteName: "", nameEdited: false, noteDest: null, noteDestChosen: false, taskPage: null, botId: null };
}

/**
 * Everything the sheet remembers, in memory only and scoped to one viewer of one vault
 * (ADR 0025 session boundary, SPEC §2 offline: clear on revocation or logout).
 */
export class CaptureSession {
  owner: string | null = null;
  draft: SheetDraft = emptyDraft();
  unsent: UnsentItem[] = [];
  receipts: CaptureReceipt[] = [];
  private readonly listeners = new Set<() => void>();

  /** Adopt the current viewer. A different viewer or vault never sees the previous words. */
  ensureOwner(key: string | null): boolean {
    if (key === this.owner) return false;
    const hadContent = this.owner !== null;
    this.clearContent();
    this.owner = key;
    if (hadContent) this.emit();
    return true;
  }

  clear(): void {
    this.clearContent();
    this.owner = null;
    this.emit();
  }

  private clearContent(): void {
    this.draft = emptyDraft();
    this.unsent = [];
    this.receipts = [];
  }

  addUnsent(item: UnsentItem): void {
    this.unsent = [...this.unsent.filter((u) => u.id !== item.id), item];
    this.emit();
  }

  updateUnsent(id: string, patch: Partial<UnsentItem>): void {
    this.unsent = this.unsent.map((u) => (u.id === id ? { ...u, ...patch } : u));
    this.emit();
  }

  removeUnsent(id: string): UnsentItem | undefined {
    const item = this.unsent.find((u) => u.id === id);
    if (!item) return undefined;
    this.unsent = this.unsent.filter((u) => u.id !== id);
    this.emit();
    return item;
  }

  addReceipt(r: CaptureReceipt): void {
    this.receipts = [r, ...this.receipts.filter((x) => x.id !== r.id)].slice(0, 5);
    this.emit();
  }

  /** Items that mark the plus: failed or unconfirmed work, not a parked draft alone. */
  unsentCount(): number {
    return this.unsent.filter((u) => !u.parked).length;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  emit(): void {
    for (const fn of this.listeners) fn();
  }
}

/**
 * Restore an older item without replacing newer words (SPEC §4): when the editor holds
 * different text, that text is parked as its own recoverable item first.
 */
export function restorePlan(current: SheetDraft, item: UnsentItem): { park: boolean; next: SheetDraft } {
  const park = Boolean(current.text.trim()) && current.text !== item.text;
  if (item.parked && item.editor) return { park, next: { ...item.editor } };
  const next: SheetDraft = {
    ...current,
    mode: item.kind,
    text: item.text,
    nameEdited: false,
    noteName: "",
  };
  if (item.kind === "ask" && item.botId) next.botId = item.botId;
  if (item.draft) {
    if (item.draft.kind === "tasks") next.taskPage = item.draft.path;
    else if (item.draft.kind === "append") {
      next.noteDest = { kind: "page", path: item.draft.path };
      next.noteDestChosen = true;
      next.noteName = item.draft.title;
      next.nameEdited = true;
    } else {
      next.noteDest = { kind: "folder", folder: parentPath(item.draft.path) };
      next.noteDestChosen = true;
      next.noteName = pageTitle(item.draft.path);
      next.nameEdited = true;
    }
  }
  return { park, next };
}

/** Accessible name for the tab bar's centre New button (C14.1, C14.4). */
export function newTabButtonLabel(unsentCount: number): string {
  return unsentCount > 0 ? `New, ${unsentCount} not sent` : "New";
}
