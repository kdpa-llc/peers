import assert from "node:assert/strict";
import { test } from "node:test";
import { pageTasks } from "../src/vault/apps.ts";
import { parseMarkdown } from "../src/vault/markdown.ts";
import { parseOrg } from "../src/vault/org.ts";
import { applyTaskAction } from "../src/vault/task-actions.ts";
import { BASE_FILES, makeVault } from "./helpers.ts";

const file = "Projects/Alpha/Review.org";
const parse = (source: string) => pageTasks(file, parseOrg(source).blocks);

test("#23: closest task state crosses plain subheadings, with no implied completion", () => {
  const rows = parse([
    "#+TODO: IDEA ACTIVE | DROPPED(d) FINISHED",
    "* DROPPED Old plan",
    "DEADLINE: <2026-11-01 Sun>",
    "- [ ] Old box",
    "  - [ ] Nested box",
    "  - [X] Nested check",
    "** Notes",
    "- [ ] Old notes",
    "** ACTIVE Restart",
    "- [ ] Resumed",
    "*** FINISHED Separate review",
    "- [ ] Follow-up",
    "*** Current work",
    "- [ ] More work",
    "** Backlog",
    "- [ ] Backlog box",
    "* Other",
    "- [ ] Independent",
  ].join("\n"));
  for (const row of rows) {
    if (row.todo) assert.ok(!("closed_heading" in row));
    else assert.ok(!row.deadline && !row.scheduled && !row.level);
  }
  assert.deepEqual(rows.filter(t => !t.todo).map(t => [t.title, t.done, t.closed_heading]), [
    ["Old box", false, "DROPPED"],
    ["Nested box", false, "DROPPED"],
    ["Nested check", true, "DROPPED"],
    ["Old notes", false, "DROPPED"],
    ["Resumed", false, undefined],
    ["Follow-up", false, "FINISHED"],
    ["More work", false, undefined],
    ["Backlog box", false, "DROPPED"],
    ["Independent", false, undefined],
  ]);
});

test("#23: hierarchy beyond h6, quoted sections and lookalikes", () => {
  const rows = parse([
    "****** CANCELLED Plan",
    "******* Notes",
    "- [ ] Old notes",
    "******* TODO Reopened",
    "******** Follow-up",
    "- [ ] Active work",
    "******* Other",
    "#+begin_quote",
    "* DONE Inside quote",
    "- [ ] Quoted",
    "#+end_quote",
    "- [ ] Outside",
    "****** DONEish",
    "- [ ] No keyword",
  ].join("\n"));
  assert.deepEqual(rows.filter(t => !t.todo).map(t => [t.title, t.closed_heading, t.section]), [
    ["Old notes", "CANCELLED", "Notes"],
    ["Active work", undefined, "Follow-up"],
    ["Quoted", "DONE", "Inside quote"],
    ["Outside", "CANCELLED", "Other"],
    ["No keyword", undefined, "DONEish"],
  ]);
  const md = pageTasks("Review.md", parseMarkdown("# CANCELLED Plans\n\n- [ ] Active").blocks);
  assert.equal(md[0]?.closed_heading, undefined);
});

test("#23: a close changes the checkbox hint only, and an explicit check targets only its own line", async () => {
  const source = "* CANCELLED First\r\n- [ ] Same\r\n* TODO Second\r\n- [ ] Same\r\n";
  const fx = await makeVault({ files: { ...BASE_FILES, [file]: source } });
  try {
    const result = fx.app.tasks();
    assert.equal(result.truncated, false);
    const boxes = result.tasks.filter(t => t.path === file && !t.todo).sort((a, b) => a.line - b.line);
    assert.deepEqual(boxes.map(t => [t.line, t.title, t.done, t.closed_heading]), [
      [2, "Same", false, "CANCELLED"], [4, "Same", false, undefined],
    ]);
    const closed = source.replace("* TODO Second", "* DONE Second");
    assert.deepEqual(parse(closed).filter(t => !t.todo).map(t => [t.done, t.closed_heading]),
      [[false, "CANCELLED"], [false, "DONE"]]);
    const resultBox = applyTaskAction(source, file, { action: "done", line: 2, title: "Same" },
      { now: new Date("2026-11-01T12:00:00Z"), tz: "UTC" });
    assert.equal(resultBox.ok, true);
    if (resultBox.ok) assert.equal(resultBox.text, source.replace("[ ]", "[X]"));
  } finally {
    await fx.close();
  }
});
