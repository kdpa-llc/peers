# 0049. Keep recent notes visible during dashboard updates

A batch of dashboards can change dozens of stylesheets, manifests and
entry points at once. Slicing the newest files first and looking for notes
afterwards leaves a reader with a list of similar file names.

## Decision

On Rooms Home, offer **Notes** and **All files** when both views are useful.
Start on Notes. Keep the choice for that Home visit. Show four rows with
a way to expand each list. Both are recent samples, each capped at 30.
The All files view includes notes. If the lists coincide or there are no
recent notes, skip the switch.

Use the vault file index and the normal page kind. Consider only unseen
revisions for the current viewer. Apply visibility before either limit.
Keep file paths as identities and preserve each actual recorded author,
time and new-file indication. Never dismiss an unread change on the
reader’s behalf. The separate review of changes outside an agent’s scope
continues to include all eligible kinds.

The [response](../specs/recent-changes.schema.json) adds an optional
`recent_notes` array. Older clients still see the recent files list and
new clients work with servers that omit the extra field. The original
Home view keeps its own behavior. See [contract 24](../specs/CONTRACT_TESTS.md).
