# Rooms in Peers

**Rooms is an optional design for the same Peers vault.** Home is its landing screen. Team, Tasks, Files and New use the same projects, conversations, notes and device pairings. New installations start with the original design. Save anything you are writing before changing views.

![Rooms Home on a desktop, in the demo vault](../../screenshots/rooms-desktop-home.jpg)

- **One tab.** Choose **Settings → Rooms trial → Try the Rooms design** or open `?rooms=all#/today`. Open `?rooms=off#/today` to switch back. An explicit choice stays with the tab.
- **One installation.** Set `PEERS_ROOMS_DEFAULT=1` when starting the installed server or creating its container. A fresh visit to the usual address then opens Rooms for any viewer. Other installations keep the original default.
- **Real effects.** Saving a note writes to the active vault, and an answer can start agent work on your plan. Use the demo below to look around without either.

A useful first check is to save a note, open it from the receipt and inspect the file. Then open a question, check the quoted source and send one choice. Look for the reply in the right conversation. A sent answer is not proof that a file changed. Only a later file version offers a comparison.

[Specification](SPEC.md) · [Try a disposable vault](#try-a-disposable-vault) · [Run the checks](#run-the-checks) · [Switch back](#rollout-and-fallback)

## Try a disposable vault

From a clean checkout with dependencies installed, run the following. It uses the packaged web assets, example files and scripted agents. The server listens only on this computer. No model account is needed.

```sh
npm run build
trial=$(mktemp -d)
mkdir "$trial/vault"
PEERS_ROOMS_ASSETS=built PEERS_ROOMS_DEMO=1 \
PEERS_DEMO_STATES='Projects/Website Relaunch=asks;Projects/Q1 Tax Filing=waiting;Areas/Finances=replied;Projects/Kitchen Renovation=working' \
  npm run dev -- "$trial/vault" --demo --scripted --host 127.0.0.1 --port 0 --state-dir "$trial/state"
```

Open the one-time link printed in that terminal. Keep it private. Choose **Settings → Rooms trial → Try the Rooms design** and confirm the reload. Answer the question on Home and leave Home open. In a separate editor, change the March 11 sentence in `Projects/Website Relaunch/Launch plan.md` inside this demo copy. **Review change** should show both versions.

Stop the server with Control-C. The temporary folder holds the demo files and state.

## What ships

| Part | Where to look | What it does |
| --- | --- | --- |
| Question and evidence | [Home](../../../../web/ui/rooms-home.ts) · [decision](../../../../web/ui/rooms-decision.ts) · [server](../../../../src/vault/decisions.ts) | One question, the exact offered replies and a named recipient. Open a source at the cited lines and return to the same question. A missing, changed or inaccessible source loses its quotation. A verified send, an uncertain result, a refusal and a later edit have different outcomes. |
| New | [Sheet](../../../../web/ui/rooms-capture.ts) · [writer](../../../../src/vault/capture.ts) | Note creates one file or appends to a chosen page. Tasks checks every line and appends once to the displayed page. Ask names the recipient and audience. An uncertain response is checked by its existing identity. A safe Undo restores the previous bytes of an append. Creation has no blanket Undo. |
| Interface | [Tokens](../../../../web/styles/rooms.css) · [styles](../../../../web/styles/) | Check Day, Night and neutral with the same action. Words carry status. Alternatives without a recommendation have equal weight. The focus marker, pressed state, receipt and return target belong to that action. |
| Navigation | [App](../../../../web/app.ts) · [sidebar](../../../../web/ui/rail.ts) · [Files](../../../../web/ui/tree.ts) | Four phone roots, a separate New action, persistent search access and one desktop sidebar. Return to a folder at the same scroll position. Long lists, search and a quiet agent remain reachable. |
| Reading | [Page](../../../../web/ui/page.ts) · [review](../../../../web/ui/rooms-reading.ts) · [comments](../../../../web/ui/comments.ts) | Switch Space, Notes and Sources. Back leaves a level in one step or returns from a linked file to its caller. Compare the exact versions, comment on a specific change, preview restore separately and keep a conflicting draft available for copying. |
| Tasks | [List and detail](../../../../web/ui/rooms-tasks.ts) · [rules](../../../../web/lib/tasks.ts) | Vault dates, independent filters and separate selection. Review eligible and skipped rows, see nested content before deletion and keep unresolved rows selected. Revalidate confirmed failures. Check unknown outcomes before acting again. |
| Team and chat | [Team](../../../../web/ui/rooms-team.ts) · [conversation](../../../../web/ui/bot.ts) | Each active topic has its own destination. Stop targets that conversation. Earlier edits can remain. Check the model for the next turn separately from opting in to a default for new conversations. |
| Find and recover | [Search](../../../../web/ui/rooms-search.ts) · [ranking](../../../../web/lib/rooms-search.ts) | An exact command or title comes first. Paths disambiguate repeated names. Tasks point to a verified line. Back restores the list, query and focus. A same-name file elsewhere is offered as a possibility. Review a deleted page before bringing it back. |
| Account | [Pairing and settings](../../../../web/ui/rooms-account.ts) · [usage](../../../../web/ui/runs.ts) | A pasted pairing link displays only its code. A revoked device loses its open content. Members have a smaller settings list. Usage shows completed work in the vault day and identifies running, missing and partially reported work. |
| Phones, tablets and folds | [Shell](../../../../web/styles/rooms-shell.css) · [layout probes](../../../../scripts/rooms-layout-check.mjs) | Change width or posture while writing. Check draft, caret, selection, reading anchor, hinge, browser strip and return focus. The tablet drawer and Team peek dismiss one layer at a time. |

On a quiet Home, the first card returns to a recently opened page or opens search. The three creation shortcuts name what happens next. An active Home separates a decision from waiting requests, replies and work in progress. On phones the composer keeps the model, attachments and send controls together. A large tablet drawer uses the note’s margins so text and controls stay visible. Close the drawer to interact with the note.

Home, Tasks, Files and Review use one section shape: a heading on the page with its link on the right, then a white list below it. Home puts every other decision directly under the first question. Dashboards appear as tiles.

Overdue tasks lead with how late they are and keep the exact date, for example “9 days late · Wed 2 Dec”. Phone rows show only the first part and keep the date for screen readers and the task page. In notes, Org dates read as “Mon 14 Dec”. Hover to see the source text.

With a mouse, the desktop sidebar uses one status line per agent, so a large team fits. The conversation shortcut appears when a row has the pointer or keyboard focus. Touch keeps it visible. A Space receives the Rooms colours through the [kit tokens](../../../../web/kit/kit.css), and any token it sets itself still wins.

On desktop, the reading column uses up to 34 rem. Full lines in the sample Markdown note averaged 69 characters at 1440 px in Chromium. The pen, eraser and existing freehand marks use the original width. The [reading check](../../../../scripts/rooms-reading-check.mjs) measures actual text lines and verifies the visible paragraph and mark coordinates across those changes.

### Boundaries that matter for both designs

- Shared agent configuration and memory writes require an owner. A running conversation refuses model changes. The current viewer is checked again across asynchronous owner operations, including the T3 link. The T3 warning is remembered per owner and vault. The approval stays in T3.
- Checked answers are bound to the question message and exact choice. Dispatch rejection releases a reservation. A dropped response stays uncertain until reconciled. A matching receipt can be replayed without dispatching again. A delivered answer provides no proof of an edit or its author.
- File comparisons use retained versions. A matching version must exist among the 25 examined. Without one, open the note and History. Writer hints based on timing are labelled unverified. Review an outside change against the current version before explicitly marking it seen.
- Capture assumes one Peers writer on a local vault. File identity and contents are checked before publication. An independent editor can still race the last filesystem operation. Recovery removes only a provably unpublished staging file. Preserve uncertain outcomes and inspect the destination. Never reset the vault or repeat a write with a new identity to resolve uncertainty.
- Unsent New content and a draft retained during conflict review live in the current session. Copy them before reloading. Revocation clears open content and returns to pairing. Search history stores an opaque navigation key. The list lives in memory.

- The task list checks up to 2,000 eligible pages in order of last change. It returns at most 500 open tasks. When older pages were excluded, Rooms shows the limit above the list and in search, hides the overdue badge and omits an all-vault count from Home.

See [ADR 0042](../../../adr/0042-rooms-trials.md), [ADR 0043](../../../adr/0043-packaged-rooms-client.md), [ADR 0044](../../../adr/0044-installed-rooms-default.md), [ADR 0045](../../../adr/0045-task-coverage.md) and [contracts 11 and 17–20](../../../specs/CONTRACT_TESTS.md) for the compatibility and persistence decisions.

## Run the checks

Use a clean checkout with the Node version in [CONTRIBUTING](../../../../CONTRIBUTING.md) and installed Playwright Chromium and WebKit binaries. Point `PEERS_PLAYWRIGHT` at a local Playwright package with those engines. The scripts start their own loopback fixtures on copies of the example vault. Nothing reaches a live vault or a model provider.

```sh
npm run test:rooms                                                  # every suite, both engines
npm run test:rooms -- --browser webkit --only decisions,write,shell # a focused run
```

| Suites | What they cover |
| --- | --- |
| `decisions`, `write`, `tasks`, `task-outcomes` | Stale and restricted evidence, a lost acknowledgement, a definite refusal, two devices answering at once, duplicate attempts, partial failures and guarded Undo. They compare file bytes. |
| `core`, `project`, `chat` | Fifteen everyday jobs, such as adding a task, answering a question, commenting and comparing versions. They count the actions each job takes and check its result. |
| `capture`, `reading`, `team`, `search`, `account`, `outline`, `spaces` | One part of the app each, including access changes and recovery. |
| `agenda`, `dates`, `pins`, `board`, `recent`, `handles`, `location`, `project-tasks`, `checkbox-context` | The seven-day view, Org date edits, personal shortcuts, task references and links from dashboards. |
| `connections`, `private-preview`, `connector` | The private preview and the separate exchange for [outside assistants](../../../ASSISTANTS.md). |
| `start`, `switches`, `shell`, `layout`, `motion`, `access` | The installation default, withdrawal of features, navigation, phones to folds, reduced motion, 200% text and forced colours. |
| `scale` | A generated vault with more than 5,000 files, well past the task file limit. |

The suites are scripted. They cannot tell whether a person finds a control unaided. Several have time limits and can fail on a busy computer, so run a failed suite again alone before looking for a bug.

**Screenshots and accessibility.** `scripts/rooms-shots.mjs` captures the views to `PEERS_ROOMS_SHOTS`. Add `ROOMS_VARIANTS=off,default,all` for all three entry modes, `ROOMS_MEMBER=1` for a member, and `PEERS_AXE` with an installed `axe-core/axe.min.js` to scan each view. The scan exits with an error on a violation.

**Upgrades from the original client.** The `upgrade` suite needs the last source before Rooms, with the two shared fixture scripts copied in.

```sh
out=$(mktemp -d)
base="$out/base"
mkdir "$base"
git fetch origin refs/pull/26/head   # holds commit 5abda90d
git archive 5abda90d | tar -x -C "$base"
(cd "$base" && npm ci)
cp scripts/rooms-fixture.mjs scripts/rooms-performance.mjs "$base/scripts/"
PEERS_ROOMS_BASE="$base" npm run test:rooms -- --only upgrade
```

**Timing.** Run timings alone on an idle computer, after a fresh build. `--legacy` drives the original controls, and `--quick` skips the 20-second layout window.

```sh
PEERS_ROOMS_ASSETS=built PEERS_ROOMS_REPORT="$out/default.json" \
  node --experimental-strip-types --no-warnings scripts/rooms-performance.mjs --legacy --samples 5
PEERS_ROOMS_ASSETS=built PEERS_ROOMS_REPORT="$out/rooms.json" \
  node --experimental-strip-types --no-warnings scripts/rooms-performance.mjs --samples 5
```

The first packaged version was measured on a simulated phone with a 4× slower processor, 10 Mbit/s and 40 ms of delay each way. Medians of five visits:

| Measure | Before packaging | Original design, packaged | Rooms |
| --- | ---: | ---: | ---: |
| First visit until Home is usable | 3,071 ms | 1,636 ms | 791 ms |
| Later visits | 1,646 ms | 629 ms | 361 ms |
| Requests on a first visit | 111 | 47 | 28 |
| Data on a first visit | 2,798 kB | 1,302 kB | 485 kB |

## Rollout and fallback

The package starts with the original design unless the operator sets `PEERS_ROOMS_DEFAULT=1`. Remove that setting or set it to `0` and restart the service to restore the original default for new visits. A tab that already chose Rooms can still open it. The [trial switch](../../../../web/lib/rooms.ts) stores the selection for this tab. `?rooms=all` opts in and `?rooms=off` returns to the original design. For a subset use a comma-separated list, for example `?rooms=decisions,capture`. Available names are `decisions`, `capture`, `reading`, `tasks`, `team`, `search`, `account` and `shell`. [The installed package](../../../adr/0043-packaged-rooms-client.md) uses a single browser module for the default and the full trial. An explicit fallback, a partial selection or a total server withdrawal uses the individual modules.

To withdraw a part for everyone, set `PEERS_ROOMS_DISABLE` to the smallest affected set, or `all`, when starting the server. `evidence` withdraws quotes separately. Keep open drafts available for copying, check pending operations against the vault, then reload. Do not delete storage or repeat uncertain actions.

### Before broader use

Making Rooms the default for everyone needs more than these checks.

1. Watch several people do the core jobs unaided on clean demo copies of both designs. Record first attempts, wrong turns and what each person believes happened to the message and the file.
2. Test a real iPhone and a physical foldable through keyboard opening, rotation and the hinge. Walk all controls with VoiceOver, TalkBack and a hardware keyboard.
3. On a test installation, check HTTPS notification delivery, provider sign-in and the return from T3.
4. Stop on unauthorised exposure, lost or duplicate data, a wrong recipient, an accidental approval or a blocked main action.
