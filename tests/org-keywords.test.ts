/** Contract #25. Org TODO keyword extraction and parseOrg consistency. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { plainText, type MdBlock } from "../src/vault/markdown.ts";
import { DEFAULT_DONE, DEFAULT_TODO, orgKeywords, orgTasks, parseOrg } from "../src/vault/org.ts";
import { pageTasks } from "../src/vault/apps.ts";

test("defaults apply when a file has no valid keyword declarations, and returned arrays are isolated", () => {
  for (const lines of [
    [],
    ["#+TITLE: Plain", "* TODO Task", "* DONE Finished"],
    ["#+TODO:", "#+SEQ_TODO:   |   ", "#+TYP_TODO: (t) | (d)"],
  ]) {
    const frozen = Object.freeze([...lines]);
    const kw = orgKeywords(frozen);
    assert.deepEqual(kw, { open: DEFAULT_TODO, done: DEFAULT_DONE });
    kw.open.push("MUTATED");
    kw.done.push("MUTATED");
    assert.equal(DEFAULT_TODO.includes("MUTATED"), false);
    assert.equal(DEFAULT_DONE.includes("MUTATED"), false);
  }
});

test("case-insensitive TODO, SEQ_TODO, TYP_TODO directives, indentation, CRLF, and exact keyword case", () => {
  const raw = [
    "  #+todo: Todo(t) Next(n!) | Done(d!)",
    "\t#+Seq_Todo:\tBUG(b@)\tKNOWNCAUSE(k@/!)\t|\tFIXED(f/!)",
    "   #+TYP_TODO:Alice|Resolved",
    "#+TODO_EXTRA: IGNORED | SKIPPED",
    "#+MY_TODO: IGNORED | SKIPPED",
    "#+TODO MISSING_COLON | SKIPPED",
    "# +TODO: COMMENTED | SKIPPED",
    ": #+TODO: FIXED_WIDTH | SKIPPED",
    "- #+TODO: LIST_ITEM | SKIPPED",
  ].join("\r\n");

  const kw = orgKeywords(raw.split("\n"));
  assert.deepEqual(kw, {
    open: ["Todo", "Next", "BUG", "KNOWNCAUSE", "Alice"],
    done: ["Done", "FIXED", "Resolved"],
  });

  const doc = parseOrg([
    raw,
    "* Todo Case-sensitive open",
    "* TODO Wrong case is plain heading",
    "* Done Case-sensitive closed",
    "* DONE Wrong case is plain heading",
    "* Alice Assigned work",
    "* Resolved Shipped fix",
  ].join("\n"));

  const headings = doc.blocks.filter((b): b is Extract<MdBlock, { t: "heading" }> => b.t === "heading");
  assert.deepEqual(
    headings.map((h) => [h.todo, h.done, plainText(h.c)]),
    [
      ["Todo", false, "Case-sensitive open"],
      [undefined, undefined, "TODO Wrong case is plain heading"],
      ["Done", true, "Case-sensitive closed"],
      [undefined, undefined, "DONE Wrong case is plain heading"],
      ["Alice", false, "Assigned work"],
      ["Resolved", true, "Shipped fix"],
    ],
  );
});

test("keys and logging suffixes are stripped while preserving special keyword tokens", () => {
  const kw = orgKeywords([
    "#+TODO: TODO(t) WAIT(w@/!) HOLD(h@) NEXT(n!) CHECK(!) REVIEW(@) PASS(@/!) FAIL(!/@) OUT(/!) IN(/@) ONE(1) PIPE(|) EMPTY() | DONE(d!) CANCELLED(c@/!) SHELVED(s) <IMG/ONERROR=1> IN-PROGRESS(p)",
  ]);
  assert.deepEqual(kw, {
    open: ["TODO", "WAIT", "HOLD", "NEXT", "CHECK", "REVIEW", "PASS", "FAIL", "OUT", "IN", "ONE", "PIPE", "EMPTY"],
    done: ["DONE", "CANCELLED", "SHELVED", "<IMG/ONERROR=1>", "IN-PROGRESS"],
  });
});

test("omitted pipe marks only the last keyword as closed; explicit pipe edges work cleanly", () => {
  assert.deepEqual(orgKeywords(["#+TODO: TODO WAIT DONE"]), {
    open: ["TODO", "WAIT"],
    done: ["DONE"],
  });
  assert.deepEqual(orgKeywords(["#+TODO: OPEN(o) CLOSED(c!)"]), {
    open: ["OPEN"],
    done: ["CLOSED"],
  });
  assert.deepEqual(orgKeywords(["#+TODO: FINISHED(f!)"]), {
    open: [],
    done: ["FINISHED"],
  });
  assert.deepEqual(orgKeywords(["#+TODO: OPEN NEXT |"]), {
    open: ["OPEN", "NEXT"],
    done: [],
  });
  assert.deepEqual(orgKeywords(["#+TODO: | DONE ARCHIVED"]), {
    open: [],
    done: ["DONE", "ARCHIVED"],
  });
  assert.deepEqual(orgKeywords(["#+TODO: A | B | C"]), {
    open: ["A"],
    done: ["B", "C"],
  });
  assert.deepEqual(
    orgKeywords([
      "#+TODO: DRAFT REVIEW |",
      "#+SEQ_TODO: | PUBLISHED DROPPED",
    ]),
    {
      open: ["DRAFT", "REVIEW"],
      done: ["PUBLISHED", "DROPPED"],
    },
  );
});

test("declarations override defaults, including DONE as an open keyword, and keep open/done disjoint", () => {
  const source = [
    "#+TODO: TODO DONE | ARCHIVED",
    "* TODO Draft spec",
    "* DONE Ready to archive",
    "* ARCHIVED Old spec",
    "* NEXT Not a declared keyword",
    "* CANCELLED Not a declared keyword",
  ].join("\n");

  assert.deepEqual(orgKeywords(source.split("\n")), {
    open: ["TODO", "DONE"],
    done: ["ARCHIVED"],
  });
  assert.deepEqual(
    orgTasks(source).map((t) => [t.line, t.todo, t.done, t.title]),
    [
      [2, "TODO", false, "Draft spec"],
      [3, "DONE", false, "Ready to archive"],
      [4, "ARCHIVED", true, "Old spec"],
    ],
  );

  // Deduplication across sequences and done precedence when a keyword appears on both sides.
  const conflict = orgKeywords([
    "#+TODO: TODO REVIEW TODO | DONE",
    "#+SEQ_TODO: DRAFT | REVIEW DONE ARCHIVED",
  ]);
  assert.deepEqual(conflict, {
    open: ["TODO", "DRAFT"],
    done: ["DONE", "REVIEW", "ARCHIVED"],
  });
  const conflictDoc = parseOrg([
    "#+TODO: TODO REVIEW | DONE",
    "#+SEQ_TODO: DRAFT | REVIEW",
    "* REVIEW Check state",
  ].join("\n"));
  const h = conflictDoc.blocks[0] as Extract<MdBlock, { t: "heading" }>;
  assert.deepEqual([h.todo, h.done], ["REVIEW", true]);
});

test("late declarations outside blocks apply globally without leaking into paragraph text", () => {
  const source = [
    "#+TITLE: Sprint",
    "",
    "* OPEN Build parser",
    "Paragraph line before late directive.",
    "  #+seq_todo: OPEN(o) BLOCKED(b@) | SHIPPED(s!)",
    "Paragraph line after late directive.",
    "* BLOCKED Wait on review",
    "* SHIPPED Initial draft",
    "* TODO Default keyword is overridden",
  ].join("\n");

  assert.deepEqual(orgKeywords(source.split("\n")), {
    open: ["OPEN", "BLOCKED"],
    done: ["SHIPPED"],
  });

  const doc = parseOrg(source);
  assert.equal(doc.title, "Sprint");
  assert.deepEqual(
    orgTasks(source).map((t) => [t.line, t.todo, t.done, t.title]),
    [
      [3, "OPEN", false, "Build parser"],
      [7, "BLOCKED", false, "Wait on review"],
      [8, "SHIPPED", true, "Initial draft"],
    ],
  );
  const paras = doc.blocks.filter((b): b is Extract<MdBlock, { t: "para" }> => b.t === "para");
  assert.deepEqual(
    paras.map((p) => [p.line, plainText(p.c)]),
    [
      [[4, 4], "Paragraph line before late directive."],
      [[6, 6], "Paragraph line after late directive."],
    ],
  );
});

test("declarations inside blocks, quotes, drawers, dynamic blocks, and comments never become global", () => {
  const onlyIgnored = [
    "# #+TODO: FAKE_COMMENT | BOGUS",
    "  # #+SEQ_TODO: FAKE_INDENTED_COMMENT | BOGUS",
    ":PROPERTIES:",
    ":ID: file-1",
    ":NOTE: #+TODO: FAKE_PROP | BOGUS",
    ":END:",
    "",
    "* TODO Real task",
    ":PROPERTIES:",
    ":TID: T1",
    "#+TODO: FAKE_HEADING_PROP | BOGUS",
    ":END:",
    ":LOGBOOK:",
    "- Note taken [2026-12-01 Tue 10:00] \\\\",
    "  #+TODO: FAKE_LOGBOOK | BOGUS",
    ":END:",
    "  :NOTES:",
    "  #+TYP_TODO: FAKE_NOTES | BOGUS",
    "  :END:",
    "",
    "#+BEGIN_SRC org",
    ",#+END_SRC",
    "#+END_EXAMPLE",
    "#+TODO: FAKE_SRC | BOGUS",
    "#+END_SRC",
    "",
    "  #+begin_example",
    "  #+SEQ_TODO: FAKE_EXAMPLE | BOGUS",
    "  #+END_EXAMPLE",
    "",
    "#+BEGIN_QUOTE",
    "#+TODO: FAKE_QUOTE | BOGUS",
    "* DONE Quoted task",
    "#+END_QUOTE",
    "",
    "#+BEGIN_VERSE",
    "#+TODO: FAKE_VERSE | BOGUS",
    "#+END_VERSE",
    "",
    "#+BEGIN_CENTER",
    "#+TODO: FAKE_CENTER | BOGUS",
    "#+END_CENTER",
    "",
    "#+BEGIN_COMMENT",
    "#+TODO: FAKE_COMMENT_BLOCK | BOGUS",
    "#+END_COMMENT",
    "",
    "#+BEGIN_EXPORT org",
    "#+TODO: FAKE_EXPORT | BOGUS",
    "#+END_EXPORT",
    "",
    "#+BEGIN_CUSTOM-BOX",
    "#+TODO: FAKE_CUSTOM | BOGUS",
    "#+END_CUSTOM-BOX",
    "",
    "#+BEGIN: clocktable :maxlevel 2",
    "#+TODO: FAKE_DYNAMIC | BOGUS",
    "#+END:",
    "",
    ": #+TODO: FAKE_FIXED | BOGUS",
    "",
    "#+BEGIN_SRC org",
    "#+TODO: FAKE_UNCLOSED_SRC | BOGUS",
  ].join("\n");

  assert.deepEqual(orgKeywords(onlyIgnored.split("\n")), {
    open: DEFAULT_TODO,
    done: DEFAULT_DONE,
  });

  const doc = parseOrg(onlyIgnored);
  const topHeading = doc.blocks.find((b): b is Extract<MdBlock, { t: "heading" }> => b.t === "heading");
  assert.ok(topHeading);
  assert.deepEqual([topHeading.todo, topHeading.done, topHeading.line], ["TODO", false, [8, 8]]);

  // A real late declaration after closed blocks/drawers (even when code blocks contain unclosed drawers/quotes) IS recognized.
  const withLateReal = [
    "#+BEGIN_SRC org",
    ":PROPERTIES:",
    ":ID: example",
    "#+BEGIN_QUOTE",
    "#+TODO: FAKE_IN_SRC | BOGUS",
    "#+END_SRC",
    "#+BEGIN_QUOTE",
    "#+BEGIN_SRC org",
    "#+TODO: FAKE_IN_QUOTE | BOGUS",
    "#+END_SRC",
    "#+END_QUOTE",
    "* OPEN Active item",
    "#+TODO: OPEN | CLOSED",
  ].join("\n");

  assert.deepEqual(orgKeywords(withLateReal.split("\n")), {
    open: ["OPEN"],
    done: ["CLOSED"],
  });
  assert.deepEqual(
    orgTasks(withLateReal).map((t) => [t.line, t.todo, t.done, t.title]),
    [[12, "OPEN", false, "Active item"]],
  );
});

test("file-level :PROPERTIES: drawer preserves drawer block, line numbers, title, tags, and custom keywords", () => {
  const source = [
    "# -*- mode: org -*-",
    ":PROPERTIES:",
    ":ID: 550e8400-e29b-41d4-a716-446655440000",
    ":ROAM_ALIASES: \"Kitchen\"",
    ":END:",
    "",
    "  #+TITLE: Kitchen Renovation",
    "  #+FILETAGS: :project:home:",
    "  #+AUTHOR: Ada",
    "  #+TODO: OPEN(o) WAITING(w@/!) | SHIPPED(s!)",
    "",
    "* OPEN Confirm cabinet finish",
    "SCHEDULED: <2026-12-10 Thu>",
    ":PROPERTIES:",
    ":TID: K01",
    ":END:",
    "* SHIPPED Measure room",
    "* TODO Plain heading after override",
  ].join("\n");

  const doc = parseOrg(source);
  assert.equal(doc.title, "Kitchen Renovation");
  assert.deepEqual(doc.tags, ["project", "home"]);
  assert.deepEqual(
    doc.blocks.map((b) => [b.t, ...b.line]),
    [
      ["drawer", 2, 5],
      ["frontmatter", 7, 11],
      ["heading", 12, 12],
      ["planning", 13, 13],
      ["drawer", 14, 16],
      ["heading", 17, 17],
      ["heading", 18, 18],
    ],
  );
  const fileDrawer = doc.blocks[0] as Extract<MdBlock, { t: "drawer" }>;
  assert.equal(fileDrawer.name, "PROPERTIES");
  assert.deepEqual(fileDrawer.props, [
    ["ID", "550e8400-e29b-41d4-a716-446655440000"],
    ["ROAM_ALIASES", '"Kitchen"'],
  ]);
  const fm = doc.blocks[1] as Extract<MdBlock, { t: "frontmatter" }>;
  assert.deepEqual(fm.props, [
    ["tags", "project, home"],
    ["author", "Ada"],
  ]);
  assert.deepEqual(
    orgTasks(source).map((t) => [t.line, t.todo, t.done, t.title]),
    [
      [12, "OPEN", false, "Confirm cabinet finish"],
      [17, "SHIPPED", true, "Measure room"],
    ],
  );
});

test("improper or non-properties leading drawers do not promote later directives to file metadata", () => {
  // Unclosed :PROPERTIES: before #+TITLE:
  const unclosed = [
    ":PROPERTIES:",
    ":ID: broken-1",
    "#+TITLE: Not a header",
    "#+FILETAGS: :ignored:",
    "#+TODO: OPEN | CLOSED",
    "* OPEN Task",
  ].join("\n");
  const docUnclosed = parseOrg(unclosed);
  assert.equal(docUnclosed.title, undefined);
  assert.equal(docUnclosed.tags, undefined);
  assert.deepEqual(
    docUnclosed.blocks.map((b) => [b.t, ...b.line]),
    [
      ["drawer", 1, 2],
      ["heading", 6, 6],
    ],
  );
  assert.deepEqual(orgTasks(unclosed).map((t) => [t.todo, t.done]), [["OPEN", false]]);

  // Non-PROPERTIES drawer before #+TITLE:
  const notesDrawer = [
    ":NOTES:",
    "Some note",
    ":END:",
    "#+TITLE: After notes",
    "* TODO Task",
  ].join("\n");
  const docNotes = parseOrg(notesDrawer);
  assert.equal(docNotes.title, undefined);
  assert.deepEqual(docNotes.blocks.map((b) => [b.t, ...b.line]), [["drawer", 1, 3], ["heading", 5, 5]]);

  // Broken :PROPERTIES: with prose before a later :LOGBOOK: :END:
  const proseBeforeEnd = [
    ":PROPERTIES:",
    ":ID: 1",
    "Body text without terminator",
    ":LOGBOOK:",
    "- entry",
    ":END:",
    "#+TITLE: Should not promote",
  ].join("\n");
  assert.equal(parseOrg(proseBeforeEnd).title, undefined);
});

test("preserves orgDepth and checkbox closed_heading context with late custom keywords", () => {
  const source = [
    "****** SHELVED Deep closed plan",
    "******* Notes",
    "- [ ] Still under shelved",
    "******* ACTIVE Reopened deep branch",
    "******** Follow-up",
    "- [ ] Active item",
    "#+TODO: ACTIVE | SHELVED",
  ].join("\n");

  const doc = parseOrg(source);
  const headings = doc.blocks.filter((b): b is Extract<MdBlock, { t: "heading" }> => b.t === "heading");
  assert.deepEqual(
    headings.map((h) => [h.level, h.orgDepth, h.todo, h.done, h.line]),
    [
      [6, undefined, "SHELVED", true, [1, 1]],
      [6, 7, undefined, undefined, [2, 2]],
      [6, 7, "ACTIVE", false, [4, 4]],
      [6, 8, undefined, undefined, [5, 5]],
    ],
  );
  const boxes = pageTasks("Deep.org", doc.blocks).filter((t) => !t.todo);
  assert.deepEqual(
    boxes.map((b) => [b.line, b.title, b.closed_heading]),
    [
      [3, "Still under shelved", "SHELVED"],
      [6, "Active item", undefined],
    ],
  );
});

test("bounded and linear on adversarial unclosed drawers, dynamic blocks, parens, and nested quotes", () => {
  const N = 15_000;
  const unclosedDrawers = [
    ...Array.from({ length: N }, () => ":UNCLOSED:"),
    "#+TODO: FAST | DONE",
  ];
  const unclosedDyn = [
    ...Array.from({ length: N }, () => "#+BEGIN: unclosed"),
    "#+TODO: FAST | DONE",
  ];
  const manyParens = [`#+TODO: ${"(".repeat(20_000)}|DONE`];
  const manyKeywords = [
    ...Array.from({ length: 1_000 }, (_, i) => `#+TODO: OPEN_${i} | DONE_${i}`),
    ...Array.from({ length: 2_000 }, (_, i) => `* OPEN_${i % 1_000} Task ${i}`),
  ];
  const deepQuotes = [
    ...Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? "#+BEGIN_QUOTE" : "#+BEGIN_VERSE")),
    "#+TODO: FAKE | BOGUS",
    "* TODO Nested",
    ...Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? "#+END_VERSE" : "#+END_QUOTE")),
  ];

  const t0 = performance.now();
  assert.deepEqual(orgKeywords(unclosedDrawers), { open: ["FAST"], done: ["DONE"] });
  assert.equal(parseOrg(unclosedDrawers.join("\n")).blocks.length, N);
  assert.deepEqual(orgKeywords(unclosedDyn), { open: ["FAST"], done: ["DONE"] });
  assert.deepEqual(orgKeywords(manyParens), { open: ["(".repeat(20_000)], done: ["DONE"] });
  const kwMany = orgKeywords(manyKeywords);
  assert.equal(kwMany.open.length, 1_000);
  assert.equal(kwMany.done.length, 1_000);
  assert.equal(parseOrg(manyKeywords.join("\n")).blocks.length, 2_000);
  assert.deepEqual(orgKeywords(deepQuotes), { open: DEFAULT_TODO, done: DEFAULT_DONE });
  const deepDoc = parseOrg(deepQuotes.join("\n"));
  assert.equal(deepDoc.blocks[0]?.t, "quote");
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 3_000, `expected linear execution well under 3s, got ${elapsed.toFixed(1)}ms`);
});
