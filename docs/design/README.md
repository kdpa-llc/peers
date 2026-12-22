# Peers design

Peers is a notes vault (Markdown or Emacs Org) where any folder or page can have an agent that
writes its pages and takes instructions from your marks and messages.

| Document | What it covers |
| --- | --- |
| [PRODUCT.md](PRODUCT.md) | Product and UX: layout, tools, agents, flows, look, phone, desktop app |
| [TECHNICAL.md](TECHNICAL.md) | Architecture, data, API, security, tests |
| [Rooms](redesign/rooms/IMPLEMENTATION.md) | The optional Rooms design: how to try it, switch back and check it. [Specification](redesign/rooms/SPEC.md) |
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
[0042](../adr/0042-rooms-trials.md) (the optional Rooms design),
[0057](../adr/0057-assistant-connections.md) (outside assistants).

## Screenshots

The default design (One Canvas) in the demo vault, with the scripted agents.

| Desktop | Day | Night |
| --- | --- | --- |
| Home | ![Home in Day](screenshots/desktop-home-day.jpg) | ![Home in Night](screenshots/desktop-home-night.jpg) |
| Note | ![Note in Day](screenshots/desktop-page-day.jpg) | ![Note in Night](screenshots/desktop-page-night.jpg) |
| Space | ![Space in Day](screenshots/desktop-space-day.jpg) | ![Space in Night](screenshots/desktop-space-night.jpg) |
| Tablet companion drawer | ![Tablet drawer in Day](screenshots/tablet-drawer-day.jpg) | ![Tablet drawer in Night](screenshots/tablet-drawer-night.jpg) |

| Phone | Day | Night |
| --- | --- | --- |
| Home | ![Phone Home in Day](screenshots/phone-home.jpg) | ![Phone Home in Night](screenshots/phone-home-night.jpg) |
| Note | ![Phone note in Day](screenshots/phone-page.jpg) | ![Phone note in Night](screenshots/phone-page-night.jpg) |
| Chat sheet | ![Phone chat sheet in Day](screenshots/phone-chat.jpg) | ![Phone chat sheet in Night](screenshots/phone-chat-night.jpg) |

The optional [Rooms](redesign/rooms/IMPLEMENTATION.md) design, in the same demo vault.

| Rooms | Day | Night |
| --- | --- | --- |
| Desktop Home | ![Rooms Home in Day](screenshots/rooms-desktop-home.jpg) | ![Rooms Home in Night](screenshots/rooms-desktop-home-night.jpg) |
| Phone Home | ![Rooms phone Home in Day](screenshots/rooms-phone-home.jpg) | ![Rooms phone Home in Night](screenshots/rooms-phone-home-night.jpg) |
| Phone Tasks | ![Rooms phone Tasks in Day](screenshots/rooms-phone-tasks.jpg) | |
