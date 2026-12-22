/**
 * Signing the bots' own Claude Code, Codex and Antigravity in from the app (ADR 0003, ADR 0004, ADR 0015).
 *
 * The logins run where the bots run (inside the container, or in-process in development), in the bots'
 * config folders or T3-isolated provider profiles. Claude prints a link and waits for the code the owner
 * pastes back; Codex prints a link and a device code and waits until the owner enters it; Antigravity
 * signs in via T3's `provider.auth.*` RPCs (and `provider.install.*` if the CLI is missing on dev hosts).
 * Peers relays links and codes to Settings and never stores or logs them.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { ALL_PROVIDERS, type Provider } from "./engine.ts";
import type { T3ProviderAuthState, T3ProviderInstallState } from "./t3/client.ts";
import { cleanEnv, type AgentHomes } from "./t3/runtime.ts";

export type SignInState = {
  provider: Provider;
  signed_in: boolean;
  /** A login in progress, or how the last one ended. */
  login?: { status: "starting" | "waiting" | "done" | "failed"; url?: string; code?: string; needs_code?: boolean; message?: string };
};

export type AntigravityAuthBridge = {
  status(): Promise<{ installed: boolean; signedIn: boolean; message?: string }>;
  startAuth(): Promise<T3ProviderAuthState>;
  respondAuth(flowId: string, interactionId: string, code: string): Promise<T3ProviderAuthState>;
  completeAuth(flowId: string, callbackUrl: string): Promise<T3ProviderAuthState>;
  cancelAuth(flowId: string): Promise<T3ProviderAuthState>;
  subscribeAuth(onState: (state: T3ProviderAuthState) => void): () => void;
  startInstall(): Promise<T3ProviderInstallState>;
  cancelInstall(operationId: string): Promise<T3ProviderInstallState>;
  subscribeInstall(onState: (state: T3ProviderInstallState) => void): () => void;
};

type Login = { child: ChildProcess; state: NonNullable<SignInState["login"]>; output: string };

type AgyFlow = {
  kind: "install" | "auth";
  state: NonNullable<SignInState["login"]>;
  flowId?: string;
  interactionId?: string;
  interactionType?: string;
  operationId?: string;
  unsubscribe?: () => void;
  cancelled?: boolean;
  cancelInstallWait?: (result: { ok: false; state: NonNullable<SignInState["login"]> }) => void;
};

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function parseLoginOutput(provider: Provider, text: string): { url?: string; code?: string } {
  const clean = text.replace(ANSI, "");
  const urls = clean.match(/https:\/\/[^\s"'<>]+/g) ?? [];
  // Claude's sign-in link is the long OAuth URL; Codex prints its device page.
  const url = provider === "claude"
    ? urls.find((u) => /oauth|authorize|claude\.(ai|com)/.test(u)) ?? urls[0]
    : urls.find((u) => /device|auth\.openai|chatgpt/.test(u)) ?? urls[0];
  const code = provider === "codex" ? /\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/.exec(clean)?.[1] : undefined;
  return { ...(url ? { url: url.replace(/[).,]+$/, "") } : {}), ...(code ? { code } : {}) };
}

export class SignIns {
  private readonly homes: AgentHomes;
  private readonly logins = new Map<Provider, Login>();
  private readonly last = new Map<Provider, SignInState["login"]>();
  private readonly changed: () => void;
  private readonly antigravity?: AntigravityAuthBridge;
  private readonly onSignedIn?: (provider: Provider) => void;
  private agyFlow?: AgyFlow;
  private readonly cache = new Map<Provider, { at: number; value: boolean }>();

  constructor(
    homes: AgentHomes,
    onChange: () => void = () => {},
    opts: { antigravity?: AntigravityAuthBridge; onSignedIn?: (provider: Provider) => void } = {},
  ) {
    this.homes = homes;
    this.changed = onChange;
    if (opts.antigravity) this.antigravity = opts.antigravity;
    if (opts.onSignedIn) this.onSignedIn = opts.onSignedIn;
  }

  private env(provider: "claude" | "codex"): NodeJS.ProcessEnv {
    const home = this.homes[provider];
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return cleanEnv(process.env, provider === "claude"
      ? { CLAUDE_CONFIG_DIR: home, BROWSER: "/usr/bin/true" }
      : { CODEX_HOME: home, BROWSER: "/usr/bin/true" });
  }

  async signedIn(provider: Provider): Promise<boolean> {
    if (provider === "antigravity") {
      const hit = this.cache.get("antigravity");
      if (hit && Date.now() - hit.at < 15_000 && !this.agyFlow) return hit.value;
      if (!this.antigravity) return false;
      try {
        const value = (await this.antigravity.status()).signedIn;
        this.cache.set("antigravity", { at: Date.now(), value });
        return value;
      } catch {
        return false;
      }
    }
    const hit = this.cache.get(provider);
    if (hit && Date.now() - hit.at < 15_000 && !this.logins.has(provider)) return hit.value;
    const value = this.check(provider);
    this.cache.set(provider, { at: Date.now(), value });
    return value;
  }

  private check(provider: "claude" | "codex"): boolean {
    try {
      if (provider === "claude") {
        const r = spawnSync("claude", ["auth", "status"], { env: this.env("claude"), encoding: "utf8", timeout: 20_000 });
        return (JSON.parse(r.stdout || "{}") as { loggedIn?: boolean }).loggedIn === true;
      }
      const r = spawnSync("codex", ["login", "status"], { env: this.env("codex"), encoding: "utf8", timeout: 20_000 });
      return r.status === 0 && /logged in/i.test(`${r.stdout}${r.stderr}`) && !/not logged in/i.test(`${r.stdout}${r.stderr}`);
    } catch {
      return false;
    }
  }

  async status(): Promise<SignInState[]> {
    return Promise.all(
      ALL_PROVIDERS.map(async (p) => {
        const login = p === "antigravity"
          ? (this.agyFlow?.state ?? this.last.get("antigravity"))
          : (this.logins.get(p)?.state ?? this.last.get(p));
        return { provider: p, signed_in: await this.signedIn(p), ...(login ? { login } : {}) };
      }),
    );
  }

  /** Start a login. Resolves once the link (and Codex's code) is known, or after timeout. */
  async start(provider: Provider): Promise<SignInState["login"]> {
    if (provider === "antigravity") return this.startAntigravity();
    this.logins.get(provider)?.child.kill("SIGTERM");
    const args = provider === "claude" ? ["auth", "login", "--claudeai"] : ["login", "--device-auth"];
    const child = spawn(provider === "claude" ? "claude" : "codex", args, { env: this.env(provider), stdio: ["pipe", "pipe", "pipe"] });
    const login: Login = { child, state: { status: "starting", needs_code: provider === "claude" }, output: "" };
    this.logins.set(provider, login);
    const onData = (d: Buffer): void => {
      login.output = (login.output + d.toString()).slice(-8000);
      const found = parseLoginOutput(provider, login.output);
      if (found.url && login.state.status === "starting" && (provider === "claude" || found.code)) {
        login.state = { ...login.state, status: "waiting", ...found };
        this.changed();
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => {
      login.state = { status: "failed", message: `could not run ${provider === "claude" ? "claude" : "codex"}: ${err.message}` };
    });
    child.on("exit", (code) => {
      if (this.logins.get(provider) !== login) return;
      this.logins.delete(provider);
      const tail = login.output.replace(ANSI, "").trim().split("\n").filter(Boolean).pop() ?? "";
      const state: SignInState["login"] = code === 0
        ? { status: "done" }
        : { status: "failed", message: /https?:\/\//.test(tail) ? "the sign-in did not finish" : tail.slice(0, 200) || "the sign-in did not finish" };
      this.last.set(provider, state);
      this.cache.delete(provider);
      if (code === 0) this.onSignedIn?.(provider);
      this.changed();
    });
    const deadline = Date.now() + 20_000;
    while (login.state.status === "starting" && Date.now() < deadline && this.logins.get(provider) === login) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return this.logins.get(provider)?.state ?? this.last.get(provider);
  }

  private async startAntigravity(): Promise<SignInState["login"]> {
    this.cancelAntigravity();
    this.last.delete("antigravity");
    const bridge = this.antigravity;
    if (!bridge) {
      const state: NonNullable<SignInState["login"]> = {
        status: "failed",
        message: "Antigravity requires the embedded T3 engine",
      };
      this.last.set("antigravity", state);
      this.changed();
      return state;
    }

    let st: { installed: boolean; signedIn: boolean; message?: string };
    try {
      st = await bridge.status();
    } catch (err) {
      console.error("antigravity status failed:", err);
      const state: NonNullable<SignInState["login"]> = {
        status: "failed",
        message: "Could not check Antigravity status",
      };
      this.last.set("antigravity", state);
      this.changed();
      return state;
    }

    if (!st.installed) {
      const installed = await this.installAntigravity(bridge);
      if (!installed.ok) return installed.state;
    }

    const flow: AgyFlow = {
      kind: "auth",
      state: { status: "starting", needs_code: true, message: "Starting Google sign-in…" },
    };
    this.agyFlow = flow;
    const authRank: Record<T3ProviderAuthState["phase"], number> = {
      idle: 0, starting: 1, waiting: 2, verifying: 3, succeeded: 4, failed: 4, cancelled: 4,
    };
    let bestRank = 0;

    const applyAuthState = (s: T3ProviderAuthState): void => {
      if (this.agyFlow !== flow || flow.cancelled) return;
      if (s.flowId) flow.flowId = s.flowId;
      const rank = authRank[s.phase] ?? 0;
      // Ignore stale earlier states when stream events outpace the startAuth() reply.
      if (rank < bestRank) return;
      if (s.phase === "waiting" && flow.state.status === "waiting" && !flow.state.needs_code) return;
      bestRank = rank;
      switch (s.phase) {
        case "starting":
          flow.state = { status: "starting", needs_code: true, message: s.message ?? "Starting Google sign-in…" };
          this.changed();
          break;
        case "waiting": {
          flow.interactionId = s.interaction?.id ?? s.flowId ?? flow.interactionId;
          flow.interactionType = s.interaction?.type ?? flow.interactionType ?? "credentials";
          const nextUrl = s.authorizationUrl
            ?? (s.interaction?.type === "browser" ? (s.interaction as { url?: string }).url : undefined)
            ?? flow.state.url;
          flow.state = {
            status: "waiting",
            ...(nextUrl ? { url: nextUrl } : {}),
            needs_code: true,
            ...(s.message ? { message: s.message } : {}),
          };
          this.changed();
          break;
        }
        case "verifying":
          flow.state = {
            status: "waiting",
            needs_code: false,
            message: s.message ?? "Checking Antigravity access and models…",
          };
          this.changed();
          break;
        case "succeeded": {
          flow.unsubscribe?.();
          if (this.agyFlow === flow) this.agyFlow = undefined;
          const done: NonNullable<SignInState["login"]> = { status: "done", ...(s.message ? { message: s.message } : {}) };
          this.last.set("antigravity", done);
          this.cache.delete("antigravity");
          this.onSignedIn?.("antigravity");
          this.changed();
          break;
        }
        case "failed":
        case "cancelled": {
          flow.unsubscribe?.();
          if (this.agyFlow === flow) this.agyFlow = undefined;
          const ended: NonNullable<SignInState["login"]> = {
            status: "failed",
            message: s.message ?? (s.phase === "cancelled" ? "Google sign-in was cancelled" : "Google sign-in did not finish"),
          };
          this.last.set("antigravity", ended);
          this.cache.delete("antigravity");
          this.changed();
          break;
        }
      }
    };

    flow.unsubscribe = bridge.subscribeAuth(applyAuthState);
    try {
      const initial = await bridge.startAuth();
      applyAuthState(initial);
    } catch (err) {
      console.error("antigravity sign-in failed:", err);
      flow.unsubscribe?.();
      if (this.agyFlow === flow) this.agyFlow = undefined;
      const failed: NonNullable<SignInState["login"]> = {
        status: "failed",
        message: "Could not start Google sign-in",
      };
      this.last.set("antigravity", failed);
      this.changed();
      return failed;
    }

    const deadline = Date.now() + 30_000;
    while (this.agyFlow === flow && !flow.cancelled && flow.state.status === "starting" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return this.agyFlow?.state ?? this.last.get("antigravity");
  }

  private async installAntigravity(
    bridge: AntigravityAuthBridge,
  ): Promise<{ ok: true } | { ok: false; state: NonNullable<SignInState["login"]> }> {
    const flow: AgyFlow = {
      kind: "install",
      state: { status: "starting", message: "Installing Antigravity runtime…" },
    };
    this.agyFlow = flow;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: { ok: true } | { ok: false; state: NonNullable<SignInState["login"]> }): void => {
        if (settled) return;
        settled = true;
        flow.unsubscribe?.();
        if (this.agyFlow === flow) this.agyFlow = undefined;
        resolve(result);
      };
      flow.cancelInstallWait = finish;
      const installRank: Record<T3ProviderInstallState["phase"], number> = {
        idle: 0, downloading: 1, extracting: 2, verifying: 3, succeeded: 4, failed: 4, cancelled: 4,
      };
      let bestInstallRank = 0;

      const applyInstallState = (s: T3ProviderInstallState): void => {
        if (settled || this.agyFlow !== flow || flow.cancelled) return;
        if (s.operationId) flow.operationId = s.operationId;
        const rank = installRank[s.phase] ?? 0;
        if (rank < bestInstallRank) return;
        bestInstallRank = rank;
        if (s.phase === "downloading" || s.phase === "extracting" || s.phase === "verifying") {
          let message = s.message ?? "Installing Antigravity runtime…";
          if (s.phase === "downloading" && !s.message) {
            const pct = s.totalBytes && s.totalBytes > 0
              ? ` (${Math.min(100, Math.round((s.downloadedBytes / s.totalBytes) * 100))}%)`
              : "";
            message = `Downloading Antigravity runtime…${pct}`;
          } else if (s.phase === "extracting" && !s.message) {
            message = "Extracting Antigravity runtime…";
          } else if (s.phase === "verifying" && !s.message) {
            message = "Verifying Antigravity runtime…";
          }
          flow.state = { status: "starting", message };
          this.changed();
          return;
        }
        if (s.phase === "succeeded") {
          finish({ ok: true });
          return;
        }
        if (s.phase === "failed" || s.phase === "cancelled") {
          const failed: NonNullable<SignInState["login"]> = {
            status: "failed",
            message: s.message ?? (s.phase === "cancelled" ? "Antigravity installation was cancelled" : "Could not install Antigravity runtime"),
          };
          this.last.set("antigravity", failed);
          this.changed();
          finish({ ok: false, state: failed });
        }
      };

      flow.unsubscribe = bridge.subscribeInstall(applyInstallState);
      void bridge.startInstall().then(
        (init) => {
          applyInstallState(init);
        },
        (err) => {
          console.error("antigravity install failed:", err);
          const failed: NonNullable<SignInState["login"]> = {
            status: "failed",
            message: "Could not install Antigravity runtime",
          };
          this.last.set("antigravity", failed);
          this.changed();
          finish({ ok: false, state: failed });
        },
      );
    });
  }

  /** Claude and Antigravity: the code (or callback URL) from the sign-in page. */
  async submit(provider: Provider, code: string): Promise<boolean> {
    const clean = code.trim();
    if (provider === "antigravity") {
      const flow = this.agyFlow;
      if (!this.antigravity || !flow || flow.kind !== "auth" || !flow.flowId || !flow.state.needs_code) return false;
      if (!clean || clean.length > 16_384 || /\s/.test(clean)) return false;
      if (flow.interactionType === "browser") {
        await this.antigravity.completeAuth(flow.flowId, clean);
      } else {
        await this.antigravity.respondAuth(flow.flowId, flow.interactionId ?? flow.flowId, clean);
      }
      if (this.agyFlow === flow && flow.state.needs_code) {
        flow.state = { status: "waiting", needs_code: false, message: "Checking Antigravity access and models…" };
        this.changed();
      }
      return true;
    }
    const login = this.logins.get(provider);
    if (!login || !login.state.needs_code || !login.child.stdin?.writable) return false;
    if (!clean || clean.length > 500 || /\s/.test(clean)) return false;
    login.child.stdin.write(`${clean}\n`);
    login.state = { ...login.state, needs_code: false, message: "checking the code" };
    this.changed();
    return true;
  }

  private cancelAntigravity(): void {
    const flow = this.agyFlow;
    if (!flow) return;
    flow.cancelled = true;
    flow.unsubscribe?.();
    this.agyFlow = undefined;
    if (this.antigravity) {
      if (flow.kind === "auth" && flow.flowId) void this.antigravity.cancelAuth(flow.flowId).catch(() => {});
      if (flow.kind === "install" && flow.operationId) void this.antigravity.cancelInstall(flow.operationId).catch(() => {});
    }
    const cancelled: NonNullable<SignInState["login"]> = { status: "failed", message: "Google sign-in was cancelled" };
    this.last.set("antigravity", cancelled);
    flow.cancelInstallWait?.({ ok: false, state: cancelled });
    this.changed();
  }

  cancel(provider: Provider): void {
    if (provider === "antigravity") {
      this.cancelAntigravity();
      return;
    }
    this.logins.get(provider)?.child.kill("SIGTERM");
  }

  stop(): void {
    for (const l of this.logins.values()) l.child.kill("SIGTERM");
    if (this.agyFlow) {
      const flow = this.agyFlow;
      flow.cancelled = true;
      flow.unsubscribe?.();
      this.agyFlow = undefined;
      flow.cancelInstallWait?.({ ok: false, state: { status: "failed", message: "Stopped" } });
    }
  }
}
