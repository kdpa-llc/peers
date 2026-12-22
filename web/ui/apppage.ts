/**
 * Middle pane for an app (ADR 0006): the app in a sandboxed frame with an opaque origin, a
 * header that says what it can read and reach, and the owner's answer to what it asks for.
 *
 * The frame loads by URL from a capability path the API mints for this device. It never gets
 * `allow-same-origin`, and the page builds no HTML from it (CONTRACT_TESTS #3, #6). It can only
 * ask, through postMessage, to open a vault page or to send its folder's agent a message, which
 * the owner confirms here.
 */
import { sameAnnotationPlace } from "../../src/vault/annotation-place.ts";
import { CARD_ID, ownsComment, pinOpensDraft } from "../lib/comment-places.ts";
import { levelFor } from "../lib/agents.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { openReviewedTask } from "./rooms-tasks.ts";
import { spaceLocation } from "../lib/space-location.ts";
import { h, watchKeyboard, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { api, newKey } from "../lib/api.ts";
import {
  botById, currentCommentTools, currentPlaceBot, fail, go, isCompanionOpen, isOrdinaryMode, isPhoneTabMode, loadTasks, selectBot, sendMessage, showChat, store, toast,
} from "../state.ts";
import type { AppOpen, AppServerInfo, Note, PageData, Quote, SpaceCard, Target } from "../types.ts";
import { closeComment, deleteComment, handleCommentShortcut, handleFrameSelection, matchingCommentDraft, openComment } from "./comments.ts";
import { activeCommentPath, onCommentDraftsChanged, pendingCommentDrafts, type CommentDraft } from "./comment-drafts.ts";
import { openPageCommentsAt } from "./bot.ts";
import { pageComments } from "./comment-places.ts";
import { confirmDialog, openModal, skeletonLines, withButtonLoading } from "./common.ts";
import { readKeyboardViewport } from "../lib/viewport.ts";
import { mountSpaceHead } from "./spacehead.ts";
import { cancelPageJump, scrollToLine } from "./page.ts";

const SANDBOX = "allow-scripts allow-forms allow-modals allow-downloads";

type FrameContext = { path: string; owner: string; name: string; ready?: boolean; spaceTools?: boolean; pinStates?: boolean;
  pinTaps?: Map<string, number>; inkSignature?: string };
/** Frames this page made, by their window: messages from anything else are ignored. */
const frames = new WeakMap<Window, FrameContext>();
let listening = false;
let asking = false;
/** The app on screen, so changes to its files reload it. */
let current: { path: string; root: string; view: HTMLElement; frame: HTMLIFrameElement; reload: () => void;
  onReady?: () => void; whole?: HTMLButtonElement } | undefined;
let currentAppInfo: { path: string; name: string; root: string; reads: string[]; network: string[] } | null = null;
let reloadTimer: number | undefined;
let loadSeq = 0;
/** What the app may read and reach, and its controls: shown in the page header, next to its name. */
export const appHeaderSlot = h("span", { class: "app-head" });

function isSpacePage(page: PageData): boolean {
  const s = store.get();
  return page.kind === "app" && levelFor(s.route, page, s.bots)?.level === "space";
}

export function showAppPermissions(page: PageData): void {
  const info = currentAppInfo?.path === page.path ? currentAppInfo : null;
  if (!info) {
    toast("Permissions are still loading");
    return;
  }
  const readPaths = [info.root || "the vault", ...info.reads];
  const readsSummary = info.reads.length
    ? `Reads its folder and ${info.reads.length} more`
    : "Reads its folder";
  const netSummary = info.network.length
    ? `Online: ${info.network.map(host).join(", ")}`
    : "No internet access";
  openModal((close) => h("div", { class: "app-perms" },
    h("h3", null, `${info.name}: permissions`),
    h("p", { class: "sub" }, `${readsSummary} · ${netSummary}`),
    h("div", { class: "field" },
      h("span", { class: "label" }, "Can read"),
      h("ul", { class: "perm-list" }, readPaths.map((p) => h("li", null, h("code", null, p))))),
    h("div", { class: "field" },
      h("span", { class: "label" }, "Network"),
      h("p", { class: "muted", style: { margin: "0" } }, info.network.length ? info.network.join(", ") : "No internet access.")),
    h("div", { class: "actions" },
      h("button", { type: "button", class: "btn primary", onclick: close }, "Close")),
  ), { label: `${info.name} permissions` });
}

export function renderApp(page: PageData): Node {
  listen();
  clearTimeout(reloadTimer);
  reloadTimer = undefined;
  currentAppInfo = null;
  const isSpace = isSpacePage(page);
  const chips = h("span", { class: "app-chips" });
  const actions = h("span", { class: "app-actions" });
  if (isSpace) {
    const spaceHead = mountSpaceHead(page);
    if (appHeaderSlot.childNodes.length !== 1 || appHeaderSlot.firstChild !== spaceHead) {
      replace(appHeaderSlot, spaceHead);
    }
  } else {
    replace(appHeaderSlot, chips, actions, mountSpaceHead(page));
  }
  const ask = h("div", { class: "app-ask hidden", role: "status" });
  const frame = h("iframe", {
    class: "app-frame", title: page.path, sandbox: SANDBOX, referrerpolicy: "no-referrer", allow: "",
  }) as HTMLIFrameElement;
  // A link inside the app opens its next page without the address that carried the theme.
  let shownOnce = false;
  frame.addEventListener("load", () => {
    if (shownOnce) frame.contentWindow?.postMessage({ peers: 1, type: "theme", ...frameLook() }, "*");
    shownOnce = true;
  });
  const stage = h("div", { class: "app-stage" }, frame);
  const view = h("div", { class: "app-view", dataset: { app: page.path } }, ask, stage);
  const whole = isSpace ? h("button", {
    type: "button", class: "app-whole-space hidden", "aria-label": "Comment on the whole space",
    onclick: (event: MouseEvent) => {
      const s = store.get();
      if (current?.frame !== frame || s.tool !== "point" || !s.space?.kitless || s.page?.path !== page.path) return;
      const box = frame.getBoundingClientRect();
      openSpaceDraft(s.page, frame, "select", { label: "Whole space" },
        { x: event.detail ? event.clientX - box.left : box.width / 2,
          y: event.detail ? event.clientY - box.top : box.height / 2, w: 1, h: 1 });
    },
  }) as HTMLButtonElement : undefined;
  if (whole) stage.append(whole);
  let activeOverlay: HTMLElement | undefined;
  let activeSafetyTimer: number | undefined;

  const clearOverlayNow = (): void => {
    clearTimeout(activeSafetyTimer);
    activeSafetyTimer = undefined;
    activeOverlay?.remove();
    activeOverlay = undefined;
    if (current?.view === view) current.onReady = undefined;
  };

  const showOverlay = (): () => void => {
    clearOverlayNow();
    const label = isSpace ? "Opening space…" : "Loading app…";
    const overlay = h("div", { class: "app-loading", role: "status", "aria-label": isSpace ? "Opening space" : "Loading app" },
      h("div", { class: "progress-bar", "aria-hidden": "true" }),
      h("div", { class: "app-loading-body" },
        h("p", { class: "app-loading-label" }, h("span", { class: "shimmer-text" }, label)),
        h("div", { class: "app-loading-cards", "aria-hidden": "true" },
          h("div", { class: "card app-loading-card" },
            skeletonLines(["70%", "95%", "58%"], { compact: true, title: true })),
          h("div", { class: "card app-loading-card" },
            skeletonLines(["82%", "64%", "90%"], { compact: true, title: true })))));
    stage.append(overlay);
    activeOverlay = overlay;
    let dismissed = false;
    const dismiss = (): void => {
      if (dismissed) return;
      dismissed = true;
      if (activeOverlay === overlay) {
        clearTimeout(activeSafetyTimer);
        activeSafetyTimer = undefined;
        activeOverlay = undefined;
        if (current?.view === view) current.onReady = undefined;
      }
      if (!overlay.isConnected) return;
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        overlay.remove();
        return;
      }
      overlay.classList.add("done");
      const removeOverlay = (): void => {
        overlay.removeEventListener("transitionend", onEnd);
        clearTimeout(fallbackTimer);
        overlay.remove();
      };
      const onEnd = (e: TransitionEvent): void => {
        if (e.target !== overlay || e.propertyName !== "opacity") return;
        removeOverlay();
      };
      const fallbackTimer = window.setTimeout(removeOverlay, 300);
      overlay.addEventListener("transitionend", onEnd);
    };
    activeSafetyTimer = window.setTimeout(dismiss, 4000);
    if (current?.view === view) current.onReady = dismiss;
    return dismiss;
  };

  const load = async (): Promise<void> => {
    const seq = ++loadSeq;
    if (current?.view !== view || seq !== loadSeq) return;
    const dismissLoading = showOverlay();
    delete view.dataset.spaceCards;
    // A live update of the same space can arrive while the owner is picking a card.
    // Navigation already clears commenting. Restore it in the new frame when the kit is ready.
    store.set({ trail: null });
    let opened: AppOpen;
    try {
      opened = await api.post<AppOpen>("/api/apps/open", { path: page.path });
    } catch (err) {
      clearOverlayNow();
      if (current?.view !== view || seq !== loadSeq) return;
      if (isSpace) store.set({ tool: "read", space: null });
      replace(view, h("div", { class: "today" }, h("h1", null, "This app can't open"),
        h("p", { class: "sub" }, err instanceof Error ? err.message : String(err))));
      return;
    }
    if (current?.view !== view || seq !== loadSeq) {
      clearOverlayNow();
      return;
    }
    const app = opened.app;
    currentAppInfo = { path: page.path, name: app.name, root: app.root, reads: app.reads, network: app.network };
    const serverChip = h("button", { type: "button", class: "app-chip server hidden" }) as HTMLButtonElement;
    const ctx: FrameContext = { path: page.path, owner: opened.owner, name: app.name };
    if (current?.path === page.path) current.root = app.root;
    if (!isSpace) {
      replace(chips,
        h("span", { class: "app-chip app-chip-reads", title: [app.root || "the vault", ...app.reads].join("\n") },
          icon("eye", 12), app.reads.length ? `Reads its folder and ${app.reads.length} more` : "Reads its folder"),
        h("span", { class: ["app-chip", "app-chip-net", app.network.length ? "online" : "offline"], title: app.network.join("\n") || "It cannot reach the internet" },
          icon(app.network.length ? "link" : "lock", 12), app.network.length ? `Online: ${app.network.map(host).join(", ")}` : "No internet access"),
        serverChip);
      if (app.server?.allowed) {
        showServerState(serverChip, app.server);
        serverChip.onclick = () => showServer(app.root, app.name, () => void load());
        void followServer(serverChip, app.root, view);
      }
      replace(actions,
        h("button", { type: "button", class: "icon-btn", title: "Reload the app", "aria-label": "Reload the app", onclick: () => void load() }, icon("refresh", 15)),
        app.network.length || app.server?.allowed ? h("button", {
          type: "button",
          class: "icon-btn", title: "Take back what it was allowed", "aria-label": "Take back what it was allowed",
          onclick: async () => {
            const what = [app.network.length ? `reaching ${app.network.join(", ")}` : "", app.server?.allowed ? "running its server" : ""].filter(Boolean).join(" and ");
            if (!await confirmDialog("Take back what this app was allowed?", `${app.name} will stop ${what} until you allow it again.`, "Take back")) return;
            try { await api.post("/api/apps/revoke", { root: app.root }); await load(); } catch (err) { fail(err); }
          },
        }, icon("lock", 15)) : null);
    }
    const asksServer = !!app.server?.asks;
    if (app.asks.length || asksServer) {
      ask.classList.remove("hidden");
      const wants = [
        app.asks.length ? `to reach ${app.asks.join(", ")}` : "",
        asksServer ? `to run its server (${app.server!.file}) in a sandbox on the computer running Peers, with internet access` : "",
      ].filter(Boolean).join(", and ");
      const allowBtn = h("button", {
        type: "button",
        class: "btn primary",
        onclick: () => void withButtonLoading(allowBtn, async () => {
          try {
            await api.post("/api/apps/grant", { root: app.root, network: [...app.network, ...app.asks], server: asksServer || !!app.server?.allowed });
            await load();
          } catch (err) { fail(err); }
        }, "Allowing…"),
      }, "Allow") as HTMLButtonElement;
      replace(ask,
        icon("alert", 14),
        h("span", null, `${app.name} asks ${wants}. It can send what it reads${asksServer ? " and store data in its folder" : " there"}.`),
        allowBtn);
    } else {
      ask.classList.add("hidden");
      replace(ask);
    }
    const register = (): void => { if (frame.contentWindow) frames.set(frame.contentWindow, ctx); };
    frame.addEventListener("load", () => {
      register();
      if (seq === loadSeq) {
        dismissLoading();
        syncSpaceDockInset();
        // A kit can announce readiness before load or in its load handler.
        if (isSpace) setTimeout(() => {
          if (seq !== loadSeq || current?.frame !== frame || ctx.ready) return;
          const tool = store.get().tool;
          store.set({ space: { path: page.path, cards: [], status: "", kitless: true },
            ...(tool !== "read" && tool !== "point" ? { tool: "point" as const } : {}) });
        }, 0);
      }
    }, { once: true });
    const { theme, look } = frameLook();
    frame.src = `${opened.url}#theme=${theme}${look ? "&look=" + look : ""}`;
    register();
  };
  current = { path: page.path, root: "", view, frame, whole, reload: () => void load() };
  void load();
  return view;
}

/** Changes to the app's own files (not its data/ folder) reload it. */
export function appFilesChanged(paths: string[]): void {
  const c = current;
  if (!c || store.get().page?.path !== c.path || paths.includes(c.path)) return;
  const inside = (p: string): boolean => (c.root === "" || p.startsWith(`${c.root}/`)) && !p.startsWith(c.root ? `${c.root}/data/` : "data/");
  if (!paths.some(inside)) return;
  clearTimeout(reloadTimer);
  reloadTimer = window.setTimeout(() => {
    reloadTimer = undefined;
    if (current === c && store.get().page?.path === c.path) c.reload();
  }, 300);
}

function showServerState(chip: HTMLElement, s: Pick<AppServerInfo, "state" | "message"> & { file?: string }): void {
  chip.className = `app-chip server ${s.state}`;
  chip.title = s.message ?? "Show its output";
  if (s.state === "starting") {
    replace(
      chip,
      h("span", { class: "spinner", "aria-hidden": "true" }),
      h("span", { class: "shimmer-text" }, serverLabel(s)),
    );
    return;
  }
  replace(chip, icon("zap", 12), serverLabel(s));
}

/** While the server starts, follow it until it runs or stops (the chip is drawn before it is up). */
async function followServer(chip: HTMLElement, root: string, view: HTMLElement): Promise<void> {
  for (let i = 0; i < 40 && view.isConnected && chip.isConnected; i++) {
    await new Promise((ok) => setTimeout(ok, i < 10 ? 500 : 1500));
    try {
      const s = await api.get<AppServerInfo>(`/api/apps/server?root=${encodeURIComponent(root)}`);
      showServerState(chip, s);
      if (s.state !== "starting" && s.state !== "stopped") return;
    } catch {
      return;
    }
  }
}

function serverLabel(s: Pick<AppServerInfo, "state">): string {
  return s.state === "running" ? "Server running" : s.state === "starting" ? "Server starting"
    : s.state === "crashed" ? "Server stopped with an error" : s.state === "unavailable" ? "Server unavailable here" : "Server idle";
}

/** The server's state and recent output, with Restart and Stop. */
function showServer(root: string, name: string, reload: () => void): void {
  openModal((close) => {
    const state = h("div", { class: "server-state" },
      skeletonLines(["55%", "85%", "70%"], { compact: true, label: "Loading server output" }));
    const log = h("pre", { class: "app-log" });
    const refresh = async (): Promise<void> => {
      try {
        const s = await api.get<AppServerInfo & { log: string; log_file: string }>(`/api/apps/server?root=${encodeURIComponent(root)}`);
        replace(state, h("p", { class: "sub" }, `${serverLabel(s)}${s.message ? `: ${s.message}` : ""}. Full log: ${s.log_file}`));
        replace(log, s.log.trim() || "No output yet.");
        log.scrollTop = log.scrollHeight;
      } catch (err) { fail(err); }
    };
    const act = (what: "restart" | "stop", btn: HTMLButtonElement) => (): void => {
      void withButtonLoading(btn, async () => {
        replace(state, h("p", { class: "sub" }, h("span", { class: "shimmer-text" }, what === "restart" ? "Restarting…" : "Stopping…")));
        try { await api.post(`/api/apps/server/${what}`, { root }); } catch (err) { fail(err); }
        await refresh();
        reload();
      }, what === "restart" ? "Restarting…" : "Stopping…");
    };
    void refresh();
    const stopBtn = h("button", { type: "button", class: "btn" }, "Stop") as HTMLButtonElement;
    stopBtn.onclick = act("stop", stopBtn);
    const restartBtn = h("button", { type: "button", class: "btn" }, "Restart") as HTMLButtonElement;
    restartBtn.onclick = act("restart", restartBtn);
    return h("div", { class: "app-server" },
      h("h3", null, `${name}: server`), state, log,
      h("div", { class: "actions" },
        stopBtn,
        restartBtn,
        h("button", { type: "button", class: "btn primary", onclick: close }, "Close")));
  }, { label: `${name} server` });
}

function host(origin: string): string {
  return origin.replace(/^https:\/\//, "");
}

/** Post a message to the app frame currently on screen, if any (ADR 0011). */
export function tellSpace(type: string, fields: Record<string, unknown> = {}): void {
  const frame = document.querySelector<HTMLIFrameElement>(".app-view .app-frame");
  frame?.contentWindow?.postMessage({ peers: 1, type, ...fields }, "*");
}

/** The theme, and the Rooms palette when that design is on, for the app inside the frame. */
function frameLook(): { theme: "day" | "night"; look?: "rooms" } {
  const root = document.documentElement;
  return {
    theme: root.dataset.theme === "night" ? "night" : "day",
    ...(roomsEnabled("shell") && !root.hasAttribute("data-rooms-neutral") ? { look: "rooms" as const } : {}),
  };
}

/** Room for the floating dock inside a space frame (LAYOUT.md C9.3, C15.2). */
function spaceDockInsetPx(frame: HTMLIFrameElement): number {
  const s = store.get();
  if (isPhoneTabMode(s)) {
    if (readKeyboardViewport().kbOpen) return 0;
    const dock = document.querySelector<HTMLElement>(".page-pane > .dock.is-floating:not(.hidden)");
    if (!dock) return 0;
    const cs = getComputedStyle(dock);
    if (cs.display === "none" || cs.visibility === "hidden") return 0;
    const fr = frame.getBoundingClientRect();
    const dr = dock.getBoundingClientRect();
    if (fr.height > 0 && dr.height > 0) {
      const overlap = Math.ceil(fr.bottom - dr.top);
      return overlap > 0 ? overlap + 24 : 0;
    }
    return 88;
  }
  if (!isOrdinaryMode(s) || isCompanionOpen(s) || !currentPlaceBot(s)) return 0;
  const dock = document.querySelector<HTMLElement>(".page-pane > .companion-dock");
  if (dock) {
    const fr = frame.getBoundingClientRect();
    const dr = dock.getBoundingClientRect();
    if (fr.height > 0 && dr.height > 0) {
      const overlap = Math.ceil(fr.bottom - dr.top);
      return overlap > 0 ? overlap + 12 : 0;
    }
  }
  return 80;
}

function syncSpaceDockInset(): void {
  const frame = current?.frame;
  if (!frame?.isConnected) return;
  frame.contentWindow?.postMessage({ peers: 1, type: "dock-inset", px: spaceDockInsetPx(frame) }, "*");
}

/** Reload the app frame currently on screen (ADR 0011). */
export function reloadApp(): void {
  current?.reload();
}

function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener("message", (e) => void onMessage(e));
  // The app follows Peers' theme while it is open.
  // (setTheme updates the store before it applies the theme, hence the wait.)
  store.on(["theme"], () => setTimeout(() => {
    tellSpace("theme", frameLook());
  }, 0));
  store.on(["route", "page"], (s) => {
    if (!current) return;
    if (s.route.view !== "page" || !s.page || s.page.kind !== "app" || s.page.path !== current.path) {
      clearTimeout(reloadTimer);
      reloadTimer = undefined;
      loadSeq++;
      current = undefined;
      currentAppInfo = null;
    }
  });
  store.on(["space"], (s) => {
    const view = document.querySelector<HTMLElement>(".app-view");
    if (!view) return;
    if (s.space && !s.space.kitless && s.space.path === view.dataset.app) {
      view.dataset.spaceCards = String(s.space.cards.length);
    } else {
      delete view.dataset.spaceCards;
    }
  });
  store.on(["trail"], (s) => {
    const id = s.trail && s.page?.path === s.trail.path ? s.trail.card.id : null;
    tellSpace("trail-card", { id });
  });
  let dockInsetQueued = false;
  const scheduleSpaceDockInset = (): void => {
    if (dockInsetQueued || !current?.frame.isConnected) return;
    // Let the dock and keyboard listeners finish updating their classes before measuring.
    dockInsetQueued = true;
    queueMicrotask(() => {
      dockInsetQueued = false;
      syncSpaceDockInset();
    });
  };
  store.on([
    "route", "page", "space", "bots", "botId", "owners", "screen", "tool", "showSource",
    "botCollapsed", "companionPinned", "homeChat", "duo", "layoutTick",
  ], scheduleSpaceDockInset);
  store.on(["tool", "space"], syncSpaceMode);
  store.on(["page", "space", "notes"], syncPins);
  onCommentDraftsChanged(syncPins);
  watchKeyboard(scheduleSpaceDockInset);
}

function syncSpaceMode(): void {
  const { tool, space } = store.get();
  if (!current || space?.path !== current.path) return;
  current.whole?.classList.toggle("hidden", !space.kitless || tool !== "point");
  if (!space.kitless) tellSpace("comment-mode", { on: tool !== "read", tool });
}

function syncPins(): void {
  const s = store.get();
  const frame = current?.frame;
  const source = frame?.contentWindow;
  const ctx = source ? frames.get(source) : undefined;
  if (!frame?.isConnected || !source || !ctx?.ready || s.space?.path !== ctx.path || s.page?.path !== ctx.path) return;
  const comments = pageComments(s);
  const pins = comments.pins.flatMap((pin) => {
    const card = pin.notes[0]?.anchor?.card;
    if (!card || !s.space?.cards.some((item) => item.id === card)) return [];
    if (ctx.pinStates) return [{ card, count: pin.count, state: pin.state, label: pin.label }];
    return [{ card, count: pin.count }];
  });
  source.postMessage({ peers: 1, type: "pins", pins, ...(ctx.pinStates ? { pinStates: true } : {}) }, "*");
  if (!ctx.spaceTools) return;
  const drafts = new Map(pendingCommentDrafts(ctx.path).map((note) => [note.client_key, note]));
  const marks = comments.open.map((note) => {
    const draft = drafts.get(note.client_key);
    drafts.delete(note.client_key);
    return note.status === "draft" || note.status === "unresolved" ? { ...note, ...draft } : note;
  });
  for (const draft of drafts.values()) marks.push({
    ...draft, annotation_id: "", status: "draft", tool: draft.tool ?? "select", created_at: "",
  });
  const payload = marks.flatMap((note) => {
    const ink = cleanInk(note.ink);
    if (!ink) return [];
    return [{ key: note.client_key, tool: note.tool, card: note.anchor?.card, to: note.anchor?.to?.card, ink,
      erasable: note.status === "draft" && ownsComment(note, s.user?.id) }];
  });
  const signature = JSON.stringify(payload);
  if (signature === ctx.inkSignature) return;
  ctx.inkSignature = signature;
  source.postMessage({ peers: 1, type: "comment-ink", marks: payload }, "*");
}

export function showSpaceCommentPlace(note: Note): void {
  const s = store.get();
  if (current?.path !== note.path || activeCommentPath() !== note.path) return;
  if (!s.space?.kitless && (note.anchor?.card || note.ink)) {
    tellSpace("show-comment-card", { card: note.anchor?.card, key: note.client_key });
  } else {
    const view = current.view;
    view.classList.add("space-place-flash");
    setTimeout(() => view.classList.remove("space-place-flash"), 400);
  }
}

let cardEdit: { id: number; open: (rect?: Rect) => void } | undefined;
let cardEditId = 0;
let spaceSheetId = 0;

function openSpaceSheet(page: PageData, frame: HTMLIFrameElement, rect: Rect, draft: CommentDraft,
  restoreFocus?: () => HTMLElement | null, selection = false, freshDrawing = false): void {
  const box = frame.getBoundingClientRect();
  const where = draft.anchor?.label || "Whole space";
  const label = draft.tool !== "select" ? `Drawing · ${where}`
    : draft.anchor?.quote?.exact ? `Selection · ${where}` : where;
  const id = ++spaceSheetId;
  openComment({
    page, label, draft, restoreFocus,
    fromSelection: selection, selectionInFrame: selection,
    cancelDrawing: freshDrawing ? syncPins : undefined,
    rect: { ...rect, x: rect.x + box.left, y: rect.y + box.top },
    spaceClearance: (top) => {
      if (current?.frame !== frame || store.get().space?.spaceTools !== true) return;
      tellSpace("comment-sheet-inset", { id, rect, top: top === null ? null : top - frame.getBoundingClientRect().top });
    },
  });
}

export function editSpaceComment(note: Note, restoreFocus: () => HTMLElement | null): void {
  const { page, space } = store.get();
  const frame = current?.frame;
  if (page?.path !== note.path || !frame?.isConnected || current?.path !== note.path) return;
  const id = ++cardEditId;
  const card = space?.cards.find((item) => item.id === note.anchor?.card);
  const open = (rect?: Rect) => {
    if (id !== cardEditId || current?.frame !== frame || activeCommentPath() !== note.path) return;
    cardEdit = undefined;
    openSpaceSheet(page, frame, rect ?? { x: frame.clientWidth / 2, y: 0, w: 1, h: 1 }, note, restoreFocus);
  };
  if (!card && (!note.ink || !space?.spaceTools)) { open(); return; }
  cardEdit = { id, open };
  tellSpace("show-comment-card", { card: card?.id, key: note.client_key, request: id });
}

const SPACE_SHORTCUTS = new Set(["point", "pen", "arrow", "eraser", "stop", "cancel", "send", "tab"]);
const INK_PATH = /^[MLCQZmlcqz0-9.,\s-]+$/;
type Rect = { x: number; y: number; w: number; h: number };

function cleanCard(raw: unknown): SpaceCard | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length > 80) return null;
  const id = r.id.trim();
  if (!CARD_ID.test(id)) return null;
  const title = typeof r.title === "string" ? r.title.slice(0, 120).trim() : "";
  const from = Array.isArray(r.from)
    ? r.from.slice(0, 20).filter((x): x is string => typeof x === "string").map((x) => x.slice(0, 300).trim()).filter(Boolean)
    : [];
  return { id, title, from };
}

function cardRect(raw: unknown): Rect | undefined {
  if (!raw || typeof raw !== "object") return;
  const { x, y, w, h } = raw as Record<string, unknown>;
  if (typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number"
    || ![x, y, w, h].every((n) => Number.isFinite(n) && Math.abs(n) <= 1e7) || w <= 0 || h <= 0) return;
  return { x, y, w, h };
}

function cleanQuote(raw: unknown): Quote | undefined {
  if (!raw || typeof raw !== "object") return;
  const { exact, prefix, suffix } = raw as Record<string, unknown>;
  if (typeof exact !== "string" || exact.length > 4000 || !exact.trim()
    || typeof prefix !== "string" || prefix.length > 200 || typeof suffix !== "string" || suffix.length > 200) return;
  return { exact, prefix, suffix };
}

function cleanInk(raw: unknown): NonNullable<Note["ink"]> | undefined {
  if (!raw || typeof raw !== "object") return;
  const { paths, frame } = raw as Record<string, unknown>;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 40 || !frame || typeof frame !== "object") return;
  let length = 0;
  for (const path of paths) {
    if (typeof path !== "string" || (length += path.length) > 20_000 || !/^M/i.test(path) || !INK_PATH.test(path)) return;
  }
  const { width, height, tip } = frame as Record<string, unknown>;
  if (typeof width !== "number" || typeof height !== "number" || ![width, height].every((n) => Number.isFinite(n) && n > 0 && n <= 1e7)) return;
  if (tip !== undefined && (!Array.isArray(tip) || tip.length !== 2 || !tip.every((n) => typeof n === "number" && n >= 0 && n <= 1))) return;
  return { paths, frame: { width, height, ...(tip ? { tip: tip as [number, number] } : {}) } };
}

function targetFor(raw: unknown, cards: SpaceCard[], allowWhole = false): Target | undefined {
  if (!raw || typeof raw !== "object") return;
  const { card, quote } = raw as Record<string, unknown>;
  if (card === undefined && quote === undefined && allowWhole) return { label: "Whole space" };
  if (typeof card !== "string" || !CARD_ID.test(card)) return;
  const registered = cards.find((item) => item.id === card);
  if (!registered) return;
  const words = cleanQuote(quote);
  if (quote !== undefined && !words) return;
  return { card, label: registered.title || card, ...(words ? { quote: words } : {}) };
}

function openSpaceDraft(page: PageData, frame: HTMLIFrameElement, tool: Note["tool"], anchor: Note["anchor"], rect: Rect,
  ink?: Note["ink"]): void {
  const prior = matchingCommentDraft(page.path, (item) => sameAnnotationPlace(item, { anchor, ink }));
  const draft = prior ?? { path: page.path, doc_blob: page.hash, client_key: newKey("note"), tool, anchor, ...(ink ? { ink } : {}) };
  openSpaceSheet(page, frame, rect, draft, undefined, tool === "select" && !!anchor?.quote, !!ink && !prior);
}

async function onMessage(e: MessageEvent): Promise<void> {
  const source = e.source as Window | null;
  const ctx = source ? frames.get(source) : undefined;
  const frame = current?.frame;
  const s = store.get();
  // Only the active app's opaque top-level frame can speak to Peers.
  if (!ctx || e.origin !== "null" || !frame?.isConnected || frame.contentWindow !== source
    || ctx.path !== activeCommentPath() || s.page?.path !== ctx.path) return;
  const d = e.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || d.peers !== 1) return;
  if (d.type === "open" && typeof d.path === "string" && d.path.trim() && d.path.length < 600) {
    const path = d.path.replace(/^\/+/, "");
    const location = spaceLocation(d.location);
    cancelPageJump();
    if (d.task === true && roomsEnabled("tasks") && location && /\.(?:org|md|markdown)$/i.test(path)) {
      // An old or missing row must not move focus to another task. Check it
      // here before leaving the dashboard and again after the route changes.
      const stillHere = () => current?.frame === frame && frame.isConnected && frame.contentWindow === source
        && !store.get().needsPairing && store.get().route === s.route && store.get().page?.path === ctx.path;
      try {
        await loadTasks();
        if (!stillHere()) return;
        const task = store.get().tasks?.tasks.find(t => t.path === path && t.line === location.line && t.source_hash === location.hash);
        if (!task) {
          toast("This task has changed or is no longer listed.", { action: {
            label: "Open note", run: () => { if (stillHere()) go({ view: "page", path }); },
          } });
          return;
        }
        openReviewedTask(task);
      } catch (error) { if (stillHere()) fail(error); }
      return;
    }
    go({ view: "page", path });
    if (location && /\.(?:org|md|markdown)$/i.test(path)) scrollToLine(path, location.line, location.hash);
    return;
  }
  if (d.type === "ask" && typeof d.text === "string" && d.text.length <= 2000 && d.text.trim()) {
    if (asking) return;
    asking = true;
    const text = d.text.trim();
    const bot = botById(ctx.owner);
    try {
      const body = h("span", null, `${ctx.name} asks to send: “${text}”`);
      const yes = await confirmDialog(`Send this to ${bot?.name ?? "its agent"}?`, body, "Send");
      if (!yes) return;
      await sendMessage(ctx.owner, text, { path: ctx.path });
      selectBot(ctx.owner);
      showChat();
      toast(`Sent to ${bot?.name ?? "the agent"}`);
    } catch (err) {
      fail(err);
    } finally {
      asking = false;
    }
    return;
  }
  const page = s.page;
  if (!isSpacePage(page)) return;
  if (d.type === "space-ready") {
    if (ctx.ready || !Array.isArray(d.cards)) return;
    const cards = new Map<string, SpaceCard>();
    for (const raw of d.cards.slice(0, 60)) {
      const card = cleanCard(raw);
      if (card && !cards.has(card.id)) cards.set(card.id, card);
    }
    const status = typeof d.status === "string" ? d.status.slice(0, 200).trim() : "";
    ctx.ready = true;
    ctx.pinStates = d.pinStates === true;
    ctx.spaceTools = d.spaceTools === true;
    current?.onReady?.();
    store.set({ space: { path: ctx.path, cards: [...cards.values()], status, pinStates: ctx.pinStates, spaceTools: ctx.spaceTools },
      ...(!ctx.spaceTools && s.tool !== "read" && s.tool !== "point" ? { tool: "point" as const } : {}) });
    syncSpaceDockInset();
    return;
  }
  if (!ctx.ready || s.space?.path !== ctx.path) return;
  const cards = s.space.cards;
  if (d.type === "trail") {
    const card = cleanCard(d.card);
    if (s.tool === "read" && card && cards.some((item) => item.id === card.id)) store.set({ trail: { path: ctx.path, card } });
    return;
  }
  if (d.type === "pin-tap") {
    const r = cardRect(d.rect);
    if (!ctx.pinStates || s.tool !== "read" || typeof d.card !== "string" || !CARD_ID.test(d.card) || !r) return;
    const card = cards.find((item) => item.id === d.card);
    const pin = card && pageComments(s).pins.find((item) => item.notes[0]?.anchor?.card === card.id);
    const note = pin?.notes[0];
    if (!card || !pin || !note) return;
    const now = performance.now();
    const taps = ctx.pinTaps ??= new Map();
    if (now - (taps.get(card.id) ?? -Infinity) < 250) return;
    taps.set(card.id, now);
    if (pinOpensDraft(pin, s.user?.id)) {
      openSpaceSheet(page, frame, r, note);
    } else {
      const width = frame.clientWidth;
      const row = pin.state === "unresolved" ? pin.notes.find((item) => item.status === "unresolved")! : note;
      openPageCommentsAt(row, () => frame.isConnected ? frame : null);
      requestAnimationFrame(() => {
        if (current?.frame === frame && frame.clientWidth < width) tellSpace("hold-comment-card", { card: card.id, top: r.y });
      });
    }
    return;
  }
  if (d.type === "comment" && s.tool === "point") {
    const r = cardRect(d.rect);
    const raw = d.card as { id?: unknown } | null;
    if (!r || typeof raw?.id !== "string") return;
    const target = targetFor({ card: raw.id }, cards);
    if (!target && !CARD_ID.test(raw.id)) {
      toast("This card can’t take a comment. Its ID needs 1 to 60 lower-case letters, digits or dashes.", { error: true });
    }
    if (target) openSpaceDraft(page, frame, "select", target, r);
    return;
  }
  if (d.type === "comment-card-rect" && cardEdit && d.request === cardEdit.id) cardEdit.open(cardRect(d.rect));
  if (d.type === "comment-outside") closeComment();
  if (d.type === "comment-cancel" && s.tool === "point") handleCommentShortcut("cancel");
  if (!ctx.spaceTools) return;
  if (d.type === "comment-key" && document.activeElement === frame && typeof d.command === "string" && SPACE_SHORTCUTS.has(d.command)) {
    if (d.command === "send" && !navigator.userActivation?.isActive) return;
    if (d.command === "tab") handleFrameSelection("focus");
    else if (currentCommentTools(s).length) handleCommentShortcut(d.command);
  }
  if (d.type === "comment-selection-clear") handleFrameSelection("clear");
  if (d.type === "comment-selection" && (s.tool === "read" || s.tool === "point")) {
    const r = cardRect(d.rect);
    const target = targetFor(d.target, cards);
    if (r && target?.quote) openSpaceDraft(page, frame, "select", target, r);
  }
  if (d.type === "comment-drawing" && (d.tool === "pen" || d.tool === "arrow") && s.tool === d.tool) {
    const r = cardRect(d.rect);
    const anchor = targetFor(d.target, cards, true);
    const to = d.to === undefined ? undefined : targetFor(d.to, cards);
    const ink = cleanInk(d.ink);
    if (!r || !anchor || !ink || (d.to !== undefined && (!to || d.tool !== "arrow")) || (ink.frame.tip && !to)) return;
    openSpaceDraft(page, frame, d.tool, { ...anchor, ...(to ? { to } : {}) }, r, ink);
  }
  if (d.type === "comment-erase" && s.tool === "eraser" && typeof d.key === "string" && d.key.length >= 8 && d.key.length <= 80) {
    const note = pageComments(s).all.find((item) => item.client_key === d.key);
    const pending = pendingCommentDrafts(ctx.path).find((item) => item.client_key === d.key);
    if (note?.status === "draft" && ownsComment(note, s.user?.id) && (note.ink || pending?.ink)) deleteComment(note);
    else if (!note && pending?.ink) deleteComment({ ...pending, annotation_id: "", tool: pending.tool ?? "pen", status: "draft", created_at: "" });
  }
}
