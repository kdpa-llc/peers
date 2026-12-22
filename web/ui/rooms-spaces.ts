/**
 * Rooms Spaces Home section and searchable "All spaces" sheet/dialog (ADR 0005, ADR 0011).
 *
 * Built exclusively with h()/replace() — never parses vault content as HTML (CONTRACT_TESTS #3).
 * Exposes `openRoomsSpaces(...)` so Home, Files, and the command palette can share one entry.
 */
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import {
  collectOrdinaryDashboards,
  collectSpaces,
  filterDashboards,
  filterSpaces,
  formatSpacesSummary,
  selectHomeSpaces,
  type DashboardItem,
  type SpaceItem,
  type SpacesInventory,
  type SpacesStateFilter,
  type TodaySpace,
} from "../lib/rooms-spaces.ts";
import { ago } from "../lib/time.ts";
import { readKeyboardViewport } from "../lib/viewport.ts";
import { go, isOrdinaryMode, isPhoneTabMode, recentPages, selectBot, store } from "../state.ts";
import { pinControl } from "./rooms-pins.ts";
import { crew } from "./crew.ts";
import { deactivateSheet, finishAfterSheetExit, holdSheetBackground } from "./sheet-motion.ts";

export type RoomsSpacesFilter = SpacesStateFilter | "dashboards";

export type RoomsSpacesOptions = {
  /** Control that opened the sheet/dialog so Escape/close returns focus to it. */
  opener?: HTMLElement | null;
  /** Optional initial search query (for example from the command palette). */
  query?: string;
  /** Optional initial layout group name (top-level folder name, "Vault", or null for all). */
  group?: string | null;
  /** Optional initial state or section filter ("all" | "attention" | "stale" | "dashboards"). */
  filter?: RoomsSpacesFilter;
  /** Optional bot id, dashboard root, or entry path to highlight first in the list. */
  focusSpace?: string;
};

type ActiveSpacesDialog = {
  close: (opts?: { restoreFocus?: boolean; immediate?: boolean }) => void;
  apply: (opts: RoomsSpacesOptions) => void;
};

let active: ActiveSpacesDialog | null = null;
let watching = false;
let lastSessionKey: string | null = null;
let nextRowDomId = 0;

function sessionKey(): string | null {
  const s = store.get();
  if (!s.vault || s.needsPairing) return null;
  return `${s.vault.id}:${s.user?.id ?? "owner"}`;
}

function watchSession(): void {
  if (watching) return;
  watching = true;
  lastSessionKey = sessionKey();
  store.on(["vault", "user", "needsPairing"], () => {
    const key = sessionKey();
    if (key !== lastSessionKey) {
      lastSessionKey = key;
      active?.close({ restoreFocus: false, immediate: true });
    }
  });
}

/** Build the live Spaces inventory from the current store and optional Today snapshot. */
export function currentSpacesInventory(today = store.get().today): SpacesInventory {
  const s = store.get();
  const bots = s.bots.length ? s.bots : (Array.isArray(today?.bots) ? today.bots : []);
  const todaySpaces = Array.isArray(today?.spaces) ? (today.spaces as TodaySpace[]) : null;
  return collectSpaces({
    bots,
    todaySpaces,
    fronts: s.fronts,
    layout: s.layout,
    recent: recentPages(),
  });
}

/** Build the live list of ordinary non-space dashboards from `store.apps` and `store.fronts`. */
export function currentOrdinaryDashboards(today = store.get().today): DashboardItem[] {
  const s = store.get();
  const bots = s.bots.length ? s.bots : (Array.isArray(today?.bots) ? today.bots : []);
  const todaySpaces = Array.isArray(today?.spaces) ? (today.spaces as TodaySpace[]) : null;
  return collectOrdinaryDashboards({
    apps: s.apps,
    bots,
    todaySpaces,
    fronts: s.fronts,
    layout: s.layout,
    owners: s.owners,
    tree: s.tree,
    spaceApps: s.spaceApps,
    recent: recentPages(),
  });
}

/** Open a Space using its exact generated/configured entry path and select its owning agent. */
function openSpaceItem(item: SpaceItem): void {
  selectBot(item.botId);
  go({ view: "page", path: item.entry });
}

/** Open a standalone non-space dashboard via ordinary page navigation (no agent side effects). */
function openDashboardItem(item: DashboardItem): void {
  go({ view: "page", path: item.entry });
}

function statusLineFor(item: SpaceItem): string {
  if (item.status) return item.status;
  if (item.working && item.bot.activity) return item.bot.activity;
  if (item.builtAt) {
    const when = ago(item.builtAt);
    if (when) return `Updated ${when}`;
  }
  return "";
}

/** Highlight the first case-insensitive match of query (or its first matching term) using DOM nodes only. */
function highlightMatch(text: string, query: string): Node | string {
  const trimmed = query.trim();
  if (!trimmed) return text;
  const lower = text.toLowerCase();
  const terms = [trimmed, ...trimmed.split(/\s+/).filter((t) => t.length >= 2)];
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0) {
      return h("span", null,
        text.slice(0, idx),
        h("mark", { class: "rsp-match" }, text.slice(idx, idx + term.length)),
        text.slice(idx + term.length));
    }
  }
  return text;
}

function stateBadge(item: SpaceItem): HTMLElement | null {
  if (!item.stateLabel) return null;
  return h("span", { class: ["rsp-badge", `is-${item.health}`] }, item.stateLabel);
}

// ------------------------------------------------------------------ Home Spaces section

/**
 * Rooms Home Spaces section: up to 3-4 meaningful shortcuts, real totals,
 * layout-derived group quick-jumps, agent avatars/states, and disambiguating locations.
 * Returns null when the vault has no active Spaces (zero blank placeholders).
 */
export function renderRoomsSpacesHome(
  today: any,
  opts: { maxShortcuts?: number } = {},
): HTMLElement | null {
  const inventory = currentSpacesInventory(today);
  if (!inventory.active.length) return null;

  const total = inventory.totals.total;
  const excluded = store.get().homePins;
  const shortcuts = selectHomeSpaces(excluded?.length
    ? { ...inventory, active: inventory.active.filter(item => !excluded.includes(item.entry)) }
    : inventory, opts.maxShortcuts ?? 4);
  const summary = formatSpacesSummary(inventory.totals);
  const showAllBtn = total > shortcuts.length || total > 1 || inventory.archived.length > 0;
  const allLabel = total > shortcuts.length ? `All ${total}` : "All spaces";
  const allAria = total > shortcuts.length ? `All ${total} spaces` : "All spaces";

  const head = h("div", { class: "room-group-head room-spaces-head" },
    h("div", { class: "room-spaces-heading" },
      h("h2", null, "Spaces"),
      summary ? h("p", { class: "room-spaces-summary" }, summary) : null),
    showAllBtn ? h("button", {
      type: "button",
      class: "room-link room-spaces-all",
      "aria-haspopup": "dialog",
      "aria-label": allAria,
      dataset: { focus: "home:spaces:all" },
      onclick: (e: MouseEvent) => openRoomsSpaces({ opener: e.currentTarget as HTMLElement }),
    }, allLabel, icon("chevronRight", 16)) : null);

  const groupBar = inventory.groups.length > 1
    ? h("div", { class: "room-spaces-groups", role: "group", "aria-label": "Space groups" },
        inventory.groups.map((g) => h("button", {
          type: "button",
          class: ["room-spaces-chip", g.problemCount > 0 && "has-problem"],
          "aria-haspopup": "dialog",
          "aria-label": g.problemCount > 0
            ? `${g.name}, ${g.count} spaces, ${g.problemCount} needing attention`
            : `${g.name}, ${g.count} ${g.count === 1 ? "space" : "spaces"}`,
          dataset: { focus: `home:spaces:group:${g.name}`, spaceGroup: g.name },
          onclick: (e: MouseEvent) => openRoomsSpaces({ group: g.name, opener: e.currentTarget as HTMLElement }),
        },
          g.problemCount > 0 ? h("span", { class: "room-spaces-dot", "aria-hidden": "true" }) : null,
          h("span", { class: "room-spaces-chip-name" }, g.name),
          h("span", { class: "room-spaces-chip-count" }, String(g.count)))))
    : null;

  const list = !shortcuts.length && !groupBar ? null : h("div", { class: "room-list room-spaces-list" },
    shortcuts.map((item) => {
      const detail = statusLineFor(item);
      return h("button", {
        type: "button",
        class: "room-row room-space-row",
        title: item.entry,
        dataset: {
          focus: `home:space:${item.botId}`,
          spaceBot: item.botId,
          spaceEntry: item.entry,
        },
        onclick: () => openSpaceItem(item),
      },
        crew(item.bot, 40),
        h("span", { class: "room-description room-space-body" },
          h("span", { class: "room-space-title-line" },
            h("strong", { class: "room-space-title" }, item.title),
            item.disambiguator ? h("span", { class: "room-space-disamb" }, item.disambiguator) : null),
          h("span", { class: "room-space-meta" },
            detail ? h("span", { class: "room-space-status" }, detail)
              : h("span", { class: "room-space-where" }, item.locationLabel))),
        h("span", { class: "room-space-end" },
          stateBadge(item),
          icon("chevronRight", 17)));
    }),
    groupBar);

  return h("section", { class: "room-group room-spaces", "aria-label": "Spaces" }, head, list);
}

// ------------------------------------------------------------------ All spaces sheet / dialog

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
}

/** Usable bounds for Duo folded segments and cover rail (never crosses a fold or covers the 84pt rail). */
function overlayRegion(): { left: number; top: number; width: number; height: number } | null {
  const d = store.get().duo;
  if (d.mode === "none") return null;
  const W = window.innerWidth;
  const H = window.innerHeight;
  if (d.mode === "folded-book") {
    const seg = d.segments?.[0];
    return { left: 0, top: 0, width: seg ? seg.width : Math.floor((W - d.hingePx) / 2), height: H };
  }
  if (d.mode === "folded-l") {
    const seg = d.segments?.[1];
    if (seg) return { left: 0, top: seg.top, width: W, height: seg.height };
    const half = Math.floor((H - d.hingePx) / 2);
    return { left: 0, top: H - half, width: W, height: half };
  }
  if (d.coverRail === "left") return { left: d.coverRailWidth, top: 0, width: W - d.coverRailWidth, height: H };
  if (d.coverRail === "right") return { left: 0, top: 0, width: W - d.coverRailWidth, height: H };
  return null;
}

/** Bottom sheet on phone / cover-rail single pane; centered dialog on desktop, tablet, and folded Duo. */
function useSheetForm(): boolean {
  const s = store.get();
  if (isOrdinaryMode(s)) return false;
  if (s.duo.mode === "folded-book" || s.duo.mode === "folded-l") return false;
  return isPhoneTabMode(s) || s.duo.coverRail !== "none" || s.duo.singlePane;
}

export function isRoomsSpacesOpen(): boolean {
  return active !== null;
}

export function closeRoomsSpaces(opts?: { restoreFocus?: boolean; immediate?: boolean }): void {
  active?.close(opts);
}

/**
 * Open the searchable, keyboard-friendly "All spaces" sheet/dialog.
 * Can be called from Home, Files, or the command palette.
 */
export function openRoomsSpaces(opts: RoomsSpacesOptions = {}): void {
  watchSession();
  if (store.get().needsPairing) return;
  if (active) {
    active.apply(opts);
    return;
  }
  mountSpacesDialog(opts);
}

function mountSpacesDialog(initial: RoomsSpacesOptions): void {
  const rawOpener = initial.opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const opener = rawOpener && rawOpener !== document.body && rawOpener !== document.documentElement ? rawOpener : null;
  const openerFocusKey = opener?.dataset.focus ?? null;
  const openerWasFilesShortcut = Boolean(opener?.classList.contains("room-files-spaces"));
  const sheetForm = useSheetForm();

  let query = (initial.query ?? "").trim();
  let stateFilter: RoomsSpacesFilter = initial.filter ?? "all";
  let selectedGroup: string | null = stateFilter === "dashboards" ? null : (initial.group ?? null);
  let activeKey: string | null = initial.focusSpace ?? null;
  let archivedExpanded = false;
  let closing = false;
  let destroyed = false;
  let restoreFocusOnClose = true;
  let stopMotion: (() => void) | undefined;

  const listId = `rsp-list-${++nextRowDomId}`;
  const titleId = `rsp-title-${nextRowDomId}`;
  const scrim = h("div", { class: ["rsp-scrim", !sheetForm && "is-dialog"], "aria-hidden": "true" }) as HTMLElement;
  const grab = h("div", { class: "rsp-handle", "aria-hidden": "true" }, h("div", { class: "rsp-grab" })) as HTMLElement;
  const titleEl = h("h2", { id: titleId, class: "rsp-title", tabindex: -1 }, "Spaces") as HTMLElement;
  const countEl = h("span", { class: "rsp-count", role: "status", "aria-live": "polite" }) as HTMLElement;
  const closeBtn = h("button", {
    type: "button",
    class: "rsp-icon-btn rsp-close",
    "aria-label": "Close spaces",
    title: "Close",
    onclick: () => close(),
  }, icon("x", 18)) as HTMLButtonElement;
  const head = h("div", { class: "rsp-head" },
    h("div", { class: "rsp-head-copy" }, titleEl, countEl),
    closeBtn);

  const searchInput = h("input", {
    type: "text",
    inputmode: "search",
    class: "rsp-search-input",
    role: "combobox",
    "aria-label": "Search spaces and dashboards",
    "aria-autocomplete": "list",
    "aria-controls": listId,
    "aria-expanded": "true",
    autocomplete: "off",
    spellcheck: "false",
    placeholder: "Search spaces",
  }) as HTMLInputElement;
  searchInput.value = query;

  const clearBtn = h("button", {
    type: "button",
    class: "rsp-icon-btn rsp-clear",
    "aria-label": "Clear search",
    title: "Clear search",
    hidden: !query,
    onclick: () => {
      query = "";
      searchInput.value = "";
      clearBtn.hidden = true;
      activeKey = null;
      render({ resetScroll: true, focusSearch: true });
    },
  }, icon("x", 16)) as HTMLButtonElement;

  const searchBar = h("div", { class: "rsp-search" },
    icon("search", 18, "rsp-search-ico"),
    searchInput,
    clearBtn);

  const filtersBar = h("div", { class: "rsp-filters", role: "group", "aria-label": "Filter spaces" }) as HTMLElement;
  const body = h("div", { id: listId, class: "rsp-body", role: "region", "aria-label": "Spaces list" }) as HTMLElement;

  const sheet = h("div", {
    class: ["rsp-sheet", sheetForm ? "is-sheet" : "is-dialog"],
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": titleId,
    tabindex: -1,
  }, grab, head, searchBar, filtersBar, body) as HTMLElement;

  type RenderedRow =
    | { kind: "space"; key: string; el: HTMLButtonElement; item: SpaceItem }
    | { kind: "dashboard"; key: string; el: HTMLButtonElement; item: DashboardItem };

  let renderedRows: RenderedRow[] = [];

  const navigableRows = (): RenderedRow[] =>
    renderedRows.filter((r) => !r.el.closest("details:not([open])"));

  const syncActiveHighlight = (scrollIntoView = false): void => {
    const rows = navigableRows();
    let activeRow = rows.find((r) => r.key === activeKey) ?? null;
    if (!activeRow && rows.length) {
      activeRow = rows[0]!;
      activeKey = activeRow.key;
    }
    for (const row of renderedRows) {
      const isCurrent = row === activeRow;
      row.el.classList.toggle("is-active", isCurrent);
      row.el.setAttribute("aria-current", isCurrent ? "true" : "false");
    }
    if (activeRow) {
      searchInput.setAttribute("aria-activedescendant", activeRow.el.id);
      if (scrollIntoView) activeRow.el.scrollIntoView({ block: "nearest" });
    } else {
      searchInput.removeAttribute("aria-activedescendant");
    }
  };

  const openAndCloseSpace = (item: SpaceItem): void => {
    close({ restoreFocus: false, immediate: true });
    openSpaceItem(item);
  };

  const openAndCloseDashboard = (item: DashboardItem): void => {
    close({ restoreFocus: false, immediate: true });
    openDashboardItem(item);
  };

  const openRow = (row: RenderedRow): void => {
    if (row.kind === "space") openAndCloseSpace(row.item);
    else openAndCloseDashboard(row.item);
  };

  const withPin = (button: HTMLButtonElement, item: SpaceItem | DashboardItem): HTMLElement => {
    const pin = pinControl(item.entry, item.title);
    return pin ? h("div", { class: "room-pinnable" }, button, pin) : button;
  };

  const buildSpaceRow = (item: SpaceItem, showFullLocation: boolean, domIdx: number): HTMLElement => {
    const key = `space:${item.botId}`;
    const detail = statusLineFor(item);
    const location = showFullLocation
      ? item.locationLabel
      : (item.subPath ? item.subPath.split("/").join(" / ") : "");
    const btn = h("button", {
      id: `${listId}-row-${domIdx}`,
      type: "button",
      class: ["rsp-row", item.archived && "is-archived"],
      title: item.entry,
      dataset: { rowKey: key, spaceKind: "space", spaceBot: item.botId, spaceEntry: item.entry },
      onmouseenter: () => {
        if (activeKey !== key) {
          activeKey = key;
          syncActiveHighlight(false);
        }
      },
      onfocus: () => {
        if (activeKey !== key) {
          activeKey = key;
          syncActiveHighlight(false);
        }
      },
      onclick: () => openAndCloseSpace(item),
    },
      crew(item.bot, 38),
      h("span", { class: "rsp-row-body" },
        h("span", { class: "rsp-row-top" },
          h("strong", { class: "rsp-row-title" }, highlightMatch(item.title, query)),
          item.disambiguator
            ? h("span", { class: "rsp-row-disamb" }, highlightMatch(item.disambiguator, query))
            : null),
        location || detail
          ? h("span", { class: "rsp-row-meta" },
              location ? h("span", { class: "rsp-row-where" }, highlightMatch(location, query)) : null,
              detail ? h("span", { class: "rsp-row-status" }, highlightMatch(detail, query)) : null)
          : null),
      h("span", { class: "rsp-row-end" },
        stateBadge(item),
        icon("chevronRight", 16))) as HTMLButtonElement;
    renderedRows.push({ kind: "space", key, el: btn, item });
    return withPin(btn, item);
  };

  const buildDashboardRow = (item: DashboardItem, domIdx: number): HTMLElement => {
    const key = `dash:${item.root}`;
    const customEntry = item.entryRel && item.entryRel.toLowerCase() !== "index.html" ? item.entryRel : "";
    const btn = h("button", {
      id: `${listId}-row-${domIdx}`,
      type: "button",
      class: "rsp-row is-dashboard",
      title: item.entry,
      dataset: { rowKey: key, spaceKind: "dashboard", dashboardRoot: item.root, dashboardEntry: item.entry },
      onmouseenter: () => {
        if (activeKey !== key) {
          activeKey = key;
          syncActiveHighlight(false);
        }
      },
      onfocus: () => {
        if (activeKey !== key) {
          activeKey = key;
          syncActiveHighlight(false);
        }
      },
      onclick: () => openAndCloseDashboard(item),
    },
      h("span", { class: "rsp-dash-icon", "aria-hidden": "true" }, icon("app", 18)),
      h("span", { class: "rsp-row-body" },
        h("span", { class: "rsp-row-top" },
          h("strong", { class: "rsp-row-title" }, highlightMatch(item.title, query)),
          item.disambiguator
            ? h("span", { class: "rsp-row-disamb" }, highlightMatch(item.disambiguator, query))
            : null),
        h("span", { class: "rsp-row-meta" },
          h("span", { class: "rsp-row-where" }, highlightMatch(item.locationLabel, query)),
          customEntry ? h("span", { class: "rsp-row-status" }, highlightMatch(customEntry, query)) : null)),
      h("span", { class: "rsp-row-end" },
        icon("chevronRight", 16))) as HTMLButtonElement;
    renderedRows.push({ kind: "dashboard", key, el: btn, item });
    return withPin(btn, item);
  };

  type RenderOptions = {
    resetScroll?: boolean;
    focusChip?: string | null;
    focusSearch?: boolean;
  };

  const render = (opts: RenderOptions = {}): void => {
    if (destroyed) return;
    const prevScroll = body.scrollTop;
    const curFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusWasInSheet = Boolean(curFocus && sheet.contains(curFocus));
    const prevChipKey = curFocus?.closest<HTMLElement>(".rsp-chip")?.dataset.chipKey ?? null;
    const prevPin = curFocus?.closest<HTMLElement>(".room-pin")?.dataset.pinPath;
    const prevRowKey = curFocus?.closest<HTMLElement>(".rsp-row")?.dataset.rowKey ?? null;
    const prevWasArchivedSummary = Boolean(curFocus?.closest(".rsp-archived-summary"));
    const prevWasReset = Boolean(curFocus?.closest(".rsp-reset-btn"));
    const prevWasClear = curFocus === clearBtn;

    const inventory = currentSpacesInventory();
    const dashboards = currentOrdinaryDashboards();

    // Clear stale filters if the underlying vault no longer has that group/state/section.
    if (selectedGroup && !inventory.groups.some((g) => g.name === selectedGroup)) {
      selectedGroup = null;
    }
    const attentionCount = inventory.active.filter((i) => !i.ok || i.problems > 0 || i.agentNeeds).length;
    const staleCount = inventory.active.filter((i) => i.stale > 0).length;
    if (stateFilter === "attention" && attentionCount === 0) stateFilter = "all";
    if (stateFilter === "stale" && staleCount === 0) stateFilter = "all";
    if (stateFilter === "dashboards" && dashboards.length === 0) stateFilter = "all";
    if (stateFilter === "dashboards") selectedGroup = null;

    const dashboardsOnly = stateFilter === "dashboards";
    const spaceFilter: SpacesStateFilter = stateFilter === "attention" || stateFilter === "stale" ? stateFilter : "all";
    const filtered = filterSpaces(inventory, {
      query,
      group: selectedGroup,
      filter: spaceFilter,
    });
    const showDashboards = dashboards.length > 0 && (dashboardsOnly || (!selectedGroup && spaceFilter === "all"));
    const matchedDashboards = showDashboards ? filterDashboards(dashboards, query) : [];

    searchInput.placeholder = dashboardsOnly
      ? "Search dashboards"
      : dashboards.length > 0
        ? "Search spaces and dashboards"
        : "Search spaces";

    const total = inventory.totals.total;
    const pluralDash = (n: number): string => (n === 1 ? "1 dashboard" : `${n} dashboards`);
    if (dashboardsOnly) {
      countEl.textContent = filtered.isSearching
        ? `${matchedDashboards.length} of ${pluralDash(dashboards.length)}`
        : pluralDash(dashboards.length);
    } else if (total === 0 && inventory.archived.length === 0) {
      if (dashboards.length > 0) {
        countEl.textContent = filtered.isSearching
          ? `${matchedDashboards.length} of ${pluralDash(dashboards.length)}`
          : `0 spaces · ${pluralDash(dashboards.length)}`;
      } else {
        countEl.textContent = "0 spaces";
      }
    } else if (filtered.hasFilters) {
      const archivedHits = filtered.isSearching ? filtered.archived.length : 0;
      const spaceHits = filtered.active.length + archivedHits;
      const dashHits = matchedDashboards.length;
      if (dashHits === 0) {
        countEl.textContent = `${spaceHits} of ${total}`;
      } else if (spaceHits === 0) {
        countEl.textContent = pluralDash(dashHits);
      } else {
        countEl.textContent = `${spaceHits} of ${total} · ${pluralDash(dashHits)}`;
      }
    } else {
      countEl.textContent = total === 1 ? "1 space" : `${total} spaces`;
    }

    // Build filter chips (only what exists — zero blank placeholders).
    const chips: HTMLElement[] = [];
    const showGroupChips = inventory.groups.length > 1;
    const showStateChips = attentionCount > 0 || staleCount > 0;
    const showDashboardsChip = dashboards.length > 0;
    if (showGroupChips || showStateChips || showDashboardsChip) {
      if (showGroupChips || showDashboardsChip) {
        chips.push(h("button", {
          type: "button",
          class: "rsp-chip",
          "aria-pressed": !dashboardsOnly && selectedGroup === null && spaceFilter === "all" ? "true" : "false",
          dataset: { filterChip: "all", chipKey: "all" },
          onclick: () => {
            selectedGroup = null;
            stateFilter = "all";
            activeKey = null;
            render({ resetScroll: true, focusChip: "all" });
          },
        }, "All", total > 0 ? h("span", { class: "rsp-chip-count" }, String(total)) : null));
      }

      if (showGroupChips) {
        for (const g of inventory.groups) {
          const chipKey = `group:${g.name}`;
          chips.push(h("button", {
            type: "button",
            class: ["rsp-chip", g.problemCount > 0 && "has-problem"],
            "aria-pressed": !dashboardsOnly && selectedGroup === g.name ? "true" : "false",
            dataset: { filterGroup: g.name, chipKey },
            onclick: () => {
              selectedGroup = selectedGroup === g.name ? null : g.name;
              if (stateFilter === "dashboards") stateFilter = "all";
              activeKey = null;
              render({ resetScroll: true, focusChip: chipKey });
            },
          },
            g.problemCount > 0 ? h("span", { class: "rsp-chip-dot", "aria-hidden": "true" }) : null,
            h("span", { class: "rsp-chip-label" }, g.name),
            h("span", { class: "rsp-chip-count" }, String(g.count))));
        }
      }

      if (showDashboardsChip) {
        chips.push(h("button", {
          type: "button",
          class: "rsp-chip is-dashboards",
          "aria-pressed": dashboardsOnly ? "true" : "false",
          dataset: { filterKind: "dashboards", chipKey: "kind:dashboards" },
          onclick: () => {
            stateFilter = dashboardsOnly ? "all" : "dashboards";
            selectedGroup = null;
            activeKey = null;
            render({ resetScroll: true, focusChip: "kind:dashboards" });
          },
        },
          icon("app", 15),
          h("span", { class: "rsp-chip-label" }, "Dashboards"),
          h("span", { class: "rsp-chip-count" }, String(dashboards.length))));
      }

      if (attentionCount > 0) {
        chips.push(h("button", {
          type: "button",
          class: "rsp-chip is-state is-problem",
          "aria-pressed": stateFilter === "attention" ? "true" : "false",
          dataset: { filterState: "attention", chipKey: "state:attention" },
          onclick: () => {
            stateFilter = stateFilter === "attention" ? "all" : "attention";
            activeKey = null;
            render({ resetScroll: true, focusChip: "state:attention" });
          },
        }, "Needs attention", h("span", { class: "rsp-chip-count" }, String(attentionCount))));
      }
      if (staleCount > 0) {
        chips.push(h("button", {
          type: "button",
          class: "rsp-chip is-state is-stale",
          "aria-pressed": stateFilter === "stale" ? "true" : "false",
          dataset: { filterState: "stale", chipKey: "state:stale" },
          onclick: () => {
            stateFilter = stateFilter === "stale" ? "all" : "stale";
            activeKey = null;
            render({ resetScroll: true, focusChip: "state:stale" });
          },
        }, "To update", h("span", { class: "rsp-chip-count" }, String(staleCount))));
      }
    }

    filtersBar.hidden = chips.length === 0;
    replace(filtersBar, chips);

    // Build rows.
    renderedRows = [];
    let domIdx = 0;
    const sections: HTMLElement[] = [];

    const hasAnyFilters = filtered.hasFilters || dashboardsOnly;
    const clearAllFilters = (): void => {
      query = "";
      searchInput.value = "";
      clearBtn.hidden = true;
      selectedGroup = null;
      stateFilter = "all";
      activeKey = null;
      render({ resetScroll: true, focusSearch: true });
    };

    const appendDashboardsSection = (items: DashboardItem[]): void => {
      if (!items.length) return;
      sections.push(h("section", { class: "rsp-group is-dashboards", "aria-label": "Dashboards" },
        h("div", { class: "rsp-group-head rsp-dashboards-head" },
          h("div", { class: "rsp-group-title-wrap" },
            h("h3", null, "Dashboards"),
            h("span", { class: "rsp-group-sub" }, "Standalone apps")),
          h("span", { class: "rsp-group-count" }, String(items.length))),
        h("div", { class: "rsp-list" },
          items.map((item) => buildDashboardRow(item, domIdx++)))));
    };

    if (dashboardsOnly) {
      if (!matchedDashboards.length) {
        const reason = query ? `Nothing found for “${query}”` : "No dashboards match these filters";
        sections.push(h("div", { class: "rsp-empty", role: "status" },
          h("span", { class: "rsp-empty-ico", "aria-hidden": "true" }, icon("search", 22)),
          h("p", { class: "rsp-empty-title" }, reason),
          h("p", { class: "rsp-empty-sub" }, "Try a dashboard folder name or path."),
          h("button", { type: "button", class: "rsp-reset-btn", onclick: clearAllFilters }, "Clear filters")));
      } else {
        appendDashboardsSection(matchedDashboards);
      }
    } else if (total === 0 && inventory.archived.length === 0 && dashboards.length === 0) {
      sections.push(h("div", { class: "rsp-empty", role: "status" },
        h("span", { class: "rsp-empty-ico", "aria-hidden": "true" }, icon("layers", 22)),
        h("p", { class: "rsp-empty-title" }, "No spaces yet"),
        h("p", { class: "rsp-empty-sub" }, "Spaces appear here once an agent has a Space dashboard.")));
    } else if (
      filtered.active.length === 0
      && (!filtered.isSearching || filtered.archived.length === 0)
      && matchedDashboards.length === 0
    ) {
      const reason = query
        ? `Nothing found for “${query}”`
        : "No spaces match these filters";
      sections.push(h("div", { class: "rsp-empty", role: "status" },
        h("span", { class: "rsp-empty-ico", "aria-hidden": "true" }, icon("search", 22)),
        h("p", { class: "rsp-empty-title" }, reason),
        h("p", { class: "rsp-empty-sub" }, dashboards.length > 0
          ? "Try a space or dashboard name, folder path, or status word."
          : "Try a space name, folder path, or status word."),
        hasAnyFilters ? h("button", {
          type: "button",
          class: "rsp-reset-btn",
          onclick: clearAllFilters,
        }, "Clear filters") : null));
    } else {
      const showGroupHeadings = !filtered.isSearching && !selectedGroup && filtered.grouped.length > 1;
      for (const group of filtered.grouped) {
        const listEl = h("div", { class: "rsp-list" },
          group.items.map((item) => buildSpaceRow(item, !showGroupHeadings || !item.hasFolderGroup, domIdx++)));
        if (showGroupHeadings && group.name) {
          sections.push(h("section", { class: "rsp-group", "aria-label": group.name },
            h("div", { class: "rsp-group-head" },
              h("h3", null, group.name),
              h("span", { class: "rsp-group-count" }, String(group.items.length))),
            listEl));
        } else {
          sections.push(h("div", { class: "rsp-group is-flat" }, listEl));
        }
      }

      if (matchedDashboards.length > 0) {
        appendDashboardsSection(matchedDashboards);
      }

      if (filtered.archived.length > 0) {
        if (filtered.isSearching) {
          sections.push(h("section", { class: "rsp-group is-archived-group", "aria-label": "Archived spaces" },
            h("div", { class: "rsp-group-head" },
              h("h3", null, "Archived"),
              h("span", { class: "rsp-group-count" }, String(filtered.archived.length))),
            h("div", { class: "rsp-list" },
              filtered.archived.map((item) => buildSpaceRow(item, true, domIdx++)))));
        } else {
          const details = h("details", {
            class: "rsp-archived",
            open: archivedExpanded,
            ontoggle: (e: Event) => {
              archivedExpanded = (e.currentTarget as HTMLDetailsElement).open;
              syncActiveHighlight(false);
            },
          },
            h("summary", { class: "rsp-archived-summary" },
              h("span", null, `Archived spaces (${filtered.archived.length})`),
              icon("chevronDown", 16)),
            h("div", { class: "rsp-list" },
              filtered.archived.map((item) => buildSpaceRow(item, true, domIdx++))));
          sections.push(details);
        }
      }
    }

    replace(body, sections);
    if (opts.resetScroll) body.scrollTop = 0;
    else if (prevScroll > 0) body.scrollTop = prevScroll;

    // Resolve initial focusSpace by key, botId, dashboard root, or entry path if needed.
    if (activeKey && !renderedRows.some((r) => r.key === activeKey)) {
      const matched = renderedRows.find((r) =>
        (r.kind === "space" && (r.item.botId === activeKey || r.item.entry === activeKey))
        || (r.kind === "dashboard" && (r.item.root === activeKey || r.item.entry === activeKey)));
      activeKey = matched ? matched.key : null;
    }
    syncActiveHighlight(false);

    // Keep working focus inside the dialog when chips or result rows are replaced.
    if (opts.focusSearch) {
      searchInput.focus({ preventScroll: true });
    } else if (opts.focusChip) {
      const chip = filtersBar.querySelector<HTMLButtonElement>(`[data-chip-key="${CSS.escape(opts.focusChip)}"]`);
      (chip && !filtersBar.hidden ? chip : searchInput).focus({ preventScroll: true });
    } else if (
      focusWasInSheet
      && (!document.activeElement || !sheet.contains(document.activeElement) || (prevWasClear && clearBtn.hidden))
    ) {
      if (prevChipKey) {
        const chip = filtersBar.querySelector<HTMLButtonElement>(`[data-chip-key="${CSS.escape(prevChipKey)}"]`);
        (chip && !filtersBar.hidden ? chip : searchInput).focus({ preventScroll: true });
      } else if (prevPin) {
        const button = [...body.querySelectorAll<HTMLElement>(".room-pin")].find(el => el.dataset.pinPath === prevPin);
        (button ?? searchInput).focus({ preventScroll: true });
      } else if (prevRowKey) {
        const rows = navigableRows();
        const target = rows.find((r) => r.key === prevRowKey) ?? rows[0];
        if (target) {
          activeKey = target.key;
          syncActiveHighlight(false);
          target.el.focus({ preventScroll: true });
        } else {
          searchInput.focus({ preventScroll: true });
        }
      } else if (prevWasArchivedSummary) {
        (body.querySelector<HTMLElement>(".rsp-archived-summary") ?? searchInput).focus({ preventScroll: true });
      } else if (prevWasReset) {
        (body.querySelector<HTMLElement>(".rsp-reset-btn") ?? searchInput).focus({ preventScroll: true });
      } else {
        searchInput.focus({ preventScroll: true });
      }
    }
  };

  // ---------------------------------------------------------------- input & keyboard

  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    clearBtn.hidden = !query;
    activeKey = null;
    render({ resetScroll: true });
  });

  const moveActive = (delta: number, moveDomFocus: boolean): void => {
    const rows = navigableRows();
    if (!rows.length) return;
    const idx = rows.findIndex((r) => r.key === activeKey);
    const nextIdx = idx < 0
      ? (delta > 0 ? 0 : rows.length - 1)
      : (idx + delta + rows.length) % rows.length;
    const target = rows[nextIdx]!;
    activeKey = target.key;
    syncActiveHighlight(true);
    if (moveDomFocus) target.el.focus({ preventScroll: true });
  };

  const jumpActive = (edge: "start" | "end", moveDomFocus: boolean): void => {
    const rows = navigableRows();
    if (!rows.length) return;
    const target = edge === "start" ? rows[0]! : rows[rows.length - 1]!;
    activeKey = target.key;
    syncActiveHighlight(true);
    if (moveDomFocus) target.el.focus({ preventScroll: true });
  };

  const onKey = (e: KeyboardEvent): void => {
    if (destroyed || closing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === "Tab") {
      const list = focusables(sheet);
      if (!list.length) { e.preventDefault(); sheet.focus(); return; }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const cur = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (!cur || cur === first || !sheet.contains(cur))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!cur || cur === last || !sheet.contains(cur))) {
        e.preventDefault();
        first.focus();
      }
      return;
    }

    const cur = document.activeElement;
    const inSearch = cur === searchInput;
    const inChip = cur instanceof HTMLButtonElement && cur.classList.contains("rsp-chip");
    const inRow = cur instanceof HTMLButtonElement && cur.classList.contains("rsp-row");

    if (inChip && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      const chipEls = [...filtersBar.querySelectorAll<HTMLButtonElement>(".rsp-chip")];
      const idx = chipEls.indexOf(cur);
      if (idx >= 0 && chipEls.length > 1) {
        e.preventDefault();
        const next = chipEls[(idx + (e.key === "ArrowRight" ? 1 : -1) + chipEls.length) % chipEls.length]!;
        next.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === "ArrowDown" && (inSearch || inRow || inChip || cur === sheet)) {
      e.preventDefault();
      if (inChip || cur === sheet) {
        const rows = navigableRows();
        const target = rows.find((r) => r.key === activeKey) ?? rows[0];
        if (target) {
          activeKey = target.key;
          syncActiveHighlight(true);
          target.el.focus({ preventScroll: true });
        }
      } else {
        moveActive(1, inRow);
      }
      return;
    }
    if (e.key === "ArrowUp" && (inSearch || inRow || inChip)) {
      e.preventDefault();
      if (inChip) {
        searchInput.focus({ preventScroll: true });
      } else {
        moveActive(-1, inRow);
      }
      return;
    }
    if (e.key === "Home" && inRow) {
      e.preventDefault();
      jumpActive("start", true);
      return;
    }
    if (e.key === "End" && inRow) {
      e.preventDefault();
      jumpActive("end", true);
      return;
    }
    if (e.key === "Enter" && inSearch) {
      const rows = navigableRows();
      const target = rows.find((r) => r.key === activeKey) ?? rows[0];
      if (target) {
        e.preventDefault();
        openRow(target);
      }
      return;
    }
    if (e.key === "/" && !inSearch && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      searchInput.focus({ preventScroll: true });
      searchInput.select();
    }
  };

  scrim.addEventListener("click", () => close());

  // Drag handle down to close on bottom-sheet form.
  let drag: { id: number; y: number; dy: number } | null = null;
  grab.addEventListener("pointerdown", (e) => {
    if (!sheetForm || e.button > 0) return;
    drag = { id: e.pointerId, y: e.clientY, dy: 0 };
    try { grab.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    sheet.classList.add("is-dragging");
  });
  grab.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dy = Math.max(0, e.clientY - drag.y);
    sheet.style.transform = `translateY(${drag.dy}px)`;
  });
  const endDrag = (e: PointerEvent): void => {
    if (!drag || e.pointerId !== drag.id) return;
    const far = drag.dy > sheet.offsetHeight * 0.25;
    drag = null;
    sheet.classList.remove("is-dragging");
    sheet.style.transform = "";
    if (far) close();
  };
  grab.addEventListener("pointerup", endDrag);
  grab.addEventListener("pointercancel", endDrag);

  // ---------------------------------------------------------------- viewport & Duo bounds

  const syncViewport = (): void => {
    if (destroyed) return;
    const region = overlayRegion();
    const { room, kb, kbOpen } = readKeyboardViewport();
    if (sheetForm) {
      sheet.style.setProperty("--rsp-bottom", `${kb}px`);
      sheet.style.setProperty("--rsp-max-h", `${Math.max(240, Math.floor(room - 12))}px`);
      sheet.classList.toggle("kb-open", kbOpen);
      if (region) {
        sheet.style.setProperty("--rsp-left", `${region.left}px`);
        sheet.style.setProperty("--rsp-w", `${region.width}px`);
        scrim.style.setProperty("--rsp-left", `${region.left}px`);
        scrim.style.setProperty("--rsp-top", `${region.top}px`);
        scrim.style.setProperty("--rsp-w", `${region.width}px`);
        scrim.style.setProperty("--rsp-h", `${region.height}px`);
        sheet.classList.add("in-region");
        scrim.classList.add("in-region");
      } else {
        sheet.classList.remove("in-region");
        scrim.classList.remove("in-region");
      }
    } else if (region) {
      const availH = Math.min(region.height, room - region.top > 0 ? room - region.top : region.height);
      sheet.style.setProperty("--rsp-left", `${region.left}px`);
      sheet.style.setProperty("--rsp-top", `${region.top}px`);
      sheet.style.setProperty("--rsp-w", `${region.width}px`);
      sheet.style.setProperty("--rsp-h", `${Math.max(220, Math.floor(availH))}px`);
      scrim.style.setProperty("--rsp-left", `${region.left}px`);
      scrim.style.setProperty("--rsp-top", `${region.top}px`);
      scrim.style.setProperty("--rsp-w", `${region.width}px`);
      scrim.style.setProperty("--rsp-h", `${region.height}px`);
      sheet.classList.add("in-region");
      scrim.classList.add("in-region");
    } else {
      sheet.style.setProperty("--rsp-h", `${Math.floor(room)}px`);
      sheet.classList.remove("in-region");
      scrim.classList.remove("in-region");
    }
  };

  // ---------------------------------------------------------------- lifecycle

  const finish = (): void => {
    if (destroyed) return;
    destroyed = true;
    stopMotion?.();
    document.removeEventListener("keydown", onKey, true);
    window.visualViewport?.removeEventListener("resize", syncViewport);
    window.visualViewport?.removeEventListener("scroll", syncViewport);
    window.removeEventListener("resize", syncViewport);
    unsubStore();
    scrim.remove();
    sheet.remove();
    releaseBackground();
    if (active === instance) active = null;
    if (restoreFocusOnClose) {
      const replacement = !opener?.isConnected && openerFocusKey
        ? document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(openerFocusKey)}"]`)
        : null;
      const filesFallback = openerWasFilesShortcut
        ? document.querySelector<HTMLElement>(".room-files-spaces")
        : null;
      const homeFallback = document.querySelector<HTMLElement>('[data-focus="home:spaces:all"]');
      const searchFallback = document.querySelector<HTMLElement>('.ar-btn[data-nav="search"], .search-btn, .room-tool[aria-label="Search"]');
      const candidates = [opener, replacement, filesFallback, homeFallback, searchFallback];
      candidates.find((el) =>
        el?.isConnected && !el.closest("[inert]") && el.getClientRects().length > 0
        && getComputedStyle(el).visibility === "visible",
      )?.focus({ preventScroll: true });
    }
  };

  const close = (o: { restoreFocus?: boolean; immediate?: boolean } = {}): void => {
    if (destroyed || (closing && !o.immediate)) return;
    restoreFocusOnClose = o.restoreFocus !== false;
    if (o.immediate) {
      finish();
      return;
    }
    closing = true;
    deactivateSheet(sheet);
    void getComputedStyle(sheet).transform;
    sheet.classList.add("is-out");
    scrim.classList.add("is-out");
    stopMotion = finishAfterSheetExit(sheet, scrim, finish);
  };

  const apply = (o: RoomsSpacesOptions): void => {
    if (closing) {
      stopMotion?.();
      closing = false;
      sheet.inert = false;
      sheet.classList.remove("is-out");
      scrim.classList.remove("is-out");
    }
    if (o.query !== undefined) {
      query = o.query.trim();
      searchInput.value = query;
      clearBtn.hidden = !query;
    }
    if (o.group !== undefined) {
      selectedGroup = o.group;
      if (selectedGroup && stateFilter === "dashboards") stateFilter = "all";
    }
    if (o.filter !== undefined) {
      stateFilter = o.filter;
      if (stateFilter === "dashboards") selectedGroup = null;
    }
    if (o.focusSpace !== undefined) activeKey = o.focusSpace;
    render({ resetScroll: true });
    syncViewport();
    queueMicrotask(() => {
      if (!destroyed) searchInput.focus({ preventScroll: true });
    });
  };

  const instance: ActiveSpacesDialog = { close, apply };
  active = instance;

  const unsubStore = store.on(["bots", "today", "homePins", "apps", "spaceApps", "fronts", "owners", "tree", "layout", "duo", "layoutTick"], () => {
    if (destroyed || closing) return;
    if (useSheetForm() !== sheetForm) {
      const savedOpts: RoomsSpacesOptions = {
        opener,
        query,
        group: selectedGroup,
        filter: stateFilter,
        focusSpace: activeKey ?? undefined,
      };
      close({ restoreFocus: false, immediate: true });
      queueMicrotask(() => openRoomsSpaces(savedOpts));
      return;
    }
    render();
    syncViewport();
  });

  document.addEventListener("keydown", onKey, true);
  window.visualViewport?.addEventListener("resize", syncViewport);
  window.visualViewport?.addEventListener("scroll", syncViewport);
  window.addEventListener("resize", syncViewport);
  const releaseBackground = holdSheetBackground(sheet);
  document.body.append(scrim, sheet);
  render();
  syncViewport();
  if (initial.focusSpace) syncActiveHighlight(true);
  searchInput.focus({ preventScroll: true });
}
