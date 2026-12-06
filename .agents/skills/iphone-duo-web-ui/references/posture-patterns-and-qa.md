# iPhone Duo Posture Layout Patterns & QA Checklist

## 1. Per-Posture Ergonomics & Space Budgets

### Closed · Portrait (`closed-portrait`) — Right-Rail (`466 x 678`) & Safari Constrained (`382 x 580`)
- **Primary goal:** 3-second Pocket Triage above the fold (see urgent asks, answer in 1 tap, spot next-up/working items, peek at resting state).
- **Header & Capture:** Single compact header (`~44px`). Collapse persistent search/capture bars on Home behind a `+` toggle button (`46x46` in the right rail when `coverRail !== "none"`, or in the home header alongside a `44x44` `.duo-home-settings` gear button when `coverRail === "none"`).
- **Horizontal Hero Ask Card:** Tuck a `64px` avatar inside the top-left of the card beside the title + question (`~190px` total height) instead of stacking a `200px` avatar beneath the card (which gets cropped by short cover viewports).
- **Zero-Truncation Lists & Coarse Row Menus:** At `382px` width, never pack avatar + name + status badge + meatball menu onto one horizontal line. Put avatar + full-width name on Row 1, move state badge + separator + snippet onto Row 2, and keep `.row-more` static, visible (`opacity: 1; pointer-events: auto`), and `>=44x44` on coarse/Duo targets instead of hover-only overlays.
- **Full-Height Reading:** When `coverRail !== "none"`, put Back / Edit / More and an Ask avatar CTA in the right rail (`Home, Agents, Files, Search` kept when `availH >= 410 || actions.length <= 2`) and drop both the top header actions and the bottom dock so reading runs top-to-bottom. On constrained Safari (`382px`), merge/slim the top bar (`44px`), omit duplicate document `h1` titles that match the topbar, and use a `48px` bottom dock.
- **Chat View & 1-Row Adaptive Pill Composer:** Collapse 3-row desktop/phone composers (`~160px`) into a single `48px` pill row (`[✦ model] [@ mention] [1-line auto-grow textarea] [↑ send]`) and show the current conversation title beside its status mark. Stack removable context chips in a compact `24px` row above only when non-empty. Always verify quick-reply action pills remain completely unclipped above the composer.

### Closed · Landscape (`closed-landscape`) — `678 x 466` & `594 x 368-406`
- **Navigation chrome:** Use the right `84pt` menu bar when `coverRail !== "none"` (`678x466`, omitting dead Home `+` capture toggles so actions fit cleanly without overflow); use a slim `56px` left vertical icon rail in Safari constrained `594x368-406` so we never double up next to Safari's own side strip.
- **2-Column Home Spread:** Top row has a single-line headline + short date on the left and capture bar on the right (hide secondary suffix hints inside the capture bar so placeholder text never clips). Below, use a 2-column grid (`54%` primary hero card left, `46%` secondary queue + compact `.work-card.duo-work-row` + compact `.demo-card` right).
- **Side-Drawer Chat:** Slide chat in horizontally from the trailing edge (`translateX`) rather than up from the bottom (`72dvh` bottom sheets leave `<120px` above the keyboard in landscape). When `data-duo-rail="right"`, stop the drawer cleanly at `right: var(--duo-rail-w)`.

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
- Collapse left-page and Space headers to **2 rows** (`44px` title row + `36px` level row = `<= 80px`).

### Folded · L-Mode Tabletop (`folded-l`)
- **Top upright segment (`--duo-seg-top-h`, `~424px` or `~324px` on `951x669`):** Single-row `42px` page header (character, agent name, centred count-free level switch, More), relocating Space controls and mark/source buttons down to the deck bar. Maximize uninterrupted reading lines.
- **Bottom flat segment (`--duo-seg-bottom-h`, `~423px` or `~325px` on `951x669`):** Slim `<= 40px` recessed contextual deck bar (`Vault, Home, Tasks, Search`, Space controls, `Mark` tools, `Source` toggle), compact agent header (`<= 42px`), and the **1-row `48px` pill composer** so the active chat log gets `>= 190px` (`>= 130px` on `951x669` landscape L-mode) of visible height. Lift deck cleanly when keyboard opens via `.kb-open` (`--duo-vvh`/`--duo-vvt`) and contain modals, palettes, and pickers strictly inside the lower segment.

---

## 2. Playwright Verification Matrix

Run automated layout checks across all 6 Duo modes plus Safari/PWA variants and baseline non-Duo viewports:

1. **`466 x 678` (Standalone Cover Portrait, `safeArea.right: 84, bottom: 34`):**
   - `data-duo-mode="closed-portrait"`, `data-duo-rail="right"`.
   - Every `.duo-rail-actions` button has `rect.top >= 186` (never overlaps Camera / Focus / `9:41` / 3-in-1 Status Ring down to `y ~ 170pt`) and is circular (`|width - height| <= 1.5`).
   - Every `.duo-rail-nav` button has `rect.bottom <= 638` (respects `59pt` outer corner + home indicator).
   - Every interactive rail button measures `>= 44 x 44` CSS px (or extended hit rect).
   - Bottom horizontal `.tabbar` and `.dock` do not occupy vertical space; root nav contains 4 buttons; horizontal overflow is `false`.
   - Fixed overlays (Search `.palette`, `.scrim`, floating `.menu`, `.modal`) stop cleanly before the `84pt` right rail (`rect.right <= width - 84`), Search toggles cleanly from the rail, and `.tabbar` stays non-inert.
   - Quick-reply buttons in chat are completely visible above `.composer-box` (`composerBox.height <= 84`).
2. **`466 x 678` (Safari Full-Bleed Browser with `safeArea.right: 84`, `standalone: false`):**
   - Lower `.duo-rail-nav` clears Safari's fixed bottom bar (`rect.bottom <= 530`).
3. **`382 x 618` (Safari Constrained Cover Portrait, `safeArea.right: 0`) & `464 x 620` Inner Split View (`screen: 951 x 620`):**
   - Both yield `data-duo-mode="closed-portrait"`, `data-duo-rail="none"` (zero false cover rail in Inner Split View).
   - Single bottom `.tabbar` (4 buttons), zero double rail, `+` toggle opens capture bar, `44x44` `.duo-home-settings` gear button in home header, chat quick replies unclipped.
4. **Rotated Asymmetric Left Safe Area (`466 x 678`, `safeArea.left: 84, right: 0`) & 180°/270° inversions:**
   - `data-duo-rail="left"`, rail in column 1, content in column 2; `orientationAngle: 180` flips portrait clearance to `top: 44, bottom: 188`; `270` flips landscape clearance to `top: 24, bottom: 132`.
5. **`678 x 466` & `594 x 406` (Cover Landscape):**
   - `678 x 466` activates `data-duo-rail="right"` (`rect.top >= 130`, no dead Home `+` action, circular action buttons, Search contained left of rail, zero vertical `.tabbar` overflow); `594 x 406` keeps left `.tabbar` (`data-duo-rail="none"`); 2-column home spread active; drawer chat stops short of right rail.
6. **`669 x 867` Open Vertical:** Crew rail (`64px`), `.page-head` height `<= 86px` (`50px` title + `36px` level row), non-modal bottom split chat (`pageHeight >= 360`, `chatHeight >= 280`).
7. **`951 x 620` Open Horizontal:** Crew rail (`58px`), visible `.row-more`, `.page-head` height `<= 82px` (`46px` title + `36px` level row).
8. **`951 x 620` Folded Book (2 horizontal segments):** Content stays out of `.duo-hinge`; Space/Page `.page-head` height `<= 80px` (`44px` title + `36px` level row); overlays and anchored menus stay in left segment (`right <= 466`).
9. **`669 x 867` & `951 x 669` Folded L-Mode (2 vertical segments):** Top `.page-head` height `<= 42px` (one row with centred count-free level switch and More); Space Version + Comment controls sit in `.duo-deck-bar`; bottom chat `.thread` height `>= 190px` (`>= 130px` on `951x669`) with 1-row composer; header menus stay above the fold and scroll internally when tall.
10. **Regression Invariants (`393 x 852` coarse, `1440 x 900` fine):**
    - `data-duo-mode="none"`, `data-duo-rail="none"`; tap-target audit (`>= 44x44`) and standard E2E suite remain 100% green.
