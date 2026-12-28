# Contract tests

Rules that JSON Schema cannot express. Each has a number; the tests that enforce it cite it.

1. **Every vault path the app serves or changes obeys the path policy.** No traversal, no
   component starting with a dot (`.peers`, `.git`, `.obsidian`), no sensitive name, no
   symbolic link in any component, checked on every request. (`tests/paths.test.ts`,
   `tests/server.test.ts`)
2. **A schedule fires at most once per slot.** The slot is recorded before its run is sent; a
   new schedule does not fire for slots before it existed; after time off, one catch-up run
   fires, not one per missed slot. Each enabled schedule shows its own next
   slot in the vault's time zone, including agents outside the first 50 slots.
   Home and settings use the same zone. Links identify both agent and trigger.
   A skipped wall-clock time moves forward by the size of the clock change.
   A repeated time gives one slot. The next slot is strictly in the future.
   Hourly intervals restart at local midnight. A stored interval above
   24 hours is displayed as daily. The editor explains the hourly limit.
   A trigger opens its newest unarchived conversation visible to this reader.
   Match the agent and trigger IDs. An update to an older conversation cannot
   redirect a link for a newer run.
   Paused, archived and unconfirmed agents have no upcoming runs.
   A run or time zone change updates an open trigger without moving focus
   out of its form. Following a handoff keeps the original agent's history.
   (`tests/schedules.test.ts`, `scripts/checks/triggers.mjs`, `scripts/checks/trigger-live.mjs`)
3. **The web client never parses vault content as HTML.** No file under `web/` uses
   `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `DOMParser`, `createContextualFragment`,
   `srcdoc`, `document.write`, `eval` or `new Function`. (`tests/client-static.test.ts`,
   `tests/markdown.test.ts`)
4. **Triggers cannot wake each other forever.** A file change made by a run a trigger started
   never fires a file trigger; a trigger ignores its own agent's changes, waits while its
   conversation is working, and runs at most four times an hour. A trailing slash
   makes no difference to the watched folder. A file that changes while another
   trigger is being sent still reaches its own agent. (`tests/schedules.test.ts`)
5. **Automation a definition gains outside the app waits for the owner.** An agent definition
   (`.peers/agents/<id>.json`) with an unseen id that carries enabled triggers or a wide write
   scope, or a known one changed on disk to add them, is marked `needs_review`, and its
   triggers do not fire until the owner confirms it. Importing the same definition
   again or finding its moved folder by name cannot count as approval. Confirmation refers to the version
   shown to that owner, including the assignment, pause state and vault time zone. A
   changed or unreadable definition must stay untouched when a stale confirmation arrives.
   If the definition changes while a trigger starts, the dispatcher must check
   the latest settings before starting another trigger for that agent. Replacing
   triggers or instructions through the API requires the current version. A
   settings refresh keeps an owner's instructions draft and shows any conflicting
   saved text before replacement. A delayed save response cannot hide a later
   edit. No settings patch may overwrite a file change the watcher has yet to
   process. (`tests/schedules.test.ts`, `tests/server.test.ts`,
   `scripts/checks/review-surface.mjs`, `scripts/checks/agent-edits.mjs`)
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
    Members cannot call owner-only administration routes (`403`). This includes direct changes to
    agent definitions and memory (ADR 0042). A member may choose a model for an idle conversation.
    A person's reply in a trigger conversation keeps its author and attachments.
    If an approval belongs to another conversation, its shortcut may open
    only a visible, waiting conversation of the same agent. Multiple waits
    open the list. Following a shortcut preserves the current chat draft
    and cannot approve a request. Files, including uploads still in progress
    and failed sends, belong to their originating draft even if it has no
    text. Only files shown in the selected chat can be sent.
    (`tests/chat-lib.test.ts`, `scripts/checks/waiting-chat.mjs`)
    A different pairing in another tab must not inherit the previous
    reader's unsent work. Refuse a request if its expected vault or reader
    differs from the active session. Clear the old view before switching
    readers. A role change for the same person keeps their drafts.
    (`tests/multiuser.test.ts`, `scripts/checks/reader-change.mjs`)
    A trigger prompt cannot supply a speaker marker. The last active owner cannot
    be disabled or demoted (`409`). A new role update must survive an older
    state response. The draft notice keeps focus after the settings view reloads.
    (`tests/multiuser.test.ts`, `tests/conversations.test.ts`, `scripts/checks/trigger-live.mjs`)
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
17. **A direct capture is one actor's checked write to one page** (ADR 0042). A fresh
    preview identifies a valid writable location and its revision or expected absence.
    Revalidate the exact operation, target and revision on commit. Reject an invalid
    item before any write. A deliberate id can produce at most one change even after
    interruption, lost delivery, later edits or retry. A guarded inverse checks actor,
    original operation and resulting version. Record the staging identity before writing
    content. Publish only the verified bytes and never clean up a substituted file.
    No capture request goes to an agent. (`tests/capture.test.ts`)
18. **A question is answered against its original identity** (ADR 0042). Only the
    current message and exact choice can be dispatched. Match the recorded outcome
    before confirming a lost response. Waiting in T3 is separate. Evidence and file
    comparisons require current access, an exact source and a verified revision.
    Never attribute a later edit solely to a successful reply. For ordinary messages
    with a retry key, the same actor and request share a pending or recorded send.
    Reusing a key with a new destination or changed request is a conflict. An ordinary
    message receipt cannot confirm an answer. (`tests/server.test.ts`)
19. **A task deletion applies to the reviewed bytes** (ADR 0042). A deletion
    includes every reviewed file's revision. A stale revision, unreadable file or
    incomplete preview can never give consent to delete different nested content.
    Confirm only items the server applied. A conflict in one file does not undo
    another file's confirmed work. Recheck versions before a guarded inverse.
20. **Partial task lists never stand for the whole vault** (ADR 0045). If the
    eligible file count exceeds the scan limit, the list and Home report
    the same `task_file_limit`. Home omits the overdue badge. The list's `total`
    counts open tasks in the scanned files, before the independent row limit.
    Search, filters and selection describe only returned rows, including when
    none were found. (`tests/tasks.test.ts`, `tests/tasks-ui.test.ts`,
    `tests/search-ui.test.ts`, `scripts/checks/scale.mjs`)
21. **A Space can point to a line only in the cited version** (ADR 0046).
    A line number and the full lowercase SHA-256 must be supplied together.
    A valid pointer highlights the matching block only after the ordinary page
    load verifies the revision. A changed version opens without that highlight.
    A missing or malformed pointer preserves ordinary page navigation.
    Neither a pointer nor a click sends a message or grants the app access to
    file contents. (`tests/space-location.test.ts`, `scripts/checks/location.mjs`)
22. **Spaces and ordinary dashboards are disjoint** (ADR 0047).
    Each `space_apps` entry is an existing member of `apps` whose parsed
    manifest declares a Space. Only a readable agent can supply a Space
    shortcut. An unassigned Space cannot reappear as a regular dashboard.
    Counts omit hidden folders, hidden entry points and unavailable owners.
    (`tests/spaces-ui.test.ts`, `scripts/checks/spaces.mjs`)
23. **An unchecked box retains its own state** (ADR 0048). When the nearest
    enclosing Org task heading is closed, expose its exact keyword as
    `closed_heading` on the box. Plain subheadings preserve that context.
    A nearer open task resets it. Stop at the subtree boundary, including
    inside quoted content. Never apply it to headings or infer it from
    Markdown text. Preserve counts, identity, dates and action semantics.
    (`tests/checkbox-context.test.ts`, `scripts/checks/checkbox-context.mjs`)
24. **A dashboard refresh cannot bury unread notes** (ADR 0049). Filter
    hidden paths and the viewer’s seen hashes before taking the 30 most
    recent files and the 30 most recent notes independently. Order by
    update time descending, then path ascending for ties. Neither looking
    at Home nor switching lists marks anything as seen.
    (`tests/recent.test.ts`, `scripts/checks/recent.mjs`)
25. **A stale action cannot migrate to a namesake** (ADR 0050). Read each
    task and its source hash from the same bytes. The app's actions carry
    the corresponding page versions and require the reviewed line and title.
    Unversioned clients may follow an unambiguous move only if the title is
    unique across both open and closed items. Never redirect a closed item.
    A retry must respect duplicate titles and changes of kind or context.
    Checked deletion previews accept rendered titles only for the matching
    revision. Use the physical star count for an Org subtree at every depth.
    Use the same file-wide Org keywords for reading, capturing and updating
    tasks. A declared workflow replaces the defaults. Refuse an unavailable
    state before writing and skip ineligible rows in a mixed selection.
    A completion must use the current keyword’s own sequence. Refuse
    ambiguous or missing completion states. A live refresh cannot transfer
    a selection or an open detail to a replacement task. Unknown outcomes
    need a new review before another action. A delete uses the same parsed
    block boundaries for preview and write, keeps a containing quote and
    file-wide workflow declarations intact, and never splits a literal
    block at an example heading. Resolve dates and repeaters across all
    planning rows belonging to that heading, including after drawers.
    (`tests/task-revisions.test.ts`, `tests/org-keywords.test.ts`,
    `scripts/checks/task-outcomes.mjs`)
26. **The agenda uses the open list and both planning fields** (ADR 0051).
    Home and Tasks use the same bounded set of open tasks. Count an open
    item once per date and once per range, even when it has two dates.
    Earlier schedules and overdue deadlines have separate review lists.
    A prior date cannot displace this week's entries. Respect the vault
    calendar, agent scope, coverage warnings and the checks in #25.
    (`tests/agenda.test.ts`, `scripts/checks/agenda.mjs`)
27. **Home pins belong to the signed-in reader** (ADR 0052). Recheck the
    device after reading the body. Return up to eight eligible paths for
    that reader alone, newest pin first. Repeat requests are idempotent.
    Check visibility at read time and follow explicit moves. Pinning never
    opens a file or app, marks it seen, writes vault files or starts work.
    (`tests/home-pins.test.ts`, `scripts/checks/pins.mjs`)
28. **A dashboard task link navigates to an exact open task** (ADR 0053).
    Require the active app frame, visible open task, path, line and hash.
    A moved, closed, changed or missing item cannot target a namesake.
    Never post a mutation, start a
    conversation or return data to the frame. (`scripts/checks/board.mjs`)
29. **Card source revisions supersede timestamps only on an exact match**
    (ADR 0053). Check each allowed note against its own declared SHA-256.
    A mismatched, invalid or unverifiable declaration requires review.
    Respect missing and forbidden sources. Keep the behavior of undeclared cards and
    refresh the cached report on a source or access change.
    (`tests/space-revisions.test.ts`)
30. **Schedule and deadline edits are independent** (ADR 0054). Accept
    one or both fields on an exact open Org heading at a reviewed source
    version. Reject unknown fields. Omission preserves a stamp. Only
    an explicit null removes it. Preserve unrelated stamps, content,
    drawer placement and file endings. Reject stale, invalid, ambiguous
    or unsupported edits as a whole. Undo checks the resulting version.
    (`tests/task-dates.test.ts`, `scripts/checks/dates.mjs`)
31. **Model choices keep their order and scope in a tab.** For one reader,
    vault and agent, a delayed save must never copy a previous choice into
    the shared default after a later opt-in. The default must be the
    selected, accepted choice. A failed selection cannot set it. Keep
    other agents independent and preserve the owner and working-turn rules.
    (`tests/team.test.ts`, `scripts/checks/chat.mjs`)
32. **An older chat refresh cannot remove a reply.** For the active
    conversation, once a later read has been applied, ignore earlier
    results, including their read receipts and polling. Ignore a result
    for another reader, role, vault, agent or conversation. A newer failed
    request does not block a still useful response. Keep one polling timer.
    On Home, an answer refreshes the questions from a read
    started after the response. Older reads cannot revive an answered row.
    (`tests/conversation-refresh.test.ts`, `scripts/checks/chat.mjs`)

33. **A share releases only the previewed text** (ADR 0057). Limit reads,
    search, task counts, cursors and proposals to the currently authorized
    documents or single sections. Number only released lines. Hide the time
    zone unless the owner allows task changes. Remove links, private metadata and executable
    blocks. Revalidate complete source bytes, physical identity and access on
    every call. An edit, replacement or move requires a fresh share. Omit
    ambiguous content. A task proposal uses only an exact reviewed open
    row. A scheduled change preserves its deadline. A capture changes only
    the selected section. (`tests/assistant-content.test.ts`,
    `tests/assistant-access.test.ts`)
34. **The external endpoint is separate from Peers sessions** (ADR 0057).
    The device API never accepts connector envelopes. Its HTTP listener
    returns 404 for MCP and OAuth routes without loading the app or setting
    a session. Keep those routes out of the offline shell. Use a separate Unix
    socket with a single operation. The relay accepts no network destination.
    The normal app ignores relay configuration. Only an explicit exchange
    with separate state and a new empty vault may accept it. Never use a real
    agent engine in that instance. Removing the key, changing the origin or
    replacing the key revokes grants. Reject unsigned, expired, altered and
    repeated messages. Disable public registration. Bind a confidential
    OAuth client to one owner-created connection and an exact callback.
    Require the matching one-time code, private client credential, PKCE S256,
    issuer, client, provider network, expiry and resource checks. Rotate refresh tokens. Reuse invalidates the connection.
    Never return credentials or private pages in errors. An external token
    can discover and use only the allowed tools, never owner operations.
    (`tests/assistant-rpc.test.ts`, `tests/assistant-bridge.test.ts`,
    `scripts/assistant-edge-check.mjs`)
35. **Only the paired owner can release content or authorize a write**
    (ADR 0057). A local inspection creates no grant, token, preview proof or
    download. With no bridge configured, the server refuses link creation.
    Linking starts with no shared files. Separate consent for each
    account, document, version, action and expiry. Keep drafts outside notes
    and prompts. No reads, proposals or reviews mark notes seen, execute apps
    or start agents. Recheck ownership, grants, unattended triggers and the
    reviewed bytes at publication. Replays never publish twice. Pause,
    revocation, expiry and loss of ownership invalidate access immediately.
    One edit invalidates all other shares and proposals on that file.
    Replaying the same approval returns its receipt. A different approval
    cannot claim that success. Never turn a known pre-write refusal into
    an uncertain write. A missing journal after interruption stays uncertain.
    Preserve later edits during recovery and Undo. (`tests/assistant-access.test.ts`,
    `tests/connections-ui.test.ts`, `scripts/checks/connections.mjs`)
36. **A restart does not grant access to a paired vault** (ADR 0058).
    An ordinary vault with no devices prints one bootstrap link. Once any
    device has paired, even if later revoked, restarting prints the local
    address without issuing a new owner code. The exchange never issues a
    startup link. The launcher accepts either form and only repeats the
    expected loopback address. (`tests/box.test.ts`, `scripts/package-smoke.mjs`,
    `scripts/assistant-isolation-check.mjs`)
37. **The app badge counts the decisions on this reader's Home** (ADR 0062).
    Count each actionable event once, including reviews beyond the first page.
    Approvals require owner access to T3. Private reviews belong only to the
    owner who can see them. Replies and waits the reader cannot approve can
    still notify, including after quiet hours, without adding to the badge.
    Reuse the conversation views already built for delivery. Catch changes
    between the initial state read and the first live connection.
    (`tests/push.test.ts`, `scripts/checks/home-badge.mjs`)
38. **An owner editing memory sees intervening changes before replacing them**
    (ADR 0065). A memory save needs the version of that agent's file on disk.
    A missing or stale version, including one from before a deletion or a new
    fact added in chat, leaves the file untouched. A member can read memory
    but cannot edit it. A conflict keeps both the saved text and the local
    draft available. Including new lines in a draft requires a separate Save.
    (`tests/server.test.ts`, `scripts/checks/agent-edits.mjs`)
39. **Wiki links follow the vault file list** (ADR 0066). A late or updated
    list must refresh links in open notes and messages without replacing
    the surrounding text. A click and a source citation must resolve the
    same target given the same paths. Preserve exact and Markdown matches
    before trying an extensionless target as an Org or long-form Markdown
    filename. A missing target cannot redirect to an unrelated folder.
    (`tests/citations.test.ts`, `scripts/checks/wiki-links.mjs`)
40. **Quiet hours follow the reader's saved time zone** (ADR 0068).
    Show the zone used for delivery, including when another paired device
    is in a different zone. Editing a time alone preserves the saved zone.
    Switching to the device zone requires a separate action. Save successive
    changes to each preference in order across visits to Settings. If the
    last change fails, restore the last confirmed value. Compare the window
    the editor saw before applying a change. A stale edit cannot undo a
    different device's change. (`tests/server.test.ts`,
    `scripts/checks/notification-prefs.mjs`)
