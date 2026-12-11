# ADR 0015: Google Antigravity as an embedded T3 provider

## Status
Accepted.

## Context
Peers already runs bots on an embedded headless T3 server (`t3 serve`) with two providers: Anthropic Claude (`claude`, mapped to T3's `claudeAgent`) and OpenAI Codex (`codex`, mapped to T3's `codex`) (ADR 0003). Both rely on isolated CLI home directories (`homePath` under `/state/agents`) and host-side sign-in commands (`claude auth login`, `codex login`).

Users also want access to Google Antigravity (`antigravity`) models alongside Claude and Codex inside the same vaults, conversations, agent settings, and mobile/desktop pickers, without mixing agent state or Google credentials with the operator's personal Antigravity installation or host environment variables.

In T3 Code `v0.1.7`, Antigravity support lacked open model access for ACP clients (`agy` 1.5.1+) and cross-restart Google account status caching. T3 Code `v0.1.13` supports:
- `driver: "antigravity"` with `instanceId: "antigravity"`, isolated profile storage (`<t3BaseDir>/userdata/providers/antigravity/<sha256("antigravity")>` via `GEMINI_HOME`, `AGY_ACP_FORCE_FILE_STORAGE=1`, and `SSH_CONNECTION` so headless `--login` stores tokens per profile instead of touching the host OS keyring),
- WebSocket RPCs `provider.auth.start` / `provider.auth.subscribe` / `provider.auth.respond` / `provider.auth.complete` / `provider.auth.cancel` and `provider.install.start` / `provider.install.subscribe` / `provider.install.cancel` (T3 `v0.1.13` auth tokens include `providers:manage`),
- Per-model thinking options keyed under `"thought_level"` and default model slug `"antigravity-default"`,
- Persisted provider status cache (`providerStatusCache`) across server restarts.

## Decision
1. **Add `"antigravity"` as a third first-class provider.**
   - Vault definitions (`docs/specs/bot.schema.json`, `bots.ts`), vault default model settings (`state.ts`), conversation overrides (`conversations.ts`), engine mappings (`engine.ts`), HTTP routes (`server.ts`), CLI helpers, and web UI pickers recognise `"antigravity"` alongside `"claude"` and `"codex"`.
   - `T3Engine` maps `"antigravity"` to T3's `"antigravity"` instance, `"thought_level"` effort option, and `"antigravity-default"` fallback model.
   - `modelsFromConfig()` only marks `"antigravity"` ready once T3 reports it installed and authenticated (since T3 reports `status: "warning", auth: { status: "unknown" }` while signed out).
2. **Upgrade embedded T3 to `0.1.13` and pre-install Google's Antigravity CLI in the container.**
   - `container/Containerfile` bumps `T3_VERSION` to `0.1.13` and installs the verified official Linux `antigravity` binary from Google's release manifest (SHA-512 checked), linked as both `/usr/local/bin/antigravity` and `/usr/local/bin/agy`.
   - No Google/Gemini credentials live in the image. On non-container development hosts without `agy` on `PATH`, `SignIns` falls back to T3's `provider.install.*` RPC when starting sign-in.
3. **Keep Antigravity isolated per vault.**
   - `cleanEnv()` strips ambient `GEMINI_*`, `GOOGLE_*`, `AGY_*`, `GCLOUD_*`, and `CLOUDSDK_*` variables from embedded T3 and login subprocesses so host API keys or gcloud config never leak into vault agents.
   - `writeProviderSettings()` enables `providerInstances.antigravity` (`driver: "antigravity"`, default `authMethod: "oauth-personal"`) while preserving any explicit user overrides.
4. **Drive Settings and CLI sign-in cleanly.**
   - `SignIns` bridges Antigravity browser/code sign-in in Settings over `T3Client`'s `provider.auth.*` (and `provider.install.*` if missing) WebSocket RPCs rather than spawning a duplicate interactive ACP server outside T3, so T3 discovers models and caches auth immediately on completion.
   - `peers login antigravity` runs `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp --login` with the same clean environment pointing at `<stateDir>/t3`'s isolated Antigravity profile directory.

## Consequences
- Vaults gain Google Antigravity models and `thought_level` reasoning controls on any agent, conversation, or vault default without changing `.peers/` layout rules.
- Antigravity sessions, tokens, and cached model metadata remain strictly isolated per vault inside T3's state directory.
- Updating `container/Containerfile` to `t3 v0.1.13` and pre-installing `antigravity`/`agy` increases the container build slightly but eliminates a ~100 MiB runtime download on first headless sign-in inside the box.
