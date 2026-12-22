# 0050. Keep an action on the task the reader saw

A completed checkbox can have the same words as an open one in another
section. A repeat of the first completion must leave the second box alone.

## Decision

Keep path, line and displayed title as the task identity. The [open task
list](../specs/task-list.schema.json) supplies a source version and warns
about repeated titles across all tasks on that page, including closed
ones. These fields are derived together before limiting the results.

Send the source version with every change. Validate the file once before
processing each batch from bottom to top. A changed file needs review.
Other files in that batch can still succeed. For older clients without
a version, allow line movement only when the title is unique even among
completed tasks. A title that occurs twice is never evidence of a move.
An explicit retry can use a new version after rechecking the open list.
Do not silently follow an ambiguous replacement or cross task kinds.

Use the reviewed version to match a rendered title to a physical line.
An Org link or wrapped label need not occur literally on the first line.
Display levels cap at six in the renderer. The edit range follows the
actual stars in the source. Parse the file's declared task keywords in
one place so a written state is one the reader can recognize. If a page
declares its own workflow, offer its open keywords in Tasks. A mixed
selection skips states unavailable on a given page. Cap the menu hints
at 64 choices of up to 64 characters per file, while the source stays
editable. A state absent from the file's workflow is never written to it.
When closing a heading, use the first closed state of its own sequence.
If its keyword has no unique completion across sequences, ask for an edit
in the source. A repeating task still advances its date when appropriate.

Retain the task the reader actually selected. When a list refresh would
change its identity, clear that selection or close its detail. Clear an
unconfirmed selection when checking a lost response. Keep an unresolved
failure across a temporary disappearance only while its identity is safe.

Use the parser's block ranges for both deletion previews and writes.
A heading in a quote ends no later than its enclosing block. Preserve
file-wide workflow declarations even when they occur after a task. Read
planning lines across property drawers in the same order as the index.
Postponing changes the deadline first. Clearing removes both date types.
When completing a repeater, advance its dates or decline the edit.

This extends the version checks in [ADR 0042](0042-rooms-trials.md).
The external-editor race described there still applies. See
[contract 25](../specs/CONTRACT_TESTS.md).
