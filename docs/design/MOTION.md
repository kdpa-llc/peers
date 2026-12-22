# Motion

What moves in Peers, and how. PRODUCT.md §10.5 sets the rules: nothing pops, fades take at least
150 ms on `cubic-bezier(0.25, 0.1, 0.25, 1)` (`--ease`), tab switches are instant, and Reduce
Motion turns travel into a short fade. Each entry below is what the code and the checks follow.

```yaml
id: toast
trigger: a confirmation or error (showToast)
mechanism: css-transition; @starting-style for the entrance, .out for the exit
elements:
  desktop_toast: {from: {alpha: 0, y: 8px}, to: {alpha: 1, y: 0}, ms: 200, ease: --ease}
  desktop_exit:  {to: {alpha: 0, y: 6px}, ms: 160, ease: --ease}
  phone_toast:   {from: {alpha: 0, y: -8px}, to: {alpha: 1, y: 0}, ms: 200, ease: --ease}
  phone_exit:    {to: {alpha: 0, y: -6px}, ms: 160, ease: --ease}
choreography: >
  on desktop the stack is anchored near the bottom and toasts enter from below; on the phone
  (max-width 819 px) the stack is anchored to the top under the safe area and toasts enter from
  above so they never cover the dock
limits: one live toast at a time; a newer toast sends the previous one out
interrupt: a toast already leaving is not brought back
removed: on transitionend; the 3.5 s (6 s error, 7 s with an action) timer only starts the exit
reduced_motion: opacity only, 150 ms, no travel on desktop or phone
never:
  - removed while visible
  - two toasts overlapping
```

```yaml
id: content.enter
trigger: a page, Home, Tasks, Settings or an agent's settings becomes ready for a new route
mechanism: one-shot css animation (.enter on the first child of the page scroller)
elements:
  content: {from: {alpha: 0, y: 4px}, to: {alpha: 1, y: 0}, ms: 180, ease: --ease}
ready: the page's data has arrived; before that a placeholder the size of a page shows, never the previous page
interrupt: scrolling into a note ends its entrance immediately to keep the reading position stable. A new route replaces the content and fades on its own.
never:
  - fades again on a live update of the same route
  - a cross-fade of two pages (only the new one fades in, over the plain background)
  - app pages (their frame loads on its own)
reduced_motion: opacity only, 150 ms
```

```yaml
id: popover, menu, palette, modal, scrim
trigger: open
mechanism: css animation pop-in (scrim and phone palette use fade-in)
elements:
  surface: {from: {alpha: 0, scale: 0.98}, to: {alpha: 1, scale: 1}, ms: 160 (menus 150), ease: --ease-out}
  scrim:   {from: {alpha: 0}, to: {alpha: 1}, ms: 150, ease: --ease}
  phone_palette: {from: {alpha: 0}, to: {alpha: 1}, ms: 150, ease: --ease}
reduced_motion: opacity only, 150 ms
```

```yaml
id: working, skeleton
mechanism: css animation pulse (opacity 1 -> 0.35 -> 1, 1.6 s loop) on .pin.working; skeleton bars use shimmer below
reduced_motion: none (static)
```

```yaml
id: shimmer
trigger: loading placeholders (.skeleton .bar::after across boot, Home, Tasks, Pages, Spaces, Chat, Trail, Sources, Settings, and modals)
mechanism: css animation shimmer-sweep (transform translateX(-100%) -> translateX(100%), 1.6 s --ease loop) with 80 ms stagger per bar
elements:
  sheen: {from: {x: -100%}, to: {x: 100%}, ms: 1600, ease: --ease, stagger: 80ms}
reduced_motion: none (static --shimmer-base bars; pseudo-element hidden)
never:
  - animating layout properties or opacity
```

```yaml
id: shimmer.text
trigger: live status labels (.shimmer-text, .shimmer-text.working on Working now, Chat thinking/writing/sending, Space loading, Server starting, Sign-in status, Offline banner)
mechanism: css animation shimmer-text (background-position 120% 0 -> -120% 0, 2.2 s linear loop) over clipped linear-gradient (--muted or --working to --shimmer-glint)
elements:
  glint: {from: {background-position: 120% 0}, to: {background-position: -120% 0}, ms: 2200, ease: linear}
reduced_motion: none (solid --muted or --working text)
never:
  - animating opacity
```

```yaml
id: progress
trigger: indeterminate work in progress (.progress-bar::after, .progress-bar.working::after on Home working cards, Chat live bar, and Space/App loading overlay)
mechanism: css animation progress-slide (transform translateX(-120%) -> translateX(300%), 1.8 s --ease loop) inside a 2 px track
elements:
  bar: {from: {x: -120%}, to: {x: 300%}, ms: 1800, ease: --ease}
reduced_motion: none (static full-width bar at opacity 0.45)
never:
  - animating width or layout properties
```

```yaml
id: spinner
trigger: inline async actions and connection state (.spinner inside .btn.is-loading, .app-chip.server.starting, and .conn-banner)
mechanism: css animation spin (transform rotate(0) -> rotate(360deg), 750 ms linear loop)
elements:
  ring: {from: {rotate: 0deg}, to: {rotate: 360deg}, ms: 750, ease: linear}
reduced_motion: none (static ring at opacity 0.65)
never:
  - shifting button dimensions or dropping tap targets below 44 x 44 px
```

```yaml
id: app.loading
trigger: Space or Vault app frame finishes loading (.app-loading.done)
mechanism: css-transition on opacity (1 -> 0, 180 ms --ease) with pointer-events none
elements:
  overlay: {from: {alpha: 1}, to: {alpha: 0}, ms: 180, ease: --ease}
removed: on transitionend (or immediately under Reduce Motion; 4 s safety timeout)
reduced_motion: none (removed immediately)
never:
  - blocking frame clicks after load
```

```yaml
id: tabbar.indicator
trigger: switching tabs in the phone bottom tab bar
mechanism: css-transition on .tabbar button::before (opacity 0 -> 1)
elements:
  pill: {from: {alpha: 0}, to: {alpha: 1}, ms: 150, ease: --ease}
choreography: the active tab's --active pill fades in on the new tab; it does not slide
reduced_motion: none (instant)
never:
  - sliding the pill between tabs
```

```yaml
id: dock.mode
trigger: tapping Mark or closing marking mode in the phone page dock
mechanism: css-transition on .dock-group (.dock-read and .dock-mark stacked in one grid cell)
elements:
  groups: {from: {alpha: 0}, to: {alpha: 1}, ms: 150, ease: --ease}
choreography: the two dock states cross-fade in place; the dock height does not change
reduced_motion: opacity only, 150 ms (no travel)
never:
  - changing the dock height during the switch
```

```yaml
id: sidebar.switch
trigger: switching between Agents and Files in the sidebar segmented control
mechanism: none
choreography: the list swaps at once, as tab switches do
reduced_motion: none
```

```yaml
id: agent.files
trigger: selecting an agent in the Agents view
mechanism: none
choreography: the nested files under the selected agent appear at once
reduced_motion: none
```

```yaml
id: page.flash
trigger: jumping to a task's line on a page (scrollToLine)
mechanism: one-shot css animation line-flash on .page-body .flash
elements:
  line: {from: {background: --accent-soft}, to: {background: transparent}, ms: 1200, ease: --ease}
removed: on animationend
reduced_motion: none (static)
never:
  - travel or layout shift
```

```yaml
id: sidebar.drawer
trigger: opening or closing the sidebar overlay on tablet widths (820 to 1180 px)
mechanism: css-transition on .tree-pane (transform translateX(-105%) -> none)
elements:
  drawer: {from: {x: -105%}, to: {x: 0}, ms: 220, ease: --ease-out}
reduced_motion: none (instant)
```

```yaml
id: controls
trigger: small control state changes (.send-btn, .switch, .conv-current .conv-caret, .pin hover)
mechanism: css-transition
elements:
  send_btn:   {props: [background-color, color], ms: 150, ease: --ease}
  switch:     {props: [background, transform], ms: 150, ease: --ease}
  conv_caret: {props: [transform], ms: 160, ease: --ease}
  pin:        {props: [transform], ms: 150, ease: --ease}
reduced_motion: none for transform transitions (.switch, .switch::after, .conv-caret, .pin); colour-only transitions have no travel
```

```yaml
id: space.pick
trigger: hovering a card inside a space while comment mode is active (html.pk-commenting .pk-card.pk-picked)
mechanism: css-transition on outline-color in web/kit/kit.css
elements:
  outline: {from: {outline-color: transparent}, to: {outline-color: --accent}, ms: 150, ease: --ease}
choreography: the 2 px card outline fades in over 150 ms with no layout shift or movement
reduced_motion: none (instant)
never:
  - shifting the card or changing its size
```

```yaml
id: trail.open
trigger: clicking a card's "from ..." label to open "Where this comes from" in the right pane
mechanism: none
choreography: the right pane swaps immediately to the temporary trail view while keeping the Chat tab selected, as tab switches do
reduced_motion: none
```

```yaml
id: rooms.sheets
trigger: opening New or narrow task details in the opt-in design
mechanism: css-transition with @starting-style, completed by finishAfterSheetExit
elements:
  new_phone: {from: {y: 100%}, to: {y: 0}, enter_ms: 500, exit_ms: 350, ease: --ease-sheet}
  new_dialog: {from: {y: 8px, alpha: 0}, to: {y: 0, alpha: 1}, enter_ms: 160, exit_ms: 150, ease: --ease}
  task_details: {from: {y: 100%}, to: {y: 0}, enter_ms: 200, exit_ms: 200, ease: --ease-sheet}
  scrim: fade with New or over 180 ms for task details
interrupt: >
  Disable the sheet and blur its controls when dismissal begins. Keep the app inert
  through the exit. Reopening New cancels the pending removal. A confirmed action
  can replace the sheet immediately without touching the next overlay.
removed: >
  After the actual exit transitions settle, with the shared fallback for a lost event.
  Return focus to the opener or its replacement after the task list redraws.
reduced_motion: opacity only, 150 ms on --ease for both the sheet and scrim
never:
  - saving a note or completing a task with a second key during dismissal
  - leaving the underlying rail or task shortcuts active while a sheet is open
```

```yaml
id: chat.sheet
trigger: opening the chat from a page on the phone (screen="chat", chatFrom="page")
mechanism: css-transition; @starting-style for the entrance, .sheet-out for the exit, pointer capture on the grabber and header for dragging
elements:
  sheet_enter: {from: {y: 100%, alpha: 1}, to: {y: 0, alpha: 1}, ms: 500, ease: --ease-sheet}
  sheet_exit:  {to: {y: 100%, alpha: 1}, ms: 350, ease: --ease-sheet}
  scrim_enter: {from: {alpha: 0}, to: {alpha: 1}, ms: 500, ease: --ease-sheet}
  scrim_exit:  {to: {alpha: 0}, ms: 350, ease: --ease-sheet}
choreography: >
  on the phone (max-width 819 px), when chat opens from a page the page stays visible behind a
  scrim and the chat rises to 72 dvh with --r-sheet top corners; the sheet stays opaque in every
  frame; setting localStorage["peers.slowMotion"] = "1" multiplies the sheet durations by 10 via
  a class on html and a CSS variable for review
gesture: >
  dragging the grabber (.grab) or header follows the finger with transition disabled and never
  moves above 0; release closes when dragged past 25% of the sheet height or faster than
  0.5 px/ms, otherwise returns to 0 with the transition on; dragging never starts from the
  scrolling message list; closing through history is not used (the sheet is not an address), so
  the system edge-swipe back gesture leaves the page
interrupt: >
  closing during the entrance (tapping the scrim, pressing Escape, tapping Back, or dragging)
  turns the CSS transform transition around from its current position without jumping; catching
  a closing sheet cancels the exit and follows the finger
removed: screen returns to "page" on transitionend of the sheet's transform (opacity under Reduce Motion); never a setTimeout
reduced_motion: sheet and scrim fade over 150 ms on --ease with no travel; dragging still closes
never:
  - fading the sheet's opacity during normal travel (opaque in every frame)
  - using keyframes or setTimeout for the entrance or exit
  - starting a drag from the scrolling message list
  - pushing a history entry for the sheet
  - flashing the page pane or showing full-screen chat alongside the sheet
```

```yaml
id: panel.peek
trigger: opening or closing the peeking team panel in ordinary mode (html[data-duo-mode="none"], >= 820 px)
mechanism: css-transition on .tree-pane (transform, opacity, visibility)
elements:
  enter: {from: {x: "calc(-1 * var(--tree-w) - var(--gutter))", alpha: 0}, to: {x: 0, alpha: 1}, ms: 200, ease: --ease-out}
  exit:  {to: {x: "calc(-1 * var(--tree-w) - var(--gutter))", alpha: 0}, ms: 150, ease: --ease-out}
choreography: >
  the panel slides out from behind the 64 px left rail over the canvas without shifting the canvas
  or darkening the page; it closes on Escape, on an outside click, or when a file or agent is picked
reduced_motion: opacity only over 150 ms on --ease with no movement
never:
  - shifting the canvas when peeking or closing
  - animating layout properties
```

```yaml
id: pane.appear
trigger: pinning the team panel (.panel-pinned > .tree-pane) or opening the companion (.companion-open > .bot-pane) in ordinary mode
mechanism: one-shot css animation pane-fade-in (opacity 0 -> 1)
elements:
  pane: {from: {alpha: 0}, to: {alpha: 1}, ms: 150, ease: --ease-out}
choreography: the root grid changes tracks in one frame and the newly opened column fades in without sliding
reduced_motion: opacity only over 150 ms on --ease with no movement
never:
  - sliding the column or transitioning grid track widths
```

```yaml
id: companion.tablet-drawer
trigger: opening the companion in ordinary mode from 820 to 1180 px
mechanism: CSS transform transition with a starting style on the fixed drawer
elements: drawer enters from one spacing step to the right over the dimmed canvas
timing: 160 ms, --ease-out
choreography: the scrim and inert canvas apply immediately, and the conversation stays mounted on resize
interruption: closing or changing form clears the drawer immediately
gesture: scrim tap, Close or Escape dismisses
reduce_motion: instant
never: animate layout, narrow the canvas for the drawer, or put the drawer above the Team peek
```

```yaml
id: companion.dock
trigger: showing or hiding button.companion-dock (.has-dock) on an agent's pages while the companion is closed
mechanism: css-transition on opacity and delayed visibility
elements:
  dock: {from: {alpha: 0}, to: {alpha: 1}, ms: 150, ease: --ease}
choreography: floats at the bottom centre of the canvas with --shadow-pop and fades in place without movement
reduced_motion: opacity only over 150 ms on --ease with no movement
never:
  - showing on Home, Tasks, Settings, phone, or Duo modes
```
