/** Spaces: the space flag in peers.app.json and finding an agent's space (SPACES.md P1). */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findApp, KIT_ROOT, readManifest } from "../src/vault/apps.ts";
import { VaultServer } from "../src/vault/server.ts";
import { checkSpace, createSpace, findSpace, homeOf, SPACE_NOTES_PROMPT, SPACE_WEEKLY_PROMPT, SpaceError, SpaceVersions } from "../src/vault/spaces.ts";
import { botFor, fixedClock, makeVault, writeFiles } from "./helpers.ts";
import { bestElapsed } from "./timing.ts";

test("homeOf returns the home folder for folder, page, and vault agents", () => {
  assert.equal(homeOf({ kind: "folder", path: "Projects/Website Relaunch" }), "Projects/Website Relaunch");
  assert.equal(homeOf({ kind: "page", path: "Projects/car.org" }), "Projects/car");
  assert.equal(homeOf({ kind: "page", path: "Projects/car.md" }), "Projects/car");
  assert.equal(homeOf({ kind: "page", path: "Projects/car.markdown" }), "Projects/car");
  assert.equal(homeOf({ kind: "vault", path: "" }), null);
});

test("findSpace locates a flagged space and handles edge cases", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-spaces-"));
  try {
    writeFiles(root, {
      "Projects/NoApp/Notes.md": "# Notes\n",
      "Projects/PlainApp/Board/peers.app.json": JSON.stringify({ name: "Board" }),
      "Projects/PlainApp/Board/index.html": "<h1>Board</h1>",
      "Projects/OneSpace/Space/peers.app.json": JSON.stringify({ name: "Launch", space: true }),
      "Projects/OneSpace/Space/index.html": "<h1>Launch</h1>",
      "Projects/CustomEntry/Dashboard/peers.app.json": JSON.stringify({ space: true, entry: "views/main.html" }),
      "Projects/CustomEntry/Dashboard/views/main.html": "<h1>Main</h1>",
      "Projects/TwoSpaces/Zeta/peers.app.json": JSON.stringify({ space: true }),
      "Projects/TwoSpaces/Zeta/index.html": "<h1>Zeta</h1>",
      "Projects/TwoSpaces/Alpha/peers.app.json": JSON.stringify({ space: true }),
      "Projects/TwoSpaces/Alpha/index.html": "<h1>Alpha</h1>",
      "Projects/TwoSpaces/.Hidden/peers.app.json": JSON.stringify({ space: true }),
      "Projects/car.org": "#+TITLE: Car\n",
      "Projects/car/Space/peers.app.json": JSON.stringify({ space: true }),
      "Projects/car/Space/index.html": "<h1>Car</h1>",
      "Projects/MissingEntry/Space/peers.app.json": JSON.stringify({ space: true }),
      "Projects/BrokenFirst/A-Broken/peers.app.json": "{ not valid json",
      "Projects/BrokenFirst/B-BadFlag/peers.app.json": JSON.stringify({ space: "yes" }),
      "Projects/BrokenFirst/C-Good/peers.app.json": JSON.stringify({ space: true }),
      "Projects/BrokenFirst/C-Good/index.html": "<h1>Good</h1>",
    });

    // No app
    assert.equal(findSpace(root, { kind: "folder", path: "Projects/NoApp" }), null);
    // Missing home
    assert.equal(findSpace(root, { kind: "folder", path: "Projects/DoesNotExist" }), null);
    assert.equal(findSpace(root, { kind: "page", path: "Projects/orphan.org" }), null);
    // Vault agent
    assert.equal(findSpace(root, { kind: "vault", path: "" }), null);
    // App without the flag
    assert.equal(findSpace(root, { kind: "folder", path: "Projects/PlainApp" }), null);
    assert.equal(findApp(root, "Projects/PlainApp/Board")!.space, false);
    // Single flagged space
    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/OneSpace" }), {
      root: "Projects/OneSpace/Space",
      entry: "Projects/OneSpace/Space/index.html",
    });
    assert.equal(findApp(root, "Projects/OneSpace/Space")!.space, true);
    // Custom entry page
    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/CustomEntry" }), {
      root: "Projects/CustomEntry/Dashboard",
      entry: "Projects/CustomEntry/Dashboard/views/main.html",
    });
    // Two flagged spaces: first by name wins; dot folders skipped
    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/TwoSpaces" }), {
      root: "Projects/TwoSpaces/Alpha",
      entry: "Projects/TwoSpaces/Alpha/index.html",
    });
    // Page agent
    assert.deepEqual(findSpace(root, { kind: "page", path: "Projects/car.org" }), {
      root: "Projects/car/Space",
      entry: "Projects/car/Space/index.html",
    });
    // Flagged space whose entry page is missing is still found
    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/MissingEntry" }), {
      root: "Projects/MissingEntry/Space",
      entry: "Projects/MissingEntry/Space/index.html",
    });
    // Child with broken or invalid manifest is skipped
    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/BrokenFirst" }), {
      root: "Projects/BrokenFirst/C-Good",
      entry: "Projects/BrokenFirst/C-Good/index.html",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("botStatus includes space when found and omits it when absent, keeping discovery local for 30 agents", async (t) => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 30; i++) {
    const n = String(i).padStart(2, "0");
    files[`Projects/Agent ${n}/Plan.md`] = `# Agent ${n}\n`;
    if (i <= 15) {
      files[`Projects/Agent ${n}/Space/peers.app.json`] = JSON.stringify({ name: `Space ${n}`, space: true });
      files[`Projects/Agent ${n}/Space/index.html`] = `<h1>Space ${n}</h1>`;
    } else {
      files[`Projects/Agent ${n}/Notes/extra.md`] = "Extra\n";
    }
  }
  const bestMs = await bestElapsed(20, async () => {
    const fx = await makeVault({ files });
    try {
      const bots = fx.app.registry.list();
      assert.ok(bots.length >= 30);

      const withSpace = fx.app.botStatus(fx.app.registry.byPath("Projects/Agent 01")!) as {
        space?: { root: string; entry: string; ok: boolean; problems: number; stale: number; status?: string; built_at?: string };
      };
      assert.equal(withSpace.space?.root, "Projects/Agent 01/Space");
      assert.equal(withSpace.space?.entry, "Projects/Agent 01/Space/index.html");
      assert.equal(withSpace.space?.ok, false);
      assert.ok((withSpace.space?.problems ?? 0) > 0);
      assert.equal(withSpace.space?.stale, 0);
      assert.ok(typeof withSpace.space?.built_at === "string");

      const withoutSpace = fx.app.botStatus(fx.app.registry.byPath("Projects/Agent 20")!) as { space?: unknown };
      assert.equal(withoutSpace.space, undefined);

      const vaultStatus = fx.app.botStatus(fx.app.registry.vaultBot()) as { space?: unknown };
      assert.equal(vaultStatus.space, undefined);

      const agents = bots.filter((b) => b.path.startsWith("Projects/Agent "));
      assert.equal(agents.length, 30);
      const start = performance.now();
      for (const bot of agents) fx.app.botStatus(bot);
      const elapsed = performance.now() - start;

      const readdir = t.mock.method(fs, "readdirSync");
      syncBuiltinESMExports();
      try {
        for (const bot of agents) fx.app.botStatus(bot);
        assert.deepEqual(
          readdir.mock.calls.map(({ arguments: [path] }) => path),
          agents.map((bot) => join(fx.root, bot.path)),
          "space discovery only enumerates each agent's own home once",
        );
      } finally {
        readdir.mock.restore();
        syncBuiltinESMExports();
      }

      return elapsed;
    } finally {
      await fx.close();
    }
  });
  assert.ok(bestMs < 20, `botStatus() for 30 agents took ${bestMs.toFixed(2)} ms (limit 20 ms)`);
});

test("GUIDE.md exists in KIT_ROOT, is under 250 lines, and is copied to guides/space-kit.md at start (T7.12)", async () => {
  const guide = readFileSync(join(KIT_ROOT, "GUIDE.md"), "utf8");
  const lines = guide.split("\n").length;
  assert.ok(lines < 250, `GUIDE.md has ${lines} lines (limit 250)`);
  assert.match(guide, /peers-status/);
  assert.match(guide, /data-card/);
  assert.match(guide, /data-from/);
  assert.match(guide, /data-ask/);

  const fx = await makeVault();
  try {
    const dest = join(fx.state, "guides", "space-kit.md");
    assert.equal(fx.app.spaceGuidePath, dest);
    assert.equal(readFileSync(dest, "utf8"), guide);

    // Overwriting with stale text is refreshed on next start.
    writeFileSync(dest, "stale guide");
    const fx2 = await (await import("../src/vault/app.ts")).VaultApp.open({
      root: fx.root, stateDir: fx.state, clock: fx.clock, engine: "demo", watcher: false, appSandbox: "none",
    });
    try {
      assert.equal(readFileSync(dest, "utf8"), guide);
    } finally {
      await fx2.stop();
    }
  } finally {
    await fx.close();
  }
});

test("createSpace handles folder agents, page agents, empty folders, escaping, Space 2, and conflicts (T7.12)", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-create-space-"));
  try {
    writeFiles(root, {
      "Projects/Alpha/Plan.md": "# Plan\n",
      "Projects/Alpha/Zebra.md": "# Zebra\n",
      "Projects/car.org": "#+TITLE: Car\n",
      "Projects/HasFolder/Space/notes.txt": "not a space\n",
      "Projects/HasFolder/README.md": "# HasFolder\n",
    });
    mkdirSync(join(root, "Projects", "Empty"), { recursive: true });

    // Refuses vault and archived agents.
    assert.throws(
      () => createSpace(root, { kind: "vault", path: "", def: { name: "Vault" } }),
      (err: unknown) => err instanceof SpaceError && err.status === 400,
    );
    assert.throws(
      () => createSpace(root, { kind: "folder", path: "Archive/Old", archived: true, def: { name: "Old" } }),
      (err: unknown) => err instanceof SpaceError && err.status === 400,
    );

    // Folder agent without front page picks first Markdown/Org page by name.
    const alpha = createSpace(root, { kind: "folder", path: "Projects/Alpha", def: { name: 'Alpha & <"1">' } });
    assert.equal(alpha.root, "Projects/Alpha/Space");
    assert.equal(alpha.entry, "Projects/Alpha/Space/index.html");
    const alphaManifest = readManifest(root, alpha.root);
    assert.equal(alphaManifest.space, true);
    assert.deepEqual(alphaManifest.reads, ["Projects/Alpha/**"]);
    assert.equal(alphaManifest.network, undefined);
    assert.equal(alphaManifest.server, undefined);
    const alphaHtml = readFileSync(join(root, alpha.entry), "utf8");
    assert.match(alphaHtml, /_peers\/peers\.js/);
    assert.match(alphaHtml, /_peers\/kit\.css/);
    assert.match(alphaHtml, /_peers\/kit\.js/);
    assert.match(alphaHtml, /<meta name="peers-status" content="This space is new\.">/);
    assert.match(alphaHtml, /data-card="getting-started"/);
    assert.match(alphaHtml, /data-from="Projects\/Alpha\/Plan\.md"/);
    assert.match(alphaHtml, /Alpha &amp; &lt;&quot;1&quot;&gt;/);
    assert.doesNotMatch(alphaHtml, /\{\{name\}\}|\{\{front\}\}/);

    // Second call conflicts.
    assert.throws(
      () => createSpace(root, { kind: "folder", path: "Projects/Alpha", def: { name: "Alpha" } }),
      (err: unknown) => err instanceof SpaceError && err.status === 409,
    );

    // Folder agent with no pages creates Overview.md and uses it for data-from.
    const empty = createSpace(root, { kind: "folder", path: "Projects/Empty", def: { name: "Empty Project" } });
    assert.ok(existsSync(join(root, "Projects/Empty/Overview.md")));
    assert.equal(readFileSync(join(root, "Projects/Empty/Overview.md"), "utf8"), "# Empty Project\n");
    assert.ok(empty.files.includes("Projects/Empty/Overview.md"));
    const emptyHtml = readFileSync(join(root, empty.entry), "utf8");
    assert.match(emptyHtml, /data-card="getting-started"/);
    assert.match(emptyHtml, /data-from="Projects\/Empty\/Overview\.md"/);

    // Page agent creates its sibling home folder and reads both its page and home.
    const car = createSpace(root, { kind: "page", path: "Projects/car.org", front: "Projects/car.org", def: { name: "Car" } });
    assert.equal(car.root, "Projects/car/Space");
    assert.equal(car.entry, "Projects/car/Space/index.html");
    const carManifest = readManifest(root, car.root);
    assert.equal(carManifest.space, true);
    assert.deepEqual(carManifest.reads, ["Projects/car.org", "Projects/car/**"]);
    const carHtml = readFileSync(join(root, car.entry), "utf8");
    assert.match(carHtml, /data-from="Projects\/car\.org"/);

    // Existing non-space Space folder falls back to Space 2.
    const hasFolder = createSpace(root, { kind: "folder", path: "Projects/HasFolder", def: { name: "HasFolder" } });
    assert.equal(hasFolder.root, "Projects/HasFolder/Space 2");
    assert.equal(hasFolder.entry, "Projects/HasFolder/Space 2/index.html");
    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/HasFolder" }), {
      root: "Projects/HasFolder/Space 2",
      entry: "Projects/HasFolder/Space 2/index.html",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("giveSpace creates starter space, attributes files to owner, adds two triggers once, starts setup thread, and routes respond (T7.12)", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Kitchen/Notes.md": "# Kitchen\n\nBudget $15,000.\n",
      "Projects/Empty/placeholder.txt": "hello\n",
    },
  });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    const kitchenId = botFor(fx.app, "Projects/Kitchen");
    const kitchenBot = fx.app.registry.get(kitchenId)!;

    // Brief before giving a space has no space paragraph.
    const briefBefore = fx.app.conversations.briefFor(kitchenBot);
    assert.doesNotMatch(briefBefore, /You have a space at/);

    // Pair a client to test POST /api/bots/:id/space.
    const code = server.createPairingCode();
    const pairRes = await fetch(`http://127.0.0.1:${port}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code, name: "test" }),
    });
    assert.equal(pairRes.status, 200);
    const cookie = String(pairRes.headers.get("set-cookie")).split(";")[0]!;
    const headers = { cookie, "x-peers": "1", "content-type": "application/json" };

    // Unknown bot -> 404.
    const missing = await fetch(`http://127.0.0.1:${port}/api/bots/bot-nope/space`, { method: "POST", headers, body: "{}" });
    assert.equal(missing.status, 404);

    // Pre-add space-notes to verify skipping existing trigger ids on a fresh agent, and check Kitchen gets both.
    const res = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(kitchenId)}/space`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { space: { root: string; entry: string }; thread_id: string };
    assert.deepEqual(body.space, { root: "Projects/Kitchen/Space", entry: "Projects/Kitchen/Space/index.html" });
    assert.ok(body.thread_id);

    // Files written as owner changes.
    assert.equal(fx.app.files.row("Projects/Kitchen/Space/index.html")?.author, "human");
    assert.equal(fx.app.files.row("Projects/Kitchen/Space/peers.app.json")?.author, "human");

    // Two triggers added, enabled, with empty path on file trigger and exact P11 prompts.
    const updated = fx.app.registry.get(kitchenId)!;
    assert.equal(updated.def.needs_review, undefined);
    const notesTrigger = updated.def.triggers?.find((t) => t.id === "space-notes");
    const weeklyTrigger = updated.def.triggers?.find((t) => t.id === "space-weekly");
    assert.deepEqual(notesTrigger, {
      id: "space-notes",
      kind: "file_change",
      path: "",
      prompt: SPACE_NOTES_PROMPT,
      enabled: true,
    });
    assert.deepEqual(weeklyTrigger, {
      id: "space-weekly",
      kind: "schedule",
      every: "week",
      day: "mon",
      at: "08:00",
      fresh_thread: true,
      prompt: SPACE_WEEKLY_PROMPT,
      enabled: true,
    });

    // Setup conversation started with P12 first message and guide path, and brief includes the space paragraph.
    const thread = fx.app.conversations.view(body.thread_id)!;
    assert.equal(thread.origin, "setup");
    assert.equal(thread.title, "Build the space");
    const rawMsgs = await fx.engine.messages(body.thread_id);
    assert.match(rawMsgs[0]!.text, new RegExp(`Read the guide at ${fx.app.spaceGuidePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} first\\.`));
    assert.match(rawMsgs[0]!.text, /You have a space at Projects\/Kitchen\/Space\/index\.html\./);
    assert.match(rawMsgs[0]!.text, /data-from/);

    // Second call conflicts (409).
    const dup = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(kitchenId)}/space`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(dup.status, 409);

    // Pre-existing trigger id is not duplicated, and empty folder gets Overview.md attributed to owner.
    const emptyId = botFor(fx.app, "Projects/Empty");
    fx.app.registry.update(emptyId, {
      triggers: [{ id: "space-notes", kind: "file_change", path: "", prompt: "Custom prompt", enabled: false }],
    });
    await fx.app.giveSpace(emptyId);
    const emptyBot = fx.app.registry.get(emptyId)!;
    assert.equal(emptyBot.def.triggers?.filter((t) => t.id === "space-notes").length, 1);
    assert.equal(emptyBot.def.triggers?.find((t) => t.id === "space-notes")?.prompt, "Custom prompt");
    assert.equal(emptyBot.def.triggers?.filter((t) => t.id === "space-weekly").length, 1);
    assert.equal(fx.app.files.row("Projects/Empty/Overview.md")?.author, "human");
  } finally {
    await server.close();
    await fx.close();
  }
});

// ------------------------------------------------------------------ T7.13 space check and stale cards

function validSpaceHtml(opts: {
  kit?: { peers?: boolean; css?: boolean; js?: boolean };
  status?: string | null;
  cards?: string;
} = {}): string {
  const kit = { peers: true, css: true, js: true, ...opts.kit };
  const head = [
    kit.css ? '<link rel="stylesheet" href="_peers/kit.css">' : "",
    kit.peers ? '<script src="_peers/peers.js"></script>' : "",
    kit.js ? '<script src="_peers/kit.js"></script>' : "",
    opts.status !== null ? `<meta name="peers-status" content="${opts.status ?? "All on track."}">` : "",
  ].filter(Boolean).join("\n  ");
  const body = opts.cards ?? '<section class="pk-card" data-card="plan" data-from="Projects/Alpha/Plan.md"><h2>Launch plan</h2></section>';
  return `<!doctype html><html><head>${head}</head><body><main class="pk-space">${body}</main></body></html>`;
}

test("checkSpace reports every problem code with exact texts, decodes entities, reads titles, and detects stale vs fresh (T7.13)", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-space-check-"));
  try {
    writeFiles(root, {
      "Projects/Alpha/Plan.md": "# Plan\n",
      "Projects/Alpha/Notes.md": "# Notes\n",
      "Projects/Secret/Private.md": "# Private\n",
      "Projects/Alpha/Photo.png": "not a markdown page",
    });
    const times: Record<string, string> = {
      "Projects/Alpha/Space/index.html": "2026-11-10T10:00:00.000Z",
      "Projects/Alpha/Plan.md": "2026-11-10T09:00:00.000Z",
      "Projects/Alpha/Notes.md": "2026-11-10T11:00:00.000Z",
      "Projects/Secret/Private.md": "2026-11-10T08:00:00.000Z",
    };
    const deps = {
      canRead: (p: string) => p.startsWith("Projects/Alpha/"),
      updatedAt: (p: string) => times[p],
    };
    const app = { root: "Projects/Alpha/Space", entry: "Projects/Alpha/Space/index.html" };

    // 1. no-entry: missing
    const missing = checkSpace(root, app, deps);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.problems, [{ code: "no-entry", text: "The space has no page to open." }]);

    // 1b. no-entry: larger than 1 MB
    writeFiles(root, { "Projects/Alpha/Space/index.html": "x".repeat(1024 * 1024 + 1) });
    const huge = checkSpace(root, app, deps);
    assert.equal(huge.ok, false);
    assert.deepEqual(huge.problems, [{ code: "no-entry", text: "The space has no page to open." }]);

    // 2. no-kit: missing each of the three files
    for (const kit of [{ peers: false }, { css: false }, { js: false }]) {
      writeFiles(root, { "Projects/Alpha/Space/index.html": validSpaceHtml({ kit }) });
      const res = checkSpace(root, app, deps);
      assert.equal(res.ok, false);
      assert.ok(res.problems.some((p) => p.code === "no-kit" && p.text === "The page does not load Peers' kit."));
    }

    // 3. no-status: missing, empty, or > 200 chars
    for (const status of [null, "", "   ", "a".repeat(201)]) {
      writeFiles(root, { "Projects/Alpha/Space/index.html": validSpaceHtml({ status }) });
      const res = checkSpace(root, app, deps);
      assert.equal(res.ok, false);
      assert.ok(res.problems.some((p) => p.code === "no-status" && p.text === "The page has no status sentence."));
    }

    // 4. no-cards
    writeFiles(root, { "Projects/Alpha/Space/index.html": validSpaceHtml({ cards: "<p>No cards here.</p>" }) });
    const noCards = checkSpace(root, app, deps);
    assert.equal(noCards.ok, false);
    assert.deepEqual(noCards.problems, [{ code: "no-cards", text: "The page has no cards." }]);

    // 5. card-id: invalid characters and duplicate id
    writeFiles(root, {
      "Projects/Alpha/Space/index.html": validSpaceHtml({
        cards: [
          '<section data-card="Bad_Id" data-from="Projects/Alpha/Plan.md"><h2>Bad</h2></section>',
          '<section data-card="dup-1" data-from="Projects/Alpha/Plan.md"><h2>First</h2></section>',
          '<section data-card="dup-1" data-from="Projects/Alpha/Plan.md"><h2>Second</h2></section>',
        ].join("\n"),
      }),
    });
    const badIds = checkSpace(root, app, deps);
    assert.equal(badIds.ok, false);
    assert.ok(badIds.problems.some((p) => p.code === "card-id" && p.text === "The id Bad_Id has characters a card id cannot have."));
    assert.ok(badIds.problems.some((p) => p.code === "card-id" && p.text === "Two cards share the id dup-1." && p.card === "dup-1"));

    // 6. no-from
    writeFiles(root, {
      "Projects/Alpha/Space/index.html": validSpaceHtml({
        cards: '<section data-card="empty-from"><h2>Missing Sources</h2></section>',
      }),
    });
    const noFrom = checkSpace(root, app, deps);
    assert.equal(noFrom.ok, false);
    assert.deepEqual(noFrom.problems, [{ code: "no-from", text: "The card Missing Sources names no notes.", card: "empty-from" }]);

    // 7. from-missing (missing page and non-page file)
    writeFiles(root, {
      "Projects/Alpha/Space/index.html": validSpaceHtml({
        cards: '<section data-card="missing-note" data-from="Projects/Alpha/Ghost.md#Intro;Projects/Alpha/Photo.png"><h2>Ghost</h2></section>',
      }),
    });
    const fromMissing = checkSpace(root, app, deps);
    assert.equal(fromMissing.ok, false);
    assert.ok(fromMissing.problems.some((p) => p.code === "from-missing" && p.text === "Projects/Alpha/Ghost.md is not a page in the vault."));
    assert.ok(fromMissing.problems.some((p) => p.code === "from-missing" && p.text === "Projects/Alpha/Photo.png is not a page in the vault."));

    // 8. from-unread
    writeFiles(root, {
      "Projects/Alpha/Space/index.html": validSpaceHtml({
        cards: '<section data-card="secret" data-from="Projects/Secret/Private.md"><h2>Secret</h2></section>',
      }),
    });
    const fromUnread = checkSpace(root, app, deps);
    assert.equal(fromUnread.ok, false);
    assert.deepEqual(fromUnread.problems, [{ code: "from-unread", text: "The space may not read Projects/Secret/Private.md.", card: "secret" }]);

    // 9. Titles (data-title vs <h2> with stripped tags and 120-char cap), entity decoding, and fresh vs stale
    const longHeading = "H".repeat(150);
    writeFiles(root, {
      "Projects/Alpha/Space/index.html": validSpaceHtml({
        status: "Q &amp; A &quot;ready&quot; &#39;ok&#39; &lt;1&gt; &amp;lt; &nbsp;",
        cards: [
          `<section data-card='fresh-1' data-title='Budget &amp; &quot;Plan&quot; &#39;26&#39;' data-from="Projects/Alpha/Plan.md#Milestones"><h2>Ignored h2</h2></section>`,
          `<section data-card="stale-1" data-from="Projects/Alpha/Plan.md;Projects/Alpha/Notes.md"><h2><span>Weekly</span> <b>${longHeading}</b></h2></section>`,
        ].join("\n"),
      }),
    });
    const okRes = checkSpace(root, app, deps);
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.problems, []);
    assert.equal(okRes.built_at, "2026-11-10T10:00:00.000Z");
    assert.equal(okRes.status, `Q & A "ready" 'ok' <1> &lt; &nbsp;`);
    assert.equal(okRes.cards.length, 2);
    assert.deepEqual(okRes.cards[0], {
      id: "fresh-1",
      title: `Budget & "Plan" '26'`,
      from: ["Projects/Alpha/Plan.md#Milestones"],
      stale: false,
    });
    assert.equal(okRes.cards[1]!.id, "stale-1");
    assert.equal(okRes.cards[1]!.stale, true);
    assert.equal(okRes.cards[1]!.title.length, 120);
    assert.ok(okRes.cards[1]!.title.startsWith("Weekly HHH"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("both demo spaces pass checkSpace cleanly (T7.13)", async () => {
  const demoRoot = join(import.meta.dirname, "..", "examples", "vault");
  for (const folder of ["Projects/Website Relaunch", "Areas/Finances"]) {
    const sp = findSpace(demoRoot, { kind: "folder", path: folder });
    assert.ok(sp, `${folder} has a demo space`);
    const manifest = readManifest(demoRoot, sp.root);
    const fixed = "2026-11-27T00:00:00.000Z";
    const check = checkSpace(demoRoot, sp, {
      canRead: (p) => p.startsWith(`${sp.root}/`) || (manifest.reads ?? []).some((pat) => pat === `${folder}/**` && p.startsWith(`${folder}/`)),
      updatedAt: () => fixed,
    });
    assert.equal(check.ok, true, `${folder} demo space problems: ${JSON.stringify(check.problems)}`);
    assert.equal(check.cards.filter((c) => c.stale).length, 0);
    assert.ok(check.status && check.status.length > 0);
  }
});

test("cached space check re-runs on manifest reads change, note deletion, note creation, and stale edits; GET /api/bots/:id/space (T7.13)", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Alpha/Plan.md": "# Plan\n",
      "Projects/Other/Shared.md": "# Shared\n",
      "Projects/Alpha/Space/peers.app.json": JSON.stringify({
        name: "Alpha",
        entry: "index.html",
        space: true,
        reads: ["Projects/Alpha/**"],
      }),
      "Projects/Alpha/Space/index.html": validSpaceHtml({
        cards: [
          '<section data-card="plan" data-from="Projects/Alpha/Plan.md"><h2>Plan</h2></section>',
          '<section data-card="shared" data-from="Projects/Other/Shared.md"><h2>Shared</h2></section>',
          '<section data-card="later" data-from="Projects/Alpha/Later.md"><h2>Later</h2></section>',
        ].join("\n"),
      }),
    },
  });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    const alphaId = botFor(fx.app, "Projects/Alpha");
    const betaId = botFor(fx.app, "Projects/Other");

    // Initial check: Shared.md is unreadable (from-unread), Later.md is missing (from-missing).
    const r1 = fx.app.spaceReport(alphaId);
    assert.equal(r1.check.ok, false);
    assert.ok(r1.check.problems.some((p) => p.code === "from-unread"));
    assert.ok(r1.check.problems.some((p) => p.code === "from-missing"));
    assert.equal(r1.space.problems, 2);

    // 1. Manifest reads change -> cache invalidates and from-unread disappears.
    writeFileSync(
      join(fx.root, "Projects/Alpha/Space/peers.app.json"),
      JSON.stringify({ name: "Alpha", entry: "index.html", space: true, reads: ["Projects/Alpha/**", "Projects/Other/**"] }),
    );
    const r2 = fx.app.spaceReport(alphaId);
    assert.equal(r2.check.problems.some((p) => p.code === "from-unread"), false, "reads update clears from-unread");
    assert.equal(r2.check.problems.length, 1);

    // 2. Named note that was missing is created -> cache invalidates and space becomes ok.
    writeFileSync(join(fx.root, "Projects/Alpha/Later.md"), "# Later\n");
    const r3 = fx.app.spaceReport(alphaId);
    assert.equal(r3.check.ok, true, `creating Later.md makes space ok (${JSON.stringify(r3.check.problems)})`);
    assert.equal(r3.space.problems, 0);
    assert.equal(r3.check.cards.find((c) => c.id === "plan")?.stale, false);

    // 3. Editing Plan.md later than index.html marks the plan card stale; rebuilding index.html clears staleness.
    fx.clock.advance(60_000);
    writeFileSync(join(fx.root, "Projects/Alpha/Plan.md"), "# Plan\n\nUpdated.\n");
    fx.app.scan();
    const rStale = fx.app.spaceReport(alphaId);
    assert.equal(rStale.check.ok, true);
    assert.equal(rStale.check.cards.find((c) => c.id === "plan")?.stale, true);

    fx.clock.advance(60_000);
    writeFileSync(
      join(fx.root, "Projects/Alpha/Space/index.html"),
      validSpaceHtml({
        status: "Rebuilt after Plan update.",
        cards: [
          '<section data-card="plan" data-from="Projects/Alpha/Plan.md"><h2>Plan</h2></section>',
          '<section data-card="shared" data-from="Projects/Other/Shared.md"><h2>Shared</h2></section>',
          '<section data-card="later" data-from="Projects/Alpha/Later.md"><h2>Later</h2></section>',
        ].join("\n"),
      }),
    );
    fx.app.scan();
    const rFresh = fx.app.spaceReport(alphaId);
    assert.equal(rFresh.check.ok, true);
    assert.equal(rFresh.space.stale, 0);

    // 4. Named note is deleted -> cache invalidates and reports from-missing.
    rmSync(join(fx.root, "Projects/Alpha/Plan.md"));
    const r4 = fx.app.spaceReport(alphaId);
    assert.equal(r4.check.ok, false);
    assert.ok(r4.check.problems.some((p) => p.code === "from-missing" && p.text.includes("Projects/Alpha/Plan.md")));

    // Route GET /api/bots/:id/space: 200 for agent with space, 404 without space or unknown agent.
    const code = server.createPairingCode();
    const pairRes = await fetch(`http://127.0.0.1:${port}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code, name: "test" }),
    });
    const cookie = String(pairRes.headers.get("set-cookie")).split(";")[0]!;
    const okRoute = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(alphaId)}/space`, { headers: { cookie } });
    assert.equal(okRoute.status, 200);
    const payload = await okRoute.json() as { space: { ok: boolean; problems: number }; check: { problems: { code: string }[] } };
    assert.equal(payload.space.ok, false);
    assert.equal(payload.check.problems[0]?.code, "from-missing");

    const noSpaceRoute = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(betaId)}/space`, { headers: { cookie } });
    assert.equal(noSpaceRoute.status, 404);
    const unknownRoute = await fetch(`http://127.0.0.1:${port}/api/bots/bot-nope/space`, { headers: { cookie } });
    assert.equal(unknownRoute.status, 404);
  } finally {
    await server.close();
    await fx.close();
  }
});

// ------------------------------------------------------------------ T7.14 space versions and restore

test("SpaceVersions snapshots, deduplicates, prunes past 20, restores cleanly, preserves data/, and enforces size/symlink guards (T7.14)", () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-space-versions-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const logs: string[] = [];
  try {
    writeFiles(root, {
      "Projects/Alpha/Plan.md": "# Plan\n",
      "Projects/Alpha/Space/peers.app.json": JSON.stringify({ name: "Alpha", space: true, reads: ["Projects/Alpha/**"] }),
      "Projects/Alpha/Space/index.html": "<h1>v1</h1>",
      "Projects/Alpha/Space/extra.css": "body {}",
      "Projects/Alpha/Space/data/keep.csv": "amount\n42\n",
    });
    const clock = fixedClock("2026-11-10T10:00:00.000Z");
    const versions = new SpaceVersions(state, { now: () => clock.now(), log: (l) => logs.push(l) });
    const botId = "bot-alpha-1";
    const spaceRoot = "Projects/Alpha/Space";

    // 1. First snapshot succeeds and skips data/.
    const v1 = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: true });
    assert.equal(v1, 1);
    assert.ok(existsSync(join(state, "spaces", botId, "1", "files", "index.html")));
    assert.equal(existsSync(join(state, "spaces", botId, "1", "files", "data")), false, "data/ is skipped");

    // 2. No second snapshot without a change.
    const dup = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: true });
    assert.equal(dup, null);

    // 3. Twenty more changes -> 21st removes the 1st, keeping 20 newest-first.
    for (let i = 2; i <= 21; i++) {
      clock.advance(60_000);
      writeFileSync(join(root, spaceRoot, "index.html"), `<h1>v${i}</h1>`);
      const n = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: i % 2 === 0 });
      assert.equal(n, i);
    }
    const listed = versions.list(botId);
    assert.equal(listed.length, 20);
    assert.equal(listed[0]!.n, 21);
    assert.equal(listed[19]!.n, 2);
    assert.equal(existsSync(join(state, "spaces", botId, "1")), false, "version 1 pruned when 21st arrived");

    // 4. Restore brings a deleted file back, removes a newly added file, and leaves data/ alone.
    rmSync(join(root, spaceRoot, "extra.css"));
    writeFileSync(join(root, spaceRoot, "added.js"), "console.log('new');");
    writeFileSync(join(root, spaceRoot, "data", "keep.csv"), "amount\n99\n");
    const restored = versions.restore(botId, 2, root, spaceRoot);
    assert.equal(readFileSync(join(root, spaceRoot, "index.html"), "utf8"), "<h1>v2</h1>");
    assert.equal(readFileSync(join(root, spaceRoot, "extra.css"), "utf8"), "body {}");
    assert.equal(existsSync(join(root, spaceRoot, "added.js")), false, "new file removed on restore");
    assert.equal(readFileSync(join(root, spaceRoot, "data", "keep.csv"), "utf8"), "amount\n99\n", "data/ left alone");
    assert.ok(restored.files.includes("Projects/Alpha/Space/index.html"));
    assert.ok(restored.files.includes("Projects/Alpha/Space/added.js"));

    // 5. File over 2 MB gives no snapshot.
    writeFileSync(join(root, spaceRoot, "big.bin"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
    const over2mb = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: false });
    assert.equal(over2mb, null);
    assert.ok(logs.some((l) => /2 MB/.test(l)));
    rmSync(join(root, spaceRoot, "big.bin"));

    // 6. More than 200 files gives no snapshot.
    mkdirSync(join(root, spaceRoot, "many"), { recursive: true });
    for (let i = 0; i < 201; i++) writeFileSync(join(root, spaceRoot, "many", `f${i}.txt`), "x");
    const over200 = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: false });
    assert.equal(over200, null);
    assert.ok(logs.some((l) => /200 files/.test(l)));
    rmSync(join(root, spaceRoot, "many"), { recursive: true, force: true });

    // 7. Total size over 10 MB gives no snapshot.
    mkdirSync(join(root, spaceRoot, "heavy"), { recursive: true });
    const chunk = Buffer.alloc(1_500_000, 66);
    for (let i = 0; i < 8; i++) writeFileSync(join(root, spaceRoot, "heavy", `c${i}.bin`), chunk);
    const over10mb = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: false });
    assert.equal(over10mb, null);
    assert.ok(logs.some((l) => /10 MB/.test(l)));
    rmSync(join(root, spaceRoot, "heavy"), { recursive: true, force: true });

    // 8. Symbolic link in the folder gives no snapshot, and restore refuses and changes nothing.
    writeFileSync(join(root, spaceRoot, "index.html"), "<h1>keep-me</h1>");
    symlinkSync(join(root, "Projects/Alpha/Plan.md"), join(root, spaceRoot, "escape.md"));
    const withLink = versions.snapshot(botId, root, spaceRoot, { author: "Alpha", ok: false });
    assert.equal(withLink, null);
    assert.ok(logs.some((l) => /symbolic link/.test(l)));
    assert.throws(
      () => versions.restore(botId, 2, root, spaceRoot),
      (err: unknown) => err instanceof SpaceError && err.status === 400,
    );
    assert.equal(readFileSync(join(root, spaceRoot, "index.html"), "utf8"), "<h1>keep-me</h1>", "restore changed nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VaultApp space version hook, createSpace snapshot, restore as owner, and HTTP routes (T7.14)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "peers-space-hook-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  writeFiles(root, {
    "Projects/Kitchen/Notes.md": "# Kitchen\n\nBudget $15,000.\n",
    "Projects/Other/Notes.md": "# Other\n",
  });
  const clock = fixedClock("2026-11-10T10:00:00.000Z");
  const { ManualWatcher } = await import("../src/vault/watch.ts");
  const { DemoEngine } = await import("../src/vault/engine.ts");
  const { VaultApp } = await import("../src/vault/app.ts");
  const watcher = new ManualWatcher();
  const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
  const app = await VaultApp.open({
    root, stateDir: state, clock, engine, watcher, appSandbox: "none", spaceSnapshotMs: 30,
  });
  app.startWatching();
  const server = new VaultServer(app, { port: 0 });
  const port = await server.listen();
  try {
    const kitchenId = botFor(app, "Projects/Kitchen");
    const otherId = botFor(app, "Projects/Other");

    // giveSpace takes Version 1 immediately.
    await app.giveSpace(kitchenId);
    const vAfterCreate = app.listSpaceVersions(kitchenId).versions;
    assert.equal(vAfterCreate.length, 1);
    assert.equal(vAfterCreate[0]!.n, 1);
    assert.equal(vAfterCreate[0]!.ok, true);
    assert.equal(vAfterCreate[0]!.author, "You");
    const v1Html = readFileSync(join(root, "Projects/Kitchen/Space/index.html"), "utf8");

    // An edit attributed to the agent schedules the debounced snapshot and records Version 2.
    await app.send({ botId: kitchenId, text: "Update the space" });
    await engine.idle();
    clock.advance(5_000);
    writeFileSync(join(root, "Projects/Kitchen/Space/index.html"), "<h1>broken agent edit</h1>");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      watcher.emit("Projects/Kitchen/Space/index.html");
      t.mock.timers.tick(29);
      assert.equal(app.listSpaceVersions(kitchenId).versions.length, 1, "snapshot waits for the debounce");
      t.mock.timers.tick(1);
    } finally {
      t.mock.timers.reset();
    }

    const vAfterEdit = app.listSpaceVersions(kitchenId).versions;
    assert.equal(vAfterEdit.length, 2);
    assert.equal(vAfterEdit[0]!.n, 2);
    assert.equal(vAfterEdit[0]!.ok, false);
    assert.equal(vAfterEdit[0]!.author, "Kitchen");

    // Routes: GET /versions, POST /restore (200 and 404 for unknown version / unknown space).
    const code = server.createPairingCode();
    const pairRes = await fetch(`http://127.0.0.1:${port}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ code, name: "test" }),
    });
    const cookie = String(pairRes.headers.get("set-cookie")).split(";")[0]!;
    const headers = { cookie, "x-peers": "1", "content-type": "application/json" };

    const listRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(kitchenId)}/space/versions`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json() as { versions: { n: number; ok: boolean }[] };
    assert.deepEqual(listBody.versions.map((v) => v.n), [2, 1]);

    const noSpaceRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(otherId)}/space/versions`, { headers: { cookie } });
    assert.equal(noSpaceRes.status, 404);

    const missingVerRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(kitchenId)}/space/restore`, {
      method: "POST", headers, body: JSON.stringify({ n: 99 }),
    });
    assert.equal(missingVerRes.status, 404);

    clock.advance(5_000);
    const restoreRes = await fetch(`http://127.0.0.1:${port}/api/bots/${encodeURIComponent(kitchenId)}/space/restore`, {
      method: "POST", headers, body: JSON.stringify({ n: 1 }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = await restoreRes.json() as { n: number; versions: { n: number; ok: boolean }[]; check: { ok: boolean } };
    assert.equal(restoreBody.n, 3);
    assert.equal(restoreBody.check.ok, true);
    assert.deepEqual(restoreBody.versions.map((v) => v.n), [3, 2, 1]);
    assert.equal(readFileSync(join(root, "Projects/Kitchen/Space/index.html"), "utf8"), v1Html);
    assert.equal(app.files.row("Projects/Kitchen/Space/index.html")?.author, "human");
  } finally {
    await server.close();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findSpace skips non-regular peers.app.json entries such as directories or symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "peers-findspace-nonreg-"));
  try {
    writeFiles(root, {
      "Projects/Alpha/RealManifest.json": JSON.stringify({ space: true }),
      "Projects/Alpha/C-Real/peers.app.json": JSON.stringify({ space: true }),
      "Projects/Alpha/C-Real/index.html": "<h1>Real</h1>",
    });
    mkdirSync(join(root, "Projects/Alpha/A-DirManifest/peers.app.json"), { recursive: true });
    mkdirSync(join(root, "Projects/Alpha/B-LinkManifest"), { recursive: true });
    symlinkSync(
      join(root, "Projects/Alpha/RealManifest.json"),
      join(root, "Projects/Alpha/B-LinkManifest/peers.app.json"),
    );

    assert.deepEqual(findSpace(root, { kind: "folder", path: "Projects/Alpha" }), {
      root: "Projects/Alpha/C-Real",
      entry: "Projects/Alpha/C-Real/index.html",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SpaceVersions.restore preserves hidden and untracked files, and restoreSpaceVersion saves un-snapshotted edits first", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Kitchen/Notes.md": "# Kitchen\n",
    },
  });
  try {
    const kitchenId = botFor(fx.app, "Projects/Kitchen");
    await fx.app.giveSpace(kitchenId);
    const spaceRoot = "Projects/Kitchen/Space";
    const v1Html = readFileSync(join(fx.root, spaceRoot, "index.html"), "utf8");

    // Place hidden files, hidden directory, and credential-like file inside the space folder.
    writeFiles(fx.root, {
      [`${spaceRoot}/.DS_Store`]: "finder-meta",
      [`${spaceRoot}/.cache/state.json`]: "{\"ok\":true}",
      [`${spaceRoot}/credentials.json`]: "{\"secret\":true}",
      [`${spaceRoot}/index.html`]: "<h1>unsaved broken edits</h1>",
    });

    // Restoring v1 must snapshot the unsaved broken edits first (as v2), then restore v1 (as v3),
    // while leaving hidden and untracked files intact.
    const res = fx.app.restoreSpaceVersion(kitchenId, 1);
    assert.deepEqual(res.versions.map((v) => v.n), [3, 2, 1]);
    assert.equal(res.versions[1]!.ok, false, "unsaved broken edits were saved as v2 before restoring");
    assert.equal(readFileSync(join(fx.root, spaceRoot, "index.html"), "utf8"), v1Html);
    assert.equal(readFileSync(join(fx.root, spaceRoot, ".DS_Store"), "utf8"), "finder-meta");
    assert.equal(readFileSync(join(fx.root, spaceRoot, ".cache/state.json"), "utf8"), "{\"ok\":true}");
    assert.equal(readFileSync(join(fx.root, spaceRoot, "credentials.json"), "utf8"), "{\"secret\":true}");

    // Restoring when the current folder cannot be snapshotted (>2 MB file) refuses instead of dropping edits.
    writeFileSync(join(fx.root, spaceRoot, "index.html"), "<h1>keep-me-safe</h1>");
    writeFileSync(join(fx.root, spaceRoot, "huge.bin"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
    assert.throws(
      () => fx.app.restoreSpaceVersion(kitchenId, 1),
      (err: unknown) => (err as { status?: number }).status === 400,
    );
    assert.equal(readFileSync(join(fx.root, spaceRoot, "index.html"), "utf8"), "<h1>keep-me-safe</h1>");
  } finally {
    await fx.close();
  }
});

test("giveSpace rolls back starter files, Overview.md, snapshot, and triggers when conversations.start fails, allowing clean retry", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Empty/placeholder.txt": "hello\n",
    },
  });
  try {
    const emptyId = botFor(fx.app, "Projects/Empty");
    const origStart = fx.app.conversations.start.bind(fx.app.conversations);
    let failOnce = true;
    fx.app.conversations.start = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("engine offline");
      }
      return origStart(...args);
    };

    await assert.rejects(() => fx.app.giveSpace(emptyId), /engine offline/);

    // Starter folder, freshly created Overview.md, initial snapshot, and triggers were all rolled back.
    assert.equal(existsSync(join(fx.root, "Projects/Empty/Space")), false);
    assert.equal(existsSync(join(fx.root, "Projects/Empty/Overview.md")), false);
    assert.equal(fx.app.spaceVersions.list(emptyId).length, 0);
    assert.equal(findSpace(fx.root, fx.app.requireBot(emptyId)), null);
    assert.equal(fx.app.requireBot(emptyId).def.triggers?.some((t) => t.id === "space-notes" || t.id === "space-weekly"), false);

    // Retrying giveSpace succeeds cleanly and creates version 1 and both triggers.
    const retried = await fx.app.giveSpace(emptyId);
    assert.equal(retried.space.root, "Projects/Empty/Space");
    assert.equal(existsSync(join(fx.root, "Projects/Empty/Space/index.html")), true);
    assert.equal(existsSync(join(fx.root, "Projects/Empty/Overview.md")), true);
    assert.deepEqual(fx.app.spaceVersions.list(emptyId).map((v) => v.n), [1]);
    assert.ok(fx.app.requireBot(emptyId).def.triggers?.some((t) => t.id === "space-notes"));
    assert.ok(fx.app.requireBot(emptyId).def.triggers?.some((t) => t.id === "space-weekly"));
  } finally {
    await fx.close();
  }
});
