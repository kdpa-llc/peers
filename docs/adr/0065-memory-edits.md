# 0065. Keep new facts when someone edits an agent's memory

**Accepted.** Extends [0061](0061-agent-review.md) and [contract 38](../specs/CONTRACT_TESTS.md).

The file in `.peers/agents/` can change while an owner edits it on a phone.
An agent can learn something in another conversation, an owner can edit from
a different device, or a sync can replace the file.

An owner reads a version tied to the agent and the saved bytes. A missing file
has its own version. Compare on disk at save time, including after preparing a
replacement. Create a missing file exclusively. This needs no database change.
An old open tab must reload before saving. As with other file edits, an external
writer can still race the final rename.

Show current text beside the owner's draft on conflict. When the saved copy
only gained lines, the owner can include those lines in the draft, inspect
the result and then save. Never merge or overwrite in the background.
