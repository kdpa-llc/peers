# W1 crew picture measurements

From the repository root, run:

```sh
PEERS_PLAYWRIGHT=/path/to/playwright node scripts/crew-request-probe.mjs
```

The probe starts a scripted copy of the demo vault. Its proxy counts completed PNG HTTP
responses. The added service worker listener counts fetch events, including cache hits. The
probe checks that the selected screen actually replaces its face element on every update.
Changes originate in the client store, except for the live minute, which sends ten turns to
the vault's agent at six-second intervals and counts Home header replacements. Sidebar counts
include requests elsewhere on the same page as the sidebar redraw.

## Start revision `8f94e30`

Totals for 20 forced redraws of each screen. Each pair is HTTP responses / worker fetch events.

| Browser | Worker | Home | Narrow sidebar | Wide sidebar | Team tab | Conversation |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| WebKit | Blocked | 320 / 0 | 479 / 0 | 440 / 0 | 280 / 0 | 0 / 0 |
| WebKit | Controlling | 0 / 360 | 0 / 480 | 0 / 440 | 0 / 280 | 0 / 0 |
| Chromium | Blocked | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Chromium | Controlling | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

WebKit without the worker averaged 16 HTTP responses per Home redraw. All 320 were
HTTP 200, with 16,461,280 bytes of PNG payload and zero 304 responses. With the worker,
WebKit averaged 18 fetch events per redraw. Both browsers matched their first still
crop in all 20 Home samples, with and without the worker. The probe captures after
the redraw and two animation callbacks. It can miss a frame that has already passed.

The worker recorded WebKit fetching the same crew pictures as `no-cors/include/image`
and `cors/same-origin/image`. Removing either CSS use left zero redraw requests in
the reviewer's controlled comparison. Removing the warm row left all 160 requests.
The test establishes the two fetch modes and their association with the repeated loads.
It does not identify which internal WebKit cache evicts a response.

| Browser | Worker | Home redraws in one minute | HTTP responses | Worker fetches | PNG bytes over HTTP |
| --- | --- | ---: | ---: | ---: | ---: |
| WebKit | Blocked | 40 | 716 | 0 | 36,318,266 |
| WebKit | Controlling | 38 | 0 | 685 | 0 |
| Chromium | Blocked | 40 | 0 | 0 | 0 |
| Chromium | Controlling | 40 | 0 | 0 | 0 |

Cold pair with the worker blocked cost 66 requests in WebKit and 18 in Chromium.
With installation and one controlled reload included, the totals were 89 HTTP responses
and 107 worker fetch events in WebKit, and 36 HTTP responses and 18 worker fetch events
in Chromium. The copied review probe also found zero requests at rest in either browser.

The journey counts requests for the original PNG paths. It cannot see repeated reads
of a local object URL. In the WebKit review, sharing one object URL between the image
and mask still made zero PNG requests. It took 2,943 ms for 100 redraws, compared with
1,656 ms with separate URLs.
