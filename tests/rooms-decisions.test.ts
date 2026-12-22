import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { T3Refusal } from "../src/vault/t3/client.ts";
import { sha256 } from "../src/vault/files.ts";
import { parseAsk, type QuestionContext } from "../src/vault/messages.ts";
import { BASE_FILES, botFor, makeVault, type Fixture } from "./helpers.ts";

const plan = "Projects/Alpha/Plan.md";
const quote = "Ship on March 14.";
const choice = "Ask the team";
function block(context: unknown): string {
  return ["The date is tentative.", "```peers-ask", "question: Start earlier?",
    "context: " + JSON.stringify(context), "- " + choice, "- Keep the date", "```"].join("\n");
}

async function question(fx: Fixture, context: QuestionContext = { watch: plan, sources: [{ path: plan, quote }] }) {
  const { app, engine } = fx;
  const botId = botFor(app, "Projects/Alpha");
  const threadId = await app.conversations.hold(app.requireBot(botId), "asks");
  const message = (await engine.messages(threadId)).at(-1)!;
  message.text = block(context);
  await app.conversations.refreshAsk(threadId);
  const askMessageId = app.conversations.view(threadId)!.ask!.message_id;
  const check = (user = app.primaryOwnerId, key = "my-send") =>
    app.conversations.decision(threadId, askMessageId, user, key);
  const send = () => app.send({ botId, threadId, askMessageId, clientKey: "my-send", text: choice });
  return { botId, threadId, askMessageId, check, send };
}

test("#18 optional context does not loosen the peers-ask grammar", () => {
  const context = { why: "More time.", caution: "No agreement.", sources: [{ path: plan, quote, line: 3 }] };
  assert.deepEqual(parseAsk(block(context)).ask?.context, context);
  for (const bad of [
    {}, { extra: "instruction" }, { why: " " }, { caution: "\n" }, { sources: [] }, { sources: [{ path: plan }] },
    { watch: null }, { sources: [{ path: plan, quote, line: 1.5 }] }, { sources: Array(5).fill({ path: plan, quote }) },
  ]) assert.equal(parseAsk(block(bad)).ask, undefined);
  assert.equal(parseAsk(block(context).replace("- Keep the date", "- @Someone")).ask, undefined);
  assert.equal(parseAsk(block(context).replace("- Keep the date", "- ask the team")).ask, undefined);
});

test("#18 quoted passages bind once, stay scoped and fall back to the file on change", async () => {
  const fx = await makeVault();
  try {
    const { check, threadId } = await question(fx, { sources: [
      { path: plan, quote }, { path: plan, quote, line: 1 },
      { path: "../state/outside.md", quote: "private" }, { path: "Missing.md", quote: "not there" },
    ] });
    assert.deepEqual(check(), { state: "open", sources: [
      { state: "verified", path: plan, quote, line: 3, version: sha256(BASE_FILES[plan]!) },
      { state: "unlocated", path: plan }, { state: "unavailable" }, { state: "unavailable" },
    ] });
    const home = JSON.stringify(fx.app.today(fx.app.primaryOwnerId, { rooms: true }));
    assert.ok(!home.includes("outside.md") && !home.includes("not there") && !home.includes(quote));
    writeFileSync(join(fx.root, plan), "\n" + BASE_FILES[plan]);
    await fx.app.conversations.refreshAsk(threadId);
    assert.deepEqual(check(), { state: "open", sources: [
      { state: "changed", path: plan }, { state: "changed", path: plan }, { state: "unavailable" }, { state: "unavailable" },
    ] });
    unlinkSync(join(fx.root, plan));
    symlinkSync(join(fx.root, "Projects/Beta/Notes.md"), join(fx.root, plan));
    assert.ok(!JSON.stringify(check()).includes(plan));
  } finally { await fx.close(); }
});

test("#18 duplicate passages need the right line and no automated guess", async () => {
  const fx = await makeVault();
  try {
    writeFileSync(join(fx.root, plan), quote + "\r\n\r\n" + quote);
    const { check } = await question(fx, { sources: [{ path: plan, quote }, { path: plan, quote, line: 3 }] });
    const current = check();
    assert.ok("sources" in current && current.sources);
    assert.deepEqual(current.sources[0], { state: "unlocated", path: plan });
    assert.equal(current.sources[1]?.state, "verified");
  } finally { await fx.close(); }
});

test("#18 the exact choice and actor bind a single confirmed delivery, a change is a separate observation", async () => {
  const fx = await makeVault();
  try {
    const { app } = fx;
    const { botId, threadId, askMessageId, check, send } = await question(fx);
    const member = app.createUser("M", "member");
    for (const text of ["Ask instead", " " + choice, "@" + choice]) {
      await assert.rejects(app.send({ botId, threadId, askMessageId, text }), /selected answer|unavailable/);
    }
    assert.equal(check().state, "open");
    await send();
    await fx.settle();
    assert.equal(check().state, "sent");
    assert.equal(check(member.id).state, "already-answered");
    assert.equal(check(app.primaryOwnerId, "other-device").state, "already-answered");
    assert.ok(!("change" in check()));
    assert.deepEqual(app.today(member.id, { rooms: true }).receipts, []);
    writeFileSync(join(fx.root, plan), "Changed elsewhere");
    const after = check();
    assert.ok("change" in after);
    assert.deepEqual(after.change, { path: plan, from_hash: sha256(BASE_FILES[plan]!), hash: sha256("Changed elsewhere") });
    assert.ok(!("author" in after));
    unlinkSync(join(fx.root, plan));
    assert.ok(!("change" in check()));
    await assert.rejects(send(), /unavailable/);
  } finally { await fx.close(); }
});

test("#18 an accepted send with a lost acknowledgement reconciles by message id", async () => {
  const fx = await makeVault();
  try {
    const { send, check, threadId, askMessageId } = await question(fx);
    const accepted = fx.engine.send.bind(fx.engine);
    fx.engine.send = async (...args) => { await accepted(...args); throw new Error("lost ack"); };
    await assert.rejects(send(), /lost ack/);
    assert.equal(check().state, "unknown");
    await fx.app.conversations.decisions.reconcile(threadId, askMessageId);
    assert.equal(check().state, "sent");
    await assert.rejects(send(), /unavailable/);
    await fx.settle();
    assert.equal((await fx.engine.messages(threadId)).filter((m) => m.role === "user").length, 2);
  } finally { await fx.close(); }
});

test("#18 a typed refusal reopens the original question and a later pick sends once", async () => {
  const fx = await makeVault();
  try {
    const { send, check, threadId, askMessageId } = await question(fx);
    const accepted = fx.engine.send.bind(fx.engine);
    fx.engine.send = async (_id, _msg, opts) => { opts?.beforeDispatch?.(); throw new T3Refusal("refused"); };
    await assert.rejects(send(), { status: 422 });
    assert.equal(check().state, "open");
    assert.equal(fx.app.conversations.decisions.claimed(threadId, askMessageId), false);
    await fx.app.conversations.refreshAsk(threadId);
    assert.equal(check().state, "open");
    fx.engine.send = accepted;
    await send();
    await fx.settle();
    assert.equal(check().state, "sent");
    assert.equal((await fx.engine.messages(threadId)).filter((m) => m.role === "user").length, 2);
  } finally { await fx.close(); }
});

test("#18 an inconclusive dispatch stays uncertain across refresh, matching text is insufficient", async () => {
  const fx = await makeVault();
  try {
    const { send, check, threadId, askMessageId } = await question(fx);
    const accepted = fx.engine.send.bind(fx.engine);
    fx.engine.send = async (_id, _msg, options) => { options?.beforeDispatch?.(); throw new Error("interrupted"); };
    await assert.rejects(send(), /interrupted/);
    await fx.app.conversations.refreshAsk(threadId);
    assert.equal(fx.app.conversations.view(threadId)!.ask, undefined);
    assert.equal(check().state, "unknown");
    await accepted(threadId, choice);
    await fx.settle();
    await fx.app.conversations.decisions.reconcile(threadId, askMessageId);
    assert.equal(check().state, "unknown");
    await assert.rejects(send(), /unavailable/);
  } finally { await fx.close(); }
});

test("#18 a superseding event before dispatch cancels the pick without confirming or reviving it", async () => {
  const fx = await makeVault();
  try {
    const { send, check, threadId } = await question(fx);
    const accepted = fx.engine.send.bind(fx.engine);
    fx.engine.send = async (...args) => {
      await accepted(threadId, "Wait.");
      await fx.app.conversations.refreshAsk(threadId);
      return accepted(...args);
    };
    await assert.rejects(send(), /changed/);
    await fx.settle();
    assert.equal(check().state, "unavailable");
    assert.equal((await fx.engine.messages(threadId)).some((m) => m.text === choice), false);
  } finally { await fx.close(); }
});

test("#11 #18 full Rooms lists include later work and exclude owner-only repairs for members", async () => {
  const fx = await makeVault();
  try {
    const { app } = fx;
    const member = app.createUser("Jo", "member");
    const botId = botFor(app, "Projects/Alpha");
    for (let i = 0; i < 13; i++) await app.send({ botId, text: "Reply " + i });
    fx.clock.advance(1000);
    await fx.settle();
    const bot = app.requireBot(botId);
    bot.def.needs_review = true;
    const needs = (id: string, rooms: boolean) => app.today(id, { rooms }).needs_you as { replies: unknown[]; review: unknown[] };
    assert.equal(needs(member.id, false).replies.length, 10);
    assert.equal(needs(member.id, true).replies.length, 13);
    assert.equal(needs(member.id, true).review.length, 0);
    assert.equal(needs(app.primaryOwnerId, true).review.length, 1);
  } finally { await fx.close(); }
});
