<div align="center">

# 👥 Peers

### A notes vault where any folder can have its own AI agent.

Open your Markdown or Emacs Org notes in a web app and give a project, a client or your finances its own Claude Code, Codex or Antigravity agent. It keeps the pages current, asks when it needs a decision, and takes instructions from chat or from marks you draw on the page. Everything runs in one container on your computer, and works from your phone.

[![npm version][npm-version-badge]][npm-package]
[![npm downloads][npm-downloads-badge]][npm-package]
[![Node][node-badge]][nodejs]
[![CI][ci-badge]][ci-workflow]
[![CodeQL][codeql-badge]][codeql-workflow]
[![License: MIT][license-badge]][license-file]
[![Container][container-badge]](#-what-you-need)
[![Runs on T3][t3-badge]][t3]

[![GitHub Stars][stars-badge]][stargazers]
[![GitHub Issues][issues-badge]][repo-issues]
[![GitHub Last Commit][commit-badge]][commits]
[![PRs Welcome][prs-badge]][contributing]

[🚀 Quick start](#-quick-start) · [✨ Features](#-features) · [⌨️ Commands](#️-cli-reference) · [🔒 Security](#-security) · [❓ FAQ](#-faq) · [📚 Guide][guide] · [💖 Support](#-support-the-project)

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/desktop-space-night.jpg"><img src="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/desktop-space-day.jpg" alt="A project in Peers: the agents on the left, the page an agent keeps for the project in the middle, and a chat where the agent asks for a decision on the right" width="880"></picture>

</div>

Peers works on a plain folder. Your notes stay ordinary files that also open in Obsidian or Emacs, and Peers adds only a `.peers/` folder with the layout and each agent's memory. The agents can read the whole vault and each other's conversations, and `@Finances` in any chat brings that agent in.

<div align="center">

<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/phone-home-night.jpg"><img src="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/phone-home-day.jpg" alt="Home on a phone: one question with the answers to pick" width="30%"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/phone-page-night.jpg"><img src="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/phone-page-day.jpg" alt="A project note on a phone" width="30%"></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/phone-tasks-night.jpg"><img src="https://raw.githubusercontent.com/kdpa-llc/peers/main/docs/design/screenshots/phone-tasks-day.jpg" alt="Tasks from every note, by date" width="30%"></picture>

</div>

## ✨ Features

**Agents**

- 📁 **One agent per folder or page.** You choose which ones in a layout file. PARA, one agent per top-level folder, and wiki are presets.
- 🖊️ **Mark the page instead of describing it.** Select text, circle a paragraph or draw an arrow, add a short instruction and send. Each mark shows whether the agent applied it or answered.
- ❓ **Questions with answers to pick.** When an agent needs a decision, Home shows the question first, with the passages it rests on and the replies you can send.
- 📣 **Mentions.** `@Finances can we afford it?` from any chat reaches the Finances agent, in a conversation that links back.
- ⏰ **Schedules and file triggers**, with guards that stop agents from waking each other in a loop.

**Your notes**

- 📝 **Markdown and Org.** Wikilinks, embeds, callouts and front matter. Org task states, priorities, tags, drawers and planning lines. Images and PDFs.
- ✅ **Tasks from every note** by date, with a seven-day agenda, date edits and Undo.
- 👀 **What changed since you last looked**, marked on the page, in the sidebar and on Home.
- ⏪ **Page history.** Peers keeps up to 20 earlier versions of a note, and brings back a page deleted in the last 30 days.
- 🔎 **Search and ⌘K** across notes, tasks and agents.

**Pages agents build**

- 🧭 **Spaces.** An agent can keep a one-page summary of its folder. Each card links to the notes and sources behind it, and you can comment on a card or go back to an earlier version.
- 📊 **Tables, charts and forms** in replies and notes ([ADR 0041][adr-openui]).
- 🧩 **Apps in the vault.** Ask for a dashboard or a small tool and the agent builds a web app in a folder. It reads only the paths it lists and stays offline until you allow a site.

**People and devices**

- 👥 **Several people, one vault.** Everyone shares the notes and agents. Each person has their own unread marks, Home queue and drafts, and is an `owner` or a `member`.
- 📱 **Phone, tablet and desktop.** An installable web app with day and night themes, optional notifications and an optional morning brief.
- 🔐 **Separate sign-ins.** The agents' accounts live in the container, apart from your own Claude Code, Codex and Antigravity.

### 🆚 How it compares

| | Peers | A chat assistant | An AI editor |
| --- | --- | --- | --- |
| **Who writes** | Agents write, you steer | You copy answers in | You write, AI suggests |
| **Scope** | One agent per folder or page, as many as you like | One conversation | The open file |
| **Instructions** | Chat, or marks drawn on the page | Chat | Prompts in the editor |
| **Your files** | A plain folder that opens in Obsidian or Emacs | Stay in the chat | Stay yours |
| **Isolation** | One container that sees only the vault | Hosted | Your whole machine |

## 🧰 What you need

- **A container tool.** On a Mac with Apple silicon and macOS 26 or later, Apple's [`container`][apple-container]. On Linux or any other Mac, [Podman][podman] or [Docker][docker].
- **Node.js 22.13 or later.** Ranked search needs 22.16 or later.
- **An account for the agents**: Claude (Claude Code), ChatGPT (Codex) or Google (Antigravity). You can look around without one.

## 🚀 Quick start

**Through your agent:** open a session in your coding agent and paste this line:

```text
Install Peers from https://github.com/kdpa-llc/peers by following the instructions in its AGENTS.md.
```

It asks which folder holds your notes, and gives you a link to finish the sign-ins in your browser.

**By hand:**

### 1. Install

```bash
npm install -g peers-vault
```

The package installs the `peers` command.

### 2. Start it with the example vault

```bash
peers up ~/"Peers Vault" --demo
```

The first run builds the container image, which takes a few minutes. Then Peers prints a one-time link:

```
Started peers-vault: vault ~/Peers Vault, state ~/Library/Application Support/Peers/box
Agents: 10 (embedded T3 · claude · claude-sonnet-5-5)

Open:   http://127.0.0.1:4777/?pair=XXXXXX
```

Treat that link as a password until you have used it. To open your own notes, give their folder and leave out `--demo`.

To look around without any account, run `peers up /tmp/try --demo --scripted`. The agents then follow a script instead of a model.

### 3. Sign the agents in

Open the link, go to **Settings → Agents** and sign in Claude, Codex or Antigravity. Then open a project and talk to its agent, or mark a paragraph and send a note.

The [guide][guide] covers the rest: planning a week, spaces, sharing a vault, and opening Peers on your phone through Tailscale.

### Update

```bash
peers down
npm install -g peers-vault@latest
peers up        # with your usual options
```

The [changelog][changelog] says what is new.

## ⌨️ CLI reference

| Command | What it does |
| --- | --- |
| `peers up [dir]` | Start Peers in a container for this vault folder (default `~/Peers Vault`) |
| `peers down` | Stop the container. The vault and its state stay |
| `peers status` / `peers logs` | What the container is doing, and its output |
| `peers pair [--user <name>] [--create] [--role member\|owner]` | A one-time code to pair a phone or another browser, for yourself or another person |
| `peers users [--add <name> \| --disable <name> \| --enable <name>]` | List or manage people in the vault |
| `peers login claude\|codex\|antigravity` | Sign the agents in from a terminal (or use Settings) |
| `peers build` | Rebuild the container image |
| `peers serve [dir]` | Run the server in this process (inside the container, or for development) |

[Configuration][configuration] has the options of `peers up`, the environment variables, the layout file and the app file.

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

The [documentation index][docs] lists the design documents, the decision records and the schemas.

## 🔒 Security

- The server binds to loopback, and the container publishes its port on the host's loopback only. Keep it off the Internet: use Tailscale or a private network for other devices.
- Devices pair with single-use codes for one person. Sessions are hashed, `HttpOnly`, `SameSite=Strict` cookies. Removing a device or disabling a person ends their sessions at once.
- Only owners manage people, settings, the layout, agents, provider sign-ins and app permissions.
- Every write needs an `X-Peers` header and a matching `Origin`. The server checks the `Host` header against DNS rebinding.
- Peers never renders pages as HTML and serves raw files sandboxed. Apps run in a sandboxed frame without cookies or the Peers API, and app servers run in bubblewrap once you allow them.
- **Agents can do anything Claude Code, Codex and Antigravity can do inside the container, and nothing outside it.** The container sees the vault and Peers' own state, and it has internet access, which the agents need.
- Outside assistants (Grok Bot and Claude) are off by default and need a [separate, isolated exchange][assistants] that holds only the copies you approve.

> [!IMPORTANT]
> Page history is short and covers text files up to 1 MB. It isn't a backup. Keep the vault in Git, Time Machine or a sync tool with versions.

See [SECURITY.md][security] for the details and to report a vulnerability.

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

## 🧪 Testing

```bash
npm test                  # unit and contract tests, deterministic (demo agents, fixed clock)
npm run typecheck         # server and web client
npm run build             # compiled JavaScript in dist/
npm run test:package      # pack, install in a clean folder, run the installed command
npm run test:browser      # the app in Chromium and WebKit, from phone to desktop (needs playwright-core)
```

## 🤝 Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md][contributing] explains the setup, the conventions and how releases work. This project follows a [Code of Conduct][code-of-conduct].

## 🔗 Complementary projects

- **[Agent Box][agent-box]**: a Linux desktop with a real browser and a password vault for your coding agents. You watch and take over from your phone.
- **[Local Skills MCP][local-skills-mcp]**: write skills once and use them in any MCP client, loaded only when needed.
- **[MCP Compression Proxy][mcp-compression-proxy]**: one local gateway for many MCP servers, so agents load only the tool schemas they use.
- **[T3 Micro Bridge][t3-micro2]**: your T3 Code threads on a Work Louder Creator Micro 2 keypad.

## 💖 Support the project

If Peers helps you, a [star][stargazers] helps others find it. You can also sponsor its development:

<div align="center">

[![GitHub Sponsors][sponsor-github-badge]][sponsor-github]
[![Buy Me A Coffee][sponsor-coffee-badge]][sponsor-coffee]
[![PayPal][sponsor-paypal-badge]][sponsor-paypal]

</div>

## 📄 License

[MIT][license-file] © 2026 KDPA LLC.

## 🙏 Acknowledgments

Built on [T3 Code][t3], [Claude Code][claude-code], [Codex][codex] and [Antigravity][antigravity] • PDFs by [PDF.js][pdfjs] • Inspired by [Obsidian][obsidian], [Org mode][org-mode] and the [PARA method][para]

---

<div align="center">

**[⬆ Back to top](#-peers)**

Made with ❤️ by KDPA

</div>

<!-- Reference Links -->
<!-- Badges - Top of README -->

[npm-version-badge]: https://img.shields.io/npm/v/peers-vault.svg
[npm-package]: https://www.npmjs.com/package/peers-vault
[npm-downloads-badge]: https://img.shields.io/npm/dm/peers-vault
[license-badge]: https://img.shields.io/badge/License-MIT-yellow.svg
[node-badge]: https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg
[nodejs]: https://nodejs.org/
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
[issues-badge]: https://img.shields.io/github/issues/kdpa-llc/peers
[repo-issues]: https://github.com/kdpa-llc/peers/issues
[commit-badge]: https://img.shields.io/github/last-commit/kdpa-llc/peers
[commits]: https://github.com/kdpa-llc/peers/commits/main
[prs-badge]: https://img.shields.io/badge/PRs-welcome-brightgreen.svg

<!-- Documentation Links -->

[contributing]: CONTRIBUTING.md
[security]: SECURITY.md
[changelog]: CHANGELOG.md
[code-of-conduct]: CODE_OF_CONDUCT.md
[license-file]: LICENSE
[docs]: docs/README.md
[guide]: docs/GUIDE.md
[configuration]: docs/CONFIGURATION.md
[assistants]: docs/ASSISTANTS.md
[adr-openui]: docs/adr/0041-openui-lang.md

<!-- Sponsorship Links -->

[sponsor-github-badge]: https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa?logo=github
[sponsor-github]: https://github.com/sponsors/moscaverd
[sponsor-coffee-badge]: https://img.shields.io/badge/Buy%20Me%20A%20Coffee-support-yellow?logo=buy-me-a-coffee
[sponsor-coffee]: https://buymeacoffee.com/moscaverd
[sponsor-paypal-badge]: https://img.shields.io/badge/PayPal-donate-blue?logo=paypal
[sponsor-paypal]: https://paypal.me/moscaverd

<!-- Complementary Projects -->

[agent-box]: https://github.com/kdpa-llc/agent-box
[local-skills-mcp]: https://github.com/kdpa-llc/local-skills-mcp
[mcp-compression-proxy]: https://github.com/kdpa-llc/mcp-compression-proxy
[t3-micro2]: https://github.com/kdpa-llc/t3-micro2

<!-- Acknowledgments -->

[claude-code]: https://www.anthropic.com/claude-code
[codex]: https://openai.com/codex
[antigravity]: https://antigravity.google/
[pdfjs]: https://mozilla.github.io/pdf.js/
[obsidian]: https://obsidian.md
[org-mode]: https://orgmode.org
[para]: https://fortelabs.com/blog/para/
