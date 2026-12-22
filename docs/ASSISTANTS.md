# Outside assistants

**Personal vaults stay private.** The regular Peers service can preview an excerpt.
It cannot accept remote assistant requests, even if someone copies a connector
configuration into its state directory. No public domain or provider account
is configured by installing Peers.

## Choose the boundary

If no third party should ever get a particular passage, leave it out of the
exchange. All material on a compromised exchange host could be read, including
old files, history, local drafts, and backups. Authentication alone cannot
protect data on a compromised host.

| Where | What belongs there | Who can reach it |
| --- | --- | --- |
| Personal Peers | Original notes, normal agents, private history | Your existing trusted devices |
| Exchange | Only copies acceptable on that host, its own state, scripted engine | Owner through a separate private administration path |
| Public edge | TLS, a relay signing key and reviewed network ranges | OAuth consent and discovery, plus restricted MCP and token traffic |

Use a separate machine or isolated VM for the exchange. Keep it off the
personal network. It needs no route, tunnel, storage mount, sync client,
backup credentials, model credentials or Peers session for the original
vault. Keep public workloads away from a bastion with administrative access
to other systems. A dedicated hostname can point directly to the isolated
edge. Never proxy a public hostname to a Peers port.

### Preview a passage without enabling a connector

1. As an owner, open Rooms → Settings → Connections → **Preview privately**.
2. Select a note and an optional heading. Check names, dates and sensitive
   details. Edit the temporary text to remove anything you do not intend
   to give away. The filter helps with common formats and can miss details.
3. Close the preview to discard those edits. **Select text** selects the
   excerpt locally. Copying can expose it to clipboard history or device
   sync. If you want a copy in the exchange, manually create a note there
   containing only the reviewed text. Use a neutral title.

There is no automatic upload, pull, two-way sync or background approval.
Changes made in the exchange affect its copies. Read accepted changes
before bringing any of them back to a personal vault. Treat outside text
as data. Never paste unreviewed instructions into an agent or terminal.

## Prepare an exchange

The example assumes Linux, Node.js 22.13 or later and the installed package.
Use separate unprivileged OS identities for the exchange, relay, and TLS
proxy. Use a dedicated non-administrator browser profile for setup, and
secure each cloud account with multifactor authentication. Keep setup
screens, clipboard data and account links out of recordings and logs.

| Path in the example | Owner and access |
| --- | --- |
| `/srv/exchange/copies` and `/srv/exchange/state` | Exchange user, 0700, both new and empty |
| `/run/peers-exchange` | Exchange user, 0750, group containing only the relay |
| `/var/lib/peers-edge` | Relay user, 0700 |
| `/run/peers-edge` | Relay user, 0750, group containing only the TLS proxy |

Set each service's primary group or setgid directory so each 0660 socket
is accessible only to its intended client and owner. Keep these directories
outside the notes. Do not use shared writable directories. Configure OS
isolation to deny the relay all IP networking, including loopback. It only
needs Unix sockets. A Linux service can use `PrivateNetwork=yes` and
`RestrictAddressFamilies=AF_UNIX` with separate filesystem permissions.
The exchange needs its private owner listener on loopback. Block external
egress, private LAN access and direct inbound connections to that listener.
Make port 443 the only publicly reachable service. Verify these rules from
outside before entering any account credentials.

### 1. Create a single relay identity

As the relay user, set `PKG` to the installed package directory and replace
`relay.example.test` throughout with the dedicated public hostname. Never
use the private Peers hostname, even on a different port.

```sh
umask 077
node "$PKG/dist/vault/assistant-relay.js" init https://relay.example.test \
  /var/lib/peers-edge/signing.pem > /var/lib/peers-edge/verifier.json
```

Install **only** the public `verifier.json` as
`/srv/exchange/state/assistant-bridge.json` owned by the exchange user,
mode 0600. Keep the private signing file on the relay side. `init` refuses
to overwrite an existing key. `public` emits its public configuration again.

### 2. Restrict provider networks

Use [Anthropic's outbound connector ranges](https://platform.claude.com/docs/en/api/ip-addresses)
and the `cloudAgents` entries from the [Grok Bot egress list](https://cursor.com/docs/ips.json)
linked by [Grok Bot's MCP documentation](https://docs.grok.com/grok-bot/mcp).
Review current provider data, including changes from the previous set.
Exclude Git-only networks. Other customers use the same IP addresses.
Every tool request also needs a valid credential for that provider.

Create `/var/lib/peers-edge/networks.json` as the relay user, mode 0600.
The following documentation-only addresses deliberately match no real
provider. Replace both arrays before testing with a real provider.

```json
{"claude":["192.0.2.1/32"],"grok":["198.51.100.2/32"]}
```

Each array accepts 1 to 1024 distinct canonical IPv4 CIDRs from /21
through /32. Overlaps and private ranges are rejected. Review ranges on
each provider change and restart the relay after updating the policy.
If an address is missing, traffic fails closed. Never add a catch-all
or trust a client-supplied forwarding header to work around a refusal.

### 3. Start the private exchange

Run this command as the exchange user. Install the verifier before
starting. The first launch requires an empty copies folder and fresh
state. Subsequent launches check the folder identity and the vault ID.

```sh
peers serve /srv/exchange/copies --scripted --assistant-exchange \
  --state-dir /srv/exchange/state --port 4788 \
  --exchange-socket /run/peers-exchange/bridge.sock
```

Use a private administration path to this loopback listener, such as
a local forward bound only on a trusted device. For a separate private
HTTPS origin, pass `--origin` with that origin. Keep it off public DNS
and off the public proxy. The exchange creates no startup pairing link.
Run `peers pair /srv/exchange/copies --local --state-dir /srv/exchange/state`
on a private terminal and pair only the intended owner device. Open the
private instance with `?rooms=all#/settings` if Rooms is off. Keep this
instance single-user. Other paired users of the same Peers instance can
read its files, and another owner can create independent grants.

### 4. Start the relay and TLS edge

Run as the relay user. The relay has two local socket paths and no
configurable URL for sending requests to an internal service.

```sh
node "$PKG/dist/vault/assistant-relay.js" serve https://relay.example.test \
  /var/lib/peers-edge/signing.pem /run/peers-exchange/bridge.sock \
  /run/peers-edge/edge.sock /var/lib/peers-edge/networks.json
```

Use the [dedicated Nginx example](assistant-edge.conf) inside the HTTP
configuration on the isolated host. Substitute the exact host and a
trusted certificate. Test the configuration before enabling it. Terminate
TLS directly on this host. Do not put a CDN or another reverse proxy in
front of it. The example strips inbound headers and sets
`X-Peers-Edge-Address` from the direct socket peer. Only the TLS service
may send this header to the relay. Keep request logs, debug traces,
body capture, caches and retries disabled. Public TLS exposes the
hostname and the existence of the service.

## Test with fictional content first

From a source checkout with nginx and OpenSSL installed, run
`npm run test:edge` as an unprivileged user. It tests the sample virtual
host on loopback with a temporary certificate and a local Unix socket.
It never visits a public domain or reads the machine's Peers configuration.

On a deployed exchange, also check the following before sharing real content.

- On the **private** Peers address, MCP and OAuth paths must return 404.
  This includes both the personal vault and the exchange's owner interface.
- On the **public edge**, an ordinary HTTPS visitor can read discovery metadata. Requests to
  `/api/state`, `/api/pair`, `/api/connections`, `/register` and `/`
  return 404. A request to `/mcp` outside either provider network returns
  403 even with forwarding headers. The correct provider without a valid
  access token gets a 401 challenge. Tools must never work through a
  device session. The consent endpoint only accepts pending client requests.
- Confirm that neither the relay nor its OS user can connect to the private
  administration port or reach any original notes. Verify that restarting
  without the verifier leaves outside access off.
- In a fresh exchange create one fictional checklist. Leave another note
  unshared. Complete the flow below with each cloud provider separately.
  A successful local simulation does not verify either live account.

## Link one account at a time

1. On the exchange's private Settings → Connections screen, select
   **Link assistant**, choose a service, give it a private account label,
   and set a short expiry and low daily tool budget. Start with one day.
2. In the intended account, add the URL `https://relay.example.test/mcp`
   using pre-registered OAuth. Enter the client ID and secret from Peers
   in the connector settings. Never enter them in a chat. Use
   [Grok Bot's OAuth connector](https://docs.grok.com/grok-bot/mcp)
   or [Claude's “Your own OAuth client” option](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
   Only use features available on your current plan.
3. Verify the public sign-in hostname, provider and return address. The
   exact [Grok Bot callback](https://developers.docusign.com/platform/mcp-server/grok-cursor/grok-bot-web)
   is `https://www.cursor.com/agents/mcp/oauth/callback`.
   Claude uses `https://claude.ai/api/mcp/auth_callback`. Cancel if
   anything differs. Enter the separate 10-minute code only on the
   consent page for the connection you just started.
4. Verify the empty list in the intended account. Peers cannot attest to
   the human behind a provider login. Treat a connection as accessible to
   every session, bot or tool that can use the account's connector, including
   [Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)
   where supported. Never use a shared cloud account for sensitive material.
5. Choose **Share a note**, review the exact filtered text and tasks, and
   type the public label. Start read-only. Ask for the fictional checklist
   and verify that searching for the other note reveals nothing. Allow task
   change proposals only if you intend to disclose the exchange time zone.
   Each change proposal requires a separate decision on the private device.

## Stop access

**Revoke** ends one connection. **Disconnect all my connections** ends the current
owner's connections. **Pause** removes all shares and pending proposals.
Resume starts with no shared files. A changed file requires a new review
for each account. Revocation cannot erase content already received.

For an emergency stop, remove the verifier from the exchange, stop the
relay and remove the public ingress. The exchange checks its trust on
each message and during cleanup. Once removal or rotation is observed,
old credentials stay invalid. Restoring the file alone cannot reactivate
the running bridge. Before restarting, inspect activity, rotate the signing
key, revoke cloud connections, review paired devices and start fresh
grants. Do not restore old authorization databases into a running exchange.

See the [owner API](specs/assistant-access.schema.json),
[tool contract](specs/assistant-tools.schema.json) and
[network policy](specs/assistant-networks.schema.json).
