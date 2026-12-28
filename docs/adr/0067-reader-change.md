# 0067. Keep open tabs with the reader who opened them

**Accepted.** Extends [0014](0014-multi-user.md) and contract 11.

Pairing in a second tab can change a browser's session cookie. An older
tab may still have a draft or file upload in progress for the same agent.
Its next request can carry a valid session for a different person.

After the first state response, send the expected vault and user IDs with
API requests. Check both against the authenticated session before routing.
These values can only reject a mismatch. The session supplies identity
and permissions. Existing API clients can omit the check.

Notify other open tabs to check their session when a tab starts. On a
mismatch, discard the old view and return to Home in a fresh document.
A tab that misses the notification still checks on return and on its next
API request. Reconnecting as the same reader keeps their local drafts.
Changing a person's role still updates their permissions in place.
