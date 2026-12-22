/** Focused tests for the Rooms reading section outline (logic, hierarchy, search, gating, CSS). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  activeOutlineIndex,
  buildOutline,
  countLines,
  filterOutline,
  nextHighlightIndex,
  normalizeOutlineText,
  OUTLINE_LONG_LINE_THRESHOLD,
  OUTLINE_LONG_MIN_HEADINGS,
  OUTLINE_MIN_HEADINGS,
  outlineContextLabel,
  shouldShowMidNoteBar,
  shouldShowOutline,
  type RawHeading,
} from "../web/lib/rooms-outline.ts";

test("threshold keeps short notes clean and enables substantive notes", () => {
  assert.equal(countLines(undefined), 0);
  assert.equal(countLines(""), 0);
  assert.equal(countLines("one"), 1);
  assert.equal(countLines("a\nb\nc"), 3);

  assert.equal(shouldShowOutline(0, 0), false);
  assert.equal(shouldShowOutline(7, 44), false, "short example notes stay uncluttered");
  assert.equal(shouldShowOutline(OUTLINE_MIN_HEADINGS - 1, 80), false);
  assert.equal(shouldShowOutline(OUTLINE_MIN_HEADINGS, 30), true);
  assert.equal(shouldShowOutline(400, 1400), true);
  assert.equal(shouldShowOutline(OUTLINE_LONG_MIN_HEADINGS, OUTLINE_LONG_LINE_THRESHOLD), true);
  assert.equal(shouldShowOutline(OUTLINE_LONG_MIN_HEADINGS - 1, 1200), false);
});

test("buildOutline computes normalized hierarchy, ancestor trails, and duplicate ordinals", () => {
  const raw: RawHeading[] = [
    { level: 2, text: "Phase 1" },
    { level: 4, text: "Notes" }, // skipped h3 -> depth 1
    { level: 5, text: "Open items", todo: "NEXT", tags: ["ops"] },
    { level: 2, text: "   " }, // blank heading skipped while preserving exact indices
    { level: 2, text: "Phase 2" },
    { level: 3, text: "Notes" },
    { level: 2, text: "Notes" },
  ];

  const items = buildOutline(raw);
  assert.equal(items.length, 6);
  assert.deepEqual(items.map((x) => x.index), [0, 1, 2, 4, 5, 6]);
  assert.deepEqual(items.map((x) => x.depth), [0, 1, 2, 0, 1, 0]);
  assert.deepEqual(items[1]!.trail, ["Phase 1"]);
  assert.deepEqual(items[2]!.trail, ["Phase 1", "Notes"]);
  assert.deepEqual(items[4]!.trail, ["Phase 2"]);
  assert.deepEqual(items[5]!.trail, []);

  // Duplicate names get distinct ordinals and context labels.
  const notes = items.filter((x) => x.text === "Notes");
  assert.equal(notes.length, 3);
  assert.deepEqual(notes.map((x) => [x.duplicateOrdinal, x.duplicateCount]), [[1, 3], [2, 3], [3, 3]]);
  assert.equal(outlineContextLabel(notes[0]!), "Phase 1 · 1 of 3");
  assert.equal(outlineContextLabel(notes[1]!), "Phase 2 · 2 of 3");
  assert.equal(outlineContextLabel(notes[2]!), "3 of 3");

  // Unique top-level headings carry no noise; nested headings show trail when filtering.
  assert.equal(outlineContextLabel(items[0]!), "");
  assert.equal(outlineContextLabel(items[2]!, { filtering: false }), "");
  assert.equal(outlineContextLabel(items[2]!, { filtering: true }), "Phase 1 › Notes");
});

test("filterOutline matches case-insensitively with diacritics, multi-token ancestor context, and 400+ scale", () => {
  assert.equal(normalizeOutlineText("  Café   Résumé "), "cafe resume");
  const raw: RawHeading[] = [];
  for (let i = 1; i <= 100; i++) {
    raw.push({ level: 2, text: `Chapter ${i}` });
    raw.push({ level: 3, text: "Summary" });
    raw.push({ level: 4, text: i === 73 ? "Café Migration" : `Detail ${i}`, todo: i === 73 ? "TODO" : undefined, tags: i === 73 ? ["release"] : undefined });
    raw.push({ level: 3, text: "Checklist" });
  }
  assert.equal(raw.length, 400);

  const items = buildOutline(raw);
  assert.equal(items.length, 400);
  assert.equal(filterOutline(items, "   ").length, 400);

  const cafe = filterOutline(items, "cafe todo release");
  assert.equal(cafe.length, 1);
  assert.equal(cafe[0]!.text, "Café Migration");
  assert.deepEqual(cafe[0]!.trail, ["Chapter 73", "Summary"]);

  const ch73Summary = filterOutline(items, "chapter 73 summary");
  assert.equal(ch73Summary.length, 2); // Summary + its descendant Café Migration
  assert.deepEqual(ch73Summary.map((x) => x.text), ["Summary", "Café Migration"]);

  const allSummaries = filterOutline(items, "summary");
  assert.equal(allSummaries.length, 200);
  // Preserves document order.
  for (let i = 1; i < allSummaries.length; i++) {
    assert.ok(allSummaries[i]!.index > allSummaries[i - 1]!.index);
  }
});

test("active index, keyboard highlight, and mid-note bar hysteresis behave deterministically", () => {
  assert.equal(activeOutlineIndex([]), -1);
  assert.equal(activeOutlineIndex([-300, -40, 20, 400], 56), 2);
  assert.equal(activeOutlineIndex([-300, -40, 220, 400], 56, { atEnd: true, viewportHeight: 500 }), 3);

  assert.equal(nextHighlightIndex(-1, 5, "ArrowDown"), 0);
  assert.equal(nextHighlightIndex(4, 5, "ArrowDown"), 0);
  assert.equal(nextHighlightIndex(0, 5, "ArrowUp"), 4);
  assert.equal(nextHighlightIndex(2, 5, "Home"), 0);
  assert.equal(nextHighlightIndex(2, 5, "End"), 4);
  assert.equal(nextHighlightIndex(0, 0, "ArrowDown"), -1);

  // Hysteresis: stays hidden at top, shows once scrolled past trigger, resists flicker, hides when blocked.
  assert.equal(shouldShowMidNoteBar({ currentlyShown: false, scrollTop: 0, topTriggerBottom: 120, scrollTopEdge: 56, blocked: false }), false);
  assert.equal(shouldShowMidNoteBar({ currentlyShown: false, scrollTop: 140, topTriggerBottom: 40, scrollTopEdge: 56, blocked: false }), true);
  assert.equal(shouldShowMidNoteBar({ currentlyShown: true, scrollTop: 70, topTriggerBottom: 60, scrollTopEdge: 56, blocked: false }), true);
  assert.equal(shouldShowMidNoteBar({ currentlyShown: true, scrollTop: 30, topTriggerBottom: 80, scrollTopEdge: 56, blocked: false }), false);
  assert.equal(shouldShowMidNoteBar({ currentlyShown: true, scrollTop: 500, topTriggerBottom: -400, scrollTopEdge: 56, blocked: true }), false);
});

test("outline modules obey HTML safety, no persistence, reading-room gating, and Duo-safe CSS", () => {
  const libSrc = readFileSync(new URL("../web/lib/rooms-outline.ts", import.meta.url), "utf8");
  const uiSrc = readFileSync(new URL("../web/ui/rooms-outline.ts", import.meta.url), "utf8");
  const pageSrc = readFileSync(new URL("../web/ui/page.ts", import.meta.url), "utf8");
  const css = readFileSync(new URL("../web/styles/rooms-outline.css", import.meta.url), "utf8");

  for (const [name, src] of [["lib", libSrc], ["ui", uiSrc]] as const) {
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|setAttribute\(\s*["']style["']/, `${name} must not parse HTML or set style attribute`);
    assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB/, `${name} must not persist derived outline data`);
    assert.doesNotMatch(src, /\/api\/|loadTasks|loadTree|s\.tasks\b/, `${name} must not read hidden tasks/paths or call extra APIs`);
  }

  assert.match(uiSrc, /if \(!roomsEnabled\("reading"\)\) return null;/);
  assert.match(pageSrc, /if \(rooms\) \{\s*const outline = mountRoomsOutline\(/);

  // Every CSS rule is scoped under :root[data-rooms~="reading"] (including inside @media).
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of stripped.matchAll(/([^{}]+)\{/g)) {
    const selector = match[1]!.trim();
    if (!selector || selector.startsWith("@")) continue;
    for (const part of selector.split(",")) {
      assert.match(part.trim(), /^:root\[data-rooms~="reading"\]/, `unscoped selector: ${part.trim()}`);
    }
  }

  // Modal rule must not override duo.css cover-rail or fold-segment horizontal/vertical placement.
  const modalBlock = /\.modal:has\(>\s*\.rooms-outline\)\s*\{([^}]*)\}/.exec(stripped)?.[1] ?? "";
  assert.ok(modalBlock.length > 0, "modal styling block exists");
  assert.doesNotMatch(modalBlock, /\b(left|right|top|bottom|transform|max-width)\s*:/);
});
