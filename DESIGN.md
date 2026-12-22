# DESIGN.md — Peers ("Soft crew")

Peers is a calm, local-first notes vault (Markdown and Emacs Org) where folders and pages can have
agents. The interface stays quiet and structured so the user's writing and the expressive soft-toy
crew characters carry the personality.

Source of truth for tokens: [`web/styles/tokens.css`](web/styles/tokens.css) (mirrored in
[`web/kit/kit.css`](web/kit/kit.css) for Space iframes).
Detailed visual & motion specifications: [`docs/design/redesign/LOOK.md`](docs/design/redesign/LOOK.md),
[`docs/design/MOTION.md`](docs/design/MOTION.md), and [`docs/design/PRODUCT.md`](docs/design/PRODUCT.md).

---

## 1. Visual Direction & Principles

- **Alabaster & obsidian paper ground:** A whisper-cool alabaster canvas (`#F4F5F7`) holds crisp
  white floating panels and cards (`#FFFFFF`) in Day; deep obsidian slate (`#0D111A`) holds elevated
  midnight cards (`#151B28`) in Night.
- **Disciplined single-accent hierarchy:** Deep ink navy (`#18233A` Day, `#F1F5F9` Night) anchors
  primary actions and selected states, paired with slate-cobalt (`#2452B8` Day, `#7CB3FF` Night) for
  links and active text, and soft tinted owner chat bubbles (`#E8EFFC` Day, `#233350` Night) so
  primary decision buttons never compete visually with sent messages.
- **Words first, dots second:** Every agent state is written in plain language; semantic color
  (`attention`, `working`, `info`, `danger`) reinforces text and never replaces it.
- **Zero-dependency native feel:** Uses system rounded/UI/monospace typefaces (`SF Pro Rounded`,
  `SF Pro Text`, `SF Mono`) with zero web-font payloads and zero HTML string parsing (`h()` DOM
  only, per `CONTRACT_TESTS #3`).

---

## 2. Color Tokens & Verified WCAG Contrast

Day tokens live on `:root`; Night tokens override on `:root[data-theme="night"]`. No hardcoded hex
colors belong outside `web/styles/tokens.css` (except intentional media/paper surfaces like PDF
pages and `<video>` backgrounds).

### Core Palette

| Token | Day | Night | Role |
| --- | --- | --- | --- |
| `--bg` | `#F4F5F7` | `#0D111A` | Window and phone canvas ground |
| `--panel` | `#FFFFFF` | `#151B28` | Sidebar, companion pane, tab bar, sheets |
| `--surface` | `#FFFFFF` | `#151B28` | Cards, inputs, popovers, menus |
| `--surface-2` | `#EAECEF` | `#1E2738` | Segmented tracks, chips, subtle counts, code blocks |
| `--hover` | `rgba(15, 23, 42, 0.045)` | `rgba(241, 245, 249, 0.06)` | Pointer hover wash |
| `--active` | `#EBF1FE` | `#212F49` | Selected row and active sidebar / rail state |
| `--text` | `#111827` | `#F1F5F9` | Primary headings and labels |
| `--text-2` | `#334155` | `#CBD5E1` | Body copy in notes, cards, and chat |
| `--muted` | `#4B5769` | `#9AA8BE` | **Lowest contrast level permitted for text** |
| `--faint` | `#6B778C` | `#6E7E99` | **Non-text only:** icons, rings, dividers, indicators |
| `--line` | `#E5E9F0` | `#232D40` | Row hairlines and subtle dividers |
| `--line-strong` | `#CBD3DF` | `#324059` | Subtle control frames and secondary dividers |
| `--input-border` | `#7E8BA0` | `#5E7296` | Search bars, inputs, selects, model pills (≥ 3.4:1 UI contrast) |
| `--field-line` | `#64748B` | `#7B8EAE` | High-clarity checkbox rings and key secondary borders (≥ 4.7:1) |
| `--accent` | `#18233A` | `#F1F5F9` | Primary buttons, active filter pills, switches |
| `--accent-contrast` | `#FFFFFF` | `#0D111A` | Foreground on `--accent` |
| `--accent-text` | `#2452B8` | `#7CB3FF` | Links, active nav text, quiet primary actions |
| `--accent-soft` | `#EBF1FE` | `#1E2D4A` | Soft tint behind active selections and tags |
| `--bubble-mine-bg` | `#E8EFFC` | `#233350` | Owner chat bubble fill |
| `--bubble-mine-fg` | `#111827` | `#F1F5F9` | Owner chat bubble text |

### Semantic States

| Token | Day | Night | Role |
| --- | --- | --- | --- |
| `--attention` / `--attention-dot` | `#A84A06` / `#EA580C` | `#FDBA74` / `#FB923C` | Agent waiting on owner / Needs you |
| `--attention-soft` | `#FFF4E8` | `rgba(251, 146, 60, 0.15)` | Soft attention surface |
| `--working` / `--working-dot` | `#047857` / `#0C8C5D` | `#34D399` / `#34D399` | Agent working / live step / success |
| `--info` / `--info-dot` | `#2563EB` / `#3B82F6` | `#7CB3FF` / `#7CB3FF` | Replied state, usage bars, focus-visible ring |
| `--danger` / `--danger-soft` | `#B91C1C` / `#FEF2F2` | `#FCA5A5` / `rgba(248, 113, 113, 0.15)` | Overdue dates, failed runs, destructive actions |
| `--success` | `#047857` | `#34D399` | Applied note / positive delta |

### Verified Contrast Pairs (WCAG 2.1 AA)

| Pair | Day Ratio | Night Ratio | Target |
| --- | --- | --- | --- |
| `--text` on `--surface` | **17.74:1** | **15.72:1** | ≥ 4.5:1 |
| `--text` on `--bg` | **16.26:1** | **17.24:1** | ≥ 4.5:1 |
| `--text-2` on `--surface` | **10.35:1** | **11.60:1** | ≥ 4.5:1 |
| `--muted` on `--surface` | **7.33:1** | **7.15:1** | ≥ 4.5:1 |
| `--muted` on `--bg` | **6.72:1** | **7.84:1** | ≥ 4.5:1 |
| `--muted` on `--surface-2` | **6.19:1** | **6.22:1** | ≥ 4.5:1 |
| `--accent-contrast` on `--accent` | **15.67:1** | **17.24:1** | ≥ 4.5:1 |
| `--accent-text` on `--surface` / `--active` | **7.06:1** / **6.24:1** | **8.00:1** / **6.22:1** | ≥ 4.5:1 |
| `--bubble-mine-fg` on `--bubble-mine-bg` | **15.36:1** | **11.54:1** | ≥ 4.5:1 |
| `--attention` on `--surface` / `--attention-soft` | **5.76:1** / **5.31:1** | **10.21:1** / — | ≥ 4.5:1 |
| `--working` on `--surface` | **5.48:1** | **8.96:1** | ≥ 4.5:1 |
| `--info` on `--surface` | **5.17:1** | **8.00:1** | ≥ 4.5:1 |
| `--danger` on `--surface` / `--danger-soft` | **6.47:1** / **5.91:1** | **9.07:1** / — | ≥ 4.5:1 |
| `--field-line` on `--surface` (non-text UI) | **4.76:1** | **5.19:1** | ≥ 3.0:1 |
| `--input-border` on `--surface` (non-text UI) | **3.45:1** | **3.55:1** | ≥ 3.0:1 |

### Crew Character Palette (Characters Only)

12 shared hues (`--hue-teal`, `--hue-indigo`, `--hue-amber`, `--hue-rose`, `--hue-green`,
`--hue-violet`, `--hue-slate`, `--hue-orange`, `--hue-red`, `--hue-sky`, `--hue-brown`,
`--hue-yellow`) assigned via distinct-color allocation (`pickDistinctColor` in `src/vault/bots.ts`)
so active agents never clash. Never use crew hues for text, buttons, borders, or backgrounds.

---

## 3. Typography

### Families

- `--font-display`: `ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, system-ui, sans-serif` — Home headline, screen titles, agent names, primary buttons, tabs.
- `--font-ui` / `--font-read`: `-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, "Segoe UI", Roboto, sans-serif` — controls, body copy, chat, and reading pages.
- `--font-mono`: `ui-monospace, "SF Mono", Menlo, Consolas, monospace` — code, file paths, OpenUI source.

### Scale

| Token | Desktop (≥ 820px) | Phone (≤ 819px) | Line Height | Weight | Use |
| --- | --- | --- | --- | --- | --- |
| `--fs-tab` | `11px` | `12px` | `1.2` | `600` | Tab bar & compact rail labels |
| `--fs-caption` | `12px` | `13px` | `1.32–1.4` | `500–600` | Meta lines, counts, timestamps, badges |
| `--fs-ui` | `14px` | `15px` | `1.35–1.45` | `400–600` | Controls, rows, menus, pills |
| `--fs-body` | `15px` | `16px` | `1.45` | `400` | Chat messages, card text, descriptions |
| `--fs-lead` | `17px` | `17px` | `1.35` | `600–700` | Card headings, section titles, phone inputs (prevents iOS zoom) |
| `--fs-read` | `17px` | `17px` | `1.6` | `400` | Note & Org reading body (`text-wrap: pretty`) |
| `--fs-h2` | `22px` | `22px` | `1.2` | `650–700` | In-page section headings (`1.29×` body on both desktop & phone) |
| `--fs-h1` | `30px` | `26px` | `1.15–1.2` | `700–800` | Screen titles (Tasks, Settings, Note title) |
| `--fs-display` | `48px` | `34px` | `1.1` | `800` | Home headline (`--fs-home-title: 34px` on desktop Home) |

**Rules:**
- Sentence case everywhere — never `text-transform: uppercase` on buttons, labels, or eyebrows.
- Maintain strict heading outline order (`h1` → `h2` → `h3` → `h4`, never skip levels).
- Apply `font-variant-numeric: tabular-nums` to counts, durations, dates, and token metrics.
- Apply `text-wrap: pretty` on body prose and settings helper paragraphs to avoid one-word stragglers on both desktop and phone.

---

## 4. Shape, Space & Responsive Layout

### Radius Scale

| Token | Value | Use |
| --- | --- | --- |
| `--r-tiny` | `6px` | Tags, keyboard hints, compact chips (< 28px tall) |
| `--r-control` | `10px` | Inputs, selects, list rows, header icon buttons, primary & secondary buttons |
| `--r-card` | `18px` | Cards on `--bg` (Home, Tasks, Settings), sidebar, page sheet, companion pane |
| `--r-sheet` | `24px` | Bottom sheets, modal dialogs, command palette |
| `--r-pill` | `999px` | Filter chips, decision pills, count badges, floating phone ask bar |

### Spacing Ladder

`--sp-1: 4px`, `--sp-2: 8px`, `--sp-3: 12px`, `--sp-4: 16px`, `--sp-5: 20px`, `--sp-6: 24px`,
`--sp-7: 32px`, `--sp-8: 48px`. Gutter between desktop panes: `--gutter: 12px`.

### Viewport & Posture Modes

- **Desktop (≥ 1181px, `duo=none`):** App rail (`64px`, or pinned tree `280px` with `36px` agent rows, `28px` file rows, scroll fade, and pinned footer rule) + centered canvas (`max-width: 1280px`, `1120px` on Tasks & Settings) + optional side-by-side companion chat (`380px`).
- **Tablet / Narrow Desktop (820px–1180px, `duo=none`):** App rail + full canvas; companion opens as a floating right drawer over a scrim (ADR 0040).
- **Phone (≤ 819px, `duo=none`):** Single-pane screen stack with 5-slot bottom tab bar (`env(safe-area-inset-bottom)`), reserved bottom dock tray for floating agent ask bar + chat launcher, modal bottom sheet for chat, compact single-row Tasks header, and `44×44px` hit areas.
- **iPhone Duo Open Sideways (`951×620`, `duo=open-horizontal`):** Persistent left icon rail with anchored corner badges and high-contrast Day/Night active rings + side-by-side Page & Companion split with close-chat control and full touch ergonomics.
- **iPhone Duo Cover (`466×678` / `678×466`):** Respects asymmetric `84pt` right cover rail; never puts controls in the top-left `174×50pt` camera/clock/status zone.

---

## 5. Core Components & Surface Hierarchy

- **Surface elevation rule (no nested cards):**
  - Cards directly on `--bg` (Home, Tasks, Settings, desktop panes) use `background: var(--surface); border-radius: var(--r-card); box-shadow: var(--shadow-card);` and **no border**.
  - Sub-sections inside an already-elevated `--panel` / `--surface` container (Note frontmatter properties, OpenUI blocks on a Page, Phone Tasks items) use clean vertical rhythm, hairline dividers (`--line`), or subtle `--surface-2` tinted grouping instead of stacked card-inside-card chrome.
- **Segmented switches (`.seg`, `.level-seg`, `.side-switch`) & section jump bars (`.settings-nav`):**
  - Recessed `--surface-2` tracks holding an elevated `--surface` active thumb with crisp subtle shadow (`--shadow-card` / light edge in Night), visually distinct from standalone buttons and filter pills.
  - Settings section navigation uses hairline-bordered underline jump links (`border-bottom: 2px solid var(--accent)` / `var(--accent-text)` in Night) so in-page scroll anchors never masquerade as filter chips.
- **Tasks rows (`.tasks-view`):**
  - Default filter is `All` so the visible count matches the sidebar badge; task titles align on a single vertical left edge while status badges (`Next` / `Waiting`) and due dates sit in trailing `.task-meta` (flush right on desktop, aligned second line under the title on phone).
  - Desktop fine-pointer row actions fade in smoothly over the trailing slot on hover/focus; phone/touch rows use a single `44×44px` `⋯` action menu button (`Postpone…`, `Change status…`, `Delete task`).
- **Interactive states & honest availability:**
  - Every focusable control keeps a visible `:focus-visible` indicator (`outline: 2px solid var(--info-dot); outline-offset: 2px;`).
  - Input, filter, search, and model-picker boundaries use `--input-border` (≥ 3.4:1) or `--field-line` (≥ 4.7:1) in both Day and Night.
  - Unavailable preferences (such as Push Notifications switches over plain HTTP) render explicitly disabled with muted state and plain-language status copy.
  - Touch targets on Phone and Duo (`@media (pointer: coarse)` / `≤ 819px` / `html[data-duo-mode]:not([data-duo-mode="none"])`) maintain at least `44×44px` interactive hit area (directly or via an invisible `::after` hit-target expansion).
- **OpenUI native blocks (`web/styles/openui.css`):**
  - Use only Peers CSS tokens (`--fs-*`, `--sp-*`, `--r-*`, semantic colors), clean bordered `Source` toggle aligned with the block header, and subtle full-border + soft-tint callouts (never thick `border-left` side-tabs).

---

## 6. Motion & Reduced Motion

- **Curves:** `--ease: cubic-bezier(0.25, 0.1, 0.25, 1)` (opacity/color), `--ease-out: cubic-bezier(0.2, 0, 0, 1)` (entrances/layout), `--ease-sheet: cubic-bezier(0.32, 0.72, 0, 1)` (iOS-aligned sheets).
- **Duration floor:** Every transition is `≥ 150ms` (150–350ms for UI feedback, 500ms for sheets).
- **Interruptible:** State toggles and sheets use CSS transitions (never non-interruptible keyframe pops); animations target only compositor-friendly `transform` and `opacity`.
- **`prefers-reduced-motion: reduce`:** Replaces motion/shimmer/pulse with static indicators or gentle `150ms` opacity fades; disables continuous sweeps and bounce/float loops.

---

## 7. Explicit Bans (Anti-Slop & Floor Guardrails)

1. **Never** use `--faint` for readable text or visible separators (`/` or `·` text); use `--muted` or stronger.
2. **Never** apply `< 0.75` `opacity` to already `--muted` text (causes WCAG AA contrast failures such as 2.9:1).
3. **Never** put `outline: none` on `:focus` / `:focus-visible` without a visible high-contrast replacement ring on the control or its enclosing box (`:focus-within`).
4. **Never** use thick `border-left` side-tab accent strips on rounded cards or callouts.
5. **Never** nest shadowed/bordered cards inside an already-framed page card.
6. **Never** use hardcoded hex colors, hardcoded `px` font sizes, or `text-transform: uppercase` outside `web/styles/tokens.css`.
7. **Never** skip heading levels (`h2` → `h4`) in rendered UI components.
8. **Never** parse vault/agent content as HTML (`innerHTML`, `DOMParser`, inline `style=` attributes); construct DOM strictly with `h()`.
9. **Never** leave CSS transitions shorter than `150ms` or leave touch controls under `44×44px` on Phone / Duo viewports.
