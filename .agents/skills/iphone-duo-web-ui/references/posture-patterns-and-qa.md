# iPhone Duo Posture Layout Patterns & QA Checklist

## 1. Per-Posture Ergonomics & Space Budgets

### Closed · Portrait (`closed-portrait`) — Right-Rail (`466 x 678`) & Safari Constrained (`382 x 580`)
- **Primary goal:** 3-second Pocket Triage above the fold (see urgent asks, answer in 1 tap, spot next-up/working items, peek at resting state).
- **Header & Capture:** Single compact header (`~44px`) carrying `Search` and a `>= 44x44` `Settings` gear button (`aria-label="Settings"`) on every root screen (Home, Team, Files, Tasks) in both `coverRail !== "none"` and `coverRail === "none"` modes. In cover-rail mode, Search is 1 tap from any root screen and 2 taps from non-root screens (tap a root tab, then header Search), matching a plain phone. Keep `+` capture in the right rail (`46x46`) when `coverRail !== "none"` or in the bottom tab bar when `coverRail === "none"`. Render Team and Files with the Rooms phone directory views (`>= 16pt` side margins, padded cards, no duplicate `Inbox`/`Tasks` pills; Inbox and All spaces live under Files → Quick access, Tasks lives in the 4-icon rail capsule), and omit the label-only `.page-head` bar on Settings and agent settings when `coverRail !== "none"`.
- **Horizontal Hero Ask Card:** Tuck a `64px` avatar inside the top-left of the card beside the title + question (`~190px` total height) instead of stacking a `200px` avatar beneath the card (which gets cropped by short cover viewports).
- **Zero-Truncation Lists & Coarse Row Menus:** At `382px` width, never pack avatar + name + status badge + meatball menu onto one horizontal line. Put avatar + full-width name on Row 1, move state badge + separator + snippet onto Row 2, and keep `.row-more` static, visible (`opacity: 1; pointer-events: auto`), and `>=44x44` on coarse/Duo targets instead of hover-only overlays.
- **Full-Height Reading:** When `coverRail !== "none"`, put Back / More and an Ask avatar CTA in the right rail (keeping at most 4 primary icons `Home, Team, Tasks, Files` in the lower capsule when `availH >= 410 || actions.length <= 2`) and drop both the top header actions and the bottom dock so reading runs top-to-bottom. On constrained Safari (`382px`), merge/slim the top bar (`44px`), omit duplicate document `h1` titles that match the topbar, and use a `48px` bottom dock.
- **Chat View & 1-Row Adaptive Pill Composer:** Collapse 3-row desktop/phone composers (`~160px`) into a single `48px` pill row (`[✦ model] [@ mention] [1-line auto-grow textarea] [↑ send]`) and show the current conversation title beside its status mark. Stack removable context chips in a compact `24px` row above only when non-empty. Always verify quick-reply action pills remain completely unclipped above the composer.

### Closed · Landscape (`closed-landscape`) — `678 x 466` & `594 x 368-406`
- **Navigation chrome:** Use the right `84pt` menu bar when `coverRail !== "none"` (`678x466`, keeping the lower capsule at 4 primary icons `Home, Team, Tasks, Files` with at most one selected and putting `Search` + `Settings` gear in root headers, using Rooms phone directory views for Team and Files with `>= 16pt` side padding and hiding label-only Settings/agent settings top bars); use a slim `56px` left vertical icon rail in Safari constrained `594x368-406` across every root tab (including Tasks, without horizontal `.tabbar` overflow) so we never double up next to Safari's own side strip.
- **2-Column Home Spread:** Top row has a single-line date/headline on the left and `Search` + `Settings` gear (`>= 44x44`) on the right. On installed cover-rail Home (`coverRail !== "none"`), group `+ New` directly left of Search at the same visual height; on constrained Safari (`coverRail === "none"`), omit header `+ New` because the left tab bar already has the green `+`. Below, use a 2-column grid (`54%` primary hero card left, `46%` secondary queue + compact `.work-card.duo-work-row` + compact `.demo-card` right).
- **Side-Drawer Chat:** Slide chat in horizontally from the trailing edge (`translateX`) rather than up from the bottom (`72dvh` bottom sheets leave `<120px` above the keyboard in landscape). When `data-duo-rail="right"` (or `"left"`), stop both the drawer and `.chat-scrim` cleanly at `--duo-rail-w`.

### Open · Vertical (`open-vertical`) — `669 x 867-902` / `626 x 890`
- Keep a persistent `64px` 7-item left navigation rail (`Home`, `Agents`, `Files`, `Tasks`, `Chat`, `Search` pinned near bottom, `Settings`).
- Limit page headers to **2 rows** (`50px` title row + `36px` level row = `<= 86px` in `open-vertical`; `46px` title row + `36px` level row = `<= 82px` in `open-horizontal`).
- Expand the crew rail in place to a `300px` peek. Keep agent chat in a **non-modal bottom split** so the page remains visible and scrollable while chatting.

### Open · Horizontal (`open-horizontal`) — `951 x 585-620` / `890 x 626`
- The `58px` rail expands to a `280px` peek. On Tasks and Settings with chat closed, `.duo-inline-tree` gives the sidebar a `310px` column. Agent pages keep their two panes, compact two-row header and safe-area padding on all four edges.

### Folded · Book (`folded-book`)
- 3-column grid (`var(--duo-seg-left-w) var(--duo-hinge-w) var(--duo-seg-right-w)`).
- Home left screen hosts `.duo-book-tabs` (`Agents | Files | Tasks | Vault Chat`) and subtle `.duo-book-nav` (`Home` + `Search`).
- Keep the sidebar and its scrim within the left segment. Its width is capped at the segment width less `14px`. Constrain modals, the command palette, toasts and anchored menus to their area and keep page-header actions inside the segment.
- Collapse left-page and Space headers to **2 rows** (`44px` title row + `36px` level row = `<= 80px`), collapsing idle `.tool-seg` annotation tools so agent names are not truncated early; keep ordinary words whole inside `.md table` cells while wrapping long links, bare URLs, and `code` spans inside `.md td` (`overflow-wrap: anywhere`).

### Folded · L-Mode Tabletop (`folded-l`)
- **Top upright segment (`--duo-seg-top-h`, `~424px` or `~324px` on `951x669`):** Single-row `42px` page header (character, agent name, centred count-free level switch, More), relocating Space controls and mark/source buttons down to the deck bar. Show `+ New` in the Home header, and omit label-only top bars on Tasks, Settings, and agent settings. Maximize uninterrupted reading lines.
- **Bottom flat segment (`--duo-seg-bottom-h`, `~423px` or `~325px` on `951x669`):** Slim `<= 44px` recessed contextual deck bar (`Team, Home, Tasks, Search, Settings` gear `>= 44x44` — at most one active, fine-pointer hover plus `:active` pressed state — Space controls, `Mark` tools, `Source` toggle), a Team/Files drawer without duplicate Search/Home/Tasks/Settings controls (keeping Inbox a single horizontal row on Files and gating row hover tints behind fine pointers with `:active` feedback), compact agent header (`<= 42px`), and the **1-row `48px` pill composer** so the active chat log gets `>= 190px` (`>= 130px` on `951x669` landscape L-mode) of visible height. Lift deck cleanly when keyboard opens via `.kb-open` (`--duo-vvh`/`--duo-vvt`) and contain modals, palettes, and pickers strictly inside the lower segment.

---

## 2. Playwright Verification Matrix

Run automated layout checks across all 6 Duo modes plus Safari/PWA variants and baseline non-Duo viewports:

1. **`466 x 678` (Standalone Cover Portrait, `safeArea.right: 84, bottom: 34`):**
   - `data-duo-mode="closed-portrait"`, `data-duo-rail="right"`.
   - Every `.duo-rail-actions` button has `rect.top >= 186` (never overlaps Camera / Focus / `9:41` / 3-in-1 Status Ring down to `y ~ 170pt`) and is circular (`|width - height| <= 1.5`).
   - Every `.duo-rail-nav` button has `rect.bottom <= 638` (respects `59pt` outer corner + home indicator).
   - Every interactive rail button measures `>= 44 x 44` CSS px (or extended hit rect).
   - Bottom horizontal `.tabbar` and `.dock` do not occupy vertical space; root `.duo-rail-nav` contains at most 4 buttons (`Home, Team, Tasks, Files`), all carrying `.tab-item` with at most one active/highlighted button and `aria-current="page"`; Home/Team/Files/Tasks root headers expose visible `>= 44 x 44` `Search` and `Settings` gear buttons (`aria-label="Settings"`) so Search is 1 tap from root screens and 2 taps from non-root screens; Team and Files render the Rooms phone directory views (`>= 16pt` side padding, no `Inbox`/`Tasks` pills); Settings and agent settings hide their label-only `.page-head` bar; horizontal overflow is `false`.
   - Fixed overlays (Search `.palette`, `.scrim`, `.chat-scrim`, floating `.menu`, `.modal`) stop cleanly before the `84pt` right rail (`rect.right <= width - 84`), and `.tabbar` stays non-inert.
   - Quick-reply buttons in chat are completely visible above `.composer-box` (`composerBox.height <= 84`).
2. **`466 x 678` (Safari Full-Bleed Browser with `safeArea.right: 84`, `standalone: false`):**
   - Lower `.duo-rail-nav` clears Safari's fixed bottom bar (`rect.bottom <= 530`).
3. **`382 x 618` (Safari Constrained Cover Portrait, `safeArea.right: 0`) & `464 x 620` Inner Split View (`screen: 951 x 620`):**
   - Both yield `data-duo-mode="closed-portrait"`, `data-duo-rail="none"` (zero false cover rail in Inner Split View).
   - Single bottom `.tabbar`, zero double rail, visible `>= 44 x 44` `Search` and `Settings` gear buttons (`aria-label="Settings"`) in root headers, chat quick replies unclipped.
4. **Rotated Asymmetric Left Safe Area (`466 x 678`, `safeArea.left: 84, right: 0`) & 180°/270° inversions:**
   - `data-duo-rail="left"`, rail in column 1, content in column 2; `orientationAngle: 180` flips portrait clearance to `top: 44, bottom: 188`; `270` flips landscape clearance to `top: 24, bottom: 132`.
5. **`678 x 466` & `594 x 406` (Cover Landscape):**
   - `678 x 466` activates `data-duo-rail="right"` (`rect.top >= 130`, `<= 4` buttons in `.duo-rail-nav`, circular action buttons, Search + Settings gear `>= 44 x 44` in root headers, Search & `.chat-scrim` contained left of rail, zero vertical `.tabbar` overflow); `594 x 406` keeps left `.tabbar` (`data-duo-rail="none"`) unclipped and overflow-free across Home, Team, Files, and Tasks; 2-column home spread active; drawer chat stops short of right rail.
6. **`669 x 867` Open Vertical:** Crew rail (`64px`) with `>= 44 x 44` `Settings` gear, `.page-head` height `<= 86px` (`50px` title + `36px` level row), non-modal bottom split chat (`pageHeight >= 360`, `chatHeight >= 280`).
7. **`951 x 620` Open Horizontal:** Crew rail (`58px`) with `>= 44 x 44` `Settings` gear, visible `.row-more`, `.page-head` height `<= 82px` (`46px` title + `36px` level row), toggle switches `>= 44 x 44` usable target.
8. **`951 x 620` Folded Book (2 horizontal segments):** Content stays out of `.duo-hinge`; persistent `.app-rail` holds `Search` and `Settings` gear without duplicating `.room-tools` on Home; Space/Page `.page-head` height `<= 80px` (`44px` title + `36px` level row); overlays and anchored menus stay in left segment (`right <= 466`).
9. **`669 x 867` & `951 x 669` Folded L-Mode (2 vertical segments):** Top `.page-head` height `<= 42px` (one row with centred count-free level switch and More); `.duo-deck-bar` includes a `>= 44 x 44` `Settings` gear button plus Space Version + Comment controls; bottom chat `.thread` height `>= 190px` (`>= 130px` on `951x669`) with 1-row composer; header menus stay above the fold and scroll internally when tall.
10. **Cross-Posture Settings & Regression Invariants (`393 x 852` coarse, `1440 x 900` fine, plus every Duo posture above):**
    - In every posture, Home exposes a visible `>= 44 x 44` button with accessible name `"Settings"` and a gear SVG that opens `#/settings` in 1 tap (`<= 2` taps from any screen).
    - Standard phone (`393 x 852`) and desktop (`1440 x 900`) resolve to `data-duo-mode="none"`, `data-duo-rail="none"`; tap-target audit (`>= 44x44`) and standard E2E suite remain 100% green.
