/**
 * Real end-to-end browser + signed loopback bridge integration probe for outside
 * assistant Connections (Contracts 33, 34 and 35; ADR 0057).
 *
 * Exercises the live VaultApp + VaultServer + AssistantBridge + Rooms web client
 * with zero mocked API routes, zero direct admin workarounds, and zero CSS injection:
 * - Supplies a disposable Ed25519 key in stateDir/assistant-bridge.json before
 *   opening VaultApp (origin https://connector.example.test).
 * - Drives all owner actions through visible Playwright UI on Desktop (1280x900)
 *   and Phone (393x852).
 * - Simulates both allowed outside assistants (Claude and Grok Bot) by posting
 *   Ed25519-signed envelopes (`signedRequest` + fixture clock) to loopback
 *   the exchange Unix socket for OAuth confidential-client PKCE S256 consent +
 *   token exchange (`client_secret_basic` & `client_secret_post`), refresh
 *   rotation, and MCP tools (both legacy 2025-11-25 and stateless 2026-07-28).
 * - Verifies that the visible link UI exposes all owner-issued OAuth credentials
 *   (`client_id`, `client_secret`, one-time `code`, and endpoint) without leaking
 *   any secret into URL/storage or logs.
 * - Never touches live data, real services, or real callback/auth pages, and
 *   never logs codes, tokens, client secrets, verifiers, or keys.
 *
 * Usage:
 *   PEERS_PLAYWRIGHT=/path/to/playwright PEERS_ROOMS_ASSETS=source node scripts/rooms-connector-journey.mjs
 *   ROOMS_BROWSER=webkit PEERS_ROOMS_ASSETS=source node scripts/rooms-connector-journey.mjs
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listenExchange, sendEnvelope as postFrame } from "../src/vault/assistant-ipc.ts";
import { CALLBACKS, CONSENT_COOKIE, signedRequest } from "../src/vault/assistant-wire.ts";
import { fixture, playwright } from "./rooms-fixture.mjs";

const CONNECTOR_ORIGIN = "https://connector.example.test";
const CONNECTOR_ENDPOINT = `${CONNECTOR_ORIGIN}/mcp`;
const ENGINE = process.env.ROOMS_BROWSER || "chromium";
const ASSETS_MODE = process.env.PEERS_ROOMS_ASSETS || "default";

const MD_PATH = "Inbox/Connector notes.md";
const MD_INITIAL = [
  "# Connector notes",
  "",
  "Notes for the outside assistant check.",
  "",
  "- [ ] Check connector checklist",
  "",
].join("\n");

const ORG_PATH = "Inbox/Connector tasks.org";
const ORG_INITIAL = [
  "#+TITLE: Connector tasks",
  "",
  "* NEXT Review weekly plan",
  "SCHEDULED: <2026-12-14 Mon> DEADLINE: <2026-12-18 Fri>",
  "Keep deadline intact during reschedule.",
  "",
  "* Notes",
  "- [ ] Confirm mobile spacing",
  "",
].join("\n");

const deadline = setTimeout(() => {
  console.error("Connector journey probe exceeded 180 seconds");
  process.exit(1);
}, 180_000);
deadline.unref();

const secrets = new Set();
const results = [];
const pageErrors = [];
const serverErrors = [];
const forbiddenNavs = [];

function rememberSecret(value) {
  if (typeof value === "string" && value.length >= 6) {
    secrets.add(value);
    const compact = value.replace(/[- ]/g, "");
    if (compact.length >= 6) secrets.add(compact);
  }
}

function sanitize(text) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (s) out = out.split(s).join("[redacted]");
  }
  return out
    .replace(/\b[A-F0-9]{4}(?:-[A-F0-9]{4}){5}\b/g, "[redacted-code]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, "Bearer [redacted]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [redacted]");
}

async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    const msg = sanitize(err?.message ?? err).split("\n")[0];
    results.push(["✖", name, msg]);
    console.log(`  ✖ ${name}: ${msg}`);
    if (process.env.DEBUG_ROOMS && err?.stack) {
      console.log(sanitize(err.stack));
    }
  }
}

function attachWatches(page, label) {
  page.on("pageerror", (err) => pageErrors.push(`${label}: ${sanitize(err.message)}`));
  page.on("response", (res) => {
    if (res.status() >= 500) {
      serverErrors.push(`${label}: ${res.status()} ${res.url()}`);
    }
  });
  page.on("request", (req) => {
    const url = req.url();
    if (/connector\.example\.test|claude\.ai|cursor\.com/i.test(url)) {
      forbiddenNavs.push(`${label}: ${url}`);
    }
  });
}

function createBridgeClient(socket, clock, privateKey) {
  let rpcId = 1;

  const sendEnvelope = (envelope) => postFrame(socket, envelope);

  async function relay(method, target, { headers = {}, body = "", service } = {}) {
    const req = service === undefined
      ? { method, target, headers, body }
      : { service, method, target, headers, body };
    const envelope = signedRequest(
      req,
      CONNECTOR_ORIGIN,
      privateKey,
      clock.now().getTime(),
    );
    const { httpStatus, json } = await sendEnvelope(envelope);
    assert.equal(httpStatus, 200, `bridge HTTP status for ${method} ${target} (got ${httpStatus})`);
    assert.ok(json && typeof json.status === "number", `bridge returned valid RelayReply for ${method} ${target}`);
    return json;
  }

  function tokenAuth(clientId, clientSecret, authMethod) {
    if (authMethod === "basic") {
      const encoded = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
      rememberSecret(encoded);
      return {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${encoded}`,
        },
        extraParams: {},
      };
    }
    return {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      extraParams: { client_id: clientId, client_secret: clientSecret },
    };
  }

  async function completeOAuth(client, { clientId, clientSecret, code: linkCode }, { authMethod = "basic" } = {}) {
    const callback = CALLBACKS[client];
    assert.ok(callback, `known callback for ${client}`);
    assert.equal(typeof clientId, "string", `${client} has owner-issued client_id`);
    assert.equal(typeof clientSecret, "string", `${client} has owner-issued client_secret`);
    rememberSecret(linkCode);
    rememberSecret(clientSecret);

    // PKCE S256 authorization screen fetch (processed in-memory, never opened in browser).
    const verifier = randomBytes(32).toString("base64url");
    rememberSecret(verifier);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const authQuery = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callback,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      resource: CONNECTOR_ENDPOINT,
      scope: "peers",
    });
    const screen = await relay("GET", `/authorize?${authQuery.toString()}`);
    assert.equal(screen.status, 200, `${client} GET /authorize status`);
    assert.equal(screen.headers?.["content-type"], "text/html; charset=utf-8");
    const setCookie = screen.headers?.["set-cookie"] ?? "";
    const consentPair = setCookie.split(";")[0]?.trim() ?? "";
    assert.ok(consentPair.startsWith(`${CONSENT_COOKIE}=`), `${client} consent cookie set`);
    rememberSecret(consentPair.slice(CONSENT_COOKIE.length + 1));

    const flowMatch = /name="flow"\s+value="([^"]+)"/.exec(String(screen.body ?? ""));
    assert.ok(flowMatch?.[1], `${client} consent form contains hidden flow key`);
    const flow = flowMatch[1];
    rememberSecret(flow);

    // Submit owner-issued single-use link code on consent endpoint.
    const approved = await relay("POST", "/authorize", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: CONNECTOR_ORIGIN,
        cookie: consentPair,
      },
      body: new URLSearchParams({ flow, link: linkCode, decision: "link" }).toString(),
    });
    assert.equal(approved.status, 303, `${client} POST /authorize redirect status`);
    const loc = new URL(String(approved.headers?.location ?? ""));
    assert.equal(`${loc.origin}${loc.pathname}`, callback, `${client} redirect targets exact callback`);
    assert.equal(loc.searchParams.get("state"), state, `${client} redirect preserves state`);
    assert.equal(loc.searchParams.get("iss"), CONNECTOR_ORIGIN, `${client} redirect includes issuer`);
    const authCode = loc.searchParams.get("code");
    assert.ok(authCode, `${client} redirect carries authorization code`);
    rememberSecret(authCode);

    // Exchange authorization code + PKCE verifier + confidential client credentials.
    const auth = tokenAuth(clientId, clientSecret, authMethod);
    const tok = await relay("POST", "/token", {
      service: client,
      headers: auth.headers,
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: callback,
        code_verifier: verifier,
        resource: CONNECTOR_ENDPOINT,
        scope: "peers",
        ...auth.extraParams,
      }).toString(),
    });
    assert.equal(tok.status, 200, `${client} POST /token status`);
    assert.equal(tok.body?.token_type, "Bearer");
    assert.equal(tok.body?.scope, "peers");
    assert.equal(typeof tok.body?.access_token, "string");
    assert.equal(typeof tok.body?.refresh_token, "string");
    rememberSecret(tok.body.access_token);
    rememberSecret(tok.body.refresh_token);

    return {
      client,
      clientId,
      clientSecret,
      authMethod,
      accessToken: tok.body.access_token,
      refreshToken: tok.body.refresh_token,
    };
  }

  async function refreshTokens(session) {
    const auth = tokenAuth(session.clientId, session.clientSecret, session.authMethod);
    const res = await relay("POST", "/token", {
      service: session.client,
      headers: auth.headers,
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        resource: CONNECTOR_ENDPOINT,
        scope: "peers",
        ...auth.extraParams,
      }).toString(),
    });
    if (res.status === 200) {
      rememberSecret(res.body?.access_token);
      rememberSecret(res.body?.refresh_token);
    }
    return res;
  }

  async function mcp(sessionOrToken, method, params, { version = "2025-11-25", notification = false, service } = {}) {
    const accessToken = typeof sessionOrToken === "string" ? sessionOrToken : sessionOrToken.accessToken;
    const svc = service ?? (typeof sessionOrToken === "string" ? undefined : sessionOrToken.client);
    const payload = {
      jsonrpc: "2.0",
      ...(notification ? {} : { id: rpcId++ }),
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return relay("POST", "/mcp", {
      service: svc,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${accessToken}`,
        "mcp-protocol-version": version,
      },
      body: JSON.stringify(payload),
    });
  }

  async function mcpTool(sessionOrToken, name, args = {}, opts = {}) {
    return mcp(sessionOrToken, "tools/call", { name, arguments: args }, opts);
  }

  return { sendEnvelope, relay, completeOAuth, refreshTokens, mcp, mcpTool };
}

async function openDesktopSettingsConnections(page) {
  await page.locator(".app-rail .ar-settings").waitFor({ state: "visible", timeout: 10_000 });
  await page.locator(".app-rail .ar-settings").click();
  await page.locator(".rooms-settings").waitFor({ state: "visible", timeout: 10_000 });
  const row = page.locator('.rooms-settings-row[data-section="connections"]');
  await row.waitFor({ state: "visible", timeout: 10_000 });
  await row.click();
  const pane = page.locator("#settings-connections");
  await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });
  return pane;
}

async function openPhoneSettingsConnections(page) {
  const settingsBtn = page.locator('.room-tools button[data-focus="home:settings"]');
  await settingsBtn.waitFor({ state: "visible", timeout: 10_000 });
  await settingsBtn.click();
  const settings = page.locator(".rooms-settings");
  await settings.waitFor({ state: "visible", timeout: 10_000 });
  const openSection = await settings.getAttribute("data-open");
  if (openSection !== "connections") {
    const row = page.locator('.rooms-settings-row[data-section="connections"]');
    await row.waitFor({ state: "visible", timeout: 10_000 });
    await row.click();
  }
  const pane = page.locator("#settings-connections");
  await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });
  return pane;
}

async function returnPhoneSettingsConnectionsToHome(page) {
  // Phone Settings uses a two-level drill-down: section -> Settings index -> Home.
  const settingsBack = page.locator(".rooms-settings-back");
  await settingsBack.waitFor({ state: "visible", timeout: 8_000 });
  await settingsBack.click();
  const headBack = page.locator(".page-head .head-back-btn");
  await headBack.waitFor({ state: "visible", timeout: 8_000 });
  await headBack.click();
  await page.locator(".rooms-home").waitFor({ state: "visible", timeout: 10_000 });
}

async function verifyConnectionsStylesLoaded(page) {
  const styles = await page.evaluate(() => {
    const pane = document.querySelector("#settings-connections");
    const toolbar = document.querySelector("#settings-connections .conn-toolbar");
    return {
      rooms: document.documentElement.dataset.rooms ?? "",
      paneDisplay: pane ? getComputedStyle(pane).display : "",
      toolbarDisplay: toolbar ? getComputedStyle(toolbar).display : "",
    };
  });
  assert.ok(styles.rooms.includes("account"), `Rooms account feature active (got "${styles.rooms}")`);
  assert.equal(styles.paneDisplay, "flex", "rooms-connections CSS loaded without injection (pane)");
  assert.equal(styles.toolbarDisplay, "flex", "rooms-connections CSS loaded without injection (toolbar)");
}

async function assertPhoneLayoutClean(page, scopeSelector, label) {
  const check = await page.evaluate((sel) => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const root = document.querySelector(sel);
    const smallButtons = root
      ? [...root.querySelectorAll(".conn-btn")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.height < 43.5;
          })
          .map((el) => `${el.textContent?.trim()}:${Math.round(el.getBoundingClientRect().height)}px`)
      : [];
    return { overflow, smallButtons };
  }, scopeSelector);
  assert.ok(check.overflow <= 1, `${label}: horizontal overflow ${check.overflow}px`);
  assert.deepEqual(check.smallButtons, [], `${label}: buttons below 44px (${check.smallButtons.join(", ")})`);
}

async function createLinkInUi(page, pane, { clientLabel, label, daysLabel, limitLabel }) {
  await pane.getByRole("button", { name: "Link assistant" }).click();
  const modal = page.locator('[data-conn-modal="link"]');
  await modal.waitFor({ state: "visible", timeout: 8_000 });
  await modal.getByRole("radio", { name: clientLabel }).click();
  const modalText = await modal.innerText();
  if (clientLabel === "Claude") {
    assert.match(modalText, /other Claude sessions.*Duet/i);
  } else {
    assert.match(modalText, /other Grok bots/i);
  }
  await modal.getByLabel("Account label").fill(label);
  if (daysLabel) await modal.getByRole("button", { name: daysLabel }).click();
  if (limitLabel) await modal.getByRole("button", { name: limitLabel }).click();
  await modal.getByRole("button", { name: "Create one-time code" }).click();

  const secretCard = pane.locator('[data-conn-link-code="active"]');
  await secretCard.waitFor({ state: "visible", timeout: 8_000 });

  const endpointBlock = secretCard.locator(".conn-copy-block").filter({ hasText: "Remote MCP connector address" });
  const endpointText = (await endpointBlock.locator(".conn-endpoint").innerText()).trim();
  assert.equal(endpointText, CONNECTOR_ENDPOINT, "link card displays configured connector endpoint");

  const clientIdBlock = secretCard.locator(".conn-copy-block").filter({ hasText: "Client ID" });
  const clientId = (await clientIdBlock.locator(".conn-endpoint").innerText()).trim();
  assert.ok(clientId.length >= 16, "link card displays owner-issued OAuth client_id");

  const secretBlock = secretCard.locator(".conn-copy-block").filter({ hasText: "Client secret" });
  const secretEl = secretBlock.locator(".conn-endpoint");
  assert.equal((await secretEl.innerText()).trim(), "••••••••••••", "client_secret starts masked");
  const revealBtn = secretBlock.getByRole("button", { name: "Reveal client secret" });
  await revealBtn.click();
  const clientSecret = (await secretEl.innerText()).trim();
  assert.ok(clientSecret.length >= 32 && !clientSecret.includes("•"), "client_secret reveals on explicit owner click");
  rememberSecret(clientSecret);
  await revealBtn.click();
  assert.equal((await secretEl.innerText()).trim(), "••••••••••••", "client_secret re-masks cleanly");

  const uiCode = (await secretCard.locator('[data-conn-secret-code="1"]').innerText()).trim();
  assert.ok(uiCode.length >= 16, "link card displays issued one-time code");
  rememberSecret(uiCode);

  const cardText = await secretCard.innerText();
  assert.doesNotMatch(
    cardText,
    /automatic OAuth registration|no client secret is needed/i,
    "UI instructions reflect confidential OAuth client flow",
  );
  if (clientLabel === "Claude") {
    assert.match(cardText, /Your own OAuth client/i);
  } else {
    assert.match(cardText, /pre-registered client/i);
  }

  // Contract #34/#35: neither one-time code nor client_secret may enter URL or browser storage.
  const leaked = await page.evaluate((values) => {
    const hay = [location.href, ...Object.values(localStorage), ...Object.values(sessionStorage)].join(" ");
    return values.some((v) => v && (hay.includes(v) || hay.includes(v.replace(/[- ]/g, ""))));
  }, [uiCode, clientSecret]);
  assert.equal(leaked, false, "issued link secrets never enter URL or browser storage");

  return {
    clientId,
    clientSecret,
    code: uiCode,
  };
}

const keyPair = generateKeyPairSync("ed25519");
const publicKeyBase64 = keyPair.publicKey.export({ format: "der", type: "spki" }).toString("base64");

const browser = await playwright()[ENGINE].launch();
let fx, listener;

try {
  fx = await fixture({
    assistantExchange: true,
    states: "",
    prepare(vault) {
      // Supply stateDir/assistant-bridge.json BEFORE VaultApp.open runs.
      const stateDir = join(dirname(vault), "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const bridgeFile = join(stateDir, "assistant-bridge.json");
      writeFileSync(
        bridgeFile,
        JSON.stringify({ origin: CONNECTOR_ORIGIN, public_key: publicKeyBase64 }),
        { mode: 0o600 },
      );
      chmodSync(bridgeFile, 0o600);

      // Seed simple Inbox whole notes (.md and .org) with open tasks.
      writeFileSync(join(vault, MD_PATH), MD_INITIAL);
      writeFileSync(join(vault, ORG_PATH), ORG_INITIAL);
    },
  });

  const socket = join(dirname(fx.vault), "exchange.sock");
  listener = await listenExchange(fx.app.assistants.bridge, socket);
  const bridge = createBridgeClient(socket, fx.clock, keyPair.privateKey);
  const mdFile = join(fx.vault, MD_PATH);
  const orgFile = join(fx.vault, ORG_PATH);

  // Mark both seeded Inbox notes unseen so we can prove reads, proposals and
  // reviews never mark notes seen (Contract #35).
  fx.app.db.prepare("DELETE FROM vault_user_seen WHERE path IN (?, ?)").run(MD_PATH, ORG_PATH);
  fx.app.db.prepare("DELETE FROM vault_seen WHERE path IN (?, ?)").run(MD_PATH, ORG_PATH);

  await step("bridge config loaded before VaultApp.open; discovery disables public registration and tampered/replayed envelopes are rejected (#34)", async () => {
    assert.ok(fx.app.assistants.bridge, "AssistantBridge active after opening VaultApp");
    assert.equal(fx.app.assistants.store.endpoint, CONNECTOR_ENDPOINT);

    const prm = await bridge.relay("GET", "/.well-known/oauth-protected-resource/mcp");
    assert.equal(prm.status, 200);
    assert.equal(prm.body?.resource, CONNECTOR_ENDPOINT);
    assert.deepEqual(prm.body?.authorization_servers, [CONNECTOR_ORIGIN]);

    const asMeta = await bridge.relay("GET", "/.well-known/oauth-authorization-server");
    assert.equal(asMeta.status, 200);
    assert.equal(asMeta.body?.issuer, CONNECTOR_ORIGIN);
    assert.equal(asMeta.body?.registration_endpoint, undefined, "public OAuth DCR disabled (#34)");
    assert.deepEqual(asMeta.body?.token_endpoint_auth_methods_supported, ["client_secret_basic", "client_secret_post"]);
    assert.deepEqual(asMeta.body?.code_challenge_methods_supported, ["S256"]);

    // Public /register route is rejected at the bridge boundary (#34).
    const regEnv = signedRequest(
      {
        method: "POST",
        target: "/register",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [CALLBACKS.claude] }),
      },
      CONNECTOR_ORIGIN,
      keyPair.privateKey,
      fx.clock.now().getTime(),
    );
    const regAttempt = await bridge.sendEnvelope(regEnv);
    assert.equal(regAttempt.httpStatus, 403, "public /register route rejected by bridge");

    // Replayed nonce must be rejected (403).
    const replayEnv = signedRequest(
      { method: "GET", target: "/.well-known/oauth-authorization-server", headers: {}, body: "" },
      CONNECTOR_ORIGIN,
      keyPair.privateKey,
      fx.clock.now().getTime(),
    );
    const first = await bridge.sendEnvelope(replayEnv);
    assert.equal(first.httpStatus, 200);
    const replay = await bridge.sendEnvelope(replayEnv);
    assert.equal(replay.httpStatus, 403, "replayed bridge nonce rejected");

    // Tampered signature must be rejected (403).
    const badSigEnv = signedRequest(
      { method: "GET", target: "/.well-known/oauth-authorization-server", headers: {}, body: "" },
      CONNECTOR_ORIGIN,
      keyPair.privateKey,
      fx.clock.now().getTime(),
    );
    const flipped = (badSigEnv.signature[0] === "A" ? "B" : "A") + badSigEnv.signature.slice(1);
    const tampered = await bridge.sendEnvelope({ ...badSigEnv, signature: flipped });
    assert.equal(tampered.httpStatus, 403, "tampered bridge signature rejected");
  });

  // =========================================================================
  // JOURNEY 1 — DESKTOP (1280x900) · CLAUDE · Inbox/Connector notes.md
  // =========================================================================
  {
    const { page, ctx } = await fx.connect(browser, {
      width: 1280,
      height: 900,
      rooms: "all",
      hash: "#/today",
    });
    attachWatches(page, "desktop");

    let claudeLink;
    let claudeSession;
    let claudeCard;
    let claudeSpace;
    let claudeProposalId;

    try {
      await step("Desktop (Claude): owner opens Settings → Connections via UI, creates link, OAuth PKCE + client_secret_basic succeeds with zero shares", async () => {
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: 15_000 });
        const pane = await openDesktopSettingsConnections(page);
        await verifyConnectionsStylesLoaded(page);
        assert.match(await pane.innerText(), /No outside assistants connected/);

        claudeLink = await createLinkInUi(page, pane, {
          clientLabel: "Claude",
          label: "Desktop Claude",
          daysLabel: "7 days",
          limitLabel: "100/day",
        });

        // Simulate Claude OAuth PKCE S256 consent + confidential client exchange (Basic auth).
        claudeSession = await bridge.completeOAuth("claude", claudeLink, { authMethod: "basic" });

        // MCP handshake + verify cross-provider mismatch denied, zero initial shares, read-only toolset (#34, #35).
        const wrongService = await bridge.mcp(claudeSession, "tools/list", {}, { service: "grok" });
        assert.equal(wrongService.status, 401, "Claude token rejected on Grok provider network (#34)");

        const init = await bridge.mcp(claudeSession, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "claude-probe", version: "1.0" },
        });
        assert.equal(init.status, 200);
        assert.equal(init.body?.result?.protocolVersion, "2025-11-25");

        const notif = await bridge.mcp(claudeSession, "notifications/initialized", {}, { notification: true });
        assert.equal(notif.status, 202);

        const listedTools = await bridge.mcp(claudeSession, "tools/list", {});
        assert.equal(listedTools.status, 200);
        const toolNames = (listedTools.body?.result?.tools ?? []).map((t) => t.name);
        assert.deepEqual(toolNames, [
          "peers_list_spaces",
          "peers_search",
          "peers_read",
          "peers_list_tasks",
        ]);

        const emptySpaces = await bridge.mcpTool(claudeSession, "peers_list_spaces");
        assert.equal(emptySpaces.status, 200);
        assert.equal(emptySpaces.body?.result?.isError, false);
        assert.deepEqual(emptySpaces.body?.result?.structuredContent?.spaces, []);

        // Refresh UI via visible Refresh button: secret card clears & Claude shows Connected.
        await pane.getByRole("button", { name: "Refresh" }).click();
        claudeCard = pane.locator(".conn-card").filter({ hasText: "Desktop Claude" });
        await claudeCard.waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(() => {
          const card = [...document.querySelectorAll("#settings-connections .conn-card")]
            .find((el) => el.textContent?.includes("Desktop Claude"));
          return Boolean(card && card.classList.contains("is-linked"));
        }, null, { timeout: 10_000 });
        assert.equal(await pane.locator('[data-conn-link-code="active"]').count(), 0, "link code cleared once linked");
      });

      await step("Desktop (Claude): owner shares Inbox/Connector notes.md read-only; MCP reads/searches but cannot propose", async () => {
        await claudeCard.getByRole("button", { name: "Share a note" }).click();
        const modal = page.locator('[data-conn-modal="share"]');
        await modal.waitFor({ state: "visible", timeout: 8_000 });

        await modal.getByLabel("Filter vault notes").fill("Connector notes");
        const option = modal.locator(`[data-share-path="${MD_PATH}"]`);
        await option.waitFor({ state: "visible", timeout: 8_000 });
        await option.click();

        await modal.locator(".conn-preview-text").waitFor({ state: "visible", timeout: 8_000 });
        const previewText = await modal.locator(".conn-preview-text").innerText();
        assert.match(previewText, /Notes for the outside assistant check\./);
        assert.match(await modal.innerText(), /Check connector checklist/);

        await modal.getByLabel("Public label").fill("Release checklist");
        // Read-only by default (#35).
        assert.equal(await modal.getByLabel(/Allow capture proposals/).isChecked(), false);
        assert.equal(await modal.getByLabel(/Allow task change proposals/).isChecked(), false);

        await modal.getByRole("button", { name: "Share this preview" }).click();
        await modal.waitFor({ state: "detached", timeout: 8_000 });

        const shareRow = claudeCard.locator(".conn-share-row").filter({ hasText: MD_PATH });
        await shareRow.waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await shareRow.innerText(), /Current/);
        assert.match(await shareRow.innerText(), /Read only/);

        // MCP verifies read-only access and absence of proposal tools.
        const toolsRes = await bridge.mcp(claudeSession, "tools/list", {});
        const names = (toolsRes.body?.result?.tools ?? []).map((t) => t.name);
        assert.equal(names.includes("peers_propose_capture"), false, "capture tool hidden on read-only share");
        assert.equal(names.includes("peers_propose_task_change"), false, "task-change tool hidden on read-only share");

        const spacesRes = await bridge.mcpTool(claudeSession, "peers_list_spaces");
        const spaces = spacesRes.body?.result?.structuredContent?.spaces ?? [];
        assert.equal(spaces.length, 1);
        assert.equal(spaces[0].label, "Release checklist");
        assert.equal(spacesRes.body.result.structuredContent.time_zone, undefined);
        assert.equal(spaces[0].capture, false);
        assert.equal(spaces[0].changes, false);

        const readRes = await bridge.mcpTool(claudeSession, "peers_read", {
          space_id: spaces[0].space_id,
        });
        assert.equal(readRes.body?.result?.isError, false);
        const readLines = (readRes.body?.result?.structuredContent?.items ?? []).map((i) => i.text).join("\n");
        assert.match(readLines, /Notes for the outside assistant check\./);

        // Unshared vault content must never appear in search (#33).
        const secretSearch = await bridge.mcpTool(claudeSession, "peers_search", {
          query: "Website Relaunch",
        });
        assert.equal(secretSearch.body?.result?.structuredContent?.total, 0);

        const hitSearch = await bridge.mcpTool(claudeSession, "peers_search", {
          query: "assistant check",
        });
        assert.equal(hitSearch.body?.result?.structuredContent?.total, 1);

        // Direct attempt to invoke unavailable capture tool is rejected (#34).
        const deniedCap = await bridge.mcpTool(claudeSession, "peers_propose_capture", {
          space_id: spaces[0].space_id,
          revision: spaces[0].revision,
          kind: "task",
          text: "Should be denied",
          request_id: "req_denied_ro_01",
        });
        assert.equal(deniedCap.body?.error?.code, -32602);
      });

      await step("Desktop (Claude): owner enables capture + task changes via UI; Claude proposes capture (idempotent)", async () => {
        const shareRow = claudeCard.locator(".conn-share-row").filter({ hasText: MD_PATH });
        await shareRow.getByRole("button", { name: "Update share" }).click();
        const modal = page.locator('[data-conn-modal="share"]');
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        await modal.locator(".conn-preview-text").waitFor({ state: "visible", timeout: 8_000 });

        await modal.getByLabel(/Allow capture proposals/).check();
        await page.waitForFunction(() => {
          const cb = [...document.querySelectorAll('[data-conn-modal="share"] input[type="checkbox"]')][0];
          return Boolean(cb && cb.checked);
        }, null, { timeout: 5_000 });
        await modal.getByLabel(/Allow task change proposals/).check();
        await modal.getByRole("button", { name: "Share this preview" }).click();

        const confirm = page.locator(".modal").filter({ hasText: "Replace existing share?" }).last();
        await confirm.waitFor({ state: "visible", timeout: 5_000 });
        await confirm.getByRole("button", { name: "Replace share" }).click();
        await modal.waitFor({ state: "detached", timeout: 8_000 });

        await page.waitForFunction((p) => {
          const rows = [...document.querySelectorAll("#settings-connections .conn-share-row")];
          return rows.some((r) => r.textContent?.includes(p) && r.textContent?.includes("Capture") && r.textContent?.includes("Task changes"));
        }, MD_PATH, { timeout: 8_000 });

        // Claude discovers capture & task change tools and submits a task capture.
        const toolsRes = await bridge.mcp(claudeSession, "tools/list", {});
        const names = (toolsRes.body?.result?.tools ?? []).map((t) => t.name);
        assert.ok(names.includes("peers_propose_capture"));
        assert.ok(names.includes("peers_propose_task_change"));
        assert.ok(names.includes("peers_proposal_status"));

        const spacesRes = await bridge.mcpTool(claudeSession, "peers_list_spaces");
        claudeSpace = spacesRes.body?.result?.structuredContent?.spaces?.[0];
        assert.ok(claudeSpace && claudeSpace.capture && claudeSpace.changes);

        const capArgs = {
          space_id: claudeSpace.space_id,
          revision: claudeSpace.revision,
          kind: "task",
          text: "Review launch checklist on phone",
          reason: "Spotted during inbox review",
          request_id: "req_claude_cap_01",
        };
        const proposed = await bridge.mcpTool(claudeSession, "peers_propose_capture", capArgs);
        assert.equal(proposed.body?.result?.isError, false);
        claudeProposalId = proposed.body?.result?.structuredContent?.proposal_id;
        assert.equal(typeof claudeProposalId, "string");
        assert.equal(proposed.body?.result?.structuredContent?.state, "pending");

        // Idempotent replay with identical request_id + payload returns same proposal (#35).
        const replay = await bridge.mcpTool(claudeSession, "peers_propose_capture", capArgs);
        assert.equal(replay.body?.result?.structuredContent?.proposal_id, claudeProposalId);

        // Vault file must remain untouched until owner approves (#35).
        assert.equal(readFileSync(mdFile, "utf8"), MD_INITIAL);
      });

      await step("Desktop (Claude): proposed capture appears on Home; owner edits draft, previews, approves; exact file written", async () => {
        await page.locator('.app-rail button[data-nav="home"]').click();
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: 10_000 });

        const homeGroup = page.locator("[data-conn-home-reviews]");
        await homeGroup.waitFor({ state: "visible", timeout: 10_000 });
        const row = homeGroup.locator(`[data-proposal-id="${claudeProposalId}"]`);
        await row.waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await row.innerText(), /Add task: Review launch checklist on phone/);

        await row.click();
        const modal = page.locator('[data-conn-modal="review"]');
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        await modal.locator(".conn-diff-grid").waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await modal.innerText(), /Spotted during inbox review/);
        // Contract #35: share preview, MCP reads/search/proposal and review never mark the note seen.
        assert.equal(fx.app.files.seenHash(MD_PATH, fx.app.primaryOwnerId), undefined, "MD note stays unseen through reads, proposal and review");

        // Owner edits the draft privately and previews before Apply becomes available.
        await modal.getByRole("button", { name: "Edit draft" }).click();
        assert.equal(await modal.getByRole("button", { name: "Apply this edit" }).count(), 0);
        await modal.getByLabel("Revised task text").fill("Review launch checklist on phone and tablet");
        await modal.getByRole("button", { name: "Preview edit" }).click();
        await modal.locator(".conn-original").waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await modal.innerText(), /Review launch checklist on phone and tablet/);
        assert.match(await modal.innerText(), /Original suggestion/);

        await modal.getByRole("button", { name: "Apply this edit" }).click();
        await page.waitForFunction(() =>
          document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Saved with owner edits"),
        null, { timeout: 10_000 });

        // Exact resulting file on disk.
        const expectedAfter = [
          "# Connector notes",
          "",
          "Notes for the outside assistant check.",
          "",
          "- [ ] Check connector checklist",
          "- [ ] Review launch checklist on phone and tablet",
          "",
        ].join("\n");
        assert.equal(readFileSync(mdFile, "utf8"), expectedAfter);

        // Receipt to assistant reports saved+edited without leaking owner's revised text (#35).
        const statusRes = await bridge.mcpTool(claudeSession, "peers_proposal_status", {
          proposal_id: claudeProposalId,
        });
        assert.equal(statusRes.body?.result?.structuredContent?.state, "saved");
        assert.equal(statusRes.body?.result?.structuredContent?.edited, true);
        assert.equal(JSON.stringify(statusRes.body).includes("and tablet"), false, "owner edit text never returned to assistant");

        // Share is now stale/paused for Claude (#33, #35).
        const staleSpaces = await bridge.mcpTool(claudeSession, "peers_list_spaces");
        assert.deepEqual(staleSpaces.body?.result?.structuredContent?.spaces, []);
        const staleRead = await bridge.mcpTool(claudeSession, "peers_read", {
          space_id: claudeSpace.space_id,
        });
        assert.equal(staleRead.body?.result?.isError, true, "stale share read rejected after edit");
      });

      await step("Desktop (Claude): stale status shown in Settings, guarded Undo restores exact file, Revoke denies token", async () => {
        // Navigate straight from review receipt into Settings → Connections via visible button.
        const modal = page.locator('[data-conn-modal="review"]');
        await modal.getByRole("button", { name: "Review sharing" }).click();
        const pane = page.locator("#settings-connections");
        await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });

        claudeCard = pane.locator(".conn-card").filter({ hasText: "Desktop Claude" });
        await claudeCard.waitFor({ state: "visible", timeout: 10_000 });
        const staleRow = claudeCard.locator(".conn-share-row.is-outdated").filter({ hasText: MD_PATH });
        await staleRow.waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await staleRow.innerText(), /Paused — note changed/);

        // Guarded Undo from Settings → Recent proposals restores exact original file.
        const proposalRow = pane.locator(`[data-proposal-id="${claudeProposalId}"]`);
        await proposalRow.waitFor({ state: "visible", timeout: 8_000 });
        await proposalRow.getByRole("button", { name: "Undo" }).click();
        const undoDialog = page.locator(".modal").filter({ hasText: "Undo this saved edit?" }).last();
        await undoDialog.waitFor({ state: "visible", timeout: 5_000 });
        await undoDialog.getByRole("button", { name: "Undo edit" }).click();

        await page.waitForFunction((id) =>
          document.querySelector(`[data-proposal-id="${id}"]`)?.textContent?.includes("Reverted"),
        claudeProposalId, { timeout: 10_000 });
        assert.equal(readFileSync(mdFile, "utf8"), MD_INITIAL, "Undo restored exact original bytes");

        const revStatus = await bridge.mcpTool(claudeSession, "peers_proposal_status", {
          proposal_id: claudeProposalId,
        });
        assert.equal(revStatus.body?.result?.structuredContent?.state, "reverted");
        const postUndoSpaces = await bridge.mcpTool(claudeSession, "peers_list_spaces");
        assert.deepEqual(postUndoSpaces.body?.result?.structuredContent?.spaces, [], "share stays paused after Undo");

        // Revoke via UI immediately invalidates bearer, refresh token, and confidential client (#34, #35).
        await claudeCard.getByRole("button", { name: "Revoke" }).click();
        const revokeDialog = page.locator(".modal").filter({ hasText: "Revoke Claude" }).last();
        await revokeDialog.waitFor({ state: "visible", timeout: 5_000 });
        await revokeDialog.getByRole("button", { name: "Revoke" }).click();

        await page.waitForFunction(() =>
          document.querySelector("#settings-connections")?.textContent?.includes("No outside assistants connected"),
        null, { timeout: 10_000 });

        const deniedMcp = await bridge.mcp(claudeSession, "tools/list", {});
        assert.equal(deniedMcp.status, 401, "revoked Claude access token denied on /mcp");
        assert.match(String(deniedMcp.headers?.["www-authenticate"] ?? ""), /^Bearer /);

        const deniedRefresh = await bridge.refreshTokens(claudeSession);
        assert.equal(deniedRefresh.status, 401, "revoked Claude client/refresh token denied on /token");
        assert.equal(deniedRefresh.body?.error, "invalid_client");
      });
    } finally {
      await ctx.close();
    }
  }

  // =========================================================================
  // JOURNEY 2 — PHONE (393x852) · GROK BOT · Inbox/Connector tasks.org
  // =========================================================================
  {
    const { page, ctx } = await fx.connect(browser, {
      width: 393,
      height: 852,
      rooms: "all",
      hash: "#/today",
      isMobile: true,
      hasTouch: true,
    });
    attachWatches(page, "phone");

    let grokLink;
    let grokSession;
    let grokCard;
    let captureProposalId;
    let competingReschedId;
    let editedReschedId;

    try {
      await step("Phone (Grok Bot): owner opens Settings → Connections via phone UI, creates link, OAuth PKCE + client_secret_post + refresh rotation", async () => {
        await page.locator(".rooms-home").waitFor({ state: "visible", timeout: 15_000 });
        const pane = await openPhoneSettingsConnections(page);
        await verifyConnectionsStylesLoaded(page);
        await assertPhoneLayoutClean(page, "#settings-connections", "Phone Settings → Connections");

        grokLink = await createLinkInUi(page, pane, {
          clientLabel: "Grok Bot",
          label: "Phone Grok",
          daysLabel: "14 days",
          limitLabel: "250/day",
        });

        // Simulate Grok Bot OAuth PKCE S256 consent + confidential client exchange (POST auth), then refresh rotation (#34).
        const initialSession = await bridge.completeOAuth("grok", grokLink, { authMethod: "post" });
        const rotated = await bridge.refreshTokens(initialSession);
        assert.equal(rotated.status, 200, "Grok refresh rotation succeeded");
        grokSession = {
          ...initialSession,
          accessToken: rotated.body.access_token,
          refreshToken: rotated.body.refresh_token,
        };

        // Old access token invalidated by refresh rotation (#34).
        const oldDenied = await bridge.mcp(initialSession, "tools/list", {}, { version: "2026-07-28" });
        assert.equal(oldDenied.status, 401, "prior access token rejected after refresh rotation");

        const wrongService = await bridge.mcp(grokSession, "tools/list", {}, { version: "2026-07-28", service: "claude" });
        assert.equal(wrongService.status, 401, "Grok token rejected on Claude provider network (#34)");

        // Stateless 2026-07-28 MCP discovery + empty initial shares (#34, #35).
        const discover = await bridge.mcp(grokSession, "server/discover", {}, { version: "2026-07-28" });
        assert.equal(discover.status, 200);
        assert.equal(discover.body?.result?.resultType, "complete");

        const emptySpaces = await bridge.mcpTool(grokSession, "peers_list_spaces", {}, { version: "2026-07-28" });
        assert.deepEqual(emptySpaces.body?.result?.structuredContent?.spaces, []);

        await pane.getByRole("button", { name: "Refresh" }).click();
        grokCard = pane.locator(".conn-card").filter({ hasText: "Phone Grok" });
        await grokCard.waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction(() => {
          const card = [...document.querySelectorAll("#settings-connections .conn-card")]
            .find((el) => el.textContent?.includes("Phone Grok"));
          return Boolean(card && card.classList.contains("is-linked"));
        }, null, { timeout: 10_000 });
        assert.equal(await pane.locator('[data-conn-link-code="active"]').count(), 0);
      });

      await step("Phone (Grok Bot): owner shares Inbox/Connector tasks.org with capture + task changes; returns to Home before proposals arrive live via SSE", async () => {
        await grokCard.getByRole("button", { name: "Share a note" }).click();
        const modal = page.locator('[data-conn-modal="share"]');
        await modal.waitFor({ state: "visible", timeout: 8_000 });

        await modal.getByLabel("Filter vault notes").fill("Connector tasks");
        const option = modal.locator(`[data-share-path="${ORG_PATH}"]`);
        await option.waitFor({ state: "visible", timeout: 8_000 });
        await option.click();

        await modal.locator(".conn-preview-text").waitFor({ state: "visible", timeout: 8_000 });
        const modalText = await modal.innerText();
        assert.match(modalText, /Review weekly plan/);
        assert.match(modalText, /Scheduled 2026-12-14/);
        assert.match(modalText, /Deadline 2026-12-18/);
        await assertPhoneLayoutClean(page, '[data-conn-modal="share"]', "Phone Share modal");
        await modal.getByLabel("Public label").fill("Weekly checklist");

        await modal.getByLabel(/Allow capture proposals/).check();
        await page.waitForFunction(() => {
          const cb = [...document.querySelectorAll('[data-conn-modal="share"] input[type="checkbox"]')][0];
          return Boolean(cb && cb.checked);
        }, null, { timeout: 5_000 });
        await modal.getByLabel(/Allow task change proposals/).check();
        await modal.getByRole("button", { name: "Share this preview" }).click();
        await modal.waitFor({ state: "detached", timeout: 8_000 });

        const shareRow = grokCard.locator(".conn-share-row").filter({ hasText: ORG_PATH });
        await shareRow.waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await shareRow.innerText(), /Current/);
        assert.match(await shareRow.innerText(), /Capture/);
        assert.match(await shareRow.innerText(), /Task changes/);

        // Return to Home BEFORE Grok proposes so we verify live SSE delivery to Home.
        await returnPhoneSettingsConnectionsToHome(page);
        assert.equal(await page.locator("[data-conn-home-reviews]").count(), 0, "no proposals on Home yet");

        // Grok lists tasks, then proposes a note capture AND a scheduled-date change.
        const tasksRes = await bridge.mcpTool(grokSession, "peers_list_tasks", {}, { version: "2026-07-28" });
        assert.equal(tasksRes.body?.result?.isError, false);
        const tz = tasksRes.body?.result?.structuredContent?.time_zone;
        const tasks = tasksRes.body?.result?.structuredContent?.items ?? [];
        const weekly = tasks.find((t) => t.title === "Review weekly plan");
        assert.ok(weekly, "Org heading task visible to Grok");
        assert.equal(weekly.scheduled, "2026-12-14");
        assert.equal(weekly.deadline, "2026-12-18");

        const capRes = await bridge.mcpTool(grokSession, "peers_propose_capture", {
          space_id: weekly.space_id,
          revision: weekly.revision,
          kind: "note",
          text: "Grok inbox follow-up note",
          reason: "Capture follow-up from Grok",
          request_id: "req_grok_cap_01",
        }, { version: "2026-07-28" });
        assert.equal(capRes.body?.result?.isError, false);
        captureProposalId = capRes.body?.result?.structuredContent?.proposal_id;
        assert.equal(capRes.body?.result?.structuredContent?.state, "pending");

        const reschedRes = await bridge.mcpTool(grokSession, "peers_propose_task_change", {
          task_ref: weekly.task_ref,
          revision: weekly.revision,
          operation: "reschedule",
          field: "scheduled",
          date: "2026-12-16",
          time_zone: tz,
          reason: "Shift review to Wednesday",
          request_id: "req_grok_resched_01",
        }, { version: "2026-07-28" });
        assert.equal(reschedRes.body?.result?.isError, false);
        competingReschedId = reschedRes.body?.result?.structuredContent?.proposal_id;
        assert.equal(reschedRes.body?.result?.structuredContent?.state, "pending");

        // Org file untouched until owner reviews and approves (#35).
        assert.equal(readFileSync(orgFile, "utf8"), ORG_INITIAL);
      });

      await step("Phone (Grok Bot): live SSE Home card approves unedited capture, marks competing reschedule stale, receipt Undo restores exact file", async () => {
        // Pending reviews appear automatically on Home via today.changed SSE (no reload).
        const homeGroup = page.locator("[data-conn-home-reviews]");
        await homeGroup.waitFor({ state: "visible", timeout: 10_000 });
        await page.waitForFunction((id) => Boolean(document.querySelector(`[data-conn-home-reviews] [data-proposal-id="${id}"]`)),
          competingReschedId, { timeout: 10_000 });
        await assertPhoneLayoutClean(page, "[data-conn-home-reviews]", "Phone Home pending reviews");

        await homeGroup.locator(`[data-proposal-id="${captureProposalId}"]`).click();
        const modal = page.locator('[data-conn-modal="review"]');
        await modal.waitFor({ state: "visible", timeout: 8_000 });
        await modal.locator(".conn-diff-grid").waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await modal.innerText(), /1 competing proposal on this note/i);
        await assertPhoneLayoutClean(page, '[data-conn-modal="review"]', "Phone Review modal");
        // Contract #35: share preview, MCP tasks/proposals, Home card and review never mark the note seen.
        assert.equal(fx.app.files.seenHash(ORG_PATH, fx.app.primaryOwnerId), undefined, "Org note stays unseen through reads, proposals and review");

        // Approve capture WITHOUT editing (verifies edited: false receipt + exact file).
        await modal.getByRole("button", { name: "Apply this edit" }).click();
        await page.waitForFunction(() =>
          document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Edit saved in Peers"),
        null, { timeout: 10_000 });

        const expectedCapturedOrg = [
          ORG_INITIAL.trimEnd(),
          "",
          "Grok inbox follow-up note",
          "",
        ].join("\n");
        assert.equal(readFileSync(orgFile, "utf8"), expectedCapturedOrg);

        const capStatus = await bridge.mcpTool(grokSession, "peers_proposal_status", {
          proposal_id: captureProposalId,
        }, { version: "2026-07-28" });
        assert.equal(capStatus.body?.result?.structuredContent?.state, "saved");
        assert.equal(capStatus.body?.result?.structuredContent?.edited, false);

        const staleCompeting = await bridge.mcpTool(grokSession, "peers_proposal_status", {
          proposal_id: competingReschedId,
        }, { version: "2026-07-28" });
        assert.equal(staleCompeting.body?.result?.structuredContent?.state, "outdated");

        const staleSpaces = await bridge.mcpTool(grokSession, "peers_list_spaces", {}, { version: "2026-07-28" });
        assert.deepEqual(staleSpaces.body?.result?.structuredContent?.spaces, []);

        // Guarded Undo directly from the receipt modal restores exact original Org file.
        await modal.getByRole("button", { name: "Undo edit" }).click();
        const undoConfirm = page.locator(".modal").filter({ hasText: "Undo this saved edit?" }).last();
        await undoConfirm.waitFor({ state: "visible", timeout: 5_000 });
        await undoConfirm.getByRole("button", { name: "Undo edit" }).click();

        await page.waitForFunction(() =>
          document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Edit reverted"),
        null, { timeout: 10_000 });
        assert.equal(readFileSync(orgFile, "utf8"), ORG_INITIAL, "Undo restored exact original Org file");

        const revertedStatus = await bridge.mcpTool(grokSession, "peers_proposal_status", {
          proposal_id: captureProposalId,
        }, { version: "2026-07-28" });
        assert.equal(revertedStatus.body?.result?.structuredContent?.state, "reverted");

        await modal.getByRole("button", { name: "Done" }).click();
        await modal.waitFor({ state: "detached", timeout: 8_000 });
        await page.waitForFunction(() => !document.querySelector("[data-conn-home-reviews]"), null, { timeout: 10_000 });
      });

      await step("Phone (Grok Bot): re-share stale note via Review sharing, edit rescheduled date (deadline preserved), Undo conflict guard preserves later edit, Revoke denies token", async () => {
        const pane = await openPhoneSettingsConnections(page);
        grokCard = pane.locator(".conn-card").filter({ hasText: "Phone Grok" });
        await grokCard.waitFor({ state: "visible", timeout: 10_000 });
        const staleRow = grokCard.locator(".conn-share-row.is-outdated").filter({ hasText: ORG_PATH });
        await staleRow.waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await staleRow.innerText(), /Paused — note changed/);

        // Re-share outdated note via visible "Review sharing" button.
        await staleRow.getByRole("button", { name: "Review sharing" }).click();
        const shareModal = page.locator('[data-conn-modal="share"]');
        await shareModal.waitFor({ state: "visible", timeout: 8_000 });
        await shareModal.locator(".conn-preview-text").waitFor({ state: "visible", timeout: 8_000 });
        await shareModal.getByLabel(/Allow task change proposals/).check();
        await shareModal.getByRole("button", { name: "Share this preview" }).click();
        const replaceDialog = page.locator(".modal").filter({ hasText: "Replace existing share?" }).last();
        await replaceDialog.waitFor({ state: "visible", timeout: 5_000 });
        await replaceDialog.getByRole("button", { name: "Replace share" }).click();
        await shareModal.waitFor({ state: "detached", timeout: 8_000 });

        await page.waitForFunction((p) => {
          const rows = [...document.querySelectorAll("#settings-connections .conn-share-row")];
          return rows.some((r) => r.textContent?.includes(p) && r.textContent?.includes("Current") && r.textContent?.includes("Task changes"));
        }, ORG_PATH, { timeout: 8_000 });

        await returnPhoneSettingsConnectionsToHome(page);

        // Grok lists tasks against the fresh revision and proposes rescheduling to 2026-12-16.
        const tasksRes = await bridge.mcpTool(grokSession, "peers_list_tasks", {}, { version: "2026-07-28" });
        const tz = tasksRes.body?.result?.structuredContent?.time_zone;
        const weekly = (tasksRes.body?.result?.structuredContent?.items ?? []).find((t) => t.title === "Review weekly plan");
        assert.ok(weekly);
        const reschedRes = await bridge.mcpTool(grokSession, "peers_propose_task_change", {
          task_ref: weekly.task_ref,
          revision: weekly.revision,
          operation: "reschedule",
          field: "scheduled",
          date: "2026-12-16",
          time_zone: tz,
          reason: "Move review to Wednesday",
          request_id: "req_grok_resched_02",
        }, { version: "2026-07-28" });
        assert.equal(reschedRes.body?.result?.isError, false);
        editedReschedId = reschedRes.body?.result?.structuredContent?.proposal_id;

        const homeGroup = page.locator("[data-conn-home-reviews]");
        await homeGroup.waitFor({ state: "visible", timeout: 10_000 });
        await homeGroup.locator(`[data-proposal-id="${editedReschedId}"]`).click();

        const reviewModal = page.locator('[data-conn-modal="review"]');
        await reviewModal.waitFor({ state: "visible", timeout: 8_000 });
        await reviewModal.locator(".conn-diff-grid").waitFor({ state: "visible", timeout: 8_000 });

        // Edit scheduled date privately to 2026-12-17 while preserving DEADLINE (#33).
        await reviewModal.getByRole("button", { name: "Change date" }).click();
        assert.equal(await reviewModal.getByRole("button", { name: "Apply this edit" }).count(), 0);
        await reviewModal.getByLabel("Scheduled date (YYYY-MM-DD)").fill("2026-12-17");
        await reviewModal.getByRole("button", { name: "Preview edit" }).click();
        await reviewModal.locator(".conn-original").waitFor({ state: "visible", timeout: 8_000 });
        assert.match(await reviewModal.locator(".conn-diff-grid").innerText(), /2026-12-17 Thu/);
        assert.match(await reviewModal.locator(".conn-diff-grid").innerText(), /DEADLINE: <2026-12-18 Fri>/);

        await reviewModal.getByRole("button", { name: "Apply this edit" }).click();
        await page.waitForFunction(() =>
          document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Saved with owner edits"),
        null, { timeout: 10_000 });

        const expectedReschedOrg = ORG_INITIAL.replace(
          "SCHEDULED: <2026-12-14 Mon>",
          "SCHEDULED: <2026-12-17 Thu>",
        );
        assert.equal(readFileSync(orgFile, "utf8"), expectedReschedOrg);

        // Simulate a newer local edit on disk: Guarded Undo must stop and preserve the newer edit (#35).
        const laterLocalEdit = expectedReschedOrg + "Local owner follow-up line.\n";
        // Open the confirmation first: once Peers sees the newer edit it withdraws the button itself.
        await reviewModal.getByRole("button", { name: "Undo edit" }).click();
        const undoConfirm = page.locator(".modal").filter({ hasText: "Undo this saved edit?" }).last();
        await undoConfirm.waitFor({ state: "visible", timeout: 5_000 });
        writeFileSync(orgFile, laterLocalEdit);
        await undoConfirm.getByRole("button", { name: "Undo edit" }).click();
        await page.waitForFunction(() =>
          document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Another edit followed yours"),
        null, { timeout: 10_000 });
        assert.equal(readFileSync(orgFile, "utf8"), laterLocalEdit, "Undo conflict guard preserved later edit");

        // Jump straight to Settings → Connections from receipt and Revoke Grok Bot.
        await reviewModal.getByRole("button", { name: "Review sharing" }).click();
        await pane.locator(".conn-toolbar").waitFor({ state: "visible", timeout: 10_000 });
        grokCard = pane.locator(".conn-card").filter({ hasText: "Phone Grok" });
        await grokCard.waitFor({ state: "visible", timeout: 10_000 });
        await grokCard.getByRole("button", { name: "Revoke" }).click();
        const revokeDialog = page.locator(".modal").filter({ hasText: "Revoke Grok Bot" }).last();
        await revokeDialog.waitFor({ state: "visible", timeout: 5_000 });
        await revokeDialog.getByRole("button", { name: "Revoke" }).click();

        await page.waitForFunction(() =>
          document.querySelector("#settings-connections")?.textContent?.includes("No outside assistants connected"),
        null, { timeout: 10_000 });

        const deniedMcp = await bridge.mcp(grokSession, "tools/list", {}, { version: "2026-07-28" });
        assert.equal(deniedMcp.status, 401, "revoked Grok token denied on /mcp");
        assert.match(String(deniedMcp.headers?.["www-authenticate"] ?? ""), /^Bearer /);

        const deniedRefresh = await bridge.refreshTokens(grokSession);
        assert.equal(deniedRefresh.status, 401, "revoked Grok client/refresh token denied");
        assert.equal(deniedRefresh.body?.error, "invalid_client");
      });
    } finally {
      await ctx.close();
    }
  }

  await step("no agents started (#35), zero page/5xx errors, zero external auth/callback navigations", async () => {
    const runs = fx.app.db.prepare("SELECT count(*) n FROM vault_runs").get().n;
    assert.equal(runs, 0, "connector reads/proposals/reviews never start agent runs");
    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
    assert.deepEqual(serverErrors, [], `unexpected 5xx responses: ${serverErrors.join("; ")}`);
    assert.deepEqual(forbiddenNavs, [], `unexpected external navigations: ${forbiddenNavs.join("; ")}`);
  });
} finally {
  if (listener) await new Promise((resolve) => listener.close(resolve));
  await fx?.close();
  await browser.close();
  clearTimeout(deadline);
}

const failed = results.filter(([mark]) => mark === "✖");
console.log(`\nRooms connector journey (${ENGINE} · ${ASSETS_MODE}): ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
