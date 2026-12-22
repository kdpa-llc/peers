# 0055. Save model choices in the order they were made

A reader can choose a provider, change effort and then opt in to the agent
default before the first response arrives. Previously that first response
read the current checkbox and could replace High with the provider's initial
Medium effort. It could also change a default the reader had never selected.

## Decision

Serialize the model picker's writes within a tab for each vault, reader and
agent. Capture the choice and the two scopes at the time of the gesture.
Keep the controls responsive and indicate that saving is in progress.
When a reader asks to reuse a conversation choice, let that choice succeed
before saving a shared default. A failed choice cannot become a default.
The last confirmed choice is the fallback if the latest change fails.
Keep the queue in memory only, including across a close and reopen.
A reopened picker waits for outstanding saves before offering a default.
Recheck the reader and role before dispatch. A queued choice always addresses
the original conversation. No new endpoint, provider, permission or automatic
retry is involved.

This ordering covers one tab. A separate device can still change the agent's
default. Closing the whole tab before saving finishes can interrupt a write.
See contracts 11 and 31.
