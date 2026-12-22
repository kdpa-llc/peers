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
import { fileIcon } from "./rooms-file-icon.ts";
import { api } from "../lib/api.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { currentSpacesInventory, openRoomsSpaces } from "./rooms-spaces.ts";
import {
  anchorShift, BEST_MATCH_TIER, WEAK_TIER, bodyOnly, checkPath, disambiguators, exactCommand, folderOf, isNoteKind,
  plainExcerpt, rankFiles, rankTasks, relocateTask, startTrail, taskId, taskScope, titleOf,
} from "../lib/rooms-search.ts";
import { allFiles, go, isDuoNewHome, isMobile, isOrdinaryMode, loadTasks, recentPages, selectBot, sendNewMessage, setDuoPreference, setTheme, showChat, store } from "../state.ts";
import type { BotStatus, SearchResult, TaskView, TreeNode } from "../types.ts";
import { crew } from "./crew.ts";
import { newFolder } from "./menus.ts";
import { closeNewSheet, openNewSheet } from "./newsheet.ts";
import { scrollToLine } from "./page.ts";
import {
  elsewhereMeta, folderMeta, installSearchTrail, markBackToResults, noRecents, noResults, openResult, resolveResultPath, roomsSearch,
  ROOMS_GROUP_LABEL, rowText, scopeLine, searchingLine, taskMeta, type RowStatus,
} from "./rooms-search.ts";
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
  /** Rooms search: the file this row opens, its matching line, and its title for the trail. */
  path?: string;
  line?: number;
  title?: string;
  /** Rooms search: the path was checked after the search and opens as shown. */
  checked?: boolean;
  best?: boolean;
  /** Rooms search: a task hit's identity (file, line, text), so two tasks in one file stay two. */
  taskId?: string;
  taskVersion?: Pick<TaskView, "source_hash" | "duplicate_title">;
};

type RoomsFilter = "all" | "notes" | "files" | "tasks" | "team";
const ROOMS_FILTERS: readonly { id: RoomsFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "notes", label: "Notes" }, { id: "files", label: "Files" },
  { id: "tasks", label: "Tasks" }, { id: "team", label: "Team" },
];
const isRoomsFilter = (v: unknown): v is RoomsFilter => ROOMS_FILTERS.some((f) => f.id === v);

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

/**
 * Rooms capture trial (SPEC §4): the command bar's capture mode opens New on Note with the
 * text instead of sending it to Vault to file. Saving always names its destination first.
 */
const roomsCapture = (): boolean => roomsEnabled("capture");
const modeLabel = (mode: CommandBarMode): string =>
  roomsCapture() && mode === "capture" ? "New note" : COMMAND_BAR_MODES.find((m) => m.id === mode)?.label ?? "Search";
const modeHint = (mode: CommandBarMode): string =>
  roomsCapture() && mode === "capture" ? "Write a note…"
    : roomsSearch() && mode === "search" ? "Search your vault"
    : modePlaceholder(mode);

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

export function openPalette(
  initial = "",
  opts: {
    mode?: CommandBarMode; focusKey?: string; hidden?: boolean; filter?: string; offset?: number | null; recent?: readonly string[];
  } = {},
): void {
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
    placeholder: modeHint(mode),
    "aria-label": modeLabel(mode),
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
  let includeHidden = Boolean(opts.hidden && s0.layout?.hidden?.length);
  let textResults: Item[] = [];
  let textResultsQuery = "";
  // Rooms search trial: ranked names and body hits, one row per path, rows that stay put.
  const rs = roomsSearch();
  let textRaw: SearchResult[] = [];
  let wantKey: string | null = rs ? opts.focusKey ?? null : null;
  let wantOffset: number | null = rs && typeof opts.offset === "number" ? opts.offset : null;
  let filter: RoomsFilter = rs && isRoomsFilter(opts.filter) ? opts.filter : "all";
  let offTasks: (() => void) | null = null;
  let settleOffset: number | null = null;
  // Returning to a list: rank it with the recent pages it was ranked with, until the query changes.
  let frozenRecent: readonly string[] | null = rs && opts.recent ? opts.recent : null;
  const frozenQuery = initial.trim();
  let rankedRecent: readonly string[] = [];
  let pressing = false;
  let deferredRender = false;
  let lead: Node[] = [];
  let tail: Node | null = null;
  const onPressEnd = (): void => {
    if (!pressing) return;
    // The click that ends this press lands first; only then may the list change.
    setTimeout(() => {
      pressing = false;
      if (deferredRender && open) renderResults();
    }, 0);
  };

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
    document.removeEventListener("pointerup", onPressEnd, true);
    document.removeEventListener("pointercancel", onPressEnd, true);
    offTasks?.();
    offTasks = null;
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
  if (rs) {
    document.addEventListener("pointerup", onPressEnd, true);
    document.addEventListener("pointercancel", onPressEnd, true);
    results.addEventListener("pointerdown", () => { pressing = true; });
    installSearchTrail({
      openResults: (req) => {
        closePalette({ restoreFocus: false });
        openPalette(req.query, {
          mode: "search", focusKey: req.focusKey, hidden: req.hidden, filter: req.filter, offset: req.offset, recent: req.recent,
        });
      },
      isOpen: () => isPaletteOpen(),
    });
    // Open tasks are hits too: use the list in memory, load it once if this tab has none yet.
    offTasks = store.on(["tasks", "tasksError"], () => {
      if (open && mode === "search") buildSearch(true);
    });
    if (!s0.tasks) void loadTasks().catch(() => {});
  }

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
        "aria-pressed": includeHidden ? "true" : "false",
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
  hiddenToggleBtn?.classList.toggle("on", includeHidden);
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
              }, modeLabel(m.id)) as HTMLButtonElement;
              modeButtons.set(m.id, btn);
              return btn;
            })
          : []),
        hiddenToggleBtn)
    : null;
  const filterButtons = new Map<RoomsFilter, HTMLButtonElement>();
  const filtersRow = rs
    ? h("div", { class: ["cb-modes", "rs-filters", mode !== "search" && "hidden"], role: "group", "aria-label": "Show" },
        ROOMS_FILTERS.map((f) => {
          const btn = h("button", {
            class: "chip",
            type: "button",
            "aria-pressed": f.id === filter ? "true" : "false",
            onmousedown: (e: MouseEvent) => e.preventDefault(),
            onclick: () => {
              filter = f.id;
              for (const [id, b] of filterButtons) b.setAttribute("aria-pressed", id === filter ? "true" : "false");
              userMoved = false;
              buildSearch();
              input.focus();
            },
          }, f.label) as HTMLButtonElement;
          filterButtons.set(f.id, btn);
          return btn;
        }))
    : null;
  const panel = allowModes ? h("div", { class: "cb-panel hidden" }) : null;
  const foot = (phoneSearch || isCover) ? null : h("div", { class: "cb-foot", "aria-hidden": "true" });
  const box = h("div", {
    class: ["palette", "command-bar", phoneSearch && "is-phone-search"],
    role: "dialog",
    "aria-modal": "true",
    "aria-label": allowModes ? "Command bar" : "Search",
  }, head, modesRow, filtersRow, results, panel, foot);
  if (rs) box.classList.add("rs-bar");

  const hasSpaces = roomsEnabled("decisions") && currentSpacesInventory().active.length > 0;
  const commands = (): (Item & { label: string })[] => [
    { key: "cmd:home", group: "Commands", label: "Home", icon: icon("home", 16), run: () => go({ view: "today" }) },
    { key: "cmd:tasks", group: "Commands", label: "Tasks", icon: icon("tasks", 16), run: () => go({ view: "tasks" }) },
    ...(roomsEnabled("tasks") ? [{
      key: "cmd:agenda", group: "Commands", label: "Agenda", sub: "The next seven days and earlier dates",
      icon: icon("calendar", 16), run: () => go({ view: "tasks", agenda: "week" }),
    }] : []),
    ...(hasSpaces ? [{
      key: "cmd:spaces", group: "Commands", label: "Spaces", sub: "Browse all spaces",
      icon: icon("app", 16), run: () => openRoomsSpaces({ opener }),
    }] : []),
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
    ...(roomsCapture()
      ? [
          { key: "cmd:new:note", group: "Commands", label: "New note", sub: "Save a file in the vault", icon: icon("pen", 16), run: () => openNewSheet({ mode: "note" }) },
          { key: "cmd:new:tasks", group: "Commands", label: "Add tasks", sub: "One per line, to a page you choose", icon: icon("tasks", 16), run: () => openNewSheet({ mode: "tasks" }) },
          { key: "cmd:new:ask", group: "Commands", label: "Ask an agent", sub: "Starts a new conversation", icon: icon("comment", 16), run: () => openNewSheet({ mode: "ask" }) },
        ]
      : []),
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
    if (kind === "capture" && roomsCapture()) {
      // Never file a note through a message: New shows the file and name before saving.
      // Focus returns to the bar's opener first, so closing New lands there too.
      close();
      openNewSheet({ mode: "note", text: rawText });
      return;
    }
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
    if (rs && item.path && !item.checked) {
      void openChecked(item);
      return;
    }
    if (rs && item.path) {
      recordTrail(item);
      markBack(item);
    }
    if (!item.keepOpen) close({ restoreFocus: item.restoreFocus });
    item.run();
  };

  /** Browser Back from the opened file reopens this list: query, filter, the row and its place. */
  const markBack = (item: Item): void => {
    const query = input.value.trim();
    if (!query || !item.path) return;
    markBackToResults(item.path, {
      query,
      hidden: includeHidden,
      filter,
      focusKey: item.key,
      offset: rowTop(item.key),
      recent: rankedRecent,
    });
  };

  /** Remember this list so the opened page can offer Next and Results. */
  const recordTrail = (item: Item): void => {
    const query = input.value.trim();
    if (!query) return;
    const entries = items
      .filter((it) => it.path && it.title)
      .map((it) => ({ key: it.key, path: it.path!, line: it.line, title: it.title!, ...(it.taskId ? { id: it.taskId, taskVersion: it.taskVersion } : {}) }));
    startTrail(query, includeHidden, entries, item.key, { filter, recent: rankedRecent });
  };

  const setRowStatus = (item: Item, status: RowStatus, meta: (Node | string)[]): void => {
    item.label = rowText({ title: item.title ?? item.path ?? "", meta, status });
    renderResults();
  };

  /**
   * A path that changed after the search resolves in its own row before anything opens:
   * moved (one file of the same name), deleted with kept versions, or gone. The list stays.
   */
  const inspectRow = async (item: Item, openWhenPresent: boolean): Promise<void> => {
    const path = item.path;
    if (!path) return;
    setRowStatus(item, "checking", ["Checking where it went…"]);
    const outcome = await resolveResultPath(path);
    if (!open || !items.includes(item)) return;
    item.checked = true;
    if (outcome.state === "present") {
      if (item.taskId && !taskStillOpen(item)) return;
      item.label = rowText({ title: item.title ?? path, meta: [folderMeta(folderOf({ path, name: path }))], path });
      if (openWhenPresent) activateItem(item);
      else renderResults();
      return;
    }
    if (outcome.state === "elsewhere") {
      // Same name is not proof of a move: say what is known and let the person choose to open it.
      item.path = outcome.path;
      item.line = undefined;
      item.taskId = undefined;
      item.run = () => openResult(outcome.path);
      setRowStatus(item, "elsewhere", elsewhereMeta(outcome.path));
      return;
    }
    if (outcome.state === "deleted") {
      item.line = undefined;
      item.run = () => openResult(path);
      setRowStatus(item, "deleted", [outcome.line]);
      return;
    }
    const query = input.value.trim();
    item.path = undefined;
    item.keepOpen = true;
    item.run = () => {
      textResults = [];
      textResultsQuery = "";
      buildSearch();
      if (query.length >= 2) void searchCtrl.runNow(query);
    };
    setRowStatus(item, "missing", ["No longer in the vault · search again"]);
  };

  /**
   * A task hit opens at its line only while the latest open-task list still has it there. A task
   * that moved within its file follows (one match only); one that was done or edited says so.
   */
  const taskStillOpen = (item: Item): boolean => {
    if (!item.taskId || !item.path) return true;
    const [path, line, title] = JSON.parse(item.taskId) as [string, number, string];
    const where = relocateTask({ path, line, title, ...item.taskVersion }, store.get().tasks?.tasks ?? null);
    if (where.state === "same" || where.state === "unknown") return true;
    if (where.state === "line") {
      item.line = where.line;
      return true;
    }
    item.taskId = undefined;
    item.line = undefined;
    item.checked = true;
    item.run = () => openResult(path);
    setRowStatus(item, "changed", ["No longer an open task at line ", String(line), " · open the page"]);
    return false;
  };

  const openChecked = async (item: Item): Promise<void> => {
    if (checkPath(item.path!, allFiles()).state === "present") {
      if (!taskStillOpen(item)) return;
      item.checked = true;
      activateItem(item);
      return;
    }
    await inspectRow(item, true);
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
      textRaw = rows;
      textResults = rs ? [] : toTextItems(query, rows);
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

  const actionsFor = (query: string): Item[] =>
    roomsCapture()
      ? [
          ...(hasVault
            ? [{
                key: "action:ask",
                group: "Actions",
                label: `Ask Vault about "${query}"`,
                icon: icon("comment", 16),
                restoreFocus: false,
                run: () => sendVaultFromBar("ask", query, "search"),
              }]
            : []),
          {
            key: "action:note",
            group: "Actions",
            label: `New note with "${query}"`,
            sub: "Choose the file before saving",
            icon: icon("pen", 16),
            run: () => openNewSheet({ mode: "note", text: query }),
          },
          {
            key: "action:tasks",
            group: "Actions",
            label: `Add "${query}" as a task`,
            sub: "Choose the page before saving",
            icon: icon("tasks", 16),
            run: () => openNewSheet({ mode: "tasks", text: query }),
          },
        ]
      : hasVault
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

  const roomsFileItem = (f: TreeNode, title: string, folder: string, query: string, dup: string, recent = false): Item => ({
    key: `${recent ? "recent" : "file"}:${f.path}`,
    group: recent ? "Recent" : "Notes",
    path: f.path,
    title,
    label: rowText({ title: query ? withMatch(title, query) : title, dup, meta: [folderMeta(folder)], path: f.path }),
    icon: fileIcon(f.kind),
    run: () => openResult(f.path),
  });

  const roomsBodyItem = (x: SearchResult, query: string, title: string, folder: string, dup: string): Item => {
    const total = x.total_hits ?? x.hits?.length ?? 1;
    const excerpt = plainExcerpt(cleanLine(x.excerpt ?? "", true));
    return {
      key: `text:${x.path}`,
      group: "In text",
      path: x.path,
      line: x.line,
      title,
      label: rowText({
        title,
        dup,
        meta: [
          folderMeta(folder),
          excerpt ? h("span", { class: "rs-excerpt" }, withMatch(excerpt, query)) : null,
          total > 1 ? h("span", { class: "rs-count" }, `${total} matches`) : null,
        ],
        path: x.path,
      }),
      icon: fileIcon(x.kind),
      run: () => openResult(x.path, x.line),
    };
  };

  const roomsTaskItem = (t: TaskView, query: string): Item => {
    const f = { path: t.path, name: t.path.split("/").pop() ?? t.path };
    const id = taskId(t);
    return {
      key: `task:${id}`,
      group: "Open tasks",
      path: t.path,
      line: t.line,
      title: t.title,
      taskId: id,
      taskVersion: { source_hash: t.source_hash, duplicate_title: t.duplicate_title },
      label: rowText({ title: withMatch(t.title, query), meta: taskMeta(t, titleOf(f), folderOf(f)), path: t.path }),
      icon: icon("roomsTasks", 21),
      // Opening a task only shows its line: no checkbox changes, no message to an agent.
      run: () => openResult(t.path, t.line),
    };
  };

  /** Rooms search list: exact command, best match, notes, files, text, tasks, team, commands, do. */
  const buildRooms = (preserveSelection: boolean): void => {
    const prevKey = preserveSelection && userMoved && active >= 0 ? items[active]?.key : undefined;
    const prevActive = active;
    const query = input.value.trim();
    const s = store.get();
    const show = (kind: RoomsFilter): boolean => filter === "all" || filter === kind;
    if (frozenRecent && query !== frozenQuery) frozenRecent = null;
    const recent = frozenRecent && query ? [...frozenRecent] : recentPages();
    rankedRecent = recent;
    const files = allFiles().filter((f) => f.kind !== "other" && f.name !== "peers.app.json");
    lead = [];
    tail = null;
    if (!query) {
      const byPath = new Map(allFiles().map((f) => [f.path, f]));
      const rows = recent.map((path) => {
        const f: TreeNode = byPath.get(path) ?? { path, name: path.split("/").pop() ?? path, type: "file" };
        return { f, present: byPath.has(path), title: titleOf(f), folder: folderOf(f) };
      });
      const dups = disambiguators(rows);
      const recentItems = rows.flatMap((r, i): Item[] => {
        if (!show(isNoteKind(r.f.kind) ? "notes" : "files")) return [];
        const item = roomsFileItem(r.f, r.title, r.folder, "", dups[i]!, true);
        if (!r.present) {
          // Kept in the list so it can be resolved: moved, deleted with versions, or gone.
          item.icon = icon("history", 18);
          item.label = rowText({ title: r.title, dup: dups[i], meta: ["Moved or deleted · ", folderMeta(r.folder)], status: "missing" });
        }
        return [item];
      });
      const { active: activeBots, quiet } = groupAgents(s.bots, {});
      const team = show("team") ? [...activeBots, ...quiet].map((b) => ({ ...agentItem(b), group: "Team" })) : [];
      const cmds = filter === "all" ? commands().filter((c) => !c.key.startsWith("cmd:duo:")).slice(0, 4) : [];
      if (!recentItems.length && show("notes")) lead = [h("div", { class: "group" }, "Recent"), noRecents()];
      if (filter === "tasks") lead = [h("p", { class: "rs-hint" }, "Type to search open tasks.")];
      items = [...recentItems, ...team, ...cmds];
      active = items.length ? Math.min(Math.max(0, active), items.length - 1) : -1;
      settleWanted();
      renderResults();
      return;
    }
    const ranked = rankFiles(files, query, { recent, limit: 12 });
    const body = bodyOnly(textRaw, ranked.map((r) => r.file.path)).slice(0, 8);
    const bodyNames = body.map((x) => {
      const f = { path: x.path, name: x.path.split("/").pop() ?? x.path, kind: x.kind };
      return { title: titleOf(f), folder: folderOf(f) };
    });
    const dups = disambiguators([...ranked.map((r) => ({ title: r.title, folder: r.folder })), ...bodyNames]);
    let best: Item | null = null;
    const notes: Item[] = [];
    const others: Item[] = [];
    const weak: Item[] = [];
    ranked.forEach((r, i) => {
      const kind = isNoteKind(r.file.kind) ? "notes" : "files";
      if (!show(kind)) return;
      const item = roomsFileItem(r.file, r.title, r.folder, query, dups[i]!);
      if (i === 0 && r.tier <= BEST_MATCH_TIER) best = { ...item, group: "Best match", best: true };
      else if (r.tier >= WEAK_TIER) weak.push({ ...item, group: "In folder names" });
      else if (kind === "notes") notes.push(item);
      else others.push({ ...item, group: "Files" });
    });
    const inText = show("notes") || show("files")
      ? body.map((x, j) => roomsBodyItem(x, query, bodyNames[j]!.title, bodyNames[j]!.folder, dups[ranked.length + j]!))
      : [];
    const all = commands();
    const exact = filter === "all" ? exactCommand(all, query) : undefined;
    const cmds = filter === "all" ? all.filter((c) => c !== exact && score(c.label, query) > 0).slice(0, 6) : [];
    const team = show("team")
      ? [
          ...s.bots.filter((b) => score(b.name, query) > 0).slice(0, 5).map((b) => ({ ...agentItem(b), group: "Team" })),
          ...s.bots
            .filter((b) => score(`${b.name} settings`, query) > 0 && /set|mem|trig|conf/i.test(query))
            .slice(0, 3)
            .map((b) => ({
              key: `bot-settings:${b.id}`,
              group: "Team",
              label: `${b.name} settings`,
              sub: "instructions, memory, triggers",
              icon: icon("sliders", 16),
              run: () => go({ view: "bot", id: b.id }),
            })),
        ]
      : [];
    const taskList = s.tasks;
    const tasks = show("tasks") && taskList
      ? rankTasks(taskList.tasks, query, filter === "tasks" ? 40 : 5).map((t) => roomsTaskItem(t, query))
      : [];
    const scope = show("tasks") ? taskScope(taskList, s.tasksError) : "";
    const tasksPending = show("tasks") && !taskList && !s.tasksError;
    const pending = filter !== "tasks" && filter !== "team" && query.length >= 2 && textResultsQuery !== query;
    const found = Boolean(best) || notes.length + others.length + inText.length + tasks.length > 0
      || (filter === "team" && team.length > 0);
    if (!found && !pending && !tasksPending && !textResults.length) {
      lead = [query.length >= 2 || filter === "tasks" || filter === "team"
        ? noResults(query, filter, scope)
        : h("p", { class: "rs-hint" }, "Type one more letter to search inside pages.")];
    }
    if (pending) tail = searchingLine();
    else if (scope && (found || tasks.length)) tail = scopeLine(scope);
    items = [
      ...(exact ? [{ ...exact, group: "Command", best: true }] : []),
      ...(best ? [best] : []),
      ...notes,
      ...others,
      ...inText,
      ...weak,
      ...tasks,
      ...textResults,
      ...team,
      ...cmds,
      ...actionsFor(query),
    ];
    const resolved = resolveSearchActiveIndex(items, { ordinary: true, preserveSelection, userMoved, prevKey, prevActive });
    active = resolved.active;
    userMoved = resolved.userMoved;
    settleWanted();
    renderResults();
  };

  /** Returning from an opened result: put focus back on it once it is listed again. */
  const settleWanted = (): void => {
    if (!wantKey) return;
    const path = wantKey.slice(wantKey.indexOf(":") + 1);
    const i = items.findIndex((it) => it.key === wantKey || (it.path !== undefined && it.path === path));
    if (i < 0) return;
    wantKey = null;
    active = i;
    userMoved = true;
    settleOffset = wantOffset;
    wantOffset = null;
    const it = items[i]!;
    if (it.path && checkPath(it.path, allFiles()).state !== "present") void inspectRow(it, false);
  };

  const buildSearch = (preserveSelection = false): void => {
    if (rs) {
      buildRooms(preserveSelection);
      return;
    }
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
    const actions = actionsFor(query);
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

  /** Where a row sits in the visible list, to keep it still across a re-render (rooms only). */
  const rowTop = (key: string | undefined): number | null => {
    if (!key) return null;
    const row = [...results.querySelectorAll<HTMLElement>(".item")].find((r) => r.dataset.key === key);
    return row ? row.getBoundingClientRect().top - results.getBoundingClientRect().top : null;
  };

  const renderResults = (): void => {
    // A row never moves under a press: the list changes once the finger or button is up.
    if (rs && pressing) {
      deferredRender = true;
      return;
    }
    deferredRender = false;
    let anchorKey: string | undefined;
    if (rs) {
      const top = results.getBoundingClientRect().top;
      const shown = [...results.querySelectorAll<HTMLElement>(".item")];
      const focused = userMoved && active >= 0 ? items[active]?.key : undefined;
      anchorKey = focused && shown.some((r) => r.dataset.key === focused)
        ? focused
        : results.scrollTop > 0 ? shown.find((r) => r.getBoundingClientRect().bottom > top + 1)?.dataset.key : undefined;
    }
    const anchorBefore = rowTop(anchorKey);
    let lastGroup = "";
    const nodes: Node[] = [...(rs ? lead : [])];
    items.forEach((it, i) => {
      if (it.group !== lastGroup) {
        nodes.push(it.group === SEARCH_NO_ANSWER
          ? searchAlert
          : h("div", { class: "group" }, rs ? ROOMS_GROUP_LABEL[it.group] ?? it.group : it.group));
        lastGroup = it.group;
      }
      nodes.push(h("button", {
        id: `command-bar-option-${encodeURIComponent(it.key)}`,
        class: ["item", i === active && "active", rs && "rs-row", it.best && "rs-best"], role: "option", tabindex: -1,
        dataset: { key: it.key },
        "aria-selected": i === active ? "true" : "false",
        onmousedown: (e: MouseEvent) => e.preventDefault(),
        onclick: () => activateItem(it),
        onmousemove: (e: MouseEvent) => {
          if (it.group === "Actions" || pressing) return;
          // WebKit emits a zero-distance move when results change under a
          // stationary cursor. Keep the keyboard selection until the mouse moves.
          if (rs && userMoved && e.movementX === 0 && e.movementY === 0) return;
          if (active !== i) {
            pendingEnter = false;
            userMoved = true;
            active = i;
            renderResults();
          }
        },
      }, it.icon ?? null, ...(rs && typeof it.label === "string"
        ? [h("span", null, rowText({ title: it.label, meta: it.sub ? [it.sub] : [] }))]
        : [h("span", null, it.label), it.sub ? h("span", { class: "sub" }, it.sub) : null])));
    });
    if (rs && tail) nodes.push(tail);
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
    if (anchorKey) {
      const shift = anchorShift(anchorBefore, rowTop(anchorKey));
      // A short list cannot scroll far enough by itself: room at the end lets the row stay put.
      const room = results.scrollHeight - results.clientHeight - results.scrollTop;
      if (shift > room) results.append(h("div", { class: "rs-spacer", "aria-hidden": "true", style: { height: `${Math.ceil(shift - room)}px` } }));
      results.scrollTop += shift;
    }
    if (settleOffset !== null) {
      // Back to the list: the row returns to where it was when it was opened, and stays there
      // while late body hits fill in (the list may be too short to scroll that far until then).
      const key = items[active]?.key;
      const now = rowTop(key);
      if (now !== null) {
        const shift = now - settleOffset;
        const room = results.scrollHeight - results.clientHeight - results.scrollTop;
        if (shift > room) results.append(h("div", { class: "rs-spacer", "aria-hidden": "true", style: { height: `${Math.ceil(shift - room)}px` } }));
        results.scrollTop += shift;
      }
      const q = input.value.trim();
      if (q.length < 2 || textResultsQuery === q || filter === "tasks" || filter === "team") settleOffset = null;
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
      filtersRow?.classList.toggle("hidden", !isSearch);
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
          h("p", { class: "cb-note" }, roomsCapture()
            ? "Enter opens New with this text. You choose the file before anything is saved."
            : "Enter sends this note to Vault to file. You stay where you are."),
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
    input.placeholder = modeHint(mode);
    input.setAttribute("aria-label", modeLabel(mode));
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
