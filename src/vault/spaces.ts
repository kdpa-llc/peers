/**
 * Spaces (ADR 0011): an app folder directly inside an agent's home whose
 * `peers.app.json` has `"space": true`.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { KIT_ROOT, MANIFEST, readManifest, type AppManifest } from "./apps.ts";
import { sha256 } from "./files.ts";
import { frontPage, PAGE_EXT } from "./layout.ts";
import { compileOpenUiSpaceHtml, isOpenUiPath } from "./openui.ts";
import { assertNoSymlink, checkRead, normalize, readVaultFileNoFollow, visibleName } from "./paths.ts";
import { writeJsonAtomic } from "./state.ts";

/** Prompts for the two triggers a space comes with (ADR 0011). */
export const SPACE_NOTES_PROMPT =
  "Your notes changed. Update the cards of your space that are built from them, one card at a time. Leave the other cards as they are. Keep the status sentence true.";
export const SPACE_WEEKLY_PROMPT =
  "Check your space against your notes. For each card: is every number in a note, and is the note still right? List what you could not trace, notes that cite no source, and notes that disagree with each other. Fix what you are sure about. Ask me about the rest.";

export class SpaceError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "SpaceError";
    this.status = status;
  }
}

export type SpaceBot = {
  kind: "vault" | "folder" | "page";
  path: string;
  archived?: boolean;
  front?: string;
  def: { name: string };
};

export type CreatedSpace = {
  root: string;
  entry: string;
  /** Vault-relative paths written while creating the space (for owner attribution). */
  files: string[];
};

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** First Markdown or Org page inside `folder` by path name, skipping app folders and symlinks. */
function firstPageIn(root: string, folder: string): string | undefined {
  const pages: string[] = [];
  const walk = (rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink() || !visibleName(e.name)) continue;
      const path = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (existsSync(join(root, path, MANIFEST))) continue;
        walk(path);
      } else if (e.isFile() && PAGE_EXT.test(e.name)) {
        pages.push(path);
      }
    }
  };
  walk(folder);
  pages.sort((a, b) => a.localeCompare(b));
  return pages[0];
}

/**
 * Create a space folder for a folder or page agent: manifest (P1) and starter page (T7.12).
 * Refuses the vault agent, archived agents, and agents that already have a space.
 */
export function createSpace(
  root: string,
  bot: SpaceBot,
  opts?: { isFolderTaken?: (relFolder: string) => boolean },
): CreatedSpace {
  if (bot.kind === "vault") throw new SpaceError(400, "the vault agent cannot have a space");
  if (bot.archived) throw new SpaceError(400, `${bot.def.name} is archived; restore it before giving it a space`);
  const home = homeOf(bot);
  if (!home) throw new SpaceError(400, `${bot.def.name} has no home folder`);
  const safeHome = checkRead(root, home);
  if (findSpace(root, bot)) throw new SpaceError(409, `${bot.def.name} already has a space`);

  const homeAbs = join(root, safeHome);
  if (existsSync(homeAbs) && !statSync(homeAbs).isDirectory()) {
    throw new SpaceError(409, `${safeHome} already exists and is not a folder`);
  }
  mkdirSync(homeAbs, { recursive: true });

  const files: string[] = [];
  let front: string | undefined;
  if (bot.kind === "page") {
    front = bot.front ?? bot.path;
  } else {
    front = (bot.front && existsSync(join(root, bot.front)) ? bot.front : undefined)
      ?? frontPage(root, safeHome)
      ?? firstPageIn(root, safeHome);
    if (!front) {
      front = `${safeHome}/Overview.md`;
      assertNoSymlink(root, front);
      const heading = bot.def.name.replace(/[\r\n]+/g, " ").trim() || "Overview";
      writeFileSync(join(root, front), `# ${heading}\n`);
      files.push(front);
    }
  }

  const isTaken = (name: string): boolean =>
    existsSync(join(homeAbs, name)) || (opts?.isFolderTaken?.(`${safeHome}/${name}`) ?? false);
  let folderName = "Space";
  if (isTaken(folderName)) {
    let n = 2;
    while (isTaken(`Space ${n}`)) n++;
    folderName = `Space ${n}`;
  }
  const spaceRoot = `${safeHome}/${folderName}`;
  assertNoSymlink(root, spaceRoot);
  mkdirSync(join(root, spaceRoot), { recursive: true });

  const manifest: AppManifest = {
    name: bot.def.name.trim().slice(0, 80) || "Space",
    entry: "index.html",
    space: true,
    reads: bot.kind === "page" ? [bot.path, `${safeHome}/**`] : [`${safeHome}/**`],
  };
  const manifestRel = `${spaceRoot}/${MANIFEST}`;
  writeFileSync(join(root, manifestRel), `${JSON.stringify(manifest, null, 2)}\n`);
  files.push(manifestRel);

  const starter = readFileSync(join(KIT_ROOT, "starter.html"), "utf8");
  const html = starter
    .replaceAll("{{name}}", escapeHtml(bot.def.name))
    .replaceAll("{{front}}", escapeHtml(front));
  const entryRel = `${spaceRoot}/index.html`;
  writeFileSync(join(root, entryRel), html);
  files.push(entryRel);

  return { root: spaceRoot, entry: entryRel, files };
}

/** Where an agent's space folder may live: its folder, the page's sibling folder, or null for the vault agent. */
export function homeOf(bot: { kind: string; path: string }): string | null {
  if (bot.kind === "folder") return bot.path || null;
  if (bot.kind === "page") return bot.path ? bot.path.replace(PAGE_EXT, "") : null;
  return null;
}

/**
 * Find an agent's space: the first direct child folder of its home (by `localeCompare`)
 * with a valid `peers.app.json` setting `"space": true`. Does not require the entry page
 * to exist yet so the space check can report a missing entry.
 */
export function findSpace(root: string, bot: { kind: string; path: string }): { root: string; entry: string } | null {
  const home = homeOf(bot);
  if (!home) return null;
  let entries: Dirent[];
  try {
    assertNoSymlink(root, home);
    entries = readdirSync(join(root, home), { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && visibleName(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const dir of dirs) {
    const childRoot = `${home}/${dir.name}`;
    const manifestPath = join(root, childRoot, MANIFEST);
    try {
      const st = lstatSync(manifestPath);
      if (!st.isFile()) continue;
      const manifest = readManifest(root, childRoot);
      if (manifest.space === true) {
        const defaultName = !manifest.entry && !existsSync(join(root, childRoot, "index.html")) && existsSync(join(root, childRoot, "index.openui"))
          ? "index.openui"
          : (manifest.entry ?? "index.html");
        return { root: childRoot, entry: `${childRoot}/${defaultName}` };
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Deterministic SHA-256 over the sorted relative paths and file hashes of a space's folder,
 * excluding its `data` folder (ADR 0011).
 */
export function spaceHash(vaultRoot: string, spaceRoot: string): string {
  const entries: { rel: string; hash: string }[] = [];
  const walk = (relDir: string): void => {
    const absDir = relDir ? join(vaultRoot, spaceRoot, relDir) : join(vaultRoot, spaceRoot);
    let dirents: Dirent[];
    try {
      dirents = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink() || !visibleName(d.name)) continue;
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (rel === "data") continue;
        walk(rel);
      } else if (d.isFile()) {
        try {
          entries.push({ rel, hash: sha256(readFileSync(join(absDir, d.name))) });
        } catch {
          // Skip unreadable files.
        }
      }
    }
  };
  try {
    assertNoSymlink(vaultRoot, spaceRoot);
    walk("");
  } catch {
    // Missing or symlinked space root hashes as empty.
  }
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash("sha256");
  for (const e of entries) h.update(`${e.rel}\0${e.hash}\n`);
  return h.digest("hex");
}

// ------------------------------------------------------------------ space check (ADR 0011)

export type SpaceProblemCode =
  | "no-entry"
  | "no-kit"
  | "no-status"
  | "no-cards"
  | "card-id"
  | "no-from"
  | "from-missing"
  | "from-unread";

export type SpaceProblem = {
  code: SpaceProblemCode;
  text: string;
  card?: string;
};

export type CheckedSpaceCard = {
  id: string;
  title: string;
  from: string[];
  stale: boolean;
};

export type SpaceCheck = {
  ok: boolean;
  problems: SpaceProblem[];
  cards: CheckedSpaceCard[];
  status?: string;
  built_at?: string;
};

export type CheckSpaceDeps = {
  canRead: (path: string) => boolean;
  updatedAt: (path: string) => string | undefined;
};

const MAX_ENTRY_BYTES = 1024 * 1024;
// Hashing is optional and must stay bounded even for a generated library.
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_CHECK_BYTES = 40 * 1024 * 1024;
const CARD_ID_RE = /^[a-z0-9-]{1,60}$/;
const OPEN_TAG_RE = /<([a-z][a-z0-9-]*)(\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/gi;
const ATTR_RE = /(?:^|\s)([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
const H2_RE = /<h2(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/h2>/i;
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&lt;": "<",
  "&gt;": ">",
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:amp|quot|#39|lt|gt);/g, (m) => ENTITIES[m] ?? m);
}

/** Remove `<!-- ... -->` comment spans in one linear pass for static space inspection. */
function stripHtmlComments(raw: string): string {
  const out: string[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const start = raw.indexOf("<!--", pos);
    if (start < 0) { out.push(raw.slice(pos)); break; }
    out.push(raw.slice(pos, start));
    const end = raw.indexOf("-->", start + 4);
    if (end < 0) break;
    pos = end + 3;
  }
  return out.join("");
}

/** Extract plain text from an HTML heading fragment in one linear pass (never rendered as HTML). */
function stripHtmlTags(raw: string): string {
  const out: string[] = [];
  let inTag = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "<") { inTag = true; continue; }
    if (ch === ">" && inTag) { inTag = false; continue; }
    if (!inTag) out.push(ch);
  }
  return out.join("");
}

function parseAttrs(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    const name = m[1]!.toLowerCase();
    const value = m[2] ?? m[3] ?? m[4];
    // An omitted digest value or a duplicate declaration is ambiguous.
    // Never turn either into an implicit timestamp check.
    if (name === "data-source-hashes" && (value === undefined || attrs.has(name))) attrs.set(name, "");
    else if (value !== undefined && !attrs.has(name)) attrs.set(name, decodeEntities(value));
  }
  return attrs;
}

function matchesKitAsset(url: string | undefined, asset: string): boolean {
  if (!url) return false;
  const clean = url.trim().split(/[?#]/, 1)[0] ?? "";
  return clean === `_peers/${asset}` || clean.endsWith(`/_peers/${asset}`);
}

/** Extract the vault-relative path part of a `data-from` entry (stripping any `#heading`). */
export function fromEntryPath(entry: string): string {
  const idx = entry.indexOf("#");
  return (idx >= 0 ? entry.slice(0, idx) : entry).trim();
}

/** Normalize a `data-from` entry's path for cache watching, or null if unsafe. */
export function watchableFromPath(entry: string): string | null {
  const raw = fromEntryPath(entry);
  if (!raw) return null;
  try {
    return normalize(raw);
  } catch {
    return null;
  }
}

/**
 * Inspect a space's entry page as plain text (never running it), reporting problems
 * and which cards are older than their notes (ADR 0011).
 */
export function checkSpace(
  root: string,
  app: { root: string; entry: string },
  deps: CheckSpaceDeps,
): SpaceCheck {
  const entryRel = app.root && !app.entry.startsWith(`${app.root}/`) ? `${app.root}/${app.entry}` : app.entry;
  let safeEntry: string;
  try {
    safeEntry = checkRead(root, entryRel);
  } catch {
    return { ok: false, problems: [{ code: "no-entry", text: "The space has no page to open." }], cards: [] };
  }
  const abs = join(root, safeEntry);
  let st;
  try {
    st = statSync(abs);
  } catch {
    st = undefined;
  }
  if (!st || !st.isFile() || st.size > MAX_ENTRY_BYTES) {
    const builtAt = st && st.isFile() ? (deps.updatedAt(safeEntry) ?? new Date(st.mtimeMs).toISOString()) : undefined;
    return {
      ok: false,
      problems: [{ code: "no-entry", text: "The space has no page to open." }],
      cards: [],
      ...(builtAt ? { built_at: builtAt } : {}),
    };
  }

  const built_at = deps.updatedAt(safeEntry) ?? new Date(st.mtimeMs).toISOString();
  const builtMs = Date.parse(built_at);
  let rawSource: string | undefined;
  try { rawSource = readVaultFileNoFollow(root, safeEntry, { maxBytes: MAX_ENTRY_BYTES })?.data.toString("utf8"); }
  catch { /* Entry changed during the check. */ }
  if (rawSource === undefined) return {
    ok: false, problems: [{ code: "no-entry", text: "The space has no page to open." }], cards: [], built_at,
  };
  const digests = new Map<string, string | undefined>();
  let remaining = MAX_CHECK_BYTES;
  const digest = (path: string): string | undefined => {
    if (!digests.has(path)) {
      let value: string | undefined;
      try {
        const note = readVaultFileNoFollow(root, path, { maxBytes: Math.min(remaining, MAX_SOURCE_BYTES) });
        if (note && note.data.length <= remaining) {
          remaining -= note.data.length;
          value = sha256(note.data);
        }
      } catch { /* A concurrent move or unreadable file cannot confirm a match. */ }
      digests.set(path, value);
    }
    return digests.get(path);
  };
  const rawHtml = isOpenUiPath(safeEntry) ? compileOpenUiSpaceHtml(rawSource) : rawSource;
  // Ignore HTML comments so commented-out tags never trigger or satisfy checks.
  const html = stripHtmlComments(rawHtml);

  let hasPeersJs = false;
  let hasKitCss = false;
  let hasKitJs = false;
  let metaStatus: string | undefined;

  type CardTag = {
    attrs: Map<string, string>;
    start: number;
    end: number;
  };
  const cardTags: CardTag[] = [];

  OPEN_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = OPEN_TAG_RE.exec(html)) !== null) {
    const tag = m[1]!.toLowerCase();
    const rawAttrs = m[2] ?? "";
    if (!rawAttrs) continue;
    const attrs = parseAttrs(rawAttrs);
    if (tag === "link") {
      const rel = attrs.get("rel")?.toLowerCase();
      if ((!rel || rel.split(/\s+/).includes("stylesheet")) && matchesKitAsset(attrs.get("href"), "kit.css")) {
        hasKitCss = true;
      }
    } else if (tag === "script") {
      const src = attrs.get("src");
      if (matchesKitAsset(src, "peers.js")) hasPeersJs = true;
      if (matchesKitAsset(src, "kit.js")) hasKitJs = true;
    } else if (tag === "meta") {
      if (attrs.get("name")?.toLowerCase() === "peers-status" && attrs.has("content")) {
        metaStatus = attrs.get("content")!.trim();
      }
    }
    if (attrs.has("data-card")) {
      cardTags.push({ attrs, start: m.index, end: m.index + m[0].length });
    }
  }

  const problems: SpaceProblem[] = [];
  if (!hasPeersJs || !hasKitCss || !hasKitJs) {
    problems.push({ code: "no-kit", text: "The page does not load Peers' kit." });
  }

  let status: string | undefined;
  if (!metaStatus || metaStatus.length > 200) {
    problems.push({ code: "no-status", text: "The page has no status sentence." });
  } else {
    status = metaStatus;
  }

  if (cardTags.length === 0) {
    problems.push({ code: "no-cards", text: "The page has no cards." });
  }

  const seenIds = new Set<string>();
  const cards: CheckedSpaceCard[] = [];

  for (let i = 0; i < cardTags.length; i++) {
    const ct = cardTags[i]!;
    const id = (ct.attrs.get("data-card") ?? "").trim();
    let title = (ct.attrs.get("data-title") ?? "").trim();
    if (!title) {
      const sliceEnd = i + 1 < cardTags.length ? cardTags[i + 1]!.start : html.length;
      const h2 = H2_RE.exec(html.slice(ct.end, sliceEnd));
      if (h2) {
        title = decodeEntities(stripHtmlTags(h2[1]!)).replace(/\s+/g, " ").trim();
      }
    }
    title = title.slice(0, 120);

    const rawFrom = ct.attrs.get("data-from") ?? "";
    const from = rawFrom.split(";").map((s) => s.trim()).filter(Boolean);

    if (!CARD_ID_RE.test(id)) {
      problems.push({
        code: "card-id",
        text: `The id ${id} has characters a card id cannot have.`,
        ...(id ? { card: id } : {}),
      });
    } else if (seenIds.has(id)) {
      problems.push({ code: "card-id", text: `Two cards share the id ${id}.`, card: id });
    } else {
      seenIds.add(id);
    }

    // A declared revision list must account for every citation. A missing or
    // malformed value cannot silently fall back to a fresh-looking time.
    const hashes = ct.attrs.get("data-source-hashes")?.split(";").map(s => s.trim());
    let stale = hashes !== undefined && (!from.length || hashes.length !== from.length || hashes.some(h => !/^[a-f0-9]{64}$/.test(h)));
    if (from.length === 0) {
      problems.push({
        code: "no-from",
        text: `The card ${title || id} names no notes.`,
        ...(id ? { card: id } : {}),
      });
    } else {
      for (const [idx, entry] of from.entries()) {
        const rawPath = fromEntryPath(entry);
        let normPath: string | null = null;
        try {
          normPath = checkRead(root, rawPath);
        } catch {
          normPath = null;
        }
        let noteSt;
        if (normPath) {
          try { noteSt = statSync(join(root, normPath)); } catch { noteSt = undefined; }
        }
        if (!normPath || !noteSt || !noteSt.isFile() || !PAGE_EXT.test(normPath)) {
          problems.push({
            code: "from-missing",
            text: `${rawPath} is not a page in the vault.`,
            ...(id ? { card: id } : {}),
          });
          continue;
        }
        if (!deps.canRead(normPath)) {
          problems.push({
            code: "from-unread",
            text: `The space may not read ${normPath}.`,
            ...(id ? { card: id } : {}),
          });
          continue;
        }
        if (hashes) {
          if (!stale && digest(normPath) !== hashes[idx]) stale = true;
          continue;
        }
        const noteTime = deps.updatedAt(normPath) ?? new Date(noteSt.mtimeMs).toISOString();
        const noteMs = Date.parse(noteTime);
        if (Number.isFinite(noteMs) && Number.isFinite(builtMs) && noteMs > builtMs) {
          stale = true;
        }
      }
    }

    cards.push({ id, title, from, stale });
  }

  return {
    ok: problems.length === 0,
    problems,
    cards,
    ...(status ? { status } : {}),
    built_at,
  };
}

// ------------------------------------------------------------------ space versions (ADR 0011)

export type SpaceVersionMeta = {
  n: number;
  at: string;
  author: string;
  ok: boolean;
  hash: string;
};

export type SpaceVersionInfo = {
  n: number;
  at: string;
  author: string;
  ok: boolean;
};

const MAX_VERSION_FILE_BYTES = 2 * 1024 * 1024;
const MAX_VERSION_FILES = 200;
const MAX_VERSION_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_KEPT_VERSIONS = 20;
const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,80}$/i;
const VERSION_DIR_RE = /^[1-9]\d*$/;

function isPlainRelPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.includes("\\") || /[\u0000-\u001f\u007f]/.test(rel)) return false;
  const parts = rel.split("/");
  if (parts[0] === "data") return false;
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

function assertBotId(botId: string): void {
  if (!BOT_ID_RE.test(botId)) throw new SpaceError(400, "invalid agent id");
}

/** Recursively verify a folder contains no symbolic links (skips descending into `data` dir, but checks `data` itself). */
function hasSymlinkInside(rootAbs: string): string | null {
  const walk = (absDir: string, relDir: string): string | null => {
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch {
      return null;
    }
    for (const name of names) {
      const abs = join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) return rel;
      if (st.isDirectory()) {
        if (rel === "data") continue;
        const hit = walk(abs, rel);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(rootAbs, "");
}

/** Keeps the last twenty snapshots of each space inside Peers' state folder (ADR 0011). */
export class SpaceVersions {
  private readonly baseDir: string;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly latestNumbers = new Map<string, number | undefined>();

  constructor(stateDir: string, opts: { now?: () => Date; log?: (line: string) => void } = {}) {
    this.baseDir = join(stateDir, "spaces");
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((line) => console.warn(line));
  }

  private botDir(botId: string): string {
    assertBotId(botId);
    return join(this.baseDir, botId);
  }

  private readAll(botId: string): SpaceVersionMeta[] {
    const dir = this.botDir(botId);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      this.latestNumbers.set(botId, undefined);
      return [];
    }
    const out: SpaceVersionMeta[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || !VERSION_DIR_RE.test(e.name)) continue;
      const metaFile = join(dir, e.name, "meta.json");
      try {
        const raw = JSON.parse(readFileSync(metaFile, "utf8")) as Partial<SpaceVersionMeta>;
        if (
          typeof raw.n === "number" &&
          typeof raw.at === "string" &&
          typeof raw.author === "string" &&
          typeof raw.ok === "boolean" &&
          typeof raw.hash === "string"
        ) {
          out.push({ n: raw.n, at: raw.at, author: raw.author, ok: raw.ok, hash: raw.hash });
        }
      } catch {
        // Ignore incomplete or unreadable version directories.
      }
    }
    out.sort((a, b) => b.n - a.n);
    this.latestNumbers.set(botId, out[0]?.n);
    return out;
  }

  /**
   * Copy a space folder (skipping `data/`) into `spaces/<botId>/<n>/files` with `meta.json`.
   * Returns `n`, or `null` when unchanged or refused (symlink, >2 MB file, >200 files, >10 MB total).
   */
  snapshot(
    botId: string,
    vaultRoot: string,
    spaceRoot: string,
    meta: { author: string; ok: boolean },
  ): number | null {
    return this.snapshotWithStatus(botId, vaultRoot, spaceRoot, meta).n;
  }

  /** Like `snapshot()`, also distinguishing unchanged folders from refused snapshots. */
  snapshotWithStatus(
    botId: string,
    vaultRoot: string,
    spaceRoot: string,
    meta: { author: string; ok: boolean },
  ): { n: number | null; unchanged: boolean; reason?: string } {
    let safeSpaceRoot: string;
    try {
      safeSpaceRoot = checkRead(vaultRoot, spaceRoot);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log(`space snapshot skipped (${spaceRoot}): ${reason}`);
      return { n: null, unchanged: false, reason };
    }
    const spaceAbs = join(vaultRoot, safeSpaceRoot);
    let rootStat;
    try {
      rootStat = lstatSync(spaceAbs);
    } catch {
      const reason = "folder does not exist";
      this.log(`space snapshot skipped (${safeSpaceRoot}): ${reason}`);
      return { n: null, unchanged: false, reason };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      const reason = "not a regular directory";
      this.log(`space snapshot skipped (${safeSpaceRoot}): ${reason}`);
      return { n: null, unchanged: false, reason };
    }

    const collected: { rel: string; data: Buffer }[] = [];
    let totalBytes = 0;

    const walk = (relDir: string): string | null => {
      const absDir = relDir ? join(spaceAbs, relDir) : spaceAbs;
      let names: string[];
      try {
        names = readdirSync(absDir);
      } catch (err) {
        return `unreadable directory ${relDir || safeSpaceRoot}: ${err instanceof Error ? err.message : String(err)}`;
      }
      names.sort((a, b) => a.localeCompare(b));
      for (const name of names) {
        const rel = relDir ? `${relDir}/${name}` : name;
        const abs = join(absDir, name);
        let st;
        try {
          st = lstatSync(abs);
        } catch (err) {
          return `could not stat ${rel}: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (st.isSymbolicLink()) return `contains symbolic link (${rel})`;
        if (rel === "data" && st.isDirectory()) continue;
        if (!visibleName(name)) continue;
        if (st.isDirectory()) {
          const reason = walk(rel);
          if (reason) return reason;
        } else if (st.isFile()) {
          try {
            checkRead(vaultRoot, `${safeSpaceRoot}/${rel}`);
          } catch (err) {
            return `path refused (${rel}): ${err instanceof Error ? err.message : String(err)}`;
          }
          if (st.size > MAX_VERSION_FILE_BYTES) return `file ${rel} exceeds 2 MB (${st.size} bytes)`;
          if (collected.length + 1 > MAX_VERSION_FILES) return `more than ${MAX_VERSION_FILES} files`;
          if (totalBytes + st.size > MAX_VERSION_TOTAL_BYTES) return `total size exceeds 10 MB`;
          const data = readFileSync(abs);
          if (data.length > MAX_VERSION_FILE_BYTES) return `file ${rel} exceeds 2 MB (${data.length} bytes)`;
          totalBytes += data.length;
          if (totalBytes > MAX_VERSION_TOTAL_BYTES) return `total size exceeds 10 MB`;
          collected.push({ rel, data });
        } else {
          return `unsupported entry type (${rel})`;
        }
      }
      return null;
    };

    const problem = walk("");
    if (problem) {
      this.log(`space snapshot skipped (${safeSpaceRoot}): ${problem}`);
      return { n: null, unchanged: false, reason: problem };
    }

    const hash = spaceHash(vaultRoot, safeSpaceRoot);
    const existing = this.readAll(botId);
    if (existing[0]?.hash === hash) return { n: null, unchanged: true };

    const n = (existing[0]?.n ?? 0) + 1;
    const botDir = this.botDir(botId);
    mkdirSync(botDir, { recursive: true, mode: 0o700 });
    const tmpDir = join(botDir, `.tmp-${n}-${randomBytes(4).toString("hex")}`);
    const finalDir = join(botDir, String(n));
    try {
      const filesDir = join(tmpDir, "files");
      mkdirSync(filesDir, { recursive: true, mode: 0o700 });
      for (const f of collected) {
        const dest = join(filesDir, f.rel);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, f.data, { mode: 0o600 });
      }
      const record: SpaceVersionMeta = {
        n,
        at: this.now().toISOString(),
        author: meta.author,
        ok: meta.ok,
        hash,
      };
      writeJsonAtomic(join(tmpDir, "meta.json"), record);
      renameSync(tmpDir, finalDir);
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }

    const all = this.readAll(botId);
    for (const stale of all.slice(MAX_KEPT_VERSIONS)) {
      rmSync(join(botDir, String(stale.n)), { recursive: true, force: true });
    }
    return { n, unchanged: false };
  }

  /** Versions of an agent's space, newest first. */
  list(botId: string): SpaceVersionInfo[] {
    return this.readAll(botId).map(({ n, at, author, ok }) => ({ n, at, author, ok }));
  }

  /** Latest saved version for bot status, without rereading the version list on every poll. */
  latestNumber(botId: string): number | undefined {
    if (!this.latestNumbers.has(botId)) this.readAll(botId);
    return this.latestNumbers.get(botId);
  }

  /** Whether version `n` exists on disk for `botId`. */
  has(botId: string, n: number): boolean {
    if (!Number.isInteger(n) || n <= 0) return false;
    const versionDir = join(this.botDir(botId), String(n));
    return existsSync(join(versionDir, "meta.json")) && existsSync(join(versionDir, "files"));
  }

  /** Hash of the newest kept version, if any. */
  latestHash(botId: string): string | undefined {
    return this.readAll(botId)[0]?.hash;
  }

  /** Remove one snapshot directory (used to roll back a failed setup). */
  removeVersion(botId: string, n: number): void {
    if (!Number.isInteger(n) || n <= 0) return;
    rmSync(join(this.botDir(botId), String(n)), { recursive: true, force: true });
    this.latestNumbers.delete(botId);
  }

  /**
   * Restore version `n` into `spaceRoot`. Validates all snapshot paths and checks that
   * `spaceRoot` holds no symbolic link before modifying any file. Leaves `data/` and hidden/
   * untracked entries untouched, and rolls back best-effort if a write or delete fails.
   * Returns the vault-relative paths written or deleted so the caller can attribute them.
   */
  restore(botId: string, n: number, vaultRoot: string, spaceRoot: string): { files: string[] } {
    if (!Number.isInteger(n) || n <= 0) throw new SpaceError(404, `no version ${n}`);
    const versionDir = join(this.botDir(botId), String(n));
    const filesDir = join(versionDir, "files");
    const metaFile = join(versionDir, "meta.json");
    if (!existsSync(metaFile) || !existsSync(filesDir)) throw new SpaceError(404, `no version ${n}`);

    const safeSpaceRoot = checkRead(vaultRoot, spaceRoot);
    const spaceAbs = join(vaultRoot, safeSpaceRoot);
    if (existsSync(spaceAbs)) {
      const rootStat = lstatSync(spaceAbs);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new SpaceError(400, `${safeSpaceRoot} is not a regular folder`);
      }
      const link = hasSymlinkInside(spaceAbs);
      if (link) throw new SpaceError(400, `refused to restore: ${safeSpaceRoot}/${link} is a symbolic link`);
    }

    // Validate and read the entire snapshot before changing anything in the vault.
    const incoming = new Map<string, Buffer>();
    const walkSnap = (relDir: string): void => {
      const absDir = relDir ? join(filesDir, relDir) : filesDir;
      for (const name of readdirSync(absDir)) {
        const rel = relDir ? `${relDir}/${name}` : name;
        const abs = join(absDir, name);
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) throw new SpaceError(400, `snapshot contains a symbolic link (${rel})`);
        if (!isPlainRelPath(rel)) throw new SpaceError(400, `snapshot contains an unsafe path (${rel})`);
        if (st.isDirectory()) {
          walkSnap(rel);
        } else if (st.isFile()) {
          const vaultRel = `${safeSpaceRoot}/${rel}`;
          const checked = checkRead(vaultRoot, vaultRel);
          if (checked !== vaultRel) throw new SpaceError(400, `snapshot path refused (${rel})`);
          incoming.set(rel, readFileSync(abs));
        } else {
          throw new SpaceError(400, `snapshot contains unsupported entry (${rel})`);
        }
      }
    };
    walkSnap("");

    // Collect existing tracked files and subdirectories inside spaceRoot (matching snapshot() filtering).
    mkdirSync(spaceAbs, { recursive: true });
    const existingFiles: string[] = [];
    const existingDirs: string[] = [];
    const walkVault = (relDir: string): void => {
      const absDir = relDir ? join(spaceAbs, relDir) : spaceAbs;
      for (const name of readdirSync(absDir)) {
        const rel = relDir ? `${relDir}/${name}` : name;
        const abs = join(absDir, name);
        const st = lstatSync(abs);
        if (st.isDirectory()) {
          if (rel === "data") continue;
          if (!visibleName(name)) continue;
          walkVault(rel);
          existingDirs.push(rel);
        } else if (st.isFile()) {
          if (!visibleName(name)) continue;
          try {
            checkRead(vaultRoot, `${safeSpaceRoot}/${rel}`);
          } catch {
            continue;
          }
          existingFiles.push(rel);
        }
      }
    };
    walkVault("");

    // Back up existing regular files being removed or overwritten so a mid-restore failure can roll back.
    const backup = new Map<string, Buffer>();
    for (const rel of existingFiles) {
      backup.set(rel, readFileSync(join(spaceAbs, rel)));
    }
    for (const rel of incoming.keys()) {
      if (backup.has(rel)) continue;
      const abs = join(spaceAbs, rel);
      try {
        if (lstatSync(abs).isFile()) backup.set(rel, readFileSync(abs));
      } catch {
        // Not on disk yet.
      }
    }

    const createdFiles: string[] = [];
    const touched: string[] = [];
    try {
      for (const rel of existingFiles) {
        if (!incoming.has(rel)) {
          rmSync(join(spaceAbs, rel));
          touched.push(`${safeSpaceRoot}/${rel}`);
        }
      }
      for (const rel of existingDirs) {
        const abs = join(spaceAbs, rel);
        try {
          if (readdirSync(abs).length === 0) rmSync(abs, { recursive: true });
        } catch {
          // Ignore already-removed directory.
        }
      }
      for (const [rel, data] of incoming) {
        const dest = join(spaceAbs, rel);
        mkdirSync(dirname(dest), { recursive: true });
        if (!backup.has(rel)) createdFiles.push(rel);
        writeFileSync(dest, data);
        touched.push(`${safeSpaceRoot}/${rel}`);
      }
    } catch (err) {
      for (const rel of createdFiles) {
        try {
          rmSync(join(spaceAbs, rel), { force: true });
        } catch {
          // Best effort.
        }
        let parent = dirname(rel);
        while (parent && parent !== ".") {
          try {
            const parentAbs = join(spaceAbs, parent);
            if (readdirSync(parentAbs).length === 0) rmSync(parentAbs, { recursive: true });
            else break;
          } catch {
            break;
          }
          parent = dirname(parent);
        }
      }
      for (const [rel, data] of backup) {
        try {
          const dest = join(spaceAbs, rel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, data);
        } catch {
          // Best effort.
        }
      }
      throw err;
    }
    return { files: touched };
  }
}
