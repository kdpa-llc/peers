/**
 * Live events over SSE. The browser resends Last-Event-ID on reconnect; the server answers
 * with the missed events or `resync` (TECHNICAL.md §11). Returning to the foreground also
 * resyncs, because a phone may have slept through anything.
 */
import { api, currentReader } from "./api.ts";

type LiveHandlers = {
  /** Replay changes between the initial state read and the first handshake. */
  since?: string;
  onEvent(type: string, data: any): void;
  onResync(): void;
  onStatus(status: "live" | "connecting" | "offline"): void;
  onAuthLost?(): void;
};

const TYPES = [
  "file.changed", "tree.changed", "thread.updated", "bots.changed", "agents.changed", "annotation.updated",
  "seen.changed", "today.changed", "state.changed", "users.changed", "bot.activity", "bot.stream",
];

export function connect(h: LiveHandlers): () => void {
  let source: EventSource | undefined;
  let timer: number | undefined;
  let authProbe: Promise<boolean> | undefined;
  let closed = false;
  let failures = 0;
  let lastEventId = h.since ?? "";
  let connectedOnce = false;

  const clearReconnect = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };

  const cleanup = (): void => {
    closed = true;
    clearReconnect();
    source?.close();
    source = undefined;
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("beforeunload", cancelOpening);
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
    }, Math.min(15000, 1000 * Math.max(1, failures)));
  };

  const rememberId = (e: Event): void => {
    const id = (e as MessageEvent).lastEventId;
    if (typeof id === "string" && id) lastEventId = id;
  };

  const open = (): void => {
    if (closed) return;
    clearReconnect();
    h.onStatus("connecting");
    const since = lastEventId;
    const params = new URLSearchParams();
    if (since) params.set("since", since);
    const reader = currentReader();
    if (reader) params.set("reader", reader);
    const query = params.toString();
    const url = query ? `/api/events?${query}` : "/api/events";
    const es = new EventSource(url);
    source = es;
    let resyncedOnThisOpen = false;
    es.addEventListener("hello", (e) => {
      if (closed || source !== es) return;
      rememberId(e);
      const wasReconnect = connectedOnce;
      connectedOnce = true;
      failures = 0;
      h.onStatus("live");
      // If we reopened without a Last-Event-ID / since token, pull fresh state once.
      if (wasReconnect && !since && !resyncedOnThisOpen) {
        resyncedOnThisOpen = true;
        h.onResync();
      }
    });
    es.addEventListener("resync", (e) => {
      if (closed || source !== es) return;
      rememberId(e);
      resyncedOnThisOpen = true;
      h.onResync();
    });
    for (const t of TYPES) {
      es.addEventListener(t, (e) => {
        if (closed || source !== es) return;
        rememberId(e);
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

  const wakeAndResync = (): void => {
    if (closed) return;
    if (!source) {
      failures = 0;
      open();
    }
    h.onResync();
  };

  // WebKit can reject a pending EventSource handshake as an access error
  // during navigation. Detach it before its error starts an auth check on
  // the departing document. If navigation is cancelled the same tab retries
  // with its last event id. Leave established streams alone.
  const cancelOpening = (): void => {
    if (closed || source?.readyState !== EventSource.CONNECTING) return;
    const pending = source;
    source = undefined;
    pending.close();
    scheduleReconnect();
  };

  const onVisible = (): void => {
    if (!closed && document.visibilityState === "visible") wakeAndResync();
  };
  const onOnline = (): void => {
    if (!closed) wakeAndResync();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  window.addEventListener("beforeunload", cancelOpening);
  open();
  return cleanup;
}
