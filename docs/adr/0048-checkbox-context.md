# 0048. Show unchecked boxes in closed Org sections

A cancelled plan can still have unchecked list items. The same thing
happens when a heading is completed while some of its steps remain open.
Silently completing or dropping these boxes would hide the discrepancy.
Listing them without context can lead someone to repeat abandoned work.

## Decision

Keep every checkbox independent. Show the closest enclosing Org task's
closed keyword beside a box when it resolves to a closed state in that
file. This includes custom keywords. An intervening plain subheading
retains the context. A nearer open task takes precedence. Markdown headings
do not carry Org state. Closing a parent changes no checkbox.

The optional `closed_heading` field in the [task list](../specs/task-list.schema.json)
is a display hint. Omit it for other tasks. The field never identifies the
target of a write. Keep counts, the normal checkbox filter, raw file lines,
dates and task edits unchanged. The Tasks view lets the reader find this
subset for review and open the source. Search shows the context on task
hits. Older servers omit the hint.

## Consequences

A query for open items still counts unchecked boxes under closed headings.
The owner can decide which items to keep or resolve, using the same
checked actions as before. A static review that covers only Org task
headings should say so. See [contract 23](../specs/CONTRACT_TESTS.md).
