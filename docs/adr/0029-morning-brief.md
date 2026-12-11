# ADR 0029: One morning brief per vault date

## Status

Accepted.

## Context

The owner wants a short account of what needs attention, what changed, and what is due. The vault's agent can write it on the owner's plan after the owner opts in.

## Decision

1. **Opt in from Settings.** Store `brief: { enabled, at }` in `settings.json`. The default is off at 07:00. `brief_schedule_since` records when the active schedule took effect. Time changes apply prospectively. A stamp in the future moves to the current time. All days and times use the vault's configured time zone.
2. **Claim the date before dispatch.** `morning-brief.ts` checks the current local slot from the dispatcher tick. It catches up within the same day. The manual button uses the same claim. The claim in `vault_meta.morning_brief_claim` holds the latest attempted date, thread and message IDs, dispatch time, and completion state. The runtime checks the date, current schedule, and switch immediately before sending the command. A separate spent-date record in `vault_meta` carries the dispatch limit through replacements of the latest claim. A failed dispatch or an empty answer consumes the attempt. A scheduled check with no facts records the date under `morning_brief_empty_day`, making the next automatic check tomorrow. The owner can still request today's run if new facts arrive.
3. **Keep the conversation private.** Reuse a settled conversation. Start a fresh conversation the next day when the previous brief waited, failed, or is still running. The `brief` origin keeps events, conversation, and run history visible to owners. The runtime keeps the history privately. Peers skips the transcript export and shares ordinary bookkeeping for agent activity, the end-of-run scan, and edit attribution. Completing a brief marks it read. A real runtime approval goes through ordinary waiting presentation and delivery. A `peers-ask` block in the reply is discarded. A run failure stays in the conversation and run log. An unsent launch leaves no empty conversation. Owners can archive a brief conversation after its brief stops. Home keeps the link to today's archived brief conversation.
4. **Keep the most recent usable result.** The prompt carries up to 20 facts per group and a count of omitted facts. Every data line gets a prefix inside a delimited block. The reader takes the run's last finished answer. It uses the sent message ID when available and falls back to the dispatched prompt or run metadata. It retries an unchanged reply projection at most once a minute. The cleaner removes controls and bidirectional marks and preserves joiners, emoji tags, and internal stars and underscores. `vault_meta.morning_brief_result` holds the local date, completion time, bot and thread IDs, and up to five cleaned text lines. Unreadable records, including dates after tomorrow, are replaced by a marker for the local date when Peers finds them. Settings explains that the date is spent. A readable claim or result for tomorrow applies to that date. The owner sees the result for its date while the switch is on. Home uses its existing redraw hold. Hide and expand choices live in the browser, keyed to the vault, owner, and date.
5. **Send the first line via Web Push.** The owner's `vault_push_prefs.brief` defaults on. A brief written during quiet hours uses that window's summary slot. The latest usable brief takes that slot if the window spans two briefs. The payload uses the existing badge count and opens Home. `vault_push_told` records the date per device before delivery. One attempt avoids repeating the notice after a timeout with an unknown result.

## Consequences

- The default vault starts no brief runs and keeps its usual Home layout.
- The owner's normal run history includes the brief's time and tokens.
- A failed attempt preserves the daily limit. The next day can start another run.
- The stock browser journey gives each engine 120 seconds and selects a free port for each fixture. It checks Settings, touch targets, rollover, and the link to the brief when a newer chat exists. The standalone script also compares off-mode pixels against a baseline.
