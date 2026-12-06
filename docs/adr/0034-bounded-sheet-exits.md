# ADR 0034: Bounded sheet exits

## Status

Accepted.

## Context

On 3 Dec 2026 the phone's New sheet began closing in WebKit and stayed in the DOM. The
sheet and veil waited for a transform transition event. The page stayed inert when
the browser skipped the event. Page chat had the same dependency.

## Decision

After applying the exit styles, capture the pane's exit transition, or the veil's
opacity transition if the pane is already out. Run the close cleanup when the
captured motion settles or its computed end time plus 50 ms passes, whichever is
first. An aborted transition settles too. Check the deadline when the document
becomes visible so cleanup can run after background suspension.

Keep one cancellable wait per close. New invalidates the old wait when it reopens.
Page chat uses `pageChatOpenRevision` to recognize explicit opens through `showChat()`,
including an open for another agent. The close still finishes when a page refresh
selects the page's agent. Chat releases the background elements it marked inert.
Draft storage and focus return continue through the existing close paths.

## Consequences

The styles and timing of an ordinary close stay the same. A missing motion cannot
keep the modal active. The sidebar cover, toast exit, and line highlight use the same
bounded wait. The app-loading cover keeps its existing deadline.
