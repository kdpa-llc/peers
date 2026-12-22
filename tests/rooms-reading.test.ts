/** Rooms reading trial (SPEC §6): change comparison, conflict lines and wording. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  changePassages, changedWords, commentAudience, conflictPassages, dropDraft, findRetained, isInProjectSwitch, keepDraft, keptDraft,
  lineDiff, lineRangeLabel, textHash, versionAuthor, versionTime,
} from "../web/lib/rooms-reading.ts";

test("a small replacement highlights only the different words and preserves every character", () => {
  const before = "  📅  QA March 11.  Next step.";
  const after = "  📅  QA March 9 or 10.  Next step.";
  const parts = changedWords(before, after)!;
  assert.deepEqual(parts.map((p) => p[1]), ["11.", "9 or 10."]);
  assert.deepEqual(parts.map((p) => p.join("")), [before, after]);
  assert.deepEqual(changedWords("a b", "a <img> b")?.map((p) => p.join("")), ["a b", "a <img> b"]);
  assert.equal(changedWords("新", "旧"), undefined);
  assert.equal(changedWords("same", "same"), undefined);
  assert.equal(changedWords("a " + "x".repeat(20_000), "a y"), undefined);
});

const BEFORE = [
  "# Launch plan",
  "",
  "## Launch summary",
  "",
  "Maya will finish mobile QA by March 11.",
  "Final review on March 13, owned by Sam.",
  "Go live on March 14.",
].join("\n");
const AFTER = [
  "# Launch plan",
  "",
  "## Launch summary",
  "",
  "Sam proposed March 9 for mobile QA. Maya's estimate is March 11. The earlier date is unconfirmed.",
  "Final review on March 13, owned by Sam.",
  "Go live on March 14.",
].join("\n");

test("a one-sentence change shows the exact passage before and after with its line", () => {
  const rows = lineDiff(BEFORE, AFTER)!;
  const passages = changePassages(rows);
  assert.equal(passages.length, 1);
  const p = passages[0]!;
  assert.deepEqual(p.removed, ["Maya will finish mobile QA by March 11."]);
  assert.deepEqual(p.added, ["Sam proposed March 9 for mobile QA. Maya's estimate is March 11. The earlier date is unconfirmed."]);
  assert.deepEqual(p.afterLines, [5, 5]);
  assert.ok(p.hasNewText);
  assert.equal(lineRangeLabel(p.afterLines), "Line 5");
  // Surrounding lines give context; blank lines are skipped so it reads as prose.
  assert.deepEqual(p.lead, ["# Launch plan", "## Launch summary"]);
  assert.deepEqual(p.trail, ["Final review on March 13, owned by Sam.", "Go live on March 14."]);
});

test("a deletion keeps enough surrounding lines to understand it and points at the next line", () => {
  const before = "a\nb\nc\nd\ne";
  const after = "a\nb\nd\ne";
  const [p] = changePassages(lineDiff(before, after)!);
  assert.deepEqual(p!.removed, ["c"]);
  assert.deepEqual(p!.added, []);
  assert.deepEqual(p!.lead, ["a", "b"]);
  assert.deepEqual(p!.trail, ["d", "e"]);
  assert.deepEqual(p!.afterLines, [3, 3]);
  assert.equal(p!.hasNewText, false);
});

test("unchanged text between deletions is context, never the target of a correction", () => {
  const [deletions] = changePassages(lineDiff("left\nremoved\nkept\nalso removed\nright", "left\nkept\nright")!);
  assert.deepEqual(deletions!.added, ["kept"]);
  assert.equal(deletions!.hasNewText, false);
  const [blank] = changePassages(lineDiff("a\nb", "a\n\nb")!);
  assert.equal(blank!.hasNewText, false);
});

test("nearby changes merge into one passage and distant ones stay separate", () => {
  const before = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"].join("\n");
  const near = ["1", "X", "3", "Y", "5", "6", "7", "8", "9", "Z"].join("\n");
  const passages = changePassages(lineDiff(before, near)!, 2);
  assert.equal(passages.length, 2);
  assert.deepEqual(passages[0]!.removed, ["2", "3", "4"]);
  assert.deepEqual(passages[0]!.added, ["X", "3", "Y"]);
  assert.deepEqual(passages[1]!.added, ["Z"]);
});

test("line endings do not count as a change and an oversize diff returns null", () => {
  assert.equal(changePassages(lineDiff("a\r\nb", "a\nb")!).length, 0);
  assert.equal(lineDiff("a\nb\nc", "x\ny\nz", 4), null);
});

test("textHash matches the vault's sha256 of the file bytes", async () => {
  const text = "Café · ünïcode\nline two\n";
  assert.equal(await textHash(text), createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex"));
});

test("findRetained finds the kept version by hash, newest first, and gives up past the limit", async () => {
  const texts: Record<number, string> = { 3: AFTER, 2: "middle", 1: BEFORE };
  const versions = [3, 2, 1].map((n) => ({ n, author: "bot", author_name: "Website Relaunch", at: "2026-12-11T09:00:00Z", current: n === 3 }));
  const reads: number[] = [];
  const read = async (n: number): Promise<string | undefined> => { reads.push(n); return texts[n]; };
  const hash = createHash("sha256").update(BEFORE).digest("hex");
  const found = await findRetained(versions, hash, read);
  assert.equal(found?.version.n, 1);
  assert.equal(found?.text, BEFORE);
  assert.deepEqual(reads, [3, 2, 1]);
  assert.equal(await findRetained(versions, hash, read, 2), undefined, "a pruned or distant version falls back to History");
  assert.equal(await findRetained(versions, "not-a-hash", read), undefined);
  assert.equal(await findRetained(versions, "f".repeat(64), read), undefined);
});

test("authors are named only from the recorded history, never inferred", () => {
  assert.equal(versionAuthor({ author: "external", author_name: "" }), "Changed outside Peers");
  assert.equal(versionAuthor({ author: "user:u1", author_name: "you" }), "You");
  assert.equal(versionAuthor({ author: "human", author_name: "Sam" }), "Sam");
  assert.equal(versionAuthor({ author: "user:u2", author_name: "Jo" }), "Jo");
  assert.equal(versionAuthor({ author: "web", author_name: "Website Relaunch" }), "Author unverified");
  assert.equal(versionAuthor({ author: "app:Demo", author_name: "the Demo app" }), "Author unverified");
  assert.equal(versionAuthor({ author: "", author_name: "" }), "Author not recorded");
  assert.equal(versionAuthor(undefined), "Author not recorded");
  assert.equal(versionTime(undefined), "Time not recorded");
  assert.equal(versionTime("nonsense"), "Time not recorded");
  assert.match(versionTime("2026-12-11T09:43:00", new Date("2026-12-11T12:00:00")), /9:43/);
  assert.match(versionTime("2026-11-23T09:43:00", new Date("2026-12-11T12:00:00")), /23/);
});

test("the comment audience says drafts are private and who reads a sent comment", () => {
  assert.equal(commentAudience(1, "Website Relaunch"), "Drafts are private to you. A sent comment goes to Website Relaunch.");
  assert.match(commentAudience(3, "Website Relaunch"), /Everyone who can open this file can read a sent comment/);
});

test("a conflict keeps both lines in full and never merges them", () => {
  const theirs = "Title\nSam proposed March 9 for mobile QA.\nEnd";
  const mine = "Title\nFinish testing on March 11. Check tablet layouts too.\nEnd";
  const [p, ...rest] = conflictPassages(mine, theirs)!;
  assert.equal(rest.length, 0);
  assert.deepEqual(p!.mine, ["Finish testing on March 11. Check tablet layouts too."]);
  assert.deepEqual(p!.theirs, ["Sam proposed March 9 for mobile QA."]);
  assert.equal(conflictPassages(theirs, theirs)!.length, 0);
});

test("a kept draft lives only in memory for this session", () => {
  keepDraft("Projects/Web/Launch plan.md", "draft text", "abc", 5);
  assert.deepEqual(keptDraft("Projects/Web/Launch plan.md"), { text: "draft text", baseHash: "abc", at: 5 });
  dropDraft("Projects/Web/Launch plan.md");
  assert.equal(keptDraft("Projects/Web/Launch plan.md"), undefined);
  const source = readFileSync(new URL("../web/lib/rooms-reading.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB/, "drafts are never written to storage");
});

test("level switches replace history only inside one project", () => {
  assert.equal(isInProjectSwitch("web", "web"), true);
  assert.equal(isInProjectSwitch("web", "tax"), false);
  assert.equal(isInProjectSwitch(undefined, "web"), false);
});

test("every Rooms reading entry point is gated and the old paths stay", () => {
  const read = (p: string): string => readFileSync(new URL(`../web/ui/${p}`, import.meta.url), "utf8");
  const levels = read("levels.ts");
  assert.match(levels, /if \(roomsEnabled\("reading"\)\) replaceLevel\(route\);\s*else go\(route\);/);
  assert.match(levels, /onclick: \(\) => go\(\{ view: "page", path: src\.path \}\)/, "opening a source still pushes");
  const menus = read("menus.ts");
  assert.match(menus, /export async function openRoomsChange\(path: string, fromHash\?: string\): Promise<void>/);
  assert.match(menus, /if \(!roomsEnabled\("reading"\)\)/);
  const page = read("page.ts");
  assert.match(page, /const rooms = roomsEnabled\("reading"\);/);
  assert.match(page, /if \(rooms\) \{\s*reviewConflict\(\);\s*return;\s*\}\s*const overwrite = await confirmDialog/, "the overwrite prompt stays off the trial");
  assert.match(page, /const canUndo = !rooms && /);
  assert.match(read("comments.ts"), /roomsEnabled\("reading"\)\s*\? h\("p", \{ class: "comment-audience" \}/);
  for (const file of ["rooms-reading.ts"]) assert.doesNotMatch(read(file), /innerHTML|insertAdjacentHTML|outerHTML/);
  const css = readFileSync(new URL("../web/styles/rooms-reading.css", import.meta.url), "utf8");
  for (const rule of css.split("}").map((r) => r.trim()).filter((r) => r && !r.startsWith("@") && !r.startsWith("/*"))) {
    const selector = rule.slice(0, rule.indexOf("{")).replace(/\/\*[\s\S]*?\*\//g, "").trim();
    if (!selector || selector.startsWith("@")) continue;
    for (const part of selector.split(",")) assert.match(part.trim(), /^:root\[data-rooms~="reading"\]/, `unscoped rule: ${part.trim()}`);
  }
});

test("an adjacent paragraph insertion needs an equivalent separator on both sides of the edit", async () => {
  const { diffLines, touches } = await import("../src/vault/diff.ts");
  const before = "Marked.\r\n\r\nOther paragraph.";
  const touched = (after: string) => touches(diffLines(before, after), [1, 1], before, after);
  assert.ok(touched("Marked.\r\n\r\nA new paragraph.\r\n\r\nOther paragraph."));
  assert.ok(!touched("Marked.\r\n\r\nA new line.\r\nOther paragraph."));
  assert.ok(!touched("Marked.\r\n\r\nChanged elsewhere."));
  assert.ok(!touched("Marked.\r\n\r\nOther paragraph.\r\n\r\nFar away."));
});
