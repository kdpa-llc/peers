/** Folder agents and layouts (ADR 0005): any folder or page can have an agent; PARA is a preset. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyLayout, frontPage, isFrontPage, matches, suggestLayout, validateLayout } from "../src/vault/layout.ts";
import { botFor, makeVault, writeFiles } from "./helpers.ts";

test("path patterns: * stays in one folder, ** goes any depth", () => {
  const cases: [string, string, boolean][] = [
    ["Projects/*", "Projects/Alpha", true], ["Projects/*", "Projects/Alpha/notes", false],
    ["projects/*.org", "projects/job.org", true], ["projects/*.org", "projects/sub/job.org", false],
    ["Archive/**", "Archive", true], ["Archive/**", "Archive/x/y.md", true], ["Archive/**", "Archived", false],
    ["**/drafts", "a/b/drafts", true], ["a/**/b", "a/b", true], ["a/**/b", "a/x/y/b", true],
  ];
  for (const [pat, path, want] of cases) assert.equal(matches(path, pat), want, `${pat} ~ ${path}`);
});

test("a PARA vault is recognised; an Org repo's generated, source and tool folders are handled", () => {
  const para = mkdtempSync(join(tmpdir(), "peers-layout-"));
  writeFiles(para, { "1. Projects/A/x.md": "", "2. Areas/B/y.md": "", "Inbox/z.md": "", "AGENTS.md": "# Rules\n" });
  const l = suggestLayout(para);
  assert.equal(l.preset, "para");
  assert.ok(l.agents.includes("1. Projects/*") && l.agents.includes("2. Areas/*.org"));
  assert.deepEqual([l.inbox, l.archive, l.paused, l.rules], ["Inbox", "Archive", ["Archive/**"], ["AGENTS.md"]]);

  const org = mkdtempSync(join(tmpdir(), "peers-layout-"));
  writeFiles(org, {
    "projects/projects.org": "#+TITLE: Projects\n", "projects/kitchen-remodel.org": "#+TITLE: Kitchen remodel\n",
    "areas/finance.org": "#+TITLE: Finance\n", "archive/old.org": "* DONE old\n", "inbox.org": "* capture\n",
    "views/README.md": "# Views\n\nGenerated. DO NOT HAND-EDIT.\n", "views/gtd.org": "* GTD\n",
    "raw/chat/a.md": "x", "scripts/build.py": "print()", "resources/para.org": "* PARA\n",
  });
  const o = suggestLayout(org);
  assert.equal(o.preset, "para");
  assert.equal(o.inbox, "inbox.org");
  assert.equal(o.archive, "archive");
  assert.deepEqual(o.readonly, ["views/**"]);
  assert.deepEqual(o.hidden.sort(), ["raw", "scripts"]);

  const plain = mkdtempSync(join(tmpdir(), "peers-layout-"));
  writeFiles(plain, { "Clients/acme.md": "", "Courses/ml.md": "", "node_modules/x/y.js": "" });
  const p = suggestLayout(plain);
  assert.equal(p.preset, "folders");
  assert.deepEqual(p.agents, ["Clients", "Courses"]);

  // Any folder whose front page declares immutable sources goes into layout.sources, regardless of its name.
  const withSources = mkdtempSync(join(tmpdir(), "peers-layout-"));
  writeFiles(withSources, {
    "Projects/A/Overview.md": "# A\n",
    "Materials/README.md": "# Reference material\n\nOriginal sources from outside the vault. Do not rewrite or change these files.\n",
    "Sources/README.md": "# Sources\n\nIncoming sources. Agents read them and don't edit them.\n",
    "raw/dump.txt": "x",
  });
  const s = suggestLayout(withSources);
  assert.deepEqual(s.sources.sort(), ["Materials/**", "Sources/**"]);
  assert.deepEqual(s.hidden, ["raw"]);
});

test("front pages: index, README, main, Overview or the folder note; they never become agents", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-front-"));
  writeFiles(root, { "A/README.md": "", "A/notes.md": "", "B/B.org": "", "C/plan.md": "" });
  assert.equal(frontPage(root, "A"), "A/README.md");
  assert.equal(frontPage(root, "B"), "B/B.org");
  assert.equal(frontPage(root, "C"), undefined);
  assert.ok(isFrontPage("projects/projects.org") && isFrontPage("x/index.md") && !isFrontPage("projects/job.org"));
});

const ORG_REPO = {
  "projects/projects.org": "#+TITLE: Projects\n- [[file:kitchen-remodel-2026.org][Kitchen remodel]]\n",
  "projects/kitchen-remodel-2026.org": "#+TITLE: Kitchen Remodel / Contractor Shortlist (compare-three-quotes)\n* NEXT Compare the three quotes\n",
  "projects/kitchen-remodel-2026/quotes.md": "# Quotes\n",
  "projects/kitchen.org": "#+TITLE: Kitchen\n",
  "areas/areas.org": "#+TITLE: Areas\n",
  "areas/finance.org": "#+TITLE: Finance\n",
  "archive/old-trip.org": "* DONE Trip\n",
  "resources/para-method.org": "* PARA\n",
  "views/README.md": "Generated. DO NOT HAND-EDIT.\n",
  "views/gtd.org": "* Board\n",
  "raw/chat/one.md": "x",
  "scripts/validate.py": "print()",
  "inbox.org": "* Capture\n",
};

test("an Org repo where each project is one file: page agents, ownership, names, hidden and generated parts", async () => {
  const fx = await makeVault({ files: ORG_REPO });
  try {
    const r = fx.app.registry;
    const paths = r.list().map((b) => [b.kind, b.path]).sort();
    assert.deepEqual(paths, [
      ["page", "archive/old-trip.org"], ["page", "areas/finance.org"], ["page", "projects/kitchen-remodel-2026.org"],
      ["page", "projects/kitchen.org"], ["vault", ""],
    ], "registries (projects.org, areas.org) are front pages, not agents");
    const job = r.byPath("projects/kitchen-remodel-2026.org")!;
    assert.equal(job.def.name, "Kitchen remodel 2026", "a long title gives way to the file name");
    assert.equal(r.byPath("projects/kitchen.org")!.def.name, "Kitchen");
    assert.equal(r.ownerOf("projects/kitchen-remodel-2026.org").def.id, job.def.id);
    assert.equal(r.ownerOf("projects/kitchen-remodel-2026/quotes.md").def.id, job.def.id, "the page's folder of attachments is its too");
    assert.equal(r.ownerOf("resources/para-method.org").kind, "vault");
    assert.equal(r.ownerOf("archive/old-trip.org").kind, "vault", "a paused agent does not answer");
    assert.equal(r.byPath("archive/old-trip.org")!.archived, true);
    assert.ok(r.mayWrite(job, "projects/kitchen-remodel-2026/quotes.md") && !r.mayWrite(job, "areas/finance.org"));
    const view = fx.app.treeView() as { tree: { children: { path: string }[] }; readonly: string[]; fronts: Record<string, string>; inbox: string };
    assert.ok(!view.tree.children.some((c) => c.path === "raw" || c.path === "scripts"), "hidden from the tree");
    assert.deepEqual(view.readonly, ["views"]);
    assert.equal(view.fronts.projects, "projects/projects.org");
    assert.equal(view.inbox, "inbox.org");
    assert.equal((fx.app.readFile("views/gtd.org") as { readonly?: boolean }).readonly, true);
    const brief = fx.app.conversations.briefFor(job);
    assert.match(brief, /You look after the page projects\/kitchen-remodel-2026\.org/);
    assert.match(brief, /Never edit generated content \(views\/\*\*\)/);
  } finally {
    await fx.close();
  }
});

test("any folder or page can be given an agent, and lose it; archive and restore move it", async () => {
  const fx = await makeVault();
  try {
    // Resources has no agents in the PARA preset; give one folder an agent by hand.
    writeFileSync(join(fx.root, "Resources/Recipes.md"), "# Recipes\n");
    const added = fx.app.addAgent("Resources") as { id: string; path: string; kind: string };
    assert.deepEqual([added.path, added.kind], ["Resources", "folder"]);
    assert.equal(fx.app.registry.ownerOf("Resources/Ref.md").def.id, added.id);
    assert.ok(fx.app.layout.agents.includes("Resources"));
    // Take away an agent a pattern gave: it is excluded, and comes back with the same id.
    const alpha = fx.app.registry.byPath("Projects/Alpha")!.def.id;
    fx.app.removeAgent(alpha);
    assert.equal(fx.app.registry.byPath("Projects/Alpha"), undefined);
    assert.ok(fx.app.layout.exclude.includes("Projects/Alpha"));
    const again = fx.app.addAgent("Projects/Alpha") as { id: string };
    assert.equal(again.id, alpha, "memory and conversations come back with it");
    // Archive moves it into the layout's archive and pauses it; restore puts it back.
    const moved = fx.app.archive("Projects/Beta") as { folder: string };
    assert.equal(moved.folder, "Archive/Beta");
    const beta = fx.app.registry.byPath("Archive/Beta")!;
    assert.equal(beta.archived, true);
    assert.equal(fx.app.restore("Archive/Beta").folder, "Projects/Beta");
    assert.equal(fx.app.registry.byPath("Projects/Beta")!.def.id, beta.def.id);
    assert.throws(() => fx.app.addAgent("Projects/Alpha/Plan.md/../x"), /path|parent/i);
  } finally {
    await fx.close();
  }
});

test("a page agent's page and attachments move together; a folder moved outside Peers is found again", async () => {
  const fx = await makeVault({ files: ORG_REPO });
  try {
    const job = fx.app.registry.byPath("projects/kitchen-remodel-2026.org")!;
    fx.app.archive("projects/kitchen-remodel-2026.org");
    assert.ok(existsSync(join(fx.root, "archive/kitchen-remodel-2026.org")) && existsSync(join(fx.root, "archive/kitchen-remodel-2026/quotes.md")));
    assert.equal(fx.app.registry.byPath("archive/kitchen-remodel-2026.org")!.def.id, job.def.id);
    fx.app.restore("archive/kitchen-remodel-2026.org");
    assert.equal(fx.app.registry.byPath("projects/kitchen-remodel-2026.org")!.def.id, job.def.id);
  } finally {
    await fx.close();
  }
  const md = await makeVault();
  try {
    const alpha = md.app.registry.byPath("Projects/Alpha")!.def.id;
    // Renamed in Finder: the agent follows by name only if unambiguous; a moved folder keeps its name.
    const { renameSync, mkdirSync } = await import("node:fs");
    mkdirSync(join(md.root, "Areas/Moved"), { recursive: true });
    renameSync(join(md.root, "Projects/Alpha"), join(md.root, "Areas/Alpha"));
    md.app.registry.sync();
    assert.equal(md.app.registry.byPath("Areas/Alpha")!.def.id, alpha, "found again by its name");
  } finally {
    await md.close();
  }
});

test("editing .peers/layout.json on disk takes effect; a broken one is reported and the old one kept", async () => {
  const fx = await makeVault();
  try {
    const file = join(fx.root, ".peers/layout.json");
    const layout = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...layout, agents: [...layout.agents, "Resources"] }));
    fx.watcher.emit(".peers/layout.json");
    assert.ok(fx.app.registry.byPath("Resources"));
    writeFileSync(file, "{ not json");
    fx.watcher.emit(".peers/layout.json");
    assert.ok(fx.app.registry.byPath("Resources"), "the last good layout stays in use");
    const today = fx.app.today() as { needs_you: { invalid: { folder: string }[] } };
    assert.ok(today.needs_you.invalid.some((i) => i.folder === ".peers/layout.json"));
  } finally {
    await fx.close();
  }
});

test("R2 a late layout notification keeps the last layout when the vault root is gone", async () => {
  const fx = await makeVault();
  try {
    const layout = fx.app.layout;
    renameSync(fx.root, `${fx.root}-moved`);
    assert.doesNotThrow(() => fx.watcher.emit(".peers/layout.json"));
    assert.equal(fx.app.layout, layout);
    assert.equal(existsSync(fx.root), false);
  } finally {
    await fx.close();
  }
});

test("R2 late layout and folder notifications tolerate a vault root replaced by a file", async () => {
  for (const fresh of [false, true]) {
    const fx = await makeVault();
    try {
      const layout = fx.app.layout;
      if (fresh) Reflect.set(fx.app, "layoutValue", undefined);
      renameSync(fx.root, `${fx.root}-moved`);
      writeFileSync(fx.root, "regular file");
      assert.doesNotThrow(() => fx.watcher.emit(".peers/layout.json"));
      assert.doesNotThrow(() => fx.watcher.emit("Projects/Alpha"));
      if (fresh) assert.deepEqual(fx.app.layout, emptyLayout());
      else assert.equal(fx.app.layout, layout);
    } finally {
      await fx.close();
    }
  }
});

test("R2 watcher sync tolerates the root disappearing between stat and registry sync", async (t) => {
  const fx = await makeVault();
  try {
    const layout = fx.app.layout;
    for (const code of ["ENOENT", "ENOTDIR"]) {
      const sync = t.mock.method(fx.app.registry, "sync", () => {
        throw Object.assign(new Error("root changed"), { code });
      });
      // A definition change and a folder change both reach registry sync.
      assert.doesNotThrow(() => fx.watcher.emit(".peers/agents/example.bot.json"));
      assert.doesNotThrow(() => fx.watcher.emit("Projects/Alpha"));
      assert.equal(sync.mock.callCount(), 2);
      assert.equal(fx.app.layout, layout);
      sync.mock.restore();
    }
  } finally {
    await fx.close();
  }
});

test("sources in the layout: validation, tree/file flags, brief, and outside-scope reporting", async () => {
  // Layout without sources loads cleanly with an empty list.
  const withoutSources = validateLayout({ agents: ["Projects/*"], readonly: ["views/**"] });
  assert.deepEqual(withoutSources.sources, []);

  // Valid sources are kept; bad entries are filtered and non-array sources are rejected.
  const withSources = validateLayout({ agents: ["Projects/*"], sources: ["Inbox/**", "Projects/*/Sources/**", "../outside"] });
  assert.deepEqual(withSources.sources, ["Inbox/**", "Projects/*/Sources/**"]);
  assert.throws(() => validateLayout({ sources: "Inbox/**" }), /sources must be a list of paths/);

  const fx = await makeVault({
    files: {
      "Projects/Alpha/Plan.md": "# Plan\n",
      "Projects/Alpha/Sources/Transcript.md": "# Call\n\nOriginal transcript.\n",
      "Inbox/Clip.md": "# Clip\n\nIncoming mail.\n",
      "Areas/Finances/Budget.md": "# Budget\n\n$100.\n",
    },
  });
  try {
    // An older layout.json on disk without `sources` still loads when reloaded.
    const file = join(fx.root, ".peers/layout.json");
    const legacy = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete legacy.sources;
    writeFileSync(file, JSON.stringify(legacy));
    fx.watcher.emit(".peers/layout.json");
    assert.deepEqual(fx.app.layout.sources, []);

    fx.app.updateLayout({ ...fx.app.layout, sources: ["Inbox/**", "Projects/*/Sources/**"] });

    const view = fx.app.treeView() as { sources: string[] };
    assert.deepEqual(view.sources.sort(), ["Inbox", "Projects/Alpha/Sources"]);

    assert.equal((fx.app.readFile("Inbox/Clip.md") as { source?: boolean }).source, true);
    assert.equal((fx.app.readFile("Projects/Alpha/Sources/Transcript.md") as { source?: boolean }).source, true);
    assert.equal((fx.app.readFile("Projects/Alpha/Plan.md") as { source?: boolean }).source, undefined);

    const alpha = fx.app.registry.byPath("Projects/Alpha")!;
    const b = fx.app.conversations.briefFor(alpha);
    assert.match(b, /These are sources\. Read them, cite them by linking to them, and never change them: Inbox\/\*\*, Projects\/\*\/Sources\/\*\*\./);

    // An agent changing a source (even inside its own folder) is flagged outside scope with source: true.
    const alphaId = botFor(fx.app, "Projects/Alpha");
    await fx.app.send({ botId: alphaId, text: "Check the transcript" });
    writeFileSync(join(fx.root, "Projects/Alpha/Sources/Transcript.md"), "# Call\n\nRewritten.\n");
    fx.watcher.emit("Projects/Alpha/Sources/Transcript.md");
    writeFileSync(join(fx.root, "Areas/Finances/Budget.md"), "# Budget\n\n$999.\n");
    fx.watcher.emit("Areas/Finances/Budget.md");
    await fx.settle();

    const today = fx.app.today() as { needs_you: { outside_scope: { path: string; bot_id: string; source?: boolean }[] } };
    const sourceItem = today.needs_you.outside_scope.find((o) => o.path === "Projects/Alpha/Sources/Transcript.md");
    assert.ok(sourceItem, "source edit is reported in today().needs_you.outside_scope");
    assert.equal(sourceItem.bot_id, alphaId);
    assert.equal(sourceItem.source, true);

    const otherItem = today.needs_you.outside_scope.find((o) => o.path === "Areas/Finances/Budget.md");
    assert.ok(otherItem);
    assert.equal(otherItem.source, undefined);
  } finally {
    await fx.close();
  }
});

test("Vault.tree and Vault.files skipDir prunes skipped subtrees early without breaking treeView, tasks, or search", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Alpha/Plan.md": "# Plan\n\n- [ ] Active task\n",
      "raw/deep/nested/dump.md": "# Dump\n\nSecret hidden needle\n- [ ] Hidden task\n",
      "views/out.md": "# View\n\n- [ ] Readonly task\n",
      "Archive/old/note.md": "# Old\n\n- [ ] Archived task\n",
    },
  });
  try {
    fx.app.updateLayout({
      ...fx.app.layout,
      archive: "Archive",
      readonly: ["views/**"],
      hidden: ["raw"],
    });
    const checked: string[] = [];
    const prunedTree = fx.app.vault.tree({
      skipDir: (rel) => {
        checked.push(rel);
        return rel === "raw";
      },
    });
    assert.equal(checked.includes("raw"), true);
    assert.equal(checked.includes("raw/deep"), false, "does not recurse into skipped dir");
    assert.equal(checked.includes("raw/deep/nested"), false);
    assert.equal((prunedTree.children ?? []).some((c) => c.path === "raw"), false);

    const filteredFiles = fx.app.vault.files({ skipDir: (rel) => rel === "raw" }).map((f) => f.path);
    assert.equal(filteredFiles.includes("Projects/Alpha/Plan.md"), true);
    assert.equal(filteredFiles.some((p) => p.startsWith("raw/")), false);

    const view = fx.app.treeView() as { tree: { children: { path: string }[] } };
    assert.equal(view.tree.children.some((c) => c.path === "raw"), false);
    assert.deepEqual(fx.app.tasks().tasks.map((t) => t.title), ["Active task"]);
    assert.equal(fx.app.search("hidden needle").length, 0, "default search skips layout.hidden files");
    assert.equal(fx.app.search("hidden needle", { includeHidden: true }).length, 1, "explicit includeHidden search still reaches hidden files");
  } finally {
    await fx.close();
  }
});

test("lost agents: untouched archived page-agents stay quiet; customized lost agents can be removed", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Untouched.org": "#+TITLE: Untouched\n",
      "Projects/Customized.org": "#+TITLE: Customized\n",
    },
  });
  try {
    fx.app.updateLayout({ ...fx.app.layout, agents: ["Projects/*.org"], paused: ["Archive/**"] });
    const untouchedId = botFor(fx.app, "Projects/Untouched.org");
    const customizedId = botFor(fx.app, "Projects/Customized.org");
    fx.app.updateBot(customizedId, { instructions: "Track milestones carefully." });

    mkdirSync(join(fx.root, "Archive", "Projects"), { recursive: true });
    renameSync(join(fx.root, "Projects/Untouched.org"), join(fx.root, "Archive/Projects/Untouched.org"));
    renameSync(join(fx.root, "Projects/Customized.org"), join(fx.root, "Archive/Projects/Customized.org"));
    fx.app.registry.sync();

    const lost = [...fx.app.registry.lost.keys()];
    assert.equal(lost.includes(untouchedId), false, "untouched default agent is not reported as lost");
    assert.equal(lost.includes(customizedId), true, "customized agent is still reported as lost");

    const todayBefore = fx.app.today() as { needs_you: { lost: { bot_id: string }[] } };
    assert.deepEqual(todayBefore.needs_you.lost.map((x) => x.bot_id), [customizedId]);

    fx.app.removeAgent(customizedId);
    assert.equal(fx.app.registry.lost.has(customizedId), false);
    assert.equal(existsSync(join(fx.root, ".peers", "agents", `${customizedId}.json`)), false);
    const todayAfter = fx.app.today() as { needs_you: { lost: { bot_id: string }[] } };
    assert.equal(todayAfter.needs_you.lost.length, 0);
  } finally {
    await fx.close();
  }
});

test("nested agents inside a page agent's companion folder own their own subtree while parent keeps outer files", async () => {
  const fx = await makeVault({
    files: {
      "projects/projects.org": "#+TITLE: Projects\n",
      "projects/launch-2026.org": "#+TITLE: Launch 2026\n",
      "projects/launch-2026/overview.md": "# Overview\n",
      "projects/launch-2026/tracks/north/README.org": "#+TITLE: North track\n* TODO Confirm specs\n",
      "projects/launch-2026/tracks/north/notes/call.md": "# Call notes\n",
      "projects/launch-2026/tracks/south/README.org": "#+TITLE: South track\n",
      "projects/launch-2026/tracks/README.md": "# All tracks\n",
    },
  });
  try {
    fx.app.updateLayout({
      ...fx.app.layout,
      agents: ["projects", "projects/*.org", "projects/launch-2026/tracks/*"],
    });
    const r = fx.app.registry;
    const projectsBot = r.byPath("projects")!;
    const launchBot = r.byPath("projects/launch-2026.org")!;
    const northBot = r.byPath("projects/launch-2026/tracks/north")!;
    const southBot = r.byPath("projects/launch-2026/tracks/south")!;
    assert.ok(projectsBot && launchBot && northBot && southBot);

    assert.equal(r.ownerOf("projects/projects.org").def.id, projectsBot.def.id);
    assert.equal(r.ownerOf("projects/launch-2026.org").def.id, launchBot.def.id);
    assert.equal(r.ownerOf("projects/launch-2026/overview.md").def.id, launchBot.def.id);
    assert.equal(r.ownerOf("projects/launch-2026/tracks/README.md").def.id, launchBot.def.id);

    // Deepest nested folder agent beats outer page agent's companion folder.
    assert.equal(r.ownerOf("projects/launch-2026/tracks/north").def.id, northBot.def.id);
    assert.equal(r.ownerOf("projects/launch-2026/tracks/north/README.org").def.id, northBot.def.id);
    assert.equal(r.ownerOf("projects/launch-2026/tracks/north/notes/call.md").def.id, northBot.def.id);
    assert.equal(r.ownerOf("projects/launch-2026/tracks/south/README.org").def.id, southBot.def.id);

    // readFile and tasks report the deepest owning agent too.
    assert.equal((fx.app.readFile("projects/launch-2026/tracks/north/README.org") as { owner: string }).owner, northBot.def.id);
    assert.equal((fx.app.readFile("projects/launch-2026/overview.md") as { owner: string }).owner, launchBot.def.id);
    const northTask = fx.app.tasks().tasks.find((t) => t.title === "Confirm specs");
    assert.equal(northTask?.bot_id, northBot.def.id);

    // Parent page agent still retains write permission across its companion tree so it can coordinate sub-tracks.
    assert.equal(r.mayWrite(launchBot, "projects/launch-2026/tracks/north/README.org"), true);
    assert.equal(r.mayWrite(northBot, "projects/launch-2026/tracks/north/README.org"), true);
    assert.equal(r.mayWrite(northBot, "projects/launch-2026/tracks/south/README.org"), false);
  } finally {
    await fx.close();
  }
});
