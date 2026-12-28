# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **A card for each trigger.** Schedules and file triggers in an agent's settings show their full
  prompt, the newest conversation they started and, for a schedule, the next run. **Coming up** on Home
  opens the matching trigger. Times use the vault's time zone (ADR 0064).
- **Review shows what you confirm.** Before you confirm an agent that changed outside Peers, the
  card lists where it can write and which triggers will run. If the settings change while the card
  is open, Peers asks you to read them again (ADR 0061).
- **Memory edits keep what the agent learned meanwhile.** Add its new lines to your draft, or
  compare the two copies before you replace the saved one (ADR 0065).
- An approval that waits in another chat has a banner that opens that chat and keeps your draft.

### Changed

- **API.** Changing an agent's triggers, instructions or memory, confirming an agent, and moving
  quiet hours to another time zone now need the version you last read. Peers answers `409` when it
  is missing or old. See [the technical design](docs/design/TECHNICAL.md).
- The app badge shows the same number of decisions as Home (ADR 0062).
- Quiet hours stay in the time zone you saved them in when you travel (ADR 0068).
- Settings has a visible button in every iPhone Duo position and on phones (ADR 0060). On short
  screens a chat opens at the question that waits for you (ADR 0063).
- Peers opens faster away from home. A later visit downloads about 22 kB instead of 165 kB, the
  first request no longer waits for the whole app to load, and a refresh that changed nothing no
  longer redraws the screen (ADR 0069).
- The README is shorter and opens with a picture of the app. The how-to parts moved to a
  [guide](docs/GUIDE.md) and a [configuration page](docs/CONFIGURATION.md), which the package now
  includes. The [documentation index](docs/README.md) lists every decision record by subject.

### Fixed

- A draft, its files and a failed send stay with the chat they belong to. After a different person
  pairs in another tab, an open tab can no longer send the earlier person's draft (ADR 0067).
- Links to other notes no longer stay marked missing when the note loads before the file list, and
  they find `.org` files (ADR 0066).
- If one trigger fails to start, the others still run, and its file changes are sent again later.
- Org notes recognise habits and weekday names in other languages, and leave the tasks of archived
  and commented sections out of the task list.

## [0.2.0] - 2026-12-22

A new interface called Rooms, several people in one vault, page history with restore, indexed
search, and spaces and apps that agents build in the vault.

**Upgrading from 0.1.0.** Run `peers down`, then `npm install -g peers-vault@latest`, then `peers up`
with your usual options. The first start builds a new container image and updates the saved state.
Notes, agents, conversations and paired devices stay. Going back to 0.1.0 with the updated state is
not tested, so copy the state folder before you upgrade if you may want that.

### Added

- **Private preview in Settings → Connections.** Owners can inspect a note
  or section before deciding what to copy. A separate, opt-in exchange
  supports scoped MCP access for Grok Bot and Claude, owner-reviewed
  suggestions, revocation and checked Undo. Normal Peers servers cannot
  enable the connector. See [operator guidance](docs/ASSISTANTS.md).

- **Answer with the evidence beside the question.** Home puts one question first with the
  passage it rests on and the exact replies to pick. Delivery of the answer and a later change
  of the file are shown as two different things.

- **Save a note or several tasks directly.** **New** previews what it will write and where. A lost
  connection cannot write the same thing twice, and an append can be undone.

- **Plan the next seven days.** The agenda shows work dates and deadlines
  together. Change either date on an Org heading and keep the other timestamp intact.
  Review earlier dates or undated NEXT actions separately.

- **Pin notes and dashboards to Home.** Each reader gets up to eight shortcuts
  that follow them across devices. Dashboards can link straight to a task.
  Space cards can record source versions so syncing unchanged notes keeps them current.

- **Browse Spaces and dashboards** from Home or Files. Search the headings of a long
  note, jump from a dashboard to a verified passage, or open the live tasks for a project.
  Unread notes on Home have a separate list so dashboard files cannot crowd them out.

- **Review Org work in context.** Search short task references, see which unchecked
  boxes sit under closed headings and use the task states declared in the source file.

- **See what a working agent is doing.** Home, the team list, the dock and chat show
  live steps such as “Reading plan.md”. Morning-brief steps are visible only to owners.

- **Point inside a space** (C2, ADR 0038). Comment on selected words, draw with Pen or Arrow,
  and erase draft marks. Peers checks both ends of a marked place before sending. Spaces
  without the kit accept whole-space comments.

- **Act on a comment from its row** (ADR 0037). Edit a draft, redo a lost place,
  retry a failed comment by itself, or delete and undo. Home opens the list at the
  comment that needs attention.

- **Point at a paragraph to comment** (ADR 0036). With commenting on, tap a paragraph, a
  heading, a list item, a table row or a code block of a note to comment on it. On notes,
  commenting starts with this tool. A finger that moves still scrolls, and a mouse drag
  still selects text.

- **One list of comments for every page, and pins that say their state** (ADR 0035).
  Notes, PDFs, pictures, text files and spaces share one **Comments** list in the page's
  order, with **Open** and **All**. Tap a row to see its place. Each place has one pin: its
  colour tells the state, a number tells how many comments stand there, and a tap opens the
  list at that comment.

- **Go through what needs you.** When Home has two or more requests, open them one at a time
  with the agent's message and Home's answer buttons. Every action in the upper row rests
  for half a second after each step. The queue keeps your place as requests arrive or
  settle. Read a reply with **Mark as read** or **Open conversation**. The end shows
  what you handled and what is left. **Previous** takes you back to the last item.

- **Sidebar request cards** (ADR 0032). Select an agent with a question and choices in
  the ordinary sidebar or one of the iPhone Duo's three open positions to answer from the
  current page. The card also opens the original conversation or the agent's page. On Home,
  Tab reaches the request text and Enter opens its destination.
  While the card is open, Tab cycles through its controls. Escape, a click or a tap beside
  it dismisses only the card. From the click that closes it, a press of the same button
  within 8 px and 500 ms for a mouse, or 24 px and 300 ms for a finger, is held back
  through release regardless of click count. It also closes if its trigger goes out
  of view or the full card cannot fit. Focus returns to the agent
  through sidebar redraws. If the agent is out of view, focus goes to a visible Team
  control or the first available control in the current screen's header.

- **Morning brief** (ADR 0029). Owners can turn on one daily run of the vault's agent and choose its time in Settings. Home shows up to five plain-text lines, with a short form on small screens. The optional Web Push notification uses the first line. If the run waits for approval, Settings links to the request and the next day's brief starts in a fresh conversation. Owners can archive the conversation once its brief has stopped. Settings explains when stored brief data spends the day.

- **One way to comment (ADR 0027).** Comment on a space card, a text selection, a drawing, or
  a region with the same sheet. It saves drafts while you type, including on space cards. Quick
  chips add text. Send the first 50 waiting comments as one message and keep the rest in the tray.
  You can copy a selection with its comment sheet open. Drafts recover on restart and reconnect.
  When another window or device saves or sends a draft first, your newer text stays in one separate
  draft. The sheet explains why and lets you switch between drafts at the same target. Failed saves
  appear in a list that leaves page controls reachable.
  Erased or discarded drawings stay removed in the window that removed them, and Undo can restore
  a drawing while its picture uploads. Removal records clear when the write is resolved or within
  an hour. After a lost send reply, Peers checks which comments arrived.
  On the phone the dock is one pill while you comment, and the sheet keeps its controls within reach
  above a small keyboard. The shell cache is `peers-shell-v27`.
- **One page header and floating dock on phones** (ADR 0025). Ordinary phones (`< 820 px`)
  and the iPhone Duo's upright cover in Safari (`coverRail === "none"`) now draw their page header
  through the same `pageHeaderFor()` and `unifiedHeader()` path as desktop, tablet and Duo
  positions: a `56 px` (`53 pt` on Safari upright cover) title row with Back, the character at `32`
  (letting taps pass through to Back), a two-line `.page-who` (agent name over `pageSubline()` —
  space state and version in all three states with their menus and `role="status"` on problems,
  start-truncated relative path on Notes, none on Sources), and More (with `"Comments (N)"` on a
  space when comments are open and `"Discard N notes"` on a note while drafts wait), plus a `36 px`
  full-width `div.level-row` holding the shared `.level-seg` (total `92 px`, or `56 px` with no
  space; `89 pt` / `53 pt` on Safari upright cover) whose `44 px` tap target extends `8 px` below
  and never up into the title row. Settings, Tasks, and agent settings share the `56 px` title row.
  The legacy phone header (`div.topbar`, `div.view-bar`, `div.space-subbar`, `"Open chat"`,
  `usesUnifiedPageHeader()`, and the `"legacy"` space-head mode) is removed. Across phone tab mode
  (ordinary phone and both Safari Duo covers without a column), `div.dock` floats `16 px` from each
  side and `12 px` above the bottom safe area with `--shadow-pop` and no bar behind it: a `52 px`
  white field pill driven by `dockLine()`, a `52 px` primary `"Send N"` pill while drafts wait, and
  one fixed-position `52 px` round white button (`Mark` on a note, `Comment` with open-count badge
  on a space, none on other pages), switching to single `52 px` white pills while marking or
  commenting (`"Stop commenting"`, `"Tap a card to comment"`, and `"N open"`). Page scroll areas
  reserve bottom padding for the dock, space frames receive room via `tellSpace("dock-inset")`,
  the dock hides while the keyboard is up, every header and dock target passes `44 × 44 px`
  hit-testing in Chromium and WebKit, and the service worker shell cache bumps to `peers-shell-v22`.
- **Phone chat sheet and shared composer rules** (LAYOUT.md §15.3, ADR 0025). Where
  `isPhoneTabMode()` is true (ordinary windows `< 820 px` and Safari on the iPhone Duo's two
  closed positions without an owned column), the chat pane (`data-chat-form="phone"`) uses a
  one-row 56 px header (36 px character, name over `button.conv-current` with the 8.5 state
  dot and word, title, unread count and caret, More and Close; Back in place of Close without a
  grabber when opened as a screen), hides `.pane-tabs`, gives Space Comments (`"Comments"` with
  open count and Close) and card Trail (Back, card title taking focus, Close) matching one-row
  56 px headers, shows `.bot-alert` only when it adds information beyond the head and thread
  (errors, pauses, review, T3 approval waits, or requests in another conversation), and moves
  `"New conversation"` to the first item of More and the first row of the conversation list.
  The phone composer is one row (`button.composer-add` with its three-item `"Add"` menu, a
  pill textarea at `>= 16 px` growing from 1 to 5 lines and capped to the shared `visualViewport`
  room from `web/lib/viewport.ts`, and `button.send-btn`, turning into `"Stop"` in place while
  the agent works and the box is empty), with `.ctx-chips` above the row only when focused,
  holding text, or carrying a selection and a centred 44 px `button.model-chip` line below
  hidden while the keyboard is up. When a press takes focus from the composer, the chips and
  sheet keep their place through the click. Across every form of the chat composer, Enter inserts
  a new line wherever `(any-pointer: fine)` does not match (with Send and `⌘`/`Ctrl`+Enter sending,
  `@` mention selection and IME composition preserved, and `.composer-hint` drawn only where a
  fine pointer matches). Every conversation keeps its own in-memory draft across sheet closes,
  conversation/agent switches, live redraws, rotation, and Duo unfolds. Unsent conversations
  appear as drafts in the conversation list. Text typed during a first send follows only the
  conversation that send creates. The send gives the selected draft its server ID in place or
  leaves the conversation on screen and adds the new one to the list. Failed sends put their text
  back in their own draft ahead of anything typed since, with one empty line between and the caret kept in place
  (`web/lib/chat.ts`). Thread request buttons now reuse Home's `askAnswerButtons()`
  and C8.9 redraw-hold/rest guard (`web/ui/today.ts`, `web/ui/home.ts`, `web/lib/redraw-hold.ts`).
  Also fixes two phone New sheet leftovers (upward drag selection no longer snaps back via
  `selectionchange`, and a failed send while no agent is available keeps its draft until an
  agent returns). The dock field focuses the composer and receives focus when chat closes.
  Open comments are available from More and from `"N open"` while commenting. More keeps
  `"Comments"` after all comments are resolved. The heading announces the open count and
  Close returns focus to the control that opened it. The two sheets and floating dock share
  keyboard measurements at any zoom. A leaving toast still takes taps and its Open action
  still works until the toast leaves. Add and Model open above their buttons on
  the Duo covers in Safari. The merged phone shell uses service worker cache `peers-shell-v23`.
- **Phone root screens on the shared Home, New sheet and command bar** (ADR 0025). Ordinary phones
  (`< 820 px`) and Safari on the iPhone Duo's browser modes without an owned column now use a
  five-place bottom tab bar (`Home`, `Team`, centre `New` button, `Files`, `Search`; collapsing to
  four places when no agents exist), the shared Home module (`web/ui/home.ts`) with full-width
  lead answer buttons, `"Your team"` strip (`"All N"`), and C8.9 answer/scroll protection, a
  flat urgency-sorted `Team` tab with `"All N"`, conditional `"Needs you N"`, and group filter
  chips, a bottom `New` sheet (`web/ui/newsheet.ts`, `web/lib/newsheet.ts`) to capture a note or ask
  any non-archived agent over the shared sending path — preserving open and closed drafts verbatim on
  send failure (treating a sheet with only spaces and line breaks as empty), keeping unsent failed
  messages on a persistent toast-independent list surfaced in `div.new-unsent` (`role="status"`,
  `"1 message was not sent"` / `"N messages were not sent"`, and a 44 px `"Put it back"` button
  above the textarea, without moving the caret or text) and with an attention dot (`span.tab-dot`,
  `"New, N not sent"`) on the centre `New` button until `"Put it back"` appends them in order after
  an empty line without replacing text, locking the `"Send to"` order while open, and keeping the
  action buttons fixed as a non-scrolling foot within `room - 24 px` (with measured compact layout
  and scrollable body keeping the caret line in view down to small landscape keyboard heights such as
  the Duo sideways cover in Safari, including when `div.new-unsent` is shown) — and the
  unified command bar as fullscreen phone Search with live 2-character `"In pages"` results (opening
  in place with `fade-in` on every screen without the horizontal `pop-in` slide). Also fixes three
  Home-module behaviors across all screens (holding redraws until touch scroll lifts and rests,
  keeping pinned lead order on `"Show N more"`, and clearing `"Sending…"` once the request leaves
  the list or after 5 s), removes the retired Home body, inline capture box, cover capture toggle,
  and legacy palette branch, and bumps the service worker shell cache to `peers-shell-v20`.
- **One-row page header across iPhone Duo postures** (ADR 0016). Every iPhone Duo position
  except the Safari-constrained upright cover (`coverRail === "none"`, which keeps the phone header)
  now shares the self-measuring C9.1 page header configured per posture by `pageHeaderFor()`: one
  row (`42 pt`) with a centred count-free level switch on sideways cover (plus round `button.space-state.short`
  with icon, count badge, and full screen-reader text) and laptop (`folded-l`, with 9.1 Space and
  marking controls in the bottom deck bar), and two rows (`44`/`50`/`46`/`44 pt` title row plus a
  `36 pt` full-width `div.level-row` with `"99+"` cap) on upright cover with column, open upright,
  open sideways, and book. Floating menus in Duo modes stay inside their owning area less `8 pt` at
  each end and scroll inside themselves when taller (so tall laptop More menus never cross the fold),
  and `coverCapsuleCount()` reads live computed sizes from `duo.css` at run time and omits the cover
  column's bottom capsule while marking when two places no longer fit between clearances. Every Duo
  header and laptop deck control delivers real hit-tested taps on at least `44 × 44 pt` (the level
  switch's extra target extends below into the first `8 pt` of the page, never up into the title
  row, and character art never blocks taps); the laptop deck bar self-measures with the 9.1
  right-side give-way steps, keeps `"Send N"` always in view, and fades any cut edge when scrolling;
  and outside the Duo `placeOverlayInDuo()` leaves every menu at its exact earlier position.
  Service worker cache bumped to `peers-shell-v21`.
- **Page history survives deletes for 30 days** (ADR 0024). Deleting a page (through Peers, by an
  agent, by a scan, or while stopped) now keeps its versions, blobs, and per-user seen marks for
  30 days in `vault_page_deleted` instead of wiping them immediately. Moves through Peers (files,
  folders, archive, and restore) refuse with `409` rather than landing on a kept deleted page
  (checking before renaming on disk and clearing any stale deleted row left on a living page in
  the same step); returning the same text clears the deleted entry with no extra version and keeps
  seen marks intact (including when a sync tool empties and refills a vault); moving a file on disk
  within 10 minutes transfers its history and seen marks automatically; 30-day expiry uses an index
  on `vault_user_seen(path)`, runs in 500-page batches (at most one at open, the rest per tick),
  pauses while the vault tracks no pages, and keeps a 30-day grace window in `vault_meta` across
  restarts when living pages return (writing the later of any already-remembered day and now so
  `history_pages_back_at` never moves backward, with the `"Pages are back…"` log naming the date
  that holds; on later prunes it is never moved if it lies ahead of the clock, the 30 days count
  from it, nothing is removed early, and one line per server start logs the day, kept count, and
  until-date); kept
  deleted pages stay listed, readable, and restorable even if a space or app is made in their
  folder since (and `createSpace` avoids folders holding kept deleted pages); and `peers serve`
  remembers each vault's real path and guards startup without ever modifying another state's files:
  a folder with its vault id skips scanning other states and makes no copy; states without `-wal`
  are read directly (read-only and immutable), states with `-wal` are read through a private `0700`
  temporary copy of `vault.db` and `vault.db-wal` (never `-shm`, always removed; cleaning stale
  `peers-guard-*` folders owned by this user and older than one hour before copying, validating
  the full 32-byte SQLite WAL header — magic, format version `3007000`, power-of-two page size
  512–65536 matching the main file, and 24-byte header checksum in the magic's byte order — on
  files longer than 32 bytes while treating 0–32 byte files as empty, cloning the two files where
  the file system can — APFS or Linux with reflinks — and copying them plainly elsewhere, and
  retrying up to five times with about 20, 40, 80, and 160 ms pauses when concurrent writes
  interfere) so committed WAL frames are seen while another server runs or after a crash, and
  states that cannot be copied or read count as **unknown** (on the plain copy, a state under
  constant heavy writing can stay busy through all five tries and refuse saying a running server
  is writing, though a real server's own writing did not cause that in 300 starts; a state unknown
  only because it kept changing reports that a running server is writing to it and to try starting
  again; a missing, read-only, or full temporary folder
  names the folder and the reason; damaged, no-permission, dangling-link, or locked-rollback states
  report `"could not be read"`; states naming another folder never count; `--new-vault` starts in
  every row; with `--state-dir` an unknown state refuses regardless of what a missing or id-less
  folder holds):

  | The vault folder | A state names this folder and holds living files, kept deleted pages or versions | A state is unknown | Otherwise |
  | --- | --- | --- | --- |
  | has its id | starts | starts | starts |
  | holds files, has no id | refuses, naming the count and `--new-vault` | starts | starts |
  | is empty or missing | refuses, naming the count and `--new-vault` | refuses, naming that state's folder and `--new-vault` | starts |

  Startup also refuses a dangling symlink for the vault folder (`"The vault folder is a link to a
  place that is not there: <path>"`) or `--state-dir` (`"The state folder is a link to a place that
  is not there: <path>"`) or an unreadable/file path before writing anything — nothing is created
  on refusal. Deleted page
  addresses show who deleted the page and when with "Bring back" (written non-replacing via hard
  link with a `wx` + `fsyncSync` fallback on disks without hard links such as exFAT, cleaning up
  partial writes and answering `409` on conflicts or a blocking parent file) and "History", the
  Files view gains a quiet "Recently deleted" list (sheet on phones, showing `"200+"` above 200
  and full 44 px touch targets across phone and iPhone Duo) with "Bring back" and "Delete for good",
  and History marks the first version after a delete with "Deleted `<time>`, made again". Also
  hardens file tracking, history, search, and front-page reads against symbolic links pointing
  outside the vault (`O_NOFOLLOW`).
- **Agent run log and usage tracking** (ADR 0023). Peers now records each finished agent run
  and its steps in `vault_runs` and `vault_run_steps` (storing only what each step was, never
  reasoning, tool/command output, diffs, or message text; scanning every stored non-vault-path
  text — including runtime `provider`, `model`, and step `kind` — through one
  linear-time secret-masking scanner in `src/vault/mask.ts` capped at the first line and 1,000
  characters before 120-character truncation (hashing each step's `item_id` to the first 16
  hexadecimal characters of its SHA-256, or `step-<seq>` when absent, rather than masking it);
  storing inside-vault paths and their step file
  names verbatim without masking while treating control-character paths as outside the vault;
  stripping error text from `stdout`/`stderr`/`output` onward (with linear-time trailing trimming)
  and redacting absolute paths in error messages; computing token totals as `input + output` from
  `turnTokenUsage` only;
  merging late usage or steps monotonically without letting partial reads alter reported runs;
  retrying runs stored without usage at 30 seconds and 5 minutes and revisiting waiting runs
  under 24 hours old during background catch-up; logging only error class and HTTP status on
  runtime read failures; aborting hanging runtime reads and clearing timers on stop; 30-day
  step retention and 400-day run retention). Finished replies gain a quiet expandable
  `button.run-line` (touch-sized wherever the pointer is coarse) showing steps, duration, and
  tokens (omitting tokens when unreported and appending `"or more"` when partial) that loads
  `ol.run-steps` in place with clickable vault page links; Agent Settings gains a "Use" card
  (today, 7 days, this month, accessible 30-day bar strip with visible bars for no-token active
  days, and latest 10 runs); Settings gains a "Use by agent" card; and unused `activity` state
  and pane tab placeholders are removed.

- **Indexed search with ranked results and jump-to-line** (ADR 0022). Search now uses a SQLite
  FTS5 index (`unicode61` with diacritic removal and 2/3-character prefix indexes) kept current on
  writes, deletes, and moves without reading files on queries. Results rank title and path matches
  above body matches via `bm25`, return up to 3 centered 160-character excerpts plus total hit
  count per file, search from 2 characters in the command palette with `"and N more in this page"`,
  and jump straight to the matching line.

- **Undo for notes and per-page history** (ADR 0021). Peers now keeps up to 20 versions of every
  Markdown, Org, and text file (up to 1 MB, outside app and space folders) inside its state
  folder, coalescing rapid edits by the same author within 10 minutes. Changed pages show an
  "Undo change" button beside the change marks (with a confirmation dialog and toast Undo), and
  the page's More menu gains a "History" list (a sheet on phones) to restore any earlier version.

- **Web Push notifications, app icon badge, and quiet hours** (ADR 0020). Peers now notifies
  paired devices via standard Web Push (RFC 8030, RFC 8291 `aes128gcm`, RFC 8292 VAPID, written
  with `node:crypto` and no new dependency) when an agent asks a question, needs approval, replies,
  or fails, with a 2-second burst window, per-user kind toggles, quiet hours (including overnight
  windows ending with a single summary when anything waits), Home-count app icon badges, seen
  notification cleanup, and a Notifications card in Settings.

- **Spaces and three levels** (ADR 0011). Give any folder or page agent a space ("Give this
  agent a space") to compile a live dashboard from its notes using Peers' shared kit
  (`_peers/kit.css` and `_peers/kit.js`), alongside two automatic triggers (update on note
  change and a weekly consistency check). A Space / Notes / Sources switch steps between levels;
  each card's `from …` label opens its "Where this comes from" trail down to note headings and
  cited sources; `Comment` pins feedback directly on cards with status tracked in the Comments
  tab; static checks surface stale cards and broken spaces (also on Home under "Your spaces"
  and "Needs you"); and Peers keeps the last 20 space versions with one-click rollback.

- **Soft crew redesign.** Every agent is drawn as a soft-toy character whose shape reflects
  its folder group and whose pose shows its state (`needs`, `working`, `replied`, `quiet`);
  Home leads with a headline count, capture to the Vault agent, up to three stage speech cards,
  Working now, Resting, and cards for changes, next actions, and coming runs; the sidebar
  defaults to a sortable Agents list with group filter chips and nested files under the selected
  agent; page tools sit in the header with a file-name source toggle; conversations gain a
  composer model/effort chip and an optional "Open in T3" link; a dedicated Tasks screen lists
  open tasks across pages; and phones use four bottom tabs (Home, Agents, Files, Search) with
  pushed screens and a bottom dock for asking and marking.

- **Apps in the vault** (ADR 0006). Any `.html` page, or a folder with a `peers.app.json`,
  opens as a web app in a sandboxed frame with an opaque origin: no cookies, no Peers API, and
  only the vault paths it lists. Its `_peers/peers.js` helper reads files, folder listings,
  parsed Markdown and Org pages, and tasks with deadlines, and follows changes. Sites it asks
  for stay blocked until the owner allows them. Agents are told how to build one, and the demo
  vault has a projects board.
- **App servers** (ADR 0007). A manifest's `server` (Python or Node) runs on demand once the
  owner allows it, under bubblewrap inside the container: its folder read-only, its `data/`
  folder writable, no access to the vault or Peers' state except through the data API. The
  app bar shows its state and output. The demo vault has an expense log with a Python server.
- `/api` refuses requests from opaque origins and other sites outright.

### Changed

- **Rooms is the design of Peers** (shell v62, ADR 0059). Home, Team, Tasks, Files, search,
  reading, pairing and usage are redrawn around one question at a time, and the earlier
  interface is gone. There is one palette for the app and for the spaces agents build. Overdue
  tasks say how late they are, the desktop sidebar fits about twice as many agents, and Org
  dates read as plain dates. The app loads as one script and one stylesheet, so a first visit on
  a phone is about four times faster than before. Notes, agents, settings and paired devices
  stay as they are. A tab that is still open needs one reload.

- **Pairing on restart.** After the first device pairs, restarting the
  vault prints the local address without creating another owner link.
  Use Settings or `peers pair` to add a device.

- Only an owner can directly change shared agent settings, defaults,
  triggers and memory. Members can still choose a model for their own conversation.
  Changing the model waits until the current turn finishes (ADR 0042).

- **Chat opens over the canvas on tablets.** At 820–1180 px the companion opens as a
  right-side drawer. On wider screens it opens in a column. Escape dismisses Team first,
  then the drawer, and keyboard focus stays out of covered panes.
- **Day and Night contrast.** Improved borders on comment and command controls, comment
  pins, live step text and answer buttons while they settle.

- **One sidebar on the open iPhone Duo** (ADR 0028). Team expands the rail into Agents and
  Files while the shared icons and toggle stay in place. A peek leaves the canvas in place,
  including in Book, where the sidebar and scrim stay in the left half. In open-horizontal,
  Tasks and Settings use a 310 pt column while chat is closed. Sidebar controls have painted
  44 pt touch targets. The service worker shell cache is now `peers-shell-v25`.

- **One desktop and tablet sidebar** (ADR 0026). Team expands the icon rail into Agents and Files
  at the same edge. The icons keep their places, a peek leaves the page in place, and pinning
  makes the sidebar a resizable column. The vault mark, name and Demo chip take taps over
  44 px of height. The lists keep their compact controls with a mouse. On a touch-first screen,
  folder buttons, section links, file More buttons, Archived and Recently deleted get 44 px
  boxes, and Files section heads stay 44 px tall. Agents and Files keep their scroll positions
  when switching between desktop and phone layouts. Picking an item from a peek returns focus
  to Team if the page leaves focus unset. A row's More button takes taps while visible. Home's cards scroll through the
  exposed window edges, including on the iPhone Duo open upright, open sideways, and both Book
  halves. In Laptop the top edge is exposed and the scroll area ends above the fold and deck.
  Service worker shell cache bumped to `peers-shell-v23`.

- **iPhone Duo Home and command bar** (ADR 0016). Every iPhone Duo position (except the Safari-constrained upright cover without an owned column) now renders the unified Home (`web/ui/home.ts`, root `div.today.home-v2`) driven by the pure `homeLayoutFor()` table and switches the palette (`web/ui/palette.ts`) to the three-mode command bar (Search, Ask Vault, Capture a note). Cover upright shows a lead request with full-width >= 48 pt answers above compact rows (where "Answer" promotes a question to lead and focuses its first answer, and tapping the column's needs face resets the lead to the first request) followed by a horizontally scrolling "Your team" face strip; cover sideways and laptop use a one-row head (headline and short date) and `54fr 46fr` two-column grid with inline lead answers and a four-row short team card without grey lines; open upright uses one column and open sideways switches between `58fr 42fr` and one column at 700 px canvas width (overlay team drawer on Home); and book splits Home cleanly across the fold with left column in the left half and command field plus right column in the right half, removing the four `duo-book-tabs` while opening Vault chat in the right half with a close button back to Home's right column. Cover "New" opens Capture mode (hidden when there is no vault agent), command bar key hints are omitted on the cover, chips stay on one scrolling row, keyboard-open keeps the field and first results visible, and folded command-bar veils dim only their own half without crossing the fold.

- **iPhone Duo rails, cover column, and laptop deck** (ADR 0016). Open-vertical (64 pt), open-horizontal (58 pt), and folded-book (58 pt, inside the left half) now share the crew rail (`web/ui/rail.ts`) with the vault mark, Home, Tasks, Search, Team, crew faces in urgency order (always keeping the vault's face visible) with `+N` overflow, and Settings, with tapping a face or a team panel row opening the agent's place and chat; folded-l's deck starts with Team and keeps the vault menu in the panel head; and the installed cover column never scrolls (dropping Search, then Files from the capsule when room is short) and shows 46 pt round buttons for New and the face of the agent of Home's first request with the headline count badge on Home/Team/Files, Back / agent face / More (including marking) on pages, Back to the page / New conversation in chat, one button sideways, and Home / Team / Files / Search in the capsule, with Settings moved to Home's head.

- **One-canvas desktop and tablet shell** (ADR 0019). Ordinary screens of 820 px and wider replace the three fixed columns with a 64 px left icon rail showing places and crew faces ordered by urgency, a team panel that is hidden, peeks or is pinned (pinned by default at 1440 px and wider), a companion pane that opens on demand or when an agent asks and otherwise floats as a bottom dock, a full-width canvas capped at 1280 px for wide views, and `⌘B` / `⌘J` / Escape shortcuts.

- **Agent pages on desktop and tablet**. In ordinary mode, an agent's page header fits in one 56 px row that measures itself and gives way in six ordered steps: folder path cut (`1a`) then hidden (`1`) while keeping the full path in `.page-who`'s accessible name (and app reads/network chips hidden at step `1` while More holds Permissions), Fresh state and running app server chip hidden (`2`) while stale/problems/crashed/unavailable stay, Version/Comment iconified and Send shortened (`3`) while keeping full screen-reader labels, agent name cut down to at least 64 px (`4`), owner character hidden (`5`), and note discard moved to "Discard N notes" in More with Undo (`6`). While the level switch stands in the row, it keeps its place centred in the row between two equal halves with 16 px gaps so clicking a level, a space turning stale or getting a problem, or notes arriving never moves the switch sideways: each side gives way inside its own half (`data-give-left` through `0, 1a, 1, 4, 5` and `data-give-right` through `0, 2, 3, 6`), while headers without a switch or with the switch in its own row use the unified `data-give` (`0..6`) order. Level switch counts over 99 draw as `"99+"` on every screen while keeping the whole number in the tab's accessible name (such as `"Notes 236"`). Below a canvas of 1048 px with a mouse (1010 px under a coarse pointer), or as a safeguard if either half cannot fit after its last step (staying out across all levels and states until the agent or canvas width changes), the same level-switch element moves into a full-width `div.level-row` below the header row (36 px mouse, 44 px coarse pointer) without rebuilding or dropping focus; under `(pointer: coarse)` every header control takes a real 44 by 44 px tap box with zero overlap, while mouse sizes match the original design. Space freshness/stale/problems states sit in a single button whose accessible name matches its text alongside a separate visually hidden live region, the header updates character poses in place and skips rebuilds/re-fits on resize, unrelated updates, or companion open, Markdown and Org notes show a sticky 200 px outline and cited-sources margin with `overscroll-behavior: contain` beside a 720 px card when the canvas is at least 1000 px wide, and spaces reserve bottom room for the floating companion dock through the existing kit message channel.

- **Two-column desktop and tablet Home**. Ordinary screens replace Home's stage, "More that needs you", "Working now", "Your spaces", and dashboard links with a container-queried `58fr 42fr` grid whose columns end together, compact "Needs you" request rows with inline answer buttons, and a "Your team" card ordered like the rail with live status lines, inline "Stop" for working agents, space stale tags, and a quiet-Home layout showing up to ten agents.

- **Unified desktop and tablet command bar**. Ordinary screens turn the `⌘K` palette into one 640 px command bar with Search, Ask Vault, and Capture a note modes (switched with Tab / Shift+Tab or chips), live debounced ranked "In pages" excerpts from two characters with stale-answer rejection, inline Actions rows (never auto-marked, while Enter waits for pending search results), failure recovery that reopens the bar with the typed text and mode (or offers "Put it back" on the error toast when the bar is already open), and a command field in Home's head ("Ask, capture or search", or "Search" with no vault agent) replacing the capture field; Home redraws preserve keyboard focus and in-progress mouse clicks across focus changes without sticking, "Show N more" focuses the first added row, and card heading buttons stand beside their headings.

- **A calmer, clearer interface.** Today opens with the date and a one-line summary, groups
  what needs you and what changed into lists, shows "all clear" when there is nothing, and
  lists agents by where they work, with a state only when something is happening. Archived
  agents fold away.
- The chat box is one field with @ and send inside it; an empty conversation offers a few
  starting points that fill the box without sending.
- The demo notice is one line, says it once, and can be closed (a small "Demo" pill stays).
- The phone's third tab is "Chat" with the agent's avatar; the sidebar's controls move to its
  top; rows are thumb-sized; agents list in one column.
- Toasts rise in and sink out and stack at most three; pages show a placeholder while they
  load and fade in once; tree rows have a "⋯" menu on hover; Settings is grouped into cards.
- The interface says "agent" everywhere (it said "bot" in places). Muted and amber text now
  meet 4.5:1 contrast. Motion is specified in docs/design/MOTION.md.

- Toasts are calmer in the night theme and show one at a time; your own messages line up
  with their time; note conversations are named by their first note; pane headers share one
  height and hairline; Org headings sit one size below the page title; search shows clean
  matches with the query in bold and leaves out apps' own files; an app's status sits in the
  page header; pen marks stay dark on PDFs and images at night.

### Fixed

- Safari no longer loses a click on a button whose label is refreshed while the mouse is down,
  and closing a menu gives the focus back to the button that opened it.
- A chat refresh that arrives late can no longer hide a newer reply.
  Working conversations share a single refresh timer. Home refreshes answered questions after a send finishes.
- Choosing an effort and opting in to future conversations while the provider
  is saving keeps the selected effort. The picker shows when a save is pending.
- The app checks the page version before changing tasks, including batches. Completing
  a task from a stale list could previously affect another task with the same name.
  Deleting a deeply nested Org heading now stops at its next sibling. An unfinished
  properties drawer no longer absorbs a later task.

- Preserve the page position when opening a menu during the entrance animation in WebKit.
  A comment that has lost its anchor must be placed again before sending. A comment on
  a passage can now recognise an agent's insertion immediately after it.

- Refreshing vault state keeps an open note's body, scroll and text selection. Point
  comments on narrow space cards stay inside the canvas.
- The command bar keeps Tab inside, announces the active result, keeps Team in place
  when its shortcuts are pressed inside the bar, and appends a failed send beneath any text already typed.
- Duo posture detection also listens for visual viewport resize, so the cover can settle
  after a window resize.

- Keep the server running if the vault folder disappears during a layout update, and
  release the bookkeeping for completed usage retries.

- **Comment layout on notes and the Duo**. Note pins clear the text and
  follow their blocks after edits. Closing a comment keeps your scroll and takes
  back only the movement that made room for the sheet. The upright Duo keeps the
  tapped block above the list. The keyboard sheet keeps the draft switch within
  reach. Pictures and PDF pages take ink once they load.

- A chat with another agent stays with that agent when the page under it updates. It keeps
  its conversation, your draft, the focus and the caret. A chat that follows the page still
  follows when you go to another page, and when the page gets a new owner.
- Files and Agents keep their own scroll positions when the sidebar changes form, including
  when you open or fold an iPhone Duo.
- Org tables that start with two separator lines keep every data row and have no header.
- A comment never moves to another place. When its words stand more than once on a page and
  the page changes before you send, the comment stays with its own place or says that the
  place is lost. It no longer goes to the other one.
- Pen and Eraser work as soon as a note redraws, including after a live edit or Send.
  Comment pins and change bars are positioned in the same render.
- Search announces an unanswered query once and offers **Try again** after both automatic
  attempts expire. API requests combine caller cancellation and deadlines in every browser.
  Only a request's own deadline produces "request timed out".
- The browser journey names a timed-out stage. Timing checks keep their elapsed-time
  limits, and seven benchmarks keep their original samples so first-use costs remain
  visible. Push burst tests advance a fake timer to check the exact deadline.
- Browser checks now wait for asynchronous conditions such as a space becoming stale.
  A timeout names the condition that failed to arrive.
- Phone search checks wait for the tab bar while images load. Morning Brief tap checks
  measure an attached button even when Home redraws during the check.
- Duo checks wait for each marked comment's reply and page redraw before drawing the
  next mark. They hold simulated capture failures until the recovery controls are open.
- The scanner's timing test measures its three input sizes in turns, so one slow moment
  meets all three. The sidebar's stage of the browser journey fails for each of the four
  faults a list's place can have. Comment checks draw on a picture or a PDF page only once
  it has loaded.
- WebKit reuses loaded agent faces when Home, Team, the sidebar or a conversation redraws. Each
  size stays sharp, and the app opens while pictures load.
- On a phone, closing New or chat now releases the page and returns focus even if the exit
  motion stops while the keyboard or screen changes. An explicit reopen during a close
  keeps the sheet and its draft. A page refresh that selects its owner leaves a chat close
  in progress. The sidebar cover, toasts, and line highlights also clear if their motion
  stalls.

- Home answer buttons now send only to the request whose button element was pressed at `pointerdown` (ignoring synthetic touch `mousedown`), rest for 500 ms at 60 % opacity (without disabling keyboard or screen-reader activation) whenever a redraw places or moves choices, and Home redraws across desktop, phone, and every iPhone Duo position (including the book's right half) wait until after the click runs, 350 ms after release with no click, or 1 s from press start.
- In lead-and-compact Home views, the lead request now stays the lead while it remains in the list (including when new requests arrive before it, when another answer completes in flight, or when pushed past the fourth slot, where it takes the fourth place), changing only on "Answer", the cover column face, leaving Home, or when the lead is gone.
- Home redraws now preserve scroll positions in the page, each iPhone Duo half, and the upright cover's team strip without jumping, and continue deferring redraws while a touch is down for native scrolling (bounded by 1 s).
- Home choice buttons now wrap long labels cleanly inside their button across desktop, phone, and every iPhone Duo position without cutting text with an ellipsis or overflowing their card.
- With reduced motion enabled, `.shimmer-text.working` lines now render as plain text in the working colour instead of an unclipped green gradient block.
- Answers in flight stay busy and disabled across live Home redraws, and the "Next actions" heading stays on one line on the sideways iPhone Duo cover.
- Closing vault chat on Home, Tasks or Settings now returns focus to the current route's rail button, and `⌘B` now runs only in ordinary mode (ignored on phones and iPhone Duo modes).
- Unreadable files and folders in the vault no longer stop Peers from starting; they are skipped,
  logged once per path, and picked up on the next scan once readable.
- Search caps queries at 16 words (and `/api/search` at 512 characters), short-circuits fallback
  scans on the first missing word or already-decided file, and matches hyphenated words as adjacent
  parts in order without FTS5.
- Stale page versions and search entries left behind by failed delete hooks are pruned at open once
  the vault folder has been read (never when the vault folder is missing or cannot be listed).
- Web Push notifications no longer re-send a failure after archiving and unarchiving its
  conversation, build each conversation view once per check (with check-scoped state-miss caching),
  drop retry entries for resolved items, and stop a user's check after the first item that fails
  transiently on every device.
- A page's title no longer shows twice when the page starts with the same heading.
- The chat box's hint no longer wraps and gets cut off.
- The pairing screen fits narrow phones.
- Between 820 and 1180 px wide, the page column was empty and the tree could not be opened.
- On a phone, selects no longer overflow their card, and "Hide chat" no longer shows where it
  does nothing.

## [0.1.0] - 2026-11-07

First version of Peers as a notes vault with agents, published to npm as `peers-vault`.

### Added

- **Folder agents and layouts** (ADR 0005). Any folder or single page can have an agent; the
  vault's `.peers/layout.json` says which, as path patterns, with paused, generated, hidden,
  inbox, archive and rules entries. PARA, one agent per top-level folder, and wiki are presets
  suggested on first open. Front pages (`index`, `README`, `main`, `Overview`, folder notes) open
  with their folder and name its agent.
- **Agents on an embedded T3** (ADR 0003): Claude Code or Codex, signed in with their own
  accounts from Settings; several conversations per agent; `@mentions`; conversations saved as
  text for other agents to read; memory in `.peers/agents/`; schedules and file triggers with
  loop guards.
- **One container for the whole backend** (ADR 0004): `peers up`, `down`, `status`, `logs`,
  `pair`, `login`, `build`, with Apple's `container` tool.
- **Pages**: a reading view for Markdown (Obsidian conventions) and Emacs Org (task states,
  priorities, tags, drawers, planning lines), images and PDFs; marks (select, pen, arrow) that
  become notes for the page's agent, with per-note outcomes; "changed since you last looked"
  marks on pages, in the tree and on Today.
- **Web app** (ADR 0002): plain TypeScript modules, day and night themes, a phone layout, an
  installable PWA, device pairing for HTTPS phone access.
