/**
 * Full-text search index backed by SQLite FTS5 (ADR 0022).
 *
 * Indexes every file `Vault.files()` returns by path and title, plus body text for
 * `page` and `text` files up to 2 MB. Queries never read from disk; updates, deletes,
 * and moves keep the index in sync incrementally by `rowid`.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { assertNoSymlink } from "./paths.ts";
import { isVisibleVaultFile, kindOf, type FileKind, type Vault } from "./vault.ts";

export const SEARCH_BODY_LIMIT = 2 * 1024 * 1024;
export const SEARCH_MAX_RESULTS = 40;
export const SEARCH_MAX_HITS = 3;
export const SEARCH_EXCERPT_LIMIT = 160;
export const SEARCH_MAX_QUERY_WORDS = 16;
export const SEARCH_MAX_QUERY_CHARS = 512;
export const NO_FTS5_LOG =
  "search: this Node's SQLite has no FTS5, so search runs without its index. Node 22.16 or later has it.";

const FTS5_CREATE_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS vault_search USING fts5(
  path,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
)`;

const ORG_EXT = /\.org$/i;
const ORG_KEYWORD = /^[ \t]*#\+([A-Za-z_][\w-]*):[ \t]*(.*)$/;
const ORG_BEGIN = /^\s*#\+begin_(\w+)(?:\s+(.*))?$/i;
const ORG_END = /^\s*#\+end_(\w+)\s*$/i;
const ORG_PROP_START = /^\s*:properties:\s*$/i;
const ORG_DRAWER_END = /^\s*:end:\s*$/i;
const ORG_PROPERTY = /^\s*:([^:\s][^:]*):\s*(.*)$/;
const ORG_COMMENT = /^\s*#(\s|$)/;
const ORG_TODO_PREFIX = /^(?:TODO|NEXT|WAITING|HOLD|STARTED|SOMEDAY|DONE|CANCELLED|CANCELED)\s+/;
const ORG_PRIORITY_PREFIX = /^\[#[A-Z0-9]\]\s+/;
const ORG_TAGS_SUFFIX = /\s+:[\p{L}\p{N}\p{M}_@#%:]+:\s*$/u;
const MD_HEADING = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/;
const TOKEN_RE = /[\p{L}\p{N}\p{M}]+/gu;
const TOKEN_CHAR_RE = /[\p{L}\p{N}\p{M}]/u;
const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;
const NON_ASCII_RE = /[^\x00-\x7F]/;

export type SearchHit = {
  line: number;
  excerpt: string;
};

export type SearchResult = {
  path: string;
  kind: FileKind;
  match: "name" | "text";
  line?: number;
  excerpt?: string;
  hits?: SearchHit[];
  total_hits?: number;
};

export type SyncStats = {
  indexed: number;
  removed: number;
  read: number;
};

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function fileStem(rel: string): string {
  const base = rel.split("/").pop() ?? rel;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function fold(s: string): string {
  if (!NON_ASCII_RE.test(s)) return s.toLowerCase();
  return s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/**
 * Extract the page's first heading (if any), the 0-based line index of a promoted
 * top-level title line (`# H1` in Markdown or `#+TITLE:` in Org) that renders as the
 * page title rather than inside `.page-body`, and the 0-based line index where body
 * lines start after any front matter / Org file keywords.
 */
export function extractPageHeading(
  rel: string,
  body: string,
  preSplitLines?: readonly string[],
): { heading?: string; titleLineIndex?: number; bodyStartIndex: number } {
  if (kindOf(rel) !== "page" || !body) return { bodyStartIndex: 0 };
  const lines = preSplitLines ?? body.replace(/\r\n?/g, "\n").split("\n");

  if (ORG_EXT.test(rel)) {
    let i = 0;
    // Skip a leading Org-roam / file-level :PROPERTIES: drawer before #+TITLE:.
    while (i < lines.length && (lines[i]!.trim() === "" || ORG_COMMENT.test(lines[i]!))) i++;
    if (i < lines.length && ORG_PROP_START.test(lines[i]!)) {
      let end = i + 1;
      let validProps = true;
      while (end < lines.length && !ORG_DRAWER_END.test(lines[end]!)) {
        if (!ORG_PROPERTY.test(lines[end]!)) { validProps = false; break; }
        end++;
      }
      if (validProps && end < lines.length && ORG_DRAWER_END.test(lines[end]!)) i = end + 1;
    }
    let titleHeading: string | undefined;
    let titleLineIndex: number | undefined;
    while (i < lines.length) {
      const line = lines[i]!;
      const kw = ORG_KEYWORD.exec(line);
      if (kw && !ORG_BEGIN.test(line)) {
        if (!titleHeading && kw[1]!.toUpperCase() === "TITLE") {
          const val = kw[2]!.trim();
          if (val) {
            titleHeading = val;
            titleLineIndex = i;
          }
        }
        i++;
        continue;
      }
      if (line.trim() === "" || ORG_COMMENT.test(line)) {
        i++;
        continue;
      }
      break;
    }
    if (titleHeading) return { heading: titleHeading, titleLineIndex, bodyStartIndex: i };
    let inBlock: string | null = null;
    for (let j = i; j < lines.length; j++) {
      const line = lines[j]!;
      if (inBlock) {
        const em = ORG_END.exec(line);
        if (em && em[1]!.toLowerCase() === inBlock) inBlock = null;
        continue;
      }
      const bm = ORG_BEGIN.exec(line);
      if (bm) { inBlock = bm[1]!.toLowerCase(); continue; }
      const m = /^(\*+)\s+(.+?)\s*$/.exec(line);
      if (!m) continue;
      const raw = m[2]!.replace(ORG_TAGS_SUFFIX, "").trim();
      const isTodo = ORG_TODO_PREFIX.test(raw);
      const cleaned = raw.replace(ORG_TODO_PREFIX, "").replace(ORG_PRIORITY_PREFIX, "").trim();
      if (!cleaned) continue;
      // Only a non-task level-1 heading at the top is promoted to page title.
      const promoted = j === i && m[1]!.length === 1 && !isTodo;
      return { heading: cleaned, ...(promoted ? { titleLineIndex: j } : {}), bodyStartIndex: i };
    }
    return { bodyStartIndex: i };
  }

  // Markdown: skip optional YAML frontmatter, reading `title:` as fallback.
  let start = 0;
  let fmTitle: string | undefined;
  if (lines[0]?.trim() === "---") {
    for (let j = 1; j < lines.length; j++) {
      const trimmed = lines[j]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        start = j + 1;
        break;
      }
      const tm = /^title:\s*(.+?)\s*$/i.exec(lines[j]!);
      if (tm && !fmTitle) {
        fmTitle = tm[1]!.replace(/^["']|["']$/g, "").trim() || undefined;
      }
    }
  }

  let firstNonBlank = start;
  while (firstNonBlank < lines.length && lines[firstNonBlank]!.trim() === "") firstNonBlank++;

  if (firstNonBlank < lines.length) {
    const firstMatch = MD_HEADING.exec(lines[firstNonBlank]!);
    if (firstMatch && firstMatch[1]!.length === 1) {
      const heading = firstMatch[2]!.trim();
      if (heading) return { heading, titleLineIndex: firstNonBlank, bodyStartIndex: start };
    }
  }
  if (fmTitle) return { heading: fmTitle, bodyStartIndex: start };
  for (let j = firstNonBlank; j < lines.length; j++) {
    const m = MD_HEADING.exec(lines[j]!);
    if (m) {
      const heading = m[2]!.trim();
      if (heading) return { heading, bodyStartIndex: start };
    }
  }
  return { bodyStartIndex: start };
}

/** Combine the file's stem and (for a page) its first heading into the indexed `title` column. */
export function buildTitle(rel: string, body: string): string {
  const stem = fileStem(rel);
  const { heading } = extractPageHeading(rel, body);
  if (!heading) return stem;
  if (fold(heading) === fold(stem)) return heading;
  return `${stem} ${heading}`;
}

/**
 * Turn raw user input into a safe FTS5 MATCH expression:
 * split on whitespace, drop words with no letter or digit, keep at most
 * `SEARCH_MAX_QUERY_WORDS` words, quote each word with internal `"` doubled and
 * trailing `*`, joined with `AND`. Returns null for empty queries.
 */
export function buildFtsQuery(raw: string): { fts: string; terms: string[] } | null {
  const clean = raw.replaceAll("\u0000", " ");
  const terms: string[] = [];
  const wordRe = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(clean)) !== null) {
    const w = m[0];
    if (HAS_WORD_CHAR.test(w)) {
      terms.push(w);
      if (terms.length >= SEARCH_MAX_QUERY_WORDS) break;
    }
  }
  if (terms.length === 0) return null;
  const fts = terms.map((w) => `"${w.replaceAll('"', '""')}"*`).join(" AND ");
  return { fts, terms };
}

function queryTerms(terms: string[]): string[][] {
  const out: string[][] = [];
  for (const term of terms) {
    const parts = fold(term).match(/[\p{L}\p{N}\p{M}]+/gu);
    if (parts && parts.length > 0) out.push(parts);
  }
  return out;
}

const LITERAL_SYMBOL_TERM_RE = /[\p{L}\p{N}][+#%:@/]/u;

function queryLiteralTokens(terms: string[]): string[] {
  const out: string[] = [];
  for (const raw of terms) {
    const stripped = raw.replace(/^["']+|["']+$/g, "");
    if (!stripped || !LITERAL_SYMBOL_TERM_RE.test(stripped)) continue;
    const folded = fold(stripped);
    if (folded && !out.includes(folded)) out.push(folded);
  }
  return out;
}

function queryNeedles(terms: string[]): string[] {
  const needles: string[] = [];
  for (const term of terms) {
    const parts = fold(term).match(/[\p{L}\p{N}]+/gu);
    if (!parts) continue;
    for (const p of parts) {
      if (p && !needles.includes(p)) needles.push(p);
    }
  }
  return needles;
}

/** Build an excerpt of at most `maxLen` characters centered around `[matchStart, matchStart + matchLen)`. */
export function excerptAround(rawLine: string, matchStart: number, matchLen: number, maxLen = SEARCH_EXCERPT_LIMIT): string {
  const leadingSpaces = rawLine.length - rawLine.trimStart().length;
  const trimmed = rawLine.trim();
  if (trimmed.length <= maxLen) return trimmed;

  const relStart = Math.max(0, Math.min(trimmed.length, matchStart - leadingSpaces));
  const relEnd = Math.min(trimmed.length, relStart + Math.max(1, matchLen));
  const center = Math.floor((relStart + relEnd) / 2);

  let start = Math.max(0, center - Math.floor(maxLen / 2));
  let end = Math.min(trimmed.length, start + maxLen);
  if (end - start < maxLen) start = Math.max(0, end - maxLen);

  // Ensure the match itself stays inside [start, end).
  if (relStart < start) {
    start = relStart;
    end = Math.min(trimmed.length, start + maxLen);
  } else if (relEnd > end) {
    end = Math.min(trimmed.length, relEnd);
    start = Math.max(0, end - maxLen);
  }

  // Nudge boundaries to whitespace when it keeps the match inside.
  if (start > 0) {
    const sp = trimmed.indexOf(" ", start);
    if (sp >= 0 && sp + 1 <= relStart && sp + 1 - start <= 20) start = sp + 1;
  }
  if (end < trimmed.length) {
    const sp = trimmed.lastIndexOf(" ", end);
    if (sp >= relEnd && end - sp <= 20) end = sp;
  }

  const needLead = start > 0;
  const needTrail = end < trimmed.length;
  const budget = maxLen - (needLead ? 1 : 0) - (needTrail ? 1 : 0);
  if (end - start > budget) {
    if (relEnd <= start + budget) {
      end = start + budget;
    } else if (relStart >= end - budget) {
      start = end - budget;
    } else {
      start = Math.max(0, Math.min(relStart, center - Math.floor(budget / 2)));
      end = Math.min(trimmed.length, start + budget);
    }
  }

  let slice = trimmed.slice(start, end);
  if (needLead) slice = `…${slice.trimStart()}`;
  if (needTrail) slice = `${slice.trimEnd()}…`;
  return slice.length <= maxLen ? slice : slice.slice(0, maxLen);
}

function foldWithMap(s: string): { folded: string; offsets: number[] } {
  if (!NON_ASCII_RE.test(s)) {
    const offsets = Array.from({ length: s.length + 1 }, (_, i) => i);
    return { folded: s.toLowerCase(), offsets };
  }
  let folded = "";
  const offsets: number[] = [];
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const piece = s.slice(i, i + step).normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    for (let k = 0; k < piece.length; k++) offsets.push(i);
    folded += piece;
    i += step;
  }
  offsets.push(s.length);
  return { folded, offsets };
}

function findBodyHits(
  rel: string,
  body: string,
  needles: string[],
  literalTokens: readonly string[] = [],
): { hits: SearchHit[]; total: number } {
  if (!body || (needles.length === 0 && literalTokens.length === 0)) return { hits: [], total: 0 };
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const { titleLineIndex, bodyStartIndex } = extractPageHeading(rel, body, lines);
  const top: { line: number; excerpt: string; score: number }[] = [];
  let total = 0;

  for (let i = bodyStartIndex; i < lines.length; i++) {
    if (i === titleLineIndex) continue;
    const rawLine = lines[i]!;
    if (!rawLine.trim()) continue;
    const foldedLineFast = fold(rawLine);
    let anyPossible = false;
    for (let k = 0; k < literalTokens.length; k++) {
      if (foldedLineFast.includes(literalTokens[k]!)) { anyPossible = true; break; }
    }
    if (!anyPossible) {
      for (let k = 0; k < needles.length; k++) {
        if (foldedLineFast.includes(needles[k]!)) { anyPossible = true; break; }
      }
    }
    if (!anyPossible) continue;
    let firstIdx = -1;
    let firstLen = 0;
    let score = 0;
    if (literalTokens.length > 0) {
      const { folded: foldedLine, offsets } = foldWithMap(rawLine);
      for (const lit of literalTokens) {
        const at = foldedLine.indexOf(lit);
        if (at >= 0) {
          score++;
          const rawStart = offsets[at] ?? at;
          const rawEnd = offsets[Math.min(at + lit.length, offsets.length - 1)] ?? rawStart + lit.length;
          if (firstIdx < 0 || rawStart < firstIdx) {
            firstIdx = rawStart;
            firstLen = Math.max(1, rawEnd - rawStart);
          }
        }
      }
    }
    if (needles.length > 0 && (literalTokens.length === 0 || needles.length > literalTokens.length || score === 0)) {
      TOKEN_RE.lastIndex = 0;
      let matchedCount = 0;
      const seenNeedles = needles.length > 1 ? new Set<string>() : undefined;
      let m: RegExpExecArray | null;
      while ((m = TOKEN_RE.exec(rawLine)) !== null) {
        const tok = fold(m[0]);
        for (const needle of needles) {
          if (tok.startsWith(needle)) {
            if (firstIdx < 0 || m.index < firstIdx) {
              firstIdx = m.index;
              firstLen = m[0].length;
            }
            if (seenNeedles) {
              seenNeedles.add(needle);
            } else {
              matchedCount = 1;
              break;
            }
          }
        }
        if (!seenNeedles && matchedCount > 0) break;
        if (seenNeedles && seenNeedles.size === needles.length) break;
      }
      score += seenNeedles ? seenNeedles.size : matchedCount;
    }
    if (score === 0) continue;

    total++;
    const lineNum = i + 1;
    if (top.length < SEARCH_MAX_HITS || score > top[top.length - 1]!.score) {
      const entry = { line: lineNum, excerpt: excerptAround(rawLine, firstIdx, firstLen), score };
      let pos = top.length;
      while (pos > 0 && top[pos - 1]!.score < score) pos--;
      top.splice(pos, 0, entry);
      if (top.length > SEARCH_MAX_HITS) top.pop();
    }
  }

  return {
    hits: top.map(({ line, excerpt }) => ({ line, excerpt })),
    total,
  };
}

function isAsciiWord(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

function isTokenCharBefore(s: string, idx: number): boolean {
  if (idx <= 0) return false;
  const code = s.charCodeAt(idx - 1);
  if (code < 128) return isAsciiWord(code);
  if (code >= 0xdc00 && code <= 0xdfff && idx >= 2) {
    const hi = s.charCodeAt(idx - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return TOKEN_CHAR_RE.test(s.slice(idx - 2, idx));
    }
  }
  return TOKEN_CHAR_RE.test(s[idx - 1]!);
}

function isTokenCharAt(s: string, idx: number): boolean {
  if (idx >= s.length) return false;
  const code = s.charCodeAt(idx);
  if (code < 128) return isAsciiWord(code);
  if (code >= 0xd800 && code <= 0xdbff && idx + 1 < s.length) {
    const lo = s.charCodeAt(idx + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) {
      return TOKEN_CHAR_RE.test(s.slice(idx, idx + 2));
    }
  }
  return TOKEN_CHAR_RE.test(s[idx]!);
}

function matchesNeedle(folded: string, needle: string): boolean {
  if (!folded) return false;
  let pos = 0;
  while (true) {
    const idx = folded.indexOf(needle, pos);
    if (idx < 0) return false;
    if (idx === 0 || !isTokenCharBefore(folded, idx)) return true;
    pos = idx + 1;
  }
}

function matchesPhrase(folded: string, parts: readonly string[]): boolean {
  if (!folded || parts.length === 0) return false;
  const first = parts[0]!;
  let pos = 0;
  while (true) {
    const idx = folded.indexOf(first, pos);
    if (idx < 0) return false;
    const afterFirst = idx + first.length;
    if (
      (idx === 0 || !isTokenCharBefore(folded, idx))
      && (afterFirst === folded.length || !isTokenCharAt(folded, afterFirst))
    ) {
      let cursor = afterFirst;
      let matched = true;
      for (let i = 1; i < parts.length; i++) {
        TOKEN_RE.lastIndex = cursor;
        const m = TOKEN_RE.exec(folded);
        if (!m) {
          matched = false;
          break;
        }
        const tok = m[0];
        const part = parts[i]!;
        const ok = i === parts.length - 1 ? tok.startsWith(part) : tok === part;
        if (!ok) {
          matched = false;
          break;
        }
        cursor = m.index + tok.length;
      }
      if (matched) return true;
    }
    pos = idx + 1;
  }
}

function matchesTerm(folded: string, parts: readonly string[]): boolean {
  if (parts.length === 1) return matchesNeedle(folded, parts[0]!);
  return matchesPhrase(folded, parts);
}

/**
 * Fallback search used when SQLite has no FTS5: scans `vault.files()` with the same
 * visibility rule, result shape, limit, and names-before-text ordering as the index.
 */
export function scanSearch(
  vault: Vault,
  q: string,
  limit = SEARCH_MAX_RESULTS,
  readFile: (abs: string) => Buffer = (abs) => readFileSync(abs),
  opts?: { exclude?: (rel: string) => boolean; include?: (rel: string) => boolean },
): SearchResult[] {
  const built = buildFtsQuery(q);
  if (!built) return [];
  const terms = queryTerms(built.terms);
  if (terms.length === 0) return [];
  const needles = queryNeedles(built.terms);
  const literalTokens = queryLiteralTokens(built.terms);
  const cap = Math.max(1, Math.min(limit, SEARCH_MAX_RESULTS));
  const nameResults: SearchResult[] = [];
  const textResults: SearchResult[] = [];
  const exclude = opts?.exclude;
  const include = opts?.include;

  for (const f of vault.files()) {
    if (exclude?.(f.path)) continue;
    if (include && !include(f.path)) continue;
    if (nameResults.length >= cap) break;
    const kind = kindOf(f.path);
    const canHaveBody = (kind === "page" || kind === "text") && f.size <= SEARCH_BODY_LIMIT;
    const foldedPath = fold(f.path);

    let bodyLoaded = false;
    let body = "";
    let foldedTitle: string | undefined;
    let foldedBody: string | undefined;
    const loadBody = (): string => {
      if (bodyLoaded) return body;
      bodyLoaded = true;
      if (canHaveBody) {
        try {
          const buf = readFile(join(vault.root, f.path));
          if (buf.length <= SEARCH_BODY_LIMIT) body = buf.toString("utf8");
        } catch {
          /* vanished on disk; match path only */
        }
      }
      return body;
    };

    let nameMatched = true;
    let matched = true;
    for (const term of terms) {
      if (matchesTerm(foldedPath, term)) continue;
      if (!canHaveBody || (kind !== "page" && textResults.length >= cap)) {
        matched = false;
        break;
      }
      const text = loadBody();
      if (kind === "page" && text) {
        foldedTitle ??= fold(buildTitle(f.path, text));
        if (matchesTerm(foldedTitle, term)) continue;
      }
      nameMatched = false;
      if (textResults.length >= cap || !text) {
        matched = false;
        break;
      }
      foldedBody ??= fold(text);
      if (!matchesTerm(foldedBody, term)) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const text = loadBody();
    if (literalTokens.length > 0) {
      foldedBody ??= fold(text);
      const combined = `${foldedPath}\n${foldedTitle ?? ""}\n${foldedBody}`;
      if (!literalTokens.every((lit) => combined.includes(lit))) continue;
    }
    const { hits, total } = findBodyHits(f.path, text, needles, literalTokens);
    const result: SearchResult = hits.length > 0
      ? {
          path: f.path,
          kind,
          match: "text",
          ...(kind === "page" ? { line: hits[0]!.line } : {}),
          excerpt: hits[0]!.excerpt,
          hits,
          total_hits: total,
        }
      : { path: f.path, kind, match: "name" };
    if (nameMatched) nameResults.push(result);
    else textResults.push(result);
  }

  return [...nameResults, ...textResults].slice(0, cap);
}

export class SearchIndex {
  private readonly root: string;
  private readonly db: DatabaseSync;
  private readonly readFile: (abs: string) => Buffer;
  private readonly exclude: (rel: string) => boolean;
  private readonly log: (line: string) => void;
  readonly available: boolean;

  constructor(args: {
    root: string;
    db: DatabaseSync;
    readFile?: (abs: string) => Buffer;
    exclude?: (rel: string) => boolean;
    enabled?: boolean;
    log?: (line: string) => void;
  }) {
    this.root = args.root;
    this.db = args.db;
    this.readFile = args.readFile ?? ((abs) => readFileSync(abs));
    this.exclude = args.exclude ?? (() => false);
    this.log = args.log ?? ((line) => console.warn(line));
    if (args.enabled === false) {
      this.available = false;
      return;
    }
    this.available = this.initFts();
  }

  private initFts(): boolean {
    try {
      const hadSearchFts = !!this.db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_search'",
      ).get();
      this.db.exec(FTS5_CREATE_SQL);
      // Probe the table in case `vault_search` already existed in sqlite_master on a Node without FTS5.
      this.db.prepare("SELECT 1 FROM vault_search LIMIT 1").get();
      if (!hadSearchFts) {
        const hasSearchMeta = !!this.db.prepare("SELECT 1 FROM vault_search_files LIMIT 1").get();
        if (hasSearchMeta) {
          this.db.prepare("DELETE FROM vault_search_files").run();
        }
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no such module:\s*fts5/i.test(msg)) {
        this.log(NO_FTS5_LOG);
      } else {
        this.log(`search: SQLite FTS5 unavailable (${msg.replace(/[\r\n]+/g, " ")}), so search runs without its index. Node 22.16 or later has it.`);
      }
      return false;
    }
  }

  private withSavepoint<T>(name: string, fn: () => T): T {
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const out = fn();
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      return out;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        this.db.exec(`RELEASE SAVEPOINT ${name}`);
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  }

  private isConsistent(): boolean {
    try {
      const metaCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS n FROM vault_search_files").get() as { n: number }).n,
      );
      const ftsCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS n FROM vault_search").get() as { n: number }).n,
      );
      return metaCount === ftsCount;
    } catch {
      return false;
    }
  }

  /**
   * Reconcile the search index with `vault_files`. Only files whose hash differs (or are
   * missing from `vault_search_files`) are read and indexed. Unchanged files are skipped.
   * Rebuilds from `vault_files` automatically if `vault_search` and `vault_search_files` disagree.
   */
  sync(prefetched?: ReadonlyMap<string, { data: Buffer; hash: string }>): SyncStats {
    if (!this.available) return { indexed: 0, removed: 0, read: 0 };
    try {
      readdirSync(this.root);
    } catch {
      return { indexed: 0, removed: 0, read: 0 };
    }
    const needRebuild = !this.isConsistent();
    const tracked = this.db.prepare("SELECT path, hash, size FROM vault_files").all() as {
      path: string; hash: string; size: number;
    }[];
    const indexedRows = needRebuild
      ? []
      : (this.db.prepare("SELECT rowid, path, hash FROM vault_search_files").all() as {
          rowid: number; path: string; hash: string;
        }[]);

    const trackedMap = new Map<string, { hash: string; size: number }>();
    for (const r of tracked) {
      if (!isVisibleVaultFile(r.path, r.size) || this.exclude(r.path)) continue;
      trackedMap.set(r.path, { hash: r.hash, size: r.size });
    }

    const indexedMap = new Map<string, { rowid: number; hash: string }>();
    for (const r of indexedRows) indexedMap.set(r.path, { rowid: Number(r.rowid), hash: r.hash });

    const toRemove: number[] = [];
    for (const [path, info] of indexedMap) {
      if (!trackedMap.has(path)) toRemove.push(info.rowid);
    }

    const toUpsert: { path: string; hash: string; title: string; body: string; oldRowid?: number }[] = [];
    let readCount = 0;
    for (const [path, info] of trackedMap) {
      const existing = indexedMap.get(path);
      if (existing && existing.hash === info.hash) continue;
      let body = "";
      const k = kindOf(path);
      if ((k === "page" || k === "text") && info.size <= SEARCH_BODY_LIMIT) {
        const pre = prefetched?.get(path);
        if (pre && pre.hash === info.hash && pre.data.length <= SEARCH_BODY_LIMIT) {
          body = pre.data.toString("utf8");
        } else {
          try {
            assertNoSymlink(this.root, path);
            const buf = this.readFile(join(this.root, path));
            readCount++;
            if (buf.length <= SEARCH_BODY_LIMIT) body = buf.toString("utf8");
          } catch {
            /* vanished on disk or symlink; index path and stem only */
          }
        }
      }
      toUpsert.push({
        path,
        hash: info.hash,
        title: buildTitle(path, body),
        body,
        ...(existing ? { oldRowid: existing.rowid } : {}),
      });
    }

    if (!needRebuild && toRemove.length === 0 && toUpsert.length === 0) {
      return { indexed: 0, removed: 0, read: 0 };
    }

    const delMeta = this.db.prepare("DELETE FROM vault_search_files WHERE rowid = ?");
    const delFts = this.db.prepare("DELETE FROM vault_search WHERE rowid = ?");
    const insMeta = this.db.prepare("INSERT INTO vault_search_files (path, hash) VALUES (?, ?)");
    const updMeta = this.db.prepare("UPDATE vault_search_files SET hash = ? WHERE rowid = ?");
    const insFts = this.db.prepare("INSERT INTO vault_search (rowid, path, title, body) VALUES (?, ?, ?, ?)");

    this.withSavepoint("search_sync", () => {
      if (needRebuild) {
        this.db.exec("DELETE FROM vault_search; DELETE FROM vault_search_files;");
      }
      for (const rowid of toRemove) {
        delFts.run(rowid);
        delMeta.run(rowid);
      }
      for (const item of toUpsert) {
        if (item.oldRowid !== undefined) {
          delFts.run(item.oldRowid);
          updMeta.run(item.hash, item.oldRowid);
          insFts.run(item.oldRowid, item.path, item.title, item.body);
        } else {
          const res = insMeta.run(item.path, item.hash);
          insFts.run(Number(res.lastInsertRowid), item.path, item.title, item.body);
        }
      }
    });

    return { indexed: toUpsert.length, removed: toRemove.length, read: readCount };
  }

  /** Incrementally index one recorded write from its already-read buffer (zero extra disk reads). */
  upsertFromBuffer(path: string, hash: string, data: Buffer): void {
    if (!this.available) return;
    if (!isVisibleVaultFile(path, data.length) || this.exclude(path)) {
      this.remove(path);
      return;
    }
    const k = kindOf(path);
    const body = (k === "page" || k === "text") && data.length <= SEARCH_BODY_LIMIT
      ? data.toString("utf8")
      : "";
    const title = buildTitle(path, body);

    this.withSavepoint("search_upsert", () => {
      const existing = this.db.prepare("SELECT rowid, hash FROM vault_search_files WHERE path = ?").get(path) as
        { rowid: number; hash: string } | undefined;
      if (existing && existing.hash === hash) return;

      if (existing) {
        const rowid = Number(existing.rowid);
        this.db.prepare("DELETE FROM vault_search WHERE rowid = ?").run(rowid);
        this.db.prepare("INSERT INTO vault_search (rowid, path, title, body) VALUES (?, ?, ?, ?)").run(rowid, path, title, body);
        this.db.prepare("UPDATE vault_search_files SET hash = ? WHERE rowid = ?").run(hash, rowid);
      } else {
        const res = this.db.prepare("INSERT INTO vault_search_files (path, hash) VALUES (?, ?)").run(path, hash);
        this.db.prepare("INSERT INTO vault_search (rowid, path, title, body) VALUES (?, ?, ?, ?)").run(
          Number(res.lastInsertRowid), path, title, body,
        );
      }
    });
  }

  /** Remove one deleted file from the index by `rowid`. */
  remove(path: string): void {
    if (!this.available) return;
    this.withSavepoint("search_remove", () => {
      const existing = this.db.prepare("SELECT rowid FROM vault_search_files WHERE path = ?").get(path) as
        { rowid: number } | undefined;
      if (!existing) return;
      const rowid = Number(existing.rowid);
      this.db.prepare("DELETE FROM vault_search WHERE rowid = ?").run(rowid);
      this.db.prepare("DELETE FROM vault_search_files WHERE rowid = ?").run(rowid);
    });
  }

  /** Move one indexed file to a new path without re-reading it from disk. */
  moved(from: string, to: string): void {
    if (!this.available) return;
    if (from === to) return;
    if (!isVisibleVaultFile(to) || this.exclude(to)) {
      this.remove(from);
      return;
    }
    let needsIndex = false;
    this.withSavepoint("search_move", () => {
      const src = this.db.prepare("SELECT rowid FROM vault_search_files WHERE path = ?").get(from) as
        { rowid: number } | undefined;
      if (!src) {
        needsIndex = true;
        return;
      }
      const srcRowid = Number(src.rowid);
      const ftsRow = this.db.prepare("SELECT body FROM vault_search WHERE rowid = ?").get(srcRowid) as
        { body?: string } | undefined;
      const toKind = kindOf(to);
      const keepBody = toKind === "page" || toKind === "text";
      const body = keepBody ? (ftsRow?.body ?? "") : "";
      const title = buildTitle(to, body);

      const existingTo = this.db.prepare("SELECT rowid FROM vault_search_files WHERE path = ?").get(to) as
        { rowid: number } | undefined;
      if (existingTo) {
        const toRowid = Number(existingTo.rowid);
        this.db.prepare("DELETE FROM vault_search WHERE rowid = ?").run(toRowid);
        this.db.prepare("DELETE FROM vault_search_files WHERE rowid = ?").run(toRowid);
      }
      this.db.prepare("UPDATE vault_search SET path = ?, title = ?, body = ? WHERE rowid = ?").run(to, title, body, srcRowid);
      this.db.prepare("UPDATE vault_search_files SET path = ? WHERE rowid = ?").run(to, srcRowid);
    });
    if (needsIndex) {
      try {
        assertNoSymlink(this.root, to);
        const data = readFileSync(join(this.root, to));
        this.upsertFromBuffer(to, createHash("sha256").update(data).digest("hex"), data);
      } catch {
        /* best effort; next sync catches unreadable or vanished files */
      }
    }
  }

  /** Move all indexed files under `from/` to `to/` without re-reading them from disk. */
  movedFolder(from: string, to: string): void {
    if (!this.available) return;
    if (from === to) return;
    this.withSavepoint("search_move_folder", () => {
      const pattern = `${likeEscape(from)}/%`;
      const rows = this.db.prepare(
        "SELECT path FROM vault_search_files WHERE path LIKE ? ESCAPE '\\'",
      ).all(pattern) as { path: string }[];
      for (const r of rows) {
        this.moved(r.path, to + r.path.slice(from.length));
      }
    });
  }

  /** Ranked search over the FTS5 index; never reads files from disk. */
  search(q: string, limit = SEARCH_MAX_RESULTS): SearchResult[] {
    if (!this.available) return [];
    const built = buildFtsQuery(q);
    if (!built) return [];
    const cap = Math.max(1, Math.min(limit, SEARCH_MAX_RESULTS));
    const literalTokens = queryLiteralTokens(built.terms);
    const fetchLimit = literalTokens.length > 0 ? Math.min(cap * 6, 300) : cap;
    const rows = this.db.prepare(
      `SELECT path, title, body, bm25(vault_search, 10.0, 20.0, 1.0) AS score
       FROM vault_search
       WHERE vault_search MATCH ?
       ORDER BY score, path
       LIMIT ?`,
    ).all(built.fts, fetchLimit) as { path: string; title: string; body: string; score: number }[];

    const needles = queryNeedles(built.terms);
    const out: SearchResult[] = [];
    for (const r of rows) {
      if (out.length >= cap) break;
      if (literalTokens.length > 0) {
        const combined = fold(`${r.path}\n${r.title}\n${r.body}`);
        if (!literalTokens.every((lit) => combined.includes(lit))) continue;
      }
      const kind = kindOf(r.path);
      const { hits, total } = findBodyHits(r.path, r.body, needles, literalTokens);
      if (hits.length > 0) {
        out.push({
          path: r.path,
          kind,
          match: "text",
          ...(kind === "page" ? { line: hits[0]!.line } : {}),
          excerpt: hits[0]!.excerpt,
          hits,
          total_hits: total,
        });
      } else {
        out.push({ path: r.path, kind, match: "name" });
      }
    }
    return out;
  }
}
