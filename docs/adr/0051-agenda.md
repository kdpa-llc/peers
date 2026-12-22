# 0051. Look ahead even when earlier work is still open

Home used the first six items of a list ordered by earliest date. Six old reminders
could hide every deadline this week. A task scheduled today with a future deadline
could also disappear from a filter for today.

## Decision

Rooms shows an [Agenda](../specs/home-agenda.schema.json) on Home and in Tasks.
Home shows up to three of the next seven days' tasks, including today in the
vault time zone. If the week is empty it can suggest undated NEXT items instead.
Show earlier deadlines and earlier schedules separately. Each opens a review
list, most recent first. The original Home response and the default task list
keep their order. A week can be browsed seven calendar days at a time.

The same pure code supplies the preview and the list. The counters and preview
cover the same open rows a reader can act on in Tasks. State the file or row
limit when present. A date can be a deadline, a schedule, or both. A task can
match two dates but gets one selectable row in a range, under the earliest
matching date. The row names both dates. Selecting a day matches either field.
The list never changes a status or date to build the agenda.

Keep only the view, optional dates and existing agent identifier in navigation.
Never put search text, task titles or file contents into a task route.
The original list, checked task writes and guarded Undo stay available.
See contract 26.
