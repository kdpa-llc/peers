# 0053. Link dashboard tasks and compare the exact notes a card used

## Open a current task

The [task message](../specs/space-task.schema.json) is an optional extension
of an existing page link. The kit accepts `data-open-task` on a versioned
page link. The active host can open the task detail if the path, physical
line and SHA-256 all match one open row. This is navigation only. The frame
does not receive any data. Editing still goes through the existing task
review and source checks. Avoid fuzzy relocation and any fallback by title
or task reference. A stale link offers the reader the original note. Older
clients and disabled trials retain the normal source link from ADR 0046.

## Compare a Space card with its sources

A synced file's modification time can change even if the bytes did not.
A backdated file can contain new information. A generator that read the
actual notes can include `data-source-hashes`, one lowercase SHA-256 for
each non-empty `data-from` citation, in order and separated by semicolons.
Hash the entire original file, including its original newlines. Two headings
in one file repeat its digest. This records the version the generator used.
The author remains responsible for the accuracy of the card.

Check read access before comparing. Keep source bytes and hashes out of the
check response. An unreadable or absent source is still a structural problem.
On a malformed list, a mismatch or an unverifiable digest, flag the card
for review. Bound the work per report and reuse comparisons for repeated
files. Cards without the new attribute keep their date check. No Space
opens, writes, or runs to establish freshness. See contracts 28 and 29.
