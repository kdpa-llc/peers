# ADR 0031. A queue for what needs you

## Status

Accepted.

## Context

Home groups all things that need the owner. Reviewing a question used to require opening
its conversation and returning to Home for the next one. An answer names a specific
question by message ID and can only be sent once.

## Decision

The Needs you route starts a visit from Home's ordered items. The client keeps the current
item when it is settled elsewhere and keeps the slot of an offscreen item until a step
reaches it. New items join the end. Both end screens keep their contents and leave new
arrivals for the next visit. Previous from the finished screen shows the last item seen.
An arrival leaves the navigation labels in place. If Finish is already showing, it
still ends the visit, and the new item counts as left for later.
The visit lives in memory. Its browser history entry identifies it when returning from
an item's conversation or page.

The body scrolls between its own head and foot in the Settings canvas. It fetches the
current conversation and reads the next one ahead, using the chat renderer for the message.
The read button posts with the displayed reply timestamp. A newer reply is a separate
item, and the older item shows that a newer reply arrived. The summary counts the
owner's answers and reads in this visit, including a confirmed read in a conversation
opened from the queue. External settlements are excluded from both totals.

Needs uses Home's choice buttons, press guard and redraw hold. Each upper-row button
rests for 500 ms before accepting an action, and a pointer press belongs to the control
where it began. A persistent status region announces the receipt. Focus moves to
Next after an answer. Navigation requires its own action.

## Consequences

The owner can read the reason for a request and act without leaving the queue. The same
server contracts enforce stale answers and bound the read timestamp. The web client can
open the queue directly on a phone or in a Duo canvas without changing the shell grid.
