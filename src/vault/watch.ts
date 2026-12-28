/**
 * Watching the vault for changes by bots, the owner's editors and sync tools (TECHNICAL.md §10).
 *
 * The watcher is an interface so tests emit changes synchronously instead of waiting on
 * `fs.watch` timing. Notifications are hints: the file tracker compares hashes and records
 * only real changes, and a startup scan catches whatever happened while Peers was not running.
 */
import { watch, type FSWatcher } from "node:fs";

export interface Watcher {
  start(onChange: (rel: string) => void): void;
  stop(): void;
}

/** Production watcher: recursive `fs.watch`, filtered to visible paths. */
export class FsWatcher implements Watcher {
  private readonly root: string;
  private readonly onError: (err: unknown) => void;
  private handle?: FSWatcher;
  private retryTimer?: NodeJS.Timeout;
  private healthyTimer?: NodeJS.Timeout;
  private retryCount = 0;
  private stopped = false;
  private listener?: (rel: string) => void;
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(root: string, onError: (err: unknown) => void = (err) => console.error("vault watcher error:", err)) {
    this.root = root;
    this.onError = onError;
  }

  start(onChange: (rel: string) => void): void {
    this.stopped = false;
    this.listener = onChange;
    this.retryCount = 0;
    this.arm();
  }

  private arm(): void {
    if (this.stopped || !this.listener) return;
    const onChange = this.listener;
    try {
      const handle = watch(this.root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = String(filename).replaceAll("\\", "/");
        if (rel.endsWith(".peers-tmp")) return;
        // Hidden paths are ignored, except the layout and agent definitions in .peers/ (a
        // sync, an editor or a bot may change them).
        if (!/^\.peers\/(layout\.json|agents\/[^/]+\.json)$/.test(rel)) {
          const parts = rel.split("/");
          if (parts.slice(0, -1).some((p) => p.startsWith(".")) || (parts.at(-1)!.startsWith(".") && parts.at(-1) !== ".bot.json")) return;
        }
        clearTimeout(this.timers.get(rel));
        this.timers.set(rel, setTimeout(() => {
          this.timers.delete(rel);
          try {
            onChange(rel);
          } catch (err) {
            this.onError(err);
          }
        }, 300));
      });
      // Asynchronous watch errors (e.g. transient EACCES/ENOENT on Linux recursive watch)
      // must never crash the server; tear down and retry with bounded backoff while periodic scan covers gaps.
      handle.on("error", (err) => {
        if (this.handle !== handle) return;
        if (this.healthyTimer) {
          clearTimeout(this.healthyTimer);
          this.healthyTimer = undefined;
        }
        this.onError(err);
        try { handle.close(); } catch { /* ignore */ }
        this.handle = undefined;
        this.scheduleRetry();
      });
      this.handle = handle;
      if (this.healthyTimer) clearTimeout(this.healthyTimer);
      this.healthyTimer = setTimeout(() => {
        this.healthyTimer = undefined;
        if (this.handle === handle) this.retryCount = 0;
      }, 10_000);
      this.healthyTimer.unref?.();
    } catch {
      // Some file systems cannot watch recursively; the periodic scan still catches changes.
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer || this.retryCount >= 5) return;
    const delays = [5_000, 15_000, 30_000, 60_000, 120_000];
    const delay = delays[Math.min(this.retryCount, delays.length - 1)]!;
    this.retryCount++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.arm();
    }, delay);
    this.retryTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.listener = undefined;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = undefined;
    }
    try { this.handle?.close(); } catch { /* ignore */ }
    this.handle = undefined;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

/** Test watcher: `emit` delivers a change at once. */
export class ManualWatcher implements Watcher {
  private listener?: (rel: string) => void;
  start(onChange: (rel: string) => void): void { this.listener = onChange; }
  stop(): void { this.listener = undefined; }
  emit(rel: string): void { this.listener?.(rel); }
}
