/**
 * Client for a T3 Code server (orchestration protocol 2), the bots' backend (ADR 0003).
 *
 * Reads go over HTTP (`/api/orchestration/shell`, `/threads/:id/bounded`); commands and live
 * subscriptions go over the WebSocket RPC at `/ws`, the same path the T3 app uses. The socket
 * reconnects on its own and re-opens its subscriptions; a request in flight when it drops
 * fails and the caller decides whether to retry.
 */

export type ModelSelection = { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] };

export type T3Project = {
  id: string;
  title: string;
  workspaceRoot: string;
  archivedAt?: string | null;
  deletedAt?: string | null;
};

export type T3ThreadSummary = {
  id: string;
  projectId: string;
  title: string;
  status?: string;
  activeRunId?: string | null;
  latestRunId?: string | null;
  latestRunCompletedAt?: string | null;
  lastError?: string | null;
  pendingRuntimeRequest?: { kind?: string } | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  deletedAt?: string | null;
  modelSelection?: ModelSelection;
};

export type T3Message = {
  id: string;
  role: string;
  text?: string | null;
  streaming?: boolean;
  createdAt: string;
  runId?: string | null;
};

export type T3TokenUsage = {
  usageStatus?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheCreationTokens?: number | null;
  reasoningTokens?: number | null;
  models?: string[] | null;
  [key: string]: unknown;
};

export type T3Run = {
  id: string;
  status?: string | null;
  ordinal?: number | null;
  providerInstanceId?: string | null;
  modelSelection?: ModelSelection | null;
  requestedAt?: string | null;
  startedAt?: string | null;
  workStartedAt?: string | null;
  completedAt?: string | null;
  error?: string | null;
  errorMessage?: string | null;
  failure?: { class?: string | null; message?: string | null; code?: string | null } | null;
  tokenUsage?: T3TokenUsage | null;
  turnTokenUsage?: T3TokenUsage | null;
  [key: string]: unknown;
};

export type T3ProviderTurn = {
  id?: string | null;
  runId?: string | null;
  orchestrationRunId?: string | null;
  providerInstanceId?: string | null;
  model?: string | null;
  status?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  tokenUsage?: T3TokenUsage | null;
  turnTokenUsage?: T3TokenUsage | null;
  [key: string]: unknown;
};

export type T3TurnItem = {
  id?: string | null;
  itemId?: string | null;
  runId?: string | null;
  orchestrationRunId?: string | null;
  turnId?: string | null;
  providerTurnId?: string | null;
  kind?: string | null;
  type?: string | null;
  status?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  fileName?: string | null;
  path?: string | null;
  filePath?: string | null;
  additions?: number | null;
  deletions?: number | null;
  changes?: Record<string, unknown>[] | null;
  toolName?: string | null;
  name?: string | null;
  command?: string | null;
  input?: unknown;
  output?: unknown;
  exitCode?: number | null;
  pattern?: string | null;
  query?: string | null;
  results?: unknown[] | null;
  question?: string | null;
  prompt?: string | null;
  title?: string | null;
  summary?: string | null;
  role?: string | null;
  description?: string | null;
  message?: string | null;
  code?: string | null;
  failure?: { class?: string | null; message?: string | null; code?: string | null } | null;
  [key: string]: unknown;
};

export type T3RuntimeRequest = {
  id?: string | null;
  requestId?: string | null;
  runId?: string | null;
  kind?: string | null;
  type?: string | null;
  status?: string | null;
  title?: string | null;
  prompt?: string | null;
  question?: string | null;
  toolName?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  resolvedAt?: string | null;
  completedAt?: string | null;
  [key: string]: unknown;
};

export type T3Projection = {
  thread?: {
    id: string;
    projectId?: string;
    title?: string;
    createdAt?: string;
    updatedAt?: string;
    modelSelection?: ModelSelection | null;
  };
  runs?: T3Run[];
  providerTurns?: T3ProviderTurn[];
  turnItems?: T3TurnItem[];
  runtimeRequests?: T3RuntimeRequest[];
  messages: T3Message[];
  [key: string]: unknown;
};

export type T3Shell = { projects: T3Project[]; threads: T3ThreadSummary[] };

export type ShellEvent =
  | { kind: "snapshot"; snapshot: { projects?: T3Project[]; threads?: T3ThreadSummary[] } }
  | { kind: "thread.updated"; thread: T3ThreadSummary }
  | { kind: string; [key: string]: unknown };

export type T3ThreadStreamEvent =
  | { kind: "synchronized" }
  | { kind: "snapshot"; snapshotSequence: number; projection: T3Projection }
  | { kind: "event"; sequence: number; event: { type: string; threadId: string; runId?: string; occurredAt: string; payload?: unknown } }
  | { kind: "unknown-event"; sequence: number; eventType: string };

export type T3ProviderAuthInteraction =
  | { type: "credentials"; id: string; fields?: { name: string; label: string; secret: boolean }[] }
  | { type: "browser"; id: string; url: string; requiresConsent?: boolean; acceptsCallback?: boolean }
  | { type: string; id: string; [key: string]: unknown };

export type T3ProviderAuthState = {
  instanceId: string;
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled";
  flowId: string | null;
  authorizationUrl: string | null;
  expiresAt: string | null;
  message: string | null;
  interaction?: T3ProviderAuthInteraction | null;
};

export type T3ProviderInstallState = {
  driver: string;
  operationId: string | null;
  phase: "idle" | "downloading" | "extracting" | "verifying" | "succeeded" | "failed" | "cancelled";
  downloadedBytes: number;
  totalBytes: number | null;
  version: string | null;
  installedVersion: string | null;
  message: string | null;
};

export class T3Error extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "T3Error";
    this.status = status;
  }
}

/** A typed failure from the RPC peer, distinct from a timeout, defect or dropped socket. */
export class T3Refusal extends T3Error {
  constructor(message: string) {
    super(message);
    this.name = "T3Refusal";
  }
}

export function rpcFailure(exit: unknown): T3Error {
  const value = exit as { _tag?: unknown; cause?: { _tag?: unknown; reasons?: unknown[] } } | null;
  const reasons = value?.cause?.reasons;
  const refused = value?._tag === "Failure" && (value.cause?._tag === "Fail"
    || (Array.isArray(reasons) && reasons.length > 0 && reasons.every((r) =>
      !!r && typeof r === "object" && "_tag" in r && r._tag === "Fail")));
  return refused ? new T3Refusal(failureMessage(exit)) : new T3Error(failureMessage(exit));
}

const PROTOCOL = "2";

/** The human-readable reason inside an Effect RPC failure. */
export function failureMessage(exit: unknown): string {
  const seen = new Set<unknown>();
  const find = (x: unknown): string | undefined => {
    if (!x || typeof x !== "object" || seen.has(x)) return undefined;
    seen.add(x);
    const o = x as Record<string, unknown>;
    if (typeof o.message === "string" && o.message) {
      const deeper = find(o.cause);
      return deeper && deeper !== o.message ? `${o.message}: ${deeper}` : o.message;
    }
    for (const v of Object.values(o)) {
      const m = Array.isArray(v) ? v.map(find).find(Boolean) : find(v);
      if (m) return m;
    }
    return undefined;
  };
  return find(exit) ?? "T3 refused the request";
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
type Stream = { tag: string; payload: unknown; onValues: (values: unknown[]) => void; id?: string };

export class T3Client {
  readonly baseUrl: string;
  private readonly token: () => Promise<string>;
  private ws?: WebSocket;
  private connecting?: Promise<WebSocket>;
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private readonly streams = new Set<Stream>();
  private readonly abortController = new AbortController();
  private closed = false;
  private retryMs = 500;

  constructor(opts: { baseUrl: string; token: () => Promise<string> }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
  }

  // ------------------------------------------------------------------ HTTP

  async http<T>(method: string, path: string, body?: unknown, opts?: { signal?: AbortSignal }): Promise<T> {
    const signals: AbortSignal[] = [AbortSignal.timeout(60_000), this.abortController.signal];
    if (opts?.signal) signals.push(opts.signal);
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        "x-t3-orchestration-protocol": PROTOCOL,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any(signals),
    });
    const text = await res.text();
    if (!res.ok) throw new T3Error(`T3 ${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`, res.status);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async shell(): Promise<T3Shell> {
    const s = await this.http<{ projects?: T3Project[]; threads?: T3ThreadSummary[]; archivedThreads?: T3ThreadSummary[] }>(
      "GET", "/api/orchestration/shell");
    const archived = (s.archivedThreads ?? []).map((t) => ({ ...t, archivedAt: t.archivedAt || t.updatedAt || t.createdAt }));
    return { projects: s.projects ?? [], threads: [...(s.threads ?? []), ...archived] };
  }

  async projection(threadId: string, opts?: { signal?: AbortSignal }): Promise<T3Projection> {
    const r = await this.http<{ projection?: T3Projection }>(
      "GET",
      `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`,
      undefined,
      opts,
    );
    const p = (r?.projection ?? {}) as Partial<T3Projection>;
    return {
      ...p,
      ...(Array.isArray(p.runs) ? { runs: p.runs } : {}),
      messages: Array.isArray(p.messages) ? p.messages : [],
    };
  }

  // ------------------------------------------------------------------ WebSocket RPC

  private async socket(): Promise<WebSocket> {
    if (this.closed) throw new T3Error("the T3 client is closed");
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws;
    this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async open(): Promise<WebSocket> {
    const res = await fetch(`${this.baseUrl}/api/auth/websocket-ticket`, {
      method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${await this.token()}` },
      signal: AbortSignal.any([this.abortController.signal, AbortSignal.timeout(30_000)]),
    });
    if (!res.ok) throw new T3Error(`T3 websocket ticket answered ${res.status}`, res.status);
    const body = (await res.json()) as Record<string, string>;
    const ticket = body.ticket ?? body.token ?? body.wsTicket;
    const url = `${this.baseUrl.replace(/^http/, "ws")}/ws?orchestrationProtocol=${PROTOCOL}&wsTicket=${encodeURIComponent(ticket ?? "")}`;
    const ws = new WebSocket(url);
    await new Promise<void>((ok, fail) => {
      const done = (err?: Error): void => {
        clearTimeout(timer);
        this.abortController.signal.removeEventListener("abort", onAbort);
        if (err) {
          try { ws.close(); } catch { /* ignore */ }
          fail(err);
        } else ok();
      };
      const onAbort = (): void => done(new T3Error("the T3 client is closed"));
      const timer = setTimeout(() => done(new T3Error("opening the T3 socket timed out")), 30_000);
      timer.unref?.();
      if (this.abortController.signal.aborted) { onAbort(); return; }
      this.abortController.signal.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener("open", () => done(), { once: true });
      ws.addEventListener("error", () => done(new T3Error("could not open the T3 socket")), { once: true });
    });
    if (this.closed) {
      ws.close();
      throw new T3Error("the T3 client is closed");
    }
    ws.addEventListener("message", (ev) => this.onMessage(ws, String(ev.data)));
    ws.addEventListener("close", () => this.onClose(ws));
    this.ws = ws;
    this.retryMs = 500;
    // Subscriptions survive reconnects: re-open each one on the new socket.
    for (const s of this.streams) this.sendStream(ws, s);
    return ws;
  }

  private onMessage(ws: WebSocket, data: string): void {
    for (const line of data.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      for (const msg of (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, any>[]) {
        if (msg._tag === "Ping") { ws.send(JSON.stringify({ _tag: "Pong" })); continue; }
        if (msg._tag === "Chunk") {
          const s = [...this.streams].find((x) => x.id === msg.requestId);
          if (s) {
            try { s.onValues(msg.values ?? []); } catch { /* a listener never breaks the socket */ }
          }
          ws.send(JSON.stringify({ _tag: "Ack", requestId: msg.requestId }));
          continue;
        }
        if (msg._tag === "Exit") {
          const p = this.pending.get(msg.requestId);
          if (p) {
            this.pending.delete(msg.requestId);
            if (msg.exit?._tag === "Success") p.resolve(msg.exit.value);
            else p.reject(rpcFailure(msg.exit));
            continue;
          }
          const s = [...this.streams].find((x) => x.id === msg.requestId);
          if (s && !this.closed) {
            s.id = undefined;
            if (ws.readyState === WebSocket.OPEN) {
              try { this.sendStream(ws, s); } catch { this.scheduleReconnect(); }
            } else {
              this.scheduleReconnect();
            }
          }
          continue;
        }
        if (msg._tag === "Defect" || msg._tag === "ClientProtocolError") {
          const p = msg.requestId ? this.pending.get(msg.requestId) : undefined;
          if (p) { this.pending.delete(msg.requestId); p.reject(new T3Error(failureMessage(msg))); }
        }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.streams.size === 0) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(15_000, this.retryMs * 2);
    setTimeout(() => { if (!this.closed) void this.socket().catch(() => this.scheduleReconnect()); }, wait).unref?.();
  }

  private onClose(ws: WebSocket): void {
    if (this.ws === ws) this.ws = undefined;
    for (const [id, p] of this.pending) {
      p.reject(new T3Error("the T3 socket closed before answering"));
      this.pending.delete(id);
    }
    for (const s of this.streams) s.id = undefined;
    this.scheduleReconnect();
  }

  private sendStream(ws: WebSocket, s: Stream): void {
    s.id = String(this.nextId++);
    ws.send(JSON.stringify({ _tag: "Request", id: s.id, tag: s.tag, payload: s.payload, headers: [] }));
  }

  async request<T = unknown>(tag: string, payload: unknown, timeoutMs = 60_000, beforeDispatch?: () => void): Promise<T> {
    const ws = await this.socket();
    beforeDispatch?.();
    const id = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new T3Error(`T3 did not answer ${tag} in time`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new T3Error(String(err)));
      }
    });
  }

  /** Keep a subscription open across reconnects. Returns an unsubscribe. */
  subscribe(tag: string, payload: unknown, onValues: (values: unknown[]) => void): () => void {
    const s: Stream = { tag, payload, onValues };
    this.streams.add(s);
    void this.socket()
      .then((ws) => { if (this.streams.has(s) && !s.id) this.sendStream(ws, s); })
      .catch(() => { if (this.streams.has(s)) this.scheduleReconnect(); });
    return () => {
      if (!this.streams.delete(s)) return;
      if (s.id && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ _tag: "Interrupt", requestId: s.id }));
    };
  }

  subscribeShell(onEvent: (e: ShellEvent) => void): () => void {
    return this.subscribe("orchestration.subscribeShell", {}, (values) => {
      for (const v of values as ShellEvent[]) onEvent(v);
    });
  }

  subscribeThread(threadId: string, onEvent: (e: T3ThreadStreamEvent) => void): () => void {
    return this.subscribe("orchestration.subscribeThread", { threadId }, (values) => {
      for (const value of values as T3ThreadStreamEvent[]) if (value) onEvent(value);
    });
  }

  dispatch<T = unknown>(command: Record<string, unknown>, beforeDispatch?: () => void): Promise<T> {
    return this.request<T>("orchestration.dispatchCommand", { commandId: crypto.randomUUID(), ...command }, undefined, beforeDispatch);
  }

  async launchThread(args: {
    threadId?: string; projectId: string; title: string; modelSelection: ModelSelection;
    runtimeMode?: string; text: string; messageId?: string; beforeDispatch?: () => void;
  }): Promise<string> {
    const threadId = args.threadId ?? crypto.randomUUID();
    const r = await this.request<{ threadId?: string }>("orchestration.launchThread", {
      commandId: crypto.randomUUID(), creationSource: "server", threadId, projectId: args.projectId,
      title: args.title.slice(0, 120), modelSelection: args.modelSelection,
      runtimeMode: args.runtimeMode ?? "auto", interactionMode: "default", workspaceStrategy: { type: "root" },
      initialMessage: { messageId: args.messageId ?? crypto.randomUUID(), text: args.text, attachments: [] },
    }, undefined, args.beforeDispatch);
    return r?.threadId ?? threadId;
  }

  async sendMessage(threadId: string, text: string, opts?: { messageId?: string; beforeDispatch?: () => void }): Promise<void> {
    await this.dispatch({
      type: "message.dispatch", threadId, messageId: opts?.messageId ?? crypto.randomUUID(), text, attachments: [],
      createdBy: "agent", creationSource: "server", deliveryIntent: "auto",
      dispatchMode: { type: "queue_after_active" },
    }, opts?.beforeDispatch);
  }

  async interrupt(threadId: string, runId: string): Promise<void> {
    await this.dispatch({ type: "run.interrupt", threadId, runId });
  }

  async archive(threadId: string): Promise<void> {
    await this.dispatch({ type: "thread.archive", threadId });
  }

  async setModelSelection(threadId: string, modelSelection: ModelSelection): Promise<void> {
    await this.dispatch({ type: "thread.model-selection.set", threadId, modelSelection });
  }

  async config(): Promise<Record<string, unknown>> {
    return this.request("server.getConfig", {});
  }

  async refreshProviders(input: { instanceId?: string; fresh?: boolean; refreshModels?: boolean } = {}): Promise<unknown> {
    return this.request("server.refreshProviders", input);
  }

  async providerAuthStart(instanceId: string): Promise<T3ProviderAuthState> {
    return this.request<T3ProviderAuthState>("provider.auth.start", { instanceId });
  }

  async providerAuthRespond(
    instanceId: string,
    flowId: string,
    interactionId: string,
    values: Record<string, string>,
  ): Promise<T3ProviderAuthState> {
    return this.request<T3ProviderAuthState>("provider.auth.respond", {
      instanceId,
      flowId,
      interactionId,
      response: { type: "credentials", values },
    });
  }

  async providerAuthComplete(instanceId: string, flowId: string, callbackUrl: string): Promise<T3ProviderAuthState> {
    return this.request<T3ProviderAuthState>("provider.auth.complete", { instanceId, flowId, callbackUrl });
  }

  async providerAuthCancel(instanceId: string, flowId: string): Promise<T3ProviderAuthState> {
    return this.request<T3ProviderAuthState>("provider.auth.cancel", { instanceId, flowId });
  }

  providerAuthSubscribe(instanceId: string, onState: (state: T3ProviderAuthState) => void): () => void {
    return this.subscribe("provider.auth.subscribe", { instanceId }, (values) => {
      for (const v of values as T3ProviderAuthState[]) onState(v);
    });
  }

  async providerInstallStart(instanceId: string): Promise<T3ProviderInstallState> {
    return this.request<T3ProviderInstallState>("provider.install.start", { instanceId });
  }

  async providerInstallCancel(instanceId: string, operationId: string): Promise<T3ProviderInstallState> {
    return this.request<T3ProviderInstallState>("provider.install.cancel", { instanceId, operationId });
  }

  providerInstallSubscribe(instanceId: string, onState: (state: T3ProviderInstallState) => void): () => void {
    return this.subscribe("provider.install.subscribe", { instanceId }, (values) => {
      for (const v of values as T3ProviderInstallState[]) onState(v);
    });
  }

  close(): void {
    this.closed = true;
    this.abortController.abort();
    this.streams.clear();
    this.ws?.close();
  }
}
