# ADR 0037 · Comment row actions

## Status

Accepted.

## Decision

A redo replaces the place on the same annotation. The save names the lost
version and the choice of a new place. The server checks the version and checks
for a draft by the same author at that place. Replaying the same choice can save
more text without changing which annotation it belongs to. The device journals
the choice before sending the save.

A retry names the failed version of one comment. The server shares the in-flight
delivery and its receipt across windows, even when the requests have different
idempotency keys. It rechecks the place before delivering.

Undo after a row deletion restores a private draft with a key derived from the
removed comment's key. An offline restore waits for the removal before saving.
The server checks that the original is gone during that save. Undo restores the
text, mark and original page version so Send still checks the place against the
current page.
