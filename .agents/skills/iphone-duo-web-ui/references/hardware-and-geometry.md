# iPhone Duo Hardware Metrics & Runtime Detection

Reference specifications and detection adapters for Apple iPhone Duo and Safari 27.1+.

## 1. Display Specifications

### Outer (Cover) Display — 5.4" All-Screen OLED
- **Physical resolution:** `1398 x 2034` px at `460 ppi` (`@3x`), `84.1 mm` closed chassis width.
- **Logical points (portrait):** `466 x 678` pt (`1:1.45` squat passport ratio).
- **Logical points (landscape):** `678 x 466` pt (`1.45:1`).
- **Asymmetric corner radii (portrait):**
  - Left hinge spine edge (top-left & bottom-left): `8 pt`.
  - Right free outer edge (top-right & bottom-right): `59 pt`.
- **Standalone PWA natural safe areas (portrait):**
  - `safe-area-inset-top`: `0 pt`
  - `safe-area-inset-right`: `84 pt`
  - `safe-area-inset-bottom`: `34 pt` (home indicator)
  - `safe-area-inset-left`: `0 pt`
- **Active content width beside `84 pt` rail:** `466 - 84 = 382 pt`.
- **Safari 27.1 default browser viewport:**
  - Portrait: `382 x 580` px SVH (`382 x 618` px LVH). Safari places system UI in the external `84 pt` strip tinted by the page background / `theme-color`.
  - Landscape: `594 x 368` px SVH (`594 x 406` px LVH).

### Inner (Unfolded) Display — 7.6" OLED
- **Safari Open Vertical:** `669 x 867` px SVH (`669 x 902` px LVH); standalone PWA `626 x 890` px.
- **Safari Open Horizontal:** `951 x 585` px SVH (`951 x 620` px LVH); standalone PWA `890 x 626` px.
- **Folded Book (`horizontal-viewport-segments: 2`):** Left + Right segments (`~464 + 464` px) separated by a `~20-24 px` center hinge.
- **Folded L-Mode (`vertical-viewport-segments: 2`):** Top upright viewer (`~424 px`) + bottom flat control deck (`~423 px`) separated by a `~20 px` horizontal hinge.

---

## 2. Asymmetric Cover-Rail Top-to-Bottom Map (`466 x 678`)

```text
  8pt ┌───────────────────────────────────────┬─────────┐ 59pt corner
      │ top: 0pt                              │  ● Cam  │ y ~ 16-48pt
      │ left: 0pt                             │  [🛏]   │ y ~ 77-88pt (Focus)
      │                                       │  5:25   │ y ~ 99-110pt
      │                                       │  (Status│ y ~ 118-170pt
      │                                       │   Ring) │
      │                                       ├ ─ ─ ─ ─ ┤ y = 188pt clearance
      │       382 pt Primary Content          │ ( + )   │ 46x46 circle actions
      │       (Root headers: Search + ⚙ gear; │ (face)  │ (y >= 188pt; 132pt land)
      │        Search: 1 tap root, 2 taps off │         │
      │        root; Rooms phone Team/Files;  │   Gap   │ Dynamic Island room
      │        overlays inside 0..382pt;      │         │
      │        no bottom tabbar/dock)         │ ┌─────┐ │ y ~ 410-632pt
      │                                       │ │ Nav │ │ 4-icon thumb capsule
      │                                       │ └─────┘ │ (Home/Team/Tasks/Files;
      │                  ───                  ├─────────┤  <= 1 selected)
  8pt └───────────────────────────────────────┴─────────┘ 59pt  y = 634pt (44/152)
```

### Fixed Icon & Specificity Rules
- **Top Fixed Stack & Clearance:** Camera (`16–48pt`) -> optional Focus icon (`77–88pt`) -> Clock (`99–110pt`) -> 3-in-1 Liquid Glass Circular Status Ring (outer battery arc + percentage, central Wi-Fi, 4 bottom cellular dots ending at **`y ≈ 170pt`**). Start interactive cover-rail buttons at **`188pt`** in portrait (`132pt` in cover landscape).
- **Circular Rail Button Specificity Guard:** Mobile stylesheets often set `.tabbar button { min-height: 60px }`, `.tabbar button svg { width: 24px; height: 24px }`, and `.tabbar button::before` pill backgrounds. Beat those rules with higher specificity (`.app .tabbar .rail-btn { flex: none; width: 46px; height: 46px; min-height: 46px; max-height: 46px; }`, `::before { display: none }`) so circular buttons never stretch into ovals.
- **Rail-Contained Overlays (`position: fixed`):** When `coverRail !== "none"`, offset `.scrim`, `.chat-scrim`, full-screen Search (`.palette`), `.menu.sheet`, `.model-pop`, `.popover`, `.pair-screen`, centered `.modal` / `.toasts`, and JS `openMenu()` coordinates away from `--duo-rail-w` so overlays stay inside the `382pt` (`594pt` landscape) content pane and the rail remains visible and clickable.
- **Rotation Symmetry & Split View Safety:** Never compute width as `innerWidth - safeInsetLeft * 2`, and always guard against Inner Split View panes (`screenWidth/Height >= 820`) plus `180°`/`270°` clearance inversion:
  - Read `window.screen.width`/`height` and `screen.orientation.angle`.
  - When max(`screenWidth`, `screenHeight`) `>= 820`, `coverRail` is `"none"` (so `464x620` / `385x609` Inner Split View never draws a false cover rail).
  - If `safeArea.right >= 48` or `safeArea.left >= 48`: match `data-duo-rail` to the inset side, flipping top/bottom clearances when `orientationAngle === 180` (portrait `top: 44, bottom: 188`) or `orientationAngle === 270` (landscape `top: 24, bottom: 132`).
  - Else if `max(screenWidth, screenHeight) < 820` and (`mode === "closed-portrait" && width >= 456 && height >= 660` or `mode === "closed-landscape" && width >= 660 && height >= 456`): default `"right"`, `84px`.
  - Else (`382x580-618`, `594x368-406` Safari constrained, or Split View): `"none"`, `0px`.

---

## 3. Live CSS `env()` Probe & Standalone Detection

Browsers do not expose `env(safe-area-inset-*)` directly to JS. Measure them with a single lazily-created fixed probe element:

```ts
let safeAreaProbe: HTMLElement | null = null;

export function readSafeAreaInsets(): { top: number; right: number; bottom: number; left: number } {
  if (typeof document === "undefined" || !document.documentElement) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  if (!safeAreaProbe || !safeAreaProbe.isConnected) {
    safeAreaProbe = document.createElement("div");
    safeAreaProbe.setAttribute("aria-hidden", "true");
    safeAreaProbe.style.cssText =
      "position:fixed;inset:0;width:0;height:0;visibility:hidden;pointer-events:none;z-index:-1;" +
      "padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) " +
      "env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);";
    document.documentElement.appendChild(safeAreaProbe);
  }
  const cs = getComputedStyle(safeAreaProbe);
  const px = (v: string): number => {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  return {
    top: px(cs.paddingTop),
    right: px(cs.paddingRight),
    bottom: px(cs.paddingBottom),
    left: px(cs.paddingLeft),
  };
}
```

Watch both resize/orientation events and standalone/foldable media queries:
- `"(display-mode: standalone)"`
- `"(device-posture: folded)"`
- `"(horizontal-viewport-segments: 2)"`
- `"(vertical-viewport-segments: 2)"`
- `"(pointer: coarse)"`

Sync keyboard visibility on small cover displays via `window.visualViewport`:

```ts
export function watchCoverKeyboard(root: HTMLElement): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  const update = (): void => {
    const open = window.innerHeight > 0 && vv.height < window.innerHeight * 0.72;
    root.classList.toggle("kb-open", open);
  };
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  update();
  return () => {
    vv.removeEventListener("resize", update);
    vv.removeEventListener("scroll", update);
  };
}
```
