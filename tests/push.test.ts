/**
 * Web Push notifications (ADR 0020): RFC 8291 encryption (Appendix A vector & round-trip),
 * RFC 8292 VAPID tokens, endpoint allowlist, local HTTP push service sender, vault
 * notification rules, per-user isolation, burst coalescing, and quiet hours with a fixed clock.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { VaultServer } from "../src/vault/server.ts";
import {
  createVapidToken,
  encryptPushPayload,
  generateVapidKeys,
  isInQuietHours,
  PUSH_SERVICE_HOSTS,
  PushValidationError,
  sendWebPush,
  truncateText,
  validatePushEndpoint,
  validatePushPrefsPatch,
  validateSubscriptionKeys,
  vapidAuthorizationHeader,
  type PushPayload,
  type VapidKeys,
} from "../src/vault/push.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, botFor, fixedClock, writeFiles } from "./helpers.ts";
import { promptly, waitUntil, within } from "./timing.ts";

// ------------------------------------------------------------------ test crypto helpers

/** Independent RFC 8291 + RFC 8188 (`aes128gcm`) decryptor for testing encrypted payloads. */
function decryptAes128Gcm(
  body: Buffer,
  uaPrivateKey: Buffer,
  uaPublicKey: Buffer,
  authSecret: Buffer,
): Buffer {
  assert.ok(body.length >= 86 + 17, "encrypted body too short");
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  assert.equal(rs, 4096, "expected standard record size 4096");
  const idlen = body[20]!;
  assert.equal(idlen, 65, "expected 65-byte uncompressed P-256 ephemeral public key");
  const asPublic = body.subarray(21, 21 + idlen);
  const payload = body.subarray(21 + idlen);
  const ciphertext = payload.subarray(0, payload.length - 16);
  const authTag = payload.subarray(payload.length - 16);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivateKey);
  const ecdhSecret = ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\x00", "ascii"), uaPublicKey, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\x00", "ascii"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\x00", "ascii"), 12));

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing 0x00 padding bytes and confirm final delimiter 0x02 (RFC 8188 §2).
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  assert.ok(end >= 0, "missing record delimiter");
  assert.equal(padded[end], 0x02, "final record delimiter must be 0x02");
  return padded.subarray(0, end);
}

function makeSubscriber(): {
  uaPrivate: Buffer;
  uaPublic: Buffer;
  auth: Buffer;
  keys: { p256dh: string; auth: string };
} {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const uaPrivate = ecdh.getPrivateKey();
  const uaPublic = ecdh.getPublicKey();
  const auth = randomBytes(16);
  return {
    uaPrivate,
    uaPublic,
    auth,
    keys: {
      p256dh: uaPublic.toString("base64url"),
      auth: auth.toString("base64url"),
    },
  };
}

function verifyVapidJwt(jwt: string, publicKeyBase64Url: string): {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
} {
  const parts = jwt.split(".");
  assert.equal(parts.length, 3, "JWT must have 3 dot-separated parts");
  const [h, p, s] = parts as [string, string, string];
  const pubRaw = Buffer.from(publicKeyBase64Url, "base64url");
  assert.equal(pubRaw.length, 65);
  assert.equal(pubRaw[0], 0x04);
  const pubKey = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pubRaw.subarray(1, 33).toString("base64url"),
      y: pubRaw.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
  const sig = Buffer.from(s, "base64url");
  assert.equal(sig.length, 64, "ES256 raw R||S signature must be 64 bytes");
  const valid = verify("sha256", Buffer.from(`${h}.${p}`, "ascii"), { key: pubKey, dsaEncoding: "ieee-p1363" }, sig);
  assert.equal(valid, true, "VAPID JWT signature must verify with the public key");
  return {
    header: JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>,
  };
}

// ------------------------------------------------------------------ local push service fixture

type RecordedPush = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
};

async function withLocalPushServer(
  handler: (req: RecordedPush, res: import("node:http").ServerResponse) => void,
  fn: (baseUrl: string, received: RecordedPush[]) => Promise<void>,
): Promise<void> {
  const received: RecordedPush[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      const rec: RecordedPush = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      received.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl, received);
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }
}

async function makePushVault(opts: {
  start?: string;
  allowedHosts: readonly string[];
  origin?: string;
  burstMs?: number;
  requestTimeoutMs?: number;
  extraFiles?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "peers-push-test-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  writeFiles(root, { ...BASE_FILES, ...(opts.extraFiles ?? {}) });
  const clock = fixedClock(opts.start ?? "2026-11-06T10:00:00.000Z");
  const watcher = new ManualWatcher();
  const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
  const app = await VaultApp.open({
    root,
    stateDir: state,
    clock,
    engine,
    watcher,
    appSandbox: "none",
    push: {
      allowedHosts: opts.allowedHosts,
      burstMs: opts.burstMs ?? 20,
      ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    },
  });
  app.updateSettings({ origin: opts.origin ?? "https://vault.example", tz: "UTC" });
  app.startWatching();

  const registerDevice = (deviceId: string, userId: string): void => {
    const nowIso = clock.now().toISOString();
    app.db.prepare(
      "INSERT INTO vault_devices (device_id, name, token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(deviceId, `Device ${deviceId}`, `hash-${deviceId}-${randomBytes(4).toString("hex")}`, userId, nowIso, nowIso);
  };

  return {
    app,
    engine,
    clock,
    registerDevice,
    async settle() {
      await engine.idle();
      await app.runs.flush();
      app.scan();
      // Drain any delivery that started during settlement. Tests drive pending
      // bursts separately, with flush() or the fake timer.
      await app.push.whenIdle();
    },
    async close() {
      await app.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------ 1. RFC 8291 encryption

test("RFC 8291 Appendix A test vector matches byte-for-byte", () => {
  const plaintext = "When I grow up, I want to be a watermelon";
  const uaPublic = Buffer.from("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", "base64url");
  const uaPrivate = Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url");
  const asPrivate = Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url");
  const salt = Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url");
  const authSecret = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
  const expected = Buffer.from(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    "base64url",
  );

  const encrypted = encryptPushPayload({
    plaintext,
    subscriberPublicKey: uaPublic,
    authSecret,
    salt,
    ephemeralPrivateKey: asPrivate,
    padBytes: 0,
  });

  assert.equal(encrypted.length, expected.length);
  assert.deepEqual(encrypted, expected);
  assert.equal(decryptAes128Gcm(encrypted, uaPrivate, uaPublic, authSecret).toString("utf8"), plaintext);
});

test("encryptPushPayload round-trips arbitrary UTF-8 JSON with fresh receiver keys", () => {
  const sub = makeSubscriber();
  const payload = JSON.stringify({
    v: 1,
    kind: "ask",
    title: "Website Relaunch asks",
    body: "Move mobile QA two days earlier? — café ✓",
    url: "/#/chat/alpha/t1",
    tag: "t1",
    badge: 3,
  });

  const encrypted = encryptPushPayload({
    plaintext: payload,
    subscriberPublicKey: sub.keys.p256dh,
    authSecret: sub.keys.auth,
    padBytes: 8,
  });

  const decrypted = decryptAes128Gcm(encrypted, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8");
  assert.equal(decrypted, payload);

  // Tampering with ciphertext must fail GCM authentication.
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptAes128Gcm(tampered, sub.uaPrivate, sub.uaPublic, sub.auth));
});

// ------------------------------------------------------------------ 2. VAPID token (RFC 8292)

test("VAPID ES256 token verifies with its public key and caps exp at 12 hours", () => {
  const keys: VapidKeys = generateVapidKeys();
  assert.equal(Buffer.from(keys.publicKey, "base64url").length, 65);
  assert.equal(Buffer.from(keys.privateKey, "base64url").length, 32);

  const now = new Date("2026-11-06T12:00:00.000Z");
  const nowSec = Math.floor(now.getTime() / 1000);

  const jwt = createVapidToken({
    audience: "https://web.push.apple.com",
    subject: "https://peers.example",
    keys,
    now,
    ttlSeconds: 36 * 3600, // exceeds 12h; must be capped at 12h
  });
  const { header, claims } = verifyVapidJwt(jwt, keys.publicKey);
  assert.equal(header.typ, "JWT");
  assert.equal(header.alg, "ES256");
  assert.equal(claims.aud, "https://web.push.apple.com");
  assert.equal(claims.sub, "https://peers.example");
  assert.equal(typeof claims.exp, "number");
  assert.ok((claims.exp as number) > nowSec);
  assert.ok((claims.exp as number) <= nowSec + 12 * 3600, "exp must be at most 12 hours ahead");

  const authHeader = vapidAuthorizationHeader({
    endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
    subject: "https://peers.example",
    keys,
    now,
  });
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(authHeader);
  assert.ok(m, "Authorization header must follow RFC 8292 vapid t=..., k=...");
  assert.equal(m[2], keys.publicKey);
  const parsed = verifyVapidJwt(m[1]!, m[2]!);
  assert.equal(parsed.claims.aud, "https://fcm.googleapis.com");
});

// ------------------------------------------------------------------ 3. Endpoint & key validation

test("endpoint allowlist accepts known push hosts and refuses http, IPs, ports, and lookalikes", () => {
  assert.ok(PUSH_SERVICE_HOSTS.length >= 5);

  const accepted = [
    "https://web.push.apple.com/QAbc123",
    "https://api.push.apple.com/3/device/xyz",
    "https://fcm.googleapis.com/fcm/send/token-1",
    "https://updates.push.services.mozilla.com/wpush/v2/token-2",
    "https://wns2-bl2p.notify.windows.com/w/?token=abc",
  ];
  for (const url of accepted) {
    const parsed = validatePushEndpoint(url);
    assert.equal(parsed.protocol, "https:");
  }

  const refused = [
    "http://fcm.googleapis.com/fcm/send/token-1",
    "http://web.push.apple.com/QAbc123",
    "http://127.0.0.1:4777/push",
    "https://127.0.0.1/push",
    "https://142.250.190.78/fcm/send/token",
    "https://[::1]/push",
    "https://fcm.googleapis.com.evil.example/send",
    "https://evil-fcm.googleapis.com/send",
    "https://evil.web.push.apple.com.attacker.example/push",
    "https://evilpush.apple.com/push",
    "https://push.apple.com/push",
    "https://notify.windows.com/w/",
    "https://evilnotify.windows.com/w/",
    "https://updates.push.services.mozilla.com.evil.example/wpush",
    "https://example.com/fcm.googleapis.com",
    "https://fcm.googleapis.com:8443/fcm/send/token",
    "https://user:pass@fcm.googleapis.com/fcm/send/token",
    "https://fcm.googleapis.com./fcm/send/token",
    "ftp://fcm.googleapis.com/send",
    "",
  ];
  for (const bad of refused) {
    assert.throws(
      () => validatePushEndpoint(bad),
      (err: unknown) => {
        assert.ok(err instanceof PushValidationError);
        assert.equal(err.status, 400);
        if (bad) assert.ok(!err.message.includes(bad), "error must never echo the endpoint");
        return true;
      },
      `expected refusal for ${bad}`,
    );
  }
});

test("validateSubscriptionKeys rejects malformed keys without echoing them", () => {
  const valid = makeSubscriber().keys;
  assert.deepEqual(validateSubscriptionKeys(valid), valid);

  const badKey = "not-a-valid-key-secret-value";
  const cases = [
    null,
    {},
    { p256dh: badKey, auth: valid.auth },
    { p256dh: Buffer.alloc(65, 1).toString("base64url"), auth: valid.auth }, // wrong prefix (0x01)
    { p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 1)]).toString("base64url"), auth: valid.auth }, // not on P-256
    { p256dh: valid.p256dh, auth: Buffer.alloc(12, 2).toString("base64url") }, // wrong auth length
    { p256dh: valid.p256dh, auth: "bad auth!" },
  ];
  for (const c of cases) {
    assert.throws(
      () => validateSubscriptionKeys(c),
      (err: unknown) => {
        assert.ok(err instanceof PushValidationError);
        assert.equal(err.status, 400);
        assert.ok(!err.message.includes(badKey), "error must never echo key material");
        return true;
      },
    );
  }
});

// ------------------------------------------------------------------ 4. Sender against local push server

test("sendWebPush posts RFC 8030/8291/8292 encrypted message to local push server, handles 201/404/410/500/302/timeout", async () => {
  const vapid = generateVapidKeys();
  const sub = makeSubscriber();
  const now = new Date("2026-11-06T12:00:00.000Z");

  let nextStatus = 201;
  let redirectTarget = "";
  let hang = false;

  await withLocalPushServer(
    (_req, res) => {
      if (hang) return; // intentionally never answer to test timeout
      if (redirectTarget) {
        res.writeHead(302, { Location: redirectTarget });
        res.end();
        return;
      }
      res.writeHead(nextStatus);
      res.end();
    },
    async (baseUrl, received) => {
      const endpoint = `${baseUrl}/push/dev-1`;
      const payload: PushPayload = {
        v: 1,
        kind: "ask",
        title: "Alpha asks",
        body: "Ship now?",
        url: "/#/chat/alpha/t1",
        tag: "t1",
        badge: 2,
      };

      // 201 Created: verify headers, VAPID signature, no cookies, and decrypted body.
      const okRes = await sendWebPush({
        subscription: { endpoint, keys: sub.keys },
        payload,
        vapid,
        subject: "https://vault.example",
        now,
        allowedHosts: [baseUrl],
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.status, 201);
      assert.equal(received.length, 1);

      const req = received[0]!;
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/push/dev-1");
      assert.equal(req.headers["content-encoding"], "aes128gcm");
      assert.ok(Number(req.headers["ttl"]) > 0, "TTL header required");
      assert.equal(req.headers["cookie"], undefined, "must send no cookie");
      const auth = String(req.headers["authorization"] ?? "");
      const authMatch = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(auth);
      assert.ok(authMatch, "Authorization header must be vapid");
      assert.equal(authMatch[2], vapid.publicKey);
      const jwt = verifyVapidJwt(authMatch[1]!, vapid.publicKey);
      assert.equal(jwt.claims.aud, baseUrl);
      assert.equal(jwt.claims.sub, "https://vault.example");
      const decrypted = JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8"));
      assert.deepEqual(decrypted, payload);

      // 404 and 410 -> gone: true
      for (const code of [404, 410]) {
        nextStatus = code;
        const r = await sendWebPush({
          subscription: { endpoint, keys: sub.keys },
          payload,
          vapid,
          subject: "https://vault.example",
          now,
          allowedHosts: [baseUrl],
        });
        assert.equal(r.ok, false);
        assert.equal(r.gone, true);
        assert.equal(r.status, code);
      }

      // 500 -> gone: false, safe error without endpoint
      nextStatus = 500;
      const err500 = await sendWebPush({
        subscription: { endpoint, keys: sub.keys },
        payload,
        vapid,
        subject: "https://vault.example",
        now,
        allowedHosts: [baseUrl],
      });
      assert.equal(err500.ok, false);
      assert.equal(err500.gone, false);
      assert.equal(err500.status, 500);
      assert.ok(!String(err500.error).includes("127.0.0.1"), "error must not leak endpoint");

      // 302 redirect -> must NOT follow redirect
      const countBeforeRedirect = received.length;
      redirectTarget = `${baseUrl}/should-never-follow`;
      const redir = await sendWebPush({
        subscription: { endpoint, keys: sub.keys },
        payload,
        vapid,
        subject: "https://vault.example",
        now,
        allowedHosts: [baseUrl],
      });
      redirectTarget = "";
      assert.equal(redir.ok, false);
      assert.equal(redir.status, 302);
      assert.equal(received.length, countBeforeRedirect + 1, "must not follow 302 redirects");

      // Timeout -> bounded duration, safe error
      hang = true;
      const timed = await sendWebPush({
        subscription: { endpoint, keys: sub.keys },
        payload,
        vapid,
        subject: "https://vault.example",
        now,
        allowedHosts: [baseUrl],
        timeoutMs: 80,
      });
      hang = false;
      assert.equal(timed.ok, false);
      assert.match(String(timed.error), /timed out/i);
      assert.ok(!String(timed.error).includes("127.0.0.1"));
    },
  );
});

test("subscription removal: 404 and 410 remove at once; 500 never counts toward removal; 400/401/403 remove after 5 in a row and 201 resets", async () => {
  let status = 201;
  await withLocalPushServer(
    (_req, res) => {
      res.writeHead(status);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl] });
      try {
        const ownerId = fx.app.primaryOwnerId;
        const sub = makeSubscriber();

        // 404 removes immediately
        fx.registerDevice("dev-404", ownerId);
        fx.app.push.subscribe("dev-404", ownerId, { endpoint: `${baseUrl}/404`, keys: sub.keys }, { enforceStandardHosts: false });
        assert.equal(fx.app.push.isSubscribed("dev-404"), true);
        status = 404;
        const r404 = await fx.app.push.sendTest("dev-404", ownerId);
        assert.equal(r404.ok, false);
        assert.equal(fx.app.push.isSubscribed("dev-404"), false, "404 must remove subscription");

        // 410 removes immediately
        fx.registerDevice("dev-410", ownerId);
        fx.app.push.subscribe("dev-410", ownerId, { endpoint: `${baseUrl}/410`, keys: sub.keys }, { enforceStandardHosts: false });
        status = 410;
        const r410 = await fx.app.push.sendTest("dev-410", ownerId);
        assert.equal(r410.ok, false);
        assert.equal(fx.app.push.isSubscribed("dev-410"), false, "410 must remove subscription");

        // 500 and 429 record last_error (exposed in status) but NEVER increment failures or remove subscription
        fx.registerDevice("dev-500", ownerId);
        fx.app.push.subscribe("dev-500", ownerId, { endpoint: `${baseUrl}/500`, keys: sub.keys }, { enforceStandardHosts: false });
        status = 500;
        for (let i = 0; i < 6; i++) {
          const r = await fx.app.push.sendTest("dev-500", ownerId);
          assert.equal(r.ok, false);
        }
        assert.equal(fx.app.push.isSubscribed("dev-500"), true, "500 never removes subscription");
        const row500 = fx.app.db.prepare("SELECT failures, last_error FROM vault_push_subscriptions WHERE device_id = 'dev-500'").get() as { failures: number; last_error: string };
        assert.equal(row500.failures, 0, "500 never counts toward removal");
        assert.ok(row500.last_error && !row500.last_error.includes("127.0.0.1"));
        assert.equal(fx.app.push.status("dev-500", ownerId).last_error, row500.last_error);

        status = 429;
        await fx.app.push.sendTest("dev-500", ownerId);
        assert.equal(fx.app.push.isSubscribed("dev-500"), true, "429 never removes subscription");
        assert.equal((fx.app.db.prepare("SELECT failures FROM vault_push_subscriptions WHERE device_id = 'dev-500'").get() as { failures: number }).failures, 0);

        // 403 increments failures; 201 resets failures and clears last_error; 5 consecutive refused answers remove it
        fx.registerDevice("dev-403", ownerId);
        fx.app.push.subscribe("dev-403", ownerId, { endpoint: `${baseUrl}/403`, keys: sub.keys }, { enforceStandardHosts: false });
        status = 403;
        for (let i = 1; i <= 2; i++) {
          const r = await fx.app.push.sendTest("dev-403", ownerId);
          assert.equal(r.ok, false);
          const row = fx.app.db.prepare("SELECT failures, last_error FROM vault_push_subscriptions WHERE device_id = 'dev-403'").get() as { failures: number; last_error: string };
          assert.equal(row.failures, i);
          assert.ok(!row.last_error.includes("127.0.0.1"));
        }
        status = 201;
        const okRes = await fx.app.push.sendTest("dev-403", ownerId);
        assert.equal(okRes.ok, true);
        const resetRow = fx.app.db.prepare("SELECT failures, last_ok_at, last_error FROM vault_push_subscriptions WHERE device_id = 'dev-403'").get() as { failures: number; last_ok_at: string | null; last_error: string | null };
        assert.equal(resetRow.failures, 0);
        assert.ok(resetRow.last_ok_at);
        assert.equal(resetRow.last_error, null);
        assert.equal(fx.app.push.status("dev-403", ownerId).last_error, undefined);

        for (const code of [400, 401, 403, 403]) {
          status = code;
          await fx.app.push.sendTest("dev-403", ownerId);
          assert.equal(fx.app.push.isSubscribed("dev-403"), true);
        }
        status = 403;
        await fx.app.push.sendTest("dev-403", ownerId);
        assert.equal(fx.app.push.isSubscribed("dev-403"), false, "removed after 5 consecutive refused failures");
      } finally {
        await fx.close();
      }
    },
  );
});

// ------------------------------------------------------------------ 5. Vault notification rules (point 5)

test("vault notification rules: asks, waiting, replies, failures, dedup, baseline seeding, prefs, burst, and two-user isolation", async (t) => {
  const deliveries: { path: string; payload: PushPayload }[] = [];
  const subByPath = new Map<string, ReturnType<typeof makeSubscriber>>();

  await withLocalPushServer(
    (req, res) => {
      const sub = subByPath.get(req.url);
      if (sub) {
        const plain = decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8");
        deliveries.push({ path: req.url, payload: JSON.parse(plain) as PushPayload });
      }
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 40 });
      try {
        // Control the burst from the start so a stalled test cannot send a
        // notification before the read or preference change being tested.
        await fx.app.push.flush();
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const settleReply = async (): Promise<void> => {
          t.mock.timers.tick(0); // Complete the demo engine's zero-delay reply.
          await fx.settle();
        };
        const ownerId = fx.app.primaryOwnerId;
        const bob = fx.app.createUser("Bob", "member");
        const alphaId = botFor(fx.app, "Projects/Alpha");
        const betaId = botFor(fx.app, "Projects/Beta");
        const financesId = botFor(fx.app, "Areas/Finances");
        const alpha = fx.app.requireBot(alphaId);
        const beta = fx.app.requireBot(betaId);
        const finances = fx.app.requireBot(financesId);

        // Pre-existing reply BEFORE subscribing: must NOT be sent after subscribing.
        await fx.app.conversations.hold(finances, "replied");

        const ownerSub = makeSubscriber();
        const bobSub = makeSubscriber();
        subByPath.set("/owner", ownerSub);
        subByPath.set("/bob", bobSub);

        fx.registerDevice("dev-owner", ownerId);
        fx.registerDevice("dev-bob", bob.id);
        fx.app.push.subscribe("dev-owner", ownerId, { endpoint: `${baseUrl}/owner`, keys: ownerSub.keys }, { enforceStandardHosts: false });
        fx.app.push.subscribe("dev-bob", bob.id, { endpoint: `${baseUrl}/bob`, keys: bobSub.keys }, { enforceStandardHosts: false });

        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "items already present when subscribing must not send");

        // 1. New question (ask) -> one notification with exact title & body
        const askThreadId = await fx.app.conversations.hold(alpha, "asks");
        await fx.app.push.flush();
        const ownerAsks = deliveries.filter((d) => d.path === "/owner");
        assert.equal(ownerAsks.length, 1);
        assert.equal(ownerAsks[0]!.payload.v, 1);
        assert.equal(ownerAsks[0]!.payload.kind, "ask");
        assert.equal(ownerAsks[0]!.payload.title, "Alpha asks");
        assert.equal(ownerAsks[0]!.payload.body, "Move mobile QA two days earlier?");
        assert.equal(ownerAsks[0]!.payload.tag, askThreadId);
        assert.equal(ownerAsks[0]!.payload.url, `/#/chat/${encodeURIComponent(alphaId)}/${encodeURIComponent(askThreadId)}`);
        assert.ok(ownerAsks[0]!.payload.badge >= 1);

        // 2. Same state gives none again
        const countAfterAsk = deliveries.length;
        await fx.app.push.flush();
        assert.equal(deliveries.length, countAfterAsk, "same state must not notify again");

        // 3. New waiting item -> title "<agent> needs your OK" and fallback body
        deliveries.length = 0;
        const waitThreadId = await fx.app.conversations.hold(beta, "waiting");
        await fx.app.push.flush();
        const ownerWait = deliveries.filter((d) => d.path === "/owner");
        assert.equal(ownerWait.length, 1);
        assert.equal(ownerWait[0]!.payload.kind, "waiting");
        assert.equal(ownerWait[0]!.payload.title, "Beta needs your OK");
        assert.equal(ownerWait[0]!.payload.body, "Open Peers to see what it asks");
        assert.equal(ownerWait[0]!.payload.tag, waitThreadId);

        // 4. Two users get only their own: owner marks a new reply read before flush, Bob does not
        deliveries.length = 0;
        fx.clock.advance(60_000);
        const sent = await fx.app.send({ botId: betaId, text: "Draft the release checklist" });
        await settleReply();
        // Owner reads the reply immediately; Bob has not read it.
        fx.app.conversations.markRead(sent.thread_id, undefined, ownerId);
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.path === "/owner").length, 0, "owner already read it");
        const bobReplies = deliveries.filter((d) => d.path === "/bob");
        assert.equal(bobReplies.length, 1, "Bob gets the unread reply");
        assert.equal(bobReplies[0]!.payload.kind, "reply");
        assert.equal(bobReplies[0]!.payload.title, "Beta replied");
        assert.equal(bobReplies[0]!.payload.body, "Draft the release checklist");
        assert.equal(bobReplies[0]!.payload.tag, sent.thread_id);

        // 5. Switched-off kind sends nothing (owner disables replies, Bob keeps them on)
        deliveries.length = 0;
        fx.app.push.updatePrefs(ownerId, { replies: false });
        fx.clock.advance(60_000);
        await fx.app.send({ botId: financesId, text: "Check Q4 budget" });
        await settleReply();
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.path === "/owner").length, 0, "switched-off kind sends nothing");
        assert.equal(deliveries.filter((d) => d.path === "/bob").length, 1, "other user still receives replies");

        // 6. Failure notification
        deliveries.length = 0;
        fx.clock.advance(60_000);
        fx.engine.failNext = "provider unavailable";
        const failRes = await fx.app.send({ botId: alphaId, text: "Analyze failure case" });
        await settleReply();
        await fx.app.push.flush();
        const ownerFail = deliveries.filter((d) => d.path === "/owner");
        assert.equal(ownerFail.length, 1);
        assert.equal(ownerFail[0]!.payload.kind, "failure");
        assert.equal(ownerFail[0]!.payload.title, "Alpha: a run failed");
        assert.equal(ownerFail[0]!.payload.body, "Analyze failure case");
        assert.equal(ownerFail[0]!.payload.tag, failRes.thread_id);

        // 7. Burst coalescing: the scheduled flush runs once at 40 ms.
        deliveries.length = 0;
        fx.app.push.updatePrefs(ownerId, { replies: true });
        await fx.app.push.flush();
        fx.clock.advance(60_000);
        const flush = t.mock.method(fx.app.push, "flush");
        try {
          await fx.app.send({ botId: alphaId, text: "Burst message test" });
          await settleReply();
          t.mock.timers.tick(39);
          assert.equal(flush.mock.callCount(), 0, "the burst does not flush early");
          await fx.app.push.whenIdle();
          assert.equal(deliveries.length, 0, "the reply waits for the burst");
          t.mock.timers.tick(1);
          assert.equal(flush.mock.callCount(), 1, "the burst flushes once at 40 ms");
          await flush.mock.calls[0]!.result;
          assert.ok(deliveries.some((d) => d.path === "/owner" && d.payload.kind === "reply" && d.payload.body === "Burst message test"));
        } finally {
          flush.mock.restore();
        }

        // 8. 30-day cleanup of vault_push_told
        const oldIso = new Date(fx.clock.now().getTime() - 31 * 24 * 3600_000).toISOString();
        const recentIso = new Date(fx.clock.now().getTime() - 2 * 24 * 3600_000).toISOString();
        fx.app.db.prepare("INSERT INTO vault_push_told (user_id, key, told_at) VALUES (?, ?, ?)").run(ownerId, "old-key", oldIso);
        fx.app.db.prepare("INSERT INTO vault_push_told (user_id, key, told_at) VALUES (?, ?, ?)").run(ownerId, "recent-key", recentIso);
        fx.clock.advance(2 * 3600_000);
        await fx.app.push.flush();
        assert.equal(fx.app.db.prepare("SELECT 1 FROM vault_push_told WHERE key = 'old-key'").get(), undefined, "31-day-old told row cleaned");
        assert.ok(fx.app.db.prepare("SELECT 1 FROM vault_push_told WHERE key = 'recent-key'").get(), "recent told row kept");
      } finally {
        t.mock.timers.reset();
        await fx.close();
      }
    },
  );
});

// ------------------------------------------------------------------ 6. Quiet hours (point 7)

test("quiet hours with fixed clock: crosses midnight (22:00 to 07:00), sends one summary when waiting and none when clear", async () => {
  const quiet = { from: "22:00", to: "07:00", tz: "UTC" };
  assert.equal(isInQuietHours(quiet, new Date("2026-11-06T21:59:00.000Z")), false);
  assert.equal(isInQuietHours(quiet, new Date("2026-11-06T22:00:00.000Z")), true);
  assert.equal(isInQuietHours(quiet, new Date("2026-11-06T23:59:00.000Z")), true);
  assert.equal(isInQuietHours(quiet, new Date("2026-11-07T00:00:00.000Z")), true);
  assert.equal(isInQuietHours(quiet, new Date("2026-11-07T06:59:00.000Z")), true);
  assert.equal(isInQuietHours(quiet, new Date("2026-11-07T07:00:00.000Z")), false);

  const sameDay = { from: "13:00", to: "15:00", tz: "America/Los_Angeles" };
  // 2026-11-06 is PST (UTC-8): 13:30 PST = 21:30 UTC, 15:00 PST = 23:00 UTC.
  assert.equal(isInQuietHours(sameDay, new Date("2026-11-06T21:30:00.000Z")), true);
  assert.equal(isInQuietHours(sameDay, new Date("2026-11-06T23:00:00.000Z")), false);

  const deliveries: PushPayload[] = [];
  const ownerSub = makeSubscriber();

  await withLocalPushServer(
    (req, res) => {
      const plain = decryptAes128Gcm(req.body, ownerSub.uaPrivate, ownerSub.uaPublic, ownerSub.auth).toString("utf8");
      deliveries.push(JSON.parse(plain) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      // Start at 22:30 UTC (inside 22:00..07:00 quiet hours)
      const fx = await makePushVault({
        start: "2026-11-06T22:30:00.000Z",
        allowedHosts: [baseUrl],
        burstMs: 20,
      });
      try {
        const ownerId = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        const betaId = botFor(fx.app, "Projects/Beta");

        fx.registerDevice("dev-quiet", ownerId);
        fx.app.push.subscribe("dev-quiet", ownerId, { endpoint: `${baseUrl}/q`, keys: ownerSub.keys }, { enforceStandardHosts: false });
        fx.app.push.updatePrefs(ownerId, { quiet: { from: "22:00", to: "07:00", tz: "UTC" } });

        // During quiet hours (22:30): send two messages -> two replies wait, nothing sent
        const r1 = await fx.app.send({ botId: alphaId, text: "Late night question 1" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "nothing sent at 22:30 during quiet hours");

        // Advance past midnight to 02:00 UTC (still inside 22:00..07:00)
        fx.clock.advance(3.5 * 3600_000);
        const r2 = await fx.app.send({ botId: betaId, text: "Middle of night question 2" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "nothing sent at 02:00 across midnight during quiet hours");

        // Advance to 07:00 UTC (quiet hours end): tick kicks off ONE summary ("2 updates in Peers") without blocking
        fx.clock.advance(5 * 3600_000);
        await fx.app.tick();
        await fx.app.push.whenIdle();
        assert.equal(deliveries.length, 1, "one summary notification when quiet hours end");
        assert.equal(deliveries[0]!.kind, "summary");
        assert.equal(deliveries[0]!.title, "2 updates in Peers");
        assert.equal(deliveries[0]!.url, "/#/today");
        assert.equal(deliveries[0]!.tag, "peers-quiet-summary");
        assert.equal(deliveries[0]!.badge, 0, "#37 two ordinary replies notify without adding decisions");

        // Subsequent ticks & flushes do NOT resend the summary or the quiet-hours items
        fx.clock.advance(5 * 60_000);
        await fx.app.tick();
        await fx.app.push.whenIdle();
        await fx.app.push.flush();
        assert.equal(deliveries.length, 1, "no duplicate summary and no individual replay of told items");

        // Mark both read so nothing waits
        fx.app.conversations.markRead(r1.thread_id, undefined, ownerId);
        fx.app.conversations.markRead(r2.thread_id, undefined, ownerId);

        // Next night: enter quiet hours at 22:30 with nothing waiting, advance to 07:00 -> none sent
        deliveries.length = 0;
        fx.clock.advance(15 * 3600_000 + 25 * 60_000); // 2026-11-07T22:30Z
        await fx.app.tick();
        await fx.app.push.whenIdle();
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "no delivery when the next quiet window starts with nothing waiting");
        fx.clock.advance(8.5 * 3600_000); // 2026-11-08T07:00Z
        await fx.app.tick();
        await fx.app.push.whenIdle();
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "no summary when nothing waits at end of quiet hours");
      } finally {
        await fx.close();
      }
    },
  );
});

test("truncateText cuts at 140 characters and prefs validation rejects invalid times and zones", () => {
  const long = "a".repeat(200);
  const cut = truncateText(long);
  assert.equal(cut.length, 140);
  assert.ok(cut.endsWith("…"));

  assert.throws(() => validatePushPrefsPatch({ asks: "yes" }), PushValidationError);
  assert.throws(() => validatePushPrefsPatch({ quiet: { from: "25:00", to: "07:00", tz: "UTC" } }), PushValidationError);
  assert.throws(() => validatePushPrefsPatch({ quiet: { from: "9:00", to: "10:00", tz: "UTC" } }), PushValidationError);
  assert.throws(() => validatePushPrefsPatch({ quiet: { from: "22:00", to: "22:00", tz: "UTC" } }), PushValidationError);
  assert.throws(() => validatePushPrefsPatch({ quiet: { from: "22:00", to: "07:00", tz: "Mars/Olympus" } }), PushValidationError);
  assert.throws(() => validatePushPrefsPatch({ quiet: { from: "22:00", to: "07:00", tz: "+02:00" } }), PushValidationError);

  assert.deepEqual(
    validatePushPrefsPatch({ asks: false, quiet: { from: "22:00", to: "07:00", tz: "America/Los_Angeles" } }),
    { asks: false, quiet: { from: "22:00", to: "07:00", tz: "America/Los_Angeles" } },
  );
  assert.deepEqual(validatePushPrefsPatch({ quiet: null }), { quiet: null });
});

// ------------------------------------------------------------------ 7. Review fixes

test("fix 1 (repro A): unread replies beyond the newest ten before subscribing are not sent after reading the newest three", async () => {
  const deliveries: PushPayload[] = [];
  const sub = makeSubscriber();
  await withLocalPushServer(
    (req, res) => {
      deliveries.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl] });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        const ids: string[] = [];
        for (let i = 0; i < 13; i++) {
          fx.clock.advance(60_000);
          const r = await fx.app.send({ botId: alphaId, text: `Task ${i}` });
          await fx.settle();
          ids.push(r.thread_id);
        }

        const todayBefore = fx.app.today(owner) as { needs_you: { replies: unknown[] } };
        assert.equal(todayBefore.needs_you.replies.length, 13, "Home lists every reply");

        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "nothing is sent for pre-existing replies on subscribe");

        for (const id of ids.slice(-3)) fx.app.conversations.markRead(id, undefined, owner);
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "older pre-subscribe replies moving into the top ten must not be notified");
      } finally {
        await fx.close();
      }
    },
  );
});

test("fix 1: thirty agents replying at once after subscribing are all told once each in bursts", async (t) => {
  const deliveries: PushPayload[] = [];
  const sub = makeSubscriber();
  const extraFiles: Record<string, string> = {};
  for (let i = 1; i <= 30; i++) {
    const name = `Agent${String(i).padStart(2, "0")}`;
    extraFiles[`Projects/${name}/Notes.md`] = `# ${name}\n\nInitial notes.\n`;
  }

  await withLocalPushServer(
    (req, res) => {
      deliveries.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 25, extraFiles });
      try {
        const owner = fx.app.primaryOwnerId;
        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });
        await fx.app.push.flush();
        assert.equal(deliveries.length, 0, "nothing is sent before the thirty replies arrive");

        const flush = t.mock.method(fx.app.push, "flush");
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const threadIds: string[] = [];
        for (let i = 1; i <= 30; i++) {
          const name = `Agent${String(i).padStart(2, "0")}`;
          const bid = botFor(fx.app, `Projects/${name}`);
          fx.clock.advance(1_000);
          const sent = await fx.app.send({ botId: bid, text: `Update from ${name}` });
          threadIds.push(sent.thread_id);
          t.mock.timers.tick(0);
          await fx.settle();
        }

        t.mock.timers.tick(25);
        assert.equal(flush.mock.callCount(), 1, "the thirty replies schedule one burst");
        await flush.mock.calls[0]!.result;

        const replyTags = deliveries.filter((d) => d.kind === "reply").map((d) => d.tag);
        assert.equal(deliveries.length, 30, "all thirty replies must be delivered");
        assert.equal(replyTags.length, 30);
        assert.deepEqual([...replyTags].sort(), [...threadIds].sort(), "each of the 30 threads notified once");

        const today = fx.app.today(owner) as { needs_you: { replies: unknown[] } };
        assert.equal(today.needs_you.replies.length, 30, "Home lists every reply");

        // Subsequent flush sends no duplicates.
        await fx.app.push.flush();
        assert.equal(deliveries.length, 30, "no duplicate deliveries on re-check");
      } finally {
        t.mock.timers.reset();
        await fx.close();
      }
    },
  );
});

test("fix 2 (repro B): waiting notifies once across model changes, and notifies again when leaving waiting and waiting again", async () => {
  const deliveries: PushPayload[] = [];
  const sub = makeSubscriber();
  await withLocalPushServer(
    (req, res) => {
      deliveries.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl] });
      try {
        const owner = fx.app.primaryOwnerId;
        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });

        const betaId = botFor(fx.app, "Projects/Beta");
        const beta = fx.app.requireBot(betaId);
        const tid = await fx.app.conversations.hold(beta, "waiting");
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "waiting").length, 1);

        const today = fx.app.today(owner) as { needs_you: { waiting: Record<string, unknown>[] } };
        assert.equal(today.needs_you.waiting.length, 1);

        // Changing the model moves updated_at, but must NOT send "needs your OK" again.
        fx.clock.advance(60_000);
        await fx.app.conversations.setModel(tid, { model: "other-model" });
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "waiting").length, 1, "model change must not resend waiting");

        // Leave waiting (send a message -> working -> idle), then enter waiting again -> second notification.
        fx.clock.advance(60_000);
        await fx.app.send({ botId: betaId, threadId: tid, text: "Approved, go ahead" });
        await fx.settle();
        await fx.app.push.flush();
        const tid2 = await fx.app.conversations.hold(beta, "waiting");
        assert.equal(tid2, tid);
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "waiting").length, 2, "re-entering waiting sends a second notification");
      } finally {
        await fx.close();
      }
    },
  );
});

test("fix 2: a failure is told once per failed run, even when updated_at moves", async () => {
  const deliveries: PushPayload[] = [];
  const sub = makeSubscriber();
  await withLocalPushServer(
    (req, res) => {
      deliveries.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl] });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });

        // First failed run -> one failure notification.
        fx.clock.advance(60_000);
        fx.engine.failNext = "provider unavailable";
        const r = await fx.app.send({ botId: alphaId, text: "Run that fails" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 1);

        // Changing model moves updated_at on the failed thread, must NOT send failure again.
        fx.clock.advance(60_000);
        await fx.app.conversations.setModel(r.thread_id, { model: "other-model" });
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 1, "model change must not resend failure");

        // Second failed run on the same thread -> second failure notification.
        fx.clock.advance(60_000);
        fx.engine.failNext = "provider unavailable";
        await fx.app.send({ botId: alphaId, threadId: r.thread_id, text: "Retry run" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 2, "new failed run sends a second failure notification");

        // Another model change still does not resend.
        fx.clock.advance(60_000);
        await fx.app.conversations.setModel(r.thread_id, { model: "third-model" });
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 2);
      } finally {
        await fx.close();
      }
    },
  );
});

test("fix 3: five 500 answers in one burst keep subscription and retry on next check; give up after 24 hours", async () => {
  let status = 500;
  let attempts = 0;
  const delivered: PushPayload[] = [];
  const sub = makeSubscriber();

  await withLocalPushServer(
    (req, res) => {
      attempts++;
      if (status >= 200 && status < 300) {
        delivered.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      }
      res.writeHead(status);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 60_000 });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });

        // Five replies in a single burst while the push service returns 500.
        for (let i = 1; i <= 5; i++) {
          fx.clock.advance(1_000);
          await fx.app.send({ botId: alphaId, text: `Burst item ${i}` });
        }
        await fx.settle();
        await fx.app.push.flush();

        assert.equal(attempts, 1, "check stops after first item fails on every device (F1-7)");
        assert.equal(delivered.length, 0, "the service accepted nothing while the first request returned 500");
        // Four more failed checks (five 500 answers in all) still keep the subscription alive.
        for (let i = 0; i < 4; i++) {
          await fx.app.push.flush();
        }
        assert.equal(attempts, 5, "five failed checks make one attempt each");
        assert.equal(fx.app.push.isSubscribed("dev"), true, "subscription survives five 500s");
        const stErr = fx.app.push.status("dev", owner);
        assert.ok(stErr.last_error && /500/.test(stErr.last_error), `status reports last_error (${stErr.last_error})`);

        // Push service recovers -> next check delivers all five previously failed items and clears last_error.
        status = 201;
        await fx.app.push.flush();
        assert.equal(delivered.length, 5, "next check delivers all five untold items");
        assert.equal(fx.app.push.status("dev", owner).last_error, undefined, "successful delivery clears last_error");

        // Another flush sends nothing again.
        await fx.app.push.flush();
        assert.equal(delivered.length, 5, "a re-check after recovery sends nothing again");

        // Give up on an item after 24 hours of transient failures.
        delivered.length = 0;
        status = 500;
        fx.clock.advance(60_000);
        await fx.app.send({ botId: alphaId, text: "Stale transient item" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(delivered.length, 0, "the service did not deliver the newly failed item");

        fx.clock.advance(24 * 3600_000 + 60_000);
        status = 201;
        await fx.app.push.flush();
        assert.equal(delivered.length, 0, "gives up on transient item after 24 hours");
      } finally {
        await fx.close();
      }
    },
  );
});

test("fix 3: 410 removes at once; per-burst failure cap means 3 bursts of 403 keep subscription and 5 bursts remove it", async () => {
  let status = 403;
  let attempts = 0;
  const sub = makeSubscriber();

  await withLocalPushServer(
    (_req, res) => {
      attempts++;
      res.writeHead(status);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 60_000 });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");

        // 410 removes immediately during a burst.
        fx.registerDevice("dev-gone", owner);
        fx.app.push.subscribe("dev-gone", owner, { endpoint: `${baseUrl}/gone`, keys: sub.keys }, { enforceStandardHosts: false });
        status = 410;
        fx.clock.advance(1_000);
        await fx.app.send({ botId: alphaId, text: "Trigger 410" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(fx.app.push.isSubscribed("dev-gone"), false, "410 removes subscription at once");

        // Now test 403 across bursts (including multiple items in burst 1 -> counts at most once!).
        fx.registerDevice("dev-403", owner);
        fx.app.push.subscribe("dev-403", owner, { endpoint: `${baseUrl}/refused`, keys: sub.keys }, { enforceStandardHosts: false });
        status = 403;
        attempts = 0;

        // Burst 1: three items in ONE burst -> 3 HTTP 403s, but only 1 failure counted.
        for (let i = 0; i < 3; i++) {
          fx.clock.advance(1_000);
          await fx.app.send({ botId: alphaId, text: `Burst 1 item ${i}` });
        }
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(attempts, 3);
        assert.equal(fx.app.push.isSubscribed("dev-403"), true);
        assert.equal(
          (fx.app.db.prepare("SELECT failures FROM vault_push_subscriptions WHERE device_id = 'dev-403'").get() as { failures: number }).failures,
          1,
          "at most one failure counted per device per burst",
        );

        // Bursts 2 and 3 (3 bursts total): subscription MUST still be there.
        for (let burst = 2; burst <= 3; burst++) {
          fx.clock.advance(1_000);
          await fx.app.send({ botId: alphaId, text: `Burst ${burst}` });
          await fx.settle();
          await fx.app.push.flush();
          assert.equal(fx.app.push.isSubscribed("dev-403"), true, `still subscribed after ${burst} bursts of 403`);
        }

        // Burst 4: still subscribed (4 failures).
        fx.clock.advance(1_000);
        await fx.app.send({ botId: alphaId, text: "Burst 4" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(fx.app.push.isSubscribed("dev-403"), true, "still subscribed after 4 bursts of 403");

        // Burst 5: 5th consecutive refused burst removes the subscription.
        fx.clock.advance(1_000);
        await fx.app.send({ botId: alphaId, text: "Burst 5" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(fx.app.push.isSubscribed("dev-403"), false, "removed after 5 bursts of 403");
      } finally {
        await fx.close();
      }
    },
  );
});

test("fix 4: app.tick() never waits behind a hanging push service, and stop() aborts in-flight requests with no open push handle or DB error", async () => {
  const sub = makeSubscriber();
  let arrivedResolve!: () => void;
  const requestArrived = new Promise<void>((r) => { arrivedResolve = r; });
  let closedResolve!: () => void;
  const clientClosed = new Promise<void>((r) => { closedResolve = r; });

  const tcpHandlesBefore = process.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap").length;

  let requestClosed = false;
  const server: Server = createServer((req, _res) => {
    // Intentionally never answer so the push request stays in flight.
    req.resume();
    req.on("end", () => {
      arrivedResolve();
    });
    req.socket.once("close", () => {
      requestClosed = true;
      closedResolve();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const fx = await makePushVault({
    start: "2026-11-06T22:30:00.000Z",
    allowedHosts: [baseUrl],
    burstMs: 60_000,
    requestTimeoutMs: 120_000,
  });
  let stopping: Promise<void> | undefined;
  try {
    const owner = fx.app.primaryOwnerId;
    const alphaId = botFor(fx.app, "Projects/Alpha");
    fx.registerDevice("dev-hang", owner);
    fx.app.push.subscribe("dev-hang", owner, { endpoint: `${baseUrl}/hang`, keys: sub.keys }, { enforceStandardHosts: false });
    fx.app.push.updatePrefs(owner, { quiet: { from: "22:00", to: "07:00", tz: "UTC" } });

    await fx.app.send({ botId: alphaId, text: "Night update" });
    await fx.settle();
    await fx.app.push.flush();

    // Advance past quiet hours end so app.tick() starts a push delivery to the hanging server.
    fx.clock.advance(9 * 3600_000);
    await promptly(() => fx.app.tick(), "app.tick() waited for a hanging push delivery", 500);
    await within(requestArrived, "push request never reached local server", 2_000);
    await promptly(() => fx.app.tick(), "subsequent app.tick() waited for a hanging push delivery", 500);
    assert.equal(requestClosed, false, "both ticks finished while the push had no answer");

    // Stop while the request is still in flight, before the transport's own timeout.
    await promptly(() => (stopping = fx.close()), "stop() failed to abort the in-flight push promptly", 1_000);
    await within(clientClosed, "client socket stayed open after stop()", 2_000);

    // Guarded DB methods remain safe even after stop() closed SQLite.
    assert.equal(fx.app.push.isSubscribed("dev-hang"), false);
    assert.equal(fx.app.push.status("dev-hang", owner).subscribed, false);
    fx.app.push.tick();
  } finally {
    server.closeAllConnections();
    await (stopping ?? fx.close());
    await new Promise<void>((ok) => server.close(() => ok()));
  }

  await waitUntil(
    () => process.getActiveResourcesInfo().filter((r) => r === "TCPSocketWrap").length <= tcpHandlesBefore,
    "push leaked a TCPSocketWrap handle after stop()",
    2_000,
  );
});

test("fix 5: service worker push and notificationclick restrict URLs to self.location.origin and fall back to /", async () => {
  const swPath = join(import.meta.dirname, "..", "web", "sw.js");
  const swCode = readFileSync(swPath, "utf8");
  const listeners = new Map<string, (ev: any) => void>();
  const shown: { title: string; opts: { data: { url: string } } }[] = [];
  const opened: string[] = [];
  const posted: { type: string; url: string }[] = [];
  let mockClients: { url: string; focused: boolean; visibilityState: string; focus: () => Promise<void>; postMessage: (m: any) => void }[] = [];

  const sandbox: Record<string, unknown> = {
    URL,
    Promise,
    Uint8Array,
    atob,
    navigator: {},
    location: new URL("https://peers.example/sw.js"),
    addEventListener(type: string, fn: (ev: any) => void) { listeners.set(type, fn); },
    registration: {
      showNotification: async (title: string, opts: { data: { url: string } }) => {
        shown.push({ title, opts });
      },
    },
    clients: {
      matchAll: async () => mockClients,
      openWindow: async (url: string) => { opened.push(url); },
    },
  };
  sandbox.self = sandbox;
  vm.runInNewContext(swCode, sandbox, { filename: "sw.js" });

  const fire = async (type: string, ev: Record<string, unknown>): Promise<void> => {
    const waits: Promise<unknown>[] = [];
    const fn = listeners.get(type);
    assert.ok(fn, `expected ${type} listener`);
    fn({ ...ev, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };

  // Same-origin chat route is preserved in both push and notificationclick.
  await fire("push", { data: { json: () => ({ title: "Alpha asks", body: "Ship?", url: "/#/chat/alpha/t1", kind: "ask", tag: "t1" }) } });
  assert.equal(shown.at(-1)?.opts.data.url, "/#/chat/alpha/t1");

  await fire("notificationclick", { notification: { close() {}, data: { url: "/#/chat/alpha/t1" } } });
  assert.equal(opened.at(-1), "https://peers.example/#/chat/alpha/t1");

  // Protocol-relative, backslash, cross-origin, and javascript: URLs all fall back to `/`.
  for (const bad of [
    "//evil.example/phish",
    "/\\evil.example/phish",
    "https://evil.example/phish",
    "javascript:alert(1)",
  ]) {
    await fire("push", { data: { json: () => ({ title: "Test", body: "Body", url: bad }) } });
    assert.equal(shown.at(-1)?.opts.data.url, "/", `push must sanitize ${bad} to /`);

    opened.length = 0;
    mockClients = [];
    await fire("notificationclick", { notification: { close() {}, data: { url: bad } } });
    assert.equal(opened[0], "https://peers.example/", `notificationclick openWindow must redirect ${bad} to /`);

    posted.length = 0;
    mockClients = [{
      url: "https://peers.example/#/today",
      focused: true,
      visibilityState: "visible",
      focus: async () => {},
      postMessage: (m: any) => posted.push(m),
    }];
    await fire("notificationclick", { notification: { close() {}, data: { url: bad } } });
    assert.equal(posted[0]?.type, "peers:open", `notificationclick postMessage type for ${bad}`);
    assert.equal(posted[0]?.url, "/", `notificationclick postMessage must sanitize ${bad} to /`);
  }
});

test("fix 8: VaultServer reads settings.origin dynamically so push VAPID sub updates immediately without restart", async () => {
  const subs: string[] = [];
  const sub = makeSubscriber();
  await withLocalPushServer(
    (req, res) => {
      const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(String(req.headers.authorization ?? ""));
      assert.ok(m, "expected VAPID Authorization header");
      const { claims } = verifyVapidJwt(m[1]!, m[2]!);
      subs.push(String(claims.sub));
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], origin: "https://before.example" });
      const server = new VaultServer(fx.app, { port: 0 });
      try {
        const owner = fx.app.primaryOwnerId;
        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });

        assert.equal((await fx.app.push.sendTest("dev", owner)).ok, true);
        assert.equal(subs.at(-1), "https://before.example");

        // Update origin in Settings with no server restart: next push immediately uses the new origin.
        fx.app.updateSettings({ origin: "https://after.example" });
        assert.equal((await fx.app.push.sendTest("dev", owner)).ok, true);
        assert.equal(subs.at(-1), "https://after.example");

        // Clearing origin immediately makes push unavailable with no server restart.
        fx.app.updateSettings({ origin: undefined });
        assert.equal(fx.app.push.availability().available, false);
      } finally {
        await server.close();
        await fx.close();
      }
    },
  );
});

test("F1-5: a failure is not told again after archiving and unarchiving the conversation", async () => {
  const deliveries: PushPayload[] = [];
  const sub = makeSubscriber();
  await withLocalPushServer(
    (req, res) => {
      deliveries.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl] });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        fx.registerDevice("dev", owner);
        fx.app.push.subscribe("dev", owner, { endpoint: `${baseUrl}/o`, keys: sub.keys }, { enforceStandardHosts: false });

        // Fail and tell.
        fx.clock.advance(60_000);
        fx.engine.failNext = "upstream timeout";
        const r = await fx.app.send({ botId: alphaId, text: "Run that fails" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 1);

        // Archive, flush, unarchive, flush -> must NOT be told again.
        fx.clock.advance(60_000);
        await fx.app.conversations.archive(r.thread_id);
        await fx.app.push.flush();
        fx.clock.advance(60_000);
        await fx.engine.unarchive(r.thread_id);
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 1, "unarchiving a failed thread must not resend failure");

        // A genuinely new failed run on the same thread is still told.
        fx.clock.advance(60_000);
        fx.engine.failNext = "upstream timeout";
        await fx.app.send({ botId: alphaId, threadId: r.thread_id, text: "Retry after unarchive" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(deliveries.filter((d) => d.kind === "failure").length, 2, "a new failed run still notifies");
      } finally {
        await fx.close();
      }
    },
  );
});

test("#37 device badges respect reader, approval access and reviews beyond the first page", async (t) => {
  const sub = makeSubscriber();
  const delivered: PushPayload[] = [];
  await withLocalPushServer(
    (req, res) => {
      delivered.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")));
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const extraFiles: Record<string, string> = { "Hidden/Private.md": "Hidden" };
      for (let i = 0; i < 70; i++) extraFiles[`Projects/Alpha/Flag${i}.md`] = "Changed";
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 60_000, extraFiles });
      try {
        const { app } = fx;
        const owner = app.primaryOwnerId;
        const member = app.createUser("Jo", "member").id;
        const other = app.createUser("Sam", "owner").id;
        app.updateLayout({ ...app.layout, hidden: ["Hidden"] });
        app.updateBot(botFor(app, "Projects/Beta"), { needs_review: true });
        await app.conversations.hold(app.requireBot(botFor(app, "Projects/Alpha")), "waiting");
        await app.conversations.hold(app.requireBot(botFor(app, "Areas/Finances")), "replied");
        app.db.exec("DELETE FROM vault_user_seen");
        app.db.exec("UPDATE vault_files SET outside_scope=1, author='vault' WHERE path GLOB 'Projects/Alpha/Flag*.md' OR path='Hidden/Private.md'");
        const home = app.today(owner).needs_you as { outside_scope: { path: string; hash: string }[]; outside_remaining: number };
        assert.equal(home.outside_scope.length, 60);
        assert.equal(home.outside_remaining, 10);
        for (const id of [owner, member, other]) {
          fx.registerDevice(id, id);
          app.push.subscribe(id, id, { endpoint: `${baseUrl}/${id}`, keys: sub.keys }, { enforceStandardHosts: false });
        }
        const check = async (id: string, expected: number) => {
          assert.equal((await app.push.sendTest(id, id)).ok, true);
          const payload = delivered.pop()!;
          assert.equal(payload.kind, "test");
          assert.equal(payload.badge, expected);
          assert.doesNotMatch(JSON.stringify(payload), /Hidden|Private|Proposal|Flag/);
        };
        await check(owner, 71);
        await check(member, 70);
        const first = home.outside_scope[0]!;
        assert.ok(app.markSeen(first.path, first.hash, member));
        await check(member, 69);
        await check(owner, 71);
        t.mock.getter(app, "t3Available", () => true);
        t.mock.method(app.assistants.proposals, "list", (id: string) => id === owner
          ? [{ id: "p", path: "Private.md", summary: "Proposal", state: "pending" }] : []);
        await check(owner, 73);
        await check(other, 72);
        await check(member, 69);
      } finally { await fx.close(); }
    },
  );
});

test("F1-6: one push check builds each conversation view once, matches Home badge count, and caches thread-state misses for the check", async () => {
  const deliveries: PushPayload[] = [];
  const subOwner = makeSubscriber();
  const subBob = makeSubscriber();
  await withLocalPushServer(
    (req, res) => {
      const sub = req.url === "/bob" ? subBob : subOwner;
      deliveries.push(JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload);
      res.writeHead(201);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 60_000 });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        const betaId = botFor(fx.app, "Projects/Beta");
        fx.registerDevice("dev-owner", owner);
        fx.app.push.subscribe("dev-owner", owner, { endpoint: `${baseUrl}/owner`, keys: subOwner.keys }, { enforceStandardHosts: false });

        // Create 5 conversations across all states (2 ordinary replies that never waited/failed, 1 ask, 1 waiting, 1 failed).
        fx.clock.advance(60_000);
        const r1 = await fx.app.send({ botId: alphaId, text: "Ordinary reply 1" });
        fx.clock.advance(60_000);
        const r2 = await fx.app.send({ botId: betaId, text: "Ordinary reply 2" });
        await fx.settle();

        const askId = await fx.app.conversations.hold(fx.app.requireBot(alphaId), "asks");
        const waitId = await fx.app.conversations.hold(fx.app.requireBot(betaId), "waiting");

        fx.clock.advance(60_000);
        fx.engine.failNext = "boom";
        const failRes = await fx.app.send({ botId: alphaId, text: "Failing run" });
        await fx.settle();

        // Also add a non-thread need (a bot flagged needs_review) so badge verifies non-thread needs are still counted.
        fx.app.updateBot(betaId, { needs_review: true });
        const allThreadIds = [r1.thread_id, r2.thread_id, askId, waitId, failRes.thread_id];

        // Count every call to conversations.view() during one push check.
        const origView = fx.app.conversations.view.bind(fx.app.conversations);
        const buildsByThread = new Map<string, number>();
        let totalBuilds = 0;
        fx.app.conversations.view = (threadId: string, userId?: string) => {
          totalBuilds++;
          buildsByThread.set(threadId, (buildsByThread.get(threadId) ?? 0) + 1);
          return origView(threadId, userId);
        };

        await fx.app.push.flush();
        fx.app.conversations.view = origView;

        assert.equal(totalBuilds, allThreadIds.length, `expected 1 view build per conversation (${allThreadIds.length}), got ${totalBuilds}`);
        for (const id of allThreadIds) {
          assert.equal(buildsByThread.get(id), 1, `conversation ${id} should be built exactly once`);
        }

        const needs = fx.app.today(owner).needs_you as Record<string, unknown[]>;
        assert.equal(needs.replies!.length, 2);
        assert.equal(needs.waiting!.length, 1);
        assert.equal(fx.app.t3Available, false);
        const expectedBadge = needs.asks!.length + needs.failures!.length + needs.review!.length;
        assert.equal(expectedBadge, 3, "#37 one question, a failure and a definition review");
        assert.ok(deliveries.length >= 4, "delivered notifications for the new items");
        for (const d of deliveries) {
          assert.equal(d.badge, expectedBadge, "the badge counts actionable items only");
        }

        // Now add a second subscribed user so one check evaluates 2 users over the same threads:
        // conversations that never waited or failed (r1, r2, askId) must hit vault_meta at most once per check.
        const bob = fx.app.createUser("Bob", "member");
        fx.registerDevice("dev-bob", bob.id);
        fx.app.push.subscribe("dev-bob", bob.id, { endpoint: `${baseUrl}/bob`, keys: subBob.keys }, { enforceStandardHosts: false });

        const origPrepare = fx.app.db.prepare.bind(fx.app.db);
        const stateLookups = new Map<string, number>();
        fx.app.db.prepare = ((sql: string) => {
          const stmt = origPrepare(sql);
          if (sql === "SELECT value FROM vault_meta WHERE key = ?") {
            const origGet = stmt.get.bind(stmt);
            stmt.get = ((...params: unknown[]) => {
              const key = String(params[0] ?? "");
              if (key.startsWith("push_tstate:")) {
                const tid = key.slice("push_tstate:".length);
                stateLookups.set(tid, (stateLookups.get(tid) ?? 0) + 1);
              }
              return origGet(...(params as []));
            }) as typeof stmt.get;
          }
          return stmt;
        }) as typeof fx.app.db.prepare;

        try {
          await fx.app.push.flush();
          for (const tid of [r1.thread_id, r2.thread_id, askId]) {
            assert.equal(stateLookups.get(tid), 1, `miss for ${tid} should query vault_meta only once across 2 users in one check`);
          }

          // Miss cache is scoped to one check: a second check queries once per idle thread again (not twice).
          stateLookups.clear();
          await fx.app.push.flush();
          for (const tid of [r1.thread_id, r2.thread_id, askId]) {
            assert.equal(stateLookups.get(tid), 1, `miss cache resets between checks and caches within the second check for ${tid}`);
          }
        } finally {
          fx.app.db.prepare = origPrepare;
        }
      } finally {
        await fx.close();
      }
    },
  );
});

test("F1-7: stale retry entries are dropped once no longer candidates, and a user check stops on first all-device failure", async () => {
  const deviceStatus: Record<string, number> = {
    "/u1-a": 500,
    "/u1-b": 500,
    "/u2-a": 201,
  };
  const attemptUrls: string[] = [];
  const u1Delivered: PushPayload[] = [];
  const u2Delivered: PushPayload[] = [];
  const subU1A = makeSubscriber();
  const subU1B = makeSubscriber();
  const subU2A = makeSubscriber();

  await withLocalPushServer(
    (req, res) => {
      attemptUrls.push(req.url);
      const code = deviceStatus[req.url] ?? 201;
      if (code >= 200 && code < 300) {
        const sub = req.url === "/u1-a" ? subU1A : req.url === "/u1-b" ? subU1B : subU2A;
        const payload = JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload;
        if (req.url === "/u2-a") u2Delivered.push(payload);
        else u1Delivered.push(payload);
      }
      res.writeHead(code);
      res.end();
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl], burstMs: 60_000 });
      try {
        const owner = fx.app.primaryOwnerId;
        const bob = fx.app.createUser("Bob", "member");
        const alphaId = botFor(fx.app, "Projects/Alpha");

        fx.registerDevice("u1-a", owner);
        fx.registerDevice("u1-b", owner);
        fx.registerDevice("u2-a", bob.id);
        fx.app.push.subscribe("u1-a", owner, { endpoint: `${baseUrl}/u1-a`, keys: subU1A.keys }, { enforceStandardHosts: false });
        fx.app.push.subscribe("u1-b", owner, { endpoint: `${baseUrl}/u1-b`, keys: subU1B.keys }, { enforceStandardHosts: false });
        fx.app.push.subscribe("u2-a", bob.id, { endpoint: `${baseUrl}/u2-a`, keys: subU2A.keys }, { enforceStandardHosts: false });

        // Create 4 unread replies for both users.
        const threadIds: string[] = [];
        for (let i = 1; i <= 4; i++) {
          fx.clock.advance(60_000);
          const sent = await fx.app.send({ botId: alphaId, text: `Update ${i}` });
          threadIds.push(sent.thread_id);
        }
        await fx.settle();

        // One check: owner's 2 devices both return 500 -> stops after item 1 (2 attempts, not 8).
        // Bob's device returns 201 -> Bob still gets all 4 notifications in the same check.
        await fx.app.push.flush();
        assert.equal(attemptUrls.filter((u) => u.startsWith("/u1-")).length, 2, "owner stops after first item fails on every device");
        assert.equal(u1Delivered.length, 0, "the failing devices delivered nothing to the owner");
        assert.equal(u2Delivered.length, 4, "other users still receive their notifications in the same check");

        const retryRowBefore = fx.app.db.prepare("SELECT value FROM vault_meta WHERE key = ?").get(`push_retry:${owner}`) as { value?: string } | undefined;
        assert.ok(retryRowBefore?.value, "retry entry recorded for the failed item");

        // Owner reads all 4 threads so none are candidates anymore -> next check drops stale retries.
        for (const tid of threadIds) fx.app.conversations.markRead(tid, undefined, owner);
        attemptUrls.length = 0;
        fx.clock.advance(65_000);
        await fx.app.tick();
        await fx.app.push.whenIdle();

        const retryRowAfter = fx.app.db.prepare("SELECT value FROM vault_meta WHERE key = ?").get(`push_retry:${owner}`) as { value?: string } | undefined;
        assert.equal(retryRowAfter, undefined, "retry entries for resolved items are dropped");
        assert.equal(attemptUrls.length, 0, "resolved items are not sent");

        // Subsequent ticks do not schedule retry flushes anymore (verified via view build counter).
        const origView = fx.app.conversations.view.bind(fx.app.conversations);
        let tickViews = 0;
        fx.app.conversations.view = (tid: string, uid?: string) => {
          tickViews++;
          return origView(tid, uid);
        };
        try {
          fx.clock.advance(65_000);
          await fx.app.tick();
          await fx.app.push.whenIdle();
          assert.equal(tickViews, 0, "tick does not re-evaluate once stale retries are dropped");
        } finally {
          fx.app.conversations.view = origView;
        }

        // Partial device failure (u1-a returns 500, u1-b returns 201) does NOT end the check early.
        deviceStatus["/u1-b"] = 201;
        attemptUrls.length = 0;
        u1Delivered.length = 0;
        for (let i = 1; i <= 3; i++) {
          fx.clock.advance(60_000);
          await fx.app.send({ botId: alphaId, text: `Partial recovery ${i}` });
        }
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(u1Delivered.length, 3, "when one device succeeds, all items in the burst are delivered");
      } finally {
        await fx.close();
      }
    },
  );
});

for (const scenario of ["when written", "at the end of quiet hours", "with the rule off"] as const) {
  test(`Morning brief push ${scenario} preserves the badge and sends at most once per owner device`, async () => {
    const deliveries: { path: string; payload: PushPayload }[] = [];
    const subscribers = new Map<string, ReturnType<typeof makeSubscriber>>();
    const quiet = scenario === "at the end of quiet hours";
    const off = scenario === "with the rule off";

    await withLocalPushServer((req, res) => {
      const sub = subscribers.get(req.url)!;
      deliveries.push({
        path: req.url,
        payload: JSON.parse(decryptAes128Gcm(req.body, sub.uaPrivate, sub.uaPublic, sub.auth).toString("utf8")) as PushPayload,
      });
      res.writeHead(201).end();
    }, async (baseUrl) => {
      const fx = await makePushVault({
        allowedHosts: [baseUrl],
        start: quiet ? "2026-11-06T22:15:00.000Z" : "2026-11-06T10:00:00.000Z",
        burstMs: 60_000,
      });
      const { app } = fx;
      try {
        const owner = app.primaryOwnerId;
        const member = app.createUser("Bob", "member").id;
        await app.conversations.hold(app.requireBot(botFor(app, "Projects/Alpha")), "waiting");
        for (const [device, user] of [["mac", owner], ["phone", owner], ["bob", member]] as const) {
          const sub = makeSubscriber();
          const path = `/${device}`;
          subscribers.set(path, sub);
          fx.registerDevice(device, user);
          app.push.subscribe(device, user, { endpoint: baseUrl + path, keys: sub.keys }, { enforceStandardHosts: false });
        }
        assert.equal(app.push.getPrefs(owner).brief, true);
        if (quiet) app.push.updatePrefs(owner, { quiet: { from: "22:00", to: "07:00", tz: "UTC" } });
        if (off) app.push.updatePrefs(owner, { brief: false });
        app.updateSettings({ brief: { enabled: true, at: "07:00" } });
        app.updateBot(botFor(app, "Projects/Beta"), { needs_review: true });
        const badge = 1; // #37 the definition review counts, the wait without T3 access does not.
        assert.equal(await app.morningBrief.start(true), "started");
        await fx.settle();
        await app.morningBrief.tick();
        const first = app.morningBrief.today()?.lines[0];
        assert.ok(first);
        await app.push.flush();

        if (quiet) {
          assert.deepEqual(deliveries, [], "the brief is held until quiet hours end");
          fx.clock.advance((8 * 60 + 44) * 60_000);
          app.push.tick();
          await app.push.whenIdle();
          assert.deepEqual(deliveries, [], "still quiet at 06:59");
          fx.clock.advance(60_000);
          app.push.tick();
          await app.push.whenIdle();
        }
        if (off) {
          assert.deepEqual(deliveries, []);
          app.push.updatePrefs(owner, { brief: true });
          await app.push.flush();
          assert.deepEqual(deliveries, [], "turning the rule back on does not replay the existing brief");
        } else {
          assert.deepEqual(deliveries.map((d) => d.path).sort(), ["/mac", "/phone"]);
          for (const { payload } of deliveries) {
            assert.equal(payload.kind, "brief", "the brief occupies the summary's slot");
            assert.equal(payload.title, "Morning brief");
            assert.equal(payload.body, first);
            assert.equal(payload.url, "/#/today");
            assert.equal(payload.badge, badge);
          }
          await app.push.flush();
          await app.push.flush();
          assert.equal(deliveries.length, 2, "a later check cannot send a second copy");
        }
      } finally {
        await fx.close();
      }
    });
  });
}

test("sendWebPush classifies oversized (>8KB) 410 Gone responses as gone instead of transient", async () => {
  const sub = makeSubscriber();
  await withLocalPushServer(
    (_req, res) => {
      res.writeHead(410, { "content-type": "text/html" });
      res.end("x".repeat(20_000));
    },
    async (baseUrl) => {
      const fx = await makePushVault({ allowedHosts: [baseUrl] });
      try {
        const owner = fx.app.primaryOwnerId;
        const alphaId = botFor(fx.app, "Projects/Alpha");
        fx.registerDevice("dev-big-410", owner);
        fx.app.push.subscribe("dev-big-410", owner, { endpoint: `${baseUrl}/gone-big`, keys: sub.keys }, { enforceStandardHosts: false });
        fx.clock.advance(1_000);
        await fx.app.send({ botId: alphaId, text: "Trigger big 410" });
        await fx.settle();
        await fx.app.push.flush();
        assert.equal(fx.app.push.isSubscribed("dev-big-410"), false, "oversized 410 body must still remove expired subscription");
      } finally {
        await fx.close();
      }
    },
  );
});
