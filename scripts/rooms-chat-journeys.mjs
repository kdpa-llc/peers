/**
 * Reproducible Rooms browser journeys for jobs 08, 13, 14, and 15 across
 * phone (393x852) and desktop (1440x900) Chromium using a fresh disposable demo vault
 * per job. Uses only displayed UI controls plus authoritative server-side checks.
 *
 *   PEERS_PLAYWRIGHT=/path/to/playwright node scripts/rooms-chat-journeys.mjs
 */
import assert from "node:assert/strict";
import { fixture, playwright } from "./rooms-fixture.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const GLOBAL_TIMEOUT_MS = 180_000;
const STEP_TIMEOUT_MS = 10_000;
const SECOND_REPLY_DELAY_MS = 4_500;
const TARGET_AGENT_PATH = "Projects/Website Relaunch";
const TARGET_AGENT_NAME = "Website Relaunch";
const HELD_WORKING_PATH = "Projects/Kitchen Renovation";
const HELD_WORKING_NAME = "Kitchen Renovation";

const VIEWPORTS = [
  { name: "phone", width: 393, height: 852, hasTouch: true, isMobile: true },
  { name: "desktop", width: 1440, height: 900 },
];

const deadline = setTimeout(() => {
  console.error("FATAL: rooms-chat-journeys exceeded global 180s deadline");
  process.exit(1);
}, GLOBAL_TIMEOUT_MS);

function sanitize(text) {
  const cleaned = String(text ?? "")
    .replace(/\/(?:Users|Volumes|private|tmp|var|home)[^\s"')\]}]+/g, "<path>")
    .replace(/pair=[A-Za-z0-9_-]+/g, "pair=<redacted>")
    .replace(/peers_session=[^;\s]+/g, "peers_session=<redacted>");
  const lines = cleaned.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? "";
  const waitLine = lines.find((l) => /waiting for /i.test(l) || /intercepts pointer events/i.test(l));
  return (waitLine ? `${first} (${waitLine})` : first).slice(0, 260);
}

function createRecorder() {
  const actions = [];
  return {
    async act(label, fn) {
      const value = await fn();
      actions.push(label);
      return value;
    },
    count() {
      return actions.length;
    },
    route() {
      return actions.join(" -> ");
    },
  };
}

function parseDurationSeconds(text) {
  const mMin = /(\d+)\s*m(?:\s*(\d+)\s*s)?/i.exec(text);
  if (mMin) return Number(mMin[1]) * 60 + Number(mMin[2] ?? 0);
  const mSec = /(\d+)\s*s\b/i.exec(text);
  if (mSec) return Number(mSec[1]);
  return null;
}

function parseExactTokens(text) {
  const m = /([\d,]+)\s*tokens/i.exec(text);
  if (!m) return null;
  return Number(m[1].replaceAll(",", ""));
}

function expectedDurationSeconds(ms) {
  return Math.max(1, Math.round(ms / 1000));
}

async function openAgentChatFromHome(page, viewport, rec) {
  const projectBtn = page.locator(".rooms-home .room-project").filter({ hasText: TARGET_AGENT_NAME }).first();
  await projectBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await rec.act(`Open ${TARGET_AGENT_NAME}`, () => projectBtn.click());

  if (viewport === "phone") {
    const dock = page.locator(".dock:not(.hidden) .field").first();
    await dock.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await rec.act("Open chat via dock", () => dock.click());
  } else {
    // On desktop (1440x900), opening an agent place opens the companion chat pane directly.
    const composer = page.locator(".bot-pane:visible .composer textarea");
    await composer.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await page.waitForFunction(
      () => {
        const pane = document.querySelector(".bot-pane");
        return Boolean(pane && getComputedStyle(pane).opacity === "1");
      },
      null,
      { timeout: STEP_TIMEOUT_MS },
    );
  }

  const input = page.locator(".bot-pane:visible .composer textarea");
  await input.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await waitForAsync(
    page,
    async () => {
      const pane = document.querySelector(".bot-pane");
      if (!pane) return false;
      const head = pane.querySelector(".bot-head");
      const title = pane.querySelector(".bot-head .conv-title")?.textContent?.trim() ?? "";
      return Boolean(head && title && !/No conversations yet/i.test(title) && !pane.querySelector(".thread .skeleton"));
    },
    null,
    "chat thread to finish loading",
    STEP_TIMEOUT_MS,
  );
  return input;
}

// Let the actual server finish one read or write but keep its response
// off the phone until a later action has taken place.
async function holdResponse(page, pathname) {
  const arrived = Promise.withResolvers();
  const released = Promise.withResolvers();
  const hold = setTimeout(() => {
    arrived.reject(new Error("Expected a response for " + pathname));
    released.resolve();
  }, STEP_TIMEOUT_MS);
  await page.route((url) => url.pathname === pathname, async (route) => {
    try {
      const response = await route.fetch({ timeout: STEP_TIMEOUT_MS });
      arrived.resolve({ request: route.request(), response });
      await released.promise;
      await route.fulfill({ response });
    } catch (error) {
      arrived.reject(error);
      await route.abort().catch(() => {});
    }
  }, { times: 1 });
  return {
    ready: arrived.promise,
    release() {
      clearTimeout(hold);
      released.resolve();
    },
  };
}

async function openModelPicker(page, viewport, rec, countActions = true) {
  const run = (label, fn) => (countActions ? rec.act(label, fn) : fn());
  if (viewport === "phone") {
    const addBtn = page.locator(".bot-pane:visible .composer-add");
    await addBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await run("Open composer menu", () => addBtn.click());
    const modelItem = page.locator(".menu:visible button, .menu:visible [role='menuitem']").filter({ hasText: /^Model:/ }).first();
    await modelItem.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await run("Choose Model menu item", () => modelItem.click());
  } else {
    const chip = page.locator(".bot-pane:visible .model-chip");
    await chip.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await run("Open model picker", () => chip.click());
  }
  const pop = page.locator(".model-pop:visible");
  await pop.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  // Ensure models have loaded before interacting.
  await pop.getByRole("radiogroup", { name: "Model" }).getByRole("radio").first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  return pop;
}

/**
 * Job 08: Ask twice on the same chat and Stop only the second run using a
 * genuinely delayed second scripted reply.
 */
async function job08({ fx, page, viewport, rec }) {
  const bot = fx.app.registry.byPath(TARGET_AGENT_PATH);
  assert.ok(bot, "target agent missing from fixture");
  const heldWorkingBot = fx.app.registry.byPath(HELD_WORKING_PATH);
  assert.ok(heldWorkingBot, "held working agent missing from fixture");

  const initialThreads = fx.app.conversations.list(bot.def.id);
  const targetThread = initialThreads.find((t) => t.state === "idle");
  assert.ok(targetThread, "expected an idle seeded thread on target agent");
  const threadId = targetThread.id;

  const beforeMsgs = await fx.engine.messages(threadId);
  const beforeBotReplies = beforeMsgs.filter((m) => m.role === "assistant").length;
  const beforeRuns = (await fx.engine.runs(threadId)).length;

  // Delay ONLY the 2nd dispatched message on the server-side DemoEngine so Stop genuinely interrupts it.
  const origSend = fx.engine.send.bind(fx.engine);
  const origLaunch = fx.engine.launch.bind(fx.engine);
  const origInterrupt = fx.engine.interrupt.bind(fx.engine);
  let dispatchCount = 0;
  let delayedRunDispatched = false;
  let interruptCount = 0;
  let interruptedThreadId = null;
  let wasWorkingAtInterrupt = false;

  fx.engine.send = async (tid, text, opts) => {
    dispatchCount += 1;
    if (dispatchCount === 2) {
      fx.engine.delayMs = SECOND_REPLY_DELAY_MS;
      delayedRunDispatched = true;
    } else {
      fx.engine.delayMs = 0;
    }
    return origSend(tid, text, opts);
  };
  fx.engine.launch = async (args) => {
    dispatchCount += 1;
    if (dispatchCount === 2) {
      fx.engine.delayMs = SECOND_REPLY_DELAY_MS;
      delayedRunDispatched = true;
    } else {
      fx.engine.delayMs = 0;
    }
    return origLaunch(args);
  };
  fx.engine.interrupt = async (tid) => {
    interruptCount += 1;
    interruptedThreadId = tid;
    wasWorkingAtInterrupt = fx.engine.thread(tid)?.state === "working";
    return origInterrupt(tid);
  };

  const postedThreads = [];
  const stopRequests = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(req.url())) {
      const payload = req.postDataJSON();
      postedThreads.push(payload?.thread_id ?? null);
    }
    if (req.method() === "POST" && req.url().includes("/stop")) {
      stopRequests.push(new URL(req.url()).pathname);
    }
  });

  const input = await openAgentChatFromHome(page, viewport, rec);
  const sendBtn = page.locator(".bot-pane:visible .send-btn");
  const botMsgSel = ".bot-pane .thread .msg:not(.mine):not(.peer):not(.work-turn):not(.sys)";
  const initialUiBotMsgs = await page.locator(botMsgSel).count();

  // #32. Follow a push to this thread. Hold the first actual GET and let
  // the chat UI continue to receive the thread list and the next reply.
  const older = await holdResponse(page, "/api/threads/" + encodeURIComponent(threadId));
  let late;
  try {
    const link = "#/chat/" + encodeURIComponent(bot.def.id) + "/" + encodeURIComponent(threadId);
    await page.evaluate((hash) => { location.hash = hash; }, link);
    const { request, response } = await older.ready;
    assert.equal(request.method(), "GET");
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).messages.length, beforeMsgs.length);

    // First ask on the open conversation.
    await rec.act("Type first question", () => input.fill("Check the mobile QA timeline for launch."));
    const firstPostPromise = page.waitForResponse(
      (res) => res.request().method() === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(res.url()),
      { timeout: STEP_TIMEOUT_MS },
    );
    await rec.act("Send first question", () => sendBtn.click());
    let firstPostRes;
    try {
      firstPostRes = await firstPostPromise;
    } catch (err) {
      const stillHasDraft = (await input.inputValue()).trim().length > 0;
      if (stillHasDraft) {
        throw new Error("clicking Send once did not dispatch POST /api/bots/:id/messages (draft stayed in composer; Send button shifted on textarea blur)");
      }
      throw err;
    }
    assert.equal(firstPostRes.status(), 200, "first send returned non-200");
    const firstPostJson = await firstPostRes.json();
    assert.equal(firstPostJson.thread_id, threadId, "first message should stay on the same thread");

    // Wait for first scripted reply to render in UI and settle on server.
    await page.waitForFunction(
      ([sel, expected]) => document.querySelectorAll(sel).length >= expected,
      [botMsgSel, initialUiBotMsgs + 1],
      { timeout: STEP_TIMEOUT_MS },
    );
    await waitForAsync(
      page,
      async () => !document.querySelector(".bot-pane .work-turn"),
      null,
      "first run work-turn to settle",
      STEP_TIMEOUT_MS,
    );
    assert.equal(fx.engine.thread(threadId)?.state, "idle", "thread should be idle after first reply");

    late = page.waitForResponse((res) => res.request() === request, { timeout: STEP_TIMEOUT_MS });
  } finally {
    older.release();
  }
  const delivered = await late;
  assert.equal(delivered.status(), 200);
  await delivered.finished();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.locator(botMsgSel).count(), initialUiBotMsgs + 1, "an old refresh cannot erase a new reply");

  // Second ask on the same conversation — server delays this reply genuinely.
  await rec.act("Type second question", () => input.fill("Draft a full contingency checklist for QA."));
  const secondPostPromise = page.waitForResponse(
    (res) => res.request().method() === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(res.url()),
    { timeout: STEP_TIMEOUT_MS },
  );
  await rec.act("Send second question", () => sendBtn.click());
  const secondPostRes = await secondPostPromise;
  assert.equal(secondPostRes.status(), 200, "second send returned non-200");
  const secondPostJson = await secondPostRes.json();
  assert.equal(secondPostJson.thread_id, threadId, "second message must use the exact same thread");

  // Wait for live working indicator and inline scoped Stop button.
  const stopBtn = page.locator(`.bot-pane:visible .rooms-turn-stop[data-rooms-stop-thread="${threadId}"]`);
  await stopBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  assert.equal(fx.engine.thread(threadId)?.state, "working", "second run should genuinely be working before Stop");

  const stopResPromise = page.waitForResponse(
    (res) => res.request().method() === "POST" && res.url().includes(`/api/threads/${encodeURIComponent(threadId)}/stop`),
    { timeout: STEP_TIMEOUT_MS },
  );
  await rec.act("Stop second run", () => stopBtn.click());
  const stopRes = await stopResPromise;
  assert.equal(stopRes.status(), 200, "thread-scoped stop returned non-200");

  // Wait for terminal stopped UI state (work turn clears and thread records Stopped).
  await stopBtn.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
  await waitForAsync(
    page,
    async () => !document.querySelector(".bot-pane .work-turn"),
    null,
    "stopped work-turn to clear",
    STEP_TIMEOUT_MS,
  );
  const stoppedSysLine = page.locator(".bot-pane:visible .thread .sys-line").filter({ hasText: /Stopped/i });
  await stoppedSysLine.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  // Wait for the delayed DemoEngine timer to expire and prove no late 2nd reply arrives.
  await fx.engine.idle();
  await fx.app.runs.flush();

  assert.equal(delayedRunDispatched, true, "second run was not delayed");
  assert.equal(interruptCount, 1, "expected exactly one engine interrupt");
  assert.equal(interruptedThreadId, threadId, "interrupted wrong thread");
  assert.equal(wasWorkingAtInterrupt, true, "thread was no longer working when Stop reached server");
  assert.equal(postedThreads.length, 2, "expected exactly 2 message POSTs");
  assert.equal(postedThreads[0], threadId, "first POST thread mismatch");
  assert.equal(postedThreads[1], threadId, "second POST thread mismatch");
  assert.equal(
    stopRequests.some((p) => p === `/api/threads/${encodeURIComponent(threadId)}/stop`),
    true,
    "expected thread-scoped stop endpoint",
  );
  assert.equal(
    stopRequests.some((p) => p.includes("/api/bots/")),
    false,
    "must never call bot-wide /stop",
  );

  // Server-side verification of messages, thread state, runs, and sibling isolation.
  assert.equal(fx.engine.thread(threadId)?.state, "idle", "thread must settle to idle after Stop");
  const afterMsgs = await fx.engine.messages(threadId);
  const afterBotReplies = afterMsgs.filter((m) => m.role === "assistant").length;
  const stoppedSystemMsgs = afterMsgs.filter((m) => m.role === "system" && m.text === "Stopped.").length;
  assert.equal(afterBotReplies, beforeBotReplies + 1, "only the first run should have produced a reply");
  assert.equal(stoppedSystemMsgs, 1, "expected one Stopped system record on server");

  const afterRuns = (await fx.engine.runs(threadId)).length;
  assert.equal(afterRuns, beforeRuns + 1, "only one completed run should be recorded for the two asks");

  const finalUiBotMsgs = await page.locator(botMsgSel).count();
  assert.equal(finalUiBotMsgs, initialUiBotMsgs + 1, "UI should show only the first scripted reply");

  const siblingThreads = fx.app.conversations.list(heldWorkingBot.def.id);
  assert.equal(
    siblingThreads.some((t) => t.state === "working"),
    true,
    `sibling ${HELD_WORKING_NAME} working run must remain untouched`,
  );

  // Rooms stopped-run notice card (SPEC §7 / renderStoppedRunCard) should also render after a confirmed Stop.
  const stoppedCard = page.locator('.bot-pane:visible .rooms-run-notice.is-stopped[data-rooms-notice="stopped"]');
  const stoppedCardVisible = await stoppedCard.isVisible();
  assert.equal(
    stoppedCardVisible,
    true,
    "Stop settled on server and showed .sys-line, but Rooms stopped-run notice card (.rooms-run-notice.is-stopped) never rendered",
  );
  const stoppedText = await stoppedCard.innerText();
  assert.match(stoppedText, /Stopped/);
  assert.match(stoppedText, /leaves saved changes in place/i);

  return `same thread, 1 reply + 2nd run interrupted while working, 0 late replies, sibling untouched`;
}

/**
 * Job 13: Choose an allowed model and effort for current chat and the deliberate
 * future defaults opt-in, reopen after reload and verify both scopes persisted.
 */
async function job13({ fx, page, viewport, rec }) {
  const bot = fx.app.registry.byPath(TARGET_AGENT_PATH);
  assert.ok(bot, "target agent missing");
  const targetThread = fx.app.conversations.list(bot.def.id).find((t) => t.state === "idle");
  assert.ok(targetThread, "expected idle seeded thread");
  const currentThreadId = targetThread.id;

  const initialThreadModel = fx.engine.thread(currentThreadId)?.model;
  assert.equal(initialThreadModel?.provider, "claude", "expected initial demo thread on claude");

  await openAgentChatFromHome(page, viewport, rec);
  const pop = await openModelPicker(page, viewport, rec, true);

  // Verify both scopes are visibly presented and future defaults starts unchecked (deliberate opt-in).
  const defaultsCheckbox = pop.locator(".rooms-model-defaults input[type='checkbox']");
  await defaultsCheckbox.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  assert.equal(await defaultsCheckbox.isChecked(), false, "future defaults checkbox must start unchecked");

  // Choose an allowed provider/model distinct from initial claude-sonnet-5-5: Codex -> GPT-6-Astra (demo).
  const providerGroup = pop.getByRole("radiogroup", { name: "Provider" });
  const modelGroup = pop.getByRole("radiogroup", { name: "Model" });
  const effortGroup = pop.getByRole("radiogroup", { name: "Effort" });

  // #31. On a slow connection the first choice may be saved on the server
  // while the user is still choosing effort. Hold only its response.
  const threadPath = `/api/threads/${encodeURIComponent(currentThreadId)}/model`;
  const defaultPath = `/api/bots/${bot.def.id}`;
  const writes = [];
  const replies = [];
  const observe = (request) => {
    if (request.method() === "POST" && request.url().endsWith(threadPath)) return "chat";
    if (request.method() === "PATCH" && request.url().endsWith(defaultPath)) return "default";
  };
  page.on("request", (request) => {
    const scope = observe(request);
    if (scope) writes.push([scope, request.postDataJSON().model?.thinking]);
  });
  page.on("response", (response) => {
    if (observe(response.request())) replies.push(response.status());
  });
  const providerSave = await holdResponse(page, threadPath);
  try {
    await rec.act("Choose Codex provider/model", () => providerGroup.getByRole("radio", { name: "Codex", exact: true }).click());
    assert.equal((await providerSave.ready).response.status(), 200, "provider/model change returned non-200");
    const gptRadio = modelGroup.getByRole("radio", { name: /GPT-6-Astra/ });
    await gptRadio.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    assert.equal(await gptRadio.getAttribute("aria-checked"), "true", "Codex default model should be selected");
    await rec.act("Choose High effort", () => effortGroup.getByRole("radio", { name: "High", exact: true }).click());
    assert.notEqual(fx.app.registry.get(bot.def.id)?.def.model?.provider, "codex", "agent default must not change before opt-in");
    await rec.act("Opt in to future defaults", () => defaultsCheckbox.check());
    assert.equal(await pop.getAttribute("aria-busy"), "true", "saving state must stay visible");
    assert.deepEqual(writes, [["chat", "medium"]], "later choices must wait for the pending save");
    // Quickly close and reopen before the first reply reaches the browser.
    await page.keyboard.press("Escape");
    await pop.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });
    const busyPicker = await openModelPicker(page, viewport, rec, false);
    assert.equal(await busyPicker.getAttribute("aria-busy"), "true");
    assert.equal(await defaultsCheckbox.isDisabled(), true, "must not make an old choice the default while the picker catches up");
  } finally {
    providerSave.release();
  }
  const idlePicker = page.locator('.model-pop[aria-busy="false"]');
  await idlePicker.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(writes, [["chat", "medium"], ["chat", "high"], ["default", "high"]], "only High may become a future default");
  assert.deepEqual(replies, [200, 200, 200], "both chat choices and the single opt-in must succeed");
  assert.equal(await effortGroup.getByRole("radio", { name: "High", exact: true }).getAttribute("aria-checked"), "true");
  assert.equal(await defaultsCheckbox.isEnabled(), true);
  assert.equal(await defaultsCheckbox.isChecked(), false);

  // Authoritative server checks for both scopes immediately.
  assert.deepEqual(
    fx.engine.thread(currentThreadId)?.model,
    { provider: "codex", model: "gpt-6-astra", thinking: "high" },
    "current thread model did not persist on server",
  );
  assert.deepEqual(
    fx.app.registry.get(bot.def.id)?.def.model,
    { provider: "codex", model: "gpt-6-astra", thinking: "high" },
    "agent future default model did not persist on server",
  );

  // Close picker cleanly.
  await page.keyboard.press("Escape");
  await pop.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });

  // Full reload and reopen via displayed UI controls to verify BOTH scopes persisted.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => (document.documentElement.dataset.rooms ?? "").split(" ").includes("team"),
    null,
    { timeout: STEP_TIMEOUT_MS },
  );

  // Navigate back to Home via displayed controls if reload stayed on project/chat, then reopen Website Relaunch chat.
  if (viewport === "phone") {
    const homeTab = page.locator('.tabbar [data-tab="home"]');
    if (await homeTab.isVisible()) {
      await homeTab.click();
    } else {
      const backBtn = page.locator(".bot-head .back-btn:visible, .head-back-btn:visible").first();
      if (await backBtn.isVisible()) await backBtn.click();
      await homeTab.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
      await homeTab.click();
    }
  } else {
    const homeBtn = page.locator('.app-rail [data-nav="home"]');
    await homeBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await homeBtn.click();
  }
  await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  // Reopen the current conversation via displayed controls (excluded from primary job action count).
  const verifyRec = createRecorder();
  await openAgentChatFromHome(page, viewport, verifyRec);
  const reopenedPop = await openModelPicker(page, viewport, verifyRec, false);
  assert.equal(
    await reopenedPop.getByRole("radiogroup", { name: "Provider" }).getByRole("radio", { name: "Codex", exact: true }).getAttribute("aria-checked"),
    "true",
    "reopened current chat lost Codex provider",
  );
  assert.equal(
    await reopenedPop.getByRole("radiogroup", { name: "Model" }).getByRole("radio", { name: /GPT-6-Astra/ }).getAttribute("aria-checked"),
    "true",
    "reopened current chat lost GPT-6-Astra model",
  );
  assert.equal(
    await reopenedPop.getByRole("radiogroup", { name: "Effort" }).getByRole("radio", { name: "High", exact: true }).getAttribute("aria-checked"),
    "true",
    "reopened current chat lost High effort",
  );
  assert.equal(
    await reopenedPop.locator(".rooms-model-defaults input[type='checkbox']").isChecked(),
    false,
    "opt-in checkbox must reset unchecked on reopen",
  );
  // A refused conversation change must roll back the visible effort and
  // cannot update the shared default, even if the reader opted in earlier.
  await reopenedPop.locator(".rooms-model-defaults input[type='checkbox']").check();
  await idlePicker.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(writes.at(-1), ["default", "high"]);
  const previousWrites = writes.length;
  await page.route("**" + threadPath, (route) => route.fulfill({
    status: 409, json: { error: "This conversation is busy" },
  }), { times: 1 });
  const reopenedEffort = reopenedPop.getByRole("radiogroup", { name: "Effort" });
  await reopenedEffort.getByRole("radio", { name: "Medium", exact: true }).click();
  await idlePicker.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  assert.equal(replies.at(-1), 409);
  assert.deepEqual(writes.slice(previousWrites), [["chat", "medium"]]);
  assert.equal(await reopenedEffort.getByRole("radio", { name: "High", exact: true }).getAttribute("aria-checked"), "true");
  assert.equal(await reopenedPop.locator(".rooms-model-defaults input[type='checkbox']").isChecked(), false);
  assert.equal(fx.app.registry.get(bot.def.id)?.def.model?.thinking, "high");
  await page.keyboard.press("Escape");
  await reopenedPop.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });

  // Open a new conversation via displayed controls and verify it inherited the persisted future defaults.
  if (viewport === "phone") {
    await page.locator(".bot-pane:visible .bot-head .conv-current").click();
    const newRow = page.locator(".bot-pane:visible .conv-row-new .conv-open");
    await newRow.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await newRow.click();
  } else {
    const newConvBtn = page.locator('.bot-pane:visible .bot-head button[aria-label="New conversation"]');
    await newConvBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await newConvBtn.click();
  }
  await page.waitForFunction(
    () => /New conversation/i.test(document.querySelector(".bot-pane .bot-head .conv-title")?.textContent ?? ""),
    null,
    { timeout: STEP_TIMEOUT_MS },
  );

  const newConvPop = await openModelPicker(page, viewport, verifyRec, false);
  assert.equal(
    await newConvPop.getByRole("radiogroup", { name: "Provider" }).getByRole("radio", { name: "Codex", exact: true }).getAttribute("aria-checked"),
    "true",
    "new conversation did not inherit Codex provider",
  );
  assert.equal(
    await newConvPop.getByRole("radiogroup", { name: "Model" }).getByRole("radio", { name: /GPT-6-Astra/ }).getAttribute("aria-checked"),
    "true",
    "new conversation did not inherit GPT-6-Astra model",
  );
  assert.equal(
    await newConvPop.getByRole("radiogroup", { name: "Effort" }).getByRole("radio", { name: "High", exact: true }).getAttribute("aria-checked"),
    "true",
    "new conversation did not inherit High effort",
  );
  await page.keyboard.press("Escape");
  await newConvPop.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });

  // Dispatch one message in the new conversation and verify the new server thread starts with the persisted defaults.
  const input = page.locator(".bot-pane:visible .composer textarea");
  await input.fill("Verify persisted default model on a fresh thread.");
  const launchResPromise = page.waitForResponse(
    (res) => res.request().method() === "POST" && /\/api\/bots\/[^/]+\/messages$/.test(res.url()),
    { timeout: STEP_TIMEOUT_MS },
  );
  if (viewport === "desktop") {
    // Desktop composer advertises Enter to send (mouse click on .send-btn is covered directly in Job 08).
    await input.press("Enter");
  } else {
    await page.locator(".bot-pane:visible .send-btn").click();
  }
  const launchRes = await launchResPromise;
  assert.equal(launchRes.status(), 200, "new conversation send returned non-200");
  const { thread_id: newThreadId } = await launchRes.json();
  assert.ok(newThreadId && newThreadId !== currentThreadId, "expected a distinct new thread id");
  await fx.engine.idle();
  assert.deepEqual(
    fx.engine.thread(newThreadId)?.model,
    { provider: "codex", model: "gpt-6-astra", thinking: "high" },
    "launched new thread did not use persisted future defaults",
  );

  return `both scopes persisted across reload (current thread + new thread -> codex/gpt-6-astra/high)`;
}

/**
 * Job 14: Select Day then Night then Notifications and verify paused.
 * Uses semantic labels/roles for Appearance so styling changes stay compatible.
 */
async function job14({ fx, page, viewport, rec }) {
  const pushWrites = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/push/") && req.method() !== "GET") {
      pushWrites.push(`${req.method()} ${new URL(req.url()).pathname}`);
    }
  });

  if (viewport === "phone") {
    const settingsBtn = page.locator('.rooms-home .room-tools button[title="Settings"]').first();
    await settingsBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await rec.act("Open Settings", () => settingsBtn.click());
    await page.locator(".rooms-settings-index").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await rec.act("Open Appearance", () => page.locator('.rooms-settings-row[data-section="appearance"]').click());
  } else {
    const settingsBtn = page.locator('.app-rail button[aria-label="Settings"]');
    await settingsBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await rec.act("Open Settings", () => settingsBtn.click());
    await page.locator(".rooms-settings").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  }

  const appearance = page.locator("#settings-appearance");
  await appearance.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  const dayTab = appearance.getByRole("tab", { name: "Day", exact: true });
  const nightTab = appearance.getByRole("tab", { name: "Night", exact: true });

  await rec.act("Select Day", () => dayTab.click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === "day", null, { timeout: STEP_TIMEOUT_MS });
  assert.equal(await dayTab.getAttribute("aria-selected"), "true", "Day tab should be selected");
  assert.equal(await page.evaluate(() => localStorage.getItem("peers.theme")), "day");

  await rec.act("Select Night", () => nightTab.click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === "night", null, { timeout: STEP_TIMEOUT_MS });
  assert.equal(await nightTab.getAttribute("aria-selected"), "true", "Night tab should be selected");
  assert.equal(await page.evaluate(() => localStorage.getItem("peers.theme")), "night");

  if (viewport === "phone") {
    await rec.act("Back to Settings index", () => page.locator(".rooms-settings-back").click());
    await page.locator(".rooms-settings-index").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    assert.equal(
      await page.locator('[data-section="appearance"] .rooms-settings-hint').innerText(),
      "Night",
      "Appearance hint should reflect Night",
    );
  } else {
    await page.waitForFunction(
      () => document.querySelector('[data-section="appearance"] .rooms-settings-hint')?.textContent === "Night",
      null,
      { timeout: STEP_TIMEOUT_MS },
    );
  }

  await rec.act("Open Notifications", () => page.locator('.rooms-settings-row[data-section="notifications"]').click());
  const notifCard = page.locator("#settings-notifications");
  await notifCard.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  // Wait for /api/push status load to settle and verify Paused state on local HTTP.
  await page.waitForFunction(
    () => {
      const hint = document.querySelector('[data-section="notifications"] .rooms-settings-hint')?.textContent ?? "";
      const tag = document.querySelector("#settings-notifications .tag:not(.hidden)");
      return hint.includes("Paused on this device") && Boolean(tag && /Paused/i.test(tag.textContent ?? ""));
    },
    null,
    { timeout: STEP_TIMEOUT_MS },
  );

  const notifText = await notifCard.innerText();
  assert.match(notifText, /Paused/, "Notifications card must display Paused status");
  assert.equal(await notifCard.getByRole("button", { name: "Turn on notifications" }).count(), 0, "must not offer Turn on notifications on local HTTP");
  assert.deepEqual(pushWrites, [], "must not write push subscriptions or send test notifications");

  // Authoritative server check: paired device has no push subscription and local HTTP push is not subscribed.
  const devices = fx.app.db.prepare("SELECT device_id FROM vault_devices WHERE revoked_at IS NULL").all();
  assert.ok(devices.length >= 1, "expected paired browser device on server");
  for (const d of devices) {
    const pushStatus = fx.app.push.status(d.device_id, fx.app.primaryOwnerId);
    assert.equal(pushStatus.subscribed, false, "device must not be subscribed to push");
  }

  // Reload to confirm Night theme persisted.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "night", null, { timeout: STEP_TIMEOUT_MS });

  return `Day -> Night persisted across reload; Notifications confirmed Paused on local HTTP (0 push opt-ins)`;
}

/**
 * Job 15: From Team enter Settings Usage, verify the two real example run totals
 * agree with visible details, no prices.
 */
async function job15({ fx, page, viewport, rec }) {
  // Authoritative server ground truth from the fresh fixture before touching UI.
  const serverVault = fx.app.vaultUsage();
  const serverActiveAgents = serverVault.agents.filter((a) => a.runs > 0);
  assert.equal(serverVault.total.runs, 2, `expected 2 seeded runs on server, got ${serverVault.total.runs}`);
  assert.equal(serverActiveAgents.length, 2, `expected 2 active seeded agents on server, got ${serverActiveAgents.length}`);

  const serverByBot = new Map();
  let serverTodayRuns = 0;
  let serverTodayDurationMs = 0;
  let serverTodayTokens = 0;
  for (const agent of serverActiveAgents) {
    const detail = fx.app.botUsage(agent.bot_id);
    assert.equal(detail.today.runs, 1, `expected 1 today run for ${agent.name}`);
    assert.equal(detail.today.usage_status, "reported", `expected reported tokens for ${agent.name}`);
    assert.ok(typeof detail.today.tokens === "number" && detail.today.tokens > 0, `expected positive tokens for ${agent.name}`);
    serverByBot.set(agent.bot_id, { name: agent.name, today: detail.today, month: agent });
    serverTodayRuns += detail.today.runs;
    serverTodayDurationMs += detail.today.duration_ms;
    serverTodayTokens += detail.today.tokens;
  }
  assert.equal(serverTodayRuns, 2, "expected 2 completed runs today on server");

  // Navigate from Home -> Team -> Settings -> Usage via displayed controls only.
  if (viewport === "phone") {
    const teamTab = page.locator('.tabbar [data-tab="agents"]');
    await teamTab.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await rec.act("Open Team", () => teamTab.click());
    await page.locator(".tree-pane .agent-row").first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

    const settingsBtn = page.locator('.tree-pane .room-tools button[title="Settings"]').first();
    await settingsBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    await rec.act("Open Settings from Team", () => settingsBtn.click());
    await page.locator(".rooms-settings-index").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  } else {
    const toggleBtn = page.locator(".app-rail .ar-toggle");
    await toggleBtn.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
    const expanded = await toggleBtn.getAttribute("aria-expanded");
    if (expanded !== "true") {
      await rec.act("Open Team panel", () => toggleBtn.click());
    }
    const teamTab = page.locator(".side-switch button").filter({ hasText: /^Team$/ }).first();
    if (await teamTab.isVisible() && (await teamTab.getAttribute("aria-selected")) !== "true") {
      await rec.act("Select Team tab", () => teamTab.click());
    }
    await page.locator(".agent-row").first().waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

    const settingsBtn = page.locator('.app-rail button[aria-label="Settings"]');
    await rec.act("Open Settings from Team", () => settingsBtn.click());
    await page.locator(".rooms-settings").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  }

  await rec.act("Open Usage", () => page.locator('.rooms-settings-row[data-section="usage"]').click());

  const usagePane = page.locator("#settings-usage");
  await usagePane.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await usagePane.locator(".rooms-usage-total").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await usagePane.locator("#settings-use .use-total").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await page.waitForFunction(
    () => !document.querySelector("#settings-usage .skeleton"),
    null,
    { timeout: STEP_TIMEOUT_MS },
  );

  // Verify Today summary totals match both visible detail rows AND authoritative server totals.
  const totalBlock = usagePane.locator(".rooms-usage-total");
  const totalBig = await totalBlock.locator(".rooms-usage-big").innerText();
  const totalSubs = await totalBlock.locator(".rooms-usage-sub").allInnerTexts();
  const totalText = [totalBig, ...totalSubs].join(" · ");

  const uiTotalSecs = parseDurationSeconds(totalBig);
  const uiTotalTokens = parseExactTokens(totalSubs.join(" "));
  assert.equal(uiTotalSecs, expectedDurationSeconds(serverTodayDurationMs), `summary duration mismatch (${totalBig})`);
  assert.ok(totalSubs.some((s) => /^2 completed runs$/i.test(s.trim())), `expected '2 completed runs' in summary: ${totalText}`);
  assert.equal(uiTotalTokens, serverTodayTokens, `summary tokens (${uiTotalTokens}) != server (${serverTodayTokens})`);

  const detailRows = usagePane.locator(".rooms-usage-group .rooms-usage-row");
  assert.equal(await detailRows.count(), 2, "expected 2 visible completed run detail rows");

  let summedRowSecs = 0;
  let summedRowTokens = 0;
  let summedRowRuns = 0;
  const seenBotIds = new Set();

  for (let i = 0; i < 2; i++) {
    const row = detailRows.nth(i);
    const botId = await row.getAttribute("data-bot-id");
    assert.ok(botId && serverByBot.has(botId), `unexpected bot row in completed runs`);
    seenBotIds.add(botId);

    const serverEntry = serverByBot.get(botId);
    const nameText = (await row.locator(".rooms-usage-name").innerText()).trim();
    const figsText = (await row.locator(".rooms-usage-figs").innerText()).trim();
    const runsText = (await row.locator(".rooms-usage-runs").innerText()).trim();

    assert.equal(nameText, serverEntry.name, "row agent name mismatch");
    const rowSecs = parseDurationSeconds(figsText);
    const rowTokens = parseExactTokens(figsText);
    assert.equal(rowSecs, expectedDurationSeconds(serverEntry.today.duration_ms), `row duration mismatch for ${nameText}`);
    assert.equal(rowTokens, serverEntry.today.tokens, `row tokens mismatch for ${nameText}`);
    assert.equal(runsText, "1 run", `expected '1 run' for ${nameText}, got ${runsText}`);

    summedRowSecs += rowSecs;
    summedRowTokens += rowTokens;
    summedRowRuns += 1;
  }

  assert.equal(seenBotIds.size, 2, "expected 2 distinct agents in completed runs");
  assert.equal(summedRowRuns, 2, "detail rows run count mismatch");
  assert.equal(summedRowTokens, uiTotalTokens, "sum of visible detail tokens must equal visible summary total");
  assert.equal(summedRowSecs, uiTotalSecs, "sum of visible detail durations must equal visible summary total");

  // Verify live working run is shown separately and excluded from completed totals.
  const liveSection = usagePane.locator(".rooms-usage-live");
  await liveSection.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  const liveText = await liveSection.innerText();
  assert.match(liveText, /Still running/);
  assert.match(liveText, /Not counted until each run finishes/);
  assert.ok(liveText.includes(HELD_WORKING_NAME), `expected ${HELD_WORKING_NAME} listed under Still running`);

  // Verify This month by agent card agrees with the same two runs.
  const monthCard = usagePane.locator("#settings-use");
  const monthTotalText = await monthCard.locator(".use-total").innerText();
  assert.match(monthTotalText, /\b2 runs\b/);
  assert.equal(parseDurationSeconds(monthTotalText), uiTotalSecs, "This month duration should match Today for fresh fixture");
  assert.equal(await monthCard.locator(".use-agent-row:not(.is-zero)").count(), 2, "expected 2 active rows in This month by agent");
  assert.match(await monthCard.locator(".use-idle-summary").innerText(), /\d+ other agents · 0 runs/);

  if (viewport === "desktop") {
    const usageHintText = await page.locator('[data-section="usage"] .rooms-settings-hint').innerText();
    assert.match(usageHintText, new RegExp(`Today · ${uiTotalSecs} s · 2 completed runs`));
  }

  // Verify vault day, scope note, honest footnote, and ZERO prices anywhere in Usage.
  const fullUsageText = await usagePane.innerText();
  assert.match(fullUsageText, /Today ·/);
  assert.match(fullUsageText, /Vault time/);
  assert.match(fullUsageText, /Every agent in this vault, counted in the vault’s time zone/);
  assert.match(fullUsageText, /Subscription costs aren’t reported\./);

  const withoutDisclaimer = fullUsageText.replace(/Subscription costs aren’t reported\./g, "");
  assert.doesNotMatch(
    withoutDisclaimer,
    /[$€£¥]|\b(?:USD|EUR|GBP|price|pricing|cost|costs|charge|charges|billing|budget)\b/i,
    "Usage view must never display prices or inferred charges",
  );

  return `2 completed runs reconciled (${uiTotalSecs}s = ${summedRowSecs}s, ${uiTotalTokens} tokens = ${summedRowTokens}), 1 live separate, no prices`;
}

const JOBS = [
  { id: "08", title: "Ask twice and stop", fn: job08 },
  { id: "13", title: "Model, effort & future defaults", fn: job13 },
  { id: "14", title: "Day -> Night -> Notifications paused", fn: job14 },
  { id: "15", title: "Team -> Settings -> Usage reconciliation", fn: job15 },
];

const summary = [];
const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch({ headless: true });

try {
  for (const job of JOBS) {
    if (process.env.ROOMS_JOB && process.env.ROOMS_JOB !== job.id) continue;
    for (const vp of VIEWPORTS) {
      const fx = await fixture();
      const rec = createRecorder();
      let ctx;
      try {
        const conn = await fx.connect(browser, {
          width: vp.width,
          height: vp.height,
          ...(vp.hasTouch ? { hasTouch: true } : {}),
          ...(vp.isMobile ? { isMobile: true } : {}),
          rooms: "all",
        });
        ctx = conn.ctx;
        const { page, errors } = conn;

        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
        await page.waitForFunction(
          () => {
            const flags = (document.documentElement.dataset.rooms ?? "").split(" ");
            return flags.includes("team") && flags.includes("account") && flags.includes("shell");
          },
          null,
          { timeout: STEP_TIMEOUT_MS },
        );

        const detail = await job.fn({ fx, page, viewport: vp.name, rec });
        assert.deepEqual(errors, [], `unexpected page errors: ${errors.map(sanitize).join("; ")}`);

        summary.push({
          job: job.id,
          title: job.title,
          viewport: `${vp.name} (${vp.width}x${vp.height})`,
          status: "PASS",
          actions: rec.count(),
          route: rec.route(),
          detail,
        });
        console.log(`  ✔ Job ${job.id} [${vp.name}] (${rec.count()} actions): ${rec.route()}`);
        console.log(`      ${detail}`);
      } catch (err) {
        const msg = sanitize(err instanceof Error ? err.message : String(err));
        summary.push({
          job: job.id,
          title: job.title,
          viewport: `${vp.name} (${vp.width}x${vp.height})`,
          status: "FAIL",
          actions: rec.count(),
          route: rec.route(),
          detail: msg,
        });
        console.error(`  ✖ Job ${job.id} [${vp.name}] (${rec.count()} actions): ${msg}`);
        if (rec.count()) console.error(`      route so far: ${rec.route()}`);
      } finally {
        await ctx?.close();
        await fx.close();
      }
    }
  }
} finally {
  await browser.close();
  clearTimeout(deadline);
}

console.log("\nSummary:");
for (const row of summary) {
  console.log(`  ${row.status} | Job ${row.job} | ${row.viewport} | ${row.actions} actions | ${row.route}`);
}

const failed = summary.filter((r) => r.status !== "PASS").length;
console.log(failed ? `\n${failed} of ${summary.length} journeys failed.` : `\nAll ${summary.length} journeys passed.`);
process.exit(failed ? 1 : 0);
