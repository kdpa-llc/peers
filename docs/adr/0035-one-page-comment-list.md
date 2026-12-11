# ADR 0035 — One page comment list

## Decision

The client builds All, Open, and grouped pins from the same page data. It uses the
send batch's ordering and includes device drafts that need attention. It keeps
the existing server policy for who can read a comment.

The space kit announces support for pin states. Peers sends card IDs, counts,
states, and accessible summaries to that kit. A previous kit receives its
original count message. A click supplies a card ID and geometry. Peers uses its
own list to decide which comment the click can open.

A completed note remains pinned under the existing page-change rule. An applied
space comment can stay pinned while an entry-file change from its run is visible.
For changes to other files of a space, All provides the outcome. The server only
keeps the space folder's hash from before the run.
