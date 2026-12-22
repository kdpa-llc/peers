# 0057. External assistants need their own consent and review

A normal paired session can edit files and ask agents to act. A remote
assistant should only read selections and suggest a change for its owner.

## Decision

A separate HTTPS relay serves a small allowlist of OAuth and MCP operations.
It has no Peers login. It signs each request with an Ed25519 key kept on
the isolated host. The TLS proxy talks to the relay on a private Unix
socket. A second socket carries only signed envelopes to the exchange.
The relay needs no Internet or loopback access. Its account must have no
access to the owner's Peers listener. The device API has no bridge route.
Peers checks
the signature, audience, time and single-use nonce before accepting the
message. Both ends reject other routes. An unavailable vault returns an
error. The relay never stores note text or replays a request.

Public registration is disabled. An owner registers a confidential OAuth client
inside Peers for one connection. Its secret and a separate short-lived link
code appear once on the paired device. Store digests only. Neither credential
works with a different connection, even for the same provider. A network
allowlist is a second check because providers share addresses across accounts.
Only an explicitly started exchange can load the relay configuration.
Initialize it with an empty folder and independent state. Bind that state
to the exchange folder and vault ID. A normal server ignores the file.
Refuse a real agent engine and keep pairing links out of service logs.
Removing or changing trust invalidates active connections. Run this
instance on a host with no access to the main vault, credentials or private
network. Only add copies the owner has chosen for that host. Its local inspector
issues no authority. A compromised public process can see anything it serves.
At the service's OAuth prompt the owner checks the origin and authorizes
the intended client. Use exact callback URLs and S256 PKCE. The account
label comes from the owner. OAuth establishes the client session, it cannot
attest to an individual bot, a Duet instance or an email address. Assume
every bot or session with access to that connector could use it. The
connection starts empty. Shared labels, passages and task details require
another explicit action in the paired app. Keep bearer credentials out of
device sessions, vault files, storage in the app and links.

Treat each reviewed note or section as a named space. Each client gets
fresh opaque identifiers. Task references, search cursors and revision
handles have no authority on their own. Read current bytes with the vault
file policy. Select and filter text before searching. Omit embedded apps,
link targets and labels, hidden files and protected sources. Any change
to the file suspends its shares until the owner sees the new preview.
Revocation cannot recall content a client already saw.

Only the private app can publish a suggestion. Each approval covers a
single exact preview. Keep its draft, digest, review generation and receipt
in private state. The journal uses an internal namespace that the ordinary
capture API cannot address. Recheck the authorizing device, account,
source, permissions and file triggers in the same SQLite write lock as
publication. A concurrent external editor can still race the last check
and rename as described in ADR 0042. Check the staged identity and digest
on recovery. Never infer a successful write from text alone. Refuse a
second dispatch on uncertainty. Undo verifies the exact saved version
and invalidates subsequent shares too. No proposal can start an agent,
change its settings, approve another operation or mutate arbitrary text.

See contracts 33–35, [owner actions](../specs/assistant-access.schema.json),
[bridge setup](../specs/assistant-bridge.schema.json) and
[tool arguments](../specs/assistant-tools.schema.json).
