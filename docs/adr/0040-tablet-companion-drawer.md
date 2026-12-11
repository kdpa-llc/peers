# 0040. Open the companion as a drawer on tablets

**Status** Accepted

## Context

Between 820 and 1180 px, the companion column narrowed the canvas when chat opened.
On an agent's page that could change the reading column or the space while the owner
was working. The Team peek also allowed keyboard focus to reach dimmed controls.

## Decision

At 820–1180 px in ordinary mode, the companion opens as a fixed right drawer and a scrim
dims the canvas from the rail's edge. The same chat uses a grid column at 1181 px and
wider. Resizing keeps the conversation and its draft. The existing sidebar pin rule
still gives the companion room below 1181 px.

The Team peek sits above the drawer. An open drawer or Team peek makes the canvas inert.
Team also makes the companion inert while peeking, including in the Duo's three open
rail positions. Escape dismisses the topmost layer. Closing chat returns keyboard focus
to the page dock or the current rail button. The drawer enters over 160 ms and opens
instantly with reduced motion.
