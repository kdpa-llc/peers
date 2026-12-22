/**
 * Pure OpenUI Lang parser and Space HTML compiler (ADR 0041).
 *
 * Shared between the Node server and the browser (served via SHARED_MODULES). Uses zero
 * dependencies and zero HTML parsing APIs (CONTRACT_TESTS #3). Supports the declarative
 * line-oriented OpenUI Lang syntax (`id = Component(arg1, arg2)`), forward references,
 * streaming partial inputs, interactive `@Action(...)` expressions, and deterministic
 * server-side compilation of `.openui` Space entry files into Space Kit HTML.
 */

export type OpenUiRecord = {
  readonly $kind?: never;
  [key: string]: OpenUiValue | undefined;
};

export type OpenUiValue =
  | string
  | number
  | boolean
  | null
  | OpenUiElement
  | OpenUiAction
  | OpenUiRef
  | OpenUiPending
  | OpenUiValue[]
  | OpenUiRecord;

export type OpenUiElement = {
  readonly $kind: "element";
  readonly type: string;
  readonly args: OpenUiValue[];
};

export type OpenUiAction = {
  readonly $kind: "action";
  readonly name: string;
  readonly args: OpenUiValue[];
};

export type OpenUiRef = {
  readonly $kind: "ref";
  readonly name: string;
};

export type OpenUiPending = {
  readonly $kind: "pending";
  readonly name: string;
};

export type OpenUiDocument = {
  root: OpenUiElement | null;
  statements: number;
  streaming: boolean;
  incomplete: boolean;
  errors: string[];
  symbols: Record<string, OpenUiValue>;
};

export function isOpenUiPath(path: string): boolean {
  return /\.openui$/i.test(path);
}

export function isOpenUiElement(v: unknown): v is OpenUiElement {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as { $kind?: unknown }).$kind === "element");
}

export function isOpenUiAction(v: unknown): v is OpenUiAction {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as { $kind?: unknown }).$kind === "action");
}

export function isOpenUiRef(v: unknown): v is OpenUiRef {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as { $kind?: unknown }).$kind === "ref");
}

export function isOpenUiPending(v: unknown): v is OpenUiPending {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as { $kind?: unknown }).$kind === "pending");
}

export function isOpenUiRecord(v: unknown): v is OpenUiRecord {
  return Boolean(
    v
    && typeof v === "object"
    && !Array.isArray(v)
    && !isOpenUiElement(v)
    && !isOpenUiAction(v)
    && !isOpenUiRef(v)
    && !isOpenUiPending(v),
  );
}

export function safeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
  } catch {
    return null;
  }
  return null;
}

// ------------------------------------------------------------------ tokenizer

type TokKind =
  | "ident"
  | "string"
  | "number"
  | "at"
  | "eq"
  | "lparen"
  | "rparen"
  | "lbrack"
  | "rbrack"
  | "lbrace"
  | "rbrace"
  | "comma"
  | "colon"
  | "semi"
  | "nl"
  | "eof";

type Tok = { kind: TokKind; value: string; line: number };

const MAX_SOURCE_CHARS = 256 * 1024;
const MAX_STATEMENTS = 400;
const MAX_DEPTH = 32;

function tokenize(input: string, streaming: boolean): { tokens: Tok[]; incomplete: boolean; errors: string[] } {
  const tokens: Tok[] = [];
  const errors: string[] = [];
  let incomplete = false;
  let i = 0;
  let line = 1;
  const n = input.length;

  while (i < n) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ kind: "nl", value: "\n", line });
      line++;
      i++;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < n && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "#") {
      i++;
      while (i < n && input[i] !== "\n") i++;
      continue;
    }
    if (ch === "@") { tokens.push({ kind: "at", value: "@", line }); i++; continue; }
    if (ch === "=") { tokens.push({ kind: "eq", value: "=", line }); i++; continue; }
    if (ch === "(") { tokens.push({ kind: "lparen", value: "(", line }); i++; continue; }
    if (ch === ")") { tokens.push({ kind: "rparen", value: ")", line }); i++; continue; }
    if (ch === "[") { tokens.push({ kind: "lbrack", value: "[", line }); i++; continue; }
    if (ch === "]") { tokens.push({ kind: "rbrack", value: "]", line }); i++; continue; }
    if (ch === "{") { tokens.push({ kind: "lbrace", value: "{", line }); i++; continue; }
    if (ch === "}") { tokens.push({ kind: "rbrace", value: "}", line }); i++; continue; }
    if (ch === ",") { tokens.push({ kind: "comma", value: ",", line }); i++; continue; }
    if (ch === ":") { tokens.push({ kind: "colon", value: ":", line }); i++; continue; }
    if (ch === ";") { tokens.push({ kind: "semi", value: ";", line }); i++; continue; }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i++;
      let out = "";
      let closed = false;
      while (i < n) {
        const c = input[i]!;
        if (c === "\\") {
          i++;
          if (i >= n) break;
          const esc = input[i]!;
          if (esc === "n") out += "\n";
          else if (esc === "t") out += "\t";
          else if (esc === "r") out += "\r";
          else if (esc === "u" && i + 4 < n) {
            const hex = input.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 4;
            } else {
              out += "u";
            }
          } else {
            out += esc;
          }
          i++;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        if (c === "\n") line++;
        out += c;
        i++;
      }
      if (!closed) {
        incomplete = true;
        if (!streaming) errors.push(`Unterminated string on line ${startLine}`);
        break;
      }
      tokens.push({ kind: "string", value: out, line: startLine });
      continue;
    }

    if ((ch >= "0" && ch <= "9") || (ch === "-" && i + 1 < n && input[i + 1]! >= "0" && input[i + 1]! <= "9")) {
      const start = i;
      if (ch === "-") i++;
      while (i < n && input[i]! >= "0" && input[i]! <= "9") i++;
      if (i < n && input[i] === "." && i + 1 < n && input[i + 1]! >= "0" && input[i + 1]! <= "9") {
        i++;
        while (i < n && input[i]! >= "0" && input[i]! <= "9") i++;
      }
      if (i < n && (input[i] === "e" || input[i] === "E")) {
        let j = i + 1;
        if (j < n && (input[j] === "+" || input[j] === "-")) j++;
        if (j < n && input[j]! >= "0" && input[j]! <= "9") {
          i = j;
          while (i < n && input[i]! >= "0" && input[i]! <= "9") i++;
        }
      }
      tokens.push({ kind: "number", value: input.slice(start, i), line });
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$-]/.test(input[i]!)) i++;
      tokens.push({ kind: "ident", value: input.slice(start, i), line });
      continue;
    }

    // Unknown token: skip to end of line so later statements still parse cleanly.
    errors.push(`Unexpected character '${ch}' on line ${line}`);
    while (i < n && input[i] !== "\n") i++;
  }

  tokens.push({ kind: "eof", value: "", line });
  return { tokens, incomplete, errors };
}

// ------------------------------------------------------------------ parser

class Parser {
  private readonly tokens: Tok[];
  private readonly streaming: boolean;
  private pos = 0;
  incomplete = false;
  readonly errors: string[] = [];

  constructor(tokens: Tok[], streaming: boolean) {
    this.tokens = tokens;
    this.streaming = streaming;
  }

  private peek(offset = 0): Tok {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  private next(): Tok {
    const t = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }

  private skipSep(): void {
    while (this.peek().kind === "nl" || this.peek().kind === "semi") this.next();
  }

  private skipNl(): void {
    while (this.peek().kind === "nl") this.next();
  }

  private skipToNextLine(): void {
    while (this.peek().kind !== "nl" && this.peek().kind !== "semi" && this.peek().kind !== "eof") {
      this.next();
    }
    this.skipSep();
  }

  parseDocument(): { symbols: Record<string, OpenUiValue>; order: string[]; statements: number } {
    const symbols: Record<string, OpenUiValue> = {};
    const order: string[] = [];
    let statements = 0;

    this.skipSep();
    while (this.peek().kind !== "eof" && statements < MAX_STATEMENTS) {
      const startPos = this.pos;
      // Statement form: `name = expr`
      if (this.peek(0).kind === "ident" && this.peek(1).kind === "eq") {
        const name = this.next().value;
        this.next(); // '='
        this.skipNl();
        try {
          const val = this.parseExpr(0);
          if (!(name in symbols)) order.push(name);
          symbols[name] = val;
          statements++;
        } catch (err) {
          if (this.streaming && this.peek().kind === "eof") {
            this.incomplete = true;
            break;
          }
          this.errors.push(err instanceof Error ? err.message : String(err));
          this.skipToNextLine();
          continue;
        }
        if (this.peek().kind === "nl" || this.peek().kind === "semi" || this.peek().kind === "eof") {
          this.skipSep();
        } else {
          this.skipToNextLine();
        }
        continue;
      }

      // Bare root expression fallback (e.g. LLM wrote `Stack([...])` without `root =`).
      if (statements === 0 && this.peek(0).kind === "ident" && this.peek(1).kind === "lparen") {
        try {
          const val = this.parseExpr(0);
          symbols.root = val;
          order.push("root");
          statements++;
          this.skipSep();
          continue;
        } catch (err) {
          if (this.streaming && this.peek().kind === "eof") {
            this.incomplete = true;
            break;
          }
          this.errors.push(err instanceof Error ? err.message : String(err));
          this.skipToNextLine();
          continue;
        }
      }

      if (this.streaming && this.peek(1).kind === "eof") {
        this.incomplete = true;
        break;
      }
      this.errors.push(`Expected assignment on line ${this.peek().line}`);
      this.skipToNextLine();
      if (this.pos === startPos) this.next();
    }

    return { symbols, order, statements };
  }

  private parseExpr(depth: number): OpenUiValue {
    if (depth > MAX_DEPTH) throw new Error("Expression nested too deeply");
    const t = this.peek();

    if (t.kind === "string") {
      this.next();
      return t.value;
    }
    if (t.kind === "number") {
      this.next();
      const num = Number(t.value);
      return Number.isFinite(num) ? num : 0;
    }
    if (t.kind === "lbrack") {
      return this.parseArray(depth + 1);
    }
    if (t.kind === "lbrace") {
      return this.parseObject(depth + 1);
    }
    if (t.kind === "at") {
      this.next();
      const nameTok = this.peek();
      if (nameTok.kind !== "ident") throw new Error(`Expected action name after @ on line ${t.line}`);
      this.next();
      const args = this.peek().kind === "lparen" ? this.parseArgs(depth + 1) : [];
      return { $kind: "action", name: nameTok.value, args };
    }
    if (t.kind === "ident") {
      this.next();
      if (this.peek().kind === "lparen") {
        const args = this.parseArgs(depth + 1);
        return { $kind: "element", type: t.value, args };
      }
      if (t.value === "true") return true;
      if (t.value === "false") return false;
      if (t.value === "null") return null;
      return { $kind: "ref", name: t.value };
    }

    throw new Error(`Unexpected token '${t.value || t.kind}' on line ${t.line}`);
  }

  private parseArgs(depth: number): OpenUiValue[] {
    this.next(); // '('
    const args: OpenUiValue[] = [];
    this.skipNl();
    while (this.peek().kind !== "rparen") {
      if (this.peek().kind === "eof") throw new Error("Unclosed '('");
      args.push(this.parseExpr(depth));
      this.skipNl();
      if (this.peek().kind === "comma") {
        this.next();
        this.skipNl();
      } else {
        break;
      }
    }
    if (this.peek().kind !== "rparen") throw new Error(`Expected ')' on line ${this.peek().line}`);
    this.next();
    return args;
  }

  private parseArray(depth: number): OpenUiValue[] {
    this.next(); // '['
    const out: OpenUiValue[] = [];
    this.skipNl();
    while (this.peek().kind !== "rbrack") {
      if (this.peek().kind === "eof") throw new Error("Unclosed '['");
      out.push(this.parseExpr(depth));
      this.skipNl();
      if (this.peek().kind === "comma") {
        this.next();
        this.skipNl();
      } else {
        break;
      }
    }
    if (this.peek().kind !== "rbrack") throw new Error(`Expected ']' on line ${this.peek().line}`);
    this.next();
    return out;
  }

  private parseObject(depth: number): { [key: string]: OpenUiValue } {
    this.next(); // '{'
    const out: { [key: string]: OpenUiValue } = Object.create(null) as { [key: string]: OpenUiValue };
    this.skipNl();
    while (this.peek().kind !== "rbrace") {
      if (this.peek().kind === "eof") throw new Error("Unclosed '{'");
      const keyTok = this.peek();
      if (keyTok.kind !== "ident" && keyTok.kind !== "string") {
        throw new Error(`Expected object key on line ${keyTok.line}`);
      }
      this.next();
      this.skipNl();
      if (this.peek().kind !== "colon") throw new Error(`Expected ':' after '${keyTok.value}' on line ${keyTok.line}`);
      this.next();
      this.skipNl();
      const val = this.parseExpr(depth);
      if (keyTok.value !== "__proto__" && keyTok.value !== "constructor" && keyTok.value !== "prototype") {
        out[keyTok.value] = val;
      }
      this.skipNl();
      if (this.peek().kind === "comma") {
        this.next();
        this.skipNl();
      } else {
        break;
      }
    }
    if (this.peek().kind !== "rbrace") throw new Error(`Expected '}' on line ${this.peek().line}`);
    this.next();
    return out;
  }
}

// ------------------------------------------------------------------ resolution

function resolveValue(
  val: OpenUiValue,
  symbols: Record<string, OpenUiValue>,
  streaming: boolean,
  seen: Set<string>,
  depth: number,
): OpenUiValue {
  if (depth > MAX_DEPTH) return null;
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    return val.map((item) => resolveValue(item, symbols, streaming, seen, depth + 1));
  }
  if (isOpenUiRef(val)) {
    if (seen.has(val.name)) return null;
    if (!(val.name in symbols)) {
      return streaming ? { $kind: "pending", name: val.name } : null;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(val.name);
    return resolveValue(symbols[val.name]!, symbols, streaming, nextSeen, depth + 1);
  }
  if (isOpenUiElement(val)) {
    return {
      $kind: "element",
      type: val.type,
      args: val.args.map((a) => resolveValue(a, symbols, streaming, seen, depth + 1)),
    };
  }
  if (isOpenUiAction(val)) {
    return {
      $kind: "action",
      name: val.name,
      args: val.args.map((a) => resolveValue(a, symbols, streaming, seen, depth + 1)),
    };
  }
  if (isOpenUiPending(val)) return val;
  const out: OpenUiRecord = Object.create(null) as OpenUiRecord;
  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) continue;
    out[k] = resolveValue(v, symbols, streaming, seen, depth + 1);
  }
  return out;
}

/** Parse OpenUI Lang source text into a resolved component tree. */
export function parseOpenUi(source: string, opts: { streaming?: boolean } = {}): OpenUiDocument {
  const streaming = Boolean(opts.streaming);
  const clipped = source.length > MAX_SOURCE_CHARS ? source.slice(0, MAX_SOURCE_CHARS) : source;
  const lexed = tokenize(clipped, streaming);
  const parser = new Parser(lexed.tokens, streaming);
  const { symbols, order, statements } = parser.parseDocument();
  const errors = [...lexed.errors, ...parser.errors];
  const incomplete = lexed.incomplete || parser.incomplete;

  let rootName: string | undefined;
  if ("root" in symbols && isOpenUiElement(symbols.root)) {
    rootName = "root";
  } else {
    rootName = order.find((k) => isOpenUiElement(symbols[k]));
  }

  let root: OpenUiElement | null = null;
  if (rootName) {
    const resolved = resolveValue(symbols[rootName]!, symbols, streaming, new Set([rootName]), 0);
    if (isOpenUiElement(resolved)) root = resolved;
  }

  return { root, statements, streaming, incomplete, errors, symbols };
}

// ------------------------------------------------------------------ value helpers

export function asText(v: OpenUiValue | undefined): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

export function asNum(v: OpenUiValue | undefined): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function asList(v: OpenUiValue | undefined): OpenUiValue[] {
  if (Array.isArray(v)) return v;
  if (v === undefined || v === null) return [];
  return [v];
}

export function normalizeTone(raw: string): "good" | "warn" | "danger" | "accent" | "neutral" {
  const t = raw.trim().toLowerCase();
  if (t === "good" || t === "up" || t === "success" || t === "positive" || t === "done" || t === "green") return "good";
  if (t === "warn" || t === "warning" || t === "attention" || t === "amber" || t === "yellow") return "warn";
  if (t === "danger" || t === "down" || t === "error" || t === "negative" || t === "over" || t === "red") return "danger";
  if (t === "accent" || t === "info" || t === "primary" || t === "blue") return "accent";
  return "neutral";
}

function slugId(raw: string, fallback: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return s || fallback;
}

// ------------------------------------------------------------------ Space HTML compiler (Phase 3)

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extractFromList(raw: OpenUiValue | undefined): string[] {
  if (typeof raw === "string") return raw.split(";").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(raw)) return raw.map((x) => asText(x).trim()).filter(Boolean);
  return [];
}

/**
 * Compile a `.openui` Space entry file into a static, CSP-compliant Space Kit HTML document.
 *
 * Every text value is strictly HTML-escaped. Loads `_peers/kit.css`, `_peers/openui.css`,
 * `_peers/peers.js`, and `_peers/kit.js` with zero inline scripts, so `checkSpace()`,
 * `extractSpaceCards()`, card commenting, trail links, and `data-ask` buttons all work
 * identically to hand-authored HTML Spaces.
 */
export function compileOpenUiSpaceHtml(source: string, opts: { title?: string } = {}): string {
  const doc = parseOpenUi(source);
  let status = "";
  let eyebrow = "";
  let title = opts.title ?? "Space";
  let lead = "";
  let bodyItems: OpenUiValue[] = [];
  let sources: string[] = [];

  if (typeof doc.symbols.status === "string" && doc.symbols.status.trim()) {
    status = doc.symbols.status.trim();
  }
  if (doc.root && doc.root.type.toLowerCase() === "space") {
    const a = doc.root.args;
    if (isOpenUiRecord(a[0])) {
      const cfg = a[0];
      if (!status) status = asText(cfg.status).trim();
      eyebrow = asText(cfg.eyebrow).trim();
      title = asText(cfg.title).trim() || title;
      lead = asText(cfg.lead ?? cfg.subtitle).trim();
      sources = extractFromList(cfg.sources);
      bodyItems = asList(cfg.children ?? cfg.sections ?? a[1]);
    } else {
      // Space(title, status, children, opts?)
      title = asText(a[0]).trim() || title;
      if (!status) status = asText(a[1]).trim();
      bodyItems = asList(a[2]);
      if (isOpenUiRecord(a[3])) {
        eyebrow = asText(a[3].eyebrow).trim();
        lead = asText(a[3].lead ?? a[3].subtitle).trim();
        sources = extractFromList(a[3].sources);
      }
    }
  } else if (doc.root) {
    bodyItems = [doc.root];
  }

  let cardSeq = 0;
  const usedIds = new Set<string>();
  const allocCardId = (preferred: string, fallbackTitle: string): string => {
    const base = slugId(preferred || fallbackTitle, `card-${++cardSeq}`);
    let id = base;
    let n = 2;
    while (usedIds.has(id)) { id = `${base}-${n++}`; }
    usedIds.add(id);
    return id;
  };

  const renderSpaceNode = (val: OpenUiValue): string => {
    if (val === null || val === undefined) return "";
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      return `<p>${escapeHtml(String(val))}</p>`;
    }
    if (Array.isArray(val)) return val.map(renderSpaceNode).join("");
    if (!isOpenUiElement(val)) return "";
    const kind = val.type.toLowerCase();
    const a = val.args;

    if (kind === "status") {
      if (!status) status = asText(a[0]).trim();
      return "";
    }
    if (kind === "header" || kind === "spaceheader") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const eb = cfg ? asText(cfg.eyebrow) : asText(a[2]);
      const h1 = cfg ? asText(cfg.title) : asText(a[0]);
      const sub = cfg ? asText(cfg.lead ?? cfg.subtitle) : asText(a[1]);
      return [
        eb ? `<div class="pk-eyebrow">${escapeHtml(eb)}</div>` : "",
        h1 ? `<h1 class="pk-title">${escapeHtml(h1)}</h1>` : "",
        sub ? `<p class="pk-lead">${escapeHtml(sub)}</p>` : "",
      ].join("");
    }
    if (kind === "stack" || kind === "column") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : isOpenUiRecord(a[1]) ? a[1] : null;
      const kids = cfg && a[0] === cfg ? asList(cfg.children) : asList(a[0]);
      const dir = cfg ? asText(cfg.direction).toLowerCase() : (typeof a[1] === "string" ? a[1].toLowerCase() : "column");
      return `<div class="oui-stack${dir === "row" ? " is-row" : ""}">${kids.map(renderSpaceNode).join("")}</div>`;
    }
    if (kind === "row") {
      const kids = isOpenUiRecord(a[0]) ? asList(a[0].children) : asList(a[0]);
      return `<div class="oui-stack is-row">${kids.map(renderSpaceNode).join("")}</div>`;
    }
    if (kind === "grid") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : isOpenUiRecord(a[1]) ? a[1] : null;
      const kids = cfg && a[0] === cfg ? asList(cfg.children) : asList(a[0]);
      return `<div class="pk-grid">${kids.map((k) => `<div class="pk-col">${renderSpaceNode(k)}</div>`).join("")}</div>`;
    }
    if (kind === "card") {
      let cTitle = "";
      let cSub = "";
      let cKids: OpenUiValue[] = [];
      let cId = "";
      let cFrom: string[] = [];
      let urgent = false;

      if (isOpenUiRecord(a[0])) {
        const cfg = a[0];
        cTitle = asText(cfg.title);
        cSub = asText(cfg.subtitle);
        cId = asText(cfg.id);
        cFrom = extractFromList(cfg.from);
        urgent = Boolean(cfg.urgent);
        cKids = asList(cfg.children ?? a[1]);
      } else if (typeof a[0] === "string") {
        cTitle = a[0];
        cKids = asList(a[1]);
        if (isOpenUiRecord(a[2])) {
          cId = asText(a[2].id);
          cFrom = extractFromList(a[2].from);
          cSub = asText(a[2].subtitle);
          urgent = Boolean(a[2].urgent);
        } else if (typeof a[2] === "string") {
          cFrom = extractFromList(a[2]);
        }
      } else {
        cKids = asList(a[0]);
        if (isOpenUiRecord(a[1])) {
          cTitle = asText(a[1].title);
          cSub = asText(a[1].subtitle);
          cId = asText(a[1].id);
          cFrom = extractFromList(a[1].from);
          urgent = Boolean(a[1].urgent);
        }
      }

      const cardId = allocCardId(cId, cTitle);
      const fromAttr = cFrom.length ? ` data-from="${escapeHtml(cFrom.join("; "))}"` : "";
      const fromBtn = cFrom.length
        ? `<button type="button" class="pk-from">from ${escapeHtml(cFrom[0]!.split("/").pop()?.replace(/\.(md|markdown|org)$/i, "") ?? cFrom[0]!)}</button>`
        : "";
      const headHtml = cTitle || fromBtn
        ? `<div class="pk-card-h">${cTitle ? `<h2>${escapeHtml(cTitle)}</h2>` : ""}${fromBtn}</div>`
        : "";
      const subHtml = cSub ? `<p class="oui-card-sub">${escapeHtml(cSub)}</p>` : "";
      return `<section class="pk-card${urgent ? " pk-urgent" : ""}" data-card="${escapeHtml(cardId)}"${fromAttr}>${headHtml}${subHtml}${cKids.map(renderSpaceNode).join("")}</section>`;
    }
    if (kind === "cardheader") {
      const t = asText(a[0]);
      const sub = asText(a[1]);
      return `<div class="pk-card-h"><h2>${escapeHtml(t)}</h2></div>${sub ? `<p class="oui-card-sub">${escapeHtml(sub)}</p>` : ""}`;
    }
    if (kind === "stats" || kind === "statsrow") {
      const items = isOpenUiRecord(a[0]) ? asList(a[0].items ?? a[0].children) : asList(a[0]);
      return `<section class="pk-stats">${items.map(renderSpaceNode).join("")}</section>`;
    }
    if (kind === "stat" || kind === "metric") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const label = cfg ? asText(cfg.label) : asText(a[0]);
      const value = cfg ? asText(cfg.value) : asText(a[1]);
      const delta = cfg ? asText(cfg.delta ?? cfg.note) : asText(a[2]);
      const tone = normalizeTone(cfg ? asText(cfg.tone) : asText(a[3]));
      const dClass = tone === "good" ? "pk-d pk-up" : tone === "warn" ? "pk-d pk-warn" : tone === "danger" ? "pk-d pk-down" : "pk-d";
      return `<div class="pk-stat"><div class="pk-k">${escapeHtml(label)}</div><div class="pk-v">${escapeHtml(value)}</div>${delta ? `<div class="${dClass}">${escapeHtml(delta)}</div>` : ""}</div>`;
    }
    if (kind === "textcontent" || kind === "text") {
      const txt = isOpenUiRecord(a[0]) ? asText(a[0].text ?? a[0].value) : asText(a[0]);
      const variant = (isOpenUiRecord(a[0]) ? asText(a[0].variant) : asText(a[1])).toLowerCase();
      if (variant === "title" || variant === "large-heavy") return `<h3 class="oui-text-title">${escapeHtml(txt)}</h3>`;
      if (variant === "heading" || variant === "subheading") return `<h4 class="oui-text-heading">${escapeHtml(txt)}</h4>`;
      if (variant === "code") return `<pre class="oui-text-code"><code>${escapeHtml(txt)}</code></pre>`;
      return `<p class="oui-text${variant === "muted" || variant === "small" ? " is-muted" : ""}">${escapeHtml(txt)}</p>`;
    }
    if (kind === "badge" || kind === "tag") {
      const label = isOpenUiRecord(a[0]) ? asText(a[0].label ?? a[0].text) : asText(a[0]);
      const tone = normalizeTone(isOpenUiRecord(a[0]) ? asText(a[0].tone) : asText(a[1]));
      return `<span class="oui-badge is-${tone}">${escapeHtml(label)}</span>`;
    }
    if (kind === "callout") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const cTitle = cfg ? asText(cfg.title) : asText(a[0]);
      const cBody = cfg ? asText(cfg.body ?? cfg.text) : asText(a[1]);
      const tone = normalizeTone(cfg ? asText(cfg.tone ?? cfg.variant) : asText(a[2]));
      return `<div class="oui-callout is-${tone}">${cTitle ? `<div class="oui-callout-title">${escapeHtml(cTitle)}</div>` : ""}${cBody ? `<div class="oui-callout-body">${escapeHtml(cBody)}</div>` : ""}</div>`;
    }
    if (kind === "divider") {
      return `<hr class="oui-divider">`;
    }
    if (kind === "table") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const cols = (cfg ? asList(cfg.columns) : asList(a[0])).map((c) => asText(c));
      const rows = (cfg ? asList(cfg.rows) : asList(a[1])).map((r) => asList(r));
      const thead = cols.length ? `<thead><tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>` : "";
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((cell) => `<td>${isOpenUiElement(cell) ? renderSpaceNode(cell) : escapeHtml(asText(cell))}</td>`).join("")}</tr>`).join("")}</tbody>`;
      return `<div class="oui-table-wrap"><table class="oui-table">${thead}${tbody}</table></div>`;
    }
    if (kind === "list") {
      const items = isOpenUiRecord(a[0]) ? asList(a[0].items ?? a[0].children) : asList(a[0]);
      return `<div class="pk-list">${items.map(renderSpaceNode).join("")}</div>`;
    }
    if (kind === "listitem") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const t = cfg ? asText(cfg.title ?? cfg.text) : asText(a[0]);
      const sub = cfg ? asText(cfg.subtitle ?? cfg.detail) : asText(a[1]);
      const meta = cfg ? asText(cfg.meta ?? cfg.when ?? cfg.amount) : asText(a[2]);
      const rawSt = cfg ? (cfg.status ?? cfg.done) : a[3];
      const st = typeof rawSt === "boolean" ? (rawSt ? "done" : "due") : asText(rawSt).toLowerCase();
      const mark = st === "done" || st === "ok" || st === "true" ? `<span class="pk-ok">&#10003;</span>` : st === "due" || st === "open" || st === "false" ? `<span class="pk-due"></span>` : "";
      return `<div class="pk-li">${mark}<div class="pk-t">${escapeHtml(t)}${sub ? `<small>${escapeHtml(sub)}</small>` : ""}</div>${meta ? `<span class="pk-when">${escapeHtml(meta)}</span>` : ""}</div>`;
    }
    if (kind === "keyvalue" || kind === "keyvaluelist") {
      const rawItems = isOpenUiRecord(a[0]) && !("items" in a[0])
        ? Object.entries(a[0]).map(([k, v]) => [k, v])
        : asList(isOpenUiRecord(a[0]) ? a[0].items : a[0]).map((it) => {
            if (Array.isArray(it)) return [asText(it[0]), asText(it[1])];
            if (isOpenUiRecord(it)) return [asText(it.key ?? it.label), asText(it.value)];
            return [asText(it), ""];
          });
      return `<dl class="oui-kv">${rawItems.map(([k, v]) => `<div class="oui-kv-row"><dt>${escapeHtml(String(k))}</dt><dd>${escapeHtml(asText(v as OpenUiValue))}</dd></div>`).join("")}</dl>`;
    }
    if (kind === "timeline") {
      const items = isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0]);
      const pct = Math.max(0, Math.min(100, asNum(isOpenUiRecord(a[0]) ? a[0].progress : a[1]) ?? 0));
      return `<div class="pk-timeline" style="--done: ${pct}%">${items.map(renderSpaceNode).join("")}</div>`;
    }
    if (kind === "milestone") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const t = cfg ? asText(cfg.title ?? cfg.label) : asText(a[0]);
      const when = cfg ? asText(cfg.date ?? cfg.when) : asText(a[1]);
      const detail = cfg ? asText(cfg.detail ?? cfg.note) : a.length >= 4 ? asText(a[2]) : "";
      const st = (cfg ? asText(cfg.status) : a.length >= 4 ? asText(a[3]) : asText(a[2])).toLowerCase();
      const cls = st === "done" ? "pk-ms pk-done" : st === "now" || st === "current" ? "pk-ms pk-now" : "pk-ms";
      return `<div class="${cls}"><span class="pk-pt">${st === "done" ? "&#10003;" : ""}</span>${when ? `<span class="pk-when">${escapeHtml(when)}</span>` : ""}<div class="pk-t">${escapeHtml(t)}${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</div></div>`;
    }
    if (kind === "barchart" || kind === "verticalbars") {
      const items = (isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0])).map((it) => {
        if (isOpenUiRecord(it)) return { label: asText(it.label), value: asNum(it.value) ?? 0, display: asText(it.display) };
        if (Array.isArray(it)) return { label: asText(it[0]), value: asNum(it[1]) ?? 0, display: asText(it[2]) };
        return { label: asText(it), value: 0, display: "" };
      });
      const maxVal = Math.max(1, ...items.map((x) => Math.abs(x.value)));
      return `<div class="pk-vbars">${items.map((x) => {
        const px = Math.max(4, Math.round((Math.abs(x.value) / maxVal) * 84));
        return `<div><b>${escapeHtml(x.display || String(x.value))}</b><i style="--h: ${px}px"></i><span>${escapeHtml(x.label)}</span></div>`;
      }).join("")}</div>`;
    }
    if (kind === "horizontalbars") {
      const items = (isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0])).map((it) => {
        if (isOpenUiRecord(it)) {
          return {
            label: asText(it.label),
            value: asNum(it.value) ?? 0,
            max: asNum(it.max),
            target: asNum(it.target),
            display: asText(it.display),
            over: Boolean(it.over),
          };
        }
        return { label: asText(it), value: 0, max: undefined, target: undefined, display: "", over: false };
      });
      const maxVal = Math.max(1, ...items.map((x) => x.max ?? x.value));
      return `<div class="pk-hbars">${items.map((x) => {
        const w = Math.max(0, Math.min(100, Math.round((x.value / (x.max ?? maxVal)) * 100)));
        const b = x.target !== undefined ? `; --b: ${Math.max(0, Math.min(100, Math.round((x.target / (x.max ?? maxVal)) * 100)))}%` : "";
        return `<div${x.over ? ' class="pk-over"' : ""}><span>${escapeHtml(x.label)}</span><i style="--w: ${w}%${b}"></i><b>${escapeHtml(x.display || String(x.value))}</b></div>`;
      }).join("")}</div>`;
    }
    if (kind === "progress") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const valNum = asNum(cfg ? cfg.value : a[0]) ?? 0;
      const label = cfg ? asText(cfg.label) : asText(a[1]);
      const maxNum = asNum(cfg ? cfg.max : a[2]) ?? 100;
      const pct = Math.max(0, Math.min(100, Math.round((valNum / Math.max(1, maxNum)) * 100)));
      return `<div class="oui-progress">${label ? `<div class="oui-progress-head"><span>${escapeHtml(label)}</span><span>${pct}%</span></div>` : ""}<div class="pk-meter"><i style="--w: ${pct}%"></i></div></div>`;
    }
    if (kind === "tabs") {
      const items = (isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0])).map((it, idx) => {
        if (isOpenUiElement(it) && it.type.toLowerCase() === "tab") {
          return { label: asText(it.args[0]) || `Tab ${idx + 1}`, content: asList(it.args[1]) };
        }
        if (isOpenUiRecord(it)) {
          return { label: asText(it.label ?? it.title) || `Tab ${idx + 1}`, content: asList(it.children ?? it.content) };
        }
        return { label: `Tab ${idx + 1}`, content: [it] };
      });
      const nav = items.map((t, i) => `<button type="button" class="oui-tab${i === 0 ? " is-active" : ""}" role="tab" aria-selected="${i === 0 ? "true" : "false"}" data-oui-tab="${i}">${escapeHtml(t.label)}</button>`).join("");
      const panels = items.map((t, i) => `<div class="oui-tab-panel${i === 0 ? "" : " hidden"}" role="tabpanel" data-oui-panel="${i}">${t.content.map(renderSpaceNode).join("")}</div>`).join("");
      return `<div class="oui-tabs"><div class="oui-tab-list" role="tablist">${nav}</div>${panels}</div>`;
    }
    if (kind === "buttons") {
      const kids = isOpenUiRecord(a[0]) ? asList(a[0].children) : asList(a[0]);
      return `<div class="pk-btns">${kids.map(renderSpaceNode).join("")}</div>`;
    }
    if (kind === "button") {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const label = cfg ? asText(cfg.label ?? cfg.text) : asText(a[0]);
      const action = cfg ? cfg.action : a[1];
      const variant = (cfg ? asText(cfg.variant) : asText(a[2])).toLowerCase();
      const cls = variant === "primary" ? "pk-btn pk-primary" : variant === "danger" ? "pk-btn oui-btn-danger" : "pk-btn";
      if (isOpenUiAction(action)) {
        const an = action.name.toLowerCase();
        if (an === "toassistant") {
          return `<button type="button" class="${cls}" data-ask="${escapeHtml(asText(action.args[0]) || label)}">${escapeHtml(label)}</button>`;
        }
        if (an === "openpage") {
          return `<button type="button" class="${cls}" data-open-page="${escapeHtml(asText(action.args[0]))}">${escapeHtml(label)}</button>`;
        }
        if (an === "openurl") {
          const href = safeExternalUrl(asText(action.args[0]));
          if (href) return `<a class="${cls}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
        }
      }
      return `<button type="button" class="${cls}" data-ask="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
    }

    // Fallback: render any nested child elements safely.
    return a.map((arg) => (Array.isArray(arg) || isOpenUiElement(arg) ? renderSpaceNode(arg) : "")).join("");
  };

  const renderedBody = bodyItems.map(renderSpaceNode).join("\n");
  const headerHtml = [
    eyebrow ? `<div class="pk-eyebrow">${escapeHtml(eyebrow)}</div>` : "",
    title && !renderedBody.includes("<h1 ") ? `<h1 class="pk-title">${escapeHtml(title)}</h1>` : "",
    lead ? `<p class="pk-lead">${escapeHtml(lead)}</p>` : "",
  ].filter(Boolean).join("\n    ");
  const footerHtml = sources.length
    ? `\n    <footer class="pk-sources"><span>Built from</span>${sources.map((s) => `<span class="pk-pill">${escapeHtml(s)}</span>`).join("")}</footer>`
    : "";
  const statusMeta = status ? `\n  <meta name="peers-status" content="${escapeHtml(status)}">` : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${statusMeta}
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="_peers/kit.css">
  <link rel="stylesheet" href="_peers/openui.css">
  <script src="_peers/peers.js"></script>
  <script src="_peers/kit.js"></script>
</head>
<body>
  <main class="pk-space oui-space">
    ${headerHtml}
    ${renderedBody}${footerHtml}
  </main>
</body>
</html>
`;
}
