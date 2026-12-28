/**
 * The commands that run inside the container (or in development): `serve`, `pair`, `login`
 * (TECHNICAL.md §13, ADR 0004). On the host, `peers up` starts the container that runs them
 * (box.ts).
 *
 *   peers serve [dir] [--port 4777] [--host 0.0.0.0] [--origin https://mac.tailnet.ts.net]
 *                     [--t3-port 4778] [--t3-origin https://mac.tailnet.ts.net:8443]
 *                     [--demo] [--scripted] [--new-vault] [--t3-bin path] [--agent-homes dir] [--state-dir dir]
 *   peers serve <empty> --scripted --assistant-exchange --state-dir <new> --exchange-socket <private-socket>
 *   peers pair [dir]              a one-time pairing code for a phone or another browser
 *   peers login claude|codex|antigravity  sign the agents' own Claude Code, Codex or Antigravity in, once
 *
 * Agents run on an embedded headless T3 (ADR 0003, ADR 0015) with their own config folders and
 * isolated Antigravity profile. `--scripted` runs the demo engine instead: no T3, no model, no cost.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { VaultApp } from "./app.ts";
import { listenExchange } from "./assistant-ipc.ts";
import { seedUserBaselineSql } from "./files.ts";
import { mintPairingCode, PACKAGE_ROOT, VaultServer } from "./server.ts";
import {
  checkVaultRootBeforeOpen, createUserRow, ensureUsersMigrated, ensureVaultId, findUserByNameOrId,
  getUser, listUsers, openDb, primaryOwnerId, seedUserReadsSql, stateDirFor,
  t3SameHostnameWarning, updateUserRow, validateT3Origin, VaultPathError, type UserRole, type VaultUser,
} from "./state.ts";
import { antigravityProfileDir, cleanEnv, defaultAgentHomes, resolveT3Bin } from "./t3/runtime.ts";

export function parse(args: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) { flags.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--") && !["--demo", "--assistant-exchange", "--scripted", "--no-watch", "--build", "--create", "--new-vault"].includes(a)) {
      flags.set(a.slice(2), next);
      i++;
    } else {
      flags.set(a.slice(2), true);
    }
  }
  return { positional, flags };
}

export const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

export function vaultDir(positional: string[]): string {
  return resolve(positional[0] ?? process.env.PEERS_VAULT ?? join(homedir(), "Peers Vault"));
}

/** Sign the agents' own Claude Code, Codex or Antigravity in, isolated from the user's own config (ADR 0003, ADR 0015). */
export function login(argv: string[]): number {
  const { positional, flags } = parse(argv);
  const which = positional[0];
  if (which !== "claude" && which !== "codex" && which !== "antigravity") {
    console.error("usage: peers login claude|codex|antigravity");
    return 2;
  }
  if (which === "antigravity") {
    const dir = vaultDir(positional.slice(1));
    const stateDir = stateDirFor(ensureVaultId(dir), str(flags.get("state-dir")));
    const profileDir = antigravityProfileDir(join(stateDir, "t3"));
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    console.log(`Signing in the agents' Antigravity (kept in ${profileDir}, separate from yours).`);
    const env = cleanEnv(process.env, {
      GEMINI_HOME: profileDir,
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    });
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    const args = ["acp", "--gemini-dir", profileDir, "--app-data-dir", "antigravity-acp", "--login"];
    let r = spawnSync("agy", args, { stdio: "inherit", env });
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      r = spawnSync("antigravity", args, { stdio: "inherit", env });
    }
    if (r.error) {
      console.error(`could not run agy: ${r.error.message}`);
      return 1;
    }
    return r.status ?? 1;
  }
  const base = str(flags.get("agent-homes"));
  const homes = base ? { claude: join(base, "claude"), codex: join(base, "codex") } : defaultAgentHomes();
  const home = homes[which];
  mkdirSync(home, { recursive: true, mode: 0o700 });
  console.log(`Signing in the agents' ${which === "claude" ? "Claude Code" : "Codex"} (kept in ${home}, separate from yours).`);
  const r = which === "claude"
    ? spawnSync("claude", ["auth", "login", "--claudeai"], { stdio: "inherit", env: cleanEnv(process.env, { CLAUDE_CONFIG_DIR: home }) })
    : spawnSync("codex", ["login", "--device-auth"], { stdio: "inherit", env: cleanEnv(process.env, { CODEX_HOME: home }) });
  if (r.error) {
    console.error(`could not run ${which}: ${r.error.message}`);
    return 1;
  }
  return r.status ?? 1;
}

function ownerNameFor(stateDir: string): string {
  const file = join(stateDir, "settings.json");
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { owner?: unknown };
      if (typeof parsed.owner === "string" && parsed.owner.trim()) return parsed.owner.trim();
    } catch { /* fallback */ }
  }
  const envUser = process.env.USER;
  return envUser ? envUser.charAt(0).toUpperCase() + envUser.slice(1) : "Owner";
}

function parseRoleFlag(flags: Map<string, string | true>): UserRole | null {
  if (!flags.has("role")) return "member";
  const raw = str(flags.get("role"));
  if (raw === "owner" || raw === "member") return raw;
  console.error(`invalid --role "${String(raw ?? "")}" (use member or owner)`);
  return null;
}

/** Mint a one-time pairing code for a vault this machine (or container) serves. */
export function pair(argv: string[]): number {
  const { positional, flags } = parse(argv);
  const dir = vaultDir(positional);
  if (!existsSync(join(dir, ".peers", "vault.json"))) {
    console.error(`${dir} is not a Peers vault yet; start it first`);
    return 1;
  }
  const role = parseRoleFlag(flags);
  if (!role) return 2;
  if (flags.has("user") && !str(flags.get("user"))) {
    console.error("usage: peers pair [dir] [--user <name-or-id>] [--create] [--role member|owner] [--state-dir dir]");
    return 2;
  }
  const id = ensureVaultId(dir);
  const stateDir = stateDirFor(id, str(flags.get("state-dir")));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const now = new Date();
  const nowIso = now.toISOString();
  const db = openDb(join(stateDir, "vault.db"));
  try {
    ensureUsersMigrated(db, ownerNameFor(stateDir), nowIso);
    const userArg = str(flags.get("user"));
    let target: VaultUser | undefined;
    try {
      target = userArg ? findUserByNameOrId(db, userArg) : getUser(db, primaryOwnerId(db));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
    if (userArg && !target) {
      if (flags.get("create")) {
        target = createUserRow(db, { name: userArg, role, nowIso });
        seedUserBaselineSql(db, dir, join(stateDir, "seen"), target.id, nowIso);
        seedUserReadsSql(db, target.id, nowIso);
        console.log(`Created user ${target.name} (${target.role}, ${target.id})`);
      } else {
        console.error(`no user "${userArg}"; pass --create to add them`);
        return 1;
      }
    }
    if (!target) {
      console.error("no user found in vault");
      return 1;
    }
    if (target.disabled_at) {
      console.error(`user "${target.name}" is disabled; re-enable them first`);
      return 1;
    }
    const code = mintPairingCode(db, now, target.id);
    console.log(`Pairing code: ${code}`);
    console.log(`User:         ${target.name} (${target.role}, ${target.id})`);
    console.log("Valid once, for 10 minutes. Open the vault's address on the device and type it in.");
    return 0;
  } finally {
    db.close();
  }
}

/** List or manage users of a vault (ADR 0014). */
export function users(argv: string[]): number {
  const { positional, flags } = parse(argv);
  const dir = vaultDir(positional);
  if (!existsSync(join(dir, ".peers", "vault.json"))) {
    console.error(`${dir} is not a Peers vault yet; start it first`);
    return 1;
  }
  const role = parseRoleFlag(flags);
  if (!role) return 2;
  const addName = str(flags.get("add"));
  const disableArg = str(flags.get("disable"));
  const enableArg = str(flags.get("enable"));
  if ((flags.has("add") && !addName) || (flags.has("disable") && !disableArg) || (flags.has("enable") && !enableArg)) {
    console.error("usage: peers users [dir] [--add <name>] [--role member|owner] [--disable <name-or-id>] [--enable <name-or-id>] [--state-dir dir]");
    return 2;
  }
  const id = ensureVaultId(dir);
  const stateDir = stateDirFor(id, str(flags.get("state-dir")));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const nowIso = new Date().toISOString();
  const db = openDb(join(stateDir, "vault.db"));
  try {
    ensureUsersMigrated(db, ownerNameFor(stateDir), nowIso);
    if (addName) {
      const user = createUserRow(db, { name: addName, role, nowIso });
      seedUserBaselineSql(db, dir, join(stateDir, "seen"), user.id, nowIso);
      seedUserReadsSql(db, user.id, nowIso);
      console.log(`Added user ${user.name} (${user.role}, ${user.id})`);
      return 0;
    }
    if (disableArg) {
      let user: VaultUser | undefined;
      try {
        user = findUserByNameOrId(db, disableArg);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
      if (!user) {
        console.error(`no user "${disableArg}"`);
        return 1;
      }
      try {
        updateUserRow(db, user.id, { disabled_at: user.disabled_at ?? nowIso });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
      console.log(`Disabled user ${user.name} (${user.id})`);
      return 0;
    }
    if (enableArg) {
      let user: VaultUser | undefined;
      try {
        user = findUserByNameOrId(db, enableArg);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
      if (!user) {
        console.error(`no user "${enableArg}"`);
        return 1;
      }
      updateUserRow(db, user.id, { disabled_at: null });
      console.log(`Enabled user ${user.name} (${user.id})`);
      return 0;
    }
    for (const u of listUsers(db)) {
      console.log(`${u.id}\t${u.role}\t${u.disabled_at ? "disabled" : "active"}\t${u.name}`);
    }
    return 0;
  } finally {
    db.close();
  }
}

/** Run the vault server in this process. */
export async function serve(argv: string[]): Promise<number> {
  const { positional, flags } = parse(argv);
  const dir = vaultDir(positional);
  const stateOverride = str(flags.get("state-dir"));
  const newVault = !!flags.get("new-vault");
  const exchange = flags.has("assistant-exchange");
  const exchangeSocket = str(flags.get("exchange-socket"));
  if ((!exchange && flags.has("exchange-socket")) || (exchange && (!exchangeSocket || flags.get("assistant-exchange") !== true || positional.length !== 1
    || flags.get("scripted") !== true || !stateOverride || flags.has("demo") || newVault
    || (flags.has("host") && flags.get("host") !== "127.0.0.1")
    || ["t3-bin","t3-port","t3-origin","agent-homes"].some(k=>flags.has(k))))) {
    console.error("For an isolated exchange use serve <empty-folder> --assistant-exchange --scripted --state-dir <private-folder> --exchange-socket <path> on loopback.");
    return 2;
  }

  try {
    checkVaultRootBeforeOpen(dir, {
      ...(stateOverride ? { stateDir: stateOverride } : {}),
      ...(newVault ? { newVault: true } : {}),
      requireReadable: true,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const t3PortRaw = str(flags.get("t3-port"));
  let t3Port: number | undefined;
  if (t3PortRaw !== undefined) {
    t3Port = Number(t3PortRaw);
    if (!Number.isInteger(t3Port) || t3Port < 1 || t3Port > 65535) {
      console.error(`invalid --t3-port "${t3PortRaw}" (use a port number 1–65535)`);
      return 2;
    }
  }
  const t3OriginRaw = str(flags.get("t3-origin"));
  let t3Origin: string | undefined;
  if (t3OriginRaw !== undefined) {
    try {
      t3Origin = validateT3Origin(t3OriginRaw);
    } catch (err) {
      console.error(`invalid --t3-origin: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }

  const t3Bin = str(flags.get("t3-bin")) ?? resolveT3Bin();
  const scripted = !!flags.get("scripted") || process.env.PEERS_ENGINE === "demo";
  if (!scripted && !t3Bin) {
    console.error("T3 is not installed here, so agents cannot run. Use `peers up` (the container has it), pass --t3-bin, or try --scripted for the demo.");
    return 1;
  }

  try {
    mkdirSync(dir, { recursive: true });
    const visible = readdirSync(dir).filter((n) => !n.startsWith("."));
    if (flags.get("demo") && visible.length === 0) {
      cpSync(join(PACKAGE_ROOT, "examples", "vault"), dir, { recursive: true });
      console.log(`Copied the demo vault into ${dir}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST" || code === "ENOTDIR") {
      console.error(`Vault path is not a folder: ${dir}. Pass a folder path to start Peers.`);
    } else {
      console.error(`Vault folder cannot be read: ${dir}${code ? ` (${code})` : ""}. Check its permissions before starting Peers.`);
    }
    return 1;
  }

  const homesBase = str(flags.get("agent-homes"));
  const homes = homesBase ? { claude: join(homesBase, "claude"), codex: join(homesBase, "codex") } : defaultAgentHomes();
  if (!scripted) console.log("Starting the agents' T3…");
  let app: VaultApp;
  try {
    app = await VaultApp.open({
      root: dir,
      ...(stateOverride ? { stateDir: stateOverride } : {}),
      ...(newVault ? { newVault: true } : {}),
      engine: scripted ? "demo" : "t3",
      assistantExchange: exchange,
      homes,
      ...(t3Bin ? { t3Bin } : {}),
      ...(t3Port !== undefined ? { t3Port, t3Host: "0.0.0.0" } : {}),
      ...(flags.get("no-watch") ? { watcher: false as const } : {}),
      log: (l) => console.error(l),
    });
    for (const w of await app.applyDemoStates(process.env.PEERS_DEMO_STATES)) console.error(w);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(err instanceof VaultPathError ? msg : `Could not start the agents: ${msg}`);
    return 1;
  }
  const origin = str(flags.get("origin"));
  if (origin || t3Origin) {
    app.updateSettings({
      ...(origin ? { origin } : {}),
      ...(t3Origin ? { t3_origin: t3Origin } : {}),
    });
  }
  if (exchange && app.assistants.bridge && !app.assistants.store.checkTrust()) {
    console.error("Use different HTTPS hostnames for private Peers and the public connector.");
    await app.stop();
    return 2;
  }
  const effectiveT3Origin = t3Origin ?? app.settings.t3_origin;
  const effectiveOrigin = origin ?? app.settings.origin;
  const t3HostWarning = effectiveT3Origin ? t3SameHostnameWarning(effectiveT3Origin, effectiveOrigin) : undefined;
  if (t3HostWarning) console.warn(t3HostWarning);
  // Inside the container the server listens on the container's own interface; the host
  // publishes it on its loopback only (ADR 0004).
  const host = exchange ? "127.0.0.1" : str(flags.get("host"));
  const server = new VaultServer(app, {
    port: Number(str(flags.get("port")) ?? process.env.PEERS_PORT ?? 4777),
    ...(origin ? { origin } : {}), ...(host ? { host } : {}),
  });
  let port: number;
  try {
    port = await server.listen();
  } catch (err) {
    await app.stop();
    throw err;
  }
  let exchangeListener;
  if (exchangeSocket && app.assistants.bridge) {
    try {
      exchangeListener = await listenExchange(app.assistants.bridge, exchangeSocket);
    } catch {
      console.error("The exchange socket is unavailable. Check the path and directory permissions.");
      await server.close();
      await app.stop();
      return 1;
    }
  }
  app.start();
  // Never mint an unattended credential on an exchange or a paired vault.
  // A revoked device is still evidence that onboarding already happened.
  const code = exchange || app.db.prepare("SELECT 1 FROM vault_devices LIMIT 1").get()
    ? undefined : server.createPairingCode();
  const model = app.settings.default_model;
  console.log(`\nPeers · ${dir}`);
  console.log(`State:  ${app.stateDir}`);
  console.log(`Agents: ${app.registry.list().length} (${app.demoMode() ? "DEMO MODE: scripted agents" : `embedded T3 · ${model.provider}${model.model ? ` · ${model.model}` : ""}`})`);
  if (!app.demoMode()) {
    for (const a of await app.signins.status()) {
      console.log(`        ${a.provider}: ${a.signed_in ? "signed in" : "not signed in (sign in from Settings)"}`);
    }
    console.log(`        sign-ins: ${homes.claude}, ${homes.codex} and ${antigravityProfileDir(join(app.stateDir, "t3"))}`);
  }
  if (exchange) {
    console.log("Private exchange on loopback. Pair separately at a trusted terminal. Outside access is "
      + (app.assistants.bridge ? "configured." : "off."));
  } else {
    console.log(`\nOpen:   http://127.0.0.1:${port}/${code ? "?pair=" + code : ""}`);
    if (code) console.log("        (one-time link, valid 10 minutes)");
    console.log("        Run `peers pair <folder> --local` with the same state directory for a new code.");
    if (origin) console.log(`Phone:  ${origin}  (pair with \`peers pair ${JSON.stringify(dir)}\`)`);
    else console.log("Phone:  `tailscale serve --bg " + port + "`, then restart with --origin https://<mac>.<tailnet>.ts.net");
    if (t3Origin) console.log(`T3:     ${t3Origin}`);
  }

  await new Promise<void>((done) => {
    const stop = (): void => { done(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  console.log("\nStopping…");
  if (exchangeListener) {
    const listener = exchangeListener;
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
  await server.close();
  await app.stop();
  return 0;
}
