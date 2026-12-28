# 0068. Keep quiet hours in the saved time zone

**Accepted.** Extends [0020](0020-web-push-notifications.md) and [contract 40](../specs/CONTRACT_TESTS.md).

Notification preferences follow a reader across devices. A phone in another
time zone showed its local zone alongside the saved times. Changing just one
time also moved the entire quiet window to the phone's zone.

Show the saved zone next to the two times. Use the device zone for a new
window. When the zones differ, offer a separate button to move the same
clock times to the device zone. Turning quiet hours off still removes the
window. These choices leave subscriptions and other readers alone.

Keep each preference responsive and write its changes in order. A reply
about one switch cannot reset another switch or the quiet hours editor.
An unsuccessful final change restores the last confirmed value. Invalid
or empty times leave both the displayed and stored window intact.

The tab keeps pending choices across visits to Settings. If a read overlaps
a save, use the newer choice. A new reader starts in a new document (ADR
0067). Every quiet hours edit includes the last confirmed window as
`if_quiet`, including `null` for a new window. Compare it before writing
any fields. On a mismatch, discard dependent edits and show the hours now
in effect. Older clients may still create or clear a window and adjust
its times, but must reload to move an existing window to a different zone.
