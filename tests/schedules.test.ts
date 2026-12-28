/** Schedules (CONTRACT_TESTS #2), file-change triggers (#4), and definitions that need review (#5). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeSchedule, latestSlot, nextSlot } from "../src/vault/schedules.ts";
import { SPACE_NOTES_PROMPT, SPACE_WEEKLY_PROMPT } from "../src/vault/spaces.ts";
import { triggerThreadTitle } from "../src/vault/triggers.ts";
import { BadRequest, Conflict, Forbidden } from "../src/vault/http-errors.ts";
import { botFor, makeVault } from "./helpers.ts";

test("slot arithmetic in a time zone, across a daylight-saving change", () => {
  const s = { id: "s", every: "day" as const, at: "08:00", tz: "America/New_York", prompt: "p" };
  // New York is UTC-5 after clocks go back on 1 Nov 2026 (08:00 = 13:00 UTC), UTC-4 before.
  assert.equal(latestSlot(s, new Date("2026-11-06T14:00:00Z"))!.toISOString(), "2026-11-06T13:00:00.000Z");
  assert.equal(latestSlot(s, new Date("2026-11-06T12:30:00Z"))!.toISOString(), "2026-11-05T13:00:00.000Z");
  assert.equal(latestSlot(s, new Date("2026-11-02T14:00:00Z"))!.toISOString(), "2026-11-02T13:00:00.000Z");
  assert.equal(latestSlot(s, new Date("2026-10-30T14:00:00Z"))!.toISOString(), "2026-10-30T12:00:00.000Z");
  const weekday = { ...s, every: "weekday" as const, tz: "UTC" };
  assert.equal(latestSlot(weekday, new Date("2026-11-08T09:00:00Z"))!.toISOString(), "2026-11-06T08:00:00.000Z", "Sunday falls back to Friday");
  const hourly = { id: "h", every: "hours" as const, n: 2, tz: "UTC", prompt: "p" };
  assert.equal(latestSlot(hourly, new Date("2026-11-06T09:59:00Z"))!.toISOString(), "2026-11-06T08:00:00.000Z");
  assert.equal(nextSlot(hourly, new Date("2026-11-06T09:59:00Z"))!.toISOString(), "2026-11-06T10:00:00.000Z");
});

test("preview and dispatch agree at slot boundaries, weekends and clock changes (#2)", () => {
  const day = { id: "s", every: "day" as const, tz: "America/New_York", at: "08:00", prompt: "Review" };
  const check = (schedule: Parameters<typeof nextSlot>[0], now: string, expected: string) => {
    const next = nextSlot(schedule, new Date(now))!;
    assert.equal(next.toISOString(), expected, schedule.tz);
    assert.equal(latestSlot(schedule, next)?.getTime(), next.getTime(), "preview points to a dispatch slot");
    assert.ok(latestSlot(schedule, new Date(next.getTime() - 1))!.getTime() < next.getTime());
  };
  check({ ...day, every: "weekday" }, "2026-03-06T13:00:00Z", "2026-03-09T12:00:00.000Z");
  check({ ...day, every: "week", day: "sun" }, "2026-10-25T12:00:00Z", "2026-11-01T13:00:00.000Z");
  check({ ...day, at: "01:30" }, "2026-11-01T05:30:00Z", "2026-11-02T06:30:00.000Z");
  check({ ...day, every: "minutes", n: 5 }, "2026-12-31T23:55:00Z", "2027-01-01T00:00:00.000Z");
  check({ ...day, every: "hours", n: 5 }, "2026-12-31T03:05:00Z", "2026-12-31T05:00:00.000Z");
  check({ ...day, at: "02:30" }, "2026-03-08T06:15:00Z", "2026-03-08T07:30:00.000Z");
  check({ ...day, at: "02:30", tz: "Europe/Berlin" }, "2026-03-29T00:15:00Z", "2026-03-29T01:30:00.000Z");
  check({ ...day, tz: "Asia/Beirut", every: "hours", n: 6 }, "2026-03-28T20:00:00Z", "2026-03-28T22:00:00.000Z");
});

test("hourly labels describe the daily reset, including stored intervals longer than a day (#2)", () => {
  const rule = { id: "legacy", every: "hours" as const, tz: "Asia/Kathmandu", n: 48, prompt: "Check" };
  const start = new Date("2026-12-11T18:15:00Z"); // 12 December at local midnight
  const next = new Date("2026-12-12T18:15:00Z");
  assert.equal(describeSchedule(rule), "Daily at midnight");
  assert.deepEqual(nextSlot(rule, start), next);
  assert.deepEqual(latestSlot(rule, next), next);
  assert.equal(describeSchedule({ ...rule, n: 5 }), "Every 5 hours from midnight");
  assert.deepEqual(nextSlot({ ...rule, n: 5 }, new Date(next.getTime() - 2 * 3_600_000)), next);
});

test("every agent keeps its next run even when 60 other triggers run sooner (#2)", async () => {
  const fx = await makeVault({ start: "2026-11-06T12:00:00.000Z" });
  try {
    const { app } = fx;
    const tz = "America/New_York";
    app.updateSettings({ tz });
    const id = botFor(app, "Projects/Alpha");
    for (const path of ["", "Projects/Beta", "Areas/Finances"]) {
      app.updateBot(botFor(app, path), { triggers: Array.from({ length: 20 }, (_, i) => ({
        id: String(i), kind: "schedule", every: "minutes", n: 5, prompt: "Check", enabled: true,
      })) });
    }
    app.updateBot(id, { triggers: [
      { id: "weekly", kind: "schedule", every: "week", day: "mon", at: "08:00", prompt: "Plan", enabled: true },
    ] });
    const home = app.today() as { bots: { id: string; next_run?: unknown }[]; coming_up: { frequency: string; tz: string }[] };
    assert.equal(home.coming_up.length, 8);
    assert.ok(home.coming_up.every(c => c.tz === tz && c.frequency === "Every 5 minutes"));
    const next = { at: "2026-11-09T13:00:00.000Z", tz, label: "Every Monday at 08:00" };
    assert.deepEqual(home.bots.find(b => b.id === id)?.next_run, next);
    assert.deepEqual(app.botStatus(app.requireBot(id)).next_run, next);
  } finally { await fx.close(); }
});

test("agent settings show each schedule's next slot in the vault zone and hide inactive runs (#2, #5)", async () => {
  const fx = await makeVault({ start: "2026-11-06T12:00:00.000Z" });
  try {
    const { app } = fx;
    const id = botFor(app, "Projects/Alpha");
    app.updateSettings({ tz: "America/New_York" });
    app.updateBot(id, { triggers: [
      { id: "late", kind: "schedule", every: "day", at: "18:30", prompt: "Check", enabled: true },
      { id: "early", kind: "schedule", every: "day", at: "08:00", prompt: "Check", enabled: true },
      { id: "off", kind: "schedule", every: "hours", prompt: "Check", enabled: false },
      { id: "files", kind: "file_change", path: "", prompt: "Check", enabled: true },
    ] });
    const expected = [
      { trigger_id: "early", at: "2026-11-06T13:00:00.000Z" },
      { trigger_id: "late", at: "2026-11-06T23:30:00.000Z" },
    ];
    assert.deepEqual(app.botDetail(id).schedule, { tz: "America/New_York", next: expected });
    app.updateBot(id, { paused: true });
    assert.deepEqual(app.botDetail(id).schedule.next, []);
    app.updateBot(id, { paused: false, needs_review: true });
    assert.deepEqual(app.botDetail(id).schedule.next, []);
    app.updateBot(id, { needs_review: false, if_version: app.botDetail(id).version! });
    assert.deepEqual(app.botDetail(id).schedule.next, expected);
    app.archive("Projects/Alpha");
    assert.deepEqual(app.botDetail(id).schedule.next, []);
  } finally { await fx.close(); }
});

test("a pause during a run prevents a second schedule or file trigger using the old settings (#2, #4, #5)", async (t) => {
  const fx = await makeVault({ start: "2026-11-06T12:00:00.000Z" });
  try {
    const { app } = fx;
    const id = botFor(app, "Projects/Alpha");
    app.updateBot(id, { triggers: [
      { id: "a", kind: "schedule", every: "hours", prompt: "First", enabled: true },
      { id: "b", kind: "schedule", every: "hours", prompt: "Second", enabled: true },
      { id: "c", kind: "file_change", path: "", prompt: "Files", enabled: true },
    ] });
    app.triggers.onChange({ path: "Projects/Alpha/Plan.md", op: "write", author: "owner", created: false, outsideScope: false });
    assert.equal(await app.triggers.tick(), 0);
    fx.clock.advance(3600_000);
    const started: string[] = [];
    t.mock.method(app.triggers, "fire", async (_agent: string, trigger: string) => {
      started.push(trigger);
      if (trigger === "a") app.updateBot(id, { paused: true });
      return true;
    });
    assert.equal(await app.triggers.tick(), 1);
    assert.deepEqual(started, ["a"]);
    assert.equal(await app.triggers.tick(), 0);
    app.updateBot(id, { paused: false });
    assert.equal(await app.triggers.tick(), 1);
    assert.deepEqual(started, ["a", "b"], "one missed slot catches up and stale file changes stay dropped");
  } finally { await fx.close(); }
});

test("a schedule fires once per slot, a missed slot once, into one conversation (#2)", async () => {
  const fx = await makeVault({ start: "2026-11-06T07:00:00.000Z" });
  try {
    const bot = botFor(fx.app, "Projects/Alpha");
    fx.app.updateSettings({ tz: "UTC" });
    fx.app.updateBot(bot, { triggers: [{ id: "brief", kind: "schedule", every: "day", at: "08:00", prompt: "Prepare the brief", enabled: true }] });
    assert.equal(await fx.app.tick(), 0, "a new schedule does not fire for a past slot");
    fx.clock.advance!(60 * 60_000 + 1000); // 08:00:01
    assert.equal(await fx.app.tick(), 1);
    assert.equal(await fx.app.tick(), 0, "the same slot never fires twice");
    await fx.settle();
    // The server was off for three days: one catch-up run, not three.
    fx.clock.advance!(3 * 24 * 60 * 60_000);
    assert.equal(await fx.app.tick(), 1);
    await fx.settle();
    const threads = fx.app.conversations.list(bot);
    assert.equal(threads.length, 1, "a trigger keeps one conversation");
    assert.equal(threads[0]!.origin, "trigger");
    assert.equal(threads[0]!.unread, true, "a trigger's reply is unread");
    const msgs = await fx.app.conversations.messages(threads[0]!.id);
    assert.deepEqual(msgs.map((m) => m.role), ["trigger", "bot", "trigger", "bot"]);
    assert.match(msgs[0]!.text, /Prepare the brief/);
    const coming = fx.app.triggers.coming();
    assert.equal(coming[0]!.bot_id, bot);
  } finally {
    await fx.close();
  }
});

test("a schedule with fresh_thread starts a new unread conversation each run (#2)", async () => {
  const fx = await makeVault({ start: "2026-11-06T07:00:00.000Z" });
  try {
    const bot = botFor(fx.app, "Projects/Alpha");
    fx.app.updateSettings({ tz: "UTC" });
    assert.throws(
      () => fx.app.updateBot(bot, { triggers: [{ id: "bad", kind: "schedule", every: "day", prompt: "p", fresh_thread: "yes" as never }] }),
      /invalid fresh_thread/,
    );
    fx.app.updateBot(bot, { triggers: [{ id: "weekly", kind: "schedule", every: "day", at: "08:00", fresh_thread: true, prompt: "Weekly review", enabled: true }] });
    assert.equal(await fx.app.tick(), 0, "does not fire for a past slot");
    fx.clock.advance!(60 * 60_000 + 1000); // 08:00:01
    assert.equal(await fx.app.tick(), 1);
    await fx.settle();
    fx.clock.advance!(24 * 60 * 60_000); // next day 08:00:01
    assert.equal(await fx.app.tick(), 1);
    await fx.settle();
    const threads = fx.app.conversations.list(bot);
    assert.equal(threads.length, 2, "each run gets its own conversation");
    for (const t of threads) {
      assert.equal(t.origin, "trigger");
      assert.equal(t.unread, true);
      const msgs = await fx.app.conversations.messages(t.id);
      assert.deepEqual(msgs.map((m) => m.role), ["trigger", "bot"]);
      assert.match(msgs[0]!.text, /Weekly review/);
    }
  } finally {
    await fx.close();
  }
});

test("file triggers batch, skip their own bot and trigger-started runs, and cap per hour (#4)", async () => {
  const fx = await makeVault();
  try {
    const vaultBot = fx.app.registry.vaultBot().def.id;
    const alpha = botFor(fx.app, "Projects/Alpha");
    const inbox = { id: "inbox", kind: "file_change" as const, path: "Inbox/", prompt: "Triage new files", enabled: true };
    assert.throws(() => fx.app.updateBot(vaultBot, { triggers: [{ ...inbox, path: "/" }] }), BadRequest);
    fx.app.updateBot(vaultBot, { triggers: [inbox] });
    assert.deepEqual(fx.app.botDetail(vaultBot).def.triggers, [{ ...inbox, path: "Inbox" }]);
    fx.app.updateBot(alpha, { triggers: [{ id: "watch", kind: "file_change", path: "", prompt: "Check the folder", enabled: true }], write_scope: "vault" });
    writeFileSync(join(fx.root, "Inbox/New.md"), "# New clipping\n");
    fx.watcher.emit("Inbox/New.md");
    assert.equal(await fx.app.tick(), 0, "batched for 30 seconds");
    fx.clock.advance!(31_000);
    assert.equal(await fx.app.tick(), 1);
    const run = fx.app.conversations.list(vaultBot)[0]!;
    assert.match((await fx.engine.messages(run.id))[0]!.text, /Inbox\/New.md/);
    // While the trigger run works, it writes into Alpha's folder: that must not wake Alpha.
    writeFileSync(join(fx.root, "Projects/Alpha/Triage.md"), "# Triage\n");
    fx.watcher.emit("Projects/Alpha/Triage.md");
    await fx.settle();
    fx.clock.advance!(31_000);
    assert.equal(await fx.app.tick(), 0, "no ping-pong between bots");
    // Outside changes: four runs an hour at most.
    let fires = 1;
    for (let i = 0; i < 6; i++) {
      fx.clock.advance!(60_000);
      writeFileSync(join(fx.root, `Inbox/More${i}.md`), `# ${i}\n`);
      fx.watcher.emit(`Inbox/More${i}.md`);
      fx.clock.advance!(31_000);
      fires += await fx.app.tick();
      await fx.settle();
    }
    assert.equal(fires, 4);
  } finally {
    await fx.close();
  }
});

test("a file changed while an earlier trigger is still being sent reaches its agent (#4)", async (t) => {
  const fx = await makeVault();
  try {
    const { app } = fx;
    const [alpha, beta] = [botFor(app, "Projects/Alpha"), botFor(app, "Projects/Beta")];
    for (const id of [alpha, beta]) {
      app.updateBot(id, { triggers: [{ id: "watch", kind: "file_change", path: "", prompt: "Look", enabled: true }] });
    }
    const change = (path: string): void => {
      writeFileSync(join(fx.root, path), "# New\n");
      fx.watcher.emit(path);
    };
    change("Projects/Alpha/first.md");
    change("Projects/Beta/first.md");
    fx.clock.advance(31_000);
    const told: string[] = [];
    t.mock.method(app.triggers, "fire", async (bot: string, _trigger: string, text: string) => {
      told.push(`${bot === alpha ? "Alpha" : "Beta"}: ${text.split("Changed files:\n")[1]!}`);
      // The first agent's run is still being sent when another file for the second one arrives.
      if (told.length === 1) change(bot === alpha ? "Projects/Beta/second.md" : "Projects/Alpha/second.md");
      return true;
    });
    assert.equal(await app.triggers.tick(), 2);
    fx.clock.advance(31_000);
    await app.triggers.tick();
    const other = told[0]!.startsWith("Alpha") ? "Beta" : "Alpha";
    const heard = told.filter((line) => line.startsWith(other)).join("\n");
    assert.match(heard, /first\.md/);
    assert.match(heard, /second\.md/);
  } finally { await fx.close(); }
});

test("two overlapping ticks fire one schedule slot once (#2)", async (t) => {
  const fx = await makeVault({ start: "2026-11-06T12:00:00.000Z" });
  try {
    const { app } = fx;
    app.updateBot(botFor(app, "Projects/Alpha"), { triggers: [
      { id: "a", kind: "schedule", every: "hours", prompt: "First", enabled: true },
      { id: "b", kind: "schedule", every: "hours", prompt: "Second", enabled: true },
    ] });
    await app.triggers.tick();
    fx.clock.advance(3600_000);
    const started: string[] = [];
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    t.mock.method(app.triggers, "fire", async (_agent: string, trigger: string) => {
      started.push(trigger);
      if (started.length === 1) await held;
      return true;
    });
    const slow = app.triggers.tick();
    await app.triggers.tick();
    release();
    await slow;
    assert.deepEqual(started.sort(), ["a", "b"]);
  } finally { await fx.close(); }
});

test("a definition that arrives with automation, or gains it on disk, waits for review (#5)", async () => {
  const fx = await makeVault({ files: {
    "Projects/Alpha/Plan.md": "# Plan\n",
    "Projects/Gamma/Notes.md": "# Gamma\n",
    // Copied in from elsewhere, with a live schedule.
    ".peers/agents/bot-gamma-abcdef.json": JSON.stringify({ id: "bot-gamma-abcdef", name: "Gamma", path: "Projects/Gamma",
      triggers: [{ id: "t", kind: "schedule", every: "hours", prompt: "go", enabled: true }] }),
  } });
  try {
    const gamma = fx.app.registry.get("bot-gamma-abcdef")!;
    assert.equal(gamma.def.needs_review, true, "copied in with a live schedule");
    const confirm = (id: string) => fx.app.updateBot(id, {
      needs_review: false, if_version: fx.app.botDetail(id).version!,
    });
    confirm(gamma.def.id);
    assert.equal(fx.app.registry.get(gamma.def.id)!.def.needs_review, false);
    // Something widens a definition on disk: back to review.
    const alpha = botFor(fx.app, "Projects/Alpha");
    const file = join(fx.root, ".peers", "agents", `${alpha}.json`);
    const def = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...def, write_scope: "vault" }));
    fx.watcher.emit(`.peers/agents/${alpha}.json`);
    assert.equal(fx.app.registry.get(alpha)!.def.needs_review, true);
    assert.equal(await fx.app.tick(), 0);
    // An edit through the app is accepted as is.
    fx.app.updateBot(alpha, { write_scope: "folder" });
    confirm(alpha);
    fx.app.updateBot(alpha, { triggers: [{ id: "h", kind: "schedule", every: "hours", prompt: "check", enabled: true }] });
    fx.app.registry.sync();
    assert.notEqual(fx.app.registry.get(alpha)!.def.needs_review, true);
  } finally {
    await fx.close();
  }
});

test("repeated imports and definitions found by folder name keep waiting for approval (#5)", async () => {
  for (const from of ["Projects/Alpha", "Moved/Alpha"]) {
    const id = "bot-imported-alpha";
    const trigger = { id: "daily", kind: "schedule", every: "hours", prompt: "Run", enabled: true };
    const definition = { id, path: from, name: "Imported", triggers: [trigger] };
    const file = `.peers/agents/${id}.json`;
    const fx = await makeVault({ files: { "Projects/Alpha/Plan.md": "# Alpha", [file]: JSON.stringify(definition) } });
    try {
      const { app } = fx;
      const detail = () => app.botDetail(id);
      assert.equal(detail().def.needs_review, true, from);
      assert.equal(detail().def.path, "Projects/Alpha");
      const stored = app.db.prepare("SELECT def_json FROM vault_bots WHERE bot_id = ?").get(id);
      assert.equal(stored?.def_json, null, "a pending first import has no accepted version");
      if (from === "Moved/Alpha") {
        // Earlier Peers versions stored the pending definition as the first baseline.
        app.db.prepare("UPDATE vault_bots SET def_json = ? WHERE bot_id = ?").run(JSON.stringify(detail().def), id);
      }
      for (const needs_review of [undefined, false]) {
        writeFileSync(join(fx.root, file), JSON.stringify({ ...definition, needs_review }));
        fx.watcher.emit(file);
        assert.equal(detail().def.needs_review, true, "a file sync is not approval");
        assert.deepEqual(detail().schedule.next, []);
        fx.clock.advance(3_600_000);
        assert.equal(await app.triggers.tick(), 0);
      }
      app.updateBot(id, { needs_review: false, if_version: detail().version });
      app.registry.sync();
      assert.equal(detail().def.needs_review, false);
      assert.equal(detail().schedule.next.length, 1);
    } finally { await fx.close(); }
  }
});

test("confirm only the agent definition reviewed by the owner, even before a watcher fires (#5, #11)", async () => {
  const fx = await makeVault();
  try {
    const app = fx.app;
    const id = botFor(app, "Projects/Alpha");
    const file = app.registry.defFile(id);
    const member = app.createUser("Taylor", "member");
    app.updateBot(id, { needs_review: true, triggers: [
      { id: "weekly", kind: "schedule", every: "week", day: "sun", at: "09:00", prompt: "Summarize", enabled: true },
    ] });
    const review = () => app.botDetail(id);
    const first = review();
    const approval = { needs_review: false, if_version: first.version };
    assert.equal(first.schedule.tz, app.settings.tz);
    assert.equal(app.botDetail(id, member.id).version, undefined);
    assert.throws(() => app.updateBot(id, approval, member.id), Forbidden);
    assert.throws(() => app.updateBot(id, { needs_review: false }), Conflict);
    assert.throws(() => app.updateBot(id, { ...approval, write_scope: "vault" }), BadRequest);
    const prev = readFileSync(file, "utf8");
    for (const raw of ["{", JSON.stringify({ ...JSON.parse(prev), write_scope: "vault" })]) {
      writeFileSync(file, raw);
      assert.throws(() => app.updateBot(id, approval), Conflict);
      assert.equal(readFileSync(file, "utf8"), raw);
    }
    fx.watcher.emit(`.peers/agents/${id}.json`);
    const changed = review();
    assert.notEqual(changed.version, first.version);
    assert.throws(() => app.updateBot(id, approval), Conflict);
    app.updateSettings({ tz: first.schedule.tz === "UTC" ? "America/Los_Angeles" : "UTC" });
    assert.throws(() => app.updateBot(id, { ...approval, if_version: changed.version }), Conflict);
    assert.equal(app.requireBot(id).def.needs_review, true);
    const last = { ...approval, if_version: review().version };
    app.updateBot(id, last);
    const edited = app.botDetail(id);
    assert.notEqual(edited.version, last.if_version);
    assert.equal(edited.def.needs_review, false);
    app.updateBot(id, { if_version: edited.version, triggers: [] });
    assert.throws(() => app.updateBot(id, { if_version: edited.version, triggers: edited.def.triggers }), Conflict);
    assert.deepEqual(app.botDetail(id).def.triggers, []);
    assert.equal(app.requireBot(id).def.write_scope, "vault");
    assert.ok(!("if_version" in JSON.parse(readFileSync(file, "utf8"))));
    assert.throws(() => app.updateBot(id, last), Conflict);
  } finally {
    await fx.close();
  }
});

test("an agent definition from before ADR 0005 (.bot.json in the folder) moves into .peers/agents", async () => {
  const fx = await makeVault({ files: {
    "Projects/Alpha/Plan.md": "# Plan\n",
    "Projects/Alpha/.bot.json": JSON.stringify({ id: "bot-alpha-old123", name: "Alpha" }),
    "Projects/Alpha/.bot/MEMORY.md": "- likes short notes\n",
  } });
  try {
    const bot = fx.app.registry.get("bot-alpha-old123")!;
    assert.equal(bot.path, "Projects/Alpha");
    assert.ok(!existsSync(join(fx.root, "Projects/Alpha/.bot.json")));
    assert.match(fx.app.memory(bot.def.id).text, /likes short notes/);
  } finally {
    await fx.close();
  }
});

test("triggerThreadTitle uses short labels for space triggers and avoids mid-word truncation", () => {
  assert.equal(triggerThreadTitle("schedule", SPACE_WEEKLY_PROMPT), "Weekly space check");
  assert.equal(triggerThreadTitle("file_change", SPACE_NOTES_PROMPT), "Space updated from notes");
  assert.equal(triggerThreadTitle("schedule", "Check open tasks"), "Schedule: Check open tasks");
  const long = triggerThreadTitle("schedule", "Review every open invoice across all folders and summarize any discrepancies clearly for the weekly review");
  assert.ok(long.startsWith("Schedule: ") && long.endsWith("…") && long.length <= 84);
  assert.ok(!long.endsWith("discre…"), "trims at a word boundary");
});

test("routine background trigger completions do not appear in needs_you.replies", async () => {
  const fx = await makeVault({ files: { "Projects/Alpha/Plan.md": "# Plan\n" } });
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    fx.app.updateBot(alpha, {
      triggers: [{ id: "weekly", kind: "schedule", every: "hours", prompt: SPACE_WEEKLY_PROMPT, enabled: true }],
    });
    await fx.app.tick();
    fx.clock.advance(3_600_000);
    assert.equal(await fx.app.tick(), 1);
    await fx.settle();
    const threads = fx.app.conversations.list(alpha);
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.origin, "trigger");
    assert.equal(threads[0]!.title, "Weekly space check");
    assert.equal(threads[0]!.unread, true);
    const today = fx.app.today() as { needs_you: { replies: { thread_id: string }[] } };
    assert.equal(today.needs_you.replies.length, 0, "silent trigger run stays out of Needs you replies");
  } finally {
    await fx.close();
  }
});

test("Triggers.tick isolates dispatch errors and preserves file-trigger batches on transient failures", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Alpha/Plan.md": "# Alpha\n",
      "Projects/Beta/Plan.md": "# Beta\n",
    },
  });
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const beta = botFor(fx.app, "Projects/Beta");
    fx.app.updateBot(alpha, {
      triggers: [{ id: "on-change", kind: "file_change", path: "", prompt: "Check alpha changes", enabled: true }],
    });
    fx.app.updateBot(beta, {
      triggers: [{ id: "hourly", kind: "schedule", every: "hours", prompt: "Check beta", enabled: true }],
    });
    // Baseline schedule slot and queue a file change on Alpha.
    await fx.app.tick();
    writeFileSync(join(fx.root, "Projects/Alpha/Plan.md"), "# Alpha updated\n");
    fx.watcher.emit("Projects/Alpha/Plan.md");
    fx.clock.advance(3_600_000);

    // Fail Alpha's launch transiently; Beta's schedule must still run and Alpha's batch must remain queued.
    const origLaunch = fx.engine.launch.bind(fx.engine);
    let failAlpha = true;
    fx.engine.launch = async (args) => {
      if (failAlpha && args.title.includes("Check alpha")) {
        failAlpha = false;
        throw new Error("Transient T3 drop");
      }
      return origLaunch(args);
    };
    const started = await fx.app.tick();
    assert.equal(started, 1, "Beta schedule still runs despite Alpha dispatch failure");
    assert.equal(fx.app.conversations.list(beta).length, 1);
    assert.equal(fx.app.conversations.list(alpha).length, 0);

    // Next tick retries Alpha's preserved batch cleanly.
    const retried = await fx.app.tick();
    assert.equal(retried, 1, "Alpha file trigger retries with preserved batch");
    assert.equal(fx.app.conversations.list(alpha).length, 1);
  } finally {
    await fx.close();
  }
});

test("page agent file triggers watch its companion folder as well as the page itself", async () => {
  const fx = await makeVault({
    files: {
      "Projects/Launch.org": "#+TITLE: Launch\n",
      "Projects/Launch/notes.org": "* Notes\nInitial.\n",
    },
  });
  try {
    const launch = botFor(fx.app, "Projects/Launch.org");
    fx.app.updateBot(launch, {
      triggers: [{ id: "space-notes", kind: "file_change", path: "", prompt: SPACE_NOTES_PROMPT, enabled: true }],
    });
    writeFileSync(join(fx.root, "Projects/Launch/notes.org"), "* Notes\nUpdated.\n");
    fx.watcher.emit("Projects/Launch/notes.org");
    fx.clock.advance(35_000);
    assert.equal(await fx.app.tick(), 1, "companion folder edit wakes page agent file trigger");
  } finally {
    await fx.close();
  }
});
