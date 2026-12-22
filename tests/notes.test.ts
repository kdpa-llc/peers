/** Notes: anchoring, sending as a message, idempotency, and outcomes from the page (ADR 0003). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { locate, project, type Deliver, type Note, type Target } from "../src/vault/annotations.ts";
import { parseNotesMessage } from "../src/vault/messages.ts";
import { blockQuote } from "../web/lib/point.ts";
import { makeVault, type Fixture } from "./helpers.ts";

const PLAN = "Projects/Alpha/Plan.md";

const deliver = (fx: Fixture): Deliver => (bot, text, title) => fx.app.conversations.start(bot, text, { origin: "notes", title });

test("rendered quotes are found in markdown source despite markup", () => {
  const src = "# Title\n\nShip **on** March 14. See [[Launch plan|the plan]].\n\n- [ ] Write `copy`\n";
  assert.ok(project(src).plain.includes("Ship on March 14. See the plan."));
  assert.deepEqual(locate(src, { exact: "Ship on March 14" }), [3, 3]);
  assert.deepEqual(locate(src, { exact: "Write copy" }), [5, 5]);
});

test("ambiguous or missing quotes do not anchor; prefix and suffix disambiguate", () => {
  const src = "- [ ] Test\n- [ ] Ship\n- [ ] Test\n";
  assert.equal(locate(src, { exact: "Test" }), undefined, "two matches is no match");
  assert.deepEqual(locate(src, { exact: "Test", prefix: "Ship " }), [3, 3]);
  assert.equal(locate(src, { exact: "Nothing like this" }), undefined);
});

test("C16.3: a block or selection cannot move to its surviving twin", async (t) => {
  const above = "Text with a long shared opening above the picked twin.";
  const below = "Text with a long shared opening below the picked twin.";
  const block = "Before Same twin paragraph. After";
  const original = `${block}\n\n${above}\n\n${block}\n\n${below}\n`;
  const inserted = "New paragraph above both twins.\n\n" + original;
  const rewritten = original.replace(`\n\n${block}\n\n${below}`, `\n\nRewritten section.\n\n${below}`);
  const nowhere = original.replaceAll(block, "Rewritten section.");
  const fx = await makeVault({ files: { [PLAN]: original } });
  try {
    for (const target of ["block", "selection"] as const) {
      const exact = target === "block" ? block : "twin paragraph";
      const prefix = target === "block" ? above : `${above} Before Same `;
      const suffix = target === "block" ? below : `. After ${below}`;
      const context = { exact, prefix, suffix };
      const cases = [
        { name: "unchanged without context", source: original, quote: { exact }, lines: [5, 5] },
        { name: "unchanged with context", source: original, quote: context, lines: [5, 5] },
        { name: "inserted above without context", source: inserted, quote: { exact } },
        { name: "inserted above with context", source: inserted, quote: context, lines: [7, 7] },
        { name: "rewritten picked twin is place lost", source: rewritten, quote: context },
        { name: "rewritten both twins", source: nowhere, quote: context },
        { name: "context inside exact broadens the range", source: inserted, quote: { exact: `${above} ${block} ${below}` }, lines: [5, 9] },
        { name: "changed prefix still has its suffix", source: original.replace(above, "Another introduction."), quote: context, lines: [5, 5] },
      ];
      for (const [i, { name, source, quote, lines }] of cases.entries()) {
        await t.test(`${target}: ${name}`, async () => {
          writeFileSync(join(fx.root, PLAN), original);
          const key = `note-${target}-${i}`;
          const stored = fx.app.notes.upsert({
            client_key: key, path: PLAN, tool: "select", anchor: { quote, lines: [5, 5] }, instruction: "Probe delivery",
          });
          assert.equal("quote_origin" in stored, false, "metadata stays on the server");
          writeFileSync(join(fx.root, PLAN), source);
          fx.app.notes.upsert({ client_key: key, path: PLAN, instruction: "A later edit" });
          const messages: string[] = [];
          const result = await fx.app.notes.send({ path: PLAN, keys: [key], idempotency_key: key }, async (_bot, message) => {
            messages.push(message);
            return key;
          });
          assert.deepEqual(result.sent[0]?.anchor?.lines, lines);
          assert.equal(result.unresolved.length, lines ? 0 : 1);
          assert.deepEqual(messages.map((message) => parseNotesMessage(message)?.notes[0]?.lines), lines ? [lines] : []);
        });
      }
    }
  } finally {
    await fx.close();
  }
});

test("C16.3: stale saves need context at both ends, and legacy notes keep their resolution", async () => {
  const original = "From here.\n\nSame end.\n\nDistinguishing text.\n\nSame end.\n\nFinal text.";
  const fx = await makeVault({ files: { [PLAN]: original } });
  const sends: string[] = [];
  try {
    const { hash } = fx.app.readFile(PLAN) as { hash: string };
    writeFileSync(join(fx.root, PLAN), original.replace(/Same end\.\n\nFinal text\./, "Changed end.\n\nFinal text."));
    const arrow = {
      client_key: "note-arrow-twin", path: PLAN, tool: "arrow" as const, doc_blob: hash,
      anchor: { lines: [1, 1] as [number, number], quote: { exact: "From here.", suffix: "Same end." },
        to: { lines: [7, 7] as [number, number], quote: { exact: "Same end.", prefix: "Distinguishing text.", suffix: "Final text." } } },
      quote_origin: { from: "unique", to: "unique" },
    };
    const strict = fx.app.notes.upsert(arrow);
    const legacy = fx.app.notes.upsert({ ...arrow, client_key: "note-arrow-legacy" });
    fx.app.db.prepare("UPDATE vault_annotations SET doc = json_remove(doc, '$.quote_origin') WHERE annotation_id = ?").run(legacy.annotation_id);
    const result = await fx.app.notes.send({ path: PLAN, keys: [strict.client_key, legacy.client_key], idempotency_key: "arrow-twins" }, async (_bot, message) => {
      sends.push(message);
      return "arrow-thread";
    });
    assert.deepEqual(result.unresolved.map((note) => note.client_key), [strict.client_key]);
    assert.deepEqual(result.sent.map((note) => note.client_key), [legacy.client_key]);
    assert.deepEqual(parseNotesMessage(sends[0]!)?.notes[0]?.toLines, [3, 3]);
  } finally {
    await fx.close();
  }
});

test("C16.3: a falling quote count requires context on both sides up to the nearest twin", async (t) => {
  const twin = "Same twin paragraph.";
  const opening = "First paragraph.";
  const middle = "Text between the twins.";
  const closing = "Final paragraph.";
  const original = [opening, twin, middle, twin, closing].join("\n\n");
  const fx = await makeVault({ files: { [PLAN]: original } });
  const file = join(fx.root, PLAN);
  let index = 0;

  async function resolve(source: string, changed: string, anchor: NonNullable<Note["anchor"]>, tool: Note["tool"], expected?: number, originKind?: string) {
    writeFileSync(file, source);
    const client_key = `adjacent-context-${index++}`;
    const input = {
      client_key, path: PLAN, tool, anchor, instruction: "Check this quote",
      quote_origin: { from: "unique", fromCount: 1, to: "unique", toCount: 1 },
    };
    const note = fx.app.notes.upsert(input);
    assert.equal("quote_origin" in note, false);
    if (originKind) {
      fx.app.db.prepare("UPDATE vault_annotations SET doc = json_set(doc, '$.quote_origin', json(?)) WHERE annotation_id = ?")
        .run(JSON.stringify({ from: originKind }), note.annotation_id);
    }
    writeFileSync(file, changed);
    fx.app.notes.upsert({ client_key, path: PLAN, instruction: "Edited after the page changed" });
    const sent: string[] = [];
    const result = await fx.app.notes.send({ path: PLAN, keys: [client_key], idempotency_key: client_key }, async (_bot, message) => {
      sent.push(message);
      return client_key;
    });
    const target = tool === "arrow" ? result.sent[0]?.anchor?.to : result.sent[0]?.anchor;
    const message = sent[0] && parseNotesMessage(sent[0])?.notes[0];
    const sentLines = message ? (tool === "arrow" ? message.toLines : message.lines) : undefined;
    const lines = expected === undefined ? undefined : [expected, expected];
    assert.deepEqual(target?.lines, lines);
    assert.deepEqual(sentLines, lines);
    assert.equal(result.unresolved.length, expected === undefined ? 1 : 0);
  }

  try {
    const quote = blockQuote(original, PLAN, [7, 7]);
    const block: Target = { lines: [7, 7], label: twin, quote };
    const selection: Target = {
      lines: [7, 7], quote: { exact: "twin paragraph", prefix: `${quote.prefix} Same `, suffix: `. ${quote.suffix}` },
    };
    const arrow: Note["anchor"] = { lines: [1, 1], quote: { exact: opening }, to: block };
    const cases = [
      { name: "picked twin rewritten", blocks: [opening, twin, middle, "Rewritten.", closing] },
      { name: "picked twin deleted", blocks: [opening, twin, middle, closing] },
      { name: "other twin rewritten", blocks: [opening, "Rewritten.", middle, twin, closing], line: 7 },
      { name: "other twin deleted", blocks: [opening, middle, twin, closing], line: 5 },
      { name: "picked twin and intervening text deleted", blocks: [opening, twin, closing] },
      { name: "other twin and intervening text deleted", blocks: [opening, twin, closing] },
    ];
    for (const [name, anchor, tool] of [["block", block, "select"], ["selection", selection, "select"], ["arrow end", arrow, "arrow"]] as const) {
      for (const row of cases) {
        await t.test(`${name}: ${row.name}`, () => resolve(original, row.blocks.join("\n\n"), anchor, tool, row.line));
      }
    }
    for (const kind of ["nonunique", "unverified"]) {
      await t.test(`${kind} origin without a number also needs both sides`, () => resolve(
        original, [opening, twin, closing].join("\n\n"), selection, "select", undefined, kind,
      ));
    }
    const list = "Shopping list:\n\n- Buy milk\n- Buy milk\n- Pay rent";
    const items = list.split("\n");
    for (const n of [3, 4]) {
      await t.test(`adjacent list items: deleting line ${n} leaves line 3`, () => resolve(
        list, items.filter((_, i) => i !== n - 1).join("\n"),
        { lines: [4, 4], label: "Buy milk", quote: blockQuote(list, PLAN, [4, 4]) }, "select", 3,
      ));
    }
    const bareList = "- Buy milk\n- Buy milk";
    for (const removed of ["first", "second"]) {
      await t.test(`adjacent list items without other text: deleting the ${removed} loses the place`, () =>
        resolve(bareList, "- Buy milk",
          { lines: [2, 2], label: "Buy milk", quote: blockQuote(bareList, PLAN, [2, 2]) }, "select"));
    }
    const touching = [opening, twin, twin, twin].join("\n\n");
    await t.test("three touching copies: rewriting the last two loses the picked middle copy", () =>
      resolve(touching, [opening, twin, "Rewritten.", "Rewritten."].join("\n\n"),
        { lines: [5, 5], label: twin, quote: blockQuote(touching, PLAN, [5, 5]) }, "select"));
    const next = "Text between the second and third copies.";
    const three = [opening, twin, middle, twin, next, twin, closing].join("\n\n");
    const center: Target = { lines: [7, 7], label: twin, quote: blockQuote(three, PLAN, [7, 7]) };
    await t.test("three copies: deleting the first keeps the picked middle copy", () =>
      resolve(three, [opening, middle, twin, next, twin, closing].join("\n\n"), center, "select", 5));
    await t.test("three copies: deleting the middle copy with the text after it loses the place", () =>
      resolve(three, [opening, twin, middle, twin, closing].join("\n\n"), center, "select"));
  } finally {
    await fx.close();
  }
});

test("C16.3: a moved code block keeps the lines of both fences", async () => {
  const original = "Before.\n\n```\nprint(1)\n```\n\nAfter.\n";
  const fx = await makeVault({ files: { [PLAN]: original } });
  try {
    const key = "note-code-fences";
    fx.app.notes.upsert({ client_key: key, path: PLAN, tool: "select", instruction: "Check the code",
      anchor: { lines: [3, 5], quote: { exact: "print(1)" }, label: "print(1)" } });
    writeFileSync(join(fx.root, PLAN), "New paragraph.\n\n" + original);
    const result = await fx.app.notes.send({ path: PLAN, keys: [key], idempotency_key: key }, deliver(fx));
    assert.deepEqual(result.sent[0]?.anchor?.lines, [5, 7]);
    assert.deepEqual(result.unresolved, []);
  } finally {
    await fx.close();
  }
});

test("C16.3: a legacy arrow with no start quote still sends as saved", async () => {
  const fx = await makeVault();
  try {
    const client_key = "note-arrow-legacy-end";
    const saved = fx.app.notes.upsert({ client_key, path: PLAN, tool: "arrow",
      anchor: { to: { lines: [6, 6], quote: { exact: "Test on phones" } } }, instruction: "Follow the arrow" });
    fx.app.db.prepare("UPDATE vault_annotations SET doc = json_remove(doc, '$.quote_origin') WHERE annotation_id = ?").run(saved.annotation_id);
    writeFileSync(join(fx.root, PLAN), "Completely new content.");
    const result = await fx.app.notes.send({ path: PLAN, keys: [client_key], idempotency_key: client_key }, deliver(fx));
    assert.deepEqual(result.sent[0]?.anchor?.to?.lines, [6, 6]);
    assert.deepEqual(result.unresolved, []);
  } finally {
    await fx.close();
  }
});

test("send re-anchors against the current page, sends one message, and is idempotent", async () => {
  const fx = await makeVault();
  try {
    const page = fx.app.readFile(PLAN) as { hash: string };
    fx.app.notes.upsert({ client_key: "note-aaaaaaaa", path: PLAN, tool: "select", doc_blob: page.hash,
      anchor: { lines: [5, 5], quote: { exact: "Write copy" } }, instruction: "make this bold" });
    fx.app.notes.upsert({ client_key: "note-bbbbbbbb", path: PLAN, tool: "select", doc_blob: page.hash,
      anchor: { lines: [6, 6], quote: { exact: "Test on phones" } }, instruction: "delete this" });
    // The page changes before sending: one quote still matches once, the other is gone.
    writeFileSync(join(fx.root, PLAN), "# Plan\n\nIntro added.\n\nShip on March 14.\n\n- [ ] Write copy\n");
    const r = await fx.app.notes.send({ path: PLAN, keys: ["note-aaaaaaaa", "note-bbbbbbbb"], idempotency_key: "send-1" }, deliver(fx));
    assert.equal(r.sent.length, 1);
    assert.deepEqual(r.sent[0]!.anchor?.lines, [7, 7], "re-anchored to the new line");
    assert.equal(r.unresolved.length, 1);
    assert.equal(fx.app.notes.byKey("note-bbbbbbbb")?.status, "unresolved");
    const again = await fx.app.notes.send({ path: PLAN, keys: ["note-aaaaaaaa"], idempotency_key: "send-1" }, deliver(fx));
    assert.equal(again.thread_id, r.thread_id, "the same key returns the first result");
    assert.equal(fx.app.conversations.list(r.recipient).length, 1, "one conversation, not two");
    const [first] = await fx.engine.messages(r.thread_id!);
    const parsed = parseNotesMessage(first!.text)!;
    assert.deepEqual(parsed.notes.map((n) => [n.lines, n.instruction]), [[[7, 7], "make this bold"]]);
    const [shown] = await fx.app.conversations.messages(r.thread_id!);
    assert.deepEqual(shown!.notes, { path: PLAN, count: 1 }, "the owner sees a summary, not the plumbing");
  } finally {
    await fx.close();
  }
});

test("a note is applied when its marked text changed, answered when it did not", async () => {
  const fx = await makeVault();
  try {
    fx.app.notes.upsert({ client_key: "note-cccccccc", path: PLAN, tool: "select",
      anchor: { lines: [5, 5], quote: { exact: "Write copy" } }, instruction: "make this bold" });
    const r = await fx.app.notes.send({ path: PLAN, keys: ["note-cccccccc"], idempotency_key: "send-2" }, deliver(fx));
    await fx.settle();
    assert.match(readFileSync(join(fx.root, PLAN), "utf8"), /\*\*Write copy\*\*/);
    assert.equal(fx.app.notes.byKey("note-cccccccc")?.status, "applied");
    assert.ok(r.thread_id);

    // A note on a PDF cannot change it: the bot answers.
    writeFileSync(join(fx.root, "Resources/Scan.pdf"), "%PDF-1.4 fake");
    fx.app.scan();
    fx.app.notes.upsert({ client_key: "note-dddddddd", path: "Resources/Scan.pdf", tool: "pen", anchor: { page: 1, region: [0.1, 0.1, 0.2, 0.2] }, instruction: "what is this?" });
    await fx.app.notes.send({ path: "Resources/Scan.pdf", keys: ["note-dddddddd"], idempotency_key: "send-3" }, deliver(fx));
    await fx.settle();
    assert.equal(fx.app.notes.byKey("note-dddddddd")?.status, "answered");
  } finally {
    await fx.close();
  }
});

test("a failed run fails its notes with the reason", async () => {
  const fx = await makeVault();
  try {
    fx.app.notes.upsert({ client_key: "note-eeeeeeee", path: PLAN, tool: "select",
      anchor: { lines: [3, 3], quote: { exact: "Ship on March 14." } }, instruction: "shorten" });
    fx.engine.failNext = "usage limit reached";
    await fx.app.notes.send({ path: PLAN, keys: ["note-eeeeeeee"], idempotency_key: "send-4" }, deliver(fx));
    await fx.settle();
    const n = fx.app.notes.byKey("note-eeeeeeee")!;
    assert.equal(n.status, "failed");
    assert.equal(n.reason, "usage limit reached");
    assert.deepEqual(fx.app.notes.unresolved().map((x) => x.client_key), ["note-eeeeeeee"]);
  } finally {
    await fx.close();
  }
});

test("card comments keep valid card ids, drop bad ones, send space instructions, and track spaceHash outcomes", async () => {
  const SPACE_ENTRY = "Projects/Alpha/Space/index.html";
  const SPACE_HELPER = "Projects/Alpha/Space/helper.js";
  const SPACE_DATA = "Projects/Alpha/Space/data/cache.json";
  const fx = await makeVault({
    files: {
      "Projects/Alpha/Space/peers.app.json": JSON.stringify({ name: "Alpha", reads: ["Projects/Alpha/**"], space: true }),
      [SPACE_ENTRY]: "<!doctype html><html><body><section data-card=\"timeline\"><h2>Timeline</h2></section></body></html>\n",
      [SPACE_HELPER]: "window.helper = 1;\n",
      [SPACE_DATA]: "{\"v\":1}\n",
    },
  });
  try {
    // Valid card id is kept; bad card id is dropped by sanitizeAnchor().
    const good = fx.app.notes.upsert({
      client_key: "note-cardgood1", path: SPACE_ENTRY, tool: "select",
      anchor: { card: "timeline", label: "Timeline" }, instruction: "Show weeks",
    });
    assert.equal(good.anchor?.card, "timeline");
    assert.equal(good.anchor?.label, "Timeline");

    const bad = fx.app.notes.upsert({
      client_key: "note-cardbad01", path: SPACE_ENTRY, tool: "select",
      anchor: { card: "Bad Card!", label: "Nope" }, instruction: "ignore",
    });
    assert.equal(bad.anchor?.card, undefined);
    fx.app.notes.remove(bad.annotation_id);

    // Sending via DemoEngine edits index.html with the demo comment, replies with label, and marks applied.
    const r1 = await fx.app.notes.send({ path: SPACE_ENTRY, keys: ["note-cardgood1"], idempotency_key: "send-card-1" }, deliver(fx));
    const [sentMsg] = await fx.engine.messages(r1.thread_id!);
    assert.ok(!sentMsg!.text.includes("is an image: do not edit it"), "image sentence is gone for card notes");
    assert.ok(
      sentMsg!.text.includes(`${SPACE_ENTRY} is your space. The notes above are comments on its cards, named by their \`data-card\` ids. Change the cards they name.`),
      "space sentence is present",
    );
    const parsed = parseNotesMessage(sentMsg!.text)!;
    assert.equal(parsed.notes[0]!.card, "timeline");
    assert.equal(parsed.notes[0]!.label, "Timeline");

    await fx.settle();
    const htmlAfter = readFileSync(join(fx.root, SPACE_ENTRY), "utf8");
    assert.ok(htmlAfter.includes("<!-- demo: comment on timeline -->\n</body>"), "demo engine inserts comment before </body>");
    const msgs1 = await fx.engine.messages(r1.thread_id!);
    assert.equal(msgs1[msgs1.length - 1]!.text, "Demo: I noted your comment on Timeline.");
    assert.equal(fx.app.notes.byKey("note-cardgood1")?.status, "applied");

    // A change to a second file in the space (not its entry page) marks the note applied.
    fx.app.notes.upsert({
      client_key: "note-cardgood2", path: SPACE_ENTRY, tool: "select",
      anchor: { card: "timeline", label: "Timeline" }, instruction: "Update helper",
    });
    let fakeThreadId = "";
    const r2 = await fx.app.notes.send({ path: SPACE_ENTRY, keys: ["note-cardgood2"], idempotency_key: "send-card-2" }, async () => {
      fakeThreadId = "manual-thread-change";
      return fakeThreadId;
    });
    assert.equal(r2.sent.length, 1);
    assert.ok(r2.sent[0]!.space_hash, "space_hash is persisted on sent card note");
    writeFileSync(join(fx.root, SPACE_HELPER), "window.helper = 2;\n");
    const afterAt = new Date(Date.parse(r2.sent[0]!.sent_at!) + 5000).toISOString();
    fx.app.notes.onThread({
      id: fakeThreadId, projectId: "p", title: "t", state: "idle",
      createdAt: afterAt, updatedAt: afterAt, lastRunAt: afterAt, archived: false,
    });
    assert.equal(fx.app.notes.byKey("note-cardgood2")?.status, "applied");

    // No change to the space (even if data/ changes) marks the note answered.
    fx.app.notes.upsert({
      client_key: "note-cardgood3", path: SPACE_ENTRY, tool: "select",
      anchor: { card: "timeline", label: "Timeline" }, instruction: "Just explain",
    });
    const r3 = await fx.app.notes.send({ path: SPACE_ENTRY, keys: ["note-cardgood3"], idempotency_key: "send-card-3" }, async () => {
      return "manual-thread-nochange";
    });
    writeFileSync(join(fx.root, SPACE_DATA), "{\"v\":2}\n");
    const afterAt3 = new Date(Date.parse(r3.sent[0]!.sent_at!) + 5000).toISOString();
    fx.app.notes.onThread({
      id: "manual-thread-nochange", projectId: "p", title: "t", state: "idle",
      createdAt: afterAt3, updatedAt: afterAt3, lastRunAt: afterAt3, archived: false,
    });
    assert.equal(fx.app.notes.byKey("note-cardgood3")?.status, "answered");
  } finally {
    await fx.close();
  }
});

test("contract #13: only the author can retry one failure, once across windows", async () => {
  const fx = await makeVault();
  const author = { id: "comment-author", name: "Author" };
  const other = { id: "other-author", name: "Other" };
  const path = PLAN;
  const send = (key: string, keys: string[], deliver: Deliver, retry_failed_at?: string) =>
    fx.app.notes.send({ path, keys, idempotency_key: key, retry_failed_at }, deliver, author);
  try {
    const create = (key: string, instruction: string, quote?: string) => fx.app.notes.upsert({
      path, client_key: key, instruction, ...(quote ? { anchor: { quote: { exact: quote }, lines: [3, 3] } } : {}),
    }, author);
    const fail = async (note: Note) => {
      await send(note.client_key, [note.client_key], async () => note.client_key);
      fx.clock.advance(1);
      fx.app.notes.onThread({ id: note.client_key, state: "failed", updatedAt: fx.clock.now().toISOString() } as never);
      return fx.app.notes.get(note.annotation_id)!;
    };
    const failed = await fail(create("failed-first", "Send this alone"));
    const lost = await fail(create("failed-lost", "Keep this text", "Ship on March 14."));
    const draft = create("ordinary-draft", "Leave this waiting");
    assert.equal(failed.status, "failed");
    const calls: string[] = [];
    const deliver: Deliver = async (_bot, text) => {
      calls.push(text);
      return "retried-thread";
    };
    const plain = await send("ordinary", [failed.client_key], deliver);
    assert.equal(plain.sent.length, 0, "plain send skips the failed comment");
    assert.equal(calls.length, 0, "plain send delivers no message for a failure");
    assert.throws(() => fx.app.notes.send({
      path, keys: [failed.client_key], idempotency_key: "foreign", retry_failed_at: failed.updated_at,
    }, deliver, other), /another user's note/);
    assert.throws(() => send("more-than-one", [failed.client_key, draft.client_key], deliver, failed.updated_at), /one comment/);
    await assert.rejects(send("unreachable", [failed.client_key], async () => { throw new Error("offline"); }, failed.updated_at), /offline/);
    assert.equal(fx.app.notes.get(failed.annotation_id)?.status, "failed");

    const first = send("window-a", [failed.client_key], deliver, failed.updated_at);
    assert.equal(fx.app.notes.remove(failed.annotation_id), false, "cannot remove while retry delivers");
    const second = send("window-b", [failed.client_key], deliver, failed.updated_at);
    const [one, two] = await Promise.all([first, second]);
    assert.deepEqual(one, two);
    assert.equal(one.sent[0]?.annotation_id, failed.annotation_id);
    assert.equal(one.sent[0]?.status, "sent");
    assert.equal(calls.length, 1);
    assert.equal(parseNotesMessage(calls[0]!)?.notes.length, 1);
    assert.equal(fx.app.notes.get(draft.annotation_id)?.status, "draft");

    writeFileSync(join(fx.root, path), "# Plan\n\nChanged text.\n");
    const retryLost = await send("retry-lost", [lost.client_key], deliver, lost.updated_at);
    assert.equal(calls.length, 1, "a lost place delivers no message");
    assert.equal(retryLost.unresolved[0]?.annotation_id, lost.annotation_id);
    assert.equal(retryLost.unresolved[0]?.instruction, "Keep this text");
    assert.equal(fx.app.notes.forPath(path, other.id).some((note) => note.annotation_id === lost.annotation_id), false);
  } finally {
    await fx.close();
  }
});

test("contract #14: a redo keeps the annotation, refuses an occupied place, and replaces the old mark", async () => {
  const fx = await makeVault({ files: { [PLAN]: "Old place.\n\nOccupied.\n\nNew place." } });
  const owner = { id: "redo-owner", name: "Owner" };
  try {
    const lost = fx.app.notes.upsert({
      path: PLAN, client_key: "redo-source", tool: "pen", instruction: "Carry every word across to the new place.",
      anchor: { lines: [1, 1], quote: { exact: "Old place." } },
      ink: { paths: ["M 1 1 L 3 3"], frame: { width: 20, height: 20 } }, attachment_id: "old-picture",
    }, owner);
    const blocked = { lines: [3, 3] as [number, number], quote: { exact: "Occupied." }, label: "Occupied." };
    fx.app.notes.upsert({ path: PLAN, client_key: "redo-blocker", anchor: blocked }, owner);
    writeFileSync(join(fx.root, PLAN), "Rewritten.\n\nOccupied.\n\nNew place.");
    fx.clock.advance(1);
    const result = await fx.app.notes.send({
      path: PLAN, keys: [lost.client_key], idempotency_key: "redo-unresolved",
    }, async () => assert.fail("should not deliver a lost place"), owner);
    const failure = result.unresolved[0]!;
    assert.equal(failure.reason, "The page changed and this comment lost its place. Use Redo to choose a new place.");
    fx.app.db.prepare("UPDATE vault_annotations SET doc = json_set(doc, '$.reason', ?) WHERE annotation_id = ?")
      .run("the page changed and this mark no longer points at one place; redraw it", failure.annotation_id);
    assert.equal(fx.app.notes.get(failure.annotation_id)?.reason, failure.reason);
    // Redo and the failed send share a clock tick. Their versions must still differ.
    const redo = {
      path: PLAN, client_key: lost.client_key, tool: "select" as const,
      redo: { from: failure.updated_at!, attempt: "redo-first-window" },
      base_instruction: lost.instruction, doc_blob: (fx.app.readFile(PLAN) as { hash: string }).hash,
    };
    assert.throws(() => fx.app.notes.upsert({ ...redo, anchor: blocked }, owner), /already holds/);
    assert.equal(fx.app.notes.byKey(lost.client_key)?.status, "unresolved");
    const anchor = { lines: [5, 5] as [number, number], quote: { exact: "New place." }, label: "New place." };
    const draft = fx.app.notes.upsert({ ...redo, anchor }, owner);
    assert.equal(draft.annotation_id, lost.annotation_id);
    assert.ok(draft.updated_at! > failure.updated_at!, "the new mark gets its own send identity");
    assert.equal(draft.instruction, lost.instruction);
    assert.equal(draft.status, "draft");
    assert.equal(draft.attachment_id, null);
    assert.equal(draft.ink, undefined);
    assert.equal(fx.app.notes.upsert({ ...redo, anchor }, owner).annotation_id, lost.annotation_id);
    assert.throws(() => fx.app.notes.upsert({ ...redo, redo: { ...redo.redo, attempt: "redo-second-window" }, anchor: blocked }, owner), /changed elsewhere/);
    assert.deepEqual(fx.app.notes.byKey(lost.client_key)?.anchor?.lines, [5, 5]);
    assert.equal(fx.app.notes.forPath(PLAN, owner.id).length, 2);
    assert.throws(() => fx.app.notes.upsert({ ...redo, client_key: "redo-missing", anchor }, owner), /no longer on this page/);
  } finally {
    await fx.close();
  }
});

test("contract #15: Undo waits for the original removal and replays one draft", async () => {
  const fx = await makeVault();
  try {
    const original = fx.app.notes.upsert({
      path: PLAN, client_key: "the-original", instruction: "Keep this instruction",
      anchor: { lines: [3, 3] },
    });
    const restore = { ...original, client_key: "the-restored", restore_after: original.client_key };
    assert.throws(() => fx.app.notes.upsert(restore), /original comment is still on the page/);
    assert.equal(fx.app.notes.forPath(PLAN).length, 1);
    assert.equal(fx.app.notes.remove(original.annotation_id), true);
    const draft = fx.app.notes.upsert(restore);
    assert.equal(draft.status, "draft");
    assert.deepEqual(draft.anchor, original.anchor);
    assert.equal(draft.instruction, original.instruction);
    assert.equal(fx.app.notes.upsert(restore).annotation_id, draft.annotation_id);
    assert.equal(fx.app.notes.forPath(PLAN).length, 1);
  } finally {
    await fx.close();
  }
});
