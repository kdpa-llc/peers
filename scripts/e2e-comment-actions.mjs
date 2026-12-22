/** C16.6 comment row actions through the browser and the real annotation API. */
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const folder = "Projects/Website Relaunch";
const space = `${folder}/Space/index.html`;
const textFile = `${folder}/Comment actions.txt`;
const picture = `${folder}/Homepage wireframe.png`;
const pdf = "Projects/Q1 Tax Filing/Income summary revised.pdf";
const paragraphs = ["Draft at this block.", "Rewritten block.", "Send again at this block.", "Another rewritten block.",
  "New destination for the redo.", "New destination for a drawing.", "Run failed while offline.",
  "Draft already here.", "Another lost place.", "Delete the failed comment.", "Delete the lost comment."];
const carry = "Please retain every word of this comment.\nIt has a second line.";
const forms = [
  ["desktop", { width: 1440, height: 900 }, ""],
  ["phone", { width: 393, height: 852 }, ""],
  ["open Duo", { width: 951, height: 620 }, "&duo=open-horizontal"],
];

async function named(name, body) {
  try { await body(); } catch (error) { throw new Error(`${name}: ${error.message}`, { cause: error }); }
}

const noteRow = (page, key) => page.locator(`.comment-row[data-comment-key="${key}"]`);
const action = (page, key, name) => page.locator(`[data-comment-key="${key}"][data-comment-action="${name}"]`);
const panel = (page) => page.locator(".comments-view");
const field = (page) => page.locator(".comment-pop textarea");
const undo = (page) => page.locator(".toast:not(.out)").getByRole("button", { name: "Undo", exact: true });
const block = (page, text) => page.locator(".page-body p").getByText(text, { exact: true });
const sendUrl = /\/api\/annotations\/send$/;
const writeUrl = /\/api\/annotations$/;
const touch = (form) => form !== "desktop";

async function click(target, form) {
  if (touch(form)) await target.tap();
  else await target.click();
}

async function openList(page, key) {
  await page.evaluate(async (key) => {
    const { store } = await import("/web/state.ts");
    const { openPageCommentsAt } = await import("/web/ui/bot.ts");
    const { pageComments } = await import("/web/ui/comment-places.ts");
    const note = pageComments(store.get()).all.find((item) => item.client_key === key);
    if (!note) throw new Error("missing row fixture " + key);
    openPageCommentsAt(note, () => null);
  }, key);
  await noteRow(page, key).waitFor();
}

async function persisted(page, path) {
  const res = await page.request.get(`/api/annotations?path=${encodeURIComponent(path)}`);
  assert.ok(res.ok());
  return (await res.json()).notes;
}

async function finishSheet(page) {
  await page.locator(".comment-pop").getByRole("button", { name: "Add to batch", exact: true }).click();
  await field(page).waitFor({ state: "detached" });
}

async function assertCounts(page, form, open, waiting, pins) {
  try { await page.waitForFunction(({ open, waiting, pins }) => {
    const buttons = [...document.querySelectorAll(".comment-btn")];
    const badge = buttons.some((el) => el.getAttribute("aria-label") === `Comment, ${open} open`);
    const count = [...document.querySelectorAll(".tool-pill .send, .dock .done, .deck-send")].some((el) =>
      el.textContent === `Send ${waiting}`);
    return badge && count && document.querySelectorAll(".pin").length === pins;
  }, { open, waiting, pins }); } catch (error) {
    const actual = await page.evaluate(() => ({
      badges: [...document.querySelectorAll(".comment-btn")].map((item) => item.getAttribute("aria-label")),
      send: [...document.querySelectorAll(".tool-pill .send, .dock .done, .deck-send")].map((item) => item.textContent),
      pins: [...document.querySelectorAll(".pin")].map((item) => [item.dataset.commentPlace, item.className]),
      rows: document.querySelectorAll(".comment-row").length,
    }));
    throw new Error(`expected ${open} open, Send ${waiting}, ${pins} pins; got ${JSON.stringify(actual)}`, { cause: error });
  }
  if (form === "phone" && await page.locator(".comments-head").isVisible()) {
    assert.equal(await page.locator(".comments-head .count").textContent(), String(open));
  }
}

async function assertTap(target) {
  await target.tap({ trial: true });
  assert.ok(await target.evaluate((el) => {
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    return width >= 44 && height >= 44 && [[left + 1, top + height / 2], [right - 1, top + height / 2],
      [left + width / 2, top + 1], [left + width / 2, bottom - 1]].every(([x, y]) => el.contains(document.elementFromPoint(x, y)));
  }), "action takes a hit across its 44 × 44 target");
}

async function seed(app, path, author, now) {
  const key = (name) => `${path.split("/").pop().split(".")[0]}-${name}`.replaceAll(" ", "-");
  const create = (name, instruction, i, exact = paragraphs[i]) => app.notes.upsert({
    path, client_key: key(name), tool: "select",
    anchor: { lines: [i * 2 + 1, i * 2 + 1], label: exact, quote: { exact } },
    ...(exact === paragraphs[i] ? {} : { doc_blob: "the-stale-page" }), instruction,
  }, author);
  const draft = create("draft", "Keep this draft waiting", 0);
  const lost = create("lost", carry, 1, "The old quote was removed.");
  const retry = create("retry", "Retry one comment", 2);
  const retryLost = create("retry-lost", "The retry loses its place", 3);
  const offline = create("offline", "Try when back online", 6);
  const blocker = create("blocker", "Occupied draft", 7);
  const drawing = create("redo-drawing", "Keep the text on a drawing", 8, "An earlier removed quote.");
  const deleteFailed = create("delete-failed", "Undo a failure", 9);
  const deleteLost = create("delete-lost", "Undo a lost place", 10, "A missing paragraph.");
  for (const item of [lost, drawing, deleteLost, retry, retryLost, offline, deleteFailed]) {
    now.advance(100);
    const result = await app.notes.send({ path, keys: [item.client_key], idempotency_key: item.client_key }, async () => item.client_key, author);
    if (result.sent.length) {
      now.advance(100);
      app.notes.onThread({ id: item.client_key, state: "failed", updatedAt: now.date().toISOString() });
    }
  }
  return { draft, lost, retry, retryLost, offline, blocker, drawing, deleteFailed, deleteLost };
}

async function exercise(page, browserContext, app, origin, path, form, fixtures, other, author) {
  const { draft, lost, retry, retryLost, offline, blocker, drawing, deleteFailed, deleteLost } = fixtures;
  const key = (note) => note.client_key;
  const url = `${origin}/${form === "open Duo" ? "?duo=open-horizontal" : ""}#/p/${encodeURI(path)}`;
  await page.goto(url);
  await page.locator(".pin.unresolved").first().waitFor();
  await click(page.locator(`.pin[data-comment-place="block:3-3"]`), form);
  await noteRow(page, key(lost)).waitFor();
  await page.waitForFunction((key) => document.activeElement?.dataset.commentKey === key, key(lost));
  await named("row action takes its own tap and keeps the row separate", async () => {
    const edit = action(page, key(draft), "edit");
    await edit.waitFor();
    if (touch(form)) await assertTap(edit);
    else {
      await noteRow(page, key(draft)).focus();
      await page.keyboard.press("Tab");
      assert.equal(await edit.evaluate((el) => el === document.activeElement), true);
      await page.keyboard.press("Tab");
      assert.equal(await action(page, key(draft), "delete").evaluate((el) => el === document.activeElement), true);
    }
    await click(edit, form);
    await field(page).waitFor();
    if (form === "phone") assert.equal(await page.locator("#app").getAttribute("data-screen"), "page");
    assert.equal(await field(page).inputValue(), draft.instruction);
    assert.equal(await field(page).evaluate((el) => el === document.activeElement), true);
    await field(page).fill("Changed draft stays waiting");
    await finishSheet(page);
    if (form === "desktop") await page.waitForFunction((key) => document.activeElement?.dataset.commentKey === key
      && document.activeElement.dataset.commentAction === "edit", key(draft));
    await openList(page, key(draft));
  });
  await assertCounts(page, form, 9, 5, 9);

  const otherPage = await other.newPage();
  await otherPage.goto(url);
  await otherPage.locator(".pin.failed").first().waitFor();
  await openList(otherPage, key(deleteFailed));
  await named("another person's failure has no action", async () => {
    assert.equal(await otherPage.locator(".comment-row-actions button").count(), 0);
    const fail = app.notes.get(retry.annotation_id);
    const request = await otherPage.request.post("/api/annotations/send", {
      headers: { "x-peers": "1", origin }, data: { path, keys: [key(retry)], retry_failed_at: fail.updated_at },
    });
    assert.equal(request.status(), 403);
  });
  await otherPage.close();

  for (const [state, note] of [["draft", draft], ["place lost", deleteLost], ["failed", deleteFailed]]) {
    await named(`Delete has Undo for ${state} and never fires the row tap`, async () => {
      await page.evaluate(() => {
        window.rowTaps = 0;
        document.addEventListener("click", (event) => {
          if (event.target instanceof Element && event.target.closest(".comment-row")) window.rowTaps++;
        }, { capture: true });
      });
      await click(action(page, key(note), "delete"), form);
      assert.equal(await page.evaluate(() => window.rowTaps), 0, "the action must not fire the row's button");
      await noteRow(page, key(note)).waitFor({ state: "detached" });
      assert.equal(await panel(page).isVisible(), true);
      await undo(page).waitFor();
      const response = page.waitForResponse((r) => r.url().endsWith("/api/annotations") && r.request().method() === "POST" && r.ok());
      await click(undo(page), form);
      const text = state === "draft" ? "Changed draft stays waiting" : note.instruction;
      const restored = panel(page).locator(".comment-row").filter({ hasText: text });
      await restored.waitFor();
      assert.match(await restored.textContent(), /Draft, not sent/);
      const revived = await (await response).json();
      assert.notEqual(revived.client_key, note.client_key);
      const after = (await persisted(page, path)).filter((item) => item.instruction === text);
      assert.equal(after.length, 1);
      assert.equal(after[0].status, "draft");
      assert.deepEqual(after[0].anchor.lines, note.anchor.lines);
    });
  }
  await assertCounts(page, form, 9, 6, 9);
  const second = await browserContext.newPage();
  await second.goto(url);
  await second.locator(".pin.unresolved").first().waitFor();
  await openList(second, key(lost));

  const beginRedo = async (note) => {
    await openList(page, key(note));
    await click(action(page, key(note), "redo"), form);
    await page.locator(".toast-persistent").waitFor();
    if (form === "phone") assert.equal(await page.locator("#app").getAttribute("data-screen"), "page");
  };
  await named("cancelled redo keeps the original row and pin", async () => {
    await beginRedo(lost);
    await click(page.locator(".toast-persistent").getByRole("button", { name: "Cancel" }), form);
    await page.locator(".toast-persistent").waitFor({ state: "detached" });
    assert.equal(app.notes.byKey(key(lost)).status, "unresolved");
    await openList(page, key(lost));
    assert.match(await noteRow(page, key(lost)).textContent(), /The page changed here/);
  });
  await named("redo refuses the occupied block and its message leaves tools and pins tappable", async () => {
    await beginRedo(lost);
    const controlsClear = await page.evaluate(() => {
      const message = document.querySelector(".toast-persistent");
      const cancel = message.querySelector("button");
      const hit = (el) => {
        const box = el.getBoundingClientRect();
        return box.width && box.height && box.top >= 0 && box.bottom <= innerHeight
          && cancel.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      };
      return ![...document.querySelectorAll(".pin, .tool, .tool-pill .send, .dock .done")].some(hit);
    });
    assert.equal(controlsClear, true);
    await click(block(page, paragraphs[7]), form);
    await page.locator(".toast-persistent", { hasText: "A draft already holds this place" }).waitFor();
    assert.equal(await field(page).count(), 0);
    assert.equal(app.notes.byKey(key(blocker)).status, "draft");
  });
  await named("redo keeps all text and replaces the original once across windows", async () => {
    const response = page.waitForResponse((r) => writeUrl.test(r.url()) && r.request().method() === "POST");
    void response.catch(() => {}); // The sheet assertion can fail before the save is observed.
    await click(block(page, paragraphs[4]), form);
    await field(page).waitFor();
    assert.equal(await field(page).inputValue(), carry);
    const reply = await response;
    assert.ok(reply.ok());
    const saved = await reply.json();
    assert.equal(saved.annotation_id, lost.annotation_id);
    await finishSheet(page);
    await action(second, key(lost), "edit").waitFor();
    assert.equal((await persisted(second, path)).filter((n) => n.instruction === carry).length, 1);
    await second.close();
  });
  await named("redo by drawing keeps the same key and text", async () => {
    await beginRedo(drawing);
    const pen = page.getByRole("button", { name: "Pen", exact: true }).filter({ visible: true }).first();
    await click(pen, form);
    const rect = await block(page, paragraphs[5]).boundingBox();
    assert.ok(rect);
    const response = page.waitForResponse((r) => r.url().endsWith("/api/annotations") && r.request().method() === "POST" && r.ok());
    await page.mouse.move(rect.x + 12, rect.y + 8);
    await page.mouse.down();
    await page.mouse.move(rect.x + 78, rect.y + 19, { steps: 6 });
    await page.mouse.up();
    await page.mouse.click(rect.x + 120, rect.y + 24);
    await field(page).waitFor();
    assert.equal(await field(page).inputValue(), drawing.instruction);
    const saved = await (await response).json();
    assert.equal(saved.annotation_id, drawing.annotation_id);
    assert.equal(saved.tool, "pen");
    await finishSheet(page);
  });
  await named("plain send skips a failed comment", async () => {
    const res = await page.request.post("/api/annotations/send", {
      headers: { "x-peers": "1", origin }, data: { path, keys: [key(retry)], idempotency_key: `plain-${key(retry)}` },
    });
    assert.deepEqual((await res.json()).sent, []);
  });
  await named("Send again sends only that comment", async () => {
    await openList(page, key(retry));
    const request = page.waitForRequest((r) => sendUrl.test(r.url()));
    await click(action(page, key(retry), "send-again"), form);
    const sent = await request;
    assert.deepEqual(sent.postDataJSON().keys, [key(retry)]);
    const res = await sent.response();
    assert.ok(res?.ok());
    const result = await res.json();
    assert.deepEqual(result.sent.map((n) => n.annotation_id), [retry.annotation_id]);
    assert.equal(result.sent[0].status, "sent");
    assert.ok(result.thread_id);
    const messages = await app.engine.messages(result.thread_id);
    assert.equal(messages.filter((message) => message.role === "user").length, 1);
    assert.equal(app.notes.byKey(key(blocker)).status, "draft");
    await noteRow(page, key(retry)).getByText("Sent", { exact: true }).waitFor();
  });
  await named("Send again changes a lost place to Redo", async () => {
    // Change the content on disk after the failed run, without refreshing the browser first.
    const file = join(app.root, path);
    const text = paragraphs.map((line, i) => i === 3 ? "This text changed after the run." : line).join("\n\n");
    writeFileSync(file, text);
    const response = page.waitForResponse((r) => sendUrl.test(r.url()) && r.ok());
    await click(action(page, key(retryLost), "send-again"), form);
    const result = await (await response).json();
    assert.deepEqual(result.unresolved.map((n) => n.annotation_id), [retryLost.annotation_id]);
    await action(page, key(retryLost), "redo").waitFor();
  });
  await named("Send again with no arrival keeps the failure", async () => {
    await page.route(sendUrl, (route) => route.abort("failed"));
    try {
      await click(action(page, key(offline), "send-again"), form);
      await page.getByText("Comment was not sent. You can send it again.", { exact: true }).waitFor();
      assert.equal(app.notes.byKey(key(offline)).status, "failed");
    } finally { await page.unroute(sendUrl); }
  });
  await page.reload();
  await page.locator(".pin.failed").first().waitFor();
  await openList(page, key(lost));
  await assertCounts(page, form, 9, 7, 9);
  assert.equal((await persisted(page, path)).find((n) => n.client_key === key(lost)).instruction, carry);
  assert.equal(app.notes.byKey(key(retry)).user_id, author.id);
  await named("Home keeps its words and opens Comments at each item", async () => {
    const today = /\/api\/today$/;
    for (const [note, label] of [[offline, "Open page"], [retryLost, "Comment again"]]) {
      // Take the paired viewer's real snapshot before routing. A live Home
      // refresh can be cancelled mid-navigation in WebKit. Reading upstream
      // inside the handler would then try to fulfill a cancelled request.
      const response = await page.request.get("/api/today");
      assert.equal(response.status(), 200);
      const data = await response.json();
      await response.dispose();
      const notes = data.needs_you.notes.filter((item) => item.client_key === key(note));
      assert.equal(notes.length, 1);
      await page.route(today, route => route.fulfill({ json: {
        ...data, needs_you: { notes },
      } }));
      try {
        await page.goto(url.replace(/#\/p\/.*/, "#/today"));
        const item = page.locator(".req-row", { hasText: note.instruction });
        const button = item.getByRole("button", { name: label, exact: true })
          .and(page.locator(`[data-focus="home:req:note:${note.path}:${note.annotation_id}:btn"]`));
        await click(button, form);
        await noteRow(page, key(note)).waitFor();
        await page.waitForFunction((key) => document.activeElement?.dataset.commentKey === key, key(note));
      } finally { await page.unroute(today); }
    }
  });
}

async function exerciseFiles(page, app, origin, form, author) {
  const url = `${origin}/${form === "open Duo" ? "?duo=open-horizontal" : ""}#/p/`;
  for (const [label, path, selector, tool, anchor] of [
    ["space card", space, ".app-view[data-space-cards]", "select", { card: "timeline", label: "Timeline" }],
    ["PDF", pdf, ".pdf-page", "pen", { page: 1, region: [0.1, 0.1, 0.2, 0.1] }],
    ["picture", picture, ".page-body img", "pen", { region: [0.1, 0.1, 0.2, 0.1] }],
    ["text file", textFile, ".plain-text", "select", { label: "Whole page" }],
  ]) {
    await named(`Edit on a ${label}`, async () => {
      const note = app.notes.upsert({ path, client_key: "row-actions-file-" + tool + label,
        tool, anchor, instruction: `Edit the ${label} draft` }, author);
      await page.goto(url + encodeURI(path));
      await page.locator(selector).first().waitFor();
      await openList(page, note.client_key);
      await click(action(page, note.client_key, "edit"), form);
      await field(page).waitFor();
      assert.equal(await field(page).inputValue(), note.instruction);
      await finishSheet(page);
      if (path === space) {
        await openList(page, note.client_key);
        await click(action(page, note.client_key, "delete"), form);
        await noteRow(page, note.client_key).waitFor({ state: "detached" });
        await undo(page).waitFor();
        await page.waitForFunction(() => document.activeElement?.dataset.commentFilter === "open");
      } else {
        app.notes.remove(note.annotation_id, author);
      }
    });
  }
}

async function exerciseDurability(page, origin, path, fixtures) {
  const url = `${origin}/#/p/${encodeURI(path)}`;
  const reopen = fixtures.retryLost.client_key;
  const local = `${fixtures.draft.client_key}-local`;
  const reject = (route) => route.request().method() === "POST" ? route.abort("failed") : route.continue();
  await page.goto(url);
  await page.locator(".pin.unresolved").first().waitFor();
  await openList(page, reopen);
  await named("Edit opens an unsaved selection and keeps its new text across reload", async () => {
    await page.route(writeUrl, reject);
    await page.evaluate(async ({ path, local }) => {
      const { draftScope, stageCommentDraft, flushCommentDraft } = await import("/web/ui/comment-drafts.ts");
      const scope = draftScope();
      const slot = stageCommentDraft(scope, { draft: {
        path, client_key: local, tool: "select", anchor: { lines: [3, 3], quote: { exact: "Rewritten block." } },
        instruction: "Local-only selection text",
      } });
      await flushCommentDraft(slot, scope);
    }, { path, local });
    await action(page, local, "edit").tap();
    await field(page).waitFor();
    assert.equal(await field(page).inputValue(), "Local-only selection text");
    await field(page).fill("Local-only selection text, edited");
    await finishSheet(page);
    await page.reload();
    await page.locator(".pin.unresolved").first().waitFor();
    await openList(page, reopen);
    await noteRow(page, local).getByText("Local-only selection text, edited", { exact: true }).waitFor();
    await noteRow(page, local).getByText(/Unsaved comment/).waitFor();
    await page.unroute(writeUrl, reject);
    const save = page.waitForResponse((r) => writeUrl.test(r.url()) && r.ok() && r.request().method() === "POST");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const saved = await (await save).json();
    assert.equal(saved.instruction, "Local-only selection text, edited");
    assert.equal(saved.status, "draft");
  });
  await named("Undo waits for an offline deletion and restores one draft after reload", async () => {
    const before = fixtures.blocker;
    const removeUrl = new RegExp(`/api/annotations/${before.annotation_id}$`);
    await page.route(removeUrl, (route) => route.abort("failed"));
    await action(page, before.client_key, "delete").tap();
    await undo(page).tap();
    await page.reload();
    await page.locator(".pin.unresolved").first().waitFor();
    await openList(page, reopen);
    const row = panel(page).locator(".comment-row").filter({ hasText: before.instruction });
    await row.getByText(/Unsaved comment/).waitFor();
    assert.equal(await row.count(), 1);
    await page.unroute(removeUrl);
    const save = page.waitForResponse((r) => writeUrl.test(r.url()) && r.ok() && r.request().method() === "POST");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await save;
    const after = (await persisted(page, path)).filter((item) => item.instruction === before.instruction);
    assert.equal(after.length, 1);
    assert.equal(after[0].status, "draft");
    assert.deepEqual(after[0].anchor.lines, before.anchor.lines);
  });
  await named("Redo keeps one record and its text across an offline reload", async () => {
    await page.route(writeUrl, reject);
    await action(page, reopen, "redo").tap();
    await page.locator(".toast-persistent").waitFor();
    await block(page, paragraphs[8]).tap();
    await field(page).waitFor();
    assert.equal(await field(page).inputValue(), fixtures.retryLost.instruction);
    await finishSheet(page);
    await page.reload();
    await page.locator(".pin.draft").first().waitFor();
    await openList(page, reopen);
    await noteRow(page, reopen).getByText(/Unsaved comment/).waitFor();
    await action(page, reopen, "edit").waitFor();
    await page.unroute(writeUrl, reject);
    const save = page.waitForResponse((r) => writeUrl.test(r.url()) && r.ok() && r.request().method() === "POST");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const saved = await (await save).json();
    assert.equal(saved.annotation_id, fixtures.retryLost.annotation_id);
    const after = (await persisted(page, path)).filter((item) => item.instruction === fixtures.retryLost.instruction);
    assert.deepEqual(after.map((item) => item.status), ["draft"]);
  });
}

export async function runCommentActionsJourney(root, pw) {
  const load = (file) => import(pathToFileURL(join(root, file)).href);
  const [{ VaultApp }, { VaultServer }, { DemoEngine }] = await Promise.all([
    load("src/vault/app.ts"), load("src/vault/server.ts"), load("src/vault/engine.ts"),
  ]);
  const work = mkdtempSync(join(tmpdir(), "peers-row-actions-"));
  const vault = join(work, "vault");
  cpSync(join(root, "examples/vault"), vault, { recursive: true });
  writeFileSync(join(vault, textFile), "A plain text file for the comment journey.");
  const selected = (list, value) => list.filter((item) => !value || (Array.isArray(item) ? item[0] : item) === value);
  const engines = selected(["chromium", "webkit"], process.env.PEERS_ROW_ENGINE);
  const positions = selected(forms, process.env.PEERS_ROW_FORM);
  const pathFor = (engine, form) => `${folder}/Row ${engine} ${form}.md`;
  for (const engine of engines) for (const [form] of positions) {
    writeFileSync(join(vault, pathFor(engine, form)), paragraphs.join("\n\n"));
  }
  let ms = Date.now();
  const now = { date: () => new Date(ms), advance: (delta) => { ms += delta; } };
  let app, server;
  try {
    const engine = new DemoEngine({ vaultRoot: vault, delayMs: 0, now: now.date });
    let launches = 0;
    // Keep the delivered turn in the demo conversation without changing the fixture file.
    engine.launch = async (args) => {
      args.beforeDispatch?.();
      return engine.hold({
        key: `row-action-${++launches}`, projectId: args.projectId, title: args.title, state: "idle",
        messages: [{ role: "user", text: args.text }],
      });
    };
    app = await VaultApp.open({ root: vault, stateDir: join(work, "state"), clock: { now: now.date }, engine, appSandbox: "none" });
    server = new VaultServer(app, { port: Number(process.env.PEERS_ROW_PORT ?? 30201) });
    const port = await server.listen();
    const origin = `http://127.0.0.1:${port}`;
    const owner = app.listUsers().find((user) => user.role === "owner");
    const member = app.createUser("Other reader", "member");
    for (const engine of engines) {
      const browser = await pw[engine].launch();
      try {
        for (const [form, viewport, duo] of positions) {
          const path = pathFor(engine, form);
          const fixture = await seed(app, path, owner, now);
          const settings = { baseURL: origin, viewport, isMobile: touch(form), hasTouch: touch(form),
            serviceWorkers: "block", reducedMotion: "reduce" };
          const context = await browser.newContext(settings);
          const other = await browser.newContext(settings);
          try {
            const pair = async (context, who) => {
              const page = await context.newPage();
              page.setDefaultTimeout(8000);
              await page.goto(`${origin}/?pair=${server.createPairingCode(who.id)}${duo}`);
              await page.locator(".today.home-v2").waitFor();
              return page;
            };
            const page = await pair(context, owner);
            await (await pair(other, member)).close();
            await named(`C1d ${engine} ${form}`, () => exercise(page, context, app, origin, path, form, fixture, other, owner));
            if (form === "phone") await named(`C1d ${engine} ${form}`, () => exerciseDurability(page, origin, path, fixture));
            await named(`C1d ${engine} ${form}`, () => exerciseFiles(page, app, origin, form, owner));
            console.log(`  ✔ C1d ${engine} ${form}: edit 5 page kinds, Delete and Undo, cancel, refuse, redo twice, retry alone, place lost and offline`);
          } finally {
            await other.close();
            await context.close();
          }
        }
      } finally { await browser.close(); }
    }
  } finally {
    await server?.close();
    await app?.stop();
    rmSync(work, { recursive: true, force: true });
  }
}
