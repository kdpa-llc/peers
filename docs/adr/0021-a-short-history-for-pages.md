# ADR 0021: a short history for pages

## Status
Accepted. Point 7 amended by [ADR 0024](0024-page-history-survives-delete.md) (deleted pages keep their history for 30 days).

## Context
Agents write the vault's Markdown, Org and text files directly on disk (ADR 0003). Peers watches
for changes, attributes them, and marks changed blocks against the text each user last saw, but
once an agent overwrote a note poorly there was no way back inside Peers. Spaces already keep
20 snapshots inside Peers' state folder (ADR 0011), while individual pages had none.

Keeping a short per-page history inside Peers' state folder gives the owner one-click "Undo
change" beside the change marks and a "History" list to restore earlier versions, making it safe
to let agents write more without touching the vault folder itself.

## Decision

1. **What has a history.** Files of kind `page` (`.md`, `.markdown`, `.org`) and `text` (`.txt`,
   `.csv`, `.json`), up to 1 MB (`1024 * 1024` bytes), that are not inside an app or space folder
   (any ancestor folder containing `peers.app.json`, since apps and spaces keep their own
   versions and their `data/` files change continuously).
2. **The store.** A SQLite table `vault_page_versions (path, n, hash, size, author, at, PRIMARY
   KEY (path, n))` with an index on `hash`, and deduplicated raw text blobs named by SHA-256 hash
   in `<state dir>/history/`. Each distinct text is written once and unlinked when no version row
   references its hash.
3. **When a version is recorded.** Every recorded write of an eligible file whose content hash
   changed updates the history in `PageHistory` (`src/vault/history.ts`), so the text before any
   subsequent edit is already stored when that edit arrives. Same-hash writes record nothing.
4. **One version per burst.** When an author saves the same file repeatedly within 10 minutes,
   the newest version is updated in place rather than adding a new version, keeping the version
   before it as "the text before this author started". Restores and edits after a user has
   already seen the newest version always create a new version so the seen baseline is preserved.
5. **The first version.** At vault open, a single-transaction backfill (`seedMissing()`) records
   version 1 from the current text on disk with the author and timestamp `vault_files` already
   holds for every eligible file with no versions yet. Subsequent opens skip files that already
   have versions.
6. **How many.** Up to 20 newest versions are kept per page; older versions are pruned together
   with any blobs no longer referenced by any row.
7. **Moves and deletes.** Moving a file or folder (including archive and restore) moves its
   history rows to the new path (dropping them only if the destination is ineligible); deleting a
   file removes its history and unreferenced blobs.
8. **Restore.** `POST /api/file/restore` with `{ path, n, expect_hash }` requires an active
   session, `X-Peers: 1`, a matching origin, path-policy validation (#1), and the same user rights
   as moving or deleting a file (both owners and members, ADR 0014). It refuses read-only paths
   with `409` ("This page is read-only.") and stale `expect_hash` values with `409` ("This page
   changed again. Open it before you restore."). It writes atomically via a `.peers-tmp` file and
   rename inside `asActor(actorTag(user), …)`, calls `files.touch()` with a new version forced,
   marks the restored text seen for the restoring user (so other users see it as a change while
   the restorer does not), and returns the `GET /api/file` response.
9. **Reading the history.** `GET /api/file/versions?path=` returns
   `{ versions: [{ n, author, author_name, at, size, current }] }` newest first. `GET /api/file`
   adds `version` when history exists and `change.base_n` pointing to the history version whose
   hash matches the user's seen text when kept. In the client, "Undo change" sits before "Hide
   marks" with a confirmation dialog and a "Page restored" toast carrying an "Undo" action;
   "History" sits in the page's "more" menu (a bottom sheet on phones); read-only pages and files
   without history show neither.
10. **Nothing leaves the state folder.** Version metadata lives in `vault.db` and blobs live in
    `<state dir>/history/`; nothing is written into the vault folder.

## Consequences

- The state folder grows by roughly the total size of the vault's eligible text pages after the
  initial backfill, and then by the distinct versions of pages that change (bounded at 20 per
  page and deduplicated by content hash).
- Restores are non-destructive and reversible: every restore is itself recorded as a new version
  credited to the restoring user.
- Outside-Peers version control (git, Time Machine, sync history) remains useful for binary
  files, files over 1 MB, deleted files, and history older than 20 versions.
