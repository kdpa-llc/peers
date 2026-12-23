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

All decision records are listed by subject in the [documentation index](../README.md#decision-records).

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
