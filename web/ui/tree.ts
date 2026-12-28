/**
 * Left pane: Today, the inbox, and the vault's folders (PRODUCT.md §4.1, ADR 0005). Nothing
 * here knows PARA: top-level folders without an agent become sections (Projects, Areas…),
 * and any folder or page with an agent shows its avatar. The layout decides the rest.
 */
import { h, replace, setText } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { COMPACT_TREE_COLLAPSED_KEY, findTreeNode, sidebarScrollEventTop, stripPageExt } from "../lib/agents.ts";
import {
  botById, browseFolder, canDuoInlineTree, go, isDuoOpenRail, isMobile, isOrdinaryMode, isPanelPinnedNow, isTreeFloating, persist, selectBot, showTab, sidebarForm, store, toast, toggleFolder, toggleTreePin, usesPhoneDirectory, type State,
} from "../state.ts";
import type { TreeNode } from "../types.ts";
import { agentStateMark } from "./common.ts";
import { currentSpacesInventory, openSpaces } from "./spaces.ts";
import { fileIcon, folderIcon } from "./file-icon.ts";
import { roomTools } from "./header-tools.ts";
import { roomCount } from "./home-view.ts";
import { renderAgents } from "./agents.ts";
import { crew } from "./crew.ts";
import { openRecentlyDeleted, renderRecentlyDeletedRow } from "./deleted.ts";
import { attachFolderDrop, newFolder, openFileMenu, openFolderMenu, openVaultMenu } from "./menus.ts";
import { openPalette } from "./palette.ts";
import type { RailSlots } from "./rail.ts";

function setSideView(value: "agents" | "files"): void {
  store.set({ sideView: value });
  persist("sideView", value);
}

function inboxCount(inbox: TreeNode): HTMLElement | null {
  const count = (inbox.children ?? []).filter((c) => c.type === "file").length;
  return count ? h("span", { class: "count" }, String(count)) : null;
}

export function mountTree(pane: HTMLElement, rail: RailSlots): void {
  const scroll = h("div", { class: "tree-scroll" });
  const demoPill = h("button", {
    class: "tag demo-pill hidden",
    type: "button",
    dataset: { tap: "extended" },
    title: "Demo mode: click to set up agents",
    onclick: () => go({ view: "settings" }),
  }, "Demo");
  const vaultName = h("span", { class: "n" }, store.get().vault?.name || "Vault");
  const vaultBtn = h("button", {
    class: "vault-btn",
    type: "button",
    title: "Account and appearance",
    "aria-haspopup": "menu",
    dataset: { tap: "extended" },
    onclick: () => openVaultMenu(vaultBtn),
  },
    h("span", { class: "mark" }, icon("layers", 14)),
    vaultName);
  const settingsBtn = h("button", {
    class: "icon-btn side-settings-btn",
    type: "button",
    title: "Settings",
    "aria-label": "Settings",
    onclick: () => go({ view: "settings" }),
  }, icon("settings", 17)) as HTMLButtonElement;
  const pinBtn = h("button", {
    class: "icon-btn tree-pin-btn desktop-only",
    type: "button",
    title: "Pin team panel",
    "aria-label": "Pin team panel",
    "aria-pressed": "false",
    onclick: () => {
      const wasPinned = isPanelPinnedNow();
      toggleTreePin();
      if (wasPinned) focusRailToggle();
    },
  }, icon("pin", 16)) as HTMLButtonElement;
  const collapseBtn = h("button", {
    class: "icon-btn tree-collapse-btn desktop-only",
    type: "button",
    onclick: () => toggleTreePane(),
  }, icon("sidebarLeft", 17)) as HTMLButtonElement;
  const top = h("div", { class: "side-top" });
  const bigTitle = h("div", { class: "big-title" });
  const search = h("button", { class: "search-btn", onclick: () => openPalette() },
    icon("search", 15), h("span", null, "Search or ask"), h("span", { class: "kbd" }, "⌘K"));
  const nav = h("nav", { class: "side-nav", "aria-label": "Main" });
  const onTabKey = (e: KeyboardEvent, other: HTMLButtonElement, value: "agents" | "files"): void => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      setSideView(value);
      other.focus();
    }
  };
  const agentsTab = h("button", { role: "tab", dataset: { tap: "extended" }, onclick: () => setSideView("agents") }, "Agents") as HTMLButtonElement;
  const filesTab = h("button", { role: "tab", dataset: { tap: "extended" }, onclick: () => setSideView("files") }, "Files") as HTMLButtonElement;
  agentsTab.addEventListener("keydown", (e) => onTabKey(e, filesTab, "files"));
  filesTab.addEventListener("keydown", (e) => onTabKey(e, agentsTab, "agents"));
  const switcher = h("div", { class: "seg side-switch", role: "tablist", "aria-label": "Sidebar view" }, agentsTab, filesTab);
  const foot = h("div", { class: "tree-foot hidden", role: "note" });
  let mountedInRail: boolean | undefined;
  let renderedView = store.get().sideView;
  const scrollPositions = { agents: 0, files: 0 };
  const folderPositions = new Map<string, number>();
  let lastFolder = "";
  let filesVisible = false;
  const fileOpeners = new Map<string, string>();
  let teamVisible = false;
  let teamOpener: { key: string; top: number } | undefined;
  scroll.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    if (teamVisible) {
      const key = event.target.closest<HTMLElement>("[data-team-target]")?.dataset.teamTarget;
      if (key) teamOpener = { key, top: scroll.scrollTop };
    }
    if (!filesVisible) return;
    const path = event.target.closest<HTMLElement>(".room-file-item .tree-row")?.dataset.path;
    if (path) {
      fileOpeners.set(lastFolder, path);
      folderPositions.set(lastFolder, scroll.scrollTop);
    }
  }, true);
  let pendingScroll: { view: typeof renderedView; top: number } | undefined;
  const saveScroll = (): void => {
    const top = sidebarScrollEventTop(scroll, Boolean(pendingScroll));
    if (top !== undefined) scrollPositions[renderedView] = top;
  };
  scroll.addEventListener("scroll", saveScroll);
  const restoreScroll = (): void => {
    if (!pendingScroll) return;
    // The shell updates visibility later in this store flush. Restore before it paints.
    queueMicrotask(() => {
      if (!pendingScroll || pendingScroll.view !== renderedView || !scroll.clientHeight) return;
      scroll.scrollTop = pendingScroll.top;
      scrollPositions[renderedView] = scroll.scrollTop;
      pendingScroll = undefined;
    });
  };
  const mountContents = (inRail: boolean): void => {
    if (inRail === mountedInRail) return;
    if (mountedInRail !== undefined && !pendingScroll) {
      pendingScroll = { view: renderedView, top: scrollPositions[renderedView] };
    }
    mountedInRail = inRail;
    if (inRail) {
      rail.head.append(vaultBtn, demoPill);
      rail.switchRow.append(switcher);
      rail.content.append(scroll, foot);
      pane.remove();
    } else {
      rail.rail.after(pane);
      top.replaceChildren(vaultBtn, demoPill, settingsBtn, pinBtn, collapseBtn);
      pane.append(top, bigTitle, search, nav, switcher, scroll, foot);
    }
  };

  const filesBotVisualSig = (s: State): string => {
    const ids = new Set<string>(Object.values(s.owners));
    if (s.botId) ids.add(s.botId);
    const parts: string[] = [];
    for (const id of ids) {
      const b = botById(id);
      if (!b) continue;
      parts.push(`${b.id}:${b.name}:${b.state}:${b.unread}:${b.needs_review ? 1 : 0}:${b.last_error ? 1 : 0}:${b.paused ? 1 : 0}:${b.color ?? ""}`);
    }
    return parts.join("|");
  };
  let lastFilesBotSig = "";

  let lastTreeChromeSig = "";

  const render = (_state?: State, changed?: Set<keyof State>): void => {
    const s = store.get();
    if (
      changed
      && s.sideView === "files"
      && renderedView === "files"
      && scroll.childNodes.length > 0
      && [...changed].every((k) => k === "today" || k === "tasks" || k === "agentExpanded" || k === "agentFilter" || k === "bots")
    ) {
      const ordinaryNow = isOrdinaryMode(s);
      const inRailNow = ordinaryNow || isDuoOpenRail(s);
      const phoneTabsNow = usesPhoneDirectory(s);
      if (!inRailNow && !phoneTabsNow && (changed.has("today") || changed.has("tasks"))) {
        replace(nav, renderNav(scroll));
      }
      if (!changed.has("bots")) return;
      const nextBotSig = filesBotVisualSig(s);
      if (nextBotSig === lastFilesBotSig) return;
      lastFilesBotSig = nextBotSig;
    }
    const ordinary = isOrdinaryMode(s);
    const inRail = ordinary || isDuoOpenRail(s);
    const pinned = ordinary ? isPanelPinnedNow(s) : !isTreeFloating(s);
    const agentsOn = s.sideView === "agents";
    const inSettings = s.route.view === "settings";
    const chromeSig = `${s.vault?.name || "Vault"}\0${s.demo ? 1 : 0}\0${ordinary ? 1 : 0}\0${inRail ? 1 : 0}\0${pinned ? 1 : 0}\0${s.duo.mode}\0${s.sideView}\0${inSettings ? 1 : 0}`;
    if (chromeSig !== lastTreeChromeSig) {
      lastTreeChromeSig = chromeSig;
      setText(vaultName, s.vault?.name || "Vault");
      demoPill.classList.toggle("hidden", !s.demo);
      mountContents(inRail);
      if (inRail && !ordinary) pinBtn.remove();
      else if (ordinary && pinBtn.parentElement !== rail.head) rail.head.append(pinBtn);
      pinBtn.classList.toggle("hidden", s.duo.mode !== "none");
      pinBtn.classList.toggle("active", pinned);
      pinBtn.setAttribute("aria-pressed", pinned ? "true" : "false");
      const paneName = ordinary ? "team panel" : "sidebar";
      const pinLabel = `${pinned ? "Unpin" : "Pin"} ${paneName}`;
      pinBtn.title = pinLabel;
      pinBtn.setAttribute("aria-label", pinLabel);
      if (!inRail) {
        settingsBtn.classList.toggle("active", inSettings);
        if (inSettings) settingsBtn.setAttribute("aria-current", "page");
        else settingsBtn.removeAttribute("aria-current");
        const collapseLabel = pinned ? "Hide sidebar" : "Close sidebar";
        collapseBtn.title = `${collapseLabel} (⌘\\)`;
        collapseBtn.setAttribute("aria-label", collapseLabel);
      }
      const sideHost = inRail ? rail.rail : pane;
      if (sideHost.dataset.sideView !== s.sideView) sideHost.dataset.sideView = s.sideView;
      setText(agentsTab, "Team");
      agentsTab.setAttribute("aria-selected", agentsOn ? "true" : "false");
      agentsTab.classList.toggle("on", agentsOn);
      filesTab.setAttribute("aria-selected", agentsOn ? "false" : "true");
      filesTab.classList.toggle("on", !agentsOn);
    }
    if (renderedView !== s.sideView) {
      saveScroll();
      renderedView = s.sideView;
      pendingScroll = { view: renderedView, top: scrollPositions[renderedView] };
    }
    const phoneTabs = usesPhoneDirectory(s);
    const priorFocus = document.activeElement instanceof HTMLElement && scroll.contains(document.activeElement)
      ? document.activeElement.dataset.path : undefined;
    const wasTeam = teamVisible;
    teamVisible = phoneTabs && agentsOn && s.route.view === "today" && s.screen === "root" && s.tab === "agents";
    const returning = teamVisible && !wasTeam ? teamOpener : undefined;
    // A status update redraws the list too. Follow the actual control by id
    // rather than its previous index, including when a thread changes order.
    const teamFocus = returning?.key ?? (teamVisible && document.activeElement instanceof HTMLElement
      && scroll.contains(document.activeElement) ? document.activeElement.dataset.teamTarget : undefined);
    if (returning) {
      teamOpener = undefined;
      pendingScroll = { view: "agents", top: returning.top };
    } else if (teamVisible && wasTeam && !pendingScroll && scroll.scrollTop > 0) {
      // Replacing an expanded filter briefly removes its height. Chromium
      // anchors the list against that intermediate layout unless we restore it.
      pendingScroll = { view: "agents", top: scroll.scrollTop };
    }
    const wasVisible = filesVisible;
    filesVisible = phoneTabs && !agentsOn && s.route.view === "today" && s.screen === "root" && s.tab === "files";
    const folder = phoneTabs && s.filesFolder ? findTreeNode(s.tree, s.filesFolder) : undefined;
    const directory = folder?.type === "dir" ? folder : undefined;
    const nextFolder = directory?.path ?? "";
    const enteringFiles = filesVisible && (!wasVisible || lastFolder !== nextFolder);
    const focusPath = enteringFiles ? fileOpeners.get(nextFolder) : priorFocus;
    if (phoneTabs && !agentsOn && lastFolder !== nextFolder) {
      folderPositions.set(lastFolder, scrollPositions.files);
      lastFolder = nextFolder;
      pendingScroll = { view: "files", top: folderPositions.get(lastFolder) ?? 0 };
    } else if (enteringFiles && focusPath) {
      pendingScroll = { view: "files", top: folderPositions.get(nextFolder) ?? 0 };
    }
    if (!inRail && phoneTabs) {
      const n = s.bots.filter((b) => !b.archived).length;
      const parent = directory?.path.split("/").slice(0, -1).join("/") ?? "";
      const parentName = parent.split("/").pop() || "Files";
      const title = agentsOn ? "Team" : directory?.name ?? "Files";
      replace(bigTitle,
        h("div", { class: "room-directory-top" },
          agentsOn ? h("span", { class: "room-place" }, icon("agents", 20), n === 1 ? "1 agent" : n + " agents")
            : directory
              ? h("button", {
                  class: "room-parent", type: "button", title: parent || "Files",
                  "aria-label": "Back to " + parentName,
                  onclick: () => browseFolder(parent, "up"),
                }, icon("chevronLeft", 18), h("span", null, parentName))
              : h("span", { class: "room-place" }, icon("layers", 20), h("span", null, s.vault?.name || "Vault")),
          roomTools(agentsOn ? "team" : "files")),
        h("div", { class: "room-directory-heading" },
          h("h1", { tabindex: "-1", title: directory?.path ?? title }, title),
          !agentsOn && !isReadonly(directory?.path ?? "") && !isSource(directory?.path ?? "")
            ? h("button", {
                class: "room-add-folder", type: "button",
                onclick: () => void newFolder(directory?.path ?? ""),
              }, icon("plus", 16), "New folder")
            : null));
      replace(nav);
    } else if (!inRail) {
      replace(bigTitle,
        h("h1", null, agentsOn ? "Team" : "Files"),
        !agentsOn
          ? h("button", { class: "icon-btn", "aria-label": "New folder", title: "New folder", onclick: () => void newFolder("") }, icon("plus", 18))
          : null);
      replace(nav, renderNav(scroll));
    }
    if (agentsOn) renderAgents(scroll, {
      phoneTab: phoneTabs,
      ...(phoneTabs && !inRail ? { filterHost: bigTitle.querySelector<HTMLElement>(".room-directory-heading")! } : {}),
    });
    else {
      lastFilesBotSig = filesBotVisualSig(s);
      replace(scroll, phoneTabs ? renderPhoneFiles(directory) : renderTree());
    }
    // A redraw can shorten the shown list all the way to no scroll range.
    if (!pendingScroll && scrollPositions[renderedView] > 0 && scroll.clientHeight) {
      scrollPositions[renderedView] = Math.min(scrollPositions[renderedView], scroll.scrollHeight - scroll.clientHeight);
    }
    foot.classList.add("hidden");
    replace(foot);
    restoreScroll();
    if (teamFocus) queueMicrotask(() => {
      if (!teamVisible || !scroll.clientHeight || scroll.closest("[inert]")) return;
      const target = scroll.querySelector<HTMLElement>(`[data-team-target="${CSS.escape(teamFocus)}"]`);
      if (target) target.focus({ preventScroll: true });
      else if (returning) bigTitle.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    });
    if (filesVisible && focusPath) queueMicrotask(() => {
      if (!filesVisible || lastFolder !== nextFolder || !scroll.clientHeight) return;
      const target = scroll.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(focusPath)}"]`);
      if (target) target.focus({ preventScroll: true });
      else if (enteringFiles) bigTitle.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    });
  };
  store.on(["vault", "user", "tree", "bots", "filesFolder", "expanded", "agentExpanded", "route", "changed", "deletedCount", "theme", "today", "tasks", "owners", "fronts", "apps", "demo", "demoHidden", "sideView", "page", "botId", "layoutTick", "agentFilter", "layout", "treeMode", "botCollapsed", "homeChat", "duo"], render);
  store.on(["tab", "screen", "treeOpen"], () => {
    const s = store.get();
    if (isMobile() && s.sideView === "agents" && s.screen === "root" && s.tab === "agents") render();
    else {
      teamVisible = false;
      if (s.screen === "root" && s.tab !== "agents") teamOpener = undefined;
      restoreScroll();
    }
  });
  render();
}

function renderNav(scroll: HTMLElement): Node {
  const s = store.get();
  const route = s.route;
  const current = route.view === "page" ? route.path : "";
  const needs = roomCount(s.today);
  const foldedL = s.duo.mode === "folded-l";
  const frag = document.createDocumentFragment();
  if (!foldedL) {
    frag.append(
      h("button", {
        class: ["nav-item", "nav-home", (route.view === "today" || route.view === "needs") && "selected"],
        "aria-current": route.view === "needs" ? "page" : undefined,
        onclick: () => { if (isMobile()) showTab("home"); else go({ view: "today" }); },
      }, icon("home", 20), h("span", null, "Home"), needs > 0 ? h("span", { class: "count strong" }, String(needs)) : null),
    );
  }
  const top = s.tree?.children ?? [];
  const inbox = s.inbox ? top.find((c) => c.path === s.inbox) : undefined;
  if (inbox?.type === "dir") {
    // On the short deck, Files has just one Inbox row with its count and menu.
    if (foldedL && s.sideView === "files") return frag;
    const open = !!s.expanded[inbox.path];
    frag.append(h("button", {
      class: ["nav-item", "nav-inbox", current.startsWith(`${inbox.path}/`) && !open && "selected"],
      onclick: () => {
        if (store.get().sideView !== "files") setSideView("files");
        if (!store.get().expanded[inbox.path]) {
          const expanded = { ...store.get().expanded, [inbox.path]: true };
          store.set({ expanded });
          persist("expanded", JSON.stringify(expanded));
        }
        // The store renders Files and restores its scroll position before paint.
        requestAnimationFrame(() => {
          const row = scroll.querySelector<HTMLElement>(`.tree-row[data-path="${CSS.escape(inbox.path)}"]`);
          row?.focus({ preventScroll: true });
          row?.scrollIntoView({ block: "nearest" });
        });
      },
    }, icon("inbox", 20), h("span", null, inbox.name), inboxCount(inbox)));
  } else if (inbox) {
    frag.append(h("button", {
      class: ["nav-item", "nav-inbox", current === inbox.path && "selected"],
      onclick: () => go({ view: "page", path: inbox.path }),
    }, icon("inbox", 20), h("span", null, stripPageExt(inbox.name))));
  }
  if (!foldedL) {
    const tasksOpen = typeof s.today?.tasks_open === "number" ? s.today.tasks_open : (s.tasks?.total ?? 0);
    frag.append(h("button", {
      class: ["nav-item", "nav-tasks", route.view === "tasks" && "selected"],
      onclick: () => go({ view: "tasks" }),
    }, icon("tasks", 20), h("span", null, "Tasks"), tasksOpen > 0 ? h("span", { class: "count" }, String(tasksOpen)) : null));
  }
  return frag;
}

function focusRailToggle(): void {
  document.querySelector<HTMLButtonElement>(".app-rail .ar-toggle")?.focus({ preventScroll: true });
}

export function closeTreePane(): void {
  const form = sidebarForm();
  if (form === "pinned") {
    persist("treeMode", "floating");
    store.set({ treeMode: "floating", treeOpen: false, treeCollapsed: false });
  } else {
    store.set({ treeOpen: false, ...(form === "column" ? { duoInlineTreeHidden: true } : {}) });
  }
  // A shortcut can close the sidebar while another overlay owns the focus.
  if (form !== "compact" && !document.activeElement?.closest(".palette, .menu, .modal, .popover")) {
    focusRailToggle();
  }
}

export function toggleTreePane(): void {
  const s = store.get();
  const form = sidebarForm(s);
  if (form !== "compact") {
    if (form !== "narrow") closeTreePane();
    else if (canDuoInlineTree(s)) store.set({ duoInlineTreeHidden: false, treeOpen: false });
    else store.set({ treeOpen: true });
    return;
  }
  if (isTreeFloating(s)) {
    store.set({ treeOpen: !s.treeOpen });
    return;
  }
  const v = !s.treeCollapsed;
  store.set({ treeCollapsed: v });
  persist(COMPACT_TREE_COLLAPSED_KEY, v ? "1" : "0");
}

/** Open the same library from the file browser, even when Home is busy. */
function spacesShortcut(): HTMLElement | null {
  const total = currentSpacesInventory().active.length;
  if (!total) return null;
  return h("button", {
    type: "button", class: "room-folder-front room-files-spaces", "aria-haspopup": "dialog",
    onclick: (event: MouseEvent) => openSpaces({ opener: event.currentTarget as HTMLElement }),
  }, icon("app", 19), "All spaces", h("span", null, String(total)), icon("chevronRight", 16));
}

/** The phone browses one real folder at a time. The desktop can expand a tree in place. */
function renderPhoneFiles(directory?: TreeNode): Node {
  const s = store.get();
  const content = h("div", { class: "room-files-list" });
  if (!s.tree) return h("div", { role: "status" }, "Loading files…");
  const children = (directory ?? s.tree).children ?? [];
  const inbox = !directory && s.inbox ? findTreeNode(s.tree, s.inbox) : undefined;
  const group = (label: string, children: HTMLElement[]) =>
    h("section", null, h("h2", null, label), h("div", { class: "room-file-group" }, children));
  const row = (entry: TreeNode): HTMLElement => {
    const id = s.owners[entry.path];
    const bot = botById(id);
    const folder = entry.type === "dir";
    const items = entry.children ?? [];
    const folders = items.filter((c) => c.type === "dir").length;
    const files = items.length - folders;
    const counts = [folders ? folders + (folders === 1 ? " folder" : " folders") : "",
      files ? files + (files === 1 ? " file" : " files") : ""].filter(Boolean);
    const kind = folder ? counts.join(", ") || "Empty folder" : entry.name;
    const info = [kind, entry === inbox && !isReadonly(entry.path) && !isSource(entry.path) ? "New notes go here" : "",
      isSource(entry.path) ? "Original material" : isReadonly(entry.path) ? "Read only" : "",
      entry.path === s.archive ? "Archive" : "", s.changed.includes(entry.path) ? "Changed" : ""];
    const menu = (point: { x: number; y: number }) => folder
      ? openFolderMenu(entry, id, point, { inFilesTree: true }) : openFileMenu(entry, id, point);
    const button = h("button", {
      type: "button", class: "tree-row", title: entry.path, dataset: { path: entry.path },
      onclick: () => {
        if (!folder) { go({ view: "page", path: entry.path }); return; }
        browseFolder(entry.path);
        queueMicrotask(() => document.querySelector<HTMLElement>(".room-directory-heading h1")?.focus({ preventScroll: true }));
      },
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu({ x: e.clientX, y: e.clientY }); },
    },
      bot ? crew(bot, 34) : folder ? folderIcon(entry === inbox ? "inbox" : entry.path === s.archive ? "archive"
        : isSource(entry.path) ? "source" : "folder") : fileIcon(entry.kind),
      h("span", { class: "room-file-name" },
        h("strong", null, folder ? entry.name : stripPageExt(entry.name)),
        h("span", null, info.filter(Boolean).join(" · "))),
      folder ? icon("chevronRight", 16) : null);
    attachLongPress(button, menu);
    if (folder) attachFolderDrop(button, entry.path);
    return h("div", { class: "room-file-item" }, button, moreButton(entry, menu));
  };
  if (!directory && s.filesFolder) content.append(h("p", { role: "status" }, "That folder is no longer available."));
  if (!directory) {
    const quick = [inbox ? row(inbox) : null, spacesShortcut()].filter((x) => x !== null);
    if (quick.length) content.append(group("Quick access", quick));
  }
  const front = directory && s.fronts[directory.path];
  if (front && directory) content.append(h("button", {
    type: "button", class: "room-folder-front", onclick: () => go({ view: "page", path: front }),
  }, icon("file", 18), "Open " + (s.apps.includes(directory.path) ? "app" : "front page"), icon("chevronRight", 15)));
  const browse = children.filter((c) => c !== inbox);
  if (browse.length) {
    content.append(group(directory ? directory.path.includes("/") ? directory.path : "Contents" : "Browse", browse.map(row)));
  } else if (!inbox) content.append(h("p", null, directory ? "This folder is empty." : "No files yet."));
  if (!directory) {
    const deleted = h("button", {
      type: "button", class: "recently-deleted-row room-deleted", "aria-haspopup": "dialog",
      onclick: () => { if (store.get().deletedCount) void openRecentlyDeleted(deleted); else toast("No recently deleted files."); },
    }, h("span", { class: "room-file-symbol" }, icon("trash", 21)), h("span", { class: "room-file-name" },
      h("strong", null, "Recently deleted"), h("span", null, "Check retained versions")), icon("chevronRight", 16));
    content.append(group("Recovery", [deleted]));
  }
  return content;
}

function renderTree(): Node {
  const s = store.get();
  const tree = s.tree;
  const frag = document.createDocumentFragment();
  if (!tree) return frag;
  const spaces = spacesShortcut();
  if (spaces) frag.append(spaces);
  const card = h("div", { class: "list-card" });
  const route = s.route;
  const current = route.view === "page" ? route.path : "";
  const top = tree.children ?? [];
  const inbox = s.inbox ? top.find((c) => c.path === s.inbox) : undefined;
  const sets = { changed: new Set(s.changed), apps: new Set(s.apps) };
  if (inbox?.type === "dir") card.append(node(inbox, current, 0, sets));
  // Top-level folders without an agent are sections; everything else is listed under the vault.
  const loose: TreeNode[] = [];
  for (const c of top) {
    if (c === inbox) continue;
    if (c.type === "dir" && !s.owners[c.path]) {
      const isArchive = c.path === s.archive;
      const open = !isArchive || s.expanded[c.path];
      const front = s.fronts[c.path];
      const sectionHead = h("div", { class: "section-head", oncontextmenu: (e: MouseEvent) => { e.preventDefault(); openFolderMenu(c, undefined, { x: e.clientX, y: e.clientY }, { inFilesTree: true }); } },
        // A section with a front page (projects.org, README.md) opens it.
        front
          ? h("a", { href: "#", class: "section-link", title: `Open ${front}`, onclick: (e: Event) => { e.preventDefault(); go({ view: "page", path: front }); } }, c.name)
          : h("span", { title: c.path }, c.name),
        isArchive
          ? h("button", { "aria-label": open ? `Collapse ${c.name}` : `Expand ${c.name}`, onclick: () => toggleFolder(c.path) }, icon(open ? "chevronDown" : "chevronRight", 14))
          : h("button", { title: `New folder in ${c.name}`, "aria-label": `New folder in ${c.name}`, onclick: () => newFolder(c.path) }, icon("plus", 14)));
      attachFolderDrop(sectionHead, c.path);
      card.append(sectionHead);
      if (open) for (const child of c.children ?? []) card.append(node(child, current, 0, sets));
    } else {
      loose.push(c);
    }
  }
  if (loose.length) {
    card.append(h("div", { class: "section-head" }, h("span", null, "Vault"),
      h("button", { title: "New folder", "aria-label": "New folder", onclick: () => newFolder("") }, icon("plus", 14))));
    for (const c of loose) card.append(node(c, current, 0, sets));
  }
  if (card.childNodes.length) frag.append(card);
  const deletedRow = renderRecentlyDeletedRow();
  if (deletedRow) frag.append(deletedRow);
  return frag;
}

function isReadonly(path: string): boolean {
  return store.get().readonly.some((r) => path === r || path.startsWith(`${r}/`));
}

function isSource(path: string): boolean {
  return store.get().sources.some((r) => path === r || path.startsWith(`${r}/`));
}

export { node as treeNode };

function node(n: TreeNode, current: string, depth: number, sets?: { changed: Set<string>; apps: Set<string> }): Node {
  const s = store.get();
  const botId = s.owners[n.path];
  const bot = botById(botId);
  const botMark = bot ? agentStateMark(bot) : null;
  if (n.type === "file") {
    const changed = sets ? sets.changed.has(n.path) : s.changed.includes(n.path);
    const fileRow = h("button", {
      class: ["tree-row", current === n.path && "selected"],
      dataset: { path: n.path },
      title: n.path,
      onclick: () => go({ view: "page", path: n.path }),
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); openFileMenu(n, botId, { x: e.clientX, y: e.clientY }); },
    },
      h("span", { class: "twisty" }),
      // A page with its own agent shows the agent.
      bot ? crew(bot, 22) : h("span", { class: "file-icon" }, icon(n.kind === "pdf" ? "pdf" : n.kind === "image" || n.kind === "svg" ? "image" : n.kind === "audio" ? "audio" : n.kind === "video" ? "video" : n.kind === "app" ? "app" : "file", 15)),
      // A page agent is shown by its name ("Personal website"), not its file name.
      h("span", { class: "label", title: n.path }, bot ? bot.name : stripPageExt(n.name)),
      isSource(n.path)
        ? h("span", { class: "tree-tag", title: "A source: agents do not change it" }, icon("lock", 11))
        : isReadonly(n.path)
          ? h("span", { class: "tree-tag", title: "Generated: edit the source note" }, icon("lock", 11))
          : null,
      botMark,
      changed ? h("span", { class: "dot changed", title: "Changed since you last looked" }) : null);
    attachLongPress(fileRow, (pt) => openFileMenu(n, botId, pt));
    return h("div", { class: "tree-item" }, fileRow, moreButton(n, (at) => openFileMenu(n, botId, at)));
  }
  const open = !!s.expanded[n.path];
  const deckInbox = depth === 0 && n.path === s.inbox && s.duo.mode === "folded-l";
  const isApp = sets ? sets.apps.has(n.path) : s.apps.includes(n.path);
  const row = h("button", {
    class: ["tree-row", deckInbox && "nav-inbox", bot && s.botId === bot.id && s.pinned && "selected"],
    dataset: { path: n.path },
    title: n.path,
    "aria-expanded": open ? "true" : "false",
    onclick: () => {
      toggleFolder(n.path);
      if (bot && !s.pinned) selectBot(bot.id);
      // Opening a folder shows its front page (index, README, main, or the folder note).
      const front = s.fronts[n.path];
      if (!open && front) go({ view: "page", path: front });
    },
    oncontextmenu: (e: MouseEvent) => { e.preventDefault(); openFolderMenu(n, botId, { x: e.clientX, y: e.clientY }, { inFilesTree: true }); },
  },
    h("span", { class: "twisty" }, icon(open ? "chevronDown" : "chevronRight", 12)),
    bot ? crew(bot, 22) : !isApp
      ? folderIcon(n.path === s.inbox ? "inbox" : n.path === s.archive ? "archive" : isSource(n.path) ? "source" : "folder", 21)
      : h("span", { class: "file-icon" }, icon("app", 15)),
    h("span", { class: "label" }, n.name),
    deckInbox ? inboxCount(n) : null,
    bot && isApp ? h("span", { class: "tree-tag", title: "An app: opening the folder opens it" }, icon("app", 11)) : null,
    isSource(n.path)
      ? h("span", { class: "tree-tag", title: "A source: agents do not change it" }, icon("lock", 11))
      : isReadonly(n.path)
        ? h("span", { class: "tree-tag", title: "Generated: edit the source note" }, icon("lock", 11))
        : null,
    botMark);
  attachLongPress(row, (pt) => openFolderMenu(n, botId, pt, { inFilesTree: true }));
  attachFolderDrop(row, n.path);
  return h("div", null, h("div", { class: "tree-item" }, row, moreButton(n, (at) => openFolderMenu(n, botId, at, { inFilesTree: true }))),
    open ? h("div", { class: "tree-children" }, (n.children ?? []).map((c) => node(c, current, depth + 1, sets))) : null);
}

/** The row's menu, also on hover: right-click and long press are easy to miss. */
function moreButton(n: TreeNode, open: (at: { x: number; y: number; anchorX?: number; anchorY?: number }) => void): HTMLElement {
  const btn = h("button", {
    class: "icon-btn row-more", title: "More", "aria-label": `More for ${n.name}`,
    onclick: (e: MouseEvent) => {
      e.stopPropagation();
      const r = btn.getBoundingClientRect();
      open({ x: r.right - 190, y: r.bottom + 4, anchorX: r.left + r.width / 2, anchorY: r.top + r.height / 2 });
    },
  }, icon("more", 15));
  return btn;
}

export function attachLongPress(el: HTMLElement, fn: (pt: { x: number; y: number }) => void): void {
  let timer: number | undefined;
  el.addEventListener("touchstart", (e) => {
    const t = e.touches[0]!;
    timer = window.setTimeout(() => fn({ x: t.clientX, y: t.clientY }), 550);
  }, { passive: true });
  for (const ev of ["touchend", "touchmove", "touchcancel"]) el.addEventListener(ev, () => clearTimeout(timer), { passive: true });
}

export function sectionFolders(): TreeNode[] {
  const s = store.get();
  const top = s.tree?.children ?? [];
  return top.filter((c) => c.type === "dir" && !s.owners[c.path] && c.path !== s.inbox && c.path !== s.archive);
}
