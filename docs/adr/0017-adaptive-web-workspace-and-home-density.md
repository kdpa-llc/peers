# ADR 0017: Adaptive web workspace, Home triage density, and Settings discoverability

## Status
Accepted.

## Context
A full browser audit across desktop (`1440×900`), laptop (`1280×760`), tablet (`1024×768`), and phone (`393×852`) identified five structural ergonomics issues in the standard web interface:
1. **Home screen vertical bloat & redundant agent icon grid:** Home rendered up to `170px`/`200px` grounded agent illustrations *beneath* `.ask-card` plus a multi-row `"Resting"` grid of `72–96px` idle icons next to the `"Your team"` sidebar, pushing `Changed since you looked`, `Your spaces`, `Next actions`, and `Dashboards` (`887–1207px`) below the fold while leaving horizontal empty space beside a single ask and truncating task titles to `"O..."` in a 1-line row.
2. **Hidden Settings access:** Settings lived solely inside the dropdown Vault menu on `.vault-btn` (`Home`, `Page`, `Space`, `Tasks`, and phone Home showed zero Settings triggers).
3. **Tall multi-row headers & sidebar chrome:** Desktop/tablet page and Space headers stacked into 3–4 rows (`177–181px`), phone pages rendered a duplicate `h1.page-title` directly beneath the top bar, `.bot-head` lacked a symmetric header collapse button opposite `"Hide sidebar"`, and sidebar top chrome consumed `347px`.
4. **Constrained global views:** `#/tasks` and `#/settings` left the unrelated chat pane open in the right column (`2,732–3,299px` tall scroll in Settings, with 7 tall stacked pattern textareas in Layout).
5. **WebKit first-paint crew mask glitch:** Shorthand `-webkit-mask` inside animated `.enter` containers on mobile WebKit could transiently drop compositing of `.crew-fig` masks on initial load.

## Decision
1. **Action-first Home without a Resting icon wall (`web/ui/today.ts`, `web/styles/home.css`):**
   - Remove the `"Resting"` icon section from Home; idle agents stay reachable in the `Agents` sidebar/tab and `⌘K` palette.
   - Adopt compact horizontal `.ask-hero` ask cards and horizontal `.work-card` status rows uniformly across viewports, adapt `.stage` column count to `data-count` (`1–3`) with `.home-top-grid` pairing a single ask beside active work, promote a card into column 2 in Duo closed landscape when `moreAsks` and `working-now` are absent, and switch Home `.next-actions .task-row` to a 2-line grid so task titles never collapse to `"O..."`.
2. **First-class Settings navigation everywhere (`web/ui/tree.ts`, `web/ui/page.ts`, `web/ui/today.ts`):**
   - Expose explicit Settings buttons in `.side-top` (`.side-settings-btn`, plus clickable `.demo-pill`), the bottom of the collapsed desktop icon `.rail` (`.rail-settings`), tablet `.page-head` (`.tablet-quick-nav` alongside Search), and the mobile Home header (`.home-settings-btn`, opening Settings directly on standard phones or the Vault menu on Duo cover screens).
   - Hide the redundant `.tree-foot` banner and tighten desktop sidebar spacing (`html[data-duo-mode="none"]`).
3. **1–2 row headers & symmetric chat controls (`web/ui/page.ts`, `web/styles/page.css`, `web/ui/bot.ts`, `web/styles/chat.css`, `web/styles/responsive.css`):**
   - Collapse `html[data-duo-mode="none"]` desktop/tablet `.page-head` to 1 row on plain notes (`~48–50px`) and 2 rows on Space/marked views (`<=100px`), visually hide duplicate mobile `h1.page-title.is-dup-title` while keeping accessible DOM text, add a `.chat-collapse-btn` in `.bot-head` matching `"Hide sidebar"`, and clamp tablet `--bot-w` to `clamp(310px, 36vw, 380px)`.
4. **Full-canvas `#/tasks` and 2-column Bento `#/settings` (`web/state.ts`, `web/app.ts`, `web/ui/settings.ts`, `web/styles/overlays.css`):**
   - Hide `.bot-pane` by default via `.app.wide-view` when viewing `#/today`, `#/tasks`, or `#/settings` in standard web mode while preserving on-demand chat toggling (`showChat()`, `toggleBotPane()`).
   - Lay out `#/tasks` groups in responsive multi-column cards on wide viewports and arrange `#/settings` into a sticky `.settings-nav` jump-chip bar, a 2-column Bento grid of all 5 cards, and a 2-column `.layout-fields-grid`.
5. **Reliable WebKit mask compositing (`web/styles/crew.css`):**
   - Isolate `.crew` stacking contexts (`isolation: isolate`) and use explicit `-webkit-mask-*` / `mask-*` longhand properties on `.crew-fig`.

## Consequences
- Dashboard cards (`Changed since you looked`, `Your spaces`, `Next actions`, `Dashboards`) appear well above the fold on desktop/laptop screens alongside legible full-line task titles.
- Users can reach Settings in one click/tap from Home, any Page/Space header on tablet/sidebar/rail, and every phone entry view.
- Desktop/tablet header and chat collapse controls are balanced across left, center, and right panes without altering the iPhone Duo (`data-duo-mode !== "none"`) posture contracts defined in ADR 0016.
