# Contract tests

Rules that JSON Schema cannot express. Each has a number; the tests that enforce it cite it.

1. **Every vault path the app serves or changes obeys the path policy.** No traversal, no
   component starting with a dot (`.peers`, `.git`, `.obsidian`), no sensitive name, no
   symbolic link in any component, checked on every request. (`tests/paths.test.ts`,
   `tests/server.test.ts`)
2. **A schedule fires at most once per slot.** The slot is recorded before its run is sent; a
   new schedule does not fire for slots before it existed; after time off, one catch-up run
   fires, not one per missed slot. (`tests/schedules.test.ts`)
3. **The web client never parses vault content as HTML.** No file under `web/` uses
   `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `DOMParser`, `createContextualFragment`,
   `srcdoc`, `document.write`, `eval` or `new Function`. (`tests/client-static.test.ts`,
   `tests/markdown.test.ts`)
4. **Triggers cannot wake each other forever.** A file change made by a run a trigger started
   never fires a file trigger; a trigger ignores its own agent's changes, waits while its
   conversation is working, and runs at most four times an hour. (`tests/schedules.test.ts`)
5. **Automation a definition gains outside the app waits for the owner.** An agent definition
   (`.peers/agents/<id>.json`) with an unseen id that carries enabled triggers or a wide write
   scope, or a known one changed on disk to add them, is marked `needs_review`, and its
   triggers do not fire until the owner confirms it. (`tests/schedules.test.ts`)
6. **An app runs in an opaque origin that cannot act as the owner** (ADR 0006). App files are
   served only under `/apps/<token>/`, never from a session; every response there carries a
   CSP with `sandbox` and without `allow-same-origin`, `frame-ancestors` limited to Peers' own
   origins, and sources limited to that token's path plus granted origins. The API refuses
   requests with `Origin: null` or cross-site fetch metadata. (`tests/apps.test.ts`)
7. **An app reads only its own folder and the paths its manifest lists,** each through the
   path policy (#1). A token is bound to one app and one device and stops working when the
   device is revoked or after twelve hours. (`tests/apps.test.ts`)
8. **Internet access waits for the owner and is limited to what the owner allowed.** The grant
   lives in Peers' state, not the vault; origins a manifest adds later stay blocked until the
   owner allows them too. (`tests/apps.test.ts`)
9. **An app's server runs only with the owner's grant, and only in a sandbox that hides Peers'
   state** (ADR 0007). Under bubblewrap it gets new namespaces, `/usr` and `/etc` read-only, its
   app folder read-only, its `data/` folder as the only writable vault path, a private `/tmp`,
   no `/proc`, no vault or state mount, and a clean environment; it reads the vault only through
   the data API with the app's scope (#7). Every proxied request checks the current grant, and
   taking the grant back stops the server and the app's tokens. Without a working sandbox it
   does not start unless the operator turns the sandbox off. (`tests/appserver.test.ts`)
10. **Every container runtime keeps the same isolation boundary** (ADR 0004, ADR 0008). Whether
    Peers runs under Apple's `container`, Podman or Docker, it publishes only on host loopback
    (`127.0.0.1`), mounts only `/vault` and `/state`, never enables privileged mode, host
    sockets, SSH forwarding or nested virtualization, sets `no-new-privileges` on Podman and
    Docker, and maps non-root Linux host UIDs without running as root. (`tests/box.test.ts`)
11. **Per-user view isolation and role boundaries** (ADR 0014). Each paired device belongs to one
    user; disabling a user immediately stops their sessions, pairing codes, app tokens, and live
    SSE streams. Unsent (`draft` and `unresolved`) annotations and user-scoped SSE events are
    visible only to their author, and editing or deleting another user's draft returns `403`.
    Members cannot call owner-only administration routes (`403`), and the last active owner cannot
    be disabled or demoted (`409`). (`tests/multiuser.test.ts`)
12. **One morning brief per vault date** (LAYOUT §18). Only an owner enables or starts it.
    The date is claimed before dispatch, catch-up stays within the same local date, and the
    private conversation never adds to unread or Needs you. (`tests/morning-brief.test.ts`,
    `tests/server.test.ts`)
13. **A failed comment is sent again only on request** (LAYOUT §16.6). A plain
    annotation send skips failures. An explicit retry names one failed comment and its
    failure version, belongs to its author, and delivers once across concurrent requests.
    It runs the ordinary anchor check before delivery. (`tests/notes.test.ts`)
14. **A redo keeps one annotation** (LAYOUT §16.6). It replaces the lost place of
    the author's existing annotation once. It cannot create an annotation, change an
    already-redone place, or take a place held by another draft of the author.
    (`tests/notes.test.ts`)
15. **Undo waits for the original comment's removal** (LAYOUT §16.6). A restore
    saves a draft under a new key only after the original record is gone. Replaying
    that key restores one draft. (`tests/notes.test.ts`)
16. **Morning-brief live steps are private** (ADR 0039). Only owners receive a brief
    step or its clear through the event stream or see it in an agent's or conversation's
    status. (`tests/server.test.ts`)
