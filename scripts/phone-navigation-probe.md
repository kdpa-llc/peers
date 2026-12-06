# WebKit phone search navigation

This probe runs the whole J2 journey against temporary demo data. It records only
the fixture's paths and timestamps. Keep each run and its companion on different
ports.

```sh
export PEERS_PLAYWRIGHT=/path/to/playwright
export NODE_OPTIONS="--import=$(pwd)/scripts/phone-navigation-probe.mjs"
export PEERS_TEST_PORT=24500
export PEERS_NAV_TRACE=/tmp/peers-phone-navigation.jsonl
npm run test:e2e -- --shots /tmp/peers-phone-navigation-shots
```

Reserve 25 consecutive ports starting at `PEERS_TEST_PORT` for a run. Set
`PEERS_NAV_PORT_LEASES` to an empty temporary directory shared by the run's fixture
processes if running several of them at once. The probe uses the existing 30 s
navigation deadline. It observes the WebKit navigation command and events in the
test runner, the HTTP request and first socket write in the local fixture, and
the commit in the browser. The server records active requests by path, sockets
that have accepted no requests, and event loop delay at one-second intervals.
The first socket write timestamp measures the handoff from Node to the socket.
The browser response event records receipt separately.

The W1 scratch merge is `6ee0f92`, with `e09df35` merged into `d4f347d`. It
keeps the J2 journey identical on both sides so W1's additional redraw test
does not change the comparison. The application code in the scratch merge
contains W1. Every run was beside another full journey or a tap check.

## Where the navigation waited

All times below start at `page.goto`. The old context close and the old stream
close are measured separately.

| Full journey | WebKit request event | New socket accepted | Server received `/` | First socket write | Commit or timeout |
| --- | ---: | ---: | ---: | ---: | ---: |
| Base 01 | 4 ms | 11,356 ms | 12,291 ms | 12,291 ms | 12,451 ms |
| Base 03 | 27 ms | None | None | None | 30,035 ms timeout |
| Base 04 | 3 ms | 24,502 ms | 26,598 ms | 26,598 ms | 26,778 ms |
| Base 08 | 15 ms | 22,704 ms | 23,812 ms | 23,813 ms | 23,993 ms |
| Base 10 | 15 ms | None | None | None | 30,007 ms timeout |

Both timeout runs failed with `page.goto: Timeout 30000ms exceeded` while
waiting for commit. In both, the server stayed at two active
`/api/events` streams from the desktop and old phone, with no accepted socket
waiting for a request. The largest sampled event loop delays were 40 and 43 ms.
An independent HTTP request after each timeout got a 200 in 47 and 6 ms.
In the three slow successes, the server's first write followed receipt by
0, 0, and 1 ms respectively.

The old contexts had reported 50,408 to 50,429 requests for `/web/crew/`.
WebKit had reported no completion for 40,303 to 46,333 of them when close began.
The server logged only 4,084 to 10,131 phone crew requests across those runs, and
already had zero phone crew requests in flight at the handoff. The Playwright
context close returned in 52 to 283 ms. The old event stream ended 13.18 to
32.01 seconds after close began. In each slow success it closed within 2 ms of
the new document reaching the server.

Base 08 showed five old sockets in WebKit's network process in `CLOSE_WAIT`.
Their receive queues held 221,376 bytes five seconds after `goto` and 133,025
bytes at 15 seconds. In Base 10 the old sockets still held 105,880 bytes at
25 seconds. In both, the sockets belonged to the previous page's connections
to the same local fixture. The observed delay is in WebKit's network work
during teardown of the old page. The probe leaves its internal scheduling
mechanism unmeasured. File tree and Recent readiness come after commit.

## W1 comparison

Five runs on each version reached the navigation. The shared-load runs with
the same start time were Base 08 and W1 08. The other starts were staggered
or used a tap check as the load. Host load varied during the runs. Before
reaching search, two base runs and eight W1 runs stopped in earlier checks.
Those stops are separate from the navigation sample.

| Sample | Without W1 | With W1 |
| ---: | --- | --- |
| 1 | Base 01, 12,451 ms | W1 05, 213 ms |
| 2 | Base 03, 30,035 ms timeout | W1 07, 239 ms |
| 3 | Base 04, 26,778 ms | W1 08, 230 ms |
| 4 | Base 08, 23,993 ms | W1 09, 252 ms |
| 5 | Base 10, 30,007 ms timeout | W1 14, 141 ms |

All five W1 runs reported 18 old-phone crew requests, with zero pending at
close. The old event stream closed in 44 to 77 ms. The two timeouts without W1
and the absence of one with W1 match the old-connection measurements above.
