/** Owner edits to an agent's shared memory (#38). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendedMemory, includeMemoryLines } from "../web/lib/memory.ts";

test("#38: only whole new lines can be brought into a memory draft", () => {
  assert.equal(appendedMemory("", "# Memory\n- Fact\n"), "- Fact\n");
  assert.equal(appendedMemory("One", "One\nTwo\nThree"), "Two\nThree");
  assert.equal(appendedMemory("One\r\n", "One\r\nTwo\r\n"), "Two\n");
  assert.equal(appendedMemory("One", "One more\nTwo"), undefined);
  assert.equal(appendedMemory("Old\n", "New\nTwo\n"), undefined);
  assert.equal(appendedMemory("Old\n", ""), undefined);
  assert.equal(appendedMemory("One\n", "One\n \n"), undefined);
  assert.equal(appendedMemory("", "Different header\n"), undefined);
});

test("#38: including lines preserves edits and does not double a hand-copied addition", () => {
  assert.equal(includeMemoryLines("My edits", "- New\n", "Notes"), "My edits\n- New\n");
  assert.equal(includeMemoryLines("My edits\n", "- New\n", "Notes"), "My edits\n- New\n");
  assert.equal(includeMemoryLines("", "- New\n", "Notes"), "- New\n");
  assert.equal(includeMemoryLines("Notes\n- New\nMore", "- New\n", "Notes"), "Notes\n- New\nMore");
  assert.equal(includeMemoryLines("Not New", "New", "Notes"), "Not New\nNew");
});

test("#38: the same fact under a different heading is still a new line", () => {
  const original = "## Alpha\n- Mondays\n## Beta\n";
  const draft = "## Alpha\n- Mondays\n- Fridays\n## Beta\n";
  const lines = appendedMemory(original, original + "- Mondays\n")!;
  assert.equal(includeMemoryLines(draft, lines, original), draft + lines);
  assert.equal(includeMemoryLines(draft + lines, lines, original), draft + lines);
  const moved = "## Alpha\n- Fridays\n## Beta\n- Mondays\n";
  assert.equal(includeMemoryLines(moved, lines, original), moved,
    "a hand-copy under Beta is still new if the matching Alpha line was edited");
  assert.equal(includeMemoryLines(draft, lines, original.replaceAll("\n", "\r\n")), draft + lines);
});
