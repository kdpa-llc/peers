# 0059. Rooms is the only design

**Accepted.** Supersedes [0043](0043-packaged-rooms-client.md) and [0044](0044-installed-rooms-default.md), and the trial switches in [0042](0042-rooms-trials.md). The rules in 0042 about answers, captures, tasks and roles stay.

## Context

Rooms started as a trial beside the original interface. A tab, an installation or a list of features could choose between them. Every screen therefore had two versions, the stylesheets were loaded in two orders with two palettes, and each change needed checks in both.

## Decision

1. Rooms is what Peers looks like. There is no setting, address parameter or environment variable for another design. `?rooms=` in an old link is ignored. `PEERS_ROOMS_DEFAULT` and `PEERS_ROOMS_DISABLE` have no effect.
2. The original screens, their styles and the checks that only covered them are gone. The names lose their `rooms-` prefix, because there is nothing to tell apart.
3. One [palette](../../web/styles/tokens.css) serves the app and the [Spaces kit](../../web/kit/kit.css). A test compares them.
4. The package holds one built shell: `dist/web/index.html`, `client.js`, `style.css` and small pictures. A source checkout serves the files under `web/`. If the built shell is missing, an installed server uses the source files.
5. When the script cannot load, the page says so and offers **Reload**. It no longer opens a second client.
6. The browser suites live in `scripts/checks/` and run with `npm run test:browser` on the built client in both engines.

## Consequences

- No vault notes, agent settings, device pairings or saved state change.
- A tab left open on the previous version keeps working until it reloads, except that changing an Org date there is refused. The new worker offers the reload. For this release `/api/state` still lists the features such a tab looks for. The next release drops the list.
- Clients before Rooms can still call the task and answer routes without the newer fields, with one exception. Deleting a task now always needs the versions of the pages that were reviewed ([0050](0050-task-revisions.md)), so a delete from such a client is refused.
- To return to the old interface, install an earlier version of the package.
