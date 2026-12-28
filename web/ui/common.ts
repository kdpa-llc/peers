/** Small shared pieces: status dots, effort labels, loading primitives, menus, dialogs, toasts. */
import { agentLine, dockLine, teamRowInfo } from "../lib/agents.ts";
import { h, onOutside, replace, type Child } from "../lib/dom.ts";
import { readSafeAreaInsets } from "../lib/duo-browser.ts";
import { icon } from "../lib/icons.ts";
import { finishAfterMotion } from "../lib/motion.ts";
import { nextRunTime } from "../lib/triggers.ts";
import { currentCommentTools, go, isDuoOpenRail, isMobile, selectBot, showChat, store, type State, type Tool } from "../state.ts";
import type { BotStatus } from "../types.ts";

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** Sentence-case display label for an effort level id (low -> Low, xhigh -> Extra high). */
export function formatEffort(id: string, label?: string): string {
  const mapped = EFFORT_LABELS[id.trim().toLowerCase()];
  if (mapped) return mapped;
  const raw = (label ?? id).trim();
  return raw ? raw[0]!.toUpperCase() + raw.slice(1) : "";
}

/** What an agent looks after, in a few words: its folder or page, or the whole vault. */
function whereText(bot: Pick<BotStatus, "kind" | "path">): string {
  return bot.kind === "vault" || !bot.path ? "The whole vault" : bot.path;
}

/** An agent's state in a few words: Idle, Working…, Paused, Last run failed. */
export function stateText(bot: BotStatus, activity?: string): string {
  if (bot.needs_review) return "New definition: review it in its settings";
  if (bot.archived) return "Archived";
  if (bot.paused || bot.state === "paused") return "Paused";
  if (bot.state === "working") return `Working${activity ? ` · ${activity}` : "…"}`;
  if (bot.state === "waiting") return "Waiting for an approval in T3";
  if ((bot.open_asks ?? 0) > 0) return bot.ask_question ? `Asks you: ${bot.ask_question}` : "Waiting for your answer";
  if (bot.last_error) return "Last run failed";
  return `Idle${bot.next_run ? ` · next run ${nextRunTime(bot.next_run)}` : ""}`;
}

/** How it is doing, then where it works, for one status line (the state survives truncation). */
export function statusText(bot: BotStatus, activity?: string): string {
  if (bot.state === "working") return stateText(bot, activity);
  return `${stateText(bot, activity)} · ${whereText(bot)}`;
}

/** Shared markup tool choices used across the mobile dock, cover rail, and tabletop deck. */
export const MARK_TOOLS: readonly { tool: Exclude<Tool, "read">; icon: string; label: string; key: string }[] = [
  { tool: "point", icon: "cursor", label: "Point", key: "C" },
  { tool: "pen", icon: "pen", label: "Pen", key: "P" },
  { tool: "arrow", icon: "arrow", label: "Arrow", key: "A" },
  { tool: "eraser", icon: "eraser", label: "Erase", key: "E" },
];

export function markToolsFor(s: State): typeof MARK_TOOLS {
  const tools = currentCommentTools(s);
  if (!tools.includes("pen")) return [];
  return MARK_TOOLS.filter(({ tool }) => tools.includes(tool));
}

/** True when the current view supports drawing. */
export function canMarkCurrentPage(s: Parameters<typeof currentCommentTools>[0]): boolean {
  return currentCommentTools(s).includes("pen");
}

/** Count of unsent draft or unresolved notes on the active page. */
export function draftNoteCount(s: Pick<State, "page" | "notes">): number {
  return s.page
    ? s.notes.filter((n) => n.path === s.page!.path && (n.status === "draft" || n.status === "unresolved")).length
    : 0;
}

/** Open an agent consistently across Home, Agents, and search lists. */
function openAgent(bot: BotStatus): void {
  // On Team the name opens the assigned place. A page agent and a
  // folder with a front page both have a destination without a Space.
  const entry = bot.space?.entry ?? (bot.front);
  if (entry) {
    selectBot(bot.id);
    go({ view: "page", path: entry });
    return;
  }
  if (isMobile()) {
    selectBot(bot.id, { pin: true });
    showChat();
    return;
  }
  selectBot(bot.id);
  if (bot.front) go({ view: "page", path: bot.front });
  else go({ view: "bot", id: bot.id });
}

/** Open an agent's place, and in the Duo's open positions also open its chat (LAYOUT.md C11.1, C12.5). */
export function openAgentPlace(bot: BotStatus): void {
  const s = store.get();
  if (s.duo.mode === "folded-book" && s.route.view === "today" && bot.kind === "vault") {
    selectBot(bot.id);
    store.set({
      homeChat: true,
      botCollapsed: false,
      treeOpen: false,
      paneTab: "chat",
      trail: null,
      trailData: null,
    });
    return;
  }
  openAgent(bot);
  if (isDuoOpenRail(store.get())) {
    store.set({
      botCollapsed: false,
      treeOpen: false,
      paneTab: "chat",
      trail: null,
      trailData: null,
    });
  }
}

/** Inline badge for an agent's state or unread count in rows, trees, and chat headers. */
export function agentStateMark(
  bot: BotStatus | undefined,
  activity?: string,
  opts?: { wrapWord?: boolean; includeReplied?: boolean; useDockReply?: boolean; dotOnly?: boolean },
): HTMLElement | null {
  if (!bot) return null;
  const label = (text: string): Child => (opts?.wrapWord ? h("span", { class: "word" }, text) : text);
  if (opts?.includeReplied) {
    const { state, stateLabel } = teamRowInfo(bot);
    if (opts.useDockReply && dockLine(bot).dot === "replied") {
      return h("span", { class: "state replied" }, "Replied");
    }
    if (!state) return null;
    if (opts.dotOnly && state === "working") {
      return h("span", { class: "state working dot-only", role: "img", "aria-label": stateLabel, title: stateLabel });
    }
    if (state === "replied") return h("span", { class: "state replied" }, stateLabel);
    return h("span", { class: `state ${state}`, ...(opts.wrapWord ? { "aria-label": stateLabel } : {}) }, label(stateLabel));
  }
  const { tone } = agentLine(bot, activity);
  if (tone === "attention" || tone === "error") {
    return h("span", { class: "state needs", ...(opts?.wrapWord ? { "aria-label": "Needs you" } : {}) }, label("Needs you"));
  }
  if (tone === "working") {
    if (opts?.dotOnly) {
      return h("span", { class: "state working dot-only", role: "img", "aria-label": "Working", title: "Working" });
    }
    return h("span", { class: "state working", ...(opts?.wrapWord ? { "aria-label": "Working" } : {}) }, label("Working"));
  }
  if (tone === "unread") {
    return h("span", { class: "count strong" }, String(bot.unread));
  }
  return null;
}

/** Sweeping shimmer skeleton lines (MOTION.md: shimmer). */
export function skeletonLines(
  widths: string[] = ["100%", "88%", "64%"],
  opts: { label?: string; compact?: boolean; title?: boolean } = {},
): HTMLElement {
  const bars: HTMLElement[] = [];
  if (opts.title) bars.push(h("div", { class: "bar title" }));
  for (const width of widths) {
    bars.push(h("div", { class: "bar", style: { width } }));
  }
  return h("div", {
    class: ["skeleton", opts.compact && "compact"],
    role: "status",
    "aria-label": opts.label ?? "Loading",
  }, bars);
}

/**
 * Run an async button action while showing an inline ring spinner and preventing double clicks.
 * Captures and restores original disabled state, aria-busy, and child nodes cleanly.
 */
export async function withButtonLoading<T>(
  btn: HTMLButtonElement,
  fn: () => Promise<T>,
  label?: string,
): Promise<T> {
  if (btn.disabled || btn.classList.contains("is-loading")) return undefined as T;
  const prevDisabled = btn.disabled;
  const prevBusy = btn.getAttribute("aria-busy");
  const prevNodes = [...btn.childNodes];
  const fallbackLabel = (btn.textContent ?? "").trim();
  const displayLabel = label !== undefined ? label : fallbackLabel;
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  btn.classList.add("is-loading");
  replace(
    btn,
    h("span", { class: "spinner", "aria-hidden": "true" }),
    displayLabel || null,
  );
  try {
    return await fn();
  } finally {
    btn.classList.remove("is-loading");
    if (prevBusy === null) btn.removeAttribute("aria-busy");
    else btn.setAttribute("aria-busy", prevBusy);
    btn.disabled = prevDisabled;
    replace(btn, ...prevNodes);
  }
}

export type MenuItem = "divider" | ({ label: string; icon?: string; danger?: boolean; checked?: boolean } & (
  { control: HTMLButtonElement; run?: never } | { control?: never; run: () => void }
));

export type MenuAnchor = {
  x: number;
  y: number;
  anchorX?: number;
  anchorY?: number;
  preferAbove?: boolean;
};

/**
 * Usable bounds (with 8 pt margin at each end) inside the Duo area that owns `(anchorX, anchorY)`:
 * outside any active cover rail and strictly within the owning horizontal/vertical fold segment (C13.4).
 */
export function duoOverlayBounds(
  anchorX: number,
  anchorY: number,
): { minX: number; maxX: number; minY: number; maxY: number } {
  const duo = store.get().duo;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let minX = duo.coverRail === "left" ? duo.coverRailWidth + 8 : 8;
  let maxX = duo.coverRail === "right" ? vw - duo.coverRailWidth - 8 : vw - 8;
  let minY = 8;
  let maxY = vh - 8;

  if (duo.mode === "folded-book") {
    const segs = duo.segments && duo.segments.length >= 2 ? duo.segments : null;
    const leftRight = segs ? segs[0]!.left + segs[0]!.width : (vw - duo.hingePx) / 2;
    const rightLeft = segs ? segs[1]!.left : (vw + duo.hingePx) / 2;
    if (anchorX <= (leftRight + rightLeft) / 2) maxX = Math.min(maxX, leftRight - 8);
    else minX = Math.max(minX, rightLeft + 8);
  } else if (duo.mode === "folded-l") {
    const segs = duo.segments && duo.segments.length >= 2 ? duo.segments : null;
    const topBottom = segs ? segs[0]!.top + segs[0]!.height : (vh - duo.hingePx) / 2;
    const bottomTop = segs ? segs[1]!.top : (vh + duo.hingePx) / 2;
    if (anchorY <= (topBottom + bottomTop) / 2) maxY = Math.min(maxY, topBottom - 8);
    else minY = Math.max(minY, bottomTop + 8);
  }

  return { minX, maxX, minY, maxY };
}

/**
 * Keep menus and popovers inside the usable Duo screen bounds: outside any active
 * cover rail and strictly within the horizontal/vertical segment that owns the anchor.
 */
export function clampOverlayToDuo(
  anchor: { x: number; y: number; w?: number; h?: number },
  boxW: number,
  boxH: number,
): { left: number; top: number } {
  const cx = anchor.x + (anchor.w ?? 0) / 2;
  const cy = anchor.y + (anchor.h ?? 0) / 2;
  const { minX, maxX, minY, maxY } = duoOverlayBounds(cx, cy);

  return {
    left: Math.round(Math.max(minX, Math.min(anchor.x, Math.max(minX, maxX - boxW)))),
    top: Math.round(Math.max(minY, Math.min(anchor.y, Math.max(minY, maxY - boxH)))),
  };
}

/**
 * Place a floating menu inside its owning Duo area and cap its height/width to the area less
 * 8 pt at each end so tall menus scroll inside themselves and never cross a fold or cover rail (C13.4).
 * Outside the Duo (`duo.mode === "none"`) does not act and returns `false` so callers keep their
 * pre-L7c placement unchanged to the pixel.
 */
export function placeOverlayInDuo(
  el: HTMLElement,
  at: MenuAnchor,
): boolean {
  const duo = store.get().duo;
  if (duo.mode === "none") return false;
  const anchorX = at.anchorX ?? at.x;
  const anchorY = at.anchorY ?? at.y;
  const bounds = duoOverlayBounds(anchorX, anchorY);
  if (at.preferAbove) {
    const safe = readSafeAreaInsets();
    const viewport = window.visualViewport;
    bounds.minX = Math.max(bounds.minX, safe.left + 8);
    bounds.maxX = Math.min(bounds.maxX, window.innerWidth - safe.right - 8);
    bounds.minY = Math.max(bounds.minY, safe.top + 8, (viewport?.offsetTop ?? 0) + 8);
    const visibleBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight);
    bounds.maxY = Math.min(bounds.maxY, window.innerHeight - safe.bottom - 8, visibleBottom - 8, at.y);
  }
  const availW = Math.max(120, Math.floor(bounds.maxX - bounds.minX));
  const availH = Math.max(80, Math.floor(bounds.maxY - bounds.minY));
  el.style.maxWidth = `${availW}px`;
  el.style.maxHeight = `${availH}px`;
  el.style.overflowY = "auto";
  // Measure untransformed layout dimensions so CSS entry animations (e.g. pop-in scale)
  // do not under-report the settled menu box and let it drift into the fold or cover rail.
  const boxW = el.offsetWidth;
  const boxH = el.offsetHeight;
  const left = Math.round(Math.max(bounds.minX, Math.min(at.x, Math.max(bounds.minX, bounds.maxX - boxW))));
  el.style.left = `${left}px`;
  el.style.right = "auto";
  if (at.preferAbove) {
    // Keep the bottom fixed as picker contents load or change height.
    el.style.bottom = `${Math.ceil(window.innerHeight - bounds.maxY)}px`;
  } else {
    const top = Math.round(Math.max(bounds.minY, Math.min(at.y, Math.max(bounds.minY, bounds.maxY - boxH))));
    el.style.top = `${top}px`;
  }
  return true;
}

let pressed: HTMLElement | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    pressed = e.target instanceof Element ? e.target.closest<HTMLElement>("button, a[href], [tabindex]") : null;
    setTimeout(() => { pressed = null; });
  }, true);
}

/**
 * What gets the focus back when an overlay closes. Safari does not focus a button when it is tapped:
 * the focus stays on the body or goes to the sheet around the button.
 */
export function overlayOpener(anchor?: HTMLElement | null): HTMLElement | null {
  const active = document.activeElement;
  const opener = anchor ?? pressed;
  return active instanceof HTMLElement && active !== document.body && !(opener && active.contains(opener)) ? active : opener;
}

let closeMenu: (() => void) | undefined;

export function openMenu(items: MenuItem[], at: MenuAnchor): void {
  closeMenu?.();
  const sheet = isMobile() && items.filter((item) => item !== "divider").length > 4;
  const previous = overlayOpener();
  const scrim = sheet ? h("div", { class: "scrim" }) : null;
  const el = h("div", { class: ["menu", sheet && "sheet"], role: "menu" });
  const buttons: HTMLButtonElement[] = [];
  for (const item of items) {
    if (item === "divider") { el.appendChild(h("hr")); continue; }
    const isCheckable = item.checked !== undefined;
    const btn = item.control ?? h("button", {
      type: "button",
      role: isCheckable ? "menuitemcheckbox" : "menuitem",
      ...(isCheckable ? { "aria-checked": item.checked ? "true" : "false" } : {}),
      class: item.danger ? "danger" : undefined,
      onclick: () => { close(); item.run?.(); },
    }, item.icon ? icon(item.icon, 15) : null, item.label) as HTMLButtonElement;
    if (item.control) {
      btn.setAttribute("role", "menuitem");
      btn.addEventListener("click", close, { capture: true, once: true });
    }
    buttons.push(btn);
    el.appendChild(btn);
  }
  if (scrim) document.body.appendChild(scrim);
  document.body.appendChild(el);
  if (!sheet && !placeOverlayInDuo(el, at)) {
    const rect = el.getBoundingClientRect();
    const anchorX = at.anchorX ?? at.x;
    const anchorY = at.preferAbove ? Math.max(8, at.y - rect.height) : (at.anchorY ?? at.y);
    const pos = clampOverlayToDuo({ x: anchorX, y: anchorY }, rect.width, rect.height);
    const minX = 8;
    const maxX = window.innerWidth - 8;
    el.style.left = `${Math.round(Math.max(minX, Math.min(at.x, Math.max(minX, maxX - rect.width))))}px`;
    el.style.top = `${pos.top}px`;
  }
  const stop = sheet ? undefined : onOutside(el, () => close());
  if (scrim) scrim.addEventListener("click", () => close());
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      return;
    }
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(idx + 1) % buttons.length]!.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[idx <= 0 ? buttons.length - 1 : idx - 1]!.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0]!.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]!.focus();
    } else if (e.key === "Enter" && idx >= 0) {
      e.preventDefault();
      buttons[idx]!.click();
    }
  };
  document.addEventListener("keydown", onKey, true);
  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    stop?.();
    document.removeEventListener("keydown", onKey, true);
    scrim?.remove();
    el.remove();
    closeMenu = undefined;
    if (previous?.isConnected) previous.focus();
  }
  closeMenu = close;
  buttons[0]?.focus();
}

const openModalStack: HTMLElement[] = [];

export function openModal(build: (close: () => void) => Child, opts: { label: string; onClose?: () => void }): () => void {
  const scrim = h("div", { class: "scrim" });
  const box = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-label": opts.label, tabindex: -1 });
  const previous = overlayOpener();
  let closed = false;
  openModalStack.push(box);
  const focusables = (): HTMLElement[] =>
    [...box.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )].filter((el) => !el.closest(".hidden") && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden");
  const close = (): void => {
    if (closed) return;
    closed = true;
    const stackIdx = openModalStack.lastIndexOf(box);
    if (stackIdx >= 0) openModalStack.splice(stackIdx, 1);
    scrim.remove();
    box.remove();
    document.removeEventListener("keydown", onKey, true);
    if (previous?.isConnected) previous.focus();
    opts.onClose?.();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (openModalStack.at(-1) !== box) return;
    if (e.key === "Escape") {
      if (document.querySelector(".menu:not(.hidden), .model-pop:not(.hidden), .palette:not(.hidden)")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      return;
    }
    if (e.key === "Tab") {
      const list = focusables();
      if (!list.length) {
        e.preventDefault();
        box.focus();
        return;
      }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !box.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !box.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  scrim.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  const content = build(close);
  if (content instanceof Node) box.appendChild(content);
  document.body.append(scrim, box);
  const firstFocus = box.querySelector<HTMLElement>("input, textarea, select, button.primary, button") ?? focusables()[0] ?? box;
  firstFocus.focus();
  return close;
}

export function confirmDialog(title: string, text: string | Node, confirm: string, danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    openModal((close) => h("div", null,
      h("h3", null, title),
      h("p", null, text),
      h("div", { class: "actions" },
        h("button", { class: "btn", onclick: () => { done(false); close(); } }, "Cancel"),
        h("button", { class: ["btn", danger ? "danger" : "primary"], onclick: () => { done(true); close(); } }, confirm)),
    ), { label: title, onClose: () => done(false) });
  });
}

export function promptDialog(title: string, text: string, fields: { name: string; label: string; placeholder?: string; value?: string; multiline?: boolean }[], confirm: string): Promise<Record<string, string> | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: Record<string, string> | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    openModal((close) => {
      const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement>();
      const submit = (): void => {
        const out: Record<string, string> = {};
        for (const [k, el] of inputs) out[k] = el.value;
        done(out);
        close();
      };
      return h("form", { onsubmit: (e: Event) => { e.preventDefault(); submit(); } },
        h("h3", null, title),
        h("p", null, text),
        fields.map((f) => {
          const input = f.multiline
            ? h("textarea", { rows: 3, placeholder: f.placeholder ?? "", value: f.value ?? "", "aria-label": f.label })
            : h("input", { placeholder: f.placeholder ?? "", value: f.value ?? "", "aria-label": f.label });
          if (f.value !== undefined) input.value = f.value;
          inputs.set(f.name, input);
          return h("div", { class: "field" }, h("label", null, f.label), input);
        }),
        h("div", { class: "actions" },
          h("button", { class: "btn", type: "button", onclick: () => { done(undefined); close(); } }, "Cancel"),
          h("button", { class: "btn primary", type: "submit" }, confirm)));
    }, { label: title, onClose: () => done(undefined) });
  });
}

let toastHost: HTMLElement | undefined;

/**
 * A short confirmation at the bottom (MOTION.md: toast). It rises in with @starting-style,
 * sinks out with a transition, and leaves the DOM even if its motion stalls.
 */
export function showToast(text: string, opts: {
  error?: boolean; persistent?: boolean; anchor?: HTMLElement; action?: { label: string; run: () => void };
} = {}): { dismiss: () => void; setText: (text: string) => void } {
  const createHost = () => document.body.appendChild(h("div", { class: "toasts", role: "status", "aria-live": "polite" }));
  const host = opts.anchor ? createHost() : (toastHost ??= createHost());
  let stopPosition: (() => void) | undefined;
  if (opts.anchor) {
    const anchor = opts.anchor;
    const place = () => {
      const box = anchor.getBoundingClientRect();
      host.style.left = `${box.left + (box.width - 40) / 2}px`;
      host.style.top = `${box.top + 8}px`;
      host.style.bottom = "auto";
      host.style.width = "max-content";
      host.style.maxWidth = `${Math.max(0, box.width - 64)}px`;
    };
    const resize = new ResizeObserver(place);
    resize.observe(anchor);
    window.addEventListener("resize", place);
    place();
    stopPosition = () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      host.remove();
    };
  }
  // The message is often an error from the server or a page address: it goes in as text content.
  const message = document.createElement("span");
  message.textContent = text;
  const el = h("div", { class: ["toast", opts.error && "error", opts.persistent && "toast-persistent"] },
    h("span", { class: "toast-icon", "aria-hidden": "true" }, icon(opts.error ? "alert" : "check", 14)),
    message,
    opts.action ? h("button", { onclick: () => { dismiss(); opts.action!.run(); } }, opts.action.label) : null);
  const dismiss = () => {
    if (stopPosition) stopPosition();
    else dismissToast(el);
  };
  host.appendChild(el);
  const live = [...host.querySelectorAll<HTMLElement>(".toast:not(.out, .toast-persistent)")];
  // One at a time: the previous one leaves above the new one, which does not move.
  while (live.length > 1) dismissToast(live.shift()!);
  if (!opts.persistent) setTimeout(dismiss, opts.action ? 7000 : opts.error ? 6000 : 3500);
  return { dismiss, setText: (value) => { message.textContent = value; } };
}

function dismissToast(el: HTMLElement): void {
  if (!el.isConnected || el.classList.contains("out")) return;
  el.classList.add("out");
  finishAfterMotion(el.getAnimations(), () => el.remove());
}

/** Roving keyboard focus for model, appearance and schedule choices. */
export function wireRadioGroup<T extends string>(
  items: { value: T; el: HTMLButtonElement }[],
  initial: T,
  onSelect: (value: T) => void,
): (value: T) => void {
  const sync = (active: T): void => {
    const firstEnabled = items.findIndex((item) => !item.el.disabled);
    const hasMatch = items.some((item) => !item.el.disabled && item.value === active);
    items.forEach((item, idx) => {
      const checked = item.value === active;
      item.el.setAttribute("aria-checked", checked ? "true" : "false");
      item.el.tabIndex = (!item.el.disabled && (checked || (!hasMatch && idx === firstEnabled))) ? 0 : -1;
    });
  };
  const choose = (value: T, focusEl?: HTMLButtonElement): void => {
    sync(value);
    focusEl?.focus();
    onSelect(value);
  };
  items.forEach((item, idx) => {
    item.el.type = "button";
    item.el.setAttribute("role", "radio");
    item.el.addEventListener("click", () => { if (!item.el.disabled) choose(item.value); });
    item.el.addEventListener("keydown", (e: KeyboardEvent) => {
      if (!items.length) return;
      const step = (start: number, delta: 1 | -1): number => {
        for (let n = 0; n < items.length; n++) {
          const i = (start + delta * n + items.length) % items.length;
          if (!items[i]!.el.disabled) return i;
        }
        return -1;
      };
      let nextIdx = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = step((idx + 1) % items.length, 1);
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = step((idx - 1 + items.length) % items.length, -1);
      else if (e.key === "Home") nextIdx = step(0, 1);
      else if (e.key === "End") nextIdx = step(items.length - 1, -1);
      if (nextIdx < 0) return;
      e.preventDefault();
      const target = items[nextIdx]!;
      choose(target.value, target.el);
    });
  });
  sync(initial);
  return sync;
}
