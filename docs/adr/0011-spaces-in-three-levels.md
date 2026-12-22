# ADR 0011: spaces in three levels

## Status
Accepted.

## Context
Peers is where the owner works with a team of agents, each keeping one project or area as plain
note files. Showing those notes only as text makes it hard to read the numbers, dates, questions
and lists that matter now. Spaces turn the vault into a wiki compiled in three levels: a designed
space the agent builds on top, the notes it maintains in the middle, and permanent sources
underneath. The owner reads the space, answers questions and comments on cards, and the agent
updates its notes and rebuilds the space while notes remain plain files.

## Decision
1. **Three levels and three rules.** The vault is arranged into Space (what you read), Notes (what
   the agent keeps) and Sources (what came in). Each level is built only from the level below it,
   every card names its notes and every note cites its sources, and the top level is disposable
   while sources stay permanent.
2. **A space is an app folder with a flag (P1).** A space is an app folder (ADR 0006) directly
   inside its agent's home with `"space": true` in `peers.app.json` (created at `<home>/Space`).
   An agent's status carries its space state, and selecting the agent opens its space first.
3. **Sources are a layout entry and flagged, not blocked (P3).** The layout gains `sources` path
   patterns like `readonly`, and agent briefs forbid editing them. Peers does not block writes at
   the filesystem level; if an agent edits a source, Home flags it under "Needs you" for review.
4. **One kit for every space (P4).** Peers serves `_peers/kit.css` and `_peers/kit.js` beside
   `_peers/peers.js` to every app frame for shared layout, parts and day/night theming. Every space
   must provide a `peers-status` meta tag, unique `data-card` ids and `data-from` note paths.
5. **The messages (P5).** Spaces and Peers exchange structured `postMessage` events (`space-ready`,
   `trail`, `comment`, `comment-cancel` to Peers; `theme`, `comment-mode`, `pins` from Peers).
   Action buttons in `pk-btns` use `data-ask` to propose messages via `peers.ask()`.
6. **The trail (P6).** Clicking a card's `from` label opens "Where this comes from" in the right
   pane in place of chat, stepping from Space to the card's `data-from` Notes to the Sources those
   notes or sections cite. Empty steps state that no notes or sources were named.
7. **A comment is a note on a card (P7).** Pressing "Comment" in the space header lets the owner
   pick a card and open a note popover anchored by `anchor.card` and `anchor.label`. Sending posts
   at once to the agent, shows open comment pins on cards, and marks comments applied if files
   change.
8. **The check reports and does not block (P9).** On file changes, Peers inspects the entry page as
   text for missing kit links, status metadata, card ids or invalid `data-from` paths, and counts
   cards older than their cited notes as stale. Problems and staleness show in the header without
   blocking access.
9. **Versions live in Peers' state (P10).** Peers snapshots the space folder (excluding `data/`)
   under `spaces/<agent id>/<n>` once agent edits settle for ten seconds, keeping twenty copies.
   Owners can view versions and restore an earlier copy back into the vault as a new change.
10. **Two triggers keep a space fresh (P11).** Giving an agent a space adds two editable triggers:
    a file trigger on the agent's home to update affected cards when notes change, and a weekly
    Monday 08:00 schedule in a new conversation to audit numbers, sources and contradictions.
11. **Home stays built in.** Home does not become an agent-built space; it stays built-in UI and
    adds a "Your spaces" block showing each space's status, problems and stale counts.

## Consequences
- Agents spend extra T3 runs keeping spaces current on note changes and weekly audits.
- A space can show wrong or stale information until the check, weekly audit or owner catches it.
- The kit's `pk-*` class names become an agent-facing contract, so renaming them breaks existing
  spaces without a coordinated update.
- The sandbox of ADR 0006 does not change: spaces stay opaque-origin frames with read-only data
  access and no direct authority to act as the owner.
- An agent can still modify a source file on disk; Peers detects and reports the edit rather than
  enforcing a hard block.
