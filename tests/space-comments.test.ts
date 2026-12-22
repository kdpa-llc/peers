import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sameAnnotationPlace } from "../src/vault/annotation-place.ts";
import { notesMessage, parseNotesMessage } from "../src/vault/messages.ts";
import { extractSpaceCards } from "../src/vault/space-card-text.ts";
import { makeVault } from "./helpers.ts";

test("C16.8: visible card text keeps breaks, entities and SVG labels", () => {
  const html = `<section data-card='a'><h2 data-title="A > B">A &amp; B</h2>
    <p>Before<span>&nbsp;&#39;&#x1F4CC;&quot; &lt; &gt;</span><br>After</p>
    <script>const s = "<div data-card='script'>Hidden</div>";</script>
    <style>.card { color: red }</style><template>Inert</template>
    <span HIDDEN>Hidden</span><i style="display: none !important;">Hidden</i>
    <svg><title>Chart title</title><desc>Description</desc><text>Chart</text><text><tspan>Q1</tspan></text></svg>
    <!-- note <div data-card="comment"> --><button class="pk-pin">12</button></section>
    <div data-card=b>Nested <strong>inline</strong> words</div>`;
  assert.deepEqual(extractSpaceCards(html), new Map([
    ["a", "A & B Before '📌\" < > After Chart Q1"],
    ["b", "Nested inline words"],
  ]));
});

test("C16.8: card text decodes HTML character references with browser case and legacy rules", () => {
  const html = `<section data-card="named">
    &mdash; &ndash; &rsquo; &lsquo; &ldquo; &rdquo; &hellip; &copy; &reg; &trade;
    &rarr; &larr; &times; &middot; &bull; &check; &AMP; &LT; &GT; &QUOT; a&nbsp;b &Nbsp;
    &CounterClockwiseContourIntegral; &acE; &Afr;
  </section>
  <section data-card="numeric">&#8212; &#x2014; &#X1F4CC &#150; &#x80; &#x81; &#0; &#xD800; &#x110000; &#x;</section>
  <section data-card="legacy">&amp z &copycat &notit; &notin; &mdash &noSuchEntity; &amp;amp;</section>
  <section data-card="&#97"><i class="&nbsppk-pin">Kept</i><i class="&nbsp;pk-pin">Hidden</i></section>`;
  assert.deepEqual(extractSpaceCards(html), new Map([
    ["named", '— – ’ ‘ “ ” … © ® ™ → ← × · • ✓ & < > " a b &Nbsp; ∳ ∾̳ 𝔄'],
    ["numeric", "— — 📌 – € \u0081 � � � &#x;"],
    ["legacy", "& z ©cat ¬it; ∉ &mdash &noSuchEntity; &amp;"],
    ["a", "Kept"],
  ]));
});

test("C16.8: passage links leave only the visible label in a card comment", () => {
  const link = '<button data-open-page="Guide > Docs.org" data-open-line="42" data-open-hash="'
    + "ab".repeat(32) + '" data-other="&quot; hidden" CLASS="pk-link">One &amp; two</button>';
  const html = '<section DaTa-CaRd="source">' + link + '<i hidden>off</i><span class="pk-pin">2</span></section>';
  assert.deepEqual(extractSpaceCards(html), new Map([["source", "One & two"]]));
});

test("C16.8: card extraction handles large, incomplete markup in linear time", () => {
  const card = '<div data-card="a">Kept</div>';
  const repeat = (part: string, size: number) => part.repeat(Math.floor(size / part.length));
  const cases = {
    declaration: (size: number) => repeat("<!x", size),
    "comment after card": (size: number) => card + repeat("<!", size),
    "unclosed comment": (size: number) => repeat("<!--", size),
    "unclosed attribute quote": (size: number) => '<div a="' + repeat("<div ", size),
    "unclosed unquoted attribute": (size: number) => "<div a=" + repeat("a=", size),
    "adjacent tag starts": (size: number) => repeat("<p", size),
    "nested tags": (size: number) => '<div data-card="outer">' + repeat("<div>", size),
    "mixed attribute quotes": (size: number) => '<div ' + repeat(`a='"' b="'" `, size) + ">",
    "unclosed raw text": (size: number) => "<script>" + repeat("</script x>", size),
    "raw closing tag whitespace": (size: number) => "<title>" + repeat("</title       x", size),
    "inline style": (size: number) => '<div style="' + repeat("; ", size) + '">',
  };
  // Measure growth by CPU work so that a descheduled test process does
  // not look quadratic. Retain the separate wall clock responsiveness cap.
  const measure = (html: string) => {
    const start = performance.now();
    const cpu = process.cpuUsage();
    extractSpaceCards(html);
    const { user, system } = process.cpuUsage(cpu);
    return { cpu: (user + system) / 1000, elapsed: performance.now() - start };
  };
  const median = (samples: number[]) => samples.sort((a, b) => a - b)[2]!;
  for (const [name, build] of Object.entries(cases)) {
    extractSpaceCards(build(10_000));
    const short = build(100_000);
    const full = build(name === "comment after card" ? 200_000 : 300_000);
    const pairs = Array.from({ length: 5 }, () => [measure(short), measure(full)] as const);
    const small = median(pairs.map(([sample]) => sample.cpu));
    const large = median(pairs.map(([, sample]) => sample.cpu));
    const wall = median(pairs.map(([, sample]) => sample.elapsed));
    assert.ok(wall < 500 && large < 6 * small + 10,
      `${name}: ${small.toFixed(1)} CPU ms at 100 KB, ${large.toFixed(1)} CPU ms in ${wall.toFixed(1)} ms at full size`);
  }
  assert.deepEqual(extractSpaceCards(card + "<!".repeat(100_000)), new Map([["a", "Kept"]]));
  assert.deepEqual(extractSpaceCards('<div data-card="a">One <script>ignored</SCRIPT > <!doctype html>two</div>'),
    new Map([["a", "One two"]]));
});

test("C16.8: whole-card comments, selections and strokes occupy distinct places", () => {
  const point = { anchor: { card: "a", label: "Alpha" } };
  const selection = { anchor: { card: "a", quote: { exact: "Same", prefix: "First" } } };
  const twin = { anchor: { card: "a", quote: { exact: "Same", prefix: "Second" } } };
  const ink = { ...selection, ink: { paths: ["M 1 2 L 3 4"] } };
  assert.equal(sameAnnotationPlace(point, { anchor: { card: "a" } }), true);
  assert.equal(sameAnnotationPlace(point, { anchor: { card: "b" } }), false);
  assert.equal(sameAnnotationPlace(point, selection), false);
  assert.equal(sameAnnotationPlace(selection, twin), false);
  assert.equal(sameAnnotationPlace(selection, ink), false);
  assert.equal(sameAnnotationPlace(ink, { ...ink, ink: { paths: ["M 1 2 L 3 4"] } }), true);
  assert.equal(sameAnnotationPlace(ink, { ...ink, ink: { paths: ["M 1 2 L 4 5"] } }), false);
});

test("C16.8: send resolves each arrow end and keeps the selected twin in its own card", async () => {
  const path = "Projects/Alpha/Space/index.html";
  const first = "<section data-card='a'>Starting &amp; ending</section>";
  const original = first + "<section data-card='b'>Same! <b>Between them.</b> Same! After.</section>";
  const fx = await makeVault({ files: {
    "Projects/Alpha/Space/peers.app.json": JSON.stringify({ name: "Alpha", space: true }),
    [path]: original,
  } });
  try {
    const base = { path, tool: "arrow" as const, anchor: {
      card: "a", label: "Start", quote: { exact: "Starting & ending" },
      to: { card: "b", label: "End", quote: { exact: "Same!", prefix: "Same! Between them.", suffix: "After." } },
    }, attachment_id: "unneeded", instruction: "Connect these" };
    const create = (client_key: string) => fx.app.notes.upsert({ ...base, client_key });
    const send = (key: string) => fx.app.notes.send({ path, keys: [key], idempotency_key: "send:" + key }, async (_bot, text) => {
      const [note] = parseNotesMessage(text)!.notes;
      assert.equal(note?.quote, "Starting & ending");
      assert.equal(note?.toQuote, "Same!");
      assert.doesNotMatch(text, /a picture|unneeded/);
      return "space-comment";
    });
    const ok = create("unchanged");
    assert.equal(ok.attachment_id, null);
    assert.equal((await send(ok.client_key)).sent.length, 1);
    const reworded = create("reworded");
    const removed = create("removed-card");
    const twin = create("missing-twin");
    const whole = fx.app.notes.upsert({ path, client_key: "whole-card", anchor: { card: "b" } });
    writeFileSync(join(fx.root, path), original.replace("Starting &amp; ending", "Unrelated words"));
    assert.equal((await send(reworded.client_key)).unresolved.length, 1);
    writeFileSync(join(fx.root, path), first + "<section data-card='b'>Same! After.</section>");
    assert.equal((await send(twin.client_key)).unresolved.length, 1);
    writeFileSync(join(fx.root, path), first);
    assert.equal((await send(removed.client_key)).unresolved.length, 1);
    assert.equal((await send(whole.client_key)).unresolved.length, 1);
  } finally {
    await fx.close();
  }
});

test("C16.8: a space arrow message round-trips both card and quote labels", () => {
  const path = "Projects/Alpha/Space/index.html";
  const notes = [{ id: "ann-arrow", tool: "arrow", card: "a", label: "Start (one)", quote: 'A "quote"',
    toCard: "b", toLabel: "End (two)", toQuote: "Another quote", instruction: "Connect these" }];
  const message = notesMessage(path, notes);
  assert.match(message, /card a \(Start \(one\)\) · arrow · arrow to card b \(End \(two\)\)/);
  assert.deepEqual(parseNotesMessage(message), { path, notes });
});
