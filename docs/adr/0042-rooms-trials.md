# ADR 0042 — Reversible Rooms trials and evidence for user actions

## Status
Accepted for opt-in use. Making Rooms the default for everyone is a separate decision.

## Context
A choice, a message reaching an agent, a completed run and an edit to a note are different events. They can arrive in any order. A device can lose its connection after dispatch. A synced Org file can change between preview and commit. Users need a reliable answer to two questions. Who received my answer? What happened to my file?

## Decision

Keep the ordinary interface as the default. The [trial switches](../../web/lib/rooms.ts) are per tab, with a server allowlist in authenticated state. A missing capability at boot selects the original route. The server can withhold the explanation and excerpts independently of the decision itself. A mounted screen keeps its controls and styling until a deliberate reload, so a withdrawal cannot erase a draft. The server checks trial writes again. Read-only reconciliation of existing operations remains available. No switch authorizes a user, grants a path, approves a run or enables a provider.

The vault process reads `PEERS_ROOMS_DISABLE`. A new container started with `peers up` forwards only recognised feature names, `evidence` and `all`. It gains no host environment access, mounts or ports. The [trial guide](../design/redesign/rooms/IMPLEMENTATION.md) lists the rollback checks.

### Answering a question

Extend [ADR 0013](0013-questions-with-answers.md) with optional [question context](../specs/question-context.schema.json). Treat the agent's explanation as its own claim. Resolve cited lines on the server from a readable file and bind the citation to the observed hash. Recheck the path and version before returning an excerpt. A changed, missing or inaccessible source loses its quote. Never use an agent-supplied quotation as verified text.

Use the conversation, original question message, exact offered choice, user and client key to identify the send. Reserve the runtime message id before dispatch. Only a matching message or successful acknowledgement proves delivery. A definite runtime refusal releases that reservation. Socket loss and timeouts are inconclusive. Look up the original id before allowing another send. For ordinary messages a client key also binds the request and user. Multiple clicks can join the same operation. Reusing a key for different content is a conflict.

Keep pending T3 requests outside this answer path. They still require T3 under [ADR 0012](0012-answering-agent-requests.md). Only a rechecked file hash can establish a later change, and it cannot prove who caused it. A page outside an agent's assignment needs a separate explicit seen action against the displayed bytes. The first Home response bounds this list. The review visit loads the remaining visible items.

### Saving a note or tasks

[Direct capture](../specs/capture.schema.json) uses a read-only plan, one explicit commit to one destination, a status lookup and an optional checked inverse. Destinations come from the configured layout. Save writes directly. Ask is a separate message. Invalid lines reject the complete batch before publication. Existing bytes and line endings are preserved. A new page uses exclusive creation with the ordinary file mode and umask. Undo may reverse a verified append against the resulting revision. Fresh files offer Open.

Record user, operation id, request fingerprint and the proposed file identity in vault state. The staging file sits beside its destination. Journal the untouched empty file before writing any content. Check the staged bytes and identity before publishing. Its identity and hash distinguish a published commit from a staging file that never reached the destination. On restart, release an attempt only when evidence proves it was not published. Remove only a staging file that matches the record. An ambiguous case stays unknown. Status and explicit retries reuse the original id. The browser keeps direct-capture drafts and failed sends in memory until the tab reloads or access ends. Existing private comment journals retain their own recovery rules.

A [task deletion](../specs/task-versions.schema.json) supplies the revision of every page reviewed. Check it at mutation, including for nested text. A multi-file task action returns the actual successes and separate failures. Only confirmed failures can be revalidated for retry. A stale undo leaves newer edits untouched. The transaction boundary is a single file.

### Roles and compatibility

Shared agent definition and memory writes now require an owner, including `PATCH /api/bots/:id` and `PUT /api/bots/:id/memory` from the original client. This extends the owner settings boundary in [ADR 0014](0014-multi-user.md). Members retain the ability to collaborate with agents in chat, including asking an agent to remember something. Both designs show the shared editors as read-only for members. A working conversation rejects model changes. A model choice for one idle conversation and an owner's opt-in default for future conversations are separate writes. Stopping applies to the named conversation. None of these restrictions is an authorization decision made by CSS.

Legacy clients may omit new task fields. For legacy answers a conflict indicating an already answered question is reserved for a verified delivery. Missing, invalid, refused and uncertain answers use other outcomes. New metadata is additive. No vault notes, agent layouts or provider accounts need migration. See [contracts 13–19](../specs/CONTRACT_TESTS.md) and the [verification guide](../design/redesign/rooms/IMPLEMENTATION.md).

## Consequences

Peers assumes one server writer for a vault. SQLite can serialize Peers writes and a same-filesystem link can create a page exclusively. A final synchronous check before replacing an existing file cannot exclude an independent editor writing between that check and the file system operation. There is no portable atomic compare-and-rename against an unrelated process. Retain history, show conflicts, and preserve uncertain attempts for inspection. Never make a second write just to resolve an uncertain first one.

A trial can be stopped without dropping its operation records. Copy any unsaved tab-only text before a deliberate reload. Do not delete vault state, replay uncertain actions or clear client storage as a rollback step.
