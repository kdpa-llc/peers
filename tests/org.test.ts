/** Org pages (Emacs vaults): parsing, links, tasks, and notes anchored in Org source. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { plainText, type MdBlock } from "../src/vault/markdown.ts";
import { orgLinkTarget, orgTasks, parseOrg, parseOrgInline } from "../src/vault/org.ts";
import { locate } from "../src/vault/annotations.ts";
import { pageTasks } from "../src/vault/apps.ts";
import { applyTaskAction } from "../src/vault/task-actions.ts";
import { citesOf, wikiResolver } from "../src/vault/citations.ts";
import { extractPageHeading } from "../src/vault/search.ts";
import { displayName } from "../src/vault/bots.ts";
import { makeVault } from "./helpers.ts";

const PROJECT = `#+TITLE: Kitchen Renovation
#+FILETAGS: :project:home:
#+TODO: TODO NEXT WAITING | DONE CANCELLED

* NEXT [#A] Confirm the cabinet order :vendor:
SCHEDULED: <2026-11-09 Mon> DEADLINE: <2026-11-13 Fri>
:PROPERTIES:
:TID: T171
:CREATED: [2026-09-16]
:END:
Call the supplier about the *walnut* finish; see [[file:../resources/suppliers.org][supplier list]].

** WAITING Quote from the electrician
** DONE Measure the wall

* Budget
| Item     | Cost  |
|----------+-------|
| Cabinets | 9,000 |
| Oven     | 2,400 |

- [X] Pick the tiles
- [ ] Book the plumber
- Lead time :: six weeks

#+BEGIN_SRC python
print("hi")
#+END_SRC

: fixed width line
# a comment
-----
Plain text with /emphasis/, =verbatim=, ~code~ and +old+ words, https://example.com/x.
`;

const kinds = (blocks: MdBlock[]): string[] => blocks.map((b) => b.t);

test("an Org page parses into the same blocks as Markdown, with its title, tags and tasks", () => {
  const doc = parseOrg(PROJECT);
  assert.equal(doc.title, "Kitchen Renovation");
  assert.deepEqual(doc.tags, ["project", "home"]);
  assert.deepEqual(kinds(doc.blocks), [
    "frontmatter", "heading", "planning", "drawer", "para", "heading", "heading", "heading", "table", "list", "code", "code", "hr", "para",
  ]);
  const h = doc.blocks[1] as Extract<MdBlock, { t: "heading" }>;
  assert.deepEqual([h.level, h.todo, h.done, h.priority, h.tags, plainText(h.c)], [1, "NEXT", false, "A", ["vendor"], "Confirm the cabinet order"]);
  assert.deepEqual(h.line, [5, 5]);
  const planning = doc.blocks[2] as Extract<MdBlock, { t: "planning" }>;
  assert.deepEqual(planning.items, [{ kind: "SCHEDULED", date: "2026-11-09 Mon" }, { kind: "DEADLINE", date: "2026-11-13 Fri" }]);
  const drawer = doc.blocks[3] as Extract<MdBlock, { t: "drawer" }>;
  assert.deepEqual([drawer.name, drawer.props[0], drawer.line], ["PROPERTIES", ["TID", "T171"], [7, 10]]);
  const table = doc.blocks[8] as Extract<MdBlock, { t: "table" }>;
  assert.equal(plainText(table.head[1]!), "Cost");
  assert.equal(table.rows.length, 2);
  const list = doc.blocks[9] as Extract<MdBlock, { t: "list" }>;
  assert.deepEqual(list.items.map((i) => i.task), [true, false, null]);
  assert.equal(plainText((list.items[2]!.c[0] as Extract<MdBlock, { t: "para" }>).c), "Lead time — six weeks");
  assert.equal((doc.blocks[10] as Extract<MdBlock, { t: "code" }>).lang, "python");
  assert.deepEqual(orgTasks(PROJECT).map((t) => [t.todo, t.done]), [["NEXT", false], ["WAITING", false], ["DONE", true]]);
});

test("Org inline markup and links", () => {
  const nodes = parseOrgInline("A *bold* /em/ =v= ~c~ +del+ [[file:../a b.org][the plan]] [[https://x.dev][site]] [[id:123][x]] [[file:pic.png]]");
  assert.deepEqual(nodes.filter((n) => n.t !== "text").map((n) => n.t), ["strong", "em", "code", "code", "del", "link", "link", "img"]);
  const link = nodes.find((n) => n.t === "link") as { href: string; kind: string };
  assert.deepEqual([link.href, link.kind], ["../a b.org", "vault"]);
  assert.ok(nodes.some((n) => n.t === "text" && n.v.includes("x")), "id: links show their label, not a link");
  assert.equal(orgLinkTarget("javascript:alert(1)"), undefined, "unknown schemes are never followed");
  assert.equal(orgLinkTarget("file:/etc/passwd"), undefined, "absolute file links are not vault links");
  assert.deepEqual(
    orgLinkTarget("file:../notes/guide.org::*System Design"),
    { href: "../notes/guide.org", kind: "vault", heading: "System Design" },
    "file::*Heading preserves the target heading",
  );
  const cross = parseOrgInline("See [[file:other.org::*Next steps][next]]")[1] as { t: string; href: string; heading?: string };
  assert.deepEqual([cross.t, cross.href, cross.heading], ["link", "other.org", "Next steps"]);
  assert.deepEqual(parseOrgInline("2026/11/09 and a/b paths"), [{ t: "text", v: "2026/11/09 and a/b paths" }], "slashes in text are not emphasis");
});

test("Org table row lines skip header and internal rules", () => {
  const [headed, unheaded] = parseOrg("| Head |\n|------+\n| One |\n|------+\n| Two |\n\n| First |\n| Second |").blocks;
  assert.equal(headed?.t, "table");
  assert.equal(unheaded?.t, "table");
  assert.deepEqual([headed.headLine, headed.rowLines], [1, [3, 5]]);
  assert.deepEqual([unheaded.headLine, unheaded.rowLines], [undefined, [7, 8]]);
});

test("an Org table beginning with two rules has no header and keeps both rows", () => {
  const [table] = parseOrg("|------+\n|------+\n| First |\n| Second |").blocks;
  assert.equal(table?.t, "table");
  assert.deepEqual(table.head, []);
  assert.equal(table.headLine, undefined);
  assert.deepEqual(table.rows.map((row) => row.map(plainText)), [["First"], ["Second"]]);
  assert.deepEqual(table.rowLines, [3, 4]);
});

test("a quote from a rendered Org page anchors to its source lines", () => {
  assert.deepEqual(locate(PROJECT, { exact: "Call the supplier about the walnut finish; see supplier list." }, "org"), [11, 11]);
  assert.deepEqual(locate(PROJECT, { exact: "Book the plumber" }, "org"), [23, 23]);
  assert.deepEqual(locate(PROJECT, { exact: "Confirm the cabinet order" }, "org"), [5, 5]);
  assert.deepEqual(locate(PROJECT, { exact: "Plain text with emphasis, verbatim, code and old words" }, "org"), [33, 33]);
});

test("notes on an Org page are sent with their Org lines and applied", async () => {
  const fx = await makeVault({ files: { "Projects/Kitchen/Plan.org": PROJECT } });
  try {
    const page = fx.app.readFile("Projects/Kitchen/Plan.org") as { kind: string; hash: string };
    assert.equal(page.kind, "page");
    fx.app.notes.upsert({ client_key: "note-org-0001", path: "Projects/Kitchen/Plan.org", tool: "select", doc_blob: page.hash,
      anchor: { quote: { exact: "Book the plumber" } }, instruction: "make this bold" });
    const r = await fx.app.notes.send({ path: "Projects/Kitchen/Plan.org", keys: ["note-org-0001"], idempotency_key: "org-1" },
      (bot, text, title) => fx.app.conversations.start(bot, text, { origin: "notes", title }));
    assert.deepEqual(r.sent[0]!.anchor?.lines, [23, 23]);
    await fx.settle();
    assert.match(readFileSync(join(fx.root, "Projects/Kitchen/Plan.org"), "utf8").split("\n")[22]!, /^- \[ \] \*Book the plumber\*$/, "bold the Org way");
    assert.equal(fx.app.notes.byKey("note-org-0001")?.status, "applied");
    // Search finds text in Org pages too.
    writeFileSync(join(fx.root, "Projects/Kitchen/Notes.org"), "* Grout colour\nWarm grey.\n");
    fx.app.scan();
    assert.ok(fx.app.search("warm grey").some((x) => x.path === "Projects/Kitchen/Notes.org"));
  } finally {
    await fx.close();
  }
});

test("Org habits, non-English weekdays, ARCHIVE/COMMENT subtrees, tables, drawers, comments, links, and Org-roam headers", async () => {
  // 1. Org-habit range repeaters advance instead of closing as DONE.
  const habit = "* TODO Exercise\nSCHEDULED: <2026-11-09 Mon .+1d/3d>\n";
  const habitTasks = pageTasks("Habits.org", parseOrg(habit).blocks);
  assert.equal(habitTasks[0]?.repeater, ".+1d/3d");
  const habitDone = applyTaskAction(habit, "Habits.org", { action: "done", line: 1, title: "Exercise" }, {
    now: new Date("2026-11-09T10:00:00Z"), tz: "UTC",
  });
  assert.ok(habitDone.ok && habitDone.repeated);
  assert.match(habitDone.text, /^\* TODO Exercise\nSCHEDULED: <2026-11-10 Tue \.\+1d\/3d>\n$/);

  // 2. Non-English & dotted weekday names do not get corrupted when updating timestamps.
  const jp = "* TODO Call\nSCHEDULED: <2026-11-09 月 10:00 +1w>\n";
  const jpDone = applyTaskAction(jp, "Plan.org", { action: "done", line: 1, title: "Call" }, {
    now: new Date("2026-11-09T10:00:00Z"), tz: "UTC",
  });
  assert.ok(jpDone.ok && jpDone.repeated);
  assert.match(jpDone.text, /SCHEDULED: <2026-11-16 Mon 10:00 \+1w>/);
  const es = "* TODO Review\nSCHEDULED: <2026-11-09 lun. 10:00>\n";
  const esMoved = applyTaskAction(es, "Plan.org", { action: "postpone", line: 1, title: "Review", date: "2026-11-12" });
  assert.ok(esMoved.ok);
  assert.match(esMoved.text, /SCHEDULED: <2026-11-12 Thu 10:00>/);

  // 3. :ARCHIVE: and COMMENT subtrees are excluded from active pageTasks.
  const archivedDoc = [
    "* Active",
    "** TODO Keep me",
    "* Old :ARCHIVE:",
    "** TODO Archived task",
    "- [ ] Archived box",
    "* COMMENT Draft ideas",
    "** TODO Secret draft",
    "- [ ] Draft box",
    "* Next active",
    "** TODO Also keep",
  ].join("\n");
  assert.deepEqual(pageTasks("Work.org", parseOrg(archivedDoc).blocks).map((t) => t.title), ["Keep me", "Also keep"]);

  // 4. #+BEGIN_COMMENT is hidden; unclosed :note: does not swallow a later :LOGBOOK: drawer.
  const commentAndDrawer = [
    "* Section",
    "#+BEGIN_COMMENT",
    "Hidden note",
    "#+END_COMMENT",
    ":note:",
    "Important text",
    ":LOGBOOK:",
    "- Logged entry",
    ":END:",
  ].join("\n");
  const cdDoc = parseOrg(commentAndDrawer);
  assert.equal(cdDoc.blocks.some((b) => b.t === "code"), false);
  assert.ok(cdDoc.blocks.some((b) => b.t === "para" && plainText(b.c).includes("Important text")));
  const logbook = cdDoc.blocks.find((b) => b.t === "drawer");
  assert.equal(logbook?.t === "drawer" ? logbook.name : null, "LOGBOOK");

  // 5. Org tables keep +/- data rows and pipes inside =code=.
  const tblSrc = "| Opt | Score | Expr |\n|-----+-------+------|\n| +   | -     | =a|b= |\n| -   | -     | ~c|d~ |\n";
  const [tbl] = parseOrg(tblSrc).blocks;
  assert.equal(tbl?.t, "table");
  assert.equal(tbl.rows.length, 2);
  assert.deepEqual(tbl.rows[0]!.map(plainText), ["+", "-", "a|b"]);
  assert.deepEqual(tbl.rows[1]!.map(plainText), ["-", "-", "c|d"]);

  // 6. Org links: relative ::*Heading, empty file:, escaped/nested brackets, angle URLs, balanced parens, italic around link, bare target + citations.
  assert.deepEqual(orgLinkTarget("./foo.org::*Phase 1 - Overview"), { href: "./foo.org", kind: "vault", heading: "Phase 1 - Overview" });
  assert.deepEqual(orgLinkTarget("notes/foo.org::*Sec"), { href: "notes/foo.org", kind: "vault", heading: "Sec" });
  assert.equal(orgLinkTarget("file:"), undefined);
  assert.deepEqual(orgLinkTarget("Other Note"), { href: "#other-note", kind: "anchor", target: "Other Note" });

  const nested = parseOrgInline("Read [[https://example.com][RFC [2026]]] and [[file:my \\[draft\\].org][See \\[1\\]]]");
  const nestedLinks = nested.filter((n): n is Extract<typeof n, { t: "link" }> => n.t === "link");
  assert.equal(nestedLinks.length, 2);
  assert.equal(plainText(nestedLinks[0]!.c), "RFC [2026]");
  assert.equal(nestedLinks[1]!.href, "my [draft].org");
  assert.equal(plainText(nestedLinks[1]!.c), "See [1]");

  const urls = parseOrgInline("See <https://example.com/a> and HTTPS://EXAMPLE.COM/b and https://en.wikipedia.org/wiki/Org-mode_(Emacs) now");
  const urlLinks = urls.filter((n): n is Extract<typeof n, { t: "link" }> => n.t === "link");
  assert.deepEqual(urlLinks.map((l) => l.href), [
    "https://example.com/a",
    "HTTPS://EXAMPLE.COM/b",
    "https://en.wikipedia.org/wiki/Org-mode_(Emacs)",
  ]);

  const emLink = parseOrgInline("/see [[https://example.com/][site]]/");
  assert.equal(emLink.length, 1);
  assert.equal(emLink[0]!.t, "em");
  assert.equal(emLink[0]!.c.some((n) => n.t === "link" && n.href === "https://example.com/"), true);

  // Bare Org links contribute citations & dots in .org filenames resolve via WikiIndex.
  const files = ["Projects/A.org", "Projects/Dr. Smith.org", "Projects/v2.0 Plan.org", "Resources/Reading Notes.org"];
  const res = wikiResolver(files, "Projects/A.org");
  assert.equal(res("Dr. Smith"), "Projects/Dr. Smith.org");
  assert.equal(res("v2.0 Plan"), "Projects/v2.0 Plan.org");
  const cites = citesOf("Projects/A.org", "See [[Reading Notes][my notes]] and [[Dr. Smith]].\n", res);
  assert.deepEqual(cites.map((c) => c.target), ["Resources/Reading Notes.org", "Projects/Dr. Smith.org"]);

  // 7. Org-roam leading :PROPERTIES: drawer preserves #+TITLE: in search heading extraction.
  const roam = ":PROPERTIES:\n:ID: abc-123\n:END:\n#+TITLE: My Roam Note\n\n* First Section\nBody text.\n";
  const heading = extractPageHeading("Notes/roam.org", roam);
  assert.equal(heading.heading, "My Roam Note");
  assert.equal(heading.titleLineIndex, 3);
  assert.equal(heading.bodyStartIndex, 5);

  // 8. Multiple #+FILETAGS: lines accumulate and Unicode heading tags parse.
  const multiTags = parseOrg("#+FILETAGS: :work:\n#+FILETAGS: :été:home:\n* Plan :büro:\n");
  assert.deepEqual(multiTags.tags, ["work", "été", "home"]);
  const hBlock = multiTags.blocks.find((b) => b.t === "heading");
  assert.deepEqual(hBlock?.t === "heading" ? hBlock.tags : [], ["büro"]);

  // 9. displayName() does not treat Org comment headers like `# -*- mode: org -*-` as a title.
  const fx = await makeVault({ files: { "Projects/Garden.org": "# -*- mode: org; fill-column: 80 -*-\n* Tasks\n" } });
  try {
    assert.equal(displayName(fx.root, "Projects/Garden.org", "Projects/Garden.org"), "Garden");
  } finally {
    await fx.close();
  }
});
