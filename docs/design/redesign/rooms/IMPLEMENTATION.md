# Rooms: how the app is built

Rooms is the design of Peers. Home is the landing screen. Team, Tasks, Files and New use the same projects, conversations, notes and device pairings. This guide says where each part lives, which rules it keeps and how to check a change.

![Home on a desktop, in the demo vault](../../screenshots/desktop-home-day.jpg)

[Specification](SPEC.md) · [Colours, type and components](../LOOK.md) · [Decision record](../../../adr/0059-one-design.md)

## Try a disposable vault

From a clean checkout with dependencies installed, run the following. It uses the packaged web assets, example files and scripted agents. The server listens only on this computer. No model account is needed.

```sh
npm run build
trial=$(mktemp -d)
mkdir "$trial/vault"
PEERS_WEB_ASSETS=built \
PEERS_DEMO_STATES='Projects/Website Relaunch=asks;Projects/Q1 Tax Filing=waiting;Areas/Finances=replied;Projects/Kitchen Renovation=working' \
  npm run dev -- "$trial/vault" --demo --scripted --host 127.0.0.1 --port 0 --state-dir "$trial/state"
```

Open the one-time link printed in that terminal. Keep it private. Answer the question on Home and leave Home open. In a separate editor, change the March 11 sentence in `Projects/Website Relaunch/Launch plan.md` inside this demo copy. **Review change** should show both versions.

Stop the server with Control-C. The temporary folder holds the demo files and state. Leave out `PEERS_WEB_ASSETS=built` to serve the source files, so a reload shows an edit without a build.

## The parts

| Part | Where to look | What it does |
| --- | --- | --- |
| Question and evidence | [Home](../../../../web/ui/home-view.ts) · [decision](../../../../web/ui/decision.ts) · [server](../../../../src/vault/decisions.ts) | One question, the exact offered replies and a named recipient. Open a source at the cited lines and return to the same question. A missing, changed or inaccessible source loses its quotation. A verified send, an uncertain result, a refusal and a later edit have different outcomes. |
| New | [Sheet](../../../../web/ui/newsheet.ts) · [writer](../../../../src/vault/capture.ts) | Note creates one file or appends to a chosen page. Tasks checks every line and appends once to the displayed page. Ask names the recipient and audience. An uncertain response is checked by its existing identity. A safe Undo restores the previous bytes of an append. Creation has no blanket Undo. |
| Navigation | [App](../../../../web/app.ts) · [sidebar](../../../../web/ui/rail.ts) · [Files](../../../../web/ui/tree.ts) | Four phone roots, a separate New action, persistent search access and one desktop sidebar. Return to a folder at the same scroll position. Long lists, search and a quiet agent remain reachable. |
| Reading | [Page](../../../../web/ui/page.ts) · [review](../../../../web/ui/reading.ts) · [comments](../../../../web/ui/comments.ts) | Switch Space, Notes and Sources. Back leaves a level in one step or returns from a linked file to its caller. Compare the exact versions, comment on a specific change, preview restore separately and keep a conflicting draft available for copying. |
| Tasks | [List and detail](../../../../web/ui/tasks.ts) · [rules](../../../../web/lib/tasks.ts) | Vault dates, independent filters and separate selection. Review eligible and skipped rows, see nested content before deletion and keep unresolved rows selected. Revalidate confirmed failures. Check unknown outcomes before acting again. |
| Agenda, dates and pins | [Agenda](../../../../web/ui/agenda.ts) · [dates](../../../../web/ui/dates.ts) · [pins](../../../../web/ui/home-pins.ts) | The next seven days, checked edits of Org dates and each reader's own shortcuts. |
| Team and chat | [Team](../../../../web/ui/team.ts) · [conversation](../../../../web/ui/bot.ts) | Each active topic has its own destination. Stop targets that conversation. Earlier edits can remain. Check the model for the next turn separately from opting in to a default for new conversations. |
| Find and recover | [Search](../../../../web/ui/search.ts) · [ranking](../../../../web/lib/search.ts) | An exact command or title comes first. Paths disambiguate repeated names. Tasks point to a verified line. Back restores the list, query and focus. A same-name file elsewhere is offered as a possibility. Review a deleted page before bringing it back. |
| Account | [Pairing and settings](../../../../web/ui/account.ts) · [usage](../../../../web/ui/runs.ts) | A pasted pairing link displays only its code. A revoked device loses its open content. Members have a smaller settings list. Usage shows completed work in the vault day and identifies running, missing and partially reported work. |
| Look | [Tokens](../../../../web/styles/tokens.css) · [styles](../../../../web/styles/) · [guide](../LOOK.md) | One palette with Day and Night values. Words carry status. The focus marker, pressed state, receipt and return target belong to the action. |
| Phones, tablets and folds | [Shell](../../../../web/styles/shell.css) · [layout checks](../../../../scripts/checks/layout.mjs) | Change width or posture while writing. Draft, caret, selection, reading anchor and return focus stay. The tablet drawer and Team peek dismiss one layer at a time. |

On a quiet Home, the first card returns to a recently opened page or opens search. An active Home separates a decision from waiting requests, replies and work in progress.

Overdue tasks lead with how late they are and keep the exact date, for example “9 days late · Wed 2 Dec”. Phone rows show only the first part and keep the date for screen readers and the task page. In notes, Org dates read as “Mon 14 Dec”. Hover to see the source text.

With a mouse, the desktop sidebar uses one status line per agent, so a large team fits. The conversation shortcut appears when a row has the pointer or keyboard focus. Touch keeps it visible. A Space receives the same colours through the [kit tokens](../../../../web/kit/kit.css), and any token it sets itself still wins.

On desktop, the reading column uses up to 34 rem. Full lines in the sample Markdown note averaged 69 characters at 1440 px in Chromium. The pen, eraser and existing freehand marks use the original width. The [reading check](../../../../scripts/checks/reading.mjs) measures actual text lines and verifies the visible paragraph and mark coordinates across those changes.

## Two shells

An installed package serves one JavaScript module, one stylesheet and small copies of the pictures from `dist/web`, written by [`scripts/build-web.mjs`](../../../../scripts/build-web.mjs). A source checkout serves the individual files under `web/`. Both run the same code. `PEERS_WEB_ASSETS=built` or `source` picks one explicitly. The style links in [`web/index.html`](../../../../web/index.html) set the order of the stylesheets for both.

The [service worker](../../../../web/sw.js) caches the shell. Raise the number in `peers-shell-v…` when a release changes files under `web/`. API data and JavaScript stay outside that cache.

## Rules to keep

- Shared agent configuration and memory writes require an owner. A running conversation refuses model changes. The current viewer is checked again across asynchronous owner operations, including the T3 link. The T3 warning is remembered per owner and vault. The approval stays in T3.
- Checked answers are bound to the question message and exact choice. Dispatch rejection releases a reservation. A dropped response stays uncertain until reconciled. A matching receipt can be replayed without dispatching again. A delivered answer provides no proof of an edit or its author.
- File comparisons use retained versions. A matching version must exist among the 25 examined. Without one, open the note and History. Writer hints based on timing are labelled unverified. Review an outside change against the current version before explicitly marking it seen.
- Capture assumes one Peers writer on a local vault. File identity and contents are checked before publication. An independent editor can still race the last filesystem operation. Recovery removes only a provably unpublished staging file. Preserve uncertain outcomes and inspect the destination. Never reset the vault or repeat a write with a new identity to resolve uncertainty.
- Unsent New content and a draft retained during conflict review live in the current session. Copy them before reloading. Revocation clears open content and returns to pairing. Search history stores an opaque navigation key. The list lives in memory.
- The task list checks up to 2,000 eligible pages in order of last change. It returns at most 500 open tasks. When older pages were excluded, the app shows the limit above the list and in search, hides the overdue badge and omits an all-vault count from Home.

See [ADR 0042](../../../adr/0042-rooms-trials.md), [ADR 0045](../../../adr/0045-task-coverage.md) and [contracts 11 and 17–32](../../../specs/CONTRACT_TESTS.md) for the reasons.

## Run the checks

Use the Node version in [CONTRIBUTING](../../../../CONTRIBUTING.md) and installed Playwright Chromium and WebKit binaries. Point `PEERS_PLAYWRIGHT` at a local Playwright package with those engines. The suites start their own loopback servers on copies of the example vault. Nothing reaches a live vault or a model provider.

```sh
npm run test:browser                                                  # every suite, both engines
npm run test:browser -- --browser webkit --only decisions,write,shell # a focused run
```

| Suites | What they cover |
| --- | --- |
| `decisions`, `write`, `tasks`, `task-outcomes`, `requests` | Stale and restricted evidence, a lost acknowledgement, a definite refusal, two devices answering at once, duplicate attempts, partial failures and guarded Undo. They compare file bytes. |
| `core`, `project`, `chat`, `chat-live` | Everyday jobs, such as adding a task, answering a question, commenting and comparing versions. They count the actions each job takes and check its result. |
| `home-badge`, `review-surface`, `triggers` | Home counts during startup and across devices, owner review on phone and Duo, schedule previews, and conflicting edits. |
| `notification-prefs` | Quiet hours while travelling, rapid changes, and recovery after a failed save on a phone. |
| `newsheet`, `reading`, `team`, `search`, `account`, `outline`, `spaces`, `brief`, `crew`, `apps` | One part of the app each, including access changes, recovery and what an app's frame may do. |
| `comments`, `comment-pins`, `space-comments`, `point`, `drawing` | Marks on notes, PDFs and Spaces, their pins and list, drafts and their recovery. |
| `agenda`, `dates`, `pins`, `board`, `recent`, `handles`, `location`, `project-tasks`, `checkbox-context` | The seven-day view, Org date edits, personal shortcuts, task references and links from dashboards. |
| `connections`, `private-preview`, `connector` | The private preview and the separate exchange for [outside assistants](../../../ASSISTANTS.md). |
| `start`, `shell`, `layout`, `sheets`, `motion`, `touch-targets`, `access` | First launch, a script that never arrives, navigation, phones to folds, reduced motion, 200% text, target sizes and forced colours. |
| `scale` | A generated vault with more than 5,000 files, well past the task file limit. |

A new `.mjs` file in [`scripts/checks/`](../../../../scripts/checks/) is a new suite. Start from [`fixture.mjs`](../../../../scripts/checks/fixture.mjs), which copies the example vault, starts a server on a free port and pairs a browser. Set `CHECK_SHOTS` to a folder to keep the pictures a suite takes.

The suites are scripted. They cannot tell whether a person finds a control unaided. Several have time limits and can fail on a busy computer, so run a failed suite again alone before looking for a bug.

`npm run shots` writes the pictures used in the documentation.

### What still needs a person

1. Watch several people do the core jobs unaided on clean demo copies. Record first attempts, wrong turns and what each person believes happened to the message and the file.
2. Test a real iPhone and a physical foldable through keyboard opening, rotation and the hinge. Walk all controls with VoiceOver, TalkBack and a hardware keyboard.
3. On a test installation, check HTTPS notification delivery, provider sign-in and the return from T3.
