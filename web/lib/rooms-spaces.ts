/**
 * Pure model, grouping, ranking, and filtering for Rooms Spaces (ADR 0005, ADR 0011).
 *
 * Grouping comes solely from the vault's configured layout (`layout.agents`) and real
 * agent paths — never from hardcoded folder names or organising methods. Ordinary app
 * folders without `"space": true` stay separate so Coming up / Dashboards never duplicate
 * Spaces and never lose non-space apps.
 */
import { agentGroup, cleanOneLine, groupOrder, NOTE_EXT } from "./agents.ts";
import { disambiguators, fold } from "./rooms-search.ts";
import type { BotStatus, Layout, TreeNode } from "../types.ts";

export type TodaySpace = {
  bot_id: string;
  bot?: string;
  entry?: string;
  status?: string;
  ok?: boolean;
  problems?: number;
  stale?: number;
  built_at?: string;
};

export type SpaceHealth = "problem" | "stale" | "working" | "paused" | "archived" | "ready";
export type SpacesStateFilter = "all" | "attention" | "stale";

export type SpaceItem = {
  botId: string;
  bot: BotStatus;
  title: string;
  /** Top-level layout folder name, or "Vault" for root-level agents. */
  group: string;
  /** True when the agent lives inside a named top-level folder rather than vault root. */
  hasFolderGroup: boolean;
  /** Folder containing the agent's home ("Projects", "Clients/Northwind", or ""). */
  parentPath: string;
  /** Nested folder inside `group` ("Northwind" for "Clients/Northwind/Alpha", or ""). */
  subPath: string;
  /** Human-readable parent location ("Clients / Northwind", "Projects", or "Vault"). */
  locationLabel: string;
  /** Minimal distinguishing folder suffix when another space shares this title, else "". */
  disambiguator: string;
  root: string;
  entry: string;
  ok: boolean;
  problems: number;
  stale: number;
  status: string;
  builtAt?: string;
  archived: boolean;
  paused: boolean;
  working: boolean;
  agentNeeds: boolean;
  health: SpaceHealth;
  /** Concise state badge text, or "" when healthy and idle. */
  stateLabel: string;
  /** Index in recentPages() when recently opened, or Infinity. */
  recentIndex: number;
  /** Group order index from layout.agents for deterministic tie-breaking. */
  groupIndex: number;
};

export type SpaceGroupSummary = {
  name: string;
  count: number;
  problemCount: number;
  staleCount: number;
  workingCount: number;
};

export type SpacesTotals = {
  total: number;
  problems: number;
  stale: number;
  working: number;
  archived: number;
};

export type SpacesInventory = {
  active: SpaceItem[];
  archived: SpaceItem[];
  groups: SpaceGroupSummary[];
  /** Vault-relative space root folders (both active and archived) to exclude from ordinary Dashboards. */
  spaceRoots: Set<string>;
  totals: SpacesTotals;
};

export type CollectSpacesInput = {
  bots: readonly BotStatus[];
  todaySpaces?: readonly TodaySpace[] | null;
  fronts?: Record<string, string> | null;
  layout?: Pick<Layout, "agents" | "hidden"> | null;
  recent?: readonly string[] | null;
};

export type SpacesFilterQuery = {
  query?: string;
  group?: string | null;
  filter?: SpacesStateFilter;
};

export type FilteredSpaces = {
  active: SpaceItem[];
  archived: SpaceItem[];
  grouped: { name: string; items: SpaceItem[] }[];
  totalActive: number;
  hasFilters: boolean;
  isSearching: boolean;
};

export type DashboardItem = {
  /** Vault-relative app folder path (for example "Dashboards/Weekly Pulse"). */
  root: string;
  /** Display title derived from the app folder name. */
  title: string;
  /** Vault-relative entry page from `fronts[root]`. */
  entry: string;
  /** Entry path relative to `root` ("pulse.html", "views/metrics.openui", or "index.html"). */
  entryRel: string;
  /** Parent folder path containing the app folder, or "" at vault root. */
  parentPath: string;
  /** Human-readable parent location ("Dashboards", "Work / Initiative 01", or "Vault"). */
  locationLabel: string;
  /** Minimal distinguishing folder suffix when another dashboard shares this title, else "". */
  disambiguator: string;
  /** Index in recentPages() when recently opened, or Infinity. */
  recentIndex: number;
};

export type OrdinaryAppsOptions = {
  todaySpaces?: readonly TodaySpace[] | null;
  fronts?: Record<string, string> | null;
  layout?: Partial<Pick<Layout, "hidden" | "paused" | "archive" | "exclude">> | null;
  owners?: Record<string, string> | null;
  tree?: TreeNode | null;
  spaceApps?: readonly string[] | null;
};

export type CollectDashboardsInput = OrdinaryAppsOptions & {
  apps?: readonly string[] | null;
  bots: readonly BotStatus[];
  recent?: readonly string[] | null;
};

const ROOT_GROUP = "Vault";
const APP_ENTRY_EXT = /\.(html?|openui)$/i;

// ------------------------------------------------------------------ layout hidden matching

function segmentRegex(seg: string): string {
  return seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
}

function patternRegex(pattern: string): RegExp | null {
  const segs = pattern.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!segs.length) return null;
  let re = "";
  let leadingStars = false;
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === "**") {
      if (i === 0) {
        re += last ? ".*" : "(?:[^/]+/)*";
        leadingStars = !last;
      } else {
        re += "(?:/[^/]+)*";
      }
      return;
    }
    re += (i === 0 || (i === 1 && leadingStars) ? "" : "/") + segmentRegex(seg);
  });
  return new RegExp(`^${re}$`, "i");
}

/** True when `path` or any ancestor folder matches a `layout.hidden` pattern (mirrors src/vault/layout.ts `within`). */
export function isHiddenPath(path: string, hidden: readonly string[] | undefined | null): boolean {
  if (!path || !hidden?.length) return false;
  const compiled = hidden.map(patternRegex).filter((r): r is RegExp => r !== null);
  if (!compiled.length) return false;
  const parts = path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  for (let i = parts.length; i > 0; i--) {
    const prefix = parts.slice(0, i).join("/");
    if (compiled.some((re) => re.test(prefix))) return true;
  }
  return false;
}

// ------------------------------------------------------------------ helpers

function normPath(p: string | undefined): string {
  return (p ?? "").replace(/^\/+|\/+$/g, "");
}

function isSafeRelPath(path: string): boolean {
  if (!path || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && !seg.startsWith("."));
}

function isWithinFolder(path: string, folder: string): boolean {
  return Boolean(folder) && (path === folder || path.startsWith(`${folder}/`));
}

function botHomeFolder(bot: Pick<BotStatus, "kind" | "path">): string {
  const clean = normPath(bot.path);
  if (!clean || bot.kind === "vault") return "";
  return bot.kind === "page" ? clean.replace(NOTE_EXT, "") : clean;
}

function isValidAppFront(appRoot: string, front: string): boolean {
  return isSafeRelPath(front) && front.startsWith(`${appRoot}/`) && APP_ENTRY_EXT.test(front);
}

function findTreePath(root: TreeNode | null | undefined, path: string): TreeNode | undefined {
  if (!root || !path) return undefined;
  if (root.path === path) return root;
  let cur: TreeNode = root;
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    const target = parts.slice(0, i + 1).join("/");
    const next = cur.children?.find((c) => c.path === target);
    if (!next) return undefined;
    cur = next;
  }
  return cur;
}

function parentDirOf(path: string): string {
  const clean = normPath(path);
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : "";
}

function formatLocation(folder: string): string {
  return folder ? folder.split("/").join(" / ") : ROOT_GROUP;
}

function deriveSpaceRoot(bot: BotStatus, entry: string): string {
  if (bot.space?.root) return normPath(bot.space.root);
  if (entry) return parentDirOf(entry);
  return "";
}

function spaceTitle(bot: BotStatus, root: string): string {
  const name = cleanOneLine(bot.name);
  if (name) return name;
  const fromPath = normPath(bot.path).split("/").pop()?.replace(NOTE_EXT, "");
  if (fromPath) return fromPath;
  return normPath(root).split("/").pop() || "Space";
}

function computeHealth(
  bot: BotStatus,
  ok: boolean,
  problems: number,
  stale: number,
): { health: SpaceHealth; stateLabel: string } {
  if (bot.archived) return { health: "archived", stateLabel: "Archived" };
  if (!ok || problems > 0) {
    const n = Math.max(1, problems);
    return { health: "problem", stateLabel: n === 1 ? "1 problem" : `${n} problems` };
  }
  if (bot.state === "working") return { health: "working", stateLabel: "Working" };
  if (stale > 0) {
    return { health: "stale", stateLabel: stale === 1 ? "1 to update" : `${stale} to update` };
  }
  if (bot.paused || bot.state === "paused") return { health: "paused", stateLabel: "Paused" };
  return { health: "ready", stateLabel: "" };
}

function hasAgentNeeds(bot: BotStatus): boolean {
  if (bot.archived) return false;
  return (bot.open_asks ?? 0) > 0 || bot.state === "waiting" || Boolean(bot.needs_review) || Boolean(bot.last_error);
}

function timestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : 0;
}

function shortcutTier(item: SpaceItem): number {
  if (!item.ok || item.problems > 0) return 0;
  if (item.working || item.agentNeeds) return 1;
  if (item.recentIndex < Number.POSITIVE_INFINITY) return 2;
  if (item.stale > 0) return 3;
  if (!item.paused) return 4;
  return 5;
}

function compareSpacePriority(a: SpaceItem, b: SpaceItem): number {
  const ta = shortcutTier(a);
  const tb = shortcutTier(b);
  if (ta !== tb) return ta - tb;
  if (ta === 0 && a.problems !== b.problems) return b.problems - a.problems;
  if (a.recentIndex !== b.recentIndex) return a.recentIndex - b.recentIndex;
  if (a.stale !== b.stale) return b.stale - a.stale;
  const timeA = Math.max(timestampMs(a.builtAt), timestampMs(a.bot.last_active));
  const timeB = Math.max(timestampMs(b.builtAt), timestampMs(b.bot.last_active));
  if (timeA !== timeB) return timeB - timeA;
  if (a.groupIndex !== b.groupIndex) return a.groupIndex - b.groupIndex;
  return a.title.localeCompare(b.title) || a.entry.localeCompare(b.entry);
}

function compareWithinGroup(a: SpaceItem, b: SpaceItem): number {
  const rank = (s: SpaceItem): number =>
    !s.ok || s.problems > 0 ? 0
      : s.working ? 1
        : s.stale > 0 ? 2
          : s.paused ? 4
            : 3;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0 && a.problems !== b.problems) return b.problems - a.problems;
  if (ra === 2 && a.stale !== b.stale) return b.stale - a.stale;
  if (a.recentIndex !== b.recentIndex) return a.recentIndex - b.recentIndex;
  return a.title.localeCompare(b.title) || a.parentPath.localeCompare(b.parentPath) || a.entry.localeCompare(b.entry);
}

// ------------------------------------------------------------------ inventory

/**
 * Build the complete Spaces inventory from readable bots, fresh Today space checks,
 * front-page map, vault layout, and recent visits.
 */
export function collectSpaces(input: CollectSpacesInput): SpacesInventory {
  const bots = input.bots ?? [];
  const fronts = input.fronts ?? {};
  const layoutAgents = input.layout?.agents ?? [];
  const hidden = input.layout?.hidden ?? [];
  const recentMap = new Map<string, number>();
  (input.recent ?? []).forEach((p, idx) => {
    const clean = normPath(p);
    if (clean && !recentMap.has(clean)) recentMap.set(clean, idx);
  });

  const freshByBot = new Map<string, TodaySpace>();
  for (const sp of input.todaySpaces ?? []) {
    if (sp?.bot_id && !freshByBot.has(sp.bot_id)) freshByBot.set(sp.bot_id, sp);
  }

  const orderedGroups = groupOrder(bots.filter((b) => !b.archived && (b.space || freshByBot.has(b.id))), layoutAgents);
  const groupIndexMap = new Map<string, number>();
  orderedGroups.forEach((g, i) => groupIndexMap.set(g, i));

  const spaceRoots = new Set<string>();
  const active: SpaceItem[] = [];
  const archived: SpaceItem[] = [];

  for (const bot of bots) {
    if (bot.kind === "vault") continue;
    const fresh = freshByBot.get(bot.id);
    if (!bot.space && !fresh) continue;

    const rawRoot = normPath(bot.space?.root) || deriveSpaceRoot(bot, normPath(fresh?.entry));
    const entry = normPath(fresh?.entry)
      || normPath(bot.space?.entry)
      || (rawRoot ? normPath(fronts[rawRoot]) : "")
      || (rawRoot ? `${rawRoot}/index.html` : "");
    if (!entry || !isSafeRelPath(entry)) continue;
    const root = rawRoot || parentDirOf(entry);
    if (root && !isSafeRelPath(root)) continue;
    if (root) spaceRoots.add(root);

    // Respect vault layout hidden paths even if stale client state still references a bot.
    if (
      isHiddenPath(bot.path, hidden)
      || isHiddenPath(root, hidden)
      || isHiddenPath(entry, hidden)
    ) {
      continue;
    }

    const problems = Math.max(0, Number(fresh?.problems ?? bot.space?.problems ?? 0) || 0);
    const ok = (fresh?.ok ?? bot.space?.ok ?? true) !== false && problems === 0;
    const stale = Math.max(0, Number(fresh?.stale ?? bot.space?.stale ?? 0) || 0);
    const status = cleanOneLine(fresh?.status ?? bot.space?.status);
    const builtAt = fresh?.built_at ?? bot.space?.built_at;

    const effectiveBot: BotStatus = {
      ...bot,
      space: {
        root,
        entry,
        ...(bot.space ?? {}),
        ok,
        problems,
        stale,
        ...(status ? { status } : {}),
        ...(builtAt ? { built_at: builtAt } : {}),
      },
    };

    const folderGroup = agentGroup(bot);
    const group = folderGroup ?? ROOT_GROUP;
    const parentPath = parentDirOf(bot.path);
    const subPath = folderGroup && parentPath.startsWith(`${folderGroup}/`)
      ? parentPath.slice(folderGroup.length + 1)
      : "";
    const { health, stateLabel } = computeHealth(effectiveBot, ok, problems, stale);
    const recentIndex = recentMap.get(entry) ?? Number.POSITIVE_INFINITY;

    const item: SpaceItem = {
      botId: bot.id,
      bot: effectiveBot,
      title: spaceTitle(bot, root),
      group,
      hasFolderGroup: folderGroup !== null,
      parentPath,
      subPath,
      locationLabel: formatLocation(parentPath),
      disambiguator: "",
      root,
      entry,
      ok,
      problems,
      stale,
      status,
      ...(builtAt ? { builtAt } : {}),
      archived: Boolean(bot.archived),
      paused: Boolean(bot.paused || bot.state === "paused"),
      working: !bot.archived && bot.state === "working",
      agentNeeds: hasAgentNeeds(effectiveBot),
      health,
      stateLabel,
      recentIndex,
      groupIndex: folderGroup !== null ? (groupIndexMap.get(folderGroup) ?? orderedGroups.length) : orderedGroups.length + 1,
    };

    if (item.archived) archived.push(item);
    else active.push(item);
  }

  // Disambiguate colliding titles across all visible spaces using shortest folder suffixes.
  const allItems = [...active, ...archived];
  const disamb = disambiguators(allItems.map((it) => ({ title: it.title, folder: it.parentPath })));
  allItems.forEach((it, idx) => {
    it.disambiguator = disamb[idx] ?? "";
  });

  active.sort(compareSpacePriority);
  archived.sort((a, b) => a.title.localeCompare(b.title) || a.parentPath.localeCompare(b.parentPath));

  // Build ordered group summaries from active spaces.
  const byGroup = new Map<string, SpaceGroupSummary>();
  const ensureGroup = (name: string): SpaceGroupSummary => {
    let g = byGroup.get(name);
    if (!g) {
      g = { name, count: 0, problemCount: 0, staleCount: 0, workingCount: 0 };
      byGroup.set(name, g);
    }
    return g;
  };
  for (const item of active) {
    const g = ensureGroup(item.group);
    g.count += 1;
    if (!item.ok || item.problems > 0) g.problemCount += 1;
    if (item.stale > 0) g.staleCount += 1;
    if (item.working) g.workingCount += 1;
  }

  const groups: SpaceGroupSummary[] = [];
  for (const name of orderedGroups) {
    const g = byGroup.get(name);
    if (g) {
      groups.push(g);
      byGroup.delete(name);
    }
  }
  const rootGroup = byGroup.get(ROOT_GROUP);
  byGroup.delete(ROOT_GROUP);
  for (const extra of [...byGroup.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    groups.push(extra);
  }
  if (rootGroup) groups.push(rootGroup);

  const totals: SpacesTotals = {
    total: active.length,
    problems: active.filter((i) => !i.ok || i.problems > 0).length,
    stale: active.filter((i) => i.ok && i.problems === 0 && i.stale > 0).length,
    working: active.filter((i) => i.working).length,
    archived: archived.length,
  };

  return { active, archived, groups, spaceRoots, totals };
}

/**
 * Filter `store.apps` down to ordinary non-space app dashboards so `buildComingCard`
 * and the Spaces library's Dashboards section never duplicate Spaces, never expose
 * hidden/archived/unreadable/unavailable apps, and keep standalone apps functional.
 */
export function ordinaryApps(
  apps: readonly string[] | null | undefined,
  bots: readonly BotStatus[],
  opts: OrdinaryAppsOptions = {},
): string[] {
  if (!apps?.length) return [];
  const hidden = opts.layout?.hidden ?? [];
  const pausedPatterns = [
    ...(opts.layout?.paused ?? []),
    ...(opts.layout?.archive ? [opts.layout.archive] : []),
  ];
  const hasFronts = opts.fronts !== undefined && opts.fronts !== null;
  const fronts = opts.fronts ?? {};
  const tree = opts.tree ?? null;
  const owners = opts.owners ?? null;

  const readableBotIds = new Set<string>();
  const spaceRoots = new Set<string>();
  const spaceEntries = new Set<string>();
  const blockedHomes: string[] = [];

  for (const bot of bots) {
    readableBotIds.add(bot.id);
    if (bot.space?.root) {
      const r = normPath(bot.space.root);
      if (r) spaceRoots.add(r);
    } else if (bot.space?.entry) {
      const r = parentDirOf(bot.space.entry);
      if (r) spaceRoots.add(r);
    }
    if (bot.space?.entry) {
      const e = normPath(bot.space.entry);
      if (e) spaceEntries.add(e);
    }
    if (bot.archived || isHiddenPath(bot.path, hidden)) {
      const home = botHomeFolder(bot);
      if (home) blockedHomes.push(home);
    }
  }
  for (const sp of opts.todaySpaces ?? []) {
    if (sp?.entry) {
      const e = normPath(sp.entry);
      if (e) {
        spaceEntries.add(e);
        const r = parentDirOf(e);
        if (r) spaceRoots.add(r);
      }
    }
  }
  for (const spRoot of opts.spaceApps ?? []) {
    const r = normPath(spRoot);
    if (r) spaceRoots.add(r);
  }

  const unreadableOwnerHomes: string[] = [];
  if (owners) {
    for (const [rawPath, ownerBotId] of Object.entries(owners)) {
      if (!ownerBotId || readableBotIds.has(ownerBotId)) continue;
      const cleanOwner = normPath(rawPath);
      if (!cleanOwner) continue;
      unreadableOwnerHomes.push(cleanOwner);
      const stripped = cleanOwner.replace(NOTE_EXT, "");
      if (stripped && stripped !== cleanOwner) unreadableOwnerHomes.push(stripped);
    }
  }

  const spaceRootList = [...spaceRoots];
  const spaceEntryList = [...spaceEntries];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of apps) {
    const clean = normPath(raw);
    if (!isSafeRelPath(clean) || seen.has(clean)) continue;
    if (spaceRoots.has(clean)) continue;
    if (spaceRootList.some((r) => isWithinFolder(clean, r))) continue;
    if (spaceEntryList.some((e) => e === clean || e.startsWith(`${clean}/`))) continue;

    const front = normPath(fronts[clean] ?? fronts[raw]);
    if (hasFronts && !isValidAppFront(clean, front)) continue;
    if (front && !isValidAppFront(clean, front)) continue;
    if (front && spaceEntries.has(front)) continue;

    const effectiveEntry = front || `${clean}/index.html`;
    if (isHiddenPath(clean, hidden) || isHiddenPath(effectiveEntry, hidden)) continue;
    if (pausedPatterns.length && (isHiddenPath(clean, pausedPatterns) || isHiddenPath(effectiveEntry, pausedPatterns))) {
      continue;
    }
    if (blockedHomes.some((h) => isWithinFolder(clean, h))) continue;
    if (unreadableOwnerHomes.some((h) => isWithinFolder(clean, h))) continue;

    if (tree) {
      const dirNode = findTreePath(tree, clean);
      if (!dirNode || dirNode.type !== "dir") continue;
      const entryNode = findTreePath(tree, effectiveEntry);
      if (!entryNode || entryNode.type !== "file") continue;
    }

    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Build searchable standalone dashboard items from `ordinaryApps(...)` using each
 * app's folder name and verified `fronts` entry. Never counts dashboards as Spaces.
 */
export function collectOrdinaryDashboards(input: CollectDashboardsInput): DashboardItem[] {
  const fronts = input.fronts ?? {};
  const roots = ordinaryApps(input.apps, input.bots ?? [], {
    todaySpaces: input.todaySpaces,
    fronts,
    layout: input.layout,
    owners: input.owners,
    tree: input.tree,
    spaceApps: input.spaceApps,
  });
  if (!roots.length) return [];

  const recentMap = new Map<string, number>();
  (input.recent ?? []).forEach((p, idx) => {
    const clean = normPath(p);
    if (clean && !recentMap.has(clean)) recentMap.set(clean, idx);
  });

  const items: DashboardItem[] = [];
  for (const root of roots) {
    const entry = normPath(fronts[root]);
    if (!isValidAppFront(root, entry)) continue;
    const entryRel = entry.startsWith(`${root}/`) ? entry.slice(root.length + 1) : entry;
    const title = root.split("/").pop() || root;
    const parentPath = parentDirOf(root);
    items.push({
      root,
      title,
      entry,
      entryRel,
      parentPath,
      locationLabel: formatLocation(parentPath),
      disambiguator: "",
      recentIndex: recentMap.get(entry) ?? Number.POSITIVE_INFINITY,
    });
  }

  const disamb = disambiguators(items.map((it) => ({ title: it.title, folder: it.parentPath })));
  items.forEach((it, idx) => {
    it.disambiguator = disamb[idx] ?? "";
  });

  items.sort((a, b) =>
    a.recentIndex - b.recentIndex
    || a.title.localeCompare(b.title)
    || a.parentPath.localeCompare(b.parentPath)
    || a.entry.localeCompare(b.entry));

  return items;
}

/** Pick up to 4 (default) most meaningful active spaces for Home. */
export function selectHomeSpaces(inventory: SpacesInventory, max = 4): SpaceItem[] {
  const limit = Math.max(1, Math.min(4, Math.floor(max)));
  return inventory.active.slice(0, limit);
}

/** Concise truthful health summary line, or "" when everything is steady. */
export function formatSpacesSummary(totals: SpacesTotals): string {
  const parts: string[] = [];
  if (totals.problems > 0) parts.push(totals.problems === 1 ? "1 needs attention" : `${totals.problems} need attention`);
  if (totals.working > 0) parts.push(`${totals.working} working`);
  if (totals.stale > 0) parts.push(totals.stale === 1 ? "1 to update" : `${totals.stale} to update`);
  return parts.join(" · ");
}

// ------------------------------------------------------------------ search & filtering

function spaceMatchTier(item: SpaceItem, query: string): number | null {
  const q = fold(query);
  if (!q) return 0;
  const title = fold(item.title);
  if (title === q) return 0;
  if (title.startsWith(q)) return 1;
  const titleWords = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (titleWords.some((w, idx) => idx > 0 && w.startsWith(q)) || title.includes(` ${q}`)) return 2;
  if (title.includes(q)) return 3;

  // Match against location/group/path (including multi-word queries across title + path).
  const loc = fold(`${item.parentPath} ${item.group} ${item.root}`);
  const fullPath = fold(item.parentPath ? `${item.parentPath}/${item.title}` : item.title);
  if (q.includes("/") ? fullPath.includes(q) : loc.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))) return 4;
  if (loc.includes(q)) return 4;

  // Multi-term AND match across title, location, status, and state label.
  const statusFold = fold(`${item.status} ${item.stateLabel} ${item.health}`);
  const terms = q.split(" ").filter(Boolean);
  if (terms.length > 1) {
    const haystack = `${title} ${loc} ${statusFold}`;
    if (terms.every((t) => haystack.includes(t))) return 5;
  }
  if (statusFold.includes(q)) return 5;

  // Subsequence fallback on title for 3+ character compact queries.
  if (q.length >= 3 && !q.includes(" ")) {
    let i = 0;
    for (const ch of title) if (ch === q[i]) i++;
    if (i === q.length) return 6;
  }
  return null;
}

function matchesStateFilter(item: SpaceItem, filter: SpacesStateFilter): boolean {
  if (filter === "attention") return !item.ok || item.problems > 0 || item.agentNeeds;
  if (filter === "stale") return item.stale > 0;
  return true;
}

/**
 * Filter, rank, and group spaces for the "All spaces" sheet/dialog.
 * Preserves layout group ordering when browsing, and ranks by match quality when searching.
 */
export function filterSpaces(inventory: SpacesInventory, opts: SpacesFilterQuery = {}): FilteredSpaces {
  const query = (opts.query ?? "").trim();
  const isSearching = query.length > 0;
  const group = opts.group && inventory.groups.some((g) => g.name === opts.group) ? opts.group : null;
  const filter: SpacesStateFilter = opts.filter === "attention" || opts.filter === "stale" ? opts.filter : "all";
  const hasFilters = isSearching || group !== null || filter !== "all";

  const rankItems = (list: readonly SpaceItem[]): SpaceItem[] => {
    const scored: { item: SpaceItem; tier: number }[] = [];
    for (const item of list) {
      if (group && item.group !== group) continue;
      if (!matchesStateFilter(item, filter)) continue;
      const tier = isSearching ? spaceMatchTier(item, query) : 0;
      if (tier === null) continue;
      scored.push({ item, tier });
    }
    if (isSearching) {
      scored.sort((a, b) =>
        a.tier - b.tier
        || compareSpacePriority(a.item, b.item)
        || a.item.title.length - b.item.title.length);
    } else {
      scored.sort((a, b) => compareWithinGroup(a.item, b.item));
    }
    return scored.map((s) => s.item);
  };

  const active = rankItems(inventory.active);
  const archived = filter === "all" && !group
    ? (isSearching ? rankItems(inventory.archived) : [...inventory.archived])
    : [];

  const grouped: { name: string; items: SpaceItem[] }[] = [];
  if (!isSearching && !group && inventory.groups.length > 1) {
    const buckets = new Map<string, SpaceItem[]>();
    for (const item of active) {
      let arr = buckets.get(item.group);
      if (!arr) {
        arr = [];
        buckets.set(item.group, arr);
      }
      arr.push(item);
    }
    for (const g of inventory.groups) {
      const items = buckets.get(g.name);
      if (items?.length) grouped.push({ name: g.name, items });
    }
  } else if (active.length) {
    grouped.push({ name: group ?? "", items: active });
  }

  return {
    active,
    archived,
    grouped,
    totalActive: inventory.active.length,
    hasFilters,
    isSearching,
  };
}

function dashboardMatchTier(item: DashboardItem, query: string): number | null {
  const q = fold(query);
  if (!q) return 0;
  const title = fold(item.title);
  if (title === q) return 0;
  if (title.startsWith(q)) return 1;
  const titleWords = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (titleWords.some((w, idx) => idx > 0 && w.startsWith(q)) || title.includes(` ${q}`)) return 2;
  if (title.includes(q)) return 3;

  const loc = fold(`${item.parentPath} ${item.root} ${item.entryRel}`);
  const fullPath = fold(item.root);
  if (q.includes("/")
    ? fullPath.includes(q) || fold(item.entry).includes(q)
    : loc.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))) {
    return 4;
  }
  if (loc.includes(q)) return 4;

  const meta = `${title} ${loc} dashboard dashboards`;
  const terms = q.split(" ").filter(Boolean);
  if (terms.length > 1 && terms.every((t) => meta.includes(t))) return 5;
  if (q === "dashboard" || q === "dashboards") return 5;

  if (q.length >= 3 && !q.includes(" ")) {
    let i = 0;
    for (const ch of title) if (ch === q[i]) i++;
    if (i === q.length) return 6;
  }
  return null;
}

/** Search and rank ordinary non-space dashboards by folder name, path, and entry file. */
export function filterDashboards(dashboards: readonly DashboardItem[], query = ""): DashboardItem[] {
  const trimmed = query.trim();
  if (!trimmed) return [...dashboards];
  const scored: { item: DashboardItem; tier: number }[] = [];
  for (const item of dashboards) {
    const tier = dashboardMatchTier(item, trimmed);
    if (tier !== null) scored.push({ item, tier });
  }
  scored.sort((a, b) =>
    a.tier - b.tier
    || a.item.recentIndex - b.item.recentIndex
    || a.item.title.length - b.item.title.length
    || a.item.title.localeCompare(b.item.title)
    || a.item.entry.localeCompare(b.item.entry));
  return scored.map((s) => s.item);
}
