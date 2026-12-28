---
name: iphone-duo-web-ui
description: >-
  Use when designing, building, auditing, or debugging web apps and PWAs for
  Apple's iPhone Duo foldable across its 5.4-inch outer cover screen
  (466x678 pt with asymmetric 84 pt right menu bar, Camera -> 9:41 -> 3-in-1
  Status Ring), Safari 27.1 vs standalone PWA modes, 7.6-inch inner display,
  and Book or L-Mode folded postures.
---

# iPhone Duo Web UI & PWA Layout Pattern

Adapts responsive web applications to all six physical iPhone Duo postures while keeping standard phones (`393x852`), iPads, and desktops untouched.

## 1. Hardware & Viewport Quick Reference

| Mode | Logical Size (pt) | Ratio | Safe Areas (`T / R / B / L`) | Chrome / Corner Notes |
| --- | --- | --- | --- | --- |
| `closed-portrait` (PWA) | `466 x 678` (`1398x2034` @3x) | `1:1.45` | `0 / 84 / 34 / 0` | Asymmetric corners: `8pt` left hinge, `59pt` right outer |
| `closed-portrait` (Safari) | `382 x 580-618` SVH/LVH | `~1:1.52` | `0 / 0 / 34 / 0` | Safari owns external `84pt` right strip (tinted by `theme-color` / `--bg`) |
| `closed-landscape` (PWA) | `678 x 466` | `1.45:1` | Asymmetric edge `84pt` | Vertical rail follows `safe-area-inset-right` or `left` |
| `closed-landscape` (Safari) | `594 x 368-406` | `~1.46-1.61` | `0 / 0 / 21-34 / 0` | Compact left nav rail + 2-column content spread |
| `open-vertical` | `669 x 867-902` (`626 x 890` PWA) | `~1:1.30-1.42` | Edge UDC + home indicator | `64px` rail that expands over the canvas |
| `open-horizontal` | `951 x 585-620` (`890 x 626` PWA) | `~1.42-1.62` | Edge UDC + home indicator | Height-tuned 2-pane split + compact header |
| `folded-book` | `951 x 585-620` (2 horiz. segs) | Vertical hinge | Per-segment bounds | Never span center hinge; overlays stay in left segment |
| `folded-l` | `669 x 867` (2 vert. segs) | Horizontal hinge | Per-segment bounds | Upright top viewer (`~424px`) + flat lower control deck (`~423px`) |

## 2. Front Cover `84pt` Right Menu Bar Rule

On the `466 x 678` pt front cover, iOS uses an **asymmetric `84pt` trailing menu bar column** (`safe-area-inset-right: 84`, `safe-area-inset-top: 0`, `safe-area-inset-left: 0`, `safe-area-inset-bottom: 34`).

1. **Reserved fixed top zone (`0 - 188pt` portrait / `132pt` landscape, mirrored when rotated `180°` or `270°`) — NEVER overlap or place buttons here:**
   - **Top (`y ~ 16-48pt`):** Front-facing camera hole-punch cutout (anchors vertical Dynamic Island).
   - **Focus indicator (`y ~ 77-88pt`):** Optional system Focus icon (e.g. Sleep/Work) above clock when active.
   - **Below Focus/camera (`y ~ 99-110pt`):** Vertical clock (`9:41` / `5:25`).
   - **Below clock (`y ~ 118-170pt`):** Unified 3-in-1 Liquid Glass Circular Status Ring (battery arc/% centered, Wi-Fi icon, 4 bottom cellular dots).
   - **Buffer:** Clear down to `y = 188pt` in `0°` portrait (`44pt` top / `188pt` bottom at `180°`) and `132pt` top / `24pt` bottom (or `24pt` top / `132pt` bottom at `270°`) in cover landscape.
2. **Upper-middle contextual slot (`188pt+`) & true circles:** App contextual actions (`+` capture, `<` back, mark tools, `...`, `x` close). Omit dead capture controls in `closed-landscape` Home so buttons stay crisp and unclipped. Explicitly override mobile `.tabbar button { min-height: 60px }` / `svg { width: 24px }` / `::before` pseudo-elements with higher specificity (`.app .tabbar .rail-btn { flex: none; height: 46px; min-height: 46px; max-height: 46px; }` + `::before { display: none }`) so circular buttons never stretch into ovals.
3. **Middle expansion gap:** Flexible `flex: 1` spacer so vertical Dynamic Island Live Activities can expand downward without hitting lower navigation.
4. **Lower thumb-zone nav pill:** Vertical capsule (`4` primary icons max: `Home, Team, Tasks, Files` on Root and on tall `availH >= 410` cover pages, or Return + nav on Chat — never add a 5th icon; Search stays in the root headers so it is 1 tap from root screens and 2 taps from non-root screens, matching a plain phone). Exactly one nav icon may look selected and carry `aria-current="page"` (or none on non-root screens); gate hover fills behind `@media (hover: hover) and (pointer: fine)` and provide `:active` pressed fills using existing tokens so touch taps feel responsive without leaving a stale hover disc. Sits above bottom clearance:
   - **Standalone PWA (`standalone = true`):** `bottomClear = max(44px, safeArea.bottom + 10px)` to clear the home indicator and stay concentric with the `59pt` outer corner (`188px` when inverted `180°`).
   - **Full-bleed browser (`standalone = false` & `safeArea.right >= 48`):** `bottomClear = max(152px, safeArea.bottom)` to clear Safari's fixed vertical browser controls.
5. **Kill horizontal bottom bars when owning the cover rail:** Remove bottom tab bars and page docks when `coverRail !== "none"`.
6. **Contain ALL fixed overlays inside the content area (respect `--duo-rail-w`):** Never allow `@media (max-width: 819px)` `inset: 0` or `100vw`-centered overlays (`.scrim`, `.chat-scrim`, `.palette` Search, `.modal`, `.toasts`, `.menu.sheet`, floating `.menu` coordinates clamped via shared segment/rail clamp helper, `.popover`, `.model-pop`, `.pair-screen`) to cover or cross the `84pt` rail column (`z-index`/edges must stop at `right: var(--duo-rail-w)` or `left: var(--duo-rail-w)`), and keep Search and Settings accessible in the root header against non-inert rail buttons.
7. **Never double-rail in constrained Safari (`382 x 580-618`) or Inner Split View (`464 x 620`):** When `safeArea.right < 48` and `width < 440` (or `screen.width/height >= 820` indicating iOS Split View on the 7.6" inner display), keep `coverRail = "none"`. In both cover-rail PWA and constrained Safari cover modes, include accessible `>= 44x44` `Search` and `Settings` gear actions (`aria-label="Settings"`) in the root header.

## 3. Detection Precedence & Runtime Safe-Area Probing

Resolve geometry in strict precedence without User-Agent sniffing:

1. Explicit URL query (`?duo=...`, `?duoRail=...`) or user preference override.
2. W3C Viewport Segments API (`window.viewport.segments` or `horizontal/vertical-viewport-segments: 2`).
3. Device Posture API (`navigator.devicePosture` or `(device-posture: folded)`).
4. Coarse-pointer (`(pointer: coarse)`) width/height + aspect heuristics tuned strictly away from standard phones (`393x852`), iPads (`768x1024`), and fine pointers.

**Always measure `safe-area-inset-*` independently at runtime:** append one hidden `position: fixed; inset: 0; visibility: hidden; pointer-events: none` probe with `padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px)` and read computed paddings. Never assume left equals right.

See [Hardware and Geometry Reference](./references/hardware-and-geometry.md) for exact formulas and probe code.

## 4. Posture Layout Recipes

- **Closed Portrait (`closed-portrait`):** Prioritize 3-second Pocket Triage (`44px` single root header with `Search` and a `>= 44x44` `Settings` gear trigger in both cover-rail PWA and Safari-constrained modes — 1 tap to Search from root screens and 2 taps from non-root screens in cover-rail mode, matching a plain phone; 4-icon cover-rail nav capsule `Home, Team, Tasks, Files`; Rooms phone directory layout for Team and Files with `>= 16pt` side padding and no `Inbox`/`Tasks` pills; hidden label-only topbar on Settings and agent settings in cover-rail mode; compact horizontal hero ask card; `48px` 1-row adaptive pill composer with `@mention`; zero name truncation via 2-line agent metadata).
- **Closed Landscape (`closed-landscape`):** Top bar with single-line date/headline and `Search` + `Settings` gear (`>= 44x44`) on root screens; installed cover-rail Home groups `+ New` directly left of Search at the same visual height, while Safari-constrained Home omits header `+ New` because its `56px` left tab bar already carries the green `+`. Cover-rail Team and Files render the Rooms phone directory views (`>= 16pt` side margins, no `Inbox`/`Tasks` pills), and Settings/agent settings omit their label-only topbar. Below Home's header, 2-column content spread (`54%` primary ask card / `46%` secondary queue & compact `.work-card.duo-work-row` + compact demo card); chat opens as a right drawer beside the rail with its `.chat-scrim` stopped at `--duo-rail-w` and the 1-row `48px` composer; constrained Safari keeps the `56px` left nav rail unclipped across every root view including Tasks.
- **Open Vertical (`open-vertical`):** A `64px` crew rail expands to `300px` over the canvas, capped at the window width less `16px`. The page has an `86px` two-row header and a non-modal bottom chat split.
- **Open Horizontal (`open-horizontal`):** A `58px` crew rail expands to a `280px` peek or, on Tasks and Settings with chat closed, a `310px` column. The two-row page header is `82px` tall.
- **Folded Book (`folded-book`):** Align panes to `--duo-seg-left-w` / `--duo-hinge-w` / `--duo-seg-right-w`. The `58px` rail peeks up to `320px`, capped at the left segment width less `14px`. Keep its scrim, command palettes, modals, toasts and anchored menus in the left segment. The two-row page header is `80px` tall and collapses idle annotation tools so page titles are not cut early; tables keep ordinary words whole (`overflow-wrap: normal`) while allowing long links, bare URLs, and `code` spans inside cells to wrap (`overflow-wrap: anywhere`).
- **Folded L-Mode (`folded-l`):** Upper upright half (`--duo-seg-top-h`, `~424px`) gets a **single `42px` header row** (agent name, centred count-free level switch, and More) without duplicate Space pills or mark buttons, a `+ New` control in the Home header, and no label-only topbar on Tasks, Settings, or agent settings; lower flat deck (`--duo-seg-bottom-h`, `~423px`) hosts an expanded contextual deck bar (`Team, Home, Tasks, Search, Settings` gear — at most one active, fine-pointer hover plus `:active` pressed feedback — Space controls, `Mark` tools, `Source` toggle), a Team/Files drawer stripped of duplicate Search/Home/Tasks/Settings controls with touch-safe `:active` row feedback, and chat (`48px` 1-row composer + `.kb-open` deck lift via `--duo-vvh`/`--duo-vvt`).

In the three open positions, use the same Team button in both sidebar forms. Keep the shared
icons in place, include the left safe area in the sidebar box and keep every touch target at
least `44px` in both dimensions. Animate the clip over `160ms` and switch in one step with
reduced motion.

See [Posture Patterns and QA Reference](./references/posture-patterns-and-qa.md) for CSS patterns, vertical budgets, and automated Playwright assertions.

## 5. Mandatory Guards

1. Include `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` in HTML `<head>`.
2. Keep `<meta name="theme-color">` and manifest `theme_color` synced dynamically to the active surface background (`#EEF2F7` light / `#0E1626` dark so Safari's side strip blends seamlessly).
3. Listen to `window.visualViewport` resize/scroll and toggle `.kb-open` (`height < innerHeight * 0.72`) to collapse `.duo-rail-bottom` while typing.
4. Scope every Duo selector strictly under `[data-duo-mode="..."]` so standard viewports stay invariant.
5. Maintain `>= 44 x 44 px` touch hit targets (`position: relative` expanded `::after` hit areas when visual icon is smaller) and respect `prefers-reduced-motion`.
