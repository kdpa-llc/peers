# 0062. Keep the app badge in step with Home

**Accepted.** Extends [0020](0020-web-push-notifications.md) and [contract 37](../specs/CONTRACT_TESTS.md).

## Context

Home distinguishes decisions from updates. The phone could show a number even when Home said there were no decisions waiting. Push delivery also used an older ten-item limit and included owner-only work for members.

## Decision

Use Home's decision count for the installed app, both while it is open and when a notification arrives. Count questions, recent failures, visible comments and reviews, and problems the reader can act on. Count T3 approvals only for an owner with a working handoff. Include all visible out-of-scope revisions and the current owner's pending assistant reviews.

Replies and waits that someone else can approve still follow the reader's notification preferences. When quiet hours end, a summary can report updates even if the badge is zero. Private assistant reviews alone never cause a push or supply text for a notification.

The first event stream resumes from the initial state response. This closes the gap where an approval could be resolved on another device while the app was starting. The server applies the same reader and role checks to replayed events as to live events.

After a live change, start a fresh Home read even if an earlier snapshot is still in transit. Only the latest request can replace Home or update its badge.

## Consequences

Reuse the same visibility and filtering rules as Home on the server. Delivery already has the reader's conversations and questions, so it can avoid rebuilding them, the agenda or task index. On the client, resync on return to the foreground and clear the number when pairing is lost. No migration or subscription change is required.
