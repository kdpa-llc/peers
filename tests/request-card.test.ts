import { test } from "node:test";
import assert from "node:assert/strict";
import { sidebarFormFor } from "../web/lib/agents.ts";
import type { DuoMode } from "../web/lib/duo.ts";
import { requestCardPosition, sidebarRequestFor } from "../web/lib/request-card.ts";
import type { BotStatus, TodayAsk } from "../web/types.ts";

const agent: Pick<BotStatus, "id" | "archived"> = { id: "site", archived: false };
const question: TodayAsk = {
  bot_id: agent.id, bot: "Website", thread_id: "first", message_id: "question-1",
  question: "Move QA?", answers: ["Move", "Keep"], at: "2026-12-03T00:00:00Z",
};
const next = { ...question, thread_id: "second", message_id: "question-2", question: "Send copy?" };
const other = { ...question, bot_id: "other" };

test("LAYOUT §19.7: a card moves inside the area at full size or closes", () => {
  const area = { minX: 8, minY: 20, maxX: 456, maxY: 592 };
  const card = { width: 320, height: 280 };
  assert.deepEqual(requestCardPosition({ left: 72, top: 250 }, area, card), { left: 72, top: 250 });
  assert.deepEqual(requestCardPosition({ left: 328, top: 500 }, area, card), { left: 136, top: 312 });
  assert.deepEqual(requestCardPosition({ left: 2, top: 10 }, area, card), { left: 8, top: 20 });
  assert.equal(requestCardPosition({ left: 72, top: 500 }, { ...area, maxY: 299 }, card), null);
  assert.equal(requestCardPosition({ left: 72, top: 250 }, { ...area, maxX: 327 }, card), null);
  assert.equal(requestCardPosition(null, area, card), null);
});

test("LAYOUT §19.7: a card fits an area exactly as wide as the card", () => {
  const area = { minX: 8, minY: 20, maxX: 328, maxY: 592 };
  assert.deepEqual(requestCardPosition({ left: 72, top: 250 }, area, { width: 320, height: 280 }),
    { left: 8, top: 250 });
});

test("LAYOUT §19.7: a card fits an area exactly as tall as the card", () => {
  const area = { minX: 8, minY: 20, maxX: 456, maxY: 300 };
  assert.deepEqual(requestCardPosition({ left: 72, top: 250 }, area, { width: 320, height: 280 }),
    { left: 72, top: 20 });
});

test("LAYOUT §19.7: only a sidebar agent with an addressable choice opens a request card", () => {
  const places: [string, DuoMode, boolean, boolean, boolean][] = [
    ["ordinary narrow", "none", true, true, false],
    ["ordinary pinned", "none", true, false, false],
    ["ordinary peek", "none", true, true, true],
    ["open upright rail", "open-vertical", false, true, false],
    ["open upright peek", "open-vertical", false, true, true],
    ["open sideways rail", "open-horizontal", false, true, false],
    ["open sideways peek", "open-horizontal", false, true, true],
    ["open sideways column", "open-horizontal", false, true, false],
    ["book rail", "folded-book", false, true, false],
    ["book peek", "folded-book", false, true, true],
    ["phone Team", "none", false, true, true],
    ["upright cover", "closed-portrait", false, true, true],
    ["sideways cover", "closed-landscape", false, true, true],
    ["laptop deck", "folded-l", false, true, true],
  ];
  const states: [string, Partial<BotStatus>, TodayAsk[], TodayAsk?][] = [
    ["asks", { open_asks: 1 }, [other, question], question],
    ["asks twice", { open_asks: 2 }, [other, question, next], question],
    ["question without choices", { open_asks: 1 }, [{ ...question, answers: [] }]],
    ["question without message ID", { open_asks: 1 }, [{ ...question, message_id: "" }]],
    ["waits for approval", { state: "waiting" }, [other]],
    ["failed", { last_error: "Failed" }, [other]],
    ["replied", { unread: 1 }, [other]],
    ["works", { state: "working" }, [other]],
    ["quiet", { state: "idle" }, [other]],
    ["archived", { archived: true }, [question]],
  ];
  for (const [place, mode, ordinary, floating, treeOpen] of places) {
    const form = sidebarFormFor({
      ordinary, floating, treeOpen, companionBlocksPin: false,
      duo: { mode, view: place.endsWith("column") ? "tasks" : "today", chatClosed: true, columnHidden: false },
    });
    const hasCard = !["phone Team", "upright cover", "sideways cover", "laptop deck"].includes(place);
    for (const [state, status, asks, expected] of states) {
      assert.equal(sidebarRequestFor(form, { ...agent, ...status }, { needs_you: { asks } }),
        hasCard ? expected : undefined, `${place}: ${state}`);
    }
  }
});
