/**
 * A short per-page version history kept in Peers' state folder (ADR 0021, ADR 0024).
 *
 * Eligible files (`page` and `text` up to 1 MB, outside app and space folders) keep up to
 * 20 versions in `vault_page_versions`, with deduplicated text blobs stored by SHA-256 hash
 * under `<stateDir>/history/`. Deleted pages keep their versions, blobs, and seen marks for
 * 30 days in `vault_page_deleted` so they can be restored or followed across disk moves.
 * Nothing is written into the vault folder.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appFolderOf } from "./apps.ts";
import { dirname, readVaultFileNoFollow } from "./paths.ts";
import { isVisibleVaultFile, kindOf } from "./vault.ts";

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

export const HISTORY_LIMIT = 1024 * 1024;
export const HISTORY_MAX_VERSIONS = 20;
export const HISTORY_BURST_MS = 10 * 60 * 1000;
export const HISTORY_DELETED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const HISTORY_MOVE_MS = 10 * 60 * 1000;
export const HISTORY_EXPIRE_BATCH = 500;

export function formatDeletedMoveConflict(paths: readonly string[]): string {
  const unique = [...new Set(paths)].sort();
  const first = unique[0] ?? "";
  if (unique.length <= 1) {
    return `A deleted page named ${first} is still kept. Bring it back or delete it for good first.`;
  }
  const extra = unique.length - 1;
  return `Deleted pages named ${first} and ${extra} more are still kept. Bring them back or delete them for good first.`;
}

export class DeletedPageConflictError extends Error {
  readonly status = 409;
  readonly paths: string[];

  constructor(paths: readonly string[]) {
    const unique = [...new Set(paths)].sort();
    super(formatDeletedMoveConflict(unique));
    this.name = "DeletedPageConflictError";
    this.paths = unique;
  }
}

export type PageVersionRow = {
  path: string;
  n: number;
  hash: string;
  size: number;
  author: string;
  at: string;
  after_delete_at: string | null;
};

export type PageVersionInfo = {
  n: number;
  author: string;
  author_name: string;
  at: string;
  size: number;
  current: boolean;
  after_delete_at?: string;
};

export type DeletedPageRow = {
  path: string;
  deleted_at: string;
  deleted_by: string;
  last_n: number;
  last_hash: string;
  last_size: number;
};

export type DeletedPageListing = DeletedPageRow & {
  versions: number;
};

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const EMPTY_VAULT_LOG_INTERVAL_MS = 24 * 60 * 60 * 1000;
const META_HISTORY_EMPTY_VAULT = "history_empty_vault";
const META_HISTORY_PAGES_BACK_AT = "history_pages_back_at";

export class PageHistory {
  private readonly root: string;
  private readonly db: DatabaseSync;
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private lastEmptyLogAt = Number.NEGATIVE_INFINITY;
  private loggedFuturePagesBack = false;

  constructor(args: { root: string; db: DatabaseSync; dir: string; now?: () => Date; log?: (line: string) => void }) {
    this.root = args.root;
    this.db = args.db;
    this.dir = args.dir;
    this.now = args.now ?? (() => new Date());
    this.log = args.log ?? ((line) => console.warn(line));
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private withSavepoint<T>(name: string, fn: () => T): T {
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const out = fn();
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      return out;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        this.db.exec(`RELEASE SAVEPOINT ${name}`);
      } catch {
        /* already rolled back */
      }
      throw err;
    }
  }

  /** Whether `rel` of byte length `size` has an eligible path/kind/size for history (ignoring app/space folders). */
  private isEligibleShape(rel: string, size: number): boolean {
    if (!isVisibleVaultFile(rel, size)) return false;
    const k = kindOf(rel);
    return (k === "page" || k === "text") && size <= HISTORY_LIMIT;
  }

  /** Whether `rel` of byte length `size` may have history now (visible vault file, kind, size, outside app/space folders). */
  isEligible(rel: string, size: number, cache?: Map<string, boolean>): boolean {
    if (!this.isEligibleShape(rel, size)) return false;
    const dir = dirname(rel);
    if (!dir) return true;
    if (cache) {
      const cached = cache.get(dir);
      if (cached !== undefined) return !cached;
      const inside = appFolderOf(this.root, dir) !== undefined;
      cache.set(dir, inside);
      return !inside;
    }
    return appFolderOf(this.root, dir) === undefined;
  }

  /**
   * Record a new version of `path` after a write.
   *
   * When `path` was deleted: clears its `vault_page_deleted` row in the same savepoint;
   * if the text matches the last version and `forceNew` is not set, records no duplicate
   * version; otherwise records a new version carrying `after_delete_at` (never coalescing
   * across a delete).
   *
   * For a living page: same hash as the newest version is ignored; saves by the same author
   * within 10 minutes coalesce in place unless `forceNew` is set or a user has already seen
   * the newest version.
   */
  record(args: {
    path: string;
    data: Buffer;
    hash: string;
    author: string;
    at: string;
    forceNew?: boolean;
  }): number | null {
    const { path, data, hash, author, at, forceNew } = args;
    const deleted = this.getDeleted(path);
    if (deleted) {
      if (!this.isEligibleShape(path, data.length)) {
        this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(path);
        return null;
      }
    } else if (!this.isEligible(path, data.length)) {
      return null;
    }
    const newest = this.latest(path);

    if (deleted) {
      if (!forceNew && newest && newest.hash === hash) {
        this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(path);
        return null;
      }
      this.writeBlob(hash, data);
      let dropped: Set<string> = new Set();
      const nextN = this.withSavepoint("hist_return", () => {
        this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(path);
        const n = (newest?.n ?? 0) + 1;
        this.db.prepare(
          "INSERT INTO vault_page_versions (path, n, hash, size, author, at, after_delete_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(path, n, hash, data.length, author, at, deleted.deleted_at);
        dropped = this.pruneInTx(path);
        return n;
      });
      for (const h of dropped) this.dropBlob(h);
      return nextN;
    }

    if (newest && newest.hash === hash) return null;

    this.writeBlob(hash, data);

    const canCoalesce = !forceNew && !!newest && newest.author === author && (() => {
      const age = Date.parse(at) - Date.parse(newest.at);
      return Number.isFinite(age) && age >= 0 && age < HISTORY_BURST_MS;
    })() && !this.isSeenHash(path, newest.hash);

    if (canCoalesce && newest) {
      this.withSavepoint("hist_coalesce", () => {
        this.db.prepare(
          "UPDATE vault_page_versions SET hash = ?, size = ?, at = ? WHERE path = ? AND n = ?",
        ).run(hash, data.length, at, path, newest.n);
      });
      if (newest.hash !== hash) this.dropBlob(newest.hash);
      return newest.n;
    }

    let dropped: Set<string> = new Set();
    const nextN = this.withSavepoint("hist_insert", () => {
      const n = (newest?.n ?? 0) + 1;
      this.db.prepare(
        "INSERT INTO vault_page_versions (path, n, hash, size, author, at, after_delete_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
      ).run(path, n, hash, data.length, author, at);
      dropped = this.pruneInTx(path);
      return n;
    });
    for (const h of dropped) this.dropBlob(h);
    return nextN;
  }

  /**
   * Mark a disappeared page as deleted while keeping its versions and blobs for 30 days (ADR 0024).
   * Returns true when the page had history and got a row in `vault_page_deleted`.
   */
  markDeleted(path: string, info?: { author?: string; at?: string }): boolean {
    const newest = this.latest(path);
    if (!newest) return false;
    const deletedAt = info?.at ?? this.now().toISOString();
    const rawAuthor = info?.author ?? "";
    const deletedBy = !rawAuthor || rawAuthor === "external" ? "" : rawAuthor;
    this.db.prepare(
      `INSERT INTO vault_page_deleted (path, deleted_at, deleted_by, last_n, last_hash, last_size)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         deleted_at = excluded.deleted_at,
         deleted_by = excluded.deleted_by,
         last_n = excluded.last_n,
         last_hash = excluded.last_hash,
         last_size = excluded.last_size`,
    ).run(path, deletedAt, deletedBy, newest.n, newest.hash, newest.size);
    return true;
  }

  getDeleted(path: string): DeletedPageRow | undefined {
    return this.db.prepare(
      "SELECT path, deleted_at, deleted_by, last_n, last_hash, last_size FROM vault_page_deleted WHERE path = ?",
    ).get(path) as DeletedPageRow | undefined;
  }

  private isLiving(path: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM vault_files WHERE path = ? LIMIT 1").get(path);
  }

  /** Whether `path` is currently a kept deleted page (not a stale deleted row on a living file). */
  isActiveDeleted(path: string): boolean {
    return !this.isLiving(path) && !!this.getDeleted(path);
  }

  /** Whether any kept deleted page lives at or under `relFolder`. */
  hasDeletedUnder(relFolder: string): boolean {
    const prefix = `${likeEscape(relFolder)}/%`;
    return !!this.db.prepare(
      `SELECT 1 FROM vault_page_deleted d
       WHERE (d.path = ? OR d.path LIKE ? ESCAPE '\\')
         AND NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)
       LIMIT 1`,
    ).get(relFolder, prefix);
  }

  listDeleted(limit = 200): DeletedPageListing[] {
    return this.db.prepare(
      `SELECT d.path, d.deleted_at, d.deleted_by, d.last_n, d.last_hash, d.last_size,
              (SELECT COUNT(*) FROM vault_page_versions v WHERE v.path = d.path) AS versions
       FROM vault_page_deleted d
       WHERE NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)
       ORDER BY d.deleted_at DESC, d.path ASC
       LIMIT ?`,
    ).all(limit) as DeletedPageListing[];
  }

  /**
   * Look for a unique non-empty page deleted within the last 10 minutes whose last version
   * matches `(hash, size)`, so a move on disk can take over its history and seen marks.
   */
  findUniqueDeletedMove(newPath: string, hash: string, size: number, at: string): string | undefined {
    if (size <= 0) return undefined;
    if (!this.isEligible(newPath, size)) return undefined;
    if (this.getDeleted(newPath)) return undefined;
    if (this.latest(newPath)) return undefined;
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs)) return undefined;
    const rows = this.db.prepare(
      `SELECT d.path, d.deleted_at, d.last_size
       FROM vault_page_deleted d
       WHERE d.last_hash = ?
         AND d.last_size = ?
         AND d.path != ?
         AND NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)`,
    ).all(hash, size, newPath) as { path: string; deleted_at: string; last_size: number }[];
    const matches: string[] = [];
    for (const r of rows) {
      const age = atMs - Date.parse(r.deleted_at);
      if (Number.isFinite(age) && age >= 0 && age <= HISTORY_MOVE_MS) {
        matches.push(r.path);
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Move a deleted page's history onto `newPath` (called inside the caller's savepoint).
   * Refuses when `newPath` is itself kept as deleted. Returns any displaced hashes for `newPath`
   * to drop after commit.
   */
  takeOverDeleted(oldPath: string, newPath: string): string[] {
    if (oldPath === newPath) return [];
    if (this.getDeleted(newPath)) throw new DeletedPageConflictError([newPath]);
    const existingTo = (this.db.prepare(
      "SELECT DISTINCT hash FROM vault_page_versions WHERE path = ?",
    ).all(newPath) as { hash: string }[]).map((r) => r.hash);
    this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(oldPath);
    if (existingTo.length > 0) {
      this.db.prepare("DELETE FROM vault_page_versions WHERE path = ?").run(newPath);
    }
    this.db.prepare("UPDATE vault_page_versions SET path = ? WHERE path = ?").run(newPath, oldPath);
    return existingTo;
  }

  /**
   * Seed the initial version for every tracked eligible file that has no versions yet.
   * Runs once per file at open inside a single transaction.
   */
  seedMissing(prefetched?: ReadonlyMap<string, { data: Buffer; hash: string }>): number {
    const rows = this.db.prepare(
      `SELECT f.path, f.hash, f.size, f.author, f.updated_at
       FROM vault_files f
       WHERE NOT EXISTS (SELECT 1 FROM vault_page_versions v WHERE v.path = f.path)`,
    ).all() as { path: string; hash: string; size: number; author: string; at?: string; updated_at: string }[];
    if (rows.length === 0) return 0;

    const appDirCache = new Map<string, boolean>();
    const writtenBlobs = new Set<string>();
    const toInsert: { path: string; hash: string; size: number; author: string; at: string }[] = [];
    for (const r of rows) {
      if (!this.isEligible(r.path, r.size, appDirCache)) continue;
      const pre = prefetched?.get(r.path);
      let buf: Buffer;
      let hash: string;
      if (pre && pre.hash === r.hash && pre.data.length <= HISTORY_LIMIT) {
        buf = pre.data;
        hash = pre.hash;
      } else {
        try {
          const read = readVaultFileNoFollow(this.root, r.path, { maxBytes: HISTORY_LIMIT });
          if (!read) continue;
          buf = read.data;
        } catch {
          continue;
        }
        hash = sha256(buf);
      }
      if (!writtenBlobs.has(hash)) {
        this.writeBlob(hash, buf);
        writtenBlobs.add(hash);
      }
      toInsert.push({ path: r.path, hash, size: buf.length, author: r.author, at: r.updated_at });
    }
    if (toInsert.length === 0) return 0;

    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO vault_page_versions (path, n, hash, size, author, at, after_delete_at) VALUES (?, 1, ?, ?, ?, ?, NULL)",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of toInsert) {
        stmt.run(item.path, item.hash, item.size, item.author, item.at);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
    return toInsert.length;
  }

  /**
   * Mark untracked paths that hold versions as deleted (with the time of open, when they have
   * no deleted row yet) instead of removing their history (ADR 0024). Refuses to mark anything
   * if the vault folder is missing or cannot be listed.
   */
  pruneUntracked(at?: string): number {
    try {
      readdirSync(this.root);
    } catch {
      return 0;
    }
    const markedAt = at ?? this.now().toISOString();
    return this.withSavepoint("hist_untracked", () => {
      // Clear any stale deleted rows for paths that are currently alive or have no versions left.
      this.db.prepare(
        "DELETE FROM vault_page_deleted WHERE EXISTS (SELECT 1 FROM vault_files f WHERE f.path = vault_page_deleted.path)",
      ).run();
      this.db.prepare(
        "DELETE FROM vault_page_deleted WHERE NOT EXISTS (SELECT 1 FROM vault_page_versions v WHERE v.path = vault_page_deleted.path)",
      ).run();

      const untracked = this.db.prepare(
        `SELECT v.path, v.n, v.hash, v.size
         FROM vault_page_versions v
         JOIN (
           SELECT path, MAX(n) AS max_n
           FROM vault_page_versions
           GROUP BY path
         ) latest ON latest.path = v.path AND latest.max_n = v.n
         WHERE NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = v.path)
           AND NOT EXISTS (SELECT 1 FROM vault_page_deleted d WHERE d.path = v.path)`,
      ).all() as { path: string; n: number; hash: string; size: number }[];
      if (untracked.length === 0) return 0;

      const ins = this.db.prepare(
        `INSERT OR IGNORE INTO vault_page_deleted (path, deleted_at, deleted_by, last_n, last_hash, last_size)
         VALUES (?, ?, '', ?, ?, ?)`,
      );
      for (const r of untracked) {
        ins.run(r.path, markedAt, r.n, r.hash, r.size);
      }
      return untracked.length;
    });
  }

  /**
   * Permanently remove a deleted page's versions, seen marks, deleted row, and unreferenced blobs.
   * Refuses (returns false) for any path that is living in `vault_files` or not marked deleted.
   */
  forget(path: string, dropSeenBlob?: (hash: string) => void): boolean {
    let historyHashes: string[] = [];
    let seenHashes: Set<string> = new Set();
    const removed = this.withSavepoint("hist_forget", () => {
      if (this.db.prepare("SELECT 1 FROM vault_files WHERE path = ? LIMIT 1").get(path)) return false;
      if (!this.db.prepare("SELECT 1 FROM vault_page_deleted WHERE path = ? LIMIT 1").get(path)) return false;
      historyHashes = (this.db.prepare(
        "SELECT DISTINCT hash FROM vault_page_versions WHERE path = ?",
      ).all(path) as { hash: string }[]).map((r) => r.hash);
      seenHashes = new Set<string>();
      for (const r of this.db.prepare("SELECT DISTINCT hash FROM vault_user_seen WHERE path = ?").all(path) as { hash: string }[]) {
        seenHashes.add(r.hash);
      }
      for (const r of this.db.prepare("SELECT DISTINCT hash FROM vault_seen WHERE path = ?").all(path) as { hash: string }[]) {
        seenHashes.add(r.hash);
      }
      this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(path);
      this.db.prepare("DELETE FROM vault_page_versions WHERE path = ?").run(path);
      this.db.prepare("DELETE FROM vault_user_seen WHERE path = ?").run(path);
      this.db.prepare("DELETE FROM vault_seen WHERE path = ?").run(path);
      return true;
    });
    if (!removed) return false;
    for (const h of historyHashes) this.dropBlob(h);
    if (dropSeenBlob) {
      for (const h of seenHashes) dropSeenBlob(h);
    }
    return true;
  }

  /**
   * Remove up to `batchSize` (default 500) expired deleted pages in a single transaction,
   * dropping any unreferenced history and seen blobs afterwards. Never touches any path
   * currently in `vault_files`. Returns the number removed and whether more expired rows wait.
   */
  pruneExpiredBatch(
    now?: Date,
    dropSeenBlob?: (hash: string) => void,
    batchSize = HISTORY_EXPIRE_BATCH,
  ): { removed: number; more: boolean } {
    const limit = Math.max(1, Math.floor(batchSize));
    const nowMs = (now ?? this.now()).getTime();
    if (!this.db.prepare("SELECT 1 FROM vault_files LIMIT 1").get()) {
      const kept = Number((this.db.prepare("SELECT COUNT(*) AS n FROM vault_page_deleted").get() as { n: number }).n);
      if (kept > 0) {
        if (!this.db.prepare("SELECT 1 FROM vault_meta WHERE key = ?").get(META_HISTORY_EMPTY_VAULT)) {
          this.db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, '1')").run(META_HISTORY_EMPTY_VAULT);
        }
        if (nowMs - this.lastEmptyLogAt >= EMPTY_VAULT_LOG_INTERVAL_MS) {
          this.lastEmptyLogAt = nowMs;
          this.log(`The vault has no pages. Kept the history of ${kept} deleted ${kept === 1 ? "page" : "pages"}.`);
        }
      } else if (
        this.db.prepare("SELECT 1 FROM vault_meta WHERE key IN (?, ?) LIMIT 1")
          .get(META_HISTORY_EMPTY_VAULT, META_HISTORY_PAGES_BACK_AT)
      ) {
        this.db.prepare("DELETE FROM vault_meta WHERE key IN (?, ?)")
          .run(META_HISTORY_EMPTY_VAULT, META_HISTORY_PAGES_BACK_AT);
      }
      return { removed: 0, more: false };
    }
    if (this.db.prepare("SELECT 1 FROM vault_meta WHERE key = ?").get(META_HISTORY_EMPTY_VAULT)) {
      const kept = Number((
        this.db.prepare(
          "SELECT COUNT(*) AS n FROM vault_page_deleted d WHERE NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)",
        ).get() as { n: number }
      ).n);
      let backMs = nowMs;
      this.withSavepoint("hist_pages_back", () => {
        this.db.prepare("DELETE FROM vault_meta WHERE key = ?").run(META_HISTORY_EMPTY_VAULT);
        if (kept > 0) {
          const prevRow = this.db.prepare("SELECT value FROM vault_meta WHERE key = ?")
            .get(META_HISTORY_PAGES_BACK_AT) as { value?: string } | undefined;
          const prevMs = prevRow?.value ? Date.parse(prevRow.value) : Number.NaN;
          if (Number.isFinite(prevMs) && prevMs > nowMs) {
            backMs = prevMs;
          } else {
            this.db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)")
              .run(META_HISTORY_PAGES_BACK_AT, new Date(nowMs).toISOString());
          }
        } else {
          this.db.prepare("DELETE FROM vault_meta WHERE key = ?").run(META_HISTORY_PAGES_BACK_AT);
        }
      });
      if (kept > 0) {
        const untilDate = new Date(backMs + HISTORY_DELETED_TTL_MS).toISOString().slice(0, 10);
        this.log(`Pages are back. The history of ${kept} deleted ${kept === 1 ? "page" : "pages"} is kept until ${untilDate}.`);
      }
      return { removed: 0, more: false };
    }
    const backRow = this.db.prepare("SELECT value FROM vault_meta WHERE key = ?")
      .get(META_HISTORY_PAGES_BACK_AT) as { value?: string } | undefined;
    if (backRow?.value) {
      const backMs = Date.parse(backRow.value);
      if (Number.isFinite(backMs) && backMs > nowMs) {
        if (!this.loggedFuturePagesBack) {
          this.loggedFuturePagesBack = true;
          const kept = Number((
            this.db.prepare(
              "SELECT COUNT(*) AS n FROM vault_page_deleted d WHERE NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)",
            ).get() as { n: number }
          ).n);
          const backDate = backRow.value.slice(0, 10);
          const untilDate = new Date(backMs + HISTORY_DELETED_TTL_MS).toISOString().slice(0, 10);
          this.log(`The remembered pages-back date (${backDate}) is ahead of the clock. The history of ${kept} deleted ${kept === 1 ? "page" : "pages"} is kept until ${untilDate}.`);
        }
        return { removed: 0, more: false };
      }
      if (Number.isFinite(backMs) && nowMs - backMs < HISTORY_DELETED_TTL_MS) {
        return { removed: 0, more: false };
      }
      this.db.prepare("DELETE FROM vault_meta WHERE key = ?").run(META_HISTORY_PAGES_BACK_AT);
    }
    const cutoffIso = new Date(nowMs - HISTORY_DELETED_TTL_MS).toISOString();
    const rows = this.db.prepare(
      `SELECT path, deleted_at
       FROM vault_page_deleted
       WHERE deleted_at <= ?
       ORDER BY deleted_at ASC, path ASC
       LIMIT ?`,
    ).all(cutoffIso, limit + 1) as { path: string; deleted_at: string }[];
    if (rows.length === 0) return { removed: 0, more: false };

    const more = rows.length > limit;
    const slice = more ? rows.slice(0, limit) : rows;
    const expired: string[] = [];
    for (const r of slice) {
      const deletedMs = Date.parse(r.deleted_at);
      if (Number.isFinite(deletedMs) && nowMs - deletedMs >= HISTORY_DELETED_TTL_MS) {
        expired.push(r.path);
      }
    }
    if (expired.length === 0) return { removed: 0, more: false };

    const checkLiving = this.db.prepare("SELECT 1 FROM vault_files WHERE path = ? LIMIT 1");
    const selHistHashes = this.db.prepare("SELECT DISTINCT hash FROM vault_page_versions WHERE path = ?");
    const selUserSeenHashes = this.db.prepare("SELECT DISTINCT hash FROM vault_user_seen WHERE path = ?");
    const selSeenHashes = this.db.prepare("SELECT DISTINCT hash FROM vault_seen WHERE path = ?");
    const delDeleted = this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?");
    const delVersions = this.db.prepare("DELETE FROM vault_page_versions WHERE path = ?");
    const delUserSeen = this.db.prepare("DELETE FROM vault_user_seen WHERE path = ?");
    const delSeen = this.db.prepare("DELETE FROM vault_seen WHERE path = ?");

    const historyHashes = new Set<string>();
    const seenHashes = new Set<string>();
    const removed = this.withSavepoint("hist_expire", () => {
      let count = 0;
      for (const path of expired) {
        if (checkLiving.get(path)) {
          delDeleted.run(path);
          continue;
        }
        for (const r of selHistHashes.all(path) as { hash: string }[]) {
          historyHashes.add(r.hash);
        }
        for (const r of selUserSeenHashes.all(path) as { hash: string }[]) {
          seenHashes.add(r.hash);
        }
        for (const r of selSeenHashes.all(path) as { hash: string }[]) {
          seenHashes.add(r.hash);
        }
        delDeleted.run(path);
        delVersions.run(path);
        delUserSeen.run(path);
        delSeen.run(path);
        count++;
      }
      return count;
    });

    for (const h of historyHashes) this.dropBlob(h);
    if (dropSeenBlob) {
      for (const h of seenHashes) dropSeenBlob(h);
    }
    return { removed, more };
  }

  /**
   * Remove deleted pages (their versions, seen marks, rows, and unreferenced blobs) once 30 days
   * have passed since `deleted_at`, in 500-page transactions. Never touches any path currently
   * in `vault_files`.
   */
  pruneExpired(now?: Date, dropSeenBlob?: (hash: string) => void, batchSize = HISTORY_EXPIRE_BATCH): number {
    let total = 0;
    while (true) {
      const { removed, more } = this.pruneExpiredBatch(now, dropSeenBlob, batchSize);
      total += removed;
      if (!more) break;
    }
    return total;
  }

  /** Remove blob files in `history/` that no row in `vault_page_versions` references. */
  pruneOrphans(): number {
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      return 0;
    }
    if (entries.length === 0) return 0;
    const referenced = new Set(
      (this.db.prepare("SELECT DISTINCT hash FROM vault_page_versions").all() as { hash: string }[]).map((r) => r.hash),
    );
    let removed = 0;
    for (const name of entries) {
      if (referenced.has(name)) continue;
      try {
        unlinkSync(join(this.dir, name));
        removed++;
      } catch {
        /* ignore directories or vanished files */
      }
    }
    return removed;
  }

  list(path: string, limit = -1): PageVersionRow[] {
    return this.db.prepare(
      "SELECT path, n, hash, size, author, at, after_delete_at FROM vault_page_versions WHERE path = ? ORDER BY n DESC LIMIT ?",
    ).all(path, limit) as PageVersionRow[];
  }

  latest(path: string): PageVersionRow | undefined {
    return this.db.prepare(
      "SELECT path, n, hash, size, author, at, after_delete_at FROM vault_page_versions WHERE path = ? ORDER BY n DESC LIMIT 1",
    ).get(path) as PageVersionRow | undefined;
  }

  get(path: string, n: number): PageVersionRow | undefined {
    return this.db.prepare(
      "SELECT path, n, hash, size, author, at, after_delete_at FROM vault_page_versions WHERE path = ? AND n = ?",
    ).get(path, n) as PageVersionRow | undefined;
  }

  /** Newest version number for `path` matching `hash`, when its stored text still exists. */
  findByHash(path: string, hash: string): number | undefined {
    if (!/^[a-f0-9]{64}$/.test(hash)) return undefined;
    const row = this.db.prepare(
      "SELECT n FROM vault_page_versions WHERE path = ? AND hash = ? ORDER BY n DESC LIMIT 1",
    ).get(path, hash) as { n?: number } | undefined;
    if (row?.n === undefined) return undefined;
    return existsSync(join(this.dir, hash)) ? row.n : undefined;
  }

  readContent(hash: string): Buffer | undefined {
    if (!/^[a-f0-9]{64}$/.test(hash)) return undefined;
    try {
      return readFileSync(join(this.dir, hash));
    } catch {
      return undefined;
    }
  }

  /**
   * Return sorted destination paths under `to` that are kept in `vault_page_deleted` and would
   * be landed on by moving folder `from` to `to`. Checks living `vault_files`, non-deleted
   * `vault_page_versions`, and any caller-supplied source paths under `from`.
   */
  deletedClashesForFolderMove(from: string, to: string, extraPaths?: Iterable<string>): string[] {
    if (from === to) return [];
    const toPattern = `${likeEscape(to)}/%`;
    const deletedTargets = new Set(
      (this.db.prepare(
        `SELECT d.path FROM vault_page_deleted d
         WHERE (d.path = ? OR d.path LIKE ? ESCAPE '\\')
           AND NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)`,
      ).all(to, toPattern) as { path: string }[]).map((r) => r.path),
    );
    if (deletedTargets.size === 0) return [];

    const clashes = new Set<string>();
    if (deletedTargets.has(to)) clashes.add(to);

    const fromPrefix = `${from}/`;
    const fromPattern = `${likeEscape(from)}/%`;
    const checkSource = (srcPath: string): void => {
      if (!srcPath.startsWith(fromPrefix)) return;
      const destPath = to + srcPath.slice(from.length);
      if (deletedTargets.has(destPath)) clashes.add(destPath);
    };

    const versionPaths = this.db.prepare(
      `SELECT DISTINCT v.path
       FROM vault_page_versions v
       WHERE v.path LIKE ? ESCAPE '\\'
         AND (
           NOT EXISTS (SELECT 1 FROM vault_page_deleted d WHERE d.path = v.path)
           OR EXISTS (SELECT 1 FROM vault_files f WHERE f.path = v.path)
         )`,
    ).all(fromPattern) as { path: string }[];
    for (const r of versionPaths) checkSource(r.path);

    const filePaths = this.db.prepare(
      "SELECT path FROM vault_files WHERE path LIKE ? ESCAPE '\\'",
    ).all(fromPattern) as { path: string }[];
    for (const r of filePaths) checkSource(r.path);

    if (extraPaths) {
      for (const p of extraPaths) checkSource(p);
    }

    return [...clashes].sort();
  }

  private removeInTx(path: string): string[] {
    if (this.getDeleted(path)) throw new DeletedPageConflictError([path]);
    const list = (this.db.prepare(
      "SELECT DISTINCT hash FROM vault_page_versions WHERE path = ?",
    ).all(path) as { hash: string }[]).map((r) => r.hash);
    if (list.length > 0) {
      this.db.prepare("DELETE FROM vault_page_versions WHERE path = ?").run(path);
    }
    return list;
  }

  remove(path: string): void {
    if (this.getDeleted(path)) throw new DeletedPageConflictError([path]);
    const hashes = this.withSavepoint("hist_remove", () => this.removeInTx(path));
    for (const h of hashes) this.dropBlob(h);
  }

  moved(from: string, to: string): void {
    if (from === to) return;
    if (this.isActiveDeleted(to)) throw new DeletedPageConflictError([to]);
    if (!this.isEligible(to, 0)) {
      if (this.isLiving(from)) {
        const hashes = this.withSavepoint("hist_move_drop", () => {
          this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(from);
          return this.removeInTx(from);
        });
        for (const h of hashes) this.dropBlob(h);
        return;
      }
      this.remove(from);
      return;
    }
    const existingToHashes = this.withSavepoint("hist_move", () => {
      if (this.isActiveDeleted(to)) throw new DeletedPageConflictError([to]);
      if (this.getDeleted(from)) {
        if (this.isLiving(from)) {
          this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(from);
        } else {
          throw new DeletedPageConflictError([from]);
        }
      }
      if (this.getDeleted(to)) {
        this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(to);
      }
      const list = (this.db.prepare(
        "SELECT DISTINCT hash FROM vault_page_versions WHERE path = ?",
      ).all(to) as { hash: string }[]).map((r) => r.hash);
      if (list.length > 0) {
        this.db.prepare("DELETE FROM vault_page_versions WHERE path = ?").run(to);
      }
      this.db.prepare("UPDATE vault_page_versions SET path = ? WHERE path = ?").run(to, from);
      return list;
    });
    for (const h of existingToHashes) this.dropBlob(h);
  }

  movedFolder(from: string, to: string): void {
    if (from === to) return;
    const clashes = this.deletedClashesForFolderMove(from, to);
    if (clashes.length > 0) throw new DeletedPageConflictError(clashes);
    const pattern = `${likeEscape(from)}/%`;
    const toDrop = new Set<string>();
    this.withSavepoint("hist_move_folder", () => {
      const innerClashes = this.deletedClashesForFolderMove(from, to);
      if (innerClashes.length > 0) throw new DeletedPageConflictError(innerClashes);
      this.db.prepare(
        `DELETE FROM vault_page_deleted
         WHERE path LIKE ? ESCAPE '\\'
           AND EXISTS (SELECT 1 FROM vault_files f WHERE f.path = vault_page_deleted.path)`,
      ).run(pattern);
      const paths = (this.db.prepare(
        `SELECT DISTINCT v.path
         FROM vault_page_versions v
         WHERE v.path LIKE ? ESCAPE '\\'
           AND NOT EXISTS (SELECT 1 FROM vault_page_deleted d WHERE d.path = v.path)`,
      ).all(pattern) as { path: string }[]).map((r) => r.path);
      for (const oldPath of paths) {
        const nextPath = to + oldPath.slice(from.length);
        if (this.isActiveDeleted(nextPath)) throw new DeletedPageConflictError([nextPath]);
        if (!this.isEligible(nextPath, 0)) {
          for (const h of this.removeInTx(oldPath)) toDrop.add(h);
          continue;
        }
        if (this.getDeleted(nextPath)) {
          this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(nextPath);
        }
        const existingTo = (this.db.prepare(
          "SELECT DISTINCT hash FROM vault_page_versions WHERE path = ?",
        ).all(nextPath) as { hash: string }[]).map((r) => r.hash);
        if (existingTo.length > 0) {
          this.db.prepare("DELETE FROM vault_page_versions WHERE path = ?").run(nextPath);
          for (const h of existingTo) toDrop.add(h);
        }
        this.db.prepare("UPDATE vault_page_versions SET path = ? WHERE path = ?").run(nextPath, oldPath);
      }
    });
    for (const h of toDrop) this.dropBlob(h);
  }

  /** Drop one history blob from disk if no row in `vault_page_versions` still references it. */
  dropBlob(hash: string): void {
    if (this.db.prepare("SELECT 1 FROM vault_page_versions WHERE hash = ? LIMIT 1").get(hash)) return;
    try {
      unlinkSync(join(this.dir, hash));
    } catch {
      /* already removed */
    }
  }

  private writeBlob(hash: string, data: Buffer): void {
    const file = join(this.dir, hash);
    if (!existsSync(file)) writeFileSync(file, data, { mode: 0o600 });
  }

  private isSeenHash(path: string, hash: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM vault_user_seen WHERE path = ? AND hash = ? LIMIT 1",
    ).get(path, hash);
  }

  private pruneInTx(path: string): Set<string> {
    const rows = this.db.prepare(
      "SELECT n, hash FROM vault_page_versions WHERE path = ? ORDER BY n DESC",
    ).all(path) as { n: number; hash: string }[];
    const hashes = new Set<string>();
    if (rows.length <= HISTORY_MAX_VERSIONS) return hashes;
    const seenHashes = new Set(
      (this.db.prepare(
        "SELECT DISTINCT hash FROM vault_user_seen WHERE path = ?",
      ).all(path) as { hash: string }[]).map((r) => r.hash),
    );
    const keptHashes = new Set(rows.slice(0, HISTORY_MAX_VERSIONS).map((r) => r.hash));
    const excess = rows.slice(HISTORY_MAX_VERSIONS);
    const del = this.db.prepare("DELETE FROM vault_page_versions WHERE path = ? AND n = ?");
    for (const r of excess) {
      if (seenHashes.has(r.hash) && !keptHashes.has(r.hash)) {
        keptHashes.add(r.hash);
        continue;
      }
      del.run(path, r.n);
      hashes.add(r.hash);
    }
    return hashes;
  }
}
