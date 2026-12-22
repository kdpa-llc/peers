# ADR 0026: One sidebar with two widths

## Status

Accepted.

## Context

ADR 0019 put the team panel beside the icon rail. The owner saw the same agents in two places and asked for the menu to expand.

## Decision

On ordinary screens of 820 px and wider, the sidebar uses the same vault mark, navigation buttons, Team toggle and Settings button at either width. The expanded form shows the Agents and Files switch and scrollable list in place of the faces. A pinned sidebar takes a single column. A peek expands over the content and leaves the canvas in place.

The phone and iPhone Duo retain their existing tree layouts. The Duo drawers start beyond the rail, so expanding a rail into its drawer would change the drawer bounds or move the shared icons.

## Consequences

The shared controls keep their coordinates. The pinned sidebar and canvas lay out in one frame. A paint-only clip reveals or covers the sidebar extension while its list fades in. The existing switch and list move between the ordinary sidebar and the legacy tree when the viewport changes mode.
