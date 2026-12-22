/**
 * Pure section-outline helpers for long Markdown and Org notes under `roomsEnabled("reading")`.
 * Works strictly from currently visible document headings; never persists derived content.
 */
import { activeHeadingIndex } from "./agents.ts";

/** Show the section navigator on substantive notes without cluttering short pages. */
export const OUTLINE_MIN_HEADINGS = 10;
export const OUTLINE_LONG_LINE_THRESHOLD = 120;
export const OUTLINE_LONG_MIN_HEADINGS = 6;
export const MAX_OUTLINE_DEPTH = 4;

export type RawHeading = {
  /** Rendered heading tag level (`1..6`). */
  level: number;
  /** Clean visible heading label. */
  text: string;
  /** Optional 1-based start line from `data-line`. */
  line?: number;
  /** Optional visible Org task keyword inside the heading (e.g. `TODO`, `NEXT`). */
  todo?: string;
  /** Optional visible Org tags inside the heading. */
  tags?: readonly string[];
};

export type OutlineItem = {
  /** Index in the collected visible headings array (maps 1:1 to exact DOM element). */
  index: number;
  /** Rendered heading tag level (`1..6`). */
  level: number;
  /** Structural nesting depth derived from the heading hierarchy (`0` = top section). */
  depth: number;
  /** Clean visible heading text. */
  text: string;
  /** Visible ancestor heading titles from outermost to immediate parent. */
  trail: readonly string[];
  /** Total occurrences of this normalized heading title in the document. */
  duplicateCount: number;
  /** 1-based occurrence number among identical normalized heading titles. */
  duplicateOrdinal: number;
  line?: number;
  todo?: string;
  tags?: readonly string[];
};

/** Count source lines in note text. */
export function countLines(content: string | undefined): number {
  if (!content) return 0;
  let lines = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

/** True when a note is substantive enough to warrant the section navigator. */
export function shouldShowOutline(headingCount: number, lineCount: number): boolean {
  if (headingCount >= OUTLINE_MIN_HEADINGS) return true;
  return headingCount >= OUTLINE_LONG_MIN_HEADINGS && lineCount >= OUTLINE_LONG_LINE_THRESHOLD;
}

/** Fold case, diacritics, and whitespace for forgiving section filtering and duplicate checks. */
export function normalizeOutlineText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build a hierarchical outline from currently visible headings in document order.
 * Preserves the original array index so jumping always targets the exact DOM heading,
 * even when multiple headings share the same text.
 */
export function buildOutline(headings: readonly RawHeading[]): OutlineItem[] {
  const cleaned: { index: number; raw: RawHeading; text: string; key: string }[] = [];
  const totals = new Map<string, number>();

  for (let i = 0; i < headings.length; i++) {
    const raw = headings[i]!;
    const text = raw.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const key = normalizeOutlineText(text);
    totals.set(key, (totals.get(key) ?? 0) + 1);
    cleaned.push({ index: i, raw, text, key });
  }

  const seen = new Map<string, number>();
  const stack: { level: number; text: string }[] = [];
  const out: OutlineItem[] = [];

  for (const entry of cleaned) {
    const level = Math.min(6, Math.max(1, Math.round(entry.raw.level)));
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
      stack.pop();
    }
    const depth = stack.length;
    const trail = stack.map((s) => s.text);
    stack.push({ level, text: entry.text });

    const ordinal = (seen.get(entry.key) ?? 0) + 1;
    seen.set(entry.key, ordinal);

    out.push({
      index: entry.index,
      level,
      depth,
      text: entry.text,
      trail,
      duplicateCount: totals.get(entry.key) ?? 1,
      duplicateOrdinal: ordinal,
      ...(entry.raw.line !== undefined ? { line: entry.raw.line } : {}),
      ...(entry.raw.todo ? { todo: entry.raw.todo } : {}),
      ...(entry.raw.tags?.length ? { tags: entry.raw.tags } : {}),
    });
  }

  return out;
}

/** Filter outline items in document order using whitespace-separated tokens. */
export function filterOutline(items: readonly OutlineItem[], query: string): OutlineItem[] {
  const normalized = normalizeOutlineText(query);
  if (!normalized) return items.slice();
  const tokens = normalized.split(" ").filter(Boolean);
  if (!tokens.length) return items.slice();

  return items.filter((item) => {
    const parts = [item.text, ...item.trail];
    if (item.todo) parts.push(item.todo);
    if (item.tags?.length) parts.push(...item.tags);
    const haystack = normalizeOutlineText(parts.join(" "));
    return tokens.every((token) => haystack.includes(token));
  });
}

/** Compact context line for an outline row when filtering or disambiguating duplicate names. */
export function outlineContextLabel(item: OutlineItem, opts?: { filtering?: boolean }): string {
  const showTrail = item.trail.length > 0 && (Boolean(opts?.filtering) || item.duplicateCount > 1);
  if (showTrail) {
    const compact = item.trail.length > 2
      ? ["…", item.trail[item.trail.length - 2]!, item.trail[item.trail.length - 1]!]
      : item.trail;
    const base = compact.join(" › ");
    return item.duplicateCount > 1 ? `${base} · ${item.duplicateOrdinal} of ${item.duplicateCount}` : base;
  }
  if (item.duplicateCount > 1) {
    return `${item.duplicateOrdinal} of ${item.duplicateCount}`;
  }
  return "";
}

/** Active heading index for the current scroll viewport (mirrors the desktop margin rule). */
export function activeOutlineIndex(
  tops: readonly number[],
  threshold = 56,
  opts?: { atEnd?: boolean; viewportHeight?: number },
): number {
  return activeHeadingIndex(tops, threshold, opts);
}

/** Keyboard highlight movement across visible outline results. */
export function nextHighlightIndex(
  current: number,
  count: number,
  key: "ArrowDown" | "ArrowUp" | "Home" | "End",
): number {
  if (count <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") return current < 0 ? 0 : (current + 1) % count;
  return current <= 0 ? count - 1 : current - 1;
}

/** Hysteresis rule for the slim mid-note re-open bar so scrolling never flickers. */
export function shouldShowMidNoteBar(state: {
  currentlyShown: boolean;
  scrollTop: number;
  topTriggerBottom: number;
  scrollTopEdge: number;
  blocked: boolean;
}): boolean {
  if (state.blocked) return false;
  if (!state.currentlyShown) {
    return state.scrollTop > 100 && state.topTriggerBottom < state.scrollTopEdge - 4;
  }
  return state.scrollTop > 40 && state.topTriggerBottom < state.scrollTopEdge + 8;
}
