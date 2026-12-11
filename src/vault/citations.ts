/**
 * Source citations (SPACES.md P2, P3, P6): which vault files a Markdown or Org page links to,
 * and under which headings.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./files.ts";
import { classifyHref, parseMarkdown, plainText, type MdBlock, type MdInline } from "./markdown.ts";
import { isOrgPath, parseOrg } from "./org.ts";
import { checkRead, dirname, normalize } from "./paths.ts";
import { kindOf, type FileKind } from "./vault.ts";

export type Cite = { target: string; headings: string[]; line: number };

export type SourceCitation = { path: string; title: string; heading?: string };

export type SourceRow = {
  path: string;
  title: string;
  kind: FileKind;
  updated_at: string;
  inside: boolean;
  cited_by: SourceCitation[];
};

export type TrailNote = {
  path: string;
  title: string;
  heading?: string;
  found: boolean;
  updated_at?: string;
  line?: number;
  sources: SourceRow[];
};

const PAGE_EXT = /\.(md|markdown|org)$/i;

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Fallback display title for a vault path: strips page extensions, keeps other extensions. */
export function fallbackTitle(rel: string): string {
  const base = rel.split("/").pop() ?? rel;
  return PAGE_EXT.test(base) ? base.replace(PAGE_EXT, "") : base;
}

/**
 * Resolve a Markdown or Org relative/root vault link against `fromPath`, mirroring `resolveRelative()`.
 * Leading `/` resolves from the vault root; `#fragment` is stripped; `%XX` escapes are decoded;
 * paths that escape the vault root or fail the path policy return `undefined`.
 */
export function resolveVaultLink(href: string, fromPath: string): string | undefined {
  const trimmed = href.trim();
  if (!trimmed) return undefined;
  const hash = trimmed.indexOf("#");
  const withoutFrag = (hash >= 0 ? trimmed.slice(0, hash) : trimmed).trim();
  if (!withoutFrag) return undefined;
  if (classifyHref(withoutFrag) !== "vault") return undefined;
  const decoded = decodeSafe(withoutFrag).replaceAll("\\", "/");
  const fromRoot = decoded.startsWith("/");
  const parts = fromRoot ? [] : fromPath.split("/").slice(0, -1);
  for (const seg of (fromRoot ? decoded.slice(1) : decoded).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  const joined = parts.join("/");
  if (!joined) return undefined;
  try {
    return normalize(joined);
  } catch {
    return undefined;
  }
}

/** Fast Obsidian-style wikilink lookup built once from a list of vault file paths. */
export class WikiIndex {
  readonly key: string;
  private readonly exact: Set<string>;
  private readonly byBase: Map<string, string[]>;

  constructor(files: readonly string[]) {
    this.exact = new Set(files);
    this.byBase = new Map();
    const sorted = [...files].sort();
    this.key = sorted.join("\n");
    for (const f of sorted) {
      const base = (f.split("/").pop() ?? f).toLowerCase();
      let list = this.byBase.get(base);
      if (!list) {
        list = [];
        this.byBase.set(base, list);
      }
      list.push(f);
    }
  }

  has(path: string): boolean {
    return this.exact.has(path);
  }

  /**
   * Exact path and path + `.md`, tried in the page's own folder first, then at the vault root,
   * then the shortest path ending in the name (matching `resolveWiki()` in `web/state.ts`).
   */
  resolve(target: string, fromPath?: string): string | undefined {
    const t = target.trim().replace(/^\/+/, "");
    if (!t) return undefined;
    const candidates: string[] = [];
    if (fromPath) {
      const dir = dirname(fromPath);
      if (dir) candidates.push(`${dir}/${t}`, `${dir}/${t}.md`);
    }
    candidates.push(t, `${t}.md`);
    for (const c of candidates) {
      if (this.exact.has(c)) return c;
    }
    const tLower = t.toLowerCase();
    const name = tLower.split("/").pop()!;
    const pool = [
      ...(this.byBase.get(name) ?? []),
      ...(this.byBase.get(`${name}.md`) ?? []),
    ];
    if (!pool.length) return undefined;
    const suffix = `/${tLower}`;
    const suffixMd = `/${tLower}.md`;
    const matches = pool.filter((f) => {
      const fl = f.toLowerCase();
      return fl === tLower || fl === `${tLower}.md` || fl.endsWith(suffix) || fl.endsWith(suffixMd);
    });
    if (!matches.length) return undefined;
    matches.sort((a, b) => a.length - b.length || a.localeCompare(b));
    return matches[0];
  }

  resolverFor(fromPath?: string): (name: string) => string | undefined {
    return (name: string) => this.resolve(name, fromPath);
  }
}

/** Build a wikilink resolver function for one page given the list of vault files. */
export function wikiResolver(files: readonly string[], fromPath?: string): (name: string) => string | undefined {
  return new WikiIndex(files).resolverFor(fromPath);
}

type ParsedCites = {
  title?: string;
  headingLines: Map<string, number>;
  cites: Cite[];
};

function parseCites(path: string, content: string, resolve: (name: string) => string | undefined): ParsedCites {
  const doc = isOrgPath(path) ? parseOrg(content) : parseMarkdown(content);
  let title = doc.title;
  if (!title) {
    const first = doc.blocks.find((b) => b.t !== "frontmatter");
    if (first?.t === "heading" && first.level === 1) title = plainText(first.c);
  }
  const stack: { level: number; text: string }[] = [];
  const headingLines = new Map<string, number>();
  const cites: Cite[] = [];

  const pushCite = (raw: string | undefined, line: number): void => {
    if (!raw) return;
    let clean: string;
    try {
      clean = normalize(raw);
    } catch {
      return;
    }
    cites.push({ target: clean, headings: stack.map((h) => h.text), line });
  };

  const walkInline = (nodes: MdInline[], lineState: { line: number }): void => {
    for (const n of nodes) {
      switch (n.t) {
        case "text": {
          for (let i = 0; i < n.v.length; i++) {
            if (n.v.charCodeAt(i) === 10) lineState.line++;
          }
          break;
        }
        case "br":
          lineState.line++;
          break;
        case "em":
        case "strong":
        case "del":
        case "mark":
          walkInline(n.c, lineState);
          break;
        case "link":
          if (n.kind === "vault") pushCite(resolveVaultLink(n.href, path), lineState.line);
          walkInline(n.c, lineState);
          break;
        case "wikilink":
          if (n.target) pushCite(resolve(n.target), lineState.line);
          break;
        case "embed":
          if (n.target) pushCite(resolve(n.target), lineState.line);
          break;
        case "img":
          if (n.kind === "vault") pushCite(resolveVaultLink(n.src, path), lineState.line);
          break;
      }
    }
  };

  const walkBlocks = (blocks: MdBlock[]): void => {
    for (const b of blocks) {
      switch (b.t) {
        case "heading": {
          const text = plainText(b.c).trim();
          while (stack.length > 0 && stack[stack.length - 1]!.level >= b.level) stack.pop();
          stack.push({ level: b.level, text });
          const key = text.toLowerCase();
          if (key && !headingLines.has(key)) headingLines.set(key, b.line[0]);
          walkInline(b.c, { line: b.line[0] });
          break;
        }
        case "para":
          walkInline(b.c, { line: b.line[0] });
          break;
        case "quote":
          walkBlocks(b.c);
          break;
        case "callout":
          walkInline(b.title, { line: b.line[0] });
          walkBlocks(b.c);
          break;
        case "list":
          for (const item of b.items) walkBlocks(item.c);
          break;
        case "table":
          for (const cell of b.head) walkInline(cell, { line: b.line[0] });
          for (const row of b.rows) {
            for (const cell of row) walkInline(cell, { line: b.line[0] });
          }
          break;
      }
    }
  };

  walkBlocks(doc.blocks);
  return { ...(title ? { title } : {}), headingLines, cites };
}

/**
 * Parse a Markdown or Org page and return every vault citation in document order,
 * each carrying the stack of headings above it and its 1-based line number.
 */
export function citesOf(path: string, content: string, resolve: (name: string) => string | undefined): Cite[] {
  return parseCites(path, content, resolve).cites;
}

type CacheEntry = {
  hash: string;
  filesKey: string;
  title?: string;
  headingLines: Map<string, number>;
  cites: Cite[];
};

export type CitationIndexOptions = {
  root: string;
  listFiles?: () => string[];
};

/** Per-page citation cache keyed by file content hash and vault file list. */
export class CitationIndex {
  private readonly root: string;
  private readonly listFiles: () => string[];
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: CitationIndexOptions) {
    this.root = opts.root;
    this.listFiles = opts.listFiles ?? (() => []);
  }

  snapshot(files?: readonly string[]): WikiIndex {
    return new WikiIndex(files ?? this.listFiles());
  }

  private load(path: string, index?: WikiIndex, knownHash?: string): CacheEntry | undefined {
    const wiki = index ?? this.snapshot();
    if (knownHash) {
      const fast = this.cache.get(path);
      if (fast && fast.hash === knownHash && fast.filesKey === wiki.key) return fast;
    }
    let rel: string;
    try {
      rel = checkRead(this.root, path);
    } catch {
      return undefined;
    }
    if (kindOf(rel) !== "page") return undefined;
    let buf: Buffer;
    try {
      buf = readFileSync(join(this.root, rel));
    } catch {
      this.cache.delete(rel);
      return undefined;
    }
    const hash = sha256(buf);
    const cached = this.cache.get(rel);
    if (cached && cached.hash === hash && cached.filesKey === wiki.key) return cached;

    const parsed = parseCites(rel, buf.toString("utf8"), wiki.resolverFor(rel));
    const safeCites: Cite[] = [];
    for (const c of parsed.cites) {
      try {
        const target = checkRead(this.root, c.target);
        safeCites.push({ target, headings: c.headings, line: c.line });
      } catch {
        // Drop targets that fail checkRead (e.g., symlinks or disallowed names).
      }
    }
    const entry: CacheEntry = {
      hash,
      filesKey: wiki.key,
      ...(parsed.title ? { title: parsed.title } : {}),
      headingLines: parsed.headingLines,
      cites: safeCites,
    };
    this.cache.set(rel, entry);
    return entry;
  }

  forPage(path: string, index?: WikiIndex, knownHash?: string): Cite[] {
    return this.load(path, index, knownHash)?.cites ?? [];
  }

  pageInfo(path: string, index?: WikiIndex, knownHash?: string): { title: string; headingLines: Map<string, number>; cites: Cite[] } {
    const entry = this.load(path, index, knownHash);
    return {
      title: entry?.title || fallbackTitle(path),
      headingLines: entry?.headingLines ?? new Map(),
      cites: entry?.cites ?? [],
    };
  }

  titleOf(path: string, index?: WikiIndex, knownHash?: string): string {
    if (kindOf(path) !== "page") return fallbackTitle(path);
    return this.load(path, index, knownHash)?.title || fallbackTitle(path);
  }
}
