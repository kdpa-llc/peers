/**
 * Org-mode parser for vault pages, producing the same block tree as `markdown.ts`, so the
 * page view, marks, notes and change bars work the same on `.org` files (Emacs vaults).
 *
 * Like the Markdown parser it never produces HTML and has no DOM or Node imports; every
 * block carries its 1-based source line range.
 *
 * Supported: `#+TITLE`, `#+FILETAGS` and other `#+KEY:` lines at the top; headings with TODO
 * keywords, priorities and tags; property and other drawers; SCHEDULED, DEADLINE and CLOSED
 * lines; paragraphs; ordered and unordered lists with checkboxes and `term :: description`;
 * tables; `#+BEGIN_SRC`, `EXAMPLE`, `QUOTE`, `VERSE` and other blocks; `:` fixed-width lines;
 * horizontal rules; comments; `*bold*`, `/italic/`, `_underline_`, `+strike+`, `=verbatim=`,
 * `~code~`; `[[link][label]]`, `[[link]]` and bare URLs; `file:` links to vault files and
 * images.
 */
import { classifyHref, plainText, slugify, type Lines, type MdBlock, type MdDocument, type MdInline, type MdListItem } from "./markdown.ts";

/** Keywords that count as tasks when a file declares none with `#+TODO:` / `#+SEQ_TODO:` / `#+TYP_TODO:`. */
export const DEFAULT_TODO = ["TODO", "NEXT", "WAITING", "HOLD", "STARTED", "SOMEDAY"];
export const DEFAULT_DONE = ["DONE", "CANCELLED", "CANCELED"];

const HEADING = /^(\*+)\s+(.*?)\s*$/;
const KEYWORD = /^[ \t]*#\+([A-Za-z_][\w-]*):[ \t]*(.*)$/;
const TODO_DIRECTIVE = /^[ \t]*#\+(?:TODO|SEQ_TODO|TYP_TODO):[ \t]*(.*)$/i;
const BEGIN = /^\s*#\+begin_([A-Za-z0-9_-]+)(?:\s+(.*))?$/i;
const END = /^\s*#\+end_([A-Za-z0-9_-]+)\s*$/i;
const DYN_BEGIN = /^\s*#\+begin:(?:\s+.*|\s*)$/i;
const DYN_END = /^\s*#\+end:\s*$/i;
const DRAWER = /^\s*:([A-Za-z][\w-]*):\s*$/;
const DRAWER_END = /^\s*:end:\s*$/i;
const PROPERTY = /^\s*:([^:\s][^:]*):\s*(.*)$/;
const PLANNING = /^\s*(?:(SCHEDULED|DEADLINE|CLOSED):\s*([<[][^>\]]*[>\]])\s*)+$/;
const LIST = /^(\s*)([-+]|\d+[.)]|\*(?=\s))(?:\s+(.*))?$/;
const TABLE = /^\s*\|/;
const HR = /^\s*-{5,}\s*$/;
const FIXED = /^\s*:(\s|$)/;
const COMMENT = /^\s*#(\s|$)/;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
const MAX_QUOTE_DEPTH = 16;

export function isOrgPath(path: string): boolean {
  return /\.org$/i.test(path);
}

/** Strip Org fast-selection key and logging suffixes like `(t)`, `(w@/!)`, `(!)`. */
function stripKeywordSuffix(token: string): string {
  const paren = token.indexOf("(");
  if (paren < 0) return token;
  return token.endsWith(")") ? token.slice(0, paren) : token;
}

/** Split one `#+TODO:` value into raw tokens, preserving `|` outside `(...)` as a separator token. */
function tokenizeTodoValue(rawValue: string): string[] {
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  for (const chunk of trimmed.split(/\s+/)) {
    if (!chunk) continue;
    if (chunk === "|" || !chunk.includes("|")) {
      out.push(chunk);
      continue;
    }
    let start = 0;
    let close = chunk.indexOf(")");
    for (let k = 0; k < chunk.length; k++) {
      const ch = chunk[k];
      if (ch === "(" && close >= 0) {
        if (close <= k) close = chunk.indexOf(")", k + 1);
        if (close > k) {
          k = close;
          continue;
        }
      }
      if (ch === "|") {
        if (k > start) out.push(chunk.slice(start, k));
        out.push("|");
        start = k + 1;
      }
    }
    if (start < chunk.length) out.push(chunk.slice(start));
  }
  return out;
}

function parseTodoDirective(rawValue: string): { open: string[]; done: string[] } {
  const tokens = tokenizeTodoValue(rawValue);
  if (!tokens.length) return { open: [], done: [] };
  const barIndex = tokens.indexOf("|");
  if (barIndex >= 0) {
    const open = tokens.slice(0, barIndex).map(stripKeywordSuffix).filter(Boolean);
    const done = tokens.slice(barIndex + 1).filter((t) => t !== "|").map(stripKeywordSuffix).filter(Boolean);
    return { open, done };
  }
  const all = tokens.map(stripKeywordSuffix).filter(Boolean);
  if (!all.length) return { open: [], done: [] };
  // Without `|`, Org treats the last keyword in the sequence as closed.
  return { open: all.slice(0, -1), done: [all[all.length - 1]!] };
}

/**
 * Collect effective Org TODO keywords for a file from `#+TODO:`, `#+SEQ_TODO:` and
 * `#+TYP_TODO:` directives outside blocks, drawers and comments. Any valid declaration
 * overrides `DEFAULT_TODO` / `DEFAULT_DONE`; when none exist, defaults apply.
 */
function* orgSequences(lines: readonly string[]): Generator<{ open: string[]; done: string[]; directive?: number }> {
  let hasDeclared = false;

  let activeBlock: string | null = null;
  let drawerScan = -1;
  let dynScan = -1;

  const lineAt = (idx: number): string => {
    const raw = lines[idx]!;
    return raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  };

  /** First index > `from` that is `:END:` or a heading (or `lines.length`), amortized O(1). */
  const findDrawerStop = (from: number): number => {
    if (drawerScan <= from) {
      let k = from + 1;
      while (k < lines.length) {
        const l = lineAt(k);
        if (DRAWER_END.test(l) || HEADING.test(l)) break;
        k++;
      }
      drawerScan = k;
    }
    return drawerScan;
  };

  /** First index > `from` that is `#+END:` or a heading (or `lines.length`), amortized O(1). */
  const findDynStop = (from: number): number => {
    if (dynScan <= from) {
      let k = from + 1;
      while (k < lines.length) {
        const l = lineAt(k);
        if (DYN_END.test(l) || HEADING.test(l)) break;
        k++;
      }
      dynScan = k;
    }
    return dynScan;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lineAt(i);

    if (activeBlock !== null) {
      const em = END.exec(line);
      if (em && em[1]!.toLowerCase() === activeBlock) activeBlock = null;
      i++;
      continue;
    }

    const bm = BEGIN.exec(line);
    if (bm) {
      activeBlock = bm[1]!.toLowerCase();
      i++;
      continue;
    }

    if (DYN_BEGIN.test(line)) {
      const stop = findDynStop(i);
      if (stop < lines.length && DYN_END.test(lineAt(stop))) {
        i = stop + 1;
        continue;
      }
      i++;
      continue;
    }

    const dm = DRAWER.exec(line);
    if (dm && !DRAWER_END.test(line)) {
      const stop = findDrawerStop(i);
      if (stop < lines.length && DRAWER_END.test(lineAt(stop))) {
        i = stop + 1;
        continue;
      }
      // Unclosed :PROPERTIES: drawer: skip only its contiguous property rows.
      if (dm[1]!.toUpperCase() === "PROPERTIES") {
        let j = i + 1;
        while (j < lines.length && PROPERTY.test(lineAt(j))) j++;
        i = j;
        continue;
      }
      i++;
      continue;
    }

    const tm = TODO_DIRECTIVE.exec(line);
    if (tm) {
      const parsed = parseTodoDirective(tm[1]!);
      if (parsed.open.length || parsed.done.length) {
        hasDeclared = true;
        yield { ...parsed, directive: i };
      }
    }
    i++;
  }

  if (!hasDeclared) yield { open: DEFAULT_TODO, done: DEFAULT_DONE };
}

/** Reading, choosing a state and appending all use the same file-wide vocabulary. */
export function orgKeywords(lines: readonly string[]): { open: string[]; done: string[] } {
  const open = new Set<string>(), done = new Set<string>();
  for (const seq of orgSequences(lines)) {
    for (const word of seq.open) open.add(word);
    for (const word of seq.done) done.add(word);
  }
  for (const word of done) open.delete(word);
  return { open: [...open], done: [...done] };
}

/** #25. A closing state from another sequence can have a different meaning. */
export function orgCompletionKeyword(lines: readonly string[], current: string): string | undefined {
  const choices = new Set<string | undefined>();
  for (const seq of orgSequences(lines)) {
    if (seq.done.includes(current)) return undefined;
    if (seq.open.includes(current)) choices.add(seq.done[0]);
  }
  return choices.size === 1 ? choices.values().next().value : undefined;
}

/** Metadata belongs to this heading only. Keep task indexing and edits on the same rows. */
export function* orgHeadingMetadata(blocks: readonly MdBlock[], index: number) {
  for (let j = index + 1; j < blocks.length; j++) {
    const b = blocks[j]!;
    if (b.t !== "planning" && b.t !== "drawer") break;
    yield b;
  }
}

type HeadingContext = { blocks: readonly MdBlock[]; index: number; limit: number };

/** The containing block list and the last permissible physical line (one-based).
 * A quote's closing delimiter always belongs to its parent. */
export function orgHeadingContext(blocks: readonly MdBlock[], line: number, limit: number): HeadingContext | undefined {
  for (let index = 0; index < blocks.length; index++) {
    const b = blocks[index]!;
    if (b.line[0] > line) break;
    if (b.line[1] < line) continue;
    if (b.t === "heading" && b.line[0] === line) return { blocks, index, limit };
    if (b.t === "quote" || b.t === "callout") {
      return orgHeadingContext(b.c, line, Math.min(limit, b.line[1] - 1));
    }
  }
  return undefined;
}

/** #25. Both the preview and the write use parsed siblings. Stars inside
 * a literal block are content. A workflow declaration can occur anywhere
 * in the file and must survive deletion of a nearby heading. */
export function orgSubtreeInfo(lines: readonly string[], startIdx: number, blocks: readonly MdBlock[]) {
  const ctx = orgHeadingContext(blocks, startIdx + 1, lines.length);
  if (!ctx || ctx.limit <= startIdx) return undefined;
  const heading = ctx.blocks[ctx.index]!;
  if (heading.t !== "heading") return undefined;
  const depth = heading.orgDepth ?? heading.level;
  let endIdx = ctx.limit - 1;
  const children = new Set<number>();
  for (let j = ctx.index + 1; j < ctx.blocks.length; j++) {
    const b = ctx.blocks[j]!;
    if (b.t !== "heading") continue;
    if ((b.orgDepth ?? b.level) <= depth) {
      endIdx = b.line[0] - 2;
      break;
    }
    children.add(b.line[0] - 1);
  }
  const keep = new Set<number>();
  for (const { directive } of orgSequences(lines)) {
    if (directive !== undefined && directive > startIdx && directive <= endIdx) keep.add(directive);
  }
  let bodyStart = startIdx + 1;
  for (const b of orgHeadingMetadata(ctx.blocks, ctx.index)) {
    // An unterminated property drawer may contain prose. Count it for review.
    if (b.line[0] !== bodyStart + 1 || (b.t === "drawer" && !DRAWER_END.test(lines[b.line[1] - 1]!))) break;
    bodyStart = b.line[1];
  }
  let bodyLines = 0;
  for (let i = bodyStart; i <= endIdx; i++) {
    if (lines[i]!.trim() && !children.has(i) && !keep.has(i)) bodyLines++;
  }
  return { endIdx, childHeadings: children.size, bodyLines, keep };
}

/** An indented Org delimiter or directive is never a checkbox continuation. */
export function orgListBoundary(line: string): boolean {
  return BEGIN.test(line) || END.test(line) || KEYWORD.test(line);
}

export function parseOrg(source: string): MdDocument {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const { open: todo, done } = orgKeywords(lines);
  const blocks: MdBlock[] = [];
  const props: [string, string][] = [];
  let title: string | undefined;
  let tags: string[] | undefined;
  let i = 0;

  // Skip leading blank lines and comments before an optional file-level :PROPERTIES: drawer.
  while (i < lines.length && (lines[i]!.trim() === "" || COMMENT.test(lines[i]!))) i++;

  let fmStart = 0;
  let sawLeadingDrawer = false;
  const leading = i < lines.length ? DRAWER.exec(lines[i]!) : null;
  if (leading && !DRAWER_END.test(lines[i]!) && leading[1]!.toUpperCase() === "PROPERTIES") {
    let end = i + 1;
    let validProps = true;
    while (end < lines.length && !DRAWER_END.test(lines[end]!) && !HEADING.test(lines[end]!)) {
      const raw = lines[end]!;
      if (!PROPERTY.test(raw) || /^\s*:properties:\s*$/i.test(raw)) {
        validProps = false;
        break;
      }
      end++;
    }
    if (validProps && end < lines.length && DRAWER_END.test(lines[end]!)) {
      const drawerProps: [string, string][] = [];
      for (const raw of lines.slice(i + 1, end)) {
        const m = PROPERTY.exec(raw);
        if (m) drawerProps.push([m[1]!, m[2]!.trim()]);
      }
      blocks.push({ t: "drawer", name: "PROPERTIES", props: drawerProps, line: [i + 1, end + 1] });
      i = end + 1;
      sawLeadingDrawer = true;
      fmStart = i;
    }
  }

  // File keywords at the top (before the first heading or text).
  let firstKeyword = -1;
  while (i < lines.length) {
    const line = lines[i]!;
    const k = KEYWORD.exec(line);
    if (k && !BEGIN.test(line) && !DYN_BEGIN.test(line) && !DYN_END.test(line)) {
      if (firstKeyword < 0) firstKeyword = i;
      const key = k[1]!.toUpperCase();
      const value = k[2]!.trim();
      if (key === "TITLE") title = value;
      else if (key === "FILETAGS") {
        const next = value.split(/[:\s]+/).map((t) => t.trim()).filter(Boolean);
        tags = [...new Set([...(tags ?? []), ...next])];
      }
      else if (key === "TODO" || key === "SEQ_TODO" || key === "TYP_TODO") {
        // Already collected file-wide by orgKeywords().
      } else props.push([key.toLowerCase(), value]);
      i++;
      continue;
    }
    if (line.trim() === "" || COMMENT.test(line)) { i++; continue; }
    break;
  }
  if (props.length || tags?.length) {
    const startLine = sawLeadingDrawer && firstKeyword >= 0 ? firstKeyword + 1 : fmStart + 1;
    blocks.push({
      t: "frontmatter",
      props: [...(tags?.length ? [["tags", tags.join(", ")] as [string, string]] : []), ...props],
      line: [startLine, Math.max(startLine, i)],
    });
  }
  blocks.push(...new Parser(lines, { todo, done }).blocks(i, lines.length));
  return { blocks, ...(title ? { title } : {}), ...(tags?.length ? { tags } : {}) };
}

class Parser {
  private readonly lines: string[];
  private readonly todo: ReadonlySet<string>;
  private readonly done: ReadonlySet<string>;
  private readonly depth: number;
  private readonly ids = new Map<string, number>();

  constructor(lines: string[], kw: { todo: Iterable<string>; done: Iterable<string> }, depth = 0) {
    this.lines = lines;
    this.todo = kw.todo instanceof Set ? kw.todo : new Set(kw.todo);
    this.done = kw.done instanceof Set ? kw.done : new Set(kw.done);
    this.depth = depth;
  }

  private id(text: string): string {
    const base = slugify(text);
    const n = this.ids.get(base) ?? 0;
    this.ids.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  }

  /** Blocks for lines [from, to), 0-based indexes; line numbers in the output are 1-based. */
  blocks(from: number, to: number, inList = false): MdBlock[] {
    const out: MdBlock[] = [];
    const L = this.lines;
    const findDrawerStop = (start: number, isProperties: boolean): number => {
      let k = start + 1;
      while (k < to && !DRAWER_END.test(L[k]!) && !HEADING.test(L[k]!)) {
        if (!isProperties && DRAWER.test(L[k]!)) break;
        if (isProperties && /^\s*:(?:PROPERTIES|LOGBOOK):\s*$/i.test(L[k]!)) break;
        k++;
      }
      return k;
    };
    let i = from;
    while (i < to) {
      const line = L[i]!;
      if (line.trim() === "" || COMMENT.test(line) || (KEYWORD.test(line) && !BEGIN.test(line))) { i++; continue; }

      const h = !inList ? HEADING.exec(line) : null;
      if (h) {
        out.push(this.heading(h[1]!.length, h[2]!, i));
        i++;
        continue;
      }

      if (PLANNING.test(line)) {
        const items = [...line.matchAll(/(SCHEDULED|DEADLINE|CLOSED):\s*([<[][^>\]]*[>\]])/g)].map((m) => ({ kind: m[1]!, date: m[2]!.slice(1, -1) }));
        out.push({ t: "planning", items, line: [i + 1, i + 1] });
        i++;
        continue;
      }

      const d = DRAWER.exec(line);
      if (d && !DRAWER_END.test(line)) {
        // A drawer belongs to this heading. Never borrow a later task's or
        // later drawer's :END: or merge its properties into the current task.
        const name = d[1]!.toUpperCase();
        const end = findDrawerStop(i, name === "PROPERTIES");
        const closed = end < to && DRAWER_END.test(L[end]!);
        let stop = closed ? end : i + 1;
        if (!closed && name === "PROPERTIES") {
          // Keep only the contiguous property rows. Prose after an omitted
          // terminator still belongs in the readable body of the note.
          while (stop < to && PROPERTY.test(L[stop]!)) stop++;
        }
        if (closed || stop > i + 1) {
          const props: [string, string][] = [];
          for (const raw of L.slice(i + 1, stop)) {
            const m = PROPERTY.exec(raw);
            if (m) props.push([m[1]!, m[2]!.trim()]);
            else if (raw.trim()) props.push(["", raw.trim()]);
          }
          const next = closed ? stop + 1 : stop;
          out.push({ t: "drawer", name, props, line: [i + 1, next] });
          i = next;
          continue;
        }
      }

      const b = BEGIN.exec(line);
      if (b) {
        const kind = b[1]!.toLowerCase();
        const end = this.find(i + 1, to, (l) => {
          const em = END.exec(l);
          return !!em && em[1]!.toLowerCase() === kind;
        });
        const stop = end >= 0 ? end : to;
        const body = L.slice(i + 1, stop);
        if (kind === "comment") {
          // Org comment blocks stay hidden, matching `# ...` comment lines.
        } else if (kind === "quote" || kind === "verse" || kind === "center") {
          const c = this.depth < MAX_QUOTE_DEPTH
            ? this.blocksOf(body, i + 1)
            : (() => {
                const text = body.map((l) => l.trim()).filter(Boolean).join("\n");
                return text ? [{ t: "para" as const, c: parseOrgInline(text), line: [i + 2, Math.max(i + 2, stop)] as Lines }] : [];
              })();
          out.push({ t: "quote", c, line: [i + 1, Math.min(stop + 1, to)] });
        } else {
          const lang = kind === "src" ? (b[2] ?? "").trim().split(/\s+/)[0] ?? "" : kind === "example" ? "" : kind;
          out.push({ t: "code", lang, v: dedent(body).join("\n"), line: [i + 1, Math.min(stop + 1, to)] });
        }
        i = stop + 1;
        continue;
      }

      if (HR.test(line)) { out.push({ t: "hr", line: [i + 1, i + 1] }); i++; continue; }

      if (FIXED.test(line)) {
        let j = i;
        while (j < to && FIXED.test(L[j]!)) j++;
        out.push({ t: "code", lang: "", v: L.slice(i, j).map((l) => l.replace(/^\s*:\s?/, "")).join("\n"), line: [i + 1, j] });
        i = j;
        continue;
      }

      if (TABLE.test(line)) {
        let j = i;
        while (j < to && TABLE.test(L[j]!)) j++;
        out.push(this.table(i, j));
        i = j;
        continue;
      }

      const li = LIST.exec(line);
      if (li && !(li[2] === "*" && li[1] === "")) {
        const j = this.listEnd(i, to, li[1]!.length);
        out.push(this.list(i, j, li[1]!.length));
        i = j;
        continue;
      }

      // Paragraph: until a blank line or anything that starts another block.
      let j = i + 1;
      while (j < to && L[j]!.trim() !== "" && !this.startsBlock(L[j]!, inList)) j++;
      const text = L.slice(i, j).map((l) => l.trim()).join("\n");
      out.push({ t: "para", c: parseOrgInline(text), line: [i + 1, j] });
      i = j;
    }
    return out;
  }

  private blocksOf(lines: string[], offset: number): MdBlock[] {
    const sub = new Parser(lines, { todo: this.todo, done: this.done }, this.depth + 1);
    return sub.blocks(0, lines.length).map((b) => shift(b, offset));
  }

  private startsBlock(line: string, inList: boolean): boolean {
    return (!inList && HEADING.test(line)) || BEGIN.test(line) || DRAWER.test(line) || PLANNING.test(line) ||
      TABLE.test(line) || HR.test(line) || FIXED.test(line) || (LIST.test(line) && !/^\*/.test(line)) ||
      COMMENT.test(line) || (KEYWORD.test(line) && !BEGIN.test(line));
  }

  private find(from: number, to: number, test: (l: string) => boolean): number {
    for (let j = from; j < to; j++) if (test(this.lines[j]!)) return j;
    return -1;
  }

  private heading(level: number, rest: string, i: number): MdBlock {
    let text = rest;
    let todo: string | undefined;
    let done = false;
    const first = /^(\S+)(?:\s+(.*))?$/.exec(text);
    if (first && (this.todo.has(first[1]!) || this.done.has(first[1]!))) {
      todo = first[1]!;
      done = this.done.has(todo);
      text = first[2] ?? "";
    }
    let priority: string | undefined;
    const pr = /^\[#([A-Z0-9])\]\s*(.*)$/.exec(text);
    if (pr) { priority = pr[1]; text = pr[2]!; }
    let tags: string[] | undefined;
    const tg = /^(.*?)\s+(:[\p{L}\p{N}\p{M}_@#%:]+:)\s*$/u.exec(text);
    if (tg) { text = tg[1]!; tags = tg[2]!.split(":").filter(Boolean); }
    const c = parseOrgInline(text);
    return {
      t: "heading", level: Math.min(6, level), c, id: this.id(plainText(c)), line: [i + 1, i + 1],
      // A deeper section still renders as h6 but is a distinct Org subtree.
      ...(level > 6 ? { orgDepth: level } : {}),
      ...(todo ? { todo, done } : {}), ...(priority ? { priority } : {}), ...(tags ? { tags } : {}),
    };
  }

  private table(from: number, to: number): MdBlock {
    const rows = this.lines.slice(from, to);
    const cells = (l: string): string[] => splitOrgTableRow(l);
    const isRule = (l: string): boolean => /^\s*\|-/.test(l);
    const dataRows = rows.map((text, i) => ({ text, line: from + i + 1 })).filter((row) => !isRule(row.text));
    const hasHead = rows.length > 1 && !isRule(rows[0]!) && isRule(rows[1]!);
    const head = hasHead ? cells(rows[0]!) : [];
    const bodyRows = hasHead ? dataRows.slice(1) : dataRows;
    const body = bodyRows.map((row) => cells(row.text));
    const width = Math.max(head.length, ...body.map((r) => r.length));
    const pad = (r: string[]): string[] => [...r, ...Array(Math.max(0, width - r.length)).fill("")];
    return {
      t: "table",
      align: Array(width).fill(null),
      head: hasHead ? pad(head).map(parseOrgInline) : [],
      rows: body.map((r) => pad(r).map(parseOrgInline)),
      ...(hasHead ? { headLine: from + 1 } : {}),
      rowLines: bodyRows.map((row) => row.line),
      line: [from + 1, to],
    };
  }

  /** A list continues while lines are blank, deeper, or items at the same indent. */
  private listEnd(from: number, to: number, indent: number): number {
    let j = from + 1;
    let lastContent = from;
    while (j < to) {
      const l = this.lines[j]!;
      if (l.trim() === "") { j++; continue; }
      const ind = l.length - l.trimStart().length;
      if (HEADING.test(l)) break;
      const item = LIST.exec(l);
      if (ind > indent || (ind === indent && item && !(item[2] === "*" && item[1] === ""))) { lastContent = j; j++; continue; }
      break;
    }
    return lastContent + 1;
  }

  private list(from: number, to: number, indent: number): MdBlock {
    const items: MdListItem[] = [];
    const first = LIST.exec(this.lines[from]!)!;
    const ordered = /\d/.test(first[2]!);
    let j = from;
    while (j < to) {
      const m = LIST.exec(this.lines[j]!);
      const ind = this.lines[j]!.length - this.lines[j]!.trimStart().length;
      if (!m || ind !== indent) { j++; continue; }
      // The item runs until the next item at this indent.
      let k = j + 1;
      while (k < to) {
        const n = LIST.exec(this.lines[k]!);
        const nind = this.lines[k]!.length - this.lines[k]!.trimStart().length;
        if (n && nind === indent && this.lines[k]!.trim() !== "") break;
        k++;
      }
      let rest = m[3] ?? "";
      let task: boolean | null = null;
      const box = /^\[([ Xx-])\]\s*(.*)$/.exec(rest);
      if (box) { task = box[1] === "X" || box[1] === "x"; rest = box[2]!; }
      const desc = /^(.*?)\s+::\s+(.*)$/.exec(rest);
      const head: MdInline[] = desc
        ? [{ t: "strong", c: parseOrgInline(desc[1]!) }, { t: "text", v: " — " }, ...parseOrgInline(desc[2]!)]
        : parseOrgInline(rest);
      // Continuation lines of the item's first paragraph, then nested blocks.
      let p = j + 1;
      const more: string[] = [];
      while (p < k && this.lines[p]!.trim() !== "" && !LIST.test(this.lines[p]!) && !this.startsBlock(this.lines[p]!, true)) {
        more.push(this.lines[p]!.trim());
        p++;
      }
      const c: MdBlock[] = [{
        t: "para",
        c: more.length ? [...head, { t: "text", v: " " }, ...parseOrgInline(more.join("\n"))] : head,
        line: [j + 1, p],
      }];
      if (p < k) c.push(...this.blocks(p, k, true));
      items.push({ task, c, line: [j + 1, lastNonBlank(this.lines, j, k) + 1] });
      j = k;
    }
    return { t: "list", ordered, start: ordered ? Number.parseInt(first[2]!, 10) || 1 : 1, items, line: [from + 1, to] };
  }
}

function lastNonBlank(lines: string[], from: number, to: number): number {
  for (let j = to - 1; j > from; j--) if (lines[j]!.trim() !== "") return j;
  return from;
}

function dedent(lines: string[]): string[] {
  const indents = lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length);
  const n = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(n));
}

function splitOrgTableRow(line: string): string[] {
  const s = line.trim().replace(/^\|/, "").replace(/\|\s*$/, "");
  const out: string[] = [];
  let cell = "";
  let codeMark = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (codeMark) {
      cell += ch;
      if (ch === codeMark && !/\s/.test(s[i - 1] ?? "") && (i + 1 === s.length || POST.test(s[i + 1]!) || s[i + 1] === "|")) {
        codeMark = "";
      }
      continue;
    }
    if (s.startsWith("[[", i)) {
      const scanned = scanOrgLink(s, i);
      if (scanned) {
        cell += s.slice(i, scanned.end);
        i = scanned.end - 1;
        continue;
      }
    }
    if ((ch === "=" || ch === "~") && (i === 0 || PRE.test(s[i - 1]!) || s[i - 1] === "|") && s[i + 1] && !/\s/.test(s[i + 1]!)) {
      codeMark = ch;
      cell += ch;
      continue;
    }
    if (ch === "|") {
      out.push(cell.trim());
      cell = "";
      continue;
    }
    cell += ch;
  }
  out.push(cell.trim());
  return out;
}

function shift(b: MdBlock, offset: number): MdBlock {
  const line: Lines = [b.line[0] + offset, b.line[1] + offset];
  if (b.t === "quote" || b.t === "callout") return { ...b, line, c: b.c.map((x) => shift(x, offset)) };
  if (b.t === "list") {
    return { ...b, line, items: b.items.map((it) => ({ ...it, line: [it.line[0] + offset, it.line[1] + offset] as Lines, c: it.c.map((x) => shift(x, offset)) })) };
  }
  if (b.t === "table") {
    return {
      ...b,
      line,
      ...(b.headLine !== undefined ? { headLine: b.headLine + offset } : {}),
      rowLines: b.rowLines.map((n) => n + offset),
    };
  }
  return { ...b, line };
}

// ------------------------------------------------------------------ inline

const EMPHASIS: Record<string, "strong" | "em" | "del" | "code" | "u"> = {
  "*": "strong", "/": "em", "+": "del", "=": "code", "~": "code", "_": "u",
};
const PRE = /[\s('"{\-]/;
const POST = /[\s\-.,;:!?'")}\]]/;

function scanOrgLink(src: string, start: number): { target: string; label: string; hasLabel: boolean; end: number } | undefined {
  if (!src.startsWith("[[", start)) return undefined;
  let target = "";
  let p = start + 2;
  while (p < src.length) {
    if (src[p] === "\n" && src[p + 1] === "\n") return undefined;
    if (src[p] === "\\" && (src[p + 1] === "[" || src[p + 1] === "]")) {
      target += src[p + 1]!;
      p += 2;
      continue;
    }
    if (src.startsWith("]]", p)) return { target, label: "", hasLabel: false, end: p + 2 };
    if (src.startsWith("][", p)) {
      let label = "";
      let q = p + 2;
      let depth = 0;
      while (q < src.length) {
        if (src[q] === "\n" && src[q + 1] === "\n") return undefined;
        if (src[q] === "\\" && (src[q + 1] === "[" || src[q + 1] === "]")) {
          label += src[q + 1]!;
          q += 2;
          continue;
        }
        if (src[q] === "[") {
          depth++;
          label += "[";
          q++;
          continue;
        }
        if (src[q] === "]" && depth > 0) {
          depth--;
          label += "]";
          q++;
          continue;
        }
        if (depth === 0 && src.startsWith("]]", q)) {
          return { target, label, hasLabel: true, end: q + 2 };
        }
        label += src[q]!;
        q++;
      }
      return undefined;
    }
    target += src[p]!;
    p++;
  }
  return undefined;
}

function splitOrgVaultTarget(body: string): { path: string; heading?: string } {
  const sep = body.indexOf("::");
  const path = (sep >= 0 ? body.slice(0, sep) : body).trim();
  const spec = sep >= 0 ? body.slice(sep + 2).trim() : "";
  const heading = spec ? spec.replace(/^[*#]\s*/, "").trim() || undefined : undefined;
  return { path, ...(heading ? { heading } : {}) };
}

/** A link target as the page view understands it. */
export function orgLinkTarget(raw: string): { href: string; kind: "url" | "vault" | "anchor"; heading?: string; target?: string } | undefined {
  const t = raw.trim();
  if (!t) return undefined;
  if (/^(https?|mailto):/i.test(t)) return { href: t, kind: "url" };
  if (/^file:/i.test(t)) {
    const { path, heading } = splitOrgVaultTarget(t.slice(5));
    // Empty, absolute, and home paths do not target a vault file.
    if (!path || /^[/~]/.test(path)) return undefined;
    return classifyHref(path) === "vault"
      ? { href: path, kind: "vault", ...(heading ? { heading } : {}) }
      : undefined;
  }
  if (t.startsWith("*") || t.startsWith("#")) return { href: `#${slugify(t.replace(/^[*#]\s*/, ""))}`, kind: "anchor" };
  if (/^[a-z][\w+.-]*:/i.test(t)) return undefined; // id:, elisp:, shell: and other schemes are not followed
  if (/^[/~]/.test(t)) return undefined;
  const { path, heading } = splitOrgVaultTarget(t);
  if (path && (/^\.{1,2}\//.test(path) || /\.\w{1,5}$/.test(path))) {
    return classifyHref(path) === "vault" ? { href: path, kind: "vault", ...(heading ? { heading } : {}) } : undefined;
  }
  return { href: `#${slugify(t)}`, kind: "anchor", target: t };
}

export function parseOrgInline(src: string): MdInline[] {
  const out: MdInline[] = [];
  let text = "";
  const flush = (): void => { if (text) { out.push({ t: "text", v: text }); text = ""; } };
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\n") { text += " "; i++; continue; }
    if (src.startsWith("\\\\", i) && (src[i + 2] === "\n" || i + 2 === src.length)) { flush(); out.push({ t: "br" }); i += 2; continue; }
    if (src.startsWith("[[", i)) {
      const scanned = scanOrgLink(src, i);
      if (scanned) {
        const { target, label, hasLabel, end } = scanned;
        const link = orgLinkTarget(target);
        flush();
        if (link && !hasLabel && link.kind !== "anchor" && IMAGE_EXT.test(link.href)) {
          out.push({ t: "img", src: link.href, kind: link.kind, alt: link.href.split("/").pop()! });
        } else if (link) {
          const shown = hasLabel ? label : target.replace(/^file:/i, "").replace(/::.*$/, "").replace(/^[*#]\s*/, "");
          out.push({
            t: "link",
            href: link.href,
            kind: link.kind,
            ...(link.heading ? { heading: link.heading } : {}),
            ...(link.target ? { target: link.target } : {}),
            c: hasLabel ? parseOrgInline(label) : [{ t: "text", v: shown }],
          });
        } else {
          out.push({ t: "text", v: hasLabel ? label : target });
        }
        i = end;
        continue;
      }
    }
    if (ch === "<") {
      const angle = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(src.slice(i));
      if (angle) {
        const url = angle[1]!;
        flush();
        out.push({ t: "link", href: url, kind: "url", c: [{ t: "text", v: url }] });
        i += angle[0].length;
        continue;
      }
    }
    if ((ch === "h" || ch === "H") && /^https?:\/\/[^\s<>\]]+/i.test(src.slice(i)) && (i === 0 || /[\s(]/.test(src[i - 1]!))) {
      const m = /^https?:\/\/[^\s<>\]]+/i.exec(src.slice(i))!;
      let url = m[0];
      while (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
      while (url.endsWith(")")) {
        const opens = (url.match(/\(/g) ?? []).length;
        const closes = (url.match(/\)/g) ?? []).length;
        if (closes > opens) url = url.slice(0, -1);
        else break;
      }
      flush();
      out.push({ t: "link", href: url, kind: "url", c: [{ t: "text", v: url }] });
      i += url.length;
      continue;
    }
    const kind = EMPHASIS[ch];
    if (kind && (i === 0 || PRE.test(src[i - 1]!)) && src[i + 1] && !/\s/.test(src[i + 1]!)) {
      // The closing marker: same character, not after whitespace, followed by a boundary.
      let j = i + 1;
      let found = -1;
      while (j < src.length && j - i < 400) {
        if (kind !== "code" && src.startsWith("[[", j)) {
          const scanned = scanOrgLink(src, j);
          if (scanned) { j = scanned.end; continue; }
        }
        if (src[j] === ch && !/\s/.test(src[j - 1]!) && (j + 1 === src.length || POST.test(src[j + 1]!))) { found = j; break; }
        if (src[j] === "\n" && src[j + 1] === "\n") break;
        j++;
      }
      if (found > i + 1) {
        const inner = src.slice(i + 1, found);
        flush();
        if (kind === "code") out.push({ t: "code", v: inner });
        else if (kind === "u") out.push({ t: "em", c: parseOrgInline(inner) });
        else out.push({ t: kind, c: parseOrgInline(inner) });
        i = found + 1;
        continue;
      }
    }
    text += ch;
    i++;
  }
  flush();
  return out;
}

/** Org's task keywords in a page: what Today lists as next actions (follow-up). */
export function orgTasks(source: string): { line: number; level: number; todo: string; done: boolean; title: string }[] {
  const doc = parseOrg(source);
  const out: { line: number; level: number; todo: string; done: boolean; title: string }[] = [];
  for (const b of doc.blocks) {
    if (b.t === "heading" && b.todo) out.push({ line: b.line[0], level: b.level, todo: b.todo, done: !!b.done, title: plainText(b.c) });
  }
  return out;
}

// ------------------------------------------------------------------ anchoring

/**
 * Which characters of an Org source the page view does not show (heading stars, list
 * markers, checkboxes, link targets and brackets, emphasis markers, tag colons, table rules,
 * `#+KEY:` prefixes). Notes use it to find a quote taken from the rendered page in the source.
 */
export function orgHidden(source: string): Uint8Array {
  const hide = new Uint8Array(source.length);
  let off = 0;
  for (const line of source.split("\n")) {
    const mark = (a: number, b: number): void => { for (let k = a; k < b; k++) hide[off + k] = 1; };
    let m: RegExpExecArray | null;
    if (/^\s*\|-/.test(line)) mark(0, line.length);
    else if ((m = /^#\+\w+:\s?/.exec(line))) mark(0, m[0].length);
    else if ((m = /^(\*+\s+)(?:\S+\s+)?(\[#[A-Z0-9]\]\s*)?/.exec(line)) && /^\*+\s/.test(line)) {
      mark(0, m[1]!.length);
      if (m[2]) { const at = line.indexOf(m[2]); mark(at, at + m[2].length); }
      const tags = /\s+(:[\p{L}\p{N}\p{M}_@#%:]+:)\s*$/u.exec(line);
      if (tags) { const at = line.length - tags[0].length; for (let k = at; k < line.length; k++) if (line[k] === ":") hide[off + k] = 1; }
    } else if ((m = /^(\s*(?:[-+]|\d+[.)]|\*(?=\s))\s+)(\[[ Xx-]\]\s+)?/.exec(line)) && !/^\*/.test(line)) {
      mark(0, m[0].length);
    } else if ((m = /^(\s*:)[A-Za-z][\w-]*:/.exec(line))) {
      for (let k = 0; k < line.length && k < 40; k++) if (line[k] === ":") hide[off + k] = 1;
    }
    if (/^\s*\|/.test(line)) for (let k = 0; k < line.length; k++) if (line[k] === "|") hide[off + k] = 1;
    // Links: [[target][label]] shows the label; [[target]] shows the target without "file:".
    for (const lk of line.matchAll(/\[\[([^\]]*?)(?:\]\[([^\]]*))?\]\]/g)) {
      const at = lk.index!;
      if (lk[2] !== undefined) {
        mark(at, at + 2 + lk[1]!.length + 2);
        mark(at + lk[0].length - 2, at + lk[0].length);
      } else {
        const prefix = /^file:/i.test(lk[1]!) ? 5 : 0;
        mark(at, at + 2 + prefix);
        mark(at + lk[0].length - 2, at + lk[0].length);
      }
    }
    // Emphasis markers, by the same boundary rules as the inline parser.
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (!EMPHASIS[ch] || (i > 0 && !PRE.test(line[i - 1]!)) || !line[i + 1] || /\s/.test(line[i + 1]!)) continue;
      for (let j = i + 2; j < line.length && j - i < 400; j++) {
        if (line[j] === ch && !/\s/.test(line[j - 1]!) && (j + 1 === line.length || POST.test(line[j + 1]!))) {
          hide[off + i] = 1;
          hide[off + j] = 1;
          break;
        }
      }
    }
    off += line.length + 1;
  }
  return hide;
}
