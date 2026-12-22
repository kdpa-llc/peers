/**
 * Pure content layer for the shared Peers MCP connector (contract #33).
 *
 * Produces deterministic, sanitized owner previews and client reads over a whole
 * Markdown or Org note or a single physical heading subtree, and prepares checked
 * single-line captures and exact open-task edits without filesystem, network or
 * wall-clock access.
 */
import { extractIsoDate } from "./agenda.ts";
import { pageTasks, type Task } from "./apps.ts";
import { PAGE_EXT } from "./layout.ts";
import { parseInline, parseMarkdown, type MdBlock, type MdInline, type MdListItem } from "./markdown.ts";
import {
  isOrgPath, orgCompletionKeyword, orgHeadingContext, orgHeadingMetadata,
  parseOrg, parseOrgInline,
} from "./org.ts";
import { normalize } from "./paths.ts";
import { partsIn } from "./schedules.ts";
import { applyTaskAction, parseIsoDate } from "./task-actions.ts";

export const MAX_ASSISTANT_SOURCE_BYTES = 1024 * 1024;
export const MAX_ASSISTANT_VIEW_BYTES = 256 * 1024;
export const MAX_ASSISTANT_LINES = 4000;
export const MAX_ASSISTANT_TASKS = 500;
export const MAX_ASSISTANT_HEADINGS = 500;
export const MAX_ASSISTANT_CAPTURE_CHARS = 500;

const MAX_NESTING_DEPTH = 6;
const SAFE_TODO_KEYWORD = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const STRICT_REPEAT = /^(\+\+|\.\+|\+)([1-9]\d*)([dwmy])$/;
const ANY_REPEAT_LIKE = /(?:^|\s)((?:\+{1,3}|\.\+)\S+)/;
const RANGE_REPEAT = /(?:^|\s)((?:\+\+|\.\+|\+)\d+[hdwmy]\/\d+[hdwmy])(?:\s|$)/;
const BODY_REPEAT_TIMESTAMP = /<\d{4}-\d{2}-\d{2}[^>\n]*(?:\+\+|\.\+|\+)\d+[hdwmy][^>\n]*>/;
const PLANNING_LINE_START = /^\s*(?:SCHEDULED|DEADLINE|CLOSED):/i;
const PLANNING_TOKEN = /(SCHEDULED|DEADLINE|CLOSED):\s*([<[])([^>\]]*)([>\]])/g;

const ORG_HEADING = /^(\*+)\s+(.*?)\s*$/;
const ORG_BEGIN = /^\s*#\+begin_([A-Za-z0-9_-]+)(?:\s+(.*))?$/i;
const ORG_END = /^\s*#\+end_([A-Za-z0-9_-]+)\s*$/i;
const ORG_DYN_BEGIN = /^\s*#\+begin:(?:\s+.*|\s*)$/i;
const ORG_DYN_END = /^\s*#\+end:\s*$/i;
const ORG_DRAWER = /^\s*:([A-Za-z][\w-]*):\s*$/;
const ORG_DRAWER_END = /^\s*:end:\s*$/i;
const ORG_PROPERTY = /^\s*:([^:\s][^:]*):\s*(.*)$/;
const ORG_KEYWORD = /^[ \t]*#\+([A-Za-z_][\w-]*)(?:\[[^\]]*\])?:[ \t]*(.*)$/;
const ORG_TODO_DIRECTIVE = /^[ \t]*#\+(?:TODO|SEQ_TODO|TYP_TODO):[ \t]*(.*)$/i;
const ORG_COMMENT_LINE = /^\s*#(?:\s|$)/;
const ORG_RESULTS_LINE = /^[ \t]*#\+results(?:\[[^\]]*\])?:/i;
const ORG_FOOTNOTE_DEF = /^\[fn:[^\]]+\]/;

const MD_ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const MD_FENCE = /^( {0,3})(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const MD_REF_DEF = /^ {0,3}\[([^\]]+)\]:[ \t]*\S/;
const MD_FOOTNOTE_DEF = /^ {0,3}\[\^([^\]]+)\]:/;
const MD_CHECKBOX = /^(\s*(?:[-+*]|\d+[.)])\s+\[)([ xX-])(\].*)$/;
const MD_LIST_PREFIX = /^(\s*(?:[-+*]|\d+[.)])(?:\s+|$))(?:\[([ xX-])\](?:\s+|$))?(.*)$/;
const TOP_LEVEL_DASH_CHECKBOX = /^- \[[ xX-]\] /;
const PEM_BEGIN = /^\s*-----BEGIN [A-Z0-9 ]+-----\s*$/;
const PEM_END = /^\s*-----END [A-Z0-9 ]+-----\s*$/;

const PRIVATE_TAGS = new Set([
  "private", "secret", "secrets", "internal", "confidential", "noexport",
  "noshare", "no-share", "no_share", "unshared", "unreviewed", "draft",
  "drafts", "hidden", "archive", "archived", "crypt", "encrypted",
  "personal", "sensitive", "restricted",
]);

const PRIVATE_BOOL_TRUE_KEYS = new Set([
  "private", "secret", "internal", "confidential", "noexport", "noshare",
  "no_share", "no-share", "unshared", "unreviewed", "draft", "hidden",
  "archive", "archived", "crypt", "encrypted", "sensitive", "restricted",
]);

const PRIVATE_BOOL_FALSE_KEYS = new Set([
  "public", "share", "shareable", "shared", "export", "reviewed",
]);

const PRIVATE_ENUM_KEYS = new Set([
  "visibility", "privacy", "access", "audience", "scope", "status",
]);

const PRIVATE_PRESENCE_KEYS = new Set([
  "archive_time", "archive_file", "archive_olpath", "archive_category", "cryptkey",
]);

const PRIVATE_TAG_KEYS = new Set(["tags", "tag", "filetags", "categories"]);

const HTML_OPEN_HEAD_Y = /<([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/y;
const ORG_TRIPLE_TARGET_Y = /<<<[^<>\n]+>>>/y;
const ORG_DOUBLE_TARGET_Y = /<<[^<>\n]+>>/y;
const ORG_EXPORT_SNIPPET_Y = /@@[A-Za-z0-9_-]+:[\s\S]*?@@/y;
const ORG_BABEL_INLINE_Y = /(?:src_[A-Za-z0-9_-]+(?:\[[^\]]*\])?\{[^}]*\}|call_[A-Za-z0-9_-]+(?:\[[^\]]*\])?\([^)]*\)(?:\[[^\]]*\])?)/y;
const AUTOLINK_Y = /<(?:[A-Za-z][A-Za-z0-9+.-]*:[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/y;
const CLOSE_HTML_TAG_Y = /<\/[A-Za-z][A-Za-z0-9-]*\s*>/y;
const BARE_URL_Y = /(?:(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:mailto|file|javascript|vbscript|data|tel|urn):)[^\s<>)\]]+|www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:\/[^\s<>)\]]*)?)/iy;
const INLINE_ATTR_Y = /\{(?::|[.#])[^}\n]*\}/y;

function execSticky(re: RegExp, src: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(src);
}

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_HTML_TEXT_TAGS = new Set([
  "script", "style", "noscript", "textarea", "title",
]);

export type AssistantLine = {
  line: number;
  text: string;
};

export type AssistantTask = {
  line: number;
  title: string;
  todo?: string;
  scheduled?: string;
  deadline?: string;
  repeater?: string;
};

export type AssistantHeading = {
  line: number;
  title: string;
};

export type AssistantView = {
  start: number;
  end: number;
  text: string;
  lines: AssistantLine[];
  tasks: AssistantTask[];
  headings: AssistantHeading[];
};

export type AssistantEdit =
  | { kind: "note" | "task"; text: string }
  | { kind: "done"; line: number }
  | { kind: "reschedule"; line: number; date: string };

export type AssistantEditResult = {
  text: string;
  summary: string;
};

type LineSpan = {
  /** 1-based physical line number. */
  line: number;
  /** Raw line text without trailing CRLF/LF. */
  raw: string;
  /** Start UTF-16 offset in the original source string. */
  start: number;
  /** End UTF-16 offset before EOL in the original source string. */
  end: number;
  /** End UTF-16 offset after EOL in the original source string. */
  eolEnd: number;
};

type UncertainIssue = {
  startLine: number;
  endLine: number;
  message: string;
};

type CharSpan = {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
};

type ScanResult = {
  omittedLines: Uint8Array;
  refDefs: Set<string>;
  filePrivate: boolean;
  uncertain: UncertainIssue[];
  crossLineMasks: CharSpan[];
  startupLogRepeat: boolean;
  loggedDoneKeywords: Set<string>;
};

type CheckedDoc = {
  rel: string;
  isOrg: boolean;
  eol: "\r\n" | "\n";
  trailingNewline: boolean;
  normalized: string;
  lines: LineSpan[];
  rawLines: string[];
  doc: ReturnType<typeof parseOrg>;
  rawTasks: Task[];
  scan: ScanResult;
};

type ParsedPlanStamp = {
  kind: "SCHEDULED" | "DEADLINE" | "CLOSED";
  open: "<" | "[";
  close: ">" | "]";
  body: string;
  iso: string;
  repeater?: string;
  rangeRepeater?: string;
  rawToken: string;
  line: number;
};

// ------------------------------------------------------------------ validation helpers

function normalizePagePath(path: string): string {
  if (typeof path !== "string") throw new Error("Page path must be a string.");
  let rel: string;
  try {
    rel = normalize(path);
  } catch {
    throw new Error("Invalid vault page path.");
  }
  if (!PAGE_EXT.test(rel)) {
    throw new Error("Only Markdown and Org pages are supported.");
  }
  return rel;
}

function validateSourceText(text: string, rejectMixedEol: boolean): void {
  if (typeof text !== "string") throw new Error("Note content must be a string.");
  if (/[\0\uD800-\uDFFF]/u.test(text)) {
    throw new Error("Note content must be valid UTF-8 text.");
  }
  if (/\r(?!\n)/.test(text)) {
    throw new Error("Note contains unsupported CR line endings.");
  }
  if (rejectMixedEol && text.includes("\r\n") && /(^|[^\r])\n/.test(text)) {
    throw new Error("Note mixes CRLF and LF line endings.");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_ASSISTANT_SOURCE_BYTES) {
    throw new Error("Note exceeds the maximum supported size.");
  }
}

function splitPhysicalLines(source: string): {
  lines: LineSpan[];
  rawLines: string[];
  eol: "\r\n" | "\n";
  trailingNewline: boolean;
} {
  const eol: "\r\n" | "\n" = source.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = source.endsWith("\n");
  if (source.length === 0) {
    return {
      lines: [{ line: 1, raw: "", start: 0, end: 0, eolEnd: 0 }],
      rawLines: [""],
      eol: "\n",
      trailingNewline: false,
    };
  }
  const lines: LineSpan[] = [];
  const rawLines: string[] = [];
  let pos = 0;
  let lineNo = 1;
  while (pos < source.length) {
    const nl = source.indexOf("\n", pos);
    if (nl < 0) {
      const raw = source.slice(pos);
      lines.push({ line: lineNo, raw, start: pos, end: source.length, eolEnd: source.length });
      rawLines.push(raw);
      pos = source.length;
      break;
    }
    const end = nl > pos && source[nl - 1] === "\r" ? nl - 1 : nl;
    const raw = source.slice(pos, end);
    lines.push({ line: lineNo, raw, start: pos, end, eolEnd: nl + 1 });
    rawLines.push(raw);
    pos = nl + 1;
    lineNo++;
  }
  return { lines, rawLines, eol, trailingNewline };
}

function isPrivateTagName(raw: string): boolean {
  const clean = raw.trim().replace(/^#+/, "").replace(/^:+|:+$/g, "").toLowerCase();
  if (!clean) return false;
  if (PRIVATE_TAGS.has(clean)) return true;
  for (const part of clean.split("/")) {
    if (part && PRIVATE_TAGS.has(part)) return true;
  }
  return false;
}

function isTruthyProp(val: string): boolean {
  const v = val.trim().toLowerCase();
  return v === "true" || v === "yes" || v === "on" || v === "1" || v === "t";
}

function isFalsyProp(val: string): boolean {
  const v = val.trim().toLowerCase();
  return v === "false" || v === "no" || v === "off" || v === "0" || v === "nil";
}

function unquoteOuter(s: string): string {
  if (s.length >= 2) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function propsMarkPrivate(props: readonly [string, string][]): boolean {
  for (const [rawKey, rawVal] of props) {
    const key = rawKey.trim().toLowerCase();
    const val = unquoteOuter(rawVal.trim());
    if (!key) continue;
    if (PRIVATE_PRESENCE_KEYS.has(key)) return true;
    if (PRIVATE_BOOL_TRUE_KEYS.has(key) && isTruthyProp(val)) return true;
    if (PRIVATE_BOOL_FALSE_KEYS.has(key) && isFalsyProp(val)) return true;
    if (PRIVATE_ENUM_KEYS.has(key) && isPrivateTagName(val)) return true;
    if (PRIVATE_TAG_KEYS.has(key)) {
      const tokens = val.replace(/^\[|\]$/g, "").split(/[\s,:;"']+/);
      if (tokens.some(isPrivateTagName)) return true;
    }
  }
  return false;
}

function headingDepth(block: Extract<MdBlock, { t: "heading" }>): number {
  return block.orgDepth ?? block.level;
}

// ------------------------------------------------------------------ structural pre-scan

function parseTodoLogging(rawValue: string, target: Set<string>): void {
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  for (const token of trimmed.split(/\s+/)) {
    if (!token || token === "|") continue;
    const paren = token.indexOf("(");
    if (paren >= 0 && token.endsWith(")")) {
      const suffix = token.slice(paren + 1, -1);
      if (suffix.includes("@") || suffix.includes("!")) {
        const word = token.slice(0, paren).replace(/\|/g, "");
        if (word) target.add(word);
      }
    }
  }
}

function scanOrgStructure(
  rawLines: readonly string[],
  omittedLines: Uint8Array,
  uncertain: UncertainIssue[],
  loggedDoneKeywords: Set<string>,
): { filePrivate: boolean; startupLogRepeat: boolean; codeLines: Uint8Array } {
  const n = rawLines.length;
  const codeLines = new Uint8Array(n + 1);
  let filePrivate = false;
  let startupLogRepeat = false;

  const markRange = (a: number, b: number, omit: boolean): void => {
    for (let k = Math.max(1, a); k <= Math.min(n, b); k++) {
      codeLines[k] = 1;
      if (omit) omittedLines[k] = 1;
    }
  };

  const scanSlice = (fromIdx: number, toIdx: number, quoteDepth: number, allowFileLevel: boolean): void => {
    let seenHeading = false;
    let i = fromIdx;
    while (i < toIdx) {
      const line = rawLines[i]!;
      const lineNo = i + 1;

      if (ORG_COMMENT_LINE.test(line)) {
        codeLines[lineNo] = 1;
        omittedLines[lineNo] = 1;
        i++;
        continue;
      }

      const endOrphan = ORG_END.exec(line);
      if (endOrphan) {
        uncertain.push({ startLine: lineNo, endLine: lineNo, message: "Section contains an unmatched Org block end." });
        i++;
        continue;
      }
      if (ORG_DYN_END.test(line)) {
        uncertain.push({ startLine: lineNo, endLine: lineNo, message: "Section contains an unmatched Org dynamic block end." });
        i++;
        continue;
      }
      if (ORG_DRAWER_END.test(line)) {
        uncertain.push({ startLine: lineNo, endLine: lineNo, message: "Section contains an unmatched Org drawer end." });
        i++;
        continue;
      }

      if (PEM_BEGIN.test(line)) {
        let j = i + 1;
        while (j < toIdx && !PEM_END.test(rawLines[j]!)) j++;
        if (j < toIdx) {
          markRange(lineNo, j + 1, true);
          i = j + 1;
        } else {
          uncertain.push({ startLine: lineNo, endLine: toIdx, message: "Section contains an unfinished key block." });
          i = toIdx;
        }
        continue;
      }

      const begin = ORG_BEGIN.exec(line);
      if (begin) {
        const kind = begin[1]!.toLowerCase();
        const isQuoteLike = kind === "quote" || kind === "verse" || kind === "center";
        let endIdx = -1;
        let nestedSameKind = -1;
        for (let j = i + 1; j < toIdx; j++) {
          const inner = rawLines[j]!;
          const innerBegin = ORG_BEGIN.exec(inner);
          if (innerBegin && innerBegin[1]!.toLowerCase() === kind) {
            nestedSameKind = j + 1;
            break;
          }
          const innerEnd = ORG_END.exec(inner);
          if (innerEnd && innerEnd[1]!.toLowerCase() === kind) {
            endIdx = j;
            break;
          }
        }
        if (nestedSameKind >= 0) {
          uncertain.push({
            startLine: lineNo,
            endLine: toIdx,
            message: "Section contains unsupported nested Org blocks.",
          });
          i = toIdx;
          continue;
        }
        if (endIdx < 0) {
          uncertain.push({
            startLine: lineNo,
            endLine: toIdx,
            message: "Section contains an unfinished Org block.",
          });
          i = toIdx;
          continue;
        }
        if (isQuoteLike) {
          if (quoteDepth + 1 > MAX_NESTING_DEPTH) {
            uncertain.push({
              startLine: lineNo,
              endLine: endIdx + 1,
              message: "Section exceeds supported quote nesting depth.",
            });
          } else {
            scanSlice(i + 1, endIdx, quoteDepth + 1, false);
          }
        } else {
          markRange(lineNo, endIdx + 1, true);
        }
        i = endIdx + 1;
        continue;
      }

      if (ORG_DYN_BEGIN.test(line)) {
        let j = i + 1;
        while (j < toIdx && !ORG_DYN_END.test(rawLines[j]!) && !ORG_HEADING.test(rawLines[j]!)) j++;
        if (j < toIdx && ORG_DYN_END.test(rawLines[j]!)) {
          markRange(lineNo, j + 1, true);
          i = j + 1;
        } else {
          uncertain.push({
            startLine: lineNo,
            endLine: Math.max(lineNo, j),
            message: "Section contains an unfinished Org dynamic block.",
          });
          i = j;
        }
        continue;
      }

      const drawer = ORG_DRAWER.exec(line);
      if (drawer && !ORG_DRAWER_END.test(line)) {
        let j = i + 1;
        while (j < toIdx && !ORG_DRAWER_END.test(rawLines[j]!) && !ORG_HEADING.test(rawLines[j]!)) j++;
        if (j < toIdx && ORG_DRAWER_END.test(rawLines[j]!)) {
          if (allowFileLevel && !seenHeading && drawer[1]!.toUpperCase() === "PROPERTIES") {
            const props: [string, string][] = [];
            for (let k = i + 1; k < j; k++) {
              const pm = ORG_PROPERTY.exec(rawLines[k]!);
              if (pm) props.push([pm[1]!.replace(/\+$/, ""), pm[2]!.trim()]);
            }
            if (propsMarkPrivate(props)) filePrivate = true;
          }
          markRange(lineNo, j + 1, true);
          i = j + 1;
        } else {
          uncertain.push({
            startLine: lineNo,
            endLine: Math.max(lineNo, j),
            message: "Section contains an unfinished Org drawer.",
          });
          i = j;
        }
        continue;
      }

      if (/^\s*:(?:\s|$)/.test(line)) {
        let j = i;
        while (j < toIdx && /^\s*:(?:\s|$)/.test(rawLines[j]!)) j++;
        markRange(lineNo, j, true);
        i = j;
        continue;
      }

      const isOrgStructuralLine = (l: string): boolean =>
        ORG_HEADING.test(l) ||
        ORG_KEYWORD.test(l) ||
        ORG_TODO_DIRECTIVE.test(l) ||
        ORG_BEGIN.test(l) ||
        ORG_END.test(l) ||
        ORG_DYN_BEGIN.test(l) ||
        ORG_DYN_END.test(l) ||
        (ORG_DRAWER.test(l) && !ORG_DRAWER_END.test(l)) ||
        ORG_DRAWER_END.test(l);

      if (ORG_RESULTS_LINE.test(line)) {
        codeLines[lineNo] = 1;
        omittedLines[lineNo] = 1;
        // Mark the immediately attached results block (without a blank line) as omitted.
        let j = i + 1;
        if (j < toIdx && rawLines[j]!.trim() !== "" && !ORG_HEADING.test(rawLines[j]!)) {
          const resBegin = ORG_BEGIN.exec(rawLines[j]!);
          if (resBegin) {
            i = j;
            continue;
          }
          const resDrawer = ORG_DRAWER.exec(rawLines[j]!);
          if (resDrawer && !ORG_DRAWER_END.test(rawLines[j]!)) {
            i = j;
            continue;
          }
          while (j < toIdx && rawLines[j]!.trim() !== "" && !isOrgStructuralLine(rawLines[j]!)) {
            codeLines[j + 1] = 1;
            omittedLines[j + 1] = 1;
            j++;
          }
          i = j;
          continue;
        }
        i++;
        continue;
      }

      if (ORG_FOOTNOTE_DEF.test(line)) {
        codeLines[lineNo] = 1;
        omittedLines[lineNo] = 1;
        let j = i + 1;
        while (j < toIdx && rawLines[j]!.trim() !== "" && !isOrgStructuralLine(rawLines[j]!)) {
          codeLines[j + 1] = 1;
          omittedLines[j + 1] = 1;
          j++;
        }
        i = j;
        continue;
      }

      const todoDir = ORG_TODO_DIRECTIVE.exec(line);
      if (todoDir && quoteDepth === 0) {
        parseTodoLogging(todoDir[1]!, loggedDoneKeywords);
        codeLines[lineNo] = 1;
        omittedLines[lineNo] = 1;
        i++;
        continue;
      }

      const kw = ORG_KEYWORD.exec(line);
      if (kw) {
        const key = kw[1]!.toUpperCase();
        const val = kw[2]!.trim();
        if (allowFileLevel && quoteDepth === 0) {
          if (key === "FILETAGS") {
            const tags = val.split(/[\s:]+/).map((t) => t.trim()).filter(Boolean);
            if (tags.some(isPrivateTagName)) filePrivate = true;
          } else if (key === "PROPERTY") {
            const pm = /^(\S+)(?:[ \t]+(.*))?$/.exec(val);
            if (pm) {
              const propKey = pm[1]!.replace(/\+$/, "");
              const propVal = (pm[2] ?? "").trim();
              if (propsMarkPrivate([[propKey, propVal]])) filePrivate = true;
            }
          } else if (key === "EXPORT_EXCLUDE_TAGS" || key === "ARCHIVE") {
            // Ignored as metadata; specific headings carry their own tags.
          } else if (propsMarkPrivate([[key, val]])) {
            filePrivate = true;
          }
        }
        if (quoteDepth === 0 && key === "STARTUP") {
          if (/\b(?:logrepeat|lognoterepeat|logredeadline|logreschedule)\b/i.test(val)) {
            startupLogRepeat = true;
          }
        }
        codeLines[lineNo] = 1;
        omittedLines[lineNo] = 1;
        i++;
        continue;
      }

      if (ORG_HEADING.test(line)) seenHeading = true;
      i++;
    }
  };

  scanSlice(0, n, 0, true);
  return { filePrivate, startupLogRepeat, codeLines };
}

// ------------------------------------------------------------------ bounded YAML & TOML frontmatter scanning

function leadingIndentWidth(line: string): number {
  let col = 0;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

function unescapeDoubleQuoted(inner: string, allowYamlExtras: boolean): string | undefined {
  let out = "";
  let k = 0;
  while (k < inner.length) {
    const ch = inner[k]!;
    if (ch !== "\\") {
      out += ch;
      k++;
      continue;
    }
    if (k + 1 >= inner.length) return undefined;
    const esc = inner[k + 1]!;
    switch (esc) {
      case "\\": out += "\\"; k += 2; break;
      case '"': out += '"'; k += 2; break;
      case "b": out += "\b"; k += 2; break;
      case "t": out += "\t"; k += 2; break;
      case "n": out += "\n"; k += 2; break;
      case "f": out += "\f"; k += 2; break;
      case "r": out += "\r"; k += 2; break;
      case "u": {
        const hex = inner.slice(k + 2, k + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        const cp = Number.parseInt(hex, 16);
        if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
        out += String.fromCharCode(cp);
        k += 6;
        break;
      }
      case "U": {
        const hex = inner.slice(k + 2, k + 10);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) return undefined;
        const cp = Number.parseInt(hex, 16);
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
        out += String.fromCodePoint(cp);
        k += 10;
        break;
      }
      default: {
        if (!allowYamlExtras) return undefined;
        if (esc === "/") { out += "/"; k += 2; }
        else if (esc === " ") { out += " "; k += 2; }
        else if (esc === "0") { out += "\0"; k += 2; }
        else if (esc === "a") { out += "\x07"; k += 2; }
        else if (esc === "v") { out += "\x0b"; k += 2; }
        else if (esc === "e") { out += "\x1b"; k += 2; }
        else if (esc === "x") {
          const hex = inner.slice(k + 2, k + 4);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          k += 4;
        } else {
          return undefined;
        }
        break;
      }
    }
  }
  return out;
}

/**
 * Strip a YAML inline `# ...` comment from a single frontmatter line, respecting
 * single- and double-quoted scalars and ignoring quotes inside plain scalars (e.g. `Alice's`).
 */
function stripYamlLineComment(raw: string): { text: string; unclosedQuote: boolean } {
  let quote: "'" | '"' | null = null;
  let canOpenQuote = true;
  let justClosedQuote = false;
  let k = 0;
  while (k < raw.length) {
    const ch = raw[k]!;
    if (quote === "'") {
      if (ch === "'") {
        if (raw[k + 1] === "'") { k += 2; continue; }
        quote = null;
        canOpenQuote = false;
        justClosedQuote = true;
      }
      k++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && k + 1 < raw.length) { k += 2; continue; }
      if (ch === '"') {
        quote = null;
        canOpenQuote = false;
        justClosedQuote = true;
      }
      k++;
      continue;
    }
    if (ch === "#" && (k === 0 || raw[k - 1] === " " || raw[k - 1] === "\t")) {
      return { text: raw.slice(0, k), unclosedQuote: false };
    }
    if ((ch === '"' || ch === "'") && canOpenQuote) {
      quote = ch;
      justClosedQuote = false;
      k++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      k++;
      continue;
    }
    if (ch === "[" || ch === "," || ch === "{") {
      canOpenQuote = true;
      justClosedQuote = false;
    } else if (ch === ":" && (justClosedQuote || k + 1 === raw.length || raw[k + 1] === " " || raw[k + 1] === "\t")) {
      canOpenQuote = true;
      justClosedQuote = false;
    } else if (ch === "-" && canOpenQuote && (k + 1 === raw.length || raw[k + 1] === " " || raw[k + 1] === "\t")) {
      canOpenQuote = true;
      justClosedQuote = false;
    } else {
      canOpenQuote = false;
      justClosedQuote = false;
    }
    k++;
  }
  return { text: raw, unclosedQuote: quote !== null };
}

function parseYamlScalar(raw: string): { ok: true; value: string; quoted: boolean } | { ok: false } {
  if (raw === "") return { ok: true, value: "", quoted: false };
  if (raw.startsWith('"')) {
    let k = 1;
    while (k < raw.length) {
      if (raw[k] === "\\") { k += 2; continue; }
      if (raw[k] === '"') {
        if (k !== raw.length - 1) return { ok: false };
        const unescaped = unescapeDoubleQuoted(raw.slice(1, k), true);
        if (unescaped === undefined) return { ok: false };
        return { ok: true, value: unescaped, quoted: true };
      }
      k++;
    }
    return { ok: false };
  }
  if (raw.startsWith("'")) {
    let k = 1;
    while (k < raw.length) {
      if (raw[k] === "'") {
        if (raw[k + 1] === "'") { k += 2; continue; }
        if (k !== raw.length - 1) return { ok: false };
        return { ok: true, value: raw.slice(1, k).replace(/''/g, "'"), quoted: true };
      }
      k++;
    }
    return { ok: false };
  }
  return { ok: true, value: raw, quoted: false };
}

function findYamlFlowArrayClose(src: string, start: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let canOpenQuote = false;
  let k = start;
  while (k < src.length) {
    const ch = src[k]!;
    if (quote === "'") {
      if (ch === "'") {
        if (src[k + 1] === "'") { k += 2; continue; }
        quote = null;
        canOpenQuote = false;
      }
      k++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && k + 1 < src.length) { k += 2; continue; }
      if (ch === '"') {
        quote = null;
        canOpenQuote = false;
      }
      k++;
      continue;
    }
    if ((ch === '"' || ch === "'") && canOpenQuote) {
      quote = ch;
      k++;
      continue;
    }
    if (ch === "[") {
      depth++;
      canOpenQuote = true;
    } else if (ch === "]") {
      depth--;
      canOpenQuote = false;
      if (depth === 0) return k;
    } else if (ch === ",") {
      canOpenQuote = true;
    } else if (ch !== " " && ch !== "\t") {
      canOpenQuote = false;
    }
    k++;
  }
  return -1;
}

function parseYamlFlowArray(raw: string): { ok: true; items: string[] } | { ok: false } {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return { ok: false };
  const inner = raw.slice(1, -1);
  const items: string[] = [];
  let k = 0;
  while (k < inner.length) {
    while (k < inner.length && (inner[k] === " " || inner[k] === "\t")) k++;
    if (k >= inner.length) break;
    const ch = inner[k]!;
    if (ch === "," || ch === "[" || ch === "]" || ch === "{" || ch === "}" || ch === "&" || ch === "*" || ch === "!") {
      return { ok: false };
    }
    if (ch === '"' || ch === "'") {
      const start = k;
      k++;
      let closed = false;
      while (k < inner.length) {
        if (ch === '"' && inner[k] === "\\") { k += 2; continue; }
        if (ch === "'" && inner[k] === "'" && inner[k + 1] === "'") { k += 2; continue; }
        if (inner[k] === ch) { closed = true; k++; break; }
        k++;
      }
      if (!closed) return { ok: false };
      const parsed = parseYamlScalar(inner.slice(start, k));
      if (!parsed.ok) return { ok: false };
      items.push(parsed.value);
      while (k < inner.length && (inner[k] === " " || inner[k] === "\t")) k++;
      if (k < inner.length) {
        if (inner[k] !== ",") return { ok: false };
        k++;
      }
    } else {
      const start = k;
      while (k < inner.length && inner[k] !== ",") {
        const curCh = inner[k]!;
        if (curCh === "[" || curCh === "]" || curCh === "{" || curCh === "}") return { ok: false };
        if (curCh === ":" && (k + 1 === inner.length || inner[k + 1] === " " || inner[k + 1] === "\t" || inner[k + 1] === ",")) {
          return { ok: false };
        }
        k++;
      }
      const item = inner.slice(start, k).trim();
      if (!item) return { ok: false };
      items.push(item);
      if (k < inner.length && inner[k] === ",") k++;
    }
  }
  return { ok: true, items };
}

function parseYamlMappingEntry(trimmed: string): { key: string; valStr: string } | { ambiguous: true } | null {
  if (trimmed.startsWith('"')) {
    let k = 1;
    let close = -1;
    while (k < trimmed.length) {
      if (trimmed[k] === "\\") { k += 2; continue; }
      if (trimmed[k] === '"') { close = k; break; }
      k++;
    }
    if (close < 0) return { ambiguous: true };
    let after = close + 1;
    while (after < trimmed.length && (trimmed[after] === " " || trimmed[after] === "\t")) after++;
    if (trimmed[after] !== ":") return null;
    const key = unescapeDoubleQuoted(trimmed.slice(1, close), true);
    if (key === undefined) return { ambiguous: true };
    return { key, valStr: trimmed.slice(after + 1).trim() };
  }
  if (trimmed.startsWith("'")) {
    let k = 1;
    let close = -1;
    while (k < trimmed.length) {
      if (trimmed[k] === "'") {
        if (trimmed[k + 1] === "'") { k += 2; continue; }
        close = k;
        break;
      }
      k++;
    }
    if (close < 0) return { ambiguous: true };
    let after = close + 1;
    while (after < trimmed.length && (trimmed[after] === " " || trimmed[after] === "\t")) after++;
    if (trimmed[after] !== ":") return null;
    const key = trimmed.slice(1, close).replace(/''/g, "'");
    return { key, valStr: trimmed.slice(after + 1).trim() };
  }
  if (/^(?:\?(?:\s|$)|[&*!{]|%(?:YAML|TAG)\b)/.test(trimmed)) return { ambiguous: true };
  let colonIdx = -1;
  for (let k = 0; k < trimmed.length; k++) {
    if (trimmed[k] === ":" && (k + 1 === trimmed.length || trimmed[k + 1] === " " || trimmed[k + 1] === "\t")) {
      colonIdx = k;
      break;
    }
  }
  if (colonIdx <= 0) return null;
  const key = trimmed.slice(0, colonIdx).trim();
  if (!key || key === "<<" || /^[&*!\[{?]/.test(key)) return { ambiguous: true };
  return { key, valStr: trimmed.slice(colonIdx + 1).trim() };
}

/**
 * Bounded YAML-subset frontmatter scanner (not a general-purpose YAML evaluator).
 * Supports mappings (including quoted keys and inline `#` comments), indented and
 * zero-indent block lists, single/multi-line flat flow arrays, and block scalars;
 * fails closed on unsupported or ambiguous constructs (anchors, aliases, merges,
 * flow mappings, nested/unclosed flow arrays, unclosed quotes).
 */
function scanYamlFrontmatter(fmLines: readonly string[]): { filePrivate: boolean; ambiguous: boolean } {
  const props: [string, string][] = [];
  const keyStack: { indent: number; key: string; expectingBlock: boolean }[] = [];

  const collectFlowArray = (firstVal: string, startIdx: number): { items: string[]; endIdx: number } | undefined => {
    let buf = firstVal;
    let cur = startIdx;
    while (true) {
      const close = findYamlFlowArrayClose(buf, 0);
      if (close >= 0) {
        if (buf.slice(close + 1).trim() !== "") return undefined;
        const parsed = parseYamlFlowArray(buf.slice(0, close + 1));
        if (!parsed.ok) return undefined;
        return { items: parsed.items, endIdx: cur };
      }
      cur++;
      if (cur >= fmLines.length) return undefined;
      const nextStripped = stripYamlLineComment(fmLines[cur]!);
      if (nextStripped.unclosedQuote) return undefined;
      const piece = nextStripped.text.trim();
      if (piece) buf += ` ${piece}`;
    }
  };

  let idx = 0;
  while (idx < fmLines.length) {
    const raw = fmLines[idx]!;
    const indent = leadingIndentWidth(raw);
    const stripped = stripYamlLineComment(raw);
    if (stripped.unclosedQuote) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
    const trimmed = stripped.text.trim();
    if (!trimmed) {
      idx++;
      continue;
    }

    // YAML block sequence item (both zero-indent `- item` and indented `  - item`).
    const seqMatch = /^-(?:([ \t]+)(.*)|[ \t]*)$/.exec(trimmed);
    if (seqMatch) {
      while (keyStack.length > 0 && keyStack[keyStack.length - 1]!.indent > indent) {
        keyStack.pop();
      }
      const owner = keyStack[keyStack.length - 1];
      if (!owner || !owner.expectingBlock) {
        return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      }
      const itemRaw = (seqMatch[2] ?? "").trim();
      if (!itemRaw) {
        idx++;
        continue;
      }
      if (itemRaw.startsWith("[")) {
        const flow = collectFlowArray(itemRaw, idx);
        if (!flow) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
        for (const item of flow.items) props.push([owner.key, item]);
        idx = flow.endIdx + 1;
        continue;
      }
      if (/^[&*!{?]|^-(?:[ \t]|$)/.test(itemRaw)) {
        return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      }
      const nestedEntry = parseYamlMappingEntry(itemRaw);
      if (nestedEntry && "ambiguous" in nestedEntry) {
        return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      }
      if (nestedEntry) {
        const subIndent = indent + 1 + (seqMatch[1]?.length ?? 1);
        const { key, valStr } = nestedEntry;
        if (valStr === "") {
          props.push([key, ""]);
          keyStack.push({ indent: subIndent, key, expectingBlock: true });
        } else if (valStr.startsWith("[")) {
          const flow = collectFlowArray(valStr, idx);
          if (!flow) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
          for (const item of flow.items) props.push([key, item]);
          idx = flow.endIdx + 1;
          continue;
        } else if (/^[&*!{|>]/.test(valStr)) {
          return { filePrivate: propsMarkPrivate(props), ambiguous: true };
        } else {
          const scalar = parseYamlScalar(valStr);
          if (!scalar.ok) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
          props.push([key, scalar.value]);
          keyStack.push({ indent: subIndent, key, expectingBlock: false });
        }
        idx++;
        continue;
      }
      const scalar = parseYamlScalar(itemRaw);
      if (!scalar.ok) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      props.push([owner.key, scalar.value]);
      idx++;
      continue;
    }

    const entry = parseYamlMappingEntry(trimmed);
    if (entry && "ambiguous" in entry) {
      return { filePrivate: propsMarkPrivate(props), ambiguous: true };
    }
    if (entry) {
      while (keyStack.length > 0 && keyStack[keyStack.length - 1]!.indent >= indent) {
        keyStack.pop();
      }
      const { key, valStr } = entry;
      if (valStr === "") {
        props.push([key, ""]);
        keyStack.push({ indent, key, expectingBlock: true });
        idx++;
        continue;
      }
      if (/^[|>](?:[+-]\d*|\d*[+-]?)$/.test(valStr)) {
        const bodyLines: string[] = [];
        let j = idx + 1;
        while (j < fmLines.length) {
          const cand = fmLines[j]!;
          if (cand.trim() === "") {
            bodyLines.push("");
            j++;
            continue;
          }
          if (leadingIndentWidth(cand) <= indent) break;
          bodyLines.push(cand.trim());
          j++;
        }
        props.push([key, bodyLines.join("\n").trim()]);
        idx = j;
        continue;
      }
      if (valStr.startsWith("[")) {
        const flow = collectFlowArray(valStr, idx);
        if (!flow) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
        for (const item of flow.items) props.push([key, item]);
        idx = flow.endIdx + 1;
        continue;
      }
      if (/^[&*!{|>]/.test(valStr)) {
        return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      }
      const scalar = parseYamlScalar(valStr);
      if (!scalar.ok) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      props.push([key, scalar.value]);
      keyStack.push({ indent, key, expectingBlock: false });
      idx++;
      continue;
    }

    // Indented plain scalar continuation under an open key (e.g. `private:\n  true`).
    const owner = keyStack[keyStack.length - 1];
    if (owner && indent > owner.indent) {
      if (/^[&*!{[|>]/.test(trimmed)) {
        return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      }
      const scalar = parseYamlScalar(trimmed);
      if (!scalar.ok) return { filePrivate: propsMarkPrivate(props), ambiguous: true };
      if (owner.expectingBlock) {
        props.push([owner.key, scalar.value]);
      } else if (props.length > 0 && props[props.length - 1]![0] === owner.key) {
        const last = props[props.length - 1]!;
        last[1] = `${last[1]} ${scalar.value}`.trim();
      }
      idx++;
      continue;
    }

    return { filePrivate: propsMarkPrivate(props), ambiguous: true };
  }

  return { filePrivate: propsMarkPrivate(props), ambiguous: false };
}

const TOML_BARE_KEY_Y = /[A-Za-z0-9_-]+/y;
const TOML_BOOL_Y = /(?:true|false)(?=[\s,#\]\n]|$)/y;
const TOML_DATETIME_Y = /(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?=[\s,#\]\n]|$)/y;
const TOML_NUMBER_Y = /[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|inf|nan|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?=[\s,#\]\n]|$)/y;

/**
 * Bounded TOML-subset frontmatter scanner.
 * Supports bare/quoted/dotted keys, `[table]`/`[[table]]` headers, single-line and
 * multi-line basic/literal strings, booleans/numbers/dates, `#` comments, and flat
 * single-line or multi-line arrays; fails closed on unclosed, nested, or ambiguous
 * constructs (e.g. inline tables, nested arrays, unquoted identifiers, bad syntax).
 */
function scanTomlFrontmatter(fmLines: readonly string[]): { filePrivate: boolean; ambiguous: boolean } {
  const src = fmLines.join("\n");
  const len = src.length;
  let pos = 0;
  const props: [string, string][] = [];

  const fail = (): { filePrivate: boolean; ambiguous: boolean } => ({
    filePrivate: propsMarkPrivate(props),
    ambiguous: true,
  });

  const skipHws = (): void => {
    while (pos < len && (src[pos] === " " || src[pos] === "\t")) pos++;
  };

  const skipComment = (): void => {
    if (pos < len && src[pos] === "#") {
      while (pos < len && src[pos] !== "\n") pos++;
    }
  };

  const skipWsAndComments = (): void => {
    while (pos < len) {
      const ch = src[pos];
      if (ch === " " || ch === "\t" || ch === "\n") { pos++; continue; }
      if (ch === "#") { skipComment(); continue; }
      break;
    }
  };

  const expectLineEnd = (): boolean => {
    skipHws();
    skipComment();
    if (pos >= len) return true;
    if (src[pos] === "\n") { pos++; return true; }
    return false;
  };

  const readBasicString = (multiline: boolean): string | undefined => {
    if (multiline && src[pos] === "\n") pos++;
    let raw = "";
    while (pos < len) {
      const ch = src[pos]!;
      if (!multiline && ch === "\n") return undefined;
      if (ch === "\\") {
        if (multiline) {
          let look = pos + 1;
          while (look < len && (src[look] === " " || src[look] === "\t")) look++;
          if (look < len && src[look] === "\n") {
            pos = look + 1;
            while (pos < len && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\n")) pos++;
            continue;
          }
        }
        if (pos + 1 >= len) return undefined;
        raw += src.slice(pos, pos + 2);
        pos += 2;
        continue;
      }
      if (ch === '"') {
        if (!multiline) {
          pos++;
          return unescapeDoubleQuoted(raw, false);
        }
        let run = 1;
        while (pos + run < len && src[pos + run] === '"') run++;
        if (run >= 3) {
          if (run > 5) return undefined;
          raw += '"'.repeat(run - 3);
          pos += run;
          return unescapeDoubleQuoted(raw, false);
        }
        raw += '"'.repeat(run);
        pos += run;
        continue;
      }
      raw += ch;
      pos++;
    }
    return undefined;
  };

  const readLiteralString = (multiline: boolean): string | undefined => {
    if (multiline && src[pos] === "\n") pos++;
    let out = "";
    while (pos < len) {
      const ch = src[pos]!;
      if (!multiline && ch === "\n") return undefined;
      if (ch === "'") {
        if (!multiline) {
          pos++;
          return out;
        }
        let run = 1;
        while (pos + run < len && src[pos + run] === "'") run++;
        if (run >= 3) {
          if (run > 5) return undefined;
          out += "'".repeat(run - 3);
          pos += run;
          return out;
        }
        out += "'".repeat(run);
        pos += run;
        continue;
      }
      out += ch;
      pos++;
    }
    return undefined;
  };

  const readKeySegment = (): string | undefined => {
    if (pos >= len) return undefined;
    if (src[pos] === '"') {
      if (src.startsWith('"""', pos)) return undefined;
      pos++;
      return readBasicString(false);
    }
    if (src[pos] === "'") {
      if (src.startsWith("'''", pos)) return undefined;
      pos++;
      return readLiteralString(false);
    }
    const m = execSticky(TOML_BARE_KEY_Y, src, pos);
    if (!m) return undefined;
    pos += m[0].length;
    return m[0];
  };

  const readKeyPath = (): string[] | undefined => {
    const first = readKeySegment();
    if (first === undefined) return undefined;
    const segs = [first];
    while (true) {
      skipHws();
      if (pos < len && src[pos] === ".") {
        pos++;
        skipHws();
        const next = readKeySegment();
        if (next === undefined) return undefined;
        segs.push(next);
      } else {
        break;
      }
    }
    return segs;
  };

  const readScalarValue = (): string | undefined => {
    if (pos >= len) return undefined;
    if (src.startsWith('"""', pos)) { pos += 3; return readBasicString(true); }
    if (src.startsWith("'''", pos)) { pos += 3; return readLiteralString(true); }
    if (src[pos] === '"') { pos += 1; return readBasicString(false); }
    if (src[pos] === "'") { pos += 1; return readLiteralString(false); }
    const b = execSticky(TOML_BOOL_Y, src, pos);
    if (b) { pos += b[0].length; return b[0]; }
    const dt = execSticky(TOML_DATETIME_Y, src, pos);
    if (dt) { pos += dt[0].length; return dt[0]; }
    const num = execSticky(TOML_NUMBER_Y, src, pos);
    if (num) { pos += num[0].length; return num[0]; }
    return undefined;
  };

  const readArray = (): string[] | undefined => {
    if (src[pos] !== "[") return undefined;
    pos++;
    const items: string[] = [];
    while (true) {
      skipWsAndComments();
      if (pos >= len) return undefined;
      if (src[pos] === "]") { pos++; return items; }
      if (src[pos] === "[" || src[pos] === "{") return undefined;
      const val = readScalarValue();
      if (val === undefined) return undefined;
      items.push(val);
      skipWsAndComments();
      if (pos >= len) return undefined;
      if (src[pos] === ",") { pos++; continue; }
      if (src[pos] === "]") { pos++; return items; }
      return undefined;
    }
  };

  while (pos < len) {
    skipWsAndComments();
    if (pos >= len) break;

    if (src[pos] === "[") {
      const isArrayTable = src[pos + 1] === "[";
      pos += isArrayTable ? 2 : 1;
      skipHws();
      const segs = readKeyPath();
      if (!segs) return fail();
      skipHws();
      if (isArrayTable) {
        if (src[pos] !== "]" || src[pos + 1] !== "]") return fail();
        pos += 2;
      } else {
        if (src[pos] !== "]") return fail();
        pos += 1;
      }
      if (!expectLineEnd()) return fail();
      for (const seg of segs) {
        if (PRIVATE_PRESENCE_KEYS.has(seg.trim().toLowerCase())) props.push([seg, ""]);
      }
      continue;
    }

    const segs = readKeyPath();
    if (!segs) return fail();
    const leafKey = segs[segs.length - 1]!;
    skipHws();
    if (src[pos] !== "=") return fail();
    pos++;
    skipHws();
    if (pos >= len || src[pos] === "\n" || src[pos] === "#") return fail();

    if (src[pos] === "[") {
      const items = readArray();
      if (!items) return fail();
      if (!expectLineEnd()) return fail();
      for (const item of items) props.push([leafKey, item]);
    } else if (src[pos] === "{") {
      return fail();
    } else {
      const val = readScalarValue();
      if (val === undefined) return fail();
      if (!expectLineEnd()) return fail();
      props.push([leafKey, val]);
    }
  }

  return { filePrivate: propsMarkPrivate(props), ambiguous: false };
}

function scanMarkdownStructure(
  rawLines: readonly string[],
  omittedLines: Uint8Array,
  refDefs: Set<string>,
  uncertain: UncertainIssue[],
): { filePrivate: boolean; codeLines: Uint8Array } {
  const n = rawLines.length;
  const codeLines = new Uint8Array(n + 1);
  let filePrivate = false;
  let i = 0;

  const markRange = (a: number, b: number, omit: boolean): void => {
    for (let k = Math.max(1, a); k <= Math.min(n, b); k++) {
      codeLines[k] = 1;
      if (omit) omittedLines[k] = 1;
    }
  };

  // Frontmatter at line 1 (YAML `---` or TOML `+++`).
  if (n > 0 && rawLines[0] === "---") {
    const end = rawLines.findIndex((l, idx) => idx > 0 && (l === "---" || l === "..."));
    if (end > 0) {
      const fm = scanYamlFrontmatter(rawLines.slice(1, end));
      if (fm.filePrivate) filePrivate = true;
      else if (fm.ambiguous) {
        uncertain.push({
          startLine: 1,
          endLine: n,
          message: "Note contains unsupported or ambiguous YAML frontmatter.",
        });
      }
      markRange(1, end + 1, true);
      i = end + 1;
    } else if (n > 1 && (/^[A-Za-z_][\w .-]*:\s*/.test(rawLines[1]!) || /^(?:"(?:[^"\\]|\\.)+"|'(?:[^']|'')+')[ \t]*:/.test(rawLines[1]!))) {
      uncertain.push({
        startLine: 1,
        endLine: n,
        message: "Note contains unfinished YAML frontmatter.",
      });
      i = n;
    }
  } else if (n > 0 && rawLines[0] === "+++") {
    const end = rawLines.findIndex((l, idx) => idx > 0 && l === "+++");
    if (end > 0) {
      const fm = scanTomlFrontmatter(rawLines.slice(1, end));
      if (fm.filePrivate) filePrivate = true;
      else if (fm.ambiguous) {
        uncertain.push({
          startLine: 1,
          endLine: n,
          message: "Note contains unsupported or ambiguous TOML frontmatter.",
        });
      }
      markRange(1, end + 1, true);
      i = end + 1;
    } else {
      uncertain.push({
        startLine: 1,
        endLine: n,
        message: "Note contains unfinished TOML frontmatter.",
      });
      i = n;
    }
  }

  let prevBlankOrBreak = true;
  let inList = false;

  while (i < n) {
    const line = rawLines[i]!;
    const lineNo = i + 1;

    if (line.trim() === "") {
      prevBlankOrBreak = true;
      i++;
      continue;
    }

    if (PEM_BEGIN.test(line)) {
      let j = i + 1;
      while (j < n && !PEM_END.test(rawLines[j]!)) j++;
      if (j < n) {
        markRange(lineNo, j + 1, true);
        i = j + 1;
        prevBlankOrBreak = true;
        continue;
      }
      uncertain.push({ startLine: lineNo, endLine: n, message: "Section contains an unfinished key block." });
      i = n;
      continue;
    }

    // Track quote nesting and fences inside quotes as well as at top level.
    let stripped = line;
    let qDepth = 0;
    while (/^ {0,3}>/.test(stripped)) {
      qDepth++;
      stripped = stripped.replace(/^ {0,3}> ?/, "");
    }
    if (qDepth > MAX_NESTING_DEPTH) {
      uncertain.push({ startLine: lineNo, endLine: lineNo, message: "Section exceeds supported blockquote nesting depth." });
      i++;
      continue;
    }

    const fence = MD_FENCE.exec(stripped);
    if (fence) {
      const marker = fence[2]!;
      const closeRe = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
      let j = i + 1;
      let closed = false;
      while (j < n) {
        let candidate = rawLines[j]!;
        let candDepth = 0;
        while (candDepth < qDepth && /^ {0,3}>/.test(candidate)) {
          candDepth++;
          candidate = candidate.replace(/^ {0,3}> ?/, "");
        }
        if (candDepth < qDepth) break;
        if (closeRe.test(candidate)) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        markRange(lineNo, j + 1, true);
        i = j + 1;
        prevBlankOrBreak = true;
        inList = false;
        continue;
      }
      uncertain.push({
        startLine: lineNo,
        endLine: Math.max(lineNo, j),
        message: "Section contains an unfinished fenced code block.",
      });
      i = Math.max(i + 1, j);
      continue;
    }

    // Top-level 4-space / tab indented code blocks (which markdown.ts does not parse as code).
    if (qDepth === 0 && !inList && prevBlankOrBreak && /^(?: {4}|\t)\S/.test(line)) {
      let j = i;
      while (j < n && (rawLines[j]!.trim() === "" || /^(?: {4}|\t)/.test(rawLines[j]!))) j++;
      let end = j - 1;
      while (end > i && rawLines[end]!.trim() === "") end--;
      markRange(lineNo, end + 1, true);
      i = end + 1;
      prevBlankOrBreak = true;
      continue;
    }

    // Markdown footnote definition `[^id]: ...` and indented continuations.
    if (qDepth === 0 && MD_FOOTNOTE_DEF.test(line)) {
      let j = i + 1;
      while (j < n && (rawLines[j]!.trim() === "" || /^(?: {2,}|\t)/.test(rawLines[j]!))) {
        if (rawLines[j]!.trim() === "") {
          if (j + 1 < n && /^(?: {2,}|\t)\S/.test(rawLines[j + 1]!)) { j++; continue; }
          break;
        }
        j++;
      }
      markRange(lineNo, j, true);
      i = j;
      prevBlankOrBreak = true;
      inList = false;
      continue;
    }

    // Markdown reference link definition `[id]: url "title"`.
    const refDef = qDepth === 0 ? MD_REF_DEF.exec(line) : null;
    if (refDef) {
      refDefs.add(refDef[1]!.trim().replace(/\s+/g, " ").toLowerCase());
      let endLine = lineNo;
      if (i + 1 < n && /^\s*(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/.test(rawLines[i + 1]!)) {
        endLine = lineNo + 1;
        i++;
      }
      markRange(lineNo, endLine, true);
      i++;
      prevBlankOrBreak = true;
      inList = false;
      continue;
    }

    if (qDepth === 0 && MD_ATX.test(line)) {
      prevBlankOrBreak = true;
      inList = false;
    } else if (qDepth === 0 && /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(line) && !/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      prevBlankOrBreak = false;
      inList = true;
    } else if (qDepth === 0 && !/^(?: {2,}|\t)/.test(line)) {
      prevBlankOrBreak = false;
      inList = false;
    } else {
      prevBlankOrBreak = false;
    }

    i++;
  }

  return { filePrivate, codeLines };
}

/**
 * Scan non-code lines for HTML comments (`<!-- ... -->`), Obsidian comments (`%% ... %%`),
 * and multi-line or unclosed raw HTML tags (`<script>`, `<div ...>`, etc.).
 * Records unclosed constructs as uncertain boundaries and multi-line closed constructs
 * as character masks + omitted interior lines.
 */
function scanCommentsAndRawHtml(
  rawLines: readonly string[],
  codeLines: Uint8Array,
  omittedLines: Uint8Array,
  uncertain: UncertainIssue[],
  crossLineMasks: CharSpan[],
  isOrg: boolean,
): void {
  const n = rawLines.length;

  // Build flat buffer of non-code lines separated by `\n`, mapping flat offset -> (line, col).
  // Code/drawer/frontmatter lines become blank lines so multi-line constructs cannot silently
  // cross over them, while keeping exact 1:1 physical line alignment.
  const lineStarts: number[] = [0];
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const text = codeLines[i + 1] ? "" : rawLines[i]!;
    parts.push(text);
    lineStarts.push(lineStarts[i]! + text.length + 1);
  }
  const flat = parts.join("\n");

  const offsetToPos = (off: number): { line: number; col: number } => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= off) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, col: off - lineStarts[lo]! };
  };

  const recordSpan = (startOff: number, endOff: number): void => {
    const a = offsetToPos(startOff);
    const b = offsetToPos(endOff);
    if (b.line > a.line) {
      crossLineMasks.push({ startLine: a.line, startCol: a.col, endLine: b.line, endCol: b.col });
      for (let ln = a.line + 1; ln < b.line; ln++) omittedLines[ln] = 1;
      // If the start or end line contains nothing outside the comment/HTML span, omit it too.
      if (a.col === 0 || rawLines[a.line - 1]!.slice(0, a.col).trim() === "") {
        const tail = a.line === b.line ? rawLines[a.line - 1]!.slice(b.col).trim() : "";
        if (!tail) omittedLines[a.line] = 1;
      }
      if (rawLines[b.line - 1]!.slice(b.col).trim() === "") {
        const head = a.line === b.line ? rawLines[b.line - 1]!.slice(0, a.col).trim() : "";
        if (!head) omittedLines[b.line] = 1;
      }
    }
  };

  let i = 0;
  while (i < flat.length) {
    const ch = flat[i]!;

    // Skip inline code spans so literal `<!--` or `<tag>` inside backticks does not trigger.
    if (ch === "`") {
      let run = 1;
      while (flat[i + run] === "`") run++;
      const close = findInlineBacktickClose(flat, i + run, run);
      if (close >= 0) {
        i = close + run;
        continue;
      }
      i += run;
      continue;
    }
    if (isOrg && (ch === "~" || ch === "=") && (i === 0 || /[\s('"{\-]/.test(flat[i - 1]!)) && flat[i + 1] && !/\s/.test(flat[i + 1]!)) {
      const close = findOrgVerbatimClose(flat, i, ch);
      if (close > i + 1) {
        i = close + 1;
        continue;
      }
    }
    if (isOrg && flat.startsWith("<<<", i)) {
      const m = execSticky(ORG_TRIPLE_TARGET_Y, flat, i);
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    if (isOrg && flat.startsWith("<<", i)) {
      const m = execSticky(ORG_DOUBLE_TARGET_Y, flat, i);
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    if (isOrg && flat.startsWith("@@", i)) {
      const m = execSticky(ORG_EXPORT_SNIPPET_Y, flat, i);
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    if (isOrg && flat.startsWith("{{{", i)) {
      const close = flat.indexOf("}}}", i + 3);
      if (close >= 0) {
        i = close + 3;
        continue;
      }
    }
    if (flat.startsWith("![[", i) || flat.startsWith("[[", i)) {
      const openLen = flat[i] === "!" ? 3 : 2;
      const close = flat.indexOf("]]", i + openLen);
      if (close >= 0) {
        i = close + 2;
        continue;
      }
    }

    // HTML comment `<!-- ... -->`.
    if (flat.startsWith("<!--", i)) {
      const close = flat.indexOf("-->", i + 4);
      if (close < 0) {
        const pos = offsetToPos(i);
        uncertain.push({
          startLine: pos.line,
          endLine: n,
          message: "Section contains an unfinished HTML comment.",
        });
        break;
      }
      recordSpan(i, close + 3);
      i = close + 3;
      continue;
    }

    // Obsidian comment `%% ... %%`.
    if (flat.startsWith("%%", i)) {
      const close = flat.indexOf("%%", i + 2);
      if (close < 0) {
        const pos = offsetToPos(i);
        uncertain.push({
          startLine: pos.line,
          endLine: n,
          message: "Section contains an unfinished comment.",
        });
        break;
      }
      recordSpan(i, close + 2);
      i = close + 2;
      continue;
    }

    // Raw HTML element `<tag ...>...</tag>` (distinguishing autolinks `<https://...>` / `<a@b.c>`).
    if (ch === "<") {
      const open = matchHtmlOpenTag(flat, i);
      if (open) {
        if (open.end < 0) {
          const pos = offsetToPos(i);
          uncertain.push({
            startLine: pos.line,
            endLine: n,
            message: "Section contains unfinished raw HTML.",
          });
          i++;
          continue;
        }
        if (open.selfClosing || VOID_HTML_TAGS.has(open.tag)) {
          recordSpan(i, open.end);
          i = open.end;
          continue;
        }
        const closeEnd = findMatchingHtmlClose(flat, open.end, open.tag);
        if (closeEnd < 0) {
          const pos = offsetToPos(i);
          uncertain.push({
            startLine: pos.line,
            endLine: n,
            message: "Section contains unfinished raw HTML.",
          });
          i = open.end;
          continue;
        }
        recordSpan(i, closeEnd);
        i = closeEnd;
        continue;
      }
    }

    i++;
  }
}

function findInlineBacktickClose(src: string, from: number, run: number): number {
  let k = from;
  while (k < src.length) {
    const at = src.indexOf("`", k);
    if (at < 0) return -1;
    let count = 1;
    while (src[at + count] === "`") count++;
    if (count === run) return at;
    k = at + count;
  }
  return -1;
}

function findOrgVerbatimClose(src: string, openIdx: number, ch: string): number {
  let j = openIdx + 1;
  while (j < src.length && j - openIdx < 400) {
    if (src[j] === ch && !/\s/.test(src[j - 1]!) && (j + 1 === src.length || /[\s\-.,;:!?'")}\]]/.test(src[j + 1]!))) {
      return j;
    }
    if (src[j] === "\n" && src[j + 1] === "\n") break;
    j++;
  }
  return -1;
}

function matchHtmlOpenTag(src: string, at: number): { tag: string; end: number; selfClosing: boolean } | undefined {
  if (src[at] !== "<") return undefined;
  const head = execSticky(HTML_OPEN_HEAD_Y, src, at);
  if (!head) return undefined;
  const tag = head[1]!.toLowerCase();
  // Exclude autolinks `<https://...>` / `<mailto:...>` / `<a@b.c>` (lookahead already excludes `:` and `@`).
  let k = at + 1 + tag.length;
  let quote: string | null = null;
  while (k < src.length) {
    const c = src[k]!;
    if (quote) {
      if (c === quote) quote = null;
      k++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      k++;
      continue;
    }
    if (c === "<") return { tag, end: -1, selfClosing: false };
    if (c === ">") {
      const selfClosing = src[k - 1] === "/";
      return { tag, end: k + 1, selfClosing };
    }
    k++;
  }
  return { tag, end: -1, selfClosing: false };
}

function findMatchingHtmlClose(src: string, from: number, tag: string): number {
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  if (RAW_HTML_TEXT_TAGS.has(tag)) {
    closeRe.lastIndex = from;
    const m = closeRe.exec(src);
    return m ? closeRe.lastIndex : -1;
  }
  let depth = 1;
  let k = from;
  while (k < src.length) {
    const lt = src.indexOf("<", k);
    if (lt < 0) return -1;
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      if (end < 0) return -1;
      k = end + 3;
      continue;
    }
    closeRe.lastIndex = lt;
    const cm = closeRe.exec(src);
    if (cm && cm.index === lt) {
      depth--;
      k = closeRe.lastIndex;
      if (depth === 0) return k;
      continue;
    }
    const nested = matchHtmlOpenTag(src, lt);
    if (nested && nested.end > 0 && nested.tag === tag && !nested.selfClosing) {
      depth++;
      k = nested.end;
      continue;
    }
    k = lt + 1;
  }
  return -1;
}

/** Also verify parsed code blocks (including inside lists/quotes) have genuine closing fences. */
function verifyParsedBlocks(blocks: readonly MdBlock[], rawLines: readonly string[], isOrg: boolean, uncertain: UncertainIssue[], depth = 0): void {
  if (depth > MAX_NESTING_DEPTH) {
    if (blocks.length) {
      uncertain.push({
        startLine: blocks[0]!.line[0],
        endLine: blocks[blocks.length - 1]!.line[1],
        message: "Section exceeds supported block nesting depth.",
      });
    }
    return;
  }
  for (const b of blocks) {
    if (b.t === "code" && !isOrg) {
      const firstRaw = rawLines[b.line[0] - 1] ?? "";
      const strippedFirst = firstRaw.replace(/^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d+[.)])[ \t]+|[ \t]+)+/, "");
      const open = MD_FENCE.exec(strippedFirst);
      if (open) {
        const marker = open[2]!;
        const lastRaw = rawLines[b.line[1] - 1] ?? "";
        const strippedLast = lastRaw.replace(/^(?:[ \t]*>[ \t]?|[ \t]+)+/, "");
        const closeRe = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
        if (b.line[1] <= b.line[0] || !closeRe.test(strippedLast)) {
          uncertain.push({
            startLine: b.line[0],
            endLine: b.line[1],
            message: "Section contains an unfinished fenced code block.",
          });
        }
      }
    } else if (b.t === "quote" || b.t === "callout") {
      verifyParsedBlocks(b.c, rawLines, isOrg, uncertain, depth + 1);
    } else if (b.t === "list") {
      for (const item of b.items) {
        verifyParsedBlocks(item.c, rawLines, isOrg, uncertain, depth + 1);
      }
    }
  }
}

function parseCheckedDocument(path: string, text: string, opts: { rejectMixedEol: boolean }): CheckedDoc {
  const rel = normalizePagePath(path);
  validateSourceText(text, opts.rejectMixedEol);
  const isOrg = isOrgPath(rel);
  const { lines, rawLines, eol, trailingNewline } = splitPhysicalLines(text);
  const normalized = rawLines.join("\n");

  const omittedLines = new Uint8Array(rawLines.length + 1);
  const refDefs = new Set<string>();
  const uncertain: UncertainIssue[] = [];
  const crossLineMasks: CharSpan[] = [];
  const loggedDoneKeywords = new Set<string>();

  let filePrivate = false;
  let startupLogRepeat = false;
  let codeLines: Uint8Array;
  if (isOrg) {
    const res = scanOrgStructure(rawLines, omittedLines, uncertain, loggedDoneKeywords);
    filePrivate = res.filePrivate;
    startupLogRepeat = res.startupLogRepeat;
    codeLines = res.codeLines;
  } else {
    const res = scanMarkdownStructure(rawLines, omittedLines, refDefs, uncertain);
    filePrivate = res.filePrivate;
    codeLines = res.codeLines;
  }

  scanCommentsAndRawHtml(rawLines, codeLines, omittedLines, uncertain, crossLineMasks, isOrg);

  const doc = isOrg ? parseOrg(normalized) : parseMarkdown(normalized);
  verifyParsedBlocks(doc.blocks, rawLines, isOrg, uncertain);
  const rawTasks = pageTasks(rel, doc.blocks);

  return {
    rel,
    isOrg,
    eol,
    trailingNewline,
    normalized,
    lines,
    rawLines,
    doc,
    rawTasks,
    scan: {
      omittedLines,
      refDefs,
      filePrivate,
      uncertain,
      crossLineMasks,
      startupLogRepeat,
      loggedDoneKeywords,
    },
  };
}

// ------------------------------------------------------------------ inline & text sanitization

function preserveNewlines(slice: string): string {
  let out = "";
  for (let i = 0; i < slice.length; i++) {
    if (slice.charCodeAt(i) === 10) out += "\n";
  }
  return out;
}

/** Apply any multi-line comment/HTML masks to a physical line slice `[fromLine..toLine]`. */
function applyCrossLineMasks(
  rawLines: readonly string[],
  fromLine: number,
  toLine: number,
  masks: readonly CharSpan[],
  omittedLines?: Uint8Array,
): string[] {
  const out: string[] = [];
  for (let ln = fromLine; ln <= toLine; ln++) {
    if (omittedLines?.[ln]) {
      out.push("");
      continue;
    }
    const line = rawLines[ln - 1] ?? "";
    const intervals: [number, number][] = [];
    for (const m of masks) {
      if (ln < m.startLine || ln > m.endLine) continue;
      if (ln > m.startLine && ln < m.endLine) {
        intervals.push([0, line.length]);
      } else if (ln === m.startLine && ln === m.endLine) {
        intervals.push([m.startCol, m.endCol]);
      } else if (ln === m.startLine) {
        intervals.push([m.startCol, line.length]);
      } else if (ln === m.endLine) {
        intervals.push([0, m.endCol]);
      }
    }
    if (!intervals.length) {
      out.push(line);
      continue;
    }
    intervals.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [intervals[0]!];
    for (let k = 1; k < intervals.length; k++) {
      const [s, e] = intervals[k]!;
      const last = merged[merged.length - 1]!;
      if (s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }
    let cur = 0;
    let built = "";
    for (const [s, e] of merged) {
      built += line.slice(cur, s);
      cur = Math.max(cur, e);
    }
    built += line.slice(cur);
    out.push(built);
  }
  return out;
}

function findBracketClose(src: string, from: number): number {
  let depth = 0;
  for (let k = from; k < src.length; k++) {
    const ch = src[k]!;
    if (ch === "\\") { k++; continue; }
    if (ch === "`") {
      let run = 1;
      while (src[k + run] === "`") run++;
      const close = findInlineBacktickClose(src, k + run, run);
      if (close >= 0) { k = close + run - 1; continue; }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      if (depth === 0) return k;
      depth--;
    }
  }
  return -1;
}

function parseMdLinkDestEnd(src: string, from: number): number {
  let k = from;
  while (src[k] === " " || src[k] === "\t") k++;
  if (src[k] === ")") return k + 1;
  if (src[k] === "<") {
    const close = src.indexOf(">", k + 1);
    if (close < 0) return -1;
    k = close + 1;
  } else {
    let depth = 0;
    const start = k;
    while (k < src.length) {
      const ch = src[k]!;
      if (ch === "\\" && k + 1 < src.length) { k += 2; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        if (depth === 0) break;
        depth--;
      } else if (/\s/.test(ch)) break;
      k++;
    }
    if (k === start) return -1;
  }
  while (src[k] === " " || src[k] === "\t") k++;
  if (src[k] === '"' || src[k] === "'") {
    const q = src[k]!;
    const close = src.indexOf(q, k + 1);
    if (close < 0) return -1;
    k = close + 1;
    while (src[k] === " " || src[k] === "\t") k++;
  }
  return src[k] === ")" ? k + 1 : -1;
}

/**
 * Strip unsafe inline constructs from raw block text while preserving exact `\n` line counts:
 * HTML comments, Obsidian comments, raw HTML elements, inline code, Org babel/macros/export
 * snippets/targets/footnotes, Peers markers, all Markdown/Org links & images & embeds (both
 * label and target), autolinks, bare URLs, and inline attributes.
 */
function stripUnsafeInline(src: string, isOrg: boolean, refDefs: ReadonlySet<string>): string {
  let out = "";
  let copyFrom = 0;
  let i = 0;
  const n = src.length;

  /** If removing a span leaves empty paired emphasis delimiters (e.g. `**` + `**`), drop them too. */
  const skipRemoved = (start: number, end: number): number => {
    if (start > copyFrom) out += src.slice(copyFrom, start);
    const nl = preserveNewlines(src.slice(start, end));
    let next = end;
    if (!nl) {
      let strippedWrap = false;
      for (const delim of ["***", "___", "**", "__", "~~", "=="]) {
        if (out.endsWith(delim) && src.startsWith(delim, end)) {
          out = out.slice(0, -delim.length);
          next = end + delim.length;
          strippedWrap = true;
          break;
        }
      }
      if (!strippedWrap && isOrg) {
        const prev = out[out.length - 1];
        const nextCh = src[end];
        if (prev && prev === nextCh && (prev === "*" || prev === "/" || prev === "_" || prev === "+")) {
          const beforePrev = out[out.length - 2];
          const afterNext = src[end + 1];
          if ((!beforePrev || /[\s('"{\-]/.test(beforePrev)) && (!afterNext || /[\s\-.,;:!?'")}\]]/.test(afterNext))) {
            out = out.slice(0, -1);
            next = end + 1;
          }
        }
      }
    } else {
      out += nl;
    }
    copyFrom = next;
    return next;
  };

  while (i < n) {
    const ch = src[i]!;

    // HTML comments `<!-- ... -->`.
    if (src.startsWith("<!--", i)) {
      const close = src.indexOf("-->", i + 4);
      if (close < 0) throw new Error("Section contains an unfinished HTML comment.");
      i = skipRemoved(i, close + 3);
      continue;
    }

    // Obsidian comments `%% ... %%`.
    if (src.startsWith("%%", i)) {
      const close = src.indexOf("%%", i + 2);
      if (close < 0) throw new Error("Section contains an unfinished comment.");
      i = skipRemoved(i, close + 2);
      continue;
    }

    // Inline code spans (Markdown backticks).
    if (ch === "`") {
      let run = 1;
      while (src[i + run] === "`") run++;
      const close = findInlineBacktickClose(src, i + run, run);
      if (close >= 0) {
        i = skipRemoved(i, close + run);
        continue;
      }
      i += run;
      continue;
    }

    // Org inline verbatim/code `~...~` and `=...=`.
    if (isOrg && (ch === "~" || ch === "=") && (i === 0 || /[\s('"{\-]/.test(src[i - 1]!)) && src[i + 1] && !/\s/.test(src[i + 1]!)) {
      const close = findOrgVerbatimClose(src, i, ch);
      if (close > i + 1) {
        i = skipRemoved(i, close + 1);
        continue;
      }
    }

    // Org Babel inline code: `src_lang[...]{...}` and `call_name[...](...)[...]`.
    if (isOrg && (src.startsWith("src_", i) || src.startsWith("call_", i)) && (i === 0 || /[\s('"{\-]/.test(src[i - 1]!))) {
      const babel = execSticky(ORG_BABEL_INLINE_Y, src, i);
      if (babel) {
        i = skipRemoved(i, i + babel[0].length);
        continue;
      }
    }

    // Org macros `{{{...}}}` and export snippets `@@backend:...@@`.
    if (isOrg && src.startsWith("{{{", i)) {
      const close = src.indexOf("}}}", i + 3);
      if (close >= 0) {
        i = skipRemoved(i, close + 3);
        continue;
      }
    }
    if (isOrg && src.startsWith("@@", i)) {
      const m = execSticky(ORG_EXPORT_SNIPPET_Y, src, i);
      if (m) {
        i = skipRemoved(i, i + m[0].length);
        continue;
      }
    }

    // Org radio / dedicated targets `<<<...>>>` and `<<...>>`.
    if (isOrg && src.startsWith("<<", i)) {
      const radio = src.startsWith("<<<", i)
        ? execSticky(ORG_TRIPLE_TARGET_Y, src, i)
        : execSticky(ORG_DOUBLE_TARGET_Y, src, i);
      if (radio) {
        i = skipRemoved(i, i + radio[0].length);
        continue;
      }
    }

    // Raw HTML tags, DOCTYPE, CDATA, processing instructions, autolinks `<scheme:...>`.
    if (ch === "<") {
      if (src.startsWith("<![CDATA[", i)) {
        const close = src.indexOf("]]>", i + 9);
        if (close < 0) throw new Error("Section contains unfinished raw markup.");
        i = skipRemoved(i, close + 3);
        continue;
      }
      if ((src[i + 1] === "!" && /[A-Za-z]/.test(src[i + 2] ?? "")) || src.startsWith("<?", i)) {
        const close = src.indexOf(">", i + 2);
        if (close < 0) throw new Error("Section contains unfinished raw markup.");
        i = skipRemoved(i, close + 1);
        continue;
      }
      // Autolink `<scheme:...>` or `<user@host.tld>`.
      const autolink = execSticky(AUTOLINK_Y, src, i);
      if (autolink) {
        i = skipRemoved(i, i + autolink[0].length);
        continue;
      }
      // Closing HTML tag `</tag>`.
      const closeTag = execSticky(CLOSE_HTML_TAG_Y, src, i);
      if (closeTag) {
        i = skipRemoved(i, i + closeTag[0].length);
        continue;
      }
      // Opening HTML tag `<tag ...>...</tag>` or void/self-closing `<tag .../>`.
      const open = matchHtmlOpenTag(src, i);
      if (open) {
        if (open.end < 0) throw new Error("Section contains unfinished raw HTML.");
        if (open.selfClosing || VOID_HTML_TAGS.has(open.tag)) {
          i = skipRemoved(i, open.end);
          continue;
        }
        const closeEnd = findMatchingHtmlClose(src, open.end, open.tag);
        if (closeEnd < 0) throw new Error("Section contains unfinished raw HTML.");
        i = skipRemoved(i, closeEnd);
        continue;
      }
    }

    // Embeds `![[...]]`, Org links `[[...][...]]` / `[[...]]`, wikilinks `[[...]]`, Peers markers `[[peers:...]]`.
    if (src.startsWith("![[", i) || src.startsWith("[[", i)) {
      const start = i;
      const openLen = src[i] === "!" ? 3 : 2;
      const close = src.indexOf("]]", i + openLen);
      if (close >= 0) {
        i = skipRemoved(start, close + 2);
        continue;
      }
    }

    // Markdown inline links/images `!?[label](dest)`, reference links `!?[label][ref]`,
    // footnotes `[^id]` / `[fn:...]`, and shortcut reference links `[ref]`.
    if ((ch === "!" && src[i + 1] === "[") || ch === "[") {
      const isImg = ch === "!";
      const labelStart = i + (isImg ? 2 : 1);
      const labelEnd = findBracketClose(src, labelStart);
      if (labelEnd >= 0) {
        const label = src.slice(labelStart, labelEnd);
        // Inline link/image: `!?[label](dest)`.
        if (src[labelEnd + 1] === "(") {
          const destEnd = parseMdLinkDestEnd(src, labelEnd + 2);
          if (destEnd >= 0) {
            i = skipRemoved(i, destEnd);
            continue;
          }
        }
        // Full or collapsed reference link/image: `!?[label][ref]` or `!?[label][]`.
        if (src[labelEnd + 1] === "[") {
          const refEnd = findBracketClose(src, labelEnd + 2);
          if (refEnd >= 0) {
            i = skipRemoved(i, refEnd + 1);
            continue;
          }
        }
        // Org footnote `[fn:...]` or Markdown footnote `[^...]`.
        if (!isImg && (label.startsWith("^") || (isOrg && label.startsWith("fn:")))) {
          i = skipRemoved(i, labelEnd + 1);
          continue;
        }
        // Shortcut reference link `[ref]` matching a defined link reference.
        if (!isImg && refDefs.size > 0 && refDefs.has(label.trim().replace(/\s+/g, " ").toLowerCase())) {
          i = skipRemoved(i, labelEnd + 1);
          continue;
        }
      }
    }

    // Bare URLs and URI schemes (`https://`, `http://`, `ftp://`, `file:`, `mailto:`, `javascript:`, `data:`, `obsidian://`, `www.`).
    if (((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) &&
      (i === 0 || /[\s('"{\[.,;:]/.test(src[i - 1]!))) {
      const isWww = (ch === "w" || ch === "W") && (src[i + 3] === ".");
      const colonAt = isWww ? -1 : src.indexOf(":", i + 1);
      if (isWww || (colonAt > i && colonAt - i <= 20)) {
        const url = execSticky(BARE_URL_Y, src, i);
        if (url) {
          let len = url[0].length;
          while (len > 0 && /[.,;:!?)]/.test(url[0][len - 1]!)) len--;
          if (len > 0) {
            i = skipRemoved(i, i + len);
            continue;
          }
        }
      }
    }

    // Inline Pandoc/Kramdown attributes `{.class #id key=val}` or `{: .class}`.
    if (ch === "{") {
      const attr = execSticky(INLINE_ATTR_Y, src, i);
      if (attr) {
        i = skipRemoved(i, i + attr[0].length);
        continue;
      }
    }

    i++;
  }

  return copyFrom === 0 ? src : out + src.slice(copyFrom);
}

/** Defense-in-depth plain rendering from parsed inline AST: drops any link/wikilink/img/embed/code node. */
function safeInlinePlain(nodes: readonly MdInline[]): string {
  let out = "";
  for (const n of nodes) {
    switch (n.t) {
      case "text":
        out += n.v;
        break;
      case "tag":
        out += `#${n.v}`;
        break;
      case "br":
        out += " ";
        break;
      case "em":
      case "strong":
      case "del":
      case "mark":
        out += safeInlinePlain(n.c);
        break;
      case "link":
      case "wikilink":
      case "img":
      case "embed":
      case "code":
        break;
    }
  }
  return out;
}

/** Sanitize a single line after raw multi-line stripping and strip formatting/residual unsafe tokens. */
function finalizeCleanLine(line: string, isOrg: boolean): string {
  if (!line.trim()) return "";
  const nodes = isOrg ? parseOrgInline(line) : parseInline(line);
  // Strip invisible control/bidi characters first: inside a tag or URL they would hide it from the checks below.
  let text = safeInlinePlain(nodes).replace(/[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g, "");
  // Final defense-in-depth strip for any residual URLs or HTML tags after unescaping. Removing one part can
  // join the text around it into a new tag or URL, so repeat until nothing changes.
  let before: string;
  let pass = 0;
  do {
    before = text;
    // Deep nesting is never real writing: drop the brackets instead of peeling one layer per pass.
    if (++pass > 8) text = text.replace(/[<>]/g, "");
    text = text.replace(/(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:mailto|file|javascript|vbscript|data):)[^\s<>)\]]+/gi, "");
    text = text.replace(/\bwww\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:\/[^\s<>)\]]*)?/gi, "");
    text = text.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "");
  } while (text !== before);
  return text.replace(/[ \t]+/g, " ").trim();
}

function sanitizeLineRange(
  rawLines: readonly string[],
  fromLine: number,
  toLine: number,
  isOrg: boolean,
  refDefs: ReadonlySet<string>,
  crossLineMasks: readonly CharSpan[],
  omittedLines: Uint8Array,
  transform?: (line: string, index: number) => string,
): string[] {
  const masked = applyCrossLineMasks(rawLines, fromLine, toLine, crossLineMasks, omittedLines);
  const prepared = transform ? masked.map((l, idx) => (l ? transform(l, idx) : "")) : masked;
  const stripped = stripUnsafeInline(prepared.join("\n"), isOrg, refDefs);
  return stripped.split("\n").map((l) => finalizeCleanLine(l, isOrg));
}

function inlineHasPrivateTag(list: readonly MdInline[]): boolean {
  for (const n of list) {
    if (n.t === "tag" && isPrivateTagName(n.v)) return true;
    if ((n.t === "em" || n.t === "strong" || n.t === "del" || n.t === "mark") && inlineHasPrivateTag(n.c)) {
      return true;
    }
  }
  return false;
}

function hasPrivateInlineTag(rawText: string, isOrg: boolean, refDefs: ReadonlySet<string>): boolean {
  if (!rawText.includes("#") && (!isOrg || !rawText.includes(":"))) return false;
  // Strip comments, code, links, URLs, and HTML first so URL fragments or code spans don't trigger.
  const stripped = stripUnsafeInline(rawText, isOrg, refDefs);
  if (stripped.includes("#")) {
    for (const line of stripped.split("\n")) {
      if (!line.includes("#")) continue;
      if (inlineHasPrivateTag(parseInline(line))) return true;
    }
  }
  if (isOrg && stripped.includes(":")) {
    for (const line of stripped.split("\n")) {
      const m = /\s+(:[\w@#%:]+:)\s*$/.exec(line);
      if (m && m[1]!.split(":").some(isPrivateTagName)) return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ Org heading & planning helpers

function extractOrgHeadingRawTitle(rawLine: string, block: Extract<MdBlock, { t: "heading" }>): string {
  const m = ORG_HEADING.exec(rawLine);
  if (!m) return "";
  let rest = m[2]!;
  if (block.todo && rest.startsWith(block.todo) && (rest.length === block.todo.length || /^\s/.test(rest[block.todo.length]!))) {
    rest = rest.slice(block.todo.length).trimStart();
  }
  if (block.priority) {
    const pr = /^\[#[A-Z0-9]\]\s*(.*)$/.exec(rest);
    if (pr) rest = pr[1]!;
  }
  if (block.tags?.length) {
    const tg = /^(.*?)\s+(:[\w@#%:]+:)\s*$/.exec(rest);
    if (tg) rest = tg[1]!;
  }
  return rest;
}

function isOrgCommentHeading(rawTitle: string): boolean {
  return /^COMMENT(?:\s|$)/.test(rawTitle);
}

function isHeadingPrivate(
  block: Extract<MdBlock, { t: "heading" }>,
  blockIdx: number,
  allBlocks: readonly MdBlock[],
  checked: CheckedDoc,
): boolean {
  const rawLine = checked.rawLines[block.line[0] - 1] ?? "";
  if (checked.isOrg) {
    const rawTitle = extractOrgHeadingRawTitle(rawLine, block);
    if (isOrgCommentHeading(rawTitle)) return true;
    if (block.tags?.some(isPrivateTagName)) return true;
    if (hasPrivateInlineTag(rawTitle, true, checked.scan.refDefs)) return true;
    for (const meta of orgHeadingMetadata(allBlocks, blockIdx)) {
      if (meta.t === "drawer" && meta.name === "PROPERTIES" &&
        propsMarkPrivate(meta.props.map(([k, v]) => [k.replace(/\+$/, ""), v]))) return true;
    }
    return false;
  }
  const headingText = block.line[1] > block.line[0]
    ? checked.rawLines.slice(block.line[0] - 1, block.line[1] - 1).join("\n")
    : (MD_ATX.exec(rawLine)?.[2] ?? "");
  return hasPrivateInlineTag(headingText, false, checked.scan.refDefs);
}

/** Validate one Org planning timestamp strictly (matching brackets, real calendar date, known suffixes only). */
function parseStrictOrgTimestamp(
  kind: "SCHEDULED" | "DEADLINE" | "CLOSED",
  open: "<" | "[",
  body: string,
  close: ">" | "]",
  rawToken: string,
  line: number,
): ParsedPlanStamp | undefined {
  if ((open === "<" && close !== ">") || (open === "[" && close !== "]")) return undefined;
  const trimmed = body.trim();
  const dateMatch = /^(\d{4}-\d{2}-\d{2})(?:\s+([A-Za-z]{2,4}))?(?:\s+((?:[01]\d|2[0-3]):[0-5]\d(?:-(?:[01]\d|2[0-3]):[0-5]\d)?))?(.*)$/.exec(trimmed);
  if (!dateMatch) return undefined;
  const iso = dateMatch[1]!;
  if (!parseIsoDate(iso)) return undefined;
  let rest = (dateMatch[4] ?? "").trim();
  let repeater: string | undefined;
  let rangeRepeater: string | undefined;
  let sawWarning = false;
  if (rest) {
    for (const tok of rest.split(/\s+/)) {
      if (/^(?:\+\+|\.\+|\+)[1-9]\d*[hdwmy]\/[1-9]\d*[hdwmy]$/.test(tok)) {
        if (repeater || rangeRepeater) return undefined;
        rangeRepeater = tok;
      } else if (/^(?:\+\+|\.\+|\+)[1-9]\d*[hdwmy]$/.test(tok)) {
        if (repeater || rangeRepeater) return undefined;
        repeater = tok;
      } else if (/^--?[1-9]\d*[hdwmy]$/.test(tok)) {
        if (sawWarning) return undefined;
        sawWarning = true;
      } else {
        return undefined;
      }
    }
  }
  return {
    kind,
    open,
    close,
    body: trimmed,
    iso,
    ...(repeater ? { repeater } : {}),
    ...(rangeRepeater ? { rangeRepeater } : {}),
    rawToken,
    line,
  };
}

function collectHeadingPlanning(
  allBlocks: readonly MdBlock[],
  headingIdx: number,
  rawLines: readonly string[],
): {
  stamps: ParsedPlanStamp[];
  invalidPlanning: boolean;
  duplicateKind: boolean;
  trailingMalformed: boolean;
} {
  const stamps: ParsedPlanStamp[] = [];
  const seenKinds = new Set<string>();
  let invalidPlanning = false;
  let duplicateKind = false;
  const meta = Array.from(orgHeadingMetadata(allBlocks, headingIdx));

  for (const sub of meta) {
    if (sub.t !== "planning") continue;
    const lineNo = sub.line[0];
    const line = rawLines[lineNo - 1] ?? "";
    const matches = Array.from(line.matchAll(PLANNING_TOKEN));
    if (!matches.length) {
      invalidPlanning = true;
      continue;
    }
    for (const m of matches) {
      const kind = m[1] as "SCHEDULED" | "DEADLINE" | "CLOSED";
      if (seenKinds.has(kind)) duplicateKind = true;
      seenKinds.add(kind);
      const parsed = parseStrictOrgTimestamp(
        kind,
        m[2] as "<" | "[",
        m[3]!,
        m[4] as ">" | "]",
        m[0],
        lineNo,
      );
      if (!parsed) invalidPlanning = true;
      else stamps.push(parsed);
    }
  }

  const after = allBlocks[headingIdx + meta.length + 1];
  const trailingMalformed = !!(after && PLANNING_LINE_START.test(rawLines[after.line[0] - 1] ?? ""));

  return { stamps, invalidPlanning, duplicateKind, trailingMalformed };
}

// ------------------------------------------------------------------ section selection & boundary checks

type SectionSelection = {
  start: number;
  end: number;
  headingBlock?: Extract<MdBlock, { t: "heading" }>;
  headingBlockIndex?: number;
  headingDepthValue?: number;
};

function resolveSection(checked: CheckedDoc, heading?: number): SectionSelection {
  const totalLines = checked.rawLines.length;
  const { doc, scan } = checked;

  if (heading !== undefined) {
    if (typeof heading !== "number" || !Number.isInteger(heading) || heading < 1 || heading > totalLines) {
      throw new Error("Heading line must be a valid 1-based line number in the note.");
    }
  }

  if (scan.filePrivate) {
    throw new Error("This note is marked non-public.");
  }

  if (heading === undefined) {
    // Whole note: every uncertain issue anywhere in the note invalidates boundaries.
    if (scan.uncertain.length > 0) {
      throw new Error(scan.uncertain[0]!.message);
    }
    return { start: 1, end: totalLines };
  }

  // Reject if an unfinished construct before/at `heading` obscures the heading itself.
  for (const issue of scan.uncertain) {
    if (issue.startLine <= heading && issue.endLine >= heading) {
      throw new Error(issue.message);
    }
  }
  if (scan.omittedLines[heading]) {
    throw new Error("Selected heading is inside non-public or omitted content.");
  }
  for (const mask of scan.crossLineMasks) {
    if (heading >= mask.startLine && heading <= mask.endLine) {
      throw new Error("Selected heading crosses a comment or raw HTML boundary.");
    }
  }

  // Locate exact top-level heading at physical line `heading`, tracking ancestor privacy.
  const ancestors: { depth: number; private: boolean }[] = [];
  let hIdx = -1;
  let hBlock: Extract<MdBlock, { t: "heading" }> | undefined;
  let hPrivate = false;

  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]!;
    if (b.t !== "heading") continue;
    if (scan.omittedLines[b.line[0]]) continue;
    const d = headingDepth(b);
    while (ancestors.length > 0 && ancestors[ancestors.length - 1]!.depth >= d) ancestors.pop();
    const ownPrivate = isHeadingPrivate(b, i, doc.blocks, checked);
    const inheritedPrivate = ancestors.some((a) => a.private) || ownPrivate;
    if (b.line[0] === heading) {
      hIdx = i;
      hBlock = b;
      hPrivate = inheritedPrivate;
      break;
    }
    ancestors.push({ depth: d, private: inheritedPrivate });
  }

  if (!hBlock || hIdx < 0) {
    throw new Error(`No top-level heading was found at line ${heading}.`);
  }
  if (hPrivate) {
    throw new Error("Selected section is private or non-public.");
  }

  const targetDepth = headingDepth(hBlock);
  let end = totalLines;
  for (let j = hIdx + 1; j < doc.blocks.length; j++) {
    const b = doc.blocks[j]!;
    if (b.t !== "heading") continue;
    if (scan.omittedLines[b.line[0]]) continue;
    if (headingDepth(b) <= targetDepth) {
      end = b.line[0] - 1;
      break;
    }
  }

  // Verify no uncertain issue overlaps `[heading, end]` and no multi-line comment/HTML crosses `end`.
  for (const issue of scan.uncertain) {
    if (issue.startLine <= end && issue.endLine >= heading) {
      throw new Error(issue.message);
    }
  }
  for (const mask of scan.crossLineMasks) {
    if ((mask.startLine < heading && mask.endLine >= heading) || (mask.startLine <= end && mask.endLine > end)) {
      throw new Error("Section boundary crosses an unreviewed comment or raw HTML block.");
    }
  }

  return {
    start: heading,
    end,
    headingBlock: hBlock,
    headingBlockIndex: hIdx,
    headingDepthValue: targetDepth,
  };
}

// ------------------------------------------------------------------ assistantView

function buildAssistantView(checked: CheckedDoc, selection: SectionSelection): {
  view: AssistantView;
  visibleClosedTaskTitles: Set<string>;
} {
  const { doc, rawLines, rawTasks, isOrg, scan } = checked;
  const { start, end } = selection;
  const rawTaskByLine = new Map<number, Task>();
  for (const t of rawTasks) rawTaskByLine.set(t.line, t);

  const lines: AssistantLine[] = [];
  const tasks: AssistantTask[] = [];
  const headings: AssistantHeading[] = [];
  const visibleClosedTaskTitles = new Set<string>();
  const emittedLines = new Set<number>();
  let totalLineBytes = 0;

  const pushLine = (line: number, text: string): void => {
    if (!text || line < start || line > end || emittedLines.has(line)) return;
    emittedLines.add(line);
    if (lines.length >= MAX_ASSISTANT_LINES) {
      throw new Error("Selected section exceeds the maximum readable line limit.");
    }
    totalLineBytes += Buffer.byteLength(text, "utf8") + (lines.length > 0 ? 1 : 0);
    if (totalLineBytes > MAX_ASSISTANT_VIEW_BYTES) {
      throw new Error("Selected section exceeds the maximum readable byte limit.");
    }
    lines.push({ line, text });
  };

  const renderList = (
    list: Extract<MdBlock, { t: "list" }>,
    indentLevel: number,
    inQuote: boolean,
  ): void => {
    if (indentLevel > MAX_NESTING_DEPTH) {
      throw new Error("Section exceeds supported list nesting depth.");
    }
    const pad = "  ".repeat(indentLevel);
    for (let idx = 0; idx < list.items.length; idx++) {
      const item: MdListItem = list.items[idx]!;
      if (item.line[0] < start || item.line[0] > end) continue;
      if (scan.omittedLines[item.line[0]]) continue;

      // Check item's own lines for privacy tags (e.g. `#private`).
      const firstPara = item.c[0]?.t === "para" ? item.c[0] : undefined;
      if (firstPara) {
        const rawItemText = applyCrossLineMasks(
          rawLines,
          firstPara.line[0],
          firstPara.line[1],
          scan.crossLineMasks,
          scan.omittedLines,
        ).join("\n");
        if (hasPrivateInlineTag(rawItemText, isOrg, scan.refDefs)) continue;
      }

      const marker = item.task !== null
        ? (item.task ? "- [x] " : "- [ ] ")
        : list.ordered
          ? `${list.start + idx}. `
          : "- ";

      let taskTitle = "";
      if (firstPara) {
        const cleanLines = sanitizeLineRange(
          rawLines,
          firstPara.line[0],
          firstPara.line[1],
          isOrg,
          scan.refDefs,
          scan.crossLineMasks,
          scan.omittedLines,
          (raw, i) => {
            if (i === 0) {
              const m = MD_LIST_PREFIX.exec(raw);
              return m ? m[3]! : raw;
            }
            return raw.trim();
          },
        );
        taskTitle = cleanLines.filter(Boolean).join(" ").replace(/[ \t]+/g, " ").trim();

        if (item.task !== null && !taskTitle) {
          // A task whose title was purely links/code/HTML is omitted conservatively.
        } else {
          for (let k = 0; k < cleanLines.length; k++) {
            const c = cleanLines[k]!;
            if (!c) continue;
            const ln = firstPara.line[0] + k;
            if (scan.omittedLines[ln]) continue;
            if (k === 0) {
              pushLine(ln, `${inQuote ? "> " : ""}${pad}${marker}${c}`);
            } else {
              pushLine(ln, `${inQuote ? "> " : ""}${pad}  ${c}`);
            }
          }
          if (!inQuote && item.task !== null && taskTitle) {
            if (item.task === true) {
              visibleClosedTaskTitles.add(normalizeTaskKey(taskTitle));
            } else {
              const rawTask = rawTaskByLine.get(item.line[0]);
              if (rawTask && !rawTask.done && rawTask.todo === undefined) {
                tasks.push({ line: item.line[0], title: taskTitle });
              }
            }
          }
        }
      }

      // Render nested blocks inside list items (lists and safe paragraphs; omit code/drawers/headings).
      for (const child of item.c) {
        if (child === firstPara) continue;
        if (child.t === "list") {
          renderList(child, indentLevel + 1, inQuote);
        } else if (child.t === "para") {
          renderPara(child, inQuote, pad + "  ");
        } else if (child.t === "quote" || child.t === "callout") {
          renderQuoteOrCallout(child, indentLevel + 1);
        }
        // Conservatively omit nested headings, code, drawers, planning, frontmatter inside list items.
      }
    }
  };

  const renderPara = (block: Extract<MdBlock, { t: "para" }>, inQuote: boolean, prefix = ""): void => {
    if (block.line[1] < start || block.line[0] > end) return;
    const rawSlice = applyCrossLineMasks(
      rawLines,
      block.line[0],
      block.line[1],
      scan.crossLineMasks,
      scan.omittedLines,
    ).join("\n");
    if (hasPrivateInlineTag(rawSlice, isOrg, scan.refDefs)) return;
    const cleanLines = sanitizeLineRange(
      rawLines,
      block.line[0],
      block.line[1],
      isOrg,
      scan.refDefs,
      scan.crossLineMasks,
      scan.omittedLines,
      (raw) => {
        let s = raw;
        if (inQuote && !isOrg) s = s.replace(/^(?: {0,3}> ?)+/, "");
        return s.trim();
      },
    );
    for (let k = 0; k < cleanLines.length; k++) {
      const ln = block.line[0] + k;
      if (ln < start || ln > end || scan.omittedLines[ln]) continue;
      const c = cleanLines[k]!;
      if (!c) continue;
      if (isOrg && PLANNING_LINE_START.test(rawLines[ln - 1] ?? "")) continue;
      pushLine(ln, `${inQuote ? "> " : ""}${prefix}${c}`);
    }
  };

  const renderTable = (block: Extract<MdBlock, { t: "table" }>, inQuote: boolean): void => {
    if (block.line[1] < start || block.line[0] > end) return;
    const renderRowLine = (lineNo: number): void => {
      if (lineNo < start || lineNo > end || scan.omittedLines[lineNo]) return;
      const raw = applyCrossLineMasks(rawLines, lineNo, lineNo, scan.crossLineMasks, scan.omittedLines)[0] ?? "";
      if (hasPrivateInlineTag(raw, isOrg, scan.refDefs)) return;
      let row = inQuote && !isOrg ? raw.replace(/^(?: {0,3}> ?)+/, "") : raw;
      row = row.trim().replace(/^\|/, "").replace(/\|\s*$/, "");
      const cells = row.split("|").map((cell) => {
        const stripped = stripUnsafeInline(cell, isOrg, scan.refDefs);
        return finalizeCleanLine(stripped, isOrg);
      });
      if (!cells.some(Boolean)) return;
      pushLine(lineNo, `${inQuote ? "> " : ""}${cells.join(" | ")}`);
    };
    if (block.headLine !== undefined) renderRowLine(block.headLine);
    for (const ln of block.rowLines) renderRowLine(ln);
  };

  const renderQuoteOrCallout = (
    block: Extract<MdBlock, { t: "quote" | "callout" }>,
    quoteDepth: number,
  ): void => {
    if (block.line[1] < start || block.line[0] > end) return;
    if (quoteDepth > MAX_NESTING_DEPTH) {
      throw new Error("Section exceeds supported quote nesting depth.");
    }
    if (block.t === "callout") {
      // Folded callouts (`-`), private/hidden callout kinds, or callouts with private
      // inline tags in their title omit the entire callout (title and body).
      if (block.fold === "-" || isPrivateTagName(block.kind)) return;
      const maskedFirst = applyCrossLineMasks(
        rawLines,
        block.line[0],
        block.line[0],
        scan.crossLineMasks,
        scan.omittedLines,
      )[0] ?? "";
      const rawFirst = maskedFirst.replace(
        /^(?:[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX-]\][ \t]+)?|[ \t]*>[ \t]?)+/,
        "",
      );
      const calloutMatch = /^\[![A-Za-z][\w-]*\][+-]?[ \t]*(.*)$/.exec(rawFirst);
      const rawTitle = calloutMatch?.[1] ?? "";
      if (rawTitle && hasPrivateInlineTag(rawTitle, false, scan.refDefs)) return;
      if (!calloutMatch && inlineHasPrivateTag(block.title)) return;
      if (rawTitle) {
        const clean = finalizeCleanLine(stripUnsafeInline(rawTitle, false, scan.refDefs), false);
        if (clean) pushLine(block.line[0], `> ${clean}`);
      }
    }
    for (const child of block.c) {
      if (child.t === "para") renderPara(child, true);
      else if (child.t === "list") renderList(child, 0, true);
      else if (child.t === "table") renderTable(child, true);
      else if (child.t === "quote" || child.t === "callout") renderQuoteOrCallout(child, quoteDepth + 1);
      // Headings, tasks, code, drawers, planning inside quotes are omitted conservatively.
    }
  };

  // Walk top-level blocks within `[start, end]`, tracking private/comment subtrees.
  let privateSubtreeDepth: number | null = null;

  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]!;
    if (b.line[1] < start) continue;
    if (b.line[0] > end) break;
    if (b.t === "heading" && scan.omittedLines[b.line[0]]) continue;

    if (b.t === "heading") {
      const d = headingDepth(b);
      if (privateSubtreeDepth !== null && d <= privateSubtreeDepth) {
        privateSubtreeDepth = null;
      }
      if (privateSubtreeDepth !== null) continue;
      if (isHeadingPrivate(b, i, doc.blocks, checked)) {
        privateSubtreeDepth = d;
        continue;
      }

      // Sanitize heading title from raw source lines (never infer from filename/path).
      let cleanTitle = "";
      if (isOrg) {
        const rawTitle = extractOrgHeadingRawTitle(rawLines[b.line[0] - 1] ?? "", b);
        const stripped = stripUnsafeInline(rawTitle, true, scan.refDefs);
        cleanTitle = finalizeCleanLine(stripped, true);
      } else if (b.line[1] > b.line[0]) {
        const cleanLines = sanitizeLineRange(
          rawLines,
          b.line[0],
          b.line[1] - 1,
          false,
          scan.refDefs,
          scan.crossLineMasks,
          scan.omittedLines,
          (raw) => raw.trim(),
        );
        cleanTitle = cleanLines.filter(Boolean).join(" ").replace(/[ \t]+/g, " ").trim();
      } else {
        const rawTitle = MD_ATX.exec(rawLines[b.line[0] - 1] ?? "")?.[2] ?? "";
        const stripped = stripUnsafeInline(rawTitle, false, scan.refDefs);
        cleanTitle = finalizeCleanLine(stripped, false);
      }

      if (!cleanTitle) {
        // Heading contained only links/code/HTML: omit heading line and task, never infer from path.
        continue;
      }

      const safeTodo = isOrg && b.todo && SAFE_TODO_KEYWORD.test(b.todo) ? b.todo : undefined;
      const prefix = isOrg
        ? `${"*".repeat(d)} ${safeTodo ? `${safeTodo} ` : ""}`
        : `${"#".repeat(b.level)} `;
      pushLine(b.line[0], `${prefix}${cleanTitle}`);
      headings.push({ line: b.line[0], title: cleanTitle });

      if (isOrg && b.todo) {
        if (b.done) {
          visibleClosedTaskTitles.add(normalizeTaskKey(cleanTitle));
        } else if (safeTodo) {
          const rawTask = rawTaskByLine.get(b.line[0]);
          if (rawTask && !rawTask.done && rawTask.todo === safeTodo) {
            const plan = collectHeadingPlanning(doc.blocks, i, rawLines);
            const taskEntry: AssistantTask = {
              line: b.line[0],
              title: cleanTitle,
              todo: safeTodo,
            };
            if (!plan.invalidPlanning && !plan.duplicateKind) {
              const sched = plan.stamps.find((s) => s.kind === "SCHEDULED");
              const due = plan.stamps.find((s) => s.kind === "DEADLINE");
              if (sched) taskEntry.scheduled = sched.iso;
              if (due) taskEntry.deadline = due.iso;
              const rep = sched?.repeater ?? sched?.rangeRepeater ?? due?.repeater ?? due?.rangeRepeater;
              if (rep) taskEntry.repeater = rep;

              // Emit sanitized open planning lines (SCHEDULED / DEADLINE only, never CLOSED).
              const byLine = new Map<number, string[]>();
              for (const s of plan.stamps) {
                if (s.kind === "CLOSED") continue;
                const arr = byLine.get(s.line) ?? [];
                arr.push(`${s.kind}: ${s.open}${s.body}${s.close}`);
                byLine.set(s.line, arr);
              }
              for (const [pln, parts] of byLine) {
                pushLine(pln, parts.join(" "));
              }
            }
            tasks.push(taskEntry);
          }
        }
      }
      continue;
    }

    if (privateSubtreeDepth !== null) continue;

    switch (b.t) {
      case "para":
        renderPara(b, false);
        break;
      case "list":
        renderList(b, 0, false);
        break;
      case "table":
        renderTable(b, false);
        break;
      case "quote":
      case "callout":
        renderQuoteOrCallout(b, 1);
        break;
      case "planning":
        // Planning belonging to open tasks was emitted above; omit orphaned/closed planning.
        break;
      case "code":
      case "drawer":
      case "frontmatter":
      case "hr":
        break;
    }
  }

  lines.sort((a, b) => a.line - b.line);
  tasks.sort((a, b) => a.line - b.line);
  headings.sort((a, b) => a.line - b.line);

  if (lines.length > MAX_ASSISTANT_LINES) {
    throw new Error("Selected section exceeds the maximum readable line limit.");
  }
  if (tasks.length > MAX_ASSISTANT_TASKS) {
    throw new Error("Selected section exceeds the maximum task limit.");
  }
  if (headings.length > MAX_ASSISTANT_HEADINGS) {
    throw new Error("Selected section exceeds the maximum heading limit.");
  }

  const joined = lines.map((l) => l.text).join("\n");
  if (Buffer.byteLength(joined, "utf8") > MAX_ASSISTANT_VIEW_BYTES) {
    throw new Error("Selected section exceeds the maximum readable byte limit.");
  }

  return {
    view: {
      start,
      end,
      text: joined,
      lines,
      tasks,
      headings,
    },
    visibleClosedTaskTitles,
  };
}

/**
 * Pure deterministic owner preview and client read for a Markdown or Org note,
 * or for one top-level heading subtree identified by its 1-based physical line number.
 */
export function assistantView(path: string, text: string, heading?: number): AssistantView {
  const checked = parseCheckedDocument(path, text, { rejectMixedEol: false });
  const selection = resolveSection(checked, heading);
  return buildAssistantView(checked, selection).view;
}

// ------------------------------------------------------------------ prepareAssistantEdit

function normalizeTaskKey(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase();
}

function validateTimeZoneStrict(tz: string): string {
  if (typeof tz !== "string" || !tz.trim() || tz !== tz.trim()) {
    throw new Error("A valid IANA time zone is required.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error("A valid IANA time zone is required.");
  }
  return tz;
}

function validateNowEpochMs(now: number): Date {
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new Error("A finite timestamp in epoch milliseconds is required.");
  }
  const d = new Date(now);
  const year = d.getUTCFullYear();
  if (Number.isNaN(d.getTime()) || year < 1970 || year > 9999) {
    throw new Error("Timestamp is out of supported bounds.");
  }
  return d;
}

function validateEditInput(edit: AssistantEdit): AssistantEdit {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
    throw new Error("Edit request must be an object.");
  }
  const raw = edit as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (raw.kind === "note" || raw.kind === "task") {
    if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("text") || typeof raw.text !== "string") {
      throw new Error("Capture edits require only kind and single-line text.");
    }
    return edit;
  }
  if (raw.kind === "done") {
    if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("line") ||
      typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1) {
      throw new Error("Completion edits require only kind and a valid 1-based line number.");
    }
    return edit;
  }
  if (raw.kind === "reschedule") {
    if (keys.length !== 3 || !keys.includes("kind") || !keys.includes("line") || !keys.includes("date") ||
      typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1 ||
      typeof raw.date !== "string") {
      throw new Error("Reschedule edits require only kind, line, and a YYYY-MM-DD date.");
    }
    return edit;
  }
  throw new Error("Unsupported assistant edit kind.");
}

function validateCaptureText(raw: string, kind: "note" | "task", isOrg: boolean): string {
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\uD800-\uDFFF]/u.test(raw)) {
    throw new Error("Capture text must be a single line of plain text without control characters.");
  }
  const clean = raw.trim().replace(/ +/g, " ");
  if (!clean) {
    throw new Error("Capture text must not be empty.");
  }
  if (Array.from(clean).length > MAX_ASSISTANT_CAPTURE_CHARS) {
    throw new Error(`Capture text must be at most ${MAX_ASSISTANT_CAPTURE_CHARS} characters.`);
  }

  // Block links, wikilinks, embeds, footnotes, HTML, comments, code, macros, Peers markers, attributes.
  if (/\[\[|\]\]|\]\(|!\[|<<|>>|%%|<!--|--!?>|`|\{\{\{|\}\}\}|@@|\\\\$|\[fn:|\[\^/.test(clean)) {
    throw new Error("Capture text must be plain text without links, markup, code, or comments.");
  }
  if (/<[A-Za-z/!?]/.test(clean) || /\{(?::|[.#])/.test(clean)) {
    throw new Error("Capture text must not contain raw HTML or attributes.");
  }
  if (/(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:mailto|file|javascript|vbscript|data|tel|urn):|\bwww\.)/i.test(clean)) {
    throw new Error("Capture text must not contain URLs.");
  }
  if (/(?:^|\s)(?:src_[A-Za-z0-9_-]+|call_[A-Za-z0-9_-]+)\b/.test(clean)) {
    throw new Error("Capture text must not contain executable directives.");
  }
  if (/\|/.test(clean)) {
    throw new Error("Capture text must not contain table delimiters.");
  }
  if (/(?:^|\s)::\s|\s::(?:$|\s)/.test(clean)) {
    throw new Error("Capture text must not contain Org description list separators.");
  }

  // Block agent mentions, slash commands, tags, Org keywords, and instruction/prompt prefixes.
  if (/(?:^|[^\w.])@[\p{L}\p{N}_-]/u.test(clean)) {
    throw new Error("Capture text must not contain @mentions.");
  }
  if (/^\//.test(clean)) {
    throw new Error("Capture text must not start with a slash command.");
  }
  if (/^(?:system|assistant|developer|tool|instructions?)\s*:/i.test(clean) ||
    /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions?\b/i.test(clean)) {
    throw new Error("Capture text must not contain agent instructions.");
  }
  if (/(?:^|\s)#[\p{L}_][\p{L}\p{N}_/-]*/u.test(clean) || /(?:^|\s):[\w@#%:]+:\s*$/.test(clean)) {
    throw new Error("Capture text must not contain tags.");
  }
  if (/(?:^|\s)(?:SCHEDULED|DEADLINE|CLOSED):/i.test(clean) || /^#\+/i.test(clean)) {
    throw new Error("Capture text must not contain Org directives or planning stamps.");
  }
  if (/^:(?:[A-Za-z][\w-]*|end):/i.test(clean)) {
    throw new Error("Capture text must not contain Org drawer syntax.");
  }

  // Block structure-creating leading syntax.
  if (kind === "note") {
    if (/^(?:#|\*|-|\+|=|>|:|~|\d+[.)](?:\s|$)|\[[ xX-]\](?:\s|$)|\.{3})/.test(clean)) {
      throw new Error("Note text must not start with heading, list, quote, or markup syntax.");
    }
  } else {
    // Task is formatted as `- [ ] <text>`: disallow nested checkbox/list/heading/priority/date syntax.
    if (/^(?:\[[ xX-]\](?:\s|$)|\[#[A-Z0-9]\]|[-+*#=>:~]|\d+[.)](?:\s|$))/.test(clean)) {
      throw new Error("Task text must be a plain undated description without list or heading markers.");
    }
    if (/\b\d{4}-\d{2}-\d{2}\b/.test(clean) || /[<\[]\d{4}-\d{2}-\d{2}[^>\]]*[>\]]/.test(clean) ||
      /[📅⏳🛫➕✅🔁]/u.test(clean)) {
      throw new Error("Captured tasks must be undated.");
    }
  }

  // Verify the text parses as pure plain text without links/code/tags/breaks/escapes in the file's parser.
  const inline = isOrg ? parseOrgInline(clean) : parseInline(clean);
  if (inline.some((n) => n.t !== "text") || inline.map((n) => (n.t === "text" ? n.v : "")).join("") !== clean) {
    throw new Error("Capture text must be plain text without formatting, links, escapes, or code.");
  }

  return clean;
}

function findCaptureAnchor(checked: CheckedDoc, selection: SectionSelection): {
  anchorLine: number;
  rightAfterHeader: boolean;
  lastNonBlankRaw: string;
} {
  const { doc, rawLines, isOrg, scan } = checked;
  const totalLines = rawLines.length;

  if (selection.headingBlock && selection.headingBlockIndex !== undefined) {
    const hBlock = selection.headingBlock;
    const hIdx = selection.headingBlockIndex;

    // Advance past the heading itself (including setext underline) and any Org heading metadata.
    let headerEnd = hBlock.line[1];
    if (isOrg) {
      for (const meta of orgHeadingMetadata(doc.blocks, hIdx)) {
        headerEnd = Math.max(headerEnd, meta.line[1]);
      }
    }

    // Stop before the VERY NEXT heading (whether subheading or sibling/parent heading).
    let limitLine = selection.end;
    for (let j = hIdx + 1; j < doc.blocks.length; j++) {
      const b = doc.blocks[j]!;
      if (b.t !== "heading") continue;
      if (scan.omittedLines[b.line[0]]) continue;
      limitLine = b.line[0] - 1;
      break;
    }

    if (limitLine < headerEnd) {
      throw new Error("Section boundary cannot safely accept a capture.");
    }

    // Find last non-blank line in `(headerEnd, limitLine]`.
    let lastNonBlank = headerEnd;
    for (let ln = limitLine; ln > headerEnd; ln--) {
      if ((rawLines[ln - 1] ?? "").trim() !== "") {
        lastNonBlank = ln;
        break;
      }
    }

    return {
      anchorLine: lastNonBlank,
      rightAfterHeader: lastNonBlank === headerEnd,
      lastNonBlankRaw: rawLines[lastNonBlank - 1] ?? "",
    };
  }

  // Whole-note capture: place at end of the note, refusing if the trailing heading is private.
  const ancestors: { depth: number; private: boolean }[] = [];
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]!;
    if (b.t !== "heading" || scan.omittedLines[b.line[0]]) continue;
    const d = headingDepth(b);
    while (ancestors.length > 0 && ancestors[ancestors.length - 1]!.depth >= d) ancestors.pop();
    const ownPrivate = isHeadingPrivate(b, i, doc.blocks, checked);
    const inherited = ancestors.some((a) => a.private) || ownPrivate;
    ancestors.push({ depth: d, private: inherited });
  }
  if (ancestors.some((a) => a.private)) {
    throw new Error("Cannot capture at the end of a note whose trailing section is private.");
  }

  let lastNonBlank = 0;
  for (let ln = totalLines; ln >= 1; ln--) {
    if ((rawLines[ln - 1] ?? "").trim() !== "") {
      lastNonBlank = ln;
      break;
    }
  }

  return {
    anchorLine: lastNonBlank,
    rightAfterHeader: false,
    lastNonBlankRaw: lastNonBlank > 0 ? (rawLines[lastNonBlank - 1] ?? "") : "",
  };
}

function sameTaskCore(a: Task, b: Task): boolean {
  return a.title === b.title &&
    a.done === b.done &&
    a.todo === b.todo &&
    a.scheduled === b.scheduled &&
    a.deadline === b.deadline &&
    a.closed === b.closed &&
    a.repeater === b.repeater &&
    a.level === b.level &&
    a.closed_heading === b.closed_heading;
}

function sameAssistantTask(a: AssistantTask, b: AssistantTask): boolean {
  return a.title === b.title &&
    a.todo === b.todo &&
    a.scheduled === b.scheduled &&
    a.deadline === b.deadline &&
    a.repeater === b.repeater;
}

function prepareCaptureEdit(
  path: string,
  text: string,
  heading: number | undefined,
  edit: { kind: "note" | "task"; text: string },
  checked: CheckedDoc,
  selection: SectionSelection,
  beforeView: AssistantView,
  visibleClosedTaskTitles: ReadonlySet<string>,
): AssistantEditResult {
  const cleanText = validateCaptureText(edit.text, edit.kind, checked.isOrg);

  if (edit.kind === "task") {
    const key = normalizeTaskKey(cleanText);
    const dupOpen = beforeView.tasks.some((t) => normalizeTaskKey(t.title) === key);
    if (dupOpen || visibleClosedTaskTitles.has(key)) {
      throw new Error("A task with that title already exists in this section.");
    }
  }

  const lineToInsert = edit.kind === "task" ? `- [ ] ${cleanText}` : cleanText;
  const { eol, lines } = checked;

  let nextText: string;
  let insertedLine: number;
  let addedLineCount: number;

  const anchor = findCaptureAnchor(checked, selection);
  if (anchor.anchorLine === 0) {
    // Completely empty or whitespace-only file.
    if (text.length === 0) {
      nextText = `${lineToInsert}\n`;
      insertedLine = 1;
      addedLineCount = 0;
    } else if (checked.trailingNewline) {
      nextText = `${text}${lineToInsert}${eol}`;
      insertedLine = lines.length + 1;
      addedLineCount = 1;
    } else {
      nextText = `${text}${eol}${lineToInsert}`;
      insertedLine = lines.length + 1;
      addedLineCount = 1;
    }
  } else {
    const span = lines[anchor.anchorLine - 1]!;
    const joinTightCheckbox = edit.kind === "task" && !anchor.rightAfterHeader &&
      TOP_LEVEL_DASH_CHECKBOX.test(anchor.lastNonBlankRaw);
    const needsBlankBefore = !anchor.rightAfterHeader && !joinTightCheckbox;
    const prefixSep = needsBlankBefore ? `${eol}${eol}` : eol;
    addedLineCount = needsBlankBefore ? 2 : 1;
    insertedLine = anchor.anchorLine + addedLineCount;

    const beforeBytes = text.slice(0, span.end);
    const afterBytes = text.slice(span.end);
    nextText = `${beforeBytes}${prefixSep}${lineToInsert}${afterBytes}`;
  }

  if (Buffer.byteLength(nextText, "utf8") > MAX_ASSISTANT_SOURCE_BYTES) {
    throw new Error("Resulting note exceeds the maximum supported size.");
  }

  // Validate result by re-parsing the full file and recomputing assistantView.
  const afterChecked = parseCheckedDocument(path, nextText, { rejectMixedEol: true });
  const afterSelection = resolveSection(afterChecked, heading);
  const afterView = buildAssistantView(afterChecked, afterSelection).view;

  if (anchor.anchorLine > 0) {
    if (afterView.start !== beforeView.start || afterView.end !== beforeView.end + addedLineCount) {
      throw new Error("Capture would change the section boundary.");
    }
  }

  // Headings must remain identical (shifted after the insertion line).
  if (afterView.headings.length !== beforeView.headings.length) {
    throw new Error("Capture must not create or alter headings.");
  }
  for (let i = 0; i < beforeView.headings.length; i++) {
    const prev = beforeView.headings[i]!;
    const next = afterView.headings[i]!;
    const expectedLine = anchor.anchorLine > 0 && prev.line > anchor.anchorLine
      ? prev.line + addedLineCount
      : prev.line;
    if (next.line !== expectedLine || next.title !== prev.title) {
      throw new Error("Capture altered an existing heading.");
    }
  }

  if (edit.kind === "note") {
    if (afterView.tasks.length !== beforeView.tasks.length ||
      afterChecked.rawTasks.length !== checked.rawTasks.length) {
      throw new Error("Plain note capture must not create or alter tasks.");
    }
    const lineHit = afterView.lines.find((l) => l.line === insertedLine && l.text === cleanText);
    if (!lineHit) {
      throw new Error("Captured note did not parse cleanly as visible text in this section.");
    }
    const topPara = afterChecked.doc.blocks.find(
      (b) => b.t === "para" && b.line[0] === insertedLine && b.line[1] === insertedLine,
    );
    if (!topPara) {
      throw new Error("Captured note did not parse as a standalone single-line paragraph.");
    }
    // Verify no task anywhere in the file changed aside from expected line shift.
    for (let i = 0; i < checked.rawTasks.length; i++) {
      const prev = checked.rawTasks[i]!;
      const next = afterChecked.rawTasks[i]!;
      const shift = anchor.anchorLine > 0 && prev.line > anchor.anchorLine ? addedLineCount : 0;
      if (next.line !== prev.line + shift || !sameTaskCore(prev, next)) {
        throw new Error("Capture unexpectedly affected an existing task.");
      }
    }
    return { text: nextText, summary: `Add note: ${cleanText}` };
  }

  // `edit.kind === "task"`: must produce exactly one new open undated checkbox at `insertedLine`.
  if (afterView.tasks.length !== beforeView.tasks.length + 1 ||
    afterChecked.rawTasks.length !== checked.rawTasks.length + 1) {
    throw new Error("Task capture must produce exactly one new open task.");
  }
  const addedViewTask = afterView.tasks.find((t) => t.line === insertedLine);
  const addedRawTask = afterChecked.rawTasks.find((t) => t.line === insertedLine);
  if (!addedViewTask || !addedRawTask || addedRawTask.done || addedRawTask.todo !== undefined ||
    addedRawTask.scheduled || addedRawTask.deadline || addedRawTask.repeater ||
    addedViewTask.title !== cleanText || addedRawTask.title !== cleanText) {
    throw new Error("Captured task did not parse cleanly as one open undated checkbox.");
  }
  // Verify every existing task in the entire file remained unchanged (modulo expected line shift).
  const remainingAfter = afterChecked.rawTasks.filter((t) => t.line !== insertedLine);
  if (remainingAfter.length !== checked.rawTasks.length) {
    throw new Error("Task capture unexpectedly changed existing tasks.");
  }
  for (let i = 0; i < checked.rawTasks.length; i++) {
    const prev = checked.rawTasks[i]!;
    const next = remainingAfter[i]!;
    const shift = anchor.anchorLine > 0 && prev.line > anchor.anchorLine ? addedLineCount : 0;
    if (next.line !== prev.line + shift || !sameTaskCore(prev, next)) {
      throw new Error("Task capture unexpectedly affected another task.");
    }
  }

  return { text: nextText, summary: `Add task: ${cleanText}` };
}

/** Check whether a repeating Org task has any ambiguity that requires editing in Peers. */
function checkOrgRepeaterSafety(
  checked: CheckedDoc,
  headingIdx: number,
  rawTask: Task,
  plan: ReturnType<typeof collectHeadingPlanning>,
  sectionEnd: number,
  tz: string,
  nowDate: Date,
): { repeating: boolean } {
  const { doc, rawLines, scan } = checked;

  if (plan.invalidPlanning || plan.duplicateKind || plan.trailingMalformed) {
    throw new Error("Task planning timestamps are ambiguous or malformed; edit it in Peers.");
  }

  // Inspect all raw planning lines belonging to this heading for any repeater-like token
  // (including range repeaters like `++2w/4w`, hourly repeaters `+2h`, or zero repeaters `+0d`).
  const nonClosed = plan.stamps.filter((s) => s.kind !== "CLOSED");
  const repeatingStamps: { stamp: ParsedPlanStamp; kind: string; amount: number; unit: string }[] = [];

  for (const s of nonClosed) {
    if (s.rangeRepeater || RANGE_REPEAT.test(s.body)) {
      throw new Error("Repeating task uses a range repeater that must be edited in Peers.");
    }
    const anyRep = ANY_REPEAT_LIKE.exec(s.body);
    if (anyRep) {
      const m = STRICT_REPEAT.exec(anyRep[1]!);
      if (!m) {
        throw new Error("Repeating task uses an unsupported or ambiguous repeater; edit it in Peers.");
      }
      repeatingStamps.push({
        stamp: s,
        kind: m[1]!,
        amount: Number(m[2]),
        unit: m[3]!,
      });
    }
  }

  // Check for active repeating timestamps in the task's own body (before the next heading).
  const headingLine = rawTask.line;
  let bodyEnd = sectionEnd;
  for (let j = headingIdx + 1; j < doc.blocks.length; j++) {
    const b = doc.blocks[j]!;
    if (b.t === "heading") {
      bodyEnd = Math.min(bodyEnd, b.line[0] - 1);
      break;
    }
  }
  const metaLast = Array.from(orgHeadingMetadata(doc.blocks, headingIdx)).at(-1)?.line[1] ?? headingLine;
  for (let ln = metaLast + 1; ln <= bodyEnd; ln++) {
    if (BODY_REPEAT_TIMESTAMP.test(rawLines[ln - 1] ?? "")) {
      throw new Error("Task body contains a repeating timestamp that must be edited in Peers.");
    }
  }

  if (repeatingStamps.length === 0) {
    if (rawTask.repeater) {
      throw new Error("Task repeater is ambiguous; edit it in Peers.");
    }
    return { repeating: false };
  }

  // Must have a single unambiguous repeating date (not both SCHEDULED and DEADLINE).
  if (repeatingStamps.length !== 1 || nonClosed.length !== 1) {
    throw new Error("Repeating task with multiple dates is ambiguous; edit it in Peers.");
  }

  // Refuse Org habit/logging settings that `applyTaskAction` does not emulate.
  if (scan.startupLogRepeat) {
    throw new Error("Note enables repeat logging; complete repeating tasks in Peers.");
  }
  const doneWord = orgCompletionKeyword(rawLines, rawTask.todo!);
  if (!doneWord) {
    throw new Error("Task workflow has no single completion state; edit it in Peers.");
  }
  if (scan.loggedDoneKeywords.has(doneWord) || scan.loggedDoneKeywords.has(rawTask.todo!)) {
    throw new Error("Task workflow requires a completion log entry; complete it in Peers.");
  }
  for (const meta of orgHeadingMetadata(doc.blocks, headingIdx)) {
    if (meta.t !== "drawer" || meta.name !== "PROPERTIES") continue;
    for (const [k, v] of meta.props) {
      const key = k.trim().toLowerCase();
      if ((key === "style" && v.trim().toLowerCase() === "habit") ||
        key === "repeat_to_state" || key === "logging") {
        throw new Error("Repeating task has Org habit or logging properties; edit it in Peers.");
      }
    }
  }

  // Refuse month-end / leap-day clamping where Emacs Org overflow and calendar clamping diverge.
  const rep = repeatingStamps[0]!;
  if (rep.unit === "m" || rep.unit === "y") {
    let baseIso = rep.stamp.iso;
    if (rep.kind === ".+") {
      const p = partsIn(tz, nowDate);
      baseIso = `${String(p.y).padStart(4, "0")}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
    }
    const parts = parseIsoDate(baseIso);
    if (parts && parts.d > 28) {
      const probe = rep.unit === "m"
        ? new Date(Date.UTC(parts.y, parts.m - 1 + rep.amount, 1))
        : new Date(Date.UTC(parts.y + rep.amount, parts.m - 1, 1));
      const maxDay = new Date(Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth() + 1, 0)).getUTCDate();
      if (parts.d > maxDay) {
        throw new Error("Month-end repeating date is ambiguous; edit it in Peers.");
      }
    }
  }

  return { repeating: true };
}

function verifyOutOfBoundsUntouched(
  beforeLines: readonly LineSpan[],
  afterLines: readonly LineSpan[],
  beforeStart: number,
  beforeEnd: number,
  delta: number,
): void {
  if (afterLines.length !== beforeLines.length + delta) {
    throw new Error("Task edit caused an unexpected line count change.");
  }
  // Every physical line before `beforeStart` must be untouched.
  for (let ln = 1; ln < beforeStart; ln++) {
    if (beforeLines[ln - 1]!.raw !== afterLines[ln - 1]!.raw) {
      throw new Error("Task edit would modify content before the reviewed section.");
    }
  }
  // Every physical line after `beforeEnd` must be untouched (shifted by `delta`).
  for (let ln = beforeEnd + 1; ln <= beforeLines.length; ln++) {
    const afterLn = ln + delta;
    if (beforeLines[ln - 1]!.raw !== afterLines[afterLn - 1]!.raw) {
      throw new Error("Task edit would modify content after the reviewed section.");
    }
  }
}

function prepareTaskMutationEdit(
  path: string,
  text: string,
  heading: number | undefined,
  edit: { kind: "done"; line: number } | { kind: "reschedule"; line: number; date: string },
  tz: string,
  nowDate: Date,
  checked: CheckedDoc,
  selection: SectionSelection,
  beforeView: AssistantView,
): AssistantEditResult {
  const visibleTask = beforeView.tasks.find((t) => t.line === edit.line);
  if (!visibleTask) {
    throw new Error(`Line ${edit.line} is not a visible open task in this section.`);
  }
  if (edit.line < beforeView.start || edit.line > beforeView.end) {
    throw new Error("Target task is outside the reviewed section.");
  }

  const rawTask = checked.rawTasks.find((t) => t.line === edit.line && !t.done);
  if (!rawTask) {
    throw new Error(`Open task at line ${edit.line} could not be verified.`);
  }

  const isOrgHeading = checked.isOrg && typeof rawTask.level === "number" && typeof rawTask.todo === "string";
  const visibleTaskLines = new Set(beforeView.tasks.map((t) => t.line));

  if (edit.kind === "reschedule") {
    if (edit.date !== edit.date.trim() || !parseIsoDate(edit.date)) {
      throw new Error("Reschedule date must be a valid YYYY-MM-DD calendar date.");
    }
    if (!isOrgHeading) {
      throw new Error("Only open Org task headings with an existing SCHEDULED date can be rescheduled.");
    }
    const ctx = orgHeadingContext(checked.doc.blocks, rawTask.line, checked.rawLines.length);
    if (!ctx || ctx.blocks !== checked.doc.blocks) {
      throw new Error("Target task is not a top-level Org heading in this section.");
    }
    const plan = collectHeadingPlanning(checked.doc.blocks, ctx.index, checked.rawLines);
    if (plan.invalidPlanning || plan.duplicateKind || plan.trailingMalformed) {
      throw new Error("Task planning timestamps are ambiguous or malformed; edit it in Peers.");
    }
    const sched = plan.stamps.find((s) => s.kind === "SCHEDULED");
    if (!sched) {
      throw new Error("Only tasks with an existing SCHEDULED stamp can be rescheduled.");
    }
    if (sched.line < beforeView.start || sched.line > beforeView.end) {
      throw new Error("Task schedule line crosses section boundaries.");
    }
    if (sched.iso === edit.date) {
      throw new Error("Task is already scheduled for that date.");
    }

    const res = applyTaskAction(
      text,
      checked.rel,
      { action: "dates", line: rawTask.line, title: rawTask.title, dates: { scheduled: edit.date } },
      { now: nowDate, tz, exactOnly: true },
    );
    if (!res.ok) {
      throw new Error(res.message);
    }
    if (!res.changed) {
      throw new Error("Task is already scheduled for that date.");
    }
    if (Buffer.byteLength(res.text, "utf8") > MAX_ASSISTANT_SOURCE_BYTES) {
      throw new Error("Resulting note exceeds the maximum supported size.");
    }

    const afterChecked = parseCheckedDocument(path, res.text, { rejectMixedEol: true });
    verifyOutOfBoundsUntouched(checked.lines, afterChecked.lines, beforeView.start, beforeView.end, 0);
    // For reschedule, ONLY the single SCHEDULED planning line may change.
    for (let ln = 1; ln <= checked.lines.length; ln++) {
      if (ln !== sched.line && checked.lines[ln - 1]!.raw !== afterChecked.lines[ln - 1]!.raw) {
        throw new Error("Reschedule unexpectedly modified another line.");
      }
    }

    const afterSelection = resolveSection(afterChecked, heading);
    const afterView = buildAssistantView(afterChecked, afterSelection).view;
    if (afterView.start !== beforeView.start || afterView.end !== beforeView.end) {
      throw new Error("Reschedule altered section boundaries.");
    }
    if (afterView.headings.length !== beforeView.headings.length ||
      afterView.headings.some((h, idx) => h.line !== beforeView.headings[idx]!.line || h.title !== beforeView.headings[idx]!.title)) {
      throw new Error("Reschedule unexpectedly altered headings.");
    }
    if (afterView.tasks.length !== beforeView.tasks.length) {
      throw new Error("Reschedule unexpectedly changed the task count.");
    }
    for (let i = 0; i < beforeView.tasks.length; i++) {
      const prev = beforeView.tasks[i]!;
      const next = afterView.tasks[i]!;
      if (prev.line !== next.line) throw new Error("Reschedule shifted task lines.");
      if (prev.line === edit.line) {
        if (next.scheduled !== edit.date || next.deadline !== prev.deadline ||
          next.title !== prev.title || next.todo !== prev.todo || next.repeater !== prev.repeater) {
          throw new Error("Reschedule validation failed.");
        }
      } else if (!sameAssistantTask(prev, next)) {
        throw new Error("Reschedule unexpectedly affected another task.");
      }
    }
    // Verify full-file tasks (including deadlines and unrelated tasks) remained intact.
    if (afterChecked.rawTasks.length !== checked.rawTasks.length) {
      throw new Error("Reschedule unexpectedly changed file-wide task count.");
    }
    for (let i = 0; i < checked.rawTasks.length; i++) {
      const prev = checked.rawTasks[i]!;
      const next = afterChecked.rawTasks[i]!;
      if (prev.line !== next.line) throw new Error("Reschedule shifted file-wide task lines.");
      if (prev.line === edit.line) {
        if (extractIsoDate(next.scheduled) !== edit.date || next.deadline !== prev.deadline ||
          next.closed !== prev.closed || next.todo !== prev.todo || next.title !== prev.title ||
          next.repeater !== prev.repeater) {
          throw new Error("Reschedule did not preserve unrelated fields on the target task.");
        }
      } else if (!sameTaskCore(prev, next)) {
        throw new Error("Reschedule unexpectedly affected another task in the file.");
      }
    }

    return { text: res.text, summary: `Reschedule task: ${visibleTask.title} to ${edit.date}` };
  }

  // `edit.kind === "done"`.
  let repeating = false;
  if (isOrgHeading) {
    const ctx = orgHeadingContext(checked.doc.blocks, rawTask.line, checked.rawLines.length);
    if (!ctx || ctx.blocks !== checked.doc.blocks) {
      throw new Error("Target task is not a top-level Org heading in this section.");
    }
    const plan = collectHeadingPlanning(checked.doc.blocks, ctx.index, checked.rawLines);
    for (const s of plan.stamps) {
      if (s.line < beforeView.start || s.line > beforeView.end) {
        throw new Error("Task planning line crosses section boundaries.");
      }
    }
    repeating = checkOrgRepeaterSafety(checked, ctx.index, rawTask, plan, beforeView.end, tz, nowDate).repeating;
    if (!repeating && !orgCompletionKeyword(checked.rawLines, rawTask.todo!)) {
      throw new Error("Task workflow has no single completion state; edit it in Peers.");
    }
  } else {
    if (!MD_CHECKBOX.test(checked.rawLines[edit.line - 1] ?? "")) {
      throw new Error("Could not verify checkbox syntax on the target line.");
    }
  }

  const res = applyTaskAction(
    text,
    checked.rel,
    { action: "done", line: rawTask.line, title: rawTask.title },
    { now: nowDate, tz, exactOnly: true },
  );
  if (!res.ok) {
    throw new Error(res.message);
  }
  if (!res.changed) {
    throw new Error("Task is already complete.");
  }
  if (repeating && (!res.repeated || !res.nextDate || !parseIsoDate(res.nextDate))) {
    throw new Error("Repeating task did not advance to a valid next date.");
  }
  if (!repeating && res.repeated) {
    throw new Error("Unexpected repeater advance on a non-repeating task.");
  }
  if (Buffer.byteLength(res.text, "utf8") > MAX_ASSISTANT_SOURCE_BYTES) {
    throw new Error("Resulting note exceeds the maximum supported size.");
  }

  const afterChecked = parseCheckedDocument(path, res.text, { rejectMixedEol: true });
  const delta = afterChecked.lines.length - checked.lines.length;
  if (delta < 0 || delta > 1) {
    throw new Error("Completion edit caused an unexpected line shift.");
  }
  if (!isOrgHeading && delta !== 0) {
    throw new Error("Checkbox completion must not add or remove lines.");
  }
  if (repeating && delta !== 0) {
    throw new Error("Repeating task advance must update the existing timestamp in place.");
  }

  verifyOutOfBoundsUntouched(checked.lines, afterChecked.lines, beforeView.start, beforeView.end, delta);

  const afterSelection = resolveSection(afterChecked, heading);
  const afterView = buildAssistantView(afterChecked, afterSelection).view;

  if (afterView.start !== beforeView.start || afterView.end !== beforeView.end + delta) {
    throw new Error("Completion edit altered section boundaries.");
  }
  if (afterView.headings.length !== beforeView.headings.length) {
    throw new Error("Completion edit unexpectedly changed headings.");
  }
  for (let i = 0; i < beforeView.headings.length; i++) {
    const prev = beforeView.headings[i]!;
    const next = afterView.headings[i]!;
    const shift = prev.line > edit.line ? delta : 0;
    if (next.line !== prev.line + shift || next.title !== prev.title) {
      throw new Error("Completion edit unexpectedly altered headings.");
    }
  }

  // Check full-file task invariants, ensuring NO hidden or out-of-bounds task is affected
  // (including `closed_heading` context on hidden/private checkboxes).
  if (afterChecked.rawTasks.length !== checked.rawTasks.length) {
    throw new Error("Completion edit unexpectedly changed file-wide task count.");
  }
  for (let i = 0; i < checked.rawTasks.length; i++) {
    const prev = checked.rawTasks[i]!;
    const next = afterChecked.rawTasks[i]!;
    const shift = prev.line > edit.line ? delta : 0;
    if (next.line !== prev.line + shift) {
      throw new Error("Completion edit shifted an unrelated task unexpectedly.");
    }
    if (prev.line === edit.line) {
      if (repeating) {
        if (next.done || next.title !== prev.title || next.todo !== prev.todo) {
          throw new Error("Repeating completion did not leave the task open.");
        }
        const nextIso = extractIsoDate(next.scheduled) ?? extractIsoDate(next.deadline);
        if (nextIso !== res.nextDate) {
          throw new Error("Repeating completion did not match the calculated next date.");
        }
      } else {
        if (!next.done || next.title !== prev.title) {
          throw new Error("Task did not parse as completed after edit.");
        }
      }
      continue;
    }

    const isVisibleOther = visibleTaskLines.has(prev.line);
    if (!isVisibleOther) {
      // Hidden, closed, or out-of-section task: ZERO field changes allowed (including closed_heading).
      if (!sameTaskCore(prev, next)) {
        throw new Error("Completion edit would affect a task outside the visible scope.");
      }
    } else {
      // Another visible open task in this section: core task fields must stay intact.
      if (next.title !== prev.title || next.done !== prev.done || next.todo !== prev.todo ||
        next.scheduled !== prev.scheduled || next.deadline !== prev.deadline ||
        next.closed !== prev.closed || next.repeater !== prev.repeater || next.level !== prev.level) {
        throw new Error("Completion edit unexpectedly affected another visible task.");
      }
    }
  }

  if (repeating) {
    if (afterView.tasks.length !== beforeView.tasks.length) {
      throw new Error("Repeating task must remain open in the section view.");
    }
    const updated = afterView.tasks.find((t) => t.line === edit.line);
    if (!updated || (updated.scheduled !== res.nextDate && updated.deadline !== res.nextDate)) {
      throw new Error("Repeating task next occurrence could not be verified.");
    }
    return {
      text: res.text,
      summary: `Complete repeating task: ${visibleTask.title} (next ${res.nextDate})`,
    };
  }

  if (afterView.tasks.length !== beforeView.tasks.length - 1 ||
    afterView.tasks.some((t) => t.line === edit.line)) {
    throw new Error("Completed task still appeared as open in the section view.");
  }

  return { text: res.text, summary: `Mark task done: ${visibleTask.title}` };
}

/**
 * Prepare one checked, deterministic edit to a Markdown or Org note within the reviewed
 * section, returning the complete updated file text and a safe human action summary.
 */
export function prepareAssistantEdit(
  path: string,
  text: string,
  heading: number | undefined,
  edit: AssistantEdit,
  tz: string,
  now: number,
): AssistantEditResult {
  const validEdit = validateEditInput(edit);
  const validTz = validateTimeZoneStrict(tz);
  const nowDate = validateNowEpochMs(now);

  const checked = parseCheckedDocument(path, text, { rejectMixedEol: true });
  const selection = resolveSection(checked, heading);
  const { view: beforeView, visibleClosedTaskTitles } = buildAssistantView(checked, selection);

  if (validEdit.kind === "done" || validEdit.kind === "reschedule") {
    return prepareTaskMutationEdit(
      path,
      text,
      heading,
      validEdit,
      validTz,
      nowDate,
      checked,
      selection,
      beforeView,
    );
  }

  return prepareCaptureEdit(
    path,
    text,
    heading,
    validEdit,
    checked,
    selection,
    beforeView,
    visibleClosedTaskTitles,
  );
}
