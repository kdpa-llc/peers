# D1 measured on 02dea30

Run `PEERS_PLAYWRIGHT=/path node scripts/ink-probe.mjs`. It starts a disposable copy of the demo vault. The sizes below are CSS pixels, rounded. The probe records the real hit test after the page listener has inserted the new frame. The first animation frame is sampled before ResizeObserver delivery.

| Engine | Form | Task / next microtask | First frame | Second and third frames |
| --- | --- | --- | --- | --- |
| Chromium | Desktop | 0 × 0, paragraph | 0 × 0, paragraph | 720 × 1569, ink |
| Chromium | Phone | 0 × 0, paragraph | 0 × 0, paragraph | 393 × 1917, ink |
| Chromium | Duo upright | 0 × 0, paragraph | 0 × 0, paragraph | 382 × 1952, ink |
| Chromium | Duo sideways | 0 × 0, paragraph | 0 × 0, paragraph | 594 × 1499, ink |
| WebKit | Desktop | 0 × 0, paragraph | 0 × 0, paragraph | 720 × 1698, ink |
| WebKit | Phone | 0 × 0, paragraph | 0 × 0, paragraph | 393 × 2045, ink |
| WebKit | Duo upright | 0 × 0, paragraph | 0 × 0, paragraph | 382 × 2080, ink |
| WebKit | Duo sideways | 0 × 0, paragraph | 0 × 0, paragraph | 594 × 1665, ink |

Pen and Eraser gave the same result. Read mode used the paragraph at every sample. Point is only available in spaces in this build.

| Surface | Task / next microtask | First frame and later |
| --- | --- | --- |
| Note pin | Absent. Its old position hits the frame or scroll pane. | 22 × 22 button. |
| Removed change bar | Absent. | 3 × 10 and takes the pointer in Read, where it fits. The bar is outside the visible left edge in the upright cover. Pen and Eraser take over the bar's hit after the SVG grows. |
| Target highlight | Hidden before a target is selected. | Hidden. When shown, it is deliberately pointer-transparent. |
| Space | The loading cover takes the pointer across the stage immediately. Its stage is 1124 × 820 on desktop, 393 × 760 on phone, 382 × 598 upright, and 594 × 371 sideways. | The iframe takes the hit when the loader leaves. After the Space ready handshake, the inside hit is the decision card in all eight engine and form combinations. |

The SVG measures its detached frame at zero and applies that measurement to its own hit area. The ResizeObserver gives it the attached frame's dimensions after the first animation frame callback.

## Three redraws for each file edit

Three real edits in each engine produced nine distinct replacements in each. The first, second and third replacements followed the live file event by 129–135, 157–166 and 348–356 ms in Chromium. In WebKit the ranges were 128–131, 154–164 and 339–341 ms.

1. `file.changed` calls `refreshPage()` after 120 ms, and `openPage()` sets the updated page and its notes.
2. `bots.changed` calls `loadBotsSoon()`, which calls `loadState()` after 150 ms. The store flush contains state keys such as users and layout beyond those the page listener can update without replacing the body.
3. The first page refresh calls `markSeen()`. `seen.changed` resets the tree timer to 200 ms. `loadTree()` then sets tree data and keys outside the page listener's small-update list, including `fronts`, `readonly` and `changed`.

The latter two were redraws with the same content hash. D1 leaves these subscriptions and broadcasts in place.

## With D1

The rightmost column of the first table is now the result at **all five samples** for Pen and Eraser, in both engines and all four forms. In Read those same full-size SVGs still let the paragraph take the pointer. Pins and change bars have their positions when the render returns. The visible removed bars take the pointer in Read from the first sample.

WebKit sometimes returns the scroll pane at a phone or cover pin's center after observer delivery. This occurs on both versions, with the pin in the DOM at its usual position. The space still uses its loading cover followed by the iframe and the card. The target highlight remains pointer-transparent.

## Stroke replay

`node scripts/ink-strokes.mjs` checks a fresh redraw each time on the sideways cover. It samples the browser's actual hit target and runs the Pen handler with mouse and touch pointer events. It verifies the sheet, the target highlight and both ends of the displayed path. The test supplies capture for the synthetic pointer and runs the application’s 700 ms stroke grouping callback immediately.

| Engine | Pointer | Same task | +1 ms | +2 ms | +4 ms | +8 ms | +16 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium | Mouse | 100 | 100 | 100 | 100 | 100 | 100 |
| Chromium | Touch | 100 | 100 | 100 | 100 | 100 | 100 |
| WebKit | Mouse | 100 | 100 | 100 | 100 | 100 | 100 |
| WebKit | Touch | 100 | 100 | 100 | 100 | 100 | 100 |

Every cell is out of 100. Requested delays are timer inputs. On this run the latest callback was 23 ms in Chromium and 27 ms in WebKit.

## Picture comparison

Run `node scripts/ink-compare.mjs <checkout of 02dea30> <screenshot directory>`. The demo starts with the same fixture files in both versions. Capture waits for the fonts and real image and PDF state, with browser scrollbars and motion held still. Chromium uses sRGB and disables partial raster to keep the baseline control repeatable.

| Engine | Screens | Pixels per comparison | Baseline twice | D1 against baseline |
| --- | ---: | ---: | ---: | ---: |
| Chromium | 17 | 7,579,036 | 0 changed | 0 changed |
| WebKit | 17 | 7,579,036 | 0 changed | 0 changed |

This covers a held and then released image, a note scrolled to the end, an inked PDF, desktop width changes, cover rotation and the target highlight from a new arrow. Mark, pin, highlight and scrolling geometry match. The SVG itself tracks fractional frame sizes, where the old width and height were integer scroll dimensions. A tap, double-click selection and link navigation also work with commenting off in each form.

## Journey regression

The comment journey checks 20 first strokes, half mouse and half touch, immediately after note replacements. It uses the same stroke replay as the timing sweep. For an isolated run use `node scripts/ink-strokes.mjs . 22504 --journey 5`.

Five consecutive runs passed in each engine. The Chromium stage took 88–132 ms and the WebKit stage took 323–365 ms. With the same stage pointed at `02dea30`, both failed on stroke 1 because its pointer down hit the paragraph.
