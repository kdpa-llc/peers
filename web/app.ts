/** Peers web client: shell, boot, live updates, global keys. */
import { isCommenting } from "./lib/comments.ts";
import { frag, h, isTyping, mod, readingAnchor, replace, replaceAround } from "./lib/dom.ts";
import { icon } from "./lib/icons.ts";
import { setUnauthorizedHandler } from "./lib/api.ts";
import { companionFormFor, coverCapsuleCount, coverNeedsLabel, crewPose, needsCount, type CoverCapsuleMetrics } from "./lib/agents.ts";
import { roomsEnabled, roomsRequested, roomsWithdrawn } from "./lib/rooms.ts";
import { hasCaptureDrafts } from "./ui/rooms-capture.ts";
import { clearReadingDrafts, hasReadingDrafts } from "./lib/rooms-reading.ts";
import { roomCount } from "./ui/rooms-home.ts";
import { vaultTodayIso } from "./lib/tasks.ts";
import { newTabButtonLabel } from "./lib/newsheet.ts";
import { applyDuoToDom, watchCoverKeyboard, watchDuo } from "./lib/duo-browser.ts";
import { connect } from "./lib/events.ts";
import {
  applyRoute, applyTheme, forgetDecisions, finishLevelSwitch, botById, closeCompanion, currentPlaceBot, fail, go, goBack, isChatVisible, isCompanionOpen, isDuoOpenRail, isMobile, isOrdinaryMode, isPhoneTabMode, isTreeFloating, sidebarForm, loadBotsSoon, loadConversation, loadNotes, loadState, loadTasks, loadThreads, loadToday, loadTree,
  markVisibleThreadRead, tasksFromPage, openCompanion, openThread, persist, refreshPage, restoreFilesVisit, routeFromHash, routeHash, selectBot, setToast, showChat, showTab, store, syncDuo, updateBotActivity, updateThreadStream, type State,
} from "./state.ts";
import { appFilesChanged } from "./ui/apppage.ts";
import { dismissBotChat, invalidateModelsCache, mountBot, startNewBotConversation, toggleBotPane } from "./ui/bot.ts";
import { canMarkCurrentPage, markToolsFor, showToast, withButtonLoading } from "./ui/common.ts";
import { crew, preloadCrew } from "./ui/crew.ts";
import { focusCompanionDock } from "./ui/dock.ts";
import { resetHomeLead } from "./ui/home.ts";
import { openCurrentPageMenu, revealInFiles } from "./ui/menus.ts";
import { clearNewSheetSession, closeNewSheet, onNewSheetUnsentChange, openNewSheet, unsentNewSheetCount } from "./ui/newsheet.ts";
import { handlePageKeys } from "./ui/notes.ts";
import { commentButton, commentTray } from "./ui/comments.ts";
import { onCommentDraftsChanged, reconcileCommentRemovals, resumeCommentDrafts } from "./ui/comment-drafts.ts";
import { mountCommentRecovery } from "./ui/comment-recovery.ts";
import { mountPage, syncPageHeader } from "./ui/page.ts";
import { handleNeedsKeys } from "./ui/needs.ts";
import { showPairing } from "./ui/pair.ts";
import { closePalette, isPaletteOpen, openPalette, paletteMode } from "./ui/palette.ts";
import { mountRail } from "./ui/rail.ts";
import { homeAsks } from "./ui/today.ts";
import { closeTreePane, mountTree, toggleTreePane } from "./ui/tree.ts";

function setBootStage(stage: string): void {
  document.documentElement.dataset.peersBootStage = stage;
}

function markBooted(): void {
  document.documentElement.dataset.peersBooted = "1";
  document.documentElement.dataset.peersBootStage = "ready";
}

setBootStage("module");
setToast(showToast);
applyTheme(store.get().theme);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(store.get().theme));

function shell(): HTMLElement {
  const root = h("div", { class: "app", id: "app", dataset: { peersApp: "1" } });
  const bannerInner = h("div", { class: "banner-inner" });
  const commentRecovery = mountCommentRecovery();
  const banner = h("div", { class: "banner" }, bannerInner, commentRecovery);
  const appRail = h("nav", { class: "app-rail", "aria-label": "Places and team" });
  const tree = h("aside", { class: "pane tree-pane", "aria-label": "Vault" });
  const page = h("main", { class: "pane page-pane", "aria-label": "Page" });
  const hinge = h("div", { class: "duo-hinge", "aria-hidden": "true" });
  const bot = h("aside", { class: "pane bot-pane", "aria-label": "Bot" });
  const companionScrim = h("div", {
    class: "companion-scrim", "aria-hidden": "true", onclick: dismissCompanion,
  });
  const r1 = h("div", { class: "resizer", dataset: { for: "tree" }, role: "separator", "aria-label": "Resize sidebar" });
  const r2 = h("div", { class: "resizer", dataset: { for: "bot" }, role: "separator", "aria-label": "Resize chat pane" });
  const tabbar = h("nav", { class: "tabbar", "aria-label": "Sections" });
  root.append(banner, appRail, tree, r1, page, hinge, r2, companionScrim, bot, tabbar);
  const rail = mountRail(appRail);
  mountTree(tree, rail);
  mountPage(page);
  mountBot(bot);
  watchCoverKeyboard(root);
  resizable(r1, "--tree-w", 240, 360, "treeW", 1);
  resizable(r2, "--bot-w", 320, 520, "botW", -1);

  let savedPageScroll = 0;
  let savedPageRoute = "";
  let wasOrdinary = false;
  const routeKey = (r: State["route"]): string => r.view === "page" ? `p:${r.path}` : r.view === "bot" ? `b:${r.id}` : r.view;

  const renderLayout = (_state?: State, changed?: Set<keyof State>): void => {
    const s = store.get();
    const prevScreen = root.dataset.screen;
    const sc = page.querySelector<HTMLElement>(".page-scroll");
    // Pin a real passage, not the old pixel coordinate, when closing a companion
    // reflows the page. WebKit lacks the equivalent of Chromium's scroll anchoring.
    const anchor = roomsEnabled("reading") && s.route.view === "page" && changed?.has("botCollapsed")
      && sc?.scrollTop && sc.clientHeight ? readingAnchor(sc) : null;
    if (prevScreen === "page" && s.screen === "chat" && sc) {
      savedPageScroll = sc.scrollTop;
      savedPageRoute = routeKey(s.route);
    }
    const form = sidebarForm(s);
    const ordinary = isOrdinaryMode(s);
    const duoSidebar = isDuoOpenRail(s);
    const inlineTree = form === "column";
    const isWideView = s.duo.mode === "none"
      && (s.route.view === "today" || s.route.view === "tasks" || s.route.view === "settings" || s.route.view === "needs")
      && !s.homeChat;
    const treeFloating = isTreeFloating(s);
    const companionOpen = isCompanionOpen(s);
    const companionDrawer = companionFormFor({ ordinary, width: window.innerWidth }) === "drawer";
    const panelPinned = form === "pinned";
    const leftOrdinary = wasOrdinary && !ordinary;
    wasOrdinary = ordinary;
    const clearPeek = s.treeOpen && (panelPinned || inlineTree || leftOrdinary);
    if (clearPeek) store.set({ treeOpen: false });
    const treeOpen = clearPeek ? false : s.treeOpen;
    const panelPeek = form === "peek";
    if (ordinary && form === "narrow" && root.classList.contains("panel-peek") && changed?.has("route")) {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        const lostFocus = active === document.body
          || (appRail.contains(active) && !active?.getClientRects().length);
        if (sidebarForm() === "narrow" && lostFocus) {
          appRail.querySelector<HTMLButtonElement>(".ar-toggle")?.focus({ preventScroll: true });
        }
      });
    }
    const hasDock = ordinary && !companionOpen && Boolean(currentPlaceBot(s));
    const treeDocked = !isMobile() && s.duo.mode === "none" && panelPinned;
    rail.reveal(ordinary || duoSidebar ? s.duo.mode : null, panelPinned || panelPeek || inlineTree);
    root.classList.toggle("panel-pinned", panelPinned);
    root.classList.toggle("panel-peek", panelPeek);
    root.classList.toggle("companion-open", ordinary && companionOpen);
    root.classList.toggle("companion-drawer", companionDrawer);
    root.classList.toggle("companion-pinned", ordinary && s.companionPinned);
    root.classList.toggle("has-dock", hasDock);
    root.classList.toggle("tree-collapsed", ordinary ? false : s.treeCollapsed);
    root.classList.toggle("bot-collapsed", ordinary ? !companionOpen : s.botCollapsed);
    root.classList.toggle("tree-floating", ordinary ? !panelPinned : treeFloating);
    root.classList.toggle("tree-docked", treeDocked);
    root.classList.toggle("tree-open", form !== "legacy" ? panelPeek : (treeOpen && treeFloating));
    root.classList.toggle("duo-inline-tree", inlineTree);
    root.classList.toggle("home", s.route.view === "today" && !s.homeChat);
    root.classList.toggle("wide-view", isWideView);
    appRail.classList.toggle("tree-pane", ordinary);
    rail.content.inert = !panelPinned && !panelPeek && !inlineTree;
    // Phone sheets mark the background they own with aria-hidden.
    page.inert = panelPeek || (companionDrawer && companionOpen) || page.getAttribute("aria-hidden") === "true";
    bot.inert = panelPeek || (ordinary && !companionOpen) || bot.getAttribute("aria-hidden") === "true";
    root.dataset.tab = s.tab;
    root.classList.toggle("room-task-root", roomsEnabled("shell") && isPhoneTabMode(s) && s.route.view === "tasks" && s.screen !== "chat");
    root.classList.toggle("room-task-scoped", roomsEnabled("tasks") && s.route.view === "tasks" && (!!s.route.bot || tasksFromPage()));
    root.dataset.screen = s.screen;
    root.dataset.chatFrom = s.chatFrom;
    applyDuoToDom(s.duo, root);
    syncPageHeader();
    if (prevScreen === "chat" && s.screen === "page" && sc && savedPageRoute === routeKey(s.route)) {
      sc.scrollTop = savedPageScroll;
    }
    if (anchor) requestAnimationFrame(anchor);
    const cover = s.duo.coverRail !== "none";
    const recoveryHost = s.screen === "chat" && (cover || isPhoneTabMode(s)) ? bot
      : cover && s.screen === "root" && (s.tab === "files" || s.tab === "agents") ? tree
      : cover || s.duo.mode === "folded-book" || s.duo.mode === "folded-l" ? page : banner;
    if (commentRecovery.parentElement !== recoveryHost) {
      if (recoveryHost !== banner) recoveryHost.prepend(commentRecovery);
      else banner.append(commentRecovery);
    }
    replace(bannerInner,
      s.connection === "offline"
        ? h("div", { class: "conn-banner", role: "status" },
            h("span", { class: "spinner", "aria-hidden": "true" }),
            h("span", { class: "shimmer-text" }, "Offline. Reconnecting…"))
        : roomsWithdrawn()
          ? h("div", { class: "conn-banner room-withdrawn", role: "status" },
              "Some Rooms features are paused. Copy your drafts before reloading.")
          : null);
    const needs = roomsEnabled("decisions") ? roomCount(s.today) : needsCount(s.today);
    if (ordinary || duoSidebar) {
      replace(tabbar);
    } else if (s.duo.coverRail !== "none") {
      renderCoverRail(tabbar, s, needs, tab);
    } else {
      const hasSendAgent = s.bots.some((b) => !b.archived);
      if (roomsEnabled("shell")) {
        const active = s.route.view === "tasks";
        const overdue = s.today?.tasks_overdue;
        const tasks = h("button", {
          type: "button", class: ["tab-item", active && "active"], dataset: { tab: "tasks" },
          "aria-label": overdue ? "Tasks, " + (overdue > 99 ? "99+ overdue (" + overdue + " total)" : overdue + " overdue") : "Tasks",
          "aria-current": active ? "page" : undefined,
          onclick: () => { closePalette(); go({ view: "tasks" }); },
        }, icon("roomsTasks", 24), h("span", null, "Tasks"), " ",
        overdue ? h("span", { class: "room-overdue", "aria-hidden": "true" }, overdue > 99 ? "99+" : String(overdue)) : null);
        const remaining = unsentNewSheetCount();
        const label = newTabButtonLabel(remaining);
        const newButton = roomsEnabled("capture") || hasSendAgent ? h("button", {
          class: "tab-new", type: "button", "aria-label": label, "aria-haspopup": "dialog", title: label,
          onclick: (event: MouseEvent) => { closePalette({ restoreFocus: false }); openNewSheet({ opener: event.currentTarget as HTMLElement }); },
        }, icon("plus", 26), remaining ? h("span", { class: "tab-dot", "aria-hidden": "true" }) : null) : null;
        const focus = tabbar.querySelector<HTMLButtonElement>("button:focus");
        const menu = frag(tab("home", icon("roomsHome", 24), "Home", 0), tab("agents", icon("roomsTeam", 24), "Team", 0), tasks,
          tab("files", icon("roomsFiles", 24), "Files", 0), newButton);
        // Reuse a focused tab when an event refreshes the counts.
        const next = focus && menu.querySelector<HTMLButtonElement>(focus.dataset.tab ? '[data-tab="' + focus.dataset.tab + '"]' : ".tab-new");
        if (focus && next) {
          focus.className = next.className;
          for (const key of ["aria-current", "aria-label", "title"]) {
            if (next.hasAttribute(key)) focus.setAttribute(key, next.getAttribute(key)!);
            else focus.removeAttribute(key);
          }
          replace(focus, ...next.childNodes);
          replaceAround(tabbar, menu, focus, next);
        } else replace(tabbar, menu);
        return;
      }
      const unsent = unsentNewSheetCount();
      const newLabel = newTabButtonLabel(unsent);
      const team = tab("agents", icon("agents", 24), "Team", 0);
      const focusedTeam = tabbar.querySelector<HTMLButtonElement>("button[data-tab='agents']:focus");
      const tabs = frag(
        tab("home", icon("home", 24), "Home", needs),
        team,
        hasSendAgent
          ? h("button", {
              class: "tab-new",
              type: "button",
              "aria-label": newLabel,
              "aria-haspopup": "dialog",
              title: newLabel,
              onclick: (event: MouseEvent) => { closePalette({ restoreFocus: false }); openNewSheet({ opener: event.currentTarget as HTMLElement }); },
            },
              icon("plus", 24),
              unsent > 0 ? h("span", { class: "tab-dot", "aria-hidden": "true" }) : null)
          : null,
        tab("files", icon("folder", 24), "Files", 0),
        h("button", {
          class: "tab-item",
          type: "button",
          "aria-label": "Search",
          onclick: () => { closeNewSheet({ restoreFocus: false, immediate: true }); openPalette(); },
        }, icon("search", 24), h("span", null, "Search")));
      if (focusedTeam?.getClientRects().length && getComputedStyle(focusedTeam).visibility === "visible") {
        focusedTeam.className = team.className;
        if (team.classList.contains("active")) focusedTeam.setAttribute("aria-current", "page");
        else focusedTeam.removeAttribute("aria-current");
        replaceAround(tabbar, tabs, focusedTeam, team);
      } else replace(tabbar, tabs);
    }
  };
  let coverRailDeferred = false;
  let coverRailMounted = false;
  const cssPx = (raw: string | null | undefined): number => {
    const n = Number.parseFloat(raw ?? "");
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const renderCoverRail = (
    railEl: HTMLElement,
    s: State,
    needs: number,
    tabFn: (id: State["tab"], glyph: Node, label: string, count: number) => HTMLElement,
  ): void => {
    const actions: Node[] = [];
    let navItems: Node[] = [];
    const isPage = s.screen === "page";
    const isChat = s.screen === "chat";
    const isLandscape = s.duo.mode === "closed-landscape";
    const marking = !isLandscape && isPage && isCommenting(s);
    const hasVault = s.bots.some((b) => b.kind === "vault");
    const searchOpen = isPaletteOpen() && paletteMode() !== "capture";
    const makeSearchBtn = (): HTMLElement =>
      h("button", {
        class: searchOpen ? "active" : undefined,
        type: "button",
        "aria-current": searchOpen ? "page" : undefined,
        "aria-label": "Search",
        title: "Search",
        onclick: () => {
          if (isPaletteOpen()) {
            if (paletteMode() === "capture") {
              closePalette({ restoreFocus: false });
              openPalette("", { mode: "search" });
            } else {
              closePalette();
            }
          } else {
            openPalette();
          }
        },
      }, icon("search", 20), h("span", null, "Search"));

    const makeNewBtn = (): HTMLElement => {
      if (roomsEnabled("capture")) return h("button", {
        class: "duo-rail-btn", type: "button", title: "New", "aria-label": newTabButtonLabel(unsentNewSheetCount()),
        "aria-haspopup": "dialog", onclick: (event: MouseEvent) => { closePalette({ restoreFocus: false }); openNewSheet({ opener: event.currentTarget as HTMLElement }); },
      }, icon("plus", 19));
      const capOpen = isPaletteOpen() && paletteMode() === "capture";
      return h("button", {
        class: ["duo-rail-btn", capOpen && "primary"],
        type: "button",
        "aria-label": "New",
        "aria-expanded": capOpen ? "true" : "false",
        title: "New",
        onclick: () => {
          if (isPaletteOpen()) {
            if (paletteMode() === "capture") {
              closePalette();
              return;
            }
            closePalette({ restoreFocus: false });
          }
          openPalette("", { mode: "capture" });
        },
      }, icon(capOpen ? "x" : "plus", 18));
    };

    const owner = s.route.view === "page" && s.page && s.page.path === s.route.path
      ? (botById(s.page.owner) ?? botById(s.botId))
      : s.route.view === "sources"
        ? botById(s.route.bot)
        : s.route.view === "bot"
          ? botById(s.route.id)
          : undefined;

    if (isLandscape) {
      if (isPage) {
        actions.push(h("button", {
          class: "duo-rail-btn",
          type: "button",
          "aria-label": "Back",
          title: "Back",
          onclick: () => {
            closePalette();
            if (isCommenting(store.get())) store.set({ tool: "read" });
            else goBack();
          },
        }, icon("chevronLeft", 18)));
      } else if (isChat) {
        const backLabel = s.chatFrom === "page" ? "Back to the page" : "Back";
        actions.push(h("button", {
          class: "duo-rail-btn",
          type: "button",
          "aria-label": backLabel,
          title: backLabel,
          onclick: () => { closePalette(); dismissBotChat(); },
        }, icon("chevronLeft", 18)));
      } else {
        if ((hasVault || roomsEnabled("capture")) && !(roomsEnabled("decisions") && roomsEnabled("shell") && s.tab === "home")) actions.push(makeNewBtn());
      }
    } else if (isPage) {
      if (marking) {
        const comment = commentButton("cover", closePalette);
        comment.update(s);
        actions.push(comment.button);
        for (const { tool, icon: ic, label } of markToolsFor(s)) {
          const active = s.tool === tool;
          actions.push(h("button", {
            class: ["duo-rail-btn", active && "primary"],
            type: "button",
            "aria-pressed": active ? "true" : "false",
            "aria-label": label,
            dataset: { tool },
            title: label,
            onclick: () => { closePalette(); store.set({ tool }); },
          }, icon(ic, 17)));
        }
      } else {
        actions.push(h("button", {
          class: "duo-rail-btn",
          type: "button",
          "aria-label": "Back",
          title: "Back",
          onclick: () => { closePalette(); goBack(); },
        }, icon("chevronLeft", 18)));
        if (owner) {
          const pose = crewPose(owner);
          const dot = pose === "needs" || pose === "working" || pose === "replied"
            ? h("span", { class: ["ar-dot", pose], "aria-hidden": "true" })
            : null;
          actions.push(h("button", {
            class: "duo-rail-ask",
            type: "button",
            "aria-label": `Ask ${owner.name}`,
            title: `Ask ${owner.name}`,
            onclick: () => {
              closePalette();
              selectBot(owner.id);
              showChat();
            },
          }, crew(owner, 30), dot));
        }
        if (s.route.view === "page" && s.page) {
          const moreBtn = h("button", {
            class: "duo-rail-btn",
            type: "button",
            "aria-label": "More",
            "aria-haspopup": "menu",
            title: "More",
            onclick: () => { closePalette(); openCurrentPageMenu(moreBtn); },
          }, icon("more", 18)) as HTMLButtonElement;
          actions.push(moreBtn);
        }
      }
      const tray = commentTray("cover", closePalette);
      tray.update(s);
      if (!tray.send.classList.contains("hidden")) actions.push(tray.send);
      if (marking && tray.discard && !tray.discard.classList.contains("hidden")) actions.push(tray.discard);
    } else if (isChat) {
      const backLabel = s.chatFrom === "page" ? "Back to the page" : "Back";
      actions.push(
        h("button", {
          class: "duo-rail-btn",
          type: "button",
          "aria-label": backLabel,
          title: backLabel,
          onclick: () => { closePalette(); dismissBotChat(); },
        }, icon("chevronLeft", 18)),
        h("button", {
          class: "duo-rail-btn",
          type: "button",
          "aria-label": "New conversation",
          title: "New conversation",
          onclick: () => { closePalette(); startNewBotConversation(); },
        }, icon("plus", 18)),
      );
    } else {
      if (hasVault || roomsEnabled("capture")) actions.push(makeNewBtn());
      if (needs > 0 && s.today) {
        const firstAsk = homeAsks(s.today)[0];
        if (firstAsk) {
          const name = firstAsk.bot?.name ?? firstAsk.name;
          const label = coverNeedsLabel(name, needs);
          const botId = firstAsk.bot?.id ?? firstAsk.answers?.botId;
          actions.push(h("button", {
            class: "duo-rail-btn duo-rail-needs",
            type: "button",
            dataset: botId ? { bot: botId } : undefined,
            "aria-label": label,
            title: label,
            onclick: () => {
              closePalette();
              resetHomeLead();
              showTab("home");
              store.set({ layoutTick: store.get().layoutTick + 1 });
              const focusFirst = (): void => {
                void page.offsetHeight;
                const sc = page.querySelector<HTMLElement>(".page-scroll");
                if (sc) sc.scrollTop = 0;
                const btn = page.querySelector<HTMLButtonElement>(
                  ".today .room-choice, .today .home-needs .req-row.lead .req-actions button, .today .home-needs .req-row button:not(.req-copy)",
                );
                if (btn) btn.focus();
                else page.querySelector<HTMLElement>(".today h1.home-title")?.focus();
              };
              queueMicrotask(focusFirst);
            },
          },
            crew(firstAsk.bot, 30, { pose: firstAsk.pose }),
            h("span", { class: "duo-rail-badge", "aria-hidden": "true" }, String(needs))));
        }
      }
    }

    if (isPage || isChat) {
      const activeBot = isChat ? botById(s.botId) : owner;
      navItems = [
        h("button", {
          type: "button",
          "aria-label": "Home",
          title: "Home",
          onclick: () => { closePalette(); showTab("home"); },
        }, icon("home", 20), h("span", null, "Home"),
          needs > 0 ? h("span", { class: "tab-dot", role: "img", "aria-label": needs === 1 ? "1 thing needs you" : `${needs} things need you` }) : null),
        h("button", {
          type: "button",
          "aria-label": "Team",
          title: "Team",
          onclick: () => { closePalette(); showTab("agents"); },
        }, icon("agents", 20), h("span", null, "Team")),
        h("button", {
          type: "button",
          "aria-label": "Files",
          title: "Files",
          onclick: () => {
            closePalette();
            if (isPage && s.route.view === "page" && s.page) revealInFiles(s.page.path, false);
            else if (activeBot?.path) revealInFiles(activeBot.path, activeBot.kind === "folder");
            else showTab("files");
          },
        }, icon("folder", 20), h("span", null, "Files")),
        makeSearchBtn(),
      ];
    } else {
      navItems = [
        tabFn("home", icon("home", 20), "Home", needs),
        tabFn("agents", icon("agents", 20), "Team", 0),
        tabFn("files", icon("folder", 20), "Files", 0),
        makeSearchBtn(),
      ];
    }

    if (roomsEnabled("shell")) {
      // In the short sideways strip retain all four destinations. Search stays in the
      // header there. On a taller strip it remains available as an extra shortcut.
      navItems.splice(2, 0, h("button", {
        type: "button", "aria-label": "Tasks", "aria-current": s.route.view === "tasks" ? "page" : undefined,
        title: "Tasks", onclick: () => { closePalette(); go({ view: "tasks" }); },
      }, icon("tasks", 20), h("span", null, "Tasks")));
    }
    const clearTop = h("div", { class: "duo-rail-clear-top", "aria-hidden": "true" });
    const actionsWrap = actions.length ? h("div", { class: "duo-rail-actions" }, ...actions) : null;
    const spacer = h("div", { class: "duo-rail-spacer", "aria-hidden": "true" });
    const nav = h("div", { class: "duo-rail-nav" }, ...navItems);
    const bottomWrap = h("div", { class: "duo-rail-bottom" }, nav);
    const clearBottom = h("div", { class: "duo-rail-clear-bottom", "aria-hidden": "true" });
    replace(railEl, clearTop, actionsWrap, spacer, bottomWrap, clearBottom);

    if (!railEl.isConnected) {
      if (!coverRailMounted && !coverRailDeferred) {
        coverRailDeferred = true;
        requestAnimationFrame(() => {
          coverRailDeferred = false;
          if (railEl.isConnected) renderLayout();
        });
      }
      return;
    }
    coverRailMounted = true;

    const firstAction = actionsWrap?.firstElementChild as HTMLElement | null;
    const firstPlace = nav.firstElementChild as HTMLElement | null;
    const clearTopStyle = getComputedStyle(clearTop);
    const clearBottomStyle = getComputedStyle(clearBottom);
    const spacerStyle = getComputedStyle(spacer);
    const navStyle = getComputedStyle(nav);
    const actionsWrapStyle = actionsWrap ? getComputedStyle(actionsWrap) : null;
    const actionStyle = firstAction ? getComputedStyle(firstAction) : null;
    const placeStyle = firstPlace ? getComputedStyle(firstPlace) : null;

    const topClear = clearTop.getBoundingClientRect().height || cssPx(clearTopStyle.height) || s.duo.coverRailTopClear;
    const bottomClear = clearBottom.getBoundingClientRect().height || cssPx(clearBottomStyle.height) || s.duo.coverRailBottomClear;
    const colHeight = railEl.getBoundingClientRect().height || Math.max(0, s.duo.height - banner.offsetHeight);
    const metrics: CoverCapsuleMetrics = {
      actionSize: firstAction ? (firstAction.getBoundingClientRect().height || cssPx(actionStyle?.height)) : 0,
      actionGap: actionsWrapStyle ? cssPx(actionsWrapStyle.rowGap || actionsWrapStyle.gap) : 0,
      minGap: cssPx(spacerStyle.minHeight),
      placeSize: firstPlace ? (firstPlace.getBoundingClientRect().height || cssPx(placeStyle?.height)) : 0,
      capsuleGap: cssPx(navStyle.rowGap || navStyle.gap),
      capsulePadY: cssPx(navStyle.paddingTop) + cssPx(navStyle.paddingBottom),
    };
    if (metrics.placeSize > 0) {
      const count = coverCapsuleCount(colHeight, topClear, bottomClear, actions.length, metrics, {
        maxPlaces: navItems.length,
        minPlaces: 2,
        allowZero: marking,
      });
      if (count <= 0) {
        bottomWrap.remove();
      } else {
        while (nav.children.length > count) nav.lastElementChild?.remove();
      }
    }
  };
  const tab = (id: State["tab"], glyph: Node, label: string, needs: number): HTMLElement => {
    const s = store.get();
    const active = !(s.duo.coverRail !== "none" && isPaletteOpen()) && s.screen === "root" && s.tab === id;
    return h("button", {
      class: active ? "tab-item active" : "tab-item",
      type: "button",
      dataset: { tab: id },
      "aria-current": active ? "page" : undefined,
      "aria-label": label,
      onclick: () => { closePalette(); showTab(id); },
    },
      glyph,
      h("span", null, label),
      needs > 0 ? h("span", { class: "tab-dot", role: "img", "aria-label": needs === 1 ? "1 thing needs you" : `${needs} things need you` }) : null);
  };
  const syncNewTabButton = (): void => {
    const btn = tabbar.querySelector<HTMLButtonElement>("button.tab-new");
    if (!btn) return;
    const unsent = unsentNewSheetCount();
    const label = newTabButtonLabel(unsent);
    btn.setAttribute("aria-label", label);
    btn.title = label;
    const dot = btn.querySelector<HTMLElement>(".tab-dot");
    if (unsent > 0) {
      if (!dot) btn.append(h("span", { class: "tab-dot", "aria-hidden": "true" }));
    } else {
      dot?.remove();
    }
  };
  onNewSheetUnsentChange(syncNewTabButton);
  store.on(["treeCollapsed", "treeMode", "botCollapsed", "companionPinned", "companionAgent", "treeOpen", "duoInlineTreeHidden", "sideView", "tab", "screen", "chatFrom", "connection", "bots", "botId", "owners", "today", "tasks", "route", "homeChat", "duo", "page", "pageError", "tool", "notes", "space", "showSource", "editingPage", "layoutTick"], renderLayout);
  onCommentDraftsChanged(() => { if (store.get().duo.coverRail !== "none") renderLayout(); });
  renderLayout();
  root.addEventListener("click", (e) => {
    const target = e.target as Element;
    if (!target.isConnected) return;
    const s = store.get();
    if (!s.treeOpen) return;
    if (sidebarForm(s) === "peek") {
      if (!appRail.contains(target) && !target.closest(".crumbs a, .setup-scope-link")) closeTreePane();
    } else if (sidebarForm(s) === "legacy" && !target.closest(".tree-pane, .ar-toggle, .ar-more, .ar-btn[data-nav=\"inbox\"], .ar-btn[data-nav=\"search\"], .crumbs a, .setup-scope-link, .tabbar, .duo-deck-bar")) {
      store.set({ treeOpen: false });
    }
  });
  return root;
}

function resizable(handle: HTMLElement, cssVar: string, min: number, max: number, key: string, dir: 1 | -1): void {
  let savedWidth = 0;
  try {
    savedWidth = Number(localStorage.getItem(`peers.${key}`));
  } catch { /* private mode */ }
  if (savedWidth >= min && savedWidth <= max) document.documentElement.style.setProperty(cssVar, `${savedWidth}px`);
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    const startX = e.clientX;
    const start = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar)) || (cssVar === "--tree-w" ? 280 : 380);
    let width = start;
    const move = (ev: PointerEvent): void => {
      width = Math.max(min, Math.min(max, start + dir * (ev.clientX - startX)));
      document.documentElement.style.setProperty(cssVar, `${width}px`);
    };
    const up = (): void => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.classList.remove("dragging");
      persist(key, String(Math.round(width)));
      store.set({ layoutTick: store.get().layoutTick + 1 });
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
}

// ------------------------------------------------------------------ live updates

let pageTimer: number | undefined;
let todayTimer: number | undefined;
let tasksTimer: number | undefined;
let treeTimer: number | undefined;
let threadsTimer: number | undefined;

function onLive(type: string, data: any): void {
  const s = store.get();
  switch (type) {
    case "file.changed": {
      const paths: string[] = data.paths ?? [];
      if ((s.page && paths.includes(s.page.path)) || (s.deletedPage && paths.includes(s.deletedPage.path))) {
        clearTimeout(pageTimer);
        pageTimer = window.setTimeout(() => void refreshPage(), 120);
      }
      if (s.page?.kind === "app") appFilesChanged(paths);
      if (s.route.view === "tasks") {
        clearTimeout(tasksTimer);
        tasksTimer = window.setTimeout(() => void loadTasks().catch(() => {}), 500);
      }
      clearTimeout(treeTimer);
      treeTimer = window.setTimeout(() => void loadTree().catch(() => {}), 200);
      break;
    }
    case "tree.changed":
      clearTimeout(treeTimer);
      treeTimer = window.setTimeout(() => void loadTree().catch(() => {}), 150);
      break;
    case "thread.updated":
      // A conversation started, changed state, or got a reply.
      if (data.state) updateBotActivity(data);
      if (data.bot_id === s.botId) {
        clearTimeout(threadsTimer);
        threadsTimer = window.setTimeout(() => void loadThreads(data.bot_id).catch(() => {}), 120);
        if (data.thread_id === s.threadId) void loadConversation(data.thread_id).catch(() => {});
      }
      loadBotsSoon();
      break;
    case "bot.activity":
      updateBotActivity(data);
      break;
    case "bot.stream":
      updateThreadStream(data);
      break;
    case "seen.changed":
      clearTimeout(treeTimer);
      treeTimer = window.setTimeout(() => void loadTree().catch(() => {}), 200);
      break;
    case "annotation.updated":
      reconcileCommentRemovals(data.path, data.status);
      if (s.page && data.path === s.page.path) void loadNotes().catch(() => {});
      break;
    case "agents.changed":
      invalidateModelsCache();
      loadBotsSoon();
      break;
    case "bot.changed":
    case "bots.changed":
    case "users.changed":
    case "state.changed":
      loadBotsSoon();
      break;
  }
  if (["today.changed", "thread.updated", "annotation.updated", "bots.changed", "seen.changed"].includes(type) && (s.route.view === "today" || s.route.view === "needs")) {
    clearTimeout(todayTimer);
    todayTimer = window.setTimeout(() => void loadToday().catch(() => {}), 250);
  } else if (type === "today.changed") {
    if (s.route.view === "settings" && s.briefSettings?.enabled) loadBotsSoon();
    clearTimeout(todayTimer);
    todayTimer = window.setTimeout(() => void loadToday().catch(() => {}), 400);
  }
}

function sidebarUsesToday(s = store.get()): boolean {
  return sidebarForm(s) !== "legacy"
    && (s.bots.some((bot) => (bot.open_asks ?? 0) > 0) || Boolean(s.today?.needs_you?.asks?.length));
}

async function resync(): Promise<void> {
  try {
    if (!(await loadState())) return;
    await loadTree();
    const s = store.get();
    if (s.route.view !== "today" && sidebarUsesToday(s)) await loadToday().catch(() => {});
    if (s.route.view === "page") await refreshPage();
    else if (s.route.view === "today" || s.route.view === "needs") await loadToday();
    else if (s.route.view === "tasks") await loadTasks();
    if (s.botId) await loadThreads(s.botId);
  } catch { /* the next event or foregrounding tries again */ }
}

// ------------------------------------------------------------------ keys

function dismissCompanion(): void {
  closeCompanion();
  focusCompanionDock();
}

function toggleCompanionFromKey(): void {
  const s = store.get();
  document.documentElement.classList.add("kb-focus");
  if (isOrdinaryMode(s)) {
    if (isPaletteOpen()) closePalette({ restoreFocus: false });
    const active = document.activeElement as HTMLElement | null;
    if (isCompanionOpen(s) && active?.matches?.(".bot-pane .composer textarea")) {
      active.blur();
      dismissCompanion();
      return;
    }
    openCompanion();
    setTimeout(() => (document.querySelector(".bot-pane .composer textarea") as HTMLTextAreaElement | null)?.focus(), 30);
    return;
  }
  showChat();
  setTimeout(() => (document.querySelector(".composer textarea") as HTMLTextAreaElement | null)?.focus(), 30);
}

function onKey(e: KeyboardEvent): void {
  if (mountedShell?.inert) return;
  if (mod(e) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
  if (mod(e) && e.key.toLowerCase() === "b") {
    if (isPaletteOpen()) { e.preventDefault(); return; }
    if (sidebarForm() === "legacy") return;
    e.preventDefault();
    toggleTreePane();
    return;
  }
  if (mod(e) && e.key.toLowerCase() === "j") { e.preventDefault(); toggleCompanionFromKey(); return; }
  if (mod(e) && (e.key === "\\" || e.key === "|" || e.code === "Backslash")) {
    e.preventDefault();
    if (e.shiftKey) {
      if (isOrdinaryMode(store.get())) toggleCompanionFromKey();
      else toggleBotPane();
    } else if (!isPaletteOpen()) {
      toggleTreePane();
    }
    return;
  }
  if (e.key === "Escape" && !e.defaultPrevented
    && !document.querySelector(".menu:not(.hidden), .modal:not(.hidden), .palette:not(.hidden), .model-pop:not(.hidden), .popover:not(.hidden)")) {
    const s = store.get();
    const form = sidebarForm(s);
    if (form === "peek" || (!isTyping(e.target) && form === "legacy" && s.duo.mode !== "none" && isTreeFloating(s) && s.treeOpen)) {
      e.preventDefault();
      closeTreePane();
      return;
    }
    if (document.querySelector("#app.companion-drawer.companion-open")) {
      e.preventDefault();
      dismissCompanion();
      return;
    }
  }
  if (handleNeedsKeys(e)) { e.preventDefault(); return; }
  if (handlePageKeys(e)) { e.preventDefault(); return; }
  if (!isTyping(e.target) && e.key === "g") {
    const next = (ev: KeyboardEvent): void => {
      document.removeEventListener("keydown", next, true);
      if (ev.key === "t") { ev.preventDefault(); go({ view: "today" }); }
    };
    document.addEventListener("keydown", next, true);
  }
}

// ------------------------------------------------------------------ boot

function clearShellCachesAndReload(): void {
  let reloaded = false;
  const finish = (): void => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  };
  setTimeout(finish, 800);
  const tasks: Promise<unknown>[] = [];
  if ("caches" in window) {
    tasks.push(
      caches.keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith("peers-shell-")).map((k) => caches.delete(k))))
        .catch(() => {}),
    );
  }
  if ("serviceWorker" in navigator) {
    tasks.push(
      navigator.serviceWorker.getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister().catch(() => {}))))
        .catch(() => {}),
    );
  }
  Promise.all(tasks).finally(finish);
}

function showBootError(
  root: HTMLElement,
  err: unknown,
  retry: () => Promise<void>,
  stage = document.documentElement.dataset.peersBootStage,
): void {
  const message = err instanceof Error ? err.message : String(err);
  const sw = "serviceWorker" in navigator && navigator.serviceWorker.controller ? "active" : "none";
  const detailText = stage ? `Stage: ${stage} · SW: ${sw}` : null;
  const retryBtn = h("button", {
    type: "button",
    class: "btn primary wide",
    onclick: () => void withButtonLoading(retryBtn, retry, "Trying again…"),
  }, "Try again") as HTMLButtonElement;
  const reloadBtn = h("button", {
    type: "button",
    class: "btn quiet wide",
    onclick: () => {
      reloadBtn.disabled = true;
      reloadBtn.textContent = "Reloading…";
      clearShellCachesAndReload();
    },
  }, "Reload") as HTMLButtonElement;
  replace(root, h("div", { class: "boot-error" },
    h("div", { class: "card boot-error-card", role: "alert" },
      h("h1", null, "Couldn't connect to Peers"),
      h("p", null, message || "Check your connection and try again."),
      detailText ? h("p", { class: "boot-error-detail" }, detailText) : null,
      h("div", { class: "boot-error-actions" }, retryBtn, reloadBtn))));
}

function peersRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-peers-root="1"]')
    ?? document.querySelector<HTMLElement>(".boot-loading")?.parentElement
    ?? document.getElementById("root");
}

let mountedShell: HTMLElement | null = null;
function hasMountedShell(): boolean {
  return Boolean(mountedShell && mountedShell.isConnected);
}

function removeBootLoaders(): void {
  document.querySelectorAll(".boot-loading").forEach((el) => el.remove());
}

async function boot(): Promise<void> {
  const root = peersRoot()!;
  setBootStage("boot");
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "127.0.0.1" || location.hostname === "localhost")) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let swUpdatePrompted = false;
    let lastSwCheck = Date.now();
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || swUpdatePrompted) return;
      swUpdatePrompted = true;
      showToast("Peers updated", {
        persistent: true,
        action: { label: "Reload", run: () => location.reload() },
      });
    });
    const swRegPromise = navigator.serviceWorker.register("/sw.js").then((reg) => {
      reg.update().catch(() => {});
      return reg;
    }).catch(() => undefined);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastSwCheck < 5 * 60 * 1000) return;
      lastSwCheck = Date.now();
      void swRegPromise.then((reg) => reg?.update().catch(() => {}));
    });
  }
  let disconnectEvents: (() => void) | undefined;
  // In-page navigation preserves these drafts. Reloading or closing the tab
  // would discard them. A revoked session clears them before its forced reload.
  addEventListener("beforeunload", (event) => {
    if ((roomsEnabled("reading") && hasReadingDrafts()) || (roomsEnabled("capture") && hasCaptureDrafts())) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  setUnauthorizedHandler(() => {
    disconnectEvents?.();
    disconnectEvents = undefined;
    forgetDecisions();
    clearNewSheetSession();
    clearReadingDrafts();
    if (hasMountedShell() && document.documentElement.hasAttribute("data-rooms")) {
      // Drop in-memory excerpts, selections, pending callbacks and dialogs before a new person pairs.
      try { sessionStorage.setItem("peers.rooms.signedOut", "1"); } catch { /* private mode */ }
      document.body.replaceChildren();
      history.replaceState(null, "", location.pathname);
      location.reload();
      return;
    }
    store.set({ needsPairing: true, homePins: null });
    removeBootLoaders();
    markBooted();
    showPairing(() => void start());
  });
  const start = async (): Promise<void> => {
    try {
      setBootStage("state");
      // Give the state request a connection before loading pictures, which can stall.
      const includeHome = roomsRequested("decisions") && routeFromHash().view === "today" && !store.get().today;
      const stateReady = loadState({ timeoutMs: 10_000, includeHome });
      void preloadCrew();
      if (!(await stateReady)) {
        removeBootLoaders();
        markBooted();
        showPairing(() => void start());
        return;
      }
      try { sessionStorage.removeItem("peers.swRecover"); } catch { /* private mode */ }
      setBootStage("shell");
      if (!hasMountedShell()) {
        mountedShell = shell();
        replace(root, mountedShell);
      }
      removeBootLoaders();
      markBooted();
      const vaultBot = store.get().bots.find((b) => b.kind === "vault");
      if (vaultBot) selectBot(vaultBot.id);
      const route = routeFromHash();
      await Promise.all([
        loadTree().catch(fail),
        applyRoute(route, undefined, includeHome).catch(fail),
        ...(route.view !== "today" && sidebarUsesToday() ? [loadToday().catch(() => {})] : []),
      ]);
      resumeCommentDrafts();
      openPushChatFromHash();
      disconnectEvents?.();
      disconnectEvents = connect({
        onEvent: onLive,
        onResync: () => void resync(),
        onStatus: (connection) => store.set({ connection }),
      });
    } catch (err) {
      const failedStage = document.documentElement.dataset.peersBootStage;
      document.documentElement.dataset.peersBootError = err instanceof Error ? err.message : String(err);
      removeBootLoaders();
      markBooted();
      if (!hasMountedShell()) showBootError(root, err, start, failedStage);
      else fail(err);
    }
  };
  addEventListener("popstate", finishLevelSwitch);
  addEventListener("popstate", restoreFilesVisit);
  addEventListener("hashchange", () => {
    if (!openPushChatFromHash()) void applyRoute(routeFromHash());
  });
  document.addEventListener("pointerdown", () => {
    document.documentElement.classList.remove("kb-focus");
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Tab" || (!isTyping(e.target) && (e.key === "Enter" || e.key === " " || e.key === "Home" || e.key === "End" || e.key.startsWith("Arrow")))) {
      document.documentElement.classList.add("kb-focus");
    }
  }, true);
  document.addEventListener("keydown", onKey);
  document.addEventListener("visibilitychange", markVisibleThreadRead);
  setupNotifications();
  // Chromium sometimes applies the phone media query and blurs a now-hidden field
  // *before* firing resize. Remember only a blur during a width change. Moving focus
  // to a different control, closing a drawer, or dismissing the keyboard never opts in.
  let layoutWidth = innerWidth;
  let blurredComposer: { input: HTMLTextAreaElement; id: string | null; bot: string | null } | null = null;
  document.addEventListener("focusout", (e) => {
    const input = e.target;
    if (!roomsEnabled("shell") || layoutWidth === innerWidth || e.relatedTarget ||
      !(input instanceof HTMLTextAreaElement) || !input.matches(".bot-pane .composer textarea")) return;
    const s = store.get();
    blurredComposer = { input, id: s.threadId, bot: s.botId };
  }, true);
  document.addEventListener("focusin", () => { blurredComposer = null; }, true);

  // A visual-only resize can be the keyboard. Redetect posture without rebuilding the shell
  // when the geometry has stayed the same.
  watchDuo((event) => {
    // A media-query change can hide or replace the composer before the next paint.
    // Carry the current selection over only when this same conversation had focus.
    const recent = blurredComposer;
    blurredComposer = null;
    layoutWidth = innerWidth;
    const input = document.activeElement === document.body && recent && recent.id === store.get().threadId
      && recent.bot === store.get().botId ? recent.input : document.activeElement;
    const caret = roomsEnabled("shell") && input instanceof HTMLTextAreaElement && input.matches(".composer textarea")
      ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection, id: store.get().threadId,
          bot: store.get().botId }
      : null;
    syncDuo(event.currentTarget !== window.visualViewport);
    if (!caret) return;
    const s = store.get();
    if (!isChatVisible(s) || (isOrdinaryMode(s) && !isCompanionOpen(s))) showChat();
    queueMicrotask(() => {
      const next = document.querySelector<HTMLTextAreaElement>(".bot-pane .composer textarea");
      if (!next || !next.getClientRects().length || next.closest("[inert]") || store.get().botId !== caret.bot
        || store.get().threadId !== caret.id || (document.activeElement !== input && document.activeElement !== document.body
          && document.activeElement !== next)) return;
      if (next !== input || document.activeElement !== next) {
        next.focus({ preventScroll: true });
        next.setSelectionRange(caret.start, caret.end, caret.direction);
      }
    });
  });
  store.on(["duo"], (s) => {
    if (s.ready && s.route.view !== "today" && sidebarUsesToday(s)) void loadToday().catch(() => {});
  });
  syncDuo();
  await start();
}

// ------------------------------------------------------------------ notifications (ADR 0020)

function parsePushChatHash(rawHash: string): { botId: string; threadId: string } | null {
  const clean = rawHash.replace(/^#\/?/, "");
  if (!clean.startsWith("chat/")) return null;
  const parts = clean.slice(5).split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  try {
    return { botId: decodeURIComponent(parts[0]), threadId: decodeURIComponent(parts[1]) };
  } catch {
    return null;
  }
}

function openPushChat(target: { botId: string; threadId: string }): void {
  const s = store.get();
  if (s.trail || s.paneTab !== "chat") {
    store.set({ trail: null, trailData: null, paneTab: "chat" });
  }
  openThread(target.botId, target.threadId);
  showChat();
  if (parsePushChatHash(location.hash)) {
    history.replaceState(null, "", routeHash(store.get().route));
  }
}

function openPushChatFromHash(): boolean {
  const hash = location.hash;
  const target = parsePushChatHash(hash);
  if (!target) return false;
  if (hash.endsWith("/needs")) {
    void applyRoute({ view: "today" }, hash).catch(fail).then(() => {
      if (location.hash !== hash) return;
      openThread(target.botId, target.threadId);
      showChat();
    });
    return true;
  }
  openPushChat(target);
  return true;
}

function openPushUrl(rawUrl: string): void {
  if (!rawUrl.startsWith("/") && !rawUrl.startsWith("#")) return;
  const hash = rawUrl.includes("#") ? rawUrl.slice(rawUrl.indexOf("#")) : "#/today";
  const target = parsePushChatHash(hash);
  if (target) {
    openPushChat(target);
    return;
  }
  if (location.hash !== hash) location.hash = hash;
  else void applyRoute(routeFromHash());
}

let lastAppBadge: number | null = null;
function syncAppBadge(s: State): void {
  if (!s.today) return;
  const nav = navigator as Navigator & {
    setAppBadge?: (count?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  if (typeof nav.setAppBadge !== "function") return;
  const count = needsCount(s.today);
  if (count === lastAppBadge) return;
  lastAppBadge = count;
  if (count > 0) {
    void nav.setAppBadge(count).catch(() => {});
  } else if (typeof nav.clearAppBadge === "function") {
    void nav.clearAppBadge().catch(() => {});
  } else {
    void nav.setAppBadge(0).catch(() => {});
  }
}

async function closeSeenNotifications(): Promise<void> {
  if (document.visibilityState !== "visible") return;
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || typeof reg.getNotifications !== "function") return;
    const list = await reg.getNotifications();
    if (!list.length) return;
    const s = store.get();
    const visibleThread = isChatVisible(s) ? s.conversation?.thread.id ?? null : null;
    const needs = s.today?.needs_you as Record<string, unknown> | undefined;
    const activeThreads = new Set<string>();
    if (needs && typeof needs === "object") {
      for (const k of ["asks", "waiting", "replies", "failures"] as const) {
        const items = needs[k];
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          const tid = (item as { thread_id?: unknown })?.thread_id;
          if (typeof tid === "string" && tid) activeThreads.add(tid);
        }
      }
    }
    const totalNeeds = s.today ? needsCount(s.today) : null;
    for (const n of list) {
      const data = (n.data ?? {}) as { kind?: unknown; tag?: unknown };
      const tag = n.tag || (typeof data.tag === "string" ? data.tag : "");
      if (visibleThread && tag === visibleThread) {
        n.close();
        continue;
      }
      if (needs && typeof data.kind === "string" && ["ask", "waiting", "reply", "failure"].includes(data.kind) && tag && !activeThreads.has(tag)) {
        n.close();
        continue;
      }
      if (totalNeeds === 0 && (data.kind === "summary" || tag === "peers-quiet-summary")) {
        n.close();
      }
    }
  } catch {
    // Ignore when notifications or service workers are restricted.
  }
}

function setupNotifications(): void {
  store.on(["today"], (s) => {
    syncAppBadge(s);
    void closeSeenNotifications();
  });
  store.on(["conversation", "screen", "route", "botCollapsed", "homeChat", "paneTab", "trail", "showThreads"], () => {
    void closeSeenNotifications();
  });
  // Home can stay open overnight. Refresh a passed vault day once, including
  // on wake from a suspended phone tab. A skewed device must not poll Today.
  let checkedDay = "";
  function refreshAgendaDay(): void {
    if (document.visibilityState !== "visible" || !roomsEnabled("tasks")) return;
    const { route, today, vault, needsPairing } = store.get();
    if (needsPairing || route.view !== "today" || !today?.agenda?.today) return;
    const local = vaultTodayIso(new Date(), vault?.tz);
    if (local === today.agenda.today || local === checkedDay) return;
    checkedDay = local;
    void loadToday(true).catch(() => { checkedDay = ""; });
  }
  window.setInterval(refreshAgendaDay, 30_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void closeSeenNotifications();
      refreshAgendaDay();
    }
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data?.type === "peers:open" && typeof data.url === "string") {
        openPushUrl(data.url);
      }
    });
  }
}

void boot().catch((err) => {
  const root = peersRoot();
  const failedStage = document.documentElement.dataset.peersBootStage;
  document.documentElement.dataset.peersBootError = err instanceof Error ? err.message : String(err);
  removeBootLoaders();
  markBooted();
  if (root && !hasMountedShell()) {
    showBootError(root, err, async () => { location.reload(); }, failedStage);
  }
});
