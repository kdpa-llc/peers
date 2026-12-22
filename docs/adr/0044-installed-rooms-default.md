# 0044. Let one installation open Rooms from its usual address

**Accepted for an operator-selected installation.** Amends [0042](0042-rooms-trials.md) and [0043](0043-packaged-rooms-client.md). The [checks before broader use](../design/redesign/rooms/IMPLEMENTATION.md#before-broader-use) still apply to the public default.

## Context

People opening Peers from a home-screen icon, a saved page or a notification often arrive without a query string. An operator testing the redesign needs those visits to use the same interface as the trial link. Users need to retain a working fallback, including when the browser cannot download a packaged resource.

## Decision

The installed server can set `PEERS_ROOMS_DEFAULT=1`. A new container accepts exactly `1` or `0` from `peers up`. The package setting when unset is the original interface. Changing the setting has no effect on the contents of a vault or on who can read it.

1. The [server](../../src/vault/server.ts) serves a separate static HTML entry for a preferred launch. The marker, compact stylesheet and versioned WebP illustrations travel together. The startup choice applies to each viewer of that installation. The HTML contains no viewer information.
2. The [client](../../web/lib/rooms.ts) gives an explicit URL first priority, followed by the tab’s deliberate choice, followed by the HTML default. It stores only a validated feature list or `off` in session storage. A plain launch never writes the operator preference into storage. An explicit URL still works with storage blocked.
3. The server capability list continues to control feature use after pairing. `PEERS_ROOMS_DISABLE` takes precedence. With the old API, a full withdrawal or a missing build, the ordinary client can still open. The source checkout keeps its individual modules unless a build is explicitly selected.
4. The [worker](../../web/sw.js) separates the plain, explicit Rooms and fallback entries. Installation requests a clean URL. Pairing codes, API data and JavaScript stay outside the shell cache. Failed bundle loading offers **Open original Peers** with the current hash route.
5. The same client supports a quieter Home with search or a recent note. Tablet chat keeps its [drawer and inert background](0040-tablet-companion-drawer.md). On a tablet wide enough to fit both, the drawer uses the note’s empty margins. The 34rem text measure stays the same with the drawer open and closed. Drawn notes keep their original coordinate space.

## Recovery and verification

Save drafts first. Use `?rooms=off` to open the independent modular client. Set the installation preference to `0` to return fresh visits to the original design. Withhold every feature with `PEERS_ROOMS_DISABLE=all` to override explicit opt-ins. Reload after checking pending operations. A missed response requires reconciliation before another write.

The [launch checks](../../scripts/rooms-start-check.mjs) cover a new session, the worker, a broken bundle, unavailable storage and a quiet Home. The [upgrade checks](../../scripts/rooms-upgrade-check.mjs) cover the earlier client and worker, explicit selections, reversion and withdrawal. The [layout checks](../../scripts/rooms-layout-check.mjs) cover drawer geometry, the software keyboard simulation and focus after a resize.
