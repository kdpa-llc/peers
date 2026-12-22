/**
 * Secret masking scanner for stored run log texts (R1, ADR 0023).
 *
 * The masking is a net, not a wall: the runtime keeps every command in full in its own
 * store, while the run log keeps a short copy readable by vault members. One linear-time
 * scanner follows the written rule:
 *
 * - First line only, up to 1,000 characters; when the line was longer, the last word
 *   inside the 1,000 is dropped and the result ends with `…`.
 * - Shell-style word splitting (`'...'`, `"..."`, `$'...'`, `$(...)`, backquotes,
 *   backslash escapes, unclosed quotes and commands running to the end), joined by one space each.
 * - A single quoted word holding white space is scanned recursively up to 3 levels deep;
 *   a 4th level becomes `…`.
 * - Rules A–F tried on every word in order, using pure loops with no regular expressions.
 */

const MAX_SCAN_CHARS = 1000;
const MAX_DEPTH = 3;
const ELLIPSIS = "…";

const WATCHED_WORDS = [
  "token",
  "secret",
  "key",
  "password",
  "passwd",
  "pwd",
  "pass",
  "passphrase",
  "authorization",
  "auth",
  "credential",
  "cookie",
  "signature",
  "sig",
  "jwt",
] as const;

const OPERATORS = new Set([
  "|",
  "||",
  "&",
  "&&",
  ";",
  ">",
  ">>",
  "<",
  "<<",
  "2>",
  "2>&1",
  "(",
  ")",
]);

const CMD_SEPARATORS = new Set(["|", "||", "&", "&&", ";", "(", ")"]);

const STANDALONE_SEPARATORS = new Set(["=", ":", "+=", "?=", ":=", "=>"]);

const KEY_PREFIXES = [
  "sk-",
  "ghp_",
  "gho_",
  "ghs_",
  "ghu_",
  "github_pat_",
  "glpat-",
  "xoxb-",
  "xoxp-",
  "xoxa-",
  "AKIA",
  "ASIA",
  "AIza",
  "eyJ",
] as const;

const P_FLAG_CMDS = new Set(["mysql", "mysqldump", "mariadb", "sshpass"]);
const OPENSSL_OPTS = new Set(["-k", "-pass", "-passin", "-passout"]);
const SSH_KEYGEN_OPTS = new Set(["-N", "-P"]);
const CURL_LIKE_CMDS = new Set(["curl", "wget", "http", "https"]);

// ------------------------------------------------------------------ character classes

function isSpace(c: number): boolean {
  return c === 32 /* ' ' */ || c === 9 /* '\t' */ || c === 11 /* '\v' */ || c === 12 /* '\f' */;
}

function isUpper(c: number): boolean {
  return c >= 65 && c <= 90;
}

function isLower(c: number): boolean {
  return c >= 97 && c <= 122;
}

function isLetter(c: number): boolean {
  return isUpper(c) || isLower(c);
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isAlnum(c: number): boolean {
  return isLetter(c) || isDigit(c);
}

function isNameChar(c: number): boolean {
  return isAlnum(c) || c === 95 /* _ */ || c === 46 /* . */ || c === 45 /* - */;
}

function isClosingQuoteOrBracket(c: number): boolean {
  return c === 34 /* " */ || c === 39 /* ' */ || c === 93 /* ] */ || c === 41 /* ) */;
}

function isTrailingWrapper(c: number): boolean {
  return isClosingQuoteOrBracket(c) || c === 125 /* } */;
}

function isKeyRunChar(c: number): boolean {
  return isAlnum(c) || c === 43 /* + */ || c === 61 /* = */ || c === 45 /* - */ || c === 95 /* _ */;
}

function containsSpace(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (isSpace(s.charCodeAt(i))) return true;
  }
  return false;
}

// ------------------------------------------------------------------ shell word splitting & quoting

// Stack frame kinds for shell word splitting:
// 1 = '...', 2 = "...", 3 = $'...', 4 = $(...), 5 = (...) inside $(...), 6 = `...`
const FRAME_SQ = 1;
const FRAME_DQ = 2;
const FRAME_ANSISQ = 3;
const FRAME_CMD = 4;
const FRAME_PAREN = 5;
const FRAME_BT = 6;

function stepShellFrame(text: string, i: number, n: number, stack: number[]): number {
  const c = text.charCodeAt(i);
  const top = stack[stack.length - 1]!;
  if (top === FRAME_SQ) {
    if (c === 39 /* ' */) stack.pop();
    return i + 1;
  }
  if (top === FRAME_DQ) {
    if (c === 92 /* \ */) return i + (i + 1 < n ? 2 : 1);
    if (c === 34 /* " */) {
      stack.pop();
      return i + 1;
    }
    if (c === 96 /* ` */) {
      stack.push(FRAME_BT);
      return i + 1;
    }
    if (c === 36 /* $ */ && i + 1 < n && text.charCodeAt(i + 1) === 40 /* ( */) {
      stack.push(FRAME_CMD);
      return i + 2;
    }
    return i + 1;
  }
  if (top === FRAME_ANSISQ) {
    if (c === 92 /* \ */) return i + (i + 1 < n ? 2 : 1);
    if (c === 39 /* ' */) stack.pop();
    return i + 1;
  }
  if (top === FRAME_BT) {
    if (c === 92 /* \ */) return i + (i + 1 < n ? 2 : 1);
    if (c === 96 /* ` */) {
      stack.pop();
      return i + 1;
    }
    if (c === 36 /* $ */ && i + 1 < n && text.charCodeAt(i + 1) === 40 /* ( */) {
      stack.push(FRAME_CMD);
      return i + 2;
    }
    return i + 1;
  }
  // FRAME_CMD ($(...)) or FRAME_PAREN ((...) inside $(...))
  if (c === 92 /* \ */) return i + (i + 1 < n ? 2 : 1);
  if (c === 41 /* ) */) {
    stack.pop();
    return i + 1;
  }
  if (c === 40 /* ( */) {
    stack.push(FRAME_PAREN);
    return i + 1;
  }
  if (c === 39 /* ' */) {
    stack.push(FRAME_SQ);
    return i + 1;
  }
  if (c === 34 /* " */) {
    stack.push(FRAME_DQ);
    return i + 1;
  }
  if (c === 96 /* ` */) {
    stack.push(FRAME_BT);
    return i + 1;
  }
  if (c === 36 /* $ */ && i + 1 < n) {
    const next = text.charCodeAt(i + 1);
    if (next === 39 /* ' */) {
      stack.push(FRAME_ANSISQ);
      return i + 2;
    }
    if (next === 40 /* ( */) {
      stack.push(FRAME_CMD);
      return i + 2;
    }
  }
  return i + 1;
}

function splitWords(text: string): string[] {
  const words: string[] = [];
  const stack: number[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && isSpace(text.charCodeAt(i))) i++;
    if (i >= n) break;
    const start = i;
    stack.length = 0;
    while (i < n) {
      if (stack.length === 0) {
        const c = text.charCodeAt(i);
        if (isSpace(c)) break;
        if (c === 92 /* \ */) {
          i += i + 1 < n ? 2 : 1;
        } else if (c === 39 /* ' */) {
          stack.push(FRAME_SQ);
          i++;
        } else if (c === 34 /* " */) {
          stack.push(FRAME_DQ);
          i++;
        } else if (c === 96 /* ` */) {
          stack.push(FRAME_BT);
          i++;
        } else if (c === 36 /* $ */ && i + 1 < n) {
          const next = text.charCodeAt(i + 1);
          if (next === 39 /* ' */) {
            stack.push(FRAME_ANSISQ);
            i += 2;
          } else if (next === 40 /* ( */) {
            stack.push(FRAME_CMD);
            i += 2;
          } else {
            i++;
          }
        } else {
          i++;
        }
      } else {
        i = stepShellFrame(text, i, n, stack);
      }
    }
    words.push(text.slice(start, i));
  }
  return words;
}

type QuotedWord = {
  open: string;
  close: string;
  inner: string;
  quoteKind: "'" | '"' | "$'";
};

function parseQuotedWord(word: string): QuotedWord | null {
  const n = word.length;
  if (n === 0) return null;
  const c0 = word.charCodeAt(0);
  if (c0 === 39 /* ' */) {
    for (let i = 1; i < n; i++) {
      if (word.charCodeAt(i) === 39) {
        if (i === n - 1) return { open: "'", close: "'", inner: word.slice(1, n - 1), quoteKind: "'" };
        return null;
      }
    }
    return { open: "'", close: "", inner: word.slice(1), quoteKind: "'" };
  }
  if (c0 === 34 /* " */) {
    const stack: number[] = [FRAME_DQ];
    let i = 1;
    while (i < n) {
      i = stepShellFrame(word, i, n, stack);
      if (stack.length === 0) {
        if (i === n) return { open: '"', close: '"', inner: word.slice(1, n - 1), quoteKind: '"' };
        return null;
      }
    }
    return { open: '"', close: "", inner: word.slice(1), quoteKind: '"' };
  }
  if (c0 === 36 /* $ */ && n >= 2 && word.charCodeAt(1) === 39 /* ' */) {
    let i = 2;
    while (i < n) {
      const c = word.charCodeAt(i);
      if (c === 92 /* \ */) {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if (c === 39) {
        if (i === n - 1) return { open: "$'", close: "'", inner: word.slice(2, n - 1), quoteKind: "$'" };
        return null;
      }
      i++;
    }
    return { open: "$'", close: "", inner: word.slice(2), quoteKind: "$'" };
  }
  return null;
}

function unescapeQuotedInner(inner: string, quoteChar: number): string {
  let out = "";
  let copyFrom = 0;
  let i = 0;
  const n = inner.length;
  while (i < n) {
    if (inner.charCodeAt(i) === 92 /* \ */ && i + 1 < n) {
      const next = inner.charCodeAt(i + 1);
      if (next === quoteChar || next === 92 /* \ */) {
        out += inner.slice(copyFrom, i) + inner[i + 1]!;
        i += 2;
        copyFrom = i;
        continue;
      }
    }
    i++;
  }
  if (copyFrom === 0) return inner;
  return out + inner.slice(copyFrom);
}

function escapeQuotedInner(inner: string, quoteChar: number): string {
  let out = "";
  let copyFrom = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner.charCodeAt(i);
    if (c === quoteChar || c === 92 /* \ */) {
      out += inner.slice(copyFrom, i) + "\\" + inner[i]!;
      copyFrom = i + 1;
    }
  }
  if (copyFrom === 0) return inner;
  return out + inner.slice(copyFrom);
}

// ------------------------------------------------------------------ names & watched words

function isWatchedPart(rawPart: string): boolean {
  let end = rawPart.length;
  while (end > 0 && isDigit(rawPart.charCodeAt(end - 1))) end--;
  if (end === 0) return false;
  const base = rawPart.slice(0, end).toLowerCase();
  for (let i = 0; i < WATCHED_WORDS.length; i++) {
    if (base.endsWith(WATCHED_WORDS[i]!)) return true;
  }
  if (base.length > 1 && base.charCodeAt(base.length - 1) === 115 /* s */) {
    const singular = base.slice(0, -1);
    for (let i = 0; i < WATCHED_WORDS.length; i++) {
      if (singular.endsWith(WATCHED_WORDS[i]!)) return true;
    }
  }
  return false;
}

type NameInfo = {
  watched: boolean;
  partCount: number;
  allCaps3Plus: boolean;
};

function analyzeNameSlice(s: string, start: number, end: number): NameInfo {
  let partCount = 0;
  let watched = false;
  let upperCount = 0;
  let hasLower = false;

  let i = start;
  while (i < end) {
    const c = s.charCodeAt(i);
    if (!isAlnum(c)) {
      i++;
      continue;
    }
    const pStart = i;
    while (i < end) {
      const ch = s.charCodeAt(i);
      if (!isAlnum(ch)) break;
      if (i > pStart && isLower(s.charCodeAt(i - 1)) && isUpper(ch)) break;
      if (isUpper(ch)) upperCount++;
      else if (isLower(ch)) hasLower = true;
      i++;
    }
    partCount++;
    if (!watched && isWatchedPart(s.slice(pStart, i))) {
      watched = true;
    }
  }

  return {
    watched,
    partCount,
    allCaps3Plus: !hasLower && upperCount >= 3,
  };
}

function matchSeparatorAt(s: string, pos: number): number {
  if (pos >= s.length) return 0;
  const c0 = s.charCodeAt(pos);
  const c1 = pos + 1 < s.length ? s.charCodeAt(pos + 1) : 0;
  if (c0 === 61 /* = */) return c1 === 62 /* > */ ? 2 : 1;
  if (c0 === 58 /* : */) return c1 === 61 /* = */ ? 2 : 1;
  if ((c0 === 43 /* + */ || c0 === 63 /* ? */) && c1 === 61 /* = */) return 2;
  return 0;
}

function stripTrailingSeparator(word: string, end: number): number {
  if (end >= 2) {
    const a = word.charCodeAt(end - 2);
    const b = word.charCodeAt(end - 1);
    if (
      (a === 43 /* + */ && b === 61 /* = */)
      || (a === 63 /* ? */ && b === 61 /* = */)
      || (a === 58 /* : */ && b === 61 /* = */)
      || (a === 61 /* = */ && b === 62 /* > */)
    ) {
      return end - 2;
    }
  }
  if (end >= 1) {
    const b = word.charCodeAt(end - 1);
    if (b === 61 /* = */ || b === 58 /* : */) return end - 1;
  }
  return end;
}

/** Extract the last run of name characters, leaving out quotes, brackets and a separator at the end. */
function extractTrailingName(word: string): { start: number; end: number } | null {
  let end = stripTrailingSeparator(word, word.length);
  while (end > 0 && isTrailingWrapper(word.charCodeAt(end - 1))) end--;
  end = stripTrailingSeparator(word, end);
  while (end > 0 && isTrailingWrapper(word.charCodeAt(end - 1))) end--;
  if (end === 0 || !isNameChar(word.charCodeAt(end - 1))) return null;
  let start = end;
  while (start > 0 && isNameChar(word.charCodeAt(start - 1))) start--;
  return { start, end };
}

function isFileName(word: string): boolean {
  if (word.includes("/") && !word.startsWith("//")) return true;
  const dot = word.lastIndexOf(".");
  if (dot >= 0) {
    const extLen = word.length - dot - 1;
    if (extLen >= 1 && extLen <= 4) {
      let allAlnum = true;
      for (let i = dot + 1; i < word.length; i++) {
        if (!isAlnum(word.charCodeAt(i))) {
          allAlnum = false;
          break;
        }
      }
      if (allAlnum) {
        const ext = word.slice(dot + 1);
        const extLower = ext.toLowerCase();
        if (!isWatchedPart(ext)) {
          let hasWatched = false;
          for (let i = 0; i < WATCHED_WORDS.length; i++) {
            if (extLower.includes(WATCHED_WORDS[i]!)) {
              hasWatched = true;
              break;
            }
          }
          if (!hasWatched) return true;
        }
      }
    }
  }
  return false;
}

// ------------------------------------------------------------------ Rule A, D, E, F (within one word)

type RuleAResult =
  | { kind: "none" }
  | { kind: "masked"; value: string }
  | { kind: "triggerB" };

function applyRuleA(word: string): RuleAResult {
  let p = 0;
  const n = word.length;
  while (p < n) {
    if (!isNameChar(word.charCodeAt(p))) {
      p++;
      continue;
    }
    const nameStart = p;
    while (p < n && isNameChar(word.charCodeAt(p))) p++;
    const nameEnd = p;
    if (!analyzeNameSlice(word, nameStart, nameEnd).watched) continue;
    let q = nameEnd;
    while (q < n && isClosingQuoteOrBracket(word.charCodeAt(q))) q++;
    const sepLen = matchSeparatorAt(word, q);
    if (sepLen > 0) {
      const afterSep = q + sepLen;
      if (afterSep < n) {
        return { kind: "masked", value: word.slice(0, afterSep) + ELLIPSIS };
      }
      return { kind: "triggerB" };
    }
    p = q;
  }
  return { kind: "none" };
}

function applyRuleD(word: string): string {
  let out = "";
  let copyFrom = 0;
  let pos = 0;
  const n = word.length;
  while (pos < n) {
    const sep = word.indexOf("://", pos);
    if (sep < 0) break;
    const authStart = sep + 3;
    let i = authStart;
    let firstColon = -1;
    let lastAt = -1;
    while (i < n && word.charCodeAt(i) !== 47 /* / */) {
      const c = word.charCodeAt(i);
      if (c === 58 /* : */ && firstColon < 0) firstColon = i;
      else if (c === 64 /* @ */) lastAt = i;
      i++;
    }
    if (lastAt > 0 && firstColon > authStart && firstColon + 1 < lastAt) {
      out += word.slice(copyFrom, firstColon + 1) + ELLIPSIS;
      copyFrom = lastAt;
    }
    pos = i > authStart && i < n && word.charCodeAt(i - 1) === 58 /* : */ ? i - 1 : i;
  }
  if (copyFrom === 0) return word;
  return out + word.slice(copyFrom);
}

function applyRuleE(word: string): string {
  const n = word.length;
  if (n < 16) return word;
  const limit = n - 16;
  for (let i = 0; i <= limit; i++) {
    if (i > 0 && isAlnum(word.charCodeAt(i - 1))) continue;
    const c = word.charCodeAt(i);
    if (
      c !== 115 /* s */
      && c !== 103 /* g */
      && c !== 120 /* x */
      && c !== 65 /* A */
      && c !== 101 /* e */
    ) {
      continue;
    }
    for (let k = 0; k < KEY_PREFIXES.length; k++) {
      if (word.startsWith(KEY_PREFIXES[k]!, i)) {
        return word.slice(0, i) + ELLIPSIS;
      }
    }
  }
  return word;
}

function applyRuleF(word: string): string {
  const n = word.length;
  if (n < 24) return word;
  let out = "";
  let copyFrom = 0;
  let i = 0;
  while (i < n) {
    if (!isKeyRunChar(word.charCodeAt(i))) {
      i++;
      continue;
    }
    const runStart = i;
    let isKey = false;
    let alnumLen = 0;
    let letters = 0;
    let digits = 0;
    while (i < n && isKeyRunChar(word.charCodeAt(i))) {
      const c = word.charCodeAt(i);
      if (isLetter(c)) {
        alnumLen++;
        letters++;
      } else if (isDigit(c)) {
        alnumLen++;
        digits++;
      } else {
        if (alnumLen >= 24 && letters >= 2 && digits >= 2) isKey = true;
        alnumLen = 0;
        letters = 0;
        digits = 0;
      }
      i++;
    }
    if (alnumLen >= 24 && letters >= 2 && digits >= 2) isKey = true;
    if (isKey) {
      out += word.slice(copyFrom, runStart) + ELLIPSIS;
      copyFrom = i;
    }
  }
  if (copyFrom === 0) return word;
  return out + word.slice(copyFrom);
}

function applyWordRulesDEF(word: string): string {
  let w = applyRuleD(word);
  w = applyRuleE(w);
  w = applyRuleF(w);
  return w;
}

// ------------------------------------------------------------------ Rule C helpers

function commandBaseName(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

function stripOuterQuotes(word: string): string {
  const q = parseQuotedWord(word);
  return q ? q.inner : word;
}

function isSecretSinkTarget(rawTarget: string): boolean {
  const unquoted = stripOuterQuotes(rawTarget);
  if (!unquoted) return false;
  const base = commandBaseName(unquoted);
  if (!base) return false;
  if (base.toLowerCase().startsWith(".env")) return true;
  return analyzeNameSlice(base, 0, base.length).watched;
}

function redirectTargetFromWord(w: string): string | null {
  let i = 0;
  while (i < w.length && isDigit(w.charCodeAt(i))) i++;
  if (i < w.length && w.charCodeAt(i) === 62 /* > */) {
    i++;
    if (i < w.length && w.charCodeAt(i) === 62 /* > */) i++;
    if (i < w.length) return w.slice(i);
  }
  return null;
}

function textHasSecretSink(words: readonly string[]): boolean {
  let inTee = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--with-token" || w === "--password-stdin") return true;
    if (OPERATORS.has(w)) {
      inTee = false;
      if ((w === ">" || w === ">>") && i + 1 < words.length && isSecretSinkTarget(words[i + 1]!)) {
        return true;
      }
      continue;
    }
    const inlineTarget = redirectTargetFromWord(w);
    if (inlineTarget !== null && isSecretSinkTarget(inlineTarget)) return true;
    if (inTee) {
      if (!w.startsWith("-") && isSecretSinkTarget(w)) return true;
      continue;
    }
    if (commandBaseName(w) === "tee") {
      inTee = true;
    }
  }
  return false;
}

function maskAfterFirstColon(word: string, startSearch = 0): string {
  const colon = word.indexOf(":", startSearch);
  if (colon < 0 || colon === word.length - 1) return word;
  return word.slice(0, colon + 1) + ELLIPSIS;
}

// ------------------------------------------------------------------ main level scanner

function maskWords(words: readonly string[], depth: number): string {
  const secretSink = textHasSecretSink(words);
  const out: string[] = [];

  // Active command names since the last command separator (Rule C).
  let hasPFlagCmd = false;
  let hasDocker = false;
  let hasDockerLogin = false;
  let hasRedisCli = false;
  let hasOpenssl = false;
  let hasSshKeygen = false;
  let hasSecurity = false;
  let hasGh = false;
  let hasGhSecret = false;
  let hasCurlLike = false;

  const resetCommands = (): void => {
    hasPFlagCmd = false;
    hasDocker = false;
    hasDockerLogin = false;
    hasRedisCli = false;
    hasOpenssl = false;
    hasSshKeygen = false;
    hasSecurity = false;
    hasGh = false;
    hasGhSecret = false;
    hasCurlLike = false;
  };

  let i = 0;
  while (i < words.length) {
    const raw = words[i]!;

    if (CMD_SEPARATORS.has(raw)) {
      resetCommands();
      out.push(raw);
      i++;
      continue;
    }

    const quoted = parseQuotedWord(raw);

    // Quoted word that holds white space: recurse into its inside and keep its quotes.
    if (quoted && containsSpace(quoted.inner)) {
      if (depth >= MAX_DEPTH) {
        out.push(quoted.open + ELLIPSIS + quoted.close);
      } else {
        const quoteChar = quoted.quoteKind === '"' ? 34 : quoted.quoteKind === "$'" ? 39 : 0;
        const innerForScan = quoteChar ? unescapeQuotedInner(quoted.inner, quoteChar) : quoted.inner;
        const innerWords = splitWords(innerForScan);
        if (innerWords.length === 0) {
          out.push(raw);
        } else {
          const innerMasked = maskWords(innerWords, depth + 1);
          if (innerMasked === innerForScan) {
            out.push(raw);
          } else {
            const finalInner = quoteChar ? escapeQuotedInner(innerMasked, quoteChar) : innerMasked;
            out.push(quoted.open + finalInner + quoted.close);
          }
        }
      }
      i++;
      continue;
    }

    const base = commandBaseName(raw);

    // Track command names for Rule C.
    if (P_FLAG_CMDS.has(base)) hasPFlagCmd = true;
    if (base === "docker") hasDocker = true;
    else if (hasDocker && raw === "login") hasDockerLogin = true;
    if (base === "redis-cli") hasRedisCli = true;
    if (base === "openssl") hasOpenssl = true;
    if (base === "ssh-keygen") hasSshKeygen = true;
    if (base === "security") hasSecurity = true;
    if (base === "gh") hasGh = true;
    else if (hasGh && raw === "secret") hasGhSecret = true;
    if (CURL_LIKE_CMDS.has(base)) hasCurlLike = true;

    // Rule A: value stands in the same word (or nothing after separator -> sends to Rule B).
    const ruleA = applyRuleA(raw);
    if (ruleA.kind === "masked") {
      out.push(applyWordRulesDEF(ruleA.value));
      i++;
      continue;
    }

    // Rule C special case for redis-cli `auth` (any case): masks every word up to an operator
    // (including values starting with `-`), before Rule B could stop early on an option.
    if (hasRedisCli && raw.toLowerCase() === "auth" && ruleA.kind === "none") {
      out.push(raw);
      let j = i + 1;
      while (j < words.length && !OPERATORS.has(words[j]!)) j++;
      if (j > i + 1) out.push(ELLIPSIS);
      i = j;
      continue;
    }

    // Rule B: value stands in the words that follow.
    let triggerB = ruleA.kind === "triggerB";
    let keepNextSep = false;

    if (!triggerB && !quoted && !raw.startsWith("$") && !isFileName(raw)) {
      const nameSpan = extractTrailingName(raw);
      if (nameSpan) {
        const info = analyzeNameSlice(raw, nameSpan.start, nameSpan.end);
        if (info.watched) {
          const isOpt = raw.startsWith("-");
          const nextIsSep = i + 1 < words.length && STANDALONE_SEPARATORS.has(words[i + 1]!);
          if (isOpt || info.partCount >= 2 || info.allCaps3Plus || nextIsSep) {
            triggerB = true;
            keepNextSep = nextIsSep;
          }
        }
      }
    }

    if (triggerB) {
      out.push(applyWordRulesDEF(raw));
      let j = i + 1;
      if (keepNextSep && j < words.length) {
        out.push(words[j]!);
        j++;
      }
      const valStart = j;
      while (j < words.length) {
        const nextW = words[j]!;
        if (OPERATORS.has(nextW) || nextW.startsWith("-")) break;
        j++;
      }
      if (j > valStart) {
        out.push(ELLIPSIS);
        i = j;
        continue;
      }
      // With no such word, nothing is masked; fall through only for Rule C if applicable.
      if (keepNextSep) {
        i = j;
        continue;
      }
      if (!(hasOpenssl && OPENSSL_OPTS.has(raw))) {
        i++;
        continue;
      }
      // Fall through to Rule C for openssl `-pass` followed by a `-`-prefixed value.
      out.pop();
    }

    // Rule C: commands that take a secret in an option or a place of their own.
    if (hasPFlagCmd || hasDockerLogin) {
      if (raw === "-p") {
        out.push(raw);
        if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
          out.push(ELLIPSIS);
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (raw.startsWith("-p") && raw.length > 2) {
        out.push("-p" + ELLIPSIS);
        i++;
        continue;
      }
    }

    if (hasRedisCli && raw === "-a") {
      out.push(raw);
      if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
        out.push(ELLIPSIS);
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (hasOpenssl && OPENSSL_OPTS.has(raw)) {
      out.push(raw);
      if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
        out.push(ELLIPSIS);
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (hasSshKeygen && SSH_KEYGEN_OPTS.has(raw)) {
      out.push(raw);
      if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
        out.push(ELLIPSIS);
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (hasSecurity && raw === "-w") {
      out.push(raw);
      if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
        out.push(ELLIPSIS);
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (hasGhSecret) {
      if (raw === "--body" || raw === "-b") {
        out.push(raw);
        if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
          out.push(ELLIPSIS);
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (raw.startsWith("--body=") && raw.length > 7) {
        out.push("--body=" + ELLIPSIS);
        i++;
        continue;
      }
    }

    if (hasCurlLike) {
      if (raw === "-u" || raw === "--user") {
        out.push(raw);
        if (i + 1 < words.length && !OPERATORS.has(words[i + 1]!)) {
          out.push(applyWordRulesDEF(maskAfterFirstColon(words[i + 1]!)));
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (raw.startsWith("--user=") && raw.length > 7) {
        out.push(applyWordRulesDEF(maskAfterFirstColon(raw, 7)));
        i++;
        continue;
      }
      if (raw.startsWith("-u") && !raw.startsWith("--") && raw.length > 2 && raw.indexOf(":", 2) >= 0) {
        out.push(applyWordRulesDEF(maskAfterFirstColon(raw, 2)));
        i++;
        continue;
      }
    }

    if (secretSink && (base === "echo" || base === "printf")) {
      out.push(raw);
      let j = i + 1;
      while (j < words.length && !OPERATORS.has(words[j]!)) j++;
      if (j > i + 1) out.push(ELLIPSIS);
      i = j;
      continue;
    }

    // Rules D, E, F on the current word.
    out.push(applyWordRulesDEF(raw));
    i++;
  }

  return out.join(" ");
}

/**
 * Pure linear-time secret masking scanner for stored run log texts.
 * Only inspects the first line and at most its first 1,000 characters.
 */
export function maskSecrets(text: string): string {
  if (!text) return "";

  let lineEnd = 0;
  const scanLimit = Math.min(text.length, MAX_SCAN_CHARS + 1);
  while (lineEnd < scanLimit) {
    const c = text.charCodeAt(lineEnd);
    if (c === 10 /* \n */ || c === 13 /* \r */) break;
    lineEnd++;
  }

  const wasLonger = lineEnd > MAX_SCAN_CHARS;
  const line = wasLonger ? text.slice(0, MAX_SCAN_CHARS) : text.slice(0, lineEnd);

  const words = splitWords(line);
  if (wasLonger && words.length > 0) {
    words.pop();
  }

  const masked = words.length > 0 ? maskWords(words, 1) : "";
  if (wasLonger) {
    if (!masked) return ELLIPSIS;
    return masked.endsWith(ELLIPSIS) ? masked : `${masked} ${ELLIPSIS}`;
  }
  return masked;
}
