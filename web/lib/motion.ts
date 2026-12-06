const FINISH_MARGIN_MS = 50;

type Motion = {
  finished: Promise<unknown>;
  effect: { getComputedTiming: () => { endTime?: unknown } } | null;
};

/** Finish when the captured motions settle (including cancellation) or their time runs out. */
export function finishAfterMotion(
  motions: readonly Motion[],
  finish: () => void,
  watchResume?: (checkDeadline: () => void) => () => void,
): () => void {
  const duration = Math.max(0, ...motions.map((motion) => {
    const end = motion.effect?.getComputedTiming().endTime;
    return typeof end === "number" && Number.isFinite(end) ? end : 0;
  }));
  const delay = duration + FINISH_MARGIN_MS;
  const deadline = performance.now() + delay;
  let pending = true;
  const clear = (): void => {
    pending = false;
    clearTimeout(timer);
    stopWatching?.();
  };
  const done = (): void => {
    if (!pending) return;
    clear();
    finish();
  };
  const timer = setTimeout(done, delay);
  const stopWatching = watchResume?.(() => {
    if (performance.now() >= deadline) done();
  });
  void Promise.allSettled(motions.map((motion) => motion.finished)).then(done);
  return clear;
}
