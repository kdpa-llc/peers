import { isOrgPath, orgHidden } from "../../src/vault/org.ts";
import type { Note, PageData, Quote } from "../types.ts";

export const POINT_BLOCK = ":is(p, h1, h2, h3, h4, h5, h6, li, tr, .md-code)[data-line]";

// Correspond to the source text the annotation resolver searches, before taking
// context. A DOM-only quote can omit table pipes, list markers or link text.
function sourceLines(source: string, org: boolean): string[] {
  if (org) {
    const hidden = orgHidden(source);
    let offset = 0;
    return source.split("\n").map((line) => {
      const visible = line.split("").filter((_, i) => !hidden[offset + i]).join("");
      offset += line.length + 1;
      return visible.replace(/[*_`~[\]|\\]/g, "");
    });
  }
  return source.split("\n").map((line) => {
    const marker = /^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|\|)?/.exec(line.slice(0, 40))?.[0] ?? "";
    return line.slice(marker.length).replace(/\[\[([^\n]*?)\]\]|\]\([^)]{0,398}\)|[*_`~[\]|\\]|=(?==)|(?<==)=/g,
      (_match, link?: string) => link === undefined ? "" : link.slice(link.indexOf("|") + 1));
  });
}

const QUOTE_CONTEXT = 200;

const compact = (s: string): string => s.replace(/\s+/g, " ").trim();
const normalize = (s: string): string => compact(s.replace(/[*_`~[\]|\\]/g, ""));

function quoteLines(projected: string[], lines: [number, number]): Quote {
  const [first, last] = lines;
  const exact = compact(projected.slice(first - 1, last).join("\n"));
  return {
    exact: exact.slice(0, 4000),
    prefix: compact(projected.slice(0, first - 1).join("\n")).slice(-QUOTE_CONTEXT),
    suffix: compact([exact.slice(4000), ...projected.slice(last)].join("\n")).slice(0, QUOTE_CONTEXT),
  };
}

/** Quote only the marked lines and keep context separate from what the agent reads. */
export function blockQuote(source: string, path: string, lines: [number, number]): Quote {
  return quoteLines(sourceLines(source, isOrgPath(path)), lines);
}

/** Prefer the context of the selected occurrence, including across block boundaries. */
export function selectionQuote(page: PageData, lines: [number, number], exact: string, before: string): Quote | undefined {
  if (page.content === undefined) return undefined;
  const words = normalize(exact).slice(0, 4000);
  if (!words) return undefined;
  const projected = sourceLines(page.content, isOrgPath(page.path));
  const first = lines[0] - 1;
  const block = compact(projected.slice(first, lines[1]).join("\n"));
  const prior = normalize(before);
  let at = block.indexOf(words);
  // When the same words appear earlier in this block, use the selected occurrence.
  for (let i = prior.indexOf(words); at >= 0 && i >= 0; i = prior.indexOf(words, i + 1)) {
    at = block.indexOf(words, at + 1);
  }
  if (at < 0) return undefined;
  return {
    exact: compact(exact).slice(0, 4000),
    prefix: compact(projected.slice(0, first).join("\n") + " " + block.slice(0, at)).slice(-QUOTE_CONTEXT),
    suffix: compact(block.slice(at + words.length) + " " + projected.slice(lines[1]).join("\n")).slice(0, QUOTE_CONTEXT),
  };
}

export function pointedLabel(note: Partial<Note>): string | undefined {
  const a = note.anchor;
  if (note.tool === "select" && !a?.card && a?.lines && a.quote) return a.label;
  return undefined;
}

/** First line of a quote's unambiguous occurrence on the current page. */
function currentCommentLine(page: PageData, note: Partial<Note>): number | undefined {
  const { lines, quote } = note.anchor ?? {};
  if (!lines) return undefined;
  if (note.doc_blob === page.hash) return lines[0];
  if (!quote?.exact || page.content === undefined || note.status === "unresolved") return undefined;

  const projected = sourceLines(page.content, isOrgPath(page.path)).map(compact);
  const plain = projected.filter(Boolean).join(" ");
  const exact = normalize(quote.exact);
  if (!exact) return undefined;
  const hits = occurrences(plain, exact);
  const before = normalize(quote.prefix ?? "");
  const after = normalize(quote.suffix ?? "");
  const previous = occurrences(before, exact);
  const next = occurrences(after, exact);
  const originalPlaces = occurrences([before, exact, after].filter(Boolean).join(" "), exact).length;
  const completeContext = note.tool === "select" && quote.prefix !== undefined && quote.suffix !== undefined
    && quote.prefix.length < QUOTE_CONTEXT && quote.suffix.length < QUOTE_CONTEXT && quote.exact.length < 4000;
  const unique = completeContext && originalPlaces === 1;
  // When a twin disappeared, only the words between twins are evidence.
  // Capped context cannot rule out more twins, so keep both sides in that case.
  const fewer = hits.length < originalPlaces;
  const pre = fewer && previous.length ? before.slice(previous.at(-1)! + exact.length).trim()
    : unique ? before.slice(-24) : before;
  const suf = fewer && next.length ? after.slice(0, next[0]).trim()
    : unique ? after.slice(0, 24) : after;
  if (!unique && !pre && !suf) return undefined;
  const matchesBefore = (at: number) => !!pre && plain.slice(Math.max(0, at - pre.length - 2), at).trimEnd().endsWith(pre);
  const matchesAfter = (at: number) => !!suf && plain.slice(at + exact.length, at + exact.length + suf.length + 2).trimStart().startsWith(suf);
  let candidates = hits;
  if (unique) {
    if (candidates.length > 1 && pre) candidates = candidates.filter(matchesBefore);
    if (candidates.length > 1 && suf) candidates = candidates.filter(matchesAfter);
  } else if (fewer || !completeContext) {
    candidates = candidates.filter((at) => (!pre || matchesBefore(at)) && (!suf || matchesAfter(at)));
  } else {
    candidates = candidates.filter((at) => matchesBefore(at) || matchesAfter(at));
    if (candidates.length > 1) candidates = candidates.filter((at) => matchesBefore(at) && matchesAfter(at));
  }
  if (candidates.length !== 1) return undefined;

  let at = candidates[0]!;
  for (const [index, line] of projected.entries()) {
    if (!line) continue;
    if (at < line.length) return index + 1;
    at -= line.length + 1;
  }
  return undefined;
}

function occurrences(text: string, exact: string): number[] {
  const hits: number[] = [];
  for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + 1)) hits.push(at);
  return hits;
}

export function commentLine(page: PageData, note: Partial<Note>): number | undefined {
  return currentCommentLine(page, note) ?? note.anchor?.lines?.[0];
}

export function pointedBlock(body: HTMLElement, page: PageData, note: Partial<Note>): HTMLElement | undefined {
  if (!pointedLabel(note)) return undefined;
  const line = currentCommentLine(page, note);
  if (line === undefined) return undefined;
  const blocks = [...body.querySelectorAll<HTMLElement>(POINT_BLOCK)];
  if (note.doc_blob === page.hash) return blocks.find((block) => block.dataset.line === note.anchor?.lines?.join("-"));
  return blocks.reverse().find((block) => {
    const [start, end] = block.dataset.line!.split("-").map(Number);
    return start! <= line && end! >= line;
  });
}
