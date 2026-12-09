# ADR 0041: Native OpenUI Lang for Chat, Notes, and Spaces

## Context

Peers agents have two ways to present structured information today: plain Markdown with a single
trailing `peers-ask` multiple-choice card in chat (ADR 0013), or full HTML/JS Spaces running inside
opaque sandboxed iframes (ADR 0006, SPACES.md). Between those two extremes, agents often want to
show live comparison tables, KPI strips, charts, timelines, checklists, or multi-field forms inside
a chat reply or directly inside a Markdown/Org note—or author a Space concisely without writing
hundreds of lines of HTML boilerplate.

At the same time, Peers enforces two strict architectural invariants:

1. **Zero HTML parsing in the web client** (`CONTRACT_TESTS.md #3`): no `innerHTML`, `DOMParser`,
   `eval`, or `new Function` anywhere in `web/`. All UI is built with `h()`.
2. **Zero frontend bundler / minimal dependencies**: the browser runs type-stripped TypeScript
   directly and shares pure modules (`src/vault/markdown.ts`, `src/vault/org.ts`,
   `src/vault/annotation-place.ts`) with the Node server.

## Decision

Adopt **OpenUI Lang** (line-oriented declarative component AST: `id = Component(args...)` with
forward references and `@Action(...)` triggers) across all three surfaces using a single shared,
zero-dependency TypeScript module (`src/vault/openui.ts`):

1. **Shared streaming parser (`src/vault/openui.ts`, added to `SHARED_MODULES`):**
   - Parses `id = Expr` statements, positional and named object arguments, nested arrays/objects,
     forward references (cycle-safe), and `@ToAssistant`, `@OpenPage`, `@SubmitForm`, and
     `@OpenUrl` actions (restricted to `http:` / `https:` URLs).
   - In streaming mode (`streaming: true`), ignores an unfinished trailing line and renders
     unresolved forward references as placeholders so UI paints progressively as tokens arrive.
2. **Phase 1 — Agent Chat (` ```openui ` / ` ```openui-lang ` fenced blocks):**
   - `web/lib/md-dom.ts` renders OpenUI code blocks via `web/lib/openui-dom.ts` strictly with `h()`.
   - Works identically in completed messages and live streaming turns (`bot.stream`).
   - Interactive `@ToAssistant(...)` buttons and `Form` submissions post structured replies back to
     the active agent; `@OpenPage(...)` navigates inside Peers; every block includes a subtle
     Source/View toggle.
3. **Phase 2 — Markdown and Org Notes (` ```openui ` / `#+BEGIN_SRC openui`):**
   - Rendered through the same `md-dom.ts` → `openui-dom.ts` path with `data-line` preserved so
     block comments and change bars remain anchored.
   - Actions targeting an agent from a note confirm before sending (matching `peers.ask` in Spaces).
4. **Phase 3 — OpenUI Spaces (`index.openui`):**
   - `docs/specs/app.schema.json` and `src/vault/apps.ts` allow `.openui` as an app/space entry.
   - When served under `/apps/<token>/`, the server compiles `index.openui` deterministically with
     HTML-escaped text into a static CSP-compliant Space Kit page loading `_peers/kit.css`,
     `_peers/openui.css`, `_peers/peers.js`, and `_peers/kit.js`.
   - `checkSpace()` (`src/vault/spaces.ts`) and `extractSpaceCards()` (`src/vault/annotations.ts`)
     compile `.openui` entries through the same function, preserving status checks, `data-card` and
     `data-from` staleness tracking, card comments, and quote verification with zero separate code
     paths.
5. **Agent brief (`src/vault/messages.ts`) & Space guide (`web/kit/GUIDE.md`):**
   - Document the compact OpenUI Lang grammar and supported component set so agents know when to
     emit structured UI blocks and how to author `index.openui` Spaces.

## Consequences

- Agents can stream rich interactive UI in chat, embed live dashboards in `.md`/`.org` notes, and
  build full Spaces in ~67% fewer tokens than raw HTML.
- No React, bundler, or third-party runtime dependency is added; `CONTRACT_TESTS.md #3`, `#6`, and
  `#7` remain strictly intact.
- Unknown component names or malformed blocks degrade cleanly to readable fallback content or raw
  source view rather than throwing or rendering blank space.
