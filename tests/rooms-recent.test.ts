import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE_FILES, makeVault } from "./helpers.ts";

type Change = { path: string; kind: string; created: boolean; author: string };
type Home = { changes: Change[]; recent_notes?: Change[] };

test("#24: independently bound recent notes and files after hidden paths and the viewer's seen hashes", async () => {
  const files: Record<string, string> = { ...BASE_FILES };
  for (let n = 0; n < 85; n++) {
    const i = String(n).padStart(2, "0");
    files[`Hidden/${i}.org`] = "Hidden";
    files[`Boards/${i}/index.html`] = "Entry";
    if (n < 33) files[`Notes/${i}.${["org", "md", "markdown"][n % 3]}`] = "A note";
  }
  const fx = await makeVault({ files });
  try {
    const { app } = fx;
    app.updateLayout({ ...app.layout, hidden: ["Hidden"] });
    const owner = app.primaryOwnerId, member = app.createUser("Jo", "member").id;
    const home = (id: string) => app.today(id, { rooms: true }) as Home;
    app.db.exec(`
      DELETE FROM vault_user_seen WHERE path LIKE 'Hidden/%' OR path LIKE 'Boards/%' OR path LIKE 'Notes/%';
      UPDATE vault_files SET updated_at = CASE
        WHEN path LIKE 'Hidden/%' THEN '2026-12-10T12:00:00Z'
        WHEN path LIKE 'Boards/%' THEN '2026-12-09T12:00:00Z'
        WHEN path LIKE 'Notes/%' THEN '2026-12-08T12:00:00Z'
        ELSE '2026-12-07T12:00:00Z' END;
    `);
    const first = home(owner);
    assert.equal(first.changes.length, 30);
    assert.ok(first.changes.every(c => c.path.startsWith("Boards/")));
    assert.equal(first.changes[0]!.path, "Boards/00/index.html");
    assert.equal(first.recent_notes?.length, 30);
    assert.ok(first.recent_notes.every(c => c.kind === "page" && c.path.startsWith("Notes/") && c.created));
    assert.equal(first.recent_notes[0]!.path, "Notes/00.org");
    assert.equal(first.recent_notes.at(-1)!.path, "Notes/29.markdown");
    assert.deepEqual(home(owner).recent_notes, first.recent_notes);
    assert.equal(home(member).recent_notes?.[0]?.path, "Notes/00.org");
    assert.ok(app.markSeen("Notes/00.org", undefined, member));
    const next = home(member);
    assert.equal(next.recent_notes?.[0]?.path, "Notes/01.md");
    assert.equal(next.recent_notes?.at(-1)?.path, "Notes/30.org");
    assert.deepEqual(home(owner).recent_notes, first.recent_notes);
    assert.ok(!("recent_notes" in app.today(member)));
  } finally { await fx.close(); }
});

test("#24: keep other files in a mixed sample and omit the switch for a single list", async () => {
  const fx = await makeVault({ files: { ...BASE_FILES, "Board/theme.css": "p {}", "Brief.org": "Launch" } });
  try {
    const { app } = fx;
    const home = () => app.today(app.primaryOwnerId, { rooms: true }) as Home;
    app.files.seeAll();
    app.db.exec("DELETE FROM vault_user_seen WHERE path='Board/theme.css'");
    assert.deepEqual(home().changes.map(c => c.path), ["Board/theme.css"]);
    assert.equal(home().recent_notes, undefined);
    app.db.exec("UPDATE vault_user_seen SET hash='old' WHERE path='Brief.org'");
    const both = home();
    assert.equal(both.changes.length, 2);
    assert.deepEqual(both.recent_notes, both.changes.filter(c => c.path === "Brief.org"));
    assert.equal(both.recent_notes?.[0]?.created, false);
    assert.ok(app.markSeen("Board/theme.css"));
    assert.deepEqual(home().changes.map(c => c.path), ["Brief.org"]);
    assert.equal(home().recent_notes, undefined);
    assert.ok(app.markSeen("Brief.org"));
    assert.deepEqual(home().changes, []);
  } finally { await fx.close(); }
});
