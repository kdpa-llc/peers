/** Source citations, CitationIndex, App.sourcesFor, App.trail, and HTTP routes. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import fs, { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CitationIndex, citesOf, wikiResolver } from "../src/vault/citations.ts";
import { VaultServer } from "../src/vault/server.ts";
import { BASE_FILES, botFor, makeVault, writeFiles } from "./helpers.ts";

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("#39 wiki links share the reader's lookup and only fall back to Org and .markdown after existing matches", () => {
  const from = "Projects/Alpha/Plan.md";
  const files = ["One.md", "Projects/Alpha/One.org", "Projects/Alpha/Two.org", "Two.markdown",
    "Sources/Three.markdown", "Three.org", "Other/Four.md", "A/Notes.org", "B/Notes.org"];
  const resolve = wikiResolver(files, from);
  assert.equal(resolve("One"), "One.md");
  assert.equal(resolve("Two"), "Projects/Alpha/Two.org");
  assert.equal(resolve("Two.markdown"), "Two.markdown");
  assert.equal(resolve("Three"), "Three.org");
  assert.equal(resolve("Sources/three"), "Sources/Three.markdown");
  assert.equal(resolve("Unknown/Four"), undefined);
  assert.equal(resolve("Missing/Notes"), undefined);
  assert.equal(resolve("Notes"), "A/Notes.org");
  assert.equal(resolve("Notes.md"), undefined);
  assert.deepEqual(citesOf(from, "[[Two|Project]] [[Sources/Three]] [[Unknown/Four]]", resolve).map(c => c.target),
    ["Projects/Alpha/Two.org", "Sources/Three.markdown"]);
});

test("citesOf resolves Markdown, relative, vault-root, wikilink, and Org links and skips web/unsafe targets", () => {
  const files = [
    "Projects/Alpha/Plan.md",
    "Projects/Alpha/notes.md",
    "Projects/Alpha/Call notes.md",
    "Sources/Call notes.md",
    "Sources/x.md",
    "Sources/Kickoff notes.md",
    "Deep/Nested/dup.md",
    "Sources/dup.md",
  ];
  const md = [
    "# Launch Plan",
    "",
    "See [local](Call%20notes.md#summary) and [rel](../../Sources/Call%20notes.md#top).",
    "Also [root](/Sources/x.md#intro) and [web](https://example.com) and [jump](#details).",
    "Bad links: [escape](../../../etc/passwd) and [secret](../../.env).",
    "",
    "## Details",
    "",
    "Wiki same folder wins: [[Call notes]].",
    "Wiki shortest path wins: [[dup|Dup file]].",
    "Wiki explicit path: [[Sources/Kickoff notes#Schedule|Kickoff]].",
  ].join("\n");

  const cites = citesOf("Projects/Alpha/Plan.md", md, wikiResolver(files, "Projects/Alpha/Plan.md"));
  assert.deepEqual(cites, [
    { target: "Projects/Alpha/Call notes.md", headings: ["Launch Plan"], line: 3 },
    { target: "Sources/Call notes.md", headings: ["Launch Plan"], line: 3 },
    { target: "Sources/x.md", headings: ["Launch Plan"], line: 4 },
    { target: "Projects/Alpha/Call notes.md", headings: ["Launch Plan", "Details"], line: 9 },
    { target: "Sources/dup.md", headings: ["Launch Plan", "Details"], line: 10 },
    { target: "Sources/Kickoff notes.md", headings: ["Launch Plan", "Details"], line: 11 },
  ]);

  // Org links use orgLinkTarget() then the link rule.
  const org = [
    "#+TITLE: Garden",
    "* Schedule",
    "Read [[file:../../Sources/x.md][X notes]] and [[../../Sources/Call%20notes.md][Calls]].",
    "Skip [[https://example.com][Web]] and [[*Schedule][Same page]] and [[file:/etc/passwd][Abs]].",
    "** Sub-step",
    "Diagram [[file:../../Sources/diagram.png]].",
  ].join("\n");
  const orgCites = citesOf("Projects/Alpha/plan.org", org, wikiResolver(files, "Projects/Alpha/plan.org"));
  assert.deepEqual(orgCites, [
    { target: "Sources/x.md", headings: ["Schedule"], line: 3 },
    { target: "Sources/Call notes.md", headings: ["Schedule"], line: 3 },
    { target: "Sources/diagram.png", headings: ["Schedule", "Sub-step"], line: 6 },
  ]);
});

test("citesOf tracks heading stack so a link under level 2 counts for level 1 and sibling headings pop deeper ones", () => {
  const md = [
    "# Top",
    "## First Section",
    "### Deep Sub",
    "Cite under deep: [A](/Sources/a.md).",
    "## Second Section",
    "Cite under second: [B](/Sources/b.md).",
    "# New Top",
    "Cite under new top: [C](/Sources/c.md).",
  ].join("\n");

  const cites = citesOf("Projects/Alpha/Doc.md", md, () => undefined);
  assert.deepEqual(cites, [
    { target: "Sources/a.md", headings: ["Top", "First Section", "Deep Sub"], line: 4 },
    { target: "Sources/b.md", headings: ["Top", "Second Section"], line: 6 },
    { target: "Sources/c.md", headings: ["New Top"], line: 8 },
  ]);
});

test("CitationIndex caches by file hash, updates on edit, and drops symlink targets", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-cites-"));
  const outside = mkdtempSync(join(tmpdir(), "peers-outside-"));
  try {
    writeFiles(root, {
      "Sources/real.md": "# Real\n",
      "Projects/Alpha/Note.md": "# Note\n\nSee [Real](/Sources/real.md) and [Link](/Sources/sym.md).\n",
    });
    writeFileSync(join(outside, "secret.md"), "# Secret\n");
    symlinkSync(join(outside, "secret.md"), join(root, "Sources/sym.md"));

    const index = new CitationIndex({
      root,
      listFiles: () => ["Sources/real.md", "Projects/Alpha/Note.md"],
    });
    const first = index.forPage("Projects/Alpha/Note.md");
    assert.deepEqual(first.map((c) => c.target), ["Sources/real.md"], "symlink target dropped by checkRead");

    // Second call with unchanged file returns the cached array.
    const second = index.forPage("Projects/Alpha/Note.md");
    assert.strictEqual(second, first);

    // Edit file: hash changes so cache refreshes.
    writeFileSync(join(root, "Projects/Alpha/Note.md"), "# Note\n\nNo links now.\n");
    const third = index.forPage("Projects/Alpha/Note.md");
    assert.deepEqual(third, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("sourcesFor and trail on a temp vault, including inside sources, heading filter, missing page, and HTTP routes", async () => {
  const fx = await makeVault({
    start: "2026-11-20T10:00:00.000Z",
    files: {
      ...BASE_FILES,
      "Sources/Kickoff.md": "# Kickoff call\n\nDates agreed.\n",
      "Sources/Budget.csv": "item,cost\nhosting,40\n",
      "Sources/Unused.md": "# Unused\n",
      "Projects/Alpha/Sources/Local transcript.md": "# Local transcript\n",
      "Projects/Alpha/Plan.md": [
        "# Alpha Plan",
        "",
        "## Milestones",
        "",
        "### Phase One",
        "Dates from [[Sources/Kickoff|Kickoff]].",
        "",
        "## Budget",
        "Numbers in [Budget](/Sources/Budget.csv) and [Not a source](Notes.md).",
      ].join("\n"),
      "Projects/Alpha/Notes.md": "# Alpha Notes\n\nExtra context.\n",
    },
  });
  fx.app.updateLayout({
    ...fx.app.layout,
    sources: ["Sources/**", "**/Sources/**"],
  });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");

    // Touch Budget.csv later so it has a newer updated_at than Kickoff.md.
    fx.clock.advance(60_000);
    writeFileSync(join(fx.root, "Sources/Budget.csv"), "item,cost\nhosting,45\n");
    fx.app.scan();

    const srcRes = fx.app.sourcesFor(alphaId);
    assert.equal(srcRes.truncated, false);
    assert.equal(srcRes.notes, 2, "Plan.md and Notes.md (Local transcript.md is a source, not a note)");
    assert.deepEqual(srcRes.sources.map((s) => s.path), [
      "Sources/Budget.csv",
      "Projects/Alpha/Sources/Local transcript.md",
      "Sources/Kickoff.md",
    ]);
    const budget = srcRes.sources[0]!;
    assert.equal(budget.title, "Budget.csv");
    assert.equal(budget.kind, "text");
    assert.equal(budget.inside, false);
    assert.deepEqual(budget.cited_by, [{ path: "Projects/Alpha/Plan.md", title: "Alpha Plan", heading: "Budget" }]);

    const local = srcRes.sources[1]!;
    assert.equal(local.title, "Local transcript");
    assert.equal(local.inside, true);
    assert.deepEqual(local.cited_by, []);

    const kickoff = srcRes.sources[2]!;
    assert.equal(kickoff.title, "Kickoff call");
    assert.equal(kickoff.inside, false);
    assert.deepEqual(kickoff.cited_by, [{ path: "Projects/Alpha/Plan.md", title: "Alpha Plan", heading: "Phase One" }]);

    // Trail: heading match is case-insensitive and trimmed; level 3 cite counts under level 2 heading.
    const trail = fx.app.trail(alphaId, [
      "Projects/Alpha/Plan.md# milestones ",
      "Projects/Alpha/Missing.md",
    ]);
    assert.equal(trail.notes.length, 2);
    assert.equal(trail.notes[0]!.found, true);
    assert.equal(trail.notes[0]!.title, "Alpha Plan");
    assert.equal(trail.notes[0]!.heading, "milestones");
    assert.equal(trail.notes[0]!.line, 3);
    assert.deepEqual(trail.notes[0]!.sources.map((s) => s.path), ["Sources/Kickoff.md"]);

    assert.equal(trail.notes[1]!.found, false);
    assert.equal(trail.notes[1]!.path, "Projects/Alpha/Missing.md");
    assert.deepEqual(trail.notes[1]!.sources, []);

    // HTTP routes: auth, 200, 404 unknown agent, 400 path policy violation.
    assert.equal((await call(port, `/api/bots/${alphaId}/sources`)).status, 401);
    const code = server.createPairingCode();
    const pair = await call(port, "/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code, name: "test" }),
    });
    const cookie = String(pair.headers["set-cookie"]).split(";")[0]!;

    const httpSources = await call(port, `/api/bots/${alphaId}/sources`, { headers: { cookie } });
    assert.equal(httpSources.status, 200);
    assert.equal(JSON.parse(httpSources.body).sources.length, 3);

    const httpMissingBot = await call(port, "/api/bots/no-such-bot/sources", { headers: { cookie } });
    assert.equal(httpMissingBot.status, 404);

    const httpTrail = await call(
      port,
      `/api/trail?bot=${encodeURIComponent(alphaId)}&from=${encodeURIComponent("Projects/Alpha/Plan.md#Milestones;Projects/Alpha/Missing.md")}`,
      { headers: { cookie } },
    );
    assert.equal(httpTrail.status, 200);
    const trailBody = JSON.parse(httpTrail.body);
    assert.equal(trailBody.notes.length, 2);
    assert.equal(trailBody.notes[0].sources[0].path, "Sources/Kickoff.md");

    const httpTrailBadBot = await call(port, "/api/trail?bot=no-such-bot&from=Projects/Alpha/Plan.md", { headers: { cookie } });
    assert.equal(httpTrailBadBot.status, 404);

    const httpTrailTraversal = await call(
      port,
      `/api/trail?bot=${encodeURIComponent(alphaId)}&from=${encodeURIComponent("../secret.md")}`,
      { headers: { cookie } },
    );
    assert.equal(httpTrailTraversal.status, 400);
  } finally {
    await server.close();
    await fx.close();
  }
});

test("sourcesFor performance on a 500-page vault: bounded cold reads and cache reuse", async (t) => {
  const files: Record<string, string> = {
    "Sources/Main.md": "# Main source\n\nReference facts.\n",
  };
  for (let i = 0; i < 500; i++) {
    const n = String(i).padStart(3, "0");
    files[`Projects/Big/Note-${n}.md`] = `# Note ${n}\n\n## Summary\n\nSee [[Sources/Main|Main source]] and [doc](/Sources/Main.md).\n`;
  }
  let bestCold = Infinity;
  let bestWarm = Infinity;
  for (let trial = 0; trial < 5; trial++) {
    const fx = await makeVault({ files });
    try {
      fx.app.updateLayout({ ...fx.app.layout, sources: ["Sources/**"] });
      const botId = botFor(fx.app, "Projects/Big");
      const read = t.mock.method(fs, "readFileSync");
      syncBuiltinESMExports();
      try {
        const countPages = (): number => read.mock.calls.filter(({ arguments: [path] }) =>
          typeof path === "string" && path.startsWith(fx.root + "/") && path.endsWith(".md"),
        ).length;
        const coldStart = performance.now();
        const first = fx.app.sourcesFor(botId);
        bestCold = Math.min(bestCold, performance.now() - coldStart);
        const coldReads = countPages();
        assert.equal(coldReads, 301, "the cold lookup reads only 300 notes and the source");

        const warmStart = performance.now();
        const second = fx.app.sourcesFor(botId);
        bestWarm = Math.min(bestWarm, performance.now() - warmStart);
        assert.equal(countPages(), coldReads, "the warm lookup reuses all parsed pages");
        assert.equal(first.truncated, true);
        assert.equal(first.notes, 500);
        assert.equal(first.sources.length, 1);
        assert.equal(first.sources[0]!.cited_by.length, 300);
        assert.equal(second.sources.length, 1);
      } finally {
        read.mock.restore();
        syncBuiltinESMExports();
      }
    } finally {
      await fx.close();
    }
    if (bestCold < 500 && bestWarm < 50) break;
  }
  console.log(`citations 500-page benchmark: first=${bestCold.toFixed(1)}ms second=${bestWarm.toFixed(1)}ms`);
  assert.ok(bestCold < 500, `first sourcesFor took ${bestCold.toFixed(1)} ms (limit 500 ms)`);
  assert.ok(bestWarm < 50, `second sourcesFor took ${bestWarm.toFixed(1)} ms (limit 50 ms)`);
});
