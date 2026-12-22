# 0054. Plan work separately from its deadline

Working on a task on Tuesday and delivering it on Friday are different
commitments. The Agenda shows both. Moving one date should preserve the
other, including time, warning, repeater and the original planning row.
A reader may also want to add both dates to a previously undated task.

## Decision

The task detail editor sends one [date edit](../specs/task-dates.schema.json)
for the fields the reader changed. Show the current stamps and pending
changes before saving. A cleared field removes its entire stamp. Call
out the loss of a time or repeater before applying it. A suggested start
after the deadline merits a warning and the reader makes the decision.

Use a distinct single-task action. Older servers reject the action.
Recheck the source version, physical line, open status and title. Only
an Org heading qualifies. Update the current planning rows in place,
including split planning and rows next to drawers. A new field joins an
existing planning line or goes immediately under the heading. Leave
ambiguous dates or unsupported structures for the source editor. Never
silently retarget a retry to the new file version. Save once and use the
existing version-checked Undo.

Existing batch, keyboard and Tomorrow shortcuts retain their semantics.
Reading the agenda and opening or canceling the editor write nothing.
See contracts 25, 26 and 30.
