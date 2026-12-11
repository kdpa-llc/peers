# ADR 0014: multi-user shared vault with per-user views

## Status
Accepted.

## Context
Peers was built around a single owner pairing one or more devices to a shared notes vault (ADR 0001, ADR 0003). All devices shared a single "seen" version per page (`vault_seen`), a single read watermark per conversation (`vault_threads.seen_at`), a single stream of unsent draft notes (`vault_annotations`), and identical administrative privileges.

When two or more people collaborate in the same vault — for example a partner, family member, or small team — sharing one vault and its agents is the point, while sharing one read-state and draft buffer gets in the way:
- Looking at a changed page or reading an agent's reply on one person's phone clears the "changed" and "unread" cues for everyone else.
- Unsent draft marks and annotations on a page collide across people before they are ready to send.
- Agents cannot tell who sent a message or left a note in a shared conversation.
- Every paired device can change vault settings, layout, agent sign-ins, app grants, and other people's devices.

We want multi-user collaboration without introducing passwords, separate vaults, or complex per-folder ACLs.

## Decision

### 1. Shared vault, separate user views
Every user in a vault sees the same files, folders, spaces, agents, shared conversations, and sent notes. What differs per user is their **view state** and **attribution**:
- **Per-user file seen state (`vault_user_seen`).** Keyed by `(user_id, path)`. Each user has an independent diff ("changed since you last looked") and unseen list (`Today`, file tree badges). Seen page snapshots remain stored by content hash in `<stateDir>/seen/<hash>` and are reference-counted against `vault_user_seen`: a snapshot blob is unlinked only when no user still references that hash. When a new user is created, existing files in `vault_files` are seeded as seen for them so they only see subsequent edits as changed.
- **Per-user conversation read state (`vault_thread_reads`).** Keyed by `(user_id, thread_id)` with a monotonic `seen_at` watermark. Starting or posting to a conversation advances `seen_at` only for the speaking user; when the agent replies, every other user sees the conversation as unread until they read it themselves. New users are seeded up to `MAX(last_run_at, created_at)` for existing conversations so they do not inherit stale unread counts.
- **Private unsent notes, shared sent notes.** `vault_annotations` gains `user_id`, and the annotation document (`docs/specs/annotation.schema.json`) gains optional `user_id` and `author_name`. Notes in `draft` or `unresolved` status are visible only to their author (`GET /api/annotations`, `GET /api/today`). Once sent (`sent`, `working`, `applied`, `answered`, `declined`, `done`, `failed`), notes are visible to everyone in the vault with attribution. Editing (`POST /api/annotations`) another user's `client_key` returns `403`; deleting (`DELETE /api/annotations/:id`) another user's note returns `403` unless the caller is an `owner`; `POST /api/annotations/send` ignores keys not owned by the caller and namespaces idempotency keys per user.
- **Chat and file attribution.** When an authenticated user sends a chat message, notes batch, manual run, space build, or folder-setup prompt, Peers prefixes the prompt with a sanitized `[[peers:from id="..." name="..."]]` marker (stripping `[`, `]`, `"`, `\r`, and `\n` from attributes so names cannot forge or break markers, and neutralizing literal `[[peers:` / `[[/peers:` tokens inside user-supplied text, selections, and note fields). `forDisplay()` strips the leading marker and exposes `author_id` and `author_name` on user messages. When a vault has more than one active user, `brief()` lists who shares the vault and clarifies that only the first-line `[[peers:from ...]]` marker identifies who is speaking; single-user vaults keep the existing brief unchanged. File edits attributed to an app user record `user:<id>` (rendered as `"you"` to that user and by name to others; legacy `"human"` stays pinned to the immutable `vault_meta.legacy_human_user` set during initial migration so historical attribution never shifts if the original owner is later disabled).

### 2. Passwordless per-user pairing codes and roles
Users live in `vault_users (user_id, name, role, created_at, disabled_at)` with two roles: `owner` and `member`.
- **Pairing codes stay passwordless and single-use.** `vault_pairing` carries `user_id` (defaulting to the live primary owner). Redeeming a code binds the new `vault_devices` row to that `user_id`, and refuses codes whose user is missing or disabled.
- **Session authentication checks both device and user.** Every authenticated request joins `vault_devices` and `vault_users` requiring `d.revoked_at IS NULL AND u.disabled_at IS NULL` with constant-time hash verification.
- **Role boundaries.**
  - **Owners** can manage users (`POST /api/users`, admin `PATCH /api/users/:id`), mint pairing codes for any user (`POST /api/pairing-codes` with `user_id`), view and revoke any device (`GET /api/devices`, `DELETE /api/devices/:id`), change vault settings and layout (`PATCH /api/settings`, `PUT /api/layout`), add or remove agents (`POST /api/bots`, `DELETE /api/bots/:id`, since both mutate `.peers/layout.json`), manage provider sign-ins (`POST /api/providers/...`), request embedded T3 links (`POST /api/t3/link`), and grant, revoke, restart, or stop apps and app servers (`POST /api/apps/grant|revoke|server/restart|server/stop`).
  - **Members** collaborate fully on notes, files, folders, spaces, conversations, tasks, search, and opening already-allowed apps; they may choose per-thread/per-message models, talk to any active agent, rename themselves (`PATCH /api/users/:ownId` with `name` only), list and revoke their own devices, and mint pairing codes for their own additional devices. Any owner-only route returns `403`.
- **Last active owner guard.** Disabling or demoting the last active `owner` is checked atomically inside a `BEGIN IMMEDIATE` transaction and refused with `409 Conflict`.
- **Immediate revocation.** Disabling a user (via HTTP or CLI) immediately invalidates their device sessions (`401`), refuses unredeemed pairing codes for that user, invalidates app capability paths (`/apps/<token>/*` checks device and user liveness against SQLite and returns `404`), and closes all of their open `/api/events` and `/apps/<token>/_peers/events` SSE streams (immediately on HTTP disable, and before delivering any live event or keepalive tick after cross-process CLI revocation). Revoking a single device similarly closes its open SSE connections and revokes its app sessions immediately.

### 3. Zero-loss automatic migration
Opening an existing single-owner `vault.db` upgrades it automatically and idempotently:
1. `openDb()` creates `vault_users`, `vault_user_seen`, and `vault_thread_reads` if missing and adds `user_id` columns to `vault_devices`, `vault_pairing`, and `vault_annotations` when absent.
2. `ensureUsersMigrated()` creates the initial owner (`usr-owner`) from `settings.owner` if `vault_users` is empty, backfills `NULL` `user_id` rows on `vault_devices`, `vault_pairing`, and `vault_annotations` to the primary owner, copies `vault_seen` into `vault_user_seen` (guarded by `vault_meta` key `migrated_user_seen`), and copies `vault_threads.seen_at` into `vault_thread_reads` (guarded by `migrated_thread_reads`).
3. Legacy single-user vaults continue working without re-pairing any existing device.

### 4. Scoped live SSE filtering
`BusEvent` carries an optional in-memory `userId` (never included in the wire JSON payload). User-private events — `seen.changed`, user-scoped `today.changed` / `tree.changed` / `bots.changed` / `thread.updated` from `markSeen`, `seeAll`, and `POST /api/threads/:id/read`, and `annotation.updated` for `draft` or `unresolved` notes (including removals of private drafts) — are published with `{ userId }`. `/api/events` filters both `bus.since()` replay and live `bus.subscribe()` delivery to events where `!e.userId || e.userId === ctx.user.id`.

## Considered
- **Separate vaults or per-folder ACLs.** Breaks the core model of one shared vault where agents see everything and link notes across folders; adds permission complexity before it is needed.
- **Usernames and passwords / OAuth accounts.** Peers runs locally or on a tailnet with pairing codes (ADR 0004). Per-user pairing codes preserve the zero-password setup while giving each person their own identity.
- **Re-writing legacy `vault_seen` and `vault_threads` tables in place.** Keeping the legacy tables untouched while copying once into `vault_user_seen` and `vault_thread_reads` makes migration strictly additive and safe to interrupt or re-run.

## Consequences
- Existing single-user installations upgrade silently on start with zero data loss and no re-pairing.
- Adding a second user from Settings or `peers pair --user <name> --create` / `peers users --add <name>` seeds their file-seen and thread-read baselines automatically.
- Unsent drafts and personal read/seen events never cross user boundaries over HTTP or SSE (CONTRACT_TESTS #11).
- Shared agent threads keep one transcript per conversation, with speaker attribution preserved in both the UI and exported transcripts.
