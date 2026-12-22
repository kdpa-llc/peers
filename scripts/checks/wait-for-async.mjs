// Playwright's waitForFunction tests the predicate result before awaiting it.
// A promise is truthy even when it resolves to false, so poll from Node instead.
import { setTimeout as delay } from "node:timers/promises";

export async function waitForAsync(page, predicate, arg, description, timeout = 30_000) {
  const deadline = performance.now() + timeout;
  const error = new Error(`Timed out after ${timeout} ms waiting for ${description}`);
  let timer;

  const poll = async () => {
    while (performance.now() < deadline) {
      let result;
      try {
        result = await page.evaluate(predicate, arg);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`Error while waiting for ${description}: ${message}`, { cause });
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      if (result) return;
      await delay(Math.min(50, remaining));
    }
    throw error;
  };

  try {
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(error), timeout);
    });
    await Promise.race([poll(), limit]);
  } finally {
    clearTimeout(timer);
  }
}
