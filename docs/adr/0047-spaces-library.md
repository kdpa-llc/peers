# ADR 0047 · Separate agent Spaces from ordinary dashboards

## Status
Accepted.

## Context
Home and Files need a compact way to find an agent's Space in a large
vault. A separate dashboard can span several projects. Both kinds have
app manifests, and the file name alone tells us nothing about the role.
A missing or retired agent can leave a valid Space folder behind.

## Decision
While reading visible manifests for the existing tree, also remember
which app roots declare `space: true`. Return those roots as
`space_apps`, a subset of `apps`. This avoids a second filesystem walk.
Space shortcuts come from the current viewer's agent inventory.
Exclude every declared Space from standalone dashboards, including
unassigned ones. Use the real entry in `fronts`, and keep the layout,
owner and visibility checks in both lists.

## Consequences
Home shortcuts, the All spaces sheet and the Dashboards list can agree
without assumptions about a vault's folders. Old clients ignore the extra
field. When used with an older server, the client still recognizes Spaces
through the available agent data, but cannot reliably identify every
orphaned manifest. This field does not grant access or launch an app.
