/** Sidebar / Team tab Agents view (SPEC S3.2–S3.4, LOOK L3.7, LAYOUT.md C3, C14.3). */
import { agentGroup, agentLine, agentNeedsYou, findTreeNode, groupAgents, needsYouAgentCount, teamRowInfo } from "../lib/agents.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { sidebarRequestFor } from "../lib/request-card.ts";
import { agentGroups, botById, go, isMobile, isOrdinaryMode, persist, routeAgentId, sidebarForm, store } from "../state.ts";
import type { BotStatus } from "../types.ts";
import { agentStateMark, openAgentPlace } from "./common.ts";
import { crew } from "./crew.ts";
import { openNodeMenu } from "./menus.ts";
import { repaintSidebarAgents, requestCardTrigger } from "./request-card.ts";
import { attachLongPress, treeNode } from "./tree.ts";

const NEEDS_FILTER = "__needs__";
let lastRouteKey = "";
let phoneFilter: string | null = null;

type PhoneRowContext = {
  waitingTitle: Map<string, string>;
  failureTitle: Map<string, string>;
  replyTitle: Map<string, string>;
  spaceByBot: Map<string, { status?: string; stale?: number; problems?: number; ok?: boolean; built_at?: string; entry?: string }>;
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

function isSelected(bot: BotStatus): boolean {
  const s = store.get();
  if (s.route.view === "page") return s.page?.owner === bot.id;
  if (s.route.view === "sources") return s.route.bot === bot.id;
  if (s.route.view === "bot") return s.route.id === bot.id;
  return false;
}

function agentFiles(bot: BotStatus, current: string): HTMLElement | null {
  if (bot.kind === "vault" || !bot.path) return null;
  if (bot.kind === "page") {
    return h("div", { class: "agent-files" },
      h("div", { class: "agent-path", title: "The page this agent looks after" }, bot.path));
  }
  const dir = findTreeNode(store.get().tree, bot.path);
  const children = dir?.children ?? [];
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

function appendAgent(
  parent: DocumentFragment | HTMLElement,
  bot: BotStatus,
  current: string,
  stateRows: HTMLElement[],
  onSelected: (row: HTMLElement) => void,
  phoneCtx?: PhoneRowContext,
): void {
  const s = store.get();
  const ordinary = isOrdinaryMode(s);
  const selected = ordinary ? routeAgentId(s, s.route) === bot.id : isSelected(bot);
  const closedCover = s.duo.mode === "closed-portrait" || s.duo.mode === "closed-landscape";

  let lineText = "";
  let lineShimmer = false;
  let lineTone = "";
  let lineQuiet = false;
  let mark: HTMLElement | null = null;

  if (phoneCtx) {
    const freshSpace = phoneCtx.spaceByBot.get(bot.id);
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
    const info = teamRowInfo(effectiveBot, {
      waitingTitle: phoneCtx.waitingTitle.get(bot.id),
      failureTitle: phoneCtx.failureTitle.get(bot.id),
      replyTitle: phoneCtx.replyTitle.get(bot.id),
    });
    lineText = info.line;
    lineShimmer = info.shimmer;
    lineTone = info.state === "needs" ? "attention" : info.state === "working" ? "working" : info.state === "replied" ? "unread" : "";
    lineQuiet = !info.line && !info.state;
    mark = info.state
      ? h("span", { class: ["state", info.state] }, h("span", { class: "word" }, info.stateLabel))
      : null;
  } else {
    const line = agentLine(bot);
    lineText = line.quiet ? "" : line.text;
    lineTone = line.tone;
    lineShimmer = line.tone === "working";
    lineQuiet = line.quiet;
    mark = agentStateMark(bot, undefined, { wrapWord: true });
  }

  const lastSpan = lineText
    ? h("span", { class: ["last", lineShimmer && "shimmer-text working"] }, lineText)
    : null;
  const sub = closedCover
    ? ((mark || lastSpan)
        ? h("span", { class: "agent-sub" },
            mark,
            mark && lastSpan ? h("span", { class: "sep", "aria-hidden": "true" }, "·") : null,
            lastSpan)
        : null)
    : lastSpan;
  const crewSize = closedCover ? 42 : phoneCtx ? 52 : 40;
  const form = phoneCtx ? "legacy" : sidebarForm(s);
  const mainBtn = h("button", {
    class: "agent-main",
    type: "button",
    "aria-current": ordinary && selected ? "true" : undefined,
    title: bot.path ? `${bot.name} · ${bot.path}` : bot.name,
    ...(form === "legacy" ? { onclick: () => openAgentPlace(bot) }
      : requestCardTrigger(bot, "row", sidebarRequestFor(form, bot, s.today), bot.name)),
  },
    crew(bot, crewSize),
    h("span", { class: "who" },
      h("span", { class: "n", title: bot.name }, bot.name),
      sub),
    closedCover ? null : mark);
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
    class: ["agent-row", lineTone || undefined, lineQuiet && "quiet", selected && "selected"],
  }, mainBtn, moreBtn);
  const menu = (pt: { x: number; y: number }): void => openNodeMenu(botById(bot.id)?.path ?? bot.path, bot.id, pt);
  row.oncontextmenu = (e) => {
    e.preventDefault();
    menu({ x: e.clientX, y: e.clientY });
  };
  attachLongPress(row, menu);
  if (mark?.classList.contains("state")) stateRows.push(row);
  if (selected) onSelected(row);
  parent.append(row);
  if (selected && !isMobile()) {
    const files = agentFiles(bot, current);
    if (files) parent.append(files);
  }
}

export function renderAgents(host: HTMLElement, opts: { phoneTab?: boolean } = {}): void {
  const s = store.get();
  const phoneTab = Boolean(opts.phoneTab);
  const current = s.route.view === "page" ? s.route.path : "";
  const { active, quiet, archived } = groupAgents(s.bots, {});
  const frag = document.createDocumentFragment();
  const stateRows: HTMLElement[] = [];
  let selectedRow: HTMLElement | undefined;
  const recordSelected = (row: HTMLElement): void => { selectedRow = row; };

  const ordered = [...active, ...quiet];
  const groupCounts = new Map<string, number>();
  for (const bot of ordered) {
    const g = agentGroup(bot);
    if (g) groupCounts.set(g, (groupCounts.get(g) ?? 0) + 1);
  }
  const groups = agentGroups().filter((g) => (groupCounts.get(g) ?? 0) > 0);
  const listCard = h("div", { class: "list-card" });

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
    frag.append(h("div", { class: "grp-filter", role: "group", "aria-label": "Filter team" }, chips));

    const visibleBots = activeFilter === NEEDS_FILTER
      ? ordered.filter((b) => agentNeedsYou(b))
      : activeFilter
        ? ordered.filter((b) => agentGroup(b) === activeFilter)
        : ordered;
    for (const bot of visibleBots) {
      appendAgent(listCard, bot, current, stateRows, recordSelected, phoneCtx);
    }

    const visibleArchived = activeFilter === NEEDS_FILTER
      ? []
      : activeFilter
        ? archived.filter((b) => agentGroup(b) === activeFilter)
        : archived;
    if (visibleArchived.length) {
      const details = h("details", { class: "archived-agents" },
        h("summary", null, `Archived (${visibleArchived.length})`));
      for (const bot of visibleArchived) {
        appendAgent(details, bot, current, stateRows, recordSelected, phoneCtx);
      }
      listCard.append(details);
    }
  } else {
    const activeFilter = groups.length >= 2 && s.agentFilter && groups.includes(s.agentFilter)
      ? s.agentFilter
      : null;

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
        listCard.append(h("div", { class: "sec-label" }, g));
        for (const bot of rows) appendAgent(listCard, bot, current, stateRows, recordSelected);
      }

      if (!activeFilter) {
        const ungrouped = ordered.filter((b) => agentGroup(b) === null && b.kind !== "vault");
        const vaultBots = ordered.filter((b) => b.kind === "vault");
        const other = [...ungrouped, ...vaultBots];
        if (other.length) {
          listCard.append(h("div", { class: "sec-label" }, "Everything else"));
          for (const bot of other) appendAgent(listCard, bot, current, stateRows, recordSelected);
        }
      }

      const visibleArchived = activeFilter ? archived.filter((b) => agentGroup(b) === activeFilter) : archived;
      if (visibleArchived.length) {
        const details = h("details", { class: "archived-agents" },
          h("summary", null, `Archived (${visibleArchived.length})`));
        for (const bot of visibleArchived) appendAgent(details, bot, current, stateRows, recordSelected);
        listCard.append(details);
      }
    } else {
      if (active.length) {
        listCard.append(h("div", { class: "sec-label" }, "Active"));
        for (const bot of active) appendAgent(listCard, bot, current, stateRows, recordSelected);
      }
      if (quiet.length) {
        listCard.append(h("div", { class: "sec-label" }, "Quiet"));
        for (const bot of quiet) appendAgent(listCard, bot, current, stateRows, recordSelected);
      }
      if (archived.length) {
        const details = h("details", { class: "archived-agents" },
          h("summary", null, `Archived (${archived.length})`));
        for (const bot of archived) appendAgent(details, bot, current, stateRows, recordSelected);
        listCard.append(details);
      }
    }
  }

  if (listCard.childNodes.length) frag.append(listCard);

  const routeKey = s.route.view === "page"
    ? (s.page?.path === s.route.path ? `p:${s.route.path}` : "")
    : s.route.view === "sources"
      ? `s:${s.route.bot}`
    : s.route.view === "bot"
      ? `b:${s.route.id}`
      : s.route.view;
  const shouldScroll = Boolean(routeKey && routeKey !== lastRouteKey);
  if (routeKey) lastRouteKey = routeKey;

  const kept = repaintSidebarAgents(host, frag);
  if (stateRows.length || (shouldScroll && selectedRow)) {
    requestAnimationFrame(() => {
      if (!isMobile()) {
        for (const fresh of stateRows) {
          const row = kept.get(fresh) ?? fresh;
          if (!row.isConnected) continue;
          const n = row.querySelector<HTMLElement>(".n");
          const last = row.querySelector<HTMLElement>(".last");
          if ((n && n.scrollWidth > n.clientWidth) || (last && last.scrollWidth > last.clientWidth)) {
            row.classList.add("dot-only");
          }
        }
      }
      const selected = selectedRow && (kept.get(selectedRow) ?? selectedRow);
      if (shouldScroll && selected?.isConnected) {
        selected.scrollIntoView({ block: "nearest" });
      }
    });
  }
}
