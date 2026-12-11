# ADR 0020: Notifications through web push

## Status
Accepted.

## Context
The owner runs Peers mostly from an iPhone as an installed web app, over HTTPS via Tailscale Serve.
Until now Peers had no push notifications and no count on its icon, so an agent that asked a
question (ADR 0013), waited for an approval (ADR 0012), replied, or failed stayed invisible until
the owner opened the app.

The native iPhone shell (ADR 0018) is parked. Standard Web Push (RFC 8030, RFC 8291, RFC 8292) and
the Badging API work directly in installed Home Screen web apps on iOS and in desktop browsers,
with no native build and no external dependency.

## Decision

1. **Standard web push with `node:crypto`.** `src/vault/push.ts` implements VAPID (RFC 8292,
   ES256), `aes128gcm` message encryption (RFC 8291 and RFC 8188), and HTTP delivery (RFC 8030)
   directly on Node's built-in modules, with no added package.
2. **One VAPID key pair per vault.** Generated on first use and stored in `vault_meta`
   (`push_vapid_public`, `push_vapid_private`). The private key never leaves the server and never
   appears in any response or log. The VAPID `sub` claim is the server's configured `https://`
   public origin (`--origin` / `settings.origin`); without an HTTPS origin, push reports itself as
   unavailable (`reason: "no_https_origin"`).
3. **One subscription per paired device.** Stored in `vault_push_subscriptions` keyed by
   `device_id` with `user_id`, `endpoint`, `p256dh`, `auth`, `created_at`, `last_ok_at`,
   `last_error`, and `failures`. Removed when the device is revoked, when the push service answers
   404 or 410, or after five consecutive delivery failures. Subscription keys and endpoints are
   never returned or logged; errors report only the failure kind.
4. **Known push services only.** Subscriptions and outbound requests are restricted to HTTPS
   endpoints whose host is in `PUSH_SERVICE_HOSTS`: `web.push.apple.com` or `*.push.apple.com`,
   `fcm.googleapis.com`, `updates.push.services.mozilla.com`, or `*.notify.windows.com`. HTTP,
   IP addresses, non-default ports, credentials, and lookalike hosts are refused with 400.
   Outbound requests have a 10-second timeout, follow no redirects, and send no cookies. Only tests
   may pass a local push-server list to the sender; HTTP routes always enforce `PUSH_SERVICE_HOSTS`.
5. **Derived from `today(userId).needs_you`.** The server does not maintain a second notion of
   "needs you". After thread changes, gathered in a 2-second burst window, it evaluates
   `today(userId).needs_you` for each active user with a subscription across four lists: `asks`,
   `waiting`, `replies`, and `failures`. Each new item sends one JSON payload
   `{ v: 1, kind, title, body, url, tag, badge }` (texts cut at 140 characters, `tag` set to the
   conversation id so newer updates replace older ones, `badge` set to the user's total Home
   needs count). Sent keys live in `vault_push_told` and are pruned after 30 days. Existing items
   are seeded on subscribe so nothing already waiting triggers a notification burst.
6. **Per-user preferences.** Stored in `vault_push_prefs` (`asks`, `waiting`, `replies`,
   `failures`, `quiet_from`, `quiet_to`, `tz`), accessible to every authenticated owner and member
   for their own account and devices via `/api/push`, `/api/push/subscription`, `/api/push/prefs`,
   and `/api/push/test`. All four kinds default to on, with quiet hours off.
7. **Quiet hours.** Between `quiet_from` and `quiet_to` in the user's IANA time zone (including
   windows that cross midnight, such as `22:00` to `07:00`), nothing is sent while new items are
   still recorded in `vault_push_told`. When quiet hours end, the user receives at most one
   summary notification ("1 thing needs you" / "N things need you") if anything still waits.
8. **Icon badge count.** The service worker sets or clears the app badge from each push payload's
   `badge` field, and the open web client keeps it synchronized with the Home count whenever
   `today` updates (clearing at zero), wherever the browser offers the Badging API.
9. **Service worker lifecycle and seen cleanup.** `web/sw.js` handles `push` (always calling
   `showNotification`, as browsers require), `notificationclick` (focusing an open window and
   messaging it to navigate to the conversation, or opening a new window), and
   `pushsubscriptionchange` (re-subscribing and updating `/api/push/subscription`). When the app
   becomes visible or refreshes `today`, it closes notifications for conversations the user has
   already seen.
10. **No answer buttons.** Notification action buttons are not available to installed web apps on
    iPhone. Tapping a notification opens the conversation directly, where the question's answers or
    approval context are shown.

## Using notifications on iPhone

1. Run Peers behind HTTPS (for example `tailscale serve --bg 4777` and
   `peers up <vault> --origin https://<host>.<tailnet>.ts.net`).
2. Open Peers in Safari on iPhone, use Share → Add to Home Screen, and open the installed Home
   Screen app.
3. Open Settings → Notifications, tap **Turn on notifications**, accept the iOS permission prompt,
   and optionally tap **Send a test** to confirm delivery.

## What this does not do

- **No lock-screen answer buttons.** iOS web push does not expose interactive notification actions,
  so questions (ADR 0013) and approvals (ADR 0012) cannot be answered without opening Peers.
- **No push in plain mobile Safari tabs.** iOS delivers web push only to web apps installed on the
  Home Screen.

## Consequences

- **Outbound connections to push services.** Until now the Peers server never initiated outbound
  network requests to third-party hosts. With push enabled and at least one subscribed device, the
  server sends HTTPS POST requests to the push services of Apple, Google, Mozilla, and Microsoft.
- **End-to-end payload encryption.** Notification titles, bodies, and routes are encrypted with the
  device's P-256 `p256dh` public key and `auth` secret using RFC 8291 (`aes128gcm`), so push
  services relay opaque ciphertext and cannot read vault content, agent names, or conversation
  titles.
- **Zero new dependencies.** The implementation stays inside `src/vault/push.ts`, `web/sw.js`,
  `web/app.ts`, and `web/ui/settings.ts` with no third-party web-push library.
- **Independent multi-user isolation.** Each user's subscriptions, told keys, preferences, and
  quiet hours are isolated per user and device; revoking a device or disabling a user stops
  delivery immediately.
