/**
 * What changed in the vault since the owner last looked (ADR 0003, PRODUCT.md §4.2).
 *
 * Bots edit files directly, so there are no changesets to undo. Peers keeps, per file, its
 * current hash and who most likely changed it, and, per page, the version the owner last
 * saw. A page whose hash differs from the seen one shows its changed lines until the owner
 * has looked at it. The first scan of a vault counts everything as seen.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { diffLines, type Hunk } from "./diff.ts";
import { DeletedPageConflictError } from "./history.ts";
import { assertNoSymlink, PolicyError, readVaultFileNoFollow } from "./paths.ts";
import { primaryOwnerId } from "./state.ts";
import { isVisibleVaultFile, kindOf, MAX_FILE_BYTES, type Vault } from "./vault.ts";

export type Attribution = { author: string; outsideScope: boolean; viaTrigger?: boolean };
export type FileChange = { path: string; op: "write" | "delete"; author: string; outsideScope: boolean; created: boolean; viaTrigger?: boolean };
export type FileWriteRecord = {
  path: string;
  data: Buffer;
  hash: string;
  size: number;
  author: string;
  at: string;
  forceNewVersion?: boolean;
  tookOverFrom?: string;
};
export type FileDeleteInfo = { author: string; at: string };
export type FileRow = { path: string; hash: string; size: number; mtime_ms: number; author: string; outside_scope: number; updated_at: string; hooks_pending?: number };
export type HomeFileRow = FileRow & { seen_hash?: string | null };
export type FileTrackerHook = {
  name: string;
  onWrite?: (rec: FileWriteRecord) => void;
  onDelete?: (rel: string, info?: FileDeleteInfo) => void;
  onMoved?: (from: string, to: string) => void;
  onMovedFolder?: (from: string, to: string) => void;
};
export type TakeOverDeletedHandler = (rec: {
  path: string;
  hash: string;
  size: number;
  at: string;
}) => { oldPath: string; afterCommit?: () => void } | undefined;

const SEEN_LIMIT = 1024 * 1024;

function errorKind(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code) return code;
    const name = (err as Error).name;
    if (typeof name === "string" && name) return name;
  }
  return "Error";
}

export const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** Mark every file already tracked in `vault_files` as seen for a new user (ADR 0014). */
export function seedUserBaselineSql(
  db: DatabaseSync,
  root: string,
  blobDir: string,
  userId: string,
  atIso: string,
): void {
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });
  const rows = db.prepare("SELECT path, hash FROM vault_files").all() as { path: string; hash: string }[];
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)",
  );
  const runAll = (): void => {
    for (const r of rows) {
      let hash = r.hash;
      const k = kindOf(r.path);
      if (k === "page" || k === "text") {
        const existingBlob = join(blobDir, hash);
        if (!existsSync(existingBlob)) {
          try {
            const read = readVaultFileNoFollow(root, r.path, { maxBytes: MAX_FILE_BYTES });
            if (read) {
              hash = sha256(read.data);
              if (read.data.length <= SEEN_LIMIT) {
                const file = join(blobDir, hash);
                if (!existsSync(file)) writeFileSync(file, read.data, { mode: 0o600 });
              }
            }
          } catch {
            /* vanished on disk or symlink; keep recorded hash */
          }
        }
      }
      stmt.run(userId, r.path, hash, atIso);
    }
  };
  let startedTx = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    startedTx = true;
  } catch {
    /* caller may already hold a transaction */
  }
  try {
    runAll();
    if (startedTx) db.exec("COMMIT");
  } catch (err) {
    if (startedTx) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    }
    throw err;
  }
}

export class FileTracker {
  private readonly root: string;
  private readonly db: DatabaseSync;
  private readonly vault: Vault;
  private readonly blobDir: string;
  private readonly now: () => Date;
  private readonly attribute: (rel: string) => Attribution;
  private readonly defaultUserId: () => string;
  private readonly activeUserIds: () => string[];
  private readonly hooks: FileTrackerHook[];
  private readonly onTakeOverDeleted?: TakeOverDeletedHandler;
  private readonly log: (line: string) => void;
  private readonly pendingDeletes = new Map<string, FileDeleteInfo>();
  private readonly loggedHookFailures = new Set<string>();
  private readonly loggedUnreadableFiles = new Set<string>();
  private readonly loggedUnreadableDirs = new Set<string>();
  private rootReadable = false;
  private deferredSeenDrops: Set<string> | null = null;
  private deferredAfterCommit: (() => void)[] | null = null;

  constructor(args: {
    root: string; db: DatabaseSync; vault: Vault; blobDir: string; now: () => Date;
    attribute: (rel: string) => Attribution;
    defaultUserId?: () => string;
    activeUserIds?: () => string[];
    hooks?: FileTrackerHook[];
    onTakeOverDeleted?: TakeOverDeletedHandler;
    log?: (line: string) => void;
    onWrite?: (rec: FileWriteRecord) => void;
    onDelete?: (rel: string, info?: FileDeleteInfo) => void;
    onMoved?: (from: string, to: string) => void;
    onMovedFolder?: (from: string, to: string) => void;
  }) {
    this.root = args.root;
    this.db = args.db;
    this.vault = args.vault;
    this.blobDir = args.blobDir;
    this.now = args.now;
    this.attribute = args.attribute;
    this.defaultUserId = args.defaultUserId ?? (() => primaryOwnerId(this.db));
    this.activeUserIds = args.activeUserIds ?? (() => [this.defaultUserId()]);
    this.log = args.log ?? ((line) => console.warn(line));
    if (args.onTakeOverDeleted) this.onTakeOverDeleted = args.onTakeOverDeleted;
    this.hooks = [...(args.hooks ?? [])];
    if (args.onWrite || args.onDelete || args.onMoved || args.onMovedFolder) {
      this.hooks.push({
        name: "hook",
        ...(args.onWrite ? { onWrite: args.onWrite } : {}),
        ...(args.onDelete ? { onDelete: args.onDelete } : {}),
        ...(args.onMoved ? { onMoved: args.onMoved } : {}),
        ...(args.onMovedFolder ? { onMovedFolder: args.onMovedFolder } : {}),
      });
    }
    mkdirSync(this.blobDir, { recursive: true, mode: 0o700 });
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

  private scheduleSeenDrop(hashes: Iterable<string>): void {
    if (this.deferredSeenDrops) {
      for (const h of hashes) this.deferredSeenDrops.add(h);
      return;
    }
    for (const h of hashes) this.dropBlob(h);
  }

  private scheduleAfterCommit(fn: () => void): void {
    if (this.deferredAfterCommit) {
      this.deferredAfterCommit.push(fn);
      return;
    }
    fn();
  }

  private runHooks(path: string, invoke: (hook: FileTrackerHook) => void): boolean {
    let ok = true;
    const safePath = path.replace(/[\r\n]+/g, " ");
    for (let i = 0; i < this.hooks.length; i++) {
      const hook = this.hooks[i]!;
      const sp = `ft_hook_${i}`;
      try {
        this.withSavepoint(sp, () => invoke(hook));
      } catch (err) {
        if (err instanceof DeletedPageConflictError) throw err;
        ok = false;
        if (!this.loggedHookFailures.has(path)) {
          this.loggedHookFailures.add(path);
          this.log(`file hook ${hook.name} failed (${safePath}): ${errorKind(err)}`);
        }
      }
    }
    if (ok) this.loggedHookFailures.delete(path);
    return ok;
  }

  private runWriteHooks(rec: FileWriteRecord): boolean {
    return this.runHooks(rec.path, (hook) => hook.onWrite?.(rec));
  }

  private runDeleteHooks(rel: string, info: FileDeleteInfo): boolean {
    return this.runHooks(rel, (hook) => hook.onDelete?.(rel, info));
  }

  private runMovedHooks(from: string, to: string): boolean {
    return this.runHooks(to, (hook) => hook.onMoved?.(from, to));
  }

  private runMovedFolderHooks(from: string, to: string): boolean {
    return this.runHooks(to, (hook) => hook.onMovedFolder?.(from, to));
  }

  row(rel: string): FileRow | undefined {
    return this.db.prepare("SELECT * FROM vault_files WHERE path = ?").get(rel) as FileRow | undefined;
  }

  hashOf(rel: string): string | null {
    try {
      const read = readVaultFileNoFollow(this.root, rel, { maxBytes: MAX_FILE_BYTES });
      return read ? sha256(read.data) : null;
    } catch {
      return null;
    }
  }

  isEmpty(): boolean {
    return !(this.db.prepare("SELECT 1 FROM vault_files LIMIT 1").get());
  }

  /**
   * True only before the vault has ever tracked a file (no living files, no page history,
   * and no deleted-page rows). An emptied vault whose history is still held for 30 days
   * is NOT a baseline, so returning files continue their history and seen marks.
   */
  isBaseline(): boolean {
    if (this.db.prepare("SELECT 1 FROM vault_files LIMIT 1").get()) return false;
    if (this.db.prepare("SELECT 1 FROM vault_page_versions LIMIT 1").get()) return false;
    if (this.db.prepare("SELECT 1 FROM vault_page_deleted LIMIT 1").get()) return false;
    return true;
  }

  /** Whether the most recent `scan()` succeeded in listing the vault's root folder. */
  get lastScanReadRoot(): boolean {
    return this.rootReadable;
  }

  private existsRealFile(rel: string): boolean {
    try {
      assertNoSymlink(this.root, rel);
      const st = lstatSync(join(this.root, rel));
      return st.isFile() && !st.isSymbolicLink() && isVisibleVaultFile(rel, st.size);
    } catch {
      return false;
    }
  }

  private logUnreadable(kind: "file" | "folder", rel: string, err: unknown): void {
    const set = kind === "folder" ? this.loggedUnreadableDirs : this.loggedUnreadableFiles;
    if (set.has(rel)) return;
    set.add(rel);
    const safePath = (rel || ".").replace(/[\r\n]+/g, " ");
    this.log(`unreadable ${kind} (${safePath}): ${errorKind(err)}`);
  }

  private collectSeenHashes(rel: string): Set<string> {
    const hashes = new Set<string>();
    for (const r of this.db.prepare("SELECT DISTINCT hash FROM vault_user_seen WHERE path = ?").all(rel) as { hash: string }[]) {
      hashes.add(r.hash);
    }
    for (const r of this.db.prepare("SELECT DISTINCT hash FROM vault_seen WHERE path = ?").all(rel) as { hash: string }[]) {
      hashes.add(r.hash);
    }
    return hashes;
  }

  private moveSeenInTx(from: string, to: string): Set<string> {
    const replacedHashes = new Set<string>();
    const rows = this.db.prepare(
      "SELECT user_id, hash, seen_at FROM vault_user_seen WHERE path = ?",
    ).all(from) as { user_id: string; hash: string; seen_at: string }[];
    for (const r of rows) {
      const existingTo = this.db.prepare(
        "SELECT hash FROM vault_user_seen WHERE user_id = ? AND path = ?",
      ).get(r.user_id, to) as { hash?: string } | undefined;
      if (existingTo?.hash && existingTo.hash !== r.hash) replacedHashes.add(existingTo.hash);
      this.db.prepare("DELETE FROM vault_user_seen WHERE user_id = ? AND path = ?").run(r.user_id, from);
      this.db.prepare(
        "INSERT OR REPLACE INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)",
      ).run(r.user_id, to, r.hash, r.seen_at);
    }
    this.db.prepare("UPDATE OR REPLACE vault_seen SET path = ? WHERE path = ?").run(to, from);
    return replacedHashes;
  }

  private recordDelete(rel: string, opts: { at?: string } = {}): FileChange {
    const who = this.attribute(rel);
    const at = opts.at ?? this.now().toISOString();
    const info: FileDeleteInfo = { author: who.author, at };
    const hasHistory = !!this.db.prepare("SELECT 1 FROM vault_page_versions WHERE path = ? LIMIT 1").get(rel);
    let dropSeen: Set<string> | undefined;
    let hooksOk = true;
    this.withSavepoint("ft_delete", () => {
      this.db.prepare("DELETE FROM vault_files WHERE path = ?").run(rel);
      if (!hasHistory) {
        dropSeen = this.collectSeenHashes(rel);
        this.db.prepare("DELETE FROM vault_user_seen WHERE path = ?").run(rel);
        this.db.prepare("DELETE FROM vault_seen WHERE path = ?").run(rel);
      }
      hooksOk = this.runDeleteHooks(rel, info);
    });
    if (dropSeen && dropSeen.size > 0) this.scheduleSeenDrop(dropSeen);
    if (hooksOk) this.pendingDeletes.delete(rel);
    else this.pendingDeletes.set(rel, info);
    return { path: rel, op: "delete", author: who.author, outsideScope: who.outsideScope, created: false, ...(who.viaTrigger ? { viaTrigger: true } : {}) };
  }

  /** Reconcile the disk with what Peers knows. Returns the changes found. */
  scan(opts?: { collectBaseline?: Map<string, { data: Buffer; hash: string }> }): FileChange[] {
    const unreadableDirs = new Set<string>();
    let rootListed = true;
    const listed = this.vault.files({
      onUnreadableDir: (rel, err) => {
        unreadableDirs.add(rel);
        if (rel === "") rootListed = false;
        this.logUnreadable("folder", rel, err);
      },
    });
    this.rootReadable = rootListed;
    if (!rootListed) return [];

    const isUnderUnreadable = (rel: string): boolean => {
      for (const dir of unreadableDirs) {
        if (!dir || rel === dir || rel.startsWith(`${dir}/`)) return true;
      }
      return false;
    };

    const baseline = this.isBaseline();
    const present = new Set<string>();
    for (const f of listed) present.add(f.path);
    const out: FileChange[] = [];

    if (baseline) {
      const baselineAt = this.now().toISOString();
      const ids = this.activeUserIds();
      const userIds = ids.length ? ids : [this.defaultUserId()];
      const insertFile = this.db.prepare(
        `INSERT INTO vault_files (path, hash, size, mtime_ms, author, outside_scope, updated_at, hooks_pending) VALUES (?, ?, ?, ?, 'external', 0, ?, 0)
         ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, size = excluded.size, mtime_ms = excluded.mtime_ms,
           author = excluded.author, outside_scope = excluded.outside_scope, updated_at = excluded.updated_at, hooks_pending = 0`,
      );
      const insertSeen = this.db.prepare(
        `INSERT INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, path) DO UPDATE SET hash = excluded.hash, seen_at = excluded.seen_at`,
      );
      const writtenBlobs = new Set<string>();
      const collect = opts?.collectBaseline;
      let collectedBytes = 0;
      const MAX_COLLECT_BYTES = 64 * 1024 * 1024;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const f of listed) {
          if (!isVisibleVaultFile(f.path, f.size)) continue;
          let read: { data: Buffer; stat: { size: number; mtimeMs: number } } | undefined;
          try {
            read = readVaultFileNoFollow(this.root, f.path, { trustAncestors: true, maxBytes: MAX_FILE_BYTES });
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (!(err instanceof PolicyError || code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR")) {
              this.logUnreadable("file", f.path, err);
            }
            continue;
          }
          if (!read || !isVisibleVaultFile(f.path, read.stat.size)) continue;
          const { data } = read;
          this.loggedUnreadableFiles.delete(f.path);
          const hash = sha256(data);
          insertFile.run(f.path, hash, f.size, f.mtime, baselineAt);
          const k = kindOf(f.path);
          if ((k === "page" || k === "text") && data.length <= SEEN_LIMIT) {
            if (!writtenBlobs.has(hash)) {
              const file = join(this.blobDir, hash);
              if (!existsSync(file)) writeFileSync(file, data, { mode: 0o600 });
              writtenBlobs.add(hash);
            }
            if (collect && collectedBytes + data.length <= MAX_COLLECT_BYTES) {
              collect.set(f.path, { data, hash });
              collectedBytes += data.length;
            }
          }
          for (const uid of userIds) insertSeen.run(uid, f.path, hash, baselineAt);
        }
        this.db.exec("COMMIT");
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
      return out;
    }

    const allKnown = this.db.prepare("SELECT * FROM vault_files").all() as FileRow[];
    const knownMap = new Map<string, FileRow>();
    for (const row of allKnown) knownMap.set(row.path, row);

    let inTx = false;
    let scanAt: string | undefined;
    const deferredDrops = new Set<string>();
    const deferredCallbacks: (() => void)[] = [];
    const ensureTx = (): string => {
      if (!inTx) {
        this.db.exec("BEGIN IMMEDIATE");
        inTx = true;
        this.deferredSeenDrops = deferredDrops;
        this.deferredAfterCommit = deferredCallbacks;
      }
      scanAt ??= this.now().toISOString();
      return scanAt;
    };

    try {
      // 1. Process disappeared files first so moves on disk are marked deleted before new files are evaluated.
      for (const row of allKnown) {
        if (present.has(row.path) || isUnderUnreadable(row.path)) continue;
        const at = ensureTx();
        const c = this.record(row.path, { at, fromScan: true });
        if (c) out.push(c);
      }
      // 2. Process new or modified files on disk.
      for (const f of listed) {
        const known = knownMap.get(f.path);
        if (known && !known.hooks_pending && known.size === f.size && known.mtime_ms === f.mtime) continue;
        const at = ensureTx();
        const c = this.record(f.path, { at, size: f.size, mtime: f.mtime, trustAncestors: true, fromScan: true });
        if (c) out.push(c);
      }
      // 3. Retry any delete hooks that failed in an earlier pass.
      for (const [rel, info] of [...this.pendingDeletes.entries()]) {
        if (present.has(rel)) {
          this.pendingDeletes.delete(rel);
          continue;
        }
        if (isUnderUnreadable(rel)) continue;
        ensureTx();
        if (this.runDeleteHooks(rel, info)) this.pendingDeletes.delete(rel);
      }
      if (inTx) this.db.exec("COMMIT");
    } catch (err) {
      if (inTx) {
        try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      }
      throw err;
    } finally {
      this.deferredSeenDrops = null;
      this.deferredAfterCommit = null;
    }

    if (inTx) {
      for (const h of deferredDrops) this.dropBlob(h);
      for (const fn of deferredCallbacks) fn();
    }

    for (const dir of [...this.loggedUnreadableDirs]) {
      if (!unreadableDirs.has(dir) && !isUnderUnreadable(dir)) {
        this.loggedUnreadableDirs.delete(dir);
      }
    }
    for (const rel of [...this.loggedUnreadableFiles]) {
      if (!present.has(rel) && !isUnderUnreadable(rel)) {
        this.loggedUnreadableFiles.delete(rel);
      }
    }
    return out;
  }

  /** A watcher hint for one path. Returns the change, or undefined when nothing changed. */
  touch(rel: string, opts?: { forceNewVersion?: boolean }): FileChange | undefined {
    return this.record(rel, opts);
  }

  private record(
    rel: string,
    opts: { baseline?: boolean; at?: string; size?: number; mtime?: number; forceNewVersion?: boolean; trustAncestors?: boolean; fromScan?: boolean } = {},
  ): FileChange | undefined {
    const prior = this.row(rel);
    if (!isVisibleVaultFile(rel)) {
      this.loggedUnreadableFiles.delete(rel);
      if (!prior) return undefined;
      return this.recordDelete(rel, opts.at ? { at: opts.at } : {});
    }
    let read: { data: Buffer; stat: { size: number; mtimeMs: number } } | undefined;
    try {
      read = readVaultFileNoFollow(this.root, rel, {
        ...(opts.trustAncestors ? { trustAncestors: true } : {}),
        maxBytes: MAX_FILE_BYTES,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (err instanceof PolicyError || code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
        this.loggedUnreadableFiles.delete(rel);
        if (!prior) return undefined;
        return this.recordDelete(rel, opts.at ? { at: opts.at } : {});
      }
      this.logUnreadable("file", rel, err);
      return undefined;
    }
    if (!read || !isVisibleVaultFile(rel, read.stat.size)) {
      this.loggedUnreadableFiles.delete(rel);
      if (!prior) return undefined;
      return this.recordDelete(rel, opts.at ? { at: opts.at } : {});
    }
    const { data, stat: st } = read;
    this.loggedUnreadableFiles.delete(rel);
    const hash = sha256(data);
    const size = opts.size ?? st.size;
    const mtime = opts.mtime ?? st.mtimeMs;
    if (prior && prior.hash === hash) {
      if (prior.hooks_pending) {
        const ok = this.runWriteHooks({
          path: rel, data, hash, size, author: prior.author, at: prior.updated_at,
          ...(opts.forceNewVersion ? { forceNewVersion: true } : {}),
        });
        this.db.prepare("UPDATE vault_files SET size = ?, mtime_ms = ?, hooks_pending = ? WHERE path = ?")
          .run(size, mtime, ok ? 0 : 1, rel);
        return undefined;
      }
      this.db.prepare("UPDATE vault_files SET size = ?, mtime_ms = ? WHERE path = ?").run(size, mtime, rel);
      return undefined;
    }
    const who: Attribution = opts.baseline ? { author: "external", outsideScope: false } : this.attribute(rel);
    const at = opts.at ?? this.now().toISOString();
    if (opts.baseline) {
      this.db.prepare(
        `INSERT INTO vault_files (path, hash, size, mtime_ms, author, outside_scope, updated_at, hooks_pending) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, size = excluded.size, mtime_ms = excluded.mtime_ms,
           author = excluded.author, outside_scope = excluded.outside_scope, updated_at = excluded.updated_at, hooks_pending = 0`,
      ).run(rel, hash, size, mtime, who.author, who.outsideScope ? 1 : 0, at);
      const ids = this.activeUserIds();
      for (const uid of ids.length ? ids : [this.defaultUserId()]) {
        this.markSeen(rel, data, uid);
      }
      return undefined;
    }
    this.pendingDeletes.delete(rel);

    // If a move on disk emitted the new path before the old path, reconcile any vanished
    // tracked file with the same hash before checking for a unique deleted-page takeover.
    if (!prior && !opts.fromScan && data.length > 0 && this.onTakeOverDeleted) {
      const samePathDeleted = !!this.db.prepare("SELECT 1 FROM vault_page_deleted WHERE path = ? LIMIT 1").get(rel);
      if (!samePathDeleted) {
        const vanished = this.db.prepare(
          "SELECT path FROM vault_files WHERE hash = ? AND path != ?",
        ).all(hash, rel) as { path: string }[];
        for (const cand of vanished) {
          if (!this.existsRealFile(cand.path)) {
            this.recordDelete(cand.path, { at });
          }
        }
      }
    }

    let replacedSeen: Set<string> | undefined;
    let takeoverAfterCommit: (() => void) | undefined;
    this.withSavepoint("ft_write", () => {
      const takeover = !prior && data.length > 0 && this.onTakeOverDeleted
        ? this.onTakeOverDeleted({ path: rel, hash, size: data.length, at })
        : undefined;
      if (takeover) {
        replacedSeen = this.moveSeenInTx(takeover.oldPath, rel);
        takeoverAfterCommit = takeover.afterCommit;
      }
      const hooksOk = this.runWriteHooks({
        path: rel, data, hash, size, author: who.author, at,
        ...(opts.forceNewVersion ? { forceNewVersion: true } : {}),
        ...(takeover ? { tookOverFrom: takeover.oldPath } : {}),
      });
      this.db.prepare(
        `INSERT INTO vault_files (path, hash, size, mtime_ms, author, outside_scope, updated_at, hooks_pending) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, size = excluded.size, mtime_ms = excluded.mtime_ms,
           author = excluded.author, outside_scope = excluded.outside_scope, updated_at = excluded.updated_at,
           hooks_pending = excluded.hooks_pending`,
      ).run(rel, hash, size, mtime, who.author, who.outsideScope ? 1 : 0, at, hooksOk ? 0 : 1);
    });
    if (replacedSeen && replacedSeen.size > 0) this.scheduleSeenDrop(replacedSeen);
    if (takeoverAfterCommit) this.scheduleAfterCommit(takeoverAfterCommit);
    return { path: rel, op: "write", author: who.author, outsideScope: who.outsideScope, created: !prior, ...(who.viaTrigger ? { viaTrigger: true } : {}) };
  }

  /** Move tracking with a file the owner moved, so it does not show as new. */
  moved(from: string, to: string): void {
    if (from === to) return;
    if (this.db.prepare(
      "SELECT 1 FROM vault_page_deleted d WHERE d.path = ? AND NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path) LIMIT 1",
    ).get(to)) {
      throw new DeletedPageConflictError([to]);
    }
    if (!isVisibleVaultFile(to)) {
      let dropSeen: Set<string> = new Set();
      let hooksOk = true;
      this.withSavepoint("ft_move_hidden", () => {
        if (this.db.prepare("SELECT 1 FROM vault_files WHERE path = ? LIMIT 1").get(from)) {
          this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(from);
        }
        this.db.prepare("DELETE FROM vault_files WHERE path = ?").run(from);
        dropSeen = this.collectSeenHashes(from);
        this.db.prepare("DELETE FROM vault_user_seen WHERE path = ?").run(from);
        this.db.prepare("DELETE FROM vault_seen WHERE path = ?").run(from);
        hooksOk = this.runHooks(from, (hook) => hook.onMoved?.(from, to));
      });
      this.scheduleSeenDrop(dropSeen);
      if (hooksOk) {
        this.pendingDeletes.delete(from);
      } else {
        this.pendingDeletes.set(from, { author: this.attribute(from).author, at: this.now().toISOString() });
      }
      return;
    }
    let replacedHashes: Set<string> = new Set();
    let hooksOk = true;
    this.withSavepoint("ft_move", () => {
      if (this.db.prepare("SELECT 1 FROM vault_files WHERE path = ? LIMIT 1").get(from)) {
        this.db.prepare("DELETE FROM vault_page_deleted WHERE path = ?").run(from);
      }
      this.db.prepare("UPDATE OR REPLACE vault_files SET path = ? WHERE path = ?").run(to, from);
      replacedHashes = this.moveSeenInTx(from, to);
      hooksOk = this.runMovedHooks(from, to);
      if (!hooksOk) {
        this.db.prepare("UPDATE vault_files SET hooks_pending = 1 WHERE path = ?").run(to);
      }
    });
    this.scheduleSeenDrop(replacedHashes);
    if (hooksOk) {
      this.loggedHookFailures.delete(from);
    } else {
      this.pendingDeletes.set(from, { author: this.attribute(from).author, at: this.now().toISOString() });
    }
  }

  movedFolder(from: string, to: string): void {
    if (from === to) return;
    const pattern = `${likeEscape(from)}/%`;
    const toPattern = `${likeEscape(to)}/%`;
    const replacedHashes = new Set<string>();
    let hooksOk = true;
    this.withSavepoint("ft_move_folder", () => {
      const deletedTargets = new Set(
        (this.db.prepare(
          `SELECT d.path FROM vault_page_deleted d
           WHERE (d.path = ? OR d.path LIKE ? ESCAPE '\\')
             AND NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)`,
        ).all(to, toPattern) as { path: string }[]).map((r) => r.path),
      );
      const deletedUnder = new Set(
        (this.db.prepare(
          `SELECT d.path FROM vault_page_deleted d
           WHERE d.path LIKE ? ESCAPE '\\'
             AND NOT EXISTS (SELECT 1 FROM vault_files f WHERE f.path = d.path)`,
        ).all(pattern) as { path: string }[]).map((r) => r.path),
      );
      if (deletedTargets.size > 0) {
        const clashes = new Set<string>();
        if (deletedTargets.has(to)) clashes.add(to);
        for (const r of this.db.prepare("SELECT path FROM vault_files WHERE path LIKE ? ESCAPE '\\'").all(pattern) as { path: string }[]) {
          const nextPath = to + r.path.slice(from.length);
          if (deletedTargets.has(nextPath)) clashes.add(nextPath);
        }
        for (const r of this.db.prepare("SELECT DISTINCT path FROM vault_page_versions WHERE path LIKE ? ESCAPE '\\'").all(pattern) as { path: string }[]) {
          if (deletedUnder.has(r.path)) continue;
          const nextPath = to + r.path.slice(from.length);
          if (deletedTargets.has(nextPath)) clashes.add(nextPath);
        }
        if (clashes.size > 0) throw new DeletedPageConflictError([...clashes]);
      }
      this.db.prepare(
        `DELETE FROM vault_page_deleted
         WHERE path LIKE ? ESCAPE '\\'
           AND EXISTS (SELECT 1 FROM vault_files f WHERE f.path = vault_page_deleted.path)`,
      ).run(pattern);
      for (const table of ["vault_files", "vault_seen"]) {
        const rows = this.db.prepare(`SELECT path FROM ${table} WHERE path LIKE ? ESCAPE '\\'`).all(pattern) as { path: string }[];
        for (const r of rows) {
          if (table === "vault_seen" && deletedUnder.has(r.path)) continue;
          const nextPath = to + r.path.slice(from.length);
          if (isVisibleVaultFile(nextPath)) {
            this.db.prepare(`UPDATE OR REPLACE ${table} SET path = ? WHERE path = ?`).run(nextPath, r.path);
          } else {
            this.db.prepare(`DELETE FROM ${table} WHERE path = ?`).run(r.path);
          }
        }
      }
      const userRows = this.db.prepare(
        "SELECT user_id, path, hash, seen_at FROM vault_user_seen WHERE path LIKE ? ESCAPE '\\'",
      ).all(pattern) as { user_id: string; path: string; hash: string; seen_at: string }[];
      for (const r of userRows) {
        if (deletedUnder.has(r.path)) continue;
        const nextPath = to + r.path.slice(from.length);
        this.db.prepare("DELETE FROM vault_user_seen WHERE user_id = ? AND path = ?").run(r.user_id, r.path);
        if (!isVisibleVaultFile(nextPath)) {
          replacedHashes.add(r.hash);
          continue;
        }
        const existingTo = this.db.prepare(
          "SELECT hash FROM vault_user_seen WHERE user_id = ? AND path = ?",
        ).get(r.user_id, nextPath) as { hash?: string } | undefined;
        if (existingTo?.hash && existingTo.hash !== r.hash) replacedHashes.add(existingTo.hash);
        this.db.prepare(
          "INSERT OR REPLACE INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)",
        ).run(r.user_id, nextPath, r.hash, r.seen_at);
      }
      hooksOk = this.runMovedFolderHooks(from, to);
      if (!hooksOk) {
        const nextPattern = `${likeEscape(to)}/%`;
        this.db.prepare("UPDATE vault_files SET hooks_pending = 1 WHERE path LIKE ? ESCAPE '\\'").run(nextPattern);
      }
    });
    this.scheduleSeenDrop(replacedHashes);
    if (hooksOk) {
      const prefix = `${from}/`;
      for (const p of [...this.loggedHookFailures]) {
        if (p.startsWith(prefix)) this.loggedHookFailures.delete(p);
      }
    }
  }

  // ------------------------------------------------------------------ seen

  /** Seed every existing file in `vault_files` as seen for a newly created user (ADR 0014). */
  seedUserBaseline(userId: string): void {
    seedUserBaselineSql(this.db, this.root, this.blobDir, userId, this.now().toISOString());
  }

  /** The user has looked at this file as it is now (or as `data`). */
  markSeen(rel: string, data?: Buffer, userId = this.defaultUserId(), expected?: string): string | null {
    let buf = data;
    if (!buf) {
      try {
        const read = readVaultFileNoFollow(this.root, rel, { maxBytes: MAX_FILE_BYTES });
        if (!read) return null;
        buf = read.data;
      } catch {
        return null;
      }
    }
    const hash = sha256(buf);
    // Compare and record the very same bytes, even if a watcher has not fired.
    if (expected !== undefined && expected !== hash) return null;
    const old = this.db.prepare("SELECT hash FROM vault_user_seen WHERE user_id = ? AND path = ?").get(userId, rel) as { hash?: string } | undefined;
    if (old?.hash === hash) return hash;
    const k = kindOf(rel);
    if ((k === "page" || k === "text") && buf.length <= SEEN_LIMIT) {
      const file = join(this.blobDir, hash);
      if (!existsSync(file)) writeFileSync(file, buf, { mode: 0o600 });
    }
    this.db.prepare(
      `INSERT INTO vault_user_seen (user_id, path, hash, seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, path) DO UPDATE SET hash = excluded.hash, seen_at = excluded.seen_at`,
    ).run(userId, rel, hash, this.now().toISOString());
    if (old?.hash) this.scheduleSeenDrop([old.hash]);
    return hash;
  }

  /** Unlink a seen blob if no row in `vault_user_seen` still references it. */
  dropSeenBlob(hash: string): void {
    this.dropBlob(hash);
  }

  /** Remove blob files in `seen/` that no row in `vault_user_seen` references. */
  pruneOrphanSeenBlobs(): number {
    let entries: string[];
    try {
      entries = readdirSync(this.blobDir);
    } catch {
      return 0;
    }
    if (entries.length === 0) return 0;
    const referenced = new Set(
      (this.db.prepare("SELECT DISTINCT hash FROM vault_user_seen").all() as { hash: string }[]).map((r) => r.hash),
    );
    let removed = 0;
    for (const name of entries) {
      if (referenced.has(name)) continue;
      try {
        unlinkSync(join(this.blobDir, name));
        removed++;
      } catch {
        /* ignore directories or vanished files */
      }
    }
    return removed;
  }

  private dropBlob(hash: string): void {
    if (this.db.prepare("SELECT 1 FROM vault_user_seen WHERE hash = ? LIMIT 1").get(hash)) return;
    try { unlinkSync(join(this.blobDir, hash)); } catch { /* never stored */ }
  }

  seenHash(rel: string, userId = this.defaultUserId()): string | undefined {
    return (this.db.prepare("SELECT hash FROM vault_user_seen WHERE user_id = ? AND path = ?").get(userId, rel) as { hash?: string } | undefined)?.hash;
  }

  /** What the user saw last, when it was kept. */
  seenContent(rel: string, userId = this.defaultUserId()): string | undefined {
    const hash = this.seenHash(rel, userId);
    if (!hash) return undefined;
    try { return readFileSync(join(this.blobDir, hash), "utf8"); } catch { return undefined; }
  }

  /**
   * How a page differs from what the user last saw: undefined when it has been seen as it
   * is; `created` for a page they have never opened; hunks against the seen text otherwise.
   */
  changeFor(
    rel: string,
    content: string,
    userId = this.defaultUserId(),
    preloaded?: { row?: FileRow; hash?: string },
  ): { created: boolean; hunks: Hunk[]; author: string; at: string; outsideScope: boolean; seenHash?: string } | undefined {
    const row = preloaded && "row" in preloaded ? preloaded.row : this.row(rel);
    if (!row) return undefined;
    const seen = this.seenHash(rel, userId);
    const hash = preloaded?.hash ?? sha256(content);
    if (seen === hash) return undefined;
    let before: string | undefined = "";
    if (seen) {
      try { before = readFileSync(join(this.blobDir, seen), "utf8"); } catch { before = undefined; }
    }
    return {
      created: !seen,
      hunks: before === undefined ? [] : diffLines(before, content),
      author: row.author,
      at: row.updated_at,
      outsideScope: !!row.outside_scope,
      ...(seen ? { seenHash: seen } : {}),
    };
  }

  /** Files that changed since the user last looked, newest first. */
  unseen(limit = 200, userId = this.defaultUserId()): FileRow[] {
    return this.db.prepare(
      `SELECT f.* FROM vault_files f LEFT JOIN vault_user_seen s ON s.path = f.path AND s.user_id = ?
       WHERE s.hash IS NULL OR s.hash != f.hash ORDER BY f.updated_at DESC LIMIT ?`,
    ).all(userId, limit) as FileRow[];
  }

  /** #24. Take both lists from the same viewer-scoped stream. A burst of
   * non-page changes must not exhaust the note budget. Never load file bodies. */
  recentForHome(userId: string, hidden: (path: string) => boolean): { files: HomeFileRow[]; notes: HomeFileRow[] | undefined } {
    const limit = 30;
    const files: HomeFileRow[] = [], notes: HomeFileRow[] = [];
    const rows = this.db.prepare(
      `SELECT f.*, s.hash AS seen_hash FROM vault_files f LEFT JOIN vault_user_seen s ON s.path = f.path AND s.user_id = ?
       WHERE s.hash IS NULL OR s.hash != f.hash
       ORDER BY f.updated_at DESC, f.path`,
    ).iterate(userId) as Iterable<HomeFileRow>;
    for (const row of rows) {
      const note = kindOf(row.path) === "page";
      if ((!note && files.length === limit) || hidden(row.path)) continue;
      if (files.length < limit) files.push(row);
      if (note) notes.push(row);
      if (notes.length === limit) break;
    }
    const mixed = notes.length && files.some(f => kindOf(f.path) !== "page");
    return { files, notes: mixed ? notes : undefined };
  }

  /** Count every visible out-of-scope revision, retaining only enough rows
   * for Home. Ordinary unseen files never enter the review result set. */
  outsideReview(userId: string, hidden: (path: string) => boolean, source: (path: string) => boolean, limit = 60) {
    const priority: FileRow[] = [], other: FileRow[] = [];
    const rows = this.db.prepare(
      `SELECT f.* FROM vault_files f LEFT JOIN vault_user_seen s ON s.path = f.path AND s.user_id = ?
       WHERE f.outside_scope = 1 AND (s.hash IS NULL OR s.hash != f.hash)
       ORDER BY f.updated_at DESC, f.path`,
    ).iterate(userId) as Iterable<FileRow>;
    let total = 0;
    for (const row of rows) {
      if (hidden(row.path)) continue;
      total++;
      const target = source(row.path) ? priority : other;
      if (target.length < limit) target.push(row);
    }
    const items = priority.concat(other).slice(0, limit);
    return { items, remaining: total - items.length };
  }

  /** Mark everything as seen ("Mark all as seen" on Today). */
  seeAll(userId = this.defaultUserId()): number {
    const list = this.unseen(10_000, userId);
    if (!list.length) return 0;
    let n = 0;
    const drops = new Set<string>();
    this.db.exec("BEGIN IMMEDIATE");
    // Keep the old copies until the new marks are stored: a rollback brings the old marks back.
    this.deferredSeenDrops = drops;
    try {
      for (const r of list) if (this.markSeen(r.path, undefined, userId)) n++;
      this.db.exec("COMMIT");
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    } finally {
      this.deferredSeenDrops = null;
    }
    for (const hash of drops) this.dropBlob(hash);
    return n;
  }
}

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
