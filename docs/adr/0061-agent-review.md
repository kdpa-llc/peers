# 0061. Confirm the agent settings the owner saw

**Accepted.** Extends [0060](0060-settings-and-review-on-duo-and-phone.md) and [contract 5](../specs/CONTRACT_TESTS.md).

## Context

An owner could reach Confirm without seeing the triggers or write scope. Between opening the card and confirming, a sync or another owner could change the definition. Settings pages keep open forms intact during live updates.

## Decision

Show the write assignment and the status of automatic runs together. The owner can expand the card to read the trigger instructions, paths and times, including paused triggers. A paused or archived agent stays paused after confirmation.

Setup and Triggers open from one request. The owner receives a version of the validated definition, its assignment, archive state and vault time zone. Confirm sends that version alone with the decision. The server checks the owner, the registered version and the file on disk before accepting it. A mismatch leaves the file untouched. The owner can load the latest review and decide again.

Keep the last accepted definition through file syncs. A pending first import has no accepted definition. Ignore pending records that earlier versions saved in that field and check imported automation even if Peers found its folder under a new path.

A trigger edit replaces a list, so the API requires the version it edited. On a conflict the app shows the latest list and keeps unsaved drafts. It never reapplies a deletion or toggle automatically. Every enabled schedule shows its own next slot in the vault time zone. The owner can expand a trigger to read the full prompt before removing it.

Instructions also replace a whole field. Keep the original text with the draft through settings refreshes. If another owner changes that text, show the saved copy above the draft and require an explicit choice to replace it. Send the version of the displayed settings with each save. A delayed save response can follow a newer event, so recheck the displayed settings after an update.

## Consequences

The version belongs to the API. The agent file and database keep their existing formats. Older open tabs must reload before confirming, changing a trigger or saving instructions. The server checks the file on every settings patch because even a name change writes the whole definition. As with other local file operations, an independent editor can still race the final write.
