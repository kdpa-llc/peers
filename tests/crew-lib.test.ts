/** Pure functions for crew character poses and shapes (LOOK L2.1, L2.6). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { crewPose, crewShape, groupOrder } from "../web/lib/agents.ts";
import type { BotStatus } from "../web/types.ts";

function bot(overrides: Partial<BotStatus> = {}): BotStatus {
  return {
    id: "b1",
    name: "Alpha",
    color: "teal",
    kind: "folder",
    path: "Projects/Alpha",
    archived: false,
    paused: false,
    needs_review: false,
    state: "idle",
    unread: 0,
    conversations: 1,
    model: {},
    ...overrides,
  };
}

test("crewPose maps agent states to poses in priority order", () => {
  assert.equal(crewPose(bot({ state: "waiting" })), "needs");
  assert.equal(crewPose(bot({ open_asks: 1 })), "needs");
  assert.equal(crewPose(bot({ open_asks: 1, state: "working" })), "needs");
  assert.equal(crewPose(bot({ needs_review: true })), "needs");
  assert.equal(crewPose(bot({ last_error: "timed out" })), "needs");
  assert.equal(crewPose(bot({ state: "working" })), "working");
  assert.equal(crewPose(bot({ unread: 2 })), "replied");
  assert.equal(crewPose(bot()), "quiet");

  // Priority order and edge cases
  assert.equal(crewPose(bot({ state: "waiting", unread: 3 })), "needs");
  assert.equal(crewPose(bot({ state: "working", unread: 2 })), "working");
  assert.equal(crewPose(bot({ last_error: "" })), "quiet");
  assert.equal(crewPose(bot({ paused: true })), "quiet");
});

test("crewShape maps group order and fallbacks to shapes", () => {
  const groups = ["Projects", "Areas", "Clients", "Wiki"];

  assert.equal(crewShape(bot({ kind: "vault", path: "" }), groups), "pebble");
  assert.equal(crewShape(bot({ kind: "folder", path: "Health" }), groups), "pebble");
  assert.equal(crewShape(bot({ path: "Projects/Car" }), groups), "cube");
  assert.equal(crewShape(bot({ path: "Areas/Home" }), groups), "ball");
  assert.equal(crewShape(bot({ path: "Clients/Acme" }), groups), "arch");
  assert.equal(crewShape(bot({ path: "Wiki/Recipes" }), groups), "cube");
  assert.equal(crewShape(bot({ path: "Other/Thing" }), groups), "pebble");
});

test("crewShape stays stable with groupOrder when an earlier group has no agents", () => {
  const areaBot = bot({ id: "a", path: "Areas/Home" });
  const patterns = ["Projects/*", "Areas/*"];
  assert.equal(crewShape(areaBot, groupOrder([areaBot], patterns)), "ball");
});
