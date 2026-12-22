/**
 * Pure unit tests for the phone New sheet (LAYOUT.md C14.4):
 * draft preservation on failed sends.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  newTabButtonLabel,
} from "../web/lib/newsheet.ts";
import type { BotStatus } from "../web/types.ts";

test("newTabButtonLabel names how many messages were not sent (C14.4)", () => {
  assert.equal(newTabButtonLabel(0), "New");
  assert.equal(newTabButtonLabel(1), "New, 1 not sent");
  assert.equal(newTabButtonLabel(2), "New, 2 not sent");
  assert.equal(newTabButtonLabel(3), "New, 3 not sent");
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

