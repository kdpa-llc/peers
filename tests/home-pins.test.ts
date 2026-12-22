import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { VaultServer } from "../src/vault/server.ts";
import { makeVault } from "./helpers.ts";

const page = "Projects/Alpha/Plan.md";
const clip = "Inbox/Clip.md";
const board = "Week/Entries/desk.html";
const pin = (path: string, pinned = true) => ({ path, pinned });

test("#27 only the reader can set their Home pins, without changing files, unread status or legacy responses", async () => {
  const fx = await makeVault();
  const { app } = fx;
  const server = new VaultServer(app, { port: 0 });
  const url = "http://127.0.0.1:" + await server.listen();
  const endpoint = url + "/api/home/pins";
  const post = (cookie: string, body: unknown, target = endpoint) => fetch(target, {
    method: "POST", headers: { "content-type": "application/json", "x-peers": "1", cookie },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const pair = async (id: string) => {
    const res = await post("", { code: server.createPairingCode(id), name: "Phone" }, url + "/api/pair");
    assert.equal(res.status, 200);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };
  const get = async (cookie: string, target: string) => {
    const response = await fetch(url + target, { headers: { cookie }, signal: AbortSignal.timeout(8000) });
    assert.equal(response.status, 200);
    return await response.json() as { home_pins?: string[]; today?: { home_pins: string[] } };
  };
  try {
    const reader = app.createUser("Reader", "member");
    const own = await pair(app.primaryOwnerId);
    const member = await pair(reader.id);
    const other = await pair(reader.id);
    const before = readFileSync(join(fx.root, page));
    const seenBefore = app.files.unseen(50, reader.id);
    assert.equal((await post("", pin(page))).status, 401);
    for (const invalid of [{ ...pin(page), user_id: app.primaryOwnerId }, { path: page }, { path: page, pinned: "false" }]) {
      assert.equal((await post(member, invalid)).status, 400);
    }
    assert.deepEqual(await (await post(member, pin(page))).json(), { home_pins: [page] });
    assert.deepEqual(await (await post(member, pin(clip))).json(), { home_pins: [clip, page] });
    assert.deepEqual(await (await post(member, pin(page))).json(), { home_pins: [clip, page] });
    assert.deepEqual((await get(other, "/api/state?rooms=pins")).home_pins, [clip, page]);
    assert.deepEqual((await get(other, "/api/state?rooms=home")).today?.home_pins, [clip, page]);
    assert.deepEqual((await get(other, "/api/today?rooms=1")).home_pins, [clip, page]);
    assert.equal((await get(other, "/api/today")).home_pins, undefined);
    assert.equal((await get(other, "/api/state")).home_pins, undefined);
    assert.deepEqual((await get(own, "/api/today?rooms=1")).home_pins, []);
    assert.deepEqual(await (await post(other, pin(page, false))).json(), { home_pins: [clip] });
    assert.deepEqual(await (await post(member, pin(page, false))).json(), { home_pins: [clip] });
    assert.deepEqual(app.files.unseen(50, reader.id), seenBefore);
    assert.deepEqual(readFileSync(join(fx.root, page)), before);
    assert.equal(app.db.prepare("SELECT count(*) n FROM vault_home_pins").get()!.n, 1);
    assert.deepEqual(app.homePins.list(app.primaryOwnerId), []);
  } finally { await server.close(); await fx.close(); }
});

test("#27 only visible real notes and exact dashboard entries qualify, including after a layout change", async () => {
  const fx = await makeVault({ files: {
    [board]: "<!doctype html><h1>One</h1>",
    "Week/Other.html": "Not the entry",
    "Week/peers.app.json": JSON.stringify({ entry: "Entries/desk.html" }),
    "Loose.html": "Not an app folder",
    "Cards/peers.app.json": JSON.stringify({ space: true, entry: "board.openui" }),
    "Cards/board.openui": "Title()",
    "Secret/Hidden.org": "* Private",
    "One/Brief.markdown": "Note",
    "One/binary.pdf": "file",
    [page]: "OK",
  } });
  try {
    const { app, root } = fx;
    const id = app.primaryOwnerId;
    const set = (path: string) => app.homePins.set(id, pin(path));
    app.updateLayout({ ...app.layout, hidden: ["Secret"] });
    symlinkSync(join(root, page), join(root, "Link.md"));
    for (const path of ["Link.md", "Secret/Hidden.org", "../escape.md", "One/binary.pdf", "Loose.html",
      "Week/Other.html", "Inbox/Gone.md", ".peers/layout.json", "/vault/" + page, "Week/Entries/./desk.html"]) {
      assert.throws(() => set(path), /unavailable/, path);
    }
    assert.deepEqual(set("Cards/board.openui"), ["Cards/board.openui"]);
    set("One/Brief.markdown");
    assert.deepEqual(set(board), [board, "One/Brief.markdown", "Cards/board.openui"]);
    assert.deepEqual(set(page).slice(0, 2), [page, board]);
    app.updateLayout({ ...app.layout, hidden: ["Secret", "**/desk.html", "One"] });
    rmSync(join(root, page));
    symlinkSync(join(root, "One/Brief.markdown"), join(root, page));
    assert.deepEqual(app.homePins.list(id), ["Cards/board.openui"]);
    writeFileSync(join(root, "Cards/peers.app.json"), JSON.stringify({ entry: "changed.html" }));
    assert.deepEqual(app.homePins.list(id), []);
    assert.deepEqual(app.today(id, { rooms: true }).home_pins, []);
  } finally { await fx.close(); }
});

test("#27 pins follow explicit moves literally and do not attach to a replacement after deletion", async () => {
  const dir = "W🍎%_";
  const fx = await makeVault({ files: { [dir + "/Plan.org"]: "OK", "W🍎xy/Plan.org": "Keep" } });
  try {
    const { app } = fx;
    const ids = [app.primaryOwnerId, app.createUser("Reader").id];
    for (const id of ids) {
      app.homePins.set(id, pin(dir + "/Plan.org"));
      app.homePins.set(id, pin("W🍎xy/Plan.org"));
    }
    app.moveFile(dir, "Elsewhere");
    for (const id of ids) assert.deepEqual(app.homePins.list(id), ["W🍎xy/Plan.org", "Elsewhere/Plan.org"]);
    app.moveFile("Elsewhere/Plan.org", "Next.org");
    for (const id of ids) assert.deepEqual(app.homePins.list(id), ["W🍎xy/Plan.org", "Next.org"]);
    app.deleteFile("Next.org");
    writeFileSync(join(fx.root, "Next.org"), "* New");
    for (const id of ids) assert.deepEqual(app.homePins.list(id), ["W🍎xy/Plan.org"]);
  } finally { await fx.close(); }
});

test("#27 the ninth pin cannot displace an existing shortcut, unavailable paths free their slots", async () => {
  const files = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i + ".md", "# Page"]));
  const fx = await makeVault({ files });
  try {
    const { app } = fx;
    const set = (path: string) => app.homePins.set(app.primaryOwnerId, pin(path));
    const initial = Object.keys(files).slice(0, 8);
    for (const path of initial) set(path);
    assert.throws(() => set("8.md"), /eight pins/);
    assert.deepEqual(set("2.md"), initial.reverse());
    rmSync(join(fx.root, "4.md"));
    assert.deepEqual(set("8.md"), ["8.md", ...initial.filter(p => p !== "4.md")]);
  } finally { await fx.close(); }
});
