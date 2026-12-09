/**
 * Command bar for search, ask and capture across every screen: desktop, tablet, iPhone Duo
 * (LAYOUT.md C10, C12.7) and the phone's full-screen Search form (LAYOUT.md C14.5).
 * Shares the Vault sending path with the phone's New sheet.
 */
import { groupAgents, stripPageExt } from "../lib/agents.ts";
import {
  CAPTURE_STARTERS, COMMAND_BAR_MODES, modeKeyHints, modePlaceholder, nextCommandMode, resolveSearchActiveIndex,
  TextSearchController, type CommandBarMode,
} from "../lib/command-bar.ts";
import { h, replace } from "../lib/dom.ts";
import { DUO_MODES } from "../lib/duo.ts";
import { icon } from "../lib/icons.ts";
import { api } from "../lib/api.ts";
import { allFiles, go, isDuoNewHome, isMobile, isOrdinaryMode, recentPages, selectBot, sendNewMessage, setDuoPreference, setTheme, showChat, store } from "../state.ts";
import type { BotStatus, SearchResult, TreeNode } from "../types.ts";
import { crew } from "./crew.ts";
import { newFolder } from "./menus.ts";
import { closeNewSheet } from "./newsheet.ts";
import { scrollToLine } from "./page.ts";
import { dispatchVaultSend } from "./today.ts";
import { sectionFolders } from "./tree.ts";

type Item = {
  key: string;
  group: string;
  label: string | Node;
  sub?: string;
  icon?: Node;
  restoreFocus?: boolean;
  keepOpen?: boolean;
  run: () => void;
};

const SEARCH_NO_ANSWER = "Search did not answer.";

/** A line of a page as words: list markers, heading marks, checkboxes and link brackets removed. */
function cleanLine(line: string, stripPriority = false): string {
  const cleaned = stripPriority
    ? line
        .replace(/^\s*(?:#{1,6}|\*+)\s+(?:(?:TODO|NEXT|WAITING|HOLD|DONE|CANCELLED|CANCELED)\s+)?(?:\[#[A-Z]\]\s+)?/, "")
        .replace(/^\s*(?:[-+]|\d+[.)])\s+(?:\[[ xX-]\]\s+)?/, "")
    : line
        .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX-]\]\s+)?/, "")
        .replace(/^\s*(?:#{1,6}|\*+)\s+(?:(?:TODO|NEXT|WAITING|HOLD|DONE|CANCELLED|CANCELED)\s+)?/, "");
  return cleaned
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1")
    .replace(/\[\[[^\]]*\]\[([^\]]+)\]\]/g, "$1")
    .replace(/\s*:[\w@#%:]+:\s*$/, "")
    .trim();
}

/** The text with the query (or its first matching word) in bold, once, where it first appears. */
function withMatch(text: string, query: string): Node {
  if (!query) return document.createTextNode(text);
  const lower = text.toLowerCase();
  const candidates = [query, ...query.trim().split(/\s+/).filter(Boolean)];
  for (const term of candidates) {
    const i = lower.indexOf(term.toLowerCase());
    if (i >= 0) {
      return h("span", null, text.slice(0, i), h("strong", null, text.slice(i, i + term.length)), text.slice(i + term.length));
    }
  }
  return document.createTextNode(text);
}

function pageItem(group: string, f: TreeNode): Item {
  const parts = f.path.split("/");
  const isAppIndex = f.kind === "app" && parts.length > 1 && /^index\.(html?|openui)$/i.test(parts[parts.length - 1]!);
  const label = isAppIndex ? parts[parts.length - 2]! : stripPageExt(f.name);
  const folder = (isAppIndex ? parts.slice(0, -2) : parts.slice(0, -1)).join("/") || "Vault";
  return {
    key: `${group}:${f.path}`,
    group,
    label,
    sub: folder,
    icon: icon(
      f.kind === "pdf" ? "pdf"
        : f.kind === "image" || f.kind === "svg" ? "image"
        : f.kind === "audio" ? "audio"
        : f.kind === "video" ? "video"
        : f.kind === "app" ? "app"
        : "file",
      16,
    ),
    run: () => go({ view: "page", path: f.path }),
  };
}

function agentItem(b: BotStatus): Item {
  return {
    key: `agent:${b.id}`,
    group: "Agents",
    label: b.name,
    sub: b.path || "whole vault",
    icon: crew(b, 28),
    run: () => {
      if (isMobile()) {
        selectBot(b.id);
        showChat();
      } else {
        selectBot(b.id, { pin: true });
        showChat();
      }
    },
  };
}

let open = false;
let activeMode: CommandBarMode | null = null;
let closeActivePalette: ((opts?: { restoreFocus?: boolean }) => void) | null = null;
let restoreActivePalette: ((text: string, mode: CommandBarMode) => void) | null = null;

export function isPaletteOpen(): boolean {
  return open;
}

export function paletteMode(): CommandBarMode | null {
  return open ? activeMode : null;
}

export function closePalette(opts?: { restoreFocus?: boolean }): void {
  closeActivePalette?.(opts);
}

function restorePalette(text: string, mode: CommandBarMode): void {
  if (open && restoreActivePalette) {
    restoreActivePalette(text, mode);
    return;
  }
  openPalette(text, { mode });
}

export function openPalette(initial = "", opts: { mode?: CommandBarMode } = {}): void {
  if (open) return;
  closeNewSheet({ restoreFocus: false, immediate: true });
  const s0 = store.get();
  const ordinary = isOrdinaryMode(s0);
  const duoBar = isDuoNewHome(s0);
  const phoneSearch = !ordinary && !duoBar;
  const isCover = s0.duo.mode === "closed-portrait" || s0.duo.mode === "closed-landscape";
  if (!ordinary && s0.treeOpen) store.set({ treeOpen: false });
  open = true;

  const hasVault = Boolean(s0.bots.find((b) => b.kind === "vault"));
  const allowModes = !phoneSearch && hasVault;
  let mode: CommandBarMode = allowModes ? (opts.mode ?? "search") : "search";
  activeMode = mode;

  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const openerFocusKey = opener?.dataset.focus ?? null;
  const scrim = h("div", { class: "scrim" });
  const input = h("textarea", {
    class: "cb-input",
    rows: 1,
    placeholder: modePlaceholder(mode),
    "aria-label": COMMAND_BAR_MODES.find((m) => m.id === mode)?.label ?? "Search",
    value: initial,
    ...(duoBar || phoneSearch ? { enterkeyhint: mode === "search" ? "search" : "send" } : {}),
    role: "combobox",
    "aria-expanded": "true",
    "aria-controls": "command-bar-results",
    "aria-autocomplete": "list",
  });

  const syncInputRows = (): void => {
    const lines = input.value.split("\n").length;
    input.rows = lines > 1 ? Math.min(6, Math.max(2, lines)) : 1;
  };

  const results = h("div", { class: "results", id: "command-bar-results", role: "listbox" });
  const searchAlert = h("div", { class: "group", role: "alert" }, SEARCH_NO_ANSWER);
  const modeButtons = new Map<CommandBarMode, HTMLButtonElement>();
  let sendBtn: HTMLButtonElement | null = null;

  let items: Item[] = [];
  let active = 0;
  let userMoved = false;
  let pendingEnter = false;
  let includeHidden = false;
  let textResults: Item[] = [];
  let textResultsQuery = "";

  const onDocKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  const close = (closeOpts: { restoreFocus?: boolean } = {}): void => {
    if (!open) return;
    open = false;
    activeMode = null;
    pendingEnter = false;
    closeActivePalette = null;
    restoreActivePalette = null;
    searchCtrl.cancel();
    document.removeEventListener("keydown", onDocKey, true);
    scrim.remove();
    box.remove();
    store.set({ layoutTick: store.get().layoutTick + 1 });
    if (closeOpts.restoreFocus !== false) {
      let target: HTMLElement | null = opener?.isConnected ? opener : null;
      if (!target && openerFocusKey) {
        for (const el of document.querySelectorAll<HTMLElement>("[data-focus]")) {
          if (el.dataset.focus === openerFocusKey) {
            target = el;
            break;
          }
        }
      }
      if (target && !target.closest("[inert]")) target.focus();
    }
  };
  closeActivePalette = close;
  scrim.addEventListener("click", () => close());
  document.addEventListener("keydown", onDocKey, true);

  if (duoBar && hasVault) {
    sendBtn = h("button", {
      class: "send-btn cb-send hidden",
      type: "button",
      "aria-label": "Send",
      title: "Send",
      disabled: true,
      onmousedown: (e: MouseEvent) => e.preventDefault(),
      onclick: () => {
        if (mode !== "search") sendVaultFromBar(mode, input.value, mode);
      },
    }, icon("send", 15)) as HTMLButtonElement;
  }
  const field = h("div", { class: "cb-field" }, icon("search", 18), input, sendBtn);
  const headAction = phoneSearch
    ? h("button", {
        class: "btn quiet palette-cancel",
        type: "button",
        onclick: () => close(),
      }, "Cancel")
    : duoBar
      ? h("button", {
          class: "icon-btn cb-close",
          type: "button",
          "aria-label": "Close",
          title: "Close",
          onclick: () => close(),
        }, icon("x", 18))
      : null;
  const head = h("div", { class: "palette-head" }, field, headAction);
  const hasHiddenLayout = Boolean(s0.layout?.hidden?.length);
  const hiddenToggleBtn = hasHiddenLayout
    ? h("button", {
        class: "chip cb-hidden-toggle",
        type: "button",
        "aria-pressed": "false",
        title: "Include hidden folders in search results",
        onmousedown: (e: MouseEvent) => e.preventDefault(),
        onclick: () => {
          includeHidden = !includeHidden;
          hiddenToggleBtn!.setAttribute("aria-pressed", includeHidden ? "true" : "false");
          hiddenToggleBtn!.classList.toggle("on", includeHidden);
          const qStr = input.value.trim();
          textResults = [];
          textResultsQuery = "";
          if (qStr.length >= 2 && mode === "search") {
            void searchCtrl.runNow(qStr);
          } else {
            buildSearch(true);
          }
          input.focus();
        },
      }, "Include hidden") as HTMLButtonElement
    : null;
  const modesRow = allowModes || hiddenToggleBtn
    ? h("div", { class: "cb-modes", role: "group", "aria-label": "Mode" },
        ...(allowModes
          ? COMMAND_BAR_MODES.map((m) => {
              const btn = h("button", {
                class: "chip",
                type: "button",
                dataset: { mode: m.id },
                "aria-pressed": m.id === mode ? "true" : "false",
                onmousedown: (e: MouseEvent) => e.preventDefault(),
                onclick: () => {
                  setMode(m.id);
                  input.focus();
                },
              }, m.label) as HTMLButtonElement;
              modeButtons.set(m.id, btn);
              return btn;
            })
          : []),
        hiddenToggleBtn)
    : null;
  const panel = allowModes ? h("div", { class: "cb-panel hidden" }) : null;
  const foot = (phoneSearch || isCover) ? null : h("div", { class: "cb-foot", "aria-hidden": "true" });
  const box = h("div", {
    class: ["palette", "command-bar", phoneSearch && "is-phone-search"],
    role: "dialog",
    "aria-modal": "true",
    "aria-label": allowModes ? "Command bar" : "Search",
  }, head, modesRow, results, panel, foot);

  const commands = (): (Item & { label: string })[] => [
    { key: "cmd:home", group: "Commands", label: "Home", icon: icon("home", 16), run: () => go({ view: "today" }) },
    { key: "cmd:tasks", group: "Commands", label: "Tasks", icon: icon("tasks", 16), run: () => go({ view: "tasks" }) },
    // One "New folder in …" per section folder (Projects, Areas, or whatever the vault has).
    ...sectionFolders().map((f) => ({
      key: `cmd:new:${f.path}`, group: "Commands", label: `New folder in ${f.name}`, icon: icon("plus", 16), run: () => void newFolder(f.path),
    })),
    { key: "cmd:theme:day", group: "Commands", label: "Theme: Day", icon: icon("sun", 16), run: () => setTheme("day") },
    { key: "cmd:theme:night", group: "Commands", label: "Theme: Night", icon: icon("moon", 16), run: () => setTheme("night") },
    { key: "cmd:theme:system", group: "Commands", label: "Theme: System", icon: icon("contrast", 16), run: () => setTheme("system") },
    { key: "cmd:duo:auto", group: "Commands", label: "Duo view: Auto", icon: icon("refresh", 16), run: () => setDuoPreference("auto") },
    ...DUO_MODES.map((m) => ({
      key: `cmd:duo:${m.id}`,
      group: "Commands",
      label: `Duo view: ${m.label}`,
      sub: m.description,
      icon: icon("layers", 16),
      run: () => setDuoPreference(m.id),
    })),
    { key: "cmd:settings", group: "Commands", label: "Settings", icon: icon("settings", 16), run: () => go({ view: "settings" }) },
  ];

  const score = (text: string, query: string): number => {
    const t = text.toLowerCase();
    const qq = query.toLowerCase();
    if (!qq) return 1;
    if (t.includes(qq)) return 100 - t.indexOf(qq) - t.length / 100;
    let i = 0;
    for (const ch of t) if (ch === qq[i]) i++;
    return i === qq.length ? 10 - t.length / 100 : 0;
  };

  const toTextItems = (query: string, rows: SearchResult[]): Item[] =>
    rows.slice(0, 8).map((x) => {
      const excerpt = withMatch(cleanLine(x.excerpt ?? "", true) || x.path, query);
      const totalHits = x.total_hits ?? x.hits?.length ?? 1;
      const more = Math.max(0, totalHits - 1);
      const label = more > 0
        ? h("span", { style: { display: "flex", flexDirection: "column", minWidth: "0" } },
            excerpt,
            h("span", { class: "muted", style: { fontSize: "var(--fs-caption)" } }, `and ${more} more in this page`))
        : excerpt;
      return {
        key: `text:${x.path}:${x.line ?? 0}`,
        group: "In pages",
        label,
        sub: stripPageExt(x.path),
        icon: icon("search", 16),
        run: () => {
          go({ view: "page", path: x.path });
          if (typeof x.line === "number" && x.line > 0) scrollToLine(x.path, x.line);
        },
      };
    });

  const sendVaultFromBar = (kind: "ask" | "capture", rawText: string, returnMode: CommandBarMode): void => {
    const text = rawText.trim();
    if (!text) return;
    close({ restoreFocus: kind === "capture" });
    void dispatchVaultSend(kind, text, sendNewMessage, (restored, _err, setAction) => {
      if (isPaletteOpen()) {
        let used = false;
        setAction({
          label: "Put it back",
          run: () => {
            if (used) return;
            used = true;
            restorePalette(restored, returnMode);
          },
        });
      } else {
        openPalette(restored, { mode: returnMode });
      }
    });
  };

  const activateItem = (item: Item): void => {
    if (!item.keepOpen) close({ restoreFocus: item.restoreFocus });
    item.run();
  };

  const searchCtrl = new TextSearchController({
    delayMs: 150,
    minLength: 2,
    search: async (query, signal) => {
      const url = `/api/search?q=${encodeURIComponent(query)}${includeHidden ? "&hidden=1" : ""}`;
      const r = await api.get<{ results: SearchResult[] }>(url, { signal, timeoutMs: 0 });
      return r.results;
    },
    onResults: (query, rows) => {
      if (!open || mode !== "search") return;
      textResultsQuery = query;
      textResults = toTextItems(query, rows);
      buildSearch(true);
      if (pendingEnter && query === input.value.trim()) {
        pendingEnter = false;
        const it = active >= 0 ? items[active] : undefined;
        if (it) activateItem(it);
      }
    },
    onError: () => {
      pendingEnter = false;
      if (!open || mode !== "search") return;
      const query = input.value.trim();
      textResultsQuery = query;
      textResults = [{
        key: "text:retry",
        group: SEARCH_NO_ANSWER,
        label: "Try again",
        icon: icon("refresh", 16),
        keepOpen: true,
        run: () => {
          textResults = [];
          textResultsQuery = "";
          buildSearch(true);
          input.focus();
          void searchCtrl.runNow(query);
        },
      }];
      buildSearch(true);
    },
  });

  const buildSearch = (preserveSelection = false): void => {
    const prevKey = preserveSelection && userMoved && active >= 0 ? items[active]?.key : undefined;
    const prevActive = active;
    const query = input.value.trim();
    const s = store.get();
    if (!query) {
      const filesByPath = new Map(allFiles().map((f) => [f.path, f]));
      const recent: Item[] = [];
      for (const path of recentPages()) {
        const f = filesByPath.get(path);
        if (f) recent.push(pageItem("Recent", f));
      }
      const { active: activeBots, quiet } = groupAgents(s.bots, {});
      const agents = [...activeBots, ...quiet].map(agentItem);
      const cmds = commands().slice(0, 3);
      items = [...recent, ...agents, ...cmds];
      active = items.length ? Math.min(Math.max(0, active), items.length - 1) : -1;
      renderResults();
      return;
    }
    // Pages, PDFs, images and apps; an app's own code and manifest are not pages.
    const pages = allFiles()
      .filter((f) => f.kind !== "other" && f.name !== "peers.app.json")
      .map((f) => ({ f, sc: score(f.path, query) }))
      .filter((x) => x.sc > 0)
      .sort((a, b) => b.sc - a.sc)
      .slice(0, 8)
      .map(({ f }) => pageItem("Pages", f));
    const bots = s.bots
      .filter((b) => score(b.name, query) > 0)
      .slice(0, 5)
      .map(agentItem);
    const botSettings = query.length > 1 ? s.bots
      .filter((b) => score(`${b.name} settings`, query) > 0 && /set|mem|trig|conf/i.test(query))
      .slice(0, 3)
      .map((b) => ({
        key: `bot-settings:${b.id}`,
        group: "Agents",
        label: `${b.name} settings`,
        sub: "instructions, memory, triggers",
        icon: icon("sliders", 16),
        run: () => go({ view: "bot", id: b.id }),
      }))
      : [];
    const cmds = commands().filter((c) => score(c.label, query) > 0).slice(0, 8);
    const actions: Item[] = hasVault
      ? [
          {
            key: "action:ask",
            group: "Actions",
            label: `Ask Vault about "${query}"`,
            icon: icon("comment", 16),
            restoreFocus: false,
            run: () => sendVaultFromBar("ask", query, "search"),
          },
          {
            key: "action:capture",
            group: "Actions",
            label: `Capture "${query}" as a note`,
            icon: icon("pen", 16),
            restoreFocus: true,
            run: () => sendVaultFromBar("capture", query, "search"),
          },
        ]
      : [];
    items = [...pages, ...textResults, ...bots, ...botSettings, ...cmds, ...actions];
    const resolved = resolveSearchActiveIndex(items, {
      ordinary: true,
      preserveSelection,
      userMoved,
      prevKey,
      prevActive,
    });
    active = resolved.active;
    userMoved = resolved.userMoved;
    renderResults();
  };

  const renderResults = (): void => {
    let lastGroup = "";
    const nodes: Node[] = [];
    items.forEach((it, i) => {
      if (it.group !== lastGroup) {
        nodes.push(it.group === SEARCH_NO_ANSWER ? searchAlert : h("div", { class: "group" }, it.group));
        lastGroup = it.group;
      }
      nodes.push(h("button", {
        id: `command-bar-option-${encodeURIComponent(it.key)}`,
        class: ["item", i === active && "active"], role: "option", tabindex: -1,
        "aria-selected": i === active ? "true" : "false",
        onmousedown: (e: MouseEvent) => e.preventDefault(),
        onclick: () => activateItem(it),
        onmousemove: () => {
          if (it.group === "Actions") return;
          if (active !== i) {
            pendingEnter = false;
            userMoved = true;
            active = i;
            renderResults();
          }
        },
      }, it.icon ?? null, h("span", null, it.label), it.sub ? h("span", { class: "sub" }, it.sub) : null));
    });
    const alertIndex = nodes.indexOf(searchAlert);
    if (alertIndex >= 0 && searchAlert.parentNode === results) {
      // Moving the alert out and back in would announce the same failure again.
      for (const node of [...results.childNodes]) {
        if (node !== searchAlert) node.remove();
      }
      searchAlert.before(...nodes.slice(0, alertIndex));
      searchAlert.after(...nodes.slice(alertIndex + 1));
    } else {
      replace(results, nodes.length ? nodes : h("div", { class: "group" }, "Nothing found"));
    }
    const row = results.querySelector<HTMLElement>(".item.active");
    if (row) {
      input.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  };

  const renderModeChrome = (): void => {
    syncInputRows();
    if (panel) {
      const isSearch = mode === "search";
      if (hiddenToggleBtn) hiddenToggleBtn.classList.toggle("hidden", !isSearch);
      input.setAttribute("aria-expanded", String(isSearch));
      if (!isSearch) input.removeAttribute("aria-activedescendant");
      results.classList.toggle("hidden", !isSearch);
      panel.classList.toggle("hidden", isSearch);
      if (sendBtn) {
        sendBtn.classList.toggle("hidden", isSearch);
        sendBtn.disabled = !input.value.trim();
      }
      if (mode === "ask") {
        const isEmpty = !input.value.trim();
        replace(
          panel,
          h("p", { class: "cb-note" }, "Enter sends this to Vault and opens the chat."),
          isEmpty
            ? h("div", { class: "cb-starters" },
                CAPTURE_STARTERS.map((text) =>
                  h("button", {
                    class: "chip",
                    type: "button",
                    onmousedown: (e: MouseEvent) => e.preventDefault(),
                    onclick: () => {
                      input.value = text;
                      syncInputRows();
                      renderModeChrome();
                      input.focus();
                      input.setSelectionRange(text.length, text.length);
                    },
                  }, text)))
            : null,
        );
      } else if (mode === "capture") {
        replace(
          panel,
          h("p", { class: "cb-note" }, "Enter sends this note to Vault to file. You stay where you are."),
        );
      }
    }
    if (foot) {
      replace(foot, ...modeKeyHints(mode, allowModes).map((hint) => h("span", { class: "cb-hint" }, hint)));
    }
  };

  const setMode = (next: CommandBarMode): void => {
    if (!allowModes) return;
    const resolved: CommandBarMode = next;
    if (mode === resolved) return;
    mode = resolved;
    activeMode = mode;
    input.placeholder = modePlaceholder(mode);
    input.setAttribute("aria-label", COMMAND_BAR_MODES.find((m) => m.id === mode)?.label ?? "Search");
    if (duoBar) {
      input.enterKeyHint = mode === "search" ? "search" : "send";
      store.set({ layoutTick: store.get().layoutTick + 1 });
    }
    for (const [id, btn] of modeButtons) {
      btn.setAttribute("aria-pressed", id === mode ? "true" : "false");
    }
    userMoved = false;
    pendingEnter = false;
    if (mode === "search") {
      const q = input.value.trim();
      if (q.length >= 2 && textResultsQuery !== q) {
        textResults = [];
        textResultsQuery = "";
        searchCtrl.update(q);
      } else if (q.length < 2) {
        textResults = [];
        textResultsQuery = "";
        searchCtrl.pause();
      }
      buildSearch();
    } else {
      searchCtrl.pause();
    }
    renderModeChrome();
  };

  input.addEventListener("input", () => {
    syncInputRows();
    if (mode === "search") {
      const q = input.value.trim();
      if (q !== textResultsQuery) {
        textResults = [];
        textResultsQuery = "";
      }
      active = 0;
      userMoved = false;
      pendingEnter = false;
      buildSearch();
      searchCtrl.update(q);
    } else {
      renderModeChrome();
    }
  });

  box.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    if (e.target === input && allowModes) {
      e.preventDefault();
      setMode(nextCommandMode(mode, e.shiftKey, true));
      return;
    }
    const stops = [...box.querySelectorAll<HTMLElement>(".cb-input, button:not([disabled]):not([tabindex='-1'])")]
      .filter((control) => control.getClientRects().length > 0);
    const first = stops[0];
    const last = stops.at(-1);
    if (e.target !== (e.shiftKey ? first : last)) return;
    e.preventDefault();
    (e.shiftKey ? last : first)?.focus();
  });

  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (mode === "search") {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (items.length) {
          pendingEnter = false;
          userMoved = true;
          active = active < 0 ? 0 : Math.min(items.length - 1, active + 1);
          renderResults();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (items.length) {
          pendingEnter = false;
          userMoved = true;
          active = active < 0 ? items.length - 1 : Math.max(0, active - 1);
          renderResults();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (!userMoved && searchCtrl.isPending()) {
          pendingEnter = true;
          searchCtrl.flush();
          return;
        }
        const it = active >= 0 ? items[active] : undefined;
        if (it) activateItem(it);
      }
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendVaultFromBar(mode, input.value, mode);
    }
  });

  restoreActivePalette = (text, nextMode) => {
    if (!open) return;
    const resolved: CommandBarMode = allowModes ? nextMode : "search";
    pendingEnter = false;
    const joined = input.value ? `${input.value}\n\n${text}` : text;
    input.value = joined;
    syncInputRows();
    if (allowModes && mode !== resolved) {
      setMode(resolved);
    } else if (mode === "search") {
      const q = joined.trim();
      textResults = [];
      textResultsQuery = "";
      active = 0;
      userMoved = false;
      buildSearch();
      if (q.length >= 2) searchCtrl.update(q);
      else searchCtrl.pause();
      renderModeChrome();
    } else {
      renderModeChrome();
    }
    input.focus();
    input.setSelectionRange(joined.length, joined.length);
  };

  document.body.append(scrim, box);
  syncInputRows();
  store.set({ layoutTick: store.get().layoutTick + 1 });
  if (mode === "search") {
    buildSearch();
    if (initial.trim().length >= 2) searchCtrl.update(initial);
  }
  renderModeChrome();
  input.focus();
  if (initial) input.setSelectionRange(initial.length, initial.length);
}
