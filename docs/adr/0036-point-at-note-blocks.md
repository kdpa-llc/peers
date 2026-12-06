# ADR 0036 — Point at note blocks

## Status

Accepted.

## Decision

- Point on a note uses the existing selection annotation with the block's source lines,
  its first words as the label, and the surrounding text as quote context. A table row
  carries its own source line. Text files, PDFs and pictures keep their ink tools.
- Record in the saved annotation document whether the source had one occurrence of its
  quote. An unverified or repeated quote needs matching context after a file change.
  Apply this to both ends of an arrow. Notes saved before the change keep the earlier
  resolver. The agent message and the annotation API keep their existing fields.
- For a block, remember how many source lines its quote omits at the edges and check
  the whole block's projected text on a changed page. This keeps code fences with
  the block when it moves and detects edits beyond a long quote's length limit.
- Keep Point on the note content rather than the ink layer. A click after a stationary
  press chooses a block. Browser scrolling and text selection keep their pointer events.
  The shared sheet keeps the outline and makes room for the target on phones when it opens.
