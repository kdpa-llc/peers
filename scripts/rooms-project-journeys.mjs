/**
 * Rooms project journeys (jobs 07, 09, 11 and 12; SPEC §6) driven through displayed controls
 * only, at 393 × 852 (touch) and 1440 × 900 in Chromium. Every route starts at Home on a fresh
 * copy of the example vault with scripted agents (scripts/rooms-fixture.mjs). Nothing reaches
 * a live vault, a provider or the network.
 *
 * Counted actions: a tap, click, menu choice, key or one
 * continuous text entry is one action. Seeding, reading and the initial load are not counted.
 * Back steps are counted inside the total and reported separately.
 *
 * Routes:
 * - 07 read a project: Website Relaunch → Notes → Launch plan → Sources → back to Home
 * - 07 browser back: the same forward route, then browser Back until Home
 * - 07 source caller: Website Relaunch → Sources → a source → Back returns to the list
 * - 09 comment: Website Relaunch → Notes → Launch plan → Comment → paragraph → type → Send
 * - 09 moved anchor: draft, an outside edit inserts a paragraph above, then Send
 * - 09 lost anchor: draft, an outside edit rewrites the paragraph, Send, then Redo and Send
 * - 11 compare: one seeded prior edit, Website Relaunch → Notes → Launch plan → History → Preview
 *   → Close, without restoring; then the History of a page with no earlier version
 * - 12 trace: Website Relaunch → Timeline source → Launch plan "Milestones" → Kickoff notes,
 *   then back to the note with the section still on screen
 *
 * Output holds counts, hashes and pass/fail only: no note text, message text or credentials.
 * Findings are product behaviour that differs from SPEC §6; they do not fail the run
 * unless --strict is given. A failed check exits 1.
 *
 *   PEERS_PLAYWRIGHT=/path/to/folder-with-playwright-core node scripts/rooms-project-journeys.mjs [--strict]
 *   PEERS_ROOMS_SHOTS=<temp folder>  also writes a screenshot at each route's end or failure.
 *   ROOMS_ONLY="09 lost"  runs only the routes whose name starts with that text.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, plan, shot } from "./rooms-fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const strict = process.argv.includes("--strict");
const deadline = setTimeout(() => {
  console.error("Project journeys exceeded 300 seconds");
  process.exit(1);
}, 300_000);

const KICKOFF = "Sources/Kickoff notes - Website Relaunch.md";
const PROJECT = "Website Relaunch";
// Seeded text used only to locate and alter the example paragraph. Never printed.
const MARKED_START = "Content locks on March 6.";
const MARKED_LINE = 7;
const INSTRUCTION = "Please add the owner for content lock.";
const VIEWPORTS = [
  { name: "phone", width: 393, height: 852, hasTouch: true, isMobile: true },
  { name: "desk", width: 1440, height: 900 },
];
const TERMINAL = new Set(["applied", "answered", "declined", "done", "unresolved", "failed"]);

const sha = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 12);
const hashOf = (fx, rel) => sha(readFileSync(join(fx.vault, rel)));
const hashPath = (page) => decodeURIComponent(new URL(page.url()).hash);

/** One counted route. Each `act` is one user action; `back` is an action that also counts as Back. */
class Route {
  constructor(job, viewport, page, errors) {
    Object.assign(this, { job, viewport, page, errors, actions: 0, backs: 0, steps: [], findings: [], notes: [] });
    this.requests = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (url.pathname.startsWith("/api/")) this.requests.push(`${r.method()} ${url.pathname}`);
    });
  }
  async act(label, fn) {
    // Keep the vault clock fixed. Redo must also work within one millisecond.
    this.actions++;
    this.steps.push(label);
    await fn();
  }
  async back(label, fn) {
    this.backs++;
    await this.act(label, fn);
  }
  note(text) { this.notes.push(text); }
  flag(summary, fix) { this.findings.push({ summary, steps: [...this.steps], fix }); }
  calls(re) { return this.requests.filter((r) => re.test(r)).length; }
}

const main = (page) => page.getByRole("main", { name: "Page" });
const article = (page) => main(page).getByRole("article");
const level = (page, name) => main(page).getByRole("tablist", { name: "Level" }).getByRole("tab", { name });
const heading1 = (page, name) => main(page).getByRole("heading", { level: 1, name });
const inAppBack = (page) => main(page).getByRole("button", { name: "Back", exact: true });
const atHome = (page) => /^#\/(today)?$/.test(hashPath(page));

async function waitForHash(page, path, description) {
  await page.waitForFunction((want) => decodeURIComponent(location.hash) === want, path, { timeout: 8_000 })
    .catch(() => { throw new Error(`expected ${description} at ${path}, saw ${hashPath(page)}`); });
}

async function waitForHome(page) {
  await page.waitForFunction(() => /^#\/(today)?$/.test(location.hash), null, { timeout: 8_000 });
  await main(page).getByRole("button", { name: PROJECT, exact: true }).first().waitFor();
}

// ---------------------------------------------------------------- shared forward steps

async function openProject(r) {
  await waitForHome(r.page);
  await r.act(`${PROJECT} (Home)`, () => main(r.page).getByRole("button", { name: PROJECT, exact: true }).first().click());
  await level(r.page, "Space").waitFor();
}

async function openNotes(r) {
  await r.act("Notes level", () => level(r.page, /^Notes/).click());
  await r.page.waitForFunction(() => /^#\/p\/Projects\/Website%20Relaunch\/[^/]+\.md$/.test(location.hash), null, { timeout: 8_000 });
  await heading1(r.page, /.+/).waitFor();
}

async function openLaunchPlan(r) {
  await r.act("Launch plan link", () => article(r.page).getByRole("link", { name: "Launch plan", exact: true }).click());
  await waitForHash(r.page, "#/p/" + plan, "Launch plan");
  await heading1(r.page, "Launch plan").waitFor();
}

async function openSources(r) {
  await r.act("Sources level", () => level(r.page, /^Sources/).click());
  await heading1(r.page, "Sources").waitFor();
  assert.match(hashPath(r.page), /^#\/sources\//, "Sources level route");
}

/** Phone: in-app Back until Home. Desk: in-app Back if shown, otherwise the sidebar's Home. */
async function returnHome(r, max = 6) {
  for (let i = 0; i < max && !atHome(r.page); i++) {
    const from = hashPath(r.page);
    if (await inAppBack(r.page).isVisible()) {
      await r.back("Back", () => inAppBack(r.page).click());
    } else {
      const home = r.page.getByRole("navigation", { name: "Places and team" }).getByRole("button", { name: /^Home(,|$)/ }).first();
      await r.back("Home (sidebar)", () => home.click());
    }
    await r.page.waitForFunction((was) => decodeURIComponent(location.hash) !== was, from, { timeout: 8_000 });
  }
  assert(atHome(r.page), `not Home after ${max} back steps (at ${hashPath(r.page)})`);
  await waitForHome(r.page);
}

async function startComment(r) {
  await r.act("Comment", () => main(r.page).getByRole("button", { name: "Comment", exact: true }).click());
  await r.act("Tap the paragraph", () => article(r.page).getByText(MARKED_START).click());
  const pop = r.page.getByRole("dialog", { name: "Comment" });
  await pop.waitFor();
  await r.act("Type the instruction", () => pop.getByRole("textbox", { name: "Instruction" }).fill(INSTRUCTION));
  return pop;
}

// ------------------------------------------------------------------ server-side checks

/** Waits through the page's own session until the note on `path` reaches a terminal status. */
async function waitForNoteOutcome(page, path) {
  await waitForAsync(page, async (p) => {
    const res = await fetch("/api/annotations?path=" + encodeURIComponent(p), { headers: { "X-Peers": "1" } });
    if (!res.ok) return false;
    const { notes } = await res.json();
    return notes.length > 0 && notes.every((n) => ["applied", "answered", "declined", "done", "unresolved", "failed"].includes(n.status));
  }, path, "the comment to reach an outcome", 15_000);
}

function notesOn(fx, path) { return fx.app.notes.forPath(path, fx.app.primaryOwnerId); }

async function ownerMessages(fx, threadId) {
  return (await fx.app.conversations.messages(threadId)).filter((m) => m.role === "owner").length;
}

/** Conversations started from comments, across every agent. */
function noteThreads(fx) {
  return fx.app.conversations.all().filter((t) => t.origin === "notes").length;
}

/** Line numbers (1-based) of the inserted, removed or changed lines between two texts. */
function changedLines(before, after) {
  const a = before.split("\n"), b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { from: head + 1, removed: a.length - head - tail, added: b.length - head - tail };
}

// ------------------------------------------------------------------------- routes

async function job07(r) {
  await openProject(r);
  await openNotes(r);
  await openLaunchPlan(r);
  await openSources(r);
  const forward = r.actions;
  await returnHome(r);
  r.note(`forward ${forward}, back ${r.backs}`);
  if (r.backs > 1) {
    r.flag(`Leaving the project from the Sources level took ${r.backs} Back steps (Sources → Overview → Home). SPEC §6: "Leave the project in one step after changing to a list". Expected 5 actions, observed ${r.actions}.`,
      "Make in-app Back on a project level (Space, Notes, Sources) return to the project's caller, skipping the earlier Notes entry, e.g. replace the Overview→Launch plan push with the project's entry when the level changes, or pop to the entry before the project.");
  }
}

async function job07Browser(r) {
  await openProject(r);
  await openNotes(r);
  await openLaunchPlan(r);
  await openSources(r);
  const visited = [];
  for (let i = 0; i < 6 && !atHome(r.page); i++) {
    const from = hashPath(r.page);
    await r.back("Browser Back", () => r.page.goBack({ waitUntil: "commit" }));
    await r.page.waitForFunction((was) => decodeURIComponent(location.hash) !== was, from, { timeout: 8_000 });
    visited.push(/^#\/p\/Projects\/Website Relaunch\/Overview\.md$/.test(hashPath(r.page)) ? "Overview" : atHome(r.page) ? "Home" : "other");
  }
  assert(atHome(r.page), "browser Back never reached Home");
  r.note(`browser Back path: Sources → ${visited.join(" → ")}`);
  if (r.backs > 1) {
    r.flag(`Browser Back from Sources needed ${r.backs} steps and passed through ${visited.slice(0, -1).join(", ")} before Home.`,
      "Same fix as the in-app Back: a level switch should leave one project entry in history, not the Notes entry that preceded the file link.");
  }
}

async function job07Source(r) {
  await openProject(r);
  await openSources(r);
  const list = hashPath(r.page);
  await r.act("First source in the list", () => main(r.page).getByRole("button", { name: /^Email/ }).click());
  await r.page.waitForFunction(() => location.hash.startsWith("#/p/Sources/"), null, { timeout: 8_000 });
  await main(r.page).getByRole("note").filter({ hasText: /source/i }).waitFor();
  if (await inAppBack(r.page).isVisible()) {
    await r.back("Back", () => inAppBack(r.page).click());
  } else {
    await r.back("Browser Back", () => r.page.goBack({ waitUntil: "commit" }));
  }
  await waitForHash(r.page, list, "the Sources list (the caller)");
  await heading1(r.page, "Sources").waitFor();
}

async function job09(r, fx) {
  const before = readFileSync(join(fx.vault, plan), "utf8");
  const threadsBefore = noteThreads(fx);
  await openProject(r);
  await openNotes(r);
  await openLaunchPlan(r);
  const pop = await startComment(r);
  await r.act("Send", () => pop.getByRole("button", { name: "Send" }).click());
  await r.page.getByRole("status").filter({ hasText: /^Sent 1 comment to Website Relaunch/ }).waitFor();
  await waitForNoteOutcome(r.page, plan);
  const marker = main(r.page).getByRole("button", { name: /^1 comment: / });
  await marker.waitFor();

  assert.equal(r.calls(/^POST \/api\/annotations\/send$/), 1, "exactly one send request");
  const notes = notesOn(fx, plan);
  assert.equal(notes.length, 1, "one comment stored for the page");
  const [n] = notes;
  assert(n.thread_id, "comment has a thread");
  assert.deepEqual(n.anchor?.lines, [MARKED_LINE, MARKED_LINE], "anchored to the tapped paragraph");
  assert(before.split("\n")[MARKED_LINE - 1].startsWith(n.anchor.quote.exact), "anchor quote is the tapped paragraph");
  assert.equal(await ownerMessages(fx, n.thread_id), 1, "one owner message in the thread");
  assert.equal(noteThreads(fx) - threadsBefore, 1, "one new comment conversation");
  assert(TERMINAL.has(n.status), `terminal status, got ${n.status}`);

  const after = readFileSync(join(fx.vault, plan), "utf8");
  const change = before === after ? null : changedLines(before, after);
  const markedKept = after.split("\n").includes(before.split("\n")[MARKED_LINE - 1]);
  const label = (await marker.getAttribute("aria-label")) ?? (await marker.innerText());
  r.note(`status ${n.status}; bytes ${sha(before)} → ${sha(after)}; marked line kept ${markedKept}; ` +
    (change ? `edit at line ${change.from}: −${change.removed} +${change.added}` : "no edit") + `; marker "${label.replace(/^1 comment: /, "")}"`);
  if (change && n.status === "answered") {
    const adjacent = change.from === MARKED_LINE + 1 || change.from === MARKED_LINE;
    r.flag(`The run changed the page (${change.removed} removed, ${change.added} added at line ${change.from}${adjacent ? ", directly after the marked paragraph" : ""}) but the comment reads "Answered in chat". The outcome only counts hunks that overlap the marked lines, so a pure insertion beside the paragraph is missed.`,
      "In NoteStore.outcome (src/vault/annotations.ts), treat an insertion hunk that starts at the anchor's last line + 1 as touching the anchor, or report 'Edited nearby' instead of 'Answered in chat'.");
  }
}

async function job09Moved(r, fx) {
  await openProject(r);
  await openNotes(r);
  await openLaunchPlan(r);
  const pop = await startComment(r);
  await r.act("Add to batch", () => pop.getByRole("button", { name: "Add to batch" }).click());
  await main(r.page).getByRole("button", { name: "1 comment: Draft, not sent" }).waitFor();
  const before = readFileSync(join(fx.vault, plan), "utf8");
  const lines = before.split("\n");
  // Outside edit: one new paragraph and a blank line above the marked one.
  writeFileSync(join(fx.vault, plan), [...lines.slice(0, MARKED_LINE - 2), "", "An outside paragraph.", ...lines.slice(MARKED_LINE - 2)].join("\n"));
  fx.app.watcher.emit(plan);
  await main(r.page).getByRole("button", { name: "Review change" }).waitFor();
  await r.act("Send 1 comment", () => r.page.getByRole("button", { name: "Send 1 comment to Website Relaunch" }).click());
  await waitForNoteOutcome(r.page, plan);
  const [n] = notesOn(fx, plan);
  assert.equal(notesOn(fx, plan).length, 1, "one comment");
  assert.notEqual(n.status, "unresolved", "a moved paragraph keeps its comment");
  assert.deepEqual(n.anchor?.lines, [MARKED_LINE + 2, MARKED_LINE + 2], "re-anchored two lines down");
  assert.equal(await ownerMessages(fx, n.thread_id), 1, "one owner message");
  r.note(`status ${n.status}; re-anchored to line ${n.anchor.lines[0]}`);
}

async function job09Lost(r, fx) {
  const threadsBefore = noteThreads(fx);
  await openProject(r);
  await openNotes(r);
  await openLaunchPlan(r);
  const pop = await startComment(r);
  await r.act("Add to batch", () => pop.getByRole("button", { name: "Add to batch" }).click());
  await main(r.page).getByRole("button", { name: "1 comment: Draft, not sent" }).waitFor();
  const [draft] = notesOn(fx, plan);
  const lines = readFileSync(join(fx.vault, plan), "utf8").split("\n");
  lines[MARKED_LINE - 1] = "An outside rewrite of this paragraph.";
  writeFileSync(join(fx.vault, plan), lines.join("\n"));
  fx.app.watcher.emit(plan);
  await main(r.page).getByRole("button", { name: "Review change" }).waitFor();
  const afterEdit = hashOf(fx, plan);
  await r.act("Send 1 comment", () => r.page.getByRole("button", { name: "Send 1 comment to Website Relaunch" }).click());
  await waitForNoteOutcome(r.page, plan);
  const marker = main(r.page).getByRole("button", { name: /^1 comment: The page changed here/ });
  await marker.waitFor();
  const [lost] = notesOn(fx, plan);
  assert.equal(lost.status, "unresolved", "lost anchor is not sent");
  assert.equal(lost.annotation_id, draft.annotation_id, "same comment");
  assert.equal(noteThreads(fx), threadsBefore, "nothing reached the agent");
  assert.equal(hashOf(fx, plan), afterEdit, "no edit after the outside change");

  const staleSend = r.page.getByRole("button", { name: "Send 1 comment to Website Relaunch" });
  if (await staleSend.isVisible()) {
    const sends = r.calls(/^POST \/api\/annotations\/send$/);
    await r.act("Send 1 comment (still shown)", () => staleSend.click());
    await waitForNoteOutcome(r.page, plan);
    const sent = r.calls(/^POST \/api\/annotations\/send$/) - sends;
    r.flag(`After the comment lost its place, "Send 1 comment to Website Relaunch" stayed on screen; pressing it made ${sent} send request(s) and the comment stayed ${notesOn(fx, plan)[0].status}. The count includes a comment that cannot be sent until Redo.`,
      "Exclude unresolved comments from the batch count and hide or disable Send when only unresolved comments remain (SPEC §6: a failed send requires explicit retry).");
    assert.equal(noteThreads(fx), threadsBefore, "the stale Send reached nobody");
  }

  await r.act("Open the comment marker", () => marker.click());
  await r.act("Redo", () => r.page.getByRole("button", { name: /^Redo comment/ }).click());
  await r.act("Tap the rewritten paragraph", () => article(r.page).getByText("An outside rewrite of this paragraph.").click());
  const redo = r.page.getByRole("dialog", { name: "Comment" });
  await redo.waitFor();
  const kept = await redo.getByRole("textbox", { name: "Instruction" }).inputValue();
  const [again] = notesOn(fx, plan);
  assert.equal(again.annotation_id, draft.annotation_id, "Redo keeps the comment's identity");
  assert.equal(kept, INSTRUCTION, "Redo keeps the instruction text");
  await r.act("Send", () => redo.getByRole("button", { name: /^Send/ }).click());
  await waitForNoteOutcome(r.page, plan);
  const [done] = notesOn(fx, plan);
  assert.notEqual(done.status, "unresolved", "sent after Redo");
  assert.equal(await ownerMessages(fx, done.thread_id), 1, "one owner message after Redo");
  r.note(`lost → unresolved, Redo kept id and text, then ${done.status}`);
}

async function job11(r, fx, seeded) {
  await openProject(r);
  await openNotes(r);
  await openLaunchPlan(r);
  const versionsBefore = fx.app.listFileVersions(plan).versions.length;
  const quick = await main(r.page).getByRole("button", { name: /\b1 change\b/ }).count();
  assert.equal(quick, 1, "one retained change opens directly");
  await r.act("1 change", () => main(r.page).getByRole("button", { name: "1 change" }).click());
  const review = r.page.getByRole("dialog", { name: "Review change" });
  await review.waitFor();
  assert.equal(await review.locator(".rooms-change-pair").count(), 1);
  assert.match(await review.locator(".is-before .rooms-passage-changed").innerText(), /March 11\./);
  assert.match(await review.locator(".is-after .rooms-passage-changed").innerText(), /March 10\./);
  assert.equal(r.actions, 4, "compare in four actions from Home");
  r.note("4 actions to the verified change, then checking the separate History route");
  await r.act("Close change review", () => r.page.keyboard.press("Escape"));
  await review.waitFor({ state: "detached" });
  await r.act("History", () => main(r.page).getByRole("button", { name: "History of Launch plan.md" }).click());
  const menu = r.page.getByRole("dialog", { name: "History" });
  await menu.waitFor();
  await r.act("Preview", () => menu.getByRole("button", { name: "Preview" }).first().click());
  const preview = r.page.getByRole("dialog", { name: /^Preview version \d+$/ });
  await preview.waitFor();
  const removed = await preview.locator(".ver-diff-line.is-del").count();
  const added = await preview.locator(".ver-diff-line.is-add").count();
  assert.equal(removed, 1, "one line differs (before)");
  assert.equal(added, 1, "one line differs (after)");
  await preview.getByRole("button", { name: "Restore this version" }).waitFor();
  await r.act("Close", () => preview.getByRole("button", { name: "Close" }).click());
  await preview.waitFor({ state: "detached" });
  assert.equal(hashOf(fx, plan), seeded, "previewing changed no bytes");
  assert.equal(fx.app.listFileVersions(plan).versions.length, versionsBefore, "no new version");
  assert.equal(r.calls(/^POST \/api\/file\/restore$/), 0, "no restore request");
  r.note(`History → Preview → Close; diff −${removed} +${added}; bytes kept ${seeded}`);

  // A page with no earlier version: what does History offer?
  const from = hashPath(r.page);
  if (await inAppBack(r.page).isVisible()) await r.back("Back (to Overview)", () => inAppBack(r.page).click());
  else await r.back("Browser Back (to Overview)", () => r.page.goBack({ waitUntil: "commit" }));
  await r.page.waitForFunction((was) => decodeURIComponent(location.hash) !== was, from, { timeout: 8_000 });
  await r.page.waitForFunction(() => /Overview\.md$/.test(location.hash), null, { timeout: 8_000 });
  await r.act("Decisions link", () => article(r.page).getByRole("link", { name: "Decisions", exact: true }).click());
  await heading1(r.page, /.+/).waitFor();
  await r.act("History (Decisions)", () => main(r.page).getByRole("button", { name: "History of Decisions.md" }).click());
  const empty = r.page.getByRole("dialog", { name: "History" });
  await empty.waitFor();
  const rows = fx.app.listFileVersions("Projects/Website Relaunch/Decisions.md").versions.length;
  const previews = await empty.getByRole("button", { name: "Preview" }).count();
  const restores = await empty.getByRole("button", { name: "Restore" }).count();
  r.note(`Decisions history: ${rows} stored version(s), ${previews} Preview, ${restores} Restore shown`);
  if (rows <= 1) await empty.getByText("No earlier versions").waitFor();
  if (rows <= 1 && (previews > 0 || restores > 0)) {
    r.flag(`A page with no earlier version offers ${previews} Preview and ${restores} Restore in History.`,
      "Show the readable empty state (SPEC §6: keep a readable empty state when no comparison exists) instead of actions on the current version.");
  }
  await r.page.keyboard.press("Escape");
}

async function job12(r) {
  await openProject(r);
  const space = r.page.frameLocator("main iframe");
  const claim = space.getByRole("heading", { name: "Timeline" }).locator("xpath=following::button[1]");
  assert.equal((await claim.innerText()).trim(), "from Launch plan", "the Timeline card names its note");
  await r.act("Timeline source (Space)", () => claim.click());
  const section = r.page.getByRole("button", { name: /^Launch plan "Milestones"/ });
  await section.waitFor();
  const original = r.page.getByRole("button", { name: /^Kickoff notes/ });
  r.note(`trail lists the original kickoff notes: ${await original.count() > 0}`);
  await r.act('Launch plan "Milestones" (trail)', () => section.click());
  await waitForHash(r.page, "#/p/" + plan, "Launch plan");
  const inView = (name) => r.page.waitForFunction((h) => {
    const el = [...document.querySelectorAll("main h2")].find((e) => e.textContent?.trim() === h);
    if (!el) return false;
    const box = el.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= window.innerHeight;
  }, name, { timeout: 8_000 });
  await inView("Milestones").catch(() => { throw new Error("the Milestones section was not brought into view"); });
  await r.act("Kickoff notes link (Milestones)", () => article(r.page).getByRole("link", { name: "Kickoff notes", exact: true }).click());
  await waitForHash(r.page, "#/p/" + KICKOFF, "the kickoff notes");
  await heading1(r.page, /^Kickoff notes/).waitFor();
  const forward = r.actions;
  if (await inAppBack(r.page).isVisible()) await r.back("Back", () => inAppBack(r.page).click());
  else await r.back("Browser Back", () => r.page.goBack({ waitUntil: "commit" }));
  await waitForHash(r.page, "#/p/" + plan, "Launch plan after Back");
  await heading1(r.page, "Launch plan").waitFor();
  const kept = await inView("Milestones").then(() => true, () => false);
  r.note(`forward ${forward}; Milestones on screen after Back: ${kept}`);
  if (!kept) {
    r.flag("Back from the kickoff notes returned to Launch plan but not to the Milestones section.",
      "Restore the calling scroll position (SPEC §6: restore the same trail and calling scroll position).");
  }
}

const ALL_ROUTES = [
  { job: "07 read a project", run: job07, expect: 5 },
  { job: "07 browser back", run: job07Browser },
  { job: "07 source caller", run: job07Source, expect: 4 },
  { job: "09 comment", run: job09, expect: 7 },
  { job: "09 moved anchor", run: job09Moved },
  { job: "09 lost anchor", run: job09Lost },
  { job: "11 compare (seeded)", run: job11, seed: true },
  { job: "12 trace", run: job12, expect: 4 },
];
const ROUTES = process.env.ROOMS_ONLY ? ALL_ROUTES.filter((x) => x.job.startsWith(process.env.ROOMS_ONLY)) : ALL_ROUTES;

// --------------------------------------------------------------------------- run

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
const results = [];
try {
  for (const viewport of VIEWPORTS) {
    for (const route of ROUTES) {
      const fx = await fixture({ context: true });
      let r;
      try {
        let seeded;
        if (route.seed) {
          // One prior edit by the owner, so History has an earlier version to compare.
          const text = readFileSync(join(fx.vault, plan), "utf8");
          const lines = text.split("\n");
          lines[MARKED_LINE - 1] = lines[MARKED_LINE - 1].replace("11.", "10.");
          fx.app.saveFile(plan, lines.join("\n"), undefined, fx.app.getUser(fx.app.primaryOwnerId));
          seeded = hashOf(fx, plan);
        }
        const { name, ...size } = viewport;
        const { page, errors } = await fx.connect(browser, size);
        r = new Route(route.job, name, page, errors);
        await route.run(r, fx, seeded);
        assert.deepEqual(errors, [], "no page errors");
        await shot(page, `${route.job.replace(/\W+/g, "-")}-${name}`);
        results.push({ r, ok: true, expect: route.expect });
      } catch (err) {
        if (r) await shot(r.page, `FAIL-${route.job.replace(/\W+/g, "-")}-${viewport.name}`).catch(() => {});
        results.push({ r: r ?? { job: route.job, viewport: viewport.name, actions: 0, backs: 0, steps: [], findings: [], notes: [] }, ok: false, err, expect: route.expect });
      } finally {
        await fx.close();
      }
      const last = results.at(-1);
      const { r: done } = last;
      const vs = last.expect ? ` (expected ${last.expect})` : "";
      console.log(`${last.ok ? "✔" : "✖"} ${done.job} · ${done.viewport} · ${done.actions} actions, ${done.backs} back${vs}`);
      for (const n of done.notes) console.log(`    · ${n}`);
      if (!last.ok) console.log(`    ✖ ${last.err.message.split("\n")[0]}\n      steps: ${done.steps.join(" → ") || "(none)"}`);
    }
  }
} finally {
  await browser.close();
  clearTimeout(deadline);
}

const findings = results.flatMap(({ r }) => r.findings.map((f) => ({ ...f, where: `${r.job} · ${r.viewport}` })));
if (findings.length) {
  console.log(`\nFindings (${findings.length})`);
  for (const f of findings) {
    console.log(`- ${f.where}: ${f.summary}`);
    console.log(`    repro: fresh example vault, ?rooms=all, Home → ${f.steps.join(" → ")}`);
    console.log(`    fix: ${f.fix}`);
  }
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed} of ${results.length} routes passed; ${findings.length} finding(s)`);
process.exit(failed || (strict && findings.length) ? 1 : 0);
