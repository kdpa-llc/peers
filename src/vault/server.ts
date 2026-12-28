/**
 * The vault's HTTP server (TECHNICAL.md §11–13, ADR 0003).
 *
 * Binds to loopback only. Phone access goes through an HTTPS proxy (Tailscale Serve) with
 * `origin` set to its address. Every API request needs a device session; every write needs
 * the `X-Peers: 1` header and a matching Origin; the Host header must be one we serve
 * (DNS rebinding). A source checkout serves stripped TypeScript. The installed package serves
 * the built client (ADR 0059).
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync, type Stats } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as nodeModule from "node:module";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { AnnotationTextConflict } from "./annotations.ts";
import { BadRequest, Conflict, Forbidden, HttpError, NotFound, statusFor, type BusEvent, type VaultApp } from "./app.ts";
import { appCsp, appData, appFile, canRead, type AppReply, type AppSession } from "./apps.ts";
import { ServerUnavailable } from "./appserver.ts";
import { validateDef } from "./bots.ts";
import type { Provider } from "./engine.ts";
import { checkRead } from "./paths.ts";
import { PushUnavailableError, validatePushPrefsPatch } from "./push.ts";
import { isValidTimeHHMM } from "./schedules.ts";
import { SEARCH_MAX_QUERY_CHARS } from "./search.ts";
import { DEFAULT_BRIEF_SETTINGS, getUser, primaryOwnerId, validateT3Origin, type UserRole, type VaultUser } from "./state.ts";
import { TaskConfirmNeededError, type TaskActionKind } from "./task-actions.ts";
import { MAX_FILE_BYTES } from "./vault.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Repository (or installed package) root: src/vault/ → ../../ */
export const PACKAGE_ROOT = resolve(HERE, "..", "..");
const WEB_ROOT = join(PACKAGE_ROOT, "web");
const BUILT_ROOT = join(PACKAGE_ROOT, "dist", "web");
/** The installed package serves one bundled client. A source checkout keeps its modules (ADR 0043). */
function appShell(): string {
  const built = process.env.PEERS_WEB_ASSETS === "built"
    || (import.meta.url.endsWith(".js") && process.env.PEERS_WEB_ASSETS !== "source");
  const page = join(BUILT_ROOT, "index.html");
  return built && ["index.html", "client.js", "style.css"].every((name) => existsSync(join(BUILT_ROOT, name)))
    ? page : join(WEB_ROOT, "index.html");
}
/**
 * The pure modules the browser shares: the TypeScript source in a checkout,
 * compiled JS when installed. Compiled modules import each other as `.js`, so both names map.
 */
const SHARED_MODULES = new Set(["agenda", "annotation-place", "markdown", "openui", "org", "wiki"]);
function sharedModule(pathname: string): string | undefined {
  const m = /^\/src\/vault\/([a-z-]+)\.(ts|js)$/.exec(pathname);
  if (!m || !SHARED_MODULES.has(m[1]!)) return undefined;
  return [join(PACKAGE_ROOT, "src", "vault", `${m[1]}.ts`), join(PACKAGE_ROOT, "dist", "vault", `${m[1]}.js`)].find((f) => existsSync(f));
}

/** For tabs left open on the version before this one, which ask what is on. Drop this in the next release (ADR 0059). */
const OPEN_TAB_FEATURES = ["decisions", "capture", "tasks", "reading", "team", "account", "shell", "search"];

const SESSION_COOKIE = "peers_session";
const SESSION_DAYS = 90;
const PAIR_MINUTES = 10;
const JSON_LIMIT = 1024 * 1024;
const EDIT_JSON_LIMIT = 3 * 1024 * 1024;
const ATTACHMENT_LIMIT = 2 * 1024 * 1024;
const CHAT_ATTACHMENT_LIMIT = 10 * 1024 * 1024;
const FILE_UPLOAD_LIMIT = MAX_FILE_BYTES;
/** Request bodies an app sends its server, and how long Peers waits for an answer (ADR 0007). */
const APP_BODY_LIMIT = 10 * 1024 * 1024;
const APP_TIMEOUT_MS = 60_000;
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

export type ServerOptions = {
  port?: number;
  host?: string;
  /** Public origin when served through an HTTPS proxy, e.g. https://mac.tailnet.ts.net */
  origin?: string;
};

const sha = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

const APP_CSP = [
  "default-src 'self'", "img-src 'self' blob:", "connect-src 'self'", "script-src 'self'",
  "style-src 'self'", "worker-src 'self'", "font-src 'self'", "object-src 'none'",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "manifest-src 'self'",
].join("; ");

type Coding = "br" | "gzip";
type Encoded = { body: Buffer; etag: string };
type StaticEntry = { mtime: number; body: Buffer; etag: string } & Partial<Record<Coding, Encoded>>;

/** The best coding the client accepts by name. Browsers offer Brotli over HTTPS and on localhost only. */
function acceptedCoding(header: string | undefined): Coding | undefined {
  const accepted = new Set((header ?? "").split(",").flatMap((value) => {
    const [coding, ...params] = value.toLowerCase().split(";").map((part) => part.trim());
    const q = params.map((p) => p.split("=")).find(([name]) => name!.trim() === "q")?.[1];
    return q === undefined || Number(q) > 0 ? [coding] : [];
  }));
  return accepted.has("br") ? "br" : accepted.has("gzip") ? "gzip" : undefined;
}

function compress(body: Buffer, coding: Coding, quality: { br: number; gzip: number }): Buffer {
  return coding === "br"
    ? brotliCompressSync(body, { params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: quality.br,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length,
    } })
    : gzipSync(body, { level: quality.gzip });
}

/** A reply that fits in one network packet gains nothing from compression (ADR 0069). */
const COMPRESS_JSON_FROM = 1400;
/** Above this, compress less so that one large note cannot hold up other requests. */
const LARGE_JSON = 512 * 1024;

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};

const isIsoBmff = (b: Buffer): boolean => b.length >= 8 && b.subarray(4, 8).toString() === "ftyp";
const isMp3 = (b: Buffer): boolean =>
  (b.length >= 3 && b.subarray(0, 3).toString() === "ID3")
  || (b.length >= 2 && b[0] === 0xff && ((b[1]! & 0xe0) === 0xe0));

/** Raw file types we serve inline, each confirmed by its magic bytes. */
const RAW_TYPES: Record<string, { type: string; magic?: (b: Buffer) => boolean }> = {
  ".png": { type: "image/png", magic: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  ".jpg": { type: "image/jpeg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 },
  ".jpeg": { type: "image/jpeg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 },
  ".gif": { type: "image/gif", magic: (b) => b.subarray(0, 3).toString() === "GIF" },
  ".webp": { type: "image/webp", magic: (b) => b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP" },
  ".pdf": { type: "application/pdf", magic: (b) => b.subarray(0, 5).toString() === "%PDF-" },
  ".svg": { type: "image/svg+xml", magic: (b) => /<svg[\s>]/i.test(b.subarray(0, 2048).toString("utf8")) },
  ".mp3": { type: "audio/mpeg", magic: isMp3 },
  ".m4a": { type: "audio/mp4", magic: isIsoBmff },
  ".wav": { type: "audio/wav", magic: (b) => b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WAVE" },
  ".ogg": { type: "audio/ogg", magic: (b) => b.subarray(0, 4).toString() === "OggS" },
  ".opus": { type: "audio/ogg", magic: (b) => b.subarray(0, 4).toString() === "OggS" },
  ".flac": { type: "audio/flac", magic: (b) => b.subarray(0, 4).toString() === "fLaC" },
  ".aac": { type: "audio/aac", magic: isMp3 },
  ".mp4": { type: "video/mp4", magic: isIsoBmff },
  ".webm": { type: "video/webm", magic: (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  ".mov": { type: "video/quicktime", magic: (b) => b.length >= 8 && ["ftyp", "moov", "mdat", "wide", "free"].includes(b.subarray(4, 8).toString()) },
};

type Req = IncomingMessage & { url: string };
type Ctx = { req: Req; res: ServerResponse; url: URL; device?: string; user?: VaultUser };
type MessageResult = Awaited<ReturnType<VaultApp["send"]>>;
type SseEntry = { deviceId?: string; userId?: string; close: () => void };

export class VaultServer {
  readonly app: VaultApp;
  private port: number;
  private readonly host: string;
  private readonly originOption?: URL;
  private server?: Server;
  private readonly sending = new Map<string, { digest: string; result: Promise<MessageResult> }>();
  private readonly staticCache = new Map<string, StaticEntry>();
  private readonly sse = new Set<SseEntry>();
  private readonly unsubscribeUserDisabled: () => void;
  /** Cached active device/owner snapshot keyed by SQLite (data_version, total_changes). */
  private authSnapshot?: { version: string; activeDevices: Set<string>; owners: Set<string>; checkedSeq?: number };
  /** Per-device timestamps (ms) of recent `POST /api/t3/link` calls, for rate limiting (ADR 0010). */
  private readonly t3LinkHits = new Map<string, number[]>();

  constructor(app: VaultApp, opts: ServerOptions = {}) {
    this.app = app;
    this.port = opts.port ?? 4777;
    this.host = opts.host ?? "127.0.0.1";
    this.originOption = opts.origin ? new URL(opts.origin) : undefined;
    app.push.setOrigin(() => this.origin?.origin);
    this.unsubscribeUserDisabled = app.onUserDisabled((userId) => this.closeUserStreams(userId));
  }

  /** Ordinary sends have client keys. Answers have a separate question-specific ledger.
   * Store the request fingerprint alongside the result so a delayed retry can't resolve
   * to a different recipient, and share the first request before the engine answers. */
  private async sendOnce(key: string, input: Parameters<VaultApp["send"]>[0]): Promise<MessageResult> {
    const { actor, ...message } = input;
    this.app.requireReadableBot(message.botId, actor);
    const digest = createHash("sha256").update(JSON.stringify(message)).digest("hex");
    const mismatch = () => new Conflict("That message key was already used for a different message.");
    const pending = this.sending.get(key);
    if (pending) {
      if (pending.digest !== digest) throw mismatch();
      return pending.result;
    }
    const row = this.app.db.prepare("SELECT result FROM vault_idempotency WHERE key = ?").get(key) as { result: string } | undefined;
    if (row) {
      const { request_hash, ...prior } = JSON.parse(row.result) as MessageResult & { request_hash?: string };
      // Older results have no fingerprint. Retain their replay behaviour within the original bot.
      if (request_hash ? request_hash !== digest : this.app.requireThread(prior.thread_id, actor?.id).bot_id !== message.botId) throw mismatch();
      return prior;
    }
    const result = this.app.send(input).then((sent) => {
      this.app.db.prepare("INSERT INTO vault_idempotency (key, result, created_at) VALUES (?, ?, ?)")
        .run(key, JSON.stringify({ ...sent, request_hash: digest }), this.app.clock.now().toISOString());
      return sent;
    });
    this.sending.set(key, { digest, result });
    try { return await result; }
    finally { this.sending.delete(key); }
  }

  /** Effective public origin, reading `app.settings.origin` dynamically when needed. */
  private get origin(): URL | undefined {
    const raw = this.app.settings.origin;
    if (raw) {
      try { return new URL(raw); } catch { /* ignore invalid saved origin */ }
    }
    return this.originOption;
  }

  get localOrigin(): string {
    return `http://${this.host === "::1" ? "[::1]" : this.host}:${this.port}`;
  }

  async listen(): Promise<number> {
    this.server = createServer((req, res) => {
      this.handle(req as Req, res).catch((err) => this.fail(res, err));
    });
    await new Promise<void>((ok, fail) => {
      this.server!.once("error", fail);
      this.server!.listen(this.port, this.host, () => ok());
    });
    const addr = this.server.address();
    // Port 0 asks the OS for a free port; Host and Origin checks need the real one.
    if (typeof addr === "object" && addr) this.port = addr.port;
    // App servers reach the data API over loopback, whatever address Peers is bound to.
    this.app.appServers.setApiOrigin(this.host === "::1" ? `http://[::1]:${this.port}` : `http://127.0.0.1:${this.port}`);
    return this.port;
  }

  async close(): Promise<void> {
    this.unsubscribeUserDisabled();
    this.app.push.setOrigin(undefined);
    for (const entry of [...this.sse]) entry.close();
    await new Promise<void>((ok) => this.server?.close(() => ok()) ?? ok());
  }

  private getAuthSnapshot(busSeq?: number): { activeDevices: Set<string>; owners: Set<string> } {
    if (busSeq !== undefined && this.authSnapshot?.checkedSeq === busSeq) {
      return this.authSnapshot;
    }
    const dv = (this.app.db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined)?.data_version ?? 0;
    const tc = (this.app.db.prepare("SELECT total_changes() AS n").get() as { n?: number } | undefined)?.n ?? 0;
    const version = `${dv}:${tc}`;
    if (this.authSnapshot && this.authSnapshot.version === version) {
      if (busSeq !== undefined) this.authSnapshot.checkedSeq = busSeq;
      return this.authSnapshot;
    }
    const activeDevices = new Set(
      (this.app.db.prepare(
        `SELECT d.device_id FROM vault_devices d JOIN vault_users u ON u.user_id = d.user_id
         WHERE d.revoked_at IS NULL AND u.disabled_at IS NULL`,
      ).all() as { device_id: string }[]).map((r) => r.device_id),
    );
    const owners = new Set(
      (this.app.db.prepare(
        "SELECT user_id FROM vault_users WHERE role = 'owner' AND disabled_at IS NULL",
      ).all() as { user_id: string }[]).map((r) => r.user_id),
    );
    this.authSnapshot = { version, activeDevices, owners, ...(busSeq !== undefined ? { checkedSeq: busSeq } : {}) };
    return this.authSnapshot;
  }

  private isDeviceActive(deviceId: string, busSeq?: number): boolean {
    return this.getAuthSnapshot(busSeq).activeDevices.has(deviceId);
  }

  private isOwnerUser(userId: string, busSeq?: number): boolean {
    return this.getAuthSnapshot(busSeq).owners.has(userId);
  }

  private closeDeviceStreams(deviceId: string): void {
    for (const entry of [...this.sse]) {
      if (entry.deviceId === deviceId) entry.close();
    }
  }

  private closeUserStreams(userId: string): void {
    for (const entry of [...this.sse]) {
      if (entry.userId === userId) entry.close();
    }
    const devs = this.app.db.prepare("SELECT device_id FROM vault_devices WHERE user_id = ?").all(userId) as { device_id: string }[];
    for (const row of devs) this.closeDeviceStreams(row.device_id);
  }

  private requireOwner(ctx: Ctx): void {
    if (ctx.user?.role !== "owner") throw new Forbidden("only an owner can do that");
  }

  /** A device or its role can change while a request or handoff is in flight. */
  private recheckSession(ctx: Ctx): { device: string; user: VaultUser } {
    const current = this.sessionAuth(ctx.req);
    if (!current || current.user.id !== ctx.user!.id) throw new HttpError(401, "pair this device first");
    ctx.user = current.user;
    return current;
  }

  private recheckOwner(ctx: Ctx): void {
    const current = this.recheckSession(ctx);
    if (current.user.role !== "owner") throw new Forbidden("only an owner can do that");
  }

  private async ownerBody(ctx: Ctx): Promise<Record<string, any>> {
    this.requireOwner(ctx);
    const body = await this.json(ctx.req);
    this.recheckOwner(ctx);
    return body;
  }

  // ------------------------------------------------------------------ pairing

  /** A single-use pairing code, valid for ten minutes (`peers pair`, Settings). */
  createPairingCode(userId?: string): string {
    const target = userId ?? this.app.primaryOwnerId;
    const user = this.app.getUser(target);
    if (!user) throw new NotFound(`no user ${target}`);
    if (user.disabled_at) throw new Conflict(`${user.name} is disabled`);
    return mintPairingCode(this.app.db, this.app.clock.now(), target);
  }

  private redeem(code: string, name: string): { token: string; user: VaultUser } | undefined {
    const clean = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (clean.length !== 6) return undefined;
    const db = this.app.db;
    const row = db.prepare("SELECT * FROM vault_pairing WHERE code_hash = ?").get(sha(clean)) as Record<string, string | null> | undefined;
    if (!row || row.used_at || Date.parse(String(row.expires_at)) < this.app.clock.now().getTime()) return undefined;
    const userId = row.user_id ?? this.app.primaryOwnerId;
    const user = this.app.getUser(userId);
    if (!user || user.disabled_at) return undefined;
    const nowIso = this.app.clock.now().toISOString();
    const r = db.prepare("UPDATE vault_pairing SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
      .run(nowIso, sha(clean));
    if (Number(r.changes) !== 1) return undefined;
    const token = randomBytes(32).toString("base64url");
    const id = `dev-${randomBytes(6).toString("hex")}`;
    db.prepare("INSERT INTO vault_devices (device_id, name, token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, name.slice(0, 80) || "Device", sha(token), user.id, nowIso, nowIso);
    return { token, user };
  }

  private sessionAuth(req: Req): { device: string; user: VaultUser } | undefined {
    const cookie = req.headers.cookie ?? "";
    const m = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([A-Za-z0-9_-]{20,100})`).exec(cookie);
    if (!m) return undefined;
    const hash = sha(m[1]!);
    const row = this.app.db.prepare(
      `SELECT d.device_id, d.token_hash, d.last_seen_at,
              u.user_id, u.name, u.role, u.created_at, u.disabled_at
       FROM vault_devices d
       JOIN vault_users u ON u.user_id = d.user_id
       WHERE d.token_hash = ? AND d.revoked_at IS NULL AND u.disabled_at IS NULL`,
    ).get(hash) as Record<string, string | null> | undefined;
    if (!row || !row.token_hash) return undefined;
    // Constant-time confirmation of the looked-up hash.
    const a = Buffer.from(row.token_hash);
    const b = Buffer.from(hash);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
    const now = this.app.clock.now();
    if (!row.last_seen_at || now.getTime() - Date.parse(row.last_seen_at) > 60_000) {
      this.app.db.prepare("UPDATE vault_devices SET last_seen_at = ? WHERE device_id = ?").run(now.toISOString(), row.device_id);
    }
    return {
      device: String(row.device_id),
      user: {
        id: String(row.user_id),
        name: String(row.name),
        role: row.role === "owner" ? "owner" : "member",
        created_at: String(row.created_at),
        disabled_at: row.disabled_at ?? null,
      },
    };
  }

  private setSession(ctx: Ctx, token: string): void {
    const secure = this.isSecure(ctx.req);
    ctx.res.setHeader("Set-Cookie",
      `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure ? "; Secure" : ""}`);
  }

  // ------------------------------------------------------------------ request checks

  /** Requests through the local proxy carry forwarded headers; trust them only from loopback. */
  private fromLoopback(req: Req): boolean {
    const a = req.socket.remoteAddress ?? "";
    return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
  }

  private isSecure(req: Req): boolean {
    return this.fromLoopback(req) && req.headers["x-forwarded-proto"] === "https" ||
      (!!this.origin && this.origin.protocol === "https:" && this.hostOf(req) === this.origin.host);
  }

  private hostOf(req: Req): string {
    const forwarded = this.fromLoopback(req) ? req.headers["x-forwarded-host"] : undefined;
    return String(forwarded ?? req.headers.host ?? "").toLowerCase();
  }

  private allowedHosts(): Set<string> {
    const hosts = new Set([`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`]);
    if (this.origin) hosts.add(this.origin.host.toLowerCase());
    return hosts;
  }

  private allowedOrigins(): Set<string> {
    const o = new Set([`http://127.0.0.1:${this.port}`, `http://localhost:${this.port}`, `http://[::1]:${this.port}`]);
    if (this.origin) o.add(this.origin.origin);
    return o;
  }

  // ------------------------------------------------------------------ dispatch

  private async handle(req: Req, res: ServerResponse): Promise<void> {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (!this.allowedHosts().has(this.hostOf(req))) {
      return this.send(res, 421, { error: "unknown host" });
    }
    const url = new URL(req.url, "http://local");
    const ctx: Ctx = { req, res, url };
    // App frames: their own policy, framed by Peers only (ADR 0006).
    if (url.pathname.startsWith("/apps/")) return this.serveApp(ctx);
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    if (!url.pathname.startsWith("/api/")) return this.serveStatic(ctx);

    // The API answers Peers' own pages only: never an opaque-origin app frame, never another
    // site (CONTRACT_TESTS #6). The SameSite=Strict cookie already keeps the session out of
    // such requests; these refuse them before they reach a route.
    const site = String(req.headers["sec-fetch-site"] ?? "");
    if (req.headers.origin === "null" || (site && site !== "same-origin" && site !== "none")) {
      return this.send(res, 403, { error: "cross-origin request refused" });
    }
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      if (req.headers["x-peers"] !== "1") return this.send(res, 403, { error: "missing X-Peers header" });
      const origin = req.headers.origin;
      if (origin && !this.allowedOrigins().has(origin)) return this.send(res, 403, { error: "cross-origin request refused" });
    }
    if (url.pathname === "/api/pair" && method === "POST") {
      const body = await this.json(req);
      const redeemed = this.redeem(String(body.code ?? ""), String(body.name ?? "Device"));
      if (!redeemed) return this.send(res, 403, { error: "that code is wrong, used or expired" });
      this.setSession(ctx, redeemed.token);
      return this.send(res, 200, { ok: true, user: redeemed.user });
    }
    const auth = this.sessionAuth(req);
    if (!auth) return this.send(res, 401, { error: "pair this device first" });
    ctx.device = auth.device;
    ctx.user = auth.user;
    res.setHeader("Cache-Control", "no-store");
    // #11. A second tab can pair a different person between composing and
    // sending, or before SSE reconnects. The expected reader can only reject,
    // never select, a session.
    const expectedReader = `${encodeURIComponent(this.app.vaultId)}:${encodeURIComponent(auth.user.id)}`;
    const reader = req.headers["x-peers-reader"]
      ?? (url.pathname === "/api/events" && url.searchParams.has("reader") ? url.searchParams.get("reader") ?? "" : undefined);
    if (reader !== undefined && reader !== expectedReader) {
      return this.send(res, 401, { error: "the paired reader changed" });
    }
    return this.route(ctx, method);
  }

  private async route(ctx: Ctx, method: string): Promise<void> {
    const { url, res } = ctx;
    const app = this.app;
    const user = ctx.user!;
    const p = url.pathname;
    const q = (k: string): string => url.searchParams.get(k) ?? "";
    const m = (re: RegExp): RegExpExecArray | null => re.exec(p);
    let match: RegExpExecArray | null;

    if (method === "GET" && p === "/api/connections") {
      this.requireOwner(ctx);
      return this.send(res,200,app.assistants.list(user.id));
    }
    if (method === "POST" && (match = m(/^\/api\/connections\/([a-z_]+)$/))) {
      const body = await this.ownerBody(ctx);
      return this.send(res,200,app.assistants.admin(user.id,match[1],body,()=>this.recheckOwner(ctx)));
    }
    if (method === "GET" && p === "/api/state") {
      const providers = await app.engine.providers();
      // Pairing and roles can change while the engine is answering. Form a
      // single synchronous, actor-scoped snapshot after that boundary.
      const current = this.sessionAuth(ctx.req);
      if (!current || current.user.id !== ctx.user!.id) throw new HttpError(401, "pair this device first");
      const user = current.user;
      let home: Record<string, unknown> | undefined;
      if (q("home") === "1") {
        // A failed optional Home read must not prevent navigation to other routes.
        try { home = app.today(user.id); } catch { /* Normal /api/today reports the error. */ }
      }
      const { bots, ...today } = home ?? {};
      const coming = bots ? undefined : app.triggers.coming(Infinity);
      return this.send(res, 200, {
        vault: { id: app.vaultId, name: app.settings.name, owner: app.settings.owner, tz: app.settings.tz,
          ...(user.role === "owner" ? { connections:true } : {}) },
        user,
        users: app.listUsers(),
        layout: app.layout,
        settings: {
          default_model: app.settings.default_model,
          origin: app.settings.origin ?? null,
          t3_origin: app.settings.t3_origin ?? null,
          ...(user.role === "owner" ? { brief: app.settings.brief ?? DEFAULT_BRIEF_SETTINGS, brief_status: app.morningBrief.status() } : {}),
        },
        engine: { kind: app.engine.kind, providers },
        t3: { available: app.t3Available },
        demo: app.demoMode(),
        bots: bots ?? app.botStatusesFor(app.readableBots(user), user.id, { coming }),
        ...(home ? { today } : { home_pins: app.homePins.list(user.id) }),
        rooms: OPEN_TAB_FEATURES,
        epoch: app.bus.epoch, seq: app.bus.current,
        device: ctx.device,
      });
    }
    if (method === "GET" && p === "/api/tree") {
      return this.send(res, 200, {
        ...app.treeView(),
        changed: app.files.unseen(500, user.id).map((f) => f.path),
        deleted_count: app.countDeletedPages(),
      });
    }
    if (method === "GET" && p === "/api/layout") return this.send(res, 200, { layout: app.layout, error: app.layoutError ?? null });
    if (method === "PUT" && p === "/api/layout") {
      const b = await this.ownerBody(ctx);
      return this.send(res, 200, { layout: app.updateLayout(b.layout) });
    }
    if (method === "GET" && p === "/api/file") return this.send(res, 200, app.readFile(q("path"), user.id));
    if (method === "PUT" && p === "/api/file") {
      const b = await this.json(ctx.req, EDIT_JSON_LIMIT);
      const current = this.recheckSession(ctx);
      if (typeof b.path !== "string" || typeof b.content !== "string") {
        throw new BadRequest("path and content are required");
      }
      return this.send(res, 200, app.saveFile(
        b.path,
        b.content,
        typeof b.expect_hash === "string" && b.expect_hash.trim() ? b.expect_hash : undefined,
        current.user,
      ));
    }
    if (method === "GET" && p === "/api/file/versions") return this.send(res, 200, app.listFileVersions(q("path"), user.id));
    if (method === "GET" && p === "/api/file/version") {
      const rawN = q("n");
      const n = /^\d+$/.test(rawN) ? Number(rawN) : NaN;
      return this.send(res, 200, app.readFileVersion(q("path"), n, user.id));
    }
    if (method === "POST" && p === "/api/file/restore") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      const n = typeof b.n === "number" ? b.n : typeof b.n === "string" && /^\d+$/.test(b.n) ? Number(b.n) : NaN;
      return this.send(res, 200, app.restoreFile(
        String(b.path ?? ""),
        n,
        typeof b.expect_hash === "string" && b.expect_hash.trim() ? b.expect_hash : undefined,
        current.user,
      ));
    }
    // U2: recently deleted pages and permanent removal (ADR 0024).
    if (method === "GET" && p === "/api/file/deleted") return this.send(res, 200, app.listDeletedPages(user.id));
    if (method === "POST" && p === "/api/file/forget") {
      const b = await this.json(ctx.req);
      this.recheckSession(ctx);
      return this.send(res, 200, app.forgetDeletedFile(String(b.path ?? "")));
    }
    if ((method === "GET" || method === "HEAD") && p === "/api/raw") return this.serveRaw(ctx, q("path"));
    if (method === "POST" && p === "/api/home/pins") {
      const body = await this.json(ctx.req);
      const current = this.sessionAuth(ctx.req);
      if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
      const home_pins = app.homePins.set(user.id, body);
      app.bus.publish("today.changed", {}, { userId: user.id });
      return this.send(res, 200, { home_pins });
    }
    if (method === "POST" && p === "/api/seen") {
      const b = await this.json(ctx.req);
      return this.send(res, 200, { ok: app.markSeen(String(b.path ?? ""), typeof b.hash === "string" ? b.hash : undefined, user.id) });
    }
    if (method === "POST" && p === "/api/seen/all") return this.send(res, 200, { seen: app.seeAll(user.id) });
    if (method === "POST" && p === "/api/folders") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      if (b.agent === true && current.user.role !== "owner") {
        throw new Forbidden("only an owner can add an agent to the layout");
      }
      const withAgent = b.agent !== false && current.user.role === "owner";
      return this.send(res, 200, await app.createFolder(String(b.parent ?? ""), String(b.name ?? ""),
        b.brief ? String(b.brief) : undefined, withAgent, current.user));
    }
    if (method === "POST" && p === "/api/folders/archive") {
      const b = await this.ownerBody(ctx);
      return this.send(res, 200, app.archive(String(b.path)));
    }
    if (method === "POST" && p === "/api/folders/restore") {
      const b = await this.ownerBody(ctx);
      return this.send(res, 200, app.restore(String(b.path)));
    }
    if (method === "POST" && p === "/api/files/move") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      return this.send(res, 200, app.moveFile(String(b.from), String(b.to), current.user));
    }
    if (method === "POST" && p === "/api/files/upload") {
      const data = await this.raw(ctx.req, FILE_UPLOAD_LIMIT);
      const current = this.recheckSession(ctx);
      const rawConflict = q("conflict");
      const onConflict = rawConflict === "rename" || rawConflict === "overwrite" ? rawConflict : "error";
      return this.send(res, 200, app.uploadFile(q("dir"), q("name"), data, { onConflict }, current.user));
    }
    if (method === "POST" && p === "/api/files/delete") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      return this.send(res, 200, app.deleteFile(String(b.path), current.user));
    }

    if (method === "POST" && p === "/api/bots") {
      const body = await this.ownerBody(ctx);
      return this.send(res, 200, app.addAgent(String(body.path ?? ""), user.id));
    }
    if (method === "DELETE" && (match = m(/^\/api\/bots\/([\w-]+)$/))) {
      this.requireOwner(ctx);
      return this.send(res, 200, app.removeAgent(match[1]!));
    }
    if (method === "GET" && (match = m(/^\/api\/bots\/([\w-]+)$/))) return this.send(res, 200, app.botDetail(match[1]!, user.id));
    if (method === "PATCH" && (match = m(/^\/api\/bots\/([\w-]+)$/))) {
      const patch = await this.ownerBody(ctx);
      // An old tab may still hold a deleted trigger or another owner's earlier instructions.
      if (("triggers" in patch || "instructions" in patch) && typeof patch.if_version !== "string") {
        throw new Conflict("Reload Peers before changing triggers or instructions.");
      }
      return this.send(res, 200, app.updateBot(match[1]!, patch as never, user.id));
    }
    if (method === "POST" && (match = m(/^\/api\/bots\/([\w-]+)\/run$/))) return this.send(res, 200, { thread_id: await app.runNow(match[1]!, user) });
    if (method === "POST" && (match = m(/^\/api\/bots\/([\w-]+)\/stop$/))) {
      app.requireBot(match[1]!);
      return this.send(res, 200, { stopped: await app.conversations.stopBot(match[1]!, user.id) });
    }
    if (method === "GET" && (match = m(/^\/api\/bots\/([\w-]+)\/threads$/))) {
      app.requireReadableBot(match[1]!, user);
      return this.send(res, 200, { threads: app.conversations.list(match[1]!, { archived: q("archived") === "1" }, user.id) });
    }
    if (method === "GET" && (match = m(/^\/api\/bots\/([\w-]+)\/sources$/))) {
      return this.send(res, 200, app.sourcesFor(match[1]!));
    }
    if (method === "GET" && (match = m(/^\/api\/bots\/([\w-]+)\/space$/))) {
      return this.send(res, 200, app.spaceReport(match[1]!));
    }
    if (method === "POST" && (match = m(/^\/api\/bots\/([\w-]+)\/space$/))) {
      return this.send(res, 200, await app.giveSpace(match[1]!, user));
    }
    if (method === "GET" && (match = m(/^\/api\/bots\/([\w-]+)\/space\/versions$/))) {
      return this.send(res, 200, app.listSpaceVersions(match[1]!));
    }
    if (method === "POST" && (match = m(/^\/api\/bots\/([\w-]+)\/space\/restore$/))) {
      const b = await this.json(ctx.req);
      return this.send(res, 200, app.restoreSpaceVersion(match[1]!, Number(b.n), user));
    }
    if (method === "POST" && (match = m(/^\/api\/bots\/([\w-]+)\/messages$/))) {
      const b = await this.json(ctx.req);
      const ask = typeof b.ask_message_id === "string" && !!b.ask_message_id;
      if (b.ask_message_id !== undefined && !ask) throw new BadRequest("Invalid question id.");
      if (b.client_key !== undefined && (typeof b.client_key !== "string" || b.client_key.length > 128)) {
        throw new BadRequest("Invalid client key.");
      }
      const context = b.context && typeof b.context === "object" ? {
        ...(typeof b.context.path === "string" ? { path: b.context.path } : {}),
        ...(typeof b.context.selection === "string" ? { selection: b.context.selection } : {}),
        ...(Array.isArray(b.context.attachment_ids)
          ? { attachment_ids: b.context.attachment_ids.filter((x: unknown): x is string => typeof x === "string" && x.length > 0).slice(0, 6) }
          : {}),
      } : undefined;
      let model: ReturnType<typeof validateDef>["model"];
      if (b.model !== undefined && b.model !== null) {
        if (typeof b.model !== "object" || Array.isArray(b.model)) throw new BadRequest("invalid model");
        try {
          model = validateDef({ id: "model-check", name: "x", model: b.model }).model;
        } catch (err) {
          throw new BadRequest(err instanceof Error ? err.message : "invalid model");
        }
      }
      const input = {
        botId: match[1]!, text: String(b.text ?? b.body ?? ""),
        ...(typeof b.thread_id === "string" && b.thread_id ? { threadId: b.thread_id } : {}),
        ...(ask ? {
          askMessageId: b.ask_message_id, clientKey: b.client_key,
          beforeDispatch: () => {
            const current = this.sessionAuth(ctx.req);
            if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
            const thread = app.requireThread(b.thread_id, user.id);
            app.requireReadableBot(thread.bot_id, current.user);
          },
        } : {}),
        ...(context ? { context } : {}),
        ...(model ? { model } : {}),
        actor: user,
      };
      if (!ask && b.client_key) {
        const result = await this.sendOnce(`msg:${user.id}:${b.client_key}`, input);
        return this.send(res, 200, result);
      }
      const result = await app.send(input).catch((error: unknown) => {
        if (!ask || !(error instanceof Conflict) || typeof b.thread_id !== "string") throw error;
        // Older clients interpret any 409 on a choice as proof of delivery. Recheck
        // access, then reserve that status for a confirmed answer to this question.
        const current = this.sessionAuth(ctx.req);
        if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
        const thread = app.requireThread(b.thread_id, user.id);
        app.requireReadableBot(thread.bot_id, current.user);
        if (thread.bot_id !== match![1]) throw new BadRequest("That conversation belongs to another agent.");
        const decisions = app.conversations.decisions;
        if (decisions.replay(thread.id, b.ask_message_id, user.id, b.client_key, b.text ?? b.body)) {
          return { thread_id: thread.id, mentioned: [] };
        }
        const status = app.conversations.decision(thread.id, b.ask_message_id, user.id, b.client_key)?.state;
        if (status === "sent" || status === "already-answered") throw error;
        if (status === "unknown") throw new HttpError(503, "Delivery unknown. Check the conversation.");
        throw new HttpError(410, "This question is unavailable. Check the conversation.");
      });
      return this.send(res, 200, result);
    }
    if (method === "GET" && (match = m(/^\/api\/threads\/([\w:.-]+)\/decision$/))) {
      const id = match[1]!, question = q("message_id");
      if (!question) throw new BadRequest("Missing question id.");
      const check = () => {
        const current = this.sessionAuth(ctx.req);
        if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
        const t = app.requireThread(id, user.id);
        const bot = app.requireReadableBot(t.bot_id, current.user);
        if (t.archived || bot.archived) throw new NotFound("Question unavailable.");
      };
      check();
      await app.conversations.decisions.reconcile(id, question);
      check();
      return this.send(res, 200, app.conversations.decision(id, question, user.id, q("client_key")));
    }
    if (method === "GET" && (match = m(/^\/api\/threads\/([\w:.-]+)$/))) {
      const thread = app.requireThread(match[1]!, user.id);
      if (app.registry.get(thread.bot_id)) app.requireReadableBot(thread.bot_id, user);
      const live = app.liveWorkFor(thread.id, user, thread);
      // A deep link can reach chat without opening Home. Include the same public
      // explanation here, but never excerpts or file references in the summary.
      const ask = thread.ask
        ? { ...thread.ask, ...app.conversations.questionSummary(thread.id, thread.ask.message_id) } : undefined;
      return this.send(res, 200, {
        thread: ask ? { ...thread, ask } : thread,
        messages: await app.threadMessages(thread.id),
        notes: app.notes.forThread(thread.id),
        ...(live ? { live } : {}),
      });
    }
    if (method === "GET" && p === "/api/runs") {
      const botId = q("bot").trim();
      if (!botId) throw new BadRequest("bot is required");
      const rawLimit = q("limit").trim();
      let limit = 20;
      if (rawLimit) {
        if (!/^\d+$/.test(rawLimit)) throw new BadRequest("limit must be a positive integer");
        limit = Number(rawLimit);
        if (limit < 1) throw new BadRequest("limit must be a positive integer");
      }
      return this.send(res, 200, { runs: app.botRuns(botId, limit, user) });
    }
    if (method === "GET" && (match = m(/^\/api\/runs\/([^/]+)$/))) {
      let runId: string;
      try {
        runId = decodeURIComponent(match[1]!);
      } catch {
        throw new BadRequest("invalid run id");
      }
      if (!runId) throw new BadRequest("run id is required");
      return this.send(res, 200, app.runDetail(runId, user));
    }
    if (method === "GET" && p === "/api/usage") {
      const botId = q("bot").trim();
      return this.send(res, 200, botId ? app.botUsage(botId, user) : app.vaultUsage(user));
    }
    if (method === "POST" && (match = m(/^\/api\/threads\/([\w:.-]+)\/model$/))) {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      const thread = app.requireThread(match[1]!, current.user.id);
      if (!b.model || typeof b.model !== "object" || Array.isArray(b.model)) throw new BadRequest("model is required");
      let model: ReturnType<typeof validateDef>["model"];
      try {
        model = validateDef({ id: "model-check", name: "x", model: b.model }).model;
      } catch (err) {
        throw new BadRequest(err instanceof Error ? err.message : "invalid model");
      }
      if (!model) throw new BadRequest("model is required");
      await app.conversations.setModel(thread.id, model);
      const scope = thread.origin === "brief" ? { ownersOnly: true } as const : undefined;
      app.bus.publish("thread.updated", { bot_id: thread.bot_id, thread_id: thread.id }, scope);
      app.bus.publish("bots.changed", { bot_id: thread.bot_id }, scope);
      return this.send(res, 200, { thread: app.requireThread(thread.id, current.user.id) });
    }
    if (method === "POST" && (match = m(/^\/api\/threads\/([\w:.-]+)\/(read|stop|archive)$/))) {
      const thread = app.requireThread(match[1]!, user.id);
      if (match[2] === "read") {
        let upTo: string | undefined;
        if (String(ctx.req.headers["content-type"] ?? "").startsWith("application/json")) {
          const b = await this.json(ctx.req);
          if (typeof b.up_to === "string" && b.up_to.trim()) upTo = b.up_to.trim();
        }
        app.conversations.markRead(thread.id, upTo, user.id);
        const scope = { userId: user.id };
        app.bus.publish("thread.updated", { bot_id: thread.bot_id, thread_id: thread.id }, scope);
        app.bus.publish("bots.changed", { bot_id: thread.bot_id }, scope);
        app.bus.publish("today.changed", {}, scope);
        return this.send(res, 200, { ok: true });
      }
      if (match[2] === "archive" && thread.origin === "brief" && await app.morningBrief.isWriting(thread.id)) {
        throw new Conflict("The morning brief is still on its way");
      }
      if (match[2] === "stop") await app.conversations.stop(thread.id);
      else await app.conversations.archive(thread.id);
      const scope = thread.origin === "brief" ? { ownersOnly: true } as const : undefined;
      app.bus.publish("thread.updated", { bot_id: thread.bot_id, thread_id: thread.id }, scope);
      app.bus.publish("bots.changed", { bot_id: thread.bot_id }, scope);
      app.bus.publish("today.changed", {}, scope);
      return this.send(res, 200, { ok: true });
    }
    if (method === "GET" && (match = m(/^\/api\/bots\/([\w-]+)\/memory$/))) return this.send(res, 200, app.memory(match[1]!, user.id));
    if (method === "PUT" && (match = m(/^\/api\/bots\/([\w-]+)\/memory$/))) {
      const b = await this.ownerBody(ctx);
      if (typeof b.text !== "string") throw new BadRequest("text is required");
      if (typeof b.if_version !== "string") throw new Conflict("Reload Peers before editing memory.");
      return this.send(res, 200, app.saveMemory(match[1]!, b.text, b.if_version, user.id));
    }
    if (method === "GET" && p === "/api/providers") return this.send(res, 200, { engine: app.engine.kind, providers: await app.signins.status() });
    if (method === "POST" && (match = m(/^\/api\/providers\/(claude|codex|antigravity)\/(login|code|cancel)$/))) {
      this.requireOwner(ctx);
      const provider = match[1] as Provider;
      if (match[2] === "login") return this.send(res, 200, { login: await app.signins.start(provider) });
      if (match[2] === "cancel") { app.signins.cancel(provider); return this.send(res, 200, { ok: true }); }
      const b = await this.ownerBody(ctx);
      let accepted = false;
      try {
        accepted = await app.signins.submit(provider, String(b.code ?? ""));
      } catch (err) {
        throw new BadRequest(err instanceof Error ? err.message : "could not submit sign-in code");
      }
      if (!accepted) throw new BadRequest("no sign-in is waiting for a code");
      return this.send(res, 200, { ok: true });
    }
    if (method === "GET" && p === "/api/models") {
      return this.send(res, 200, { models: await app.engine.models(), providers: await app.engine.providers(), default_model: app.settings.default_model });
    }

    if (method === "GET" && p === "/api/annotations") {
      return this.send(res, 200, { notes: app.notes.forPath(checkRead(app.root, q("path")), user.id) });
    }
    if (method === "POST" && p === "/api/annotations") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      try {
        return this.send(res, 200, app.notes.upsert(b as never, { id: current.user.id, name: current.user.name }));
      } catch (err) {
        if (err instanceof AnnotationTextConflict) return this.send(res, 409, { error: err.message, note: err.note });
        throw err;
      }
    }
    if (method === "DELETE" && (match = m(/^\/api\/annotations\/([\w-]+)$/))) {
      return this.send(res, 200, { removed: app.notes.remove(match[1]!, { id: user.id, role: user.role }) });
    }
    if (method === "POST" && p === "/api/annotations/send") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      const keys = Array.isArray(b.keys) ? b.keys.map(String).slice(0, 50) : [];
      const into = typeof b.thread_id === "string" ? b.thread_id : undefined;
      const actor = { id: current.user.id, name: current.user.name };
      const result = await app.notes.send(
        {
          path: String(b.path), keys, idempotency_key: String(b.idempotency_key ?? randomBytes(8).toString("hex")),
          ...(typeof b.retry_failed_at === "string" ? { retry_failed_at: b.retry_failed_at } : {}),
        },
        async (bot, text, title) => {
          const target = into ? app.conversations.view(into, current.user.id) : undefined;
          if (target && target.bot_id === bot.def.id && !target.archived) {
            await app.conversations.post(into!, text, { speaker: actor });
            return into!;
          }
          return app.conversations.start(bot, text, { origin: "notes", title, speaker: actor });
        },
        actor,
      );
      return this.send(res, 200, result);
    }
    if (method === "POST" && p === "/api/attachments") {
      const data = await this.raw(ctx.req, ATTACHMENT_LIMIT);
      this.recheckSession(ctx);
      return this.send(res, 200, { attachment_id: app.notes.saveAttachment(data) });
    }
    if (method === "GET" && (match = m(/^\/api\/attachments\/(att-[a-f0-9]{20})$/))) {
      const data = app.notes.attachment(match[1]!);
      if (!data) return this.send(res, 404, { error: "no such attachment" });
      res.writeHead(200, { "Content-Type": "image/png", "Content-Security-Policy": "sandbox; default-src 'none'" });
      return void res.end(data);
    }
    if (method === "POST" && p === "/api/chat/attachments") {
      const data = await this.raw(ctx.req, CHAT_ATTACHMENT_LIMIT);
      this.recheckSession(ctx);
      const mime = typeof ctx.req.headers["content-type"] === "string" ? ctx.req.headers["content-type"] : undefined;
      return this.send(res, 200, app.saveChatAttachment(data, q("name"), mime));
    }
    if (method === "GET" && (match = m(/^\/api\/chat\/attachments\/(chat-[a-f0-9]{20})$/))) {
      const att = app.getChatAttachment(match[1]!);
      if (!att) return this.send(res, 404, { error: "no such attachment" });
      res.writeHead(200, {
        "Content-Type": att.mime,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      });
      return void res.end(att.data);
    }

    if (method === "GET" && p === "/api/today") {
      return this.send(res, 200, app.today(user.id, { visit: q("visit") === "1" }));
    }
    if (method === "POST" && p === "/api/brief/write") {
      this.requireOwner(ctx);
      const status = await app.morningBrief.start(true);
      return this.send(res, 200, { status });
    }
    if (p === "/api/capture" || p.startsWith("/api/capture/")) {
      if (method === "GET" && p === "/api/capture/status") return this.send(res, 200, app.captures.status(q("id"), user));
      if (method === "GET" && p === "/api/capture/targets") return this.send(res, 200, app.captures.targets());
      if (method === "POST") {
        const body = await this.json(ctx.req);
        const current = this.sessionAuth(ctx.req);
        if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
        if (p === "/api/capture/preview") return this.send(res, 200, app.captures.preview(body, current.user));
        if (p === "/api/capture") return this.send(res, 200, app.captures.commit(body, current.user));
        if (p === "/api/capture/undo") return this.send(res, 200, app.captures.undo(body, current.user));
      }
      throw new NotFound("Unknown capture operation.");
    }
    if (method === "GET" && p === "/api/tasks") return this.send(res, 200, app.tasks());
    if (method === "POST" && p === "/api/tasks/add") {
      const b = await this.json(ctx.req);
      if (typeof b.path !== "string" || !b.path.trim()) throw new BadRequest("path is required");
      if (typeof b.title !== "string" || !b.title.trim()) throw new BadRequest("title is required");
      const todo = typeof b.todo === "string" && b.todo.trim() ? b.todo.trim() : undefined;
      const date = typeof b.date === "string" && b.date.trim() ? b.date.trim() : undefined;
      return this.send(res, 200, app.addTask({
        path: b.path,
        title: b.title,
        ...(todo ? { todo } : {}),
        ...(date ? { date } : {}),
      }, user));
    }
    if (method === "POST" && p === "/api/tasks/action") {
      const b = await this.json(ctx.req);
      const action = b.action === "dates" ? "dates" : parseTaskAction(b.action);
      const current = this.sessionAuth(ctx.req);
      if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
      if (action === "dates" && (!b.dates
        || Object.keys(b).some(k => !["action", "path", "line", "title", "expect_hashes", "dates"].includes(k)))) {
        throw new BadRequest("Review the dates on one task.");
      }
      const versions = taskVersions(b, action);
      const line = typeof b.line === "number" && Number.isInteger(b.line) && b.line > 0 ? b.line : NaN;
      if (!Number.isFinite(line)) throw new BadRequest("line must be a positive integer");
      if (typeof b.title !== "string") throw new BadRequest("title is required");
      if (typeof b.path !== "string" || !b.path.trim()) throw new BadRequest("path is required");
      const date = b.date === undefined ? undefined : (b.date === null ? null : (typeof b.date === "string" ? b.date : (() => { throw new BadRequest("date must be YYYY-MM-DD or null"); })()));
      const todo = b.todo === undefined ? undefined : (typeof b.todo === "string" ? b.todo : (() => { throw new BadRequest("todo must be a string"); })());
      try {
        return this.send(res, 200, app.actOnTask({
          ...versions,
          path: b.path,
          line,
          title: b.title,
          action,
          ...(action === "dates" ? { dates: b.dates } : {}),
          ...(date !== undefined ? { date } : {}),
          ...(todo !== undefined ? { todo } : {}),
          ...(b.force === true ? { force: true } : {}),
        }, user));
      } catch (err) {
        if (err instanceof TaskConfirmNeededError) {
          return this.send(res, 409, { error: err.message, needs_confirm: true, detail: err.detail });
        }
        throw err;
      }
    }
    if (method === "POST" && p === "/api/tasks/batch") {
      const b = await this.json(ctx.req);
      const action = parseTaskAction(b.action);
      const current = this.sessionAuth(ctx.req);
      if (!current || current.user.id !== user.id) throw new HttpError(401, "pair this device first");
      const versions = taskVersions(b, action);
      if (!Array.isArray(b.items)) throw new BadRequest("items must be an array");
      const items = b.items.map((raw: unknown) => {
        if (!raw || typeof raw !== "object") throw new BadRequest("each item must be an object");
        const r = raw as Record<string, unknown>;
        if (typeof r.path !== "string" || !r.path.trim()) throw new BadRequest("each item needs path");
        if (typeof r.line !== "number" || !Number.isInteger(r.line) || r.line <= 0) throw new BadRequest("each item needs a positive integer line");
        if (typeof r.title !== "string") throw new BadRequest("each item needs title");
        return { path: r.path, line: r.line, title: r.title };
      });
      const date = b.date === undefined ? undefined : (b.date === null ? null : (typeof b.date === "string" ? b.date : (() => { throw new BadRequest("date must be YYYY-MM-DD or null"); })()));
      const todo = b.todo === undefined ? undefined : (typeof b.todo === "string" ? b.todo : (() => { throw new BadRequest("todo must be a string"); })());
      return this.send(res, 200, app.actOnTasksBatch({
        ...versions,
        action,
        ...(date !== undefined ? { date } : {}),
        ...(todo !== undefined ? { todo } : {}),
        ...(b.force === true ? { force: true } : {}),
        items,
      }, user));
    }
    if (method === "GET" && p === "/api/trail") {
      const rawFrom = q("from");
      const from = rawFrom ? rawFrom.split(";").map((s) => s.trim()).filter(Boolean) : [];
      return this.send(res, 200, app.trail(q("bot"), from));
    }
    if (method === "GET" && p === "/api/search") {
      const includeHidden = q("hidden") === "1" || q("hidden") === "true";
      return this.send(res, 200, { results: app.search(q("q").slice(0, SEARCH_MAX_QUERY_CHARS), { includeHidden }) });
    }
    if (method === "PATCH" && p === "/api/settings") {
      const b = await this.ownerBody(ctx);
      const patch: Record<string, unknown> = {};
      if (typeof b.name === "string" && b.name.trim()) patch.name = b.name.trim().slice(0, 80);
      if (typeof b.owner === "string" && b.owner.trim()) patch.owner = b.owner.trim().slice(0, 80);
      if ("brief" in b) {
        const { brief } = b;
        if (typeof brief !== "object" || brief === null || Array.isArray(brief)) {
          throw new BadRequest("brief must contain enabled and at");
        }
        const { enabled, at } = brief as Record<string, unknown>;
        if (typeof enabled !== "boolean" || !isValidTimeHHMM(at)) {
          throw new BadRequest("brief needs a boolean enabled and a time in HH:MM");
        }
        patch.brief = { enabled, at };
      }
      if (b.default_model && typeof b.default_model === "object") {
        try {
          const model = validateDef({ id: "settings-check", name: "x", model: b.default_model }).model;
          if (!model?.provider) throw new Error("choose Claude, Codex or Antigravity");
          patch.default_model = model;
        } catch (err) {
          throw new BadRequest(err instanceof Error ? err.message : "invalid default model");
        }
      }
      if ("t3_origin" in b && b.t3_origin !== undefined) {
        if (b.t3_origin === null) {
          patch.t3_origin = undefined;
        } else if (typeof b.t3_origin === "string") {
          try {
            patch.t3_origin = validateT3Origin(b.t3_origin);
          } catch (err) {
            throw new BadRequest(err instanceof Error ? err.message : "invalid t3_origin");
          }
        } else {
          throw new BadRequest("t3_origin must be an https:// origin, http://127.0.0.1, http://localhost, or null");
        }
      }
      app.updateSettings(patch as never);
      return this.send(res, 200, { ok: true });
    }
    if (method === "POST" && p === "/api/t3/link") {
      const b = await this.ownerBody(ctx);
      if (b.thread_id !== undefined && b.thread_id !== null && typeof b.thread_id !== "string") {
        throw new BadRequest("thread_id must be a string");
      }
      const threadId = typeof b.thread_id === "string" && b.thread_id ? b.thread_id : undefined;
      if (app.engine.kind !== "t3" || !app.settings.t3_origin) {
        return this.send(res, 404, { error: "the agents' T3 is not configured" });
      }
      if (threadId !== undefined) app.requireThread(threadId, user.id);
      const device = ctx.device!;
      const now = app.clock.now().getTime();
      const recent = (this.t3LinkHits.get(device) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= 6) {
        this.t3LinkHits.set(device, recent);
        return this.send(res, 429, { error: "too many T3 links; try again in a minute" });
      }
      recent.push(now);
      this.t3LinkHits.set(device, recent);
      const origin = app.settings.t3_origin;
      const links = await app.t3Links(threadId);
      this.recheckOwner(ctx);
      if (origin !== app.settings.t3_origin) throw new Conflict("The T3 connection changed. Check it again.");
      if (threadId !== undefined) app.requireThread(threadId, user.id);
      return this.send(res, 200, links);
    }
    if (method === "GET" && p === "/api/users") {
      return this.send(res, 200, { users: app.listUsers(), current: user });
    }
    if (method === "POST" && p === "/api/users") {
      const b = await this.ownerBody(ctx);
      const name = typeof b.name === "string" ? b.name : "";
      const role: UserRole | null = b.role === undefined ? "member" : (b.role === "owner" || b.role === "member" ? b.role : null);
      if (!role) throw new BadRequest("role must be owner or member");
      return this.send(res, 200, { user: app.createUser(name, role) });
    }
    if (method === "PATCH" && (match = m(/^\/api\/users\/([\w-]+)$/))) {
      const targetId = match[1]!;
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      const isSelf = targetId === current.user.id;
      const changingRole = b.role !== undefined;
      const changingDisabled = b.disabled !== undefined;
      if (!isSelf || changingRole || changingDisabled) {
        this.recheckOwner(ctx);
      }
      const patch: { name?: string; role?: UserRole; disabled?: boolean } = {};
      if (b.name !== undefined) {
        if (typeof b.name !== "string") throw new BadRequest("name must be a string");
        patch.name = b.name;
      }
      if (b.role !== undefined) {
        if (b.role !== "owner" && b.role !== "member") throw new BadRequest("role must be owner or member");
        patch.role = b.role;
      }
      if (b.disabled !== undefined) {
        if (typeof b.disabled !== "boolean") throw new BadRequest("disabled must be a boolean");
        patch.disabled = b.disabled;
      }
      return this.send(res, 200, { user: app.updateUser(targetId, patch) });
    }
    if (method === "POST" && p === "/api/pairing-codes") {
      let targetUserId = user.id;
      if (String(ctx.req.headers["content-type"] ?? "").startsWith("application/json")) {
        const b = await this.json(ctx.req);
        if (b.user_id !== undefined && b.user_id !== null) {
          if (typeof b.user_id !== "string" || !b.user_id.trim()) throw new BadRequest("user_id must be a string");
          targetUserId = b.user_id.trim();
        }
      }
      if (targetUserId !== user.id) this.recheckOwner(ctx);
      else this.recheckSession(ctx);
      return this.send(res, 200, { code: this.createPairingCode(targetUserId), minutes: PAIR_MINUTES, user_id: targetUserId });
    }
    if (method === "GET" && p === "/api/devices") {
      const rows = user.role === "owner"
        ? app.db.prepare(
            `SELECT d.device_id, d.name, d.user_id, u.name AS user_name, d.created_at, d.last_seen_at, d.revoked_at
             FROM vault_devices d LEFT JOIN vault_users u ON u.user_id = d.user_id
             ORDER BY d.created_at`,
          ).all()
        : app.db.prepare(
            `SELECT d.device_id, d.name, d.user_id, u.name AS user_name, d.created_at, d.last_seen_at, d.revoked_at
             FROM vault_devices d LEFT JOIN vault_users u ON u.user_id = d.user_id
             WHERE d.user_id = ?
             ORDER BY d.created_at`,
          ).all(user.id);
      return this.send(res, 200, { devices: rows, current: ctx.device });
    }
    if (method === "DELETE" && (match = m(/^\/api\/devices\/([\w-]+)$/))) {
      const devId = match[1]!;
      const dev = app.db.prepare("SELECT device_id, user_id FROM vault_devices WHERE device_id = ?").get(devId) as { device_id: string; user_id: string | null } | undefined;
      if (!dev) return this.send(res, 404, { error: "no such device" });
      if (user.role !== "owner" && dev.user_id !== user.id) {
        throw new Forbidden("you cannot revoke another user's device");
      }
      app.db.prepare("UPDATE vault_devices SET revoked_at = ? WHERE device_id = ?").run(app.clock.now().toISOString(), devId);
      app.push.removeDevice(devId);
      app.appSessions.revokeDevice(devId);
      this.closeDeviceStreams(devId);
      return this.send(res, 200, { ok: true });
    }
    if (method === "GET" && p === "/api/push") {
      const status = app.push.status(ctx.device!, user.id);
      if (user.role === "owner") return this.send(res, 200, status);
      const { brief: _brief, ...prefs } = status.prefs;
      return this.send(res, 200, { ...status, prefs });
    }
    if (method === "PUT" && p === "/api/push/subscription") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      try {
        app.push.subscribe(current.device, current.user.id, b, { enforceStandardHosts: true });
      } catch (err) {
        if (err instanceof PushUnavailableError) {
          return this.send(res, err.status, { error: err.message, reason: err.reason });
        }
        throw err;
      }
      return this.send(res, 200, { ok: true, subscribed: true });
    }
    if (method === "DELETE" && p === "/api/push/subscription") {
      app.push.unsubscribe(ctx.device!);
      return this.send(res, 200, { ok: true, subscribed: false });
    }
    if (method === "PATCH" && p === "/api/push/prefs") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      if ("brief" in b) this.recheckOwner(ctx);
      // #40. Check the editor's snapshot and apply the whole patch in the
      // same synchronous turn. Older tabs silently sent their local zone.
      if ("quiet" in b) {
        const saved = app.push.getPrefs(current.user.id).quiet;
        if ("if_quiet" in b) {
          const expected = validatePushPrefsPatch({ quiet: b.if_quiet }).quiet;
          if (saved?.from !== expected?.from || saved?.to !== expected?.to || saved?.tz !== expected?.tz) {
            return this.send(res, 409, { error: "Quiet hours changed elsewhere. Check the saved hours.", quiet: saved });
          }
        } else if (saved && b.quiet && validatePushPrefsPatch(b).quiet?.tz !== saved.tz) {
          throw new Conflict("Reload Peers before changing the time zone for quiet hours.");
        }
      }
      const prefs = app.push.updatePrefs(current.user.id, b);
      if (current.user.role === "owner") return this.send(res, 200, { ok: true, prefs });
      const { brief: _brief, ...memberPrefs } = prefs;
      return this.send(res, 200, { ok: true, prefs: memberPrefs });
    }
    if (method === "POST" && p === "/api/push/test") {
      return this.send(res, 200, await app.push.sendTest(ctx.device!, user.id));
    }
    if (method === "POST" && p === "/api/apps/open") {
      const b = await this.json(ctx.req);
      const current = this.recheckSession(ctx);
      return this.send(res, 200, app.openApp(String(b.path ?? ""), current.device));
    }
    if (method === "POST" && p === "/api/apps/grant") {
      const b = await this.ownerBody(ctx);
      const network = Array.isArray(b.network) ? b.network.map(String).slice(0, 20) : [];
      return this.send(res, 200, app.grantApp(String(b.root ?? ""), network, b.server === true));
    }
    if (method === "POST" && p === "/api/apps/revoke") {
      const b = await this.ownerBody(ctx);
      return this.send(res, 200, await app.revokeApp(String(b.root ?? "")));
    }
    if (method === "GET" && p === "/api/apps/server") return this.send(res, 200, app.appServer(q("root")));
    if (method === "POST" && p === "/api/apps/server/restart") {
      const b = await this.ownerBody(ctx);
      return this.send(res, 200, await app.restartAppServer(String(b.root ?? "")));
    }
    if (method === "POST" && p === "/api/apps/server/stop") {
      const b = await this.ownerBody(ctx);
      return this.send(res, 200, await app.stopAppServer(String(b.root ?? "")));
    }
    if (method === "GET" && p === "/api/events") return this.events(ctx);
    return this.send(res, 404, { error: "not found" });
  }

  // ------------------------------------------------------------------ live events

  private events(ctx: Ctx): void {
    const { req, res } = ctx;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const bus = this.app.bus;
    const userId = ctx.user!.id;
    const visible = (e: BusEvent, busSeq?: number): boolean => (!e.userId || e.userId === userId)
      && (!e.ownersOnly || this.isOwnerUser(userId, busSeq));
    const last = String(req.headers["last-event-id"] ?? ctx.url.searchParams.get("since") ?? "");
    const [epoch, seqText] = last.split(":");
    const write = (id: string, type: string, data: unknown): void => {
      res.write(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    if (last) {
      const missed = epoch === bus.epoch ? bus.since(Number(seqText)) : undefined;
      if (!missed) write(`${bus.epoch}:${bus.current}`, "resync", { reason: "missed events" });
      else for (const e of missed) if (visible(e)) write(`${bus.epoch}:${e.seq}`, e.type, e.data);
    }
    write(`${bus.epoch}:${bus.current}`, "hello", { epoch: bus.epoch, seq: bus.current });
    const deviceId = ctx.device;
    const checkDevice = !!deviceId && !deviceId.startsWith("server:");
    const isAlive = (busSeq?: number): boolean => !checkDevice || this.isDeviceActive(deviceId!, busSeq);
    let entry!: SseEntry;
    const unsubscribe = bus.subscribe((e) => {
      if (!isAlive(e.seq)) {
        this.app.appSessions.revokeDevice(deviceId!);
        entry.close();
        return;
      }
      if (visible(e, e.seq)) write(`${bus.epoch}:${e.seq}`, e.type, e.data);
    });
    const keepalive = setInterval(() => {
      if (!isAlive()) {
        this.app.appSessions.revokeDevice(deviceId!);
        entry.close();
        return;
      }
      res.write(": keepalive\n\n");
    }, 25_000);
    entry = {
      ...(deviceId ? { deviceId } : {}),
      userId,
      close: () => {
        if (!this.sse.delete(entry)) return;
        clearInterval(keepalive);
        unsubscribe();
        if (!res.writableEnded) res.end();
      },
    };
    this.sse.add(entry);
    req.on("close", entry.close);
  }

  // ------------------------------------------------------------------ app frames (ADR 0006)

  /** The origin the browser used, as CSP has to name it (ADR 0006 §7). */
  private browserOrigin(req: Req): string {
    return `${this.isSecure(req) ? "https" : "http"}://${this.hostOf(req)}`;
  }

  /**
   * Everything under `/apps/<token>/`: the app's files, and under `_peers/` its read-only data
   * API. No session is read or needed here; the token is the capability.
   */
  private serveApp(ctx: Ctx): void | Promise<void> {
    const { req, res, url } = ctx;
    const method = req.method ?? "GET";
    const m = /^\/apps\/([A-Za-z0-9_-]{20,64})\/(.*)$/.exec(url.pathname);
    let session = m ? this.app.appSessions.get(m[1]!, this.app.clock.now()) : undefined;
    if (session && !session.device.startsWith("server:") && !this.isDeviceActive(session.device)) {
      this.app.appSessions.revokeDevice(session.device);
      this.closeDeviceStreams(session.device);
      session = undefined;
    }
    // The frame's origin is opaque, so its module scripts and fetches are CORS requests.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    if (!session) {
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      return this.send(res, 404, { error: "this app link has expired; open the app again" });
    }
    res.setHeader("Content-Security-Policy", appCsp(this.browserOrigin(req), session.token, session.network));
    // `_peers/` is Peers' data API and `_api/` the app's own server, at any depth of the app.
    const raw = m![2]!;
    const segments = raw.split("/");
    const at = segments.findIndex((x) => x === "_peers" || x === "_api");
    if (at >= 0 && segments[at] === "_api") return this.proxyApp(ctx, session, segments.slice(at + 1).join("/"));
    if (method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Max-Age": "600" });
      return void res.end();
    }
    if (method !== "GET" && method !== "HEAD") return this.send(res, 405, { error: "apps read the vault; they change it only through their server" });
    let sub: string;
    try {
      sub = decodeURIComponent(raw);
    } catch {
      return this.send(res, 400, { error: "bad path" });
    }
    let reply: AppReply;
    if (at >= 0) {
      const name = segments.slice(at + 1).map((x) => decodeURIComponent(x)).join("/");
      if (name === "events") return this.appEvents(ctx, session);
      reply = appData(this.app.root, session, name, url.searchParams);
    } else {
      reply = appFile(this.app.root, session, sub);
    }
    const body = typeof reply.body === "string" ? Buffer.from(reply.body) : reply.body;
    res.writeHead(reply.status, { "Content-Type": reply.type, "Content-Length": String(body.length) });
    res.end(method === "HEAD" ? undefined : body);
  }

  /**
   * `_api/…` goes to the app's own server (ADR 0007), once the owner allowed it. Peers answers
   * the CORS preflight itself, sends no cookies or Peers headers on, and keeps its own CSP
   * and CORS headers on the answer.
   */
  private async proxyApp(ctx: Ctx, session: AppSession, rest: string): Promise<void> {
    const { req, res, url } = ctx;
    const method = req.method ?? "GET";
    if (method === "OPTIONS") {
      const asked = String(req.headers["access-control-request-headers"] ?? "").replace(/[^\w, -]/g, "").slice(0, 400);
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
        ...(asked ? { "Access-Control-Allow-Headers": asked } : {}),
        "Access-Control-Max-Age": "600",
      });
      return void res.end();
    }
    if (!session.app.server) return this.send(res, 404, { error: "this app has no server" });
    if (!session.server || !this.app.appServerAllowed(session.app)) return this.send(res, 403, { error: "the owner has not allowed this app's server" });
    let port: number;
    try {
      port = await this.app.appServers.ensure(session.app);
    } catch (err) {
      if (err instanceof ServerUnavailable) return this.send(res, 503, { error: err.message });
      console.error("app server start failed:", err);
      return this.send(res, 503, { error: "could not start the app's server" });
    }
    const body = method === "GET" || method === "HEAD" ? undefined : await this.raw(req, APP_BODY_LIMIT);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP.includes(k) || k === "cookie" || k === "host" || k.startsWith("x-forwarded-") || k === "origin" || k === "referer") continue;
      headers[k] = v;
    }
    headers.host = `127.0.0.1:${port}`;
    headers["x-peers-app"] = encodeURIComponent(session.app.root);
    if (body) headers["content-length"] = String(body.length);
    this.app.appServers.touch(session.app.root);
    await new Promise<void>((done) => {
      const upstream = httpRequest({ host: "127.0.0.1", port, method, path: `/${rest}${url.search}`, headers }, (up) => {
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(up.headers)) {
          if (v === undefined || HOP_BY_HOP.includes(k) || k === "set-cookie" || k.startsWith("access-control-") ||
            k === "content-security-policy" || k === "x-frame-options") continue;
          out[k] = v;
        }
        res.writeHead(up.statusCode ?? 502, out);
        up.pipe(res);
        up.on("end", done);
        up.on("error", () => { res.destroy(); done(); });
      });
      upstream.setTimeout(APP_TIMEOUT_MS, () => upstream.destroy(new Error("the app's server took too long")));
      upstream.on("error", (err) => {
        if (!res.headersSent) this.send(res, 502, { error: `the app's server did not answer: ${err.message}` });
        else res.destroy();
        done();
      });
      // The browser went away before the answer finished.
      res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
      upstream.end(body);
    });
  }

  /** Change events for what an app can read. */
  private appEvents(ctx: Ctx, session: AppSession): void {
    const { req, res } = ctx;
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write(": hello\n\n");
    const deviceId = session.device;
    const checkDevice = !deviceId.startsWith("server:");
    const userId = checkDevice
      ? (this.app.db.prepare("SELECT user_id FROM vault_devices WHERE device_id = ?").get(deviceId) as { user_id?: string | null } | undefined)?.user_id ?? undefined
      : undefined;
    const isAlive = (busSeq?: number): boolean => !checkDevice || this.isDeviceActive(deviceId, busSeq);
    let entry!: SseEntry;
    const unsubscribe = this.app.bus.subscribe((e) => {
      if (!isAlive(e.seq)) {
        this.app.appSessions.revokeDevice(deviceId);
        entry.close();
        return;
      }
      if (e.type !== "file.changed" || !Array.isArray(e.data.paths)) return;
      const paths = (e.data.paths as unknown[]).filter((p): p is string => typeof p === "string" && canRead(session.app, p));
      if (paths.length) res.write(`event: change\ndata: ${JSON.stringify({ paths })}\n\n`);
    });
    const keepalive = setInterval(() => {
      if (!isAlive()) {
        this.app.appSessions.revokeDevice(deviceId);
        entry.close();
        return;
      }
      res.write(": keepalive\n\n");
    }, 25_000);
    entry = {
      deviceId,
      ...(userId ? { userId } : {}),
      close: () => {
        if (!this.sse.delete(entry)) return;
        clearInterval(keepalive);
        unsubscribe();
        if (!res.writableEnded) res.end();
      },
    };
    this.sse.add(entry);
    req.on("close", entry.close);
  }

  // ------------------------------------------------------------------ files

  private serveRaw(ctx: Ctx, input: string): void {
    const rel = checkRead(this.app.root, input);
    const abs = join(this.app.root, rel);
    let st;
    try { st = statSync(abs); } catch { st = undefined; }
    if (!st || !st.isFile()) return this.send(ctx.res, 404, { error: "not found" });
    const size = st.size;
    const allowed = RAW_TYPES[extname(rel).toLowerCase()];
    let head = Buffer.alloc(0);
    if (allowed?.magic && size > 0) {
      const len = Math.min(2048, size);
      const buf = Buffer.alloc(len);
      const fd = openSync(abs, "r");
      try {
        const read = readSync(fd, buf, 0, len, 0);
        head = buf.subarray(0, read);
      } finally {
        closeSync(fd);
      }
    }
    const inline = !!allowed && (!allowed.magic || allowed.magic(head));
    // Whatever a bot or a download put in the vault, it never runs as a page on this origin.
    const headers: Record<string, string> = {
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      "Cache-Control": "private, max-age=0, must-revalidate",
    };
    const isHead = ctx.req.method === "HEAD";
    let status = 200;
    let start = 0;
    let end = size - 1;
    if (inline) {
      headers["Content-Type"] = allowed!.type;
      headers["Accept-Ranges"] = "bytes";
      const rangeHeader = typeof ctx.req.headers.range === "string" ? ctx.req.headers.range.trim() : "";
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (m && (m[1] || m[2])) {
          if (size === 0) {
            ctx.res.writeHead(416, { ...headers, "Content-Range": "bytes */0", "Content-Length": "0" });
            ctx.res.end();
            return;
          }
          if (m[1]) {
            start = Number(m[1]);
            end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
          } else {
            const suffix = Number(m[2]);
            if (!Number.isFinite(suffix) || suffix <= 0) {
              ctx.res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": "0" });
              ctx.res.end();
              return;
            }
            start = Math.max(0, size - suffix);
            end = size - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
            ctx.res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": "0" });
            ctx.res.end();
            return;
          }
          status = 206;
          headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
        }
      }
    } else {
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Disposition"] = `attachment; filename="${rel.split("/").pop()!.replace(/["\\\r\n]/g, "_")}"`;
    }
    const contentLength = size === 0 ? 0 : (end - start + 1);
    headers["Content-Length"] = String(contentLength);
    ctx.res.writeHead(status, headers);
    if (isHead || contentLength === 0) {
      ctx.res.end();
      return;
    }
    const stream = createReadStream(abs, { start, end });
    stream.on("error", () => {
      if (!ctx.res.headersSent) ctx.res.writeHead(500);
      ctx.res.destroy();
    });
    ctx.res.on("close", () => stream.destroy());
    stream.pipe(ctx.res);
  }

  private serveStatic(ctx: Ctx): void {
    const { url, res, req } = ctx;
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return this.send(res, 400, { error: "bad path" });
    }
    // Contract 34. Do not present a Peers sign-in page as connector discovery,
    // OAuth consent or a token endpoint, even on the exchange's private UI.
    if (/^\/(?:mcp|authorize|token|revoke|register|\.well-known\/(?:oauth-authorization-server|oauth-protected-resource|openid-configuration))(?:\/|$)/i.test(pathname)) {
      return this.send(res, 404, { error: "not found" });
    }
    // One-time local pairing link printed at start: exchange it, then drop it from the URL.
    const pair = url.searchParams.get("pair");
    if (pathname === "/" && pair) {
      const redeemed = this.redeem(pair, deviceName(String(req.headers["user-agent"] ?? "")));
      if (redeemed) this.setSession(ctx, redeemed.token);
      res.writeHead(303, { Location: "/" });
      return void res.end();
    }
    let file: string | undefined;
    if (pathname === "/" || pathname === "/index.html") file = appShell();
    else if (/^\/web\/(client\.js|style\.css|crew\/[a-z-]+\.webp)$/.test(pathname)) {
      file = within(BUILT_ROOT, pathname.slice("/web/".length));
    }
    else if (pathname === "/sw.js") file = join(WEB_ROOT, "sw.js");
    else if (pathname === "/manifest.webmanifest") file = join(WEB_ROOT, "manifest.webmanifest");
    else if (sharedModule(pathname)) file = sharedModule(pathname);
    else if (pathname.startsWith("/web/")) file = within(WEB_ROOT, pathname.slice(5));
    else if (pathname.startsWith("/vendor/pdfjs/")) {
      const base = pdfjsRoot();
      file = base ? within(base, pathname.slice("/vendor/pdfjs/".length)) : undefined;
    }
    let fileStat: Stats | undefined;
    if (file) {
      try { fileStat = statSync(file); } catch { fileStat = undefined; }
    }
    if (!file || !fileStat || !fileStat.isFile()) {
      // Unknown app routes load the shell; the client router takes it from there.
      if (!extname(pathname)) {
        file = appShell();
        try { fileStat = statSync(file); } catch { fileStat = undefined; }
      }
      if (!file || !fileStat || !fileStat.isFile()) return this.send(res, 404, { error: "not found" });
    }
    const ext = extname(file);
    const type = STATIC_TYPES[ext];
    if (!type) return this.send(res, 404, { error: "not found" });
    const raw = this.staticEntry(file, ext, fileStat.mtimeMs);
    const compressible = raw.body.length >= 1024
      && (type.startsWith("text/") || type === "image/svg+xml" || type === "application/json" || type === "application/manifest+json");
    const coding = compressible ? acceptedCoding(req.headers["accept-encoding"]) : undefined;
    // Static text only. API data and private vault files never enter this cache.
    const entry = coding ? raw[coding] ??= this.encodeStatic(file, raw.body, coding) : raw;
    // An address that names the bytes it returns never has to be checked again (ADR 0069).
    const immutable = pathname.startsWith("/web/") && url.searchParams.get("v") === raw.etag.slice(1, -1);
    const headers: Record<string, string> = {
      "Content-Type": type,
      "Content-Security-Policy": APP_CSP,
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      ETag: entry.etag,
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(coding ? { "Content-Encoding": coding } : {}),
    };
    if (pathname === "/sw.js") headers["Service-Worker-Allowed"] = "/";
    const inm = req.headers["if-none-match"];
    if (typeof inm === "string" && inm.split(",").some((t) => {
      const clean = t.trim().replace(/^W\//, "");
      return clean === entry.etag || clean === "*";
    })) {
      res.writeHead(304, headers);
      return void res.end();
    }
    headers["Content-Length"] = String(entry.body.length);
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : entry.body);
  }

  private staticEntry(file: string, ext: string, mtime = statSync(file).mtimeMs): StaticEntry {
    const cached = this.staticCache.get(file);
    if (cached && cached.mtime === mtime) return cached;
    const raw = ext === ".ts" ? Buffer.from(this.strip(file), "utf8") : readFileSync(file);
    const entry = { mtime, body: raw, etag: `"${sha(raw).slice(0, 16)}"` };
    this.staticCache.set(file, entry);
    return entry;
  }

  private encodeStatic(file: string, raw: Buffer, coding: Coding): Encoded {
    let body: Buffer | undefined;
    if (coding === "br") {
      // The package step stores its best Brotli copy. Use it only while it still holds these bytes.
      try {
        const built = readFileSync(file + ".br");
        if (brotliDecompressSync(built, { maxOutputLength: raw.length }).equals(raw)) body = built;
      } catch { /* none, or not a copy of this file */ }
    }
    body ??= compress(raw, coding, { br: 5, gzip: 6 });
    return { body, etag: `"${sha(body).slice(0, 16)}"` };
  }

  private strip(file: string): string {
    const source = readFileSync(file, "utf8");
    const strip = (nodeModule as unknown as { stripTypeScriptTypes?: (code: string, opts?: Record<string, unknown>) => string }).stripTypeScriptTypes;
    if (!strip) throw new Error("this Node version cannot strip TypeScript types; use Node 22.13 or later");
    return strip(source, { mode: "strip" });
  }

  // ------------------------------------------------------------------ helpers

  private async raw(req: Req, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) throw new HttpError(413, "request body is too large");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  }

  private async json(req: Req, limit = JSON_LIMIT): Promise<Record<string, any>> {
    const type = String(req.headers["content-type"] ?? "");
    if (!type.startsWith("application/json")) throw new HttpError(415, "send JSON");
    const data = await this.raw(req, limit);
    try {
      const parsed = JSON.parse(data.toString("utf8") || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      return parsed;
    } catch {
      throw new HttpError(400, "invalid JSON");
    }
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return void res.end();
    let data: Buffer = Buffer.from(JSON.stringify(body) ?? "", "utf8");
    const headers: Record<string, string> = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    if (data.length >= COMPRESS_JSON_FROM) {
      headers.Vary = "Accept-Encoding";
      const coding = acceptedCoding(res.req.headers["accept-encoding"]);
      if (coding) {
        data = compress(data, coding, data.length > LARGE_JSON ? { br: 1, gzip: 1 } : { br: 4, gzip: 4 });
        headers["Content-Encoding"] = coding;
      }
    }
    headers["Content-Length"] = String(data.length);
    res.writeHead(status, headers);
    res.end(data);
  }

  private fail(res: ServerResponse, err: unknown): void {
    const status = statusFor(err);
    if (status === 500) console.error("vault server error:", err);
    this.send(res, status, { error: status === 500 ? "internal error" : (err as Error).message });
  }
}

/** Mint a pairing code into a vault database (also used by `peers pair`). */
export function mintPairingCode(db: import("node:sqlite").DatabaseSync, now: Date, userId?: string): string {
  const targetUserId = userId ?? primaryOwnerId(db);
  const hasUsers = Number((db.prepare("SELECT COUNT(*) AS n FROM vault_users").get() as { n: number }).n) > 0;
  if (userId !== undefined || hasUsers) {
    const user = getUser(db, targetUserId);
    if (!user) throw new Error(`no user ${targetUserId}`);
    if (user.disabled_at) throw new Error(`user ${user.name} is disabled`);
  }
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += alphabet[randomInt(alphabet.length)];
  const expires = new Date(now.getTime() + PAIR_MINUTES * 60_000);
  db.prepare("INSERT INTO vault_pairing (code_hash, user_id, expires_at) VALUES (?, ?, ?)").run(sha(code), targetUserId, expires.toISOString());
  return code;
}

/** The page versions the owner reviewed. Deleting and changing dates always need them (contract 19). */
function taskVersions(body: { expect_hashes?: unknown }, action: TaskActionKind | "dates") {
  const raw = body.expect_hashes;
  if (raw === undefined && action !== "dates" && action !== "delete") return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length || Object.keys(raw).length > 200
    || Object.entries(raw).some(([path, hash]) => !path || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) {
    throw new BadRequest(action === "delete"
      ? "Review the current file versions before deleting."
      : "Review the current file versions before changing tasks.");
  }
  return { expect_hashes: raw as Record<string, string> };
}

function parseTaskAction(raw: unknown): TaskActionKind {
  if (raw === "done" || raw === "delete" || raw === "postpone" || raw === "state") return raw;
  throw new BadRequest("action must be done, delete, postpone, or state");
}

function within(base: string, rel: string): string | undefined {
  const target = normalize(join(base, rel));
  return target.startsWith(base.endsWith(sep) ? base : base + sep) ? target : undefined;
}

function pdfjsRoot(): string | undefined {
  for (const candidate of [
    join(PACKAGE_ROOT, "node_modules", "pdfjs-dist"),
    join(PACKAGE_ROOT, "..", "pdfjs-dist"),
  ]) {
    if (existsSync(join(candidate, "build"))) return candidate;
  }
  return undefined;
}

function deviceName(ua: string): string {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Macintosh/.test(ua)) return "Mac browser";
  return "Browser";
}
