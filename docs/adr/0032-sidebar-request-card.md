# ADR 0032: Answer a question from the sidebar

## Status

Accepted.

## Context

An asking agent already wears a dot in the sidebar. To answer a short question while
reading a note, the owner had to switch to Home or open the agent's conversation.

## Decision

In the ordinary sidebar and the three open iPhone Duo positions, a face or row with an
open question and choices opens a 320 pt card. The card offers the first addressable
question in Home's order, plus **Open conversation** and **Go to <name>**. Other agents,
the phone Team tab, the covers and the laptop deck keep their existing destinations.

The card keeps the original question, conversation and message ID. It shares Home's
answer buttons, send, press guard and redraw hold. Its choices rest for 500 ms on opening
and after a move. If an answer arrives elsewhere, the card shows **Already answered**
and removes the choices. Home's request text becomes a keyboard target for its existing
destination.

## Consequences

The owner can answer without leaving the current page. The server checks the captured
message ID on the existing send route, so a late answer cannot land on another question.
The dialog follows its trigger within the visible screen or fold segment. It closes when
the trigger is out of view or the full card cannot fit. Escape and outside presses dismiss
the card, and the outside press is consumed before it can activate a control beneath it.
Tab and Shift+Tab cycle through the card's enabled controls. On dismissal, focus returns
to the trigger or to Team when the trigger is out of view.
