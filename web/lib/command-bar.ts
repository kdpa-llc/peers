/**
 * Pure logic for the ordinary-mode command bar (LAYOUT.md C10):
 * mode metadata & cycling, debounced full-text search with stale-answer rejection,
 * and the shared Vault sending path used by both Home's capture field and the bar.
 */
import type { SearchResult } from "../types.ts";

export type CommandBarMode = "search" | "ask" | "capture";

export type CommandBarModeDef = {
  id: CommandBarMode;
  label: string;
  placeholder: string;
};

export const COMMAND_BAR_MODES: readonly CommandBarModeDef[] = [
  { id: "search", label: "Search", placeholder: "Search pages, agents and commands" },
  { id: "ask", label: "Ask Vault", placeholder: "Ask Vault…" },
  { id: "capture", label: "Capture a note", placeholder: "Capture a note…" },
];

export const CAPTURE_STARTERS: readonly string[] = [
  "Sort out what is in the inbox",
  "What changed this week?",
  "Plan my week from the open tasks",
];

const MODE_ORDER: readonly CommandBarMode[] = ["search", "ask", "capture"];

/** Step forward (Tab) or backward (Shift+Tab) through command bar modes; stays on search with no vault agent. */
export function nextCommandMode(current: CommandBarMode, shiftKey: boolean, hasVault: boolean): CommandBarMode {
  if (!hasVault) return "search";
  const idx = MODE_ORDER.indexOf(current);
  const base = idx >= 0 ? idx : 0;
  const next = (base + (shiftKey ? -1 : 1) + MODE_ORDER.length) % MODE_ORDER.length;
  return MODE_ORDER[next]!;
}

/** Input placeholder for a given command bar mode (C10.2). */
export function modePlaceholder(mode: CommandBarMode): string {
  return COMMAND_BAR_MODES.find((m) => m.id === mode)?.placeholder ?? COMMAND_BAR_MODES[0]!.placeholder;
}

/** Home command field label (C10.1): reads "Search" when there is no vault agent. */
export function commandFieldLabel(hasVault: boolean): string {
  return hasVault ? "Ask, capture or search" : "Search";
}

/** Quiet footer key hints for a given mode (C10.2). */
export function modeKeyHints(mode: CommandBarMode, hasVault: boolean): string[] {
  if (!hasVault) return ["↑↓ move", "↵ open", "esc close"];
  if (mode === "search") return ["↑↓ move", "↵ open", "tab mode", "esc close"];
  return ["↵ send", "⇧↵ new line", "tab mode", "esc close"];
}

/**
 * Choose the marked Search row index (C10.3):
 * - In ordinary mode, a row under "Actions" is never marked by itself (-1 when only Actions remain).
 * - When preserving selection after results arrive, keep the row the owner chose when it is still present.
 * - Outside ordinary mode, preserve legacy palette behavior (first row marked).
 */
export function resolveSearchActiveIndex(
  items: readonly { key?: string; group: string }[],
  opts: { ordinary: boolean; preserveSelection: boolean; userMoved: boolean; prevKey?: string; prevActive: number },
): { active: number; userMoved: boolean } {
  if (!items.length) return { active: -1, userMoved: false };
  if (!opts.ordinary) {
    if (opts.prevKey) {
      const found = items.findIndex((it) => it.key === opts.prevKey);
      return { active: found >= 0 ? found : Math.min(Math.max(0, opts.prevActive), items.length - 1), userMoved: opts.userMoved };
    }
    return {
      active: opts.preserveSelection && opts.userMoved ? Math.min(Math.max(0, opts.prevActive), items.length - 1) : 0,
      userMoved: opts.userMoved,
    };
  }
  const defaultIdx = items.findIndex((it) => it.group !== "Actions");
  if (opts.preserveSelection && opts.userMoved && opts.prevKey) {
    const found = items.findIndex((it) => it.key === opts.prevKey);
    if (found >= 0) return { active: found, userMoved: true };
  }
  return { active: defaultIdx, userMoved: false };
}

// ------------------------------------------------------------------ shared Vault sending (C10.4, C10.5, C10.6)

export type VaultSendKind = "home" | "ask" | "capture";

export type VaultSendAction = { label: string; run: () => void };

export type VaultSendDeps = {
  sendNew: (botId: string, text: string) => Promise<{ threadId?: string }>;
  openChat: (botId: string, threadId?: string) => void;
  notify: (text: string, action: VaultSendAction) => void;
  onError: (err: unknown, action?: VaultSendAction) => void;
};

/** Format the text sent to the vault agent: capture prefixes "Capture this as a note: " (C10.5). */
export function vaultMessageText(kind: VaultSendKind, rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  return kind === "capture" ? `Capture this as a note: ${trimmed}` : trimmed;
}

/**
 * Send a message to an agent (vault or any chosen agent) in a new conversation.
 * Shared by the command bar ("Ask Vault", "Capture a note") and the phone's New sheet (C10.4–C10.6, C14.4).
 */
export async function sendToVault(
  opts: {
    botId: string;
    botName?: string;
    kind: VaultSendKind;
    text: string;
    onFail?: (rawText: string, err: unknown, setAction: (action: VaultSendAction) => void) => void;
  },
  deps: VaultSendDeps,
): Promise<boolean> {
  const trimmed = opts.text.trim();
  if (!trimmed) return false;
  const payload = vaultMessageText(opts.kind, trimmed);
  try {
    const res = await deps.sendNew(opts.botId, payload);
    const threadId = res?.threadId;
    if (opts.kind === "ask") {
      deps.openChat(opts.botId, threadId);
    } else {
      const name = opts.botName?.trim() || "Vault";
      const toastText = opts.kind === "capture" ? `Sent to ${name} to file` : `Sent to ${name}`;
      deps.notify(toastText, {
        label: "Open",
        run: () => deps.openChat(opts.botId, threadId),
      });
    }
    return true;
  } catch (err) {
    let action: VaultSendAction | undefined;
    opts.onFail?.(trimmed, err, (next) => { action = next; });
    deps.onError(err, action);
    return false;
  }
}

// ------------------------------------------------------------------ debounced full-text search (C10.3)

export type SearchClock = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type TextSearchOptions = {
  search: (query: string, signal: AbortSignal) => Promise<SearchResult[]>;
  onResults: (query: string, results: SearchResult[]) => void;
  onError?: (err: unknown) => void;
  delayMs?: number;
  minLength?: number;
  clock?: SearchClock;
};

/**
 * Debounced full-text search with one automatic retry per query (C10.3).
 * Cancelled attempts cannot publish a result, even if they answer after abort.
 */
export class TextSearchController {
  private readonly searchFn: TextSearchOptions["search"];
  private readonly onResults: (query: string, results: SearchResult[]) => void;
  private readonly onError: (err: unknown) => void;
  private readonly delayMs: number;
  private readonly minLength: number;
  private readonly clock: SearchClock;
  private pendingTimer?: { query: string; handle: unknown };
  private stopRequest?: () => void;
  private closed = false;

  constructor(opts: TextSearchOptions) {
    this.searchFn = opts.search;
    this.onResults = opts.onResults;
    this.onError = opts.onError ?? (() => {});
    this.delayMs = opts.delayMs ?? 150;
    this.minLength = opts.minLength ?? 2;
    this.clock = opts.clock ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }

  /** True while an answer for the current query is waiting on the debounce timer or in flight (C10.3). */
  isPending(): boolean {
    return this.pendingTimer !== undefined || this.stopRequest !== undefined;
  }

  /** Schedule a debounced text search for `rawQuery` (clears results below `minLength`). */
  update(rawQuery: string): void {
    if (this.closed) return;
    const query = rawQuery.trim();
    this.pause();
    if (query.length < this.minLength) {
      this.onResults(query, []);
      return;
    }
    const handle = this.clock.setTimeout(() => this.flush(), this.delayMs);
    this.pendingTimer = { query, handle };
  }

  /** Start a debounced search immediately without firing a duplicate request if already in flight. */
  flush(): void {
    if (this.closed || !this.pendingTimer) return;
    const { query } = this.pendingTimer;
    this.cancelTimer();
    void this.run(query);
  }

  /** Start a fresh pair of attempts immediately when the owner chooses Try again. */
  async runNow(rawQuery: string): Promise<SearchResult[] | null> {
    if (this.closed) return null;
    const query = rawQuery.trim();
    this.pause();
    if (!query) {
      this.onResults(query, []);
      return [];
    }
    return this.run(query);
  }

  /** Cancel any pending debounce and invalidate in-flight answers without closing the controller. */
  pause(): void {
    this.cancelTimer();
    this.stopRequest?.();
  }

  /** Permanently stop the controller when the bar closes. */
  cancel(): void {
    this.closed = true;
    this.pause();
  }

  private cancelTimer(): void {
    if (this.pendingTimer) this.clock.clearTimeout(this.pendingTimer.handle);
    this.pendingTimer = undefined;
  }

  private run(query: string): Promise<SearchResult[] | null> {
    return new Promise((resolve) => {
      const attempt = async (isRetry: boolean): Promise<void> => {
        const request = new AbortController();
        const release = (): boolean => {
          if (this.stopRequest !== cancel) return false;
          this.stopRequest = undefined;
          this.clock.clearTimeout(timer);
          return true;
        };
        const cancel = (): void => {
          if (!release()) return;
          request.abort();
          resolve(null);
        };
        const failed = (err: unknown): void => {
          if (!release()) return;
          request.abort();
          if (isRetry) {
            resolve(null);
            this.onError(err);
          } else {
            void attempt(true);
          }
        };
        this.stopRequest = cancel;
        const timer = this.clock.setTimeout(() => failed(new Error("Search did not answer.")), isRetry ? 8_000 : 4_000);

        let textOnly: SearchResult[];
        try {
          const results = await this.searchFn(query, request.signal);
          textOnly = results.filter((x) => x.match === "text");
        } catch (err) {
          failed(err);
          return;
        }
        if (!release()) return;
        resolve(textOnly);
        this.onResults(query, textOnly);
      };
      void attempt(false);
    });
  }
}
