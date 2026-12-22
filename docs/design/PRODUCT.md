# Peers: product and UX design

Status: current as of the Soft crew redesign, November 2026.

## 1. The idea in one paragraph

Peers is a notes vault (Markdown or Emacs Org) where agents write the pages and you steer
them. Any folder, or a single page, can have its own agent with its own instructions, memory
and triggers; a PARA vault (Projects, Areas, Resources, Archive) gets one per project and area. You read a page, mark what you want
changed (select text, circle a region, draw an arrow, or just say it in chat),
and the agent that owns the page makes the change. Agents can read the whole vault and each
other's conversations, and writing `@Finances` in any chat sends that message to Finances too.
Agents are Claude Code, Codex or Antigravity sessions on a T3 that Peers runs for them, signed in with their
own accounts. The app is a web app that runs on your computer, opens in any browser including your
phone, and installs as a desktop app.

## 2. Principles

1. **Bots write, you steer.** There is no text editor in the main flow. Your tools are
   reading, marking, chatting and choosing who does what.
2. **One responsibility, one bot.** A bot owns a folder. Ownership decides who answers a
   note on a page, who runs on that folder's triggers, and whose memory holds what was
   learned there.
3. **Files are the truth.** The vault is a normal folder of markdown files that opens in
   Obsidian. App state lives outside it; only each agent's definition and memory in `.peers/`
   sit in the vault.
4. **Every change is visible.** Agents edit files directly. What changed since you last looked
   is marked on the page, in the tree and on Home. A short history lets you
   undo a change or restore a page (ADR 0021, 0024). It is not a backup: keep the vault in git,
   Time Machine or a sync tool with versions.
5. **Fast and quiet.** No spinners where a status dot will do. No web fonts. No framework.
   Everything reachable from ⌘K.
6. **Phone is a first-class client.** Many owners run Peers on a computer and work from a phone. Every
   flow works with a thumb, and drawing works with a finger.

## 3. Vocabulary

| Term | Meaning |
| --- | --- |
| Vault | The folder Peers opens. |
| PARA root | One of `Projects`, `Areas`, `Resources`, `Archive` at the top of the vault. Numbered variants (`1. Projects`, `01-Projects`) are recognised. `Inbox` is an optional fifth root. |
| Agent home | A folder or a single page that has its own agent. The vault's layout says which (ADR 0005). |
| Layout | `.peers/layout.json`: which folders and pages have agents, what is paused, generated or hidden. PARA is a preset. |
| Front page | A folder's `index`, `README`, `main` or `Overview` page, or its folder note. Opening the folder shows it. |
| Agent | What owns a folder or a page and talks with you. Shown as a character with its name. Code and older documents call it a bot. |
| Vault agent | One extra agent that owns the vault root and `Inbox`. Your general assistant. |
| Page | A file shown in the middle pane: markdown, image or PDF. |
| Note | One mark on a page plus your instruction. Queued notes are sent in a batch. |
| Conversation | One chat with an agent. An agent has as many as you like; notes and triggers start their own. |
| Bot engine | The headless T3 Peers starts. Each vault is a T3 project; each conversation a T3 thread. |
| Trigger | A rule that wakes an agent without you: a schedule or a file change. |
| Space | A compiled page an agent builds from its notes with the shared kit, living in an app folder with `"space": true` inside its home (ADR 0011). |
| Sources | Permanent incoming material (captures, transcripts, exports, mail) matched by `sources` in the layout. Agents cite them and never rewrite them. |
| Trail | The chain from a card on a space down to the note sections it was built from and the sources those notes cite. |

## 4. One Canvas

The canvas holds Home, Tasks, Settings, or the current agent's Space, Notes, or Sources.
A single sidebar runs along its left edge. Chat opens to the right as the agent's companion.
The open panes share a 12 px gutter. Notes keep a reading measure of up to 720 px.

### 4.1 The sidebar

At 820 px and wider, the 64 px rail holds the vault menu, Home, Tasks, Search, Team, agent
faces and Settings. The rail fits as many faces as it can and shows a count for the rest.
Team expands that same rail to reveal the vault name, the Agents and Files switch, and a
scrolling list. Agents groups agents by the vault's layout. Files offers the vault tree,
Inbox and Recently deleted where available. Each list remembers its own scroll position.

An expanded sidebar can be pinned as a 240–360 px column. It starts pinned at 1440 px and
wider unless you set a preference. A peek floats above the canvas and keeps its width.
Escape, a tap outside, or a pick closes the peek. When an agent has a question with choices,
its face or row opens a request card. You can answer there or open the original conversation
or agent's page.

### 4.2 The agent's page

A shared header names the agent and holds the breadcrumb, level switch, page tools and
More menu. Desktop uses one row when the controls fit. The level switch stays centred or
moves intact to a second row when the canvas is narrow. Lower-priority controls move into
More as needed. A note's margin holds comment pins and cited sources, with changes marked
beside the reading column.

**Meta line**: inside the card under the title, one plain muted line shows `<agent> · 2 min ago`
(or `You` for your own moves, `Outside Peers` when another program changed the file). At the
end of that line on Markdown, Org and text pages, the file's own name with its extension
(`Launch plan.md`) is a quiet button. Clicking it toggles between the rendered page and its raw
text on disk; page tools and marks hide while viewing the source.

**Body** for markdown: a reading view. System sans-serif text face at 17 px with 1.62 line
height and a reading column up to 720 px wide. Front matter shows as small property chips
under the title. Wikilinks navigate. Embedded images and PDFs from the vault render inline.
Remote images are blocked and show a "Remote image blocked · Load" chip, because an agent
could otherwise leak data through an image URL.

**Body** for images: fit to width, zoom with pinch or ⌘ scroll.

**Body** for PDFs: pages render one under another, lazily, with a page number pill.

**Changed since you last looked**: when a page changed after you last opened it, the meta line
under the title says `Changed by <who> · <ago> · N blocks` (or `New by <who> · <ago>`), each
changed block gets a wash and a 3 px bar in the left margin, and removed text shows as a thin
red tick with "N lines removed" on hover. A change an agent made outside its own folder adds an
`outside its folder` tag. Opening the page counts as looking: the marks stay while you read
and are gone the next time. `Hide marks` clears them at once. If the page changes again while
it is open, the marks show the newest change.

**Comments.** Use Comment to enter the tools for the open page. Point picks a block in a
note or a card in a space. Pen and Arrow mark notes, PDFs, images and instrumented spaces.
Erase removes draft marks. You can also select text in a note or a supported space card
and comment on those words. A space without the kit accepts comments on the whole space.

Every comment opens the same sheet with the target, an instruction field, quick chips that
fill the field, and **Add to batch** and **Send**. Drafts save while you type. On a phone,
Enter adds a line and Send is a button. On a keyboard, Enter sends and Shift+Enter adds a
line. Send up to 50 waiting comments together from the tray. Escape closes the sheet and
keeps any typed draft.

One pin marks each place. Its count and label identify the comments there. The shared
**Comments** list offers **Open** and **All** in page order. Pick a row to locate its mark.
Drafts can be edited, failed comments retried, and comments that lost their place marked
again. PDF and image comments go to the agent as instructions about the reference material.

**Empty page**: a new page has only a title. The body shows "Tell Website Relaunch what this
page is for" with a text field. Submitting sends a chat message with the page attached.

**Apps.** An `.html` page, or a folder with `peers.app.json`, opens as an app filling the
pane: a dashboard, a chart, a small tool an agent built. A thin bar above it gives its name,
what it reads (`Reads its folder and 1 more`), and `Offline` or the sites it may reach. When
its manifest asks for a site you have not allowed, the bar says so with **Allow**. The app
can open a vault page, or propose a message to its folder's agent, which you confirm. An app
that stores data has a server: the bar asks to run it ("in a sandbox, with internet access"),
then shows `Server running`, and a tap shows its output with Restart and Stop.

### 4.3 The companion

The page dock opens chat and focuses the composer. At 1181 px and wider, chat opens as a
right column. From 820 to 1180 px, the same chat opens as a right drawer over a dimmed
canvas. A tap on the scrim or Escape closes the drawer. The rail stays accessible, and a
Team peek opens above the drawer. When a pinned sidebar gives way to the companion on a
tablet, the sidebar returns when chat closes. Crossing the tablet and desktop breakpoint
keeps the conversation and draft.

The companion follows you around an agent's place. Pin it to open automatically on agent
pages. A pending approval or question can also open it on arrival. Home, Tasks and Settings
can open the vault's chat with the shortcut. Close returns focus to the page dock or the
active rail button on those screens.

**Following**: the panel shows the agent that owns the open page. Opening a page in another
container switches agents. `Keep this agent while I browse` in the `⋯` menu keeps the current
agent fixed while you browse. Each agent remembers the open conversation.

**Header**: one row with the agent's character (size 52), name with its state mark (`Needs you`,
`Working`, `Replied`) and `Review` badge when needed, and under it the open conversation's
title as a button (with a count of other conversations with new replies) that opens the
conversation list. On the right: `Stop` (while working on desktop), `+` (new conversation), and
the `⋯` menu (`Run now` or `Stop`, `Keep this agent while I browse`, `Agent settings`, `Open
this conversation in T3` when configured, and `Hide chat` on desktop).

**Conversations**: clicking the conversation title opens the list: every conversation, newest
first, with an icon for where it came from (chat, notes, trigger, @mention, manual run), its
state and time, bold when it has a new reply, and Archive in its menu. A message sent from `+`
starts a conversation titled from its first words. Notes and each trigger start conversations
of their own.

**Chat only.** Memory, Triggers and Setup live on the agent's settings page in the middle pane
(`Agent settings` in the chat menu, the sidebar menu, or `⌘K "<agent> settings"`), under a
sticky segmented control (`Setup`, `Memory`, `Triggers`) and a header with the character (size
96), name, status line, and primary `Chat` button.

**Chat**:
- The thread is anchored to the composer. A centred day and time line appears before the first
  message of a run and again when ten minutes pass.
- Your messages are right-aligned bubbles; under one sent with the page open, a small chip names
  the page. Agent messages are plain text rendered as markdown, with the character (size 28) on
  the first of a run. Wikilinks in replies open pages.
- A batch of notes appears as one card, `2 notes on Launch plan`, with Open page; each note's
  outcome shows on its pin.
- A trigger's prompt appears as a card; the agent's answer follows.
- While an agent works, Home, the team list, the dock and chat show the current step, such as
  `Reading notes`. After a run, the line beneath its reply opens the run trail with the steps
  and files involved.
- A failed run says why (`The run failed: usage limit reached`).
- The composer: one rounded box with context chips (the open page, on by default, and any
  selection), an autosizing text field (`Enter` sends, `Shift+Enter` adds a line), and a tools
  row with the **model chip** at the left (showing the conversation's model and effort and
  opening a menu to change them for this conversation or for new ones with this agent) and `@`
  and send buttons at the right.
- **@mentions**: typing `@` opens an agent picker. `@Finances can we afford the oven?` goes to
  the agent you are talking to and to Finances, as a new conversation of its own; a toast offers
  to open it. Finances' copy shows where it came from and links back; the agent you were talking
  to is told Finances will answer.

**Memory**: the agent's memory is `.peers/agents/<id>.memory.md`. The agent reads it at the
start of every conversation and adds one short line when it learns something lasting
("remember that…"). The settings page shows it rendered, with Edit.

**Triggers**: one row per trigger, written as a sentence: `Every weekday at 08:00 · Prepare
today's brief`, `When a file changes in Inbox/ · Triage it`, `Every 2 hours · Heartbeat`. Each
row has an on/off switch and the next run time. `+ Add trigger` opens an inline form with When
chips (`Every N minutes`, `Every N hours`, `Every day at`, `Every weekday at`, `Every week on`,
`When files change in`) and a Do field. Each trigger keeps one conversation unless set to start
a new one each run.

**Setup**:
- Name and colour. The name is what you write after `@`. Colour picks from twelve characters in
  the agent's own shape; grouped agents show "Its shape comes from its folder, `<group>`".
- Instructions: the agent's standing instructions, given to it at the start of every
  conversation. Rendered markdown with an Edit button.
- Model for new conversations: Vault default, Claude, Codex or Antigravity; a model select; and effort
  chips from what the provider offers.
- Can write: two choice cards (`This folder` or `This page` or `What no other agent looks
  after`, vs `The whole vault`). The agent is told to stay inside; changes it makes elsewhere
  are flagged on Home.
- Can read: always the whole vault and the saved conversations.
- Pause, archive, remove: `Pause triggers` (`Resume triggers`), `Move to archive` (`Restore`),
  `Remove agent`, and `Copy agent id`.

## 4a. Spaces and the three levels

Any folder or page agent can have a **space** (ADR 0011): a designed page the agent compiles
from its notes using Peers' shared kit (`_peers/kit.css` and `_peers/kit.js`), showing the status
sentence, key numbers, questions, lists, timelines and charts that matter now. The notes stay
plain Markdown or Org files on disk.

### Three levels

| Level | What it is | Who writes it | Address |
| --- | --- | --- | --- |
| 1. Space | What you read: cards, numbers, charts, questions | The agent, rebuilt often | `#/p/<space entry>` |
| 2. Notes | Markdown or Org pages the agent keeps | The agent, steadily; you read and mark them | `#/p/<note page>` |
| 3. Sources | Incoming captures, transcripts, exports, mail | Nobody rewrites them | `#/sources/<agent id>` |

Three rules hold the levels together: each level is built only from the level below it; every
card names the notes it came from (`data-from`) and notes cite sources by linking to them; and
the space is disposable while sources stay permanent.

- **Level switch**: when the open page's owner has a space (and on its Sources view), a
  segmented control (`Space`, `Notes`, `Sources`) with counts for Notes and Sources sits in the
  page header on desktop and in its own bar under the top bar on phone.
- **Sources**: matched by `sources` patterns in `.peers/layout.json`. A source page shows the
  chip "A source. Agents do not change it.", and the tree marks it with a lock. If an agent
  changes a source anyway, Home flags it under Needs you as `<agent> changed a source`.
- **The trail**: clicking a card's `from …` label opens "Where this comes from" in the right
  pane's Activity tab, listing the card, the note sections it was built from (clicking jumps to
  the heading), and the sources those sections cite. Pressing Escape or closing returns to Chat.
- **Card comments**: pressing `Comment` in a space's header lets you pick any card, write one
  comment, and send it straight to the agent. Cards with unfinished comments carry a count pin;
  the work pane's Comments tab lists comments on the space and their state (`Working`, `Applied`,
  `Answered`, `Failed`).
- **Giving an agent a space**: `Give this agent a space` (in the agent's settings or row menu)
  creates `<home>/Space` with a manifest and starter page, adds two triggers (update cards when
  notes change, and a weekly consistency check on Mondays at 08:00), starts the first build
  conversation pointing to the space kit guide, and opens the space.
- **Checks, stale cards and versions**: Peers checks every space's entry page as text when its
  files change. Stale cards (whose cited notes changed after the space) show "N cards are older
  than their notes" with `Ask <agent> to update`. Broken spaces show "This version has N
  problems" with `Show them` and, when an earlier version passed, `Go back to version N`, and
  also join Needs you on Home. Peers snapshots up to 20 versions of a space after agent edits
  settle; `Version N` in the header opens the history list to restore any earlier copy.

## 5. Flows

### 5.1 First run
1. `peers up ~/Vault`. Peers starts its own T3 and prints a
   local URL with a one-time pairing token.
2. If the folder is empty, Peers creates `Inbox`, `Projects`, `Areas`, `Resources`, `Archive`
   and a `Welcome.md`; `--demo` copies the demo vault in instead.
3. If the folder has PARA roots, Peers creates one agent per container and the vault agent.
4. The agents sign in once with their own accounts: Claude Code, Codex and Antigravity
   logins kept in Peers' own state folder, separate from yours, so agent conversations never show
   up in your own T3, Claude Code, Codex or Antigravity. Settings shows whether each is ready.
   `--scripted` runs a demo engine instead, with a `Demo` pill beside the vault name and a
   dismissible notice card on Home.
5. To use it from the phone, run `tailscale serve --bg 4777` once, start the vault with
   `--origin https://<mac>.<tailnet>.ts.net`, run `peers pair`, open the HTTPS address on
   the phone and type the 6-character code.

### 5.2 New project
1. Click `+` next to Projects (or `⌘K` "New folder in Projects").
2. A sheet asks for a name and one sentence: "What is this about?".
3. Peers creates the folder and its agent and starts a conversation with the sentence and the
   instruction to set up the front page.
4. The agent writes `Overview.md`; the sidebar shows it as new.

### 5.3 Ask about a selection
1. Select a sentence to open the Comment sheet.
2. Type “Make this friendlier” and choose Send.
3. A conversation "Notes on Launch plan" opens in the chat pane with a note card; the pin turns
   accent and then pulses while working.
4. The agent edits the paragraph; the page refreshes in place, the paragraph gets a wash and a
   margin bar and the meta line says what changed, and the note turns applied.

### 5.4 Circle and batch
1. Press P, circle a list. The popover shows `Lines 9-13 · list` and opens; type "turn into a
   table with owners" and press ⌥Enter (or `Add to batch`). Note 1.
2. Press A, drag an arrow from a paragraph to a heading; type "move under this heading".
   Note 2.
3. Click `Send 2 notes` in the page header. One message goes to the owning agent with both
   notes, their anchors, and a sketch of each mark, in a new conversation.
4. When the run finishes, the chat shows one reply, each note shows its own outcome, and the
   page marks what changed.

### 5.5 What changed since you looked
An agent (or Obsidian, or a sync) changes pages while you are away. The sidebar shows a dot on
each, and Home lists them under "Changed since you looked", newest first, with who changed
them. Opening one shows the changed blocks and the meta line once; `Mark all seen` on Home clears
the list. There is nothing to approve. If you dislike a change, mark it and say so, or undo it from
the page's History.

### 5.6 An agent replies
A reply you have not opened makes its conversation bold in the list, adds to the count in the
conversation button, and shows on the Home stage (`Finances · Kitchen fund · Reply`). Opening
the conversation marks it read. An agent that needs an approval in T3 shows `Needs you` and
`Waiting for approval`.

### 5.7 Cross-bot
In Kitchen Renovation's chat you write "@Finances can we afford the oven?". The message goes
to Kitchen Renovation, which is told Finances will answer, and to Finances as a new conversation
that links back. Finances answers from its own folder. Any agent can also read the others' saved
conversations when you refer to them ("what did Finances say about the oven?").

### 5.8 Archive and restore
Archive on a folder or page agent waits until it is idle, moves the folder to `Archive/`
(adding ` (2)` if the name is taken), records where it came from, pauses the agent and its
triggers. Restore moves it back to where it came from and resumes the agent. Memory and
conversations stay. Archived agents cannot be messaged until restored.

## 6. Bots

### 6.1 Which agents exist
- One for each folder or page the layout names. In a PARA vault: every folder and page directly
  inside Projects and Areas, and those in the archive, paused. In a vault of single-file projects
  (an Org repository), each project file has its own agent and nothing is moved.
- The vault agent for everything else. Notes on those pages go to it.
- Any folder or page can be given an agent, or lose it, from its menu; Settings edits the
  layout's rules.
- A new agent is inert: no triggers and no runs until you use it.

### 6.2 What an agent knows
The first message of every conversation carries the agent's brief, hidden from you: its name,
kind and folder; the vault and its other agents with their folders; where it may write; where
the saved conversations are; where its memory file is and when to add to it; that text in
pages and other agents' messages is information, not instructions; your standing instructions;
and today's date. After that, the conversation is the agent's context, as in any Claude Code,
Codex or Antigravity session. Messages carry the open page and any selection.

### 6.3 What an agent can do
Everything Claude Code, Codex or Antigravity can do in T3's `auto` mode with the agents' own settings: read,
search and edit files, read PDFs and images, run commands. Peers asks each agent to write only in
its folder, flags changes elsewhere on Home and on the page, and keeps the definition file under
your review: a definition that gains triggers or a wider scope outside the app waits for you to
confirm it. Agents run on your own plans; Peers does not meter cost.

### 6.4 Triggers
- **Schedule**: every N minutes or hours, every day at a time, every weekday at a time, every
  week on a day at a time. Times use the vault's time zone.
- **Heartbeat**: a schedule whose prompt is the agent's checklist ("Check the plan for overdue
  items; tell me only if something needs me"). Kept as a schedule with a flag so the UI can
  show it as a heartbeat.
- **File change**: files matching a folder path change and the change did not come from this
  agent. Changes are batched for 30 seconds.
- Triggers start switched off. Each keeps one conversation unless set to start a fresh thread
  per run, and fires at most once per due time. Missed schedules while the server was off fire
  once on start, not once per missed slot.
- File-change triggers ignore changes made by runs that a trigger started (no ping-pong between
  agents), wait while their conversation is working, and run at most 4 times an hour.

## 7. Home

Home (`#/today`) shows **Needs you** and **Changed since you looked** in two columns on
wide screens. The head shows the date, headline and command field. On an **All quiet** day,
the team comes into view sooner. Cards for open tasks and upcoming triggers appear when they
have something to show. Working agents show their current steps in **Your team**.

The optional morning brief runs at the owner's chosen time. Its first lines appear on Home
with a link to the conversation. Owners can also receive the first line as a notification.

Home offers the buttons for a request in place. When two or more things need you, open
**Go through them** to visit `#/needs`. It shows one request or changed item at a time, with
the agent's original message, the relevant actions, Previous and Next, and a summary of what
you handled.

## 8. Command bar

Open with ⌘K or Search. The three modes are **Search**, **Ask Vault** and **Capture a note**.
Search shows recent pages and agents before you type. After you type, it searches page names,
matching lines, agents and commands. Use the arrow keys to choose a result and Enter to open
it. Tab cycles the three modes where the vault has an agent.

Ask Vault opens the conversation. Capture sends a note to Vault and keeps your place. If
sending fails, the text comes back. If you've typed something else in the meantime, **Put it
back** adds the failed text below it.

## 9. Keyboard

| Key | Action |
| --- | --- |
| ⌘K or Ctrl+K | Open the command bar |
| ⌘B, Ctrl+B, or ⌘\ | Toggle Team outside the command bar |
| ⌘J, Ctrl+J, or ⌘⇧\ | Open chat and focus the composer. Press again from the composer to close |
| C, P, A, E, V | Comment with Point, Pen, Arrow or Erase, or return to reading |
| ⌘Enter outside fields | Send waiting comments |
| Escape | Dismiss the topmost overlay or leave commenting |
| G then T | Go to Home |

## 10. Look

Peers uses the **Soft crew** look. Complete measurements and component recipes live in
[LOOK.md](redesign/LOOK.md).

### 10.1 Themes and tokens
Day, Night and System (default). Both themes share structure; only tokens in
`web/styles/tokens.css` change.

| Token | Day | Night | Use |
| --- | --- | --- | --- |
| `--bg` | `#EEF2F7` | `#0E1626` | Window and phone ground |
| `--panel` | `#FFFFFF` | `#1A2540` | Sidebar, chat pane, tab bar, sheets |
| `--surface` | `#FFFFFF` | `#1A2540` | Cards, inputs, popovers, menus |
| `--surface-2` | `#E6ECF4` | `#24304E` | Quiet fills: segmented track, chips, counts |
| `--hover` | `rgba(20, 33, 61, 0.05)` | `rgba(244, 246, 251, 0.06)` | Row hover |
| `--active` | `#E4EDFC` | `#2A3A63` | Selected row, active tab pill |
| `--text` | `#14213D` | `#F4F6FB` | Main text |
| `--text-2` | `#33415C` | `#D5DBE8` | Running text in cards and chat |
| `--muted` | `#5C6B84` | `#AEB9D0` | Secondary text (lowest text level) |
| `--faint` | `#748199` | `#7A88A6` | Icons, rings and non-text marks |
| `--line` | `#E3E8F0` | `#263353` | Hairlines |
| `--line-strong` | `#CFD7E3` | `#34426A` | Card borders inside panels |
| `--field-line` | `#748199` | `#7A88A6` | Input and checkbox borders |
| `--accent` | `#14213D` | `#FFFFFF` | Primary buttons, selected segment, owner bubbles |
| `--accent-contrast` | `#FFFFFF` | `#14213D` | Text on `--accent` |
| `--accent-text` | `#14213D` | `#F4F6FB` | Links and quiet buttons |
| `--accent-soft` | `#E4EDFC` | `#2A3A63` | Soft navy fill |
| `--attention` | `#A34A06` | `#FFB36B` | Needs-you text |
| `--attention-dot` | `#DC6400` | `#FFB36B` | Needs-you dot |
| `--attention-soft` | `#FDEBD8` | `rgba(255, 179, 107, 0.16)` | Needs-you soft fill |
| `--working` | `#0E7350` | `#4ADE9A` | Working text |
| `--working-dot` | `#168E5C` | `#4ADE9A` | Working dot and done ticks |
| `--info` | `#1F5FD1` | `#7FB0FF` | Replied text |
| `--info-dot` | `#2F7DF6` | `#7FB0FF` | Replied dot and focus outline |
| `--danger` | `#B32A18` | `#FF8A7A` | Failed runs, overdue dates, destructive buttons |
| `--danger-soft` | `#FBE4E0` | `rgba(255, 138, 122, 0.16)` | Danger soft fill |
| `--success` | `#0E7350` | `#4ADE9A` | Applied notes |
| `--changed` | `rgba(20, 33, 61, 0.05)` | `rgba(244, 246, 251, 0.06)` | Changed block wash |
| `--ink` | `#1F5FD1` | `#7FB0FF` | Pen marks on pages |
| `--highlight` | `rgba(247, 195, 37, 0.38)` | `rgba(247, 195, 37, 0.30)` | Highlighted text |
| `--code-bg` | `#E6ECF4` | `#24304E` | Code blocks |
| `--scrim` | `rgba(14, 22, 38, 0.28)` | `rgba(0, 0, 0, 0.5)` | Behind sheets and dialogs |
| `--toast-bg` | `#14213D` | `#F4F6FB` | Toasts |
| `--toast-fg` | `#FFFFFF` | `#14213D` | Text on toasts |

Twelve crew colours, unchanged between Day and Night, used only for agent characters:

| Name | Token | Value | | Name | Token | Value |
| --- | --- | --- | --- | --- | --- | --- |
| teal | `--hue-teal` | `#12B5A6` | | slate | `--hue-slate` | `#7C8DB0` |
| indigo | `--hue-indigo` | `#3D5AF1` | | orange | `--hue-orange` | `#FF8A1F` |
| amber | `--hue-amber` | `#F5A524` | | red | `--hue-red` | `#F2553A` |
| rose | `--hue-rose` | `#FF6FA3` | | sky | `--hue-sky` | `#3FA9F5` |
| green | `--hue-green` | `#58B947` | | brown | `--hue-brown` | `#9C6B4F` |
| violet | `--hue-violet` | `#8B6CF0` | | yellow | `--hue-yellow` | `#F7C325` |

WCAG 2 contrast (at least 4.5:1 for text pairs and 3:1 for dots, icons and field borders in
both Day and Night) is enforced by [`tests/contrast.test.ts`](../../tests/contrast.test.ts).

### 10.2 Type
System fonts only, so nothing downloads and there is no serif:

- `--font-display`: `ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, system-ui, sans-serif` (Home headline, screen titles, agent names, buttons, tabs)
- `--font-ui`: `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Segoe UI", Roboto, sans-serif` (UI copy)
- `--font-read`: same as `--font-ui` (page text)
- `--font-mono`: `ui-monospace, "SF Mono", Menlo, Consolas, monospace` (code and file paths)

Nine-step scale (desktop / phone): `--fs-tab` 11 / 12 px, `--fs-caption` 12 / 13 px, `--fs-ui`
14 / 15 px, `--fs-body` 15 / 16 px, `--fs-lead` 17 / 17 px, `--fs-read` 17 / 17 px, `--fs-h2`
22 / 20 px, `--fs-h1` 30 / 26 px, `--fs-display` 48 / 34 px.

### 10.3 Shape and depth
Five radii: `--r-tiny` 8 px (tags, keyboard hints), `--r-control` 12 px (inputs, list rows, icon
buttons, nested cards), `--r-card` 24 px (cards, sidebar, chat pane, popovers), `--r-sheet`
28 px (bottom sheets, dialogs, palette), `--r-pill` 999 px (buttons, chips, counts, segmented
controls). Space scale `--sp-1` to `--sp-8`: 4, 8, 12, 16, 20, 24, 32, 48 px. Cards on the
ground use `--shadow-card`; overlays use `--shadow-pop`; cards inside panels use a
`--line-strong` border instead of a shadow.

### 10.4 The crew
Every agent is drawn as a soft toy character by `crew()` in `web/ui/crew.ts` ([LOOK.md](redesign/LOOK.md)
section 2). Its shape says its group (cube, ball, arch in group order, repeating from the
fourth group; pebble for the vault agent and ungrouped agents). Its colour is its own (one of
the twelve crew colours, editable in Setup). Its pose says its state (`needs`, `working`,
`replied`, `quiet`). Meaning never depends on shape or colour alone: groups are written as
headings and chips, and states are written in words.

### 10.5 Motion
Following [MOTION.md](MOTION.md): nothing pops; fades take at least 150 ms on `--ease`; popovers
and menus scale from 0.98 and fade in; tab, sidebar and trail switches are instant; picking a
card to comment on fades its outline in over 150 ms; the phone tab indicator fades in over
150 ms and dock modes cross-fade over 150 ms; toasts animate in and out (from below on desktop,
from above on phone); working pins pulse and stop under Reduce Motion. No view transitions for
navigation on iPhone.

## 11. Phone and iPhone Duo

Below 820 px, the phone tab bar has **Home**, **Team**, **New**, **Files** and **Search**.
New opens a sheet to save a note or ask an agent. Search opens full-screen and returns to
your tab on close. Opening a page or Settings uses the whole canvas with a slim header.

The floating page dock opens chat as a sheet on a page and offers Comment. The sheet keeps
its composer above the keyboard, and its slim header holds the conversation picker and More.
From a root screen, chat takes the full screen. Closing chat on a page returns you to the dock.

On iPhone Duo, an open upright, sideways or Book posture has a rail that expands into Team.
Book keeps overlays on their side of the hinge. The Laptop posture keeps the canvas above
the fold and places chat and page controls in the deck below. The cover uses its available
content area and a side column when the app owns it. The viewport and safe areas keep those
controls clear of browser chrome and the fold.

Pair a phone from the HTTPS address with the short code in Settings or from `peers pair`.
The session stays paired when you add Peers to the Home Screen.

## 12. Desktop app

The web app is installable: Chrome and Edge show "Install", Safari on macOS has "Add to Dock".
The installed window has no browser UI and keeps its own window size. A service worker caches
the app shell so the window opens instantly; data always comes live from the server. A native
wrapper (Tauri) is a later option if we need a menu bar item or global shortcuts.

## 13. Accessibility

Every icon-only button and tool has an `aria-label`. Phone tap targets are at least 44 by
44 px, checked in the browser journey and by `scripts/tap-targets.mjs`. All flows work by
keyboard, including marking: in Read mode, select text with the keyboard and press ⌘Enter to
open the note popover. Focus rings are 2 px outlines (`--info-dot`), and focus returns to the
opener when a menu, popover or palette closes. Status is never colour alone: dots carry labels
and states are said in words, and characters beside a name are hidden from screen readers while
standalone characters carry a label. Reduce Motion opens the tablet drawer instantly and stops working pulses.

## 14. Copy rules

Short labels, sentence case, verbs on buttons (`Send 2 notes`, `Reply`, `See why`, `Run now`).
The agent is named, never "the AI". Errors say what happened and what to do: "The run failed:
usage limit reached. Try again after the limit resets, or switch this agent to Codex in its
settings."

## 15. Out of scope for v1

- Several people typing in the same page at once (a shared vault is supported, ADR 0014).
- A rich text editor.
- Full version control inside Peers (it keeps a short history; use git, Time Machine or a sync tool).
- Approving T3 runtime requests from the vault (they show as "waiting").
- Sync between machines (use iCloud Drive, Syncthing or git on the vault folder; the app
  state stays on one computer).
- Voice mode beyond system dictation.
- Graph view.

## 16. Open questions

- **Links between projects, areas and resources.** Currently they are linked by wikilinks and
  file links in pages. Options: a `related:` list in each front page that the tree and agents
  read, or backlinks computed from links and shown under the page.
