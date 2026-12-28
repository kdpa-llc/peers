/**
 * Team and chat in a browser, against the example vault in a temp
 * folder with the scripted engine. Checks:
 * - Team view (desktop & phone): vault-config grouping, states in words, assigned places, non-nested active thread links
 * - Direct project & active thread links, plus chat header link to agent settings
 * - Working-turn model lock, separate scopes (this conversation vs new conversations), provider availability, member gate
 * - Live step display + inline Stop scoped strictly to one conversation (never stops a sibling thread on the same agent)
 * - Draft persistence, pre-dispatch @mention recipient visibility, and scroll detach / jump-to-latest
 * - Chat history including collapsible Past conversations (archived threads)
 * - Honest failed-run interruption card with review-files route
 *
 *   PEERS_PLAYWRIGHT=/path/to/folder-with-playwright-core node scripts/checks/team.mjs
 */
import assert from "node:assert/strict";
import { waitForAsync } from "./wait-for-async.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { fixture, plan, playwright } from "./fixture.mjs";

const deadline = setTimeout(() => { throw new Error("Team check exceeded 180 seconds"); }, 180_000);
const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    console.log(`  ✖ ${name}: ${err.message}`);
  }
}

async function exposeState(page) {
  await page.evaluate(async () => {
    const st = await import("/web/state.ts");
    const apiMod = await import("/web/lib/api.ts");
    window.roomsState = st;
    window.roomsApi = apiMod.api;
  });
}

const browser = await playwright()[process.env.CHECK_BROWSER ?? "chromium"].launch();
const fx = await fixture({ prepare: (vault) => {
  mkdirSync(vault + "/Projects/Website Relaunch/Drafts", { recursive: true });
  writeFileSync(vault + "/Projects/Website Relaunch/Drafts/One.md", "# One\n");
} });
try {
  const { page, ctx: context, errors } = await fx.connect(browser, { width: 1440, height: 900 });
  await page.waitForFunction(() => document.querySelectorAll(".agent-row").length > 0, null, { timeout: 15_000 });
  await exposeState(page);

  await step("Team shows words-first states, assigned places, and non-nested active thread links", async () => {
    await page.locator(".rooms-thread-link").first().waitFor({ state: "attached", timeout: 10_000 });
    const metaCount = await page.locator(".agent-row .rooms-agent-state").count();
    assert(metaCount >= 4, `expected words-first states, got ${metaCount}`);
    const placeCount = await page.locator(".agent-row .rooms-agent-place").count();
    assert(placeCount >= 4, `expected assigned places, got ${placeCount}`);
    const nested = await page.evaluate(() =>
      [...document.querySelectorAll(".rooms-thread-link")].some((el) => Boolean(el.closest("button.agent-main"))),
    );
    assert.equal(nested, false, "thread links must never be nested inside .agent-main");
    const allStates = await page.locator(".agent-row .rooms-agent-state").allInnerTexts();
    assert(allStates.some((t) => /Asks you/i.test(t)), `missing Asks you in ${allStates.join(", ")}`);
    assert(allStates.some((t) => /Waiting in T3/i.test(t)), `missing Waiting in T3 in ${allStates.join(", ")}`);
    assert(allStates.some((t) => /Working/i.test(t)), `missing Working in ${allStates.join(", ")}`);
    assert(allStates.some((t) => /Replied/i.test(t)), `missing Replied in ${allStates.join(", ")}`);
  });

  await step("the Team list and the chat header follow what changed: question, age, folder and file mark", async () => {
    const { page: p, ctx, errors: problems } = await fx.connect(browser, { width: 1440, height: 900, hash: "#/p/" + encodeURIComponent(plan) });
    try {
      const file = (path) => p.locator(`.agent-files .tree-row[data-path="Projects/Website Relaunch/${path}"]`);
      await file("Drafts").waitFor();
      await exposeState(p);
      await p.evaluate(() => window.roomsState.openCompanion());
      await p.locator(".bot-pane .conv-current").waitFor();
      // From here the values come from this check, not from the server.
      await p.route(/\/api\/(state|today|tree|bots|threads)/, () => {});
      await p.waitForTimeout(500);
      const drawn = (patch) => p.evaluate(async (fields) => {
        const { store } = window.roomsState;
        const id = store.get().bots.find((b) => b.path === "Projects/Website Relaunch").id;
        store.set({
          // No conversation is open, so the line under the chat header carries the question.
          botId: id, today: null, threads: [], threadsBot: id, threadId: null, conversation: null,
          bots: store.get().bots.map((b) => b.id !== id ? b : {
            ...b, state: "idle", active_threads: [], needs_review: false, last_error: undefined, unread: 0,
            open_asks: 0, ask_question: undefined, space: undefined, ...fields,
          }),
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          row: document.querySelector(`[data-team-target="agent:${id}"]`).textContent,
          chat: document.querySelector(".bot-pane .bot-alert")?.textContent ?? "",
        };
      }, patch);
      const seen = {};
      for (const question of ["Ship on Tuesday?", "Ship on Friday?"]) {
        const { row, chat } = await drawn({ open_asks: 1, ask_question: question });
        seen["row: " + question] = row.includes(question);
        seen["chat: " + question] = chat.includes(question);
      }
      const at = await p.evaluate(() => new Date(Date.now() - 2 * 60_000).toISOString());
      seen["2 min"] = (await drawn({ last_active: at })).row.includes("Updated 2 min ago");
      await p.clock.fastForward("25:00");
      seen["27 min"] = (await drawn({ last_active: at })).row.includes("Updated 27 min ago");
      const folder = await p.evaluate(async () => {
        const one = "Projects/Website Relaunch/Drafts/One.md", { store } = window.roomsState;
        const row = () => document.querySelector(`.agent-files .tree-row[data-path="${one}"]`);
        const later = () => new Promise((resolve) => setTimeout(resolve, 30));
        document.querySelector('.agent-files .tree-row[data-path="Projects/Website Relaunch/Drafts"]').click();
        await later();
        const out = { opens: Boolean(row()) };
        for (const changed of [[one], []]) {
          store.set({ changed });
          await later();
          out[changed.length ? "marked" : "unmarked"] = Boolean(row()?.querySelector(".dot.changed")) === Boolean(changed.length);
        }
        return out;
      });
      assert.deepEqual(Object.entries({ ...seen, ...folder }).filter(([, ok]) => !ok).map(([name]) => name), []);
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  });

  await step("clicking an active thread link opens that exact conversation and header links to agent settings", async () => {
    const workingLink = page.locator('.rooms-thread-link[data-rooms-thread-kind="working"]').first();
    const expectedThreadId = await workingLink.getAttribute("data-rooms-thread-link");
    assert(expectedThreadId, "missing thread id on working link");
    // A mouse sidebar keeps the shortcut out of the way until its row has the pointer or keyboard focus.
    const workingRow = page.locator(".agent-row").filter({ has: workingLink });
    await page.mouse.move(900, 500);
    await page.evaluate(() => document.activeElement?.blur?.());
    await workingLink.waitFor({ state: "hidden", timeout: 5_000 });
    await workingRow.locator(".agent-main").focus();
    await page.keyboard.press("Tab");
    assert.equal(await workingLink.evaluate((el) => el === document.activeElement), true, "Tab from an agent must reach its conversation shortcut");
    await page.evaluate(() => document.activeElement?.blur?.());
    await workingRow.hover();
    await workingLink.click();
    await page.waitForFunction(
      (tid) => window.roomsState.store.get().threadId === tid && Boolean(document.querySelector(".bot-pane .thread")),
      expectedThreadId,
      { timeout: 10_000 },
    );
    await page.locator(".rooms-head-agent-link").waitFor({ timeout: 5_000 });
    // Pin lives in More on ordinary desktops. Both directions must keep this exact thread open.
    const initiallyPinned = await page.evaluate(() => window.roomsState.store.get().companionPinned);
    for (const pinned of [!initiallyPinned, initiallyPinned]) {
      await page.locator('.bot-pane:visible .bot-head [aria-label="More"]').click({ timeout: 5_000 });
      await page.getByRole("menuitem", { name: pinned ? "Pin companion" : "Unpin companion", exact: true })
        .click({ timeout: 5_000 });
      await page.waitForFunction(
        ({ pinned, tid }) => {
          const state = window.roomsState.store.get();
          return state.companionPinned === pinned && state.threadId === tid;
        },
        { pinned, tid: expectedThreadId },
        { timeout: 5_000 },
      );
    }
    await page.locator(".rooms-head-agent-link").click();
    await page.waitForFunction(() => window.roomsState.store.get().route.view === "bot", null, { timeout: 5_000 });
    await page.locator(".rooms-scope-explain").waitFor({ timeout: 5_000 });
    const explainText = await page.locator(".rooms-scope-explain").innerText();
    assert.match(explainText, /flags edits outside its assignment/i);
  });

  await step("working conversation locks model changes; idle conversation separates scopes and member hides defaults", async () => {
    const kitchen = await page.evaluate(() =>
      window.roomsState.store.get().bots.find((b) => /kitchen/i.test(b.name)),
    );
    assert(kitchen, "Kitchen Renovation bot missing");
    const threads = await page.evaluate(async (id) => (await window.roomsApi.get(`/api/bots/${id}/threads`)).threads, kitchen.id);
    const working = threads.find((t) => t.state === "working");
    assert(working, "expected held working thread on Kitchen Renovation");

    // On working thread, model picker locks current conversation changes.
    await page.evaluate(([bid, tid]) => {
      window.roomsState.openThread(bid, tid);
      window.roomsState.showChat();
    }, [kitchen.id, working.id]);
    await page.waitForFunction((tid) => window.roomsState.store.get().conversation?.thread.id === tid, working.id, { timeout: 10_000 });
    await page.locator(".bot-pane .model-chip").click();
    const lockNote = page.locator(".model-pop .rooms-model-scope-note.is-locked");
    await lockNote.waitFor({ timeout: 5_000 });
    assert.match(await lockNote.innerText(), /Wait for the current turn to finish/i);

    // A new conversation invalidates the whole picker, even for the same agent.
    await page.evaluate(() => window.roomsState.newConversation());
    await page.locator(".model-pop").waitFor({ state: "detached" });
    // On an idle/new conversation, scope sections are clear and member hides shared default opt-in.
    await page.locator(".bot-pane .model-chip").click();
    const pop = page.locator(".model-pop");
    await pop.waitFor({ timeout: 5_000 });
    assert.equal(await pop.locator(".rooms-model-defaults input[type='checkbox']").count(), 1);
    await page.keyboard.press("Escape");

    // Simulate member viewer: shared default checkbox must not be exposed.
    const prevUser = await page.evaluate(() => window.roomsState.store.get().user);
    await page.evaluate(() => {
      const cur = window.roomsState.store.get().user;
      window.roomsState.store.set({ user: { id: cur?.id ?? "m1", name: "Jo", role: "member" } });
    });
    await page.locator(".bot-pane .model-chip").click();
    await page.locator(".model-pop").waitFor({ timeout: 5_000 });
    assert.equal(await page.locator(".model-pop .rooms-model-defaults input[type='checkbox']").count(), 0);
    assert.match(await page.locator(".model-pop .rooms-model-defaults").innerText(), /Only an owner/i);
    await page.keyboard.press("Escape");
    await page.evaluate((u) => window.roomsState.store.set({ user: u }), prevUser);
  });

  await step("inline Stop stops only the open working conversation and leaves a sibling thread running", async () => {
    const kitchen = await page.evaluate(() =>
      window.roomsState.store.get().bots.find((b) => /kitchen/i.test(b.name)),
    );
    const threads = await page.evaluate(async (id) => (await window.roomsApi.get(`/api/bots/${id}/threads`)).threads, kitchen.id);
    const heldWorking = threads.find((t) => t.state === "working");
    assert(heldWorking, "held working thread missing");

    // Open the held working thread and verify inline Stop button is visible.
    await page.evaluate(([bid, tid]) => {
      window.roomsState.openThread(bid, tid);
      window.roomsState.showChat();
    }, [kitchen.id, heldWorking.id]);
    const stopBtn = page.locator(`.rooms-turn-stop[data-rooms-stop-thread="${heldWorking.id}"]`);
    await stopBtn.waitFor({ timeout: 10_000 });

    // Track exact stop endpoints called by the UI.
    const stopCalls = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/stop")) stopCalls.push(req.url());
    });

    // Launch a second concurrent run on the same agent, then immediately stop ONLY the held thread.
    const secondRes = await page.evaluate(async (id) => {
      return await window.roomsApi.post(`/api/bots/${id}/messages`, {
        text: "Check cabinet lead times too",
        client_key: "rooms-team-check-sibling",
      });
    }, kitchen.id);
    const secondThreadId = secondRes.thread_id;
    assert(secondThreadId && secondThreadId !== heldWorking.id, "expected distinct sibling thread");

    await stopBtn.click();
    await page.waitForFunction(
      (tid) => window.roomsState.store.get().conversation?.thread.id === tid && window.roomsState.store.get().conversation?.thread.state !== "working",
      heldWorking.id,
      { timeout: 10_000 },
    );

    assert(
      stopCalls.some((u) => u.includes(`/api/threads/${encodeURIComponent(heldWorking.id)}/stop`)),
      `expected thread-scoped stop call, saw: ${stopCalls.join(", ")}`,
    );
    assert.equal(
      stopCalls.some((u) => u.includes(`/api/bots/${kitchen.id}/stop`)),
      false,
      "must never call bot-wide /stop",
    );

    // Wait for the sibling thread to complete normally with a bot reply (proving Stop did not interrupt it).
    await waitForAsync(page, async (tid) => {
      const r = await window.roomsApi.get(`/api/threads/${encodeURIComponent(tid)}`);
      return r.thread.state === "idle" && r.messages.some((m) => m.role === "bot" && !m.streaming);
    }, secondThreadId, "the sibling conversation finished normally", 10_000);
  });

  await step("mentions surface additional recipients before dispatch and drafts persist across switches", async () => {
    await page.evaluate(() => {
      window.roomsState.newConversation();
      window.roomsState.showChat();
    });
    const input = page.locator(".bot-pane .composer textarea");
    await input.waitFor({ timeout: 5_000 });
    await input.fill("Check budget with @Finances before ordering");
    const aud = page.locator(".bot-pane .rooms-audience:not(.hidden)");
    await aud.waitFor({ timeout: 5_000 });
    assert.match(await aud.innerText(), /Also sends to Finances/);

    // Switch to another thread and back; draft and audience survive.
    const savedThread = await page.evaluate(() => window.roomsState.store.get().threadId);
    const botId = await page.evaluate(() => window.roomsState.store.get().botId);
    const other = await page.evaluate(() => window.roomsState.store.get().threads[0]?.id);
    assert(other && other !== savedThread, "expected another thread to switch to");
    await page.evaluate(([bid, tid]) => window.roomsState.openThread(bid, tid), [botId, other]);
    await page.evaluate(([bid, tid]) => window.roomsState.openThread(bid, tid), [botId, savedThread]);
    assert.equal(await input.inputValue(), "Check budget with @Finances before ordering");
    assert.match(await aud.innerText(), /Also sends to Finances/);
  });

  await step("chat history includes collapsible Past conversations for archived threads", async () => {
    const botId = await page.evaluate(() => window.roomsState.store.get().botId);
    const created = await page.evaluate(async (id) => {
      const res = await window.roomsApi.post(`/api/bots/${id}/messages`, {
        text: "Short archive check",
        client_key: "rooms-team-check-archive",
      });
      await window.roomsApi.post(`/api/threads/${encodeURIComponent(res.thread_id)}/archive`);
      await window.roomsState.loadThreads(id);
      return res.thread_id;
    }, botId);
    await page.locator(".bot-head .conv-current").click();
    const pastDetails = page.locator("details.rooms-archived-threads");
    await pastDetails.waitFor({ timeout: 5_000 });
    await pastDetails.locator("summary").click();
    await page.locator(`.rooms-archived-list .conv-row[data-thread-id="${created}"]`).waitFor({ timeout: 5_000 });
    await page.locator(`.rooms-archived-list .conv-row[data-thread-id="${created}"] .conv-open`).click();
    await page.waitForFunction(
      (tid) => window.roomsState.store.get().threadId === tid && window.roomsState.store.get().conversation?.thread.id === tid,
      created,
      { timeout: 10_000 },
    );
    const headTitle = await page.locator(".bot-head .conv-title").innerText();
    assert.match(headTitle, /Short archive check/i);
  });

  await step("reading older messages preserves scroll and shows Jump to latest when a new reply arrives", async () => {
    // Use a real thread. An invented store snapshot could disappear on a late
    // refresh from the archived thread, right as the reader tries to jump.
    const botId = await page.evaluate(() => window.roomsState.store.get().botId);
    let threadId;
    for (let i = 0; i < 10; i++) {
      const result = await fx.app.send({
        botId, threadId, text: "Message " + (i + 1) + ". " + "Detailed project notes and checklist items. ".repeat(5),
      });
      threadId = result.thread_id;
      await fx.engine.idle();
      await fx.app.runs.flush();
    }
    await page.evaluate(([bot, thread]) => window.roomsState.openThread(bot, thread), [botId, threadId]);
    await page.waitForFunction((id) => window.roomsState.store.get().conversation?.thread.id === id, threadId);
    await page.waitForFunction(() => {
      const t = document.querySelector(".bot-pane .thread");
      return Boolean(t && t.scrollHeight > t.clientHeight + 100);
    }, null, { timeout: 5_000 });
    // Scroll up like a reader inspecting earlier history.
    await page.evaluate(() => {
      const t = document.querySelector(".bot-pane .thread");
      t.dispatchEvent(new WheelEvent("wheel", { deltaY: -240, bubbles: true }));
      t.scrollTop = 40;
      t.dispatchEvent(new Event("scroll"));
    });
    const jumpBtn = page.locator(".bot-pane .jump-latest");
    await page.waitForFunction(() => !document.querySelector(".bot-pane .jump-latest")?.classList.contains("is-hidden"), null, { timeout: 5_000 });
    // The new reply must arrive via the same live refresh as another reader's message.
    await fx.app.send({ botId, threadId, text: "Fresh arrival while reading older history." });
    await fx.engine.idle();
    await fx.app.runs.flush();
    await page.waitForFunction(() => {
      const messages = window.roomsState.store.get().conversation?.messages ?? [];
      return messages.length >= 22 && messages.at(-1).role === "bot" && !messages.at(-1).streaming;
    });
    await page.waitForFunction(() => document.querySelector(".bot-pane .jump-latest")?.classList.contains("has-new"), null, { timeout: 5_000 });
    const topAfterArrival = await page.evaluate(() => document.querySelector(".bot-pane .thread").scrollTop);
    assert(topAfterArrival < 160, `expected scroll preserved near top while detached, got ${topAfterArrival}`);
    await jumpBtn.click();
    await page.waitForFunction(() => document.querySelector(".bot-pane .jump-latest")?.classList.contains("is-hidden"), null, { timeout: 5_000 });
  });

  await step("failed run displays honest interruption card and review-files route", async () => {
    const chat = await page.evaluate(() => {
      const { botId, threadId } = window.roomsState.store.get();
      return { botId, threadId };
    });
    fx.engine.failNext = "Provider disconnected";
    await fx.app.send({ ...chat, text: "Review the quotes" });
    await fx.engine.idle();
    await fx.app.runs.flush();
    const card = page.locator('.rooms-run-notice.is-failed[data-rooms-notice="failed"]');
    await card.waitFor({ timeout: 5_000 });
    const text = await card.innerText();
    assert.match(text, /The run stopped early/);
    assert.match(text, /Provider disconnected/);
    assert.match(text, /could not confirm whether files changed/i);
    await card.getByRole("button", { name: /files/i }).waitFor();
  });

  await step("phone Team tab groups by vault layout and keeps active thread links reachable", async () => {
    const phonePage = await context.newPage();
    await phonePage.setViewportSize({ width: 393, height: 852 });
    await phonePage.goto(`${fx.origin}/#/`);
    await exposeState(phonePage);
    await phonePage.evaluate(() => window.roomsState.showTab("agents"));
    await phonePage.locator(".sec-label").first().waitFor({ timeout: 5_000 });
    const labels = await phonePage.locator(".sec-label").allInnerTexts();
    assert(labels.includes("Projects"), `expected Projects group on phone Team tab, got ${labels.join(", ")}`);
    assert(labels.includes("Areas"), `expected Areas group on phone Team tab, got ${labels.join(", ")}`);
    assert(await phonePage.locator(".rooms-thread-link").count() >= 1, "expected active thread links on phone Team tab");
    await phonePage.locator(".rooms-thread-link:visible").first().click();
    const agentLink = phonePage.locator(".bot-pane:visible .rooms-head-agent-link");
    await agentLink.waitFor({ timeout: 5_000 });
    const botId = await phonePage.evaluate(() => window.roomsState.store.get().botId);
    await agentLink.click({ timeout: 5_000 });
    await phonePage.locator(".rooms-scope-explain").waitFor({ timeout: 5_000 });
    assert.equal(await phonePage.evaluate(() => window.roomsState.store.get().route.id), botId);
    await phonePage.close();
  });

  await step("the phone model picker stays open as a turn finishes and relocks for the next turn", async () => {
    const held = await fixture();
    try {
      const { page: p, ctx, errors: problems } = await held.connect(browser, { hasTouch: true, isMobile: true });
      try {
        await p.locator(".room-choice").first().waitFor();
        await exposeState(p);
        const id = await p.evaluate(async () => {
          const st = window.roomsState;
          const kitchen = st.store.get().bots.find((b) => /kitchen/i.test(b.name));
          const { threads } = await window.roomsApi.get("/api/bots/" + kitchen.id + "/threads");
          const turn = threads.find((t) => t.state === "working");
          st.openThread(kitchen.id, turn.id);
          st.showChat();
          return turn.id;
        });
        await p.waitForFunction((tid) => window.roomsState.store.get().conversation?.thread.id === tid, id);
        const chip = p.locator(".bot-pane:visible .model-chip");
        if (await chip.isVisible()) await chip.click();
        else {
          await p.locator(".bot-pane:visible .composer-add").click();
          await p.locator(".menu:visible button").filter({ hasText: /^Model:/ }).first().click();
        }
        const pop = p.locator(".model-pop");
        await pop.locator(".opt:disabled").first().waitFor();
        const original = await pop.elementHandle();
        const defaults = pop.getByRole("checkbox");
        assert.ok(await defaults.isDisabled());
        await p.evaluate((tid) => window.roomsApi.post("/api/threads/" + tid + "/stop", {}), id);
        await pop.locator(".opt:enabled").first().waitFor();
        assert.ok(await original.evaluate((el) => el.isConnected));
        assert.ok(await defaults.isEnabled());
        assert.equal(await defaults.isChecked(), false);
        // Replay the very next working event without racing an instant scripted reply.
        const locked = await p.evaluate(async () => {
          const { store } = window.roomsState;
          const { conversation, threads, threadId } = store.get();
          const turn = { ...conversation.thread, state: "working" };
          store.set({ conversation: { ...conversation, thread: turn }, threads: threads.map((t) => t.id === threadId ? turn : t) });
          await Promise.resolve(); // Store notifications are batched in a microtask.
          const dialog = document.querySelector(".model-pop");
          return dialog?.contains(document.activeElement) && !dialog.querySelector(":enabled");
        });
        assert.equal(locked, true, "the same dialog should keep focus and lock all model controls");
        await p.locator(".scrim").click({ position: { x: 10, y: 10 } });
        await pop.waitFor({ state: "detached" });
        assert.deepEqual(problems, []);
      } finally { await ctx.close(); }
    } finally { await held.close(); }
  });

  await step("a role change keeps typed setup text for copying, and members keep per-conversation choices", async () => {
    const agent = fx.app.today().bots.find((b) => b.name === "Website Relaunch");
    assert.ok(agent);
    const viewer = fx.app.createUser("Tess", "owner");
    fx.app.updateUser(viewer.id, { role: "owner" });
    const { page: p, ctx, errors: problems } = await fx.connect(browser, {
      width: 1440, height: 900, user: viewer.id, hash: "#/bot/" + agent.id,
    });
    try {
      await p.locator("#bot-setup").getByRole("button", { name: "Edit", exact: true }).click();
      const text = "Keep this draft locally";
      await p.getByRole("textbox", { name: "Instructions", exact: true }).fill(text);
      fx.app.updateUser(viewer.id, { role: "member" });
      await p.locator("#bot-setup .rooms-readonly-val").waitFor({ timeout: 12_000 });
      const draft = p.getByRole("textbox", { name: "Instructions", exact: true });
      assert.equal(await draft.inputValue(), text);
      assert.equal(await draft.isEditable(), false);
      assert.equal(await p.locator("#bot-memory, #bot-setup, #bot-triggers").getByRole("button", {
        name: /^(?:Edit|Save|Add trigger|Remove agent|Pause triggers)$/,
      }).count(), 0);
      await p.locator(".bot-settings-actions").getByRole("button", { name: "Chat", exact: true }).click();
      await p.locator(".bot-pane .model-chip").click();
      const picker = p.locator(".model-pop");
      await picker.locator('[role="radio"]:enabled').first().waitFor();
      assert.equal(await picker.locator('input[type="checkbox"]').count(), 0);
      assert.match(await picker.innerText(), /Only an owner/i);
      fx.app.updateUser(viewer.id, { role: "owner" });
      await picker.waitFor({ state: "detached", timeout: 12_000 });
      assert.deepEqual(problems, []);
    } finally { await ctx.close(); }
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}
const failed = results.filter(([mark]) => mark === "✖").length;
console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
