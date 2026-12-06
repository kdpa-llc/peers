# ADR 0028: One sidebar on the open iPhone Duo

## Status

Accepted.

## Context

ADR 0026 says the iPhone Duo retains its existing tree layouts. In open-vertical,
open-horizontal and folded-book, those layouts show the crew rail beside a second panel
with its own navigation. The owner asked for Team to expand the rail into the list.

## Decision

Apply LAYOUT §17.5 to those three positions. Use one rail with narrow and wide forms selected
by `sidebarFormFor()`. The same Team button sits above the hairline at both widths. In the
wide form the switch joins Team, the vault name joins the mark and the Inbox row sits below
the hairline.

The wide form peeks over the existing canvas track and stays within the safe areas. In Book
its box, scrim and menus stay in the left half. On open-horizontal Tasks and Settings, the
rail and old list track become one 310 pt track when chat is closed.

## Consequences

The shared controls keep their positions whenever the sidebar opens or closes. A 160 ms
paint-only clip reveals or covers the extension. Reduced motion switches forms in one step.
ADR 0026's existing Duo tree layouts are superseded in the three open positions. Laptop
continues to open Team from the deck, and the covers continue to open Team and Files from
their navigation.
