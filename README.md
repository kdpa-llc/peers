<div align="center">

# 👥 Peers

**A notes vault where any folder can have its own AI agent you talk to**

[![npm version][npm-version-badge]][npm-package]
[![npm downloads][npm-downloads-badge]][npm-package]
[![License: MIT][license-badge]][license]
[![Node][node-badge]][nodejs]
[![Runtime deps][deps-badge]][package-json]
[![Runs on T3][t3-badge]][t3]
[![Container][container-badge]][apple-container]

[![CI][ci-badge]][ci-workflow]
[![CodeQL][codeql-badge]][codeql-workflow]

[![GitHub Stars][stars-badge]][stargazers]
[![GitHub Forks][forks-badge]][network]
[![GitHub Issues][issues-badge]][repo-issues]
[![GitHub Last Commit][commit-badge]][commits]
[![PRs Welcome][prs-badge]][contributing]

[Quick Start](#-quick-start) •
[Features](#-features) •
[Usage](#-usage) •
[Configuration](#-configuration) •
[Architecture](#️-architecture) •
[Security](#-security) •
[FAQ](#-faq) •
[Contributing](#-contributing)

</div>

---

## 📑 Table of Contents

- [What is Peers?](#what-is-peers)
- [✨ Features](#-features)
- [🚀 Quick Start](#-quick-start)
- [🎯 Usage](#-usage)
- [🔧 Configuration](#-configuration)
- [🏗️ Architecture](#️-architecture)
- [🔒 Security](#-security)
- [❓ FAQ](#-faq)
- [🧪 Testing](#-testing)
- [🤝 Contributing](#-contributing)

---

## What is Peers?

Peers opens a folder of notes, **Markdown with Obsidian conventions or Emacs Org**, in a web app where **any folder, or a single page, can have its own AI agent**. The agent reads what is there, keeps it current, and takes instructions from you in a chat or from marks you draw on the page. Agents read the whole vault and each other's conversations, and `@Name` in any chat sends a message to another agent.

Agents are Claude Code, Codex or Antigravity sessions on [T3 Code][t3], signed in with their own accounts, and **everything runs in one container** that sees only your notes.

![Peers: a project space with its agent beside it](docs/design/screenshots/desktop-space-day.jpg)

### 🆚 How it compares

| | Peers | A chat assistant | An AI editor |
| --- | --- | --- | --- |
| **Who writes** | Agents write, you steer | You copy answers in | You write, AI suggests |
| **Scope** | One agent per folder or page, as many as you like | One conversation | The open file |
| **Instructions** | Chat, or marks drawn on the page | Chat | Prompts in the editor |
| **Your files** | A plain folder that opens in Obsidian or Emacs | Stay in the chat | Stay yours |
| **Isolation** | One container that sees only the vault | Hosted | Your whole machine |

## ✨ Features

- 📁 **Agents per folder or page** — a layout file says which; PARA (Projects, Areas, Resources, Archive), one agent per top-level folder, and wiki are presets Peers suggests
- 🖊️ **Mark a page instead of typing** — select text, circle a paragraph or draw an arrow, add a short instruction, send; each note shows whether it was applied or answered
- 💬 **Several conversations per agent** — start as many as you like; notes and triggers get their own
- 👥 **Multiple people, one vault** — share one vault, its spaces and its agents across several simultaneous users; each person gets their own changed-page diffs, unread counts, Home queue and private unsent drafts, speaker attribution in chats and comments, passwordless per-user pairing codes, and `owner`/`member` roles
- 📣 **@mentions** — `@Finances can we afford it?` from any chat reaches the Finances agent too, in a conversation that links back
- 👀 **Changed since you last looked** — changed blocks marked on the page, a dot in the tree, and a list on Home
- ⏪ **Page history** — Peers keeps up to 20 earlier versions of each note, so you can undo an agent's change, restore an older version or bring back a page deleted in the last 30 days
- 🔎 **Search and ⌘K** — ranked search across notes, tasks and agents from one command bar
- ✅ **Tasks across your vault** — open Markdown checkboxes and Org TODOs grouped on Home and the Tasks screen
- 📝 **Markdown and Org** — wikilinks, embeds, callouts, front matter; Org task states, priorities, tags, drawers and planning lines; images and PDFs
- 🧭 **Spaces in three levels** — give any agent a space to compile a calm dashboard from its notes with Peers' shared kit, step between Space, Notes and Sources, trace any card back to its notes and cited sources, comment directly on cards, and roll back kept versions
- 📊 **Tables, charts and forms in a reply** — agents can answer with live layouts in chat and notes ([ADR 0041](docs/adr/0041-openui-lang.md))
- 🧩 **Apps in the vault** — ask an agent for a dashboard or a small tool and it builds a web app in a folder; it runs in a sandbox that reads only what it lists and stays offline until you allow a site, with an optional Python or Node server sandboxed in the container
- ⏰ **Schedules and file triggers** — with guards that stop agents from waking each other in a loop
- ☀️ **Morning brief and notifications** — both off until you turn them on: one short brief a day on Home, and notifications on your phone when an agent needs you
- 🏠 **Rooms, an optional new design** — decisions first on Home, a seven-day agenda, pins and faster loading; [try it in one tab](#try-rooms-in-one-tab)
- 🔐 **Separate sign-ins** — the agents' Claude Code, Codex and Antigravity accounts live in the container, apart from your own
- 📱 **Phone and desktop** — an installable web app; HTTPS from the phone through Tailscale Serve, with device pairing
- 🌗 **Day and night themes** and keyboard shortcuts

## 🚀 Quick Start

### Prerequisites

- macOS 26+ on Apple silicon with Apple's [`container`][apple-container] tool, **or** Linux / macOS with [Podman][podman] or [Docker][docker]
- Node.js 22.13 or later. Ranked search needs 22.16 or later.
- A Claude (Claude Code), ChatGPT (Codex) or Google (Antigravity) account for the agents

### 1. Install

```bash
npm install -g peers-vault
```

The package installs the `peers` command. You can also run it without installing:
`npx peers-vault up ~/"Peers Vault" --demo`.

### 2. Start

```bash
peers up ~/"Peers Vault" --demo
```

The first run builds the container image (a few minutes). Peers prints a one-time link:

```
Started peers-vault: vault ~/Peers Vault, state ~/Library/Application Support/Peers/box
Agents: 10 (embedded T3 · claude · claude-sonnet-5-5)

Open:   http://127.0.0.1:4777/?pair=XXXXXX
```

Once a device has paired, restarting prints just the address. Use
`peers pair` in a trusted terminal or pair another device from Settings.
Treat the first link and any pairing codes as passwords until they expire.

### 3. Sign the agents in

Open the link, go to **Settings → Agents**, and sign in Claude, Codex, Antigravity, or all three. Peers shows sign-in links for Claude and Antigravity and takes back their code, and shows Codex's device code.

> 🎉 **You're ready.** Open a project, talk to its agent, or mark a paragraph and send a note.

Want to look around first, without T3 or any account?

```bash
peers up /tmp/try --demo --scripted
```

### 🤖 Installing with an AI agent

Point your agent at this repository and ask it to install Peers. The steps in [AGENTS.md](AGENTS.md) are non-interactive up to the sign-ins, which a person finishes in the browser.

## 🎯 Usage

| Command | What it does |
| --- | --- |
| `peers up [dir]` | Start Peers in a container for this vault folder (default `~/Peers Vault`) |
| `peers down` | Stop the container; the vault and its state stay |
| `peers status` / `peers logs` | What the container is doing, and its output |
| `peers pair [--user <name>] [--create] [--role member\|owner]` | A one-time code to pair a phone or another browser (for yourself, or for another person) |
| `peers users [--add <name> \| --disable <name> \| --enable <name>]` | List or manage people in the vault |
| `peers login claude\|codex\|antigravity` | Sign the agents in from a terminal (or use Settings) |
| `peers build` | Rebuild the container image |
| `peers serve [dir]` | Run the server in this process (inside the container, development) |

From a clone of this repository, run them as `npm run peers -- <command>`.

**In the app**

- **Talk to a folder's agent** — open any page; its agent is in the right pane. `+` starts another conversation, and the model chip in the composer picks the model and effort for that conversation.
- **Give any folder or page an agent** — right-click it in the sidebar. **Remove agent** keeps its memory and conversations for later.
- **Send notes** — press `P` for the pen or `A` for an arrow (from the page header on desktop or the **Mark** dock on phone), mark the page, type what you want, press Enter.
- **Mention** — type `@` in any chat to pick another agent.
- **Home** — what needs you (replies, agent questions with answers to pick, approvals, failures, broken spaces), working and resting agents, quick capture to your vault agent, pages changed since you looked, your spaces, next actions, and what is coming up.
- **People** — open **Settings → People & Devices** to add people, generate per-user pairing codes and links, see who said what in shared chats and card comments, and manage paired devices.
- **Spaces** — choose **Give this agent a space** from an agent's settings or menu; step between **Space**, **Notes** and **Sources**, click a card's `from …` label to trace its notes and sources, press **Comment** to pin feedback on a card, or open **Version N** to restore an earlier build.
- **Tasks** — open tasks across Markdown and Org pages, grouped by agent and filterable by Next, Due this week, Waiting, or All.
- **Apps** — ask an agent for a dashboard ("a board of my projects with what is due next"), then open its folder. The bar above it says what it reads and whether it is online; **Allow** gives it the sites it asks for.

**From your phone**

```bash
tailscale serve --bg 4777
peers up ~/"Peers Vault" --origin https://<mac>.<tailnet>.ts.net
peers pair     # type the code on the phone
```

### Try Rooms in one tab

![Rooms: Home puts the open decision first](docs/design/screenshots/rooms-desktop-home.jpg)

Open **Settings → Rooms trial → Try the Rooms design**. Save any drafts first. The tab reloads and the other tabs keep their layout. On a phone, **Home** puts questions first, **Team** shows agents and their conversations, **Tasks** groups open work by date and **Files** opens folders. Use **+ → Note** to save in the vault, **Tasks** to preview several lines on one page or **Ask** to send an agent a message. These actions affect the vault you have open. Start with a demo copy to explore.

In Rooms, open **All spaces** from Home or Files, or search for the **Spaces** command. Browse agent Spaces by group or choose **Dashboards** for standalone views. On a long note, **Sections** searches the visible headings. On a project note or Space, open **More → Tasks for …** for that agent’s live list. Use **All tasks** to widen the list. If you give an Org task a short reference in a `:TID:` property, such as `T042`, Tasks and Search show it and find it. The property is optional. If several tasks share a reference, each keeps its own file and position.

**Pin something you use every day.** Open an Org or Markdown note, Space or dashboard and choose **More → Pin to Home**. You can also tap a pin in **All spaces**. Up to eight shortcuts follow you across your paired devices. Other readers keep their own list.

**Plan the week.** Open **Home → Agenda** or **Tasks → Agenda**. Tap a day to see its tasks and tap again to return to all seven days. A task can appear on its scheduled day and its deadline, with one row in the week. Open **Past deadlines**, **Past schedules** or **Undated NEXT** to review each group separately.

**Change a date.** Open an Org heading in Tasks and choose **Plan dates…**. For example, schedule the work for Tuesday and leave its Friday deadline in place. Check both dates and choose **Save dates**. Moving a date keeps the time and repeat settings. Clearing one removes its complete timestamp. **Undo** checks that the file still matches the saved version.

On **Home → Recent changes**, choose **Notes** for unread notes or **All files** to include dashboard updates and other files. The switch appears when both lists have something different to show. Opening a note marks that note seen. Switching lists leaves read status unchanged.

Org files can set their own task states with `#+TODO:`. Peers uses those states for capture, completion and **Change status**. If someone edits a page while you’re working, refresh Tasks and check the latest text before retrying.

An unchecked box stays open when its Org heading is closed. Tasks and Search show the heading’s keyword beside the box. In Tasks, choose **Under closed headings** to review these items together. Opening one leaves the source unchanged.

A dashboard can [link to a passage or an open task](web/kit/GUIDE.md). A task link opens the details for the exact source version. If it has changed, choose **Open note** to review the current text.

You can switch back in Settings. New installations start with the original design. To open Rooms from the usual address on one installation, set `PEERS_ROOMS_DEFAULT=1` when starting the server. The preference applies to all viewers there. Use `?rooms=off` for the original design in one tab. See the [trial guide and checks](docs/design/redesign/rooms/IMPLEMENTATION.md) for screen examples, recovery and rollout limits.

### Sharing a vault (multi-user)

One Peers server can serve several people at once on the same vault. Notes, folders, spaces and agents stay shared, while each person gets their own client view: independent "changed since you looked" diffs, independent thread unread counts and Home queue, private unsent draft marks, and attribution showing who wrote a message, card comment or page edit.

- **In the browser:** open **Settings → People & Devices**, enter a name under **Add person** (default **Member**, or **Owner**), and click **Add person** (or **Pair device** next to an existing person) to generate a copyable one-time `/?pair=CODE` link and 6-character code, valid for 10 minutes.
- **From the CLI:**
  ```bash
  peers pair --user "Elena" --create      # create a user and print a one-time pairing code
  peers users                             # list users (--add, --disable, --enable)
  ```

**Owners** administer people, vault settings, `.peers/layout.json`, adding or removing agents, editing their shared settings and memory directly, provider sign-ins, embedded T3 links, app permissions, and all devices. **Members** collaborate across notes, spaces, chats, tasks and allowed apps, rename themselves, and pair or remove their own devices. See [ADR 0014](docs/adr/0014-multi-user.md).

### Open the agents' T3

Off by default. Peers can open any conversation directly in the embedded T3 web app — useful for inspecting full tool-call transcripts, handling runtime approvals, or opening a shell terminal inside the container. Publish T3 on a second port and expose it on a **separate hostname** from Peers (for example `https://t3.home.example` alongside `https://peers.home.example`, or `http://localhost:3773` alongside `http://127.0.0.1:4777` locally):

```bash
# Expose Peers on https://peers.home.example -> 127.0.0.1:4777
# and T3 on https://t3.home.example -> 127.0.0.1:4778
peers up ~/"Peers Vault" --origin https://peers.home.example --t3-port 4778 --t3-origin https://t3.home.example
```

Use a distinct hostname for `--t3-origin` because browser cookies ignore ports (RFC 6265): serving Peers and T3 on different ports of the same hostname (such as `<mac>.<tailnet>.ts.net` and `<mac>.<tailnet>.ts.net:8443`) causes the browser to send `peers_session` to T3 as well. Peers prints a startup warning if `--t3-origin` shares a hostname with Peers.

Peers hands out short-lived, reduced-scope one-time links (`orchestration` and `terminal` scopes only) to sign a browser in. **Warning:** enabling this opens a second authenticated entry point into the container where a paired T3 session can run commands with access to `/vault` and `/state` (including the agents' Claude Code and Codex sign-ins), and revoking a device in Peers' Settings does not end its T3 session — see [ADR 0010](docs/adr/0010-opening-the-agents-t3.md) for how to revoke T3 sessions.

## 🔧 Configuration

### Layout

Which folders and pages have agents lives in the vault, in `.peers/layout.json`. Peers writes a suggested one on first open; edit it in **Settings → Layout** or by hand:

```json
{
  "preset": "para",
  "agents": ["Projects/*", "Areas/*", "projects/*.org"],
  "paused": ["Archive/**"],
  "inbox": "Inbox",
  "archive": "Archive",
  "readonly": ["views/**"],
  "hidden": ["raw", "scripts"],
  "rules": ["AGENTS.md"]
}
```

`*` matches within one folder and `**` any depth; patterns ending in `.md` or `.org` mean single pages. A folder's front page (`index`, `README`, `main`, `Overview`, or `<folder>/<folder>.md`) opens with the folder and names its agent. Schema: [`docs/specs/layout.schema.json`](docs/specs/layout.schema.json).

### Apps

Any `.html` file in the vault opens as an app page. A folder with a `peers.app.json` is an app; opening the folder opens it:

```json
{
  "name": "Projects board",
  "reads": ["Projects/**"],
  "network": ["https://cdn.jsdelivr.net"]
}
```

- `reads`: vault paths it may read besides its own folder, as layout patterns
- `network`: sites it may load from or talk to, once you allow them; without it the app is offline
- `entry`: the page that opens (default `index.html`)
- `server`: a `.py`, `.ts` or `.js` file serving HTTP on `$PORT`, for apps that store data or run code. Once you allow it, Peers runs it on demand in a bubblewrap sandbox inside the container: it sees its own folder read-only, writes only in its `data/` folder, and reads notes through `$PEERS_API` with the app's `reads`

In the app, `<script src="_peers/peers.js"></script>` gives `peers.text(path)`, `peers.json(path)`, `peers.list(folder)`, `peers.page(path)` (a parsed Markdown or Org page), `peers.tasks(path)` (tasks with deadlines, closed timestamps, repeaters and Org `:PROPERTIES:` drawers), `peers.onChange(fn)`, `peers.open(path)` and `peers.ask(text)`, which proposes a message to the folder's agent for you to confirm. `peers.call(path, data)` talks to the app's server. The demo vault has a projects board in `Dashboards/Projects board` and an expense log with a Python server in `Areas/Finances/Expense log`. Schema: [`docs/specs/app.schema.json`](docs/specs/app.schema.json).

### Command-Line Options

| Option | Default | Description |
| --- | --- | --- |
| `--runtime <name>` | auto-detected | Container runtime: `apple`, `podman` or `docker` (`container` → `podman` → `docker` on macOS; `podman` → `docker` on Linux) |
| `--demo` | | Copy the demo vault into an empty folder |
| `--scripted` | | Scripted demo agents: no T3, no sign-in, no model |
| `--origin <url>` | | The HTTPS address phones use |
| `--port <n>` | `4777` | Port on this computer |
| `--t3-port <n>` | | Publish the agents' T3 on this loopback port (off by default) |
| `--t3-origin <url>` | | The HTTPS address phones use for the agents' T3 (with `--t3-port`; use a distinct hostname) |
| `--build` | | Rebuild the container image first |
| `--memory <size>` / `--cpus <n>` | `4G` / `4` | Container resources |

### Environment Variables

| Variable | Description |
| --- | --- |
| `PEERS_VAULT` | Default vault folder for `up` and `serve` |
| `PEERS_BOX_STATE` | Where the container's state lives on the host (default `~/Library/Application Support/Peers/box` on macOS, `$XDG_DATA_HOME/peers/box` or `~/.local/share/peers/box` on Linux) |
| `PEERS_CONTAINER_RUNTIME` | Container runtime override (`apple`, `podman` or `docker`) |
| `PEERS_CONTAINER_BIN` | Container CLI command override (infers runtime when `PEERS_CONTAINER_RUNTIME` is unset) |
| `PEERS_ROOMS_DEFAULT` | Set to `1` for a new `peers up` container or installed `peers serve` process to open Rooms for fresh visits. Set to `0` for the original design. A URL or tab choice takes priority. |
| `PEERS_ROOMS_DISABLE` | Withhold specific trials in a new `peers up` container or `peers serve` process. Use `all` or a comma-separated list of `decisions`, `evidence`, `capture`, `tasks`, `reading`, `team`, `account`, `shell` and `search`. |
| `PEERS_PORT` | Port for `peers serve` |
| `PEERS_STATE_DIR` / `PEERS_AGENT_HOMES` | State and the agents' sign-in folders for `peers serve` |
| `PEERS_T3_BIN` | The `t3` executable for `peers serve` (set in the image) |
| `PEERS_ENGINE=demo` | Same as `--scripted` |
| `PEERS_DEMO_STATES` | Demo only: hold agents in a state for screenshots, as `Projects/Name=working;Areas/Name=replied` (states: `working`, `waiting`, `replied`, `asks`) |

## 🏗️ Architecture

```mermaid
flowchart LR
    B["Browsers & phones (one or more people)"] -->|"HTTPS / loopback"| S
    subgraph C["One container"]
      S["Peers server"] --> T["T3 Code (headless)"]
      T --> CC["Claude Code"]
      T --> CX["Codex"]
      T --> AG["Antigravity"]
    end
    S --> V[("Vault folder")]
    CC --> V
    CX --> V
    AG --> V
```

- **The container** (`container/Containerfile`) holds Node, T3's Linux build checked against its release checksums, Claude Code, Codex, Antigravity and the app, running as an unprivileged user. It mounts only the vault folder and its own state folder.
- **T3** runs headless inside it with its own data and the agents' own sign-ins. The vault is one T3 project; each conversation is a T3 thread; each agent's first message carries a brief saying what it looks after, where its memory is, and the vault's rules.
- **The web app** is plain TypeScript modules with no framework. The installed package also ships them as one browser module so pages open faster. It has its own Markdown and Org parsers that never turn vault content into HTML.
- **State** (users, per-user seen pages and read watermarks, notes, conversations as text, T3's data) lives outside the vault; the vault gets only `.peers/` with the layout and each agent's definition and memory.

Design: [`docs/design/`](docs/design/README.md). Decisions: [`docs/adr/`](docs/adr/). Numbered rules: [`docs/specs/CONTRACT_TESTS.md`](docs/specs/CONTRACT_TESTS.md).

## 🔒 Security

**Outside assistants are off by default.** Owners can inspect a filtered excerpt
in Rooms under Settings → Connections. That preview stays in the private app.
An optional [isolated exchange](docs/ASSISTANTS.md) can connect Grok Bot and
Claude to approved copies. It requires a new, empty vault, separate state and
an operator-managed HTTPS service. Keep the private Peers server off the Internet.

- The server binds to loopback; the container publishes its port on the host's loopback only
- Devices pair with single-use codes scoped to a specific user (`owner` or `member`); sessions are hashed, `HttpOnly`, `SameSite=Strict` cookies verified against both active device and active user state
- **Role boundaries & immediate revocation:** only owners can manage users, settings, layout, adding or removing agents, editing their shared settings and memory directly, provider sign-ins, T3 links and app grants; unsent draft notes and private SSE events stay isolated per user, and removing a device or disabling a user immediately cuts off API sessions, app capability links and live SSE streams
- Every write needs an `X-Peers` header and a matching `Origin`; the `Host` header is checked (DNS rebinding)
- Pages are never rendered as HTML, and raw files are served sandboxed
- Apps run in a sandboxed frame with an opaque origin: no cookies, no Peers API, only the paths they list, and no internet until you allow named sites
- App servers run only once you allow them, in bubblewrap inside the container, where they cannot see the agents' sign-ins or Peers' state
- Agents can do what Claude Code, Codex and Antigravity can do inside the container, and nothing outside it
- Page history is short and covers notes and text files up to 1 MB. It is not a backup: keep the vault in Git, Time Machine or a sync tool with versions

See [SECURITY.md][security] to report a vulnerability.

## ❓ FAQ

<details>
<summary><strong>Q: Do I need to organise my notes with PARA?</strong></summary>
<p>No. PARA is one layout Peers recognises. A wiki, a list of clients or courses, or anything else works: give agents to the folders you want, or edit <code>.peers/layout.json</code>.</p>
</details>

<details>
<summary><strong>Q: Does it work with my existing Obsidian vault or Emacs Org files?</strong></summary>
<p>Yes. Peers reads the folder as it is and adds only <code>.peers/</code>. Org repositories that keep each project in a single <code>.org</code> file get one agent per file, and nothing is moved.</p>
</details>

<details>
<summary><strong>Q: Which AI models does it use?</strong></summary>
<p>Claude Code, Codex and Antigravity, through T3, with any model they offer (Settings lists them). The agents use your own plan with each provider. Peers shows run time and reported tokens, not cost.</p>
</details>

<details>
<summary><strong>Q: Will the agents' conversations show up in my own Claude Code, Codex or Antigravity?</strong></summary>
<p>No. The agents sign in with their own config folders inside the container.</p>
</details>

<details>
<summary><strong>Q: Can the agents see the rest of my computer?</strong></summary>
<p>No. The container mounts only the vault folder and Peers' state folder. It does have internet access, which the agents need.</p>
</details>

<details>
<summary><strong>Q: Can I undo an agent's change?</strong></summary>
<p>Yes, for notes and text files up to 1 MB. Open <strong>History</strong> on a page to compare and restore one of its last 20 versions. A deleted page can be brought back for 30 days. This is not a backup, so also keep the vault in Git, Time Machine or a sync tool with versions.</p>
</details>

<details>
<summary><strong>Q: Can multiple people use the same Peers server at once?</strong></summary>
<p>Yes. Open <strong>Settings → People &amp; Devices</strong> (or run <code>peers pair --user &lt;name&gt; --create</code>) to mint a one-time pairing code for another person's browser or phone. Everyone shares the vault and agents, while each person gets independent changed-page diffs, unread counts, Home queue, private unsent drafts, speaker attribution, and <code>owner</code>/<code>member</code> roles (<a href="docs/adr/0014-multi-user.md">ADR 0014</a>).</p>
</details>

<details>
<summary><strong>Q: Does it run on Linux or Windows?</strong></summary>
<p>Linux and macOS work today using Podman, Docker or Apple's container tool (<code>--runtime apple|podman|docker</code>). Windows is not yet supported directly (use WSL2 with Docker or Podman).</p>
</details>

<details>
<summary><strong>Q: Where can I get help?</strong></summary>
<p>Open an <a href="https://github.com/kdpa-llc/peers/issues">issue on GitHub</a>.</p>
</details>

**More:** See [CONTRIBUTING.md][contributing], [SECURITY.md][security], [CHANGELOG.md][changelog]

## 🧪 Testing

```bash
npm test                  # unit and contract tests, deterministic (demo agents, fixed clock)
npm run typecheck         # server and web client
npm run build             # compiled JavaScript in dist/
npm run test:package      # pack, install in a clean folder, run the installed command
npm run test:e2e          # browser journey in desktop Chromium and phone WebKit (needs playwright-core)
npm run test:rooms        # the optional Rooms design, in Chromium and WebKit (needs playwright-core)
python3 scripts/validate-schemas.py   # needs: pip install jsonschema
```

## 🤝 Contributing

Contributions welcome! See [CONTRIBUTING.md][contributing] for detailed guidelines.

**Quick start:**

1. Fork and clone the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Make changes and add tests
4. Commit (`git commit -m 'Add amazing feature'`)
5. Push (`git push origin feature/amazing-feature`)
6. Open a Pull Request

This project follows a [Code of Conduct][code-of-conduct].

## 🔗 Complementary Projects

**Give your agents more to work with:**

### [Local Skills MCP][local-skills-mcp]

**Expert skills from your local filesystem, for any MCP client**

Write skills once and use them across Claude Code, Claude Desktop and other MCP clients, loaded only when needed.

### [MCP Compression Proxy][mcp-compression-proxy]

**More MCP tools, less context overhead**

One local gateway for many MCP servers, with progressive tool discovery so agents load only the schemas they use.

## 💖 Support This Project

If you find Peers useful, please consider supporting its development!

<div align="center">

[![GitHub Sponsors][sponsor-github-badge]][sponsor-github]
[![Buy Me A Coffee][sponsor-coffee-badge]][sponsor-coffee]
[![PayPal][sponsor-paypal-badge]][sponsor-paypal]

</div>

**Ways to support:**

- ⭐ [Star this repository][stargazers]
- 💰 Sponsor via the badges above
- 🐛 [Report bugs and suggest features][repo-issues]
- 📝 [Contribute code or documentation][contributing]

## 📄 License

MIT License - see [LICENSE][license-file] file. **Copyright © 2026 KDPA LLC**

## 🙏 Acknowledgments

Built on [T3 Code][t3], [Claude Code][claude-code], [Codex][codex] and [Antigravity][antigravity] • PDFs by [PDF.js][pdfjs] • Inspired by [Obsidian][obsidian], [Org mode][org-mode] and the [PARA method][para]

---

<div align="center">

**[⬆ Back to Top](#-peers)**

Made with ❤️ by KDPA

</div>

<!-- Reference Links -->
<!-- Badges - Top of README -->

[npm-version-badge]: https://img.shields.io/npm/v/peers-vault.svg
[npm-package]: https://www.npmjs.com/package/peers-vault
[npm-downloads-badge]: https://img.shields.io/npm/dm/peers-vault
[license-badge]: https://img.shields.io/badge/License-MIT-yellow.svg
[license]: https://opensource.org/licenses/MIT
[node-badge]: https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg
[nodejs]: https://nodejs.org/
[deps-badge]: https://img.shields.io/badge/runtime%20deps-1-blue.svg
[package-json]: package.json
[t3-badge]: https://img.shields.io/badge/runs%20on-T3%20Code-black.svg
[t3]: https://github.com/pingdotgg/t3code
[container-badge]: https://img.shields.io/badge/container-Apple%20%7C%20Podman%20%7C%20Docker-lightgrey.svg?logo=apple
[apple-container]: https://github.com/apple/container
[podman]: https://podman.io/
[docker]: https://www.docker.com/

<!-- CI/CD Badges -->

[ci-badge]: https://github.com/kdpa-llc/peers/actions/workflows/ci.yml/badge.svg
[ci-workflow]: https://github.com/kdpa-llc/peers/actions/workflows/ci.yml
[codeql-badge]: https://github.com/kdpa-llc/peers/actions/workflows/codeql.yml/badge.svg
[codeql-workflow]: https://github.com/kdpa-llc/peers/actions/workflows/codeql.yml

<!-- GitHub Badges -->

[stars-badge]: https://img.shields.io/github/stars/kdpa-llc/peers?style=social
[stargazers]: https://github.com/kdpa-llc/peers/stargazers
[forks-badge]: https://img.shields.io/github/forks/kdpa-llc/peers?style=social
[network]: https://github.com/kdpa-llc/peers/network/members
[issues-badge]: https://img.shields.io/github/issues/kdpa-llc/peers
[repo-issues]: https://github.com/kdpa-llc/peers/issues
[commit-badge]: https://img.shields.io/github/last-commit/kdpa-llc/peers
[commits]: https://github.com/kdpa-llc/peers/commits/main
[prs-badge]: https://img.shields.io/badge/PRs-welcome-brightgreen.svg

<!-- Repository Links -->

[repo]: https://github.com/kdpa-llc/peers
[pulls]: https://github.com/kdpa-llc/peers/pulls

<!-- Documentation Links -->

[contributing]: CONTRIBUTING.md
[security]: SECURITY.md
[changelog]: CHANGELOG.md
[code-of-conduct]: CODE_OF_CONDUCT.md
[license-file]: LICENSE

<!-- Sponsorship Links -->

[sponsor-github-badge]: https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=github
[sponsor-github]: https://github.com/sponsors/moscaverd
[sponsor-coffee-badge]: https://img.shields.io/badge/Buy%20Me%20A%20Coffee-support-yellow?logo=buy-me-a-coffee
[sponsor-coffee]: https://buymeacoffee.com/moscaverd
[sponsor-paypal-badge]: https://img.shields.io/badge/PayPal-donate-blue?logo=paypal
[sponsor-paypal]: https://paypal.me/moscaverd

<!-- Complementary Projects -->

[local-skills-mcp]: https://github.com/kdpa-llc/local-skills-mcp
[mcp-compression-proxy]: https://github.com/kdpa-llc/mcp-compression-proxy

<!-- Acknowledgments -->

[claude-code]: https://www.anthropic.com/claude-code
[codex]: https://openai.com/codex
[antigravity]: https://antigravity.google/
[pdfjs]: https://mozilla.github.io/pdf.js/
[obsidian]: https://obsidian.md
[org-mode]: https://orgmode.org
[para]: https://fortelabs.com/blog/para/
