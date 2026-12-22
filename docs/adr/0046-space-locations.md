# 0046. Open the exact passage behind a Space

**Accepted.** Extends [0011](0011-spaces-in-three-levels.md).

## Context

An open task on a dashboard can sit thousands of lines into an Org file.
Two headings may have the same title. A line number can also point at a
different passage after an edit.

## Decision

An app may include a [location](../specs/space-location.schema.json) in the
existing open-page message. Space Kit takes the line and the SHA-256 of the
source bytes from the same button. Peers opens the file using the existing
route, permissions and history. It compares the loaded page hash before
scrolling or highlighting. It never sends page data back to the frame.

The location is transient. It stays out of URLs and stored navigation state.
Old kits and clients continue to open the page. An invalid location behaves
like an ordinary link. A changed note opens at its current version with an
explanation. No guesses based on similar titles or nearby lines are made.

## Consequences

Generators should refresh pointers from the same bytes used to build the card.
Only use a pointer for a rendered line. A location that has no rendered block
leaves the page open. The card's normal source trail remains available.
