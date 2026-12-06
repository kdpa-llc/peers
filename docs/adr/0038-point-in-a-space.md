# ADR 0038 · Point inside a space

## Status

Accepted.

## Decision

The space kit announces selection and drawing support with `spaceTools` and sends
targets and keyboard actions to the same sheet and draft flow used for notes. Peers
checks the posting window, active route, card IDs, quote lengths, rectangles and SVG
paths. A previous kit keeps card Point. A kitless space has a whole-space target.

A space has one pin per card. Draft identity includes the card ID, the quote and its
context, the arrow destination, and the stroke paths when present. An arrow stores the
tip's fractional position on its destination card so it stays on that card when the
layout changes. Ink stays in the iframe and is sent without a picture attachment.

At save, the server records how often each quoted string occurs within its card.
The kit and server use the same whitespace, block-boundary and hidden-markup rules
for authored text. At send and retry the server requires each card to exist and
applies the note twin rule to each quote independently. A missing card, missing quote
or ambiguous match returns the same annotation as place lost. Redo can move it to
another place while keeping its ID.

## Consequences

The server verifies the HTML on disk without running the space. Content generated
only by scripts and visibility set only by a stylesheet fall outside that check.
Cards need unique IDs. A selection or an arrow between cards reaches the agent with
the card names and the marked words that Peers verified.
