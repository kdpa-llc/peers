/** Space check status line and versions menu in the app header slot (SPACES.md P9, P10, P11, P12, T7.13, T7.14, LAYOUT.md C9.1, C15.1). */
import { pageSubline } from "../lib/agents.ts";
import { api } from "../lib/api.ts";
import { h, onOutside, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { ago } from "../lib/time.ts";
import { botById, currentPageHeader, fail, isMobile, loadBotsSoon, loadTree, selectBot, sendMessage, showChat, store, toast } from "../state.ts";
import type { BotStatus, PageData, SpaceCheck, SpaceReport, SpaceVersion } from "../types.ts";
import { reloadApp } from "./apppage.ts";
import { clampOverlayToDuo, confirmDialog, openMenu, placeOverlayInDuo, withButtonLoading, type MenuItem } from "./common.ts";

const SPACE_UPDATE_PROMPT =
  "Your notes changed. Update the cards of your space that are built from them, one card at a time. Leave the other cards as they are. Keep the status sentence true.";

type SpaceHeadMode = { stateForm: "long" | "short" | "subline"; showVersion: boolean };

function spaceHeadMode(s = store.get()): SpaceHeadMode {
  if (s.duo.mode === "folded-l") {
    // In folded-l, appHeaderSlot stands in the bottom deck bar with full C9.1 controls (C13.3).
    return { stateForm: "long", showVersion: true };
  }
  const spec = currentPageHeader(s);
  return {
    stateForm: spec.spaceStateInSubline
      ? "subline"
      : spec.rightEnd.spaceState === "short"
        ? "short"
        : "long",
    showVersion: spec.rightEnd.spaceVersion,
  };
}

function spaceHeadModeKey(m: SpaceHeadMode): string {
  return `${m.stateForm}:${m.showVersion ? 1 : 0}`;
}

function spaceBotSnapshot(bot: BotStatus | undefined): string {
  return JSON.stringify([bot?.state, bot?.paused, bot?.archived, bot?.space]);
}

let unsubscribe: (() => void) | undefined;
let closeVersionMenu: (() => void) | undefined;
let askingUpdate = false;
let activeSpaceMeta: { path: string; botId: string; hasProblems: boolean; staleCount: number } | null = null;
let activeMount: {
  botId: string;
  path: string;
  host: HTMLElement;
  refresh: () => Promise<void>;
  latestVersion: () => SpaceVersion | undefined;
  openVersions: (anchor?: HTMLElement, fallbackRect?: DOMRect) => void;
} | null = null;

function isSpacePage(bot: BotStatus | undefined, path: string): boolean {
  if (!bot?.space) return false;
  return path === bot.space.entry || path.startsWith(`${bot.space.root}/`);
}

/** Ask a space's agent to update stale cards, opening its chat. */
export async function askSpaceToUpdate(bot: BotStatus, pagePath: string): Promise<void> {
  if (askingUpdate) return;
  askingUpdate = true;
  try {
    await sendMessage(bot.id, SPACE_UPDATE_PROMPT, { path: pagePath });
    selectBot(bot.id);
    showChat();
    toast(`Asked ${bot.name} to update`);
  } catch (err) {
    fail(err);
  } finally {
    askingUpdate = false;
  }
}

/** First item of the More menu when viewing a stale space (LAYOUT.md C9.1, C13, C15.1). */
export function staleSpaceUpdateItem(page: PageData, includeProblems = false): MenuItem | null {
  const bot = botById(page.owner);
  if (!bot || !isSpacePage(bot, page.path)) return null;
  let stale = false;
  if (activeSpaceMeta && activeSpaceMeta.path === page.path && activeSpaceMeta.botId === bot.id) {
    stale = activeSpaceMeta.hasProblems ? includeProblems : activeSpaceMeta.staleCount > 0;
  } else {
    stale = bot.space?.ok === false ? includeProblems : (bot.space?.stale ?? 0) > 0;
  }
  if (!stale) return null;
  return {
    label: `Ask ${bot.name} to update`,
    icon: "refresh",
    run: () => void askSpaceToUpdate(bot, page.path),
  };
}

/** "Version N" item in More on Duo cover positions where Version N leaves the title row (LAYOUT.md C13.3). */
export function spaceVersionMenuItem(
  page: PageData,
  anchor?: HTMLElement,
  fallbackRect?: DOMRect,
): MenuItem | null {
  const bot = botById(page.owner);
  if (!bot || !isSpacePage(bot, page.path)) return null;
  const match = activeMount && activeMount.botId === bot.id && activeMount.path === page.path ? activeMount : null;
  const latest = match?.latestVersion();
  const label = latest ? `Version ${latest.n}` : "Versions";
  return {
    label,
    icon: "history",
    run: () => {
      if (match) {
        match.openVersions(anchor, fallbackRect);
      }
    },
  };
}

function openVersionsMenu(
  anchor: HTMLElement | undefined,
  versions: SpaceVersion[],
  onRestore: (n: number) => void,
  fallbackRect?: DOMRect,
): void {
  closeVersionMenu?.();
  const sheet = isMobile();
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : (anchor ?? null);
  const scrim = sheet ? h("div", { class: "scrim" }) : null;
  const el = h("div", {
    class: ["menu", "space-ver-menu", sheet && "sheet"],
    role: "dialog",
    "aria-label": "Space versions",
    tabindex: -1,
  });

  versions.forEach((v, idx) => {
    const metaText = `Version ${v.n} · ${ago(v.at)} · ${v.author}`;
    const row = h("div", { class: "ver-row" },
      h("div", { class: "ver-meta", title: v.at },
        h("span", { class: "ver-label" }, metaText),
        idx === 0 ? h("span", { class: "tag" }, "Current") : null,
        !v.ok ? h("span", { class: "tag ver-bad" }, "Has problems") : null),
      idx > 0
        ? h("button", {
          type: "button",
          class: "btn small",
          dataset: { tap: "extended" },
          onclick: () => {
            close(false);
            onRestore(v.n);
          },
        }, "Go back to this version")
        : null);
    el.appendChild(row);
  });

  if (scrim) document.body.appendChild(scrim);
  document.body.appendChild(el);
  if (!sheet) {
    const r = anchor?.isConnected
      ? anchor.getBoundingClientRect()
      : fallbackRect ?? { left: 16, top: 56, bottom: 56, width: 0, height: 0 };
    if (!placeOverlayInDuo(el, {
      x: r.left,
      y: r.bottom + 4,
      anchorX: r.left + r.width / 2,
      anchorY: r.top + r.height / 2,
    })) {
      const box = el.getBoundingClientRect();
      const pos = clampOverlayToDuo({ x: r.left, y: r.bottom + 4, w: r.width, h: 0 }, box.width, box.height);
      el.style.left = `${pos.left}px`;
      el.style.top = `${pos.top}px`;
    }
  }

  let closed = false;
  const stopOutside = sheet ? undefined : onOutside(el, () => close(true));
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };
  document.addEventListener("keydown", onKey, true);
  if (scrim) scrim.addEventListener("click", () => close(true));

  function close(restoreFocus: boolean): void {
    if (closed) return;
    closed = true;
    stopOutside?.();
    document.removeEventListener("keydown", onKey, true);
    scrim?.remove();
    el.remove();
    closeVersionMenu = undefined;
    if (restoreFocus && previous?.isConnected) previous.focus();
  }

  closeVersionMenu = () => close(false);
  const firstBtn = el.querySelector<HTMLButtonElement>("button");
  (firstBtn ?? el).focus();
}

/** Mount the space check and versions line into `appHeaderSlot` when `page` belongs to a space. */
export function mountSpaceHead(page: PageData): HTMLElement {
  const initialBot = botById(page.owner);
  if (
    isSpacePage(initialBot, page.path)
    && activeMount
    && activeMount.botId === initialBot!.id
    && activeMount.path === page.path
    && activeMount.host.isConnected
  ) {
    void activeMount.refresh();
    return activeMount.host;
  }

  unsubscribe?.();
  unsubscribe = undefined;
  activeMount = null;
  closeVersionMenu?.();
  closeVersionMenu = undefined;
  activeSpaceMeta = null;

  const startMode = spaceHeadMode();
  const host = h("span", { class: "space-controls hidden" });
  if (!isSpacePage(initialBot, page.path)) return host;

  const botId = initialBot!.id;
  let seq = 0;
  let lastCheck: SpaceCheck | null = null;
  let versions: SpaceVersion[] = [];
  let restoring = false;
  let renderedModeKey = spaceHeadModeKey(startMode);
  let botSnapshot = spaceBotSnapshot(initialBot);

  // Persistent unified controls and live region: stay mounted across refreshes so
  // screen readers hear genuine state/count changes once and keyboard focus is preserved.
  // The live region sits beside the button (never inside it) so the button keeps its own
  // accessible name from its visible label (or aria-label in short form) in every state.
  const stateLabel = h("span", { class: "space-state-label" });
  const stateLive = h("span", { class: "sr-only space-state-live", role: "status" });
  let stateClick: ((e: MouseEvent) => void) | null = null;
  const stateBtn = h("button", {
    type: "button",
    class: "space-state",
    dataset: { tap: "extended" },
    onclick: (e: MouseEvent) => stateClick?.(e),
  }, stateLabel) as HTMLButtonElement;
  let currentIcon = "";
  let currentIconSize = 0;
  let currentIconEl: Element | null = null;
  const setStateIcon = (kind: "" | "alert" | "clock", size = 14): void => {
    if (kind === currentIcon && size === currentIconSize) return;
    currentIconEl?.remove();
    currentIconEl = null;
    currentIcon = kind;
    currentIconSize = size;
    if (kind) {
      currentIconEl = icon(kind, size);
      stateBtn.prepend(currentIconEl);
    }
  };
  let lastLiveKey = "";

  const verLabelSpan = h("span", { class: "head-btn-label" });
  const verBtn = h("button", {
    type: "button",
    class: "btn small space-ver-btn",
    dataset: { tap: "extended" },
    "aria-haspopup": "dialog",
    onclick: (e: MouseEvent) => {
      if (!versions.length) return;
      openVersionsMenu(e.currentTarget as HTMLElement, versions, (n) => void restoreVersion(n, verBtn));
    },
  }, icon("history", 14), verLabelSpan) as HTMLButtonElement;

  const ensureUnifiedChildren = (wantState: boolean, wantVer: boolean): void => {
    if (stateLive.parentNode !== host) {
      replace(host, wantState ? stateBtn : null, stateLive, wantVer ? verBtn : null);
      return;
    }
    for (const ch of [...host.childNodes]) {
      if (ch !== stateBtn && ch !== stateLive && ch !== verBtn) ch.remove();
    }
    if (wantState) {
      if (stateBtn.parentNode !== host) host.insertBefore(stateBtn, stateLive);
    } else if (stateBtn.parentNode === host) {
      stateBtn.remove();
    }
    if (wantVer) {
      if (verBtn.parentNode !== host) host.append(verBtn);
    } else if (verBtn.parentNode === host) {
      verBtn.remove();
    }
  };

  host.append(stateLive);

  const restoreVersion = async (n: number, btn?: HTMLButtonElement): Promise<void> => {
    if (restoring) return;
    const confirmed = await confirmDialog(
      `Go back to version ${n}?`,
      "The current one stays in the list.",
      "Go back",
    );
    if (!confirmed) return;
    const run = async (): Promise<void> => {
      restoring = true;
      try {
        const res = await api.post<{ versions: SpaceVersion[]; check: SpaceCheck }>(
          `/api/bots/${encodeURIComponent(botId)}/space/restore`,
          { n },
        );
        lastCheck = res.check;
        versions = res.versions;
        draw();
        reloadApp();
        loadBotsSoon();
        void loadTree().catch(() => {});
        toast(`Restored version ${n}`);
      } catch (err) {
        fail(err);
      } finally {
        restoring = false;
      }
    };
    if (btn?.isConnected) await withButtonLoading(btn, run, "Restoring…");
    else await run();
  };

  const draw = (): void => {
    if (!host.isConnected) return;
    const active = document.activeElement;
    const focusedSel = active instanceof HTMLElement && host.contains(active)
      ? (active.matches(".space-state") ? ".space-state"
        : active.matches(".space-ver-btn") ? ".space-ver-btn"
        : null)
      : null;
    const restoreFocus = (): void => {
      if (!focusedSel) return;
      const cur = document.activeElement;
      if (cur instanceof HTMLElement && host.contains(cur) && cur.matches(focusedSel)) return;
      host.querySelector<HTMLButtonElement>(focusedSel)?.focus();
    };

    const mode = spaceHeadMode();
    renderedModeKey = spaceHeadModeKey(mode);
    const bot = botById(botId);
    if (!bot || !isSpacePage(bot, page.path) || !lastCheck) {
      activeSpaceMeta = null;
      host.className = "space-controls hidden";
      ensureUnifiedChildren(false, false);
      if (lastLiveKey !== "") {
        lastLiveKey = "";
        if (stateLive.textContent !== "") stateLive.textContent = "";
      }
      if (stateLabel.textContent !== "") stateLabel.textContent = "";
      setStateIcon("");
      return;
    }

    const latest = versions[0];
    const problems = lastCheck.problems;
    const staleCount = lastCheck.cards.filter((c) => c.stale).length;
    const hasProblems = !lastCheck.ok && problems.length > 0;
    activeSpaceMeta = { path: page.path, botId: bot.id, hasProblems, staleCount };

    const isShort = mode.stateForm === "short";
    const isSubline = mode.stateForm === "subline";
    const wantVer = mode.showVersion && Boolean(latest);
    const verLabel = latest ? `Version ${latest.n}` : "";
    if (latest) {
      if (verLabelSpan.textContent !== verLabel) verLabelSpan.textContent = verLabel;
      if (verBtn.title !== verLabel) verBtn.title = verLabel;
      if (verBtn.getAttribute("aria-label") !== verLabel) verBtn.setAttribute("aria-label", verLabel);
    }

    if (hasProblems) {
      const sub = isSubline
        ? pageSubline({ kind: "space", hasProblems: true, problemCount: problems.length, staleCount, version: latest?.n })
        : null;
      const label = sub ? sub.text : (problems.length === 1 ? "1 problem" : `${problems.length} problems`);
      const lastGood = versions.find((v) => v.ok);
      const liveKey = `problems:${problems.length}:${isSubline ? (latest?.n ?? "") : ""}`;
      const nextCls = isShort ? "space-state problems short" : "space-state problems";
      if (host.className !== "space-controls") host.className = "space-controls";
      if (stateBtn.className !== nextCls) stateBtn.className = nextCls;
      if (stateBtn.getAttribute("aria-haspopup") !== "menu") stateBtn.setAttribute("aria-haspopup", "menu");
      if (stateBtn.title !== label) stateBtn.title = label;
      if (isShort) {
        if (stateBtn.getAttribute("aria-label") !== label) stateBtn.setAttribute("aria-label", label);
        if (stateLabel.className !== "space-state-badge") stateLabel.className = "space-state-badge";
        if (stateLabel.getAttribute("aria-hidden") !== "true") stateLabel.setAttribute("aria-hidden", "true");
        const badgeText = String(problems.length);
        if (stateLabel.textContent !== badgeText) stateLabel.textContent = badgeText;
        setStateIcon("alert", 17);
      } else {
        if (stateBtn.hasAttribute("aria-label")) stateBtn.removeAttribute("aria-label");
        if (stateLabel.className !== "space-state-label") stateLabel.className = "space-state-label";
        if (stateLabel.hasAttribute("aria-hidden")) stateLabel.removeAttribute("aria-hidden");
        if (stateLabel.textContent !== label) stateLabel.textContent = label;
        setStateIcon(isSubline ? "" : "alert", 14);
      }
      if (liveKey !== lastLiveKey) {
        lastLiveKey = liveKey;
        stateLive.textContent = label;
      }
      stateClick = () => {
        const r = stateBtn.getBoundingClientRect();
        const items: MenuItem[] = problems.map((p) => ({ label: p.text, icon: "alert", run: () => {} }));
        if (lastGood || (isSubline && versions.length > 0)) {
          items.push("divider");
        }
        if (lastGood) {
          items.push({
            label: `Go back to version ${lastGood.n}`,
            icon: "undo",
            run: () => void restoreVersion(lastGood.n),
          });
        }
        if (isSubline && versions.length > 0) {
          items.push({
            label: "Versions",
            icon: "history",
            run: () => openVersionsMenu(stateBtn, versions, (n) => void restoreVersion(n), r),
          });
        }
        openMenu(items, {
          x: r.left,
          y: r.bottom + 4,
          anchorX: r.left + r.width / 2,
          anchorY: r.top + r.height / 2,
        });
      };
      ensureUnifiedChildren(true, wantVer);
    } else if (staleCount > 0) {
      const sub = isSubline
        ? pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount, version: latest?.n })
        : null;
      const label = sub ? sub.text : (staleCount === 1 ? "1 card to update" : `${staleCount} cards to update`);
      const liveKey = `stale:${staleCount}:${isSubline ? (latest?.n ?? "") : ""}`;
      const nextCls = isShort ? "space-state stale short" : "space-state stale";
      if (host.className !== "space-controls") host.className = "space-controls";
      if (stateBtn.className !== nextCls) stateBtn.className = nextCls;
      if (stateBtn.getAttribute("aria-haspopup") !== "menu") stateBtn.setAttribute("aria-haspopup", "menu");
      if (stateBtn.title !== label) stateBtn.title = label;
      if (isShort) {
        if (stateBtn.getAttribute("aria-label") !== label) stateBtn.setAttribute("aria-label", label);
        if (stateLabel.className !== "space-state-badge") stateLabel.className = "space-state-badge";
        if (stateLabel.getAttribute("aria-hidden") !== "true") stateLabel.setAttribute("aria-hidden", "true");
        const badgeText = String(staleCount);
        if (stateLabel.textContent !== badgeText) stateLabel.textContent = badgeText;
        setStateIcon("clock", 17);
      } else {
        if (stateBtn.hasAttribute("aria-label")) stateBtn.removeAttribute("aria-label");
        if (stateLabel.className !== "space-state-label") stateLabel.className = "space-state-label";
        if (stateLabel.hasAttribute("aria-hidden")) stateLabel.removeAttribute("aria-hidden");
        if (stateLabel.textContent !== label) stateLabel.textContent = label;
        setStateIcon(isSubline ? "" : "clock", 14);
      }
      if (liveKey !== lastLiveKey) {
        lastLiveKey = liveKey;
        stateLive.textContent = label;
      }
      stateClick = () => {
        const r = stateBtn.getBoundingClientRect();
        const items: MenuItem[] = [
          { label: `Ask ${bot.name} to update`, icon: "refresh", run: () => void askSpaceToUpdate(bot, page.path) },
        ];
        if (isSubline && versions.length > 0) {
          items.push("divider", {
            label: "Versions",
            icon: "history",
            run: () => openVersionsMenu(stateBtn, versions, (n) => void restoreVersion(n), r),
          });
        }
        openMenu(items, {
          x: r.left,
          y: r.bottom + 4,
          anchorX: r.left + r.width / 2,
          anchorY: r.top + r.height / 2,
        });
      };
      ensureUnifiedChildren(true, wantVer);
    } else if (isShort) {
      // Short form draws no button for a fresh space (LAYOUT.md C13.3).
      const liveKey = "fresh";
      if (liveKey !== lastLiveKey) {
        lastLiveKey = liveKey;
        if (stateLive.textContent !== "") stateLive.textContent = "";
      }
      setStateIcon("");
      if (host.className !== (wantVer ? "space-controls" : "space-controls hidden")) {
        host.className = wantVer ? "space-controls" : "space-controls hidden";
      }
      ensureUnifiedChildren(false, wantVer);
    } else {
      const builtAt = lastCheck.built_at ?? bot.space?.built_at ?? latest?.at;
      const when = ago(builtAt);
      const sub = isSubline
        ? pageSubline({ kind: "space", hasProblems: false, problemCount: 0, staleCount: 0, builtWhen: when, version: latest?.n })
        : null;
      const label = sub ? sub.text : (when ? `Fresh · ${when}` : "Fresh");
      const title = builtAt ? `${label} (${builtAt})` : label;
      const liveKey = "fresh";
      if (host.className !== "space-controls") host.className = "space-controls";
      if (stateBtn.className !== "space-state") stateBtn.className = "space-state";
      if (stateBtn.hasAttribute("aria-label")) stateBtn.removeAttribute("aria-label");
      if (stateLabel.className !== "space-state-label") stateLabel.className = "space-state-label";
      if (stateLabel.hasAttribute("aria-hidden")) stateLabel.removeAttribute("aria-hidden");
      if (versions.length) {
        if (stateBtn.getAttribute("aria-haspopup") !== "dialog") stateBtn.setAttribute("aria-haspopup", "dialog");
      } else if (stateBtn.hasAttribute("aria-haspopup")) {
        stateBtn.removeAttribute("aria-haspopup");
      }
      if (stateBtn.title !== title) stateBtn.title = title;
      setStateIcon("");
      if (liveKey !== lastLiveKey) {
        lastLiveKey = liveKey;
        if (stateLive.textContent !== "") stateLive.textContent = "";
      }
      if (stateLabel.textContent !== label) stateLabel.textContent = label;
      stateClick = (e: MouseEvent) => {
        if (!versions.length) return;
        openVersionsMenu(e.currentTarget as HTMLElement, versions, (n) => void restoreVersion(n, latest && wantVer ? verBtn : undefined));
      };
      ensureUnifiedChildren(true, wantVer);
    }

    restoreFocus();
  };

  const refresh = async (): Promise<void> => {
    const id = ++seq;
    try {
      const [report, verRes] = await Promise.all([
        api.get<SpaceReport>(`/api/bots/${encodeURIComponent(botId)}/space`),
        api.get<{ versions: SpaceVersion[] }>(`/api/bots/${encodeURIComponent(botId)}/space/versions`).catch(() => ({ versions: [] })),
      ]);
      if (id !== seq || !host.isConnected) return;
      lastCheck = report.check;
      versions = verRes.versions;
      draw();
    } catch {
      if (id !== seq || !host.isConnected) return;
      lastCheck = null;
      versions = [];
      draw();
    }
  };

  const unsub = store.on(["bots", "page", "duo", "layoutTick"], (s, changed) => {
    if (!host.isConnected || s.page?.path !== page.path) {
      unsub();
      if (unsubscribe === unsub) {
        unsubscribe = undefined;
        closeVersionMenu?.();
        closeVersionMenu = undefined;
      }
      if (activeMount?.host === host) activeMount = null;
      if (activeSpaceMeta?.path === page.path) activeSpaceMeta = null;
      return;
    }
    let shouldRefresh = changed.has("page");
    if (changed.has("bots")) {
      const nextSnapshot = spaceBotSnapshot(s.bots.find((bot) => bot.id === botId));
      shouldRefresh ||= nextSnapshot !== botSnapshot;
      botSnapshot = nextSnapshot;
    }
    if (shouldRefresh) void refresh();
    if (spaceHeadModeKey(spaceHeadMode(s)) !== renderedModeKey) draw();
  });
  unsubscribe = unsub;
  activeMount = {
    botId,
    path: page.path,
    host,
    refresh,
    latestVersion: () => versions[0],
    openVersions: (anchor?: HTMLElement, fallbackRect?: DOMRect) => {
      if (versions.length > 0) {
        openVersionsMenu(anchor, versions, (n) => void restoreVersion(n), fallbackRect);
        return;
      }
      void api.get<{ versions: SpaceVersion[] }>(`/api/bots/${encodeURIComponent(botId)}/space/versions`)
        .then((res) => {
          versions = res.versions;
          if (versions.length > 0) {
            openVersionsMenu(anchor, versions, (n) => void restoreVersion(n), fallbackRect);
          }
        })
        .catch(fail);
    },
  };

  void refresh();
  return host;
}
