# Files scroll position across the phone breakpoint

The isolated sidebar stage ran 12 times beside browser load. WebKit lost the
Files scroll position in eight runs, four at 1,440 px and four at 1,000 px.
The stage printed `Files keeps 800px of scroll across 820px and back (phone 0, desktop 0)`.

The probe added timestamps at the existing pre-resize check, the app's scroll
listener, and the move and restore in [the tree pane](../web/ui/tree.ts). In a
1,440 px failure it saw this sequence:

| Elapsed from the pre-resize check | Event | Visible scroll top | Saved Files scroll top |
| ---: | --- | ---: | ---: |
| 0 ms | Check confirms the list is scrolled before resizing | 800 px | |
| 21 ms | WebKit delivers a scroll event after the old pane's scroll range drops to zero | 0 px | 800 px before the listener writes |
| 22 ms | The app prepares to move the list to the phone pane | 0 px | 0 px |
| 41 ms | The app restores the saved position in the phone pane | 0 px | 0 px |

At 1,000 px the same sequence took 25 ms to reach the zero event. The list had
800 px both in the browser and in the app's saved position before crossing the
breakpoint. The app overwrites its saved position with a transient layout
value from the old pane. The journey still asserts 800 px at both destinations.
