/** The T3 backend: recorded shapes, model choice, and the embedded server's isolation (ADR 0003). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { deferred, within } from "./timing.ts";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildT3Links, environmentIdFromConfig, fromSummary, modelsFromConfig, selectionFor, stateOf } from "../src/vault/engine.ts";
import { SignIns, type AntigravityAuthBridge } from "../src/vault/signin.ts";
import { loadSettings } from "../src/vault/state.ts";
import type { T3ProviderAuthState, T3ProviderInstallState } from "../src/vault/t3/client.ts";
import { antigravityProfileDir, cleanEnv, T3_PAIRING_SCOPES, T3Runtime, writeProviderSettings } from "../src/vault/t3/runtime.ts";
import { failureMessage, rpcFailure, T3Error, T3Refusal } from "../src/vault/t3/client.ts";

const fixture = (name: string): any => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));

test("a recorded T3 thread maps to a finished conversation; a live update to a working one", () => {
  const shell = fixture("t3-shell.json");
  const done = fromSummary(shell.threads[0]);
  assert.equal(done.state, "idle");
  assert.equal(done.title, "Launch date check");
  assert.equal(done.lastRunAt, "2026-11-06T21:30:34.266Z");
  assert.deepEqual(done.model, { provider: "claude", model: "claude-sonnet-5-5", thinking: "low" });
  assert.equal(done.archived, false);
  // shell updates carry only some fields: the rest is kept from what was known
  const chunk = fixture("t3-chunk.json");
  const running = fromSummary(chunk.values[0].thread, done);
  assert.equal(running.state, "working");
  assert.equal(running.createdAt, done.createdAt);
  assert.deepEqual(running.model, done.model);
});

test("thread states: waiting for approval, failed, and finished", () => {
  assert.equal(stateOf("running", null, null), "working");
  assert.equal(stateOf("completed", { kind: "approval" }, null), "waiting");
  assert.equal(stateOf("failed", null, "boom"), "failed");
  assert.equal(stateOf("interrupted", null, null), "idle");
  assert.equal(stateOf("completed", null, null), "idle");
});

test("models come from the server's config, with each provider's effort option", () => {
  const config = {
    providers: [
      { instanceId: "claudeAgent", enabled: true, status: "ready", models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", isDefault: true, capabilities: { optionDescriptors: [
          { id: "effort", options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "ultrathink" }] }] } },
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", capabilities: { optionDescriptors: [] } }] },
      { instanceId: "codex", enabled: true, status: "warning", message: "update available", models: [
        { slug: "gpt-6-astra", name: "GPT-6-Astra", isDefault: true, capabilities: { optionDescriptors: [
          { id: "reasoningEffort", options: [{ id: "low" }, { id: "xhigh" }, { id: "ultra" }] }] } }] },
      { instanceId: "antigravity", enabled: true, installed: true, status: "ready", auth: { status: "authenticated" }, models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isDefault: true, capabilities: { optionDescriptors: [
          { id: "thought_level", options: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] }] } }] },
      { instanceId: "cursor", enabled: false, models: [] },
    ],
  };
  const { models, providers } = modelsFromConfig({ value: config });
  assert.deepEqual(models.map((m) => m.model), ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-astra", "gemini-4-neon"]);
  assert.deepEqual(models[0]!.efforts.map((e) => e.id), ["low", "medium", "high"], "only the five standard levels");
  assert.deepEqual(models[3]!.efforts.map((e) => e.id), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(providers, [
    { provider: "claude", ready: true },
    { provider: "codex", ready: true, message: "update available" },
    { provider: "antigravity", ready: true },
  ]);

  assert.deepEqual(selectionFor({ provider: "claude", model: "claude-sonnet-5-5", thinking: "low" }, models),
    { instanceId: "claudeAgent", model: "claude-sonnet-5-5", options: [{ id: "effort", value: "low" }] });
  assert.deepEqual(selectionFor({ provider: "codex", thinking: "max" }, models),
    { instanceId: "codex", model: "gpt-6-astra", options: [{ id: "reasoningEffort", value: "low" }] },
    "default model; an effort the model lacks falls back");
  assert.deepEqual(selectionFor({ provider: "antigravity", model: "gemini-4-neon", thinking: "high" }, models),
    { instanceId: "antigravity", model: "gemini-4-neon", options: [{ id: "thought_level", value: "high" }] });
  assert.deepEqual(selectionFor({ provider: "antigravity" }, []),
    { instanceId: "antigravity", model: "antigravity-default" });
  assert.equal(selectionFor({}, []).instanceId, "claudeAgent");

  // Unauthenticated or uninstalled Antigravity must not report ready before sign-in.
  const agyUnauth = modelsFromConfig({
    providers: [{ instanceId: "antigravity", enabled: true, installed: true, status: "warning", auth: { status: "unknown" }, models: [] }],
  });
  assert.deepEqual(agyUnauth.providers, [{ provider: "antigravity", ready: false }]);
  const agyMissing = modelsFromConfig({
    providers: [{ instanceId: "antigravity", enabled: true, installed: false, status: "ready", auth: { status: "authenticated" }, models: [] }],
  });
  assert.deepEqual(agyMissing.providers, [{ provider: "antigravity", ready: false }]);
});

test("the embedded T3 gets a clean environment and the bots' own config folders", () => {
  const env = cleanEnv({
    PATH: "/usr/bin", HOME: "/Users/x", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", T3CODE_HOME: "/owner",
    AI_AGENT: "claude", ANTHROPIC_API_KEY: "secret", OPENAI_API_KEY: "secret", CODEX_HOME: "/owner/.codex",
    GEMINI_API_KEY: "secret", GOOGLE_API_KEY: "secret", GEMINI_HOME: "/owner/.gemini", AGY_ACP_FORCE_FILE_STORAGE: "1",
  }, { T3CODE_HOME: "/bots" });
  assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/Users/x", T3CODE_HOME: "/bots" });

  const base = mkdtempSync(join(tmpdir(), "peers-t3-"));
  try {
    mkdirSync(join(base, "userdata"));
    writeFileSync(join(base, "userdata", "settings.json"), JSON.stringify({
      theme: "dark",
      providerInstances: {
        cursor: { enabled: false },
        antigravity: { driver: "antigravity", enabled: false, config: { binaryPath: "/usr/local/bin/agy" } },
      },
    }));
    writeProviderSettings(base, { claude: "/homes/claude", codex: "/homes/codex" });
    const s = JSON.parse(readFileSync(join(base, "userdata", "settings.json"), "utf8"));
    assert.equal(s.theme, "dark", "other settings kept");
    assert.deepEqual(s.providerInstances.cursor, { enabled: false });
    assert.equal(s.providerInstances.claudeAgent.config.homePath, "/homes/claude");
    assert.equal(s.providerInstances.codex.config.homePath, "/homes/codex");
    assert.equal(s.providerInstances.antigravity.enabled, true);
    assert.equal(s.providerInstances.antigravity.config.authMethod, "oauth-personal");
    assert.equal(s.providerInstances.antigravity.config.binaryPath, "/usr/local/bin/agy", "custom antigravity config kept");

    const expectedHash = createHash("sha256").update("antigravity").digest("hex");
    assert.equal(antigravityProfileDir(base), join(base, "userdata", "providers", "antigravity", expectedHash));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("RPC failures surface their reason", () => {
  const exit = { _tag: "Failure", cause: { _tag: "Fail", error: { _tag: "OrchestrationError", message: "project not found" } } };
  assert.equal(failureMessage(exit), "project not found");
  assert.ok(rpcFailure(exit) instanceof T3Refusal);
  assert.ok(rpcFailure({ _tag: "Failure", cause: { reasons: [{ _tag: "Fail" }] } }) instanceof T3Refusal);
  for (const bad of [undefined, {}, { _tag: "Defect" }, { _tag: "Failure", cause: { _tag: "Die" } },
    { _tag: "Failure", cause: { reasons: [{ _tag: "Fail" }, { _tag: "Interrupt" }] } }]) {
    assert.ok(rpcFailure(bad) instanceof T3Error);
    assert.ok(!(rpcFailure(bad) instanceof T3Refusal));
  }
  assert.equal(failureMessage({}), "T3 refused the request");
});

test("fromSummary reads effort from both effort and reasoningEffort option ids", () => {
  const claude = fromSummary({
    id: "t-claude",
    modelSelection: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: [{ id: "fast", value: true }, { id: "effort", value: "high" }],
    },
  });
  assert.deepEqual(claude.model, { provider: "claude", model: "claude-opus-5-5", thinking: "high" });

  const codex = fromSummary({
    id: "t-codex",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    },
  });
  assert.deepEqual(codex.model, { provider: "codex", model: "gpt-6-astra", thinking: "xhigh" });

  const agy = fromSummary({
    id: "t-agy",
    modelSelection: {
      instanceId: "antigravity",
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    },
  });
  assert.deepEqual(agy.model, { provider: "antigravity", model: "gemini-4-neon", thinking: "high" });

  const nonString = fromSummary({
    id: "t-bool",
    modelSelection: {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
      options: [{ id: "effort", value: true }],
    },
  });
  assert.deepEqual(nonString.model, { provider: "claude", model: "claude-sonnet-5-5" });
});

test("T3Runtime.pairingLink runs auth pairing create with the four reduced scopes and clean env", () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-t3-pair-"));
  const baseDir = join(dir, "t3");
  const vaultRoot = join(dir, "vault");
  const homes = { claude: join(dir, "claude"), codex: join(dir, "codex") };
  const recordFile = join(dir, "invocation.json");
  const bin = join(dir, "fake-t3.mjs");
  writeFileSync(
    bin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
const mode = process.env.FAKE_T3_MODE || "ok";
writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  t3Home: process.env.T3CODE_HOME,
  claudeCode: process.env.CLAUDECODE ?? null,
}));
if (mode === "fail") { process.stderr.write("boom\\n"); process.exit(1); }
if (mode === "missing") { process.stdout.write(JSON.stringify({ id: "1" })); process.exit(0); }
if (mode === "bad-json") { process.stdout.write("not json"); process.exit(0); }
process.stdout.write(JSON.stringify({
  id: "pair-1",
  credential: "ABCDEF123456",
  pairUrl: "https://mac.tailnet.ts.net:8443/pair#token=ABCDEF123456",
}));
`,
  );
  chmodSync(bin, 0o755);

  const prevClaude = process.env.CLAUDECODE;
  const prevMode = process.env.FAKE_T3_MODE;
  process.env.CLAUDECODE = "1";
  try {
    const rt = new T3Runtime({ baseDir, vaultRoot, homes, bin, port: 4778, host: "0.0.0.0" });
    const url = rt.pairingLink("https://mac.tailnet.ts.net:8443");
    assert.equal(url, "https://mac.tailnet.ts.net:8443/pair#token=ABCDEF123456");

    const inv = JSON.parse(readFileSync(recordFile, "utf8")) as {
      argv: string[]; t3Home: string; claudeCode: string | null;
    };
    assert.deepEqual(inv.argv, [
      "auth", "pairing", "create",
      "--base-dir", baseDir,
      "--ttl", "5m",
      "--label", "peers-open",
      ...T3_PAIRING_SCOPES.flatMap((s) => ["--scope", s]),
      "--base-url", "https://mac.tailnet.ts.net:8443",
      "--json",
    ]);
    assert.deepEqual([...T3_PAIRING_SCOPES], [
      "orchestration:read", "orchestration:operate", "terminal:read", "terminal:operate",
    ]);
    assert.equal(inv.t3Home, baseDir);
    assert.equal(inv.claudeCode, null, "strips CLAUDECODE from child env");

    process.env.FAKE_T3_MODE = "fail";
    assert.throws(() => rt.pairingLink("https://mac.tailnet.ts.net:8443"), /could not mint a T3 pairing link/);

    process.env.FAKE_T3_MODE = "missing";
    assert.throws(() => rt.pairingLink("https://mac.tailnet.ts.net:8443"), /pairUrl/);

    process.env.FAKE_T3_MODE = "bad-json";
    assert.throws(() => rt.pairingLink("https://mac.tailnet.ts.net:8443"), /invalid JSON/);
  } finally {
    if (prevClaude === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = prevClaude;
    if (prevMode === undefined) delete process.env.FAKE_T3_MODE; else process.env.FAKE_T3_MODE = prevMode;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("environmentIdFromConfig and buildT3Links shape direct thread and pairing URLs (ADR 0010)", () => {
  assert.equal(environmentIdFromConfig({ environment: { environmentId: "env-123" } }), "env-123");
  assert.equal(environmentIdFromConfig({ value: { environment: { environmentId: "env-456" } } }), "env-456");
  assert.equal(environmentIdFromConfig({}), undefined);

  assert.deepEqual(
    buildT3Links("https://mac.ts.net:8443/", "https://mac.ts.net:8443/pair#token=SECRET"),
    {
      url: "https://mac.ts.net:8443",
      pair_url: "https://mac.ts.net:8443/pair#token=SECRET",
    },
  );
  assert.deepEqual(
    buildT3Links("https://mac.ts.net:8443", "https://mac.ts.net:8443/pair#token=SECRET", {
      environmentId: "env-123",
      threadId: "thread-abc",
    }),
    {
      url: "https://mac.ts.net:8443",
      thread_url: "https://mac.ts.net:8443/env-123/thread-abc",
      pair_url: "https://mac.ts.net:8443/env-123/thread-abc#token=SECRET",
    },
  );
});

test("loadSettings preserves antigravity default_model provider across reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-settings-agy-"));
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      name: "Vault", owner: "Sam", tz: "UTC",
      default_model: { provider: "antigravity", model: "gemini-4-neon", thinking: "high" },
    }));
    const loaded = loadSettings(dir, {
      name: "Vault", owner: "Sam", tz: "UTC",
      default_model: { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" },
    });
    assert.deepEqual(loaded.default_model, { provider: "antigravity", model: "gemini-4-neon", thinking: "high" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SignIns drives Antigravity sign-in, runtime installation, retry, and cancel over the T3 bridge (ADR 0015)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-signin-agy-"));
  try {
    let installed = true;
    let signedInState = false;
    let authListener: ((s: T3ProviderAuthState) => void) | undefined;
    let installListener: ((s: T3ProviderInstallState) => void) | undefined;
    const calls: string[] = [];
    const signedInEvents: string[] = [];
    let rejectNextRespond: string | undefined;

    const bridge: AntigravityAuthBridge = {
      status: async () => ({ installed, signedIn: signedInState }),
      startAuth: async () => {
        calls.push("startAuth");
        queueMicrotask(() => {
          authListener?.({
            instanceId: "antigravity",
            phase: "waiting",
            flowId: "flow-1",
            authorizationUrl: "https://accounts.google.com/o/oauth2/auth?state=abc",
            expiresAt: null,
            message: "Open Google",
            interaction: { type: "credentials", id: "flow-1", fields: [{ name: "code", label: "Code", secret: false }] },
          });
        });
        return {
          instanceId: "antigravity",
          phase: "starting",
          flowId: "flow-1",
          authorizationUrl: null,
          expiresAt: null,
          message: "Starting Google sign-in.",
        };
      },
      respondAuth: async (flowId, interactionId, code) => {
        calls.push(`respondAuth:${flowId}:${interactionId}:${code}`);
        if (rejectNextRespond) {
          const msg = rejectNextRespond;
          rejectNextRespond = undefined;
          throw new Error(msg);
        }
        queueMicrotask(() => {
          authListener?.({
            instanceId: "antigravity",
            phase: "verifying",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: "Checking Antigravity access and models.",
          });
          signedInState = true;
          authListener?.({
            instanceId: "antigravity",
            phase: "succeeded",
            flowId,
            authorizationUrl: null,
            expiresAt: null,
            message: "Signed in with Google.",
          });
        });
        return {
          instanceId: "antigravity",
          phase: "verifying",
          flowId,
          authorizationUrl: null,
          expiresAt: null,
          message: "Waiting for Google.",
        };
      },
      completeAuth: async (flowId, callbackUrl) => {
        calls.push(`completeAuth:${flowId}:${callbackUrl}`);
        throw new Error("unexpected completeAuth");
      },
      cancelAuth: async (flowId) => {
        calls.push(`cancelAuth:${flowId}`);
        return {
          instanceId: "antigravity",
          phase: "cancelled",
          flowId,
          authorizationUrl: null,
          expiresAt: null,
          message: "Cancelled",
        };
      },
      subscribeAuth: (fn) => {
        authListener = fn;
        return () => { if (authListener === fn) authListener = undefined; };
      },
      startInstall: async () => {
        calls.push("startInstall");
        queueMicrotask(() => {
          installListener?.({
            driver: "antigravity", operationId: "inst-1", phase: "downloading",
            downloadedBytes: 50, totalBytes: 100, version: "1.5.18", installedVersion: null, message: null,
          });
          installed = true;
          installListener?.({
            driver: "antigravity", operationId: "inst-1", phase: "succeeded",
            downloadedBytes: 100, totalBytes: 100, version: "1.5.18", installedVersion: "1.5.18", message: null,
          });
        });
        return {
          driver: "antigravity", operationId: "inst-1", phase: "downloading",
          downloadedBytes: 0, totalBytes: 100, version: "1.5.18", installedVersion: null, message: null,
        };
      },
      cancelInstall: async (operationId) => {
        calls.push(`cancelInstall:${operationId}`);
        return {
          driver: "antigravity", operationId, phase: "cancelled",
          downloadedBytes: 0, totalBytes: null, version: null, installedVersion: null, message: null,
        };
      },
      subscribeInstall: (fn) => {
        installListener = fn;
        return () => { if (installListener === fn) installListener = undefined; };
      },
    };

    const homes = { claude: join(dir, "claude"), codex: join(dir, "codex") };
    const signedIn = deferred<void>();
    const signins = new SignIns(homes, () => {}, {
      antigravity: bridge,
      onSignedIn: (p) => {
        signedInEvents.push(p);
        signedIn.resolve();
      },
    });

    // 1. Reports Antigravity in status().
    const initial = await signins.status();
    const agy0 = initial.find((s) => s.provider === "antigravity");
    assert.deepEqual(agy0, { provider: "antigravity", signed_in: false });

    // 2. When not installed yet, start() installs first, then reaches Google URL.
    installed = false;
    const waiting = await signins.start("antigravity");
    assert.equal(waiting?.status, "waiting");
    assert.equal(waiting?.url, "https://accounts.google.com/o/oauth2/auth?state=abc");
    assert.equal(waiting?.needs_code, true);
    assert.deepEqual(calls.slice(0, 2), ["startInstall", "startAuth"]);

    // 3. Invalid code error rejects and preserves needs_code for retry.
    rejectNextRespond = "Paste the code from the Antigravity page, or that page's full URL.";
    await assert.rejects(() => signins.submit("antigravity", "bad"), /Paste the code/);
    assert.equal((await signins.status()).find((s) => s.provider === "antigravity")?.login?.needs_code, true);

    // 4. Valid code finishes flow and triggers onSignedIn("antigravity").
    assert.equal(await signins.submit("antigravity", "valid-oauth-code"), true);
    await within(signedIn.promise, "Antigravity sign-in never delivered its completion event");
    const done = (await signins.status()).find((s) => s.provider === "antigravity");
    assert.equal(done?.signed_in, true);
    assert.equal(done?.login?.status, "done");
    assert.deepEqual(signedInEvents, ["antigravity"]);

    // 5. Cancel aborts an active auth flow cleanly.
    signedInState = false;
    await signins.start("antigravity");
    signins.cancel("antigravity");
    assert.ok(calls.includes("cancelAuth:flow-1"));
    const afterCancel = (await signins.status()).find((s) => s.provider === "antigravity");
    assert.equal(afterCancel?.login?.status, "failed");
    assert.match(afterCancel?.login?.message ?? "", /cancelled/i);
    signins.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
