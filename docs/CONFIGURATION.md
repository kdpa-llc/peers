# Configuring Peers

Which folders have agents, what an app may read, and the options and environment variables of the `peers` command.
For everyday use, see [GUIDE.md](GUIDE.md).

## Layout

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

`*` matches within one folder and `**` any depth; patterns ending in `.md` or `.org` mean single pages. A folder's front page (`index`, `README`, `main`, `Overview`, or `<folder>/<folder>.md`) opens with the folder and names its agent. Schema: [`specs/layout.schema.json`](specs/layout.schema.json).

## Apps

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

In the app, `<script src="_peers/peers.js"></script>` gives `peers.text(path)`, `peers.json(path)`, `peers.list(folder)`, `peers.page(path)` (a parsed Markdown or Org page), `peers.tasks(path)` (tasks with deadlines, closed timestamps, repeaters and Org `:PROPERTIES:` drawers), `peers.onChange(fn)`, `peers.open(path)` and `peers.ask(text)`, which proposes a message to the folder's agent for you to confirm. `peers.call(path, data)` talks to the app's server. The demo vault has a projects board in `Dashboards/Projects board` and an expense log with a Python server in `Areas/Finances/Expense log`. Schema: [`specs/app.schema.json`](specs/app.schema.json).

## Options for `peers up`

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

## Environment variables

| Variable | Description |
| --- | --- |
| `PEERS_VAULT` | Default vault folder for `up` and `serve` |
| `PEERS_BOX_STATE` | Where the container's state lives on the host (default `~/Library/Application Support/Peers/box` on macOS, `$XDG_DATA_HOME/peers/box` or `~/.local/share/peers/box` on Linux) |
| `PEERS_CONTAINER_RUNTIME` | Container runtime override (`apple`, `podman` or `docker`) |
| `PEERS_CONTAINER_BIN` | Container CLI command override (infers runtime when `PEERS_CONTAINER_RUNTIME` is unset) |
| `PEERS_PORT` | Port for `peers serve` |
| `PEERS_STATE_DIR` / `PEERS_AGENT_HOMES` | State and the agents' sign-in folders for `peers serve` |
| `PEERS_T3_BIN` | The `t3` executable for `peers serve` (set in the image) |
| `PEERS_ENGINE=demo` | Same as `--scripted` |
| `PEERS_DEMO_STATES` | Demo only: hold agents in a state for screenshots, as `Projects/Name=working;Areas/Name=replied` (states: `working`, `waiting`, `replied`, `asks`) |
