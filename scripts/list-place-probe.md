# Sidebar scroll probe

Run from the checkout with the external Playwright install. Each run serves a copy of the demo vault on port 27501. The list fixtures use 120 agents and 80 extra files. The desktop probe uses the journey's clicks, viewport changes and animation frames. The Duo probe changes the viewport, safe areas, orientation and segments on the same page.

```sh
export PEERS_PLAYWRIGHT=/path/to/playwright
node scripts/list-place-probe.mjs --runs 50
node scripts/list-place-probe.mjs --phase details
node scripts/list-place-probe.mjs --phase journey --engine webkit --runs 30
node scripts/list-place-probe.mjs --phase pictures --shots /tmp/p1-before
node scripts/list-place-probe.mjs --phase pictures --shots /tmp/p1-repeat --compare /tmp/p1-before
```

## Before the fix, on e9a289c

Each cell shows losses on the way out and back, out of 50 trips.

| Trip | Chromium Team | Chromium Files | WebKit Team | WebKit Files |
| --- | ---: | ---: | ---: | ---: |
| 1,440 to 819 to 820 | 0 / 0 | 0 / 0 | 33 / 33 | 29 / 29 |
| 1,000 to 819 to 820 | 0 / 0 | 0 / 0 | 42 / 42 | 32 / 32 |
| Cover upright and open upright | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Cover sideways and open sideways | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Cover upright and cover sideways | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Open upright and open sideways | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Cover upright and Book | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Open sideways and L-Mode | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

All 136 failed trips had one scroll event from the old rail before the move. In a 1,440 px Files failure the rail was at 800 with 4,117 px of range before resize. At 51 ms the scroll event reported top 0, height 4,840 and range 0. The list moved at 69 ms. Both destinations reported 0.

The app recorded the browser's 0 while the old rail still had height but no scroll range. The move then restored that value in the phone pane and on the return to the rail.

The journey step passed 27 of 30 WebKit runs beside a second page doing layout work. Files lost its place twice from 1,000 px and once from 1,440 px. Team kept its place in all 60 width checks.

Both lists kept 800 px through a redraw, opening and closing a peek, and showing and hiding the cover keyboard in both browsers. A closed peek had no list box. Changing the pinned width from 240 to 360 px kept Files at 800 px. Closing the test folder clamped Files to 679 px, and applying Needs you clamped Team to 0. All eight orders of switching lists and crossing the breakpoint failed to keep independent places in each browser.

| Other screen | Chromium, at 819 and back | WebKit, at 819 and back |
| --- | --- | --- |
| Home | 300 → 253 → 225 | 300 → 0 → 0 |
| Note | 300 → 300 → 300 | 300 → 300 → 300 |
| Chat | 300 → 1,777 → 0 | 300 → 1,777 → 0 |
| Needs | Home card and Team filter | Home card and Team filter |
| Command bar | 300 → 303 → 300 | 300 → 300 → 297 |

Home, notes and chats read the live position when they redraw. The command bar scrolls the active result into view. The sidebar alone saves the position from a scroll event and restores that saved value after moving the list.

The frame sampler saw one shown frame at 0 on each leg, even when the base ultimately restored 800. The repeat picture run matched 41 of 44 captures after waiting for the crew masks to decode. A third run showed that Chromium can vary around small shapes on the same code.

## After the fix

Across the independent captures, all 44 browser and form combinations had a pixel-identical pair from before and after the fix. A single capture pass can vary even between runs of the same commit, so the comparison used repeat captures.

All eight shown frames in the first Chromium crossing and all nine in the first WebKit crossing were at 800 px. Both browsers put the selected agent and the file opened with Reveal in Files into view.

In each browser, both lists kept 300 px and a wheel scroll back to the top. Files stayed at 679 px through a resize after the folder closed and when it opened again. Team stayed at 0 after turning Needs you on, resizing and turning it off. All eight orders of switching between lists and crossing the breakpoint kept Agents at 400 px and Files at 800 px.

The journey step passed 30 of 30 WebKit runs with the same second page doing layout work, up from 27 of 30 on the base.
