# 0045 · Describe task coverage in large vaults

**Accepted.** Related to [0042](0042-rooms-trials.md).

## Problem

An open task query examines up to 2,000 eligible files by most recent change,
then returns up to 500 rows. Both limits used to set the same flag. With
112 tasks in the scanned files, the app could show “112 of 112” even though
older files had never been checked. Search could blame the size of a file.

## Decision

Keep both limits. When the file limit excludes eligible files, include its
value as `task_file_limit` on the [task list](../specs/task-list.schema.json)
and on Rooms Home. Expose no extra paths. Keep the existing fields and order.
Home links to Tasks without promising a complete count. Tasks describes the
scope before the first row. Search names the scope of its task matches alone.
A partial scan that returns zero tasks can only say it found none in that scan.

A client with an older server can still qualify a partial count without
guessing the reason. An older client can ignore the extra field. This change
keeps the cost of Home bounded and does not change eligibility, indexing,
filters, permissions or any write.
