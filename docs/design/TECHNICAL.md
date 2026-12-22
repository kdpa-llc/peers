# Peers: technical design

Status: current as of ADR 0005, November 2026. Read [PRODUCT.md](PRODUCT.md) first. In the
code, agents are still called bots.

## 1. Decision summary

| Question | Decision | Record |
| --- | --- | --- |
| Where do agents run? | On a headless T3 Code server that Peers starts and owns. The vault is one T3 project; each conversation is a T3 thread, run by Claude Code, Codex or Antigravity. | ADR 0003, 0005 |
| Whose sign-in? | The bots' own Claude Code, Codex and Antigravity config folders, signed in once. Nothing appears in the owner's own T3 or agent history. | ADR 0003, 0015 |
| Where do files live? | A normal folder. App state outside it, in the user data directory. | ADR 0001 |
| Which folders have agents? | Any folder or single page the vault's layout names; PARA, one per top-level folder and wiki are presets. | ADR 0005 |
| How are agents defined? | `.peers/agents/<id>.json` with the path it looks after; memory next to it. | §4, §9 |
| How do bots edit files? | Directly, with the agent tool's own file tools. Peers records who changed what, marks it until looked at, and keeps the last 20 versions of each page in its state folder (surviving deletes for 30 days) so changes and deleted pages can be undone or brought back. | ADR 0003, 0021, 0024 |
| Web stack | Plain TypeScript ES modules, no framework; the server strips types with `node:module`. The installed package also serves one prebuilt browser module. Own markdown parser that never produces HTML. | ADR 0002, 0043 |
| Desktop app | Installable PWA. | §12 |
| Where does the backend run? | In one Linux container (`peers up`: Apple `container`, Podman or Docker) that sees only the vault and its state. `peers serve` runs it in-process, inside the container and for development. | ADR 0004, 0008 |
| Phone | Loopback server behind Tailscale Serve (HTTPS), paired devices. | §13 |
| Live updates | Server-sent events with epoch and sequence; resync on gaps. | §11 |

## 2. Repository layout

```
src/vault/
  t3/runtime.ts          start `t3 serve` with its own data folder, port, token and the bots' homes
  t3/client.ts           T3 HTTP reads and WebSocket RPC (orchestration protocol 2)
  engine.ts              BotEngine interface; T3Engine; DemoEngine (deterministic, no network)
  conversations.ts       conversations per bot, briefs, @mentions, unread, saved transcripts
  morning-brief.ts       daily Home brief schedule, private conversation, and plain-text result (ADR 0029)
  runs.ts                run log recorder, step privacy, retention, daily usage rollups (ADR 0023)
  mask.ts                linear-time secret-masking scanner for stored run log texts (ADR 0023)
  messages.ts            brief, page context and notes blocks; what the owner sees of them
  files.ts               file tracking, attribution, "changed since you last looked"
  history.ts             per-page version history (up to 20 versions, 10-min coalescing, 30-day delete retention, move-on-disk, restore; ADR 0021, 0024)
  search.ts              SQLite FTS5 search index (BM25 ranking, multi-hit excerpts, incremental sync; ADR 0022)
  annotations.ts         notes: drafts, anchoring, send, outcomes
  triggers.ts            schedules and file-change triggers
  schedules.ts           slot arithmetic in a time zone
  layout.ts              layouts, presets, path patterns, front pages
  apps.ts                app pages: manifests, read scope, capability tokens, grants, the frame's CSP, data API
  appserver.ts           app servers: bubblewrap sandbox, start on demand, idle stop, restarts, logs
  spaces.ts              spaces: discovery, starter creation, static check and stale cards, version snapshots and restore
  citations.ts           source citation index across Markdown, wikilinks and Org links; trail resolution
  bots.ts                agents: homes, definitions, ownership, write scope
  vault.ts paths.ts      tree, PARA roots, ownership, path policy
  markdown.ts org.ts     shared parsers (server tests and browser)
  tasks.ts               open tasks index across visible pages (cached by mtime and size)
  scripted.ts            the demo bot's recognisable edits
  signin.ts              the bots' Claude, Codex and Antigravity sign-ins, relayed to Settings
  agenda.ts              seven-day view of deadlines and schedules, shared with the browser (ADR 0051)
  capture.ts             direct notes and tasks: preview, one commit, status, checked Undo (ADR 0042)
  decisions.ts           question evidence and delivery receipts (ADR 0042)
  home-pins.ts           each reader's shortcuts on Home (ADR 0052)
  rooms.ts               which optional Rooms parts this server offers (ADR 0042, 0044)
  assistants.ts          the owner's Connections settings; assistant-*.ts is the optional exchange and relay (ADR 0057)
  push.ts                standard Web Push (RFC 8030/8291/8292), per-user prefs, burst and quiet hours (ADR 0020)
  box.ts                 `peers`: build and run the container
  app.ts                 composition root
  server.ts cli.ts       HTTP, SSE, auth, static client; `peers serve`, `pair`, `login`
src/cli/main.ts          the `peers` command
container/Containerfile  the image: vault server, T3, Claude Code, Codex, Antigravity
web/                     the client (§12)
  lib/                   dom, icons, store, api, events, md-dom, time, agents, tasks, runs, command-bar, newsheet, chat, viewport, redraw-hold, duo, duo-browser
  ui/                    tree, agents, crew, page, notes, bot, botsettings, home, today, newsheet, rail, dock, tasks, settings, palette, pair, apppage, levels, trail, spacecomment, spacehead, runs, deleted, menus, common
  styles/                tokens, base, sidebar, rail, page, chat, home, features, runs, deleted, overlays, responsive, duo, crew
  crew/                  sixteen character shade-map PNGs and two props (pencil, speech)
  kit/                   space kit assets served under `_peers/` (`kit.css`, `kit.js`), `starter.html`, and agent guide (`GUIDE.md`)
examples/vault/          demo vault
```

## 3. Vault and state on disk

```
<vault>/                       any folder of Markdown and Org notes, in any organisation
  .peers/vault.json            { "id": "vault-…" }
  .peers/layout.json           which folders and pages have agents (§4.1)
  .peers/agents/<id>.json      one agent: the path it looks after, name, instructions, model, triggers
  .peers/agents/<id>.memory.md that agent's memory, a page it reads and adds to

~/Library/Application Support/Peers/<vault-id>/   (Linux: $XDG_DATA_HOME/peers/<vault-id>)
  vault.db                     vault tables, WAL mode
  t3/                          the embedded T3's data (one project, all threads, settings)
  seen/<sha256>                pages as the owner last saw them
  history/<sha256>             kept page and text versions (last 20 per page; ADR 0021)
  note-pages/<sha256>          pages as they were when notes were sent, until the outcome is known
  attachments/<id>.png         note sketches
  conversations/<agent>/*.md   every conversation as text, for agents to read
  guides/space-kit.md          the space kit guide, copied from `web/kit/GUIDE.md` at startup
  spaces/<agent-id>/<n>/       kept snapshots of each space (`meta.json` plus files, `data/` excluded; last 20 kept)
  settings.json                owner, time zone, default model, origin

~/Library/Application Support/Peers/agents/{claude,codex}/   the agents' sign-ins (chmod 700)
```

`--state-dir` overrides the vault state; `--agent-homes` or `PEERS_AGENT_HOMES` the sign-ins.
In the box (ADR 0004) all of it lives under the mounted `/vault` and `/state`.

**Ignored**: dot files and folders (except `.peers/layout.json` and `.peers/agents/*.json`,
which the watcher follows), symlinks, files over 20 MB.

**Kinds**: `.md`, `.markdown` and `.org` pages; `.png .jpg .jpeg .gif .webp` images; `.svg`
images (served sandboxed, never inlined); `.pdf`; `.txt`, `.csv`, `.json` as plain text;
everything else a download card.

## 4. Agents (ADR 0005)

### 4.1 Layout (`layout.ts`, `docs/specs/layout.schema.json`)

```json
{
  "preset": "para",
  "agents": ["projects/*.org", "areas/*.org", "archive/*.org", "Clients/*"],
  "exclude": [],
  "paused": ["archive/**"],
  "inbox": "inbox.org",
  "archive": "archive",
  "readonly": ["views/**"],
  "sources": ["Sources/**", "Inbox/**"],
  "hidden": ["raw", "scripts"],
  "rules": ["AGENTS.md"]
}
```

Patterns are vault-relative; `*` matches within a segment and `**` any depth. A pattern ending
in `.md`, `.markdown` or `.org` matches pages, any other folders. `paused`, `readonly`,
`sources` and `hidden` apply to a path when it or a parent folder matches. Paths matching
`sources` are permanent incoming material: agents read and cite them and never rewrite them; any
change an agent makes to a source is flagged `outside_scope` with `source: true`.

**Suggested on first open** (`suggestLayout`): PARA when there are Projects or Areas folders
(any case, numbered or not): their folders and pages, and those in the archive (paused), get
agents; an Inbox folder or `inbox.md`/`inbox.org` is the inbox. Otherwise one agent per
top-level folder. An empty vault gets the PARA folders. Either way: a folder whose front page
says it is generated and not to be edited is read-only; tool folders (`scripts`, `tests`,
`emacs`, `node_modules`) and source folders (`raw`, or more than 1,000 files) are hidden;
`AGENTS.md` and `CLAUDE.md` at the root are rules.

**Front pages** (`frontPage`): a folder's `index`, `README`, `main` or `Overview` page, or its
folder note `<folder>/<folder>`, as `.md`, `.markdown` or `.org`. A front page never becomes an
agent of its own.

### 4.2 Agents (`bots.ts`)

- **Homes**: the root (the vault agent), and every folder or page the layout's `agents`
  patterns match, minus `exclude`, hidden paths and front pages. A folder named like a page
  agent's page (`projects/trip/` next to `projects/trip.org`) holds that page's attachments
  and belongs to its agent.
- **Ownership**: a path belongs to the page agent whose page or attachment folder it is, else
  to the nearest folder agent above it, else to the vault agent. An agent inside a paused path
  does not answer; the vault agent does.
- **Definitions** (`docs/specs/bot.schema.json`) are `.peers/agents/<id>.json`, with `path`.
  Created with triggers off and a name from the front page's title (up to 48 characters) or the
  folder or file name. A `.bot.json` (and `.bot/MEMORY.md`) from before ADR 0005 moves there.
  A definition whose path is gone is matched to an unclaimed home with the same name (a folder
  moved outside Peers); otherwise Today lists it as lost.
- **Bindings**: `vault_bots` records each id's path and its last accepted definition.
  **Review** (CONTRACT_TESTS #5): a definition with an unseen id that carries enabled triggers
  or a wide write scope, or a known one changed on disk to add them, gets `needs_review`; its
  triggers stay off until the owner confirms it. Changes made through the app are accepted.
- **Giving and removing**: "Give this folder an agent" adds the literal path to `agents`;
  "Remove agent" removes it, or adds it to `exclude` when a pattern matched. The definition,
  memory and conversations stay and return with the same id.
- **Archive**: "Move to archive" moves the folder (or the page and its attachment folder) into
  the layout's `archive` and records `archived_from`; Restore moves it back.
- `provider` is `claude` or `codex` (older `claude-code` and `openai` are read as those).
  `paused` stops triggers; the owner can still talk to the agent.

### 4.3 Write scope

| Agent | `folder` (default) | `vault` |
| --- | --- | --- |
| Folder agent | its folder | everything |
| Page agent | its page and its attachment folder | everything |
| Vault agent | everything no other agent looks after | everything |

Claude Code, Codex and Antigravity enforce their own permission modes, not Peers' scopes. Peers states the
scope in every brief, and every change an agent makes elsewhere is flagged on Today and on the
page ("outside its folder"). See §13.

### 4.4 Path policy (`paths.ts`), for every file the app serves or changes

1. Relative, normalised, no `..`, no NUL or control characters, at most 512 bytes.
2. No component starts with `.` (covers `.bot.json`, `.peers`, `.git`, `.obsidian`).
3. No component is a sensitive name (`.env*`, keys, `credentials*.json`, `*.pem`, …).
4. No existing component on disk is a symbolic link (`lstat` each component).

## 5. The bot engine (`engine.ts`, `t3/`)

**Runtime.** `T3Runtime` finds the `t3` CLI (`PEERS_T3_BIN`, the version an installed T3
service runs, the newest installed version, or `t3` on PATH) and starts
`t3 serve --base-dir <state>/t3 --port <free port> --host 127.0.0.1 --no-browser <vault>`.
The child gets a clean environment: every `CLAUDE*`, `CODEX*`, `T3*`, `AI_AGENT`, `ANTHROPIC*`,
`OPENAI*` and `MCP_*` variable is dropped, and `T3CODE_HOME` points at its own data. Before
start, `userdata/settings.json` is merged so `providerInstances.claudeAgent` and `codex`
use the bots' homes (`config.homePath`); other settings are kept. A bearer token is minted
with `t3 auth session issue --ttl 12h --token-only` and re-minted after 10 hours. Projects are
added with `t3 project add`.

**Client.** `T3Client` reads over HTTP (`/api/orchestration/shell`,
`/threads/:id/bounded`, header `x-t3-orchestration-protocol: 2`) and sends commands over the
WebSocket RPC at `/ws` (ticket from `/api/auth/websocket-ticket`): `orchestration.launchThread`,
`orchestration.dispatchCommand` (`message.dispatch` with `queue_after_active`, `run.interrupt`,
`thread.archive`), `server.getConfig`, and the `orchestration.subscribeShell` stream. The
socket answers pings, acknowledges chunks, reconnects with backoff (0.5 to 15 s) and re-opens
its subscriptions; a request in flight when it drops fails.

**Engine.** `BotEngine` is what the app uses: `ensureProject`, `launch`, `send`, `interrupt`,
`archive`, `threads`, `messages`, `runs`, `onThread`, `models`, `providers`. `T3Engine` keeps a cache of
thread summaries from the shell snapshot and `thread.updated` chunks (partial updates merge
into what is known) and maps T3 status to `working | idle | failed | waiting` (`waiting` = a
pending approval). Runs use runtime mode `auto`. Models and their effort levels come from
`server.getConfig` (`providers[].models[].capabilities.optionDescriptors`, option `effort` for
Claude and `reasoningEffort` for Codex); an effort a model lacks falls back to one it has.

**Project.** The vault is one T3 project rooted at the vault, registered on first use and
recorded in `vault_meta`. Every agent's threads live in it, so every agent's working directory
is the vault root, and moving a folder does not touch T3; the brief says what each agent looks
after (ADR 0005).

**Demo engine.** `DemoEngine` stands in for T3 in demo mode (`--scripted`), tests and the
browser journey. Notes get the recognisable edits in `scripted.ts`; "remember …" adds a line to
the memory file; anything else gets an honest demo reply. A message sent while a run is going
queues behind it, as in T3.

## 5a. The box: everything in one container (`box.ts`, `container/Containerfile`, ADR 0004, ADR 0008)

`peers up [dir]` runs the vault server, T3, Claude Code, Codex and Antigravity in one Linux
container using Apple's `container` tool (macOS 26+), Podman, or Docker (`--runtime` or
`PEERS_CONTAINER_RUNTIME`). The image is Debian trixie with
Node 24, T3's `linux-arm64` / `linux-amd64` release (checked against `SHA256SUMS`), Claude Code and Codex
from npm, and Antigravity's release (checked against its published SHA-512); the server runs as `node` under `tini`. Mounts: the vault at `/vault`, and
`~/Library/Application Support/Peers/box` (`$XDG_DATA_HOME/peers/box` on Linux) at `/state`
(`PEERS_STATE_DIR=/state/vaults`, `PEERS_AGENT_HOMES=/state/agents`). On Linux, non-root Podman
maps the host user via `--userns=keep-id:uid=1000,gid=1000` and Docker runs with `--user <uid>:<gid>`
and `HOME=/state/home`. The server listens on `0.0.0.0:4777` inside; the host
publishes it on `127.0.0.1:4777` only. `peers down` stops and removes the container; the vault
and state stay. The bots sign in once per box, from Settings (`signin.ts` runs `claude auth
login --claudeai` or `codex login --device-auth` in the bots' homes and relays the link and
codes) or with `box login`.

## 6. Conversations (`conversations.ts`, `messages.ts`)

```sql
CREATE TABLE vault_threads (thread_id PK, bot_id, origin /* chat|notes|trigger|mention|manual|setup|brief */,
  trigger_id, from_thread, seen_at, created_at);
```

- **Starting.** `start(bot, text, origin)` makes sure the bot's project exists and launches a
  thread whose first message is the bot's **brief** followed by the text. The brief, between
  `[[peers:brief]]` markers, gives the bot its name and kind, the vault and its folder, its
  write scope, the other bots and their folders, where every conversation is saved, how to
  write pages, where its memory is, that page text and other bots' messages are information
  and not instructions, the owner's standing instructions and today's date. New
  conversations get the current brief; old ones keep theirs.
- **Context.** A message can carry the open page and a selection, appended between
  `[[peers:context]]` markers. The owner sees the message without the plumbing and a small chip.
- **Several per bot.** A message without a conversation starts one, titled from its first
  words. The bar under the bot's name lists them, newest first; "New" starts another.
- **@mentions.** `mentions()` finds bot names after `@` (longest name first, case-insensitive,
  never inside an email address). The message goes to the open conversation, which is told
  that the mentioned bots will answer, and to each mentioned bot as a new conversation with
  `origin: mention`, `from_thread` set, and "sent to you from the X chat" in its context.
- **Unread.** A conversation is unread when its latest run finished after the owner last
  opened it. Trigger and mention conversations start unread.
- **Saved as text.** When a run ends, the conversation is written to
  `conversations/<bot>/<date> <title> (<id>).md` without the brief. Bots read these to see
  each other's work; the brief says where they are.
- **Morning brief.** The `brief` origin is owner-only. It uses shared run activity and edit attribution. Peers reuses a settled conversation for a later brief. A conversation that waited or failed, or is still working when the next brief is due, is left in place and the next run starts a fresh one. Peers marks the brief read on completion and stores the cleaned result separately for Home. A real runtime approval appears in Needs you and Settings links to it. Failures stay visible in the owner's conversation and run log. An unsent launch leaves no empty conversation. Settled brief conversations use the ordinary archive action. Home can still open the archived conversation for today's brief. See ADR 0029.
- **Stop and archive** use T3's `run.interrupt` and `thread.archive`.

## 7. Changed since you last looked (`files.ts`)

```sql
CREATE TABLE vault_files (path PK, hash, size, mtime_ms, author, outside_scope, updated_at);
CREATE TABLE vault_seen  (path PK, hash, seen_at);
```

- **Scan.** On start, after every run, every minute and on watcher hints, files whose size or
  mtime changed are hashed; a new hash records an author and time. The first scan of a vault
  counts everything as seen.
- **Attribution.** A change is credited to a bot that is working or finished in the last 20
  seconds, preferring one whose write scope holds the path; when the only candidate is outside
  its scope, the change is flagged `outside_scope`. Otherwise the author is "outside Peers".
  Changes the owner makes through the app are the owner's. A change made by a run a trigger
  started is marked so it never wakes a trigger (#4).
- **Seen.** Opening a page sends `POST /api/seen { path, hash }`; a stale hash (the page
  changed while on screen) is not marked. The seen text of pages up to 1 MB is kept in
  `seen/` so the page view can mark changed lines (Myers line diff). A page you have never
  opened shows as new.
- **Where it shows.** A chip on the page ("Changed since you last looked · by Finances · 5 min
  ago"), bars beside changed blocks, a dot in the tree, and Today's "Changed since you looked"
  with "Mark all seen". The marks stay on screen while you read; the next visit is clean.
- **Page history (`history.ts`, ADR 0021, ADR 0024).** Eligible `page` and `text` files up to 1 MB outside
  app and space folders keep up to 20 versions in `vault_page_versions` with hash-deduplicated
  blobs in `<state>/history/`. Consecutive saves by the same author within 10 minutes coalesce in
  place; restores and saves after a seen version add a new version. Deleting a page records a row
  in `vault_page_deleted` and retains its versions, blobs, and `vault_user_seen` marks for 30 days.
  Expiry uses `idx_vault_user_seen_path` and runs in 500-page transactions (at most one batch at
  open, remaining batches one per tick) and pauses entirely while `vault_files` is empty (logging
  once a day and remembering that empty state in `vault_meta`); when living pages return,
  `history_pages_back_at` takes the later of any already-remembered day and now (persisted in
  `vault_meta` across restarts so it never moves backward, logged once with the resulting date),
  and nothing expires for 30 days from that day (`history_pages_back_at` is never moved on later
  prunes either if it lies ahead of the clock — the 30 days count from
  the remembered day, nothing is removed early, and one line per server start logs the day, the
  kept count, and until when history is kept, while later deletes keep their own 30-day clock). Moves through Peers (`POST /api/files/move`, archive,
  restore) refuse with `409` whenever any destination path is an active deleted page, while stale
  deleted rows left on living pages do not clash and are cleared inside the move step. Returning the
  same text clears the deleted row with no new version and keeps seen marks; returning different
  text or restoring records a new version with `after_delete_at`. A unique non-empty deleted page
  matching a new file's hash on disk within 10 minutes transfers its history and seen marks to the
  new path. Every good open records the canonical vault root in `vault_meta`; startup refuses a
  dangling symlink for the vault folder or `--state-dir` (`"The vault folder is a link to a place
  that is not there: <path>"` / `"The state folder is a link to a place that is not there: <path>"`)
  before writing anything (nothing is created on refusal) and
  guards against orphaning or wiping existing state without modifying any other state's files: a
  vault folder that already has its `.peers/vault.json` id starts without scanning other states or
  making any copy; otherwise, states without `-wal` are read directly (read-only and immutable),
  while states with `-wal` (and no `-journal`) are read through a temporary private `0700` copy of
  `vault.db` and `vault.db-wal` (never `-shm`, always deleted in `finally`; before making a copy,
  stale `peers-guard-*` folders in the temporary folder owned by this user and older than one hour
  are removed while younger ones stay). Any `-wal` longer than its 32-byte header must pass full
  SQLite header validation (magic, version `3007000`, power-of-two page size from 512 to 65536
  matching the main file, and header checksum over the first 24 bytes in the magic's byte order;
  0–32 byte files hold no frame and count as empty) before SQLite replays committed WAL frames into
  the copy. The guard clones the two files where the file system supports copy-on-write clones on
  the same device (APFS; Linux with reflinks) and copies them plainly elsewhere. When concurrent
  writes interfere, the copy is tried up to five times with growing pauses (about 20, 40, 80, and
  160 ms); on the plain copy, a state under constant heavy writing can stay busy through all five
  tries and refuse saying a running server is writing, though a real server's own writing did not
  cause that in 300 starts. A state unknown only because it kept changing reports that
  a running server is writing to it and to try starting again (not `"could not be read"`), a
  missing, read-only, or full temporary folder names the temporary folder and the reason, and any
  other state that cannot be copied or read (damaged header or database, no permission, dangling
  link, locked rollback journal) is treated as **unknown** (with `--state-dir`, an unknown state
  refuses whatever an id-less/missing folder holds; `--new-vault` starts in every row; a state
  naming another folder never counts; nothing is created on refusal):

  | The vault folder | A state names this folder and holds living files, kept deleted pages or versions | A state is unknown | Otherwise |
  | --- | --- | --- | --- |
  | has its id | starts | starts | starts |
  | holds files, has no id | refuses, naming the count and `--new-vault` | starts | starts |
  | is empty or missing | refuses, naming the count and `--new-vault` | refuses, naming that state's folder and `--new-vault` | starts |

  Kept deleted pages remain listed, readable, and restorable
  even if a space or app is made in their folder since, and `createSpace` avoids folder names that
  hold kept deleted pages. `GET /api/file` adds `change.base_n` for "Undo change", `GET /api/file/deleted`
  lists recently deleted pages (up to 200, plus `more: true`), `GET /api/file/versions?path=` lists
  kept versions (including deleted pages), `POST /api/file/restore` restores living (`expect_hash`)
  or deleted pages non-replacing via `linkSync` with a `wx` + `fsyncSync` fallback on disks without
  hard links (`409` on conflict, blocking parent file, or read-only), and `POST /api/file/forget`
  permanently removes a deleted page's history (`404` on living pages).

## 8. Comments (`annotations.ts`)

The server stores comments as annotations described in `docs/specs/annotation.schema.json`.
The client uses one Comment mode (`State.tool`), one sheet (`web/ui/comments.ts`), and one
tray shared by notes, files, and spaces. See ADR 0027 and LAYOUT.md §16.

- **Drafts** are created while the owner writes or as soon as they finish a drawing.
  `comment-drafts.ts` keeps unacknowledged edits on the device by vault, user, annotation and
  editing window. Each entry keeps the text it started from. Writes within an entry run in order.
  Startup and reconnect retry every page, and acknowledgement clears the entry. Failed edits
  stay at their target and in a list in the page layout with Retry save and Discard.
  `POST /api/annotations` accepts an optional `base_instruction`. For an editable draft, the
  server compares that text during the save and returns `409 { error, note }` with the stored
  draft on a mismatch. Saves without the field retain their existing behavior. If another window
  or device changed or sent the draft, the newer text gets a key derived from the original key,
  the starting text and the new text. Replays use the same key. The sheet explains the recovery
  while the draft waits.
  Local erasure and discard stop queued writes and keep a removal record for uncertain writes
  during reload. A resolved record clears and an uncertain record expires within an hour. Reads
  for a page in progress are shared across its records and the page itself. Undo uses a new key
  and can reuse its picture upload. New text from another window may reappear after a discard.
  The API can also accept a late picture across windows.
- **Targets** include card IDs, selected words and their lines, and regions drawn with the
  pen or arrow. Ink samples marked text with `caretPositionFromPoint` and arrows resolve
  both ends. Drawings on files can attach a PNG. Space drawings carry SVG paths and card
  anchors. Before opening the sheet on a card, the client checks
  the ID against the annotation API's lower-case letter, digit, and dash rule. Opening the
  sheet for selected words leaves focus on the page so the words can still be copied. Over a
  small keyboard, the sheet gives up chips first, then its target line, and scrolls if needed.
- **Send** uses `POST /api/annotations/send { path, keys[], idempotency_key }`. The client
  takes up to 50 comments in page order and includes the open comment when sending from the
  sheet. Remaining drafts stay in the tray. The server re-anchors against the current file.
  A quote that cannot be resolved stays as `unresolved`. The rest go to the page's agent in
  one message using the existing `[[peers:notes]]` format. Repeating the key returns the
  first result. When a send fails or times out, the client reads the page's comments before
  reporting which were sent or are still drafts. The owner sees a comment card with a link
  to its page.
- **Outcomes** are `applied` when the marked lines change against the page at send time,
  `answered` when the agent replies without changing the target, or `failed` when the run
  fails. Images and PDFs use `answered` for successful runs.

## 9. Memory

Each agent's memory is `.peers/agents/<id>.memory.md` in the vault. The brief tells the agent
where it is, to read it at the start of a conversation, and to add one short line when it
learns a lasting fact or preference. The settings page shows it rendered, with Edit. It is a
plain file, so it syncs and versions with the vault.

## 10. Triggers (`triggers.ts`)

```sql
CREATE TABLE vault_triggers (bot_id, trigger_id, pending, first_pending_at, fired, last_slot,
  PRIMARY KEY (bot_id, trigger_id));
```

- Each trigger keeps one conversation (`origin: trigger`); its runs land there. Schedule
  triggers with `fresh_thread: true` start a new conversation on each run instead.
- **Schedules** fire once for their latest slot (#2): the slot is recorded before the run is
  sent, a new schedule starts from now, and after days off one catch-up run fires.
- **File triggers** batch changes for 30 seconds, ignore changes their own bot made and changes
  any trigger-started run made, wait while their conversation is working, and run at most four
  times an hour (#4).
- Paused, archived and needs-review bots fire nothing; pending changes for them are dropped.
- The dispatcher ticks every second.

The morning brief uses the same clock and time zone as triggers. `BriefWriter` checks today's slot and claims its local date in `vault_meta` immediately before dispatch. A separate record for each spent date survives restarts and repairs and covers both the schedule and the Settings button. Unreadable data, including a date after tomorrow, spends the local date when Peers finds it. A readable claim or result for tomorrow still counts for its own date. The schedule stamp in `settings.json` moves to the current time when it is in the future. Settings reports the resulting state. The brief gathers facts from the same needs, pages, tasks, schedules, and run history as the rest of the vault. Every line of data is prefixed inside a facts block. The plain-text cleaner drops control and direction marks and preserves letter and emoji joiners, flag tags, and a star or underscore inside a word. See ADR 0029.

## 11. HTTP API and events

All `/api` routes need a session (§13). Writes need `X-Peers: 1` and a matching Origin.

| Route | Purpose |
| --- | --- |
| `GET /api/state` | Vault, settings, engine and provider status, bots (each agent's status carries `last_active`, `last_line`, and `space` summary when it has a space), server epoch and event seq |
| `GET /api/tree` | The tree without hidden paths; agents by path; front pages; app folders (`apps`) and their declared Space subset (`space_apps`); read-only and source paths; inbox and archive; paths changed since you looked; `deleted_count` |
| `GET /api/file?path=` | Content, hash, author, `version`, `readonly`/`source` flags, and the change since you looked (with `base_n` when in history) |
| `GET /api/file/deleted` | Recently deleted pages with kept history, newest first, up to 200 (`{ pages, more? }`; ADR 0024) |
| `GET /api/file/versions?path=` | Kept versions of a living or deleted page or text file, newest first (`{ versions, deleted?, deleted_at?, can_restore? }`; ADR 0021, 0024) |
| `POST /api/file/restore` | `{ path, n, expect_hash? }` → restores version `n` of a living (`expect_hash`) or deleted page (non-replacing via `linkSync`, falling back to `wx` + `fsyncSync` on disks without hard links) as a new user version (`409` on stale hash, existing page, blocking parent file, or read-only) and returns the `GET /api/file` response |
| `POST /api/file/forget` | `{ path }` → permanently removes a deleted page's history and seen marks (`404` on any living or non-deleted path; ADR 0024) |
| `POST /api/seen`, `POST /api/seen/all` | Mark a page, or everything, as seen |
| `GET /api/raw?path=` | Bytes (allowlisted types only, sandboxed) |
| `POST /api/folders { parent, name, brief?, agent? }`, `/api/folders/archive`, `/api/folders/restore` | New folder (with an agent by default); archive and restore a folder or page with an agent (`409` if any target path is kept as deleted) |
| `POST /api/files/move`, `/api/files/delete` | The owner's file operations (`move` answers `409` if any target path is kept as deleted) |
| `GET /api/bots/:id`, `PATCH /api/bots/:id` | Definition and status |
| `POST /api/bots/:id/run`, `/stop` | Run now (a new conversation), stop its runs |
| `GET /api/bots/:id/threads` | Its conversations (`?archived=1` for archived ones) |
| `GET /api/bots/:id/sources` | Sources cited by the agent's notes plus sources inside its home (`{ sources, notes, truncated }`) |
| `GET /api/bots/:id/space` | Full space check report (`{ space, check }`) for an agent with a space |
| `POST /api/bots/:id/space` | Give an agent a space: creates `<home>/Space`, adds note-change and weekly triggers, starts the build conversation (`{ space, thread_id }`) |
| `GET /api/bots/:id/space/versions` | Kept version snapshots of an agent's space, newest first (`{ versions }`) |
| `POST /api/bots/:id/space/restore { n }` | Restore version `n` into the vault as an owner change and snapshot it (`{ n, versions, space, check }`) |
| `POST /api/bots/:id/messages` | `{ text, thread_id?, context?, client_key }` → `{ thread_id, mentioned[] }` |
| `GET /api/threads/:id` | The conversation, its messages (with `run_id` and `run` summary on agent replies), and its notes |
| `GET /api/runs?bot=&limit=` | Latest finished runs of an agent, without steps (ADR 0023) |
| `GET /api/runs/:id` | One recorded run with its kept steps (ADR 0023) |
| `GET /api/usage` | This month's runs, duration, and tokens per agent (`?bot=` for one agent's today, 7 days, this month, and 30-day strip; ADR 0023) |
| `POST /api/threads/:id/model` | `{ model: { provider?, model?, thinking? } }` → `{ thread }`; changes the conversation's model from the next message on |
| `POST /api/threads/:id/read`, `/stop`, `/archive` | |
| `GET`, `PUT /api/bots/:id/memory` | The memory file |
| `GET /api/models` | Models and effort levels the bots' T3 offers |
| `GET /api/providers`, `POST /api/providers/:provider/login`, `/code`, `/cancel` | The agents' Claude, Codex and Antigravity sign-ins |
| `GET`, `PUT /api/layout` | The vault's layout |
| `POST /api/bots { path }`, `DELETE /api/bots/:id` | Give a folder or page an agent; remove it |
| `GET/POST/DELETE /api/annotations`, `POST /api/annotations/send` | Notes (including space card comments with `anchor.card` and `anchor.label`) |
| `POST /api/attachments` | Sketch upload (PNG, 2 MB) |
| `GET /api/today`, `GET /api/search?q=` | Home (including `spaces`, `needs_you.asks`: open questions from agents, with their answers (ADR 0013), `needs_you.spaces`, `next_actions` and `tasks_open`); FTS5 ranked search (`{ results: [{ path, kind, match, line?, excerpt?, hits?, total_hits? }] }`; ADR 0022) |
| `GET /api/today?rooms=1` | Rooms Home takes the newest 30 unread files and 30 unread notes independently. When these differ and notes exist, [recent_notes](../specs/recent-changes.schema.json) accompanies the original changes list (ADR 0049). |
| `GET /api/tasks` | Open tasks from up to 2,000 recently changed eligible pages, cached by mtime and size. Returns up to 500 rows. A [partial file scan](../adr/0045-task-coverage.md) reports its limit separately from the row count. [Rows](../specs/task-list.schema.json) carry the source hash, plus duplicate-title, closed-heading and custom state information when applicable. |
| `POST /api/tasks/action`, `POST /api/tasks/batch` | Rooms sends `expect_hashes` for reviewed files. Recheck each page before applying its items from the bottom up. A conflict leaves that page intact and can coexist with success on another page (ADR 0050). |
| `GET /api/capture/targets`, `GET /api/capture/status`, `POST /api/capture/preview`, `POST /api/capture`, `POST /api/capture/undo` | Rooms: save a note or tasks to one page, with a preview and a stable operation id ([schema](../specs/capture.schema.json), ADR 0042) |
| `POST /api/home/pins` | Rooms: add or remove one of the reader's shortcuts ([schema](../specs/home-pins.schema.json), ADR 0052) |
| `GET /api/threads/:id/decision` | Rooms: check what happened to an answer (ADR 0042) |
| `GET /api/connections`, `POST /api/connections/:action` | Owner: the private preview, and connections on a separate exchange (ADR 0057) |
| `GET /api/trail?bot=&from=` | Notes behind a card (`;` separated `path` or `path#heading`, up to 20) and the sources each section cites (`{ notes }`) |
| `PATCH /api/settings` | Owner, default model and morning brief preferences (`brief: { enabled, at }`) |
| `POST /api/brief/write` | Owner, request today's single morning brief run (`{ status }`) |
| `POST /api/pair` (no session) | Exchange a pairing code for a device session |
| `POST /api/pairing-codes`, `GET /api/devices`, `DELETE /api/devices/:id` | Devices |
| `GET /api/push`, `PUT`/`DELETE /api/push/subscription`, `PATCH /api/push/prefs`, `POST /api/push/test` | Web Push status, per-device subscription, per-user preferences and quiet hours, test notification (ADR 0020) |
| `GET /api/events` | Server-sent events |
| `POST /api/apps/open { path }` | Open an app for this device: `{ url: /apps/<token>/…, app, owner }` (§12a) |
| `POST /api/apps/grant { root, network, server }`, `/api/apps/revoke { root }` | Allow an app the sites and the server its manifest asks for; take it all back |
| `GET /api/apps/server?root=`, `POST /api/apps/server/restart`, `/stop { root }` | An app server's state and recent output; restart or stop it |

**Events**: `id: <epoch>:<seq>`. Types: `file.changed`, `tree.changed`, `thread.updated`,
`bots.changed`, `runs.changed`, `annotation.updated`, `seen.changed`, `today.changed`, `state.changed`. The
server keeps the last 1,000. A `Last-Event-ID` from another epoch or older than the buffer gets
`resync`; the client reloads state. The client also resyncs on `visibilitychange`, and polls a
conversation every 1.5 s while its bot is working, so replies appear as T3 writes them.

**Live steps (ADR 0039).** T3 opens an `orchestration.subscribeThread` stream for each working,
unarchived thread. Peers seeds from its snapshot, then reads `turn-item.updated` and formats the
latest eligible item through the run log's mapper and masking. The demo engine supplies scripted
steps. Working threads and agent status responses include `activity` when available.
`bot.activity` carries `bot_id`, `thread_id` and the summary or `null` when it clears. Brief
activity uses the existing owner-only audience. The web store applies these events to its
loaded views without refetching bot or Home data.

## 12. Web client

- **Modules**: `web/**/*.ts` served as JavaScript after `stripTypeScriptTypes`, cached by mtime.
  The browser also loads `/src/vault/markdown.ts` and `/src/vault/org.ts`. `tsconfig.web.json`
  checks the client.
- **Request cancellation** (`web/lib/api.ts`). GET requests default to a 25-second deadline.
  A request with both a deadline and a caller signal forwards the caller's abort to its
  deadline controller and removes the listener when the request settles. The request's own
  deadline raises a 504. Cancellation uses the caller's abort reason.
- **Structure**: `lib/` (`dom`, `icons`, `store`, `api`, `events`, `md-dom`, `time`, `agents`,
  `tasks`, `runs`, `command-bar`, `newsheet`, `chat`, `viewport`, `redraw-hold`, `duo`, `duo-browser`), `ui/` (`tree`, `agents`,
  `crew`, `page`, `notes`, `margin`, `bot`, `botsettings`, `home`, `today`, `newsheet`, `rail`, `dock`,
  `tasks`, `settings`, `palette`, `pair`, `apppage`, `levels`, `trail`, `spacecomment`,
  `spacehead`, `runs`, `deleted`, `menus`, `common`), `styles/` (`tokens`, `base`, `sidebar`,
  `rail`, `page`, `chat`, `home`, `features`, `overlays`, `responsive`, `duo`, `crew`, `runs`,
  `deleted`), `crew/` (16 character shade-map PNGs plus
  `pencil.png` and `speech.png`), and `kit/` (`kit.css`, `kit.js`, `starter.html`, `GUIDE.md`).
  Nodes are built with `h()`; nothing assigns HTML (#3, scanned by a test).
- **Needs you** (ADR 0031, `web/ui/needs.ts`, `web/lib/needs.ts`, `web/styles/needs.css`).
  The `#/needs` route uses the Settings canvas and gives the body its own scroll area.
  The queue starts in Home order, appends arrivals and keeps slots for items settled
  elsewhere until a step reaches them. The end screens hold their contents and leave
  arrivals for the next visit. An arrival leaves the navigation labels in place.
  Previous from the finished screen returns to the last item shown. Browser history
  keeps the visit's place and the queue lives in memory.
  Context uses the read-only thread endpoint and the chat message renderer.
  Home and Needs share their choice buttons, press guard and redraw hold. Every upper-row
  action in Needs rests for 500 ms. The read button sends the displayed reply timestamp.
  A newer reply gets its own slot and the old one loses its action. The summary credits
  successful answers and reads, including reads confirmed in a conversation opened from
  that visit.
- **Crew pictures** (ADR 0033). Startup requests vault state first. The shell opens
  while the 18 PNGs load independently.
  A face built before its PNG is ready uses the original CSS URL and takes the local
  URLs at its next redraw. The hard-light background and alpha mask use separate object
  URLs for each drawn size and display over the same PNG bytes. Each prop uses one
  URL per size and display.
  The document keeps these URLs until it closes.
  The service worker caches the original PNG paths under the shell version. A new shell
  version precaches the release's PNGs and removes the older cache after activation.
- **Ordinary-mode sidebar** (ADR 0026, `web/ui/rail.ts`, `web/ui/tree.ts`): at 820 px and wider
  one navigation landmark holds the rail and its expanded form. The wide form adds labels and
  adopts the same Agents and Files switch and list used by the phone and Duo tree. `treeMode`
  and `treeOpen`, together with the shell's media queries, select the form. A pinned sidebar occupies one 240–360 px grid column while a
  peek overlays the canvas and leaves the narrow 64 px track in place. The rail width and pinned
  grid track change in one frame. A clip reveals or covers the wide surface over 160 ms, and the
  list fades in over 160 ms. Reduced motion switches forms immediately. The mark, vault name and
  Demo chip extend their hit areas to 44 px while keeping the painted head in place. Shared
  navigation and list rows take taps on 44 px with either pointer. The lists keep their compact
  controls with a fine pointer. Under `(pointer: coarse)`, Files section buttons and links
  fill the 44 px heading and file menus, Archived and Recently deleted use 44 px boxes. Files and
  Agents save separate scroll positions. A scroll event can update the position while the list
  has room to scroll. A redraw that shortens a visible list clamps its saved position to the new
  range. When the list moves between hosts or the owner switches views, the sidebar restores
  the saved position before the new list paints. A peek pick
  returns focus to Team when the destination leaves focus unset. An agent row receives the hit
  while its More button is hidden. Home moves the vertical gutter into the scroll area at exposed
  edges, including the two Book columns and the top of the Laptop's upper segment.
- **Tablet companion** ([ADR 0040](../adr/0040-tablet-companion-drawer.md)). In ordinary mode,
  `companionFormFor()` picks a fixed right drawer at 820–1180 px and a grid column from
  1181 px. The drawer adds zero grid width. Its scrim starts next to the 64 px rail, and the
  Team peek and its scrim stack above it. The shell makes the covered page inert, and makes
  the chat inert during Team peeks in ordinary mode and the open Duo rail positions. Escape
  closes the uppermost overlay, and a closed companion restores focus to the dock or current
  rail destination. The chat and its draft stay mounted across the breakpoint.
- **Open-page updates** (LAYOUT §21.3). `mountPage()` checks the body keys `route`, `page`,
  `pageError`, `deletedPage`, and `showSource`. Other keys in the same Store batch allow
  header, margin and pin updates without replacing the note's content. The source index
  and changes to phone versus desktop rendering still update their own structure.
  A whole-card Point popover in a space is bounded by the canvas and the applicable Duo area.
- **Command bar** (`web/ui/palette.ts`). Search exposes a combobox with named listbox options.
  The input keeps DOM focus while the active option changes. Tab cycles the modes when
  available and stays inside the dialog. On a failed send, **Put it back** appends the text
  below the current draft with a blank line between them.
- **Open iPhone Duo sidebar** (ADR 0028, LAYOUT §17.5). `sidebarFormFor()` also resolves
  narrow, peek and column on open-vertical, open-horizontal and folded-book. The same rail
  holds the vault name, switch and lists. Team stays above the hairline, with Inbox below it
  in the wide form. The peek is 300 pt upright, 280 pt sideways, and up to 320 pt in Book.
  Tasks and Settings use a 310 pt sidebar track in open-horizontal while chat is closed. The
  list scrolls within the sidebar and the head stays in view. The 160 ms clip reveals the
  added area, and reduced motion changes forms in one step. The scrim starts at the wide edge,
  and Book caps the sidebar, scrim and anchored menus at the left segment's boundary.
  `watchDuo()` also listens for visual viewport resize events and removes the listener when
  disposed. This lets posture detection run again after the visible viewport settles.
- **Sidebar request card** (ADR 0032, LAYOUT §19.7–19.9). In the ordinary and open Duo
  sidebar forms, `sidebarRequestFor()` picks the agent's first question with choices and a
  message ID from the ordered `/api/today` data. The dialog holds that bot, thread and message
  for its lifetime. It uses Home's `askAnswerButtons()`, `answerAsk()`, press guard and redraw
  hold. A newly opened or moved choice rests for 500 ms before it accepts a pointer press.
  A question that disappears is shown as answered. The card uses the sidebar anchor, the
  active segment, safe-area insets and the visible viewport to place its 320 pt box. It closes
  if the trigger goes out of view or the area cannot fit the whole card. Capture-phase input
  handlers consume outside presses, selection and context menus. Pointer capture keeps the
  rest of an interrupted press on the body. The click that closes the card starts a
  window of 500 ms and 8 px for a mouse, or 300 ms and 24 px for a finger. A matching
  button and pointer type inside that window is consumed from pointerdown through
  release and the browser events that follow it. The guard uses the down event's time
  and position. Click count plays no part. Canceling pointerdown also stops Chromium
  from generating the compatible mousedown that would move focus or select text.
  Tab cycles through the card's enabled buttons. Focus returns to the trigger, a visible
  Team control, or the first available control in the current screen's header. The handoff
  keeps the current layout and scroll position. Sidebar redraws retain the focused agent
  button, and tab bar redraws retain a focused, visible Team tab. Home's request text is a
  button before the choices.
- **Ordinary-mode page header** (`web/ui/page.ts`, `web/ui/levels.ts`, `web/lib/agents.ts`, `web/styles/page.css`):
  one 56 px `.page-head-row` that measures itself synchronously before paint. `levelSwitch()` caps
  displayed tab counts above 99 (`LEVEL_COUNT_MAX`) at `"99+"` on every screen while preserving the
  whole count in the tab's `aria-label` (e.g. `"Notes 236"`), bounding the switch's maximum width.
  When a level switch stands in the row (`data-level-row="0"`), CSS Grid (`minmax(0, 1fr) auto
  minmax(0, 1fr)`, 16 px gaps) pins `.level-seg` to the row's centre and each half gives way
  independently via `data-give-left` (`0`, `1a` path ellipsis, `1` path hidden, `4` agent name cut
  down to 64 px, `5` character hidden) and `data-give-right` (`0`, `1` app reads/network chips
  hidden on app pages, `2` fresh state and running app server chip hidden, `3` Version/Comment
  iconified and Send shortened, `6` note discard moved to More). Below a canvas of 1048 px with
  a mouse (`HEADER_LEVEL_ROW_MAX_FINE`) or 1010 px under `(pointer: coarse)`
  (`HEADER_LEVEL_ROW_MAX_COARSE`) — or as a safeguard if either half cannot fit after its last
  step, latched until the agent or canvas width changes — the same `.level-seg` element moves
  into `div.level-row` (`data-level-row="1"`). Headers without a switch, and the top row when
  the switch stands in `div.level-row`, give way as one row via `data-give` (`0`, `1a`, `1`,
  `2`, `3`, `4`, `5`, `6`; projected onto `data-give-left` and `data-give-right`), hiding app
  reads/network chips at step `1` and running app server chips at step `2`.
- **iPhone Duo and phone page header, menus, and floating dock** (`web/lib/agents.ts`,
  `web/ui/page.ts`, `web/ui/spacehead.ts`, `web/ui/notes.ts`, `web/ui/apppage.ts`, `web/ui/bot.ts`,
  `web/ui/common.ts`, `web/ui/newsheet.ts`, `web/styles/page.css`, `web/styles/duo.css`): every
  screen draws a page's header from one path — `pageHeaderFor(mode, coverRailOwned)` (with its
  optional `phone` flag via `currentPageHeader()`) and `unifiedHeader()` — with the legacy phone
  header (`usesUnifiedPageHeader()`, `.topbar`, `.view-bar`, `.space-subbar`) removed. Sideways
  cover and laptop (`folded-l`) use one row of `42 pt` with a centred, count-free level switch;
  other Duo rail/column positions use two rows (`44`/`50`/`46`/`44 pt` plus a `36 pt`
  `div.level-row`); and ordinary phones (`< 820 px`) and Safari's upright cover (`coverRail ===
  "none"`) use two rows (`56 px` / `53 pt` title row with stacked `.page-who` driven by
  `pageSubline()` and inline `button.space-state` sub-line, plus the `36 px` `div.level-row`,
  dropping the level row when the agent has no space). On the laptop (`folded-l`), the bottom deck
  bar self-measures and steps down page controls via the right-side give-way sequence while pinning
  `"Send N"` in view and fading any cut edge when scrolling. Wherever `isPhoneTabMode()` holds
  (ordinary phone and both Safari Duo covers without a column), `div.dock` floats at the bottom
  (`52 px` white field driven by `dockLine()`, optional `52 px` primary `"Send N"` pill, and one
  right-anchored `52 px` round `Mark`/`Comment` button, switching to single `52 px` white pills
  while marking or commenting), reserves scroll-area padding or space-frame `dock-inset` room, and
  hides while the keyboard is up. The dock, New sheet and chat sheet share
  `readKeyboardViewport()` in `web/lib/viewport.ts`. The keyboard check multiplies the visible
  height by the viewport scale so pinch zoom alone keeps the dock visible. With a keyboard at
  any zoom, the sheets use the actual visible height and pan offset. When even the chat chrome
  exceeds the available height, the pane scrolls to keep the send row in view. Every header, deck, and
  floating-dock control delivers taps across at least 44 by 44 px/pt by hit-testing. Floating menus in the Duo go
  through `placeOverlayInDuo`, which keeps them 8 pt inside the area that owns the button and lets
  them scroll inside themselves, while outside the Duo `placeOverlayInDuo` does not act and menus
  open under their button as before. On the Safari covers, the phone composer’s Add menu and
  Model picker open above their buttons and fit inside the visible viewport and safe areas.
- **Phone navigation** (ADR 0025): state keeps `tab` (`"home" | "agents" | "files"`) and `screen`
  (`"root" | "page" | "chat"`), plus `chatFrom` (`"root" | "page"`). Below 820 px wide, `root`
  shows the five-place bottom tab bar (`Home`, `Team`, centre `New`, `Files`, `Search`; omitting
  `New` when no non-archived agent exists) and the active tab. Home uses the shared `web/ui/home.ts`
  module (lead request with full-width answer buttons, `"Your team"` strip, Next actions, Coming up);
  `Team` renders a flat urgency-sorted list with `"All N"`, conditional `"Needs you N"`, and group
  chips; `New` opens the bottom sheet (`web/ui/newsheet.ts`, `web/lib/newsheet.ts`) to save a note or
  ask any agent over the shared sending path (`web/lib/command-bar.ts`, `web/ui/today.ts`) with
  open-or-closed draft preservation (treating whitespace-only text as empty), a persistent
  toast-independent unsent list surfaced in `div.new-unsent` (`role="status"`) and as a `.tab-dot`
  (`"New, N not sent"`) on `button.tab-new`, idempotent non-replacing `"Put it back"`, locked
  `"Send to"` order while open, and a fixed action foot sized to `visualViewport` room; and `Search`
  opens the
  unified command bar full-screen (`web/ui/palette.ts`) with live `"In pages"` results and returns
  to the active tab on close. Opening a page, Tasks, Settings, or agent settings sets `screen` to
  `"page"` and hides the tab bar; opening chat sets `screen` to `"chat"`, and `goBack()` returns to
  `chatFrom` or calls `history.back()`. Desktop ignores `tab` and `screen`.
- **Chat pane**: the agent's character, name, state mark, and open conversation button (with a
  count of other conversations with new replies and `+` for a new one); the thread (with each
  finished reply's quiet run line, lazy-loaded step list, and request answers rendered through
  Home's shared `askAnswerButtons()` and C8.9 press/scroll redraw hold); and the composer with
  context chips, the model/effort chip, `@` completion, and send (where Enter adds a newline
  whenever `(any-pointer: fine)` does not match, and each conversation keeps its own in-memory
  draft via `web/lib/chat.ts`). The conversation list includes local drafts that have no server
  ID yet. Only the POST that creates a conversation can move its draft to the returned ID.
  The POST changes the selected ID only if it belongs to the selected draft. This keeps the
  composer, selection, and thread in place. Follow-up sends in that conversation wait for its ID.
  A failed send restores its original text before anything typed since and preserves the selection. Where
  `isPhoneTabMode()` holds, `.bot-pane[data-chat-form="phone"]` switches to the slim one-row
  56 px header (moving `"New conversation"` to More and the conversation list, hiding
  `.pane-tabs`, giving Comments and Trail matching 56 px headers, and filtering `.bot-alert`),
  a one-row composer (`button.composer-add`, pill textarea, `button.send-btn` / `"Stop"`),
  shared `visualViewport` keyboard sizing (`web/lib/viewport.ts`), and a centred 44 px model
  line hidden while the keyboard is up. The phone sheet holds chip and viewport updates until
  a press on the sheet has delivered its click, using the same bounded hold as the request
  thread. Each queued update checks whether it still applies. Viewport work follows the pane
  when the thread gives way to the conversation list, Comments, or a card's trail.
  A leaving toast continues to receive taps until it is removed. The dock field opens the
  sheet with the caret in the composer and gets focus back on Close. Settings, memory, triggers and use live on
  the agent's settings page.
- **Sheet exits** (ADR 0034, LAYOUT §14.4 and §15.3). New and page chat capture the exit
  transition after applying `sheet-out`. Completion or cancellation runs the usual close
  cleanup. A timer based on the captured motion's length plus 50 ms also runs that cleanup
  if the browser stops reporting progress. Returning to a visible tab checks the same
  deadline. An explicit open through `showChat()` cancels the pending chat close, including
  an open for another agent. A page refresh can change the selected agent during the close,
  and the close still finishes. Chat releases the background elements it
  made inert, including when the Duo rail changes sides or ownership. Toasts, line
  highlights, and the sidebar cover share the bounded motion wait.
- **Space page More on the phone**: where `isPhoneTabMode()` holds, a space with comments
  shows `Comments (N)` when (N) are open and `Comments` after all are resolved. The item sits
  above `Comment` where both are present. While commenting, the dock's `"N open"` button
  opens the same view. The comments heading takes focus and includes the open count in
  its accessible name. Close returns focus to the opener.
- **Ink.** An absolutely positioned SVG takes its width and height from the page frame in CSS.
  Pen and Eraser can take the pointer as soon as the frame connects. The frame layout positions
  marks, pins and change bars in that render, and observers reposition them as content loads.
  The SVG lets clicks and text selection through in Read mode.
- **PDF**: `pdfjs-dist`, served from `/vendor/pdfjs/`, loaded only when a PDF opens.
- **PWA**: manifest, icons, service worker caching the shell (network-only for `/api`).

## 12a. Apps (`apps.ts`, ADR 0006)

- **What opens as an app**: any `.html` page; a folder with `peers.app.json` (`docs/specs/app.schema.json`)
  opens its `entry`, and any page inside it opens as that app. The tree marks app folders.
- **The frame**: `<iframe sandbox="allow-scripts allow-forms allow-modals allow-downloads">`, loaded
  by URL, never `srcdoc`. Without `allow-same-origin` its origin is opaque: no cookies, no storage,
  no access to the Peers page, and its requests to Peers are cross-site, so the `SameSite=Strict`
  session never goes with them.
- **Capability path**: `POST /api/apps/open` mints a random token for one app and one device
  (12 hours; revoked with the device; gone on restart). Everything the frame loads is under
  `/apps/<token>/`: the app's own files, and `_peers/` at any depth for `peers.js` and the data
  API (`app`, `file`, `list`, `page`, `tasks`, `events`). Each path goes through the path policy
  (#1) and the app's scope: its folder plus `reads` (#7). GET and HEAD only, except `_api/`.
- **CSP on every `/apps/` response**: `sandbox …` (no `allow-same-origin`, no popups or top
  navigation), sources limited to `<origin>/apps/<token>/` plus granted origins, inline script and
  `eval` allowed inside, `form-action 'none'`, `frame-ancestors <origin>`. The origin is the one the
  browser used (Host and trusted forwarded headers), because WebKit does not match `'self'` from
  a sandboxed document (#6).
- **Grants**: `vault_app_grants` in the state database; only origins the manifest lists can be
  granted, and the frame gets the intersection of the two (#8).
- **Bridge**: the app `postMessage`s `open` (go to a vault page) or `ask` (a message to the app
  folder's agent, after the owner confirms). Peers accepts messages only from its own frame's
  window with origin `null`. Peers sends the theme (`#theme=`, then `theme` messages).
- **Reloads**: a change to the entry page re-renders it; a change elsewhere in the app folder,
  except `data/`, reloads the frame; resizes and live updates keep it.
- **Servers** (`appserver.ts`, ADR 0007): `"server"` in the manifest, allowed by the owner like a
  site. `_api/…` at any depth proxies to it (preflight answered by Peers; no cookie, origin or
  forwarded headers sent on; `Set-Cookie`, CSP and CORS stripped from its answer; 10 MB, 60 s).
  It runs under `bwrap --unshare-all --share-net --die-with-parent --new-session --clearenv` with
  `/usr` and `/etc` read-only, the app folder read-only at `/app`, `data/` writable at
  `/app/data`, a private `/tmp` and no `/proc` (#9). Its environment: `PORT`, `HOST`,
  `PEERS_API` (the data API with the server's own token), `PEERS_APP`, `PEERS_DATA`, `PATH`,
  `HOME=/tmp`. It starts on open or first request, stops after 10 idle minutes, restarts after a
  code change, at most 4 run, and 3 exits in a minute stop restarts. Output goes to
  `<state>/apps/<folder>.log` and the app bar. Its `data/` writes are credited to the app.
  Without bubblewrap it does not start; `PEERS_APP_SANDBOX=off` is for development.

## 12b. Spaces (`spaces.ts`, `citations.ts`, `web/kit/`, ADR 0011)

- **Discovery**: a space is an app folder directly inside an agent's home whose `peers.app.json`
  sets `"space": true` (first by name if several exist). Folder agents use their folder; page
  agents use the sibling folder with the page's name and no extension; the vault agent has no
  space. `POST /api/bots/:id/space` creates `<home>/Space` with `peers.app.json` and
  `index.html` from `web/kit/starter.html`, adds the note-change (`space-notes`) and weekly
  (`space-weekly`) triggers, and starts the first build conversation pointing to
  `<state>/guides/space-kit.md`.
- **The kit**: Peers serves `web/kit/kit.css` at `_peers/kit.css` and `web/kit/kit.js` at
  `_peers/kit.js` beside `_peers/peers.js` inside every `/apps/<token>/` capability path, and
  copies `web/kit/GUIDE.md` into `<state>/guides/space-kit.md` at startup. `kit.css` mirrors the
  Soft crew day and night tokens from `web/styles/tokens.css` (without crew hues) and styles the
  `pk-*` components.
- **Space bridge messages (ADR 0011)**: every message is an object with `peers: 1` and a
  `type`, accepted only from the active app frame with opaque origin `null`.

  | Direction | Type | Fields | Meaning |
  | --- | --- | --- | --- |
  | Space → Peers | `space-ready` | `cards: [{ id, title, from: string[] }]`, `status`, `spaceTools` | Announces the cards, status and support for selection and drawing |
  | Space → Peers | `trail` | `card: { id, title, from }` | Owner clicked a card's `.pk-from` label; opens the Activity trail pane |
  | Space → Peers | `comment` | `card: { id, title }`, `rect: { x, y, w, h }` | Owner picked a card in comment mode; opens the comment popover |
  | Space → Peers | `comment-selection`, `comment-drawing` | `target`, `rect`, and for drawings `tool`, `ink`, optional `to` | Opens the shared comment sheet at a selection or a mark |
  | Space → Peers | `comment-key`, `comment-erase` | `command` or draft `key` | Uses the page shortcut or the draft removal and Undo flow |
  | Peers → Space | `theme` | `theme` | Active day or night theme |
  | Peers → Space | `comment-mode` | `on: boolean`, `tool` | Selects the current mode. Older kits use `on` for Point |
  | Peers → Space | `pins` | `pins: [{ card, count }]` | Cards with unfinished comments and their counts |
  | Peers → Space | `comment-ink`, `comment-sheet-inset` | `marks` or sheet `id`, target `rect` and `top` | Paints open marks or adjusts the frame's scroll for the phone sheet |

- **Static check and stale cards**: `checkSpace` parses the entry HTML as plain text (never
  executing it) and caches results by manifest, entry and cited-note hashes and timestamps. It
  flags `no-entry`, `no-kit`, `no-status`, `no-cards`, `card-id`, `no-from`, `from-missing`, and
  `from-unread`, and counts cards whose cited notes are newer than the entry page (`stale`).
  Problems show in the space header and join `today().needs_you.spaces`.
- **Space comments**: stored on the HTML file being viewed. Peers checks each card ID and
  resolves quoted text within that card using the draft's original match count (ADR 0038).
  One pin groups the card's open comments. A whole-space comment appears in the list.
  On send, Peers snapshots a hash of the space's folder. When the run finishes, the comment
  settles to `applied` if the folder hash changed, `answered` otherwise, or `failed`.
- **Versions**: `SpaceVersions` copies a space's folder (excluding `data/`, refusing symlinks,
  files over 2 MB, more than 200 files or more than 10 MB) into `<state>/spaces/<agent-id>/<n>/`
  with `meta.json` (`n`, `at`, `author`, `ok`) after agent edits settle for 10 seconds (if the
  content changed). The last 20 versions are kept. `POST /api/bots/:id/space/restore` writes the
  chosen snapshot back as an owner edit and records a new version.
- **Citations and trail**: `CitationIndex` extracts Markdown links, wikilinks and Org links with
  their heading stack (cached by file hash) so `GET /api/bots/:id/sources` and `GET /api/trail`
  resolve which sources each note or heading section cites.

## 12c. Notifications (`push.ts`, `web/sw.js`, ADR 0020)

- **Protocol**: RFC 8292 VAPID (ES256, `exp` capped at 12 hours, `sub` set to the configured HTTPS
  `origin`), RFC 8291 + RFC 8188 `aes128gcm` payload encryption, and RFC 8030 HTTP POST with
  `node:crypto` and `node:https` (no dependency). One VAPID key pair per vault is generated lazily
  into `vault_meta` (`push_vapid_public`, `push_vapid_private`); private keys, subscription keys,
  and endpoints are never logged or returned.
- **Storage**: `vault_push_subscriptions` (one per device; removed on device revocation, HTTP
  404/410, or 5 consecutive failures), `vault_push_told` (deduplication keys pruned after 30 days;
  seeded on subscribe so existing items are never replayed), and `vault_push_prefs` (per-user kind
  toggles and quiet hours `quiet_from`, `quiet_to`, IANA `tz`).
- **Endpoint allowlist**: HTTPS only, default port, DNS hostname only, restricted to
  `web.push.apple.com`, `*.push.apple.com`, `fcm.googleapis.com`,
  `updates.push.services.mozilla.com`, and `*.notify.windows.com`. Requests time out after 10 s,
  follow no redirects, and send no cookies.
- **Delivery and quiet hours**: Thread changes coalesce for 2 seconds, then compare each
  subscribed user's `today(userId).needs_you` (`asks`, `waiting`, `replies`, `failures`) against
  `vault_push_told`. During quiet hours (including midnight-crossing windows like `22:00`–`07:00`),
  items are marked told without sending; when quiet hours end, one summary ("N things need you") is
  sent if anything still waits.
- **Morning brief.** `vault_push_prefs.brief` controls the owner's brief notifications. The first line goes to the owner's subscribed devices. During quiet hours the latest eligible brief takes the summary's place at the end of the window. `vault_push_told` claims one attempt per device and date. The payload carries the existing Home badge count. See ADR 0029.
- **Client & service worker**: `web/sw.js` displays every push notification, updates the app icon
  badge (`navigator.setAppBadge`/`clearAppBadge`), focuses or opens the conversation on click, and
  handles `pushsubscriptionchange`. `web/app.ts` syncs the badge with the Home count and closes
  notifications for conversations already seen when the app becomes visible. Settings →
  Notifications manages per-device subscription, test delivery, kind switches, and quiet hours.

## 13. Security

- **Bind** `127.0.0.1` only. Phone: `tailscale serve --bg 4777` and
  `peers up <vault> --origin https://<mac>.<tailnet>.ts.net`.
- **Sessions**: the first local open uses a one-time URL token printed at start, until a device has
  paired (ADR 0058). Other devices
  pair with a 6-character code (single use, 10 minutes). Sessions are random ids stored hashed,
  in `HttpOnly; SameSite=Strict` cookies, `Secure` on https; listed and revocable.
- **Request checks**: Host must be the bound address or the configured origin (DNS
  rebinding). Writes need `X-Peers: 1` and a matching Origin. `X-Forwarded-*` only from loopback.
- **CSP**: `default-src 'self'`, no inline script or style, `frame-ancestors 'none'`.
- **Apps**: an opaque-origin frame on a capability path with its own CSP (§12a). `/api` also
  refuses `Origin: null` and any `Sec-Fetch-Site` other than `same-origin` or `none`.
- **Raw files**: extension allowlist confirmed by magic bytes; others download; always
  `nosniff` and `sandbox`.
- **The embedded T3** listens on loopback with its own data and a bearer token Peers mints and
  never prints; its environment carries nothing from the session that started Peers.
- **Bot authority**: bots are Claude Code, Codex or Antigravity sessions in T3's `auto` mode, with their own
  sign-ins. They can read the vault and the saved conversations, and edit files; what they may
  do beyond that is decided by those tools' permission settings in the bots' homes, not by
  Peers. Peers' controls are the brief (scope, untrusted text), flags on changes outside a
  bot's folder, review of definitions that gain automation (#5), triggers that cannot
  wake each other (#4), and a 20-version history per page inside Peers' state folder that survives
  deletes for 30 days (ADR 0021, ADR 0024). For longer history or binary files, keep the vault in
  git, Time Machine or a sync tool with versions.
- **Limits**: JSON bodies 1 MB, sketches 2 MB, messages 20,000 characters.

## 14. Performance targets

| Metric | Target |
| --- | --- |
| Start on a 5,000-file vault (excluding T3 start) | under 1.5 s |
| Embedded T3 ready | under 10 s |
| Shell first paint (local) | under 300 ms |
| 2,000-line page parse and render | under 50 ms |
| SSE event to screen | under 100 ms |
| Open tasks scan on 500 pages (40 lines, 5 tasks each) | under 50 ms cached (measured: 57 ms cold, 4 ms cached) |

## 15. Testing

The tablet finish journey runs in Chromium and WebKit. It checks the 820–1180 px drawer
and the 1181 px column breakpoint, focus and inert backgrounds, batched note refreshes,
whole-card Point placement and command bar behavior. It measures rendered Day and Night
contrast on the shell and controls, including the least legible stop in the live text shimmer.

The stock browser journey runs the morning brief in separate 120-second stages for Chromium and WebKit. Each fixture binds a free port in the check range. The standalone journey and off-mode comparisons use the same port selection. The conversation-link check gives the agent a newer chat before opening the brief. The unit tests cover recovery from stored dates, reply selection, archiving, failed dispatch, attribution, and plain-text cleaning.

Deterministic unit and contract tests (fixed clock, temp dirs, manual watcher, demo engine
with no delay), the recorded T3 shapes as fixtures, and one browser journey.
Seven regressions keep their original single samples: hostile Markdown, the long reply
without a `peers-ask` block, the scanner on each 1 MB input, the 3,000-file search scan,
the startup guard with 200 states, the 5,000/10,000-page prune, and the 2,000-page index
open and query. The scanner keeps its original separate scaling check. These tests can
fail while other work runs on the machine, so run one alone before calling it a failure.

Browser checks use `waitForFunction` for synchronous predicates and `waitForAsync` from
`scripts/wait-for-async.mjs` for conditions that fetch data or import browser state. The
helper polls from Node. Both a deadline and a failed predicate name the condition. A unit
test rejects async predicates passed to `waitForFunction` in the scripts. To run it alone:

```sh
node --experimental-strip-types --no-warnings --test --test-name-pattern='browser scripts use waitForAsync' tests/browser-waits.test.ts
```

These are the 23 converted conditions. The two Finances waits now use the
shared fixture that confirms each file is indexed before preparing the next one.

| Script and line | Condition |
| --- | --- |
| [chat-layout-check.mjs:131](../../scripts/chat-layout-check.mjs#L131) | Home data and the selected agent's conversation list are loaded. |
| [chat-layout-check.mjs:142](../../scripts/chat-layout-check.mjs#L142) | The page requested for the capture is loaded. |
| [duo-check.mjs:3848](../../scripts/duo-check.mjs#L3848) | The Finances space API reports the fixture's fresh, stale, or problem state. |
| [duo-check.mjs:4545](../../scripts/duo-check.mjs#L4545) | The marked comment reaches an agent outcome, with no draft left and the current note rendered. |
| [duo-check.mjs:4905](../../scripts/duo-check.mjs#L4905) | The tree API includes the expected Website Relaunch notes. |
| [e2e-comments.mjs:142](../../scripts/e2e-comments.mjs#L142) | Escape restores Read mode. |
| [e2e-comments.mjs:245](../../scripts/e2e-comments.mjs#L245) | The Explain comment finishes. |
| [e2e-comments.mjs:742](../../scripts/e2e-comments.mjs#L742) | The shared draft arrives in the other editor. |
| [e2e.mjs:1628](../../scripts/e2e.mjs#L1628) | Escape saves the shorten-this draft. |
| [e2e.mjs:5319](../../scripts/e2e.mjs#L5319) | The other agent reports the requested pause or resume state. |
| [e2e.mjs:5492](../../scripts/e2e.mjs#L5492) | Search indexes the new zydeco text in Routines.md. |
| [e2e.mjs:8469](../../scripts/e2e.mjs#L8469) | The dock enters Point using the shared tool state. |
| [e2e.mjs:8484](../../scripts/e2e.mjs#L8484) | The new Timeline comment becomes Applied. |
| [e2e.mjs:8545](../../scripts/e2e.mjs#L8545) | The dock opens chat to the Comments tab. |
| [e2e.mjs:8558](../../scripts/e2e.mjs#L8558) | More opens chat to the Comments tab. |
| [e2e.mjs:8885](../../scripts/e2e.mjs#L8885) | The agent finishes working before Run now. |
| [e2e.mjs:10033](../../scripts/e2e.mjs#L10033) | A conversation with an open question loads. |
| [e2e.mjs:11122](../../scripts/e2e.mjs#L11122) | Both agent names match the header fixture. |
| [e2e.mjs:11806](../../scripts/e2e.mjs#L11806) | The tree API includes the notes seeded for the header fixture. |
| [morning-brief-check.mjs:357](../../scripts/morning-brief-check.mjs#L357) | The brief conversation and its chat list are loaded. |
| [morning-brief-check.mjs:389](../../scripts/morning-brief-check.mjs#L389) | The archived brief conversation and its chat list are loaded. |
| [tap-targets.mjs:1632](../../scripts/tap-targets.mjs#L1632) | The Finances space API reports the fixture's fresh, stale, or problem state. |
| [tap-targets.mjs:1641](../../scripts/tap-targets.mjs#L1641) | The Website Relaunch space API reports fresh cards. |

The reopened phone search waits for the document to commit and then for the tab bar.
A navigation timeout names the missing commit and reports Playwright's 30-second limit.
In the [navigation probe](../../scripts/phone-navigation-probe.md), the old page's
crew requests delayed WebKit from sending the fresh document request. W1 removed that
queue in the comparison runs. Morning Brief hit tests resolve an attached target and measure it in one
browser call. They retry a detached target and assert the size and hit points of the
first attached measurement.
The Duo marking check waits for the comment's successful outcome, an empty draft list,
and the latest note version to finish rendering before switching positions. Its capture
recovery checks release the simulated failures once the command bar or new sheet is ready.

- `t3`: recorded shell, chunk and bounded projection map to conversations; states; models and
  effort options from a server config; clean environment; provider settings merge; RPC errors.
- `messages`: brief hidden from the owner, context chips, notes round-trip, mentions.
- `conversations`: several per bot, brief only in the first message, unread, @mentions with
  hand-over, saved transcripts, memory file, stop, failures on Today.
- `files`: baseline counts as seen, changed lines, stale seen refused, attribution and
  outside-scope flags, the owner's moves and archives are not changes.
- `notes`: anchoring, idempotent send as one message, applied vs answered, failure.
- `schedules`: slot arithmetic across DST, once per slot, one catch-up, one conversation per
  trigger; file triggers batch, skip own and trigger-run changes, cap per hour; review rules.
- `server`: sessions, Host, Origin, header, raw sandboxing, SSE resync, conversations over the
  API, seen marking.
- `client-static`, `contrast` (both app tokens and `web/kit/kit.css`), `kit`, `spaces`,
  `citations`, `markdown`, `paths`.
- `npm run test:e2e` (Playwright): desktop Chromium, tablet layout, and phone WebKit with the
  demo engine. It starts with the comment journey in both engines. Desktop checks cover clipboard
  copying, two tabs editing a draft, simultaneous recovery, and 30 removals with reloads. The
  journey also covers recovery placement, an invalid card ID, removal during a late write,
  compact keyboard room and a reply lost after delivery. Run `npm run test:e2e -- --comments-only` to exercise
  that journey alone. The full run also covers pairing, shared Home (`home-v2`) counts, C8.9 answer/scroll guards and
  changed-page Review, command bar search/ask/capture, Files and Agents sidebar views (active
  ordering, nested files, group filter chips), source toggle, header marking tools and batched
  notes, model/effort chip persistence, Tasks navigation, conversations and @mentions, memory and
  agent settings, Org pages, giving and removing folder agents, night theme, PDF marking, ⌘K
  command bar, sandboxed apps and app servers, spaces (kit loading, Space/Notes/Sources level
  switch, trail pane, card comments with pins and Comments tab, giving an agent a space and its
  triggers, stale/problem checks, version history and rollback, Home "Your team" space links),
  API session/CSRF/Host/dot-path checks, and phone flows (five-place tab bar and four-place
  no-agent fallback, shared Home, Team filter chips, New sheet note/ask/draft/failure/keyboard
  modes, fullscreen command bar Search, Files to page and Back, dock marking and send, chat from
  the dock and Back, model sheet target height, apps, and spaces with level switch and trail).
  A phone stage in both engines suppresses the sheet transition events, stalls and cancels
  motion, then checks that a real tap reaches the page and focus returns. The same stage
  stalls the sidebar cover, toast exit, and line highlight.
- `npm run check:tap` audits touch tap targets (>= 44 px) across all phone screens (including
  the two demo spaces) and wide iPhone Duo touch postures (`open-horizontal` and `folded-book`).
- Package smoke test runs the vault from the packed install.
- A live check against a real embedded T3 is run by hand before releases (ADR 0003).

CONTRACT_TESTS: #1 path policy, #2 schedules once per slot, #3 no HTML parsing, #4 trigger
loops, #5 definition review, #6–#9 app sandbox and servers, #10 container runtime isolation.
`layout` and `org` tests cover layouts, presets, page agents, ownership, front pages, giving
and removing agents, archive and restore, and Org parsing and anchoring.

## 16. Follow-up work

- Approve T3 runtime requests from the vault (today they show as "waiting" on Today).
- Stream replies token by token over the thread subscription instead of polling.
- Continue a conversation after its bot's folder moved.
- Links between projects, areas and resources (PRODUCT.md §16).
