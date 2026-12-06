# ADR 0019: One canvas: a rail, a canvas and panes that open

## Status
Accepted.

## Context
In the three-column desktop and tablet shell, a fixed sidebar, the page and a fixed chat column split every screen. On the built app at 1440 by 900, the page got only 50% of the window while the chat column took 29% and sat 91% blank on a typical page. Collapsing either column left a narrow strip or forced inline toggle buttons into the page header. The owner asked for a pin on the sidebar and noted the dead space left behind.

## Decision
Replace the shell in ordinary mode (`html[data-duo-mode="none"]` at 820 px and wider) with a 64 px left rail, one canvas, a team panel that is hidden, peeks or is pinned, and a companion that starts as a small dock until opened:

1. **Parts and sizes (`web/styles/tokens.css`, `web/styles/rail.css`, `web/styles/responsive.css`):**
   - Left to right: `nav.app-rail` (`--app-rail-w: 64px`), `aside.tree-pane` (`--tree-w: 280px`, resizable 240 to 360 px) only while pinned, `main.page-pane` (`minmax(420px, 1fr)`), and `aside.bot-pane` (`--bot-w: 380px`, resizable 320 to 520 px, capped at 36% of the window) only while open. `--canvas-max: 1280px` caps wide views; `--rail-w` stays 44 px for iPhone Duo modes.
   - The rail stands on the page ground with no card behind it and never scrolls. Top to bottom it holds the vault mark, four place buttons (`home`, `inbox`, `tasks`, `search`) with live counts, a hairline, the team panel toggle (`.ar-toggle`), crew faces ordered by urgency and latest activity with the vault agent last and archived agents omitted (overflowing into `+N` as height changes), and Settings at the bottom.
   - While the companion is closed on an agent's page, `button.companion-dock` floats at the bottom centre of the canvas (up to 560 px wide, 52 px tall) showing the agent's character, status dot and line by precedence (open question, waiting for approval, unread reply first line, else ask prompt). Clicking it opens the companion and puts the caret in the composer.
2. **Team panel states (`web/state.ts`, `web/ui/tree.ts`):**
   - `treeMode` (`auto`, `pinned`, `floating`, saved as `peers.treeMode`) and `treeOpen` (unsaved) drive the panel. `auto` means pinned at 1440 px and wider and floating below 1440 px.
   - A floating panel is hidden until `.ar-toggle`, `.ar-more` or the shortcut opens it as a peek over the canvas without shifting the canvas. It closes on Escape, on an outside click, or when a file or agent is picked.
   - The panel head keeps the vault name, a pin button and a close button, and hides the duplicate search field, nav rows and settings button in ordinary mode. Below 1181 px a pinned panel hides while the companion is open and returns when the companion closes.
   - `treeCollapsed` is no longer used in ordinary mode; a saved `peers.treeCollapsed` of true is read once as `treeMode: "floating"`.
3. **Companion rules (`web/lib/agents.ts`, `web/state.ts`, `web/ui/bot.ts`):**
   - `botCollapsed` is no longer read from storage in ordinary mode; a saved `companionPinned` flag (`peers.companionPinned`, default false) controls persistence.
   - Entering an agent's place opens the companion only when `companionPinned` is true or the agent waits for an approval or has an open question; otherwise it stays closed with the dock shown. Opening via the dock, shortcut or `showChat()` adds the right column; closing also unpins a pinned companion; staying with the same agent keeps its state; Home, Tasks and Settings show no companion and no dock unless Vault chat was opened there; live updates never open or close the companion.
4. **Canvas and keys (`web/ui/page.ts`, `web/app.ts`):**
   - The canvas takes all width left by the open columns in the same frame with no empty tracks or leftover gutters. Home, Tasks, Settings and agent spaces cap and centre their content at `--canvas-max`, while notes keep their centred reading column.
   - Global shortcuts map `⌘K` / Ctrl K to the palette, `⌘B` / Ctrl B (and `⌘\`) to the team panel, `⌘J` / Ctrl J (and `⌘⇧\`) to opening the companion with focus in the composer or closing it when the caret is already there, and Escape to closing a peeking panel.
5. **What this replaces from ADR 0017:**
   - In ordinary mode, this replaces the collapsed sidebar and chat strips and the inline header pane buttons (`.tree-toggle-inline`, `.chat-expand-inline`, `.tablet-quick-nav`) with the 64 px left rail and the floating companion dock.
   - Phone screens (under 820 px) and all iPhone Duo postures (ADR 0016) keep their existing classes and layouts unchanged.

## Consequences
- On an agent's page with the panel hidden and the companion closed at 1440 by 900, the canvas takes over 92% of the window instead of 50%, removing the blank chat column while keeping every agent one click away in the rail.
- Pinning the team panel or companion survives reloads, while temporary peeks and on-demand chats stay out of the way and restore focus predictably.
- Both new root classes (`panel-pinned`, `panel-peek`, `companion-open`, `companion-pinned`, `has-dock`) and legacy classes (`tree-docked`, `tree-floating`, `tree-open`, `tree-collapsed`, `bot-collapsed`) are derived from the same state so phone and iPhone Duo views continue passing without modification.
