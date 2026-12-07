/**
 * Run history, step privacy, retention, migration, demo runs, and HTTP routes (R1, ADR 0023).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { VaultApp } from "../src/vault/app.ts";
import { DemoEngine, T3Engine, type BotEngine } from "../src/vault/engine.ts";
import { maskSecrets } from "../src/vault/mask.ts";
import {
  computeTotalTokens, cut, mapT3ProjectionRuns, normalizeStepPath, RunRecorder,
  type BotUsageReport, type EngineRun, type StoredRun, type StoredRunStep, type TimerHandle, type TimerScheduler, type VaultUsageReport,
} from "../src/vault/runs.ts";
import { formatTokens, stepIsLinkable } from "../web/lib/runs.ts";
import { VaultServer } from "../src/vault/server.ts";
import { openDb, OWNER_USER_ID, type VaultUser } from "../src/vault/state.ts";
import { T3Client, T3Error, type T3Projection } from "../src/vault/t3/client.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, botFor, fixedClock, makeVault, writeFiles } from "./helpers.ts";
import { deferred, promptly, within } from "./timing.ts";

const fixture = (name: string): { projection: T3Projection } =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as { projection: T3Projection };

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((done, fail) => {
    const req = request({
      host: "127.0.0.1", port, path, method: opts.method ?? "GET",
      headers: { host: `127.0.0.1:${port}`, ...opts.headers },
    }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", fail);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function pairAs(port: number, code: string, name = "test-device"): Promise<{ cookie: string; user: VaultUser }> {
  const r = await call(port, "/api/pair", {
    method: "POST",
    headers: { "content-type": "application/json", "x-peers": "1" },
    body: JSON.stringify({ code, name }),
  });
  assert.equal(r.status, 200, `pair failed: ${r.body}`);
  const cookie = String(r.headers["set-cookie"]).split(";")[0]!;
  const body = JSON.parse(r.body) as { ok: boolean; user: VaultUser };
  return { cookie, user: body.user };
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

// ------------------------------------------------------------------ 1. Mapping, privacy, masking, paths

test("mapT3ProjectionRuns maps every step kind, drops non-steps, masks secrets, cuts long commands, normalizes paths, and leaks no outputs or diffs", () => {
  const { projection } = fixture("t3-bounded-full.json");
  const { runs, missingRuns } = mapT3ProjectionRuns(projection, { vaultRoot: "/vault" });
  assert.equal(missingRuns, false);
  // Active running run (ordinal 3) is skipped; completed (1) and failed (2) are kept.
  assert.equal(runs.length, 2);

  const r1 = runs[0]!;
  assert.equal(r1.runId, "run:thread:th-full-001:ordinal:1");
  assert.equal(r1.provider, "claude");
  assert.equal(r1.model, "claude-sonnet-5-5");
  assert.equal(r1.status, "completed");
  assert.equal(r1.durationMs, 48_000); // completedAt - workStartedAt
  assert.equal(r1.usageStatus, "reported");
  assert.equal(r1.inputTokens, 17_000);
  assert.equal(r1.outputTokens, 2_000);
  assert.equal(r1.cachedInputTokens, 10_500);
  assert.equal(r1.cacheCreationTokens, 1_500);
  assert.equal(r1.reasoningTokens, 600);

  // Non-steps (user_message, reasoning, plan, checkpoint, compaction, system_notice, assistant_message) dropped;
  // duplicate runtimeRequest item-approval-1 deduplicated.
  assert.deepEqual(r1.steps.map((s) => s.kind), [
    "dynamic_tool",
    "dynamic_tool",
    "file_change",
    "command_execution",
    "file_search",
    "web_search",
    "approval_request",
    "user_input_request",
    "subagent",
    "future_widget",
  ]);
  assert.deepEqual(r1.steps.map((s) => s.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  // Inside vault path -> relative; outside vault path -> filename only.
  assert.equal(r1.steps[0]!.targetPath, "Areas/Finances/Income summary.pdf");
  assert.equal(r1.steps[0]!.summary, "Read Income summary.pdf");
  assert.equal(r1.steps[1]!.targetPath, "secrets.conf");
  assert.equal(r1.steps[1]!.summary, "Read secrets.conf");

  // File change summary and diff counts.
  assert.equal(r1.steps[2]!.targetPath, "Areas/Finances/Budget 2026.md");
  assert.equal(r1.steps[2]!.additions, 12);
  assert.equal(r1.steps[2]!.deletions, 3);
  assert.equal(r1.steps[2]!.summary, "Edited Budget 2026.md (+12 −3)");

  // Command cut at 120 chars (summary = "Ran " + <=120 chars <= 124) and secrets masked.
  const cmdStep = r1.steps[3]!;
  assert.equal(cmdStep.exitCode, 0);
  assert.ok(cmdStep.summary && cmdStep.summary.startsWith("Ran "));
  assert.ok(cmdStep.summary.length <= 124, `expected <= 124 chars, got ${cmdStep.summary.length}: ${cmdStep.summary}`);
  assert.ok(cmdStep.summary.endsWith("…"));
  assert.match(cmdStep.summary, /API_KEY=…/);
  assert.match(cmdStep.summary, /Authorization: …/);
  assert.match(cmdStep.summary, /--password …/);
  assert.match(cmdStep.summary, /--auth-token …/);

  // Remaining kinds.
  assert.equal(r1.steps[4]!.summary, "Searched files for Q1 tax");
  assert.equal(r1.steps[5]!.summary, "Searched the web for 2026 filing deadline");
  assert.equal(r1.steps[6]!.summary, "Asked you: Allow running npm test?");
  assert.equal(r1.steps[7]!.summary, "Asked you: Keep the Wednesday date?");
  assert.equal(r1.steps[8]!.summary, "Ran subagent: Budget checker");
  // Unknown kind keeps kind, drops summary.
  assert.equal(r1.steps[9]!.kind, "future_widget");
  assert.equal(r1.steps[9]!.summary, undefined);

  // Run 2: failed, unavailable usage, secret masked in error message.
  const r2 = runs[1]!;
  assert.equal(r2.runId, "run:thread:th-full-001:ordinal:2");
  assert.equal(r2.provider, "codex");
  assert.equal(r2.status, "failed");
  assert.equal(r2.usageStatus, "unavailable");
  assert.equal(r2.inputTokens, undefined);
  assert.equal(r2.outputTokens, undefined);
  assert.equal(r2.errorClass, "rate_limit");
  assert.ok(r2.errorMessage?.includes("Authorization: …"));
  assert.equal(r2.steps.length, 1);
  assert.equal(r2.steps[0]!.kind, "error");
  assert.ok(r2.steps[0]!.summary?.startsWith("Failed: "));

  // Privacy invariant: none of the sensitive payloads appear anywhere in the mapped output.
  const serialized = JSON.stringify(runs);
  for (const forbidden of [
    "PRIVATE_USER_MESSAGE_BODY",
    "PRIVATE_CHAIN_OF_THOUGHT_REASONING",
    "PRIVATE_PLAN_TEXT",
    "PRIVATE_SYSTEM_NOTICE",
    "PRIVATE_ASSISTANT_MESSAGE_TEXT",
    "SENSITIVE_TOOL_OUTPUT_PDF_TEXT",
    "SENSITIVE_OUTSIDE_FILE_CONTENTS",
    "SECRET_FILE_DIFF_CONTENT",
    "SECRET_PATCH_TEXT",
    "SENSITIVE_COMMAND_STDOUT_LINES",
    "SECRET_FILE_SEARCH_RESULT_SNIPPET",
    "SHOULD_NOT_BE_STORED_FOR_UNKNOWN_KIND",
    "sk_live_9999",
    "eyJsecretToken",
    "my secret pass",
    "tok_abc",
    "s3cr3t",
    "tok_err_secret_99",
    "/etc/private/",
  ]) {
    assert.ok(!serialized.includes(forbidden), `mapped runs leaked forbidden text: ${forbidden}`);
  }
});

test("maskSecrets, cut, and normalizeStepPath handle edge cases cleanly", () => {
  const masked = maskSecrets(
    'TOKEN=abc123 MY_SECRET="two words" --api-key sk-99 --password=\'p@ss\' -H "Authorization: Bearer jwt.1.2" https://x.test?access_token=q1&ok=1',
  );
  assert.ok(!masked.includes("abc123"));
  assert.ok(!masked.includes("two words"));
  assert.ok(!masked.includes("sk-99"));
  assert.ok(!masked.includes("p@ss"));
  assert.ok(!masked.includes("jwt.1.2"));
  assert.ok(!masked.includes("q1"));
  assert.match(masked, /https:\/\/x\.test\?access_token=…$/);

  // Long text is collapsed to one line and cut cleanly.
  const longText = "line1\nline2\t" + "a".repeat(300);
  const clipped = cut(longText, 240);
  assert.equal(clipped.length, 240);
  assert.ok(!clipped.includes("\n"));
  assert.ok(clipped.endsWith("…"));

  // Paths inside vs outside vault (including prefix-similar sibling folder).
  assert.deepEqual(normalizeStepPath("/vault/Projects/Alpha/Plan.md", "/vault"), {
    targetPath: "Projects/Alpha/Plan.md",
    displayName: "Plan.md",
    inVault: true,
  });
  assert.deepEqual(normalizeStepPath("Projects/Alpha/Plan.md", "/vault"), {
    targetPath: "Projects/Alpha/Plan.md",
    displayName: "Plan.md",
    inVault: true,
  });
  assert.deepEqual(normalizeStepPath("/vault-sibling/Secret.md", "/vault"), {
    targetPath: "Secret.md",
    displayName: "Secret.md",
    inVault: false,
  });
  assert.deepEqual(normalizeStepPath("../../etc/passwd", "/vault"), {
    targetPath: "passwd",
    displayName: "passwd",
    inVault: false,
  });
});

test("sparse projections (missing runs or missing tokens/steps) are tolerated and missing runs logs once", async () => {
  // Sparse fixture without `runs`.
  const sparse = fixture("t3-bounded-sparse.json").projection;
  const resSparse = mapT3ProjectionRuns(sparse, { vaultRoot: "/vault" });
  assert.equal(resSparse.missingRuns, true);
  assert.deepEqual(resSparse.runs, []);

  // Existing t3-bounded.json fixture (has runs, no providerTurns, no turnItems).
  const legacy = fixture("t3-bounded.json").projection;
  const resLegacy = mapT3ProjectionRuns(legacy, { vaultRoot: "/vault" });
  assert.equal(resLegacy.missingRuns, false);
  assert.equal(resLegacy.runs.length, 1);
  assert.equal(resLegacy.runs[0]!.runId, "run:thread:0e90dd1f-5fa6-44dd-96c8-1494dd06e263:ordinal:1");
  assert.equal(resLegacy.runs[0]!.usageStatus, "unavailable");
  assert.equal(resLegacy.runs[0]!.steps.length, 0);
  assert.equal(resLegacy.runs[0]!.durationMs, 2823);

  // T3Engine logs one line, once, when projection lacks `runs`.
  const logs: string[] = [];
  const t3 = new T3Engine({
    baseDir: "/tmp/unused-t3",
    vaultRoot: "/vault",
    homes: { claude: "/tmp/c", codex: "/tmp/x" },
    bin: "fixture",
    log: (line) => logs.push(line),
  });
  (t3 as unknown as { client: { projection: (id: string) => Promise<T3Projection> } }).client = {
    projection: async () => sparse,
  };
  assert.deepEqual(await t3.runs("th-1"), []);
  assert.deepEqual(await t3.runs("th-2"), []);
  assert.equal(logs.length, 1, `expected exactly 1 log line, got ${logs.length}: ${logs.join("\n")}`);
  assert.match(logs[0]!, /runs/);
});

test("fix 1: token total is input + output, complete maps to reported, unknown/missing/tokenUsage-only give tokens not reported", async () => {
  // 1k uncached + 50k cache read + 5k cache write arrives as inputTokens 56k, plus 2k output -> 58k total (not 113k).
  const proj: T3Projection = {
    runs: [
      { id: "run-claude", ordinal: 1, providerInstanceId: "claudeAgent", status: "completed", startedAt: "2026-11-06T10:00:00.000Z", completedAt: "2026-11-06T10:00:10.000Z" },
      { id: "run-running-total-only", ordinal: 2, providerInstanceId: "claudeAgent", status: "completed", startedAt: "2026-11-06T10:01:00.000Z", completedAt: "2026-11-06T10:01:10.000Z" },
      { id: "run-unknown-status", ordinal: 3, providerInstanceId: "codex", status: "completed", startedAt: "2026-11-06T10:02:00.000Z", completedAt: "2026-11-06T10:02:10.000Z" },
      { id: "run-missing-output", ordinal: 4, providerInstanceId: "codex", status: "completed", startedAt: "2026-11-06T10:03:00.000Z", completedAt: "2026-11-06T10:03:10.000Z" },
    ],
    providerTurns: [
      {
        id: "t-1",
        runId: "run-claude",
        turnTokenUsage: {
          usageStatus: "complete",
          inputTokens: 56_000,
          outputTokens: 2_000,
          cachedInputTokens: 50_000,
          cacheCreationTokens: 5_000,
          reasoningTokens: 400,
        },
      },
      {
        id: "t-2",
        runId: "run-running-total-only",
        // Only tokenUsage (thread running total), no turnTokenUsage -> must NOT be used.
        tokenUsage: {
          usageStatus: "complete",
          inputTokens: 120_000,
          outputTokens: 8_000,
        },
      },
      {
        id: "t-3",
        runId: "run-unknown-status",
        turnTokenUsage: {
          usageStatus: "reported", // runtime never sends "reported" -> unknown -> unavailable
          inputTokens: 5_000,
          outputTokens: 1_000,
        },
      },
      {
        id: "t-4",
        runId: "run-missing-output",
        turnTokenUsage: {
          usageStatus: "complete",
          inputTokens: 5_000,
        },
      },
    ],
    messages: [],
  };

  const { runs } = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" });
  assert.equal(runs.length, 4);

  const claude = runs[0]!;
  assert.equal(claude.usageStatus, "reported");
  assert.equal(claude.inputTokens, 56_000);
  assert.equal(claude.outputTokens, 2_000);
  assert.equal(claude.cachedInputTokens, 50_000);
  assert.equal(claude.cacheCreationTokens, 5_000);
  assert.equal(claude.reasoningTokens, 400);
  const claudeTotal = computeTotalTokens({
    usage_status: claude.usageStatus,
    input_tokens: claude.inputTokens ?? null,
    output_tokens: claude.outputTokens ?? null,
    cached_input_tokens: claude.cachedInputTokens ?? null,
    cache_creation_tokens: claude.cacheCreationTokens ?? null,
    reasoning_tokens: claude.reasoningTokens ?? null,
  });
  assert.equal(claudeTotal, 58_000);
  assert.equal(formatTokens(claudeTotal, claude.usageStatus), "58k tokens");

  // Turn with only tokenUsage -> unavailable / "tokens not reported".
  const onlyRunning = runs[1]!;
  assert.equal(onlyRunning.usageStatus, "unavailable");
  assert.equal(onlyRunning.inputTokens, undefined);
  assert.equal(onlyRunning.outputTokens, undefined);
  assert.equal(
    formatTokens(computeTotalTokens({
      usage_status: onlyRunning.usageStatus,
      input_tokens: onlyRunning.inputTokens ?? null,
      output_tokens: onlyRunning.outputTokens ?? null,
      cached_input_tokens: null,
      cache_creation_tokens: null,
      reasoning_tokens: null,
    }), onlyRunning.usageStatus),
    "tokens not reported",
  );

  // Unknown usageStatus -> unavailable.
  const unknown = runs[2]!;
  assert.equal(unknown.usageStatus, "unavailable");
  assert.equal(unknown.inputTokens, undefined);

  // Missing outputTokens -> unavailable / "tokens not reported".
  const missingOut = runs[3]!;
  assert.equal(missingOut.usageStatus, "unavailable");
  assert.equal(
    computeTotalTokens({
      usage_status: "reported",
      input_tokens: 5_000,
      output_tokens: null,
      cached_input_tokens: 2_000,
      cache_creation_tokens: null,
      reasoning_tokens: 400,
    }),
    null,
  );

  // Existing row stored by 8347e3a reads back with input + output (58k), never doubled (113k).
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix1-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare(
      `INSERT INTO vault_runs (
        run_id, thread_id, bot_id, origin, provider, model, status,
        started_at, completed_at, duration_ms,
        input_tokens, output_tokens, cached_input_tokens, cache_creation_tokens, reasoning_tokens,
        usage_status, steps
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "run-legacy-8347e3a", "th-1", "bot-fin", "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-11-06T10:00:00.000Z", "2026-11-06T10:00:10.000Z", 10_000,
      56_000, 2_000, 50_000, 5_000, 400, "reported", 1,
    );
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => [], threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => undefined,
    });
    const got = recorder.get("run-legacy-8347e3a")!;
    assert.equal(got.run.total_tokens, 58_000);
    assert.equal(got.run.cached_input_tokens, 50_000);
    assert.equal(got.run.cache_creation_tokens, 5_000);
    assert.equal(got.run.reasoning_tokens, 400);
    assert.equal(recorder.usageForBot("bot-fin").today.tokens, 58_000);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 2: home, env, Windows drive, file URL, UNC, and escaping paths store file name only and are not inside the vault", async () => {
  const outsideCases: [string, string][] = [
    ["~/.ssh/id_rsa", "id_rsa"],
    ["~user/x", "x"],
    ["$HOME/x", "x"],
    ["${HOME}/x", "x"],
    ["C:/Users/x/a.md", "a.md"],
    ["C:\\Users\\x\\a.md", "a.md"],
    ["file:///etc/passwd", "passwd"],
    ["//server/share/a.md", "a.md"],
    ["Projects/../../etc/passwd", "passwd"],
  ];

  for (const [raw, expectedName] of outsideCases) {
    assert.deepEqual(
      normalizeStepPath(raw, "/vault"),
      { targetPath: expectedName, displayName: expectedName, inVault: false },
      `with vaultRoot: ${raw}`,
    );
    assert.deepEqual(
      normalizeStepPath(raw),
      { targetPath: expectedName, displayName: expectedName, inVault: false },
      `without vaultRoot: ${raw}`,
    );
  }

  // Paths that legitimately resolve inside the vault stay relative and marked inVault.
  assert.deepEqual(normalizeStepPath("Projects/Alpha/../Beta/Plan.md", "/vault"), {
    targetPath: "Projects/Beta/Plan.md",
    displayName: "Plan.md",
    inVault: true,
  });

  // Record a run reading every outside path into SQLite and confirm no full outside path is stored
  // and no outside step is marked in_vault.
  const proj: T3Projection = {
    runs: [
      { id: "run-paths", ordinal: 1, providerInstanceId: "claudeAgent", status: "completed", startedAt: "2026-11-06T10:00:00.000Z", completedAt: "2026-11-06T10:00:05.000Z" },
    ],
    turnItems: outsideCases.map(([raw], i) => ({
      id: `item-p-${i}`,
      runId: "run-paths",
      kind: "dynamic_tool",
      toolName: "Read",
      input: { file_path: raw },
      status: "completed",
    })),
    messages: [],
  };

  const mapped = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix2-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-paths", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => mapped, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });
    await recorder.recordThread("th-paths");
    const detail = recorder.get("run-paths")!;
    assert.equal(detail.steps.length, outsideCases.length);
    for (let i = 0; i < outsideCases.length; i++) {
      const [, expectedName] = outsideCases[i]!;
      const step = detail.steps[i]!;
      assert.equal(step.target_path, expectedName);
      assert.equal(step.summary, `Read ${expectedName}`);
      assert.equal(step.in_vault, false);
    }
    const dump = JSON.stringify({
      runs: db.prepare("SELECT * FROM vault_runs").all(),
      steps: db.prepare("SELECT * FROM vault_run_steps").all(),
    });
    for (const forbidden of [".ssh", "~user", "$HOME", "${HOME}", "C:/Users", "C:\\Users", "file://", "//server/share", "/etc/passwd"]) {
      assert.ok(!dump.includes(forbidden), `database dump leaked outside path fragment: ${forbidden}`);
    }
    db.close();

    // Existing DB created at 8347e3a (vault_run_steps without in_vault) upgrades cleanly.
    const oldDbFile = join(dir, "old-8347e3a.db");
    const rawOld = new DatabaseSync(oldDbFile);
    rawOld.exec(`
      CREATE TABLE vault_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, bot_id TEXT NOT NULL, origin TEXT NOT NULL, provider TEXT, model TEXT, status TEXT NOT NULL, error_class TEXT, error_message TEXT, requested_at TEXT, started_at TEXT, completed_at TEXT, duration_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cached_input_tokens INTEGER, cache_creation_tokens INTEGER, reasoning_tokens INTEGER, usage_status TEXT NOT NULL DEFAULT 'unavailable', steps INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE vault_run_steps (run_id TEXT NOT NULL, item_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, tool_name TEXT, target_path TEXT, summary TEXT, status TEXT, exit_code INTEGER, additions INTEGER, deletions INTEGER, started_at TEXT, completed_at TEXT, PRIMARY KEY (run_id, item_id));
    `);
    rawOld.prepare("INSERT INTO vault_runs (run_id, thread_id, bot_id, origin, status, steps) VALUES ('r-old', 't-old', 'b-1', 'chat', 'completed', 1)").run();
    rawOld.prepare("INSERT INTO vault_run_steps (run_id, item_id, seq, kind, target_path, summary) VALUES ('r-old', 's-1', 1, 'file_change', 'Projects/Alpha/Plan.md', 'Edited Plan.md')").run();
    rawOld.close();
    const upgraded = openDb(oldDbFile);
    const cols = (upgraded.prepare("PRAGMA table_info(vault_run_steps)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("in_vault"), "existing 8347e3a vault_run_steps gains in_vault column");
    const oldStep = upgraded.prepare("SELECT target_path, in_vault FROM vault_run_steps WHERE run_id = 'r-old'").get() as { target_path: string; in_vault: number | null };
    assert.equal(oldStep.target_path, "Projects/Alpha/Plan.md");
    assert.equal(oldStep.in_vault, null);
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 3: unified secret masking catches every case across both tables, cuts at 120 after masking, and preserves normal commands and filenames", async () => {
  const SECRET = "abc123";
  const KEY_CASES: { label: string; input: string; secret: string }[] = [
    { label: "python environ bracket assignment", input: `os.environ['SECRET']='${SECRET}'`, secret: SECRET },
    { label: "python environ double quotes with spaces", input: `os.environ["API_KEY"] = "${SECRET}"`, secret: SECRET },
    { label: "aws configure set", input: `aws configure set aws_secret_access_key ${SECRET}`, secret: SECRET },
    { label: "npm config set registry authToken", input: `npm config set //registry/:_authToken ${SECRET}`, secret: SECRET },
    { label: "passwd assignment", input: `PASSWD=${SECRET} run-job`, secret: SECRET },
    { label: "pwd assignment", input: `DB_PWD=${SECRET} node migrate.js`, secret: SECRET },
    { label: "credential space value", input: `git config credential.helper ${SECRET}`, secret: SECRET },
    { label: "auth space value", input: `redis-cli AUTH ${SECRET}`, secret: SECRET },
    { label: "bracketed value", input: `tokens=['${SECRET}']`, secret: SECRET },
    { label: "URL password", input: `curl https://user:${SECRET}@host/api`, secret: SECRET },
    { label: "curl -u password", input: `curl -u user:${SECRET} https://api.example.com`, secret: SECRET },
    { label: "Authorization header", input: `curl -H "Authorization: Bearer ${SECRET}" https://api.example.com`, secret: SECRET },
    { label: "Proxy-Authorization header", input: `curl -H "Proxy-Authorization: Basic ${SECRET}" https://api.example.com`, secret: SECRET },
    { label: "Cookie header", input: `curl -H "Cookie: sid=${SECRET}; theme=dark" https://api.example.com`, secret: SECRET },
    { label: "Set-Cookie header", input: `curl -H "Set-Cookie: sid=${SECRET}; HttpOnly" https://api.example.com`, secret: SECRET },
    { label: "watched-word header", input: `curl -H "X-Custom-Token: ${SECRET}" https://api.example.com`, secret: SECRET },
    { label: "mysql -p attached", input: `mysql -u root -p${SECRET} mydb`, secret: SECRET },
    { label: "mysql -p spaced", input: `mysql -u root -p ${SECRET} mydb`, secret: SECRET },
    { label: "mysqldump -p", input: `mysqldump -u root -p${SECRET} mydb`, secret: SECRET },
    { label: "mariadb -p", input: `mariadb -h db -p ${SECRET} mydb`, secret: SECRET },
    { label: "sshpass -p", input: `sshpass -p ${SECRET} ssh host`, secret: SECRET },
    { label: "prefix sk-", input: "echo sk-proj-abc123xyz", secret: "sk-proj-abc123xyz" },
    { label: "prefix ghp_", input: "echo ghp_abc123xyz9900", secret: "ghp_abc123xyz9900" },
    { label: "prefix gho_", input: "echo gho_abc123xyz9900", secret: "gho_abc123xyz9900" },
    { label: "prefix github_pat_", input: "echo github_pat_abc123xyz", secret: "github_pat_abc123xyz" },
    { label: "prefix xoxb-", input: "echo xoxb-123-abc12300", secret: "xoxb-123-abc12300" },
    { label: "prefix xoxp-", input: "echo xoxp-456-abc12300", secret: "xoxp-456-abc12300" },
    { label: "prefix AKIA", input: "echo AKIAIOSFODNN7EXAMPLE", secret: "AKIAIOSFODNN7EXAMPLE" },
    { label: "prefix AIza", input: "echo AIzaSyAbc123456789", secret: "AIzaSyAbc123456789" },
    { label: "prefix eyJ", input: "echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123", secret: "eyJhbGciOiJIUzI1NiJ9" },
    { label: "shape 32+ alnum", input: "echo a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6", secret: "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6" },
    { label: "shape 24+ alnum base64", input: "echo AbCdEf0123456789AbCdEf01+ghij==", secret: "AbCdEf0123456789AbCdEf01+ghij==" },
    { label: "multiline command second line", input: `echo hello\nexport HIDDEN=${SECRET}\necho ${SECRET}`, secret: SECRET },
    { label: "secret straddling char 120", input: `echo ${"word ".repeat(22)}TOKEN=${SECRET}tail`, secret: SECRET },
  ];

  // URL keeps username and host while masking password.
  assert.equal(maskSecrets(`https://user:${SECRET}@host`), "https://user:…@host");
  assert.equal(maskSecrets(`curl -u user:${SECRET} https://host`), "curl -u user:… https://host");

  // Record made-up runs covering every command example AND every other stored text field.
  const longReq = `${"Please confirm ".repeat(12)}token=${SECRET}`;
  const proj: T3Projection = {
    runs: [
      {
        id: "run-secrets",
        ordinal: 1,
        providerInstanceId: "claudeAgent",
        status: "failed",
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T10:00:10.000Z",
        failure: { class: "auth_error", message: `Bad cookie=${SECRET} ${"detail ".repeat(25)}` },
      },
      {
        id: "run-normal",
        ordinal: 2,
        providerInstanceId: "claudeAgent",
        status: "completed",
        startedAt: "2026-11-06T10:01:00.000Z",
        completedAt: "2026-11-06T10:01:05.000Z",
      },
    ],
    turnItems: [
      ...KEY_CASES.map((c, i) => ({
        id: `cmd-${i}`,
        runId: "run-secrets",
        kind: "command_execution",
        input: c.input,
        status: "completed",
      })),
      { id: "fs-secret", runId: "run-secrets", kind: "file_search", pattern: `password=${SECRET} ${"a".repeat(130)}`, status: "completed" },
      { id: "ws-secret", runId: "run-secrets", kind: "web_search", query: `Authorization: Bearer ${SECRET} ${"b".repeat(130)}`, status: "completed" },
      { id: "sub-secret", runId: "run-secrets", kind: "subagent", description: `Check key=${SECRET} ${"c".repeat(130)}`, status: "completed" },
      { id: "req-secret", runId: "run-secrets", kind: "approval_request", question: longReq, status: "approved" },
      { id: "tool-secret", runId: "run-secrets", kind: "dynamic_tool", toolName: "Grep", input: { pattern: `cookie=${SECRET}` }, status: "completed" },
      { id: "path-secret", runId: "run-secrets", kind: "dynamic_tool", toolName: "Read", input: { file_path: `/tmp/token=${SECRET}.txt` }, status: "completed" },
      { id: "err-secret", runId: "run-secrets", kind: "error", failure: { class: "auth_error", message: `Proxy-Authorization: Basic ${SECRET}` }, status: "failed" },
      // Normal commands and filenames on run 2 must remain unchanged.
      { id: "ok-1", runId: "run-normal", kind: "command_execution", input: "git status --short", status: "completed" },
      { id: "ok-2", runId: "run-normal", kind: "command_execution", input: "npm test", status: "completed" },
      { id: "ok-3", runId: "run-normal", kind: "command_execution", input: 'rg "budget" Areas/', status: "completed" },
      { id: "ok-4", runId: "run-normal", kind: "command_execution", input: "mkdir -p Areas/Finances", status: "completed" },
      { id: "ok-5", runId: "run-normal", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/Areas/Finances/2026-11-06-quarterly-budget-review.md" }, status: "completed" },
    ],
    messages: [],
  };

  const mapped = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix3-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-sec", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => mapped, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });
    await recorder.recordThread("th-sec");

    // Dump BOTH tables whole and verify NO secret appears anywhere in any column.
    const dump = JSON.stringify({
      runs: db.prepare("SELECT * FROM vault_runs").all(),
      steps: db.prepare("SELECT * FROM vault_run_steps").all(),
    });
    const uniqueSecrets = new Set(KEY_CASES.map((c) => c.secret));
    for (const s of uniqueSecrets) {
      assert.ok(!dump.includes(s), `database dump leaked secret "${s}"`);
    }
    assert.ok(!dump.includes("HIDDEN="), "second line of multiline command leaked into DB");

    // Verify 120-character cap on request, search, web search, subagent, error_message.
    const secDetail = recorder.get("run-secrets")!;
    assert.ok((secDetail.run.error_message?.length ?? 0) <= 120, `error_message > 120: ${secDetail.run.error_message?.length}`);
    const reqStep = secDetail.steps.find((s) => s.item_id === sha("req-secret").slice(0, 16))!;
    assert.ok(reqStep.summary!.startsWith("Asked you: "));
    assert.ok(reqStep.summary!.length <= "Asked you: ".length + 120, `request text > 120: ${reqStep.summary!.length}`);
    const fsStep = secDetail.steps.find((s) => s.item_id === sha("fs-secret").slice(0, 16))!;
    assert.ok(fsStep.summary!.length <= "Searched files for ".length + 120);
    const wsStep = secDetail.steps.find((s) => s.item_id === sha("ws-secret").slice(0, 16))!;
    assert.ok(wsStep.summary!.length <= "Searched the web for ".length + 120);
    const subStep = secDetail.steps.find((s) => s.item_id === sha("sub-secret").slice(0, 16))!;
    assert.ok(subStep.summary!.length <= "Ran subagent: ".length + 120);

    // Verify normal commands and filenames are stored unchanged.
    const okDetail = recorder.get("run-normal")!;
    assert.equal(okDetail.steps[0]!.summary, "Ran git status --short");
    assert.equal(okDetail.steps[1]!.summary, "Ran npm test");
    assert.equal(okDetail.steps[2]!.summary, 'Ran rg "budget" Areas/');
    assert.equal(okDetail.steps[3]!.summary, "Ran mkdir -p Areas/Finances");
    assert.equal(okDetail.steps[4]!.target_path, "Areas/Finances/2026-11-06-quarterly-budget-review.md");
    assert.equal(okDetail.steps[4]!.summary, "Read 2026-11-06-quarterly-budget-review.md");

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 4: errors store class and first line of message, never anything from stdout, stderr, or output on", async () => {
  const proj: T3Projection = {
    runs: [
      {
        id: "run-err-1",
        ordinal: 1,
        providerInstanceId: "claudeAgent",
        status: "failed",
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T10:00:05.000Z",
        failure: {
          class: "command_error",
          message: "Command failed: curl -u user:abc123 https://api.example.com stdout: secret-file-contents\nsecond-line-leak",
        },
      },
      {
        id: "run-err-2",
        ordinal: 2,
        providerInstanceId: "codex",
        status: "failed",
        startedAt: "2026-11-06T10:01:00.000Z",
        completedAt: "2026-11-06T10:01:05.000Z",
        failure: {
          class: "tool_error",
          message: "Script crashed; stderr: private-stderr-data",
        },
      },
      {
        id: "run-err-3",
        ordinal: 3,
        providerInstanceId: "codex",
        status: "failed",
        startedAt: "2026-11-06T10:02:00.000Z",
        completedAt: "2026-11-06T10:02:05.000Z",
        failure: {
          class: "exec_error",
          message: "Tool aborted (output: secret-tool-output)",
        },
      },
      {
        id: "run-err-4",
        ordinal: 4,
        providerInstanceId: "codex",
        status: "failed",
        startedAt: "2026-11-06T10:03:00.000Z",
        completedAt: "2026-11-06T10:03:05.000Z",
        failure: {
          class: "exec_error",
          message: "STDOUT: leaked-immediately",
        },
      },
    ],
    turnItems: [
      {
        id: "e-1",
        runId: "run-err-1",
        kind: "error",
        status: "failed",
        failure: {
          class: "command_error",
          message: "Command failed: curl -u user:abc123 https://api.example.com stdout: secret-file-contents\nsecond-line-leak",
        },
      },
      {
        id: "e-2",
        runId: "run-err-2",
        kind: "error",
        status: "failed",
        failure: {
          class: "tool_error",
          message: "Script crashed; stderr: private-stderr-data",
        },
      },
      {
        id: "e-3",
        runId: "run-err-3",
        kind: "error",
        status: "failed",
        failure: {
          class: "exec_error",
          message: "Tool aborted (output: secret-tool-output)",
        },
      },
      {
        id: "e-4",
        runId: "run-err-4",
        kind: "error",
        status: "failed",
        failure: {
          class: "exec_error",
          message: "STDOUT: leaked-immediately",
        },
      },
    ],
    messages: [],
  };

  const mapped = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix4-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-err", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => mapped, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });
    await recorder.recordThread("th-err");

    const r1 = recorder.get("run-err-1")!;
    assert.equal(r1.run.error_class, "command_error");
    assert.equal(r1.run.error_message, "Command failed: curl -u user:… https://api.example.com");
    assert.equal(r1.steps[0]!.summary, "Failed: command_error: Command failed: curl -u user:… https://api.example.com");

    const r2 = recorder.get("run-err-2")!;
    assert.equal(r2.run.error_class, "tool_error");
    assert.equal(r2.run.error_message, "Script crashed");
    assert.equal(r2.steps[0]!.summary, "Failed: tool_error: Script crashed");

    const r3 = recorder.get("run-err-3")!;
    assert.equal(r3.run.error_class, "exec_error");
    assert.equal(r3.run.error_message, "Tool aborted");
    assert.equal(r3.steps[0]!.summary, "Failed: exec_error: Tool aborted");

    const r4 = recorder.get("run-err-4")!;
    assert.equal(r4.run.error_class, "exec_error");
    assert.equal(r4.run.error_message, null);
    assert.equal(r4.steps[0]!.summary, "Failed: exec_error");

    const dumpValues = JSON.stringify([
      ...db.prepare("SELECT * FROM vault_runs").all().flatMap((r) => Object.values(r as Record<string, unknown>)),
      ...db.prepare("SELECT * FROM vault_run_steps").all().flatMap((r) => Object.values(r as Record<string, unknown>)),
    ]);
    for (const forbidden of [
      "abc123",
      "secret-file-contents",
      "second-line-leak",
      "private-stderr-data",
      "secret-tool-output",
      "leaked-immediately",
      "stdout",
      "stderr",
      "output",
    ]) {
      assert.ok(!dumpValues.toLowerCase().includes(forbidden.toLowerCase()), `database dump leaked "${forbidden}"`);
    }
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 5: without runId, each reply pairs with the run that ended nearest within 5s, at most once per run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix5-"));
  try {
    const root = join(dir, "vault");
    const state = join(dir, "state");
    writeFiles(root, BASE_FILES);
    const clock = fixedClock("2026-11-06T10:10:00.000Z");

    const threadMessagesById = new Map<string, { id: string; role: "user" | "assistant"; text: string; streaming: boolean; createdAt: string; runId?: string }[]>([
      [
        "th-fail-then-ok",
        [
          { id: "m-u1", role: "user", text: "First try", streaming: false, createdAt: "2026-11-06T10:00:00.000Z" },
          { id: "m-u2", role: "user", text: "Second try", streaming: false, createdAt: "2026-11-06T10:00:03.000Z" },
          { id: "m-a2", role: "assistant", text: "Here is the answer.", streaming: false, createdAt: "2026-11-06T10:00:05.100Z" },
        ],
      ],
      [
        "th-two-quick",
        [
          { id: "q-u1", role: "user", text: "Quick 1", streaming: false, createdAt: "2026-11-06T10:01:00.000Z" },
          { id: "q-a1", role: "assistant", text: "Reply 1", streaming: false, createdAt: "2026-11-06T10:01:02.100Z" },
          { id: "q-u2", role: "user", text: "Quick 2", streaming: false, createdAt: "2026-11-06T10:01:02.200Z" },
          { id: "q-a2", role: "assistant", text: "Reply 2", streaming: false, createdAt: "2026-11-06T10:01:03.050Z" },
        ],
      ],
      [
        "th-far-after-fail",
        [
          { id: "f-u1", role: "user", text: "Later", streaming: false, createdAt: "2026-11-06T10:02:00.000Z" },
          { id: "f-a1", role: "assistant", text: "Answered 8s after failed run", streaming: false, createdAt: "2026-11-06T10:02:08.000Z" },
        ],
      ],
      [
        "th-trig-and-user",
        [
          { id: "tu-u1", role: "user", text: "Trigger run", streaming: false, createdAt: "2026-11-06T10:03:00.000Z" },
          { id: "tu-a1", role: "assistant", text: "Trigger reply", streaming: false, createdAt: "2026-11-06T10:03:00.050Z" },
          { id: "tu-u2", role: "user", text: "User follow-up", streaming: false, createdAt: "2026-11-06T10:03:00.100Z" },
          { id: "tu-a2", role: "assistant", text: "User reply", streaming: false, createdAt: "2026-11-06T10:03:00.420Z" },
        ],
      ],
      [
        "th-user-same-time",
        [
          { id: "us-u1", role: "user", text: "Chat at same moment", streaming: false, createdAt: "2026-11-06T10:03:00.000Z" },
          { id: "us-a1", role: "assistant", text: "Chat reply", streaming: false, createdAt: "2026-11-06T10:03:00.050Z" },
        ],
      ],
    ]);

    const demo = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
    const stubEngine: BotEngine = {
      kind: "demo",
      start: () => demo.start(),
      stop: () => demo.stop(),
      ensureProject: (p, t, k) => demo.ensureProject(p, t, k),
      launch: (a) => demo.launch(a),
      send: (id, text) => demo.send(id, text),
      interrupt: (id) => demo.interrupt(id),
      archive: (id) => demo.archive(id),
      setModel: (id, m) => demo.setModel(id, m),
      threads: () => [...threadMessagesById.keys()].map((id) => ({
        id, projectId: "p1", title: id, state: "idle" as const,
        createdAt: "2026-11-06T10:00:00.000Z", updatedAt: "2026-11-06T10:04:00.000Z",
        lastRunAt: "2026-11-06T10:04:00.000Z", archived: false,
      })),
      thread: (id) => stubEngine.threads().find((t) => t.id === id),
      messages: async (id) => threadMessagesById.get(id) ?? [],
      runs: async () => [],
      onThread: (fn) => demo.onThread(fn),
      models: () => demo.models(),
      providers: () => demo.providers(),
    };

    const app = await VaultApp.open({ root, stateDir: state, clock, engine: stubEngine, watcher: new ManualWatcher(), appSandbox: "none" });
    try {
      const alpha = botFor(app, "Projects/Alpha");
      const insThread = app.db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)");
      insThread.run("th-fail-then-ok", alpha, "chat", "2026-11-06T10:00:00.000Z");
      insThread.run("th-two-quick", alpha, "chat", "2026-11-06T10:01:00.000Z");
      insThread.run("th-far-after-fail", alpha, "chat", "2026-11-06T10:02:00.000Z");
      insThread.run("th-trig-and-user", alpha, "trigger", "2026-11-06T10:03:00.000Z");
      insThread.run("th-user-same-time", alpha, "chat", "2026-11-06T10:03:00.000Z");

      const insRun = app.db.prepare(
        `INSERT INTO vault_runs (
          run_id, thread_id, bot_id, origin, status, started_at, completed_at, duration_ms,
          input_tokens, output_tokens, usage_status, steps
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // 1. Failed run with no reply (ended 10:00:02) followed by good run (ended 10:00:05).
      insRun.run("run-failed-empty", "th-fail-then-ok", alpha, "chat", "failed", "2026-11-06T10:00:00.000Z", "2026-11-06T10:00:02.000Z", 2000, null, null, "unavailable", 1);
      insRun.run("run-good-second", "th-fail-then-ok", alpha, "chat", "completed", "2026-11-06T10:00:03.000Z", "2026-11-06T10:00:05.000Z", 2000, 1000, 200, "reported", 3);

      // 2. Two quick runs 2s apart.
      insRun.run("run-quick-1", "th-two-quick", alpha, "chat", "completed", "2026-11-06T10:01:00.000Z", "2026-11-06T10:01:01.000Z", 1000, 1000, 100, "reported", 2);
      insRun.run("run-quick-2", "th-two-quick", alpha, "chat", "completed", "2026-11-06T10:01:02.200Z", "2026-11-06T10:01:03.000Z", 800, 2000, 200, "reported", 4);

      // 3. Failed run 8s before an unpaired reply -> outside 5s window.
      insRun.run("run-far-fail", "th-far-after-fail", alpha, "chat", "failed", "2026-11-06T10:01:59.000Z", "2026-11-06T10:02:00.000Z", 1000, null, null, "unavailable", 1);

      // 4. Trigger and user runs at the same time (both in one thread and across separate threads).
      insRun.run("run-trig-1", "th-trig-and-user", alpha, "trigger", "completed", "2026-11-06T10:02:59.000Z", "2026-11-06T10:03:00.000Z", 1000, 3000, 300, "reported", 2);
      insRun.run("run-trig-2", "th-trig-and-user", alpha, "trigger", "completed", "2026-11-06T10:03:00.100Z", "2026-11-06T10:03:00.400Z", 300, 4000, 400, "reported", 5);
      insRun.run("run-chat-same", "th-user-same-time", alpha, "chat", "completed", "2026-11-06T10:02:59.000Z", "2026-11-06T10:03:00.000Z", 1000, 5000, 500, "reported", 6);

      // Assert case 1: failed run with no reply does NOT attach to the subsequent good reply.
      const m1 = await app.threadMessages("th-fail-then-ok");
      const a1 = m1.find((m) => m.id === "m-a2")!;
      assert.equal(a1.run_id, "run-good-second");
      assert.equal(a1.run?.status, "completed");
      assert.equal(a1.run?.steps, 3);
      assert.ok(!m1.some((m) => m.run_id === "run-failed-empty"), "unpaired failed run shows nowhere in conversation");

      // Assert case 2: two quick runs pair with their nearest replies cleanly, one-to-one.
      const m2 = await app.threadMessages("th-two-quick");
      assert.equal(m2.find((m) => m.id === "q-a1")?.run_id, "run-quick-1");
      assert.equal(m2.find((m) => m.id === "q-a2")?.run_id, "run-quick-2");

      // Assert case 3: reply > 5s after failed run gets no run line.
      const m3 = await app.threadMessages("th-far-after-fail");
      assert.equal(m3.find((m) => m.id === "f-a1")?.run, undefined);

      // Assert case 4: trigger + user at the same time stay isolated and pair 1-to-1.
      const m4 = await app.threadMessages("th-trig-and-user");
      assert.equal(m4.find((m) => m.id === "tu-a1")?.run_id, "run-trig-1");
      assert.equal(m4.find((m) => m.id === "tu-a2")?.run_id, "run-trig-2");
      const m5 = await app.threadMessages("th-user-same-time");
      assert.equal(m5.find((m) => m.id === "us-a1")?.run_id, "run-chat-same");
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 6: re-recording an existing run fills missing usage and adds new steps without ever deleting steps or lowering numbers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix6-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-half", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");

    let currentRuns: EngineRun[] = [
      {
        runId: "run-half-1",
        provider: "claude",
        model: "claude-sonnet-5-5",
        status: "completed",
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T10:00:10.000Z",
        durationMs: 10_000,
        usageStatus: "unavailable",
        steps: [
          { itemId: "s-1", seq: 1, kind: "dynamic_tool", toolName: "Read", targetPath: "Areas/Budget.md", inVault: true, summary: "Read Budget.md" },
        ],
      },
    ];
    let recordedEvents = 0;
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => currentRuns, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      onRecorded: () => { recordedEvents++; },
    });

    const h1 = sha("s-1").slice(0, 16);
    const h2 = sha("s-2").slice(0, 16);
    const h3 = sha("s-3").slice(0, 16);

    // 1. Initial half-recorded run (no usage, 1 step).
    assert.equal(await recorder.recordThread("th-half"), 1);
    assert.equal(recordedEvents, 1);
    let got = recorder.get("run-half-1")!;
    assert.equal(got.run.usage_status, "unavailable");
    assert.equal(got.run.total_tokens, null);
    assert.equal(got.run.steps, 1);
    assert.deepEqual(got.steps.map((s) => s.item_id), [h1]);

    // Recording the exact same half reading again changes nothing.
    assert.equal(await recorder.recordThread("th-half"), 0);
    assert.equal(recordedEvents, 1);

    // 2. Late usage arrives along with step s-2.
    currentRuns = [
      {
        ...currentRuns[0]!,
        inputTokens: 12_000,
        outputTokens: 1_500,
        cachedInputTokens: 6_000,
        usageStatus: "reported",
        steps: [
          ...currentRuns[0]!.steps,
          { itemId: "s-2", seq: 2, kind: "command_execution", summary: "Ran npm test", exitCode: 0 },
        ],
      },
    ];
    assert.equal(await recorder.recordThread("th-half"), 1);
    assert.equal(recordedEvents, 2);
    got = recorder.get("run-half-1")!;
    assert.equal(got.run.usage_status, "reported");
    assert.equal(got.run.input_tokens, 12_000);
    assert.equal(got.run.output_tokens, 1_500);
    assert.equal(got.run.cached_input_tokens, 6_000);
    assert.equal(got.run.total_tokens, 13_500);
    assert.equal(got.run.steps, 2);
    assert.deepEqual(got.steps.map((s) => s.item_id), [h1, h2]);

    // Recording the exact same complete reading again changes nothing.
    assert.equal(await recorder.recordThread("th-half"), 0);
    assert.equal(recordedEvents, 2);

    // 3. Window drops early step s-1, adds s-3, and carries degraded usage/numbers.
    currentRuns = [
      {
        ...currentRuns[0]!,
        durationMs: 2_000, // lower than 10_000 -> must NOT lower
        inputTokens: 4_000, // lower than 12_000 -> must NOT lower
        outputTokens: 500, // lower than 1_500 -> must NOT lower
        usageStatus: "partial", // lower than reported -> must NOT downgrade
        steps: [
          { itemId: "s-2", seq: 1, kind: "command_execution", summary: "Ran npm test", exitCode: 0 },
          { itemId: "s-3", seq: 2, kind: "file_change", targetPath: "Areas/Budget.md", inVault: true, summary: "Edited Budget.md (+2 −1)", additions: 2, deletions: 1 },
        ],
      },
    ];
    assert.equal(await recorder.recordThread("th-half"), 1);
    assert.equal(recordedEvents, 3);
    got = recorder.get("run-half-1")!;
    assert.equal(got.run.usage_status, "reported");
    assert.equal(got.run.duration_ms, 10_000);
    assert.equal(got.run.input_tokens, 12_000);
    assert.equal(got.run.output_tokens, 1_500);
    assert.equal(got.run.cached_input_tokens, 6_000);
    assert.equal(got.run.steps, 3);
    assert.deepEqual(got.steps.map((s) => s.item_id), [h1, h2, h3]);

    // 4. Shrinking reading (only s-3, unavailable usage) changes nothing.
    currentRuns = [
      {
        ...currentRuns[0]!,
        durationMs: 1_000,
        inputTokens: undefined,
        outputTokens: undefined,
        cachedInputTokens: undefined,
        usageStatus: "unavailable",
        steps: [
          { itemId: "s-3", seq: 1, kind: "file_change", targetPath: "Areas/Budget.md", inVault: true, summary: "Edited Budget.md (+2 −1)", additions: 2, deletions: 1 },
        ],
      },
    ];
    assert.equal(await recorder.recordThread("th-half"), 0);
    assert.equal(recordedEvents, 3);
    got = recorder.get("run-half-1")!;
    assert.equal(got.run.usage_status, "reported");
    assert.equal(got.run.total_tokens, 13_500);
    assert.equal(got.run.steps, 3);
    assert.deepEqual(got.steps.map((s) => s.item_id), [h1, h2, h3]);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 7: catch-up skips already-stored threads on restart, 500 failures log one line, and thread load retries at most once in 10 min", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix7-"));
  try {
    // Part A: second start reads nothing; only newly active threads are read.
    const db = openDb(join(dir, "vault.db"));
    const clock = fixedClock("2026-11-06T12:00:00.000Z");
    const insThread = db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)");
    const threadSummaries: { id: string; title: string; updatedAt: string; lastRunAt: string }[] = [];
    const runsByThread = new Map<string, EngineRun[]>();

    for (let i = 0; i < 10; i++) {
      const tid = `th-c-${i}`;
      const doneAt = `2026-11-06T10:00:${String(i).padStart(2, "0")}.000Z`;
      insThread.run(tid, "bot-fin", "chat", "2026-11-06T09:59:00.000Z");
      threadSummaries.push({ id: tid, title: `Thread ${i}`, updatedAt: "2026-11-06T10:30:00.000Z", lastRunAt: doneAt });
      runsByThread.set(tid, [{
        runId: `run-c-${i}`,
        provider: "claude",
        model: "claude-sonnet-5-5",
        status: "completed",
        startedAt: "2026-11-06T09:59:50.000Z",
        completedAt: doneAt,
        durationMs: 10_000,
        inputTokens: 1000,
        outputTokens: 200,
        usageStatus: "reported",
        steps: [],
      }]);
    }

    let readCount = 0;
    const engine = {
      threads: () => threadSummaries,
      thread: (id: string) => threadSummaries.find((t) => t.id === id),
      async runs(threadId: string): Promise<EngineRun[]> {
        readCount++;
        return runsByThread.get(threadId) ?? [];
      },
    };
    const threadMeta = (id: string) => {
      const r = db.prepare("SELECT bot_id, origin FROM vault_threads WHERE thread_id = ?").get(id) as { bot_id: string; origin: string } | undefined;
      return r ? { botId: r.bot_id, origin: r.origin } : undefined;
    };

    const catchUp1 = makeFakeClockAndTimers(clock.now().toISOString());
    const rec1 = new RunRecorder({ db, engine, now: catchUp1.now, timers: catchUp1.timers, tz: () => "UTC", threadMeta, catchUpDelayMs: 0 });
    rec1.startCatchUp();
    await catchUp1.advance(0, () => rec1.flush());
    assert.equal(readCount, 10, "first start reads all 10 unrecorded threads");
    await rec1.stop();

    // Second start: every thread's latest finished run is already stored -> 0 reads!
    readCount = 0;
    const catchUp2 = makeFakeClockAndTimers(clock.now().toISOString());
    const rec2 = new RunRecorder({ db, engine, now: catchUp2.now, timers: catchUp2.timers, tz: () => "UTC", threadMeta, catchUpDelayMs: 0 });
    rec2.startCatchUp();
    await catchUp2.advance(0, () => rec2.flush());
    assert.equal(readCount, 0, "second start reads nothing when latest runs are already stored");
    await rec2.stop();

    // One thread gets a newer finished run -> third start reads only that 1 thread.
    const newerAt = "2026-11-06T11:00:00.000Z";
    threadSummaries[3]!.lastRunAt = newerAt;
    runsByThread.get("th-c-3")!.push({
      runId: "run-c-3-new",
      provider: "claude",
      model: "claude-sonnet-5-5",
      status: "completed",
      startedAt: "2026-11-06T10:59:50.000Z",
      completedAt: newerAt,
      durationMs: 10_000,
      inputTokens: 1500,
      outputTokens: 300,
      usageStatus: "reported",
      steps: [],
    });
    const catchUp3 = makeFakeClockAndTimers(clock.now().toISOString());
    const rec3 = new RunRecorder({ db, engine, now: catchUp3.now, timers: catchUp3.timers, tz: () => "UTC", threadMeta, catchUpDelayMs: 0 });
    rec3.startCatchUp();
    await catchUp3.advance(0, () => rec3.flush());
    assert.equal(readCount, 1, "third start reads only the one thread with a newer finished run");
    assert.ok(rec3.get("run-c-3-new"), "new run recorded");
    await rec3.stop();
    db.close();

    // Part B: 500 failing runtime reads log exactly one line per start.
    const failDb = openDb(join(dir, "fail500.db"));
    const failIns = failDb.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 500; i++) {
      failIns.run(`th-fail-${i}`, "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    }
    const failLogs: string[] = [];
    const failRec = new RunRecorder({
      db: failDb,
      engine: {
        threads: () => [],
        thread: () => undefined,
        runs: async () => { throw new Error("runtime unreachable"); },
      },
      now: () => clock.now(),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      log: (line) => failLogs.push(line),
    });
    for (let i = 0; i < 500; i++) {
      await failRec.recordThread(`th-fail-${i}`);
    }
    assert.equal(failLogs.length, 1, `expected 1 log line for 500 failures, got ${failLogs.length}`);
    assert.match(failLogs[0]!, /\bError\b/);
    assert.ok(!failLogs[0]!.includes("runtime unreachable"), "log line must not echo error message body");
    await failRec.stop();
    failDb.close();

    // Part C: conversation load asks the runtime for a missing run at most once in 10 minutes per thread.
    const root = join(dir, "vault");
    const state = join(dir, "state");
    writeFiles(root, BASE_FILES);
    const loadClock = fixedClock("2026-11-06T10:00:00.000Z");
    const demo = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => loadClock.now() });
    let loadReads = 0;
    const loadEngine: BotEngine = {
      kind: "demo",
      start: () => demo.start(),
      stop: () => demo.stop(),
      ensureProject: (p, t, k) => demo.ensureProject(p, t, k),
      launch: (a) => demo.launch(a),
      send: (id, text) => demo.send(id, text),
      interrupt: (id) => demo.interrupt(id),
      archive: (id) => demo.archive(id),
      setModel: (id, m) => demo.setModel(id, m),
      threads: () => [
        { id: "th-miss-1", projectId: "p1", title: "Missing 1", state: "idle", createdAt: "2026-11-06T09:50:00.000Z", updatedAt: "2026-11-06T09:55:00.000Z", lastRunAt: "2026-11-06T09:55:00.000Z", archived: false },
        { id: "th-miss-2", projectId: "p1", title: "Missing 2", state: "idle", createdAt: "2026-11-06T09:50:00.000Z", updatedAt: "2026-11-06T09:55:00.000Z", lastRunAt: "2026-11-06T09:55:00.000Z", archived: false },
      ],
      thread: (id) => loadEngine.threads().find((t) => t.id === id),
      messages: async () => [
        { id: "m-1", role: "assistant", text: "Reply without stored run", streaming: false, createdAt: "2026-11-06T09:55:00.000Z", runId: "run-missing" },
      ],
      runs: async () => { loadReads++; return []; },
      onThread: (fn) => demo.onThread(fn),
      models: () => demo.models(),
      providers: () => demo.providers(),
    };
    const app = await VaultApp.open({ root, stateDir: state, clock: loadClock, engine: loadEngine, watcher: new ManualWatcher(), appSandbox: "none" });
    try {
      const alpha = botFor(app, "Projects/Alpha");
      app.db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
        .run("th-miss-1", alpha, "chat", "2026-11-06T09:50:00.000Z");
      app.db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
        .run("th-miss-2", alpha, "chat", "2026-11-06T09:50:00.000Z");

      await app.threadMessages("th-miss-1");
      await app.runs.flush();
      assert.equal(loadReads, 1, "first load asks runtime once");

      // Repeated loads within 10 minutes do not ask again.
      loadClock.advance(60_000);
      await app.threadMessages("th-miss-1");
      await app.runs.flush();
      assert.equal(loadReads, 1, "reload after 1 min is throttled");

      // A different thread has its own independent 10-minute window.
      await app.threadMessages("th-miss-2");
      await app.runs.flush();
      assert.equal(loadReads, 2, "other thread can ask once");

      loadClock.advance(8 * 60_000 + 59_000); // total 9m59s since th-miss-1's first load
      await app.threadMessages("th-miss-1");
      await app.runs.flush();
      assert.equal(loadReads, 2, "reload at 9m59s is still throttled");

      loadClock.advance(1_000); // 10m00s elapsed
      await app.threadMessages("th-miss-1");
      await app.runs.flush();
      assert.equal(loadReads, 3, "reload after 10 min may ask once again");
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix 8: stop() aborts hanging runtime reads and returns within 200 ms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fix8-"));
  // Real HTTP server that accepts bounded projection requests and never responds.
  let reqReceived!: () => void;
  const reqArrived = new Promise<void>((r) => { reqReceived = r; });
  const reqClosed = deferred<void>();
  const hangingServer = createServer((req) => {
    req.on("close", reqClosed.resolve);
    reqReceived();
    // Intentionally never end the response.
  });
  await new Promise<void>((r) => hangingServer.listen(0, "127.0.0.1", r));
  const addr = hangingServer.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-hang", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");

    // 1. Real T3Client + T3Engine against a hanging HTTP runtime.
    const t3 = new T3Engine({
      baseDir: join(dir, "t3"),
      vaultRoot: "/vault",
      homes: { claude: join(dir, "c"), codex: join(dir, "x") },
      bin: "fixture",
    });
    const client = new T3Client({ baseUrl: `http://127.0.0.1:${addr.port}`, token: async () => "test-token" });
    (t3 as unknown as { client: T3Client }).client = client;

    const logs: string[] = [];
    const rec1 = new RunRecorder({
      db,
      engine: t3,
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      log: (line) => logs.push(line),
    });

    const p1 = rec1.recordThread("th-hang");
    await within(reqArrived, "HTTP runtime never received the hanging request");
    await promptly(() => rec1.stop(), "stop() did not promptly abort the runtime request", 200);
    await p1;
    assert.equal(logs.length, 0, "aborting during stop() should not log an error");
    await within(reqClosed.promise, "underlying HTTP fetch to runtime was not aborted", 20);
    client.close();

    // 2. Signal-ignoring hanging engine promise also finishes stop() without a reply.
    const rec2 = new RunRecorder({
      db,
      engine: {
        threads: () => [],
        thread: () => undefined,
        runs: () => new Promise<EngineRun[]>(() => { /* never resolves */ }),
      },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });
    void rec2.recordThread("th-hang");
    await promptly(() => rec2.stop(), "stop() did not promptly finish on a never-answering engine", 200);

    db.close();
  } finally {
    hangingServer.closeAllConnections();
    await new Promise<void>((r) => hangingServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 2. Idempotency, retention, catch-up, fault tolerance

test("RunRecorder records idempotently, enforces 30d step and 400d run retention, and catches up recent threads in background", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-rec-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    const clock = fixedClock("2026-11-06T12:00:00.000Z");
    const { projection } = fixture("t3-bounded-full.json");
    const mapped = mapT3ProjectionRuns(projection, { vaultRoot: "/vault" }).runs;

    // Seed vault_threads with a recent thread and an old thread (40 days ago).
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-full-001", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-old-001", "bot-fin", "trigger", "2026-09-20T10:00:00.000Z");

    const oldRun: EngineRun = {
      runId: "run-45d-ago",
      provider: "claude",
      model: "claude-sonnet-5-5",
      status: "completed",
      startedAt: "2026-09-20T10:00:00.000Z",
      completedAt: "2026-09-20T10:00:10.000Z",
      durationMs: 10_000,
      inputTokens: 1000,
      outputTokens: 200,
      usageStatus: "reported",
      steps: [{ itemId: "s-old", seq: 1, kind: "file_search", summary: "Searched files" }],
    };

    const fetched: string[] = [];
    const fakeEngine = {
      threads: () => [
        { id: "th-full-001", title: "Budget review", updatedAt: "2026-11-06T10:02:30.000Z", lastRunAt: "2026-11-06T10:01:13.000Z" },
        { id: "th-old-001", title: "Ancient", updatedAt: "2026-09-20T10:00:10.000Z", lastRunAt: "2026-09-20T10:00:10.000Z" },
      ],
      thread: (id: string) => fakeEngine.threads().find((t) => t.id === id),
      async runs(threadId: string): Promise<EngineRun[]> {
        fetched.push(threadId);
        if (threadId === "th-full-001") return mapped;
        if (threadId === "th-old-001") return [oldRun];
        return [];
      },
    };

    const catchUp = makeFakeClockAndTimers(clock.now().toISOString());
    const recorder = new RunRecorder({
      timers: catchUp.timers,
      db,
      engine: fakeEngine,
      now: () => clock.now(),
      tz: () => "UTC",
      threadMeta: (id) => {
        const r = db.prepare("SELECT bot_id, origin FROM vault_threads WHERE thread_id = ?").get(id) as { bot_id: string; origin: string } | undefined;
        return r ? { botId: r.bot_id, origin: r.origin } : undefined;
      },
      catchUpDelayMs: 15,
    });

    // Background catch-up does not block and only touches threads active within 30 days.
    recorder.startCatchUp();
    assert.equal(fetched.length, 0, "catch-up is asynchronous and never runs synchronously during open");
    await catchUp.advance(14, () => recorder.flush());
    assert.deepEqual(fetched, [], "catch-up waits for its scheduled start");
    await catchUp.advance(1, () => recorder.flush());
    assert.deepEqual(fetched, ["th-full-001"], "old thread (>30d) skipped during catch-up");

    // Recording twice changes nothing (idempotent by run_id).
    const secondInsert = await recorder.recordThread("th-full-001");
    assert.equal(secondInsert, 0);
    const runCount = Number((db.prepare("SELECT COUNT(*) AS n FROM vault_runs").get() as { n: number }).n);
    const stepCount = Number((db.prepare("SELECT COUNT(*) AS n FROM vault_run_steps").get() as { n: number }).n);
    assert.equal(runCount, 2);
    assert.equal(stepCount, 11); // 10 in run 1 + 1 error step in run 2

    // Record a run that is 45 days old: run is stored, steps are skipped because >30 days.
    const oldInserted = await recorder.recordThread("th-old-001");
    assert.equal(oldInserted, 1);
    const oldDetail = recorder.get("run-45d-ago")!;
    assert.equal(oldDetail.run.steps, 1);
    assert.equal(oldDetail.steps.length, 0);
    assert.equal(oldDetail.steps_pruned, true);

    // Advance 31 days: prune removes steps of Nov 6 runs while keeping their vault_runs rows.
    clock.advance(31 * 24 * 3600_000);
    const p1 = recorder.prune();
    assert.equal(p1.stepsDeleted, 11);
    assert.equal(p1.runsDeleted, 0);
    const r1After31 = recorder.get("run:thread:th-full-001:ordinal:1")!;
    assert.equal(r1After31.steps.length, 0);
    assert.equal(r1After31.steps_pruned, true);
    assert.equal(r1After31.run.total_tokens, 19_000);

    // Advance past 400 days total: prune removes all expired runs.
    clock.advance(375 * 24 * 3600_000);
    const p2 = recorder.prune();
    assert.equal(p2.runsDeleted, 3);
    assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM vault_runs").get() as { n: number }).n), 0);

    await recorder.stop();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 3. Migration from start commit state

test("an existing state database from commit 3d82fdf opens cleanly and gets vault_runs and vault_run_steps without losing data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-migrate-"));
  const root = join(dir, "vault");
  const state = join(dir, "state");
  try {
    writeFiles(root, BASE_FILES);
    mkdirSync(join(root, ".peers"), { recursive: true });
    writeFileSync(join(root, ".peers", "vault.json"), JSON.stringify({ id: "vault-pre-r1" }));
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "settings.json"), JSON.stringify({
      name: "Existing", owner: "Sam", tz: "UTC",
      default_model: { provider: "claude", model: "claude-sonnet-5-5", thinking: "medium" },
    }));

    // Create exact schema at 3d82fdf (before vault_runs and vault_run_steps existed).
    const preDb = new DatabaseSync(join(state, "vault.db"));
    preDb.exec(`
      CREATE TABLE vault_users (user_id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL, disabled_at TEXT);
      CREATE TABLE vault_bots (bot_id TEXT PRIMARY KEY, folder TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0, def_json TEXT, project_id TEXT, project_path TEXT);
      CREATE TABLE vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE vault_threads (thread_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, origin TEXT NOT NULL, trigger_id TEXT, from_thread TEXT, seen_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE vault_thread_reads (user_id TEXT NOT NULL, thread_id TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (user_id, thread_id));
      CREATE TABLE vault_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, author TEXT NOT NULL, outside_scope INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, hooks_pending INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE vault_seen (path TEXT PRIMARY KEY, hash TEXT NOT NULL, seen_at TEXT NOT NULL);
      CREATE TABLE vault_user_seen (user_id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (user_id, path));
      CREATE TABLE vault_page_versions (path TEXT NOT NULL, n INTEGER NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL, author TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (path, n));
      CREATE TABLE vault_search_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE vault_annotations (annotation_id TEXT PRIMARY KEY, client_key TEXT UNIQUE NOT NULL, path TEXT NOT NULL, status TEXT NOT NULL, thread_id TEXT, user_id TEXT, doc TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE vault_idempotency (key TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE vault_devices (device_id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, user_id TEXT, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT);
      CREATE TABLE vault_pairing (code_hash TEXT PRIMARY KEY, user_id TEXT, expires_at TEXT NOT NULL, used_at TEXT);
      CREATE TABLE vault_app_grants (root TEXT PRIMARY KEY, grant_json TEXT NOT NULL, granted_at TEXT NOT NULL);
      CREATE TABLE vault_triggers (bot_id TEXT NOT NULL, trigger_id TEXT NOT NULL, pending TEXT NOT NULL DEFAULT '[]', first_pending_at TEXT, fired TEXT NOT NULL DEFAULT '[]', last_slot TEXT, PRIMARY KEY (bot_id, trigger_id));
      CREATE TABLE vault_push_subscriptions (device_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL, last_ok_at TEXT, last_error TEXT, failures INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE vault_push_told (user_id TEXT NOT NULL, key TEXT NOT NULL, told_at TEXT NOT NULL, PRIMARY KEY (user_id, key));
      CREATE TABLE vault_push_prefs (user_id TEXT PRIMARY KEY, asks INTEGER NOT NULL DEFAULT 1, waiting INTEGER NOT NULL DEFAULT 1, replies INTEGER NOT NULL DEFAULT 1, failures INTEGER NOT NULL DEFAULT 1, quiet_from TEXT, quiet_to TEXT, tz TEXT);
    `);
    preDb.prepare("INSERT INTO vault_users VALUES (?, ?, 'owner', ?, NULL)").run(OWNER_USER_ID, "Sam", "2026-10-01T00:00:00.000Z");
    preDb.prepare("INSERT INTO vault_devices VALUES (?, ?, ?, ?, ?, NULL, NULL)").run("dev-existing", "Mac", sha("existing-token-0123456789abcdef"), OWNER_USER_ID, "2026-10-01T00:00:00.000Z");
    preDb.prepare("INSERT INTO vault_threads VALUES (?, ?, 'chat', NULL, NULL, NULL, ?)").run("th-existing", "bot-alpha", "2026-10-02T00:00:00.000Z");
    preDb.prepare("INSERT INTO vault_meta VALUES ('migrated_user_seen', '1'), ('migrated_thread_reads', '1'), ('legacy_human_user', ?)").run(OWNER_USER_ID);
    preDb.close();

    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const engine = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
    const app = await VaultApp.open({ root, stateDir: state, clock, engine, watcher: new ManualWatcher(), appSandbox: "none" });
    try {
      const tables = (app.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
      assert.ok(tables.includes("vault_runs"), "vault_runs table created");
      assert.ok(tables.includes("vault_run_steps"), "vault_run_steps table created");
      // Existing data survived intact.
      assert.equal(app.getUser(OWNER_USER_ID)?.name, "Sam");
      assert.ok(app.db.prepare("SELECT 1 FROM vault_devices WHERE device_id = 'dev-existing'").get());
      assert.ok(app.db.prepare("SELECT 1 FROM vault_threads WHERE thread_id = 'th-existing'").get());

      // New runs record cleanly into the upgraded DB.
      const alpha = botFor(app, "Projects/Alpha");
      await app.send({ botId: alpha, text: "Check the plan" });
      await engine.idle();
      await app.runs.flush();
      assert.equal(app.botRuns(alpha, 10).length, 1);
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 4. DemoEngine runs & fault tolerance

test("DemoEngine produces scripted runs with 2-6 steps, real vault paths, and conversation summaries; engine.runs failures never break chat", async () => {
  const fx = await makeVault();
  try {
    const alpha = botFor(fx.app, "Projects/Alpha");
    const sent = await fx.app.send({ botId: alpha, text: "Where does Alpha stand?", context: { path: "Projects/Alpha/Plan.md" } });
    await fx.settle();

    const runs = await fx.engine.runs(sent.thread_id);
    assert.equal(runs.length, 1);
    const run = runs[0]!;
    assert.ok(run.steps.length >= 2 && run.steps.length <= 6, `expected 2-6 steps, got ${run.steps.length}`);
    assert.equal(run.usageStatus, "reported");
    assert.ok((run.inputTokens ?? 0) > 0 && (run.outputTokens ?? 0) > 0);
    assert.ok((run.durationMs ?? 0) > 0);
    assert.ok(run.steps.some((s) => s.targetPath === "Projects/Alpha/Plan.md"), "includes real vault path");

    // Conversation messages carry run_id and run summary.
    const msgs = await fx.app.threadMessages(sent.thread_id);
    const botMsg = msgs.find((m) => m.role === "bot")!;
    assert.equal(botMsg.run_id, run.runId);
    assert.ok(botMsg.run);
    assert.equal(botMsg.run.status, "completed");
    assert.equal(botMsg.run.steps, run.steps.length);
    assert.ok((botMsg.run.tokens ?? 0) > 0);

    // Failed demo run is also recorded.
    fx.engine.failNext = "rate limit reached";
    await fx.app.send({ botId: alpha, threadId: sent.thread_id, text: "Try again" });
    await fx.settle();
    const botRuns = fx.app.botRuns(alpha, 10);
    assert.equal(botRuns.length, 2);
    assert.equal(botRuns[0]!.status, "failed");
    assert.match(botRuns[0]!.error_message ?? "", /rate limit/);
  } finally {
    await fx.close();
  }

  // Tolerance: a throwing engine.runs() never stops a run from ending or GET /api/threads/:id from loading.
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-fault-"));
  try {
    const root = join(dir, "vault");
    const state = join(dir, "state");
    writeFiles(root, BASE_FILES);
    const clock = fixedClock("2026-11-06T10:00:00.000Z");
    const demo = new DemoEngine({ vaultRoot: root, delayMs: 0, now: () => clock.now() });
    const flakyEngine: BotEngine = {
      kind: "demo",
      start: () => demo.start(),
      stop: () => demo.stop(),
      ensureProject: (p, t, k) => demo.ensureProject(p, t, k),
      launch: (a) => demo.launch(a),
      send: (id, text) => demo.send(id, text),
      interrupt: (id) => demo.interrupt(id),
      archive: (id) => demo.archive(id),
      setModel: (id, m) => demo.setModel(id, m),
      threads: () => demo.threads(),
      thread: (id) => demo.thread(id),
      messages: (id) => demo.messages(id),
      runs: async () => { throw new Error("upstream projection exploded"); },
      onThread: (fn) => demo.onThread(fn),
      models: () => demo.models(),
      providers: () => demo.providers(),
    };
    const logs: string[] = [];
    const app = await VaultApp.open({ root, stateDir: state, clock, engine: flakyEngine, watcher: new ManualWatcher(), appSandbox: "none", log: (l) => logs.push(l) });
    const server = new VaultServer(app, { port: 0 });
    const port = await server.listen();
    try {
      const owner = await pairAs(port, server.createPairingCode(), "Owner");
      const alpha = botFor(app, "Projects/Alpha");
      const sent = await app.send({ botId: alpha, text: "Still loads?" });
      await demo.idle();
      await app.runs.flush();
      const res = await call(port, `/api/threads/${encodeURIComponent(sent.thread_id)}`, { headers: { cookie: owner.cookie } });
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body) as { messages: { role: string; run?: unknown }[] };
      assert.ok(body.messages.some((m) => m.role === "bot"), "conversation still loads when runs() fails");
      assert.ok(logs.some((l) => l.includes("runs: failed to record runs from runtime") && /\bError\b/.test(l)));
      assert.ok(!logs.some((l) => l.includes("upstream projection exploded")));
    } finally {
      await server.close();
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 5. HTTP routes, timezone bucketing, and access checks

test("HTTP routes return runs, steps, timezone-accurate daily usage, unavailable tokens as null, and enforce conversation access checks", async () => {
  const fx = await makeVault({ start: "2026-11-07T03:00:00.000Z" });
  // America/Los_Angeles (UTC-8 in Nov): 2026-11-07T03:00:00Z is 2026-11-06 19:00 local time!
  fx.app.updateSettings({ tz: "America/Los_Angeles" });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    const owner = await pairAs(port, server.createPairingCode(), "Owner");
    const bobUser = fx.app.createUser("Bob", "member");
    const bob = await pairAs(port, server.createPairingCode(bobUser.id), "Bob");

    const alpha = botFor(fx.app, "Projects/Alpha");
    const beta = botFor(fx.app, "Projects/Beta");

    // Insert deterministic runs across local days (including a colon-containing T3 run ID and an unavailable-token run).
    const insRun = fx.app.db.prepare(
      `INSERT INTO vault_runs (
        run_id, thread_id, bot_id, origin, provider, model, status,
        started_at, completed_at, duration_ms,
        input_tokens, output_tokens, cached_input_tokens, cache_creation_tokens, reasoning_tokens,
        usage_status, steps
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insStep = fx.app.db.prepare(
      `INSERT INTO vault_run_steps (run_id, item_id, seq, kind, target_path, summary, status, started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    fx.app.db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-a", alpha, "chat", "2026-11-01T10:00:00.000Z");
    fx.app.db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-b", beta, "trigger", "2026-11-06T10:00:00.000Z");

    // 2026-11-07T02:00:00Z -> 2026-11-06 18:00 PST ("today" in America/Los_Angeles!)
    insRun.run("run:thread:th-a:ordinal:1", "th-a", alpha, "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-11-07T01:59:30.000Z", "2026-11-07T02:00:00.000Z", 30_000, 10_000, 2_000, 5_000, 0, 0, "reported", 1);
    insStep.run("run:thread:th-a:ordinal:1", "st-1", 1, "file_change", "Projects/Alpha/Plan.md", "Edited Plan.md (+4 −1)", "completed",
      "2026-11-07T01:59:40.000Z", "2026-11-07T01:59:55.000Z");

    // 2026-11-03T18:00:00Z -> 2026-11-03 10:00 PST (within last 7 days & this month)
    insRun.run("run-a-2", "th-a", alpha, "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-11-03T17:59:40.000Z", "2026-11-03T18:00:00.000Z", 20_000, 3_000, 500, 0, 0, 0, "reported", 0);

    // 2026-10-25T18:00:00Z -> 2026-10-25 (within last 30 days, NOT this month, NOT last 7 days)
    insRun.run("run-a-oct", "th-a", alpha, "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-10-25T17:59:50.000Z", "2026-10-25T18:00:00.000Z", 10_000, 8_000, 1_000, 0, 0, 0, "reported", 0);

    // Beta: 1 run today with unavailable tokens -> tokens must be null, never 0!
    insRun.run("run-b-unavail", "th-b", beta, "trigger", "codex", "gpt-6-astra", "completed",
      "2026-11-07T01:00:00.000Z", "2026-11-07T01:00:45.000Z", 45_000, null, null, null, null, null, "unavailable", 0);

    // 1. GET /api/runs?bot=<id>&limit=1
    const runsRes = await call(port, `/api/runs?bot=${encodeURIComponent(alpha)}&limit=1`, { headers: { cookie: owner.cookie } });
    assert.equal(runsRes.status, 200, runsRes.body);
    const runsBody = JSON.parse(runsRes.body) as { runs: StoredRun[] };
    assert.equal(runsBody.runs.length, 1);
    assert.equal(runsBody.runs[0]!.run_id, "run:thread:th-a:ordinal:1");
    assert.equal(runsBody.runs[0]!.total_tokens, 12_000);
    assert.equal("steps" in runsBody.runs[0]!, true);
    assert.equal(typeof runsBody.runs[0]!.steps, "number", "list returns step count, not steps array");

    // 2. GET /api/runs/<colon run id> (URL-encoded)
    const detailRes = await call(port, `/api/runs/${encodeURIComponent("run:thread:th-a:ordinal:1")}`, { headers: { cookie: owner.cookie } });
    assert.equal(detailRes.status, 200, detailRes.body);
    const detailBody = JSON.parse(detailRes.body) as { run: StoredRun; steps: StoredRunStep[] };
    assert.equal(detailBody.run.run_id, "run:thread:th-a:ordinal:1");
    assert.equal(detailBody.steps.length, 1);
    assert.equal(detailBody.steps[0]!.target_path, "Projects/Alpha/Plan.md");

    // 3. GET /api/usage?bot=<alpha> (timezone bucketing in America/Los_Angeles)
    const alphaUsageRes = await call(port, `/api/usage?bot=${encodeURIComponent(alpha)}`, { headers: { cookie: owner.cookie } });
    assert.equal(alphaUsageRes.status, 200, alphaUsageRes.body);
    const alphaUsage = JSON.parse(alphaUsageRes.body) as BotUsageReport;
    assert.equal(alphaUsage.tz, "America/Los_Angeles");
    assert.equal(alphaUsage.days.length, 30);
    assert.equal(alphaUsage.days[29]!.date, "2026-11-06");
    assert.equal(alphaUsage.today.runs, 1);
    assert.equal(alphaUsage.today.tokens, 12_000);
    assert.equal(alphaUsage.today.duration_ms, 30_000);
    assert.equal(alphaUsage.last_7_days.runs, 2);
    assert.equal(alphaUsage.last_7_days.tokens, 15_500);
    assert.equal(alphaUsage.this_month.runs, 2);
    assert.equal(alphaUsage.this_month.tokens, 15_500);
    assert.equal(alphaUsage.days.find((d) => d.date === "2026-10-25")?.tokens, 9_000);

    // 4. GET /api/usage?bot=<beta>: unavailable tokens must be null, never 0.
    const betaUsage = JSON.parse((await call(port, `/api/usage?bot=${encodeURIComponent(beta)}`, { headers: { cookie: owner.cookie } })).body) as BotUsageReport;
    assert.equal(betaUsage.today.runs, 1);
    assert.equal(betaUsage.today.tokens, null);
    assert.equal(betaUsage.today.usage_status, "unavailable");

    // 5. GET /api/usage (without bot): one row per agent for this month, most tokens first.
    const allUsageRes = await call(port, "/api/usage", { headers: { cookie: owner.cookie } });
    assert.equal(allUsageRes.status, 200, allUsageRes.body);
    const allUsage = JSON.parse(allUsageRes.body) as VaultUsageReport;
    assert.equal(allUsage.month, "2026-11");
    assert.equal(allUsage.agents[0]!.bot_id, alpha, "most tokens first");
    assert.equal(allUsage.agents[0]!.tokens, 15_500);
    const betaRow = allUsage.agents.find((a) => a.bot_id === beta)!;
    assert.equal(betaRow.runs, 1);
    assert.equal(betaRow.tokens, null);
    assert.equal(betaRow.usage_status, "unavailable");

    // 6. Session & cross-origin checks.
    assert.equal((await call(port, `/api/runs?bot=${alpha}`)).status, 401);
    assert.equal((await call(port, "/api/usage")).status, 401);
    assert.equal((await call(port, `/api/runs/${encodeURIComponent("run:thread:th-a:ordinal:1")}`)).status, 401);
    assert.equal((await call(port, "/api/usage", { headers: { cookie: owner.cookie, origin: "null" } })).status, 403);
    assert.equal((await call(port, "/api/runs", { headers: { cookie: owner.cookie } })).status, 400);
    assert.equal((await call(port, "/api/runs?bot=no-such-bot", { headers: { cookie: owner.cookie } })).status, 404);
    assert.equal((await call(port, "/api/runs/no-such-run", { headers: { cookie: owner.cookie } })).status, 404);

    // 7. Member access matches conversation-route access (ADR 0014: active members can read conversations, runs, and usage).
    assert.equal((await call(port, `/api/bots/${alpha}/threads`, { headers: { cookie: bob.cookie } })).status, 200);
    assert.equal((await call(port, `/api/runs?bot=${alpha}`, { headers: { cookie: bob.cookie } })).status, 200);
    assert.equal((await call(port, `/api/runs/${encodeURIComponent("run:thread:th-a:ordinal:1")}`, { headers: { cookie: bob.cookie } })).status, 200);
    assert.equal((await call(port, `/api/usage?bot=${alpha}`, { headers: { cookie: bob.cookie } })).status, 200);

    // 8. When the shared conversation access check denies a member for an agent, every run and usage route refuses them too.
    const origCanRead = fx.app.canReadBot.bind(fx.app);
    fx.app.canReadBot = (u: VaultUser, botId: string): boolean => {
      if (u.role === "member" && botId === alpha) return false;
      return origCanRead(u, botId);
    };
    try {
      assert.equal((await call(port, `/api/bots/${alpha}/threads`, { headers: { cookie: bob.cookie } })).status, 403);
      assert.equal((await call(port, `/api/runs?bot=${alpha}`, { headers: { cookie: bob.cookie } })).status, 403);
      assert.equal((await call(port, `/api/runs/${encodeURIComponent("run:thread:th-a:ordinal:1")}`, { headers: { cookie: bob.cookie } })).status, 403);
      assert.equal((await call(port, `/api/usage?bot=${alpha}`, { headers: { cookie: bob.cookie } })).status, 403);
      const bobAll = JSON.parse((await call(port, "/api/usage", { headers: { cookie: bob.cookie } })).body) as VaultUsageReport;
      assert.ok(!bobAll.agents.some((a) => a.bot_id === alpha), "restricted agent omitted from /api/usage");
      assert.ok(bobAll.agents.some((a) => a.bot_id === beta), "allowed agent still present");
    } finally {
      fx.app.canReadBot = origCanRead;
    }

    // 9. Disabled member is refused immediately with 401.
    fx.app.updateUser(bobUser.id, { disabled: true });
    assert.equal((await call(port, `/api/runs?bot=${alpha}`, { headers: { cookie: bob.cookie } })).status, 401);
    assert.equal((await call(port, `/api/usage?bot=${alpha}`, { headers: { cookie: bob.cookie } })).status, 401);
  } finally {
    await server.close();
    await fx.close();
  }
});

// ------------------------------------------------------------------ 6. Fix round 2

test("round 2 fix 1: one linear-time scanner with 1,000-char limit, first-line cap, 3-level quoting, and <50 ms on 1 MB hostile inputs", () => {
  // First line only; lines after the first are never stored.
  assert.equal(maskSecrets("echo ok\nTOKEN=abc123\nexport SECRET=xyz789"), "echo ok");
  assert.equal(maskSecrets("echo ok\r\nTOKEN=abc123"), "echo ok");

  // 1,000-character limit: drops the last word inside the 1,000 (which may be half a secret) and ends with `…`.
  const exact1000 = "echo " + "w".repeat(995);
  assert.equal(exact1000.length, 1000);
  assert.equal(maskSecrets(exact1000), exact1000);

  const over1000 = "echo ok " + "z".repeat(990) + "TOKEN=halfsecr";
  assert.ok(over1000.length > 1000);
  const maskedOver = maskSecrets(over1000);
  assert.equal(maskedOver, "echo ok …");
  assert.ok(!maskedOver.includes("halfsecr"));

  // A single >1,000-char word drops that word and becomes `…`.
  assert.equal(maskSecrets("TOKEN=" + "a".repeat(1200)), "…");

  // Shell quoting and 3-level quoted-word recursion; a 4th level becomes `…`.
  assert.equal(maskSecrets("bash -c \"sh -c 'mysql -u root -pabc123 db'\""), "bash -c \"sh -c 'mysql -u root -p… db'\"");
  const level4 = 'a "b \\"c \\\\\\"d \\\\\\\\\\\\\\"TOKEN=abc123 cmd\\\\\\\\\\\\\\"\\\\\\"\\""';
  const maskedLevel4 = maskSecrets(level4);
  assert.ok(maskedLevel4.includes("…"), `expected fourth level to become ellipsis: ${maskedLevel4}`);
  assert.ok(!maskedLevel4.includes("abc123"), `fourth level leaked secret: ${maskedLevel4}`);

  // Unclosed quotes run to the end of the text.
  assert.equal(maskSecrets('token="abc123 with spaces'), "token=…");
  assert.equal(maskSecrets("sh -c 'mysql -u root -pabc123 db"), "sh -c 'mysql -u root -p… db");

  // 1 MB of each hostile input completes well under 50 ms.
  const MB = 1024 * 1024;
  const hostileMakers: [string, (n: number) => string][] = [
    ["a", (n) => "a".repeat(n)],
    ["/", (n) => "/".repeat(n)],
    ["x://", (n) => "x://".repeat(Math.ceil(n / 4)).slice(0, n)],
    ["a=a=a=", (n) => "a=a=a=".repeat(Math.ceil(n / 6)).slice(0, n)],
    ['"', (n) => '"'.repeat(n)],
    ["[[[[", (n) => "[[[[".repeat(Math.ceil(n / 4)).slice(0, n)],
    [": ", (n) => ": ".repeat(Math.ceil(n / 2)).slice(0, n)],
    ["$(", (n) => "$(".repeat(Math.ceil(n / 2)).slice(0, n)],
    ["`", (n) => "`".repeat(n)],
    ["short cmd + word", (n) => "echo hello " + "a".repeat(Math.max(0, n - 11))],
  ];

  // Warm up JIT.
  for (const [, make] of hostileMakers) {
    for (let k = 0; k < 20; k++) maskSecrets(make(1000));
  }

  for (const [label, make] of hostileMakers) {
    const big = make(MB);
    const t0 = performance.now();
    const out = maskSecrets(big);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 50, `1 MB of ${label} took ${elapsed.toFixed(2)} ms (limit 50 ms)`);
    assert.ok(out.endsWith("…"), `1 MB of ${label} should end with ellipsis`);
  }

  // Every trial measures all three sizes. Rotate their order and use the median
  // of the paired ratios so a scheduling stall only affects one small sample.
  const sizes = [250, 500, 1000];
  const trials = 21;
  for (const [label, make] of hostileMakers) {
    const inputs = sizes.map(make);
    const samples = Array.from({ length: trials }, (_, trial) => {
      const times = sizes.map(() => 0);
      for (let offset = 0; offset < sizes.length; offset++) {
        const index = (trial + offset) % sizes.length;
        const input = inputs[index]!;
        const start = performance.now();
        for (let call = 0; call < 40; call++) maskSecrets(input);
        times[index] = performance.now() - start;
      }
      return { times, ratio: times[2]! / times[0]! };
    });
    samples.sort((a, b) => a.ratio - b.ratio);
    const median = samples[Math.floor(trials / 2)]!;
    const times = sizes.map((size, i) => `${size}=${median.times[i]!.toFixed(2)}ms`);
    assert.ok(
      median.ratio < 10,
      `scaling of ${label} exceeded linear bound: ${times.join(" ")} (median ratio ${median.ratio.toFixed(2)}x over ${trials} trials, limit 10x)`,
    );
  }
});

test("round 2 fix 2: rule A-F covers every line of all three lists, every secret variant, gaps, and masks every stored runtime field in both tables", async () => {
  // Extract every 3-char alphanumeric window from every contiguous alphanumeric run of a secret.
  const alnumWindows3 = (secret: string): string[] => {
    const out = new Set<string>();
    const runs = secret.match(/[A-Za-z0-9]{3,}/g) ?? [];
    for (const run of runs) {
      for (let i = 0; i <= run.length - 3; i++) out.add(run.slice(i, i + 3));
    }
    return [...out];
  };

  // All 7 secret variants from the brief, plus a 3+-alnum punctuation variant for p@ss:w/rd?x=1&y.
  const ALL_VARIANTS = [
    "abc123",
    "abc#123",
    "abc}123",
    "abc]123",
    "ab'c1'23",
    '"ab"c123',
    "p@ss:w/rd?x=1&y",
    "p@sss:w/rrd?x=123&y456",
  ];
  const NO_SLASH_VARIANTS = [
    "abc123",
    "abc#123",
    "abc}123",
    "abc]123",
    "ab'c1'23",
    '"ab"c123',
    "p@sss:w%2Frrd?x=123&y456",
  ];
  const NO_SQ_VARIANTS = [
    "abc123",
    "abc#123",
    "abc}123",
    "abc]123",
    '"ab"c123',
    "p@sss:w/rrd?x=123&y456",
  ];

  // List 1: every form promised by section 2.
  const PROMISED: { name: string; build: (s: string) => string; variants?: string[] }[] = [
    { name: "TOKEN= cmd", build: (s) => `TOKEN=${s} cmd` },
    { name: "export TOKEN=", build: (s) => `export TOKEN=${s}` },
    { name: "PASSWORD='two words' cmd", build: () => "PASSWORD='two words' cmd", variants: ["two words"] },
    { name: "PASSWORD='s' cmd", build: (s) => `PASSWORD='${s}' cmd` },
    { name: "password=$'s'", build: (s) => `password=$'${s}'` },
    { name: 'token="s (unclosed)', build: (s) => `token="${s}` },
    { name: "TOKEN+=s", build: (s) => `TOKEN+=${s}` },
    { name: "TOKEN ?= s", build: (s) => `TOKEN ?= ${s}` },
    { name: 'token => "s"', build: (s) => `token => "${s}"` },
    { name: "token = s", build: (s) => `token = ${s}` },
    { name: "os.environ['SECRET']='s'", build: (s) => `os.environ['SECRET']='${s}'` },
    { name: 'os.environ["API_KEY"] = "s"', build: (s) => `os.environ["API_KEY"] = "${s}"` },
    { name: '{"api_key":"s"}', build: (s) => `{"api_key":"${s}"}` },
    { name: '{"password": "s"}', build: (s) => `{"password": "${s}"}` },
    { name: `-d '{"user": "x", "password": "s"}'`, build: (s) => `-d '{"user": "x", "password": "${s}"}'` },
    { name: "--password=s", build: (s) => `--password=${s}` },
    { name: "--password s", build: (s) => `--password ${s}` },
    { name: "--token s", build: (s) => `--token ${s}` },
    { name: "--api-key s", build: (s) => `--api-key ${s}` },
    { name: '-H "Authorization: Bearer s"', build: (s) => `-H "Authorization: Bearer ${s}"` },
    { name: `-H 'Authorization: token s'`, build: (s) => `-H 'Authorization: token ${s}'` },
    { name: '-H "Cookie: sid=s; theme=dark"', build: (s) => `-H "Cookie: sid=${s}; theme=dark"` },
    { name: '-H "X-Custom-Token: s"', build: (s) => `-H "X-Custom-Token: ${s}"` },
    { name: "Authorization: Bearer s", build: (s) => `Authorization: Bearer ${s}` },
    { name: "Authorization: Basic s", build: (s) => `Authorization: Basic ${s}` },
    { name: "aws configure set aws_secret_access_key s", build: (s) => `aws configure set aws_secret_access_key ${s}` },
    { name: "npm config set //registry/:_authToken s", build: (s) => `npm config set //registry/:_authToken ${s}` },
    { name: "redis-cli AUTH s", build: (s) => `redis-cli AUTH ${s}` },
    { name: "redis-cli auth user s", build: (s) => `redis-cli auth user ${s}` },
    { name: "redis-cli -a s", build: (s) => `redis-cli -a ${s}` },
    { name: "mysql -u root -ps db", build: (s) => `mysql -u root -p${s} db` },
    { name: "mysql -u root -p s db", build: (s) => `mysql -u root -p ${s} db` },
    { name: "sshpass -p s ssh host", build: (s) => `sshpass -p ${s} ssh host` },
    { name: "docker login -u me -p s", build: (s) => `docker login -u me -p ${s}` },
    { name: "openssl enc -k s", build: (s) => `openssl enc -k ${s}` },
    { name: "ssh-keygen -N s", build: (s) => `ssh-keygen -N ${s}` },
    { name: "security add-generic-password -w s", build: (s) => `security add-generic-password -w ${s}` },
    { name: "keytool -storepass s", build: (s) => `keytool -storepass ${s}` },
    { name: "gh secret set X --body s", build: (s) => `gh secret set X --body ${s}` },
    { name: "curl -u user:s https://host", build: (s) => `curl -u user:${s} https://host` },
    // Unencoded '/' terminates URL authority before host; URL form holds encoded '/'.
    { name: "curl https://user:s@host/api", build: (s) => `curl https://user:${s}@host/api`, variants: NO_SLASH_VARIANTS },
    { name: "git remote set-url origin https://x:s@github.com/a/b", build: (s) => `git remote set-url origin https://x:${s}@github.com/a/b`, variants: NO_SLASH_VARIANTS },
    { name: "https://host/p?api_key=s&x=1", build: (s) => `https://host/p?api_key=${s}&x=1` },
    { name: "https://host/p?x=1&access_token=s", build: (s) => `https://host/p?x=1&access_token=${s}` },
    { name: "https://host/p?sig=s", build: (s) => `https://host/p?sig=${s}` },
    { name: "passphrase=s", build: (s) => `passphrase=${s}` },
    { name: "echo s | gh auth login --with-token", build: (s) => `echo ${s} | gh auth login --with-token` },
    { name: "echo s | docker login -u me --password-stdin", build: (s) => `echo ${s} | docker login -u me --password-stdin` },
    { name: 'echo "TOKEN=s" > .env', build: (s) => `echo "TOKEN=${s}" > .env` },
    { name: "echo s > .env", build: (s) => `echo ${s} > .env` },
    { name: 'bash -c "export TOKEN=s; run"', build: (s) => `bash -c "export TOKEN=${s}; run"` },
    // Single-quoted shell string cannot hold an unescaped single quote; double quotes hold it.
    { name: `sh -c 'mysql -u root -ps db'`, build: (s) => `sh -c 'mysql -u root -p${s} db'`, variants: NO_SQ_VARIANTS },
    { name: `sh -c "mysql -u root -pab'c1'23 db"`, build: () => `sh -c "mysql -u root -pab'c1'23 db"`, variants: ["ab'c1'23"] },
    { name: "cmd;TOKEN=s", build: (s) => `cmd;TOKEN=${s}` },
  ];

  for (const item of PROMISED) {
    for (const secret of item.variants ?? ALL_VARIANTS) {
      const input = item.build(secret);
      const out = maskSecrets(input);
      assert.ok(out.includes("…"), `expected ellipsis for ${item.name} (${secret}): ${out}`);
      assert.ok(!out.includes(secret), `full secret leaked for ${item.name} (${secret}): ${out}`);
      for (const piece of alnumWindows3(secret)) {
        assert.ok(!out.includes(piece), `piece "${piece}" of "${secret}" leaked for ${item.name}: ${out}`);
      }
    }
  }

  // Rule E: all 14 key prefixes (>= 16 chars masked; 15 chars untouched; mid-word untouched).
  const PREFIX_KEYS = [
    "sk-1234567890abc",
    "ghp_1234567890ab",
    "gho_1234567890ab",
    "ghs_1234567890ab",
    "ghu_1234567890ab",
    "github_pat_12345",
    "glpat-1234567890",
    "xoxb-12345678901",
    "xoxp-12345678901",
    "xoxa-12345678901",
    "AKIAIOSFODNN7EXA",
    "ASIAIOSFODNN7EXA",
    "AIzaSyAbc1234567",
    "eyJhbGciOiJIUzI1",
  ];
  for (const key of PREFIX_KEYS) {
    assert.ok(key.length >= 16);
    assert.equal(maskSecrets(`echo ${key}`), "echo …", `prefix key ${key}`);
    assert.equal(maskSecrets(`echo foo/${key}`), "echo foo/…", `prefix after non-alnum ${key}`);
  }
  assert.equal(maskSecrets("echo sk-123456789012"), "echo sk-123456789012", "15-char prefix is not masked");
  assert.equal(maskSecrets("echo task-1234567890abcd"), "echo task-1234567890abcd", "mid-word sk- is not masked");

  // Rule F: key by shape (24+ alnum with >=2 letters and >=2 digits; joined by + = - _; ended by other chars).
  assert.equal(maskSecrets("echo 8347e3a9f0123456789abcdef0123456789abcde"), "echo …");
  assert.equal(maskSecrets("echo ab1234567890123456789012"), "echo …");
  assert.equal(maskSecrets("echo pre-ab1234567890123456789012_post+1="), "echo …");
  assert.equal(maskSecrets("echo https://host/ab1234567890123456789012/next"), "echo https://host/…/next");
  assert.equal(maskSecrets("echo abcdefghijklmnopqrstuvwxyz"), "echo abcdefghijklmnopqrstuvwxyz", "0 digits not masked");
  assert.equal(maskSecrets("echo 12345678901234567890123456"), "echo 12345678901234567890123456", "0 letters not masked");
  assert.equal(maskSecrets("echo a12345678901234567890123"), "echo a12345678901234567890123", "only 1 letter not masked");
  assert.equal(maskSecrets("echo ab123456789012345678901"), "echo ab123456789012345678901", "23 chars not masked");

  // List 2: every command that must stay exactly as it is.
  const MUST_STAY = [
    "git status --short",
    "npm test",
    "npm run build",
    'rg "budget" Areas/',
    'rg "password" src/',
    "mkdir -p Areas/Finances",
    "gh auth status",
    "gh auth login",
    "pass show email/work",
    "git log --author=me",
    "jq .token config.json",
    "cat docs/keyboard.md",
    "git checkout feature/auth-rework",
    "git checkout feature/2026-11-redesign-of-the-settings-page-v2",
    "ls Projects/Website-Relaunch-2026/assets-and-images",
    "cat Areas/Finances/2026-11-06-quarterly-budget-review.md",
    "diff docs/auth-flow.md docs/auth-flow-old.md",
    "git show 8347e3a",
    "tmux attach-session -t main",
    "grep -n key docs/auth-flow.md | head",
  ];
  for (const line of MUST_STAY) {
    assert.equal(maskSecrets(line), line, `must stay unchanged: ${line}`);
  }

  // List 3: known and accepted costs.
  assert.equal(maskSecrets("npm run tokens:build"), "npm run tokens:…");
  assert.equal(maskSecrets("git config credential.helper store"), "git config credential.helper …");
  assert.equal(maskSecrets("git show 8347e3a9f0123456789abcdef0123456789abcde"), "git show …");
  assert.equal(maskSecrets("mysql --password abc123 mydb"), "mysql --password …");

  // Extra gap/edge checks between the rule and the lists.
  assert.equal(maskSecrets("https://user:abc123@host/p?api_key=xyz789"), "https://user:…@host/p?api_key=…");
  assert.equal(maskSecrets("token:=abc123"), "token:=…");
  assert.equal(maskSecrets("token : abc123"), "token : …");
  assert.equal(maskSecrets("oauth=abc123 jwt=xyz789 signature=qwe456"), "oauth=… jwt=… signature=…");
  assert.equal(maskSecrets("wget --user user:abc123 https://host"), "wget --user user:… https://host");
  assert.equal(maskSecrets("http -u user:abc123 https://host"), "http -u user:… https://host");
  assert.equal(maskSecrets("https -u user:abc123 https://host"), "https -u user:… https://host");
  assert.equal(maskSecrets("openssl rsa -passin pass:abc123 -in key.pem"), "openssl rsa -passin … -in key.pem");
  assert.equal(maskSecrets("openssl rsa -passout pass:abc123"), "openssl rsa -passout …");
  assert.equal(maskSecrets("ssh-keygen -P abc123"), "ssh-keygen -P …");
  assert.equal(maskSecrets("gh secret set X -b abc123"), "gh secret set X -b …");
  assert.equal(maskSecrets("gh pr create --body \"Fix bug\""), "gh pr create --body \"Fix bug\"");
  assert.equal(maskSecrets("docker run -p 8080:80 nginx"), "docker run -p 8080:80 nginx");
  assert.equal(maskSecrets("mysql -u root -pabc123 db && mkdir -p Areas/Finances"), "mysql -u root -p… db && mkdir -p Areas/Finances");
  assert.equal(maskSecrets("printf '%s\\n' abc123 | docker login -u me --password-stdin"), "printf … | docker login -u me --password-stdin");
  assert.equal(maskSecrets("echo abc123 | tee -a /app/.env.local"), "echo … | tee -a /app/.env.local");
  assert.equal(maskSecrets("echo abc123 >> /tmp/api_key.txt"), "echo … >> /tmp/api_key.txt");
  assert.equal(maskSecrets("npm config set //registry.npmjs.org/:_authToken abc123"), "npm config set //registry.npmjs.org/:_authToken …");
  assert.equal(maskSecrets('bash -c "export TOKEN=\\"two words\\"; run"'), 'bash -c "export TOKEN=… run"');
  assert.equal(maskSecrets("/usr/bin/mysql -u root -pabc123 db"), "/usr/bin/mysql -u root -p… db");
  assert.equal(maskSecrets("AUTH token abc123"), "AUTH …");
  assert.equal(maskSecrets("echo $TOKEN abc123"), "echo $TOKEN abc123");

  // Full-run outside test: secret in EVERY stored text field (including provider, model, step kind, item id),
  // dump both tables and search for every secret.
  const fieldSecrets = [
    "secCmd001",
    "secToolInp002",
    "secToolName003",
    "secSearchPat004",
    "secWebQ005",
    "secSub006",
    "secReq007",
    "secErrMsg008",
    "secErrCls009",
    "secOutside010",
    "secProv011",
    "secModel012",
    "secKind013",
    "secItem014",
    "secItem015",
    "secStatus016",
  ];
  const proj: T3Projection = {
    runs: [
      {
        id: "run-all-fields",
        ordinal: 1,
        providerInstanceId: "prov_token=secProv011",
        modelSelection: { instanceId: "prov_token=secProv011", model: "model_key=secModel012" },
        status: "failed",
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T10:00:10.000Z",
        failure: { class: "err_token=secErrCls009", message: "Authorization: Bearer secErrMsg008" },
      },
    ],
    turnItems: [
      { id: "item_token=secItem014", runId: "run-all-fields", kind: "command_execution", input: "TOKEN=secCmd001 cmd", status: "ok_token=secStatus016" },
      { id: "sk-secItem0150000000", runId: "run-all-fields", kind: "dynamic_tool", toolName: "tool_key=secToolName003", input: { command: "echo hi" }, status: "completed" },
      { id: "sk-secItem0159999999", runId: "run-all-fields", kind: "dynamic_tool", toolName: "Bash", input: { command: "PASSWORD=secToolInp002 run" }, status: "completed" },
      { id: "st-fsearch", runId: "run-all-fields", kind: "file_search", pattern: "api_key=secSearchPat004", status: "completed" },
      { id: "st-wsearch", runId: "run-all-fields", kind: "web_search", query: "--token secWebQ005", status: "completed" },
      { id: "st-sub", runId: "run-all-fields", kind: "subagent", description: "Check secret=secSub006", status: "completed" },
      { id: "st-req", runId: "run-all-fields", kind: "approval_request", question: "Use password=secReq007?", status: "approved" },
      { id: "st-out", runId: "run-all-fields", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/tmp/token=secOutside010.txt" }, status: "completed" },
      { id: "st-kind", runId: "run-all-fields", kind: "custom_token=secKind013", status: "completed" },
      { id: "st-err", runId: "run-all-fields", kind: "error", failure: { class: "err_token=secErrCls009", message: "Cookie: sid=secErrMsg008" }, status: "failed" },
    ],
    messages: [],
  };

  const mapped = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0]!.steps.length, 10, "both masked itemIds kept without colliding");

  const dir = mkdtempSync(join(tmpdir(), "peers-runs-r2-fix2-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-all", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => mapped, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });
    await recorder.recordThread("th-all");

    const runsRows = db.prepare("SELECT * FROM vault_runs").all();
    const stepRows = db.prepare("SELECT * FROM vault_run_steps").all();
    assert.equal(runsRows.length, 1);
    assert.equal(stepRows.length, 10);

    const dump = JSON.stringify({ runs: runsRows, steps: stepRows });
    for (const sec of fieldSecrets) {
      assert.ok(!dump.includes(sec), `both-table dump leaked secret "${sec}"`);
      assert.ok(!dump.toLowerCase().includes(sec.toLowerCase()), `both-table dump leaked case-folded "${sec}"`);
    }
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 fix 3: paths inside the vault stay unmasked and verbatim, control chars count as outside, outside names are masked", async () => {
  // Inside-vault paths with watched words, multiple spaces, and literal backslashes stay untouched.
  assert.deepEqual(normalizeStepPath("Areas/My key notes.md", "/vault"), {
    targetPath: "Areas/My key notes.md",
    displayName: "My key notes.md",
    inVault: true,
  });
  assert.deepEqual(normalizeStepPath("/vault/Areas/a  b.md", "/vault"), {
    targetPath: "Areas/a  b.md",
    displayName: "a  b.md",
    inVault: true,
  });
  assert.deepEqual(normalizeStepPath("Areas/a\\b.md", "/vault"), {
    targetPath: "Areas/a\\b.md",
    displayName: "a\\b.md",
    inVault: true,
  });
  assert.deepEqual(normalizeStepPath("/vault/token budget.md", "/vault"), {
    targetPath: "token budget.md",
    displayName: "token budget.md",
    inVault: true,
  });
  assert.deepEqual(normalizeStepPath("/vault/Areas/API_KEY notes.md", "/vault"), {
    targetPath: "Areas/API_KEY notes.md",
    displayName: "API_KEY notes.md",
    inVault: true,
  });

  // Control characters inside a vault-looking path force it outside the vault; control chars become spaces.
  assert.deepEqual(normalizeStepPath("Areas/a\tb.md", "/vault"), {
    targetPath: "a b.md",
    displayName: "a b.md",
    inVault: false,
  });
  assert.deepEqual(normalizeStepPath("Areas/a\nb.md", "/vault"), {
    targetPath: "a b.md",
    displayName: "a b.md",
    inVault: false,
  });
  assert.deepEqual(normalizeStepPath("Areas/a\0b.md", "/vault"), {
    targetPath: "a b.md",
    displayName: "a b.md",
    inVault: false,
  });
  assert.deepEqual(normalizeStepPath("/tmp/token=abc123\x07.txt", "/vault"), {
    targetPath: "token=… .txt",
    displayName: "token=… .txt",
    inVault: false,
  });

  // End-to-end through mapT3ProjectionRuns + RunRecorder + stepIsLinkable against a vault tree.
  const proj: T3Projection = {
    runs: [
      { id: "run-vpaths", ordinal: 1, providerInstanceId: "claudeAgent", status: "completed", startedAt: "2026-11-06T10:00:00.000Z", completedAt: "2026-11-06T10:00:05.000Z" },
    ],
    turnItems: [
      { id: "vp-1", runId: "run-vpaths", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/Areas/My key notes.md" }, status: "completed" },
      { id: "vp-2", runId: "run-vpaths", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/Areas/a  b.md" }, status: "completed" },
      { id: "vp-3", runId: "run-vpaths", kind: "file_change", fileName: "/vault/Areas/a\\b.md", additions: 2, deletions: 1, status: "completed" },
      { id: "vp-4", runId: "run-vpaths", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/token budget.md" }, status: "completed" },
      { id: "vp-5", runId: "run-vpaths", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/Areas/API_KEY notes.md" }, status: "completed" },
      { id: "vp-6", runId: "run-vpaths", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/vault/Areas/a\tb.md" }, status: "completed" },
      { id: "vp-7", runId: "run-vpaths", kind: "dynamic_tool", toolName: "Read", input: { file_path: "/tmp/TOKEN=secret999\x00.txt" }, status: "completed" },
    ],
    messages: [],
  };

  const mapped = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-r2-fix3-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-vp", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => mapped, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });
    await recorder.recordThread("th-vp");

    const steps = recorder.get("run-vpaths")!.steps;
    assert.equal(steps.length, 7);

    const tree = {
      name: "",
      path: "",
      type: "dir" as const,
      children: [
        { name: "token budget.md", path: "token budget.md", type: "file" as const },
        {
          name: "Areas",
          path: "Areas",
          type: "dir" as const,
          children: [
            { name: "My key notes.md", path: "Areas/My key notes.md", type: "file" as const },
            { name: "a  b.md", path: "Areas/a  b.md", type: "file" as const },
            { name: "a b.md", path: "Areas/a b.md", type: "file" as const },
            { name: "a\\b.md", path: "Areas/a\\b.md", type: "file" as const },
            { name: "API_KEY notes.md", path: "Areas/API_KEY notes.md", type: "file" as const },
          ],
        },
      ],
    };
    const treeOnlySingleSpace = {
      name: "",
      path: "",
      type: "dir" as const,
      children: [
        {
          name: "Areas",
          path: "Areas",
          type: "dir" as const,
          children: [
            { name: "a b.md", path: "Areas/a b.md", type: "file" as const },
          ],
        },
      ],
    };

    // Areas/My key notes.md keeps its link and unmasked name.
    assert.equal(steps[0]!.target_path, "Areas/My key notes.md");
    assert.equal(steps[0]!.summary, "Read My key notes.md");
    assert.equal(steps[0]!.in_vault, true);
    assert.equal(stepIsLinkable(tree, steps[0]!), true);

    // Areas/a  b.md keeps both spaces and opens Areas/a  b.md (never Areas/a b.md).
    assert.equal(steps[1]!.target_path, "Areas/a  b.md");
    assert.equal(steps[1]!.summary, "Read a  b.md");
    assert.equal(steps[1]!.in_vault, true);
    assert.equal(stepIsLinkable(tree, steps[1]!), true);
    assert.equal(stepIsLinkable(treeOnlySingleSpace, steps[1]!), false);

    // Areas/a\b.md keeps literal backslash in both target_path and summary.
    assert.equal(steps[2]!.target_path, "Areas/a\\b.md");
    assert.equal(steps[2]!.summary, "Edited a\\b.md (+2 −1)");
    assert.equal(steps[2]!.in_vault, true);
    assert.equal(stepIsLinkable(tree, steps[2]!), true);

    // token budget.md keeps its link and unmasked name.
    assert.equal(steps[3]!.target_path, "token budget.md");
    assert.equal(steps[3]!.summary, "Read token budget.md");
    assert.equal(steps[3]!.in_vault, true);
    assert.equal(stepIsLinkable(tree, steps[3]!), true);

    // Areas/API_KEY notes.md keeps its link and unmasked name.
    assert.equal(steps[4]!.target_path, "Areas/API_KEY notes.md");
    assert.equal(steps[4]!.summary, "Read API_KEY notes.md");
    assert.equal(steps[4]!.in_vault, true);
    assert.equal(stepIsLinkable(tree, steps[4]!), true);

    // Control character path is outside the vault (no link), tab becomes space.
    assert.equal(steps[5]!.target_path, "a b.md");
    assert.equal(steps[5]!.summary, "Read a b.md");
    assert.equal(steps[5]!.in_vault, false);
    assert.equal(stepIsLinkable(tree, steps[5]!), false);

    // Outside path with secret and NUL is masked, NUL becomes space, never leaks secret999.
    assert.equal(steps[6]!.target_path, "TOKEN=… .txt");
    assert.equal(steps[6]!.summary, "Read TOKEN=… .txt");
    assert.equal(steps[6]!.in_vault, false);
    assert.ok(!JSON.stringify(steps[6]).includes("secret999"));

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 fix 4: error messages redact outside absolute paths to file name and inside absolute paths to vault-relative, while commands keep paths", async () => {
  const proj: T3Projection = {
    runs: [
      {
        id: "run-err-paths",
        ordinal: 1,
        providerInstanceId: "claudeAgent",
        status: "failed",
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T10:00:05.000Z",
        failure: {
          class: "fs_error",
          message: "Error: ENOENT: no such file, open '/Users/x/.ssh/id_rsa'",
        },
      },
    ],
    turnItems: [
      {
        id: "ep-cmd",
        runId: "run-err-paths",
        kind: "command_execution",
        input: "ls -la /Users/x/.ssh/id_rsa",
        status: "failed",
        exitCode: 1,
      },
      {
        id: "ep-1",
        runId: "run-err-paths",
        kind: "error",
        failure: { message: "Error: ENOENT: no such file, open '/Users/x/.ssh/id_rsa'" },
        status: "failed",
      },
      {
        id: "ep-2",
        runId: "run-err-paths",
        kind: "error",
        failure: { message: "Error: EACCES: open '/vault/Areas/Finances/Budget 2026.md'" },
        status: "failed",
      },
      {
        id: "ep-3",
        runId: "run-err-paths",
        kind: "error",
        failure: { message: "Error: can't read ~/.ssh/id_rsa or ~alice/.env" },
        status: "failed",
      },
      {
        id: "ep-4",
        runId: "run-err-paths",
        kind: "error",
        failure: { message: 'Failed opening "C:\\Users\\x\\Secret Folder\\keys.txt" and \\\\server\\share\\priv.pem' },
        status: "failed",
      },
      {
        id: "ep-5",
        runId: "run-err-paths",
        kind: "error",
        failure: { message: "Error: open '/Users/x/token=abc123.txt' after ~50ms" },
        status: "failed",
      },
      {
        id: "ep-6",
        runId: "run-err-paths",
        kind: "error",
        failure: { message: "Error: ENOENT: open '/Users/x/My Private Dir/file.txt', errno -2" },
        status: "failed",
      },
    ],
    messages: [],
  };

  const mapped = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-r2-fix4-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-ep", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");
    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => mapped, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      vaultRoot: "/vault",
    });
    await recorder.recordThread("th-ep");

    const detail = recorder.get("run-err-paths")!;
    assert.equal(detail.run.error_message, "Error: ENOENT: no such file, open 'id_rsa'");

    // Command step keeps its absolute path intact.
    assert.equal(detail.steps[0]!.summary, "Ran ls -la /Users/x/.ssh/id_rsa");

    // Error steps redact outside paths to file names and inside paths to vault-relative paths.
    assert.equal(detail.steps[1]!.summary, "Failed: Error: ENOENT: no such file, open 'id_rsa'");
    assert.equal(detail.steps[2]!.summary, "Failed: Error: EACCES: open 'Areas/Finances/Budget 2026.md'");
    assert.equal(detail.steps[3]!.summary, "Failed: Error: can't read id_rsa or .env");
    assert.equal(detail.steps[4]!.summary, 'Failed: Failed opening "keys.txt" and priv.pem');
    assert.equal(detail.steps[5]!.summary, "Failed: Error: open 'token=… after ~50ms");
    assert.equal(detail.steps[6]!.summary, "Failed: Error: ENOENT: open 'file.txt', errno -2");

    // No error row or error_message leaks any outside folder.
    const errTexts = [
      detail.run.error_message ?? "",
      ...detail.steps.filter((s) => s.kind === "error").map((s) => s.summary ?? ""),
    ].join("\n");
    for (const forbidden of ["/Users/x", ".ssh", "~alice", "C:\\Users", "Secret Folder", "\\\\server", "My Private Dir", "abc123"]) {
      assert.ok(!errTexts.includes(forbidden), `error text leaked "${forbidden}": ${errTexts}`);
    }
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type FakeEntry = { id: number; fireAt: number; fn: () => void; unreffed: boolean; handle: TimerHandle };
function makeFakeClockAndTimers(startIso: string) {
  let nowMs = Date.parse(startIso);
  let nextId = 1;
  const pending = new Map<number, FakeEntry>();
  let totalCreated = 0;
  let totalUnreffed = 0;

  const timers: TimerScheduler = {
    setTimeout(fn: () => void, ms: number): TimerHandle {
      const id = nextId++;
      totalCreated++;
      const entry: FakeEntry = {
        id,
        fireAt: nowMs + Math.max(0, ms),
        fn,
        unreffed: false,
        handle: {
          unref() {
            if (!entry.unreffed) {
              entry.unreffed = true;
              totalUnreffed++;
            }
            return entry.handle;
          },
        },
      };
      pending.set(id, entry);
      return entry.handle;
    },
    clearTimeout(handle: TimerHandle): void {
      for (const [id, e] of pending) {
        if (e.handle === handle) {
          pending.delete(id);
          break;
        }
      }
    },
  };

  const advance = async (ms: number, flush: () => Promise<void>): Promise<void> => {
    const target = nowMs + ms;
    while (true) {
      let next: FakeEntry | undefined;
      for (const e of pending.values()) {
        if (e.fireAt <= target && (!next || e.fireAt < next.fireAt || (e.fireAt === next.fireAt && e.id < next.id))) {
          next = e;
        }
      }
      if (!next) break;
      pending.delete(next.id);
      nowMs = next.fireAt;
      next.fn();
      await flush();
      // Let microtasks (e.g. .finally scheduling stage 1) settle before looking for more timers.
      await Promise.resolve();
      await Promise.resolve();
    }
    nowMs = target;
  };

  return {
    now: () => new Date(nowMs),
    timers,
    advance,
    pendingCount: () => pending.size,
    allUnreffed: () => totalCreated > 0 && totalCreated === totalUnreffed,
  };
}

test("round 2 fix 5: missing-usage runs retry at 30s and 5m with unref timers, catch-up re-reads waiting runs (<24h), stop clears timers, and reported runs resist partial reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-r2-fix5-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    const insThread = db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)");
    insThread.run("th-wait", "bot-fin", "chat", "2026-11-06T09:50:00.000Z");
    insThread.run("th-fast", "bot-fin", "chat", "2026-11-06T09:50:00.000Z");
    insThread.run("th-done", "bot-fin", "chat", "2026-11-06T09:50:00.000Z");
    insThread.run("th-old25", "bot-fin", "chat", "2026-11-05T08:00:00.000Z");
    insThread.run("th-stop", "bot-fin", "chat", "2026-11-06T09:50:00.000Z");

    const threadMeta = (id: string) => {
      const r = db.prepare("SELECT bot_id, origin FROM vault_threads WHERE thread_id = ?").get(id) as { bot_id: string; origin: string } | undefined;
      return r ? { botId: r.bot_id, origin: r.origin } : undefined;
    };

    // Part A: Run stored without usage is read again at 30s and at 5m and gets its usage at 5m.
    const ctrl1 = makeFakeClockAndTimers("2026-11-06T10:00:00.000Z");
    let waitReads = 0;
    let fastReads = 0;
    const baseWaitRun: EngineRun = {
      runId: "run-wait-1",
      provider: "claude",
      model: "claude-sonnet-5-5",
      status: "completed",
      startedAt: "2026-11-06T09:59:50.000Z",
      completedAt: "2026-11-06T10:00:00.000Z",
      durationMs: 10_000,
      usageStatus: "unavailable",
      steps: [],
    };
    const baseFastRun: EngineRun = {
      ...baseWaitRun,
      runId: "run-fast-1",
    };

    const rec1 = new RunRecorder({
      db,
      engine: {
        threads: () => [],
        thread: () => undefined,
        async runs(threadId: string): Promise<EngineRun[]> {
          if (threadId === "th-wait") {
            waitReads++;
            if (waitReads < 3) return [baseWaitRun];
            return [{ ...baseWaitRun, usageStatus: "reported", inputTokens: 8_000, outputTokens: 1_200 }];
          }
          if (threadId === "th-fast") {
            fastReads++;
            if (fastReads < 2) return [baseFastRun];
            return [{ ...baseFastRun, usageStatus: "reported", inputTokens: 4_000, outputTokens: 500 }];
          }
          return [];
        },
      },
      now: ctrl1.now,
      tz: () => "UTC",
      threadMeta,
      timers: ctrl1.timers,
    });

    await rec1.recordThread("th-wait");
    assert.equal(waitReads, 1);
    assert.equal(rec1.get("run-wait-1")!.run.total_tokens, null);
    assert.equal(ctrl1.pendingCount(), 1, "30s retry timer scheduled");
    assert.equal(ctrl1.allUnreffed(), true, "every timer calls unref()");

    await ctrl1.advance(29_999, () => rec1.flush());
    assert.equal(waitReads, 1, "not read before 30 seconds");

    await ctrl1.advance(1, () => rec1.flush()); // t = 30s
    assert.equal(waitReads, 2, "read again at 30 seconds");
    assert.equal(rec1.get("run-wait-1")!.run.total_tokens, null);
    assert.equal(ctrl1.pendingCount(), 1, "5m retry timer scheduled after 30s still had no usage");

    await ctrl1.advance(269_999, () => rec1.flush()); // t = 299.999s
    assert.equal(waitReads, 2, "not read before 5 minutes");

    await ctrl1.advance(1, () => rec1.flush()); // t = 300s (5 minutes)
    assert.equal(waitReads, 3, "read again at 5 minutes");
    assert.equal(rec1.get("run-wait-1")!.run.usage_status, "reported");
    assert.equal(rec1.get("run-wait-1")!.run.total_tokens, 9_200);
    assert.equal(ctrl1.pendingCount(), 0, "no timer remains once usage arrived");
    const retryState = rec1 as unknown as { usageRetryScheduledRuns?: Set<string> };
    assert.equal(retryState.usageRetryScheduledRuns?.size ?? 0, 0, "finished retries retain no run IDs");

    await ctrl1.advance(3600_000, () => rec1.flush());
    assert.equal(waitReads, 3, "no further reads after 5 minutes");
    await rec1.recordThread("th-wait");
    assert.equal(ctrl1.pendingCount(), 0, "rereading the stored run doesn't schedule a new retry");

    // Fast path: getting usage at 30s does NOT schedule a 5m read.
    await rec1.recordThread("th-fast");
    assert.equal(fastReads, 1);
    assert.equal(ctrl1.pendingCount(), 1);
    await ctrl1.advance(30_000, () => rec1.flush());
    assert.equal(fastReads, 2);
    assert.equal(rec1.get("run-fast-1")!.run.total_tokens, 4_500);
    assert.equal(ctrl1.pendingCount(), 0, "no 5m timer when 30s read filled usage");
    await ctrl1.advance(10 * 60_000, () => rec1.flush());
    assert.equal(fastReads, 2);
    await rec1.stop();

    // Part B: Reported run is NOT changed by a partial reading even with higher numbers.
    const partialAttemptRec = new RunRecorder({
      db,
      engine: {
        threads: () => [],
        thread: () => undefined,
        async runs(): Promise<EngineRun[]> {
          return [{
            ...baseWaitRun,
            usageStatus: "partial",
            inputTokens: 99_000,
            outputTokens: 50_000,
            cachedInputTokens: 40_000,
            cacheCreationTokens: 10_000,
            reasoningTokens: 5_000,
          }];
        },
      },
      now: ctrl1.now,
      tz: () => "UTC",
      threadMeta,
      timers: ctrl1.timers,
    });
    const partialChanged = await partialAttemptRec.recordThread("th-wait");
    assert.equal(partialChanged, 0, "partial reading must not change a reported run");
    const afterPartial = partialAttemptRec.get("run-wait-1")!.run;
    assert.equal(afterPartial.usage_status, "reported");
    assert.equal(afterPartial.input_tokens, 8_000);
    assert.equal(afterPartial.output_tokens, 1_200);
    assert.equal(afterPartial.cached_input_tokens, null);
    assert.equal(afterPartial.cache_creation_tokens, null);
    assert.equal(afterPartial.reasoning_tokens, null);
    await partialAttemptRec.stop();

    // Part C: Second start catch-up reads only the thread whose latest run waits for usage (<24h),
    // skipping threads with reported usage AND skipping threads whose no-usage run ended 25 hours ago.
    const insRun = db.prepare(
      `INSERT INTO vault_runs (
        run_id, thread_id, bot_id, origin, provider, model, status,
        started_at, completed_at, duration_ms, input_tokens, output_tokens, usage_status, steps
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // th-done: latest run stored 1h ago WITH usage -> must be skipped.
    insRun.run("run-done-1", "th-done", "bot-fin", "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-11-06T08:59:00.000Z", "2026-11-06T09:00:00.000Z", 60_000, 1000, 200, "reported", 0);
    // th-old25: latest run stored 25 hours ago WITHOUT usage -> must be skipped.
    insRun.run("run-old-25h", "th-old25", "bot-fin", "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-11-05T08:59:00.000Z", "2026-11-05T09:00:00.000Z", 60_000, null, null, "unavailable", 0);
    // th-stop: latest run stored 2 hours ago WITHOUT usage -> MUST be read on second start!
    insRun.run("run-waiting-2h", "th-stop", "bot-fin", "chat", "claude", "claude-sonnet-5-5", "completed",
      "2026-11-06T07:59:00.000Z", "2026-11-06T08:00:00.000Z", 60_000, null, null, "unavailable", 0);

    const ctrl2 = makeFakeClockAndTimers("2026-11-06T10:00:00.000Z");
    const catchUpReads: string[] = [];
    const summaries = [
      { id: "th-wait", title: "Wait", updatedAt: "2026-11-06T10:00:00.000Z", lastRunAt: "2026-11-06T10:00:00.000Z", latestRunId: "run-wait-1" },
      { id: "th-fast", title: "Fast", updatedAt: "2026-11-06T10:00:00.000Z", lastRunAt: "2026-11-06T10:00:00.000Z", latestRunId: "run-fast-1" },
      { id: "th-done", title: "Done", updatedAt: "2026-11-06T09:00:00.000Z", lastRunAt: "2026-11-06T09:00:00.000Z", latestRunId: "run-done-1" },
      { id: "th-old25", title: "Old25", updatedAt: "2026-11-05T09:00:00.000Z", lastRunAt: "2026-11-05T09:00:00.000Z", latestRunId: "run-old-25h" },
      { id: "th-stop", title: "Waiting2h", updatedAt: "2026-11-06T08:00:00.000Z", lastRunAt: "2026-11-06T08:00:00.000Z", latestRunId: "run-waiting-2h" },
    ];
    const rec2 = new RunRecorder({
      db,
      engine: {
        threads: () => summaries,
        thread: (id) => summaries.find((t) => t.id === id),
        async runs(threadId: string): Promise<EngineRun[]> {
          catchUpReads.push(threadId);
          if (threadId === "th-stop") {
            return [{
              runId: "run-waiting-2h",
              provider: "claude",
              model: "claude-sonnet-5-5",
              status: "completed",
              startedAt: "2026-11-06T07:59:00.000Z",
              completedAt: "2026-11-06T08:00:00.000Z",
              durationMs: 60_000,
              inputTokens: 2_500,
              outputTokens: 300,
              usageStatus: "reported",
              steps: [],
            }];
          }
          return [];
        },
      },
      now: ctrl2.now,
      tz: () => "UTC",
      threadMeta,
      catchUpDelayMs: 1000,
      timers: ctrl2.timers,
    });
    rec2.startCatchUp();
    await ctrl2.advance(5_000, () => rec2.flush());
    assert.deepEqual(catchUpReads, ["th-stop"], "second start reads only the waiting thread (<24h) and skips reported and 25h-old threads");
    assert.equal(rec2.get("run-waiting-2h")!.run.total_tokens, 2_800);
    assert.equal(ctrl2.pendingCount(), 0);
    await rec2.stop();

    // Part D: stop() clears all pending retry timers (both 30s and 5m stages) and leaves no timer.
    const ctrl3 = makeFakeClockAndTimers("2026-11-06T10:00:00.000Z");
    let stopReads = 0;
    const rec3 = new RunRecorder({
      db,
      engine: {
        threads: () => [],
        thread: () => undefined,
        async runs(): Promise<EngineRun[]> {
          stopReads++;
          return [{
            runId: "run-stop-pending",
            provider: "claude",
            model: "claude-sonnet-5-5",
            status: "completed",
            startedAt: "2026-11-06T09:59:55.000Z",
            completedAt: "2026-11-06T10:00:00.000Z",
            durationMs: 5_000,
            usageStatus: "unavailable",
            steps: [],
          }];
        },
      },
      now: ctrl3.now,
      tz: () => "UTC",
      threadMeta,
      timers: ctrl3.timers,
    });
    await rec3.recordThread("th-stop");
    assert.equal(stopReads, 1);
    assert.equal(ctrl3.pendingCount(), 1, "30s timer pending");
    await ctrl3.advance(30_000, () => rec3.flush());
    assert.equal(stopReads, 2);
    assert.equal(ctrl3.pendingCount(), 1, "5m timer pending");
    await rec3.stop();
    assert.equal(ctrl3.pendingCount(), 0, "stop() leaves zero pending timers");
    assert.equal(ctrl3.allUnreffed(), true, "all timers unreffed");
    await ctrl3.advance(60 * 60_000, () => rec3.flush());
    assert.equal(stopReads, 2, "no reads fire after stop()");

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 fix 6: failed runtime read logs only error class and HTTP status, never the runtime answer body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-r2-fix6-"));
  const secretBody = '{"error":"SECRET_RUNTIME_ANSWER_TOKEN=abc123"}';
  const errServer = createServer((_req, res) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(secretBody);
  });
  await new Promise<void>((r) => errServer.listen(0, "127.0.0.1", r));
  const addr = errServer.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-502", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");

    // 1. Real T3Client + T3Engine receiving HTTP 502 with sensitive response body.
    const t3 = new T3Engine({
      baseDir: join(dir, "t3"),
      vaultRoot: "/vault",
      homes: { claude: join(dir, "c"), codex: join(dir, "x") },
      bin: "fixture",
    });
    const client = new T3Client({ baseUrl: `http://127.0.0.1:${addr.port}`, token: async () => "test-token" });
    (t3 as unknown as { client: T3Client }).client = client;

    const logs1: string[] = [];
    const rec1 = new RunRecorder({
      db,
      engine: t3,
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      log: (line) => logs1.push(line),
    });
    await rec1.recordThread("th-502");
    await rec1.recordThread("th-502");
    assert.equal(logs1.length, 1);
    assert.match(logs1[0]!, /T3Error/);
    assert.match(logs1[0]!, /502/);
    assert.ok(!logs1[0]!.includes("SECRET_RUNTIME_ANSWER"), `log leaked runtime body: ${logs1[0]}`);
    assert.ok(!logs1[0]!.includes("abc123"), `log leaked secret from body: ${logs1[0]}`);
    await rec1.stop();
    client.close();

    // 2. Non-HTTP SyntaxError containing sensitive text from a bad body logs only the class.
    const logs2: string[] = [];
    const rec2 = new RunRecorder({
      db,
      engine: {
        threads: () => [],
        thread: () => undefined,
        runs: async () => { throw new SyntaxError('Unexpected token S in JSON "SECRET_BODY_XYZ"'); },
      },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      log: (line) => logs2.push(line),
    });
    await rec2.recordThread("th-502");
    assert.equal(logs2.length, 1);
    assert.match(logs2[0]!, /SyntaxError/);
    assert.ok(!logs2[0]!.includes("SECRET_BODY_XYZ"), `log leaked error message: ${logs2[0]}`);
    await rec2.stop();

    // 3. Direct T3Error with status logs class and status only.
    const logs3: string[] = [];
    const rec3 = new RunRecorder({
      db,
      engine: {
        threads: () => [],
        thread: () => undefined,
        runs: async () => { throw new T3Error("T3 GET /bounded answered 503: PRIVATE_UPSTREAM_BODY", 503); },
      },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      log: (line) => logs3.push(line),
    });
    await rec3.recordThread("th-502");
    assert.equal(logs3.length, 1);
    assert.match(logs3[0]!, /T3Error \(status 503\)/);
    assert.ok(!logs3[0]!.includes("PRIVATE_UPSTREAM_BODY"));
    await rec3.stop();

    db.close();
  } finally {
    errServer.closeAllConnections();
    await new Promise<void>((r) => errServer.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 addendum 1: step item_id is a 16-hex SHA-256 hash (or step-<seq> when absent), never masked, consistent across readings and code paths", async () => {
  const rawIds = [
    "toolu_01A2B3C4D5E6F7G8H9J0K1L2",
    "toolu_01A2B3C4D5E6F7G8H9J0K1L3",
    "toolu_01A2B3C4D5E6F7G8H9J0K1L4",
    "toolu_01A2B3C4D5E6F7G8H9J0K1L5",
    "toolu_01A2B3C4D5E6F7G8H9J0K1L6",
    "call_abc123DEF456ghi789JKL012",
    "call_abc123DEF456ghi789JKL013",
    "call_abc123DEF456ghi789JKL014",
    "call_abc123DEF456ghi789JKL015",
    "call_abc123DEF456ghi789JKL016",
  ];
  const extraIds = [
    "toolu_01A2B3C4D5E6F7G8H9J0K1L7",
    "call_abc123DEF456ghi789JKL017",
  ];
  const windowNewIds = [
    "toolu_01A2B3C4D5E6F7G8H9J0K1L8",
    "call_abc123DEF456ghi789JKL018",
  ];
  const makeItem = (id: string, idx: number) => ({
    id,
    runId: "run-add1",
    kind: "command_execution",
    input: `echo step-${idx}`,
    status: "completed",
  });
  const makeProj = (items: { id?: string; runId: string; kind: string; input: string; status: string }[]): T3Projection => ({
    runs: [
      {
        id: "run-add1",
        ordinal: 1,
        providerInstanceId: "claudeAgent",
        status: "completed",
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T10:00:10.000Z",
      },
    ],
    turnItems: items,
    messages: [],
  });

  const dir = mkdtempSync(join(tmpdir(), "peers-runs-add1-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-add1", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");

    let currentRuns: EngineRun[] = mapT3ProjectionRuns(
      makeProj(rawIds.map((id, i) => makeItem(id, i + 1))),
      { vaultRoot: "/vault" },
    ).runs;

    const recorder = new RunRecorder({
      db,
      engine: { runs: async () => currentRuns, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
    });

    // 1. Ten provider-shaped ids store as ten distinct 16-hex SHA-256 digests.
    assert.equal(await recorder.recordThread("th-add1"), 1);
    let detail = recorder.get("run-add1")!;
    assert.equal(detail.steps.length, 10);
    const expectedFirst10 = rawIds.map((id) => sha(id).slice(0, 16));
    assert.deepEqual(detail.steps.map((s) => s.item_id), expectedFirst10);
    assert.equal(new Set(detail.steps.map((s) => s.item_id)).size, 10);
    for (const step of detail.steps) {
      assert.match(step.item_id, /^[0-9a-f]{16}$/);
    }

    // 2. Second reading: same 10 in another order + 2 more -> adds exactly 2.
    const reordered = [...rawIds.slice(5), ...rawIds.slice(0, 5).reverse(), ...extraIds];
    currentRuns = mapT3ProjectionRuns(
      makeProj(reordered.map((id, i) => makeItem(id, i + 1))),
      { vaultRoot: "/vault" },
    ).runs;
    assert.equal(await recorder.recordThread("th-add1"), 1);
    detail = recorder.get("run-add1")!;
    assert.equal(detail.steps.length, 12);
    assert.equal(detail.run.steps, 12);
    assert.deepEqual(
      detail.steps.map((s) => s.item_id),
      [...expectedFirst10, ...extraIds.map((id) => sha(id).slice(0, 16))],
    );
    // Re-reading the same 12 changes nothing.
    assert.equal(await recorder.recordThread("th-add1"), 0);

    // 3. Third reading: first 3 steps left the bounded window, plus 2 new -> adds only 2, removes nothing.
    const windowed = [...rawIds.slice(3), ...extraIds, ...windowNewIds];
    currentRuns = mapT3ProjectionRuns(
      makeProj(windowed.map((id, i) => makeItem(id, i + 1))),
      { vaultRoot: "/vault" },
    ).runs;
    assert.equal(await recorder.recordThread("th-add1"), 1);
    detail = recorder.get("run-add1")!;
    assert.equal(detail.steps.length, 14);
    assert.equal(detail.run.steps, 14);
    assert.deepEqual(
      detail.steps.map((s) => s.item_id),
      [...expectedFirst10, ...extraIds.map((id) => sha(id).slice(0, 16)), ...windowNewIds.map((id) => sha(id).slice(0, 16))],
    );

    // 4. No raw id appears anywhere in either table.
    const dump = JSON.stringify({
      runs: db.prepare("SELECT * FROM vault_runs").all(),
      steps: db.prepare("SELECT * FROM vault_run_steps").all(),
    });
    for (const raw of [...rawIds, ...extraIds, ...windowNewIds]) {
      assert.ok(!dump.includes(raw), `database leaked raw item id ${raw}`);
    }

    // 5. Missing raw id -> step-<seq>; raw id literally "step-1" or 16-hex -> still hashed once, never stored raw.
    const edgeProj: T3Projection = {
      runs: [{ id: "run-edge-ids", ordinal: 1, status: "completed", startedAt: "2026-11-06T10:01:00.000Z", completedAt: "2026-11-06T10:01:05.000Z" }],
      turnItems: [
        { runId: "run-edge-ids", kind: "file_search", pattern: "a", status: "completed" },
        { id: "   ", runId: "run-edge-ids", kind: "file_search", pattern: "b", status: "completed" },
        { id: "step-1", runId: "run-edge-ids", kind: "file_search", pattern: "c", status: "completed" },
        { id: "0123456789abcdef", runId: "run-edge-ids", kind: "file_search", pattern: "d", status: "completed" },
      ],
      messages: [],
    };
    currentRuns = mapT3ProjectionRuns(edgeProj, { vaultRoot: "/vault" }).runs;
    assert.equal(await recorder.recordThread("th-add1"), 1);
    const edgeDetail = recorder.get("run-edge-ids")!;
    assert.deepEqual(edgeDetail.steps.map((s) => s.item_id), [
      "step-1",
      "step-2",
      sha("step-1").slice(0, 16),
      sha("0123456789abcdef").slice(0, 16),
    ]);
    const edgeDump = JSON.stringify(db.prepare("SELECT * FROM vault_run_steps WHERE run_id = 'run-edge-ids'").all());
    assert.ok(!edgeDump.includes("0123456789abcdef"), "raw 16-hex runtime id must be hashed, not stored verbatim");

    // 6. Direct EngineRun (bypassing mapT3ProjectionRuns) hashes identically and merges cleanly with mapped reading.
    currentRuns = [{
      runId: "run-add1",
      provider: "claude",
      status: "completed",
      startedAt: "2026-11-06T10:00:00.000Z",
      completedAt: "2026-11-06T10:00:10.000Z",
      usageStatus: "unavailable",
      steps: [
        { itemId: rawIds[0]!, seq: 1, kind: "command_execution", summary: "Ran echo step-1" },
        { itemId: "call_directNEW1234567890abcdef", seq: 2, kind: "command_execution", summary: "Ran echo direct" },
      ],
    }];
    assert.equal(await recorder.recordThread("th-add1"), 1);
    detail = recorder.get("run-add1")!;
    assert.equal(detail.steps.length, 15, "existing rawIds[0] matched by hash; only 1 new direct step added");
    assert.equal(detail.steps[14]!.item_id, sha("call_directNEW1234567890abcdef").slice(0, 16));

    // 7. Old DB rows written by b2534d1 ("…", "…-2") or earlier ("item-legacy-1") do not crash on re-read.
    db.prepare(
      `INSERT INTO vault_runs (run_id, thread_id, bot_id, origin, status, started_at, completed_at, usage_status, steps)
       VALUES ('run-old-ids', 'th-add1', 'bot-fin', 'chat', 'completed', '2026-11-06T10:02:00.000Z', '2026-11-06T10:02:05.000Z', 'unavailable', 3)`,
    ).run();
    const insOldStep = db.prepare(
      `INSERT INTO vault_run_steps (run_id, item_id, seq, kind, summary) VALUES (?, ?, ?, ?, ?)`,
    );
    insOldStep.run("run-old-ids", "…", 1, "command_execution", "Ran echo a");
    insOldStep.run("run-old-ids", "…-2", 2, "command_execution", "Ran echo b");
    insOldStep.run("run-old-ids", "item-legacy-1", 3, "command_execution", "Ran echo c");

    currentRuns = mapT3ProjectionRuns({
      runs: [{ id: "run-old-ids", ordinal: 1, status: "completed", startedAt: "2026-11-06T10:02:00.000Z", completedAt: "2026-11-06T10:02:05.000Z" }],
      turnItems: [
        { id: "toolu_01A2B3C4D5E6F7G8H9J0K1L2", runId: "run-old-ids", kind: "command_execution", input: "echo a", status: "completed" },
      ],
      messages: [],
    }, { vaultRoot: "/vault" }).runs;
    assert.equal(await recorder.recordThread("th-add1"), 1);
    const oldMerged = recorder.get("run-old-ids")!;
    assert.equal(oldMerged.steps.length, 4);
    assert.equal(oldMerged.steps[0]!.item_id, "…");
    assert.equal(oldMerged.steps[3]!.item_id, sha("toolu_01A2B3C4D5E6F7G8H9J0K1L2").slice(0, 16));
    assert.equal(await recorder.recordThread("th-add1"), 0, "subsequent re-read on old run is idempotent");

    // 8. Two different raw ids in one run that collide in their 16-hex hash still get two rows
    //    (both on first insert and on merge, via mapT3ProjectionRuns and directly via RunRecorder).
    const collidingHash = () => "deadbeef01234567";
    let collideRuns: EngineRun[] = mapT3ProjectionRuns({
      runs: [{ id: "run-col-map", ordinal: 1, status: "completed", startedAt: "2026-11-06T10:03:00.000Z", completedAt: "2026-11-06T10:03:05.000Z" }],
      turnItems: [
        { id: "toolu_COLLIDE_A_00000000000000", runId: "run-col-map", kind: "command_execution", input: "echo a", status: "completed" },
        { id: "toolu_COLLIDE_B_00000000000000", runId: "run-col-map", kind: "command_execution", input: "echo b", status: "completed" },
      ],
      messages: [],
    }, { vaultRoot: "/vault", hashId: collidingHash }).runs;
    const collideRec = new RunRecorder({
      db,
      engine: { runs: async () => collideRuns, threads: () => [], thread: () => undefined },
      now: () => new Date("2026-11-06T12:00:00.000Z"),
      tz: () => "UTC",
      threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      hashId: collidingHash,
    });
    assert.equal(await collideRec.recordThread("th-add1"), 1);
    const colMapped = collideRec.get("run-col-map")!;
    assert.equal(colMapped.steps.length, 2, "two colliding mapped ids get two rows");
    assert.deepEqual(colMapped.steps.map((s) => s.item_id), ["deadbeef01234567", "deadbeef01234567-2"]);
    assert.equal(await collideRec.recordThread("th-add1"), 0, "colliding mapped run is idempotent on re-read");

    // Direct RunRecorder collision: first reading has A, second reading has A and colliding B.
    collideRuns = [{
      runId: "run-col-direct",
      status: "completed",
      startedAt: "2026-11-06T10:04:00.000Z",
      completedAt: "2026-11-06T10:04:05.000Z",
      usageStatus: "unavailable",
      steps: [{ itemId: "call_COLLIDE_DIRECT_A_1111111111", seq: 1, kind: "command_execution", summary: "Ran echo a" }],
    }];
    assert.equal(await collideRec.recordThread("th-add1"), 1);
    assert.deepEqual(collideRec.get("run-col-direct")!.steps.map((s) => s.item_id), ["deadbeef01234567"]);

    collideRuns = [{
      runId: "run-col-direct",
      status: "completed",
      startedAt: "2026-11-06T10:04:00.000Z",
      completedAt: "2026-11-06T10:04:05.000Z",
      usageStatus: "unavailable",
      steps: [
        { itemId: "call_COLLIDE_DIRECT_A_1111111111", seq: 1, kind: "command_execution", summary: "Ran echo a" },
        { itemId: "call_COLLIDE_DIRECT_B_2222222222", seq: 2, kind: "command_execution", summary: "Ran echo b" },
      ],
    }];
    assert.equal(await collideRec.recordThread("th-add1"), 1);
    const colDirect = collideRec.get("run-col-direct")!;
    assert.equal(colDirect.steps.length, 2, "colliding raw id arriving on merge still gets a second row");
    assert.deepEqual(colDirect.steps.map((s) => s.item_id), ["deadbeef01234567", "deadbeef01234567-2"]);
    assert.equal(await collideRec.recordThread("th-add1"), 0, "colliding direct merge is idempotent on re-read");

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round 2 addendum 2: $(...) and backquotes keep white space inside a word, nested and unclosed", () => {
  // Core addendum examples.
  assert.equal(maskSecrets("TOKEN=$(echo abc123) run"), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=`echo abc123` run"), "TOKEN=… run");
  assert.equal(maskSecrets("API_KEY=$(cat f) run"), "API_KEY=… run");

  // All secret variants inside $(...) and backquotes.
  const variants = ["abc123", "abc#123", "abc}123", "abc]123", "ab'c1'23", '"ab"c123', "p@ss:w/rd?x=1&y"];
  for (const s of variants) {
    assert.equal(maskSecrets(`TOKEN=$(echo ${s}) run`), "TOKEN=… run", `$(...) variant ${s}`);
    assert.equal(maskSecrets(`TOKEN=\`echo ${s}\` run`), "TOKEN=… run", `backquote variant ${s}`);
  }

  // Nested command substitutions, subshells/arithmetic, and quotes containing ')'.
  assert.equal(maskSecrets("TOKEN=$(echo $(cat f) abc123) run"), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=`echo \\`cat f\\` abc123` run"), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=$(echo `cat f` abc123) run"), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=`echo $(cat f) abc123` run"), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=$( (echo abc123) ) run"), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=$((1 + 2)) run"), "TOKEN=… run");
  assert.equal(maskSecrets('TOKEN=$(echo "a) b" abc123) run'), "TOKEN=… run");
  assert.equal(maskSecrets("TOKEN=$(echo 'a) b' abc123) run"), "TOKEN=… run");

  // Unclosed $( and unclosed backquotes run to the end of the text, as an unclosed quote does.
  assert.equal(maskSecrets("TOKEN=$(echo abc123 run"), "TOKEN=…");
  assert.equal(maskSecrets("TOKEN=`echo abc123 run"), "TOKEN=…");
  assert.equal(maskSecrets("TOKEN=$(echo $(cat f) abc123 run"), "TOKEN=…");

  // Single quotes, $'...', and backslash escapes keep $( and backquotes literal.
  assert.equal(maskSecrets("echo '$(unclosed' next"), "echo '$(unclosed' next");
  assert.equal(maskSecrets("echo '`unclosed' next"), "echo '`unclosed' next");
  assert.equal(maskSecrets("echo $'$(unclosed' next"), "echo $'$(unclosed' next");
  assert.equal(maskSecrets("echo \\$(a b)"), "echo \\$(a b)");

  // Command substitutions inside double-quoted and single-quoted shell strings.
  assert.equal(maskSecrets('bash -c "TOKEN=$(echo abc123) run"'), 'bash -c "TOKEN=… run"');
  assert.equal(maskSecrets('bash -c "TOKEN=`echo abc123` run"'), 'bash -c "TOKEN=… run"');
  assert.equal(maskSecrets("bash -c 'echo $(echo \"ok\") && mysql -u root -pabc123 db'"), "bash -c 'echo $(echo \"ok\") && mysql -u root -p… db'");
  const nestedDqCmd = maskSecrets('bash -c "echo $(echo "ok") && mysql -u root -pabc123 db"');
  assert.ok(!nestedDqCmd.includes("abc123"), `nested double-quoted command leaked secret: ${nestedDqCmd}`);
  assert.ok(nestedDqCmd.includes("-p…"), `nested double-quoted command did not mask -p: ${nestedDqCmd}`);

  // Command substitution as Rule B / Rule C argument.
  assert.equal(maskSecrets("mysql -u root -p $(cat pass.txt) db"), "mysql -u root -p … db");
  assert.equal(maskSecrets("--token $(echo abc123) --flag"), "--token … --flag");

  // Ordinary non-secret commands with $(...) and backquotes stay readable.
  assert.equal(maskSecrets("echo $(date +%Y-%m-%d) done"), "echo $(date +%Y-%m-%d) done");
  assert.equal(maskSecrets("echo `uname -s` done"), "echo `uname -s` done");
});

test("round 3 fix: long and slash-heavy step paths stay linear and drop paths over 4,096 chars", async () => {
  const MB = 1024 * 1024;
  const BUDGET_MS = 50;
  const ATTEMPTS = 5;
  type StepKind = "file" | "search" | "grep" | "file_change";
  const stepKinds: StepKind[] = ["file", "search", "grep", "file_change"];

  const makeItem = (kind: StepKind, path: string, runId: string) => {
    if (kind === "file") {
      return { id: "it-1", runId, kind: "dynamic_tool", toolName: "Read", input: { file_path: path }, status: "completed" };
    }
    if (kind === "search") {
      return { id: "it-1", runId, kind: "file_search", pattern: "needle", path, status: "completed" };
    }
    if (kind === "grep") {
      return { id: "it-1", runId, kind: "dynamic_tool", toolName: "Grep", input: { pattern: "needle", path }, status: "completed" };
    }
    return { id: "it-1", runId, kind: "file_change", path, additions: 2, deletions: 1, status: "completed" };
  };

  const dir = mkdtempSync(join(tmpdir(), "peers-runs-r3-paths-"));
  try {
    const db = openDb(join(dir, "vault.db"));
    db.prepare("INSERT INTO vault_threads (thread_id, bot_id, origin, created_at) VALUES (?, ?, ?, ?)")
      .run("th-r3", "bot-fin", "chat", "2026-11-06T10:00:00.000Z");

    let runSeq = 0;
    const recordMapped = async (kind: StepKind, path: string, attempts = ATTEMPTS) => {
      let bestMs = Infinity;
      let storedStep: StoredRunStep | undefined;
      for (let i = 0; i < attempts; i++) {
        const runId = `run-r3-${++runSeq}`;
        const proj: T3Projection = {
          runs: [{
            id: runId,
            ordinal: runSeq,
            providerInstanceId: "claudeAgent",
            status: "completed",
            startedAt: "2026-11-06T10:00:00.000Z",
            completedAt: "2026-11-06T10:00:01.000Z",
          }],
          turnItems: [makeItem(kind, path, runId)],
          messages: [],
        };
        const t0 = performance.now();
        const runs = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
        const recorder = new RunRecorder({
          db,
          engine: { runs: async () => runs, threads: () => [], thread: () => undefined },
          now: () => new Date("2026-11-06T12:00:00.000Z"),
          tz: () => "UTC",
          threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
        });
        assert.equal(await recorder.recordThread("th-r3"), 1);
        const elapsed = performance.now() - t0;
        if (elapsed < bestMs) bestMs = elapsed;
        const detail = recorder.get(runId)!;
        assert.equal(detail.steps.length, 1);
        storedStep = detail.steps[0]!;
      }
      return { bestMs, step: storedStep! };
    };

    const assertNoPathStep = (label: string, kind: StepKind, step: StoredRunStep) => {
      assert.equal(step.target_path, null, `${label} (${kind}): expected no target_path`);
      assert.equal(step.in_vault, null, `${label} (${kind}): expected null in_vault`);
      assert.equal(step.status, "completed", `${label} (${kind}): status preserved`);
      if (kind === "file") {
        assert.equal(step.tool_name, "Read");
        assert.equal(step.summary, "Used Read", `${label} (file): fallback summary without display name`);
      } else if (kind === "search") {
        assert.equal(step.summary, "Searched files for needle");
      } else if (kind === "grep") {
        assert.equal(step.tool_name, "Grep");
        assert.equal(step.summary, "Searched files for needle");
      } else {
        assert.equal(step.additions, 2);
        assert.equal(step.deletions, 1);
        assert.equal(step.summary, "Edited files (+2 −1)", `${label} (file_change): fallback summary with diff counts`);
      }
    };

    // Warm up SQLite statements and JIT before taking timed measurements.
    await recordMapped("file", "/vault/Notes/Warmup.md", 1);

    // 1. Exact 4,096-char boundary (handled as before) and 4,097-char over-limit (no path).
    const slash4096 = "/".repeat(4095) + "a";
    const slash4097 = "/".repeat(4096) + "a";
    assert.equal(slash4096.length, 4096);
    assert.equal(slash4097.length, 4097);

    for (const kind of stepKinds) {
      const ok = await recordMapped(kind, slash4096);
      assert.ok(ok.bestMs < BUDGET_MS, `4,096 slashes (${kind}) took ${ok.bestMs.toFixed(1)} ms`);
      if (kind === "file") {
        assert.equal(ok.step.target_path, "a");
        assert.equal(ok.step.in_vault, false);
        assert.equal(ok.step.summary, "Read a");
      } else if (kind === "file_change") {
        assert.equal(ok.step.target_path, "a");
        assert.equal(ok.step.in_vault, false);
        assert.equal(ok.step.summary, "Edited a (+2 −1)");
      } else {
        assert.equal(ok.step.target_path, null);
        assert.equal(ok.step.in_vault, null);
        assert.equal(ok.step.summary, "Searched files for needle");
      }

      const over = await recordMapped(kind, slash4097);
      assert.ok(over.bestMs < BUDGET_MS, `4,097 slashes (${kind}) took ${over.bestMs.toFixed(1)} ms`);
      assertNoPathStep("4,097 slashes", kind, over.step);
    }

    // 2. Exact 4,096 vs 4,097 vs 1 MB inside the vault (also stops storing megabyte vault paths).
    const inVault4096 = "d/".repeat(2047) + "ab";
    const inVault4097 = "d/".repeat(2047) + "abc";
    const inVault1MB = "a".repeat(MB);
    assert.equal(inVault4096.length, 4096);
    assert.equal(inVault4097.length, 4097);

    for (const kind of stepKinds) {
      const ok = await recordMapped(kind, inVault4096);
      assert.ok(ok.bestMs < BUDGET_MS, `4,096 in-vault (${kind}) took ${ok.bestMs.toFixed(1)} ms`);
      assert.equal(ok.step.target_path, inVault4096);
      assert.equal(ok.step.in_vault, true);
      if (kind === "file") assert.equal(ok.step.summary, "Read ab");
      else if (kind === "file_change") assert.equal(ok.step.summary, "Edited ab (+2 −1)");
      else assert.equal(ok.step.summary, "Searched files for needle");

      const over = await recordMapped(kind, inVault4097);
      assert.ok(over.bestMs < BUDGET_MS, `4,097 in-vault (${kind}) took ${over.bestMs.toFixed(1)} ms`);
      assertNoPathStep("4,097 in-vault", kind, over.step);

      const big = await recordMapped(kind, inVault1MB);
      assert.ok(big.bestMs < BUDGET_MS, `1 MB in-vault (${kind}) took ${big.bestMs.toFixed(1)} ms`);
      assertNoPathStep("1 MB in-vault", kind, big.step);
    }

    // 3. All six 1 MB slash/backslash path shapes through mapT3ProjectionRuns + RunRecorder.recordThread.
    const oneMbCases: [string, string][] = [
      ["1 MB / + a", "/".repeat(MB) + "a"],
      ["1 MB \\ + a", "\\".repeat(MB) + "a"],
      ["C: + 1 MB \\ + a", "C:" + "\\".repeat(MB) + "a"],
      ["// + 1 MB / + a", "//" + "/".repeat(MB) + "a"],
      ["file://host + 1 MB / + a", "file://host" + "/".repeat(MB) + "a"],
      ["tab + 1 MB / + a", "\t" + "/".repeat(MB) + "a"],
    ];
    for (const [label, path] of oneMbCases) {
      for (const kind of stepKinds) {
        const res = await recordMapped(kind, path);
        assert.ok(res.bestMs < BUDGET_MS, `${label} (${kind}) took ${res.bestMs.toFixed(1)} ms`);
        assertNoPathStep(label, kind, res.step);
      }
    }

    // 4. Direct RunRecorder paths (bypassing mapT3ProjectionRuns) also stay linear at 1 MB:
    //    outsideFileName's trailing-slash loop and sanitizeStepSummary's error-class split.
    const recordDirect = async (step: EngineRun["steps"][number]) => {
      let bestMs = Infinity;
      let storedStep: StoredRunStep | undefined;
      for (let i = 0; i < ATTEMPTS; i++) {
        const runId = `run-r3-direct-${++runSeq}`;
        const t0 = performance.now();
        const recorder = new RunRecorder({
          db,
          engine: {
            runs: async () => [{
              runId,
              status: "completed",
              startedAt: "2026-11-06T10:00:00.000Z",
              completedAt: "2026-11-06T10:00:01.000Z",
              usageStatus: "unavailable",
              steps: [step],
            }],
            threads: () => [],
            thread: () => undefined,
          },
          now: () => new Date("2026-11-06T12:00:00.000Z"),
          tz: () => "UTC",
          threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
        });
        assert.equal(await recorder.recordThread("th-r3"), 1);
        const elapsed = performance.now() - t0;
        if (elapsed < bestMs) bestMs = elapsed;
        storedStep = recorder.get(runId)!.steps[0]!;
      }
      return { bestMs, step: storedStep! };
    };

    const directOutside = await recordDirect({
      itemId: "direct-slash-1mb",
      seq: 1,
      kind: "dynamic_tool",
      toolName: "Read",
      targetPath: "\t" + "/".repeat(MB) + "a",
      inVault: false,
      summary: "Read a",
    });
    assert.ok(directOutside.bestMs < BUDGET_MS, `direct outsideFileName 1 MB took ${directOutside.bestMs.toFixed(1)} ms`);
    assert.equal(directOutside.step.target_path, "a");
    assert.equal(directOutside.step.in_vault, false);

    const directErr = await recordDirect({
      itemId: "direct-err-1mb",
      seq: 1,
      kind: "error",
      summary: "err:" + " ".repeat(MB) + "\n",
    });
    assert.ok(directErr.bestMs < BUDGET_MS, `direct error summary 1 MB took ${directErr.bestMs.toFixed(1)} ms`);
    assert.equal(directErr.step.summary, "Failed: …");

    // 5. Trailing-slash trimming loop preserves exact behaviour on outside paths up to 4,096 chars.
    assert.deepEqual(normalizeStepPath("/etc/hosts///", "/vault"), { targetPath: "hosts", displayName: "hosts", inVault: false });
    assert.deepEqual(normalizeStepPath("C:\\Users\\alice\\notes.txt\\\\\\", "/vault"), { targetPath: "notes.txt", displayName: "notes.txt", inVault: false });
    assert.deepEqual(normalizeStepPath("/tmp/a" + "/".repeat(4090), "/vault"), { targetPath: "a", displayName: "a", inVault: false });
    assert.equal(normalizeStepPath("/".repeat(4096), "/vault"), undefined);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("U2b fix 6: sanitizeErrorMessage trims linearly across 2,000 error steps and matches c355fda stored text on every input shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-runs-u2b-fix6-"));
  try {
    const db = openDb(join(dir, "vault.db"));

    // Expected stored summaries captured directly from start commit c355fda before replacing the regex.
    const table: { name: string; message: string; code?: string; expected: string }[] = [
      { name: "ends in spaces", message: "command failed   stdout: secret", expected: "Failed: command failed" },
      { name: "ends in colons", message: "command failed::: stdout: secret", expected: "Failed: command failed" },
      { name: "ends in brackets", message: "command failed [ ] [ stdout: secret", expected: "Failed: command failed" },
      { name: "ends in dash", message: "command failed - stdout: secret", expected: "Failed: command failed" },
      { name: "ends in open paren", message: "command failed ( stderr: secret", expected: "Failed: command failed" },
      { name: "ends in semicolon and comma", message: "command failed;, output: secret", expected: "Failed: command failed" },
      { name: "ends in mixed punctuation and unicode space", message: "command failed \u00a0\u2003:;,-([] stdout: secret", expected: "Failed: command failed" },
      { name: "ends in close paren (kept)", message: "command failed (code 2) stdout: secret", expected: "Failed: command failed (code 2)" },
      { name: "nothing to trim before stdout", message: "command failed stdout: secret", expected: "Failed: command failed" },
      { name: "no output keyword at all", message: "plain error:;,-([] ", expected: "Failed: plain error:;,-([]" },
      { name: "only trim chars before stdout", message: "  :;,-([]  stdout: secret", expected: "Failed: Failed" },
      { name: "only spaces before stderr", message: "   stderr: secret", expected: "Failed: Failed" },
      { name: "leading spaces and trailing trim chars", message: "   real error : - [ stdout: secret", expected: "Failed: real error" },
      { name: "code with trailing trim chars", message: "failed stdout: x", code: "ERR_BAD:: - [ stdout: y", expected: "Failed: ERR_BAD: failed" },
      { name: "code only trim chars before stdout", message: "boom", code: ":;,-([] stdout: y", expected: "Failed: boom" },
      {
        name: "slowest shape",
        message: ": ".repeat(496) + "x stdout",
        expected: "Failed: : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : : :…",
      },
    ];

    for (let i = 0; i < table.length; i++) {
      const row = table[i]!;
      const runId = `run-u2b6-tbl-${i}`;
      const proj: T3Projection = {
        runs: [{
          id: runId,
          ordinal: i + 1,
          providerInstanceId: "claudeAgent",
          status: "failed",
          startedAt: "2026-11-06T10:00:00.000Z",
          completedAt: "2026-11-06T10:00:01.000Z",
        }],
        turnItems: [{
          id: `item-u2b6-${i}`,
          runId,
          kind: "error",
          status: "failed",
          message: row.message,
          ...(row.code ? { code: row.code } : {}),
        }],
        messages: [],
      };
      const runs = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
      const recorder = new RunRecorder({
        db,
        engine: { runs: async () => runs, threads: () => [], thread: () => undefined },
        now: () => new Date("2026-11-06T12:00:00.000Z"),
        tz: () => "UTC",
        threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
      });
      assert.equal(await recorder.recordThread(`th-u2b6-tbl-${i}`), 1);
      const detail = recorder.get(runId)!;
      assert.equal(detail.steps.length, 1);
      assert.equal(detail.steps[0]!.summary, row.expected, `stored summary matches c355fda for "${row.name}"`);
    }

    // Performance: 2,000 error steps with the slowest shape (": " x 496 + "x stdout") take <= 3x
    // as long as 2,000 error steps with a plain message of the same length, best of five.
    const slowest = ": ".repeat(496) + "x stdout";
    const plain = "e ".repeat(496) + "x stdout";
    assert.equal(slowest.length, plain.length);

    const time2000 = async (message: string, tag: string): Promise<number> => {
      let bestMs = Infinity;
      for (let attempt = 0; attempt < 5; attempt++) {
        const runId = `run-u2b6-perf-${tag}-${attempt}`;
        const proj: T3Projection = {
          runs: [{
            id: runId,
            ordinal: attempt + 1,
            providerInstanceId: "claudeAgent",
            status: "failed",
            startedAt: "2026-11-06T10:00:00.000Z",
            completedAt: "2026-11-06T10:00:01.000Z",
          }],
          turnItems: Array.from({ length: 2000 }, (_, k) => ({
            id: `err-${tag}-${attempt}-${k}`,
            runId,
            kind: "error",
            status: "failed",
            message,
          })),
          messages: [],
        };
        const t0 = performance.now();
        const runs = mapT3ProjectionRuns(proj, { vaultRoot: "/vault" }).runs;
        const recorder = new RunRecorder({
          db,
          engine: { runs: async () => runs, threads: () => [], thread: () => undefined },
          now: () => new Date("2026-11-06T12:00:00.000Z"),
          tz: () => "UTC",
          threadMeta: () => ({ botId: "bot-fin", origin: "chat" }),
        });
        assert.equal(await recorder.recordThread(`th-u2b6-perf-${tag}-${attempt}`), 1);
        const ms = performance.now() - t0;
        if (ms < bestMs) bestMs = ms;
      }
      return bestMs;
    };

    const plainMs = await time2000(plain, "plain");
    const slowestMs = await time2000(slowest, "slowest");
    const ratio = slowestMs / Math.max(plainMs, 1);
    assert.ok(
      slowestMs <= plainMs * 3,
      `2,000 slowest error steps (${slowestMs.toFixed(1)} ms) exceeded 3x plain (${plainMs.toFixed(1)} ms, ratio=${ratio.toFixed(2)}x)`,
    );

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
