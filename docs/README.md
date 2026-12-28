# Documentation

## Use Peers

| Page | What it covers |
| --- | --- |
| [Quick start](../README.md#-quick-start) | Install Peers, open the example vault and sign the agents in |
| [Guide](GUIDE.md) | Around the app, planning a week, spaces, phones, sharing a vault, opening the agents' T3 |
| [Configuration](CONFIGURATION.md) | The layout file, apps, the options of `peers up` and the environment variables |
| [Outside assistants](ASSISTANTS.md) | Connect Grok Bot or Claude to approved copies through a separate exchange. Off by default |
| [Security](../SECURITY.md) | What Peers protects, its limits, and how to report a vulnerability |
| [Changelog](../CHANGELOG.md) | What each version changed |

## Work on Peers

| Page | What it covers |
| --- | --- |
| [Contributing](../CONTRIBUTING.md) | Setup, conventions, tests and releases |
| [Product design](design/PRODUCT.md) | What Peers is for, its vocabulary and how each part should behave |
| [Technical design](design/TECHNICAL.md) | Architecture, data, API, security and tests |
| [Design documents](design/README.md) | Look, layout, motion, and pictures of every screen by day and night |
| [Contract tests](specs/CONTRACT_TESTS.md) | The numbered rules that the tests cite |
| [Schemas](specs/) | JSON Schemas for the files in a vault and for the API |
| [Spaces and dashboards kit](../web/kit/GUIDE.md) | How agents build a Space or a dashboard |

## Decision records

Each record says what was decided, why, and what follows from it. A later record can replace part of an earlier one.

### The product and its agents

- [0001](adr/0001-a-notes-vault-with-agents.md) A notes vault where agents write and the owner steers
- [0003](adr/0003-agents-on-embedded-t3.md) Agents run on an embedded headless T3
- [0005](adr/0005-folder-agents-and-layouts.md) Any folder or page can have an agent; PARA is a layout
- [0012](adr/0012-answering-agent-requests.md) Answering agent requests
- [0013](adr/0013-questions-with-answers.md) Questions with answers to pick
- [0014](adr/0014-multi-user.md) Multi-user shared vault with per-user views
- [0015](adr/0015-antigravity-provider.md) Google Antigravity as an embedded T3 provider
- [0023](adr/0023-run-log-and-agent-usage.md) Run log and agent usage without billing
- [0029](adr/0029-morning-brief.md) One morning brief per vault date
- [0031](adr/0031-needs-you-queue.md) A queue for what needs you
- [0039](adr/0039-live-steps.md) Show live steps while an agent works
- [0055](adr/0055-model-choice-order.md) Save model choices in the order they were made
- [0056](adr/0056-conversation-refresh.md) Preserve a newer reply across overlapping refreshes

### Notes, tasks and search

- [0021](adr/0021-a-short-history-for-pages.md) A short history for pages
- [0022](adr/0022-a-search-index.md) A search index in SQLite FTS5
- [0024](adr/0024-page-history-survives-delete.md) Page history survives a delete
- [0027](adr/0027-one-comment-mode.md) One comment mode for notes and spaces
- [0035](adr/0035-one-page-comment-list.md) One page comment list
- [0036](adr/0036-point-at-note-blocks.md) Point at note blocks
- [0037](adr/0037-comment-row-actions.md) Comment row actions
- [0045](adr/0045-task-coverage.md) Describe task coverage in large vaults
- [0048](adr/0048-checkbox-context.md) Show unchecked boxes in closed Org sections
- [0049](adr/0049-recent-notes.md) Keep recent notes visible during dashboard updates
- [0050](adr/0050-task-revisions.md) Keep an action on the task the reader saw
- [0051](adr/0051-agenda.md) Look ahead even when earlier work is still open
- [0054](adr/0054-task-dates.md) Plan work separately from its deadline
- [0066](adr/0066-live-wiki-links.md) Resolve wiki links from the current file list

### Spaces and apps

- [0006](adr/0006-app-pages-in-a-sandbox.md) App pages run in a sandboxed frame
- [0007](adr/0007-app-servers-in-bubblewrap.md) App servers run in bubblewrap, inside the container
- [0011](adr/0011-spaces-in-three-levels.md) Spaces in three levels
- [0038](adr/0038-point-in-a-space.md) Point inside a space
- [0041](adr/0041-openui-lang.md) Native OpenUI Lang for Chat, Notes, and Spaces
- [0046](adr/0046-space-locations.md) Open the exact passage behind a Space
- [0047](adr/0047-spaces-library.md) Separate agent Spaces from ordinary dashboards
- [0053](adr/0053-space-evidence.md) Link dashboard tasks and compare the exact notes a card used

### Screens and devices

- [0002](adr/0002-plain-module-web-client.md) A plain ES-module web client and in-repo Markdown and Org parsers
- [0009](adr/0009-redesign-soft-crew.md) The redesign, Soft crew
- [0016](adr/0016-iphone-duo-adaptive-views.md) Adaptive views for iPhone Duo screens and postures
- [0017](adr/0017-adaptive-web-workspace-and-home-density.md) Adaptive web workspace, Home triage density, and Settings discoverability
- [0018](adr/0018-native-iphone-app.md) A native iPhone app that hosts the web client
- [0019](adr/0019-one-canvas-shell.md) One canvas: a rail, a canvas and panes that open
- [0020](adr/0020-web-push-notifications.md) Notifications through web push
- [0025](adr/0025-phone-root-screens.md) Phone root screens on the shared Home, New sheet and command bar
- [0026](adr/0026-one-sidebar.md) One sidebar with two widths
- [0028](adr/0028-one-sidebar-on-open-duo.md) One sidebar on the open iPhone Duo
- [0032](adr/0032-sidebar-request-card.md) Answer a question from the sidebar
- [0033](adr/0033-load-crew-pictures-once-per-document.md) Load crew pictures once per document
- [0034](adr/0034-bounded-sheet-exits.md) Bounded sheet exits
- [0040](adr/0040-tablet-companion-drawer.md) Open the companion as a drawer on tablets
- [0042](adr/0042-rooms-trials.md) Reversible Rooms trials and evidence for user actions (its switches were removed by 0059)
- [0043](adr/0043-packaged-rooms-client.md) Share one installed browser module and keep Rooms optional (replaced by 0059)
- [0044](adr/0044-installed-rooms-default.md) Let one installation open Rooms from its usual address (replaced by 0059)
- [0052](adr/0052-personal-home-pins.md) Give each reader their own shortcuts on Home
- [0059](adr/0059-one-design.md) Rooms is the only design
- [0069](adr/0069-first-request-and-named-files.md) Ask for state early and name the packaged files by content
- [0060](adr/0060-settings-and-review-on-duo-and-phone.md) Visible Settings across Duo postures and phone agent review
- [0061](adr/0061-agent-review.md) Confirm the agent settings the owner saw
- [0062](adr/0062-home-badge.md) Keep the app badge in step with Home
- [0068](adr/0068-quiet-hours.md) Keep quiet hours in the saved time zone
- [0063](adr/0063-chat-on-short-screens.md) Keep a question with its answers
- [0064](adr/0064-upcoming-runs.md) Open a scheduled run from Home
- [0065](adr/0065-memory-edits.md) Keep new facts when someone edits an agent's memory

### Running it and keeping it safe

- [0004](adr/0004-backend-in-a-container.md) The whole backend runs in one container
- [0008](adr/0008-docker-and-podman-containers.md) Podman and Docker alongside Apple's container tool
- [0010](adr/0010-opening-the-agents-t3.md) Opening the agents' T3 at its own address
- [0030](adr/0030-browser-journey-deadlines.md) Browser journey deadlines
- [0057](adr/0057-assistant-connections.md) External assistants need their own consent and review
- [0058](adr/0058-first-device-pairing.md) Stop issuing startup links after the first device pairs
- [0067](adr/0067-reader-change.md) Keep open tabs with the reader who opened them
