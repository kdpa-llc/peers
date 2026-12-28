/**
 * Notes: marks on a page plus the owner's instruction (TECHNICAL.md §8, ADR 0003).
 *
 * Drafts are stored as soon as a mark exists. Sending re-anchors every note against the
 * page as it is now; a note whose quote, prefix and suffix do not match exactly one place
 * becomes `unresolved` and is not sent (a misplaced edit is worse than no edit). The batch
 * goes to the page's bot as one message in a conversation. When that conversation's run
 * ends, each note is `applied` if the text it marks changed, otherwise `answered`.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { sameAnnotationPlace, type AnnotationRedo } from "./annotation-place.ts";
import { findApp } from "./apps.ts";
import type { Bot, BotRegistry } from "./bots.ts";
import { diffLines, touches } from "./diff.ts";
import type { EngineThread } from "./engine.ts";
import { sha256 } from "./files.ts";
import { notesMessage, type NoteLine, type Speaker } from "./messages.ts";
import { compileOpenUiSpaceHtml, isOpenUiPath } from "./openui.ts";
import { isOrgPath, orgHidden } from "./org.ts";
import { checkRead, dirname } from "./paths.ts";
import { extractSpaceCards } from "./space-card-text.ts";
import { findSpace, spaceHash } from "./spaces.ts";
import { OWNER_USER_ID, type UserRole } from "./state.ts";
import { kindOf } from "./vault.ts";

export class AnnotationForbiddenError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = "AnnotationForbiddenError";
  }
}

export class AnnotationTextConflict extends Error {
  readonly note: Note;
  constructor(note: Note, message = "The draft text changed") {
    super(message);
    this.note = note;
  }
}

export class AnnotationDraftConflict extends Error {
  readonly status = 409;
}

export type Quote = { exact: string; prefix?: string; suffix?: string };
export type Target = { lines?: [number, number]; quote?: Quote; label?: string; card?: string };

export type NoteStatus =
  | "draft" | "sent" | "working" | "applied" | "answered" | "declined" | "done" | "unresolved" | "failed";

export type Note = {
  annotation_id: string;
  client_key: string;
  path: string;
  doc_blob?: string | null;
  tool: "select" | "pen" | "arrow";
  anchor?: Target & { to?: Target; page?: number; region?: [number, number, number, number] };
  ink?: { paths: string[]; frame: { width: number; height: number; tip?: [number, number] } } | null;
  instruction?: string;
  attachment_id?: string | null;
  status: NoteStatus;
  reason?: string | null;
  thread_id?: string | null;
  bot_id?: string | null;
  sent_at?: string | null;
  /** Hash of the page when the note was sent; its text is kept until the outcome is known. */
  sent_blob?: string | null;
  /** Hash of the space folder (without its data/ folder) when a card comment was sent. */
  space_hash?: string | null;
  user_id?: string;
  author_name?: string;
  created_at: string;
  updated_at?: string;
};

type QuoteOrigin = "unique" | "nonunique" | "unverified";
type BlockSpan = { before: number; after: number; hash: string };
const origin = Symbol("quote origin");
const redoAttempt = Symbol("redo attempt");
type StoredNote = Note & {
  [origin]?: { from?: QuoteOrigin; to?: QuoteOrigin; fromCount?: number; toCount?: number; block?: BlockSpan };
  [redoAttempt]?: string;
};

type Row = Record<string, string | number | null>;

const FINAL: NoteStatus[] = ["applied", "answered", "declined", "done", "failed"];
const LOST_PLACE_REASON = "The page changed and this comment lost its place. Use Redo to choose a new place.";
const OLD_LOST_PLACE_REASON = "the page changed and this mark no longer points at one place; redraw it";

// ------------------------------------------------------------------ anchoring

/**
 * A plain-text projection of markdown source with a map back to source offsets, so a quote
 * taken from the rendered page can be found in the source despite markup characters.
 */
export function project(source: string): { plain: string; map: number[] } {
  const plain: string[] = [];
  const map: number[] = [];
  let i = 0;
  let lineStart = true;
  const push = (ch: string, at: number): void => {
    if (/\s/.test(ch)) {
      if (plain.length && plain[plain.length - 1] !== " ") { plain.push(" "); map.push(at); }
      return;
    }
    plain.push(ch);
    map.push(at);
  };
  while (i < source.length) {
    if (lineStart) {
      const m = /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|\|)?/.exec(source.slice(i, i + 40));
      if (m && m[0].length) i += m[0].length;
      lineStart = false;
      continue;
    }
    const ch = source[i]!;
    if (ch === "\n") { push(" ", i); i++; lineStart = true; continue; }
    if (ch === "]" && source[i + 1] === "(") {
      const close = source.indexOf(")", i);
      if (close > 0 && close - i < 400) { i = close + 1; continue; }
    }
    if (ch === "[" && source[i + 1] === "[") {
      const close = source.indexOf("]]", i);
      const inner = close > 0 ? source.slice(i + 2, close) : "";
      if (close > 0 && !inner.includes("\n")) {
        const label = inner.includes("|") ? inner.slice(inner.indexOf("|") + 1) : inner;
        const labelAt = i + 2 + (inner.includes("|") ? inner.indexOf("|") + 1 : 0);
        for (let k = 0; k < label.length; k++) push(label[k]!, labelAt + k);
        i = close + 2;
        continue;
      }
    }
    if ("*_`~[]|\\".includes(ch) || (ch === "=" && (source[i + 1] === "=" || source[i - 1] === "="))) { i++; continue; }
    push(ch, i);
    i++;
  }
  return { plain: plain.join(""), map };
}

const norm = (s: string): string => s.replace(/[*_`~\[\]|\\]/g, "").replace(/\s+/g, " ").trim();

function lineOf(source: string, offset: number): number {
  let n = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source[i] === "\n") n++;
  return n;
}

/** The visible text of an Org source, with the same map back to source offsets. */
export function projectOrg(source: string): { plain: string; map: number[] } {
  const hidden = orgHidden(source);
  const plain: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < source.length; i++) {
    if (hidden[i]) continue;
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      if (plain.length && plain[plain.length - 1] !== " ") { plain.push(" "); map.push(i); }
      continue;
    }
    // The same characters `norm` drops from a quote.
    if ("*_`~[]|\\".includes(ch)) continue;
    plain.push(ch);
    map.push(i);
  }
  return { plain: plain.join(""), map };
}

function quoteHits(plain: string, exact: string): number[] {
  const hits: number[] = [];
  if (!exact) return hits;
  for (let at = plain.indexOf(exact); at >= 0; at = plain.indexOf(exact, at + 1)) hits.push(at);
  return hits;
}

const spaceNorm = (s: string): string => s.replace(/\s+/g, " ").trim();

function uniqueQuoteOffset(
  plain: string, quote: Quote, normalize: (s: string) => string, requireContext: boolean, savedCount: number,
): number | undefined {
  const exact = normalize(quote.exact);
  const hits = quoteHits(plain, exact);
  const before = normalize(quote.prefix ?? "");
  const after = normalize(quote.suffix ?? "");
  const fewerPlaces = savedCount > 1 && hits.length < savedCount;
  const previousTwin = fewerPlaces ? before.lastIndexOf(exact) : -1;
  const nextTwin = fewerPlaces ? after.indexOf(exact) : -1;
  const pre = previousTwin >= 0 ? before.slice(previousTwin + exact.length).trim() : requireContext ? before : before.slice(-24);
  const suf = nextTwin >= 0 ? after.slice(0, nextTwin).trim() : requireContext ? after : after.slice(0, 24);
  const matchesBefore = (at: number): boolean => !!pre && plain.slice(Math.max(0, at - pre.length - 2), at).trimEnd().endsWith(pre.trimEnd());
  const matchesAfter = (at: number): boolean => !!suf && plain.slice(at + exact.length, at + exact.length + suf.length + 2).trimStart().startsWith(suf.trimStart());
  let candidates = hits;
  if (fewerPlaces) {
    if (!pre && !suf) return undefined;
    candidates = hits.filter((at) => (!pre || matchesBefore(at)) && (!suf || matchesAfter(at)));
  } else if (requireContext) {
    candidates = hits.filter((at) => matchesBefore(at) || matchesAfter(at));
    if (candidates.length > 1) candidates = candidates.filter((at) => matchesBefore(at) && matchesAfter(at));
  } else {
    if (candidates.length > 1 && pre) candidates = candidates.filter(matchesBefore);
    if (candidates.length > 1 && suf) candidates = candidates.filter(matchesAfter);
  }
  if (candidates.length !== 1) return undefined;
  return candidates[0];
}

/** Find a quote in the source. Returns lines only when exactly one place matches. */
export function locate(
  source: string, quote: Quote, format: "markdown" | "org" = "markdown", requireContext = false, savedCount = 0,
): [number, number] | undefined {
  const { plain, map } = format === "org" ? projectOrg(source) : project(source);
  const offset = uniqueQuoteOffset(plain, quote, norm, requireContext, savedCount);
  if (offset === undefined) return undefined;
  const start = map[offset]!;
  const end = map[Math.min(map.length - 1, offset + norm(quote.exact).length - 1)]!;
  return [lineOf(source, start), lineOf(source, end)];
}

function sourceSpan(source: string, lines: [number, number]): string {
  return source.split("\n").slice(lines[0] - 1, lines[1]).join("\n");
}

function textHash(source: string, format: "markdown" | "org"): string {
  const { plain } = format === "org" ? projectOrg(source) : project(source);
  return sha256(norm(plain));
}

function captureBlock(source: string, a: Target, format: "markdown" | "org"): BlockSpan | undefined {
  if (!a.quote || !a.lines) return undefined;
  const span = sourceSpan(source, a.lines);
  const visible = locate(span, a.quote, format);
  if (!visible) return undefined;
  return { before: visible[0] - 1, after: a.lines[1] - a.lines[0] + 1 - visible[1], hash: textHash(span, format) };
}

function label(lines: [number, number] | undefined, quote?: Quote): string {
  const where = !lines ? "" : lines[0] === lines[1] ? `Line ${lines[0]}` : `Lines ${lines[0]}-${lines[1]}`;
  const q = quote?.exact ? norm(quote.exact) : "";
  const excerpt = q ? `"${q.length > 60 ? `${q.slice(0, 57)}…` : q}"` : "";
  return [where, excerpt].filter(Boolean).join(" · ");
}

// ------------------------------------------------------------------ service

export type Deliver = (bot: Bot, text: string, title: string) => Promise<string>;

export class Notes {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly registry: BotRegistry;
  private readonly root: string;
  private readonly attachmentsDir: string;
  private readonly snapshots: string;
  private readonly changed: (note: Note, opts?: { privateTo?: string }) => void;
  private readonly inflight = new Map<string, Promise<SendResult>>();
  private readonly retrying = new Set<string>();

  constructor(args: {
    db: DatabaseSync; now: () => Date; registry: BotRegistry; root: string; stateDir: string;
    onChange?: (note: Note, opts?: { privateTo?: string }) => void;
  }) {
    this.db = args.db;
    this.now = args.now;
    this.registry = args.registry;
    this.root = args.root;
    this.attachmentsDir = join(args.stateDir, "attachments");
    this.snapshots = join(args.stateDir, "note-pages");
    this.changed = args.onChange ?? (() => {});
    mkdirSync(this.attachmentsDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.snapshots, { recursive: true, mode: 0o700 });
  }

  private iso(): string { return this.now().toISOString(); }

  private load(row: Row | undefined): StoredNote | undefined {
    if (!row) return undefined;
    const { quote_origin, redo_attempt, ...note } = JSON.parse(String(row.doc)) as Note & {
      quote_origin?: StoredNote[typeof origin]; redo_attempt?: string;
    };
    if (!note.user_id && typeof row.user_id === "string" && row.user_id) {
      note.user_id = row.user_id;
    }
    if (note.status === "unresolved" && note.reason === OLD_LOST_PLACE_REASON) note.reason = LOST_PLACE_REASON;
    return { ...note, ...(quote_origin ? { [origin]: quote_origin } : {}), ...(redo_attempt ? { [redoAttempt]: redo_attempt } : {}) };
  }

  get(id: string): Note | undefined {
    return this.load(this.db.prepare("SELECT doc, user_id FROM vault_annotations WHERE annotation_id = ?").get(id) as Row | undefined);
  }

  byKey(key: string): StoredNote | undefined {
    return this.load(this.db.prepare("SELECT doc, user_id FROM vault_annotations WHERE client_key = ?").get(key) as Row | undefined);
  }

  forPath(path: string, userId?: string): Note[] {
    const rows = userId
      ? this.db.prepare(
          "SELECT doc, user_id FROM vault_annotations WHERE path = ? AND (status NOT IN ('draft', 'unresolved') OR user_id = ?) ORDER BY created_at",
        ).all(path, userId) as Row[]
      : this.db.prepare("SELECT doc, user_id FROM vault_annotations WHERE path = ? ORDER BY created_at").all(path) as Row[];
    return rows.map((r) => this.load(r)!);
  }

  forThread(threadId: string): Note[] {
    return (this.db.prepare("SELECT doc, user_id FROM vault_annotations WHERE thread_id = ? ORDER BY created_at").all(threadId) as Row[])
      .map((r) => this.load(r)!);
  }

  unresolved(userId?: string): Note[] {
    const rows = userId
      ? this.db.prepare(
          "SELECT doc, user_id FROM vault_annotations WHERE status = 'failed' OR (status = 'unresolved' AND user_id = ?) ORDER BY updated_at DESC LIMIT 50",
        ).all(userId) as Row[]
      : this.db.prepare(
          "SELECT doc, user_id FROM vault_annotations WHERE status IN ('unresolved', 'failed') ORDER BY updated_at DESC LIMIT 50",
        ).all() as Row[];
    return rows.map((r) => this.load(r)!);
  }

  private save(note: StoredNote, opts?: { privateTo?: string }): Note {
    // Comment sends and Redo compare this version. A new mark in the same
    // millisecond must never replay an earlier, unresolved send (contract #14).
    const now = this.iso();
    note.updated_at = note.updated_at && note.updated_at >= now
      ? new Date(Date.parse(note.updated_at) + 1).toISOString() : now;
    this.db.prepare(
      `INSERT INTO vault_annotations (annotation_id, client_key, path, status, thread_id, user_id, doc, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(annotation_id) DO UPDATE SET path = excluded.path, status = excluded.status,
         thread_id = excluded.thread_id, user_id = excluded.user_id, doc = excluded.doc, updated_at = excluded.updated_at`,
    ).run(note.annotation_id, note.client_key, note.path, note.status, note.thread_id ?? null,
      note.user_id ?? null, JSON.stringify({ ...note, quote_origin: note[origin], redo_attempt: note[redoAttempt] }), note.created_at, note.updated_at);
    this.changed(note, opts);
    return note;
  }

  /** Create or update a draft. Notes already sent cannot be edited. */
  upsert(input: Partial<Note> & {
    client_key: string; path: string; base_instruction?: string; redo?: AnnotationRedo; restore_after?: string;
  }, actor?: Speaker): Note {
    const path = checkRead(this.root, input.path);
    if (typeof input.client_key !== "string" || input.client_key.length < 8 || input.client_key.length > 80) {
      throw new Error("client_key must be 8-80 characters");
    }
    const existing = this.byKey(input.client_key);
    if (existing && actor && existing.user_id && existing.user_id !== actor.id) {
      throw new AnnotationForbiddenError("you cannot edit another user's note");
    }
    if (typeof input.restore_after === "string" && this.byKey(input.restore_after)) {
      throw new AnnotationDraftConflict("The original comment is still on the page.");
    }
    const redo = input.redo;
    const reanchoring = !!redo && existing?.status === "unresolved" && existing.updated_at === redo.from;
    if (redo) {
      if (!existing || existing.path !== path) throw new AnnotationDraftConflict("The comment to redo is no longer on this page.");
      if (typeof redo.from !== "string" || typeof redo.attempt !== "string" || !redo.attempt || redo.attempt.length > 80) {
        throw new AnnotationDraftConflict("The redo request is incomplete.");
      }
      if (!reanchoring && (existing.status !== "draft" || existing[redoAttempt] !== redo.attempt)) {
        throw new AnnotationTextConflict(existing, "This comment changed elsewhere.");
      }
    }
    if (existing && !["draft", "unresolved"].includes(existing.status)) return existing;
    if (existing && input.base_instruction !== undefined && input.base_instruction !== (existing.instruction ?? "")) {
      throw new AnnotationTextConflict(existing);
    }
    const now = this.iso();
    const userId = actor?.id ?? existing?.user_id ?? OWNER_USER_ID;
    const authorName = actor?.name ?? existing?.author_name;
    const replay = redo && !reanchoring ? existing : undefined;
    const place = replay ?? input;
    const anchor = sanitizeAnchor(reanchoring ? place.anchor : place.anchor ?? existing?.anchor);
    const isApp = kindOf(path) === "app";
    const tool = (["select", "pen", "arrow"] as const).includes(place.tool as "pen") ? place.tool! : existing?.tool ?? "select";
    const savedBlob = reanchoring ? place.doc_blob : place.doc_blob ?? existing?.doc_blob;
    const ink = reanchoring ? place.ink : place.ink ?? existing?.ink ?? place.ink;
    if (reanchoring && this.forPath(path, userId).some((note) => note.status === "draft"
      && note.user_id === userId && sameAnnotationPlace({ anchor, ink }, note))) {
      throw new AnnotationDraftConflict("A draft already holds this place.");
    }
    const samePage = !reanchoring && existing?.path === path && existing.doc_blob === savedBlob;
    const priorOrigin = (end: "from" | "to", target?: Target): { kind?: QuoteOrigin; count?: number } => {
      const prior = end === "from" ? existing?.anchor : existing?.anchor?.to;
      const quote = target?.quote;
      if (!quote?.exact) return {};
      if (samePage && prior?.quote?.exact === quote.exact && prior?.card === target?.card) {
        return { kind: existing?.[origin]?.[end], count: existing?.[origin]?.[`${end}Count`] };
      }
      return { kind: "unverified" };
    };
    let from = priorOrigin("from", anchor);
    let to = priorOrigin("to", anchor?.to);
    const isBlock = tool === "select" && anchor?.label && anchor.lines && !anchor.card;
    let block = isBlock && samePage && existing?.anchor?.quote?.exact === anchor.quote?.exact
      ? existing?.[origin]?.block : undefined;
    let docBlob = savedBlob ?? null;
    if (!savedBlob || from.kind === "unverified" || to.kind === "unverified") {
      let raw: Buffer | undefined;
      try { raw = readFileSync(join(this.root, path)); } catch { /* The file can disappear between reads. */ }
      const hash = raw ? sha256(raw) : null;
      docBlob = savedBlob ?? hash;
      if (raw && hash === docBlob) {
        const source = raw.toString("utf8");
        const format = isOrgPath(path) ? "org" : "markdown";
        const cards = isApp
          ? extractSpaceCards(isOpenUiPath(path) ? compileOpenUiSpaceHtml(source) : source)
          : undefined;
        const classify = (target: Target): { kind: QuoteOrigin; count: number } => {
          const plain = cards ? cards.get(target.card ?? "") ?? ""
            : (format === "org" ? projectOrg(source) : project(source)).plain;
          const count = quoteHits(plain, (cards ? spaceNorm : norm)(target.quote!.exact)).length;
          return { kind: count === 1 ? "unique" : "nonunique", count };
        };
        if (from.kind === "unverified") {
          from = classify(anchor!);
          if (isBlock) block = captureBlock(source, anchor!, format);
        }
        if (to.kind === "unverified") to = classify(anchor!.to!);
      }
    }
    const note: StoredNote = {
      annotation_id: existing?.annotation_id ?? `ann-${randomId()}`,
      client_key: input.client_key,
      path,
      doc_blob: docBlob,
      tool,
      ...(anchor ? { anchor } : {}),
      ...(from.kind || to.kind ? { [origin]: { from: from.kind, to: to.kind, fromCount: from.count, toCount: to.count, block } } : {}),
      ...(ink !== undefined ? { ink: sanitizeInk(ink) } : {}),
      instruction: String(input.instruction ?? existing?.instruction ?? "").slice(0, 4000),
      attachment_id: isApp ? null : input.attachment_id ?? (reanchoring ? null : existing?.attachment_id ?? null),
      status: "draft",
      reason: null,
      user_id: userId,
      ...(authorName ? { author_name: authorName } : {}),
      created_at: existing?.created_at ?? now,
      updated_at: existing?.updated_at,
      ...(redo || existing?.[redoAttempt] ? { [redoAttempt]: redo?.attempt ?? existing?.[redoAttempt] } : {}),
    };
    return this.save(note, { privateTo: userId });
  }

  remove(id: string, actor?: { id: string; role: UserRole }): boolean {
    const note = this.get(id);
    if (!note) return false;
    if (actor && note.user_id && note.user_id !== actor.id && actor.role !== "owner") {
      throw new AnnotationForbiddenError("you cannot remove another user's note");
    }
    if (this.retrying.has(id) || !["draft", "unresolved", ...FINAL].includes(note.status)) return false;
    const wasPrivate = note.status === "draft" || note.status === "unresolved";
    this.db.prepare("DELETE FROM vault_annotations WHERE annotation_id = ?").run(id);
    this.changed(
      { ...note, status: "done", reason: "removed" },
      wasPrivate && note.user_id ? { privateTo: note.user_id } : undefined,
    );
    return true;
  }

  saveAttachment(png: Buffer): string {
    if (png.length > 2 * 1024 * 1024) throw new Error("attachment larger than 2 MB");
    if (!(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47)) throw new Error("attachment must be a PNG");
    const id = `att-${sha256(png).slice(0, 20)}`;
    const file = this.attachmentPath(id)!;
    if (!existsSync(file)) writeFileSync(file, png, { mode: 0o600 });
    return id;
  }

  attachmentPath(id: string): string | undefined {
    return /^att-[a-f0-9]{20}$/.test(id) ? join(this.attachmentsDir, `${id}.png`) : undefined;
  }

  attachment(id: string): Buffer | undefined {
    const file = this.attachmentPath(id);
    return file && existsSync(file) ? readFileSync(file) : undefined;
  }

  /**
   * Send the draft notes with these keys to the page's bot. Repeating the same idempotency
   * key returns the first result instead of sending twice.
   */
  send(args: { path: string; keys: string[]; idempotency_key: string; retry_failed_at?: string }, deliver: Deliver, actor?: Speaker): Promise<SendResult> {
    const { retry_failed_at: version } = args;
    const retryKey = version !== undefined && args.keys.length === 1 ? args.keys[0] : undefined;
    if (version !== undefined && !retryKey) throw new Error("retry requires one comment");
    const idemKey = retryKey
      ? `notes-retry:${JSON.stringify([actor?.id, args.path, retryKey, version])}`
      : `notes:${actor?.id ?? "all"}:${args.idempotency_key}`;
    const prior = this.db.prepare("SELECT result FROM vault_idempotency WHERE key = ?").get(idemKey) as Row | undefined;
    if (prior) return Promise.resolve(JSON.parse(String(prior.result)) as SendResult);
    const running = this.inflight.get(idemKey);
    if (running) return running;
    const failed = retryKey ? this.byKey(retryKey) : undefined;
    if (failed && actor && failed.user_id && failed.user_id !== actor.id) {
      throw new AnnotationForbiddenError("you cannot send another user's note again");
    }
    const retry = failed?.status === "failed" && failed.updated_at === version && !this.retrying.has(failed.annotation_id)
      ? failed : undefined;
    if (retry) this.retrying.add(retry.annotation_id);
    const p = this.doSend(args, deliver, idemKey, actor, retry).finally(() => {
      this.inflight.delete(idemKey);
      if (retry) this.retrying.delete(retry.annotation_id);
    });
    this.inflight.set(idemKey, p);
    return p;
  }

  private async doSend(
    args: { path: string; keys: string[]; retry_failed_at?: string }, deliver: Deliver, idemKey: string, actor?: Speaker, retry?: StoredNote,
  ): Promise<SendResult> {
    const path = checkRead(this.root, args.path);
    const notes = args.retry_failed_at !== undefined ? (retry?.path === path ? [retry] : []) : args.keys
      .map((k) => this.byKey(k))
      .filter((n): n is StoredNote => !!n && n.path === path && ["draft", "unresolved"].includes(n.status) && (!actor || !n.user_id || n.user_id === actor.id));
    const bot = this.registry.ownerOf(path);
    const kind = kindOf(path);
    let raw: Buffer | undefined;
    try { raw = readFileSync(join(this.root, path)); } catch { raw = undefined; }
    const source = raw && (kind === "page" || kind === "text") ? raw.toString("utf8") : "";
    const appText = raw?.toString("utf8") ?? "";
    const cards = kind === "app" && notes.some((n) => n.anchor?.card || n.anchor?.to?.card)
      ? extractSpaceCards(isOpenUiPath(path) ? compileOpenUiSpaceHtml(appText) : appText) : undefined;
    const currentBlob = raw ? sha256(raw) : null;
    const sent: Note[] = [];
    const unresolved: Note[] = [];
    for (const note of notes) {
      const resolved = kind === "app" ? this.resolveSpace(note, currentBlob, cards) : this.resolve(note, source, currentBlob);
      if (!resolved) {
        unresolved.push(this.save(
          { ...note, status: "unresolved", reason: LOST_PLACE_REASON },
          note.user_id ? { privateTo: note.user_id } : undefined,
        ));
        if (note.status === "failed") this.changed({ ...note, status: "done", reason: "removed" });
        continue;
      }
      sent.push({ ...note, anchor: resolved });
    }
    let threadId: string | undefined;
    if (sent.length > 0) {
      const text = this.message(path, kind, sent, actor);
      // Named by the page (or card) and its first instruction, so several sends tell apart.
      const allCards = sent.every((n) => n.anchor?.card);
      const page = allCards
        ? (sent[0]!.anchor?.label?.trim() || sent[0]!.anchor?.card || "Space")
        : path.split("/").pop()!.replace(/\.(md|markdown|org)$/i, "");
      const first = sent.map((n) => n.instruction?.trim() ?? "").find(Boolean);
      const title = first ? `${page}: ${first.length > 48 ? `${first.slice(0, 47)}…` : first}` : `Notes on ${page}`;
      const currentSpaceHash = kind === "app" ? spaceHash(this.root, this.spaceRootFor(path)) : null;
      threadId = await deliver(bot, text, title);
      if (currentBlob && source) {
        const snap = join(this.snapshots, currentBlob);
        if (!existsSync(snap)) writeFileSync(snap, source, { mode: 0o600 });
      }
      const at = this.iso();
      for (const n of sent) {
        this.save({
          ...n,
          status: "sent",
          thread_id: threadId,
          bot_id: bot.def.id,
          sent_at: at,
          sent_blob: currentBlob,
          ...(kind === "app" ? { space_hash: currentSpaceHash } : {}),
          reason: null,
        });
      }
    }
    const result: SendResult = {
      ...(threadId ? { thread_id: threadId } : {}), recipient: bot.def.id,
      sent: sent.map((n) => this.get(n.annotation_id)!), unresolved,
    };
    this.db.prepare("INSERT OR IGNORE INTO vault_idempotency (key, result, created_at) VALUES (?, ?, ?)")
      .run(idemKey, JSON.stringify(result), this.iso());
    return result;
  }

  /** Resolve a note against the page as it is now. Undefined means unresolved. */
  private resolveSpace(note: StoredNote, currentBlob: string | null, cards?: Map<string, string>): Note["anchor"] | undefined {
    const a = note.anchor ?? {};
    const matches = (target: Target, end: "from" | "to"): boolean => {
      if (!target.card) return !target.quote?.exact;
      const plain = cards?.get(target.card);
      if (plain === undefined) return false;
      if (!target.quote?.exact) return true;
      const count = note[origin]?.[`${end}Count`];
      if (count === 0) return false;
      const unique = note[origin]?.[end] === "unique";
      return uniqueQuoteOffset(plain, target.quote, spaceNorm, !unique, unique ? 0 : count ?? Infinity) !== undefined;
    };
    if (!currentBlob || !matches(a, "from") || (a.to && !matches(a.to, "to"))) return undefined;
    return { ...a, label: a.label ?? "Whole space" };
  }

  private resolve(note: StoredNote, source: string, currentBlob: string | null): Note["anchor"] | undefined {
    const a = note.anchor ?? {};
    const unchanged = currentBlob !== null && note.doc_blob === currentBlob;
    const hasSavedEnd = a.to?.quote?.exact && note[origin]?.to;
    if (!a.quote?.exact && !hasSavedEnd) {
      if (!unchanged && note.tool === "select" && a.lines && a.label && a.quote?.exact === "") return undefined;
      // Region notes on images and PDFs, or a whole-page note.
      return { ...a, label: a.label ?? (a.page ? `Page ${a.page}` : "Whole page") };
    }
    const format = isOrgPath(note.path) ? "org" : "markdown";
    const locateEnd = (end: "from" | "to", quote: Quote): [number, number] | undefined => {
      const saved = note[origin]?.[end];
      const needsContext = saved === "nonunique" || saved === "unverified";
      // Without a count, older ambiguous and unverified drafts use the stricter rule.
      const count = needsContext ? note[origin]?.[`${end}Count`] ?? Infinity : 0;
      return locate(source, quote, format, needsContext, count);
    };
    let lines = !a.quote?.exact || (unchanged && a.lines) ? a.lines : locateEnd("from", a.quote);
    if (a.quote?.exact && !lines) return undefined;
    const block = note[origin]?.block;
    if (!unchanged && lines && block) {
      lines = [lines[0] - block.before, lines[1] + block.after];
      if (lines[0] < 1 || textHash(sourceSpan(source, lines), format) !== block.hash) return undefined;
    }
    let to = a.to;
    if (to?.quote?.exact) {
      const toLines = unchanged && to.lines ? to.lines : locateEnd("to", to.quote);
      if (!toLines) return undefined;
      to = { ...to, lines: toLines, label: label(toLines, to.quote) };
    }
    return { ...a, lines, label: a.quote?.exact ? label(lines, a.quote) : a.label ?? "Whole page", ...(to ? { to } : {}) };
  }

  private message(path: string, kind: string, notes: Note[], actor?: Speaker): string {
    const drawer = actor?.name ? actor.name : "the owner";
    const lines: NoteLine[] = notes.map((n) => {
      const a = n.anchor ?? {};
      const sketch = kind !== "app" && n.attachment_id ? this.attachmentPath(n.attachment_id) : undefined;
      const extra = [
        !a.to?.card && a.to?.quote?.exact ? `the arrow points at "${a.to.quote.exact.slice(0, 300)}"` : "",
        a.region ? `region on the page (fractions x, y, w, h): ${a.region.map((v) => v.toFixed(2)).join(", ")}` : "",
        sketch && existsSync(sketch) ? `a picture of what ${drawer} drew is at ${sketch}; look at it` : "",
      ].filter(Boolean).join("; ");
      return {
        id: n.annotation_id,
        tool: n.tool,
        ...(a.lines ? { lines: a.lines } : {}),
        ...(a.to?.lines ? { toLines: a.to.lines } : {}),
        ...(a.to?.card ? { toCard: a.to.card, toLabel: a.to.label, toQuote: a.to.quote?.exact } : {}),
        ...(a.page ? { page: a.page } : {}),
        ...(a.card ? { card: a.card } : {}),
        ...(a.card && a.label ? { label: a.label } : {}),
        ...(a.quote?.exact ? { quote: a.quote.exact } : {}),
        instruction: [n.instruction?.trim(), extra ? `(${extra})` : ""].filter(Boolean).join(" "),
      };
    });
    const msg = notesMessage(path, lines, actor);
    if (notes.length > 0 && notes.every((n) => n.anchor?.card)) {
      return `${msg}\n${path} is your space. The notes above are comments on its cards, named by their \`data-card\` ids. Change the cards they name.`;
    }
    if (kind === "app") return `${msg}\n${path} is your space. Address any named cards by their \`data-card\` ids, and any whole-space comments in the space as a whole.`;
    if (kind === "page" || kind === "text") return msg;
    return `${msg}\n${path} is ${kind === "pdf" ? "a PDF" : "an image"}: do not edit it. Answer here, or write a companion page next to it.`;
  }

  private spaceRootFor(path: string): string {
    try {
      const app = findApp(this.root, path);
      if (app?.root) return app.root;
    } catch { /* fall through */ }
    try {
      const bot = this.registry.ownerOf(path);
      const sp = findSpace(this.root, bot);
      if (sp && (path === sp.root || path.startsWith(`${sp.root}/`))) return sp.root;
    } catch { /* fall through */ }
    return dirname(path);
  }

  // ------------------------------------------------------------------ outcomes

  /** A conversation changed state: settle the notes it was handling. */
  onThread(t: EngineThread): void {
    const open = this.forThread(t.id).filter((n) => !FINAL.includes(n.status) && n.status !== "unresolved" && n.status !== "draft");
    if (!open.length) return;
    if (t.state === "working") {
      for (const n of open) if (n.status === "sent") this.save({ ...n, status: "working" });
      return;
    }
    // Only a run that finished after the notes were sent says anything about them.
    const ended = t.lastRunAt ?? t.updatedAt;
    const pending = open.filter((n) => !n.sent_at || ended > n.sent_at);
    if (!pending.length) return;
    if (t.state === "failed") {
      for (const n of pending) this.save({ ...n, status: "failed", reason: t.error ?? "the run did not finish" });
    } else if (t.state === "idle") {
      for (const n of pending) this.save({ ...n, ...this.outcome(n) });
    }
    this.prune(pending.map((n) => n.sent_blob).filter((b): b is string => !!b));
  }

  private outcome(note: Note): { status: NoteStatus; reason: string | null } {
    if (note.space_hash || note.anchor?.card) {
      if (!note.space_hash) return { status: "answered", reason: null };
      const after = spaceHash(this.root, this.spaceRootFor(note.path));
      return { status: after !== note.space_hash ? "applied" : "answered", reason: null };
    }
    const k = kindOf(note.path);
    if (k !== "page" && k !== "text") return { status: "answered", reason: null };
    let after = "";
    try { after = readFileSync(join(this.root, note.path), "utf8"); } catch { return { status: "applied", reason: "the page was moved or deleted" }; }
    const beforeFile = note.sent_blob ? join(this.snapshots, note.sent_blob) : undefined;
    const before = beforeFile && existsSync(beforeFile) ? readFileSync(beforeFile, "utf8") : undefined;
    if (before === undefined) return { status: "done", reason: null };
    if (before === after) return { status: "answered", reason: null };
    if (!note.anchor?.lines) return { status: "applied", reason: null };
    const hunks = diffLines(before, after);
    if (touches(hunks, note.anchor.lines, before, after) || (note.anchor.to?.lines && touches(hunks, note.anchor.to.lines, before, after))) {
      return { status: "applied", reason: null };
    }
    return { status: "answered", reason: "the page changed, but not the marked text" };
  }

  /** Drop page snapshots no open note needs. */
  private prune(candidates?: readonly string[]): void {
    const blobs = candidates && candidates.length ? [...new Set(candidates)] : [];
    if (!blobs.length) return;
    const open = new Set((this.db.prepare(
      "SELECT doc FROM vault_annotations WHERE status IN ('sent', 'working')",
    ).all() as Row[]).map((r) => (JSON.parse(String(r.doc)) as Note).sent_blob).filter(Boolean));
    for (const blob of blobs) {
      if (!open.has(blob)) {
        try { unlinkSync(join(this.snapshots, blob)); } catch { /* already gone */ }
      }
    }
  }
}

export type SendResult = { thread_id?: string; recipient: string; sent: Note[]; unresolved: Note[] };

function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeAnchor(raw: unknown): Note["anchor"] {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as Record<string, any>;
  const lines = (v: unknown): [number, number] | undefined =>
    Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 1) ? [v[0], v[1]] as [number, number] : undefined;
  const quote = (v: any): Quote | undefined => v && typeof v.exact === "string"
    ? { exact: v.exact.slice(0, 4000), ...(typeof v.prefix === "string" ? { prefix: v.prefix.slice(-200) } : {}), ...(typeof v.suffix === "string" ? { suffix: v.suffix.slice(0, 200) } : {}) }
    : undefined;
  const target = (v: any): Target | undefined => v && typeof v === "object"
    ? {
      ...(lines(v.lines) ? { lines: lines(v.lines) } : {}),
      ...(quote(v.quote) ? { quote: quote(v.quote) } : {}),
      ...(typeof v.label === "string" ? { label: v.label.slice(0, 200) } : {}),
      ...(typeof v.card === "string" && /^[a-z0-9-]{1,60}$/.test(v.card) ? { card: v.card } : {}),
    }
    : undefined;
  const region = Array.isArray(a.region) && a.region.length === 4 && a.region.every((n: unknown) => typeof n === "number" && n >= 0 && n <= 1)
    ? a.region as [number, number, number, number] : undefined;
  return {
    ...target(a),
    ...(target(a.to) ? { to: target(a.to) } : {}),
    ...(Number.isInteger(a.page) && a.page >= 1 ? { page: a.page } : {}),
    ...(region ? { region } : {}),
  };
}

function sanitizeInk(raw: unknown): Note["ink"] {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;
  const paths = Array.isArray(r.paths) ? r.paths.filter((p: unknown) => typeof p === "string" && /^[MLCQZmlcqz0-9.,\s-]*$/.test(p)).slice(0, 40).map((p: string) => p.slice(0, 20000)) : [];
  const tip = r.frame?.tip;
  const frame = r.frame && Number.isFinite(r.frame.width) && Number.isFinite(r.frame.height)
    ? { width: Number(r.frame.width), height: Number(r.frame.height),
      ...(Array.isArray(tip) && tip.length === 2 && tip.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
        ? { tip: tip as [number, number] } : {}) }
    : { width: 0, height: 0 };
  return { paths, frame };
}
