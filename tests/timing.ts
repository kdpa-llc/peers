import { setTimeout as delay } from "node:timers/promises";

const WATCHDOG_MS = 30_000;

/** Retry a slow sample so an occasional scheduling stall does not decide a benchmark. */
export async function bestElapsed(
  budgetMs: number,
  sample: (trial: number) => number | Promise<number>,
): Promise<number> {
  let best = Infinity;
  for (let trial = 0; trial < 5; trial++) {
    best = Math.min(best, await sample(trial));
    if (best < budgetMs) break;
  }
  return best;
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** Bound a genuine hang without requiring a healthy operation to run on a tight schedule. */
export async function within<T>(promise: Promise<T>, message: string, timeoutMs = WATCHDOG_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${message} (limit ${timeoutMs} ms)`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Assert elapsed time even if the operation blocks the event loop past its deadline. */
export async function promptly(work: () => Promise<unknown>, message: string, budgetMs: number): Promise<void> {
  const start = performance.now();
  await within(work(), message, budgetMs);
  const elapsed = performance.now() - start;
  if (elapsed >= budgetMs) throw new Error(`${message} (took ${elapsed.toFixed(1)} ms, limit ${budgetMs} ms)`);
}

export async function waitUntil(ready: () => boolean, message: string, timeoutMs = WATCHDOG_MS): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs);
  while (!ready()) {
    try {
      await delay(25, undefined, { signal });
    } catch (error) {
      throw new Error(message, { cause: error });
    }
  }
}
