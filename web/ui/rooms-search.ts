/**
 * Rooms search trial: the result row, the no-result state, the path check that runs
 * before a result opens, the small trail on a page opened from search ("2 of 6 · Next",
 * "Results"), and Browser Back from an opened result to the list it came from.
 * The command bar in palette.ts owns the list; this file owns how it reads.
 */
import { ownerOfPath } from "../lib/agents.ts";
import { api } from "../lib/api.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import {
  checkPath, clearTrail, currentTrail, folderLabel, forgetSearches, moveTrail, onTrail, relocateTask, rememberSearch,
  takeSearch, trailPlace, trailPosition, type SearchSnapshot, type TrailEntry,
} from "../lib/rooms-search.ts";
import { taskClosedHeading, taskClosedHeadingLabel, taskRef } from "../lib/tasks.ts";
import { allFiles, encodeRoutePath, go, store } from "../state.ts";
import type { PageVersionsResponse } from "../types.ts";
import { crew } from "./crew.ts";
import { deletedTimePhrase } from "./deleted.ts";
import { scrollToLine } from "./page.ts";

export const roomsSearch = (): boolean => roomsEnabled("search");

/** Display names for the command bar's groups in the trial. */
export const ROOMS_GROUP_LABEL: Record<string, string> = { Actions: "Do" };

/** The agent face that owns a path, small, for the second line of a row. */
function ownerFace(path: string): HTMLElement | null {
  const s = store.get();
  const id = ownerOfPath(path, s.owners, s.bots);
  const bot = id ? s.bots.find((b) => b.id === id) : undefined;
  if (!bot || bot.kind === "vault") return null;
  return crew(bot, 18);
}

/**
 * Two-line row text: the title (with the query in bold), an optional folder that tells a repeated
 * title apart, and a second line with the owning agent's face and the real folder path.
 */
export function rowText(opts: {
  title: Node | string;
  dup?: string;
  meta: (Node | string | null)[];
  path?: string;
  status?: RowStatus;
}): HTMLElement {
  const face = opts.path && !opts.status ? ownerFace(opts.path) : null;
  return h("span", { class: ["rs-text", opts.status && `is-${opts.status}`] },
    h("span", { class: "rs-title" }, opts.title, opts.dup ? h("span", { class: "rs-dup" }, opts.dup) : null),
    h("span", { class: "rs-meta" }, face, ...opts.meta.filter((m) => m !== null && m !== "")));
}

export type RowStatus = "elsewhere" | "missing" | "checking" | "deleted" | "changed";

export function folderMeta(folder: string): HTMLElement {
  return h("span", { class: "rs-path", title: folderLabel(folder) }, folderLabel(folder));
}

const SEARCHED: Record<string, string> = {
  all: "Titles, text, file names and open tasks were searched.",
  notes: "Note titles and text were searched.",
  files: "File names and text were searched.",
  tasks: "Open tasks were searched.",
  team: "Agent names were searched.",
};

/** Shown in place of hits when the searched kinds all came back empty; says what was searched. */
export function noResults(query: string, filter = "all", scope = ""): HTMLElement {
  return h("div", { class: "rs-empty", role: "status" },
    h("span", { class: "rs-empty-mark", "aria-hidden": "true" }, icon("search", 22)),
    h("p", { class: "rs-empty-title" }, `Nothing found for “${query}”`),
    h("p", { class: "rs-empty-sub" }, SEARCHED[filter] ?? SEARCHED.all!, scope ? ` ${scope}` : ""));
}

/** A quiet line under the task hits when not every open task was searched. */
export function scopeLine(text: string): HTMLElement {
  return h("p", { class: "rs-hint rs-scope", role: "note" }, text);
}

/** Second line of a task hit: its optional short TID reference, state, closed-heading context, file and real line number. */
export function taskMeta(
  task: { path: string; line: number; todo?: string; level?: number; done?: boolean; properties?: Record<string, string>; closed_heading?: string },
  fileTitle: string,
  folder: string,
): (Node | string)[] {
  const ref = taskRef(task);
  const closedHeading = taskClosedHeading(task);
  const closedLabel = taskClosedHeadingLabel(task);
  const state = task.todo ? task.todo : task.done ? "Done" : "Open";
  return [
    ...(ref ? [h("span", { class: "rs-task-ref", title: `Task reference ${ref}` }, ref)] : []),
    h("span", { class: "rs-task-state" }, state),
    ...(closedLabel
      ? [h("span", {
          class: "rs-task-closed",
          title: `Unchecked checkbox under a ${closedHeading} Org heading`,
        }, closedLabel)]
      : []),
    // The line number leads, so it survives when a long file name is cut short.
    h("span", { class: "rs-task-where" }, `Line ${task.line} · ${fileTitle}`),
    folderMeta(folder),
  ];
}

/** No query yet and nothing opened in this browser. */
export function noRecents(): HTMLElement {
  return h("p", { class: "rs-hint" }, "Pages you open appear here.");
}

/** Quiet line at the end of the list while text inside pages is still being searched. */
export function searchingLine(): HTMLElement {
  return h("p", { class: "rs-hint rs-searching", role: "status" }, "Searching inside pages…");
}

export type PathOutcome =
  | { state: "present"; path: string }
  | { state: "elsewhere"; path: string }
  | { state: "deleted"; path: string; line: string }
  | { state: "missing" };

/**
 * Resolve a result's path before opening it: present, deleted with kept versions, a single file
 * of the same name somewhere else (offered as that, not as "moved"), or gone. Never guesses
 * between several candidates.
 */
export async function resolveResultPath(path: string): Promise<PathOutcome> {
  const check = checkPath(path, allFiles());
  if (check.state === "present") return { state: "present", path };
  try {
    const res = await api.get<PageVersionsResponse>(`/api/file/versions?path=${encodeURIComponent(path)}`);
    if (res.deleted && res.versions.length > 0) {
      const who = (res.deleted_by_name ?? "").trim();
      const by = who && who !== "external" ? ` by ${who === "you" ? "you" : who}` : "";
      return { state: "deleted", path, line: `Deleted ${deletedTimePhrase(res.deleted_at)}${by} · open to bring it back` };
    }
  } catch { /* fall through */ }
  if (check.state === "elsewhere" && checkPath(check.path, allFiles()).state === "present") return { state: "elsewhere", path: check.path };
  return { state: "missing" };
}

/** Row text for a file that is not at its path, while a file of the same name is elsewhere. */
export function elsewhereMeta(path: string): (Node | string)[] {
  const folder = path.split("/").slice(0, -1).join("/");
  return ["Not at this path now · a file with this name is in ", folderMeta(folder)];
}

/** Open a result: the page, and its matching line when there is one. */
export function openResult(path: string, line?: number): void {
  go({ view: "page", path });
  if (typeof line === "number" && line > 0) scrollToLine(path, line);
}

// ------------------------------------------------------------------ the trail on an opened result

export type ReopenRequest = {
  query: string; hidden: boolean; focusKey: string; filter?: string; offset?: number | null; recent?: readonly string[];
};
type TrailDeps = { openResults: (req: ReopenRequest) => void; isOpen: () => boolean };
let trailDeps: TrailDeps | null = null;
let trailEl: HTMLElement | null = null;
let paneObserver: ResizeObserver | null = null;
let observedPane: Element | null = null;

/** Mount once: the trail follows the route and the remembered list; Back reopens a list. */
export function installSearchTrail(deps: TrailDeps): void {
  trailDeps = deps;
  if (trailEl) return;
  trailEl = h("nav", { class: "rs-trail hidden", "aria-label": "Search results" });
  document.body.append(trailEl);
  store.on(["route", "page", "deletedPage", "layoutTick", "duo", "screen"], () => renderTrail());
  store.on(["needsPairing"], (s) => {
    if (!s.needsPairing) return;
    // Signed out: nothing from this person's searches may come back.
    forgetSearches();
    clearTrail();
  });
  onTrail(() => renderTrail());
  addEventListener("resize", () => placeTrail());
  visualViewport?.addEventListener("resize", () => placeTrail());
  addEventListener("popstate", onPopState);
  if (typeof ResizeObserver === "function") paneObserver = new ResizeObserver(() => placeTrail());
  renderTrail();
}

/**
 * Before a result opens: mark the current history entry with an opaque key for this list, so
 * Browser Back reopens it. Skipped when the result is the page already shown (no new entry).
 */
export function markBackToResults(path: string, snap: SearchSnapshot): void {
  if (location.hash === `#/p/${encodeRoutePath(path)}`) return;
  history.replaceState({ ...(history.state ?? {}), roomsSearch: rememberSearch(snap) }, "");
}

function onPopState(): void {
  const key = history.state?.roomsSearch;
  if (!key) return;
  const snap = takeSearch(key);
  // Used once: Forward and Back again pass through this entry without reopening it.
  const { roomsSearch: _gone, ...rest } = history.state ?? {};
  history.replaceState(Object.keys(rest).length ? rest : null, "");
  if (!snap || !trailDeps || !roomsSearch() || store.get().needsPairing) return;
  // The route change (hashchange) lands first; the list opens over the page it returns to.
  setTimeout(() => {
    if (!trailDeps || trailDeps.isOpen() || store.get().needsPairing) return;
    trailDeps.openResults({ ...snap });
  }, 0);
}

function onTrailPath(entry: TrailEntry | undefined): boolean {
  const route = store.get().route;
  return Boolean(entry && route.view === "page" && route.path === entry.path);
}

async function goTo(index: number): Promise<void> {
  const t = currentTrail();
  const entry = t?.entries[index];
  if (!t || !entry || !trailDeps) return;
  const outcome = await resolveResultPath(entry.path);
  if (currentTrail() !== t) return;
  if (outcome.state === "present") {
    // A task hit opens at its line only while that task is still open there.
    const where = entry.id ? relocateTask({ path: entry.path, line: entry.line ?? 0, title: entry.title, ...entry.taskVersion }, store.get().tasks?.tasks ?? null) : null;
    if (!where || where.state !== "gone") {
      moveTrail(index);
      openResult(entry.path, where?.state === "line" ? where.line : entry.line);
      return;
    }
  }
  // Something changed since the search: show it in the list it came from instead of guessing.
  // A file of the same name elsewhere is shown as that in its row; the person decides.
  moveTrail(index);
  trailDeps.openResults({ query: t.query, hidden: t.hidden, focusKey: entry.key, filter: t.filter, recent: t.recent });
}

function renderTrail(): void {
  if (!trailEl) return;
  const t = currentTrail();
  const entry = t?.entries[t.index];
  if (!t || !roomsSearch() || !onTrailPath(entry)) {
    trailEl.classList.add("hidden");
    replace(trailEl);
    setRoom(0);
    return;
  }
  const pos = trailPosition(t);
  const back = h("button", {
    type: "button",
    class: "rs-trail-back",
    "aria-label": `Back to results for ${t.query}`,
    onclick: () => trailDeps?.openResults({ query: t.query, hidden: t.hidden, focusKey: entry!.key, filter: t.filter, recent: t.recent }),
  }, icon("search", 15), h("span", { class: "rs-trail-q" }, `“${t.query}”`), h("span", { class: "rs-trail-pos" }, pos.label));
  const next = pos.next
    ? h("button", {
        type: "button",
        class: "rs-trail-next",
        "aria-label": `Next result: ${pos.next.title}`,
        title: pos.next.title,
        onclick: () => void goTo(t.index + 1),
      }, h("span", { class: "rs-trail-label" }, "Next"), h("span", { class: "rs-trail-title" }, pos.next.title), h("span", { "aria-hidden": "true" }, "›"))
    : h("span", { class: "rs-trail-end" }, "Last result");
  const prev = pos.previous
    ? h("button", {
        type: "button",
        class: "rs-trail-prev",
        "aria-label": `Previous result: ${pos.previous.title}`,
        title: pos.previous.title,
        onclick: () => void goTo(t.index - 1),
      }, h("span", { "aria-hidden": "true" }, "‹"))
    : null;
  const dismiss = h("button", {
    type: "button",
    class: "rs-trail-close",
    "aria-label": "Close search trail",
    onclick: () => clearTrail(),
  }, icon("x", 14));
  replace(trailEl, back, prev, next, dismiss);
  trailEl.classList.remove("hidden");
  placeTrail();
}

/** Room at the end of the reading pane, so its last line and controls scroll clear of the trail. */
function setRoom(px: number): void {
  const root = document.documentElement;
  if (px > 0) {
    root.dataset.rsTrail = "";
    root.style.setProperty("--rs-trail-room", `${Math.ceil(px)}px`);
  } else {
    delete root.dataset.rsTrail;
    root.style.removeProperty("--rs-trail-room");
  }
}

/**
 * Keep the trail inside the visible part of the page it belongs to: above the reading pane's
 * bottom edge (so bars under the pane stay clear), above the keyboard, never across a chat pane
 * or a Duo hinge side, and with matching room at the end of the pane's scroll.
 */
function placeTrail(): void {
  if (!trailEl || trailEl.classList.contains("hidden")) return;
  const pane = [...document.querySelectorAll<HTMLElement>(".page-pane .page-scroll")].find((el) => el.getClientRects().length > 0) ?? null;
  if (pane !== observedPane) {
    if (observedPane) paneObserver?.unobserve(observedPane);
    if (pane) paneObserver?.observe(pane);
    observedPane = pane;
  }
  const vv = visualViewport;
  const view = vv
    ? { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height }
    : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const place = trailPlace(pane ? pane.getBoundingClientRect() : null, view, innerHeight);
  if (!place) {
    trailEl.classList.add("is-cramped");
    setRoom(0);
    return;
  }
  trailEl.classList.remove("is-cramped");
  trailEl.style.setProperty("--rs-trail-x", `${place.x}px`);
  trailEl.style.setProperty("--rs-trail-bottom", `${place.bottom}px`);
  trailEl.style.setProperty("--rs-trail-max", `${place.maxWidth}px`);
  const paneBottom = pane ? Math.min(pane.getBoundingClientRect().bottom, view.bottom) : view.bottom;
  const trailTop = trailEl.getBoundingClientRect().top;
  setRoom(pane ? Math.max(0, paneBottom - trailTop + 8) : 0);
}
