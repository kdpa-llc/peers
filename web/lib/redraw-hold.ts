/**
 * Bounded hold and press-target guard for Home (LAYOUT.md C8.9 rules 1–2):
 * - Defers same-route Home redraws while a press is active until after the click runs,
 *   350 ms after release when no click comes, or 1 s after the press began (whichever is first).
 * - Once the browser takes a touch over for a scroll, holds redraws until the finger lifts
 *   and the scroll comes to rest (`scrollend` where supported, else 150 ms without a scroll
 *   event), bounded by 10 s.
 * - Remembers the button element at real pointerdown (never synthetic mousedown) so an answer
 *   is only sent when the press began on that exact same button element.
 */

export type HoldClock = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type RedrawHoldOptions = {
  maxHoldMs?: number;
  maxScrollHoldMs?: number;
  postReleaseMs?: number;
  scrollRestMs?: number;
  hasScrollEnd?: boolean;
  isActive: () => boolean;
  clock?: HoldClock;
};

const DEFAULT_CLOCK: HoldClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type HoldMode = "idle" | "press" | "scroll-down" | "scroll-settling";

export class RedrawHold {
  private readonly maxHoldMs: number;
  private readonly maxScrollHoldMs: number;
  private readonly postReleaseMs: number;
  private readonly scrollRestMs: number;
  private readonly hasScrollEnd: boolean;
  private readonly isActive: () => boolean;
  private readonly clock: HoldClock;
  private mode: HoldMode = "idle";
  private sawScroll = false;
  private scrollEndedWhileDown = false;
  private readonly pending = new Map<string, () => void>();
  private releaseTimer: unknown = undefined;
  private restTimer: unknown = undefined;
  private maxTimer: unknown = undefined;

  constructor(opts: RedrawHoldOptions) {
    this.maxHoldMs = opts.maxHoldMs ?? 1000;
    this.maxScrollHoldMs = opts.maxScrollHoldMs ?? 10_000;
    this.postReleaseMs = opts.postReleaseMs ?? 350;
    this.scrollRestMs = opts.scrollRestMs ?? 150;
    this.hasScrollEnd = opts.hasScrollEnd ?? false;
    this.isActive = opts.isActive;
    this.clock = opts.clock ?? DEFAULT_CLOCK;
  }

  /** Begin holding redraws for an active press, bounded by `maxHoldMs` (1 s). */
  hold(): void {
    this.clearReleaseTimer();
    this.clearRestTimer();
    this.clearMaxTimer();
    this.mode = "press";
    this.sawScroll = false;
    this.scrollEndedWhileDown = false;
    this.maxTimer = this.clock.setTimeout(() => {
      this.maxTimer = undefined;
      this.flushNow();
    }, this.maxHoldMs);
  }

  /**
   * Upgrade or begin holding redraws for a browser-owned touch scroll,
   * bounded by `maxScrollHoldMs` (10 s) until finger lift and scroll rest.
   */
  holdScroll(): void {
    if (this.mode === "scroll-down") return;
    this.clearReleaseTimer();
    this.clearRestTimer();
    if (this.mode !== "scroll-settling") {
      this.clearMaxTimer();
      this.sawScroll = false;
      this.scrollEndedWhileDown = false;
      this.maxTimer = this.clock.setTimeout(() => {
        this.maxTimer = undefined;
        this.flushNow();
      }, this.maxScrollHoldMs);
    }
    this.mode = "scroll-down";
  }

  /** Record scroll movement during a touch scroll or post-lift deceleration. */
  onScroll(): void {
    if (this.mode === "scroll-down") {
      this.sawScroll = true;
      this.scrollEndedWhileDown = false;
      return;
    }
    if (this.mode === "scroll-settling") {
      this.sawScroll = true;
      this.scrollEndedWhileDown = false;
      if (this.restTimer !== undefined || !this.hasScrollEnd) {
        this.scheduleScrollRest();
      }
    }
  }

  /** Finger lifted from a touch scroll: wait until the scroll comes to rest. */
  releaseAfterScroll(): void {
    if (this.mode !== "scroll-down") return;
    this.mode = "scroll-settling";
    if (this.hasScrollEnd && this.sawScroll && !this.scrollEndedWhileDown) {
      // Wait for the browser's `scrollend` event (bounded by the 10 s maxTimer).
      return;
    }
    this.scheduleScrollRest();
  }

  /** Browser reported `scrollend` on a Home scroller. */
  onScrollEnd(): void {
    if (this.mode === "scroll-down") {
      this.scrollEndedWhileDown = true;
      return;
    }
    if (this.mode === "scroll-settling") {
      this.flushNow();
    }
  }

  /** Coalesce by key and check whether each task still applies when the hold ends. */
  defer(flush: () => void, key = "default", isActive = this.isActive): boolean {
    if (this.mode === "idle") return false;
    this.pending.set(key, () => { if (isActive()) flush(); });
    return true;
  }

  /**
   * Release `postReleaseMs` (350 ms) after pointer lift when no click arrives,
   * still bounded by the original `maxHoldMs` (1 s) ceiling from when the press began.
   */
  releaseSoon(): void {
    if (this.mode !== "press") return;
    this.clearReleaseTimer();
    this.releaseTimer = this.clock.setTimeout(() => {
      this.releaseTimer = undefined;
      this.flushNow();
    }, this.postReleaseMs);
  }

  /**
   * Release right after the click's own handlers finish (next macrotask),
   * ending any remaining post-release wait.
   */
  releaseAfterClick(): void {
    if (this.mode !== "press") return;
    this.clearReleaseTimer();
    this.releaseTimer = this.clock.setTimeout(() => {
      this.releaseTimer = undefined;
      this.flushNow();
    }, 0);
  }

  /** Release immediately (contextmenu, non-scroll pointercancel, window blur, hidden page) and flush once if active. */
  releaseNow(): void {
    if (this.mode === "idle") return;
    this.flushNow();
  }

  isHeld(): boolean {
    return this.mode !== "idle";
  }

  isScrollSettling(): boolean {
    return this.mode === "scroll-settling";
  }

  private scheduleScrollRest(): void {
    this.clearRestTimer();
    this.restTimer = this.clock.setTimeout(() => {
      this.restTimer = undefined;
      this.flushNow();
    }, this.scrollRestMs);
  }

  private flushNow(): void {
    this.clearReleaseTimer();
    this.clearRestTimer();
    this.clearMaxTimer();
    this.mode = "idle";
    this.sawScroll = false;
    this.scrollEndedWhileDown = false;
    const tasks = [...this.pending.values()];
    this.pending.clear();
    for (const flush of tasks) flush();
  }

  private clearReleaseTimer(): void {
    if (this.releaseTimer !== undefined) {
      this.clock.clearTimeout(this.releaseTimer);
      this.releaseTimer = undefined;
    }
  }

  private clearRestTimer(): void {
    if (this.restTimer !== undefined) {
      this.clock.clearTimeout(this.restTimer);
      this.restTimer = undefined;
    }
  }

  private clearMaxTimer(): void {
    if (this.maxTimer !== undefined) {
      this.clock.clearTimeout(this.maxTimer);
      this.maxTimer = undefined;
    }
  }
}

export type AskFlightTrackerOptions = {
  settleMs?: number;
  onExpire?: (key: string) => void;
  clock?: HoldClock;
};

/**
 * Tracks in-flight ask answers across Home redraws (LAYOUT.md C8.9 rule 6):
 * - While the POST is in flight, keeps the request busy across any redraw.
 * - Once the send succeeds (`markSent`), stays busy until the request leaves the list
 *   (`syncPresent`) or `settleMs` (5 s) elapses, whichever is first.
 * - A failed send calls `cancel` and gives the buttons back at once.
 */
export class AskFlightTracker {
  private readonly settleMs: number;
  private readonly onExpire: (key: string) => void;
  private readonly clock: HoldClock;
  private readonly entries = new Map<string, { choiceIndex: number; settling: boolean; timer: unknown }>();

  constructor(opts: AskFlightTrackerOptions = {}) {
    this.settleMs = opts.settleMs ?? 5000;
    this.onExpire = opts.onExpire ?? (() => {});
    this.clock = opts.clock ?? DEFAULT_CLOCK;
  }

  start(key: string, choiceIndex: number): void {
    this.cancel(key);
    this.entries.set(key, { choiceIndex, settling: false, timer: undefined });
  }

  get(key: string): number | undefined {
    return this.entries.get(key)?.choiceIndex;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  markSent(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.settling) return;
    entry.settling = true;
    entry.timer = this.clock.setTimeout(() => {
      if (this.entries.get(key) !== entry) return;
      entry.timer = undefined;
      this.entries.delete(key);
      this.onExpire(key);
    }, this.settleMs);
  }

  syncPresent(presentKeys: ReadonlySet<string>): void {
    for (const [key, entry] of this.entries) {
      if (!entry.settling) continue;
      if (!presentKeys.has(key)) {
        if (entry.timer !== undefined) this.clock.clearTimeout(entry.timer);
        this.entries.delete(key);
      }
    }
  }

  /** Clear settling keys under `prefix` that no longer match `activeKey` (for live thread updates). */
  syncPrefix(prefix: string, activeKey: string | null): void {
    for (const [key, entry] of this.entries) {
      if (!entry.settling || !key.startsWith(prefix)) continue;
      if (key !== activeKey) {
        if (entry.timer !== undefined) this.clock.clearTimeout(entry.timer);
        this.entries.delete(key);
      }
    }
  }

  cancel(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.timer !== undefined) this.clock.clearTimeout(entry.timer);
    this.entries.delete(key);
  }
}

export type ChoicePressGuardOptions = {
  clearAfterLiftMs?: number;
  clock?: HoldClock;
};

/**
 * Remembers the button element pressed at real `pointerdown` (never synthetic `mousedown`),
 * binds it atomically to the next `click` event, and only allows a choice button to send
 * when either no pointer press preceded the click (keyboard, screen reader, programmatic)
 * or the press began on that exact same button element (LAYOUT.md C8.9 rule 1).
 */
export class ChoicePressGuard<T> {
  private readonly clearAfterLiftMs: number;
  private readonly clock: HoldClock;
  private seq = 0;
  private current: { id: number; target: T | null; down: boolean; startedAt: number } | null = null;
  private clearTimer: unknown = undefined;
  private readonly clickPress = new WeakMap<object, { target: T | null; startedAt: number }>();

  constructor(opts: ChoicePressGuardOptions = {}) {
    this.clearAfterLiftMs = opts.clearAfterLiftMs ?? 1500;
    this.clock = opts.clock ?? DEFAULT_CLOCK;
  }

  /** Record a real pointerdown target (`null` when pressed outside any button). */
  onPointerDown(target: T | null, now = Date.now()): void {
    this.clearPendingTimer();
    this.current = { id: ++this.seq, target, down: true, startedAt: now };
  }

  /** A blur, cancellation or slide must not turn into a valid delayed click,
   * even if the same button is still mounted when the pointer comes back. */
  cancelPress(): void {
    if (this.current) this.current.target = null;
    this.onPointerUp();
  }

  /** Mark the current press as lifted and expire it if no click arrives. */
  onPointerUp(): void {
    if (!this.current) return;
    this.current.down = false;
    const id = this.current.id;
    this.clearPendingTimer();
    this.clearTimer = this.clock.setTimeout(() => {
      this.clearTimer = undefined;
      if (this.current?.id === id) this.current = null;
    }, this.clearAfterLiftMs);
  }

  /** Drop any lingering lifted press before keyboard activation so Enter/Space sends normally. */
  onKeyDown(): void {
    if (this.current && !this.current.down) {
      this.clearPendingTimer();
      this.current = null;
    }
  }

  /** Capture-phase click hook: binds the remembered press (if any) to `event` and clears `current`. */
  onClickCapture(event: object, isTrusted = true): void {
    if (!this.current) return;
    if (!isTrusted && this.current.down) return;
    const press = this.current;
    this.clearPendingTimer();
    this.current = null;
    this.clickPress.set(event, { target: press.target, startedAt: press.startedAt });
  }

  /**
   * Check whether `button` may act on `event`:
   * - No remembered press before `event`: allowed (`startedAt: null`).
   * - Remembered press matches `button` by identity: allowed.
   * - Remembered press was on another button or no button: blocked.
   */
  checkClick(event: object, button: T): { allowed: boolean; startedAt: number | null } {
    const press = this.clickPress.get(event);
    if (!press) return { allowed: true, startedAt: null };
    return { allowed: press.target === button, startedAt: press.startedAt };
  }

  private clearPendingTimer(): void {
    if (this.clearTimer !== undefined) {
      this.clock.clearTimeout(this.clearTimer);
      this.clearTimer = undefined;
    }
  }
}

export const CHOICE_REST_MS = 500;

export type ChoiceButtonBox = {
  key: string;
  left: number;
  top: number;
  width: number;
  height: number;
};

/** Parse 2D/3D CSS transform translation offsets (`tx`, `ty`) in pixels. */
export function parseTransformOffset(transform: string): { x: number; y: number } {
  if (!transform || transform === "none") return { x: 0, y: 0 };
  const t = transform.trim();
  const m2 = /^matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([-\d.e+]+),\s*([-\d.e+]+)\)$/.exec(t);
  if (m2) return { x: Number(m2[1]) || 0, y: Number(m2[2]) || 0 };
  const m3 = /^matrix3d\((?:[^,]+,){12}\s*([-\d.e+]+),\s*([-\d.e+]+),/.exec(t);
  if (m3) return { x: Number(m3[1]) || 0, y: Number(m3[2]) || 0 };
  return { x: 0, y: 0 };
}

/**
 * Pure check for LAYOUT.md C8.9 rule 3: returns true when a Home redraw places any choice
 * button (`home:req:<key>:ans:<i>`) in a box where that same key was not before.
 * The first draw of Home (`before === null`) starts no rest.
 */
export function didChoiceButtonsMove(
  before: readonly ChoiceButtonBox[] | null,
  after: readonly ChoiceButtonBox[],
  tolerancePx = 2,
): boolean {
  if (before === null || after.length === 0) return false;
  const prevByKey = new Map<string, ChoiceButtonBox>();
  for (const box of before) {
    prevByKey.set(box.key, box);
  }
  for (const box of after) {
    const prev = prevByKey.get(box.key);
    if (!prev) return true;
    if (
      Math.abs(box.left - prev.left) > tolerancePx
      || Math.abs(box.top - prev.top) > tolerancePx
      || Math.abs(box.width - prev.width) > tolerancePx
      || Math.abs(box.height - prev.height) > tolerancePx
    ) {
      return true;
    }
  }
  return false;
}
