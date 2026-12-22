# ADR 0023: run log and agent usage without billing

## Status
Accepted.

## Context
Peers runs every agent on an embedded headless T3 server (ADR 0003) using the owner's Claude,
Codex, or Antigravity sign-ins (ADR 0015). Previously, Peers kept only the conversation messages
from T3's bounded thread projection (`/api/orchestration/threads/:id/bounded`) and discarded the
`runs`, `providerTurns`, and `turnItems` arrays. Owners could see what an agent answered, but not
what steps it took to produce that answer, how long it ran, or how heavily each agent was used
over time.

At the same time, Peers does not want to turn its state database into a raw transcript of file
contents, command output, or chain-of-thought reasoning — nor can it display currency costs,
because agents run on subscriptions and the runtime emits no pricing events.

## Decision

1. **Read finished runs from the thread projection at the end of a run.**
   - `BotEngine` gains `runs(threadId, opts?: { signal?: AbortSignal }): Promise<EngineRun[]>`.
     `T3Engine` maps the thread's `/api/orchestration/threads/:id/bounded` projection (`runs`,
     `providerTurns`, `turnItems`, `runtimeRequests`) into finished runs; `DemoEngine` returns
     deterministic scripted runs (2–6 steps and plausible duration/token counts per reply) so
     demo mode and browser checks exercise the full flow.
   - `RunRecorder` (`src/vault/runs.ts`) records finished runs whenever a thread finishes a run,
     keyed by `run_id`. Re-recording an existing run merges monotonically: it fills usage when
     the stored row has none (or upgrades `partial` to `reported`) and inserts newly seen steps
     without ever deleting stored steps or lowering any stored number; a run already marked as
     `reported` is never altered by a `partial` or `unavailable` reading, and recording the same
     reading twice changes nothing. A stored run waits for its usage when it reported none and
     ended less than 24 hours ago: after storing one, `RunRecorder` re-reads its thread after
     30 seconds and after 5 minutes (with unref'd timers cleared by `stop()`). At startup,
     catch-up runs in the background at one thread per second on threads active in the last
     30 days, skipping threads whose latest finished run is already stored unless that latest
     stored run waits for its usage. Runtime read failures log one line per start containing
     only the error class and HTTP status (never the runtime's response body), conversation-load
     backfills retry at most once in 10 minutes per thread, and `stop()` clears all timers and
     aborts in-flight runtime reads immediately.
   - Recording is strictly tolerant and best-effort: every field from the runtime is optional,
     unknown step kinds are stored with their kind and no summary, a projection lacking `runs`
     records nothing and logs once, and recorder errors never stop a conversation from loading or
     a run from finishing.

2. **Store what each step was, never what it produced.**
   - Two additive tables live in `vault.db` (created automatically for new and existing states):
     - `vault_runs`: `run_id` (PK), `thread_id`, `bot_id`, `origin`, `provider`, `model`,
       `status`, `error_class`, `error_message`, `requested_at`, `started_at`, `completed_at`,
       `duration_ms`, `input_tokens`, `output_tokens`, `cached_input_tokens`,
       `cache_creation_tokens`, `reasoning_tokens`, `usage_status` (`reported`, `partial`,
       `unavailable`), `steps`.
     - `vault_run_steps`: `run_id`, `item_id`, `seq`, `kind`, `tool_name`, `target_path`,
       `in_vault`, `summary`, `status`, `exit_code`, `additions`, `deletions`, `started_at`,
       `completed_at`.
   - Kept step kinds are file changes, command executions, tool calls, file searches, web
     searches, approval/user-input requests, subagents, and errors. Reasoning, messages, plans,
     checkpoints, compactions, and system notices are skipped.
   - Command outputs, tool outputs, search snippets, file contents, diffs, and reasoning text are
     never stored. Every stored text that is not a path inside the vault — commands, tool inputs,
     search patterns, web queries, subagent descriptions, request prompts, error messages,
     outside-vault file names, and runtime-supplied `provider`, `model`, and step `kind` values —
     passes through one pure linear-time scanner `maskSecrets(text)` in `src/vault/mask.ts` before
     being cut at 120 characters (step summaries capped at 240 characters overall). A step's
     `item_id` never goes through the mask (provider ids such as `toolu_…` and `call_…` are
     key-shaped): it is stored as the first 16 hexadecimal characters of the SHA-256 of the raw id
     the runtime gave, or `step-<seq>` when none was given, so nothing of the raw id is stored and
     re-reading a run matches stored steps reliably. The masking is a net, not a wall: the runtime
     keeps every command in full in its own store, and the run log is a second, short copy that
     other members of the vault can read.
   - **Masking rule (`src/vault/mask.ts`).** Only the first line and at most its first 1,000
     characters are scanned (when longer, the last word inside the 1,000 is dropped and the
     result ends with `…`). Text is split into words shell-style (single quotes, double quotes,
     `$'…'`, backslash escapes, unclosed quotes running to the end), joined by one space each;
     a single quoted word containing white space is scanned recursively up to 3 levels deep (a
     4th level becomes `…`), keeping its quotes. Loops only — no regular expressions. Watched
     words are `token`, `secret`, `key`, `password`, `passwd`, `pwd`, `pass`, `passphrase`,
     `authorization`, `auth`, `credential`, `cookie`, `signature`, `sig`, and `jwt`; a name
     (letters, digits, `_`, `.`, `-`, split at non-alphanumeric boundaries and `lowerUpper`) is
     watched when any part (case-insensitive, trailing digits removed, with or without one
     trailing `s`) ends with a watched word. On every word in order:
     - **A (same word):** after the first watched name (plus optional closing quotes/brackets)
       and separator (`=`, `:`, `+=`, `?=`, `:=`, `=>`), the rest of the word becomes `…`, or
       if empty triggers rule B.
     - **B (following words):** when triggered by A, or on an unquoted non-`$`, non-file-name
       word whose trailing name is watched and is an option (`-…`), has 2+ parts, has 3+
       all-caps letters, or is followed by a standalone separator (kept), all following words
       up to the next option, operator, or end collapse to one `…`.
     - **C (command-specific):** `-p` (joined or next word) on `mysql`, `mysqldump`, `mariadb`,
       `sshpass`, `docker login`; `-a` (next word) and `auth` (any case, up to an operator) on
       `redis-cli`; `-k`/`-pass`/`-passin`/`-passout` on `openssl`; `-N`/`-P` on `ssh-keygen`;
       `-w` on `security`; `--body`/`-b` on `gh secret`; password after `:` on `-u`/`--user` for
       `curl`, `wget`, `http`, `https`; arguments of `echo`/`printf` up to the next operator when
       the text holds `--with-token`, `--password-stdin`, or `>`/`>>`/`tee` into a `.env*` or
       watched-name file.
     - **D (URL password):** `user:password@` after `://` before the next `/` masks the password.
     - **E (key prefix):** `sk-`, `ghp_`, `gho_`, `ghs_`, `ghu_`, `github_pat_`, `glpat-`,
       `xoxb-`, `xoxp-`, `xoxa-`, `AKIA`, `ASIA`, `AIza`, or `eyJ` at word start or after a
       non-alphanumeric char when 16+ chars remain masks to the end of the word.
     - **F (key shape):** 24+ contiguous letters/digits containing at least 2 letters and 2
       digits masks that stretch and adjacent `[A-Za-z0-9+=-_]` characters.
   - **Known and accepted costs of the rule:** `npm run tokens:build` shows as
     `npm run tokens:…`; `git config credential.helper store` loses `store`; a full
     40-character commit id is masked; and after a watched option the plain words up to the next
     option are lost (`mysql --password abc123 mydb`).
   - **What the masking does not promise:** a secret in plain prose (`the password is abc123`);
     a bare lower-case watched word and its value (`auth abc123`, `secret key abc123`) outside
     the commands of rule C; a secret as a plain argument of an unlisted command
     (`mytool login abc123`); a short secret with no name; a secret an agent wrote to a file or
     read from one. Lines after the first are never stored.
   - **Paths and errors.** A path inside the vault (holding no control characters and resolving
     under the vault root with no `~`, `$`, drive letter, UNC prefix, URI scheme, or escaping
     `..`) is stored verbatim and never masked (`in_vault = 1`), preserving spaces and literal
     `\`, and its step shows the unmasked file name. A path holding a control character counts
     as outside the vault. Outside-vault paths store only their masked file name (`in_vault = 0`,
     never linked), with control characters replaced by spaces. A path from the runtime longer
     than 4,096 characters is treated as no path, so the step is stored without a `target_path`
     or display name while keeping the rest of its fields. Errors keep their class and the
     first line of their message only, stripping everything from the first `stdout`, `stderr`,
     or `output` onward, and rewriting every word that is an absolute path (starting with `/`,
     `~`, a drive letter, or `\\`, also inside quotes) to vault-relative when inside the vault
     and to its file name when outside before masking and cutting; commands keep their paths.

3. **Tokens and time, no money.**
   - Runs and usage summaries track run count, wall-clock duration, and token totals only. No
     pricing table, currency figure, or spend budget is stored or displayed.
   - Token usage is read from `turnTokenUsage` only (never falling back to `tokenUsage`, which
     may be the thread's running total). T3's `usageStatus` value `complete` maps to Peers'
     `reported`, `partial` stays `partial`, and `unavailable` or any unknown/missing value maps
     to `unavailable`.
   - Total tokens for a run are strictly `input_tokens + output_tokens`, computed on read from
     the stored parts. `cached_input_tokens`, `cache_creation_tokens`, and `reasoning_tokens` are
     stored in their own columns as breakdown parts and are never added to the total, because the
     runtime's `inputTokens` already includes cache reads and writes and `outputTokens` includes
     reasoning. When `usage_status` is `unavailable` or either `input_tokens` or `output_tokens`
     is missing, the total stays `null` and the UI says `"tokens not reported"` (or omits tokens
     on the reply line) rather than showing zero. When only some runs or turns in a figure
     reported tokens (`usage_status: "partial"`), the figure reads `"… tokens or more"`.
   - Daily rollups (`today`, `last_7_days`, `this_month`, and the 30-day strip) bucket runs by
     local calendar date in `settings.tz`, the same time zone Peers uses for Today and schedules.

4. **Retention.**
   - `vault_run_steps` rows are pruned 30 days after their run's timestamp; `vault_runs` rows are
     pruned after 400 days. Pruning runs at open and once per day on the server's tick.

5. **Access and routes.**
   - `GET /api/runs?bot=<id>&limit=<n>`, `GET /api/runs/<run_id>`, and `GET /api/usage[?bot=<id>]`
     require an authenticated session and enforce the exact same conversation-read check as
     `GET /api/bots/:id/threads` and `GET /api/threads/:id` (`VaultApp.canReadBot`, which under
     ADR 0014 allows all active owners and members and refuses unauthenticated or disabled users).
   - `GET /api/threads/:id` attaches `run_id` and a compact `run` summary to each finished agent
     reply so the client draws `button.run-line` with no second request and fetches steps lazily
     on click. When messages omit `runId`, each reply pairs with the unused run that ended nearest
     to its time within 5 seconds (at most one reply per run); runs paired with no reply show
     nowhere in the conversation.

## Consequences

- Existing vaults gain both tables automatically at open with zero data loss and zero startup
  delay; recent threads backfill in the background without re-reading already-stored threads.
- Existing rows recorded by an earlier build read back with `input_tokens + output_tokens`
  automatically (no doubled totals) because totals are computed on read from the stored columns.
- The state database stays compact and free of sensitive tool outputs or command secrets.
- Real-time live steps while an agent is mid-run remain out of scope here and will subscribe to
  thread events in a later batch (R2).
- On a real T3 0.1.13 server, one live run per provider must confirm that 0.1.13 exposes `runs`,
  `providerTurns`, `turnItems`, `turnTokenUsage`, `usageStatus` (`complete`/`partial`/`unavailable`),
  `message.runId`, and that `inputTokens` includes cached tokens as in 0.1.14-nightly.
