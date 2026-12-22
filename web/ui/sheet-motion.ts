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

const sheetHolds = new WeakMap<HTMLElement, { count: number; previous: boolean }>();

/** A body-level sheet covers the entire app, including the rail. Leave each pane's own
 * drawer/peek state intact, even when its layout changes or two sheets trade places. */
export function holdSheetBackground(sheet: HTMLElement): () => void {
  // Keyboard activation can dispatch a click to the old focus target before
  // the browser applies inert to its descendants, even on the next keydown.
  sheet.addEventListener("click", (event) => {
    if (sheet.inert || !sheet.isConnected) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  const app = document.querySelector<HTMLElement>('[data-peers-app="1"]');
  if (!app) return () => {};
  const hold = sheetHolds.get(app) ?? { count: 0, previous: app.inert };
  sheetHolds.set(app, hold);
  hold.count++;
  app.inert = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--hold.count) return;
    app.inert = hold.previous;
    sheetHolds.delete(app);
  };
}

/** Move focus off the action synchronously, before the next input event. */
export function deactivateSheet(sheet: HTMLElement): void {
  const active = document.activeElement;
  sheet.inert = true;
  if (active instanceof HTMLElement && sheet.contains(active)) active.blur();
}
