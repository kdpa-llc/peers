# ADR 0010: opening the agents' T3 at its own address

## Status
Proposed.

## Context
Peers runs every agent on an embedded headless T3 (ADR 0003) inside the backend container
(ADR 0004). Peers keeps its own interface focused on reading, marking and messaging agents, and
deliberately leaves out the low-level runtime view: full tool-call transcripts, runtime approval
controls and a shell terminal. The embedded T3 already serves a web app that exposes all of these
at `/` on its own port. Because T3 answers unknown paths with its own single-page app, it cannot
be mounted under a sub-path of Peers.

A live proof against T3 0.1.12 (26 November 2026) confirmed that a phone or desktop browser can
reach the embedded T3 safely at a second address:

- **Address shapes.** `t3 auth pairing create --base-url <origin> --json` mints a one-time link
  shaped `<origin>/pair#token=<credential>` that signs a browser in and lists the vault as a
  project. Once paired, `<origin>/<environmentId>/<threadId>` opens a specific Peers conversation
  directly, where `environmentId` comes from `server.getConfig` (`environment.environmentId`).
- **Landing on a thread during pairing.** T3's client bootstrap reads `#token=<credential>` on any
  route, exchanges it via `POST /api/auth/browser-session`, strips the fragment from the address
  bar and stays on that route. Opening `<origin>/<environmentId>/<threadId>#token=<credential>`
  both signs the device in and lands directly on the conversation's thread, without exposing the
  one-time token in HTTP paths or proxy logs. Query parameters such as `?next=` or `?redirect=` on
  `/pair` are ignored.
- **Reverse proxy on a different port.** T3 serves HTTP and WebSocket (`/ws`) cleanly behind an
  HTTPS reverse proxy on another port and hostname (`Host`, `Origin`, `X-Forwarded-Host` and
  `X-Forwarded-Proto: https` forwarded to the container's published loopback port), automatically
  setting the `Secure` attribute on its `HttpOnly; SameSite=Lax` session cookie.
- **Survival across restarts.** Browser sessions are persisted in T3's data directory for 30 days.
  On loopback (`--host 127.0.0.1`), T3 embeds its listening port in the session cookie name
  (`t3_session_<port>_<hash>`), so restarting Peers on a new random port signs paired browsers out
  even behind a stable reverse-proxy origin. Keeping the embedded T3 on a fixed port preserves
  paired sessions across restarts on both `--host 127.0.0.1` and `--host 0.0.0.0`.
- **Minimal scopes.** `orchestration:read` alone loads the app and displays threads, but the server
  refuses message dispatch (`orchestration:operate` required). `orchestration:read` and
  `orchestration:operate` are the strict minimum to read and message a thread, with zero HTTP or
  console errors; however, T3 0.1.12 treats a token containing only those two scopes as a legacy
  pre-granular session and shows a "Permissions have changed" notice, and blocks the terminal.
  Adding `terminal:read` and `terminal:operate` provides the terminal and clears that notice while
  leaving all administrative and external-relay scopes out.

## Decision
1. **Off by default.** One setting, the T3 address (`t3_origin`), turns the feature on. Without it,
   Peers starts the embedded T3 on a random loopback port exactly as before and shows no T3 links.
2. **Fixed port on a separate hostname behind the host's HTTPS proxy.** When enabled, the embedded T3
   takes a fixed port (configured by CLI flag). Inside the container it binds `0.0.0.0:<t3-port>` and
   the host publishes that port on loopback only (`127.0.0.1:<t3-port>:<t3-port>`), mirroring Peers'
   own web port. `--t3-origin` must use a **separate hostname** from Peers (for example
   `https://t3.home.example` vs `https://peers.home.example`, or `http://localhost:3773` vs
   `http://127.0.0.1:4777` locally) because browser cookies ignore ports (RFC 6265) and would
   otherwise send `peers_session` to T3 on another port of the same hostname. The CLI warns at
   startup when `--t3-origin` shares a hostname with Peers.
3. **Separate sessions with short-lived, reduced-scope pairing links.** Peers does not proxy T3 and
   does not share its own session cookie with T3 (assuming distinct hostnames, since browser cookies
   are scoped by host without port). Peers only mints a one-time pairing link via
   `t3 auth pairing create` with a five-minute TTL and four scopes: `orchestration:read`,
   `orchestration:operate`, `terminal:read` and `terminal:operate`. It omits `access:read`,
   `access:write`, `relay:read`, `relay:write`, `relay:configure`, `settings:write`,
   `providers:manage`, `environment:maintain`, `preview:operate`, `diagnostics:read`,
   `filesystem:read`, `filesystem:write` and `source-control:write`. When opening a specific
   conversation on an unpaired device, Peers targets
   `<t3_origin>/<environmentId>/<threadId>#token=<credential>` so pairing lands directly on that
   thread.
4. **One-way visibility of threads, two-way visibility of messages.** A message sent in T3 into an
   existing Peers conversation's thread shows in Peers, because Peers reads thread messages from
   T3. A new thread started directly in T3 does not appear in Peers, because Peers lists only the
   threads it tracks in its own database.
5. **Unavailable in demo mode.** Demo mode runs no embedded T3 and offers no T3 link or menu item.

## Consequences
- **A second door into the container.** Turning this on exposes a second authenticated entry point
  into the container. A paired T3 session can run arbitrary commands inside the container (both in
  the terminal and through Claude Code or Codex runs) with access to the vault (`/vault`) and
  Peers' state folder (`/state`), which holds the agents' Claude Code and Codex sign-ins. It still
  cannot reach host files outside those two mounted folders, and the omitted scopes prevent a
  paired browser from minting new T3 pairing links, configuring external relays, changing server
  settings or modifying provider setups through T3's control plane.
- **Revoking a paired device.** Because Peers and T3 keep separate sessions, revoking a device in
  Peers' Settings does not end its T3 session. Unredeemed pairing links expire after five minutes
  and can be cancelled earlier with `t3 auth pairing list --base-dir <t3-dir>` and
  `t3 auth pairing revoke --base-dir <t3-dir> <id>`. Redeemed browser sessions last 30 days and
  survive restarts on the fixed port; the owner revokes a device by listing active sessions with
  `t3 auth session list --base-dir <t3-dir>` and running
  `t3 auth session revoke --base-dir <t3-dir> <session-id>` (inside the container,
  `--base-dir /state/t3`). Revocation takes effect immediately and returns the browser to `/pair`.
- **Changes to ADR 0003.** Amends ADR 0003 item 1 (when configured, the embedded T3 uses a fixed
  port and binds `0.0.0.0` inside the container instead of a free loopback port, and Peers mints
  reduced-scope browser pairing links in addition to its own bearer token) and clarifies ADR 0003
  items 3 and 4 (messages posted in T3 into a Peers conversation show in Peers, while threads
  created in T3 stay outside Peers).
- **Changes to ADR 0004.** Amends ADR 0004 item 3 (when configured, the container publishes a
  second port on the host's loopback only for the host's HTTPS proxy) and extends the threat model
  of ADR 0004 item 2 (the mounted `/vault` and `/state` folders are now reachable from a second
  authenticated interface when opted in).
- **Protocol coupling.** The T3 web routes (`/<environmentId>/<threadId>`,
  `/<environmentId>/<threadId>#token=<credential>`) and pairing CLI flags were verified against
  T3 0.1.12 and are not a published stable API; they need the same pre-release live check noted in
  ADR 0003.
