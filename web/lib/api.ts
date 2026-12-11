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

export type RequestOptions = { timeoutMs?: number; signal?: AbortSignal };

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void { onUnauthorized = fn; }

async function request<T>(method: string, path: string, body?: unknown, raw?: Blob, opts?: RequestOptions): Promise<T> {
  const headers: Record<string, string> = {};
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
    res = await fetch(path, {
      method,
      headers,
      body: payload,
      credentials: "same-origin",
      ...(signal ? { signal } : {}),
    });
    if (res.status === 401) {
      onUnauthorized();
      throw new ApiError(401, "pair this device first");
    }
    text = await res.text();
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
