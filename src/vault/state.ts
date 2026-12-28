/**
 * Where a vault's app state lives, and its tables (ADR 0001, ADR 0003).
 *
 * The vault folder holds only `.peers/`: the vault's id, its layout (ADR 0005), and each
 * agent's definition and memory. Everything else — the SQLite database, what the owner
 * last saw of each page, note sketches, settings, the embedded T3's data — lives in the user
 * data directory, so the vault can be synced with iCloud Drive, Syncthing or git without a
 * live database inside it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { BotModel } from "./engine.ts";
import { isValidTimeHHMM } from "./schedules.ts";

export type BriefSettings = { enabled: boolean; at: string };
export const DEFAULT_BRIEF_SETTINGS: Readonly<BriefSettings> = { enabled: false, at: "07:00" };

export type VaultSettings = {
  /** Shown in prompts and the UI. */
  name: string;
  /** Owner's name as bots should address them. */
  owner: string;
  /** IANA time zone for schedules and dates. */
  tz: string;
  /** Public HTTPS origin when served through a proxy (Tailscale Serve). */
  origin?: string;
  /** Public HTTPS origin (or loopback HTTP) where the embedded T3 is reached (ADR 0010). */
  t3_origin?: string;
  /** Default model for bots that do not declare one. */
  default_model: BotModel;
  /** Omitted until an owner sets it. */
  brief?: BriefSettings;
  /** The current morning brief schedule cannot catch up to a slot earlier than this. */
  brief_schedule_since?: string;
};

/**
 * Validate and normalise the address a phone uses for the embedded T3 (ADR 0010).
 * Accepts an `https://` origin, or `http://` on `127.0.0.1` or `localhost`, with no path.
 */
export function validateT3Origin(raw: string): string {
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/?#]+\/?$/i.test(trimmed)) {
    throw new Error("t3_origin must be an https:// origin (or http:// on 127.0.0.1 or localhost) with no path");
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error("t3_origin must be a valid URL");
  }
  if (u.username || u.password) {
    throw new Error("t3_origin must not contain credentials");
  }
  if (u.pathname !== "/" || u.search || u.hash) {
    throw new Error("t3_origin must not include a path, query or fragment");
  }
  if (u.protocol === "https:") {
    if (!u.hostname) throw new Error("t3_origin must have a hostname");
    return u.origin;
  }
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
    return u.origin;
  }
  throw new Error("t3_origin must use https://, or http:// on 127.0.0.1 or localhost");
}

/**
 * Warn when T3 and Peers share a hostname: browser cookies ignore ports, so `peers_session`
 * would also be sent to T3 on another port of the same hostname (ADR 0010).
 */
export function t3SameHostnameWarning(t3Origin: string, peersOrigin?: string): string | undefined {
  let t3Host: string;
  let peersHost: string;
  try {
    t3Host = new URL(t3Origin).hostname.toLowerCase();
    peersHost = peersOrigin ? new URL(peersOrigin).hostname.toLowerCase() : "127.0.0.1";
  } catch {
    return undefined;
  }
  if (t3Host !== peersHost) return undefined;
  const advice = t3Host === "127.0.0.1"
    ? "use a distinct hostname such as http://localhost:<port> for T3 while opening Peers on http://127.0.0.1:<port>"
    : "use a separate hostname for T3 (for example https://t3.home.example vs https://peers.home.example)";
  return `Warning: --t3-origin (${t3Origin}) shares the hostname "${t3Host}" with Peers. Browser cookies ignore ports, so peers_session will be sent to T3 too; ${advice}.`;
}

export function readVaultId(root: string): string | undefined {
  const file = join(root, ".peers", "vault.json");
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown };
    return typeof parsed.id === "string" && /^vault-[a-z0-9]{6,40}$/.test(parsed.id) ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

export function ensureVaultId(root: string): string {
  const existing = readVaultId(root);
  if (existing) return existing;
  const id = `vault-${randomBytes(6).toString("hex")}`;
  mkdirSync(join(root, ".peers"), { recursive: true });
  writeJsonAtomic(join(root, ".peers", "vault.json"), { id });
  return id;
}

/** Base directory holding per-vault state folders when `--state-dir` is not given. */
export function stateRootDir(): string {
  if (process.env.PEERS_STATE_DIR) return process.env.PEERS_STATE_DIR;
  const home = homedir();
  if (platform() === "darwin") return join(home, "Library", "Application Support", "Peers");
  if (platform() === "win32") return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Peers");
  return join(process.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "peers");
}

/** The per-user data directory for one vault. */
export function stateDirFor(vaultId: string, override?: string): string {
  if (override) return override;
  return join(stateRootDir(), vaultId);
}

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.peers-tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function loadSettings(stateDir: string, defaults: VaultSettings): VaultSettings {
  const file = join(stateDir, "settings.json");
  if (!existsSync(file)) {
    writeJsonAtomic(file, defaults);
    return defaults;
  }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<VaultSettings> & Record<string, unknown>;
    const { vault_daily_budget_usd: _b, pricing: _p, brief, brief_schedule_since, ...rest } = raw;
    const model = raw.default_model as { provider?: string } | undefined;
    // Settings from before ADR 0003 name API providers; keep only what maps onto T3.
    const provider = model?.provider === "codex" || model?.provider === "openai" ? "codex"
      : model?.provider === "claude" || model?.provider === "claude-code" ? "claude"
      : model?.provider === "antigravity" ? "antigravity"
      : undefined;
    const default_model = provider ? { ...(raw.default_model as BotModel), provider } : defaults.default_model;
    return {
      ...defaults, ...rest, default_model,
      ...(typeof brief?.enabled === "boolean" && isValidTimeHHMM(brief.at)
        ? { brief: { enabled: brief.enabled, at: brief.at },
          ...(brief_schedule_since === undefined ? {}
            : { brief_schedule_since: typeof brief_schedule_since === "string" ? brief_schedule_since : "" }) } : {}),
    } as VaultSettings;
  } catch {
    return defaults;
  }
}

export function saveSettings(stateDir: string, settings: VaultSettings): void {
  writeJsonAtomic(join(stateDir, "settings.json"), settings);
}

export const OWNER_USER_ID = "usr-owner";
export type UserRole = "owner" | "member";
export type VaultUser = {
  id: string;
  name: string;
  role: UserRole;
  created_at: string;
  disabled_at: string | null;
};

export class LastOwnerError extends Error {
  readonly status = 409;
  constructor(message = "cannot disable or demote the last active owner") {
    super(message);
    this.name = "LastOwnerError";
  }
}

type UserDbRow = {
  user_id: string;
  name: string;
  role: string;
  created_at: string;
  disabled_at: string | null;
};

function toVaultUser(r: UserDbRow): VaultUser {
  return {
    id: r.user_id,
    name: r.name,
    role: r.role === "owner" ? "owner" : "member",
    created_at: r.created_at,
    disabled_at: r.disabled_at ?? null,
  };
}

export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  // FULL: a power cut cannot undo a commit, such as a revoked device or a saved capture.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;");
  db.exec(VAULT_SCHEMA);
  migrateColumns(db);
  return db;
}

function migrateColumns(db: DatabaseSync): void {
  const tables = ["vault_devices", "vault_pairing", "vault_annotations"] as const;
  const missing = (table: string): boolean =>
    !(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === "user_id");
  if (tables.some(missing)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of tables) {
        if (missing(table)) db.exec(`ALTER TABLE ${table} ADD COLUMN user_id TEXT`);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_devices_user ON vault_devices(user_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_annotations_user ON vault_annotations(user_id)");
  const fileCols = db.prepare("PRAGMA table_info(vault_files)").all() as { name: string }[];
  if (!fileCols.some((c) => c.name === "hooks_pending")) {
    db.exec("ALTER TABLE vault_files ADD COLUMN hooks_pending INTEGER NOT NULL DEFAULT 0");
  }
  // U2: page history survives delete (ADR 0024).
  const verCols = db.prepare("PRAGMA table_info(vault_page_versions)").all() as { name: string }[];
  if (!verCols.some((c) => c.name === "after_delete_at")) {
    db.exec("ALTER TABLE vault_page_versions ADD COLUMN after_delete_at TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_user_seen_path ON vault_user_seen(path)");
  const stepCols = db.prepare("PRAGMA table_info(vault_run_steps)").all() as { name: string }[];
  if (stepCols.length > 0 && !stepCols.some((c) => c.name === "in_vault")) {
    db.exec("ALTER TABLE vault_run_steps ADD COLUMN in_vault INTEGER");
  }
  const pushPrefs = db.prepare("PRAGMA table_info(vault_push_prefs)").all() as { name: string }[];
  if (!pushPrefs.some((c) => c.name === "brief")) {
    db.exec("ALTER TABLE vault_push_prefs ADD COLUMN brief INTEGER NOT NULL DEFAULT 1");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_files_updated ON vault_files(updated_at DESC, path)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_files_outside ON vault_files(updated_at DESC, path) WHERE outside_scope = 1");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_threads_bot_trigger ON vault_threads(bot_id, trigger_id, created_at DESC) WHERE trigger_id IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_annotations_status_updated ON vault_annotations(status, updated_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_triggers_pending ON vault_triggers(first_pending_at) WHERE first_pending_at IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_runs_bot_ts ON vault_runs(bot_id, COALESCE(completed_at, started_at, requested_at) DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_vault_runs_ts ON vault_runs(COALESCE(completed_at, started_at, requested_at))");
}

export class VaultPathError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "VaultPathError";
    this.code = code;
  }
}

/** Real path of a vault folder, resolving symlinks on the nearest existing ancestor when the folder is missing. */
export function canonicalVaultPath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail);
      } catch {
        /* keep walking up */
      }
    }
  }
}

/** Record the canonical vault root path in `vault_meta` on every good open (ADR 0024). */
export function rememberVaultRoot(db: DatabaseSync, root: string): void {
  db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_root', ?)")
    .run(canonicalVaultPath(root));
}

type UnknownStateReason =
  | { kind: "unreadable" }
  | { kind: "busy" }
  | { kind: "tmpdir"; tmpDir: string; reason: string };

type UnknownStateEntry = {
  dir: string;
  reason: UnknownStateReason;
};

type InspectedStateDb = {
  vaultRoot?: string;
  files: number;
  deleted: number;
  versions: number;
  unreadable: boolean;
  unknownReason?: UnknownStateReason;
  mtimeMs: number;
};

type GuardInspectContext = {
  cleanedStaleCopies?: boolean;
  onGuardCopyAttempt?: (info: { file: string; walFile: string; attempt: number }) => void;
  guardCopyFile?: (src: string, dest: string) => void;
};

function hasVaultHistory(info: { files: number; deleted: number; versions: number }): boolean {
  return info.files > 0 || info.deleted > 0 || info.versions > 0;
}

function isWalFormatSqlite(file: string): boolean {
  const header = Buffer.alloc(20);
  const fd = openSync(file, "r");
  try {
    const n = readSync(fd, header, 0, 20, 0);
    return n >= 20 && header[18] === 2 && header[19] === 2;
  } finally {
    closeSync(fd);
  }
}

const GUARD_COPY_PREFIX = "peers-guard-";
const GUARD_STALE_COPY_MAX_AGE_MS = 60 * 60 * 1000;
const GUARD_COPY_MAX_ATTEMPTS = 5;
const GUARD_COPY_RETRY_DELAYS_MS = [20, 40, 80, 160] as const;
const GUARD_COW_MIN_BYTES = 512 * 1024;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const SQLITE_DB_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_WAL_MAGIC_LE = 0x377f0682;
const SQLITE_WAL_MAGIC_BE = 0x377f0683;
const SQLITE_WAL_FORMAT_VERSION = 3007000;

/**
 * Remove leftover `peers-guard-*` folders in `tmpBase` owned by this user and older than
 * one hour (for example from a start killed mid-guard). Never follows symlinks and never
 * touches younger or unrelated folders.
 */
function cleanStaleGuardCopies(tmpBase: string, nowMs = Date.now()): void {
  let entries: string[];
  try {
    entries = readdirSync(tmpBase);
  } catch {
    return;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (const name of entries) {
    if (!name.startsWith(GUARD_COPY_PREFIX)) continue;
    const full = join(tmpBase, name);
    let st: Stats;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (uid !== undefined && st.uid !== uid) continue;
    if (nowMs - st.mtimeMs <= GUARD_STALE_COPY_MAX_AGE_MS) continue;
    try {
      rmSync(full, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function describeTmpDirError(err: unknown): string {
  const e = err as (NodeJS.ErrnoException & { errcode?: number }) | undefined;
  const code = e?.code;
  if (code === "ENOENT") return "does not exist";
  if (code === "ENOTDIR") return "is not a folder";
  if (code === "EROFS") return "is read-only";
  if (code === "EACCES" || code === "EPERM") return "is not writable (read-only or permission denied)";
  if (code === "ENOSPC" || code === "EDQUOT" || e?.errcode === 13 || /disk is full/i.test(e?.message ?? "")) {
    return "is full";
  }
  return code ? `could not be used (${code})` : "could not be used";
}

function isTmpDirWriteError(err: unknown): boolean {
  const e = err as (NodeJS.ErrnoException & { errcode?: number }) | undefined;
  const code = e?.code;
  return code === "ENOSPC"
    || code === "EDQUOT"
    || code === "EROFS"
    || e?.errcode === 13
    || /disk is full/i.test(e?.message ?? "");
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, ms);
}

function statChanged(before: Stats, after?: Stats): boolean {
  return !after || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs;
}

/**
 * Briefly observe `file` with read-only `lstatSync` on retries so a copy starts right after
 * an active checkpoint write burst settles instead of landing in the middle of one.
 */
function waitForQuietWindow(file: string, maxWaitMs = 8): void {
  let prev: Stats;
  try {
    prev = lstatSync(file);
  } catch {
    return;
  }
  const start = performance.now();
  const deadline = start + maxWaitMs;
  let sawChange = false;
  let stableSince = start;
  while (true) {
    const now = performance.now();
    if (now >= deadline) return;
    let cur: Stats;
    try {
      cur = lstatSync(file);
    } catch {
      return;
    }
    if (statChanged(prev, cur)) {
      prev = cur;
      sawChange = true;
      stableSince = now;
    } else if (sawChange && now - stableSince >= 0.35) {
      return;
    }
  }
}

function tryCowClonePair(
  walFile: string,
  dbFile: string,
  copyDir: string,
  copyWal: string,
  copyDb: string,
): boolean {
  const os = platform();
  let res;
  if (os === "darwin") {
    res = spawnSync("/bin/cp", ["-c", "-P", "--", walFile, dbFile, copyDir], { stdio: "ignore" });
  } else if (os === "linux") {
    res = spawnSync("cp", ["--reflink=always", "-P", "--", walFile, dbFile, copyDir], { stdio: "ignore" });
  } else {
    return false;
  }
  if (res.status === 0 && existsSync(copyWal) && existsSync(copyDb)) {
    return true;
  }
  try { rmSync(copyWal, { force: true }); } catch { /* ignore */ }
  try { rmSync(copyDb, { force: true }); } catch { /* ignore */ }
  return false;
}

function lstatOrMissing(path: string): { stat?: Stats; error?: boolean } {
  try {
    return { stat: lstatSync(path) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    return { error: true };
  }
}

function readStateTables(db: DatabaseSync, mtimeMs: number): InspectedStateDb {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map((r) => r.name),
  );
  let vaultRoot: string | undefined;
  if (tables.has("vault_meta")) {
    const meta = db.prepare("SELECT value FROM vault_meta WHERE key = 'vault_root'").get() as { value?: string } | undefined;
    if (typeof meta?.value === "string" && meta.value) vaultRoot = meta.value;
  }
  const countTable = (name: string): number => (
    tables.has(name)
      ? Number((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n)
      : 0
  );
  const files = countTable("vault_files");
  const deleted = countTable("vault_page_deleted");
  const versions = countTable("vault_page_versions");
  return {
    ...(vaultRoot ? { vaultRoot } : {}),
    files,
    deleted,
    versions,
    unreadable: false,
    mtimeMs,
  };
}

function readStateDirect(file: string, mtimeMs: number): InspectedStateDb {
  let db: DatabaseSync | undefined;
  try {
    if (isWalFormatSqlite(file)) {
      db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
    } else {
      db = new DatabaseSync(file, { readOnly: true });
    }
    return readStateTables(db, mtimeMs);
  } catch {
    return { files: 0, deleted: 0, versions: 0, unreadable: true, mtimeMs };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function isValidSqlitePageSize(size: number): boolean {
  return size >= 512 && size <= 65536 && (size & (size - 1)) === 0;
}

function readMainDbPageSize(dbCopyPath: string): number | undefined {
  const header = Buffer.alloc(100);
  const fd = openSync(dbCopyPath, "r");
  try {
    const n = readSync(fd, header, 0, 100, 0);
    if (n < 100) return undefined;
    if (!header.subarray(0, 16).equals(SQLITE_DB_HEADER_MAGIC)) return undefined;
    const raw = header.readUInt16BE(16);
    const pageSize = raw === 1 ? 65536 : raw;
    return isValidSqlitePageSize(pageSize) ? pageSize : undefined;
  } finally {
    closeSync(fd);
  }
}

function isValidWalCopy(dbCopyPath: string, walCopyPath: string): boolean {
  const st = statSync(walCopyPath);
  if (st.size <= 32) return true;
  const header = Buffer.alloc(32);
  const fd = openSync(walCopyPath, "r");
  try {
    const n = readSync(fd, header, 0, 32, 0);
    if (n < 32) return false;
  } finally {
    closeSync(fd);
  }
  const magic = header.readUInt32BE(0);
  if (magic !== SQLITE_WAL_MAGIC_LE && magic !== SQLITE_WAL_MAGIC_BE) return false;
  const version = header.readUInt32BE(4);
  if (version !== SQLITE_WAL_FORMAT_VERSION) return false;
  const walPageSize = header.readUInt32BE(8);
  if (!isValidSqlitePageSize(walPageSize)) return false;
  const mainPageSize = readMainDbPageSize(dbCopyPath);
  if (mainPageSize === undefined || walPageSize !== mainPageSize) return false;

  const bigEndian = magic === SQLITE_WAL_MAGIC_BE;
  let s0 = 0;
  let s1 = 0;
  for (let i = 0; i < 24; i += 8) {
    const x0 = bigEndian ? header.readUInt32BE(i) : header.readUInt32LE(i);
    const x1 = bigEndian ? header.readUInt32BE(i + 4) : header.readUInt32LE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return s0 === header.readUInt32BE(24) && s1 === header.readUInt32BE(28);
}

type CopyAttemptOutcome =
  | { kind: "ok"; result: InspectedStateDb }
  | { kind: "busy" }
  | { kind: "tmpdir"; tmpDir: string; reason: string }
  | { kind: "unreadable"; retryable: boolean };

/**
 * Copy `vault.db` and `vault.db-wal` (never `-shm`) into a private `0700` folder under the
 * system temporary folder, open the copy so SQLite replays committed WAL frames into the
 * copy, read the guard's tables, close it, and remove the temporary folder.
 */
function readStateViaCopyOnce(
  file: string,
  walFile: string,
  attempt: number,
  ctx?: GuardInspectContext,
): CopyAttemptOutcome {
  const tmpBase = tmpdir();
  if (!ctx?.cleanedStaleCopies) {
    cleanStaleGuardCopies(tmpBase);
    if (ctx) ctx.cleanedStaleCopies = true;
  }

  let copyDir: string | undefined;
  let db: DatabaseSync | undefined;
  let dbBefore: Stats | undefined;
  let walBefore: Stats | undefined;
  try {
    try {
      copyDir = mkdtempSync(join(tmpBase, GUARD_COPY_PREFIX));
      chmodSync(copyDir, 0o700);
    } catch (err) {
      return { kind: "tmpdir", tmpDir: tmpBase, reason: describeTmpDirError(err) };
    }

    if (attempt > 0) {
      waitForQuietWindow(file, 8);
    }

    try {
      dbBefore = lstatSync(file);
      walBefore = lstatSync(walFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENOENT" ? { kind: "busy" } : { kind: "unreadable", retryable: false };
    }
    if (!dbBefore.isFile() || !walBefore.isFile()) {
      return { kind: "unreadable", retryable: false };
    }

    const copyDb = join(copyDir, "vault.db");
    const copyWal = join(copyDir, "vault.db-wal");
    let cloned = false;
    if (!ctx?.guardCopyFile && (attempt > 0 || dbBefore.size >= GUARD_COW_MIN_BYTES)) {
      let sameDev = false;
      try {
        sameDev = lstatSync(copyDir).dev === dbBefore.dev;
      } catch {
        sameDev = false;
      }
      if (sameDev) {
        cloned = tryCowClonePair(walFile, file, copyDir, copyWal, copyDb);
      }
    }
    if (!cloned) {
      const copyFn = ctx?.guardCopyFile ?? copyFileSync;
      try {
        // Copy -wal before vault.db so a concurrent checkpoint cannot leave us with an older
        // main file paired with a reset or truncated write-ahead file.
        copyFn(walFile, copyWal);
        copyFn(file, copyDb);
      } catch (err) {
        if (isTmpDirWriteError(err)) {
          return { kind: "tmpdir", tmpDir: tmpBase, reason: describeTmpDirError(err) };
        }
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return code === "ENOENT" ? { kind: "busy" } : { kind: "unreadable", retryable: false };
      }
    }

    ctx?.onGuardCopyAttempt?.({ file, walFile, attempt });

    let dbAfter: Stats;
    try {
      dbAfter = lstatSync(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === "ENOENT" ? { kind: "busy" } : { kind: "unreadable", retryable: false };
    }
    if (statChanged(dbBefore, dbAfter)) {
      return { kind: "busy" };
    }

    chmodSync(copyDb, 0o600);
    chmodSync(copyWal, 0o600);
    if (!isValidWalCopy(copyDb, copyWal)) {
      const walAfter = lstatOrMissing(walFile);
      const dbCheck = lstatOrMissing(file);
      if (statChanged(dbBefore, dbCheck.stat) || statChanged(walBefore, walAfter.stat)) {
        return { kind: "busy" };
      }
      return { kind: "unreadable", retryable: false };
    }

    db = new DatabaseSync(copyDb);
    const mtimeMs = Math.max(dbBefore.mtimeMs, walBefore.mtimeMs);
    return { kind: "ok", result: readStateTables(db, mtimeMs) };
  } catch (err) {
    if (isTmpDirWriteError(err)) {
      return { kind: "tmpdir", tmpDir: tmpBase, reason: describeTmpDirError(err) };
    }
    if (dbBefore && walBefore) {
      const dbCheck = lstatOrMissing(file);
      const walCheck = lstatOrMissing(walFile);
      if (statChanged(dbBefore, dbCheck.stat) || statChanged(walBefore, walCheck.stat)) {
        return { kind: "busy" };
      }
    }
    return { kind: "unreadable", retryable: false };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    if (copyDir) {
      try { rmSync(copyDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Inspect another vault's `vault.db` without creating, deleting, or modifying any of its
 * files (including `-wal`, `-shm`, or `-journal`).
 * - Without `-wal` (and without `-shm` or `-journal`): reads directly, read-only and immutable.
 * - With `-wal` (and without `-journal`): reads through a private temporary copy of `vault.db`
 *   and `vault.db-wal` (trying up to 5 times with growing backoff if a concurrent writer keeps
 *   modifying the state) so SQLite replays the WAL into the copy without touching the original state.
 * - Otherwise (locked rollback journal, corrupt file, unreadable folder, dangling link, or
 *   failed copy/retry): returns `unreadable: true` (unknown, with `unknownReason` set to `"busy"`
 *   when every failed attempt was due to concurrent writes).
 */
function inspectStateDb(stateDir: string, ctx?: GuardInspectContext): InspectedStateDb | undefined {
  const file = join(stateDir, "vault.db");
  const walFile = `${file}-wal`;
  const shmFile = `${file}-shm`;
  const journalFile = `${file}-journal`;

  let sawBusy = false;
  let sawOtherError = false;
  let lastMtimeMs = 0;

  for (let attempt = 0; attempt < GUARD_COPY_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      sleepSync(GUARD_COPY_RETRY_DELAYS_MS[attempt - 1] ?? 160);
    }

    let st: Stats;
    try {
      st = lstatSync(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      return { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: 0 };
    }
    lastMtimeMs = st.mtimeMs;
    if (!st.isFile()) {
      return st.isSymbolicLink()
        ? { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: st.mtimeMs }
        : undefined;
    }

    const journal = lstatOrMissing(journalFile);
    if (journal.error || journal.stat) {
      return { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: st.mtimeMs };
    }

    const wal = lstatOrMissing(walFile);
    if (wal.error) {
      return { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: st.mtimeMs };
    }
    if (!wal.stat) {
      const shm = lstatOrMissing(shmFile);
      if (shm.error || shm.stat) {
        return { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: st.mtimeMs };
      }
      return readStateDirect(file, st.mtimeMs);
    }
    if (!wal.stat.isFile()) {
      return { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: st.mtimeMs };
    }

    const copied = readStateViaCopyOnce(file, walFile, attempt, ctx);
    if (copied.kind === "ok") return copied.result;
    if (copied.kind === "busy") {
      sawBusy = true;
      continue;
    }
    if (copied.kind === "tmpdir") {
      return {
        files: 0,
        deleted: 0,
        versions: 0,
        unreadable: true,
        unknownReason: { kind: "tmpdir", tmpDir: copied.tmpDir, reason: copied.reason },
        mtimeMs: st.mtimeMs,
      };
    }
    sawOtherError = true;
    if (!copied.retryable) {
      return { files: 0, deleted: 0, versions: 0, unreadable: true, unknownReason: { kind: "unreadable" }, mtimeMs: st.mtimeMs };
    }
  }

  return {
    files: 0,
    deleted: 0,
    versions: 0,
    unreadable: true,
    unknownReason: sawBusy && !sawOtherError ? { kind: "busy" } : { kind: "unreadable" },
    mtimeMs: lastMtimeMs,
  };
}

/**
 * Number of living files (or kept deleted pages / versions when no living files remain)
 * held by a vault state directory, 0 when empty or absent, and -1 when the database
 * exists but cannot be read without modifying its files.
 */
export function trackedFileCount(stateDir: string): number {
  const info = inspectStateDb(stateDir);
  if (!info) return 0;
  if (info.unreadable) return -1;
  if (info.files > 0) return info.files;
  if (info.deleted > 0) return info.deleted;
  return info.versions;
}

export type RememberedVaultState = {
  stateDir: string;
  vaultId: string;
  tracked: number;
  files: number;
  deleted: number;
  versions: number;
  mtimeMs: number;
};

type StateScanResult = {
  match?: RememberedVaultState;
  unreadable: UnknownStateEntry[];
};

function scanRememberedStates(
  root: string,
  opts?: { stateDir?: string },
  ctx?: GuardInspectContext,
): StateScanResult {
  const scanCtx: GuardInspectContext = ctx ?? {};
  if (opts?.stateDir) {
    const info = inspectStateDb(opts.stateDir, scanCtx);
    if (!info) return { unreadable: [] };
    if (info.unreadable) {
      return { unreadable: [{ dir: opts.stateDir, reason: info.unknownReason ?? { kind: "unreadable" } }] };
    }
    if (!hasVaultHistory(info)) return { unreadable: [] };
    const tracked = info.files > 0 ? info.files : info.deleted > 0 ? info.deleted : info.versions;
    return {
      match: {
        stateDir: opts.stateDir,
        vaultId: "",
        tracked,
        files: info.files,
        deleted: info.deleted,
        versions: info.versions,
        mtimeMs: info.mtimeMs,
      },
      unreadable: [],
    };
  }
  const base = stateRootDir();
  if (!existsSync(base)) return { unreadable: [] };
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return { unreadable: [{ dir: base, reason: { kind: "unreadable" } }] };
  }
  const want = canonicalVaultPath(root);
  let best: RememberedVaultState | undefined;
  const unreadable: UnknownStateEntry[] = [];
  for (const entry of entries) {
    const candidateDir = join(base, entry.name);
    if (entry.isSymbolicLink()) {
      let targetStat: Stats;
      try {
        targetStat = statSync(candidateDir);
      } catch {
        unreadable.push({ dir: candidateDir, reason: { kind: "unreadable" } });
        continue;
      }
      if (!targetStat.isDirectory()) continue;
    } else if (!entry.isDirectory()) {
      continue;
    }
    const info = inspectStateDb(candidateDir, scanCtx);
    if (!info) continue;
    if (info.unreadable) {
      unreadable.push({ dir: candidateDir, reason: info.unknownReason ?? { kind: "unreadable" } });
      continue;
    }
    if (info.vaultRoot !== want || !hasVaultHistory(info)) continue;
    const tracked = info.files > 0 ? info.files : info.deleted > 0 ? info.deleted : info.versions;
    if (!best || info.mtimeMs > best.mtimeMs || (info.mtimeMs === best.mtimeMs && tracked > best.tracked)) {
      best = {
        stateDir: candidateDir,
        vaultId: entry.name,
        tracked,
        files: info.files,
        deleted: info.deleted,
        versions: info.versions,
        mtimeMs: info.mtimeMs,
      };
    }
  }
  return { ...(best ? { match: best } : {}), unreadable };
}

/**
 * Find an existing state directory that belongs to `root` and already holds living files,
 * kept deleted pages, or versions. With `stateDir` override, checks that directory directly;
 * otherwise scans all vault states under `stateRootDir()` (`PEERS_STATE_DIR` or the system
 * folder) matching `vault_meta.vault_root`. Creates and modifies nothing on disk.
 */
export function findRememberedVaultState(
  root: string,
  opts?: { stateDir?: string },
): RememberedVaultState | undefined {
  return scanRememberedStates(root, opts).match;
}

function formatStateHistory(info: { files: number; deleted: number; versions: number }): string {
  if (info.files > 0) {
    return `existing state tracks ${info.files} ${info.files === 1 ? "page" : "pages"}`;
  }
  if (info.deleted > 0) {
    return `existing state keeps history of ${info.deleted} deleted ${info.deleted === 1 ? "page" : "pages"}`;
  }
  if (info.versions > 0) {
    return `existing state keeps ${info.versions} page ${info.versions === 1 ? "version" : "versions"}`;
  }
  return "existing state could not be read";
}

function formatDirList(dirs: readonly string[]): string {
  const sorted = [...dirs].sort();
  const first = sorted[0] ?? "";
  return sorted.length <= 1 ? first : `${first} and ${sorted.length - 1} more`;
}

function formatUnreadableStates(entries: readonly UnknownStateEntry[]): string {
  const busyDirs: string[] = [];
  const unreadableDirs: string[] = [];
  const tmpGroups = new Map<string, { tmpDir: string; reason: string; dirs: string[] }>();
  for (const e of entries) {
    if (e.reason.kind === "busy") {
      busyDirs.push(e.dir);
    } else if (e.reason.kind === "tmpdir") {
      const key = `${e.reason.tmpDir}\0${e.reason.reason}`;
      let g = tmpGroups.get(key);
      if (!g) {
        g = { tmpDir: e.reason.tmpDir, reason: e.reason.reason, dirs: [] };
        tmpGroups.set(key, g);
      }
      g.dirs.push(e.dir);
    } else {
      unreadableDirs.push(e.dir);
    }
  }
  const parts: string[] = [];
  if (unreadableDirs.length > 0) {
    parts.push(`state in ${formatDirList(unreadableDirs)} could not be read`);
  }
  if (busyDirs.length > 0) {
    parts.push(`a running server is writing to the state in ${formatDirList(busyDirs)}; try starting again`);
  }
  for (const g of tmpGroups.values()) {
    parts.push(`state in ${formatDirList(g.dirs)} could not be copied because the temporary folder ${g.tmpDir} ${g.reason}`);
  }
  return parts.join("; ");
}

function checkStateDirPath(stateDir: string): void {
  const absState = resolve(stateDir);
  let cur = absState;
  while (true) {
    let st: Stats;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        const parent = dirname(cur);
        if (parent === cur) return;
        cur = parent;
        continue;
      }
      if (code === "ENOTDIR") {
        throw new VaultPathError("ENOTDIR", `State path is not a folder: ${absState}. Pass a folder path for --state-dir.`);
      }
      throw new VaultPathError(code ?? "ERR", `State folder cannot be read: ${absState} (${code ?? "ERR"}). Check its permissions before starting Peers.`);
    }
    if (st.isSymbolicLink()) {
      try {
        const target = statSync(cur);
        if (!target.isDirectory()) {
          throw new VaultPathError("ENOTDIR", `State path is not a folder: ${cur}. Pass a folder path for --state-dir.`);
        }
      } catch (err) {
        if (err instanceof VaultPathError) throw err;
        const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "ERR";
        if (code === "ENOENT") {
          throw new VaultPathError("ENOENT", `The state folder is a link to a place that is not there: ${cur}`);
        }
        throw new VaultPathError(code, `State folder cannot be read: ${cur} (${code}). Check its permissions before starting Peers.`);
      }
    } else if (cur === absState && !st.isDirectory()) {
      throw new VaultPathError("ENOTDIR", `State path is not a folder: ${absState}. Pass a folder path for --state-dir.`);
    }
    return;
  }
}

/**
 * Guard before touching disk at startup (ADR 0024):
 * - refuses a path (or explicit `--state-dir`) that is a dangling link, a file, or cannot be read (plain error, no stack);
 * - when the folder has its vault id, starts without scanning other states or making any copy;
 * - when the folder holds files with no vault id, refuses if a state names this folder and
 *   holds living files, kept deleted pages, or versions (or if `--state-dir` is unknown), and
 *   starts when another state is unknown;
 * - when the folder is empty or missing, refuses if a state names this folder and holds
 *   living files, kept deleted pages, or versions, or if any state is unknown (unless
 *   `newVault` is true).
 * Never creates any folder or state file, and never modifies another state's files.
 */
export function checkVaultRootBeforeOpen(
  root: string,
  opts: {
    stateDir?: string;
    newVault?: boolean;
    requireReadable?: boolean;
    /** Test-only hook invoked right after each WAL state copy attempt, before re-statting `vault.db`. */
    onGuardCopyAttempt?: (info: { file: string; walFile: string; attempt: number }) => void;
    /** Test-only override for copying WAL state files into the temporary guard copy directory. */
    guardCopyFile?: (src: string, dest: string) => void;
  } = {},
): void {
  const ctx: GuardInspectContext = {
    ...(opts.onGuardCopyAttempt ? { onGuardCopyAttempt: opts.onGuardCopyAttempt } : {}),
    ...(opts.guardCopyFile ? { guardCopyFile: opts.guardCopyFile } : {}),
  };
  const abs = resolve(root);
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    lst = undefined;
  }

  let st;
  try {
    st = statSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "ERR";
    if (lst?.isSymbolicLink() && code === "ENOENT") {
      throw new VaultPathError("ENOENT", `The vault folder is a link to a place that is not there: ${abs}`);
    }
    if (code === "ENOTDIR") {
      throw new VaultPathError("ENOTDIR", `Vault path is not a folder: ${abs}. Pass a folder path to start Peers.`);
    }
    if (code !== "ENOENT") {
      throw new VaultPathError(code, `Vault folder cannot be read: ${abs} (${code}). Check its permissions before starting Peers.`);
    }
    if (opts.stateDir) checkStateDirPath(opts.stateDir);
    if (opts.newVault) return;
    const scan = scanRememberedStates(abs, opts.stateDir ? { stateDir: opts.stateDir } : undefined, ctx);
    if (scan.match) {
      throw new VaultPathError(
        "ENOENT",
        `Vault folder is not there: ${abs} (${formatStateHistory(scan.match)}). Restore or mount the folder before starting Peers, or pass --new-vault to start an empty vault here on purpose.`,
      );
    }
    if (scan.unreadable.length > 0) {
      throw new VaultPathError(
        "ENOENT",
        `Vault folder is not there: ${abs} (${formatUnreadableStates(scan.unreadable)}). Restore or mount the folder before starting Peers, or pass --new-vault to start an empty vault here on purpose.`,
      );
    }
    return;
  }

  if (!st.isDirectory()) {
    throw new VaultPathError("ENOTDIR", `Vault path is not a folder: ${abs}. Pass a folder path to start Peers.`);
  }

  let entries: string[] | undefined;
  if (opts.requireReadable) {
    try {
      entries = readdirSync(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "ERR";
      throw new VaultPathError(code, `Vault folder cannot be read: ${abs} (${code}). Check its permissions before starting Peers.`);
    }
  }

  if (opts.stateDir) checkStateDirPath(opts.stateDir);

  if (readVaultId(abs)) return;
  if (opts.newVault) return;

  if (entries === undefined) {
    try {
      entries = readdirSync(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "ERR";
      throw new VaultPathError(code, `Vault folder cannot be read: ${abs} (${code}). Check its permissions before starting Peers.`);
    }
  }

  const isEmpty = entries.length === 0;
  const what = isEmpty ? "Vault folder is empty" : "Vault folder has no vault id";
  if (opts.stateDir) {
    const info = inspectStateDb(opts.stateDir, ctx);
    if (info?.unreadable) {
      throw new VaultPathError(
        "ENOENT",
        `${what}: ${abs} (${formatUnreadableStates([{ dir: opts.stateDir, reason: info.unknownReason ?? { kind: "unreadable" } }])}). Restore or mount the folder before starting Peers, or pass --new-vault to start an empty vault here on purpose.`,
      );
    }
    if (info && hasVaultHistory(info) && (isEmpty || info.vaultRoot === canonicalVaultPath(abs))) {
      throw new VaultPathError(
        "ENOENT",
        `${what}: ${abs} (${formatStateHistory(info)}). Restore or mount the folder before starting Peers, or pass --new-vault to start an empty vault here on purpose.`,
      );
    }
    return;
  }

  const scan = scanRememberedStates(abs, undefined, ctx);
  if (scan.match) {
    throw new VaultPathError(
      "ENOENT",
      `${what}: ${abs} (${formatStateHistory(scan.match)}). Restore or mount the folder before starting Peers, or pass --new-vault to start an empty vault here on purpose.`,
    );
  }
  if (isEmpty && scan.unreadable.length > 0) {
    throw new VaultPathError(
      "ENOENT",
      `${what}: ${abs} (${formatUnreadableStates(scan.unreadable)}). Restore or mount the folder before starting Peers, or pass --new-vault to start an empty vault here on purpose.`,
    );
  }
}

/**
 * Upgrade a single-owner vault database to multi-user state idempotently (ADR 0014).
 * Returns the primary owner's `user_id`.
 */
export function ensureUsersMigrated(db: DatabaseSync, ownerName: string, nowIso: string): string {
  const count = db.prepare("SELECT COUNT(*) AS n FROM vault_users").get() as { n: number };
  if (Number(count.n) === 0) {
    const cleanName = ownerName.trim().slice(0, 80) || "Owner";
    db.prepare(
      "INSERT OR IGNORE INTO vault_users (user_id, name, role, created_at, disabled_at) VALUES (?, ?, 'owner', ?, NULL)",
    ).run(OWNER_USER_ID, cleanName, nowIso);
  }
  const ownerId = primaryOwnerId(db);
  db.prepare(
    "INSERT OR IGNORE INTO vault_meta (key, value) VALUES ('legacy_human_user', ?)",
  ).run(ownerId);
  for (const table of ["vault_devices", "vault_pairing", "vault_annotations"] as const) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE user_id IS NULL LIMIT 1`).get()) {
      db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`).run(ownerId);
    }
  }
  const seenMigrated = db.prepare("SELECT value FROM vault_meta WHERE key = 'migrated_user_seen'").get() as { value?: string } | undefined;
  if (!seenMigrated) {
    db.prepare(
      `INSERT OR IGNORE INTO vault_user_seen (user_id, path, hash, seen_at)
       SELECT ?, path, hash, seen_at FROM vault_seen`,
    ).run(ownerId);
    db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('migrated_user_seen', '1')").run();
  }
  const readsMigrated = db.prepare("SELECT value FROM vault_meta WHERE key = 'migrated_thread_reads'").get() as { value?: string } | undefined;
  if (!readsMigrated) {
    db.prepare(
      `INSERT OR IGNORE INTO vault_thread_reads (user_id, thread_id, seen_at)
       SELECT ?, thread_id, seen_at FROM vault_threads WHERE seen_at IS NOT NULL`,
    ).run(ownerId);
    db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('migrated_thread_reads', '1')").run();
  }
  return ownerId;
}

export function listUsers(db: DatabaseSync): VaultUser[] {
  const rows = db.prepare(
    "SELECT user_id, name, role, created_at, disabled_at FROM vault_users ORDER BY created_at ASC, rowid ASC",
  ).all() as UserDbRow[];
  return rows.map(toVaultUser);
}

export function activeUsers(db: DatabaseSync): VaultUser[] {
  const rows = db.prepare(
    "SELECT user_id, name, role, created_at, disabled_at FROM vault_users WHERE disabled_at IS NULL ORDER BY created_at ASC, rowid ASC",
  ).all() as UserDbRow[];
  return rows.map(toVaultUser);
}

export function getUser(db: DatabaseSync, id: string): VaultUser | undefined {
  const row = db.prepare(
    "SELECT user_id, name, role, created_at, disabled_at FROM vault_users WHERE user_id = ?",
  ).get(id) as UserDbRow | undefined;
  return row ? toVaultUser(row) : undefined;
}

export function findUserByNameOrId(db: DatabaseSync, query: string): VaultUser | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const byId = getUser(db, q);
  if (byId) return byId;
  const rows = db.prepare(
    `SELECT user_id, name, role, created_at, disabled_at FROM vault_users
     WHERE LOWER(name) = LOWER(?)
     ORDER BY CASE WHEN disabled_at IS NULL THEN 0 ELSE 1 END, created_at ASC, rowid ASC`,
  ).all(q) as UserDbRow[];
  if (rows.length === 0) return undefined;
  const matches = rows.map(toVaultUser);
  if (matches.length > 1) {
    throw new Error(`Ambiguous user name "${q}"; pass the user id (e.g. ${matches.map((u) => u.id).join(", ")}) instead.`);
  }
  return matches[0];
}

export function primaryOwnerId(db: DatabaseSync): string {
  const activeOwner = db.prepare(
    "SELECT user_id FROM vault_users WHERE role = 'owner' AND disabled_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 1",
  ).get() as { user_id?: string } | undefined;
  if (activeOwner?.user_id) return activeOwner.user_id;
  const oldest = db.prepare(
    "SELECT user_id FROM vault_users ORDER BY created_at ASC, rowid ASC LIMIT 1",
  ).get() as { user_id?: string } | undefined;
  return oldest?.user_id ?? OWNER_USER_ID;
}

/** The immutable user_id that historical `"human"` edits belong to (ADR 0014). */
export function legacyHumanUserId(db: DatabaseSync): string {
  const row = db.prepare("SELECT value FROM vault_meta WHERE key = 'legacy_human_user'").get() as { value?: string } | undefined;
  return row?.value || primaryOwnerId(db);
}

export function createUserRow(
  db: DatabaseSync,
  args: { name: string; role?: UserRole; nowIso: string; id?: string },
): VaultUser {
  const name = args.name.trim().slice(0, 80);
  if (!name) throw new Error("user name is required");
  const role: UserRole = args.role ?? "member";
  if (role !== "owner" && role !== "member") throw new Error("role must be owner or member");
  const id = args.id ?? `usr-${randomBytes(6).toString("hex")}`;
  db.prepare(
    "INSERT INTO vault_users (user_id, name, role, created_at, disabled_at) VALUES (?, ?, ?, ?, NULL)",
  ).run(id, name, role, args.nowIso);
  return { id, name, role, created_at: args.nowIso, disabled_at: null };
}

export function updateUserRow(
  db: DatabaseSync,
  id: string,
  patch: { name?: string; role?: UserRole; disabled_at?: string | null },
): VaultUser | undefined {
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = getUser(db, id);
    if (!existing) {
      db.exec("ROLLBACK");
      return undefined;
    }
    const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 80) : existing.name;
    if (!nextName) throw new Error("user name is required");
    const nextRole = patch.role ?? existing.role;
    if (nextRole !== "owner" && nextRole !== "member") throw new Error("role must be owner or member");
    const nextDisabled = patch.disabled_at !== undefined ? patch.disabled_at : existing.disabled_at;
    const wasActiveOwner = existing.role === "owner" && !existing.disabled_at;
    const willBeActiveOwner = nextRole === "owner" && !nextDisabled;
    if (wasActiveOwner && !willBeActiveOwner) {
      const others = db.prepare(
        "SELECT COUNT(*) AS n FROM vault_users WHERE role = 'owner' AND disabled_at IS NULL AND user_id != ?",
      ).get(id) as { n: number };
      if (Number(others.n) === 0) {
        throw new LastOwnerError("cannot disable or demote the last active owner");
      }
    }
    db.prepare(
      "UPDATE vault_users SET name = ?, role = ?, disabled_at = ? WHERE user_id = ?",
    ).run(nextName, nextRole, nextDisabled, id);
    db.exec("COMMIT");
    return { ...existing, name: nextName, role: nextRole, disabled_at: nextDisabled };
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw err;
  }
}

/** Seed thread read receipts for a newly created user directly in SQLite (used by CLI). */
export function seedUserReadsSql(db: DatabaseSync, userId: string, atIso: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO vault_thread_reads (user_id, thread_id, seen_at)
     SELECT ?, thread_id, CASE WHEN seen_at IS NOT NULL AND seen_at > ? THEN seen_at ELSE ? END
     FROM vault_threads`,
  ).run(userId, atIso, atIso);
}

export const VAULT_SCHEMA = `
CREATE TABLE IF NOT EXISTS vault_users (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS vault_bots (
  bot_id TEXT PRIMARY KEY,
  folder TEXT NOT NULL,
  retired INTEGER NOT NULL DEFAULT 0,
  def_json TEXT,
  project_id TEXT,
  project_path TEXT
);

CREATE TABLE IF NOT EXISTS vault_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_threads (
  thread_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  trigger_id TEXT,
  from_thread TEXT,
  seen_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_threads_bot ON vault_threads(bot_id);
CREATE INDEX IF NOT EXISTS idx_vault_threads_bot_trigger ON vault_threads(bot_id, trigger_id, created_at DESC) WHERE trigger_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS vault_handoffs (
  source_thread_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  target_bot_id TEXT NOT NULL,
  target_thread_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (source_thread_id, source_message_id, target_bot_id)
);
CREATE INDEX IF NOT EXISTS idx_vault_handoffs_source ON vault_handoffs(source_thread_id);

CREATE TABLE IF NOT EXISTS vault_thread_reads (
  user_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);

-- The durable intent is recorded before a direct capture is published. Keep only
-- hashes and locators here. A replay must never reinsert a superseded entry.
CREATE TABLE IF NOT EXISTS vault_captures (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  before_hash TEXT NOT NULL,
  before_size INTEGER NOT NULL,
  after_hash TEXT NOT NULL,
  lines_json TEXT NOT NULL,
  phase TEXT NOT NULL,
  stamp TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

-- A picked answer is scoped to a specific open question and can only be sent once.
CREATE TABLE IF NOT EXISTS vault_answers (
  thread_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  client_key TEXT NOT NULL,
  choice TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  watch_path TEXT,
  before_hash TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(thread_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_vault_answers_actor ON vault_answers(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS vault_evidence (
  thread_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  ref_hash TEXT NOT NULL,
  version TEXT,
  PRIMARY KEY(thread_id, question_id, slot)
);

CREATE TABLE IF NOT EXISTS vault_files (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  author TEXT NOT NULL,
  outside_scope INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  hooks_pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vault_files_hash ON vault_files(hash);
CREATE INDEX IF NOT EXISTS idx_vault_files_updated ON vault_files(updated_at DESC, path);
CREATE INDEX IF NOT EXISTS idx_vault_files_outside ON vault_files(updated_at DESC, path) WHERE outside_scope = 1;

CREATE TABLE IF NOT EXISTS vault_seen (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_home_pins (
  seq INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES vault_users(user_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  UNIQUE(user_id, path)
);
CREATE INDEX IF NOT EXISTS idx_vault_home_pins_path ON vault_home_pins(path);

CREATE TABLE IF NOT EXISTS vault_user_seen (
  user_id TEXT NOT NULL,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (user_id, path)
);
CREATE INDEX IF NOT EXISTS idx_vault_user_seen_hash ON vault_user_seen(hash);
CREATE INDEX IF NOT EXISTS idx_vault_user_seen_path ON vault_user_seen(path);

CREATE TABLE IF NOT EXISTS vault_page_versions (
  path TEXT NOT NULL,
  n INTEGER NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  author TEXT NOT NULL,
  at TEXT NOT NULL,
  after_delete_at TEXT,
  PRIMARY KEY (path, n)
);
CREATE INDEX IF NOT EXISTS idx_vault_page_versions_hash ON vault_page_versions(hash);

CREATE TABLE IF NOT EXISTS vault_page_deleted (
  path TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL,
  deleted_by TEXT NOT NULL DEFAULT '',
  last_n INTEGER NOT NULL,
  last_hash TEXT NOT NULL,
  last_size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_page_deleted_at ON vault_page_deleted(deleted_at);
CREATE INDEX IF NOT EXISTS idx_vault_page_deleted_hash ON vault_page_deleted(last_hash, deleted_at);

CREATE TABLE IF NOT EXISTS vault_search_files (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_annotations (
  annotation_id TEXT PRIMARY KEY,
  client_key TEXT UNIQUE NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL,
  thread_id TEXT,
  user_id TEXT,
  doc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_annotations_path ON vault_annotations(path);
CREATE INDEX IF NOT EXISTS idx_vault_annotations_thread ON vault_annotations(thread_id);
CREATE INDEX IF NOT EXISTS idx_vault_annotations_status_updated ON vault_annotations(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS vault_idempotency (
  key TEXT PRIMARY KEY,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS vault_pairing (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS vault_app_grants (
  root TEXT PRIMARY KEY,
  grant_json TEXT NOT NULL,
  granted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_triggers (
  bot_id TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  pending TEXT NOT NULL DEFAULT '[]',
  first_pending_at TEXT,
  fired TEXT NOT NULL DEFAULT '[]',
  last_slot TEXT,
  PRIMARY KEY (bot_id, trigger_id)
);
CREATE INDEX IF NOT EXISTS idx_vault_triggers_pending ON vault_triggers(first_pending_at) WHERE first_pending_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS vault_push_subscriptions (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_ok_at TEXT,
  last_error TEXT,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vault_push_subscriptions_user ON vault_push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS vault_push_told (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  told_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_vault_push_told_at ON vault_push_told(told_at);

CREATE TABLE IF NOT EXISTS vault_push_prefs (
  user_id TEXT PRIMARY KEY,
  asks INTEGER NOT NULL DEFAULT 1,
  waiting INTEGER NOT NULL DEFAULT 1,
  replies INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 1,
  brief INTEGER NOT NULL DEFAULT 1,
  quiet_from TEXT,
  quiet_to TEXT,
  tz TEXT
);

CREATE TABLE IF NOT EXISTS vault_runs (
  run_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  status TEXT NOT NULL,
  error_class TEXT,
  error_message TEXT,
  requested_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_input_tokens INTEGER,
  cache_creation_tokens INTEGER,
  reasoning_tokens INTEGER,
  usage_status TEXT NOT NULL DEFAULT 'unavailable',
  steps INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vault_runs_bot_time ON vault_runs(bot_id, completed_at DESC);
CREATE INDEX IF NOT EXISTS idx_vault_runs_thread ON vault_runs(thread_id);
CREATE INDEX IF NOT EXISTS idx_vault_runs_completed ON vault_runs(completed_at);
CREATE INDEX IF NOT EXISTS idx_vault_runs_bot_ts ON vault_runs(bot_id, COALESCE(completed_at, started_at, requested_at) DESC);
CREATE INDEX IF NOT EXISTS idx_vault_runs_ts ON vault_runs(COALESCE(completed_at, started_at, requested_at));

CREATE TABLE IF NOT EXISTS vault_run_steps (
  run_id TEXT NOT NULL REFERENCES vault_runs(run_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tool_name TEXT,
  target_path TEXT,
  in_vault INTEGER,
  summary TEXT,
  status TEXT,
  exit_code INTEGER,
  additions INTEGER,
  deletions INTEGER,
  started_at TEXT,
  completed_at TEXT,
  PRIMARY KEY (run_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_vault_run_steps_run ON vault_run_steps(run_id, seq);
`;
