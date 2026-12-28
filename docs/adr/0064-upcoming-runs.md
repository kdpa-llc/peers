# 0064. Open a scheduled run from Home

**Accepted.** Extends [0061](0061-agent-review.md) and contract 2.

On a phone set to a different time zone, Home could put a device-local clock
beside a schedule written in vault time. The day could change too. The
single-line label often cut off the agent's name or the recurrence.

Use one labelled time zone for the list. Give each row a date, time, agent
and recurrence. Open the matching trigger in the agent's settings by its
pair of IDs. Keep the prompt in settings and out of the link. A missing
trigger leads to a notice. Opening a link never runs or changes the agent.

Compute upcoming slots once per Home snapshot. Keep the complete set when
matching agents and limit the list only when presenting upcoming runs.
Advance by local calendar dates for daily, weekday and weekly previews.
Use the same wall-clock conversion as dispatch. Keep the zone with the
snapshot so a change on another device cannot relabel an old run.

When a clock change skips the requested time, the two possible UTC offsets
give alternating answers. Choose the later instant, as specified for the
morning brief. This prevents a 02:30 schedule from running at 01:30 in
Berlin on the day clocks move forward. A repeated hour still has one slot.

From either kind of trigger, link to the newest unarchived conversation
it started. Use the reader's existing conversation list and match both IDs.
Choose by creation time because a reply to an older run can move it to the
top of that list. Activity describes the conversation. A later message
can change it independently of when the trigger last fired.

Refresh the displayed slots and history after a new server snapshot.
Keep the form and its original version intact. Following a handoff may
select another chat, so the link still uses the settings page's agent.
If the underlying definition changed, offer **Review changes** before
replacing it. A role change instead retires the editor immediately and
leaves a copy of the draft in focus.

Hourly schedules have always restarted at local midnight. Show that boundary
in the editor, and explain why a stored interval longer than a day will run
daily. Preserve existing agent files and the timing of their runs.
