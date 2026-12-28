import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chatComposerEnterAction,
  ChatDrafts,
  mergeFailedChatDraft,
  shouldOpenCreatedThread,
  otherWaitingChats,
  phoneBotAlert,
  shouldShowComposerChips,
} from "../web/lib/chat.ts";

const baseBot = {
  state: "idle" as const,
  needs_review: false,
  open_asks: 0,
  last_error: undefined as string | undefined,
  paused: false,
};

describe("approval in another conversation (#11)", () => {
  const wait = { thread_id: "wait", state: "waiting" } as const;
  const bot = { id: "alpha", archived: false, paused: false, needs_review: false, active_threads: [wait] };
  const chat = { id: "wait", bot_id: "alpha", archived: false, state: "waiting" } as const;
  it("agrees on the exact visible targets even when another run is working", () => {
    assert.deepEqual(otherWaitingChats({ ...bot, active_threads: [wait, { thread_id: "work", state: "working" }] },
      [chat], "work"), ["wait"]);
    const both = { ...bot, active_threads: [wait, { ...wait, thread_id: "second" }] };
    assert.deepEqual(otherWaitingChats(both, [chat, { ...chat, id: "second" }], "work"), ["wait", "second"]);
    assert.deepEqual(otherWaitingChats(both, [chat], "work"), []);
  });
  it("does not link through a stale snapshot, a review or a different agent", () => {
    assert.deepEqual(otherWaitingChats(bot, [chat], "wait"), []);
    assert.deepEqual(otherWaitingChats(bot, [{ ...chat, state: "idle" }], "work"), []);
    assert.deepEqual(otherWaitingChats(bot, [{ ...chat, bot_id: "other" }], "work"), []);
    assert.deepEqual(otherWaitingChats(bot, [{ ...chat, archived: true }], "work"), []);
    assert.deepEqual(otherWaitingChats({ ...bot, needs_review: true }, [chat], "work"), []);
    assert.deepEqual(otherWaitingChats({ ...bot, paused: true }, [chat], "work"), []);
  });
});

describe("phoneBotAlert (LAYOUT.md C15.3)", () => {
  it("hides the alert row for quiet, working, or replied agents with no alert condition", () => {
    assert.deepEqual(
      phoneBotAlert({ bot: baseBot, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: false, tone: "" },
    );
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, state: "working" }, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: false, tone: "" },
    );
  });

  it("hides the alert row when the only open request is in the conversation on screen", () => {
    assert.deepEqual(
      phoneBotAlert({
        bot: { ...baseBot, open_asks: 1 },
        showThreads: false,
        threadId: "t1",
        convHasAsk: true,
        threads: [{ id: "t1", ask: { message_id: "m1", question: "Ship?", answers: ["Yes"] } }],
      }),
      { show: false, tone: "" },
    );
  });

  it("shows the alert row when a request waits in another conversation", () => {
    const onDifferentThread = phoneBotAlert({
      bot: { ...baseBot, open_asks: 1 },
      showThreads: false,
      threadId: "t2",
      convHasAsk: false,
      threads: [
        { id: "t1", ask: { message_id: "m1", question: "Ship?", answers: ["Yes"] } },
        { id: "t2" },
      ],
    });
    assert.equal(onDifferentThread.show, true);
    assert.equal(onDifferentThread.tone, "attention");

    const onList = phoneBotAlert({
      bot: { ...baseBot, open_asks: 1 },
      showThreads: true,
      threadId: "t1",
      convHasAsk: true,
      threads: [{ id: "t1", ask: { message_id: "m1", question: "Ship?", answers: ["Yes"] } }],
    });
    assert.equal(onList.show, true);
    assert.equal(onList.tone, "attention");

    const secondAskElsewhere = phoneBotAlert({
      bot: { ...baseBot, open_asks: 2 },
      showThreads: false,
      threadId: "t1",
      convHasAsk: true,
      threads: [
        { id: "t1", ask: { message_id: "m1", question: "Ship?", answers: ["Yes"] } },
        { id: "t2", ask: { message_id: "m2", question: "Also?", answers: ["No"] } },
      ],
    });
    assert.equal(secondAskElsewhere.show, true);
    assert.equal(secondAskElsewhere.tone, "attention");
    assert.equal(secondAskElsewhere.text, "Another conversation is waiting for your answer");
  });

  it("shows the alert row for errors, pause, review, and T3 waiting approval", () => {
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, last_error: "timed out" }, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: true, tone: "error" },
    );
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, last_error: "timed out", open_asks: 1 }, showThreads: false, threadId: "t1", convHasAsk: true, threads: [] }),
      { show: true, tone: "error", text: "Last run failed" },
    );
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, paused: true }, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: true, tone: "" },
    );
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, state: "paused" }, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: true, tone: "" },
    );
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, needs_review: true }, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: true, tone: "attention" },
    );
    assert.deepEqual(
      phoneBotAlert({ bot: { ...baseBot, state: "waiting" }, showThreads: false, threadId: "t1", convHasAsk: false, threads: [] }),
      { show: true, tone: "attention" },
    );
  });
});

describe("shouldShowComposerChips (LAYOUT.md C15.3)", () => {
  it("hides chips at rest in phone form when empty, unfocused, and without a selection", () => {
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: true,
        hasPage: true,
        pageAttached: true,
        hasSelection: false,
        selectionAttached: false,
        inputFocused: false,
        hasText: false,
      }),
      { showBar: false, showPageChip: false, showAddPageChip: false, showSelectionChip: false },
    );
  });

  it("shows attached page chip in phone form when focused or holding text", () => {
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: true,
        hasPage: true,
        pageAttached: true,
        hasSelection: false,
        selectionAttached: false,
        inputFocused: true,
        hasText: false,
      }),
      { showBar: true, showPageChip: true, showAddPageChip: false, showSelectionChip: false },
    );
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: true,
        hasPage: true,
        pageAttached: true,
        hasSelection: false,
        selectionAttached: false,
        inputFocused: false,
        hasText: true,
      }),
      { showBar: true, showPageChip: true, showAddPageChip: false, showSelectionChip: false },
    );
  });

  it("always shows chips in phone form whenever a selection is attached", () => {
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: true,
        hasPage: true,
        pageAttached: true,
        hasSelection: true,
        selectionAttached: true,
        inputFocused: false,
        hasText: false,
      }),
      { showBar: true, showPageChip: true, showAddPageChip: false, showSelectionChip: true },
    );
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: true,
        hasPage: true,
        pageAttached: false,
        hasSelection: true,
        selectionAttached: true,
        inputFocused: false,
        hasText: false,
      }),
      { showBar: true, showPageChip: false, showAddPageChip: false, showSelectionChip: true },
    );
  });

  it("never draws a '+ page' chip in phone form, while preserving non-phone behavior", () => {
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: true,
        hasPage: true,
        pageAttached: false,
        hasSelection: false,
        selectionAttached: false,
        inputFocused: true,
        hasText: true,
      }),
      { showBar: false, showPageChip: false, showAddPageChip: false, showSelectionChip: false },
    );
    assert.deepEqual(
      shouldShowComposerChips({
        phoneForm: false,
        hasPage: true,
        pageAttached: false,
        hasSelection: false,
        selectionAttached: false,
        inputFocused: false,
        hasText: false,
      }),
      { showBar: true, showPageChip: false, showAddPageChip: true, showSelectionChip: false },
    );
  });
});

describe("chatComposerEnterAction (LAYOUT.md C15.3)", () => {
  const baseKey = {
    key: "Enter",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    isComposing: false,
    keyCode: 13,
    mentionsOpen: false,
  };

  it("inserts a newline on Enter when there is no fine pointer, and sends on Cmd/Ctrl+Enter", () => {
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: false }), "newline");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: false, shiftKey: true }), "newline");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: false, metaKey: true }), "send");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: false, ctrlKey: true }), "send");
  });

  it("sends on Enter and inserts a newline on Shift+Enter when a fine pointer is present", () => {
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true }), "send");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, shiftKey: true }), "newline");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, metaKey: true }), "send");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, ctrlKey: true }), "send");
  });

  it("picks from an open @ mention listbox regardless of pointer type", () => {
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: false, mentionsOpen: true }), "pick-mention");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, mentionsOpen: true }), "pick-mention");
  });

  it("never sends or picks during IME composition", () => {
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, isComposing: true }), "newline");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, keyCode: 229 }), "newline");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: false, metaKey: true, isComposing: true }), "newline");
    assert.equal(chatComposerEnterAction({ ...baseKey, hasFinePointer: true, mentionsOpen: true, isComposing: true }), "newline");
  });
});

describe("conversation drafts (LAYOUT.md C15.3)", () => {
  const bot = "agent";
  const temporary = "draft:first";
  const second = "draft:second";
  const created = "sent-first";
  const existing = "existing";
  const draft = (text: string, start = text.length, end = start) =>
    ({ text, selectionStart: start, selectionEnd: end });
  const file = (id: string) => ({ id, name: id + ".txt", mime: "text/plain" });

  it("#11 keeps an attachment-only draft through blur and a different chat's upload", () => {
    const drafts = new ChatDrafts();
    const [finish] = drafts.reserveUploads(bot, temporary, 1);
    drafts.save(bot, temporary, draft(""));
    assert.deepEqual(drafts.localThreads(bot), [temporary]);
    const [other] = drafts.reserveUploads(bot, existing, 1);
    other!(file("other"));
    finish!(file("weekly"));
    drafts.save(bot, temporary, draft(""));
    assert.deepEqual(drafts.files(bot, temporary).map(f => f.file), [file("weekly")]);
    assert.deepEqual(drafts.files(bot, existing).map(f => f.file), [file("other")]);
    assert.deepEqual(drafts.files("another agent", temporary), []);
    drafts.removeFile(bot, temporary, "weekly");
    assert.deepEqual(drafts.localThreads(bot), []);
    assert.ok(!drafts.has(bot, temporary));
  });

  it("#11 routes delayed and reordered uploads to the adopted draft even if the saved chat is open", () => {
    const drafts = new ChatDrafts();
    const [a, b] = drafts.reserveUploads(bot, temporary, 2);
    const [c] = drafts.reserveUploads(bot, created, 1);
    drafts.save(bot, created, draft("already open"));
    drafts.move(bot, temporary, created);
    b!(file("second"));
    c!(file("third"));
    a!(file("first"));
    assert.deepEqual(drafts.files(bot, created).map(f => f.file?.id), ["first", "second", "third"]);
    assert.deepEqual(drafts.read(bot, created), draft("already open"));
    assert.deepEqual(drafts.files(bot, temporary), []);
    drafts.clearFiles(bot, created);
    assert.deepEqual(drafts.files(bot, created), []);
    assert.deepEqual(drafts.read(bot, created), draft("already open"));
  });

  it("#11 counts queued files toward the six-file limit and frees failed reservations", () => {
    const drafts = new ChatDrafts();
    const [first, second] = drafts.reserveUploads(bot, temporary, 2);
    const more = drafts.reserveUploads(bot, temporary, 7);
    assert.equal(more.length, 4);
    assert.deepEqual(drafts.reserveUploads(bot, temporary, 1), []);
    first!();
    second!();
    for (const complete of more) complete();
    assert.ok(!drafts.has(bot, temporary));
    first!(file("stale"));
    assert.deepEqual(drafts.files(bot, temporary), []);
  });

  it("#11 restores failed files in send order without truncating a new batch or adding blank text", () => {
    const drafts = new ChatDrafts();
    drafts.save(bot, existing, draft("typing", 1, 3));
    const picks = drafts.reserveUploads(bot, existing, 6);
    drafts.restore(bot, existing, "", 2, [file("later")]);
    drafts.restore(bot, existing, "first", 1, [file("first")]);
    picks.forEach((complete, i) => complete(file(String(i))));
    assert.deepEqual(drafts.files(bot, existing).map(item => item.file?.id),
      ["first", "later", "0", "1", "2", "3", "4", "5"]);
    assert.deepEqual(drafts.read(bot, existing), draft("first\n\ntyping", 8, 10));
    assert.deepEqual(drafts.reserveUploads(bot, existing, 1), []);
  });

  it("#11 restores a failed file-only first send to a selectable local draft", () => {
    const drafts = new ChatDrafts();
    drafts.restore(bot, temporary, "", 1, [file("receipt")]);
    assert.deepEqual(drafts.localThreads(bot), [temporary]);
    assert.deepEqual(drafts.read(bot, temporary), draft(""));
    drafts.move(bot, temporary, created);
    assert.deepEqual(drafts.files(bot, created).map(item => item.file?.id), ["receipt"]);
    assert.deepEqual(drafts.localThreads(bot), []);
  });

  it("reads only the selected conversation for any caller that opens an existing thread", () => {
    const drafts = new ChatDrafts();
    drafts.save(bot, temporary, draft("NEW", 1));
    drafts.save(bot, existing, draft("X"));
    drafts.save("another agent", existing, draft("Y"));
    assert.deepEqual(drafts.read(bot, existing), draft("X"));
    assert.deepEqual(drafts.read("another agent", existing), draft("Y"));
    assert.deepEqual(drafts.read(bot, null), draft(""));
    assert.deepEqual(drafts.read(bot, temporary), draft("NEW", 1));
    drafts.save(bot, existing, draft("X!"));
    drafts.move(bot, temporary, created);
    assert.deepEqual(drafts.read(bot, existing), draft("X!"));
    assert.deepEqual(drafts.read(bot, created), draft("NEW", 1));
    assert.deepEqual(drafts.localThreads(bot), []);
  });

  it("puts a failed first send back in its own local conversation while away", () => {
    const drafts = new ChatDrafts();
    drafts.save(bot, existing, draft("X"));
    drafts.save(bot, temporary, draft("next", 1, 3));
    drafts.restore(bot, temporary, " first ", 1);
    assert.deepEqual(drafts.localThreads(bot), [temporary]);
    assert.deepEqual(drafts.read(bot, temporary), draft(" first \n\nnext", 10, 12));
    assert.deepEqual(drafts.read(bot, existing), draft("X"));
  });

  it("keeps a draft already typed in the confirmed server thread before the POST returned", () => {
    const drafts = new ChatDrafts();
    drafts.save(bot, temporary, draft("NEW"));
    drafts.save(bot, created, draft("Already open", 3));
    drafts.move(bot, temporary, created);
    assert.deepEqual(drafts.read(bot, created), draft("NEW\n\nAlready open", 8));
  });

  for (const firstSucceeds of [true, false]) {
    for (const secondSucceeds of [true, false]) {
      for (const order of [[0, 1], [1, 0]]) {
        it(`keeps two new drafts apart in order ${order.join(", ")}, success ${firstSucceeds}/${secondSucceeds}`, () => {
          const drafts = new ChatDrafts();
          const locals = [temporary, second];
          const real = [created, "sent-second"];
          const succeeds = [firstSucceeds, secondSucceeds];
          drafts.save(bot, locals[0]!, draft("follow-up A"));
          drafts.save(bot, locals[1]!, draft("follow-up B"));
          for (const i of order) {
            if (succeeds[i]) drafts.move(bot, locals[i]!, real[i]!);
            else drafts.restore(bot, locals[i]!, `first ${i}`, i);
          }
          for (const [i, text] of ["follow-up A", "follow-up B"].entries()) {
            assert.deepEqual(drafts.read(bot, locals[i]!), draft(succeeds[i] ? "" : `first ${i}\n\n${text}`));
            assert.deepEqual(drafts.read(bot, real[i]!), draft(succeeds[i] ? text : ""));
          }
        });
      }
    }
  }

  it("restores both failed sends in their original order and keeps the selection on newer text", () => {
    for (const order of [[1, 2], [2, 1]]) {
      const drafts = new ChatDrafts();
      drafts.save(bot, existing, draft("typing", 1, 3));
      for (const i of order) drafts.restore(bot, existing, `send ${i}`, i);
      assert.deepEqual(drafts.read(bot, existing), draft("send 1\n\nsend 2\n\ntyping", 17, 19));
    }
  });

  it("moves a restored first send if a follow-up creates the same conversation", () => {
    const drafts = new ChatDrafts();
    drafts.save(bot, temporary, draft("still typing"));
    drafts.restore(bot, temporary, "first", 1);
    drafts.move(bot, temporary, created);
    drafts.restore(bot, created, "later", 3);
    assert.deepEqual(drafts.read(bot, created), draft("first\n\nlater\n\nstill typing"));
    assert.deepEqual(drafts.read(bot, temporary), draft(""));
  });

  it("adopts a server ID only for the selected draft and never switches away from another conversation", () => {
    assert.equal(shouldOpenCreatedThread(temporary, temporary), true);
    for (const shown of [existing, second, "sent-second", null]) {
      assert.equal(shouldOpenCreatedThread(temporary, shown), false, `selected ${shown}`);
    }
  });
});

describe("mergeFailedChatDraft (LAYOUT.md C15.3)", () => {
  it("puts a failed send alone into an empty or whitespace-only area with caret at the end", () => {
    assert.deepEqual(mergeFailedChatDraft("", "Send this"), {
      text: "Send this",
      selectionStart: 9,
      selectionEnd: 9,
    });
    assert.deepEqual(mergeFailedChatDraft("   \n ", "Send this", 2, 2), {
      text: "Send this",
      selectionStart: 9,
      selectionEnd: 9,
    });
  });

  it("puts a failed send in front of what was typed since with one empty line and keeps the caret in place", () => {
    const res = mergeFailedChatDraft("Second message", "First message", 6, 6);
    assert.equal(res.text, "First message\n\nSecond message");
    assert.equal(res.selectionStart, "First message\n\n".length + 6);
    assert.equal(res.selectionEnd, "First message\n\n".length + 6);
    assert.equal(res.text.slice(res.selectionStart), " message");
  });

  it("preserves a non-collapsed selection range inside what was typed since", () => {
    const res = mergeFailedChatDraft("Hello world", "Failed note", 6, 11);
    assert.equal(res.text, "Failed note\n\nHello world");
    assert.equal(res.text.slice(res.selectionStart, res.selectionEnd), "world");
  });

  it("handles caret at start, end, omitted, or out-of-range without throwing", () => {
    const atStart = mergeFailedChatDraft("Next", "Prev", 0, 0);
    assert.equal(atStart.text, "Prev\n\nNext");
    assert.equal(atStart.selectionStart, 6);
    assert.equal(atStart.selectionEnd, 6);

    const omitted = mergeFailedChatDraft("Next", "Prev");
    assert.equal(omitted.selectionStart, omitted.text.length);
    assert.equal(omitted.selectionEnd, omitted.text.length);

    const outOfRange = mergeFailedChatDraft("Next", "Prev", -5, 999);
    assert.equal(outOfRange.selectionStart, 6);
    assert.equal(outOfRange.selectionEnd, 10);
  });

  it("preserves both messages when two failed sends are merged sequentially", () => {
    const afterFirst = mergeFailedChatDraft("Still typing", "Second fail", 5, 5);
    const afterSecond = mergeFailedChatDraft(afterFirst.text, "First fail", afterFirst.selectionStart, afterFirst.selectionEnd);
    assert.equal(afterSecond.text, "First fail\n\nSecond fail\n\nStill typing");
    assert.equal(afterSecond.text.slice(afterSecond.selectionStart), " typing");
  });
});
