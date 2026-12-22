/**
 * `peers up` and friends: run the whole backend in one Linux container (ADR 0004, ADR 0008).
 *
 *   peers up [dir] [--runtime apple|podman|docker] [--demo] [--scripted] [--origin URL] [--port 4777] [--t3-port N] [--t3-origin URL] [--build]
 *   peers down | status | logs | pair | build
 *   peers login claude|codex|antigravity
 *
 * Supports Apple's `container` tool (macOS 26+), Podman and Docker. The container runs the
 * vault server, the bots' T3, Claude Code, Codex and Antigravity, and sees only the vault folder (/vault)
 * and its state folder (/state). Its web port is published on the host's loopback only.
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { disabledRooms } from "./rooms.ts";
import { t3SameHostnameWarning, validateT3Origin } from "./state.ts";

const IN_BOX = ["node", "/app/bin/peers.js"];

export type ContainerRuntime = "apple" | "podman" | "docker";
const RUNTIMES = new Set<ContainerRuntime>(["apple", "podman", "docker"]);

export type BoxOptions = {
  root: string;
  bin?: string;
  runtime?: ContainerRuntime;
  name?: string;
  stateDir?: string;
};

function which(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const p = join(dir, name);
    try { if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return undefined;
}

/** First setup prints a link. Subsequent starts only report the local address. */
export function startupAddress(log: string, port: number): string | undefined {
  const lines = log.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^Open:[ \t]+(http:\/\/127\.0\.0\.1:(\d+)\/(?:\?pair=[A-Z0-9]{6})?)$/.exec(lines[i]);
    if (match?.[2] === String(port)) return match[1];
  }
  return undefined;
}

/** Infer the container runtime from an executable path or name. */
export function inferRuntime(bin: string): ContainerRuntime {
  const base = bin.split(/[/\\]/).pop()?.toLowerCase().replace(/\.exe$/, "") ?? "";
  if (base.startsWith("podman")) return "podman";
  if (base.startsWith("docker")) return "docker";
  return "apple";
}

/** First installed runtime on PATH: container → podman → docker on macOS; podman → docker on Linux. */
export function defaultRuntime(opts?: { platform?: string; has?: (bin: string) => boolean }): { runtime: ContainerRuntime; bin: string } {
  const plat = opts?.platform ?? platform();
  const has = opts?.has ?? ((b: string) => !!which(b));
  const order: [ContainerRuntime, string][] = plat === "darwin"
    ? [["apple", "container"], ["podman", "podman"], ["docker", "docker"]]
    : [["podman", "podman"], ["docker", "docker"]];
  for (const [runtime, bin] of order) if (has(bin)) return { runtime, bin };
  return plat === "darwin" ? { runtime: "apple", bin: "container" } : { runtime: "podman", bin: "podman" };
}

/** Parse container status from `container inspect`, `podman inspect` or `docker inspect` output. */
export function parseContainerStatus(raw: string): string | undefined {
  try {
    // Apple `container`: [{ status: { state: "running", … } }]; Docker/Podman: [{ State: { Status: "running", Running: true } }].
    const parsed = JSON.parse(raw) as Record<string, any>[] | Record<string, any>;
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!first) return undefined;
    if (first.State && typeof first.State === "object") {
      if (typeof first.State.Status === "string") return first.State.Status;
      return first.State.Running === true ? "running" : "stopped";
    }
    const state = typeof first.status === "string" ? first.status : first.status?.state;
    return typeof state === "string" ? state : "stopped";
  } catch {
    return /running/.test(raw) ? "running" : "stopped";
  }
}

export function boxStateDir(): string {
  return process.env.PEERS_BOX_STATE ?? (platform() === "darwin"
    ? join(homedir(), "Library", "Application Support", "Peers", "box")
    : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "peers", "box"));
}

/** The arguments for `<runtime> run`. Pure, so tests can check what the box may reach (#10). */
export function runArgs(a: {
  name: string; image: string; vault: string; state: string; port: number; memory?: string; cpus?: number;
  origin?: string; t3Port?: number; t3Origin?: string; scripted?: boolean; runtime?: ContainerRuntime; platform?: string;
  hostUser?: { uid: number; gid: number } | null;
  roomsDisable?: string; roomsDefault?: string;
}): string[] {
  const runtime = a.runtime ?? "apple";
  const plat = a.platform ?? platform();
  const hostUser = a.hostUser !== undefined
    ? a.hostUser
    : plat === "linux" && typeof process.getuid === "function" && typeof process.getgid === "function"
      ? { uid: process.getuid(), gid: process.getgid() }
      : null;
  const args = ["run", "--detach", "--name", a.name];
  const disabled = [...disabledRooms(a.roomsDisable)];
  if (disabled.length) args.push("--env", "PEERS_ROOMS_DISABLE=" + disabled.join(","));
  if (a.roomsDefault === "1" || a.roomsDefault === "0") args.push("--env", "PEERS_ROOMS_DEFAULT=" + a.roomsDefault);
  if (runtime === "podman" || runtime === "docker") {
    args.push("--security-opt", "no-new-privileges:true");
    if (plat === "linux" && hostUser && hostUser.uid > 0) {
      if (runtime === "podman") args.push("--userns=keep-id:uid=1000,gid=1000");
      else args.push("--user", `${hostUser.uid}:${hostUser.gid}`, "--env", "HOME=/state/home");
    }
  }
  args.push(
    // The web port is reachable from this computer only; Tailscale Serve can forward to it. The
    // same number inside and out, because the server checks the Host header's port.
    "--publish", `127.0.0.1:${a.port}:${a.port}`,
    ...(a.t3Port !== undefined ? ["--publish", `127.0.0.1:${a.t3Port}:${a.t3Port}`] : []),
    // The only parts of the host the box can see.
    "--volume", `${a.vault}:/vault`,
    "--volume", `${a.state}:/state`,
    "--memory", a.memory ?? "4G",
    "--cpus", String(a.cpus ?? 4),
    a.image,
    "serve", "/vault", "--host", "0.0.0.0", "--port", String(a.port),
    ...(a.origin ? ["--origin", a.origin] : []),
    ...(a.t3Port !== undefined ? ["--t3-port", String(a.t3Port)] : []),
    ...(a.t3Origin ? ["--t3-origin", a.t3Origin] : []),
    ...(a.scripted ? ["--scripted"] : []),
  );
  return args;
}

export class Box {
  readonly root: string;
  readonly bin: string;
  readonly runtime: ContainerRuntime;
  readonly name: string;
  readonly stateDir: string;
  readonly image: string;

  constructor(opts: BoxOptions) {
    this.root = opts.root;
    const envRuntime = process.env.PEERS_CONTAINER_RUNTIME;
    const explicitRuntime = opts.runtime ?? (envRuntime || undefined);
    if (explicitRuntime !== undefined && !RUNTIMES.has(explicitRuntime as ContainerRuntime)) {
      throw new Error(`unknown container runtime "${explicitRuntime}" (use apple, podman or docker)`);
    }
    const explicitBin = opts.bin ?? (process.env.PEERS_CONTAINER_BIN || undefined);
    if (explicitRuntime) {
      this.runtime = explicitRuntime as ContainerRuntime;
      this.bin = explicitBin ?? (this.runtime === "apple" ? "container" : this.runtime);
    } else if (explicitBin) {
      this.bin = explicitBin;
      this.runtime = inferRuntime(explicitBin);
    } else {
      const d = defaultRuntime();
      this.runtime = d.runtime;
      this.bin = d.bin;
    }
    this.name = opts.name ?? "peers-vault";
    this.stateDir = opts.stateDir ?? boxStateDir();
    const version = (JSON.parse(readFileSync(join(this.root, "package.json"), "utf8")) as { version: string }).version;
    this.image = `peers-vault:${version}`;
  }

  run(args: string[], opts: SpawnSyncOptions = {}): { status: number; out: string } {
    const r = spawnSync(this.bin, args, { encoding: "utf8", ...opts });
    if (r.error) {
      const hint = this.runtime === "apple"
        ? "Install Apple's container tool (github.com/apple/container) or use --runtime podman|docker."
        : `Install ${this.runtime} or pass --runtime apple|podman|docker.`;
      throw new Error(`could not run ${this.bin}: ${r.error.message}. ${hint}`);
    }
    return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  ensureSystem(): void {
    if (this.runtime === "apple") {
      if (this.run(["system", "status"]).status === 0) return;
      console.log("Starting Apple's container services…");
      if (this.run(["system", "start"], { stdio: "inherit" }).status !== 0) throw new Error("container services did not start");
      return;
    }
    const r = this.run(["info"]);
    if (r.status === 0) return;
    if (this.runtime === "podman") {
      const hint = platform() === "darwin" ? "Run `podman machine start` first." : "Check that Podman is working (`podman info`).";
      throw new Error(`Podman is not ready. ${hint}\n${r.out.trim()}`.trim());
    }
    throw new Error(`Docker is not running. Start Docker and try again.\n${r.out.trim()}`.trim());
  }

  hasImage(): boolean {
    return this.run(["image", "inspect", this.image]).status === 0;
  }

  build(): void {
    const file = join(this.root, "container", "Containerfile");
    if (!existsSync(file)) throw new Error("the Containerfile is missing from this installation");
    // The image takes the compiled app. In a checkout, compile it first.
    if (existsSync(join(this.root, "src")) && existsSync(join(this.root, "tsconfig.build.json"))) {
      const b = spawnSync("npm", ["run", "build"], { cwd: this.root, stdio: "inherit" });
      if (b.status !== 0) throw new Error("the app did not compile");
    }
    if (!existsSync(join(this.root, "dist", "cli", "main.js"))) throw new Error("dist/ is missing; run npm run build");
    console.log(`Building ${this.image} (T3, Claude Code, Codex, Antigravity and the vault server)…`);
    const r = this.run(["build", "--tag", this.image, "--file", file, this.root], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("the image did not build");
  }

  private removeCmd(): string {
    return this.runtime === "apple" ? "delete" : "rm";
  }

  /** "running", "stopped", or undefined when there is no such container. */
  containerStatus(): string | undefined {
    const r = this.run(["inspect", this.name]);
    if (r.status !== 0) return undefined;
    return parseContainerStatus(r.out);
  }

  logs(): string {
    return this.run(["logs", this.name]).out;
  }

  async up(a: {
    vault: string; port: number; origin?: string; t3Port?: number; t3Origin?: string;
    scripted?: boolean; demo?: boolean; rebuild?: boolean; memory?: string; cpus?: number;
  }): Promise<number> {
    this.ensureSystem();
    if (a.rebuild || !this.hasImage()) this.build();
    const current = this.containerStatus();
    if (current === "running") {
      console.log(`${this.name} is already running. \`peers down\` stops it.`);
      return 0;
    }
    if (current) this.run([this.removeCmd(), this.name]);
    mkdirSync(a.vault, { recursive: true });
    if (a.demo && readdirSync(a.vault).filter((n) => !n.startsWith(".")).length === 0) {
      cpSync(join(this.root, "examples", "vault"), a.vault, { recursive: true });
      console.log(`Copied the demo vault into ${a.vault}`);
    }
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    if (this.runtime === "docker" && platform() === "linux" && (process.getuid?.() ?? 0) > 0) {
      mkdirSync(join(this.stateDir, "home"), { recursive: true, mode: 0o700 });
    }
    const r = this.run(runArgs({
      name: this.name, image: this.image, vault: a.vault, state: this.stateDir, port: a.port, runtime: this.runtime,
      ...(process.env.PEERS_ROOMS_DISABLE ? { roomsDisable: process.env.PEERS_ROOMS_DISABLE } : {}),
      ...(process.env.PEERS_ROOMS_DEFAULT ? { roomsDefault: process.env.PEERS_ROOMS_DEFAULT } : {}),
      ...(a.memory ? { memory: a.memory } : {}), ...(a.cpus ? { cpus: a.cpus } : {}),
      ...(a.origin ? { origin: a.origin } : {}),
      ...(a.t3Port !== undefined ? { t3Port: a.t3Port } : {}),
      ...(a.t3Origin ? { t3Origin: a.t3Origin } : {}),
      ...(a.scripted ? { scripted: true } : {}),
    }));
    if (r.status !== 0) {
      console.error(r.out.trim());
      return 1;
    }
    console.log(`Started ${this.name}: vault ${a.vault}, state ${this.stateDir}`);
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const log = this.logs();
      const link = startupAddress(log, a.port);
      if (link) {
        console.log(log.split("\n").filter((l) => /^(Agents:|\s{8}[a-z])/.test(l)).join("\n"));
        console.log(`\nOpen:   ${link}`);
        if (link.includes("?pair=")) console.log("        (one-time link, valid 10 minutes)");
        console.log("        Use `peers pair` for a new device.");
        return 0;
      }
      if (this.containerStatus() !== "running") {
        console.error(`${this.name} stopped while starting:\n${log.slice(-1500)}`);
        return 1;
      }
      await new Promise((ok) => setTimeout(ok, 1000));
    }
    console.error(`${this.name} did not report ready in 3 minutes; \`peers logs\` shows why.`);
    return 1;
  }

  down(): number {
    if (!this.containerStatus()) { console.log(`${this.name} is not running.`); return 0; }
    this.run(["stop", this.name], { stdio: "inherit" });
    this.run([this.removeCmd(), this.name]);
    console.log(`Stopped ${this.name}. The vault and its state stay on this computer.`);
    return 0;
  }

  exec(args: string[], interactive = false): number {
    if (this.containerStatus() !== "running") { console.error(`${this.name} is not running; \`peers up\` starts it.`); return 1; }
    return this.run(["exec", ...(interactive ? ["--interactive", "--tty"] : []), this.name, ...IN_BOX, ...args], { stdio: "inherit" }).status;
  }
}

/** Build container exec arguments for `pair` and `users`, forwarding multi-user flags. */
export function boxExecArgs(sub: "pair" | "users", flags: Map<string, string | true>): string[] {
  const s = (k: string): string | undefined => (typeof flags.get(k) === "string" ? flags.get(k) as string : undefined);
  if (sub === "pair") {
    return [
      "pair", "/vault",
      ...(s("user") ? ["--user", s("user")!] : []),
      ...(flags.has("create") ? ["--create"] : []),
      ...(s("role") ? ["--role", s("role")!] : []),
    ];
  }
  return [
    "users", "/vault",
    ...(s("add") ? ["--add", s("add")!] : []),
    ...(s("role") ? ["--role", s("role")!] : []),
    ...(s("disable") ? ["--disable", s("disable")!] : []),
    ...(s("enable") ? ["--enable", s("enable")!] : []),
  ];
}

export async function runBoxCli(argv: string[], root: string): Promise<number> {
  const [sub, ...rest] = argv;
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) { flags.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
    const next = rest[i + 1];
    if (["--demo", "--scripted", "--build", "--create"].includes(a) || next === undefined || next.startsWith("--")) flags.set(a.slice(2), true);
    else { flags.set(a.slice(2), next); i++; }
  }
  const str = (k: string): string | undefined => (typeof flags.get(k) === "string" ? flags.get(k) as string : undefined);
  const runtimeArg = str("runtime");
  if (runtimeArg !== undefined && !RUNTIMES.has(runtimeArg as ContainerRuntime)) {
    console.error(`unknown runtime "${runtimeArg}" (use apple, podman or docker)`);
    return 2;
  }
  try {
    const box = new Box({
      root,
      ...(str("name") ? { name: str("name")! } : {}),
      ...(runtimeArg ? { runtime: runtimeArg as ContainerRuntime } : {}),
    });
    switch (sub) {
      case "up": {
        const port = Number(str("port") ?? 4777);
        const t3PortRaw = str("t3-port");
        let t3Port: number | undefined;
        if (t3PortRaw !== undefined) {
          t3Port = Number(t3PortRaw);
          if (!Number.isInteger(t3Port) || t3Port < 1 || t3Port > 65535) {
            console.error(`invalid --t3-port "${t3PortRaw}" (use a port number 1–65535)`);
            return 2;
          }
          if (t3Port === port) {
            console.error("--t3-port must differ from --port");
            return 2;
          }
        }
        const t3OriginRaw = str("t3-origin");
        let t3Origin: string | undefined;
        if (t3OriginRaw !== undefined) {
          try {
            t3Origin = validateT3Origin(t3OriginRaw);
          } catch (err) {
            console.error(`invalid --t3-origin: ${err instanceof Error ? err.message : String(err)}`);
            return 2;
          }
          const warn = t3SameHostnameWarning(t3Origin, str("origin"));
          if (warn) console.warn(warn);
        }
        return await box.up({
          vault: resolve(positional[0] ?? process.env.PEERS_VAULT ?? join(homedir(), "Peers Vault")),
          port,
          ...(str("origin") ? { origin: str("origin")! } : {}),
          ...(t3Port !== undefined ? { t3Port } : {}),
          ...(t3Origin ? { t3Origin } : {}),
          ...(str("memory") ? { memory: str("memory")! } : {}),
          ...(str("cpus") ? { cpus: Number(str("cpus")) } : {}),
          scripted: flags.has("scripted"), demo: flags.has("demo"), rebuild: flags.has("build"),
        });
      }
      case "down": return box.down();
      case "build": box.ensureSystem(); box.build(); return 0;
      case "status": {
        const s = box.containerStatus();
        console.log(s ? `${box.name}: ${s} (${box.image}, ${box.runtime}, state in ${box.stateDir})` : `${box.name}: not created`);
        return 0;
      }
      case "logs": process.stdout.write(box.logs()); return 0;
      case "pair": return box.exec(boxExecArgs("pair", flags));
      case "users": return box.exec(boxExecArgs("users", flags));
      case "login": {
        const which = positional[0];
        if (which !== "claude" && which !== "codex" && which !== "antigravity") {
          console.error("usage: peers login claude|codex|antigravity");
          return 2;
        }
        return box.exec(["login", ...positional], true);
      }
      default:
        console.error("usage: peers up|down|status|logs|pair|users|build|login");
        return 2;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
