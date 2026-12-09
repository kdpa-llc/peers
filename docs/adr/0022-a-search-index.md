# ADR 0022: a search index in SQLite FTS5

## Status
Accepted.

## Context
Previously, `VaultApp.search(q)` walked `vault.files()` and read every page and text file from
disk on every query, stopping at the first 40 files in tree-walk order, returning at most one
line per file, and opening results at the top of the page. On larger vaults each query got slower
and relevant files later in the walk could be dropped entirely.

Peers runs on Node 22.13+ with built-in `node:sqlite`, whose SQLite build includes FTS5 from
Node 22.16.0 and 24.0.0 onward (not in 22.13–22.15, Node 23, or system SQLite builds without
FTS5). Keeping an incrementally maintained FTS5 index inside `vault.db` when FTS5 is available
makes search instant, ranked by relevance, multi-hit per file, and free of disk I/O during
queries, with no new dependency.

## Decision

1. **The index.** `SearchIndex` (`src/vault/search.ts`) owns two tables in `vault.db`:
   - `vault_search`: an FTS5 virtual table with columns `path`, `title`, and `body`, tokenizer
     `unicode61 remove_diacritics 2` (covering both NFC and NFD accented text), and `prefix = '2 3'`
     for fast 2- and 3-character prefix searches.
   - `vault_search_files (path PRIMARY KEY, hash)`: tracks the indexed hash per file and links to
     `vault_search` by matching `rowid` for O(log N) incremental updates, deletes, and moves.
2. **What is indexed.** Every non-hidden file `vault.files()` returns (skipping dot names,
   credential-like names, symlinks, `.peers-tmp`, `node_modules`, `__pycache__`/`.pyc`, files
   over 20 MB, and paths matched by `layout.hidden` so large archive/raw dumps do not bloat
   `vault.db` or drown default `⌘K` results) is indexed by `path` and `title` (filename stem plus
   the first heading for Markdown and Org pages). Hidden layout paths remain searchable on demand
   via `GET /api/search?q=...&hidden=1` ("Include hidden" in `⌘K`) and directly readable by agents.
   The `body` column stores text for `page` and `text` files up to 2 MB (`2 * 1024 * 1024` bytes).
3. **Keeping it current.** Recorded writes index from the already-read buffer in `FileTracker`'s
   `onWrite` hook; deletes remove by `rowid`; moves and folder moves update `path` and `title`
   from the stored `body` without reading disk. At vault open, `sync()` compares `vault_files`
   hashes with `vault_search_files` and reads only files that differ, inside a single transaction.
   Queries never read files from disk.
4. **The query.** Input is stripped of NUL bytes, split on whitespace, and every non-empty word
   is emitted as a quoted FTS5 prefix term with internal double quotes doubled (`"word"*`), joined
   with `AND` and passed strictly as a bound parameter to `MATCH ?`. Empty queries return `[]`.
   No user input can take effect as FTS5 syntax (`*`, `-`, `:`, `NEAR`, `OR`, quotes, parentheses).
5. **The order.** Results are ordered by `bm25(vault_search, 10.0, 20.0, 1.0)` (weighting title
   and path well above body) with `path` as tiebreaker, capped at 40 files.
6. **The lines.** For each file matching in its body (excluding a promoted top-level `# H1` or
   `#+TITLE:` line that renders as the page title rather than in `.page-body`), up to 3 lines
   holding a query word are extracted from the indexed `body` text without disk I/O, prioritized
   by distinct matched query words then line order, each with its 1-based line number and an
   excerpt of at most 160 characters centered around the match. All matching body lines are
   counted in `total_hits`.
7. **Compatible answer.** `GET /api/search?q=` returns
   `{ results: [{ path, kind, match, line?, excerpt?, hits?: [{ line, excerpt }], total_hits? }] }`.
   `match` is `"name"` when only path or title matched; when `match` is `"text"`, `line` and
   `excerpt` repeat `hits[0]`.
8. **The palette.** `web/ui/palette.ts` triggers text search from 2 characters onward, shows one
   row per file under "In pages" with the best excerpt and `"and N more in this page"` when
   `total_hits > 1`, and opens the page scrolled to `line` via `scrollToLine()`.
9. **When SQLite has no FTS5.** `vault_search` is created when `SearchIndex` opens inside a
   `try`/`catch`, rather than in the shared database schema (only `vault_search_files` stays in
   the schema). If creating or probing `vault_search` fails, Peers logs one line explaining that
   this Node's SQLite lacks FTS5 and that Node 22.16 or later includes it, leaves the index off
   for the run (its hooks, `sync()`, and repair do nothing and never throw), and answers
   `/api/search` from `scanSearch()` over `vault.files()` with the same visibility rule, result
   shape, 40-file limit, and names-before-text order. When the same state is later opened on a
   Node with FTS5, `SearchIndex` creates `vault_search` and `sync()` builds the full index from
   `vault_files`.

## Consequences

- `vault.db` grows by roughly the size of the vault's indexed text pages plus FTS5 inverted and
  prefix index overhead, while staying entirely inside Peers' state folder (never in the vault).
- First open on a 2,000-page vault builds the index in one transaction; subsequent opens read no
  files when hashes match, and queries execute purely inside SQLite in milliseconds.
- Zero external dependencies are added.
