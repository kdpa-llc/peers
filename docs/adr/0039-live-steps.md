# 0039. Show live steps while an agent works

**Status** Accepted

## Context

The run log records finished steps (ADR 0023). While a run is active, the owner needs a short
description of the current step in Home, the team list, the page dock and chat.

## Decision

Keep one transient summary per working conversation. Subscribe to `orchestration.subscribeThread`
through the existing T3 socket while the conversation is working and unarchived. Read the active
run's latest eligible step from the snapshot and follow `turn-item.updated` events. Close the
subscription and clear its step when the thread leaves working, is archived or the engine stops.
The scripted engine emits the same kind of updates during a demo run.

Use the run log's step classifications and redact the summary before limiting it to 120
characters. A running item uses present progressive wording. Its completed wording stays visible
until another step arrives or the thread stops working. Outputs, diffs and message prose are
excluded. An outside path is shown by its masked basename, and a vault path can be shown
relative to the root.

Use the current summary in conversation responses and the latest visible summary in agent
status. Agent status includes visible working and waiting conversations, with the latest step
last. The store applies `bot.activity` and thread state changes as they arrive so ending one
conversation can reveal another step or a pending approval immediately. Morning-brief steps
and clears are scoped to owners in both live and replayed events. The read APIs use the same
conversation visibility rules.

## Consequences

Live steps use no database storage and make no HTTP request per update. Existing state changes
still refresh thread state and replies. If a runtime sends no usable live items, its working
conversation shows “Working…”.
