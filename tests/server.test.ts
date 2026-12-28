/** The vault HTTP server's guards (TECHNICAL.md §13). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createECDH, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultApp } from "../src/vault/app.ts";
import { buildT3Links, DemoEngine, type BotEngine, type T3OpenLinks } from "../src/vault/engine.ts";
import { VaultServer } from "../src/vault/server.ts";
import { loadSettings, t3SameHostnameWarning } from "../src/vault/state.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { Store } from "../web/lib/store.ts";
import { BASE_FILES, fixedClock, makeVault, writeFiles, type Fixture } from "./helpers.ts";

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Res> {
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

async function withServer(fn: (port: number, server: VaultServer, root: string, fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await makeVault();
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    await fn(port, server, fx.root, fx);
  } finally {
    await server.close();
    await fx.close();
  }
}

async function pair(port: number, server: VaultServer, userId?: string): Promise<string> {
  const code = server.createPairingCode(userId);
  const r = await call(port, "/api/pair", {
    method: "POST", headers: { "content-type": "application/json", "x-peers": "1" }, body: JSON.stringify({ code, name: "test" }),
  });
  assert.equal(r.status, 200);
  const cookie = String(r.headers["set-cookie"]);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  return cookie.split(";")[0]!;
}

test("#40: a stale quiet hours window rejects the whole patch and returns this reader's current hours", async () => {
  await withServer(async (port, server, _root, { app }) => {
    const user = app.createUser("Taylor", "member");
    const cookie = await pair(port, server, user.id);
    const patch = (data: unknown) => call(port, "/api/push/prefs", {
      method: "PATCH", headers: { cookie, "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify(data),
    });
    const old = { from: "20:00", to: "06:30", tz: "Europe/Berlin" };
    const next = { ...old, tz: "America/Los_Angeles" };
    assert.equal((await patch({ quiet: old, if_quiet: null })).status, 200);
    assert.equal((await patch({ quiet: next })).status, 409, "a legacy tab cannot silently move the zone");
    assert.equal((await patch({ quiet: next, if_quiet: old })).status, 200);
    for (const expected of [null, old, { ...next, to: "06:45" }, { ...next, from: "20:15" }]) {
      const stale = await patch({ quiet: null, if_quiet: expected, replies: false });
      assert.equal(stale.status, 409);
      assert.deepEqual(JSON.parse(stale.body).quiet, next);
      assert.equal(app.push.getPrefs(user.id).replies, true);
    }
    assert.equal((await patch({ quiet: null, if_quiet: {} })).status, 400);
    assert.equal((await patch({ quiet: null, if_quiet: next })).status, 200);
    const cleared = await patch({ quiet: old, if_quiet: next });
    assert.equal(cleared.status, 409);
    assert.equal(JSON.parse(cleared.body).quiet, null);
    assert.equal(app.push.getPrefs(user.id).quiet, null);
  });
});

test("#5: a pre-update tab cannot restore a trigger or overwrite an incoming definition", async () => {
  await withServer(async (port, server, _root, { app }) => {
    const cookie = await pair(port, server);
    const id = app.registry.vaultBot().def.id;
    const path = `/api/bots/${id}`;
    const patch = (change: unknown) => call(port, path, {
      method: "PATCH", headers: { cookie, "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify(change),
    });
    const triggers = [{ id: "daily", kind: "schedule", every: "day", at: "09:00", prompt: "Check", enabled: true }];
    const version = app.botDetail(id).version;
    const added = await patch({ triggers, if_version: version });
    assert.equal(added.status, 200);
    const removed = await patch({ triggers: [], if_version: JSON.parse(added.body).version });
    assert.equal(removed.status, 200);
    assert.equal((await patch({ triggers })).status, 409);
    assert.equal((await patch({ triggers, if_version: JSON.parse(added.body).version })).status, 409);
    assert.deepEqual(app.botDetail(id).def.triggers, []);
    const file = app.registry.defFile(id);
    const arriving = JSON.stringify({ ...app.requireBot(id).def, name: "Edited elsewhere", triggers });
    writeFileSync(file, arriving);
    assert.equal((await patch({ color: "teal" })).status, 409);
    assert.equal(readFileSync(file, "utf8"), arriving);
  });
});

test("#5: instructions can only replace the version the owner saw", async () => {
  await withServer(async (port, server, _root, { app }) => {
    const id = app.registry.vaultBot().def.id;
    const first = await pair(port, server);
    const second = await pair(port, server, app.createUser("Taylor", "owner").id);
    const edit = (cookie: string, instructions: string, if_version?: string) => call(port, `/api/bots/${id}`, {
      method: "PATCH", headers: { cookie, "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ instructions, if_version }),
    });
    const before = app.botDetail(id).version;
    const saved = await edit(second, "Keep the dates", before);
    assert.equal(saved.status, 200);
    assert.equal((await edit(first, "Discard dates")).status, 409);
    assert.equal((await edit(first, "", before)).status, 409);
    assert.equal(app.botDetail(id).def.instructions, "Keep the dates");
    assert.equal((await edit(first, "", JSON.parse(saved.body).version)).status, 200);
    assert.equal(app.botDetail(id).def.instructions, "");
  });
});

test("#38, #11: memory edits preserve intervening agent additions, changes and deletions", async () => {
  await withServer(async (port, server, _root, fx) => {
    const { app } = fx;
    const agent = app.registry.byPath("Projects/Alpha")!;
    const id = agent.def.id;
    const path = `/api/bots/${id}/memory`;
    const file = app.registry.memoryFile(agent);
    const owner = await pair(port, server);
    const member = await pair(port, server, app.createUser("Taylor", "member").id);
    const read = async (cookie = owner) => JSON.parse((await call(port, path, { headers: { cookie } })).body);
    const put = (text: string, if_version?: string, cookie = owner) => call(port, path, {
      method: "PUT", headers: { cookie, "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ text, if_version }),
    });
    const before = await read();
    assert.equal(before.text, "");
    assert.equal(typeof before.version, "string");
    assert.equal((await put("Old tab")).status, 409);
    assert.equal((await put("Denied", before.version, member)).status, 403);
    assert.equal((await put("Other agent", app.memory(app.registry.vaultBot().def.id).version)).status, 409);
    assert.ok(!existsSync(file));
    const first = await put("# Memory\n", before.version);
    assert.equal(first.status, 200);
    const initial = JSON.parse(first.body);
    assert.notEqual(initial.version, before.version);
    await app.send({ botId: id, text: "Remember that dates use local time" });
    await fx.settle();
    const learned = await read();
    assert.match(learned.text, /dates use local time/);
    assert.equal((await put("Old draft", initial.version)).status, 409);
    assert.equal((await put("Still old", before.version)).status, 409);
    assert.equal(readFileSync(file, "utf8"), learned.text);
    const shared = await read(member);
    assert.equal(shared.text, learned.text);
    assert.equal(shared.version, undefined);
    writeFileSync(file, "Updated on disk");
    assert.equal((await put("Late", learned.version)).status, 409);
    assert.equal(readFileSync(file, "utf8"), "Updated on disk");
    const last = await read();
    rmSync(file);
    assert.equal((await put("Stale restore", last.version)).status, 409);
    assert.ok(!existsSync(file));
    assert.equal((await put("", (await read()).version)).status, 200);
    assert.notEqual((await read()).version, before.version, "empty file and absent file are distinct");
    chmodSync(file, 0o600);
    assert.equal((await put("New memory", (await read()).version)).status, 200);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const fresh = await read();
    rmSync(file);
    symlinkSync(join(fx.root, "Welcome.md"), file);
    assert.equal((await call(port, path, { headers: { cookie: owner } })).status, 403);
    assert.equal((await put("New text", fresh.version)).status, 403);
    assert.equal(readFileSync(join(fx.root, "Welcome.md"), "utf8"), BASE_FILES["Welcome.md"]);
  });
});

test("Morning brief settings default off, persist, and are owner-only", async () => {
  await withServer(async (port, server, _root, fx) => {
    const owner = await pair(port, server);
    const member = await pair(port, server, fx.app.createUser("Bob", "member").id);
    const get = async (cookie: string) => JSON.parse((await call(port, "/api/state", { headers: { cookie } })).body).settings;
    const patch = (cookie: string, brief: unknown) => call(port, "/api/settings", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json", "x-peers": "1", origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ brief }),
    });
    assert.deepEqual((await get(owner)).brief, { enabled: false, at: "07:00" });
    assert.equal("brief" in JSON.parse(readFileSync(join(fx.state, "settings.json"), "utf8")), false);
    assert.equal("brief" in await get(member), false);
    const brief = { enabled: true, at: "06:30" };
    assert.equal((await patch(member, brief)).status, 403);
    for (const bad of [null, [], {}, { enabled: "true", at: "07:00" }, { enabled: true, at: "7:00" }, { enabled: true, at: "24:00" }]) {
      assert.equal((await patch(owner, bad)).status, 400);
    }
    assert.equal((await patch(owner, brief)).status, 200);
    assert.deepEqual(loadSettings(fx.state, { ...fx.app.settings, brief: undefined }).brief, brief);
    assert.deepEqual((await get(owner)).brief, brief);
    assert.equal("brief" in await get(member), false);
  });
});

test("#12: only an owner can write or read the morning brief conversation and its run", async () => {
  await withServer(async (port, server, root, fx) => {
    const owner = await pair(port, server);
    const member = await pair(port, server, fx.app.createUser("Bob", "member").id);
    const botId = fx.app.registry.vaultBot().def.id;
    const get = (cookie: string, path: string) => call(port, path, { headers: { cookie } });
    const write = (cookie: string) => call(port, "/api/brief/write", {
      method: "POST", headers: { cookie, "x-peers": "1", origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(JSON.parse((await write(owner)).body).status, "off");
    assert.equal((await write(member)).status, 403);
    writeFiles(root, { "New fact.md": "# Ready\n" });
    fx.app.scan();
    fx.app.updateSettings({ brief: { enabled: true, at: "07:00" } });
    assert.equal(JSON.parse((await write(owner)).body).status, "started");
    await fx.settle();
    await fx.app.morningBrief.tick();
    const brief = fx.app.morningBrief.today()!;
    assert.deepEqual(JSON.parse((await get(owner, "/api/today")).body).brief, brief);
    assert.equal("brief" in JSON.parse((await get(member, "/api/today")).body), false);
    const thread = `/api/threads/${brief.thread_id}`;
    assert.equal((await get(owner, thread)).status, 200);
    assert.equal((await get(member, thread)).status, 404);
    const list = `/api/bots/${botId}/threads`;
    assert.deepEqual(JSON.parse((await get(member, list)).body).threads, []);
    assert.equal(JSON.parse((await get(owner, list)).body).threads[0].unread, false);
    const runs = `/api/runs?bot=${botId}`;
    const run = JSON.parse((await get(owner, runs)).body).runs[0];
    assert.equal(run.origin, "brief");
    assert.deepEqual(JSON.parse((await get(member, runs)).body).runs, []);
    assert.equal((await get(member, `/api/runs/${run.run_id}`)).status, 404);
    assert.equal(JSON.parse((await write(owner)).body).status, "already");
    fx.app.updateSettings({ brief: { enabled: false, at: "07:00" } });
    assert.equal("brief" in JSON.parse((await get(owner, "/api/today")).body), false);
  });
});

test("#12: archive settled brief conversations and protect a brief still on its way", async () => {
  await withServer(async (port, server, root, fx) => {
    const owner = await pair(port, server);
    const member = await pair(port, server, fx.app.createUser("Bob", "member").id);
    const bot = fx.app.registry.vaultBot();
    const archive = (id: string, cookie = owner) => call(port, `/api/threads/${id}/archive`, {
      method: "POST", headers: { cookie, "x-peers": "1", origin: `http://127.0.0.1:${port}` },
    });
    const get = (path: string) => call(port, path, { headers: { cookie: owner } });
    const runtime = fx.engine as unknown as {
      reply(thread: { state: string }, text: string): void;
      emit(thread: { state: string }): void;
    };
    const reply = runtime.reply.bind(runtime);
    fx.app.updateSettings({ tz: "UTC", brief: { enabled: true, at: "07:00" } });
    for (const state of ["working", "waiting", "failed", "idle"]) {
      fx.clock.advance(86_400_000);
      writeFiles(root, { [`Fact ${state}.md`]: `# Fact ${state}\n` });
      fx.app.scan();
      runtime.reply = state === "working" || state === "waiting" ? (thread) => {
        thread.state = state;
        runtime.emit(thread);
      } : reply;
      if (state === "failed") fx.engine.failNext = "Scripted failure";
      const previous = new Set(fx.app.conversations.all().map((thread) => thread.id));
      assert.equal(await fx.app.morningBrief.start(true), "started");
      await fx.settle();
      await fx.app.morningBrief.tick();
      const thread = fx.app.conversations.all().find((item) => !previous.has(item.id));
      assert.ok(thread);
      assert.equal(thread.state, state);
      assert.equal((await archive(thread.id, member)).status, 404);
      assert.equal((await archive(thread.id)).status, state === "working" ? 409 : 200);
      assert.equal(fx.app.conversations.view(thread.id)?.archived, state !== "working");
      if (state === "waiting") {
        const waiting = JSON.parse((await get("/api/today")).body).needs_you.waiting;
        assert.ok(waiting.every((item: { thread_id: string }) => item.thread_id !== thread.id));
      }
      if (state === "idle") {
        assert.equal(JSON.parse((await get("/api/today")).body).brief.thread_id, thread.id);
        assert.equal((await get(`/api/threads/${thread.id}`)).status, 200);
      }
    }
    const ordinary = await fx.app.conversations.hold(bot, "waiting");
    assert.equal((await archive(ordinary)).status, 200);
    assert.equal(fx.app.conversations.view(ordinary)?.archived, true);
  });
});

test("#16: brief live steps and their clears reach owners only, including on SSE replay", async () => {
  await withServer(async (port, server, _root, fx) => {
    const owner = await pair(port, server);
    const member = await pair(port, server, fx.app.createUser("Member", "member").id);
    const bot = fx.app.registry.vaultBot();
    const publicThread = await fx.app.conversations.hold(bot, "working");
    const projectId = await fx.app.conversations.project();
    const hold = { key: "brief-live", projectId, title: "Morning brief", messages: [] };
    const id = fx.engine.hold({ ...hold, state: "waiting" });
    fx.app.db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, 'brief', ?)")
      .run(id, bot.def.id, fx.clock.now().toISOString());
    const since = `${fx.app.bus.epoch}:${fx.app.bus.current}`;
    const replay = async (cookie: string): Promise<string> => {
      const res = await fetch(`${server.localOrigin}/api/events`, {
        headers: { cookie, "last-event-id": since }, signal: AbortSignal.timeout(10_000),
      });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let read = "";
      try {
        while (!read.includes("event: hello")) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false);
          read += decoder.decode(chunk.value, { stream: true });
        }
        return read;
      } finally {
        await reader.cancel();
      }
    };
    assert.equal(fx.engine.hold({ ...hold, state: "working" }), id);
    const json = async (cookie: string, path: string) => JSON.parse((await call(port, path, { headers: { cookie } })).body);
    for (const path of ["/api/state", "/api/today"]) {
      const ownerStatus = (await json(owner, path)).bots.find((b: { id: string }) => b.id === bot.def.id);
      const memberStatus = (await json(member, path)).bots.find((b: { id: string }) => b.id === bot.def.id);
      assert.equal(ownerStatus.active_threads.at(-1).thread_id, id);
      assert.deepEqual(memberStatus.active_threads, [{ thread_id: publicThread, state: "working", activity: "Reading notes" }]);
    }
    assert.equal((await json(owner, `/api/bots/${bot.def.id}`)).activity, "Reading notes");
    assert.deepEqual((await json(member, `/api/bots/${bot.def.id}`)).active_threads.map((step: { thread_id: string }) => step.thread_id), [publicThread]);
    assert.equal((await json(owner, `/api/threads/${id}`)).thread.activity, "Reading notes");
    assert.equal((await call(port, `/api/threads/${id}`, { headers: { cookie: member } })).status, 404);
    assert.deepEqual((await json(member, `/api/bots/${bot.def.id}/threads`)).threads.map((thread: { id: string }) => thread.id), [publicThread]);

    await fx.engine.interrupt(id);
    const privateEvents = await replay(owner);
    const activities = [...privateEvents.matchAll(/^event: bot\.activity\ndata: (.*)$/gm)].map((event) => JSON.parse(event[1]!));
    assert.deepEqual(activities, ["Reading notes", null].map((activity) => ({ bot_id: bot.def.id, thread_id: id, activity })));
    assert.doesNotMatch(await replay(member), /event: bot\.activity/);
    assert.equal((await json(owner, `/api/bots/${bot.def.id}`)).active_threads.at(-1).thread_id, publicThread);
  });
});

test("no session means 401; a pairing code works once", async () => {
  await withServer(async (port, server) => {
    assert.equal((await call(port, "/api/state")).status, 401);
    const code = server.createPairingCode();
    const body = JSON.stringify({ code, name: "phone" });
    const headers = { "content-type": "application/json", "x-peers": "1" };
    assert.equal((await call(port, "/api/pair", { method: "POST", headers, body })).status, 200);
    assert.equal((await call(port, "/api/pair", { method: "POST", headers, body })).status, 403, "single use");
    assert.equal((await call(port, "/api/pair", { method: "POST", headers, body: JSON.stringify({ code: "ZZZZZZ" }) })).status, 403);
  });
});

test("writes need X-Peers and a matching Origin; unknown hosts are refused", async () => {
  await withServer(async (port, server) => {
    const cookie = await pair(port, server);
    const json = { cookie, "content-type": "application/json" };
    assert.equal((await call(port, "/api/bots/x/run", { method: "POST", headers: json, body: "{}" })).status, 403);
    assert.equal((await call(port, "/api/settings", { method: "PATCH", headers: { ...json, "x-peers": "1", origin: "https://evil.example" }, body: "{}" })).status, 403);
    assert.equal((await call(port, "/api/settings", { method: "PATCH", headers: { ...json, "x-peers": "1", origin: `http://127.0.0.1:${port}` }, body: "{}" })).status, 200);
    assert.equal((await call(port, "/api/state", { headers: { cookie, host: "evil.example" } })).status, 421, "DNS rebinding");
  });
});

test("C16.4: conditional comment saves compare the starting text at the write", async () => {
  await withServer(async (port, server, _root, fx) => {
    const cookie = await pair(port, server);
    const path = "Inbox/Clip.md";
    const write = (client_key: string, instruction: string, base_instruction?: string) => call(port, "/api/annotations", {
      method: "POST", headers: { cookie, "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ path, client_key, instruction, base_instruction }),
    });
    for (const [first, second] of [["A", "B"], ["B", "A"]]) {
      const key = `test-comment-${first}`;
      assert.equal((await write(key, "First text")).status, 200);
      const kept = await write(key, `Text from ${first}`, "First text");
      assert.equal(kept.status, 200);
      const stale = await write(key, `Text from ${second}`, "First text");
      assert.equal(stale.status, 409);
      assert.deepEqual(JSON.parse(stale.body).note, JSON.parse(kept.body));
      assert.equal(fx.app.notes.byKey(key)?.instruction, `Text from ${first}`);

      const previous = JSON.parse(kept.body);
      const legacy = await write(key, "Old shell edit");
      assert.equal(legacy.status, 200);
      const edited = JSON.parse(legacy.body);
      assert.ok(edited.updated_at > previous.updated_at, "even two edits in the same millisecond have distinct versions");
      assert.deepEqual(edited, { ...previous, instruction: "Old shell edit", updated_at: edited.updated_at });
      assert.equal("base_instruction" in edited, false);
    }

    const other = fx.app.notes.upsert({ path, client_key: "test-other-user", instruction: "Private draft" }, { id: "other-writer", name: "Other writer" });
    const forbidden = await write(other.client_key, "Local text", "Incorrect base");
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body, (await write(other.client_key, "Local text")).body);
    assert.equal(fx.app.notes.byKey(other.client_key)?.instruction, "Private draft");

    const sentKey = "test-already-sent";
    await write(sentKey, "Text already sent");
    const sent = await fx.app.notes.send({ path, keys: [sentKey], idempotency_key: "test-already-sent" }, async () => "test-thread");
    assert.equal(sent.sent.length, 1);
    const finished = await write(sentKey, "Local edit", "Different base");
    assert.equal(finished.status, 200);
    assert.equal(finished.body, (await write(sentKey, "Local edit")).body);
    assert.equal(JSON.parse(finished.body).instruction, "Text already sent");
  });
});

test("raw files: allowlisted types inline and sandboxed; everything else downloads; dot paths refused", async () => {
  await withServer(async (port, server, root) => {
    const cookie = await pair(port, server);
    writeFileSync(join(root, "Inbox/page.html"), "<script>alert(1)</script>");
    writeFileSync(join(root, "Inbox/fake.png"), "<html>not a png</html>");
    const html = await call(port, `/api/raw?path=${encodeURIComponent("Inbox/page.html")}`, { headers: { cookie } });
    assert.equal(html.headers["content-type"], "application/octet-stream");
    assert.match(String(html.headers["content-disposition"]), /attachment/);
    assert.match(String(html.headers["content-security-policy"]), /sandbox/);
    assert.equal(html.headers["x-content-type-options"], "nosniff");
    const fake = await call(port, `/api/raw?path=${encodeURIComponent("Inbox/fake.png")}`, { headers: { cookie } });
    assert.equal(fake.headers["content-type"], "application/octet-stream", "magic bytes must match the extension");
    for (const bad of [".peers/vault.json", "Projects/Alpha/.bot.json", "../outside.txt"]) {
      const r = await call(port, `/api/raw?path=${encodeURIComponent(bad)}`, { headers: { cookie } });
      assert.equal(r.status, 403, bad);
    }
  });
});

test("client modules are served as JavaScript under a strict CSP", async () => {
  await withServer(async (port) => {
    const r = await call(port, "/web/app.ts");
    assert.equal(r.status, 200);
    assert.match(String(r.headers["content-type"]), /text\/javascript/);
    assert.doesNotMatch(r.body, /: (string|number|boolean)\b(?=[,)])/, "types are stripped");
    assert.match(String(r.headers["content-security-policy"]), /script-src 'self'/);
    assert.doesNotMatch(String(r.headers["content-security-policy"]), /unsafe-inline|unsafe-eval/);
    assert.equal((await call(port, "/web/../package.json")).status, 404);
    assert.equal((await call(port, "/src/vault/app.ts")).status, 404, "only the shared parser is served from src/");
  });
});

test("events resync a client from another epoch", async () => {
  await withServer(async (port, server) => {
    const cookie = await pair(port, server);
    const body = await new Promise<string>((done) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/events", headers: { host: `127.0.0.1:${port}`, cookie, "last-event-id": "oldepoch:5" } }, (res) => {
        let text = "";
        res.on("data", (d) => {
          text += d;
          if (text.includes("event: hello")) { req.destroy(); done(text); }
        });
      });
      req.end();
    });
    assert.match(body, /event: resync/);
  });
});

test("contract #18: an ordinary retry shares its pending send, never another actor or message", async () => {
  await withServer(async (port, server, _root, fx) => {
    const owner = await pair(port, server);
    const member = await pair(port, server, fx.app.createUser("Second writer", "member").id);
    const alpha = fx.app.registry.byPath("Projects/Alpha")!.def.id;
    const other = fx.app.registry.byPath("Areas/Finances")!.def.id;
    const send = (text: string, bot = alpha, cookie = owner) => call(port, `/api/bots/${bot}/messages`, {
      method: "POST", headers: { cookie, "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ text, client_key: "same-on-one-device" }),
    });
    let accept!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((ok) => { accept = ok; });
    const dispatched = new Promise<void>((ok) => { started = ok; });
    const deadline = setTimeout(() => { accept(); started(); }, 5000);
    const original = fx.app.send.bind(fx.app);
    let sends = 0;
    fx.app.send = async (args) => {
      sends++;
      started();
      await pending;
      return original(args);
    };
    const first = send("Look for bookshops");
    try {
      await dispatched;
      const again = send("Look for bookshops");
      assert.equal((await send("Look for groceries")).status, 409);
      assert.equal((await send("Look for bookshops", other)).status, 409);
      assert.equal(sends, 1);
      accept();
      const sent = await first;
      assert.equal(sent.status, 200);
      assert.equal((await again).body, sent.body);
      assert.equal((await send("Look for bookshops")).body, sent.body);
      assert.equal((await send("Changed request")).status, 409);
      assert.equal((await send("Look for bookshops", other)).status, 409);
      assert.ok(!("request_hash" in JSON.parse(sent.body)));
      assert.equal(sends, 1);
      const separate = await send("Look for bookshops", alpha, member);
      assert.equal(separate.status, 200);
      assert.notEqual(JSON.parse(separate.body).thread_id, JSON.parse(sent.body).thread_id);
      assert.equal(sends, 2);
    } finally { accept(); clearTimeout(deadline); }
  });
});

test("conversations over the API: start, read, @mention, and mark a page seen", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    const headers = { cookie, "content-type": "application/json", "x-peers": "1" };
    const post = async (path: string, body: unknown): Promise<any> => {
      const r = await call(port, path, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(r.status, 200, `${path}: ${r.body}`);
      return JSON.parse(r.body);
    };
    const get = async (path: string): Promise<any> => JSON.parse((await call(port, path, { headers: { cookie } })).body);
    const alpha = fx.app.registry.byPath("Projects/Alpha")!.def.id;
    const sent = await post(`/api/bots/${alpha}/messages`, { text: "@Finances can we afford it?", client_key: "k-1" });
    assert.equal(sent.mentioned.length, 1);
    const again = await post(`/api/bots/${alpha}/messages`, { text: "@Finances can we afford it?", client_key: "k-1" });
    assert.equal(again.thread_id, sent.thread_id, "a retried send is not sent twice");
    await fx.settle();
    const list = await get(`/api/bots/${alpha}/threads`);
    assert.equal(list.threads.length, 1);
    const view = await get(`/api/threads/${sent.thread_id}`);
    assert.deepEqual(view.messages.map((m: { role: string }) => m.role), ["owner", "bot"]);
    await post(`/api/threads/${sent.thread_id}/read`, {});
    assert.equal((await get(`/api/threads/${sent.thread_id}`)).thread.unread, false);
    const models = await get("/api/models");
    assert.ok(models.models.some((m: { provider: string }) => m.provider === "codex"));
    assert.ok(models.models.some((m: { provider: string }) => m.provider === "antigravity"));

    writeFileSync(join(root, "Projects/Alpha/Plan.md"), "# Plan\n\nChanged.\n");
    fx.watcher.emit("Projects/Alpha/Plan.md");
    const file = await get(`/api/file?path=${encodeURIComponent("Projects/Alpha/Plan.md")}`);
    assert.ok(file.change, "changed since last looked");
    assert.deepEqual((await get("/api/tree")).changed, ["Projects/Alpha/Plan.md"]);
    assert.equal((await post("/api/seen", { path: "Projects/Alpha/Plan.md", hash: file.hash })).ok, true);
    assert.equal((await get(`/api/file?path=${encodeURIComponent("Projects/Alpha/Plan.md")}`)).change, undefined);
    const bad = await call(port, `/api/bots/${alpha}/messages`, { method: "POST", headers, body: JSON.stringify({ text: "" }) });
    assert.equal(bad.status, 400);
  });
});

test("POST /api/threads/:id/model and message model overrides validate and persist", async () => {
  await withServer(async (port, server, _root, fx) => {
    const cookie = await pair(port, server);
    const headers = { cookie, "content-type": "application/json", "x-peers": "1" };
    const get = async (path: string): Promise<any> => JSON.parse((await call(port, path, { headers: { cookie } })).body);
    const alpha = fx.app.registry.byPath("Projects/Alpha")!.def.id;

    // Invalid model on messages route returns 400.
    const badMsg = await call(port, `/api/bots/${alpha}/messages`, {
      method: "POST", headers, body: JSON.stringify({ text: "Hello", model: { provider: "bogus" } }),
    });
    assert.equal(badMsg.status, 400);

    // Start a conversation with a model override.
    const startedRes = await call(port, `/api/bots/${alpha}/messages`, {
      method: "POST", headers, body: JSON.stringify({ text: "Start on low", model: { thinking: "low" } }),
    });
    assert.equal(startedRes.status, 200, startedRes.body);
    const { thread_id } = JSON.parse(startedRes.body) as { thread_id: string };
    await fx.settle();
    assert.deepEqual((await get(`/api/threads/${thread_id}`)).thread.model, {
      provider: "claude", model: "claude-sonnet-5-5", thinking: "low",
    });

    // Change the model on the existing conversation via POST /api/threads/:id/model.
    const updatedRes = await call(port, `/api/threads/${thread_id}/model`, {
      method: "POST", headers, body: JSON.stringify({ model: { thinking: "high" } }),
    });
    assert.equal(updatedRes.status, 200, updatedRes.body);
    const updated = JSON.parse(updatedRes.body) as { thread: { model?: { provider: string; model: string; thinking?: string } } };
    assert.equal(updated.thread.model?.thinking, "high");

    const threads = (await get(`/api/bots/${alpha}/threads`)).threads as { id: string; model?: { thinking?: string } }[];
    assert.equal(threads.find((t) => t.id === thread_id)?.model?.thinking, "high");

    // Antigravity works on both thread overrides and vault default_model settings.
    const agyThread = await call(port, `/api/threads/${thread_id}/model`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: { provider: "antigravity", model: "gemini-4-neon", thinking: "high" } }),
    });
    assert.equal(agyThread.status, 200, agyThread.body);
    assert.deepEqual(JSON.parse(agyThread.body).thread.model, {
      provider: "antigravity", model: "gemini-4-neon", thinking: "high",
    });

    const agySettings = await call(port, "/api/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ default_model: { provider: "antigravity", model: "gemini-4-neon", thinking: "high" } }),
    });
    assert.equal(agySettings.status, 200, agySettings.body);
    assert.deepEqual((await get("/api/state")).settings.default_model, {
      provider: "antigravity", model: "gemini-4-neon", thinking: "high",
    });

    // Unknown provider -> 400.
    const badProvider = await call(port, `/api/threads/${thread_id}/model`, {
      method: "POST", headers, body: JSON.stringify({ model: { provider: "nope" } }),
    });
    assert.equal(badProvider.status, 400);

    // Missing or empty model -> 400.
    const missingModel = await call(port, `/api/threads/${thread_id}/model`, {
      method: "POST", headers, body: JSON.stringify({}),
    });
    assert.equal(missingModel.status, 400);
    const emptyModel = await call(port, `/api/threads/${thread_id}/model`, {
      method: "POST", headers, body: JSON.stringify({ model: {} }),
    });
    assert.equal(emptyModel.status, 400);

    // Unknown conversation -> 404.
    const unknownThread = await call(port, "/api/threads/no-such-thread/model", {
      method: "POST", headers, body: JSON.stringify({ model: { thinking: "high" } }),
    });
    assert.equal(unknownThread.status, 404);
  });
});

test("t3_origin setting validation, /api/state reporting, and POST /api/t3/link in demo mode", async () => {
  await withServer(async (port, server) => {
    const cookie = await pair(port, server);
    const headers = { cookie, "content-type": "application/json", "x-peers": "1" };
    const getState = async (): Promise<any> => JSON.parse((await call(port, "/api/state", { headers: { cookie } })).body);

    const initial = await getState();
    assert.equal(initial.settings.t3_origin, null);
    assert.deepEqual(initial.t3, { available: false });

    // Valid origins are accepted and normalised.
    for (const [input, expected] of [
      ["https://mac.tailnet.ts.net", "https://mac.tailnet.ts.net"],
      ["https://mac.tailnet.ts.net:8443/", "https://mac.tailnet.ts.net:8443"],
      ["http://127.0.0.1:4778", "http://127.0.0.1:4778"],
      ["http://localhost:4778", "http://localhost:4778"],
    ] as const) {
      const r = await call(port, "/api/settings", { method: "PATCH", headers, body: JSON.stringify({ t3_origin: input }) });
      assert.equal(r.status, 200, `${input}: ${r.body}`);
      const state = await getState();
      assert.equal(state.settings.t3_origin, expected);
      assert.deepEqual(state.t3, { available: false }, "demo mode never marks T3 available");
    }

    // Even with t3_origin set, demo mode returns 404 on POST /api/t3/link.
    const demoLink = await call(port, "/api/t3/link", { method: "POST", headers, body: "{}" });
    assert.equal(demoLink.status, 404);

    // Invalid values return 400.
    for (const bad of [
      "http://mac.tailnet.ts.net",
      "http://mac.tailnet.ts.net:8443",
      "https://mac.tailnet.ts.net/t3",
      "https://mac.tailnet.ts.net/..",
      "https://mac.tailnet.ts.net?foo=1",
      "https://mac.tailnet.ts.net#bar",
      "https://user:pass@mac.tailnet.ts.net",
      "ftp://mac.tailnet.ts.net",
      "",
      "not-a-url",
      123,
      true,
      {},
    ]) {
      const r = await call(port, "/api/settings", { method: "PATCH", headers, body: JSON.stringify({ t3_origin: bad }) });
      assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
    }

    // null clears t3_origin.
    const cleared = await call(port, "/api/settings", { method: "PATCH", headers, body: JSON.stringify({ t3_origin: null }) });
    assert.equal(cleared.status, 200);
    assert.equal((await getState()).settings.t3_origin, null);
  });
});

test("POST /api/t3/link requires t3_origin, checks thread_id, and rate-limits at 6 per minute per device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-t3-link-test-"));
  const root = join(dir, "vault");
  const stateDir = join(dir, "state");
  writeFiles(root, BASE_FILES);
  const clock = fixedClock("2026-11-26T12:00:00.000Z");
  const demo = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
  let minted = 0;
  // A stand-in engine with kind "t3" and openLinks so the server route can be tested deterministically.
  const fakeT3Engine: BotEngine & { openLinks(origin: string, threadId?: string): Promise<T3OpenLinks> } = {
    kind: "t3",
    start: () => demo.start(),
    stop: () => demo.stop(),
    ensureProject: (p, t, k) => demo.ensureProject(p, t, k),
    launch: (a) => demo.launch(a),
    send: (id, text) => demo.send(id, text),
    interrupt: (id) => demo.interrupt(id),
    archive: (id) => demo.archive(id),
    setModel: (id, m) => demo.setModel(id, m),
    threads: () => demo.threads(),
    thread: (id) => demo.thread(id),
    messages: (id) => demo.messages(id),
    runs: (id) => demo.runs(id),
    onThread: (fn) => demo.onThread(fn),
    models: () => demo.models(),
    providers: () => demo.providers(),
    async openLinks(origin: string, threadId?: string): Promise<T3OpenLinks> {
      const token = `TOK${++minted}`;
      const rawPairUrl = `${origin.replace(/\/+$/, "")}/pair#token=${token}`;
      return buildT3Links(origin, rawPairUrl, threadId ? { environmentId: "env-local", threadId } : undefined);
    },
  };
  const app = await VaultApp.open({ root, stateDir, clock, engine: fakeT3Engine, watcher: new ManualWatcher(), appSandbox: "none" });
  const server = new VaultServer(app, { port: 0 });
  const port = await server.listen();
  try {
    const cookie1 = await pair(port, server);
    const cookie2 = await pair(port, server);
    const h1 = { cookie: cookie1, "content-type": "application/json", "x-peers": "1" };
    const h2 = { cookie: cookie2, "content-type": "application/json", "x-peers": "1" };

    // Without t3_origin: unavailable and 404.
    const before = JSON.parse((await call(port, "/api/state", { headers: { cookie: cookie1 } })).body);
    assert.deepEqual(before.t3, { available: false });
    assert.equal((await call(port, "/api/t3/link", { method: "POST", headers: h1, body: "{}" })).status, 404);

    // Enable t3_origin.
    const set = await call(port, "/api/settings", {
      method: "PATCH", headers: h1, body: JSON.stringify({ t3_origin: "https://mac.ts.net:8443" }),
    });
    assert.equal(set.status, 200);
    const after = JSON.parse((await call(port, "/api/state", { headers: { cookie: cookie1 } })).body);
    assert.deepEqual(after.t3, { available: true });
    assert.equal(after.settings.t3_origin, "https://mac.ts.net:8443");

    // Non-string thread_id -> 400; unknown thread_id -> 404.
    assert.equal((await call(port, "/api/t3/link", { method: "POST", headers: h1, body: JSON.stringify({ thread_id: 42 }) })).status, 400);
    assert.equal((await call(port, "/api/t3/link", { method: "POST", headers: h1, body: JSON.stringify({ thread_id: "missing" }) })).status, 404);

    // Create a real conversation so thread_id succeeds.
    const alpha = app.registry.byPath("Projects/Alpha")!.def.id;
    const sent = JSON.parse((await call(port, `/api/bots/${alpha}/messages`, {
      method: "POST", headers: h1, body: JSON.stringify({ text: "hello" }),
    })).body) as { thread_id: string };
    await demo.idle();

    // First link with thread_id returns direct thread_url and direct-landing pair_url.
    const first = await call(port, "/api/t3/link", {
      method: "POST", headers: h1, body: JSON.stringify({ thread_id: sent.thread_id }),
    });
    assert.equal(first.status, 200, first.body);
    assert.deepEqual(JSON.parse(first.body), {
      url: "https://mac.ts.net:8443",
      thread_url: `https://mac.ts.net:8443/env-local/${sent.thread_id}`,
      pair_url: `https://mac.ts.net:8443/env-local/${sent.thread_id}#token=TOK1`,
    });

    // Five more links in the same minute succeed (total 6).
    for (let i = 2; i <= 6; i++) {
      const r = await call(port, "/api/t3/link", { method: "POST", headers: h1, body: "{}" });
      assert.equal(r.status, 200, `call ${i}: ${r.body}`);
      assert.deepEqual(JSON.parse(r.body), {
        url: "https://mac.ts.net:8443",
        pair_url: `https://mac.ts.net:8443/pair#token=TOK${i}`,
      });
    }

    // 7th link for the same device within one minute returns 429.
    const over = await call(port, "/api/t3/link", { method: "POST", headers: h1, body: "{}" });
    assert.equal(over.status, 429);

    // Another device has its own rate-limit bucket.
    const otherDevice = await call(port, "/api/t3/link", { method: "POST", headers: h2, body: "{}" });
    assert.equal(otherDevice.status, 200);

    // After one minute, the first device can request links again.
    clock.advance(60_000);
    const afterWait = await call(port, "/api/t3/link", { method: "POST", headers: h1, body: "{}" });
    assert.equal(afterWait.status, 200);

    // Contract #11. A link minted while the user was losing their role is never released.
    const secondOwner = app.createUser("Another owner", "owner");
    const pendingCookie = await pair(port, server, secondOwner.id);
    const issue = fakeT3Engine.openLinks.bind(fakeT3Engine);
    fakeT3Engine.openLinks = async (...args) => {
      const links = await issue(...args);
      app.updateUser(secondOwner.id, { role: "member" });
      return links;
    };
    const refused = await call(port, "/api/t3/link", {
      method: "POST", headers: { ...h2, cookie: pendingCookie }, body: "{}",
    });
    assert.equal(refused.status, 403);
    assert.doesNotMatch(refused.body, /pair_url|thread_url|#token/);
  } finally {
    await server.close();
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PUT /api/layout persists sources and /api/tree, /api/file, /api/today expose them", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    const headers = { cookie, "content-type": "application/json", "x-peers": "1" };
    const get = async (path: string): Promise<any> => JSON.parse((await call(port, path, { headers: { cookie } })).body);

    const cur = (await get("/api/layout")).layout;
    const saved = await call(port, "/api/layout", {
      method: "PUT", headers, body: JSON.stringify({ layout: { ...cur, sources: ["Inbox/**"] } }),
    });
    assert.equal(saved.status, 200, saved.body);
    assert.deepEqual(JSON.parse(saved.body).layout.sources, ["Inbox/**"]);

    const bad = await call(port, "/api/layout", {
      method: "PUT", headers, body: JSON.stringify({ layout: { ...cur, sources: "Inbox/**" } }),
    });
    assert.equal(bad.status, 400);

    const tree = await get("/api/tree");
    assert.deepEqual(tree.sources, ["Inbox"]);

    const clip = await get(`/api/file?path=${encodeURIComponent("Inbox/Clip.md")}`);
    assert.equal(clip.source, true);
    const plan = await get(`/api/file?path=${encodeURIComponent("Projects/Alpha/Plan.md")}`);
    assert.equal(plan.source, undefined);

    const alpha = fx.app.registry.byPath("Projects/Alpha")!.def.id;
    await call(port, `/api/bots/${alpha}/messages`, {
      method: "POST", headers, body: JSON.stringify({ text: "Read Inbox" }),
    });
    writeFileSync(join(root, "Inbox/Clip.md"), "# Clip\n\nChanged by agent.\n");
    fx.watcher.emit("Inbox/Clip.md");
    await fx.settle();

    const today = await get("/api/today");
    const hit = today.needs_you.outside_scope.find((o: { path: string }) => o.path === "Inbox/Clip.md");
    assert.ok(hit);
    assert.equal(hit.source, true);
  });
});

test("GET /api/today lists spaces ordered by problems, stale, then built_at newest first and puts broken ones in needs_you", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    const get = async (path: string): Promise<any> => JSON.parse((await call(port, path, { headers: { cookie } })).body);

    const validPage = (status: string, from: string): string => [
      "<!doctype html><html><head>",
      `<meta name="peers-status" content="${status}">`,
      '<link rel="stylesheet" href="_peers/kit.css">',
      '<script src="_peers/peers.js"></script><script src="_peers/kit.js"></script>',
      "</head><body>",
      `<section data-card="summary" data-from="${from}"><h2>Summary</h2></section>`,
      "</body></html>",
    ].join("\n");

    // Four agents with spaces: fresh older, fresh newer, stale, and broken.
    writeFiles(root, {
      "Projects/Beta/Plan.md": "# Beta\n",
      "Projects/Gamma/Plan.md": "# Gamma\n",
      "Areas/Health/Log.md": "# Health\n",
    });
    fx.app.registry.sync();
    fx.app.scan();

    // 1. Fresh older (Areas/Health) built at T+10s
    fx.clock.advance(10_000);
    writeFiles(root, {
      "Areas/Health/Space/peers.app.json": JSON.stringify({ name: "Health", space: true, reads: ["Areas/Health/**"] }),
      "Areas/Health/Space/index.html": validPage("Three of four standards kept.", "Areas/Health/Log.md"),
    });
    fx.app.scan();

    // 2. Stale space (Projects/Alpha) built at T+20s, note edited at T+40s
    fx.clock.advance(10_000);
    writeFiles(root, {
      "Projects/Alpha/Space/peers.app.json": JSON.stringify({ name: "Alpha", space: true, reads: ["Projects/Alpha/**"] }),
      "Projects/Alpha/Space/index.html": validPage("Alpha on track.", "Projects/Alpha/Plan.md"),
    });
    fx.app.scan();

    // 3. Fresh newer (Projects/Beta) built at T+30s
    fx.clock.advance(10_000);
    writeFiles(root, {
      "Projects/Beta/Space/peers.app.json": JSON.stringify({ name: "Beta", space: true, reads: ["Projects/Beta/**"] }),
      "Projects/Beta/Space/index.html": validPage("Beta ready for review.", "Projects/Beta/Plan.md"),
    });
    fx.app.scan();

    // Make Alpha's note newer than its space so Alpha becomes stale.
    fx.clock.advance(10_000);
    writeFileSync(join(root, "Projects/Alpha/Plan.md"), "# Plan\n\nUpdated after space build.\n");
    fx.watcher.emit("Projects/Alpha/Plan.md");

    // 4. Broken space (Projects/Gamma): missing status meta and missing data-from
    fx.clock.advance(10_000);
    writeFiles(root, {
      "Projects/Gamma/Space/peers.app.json": JSON.stringify({ name: "Gamma", space: true, reads: ["Projects/Gamma/**"] }),
      "Projects/Gamma/Space/index.html": '<!doctype html><html><head><link rel="stylesheet" href="_peers/kit.css"><script src="_peers/peers.js"></script><script src="_peers/kit.js"></script></head><body><section data-card="bad"><h2>Bad</h2></section></body></html>',
    });
    fx.app.scan();

    const today = await get("/api/today");
    assert.deepEqual(
      today.spaces.map((s: { bot: string; ok: boolean; stale: number }) => [s.bot, s.ok, s.stale]),
      [
        ["Gamma", false, 0],
        ["Alpha", true, 1],
        ["Beta", true, 0],
        ["Health", true, 0],
      ],
    );
    assert.equal(today.spaces[0].problems, 2);
    assert.equal(today.spaces[1].status, "Alpha on track.");
    assert.equal(today.spaces[2].entry, "Projects/Beta/Space/index.html");
    assert.ok(today.spaces[2].built_at);
    assert.deepEqual(
      today.needs_you.spaces.map((s: { bot: string; problems: number }) => ({ bot: s.bot, problems: s.problems })),
      [{ bot: "Gamma", problems: 2 }],
    );
  });
});

test("POST /api/bots/:id/messages enforces ask_message_id 409 and POST /api/threads/:id/read honors up_to", async () => {
  await withServer(async (port, server, _root, fx) => {
    const cookie = await pair(port, server);
    const headers = { cookie, "content-type": "application/json", "x-peers": "1" };
    const get = async (path: string): Promise<any> => JSON.parse((await call(port, path, { headers: { cookie } })).body);

    const alphaId = fx.app.registry.byPath("Projects/Alpha")!.def.id;
    const alpha = fx.app.requireBot(alphaId);
    const threadId = await fx.app.conversations.hold(alpha, "asks");
    const askId = fx.app.conversations.view(threadId)!.ask!.message_id;

    // #18 An older client interprets a 409 as proof that somebody answered.
    const stale = await call(port, `/api/bots/${alphaId}/messages`, {
      method: "POST", headers, body: JSON.stringify({ thread_id: threadId, text: "Wait for me", ask_message_id: askId, client_key: "ans-1" }),
    });
    assert.equal(stale.status, 410);
    // First answer succeeds; second answer with the same ask_message_id returns 409.
    const ok = await call(port, `/api/bots/${alphaId}/messages`, {
      method: "POST", headers, body: JSON.stringify({ thread_id: threadId, text: "Propose Tue 9 Mar", ask_message_id: askId, client_key: "ans-1" }),
    });
    assert.equal(ok.status, 200, ok.body);
    const replay = await call(port, `/api/bots/${alphaId}/messages`, {
      method: "POST", headers, body: JSON.stringify({ thread_id: threadId, text: "Propose Tue 9 Mar", ask_message_id: askId, client_key: "ans-1" }),
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(JSON.parse(replay.body), JSON.parse(ok.body));
    const dup = await call(port, `/api/bots/${alphaId}/messages`, {
      method: "POST", headers, body: JSON.stringify({ thread_id: threadId, text: "Keep Thu 11 Mar", ask_message_id: askId, client_key: "ans-2" }),
    });
    assert.equal(dup.status, 409);

    fx.clock.advance(2000);
    await fx.settle();
    const afterReply = await get(`/api/threads/${threadId}`);
    assert.equal(afterReply.thread.unread, true);
    const newerAt = afterReply.thread.last_run_at as string;
    const olderAt = new Date(Date.parse(newerAt) - 10_000).toISOString();

    // Reading up_to an earlier timestamp leaves the newer reply unread.
    const partial = await call(port, `/api/threads/${threadId}/read`, {
      method: "POST", headers, body: JSON.stringify({ up_to: olderAt }),
    });
    assert.equal(partial.status, 200);
    assert.equal((await get(`/api/threads/${threadId}`)).thread.unread, true);

    // Reading up_to the current reply marks it read.
    const full = await call(port, `/api/threads/${threadId}/read`, {
      method: "POST", headers, body: JSON.stringify({ up_to: newerAt }),
    });
    assert.equal(full.status, 200);
    assert.equal((await get(`/api/threads/${threadId}`)).thread.unread, false);
  });
});

test("t3SameHostnameWarning warns on shared hostnames and stays quiet on distinct hostnames", () => {
  assert.match(
    t3SameHostnameWarning("https://mac.tailnet.ts.net:8443", "https://mac.tailnet.ts.net") ?? "",
    /peers_session/,
  );
  assert.match(
    t3SameHostnameWarning("http://127.0.0.1:4778") ?? "",
    /127\.0\.0\.1/,
  );
  assert.equal(t3SameHostnameWarning("http://localhost:3773"), undefined);
  assert.equal(t3SameHostnameWarning("https://t3.home.example", "https://peers.home.example"), undefined);
});

test("#34 a private Peers address never presents the app shell as OAuth or MCP", async () => {
  await withServer(async port => {
    for (const path of ["/mcp", "/mcp/", "/%6dcp", "/authorize?state=demo", "/token", "/revoke",
      "/register", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp", "/.well-known/openid-configuration"]) {
      for (const method of ["GET", "POST"]) {
        const res = await call(port, path, { method });
        assert.equal(res.status, 404, path);
        assert.equal(res.headers["cache-control"], "no-store");
        assert.equal(res.headers["set-cookie"], undefined);
        assert.deepEqual(JSON.parse(res.body), { error: "not found" });
      }
    }
    const shell = await call(port, "/ordinary-navigation");
    assert.equal(shell.status, 200);
    assert.match(shell.body, /data-peers-root="1"/);
  });
});

test("static assets include ETag + Content-Length, revalidate with 304, serve boot-guard.js, and sw.js skips .ts/.js modules", async () => {
  await withServer(async (port) => {
    for (const path of ["/", "/web/app.ts", "/web/boot-guard.js", "/sw.js"]) {
      const res = await call(port, path);
      assert.equal(res.status, 200, path);
      const etag = res.headers.etag;
      assert.equal(typeof etag, "string", `${path} should include ETag`);
      assert.ok(String(etag).startsWith("\"") && String(etag).endsWith("\""));
      assert.equal(Number(res.headers["content-length"]), Buffer.byteLength(res.body, "utf8"));
      assert.equal(res.headers["cache-control"], "no-cache");

      const reval = await call(port, path, { headers: { "if-none-match": String(etag) } });
      assert.equal(reval.status, 304, `${path} should return 304 on matching If-None-Match`);
      assert.equal(reval.body, "");
      assert.equal(reval.headers.etag, etag);
    }

    const index = await call(port, "/");
    assert.match(index.body, /data-peers-root="1"/);

    const appJs = await call(port, "/web/app.ts");
    assert.doesNotMatch(appJs.body, /getElementById\(["']app["']\)/);
    assert.match(appJs.body, /peersApp/);
    assert.match(appJs.body, /hasMountedShell/);

    const head = await call(port, "/web/app.ts", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.ok(Number(head.headers["content-length"]) > 0);

    const guard = await call(port, "/web/boot-guard.js");
    assert.match(String(guard.headers["content-type"]), /text\/javascript/);
    assert.match(guard.body, /peers-shell-/);
    assert.match(guard.body, /peersBootStage/);
    assert.match(guard.body, /unhandledrejection/);
    assert.match(guard.body, /data-peers-root="1"/);
    assert.match(guard.body, /root\.querySelector\("\.boot-loading"\)\) return false/);

    const sw = await call(port, "/sw.js");
    assert.equal(sw.headers["service-worker-allowed"], "/");
    assert.match(sw.body, /peers-shell-v66/);
    assert.match(sw.body, /endsWith\("\.ts"\)/);
    assert.match(sw.body, /endsWith\("\.js"\)/);
    assert.doesNotMatch(sw.body, /"\/web\/boot-guard\.js"/);
    assert.match(sw.body, /event\.request\.mode === "navigate" \? "no-store" : "no-cache"/);
  });
});

test("an address that names its content is kept for good; any other version is checked (ADR 0069)", async () => {
  await withServer(async (port) => {
    const guard = await call(port, "/web/boot-guard.js");
    const hash = createHash("sha256").update(guard.body).digest("hex").slice(0, 16);
    for (const accept of ["identity", "gzip", "br"]) {
      const named = await fetch(`http://127.0.0.1:${port}/web/boot-guard.js?v=${hash}`, { headers: { "accept-encoding": accept } });
      assert.equal(named.headers.get("cache-control"), "public, max-age=31536000, immutable", accept);
      assert.equal(await named.text(), guard.body);
    }
    for (const path of ["/web/boot-guard.js?v=" + "0".repeat(16), "/web/boot-guard.js?v=", "/?v=" + hash, "/sw.js?v=" + hash]) {
      assert.equal((await call(port, path)).headers["cache-control"], "no-cache", path);
    }
  });
});

test("static encodings have separate validators; API data is compressed on the way out but never cached (ADR 0069)", async () => {
  await withServer(async (port, server) => {
    const path = "/web/app.ts";
    const identity = await call(port, path, { headers: { "accept-encoding": "br;q=0, gzip;q=0" } });
    for (const refused of ["gzip ; q = 0", "gzipped", "gzip" + " ".repeat(8000) + "x"]) {
      const plain = await call(port, path, { headers: { "accept-encoding": refused } });
      assert.equal(plain.headers["content-encoding"], undefined, refused.slice(0, 20));
    }
    const encoded = await fetch("http://127.0.0.1:" + port + path, { headers: { "accept-encoding": "br;q=0, gzip ; q = 0.5" } });
    assert.equal(identity.headers["content-encoding"], undefined);
    assert.equal(identity.headers.vary, "Accept-Encoding");
    assert.equal(encoded.headers.get("content-encoding"), "gzip");
    assert.equal(encoded.headers.get("vary"), "Accept-Encoding");
    assert.equal(await encoded.text(), identity.body);
    assert.ok(Number(encoded.headers.get("content-length")) < Number(identity.headers["content-length"]));
    const etag = encoded.headers.get("etag")!;
    assert.notEqual(etag, identity.headers.etag);
    const headers = { "accept-encoding": "gzip", "if-none-match": etag };
    const revalidated = await call(port, path, { headers });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.vary, "Accept-Encoding");
    assert.equal((await call(port, path, { headers: { "if-none-match": etag } })).status, 200);
    const cookie = await pair(port, server);
    const state = await call(port, "/api/state", { headers: { ...headers, cookie } });
    assert.equal(state.headers["cache-control"], "no-store");
    assert.equal(state.headers.etag, undefined);

    const plain = await call(port, "/api/state", { headers: { cookie } });
    assert.ok(Buffer.byteLength(plain.body) >= 1400, "the demo state is large enough to compress");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(Number(plain.headers["content-length"]), Buffer.byteLength(plain.body));
    for (const [accept, coding] of [["gzip, deflate, br", "br"], ["gzip", "gzip"], ["br;q=0, gzip", "gzip"]] as const) {
      const res = await fetch("http://127.0.0.1:" + port + "/api/tree", { headers: { cookie, "accept-encoding": accept } });
      assert.equal(res.headers.get("content-encoding"), coding, accept);
      assert.equal(res.headers.get("vary"), "Accept-Encoding");
      assert.equal(res.headers.get("cache-control"), "no-store");
      const tree = await call(port, "/api/tree", { headers: { cookie } });
      assert.ok(Number(res.headers.get("content-length")) < Buffer.byteLength(tree.body) / 2);
      assert.deepEqual(await res.json(), JSON.parse(tree.body));
    }
    const small = await fetch("http://127.0.0.1:" + port + "/api/none", { headers: { cookie, "accept-encoding": "br, gzip" } });
    assert.equal(small.headers.get("content-encoding"), null, "a one-packet reply is sent as it is");
  });
});

test("the first load is paired and contains one home snapshot scoped to the current user", async () => {
  await withServer(async (port, server, _root, fx) => {
    const path = "/api/state?home=1";
    assert.equal((await call(port, path)).status, 401);
    const id = fx.app.createUser("Jo", "member").id;
    const paired = await call(port, "/?pair=" + server.createPairingCode(id) + "&drop=1");
    assert.equal(paired.status, 303);
    assert.equal(paired.headers.location, "/");
    const headers = { cookie: String(paired.headers["set-cookie"]).split(";")[0]! };
    const snapshot = JSON.parse((await call(port, path, { headers })).body);
    assert.equal(snapshot.user.id, id);
    assert.equal("brief" in snapshot.settings, false);
    assert.equal("bots" in snapshot.today, false);
    // A tab left open on the version before this one reads the list (ADR 0059).
    assert.deepEqual(snapshot.rooms, ["decisions", "capture", "tasks", "reading", "team", "account", "shell", "search"]);
    const today = JSON.parse((await call(port, "/api/today", { headers })).body);
    assert.deepEqual({ ...snapshot.today, bots: snapshot.bots }, today);
    assert.equal("today" in JSON.parse((await call(port, "/api/state", { headers })).body), false);
    assert.equal((await call(port, "/?pair=no")).headers.location, "/");
  });
});

test("Store.flush isolates throwing listeners so later subscribers still run", async () => {
  const s = new Store({ count: 0 });
  const calls: string[] = [];
  const origError = console.error;
  const logged: unknown[] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    s.on(["count"], () => {
      calls.push("first");
      throw new Error("boom");
    });
    s.on(["count"], (st) => {
      calls.push(`second:${st.count}`);
    });
    s.set({ count: 1 });
    await Promise.resolve();
  } finally {
    console.error = origError;
  }
  assert.deepEqual(calls, ["first", "second:1"]);
  assert.equal(logged.length, 1);
});

test("push routes require session and X-Peers, enforce endpoint/key validation, and never expose private or subscription keys", async () => {
  const mkKeys = (): { p256dh: string; auth: string } => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return {
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    };
  };

  // 1. Without HTTPS origin: unavailable with reason "no_https_origin"
  await withServer(async (port, server) => {
    // Session required on all five push routes
    assert.equal((await call(port, "/api/push")).status, 401);
    assert.equal((await call(port, "/api/push/subscription", { method: "PUT", headers: { "x-peers": "1", "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await call(port, "/api/push/subscription", { method: "DELETE", headers: { "x-peers": "1" } })).status, 401);
    assert.equal((await call(port, "/api/push/prefs", { method: "PATCH", headers: { "x-peers": "1", "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await call(port, "/api/push/test", { method: "POST", headers: { "x-peers": "1" } })).status, 401);

    const cookie = await pair(port, server);
    // X-Peers required on all mutating push routes
    assert.equal((await call(port, "/api/push/subscription", { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: "{}" })).status, 403);
    assert.equal((await call(port, "/api/push/subscription", { method: "DELETE", headers: { cookie } })).status, 403);
    assert.equal((await call(port, "/api/push/prefs", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: "{}" })).status, 403);
    assert.equal((await call(port, "/api/push/test", { method: "POST", headers: { cookie } })).status, 403);

    const statusRes = await call(port, "/api/push", { headers: { cookie } });
    assert.equal(statusRes.status, 200);
    const statusBody = JSON.parse(statusRes.body) as Record<string, unknown>;
    assert.equal(statusBody.available, false);
    assert.equal(statusBody.reason, "no_https_origin");
    assert.equal(statusBody.public_key, undefined);
    assert.equal(statusBody.subscribed, false);

    // Valid endpoint still reports unavailable (503) with reason
    const subRes = await call(port, "/api/push/subscription", {
      method: "PUT",
      headers: { cookie, "x-peers": "1", "content-type": "application/json" },
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: mkKeys() }),
    });
    assert.equal(subRes.status, 503);
    assert.equal(JSON.parse(subRes.body).reason, "no_https_origin");

    const testRes = await call(port, "/api/push/test", { method: "POST", headers: { cookie, "x-peers": "1" } });
    assert.equal(testRes.status, 200);
    assert.equal(JSON.parse(testRes.body).ok, false);
  });

  // 2. With HTTPS origin: full lifecycle, validation, and secret hygiene
  const fx = await makeVault();
  const server = new VaultServer(fx.app, { port: 0, origin: "https://vault.example" });
  const port = await server.listen();
  try {
    const cookie = await pair(port, server);
    const jsonHeaders = { cookie, "x-peers": "1", "content-type": "application/json" };

    const getRes = await call(port, "/api/push", { headers: { cookie } });
    assert.equal(getRes.status, 200);
    const info = JSON.parse(getRes.body) as { available: boolean; public_key: string; subscribed: boolean; prefs: Record<string, unknown> };
    assert.equal(info.available, true);
    assert.equal(typeof info.public_key, "string");
    assert.equal(info.subscribed, false);

    // Grab the stored private key directly from SQLite and assert it never leaks in any HTTP response
    const privRow = fx.app.db.prepare("SELECT value FROM vault_meta WHERE key = 'push_vapid_private'").get() as { value: string };
    assert.ok(privRow?.value);
    assert.ok(!getRes.body.includes(privRow.value), "private key must not appear in GET /api/push");

    // Refused endpoints -> 400 and never echoed
    for (const badEndpoint of [
      "http://127.0.0.1:9999/push",
      "https://evil.example/push/secret-token",
      "https://127.0.0.1/push",
      "https://fcm.googleapis.com.evil.example/push",
    ]) {
      const r = await call(port, "/api/push/subscription", {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ endpoint: badEndpoint, keys: mkKeys() }),
      });
      assert.equal(r.status, 400, `refused ${badEndpoint}`);
      assert.ok(!r.body.includes(badEndpoint), "refused endpoint must not be echoed");
    }

    // Malformed keys -> 400 and never echoed
    const badKey = await call(port, "/api/push/subscription", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "not-valid-key-xyz", auth: "bad" } }),
    });
    assert.equal(badKey.status, 400);
    assert.ok(!badKey.body.includes("not-valid-key-xyz"));

    // Valid subscription saves and hides endpoint & keys from GET /api/push
    const keys = mkKeys();
    const subToken = "unique-sub-token-123";
    const endpoint = `https://fcm.googleapis.com/fcm/send/${subToken}`;
    const okSub = await call(port, "/api/push/subscription", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ endpoint, keys }),
    });
    assert.equal(okSub.status, 200);
    assert.ok(!okSub.body.includes(privRow.value));
    assert.ok(!okSub.body.includes(subToken));
    assert.equal("endpoint" in (JSON.parse(okSub.body) as Record<string, unknown>), false);
    assert.ok(!okSub.body.includes(keys.p256dh));
    assert.ok(!okSub.body.includes(keys.auth));

    const afterSub = await call(port, "/api/push", { headers: { cookie } });
    assert.equal(afterSub.status, 200);
    const afterSubBody = JSON.parse(afterSub.body) as { subscribed: boolean; last_error?: string };
    assert.equal(afterSubBody.subscribed, true);
    assert.equal(afterSubBody.last_error, undefined);
    assert.ok(!afterSub.body.includes(privRow.value));
    assert.ok(!afterSub.body.includes(subToken));
    assert.equal("endpoint" in afterSubBody, false);
    assert.ok(!afterSub.body.includes(keys.p256dh));
    assert.ok(!afterSub.body.includes(keys.auth));

    // GET /api/push exposes last_error in plain words when the newest delivery failed
    const state1 = JSON.parse((await call(port, "/api/state", { headers: { cookie } })).body) as { device: string };
    fx.app.db.prepare("UPDATE vault_push_subscriptions SET last_error = ? WHERE device_id = ?")
      .run("The push service returned an error (HTTP 500).", state1.device);
    const withErr = JSON.parse((await call(port, "/api/push", { headers: { cookie } })).body) as { last_error?: string };
    assert.equal(withErr.last_error, "The push service returned an error (HTTP 500).");

    // Also verify /api/state never leaks the private key
    const stateRes = await call(port, "/api/state", { headers: { cookie } });
    assert.ok(!stateRes.body.includes(privRow.value));

    // PATCH /api/push/prefs validates times & time zone and persists
    assert.equal((await call(port, "/api/push/prefs", { method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ quiet: { from: "99:00", to: "07:00", tz: "UTC" } }) })).status, 400);
    assert.equal((await call(port, "/api/push/prefs", { method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ quiet: { from: "22:00", to: "07:00", tz: "Not/AZone" } }) })).status, 400);
    const prefsRes = await call(port, "/api/push/prefs", {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ replies: false, quiet: { from: "22:00", to: "07:00", tz: "America/Los_Angeles" } }),
    });
    assert.equal(prefsRes.status, 200);
    const prefsBody = JSON.parse(prefsRes.body) as { prefs: { replies: boolean; asks: boolean; quiet: { from: string; to: string; tz: string } | null } };
    assert.equal(prefsBody.prefs.replies, false);
    assert.equal(prefsBody.prefs.asks, true);
    assert.deepEqual(prefsBody.prefs.quiet, { from: "22:00", to: "07:00", tz: "America/Los_Angeles" });

    // Clear quiet hours
    const clearQuiet = await call(port, "/api/push/prefs", { method: "PATCH", headers: jsonHeaders, body: JSON.stringify({ quiet: null }) });
    assert.equal(clearQuiet.status, 200);
    assert.equal(JSON.parse(clearQuiet.body).prefs.quiet, null);

    // DELETE /api/push/subscription removes subscription
    const delSub = await call(port, "/api/push/subscription", { method: "DELETE", headers: { cookie, "x-peers": "1" } });
    assert.equal(delSub.status, 200);
    assert.equal(JSON.parse((await call(port, "/api/push", { headers: { cookie } })).body).subscribed, false);

    // Revoking a device also removes its push subscription
    const cookie2 = await pair(port, server);
    const state2 = JSON.parse((await call(port, "/api/state", { headers: { cookie: cookie2 } })).body) as { device: string };
    assert.equal((await call(port, "/api/push/subscription", {
      method: "PUT",
      headers: { cookie: cookie2, "x-peers": "1", "content-type": "application/json" },
      body: JSON.stringify({ endpoint: "https://web.push.apple.com/QDevice2", keys: mkKeys() }),
    })).status, 200);
    assert.equal(fx.app.push.isSubscribed(state2.device), true);
    const rev = await call(port, `/api/devices/${state2.device}`, { method: "DELETE", headers: { cookie, "x-peers": "1" } });
    assert.equal(rev.status, 200);
    assert.equal(fx.app.push.isSubscribed(state2.device), false, "revoking device removes its push subscription");
  } finally {
    await server.close();
    await fx.close();
  }
});

test("GET /api/file/versions and POST /api/file/restore enforce auth, CSRF, path policy, 409 conflicts, and return the page (ADR 0021)", async () => {
  await withServer(async (port, server, root, fx) => {
    const plan = "Projects/Alpha/Plan.md";
    const original = BASE_FILES[plan]!;
    const edited = "# Plan\n\nEdited via agent.\n";

    // Unauthenticated requests return 401 (with X-Peers on POST so CSRF passes first).
    assert.equal((await call(port, `/api/file/versions?path=${encodeURIComponent(plan)}`)).status, 401);
    assert.equal((await call(port, "/api/file/restore", {
      method: "POST",
      headers: { "content-type": "application/json", "x-peers": "1" },
      body: JSON.stringify({ path: plan, n: 1, expect_hash: "a" }),
    })).status, 401);

    const cookie = await pair(port, server);
    const jsonH = { cookie, "content-type": "application/json", "x-peers": "1" };

    // POST without X-Peers returns 403.
    assert.equal((await call(port, "/api/file/restore", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ path: plan, n: 1, expect_hash: "a" }),
    })).status, 403);

    // Path policy (#1) enforced on both routes.
    assert.equal((await call(port, `/api/file/versions?path=${encodeURIComponent(".peers/vault.json")}`, { headers: { cookie } })).status, 403);
    assert.equal((await call(port, "/api/file/restore", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: "../secret.md", n: 1, expect_hash: "a" }),
    })).status, 403);

    // Edit file so we have v1 (original) and v2 (edited).
    writeFileSync(join(root, plan), edited);
    fx.watcher.emit(plan);

    const fileRes = await call(port, `/api/file?path=${encodeURIComponent(plan)}`, { headers: { cookie } });
    assert.equal(fileRes.status, 200);
    const fileBody = JSON.parse(fileRes.body) as { hash: string; version: number; change?: { base_n?: number } };
    assert.equal(fileBody.version, 2);
    assert.equal(fileBody.change?.base_n, 1);

    const verRes = await call(port, `/api/file/versions?path=${encodeURIComponent(plan)}`, { headers: { cookie } });
    assert.equal(verRes.status, 200);
    const verBody = JSON.parse(verRes.body) as { versions: { n: number; author: string; author_name: string; at: string; size: number; current: boolean }[] };
    assert.equal(verBody.versions.length, 2);
    assert.equal(verBody.versions[0]!.n, 2);
    assert.equal(verBody.versions[0]!.current, true);
    assert.equal(verBody.versions[1]!.n, 1);
    assert.equal(verBody.versions[1]!.current, false);

    // Stale expect_hash answers 409 and writes nothing.
    const staleRes = await call(port, "/api/file/restore", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: plan, n: 1, expect_hash: "0".repeat(64) }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(JSON.parse(staleRes.body).error, "This page changed again. Open it before you restore.");

    // Read-only path answers 409.
    fx.app.updateLayout({ ...fx.app.layout, readonly: ["Projects/Alpha/**"] });
    const roRes = await call(port, "/api/file/restore", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: plan, n: 1, expect_hash: fileBody.hash }),
    });
    assert.equal(roRes.status, 409);
    assert.equal(JSON.parse(roRes.body).error, "This page is read-only.");

    // Remove readonly and restore v1 -> 200 returning the page shape.
    fx.app.updateLayout({ ...fx.app.layout, readonly: [] });
    const okRes = await call(port, "/api/file/restore", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: plan, n: 1, expect_hash: fileBody.hash }),
    });
    assert.equal(okRes.status, 200, okRes.body);
    const restored = JSON.parse(okRes.body) as { path: string; content: string; version: number; previous_version?: number; change?: unknown; author_name: string };
    assert.equal(restored.path, plan);
    assert.equal(restored.content, original);
    assert.equal(restored.version, 3);
    assert.equal(restored.previous_version, 2);
    assert.equal(restored.author_name, "you");
    assert.equal(restored.change, undefined);

    // Read-only history/ with an unrecorded text on disk answers 409 and leaves the file untouched.
    const unsaved = "# Plan\n\nUnrecorded while history is read-only.\n";
    const historyDir = join(fx.state, "history");
    chmodSync(historyDir, 0o500);
    try {
      writeFileSync(join(root, plan), unsaved);
      const unsavedFileRes = await call(port, `/api/file?path=${encodeURIComponent(plan)}`, { headers: { cookie } });
      const unsavedHash = (JSON.parse(unsavedFileRes.body) as { hash: string }).hash;
      const failRestoreRes = await call(port, "/api/file/restore", {
        method: "POST",
        headers: jsonH,
        body: JSON.stringify({ path: plan, n: 1, expect_hash: unsavedHash }),
      });
      assert.equal(failRestoreRes.status, 409);
      assert.equal(JSON.parse(failRestoreRes.body).error, "Could not save the current text. Nothing was changed.");
      assert.equal(readFileSync(join(root, plan), "utf8"), unsaved);
    } finally {
      chmodSync(historyDir, 0o700);
    }

    // Once the folder becomes an app folder, versions is empty, readFile omits version, and restore returns 409 (U1-4).
    writeFileSync(join(root, "Projects/Alpha/peers.app.json"), JSON.stringify({ name: "Alpha app" }));
    fx.watcher.emit("Projects/Alpha/peers.app.json");
    const appVerRes = await call(port, `/api/file/versions?path=${encodeURIComponent(plan)}`, { headers: { cookie } });
    assert.equal(appVerRes.status, 200);
    assert.deepEqual(JSON.parse(appVerRes.body).versions, []);
    const appFileRes = await call(port, `/api/file?path=${encodeURIComponent(plan)}`, { headers: { cookie } });
    const appFileBody = JSON.parse(appFileRes.body) as { hash: string; version?: number; change?: { base_n?: number } };
    assert.equal(appFileBody.version, undefined);
    assert.equal(appFileBody.change?.base_n, undefined);
    const appRestoreRes = await call(port, "/api/file/restore", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: plan, n: 1, expect_hash: appFileBody.hash }),
    });
    assert.equal(appRestoreRes.status, 409);
    assert.equal(JSON.parse(appRestoreRes.body).error, "This file has no history here.");
  });
});

test("fix 8: changing settings.origin applies to push availability and routes at once without restart", async () => {
  const mkKeys = (): { p256dh: string; auth: string } => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return {
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    };
  };

  const fx = await makeVault();
  // Start with a saved origin and no opts.origin, then change and clear it while the server stays running.
  fx.app.updateSettings({ origin: "https://first.example" });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    const cookie = await pair(port, server);
    const jsonHeaders = { cookie, "x-peers": "1", "content-type": "application/json" };

    assert.equal(JSON.parse((await call(port, "/api/push", { headers: { cookie } })).body).available, true);
    assert.deepEqual(fx.app.push.availability(), { available: true, origin: "https://first.example" });

    // Change origin in Settings -> applies immediately.
    fx.app.updateSettings({ origin: "https://second.example" });
    assert.deepEqual(fx.app.push.availability(), { available: true, origin: "https://second.example" });

    // Clear origin in Settings -> GET /api/push immediately reports unavailable (no_https_origin).
    fx.app.updateSettings({ origin: undefined });
    const cleared = JSON.parse((await call(port, "/api/push", { headers: { cookie } })).body) as { available: boolean; reason?: string };
    assert.equal(cleared.available, false);
    assert.equal(cleared.reason, "no_https_origin");

    // Set an HTTPS origin again -> GET /api/push and PUT /api/push/subscription work immediately with no restart.
    fx.app.updateSettings({ origin: "https://third.example" });
    const restored = JSON.parse((await call(port, "/api/push", { headers: { cookie } })).body) as { available: boolean; public_key?: string };
    assert.equal(restored.available, true);
    assert.equal(typeof restored.public_key, "string");
    const subRes = await call(port, "/api/push/subscription", {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/live-origin", keys: mkKeys() }),
    });
    assert.equal(subRes.status, 200);
  } finally {
    await server.close();
    await fx.close();
  }
});

test("U2: /api/file/deleted, /api/file/versions, /api/file/restore and /api/file/forget enforce auth, CSRF, origin, path policy, readonly, 409/404, 200 cap and no text leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-u2-routes-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  const outsideFile = join(dir, "outside-secret.md");
  const secretBody = "# Secret\n\nULTRA_SECRET_DELETED_BODY_9911.\n";
  const readonlyBody = "# Generated\n\nReadonly generated note.\n";
  const logs: string[] = [];
  try {
    writeFileSync(outsideFile, "# Outside\n\nDo not read me.\n");
    writeFiles(root, {
      ...BASE_FILES,
      "Projects/Alpha/Deep/Gone.md": secretBody,
      "Generated/Out.md": readonlyBody,
      ".peers/layout.json": JSON.stringify({ readonly: ["Generated"] }),
    });
    symlinkSync(outsideFile, join(root, "Projects/Alpha/EscapeLink.md"));

    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const watcher = new ManualWatcher();
    const app = await VaultApp.open({
      root, stateDir: state, clock,
      engine: new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() }),
      watcher,
      appSandbox: "none",
      log: (line) => logs.push(line),
    });
    app.startWatching();
    const server = new VaultServer(app, { port: 0 });
    const port = await server.listen();
    try {
      const cookie = await pair(port, server);
      const jsonH = { cookie, "x-peers": "1", "content-type": "application/json" };
      const deepPath = "Projects/Alpha/Deep/Gone.md";
      const roPath = "Generated/Out.md";
      const plan = "Projects/Alpha/Plan.md";

      // Delete deep page AND its parent folder, plus delete the readonly page.
      clock.advance(60_000);
      const delAt = clock.now().toISOString();
      rmSync(join(root, "Projects/Alpha/Deep"), { recursive: true, force: true });
      rmSync(join(root, roPath));
      app.scan();

      // 1) Auth (401 without session) on all four routes.
      assert.equal((await call(port, "/api/file/deleted")).status, 401);
      assert.equal((await call(port, `/api/file/versions?path=${encodeURIComponent(deepPath)}`)).status, 401);
      assert.equal((await call(port, "/api/file/restore", { method: "POST", headers: { "x-peers": "1", "content-type": "application/json" }, body: JSON.stringify({ path: deepPath, n: 1 }) })).status, 401);
      assert.equal((await call(port, "/api/file/forget", { method: "POST", headers: { "x-peers": "1", "content-type": "application/json" }, body: JSON.stringify({ path: deepPath }) })).status, 401);

      // 2) CSRF (403 without X-Peers) and Origin / Sec-Fetch-Site checks (403).
      assert.equal((await call(port, "/api/file/restore", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ path: deepPath, n: 1 }) })).status, 403);
      assert.equal((await call(port, "/api/file/forget", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ path: deepPath }) })).status, 403);
      for (const badHeaders of [{ origin: "null" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
        assert.equal((await call(port, "/api/file/deleted", { headers: { cookie, ...badHeaders } })).status, 403);
        assert.equal((await call(port, `/api/file/versions?path=${encodeURIComponent(deepPath)}`, { headers: { cookie, ...badHeaders } })).status, 403);
      }
      for (const badOrigin of ["https://evil.example", "null"]) {
        assert.equal((await call(port, "/api/file/restore", { method: "POST", headers: { ...jsonH, origin: badOrigin }, body: JSON.stringify({ path: deepPath, n: 1 }) })).status, 403);
        assert.equal((await call(port, "/api/file/forget", { method: "POST", headers: { ...jsonH, origin: badOrigin }, body: JSON.stringify({ path: deepPath }) })).status, 403);
      }

      // 3) Path policy (403 for .., absolute, Windows drive/traversal, hidden .peers, symlink).
      for (const badPath of ["../outside-secret.md", "..\\outside-secret.md", "/etc/passwd", "C:\\secret.md", ".peers/vault.json", "Projects/Alpha/EscapeLink.md"]) {
        assert.equal((await call(port, `/api/file/versions?path=${encodeURIComponent(badPath)}`, { headers: { cookie } })).status, 403, `versions refuses ${badPath}`);
        assert.equal((await call(port, "/api/file/restore", { method: "POST", headers: jsonH, body: JSON.stringify({ path: badPath, n: 1 }) })).status, 403, `restore refuses ${badPath}`);
        assert.equal((await call(port, "/api/file/forget", { method: "POST", headers: jsonH, body: JSON.stringify({ path: badPath }) })).status, 403, `forget refuses ${badPath}`);
      }

      // 4) GET /api/file/deleted & GET /api/tree deleted_count; no text leaked in body.
      const delRes = await call(port, "/api/file/deleted", { headers: { cookie } });
      assert.equal(delRes.status, 200);
      assert.doesNotMatch(delRes.body, /ULTRA_SECRET_DELETED_BODY_9911/, "deleted list never leaks page text");
      const delPages = JSON.parse(delRes.body).pages as { path: string; deleted_at: string; deleted_by: string; deleted_by_name: string; size: number; versions: number; last_n: number; readonly?: boolean }[];
      assert.equal(delPages.length, 2);
      assert.ok(delPages.some((p) => p.path === deepPath && p.last_n === 1 && p.versions === 1 && p.deleted_by === "" && p.deleted_by_name === ""));
      assert.ok(delPages.some((p) => p.path === roPath && p.readonly === true));

      const treeRes = await call(port, "/api/tree", { headers: { cookie } });
      assert.equal(treeRes.status, 200);
      assert.equal(JSON.parse(treeRes.body).deleted_count, 2);

      // 5) GET /api/file/versions for deleted writable and readonly pages.
      const deepVerRes = await call(port, `/api/file/versions?path=${encodeURIComponent(deepPath)}`, { headers: { cookie } });
      assert.equal(deepVerRes.status, 200);
      const deepVer = JSON.parse(deepVerRes.body) as { deleted?: boolean; deleted_at?: string; can_restore?: boolean; versions: { n: number; current: boolean }[] };
      assert.equal(deepVer.deleted, true);
      assert.equal(deepVer.deleted_at, delAt);
      assert.equal(deepVer.can_restore, true);
      assert.equal(deepVer.versions.length, 1);
      assert.equal(deepVer.versions[0]!.current, false);

      const roVerRes = await call(port, `/api/file/versions?path=${encodeURIComponent(roPath)}`, { headers: { cookie } });
      assert.equal(roVerRes.status, 200);
      assert.equal(JSON.parse(roVerRes.body).can_restore, false);

      // 6) Readonly deleted page cannot be restored (409) and nothing is written.
      const roRestore = await call(port, "/api/file/restore", { method: "POST", headers: jsonH, body: JSON.stringify({ path: roPath, n: 1 }) });
      assert.equal(roRestore.status, 409);
      assert.equal(existsSync(join(root, roPath)), false);

      // 7) Living page cannot be restored without expect_hash (409 "A page is there already.") and nothing is written.
      const planBefore = readFileSync(join(root, plan), "utf8");
      const conflictRes = await call(port, "/api/file/restore", { method: "POST", headers: jsonH, body: JSON.stringify({ path: plan, n: 1 }) });
      assert.equal(conflictRes.status, 409);
      assert.equal(JSON.parse(conflictRes.body).error, "A page is there already.");
      assert.equal(readFileSync(join(root, plan), "utf8"), planBefore);

      // 8) POST /api/file/forget on a living page returns 404 and removes NOTHING!
      const forgetLiving = await call(port, "/api/file/forget", { method: "POST", headers: jsonH, body: JSON.stringify({ path: plan }) });
      assert.equal(forgetLiving.status, 404);
      assert.equal(app.history.list(plan).length, 1, "living page history untouched by forget");
      assert.equal((await call(port, "/api/file/forget", { method: "POST", headers: jsonH, body: JSON.stringify({ path: "Projects/Alpha/NeverExisted.md" }) })).status, 404);

      // 9) POST /api/file/restore on deleted page creates missing folders, restores text, adds version with after_delete_at.
      clock.advance(60_000);
      const restoreRes = await call(port, "/api/file/restore", { method: "POST", headers: jsonH, body: JSON.stringify({ path: deepPath, n: 1 }) });
      assert.equal(restoreRes.status, 200, restoreRes.body);
      const restoredPage = JSON.parse(restoreRes.body) as { path: string; content: string; version: number };
      assert.equal(restoredPage.path, deepPath);
      assert.equal(restoredPage.content, secretBody);
      assert.equal(restoredPage.version, 2);
      assert.equal(readFileSync(join(root, deepPath), "utf8"), secretBody);

      const afterVer = JSON.parse((await call(port, `/api/file/versions?path=${encodeURIComponent(deepPath)}`, { headers: { cookie } })).body) as {
        deleted?: boolean;
        versions: { n: number; current: boolean; after_delete_at?: string }[];
      };
      assert.equal(afterVer.deleted, undefined);
      assert.equal(afterVer.versions.length, 2);
      assert.equal(afterVer.versions[0]!.current, true);
      assert.equal(afterVer.versions[0]!.after_delete_at, delAt);

      // 10) POST /api/file/forget on deleted page removes its history permanently.
      const forgetRes = await call(port, "/api/file/forget", { method: "POST", headers: jsonH, body: JSON.stringify({ path: roPath }) });
      assert.equal(forgetRes.status, 200);
      assert.deepEqual(JSON.parse(forgetRes.body), { ok: true });
      assert.equal((await call(port, `/api/file/versions?path=${encodeURIComponent(roPath)}`, { headers: { cookie } })).status, 404);
      assert.equal(JSON.parse((await call(port, "/api/file/deleted", { headers: { cookie } })).body).pages.length, 0);

      // 11) Cap at 200 entries, newest first, with `more: true` and deleted_count > 200 for "200+".
      mkdirSync(join(root, "Bulk"), { recursive: true });
      for (let i = 0; i < 205; i++) {
        const rel = `Bulk/Item-${String(i).padStart(3, "0")}.md`;
        writeFileSync(join(root, rel), `# Item ${i}\n\nBody ${i}\n`);
      }
      app.scan();
      for (let i = 0; i < 205; i++) {
        clock.advance(1_000);
        const rel = `Bulk/Item-${String(i).padStart(3, "0")}.md`;
        rmSync(join(root, rel));
        watcher.emit(rel);
      }
      const cappedBody = JSON.parse((await call(port, "/api/file/deleted", { headers: { cookie } })).body) as {
        pages: { path: string }[];
        more?: boolean;
      };
      assert.equal(cappedBody.pages.length, 200, "GET /api/file/deleted capped at 200");
      assert.equal(cappedBody.more, true, "GET /api/file/deleted sets more=true above 200");
      assert.equal(cappedBody.pages[0]!.path, "Bulk/Item-204.md", "newest deleted page first");
      assert.equal(cappedBody.pages[199]!.path, "Bulk/Item-005.md", "200th newest included, oldest 5 excluded");
      const overTree = JSON.parse((await call(port, "/api/tree", { headers: { cookie } })).body) as { deleted_count: number };
      assert.ok(overTree.deleted_count > 200, `GET /api/tree deleted_count > 200 for 200+ (got ${overTree.deleted_count})`);

      // Forgetting 5 leaves exactly 200: `more` clears and deleted_count is 200.
      for (let i = 0; i < 5; i++) {
        app.forgetDeletedFile(`Bulk/Item-${String(i).padStart(3, "0")}.md`);
      }
      const exactBody = JSON.parse((await call(port, "/api/file/deleted", { headers: { cookie } })).body) as {
        pages: { path: string }[];
        more?: boolean;
      };
      assert.equal(exactBody.pages.length, 200);
      assert.equal(exactBody.more, undefined, "exactly 200 has no more flag");
      assert.equal(JSON.parse((await call(port, "/api/tree", { headers: { cookie } })).body).deleted_count, 200);

      // 11b) Restore when a part of the path is a file returns 409 ("A file is in the way: <part>."), not 500.
      rmSync(join(root, "Bulk"), { recursive: true, force: true });
      writeFileSync(join(root, "Bulk"), "blocking file\n");
      const blockedRes = await call(port, "/api/file/restore", {
        method: "POST", headers: jsonH, body: JSON.stringify({ path: "Bulk/Item-204.md", n: 1 }),
      });
      assert.equal(blockedRes.status, 409);
      assert.equal(JSON.parse(blockedRes.body).error, "A file is in the way: Bulk.");

      // 12) Deleted page text never appears in logs.
      assert.equal(logs.some((l) => l.includes("ULTRA_SECRET_DELETED_BODY_9911")), false, "deleted page text never logged");
    } finally {
      await server.close();
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2 fix 1: POST /api/files/move returns 409 for single-file and folder clashes with deleted pages", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    const jsonH = { cookie, "x-peers": "1", "content-type": "application/json" };

    // Single file clash: B has 3 versions, deleted, then A moved onto B -> 409.
    writeFiles(root, { "Notes/A.md": "a1\n", "Notes/B.md": "b1\n" });
    fx.app.scan();
    fx.clock.advance(3600_000);
    writeFileSync(join(root, "Notes/B.md"), "b2\n");
    fx.app.scan();
    fx.clock.advance(3600_000);
    writeFileSync(join(root, "Notes/B.md"), "b3\n");
    fx.app.scan();
    assert.equal((await call(port, "/api/files/delete", {
      method: "POST", headers: jsonH, body: JSON.stringify({ path: "Notes/B.md" }),
    })).status, 200);

    const clashFile = await call(port, "/api/files/move", {
      method: "POST", headers: jsonH, body: JSON.stringify({ from: "Notes/A.md", to: "Notes/B.md" }),
    });
    assert.equal(clashFile.status, 409);
    assert.equal(
      JSON.parse(clashFile.body).error,
      "A deleted page named Notes/B.md is still kept. Bring it back or delete it for good first.",
    );
    assert.equal(fx.app.history.list("Notes/B.md").length, 3);
    assert.ok(fx.app.history.getDeleted("Notes/B.md"));
    assert.equal(readFileSync(join(root, "Notes/A.md"), "utf8"), "a1\n");

    // Delete for good on B -> move succeeds.
    assert.equal((await call(port, "/api/file/forget", {
      method: "POST", headers: jsonH, body: JSON.stringify({ path: "Notes/B.md" }),
    })).status, 200);
    const moveOk = await call(port, "/api/files/move", {
      method: "POST", headers: jsonH, body: JSON.stringify({ from: "Notes/A.md", to: "Notes/B.md" }),
    });
    assert.equal(moveOk.status, 200);

    // Folder clash: 4 clashes among 10 pages -> 409 with first name and "and 3 more".
    const folderFiles: Record<string, string> = {};
    for (let i = 0; i < 10; i++) {
      folderFiles[`MoveSrc/p${i}.md`] = `src ${i}\n`;
      if (i < 4) folderFiles[`MoveDst/p${i}.md`] = `dst ${i}\n`;
    }
    writeFiles(root, folderFiles);
    fx.app.scan();
    for (let i = 0; i < 4; i++) {
      fx.app.deleteFile(`MoveDst/p${i}.md`);
    }
    rmSync(join(root, "MoveDst"), { recursive: true, force: true });

    const clashFolder = await call(port, "/api/files/move", {
      method: "POST", headers: jsonH, body: JSON.stringify({ from: "MoveSrc", to: "MoveDst" }),
    });
    assert.equal(clashFolder.status, 409);
    assert.equal(
      JSON.parse(clashFolder.body).error,
      "Deleted pages named MoveDst/p0.md and 3 more are still kept. Bring them back or delete them for good first.",
    );
    assert.equal(existsSync(join(root, "MoveDst")), false);
    assert.equal(existsSync(join(root, "MoveSrc/p0.md")), true);
    assert.equal(fx.app.history.list("MoveDst/p0.md").length, 1);
  });
});

test("serveRaw streams inline audio with HTTP Range (206/416/HEAD) and malformed static paths return 400", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    const clip = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00"), Buffer.from("0123456789abcdefghij")]);
    mkdirSync(join(root, "Notes"), { recursive: true });
    writeFileSync(join(root, "Notes/sample.mp3"), clip);
    fx.app.scan();

    // Malformed percent-encoding in static path returns 400 instead of throwing 500.
    const bad = await call(port, "/%ZZ");
    assert.equal(bad.status, 400);

    // HEAD returns audio/mpeg + Accept-Ranges + exact Content-Length without body.
    const head = await call(port, `/api/raw?path=${encodeURIComponent("Notes/sample.mp3")}`, {
      method: "HEAD",
      headers: { cookie },
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-type"], "audio/mpeg");
    assert.equal(head.headers["accept-ranges"], "bytes");
    assert.equal(head.headers["content-length"], String(clip.length));
    assert.equal(head.body, "");

    // Byte range request returns 206 Partial Content with exact slice.
    const partial = await call(port, `/api/raw?path=${encodeURIComponent("Notes/sample.mp3")}`, {
      headers: { cookie, range: "bytes=10-19" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers["content-range"], `bytes 10-19/${clip.length}`);
    assert.equal(partial.headers["content-length"], "10");
    assert.equal(partial.body, "0123456789");

    // Out-of-bounds range returns 416.
    const oob = await call(port, `/api/raw?path=${encodeURIComponent("Notes/sample.mp3")}`, {
      headers: { cookie, range: "bytes=999-1000" },
    });
    assert.equal(oob.status, 416);
    assert.equal(oob.headers["content-range"], `bytes */${clip.length}`);

    // readFile classifies .mp3 as audio.
    const meta = fx.app.readFile("Notes/sample.mp3") as { kind: string };
    assert.equal(meta.kind, "audio");
  });
});

test("FsWatcher handles asynchronous handle errors without crashing the process", async () => {
  const { FsWatcher } = await import("../src/vault/watch.ts");
  const dir = mkdtempSync(join(tmpdir(), "peers-watch-err-"));
  const seen: unknown[] = [];
  const watcher = new FsWatcher(dir, (err) => seen.push(err));
  try {
    watcher.start(() => {});
    const handle = Reflect.get(watcher, "handle") as import("node:fs").FSWatcher | undefined;
    assert.ok(handle, "watcher created an fs handle");
    assert.doesNotThrow(() => handle.emit("error", Object.assign(new Error("EACCES simulated"), { code: "EACCES" })));
    assert.equal(seen.length, 1);
    assert.equal(Reflect.get(watcher, "handle"), undefined, "failed handle is torn down cleanly");
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search excludes layout.hidden and __pycache__/*.pyc by default and supports ?hidden=1", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    mkdirSync(join(root, "raw"), { recursive: true });
    mkdirSync(join(root, "scripts/__pycache__"), { recursive: true });
    mkdirSync(join(root, "Projects"), { recursive: true });
    writeFileSync(join(root, "raw/old-dump.md"), "uniquezebra archived note\n");
    writeFileSync(join(root, "scripts/__pycache__/mod.cpython-311.pyc"), "uniquezebra binary\n");
    writeFileSync(join(root, "Projects/active.md"), "# Active\nuniquezebra visible note\n");
    fx.app.updateLayout({ ...fx.app.layout, hidden: ["raw"] });
    fx.app.scan();

    const def = await call(port, `/api/search?q=${encodeURIComponent("uniquezebra")}`, { headers: { cookie } });
    assert.equal(def.status, 200);
    const defPaths = (JSON.parse(def.body).results as { path: string }[]).map((r) => r.path);
    assert.deepEqual(defPaths, ["Projects/active.md"]);

    const withHidden = await call(port, `/api/search?q=${encodeURIComponent("uniquezebra")}&hidden=1`, { headers: { cookie } });
    assert.equal(withHidden.status, 200);
    const allPaths = (JSON.parse(withHidden.body).results as { path: string }[]).map((r) => r.path);
    assert.equal(allPaths[0], "Projects/active.md", "visible results rank before hidden results");
    assert.equal(allPaths.includes("raw/old-dump.md"), true);
    assert.equal(allPaths.some((p) => p.includes("__pycache__") || p.endsWith(".pyc")), false);
  });
});

test("uploadFile, inline PUT /api/file with conflict check, GET /api/file/version, delete Undo, chat attachments, and POST /api/tasks/add", async () => {
  await withServer(async (port, server, root, fx) => {
    const cookie = await pair(port, server);
    const hdrs = { cookie, "x-peers": "1" };
    const jsonH = { ...hdrs, "content-type": "application/json" };

    mkdirSync(join(root, "Projects"), { recursive: true });
    writeFileSync(join(root, "Projects/plan.org"), "#+TITLE: Plan\n\n* First note\n");
    fx.app.scan();

    // 1. Upload file + conflict=rename + conflict=error
    const up1 = await call(port, `/api/files/upload?dir=${encodeURIComponent("Projects")}&name=${encodeURIComponent("clip.mp3")}`, {
      method: "POST",
      headers: { ...hdrs, "content-type": "audio/mpeg" },
      body: Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00abc"),
    });
    assert.equal(up1.status, 200);
    assert.equal(JSON.parse(up1.body).path, "Projects/clip.mp3");

    const upConflict = await call(port, `/api/files/upload?dir=${encodeURIComponent("Projects")}&name=${encodeURIComponent("clip.mp3")}`, {
      method: "POST",
      headers: { ...hdrs, "content-type": "audio/mpeg" },
      body: Buffer.from("dup"),
    });
    assert.equal(upConflict.status, 409);

    const upRenamed = await call(port, `/api/files/upload?dir=${encodeURIComponent("Projects")}&name=${encodeURIComponent("clip.mp3")}&conflict=rename`, {
      method: "POST",
      headers: { ...hdrs, "content-type": "audio/mpeg" },
      body: Buffer.from("dup2"),
    });
    assert.equal(upRenamed.status, 200);
    assert.equal(JSON.parse(upRenamed.body).path, "Projects/clip (2).mp3");

    // 2. Inline PUT /api/file + expect_hash conflict + GET /api/file/version
    const before = fx.app.readFile("Projects/plan.org") as { hash: string; version: number };
    const saved = await call(port, "/api/file", {
      method: "PUT",
      headers: jsonH,
      body: JSON.stringify({ path: "Projects/plan.org", content: "#+TITLE: Plan\n\n* Updated note\n", expect_hash: before.hash }),
    });
    assert.equal(saved.status, 200);
    const savedBody = JSON.parse(saved.body) as { hash: string; previous_version: number; content: string };
    assert.equal(savedBody.content.includes("Updated note"), true);
    assert.equal(typeof savedBody.previous_version, "number");

    const stalePut = await call(port, "/api/file", {
      method: "PUT",
      headers: jsonH,
      body: JSON.stringify({ path: "Projects/plan.org", content: "stale", expect_hash: before.hash }),
    });
    assert.equal(stalePut.status, 409);

    const verRes = await call(port, `/api/file/version?path=${encodeURIComponent("Projects/plan.org")}&n=${savedBody.previous_version}`, {
      headers: { cookie },
    });
    assert.equal(verRes.status, 200);
    const verBody = JSON.parse(verRes.body) as { content: string; current_content: string };
    assert.equal(verBody.content.includes("First note"), true);
    assert.equal(verBody.current_content.includes("Updated note"), true);

    // 3. POST /api/tasks/add appends an Org NEXT task with DEADLINE and supports Undo
    const addTaskRes = await call(port, "/api/tasks/add", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: "Projects/plan.org", title: "Send follow-up email", todo: "NEXT", date: "2026-12-15" }),
    });
    assert.equal(addTaskRes.status, 200);
    const addTaskBody = JSON.parse(addTaskRes.body) as { tasks: { tasks: { title: string; todo?: string; date?: string }[] }; previous_version?: number };
    const added = addTaskBody.tasks.tasks.find((t) => t.title === "Send follow-up email");
    assert.ok(added, "newly added task appears in /api/tasks");
    assert.equal(added?.todo, "NEXT");
    assert.equal(added?.date, "2026-12-15");

    // 4. POST /api/files/delete returns version for Undo
    const delRes = await call(port, "/api/files/delete", {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ path: "Projects/plan.org" }),
    });
    assert.equal(delRes.status, 200);
    const delBody = JSON.parse(delRes.body) as { ok: true; version?: number };
    assert.equal(typeof delBody.version, "number");

    // 5. Chat attachment upload, fetch, and message delivery
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const attUp = await call(port, `/api/chat/attachments?name=${encodeURIComponent("screen.png")}`, {
      method: "POST",
      headers: { ...hdrs, "content-type": "image/png" },
      body: pngBytes,
    });
    assert.equal(attUp.status, 200);
    const att = JSON.parse(attUp.body) as { id: string; name: string; mime: string; url: string };
    assert.match(att.id, /^chat-[a-f0-9]{20}$/);

    const attGet = await call(port, att.url, { headers: { cookie } });
    assert.equal(attGet.status, 200);
    assert.equal(attGet.headers["content-type"], "image/png");

    const vaultBot = fx.app.registry.list().find((b) => b.kind === "vault")!;
    const msgRes = await call(port, `/api/bots/${vaultBot.def.id}/messages`, {
      method: "POST",
      headers: jsonH,
      body: JSON.stringify({ text: "", context: { attachment_ids: [att.id] } }),
    });
    assert.equal(msgRes.status, 200);
    const { thread_id } = JSON.parse(msgRes.body) as { thread_id: string };
    const threadRes = await call(port, `/api/threads/${thread_id}`, { headers: { cookie } });
    assert.equal(threadRes.status, 200);
    const msgs = JSON.parse(threadRes.body).messages as { role: string; text: string; attachments?: { id: string; name: string }[] }[];
    const ownerMsg = msgs.find((m) => m.role === "owner");
    assert.ok(ownerMsg);
    assert.equal(ownerMsg?.attachments?.[0]?.id, att.id);
    assert.equal(ownerMsg?.attachments?.[0]?.name, "screen.png");
    assert.equal(ownerMsg?.text.includes("[[peers:attachments]]"), false, "display text strips attachment envelope");
  });
});

test("#11 #17: capture HTTP routes recheck access and reconcile the same id", async () => {
  await withServer(async (port, server, root, fx) => {
    const member = fx.app.createUser("Jo", "member");
    const cookie = await pair(port, server, member.id);
    const owner = await pair(port, server);
    const post = (path: string, body: unknown, as = cookie) => call(port, path, {
      method: "POST", headers: { cookie: as, "content-type": "application/json", "x-peers": "1" }, body: JSON.stringify(body),
    });
    const draft = { kind: "append", path: "Welcome.md", title: "New entry", text: "Only once." };
    assert.equal((await call(port, "/api/capture/targets")).status, 401);
    assert.equal((await call(port, "/api/capture", { method: "POST", headers: { cookie } })).status, 403);
    const preview = await post("/api/capture/preview", draft);
    assert.equal(preview.status, 200);
    const req = { id: "capture-0123456789", draft, version: JSON.parse(preview.body).version };
    const saved = await post("/api/capture", req);
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse((await post("/api/capture", req)).body), JSON.parse(saved.body));
    assert.equal(readFileSync(join(root, draft.path), "utf8").split(draft.text).length, 2);
    const result = (as: string) => call(port, "/api/capture/status?id=" + req.id, { headers: { cookie: as } });
    assert.equal(JSON.parse((await result(owner)).body).state, "missing");
    assert.equal((await post("/api/capture/undo", { id: req.id }, owner)).status, 404);
    assert.equal(JSON.parse((await result(cookie)).body).state, "saved");
    assert.equal((await post("/api/capture/undo", { id: req.id })).status, 200);
    assert.equal(readFileSync(join(root, draft.path), "utf8"), BASE_FILES[draft.path]);
    fx.app.updateUser(member.id, { disabled: true });
    assert.equal((await result(cookie)).status, 401);
  });
});
