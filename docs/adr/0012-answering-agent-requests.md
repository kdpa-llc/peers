# ADR 0012: answering agent requests

## Status
Proposed (not proven; live runs skipped because no signed-in agent homes folder was provided, so
implementation tasks A2 and A3 remain blocked until the live proof runs).

## Context
Peers runs every agent on an embedded headless T3 (ADR 0003) inside the backend container
(ADR 0004), launching conversations with `runtimeMode: "auto"`. Today `T3ThreadSummary` reads only
`pendingRuntimeRequest?: { kind?: string } | null`, and `stateOf()` maps any non-null value to the
thread state `waiting`. Nothing else inspects the request, so Home can only tell the owner that an
agent waits for approval and show "See why", without saying what the agent wants to do or letting
the owner answer from Peers.

This decision record captures what is known from Peers' code and from inspecting the local web
client bundle of T3 `0.1.12-nightly.20261123.5151` on 27 November 2026. No signed-in
`--agent-homes` folder was supplied for this proof, so no live Claude Code or Codex runs were
executed. Every protocol shape below is marked "seen in code" and must be confirmed against live
runs before A2 or A3 is built.

## Decision
Unless a subsequent live proof shows otherwise:

1. **Show the full request.** When an agent waits on a supported approval request, Peers surfaces
   the agent's name, the conversation, the request kind, and the full command, path, or prompt text
   without cutting it.
2. **Two answers only.** Peers offers only "Allow once" and "Deny". "Allow once" dispatches
   `decision: "accept"` and "Deny" dispatches `decision: "decline"`. Peers never sends
   `acceptForSession`, `acceptAlways`, or any other decision that allows more than the single
   request. Automated tests enforce this (A2).
3. **Bind each answer to the request id.** Every answer carries the `request_id` the owner saw. The
   server refuses the answer with HTTP 409 when the conversation is no longer waiting or its
   pending request id differs.
4. **Approval requests only.** Only pending approval requests whose full text Peers can read
   (within its display limit) and whose `responseCapability.type` is `live` get "Allow once" and
   "Deny". User input requests (`user_input`), non-resumable requests (`not_resumable`), and any
   request kind not verified by a live proof keep the "See why" card and the hint to open the
   agents' T3 (ADR 0010).
5. **Keep `runtimeMode: "auto"`.** Peers continues launching conversations with `runtimeMode: "auto"`.
   Whether `auto` ever produces approval prompts for Claude Code or Codex in Peers' embedded T3 is
   not yet proven. If a live proof shows `auto` never asks, then `waiting` does not occur for
   Peers' agents, and switching runtime modes is a separate decision for the owner outside this
   plan.
6. **Simulated request in demo mode.** `DemoEngine` supports a synthetic pending approval request
   and `answer()` implementation so the Home card, chat card, and browser tests can exercise the
   flow deterministically with no live model calls (A2).

## Shapes

Inspected on 27 November 2026 against T3 `0.1.12-nightly.20261123.5151` (client bundle next to the
`t3` binary). None of the shapes below were tried against a live provider run.

### 1. Thread summary `pendingRuntimeRequest` (seen in code)

Present on each thread summary in `GET /api/orchestration/shell` and in `thread.updated` stream
events from `orchestration.subscribeShell`.

```json
{
  "pendingRuntimeRequest": {
    "id": "req-123",
    "kind": "command | file-read | file-change | mcp-elicitation | permission | dynamic_tool_call | user_input | auth_refresh",
    "createdAt": "2026-11-27T00:00:00.000Z",
    "blocking": true,
    "userOnly": false
  }
}
```

- `blocking` and `userOnly` are optional booleans.
- The thread summary carries no prompt, command, path, reason, or options. Peers reads `id` and
  `kind` here to detect a pending approval request and trigger a bounded thread read.

### 2. Bounded thread snapshot (seen in code)

`GET /api/orchestration/threads/<threadId>/bounded` returns top-level keys `snapshotSequence`,
`projection`, `historyCursor`, `hasMoreHistory`, `latestLocalTurnOrdinal`, and optional flags
`turnItemsOmitLocalVisible` (`true`) and `idTable` (`true`).

Inside `projection`, the fields relevant to runtime requests are:

- `runtimeRequests`: array of runtime request records (`status`: `pending | resolved | expired |
  cancelled`).
- `turnItems`: array of turn items.
- `visibleTurnItems`: array of `{ position, visibility, sourceThreadId, sourceItemId, item }`
  wrappers. When `turnItemsOmitLocalVisible` is `true`, T3's client prepends local
  `visibleTurnItems[].item` entries into `turnItems` before matching a request id. Peers must
  inspect both `turnItems` and `visibleTurnItems[].item` (or confirm live which array carries the
  item).

One entry in `projection.runtimeRequests`:

```json
{
  "id": "req-123",
  "nodeId": "node-1",
  "providerTurnId": "turn-1",
  "nativeRequestRef": "native-1",
  "kind": "command | file-read | file-change | mcp-elicitation | permission | dynamic_tool_call | user_input | auth_refresh",
  "status": "pending",
  "responseCapability": {
    "type": "live",
    "providerSessionId": "sess-1",
    "supportsFeedback": true
  },
  "createdAt": "2026-11-27T00:00:00.000Z",
  "resolvedAt": null
}
```

- `responseCapability` can also be `{ "type": "message" }` or
  `{ "type": "not_resumable", "reason": "..." }` (when the provider process is gone and cannot
  accept a live approval answer).
- Peers reads `id`, `kind`, `status`, and `responseCapability.type` (requiring `status === "pending"`
  and `responseCapability.type === "live"`).

### 3. `approval_request` turn item (seen in code)

Found in `projection.turnItems` or `projection.visibleTurnItems[].item` with
`type === "approval_request"` and `requestId === pendingRuntimeRequest.id`.

```json
{
  "id": "item-1",
  "threadId": "thread-1",
  "runId": "run-1",
  "nodeId": "node-1",
  "ordinal": 4,
  "status": "pending",
  "title": null,
  "type": "approval_request",
  "requestId": "req-123",
  "requestKind": "command | file-read | file-change | mcp-elicitation | permission",
  "prompt": "ls ~",
  "reason": "List entries in the home directory",
  "fullAccessOverride": "ask_rule | provider_check",
  "appName": "optional app name",
  "options": [
    { "decision": "accept", "label": "Approve" },
    { "decision": "acceptForSession", "label": "Always allow this session" },
    { "decision": "decline", "label": "Decline" },
    { "decision": "cancel", "label": "Cancel" }
  ],
  "startedAt": "2026-11-27T00:00:00.000Z",
  "completedAt": null,
  "updatedAt": "2026-11-27T00:00:00.000Z"
}
```

- `prompt`, `reason`, `fullAccessOverride`, `appName`, and `options` are all optional.
- T3's schema does not define separate `command` or `path` properties on `approval_request`; its
  client uses `prompt` as the detail string.
- Peers will read `type`, `requestId`, `requestKind`, and `prompt` (falling back to rejecting the
  card back to "See why" if `requestId` or `prompt` is missing or exceeds 2,000 characters). Live
  runs must confirm what `prompt` contains for `command`, `file-read`, and `file-change` across
  Claude Code and Codex.

### 4. `user_input_request` turn item (seen in code)

Recorded for reference only (informs A4; Peers does not show approval buttons for this kind).

```json
{
  "id": "item-2",
  "threadId": "thread-1",
  "type": "user_input_request",
  "requestId": "req-456",
  "questions": [
    {
      "id": "q1",
      "header": "Mobile QA date",
      "question": "Which date do you prefer?",
      "options": [
        { "label": "Mon 7 Dec", "description": "Earlier slot", "value": "mon" },
        { "label": "Wed 9 Dec", "description": "Later slot", "value": "wed" }
      ],
      "multiSelect": false,
      "allowCustomAnswer": true,
      "required": true
    }
  ],
  "responseMode": "message"
}
```

### 5. `runtime-request.respond` command (seen in code)

Sent over the WebSocket RPC `orchestration.dispatchCommand`.

For an approval request:

```json
{
  "type": "runtime-request.respond",
  "commandId": "<uuid>",
  "threadId": "thread-1",
  "requestId": "req-123",
  "decision": "accept | decline",
  "feedback": "optional string (omitted by Peers)"
}
```

- T3's decision enum is `accept`, `acceptForSession`, `acceptAlways`, `decline`, and `cancel`.
  Peers only ever sends `accept` or `decline`.
- For user input (not sent by A2/A3): the same `runtime-request.respond` command carries
  `answers` (a map of question id to answer value) and optional `attachmentsByQuestionId`, and T3
  also defines `thread.user-input.dismiss` with `{ type, commandId, threadId, requestId }`.

### 6. Runtime modes and `thread.runtime-mode.set` (seen in code)

- Runtime modes in T3's schema: `approval-required` ("Supervised: Ask before commands and file
  changes."), `auto-accept-edits` ("Auto-approve edits, ask before other actions."), `auto`
  ("Supported providers approve routine actions; others still ask."), and `full-access` ("Allow
  commands and edits without prompts.").
- Switching a thread's runtime mode uses `orchestration.dispatchCommand`:

```json
{
  "type": "thread.runtime-mode.set",
  "commandId": "<uuid>",
  "threadId": "thread-1",
  "runtimeMode": "approval-required | auto-accept-edits | auto | full-access"
}
```

### 7. Items still unknown until a live proof runs

- Whether `runtimeMode: "auto"` ever triggers an approval prompt for Claude Code or Codex in
  Peers' embedded T3.
- Whether `pendingRuntimeRequest` in live `thread.updated` events contains anything beyond `id`,
  `kind`, `createdAt`, `blocking`, and `userOnly`, and whether `/bounded` delivers the live
  `approval_request` item in `turnItems` or `visibleTurnItems` (and the exact formatting of
  `prompt`).
- Whether `decision: "accept"` genuinely allows only one action so that repeating the same action
  prompts again.
- How `decline` and `cancel` differ in what the agent replies and what thread state follows.
- What error T3 returns when `runtime-request.respond` targets a request that was already answered.
- Whether Claude Code and Codex differ in emitted `requestKind`, `prompt`, `options`, or
  `responseCapability`.

## Consequences

- **A second place that can approve agent actions.** Peers becomes a second authenticated surface
  (alongside T3's own web interface under ADR 0010) able to approve tool calls. Every paired Peers
  device can call `POST /api/threads/:id/approval`. A paired device can already message any agent,
  edit agent definitions and triggers, and start runs, so it already directs agent work; however,
  when Claude Code or Codex pauses for explicit permission on a sensitive command or out-of-scope
  read, approving from Peers allows any paired device to clear that gate without opening T3. The
  owner revokes a paired Peers device in Settings under Devices by pressing "Remove"
  (`DELETE /api/devices/:id`), which sets `revoked_at` on the device row and immediately rejects
  its session cookie and open app tokens. (If ADR 0010's T3 address is also enabled, revoking a
  device in Peers does not revoke its separate T3 browser session.)
- **Full disclosure before allowing.** Before the owner can allow a request, Peers must display the
  agent's name, the request kind, and the complete command, path, or prompt text, never clipped or
  ellipsized. Any place that cannot show the full text (compact single-line rows in "More that
  needs you", compact phone rows, or requests over the 2,000-character limit) must show "See why"
  instead of approval buttons.
- **"Allow once" must never become "always".** Peers maps `allow` strictly to `accept` and `deny`
  strictly to `decline`, and never exposes session-wide or permanent allow decisions. In A2, a
  guard test in `tests/t3.test.ts` reads every `.ts` file under `src/vault/` to ensure none
  contains `acceptForSession` (and should likewise forbid `acceptAlways`), paired with unit tests
  for `decisionFor()` and `T3Client.respondToApproval()` and HTTP 400 validation tests in
  `tests/server.test.ts`.
- **Unpublished T3 protocol.** As noted in ADR 0003, T3's orchestration RPC is not a published API.
  A2 pins `pendingRuntimeRequest`, `approval_request`, and `runtime-request.respond` with a
  recorded fixture (`tests/fixtures/t3-approval.json`) and tests in `tests/t3.test.ts`. Any T3
  upgrade must re-run this live proof before release.
- **Changes to ADR 0003.** This does not alter ADR 0003's core architecture (items 1 to 7): Peers
  still owns the embedded headless T3 with separate agent sign-ins, launches with
  `runtimeMode: "auto"`, and reaches agents only through `BotEngine`. It extends ADR 0003 item 8
  so `DemoEngine` simulates a pending approval and `answer()` for deterministic tests, refines the
  second consequence (Claude Code and Codex still enforce their own permission checks, while Peers
  can display a paused approval and relay one-time `accept` or `decline`), and adds one more
  unpublished T3 command and projection shape under the fourth consequence.
- **Blocked on live proof.** Because no signed-in `--agent-homes` folder was provided for this run,
  the proof ends in `no-go` (`not proven`). Home keeps "See why" and tasks A2 and A3 wait until a
  live run proves the shapes and one-time approval behaviour.
