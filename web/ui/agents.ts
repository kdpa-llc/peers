/** Sidebar / Team tab Agents view (LOOK L3.7, LAYOUT.md C3, C14.3). */
import {
  agentGroup, stripPageExt, agentNeedsYou, agentTreeAncestorsOf, agentTreeDescendantCount,
  agentTreeDescendantState, agentTreeHasDescendant, buildAgentTree, findTreeNode, groupAgents,
  needsYouAgentCount, type AgentTreeNode,
} from "../lib/agents.ts";
import { h, setText } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { sidebarRequestFor } from "../lib/request-card.ts";
import { canEditSharedBotSettings, teamAgentSummary, teamAgentThreads, teamAttentionIssues } from "../lib/team.ts";
import {
  agentGroups,
  botById,
  expandAgentBranches,
  go,
  isMobile,
  isOrdinaryMode,
  persist,
  routeAgentId,
  selectBot,
  showChat,
  sidebarForm,
  store,
  toggleAgentBranch,
  type State,
} from "../state.ts";
import type { BotStatus } from "../types.ts";
import { openAgentPlace } from "./common.ts";
import { crew } from "./crew.ts";
import { attachFolderDrop, openNodeMenu } from "./menus.ts";
import { repaintSidebarAgents, requestCardTrigger } from "./request-card.ts";
import { renderTeamAttentionBanner, renderTeamThreadLinks } from "./team.ts";
import { attachLongPress, treeNode } from "./tree.ts";

const NEEDS_FILTER = "__needs__";
let lastRouteKey = "";
let phoneFiltersOpen = false;
let phoneFilter: string | null = null;

type PhoneRowContext = {
  waitingTitle: Map<string, string>;
  failureTitle: Map<string, string>;
  replyTitle: Map<string, string>;
  spaceByBot: Map<string, { status?: string; stale?: number; problems?: number; ok?: boolean; built_at?: string; entry?: string }>;
};

type AgentRenderContext = {
  current: string;
  selectedId: string | null;
  expandedMap: Record<string, boolean>;
  stateRows: HTMLElement[];
  onSelected: (row: HTMLElement) => void;
  phoneCtx?: PhoneRowContext;
  today: State["today"];
};

function phoneContextFromToday(t: any): PhoneRowContext {
  const waitingTitle = new Map<string, string>();
  for (const w of (t?.needs_you?.waiting ?? []) as { bot_id?: string; title?: string }[]) {
    if (w?.bot_id && w.title && !waitingTitle.has(w.bot_id)) waitingTitle.set(w.bot_id, w.title);
  }
  const failureTitle = new Map<string, string>();
  for (const f of (t?.needs_you?.failures ?? []) as { bot_id?: string; title?: string }[]) {
    if (f?.bot_id && f.title && !failureTitle.has(f.bot_id)) failureTitle.set(f.bot_id, f.title);
  }
  const replyTitle = new Map<string, string>();
  for (const r of (t?.needs_you?.replies ?? []) as { bot_id?: string; title?: string }[]) {
    if (r?.bot_id && r.title && !replyTitle.has(r.bot_id)) replyTitle.set(r.bot_id, r.title);
  }
  const spaceByBot = new Map<string, { status?: string; stale?: number; problems?: number; ok?: boolean; built_at?: string; entry?: string }>();
  for (const sp of (t?.spaces ?? []) as { bot_id?: string; status?: string; stale?: number; problems?: number; ok?: boolean; built_at?: string; entry?: string }[]) {
    if (sp?.bot_id) spaceByBot.set(sp.bot_id, sp);
  }
  return { waitingTitle, failureTitle, replyTitle, spaceByBot };
}

function selectedAgentId(s: State): string | null {
  if (isOrdinaryMode(s)) return routeAgentId(s, s.route) ?? null;
  if (s.route.view === "page") return s.page?.owner ?? null;
  if (s.route.view === "sources") return s.route.bot;
  if (s.route.view === "bot") return s.route.id;
  return null;
}

function subtreeHasActive(node: AgentTreeNode<BotStatus>, activeIds: ReadonlySet<string>): boolean {
  if (activeIds.has(node.bot.id)) return true;
  return node.children.some((child) => subtreeHasActive(child, activeIds));
}

function collectDescendantIds(node: AgentTreeNode<BotStatus>, out = new Set<string>()): Set<string> {
  for (const child of node.children) {
    out.add(child.bot.id);
    collectDescendantIds(child, out);
  }
  return out;
}

function agentFiles(bot: BotStatus, current: string, descendantIds?: ReadonlySet<string>): HTMLElement | null {
  if (bot.kind === "vault" || !bot.path) return null;
  if (bot.kind === "page") {
    return h("div", { class: "agent-files" },
      h("div", { class: "agent-path", title: "The page this agent looks after" }, bot.path));
  }
  const s = store.get();
  const dir = findTreeNode(s.tree, bot.path);
  const children = (dir?.children ?? []).filter((c) => {
    const owner = s.owners[c.path];
    if (owner && owner !== bot.id && descendantIds?.has(owner)) return false;
    return true;
  });
  if (!children.length) return null;
  return h("div", { class: "agent-files" }, children.map((c) => {
    if (bot.space && c.path === bot.space.root) {
      const selected = current === bot.space.entry || current.startsWith(`${bot.space.root}/`);
      return h("div", { class: "tree-item" },
        h("button", {
          class: ["tree-row", selected && "selected"],
          type: "button",
          dataset: { path: bot.space.entry },
          title: bot.space.entry,
          onclick: () => go({ view: "page", path: bot.space!.entry }),
        },
          h("span", { class: "twisty" }),
          h("span", { class: "file-icon" }, icon("app", 15)),
          h("span", { class: "label" }, "Space")));
    }
    return treeNode(c, current, 1);
  }));
}

function appendAgentNode(
  parent: DocumentFragment | HTMLElement,
  node: AgentTreeNode<BotStatus>,
  ctx: AgentRenderContext,
): void {
  const s = store.get();
  const bot = node.bot;
  const ordinary = isOrdinaryMode(s);
  const selected = ctx.selectedId === bot.id;
  const hasChildren = node.children.length > 0;
  const expanded = hasChildren && ctx.expandedMap[bot.id] !== false;
  const isNested = node.depth > 0;
  const descCount = hasChildren ? agentTreeDescendantCount(node) : 0;
  const descState = hasChildren && !expanded ? agentTreeDescendantState(node) : "";
  const hasSelectedChild = hasChildren && !expanded && agentTreeHasDescendant(node, ctx.selectedId);

  const freshSpace = ctx.phoneCtx?.spaceByBot.get(bot.id);
  const effectiveBot: BotStatus = freshSpace
    ? {
        ...bot,
        space: {
          root: bot.space?.root ?? "",
          entry: bot.space?.entry ?? freshSpace.entry ?? "",
          ...(bot.space ?? {}),
          ...(freshSpace.status !== undefined ? { status: freshSpace.status } : {}),
          ...(freshSpace.stale !== undefined ? { stale: freshSpace.stale } : {}),
          ...(freshSpace.problems !== undefined ? { problems: freshSpace.problems } : {}),
          ...(freshSpace.ok !== undefined ? { ok: freshSpace.ok } : {}),
          ...(freshSpace.built_at !== undefined ? { built_at: freshSpace.built_at } : {}),
        },
      }
    : bot;
  const summary = teamAgentSummary(effectiveBot, ctx.today);
  const threadLinks = teamAgentThreads(effectiveBot, ctx.today);
  let threadList = renderTeamThreadLinks(effectiveBot, threadLinks);
  const lineText = threadLinks.length > 1 ? threadLinks.length + " conversations" : summary.detail;
  const lineTone = ["attention", "error", "working", "unread"].includes(summary.tone) ? summary.tone : "";
  const lineQuiet = summary.tone === "quiet" || summary.tone === "muted";
  const stateTone = lineTone || (lineQuiet && summary.stateWord === "Quiet" ? "quiet" : "muted");
  const status = h("span", { class: "rooms-agent-meta" },
    h("span", { class: ["rooms-agent-state", `tone-${stateTone}`] }, summary.stateWord),
    lineText
      ? [
          h("span", { class: "sep", "aria-hidden": "true" }, " · "),
          h("span", { class: ["last", summary.shimmer && "shimmer-text working"] }, lineText),
        ]
      : null);
  // The group and name usually repeat the assignment. Keep it accessible,
  // and show the actual path on screen when a name alone cannot identify it.
  const redundantPlace = summary.place && stripPageExt(summary.place.split("/").at(-1) ?? "") === bot.name
    && !store.get().bots.some((b) => b.id !== bot.id && b.name === bot.name);
  const placeSpan = summary.place
    ? h("span", { class: ["rooms-agent-place", redundantPlace && "sr-only"], title: summary.place }, summary.place)
    : null;
  const crewSize = isNested ? 32 : ctx.phoneCtx ? 41 : 34;
  const form = ctx.phoneCtx ? "compact" : sidebarForm(s);
  const mainBtn = h("button", {
    class: "agent-main",
    type: "button",
    "aria-current": ordinary && selected ? "true" : undefined,
    title: bot.path ? `${bot.name} · ${bot.path}` : bot.name,
    ...(form === "compact" ? { onclick: () => openAgentPlace(bot) }
      : requestCardTrigger(bot, "row", sidebarRequestFor(form, bot, s.today), bot.name)),
  },
    crew(bot, crewSize),
    h("span", { class: "who" },
      h("span", { class: "n", title: bot.name }, bot.name),
      " ", status,
      placeSpan ? " " : null, placeSpan));

  mainBtn.dataset.teamTarget = "agent:" + bot.id;
  if (mainBtn.dataset.hasRequest) {
    // Derive the name from the visible agent, state and question in that order.
    mainBtn.removeAttribute("aria-label");
    mainBtn.setAttribute("aria-description", "Opens question card");
  }

  let toggleBtn: HTMLElement | null = null;
  if (hasChildren) {
    const stateNote = descState === "needs" ? ", needs you"
      : descState === "working" ? ", working"
      : descState === "replied" ? ", new reply"
      : "";
    const countLabel = descCount === 1 ? "1 sub-agent" : `${descCount} sub-agents`;
    const toggleLabel = `${expanded ? "Collapse" : "Expand"} ${bot.name} (${countLabel}${stateNote})`;
    const dotClass = descState === "needs" ? "attention"
      : descState === "working" ? "working"
      : descState === "replied" ? "changed"
      : "";
    toggleBtn = h("button", {
      class: ["agent-tree-toggle", !expanded && "collapsed", hasSelectedChild && "has-selected-child"],
      type: "button",
      dataset: { branch: bot.id, tap: "extended" },
      "aria-expanded": expanded ? "true" : "false",
      "aria-label": toggleLabel,
      title: toggleLabel,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        toggleAgentBranch(bot.id);
        document.querySelector<HTMLButtonElement>(
          `.agent-tree-toggle[data-branch="${CSS.escape(bot.id)}"]`,
        )?.focus({ preventScroll: true });
      },
    },
      h("span", { class: "agent-tree-pill" },
        icon(expanded ? "chevronDown" : "chevronRight", 12),
        dotClass ? h("span", { class: ["dot", dotClass], "aria-hidden": "true" }) : null,
        h("span", { class: "agent-tree-count" }, String(descCount))));
  }

  const moreBtn = h("button", {
    class: "icon-btn row-more",
    type: "button",
    title: "More",
    "aria-label": `More for ${bot.name}`,
    onclick: (e: MouseEvent) => {
      e.stopPropagation();
      const r = moreBtn.getBoundingClientRect();
      openNodeMenu(bot.path, bot.id, {
        x: r.right - 190,
        y: r.bottom + 4,
        anchorX: r.left + r.width / 2,
        anchorY: r.top + r.height / 2,
      });
    },
  }, icon("more", 15));
  const row = h("div", {
    class: [
      "agent-row",
      lineTone || undefined,
      lineQuiet && "quiet",
      selected && "selected",
      hasChildren && "has-children",
      hasChildren && !expanded && "collapsed",
      isNested && "nested",
      hasSelectedChild && "has-selected-child",
    ],
  }, mainBtn, toggleBtn, moreBtn);
  if (threadList?.childElementCount === 1) {
    const open = threadList.firstElementChild as HTMLButtonElement;
    open.classList.add("room-thread-shortcut");
    open.title = open.getAttribute("aria-label") ?? "Open conversation";
    open.replaceChildren(icon("comment", 19));
    row.insertBefore(open, moreBtn);
    threadList = null;
  } else if (!threadList && ctx.phoneCtx && !bot.archived && (bot.front || bot.space?.entry)) {
    // A quiet agent with a page still needs a direct route to chat. Opening
    // the composer does not create a conversation or dispatch a message.
    const label = "Chat with " + bot.name;
    row.insertBefore(h("button", {
      class: "room-thread-shortcut",
      type: "button",
      title: label,
      "aria-label": label,
      dataset: { teamTarget: "chat:" + bot.id },
      onclick: () => { selectBot(bot.id, { pin: true }); showChat(); },
    }, icon("comment", 19)), moreBtn);
  }
  const menu = (pt: { x: number; y: number }): void => openNodeMenu(botById(bot.id)?.path ?? bot.path, bot.id, pt);
  row.oncontextmenu = (e) => {
    e.preventDefault();
    menu({ x: e.clientX, y: e.clientY });
  };
  attachLongPress(row, menu);
  if (bot.kind === "folder" && bot.path && !bot.archived) attachFolderDrop(row, bot.path);
  else if (bot.kind === "vault") attachFolderDrop(row, "");
  ctx.stateRows.push(row);
  if (selected) ctx.onSelected(row);

  if (hasChildren || isNested) {
    const wrap = h("div", {
      class: "agent-tree-node",
      dataset: { depth: String(Math.min(node.depth, 3)) },
    }, row);
    if (threadList) wrap.append(threadList);
    if (selected && !isMobile()) {
      const files = agentFiles(bot, ctx.current, hasChildren ? collectDescendantIds(node) : undefined);
      if (files) wrap.append(files);
    }
    if (expanded) {
      const branch = h("div", {
        class: "agent-tree-children",
        role: "group",
        "aria-label": `Sub-agents of ${bot.name}`,
        dataset: { depth: String(Math.min(node.depth + 1, 3)) },
      });
      for (const child of node.children) appendAgentNode(branch, child, ctx);
      wrap.append(branch);
    }
    parent.append(wrap);
    return;
  }

  parent.append(row);
  if (threadList) parent.append(threadList);
  if (selected && !isMobile()) {
    const files = agentFiles(bot, ctx.current);
    if (files) parent.append(files);
  }
}

function appendAgentTree(
  parent: DocumentFragment | HTMLElement,
  nodes: readonly AgentTreeNode<BotStatus>[],
  ctx: AgentRenderContext,
): void {
  for (const node of nodes) appendAgentNode(parent, node, ctx);
}

let lastAgentsHost: HTMLElement | null = null;
let lastAgentsFilterHost: HTMLElement | null = null;
let lastAgentsStructSig = "";
let lastAgentsTodayNeeds: unknown;
let lastAgentsTodaySpaces: unknown;
let lastAgentsFiles: unknown[] = [];
let lastBotActivityMap = new Map<string, string>();
let lastBotThreadCountMap = new Map<string, number>();

/** What the file rows under an agent are drawn from. The store keeps these values when a refresh changed nothing. */
function agentFilesInputs(s: State): unknown[] {
  return [s.tree, s.expanded, s.owners, s.changed, s.fronts, s.apps, s.readonly, s.sources, s.inbox, s.archive, s.pinned];
}

function botActivityKey(b: BotStatus): string {
  const th = b.active_threads;
  if (!th?.length) return b.activity ?? "";
  let out = b.activity ?? "";
  for (const t of th) out += `\0${t.thread_id}:${t.activity ?? ""}`;
  return out;
}

function agentsStructureSig(s: State, phoneTab: boolean, selectedId: string | null, current: string, shouldScroll: boolean): string {
  const parts: string[] = [
    phoneTab ? "1" : "0",
    phoneFilter ?? "",
    selectedId ?? "",
    isMobile() ? "" : current,
    shouldScroll ? "1" : "0",
    s.agentFilter ?? "",
    s.duo.mode,
    s.user?.role ?? "",
    agentGroups().join(","),
    sidebarForm(s),
    JSON.stringify(s.agentExpanded),
  ];
  for (const b of s.bots) {
    const th = b.active_threads?.map((t) => `${t.thread_id}:${t.state}`).join(",") ?? "";
    // The words on the row, such as a question or "Updated 5 min ago". A live step is patched in place instead.
    const { stateWord, detail, shimmer } = teamAgentSummary(b, s.today);
    parts.push(`${stateWord}|${shimmer ? "" : detail}|${b.id}|${b.name}|${b.path}|${b.kind}|${b.color}|${b.state}|${b.unread}|${b.archived ? 1 : 0}|${b.paused ? 1 : 0}|${b.needs_review ? 1 : 0}|${b.open_asks ?? 0}|${b.last_error ?? ""}|${b.last_active ?? ""}|${b.space?.entry ?? ""}|${b.space?.ok ?? ""}|${b.space?.status ?? ""}|${b.space?.stale ?? ""}|${th}`);
  }
  return parts.join("\x1f");
}

export function renderAgents(host: HTMLElement, opts: { phoneTab?: boolean; filterHost?: HTMLElement } = {}): void {
  const s = store.get();
  const phoneTab = Boolean(opts.phoneTab);
  const current = s.route.view === "page" ? s.route.path : "";
  const routeKey = s.route.view === "page"
    ? (s.page?.path === s.route.path ? `p:${s.route.path}` : "")
    : s.route.view === "sources"
      ? `s:${s.route.bot}`
    : s.route.view === "bot"
      ? `b:${s.route.id}`
      : s.route.view;
  const shouldScroll = Boolean(routeKey && routeKey !== lastRouteKey);
  const selectedId = selectedAgentId(s);
  const structSig = agentsStructureSig(s, phoneTab, selectedId, current, shouldScroll);

  // Fast path: live bot.activity tick where structure, order, states and Home needs are unchanged.
  const filterHost = opts.filterHost ?? null;
  if (
    host === lastAgentsHost
    && filterHost === lastAgentsFilterHost
    && (!filterHost || Boolean(filterHost.querySelector(".room-team-toggle")))
    && structSig === lastAgentsStructSig
    && s.today?.needs_you === lastAgentsTodayNeeds
    && s.today?.spaces === lastAgentsTodaySpaces
    && agentFilesInputs(s).every((value, i) => value === lastAgentsFiles[i])
    && Boolean(host.querySelector(".agent-row"))
  ) {
    let patchedAll = true;
    const updates: { id: string; actKey: string; lastEl: HTMLElement | null; text: string; shimmer: boolean }[] = [];
    for (const b of s.bots) {
      const actKey = botActivityKey(b);
      if (actKey === lastBotActivityMap.get(b.id)) continue;
      const summary = teamAgentSummary(b, s.today);
      const threadLinks = teamAgentThreads(b, s.today);
      if (threadLinks.length > 1 || threadLinks.length !== (lastBotThreadCountMap.get(b.id) ?? 0)) {
        patchedAll = false;
        break;
      }
      const btn = host.querySelector<HTMLElement>(`[data-team-target="agent:${CSS.escape(b.id)}"]`);
      if (!btn) { patchedAll = false; break; }
      const lastEl = btn.querySelector<HTMLElement>(".last");
      const text = summary.detail ?? "";
      if (Boolean(text) !== Boolean(lastEl)) { patchedAll = false; break; }
      updates.push({ id: b.id, actKey, lastEl, text, shimmer: Boolean(summary.shimmer) });
    }
    if (patchedAll) {
      for (const u of updates) {
        if (u.lastEl) {
          setText(u.lastEl, u.text);
          u.lastEl.classList.toggle("shimmer-text", u.shimmer);
          u.lastEl.classList.toggle("working", u.shimmer);
        }
        lastBotActivityMap.set(u.id, u.actKey);
      }
      return;
    }
  }

  if (routeKey) lastRouteKey = routeKey;
  const { active, quiet, archived } = groupAgents(s.bots, {});
  const activeIds = new Set(active.map((b) => b.id));
  const frag = document.createDocumentFragment();
  const stateRows: HTMLElement[] = [];
  let selectedRow: HTMLElement | undefined;
  const recordSelected = (row: HTMLElement): void => { selectedRow = row; };
  const expandedMap: Record<string, boolean> = { ...s.agentExpanded };
  const revealAncestors = (roots: readonly AgentTreeNode<BotStatus>[]): void => {
    if (!shouldScroll || !selectedId) return;
    const collapsed = agentTreeAncestorsOf(roots, selectedId).filter((id) => expandedMap[id] === false);
    if (!collapsed.length) return;
    for (const id of collapsed) expandedMap[id] = true;
    queueMicrotask(() => expandAgentBranches(collapsed));
  };

  const ordered = [...active, ...quiet];
  const groupCounts = new Map<string, number>();
  for (const bot of ordered) {
    const g = agentGroup(bot);
    if (g) groupCounts.set(g, (groupCounts.get(g) ?? 0) + 1);
  }
  const groups = agentGroups().filter((g) => (groupCounts.get(g) ?? 0) > 0);
  const listCard = h("div", { class: "list-card" });

  const issues = teamAttentionIssues(s.today, canEditSharedBotSettings(s.user));
  const banner = renderTeamAttentionBanner(issues);
  if (banner) frag.append(banner);

  if (phoneTab) {
    const phoneCtx = phoneContextFromToday(s.today);
    const needsTotal = needsYouAgentCount(ordered);
    const activeFilter = phoneFilter === NEEDS_FILTER
      ? (needsTotal > 0 ? NEEDS_FILTER : null)
      : (groups.length >= 2 && phoneFilter && groups.includes(phoneFilter) ? phoneFilter : null);
    if (activeFilter !== phoneFilter) phoneFilter = activeFilter;

    const setPhoneFilter = (next: string | null, focusSel: string): void => {
      phoneFilter = next;
      store.set({ layoutTick: store.get().layoutTick + 1 });
      document.querySelector<HTMLButtonElement>(focusSel)?.focus();
    };

    const chips: HTMLElement[] = [
      h("button", {
        class: "chip",
        type: "button",
        dataset: { filter: "all", tap: "extended" },
        "aria-pressed": activeFilter === null ? "true" : "false",
        onclick: () => setPhoneFilter(null, '.grp-filter .chip[data-filter="all"]'),
      }, "All", h("span", { class: "n" }, String(ordered.length))),
    ];
    if (needsTotal > 0) {
      chips.push(h("button", {
        class: "chip",
        type: "button",
        dataset: { filter: "needs", tap: "extended" },
        "aria-pressed": activeFilter === NEEDS_FILTER ? "true" : "false",
        onclick: () => setPhoneFilter(activeFilter === NEEDS_FILTER ? null : NEEDS_FILTER, '.grp-filter .chip[data-filter="needs"]'),
      }, "Needs you", h("span", { class: "n" }, String(needsTotal))));
    }
    if (groups.length >= 2) {
      for (const g of groups) {
        chips.push(h("button", {
          class: "chip",
          type: "button",
          dataset: { group: g, tap: "extended" },
          "aria-pressed": activeFilter === g ? "true" : "false",
          onclick: () => setPhoneFilter(activeFilter === g ? null : g, `.grp-filter .chip[data-group="${CSS.escape(g)}"]`),
        }, g, h("span", { class: "n" }, String(groupCounts.get(g) ?? 0))));
      }
    }
    const filter = h("div", { class: "grp-filter", role: "group", "aria-label": "Filter team" }, chips);
    if (opts.filterHost) {
      const toggle = h("button", {
        class: "room-team-toggle", type: "button", "aria-controls": "room-team-filter-list",
        "aria-expanded": String(phoneFiltersOpen),
        onclick: () => {
          phoneFiltersOpen = !phoneFiltersOpen;
          toggle.setAttribute("aria-expanded", String(phoneFiltersOpen));
          filter.hidden = !phoneFiltersOpen;
        },
      }, h("span", null, activeFilter === NEEDS_FILTER ? "Needs you" : activeFilter ?? "Filter team"), icon("chevronDown", 16));
      opts.filterHost.append(toggle);
      filter.id = "room-team-filter-list";
      filter.hidden = !phoneFiltersOpen;
      frag.append(filter);
    } else {
      const details = h("details", {
        class: "room-team-filter",
        ontoggle: () => { if (details.isConnected) phoneFiltersOpen = details.open; },
      }, h("summary", null, activeFilter === NEEDS_FILTER ? "Needs you" : activeFilter ?? "Filter team", icon("chevronDown", 16)), filter) as HTMLDetailsElement;
      details.open = phoneFiltersOpen;
      frag.append(details);
    }

    const ctx: AgentRenderContext = {
      current,
      selectedId,
      expandedMap,
      stateRows,
      onSelected: recordSelected,
      phoneCtx,
      today: s.today,
    };

    function addGroup(rows: BotStatus[], title?: string) {
      if (!rows.length) return;
      const roots = buildAgentTree(rows, activeIds);
      revealAncestors(roots);
      const group = h("div", { class: "room-agent-group" });
      if (title) listCard.append(h("h2", { class: "sec-label" }, title));
      appendAgentTree(group, roots, ctx);
      listCard.append(group);
    }
    if (!activeFilter && groups.length >= 2) {
      for (const g of groups) addGroup(ordered.filter((b) => agentGroup(b) === g), g);
      const ungrouped = ordered.filter((b) => agentGroup(b) === null && b.kind !== "vault");
      const vaultBots = ordered.filter((b) => b.kind === "vault");
      addGroup([...ungrouped, ...vaultBots], ungrouped.length ? "Everything else" : "Vault");
    } else {
      addGroup(activeFilter === NEEDS_FILTER
        ? ordered.filter((b) => agentNeedsYou(b))
        : activeFilter ? ordered.filter((b) => agentGroup(b) === activeFilter) : ordered);
    }

    const visibleArchived = activeFilter === NEEDS_FILTER
      ? []
      : activeFilter
        ? archived.filter((b) => agentGroup(b) === activeFilter)
        : archived;
    if (visibleArchived.length) {
      const archivedTree = buildAgentTree(visibleArchived);
      revealAncestors(archivedTree);
      const details = h("details", { class: "archived-agents" },
        h("summary", null, `Archived (${visibleArchived.length})`));
      appendAgentTree(details, archivedTree, ctx);
      listCard.append(details);
    }
  } else {
    const activeFilter = groups.length >= 2 && s.agentFilter && groups.includes(s.agentFilter)
      ? s.agentFilter
      : null;
    const ctx: AgentRenderContext = {
      current,
      selectedId,
      expandedMap,
      stateRows,
      onSelected: recordSelected,
      today: s.today,
    };

    if (groups.length >= 2) {
      frag.append(h("div", { class: "grp-filter", role: "group", "aria-label": "Show only agents in" },
        groups.map((g) => h("button", {
          class: "chip",
          dataset: { group: g, tap: "extended" },
          "aria-pressed": activeFilter === g ? "true" : "false",
          onclick: () => {
            const next = activeFilter === g ? null : g;
            store.set({ agentFilter: next });
            persist("agentFilter", next ?? "");
            document.querySelector<HTMLButtonElement>(`.grp-filter .chip[data-group="${CSS.escape(g)}"]`)?.focus();
          },
        }, g, h("span", { class: "n" }, String(groupCounts.get(g) ?? 0))))));

      const visibleGroups = activeFilter ? [activeFilter] : groups;
      for (const g of visibleGroups) {
        const rows = ordered.filter((b) => agentGroup(b) === g);
        if (!rows.length) continue;
        const groupTree = buildAgentTree(rows, activeIds);
        revealAncestors(groupTree);
        listCard.append(h("div", { class: "sec-label" }, g));
        appendAgentTree(listCard, groupTree, ctx);
      }

      if (!activeFilter) {
        const ungrouped = ordered.filter((b) => agentGroup(b) === null && b.kind !== "vault");
        const vaultBots = ordered.filter((b) => b.kind === "vault");
        const other = [...ungrouped, ...vaultBots];
        if (other.length) {
          const otherTree = buildAgentTree(other, activeIds);
          revealAncestors(otherTree);
          listCard.append(h("div", { class: "sec-label" }, "Everything else"));
          appendAgentTree(listCard, otherTree, ctx);
        }
      }

      const visibleArchived = activeFilter ? archived.filter((b) => agentGroup(b) === activeFilter) : archived;
      if (visibleArchived.length) {
        const archivedTree = buildAgentTree(visibleArchived);
        revealAncestors(archivedTree);
        const details = h("details", { class: "archived-agents" },
          h("summary", null, `Archived (${visibleArchived.length})`));
        appendAgentTree(details, archivedTree, ctx);
        listCard.append(details);
      }
    } else {
      const fullTree = buildAgentTree(ordered, activeIds);
      revealAncestors(fullTree);
      const activeRoots = fullTree.filter((node) => subtreeHasActive(node, activeIds));
      const quietRoots = fullTree.filter((node) => !subtreeHasActive(node, activeIds));
      if (activeRoots.length) {
        listCard.append(h("div", { class: "sec-label" }, "Active"));
        appendAgentTree(listCard, activeRoots, ctx);
      }
      if (quietRoots.length) {
        listCard.append(h("div", { class: "sec-label" }, "Quiet"));
        appendAgentTree(listCard, quietRoots, ctx);
      }
      if (archived.length) {
        const archivedTree = buildAgentTree(archived);
        revealAncestors(archivedTree);
        const details = h("details", { class: "archived-agents" },
          h("summary", null, `Archived (${archived.length})`));
        appendAgentTree(details, archivedTree, ctx);
        listCard.append(details);
      }
    }
  }

  if (listCard.childNodes.length) frag.append(listCard);

  const kept = repaintSidebarAgents(host, frag);
  lastAgentsHost = host;
  lastAgentsFilterHost = filterHost;
  lastAgentsStructSig = agentsStructureSig(s, phoneTab, selectedId, current, false);
  lastAgentsTodayNeeds = s.today?.needs_you;
  lastAgentsTodaySpaces = s.today?.spaces;
  lastAgentsFiles = agentFilesInputs(s);
  lastBotActivityMap = new Map(s.bots.map((b) => [b.id, botActivityKey(b)]));
  lastBotThreadCountMap = new Map(s.bots.map((b) => [b.id, teamAgentThreads(b, s.today).length]));
  if (stateRows.length || (shouldScroll && selectedRow)) {
    requestAnimationFrame(() => {
      if (!isMobile() && host.isConnected && host.clientWidth > 0 && !host.closest("[inert]")) {
        const toCompact: HTMLElement[] = [];
        for (const fresh of stateRows) {
          const row = kept.get(fresh) ?? fresh;
          if (!row.isConnected) continue;
          const n = row.querySelector<HTMLElement>(".n");
          const last = row.querySelector<HTMLElement>(".last");
          if ((n && n.scrollWidth > n.clientWidth) || (last && last.scrollWidth > last.clientWidth)) {
            toCompact.push(row);
          }
        }
        for (const row of toCompact) row.classList.add("dot-only");
      }
      const selected = selectedRow && (kept.get(selectedRow) ?? selectedRow);
      if (shouldScroll && selected?.isConnected) {
        selected.scrollIntoView({ block: "nearest" });
      }
    });
  }
}
