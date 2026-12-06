import { finishAfterMotion } from "../lib/motion.ts";

/** Capture the exit after applying its styles. A reversal can cancel the old enter transition. */
export function finishAfterSheetExit(pane: HTMLElement, veil: HTMLElement, finish: () => void): () => void {
  const exit = pane.getAnimations().filter((animation) =>
    animation instanceof CSSTransition && ["transform", "opacity"].includes(animation.transitionProperty));
  const motions = exit.length ? exit : veil.getAnimations().filter((animation) =>
    animation instanceof CSSTransition && animation.transitionProperty === "opacity");
  return finishAfterMotion(motions, finish, (checkDeadline) => {
    const onVisible = (): void => { if (!document.hidden) checkDeadline(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  });
}
