# ADR 0027 — One comment mode for notes and spaces

## Status

Accepted.

## Context

Notes, files and spaces use the same annotation API. They previously had separate modes and
editors in the browser. Notes could queue drafts, while a space accepted one card instruction at
a time. Closing the older card or selection editor could drop text before the first save.

## Decision

- Keep the current page tool in `State.tool`. Spaces use Point on cards. Notes, PDFs, pictures
  and text files keep the ink tools they already had. Selecting words on a note still works while
  reading.
- Open `div.popover.comment-pop` for each target. A text selection keeps the browser's focus and
  remains available for copying. Keep unacknowledged edits by vault, person, annotation key and
  editing window. Retry them on startup and reconnect, then clear them when acknowledged. Leave
  a failed edit visible at its target and in a list in the layout with Retry save and Discard.
- Include `base_instruction` when saving changed text. Compare it with the editable draft as part
  of the server's save. A mismatch returns HTTP 409 and the draft as stored. The field is optional
  for cached shells. After a conflict or a send from another window, derive the recovery key from
  the original key, the starting text and the new text. Replays converge on the same draft.
  The sheet explains the recovery and lets the owner choose among drafts that share its target.
- Keep a removal record for any write whose outcome is uncertain. It records the key and a
  fingerprint of the attempted write so the window can remove its own late save even after a
  reload. The text is removed with the draft. Clear the removal record when its write is resolved,
  or within an hour when the result stays uncertain. Share annotation reads for the same page.
  Undo uses a fresh key and can share the original upload.
- A late edit with new text from another window can appear as a draft. The annotation API does
  not distinguish that edit from a late picture alone, which can also appear across windows.
  A frame refresh keeps the open card sheet in the parent. Reject a card ID the server would drop
  before opening the sheet.
- Use one tray and Comment button across the page header, cover, deck and phone dock. Send up to
  50 waiting comments in page order in one request. A send from the sheet includes its comment.
  Remaining drafts stay available and the confirmation says how many still wait. After a failed
  or timed-out send, read the annotations to confirm which comments arrived and which are drafts.
- Reuse the chat composer's Enter rule and the measured keyboard viewport. In a small room, hide
  the chips, then the target line. Provide scrolling if the instruction and actions still need
  more room. Keep the dock's Comment and Stop in the same button so its target stays in place.

## Consequences

The existing annotation records and messages to agents keep their formats. The save precondition
uses the text itself and needs no schema change. Notes and spaces share draft recovery, chips and
batching. The integrated journey exercises recovery in desktop Chromium and WebKit. Point on a
note and a comment list for notes are separate work in C1b.
