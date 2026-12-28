/** JSON API client. Writes carry the X-Peers header the server requires (CSRF). */

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

type RequestOptions = { timeoutMs?: number; signal?: AbortSignal };

/** The state request web/boot-state.js made while this module was loading (ADR 0069). */
type EarlyState = { path: string; response: Promise<Response>; abort: () => void };
function takeEarlyState(path: string): EarlyState | undefined {
  if (!path.startsWith("/api/state")) return undefined;
  const holder = globalThis as { peersEarlyState?: EarlyState };
  const early = holder.peersEarlyState;
  delete holder.peersEarlyState;
  if (!early || early.path === path) return early;
  early.abort();
  return undefined;
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void { onUnauthorized = fn; }

// Tabs share a session cookie but keep separate drafts. An established tab
// must start with a fresh document before adopting a different reader (#11).
let reader: string | undefined;
let leaving = false;
function loseSession(): void {
  if (leaving) return;
  if (reader) leaving = true;
  onUnauthorized();
}

export function currentReader(): string | undefined {
  return reader;
}

export function bindReader(vault: string, user: string): boolean {
  const next = `${encodeURIComponent(vault)}:${encodeURIComponent(user)}`;
  if (reader && reader !== next) loseSession();
  if (leaving) return false;
  reader = next;
  return true;
}

async function request<T>(method: string, path: string, body?: unknown, raw?: Blob, opts?: RequestOptions): Promise<T> {
  if (leaving) throw new ApiError(401, "pair this device first");
  const headers: Record<string, string> = {};
  if (reader && path.startsWith("/api/")) headers["X-Peers-Reader"] = reader;
  if (method !== "GET") headers["X-Peers"] = "1";
  let payload: string | Blob | undefined;
  if (raw) { payload = raw; headers["Content-Type"] = raw.type || "application/octet-stream"; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers["Content-Type"] = "application/json"; }
  const timeoutMs = opts?.timeoutMs ?? (method === "GET" ? 25_000 : 0);
  const ctrl = timeoutMs > 0 ? new AbortController() : undefined;
  const callerSignal = opts?.signal;
  const signal = ctrl?.signal ?? callerSignal;
  let detachAbort: (() => void) | undefined;
  if (callerSignal && ctrl) {
    // Forward cancellation directly. WebKit can lose an abort through a joined signal.
    const abort = () => ctrl.abort(callerSignal.reason);
    if (callerSignal.aborted) abort();
    else {
      callerSignal.addEventListener("abort", abort, { once: true });
      detachAbort = () => callerSignal.removeEventListener("abort", abort);
    }
  }
  let timedOut = false;
  const timer = ctrl ? setTimeout(() => {
    if (ctrl.signal.aborted) return;
    timedOut = true;
    ctrl.abort();
  }, timeoutMs) : undefined;
  let res: Response;
  let text: string;
  try {
    const send = (): Promise<Response> => fetch(path, {
      method,
      headers,
      body: payload,
      credentials: "same-origin",
      ...(signal ? { signal } : {}),
    });
    const early = method === "GET" && !reader ? takeEarlyState(path) : undefined;
    if (early) {
      signal?.addEventListener("abort", early.abort, { once: true });
      if (signal?.aborted) early.abort();
      // One lost request before the client was ready is not a failed start.
      res = await early.response.catch(send);
    } else res = await send();
    if (res.status === 401) {
      loseSession();
      throw new ApiError(401, "pair this device first");
    }
    text = await res.text();
    if (leaving) throw new ApiError(401, "pair this device first");
  } catch (err) {
    if (timedOut) throw new ApiError(504, "request timed out");
    if (callerSignal?.aborted) throw callerSignal.reason;
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    detachAbort?.();
  }
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
  if (!res.ok) throw new ApiError(res.status, data.error ?? `request failed (${res.status})`, data);
  return data as T;
}

export const api = {
  get: <T = any>(path: string, opts?: RequestOptions): Promise<T> => request<T>("GET", path, undefined, undefined, opts),
  getBlob: async (path: string, opts?: RequestOptions): Promise<Blob> => {
    const res = await fetch(path, { signal: AbortSignal.timeout(opts?.timeoutMs ?? 25_000) });
    if (!res.ok) throw new ApiError(res.status, `request failed (${res.status})`);
    return res.blob();
  },
  post: <T = any>(path: string, body: unknown = {}, opts?: RequestOptions): Promise<T> => request<T>("POST", path, body, undefined, opts),
  patch: <T = any>(path: string, body: unknown): Promise<T> => request<T>("PATCH", path, body),
  put: <T = any>(path: string, body: unknown): Promise<T> => request<T>("PUT", path, body),
  del: <T = any>(path: string, opts?: RequestOptions): Promise<T> => request<T>("DELETE", path, undefined, undefined, opts),
  upload: <T = any>(path: string, blob: Blob, opts?: RequestOptions): Promise<T> => request<T>("POST", path, undefined, blob, opts),
};

export const q = (path: string): string => encodeURIComponent(path);

export function newKey(prefix = "k"): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return `${prefix}-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
