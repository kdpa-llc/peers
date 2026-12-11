/**
 * Pure unit tests for the phone New sheet (LAYOUT.md C14.4):
 * draft preservation on failed sends.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileSendToOrder } from "../web/lib/agents.ts";
import {
  applyNewSheetPutBack,
  newSheetUnsentLabel,
  newTabButtonLabel,
  resolveNewSheetSendFailure,
} from "../web/lib/newsheet.ts";
import type { BotStatus } from "../web/types.ts";

test("resolveNewSheetSendFailure keeps held text (open or closed) and queues Put it back (C14.4)", () => {
  const rows = [
    {
      name: "empty sheet reopens with failed text and agent",
      held: "",
      failed: { text: "A", botId: "health" },
      pending: [],
      expected: { kind: "reopen", text: "A", botId: "health", offerPutBack: false, pendingFailed: [] },
    },
    {
      name: "sheet holding draft B (open or closed) keeps B and queues A",
      held: "B",
      failed: { text: "A", botId: "health" },
      pending: [],
      expected: { kind: "offer-put-back", pendingFailed: [{ text: "A", botId: "health" }] },
    },
    {
      name: "whitespace-only draft (spaces) counts as holding no text and reopens with failed text and agent",
      held: "   ",
      failed: { text: "  A with spaces  \n", botId: "health" },
      pending: [],
      expected: { kind: "reopen", text: "  A with spaces  \n", botId: "health", offerPutBack: false, pendingFailed: [] },
    },
    {
      name: "spaces and line breaks only counts as holding no text",
      held: " \n\t \n  ",
      failed: { text: "  A kept  ", botId: "health" },
      pending: [{ text: "Earlier", botId: "vault" }],
      expected: {
        kind: "reopen",
        text: "  A kept  ",
        botId: "health",
        offerPutBack: true,
        pendingFailed: [{ text: "Earlier", botId: "vault" }],
      },
    },
    {
      name: "second failure while first Put it back is waiting queues both in order",
      held: "C",
      failed: { text: "B", botId: "career" },
      pending: [{ text: "A", botId: "health" }],
      expected: {
        kind: "offer-put-back",
        pendingFailed: [
          { text: "A", botId: "health" },
          { text: "B", botId: "career" },
        ],
      },
    },
    {
      name: "empty sheet with earlier queued failure reopens with B and keeps Put it back for A",
      held: "",
      failed: { text: "B", botId: "career" },
      pending: [{ text: "A", botId: "health" }],
      expected: {
        kind: "reopen",
        text: "B",
        botId: "career",
        offerPutBack: true,
        pendingFailed: [{ text: "A", botId: "health" }],
      },
    },
  ];

  for (const row of rows) {
    assert.deepEqual(
      resolveNewSheetSendFailure(row.held, row.failed, row.pending),
      row.expected,
      row.name,
    );
  }
});

test("applyNewSheetPutBack appends after an empty line, keeps agent when non-empty, and preserves outer whitespace (C14.4)", () => {
  const rows = [
    {
      name: "empty sheet restores failed text verbatim and chooses failed agent",
      currentText: "",
      currentBotId: "career",
      items: [{ text: "  A with spaces\n", botId: "health" }],
      expected: { text: "  A with spaces\n", botId: "health", botChanged: true },
    },
    {
      name: "spaces-and-newlines-only sheet acts as empty on Put it back and chooses failed agent",
      currentText: "   \n  \n",
      currentBotId: "career",
      items: [{ text: "  A with spaces  \n", botId: "health" }],
      expected: { text: "  A with spaces  \n", botId: "health", botChanged: true },
    },
    {
      name: "spaces-only sheet with two queued items restores both in order and chooses first failed agent",
      currentText: "   ",
      currentBotId: "vault",
      items: [
        { text: "  A first ", botId: "health" },
        { text: " B second  ", botId: "career" },
      ],
      expected: { text: "  A first \n\n B second  ", botId: "health", botChanged: true },
    },
    {
      name: "non-empty sheet appends failed text after empty line and keeps current agent",
      currentText: "D typed meanwhile",
      currentBotId: "career",
      items: [{ text: "  A with spaces \n ", botId: "health" }],
      expected: { text: "D typed meanwhile\n\n  A with spaces \n ", botId: "career", botChanged: false },
    },
    {
      name: "existing outer whitespace is also preserved verbatim",
      currentText: "\n  D kept  ",
      currentBotId: "career",
      items: [{ text: "  A kept  \n", botId: "health" }],
      expected: { text: "\n  D kept  \n\n  A kept  \n", botId: "career", botChanged: false },
    },
    {
      name: "two queued failures append in order under existing draft without losing a character",
      currentText: "C in sheet",
      currentBotId: "finances",
      items: [
        { text: "  First A ", botId: "health" },
        { text: "\nSecond B\n", botId: "career" },
      ],
      expected: { text: "C in sheet\n\n  First A \n\n\nSecond B\n", botId: "finances", botChanged: false },
    },
    {
      name: "two queued failures onto an empty sheet choose first failed agent and append second",
      currentText: "",
      currentBotId: "vault",
      items: [
        { text: "First A", botId: "health" },
        { text: "Second B", botId: "career" },
      ],
      expected: { text: "First A\n\nSecond B", botId: "health", botChanged: true },
    },
    {
      name: "empty items list is a no-op",
      currentText: "D",
      currentBotId: "career",
      items: [],
      expected: { text: "D", botId: "career", botChanged: false },
    },
    {
      name: "three queued failures append in order under existing draft, preserving outer spaces",
      currentText: "Base",
      currentBotId: "vault",
      items: [
        { text: "  First ", botId: "health" },
        { text: "\tSecond\t", botId: "career" },
        { text: "Third  \n", botId: "finances" },
      ],
      expected: {
        text: "Base\n\n  First \n\n\tSecond\t\n\nThird  \n",
        botId: "vault",
        botChanged: false,
      },
    },
  ];

  for (const row of rows) {
    assert.deepEqual(
      applyNewSheetPutBack(row.currentText, row.currentBotId, row.items),
      row.expected,
      row.name,
    );
  }
});

test("newSheetUnsentLabel and newTabButtonLabel format singular, plural, and empty counts (C14.4)", () => {
  assert.equal(newSheetUnsentLabel(0), "");
  assert.equal(newSheetUnsentLabel(1), "1 message was not sent");
  assert.equal(newSheetUnsentLabel(2), "2 messages were not sent");
  assert.equal(newSheetUnsentLabel(3), "3 messages were not sent");

  assert.equal(newTabButtonLabel(0), "New");
  assert.equal(newTabButtonLabel(1), "New, 1 not sent");
  assert.equal(newTabButtonLabel(2), "New, 2 not sent");
  assert.equal(newTabButtonLabel(3), "New, 3 not sent");
});

test("Cell 13: queued unsent count always matches what Put it back returns across later failures (C14.4)", () => {
  const stale = { text: "  A stale  ", botId: "health" };
  const later = { text: "D later", botId: "career" };

  // Empty sheet when D fails: D reopens into the sheet while the 1 queued item stays announced.
  const emptyDecision = resolveNewSheetSendFailure("", later, [stale]);
  assert.equal(emptyDecision.kind, "reopen");
  assert.equal(emptyDecision.offerPutBack, true);
  assert.equal(newSheetUnsentLabel(emptyDecision.pendingFailed.length), "1 message was not sent");
  assert.deepEqual(
    applyNewSheetPutBack(emptyDecision.text, emptyDecision.botId, emptyDecision.pendingFailed),
    { text: "D later\n\n  A stale  ", botId: "career", botChanged: false },
  );

  // Held draft E when D fails: both A and D are counted in the row and both return in order.
  const heldDecision = resolveNewSheetSendFailure("E held", later, [stale]);
  assert.equal(heldDecision.kind, "offer-put-back");
  assert.equal(newSheetUnsentLabel(heldDecision.pendingFailed.length), "2 messages were not sent");
  assert.deepEqual(
    applyNewSheetPutBack("E held", "vault", heldDecision.pendingFailed),
    { text: "E held\n\n  A stale  \n\nD later", botId: "vault", botChanged: false },
  );
});

function makeBot(id: string, name: string, opts: Partial<BotStatus> = {}): BotStatus {
  return {
    id,
    name,
    kind: "folder",
    path: `Areas/${name}`,
    color: "#3D5AF1",
    archived: false,
    paused: false,
    needs_review: false,
    state: "idle",
    unread: 0,
    conversations: 0,
    model: {},
    ...opts,
  };
}

test("reconcileSendToOrder keeps open order, appends new agents, drops archived/removed, and keeps selection (C14.4)", () => {
  const vault = makeBot("vault", "Vault", { kind: "vault", path: "" });
  const health = makeBot("health", "Health", { last_active: "2026-12-02T10:00:00Z" });
  const career = makeBot("career", "Career", { last_active: "2026-12-01T10:00:00Z" });
  const family = makeBot("family", "Family", { last_active: "2026-11-30T10:00:00Z" });
  const initialIds = ["vault", "health", "career", "family"];

  // 1. Reordering activity never moves cells or changes chosen agent.
  const reordered = reconcileSendToOrder(
    initialIds,
    [
      { ...family, last_active: "2026-12-02T12:00:00Z" },
      { ...career, last_active: "2026-12-02T11:30:00Z" },
      vault,
      health,
    ],
    "career",
  );
  assert.deepEqual(reordered.order.map((b) => b.id), ["vault", "health", "career", "family"]);
  assert.equal(reordered.selectedId, "career");

  // 2. A newly appearing agent is appended at the end even if it has the newest activity.
  const garden = makeBot("garden", "Garden", { last_active: "2026-12-02T13:00:00Z" });
  const withNew = reconcileSendToOrder(initialIds, [vault, health, career, family, garden], "family");
  assert.deepEqual(withNew.order.map((b) => b.id), ["vault", "health", "career", "family", "garden"]);
  assert.equal(withNew.selectedId, "family");

  // 3. Archiving or removing a non-chosen agent removes it without changing remaining order or selection.
  const archivedOther = reconcileSendToOrder(
    initialIds,
    [vault, { ...health, archived: true }, career, family],
    "family",
  );
  assert.deepEqual(archivedOther.order.map((b) => b.id), ["vault", "career", "family"]);
  assert.equal(archivedOther.selectedId, "family");

  // 4. Archiving the chosen agent falls back to the vault's agent.
  const archivedChosen = reconcileSendToOrder(
    initialIds,
    [vault, health, { ...career, archived: true }, family],
    "career",
  );
  assert.deepEqual(archivedChosen.order.map((b) => b.id), ["vault", "health", "family"]);
  assert.equal(archivedChosen.selectedId, "vault");

  // 5. Without a vault agent, removing the chosen agent falls back to the first remaining agent.
  const noVaultFallback = reconcileSendToOrder(["health", "career", "family"], [career, family], "health");
  assert.deepEqual(noVaultFallback.order.map((b) => b.id), ["career", "family"]);
  assert.equal(noVaultFallback.selectedId, "career");

  // 6. All agents gone returns empty order and null selection.
  const empty = reconcileSendToOrder(initialIds, [], "vault");
  assert.deepEqual(empty, { order: [], selectedId: null });
});
