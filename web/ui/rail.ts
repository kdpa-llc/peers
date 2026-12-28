/** Left icon rail for ordinary mode (C2.1) and the three open iPhone Duo positions (C11.1). */
import {
  crewPose, ownerOfPath, railCrewBudget, railCrewSignature, railOrder, railVisibleCount, railVisibleFaces,
  stripPageExt, type CrewPose,
} from "../lib/agents.ts";
import type { DuoMode } from "../lib/duo.ts";
import { frag, h, replace, setText } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { finishAfterMotion } from "../lib/motion.ts";
import { sidebarRequestFor } from "../lib/request-card.ts";
import {
  agentGroups, canDuoInlineTree, go, isDuoOpenRail, persist, sidebarForm, store, type State,
} from "../state.ts";
import type { BotStatus } from "../types.ts";
import { newTabButtonLabel } from "../lib/newsheet.ts";
import { roomCount } from "./home-view.ts";
import { onNewSheetUnsentChange, openNewSheet, unsentNewSheetCount } from "./newsheet.ts";
import { crew } from "./crew.ts";
import { openVaultMenu, revealInFiles } from "./menus.ts";
import { openPalette } from "./palette.ts";
import { repaintSidebarAgents, requestCardTrigger } from "./request-card.ts";
import { toggleTreePane } from "./tree.ts";

const POSE_LABEL: Record<CrewPose, string> = {
  needs: "needs you",
  working: "working",
  replied: "replied",
  quiet: "quiet",
};

function currentBotId(s: State): string | null {
  if (s.route.view === "page") {
    if (s.page && s.page.path === s.route.path && s.page.owner) return s.page.owner;
    return ownerOfPath(s.route.path, s.owners, s.bots) ?? null;
  }
  if (s.route.view === "sources") return s.route.bot;
  if (s.route.view === "bot") return s.route.id;
  return null;
}

function inboxInfo(s: State): { node: { path: string; type: "dir" | "file"; name: string } | undefined; count: number; active: boolean } {
  const top = s.tree?.children ?? [];
  const inbox = s.inbox ? top.find((c) => c.path === s.inbox) : undefined;
  const current = s.route.view === "page" ? s.route.path : "";
  if (inbox?.type === "dir") {
    const count = (inbox.children ?? []).filter((c) => c.type === "file").length;
    return { node: inbox, count, active: current.startsWith(`${inbox.path}/`) };
  }
  if (inbox) {
    return { node: inbox, count: 0, active: current === inbox.path };
  }
  return { node: undefined, count: 0, active: false };
}

/** Reveal the sidebar's paint after the shell changes its grid and hit boxes. */
function sidebarReveal(rail: HTMLElement): (mode: DuoMode | null, wide: boolean) => void {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let previousMode: DuoMode | null = null;
  let previousWide = false;
  let motion: Animation | undefined;
  let stopMotionWait: (() => void) | undefined;

  const clearMotion = (): void => {
    stopMotionWait?.();
    stopMotionWait = undefined;
    motion?.cancel();
    motion = undefined;
    rail.classList.remove("ar-covering");
    rail.style.removeProperty("--ar-cover-width");
    rail.classList.toggle("ar-wide", previousWide);
  };
  reduced.addEventListener("change", () => { if (reduced.matches) clearMotion(); });

  return (mode, wide) => {
    const wasWide = previousWide;
    const sameMode = mode === previousMode;
    previousMode = mode;
    previousWide = wide;
    if (mode === null || !sameMode || !rail.isConnected || reduced.matches) {
      clearMotion();
      return;
    }
    if (wasWide === wide) return;

    const style = getComputedStyle(rail);
    const narrowEdge = "calc(var(--ar-narrow-w, var(--app-rail-w)) + var(--ar-safe-left, 0px))";
    const wideEdge = "min(calc(var(--ar-wide-w, var(--tree-w)) + 32px), var(--ar-reveal-limit, 100vw))";
    const oldWidth = rail.getBoundingClientRect().width;
    const oldWideEdge = `min(${oldWidth + 32}px, var(--ar-reveal-limit, 100vw))`;
    // Leave room for the card shadow, bounded by the hinge in book posture.
    const clip = (right: string): string =>
      `polygon(-64px -64px, ${right} -64px, ${right} calc(100% + 64px), -64px calc(100% + 64px))`;
    const easing = style.getPropertyValue("--ease").trim();
    const from = motion ? style.clipPath : clip(wasWide ? oldWideEdge : narrowEdge);
    stopMotionWait?.();
    motion?.cancel();
    rail.classList.add("ar-wide");
    rail.classList.toggle("ar-covering", !wide);
    if (!wide) rail.style.setProperty("--ar-cover-width", `${oldWidth}px`);
    const animation = rail.animate(
      [{ clipPath: from }, { clipPath: clip(wide ? wideEdge : narrowEdge) }],
      { duration: 160, easing, fill: "both" },
    );
    motion = animation;
    stopMotionWait = finishAfterMotion([animation], clearMotion);
  };
}

export type RailSlots = {
  rail: HTMLElement;
  head: HTMLElement;
  switchRow: HTMLElement;
  content: HTMLElement;
  reveal: (mode: DuoMode | null, wide: boolean) => void;
};

export function mountRail(rail: HTMLElement): RailSlots {
  const markBtn = h("button", {
    class: "ar-mark",
    type: "button",
    "aria-label": "Vault menu",
    "aria-haspopup": "menu",
    onclick: () => openVaultMenu(markBtn),
  }, icon("layers", 20)) as HTMLButtonElement;

  const head = h("div", { class: "ar-head" }, markBtn);

  const homeCount = h("span", { class: "ar-count strong hidden", "aria-hidden": "true" });
  const homeBtn = h("button", {
    class: "ar-btn",
    type: "button",
    dataset: { nav: "home" },
    "aria-label": "Home",
    title: "Home",
    onclick: () => {
      const cur = store.get();
      if (isDuoOpenRail(cur)) {
        store.set({
          treeOpen: false,
          ...(cur.duo.mode === "open-vertical" ? { botCollapsed: true } : {}),
          ...(cur.duo.mode === "open-horizontal" || cur.duo.mode === "folded-book" ? { homeChat: false } : {}),
        });
      }
      go({ view: "today" });
    },
  }, icon("home", 20), h("span", { class: "ar-word" }, "Home"), " ", homeCount) as HTMLButtonElement;

  const inboxCount = h("span", { class: "ar-count hidden", "aria-hidden": "true" });
  const inboxBtn = h("button", {
    class: "ar-btn",
    type: "button",
    dataset: { nav: "inbox" },
    "aria-label": "Inbox",
    title: "Inbox",
    onclick: () => {
      const cur = store.get();
      const info = inboxInfo(cur);
      if (info.node?.type === "file") {
        go({ view: "page", path: info.node.path });
        return;
      }
      revealInFiles(info.node?.path ?? "", true);
    },
  }, icon("inbox", 20), h("span", { class: "ar-word" }, "Inbox"), " ", inboxCount) as HTMLButtonElement;

  const tasksCount = h("span", { class: "ar-count hidden", "aria-hidden": "true" });
  const tasksBtn = h("button", {
    class: "ar-btn",
    type: "button",
    dataset: { nav: "tasks" },
    "aria-label": "Tasks",
    title: "Tasks",
    onclick: () => {
      if (isDuoOpenRail(store.get())) store.set({ treeOpen: false });
      go({ view: "tasks" });
    },
  }, icon("tasks", 20), h("span", { class: "ar-word" }, "Tasks"), " ", tasksCount) as HTMLButtonElement;

  const searchBtn = h("button", {
    class: "ar-btn",
    type: "button",
    dataset: { nav: "search" },
    "aria-label": "Search",
    title: "Search (⌘K)",
    onclick: () => openPalette(),
  }, icon("search", 20), h("span", { class: "ar-word" }, "Search"), " ", h("kbd", { class: "ar-key kbd", "aria-hidden": "true" }, "⌘K")) as HTMLButtonElement;

  const navWrap = h("div", { class: "ar-nav" }, homeBtn, inboxBtn, tasksBtn, searchBtn);
  const sep = h("div", { class: "ar-sep", "aria-hidden": "true" });

  const toggleBtn = h("button", {
    class: "ar-toggle",
    type: "button",
    "aria-label": "Team",
    "aria-expanded": "false",
    title: "Team panel (⌘B)",
    onclick: () => {
      toggleBtn.focus({ preventScroll: true });
      if (sidebarForm() === "narrow") store.set({ sideView: "agents" });
      toggleTreePane();
    },
  }, icon("sidebarLeft", 20)) as HTMLButtonElement;

  const switchRow = h("div", { class: "ar-switch-row" }, toggleBtn);
  const content = h("div", { class: "ar-content", inert: true });
  const crewWrap = h("div", { class: "ar-crew" });

  const moreBtn = h("button", {
    class: "ar-more",
    type: "button",
    onclick: () => {
      const cur = store.get();
      store.set({ sideView: "agents" });
      persist("sideView", "agents");
      toggleBtn.focus({ preventScroll: true });
      if (sidebarForm() === "narrow") store.set({ sideView: "agents" });
      if (isDuoOpenRail(cur)) {
        if (canDuoInlineTree(cur)) {
          store.set({ duoInlineTreeHidden: false, treeOpen: false });
        } else {
          store.set({ treeOpen: true });
        }
        return;
      }
      store.set({ treeOpen: true });
    },
  }) as HTMLButtonElement;

  const settingsBtn = h("button", {
    class: "ar-settings",
    type: "button",
    "aria-label": "Settings",
    title: "Settings",
    onclick: () => {
      if (isDuoOpenRail(store.get())) store.set({ treeOpen: false });
      go({ view: "settings" });
    },
  }, icon("settings", 20), h("span", { class: "ar-word" }, "Settings")) as HTMLButtonElement;

  const newBtn = h("button", {
    class: "ar-btn room-new", type: "button", "aria-haspopup": "dialog",
    onclick: () => {
      if (sidebarForm() === "peek") store.set({ treeOpen: false });
      openNewSheet({ opener: newBtn });
    },
  }, icon("plus", 20), h("span", { class: "ar-word" }, "New"));
  const refreshNew = (num: number) => {
    newBtn.title = newTabButtonLabel(num);
    newBtn.setAttribute("aria-label", newBtn.title);
    newBtn.classList.toggle("has-unsent", num > 0);
  };
  refreshNew(unsentNewSheetCount());
  onNewSheetUnsentChange(refreshNew);
  const filesBtn = h("button", {
    class: "ar-btn room-files", type: "button", "aria-label": "Files", title: "Files",
    onclick: () => {
      store.set({ sideView: "files" });
      persist("sideView", "files");
      if (sidebarForm() === "narrow") toggleTreePane();
    },
  }, icon("files", 20), h("span", { class: "ar-word" }, "Files"));
  rail.append(head, navWrap, sep, switchRow, crewWrap, content, settingsBtn);
  navWrap.append(filesBtn);
  // The wide sidebar shares one footer row. The narrow rail ignores the wrapper.
  const foot = h("div", { class: "ar-room-foot" });
  if (foot) {
    settingsBtn.before(foot);
    foot.append(newBtn, settingsBtn);
  } else settingsBtn.before(newBtn);

  let measuredRailHeight = 0;
  let cachedCrewBudget: { totalSpace: number; moreSize: number } | null = null;
  let lastCrewSig = "";
  let lastChromeSig = "";
  let lastDuoOpen: boolean | null = null;
  let lastDuoMode = "";
  let lastInboxHidden: boolean | null = null;

  const measureCrewBudget = (): { totalSpace: number; moreSize: number } => {
    if (cachedCrewBudget) return cachedCrewBudget;
    const duoOpen = isDuoOpenRail(store.get());
    const railH = rail.clientHeight || measuredRailHeight;
    if (railH <= 0) {
      return { totalSpace: Math.max(0, window.innerHeight - 380), moreSize: 44 };
    }
    const railStyle = getComputedStyle(rail);
    const padY = (parseFloat(railStyle.paddingTop) || 0) + (parseFloat(railStyle.paddingBottom) || 0);
    const railGap = parseFloat(railStyle.rowGap || railStyle.gap) || 0;
    const crewStyle = getComputedStyle(crewWrap);
    const crewGap = parseFloat(crewStyle.rowGap || crewStyle.gap) || 4;
    const sepStyle = getComputedStyle(sep);
    const toggleInRail = !duoOpen;
    const fixedH =
      markBtn.offsetHeight
      + navWrap.offsetHeight
      + sep.offsetHeight
      + (parseFloat(sepStyle.marginTop) || 0)
      + (parseFloat(sepStyle.marginBottom) || 0)
      + (toggleInRail ? toggleBtn.offsetHeight : 0)
      + newBtn.offsetHeight + settingsBtn.offsetHeight;
    const gapCount = (toggleInRail ? 5 : 4) + (newBtn.offsetHeight ? 1 : 0);
    cachedCrewBudget = railCrewBudget({
      railHeight: railH,
      padY,
      fixedHeight: fixedH,
      railGap,
      gapCount,
      crewGap,
      duoOpen,
    });
    return cachedCrewBudget;
  };

  const renderFace = (bot: BotStatus, activeId: string | null, ask: ReturnType<typeof sidebarRequestFor>): HTMLButtonElement => {
    const pose = crewPose(bot);
    const stateLabel = bot.paused ? "paused" : POSE_LABEL[pose];
    const current = activeId === bot.id;
    const dot = pose === "needs" || pose === "working" || pose === "replied"
      ? h("span", { class: ["ar-dot", pose], "aria-hidden": "true" })
      : null;
    return h("button", {
      class: ["ar-face", current && "active"],
      type: "button",
      title: bot.name,
      ...requestCardTrigger(bot, "face", ask, `${bot.name}, ${stateLabel}`),
      "aria-current": current ? "true" : undefined,
    }, crew(bot, 34), dot) as HTMLButtonElement;
  };

  const renderCrew = (): void => {
    const s = store.get();
    const duoOpen = isDuoOpenRail(s);
    const ordered = railOrder(s.bots);
    const { totalSpace, moreSize } = measureCrewBudget();
    const visible = railVisibleCount(totalSpace, ordered.length, 44, 4, moreSize);
    const activeId = currentBotId(s);
    const shown = railVisibleFaces(ordered, visible, duoOpen, activeId);
    const form = sidebarForm(s);
    const asks = shown.map((bot) => sidebarRequestFor(form, bot, s.today));
    const sig = railCrewSignature(ordered, visible, activeId, agentGroups(), duoOpen)
      + JSON.stringify(asks.map((ask) => ask && [ask.thread_id, ask.message_id, ask.question, ask.answers]));
    if (sig === lastCrewSig) return;
    lastCrewSig = sig;
    const items: Node[] = shown.map((b, i) => renderFace(b, activeId, asks[i]));
    crewWrap.classList.toggle("hidden", items.length === 0);
    repaintSidebarAgents(crewWrap, frag(items));
    const overflow = ordered.length - shown.length;
    if (overflow > 0) {
      const label = `${overflow} more agent${overflow === 1 ? "" : "s"}`;
      setText(moreBtn, `+${overflow}`);
      moreBtn.title = label;
      moreBtn.setAttribute("aria-label", `Show ${label}`);
      if (moreBtn.parentElement !== rail) rail.insertBefore(moreBtn, foot ?? (newBtn.parentElement === rail ? newBtn : settingsBtn));
    } else if (moreBtn.parentElement === rail) {
      moreBtn.remove();
    }
  };

  const setCurrent = (btn: HTMLButtonElement, active: boolean): void => {
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  };

  const setBadge = (el: HTMLElement, n: number): void => {
    setText(el, n > 0 ? String(n) : "");
    el.classList.toggle("hidden", n <= 0);
  };

  const renderChrome = (): void => {
    const s = store.get();
    const duoOpen = isDuoOpenRail(s);
    const vaultName = s.vault?.name || "Vault";
    const needs = roomCount(s.today);
    const inbox = inboxInfo(s);
    const inboxLabel = duoOpen && inbox.node?.type === "file"
      ? stripPageExt(inbox.node.name)
      : inbox.node?.name || "Inbox";
    const inboxHidden = duoOpen && !inbox.node;
    const tasksOpen = s.today?.tasks_overdue ?? 0;
    const form = sidebarForm(s);
    const chromeSig = [
      duoOpen ? 1 : 0, s.duo.mode, vaultName, needs, inboxLabel, inboxHidden ? 1 : 0,
      inbox.count, inbox.active ? 1 : 0, tasksOpen, form, s.route.view,
    ].join("\x1f");
    if (chromeSig === lastChromeSig) return;
    lastChromeSig = chromeSig;

    if (duoOpen !== lastDuoOpen) {
      lastDuoOpen = duoOpen;
      rail.classList.toggle("ar-duo", duoOpen);
      if (duoOpen) {
        sep.after(inboxBtn);
        navWrap.append(switchRow);
        replace(toggleBtn, icon("agents", 20));
        toggleBtn.title = "Team";
      } else {
        if (inboxBtn.parentElement !== navWrap) homeBtn.after(inboxBtn);
        sep.after(switchRow);
        replace(toggleBtn, icon("sidebarLeft", 20));
        toggleBtn.title = "Team panel (⌘B)";
      }
      measuredRailHeight = 0;
      cachedCrewBudget = null;
      lastCrewSig = "";
    }
    if (s.duo.mode !== lastDuoMode) {
      lastDuoMode = s.duo.mode;
      measuredRailHeight = 0;
      cachedCrewBudget = null;
      requestAnimationFrame(() => onRailResize(true));
    }
    if (inboxHidden !== lastInboxHidden) {
      lastInboxHidden = inboxHidden;
      cachedCrewBudget = null;
    }

    markBtn.title = vaultName;
    markBtn.setAttribute("aria-label", `${vaultName}, vault menu`);

    setBadge(homeCount, needs);
    homeBtn.setAttribute("aria-label", needs > 0 ? (`Home, ${needs} ${needs === 1 ? "item needs" : "items need"} your attention`) : "Home");
    setCurrent(homeBtn, s.route.view === "today" || s.route.view === "needs");

    inboxBtn.classList.toggle("hidden", inboxHidden);
    setText(inboxBtn.querySelector(".ar-word")!, duoOpen ? inboxLabel : "Inbox");
    setBadge(inboxCount, inbox.count);
    inboxBtn.title = inboxLabel;
    const inboxName = !duoOpen && inboxLabel !== "Inbox" ? "Inbox, " + inboxLabel : inboxLabel;
    inboxBtn.setAttribute("aria-label", inbox.count > 0 ? `${inboxName}, ${inbox.count}` : inboxName);
    setCurrent(inboxBtn, inbox.active);

    setBadge(tasksCount, tasksOpen);
    tasksBtn.title = tasksOpen ? `Tasks, ${tasksOpen} overdue` : "Tasks";
    tasksBtn.setAttribute("aria-label", tasksOpen > 0 ? `Tasks, ${tasksOpen} ${"overdue"}` : "Tasks");
    setCurrent(tasksBtn, s.route.view === "tasks");

    const expanded = form === "pinned" || form === "peek" || form === "column";
    searchBtn.setAttribute("aria-label", expanded && !duoOpen ? "Search ⌘K" : "Search");
    searchBtn.setAttribute("aria-keyshortcuts", "Meta+k Control+k");
    filesBtn.classList.toggle("hidden", expanded || duoOpen);
    toggleBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    toggleBtn.classList.toggle("active", expanded);

    setCurrent(settingsBtn, s.route.view === "settings");
  };

  const onRailResize = (force = false): void => {
    const hNow = rail.clientHeight;
    if (hNow > 0 && (force || hNow !== measuredRailHeight)) {
      measuredRailHeight = hNow;
      cachedCrewBudget = null;
      renderCrew();
    }
  };

  if (typeof ResizeObserver !== "undefined") {
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        onRailResize();
      });
    });
    ro.observe(rail);
  }
  window.addEventListener("resize", () => onRailResize());

  store.on([
    "vault", "user", "today", "tasks", "tree", "inbox", "route",
    "treeMode", "treeOpen", "duoInlineTreeHidden", "botCollapsed", "homeChat", "duo", "layoutTick",
  ], renderChrome);
  store.on(["bots", "owners", "route", "page", "layout", "duo", "today", "layoutTick"], (_state, changed) => {
    if (changed.has("duo") || changed.has("layoutTick")) cachedCrewBudget = null;
    renderCrew();
  });
  renderChrome();
  renderCrew();
  requestAnimationFrame(() => onRailResize(true));
  return { rail, head, switchRow, content, reveal: sidebarReveal(rail) };
}
