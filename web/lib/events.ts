/**
 * Live events over SSE. The browser resends Last-Event-ID on reconnect; the server answers
 * with the missed events or `resync` (TECHNICAL.md §11). Returning to the foreground also
 * resyncs, because a phone may have slept through anything.
 */
import { api } from "./api.ts";

export type LiveHandlers = {
  onEvent(type: string, data: any): void;
  onResync(): void;
  onStatus(status: "live" | "connecting" | "offline"): void;
  onAuthLost?(): void;
};

const TYPES = [
  "file.changed", "tree.changed", "thread.updated", "bots.changed", "annotation.updated",
  "seen.changed", "today.changed", "state.changed", "users.changed", "bot.activity", "bot.stream",
];

export function connect(h: LiveHandlers): () => void {
  let source: EventSource | undefined;
  let timer: number | undefined;
  let authProbe: Promise<boolean> | undefined;
  let closed = false;
  let failures = 0;

  const cleanup = (): void => {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    source?.close();
    source = undefined;
    document.removeEventListener("visibilitychange", onVisible);
  };

  const checkAuth = (): Promise<boolean> => {
    if (closed) return Promise.resolve(false);
    if (authProbe) return authProbe;
    authProbe = api.get("/api/state").then(
      () => true,
      (err) => {
        if ((err as { status?: number })?.status === 401) {
          cleanup();
          h.onAuthLost?.();
          return false;
        }
        return true;
      },
    ).finally(() => { authProbe = undefined; });
    return authProbe;
  };

  const scheduleReconnect = (): void => {
    if (closed || timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      open();
    }, Math.min(15000, 1000 * failures));
  };

  const open = (): void => {
    if (closed) return;
    h.onStatus("connecting");
    const es = new EventSource("/api/events");
    source = es;
    es.addEventListener("hello", () => {
      if (closed || source !== es) return;
      failures = 0;
      h.onStatus("live");
    });
    es.addEventListener("resync", () => {
      if (!closed && source === es) h.onResync();
    });
    for (const t of TYPES) {
      es.addEventListener(t, (e) => {
        if (closed || source !== es) return;
        let data: any = {};
        try { data = JSON.parse((e as MessageEvent).data); } catch { /* ignore */ }
        h.onEvent(t, data);
      });
    }
    es.onerror = () => {
      if (closed || source !== es) return;
      failures++;
      const wasClosed = es.readyState === EventSource.CLOSED;
      if (wasClosed) {
        es.close();
        source = undefined;
      }
      h.onStatus(failures > 2 ? "offline" : "connecting");
      void checkAuth().then((authorized) => {
        if (!authorized || closed) return;
        if (wasClosed && !source) scheduleReconnect();
      });
    };
  };

  const onVisible = (): void => {
    if (!closed && document.visibilityState === "visible") h.onResync();
  };
  document.addEventListener("visibilitychange", onVisible);
  open();
  return cleanup;
}
