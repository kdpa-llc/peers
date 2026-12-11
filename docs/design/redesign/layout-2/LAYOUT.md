# The layout contract: rail, canvas, panes

This file is the contract of the new layout. A brief cites it by section (C2.3 is section 2.3).
Where a mockup and this file differ, this file wins. Where this file is silent, today's
behaviour stays.

The look does not change: `../LOOK.md` holds colours, type, radii, buttons and the crew.

## 1. Scope

- **Ordinary mode** means `html[data-duo-mode="none"]` and a window of 820 px or wider. Sections
  2 to 6 apply to it only.
- **Phone** (under 820 px, ordinary mode) is changed by batch L5 and by nothing before it.
- **iPhone Duo modes** (`data-duo-mode` other than `none`) are changed by the batches L7a,
  L7b and L7c and by no other batch. Every Duo check must stay green in every batch.

## 2. The parts

Left to right in ordinary mode:

| Part | Element | Width | When it shows |
| --- | --- | --- | --- |
| Rail | `nav.app-rail` (new) | `--app-rail-w`, 64px | Always |
| Team panel | `aside.tree-pane` (exists) | `--tree-w`, 280px, resizable 240 to 360 | Pinned: as a column. Peek: over the canvas. Else hidden |
| Canvas | `main.page-pane` (exists) | the rest, at least 420px | Always |
| Companion | `aside.bot-pane` (exists) | `--bot-w`, 380px, resizable 320 to 520, never more than 36% of the window, and never so wide that the canvas falls under 420px | Open: as a column. Else hidden |
| Dock | `button.companion-dock` (new) | up to 560px, 52px high | On an agent's pages while the companion is closed |

New and changed tokens in `web/styles/tokens.css`: `--app-rail-w: 64px` (new),
`--canvas-max: 1280px` (new), `--tree-w: 280px` (was 272), `--bot-w: 380px` (was 400).
`--rail-w` (44px) keeps its meaning for the Duo styles and is not reused.

The gap between parts and to the window's edges stays `--gutter`. The rail stands on the
ground with no card behind it. The panel, the canvas content and the companion keep their card
looks.

### 2.1 The rail

Top to bottom, everything centred, no text labels:

1. `button.ar-mark`: the vault mark. Opens the vault menu that `.vault-btn` opens today.
2. `div.ar-nav` with four `button.ar-btn[data-nav]`: `home`, `inbox`, `tasks`, `search`. Each is
   40 px with a 20 px line icon. Home, Inbox and Tasks carry `span.ar-count` with the counts the
   sidebar's nav rows show today, hidden at zero. The Home count uses the strong style. Search
   opens the palette. The button of the current route has `aria-current="page"` and the
   `--active` ground.
3. A hairline.
4. `button.ar-toggle`: shows and hides the team panel (C3). `aria-expanded` says which.
5. `div.ar-crew`: one `button.ar-face[data-bot]` per agent, 44 px, holding `crew(bot, 34)` and a
   state dot (`span.ar-dot`) for the poses needs, working and replied, in the three state
   colours. `aria-label` is "`<name>`, `<state>`" and `title` is the name. Order: agents that
   need the owner, then working, then replied, then the others by latest activity. The vault's
   agent is last among the quiet ones, and stands in its own group like any other when it
   needs the owner, works or has replied. Archived agents are left out. A click does what a click on that agent's row in
   the panel does today. The agent whose page is open has `aria-current="true"` and the
   `--active` ground.
6. `button.ar-more`: shown only when not every face fits the rail's height. Its text is "+N",
   the number of faces left out. It opens the team panel.
7. At the bottom, `button.ar-settings`: opens Settings.

The rail never scrolls. It shows as many faces as fit above the settings button and counts the
rest in `.ar-more`. It recounts when the window's height changes.

### 2.2 The dock

`button.companion-dock` floats at the bottom centre of the canvas, above the content, with
`--shadow-pop`. It holds the agent's character (28), one line of text, and a round send mark.
The line is, in this order of precedence: the agent's open question ("`<agent>` asks: …"), "Needs
your OK" when it waits for an approval, its live step while it works (section 20, or
"Working…" before the first step arrives), its unread reply's first line, else "Ask
`<agent>`…". A state dot shows for the first four. The dock is a button, not a field: a
click opens the companion and puts the caret in the composer. The canvas content gets bottom
padding so its last line can scroll clear of the dock. An agent's space draws inside its
own frame, which the app cannot pad from outside: batch L4 gives the kit that clearance.

## 3. The team panel

Its state comes from `treeMode` (`"auto" | "pinned" | "floating"`, saved as `peers.treeMode`, as
today) and `treeOpen` (not saved).

- `auto` means pinned at 1440 px and wider, and floating below that. (Today it means docked at
  1181 px and wider.)
- **Pinned**: the panel is a column right of the rail, on every screen.
- **Floating**: the panel is hidden. `.ar-toggle`, `.ar-more` or the key open it as a **peek**:
  it lies over the canvas at the rail's right edge with `--shadow-pop`, and the canvas does not
  move. It closes on Escape, on a click outside it, and when the owner picks an agent or a
  file in it.
- The panel's head holds the vault's name (opens the vault menu), a pin button and a close
  button. Pin on a peek makes it pinned and keeps it shown. Pin on a pinned panel makes it
  floating and hides it. Close hides it, and also unpins a pinned one.
- `treeCollapsed` is no longer used in ordinary mode. A saved `peers.treeCollapsed` of true is
  read once as `treeMode: "floating"`.
- In ordinary mode the panel no longer shows the search field, the nav rows (Home, Inbox,
  Tasks) or the settings button: the rail has them. It keeps the Agents and Files switch, the
  group chips, the lists and its foot.
- Below 1181 px the canvas never shares the window with both panes: while the companion is
  open, a pinned panel is shown as hidden, and it returns when the companion closes.

Root classes in ordinary mode, for styles and tests: `panel-pinned`, `panel-peek`. The classes
`tree-docked`, `tree-floating`, `tree-open`, `tree-collapsed` stay for the Duo styles. Do not
let both families disagree: derive both from the same state.

## 4. The companion

It is today's chat pane. Its state is `botCollapsed` (true means closed, not saved in ordinary
mode any more) and a new saved flag `companionPinned` (`peers.companionPinned`, default false).

1. **Entering an agent's place** (a page, a space, notes or sources owned by an agent, or that
   agent's settings): the companion is open when `companionPinned` is true, or when that agent
   waits for an approval or has an open question. Otherwise it is closed and the dock shows.
2. **The owner opens it** with the dock, the key, or anything that calls `showChat()` today. It
   opens as a column at the right, and the canvas gives it the width.
3. **The owner closes it** with its close button or the key. Closing a pinned companion also
   unpins it. Its head has a pin button beside the close button. On a space's Comments tab,
   where that head is hidden, the tab row carries the same two buttons.
4. **Staying with the same agent** keeps its state. Going to another agent's place applies
   rule 1 again.
5. **Home, Tasks and Settings** have no companion and no dock, unless the owner opened the
   vault's chat there (today's `homeChat`). Then it is open until closed or until the route
   changes.
6. **Live updates never open or close it.** They change the dock's line and dot.

Root classes in ordinary mode: `companion-open`, `companion-pinned`, and `has-dock` while the
dock shows. `bot-collapsed` stays for the Duo styles.

## 5. The canvas

- It takes all the width the panes leave, in the same frame in which a pane opens or closes.
  No empty column, no leftover gutter.
- Home, Tasks, Settings and an agent's space lay their content out to at most `--canvas-max`,
  centred in the canvas. A note keeps its reading column, centred.
- The inline buttons that today show a collapsed sidebar or chat again (`.tree-toggle-inline`,
  `.chat-expand-inline`, `.tablet-quick-nav`) are not shown in ordinary mode: the rail and the
  dock do that.

## 6. Keys

| Key | Does |
| --- | --- |
| ⌘K or Ctrl K | The palette, as today |
| ⌘B or Ctrl B, and ⌘\\ as today | Shows or hides the team panel. On a pinned panel it unpins and hides |
| ⌘J or Ctrl J, and ⌘⇧\\ as today | Opens the companion and puts the caret in the composer. When the caret is already there, closes it |
| Escape | Closes a peeking panel |

Keys do nothing while the owner types in a field, except ⌘K, ⌘B, ⌘J and their older forms
⌘\\ and ⌘⇧\\.

## 7. What each batch adds to this contract

The lead extends this file before each batch starts.

| Batch | Adds |
| --- | --- |
| L1 | Sections 1 to 6 |
| L2 | Section 8, Home |
| L3 | Section 10, the command bar |
| L4 | Section 9, an agent's pages: the one-row header, the notes margin, room for the dock in a space |
| L5a | Section 14, the phone, part one: the tab bar with the centre button, Home, the Team tab, the new sheet, search |
| L5b | Section 15, the phone, part two: an agent's page and the chat sheet. Drafted on 2 Dec 2026, checked against the merged code of L4 and L7c before the batch starts |
| L6 | Section 21: the companion as a drawer below 1181 px, overlay inertness, night/day contrast audit, command-bar/key polish, refreshed screenshots and design docs |
| L7a | Section 11, the iPhone Duo, part one: the rails, the cover's column, the deck |
| L7b | Section 12, the iPhone Duo, part two: Home and the command bar in each position |
| L7c | Section 13, the iPhone Duo, part three: an agent's pages in each position |
| C1, C2 | Section 16, one way to comment |
| L8 | Section 17, one sidebar: the rail expands into the team panel, and Home scrolls to the window's edge |
| M1 | Section 18, the morning brief |
| T1a, T1b | Section 19, going through what needs you: one thing at a time with what is behind it, and a question answered from an agent's face |
| R2 | Section 20, what a working agent does right now |

## 8. Home

This section applies in ordinary mode only. On the phone and in the iPhone Duo modes Home
stays as it is until L5 and L7. The root of the new Home is `div.today.home-v2`, so no style of
this section can reach the other modes.

### 8.1 The head

One row, `div.home-head`. Left: the date (`p.today-date`) over the headline (`h1.home-title`).
The headline is 34 px (new token `--fs-home-title: 34px`; `--fs-display` keeps its value). The
sub line under it ("1 agent working · 2 pages changed since you looked") shows as today when
nothing needs the owner. Right: today's capture field, unchanged. L3 replaces it.

### 8.2 The grid

`div.home-grid` under the head: two columns, `58fr 42fr`, with a 24 px gap between columns and
between cards. Each column is `div.home-col`.

| Column | Cards, top to bottom |
| --- | --- |
| Left | Needs you, Changed since you looked |
| Right | Your team, Next actions, Coming up |

- A card with nothing to show is not drawn.
- When the left column would be empty, "Your team" moves to it.
- When only one card exists, it spans both columns.
- The columns end together: the last card of the shorter column grows to the longer one's end.
- Two columns when the Home root is 960 px wide or wider, one column below that. The width is
  measured on the canvas, not on the window (a container query), because the team panel and
  the vault's chat change it. In one column the order is: Needs you, Changed since you looked,
  Your team, Next actions, Coming up.

Nothing else is drawn on Home in ordinary mode. The stage of request cards, "More that needs
you", "Working now", "Your spaces" and "Dashboards" are gone. What they showed is in the cards
below. Dashboards are reached from Files and from the palette.

### 8.3 Needs you

`section.card.home-needs`. Its head: "Needs you" and the count. One `div.req-row` per request,
in today's order, with a hairline between rows. A row holds:

1. the agent's character at 56, in its pose;
2. a text block: a small grey line (the agent's name, or "`<name>` asks" for a question) and
   the request in bold, two lines at most;
3. the buttons at the row's right end, side by side. A question with choices has one button
   per choice, the first one primary. Every other request has its one button with today's
   label.

The buttons stay at the right while the text block keeps 240 px. Otherwise they wrap under the
text, with their left edge on the text's left edge.

Answering works as today: the busy state, the other choices disabled, focus back to the
headline, and the row usable again after a failure. A click on a row outside its buttons opens
what it opens today.

The first four rows show. A quiet button "Show N more" under them shows the rest in place.

### 8.4 Changed since you looked

Today's card, with the class `home-changes`: the head with the count and "Mark all seen", four
rows, "Show N more".

### 8.5 Your team

`section.card.home-team`. Its head: "Your team" and, when rows are left out, a quiet button
"Show all N", where N counts every agent that is not archived. It shows all rows in place and
then reads "Show fewer".

One `div.team-row` per agent that is not archived, in the rail's order (C2.1). Six rows while
the "Needs you" card shows, ten when it does not.

A row holds the character at 36 in its pose, the name in bold, one grey line under the name,
and at the far right the state: a dot and "Needs you", "Working" or "Replied". A quiet agent
has no state.

The grey line is the first of these that applies:

1. what the agent waits for: its open question, "Waits for your OK: `<title>`", or "A run
   failed: `<title>`";
2. while it works, its live activity, with the working shimmer;
3. the title of its unread reply;
4. its space's status line;
5. "Active `<time>` ago", from its latest activity.

With none of them the row shows the name alone. A space with cards to update adds the tag
"N cards to update" after the line.

One pure function gives the line and the state of an agent, from the data the rail and the
dock already use.

A click on a row does what a click on that agent's face in the rail does. A working agent's
row also has a small "Stop" button before the state. No button stands inside another button.

### 8.6 Next actions and Coming up

"Next actions" is today's card. "Coming up" is drawn only when something is scheduled, with
today's rows (the time, the character, the agent and the label), five at most. It no longer
lists dashboards.

### 8.7 The quiet Home

When nothing needs the owner: the headline says "All quiet", the sub line shows, there is no
"Needs you" card, and the team card shows ten rows.

### 8.8 Loading and failing

The skeleton and the "Couldn't load Home" state keep working. In ordinary mode the skeleton
shows the two columns.

### 8.9 Nothing moves under a finger

An answer cannot be taken back, so Home never lets a tap land on another button than the one
the owner chose. This holds on every screen, also in the Duo.

1. **An answer goes only where the press began.** A choice is sent only when the press began
   on that same button and the button was not drawn again in between. Otherwise the tap does
   nothing, and nothing is sent. The keyboard and a screen reader, which press nothing, send
   as today.
2. **A redraw waits for the tap.** While a finger or the mouse button is down in Home, Home
   is not drawn again. The redraw waits until the click was delivered, or 350 ms after the
   release when no click comes, or 1 s after the press began, whichever is first. A finger
   that scrolls is another case: once the browser took the touch over for a scroll, the
   redraw waits until the finger has lifted and the scroll has come to rest, however long
   the scroll lasts, and at most 10 s. The 1 s is for a finger that rests on one place.
3. **After requests moved, the choices rest.** When a redraw puts a choice button in a place
   where it was not before, no choice button takes a press that begins in the next 500 ms.
   This holds whatever moved them: a request that arrived or went away, the owner's own
   answer, or "Answer" on another request, so a second tap by habit sends nothing. The
   buttons are drawn at 60 % for that time, with no motion, and the state ends by itself.
   The keyboard is not held back: focus stays on the same request's button.
4. **A redraw keeps the place.** The page, each half in the Duo and the team's strip keep
   their scroll position over a redraw, and focus stays as today.
5. **A choice shows its whole text.** A choice's label is never cut. It wraps inside its
   button, the button grows, and a button that does not fit beside the others takes a line
   of its own.
6. **Sending survives a redraw.** While an answer is being sent, the request's buttons are
   drawn busy and disabled, also after a redraw.

## 9. An agent's pages

This section applies in ordinary mode only. The phone keeps today's page header until L5.
The iPhone Duo modes get this header through section 13.

### 9.1 The header is one row

`header.page-head` is one row of `--head-h` (56 px) and never wraps. Today's second line (the
space's state, the comment buttons, the marking tools) moves into it. Only a narrow canvas
gets a second, slim row, for the level switch alone ("The level switch in a row of its own",
below).
Left to right:

1. The owner's character at 36, when the page has an owner.
2. `.page-who`, on one line: the folder path in small grey, then the agent's name in bold. A
   page with no owner shows the path and the page's name.
3. `.level-seg`, in the middle, when the owner has a space. As today, with one rule more: a
   count on the switch shows two digits at most. Over 99 it reads "99+", and the tab's name
   for a reader keeps the whole number. So the switch has a largest width, on every screen.
4. `.page-actions` at the right end. What it holds depends on the level:

| Level | Right end, left to right |
| --- | --- |
| Space | at rest: the state (`button.space-state`), "Version N" (`.space-ver-btn`), "Send N" and discard while drafts exist, "Comment" (`.space-comment-btn`, with the count of open comments when there are any), More. While commenting with the four tools (16.8): "Send N" and discard while drafts exist, `.tool-pill` (`.tool-seg` with the four tools and "Comment"), More (which holds "Version N" and any stale/problems action while the mode is on) |
| Notes | "Send N notes to `<agent>`" and the discard button while drafts exist, the marking tools (`.tool-pill`), More |
| Sources | as today |

The state of a space is one text button, `button.space-state`, in one of three forms:

- **Fresh**: grey, "Fresh · `<time>` ago", from the time the space was built. A click opens the
  versions menu, as "Version N" does.
- **Stale** (`.stale`, the attention colour): "N cards to update". A click opens a menu with
  one action, "Ask `<agent>` to update". The same action is the first item of the More menu.
- **Problems** (`.problems`, the danger colour): "N problems". A click opens a menu that lists
  them and ends with "Go back to version N". It has `role="status"`, so a reader hears it.

The row never wraps or overflows. When it is short of room it gives way in these steps, in
this order, and takes no step it does not need. It decides by measuring itself, not by a
fixed width, because what it holds changes.

1. The folder path is cut with an ellipsis, then hidden.
2. The fresh state hides. Stale and problems never hide.
3. "Comment" and "Version N" become icon buttons, and on a note "Send N notes to `<agent>`"
   becomes "Send N". The full words stay as the name a reader hears.
4. The agent's name is cut with an ellipsis, down to 64 px and never less.
5. The owner's character hides.
6. On a note, the discard button leaves the row, and More gets "Discard N notes".
7. In a header whose switch stands in a row of its own, when the row is still short: the
   agent's name hides. It stays the name a reader hears. (Added on 3 Dec 2026 with the
   fourth tool: in the Duo's book position a note with drafts needs 423 px after step 6
   and has 385.5 px.)

The level switch, More, the stale and the problems state, the marking tools and "Send N"
always show in full.

**The switch keeps its place.** While the switch stands in the row, its centre is the centre
of the row, at every level and in every state. What stands left and right of it cannot push
it. Each side has half of the row, less half of the switch and a gap of 16 px, and gives way
inside its half by its own steps, in their order: the left side by steps 1, 4 and 5, the
right side by steps 2, 3 and 6. Step 7 is not taken beside a switch. A side takes a step only when that side is short of room.
The left side never takes a step because the right side is short, and the right side never
because the left is.

So a click on a level, a space that turns stale or gets a problem, a note drafted, sent or
discarded, and a count that grows never move the switch sideways, not by one pixel. And the
left side, which holds the same at every level, does not change on a click on a level
either. A header without a switch has no halves: its row gives way by the seven steps as one.

**The level switch in a row of its own.** At step 6 the row still holds the name, the level
switch (about 250 px), the state, the tools or the buttons, and More. A window under 1181 px
with the team panel pinned or the companion open leaves the canvas 420 to 610 px, and that
is not enough, or enough only for a name cut to a few letters. So on a narrow canvas the
level switch stands under the row in a row of its own, `div.level-row`: 36 px high, as wide
as the canvas, its segments equally wide. The header is then 92 px high. The row above it
keeps the character, the name and the right end, and takes the six steps as before, each
only when it needs it.

- The switch stands in its own row when the canvas is narrower than a fixed width, at every
  level and in every state. A fixed width decides this on purpose: the switch must not move
  when the owner changes the level, drafts a note, or a space turns stale. The width is at
  least the smallest canvas at which both sides fit their half at their last
  step at every level and in every state: the switch at its largest ("Notes 99+", "Sources
  99+"), the right end with a state of two digits ("99 cards to update", "99 problems"),
  with "Send 99" and every marking tool, and on Sources. Measured with the system font of
  macOS and iOS, that canvas is 1044.7 px with a mouse and, since the fourth tool (Point,
  3 Dec 2026), 1060.7 px under touch (1058.8 px in WebKit; it was 1006.7 px with three
  tools), and the note with "Send 99", the tools and More is the limit in both. With a
  mouse the four tools are narrower, 32 px each at least, and take the room of the three,
  so that width did not change. Under touch each tool keeps 44 pt. The fixed widths are
  **1048 px with a mouse** and **1070 px under touch**. 1048 px is the canvas of a window
  of 1440 px with the team panel pinned at its usual width, so that window keeps one
  row. On a canvas of the fixed width or wider, no click on a level and no change of
  state moves the switch out of the row, as long as the counts beside it have two digits
  at most. With another system's wider font the safeguard below takes over.
- As a safeguard it also leaves the row whenever a side does not fit its half after its last
  step on a wider canvas. It then stays out at every level and in every state, until the
  agent whose pages these are changes or the canvas's width changes. A click on a level
  never brings it back into the row.
- It is the same element, moved, and never a copy. Focus stays on it when it had focus.
- If a row does not fit even then, the case is reported with its widths, and no further
  step is invented.

**An app's page.** The header of an app that is not a space carries chips: what it reads,
whether it is online, and its server's state. They give way with the steps above. At step 1
the two chips for what it reads and for the network hide, because More holds "Permissions".
At step 2 the server's chip hides while the server runs. A chip that says the server crashed
or cannot start never hides.

**Touch.** Under a coarse pointer every control of the header takes a tap on a box of at
least 44 by 44 px: the segments of the switch, the tools, "Send N", the discard button, the
state, "Version N", "Comment", the chips that are buttons, and More. The row measures itself
as before, so on a touched screen it gives way sooner. The fixed width below which the
switch stands in its own row is its own there (1070 px: the right end is the limit, and
its paddings are tighter under touch), and that row is 44 px high. With a mouse the sizes
are those of `../LOOK.md`.

The amber banner inside the space's view that asks for a permission (`.app-ask`) stays where
it is.

### 9.2 The notes margin

A note (a Markdown or Org page) gets a margin when the canvas is 1000 px wide or wider. The
width is measured on the canvas, not on the window.

- The page card is 720 px wide with the margin, and as wide as today without it.
- `aside.page-margin` stands right of the page card, 200 px wide, 24 px away, straight on the
  ground with no card. The card and the margin are centred together. The margin stays in view
  while the page scrolls.
- **"On this page"**: the page's headings of the second and third level, the third indented.
  A click scrolls to the heading. The heading in view is marked with `aria-current="location"`.
  This part is left out when the page has fewer than two such headings.
- **"Sources"**: the sources this page cites, by name. A click opens the source. This part is
  left out when the page cites none, and on a page with no owner.
- With neither part the margin is not drawn, and the card is centred alone, as wide as today.
- The marks in the page's own margin (change bars, drawn notes) keep their place and are not
  covered.

### 9.3 Room for the dock in a space

A space draws inside its frame, which the app cannot pad from outside. While the dock shows on
a space, the app tells the frame how much room the dock takes, and the kit adds that room at
the end of the space, so its last card can scroll clear of the dock. With no dock the room is
zero. A space that does not use the kit is not changed.

## 10. The command bar

The palette (`web/ui/palette.ts`) becomes the one place for words: search, ask and capture.
This section applies in ordinary mode only. On the phone and in the iPhone Duo modes the
palette and Home's capture field stay as they are until L5 and L7.

Peers has no editor: agents write and the owner steers (ADR 0001). So "capture" does not write
a file. It hands the text to the vault's agent, which files it, as Home's capture field does
today.

### 10.1 How it opens

- ⌘K or Ctrl K, and the rail's Search button, as today.
- `button.command-field` in Home's head, in the place of today's capture field: a pill 420 px
  wide with a magnifier, the text "Ask, capture or search" and the key hint "⌘K". It is a
  button, not a field. It opens the bar.

Home's capture field and its starters are not drawn in ordinary mode any more.

### 10.2 Its parts

`div.palette.command-bar`, 640 px wide and never wider than the window allows, in the upper
middle of the window over a veil. Top to bottom:

1. The field, with a magnifier. Its placeholder follows the mode: "Search pages, agents and
   commands", "Ask Vault…", "Capture a note…".
2. `div.cb-modes`: three chips, "Search", "Ask Vault", "Capture a note". The current one has
   `aria-pressed="true"`. Tab and Shift Tab move through the modes while the caret is in the
   field. The chips are buttons for the pointer. The text in the field stays when the mode
   changes.
3. The body, by mode (10.3 to 10.5).
4. One quiet line of key hints: "↑↓ move", "↵ open" (or "↵ send"), "tab mode", "esc close".

With no vault agent, the two chips "Ask Vault" and "Capture a note", their rows in 10.3 and
the chip row itself are not drawn, and the bar is today's search.

### 10.3 Search

- An empty field shows "Recent" and "Commands", as today.
- With text, the groups come in this order: "Pages" (names), "In pages" (the ranked results of
  the index, each with its excerpt), "Agents", "Commands", "Actions".
- "In pages" fills in as the owner types, from two letters on, about 150 ms after the last
  key. The row "Search text for …" goes. An answer for an older text never replaces the
  results of a newer one. A result opens the page at its line.
- "Actions" always holds two rows when there is text: "Ask Vault about "`<text>`"" and
  "Capture "`<text>`" as a note". They do what 10.4 and 10.5 do on Enter.
- Arrow keys move through every row, Enter runs the marked one, as today. A row under
  "Actions" is never marked by itself: Enter runs one only after the owner moved to it. While
  the answer for the current text is on its way, Enter waits for it.
- A search never ends in silence (added on 3 Dec 2026, batch J1; until then a search with no
  answer left the list empty until the owner typed again). A search with no answer after
  4 s is given up and asked once more. If that one fails too, or has no answer after 8 s,
  the place of "In pages" says "Search did not answer." with one row "Try again". The bar
  asks at most twice by itself. Enter stops waiting when the search is given up.

### 10.4 Ask Vault

The body shows one line, "Enter sends this to Vault and opens the chat.", and, while the field
is empty, the three starter chips Home's field has today. Enter sends the text to the vault's
agent in a new conversation, closes the bar, and opens the vault's chat as a click on "Open"
in today's "Sent to Vault" toast does.

### 10.5 Capture a note

The body shows one line, "Enter sends this note to Vault to file. You stay where you are."
Enter sends "Capture this as a note: `<text>`" to the vault's agent in a new conversation and
closes the bar. The owner stays on the page. A toast says "Sent to Vault to file" and offers
"Open".

### 10.6 When sending fails

The bar opens again with the text and the mode it had, and the failure shows as it does
today. Nothing the owner typed is lost. When the bar is already open with other text, that
text stays, and the failure's toast offers "Put it back", which opens the bar with the failed
text and its mode.

## 11. The iPhone Duo, part one: the rails, the cover's column, the deck

This section applies in the iPhone Duo modes only (`data-duo-mode` other than `none`). The
ordinary phone, the tablet and the desktop do not change here.

What ADR 0016 and the repository's skill `iphone-duo-web-ui` fixed stays: the six modes and
the order in which they are detected, the safe areas read at run time, the clearances of the
cover's side column, the rule that nothing crosses a fold, and the 11 views of the Duo check.
This section changes what stands in the rails. Part two (L7b, section 12) changes Home and
brings the command bar. Part three (L7c, section 13) changes the pages.

### 11.1 The rail of the open positions

In open-vertical, open-horizontal and folded-book, today's rail of seven icons (Home, Agents,
Files, Tasks, Chat, Search, Settings) becomes the rail of section 2.1, with these differences:

- Its width is 64 pt in open-vertical and 58 pt in open-horizontal and folded-book. In
  folded-book it stands in the left half.
- Top to bottom: the vault mark, Home, Tasks, Search, the Team button, a hairline, the crew's
  faces, "+N" when faces are left out, and Settings at the bottom. There is no Inbox button,
  no Chat button and no Files button.
- Home and Tasks carry their counts as in 2.1.
- The Team button opens and closes the team panel as the drawer this position has today. The
  panel's switch "Agents" and "Files" is the way to Files.
- A tap on a face opens that agent's place, and its chat where this position shows a chat
  (the right pane, the lower part, the right half). The face of the agent whose place is open
  is marked as in 2.1. A tap on an agent's row in the team panel does the same.
- The vault's agent always has a face, because this rail has no Chat button. When it would
  be among those left out, it takes the last place that shows.
- Every button is at least 44 pt in both directions. The rail never scrolls, and counts the
  faces that do not fit in "+N", which opens the team panel.

### 11.2 The deck of the laptop position

In folded-l the bottom half keeps its deck bar. Its first button becomes "Team" in place of
"Vault": it opens the team panel inside the bottom half. The vault's menu moves into the
panel's head, where the vault's name already opens it. Home, Tasks, Search and the page's
controls stay. Nothing crosses the fold.

### 11.3 The cover's side column

On the closed phone, installed, the app owns the lower part of the side column. Its round
buttons are 46 pt circles. The first begins 188 pt from the top or further down (132 pt
sideways), and the capsule ends 638 pt from the top or higher up.

| Screen | Round buttons, top down |
| --- | --- |
| Home, Team, Files | "New", then the face of the agent that needs the owner most, with the number of requests as a badge |
| An agent's page | Back, the agent's face (opens the chat), More (the page's menu, which also holds marking) |
| The chat | Back to the page, New conversation |
| Sideways, any screen | One button: "New" on Home, Team and Files, Back on a page and in the chat |

- "New" opens the capture the cover has today.
- The face with the badge shows only while something needs the owner. It is the agent of the
  first request Home lists, and the badge is the number in Home's headline. Its `aria-label`
  is "`<name>` needs you", or "`<name>` and N more need you". A tap goes Home, to its top,
  and puts focus on that request's first button. Nothing is moved on Home.
- When the round buttons and the capsule do not fit between the two clearances, the gap
  between them closes, then the capsule gives up places from its end, down to two. The
  column never scrolls.
- The capsule holds four places: Home, Team, Files, Search. "Team" is the list the capsule
  calls "Agents" today.
- The gear leaves the column. Settings and the vault's menu are reached from a button in
  Home's head, the one the cover already has where the app does not own a column.
- The edit button leaves the column on a page: marking is in More.

Where Safari keeps the side strip for itself, the cover shows the phone's layout with its tab
bar, as today. That view changes with the phone, in L5.

### 11.4 Words

In the Duo modes the list of agents is called "Team" wherever it was called "Agents" as the
name of a place: the capsule, the deck, the rail's button. The panel's own switch keeps
"Agents" and "Files".

## 12. The iPhone Duo, part two: Home and the command bar

This section applies in the iPhone Duo modes only. The ordinary phone, the tablet and the
desktop do not change here. On the upright cover in Safari, where the app owns no column
(11.3), Home and the palette stay as they are until L5.

### 12.1 One Home

In every Duo position Home is the Home of section 8, drawn by the same module, with the root
`div.today.home-v2`. The rules of 8.3 to 8.8 hold unless this section says otherwise. The old
parts go from the Duo as they went from the desktop: the stage, "More that needs you",
"Working now", "Your spaces", the top grid, the capture field with its toggle, and the four
tabs of the book's right half.

| Position | Home's canvas, about | Columns |
| --- | --- | --- |
| Cover, upright, column owned | 382 pt | one, with a lead request and the team as a strip (12.3) |
| Cover, sideways | 594 pt, 538 pt in Safari | two, `54fr 46fr` (12.4) |
| Open, upright | 605 pt | one, as 8.2 gives it |
| Open, sideways | 893 pt, 450 to 570 pt beside a chat | two, `58fr 42fr`, when the canvas is 700 px wide or wider, one below that |
| Book | 406 pt and 464 pt | one per half (12.5) |
| Laptop | 669 by 424 pt, the top half | two, `54fr 46fr` (12.6) |

The width is measured on the canvas, as in 8.2. In the open, sideways position the team panel
no longer stands beside Home: it opens over Home from the rail's Team button (11.1).

### 12.2 The head

The date over the headline, as in 8.1. The headline keeps the size it has in that position
today. On the sideways cover and on the laptop the head is one row: the headline, then the
date in its short form.

`button.command-field` (10.1) stands in the head. It takes the room the head has left, 420 px
at most. With less than 200 px left it stands under the headline at the head's full width.
Two positions have none: the upright cover with the column owned, where "New" and Search are
in the column, and the laptop, where Search is in the deck.

On the cover, the button for Settings and the vault's menu stays in the head (11.3).

### 12.3 The cover, upright

One column, top to bottom:

1. **Needs you.** `section.card.home-needs`. The first request is the lead,
   `div.req-row.lead`: the character at 56 and the text beside it, then its buttons under
   them, one per line, each as wide as the card and at least 48 pt high. Every other request
   is a compact row: the character at 44, the text in two lines at most, and one button at
   the right. A request that is not a question keeps today's button. A question with choices
   shows "Answer", which makes that request the lead and puts focus on its first answer. A
   tap on a compact row outside its button opens what it opens today.
   The lead is the first request when Home comes into view, and it stays the lead while it
   is there. A request that arrives later joins as a compact row, wherever it stands in the
   list: what the owner is reading does not turn into another request by itself. The lead
   changes in three cases only: the owner picks another request with "Answer"; the owner
   taps the face in the column (11.3), which shows the first request; or the lead is gone,
   answered here or somewhere else. In the last case the first request that is left becomes
   the lead. An answer to a request that is not the lead leaves the lead alone. When the
   list is cut to its first four and the lead is not among them, the lead takes the fourth
   place.
2. **Your team**, as a strip with no card: the heading, then `div.team-strip`, one
   `button.team-face` per agent that is not archived, in the rail's order. A face holds the
   character at 56 in its pose and, under it, the state's dot and the name in two lines at
   most. The strip scrolls sideways and never the page. A tap does what the agent's face in
   the rail does. Its `aria-label` is the name and the state. There is no "Stop" here: it is
   in the agent's chat.
3. "Changed since you looked", "Next actions" and "Coming up", as in 8.4 and 8.6.

### 12.4 The cover, sideways

The cards stand in the two columns of 8.2. The first request is the lead, with its buttons
side by side under the text, and the others are compact rows, as in 12.3. "Your team" is the
card of 8.5 with four rows, and a row holds the character at 36, the name and the state,
with no grey line. The lead request and the team's first three rows fit the screen without a
scroll when the lead has two answers.

### 12.5 The book

The left half, right of the rail, holds the head without the command field and Home's left
column. The right half holds the command field and Home's right column. Each half scrolls by
itself, and nothing crosses the fold. When the left column would be empty, "Your team" moves
to it, as in 8.2.

The vault's chat opens in the right half in the place of Home's right column: from "Ask
Vault", from the vault's face, and from "Open" in a toast. The close button in its head
brings Home's right column back. Agents and Files are in the team panel, and Tasks is in the
rail, so the four tabs are not needed.

### 12.6 The laptop

The top half shows Home: the one-row head and the two columns of 12.4, scrolling inside the
top half. The bottom half keeps its deck and the vault's chat and does not change here.

### 12.7 The command bar

The bar of section 10 works in every Duo position: the three modes, the results that fill in
as the owner types, asking, capturing, and what happens when sending fails.

- It opens where the palette opens in that position today, and never crosses a fold or the
  cover's column. It is 640 px wide, and never wider than its area less 16 px.
- It opens from the command field, from every Search button (the rail, the capsule, the
  deck), from ⌘K, and from "New" in the cover's column, which opens it in the mode "Capture a
  note". With no vault agent "New" is not drawn.
- The line of key hints is not drawn on the cover. The chips never wrap: they shrink, and
  below that their row scrolls sideways.
- "Ask Vault" opens the vault's chat in the place this position shows a chat: the lower
  part, the right pane, the right half, the bottom half, or the cover's sheet.
- While the keyboard is open the field and the first results stay in view.

## 13. The iPhone Duo, part three: an agent's pages

This section applies in the iPhone Duo modes only. The ordinary phone, the tablet and the
desktop do not change here. On the upright cover in Safari, where the app owns no column
(11.3), a page keeps the phone's header until L5.

### 13.1 One header

In every Duo position a page's header is the header of section 9.1, drawn by the same code:
the same parts, the same three forms of a space's state, the same six steps by which the row
gives way, decided by measuring. The old header of the tablet and the Duo goes, with what
only it carried: the second row of controls, the third row a space had on the cover
(`.space-subbar`), and the buttons for the tree, for Home and for Search, which the rail, the
deck and the column have now (`.tree-toggle-inline`, `.duo-book-nav`, `.tablet-quick-nav`).

The document holds one level switch (`.level-seg`). Where a position has no room for it in
the row, it stands in a slim row of its own under the title row (13.2). It is the same
element, moved, and never a copy.

### 13.2 One row or two

Whether the switch stands in the row is decided by the position, not by what the row holds
at that moment, so the switch never moves under a finger while the owner changes the level,
drafts a note or a space turns stale. The widths of 9.1 that move the switch out on a narrow
canvas do not hold in the Duo: this table stands in their place.

| Position | Canvas, about | Form | Title row | The row's right end |
| --- | --- | --- | --- | --- |
| Cover, upright, column owned | 382 pt | two rows | 44 pt | the state of a space, and nothing else |
| Cover, sideways | 594 pt, 538 pt in Safari | one row | 42 pt | the state of a space in its short form, More |
| Open, upright | 605 pt | two rows | 50 pt | as 9.1 |
| Open, sideways | 893 pt, about 521 pt beside a chat | two rows | 46 pt | as 9.1 |
| Book | 406 pt, the left half | two rows | 44 pt | as 9.1 |
| Laptop | 669 pt, the top half | one row | 42 pt | More |

- **One row**: the character, the name, the switch, the right end. The rule of 9.1 holds:
  the switch's centre is the row's centre, and each side gives way inside its half. In
  this form the switch draws no counts, so its width is the same for every agent and the
  row always fits: the right end is 44 pt or two buttons of 44 pt, and the left side gives
  way by steps 1, 4 and 5. The two positions with one row are the ones where height is
  scarce.
- **Two rows**: the title row holds the character, the name and the right end, with the six
  steps of 9.1 as one, because no switch stands in it. Under it stands `div.level-row`,
  36 pt high, with the switch at the full width of the canvas and its segments equally
  wide, with its counts ("99+" over 99, as 9.1 says). Each segment keeps a target of
  44 pt, as the switch has in that position today. Both rows stay at the top of the
  page's pane while the page scrolls.
- The header is never taller than its title row, or its title row and 36 pt, plus the safe
  area at the top where the position has one.
- **Targets are measured where a finger lands.** Every control of the header takes a tap on
  44 by 44 pt, and that means the area in which a tap reaches the control, not the box
  its styles draw. A row of 36 or 42 pt is lower than a target, so a control's target may
  reach past the header's lower edge, by up to 8 pt, over the first points of the page. It
  never reaches up into another row, and never over another control or a picture: in the
  two-row forms the switch's extra height is all below it, and each button of the title
  row has the row's full height to itself. No control's target is smaller than it was
  before this section.
- The form never changes inside a position: not when the chat pane opens or closes, not
  with the level, and not with what the row holds. The fixed widths and the safeguard of
  9.1 do not act in the Duo. The open, sideways position has two rows because a note's
  right end ("Send N", the tools, More) does not fit a half of its 893 pt beside a
  switch at the centre.
- If a row still does not fit after step 6 in a position, the builder reports the case with
  its widths and invents no step.

### 13.3 Where the page's controls are

The controls are those of 9.1: the state of a space, "Version N", "Comment" with its count,
the marking tools, "Send N notes" with the discard button, and More.

- **Open, upright and sideways, and the book**: in the title row's right end, as 9.1.
- **The cover, upright**: Back, the agent's face and More are in the column (11.3). The title
  row keeps the state of a space only. "Version N" and "Comment" (with the count of open
  comments) are items of More, above "Mark page". On a note nothing stands in the right end:
  marking and sending are in the column, as today.
- **The cover, sideways**: the column holds Back. The row holds the state of a space in its
  short form and More, and More holds "Version N", "Comment" and marking. The page keeps
  its dock.
  The short form is `button.space-state.short`, a round button of 44 pt: an icon in the
  state's colour (stale: the attention colour, problems: the danger colour) with the count
  as a small badge. A reader hears the full words ("3 cards to update", "2 problems"), a
  tap opens the same menu as the long form, and problems keep `role="status"`. A fresh
  space draws none.
- **The laptop**: the title row holds More. The deck in the bottom half holds the page's
  controls, as 11.2 says, in the forms of 9.1: the state of a space as `button.space-state`,
  "Version N", "Comment" with its count, and on a note "Mark" with the tools and "Send N".
  The deck measures itself as the header does. When its controls do not fit its width, the
  page's controls give way by the steps of 9.1's right side (a fresh state is not drawn,
  "Version N" and "Comment" become icons, "Send N" takes its short form, a note's discard
  moves to More), and "Send N" is always in view. Only when the last step is not enough
  does the deck scroll sideways, and then its cut edge fades, so that the owner sees there
  is more. Its buttons are not lower than they were before this section.

The docks do not change: a position that hides the page's dock today hides it, and a
position that shows it shows it. Section 9.3 holds where a dock shows on a space. The notes
margin of 9.2 needs a canvas of 1000 px, which no Duo position has, so it is not drawn.

### 13.4 Menus stay in their area

Every menu a header or a deck opens (the state's menu, the versions, More, History) opens
inside the area its button stands in: the content area beside the cover's column, the left
half of the book, the top half of the laptop for the header and the bottom half for the
deck. A menu that is taller than its area, less 8 pt at each end, gets that height and
scrolls inside itself. No menu crosses a fold or goes under the cover's column.

This is a rule for the Duo. Outside it (the desktop, the tablet, the ordinary phone) every
menu opens where it opened before this section, to the pixel. That place is not the same
for every menu, and it stays as it was: the versions and History open 4 px below their
button's lower edge; More, the state's menu and the chat's More open from their button's
middle. Outside the Duo the Duo's placing does not act at all.

### 13.5 Marking on the cover

The column while the owner marks a page is as today: "Stop marking", the three tools, and
"Send N notes" while drafts wait. One rule is new. When these round buttons and a capsule of
two places do not fit between the two clearances (Safari with the side column, a draft
waiting), the capsule is not drawn while marking, and "Stop marking" brings it back. The
column never scrolls and nothing of it passes a clearance.

The count of places the capsule keeps (`coverCapsuleCount`) takes its sizes from the styles
at run time, not from numbers copied into the code.

## 14. The phone, part one: the bar, Home, Team, new, search

This section applies on the ordinary phone: a window under 820 px in ordinary mode. It also
applies in the two closed positions of the iPhone Duo while the app owns no column (Safari,
11.3), which run the phone's code. There the parts are the same and the sizes stay those the
Duo's styles give them, unless this section says otherwise. The tablet, the desktop and the
Duo positions with a column or a rail do not change here.

The Duo's sideways cover in Safari is wide and low (594 by 406). It keeps the Home of 12.4
with its two columns and its command field, and the Duo's command bar of 12.7. From this
section it gets the bar's five places, the Team tab and the new sheet.

The phone has the shell's three parts in its own form: the tab bar stands for the rail, the
Team tab for the team panel, and a page's dock, which opens the chat as a sheet, for the
companion. An agent's page and the chat sheet are section 15.

### 14.1 The tab bar

`nav.tabbar`, five places in this order:

1. **Home**, as today, with its dot when something needs the owner.
2. **Team**: today's Agents tab under a new label. The state's value stays `agents`.
3. **The centre button**, `button.tab-new`: a filled circle of 52 px in the primary colour
   with a plus of 24 px and no label. `aria-label="New"`, `aria-haspopup="dialog"`. It opens
   the new sheet (14.4). It stands inside the bar, and the bar keeps today's height.
4. **Files**, as today.
5. **Search**, as today. It opens the search of 14.5 and is never the current place.

The bar shows on the root screens only, as today. With no agent at all to send to, the centre
button is not drawn and four places share the bar.

In the Duo's closed positions without a column the bar keeps its form (a row under the
upright cover, a column at the left of the sideways cover) and gets the same five places. The
circle is 44 px there.

### 14.2 Home

Home on the phone is the Home of section 8, drawn by the same module, in the layout of 12.3:
one column with a lead request and the team as a strip. The rules of 8.3 to 8.9 hold.

- The head: the date over the headline, as 8.1, with the headline at today's size (34 px).
  The Settings button stays at the head's right. There is no command field: Search is in the
  bar and the centre button is beside it.
- The strip's head is "Your team" and, at its right, a quiet button "All N", where N counts
  every agent that is not archived. It opens the Team tab.
- The demo notice stays, under the head.
- The old Home goes from the phone as it went from the desktop and the Duo: the stage, "More
  that needs you", "Working now", "Your spaces", the capture field with its starters, and
  the capture toggle of the upright cover. `renderToday()` keeps the hand-over and nothing
  else.

"Stop" for a working agent is where it is today: in the agent's menu on the Team tab and in
its chat.

### 14.3 The Team tab

The title stays "Your team". Under it:

- The chips, `div.grp-filter`, in this order: "All N", pressed at the start; "Needs you N",
  drawn only when N is not 0; then today's chips of the groups. N of "All" counts every agent
  that is not archived. N of "Needs you" counts the agents that wait for the owner: an open
  question, an approval, a review, or a failed run. One chip is pressed at a time, and a tap
  on the pressed chip goes back to "All". The row scrolls sideways, as today.
- Under "All": one list of every agent that is not archived, in today's order of need, with
  no labels of groups between them, then "Archived (N)" as today. Under "Needs you" and under
  a group: that part of the same list, in the same order.
- A row keeps today's parts: the character at 52, the name, one grey line, the state, and
  the More button. The grey line and the state come from the pure function of 8.5, so the
  rail, Home and this list say the same. The state is a dot and its word: "Needs you",
  "Working" or "Replied". A quiet agent has none.

The team panel of wider screens and of the Duo (section 3) shares this list's code and keeps
its own form: no "All" chip, no "Needs you" chip, and its labels of groups.

### 14.4 The new sheet

One place to write a note or a question, from every root screen. It hands the text to an
agent, as the command bar does (10.4, 10.5): Peers has no editor.

`div.new-sheet`, a sheet from the bottom over a veil, with `role="dialog"`,
`aria-modal="true"` and `aria-label="New"`. Top to bottom:

1. The grabber, and a row with the title "New" and, at its right, a close button of 44 px.
2. The text area, with the placeholder "Write a note or ask something". It has the focus
   when the sheet opens, so the keyboard is up. It is four lines high at the start, grows
   with the text while the sheet has room, and scrolls inside itself after that.
3. "Send to": `div.new-to`, a `radiogroup` with that name. One `button[role="radio"]` per
   agent that is not archived: the vault's agent first, then the others by their latest
   activity. A cell holds the character at 56 and the name under it, in two lines at most.
   It is 80 px wide and the row scrolls sideways. The chosen one has the active background.
   The order is taken when the sheet opens and stays while it is open: an update from the
   server never moves a cell under a finger. An agent that appears meanwhile is added at
   the end.
   At the start the vault's agent is chosen, or the first agent when the vault has none.
4. Two buttons side by side, each at least 48 px high: "Save as note" and, as the primary
   one, "Ask `<name>`" with the chosen agent's name. When "Ask `<name>`" does not fit its
   half in one line, the two buttons stand one above the other at full width, "Ask" first.
   Both are disabled while the text is empty.

What the buttons do:

- **Save as note** sends "Capture this as a note: `<text>`" to the chosen agent in a new
  conversation. The sheet closes and the owner stays where they are. A toast says "Sent to
  `<name>` to file" and offers "Open".
- **Ask `<name>`** sends the text to the chosen agent in a new conversation, closes the
  sheet and opens that agent's chat, as a tap on the agent in the Team tab opens it.
- With a keyboard, ⌘ Enter or Ctrl Enter asks. Enter alone is a new line.

Rules:

- **Nothing typed is lost.** A sheet that is closed without sending keeps its text and its
  agent until they are sent, cleared or the app is loaded again. A sheet that holds only
  spaces and line breaks holds no text. When sending fails, the failure shows as it does
  today, and:
  - when the sheet holds no text, open or closed, it opens again with the failed text and
    its agent;
  - when the sheet holds other text by then, open or closed, that text and its agent stay
    as they are, and the failed text goes on the sheet's list of **unsent messages**. The
    failure's toast offers "Put it back";
  - the list does not depend on the toast. It lives as long as a draft does: until the
    owner puts its texts back, or the app is loaded again. A toast that leaves, another
    toast, a later failure and a later send that works never take a text off it;
  - while the list holds a text, the sheet shows one row above the text area,
    `div.new-unsent` with `role="status"`: "1 message was not sent" (or "N messages were
    not sent") and the button "Put it back", with a target of 44 px. In the compact form
    the row is one line and scrolls with what stands above the foot. The centre button of
    the tab bar carries the attention dot then, and a reader hears "New, 1 not sent";
  - "Put it back", in the toast or in the row, opens the sheet, adds every text of the
    list under what is there, in the order they failed, each after an empty line, and
    empties the list. It never replaces text. With no text there, it also chooses the
    agent of the first of them again. A second tap adds nothing.
  The text comes back as it was typed, with its spaces at both ends.
- **It closes** by the close button, a tap on the veil, a drag down on the grabber or the
  title row past a quarter of its height, and Escape. Focus goes back to the centre button.
- **It stands on the keyboard.** The sheet is never higher than the room above the keyboard
  less 24 px, whatever that room is, and its two buttons are always in view: they are the
  sheet's foot and never scroll. When the room is too small for the full form with the
  text area at two lines (the form is measured, not a fixed number), the sheet takes the
  compact form: the title row is not drawn, the cells of "Send to" become one line of
  chips of 44 px (the character at 28 and the name), the two buttons stand side by side,
  and the text area gets what is left. When even that does not fit, as in the Duo's
  sideways cover in Safari, what stands above the foot scrolls inside the sheet, and the
  line with the caret stays in view.
- **It is built as the chat sheet is**: the same motion, a fade with reduced motion, the
  page behind it inert, focus kept inside. The bottom safe area is its padding.
- **A sheet that closes always ends.** Once a close has begun, the sheet and its veil are
  gone and the page behind takes taps and keys again within the time of its motion and a
  short margin, whatever happens to that motion meanwhile: the keyboard going down, the
  sheet's height changing, the screen turned, the window hidden and shown, a motion the
  browser never runs. The motion's end is one way to finish and never the only one. The
  same holds for the chat sheet (15.3) and for every sheet and veil that makes the page
  behind it inert.
- With no vault agent the row starts with the first agent. With no agent at all the centre
  button is not drawn (14.1).

### 14.5 Search

The Search place opens the command bar of section 10 in the phone's form: the whole screen,
as the palette is today, with the field and "Cancel" at its right, then the results.

- The body is the search of 10.3: "Recent" and "Commands" for an empty field, and with text
  "Pages", "In pages" with the ranked results that fill in as the owner types, "Agents",
  "Commands" and "Actions". The row "Search text for …" goes.
- There are no chips for the modes and no line of key hints: on the phone a note or a
  question starts at the centre button. The two rows of "Actions" stay and do what 10.4 and
  10.5 say.
- When sending fails, 10.6 holds.

After this the old palette is gone: `web/ui/palette.ts` builds the command bar on every
screen.

## 15. The phone, part two: an agent's page and the chat

A draft of 2 December 2026. The lead checked it on that day against the code with L4 and L5a
merged (the chat's composer, its alert row, the trail's head, the "Comment" button) and
against L7c's header as built with its fix round (`pageHeaderFor` and `unifiedHeader`).

This section applies where section 14 applies: on the ordinary phone, and in the two closed
positions of the iPhone Duo while the app owns no column (Safari, 11.3), which run the
phone's code. There the parts are the same and the sizes stay those the Duo's styles give
them. One exception: the sideways cover already has its header from section 13 (one row of
42 pt with Back) and keeps it, so 15.1 is for the ordinary phone and the upright cover, and
15.2 and 15.3 are for all three. The tablet, the desktop and the Duo positions with a
column or a rail do not change here.

Today the phone stacks up to three rows above an agent's page (the top bar, the row of the
level switch, and on a space a row with the version and "Comment"), about 160 px. After this
section the header is 92 px, and nothing else stands between it and the page.

### 15.1 The header

The page's header is the header of 9.1, drawn by the same code, in the two-row form of
13.2. The phone's own header goes with what only it carried: `.view-bar`, `.space-subbar`,
and the line "Open chat" under a space's name.

One function decides, as for every other screen. Today `pageHeaderFor` knows the Duo's
positions, and the phone and the upright cover without a column are kept out of it by
`usesUnifiedPageHeader`, which sends them to an older header. After this section the phone
is one more position of `pageHeaderFor`, the upright cover without a column is unified too,
and the older header is gone with every branch that asked for it (the second half of
`header()` in `web/ui/page.ts`, the "legacy" kind in `web/ui/spacehead.ts`, and the same
question in the notes screen and the menus). The spec gets what the phone's form needs and
no position had before: the name over a sub-line in place of the path and the name in one
line, and the state of a space drawn as that sub-line.

**The title row**, `--head-h` (56 px) under the top safe area, left to right:

1. Back, a round button of 44 px. The character beside it never takes a tap meant for
   Back: its picture reaches past its box, and that part lets taps through.
2. The owner's character at 32.
3. `.page-who`, in two lines: the agent's name in bold, and under it one small grey line,
   the **sub-line** (13 px). Each is cut with an ellipsis when it is too long. What the
   sub-line says depends on the level:

   | Level | The sub-line |
   | --- | --- |
   | Space | the state of the space and its version (below) |
   | Notes | the page's path inside the agent's folder, cut at its start |
   | Sources | none: the name stands alone, centred in the row's height |

   A page with no owner shows its own name in bold over its folder's path.
4. The right end: More, a round button of 44 px, and nothing else. On the page of an app
   that is not a space the app's chips stand before More and give way as 9.1 says.

The row never wraps and gives way by the steps of 9.1. With one button at its right end it
seldom needs one.

The phone's other screens that had the older header (Settings, Tasks, an agent's settings)
get the same title row: Back and the screen's name, as the header of 9.1 draws them, and no
level row. Home has no header, as today.

**The level row**, `div.level-row`, under the title row when the owner has a space: 36 px
high, the switch at the full width less the side margins of 16 px, its segments equally
wide. Each segment takes taps on 44 px of height, measured where a finger lands (13.2): the
8 px it needs beyond the row are all below it, over the first points of the page, and none
reach up into the title row. It is the same element as on every other screen. An agent
without a space has no level row, and its header is the title row alone.

On the upright cover in Safari the title row keeps its 53 pt, and the rest is the same.

Both rows stay at the top while the page scrolls.

**The state of a space** is `button.space-state`, as in 9.1, and on the phone it is the
sub-line. Its words:

- **Fresh**: grey, "Fresh · `<time>` ago · Version N". A tap opens the versions menu.
- **Stale**: the attention colour, "N cards to update · Version N". A tap opens a menu with
  "Ask `<agent>` to update" and, under a divider, "Versions", which opens the versions menu.
- **Problems**: the danger colour, "N problems · Version N", with `role="status"`. A tap
  opens the menu that lists them, with "Go back to version N" and then "Versions".

The button's box covers both lines of `.page-who`, so it takes a tap on 44 px or more, and
a reader hears the state's words. There is no separate "Version N" button on the phone.
Stale and problems are never cut: the name is cut first.

The mockup `img/m-phone-space.jpg` draws this line under the switch, where it would scroll
away with the page. A space draws inside its own frame, which the app cannot scroll a line
of its own with. As the name's second line the state costs no height, is there for every
space, and a stale or broken space still says so after the owner scrolled.

**More** holds what the header no longer shows: on a space "Comments (N)" when comments are
open and "Comments" when the space has comments and none is open (15.3), on a note
"Discard N notes" while drafts wait, and everything it holds today.

### 15.2 The dock

`div.dock` floats over the page at the bottom: 16 px from each side and 12 px above the
bottom safe area, with `--shadow-pop` on its parts and no bar behind them. The page shows
between and around them. Left to right:

1. `button.field`, a white pill of 52 px: the agent's character at 28 and one line of text.
   The line and its dot follow the rule of 2.2 (the agent's open question, "Needs your OK",
   the first line of an unread reply, else "Ask `<agent>`…"), from the same function. A tap
   opens the chat sheet with the caret in the composer.
2. While drafts wait on a note: `button.done`, "Send N", a primary pill of 52 px. The
   field's line is cut to make room.
3. One round white button of 52 px:
   - on a note, `button.mark-btn`, a pen, named "Mark";
   - on a space, `button.dock-comment`, a speech bubble, named "Comment", with the count of
     open comments as a badge when there are any;
   - on any other page none, and the field takes the width.

Where there is no dock today (Sources, an open note of the notes screen) there is none.

**While the owner marks a note** the dock is one white pill of 52 px across the width: "Stop
marking", the three tools, and at its right "Send N" while drafts wait. As today, in this
form.

**While the owner comments on a space** (a tap on "Comment") the dock is one white pill of
the same size: "Stop commenting", the words "Tap a card to comment", and at its right
"N open" when comments are open, which opens the comments (15.3). A tap on a card goes on as
today.

**Room for the dock.** The page's scroll area gets padding at its end of the dock's height
and 24 px, so the last line scrolls clear. A space gets that room through its frame, as 9.3
says. Nothing the page fixes to its own bottom lies under the dock.

With the keyboard up, the dock is not drawn.

### 15.3 The chat sheet

The sheet keeps its size, its grabber, its veil and the ways it closes. Behind it the page's
header shows, dimmed. What changes is its head and its composer.

**One header row**, `.bot-head`, 56 px, left to right:

1. The agent's character at 36.
2. `.who`, two lines: the name in bold, and under it `button.conv-current`: the state's dot
   and word ("Needs you", "Working", "Replied", from the function of 8.5), then the
   conversation's title, cut with an ellipsis, the count of unread replies, and a caret. A
   quiet agent shows the title alone. A tap opens the list of conversations, as today. The
   list's first row is "New conversation".
3. More, 44 px. It keeps today's items and gets "New conversation".
4. Close, 44 px.

The "+" button for a new conversation leaves the row. The row of tabs (`.pane-tabs`) is not
drawn on the phone. The sheet's other views have one header row each, in the same height:

- **Comments** of a space: the title "Comments" with the count of open ones, and Close. It
  opens from "N open" in the dock and from "Comments (N)" in More. More holds "Comments (N)"
  in every position where the chat has this form, the sideways cover in Safari among them:
  its one-row header has no button for the comments, and without the row of tabs nothing
  else there leads to them. With no open comment the item reads "Comments" and stays as
  long as the space has a comment at all: the list also holds the ones that are applied,
  declined or failed, and the row of tabs showed them at any time.
- **A card's trail**: one row: Back, the card's title, Close. Today it has a bar and a
  title block under it.

The alert row under the head (`.bot-alert`) stays when it says more than the head does: an
error, a pause, changes to review, or a request that waits in another conversation. When the
request is in the conversation on screen, the head's "Needs you" and the request's card say
it, and the row is not drawn.

**The composer** is one row, `.composer-row`:

1. `button.composer-add`, round, outlined, 44 px, a plus, named "Add", with
   `aria-haspopup="menu"`. Its menu: "This page" (on a space "This space"), checked while
   it is attached; "Mention an agent…", which does what the @ button does today; and "Model:
   `<model>` · `<effort>`", which opens the model sheet.
2. The text area, a pill with the placeholder "Message `<agent>`". One line high at the
   start, it grows to five lines and scrolls inside itself after that. Its text is 16 px or
   larger.
3. `button.send-btn`, round, primary, 44 px. It is disabled while the text area is empty.
   While the agent works and the text area is empty, it is "Stop" instead: a square in an
   outlined circle, named "Stop", and a tap stops the agent as "Stop" in More does.

Around the row:

- **The chips** (`.ctx-chips`: the attached page or space, a selection) stand above the row
  while the text area has the focus or holds text, and whenever a selection is attached. At
  rest, with nothing typed, they are not drawn: the sheet was opened from this page, and the
  "Add" menu says what is attached. They never come or go under a finger: when the focus
  leaves the text area because the owner presses something in the sheet, the chips stay
  until that press has ended and done its work, and go only then (8.9).
- **The model line**: under the row, centred, one quiet line of 13 px, "`<model>` ·
  `<effort>`". It is `button.model-chip` and opens the model sheet. Its box is 44 px high,
  counting the sheet's bottom padding it stands in. With the keyboard up it is not drawn,
  and the "Add" menu holds the model.
- The @ button and the hint line leave the composer.
- **Enter is a new line where there is no keyboard to hold Shift on.** Today Enter sends on
  every screen, so on a phone a message cannot have a second line. From here on: where the
  device has no fine pointer (`(any-pointer: fine)` does not match: a phone, the iPhone Duo
  in every position, a tablet without a trackpad), Enter adds a line and the send button
  sends; ⌘ Enter and Ctrl Enter send too. Where it has one, Enter sends and Shift Enter adds
  a line, as today. It is one composer, so this holds for each of its forms, and the hint
  line is drawn only where it is true. The new sheet does the same (14.4).

So the composer is two slim lines at rest (the row and the model) and two while typing (the
chips and the row).

**The chat as a screen** (opened from Home, the Team tab or the new sheet, not from a page)
has the same header row with Back at its left in place of Close, no grabber, and the same
composer.

Rules:

- **A sheet that closes always ends**, as 14.4 says for the new sheet.
- **Nothing typed is lost.** A draft stays in the text area when the sheet closes, when the
  owner changes the conversation or the agent and comes back, and when sending fails. Each
  conversation has its own draft, kept while the app is open. When a send fails, its text
  goes back into the text area of its conversation: alone when the area is empty, and in
  front of what the owner typed since, with one empty line between, when it is not. What
  the owner typed since is never replaced, and the caret stays where it was in it.
- **The conversation on screen changes only by the owner's own act.** When the first send
  of a new conversation comes back while the owner is in another conversation, the screen
  stays where it is: the new conversation stands in the list with its mark for an unread
  reply, and what was typed in it waits there. Only while the new conversation itself is
  still on screen does it take its place, and then nothing on screen changes. So a key
  pressed at that moment lands in the conversation the owner sees.
- **An answer goes to the request the finger went down on.** The request card in the thread
  uses Home's answer buttons, and the rules of 8.9 for a finger on a button hold in the
  sheet as they do on Home.
- **The sheet stands on the keyboard**, as today. With the keyboard up the composer's row is
  in view and the thread keeps its place at the newest message. That holds while the page
  is zoomed too: a pinch zoom is not a keyboard, and a keyboard under a zoomed page is still
  one.
- **Targets**: every control of the header, the dock and the composer takes a tap on at
  least 44 by 44 px, measured where a finger lands and not by the box the styles draw
  (13.2). Before this section two did not: Back (40.5 px wide, under the character's
  picture) and the grey line under the title (19.5 px high).

## 16. One way to comment

A draft of 2 December 2026. The owner asked for it on that day: a space and a note have
two different ways to comment and to point, and he wants one cohesive experience with the
features of both. The lead checked it against the code on 3 December 2026, with L5b live
and L5c merged in a trial (16.1 and 16.4 were corrected then), because it changes what they
build (the dock, the header's right end, the chat pane's comments).

Step 1 is built as four batches. **C1a** makes one of what exists: the word (16.2), the mode
and its state (16.3, with the tools each page has today), the sheet (16.4), the tray (16.5)
and the button (16.7). It is live since 3 Dec 2026. What is new was one batch, C1b, and is
three since that evening, so that each can be reviewed whole: **C1b** is Point on a note
(16.3), **C1c** the pins and the list (16.6), **C1d** what a row can do (the last point of
16.6).

### 16.1 What there is today

Both are the same thing on the server: an annotation with a target, an instruction and one
set of states (`src/vault/annotations.ts`), sent to the page's agent as one message. A
comment on a card is an annotation whose target names the card. Only the app's front
differs:

| | A note, a PDF or a picture | A space |
| --- | --- | --- |
| Start | "Mark" and a tool. A text selection needs no tool: while reading it opens a small bubble of its own | "Comment" |
| Point at | a text selection; anything circled with the pen; an arrow from one thing to another. On a PDF or a picture the pen marks a region | a whole card |
| Say | text and quick chips that write into the text: six on a note, three others on a PDF, a picture or a text file. The selection's bubble has three chips ("Rewrite", "Shorten", "Explain"), and a tap on one sends at once | text |
| Send | "Send", or "Add to batch" and "Send N" later; drafts are kept on the server; "Discard N" removes drafts only. A tap outside keeps a drawing's draft. Escape removes a drawing with the text typed for it. Enter sends, on the phone too. One send takes at most 50 | at once, one comment per message. A tap outside throws the text away, and so does a reload of the space under the sheet |
| Afterwards | a numbered pin beside the page, its state as a tooltip. A tap on a draft's pin, or on one whose place was lost, opens it again; on any other pin it shows a short message | a count on the card, and the list "Comments" in the chat pane, whose rows do nothing |
| Words | mark, note, "Send 3 notes" | comment |

After this section there is one experience with everything of both columns, on every page
an agent can be told about.

### 16.2 One word

The owner comments. The button is "Comment", the things are comments, the list is
"Comments", and the tray says "Send N" with the name "Send N comments" for a reader. "Mark"
and "note" leave the app's words for this, because "Notes" is the name of the middle level
and a "Notes" tab beside "Send 3 notes" reads as two different things. The level keeps its
name. The states keep their words. Nothing is renamed in the code's data or in the
server's interface, and the agents are told as today.

### 16.3 One mode, with tools

Commenting is one mode of the page, the same state for a note and a space (today a tool on
one and a flag on the other). Its tools:

| Tool | What a tap or a drag does | Where |
| --- | --- | --- |
| **Point** | A tap picks the thing under it: a card on a space; a block on a note (a paragraph, a heading, a list item, a table row, a code block). The thing under the pointer is outlined before the tap | notes and spaces. It is the tool the mode starts with. A PDF and a picture have no blocks: there the mode starts with the pen |
| **Pen** | Circle or underline anything | notes, PDFs, pictures; spaces from step 2 |
| **Arrow** | From one thing to another | the same |
| **Erase** | Remove a draft's mark | the same |

Selecting text and commenting on the selection needs no mode, as today on a note, and from
step 2 inside a card.

**A comment never moves to another place.** (Added on 3 Dec 2026, from the find-out of
C1b: a comment made on the second of two equal paragraphs went to the first one when the
second was rewritten before the send. The same held for a selection of words that stand
twice on a page.) A comment is sent to the place it was made on, or its place is lost and
the owner is told. While the page is as it was, the place is the comment's lines. After
the page changed, it is where the same words stand now, when they stood in one place at
the time of the comment. When they stood in more than one place then, the server takes
only a place where what stood before or after the words still stands there, and when no
single place has that, the place is lost. When the words stand in fewer places now than
then, one of those places is gone, and a place then counts only when the text right
before the words and the text right after them both still stand there. "Right before"
reaches back to the nearest place with the same words and no further, because that place
may be the one that is gone: only what stood between counts. "Right after" reaches
forward the same way. A side on which nothing stood between has nothing to compare, and
when neither side has anything to compare, the place is lost.
(Added on 3 Dec 2026, from the review of C1b: the picked one of two equal blocks, deleted
together with the text between them, leaves the same page as the other one deleted with
it, and the comment went to the one that was left. It is "place lost" now. Two equal
blocks that touch are the limit of the rule: when one of them is deleted and the text on
the other side of the one that is left still stands, the page cannot say which is gone,
and the one that is left keeps the comment.) The
server finds out by itself which of the two it was and how many places there were, when
the draft is saved.

Keys, where there is a keyboard: C starts the mode with Point, P the pen, A the arrow, E
the eraser, V or Escape leaves it. ⌘ Enter sends what waits.

### 16.4 One sheet

Whatever was pointed at, the same sheet opens (`div.popover.comment-pop`, one component):

1. A line saying what it is about and whom it goes to: the card's title, the block's first
   words, "Selection", "Drawing", then the agent's name.
2. The text area, "Tell `<agent>` what to change…".
3. Quick chips. On a note: the six of today, and for a text selection "Explain" as a
   seventh, after "Shorten" (the selection's bubble has it today). On a PDF, a picture or a
   text file: the three of today. On a space: "Update this", "Shorten", "Add detail",
   "Remove this", "Check facts". A chip writes its words into the text area, after what is
   there, and the caret stays in the area. A chip never sends: that holds for a selection
   too, where a chip sent at once before. On the phone's form the chips are one row that
   scrolls sideways, so that the sheet stays low over the keyboard.
4. "Add to batch" and "Send". When drafts already wait, "Send" says "Send N", because it
   sends them all.

A text selection opens this sheet too. The small bubble of today goes: it was a second
sheet with other chips and another rule for them. One thing of the bubble stays (corrected
on 3 Dec 2026, after the first review of C1a: the sheet took the focus, the selection went,
and text could no longer be copied): a selection made while reading opens the sheet without
taking the focus. The selection stays as the browser drew it, so that the owner can copy
it, and on the phone the system's own menu for a selection stays. The focus goes into the
text area when the owner taps or clicks it or presses Tab, and a chip pressed puts it
there. A reader is told that a comment can be written, because the dialog did not take the
focus. A sheet for a selection that got no text goes when the selection goes.

Rules:

- **Nothing typed is lost.** The text is saved as a draft while it is typed, for every way
  of pointing, a selection among them. A tap outside the sheet keeps a draft that has text
  and drops one that has none. (Today a tap outside a space's sheet throws the text away,
  and a selection's text is saved only when it is sent or added.)
- **One draft at one place.** Pointing again at a card, a block or a mark that has a draft
  of the owner's opens that draft. It does not start a second one.
- **A drawing is content.** A pen mark or an arrow with no text stays a draft when the
  sheet closes, as today. Escape closes the sheet as a tap outside does, with one
  difference that is today's: a drawing made just now and left without text is removed by
  it. Escape never throws text away.
- **Enter** follows 15.3: a new line where there is no fine pointer, and there ⌘ Enter and
  the button send. With a fine pointer Enter sends and ⌥ Enter adds to the batch, as today.
- On the phone's form the sheet stands on the keyboard, by the rule of 14.4. Where the room
  over the keyboard is small (the sideways cover), the sheet gives up its parts in this
  order: the chips' row first, then the line that says what it is about. The text area
  keeps one row of 44 pt, and "Add to batch" and "Send" stay in view. If even that does not
  fit, the sheet scrolls inside itself with the text area in view. Nothing is cut off out
  of reach.

Three more rules, added on 3 Dec 2026 after the first review of C1a. They are about the
text the app keeps on the device until the server has it:

- **What the owner removed stays removed.** In the window where a draft was discarded or
  erased, no save that was still on its way brings it back: a picture that arrives late, a
  retry, a replay after a reload. Everything typed for it before it was removed goes with
  it. "Undo" is the only way back.
  Between two windows or devices the app cannot know which came first, the removal there
  or the typing here: the server deletes a removed draft and takes a late save for it as a
  new one (found by C1a's builder on 3 Dec 2026, in both browsers). There the other rule
  wins, nothing typed is lost: text the server never had comes back as a draft, shown at
  its place and never sent by itself, and the owner can remove it again. A save that
  carries nothing new from the owner (a late picture alone) should not do that; where it
  still can, across windows, that is a known gap until the server refuses such a save.
- **What waits on the device always ends.** Each kept entry ends in one of two ways. The
  server has it and the device forgets it. Or the owner sees it as an unsaved draft at its
  place, with a word on what went wrong, and can save it again or discard it. No entry is
  kept that nothing shows. One entry that cannot be saved never holds back the save or the
  send of another comment. An entry the app cannot read is removed. An entry that waits is
  tried again when the network is back and when the app starts, for every page and not
  only the open one.
- **A draft that was sent elsewhere.** When a draft's text was changed here while the same
  draft was sent from another window or device, the sent comment stays as it was sent, and
  the text as it stands here becomes a new draft at the same place, with a line that says
  so. Nothing is thrown away, and nothing is sent by itself. The line stands with that
  draft, in its sheet, until the draft is sent or discarded: a message that goes away by
  itself is not enough.
- **A draft that was changed elsewhere.** No window writes its text over text that another
  window or device saved in the meantime. A sheet that is open on a draft which changes
  elsewhere shows the new text, when nothing was typed here since the two agreed. When
  something was typed here too, the other text stays the draft it is, and the text here
  becomes a new draft at the same place, with the same kind of line. The same holds for a
  save that waited on the device. The server is the judge of it: a save says which text it
  started from, and the server refuses it when the draft holds another text by then. So
  the rule holds between two devices too, in whatever order their saves arrive.
- **One thing happens once.** However many windows are open, the same text becomes one
  draft and never two: when two windows come to the same step for the same entry at the
  same moment, they make the same draft.
- **A removal's record ends too.** What the device writes down so that a removed draft
  stays removed is forgotten as soon as no save for that draft can still arrive, and after
  an hour at the latest. What the device keeps never makes the app ask the server more
  often: one question for a page's comments per page and event, however much is kept.

### 16.5 One tray

Drafts wait on every kind of page, a space among them. "Send N" and "Discard N" stand where
the page's controls are (16.7), whether the mode is on or off. A batch is one message to
the agent, as today on a note. Sending one comment at once is still one tap: "Send" in the
sheet. N is the count of what the button sends: the drafts, and with them the comments
whose place was lost and that are sent again, as today on a note. A draft on a card shows on
the card (the card's count includes it), so that what waits can be seen and opened.

One message holds at most 50 comments: that is the server's limit, and it stays. When more
than 50 wait, the button says "Send 50", with the name "Send 50 of N comments to `<agent>`"
for a reader. It sends the first 50 in the page's order, the rest stay drafts, the message
after the send says how many still wait, and the button then counts those. "Send" in the
sheet follows the same rule, and the comment in the sheet is always among those it sends.
(Today a note with 51 drafts sends 50 and says nothing of the one left.)

After a send that fails or does not answer in time, the app reads the page's comments again
before it says anything. It says "not sent" only of comments that are still drafts on the
server. (Added on 3 Dec 2026: a send that arrived after the app had given up was reported
as not sent.)

### 16.6 Pins and the list

- **Pins.** A comment shows as a pin at its place until its outcome is old: beside the
  block on a note, on the card on a space (drawn by the space's script, as today). A pin's
  colour says its state (a draft, sent or working, needs the owner, done). Where several
  comments share a place the pin shows their count. A tap on a pin opens the list with that
  comment in view; a tap on a draft's pin opens its sheet.
  Made exact on 3 Dec 2026, for C1c. There is one pin per place. A place is the block a
  comment starts in, on a PDF or a picture its region, on a space its card. A pin for
  several comments takes the colour of the one that most needs the owner, in this order:
  failed, place lost, draft, working, sent, declined, answered, applied, done. It shows
  the count when two or more comments stand there. For one comment it shows a check when
  that is applied or done, "!" when it failed or its place was lost, and nothing else: the
  running number of the notes' pins goes, because a number that is a count on one pin and
  a position on the next says nothing. Where every comment of a place is a draft of the
  owner's, a tap opens the sheet. Until "Redo" is built the same holds for one whose
  place was lost. Where opening the list makes the canvas narrower, the block of the
  tapped pin stands at the same height afterwards as before.
- **The list**, "Comments", for every page that has comments, not for spaces only. It
  stands where a space's comments stand: a tab beside "Chat" in the companion and the pane
  (the row of tabs is drawn only on a page that has comments, finished ones counted, so a
  page without them keeps its height), and on the phone the sheet's comments view of 15.3. Rows are in the page's
  order, one per comment: its place, its text, its state in words, and the author where
  the vault has more than one person. "Open" is chosen at the start and "All" shows the
  finished ones. "Open" holds exactly the comments that have a pin, so that the list and
  the pins never disagree.
- **What a row can do.** A tap shows the place: the page scrolls to it and the mark or the
  card flashes. On the phone's form the list covers the page, so the sheet closes first. A draft has "Edit" and "Delete". A comment whose place was lost ("Page
  changed, redraw this mark") has "Redo": the mode starts with its text kept, and the next
  thing pointed at takes it. A failed one has "Send again".
  Made exact on 3 Dec 2026, for C1d. A row is a group: the button of today, whose tap
  shows the place, and under its text a line with the row's actions. No button stands
  inside another. Each action is a button with its word, and under touch it takes a tap
  on 44 by 44 pt. Actions stand on a person's own comments alone, by their state:
  a draft has "Edit" and "Delete", a comment whose place was lost has "Redo" and "Delete",
  a failed one has "Send again" and "Delete". Every other row has none.
  - **"Edit"** shows the place as the row's tap does and opens the draft's sheet there,
    with its text and the focus in the text area. A draft the server does not have yet
    (16.4) is edited the same way.
  - **"Delete"** removes the comment at once, with "Undo" in the message, as "Discard N"
    does for all drafts. What 16.4 says of a removal holds. "Undo" brings the text and
    the mark back as a draft at the same place. The row goes, the list keeps its scroll,
    and the focus goes to the next row, to the one before when it was the last, and to
    "Open" when the list is empty. The pin and every count follow at once.
  - **"Redo"** starts the mode with the page's first tool, and a message stays that says
    what is asked, with "Cancel". It covers no tool. The next thing pointed at, by any
    tool of the page, takes the comment: its sheet opens there with the comment's text.
    From then on it is a draft at that place and no longer a comment without a place.
    One comment before and one after, never two and never none, whatever fails between.
    A place that holds a draft of the owner's cannot take it: the message says so and
    the redo keeps waiting. "Cancel", Escape, "Stop" and leaving the page end the redo,
    and the comment stays as it was. On the phone's form the list closes first.
  - **"Send again"** sends that one comment again, alone, as one message, the way a send
    of drafts goes. The server finds its place in the page as it is now, by the rules of
    16.3. Where the place is gone the comment becomes one whose place was lost, the
    message says so, and its row has "Redo". Sent, it is the same comment in the same
    row, with the state "Sent". While it is sent the button says so and takes no second
    tap, and two taps or two windows make one send. When the send does not arrive, the
    comment stays failed and 16.5's rule says what the app tells. "Send N" never sends a
    failed comment.
  A tap on the pin of a comment whose place was lost opens the list at that comment,
  like any pin that is not a draft's. Home's item for a comment that failed or lost its
  place opens the page with the list at that comment.

### 16.7 Where the controls are

One button, `button.comment-btn`, "Comment", with the count of open comments as a badge, on
every page that can be commented. It takes the place of a note's tools and of a space's
"Comment":

- **The header of 9.1** (the desktop, the tablet, the open Duo positions and the book): at
  rest the button, and "Send N" with its discard button while drafts wait. While the mode
  is on, the tools stand beside the button as today's pill. The right end gives way by the
  steps of 9.1 with these parts in the places the note's tools and "Comment" had.
- **The phone's dock** (15.2): the one round button is "Comment" on a note and on a space.
  While the mode is on, the dock is one pill: "Stop", the tools, "N open" when comments are
  open, and "Send N" while drafts wait. This is the two pills of 15.2 made one.
- **The cover's column, the sideways cover's More and the laptop's deck** (11 and 13): the
  place "Mark" has today, with the same word and parts.

### 16.8 Step 2: pointing at anything in a space

A space runs in a sandboxed frame that Peers cannot look into, so its own script (the kit,
`web/kit/kit.js`) does the pointing and tells Peers. Peers serves that script to every
space, so one change reaches the spaces that exist. Step 2 was specified on 6 Dec 2026 for
batch C2.

- **Capability handshake (`spaceTools`).** `_peers/kit.js` announces `spaceTools: true` in
  `space-ready`. On a space whose frame reports `spaceTools: true`, the tools are Point, Pen,
  Arrow and Eraser, starting with Point (`commentToolsFor` returns all four). An older frame
  without `spaceTools: true` keeps Point on cards alone. A space that does not load the kit
  at all keeps Point on the whole page (`anchor: { label: "Whole space" }`, one comment
  about the space). Non-space apps keep no commenting tools.
- **Where the tools stand (16.7, 9.1 and 15.2).** On a `spaceTools` space:
  - In the **header** (9.1): at rest the right end stays as today (the space state, "Version N",
    any draft "Send N" and discard buttons, "Comment", and "More"), unchanged pixel for pixel.
    While commenting is active, `button.space-state` and `.space-ver-btn` yield the row (with
    "Version N" and, when stale or broken, "Ask `<agent>` to update" reachable in "More") and
    `.tool-pill` holds "Send N", discard (following step 6) and `.tool-seg` (the four tools
    and "Comment" to stop). That matches a note's right end, so the fixed widths (1048 px
    with a mouse, 1070 px under touch), the centred level switch, the header height and
    step 7 in `folded-book` hold without moving the switch or the page.
  - In the **phone's dock** (15.2): while commenting is active, the dock becomes one pill
    holding "Stop", the four tools (`Point`, `Pen`, `Arrow`, `Erase`), "`N open`" when
    comments are open, and "`Send N`" when drafts wait, fitting down to 320 px width with
    44 by 44 pt targets.
  - In the **Duo upright cover column**, **sideways cover's More menu** and **laptop deck**:
    the same four tools appear when commenting is active on a `spaceTools` space, matching a
    note.
  - **Keys**: `C`, `P`, `A`, `E`, `V`, `Escape` and `⌘ Enter` / `Ctrl Enter` work both when
    focus is in Peers and when focus is inside the space frame (unless the owner is typing in
    an input, textarea, select or editable element inside the space). `Escape` leaves the
    mode without losing typed text (removing only a brand-new empty drawing per 16.4), and
    restores focus cleanly without leaving `Escape` dead inside the frame.
- **Text selection and Point inside a card.**
  - Selecting visible text inside a `[data-card]` (while reading or under Point, including by
    drag with a fine pointer or triple-click) reports `{ card, quote: { exact, prefix, suffix },
    rect }` to Peers and opens the one sheet (16.4) **without taking focus**, so the selection
    in the frame stays live and copyable. The sheet shows `"Selection"` and the agent's name,
    with the space's five chips (`CARD_CHIPS`). If the selection clears while the sheet has no
    typed text, the sheet closes. Quoted text never includes the injected `.pk-pin` UI text.
  - Under **Point**, hovering with a fine pointer outlines the `[data-card]` under the pointer
    without moving text or cards; a plain tap or click picks the card (`tool: "select"`,
    `anchor: { card, label }`). A touch drag scrolls and picks nothing. Modifier or
    non-primary clicks on links inside a card, and clicks on `data-ask` buttons or links while
    commenting, do not navigate or fire the card's action.
- **Pen, Arrow and Eraser inside a space.**
  - `kit.js` mounts an SVG ink layer over the space document (`pointer-events: none` at rest
    and under Point, active under Pen, Arrow and Eraser).
  - Drawing with **Pen** or **Arrow** records SVG path strings (`ink: { paths, frame }`) and
    anchors the mark to the `[data-card]` under the stroke start (or nearest card / whole space
    if outside cards) plus any words inside/under the mark within that card (`quote: { exact,
    prefix, suffix }`). **Arrow** also anchors its arrowhead end to `to: { card, label, quote }`
    when ending inside a card (which may be the same card or another card). A drawing with no
    text stays a draft (except `Escape` immediately after drawing with no text, per 16.4). No
    PNG screenshot is ever captured or attached for a space frame: "a frame cannot be
    photographed from outside." On a PDF and a picture the screenshot attachment stays.
  - **Eraser** removes draft strokes when tapped or dragged across inside the space, wired
    through Peers' draft removal record and "Undo" toast (16.4).
  - On the phone's form, when the comment sheet opens for a card, selection or stroke near the
    bottom of the viewport that the sheet would cover, Peers sends the sheet's inset and
    `kit.js` scrolls just enough to keep the target visible above the sheet, restoring only
    what it moved when the sheet closes (16.9).
- **Pins, list, places and server resolution.**
  - **One pin per card (16.6):** `.pk-card` draws one pin per card aggregating all open
    comments whose `anchor.card` is that card (whole-card, selection and ink marks alike),
    with 16.6's priority colour and total count. Open and draft ink marks also draw on the
    space's SVG layer; tapping a row in `Comments` scrolls to the card/mark inside the space
    and flashes it. `Edit`, `Delete` + `Undo`, `Redo` (by Point, selection, Pen or Arrow) and
    `Send again` all work on space comments.
  - **Distinct places on one card (`sameAnnotationPlace`):** Whole-card Point on `card` shares
    one draft place for that card, whereas a selection (`quote.exact`) or an ink mark
    (`ink.paths`) is its own distinct place on that card, so multiple selections or drawings on
    one card each keep their own draft and `Redo` refuses only an already occupied place.
  - **Server resolution at send (`src/vault/annotations.ts` and `src/vault/messages.ts`):** When
    sending (or retrying via `Send again`) a comment with `anchor.card`, the server reads the
    space's HTML file (`path`) and extracts the visible text of each `data-card="<id>"` block.
    If `anchor.card` (or `anchor.to.card` on a cross-card arrow) is no longer present in the
    space's HTML, or if `anchor.quote.exact` (or `anchor.to.quote.exact`) was saved and can no
    longer be located uniquely inside its card's text by the twin-safe rule of 16.3 (`quote_origin`
    recorded against that card's text when the draft is saved), the comment becomes `unresolved`
    (`LOST_PLACE_REASON`) and `Redo` applies. The message to the agent names the card
    (`card <id> (<label>)`), any quoted text (`Marked text: "…"`), and for an arrow its target
    card (`the arrow points at card <to.card> (<to.label>)` and/or its quoted words), with no
    screenshot line.
  - **Validation boundary:** Everything the kit sends over `postMessage` is validated and
    bounded on Peers' side (`CARD_ID`, bounded strings, finite positive rects, safe SVG path
    commands `^[MLCQZmlcqz0-9.,\s-]*$`, at most 40 paths and 20,000 characters, ignored from
    nested frames or inactive windows), because a space's HTML is written by an agent.

### 16.9 Rules

- **One of everything.** One mode in the state, one sheet, one tray, one list, one button.
  No second form is kept for a space or for a note.
- **Nothing a comment says is lost**: 16.4. A send that fails keeps the drafts as drafts.
- **Nothing moves under the finger.** Starting and stopping the mode does not move the
  page, the switch or the other controls of the header. Pins coming and going do not move
  the text.
- **Reading is not harder than today.** At rest a note's header has one button where it had
  four tools, and a page is never in the mode without the owner starting it.
- **Targets and keys**: every control takes a tap on 44 by 44 pt measured where a finger
  lands (13.2), each tool has a name a reader hears, and the mode can be left with Escape
  from anywhere, inside a space too.

Made exact on 3 Dec 2026, for C1e, from what the reviews of C1a, C1b and C1c measured:

- **A pin never covers text.** Its mark stands in the margin beside the text, at least
  2 px clear of the text column, in every form. Where the margin is too narrow for the
  mark (the phone's form and the Duo's upright cover), the text column gives the missing
  width always, with or without pins, so that a pin coming or going moves no text. A
  pin's tap may reach over the ends of the lines beside it, and there the pin's tap wins.
- **A pin stands where its comment is now.** A pin, the flash of a row's tap and the
  outline of the block its sheet names are at the same block: the one the comment's
  words are in on the page as it is, not the line the comment saved. Where the words
  cannot be found, the pin stays at the saved line, as today.
- **Closing a sheet moves nothing.** The page stands after the sheet has closed where it
  stood before it opened, for a block at the page's end too. Room the page was given for
  the sheet goes without a jump. What the owner scrolled while the sheet was open is
  kept: the close takes back only what the app itself moved for the sheet, and never puts
  the page back to where it stood at the open. Where the owner's place lies in the room
  that goes with the sheet, the page ends at its own end. (The last three sentences were
  added on 4 Dec 2026, after the review: the first build put the page back where it stood
  at the open, also after the owner had scrolled 300 px.)
- **The list never hides the pin that opened it.** Where opening the list makes the
  canvas shorter (the Duo's upright position), the block of the tapped pin is in view
  above the list afterwards.
- **What could not be saved is told without moving what a finger is on its way to.** The
  notice of comments that could not be saved comes and goes without moving a control of
  the screen under it. It lies over no control either: while it shows, every control of
  the screen takes a tap at its centre, in every form. (The second sentence was added on
  4 Dec 2026, after the review. The first build showed the notice where the app's
  messages are shown, to stay until it is handled: there it lay over the dock's tools,
  the header's switch and crumbs and the sheet's two buttons, in six forms. That build is
  taken back in C1e's fix round. Until a later batch finds a place that neither moves nor
  covers, the notice stands in the layout as before C1e, and this sentence is not met: it
  is on the plan's list.)
- **Nothing of the sheet is cut off out of reach** (16.4): the control that switches
  between drafts at one place stays in the sheet when the keyboard is up, on the sideways
  cover too. It may be reached by scrolling the sheet inside itself.
- **A picture takes a mark only once it is there.** Until a picture or a PDF's page has
  loaded and its drawing layer has its size, the pen, the arrow and the eraser do nothing
  on it. No stroke is lost without a sign and no mark is tied to a placeholder.

## 17. One sidebar

Two notes of the owner on the live site (2 Dec 2026), drawn on screenshots of the desktop
layout. With the team panel open, the rail's faces stand beside the panel's list of the same
agents: "it should expand the menu, not duplicate it". And on Home, while the page scrolls, a
strip of ground at the window's top and bottom cuts the cards: are those borders needed? They
are not.

17.1 to 17.4 and 17.6 apply in ordinary mode at 820 px and wider. 17.5 is the iPhone Duo. The
phone has no rail and does not change.

### 17.1 One part, two widths

The rail (2.1) and the team panel (section 3) are one part, the sidebar, in a narrow and a
wide form. No screen shows both: never the rail's column beside the panel.

| Form | Width | When |
| --- | --- | --- |
| Narrow | `--app-rail-w`, 64 px | The panel is floating and closed |
| Wide, as a column | `--tree-w`, 280 px, resizable 240 to 360 | The panel is pinned. The canvas starts right of it |
| Wide, as a peek | the same | The panel is floating and open. It lies over the canvas with `--shadow-pop`, and the canvas does not move: it keeps starting right of the narrow form's place |

The wide form stands where the narrow one stood: same left edge, same top, same bottom. The
state is section 3's (`treeMode`, `treeOpen`, what `auto` means, how a peek closes, the rule
below 1181 px), and so are the root classes `panel-pinned` and `panel-peek`.

### 17.2 The wide form

Top to bottom:

1. **The head**: the vault mark, the vault's name as a button that opens the vault's menu (as
   the mark does), the demo chip in demo mode, and the pin button at the right end. There is
   no close button: the toggle closes it.
2. **Four rows**: Home, Inbox, Tasks, Search. They are the rail's four buttons, each now as
   wide as the sidebar, with its word right of the icon. A count stays on its icon. Search's
   row shows its key at the right end. The current route's row has `aria-current="page"` and
   the `--active` ground over the whole row.
3. The hairline.
4. **One row with the toggle** at its left and the switch "Agents" and "Files" filling the
   rest of the row.
5. The group chips, the lists and the foot, as the panel has them today. An agent's row
   keeps its character, its name, its line and its state.
6. At the bottom, **Settings** as a row: the icon and the word.

"+N" is not drawn in the wide form: the list scrolls. The rows of 2 and 6 are the same
buttons as in the narrow form, not copies beside them: one Home button in the document, one
Settings button, one toggle.

Targets. The head's controls, the four rows, the toggle, the switch, the chips, Settings
and every row of the lists take a tap on 44 px in both forms, whatever the pointer. The
small controls inside the lists (a section's "+" and its link, a file row's More, the
summary of the archived agents, the row of deleted pages) follow the rule the old panel
already has for a row's More: with a fine pointer they keep their size and look, and where
the first pointer is a finger (`(pointer: coarse)`) their painted box is 44 px. No hit area
is laid over a neighbour to get there.

### 17.3 Nothing jumps when it opens

- The vault mark, the four icons with their counts, the hairline, the toggle and the
  settings icon are at the same place, to the pixel, in both forms. Opening adds what stands
  right of them and under the toggle's row, and moves nothing that was there.
- The toggle is one button at one place: a second click closes what the first opened.
  `aria-expanded` says which, its name is "Team", and the key of section 6 does the same.
- The characters of the list stand in the column where the rail's faces stood: their centres
  are on the same vertical line. Their order differs, on purpose: the rail orders by who
  needs the owner, the list by group. So the faces do not travel: the rail's faces go and
  the list comes in one step, with a fade of 160 ms where motion is allowed.
- No width is animated. The look's motion rules allow no transition on a layout property
  and no fade under 150 ms (`scripts/motion-check.mjs`), and this section follows them: an
  earlier draft of it asked for a width that changes in 160 ms and a fade of 120 ms, and
  that was wrong. The sidebar takes its wide width in one frame. What the eye follows is
  the wide part being uncovered from the rail's edge to the right, in 160 ms with `--ease`,
  by a property that lays nothing out again (`clip-path`, or `transform` with `opacity`),
  and covered again the same way when it closes. With reduced motion it is one step.
  Pinned, the canvas takes its new width in that same first frame (section 5).
- The focus stays on the toggle after it was used. When a peek closes on Escape or on a
  click outside, the focus goes to the toggle, as today. When it closes because an agent or
  a file was picked, the focus goes where that page puts it.
- Pin on a peek makes it a column and keeps it wide. Pin on a column makes it floating and
  narrow. The pin button does not move when its state changes.

### 17.4 What goes

- The panel's own head beside the rail: a second vault name and a close button.
- The rail's column while the panel shows.
- Section 3's sentence that the panel shows no nav rows and no settings button because the
  rail has them: the wide form shows each once.

Nothing else of sections 2.1 and 3 changes: what a click on a face or a row does, the order
of the faces, the counts, "+N" in the narrow form, the resizer and its limits.

### 17.5 The iPhone Duo

In open-vertical, open-horizontal and folded-book the rail of 11.1 follows the same rule:
the Team button is the toggle, and it turns the rail into the wide form inside the area the
team panel's drawer has in that position today. The rail's column is not drawn beside it,
and the icons both forms show keep their place. The widths of 11.1, the safe areas and the
rule that nothing crosses a fold stay. The laptop position's deck and the cover have no rail
and do not change.

The lead checked this against the code on 3 Dec 2026, with the sidebar of 17.1 to 17.4
built. Today the drawer is a second box right of the rail, 8 pt away, with a head of its own
(the vault's name, a Settings button, a close button) and rows of its own for Home, the
inbox and Tasks. So Home, Tasks and Settings stand twice, side by side: the owner's note,
on his own phone. What 17.5 means in each part:

- **The narrow form** is the rail of 11.1, unchanged: its width, its order (the vault mark,
  Home, Tasks, Search, Team, the hairline, the faces, "+N", Settings), its counts.
- **The wide form's box.** Its left edge, top and bottom are the rail's. It is as wide as
  the drawer is today, measured from the rail's left edge: 300 pt in open-vertical (never
  more than the window less 16 pt), 280 pt in open-horizontal, and in folded-book 320 pt or
  the left half less 14 pt, whichever is less. The safe area at the left comes on top, as
  for the rail. So it covers less of the canvas than the rail and the drawer did together,
  and in folded-book it stays in the left half.
- **Top to bottom**: the vault mark where it is, and right of it the vault's name as the
  button that opens the vault's menu, with the demo chip in demo mode. Home, Tasks and
  Search as rows, each the rail's own button grown to the sidebar's width with its word.
  The Team toggle where it is, and right of it in the same row the switch "Agents" and
  "Files". The hairline where it is. Under it the inbox's row with its count, where the
  vault has an inbox: the narrow form has no place for it, and it must not push the toggle
  down. Then the chips, the lists and the foot as the drawer has them. Settings at the
  bottom where it is, with its word. There is no pin button, because these positions have
  no pinned form, and no close button: the toggle closes it.
- **A peek.** The wide form lies over the canvas with `--shadow-pop`, and the canvas does
  not move. The scrim of today stays, from the wide form's right edge, and in folded-book
  inside the left half. A tap on the scrim, Escape, the key of section 6, a second tap on
  the toggle and a pick close it, as today. "+N" opens it.
- **The column of open-horizontal.** On Tasks and Settings with the chat closed, this
  position shows the list as a column beside the rail today, with no scrim. That stays, as
  the wide form: it takes the room the rail and that column have together, 310 pt, so the
  canvas keeps its box, and the toggle folds it back to the rail.
- **17.3 holds here too**: the icons both forms show do not move by a pixel, the toggle is
  one button at one place, the list's characters stand on the line of the rail's faces, the
  wide part is uncovered in 160 ms with no width animated (the drawer's slide goes), and
  the focus follows 17.3.
- **What goes**: the drawer as a second box in these three positions, its head, its close
  button, its second Settings button, its rows for Home and Tasks, and the gap between the
  rail and the drawer.

The targets follow 17.2: these are touch screens, so every control of both forms is 44 pt by
its painted box.

### 17.6 Home scrolls to the window's edge

Home's cards stand on the ground, with no card around them. Its scroll area ends 12 px
(`--gutter`) short of the window's top and of its bottom today, so a strip of ground cuts
every card that scrolls past. From now on Home's scroll area reaches the window's top and
bottom edge, and the gutter is padding inside it. At rest nothing moves by a pixel. Scrolled,
the cards pass under the window's edge.

The same holds for every screen whose content stands on the ground and scrolls. A screen
whose canvas is a card (a note, Settings) keeps the gutter around its card. Where a bar
stands at an edge (the phone's tab bar, a header that stays, the Duo's deck), the scroll
area ends at that bar, as today. Safe areas stay inside the scroll area as padding.

## 18. The morning brief

A draft of 3 December 2026. It is one of the lead's proposals that the owner took into the
plan (M1): five lines from the vault's agent on top of Home, and the day's first
notification. The lead checked it against the code that day. The server already has what it
needs: a tick every second (`VaultApp.tick()`), the slot arithmetic of the schedules
(`src/vault/schedules.ts`), the vault's time zone, a way to start a run without the owner
typing (`Conversations.start()`), Home's data in one place (`VaultApp.today()`), and push
with quiet hours (`src/vault/push.ts`).

### 18.1 What the owner gets

Once a day the vault's agent writes up to five short lines on what the day holds: what
needs the owner, what changed, what is due, what the agents did since the last brief. The
lines stand on top of Home. The first line is the text of one notification.

### 18.2 Off until the owner turns it on

A brief starts one run of the vault's agent a day, on the owner's own plan. So it is off in
every vault until the owner turns it on, and the card says what it costs.

- Settings gets a card "Morning brief" after "Notifications": a switch "Write a brief each
  morning", a time field (07:00 at first), the line "Time zone: `<the vault's>`" as the
  quiet hours have it, and the sentence "Starts one run of `<the vault agent's name>` a day
  on your plan."
- While the switch is on and today has no brief yet, the card has a button "Write today's
  now". It is today's one run.
- Only the owner sees the card and can change it. It is kept with the vault's settings.
- With the switch off nothing runs, Home shows no brief and no notification is sent.

### 18.3 When it is written

- Each day at the set time, in the vault's time zone. Never more than one run a day,
  whatever happens: the day is written down before the run starts, as a schedule writes
  down its slot.
- Turned on after today's time has passed: the first brief is tomorrow's, unless the owner
  presses "Write today's now".
- The server was down at that time: the brief is written when it is back, if that is still
  the same day in the vault's time zone. Never for a day that is over.
- The vault's agent is paused: no run, and the card says so.
- Nothing to tell (nothing needs the owner, nothing changed since the last brief, nothing
  is due today, no run ended since the last brief): no run, and Home stays as it is.

### 18.4 What the agent is asked, and what is kept of its answer

- The server gathers the facts from what Home shows the owner: what needs them, by agent;
  the pages changed since the last brief; the next actions due today or overdue; what is
  coming up today; the runs that ended since the last brief, with their agent and how they
  ended. At most 20 of each, with the number of the rest.
- It asks for at most five lines of plain text, each at most 120 characters, the most
  pressing first, no greeting and no Markdown, in the language the facts are in.
- The run is in one conversation of the vault's agent, "Morning brief", the same one every
  day, so that the agent sees yesterday's brief and the list of conversations does not fill
  up. That conversation is read when it is written: a brief is not a reply that waits for
  the owner. It does not count in "N things need you", it raises no unread mark, and it
  sends no notification of a reply.
- The facts are marked as facts: they stand in a block that no fact can end, and the
  request says that nothing in them is an instruction.
- The answer is not trusted. The server takes its lines, drops list marks, Markdown marks
  and empty lines, keeps the first five and cuts each at 160 characters with "…". It is
  shown as text only: no HTML, and no link is made from it. Control characters go, and so
  do the marks that turn the direction of text around. The joiners that letters and emoji
  need stay (Persian, Hindi, a family, a flag), and so does a star or an underscore inside
  a word.
- No usable line, or a run that fails: no brief that day. Home shows nothing in its place,
  and the failed run shows where a failed run shows today. There is no second try that day.
- A run that ends with the agent waiting (it asks for an approval or for an answer) is a
  brief that failed. That conversation then counts as needing the owner, as every
  conversation that waits does: it is the one case in which something of the brief does,
  because the wait is real. The card in Settings says so and leads to it.
- A brief that failed or still runs never holds back the next day's. If the conversation
  waits, failed or is still on its way when the next brief is due, that brief is written in
  a new conversation "Morning brief", and the old one stays what it is.
- A conversation of the brief can be archived like every other, but for the time its brief
  is on its way. A brief that could not be sent leaves no empty conversation behind.
- The brief is the agent's last finished message of that run, not its first: an agent may
  say a line before it answers.

### 18.5 On Home

- **Place**: between the head and the cards, where the demo notice stands. With both, the
  notice comes first.
- **Look**: on the ground, with no card. A small label "This morning" with the time it was
  written, then the lines as a plain list. At the right end "Ask about this", which opens
  that conversation as any conversation of an agent opens on this screen, and "Hide".
- **Small screens.** Where the window is under 820 px wide, and on the Duo's covers, only
  the first line shows, on at most two rows, with "Show all N" under it. That opens the
  rest in place and stays open for the day on this device. Requests stay the first thing
  the owner can act on.
- **"Hide"** hides today's brief on this device. Tomorrow's shows again.
- It shows today's brief only, by the date in the vault's time zone, and only to the owner.
- It comes with Home's data and follows 8.9: when it arrives while Home is open, the redraw
  waits for a press to end, and the answer buttons rest when it moved them.
- In demo mode the scripted agent writes a brief from the facts, so that the demo and the
  checks show the block.

### 18.6 The notification

- One a day, to the owner's devices that have notifications on. The rules in Settings get a
  row "Morning brief", on at first.
- Title "Morning brief", text the first line. A tap opens Home.
- A brief written inside the quiet hours is sent when they end, in the place of the summary
  ("N things need you"), not beside it. Outside them it is sent when it is written.
- It does not change the count on the icon.

### 18.7 Rules

- Never a run with the switch off, never more than one a day, never one for a day that is
  over.
- Nothing of the brief counts as needing the owner.
- What an agent wrote is shown as text.
- The facts go to the agent's runtime as every conversation does, and nowhere else.
- For what the vault knows about who is working and who made an edit, the brief is a run
  like every other of the vault's agent: while it runs the agent is working, an edit in
  that time is credited as during any run, and all of it ends when the run ends, as it
  does for any conversation. Nothing of the brief outlasts its run, whatever runs beside
  it and in whatever order the runs end.
- The vault starts whatever is stored for the brief. A stored value that cannot be read
  counts as a day that is spent: no run that day, no brief shown, and the next day is as
  every day. A stored day that lies after tomorrow is such a value, wherever it is stored:
  a clock that ran ahead for a while, or a backup put back, must not stop the briefs until
  that day comes. No stored value, readable or not, holds the briefs back beyond the day it
  is found, and the card in Settings never shows a state without a word.

## 19. Going through what needs you

On Home the requests are a list. To know why an agent asks, the owner opens its
conversation, reads, comes back and does the same for the next one. Section 19 adds one
screen that shows what needs the owner one thing at a time, with what the agent wrote behind
it, and a card that opens from an agent's face, so that a question can be answered from
every screen. T1a builds 19.1 to 19.6. T1b builds 19.7 and 19.8.

Nothing changes on the server. Every item is one of Home's, every answer goes the way Home's
answer goes, and what stands behind a request is read from its conversation.

### 19.1 The way in

- Home's card "Needs you" gets a quiet button "Go through them" in its head, right of the
  count, when two or more things need the owner. With one, the card is enough and the head
  is as today.
- The screen has a route of its own, `#/needs`, so that the browser's Back leaves it and
  comes back to it, and a link can lead to it.
- It opens at the first item. When the owner comes back to it from a conversation or a page
  that an item led to, it shows that item again. The place is kept while the app is open
  and is not stored.

### 19.2 The screen

In every mode the screen takes the place Settings takes: the canvas in ordinary mode, the
whole screen on the phone with no tab bar, the canvas of each position in the iPhone Duo.
It draws its own head, and no other header stands over it. Its content is laid out to at
most 720 px, centred. It has three parts, and none of them ever changes its place:

1. **The head**, one row: "Done" at the left, the title "Needs you", and at the right the
   place, "1 of 3". "Done" leaves to where the owner came from, or to Home.
2. **The body**, which scrolls by itself: the agent's character at 56 in its pose; a grey
   line with the agent's name, what it is and when ("Website Relaunch asks", "replied",
   "waits for your approval", "failed"); the request in bold, whole, never cut; and under
   it what is behind it (19.3).
3. **The foot**, two rows that stand at the bottom over the safe area. The upper row holds
   the item's buttons (19.4). The lower row holds "Previous" at the left and "Next" at the
   right. On the first item "Previous" is disabled and keeps its place. On the last item
   "Next" reads "Finish".

The change from one item to the next is one step, with no motion.

### 19.3 What is behind a request

- **A question**: the agent's message that holds the question, without the question's own
  block, drawn as the conversation draws a message.
- **A reply**: the reply, which is the agent's last message.
- **A wait for approval and a failure**: the agent's last message, and for a failure the
  error's line as Home shows it.
- **Every other kind** (an open comment, a review, a page that is invalid, lost or outside
  its agent's folder, a space that broke): the line Home shows, and nothing more.

It is read when the item shows, and the next item's is read ahead. Until it is there the
body shows three grey lines. When it arrives, or does not ("Could not load the
conversation." with "Try again"), nothing in the head and the foot moves. What is longer
than the body scrolls in the body. The agent's text is drawn by the conversation's own code,
with its cleaning, and is trusted as little as there. Under it, for every item that has a
conversation, a quiet button "Open conversation".

### 19.4 The buttons

- **A question** has Home's choice buttons, drawn by the same code, with every rule of 8.9:
  an answer goes only where the press began, the busy state, the rest of 500 ms after the
  buttons appeared, and labels that are never cut. A label that wraps lets the upper row
  grow upward. The lower row does not move.
- **A reply** has one button, "Mark as read".
- **Everything else** has the one button its row has on Home, with Home's label. It leads
  where it leads on Home, and Back returns to the same item.
- Every button of the upper row, of whatever kind, rests for 500 ms after its item
  appeared, and takes no press that began before it appeared or on another control. The
  owner taps "Next" and then, by habit, the place where a button stood: nothing happens.
- After an answer was sent or a reply was marked as read, the upper row says what was done
  in words ("Sent: Move QA to Mon 7 Dec", "Marked as read") and holds no button, and "Next"
  becomes the primary button. The screen never goes to the next item by itself, and no
  control appears where the finger has just been.
- A send that fails shows Home's message, and the buttons come back. A question that was
  answered elsewhere in the meantime: the upper row says "Already answered". A reply after
  which a newer one arrived in its conversation is not read: its upper row says "There is
  a newer reply" and holds no button, and the newer one is an item at the end.

### 19.5 The order, and the end

- The items and their order are Home's, read when the screen opens. Then the list stands
  still. An item that is settled elsewhere while the owner looks at another one is left out
  when its turn comes. The item on the screen stays, also when it is settled elsewhere, and
  its upper row then says so. An item that arrives joins at the end, and only the second
  number of the place changes. The first number changes by the owner's step and by nothing
  else: an item settled elsewhere keeps its place in the count until its turn comes.
- "Next" without an answer leaves the item as it is. It still needs the owner.
- After the last item: "That was all.", one line on what was done ("2 answered, 1 left for
  later"), and one button, "Back to Home". When nothing needs the owner, the route shows
  "Nothing needs you." and the same button.
- The two end screens stand still. What arrives while one of them shows changes nothing
  on it: it shows on Home and in the sidebar, as everywhere, and in the next visit.
  "Previous" leads from "That was all." back to the last item.
- The end's line counts what the owner did in this visit and what is left: answered (a
  choice sent, marked as read, or read by opening its conversation) and left for later.
  What was settled elsewhere is in neither number.

### 19.6 Keys, readers and targets

| Key | Does |
| --- | --- |
| J or → | The next item |
| K or ← | The item before |
| 1, 2, 3 | The question's choices, in their order. Only on a question, and held back by the rest of 500 ms as a press is |
| O | Opens the conversation |
| Escape | "Done" |

The keys do nothing in a field, with a modifier, or while a key repeats. Where the device
has a fine pointer each choice shows its key as a small grey mark in its button. On a touch
screen it shows none.

The screen is the page's main region, named "Needs you". When the item changes, a reader is
told once: the place and the grey line ("2 of 3, Website Relaunch asks"). The focus goes to
the request when an item shows, and to "Next" after an answer by the keyboard. Every
control takes a tap on 44 by 44 pt where a finger lands (13.2).

### 19.7 A question answered from an agent's face

- In the sidebar, in its narrow and its wide form, a click on the face or the row of an
  agent that asks a question with choices opens a card beside it, in place of going to the
  agent. Every other face and row goes to its agent as today. This holds in ordinary mode
  and in the three open positions of the iPhone Duo. The phone's Team tab, the covers and
  the laptop's deck do not change.
- The card is 320 pt wide and stays inside its area by 13.4. It holds the grey line
  ("Website Relaunch asks"), the question in bold and whole, Home's choice buttons by the
  same code with every rule of 8.9, and under them two quiet rows: "Open conversation" and
  "Go to Website Relaunch".
- It closes on Escape, on a click beside it, on a second click on the same face and on a
  pick, and the focus goes back to the face. After an answer it closes, and Home's message
  "Sent to Website Relaunch" shows.
- A press beside the card closes the card and does nothing else. What stands under that
  press is not pressed: no other face, no link, no tool, and not the scrim of a peek. The
  next press acts as always. The owner who taps where a face stood a moment ago, or
  beside the card to be rid of it, goes nowhere by it.
- A double click or a double tap beside the card is one press. A further press at the same
  place that begins soon after the card closed belongs to the press that closed it and
  does nothing either: not when it goes down, not when it is released and not as a click,
  however long it is held. The same place is within 8 px for a mouse and within 24 px for
  a finger. Soon is 500 ms for a mouse, the time in which the system still counts a double
  click, and 300 ms for a finger. Both run from the click that closed the card. A press
  that begins later acts as always, and whole. So does, at once, a press at another place,
  by another button or by another kind of pointer, and any key. The count the system
  gives a click plays no part. A pen counts as a mouse. A press that acts is whole also
  while a press that was held back is still down or was never seen to be released, and
  so is the press of a second finger: whatever the browser sends or does not send, no
  press but the one that is held back is lost. By no button of the mouse does a press
  beside the card select text or open the browser's menu. (Added on 3 Dec 2026, after the
  re-check: the second click of a double click went to the face under it. Given its
  numbers the same day, after the second re-check: the first text had none, a slow double
  click still erased a mark under it, and a second tap was held back for half a second.
  The pen and the sentence after it came with the third re-check: a press released over a
  space's frame left the next click without its click, and a second finger came through
  by half.)
- A close never loses the focus. After an answer given by key it is on the agent's face,
  also when the sidebar has drawn its faces again by then. When the face is no longer
  shown, it goes to a control that leads to the team and is shown in that form (the
  sidebar's Team control, the Team tab of the phone's bar, the Duo's own). Where none is
  shown, as on a note in the phone's form, it goes to the first control of the screen's
  header. Nothing is shown, hidden or moved to take the focus. (Added on 3 Dec 2026,
  after the re-check, and corrected the same day: the first text named the phone's Team
  tab also where the bar is hidden, and the fix made the bar appear over a note.)
- Opened from the wide form as a peek, the card stands over the scrim. A click in the card
  never closes the peek and never reaches the canvas.
- The card is whole inside its area at every moment. When the window, a bar of the browser
  or the list of agents changes while it is open, it is placed again. When its face is no
  longer shown (it went into "+N", or the agent went), or the area cannot hold the card
  whole, the card closes.
- While the card is open, Tab stays in it.
- An agent that asks more than one question: the card shows the first in Home's order.
- A question that goes away while the card is open: the card says "Already answered" and
  holds no choice. It never shows another question in the place of the one it opened for.
- The face says that it opens a card and whether the card is open, and its name ends with
  the question.

### 19.8 A request's text opens its conversation

On Home, the text block of a request is a button with the look it has today. It opens what a
click on the row opens, and it stands in the Tab order before the row's buttons. The
keyboard could not open the conversation of a question with choices before.

### 19.9 Rules

- An answer goes only to the request the owner sees and pressed. 8.9 holds on the screen
  and in the card.
- Nothing is done by showing. No reply is marked as read because it was on the screen, and
  no key that repeats sends an answer.
- Nothing changes on the server.
- Home with one thing that needs the owner, and every other screen, are as before.

## 20. What a working agent does right now

Specified on 6 Dec 2026 for batch R2, building on the run log of R1 (ADR 0023). While an
agent works, Peers shows one live plain-text step in place of the static `"Working…"` where
the owner looks at the agent.

### 20.1 One live step per working agent

- **Source:** Live events from active conversations (`orchestration.subscribeThread` on the
  runtime, subscribed only while a thread is `working`, and scripted live steps on the demo
  engine).
- **Wording:** One plain line of at most 120 characters, formatted from the latest active or
  just-completed step through R1's step mapper and redaction (`src/vault/runs.ts` and
  `src/vault/mask.ts`):
  - While an item is underway: present progressive — `"Editing <name>"`, `"Reading <name>"`,
    `"Listing <name>"`, `"Running <cmd>"`, `"Searching files for <pattern>"` (or `"Searching files"`),
    `"Searching the web for <query>"` (or `"Searching the web"`), `"Fetching <host>"`,
    `"Using <tool>"`, `"Asking you: <question>"`, `"Running subagent: <role>"`.
  - When that item completes and before the next non-skipped item starts: R1's short summary cut
    to 120 characters (e.g. `"Read Budget 2026.md"`, `"Ran npm test"`, `"Edited plan.md (+3 −1)"`).
  - Before the first step of a working run arrives (or when a thread is held working without a
    step): falls back to `"Working…"`.
- **Multiple working conversations:** An agent with several working conversations shows the
  latest step from the most recently updated visible working conversation.
- **End of work:** As soon as the agent leaves `working` (`idle`, `waiting`, `failed`, or
  `paused`), its live step clears at once.

### 20.2 What never leaves the server

- R1's privacy and redaction rules apply verbatim to live steps: reasoning, assistant or user
  message prose, plans, checkpoints, compactions, system notices, command or tool outputs
  (stdout/stderr), file contents and diffs never leave the server.
- Every path outside the vault becomes its masked basename only; every vault path stays
  vault-relative. Every token, password, key, secret or header value is masked before cutting
  to 120 characters.
- Morning-brief runs (`origin === "brief"`) stay owner-only (`{ ownersOnly: true }`), so
  non-owner members never receive or see their live steps.

### 20.3 Where it shows

All views use the shared pure helpers of sections 2.2 and 8.5 and reuse `.shimmer-text.working`
(static `--working` colour when `prefers-reduced-motion: reduce`):

1. **Home — "Your team"** (`8.5`, `teamRowInfo`): shows `<step>` (or `"Working…"`) under the
   agent's name while `state === "working"`, below `Needs you` states.
2. **Sidebar & Phone Team tab** (`17.2`, `14.3`, `agentLine` & `teamRowInfo`): shows
   `"Working: <step>"` in the sidebar's agent list and `<step>` on the phone's Team tab.
3. **Companion dock & Phone page dock** (`2.2`, `15.2`, `dockLine`): shows `<step>` (or
   `"Working…"`) with the working dot (`--working-dot`) while the page's agent is working and
   has no open question or waiting approval, returning cleanly to the unread reply or
   `"Ask <agent>…"` as soon as work ends.
4. **Chat pane**: `.chat-live-row` at the bottom of a working conversation shows `<step>` (or
   `"Working…"`) with `.shimmer-text.working`, and working threads in the conversation list
   show their own thread's live step.

### 20.4 Updates without churn

- Live steps arrive over the existing server event stream (`bot.activity`) and update the client
  store in place without triggering `/api/bots` or `/api/today` HTTP refetches per step.
- Newly opened or reconnected clients receive the current `activity` in `/api/bots`,
  `/api/today`, and `/api/threads`.
- Each runtime `orchestration.subscribeThread` stream opens only while a thread is `working`,
  closes immediately when the thread leaves `working` or is archived (or when the server stops),
  and never drops a finished run or fails a page if the stream omits optional fields.

## 21. Tablet companion drawer and finish (L6)

Specified on 6 Dec 2026 for the final batch of this plan. Applies to ordinary mode
(`html[data-duo-mode="none"]`) and the shared polish items below; no server (`src/`) files change.

### 21.1 The companion as a drawer below 1181 px

In ordinary mode (`820 px <= width <= 1180 px`, `html[data-duo-mode="none"]`):

- **Form:** A pure helper (`companionFormFor` in `web/lib/agents.ts`) chooses `"column"` at
  `1181 px` and wider, `"drawer"` for `820–1180 px` in ordinary mode, and `"legacy"` outside
  ordinary mode. Root gets class `companion-drawer` when ordinary mode is in `"drawer"` form.
- **Geometry:** While `companion-open` and `companion-drawer` are both active, `.bot-pane` stands
  as a right-side overlay drawer (`position: fixed`, inset `var(--gutter) var(--gutter) var(--gutter) auto`,
  width `min(var(--bot-w), 420px, calc(100vw - var(--app-rail-w) - 3 * var(--gutter)))`,
  `z-index: 78`, `border-radius: var(--r-card)`, `box-shadow: var(--shadow-pop)`). The canvas
  keeps 100% of its column width (`--bot-col: 0px`, `--bot-gap: 0px`) with **0 px shift or
  resize** when the drawer opens or closes. `.resizer[data-for="bot"]` is hidden in drawer form.
- **Scrim:** A dedicated `.companion-scrim` (`position: fixed`,
  `inset: 0 0 0 calc(var(--app-rail-w) + var(--gutter))`, `z-index: 76`, `background: var(--scrim)`)
  dims the canvas while leaving the 64 px left rail accessible for one-tap navigation and Team
  toggling. Clicking the scrim closes the companion drawer and returns focus to `.companion-dock`
  (or the active rail nav button on Home/Tasks/Settings where no dock exists).
- **Keys and stacking:** `Escape` (when no popover, menu, modal, or command bar is open above it)
  closes the topmost overlay: `panel-peek` first if open, otherwise an open `companion-drawer`
  (returning focus cleanly). `panel-peek` sits above the drawer (`z-index: 80`, scrim `z-index: 79`)
  so `⌘\` / clicking Team still toggles the peek cleanly while the drawer is open, and pinning the
  team panel under `1181 px` still closes and unpins the companion as before.
- **Motion:** The drawer enters via `opacity` and/or `transform` in at most `160 ms` (zero layout
  properties animated; instant under `prefers-reduced-motion: reduce`).
- **Crossing 1181 px or 820 px:** Resizing across `1181 px` transitions smoothly between drawer
  and column without losing the open conversation or draft; crossing below `820 px` clears all
  drawer/peek scrims and inert flags.

### 21.2 Overlay inertness

Whenever an overlay with a scrim covers the canvas — `panel-peek` (in ordinary mode or in Duo
`open-vertical`, `open-horizontal`, `folded-book`) OR an open `companion-drawer` (ordinary mode
`820–1180 px`):

- `main.page-pane` is marked `inert = true` so `Tab` stays out of dimmed background controls.
- While `panel-peek` is open, `aside.bot-pane` is also marked `inert = true`.
- When the overlay closes or the viewport leaves that mode, `inert` is immediately cleared (`false`)
  before restoring focus.

### 21.3 Stability, keys, contrast, and finish

- **Open-note DOM stability:** `web/ui/page.ts` decides whether to redraw the page body solely from
  the five page-body keys (`route`, `page`, `pageError`, `deletedPage`, `showSource`), never from
  unrelated global store keys (`vault`, `user`, `users`, `layout`, `threads`, `conversation`)
  batched in the same `Store.flush()`.
- **Whole-card space Point popover:** On desktop, a whole-card Point popover (`web/ui/comments.ts`)
  is clamped inside `main.page-pane` (`pane.left + 8` to `pane.right - 8`), matching space
  selections and drawings so a narrow card never places the popover over the rail or pinned sidebar.
- **Duo fold detection:** `watchDuo` (`web/lib/duo-browser.ts`) also listens to
  `window.visualViewport` `"resize"` so Chromium folds settle to the Duo cover even if a wide
  element momentarily overflows during `window` `resize`.
- **Command bar & keyboard polish:**
  - `⌘B` / `⌘\` does nothing while the command bar is open (`isPaletteOpen()`).
  - The command bar input exposes `role="combobox"`, `aria-expanded="true"`, `aria-controls`, and
    `aria-activedescendant` tracking the active option's `id`, and Tab stays inside the dialog even
    when no vault agent exists.
  - `"Put it back"` in the command bar appends under any existing text in the field (separated by a
    blank line), never overwriting what the owner typed (`§10.6`).
  - Closing the vault's chat on Home, Tasks, or Settings (where no dock exists) restores focus to
    the current route's rail button (`§6`).
- **Night & Day contrast:** Every token pairing in `web/styles/tokens.css` and every One Canvas
  surface meets WCAG AA (`4.5:1` normal text, `3:1` large text and control borders) in both Day
  and Night themes while preserving the look of `LOOK.md`.
- **Documents & screenshots:** `docs/design/PRODUCT.md`, `docs/design/TECHNICAL.md`, `CHANGELOG.md`,
  and `docs/design/screenshots/` match the completed One Canvas app.
