/**
 * Standard Web Push notifications (ADR 0020): RFC 8030 (HTTP push), RFC 8291 + RFC 8188
 * (`aes128gcm` message encryption), and RFC 8292 (VAPID ES256 authentication), implemented
 * solely with `node:crypto` and `node:http`/`node:https` with no external dependencies.
 *
 * Security invariants:
 * - Private VAPID keys, subscription keys (`p256dh`, `auth`), and endpoints are never logged
 *   or included in API responses or error messages.
 * - Outbound requests only go to `PUSH_SERVICE_HOSTS` over HTTPS (tests may inject a custom
 *   list into the sender directly; HTTP routes always enforce `PUSH_SERVICE_HOSTS`).
 * - Outbound requests have a 10 s timeout, follow no redirects, and send no cookies.
 */
import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { OpenAsk, ThreadView } from "./conversations.ts";
import type { MorningBrief } from "./morning-brief.ts";
import { isValidTimeHHMM, partsIn, zonedTime } from "./schedules.ts";

export { isValidTimeHHMM } from "./schedules.ts";

/** Known browser push services allowed for outbound requests (ADR 0020). */
export const PUSH_SERVICE_HOSTS: readonly string[] = [
  "web.push.apple.com",
  ".push.apple.com",
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  ".notify.windows.com",
];

export const PUSH_REQUEST_TIMEOUT_MS = 10_000;
export const PUSH_MAX_FAILURES = 5;
export const PUSH_TOLD_RETENTION_DAYS = 30;
export const PUSH_RETRY_MAX_AGE_MS = 24 * 3600_000;
export const PUSH_BURST_MS = 2_000;
export const PUSH_MAX_VAPID_EXP_SECONDS = 12 * 3600;
export const PUSH_DEFAULT_TTL_SECONDS = 24 * 3600;
export const PUSH_MAX_TEXT = 140;
/** RFC 8291 §4 minimum guaranteed encrypted body is 4096 bytes (86 header + 16 tag + 1 delimiter). */
export const PUSH_MAX_PLAINTEXT_BYTES = 4096 - 86 - 16 - 1;

const AES128GCM_RECORD_SIZE = 4096;
const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\x00", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\x00", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\x00", "ascii");
const NEEDS_KEYS = [
  "asks",
  "replies",
  "waiting",
  "failures",
  "notes",
  "review",
  "outside_scope",
  "lost",
  "spaces",
  "invalid",
] as const;

export type VapidKeys = {
  /** Uncompressed 65-byte P-256 public key (0x04 || X || Y), base64url. */
  publicKey: string;
  /** Raw 32-byte P-256 private scalar, base64url. */
  privateKey: string;
};

export type PushSubscriptionKeys = {
  /** Subscriber P-256 public key (65 bytes uncompressed), base64url. */
  p256dh: string;
  /** Subscriber 16-byte authentication secret, base64url. */
  auth: string;
};

export type PushSubscriptionInput = {
  endpoint: string;
  keys: PushSubscriptionKeys;
};

export type PushQuietHours = {
  from: string;
  to: string;
  tz: string;
};

export type PushPrefs = {
  asks: boolean;
  waiting: boolean;
  replies: boolean;
  failures: boolean;
  brief: boolean;
  quiet: PushQuietHours | null;
};

export type PushPrefsPatch = {
  asks?: boolean;
  waiting?: boolean;
  replies?: boolean;
  failures?: boolean;
  brief?: boolean;
  quiet?: PushQuietHours | null;
};

export type PushStatus = {
  available: boolean;
  reason?: "no_https_origin";
  public_key?: string;
  subscribed: boolean;
  last_error?: string;
  prefs: PushPrefs;
};

export type PushKind = "ask" | "waiting" | "reply" | "failure" | "summary" | "test" | "brief";

export type PushPayload = {
  v: 1;
  kind: PushKind;
  title: string;
  body: string;
  url: string;
  tag: string;
  badge: number;
};

export type PushSendResult = {
  ok: boolean;
  status?: number;
  gone?: boolean;
  /** True when the push service refused this subscription (HTTP 400, 401, 403). */
  refused?: boolean;
  /** True when the failure can pass (network error, timeout, HTTP 408, 429, 5xx). */
  transient?: boolean;
  error?: string;
};

export class PushValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "PushValidationError";
  }
}

export class PushUnavailableError extends Error {
  readonly status = 503;
  readonly reason = "no_https_origin" as const;
  constructor(message = "push notifications require an HTTPS origin") {
    super(message);
    this.name = "PushUnavailableError";
  }
}

// ------------------------------------------------------------------ validation helpers

function pad32(buf: Buffer): Buffer {
  if (buf.length === 32) return buf;
  if (buf.length > 32) throw new PushValidationError("invalid key coordinate length");
  const out = Buffer.alloc(32);
  buf.copy(out, 32 - buf.length);
  return out;
}

/** Decode a base64url (or standard base64) string strictly without accepting whitespace or garbage. */
export function decodeBase64UrlStrict(raw: unknown): Buffer {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    throw new PushValidationError("invalid push subscription key");
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) {
    throw new PushValidationError("invalid push subscription key");
  }
  const normalized = raw.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (normalized.length === 0 || normalized.length % 4 === 1) {
    throw new PushValidationError("invalid push subscription key");
  }
  const buf = Buffer.from(normalized, "base64url");
  if (buf.toString("base64url") !== normalized) {
    throw new PushValidationError("invalid push subscription key");
  }
  return buf;
}

/** Confirm a 65-byte uncompressed point lies on P-256 and construct a KeyObject for it. */
function p256PublicKeyObject(raw: Buffer): KeyObject {
  if (raw.length !== 65 || raw[0] !== 0x04) {
    throw new PushValidationError("invalid push subscription key");
  }
  try {
    return createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: raw.subarray(1, 33).toString("base64url"),
        y: raw.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
  } catch {
    throw new PushValidationError("invalid push subscription key");
  }
}

function p256PrivateKeyObject(keys: VapidKeys): KeyObject {
  const pub = decodeBase64UrlStrict(keys.publicKey);
  const priv = decodeBase64UrlStrict(keys.privateKey);
  if (pub.length !== 65 || pub[0] !== 0x04 || priv.length !== 32) {
    throw new Error("invalid VAPID key pair");
  }
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33, 65).toString("base64url"),
      d: priv.toString("base64url"),
    },
    format: "jwk",
  });
}

/** Validate `{ p256dh, auth }` and return canonical base64url strings. Never echoes keys on failure. */
export function validateSubscriptionKeys(raw: unknown): PushSubscriptionKeys {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PushValidationError("invalid push subscription keys");
  }
  const rec = raw as Record<string, unknown>;
  const p256dhBuf = decodeBase64UrlStrict(rec.p256dh);
  p256PublicKeyObject(p256dhBuf);
  const authBuf = decodeBase64UrlStrict(rec.auth);
  if (authBuf.length !== 16) {
    throw new PushValidationError("invalid push subscription keys");
  }
  return {
    p256dh: p256dhBuf.toString("base64url"),
    auth: authBuf.toString("base64url"),
  };
}

/** Return the normalized `https://host[:port]` origin when configured as HTTPS, else undefined. */
export function httpsOriginOf(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "https:" && u.hostname && !u.username && !u.password) {
      return u.origin;
    }
  } catch {
    // invalid origin
  }
  return undefined;
}

const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Validate a push subscription endpoint against `allowedHosts` (defaults to `PUSH_SERVICE_HOSTS`).
 *
 * Production entries are exact hostnames (`fcm.googleapis.com`) or leading-dot suffixes
 * (`.push.apple.com`, `.notify.windows.com`) and require HTTPS, default port, no credentials,
 * and a DNS hostname (never an IP address). Test-only callers may include explicit `http://host`
 * or `http://host:port` entries in a custom list passed directly to the sender.
 */
export function validatePushEndpoint(raw: unknown, allowedHosts: readonly string[] = PUSH_SERVICE_HOSTS): URL {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    throw new PushValidationError("unsupported push service endpoint");
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new PushValidationError("unsupported push service endpoint");
  }
  if (u.username || u.password || u.hash) {
    throw new PushValidationError("unsupported push service endpoint");
  }
  const rawHost = u.hostname.toLowerCase();
  const bareHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;

  for (const rule of allowedHosts) {
    if (rule.startsWith("http://")) {
      let allowedUrl: URL;
      try {
        allowedUrl = new URL(rule);
      } catch {
        continue;
      }
      const ruleHost = allowedUrl.hostname.toLowerCase();
      if (u.protocol === "http:" && rawHost === ruleHost && (!allowedUrl.port || u.port === allowedUrl.port)) {
        return u;
      }
      continue;
    }
    if (u.protocol !== "https:" || u.port !== "") continue;
    if (isIP(bareHost) !== 0) continue;
    if (!DNS_HOST_RE.test(bareHost)) continue;
    const target = rule.toLowerCase();
    if (target.startsWith(".")) {
      if (bareHost.endsWith(target) && bareHost.length > target.length) return u;
    } else if (bareHost === target) {
      return u;
    }
  }
  throw new PushValidationError("unsupported push service endpoint");
}

// ------------------------------------------------------------------ VAPID (RFC 8292)

/** Generate a P-256 VAPID key pair using `node:crypto`. */
export function generateVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" }) as { x?: string; y?: string; d?: string };
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error("failed to export generated VAPID key pair");
  const x = pad32(Buffer.from(jwk.x, "base64url"));
  const y = pad32(Buffer.from(jwk.y, "base64url"));
  const d = pad32(Buffer.from(jwk.d, "base64url"));
  const pub = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: pub.toString("base64url"),
    privateKey: d.toString("base64url"),
  };
}

/** Create an ES256-signed VAPID JWT (RFC 8292). `exp` is clamped to at most 12 hours ahead. */
export function createVapidToken(args: {
  audience: string;
  subject: string;
  keys: VapidKeys;
  now?: Date;
  ttlSeconds?: number;
}): string {
  const nowSec = Math.floor((args.now ?? new Date()).getTime() / 1000);
  const ttl = Math.max(60, Math.min(Math.floor(args.ttlSeconds ?? PUSH_MAX_VAPID_EXP_SECONDS), PUSH_MAX_VAPID_EXP_SECONDS));
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8").toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    aud: args.audience,
    exp: nowSec + ttl,
    sub: args.subject,
  }), "utf8").toString("base64url");
  const signingInput = `${header}.${claims}`;
  const key = p256PrivateKeyObject(args.keys);
  const sig = sign("sha256", Buffer.from(signingInput, "ascii"), { key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${sig.toString("base64url")}`;
}

/** Build the RFC 8292 `Authorization: vapid t=..., k=...` header value. */
export function vapidAuthorizationHeader(args: {
  endpoint: string | URL;
  subject: string;
  keys: VapidKeys;
  now?: Date;
  ttlSeconds?: number;
}): string {
  const u = typeof args.endpoint === "string" ? new URL(args.endpoint) : args.endpoint;
  const token = createVapidToken({
    audience: u.origin,
    subject: args.subject,
    keys: args.keys,
    ...(args.now ? { now: args.now } : {}),
    ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
  });
  return `vapid t=${token}, k=${args.keys.publicKey}`;
}

// ------------------------------------------------------------------ RFC 8291 encryption (aes128gcm)

/**
 * Encrypt a Web Push payload using RFC 8291 + RFC 8188 (`aes128gcm` content coding).
 * Optional `salt`, `ephemeralPrivateKey`, and `padBytes` support deterministic test vectors.
 */
export function encryptPushPayload(args: {
  plaintext: Buffer | Uint8Array | string;
  subscriberPublicKey: Buffer | string;
  authSecret: Buffer | string;
  salt?: Buffer;
  ephemeralPrivateKey?: Buffer;
  padBytes?: number;
}): Buffer {
  const uaPublic = typeof args.subscriberPublicKey === "string"
    ? decodeBase64UrlStrict(args.subscriberPublicKey)
    : Buffer.from(args.subscriberPublicKey);
  p256PublicKeyObject(uaPublic);

  const authSecret = typeof args.authSecret === "string"
    ? decodeBase64UrlStrict(args.authSecret)
    : Buffer.from(args.authSecret);
  if (authSecret.length !== 16) {
    throw new PushValidationError("invalid push subscription key");
  }

  const plaintext = typeof args.plaintext === "string"
    ? Buffer.from(args.plaintext, "utf8")
    : Buffer.from(args.plaintext);
  const padBytes = args.padBytes ?? 0;
  if (!Number.isInteger(padBytes) || padBytes < 0) {
    throw new Error("padBytes must be a non-negative integer");
  }
  if (plaintext.length + padBytes > PUSH_MAX_PLAINTEXT_BYTES) {
    throw new Error("push payload exceeds maximum encrypted record size");
  }

  const salt = args.salt ? Buffer.from(args.salt) : randomBytes(16);
  if (salt.length !== 16) {
    throw new Error("salt must be 16 bytes");
  }

  const ecdh = createECDH("prime256v1");
  if (args.ephemeralPrivateKey) {
    if (args.ephemeralPrivateKey.length !== 32) {
      throw new Error("ephemeralPrivateKey must be 32 bytes");
    }
    ecdh.setPrivateKey(args.ephemeralPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey();
  if (asPublic.length !== 65 || asPublic[0] !== 0x04) {
    throw new Error("unexpected ephemeral public key format");
  }

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));

  // RFC 8291 §3.4 / RFC 8188: CEK (16 bytes) and NONCE (12 bytes)
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  // RFC 8188 §2: plaintext || 0x02 (final record delimiter) || 0x00 * padBytes
  const record = Buffer.concat([plaintext, Buffer.from([0x02]), Buffer.alloc(padBytes, 0)]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 §2.1 header: salt (16) || rs (4 BE) || idlen (1) || keyid (65)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(AES128GCM_RECORD_SIZE, 16);
  header[20] = asPublic.length;
  asPublic.copy(header, 21);

  return Buffer.concat([header, ciphertext, authTag]);
}

// ------------------------------------------------------------------ HTTP sender (RFC 8030)

/** Map a network/TLS error to a safe failure kind that never leaks the endpoint URL or host. */
function safeNetworkError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "";
  if (code === "ETIMEDOUT" || code === "ABORT_ERR") return "Push service timed out.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "Could not resolve the push service.";
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE") return "Could not connect to the push service.";
  if (code.startsWith("ERR_TLS_") || code.startsWith("DEPTH_ZERO_") || code.startsWith("UNABLE_TO_VERIFY")) {
    return "TLS handshake with the push service failed.";
  }
  return "Could not reach the push service.";
}

/**
 * Send one encrypted Web Push request (RFC 8030).
 * Never follows redirects, never sends cookies, enforces `allowedHosts`, and caps duration at 10 s.
 */
export async function sendWebPush(args: {
  subscription: PushSubscriptionInput;
  payload: PushPayload | string | Buffer;
  vapid: VapidKeys;
  subject: string;
  now?: Date;
  ttlSeconds?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
  allowedHosts?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PushSendResult> {
  if (args.signal?.aborted) {
    return { ok: false, gone: false, refused: false, transient: true, error: "Push delivery cancelled." };
  }
  const endpointUrl = validatePushEndpoint(args.subscription.endpoint, args.allowedHosts ?? PUSH_SERVICE_HOSTS);
  const keys = validateSubscriptionKeys(args.subscription.keys);
  const plaintext = typeof args.payload === "string" || Buffer.isBuffer(args.payload)
    ? args.payload
    : JSON.stringify(args.payload);
  const body = encryptPushPayload({
    plaintext,
    subscriberPublicKey: keys.p256dh,
    authSecret: keys.auth,
  });
  const authHeader = vapidAuthorizationHeader({
    endpoint: endpointUrl,
    subject: args.subject,
    keys: args.vapid,
    ...(args.now ? { now: args.now } : {}),
  });
  const ttl = Math.max(0, Math.floor(args.ttlSeconds ?? PUSH_DEFAULT_TTL_SECONDS));
  const timeoutMs = args.timeoutMs ?? PUSH_REQUEST_TIMEOUT_MS;

  const headers: Record<string, string> = {
    TTL: String(ttl),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    "Content-Length": String(body.length),
    Authorization: authHeader,
    Connection: "close",
    ...(args.urgency ? { Urgency: args.urgency } : {}),
  };

  return new Promise<PushSendResult>((resolve) => {
    let settled = false;
    let activeRes: IncomingMessage | undefined;
    const finish = (res: PushSendResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      args.signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const abortRequest = (): void => {
      activeRes?.destroy();
      req.socket?.destroy();
      req.destroy();
    };

    const onAbort = (): void => {
      abortRequest();
      finish({ ok: false, gone: false, refused: false, transient: true, error: "Push delivery cancelled." });
    };

    const reqFn = endpointUrl.protocol === "https:" ? httpsRequest : httpRequest;
    const req = reqFn(
      {
        protocol: endpointUrl.protocol,
        hostname: endpointUrl.hostname,
        port: endpointUrl.port ? Number(endpointUrl.port) : undefined,
        path: `${endpointUrl.pathname}${endpointUrl.search}`,
        method: "POST",
        headers,
        agent: false,
      },
      (res) => {
        activeRes = res;
        if (settled || args.signal?.aborted) {
          res.destroy();
          return;
        }
        const status = res.statusCode ?? 0;
        let drained = 0;
        res.on("data", (chunk: Buffer) => {
          drained += chunk.length;
          if (drained > 8192) res.destroy();
        });
        res.on("end", () => {
          if (status >= 200 && status < 300) {
            finish({ ok: true, status });
          } else if (status === 404 || status === 410) {
            finish({ ok: false, status, gone: true, refused: false, transient: false, error: "Subscription expired." });
          } else if (status === 400 || status === 401 || status === 403) {
            finish({
              ok: false,
              status,
              gone: false,
              refused: true,
              transient: false,
              error: status === 400
                ? "The push service refused this subscription."
                : "The push service rejected credentials for this subscription.",
            });
          } else if (status === 408 || status === 429) {
            finish({
              ok: false,
              status,
              gone: false,
              refused: false,
              transient: true,
              error: status === 429
                ? "The push service rate-limited the request."
                : "Push service timed out.",
            });
          } else if (status >= 300 && status < 400) {
            finish({ ok: false, status, gone: false, refused: false, transient: false, error: "The push service redirected the request." });
          } else if (status >= 400 && status < 500) {
            finish({ ok: false, status, gone: false, refused: false, transient: false, error: `The push service refused the message (HTTP ${status}).` });
          } else {
            finish({
              ok: false,
              status,
              gone: false,
              refused: false,
              transient: true,
              error: status ? `The push service returned an error (HTTP ${status}).` : "Could not reach the push service.",
            });
          }
        });
        res.on("error", (err) => {
          finish({ ok: false, gone: false, refused: false, transient: true, error: safeNetworkError(err) });
        });
      },
    );

    req.on("socket", (socket) => {
      if (settled || args.signal?.aborted) socket.destroy();
    });

    const hardTimer = setTimeout(() => {
      abortRequest();
      finish({ ok: false, gone: false, refused: false, transient: true, error: "Push service timed out." });
    }, timeoutMs);
    hardTimer.unref();

    req.setTimeout(timeoutMs, () => {
      abortRequest();
      finish({ ok: false, gone: false, refused: false, transient: true, error: "Push service timed out." });
    });

    req.on("error", (err) => {
      finish({ ok: false, gone: false, refused: false, transient: true, error: safeNetworkError(err) });
    });

    if (args.signal) {
      if (args.signal.aborted) {
        onAbort();
        return;
      }
      args.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.end(body);
  });
}

// ------------------------------------------------------------------ preferences & quiet hours

const IANA_TZ_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

export function isValidIanaTimeZone(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw || raw.length > 80 || !IANA_TZ_RE.test(raw)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
    return true;
  } catch {
    return false;
  }
}

function parseMinutes(hhmm: string): [number, number] {
  return [Number(hhmm.slice(0, 2)), Number(hhmm.slice(3))];
}

export function validatePushPrefsPatch(raw: unknown): PushPrefsPatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PushValidationError("invalid notification preferences");
  }
  const b = raw as Record<string, unknown>;
  const patch: PushPrefsPatch = {};
  for (const key of ["asks", "waiting", "replies", "failures", "brief"] as const) {
    if (key in b && b[key] !== undefined) {
      if (typeof b[key] !== "boolean") {
        throw new PushValidationError(`${key} must be a boolean`);
      }
      patch[key] = b[key];
    }
  }
  if ("quiet" in b && b.quiet !== undefined) {
    if (b.quiet === null) {
      patch.quiet = null;
    } else if (typeof b.quiet === "object" && !Array.isArray(b.quiet)) {
      const q = b.quiet as Record<string, unknown>;
      if (!isValidTimeHHMM(q.from) || !isValidTimeHHMM(q.to)) {
        throw new PushValidationError("quiet hours times must be HH:MM (00:00 to 23:59)");
      }
      if (q.from === q.to) {
        throw new PushValidationError("quiet hours start and end must be different");
      }
      if (!isValidIanaTimeZone(q.tz)) {
        throw new PushValidationError("quiet hours time zone must be a valid IANA time zone");
      }
      patch.quiet = { from: q.from, to: q.to, tz: q.tz };
    } else {
      throw new PushValidationError("quiet must be { from, to, tz } or null");
    }
  }
  return patch;
}

/** Whether `now` falls inside `[quiet.from, quiet.to)` in `quiet.tz` (handles crossing midnight). */
export function isInQuietHours(quiet: PushQuietHours | null, now: Date): boolean {
  if (!quiet || !isValidTimeHHMM(quiet.from) || !isValidTimeHHMM(quiet.to) || !isValidIanaTimeZone(quiet.tz)) {
    return false;
  }
  const [fromH, fromM] = parseMinutes(quiet.from);
  const [toH, toM] = parseMinutes(quiet.to);
  const fromMin = fromH * 60 + fromM;
  const toMin = toH * 60 + toM;
  if (fromMin === toMin) return false;
  const p = partsIn(quiet.tz, now);
  const nowMin = p.hh * 60 + p.mm;
  if (fromMin < toMin) {
    return nowMin >= fromMin && nowMin < toMin;
  }
  return nowMin >= fromMin || nowMin < toMin;
}

/**
 * When `now` is inside quiet hours, return the unique key and exact UTC timestamp when this
 * quiet window ends (e.g. `2026-11-07@07:00@America/Los_Angeles`).
 */
export function quietWindowEnd(quiet: PushQuietHours | null, now: Date): { key: string; endMs: number } | null {
  if (!quiet || !isInQuietHours(quiet, now)) return null;
  const [fromH, fromM] = parseMinutes(quiet.from);
  const [toH, toM] = parseMinutes(quiet.to);
  const fromMin = fromH * 60 + fromM;
  const toMin = toH * 60 + toM;
  const p = partsIn(quiet.tz, now);
  const nowMin = p.hh * 60 + p.mm;
  const addDays = fromMin > toMin && nowMin >= fromMin ? 1 : 0;
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + addDays));
  const y = day.getUTCFullYear();
  const m = day.getUTCMonth() + 1;
  const d = day.getUTCDate();
  const endDate = zonedTime(quiet.tz, y, m, d, toH, toM);
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  return {
    key: `${y}-${pad2(m)}-${pad2(d)}@${quiet.to}@${quiet.tz}`,
    endMs: endDate.getTime(),
  };
}

export function truncateText(text: string, max = PUSH_MAX_TEXT): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** Total items in `today.needs_you`, matching Home's count (`web/lib/agents.ts`). */
export function countNeeds(today: unknown): number {
  const n = (today as { needs_you?: Record<string, unknown> } | null | undefined)?.needs_you;
  if (!n || typeof n !== "object") return 0;
  let total = 0;
  for (const k of NEEDS_KEYS) {
    const list = n[k];
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

// ------------------------------------------------------------------ PushManager

type SubRow = {
  device_id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  failures: number;
};

type PrefRow = {
  user_id: string;
  asks: number;
  waiting: number;
  replies: number;
  failures: number;
  brief: number;
  quiet_from: string | null;
  quiet_to: string | null;
  tz: string | null;
};

type CandidateItem = {
  kind: "ask" | "waiting" | "reply" | "failure";
  prefKey: "asks" | "waiting" | "replies" | "failures";
  key: string;
  threadId: string;
  title: string;
  body: string;
  url: string;
  urgency: "high" | "normal";
};

function chatUrl(botId: string, threadId: string): string {
  return `/#/chat/${encodeURIComponent(botId)}/${encodeURIComponent(threadId)}`;
}

type ThreadPushState = {
  waiting: boolean;
  waitingSeq: number;
  failed: boolean;
  failedAt?: string;
};

type ObservedThread = {
  id: string;
  state: ThreadView["state"];
  archived?: boolean;
  last_run_at?: string;
};

/**
 * Compute all four push candidate lists directly from every non-archived conversation and open ask
 * of a user, without depending on Home's display limits (e.g. `today().needs_you.replies` top-10).
 * Waiting keys advance only when a thread enters `waiting`, and failure keys depend on the failed
 * run (`last_run_at`) and error — never on `updated_at` or a transition counter.
 */
function buildCandidates(args: {
  threads: readonly ThreadView[];
  openAsks: readonly OpenAsk[];
  botName: (botId: string) => string;
  observeThread: (t: ObservedThread) => ThreadPushState | undefined;
  nowMs: number;
}): CandidateItem[] {
  const states = new Map<string, ThreadPushState>();
  for (const t of args.threads) {
    const st = args.observeThread(t);
    if (st) states.set(t.id, st);
  }
  const activeThreads = args.threads.filter((t) => !t.archived);
  const asked = new Set(args.openAsks.map((a) => a.thread_id));
  const day = 24 * 3600_000;
  const out: CandidateItem[] = [];

  for (const a of args.openAsks) {
    if (!a.thread_id) continue;
    const bot = args.botName(a.bot_id);
    const idPart = a.message_id || a.at || "";
    out.push({
      kind: "ask",
      prefKey: "asks",
      key: `ask:${a.thread_id}:${idPart}`,
      threadId: a.thread_id,
      title: truncateText(`${bot} asks`),
      body: truncateText(a.question || "Open Peers to answer"),
      url: chatUrl(a.bot_id, a.thread_id),
      urgency: "high",
    });
  }

  for (const t of activeThreads) {
    if (t.state !== "waiting") continue;
    const bot = args.botName(t.bot_id);
    const seq = states.get(t.id)?.waitingSeq ?? 1;
    out.push({
      kind: "waiting",
      prefKey: "waiting",
      key: `waiting:${t.id}:${seq}`,
      threadId: t.id,
      title: truncateText(`${bot} needs your OK`),
      body: truncateText("Open Peers to see what it asks"),
      url: chatUrl(t.bot_id, t.id),
      urgency: "high",
    });
  }

  for (const t of activeThreads) {
    if (t.state !== "failed") continue;
    const st = states.get(t.id);
    const failedAtRaw = t.last_run_at ?? st?.failedAt ?? t.created_at;
    const failedAtMs = Date.parse(failedAtRaw);
    if (!Number.isFinite(failedAtMs) || args.nowMs - failedAtMs >= day) continue;
    const bot = args.botName(t.bot_id);
    const runPart = t.last_run_at ?? "";
    const errHash = createHash("sha256").update(t.error ?? "").digest("hex").slice(0, 16);
    out.push({
      kind: "failure",
      prefKey: "failures",
      key: `failure:${t.id}:${runPart}:${errHash}`,
      threadId: t.id,
      title: truncateText(`${bot}: a run failed`),
      body: truncateText(t.title || "Conversation"),
      url: chatUrl(t.bot_id, t.id),
      urgency: "normal",
    });
  }

  const replies = activeThreads
    .filter((t) => t.unread && t.origin !== "trigger" && t.state !== "failed" && !asked.has(t.id))
    .sort((a, b) => (b.last_run_at ?? "").localeCompare(a.last_run_at ?? ""));
  for (const t of replies) {
    const bot = args.botName(t.bot_id);
    const idPart = t.last_run_at ?? "";
    out.push({
      kind: "reply",
      prefKey: "replies",
      key: `reply:${t.id}:${idPart}`,
      threadId: t.id,
      title: truncateText(`${bot} replied`),
      body: truncateText(t.title || "Conversation"),
      url: chatUrl(t.bot_id, t.id),
      urgency: "normal",
    });
  }

  return out;
}

/** Count thread-derived items in `today.needs_you` from the already-built thread and ask lists. */
function countThreadNeeds(threads: readonly ThreadView[], openAsks: readonly OpenAsk[], nowMs: number): number {
  const active = threads.filter((t) => !t.archived);
  const asked = new Set(openAsks.map((a) => a.thread_id));
  const day = 24 * 3600_000;
  let replies = 0;
  let waiting = 0;
  let failures = 0;
  for (const t of active) {
    if (t.state === "waiting") waiting++;
    if (t.state === "failed" && nowMs - Date.parse(t.updated_at) < day) failures++;
    if (t.unread && t.origin !== "trigger" && t.state !== "failed" && !asked.has(t.id)) replies++;
  }
  return openAsks.length + Math.min(10, replies) + waiting + failures;
}

export type PushManagerOptions = {
  db: DatabaseSync;
  now: () => Date;
  origin: () => string | undefined;
  today?: (userId: string) => Record<string, unknown>;
  otherNeedsCount?: (userId: string) => number;
  threads: (userId: string) => ThreadView[];
  openAsks: (threads?: readonly ThreadView[]) => OpenAsk[];
  brief?: (userId: string) => (MorningBrief & { isToday: boolean }) | undefined;
  botName: (botId: string) => string;
  /** Test-only allowlist override for outbound delivery (routes always use PUSH_SERVICE_HOSTS). */
  allowedHosts?: readonly string[];
  burstMs?: number;
  requestTimeoutMs?: number;
};

export class PushManager {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly originFn: () => string | undefined;
  private readonly todayFn?: (userId: string) => Record<string, unknown>;
  private readonly otherNeedsCountFn?: (userId: string) => number;
  private readonly threadsFn: (userId: string) => ThreadView[];
  private readonly openAsksFn: (threads?: readonly ThreadView[]) => OpenAsk[];
  private readonly briefFn?: PushManagerOptions["brief"];
  private readonly botNameFn: (botId: string) => string;
  private readonly allowedHosts: readonly string[];
  private readonly burstMs: number;
  private readonly requestTimeoutMs: number;
  private originOverride?: string | (() => string | undefined);
  private burstTimer?: NodeJS.Timeout;
  private inFlight: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;
  private lastCleanupMs = 0;
  private lastRetryEvalMs = 0;
  private readonly threadStates = new Map<string, ThreadPushState>();
  private threadStateMisses?: Set<string>;
  private readonly retryFirstFailed = new Map<string, Map<string, number>>();
  private readonly activeRequests = new Set<AbortController>();
  private readonly activeDeliveries = new Set<Promise<unknown>>();

  constructor(opts: PushManagerOptions) {
    this.db = opts.db;
    this.now = opts.now;
    this.originFn = opts.origin;
    if (opts.today) this.todayFn = opts.today;
    if (opts.otherNeedsCount) this.otherNeedsCountFn = opts.otherNeedsCount;
    this.threadsFn = opts.threads;
    this.openAsksFn = opts.openAsks;
    this.briefFn = opts.brief;
    this.botNameFn = opts.botName;
    this.allowedHosts = opts.allowedHosts ?? PUSH_SERVICE_HOSTS;
    this.burstMs = opts.burstMs ?? PUSH_BURST_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? PUSH_REQUEST_TIMEOUT_MS;
  }

  /** Set a dynamic resolver (or static fallback) for the server's public origin. */
  setOrigin(origin: string | (() => string | undefined) | undefined): void {
    this.originOverride = origin;
  }

  /** Check whether push is available (requires a configured HTTPS public origin). */
  availability(): { available: true; origin: string } | { available: false; reason: "no_https_origin" } {
    const raw = typeof this.originOverride === "function"
      ? this.originOverride()
      : (this.originFn() ?? this.originOverride);
    const origin = httpsOriginOf(raw);
    if (!origin) return { available: false, reason: "no_https_origin" };
    return { available: true, origin };
  }

  /** Return the vault's VAPID key pair, generating and persisting it on first use. */
  getOrCreateVapidKeys(): VapidKeys {
    if (this.stopped) throw new Error("push manager is stopped");
    const read = (): VapidKeys | undefined => {
      const pub = this.db.prepare("SELECT value FROM vault_meta WHERE key = 'push_vapid_public'").get() as { value?: string } | undefined;
      const priv = this.db.prepare("SELECT value FROM vault_meta WHERE key = 'push_vapid_private'").get() as { value?: string } | undefined;
      if (pub?.value && priv?.value) return { publicKey: pub.value, privateKey: priv.value };
      return undefined;
    };
    const existing = read();
    if (existing) return existing;
    const fresh = generateVapidKeys();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const again = read();
      if (again) {
        this.db.exec("COMMIT");
        return again;
      }
      this.db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('push_vapid_public', ?)").run(fresh.publicKey);
      this.db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('push_vapid_private', ?)").run(fresh.privateKey);
      this.db.exec("COMMIT");
      return fresh;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  getPrefs(userId: string): PushPrefs {
    if (this.stopped) {
      return { asks: true, waiting: true, replies: true, failures: true, brief: true, quiet: null };
    }
    const row = this.db.prepare(
      "SELECT user_id, asks, waiting, replies, failures, brief, quiet_from, quiet_to, tz FROM vault_push_prefs WHERE user_id = ?",
    ).get(userId) as PrefRow | undefined;
    if (!row) {
      return { asks: true, waiting: true, replies: true, failures: true, brief: true, quiet: null };
    }
    const quiet = row.quiet_from && row.quiet_to && row.tz && isValidTimeHHMM(row.quiet_from) && isValidTimeHHMM(row.quiet_to) && isValidIanaTimeZone(row.tz)
      ? { from: row.quiet_from, to: row.quiet_to, tz: row.tz }
      : null;
    return {
      asks: row.asks !== 0,
      waiting: row.waiting !== 0,
      replies: row.replies !== 0,
      failures: row.failures !== 0,
      brief: row.brief !== 0,
      quiet,
    };
  }

  updatePrefs(userId: string, rawPatch: unknown): PushPrefs {
    const patch = validatePushPrefsPatch(rawPatch);
    const prev = this.getPrefs(userId);
    const next: PushPrefs = {
      asks: patch.asks ?? prev.asks,
      waiting: patch.waiting ?? prev.waiting,
      replies: patch.replies ?? prev.replies,
      failures: patch.failures ?? prev.failures,
      brief: patch.brief ?? prev.brief,
      quiet: patch.quiet !== undefined ? patch.quiet : prev.quiet,
    };
    if (this.stopped) return next;
    this.db.prepare(
      `INSERT INTO vault_push_prefs (user_id, asks, waiting, replies, failures, brief, quiet_from, quiet_to, tz)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         asks = excluded.asks,
         waiting = excluded.waiting,
         replies = excluded.replies,
         failures = excluded.failures,
         brief = excluded.brief,
         quiet_from = excluded.quiet_from,
         quiet_to = excluded.quiet_to,
         tz = excluded.tz`,
    ).run(
      userId,
      next.asks ? 1 : 0,
      next.waiting ? 1 : 0,
      next.replies ? 1 : 0,
      next.failures ? 1 : 0,
      next.brief ? 1 : 0,
      next.quiet ? next.quiet.from : null,
      next.quiet ? next.quiet.to : null,
      next.quiet ? next.quiet.tz : null,
    );

    // If a kind was just switched on, seed existing items of that kind so stale items aren't sent.
    const turnedOn = (["asks", "waiting", "replies", "failures"] as const).filter((k) => !prev[k] && next[k]);
    if (turnedOn.length) {
      const now = this.now();
      const candidates = this.candidatesFor(userId, now.getTime());
      const nowIso = now.toISOString();
      const stmt = this.db.prepare("INSERT OR IGNORE INTO vault_push_told (user_id, key, told_at) VALUES (?, ?, ?)");
      for (const c of candidates) {
        if (turnedOn.includes(c.prefKey)) stmt.run(userId, c.key, nowIso);
      }
    }
    if (!prev.brief && next.brief) {
      const brief = this.briefFn?.(userId);
      if (brief) {
        const nowIso = this.now().toISOString();
        for (const sub of this.activeSubscriptionsByUser().get(userId) ?? []) {
          this.markTold(userId, this.briefKey(brief.day, sub.device_id), nowIso);
        }
      }
    }

    // Re-sync quiet hours tracking whenever quiet settings change.
    if (patch.quiet !== undefined) {
      if (!next.quiet) {
        this.clearQuietPending(userId);
      } else {
        const win = quietWindowEnd(next.quiet, this.now());
        if (win) this.setQuietPending(userId, win);
        else this.clearQuietPending(userId);
      }
    }
    return next;
  }

  isSubscribed(deviceId: string): boolean {
    if (this.stopped) return false;
    return !!this.db.prepare("SELECT 1 FROM vault_push_subscriptions WHERE device_id = ?").get(deviceId);
  }

  status(deviceId: string, userId: string): PushStatus {
    const prefs = this.getPrefs(userId);
    if (this.stopped) {
      return { available: false, reason: "no_https_origin", subscribed: false, prefs };
    }
    const avail = this.availability();
    const subRow = this.db.prepare(
      "SELECT last_error FROM vault_push_subscriptions WHERE device_id = ?",
    ).get(deviceId) as { last_error?: string | null } | undefined;
    const subscribed = Boolean(subRow);
    const lastError = typeof subRow?.last_error === "string" && subRow.last_error.trim()
      ? subRow.last_error.trim()
      : undefined;
    if (!avail.available) {
      return {
        available: false,
        reason: avail.reason,
        subscribed,
        ...(lastError ? { last_error: lastError } : {}),
        prefs,
      };
    }
    const keys = this.getOrCreateVapidKeys();
    return {
      available: true,
      public_key: keys.publicKey,
      subscribed,
      ...(lastError ? { last_error: lastError } : {}),
      prefs,
    };
  }

  /**
   * Save or update a device's push subscription and seed current items in `vault_push_told`
   * so nothing already present when the user subscribed triggers a notification.
   */
  subscribe(
    deviceId: string,
    userId: string,
    rawBody: unknown,
    opts: { enforceStandardHosts?: boolean } = {},
  ): void {
    if (this.stopped) return;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw new PushValidationError("invalid push subscription");
    }
    const body = rawBody as Record<string, unknown>;
    const hostList = opts.enforceStandardHosts === false ? this.allowedHosts : PUSH_SERVICE_HOSTS;
    const endpointUrl = validatePushEndpoint(body.endpoint, hostList);
    const keys = validateSubscriptionKeys(body.keys);
    const avail = this.availability();
    if (!avail.available) {
      throw new PushUnavailableError("push notifications require an HTTPS origin (--origin)");
    }
    this.getOrCreateVapidKeys();
    const nowIso = this.now().toISOString();
    this.db.prepare(
      `INSERT INTO vault_push_subscriptions (device_id, user_id, endpoint, p256dh, auth, created_at, last_ok_at, last_error, failures)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0)
       ON CONFLICT(device_id) DO UPDATE SET
         user_id = excluded.user_id,
         endpoint = excluded.endpoint,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         last_error = NULL,
         failures = 0`,
    ).run(deviceId, userId, endpointUrl.href, keys.p256dh, keys.auth, nowIso);
    this.seedCurrentAsTold(userId);
    const prefs = this.getPrefs(userId);
    const brief = this.briefFn?.(userId);
    if (brief && !quietWindowEnd(prefs.quiet, new Date(brief.at))) {
      this.markTold(userId, this.briefKey(brief.day, deviceId), nowIso);
    }
    if (prefs.quiet) {
      const win = quietWindowEnd(prefs.quiet, this.now());
      if (win) this.setQuietPending(userId, win);
    }
  }

  unsubscribe(deviceId: string): void {
    if (this.stopped) return;
    this.db.prepare("DELETE FROM vault_push_subscriptions WHERE device_id = ?").run(deviceId);
  }

  removeDevice(deviceId: string): void {
    this.unsubscribe(deviceId);
  }

  /** Send a test notification strictly to `deviceId`. */
  async sendTest(deviceId: string, userId: string): Promise<{ ok: boolean; error?: string }> {
    if (this.stopped) {
      return { ok: false, error: "Push notifications are stopping." };
    }
    const avail = this.availability();
    if (!avail.available) {
      return { ok: false, error: "Push notifications need an HTTPS address (start Peers with --origin)." };
    }
    const sub = this.db.prepare(
      `SELECT s.device_id, s.user_id, s.endpoint, s.p256dh, s.auth, s.failures
       FROM vault_push_subscriptions s
       JOIN vault_devices d ON d.device_id = s.device_id
       JOIN vault_users u ON u.user_id = d.user_id
       WHERE s.device_id = ? AND s.user_id = ? AND d.revoked_at IS NULL AND u.disabled_at IS NULL`,
    ).get(deviceId, userId) as SubRow | undefined;
    if (!sub) {
      return { ok: false, error: "Notifications are not turned on for this device." };
    }
    const keys = this.getOrCreateVapidKeys();
    const threads = this.threadsFn(userId);
    const openAsks = this.openAsksFn(threads);
    const badge = this.badgeFor(userId, threads, openAsks, this.now().getTime());
    const payload: PushPayload = {
      v: 1,
      kind: "test",
      title: "Peers",
      body: "Peers can reach you here",
      url: "/#/settings",
      tag: "peers-test",
      badge,
    };
    const res = await this.deliverOne(sub, payload, keys, avail.origin, "normal", new Set());
    if (res.ok) return { ok: true };
    if (res.gone) {
      return { ok: false, error: "This browser's notification subscription expired. Turn notifications on again." };
    }
    return { ok: false, error: res.error ?? "Could not send a test notification." };
  }

  /** Schedule a coalesced check after `burstMs` (default 2 s). */
  scheduleCheck(): void {
    if (this.stopped) return;
    if (this.burstTimer) return;
    this.burstTimer = setTimeout(() => {
      this.burstTimer = undefined;
      void this.flush().catch(() => { /* best effort */ });
    }, this.burstMs);
    this.burstTimer.unref();
  }

  /** Flush any pending burst immediately and wait for delivery to complete. */
  async flush(): Promise<void> {
    if (this.burstTimer) {
      clearTimeout(this.burstTimer);
      this.burstTimer = undefined;
    }
    if (this.stopped) return;
    if (this.inFlight) {
      this.dirty = true;
      await this.inFlight;
      return;
    }
    const run = async (): Promise<void> => {
      do {
        this.dirty = false;
        if (this.stopped) return;
        await this.evaluateAll();
      } while (this.dirty && !this.stopped);
    };
    this.inFlight = run().finally(() => {
      this.inFlight = null;
    });
    await this.inFlight;
  }

  /** Wait for any currently running background push delivery to finish without starting a new check. */
  async whenIdle(): Promise<void> {
    while (this.inFlight || this.activeDeliveries.size > 0) {
      const waits: Promise<unknown>[] = [...this.activeDeliveries];
      if (this.inFlight) waits.push(this.inFlight);
      await Promise.allSettled(waits);
    }
  }

  /**
   * Periodic tick (called from `VaultApp.tick()`): updates quiet-hours transitions and cleans old
   * records synchronously, kicking off any needed push delivery in the background so `app.tick()`
   * never waits behind a slow push service.
   */
  tick(): void {
    if (this.stopped) return;
    const avail = this.availability();
    if (!avail.available) return;
    const subsByUser = this.activeSubscriptionsByUser();
    if (subsByUser.size === 0) return;

    const now = this.now();
    this.maybeCleanupTold(now);

    let needsEval = false;
    let hasRetry = false;
    for (const userId of subsByUser.keys()) {
      if (this.stopped) return;
      if (this.hasPendingRetries(userId)) hasRetry = true;
      const prefs = this.getPrefs(userId);
      if (!prefs.quiet) continue;
      const inQuiet = isInQuietHours(prefs.quiet, now);
      const pending = this.getQuietPending(userId);
      if (inQuiet) {
        const win = quietWindowEnd(prefs.quiet, now);
        if (win && (!pending || pending.key !== win.key)) {
          this.setQuietPending(userId, win);
        }
      } else if (pending && now.getTime() >= pending.endMs) {
        needsEval = true;
      }
    }
    if (hasRetry && (!this.lastRetryEvalMs || now.getTime() - this.lastRetryEvalMs >= 60_000)) {
      this.lastRetryEvalMs = now.getTime();
      needsEval = true;
    }
    if (needsEval && !this.stopped) {
      void this.flush().catch(() => { /* best effort */ });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.burstTimer) {
      clearTimeout(this.burstTimer);
      this.burstTimer = undefined;
    }
    for (const ctrl of this.activeRequests) {
      ctrl.abort();
    }
    this.activeRequests.clear();
    const waits: Promise<unknown>[] = [...this.activeDeliveries];
    if (this.inFlight) waits.push(this.inFlight);
    if (waits.length) await Promise.allSettled(waits);
  }

  /** Record a conversation's state transition so waiting/failure notifications key on transitions, not `updated_at`. */
  observeThread(t: ObservedThread): ThreadPushState | undefined {
    if (this.stopped) return undefined;
    const isWaiting = !t.archived && t.state === "waiting";
    const isFailed = !t.archived && t.state === "failed";
    const prev = this.readThreadState(t.id);
    if (!prev && !isWaiting && !isFailed) return undefined;

    let waitingSeq = prev?.waitingSeq ?? 0;
    if (isWaiting && !prev?.waiting) waitingSeq += 1;

    let failedAt = prev?.failedAt;
    if (isFailed && !prev?.failed) {
      failedAt = t.last_run_at ?? this.now().toISOString();
    } else if (!isFailed) {
      failedAt = undefined;
    }

    const next: ThreadPushState = {
      waiting: isWaiting,
      waitingSeq,
      failed: isFailed,
      ...(failedAt ? { failedAt } : {}),
    };
    if (
      prev
      && prev.waiting === next.waiting
      && prev.waitingSeq === next.waitingSeq
      && prev.failed === next.failed
      && prev.failedAt === next.failedAt
    ) {
      return prev;
    }
    this.threadStates.set(t.id, next);
    this.threadStateMisses?.delete(t.id);
    this.db.prepare(
      "INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(this.threadStateKey(t.id), JSON.stringify(next));
    return next;
  }

  // ------------------------------------------------------------------ internals

  private threadStateKey(threadId: string): string {
    return `push_tstate:${threadId}`;
  }

  private readThreadState(threadId: string): ThreadPushState | undefined {
    const cached = this.threadStates.get(threadId);
    if (cached) return cached;
    if (this.threadStateMisses?.has(threadId)) return undefined;
    if (this.stopped) return undefined;
    const row = this.db.prepare("SELECT value FROM vault_meta WHERE key = ?").get(this.threadStateKey(threadId)) as { value?: string } | undefined;
    if (!row?.value) {
      this.threadStateMisses?.add(threadId);
      return undefined;
    }
    try {
      const p = JSON.parse(row.value) as Partial<ThreadPushState>;
      const parsed: ThreadPushState = {
        waiting: Boolean(p.waiting),
        waitingSeq: typeof p.waitingSeq === "number" && Number.isFinite(p.waitingSeq) ? p.waitingSeq : 0,
        failed: Boolean(p.failed),
        ...(typeof p.failedAt === "string" && p.failedAt ? { failedAt: p.failedAt } : {}),
      };
      this.threadStates.set(threadId, parsed);
      return parsed;
    } catch {
      this.threadStateMisses?.add(threadId);
      return undefined;
    }
  }

  private badgeFor(userId: string, threads: readonly ThreadView[], openAsks: readonly OpenAsk[], nowMs: number): number {
    if (this.otherNeedsCountFn) {
      return countThreadNeeds(threads, openAsks, nowMs) + this.otherNeedsCountFn(userId);
    }
    return this.todayFn ? countNeeds(this.todayFn(userId)) : countThreadNeeds(threads, openAsks, nowMs);
  }

  private candidatesFor(userId: string, nowMs: number): CandidateItem[] {
    const threads = this.threadsFn(userId);
    const openAsks = this.openAsksFn(threads);
    return buildCandidates({
      threads,
      openAsks,
      botName: this.botNameFn,
      observeThread: (t) => this.observeThread(t),
      nowMs,
    });
  }

  private seedCurrentAsTold(userId: string): void {
    if (this.stopped) return;
    const now = this.now();
    const candidates = this.candidatesFor(userId, now.getTime());
    if (!candidates.length || this.stopped) return;
    const nowIso = now.toISOString();
    const stmt = this.db.prepare("INSERT OR IGNORE INTO vault_push_told (user_id, key, told_at) VALUES (?, ?, ?)");
    for (const c of candidates) {
      stmt.run(userId, c.key, nowIso);
    }
  }

  private activeSubscriptionsByUser(): Map<string, SubRow[]> {
    if (this.stopped) return new Map();
    const rows = this.db.prepare(
      `SELECT s.device_id, s.user_id, s.endpoint, s.p256dh, s.auth, s.failures
       FROM vault_push_subscriptions s
       JOIN vault_devices d ON d.device_id = s.device_id
       JOIN vault_users u ON u.user_id = d.user_id
       WHERE d.revoked_at IS NULL AND u.disabled_at IS NULL`,
    ).all() as SubRow[];
    const byUser = new Map<string, SubRow[]>();
    for (const r of rows) {
      const list = byUser.get(r.user_id);
      if (list) list.push(r);
      else byUser.set(r.user_id, [r]);
    }
    return byUser;
  }

  private quietPendingKey(userId: string): string {
    return `push_quiet_pending:${userId}`;
  }

  private getQuietPending(userId: string): { key: string; endMs: number } | undefined {
    if (this.stopped) return undefined;
    const row = this.db.prepare("SELECT value FROM vault_meta WHERE key = ?").get(this.quietPendingKey(userId)) as { value?: string } | undefined;
    if (!row?.value) return undefined;
    try {
      const parsed = JSON.parse(row.value) as { key?: unknown; endMs?: unknown };
      if (typeof parsed.key === "string" && typeof parsed.endMs === "number" && Number.isFinite(parsed.endMs)) {
        return { key: parsed.key, endMs: parsed.endMs };
      }
    } catch { /* ignore */ }
    return undefined;
  }

  private setQuietPending(userId: string, win: { key: string; endMs: number }): void {
    if (this.stopped) return;
    this.db.prepare(
      "INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(this.quietPendingKey(userId), JSON.stringify(win));
  }

  private clearQuietPending(userId: string): void {
    if (this.stopped) return;
    this.db.prepare("DELETE FROM vault_meta WHERE key = ?").run(this.quietPendingKey(userId));
  }

  private retryKey(userId: string): string {
    return `push_retry:${userId}`;
  }

  private retryMap(userId: string): Map<string, number> {
    const cached = this.retryFirstFailed.get(userId);
    if (cached) return cached;
    const map = new Map<string, number>();
    if (!this.stopped) {
      const row = this.db.prepare("SELECT value FROM vault_meta WHERE key = ?").get(this.retryKey(userId)) as { value?: string } | undefined;
      if (row?.value) {
        try {
          const obj = JSON.parse(row.value) as Record<string, unknown>;
          for (const [k, v] of Object.entries(obj)) {
            if (typeof v === "number" && Number.isFinite(v)) map.set(k, v);
          }
        } catch { /* ignore */ }
      }
    }
    this.retryFirstFailed.set(userId, map);
    return map;
  }

  private saveRetryMap(userId: string, map: Map<string, number>): void {
    if (this.stopped) return;
    if (map.size === 0) {
      this.db.prepare("DELETE FROM vault_meta WHERE key = ?").run(this.retryKey(userId));
      return;
    }
    const obj: Record<string, number> = {};
    for (const [k, v] of map) obj[k] = v;
    this.db.prepare(
      "INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(this.retryKey(userId), JSON.stringify(obj));
  }

  private hasPendingRetries(userId: string): boolean {
    return this.retryMap(userId).size > 0;
  }

  private recordRetry(userId: string, key: string, firstFailedMs: number): void {
    const map = this.retryMap(userId);
    if (map.get(key) === firstFailedMs) return;
    map.set(key, firstFailedMs);
    this.saveRetryMap(userId, map);
  }

  private clearRetry(userId: string, key: string): void {
    const map = this.retryMap(userId);
    if (!map.delete(key)) return;
    this.saveRetryMap(userId, map);
  }

  private pruneRetries(userId: string, keepKeys: ReadonlySet<string>): void {
    const map = this.retryMap(userId);
    if (map.size === 0) return;
    let changed = false;
    for (const k of [...map.keys()]) {
      if (!keepKeys.has(k)) {
        map.delete(k);
        changed = true;
      }
    }
    if (changed) this.saveRetryMap(userId, map);
  }

  private maybeCleanupTold(now: Date): void {
    if (this.stopped) return;
    const nowMs = now.getTime();
    if (this.lastCleanupMs && nowMs - this.lastCleanupMs < 3600_000) return;
    this.lastCleanupMs = nowMs;
    const nowIso = now.toISOString();
    const cutoff = new Date(nowMs - PUSH_TOLD_RETENTION_DAYS * 24 * 3600_000).toISOString();
    this.db.prepare("DELETE FROM vault_push_told WHERE told_at < ?").run(cutoff);
    for (const [userId, map] of this.retryFirstFailed) {
      if (this.stopped) return;
      let changed = false;
      for (const [k, firstMs] of map) {
        if (nowMs - firstMs >= PUSH_RETRY_MAX_AGE_MS) {
          this.markTold(userId, k, nowIso);
          map.delete(k);
          changed = true;
        }
      }
      if (changed) this.saveRetryMap(userId, map);
    }
  }

  private isTold(userId: string, key: string): boolean {
    if (this.stopped) return false;
    return !!this.db.prepare("SELECT 1 FROM vault_push_told WHERE user_id = ? AND key = ?").get(userId, key);
  }

  private markTold(userId: string, key: string, atIso: string): void {
    if (this.stopped) return;
    this.db.prepare("INSERT OR IGNORE INTO vault_push_told (user_id, key, told_at) VALUES (?, ?, ?)").run(userId, key, atIso);
  }

  private briefKey(day: string, deviceId: string): string {
    return `brief:${day}:${deviceId}`;
  }

  private async deliverBrief(
    userId: string, subs: SubRow[], brief: MorningBrief, badge: number,
    keys: VapidKeys, origin: string, burstFailedDevices: Set<string>, summaryKey?: string,
  ): Promise<boolean> {
    if (this.stopped || this.briefFn?.(userId)?.day !== brief.day || !this.getPrefs(userId).brief) return false;
    const claim = this.db.prepare("INSERT OR IGNORE INTO vault_push_told (user_id, key, told_at) VALUES (?, ?, ?)");
    const nowIso = this.now().toISOString();
    // A timeout can mean the service already accepted the message. Claim before sending.
    const targets = subs.filter((sub) => this.isSubscribed(sub.device_id)
      && claim.run(userId, this.briefKey(brief.day, sub.device_id), nowIso).changes > 0);
    if (!targets.length) return false;
    if (summaryKey) this.markTold(userId, summaryKey, nowIso);
    await this.deliverToUser(targets, {
      v: 1, kind: "brief", title: "Morning brief", body: brief.lines[0]!,
      url: "/#/today", tag: `peers-morning-brief:${brief.day}`, badge,
    }, keys, origin, "normal", burstFailedDevices);
    return true;
  }

  private async evaluateAll(): Promise<void> {
    if (this.stopped) return;
    const avail = this.availability();
    if (!avail.available) return;
    const subsByUser = this.activeSubscriptionsByUser();
    if (subsByUser.size === 0 || this.stopped) return;

    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    this.maybeCleanupTold(now);
    if (this.stopped) return;
    const keys = this.getOrCreateVapidKeys();
    const burstFailedDevices = new Set<string>();
    this.threadStateMisses = new Set<string>();
    try {
      for (const [userId, subs] of subsByUser) {
        if (this.stopped) return;
        const prefs = this.getPrefs(userId);
        const threads = this.threadsFn(userId);
        const openAsks = this.openAsksFn(threads);
        const candidates = buildCandidates({
          threads,
          openAsks,
          botName: this.botNameFn,
          observeThread: (t) => this.observeThread(t),
          nowMs,
        });

        const inQuiet = isInQuietHours(prefs.quiet, now);
        if (inQuiet) {
          const win = quietWindowEnd(prefs.quiet, now);
          if (win) this.setQuietPending(userId, win);
          // During quiet hours: send nothing, still record new items as told, and drop stale retries.
          for (const c of candidates) {
            this.markTold(userId, c.key, nowIso);
          }
          this.pruneRetries(userId, new Set());
          continue;
        }

        const badge = this.badgeFor(userId, threads, openAsks, nowMs);

        // If a quiet window just ended, send at most one summary notification when anything waits.
        const brief = prefs.brief ? this.briefFn?.(userId) : undefined;
        const briefWindow = brief ? quietWindowEnd(prefs.quiet, new Date(brief.at)) : null;
        const pendingQuiet = this.getQuietPending(userId)
          ?? (briefWindow && nowMs - briefWindow.endMs < 24 * 3600_000 ? briefWindow : undefined);
        const keepRetryKeys = new Set<string>(candidates.map((c) => c.key));
        if (pendingQuiet && nowMs >= pendingQuiet.endMs) {
          keepRetryKeys.add(`quiet-summary:${pendingQuiet.key}`);
        }
        this.pruneRetries(userId, keepRetryKeys);

        if (pendingQuiet && nowMs >= pendingQuiet.endMs) {
          const summaryKey = `quiet-summary:${pendingQuiet.key}`;
          const briefTookSummary = brief && briefWindow?.key === pendingQuiet.key
            && !this.isTold(userId, summaryKey)
            && await this.deliverBrief(userId, subs, brief, badge, keys, avail.origin, burstFailedDevices, summaryKey);
          if (this.stopped) return;
          if (briefTookSummary || this.isTold(userId, summaryKey) || badge === 0) {
            this.clearQuietPending(userId);
            this.markTold(userId, summaryKey, nowIso);
            this.clearRetry(userId, summaryKey);
          } else {
            const firstFailedMs = this.retryMap(userId).get(summaryKey);
            if (firstFailedMs !== undefined && nowMs - firstFailedMs >= PUSH_RETRY_MAX_AGE_MS) {
              this.clearQuietPending(userId);
              this.markTold(userId, summaryKey, nowIso);
              this.clearRetry(userId, summaryKey);
            } else if (subs.length > 0) {
              const summaryPayload: PushPayload = {
                v: 1,
                kind: "summary",
                title: badge === 1 ? "1 thing needs you" : `${badge} things need you`,
                body: "Open Peers to catch up.",
                url: "/#/today",
                tag: "peers-quiet-summary",
                badge,
              };
              const outcome = await this.deliverToUser(subs, summaryPayload, keys, avail.origin, "normal", burstFailedDevices);
              if (this.stopped) return;
              if (outcome.delivered || !outcome.retryable) {
                this.clearQuietPending(userId);
                this.markTold(userId, summaryKey, nowIso);
                this.clearRetry(userId, summaryKey);
              } else {
                const started = firstFailedMs ?? nowMs;
                if (nowMs - started >= PUSH_RETRY_MAX_AGE_MS) {
                  this.clearQuietPending(userId);
                  this.markTold(userId, summaryKey, nowIso);
                  this.clearRetry(userId, summaryKey);
                } else {
                  this.recordRetry(userId, summaryKey, started);
                }
                continue;
              }
            }
          }
        }

        if (brief?.isToday && !briefWindow) {
          await this.deliverBrief(userId, subs, brief, badge, keys, avail.origin, burstFailedDevices);
        }

        const deliveredThreads = new Set<string>();
        for (const c of candidates) {
          if (this.stopped) return;
          if (this.isTold(userId, c.key)) {
            this.clearRetry(userId, c.key);
            continue;
          }
          if (!prefs[c.prefKey]) {
            this.markTold(userId, c.key, nowIso);
            this.clearRetry(userId, c.key);
            continue;
          }
          const firstFailedMs = this.retryMap(userId).get(c.key);
          if (firstFailedMs !== undefined && nowMs - firstFailedMs >= PUSH_RETRY_MAX_AGE_MS) {
            this.markTold(userId, c.key, nowIso);
            this.clearRetry(userId, c.key);
            continue;
          }
          // Avoid replacing a higher-priority notification (e.g. ask/waiting) already delivered for the same thread in one burst.
          if (deliveredThreads.has(c.threadId)) {
            this.markTold(userId, c.key, nowIso);
            this.clearRetry(userId, c.key);
            continue;
          }
          if (subs.length === 0) break;
          const payload: PushPayload = {
            v: 1,
            kind: c.kind,
            title: c.title,
            body: c.body,
            url: c.url,
            tag: c.threadId,
            badge,
          };
          const outcome = await this.deliverToUser(subs, payload, keys, avail.origin, c.urgency, burstFailedDevices);
          if (this.stopped) return;
          if (outcome.delivered) {
            deliveredThreads.add(c.threadId);
            this.markTold(userId, c.key, nowIso);
            this.clearRetry(userId, c.key);
          } else if (outcome.retryable) {
            const started = firstFailedMs ?? nowMs;
            if (nowMs - started >= PUSH_RETRY_MAX_AGE_MS) {
              this.markTold(userId, c.key, nowIso);
              this.clearRetry(userId, c.key);
            } else {
              this.recordRetry(userId, c.key, started);
            }
            break;
          } else {
            this.markTold(userId, c.key, nowIso);
            this.clearRetry(userId, c.key);
          }
        }
      }
    } finally {
      this.threadStateMisses = undefined;
    }
  }

  private async deliverToUser(
    subs: SubRow[],
    payload: PushPayload,
    keys: VapidKeys,
    origin: string,
    urgency: "high" | "normal",
    burstFailedDevices: Set<string>,
  ): Promise<{ delivered: boolean; retryable: boolean }> {
    if (this.stopped) return { delivered: false, retryable: false };
    const active = [...subs];
    if (active.length === 0) return { delivered: false, retryable: false };
    const results = await Promise.allSettled(
      active.map((sub) => this.deliverOne(sub, payload, keys, origin, urgency, burstFailedDevices)),
    );
    if (this.stopped) return { delivered: false, retryable: false };

    let anyOk = false;
    let anyTransient = false;
    for (const r of results) {
      if (r.status === "fulfilled") {
        if (r.value.ok) anyOk = true;
        else if (r.value.transient) anyTransient = true;
      } else {
        anyTransient = true;
      }
    }

    // Drop subscriptions removed by 404/410 or 5 refused bursts so later messages in the same burst skip them.
    for (let i = subs.length - 1; i >= 0; i--) {
      if (this.stopped) return { delivered: anyOk, retryable: !anyOk && anyTransient };
      const sub = subs[i]!;
      const idx = active.indexOf(sub);
      const r = idx >= 0 ? results[idx] : undefined;
      const gone = r?.status === "fulfilled" && r.value.gone;
      if (gone || !this.isSubscribed(sub.device_id)) {
        subs.splice(i, 1);
      }
    }
    return { delivered: anyOk, retryable: !anyOk && anyTransient };
  }

  private deliverOne(
    sub: SubRow,
    payload: PushPayload,
    keys: VapidKeys,
    origin: string,
    urgency: "high" | "normal",
    burstFailedDevices: Set<string>,
  ): Promise<PushSendResult> {
    if (this.stopped) {
      return Promise.resolve({ ok: false, gone: false, refused: false, transient: true, error: "Push delivery cancelled." });
    }
    const ctrl = new AbortController();
    this.activeRequests.add(ctrl);
    const task = (async (): Promise<PushSendResult> => {
      let result: PushSendResult;
      try {
        result = await sendWebPush({
          subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          vapid: keys,
          subject: origin,
          now: this.now(),
          urgency,
          allowedHosts: this.allowedHosts,
          timeoutMs: this.requestTimeoutMs,
          signal: ctrl.signal,
        });
      } catch {
        result = { ok: false, gone: false, refused: false, transient: true, error: "Could not send push notification." };
      } finally {
        this.activeRequests.delete(ctrl);
      }

      if (this.stopped) return result;
      const nowIso = this.now().toISOString();
      if (result.ok) {
        this.db.prepare(
          "UPDATE vault_push_subscriptions SET last_ok_at = ?, last_error = NULL, failures = 0 WHERE device_id = ?",
        ).run(nowIso, sub.device_id);
        return result;
      }
      if (result.gone) {
        this.db.prepare("DELETE FROM vault_push_subscriptions WHERE device_id = ?").run(sub.device_id);
        return result;
      }
      const errText = result.error ?? "Push delivery failed.";
      if (result.refused) {
        if (burstFailedDevices.has(sub.device_id)) {
          this.db.prepare("UPDATE vault_push_subscriptions SET last_error = ? WHERE device_id = ?").run(errText, sub.device_id);
          return result;
        }
        burstFailedDevices.add(sub.device_id);
        const row = this.db.prepare("SELECT failures FROM vault_push_subscriptions WHERE device_id = ?").get(sub.device_id) as { failures?: number } | undefined;
        if (!row) return result;
        const nextFailures = Number(row.failures ?? 0) + 1;
        if (nextFailures >= PUSH_MAX_FAILURES) {
          this.db.prepare("DELETE FROM vault_push_subscriptions WHERE device_id = ?").run(sub.device_id);
        } else {
          this.db.prepare(
            "UPDATE vault_push_subscriptions SET failures = ?, last_error = ? WHERE device_id = ?",
          ).run(nextFailures, errText, sub.device_id);
        }
        return result;
      }
      // Transient (network/timeout/429/5xx) or other non-refusal error: record last_error, never count toward removal.
      this.db.prepare("UPDATE vault_push_subscriptions SET last_error = ? WHERE device_id = ?").run(errText, sub.device_id);
      return result;
    })();
    this.activeDeliveries.add(task);
    void task.finally(() => {
      this.activeDeliveries.delete(task);
    });
    return task;
  }
}
