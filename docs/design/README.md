# Peers design

Peers is a notes vault (Markdown or Emacs Org) where any folder or page can have an agent that
writes its pages and takes instructions from your marks and messages.

| Document | What it covers |
| --- | --- |
| [PRODUCT.md](PRODUCT.md) | Product and UX: layout, tools, agents, flows, look, phone, desktop app |
| [TECHNICAL.md](TECHNICAL.md) | Architecture, data, API, security, tests |
| [Rooms guide](redesign/rooms/IMPLEMENTATION.md) | Where each part of the app lives, the rules it keeps and how to check a change. [Specification](redesign/rooms/SPEC.md) |
| [LOOK.md](redesign/LOOK.md) | Colours, type, shape, the characters and the components |
| [LAYOUT.md](redesign/layout-2/LAYOUT.md) | Detailed rules for the header, comments, the sidebar, the iPhone Duo and live steps, cited by section in the code |
| [Outside assistants](../ASSISTANTS.md) | Optional MCP access for Grok Bot and Claude through a separate copy, with owner-reviewed edits |
| [MOTION.md](MOTION.md) | What moves, how long, on which curve, and what it must never do |
| [BENCHMARK.md](BENCHMARK.md) | What we take from Obsidian, OpenClaw, ChatGPT Canvas, tldraw, Codex, Notion, Linear and others |

Decisions: [ADR 0001](../adr/0001-a-notes-vault-with-agents.md) (the product),
[0002](../adr/0002-plain-module-web-client.md) (plain module client, own parsers),
[0003](../adr/0003-agents-on-embedded-t3.md) (agents on an embedded T3),
[0004](../adr/0004-backend-in-a-container.md) (one container),
[0005](../adr/0005-folder-agents-and-layouts.md) (any folder or page can have an agent),
[0006](../adr/0006-app-pages-in-a-sandbox.md) (apps in a sandboxed frame),
[0007](../adr/0007-app-servers-in-bubblewrap.md) (app servers in bubblewrap),
[0009](../adr/0009-redesign-soft-crew.md) (the redesign: Soft crew),
[0010](../adr/0010-opening-the-agents-t3.md) (opening the agents' T3 at its own address),
[0011](../adr/0011-spaces-in-three-levels.md) (spaces in three levels),
[0012](../adr/0012-answering-agent-requests.md) (answering agent requests),
[0013](../adr/0013-questions-with-answers.md) (questions with answers to pick),
[0014](../adr/0014-multi-user.md) (multi-user shared vault with per-user views),
[0040](../adr/0040-tablet-companion-drawer.md) (the tablet companion drawer),
[0042](../adr/0042-rooms-trials.md) (evidence for what a person did: answers, captures, tasks),
[0057](../adr/0057-assistant-connections.md) (outside assistants),
[0059](../adr/0059-one-design.md) (Rooms is the only design).

## Screenshots

The demo vault with the scripted agents. `npm run shots` makes these again.

| Desktop and tablet | Day | Night |
| --- | --- | --- |
| Home | ![Home in Day](screenshots/desktop-home-day.jpg) | ![Home in Night](screenshots/desktop-home-night.jpg) |
| Note | ![Note in Day](screenshots/desktop-page-day.jpg) | ![Note in Night](screenshots/desktop-page-night.jpg) |
| Space | ![Space in Day](screenshots/desktop-space-day.jpg) | ![Space in Night](screenshots/desktop-space-night.jpg) |
| Tasks | ![Tasks in Day](screenshots/desktop-tasks-day.jpg) | ![Tasks in Night](screenshots/desktop-tasks-night.jpg) |
| Tablet chat drawer | ![Tablet chat drawer in Day](screenshots/tablet-drawer-day.jpg) | ![Tablet chat drawer in Night](screenshots/tablet-drawer-night.jpg) |

| Phone | Day | Night |
| --- | --- | --- |
| Phone Home | ![Phone Home in Day](screenshots/phone-home-day.jpg) | ![Phone Home in Night](screenshots/phone-home-night.jpg) |
| Phone note | ![Phone note in Day](screenshots/phone-page-day.jpg) | ![Phone note in Night](screenshots/phone-page-night.jpg) |
| Phone Tasks | ![Phone Tasks in Day](screenshots/phone-tasks-day.jpg) | ![Phone Tasks in Night](screenshots/phone-tasks-night.jpg) |
| Phone chat | ![Phone chat in Day](screenshots/phone-chat-day.jpg) | ![Phone chat in Night](screenshots/phone-chat-night.jpg) |
