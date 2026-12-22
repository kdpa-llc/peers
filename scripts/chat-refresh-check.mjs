/** K2 and LAYOUT.md C4, C15.3: a page refresh preserves the conversation in view. */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { phoneOptions } from "./sheet-close-check.mjs";
import { waitForAsync } from "./wait-for-async.mjs";

const path = "Projects/Website Relaunch/K2 chat refresh check.md";
const nextPath = "Areas/Health/Weekly review.md";
const duoPane = "Duo open pane";
const forms = [
  ["phone sheet", phoneOptions, "/"],
  ["Duo cover sheet", { ...phoneOptions, viewport: { width: 382, height: 618 } }, "/?duo=closed-portrait&duoRail=none"],
  ["desktop companion", { viewport: { width: 1440, height: 900 }, serviceWorkers: "block" }, "/"],
  [duoPane, { viewport: { width: 669, height: 867 }, hasTouch: true, serviceWorkers: "block" }, "/?duo=open-vertical"],
];
const lastParagraph = "Paragraph 36 of the example page.";

async function openFixture(page, url) {
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url, options) {
        super(url, options);
        if (url === "/api/events") window.chatTestEvents = this;
      }
    };
  });
  await page.goto(url);
  await page.locator(".page-scroll").getByText(lastParagraph, { exact: true }).waitFor();
  await page.evaluate(async () => {
    const { store } = await import("/web/state.ts");
    window.chatTestStore = store;
  });
  await page.waitForFunction(() => window.chatTestStore.get().connection === "live");
}

async function reloadPage(page) {
  // The phone sheet makes the page inert. Invoke the actual menu actions without
  // a pointer so the menu can restore the composer's focus before the read lands.
  await page.locator('.page-head [aria-label="More"]').dispatchEvent("click");
  await page.locator(".menu").getByRole("menuitem", { name: "Reload", exact: true }).dispatchEvent("click");
}

async function checkClosedChat(page, file, expectedThread, observe) {
  const label = "K2 Duo open pane / closed chat / file.changed";
  const pane = page.locator(".bot-pane");
  const input = pane.locator(".composer textarea");
  const draft = "Keep this draft while the pane is closed";
  await page.evaluate(() => window.chatTestStore.set({ pinned: false }));
  await input.fill(draft);
  await pane.getByRole("button", { name: "Close chat", exact: true }).click();
  await pane.waitFor({ state: "hidden" });
  const snapshot = () => page.evaluate(() => {
    const { botId, threadId, pinned, botCollapsed } = window.chatTestStore.get();
    return { botId, threadId, pinned, botCollapsed };
  });
  const before = await snapshot();
  assert(before.botCollapsed && !before.pinned && before.threadId === expectedThread,
    label + ": expected the selected pane to be closed and unpinned");
  appendFileSync(file, "\nA page write while the pane is closed.\n");
  await page.locator(".page-scroll").getByText("A page write while the pane is closed.", { exact: true }).waitFor();
  assert.deepEqual(await snapshot(), before, label + ": refresh changed the closed chat");
  assert(await pane.isHidden(), label + ": refresh opened the chat");
  await page.evaluate(async () => { const { showChat } = await import("/web/state.ts"); showChat(); });
  await input.waitFor();
  assert.equal(await input.inputValue(), draft, label + ": draft missing after reopening");
  observe?.(label, "chat stayed closed and kept its conversation and draft");
}

async function checkOwnerChanges(context, baseUrl, vault, body, watchPage, observe) {
  for (const scenario of ["former owner", "another agent", "pinned former owner"]) {
    const label = `K2 owner change / ${scenario}`;
    const folder = relative(vault, mkdtempSync(join(vault, dirname(path), `K2 ${scenario} `)));
    const sample = join(folder, "Owner page.md");
    const file = join(vault, sample);
    writeFileSync(file, body);
    const page = await context.newPage();
    watchPage?.(page);
    try {
      await openFixture(page, `${baseUrl}/#/p/${encodeURI(sample)}`);
      const { botId, former, thread, hash } = await page.evaluate(async (scenario) => {
        const { newConversation, selectBot, showChat, store } = await import("/web/state.ts");
        window.chatTestEvents.close();
        const s = store.get();
        const former = s.page.owner;
        const botId = scenario === "another agent" ? s.bots.find((bot) => bot.kind === "vault").id : former;
        selectBot(botId, { pin: scenario === "pinned former owner" });
        const thread = newConversation();
        showChat();
        return { botId, former, thread, hash: s.page.hash };
      }, scenario);
      const input = page.locator(".bot-pane .composer textarea");
      const draft = `Draft for the ${scenario}`;
      await input.fill(draft);
      await input.evaluate((el) => {
        el.focus();
        el.setSelectionRange(4, 4);
        document.querySelector(".page-scroll").scrollTop = 120;
      });
      const added = await context.request.post(`${baseUrl}/api/bots`, {
        headers: { "X-Peers": "1" }, data: { path: folder },
      });
      assert(added.ok(), `${label}: could not give the folder its own agent (HTTP ${added.status()})`);
      const { id: newOwner } = await added.json();
      assert(newOwner && newOwner !== former, label + ": expected a new folder agent");
      await page.evaluate(async () => {
        const { loadState, store } = await import("/web/state.ts");
        await loadState();
        window.chatNotesBeforeReload = store.get().notes;
      });
      const before = await page.evaluate(() => window.chatTestStore.get().page.owner);
      assert.equal(before, former, label + ": page owner changed before Reload");
      await reloadPage(page);
      // Both the fast path and a full page read set notes, so either result can be checked.
      await page.waitForFunction(() => window.chatTestStore.get().notes !== window.chatNotesBeforeReload);
      const after = await input.evaluate(async (el, { botId, thread }) => {
        const { chatDrafts, store } = await import("/web/state.ts");
        const s = store.get();
        return {
          owner: s.page.owner, hash: s.page.hash, botId: s.botId, thread: s.threadId, pinned: s.pinned,
          draft: el.value, formerDraft: chatDrafts.read(botId, thread).text,
          focused: document.activeElement === el, caret: el.selectionStart,
          scroll: document.querySelector(".page-scroll").scrollTop,
        };
      }, { botId, thread });
      assert.equal(after.owner, newOwner, label + ": Reload kept the former page owner with identical text");
      assert.equal(after.botId, scenario === "former owner" ? newOwner : botId, label + ": chat selected the wrong agent");
      assert.equal(after.hash, hash, label + ": the page text changed");
      assert.equal(after.pinned, scenario === "pinned former owner", label + ": chat pin changed");
      assert.equal(after.scroll, 120, label + ": lost scroll position");
      assert.equal(after.formerDraft, draft, label + ": lost the former agent's saved draft");
      if (scenario === "former owner") {
        assert.equal(after.draft, "", label + ": former owner's draft appeared in the new chat");
      } else {
        assert(after.thread === thread && after.draft === draft && after.focused && after.caret === 4,
          label + ": kept chat lost its conversation, draft, focus or caret");
      }
      observe?.(label, "new page owner read with the same text, chat and draft stayed with the expected agent");
    } finally {
      await page.close();
      rmSync(join(vault, folder), { recursive: true, force: true });
    }
  }
}

export async function checkChatStays(browser, baseUrl, { storageState, vault, watchPage, observe }) {
  const file = join(vault, path);
  const heading = "K2 chat refresh check";
  const body = `# ${heading}\n\n[[${nextPath}|Open weekly review]]\n\n`
    + Array.from({ length: 36 }, (_, i) => `Paragraph ${i + 1} of the example page.\n\n`).join("");
  try {
    for (const [form, options, query] of forms) {
      writeFileSync(file, body);
      const context = await browser.newContext({ ...options, storageState });
      try {
        const page = await context.newPage();
        watchPage?.(page);
        await openFixture(page, baseUrl + query + "#/p/" + encodeURI(path));
        const { storeReady, other } = await page.evaluate((path) => {
          const s = window.chatTestStore.get();
          return { storeReady: s.page?.path === path && !s.pinned, other: s.bots.find((bot) => bot.kind === "vault" && bot.id !== s.page?.owner) };
        }, path);
        assert(storeReady && other, `K2 ${form}: expected another agent and an unpinned page`);

        const pinnedPane = form === duoPane;
        const ask = `A conversation for the K2 ${form} check`;
        const seeded = await context.request.post(`${baseUrl}/api/bots/${other.id}/messages`, {
          headers: { "X-Peers": "1" }, data: { text: ask },
        });
        assert(seeded.ok(), `K2 ${form}: could not seed a conversation`);
        const { thread_id: thread } = await seeded.json();
        await page.evaluate(async ({ bot, thread, pinnedPane }) => {
          const { openThread, showChat, store } = await import("/web/state.ts");
          openThread(bot, thread);
          store.set({ pinned: pinnedPane });
          showChat();
        }, { bot: other.id, thread, pinnedPane });
        const pane = page.locator(".bot-pane");
        const input = pane.locator(".composer textarea");
        const originalMessage = pane.getByRole("log").getByText(ask, { exact: true });
        await originalMessage.waitFor();
        await page.waitForFunction(() => [".bot-pane", ".chat-scrim"].every((selector) =>
          document.querySelector(selector)?.getAnimations().every((a) => a.playState !== "running")));
        if (options.isMobile) assert.equal(await pane.getAttribute("aria-modal"), "true", `K2 ${form}: chat is a sheet`);
        if (pinnedPane) {
          assert.equal(await page.locator("#app").getAttribute("data-duo-mode"), "open-vertical", "Expected the open Duo form");
          assert.equal(await pane.getAttribute("aria-modal"), null, "Expected a Duo chat pane");
        }
        const snapshot = () => input.evaluate((el) => {
          const { botId, threadId, screen, pinned, botCollapsed, expanded } = window.chatTestStore.get();
          return {
            botId, threadId, screen, pinned, botCollapsed, expanded,
            agentLabel: el.placeholder, draft: el.value, focused: document.activeElement === el,
            caret: [el.selectionStart, el.selectionEnd],
            scroll: document.querySelector(".page-scroll").scrollTop,
          };
        });

        for (const trigger of pinnedPane ? ["file.changed"] : ["file.changed", "resume", "Reload"]) {
          const label = `K2 ${form} / ${trigger}`;
          const draft = `Please keep this draft through ${trigger}`;
          await input.fill(draft);
          await input.evaluate((el) => {
            el.focus();
            el.setSelectionRange(8, 8);
            document.querySelector(".page-scroll").scrollTop = 120;
          });
          const before = await snapshot();
          assert(before.focused && before.threadId === thread && before.pinned === pinnedPane && before.scroll > 0,
            `${label}: expected a focused draft over a scrolled page, with the chosen pin state`);
          const marker = `Page write for ${label}`;
          appendFileSync(file, `\n${marker}\n`);
          if (trigger === "resume") {
            await page.evaluate(() => {
              Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
              document.dispatchEvent(new Event("visibilitychange"));
              Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
              document.dispatchEvent(new Event("visibilitychange"));
            });
          } else if (trigger === "Reload") {
            await reloadPage(page);
          }
          await page.locator(".page-scroll").getByText(marker, { exact: true }).waitFor({ state: "attached" });
          assert.deepEqual(await snapshot(), before, `${label}: chat or page position changed`);
          assert(await originalMessage.isVisible(), `${label}: the conversation disappeared`);
          if (trigger === "file.changed") {
            assert(await page.locator(".page-scroll .changed-note").count(), `${label}: missing change marks`);
            // The later actions must each produce their own refresh, without help from live events.
            if (!pinnedPane) await page.evaluate(() => window.chatTestEvents.close());
          }
          const [response] = await Promise.all([
            page.waitForResponse((res) => res.request().method() === "POST"
              && /\/api\/bots\/[^/]+\/messages$/.test(new URL(res.url()).pathname)),
            options.isMobile ? pane.getByRole("button", { name: "Send", exact: true }).click() : input.press("Control+Enter"),
          ]);
          assert(response.ok(), `${label}: send failed`);
          assert.equal((await response.json()).thread_id, thread, `${label}: send went to another thread`);
          await waitForAsync(page, async ({ thread, draft, bot }) => {
            const read = await fetch(`/api/threads/${thread}`);
            if (!read.ok) throw new Error("Cannot read the conversation from the server");
            const result = await read.json();
            if (result.thread.bot_id !== bot) throw new Error("Send went to another agent");
            return result.messages.some((m) => m.role === "owner" && m.text === draft);
          }, { thread, draft, bot: other.id }, `${label}: sent message on the server`);
          observe?.(label, "agent, conversation, draft, focus, caret and scroll kept, send verified on server");
        }

        if (pinnedPane) await checkClosedChat(page, file, thread, observe);
        if (options.isMobile) {
          await pane.getByRole("button", { name: "Close chat", exact: true }).click();
          await page.locator('.bot-pane[aria-modal="true"]').waitFor({ state: "hidden" });
        }
        await page.locator(".page-scroll").getByText("Open weekly review", { exact: true }).click();
        await page.waitForFunction(({ path, previous }) => {
          const s = window.chatTestStore.get();
          return s.page?.path === path && s.page.owner !== previous && s.botId === s.page.owner;
        }, { path: nextPath, previous: other.id });
        observe?.(`K2 ${form} / page link`, "chat followed the new page owner");
        if (form === "desktop companion") await checkOwnerChanges(context, baseUrl, vault, body, watchPage, observe);
      } finally {
        await context.close();
      }
    }
  } finally {
    rmSync(file, { force: true });
  }
}
