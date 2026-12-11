/** Pure functions for agent status lines, ordering and Home summaries (SPEC S3.2, S4.1). */
import type { BotStatus, LiveThreadUpdate, PageData, Route, SourceRow, TreeNode } from "../types.ts";
import type { DuoMode } from "./duo.ts";
import { ago } from "./time.ts";

export type AgentTone = "attention" | "error" | "working" | "unread" | "";

const DAY_MS = 24 * 60 * 60 * 1000;
const NEEDS_KEYS = [
  "asks",
  "replies",
  "waiting",
  "failures",
  "notes",
  "review",
  "outside_scope",
  "lost",
  "spaces",
  "invalid",
] as const;

function classify(
  bot: BotStatus,
  activity?: string,
  now = Date.now(),
): { row: number; text: string; tone: AgentTone; quiet: boolean } {
  if (bot.state === "waiting") {
    return { row: 1, text: "Waiting for your approval", tone: "attention", quiet: false };
  }
  if ((bot.open_asks ?? 0) > 0) {
    return {
      row: 1,
      text: bot.ask_question ? `Asks you: ${bot.ask_question}` : "Waiting for your answer",
      tone: "attention",
      quiet: false,
    };
  }
  if (bot.needs_review) {
    return { row: 2, text: "Review its new definition", tone: "attention", quiet: false };
  }
  if (bot.last_error) {
    return { row: 3, text: "Last run failed", tone: "error", quiet: false };
  }
  if (bot.state === "working") {
    const act = cleanOneLine(activity ?? bot.activity);
    const text = act ? `Working: ${act}` : "Working…";
    return { row: 4, text, tone: "working", quiet: false };
  }
  if (bot.unread > 0) {
    const text = bot.last_line
      ? bot.last_line
      : bot.unread === 1
        ? "1 new reply"
        : `${bot.unread} new replies`;
    return { row: 5, text, tone: "unread", quiet: false };
  }
  if (bot.last_line && bot.last_active) {
    const t = Date.parse(bot.last_active);
    if (Number.isFinite(t) && now - t <= DAY_MS) {
      return { row: 6, text: `${bot.last_line} · ${ago(bot.last_active, now)}`, tone: "", quiet: false };
    }
  }
  if (bot.next_run) {
    const time = new Date(bot.next_run.at).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
    return { row: 7, text: `Next run ${time} · ${bot.next_run.label}`, tone: "", quiet: false };
  }
  return { row: 8, text: "", tone: "", quiet: true };
}

export function agentLine(
  bot: BotStatus,
  activity?: string,
  now = Date.now(),
): { text: string; tone: AgentTone; quiet: boolean } {
  const { text, tone, quiet } = classify(bot, activity, now);
  return { text, tone, quiet };
}

/** Keep the latest step per working conversation so clearing one can reveal another. */
export function applyBotActivity(bot: BotStatus, event: LiveThreadUpdate): BotStatus {
  if (bot.id !== event.bot_id || bot.archived || bot.paused) return bot;
  const before = bot.active_threads ?? [];
  const known = before.find((thread) => thread.thread_id === event.thread_id);
  const threads = before.filter((thread) => thread.thread_id !== event.thread_id);
  if ("activity" in event) {
    if ((known?.activity ?? null) === event.activity) return bot;
    threads.push({ thread_id: event.thread_id, state: "working", activity: event.activity ?? undefined });
  } else {
    const { state, archived } = event;
    const active = !archived && (state === "working" || state === "waiting");
    if (active && known?.state === state) return bot;
    if (!active && !known) return bot;
    if (active) threads.unshift({ thread_id: event.thread_id, state });
  }
  return {
    ...bot,
    activity: threads.findLast((thread) => thread.activity)?.activity,
    active_threads: threads.length ? threads : undefined,
    state: threads.some((thread) => thread.state === "working") ? "working" : threads.length ? "waiting" : "idle",
  };
}

export function groupAgents(
  bots: BotStatus[],
  activity: Record<string, string>,
  now = Date.now(),
): { active: BotStatus[]; quiet: BotStatus[]; archived: BotStatus[] } {
  const activeEntries: { bot: BotStatus; row: number }[] = [];
  const quiet: BotStatus[] = [];
  const archived: BotStatus[] = [];

  for (const bot of bots) {
    if (bot.archived) {
      archived.push(bot);
      continue;
    }
    const info = classify(bot, activity[bot.id], now);
    if (info.quiet) {
      quiet.push(bot);
    } else {
      activeEntries.push({ bot, row: info.row });
    }
  }

  activeEntries.sort((a, b) => {
    if (a.row !== b.row) return a.row - b.row;
    const ta = a.bot.last_active ? Date.parse(a.bot.last_active) : Number.NaN;
    const tb = b.bot.last_active ? Date.parse(b.bot.last_active) : Number.NaN;
    const aHas = Number.isFinite(ta);
    const bHas = Number.isFinite(tb);
    if (aHas && bHas && ta !== tb) return tb - ta;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return a.bot.name.localeCompare(b.bot.name);
  });

  quiet.sort((a, b) => a.name.localeCompare(b.name));
  archived.sort((a, b) => a.name.localeCompare(b.name));

  return {
    active: activeEntries.map((e) => e.bot),
    quiet,
    archived,
  };
}

export function needsCount(today: any): number {
  const n = today?.needs_you;
  if (!n || typeof n !== "object") return 0;
  let total = 0;
  for (const k of NEEDS_KEYS) {
    const list = n[k];
    if (Array.isArray(list)) total += list.length;
  }
  return total;
}

/**
 * Whether an agent waits for the owner on the Team tab (LAYOUT.md C14.3):
 * an open question, an approval, a review, or a failed run; archived agents are never counted.
 */
export function agentNeedsYou(
  bot: Pick<BotStatus, "archived" | "state" | "open_asks" | "needs_review" | "last_error">,
): boolean {
  if (bot.archived) return false;
  return (bot.open_asks ?? 0) > 0 || bot.state === "waiting" || Boolean(bot.needs_review) || Boolean(bot.last_error);
}

/** Count of non-archived agents that wait for the owner ("Needs you N" chip, C14.3). */
export function needsYouAgentCount(
  bots: readonly Pick<BotStatus, "archived" | "state" | "open_asks" | "needs_review" | "last_error">[],
): number {
  let n = 0;
  for (const bot of bots) {
    if (agentNeedsYou(bot)) n++;
  }
  return n;
}

/**
 * Order of non-archived agents in the phone New sheet's "Send to" picker (LAYOUT.md C14.4):
 * the vault's agent first, then the others by their latest activity (newest first), tie-broken by name.
 */
export function sendToOrder(bots: readonly BotStatus[]): BotStatus[] {
  const live = bots.filter((b) => !b.archived);
  return live.sort((a, b) => {
    const aVault = a.kind === "vault" ? 0 : 1;
    const bVault = b.kind === "vault" ? 0 : 1;
    if (aVault !== bVault) return aVault - bVault;
    const ta = a.last_active ? Date.parse(a.last_active) : Number.NaN;
    const tb = b.last_active ? Date.parse(b.last_active) : Number.NaN;
    const aHas = Number.isFinite(ta);
    const bHas = Number.isFinite(tb);
    if (aHas && bHas && ta !== tb) return tb - ta;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Reconcile an open New sheet's "Send to" order against a live bots update (LAYOUT.md C14.4):
 * - Existing non-archived agents keep the exact order taken when the sheet opened.
 * - Newly appeared non-archived agents are appended at the end (in sendToOrder order).
 * - Archived or removed agents leave; if the chosen one left, choose the vault's agent (or first).
 * - Otherwise the chosen agent never changes.
 */
export function reconcileSendToOrder(
  currentIds: readonly string[],
  incomingBots: readonly BotStatus[],
  selectedId: string,
): { order: BotStatus[]; selectedId: string | null } {
  const fresh = sendToOrder(incomingBots);
  const byId = new Map<string, BotStatus>();
  for (const bot of fresh) byId.set(bot.id, bot);

  const kept: BotStatus[] = [];
  const seen = new Set<string>();
  for (const id of currentIds) {
    const bot = byId.get(id);
    if (bot && !seen.has(id)) {
      kept.push(bot);
      seen.add(id);
    }
  }
  for (const bot of fresh) {
    if (!seen.has(bot.id)) {
      kept.push(bot);
      seen.add(bot.id);
    }
  }

  if (!kept.length) {
    return { order: [], selectedId: null };
  }
  const nextSelectedId = kept.some((b) => b.id === selectedId)
    ? selectedId
    : (kept.find((b) => b.kind === "vault")?.id ?? kept[0]!.id);
  return { order: kept, selectedId: nextSelectedId };
}

export function homeHeadline(needs: number): string {
  if (needs <= 0) return "All quiet";
  if (needs === 1) return "1 thing needs you";
  return `${needs} things need you`;
}

/** Accessible label for the cover column's needs-you face (LAYOUT.md C11.3). */
export function coverNeedsLabel(name: string, count: number): string {
  if (count <= 1) return `${name} needs you`;
  return `${name} and ${count - 1} more need you`;
}

export type CoverCapsuleMetrics = {
  actionSize: number;
  actionGap: number;
  minGap: number;
  placeSize: number;
  capsuleGap: number;
  capsulePadY: number;
};

export type CoverCapsuleOptions = {
  maxPlaces?: number;
  minPlaces?: number;
  allowZero?: boolean;
};

/**
 * Number of places that fit in the cover column's bottom capsule between top and bottom
 * clearances without scrolling (LAYOUT.md C11.3, C13.5). All sizes come from the live styles
 * at run time. When `allowZero` is true (while marking) and even `minPlaces` (2) does not fit,
 * returns 0 so the capsule is omitted rather than crossing a clearance.
 */
export function coverCapsuleCount(
  columnHeight: number,
  topClear: number,
  bottomClear: number,
  actionCount: number,
  metrics: CoverCapsuleMetrics,
  opts: CoverCapsuleOptions = {},
): number {
  const maxPlaces = opts.maxPlaces ?? 4;
  const minPlaces = opts.minPlaces ?? 2;
  const allowZero = opts.allowZero ?? false;
  const actionsH = actionCount > 0
    ? actionCount * metrics.actionSize + (actionCount - 1) * metrics.actionGap
    : 0;
  const minGap = actionCount > 0 ? metrics.minGap : 0;
  const budget = columnHeight - topClear - bottomClear - actionsH - minGap;
  for (let n = maxPlaces; n >= minPlaces; n--) {
    const capsuleH = n * metrics.placeSize + Math.max(0, n - 1) * metrics.capsuleGap + metrics.capsulePadY;
    if (capsuleH <= budget) return n;
  }
  return allowZero ? 0 : minPlaces;
}

export function homeSubline(counts: { working: number; changes: number; agents: number }): string {
  const parts: string[] = [];
  if (counts.working > 0) {
    parts.push(counts.working === 1 ? "1 agent working" : `${counts.working} agents working`);
  }
  if (counts.changes > 0) {
    parts.push(
      counts.changes === 1
        ? "1 page changed since you looked"
        : `${counts.changes} pages changed since you looked`,
    );
  }
  if (parts.length > 0) return parts.join(" · ");
  return counts.agents === 1
    ? "1 agent is looking after your vault."
    : `${counts.agents} agents are looking after your vault.`;
}

export function agentGroup(bot: Pick<BotStatus, "kind" | "path">): string | null {
  if (bot.kind === "vault" || !bot.path) return null;
  const parts = bot.path.split("/");
  return parts.length >= 2 && parts[0] ? parts[0] : null;
}

export function groupOrder(
  bots: Pick<BotStatus, "kind" | "path">[],
  layoutAgents: string[],
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  for (const pattern of layoutAgents) {
    const parts = pattern.split("/");
    if (parts.length < 2) continue;
    const first = parts[0]!;
    if (!first || first.includes("*")) continue;
    if (!seen.has(first)) {
      seen.add(first);
      ordered.push(first);
    }
  }

  const extra: string[] = [];
  for (const bot of bots) {
    const group = agentGroup(bot);
    if (group && !seen.has(group)) {
      seen.add(group);
      extra.push(group);
    }
  }
  extra.sort((a, b) => a.localeCompare(b));
  return [...ordered, ...extra];
}

export type CrewPose = "needs" | "working" | "replied" | "quiet";
export type CrewShape = "cube" | "ball" | "arch" | "pebble";

const GROUP_SHAPES: readonly CrewShape[] = ["cube", "ball", "arch"];

export function crewPose(
  bot: Pick<BotStatus, "state" | "needs_review" | "last_error" | "unread" | "open_asks">,
): CrewPose {
  if (bot.state === "waiting" || (bot.open_asks ?? 0) > 0 || bot.needs_review || Boolean(bot.last_error)) {
    return "needs";
  }
  if (bot.state === "working") {
    return "working";
  }
  if (bot.unread > 0) {
    return "replied";
  }
  return "quiet";
}

export function crewShape(
  bot: Pick<BotStatus, "kind" | "path">,
  groups: string[],
): CrewShape {
  const group = agentGroup(bot);
  if (!group) return "pebble";
  const index = groups.indexOf(group);
  if (index < 0) return "pebble";
  return GROUP_SHAPES[index % 3] ?? "pebble";
}

export type SpaceLevel = "space" | "notes" | "sources";

/** Which of the three levels (Space, Notes, Sources) applies to the current route/page (SPACES.md P2). */
export function levelFor(
  route: Route,
  page: Pick<PageData, "path" | "owner"> | null | undefined,
  bots: BotStatus[],
): { bot: BotStatus; level: SpaceLevel } | null {
  if (route.view === "sources") {
    const bot = bots.find((b) => b.id === route.bot);
    return bot?.space ? { bot, level: "sources" } : null;
  }
  if (route.view === "page" && page && page.path === route.path) {
    const bot = bots.find((b) => b.id === page.owner);
    if (!bot?.space) return null;
    const inside = page.path === bot.space.root || page.path.startsWith(`${bot.space.root}/`);
    return { bot, level: inside ? "space" : "notes" };
  }
  return null;
}

export const PAGE_EXT = /\.(md|markdown|org|html?)$/i;
export const NOTE_EXT = /\.(md|markdown|org)$/i;

/** Remove a trailing page/note extension (`.md`, `.markdown`, `.org`, `.html`, `.htm`). */
export function stripPageExt(name: string): string {
  return name.replace(PAGE_EXT, "");
}

/** Resolve the owning agent id for a vault path from direct owners, deepest matching folder or page-companion ancestor, or the vault fallback. */
export function ownerOfPath(
  path: string,
  owners: Record<string, string>,
  bots: Pick<BotStatus, "id" | "kind">[],
): string | undefined {
  if (owners[path]) return owners[path];
  const companions = new Map<string, string>();
  for (const [p, id] of Object.entries(owners)) {
    if (NOTE_EXT.test(p)) companions.set(p.replace(NOTE_EXT, ""), id);
  }
  const parts = path.split("/");
  for (let i = parts.length - 1; i > 0; i--) {
    const prefix = parts.slice(0, i).join("/");
    const id = owners[prefix] ?? companions.get(prefix);
    if (id) return id;
  }
  return bots.find((b) => b.kind === "vault")?.id;
}

/** Folder prefix owned by an agent: its folder path, a page agent's companion folder stem, or "" for the vault. */
export function agentScopeDir(bot: Pick<BotStatus, "kind" | "path">): string {
  if (bot.kind === "vault" || !bot.path) return "";
  return bot.kind === "page" ? bot.path.replace(NOTE_EXT, "") : bot.path;
}

export type AgentTreeNode<T extends Pick<BotStatus, "id" | "kind" | "path"> = BotStatus> = {
  bot: T;
  children: AgentTreeNode<T>[];
  depth: number;
};

/**
 * Nest agents whose paths live under another agent's folder (or page-agent companion folder),
 * picking the deepest matching ancestor within `bots`.
 * Preserves input order among siblings, and promotes a parent branch to its highest-priority
 * active descendant when `activeIds` is provided so active child agents stay surfaced.
 */
export function buildAgentTree<T extends Pick<BotStatus, "id" | "kind" | "path">>(
  bots: readonly T[],
  activeIds?: ReadonlySet<string>,
): AgentTreeNode<T>[] {
  const rank = new Map<string, number>();
  const scopeToBot = new Map<string, T>();
  for (let i = 0; i < bots.length; i++) {
    const bot = bots[i]!;
    rank.set(bot.id, i);
    const scope = agentScopeDir(bot);
    if (!scope) continue;
    const existing = scopeToBot.get(scope);
    if (!existing || (bot.kind === "folder" && existing.kind !== "folder")) {
      scopeToBot.set(scope, bot);
    }
  }

  const parentOf = new Map<string, string>();
  for (const bot of bots) {
    if (bot.kind === "vault" || !bot.path) continue;
    const parts = bot.path.split("/");
    for (let i = parts.length - 1; i > 0; i--) {
      const prefix = parts.slice(0, i).join("/");
      const candidate = scopeToBot.get(prefix);
      if (candidate && candidate.id !== bot.id) {
        parentOf.set(bot.id, candidate.id);
        break;
      }
    }
  }

  const childrenByParent = new Map<string, T[]>();
  const roots: T[] = [];
  for (const bot of bots) {
    const pid = parentOf.get(bot.id);
    if (pid) {
      let list = childrenByParent.get(pid);
      if (!list) {
        list = [];
        childrenByParent.set(pid, list);
      }
      list.push(bot);
    } else {
      roots.push(bot);
    }
  }

  const makeNode = (bot: T, depth: number): AgentTreeNode<T> => ({
    bot,
    depth,
    children: (childrenByParent.get(bot.id) ?? []).map((child) => makeNode(child, depth + 1)),
  });

  const tree = roots.map((r) => makeNode(r, 0));

  if (activeIds && activeIds.size > 0) {
    const bestActiveRank = (node: AgentTreeNode<T>): number => {
      let best = activeIds.has(node.bot.id)
        ? (rank.get(node.bot.id) ?? Number.POSITIVE_INFINITY)
        : Number.POSITIVE_INFINITY;
      for (const child of node.children) {
        const c = bestActiveRank(child);
        if (c < best) best = c;
      }
      return best;
    };
    const sortLevel = (nodes: AgentTreeNode<T>[]): void => {
      for (const n of nodes) sortLevel(n.children);
      nodes.sort((a, b) => {
        const ka = Math.min(bestActiveRank(a), rank.get(a.bot.id) ?? Number.POSITIVE_INFINITY);
        const kb = Math.min(bestActiveRank(b), rank.get(b.bot.id) ?? Number.POSITIVE_INFINITY);
        return ka - kb;
      });
    };
    sortLevel(tree);
  }

  return tree;
}

/** Total number of nested descendants under `node`. */
export function agentTreeDescendantCount<T extends Pick<BotStatus, "id" | "kind" | "path">>(
  node: AgentTreeNode<T>,
): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + agentTreeDescendantCount(child);
  }
  return total;
}

/** True when `botId` matches `node` or any of its descendants. */
export function agentTreeHasBot<T extends Pick<BotStatus, "id" | "kind" | "path">>(
  node: AgentTreeNode<T>,
  botId: string | null | undefined,
): boolean {
  if (!botId) return false;
  if (node.bot.id === botId) return true;
  return node.children.some((child) => agentTreeHasBot(child, botId));
}

/** True when any descendant strictly below `node` matches `botId`. */
export function agentTreeHasDescendant<T extends Pick<BotStatus, "id" | "kind" | "path">>(
  node: AgentTreeNode<T>,
  botId: string | null | undefined,
): boolean {
  if (!botId) return false;
  return node.children.some((child) => agentTreeHasBot(child, botId));
}

/** Ancestor bot IDs from outermost to direct parent for `targetBotId` within `roots`, or empty if root/absent. */
export function agentTreeAncestorsOf<T extends Pick<BotStatus, "id" | "kind" | "path">>(
  roots: readonly AgentTreeNode<T>[],
  targetBotId: string | null | undefined,
): string[] {
  if (!targetBotId) return [];
  const walk = (nodes: readonly AgentTreeNode<T>[], trail: string[]): string[] | null => {
    for (const node of nodes) {
      if (node.bot.id === targetBotId) return trail;
      if (node.children.length > 0) {
        const found = walk(node.children, [...trail, node.bot.id]);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(roots, []) ?? [];
}

/** Highest-priority status among descendants of `node` (needs > working > replied > ""). */
export function agentTreeDescendantState(
  node: AgentTreeNode<Pick<BotStatus, "id" | "kind" | "path" | "state" | "needs_review" | "last_error" | "unread" | "open_asks">>,
): TeamRowState {
  let best: TeamRowState = "";
  const rankOf = (s: TeamRowState): number => (s === "needs" ? 3 : s === "working" ? 2 : s === "replied" ? 1 : 0);
  const visit = (children: readonly typeof node.children[number][]): void => {
    for (const child of children) {
      const pose = crewPose(child.bot);
      const st: TeamRowState = pose === "quiet" ? "" : pose;
      if (rankOf(st) > rankOf(best)) best = st;
      if (best === "needs") return;
      if (child.children.length > 0) visit(child.children);
    }
  };
  visit(node.children);
  return best;
}

/** Find a tree node anywhere under `root` matching `path`. */
export function findTreeNode(root: TreeNode | null, path: string): TreeNode | undefined {
  if (!root || !path) return undefined;
  if (root.path === path) return root;
  for (const c of root.children ?? []) {
    const found = findTreeNode(c, path);
    if (found) return found;
  }
  return undefined;
}

/** Preferred page/space entry path for opening an agent's work, or null if it only has folder/vault files. */
export function agentDestination(
  bot: Pick<BotStatus, "kind" | "path" | "front" | "space"> | undefined,
): string | null {
  return bot?.space?.entry ?? bot?.front ?? (bot?.kind === "page" && bot.path ? bot.path : null);
}

function railBucket(bot: BotStatus, row: number): number {
  if (row <= 3) return 0;
  if (row === 4) return 1;
  if (row === 5) return 2;
  return bot.kind === "vault" ? 4 : 3;
}

/**
 * Order of agent faces in the desktop rail (LAYOUT.md C2.1):
 * needs the owner, working, replied, then others by latest activity (newest first),
 * the vault's agent last, archived agents left out. Reuses classify().
 */
export function railOrder(bots: BotStatus[], now = Date.now()): BotStatus[] {
  const entries: { bot: BotStatus; bucket: number; row: number }[] = [];
  for (const bot of bots) {
    if (bot.archived) continue;
    const { row } = classify(bot, undefined, now);
    entries.push({ bot, bucket: railBucket(bot, row), row });
  }
  entries.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket - b.bucket;
    if (a.bucket === 0 && a.row !== b.row) return a.row - b.row;
    const ta = a.bot.last_active ? Date.parse(a.bot.last_active) : Number.NaN;
    const tb = b.bot.last_active ? Date.parse(b.bot.last_active) : Number.NaN;
    const aHas = Number.isFinite(ta);
    const bHas = Number.isFinite(tb);
    if (aHas && bHas && ta !== tb) return tb - ta;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return a.bot.name.localeCompare(b.bot.name);
  });
  return entries.map((e) => e.bot);
}

export type RailBudgetInput = {
  railHeight: number;
  padY: number;
  fixedHeight: number;
  railGap: number;
  gapCount: number;
  crewGap?: number;
  duoOpen: boolean;
};

/**
 * Available vertical space for crew faces and the room reserved for "+N".
 * Ordinary mode keeps the exact e84bfd0 formula (40 + railGap - 4, clamped at 0);
 * the Duo's open positions reserve at least the 44 pt tap target height.
 */
export function railCrewBudget(input: RailBudgetInput): { totalSpace: number; moreSize: number } {
  const totalSpace = Math.max(0, input.railHeight - input.padY - input.fixedHeight - input.gapCount * input.railGap);
  const crewGap = input.crewGap ?? 4;
  const moreSize = input.duoOpen
    ? Math.max(44, 44 + input.railGap - crewGap)
    : Math.max(0, 40 + input.railGap - 4);
  return { totalSpace, moreSize };
}

/** How many faces fit vertically inside the rail without scrolling, leaving room for +N when truncated. */
export function railVisibleCount(
  availableHeight: number,
  total: number,
  faceSize = 44,
  gap = 4,
  moreSize = 40,
): number {
  if (total <= 0 || availableHeight <= 0) return 0;
  const allNeeded = total * faceSize + (total - 1) * gap;
  if (availableHeight >= allNeeded) return total;
  if (availableHeight < moreSize) return 0;
  const fit = Math.floor((availableHeight - moreSize) / (faceSize + gap));
  return Math.max(0, Math.min(total - 1, fit));
}

/**
 * Select the `visible` faces to render in the rail from `ordered`.
 * In ordinary mode (`keepVault = false`), returns the first `visible` faces.
 * In the Duo's open positions (`keepVault = true`, C11.1), the vault's agent always has a face:
 * when it would be among those left out, it takes the last shown slot.
 */
export function railVisibleFaces(
  ordered: BotStatus[],
  visible: number,
  keepVault = false,
  activeId?: string | null,
): BotStatus[] {
  if (visible <= 0 || ordered.length === 0) return [];
  const shown = ordered.slice(0, visible);
  if (visible >= ordered.length) return shown;
  let vaultPinnedAt = -1;
  if (keepVault && !shown.some((b) => b.kind === "vault")) {
    const vault = ordered.find((b) => b.kind === "vault");
    if (vault) {
      vaultPinnedAt = shown.length - 1;
      shown[vaultPinnedAt] = vault;
    }
  }
  if (activeId && !shown.some((b) => b.id === activeId)) {
    const activeBot = ordered.find((b) => b.id === activeId);
    if (activeBot) {
      const slot = vaultPinnedAt > 0 ? vaultPinnedAt - 1 : shown.length - 1;
      shown[slot] = activeBot;
    }
  }
  return shown;
}

/**
 * Stable signature for the rail crew's rendered faces and +N count (LAYOUT.md C2.1, C11.1).
 * Unchanged signatures let the rail skip DOM redraws on unrelated updates or no-op resizes.
 */
export function railCrewSignature(
  ordered: BotStatus[],
  visible: number,
  activeId: string | null,
  groups: string[],
  keepVault = false,
): string {
  const shown = railVisibleFaces(ordered, visible, keepVault, activeId);
  const parts = shown.map((b) =>
    `${b.id}\x1f${b.name}\x1f${b.color}\x1f${crewShape(b, groups)}\x1f${crewPose(b)}\x1f${b.paused ? 1 : 0}`,
  );
  return `${visible}|${ordered.length}|${activeId ?? ""}|${parts.join("\x1e")}`;
}

/** Whether entering this agent's place auto-opens the companion (LAYOUT.md C4.1). */
export function agentNeedsCompanion(
  bot: Pick<BotStatus, "state" | "open_asks"> | undefined,
): boolean {
  return Boolean(bot && (bot.state === "waiting" || (bot.open_asks ?? 0) > 0));
}

export type CompanionAction = "route" | "open" | "close" | "toggle" | "pin" | "live";

export type CompanionInput = {
  action: CompanionAction;
  route: Route;
  /** Owning agent id on an agent place (page/sources/bot), or null on Home/Tasks/Settings. */
  agentId: string | null;
  /** True when the agent waits for an approval or has an open question (C4.1). */
  agentNeeds: boolean;
  /** Saved peers.companionPinned flag. */
  pinned: boolean;
  /** Agent of the previous place, or null when coming from a global route or boot. */
  lastAgent: string | null;
  /** Whether the companion was open before this action. */
  lastOpen: boolean;
  /** Whether homeChat was active on Home/Tasks/Settings before this action. */
  lastHomeChat: boolean;
  /** For action="route", whether the route actually changed (defaults to true). */
  routeChanged?: boolean;
};

export type CompanionOutput = {
  open: boolean;
  pinned: boolean;
  homeChat: boolean;
  lastAgent: string | null;
  hasDock: boolean;
};

/**
 * Pure state machine for the six companion rules (LAYOUT.md C4):
 * 1. Entering an agent's place: open when pinned or waiting/open_asks; else closed with dock.
 * 2. Opening via dock, key, or showChat() opens it.
 * 3. Closing via close button or key closes it and unpins if pinned.
 * 4. Staying with the same agent keeps its state; moving to another applies rule 1.
 * 5. Home, Tasks and Settings have no companion and no dock unless opened via homeChat until closed or route changes.
 * 6. Live updates never open or close it.
 */
export function nextCompanionState(input: CompanionInput): CompanionOutput {
  const isGlobal = input.route.view === "today" || input.route.view === "tasks" || input.route.view === "settings" || input.route.view === "needs";
  const isAgentPlace = !isGlobal && input.agentId !== null;
  const currentlyOpen = isGlobal ? (input.lastHomeChat && input.lastOpen) : input.lastOpen;

  if (input.action === "live") {
    return {
      open: currentlyOpen,
      pinned: input.pinned,
      homeChat: isGlobal ? input.lastHomeChat : false,
      lastAgent: input.lastAgent,
      hasDock: isAgentPlace && !currentlyOpen,
    };
  }

  if (input.action === "open") {
    return {
      open: true,
      pinned: input.pinned,
      homeChat: isGlobal,
      lastAgent: isAgentPlace ? input.agentId : input.lastAgent,
      hasDock: false,
    };
  }

  if (input.action === "close") {
    return {
      open: false,
      pinned: false,
      homeChat: false,
      lastAgent: isAgentPlace ? input.agentId : null,
      hasDock: isAgentPlace,
    };
  }

  if (input.action === "toggle") {
    return nextCompanionState({ ...input, action: currentlyOpen ? "close" : "open" });
  }

  if (input.action === "pin") {
    return {
      open: currentlyOpen,
      pinned: !input.pinned,
      homeChat: isGlobal ? input.lastHomeChat : false,
      lastAgent: isAgentPlace ? input.agentId : input.lastAgent,
      hasDock: isAgentPlace && !currentlyOpen,
    };
  }

  // action === "route"
  if (isGlobal) {
    const changed = input.routeChanged ?? true;
    const keepHome = !changed && input.lastHomeChat && input.lastOpen;
    return {
      open: keepHome,
      pinned: input.pinned,
      homeChat: keepHome,
      lastAgent: null,
      hasDock: false,
    };
  }

  if (!isAgentPlace) {
    return {
      open: false,
      pinned: input.pinned,
      homeChat: false,
      lastAgent: null,
      hasDock: false,
    };
  }

  if (input.lastAgent !== null && input.agentId === input.lastAgent) {
    return {
      open: input.lastOpen,
      pinned: input.pinned,
      homeChat: false,
      lastAgent: input.agentId,
      hasDock: !input.lastOpen,
    };
  }

  const open = input.pinned || input.agentNeeds;
  return {
    open,
    pinned: input.pinned,
    homeChat: false,
    lastAgent: input.agentId,
    hasDock: !open,
  };
}

export const COMPACT_TREE_COLLAPSED_KEY = "compactTreeCollapsed";

export type TreeStorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/**
 * One-time migration of legacy `peers.treeCollapsed` (LAYOUT.md C3):
 * - Copies any legacy value once into `peers.compactTreeCollapsed` for Duo and phone.
 * - Whenever `peers.treeCollapsed` is true ("1" / "true"), sets `peers.treeMode` to "floating"
 *   and removes `peers.treeCollapsed`.
 */
export function migrateTreeStorage(storage: TreeStorageLike): {
  treeMode: "auto" | "pinned" | "floating";
  compactTreeCollapsed: boolean;
} {
  const legacyKey = "peers.treeCollapsed";
  const compactKey = `peers.${COMPACT_TREE_COLLAPSED_KEY}`;
  const modeKey = "peers.treeMode";
  const legacy = storage.getItem(legacyKey);
  const legacyTrue = legacy === "1" || legacy === "true";
  if (legacy !== null && storage.getItem(compactKey) === null) {
    storage.setItem(compactKey, legacyTrue ? "1" : "0");
  }
  let mode = storage.getItem(modeKey);
  if (legacyTrue) {
    storage.setItem(modeKey, "floating");
    storage.removeItem(legacyKey);
    mode = "floating";
  }
  const treeMode = mode === "pinned" || mode === "floating" ? mode : "auto";
  const compactTreeCollapsed = storage.getItem(compactKey) === "1";
  return { treeMode, compactTreeCollapsed };
}

export type DockTone = "needs" | "working" | "replied" | "";
export type DockContent = { text: string; dot: DockTone };

/**
 * Companion dock line and dot precedence (LAYOUT.md C2.2):
 * 1. Open question: "<agent> asks: …" (needs dot)
 * 2. Waiting for approval: "Needs your OK" (needs dot)
 * 3. The live step while working (working dot)
 * 4. Unread reply's first line (replied dot)
 * 5. Default: "Ask <agent>…" (no dot)
 */
export function dockLine(
  bot: Pick<BotStatus, "name" | "state" | "activity" | "active_threads" | "open_asks" | "ask_question" | "unread" | "last_line">,
  replyText?: string,
): DockContent {
  if ((bot.open_asks ?? 0) > 0) {
    const q = (bot.ask_question ?? "").replace(/\s+/g, " ").trim();
    return {
      text: q ? `${bot.name} asks: ${q}` : `${bot.name} asks…`,
      dot: "needs",
    };
  }
  if (bot.state === "waiting" || bot.active_threads?.some((thread) => thread.state === "waiting")) {
    return { text: "Needs your OK", dot: "needs" };
  }
  if (bot.state === "working") {
    return { text: cleanOneLine(bot.activity) || "Working…", dot: "working" };
  }
  if (bot.unread > 0) {
    const firstReplyLine = (replyText ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    const fallback = (bot.last_line ?? "").replace(/\s+/g, " ").trim();
    const text = firstReplyLine
      || fallback
      || (bot.unread === 1 ? "1 new reply" : `${bot.unread} new replies`);
    return { text, dot: "replied" };
  }
  return { text: `Ask ${bot.name}…`, dot: "" };
}

export function hasDuoSidebar(mode: DuoMode): boolean {
  return mode === "open-vertical" || mode === "open-horizontal" || mode === "folded-book";
}

export function canDuoSidebarColumn(mode: DuoMode, view: Route["view"], chatClosed: boolean): boolean {
  return mode === "open-horizontal" && (view === "tasks" || view === "settings" || view === "needs") && chatClosed;
}

/** Ordinary mode starts at 820 px (LAYOUT.md §21.1). */
export function companionFormFor({ ordinary, width }: {
  ordinary: boolean;
  width: number;
}): "column" | "drawer" | "legacy" {
  if (!ordinary) return "legacy";
  return width >= 1181 ? "column" : "drawer";
}

/** Sidebar forms for ordinary and open Duo layouts (LAYOUT.md §17.1 and §17.5). */
export function sidebarFormFor(input: {
  ordinary: boolean;
  floating: boolean;
  treeOpen: boolean;
  companionBlocksPin: boolean;
  duo?: { mode: DuoMode; view: Route["view"]; chatClosed: boolean; columnHidden: boolean };
}): "legacy" | "narrow" | "pinned" | "peek" | "column" {
  const { duo } = input;
  if (duo && hasDuoSidebar(duo.mode)) {
    if (canDuoSidebarColumn(duo.mode, duo.view, duo.chatClosed)) {
      return duo.columnHidden ? "narrow" : "column";
    }
    return input.treeOpen ? "peek" : "narrow";
  }
  if (!input.ordinary) return "legacy";
  if (!input.floating && !input.companionBlocksPin) return "pinned";
  return input.treeOpen ? "peek" : "narrow";
}

/** The old host can lose its scroll range before the list moves to its new host. */
export function sidebarScrollEventTop(
  list: { clientHeight: number; scrollHeight: number; scrollTop: number },
  restoring: boolean,
): number | undefined {
  if (restoring || !list.clientHeight || list.scrollHeight <= list.clientHeight) return;
  return list.scrollTop;
}

/** Rail button selector to receive focus when the companion closes on a route with no dock (L4 leftover 1). */
export function railRouteFocusSelector(route: Route): string {
  if (route.view === "needs") return ".needs-done";
  if (route.view === "today") return '.app-rail .ar-btn[data-nav="home"]';
  if (route.view === "tasks") return '.app-rail .ar-btn[data-nav="tasks"]';
  if (route.view === "settings") return ".app-rail .ar-settings";
  return '.app-rail [aria-current="page"], .app-rail .ar-toggle';
}

/** Sources cited by a specific note from its owner's loaded source list (LAYOUT.md C9.2). */
export function citedSourcesForPage(
  pagePath: string,
  ownerId: string | undefined,
  sourceList: { bot: string; sources: SourceRow[] } | null,
): SourceRow[] {
  if (!ownerId || !sourceList || sourceList.bot !== ownerId) return [];
  return sourceList.sources.filter((src) => src.cited_by.some((c) => c.path === pagePath));
}

/** Ordered give-way states when the switch is outside the header row (LAYOUT.md C9.1). */
export const HEADER_GIVE_STEPS = ["0", "1a", "1", "2", "3", "4", "5", "6", "7"] as const;
export type HeaderGiveStep = (typeof HEADER_GIVE_STEPS)[number];

/** Ordered give-way steps for the left half when the level switch stands in the row (LAYOUT.md C9.1). */
export const HEADER_GIVE_LEFT_STEPS = ["0", "1a", "1", "4", "5"] as const;
export type HeaderGiveLeftStep = (typeof HEADER_GIVE_LEFT_STEPS)[number];

/** Ordered give-way steps for the right half when the level switch stands in the row (LAYOUT.md C9.1).
 * Step "1" hides app reads/network chips on app pages owned by a space-bearing agent; on Space,
 * Notes and Sources it has no effect, so measurement skips straight from "0" to "2". */
export const HEADER_GIVE_RIGHT_STEPS = ["0", "1", "2", "3", "6"] as const;
export type HeaderGiveRightStep = (typeof HEADER_GIVE_RIGHT_STEPS)[number];

/** Project a unified C9.1 step to its left-side step. */
export function headerLeftStepOf(step: HeaderGiveStep): HeaderGiveLeftStep {
  if (step === "0" || step === "1a") return step;
  if (step === "1" || step === "2" || step === "3") return "1";
  if (step === "4") return "4";
  return "5";
}

/** Project a unified C9.1 step to its right-side step. */
export function headerRightStepOf(step: HeaderGiveStep): HeaderGiveRightStep {
  if (step === "0" || step === "1a") return "0";
  if (step === "1") return "1";
  if (step === "2") return "2";
  if (step === "3" || step === "4" || step === "5") return "3";
  return "6";
}

/** Largest count drawn verbatim on the level switch; higher counts display as "99+" (LAYOUT.md C9.1). */
export const LEVEL_COUNT_MAX = 99;

/** Format a level-switch count so the switch has a bounded maximum width (LAYOUT.md C9.1). */
export function formatLevelCount(count: number): string {
  return count > LEVEL_COUNT_MAX ? `${LEVEL_COUNT_MAX}+` : String(count);
}

/** Accessible name for a level-switch tab, keeping the whole count when the drawn badge is capped (LAYOUT.md C9.1). */
export function levelTabAriaLabel(label: string, count: number | undefined): string | undefined {
  return count !== undefined && count > LEVEL_COUNT_MAX ? `${label} ${count}` : undefined;
}

/**
 * Canvas widths below which the level switch stands in its own row (LAYOUT.md C9.1).
 * Measured as the smallest canvas where both centred halves fit at their last step with the
 * switch at its largest ("Notes 99+", "Sources 99+") across 2-digit space states ("99 cards
 * to update", "99 problems"), "Send 99" with all marking tools, and Sources:
 * - mouse (fine): 1044.70 px -> 1048 px (limited by Notes with "Send 99", 4 tools, More; kept
 *   at 1048 rather than 1050 so a default 1440 px window with pinned team panel — 1048 px canvas —
 *   keeps the one-row header with +3.30 px total margin / 17.65 px right gap)
 * - touch (coarse): 1060.70 px -> 1070 px (limited by Notes with "Send 99",
 *   four 44 px marking tools, Comment and More)
 */
export const HEADER_LEVEL_ROW_MAX_FINE = 1048;
export const HEADER_LEVEL_ROW_MAX_COARSE = 1070;

/** Width threshold for placing the level switch in `div.level-row` (LAYOUT.md C9.1). */
export function levelRowThreshold(coarse: boolean): number {
  return coarse ? HEADER_LEVEL_ROW_MAX_COARSE : HEADER_LEVEL_ROW_MAX_FINE;
}

/**
 * Decide whether the level switch stands in `div.level-row` below the title row (LAYOUT.md C9.1).
 * A page with no switch never gets the second row; below the canvas width limit it always does;
 * above the limit it stays out only while the safeguard is latched for this agent and canvas width.
 */
export function shouldSplitLevelSwitch(
  canvasWidth: number,
  coarse: boolean,
  hasSwitch: boolean,
  safeguardLatched = false,
): boolean {
  if (!hasSwitch) return false;
  if (canvasWidth > 0 && canvasWidth < levelRowThreshold(coarse)) return true;
  return safeguardLatched;
}

/** Choose the first step from an ordered list that fits, or the final step if none fit. */
export function selectGiveStepFrom<T extends string>(
  steps: readonly T[],
  fitsAt: (step: T) => boolean,
): { step: T; fitted: boolean } {
  for (const step of steps) {
    if (fitsAt(step)) return { step, fitted: true };
  }
  return { step: steps[steps.length - 1]!, fitted: false };
}

/** Step 7 is available when the level switch has its own row. */
export function selectHeaderGiveStep(fitsAt: (step: HeaderGiveStep) => boolean, switchHasOwnRow: boolean): HeaderGiveStep {
  const steps = switchHasOwnRow ? HEADER_GIVE_STEPS : HEADER_GIVE_STEPS.slice(0, -1);
  return selectGiveStepFrom(steps, fitsAt).step;
}

export type PageHeaderForm = "auto" | "one-row" | "two-row";
export type PageHeaderSpaceState = "long" | "short" | "none";
export type PageHeaderWhoForm = "inline" | "stacked";

export type PageHeaderRightEnd = {
  spaceState: PageHeaderSpaceState;
  spaceVersion: boolean;
  comment: boolean;
  appControls: boolean;
  more: boolean;
};

export type PageHeaderSpec = {
  /** Always true now that every position (including phone and Safari upright cover) uses the one header (LAYOUT.md C15.1). */
  useUnified: boolean;
  /** Whether the level switch stands in the title row, in div.level-row, or follows canvas width (ordinary mode). */
  form: PageHeaderForm;
  /** Title row height in pt/px (LAYOUT.md C9.1, C13.2, C15.1). */
  titleHeight: number;
  /** Whether the level switch draws item counts (false in one-row Duo forms, C13.2). */
  switchCounts: boolean;
  /** Whether a Back button stands at the left of the title row (phone, Safari upright cover, Safari sideways cover). */
  showBack: boolean;
  /** One-line folder path + bold name ("inline"), or bold name over grey sub-line ("stacked", C15.1). */
  whoForm: PageHeaderWhoForm;
  /** When true, a space's state and version render as the sub-line inside .page-who (C15.1). */
  spaceStateInSubline: boolean;
  /** Which controls stand at the right end of the title row (LAYOUT.md C13.2, C13.3, C15.1). */
  rightEnd: PageHeaderRightEnd;
};

const FULL_PAGE_HEADER_RIGHT: PageHeaderRightEnd = {
  spaceState: "long",
  spaceVersion: true,
  comment: true,
  appControls: true,
  more: true,
};

const PHONE_PAGE_HEADER_RIGHT: PageHeaderRightEnd = {
  spaceState: "none",
  spaceVersion: false,
  comment: false,
  appControls: true,
  more: true,
};

/**
 * Pure layout table for a page's header across ordinary mode (desktop, tablet, phone) and all six
 * iPhone Duo positions (LAYOUT.md C9.1, C13.2, C13.3, C15.1).
 */
export function pageHeaderFor(
  duoMode: DuoMode,
  coverRailOwned: boolean,
  phone = false,
): PageHeaderSpec {
  switch (duoMode) {
    case "closed-portrait":
      if (!coverRailOwned) {
        return {
          useUnified: true,
          form: "two-row",
          titleHeight: 53,
          switchCounts: true,
          showBack: true,
          whoForm: "stacked",
          spaceStateInSubline: true,
          rightEnd: { ...PHONE_PAGE_HEADER_RIGHT },
        };
      }
      return {
        useUnified: true,
        form: "two-row",
        titleHeight: 44,
        switchCounts: true,
        showBack: false,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: {
          spaceState: "long",
          spaceVersion: false,
          comment: false,
          appControls: false,
          more: false,
        },
      };
    case "closed-landscape":
      return {
        useUnified: true,
        form: "one-row",
        titleHeight: 42,
        switchCounts: false,
        showBack: !coverRailOwned,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: {
          spaceState: "short",
          spaceVersion: false,
          comment: false,
          appControls: false,
          more: true,
        },
      };
    case "open-vertical":
      return {
        useUnified: true,
        form: "two-row",
        titleHeight: 50,
        switchCounts: true,
        showBack: false,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: { ...FULL_PAGE_HEADER_RIGHT },
      };
    case "open-horizontal":
      return {
        useUnified: true,
        form: "two-row",
        titleHeight: 46,
        switchCounts: true,
        showBack: false,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: { ...FULL_PAGE_HEADER_RIGHT },
      };
    case "folded-book":
      return {
        useUnified: true,
        form: "two-row",
        titleHeight: 44,
        switchCounts: true,
        showBack: false,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: { ...FULL_PAGE_HEADER_RIGHT },
      };
    case "folded-l":
      return {
        useUnified: true,
        form: "one-row",
        titleHeight: 42,
        switchCounts: false,
        showBack: false,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: {
          spaceState: "none",
          spaceVersion: false,
          comment: false,
          appControls: false,
          more: true,
        },
      };
    case "none":
    default:
      if (phone) {
        return {
          useUnified: true,
          form: "two-row",
          titleHeight: 56,
          switchCounts: true,
          showBack: true,
          whoForm: "stacked",
          spaceStateInSubline: true,
          rightEnd: { ...PHONE_PAGE_HEADER_RIGHT },
        };
      }
      return {
        useUnified: true,
        form: "auto",
        titleHeight: 56,
        switchCounts: true,
        showBack: false,
        whoForm: "inline",
        spaceStateInSubline: false,
        rightEnd: { ...FULL_PAGE_HEADER_RIGHT },
      };
  }
}

export type PageSublineSpaceInput = {
  kind: "space";
  hasProblems: boolean;
  problemCount: number;
  staleCount: number;
  builtWhen?: string;
  version?: number;
};

export type PageSublinePageInput = {
  kind: "page";
  path: string;
  pageKind?: PageData["kind"];
  owner?: Pick<BotStatus, "kind" | "path">;
};

export type PageSublineSourcesInput = {
  kind: "sources";
};

export type PageSublineInput =
  | PageSublineSpaceInput
  | PageSublinePageInput
  | PageSublineSourcesInput;

export type PageSublineTone = "fresh" | "stale" | "problems" | "path" | "none";

export type PageSubline = {
  text: string;
  tone: PageSublineTone;
};

/**
 * Pure sub-line words and tone for the stacked phone header (LAYOUT.md C15.1):
 * - Space: "Fresh · <time> · Version N", "N cards to update · Version N", or "N problems · Version N".
 * - Notes (owned page): the page's path inside the agent's folder (parent folder for single-page agents).
 * - Unowned page: its folder's path (empty at vault root).
 * - Sources: none.
 */
export function pageSubline(input: PageSublineInput): PageSubline {
  if (input.kind === "sources") {
    return { text: "", tone: "none" };
  }
  if (input.kind === "space") {
    const ver = input.version !== undefined ? `Version ${input.version}` : "";
    const withVer = (base: string): string => (ver ? `${base} · ${ver}` : base);
    if (input.hasProblems && input.problemCount > 0) {
      const base = input.problemCount === 1 ? "1 problem" : `${input.problemCount} problems`;
      return { text: withVer(base), tone: "problems" };
    }
    if (input.staleCount > 0) {
      const base = input.staleCount === 1 ? "1 card to update" : `${input.staleCount} cards to update`;
      return { text: withVer(base), tone: "stale" };
    }
    const when = (input.builtWhen ?? "").trim();
    const base = when ? `Fresh · ${when}` : "Fresh";
    return { text: withVer(base), tone: "fresh" };
  }
  const parts = input.path.split("/").filter(Boolean);
  if (input.pageKind === "app" && parts.length > 1 && /^index\.(html?|openui)$/i.test(parts[parts.length - 1]!)) {
    parts.pop();
  }
  if (!input.owner || input.owner.kind === "page") {
    const folder = parts.slice(0, -1).join("/");
    return folder ? { text: folder, tone: "path" } : { text: "", tone: "none" };
  }
  const cleanPath = parts.join("/");
  const prefix = input.owner.kind === "folder" && input.owner.path ? `${input.owner.path}/` : "";
  const rel = prefix && cleanPath.startsWith(prefix) ? cleanPath.slice(prefix.length) : cleanPath;
  const relParts = rel.split("/").filter(Boolean);
  if (relParts.length === 0) return { text: "", tone: "none" };
  relParts[relParts.length - 1] = stripPageExt(relParts[relParts.length - 1]!);
  return { text: relParts.join("/"), tone: "path" };
}

/**
 * Index of the heading currently in view given each heading's top relative to the scroll viewport (LAYOUT.md C9.2).
 * At the end of a scrollable page (`atEnd`), marks the last heading whose top is inside the viewport.
 */
export function activeHeadingIndex(
  tops: readonly number[],
  threshold = 48,
  opts?: { atEnd?: boolean; viewportHeight?: number },
): number {
  if (tops.length === 0) return -1;
  if (opts?.atEnd && (opts.viewportHeight ?? 0) > 0) {
    const vh = opts.viewportHeight!;
    let lastInView = -1;
    for (let i = 0; i < tops.length; i++) {
      const top = tops[i]!;
      if (top >= 0 && top < vh) lastInView = i;
    }
    if (lastInView >= 0) return lastInView;
  }
  let active = -1;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i]! <= threshold) active = i;
  }
  return active >= 0 ? active : 0;
}

export type HomeCardId = "needs" | "changes" | "team" | "next" | "coming";

export type HomeLayout = {
  left: HomeCardId[];
  right: HomeCardId[];
  spanAll: boolean;
};

/**
 * Partition visible Home cards into the left and right columns (LAYOUT.md C8.2):
 * - Left: Needs you, Changed since you looked.
 * - Right: Your team, Next actions, Coming up.
 * - Empty cards are omitted.
 * - When the left column would be empty, Your team moves to it.
 * - When only one card exists, it spans both columns.
 */
export function homeColumns(present: {
  needs: boolean;
  changes: boolean;
  team: boolean;
  next: boolean;
  coming: boolean;
}): HomeLayout {
  const left: HomeCardId[] = [];
  if (present.needs) left.push("needs");
  if (present.changes) left.push("changes");

  const right: HomeCardId[] = [];
  if (present.team) right.push("team");
  if (present.next) right.push("next");
  if (present.coming) right.push("coming");

  if (left.length === 0 && right[0] === "team") {
    left.push(right.shift()!);
  } else if (present.needs && !present.changes && present.team && present.next) {
    const idx = right.indexOf("next");
    if (idx >= 0) left.push(right.splice(idx, 1)[0]!);
  }

  const total = left.length + right.length;
  if (total === 1) {
    if (left.length === 0) left.push(right.shift()!);
    return { left, right: [], spanAll: true };
  }
  return { left, right, spanAll: false };
}

/** Number of rows shown in "Your team" (LAYOUT.md C8.5, C12.4): 6 (or 4 in short card) with Needs you, 10 when quiet, or all when expanded. */
export function teamVisibleCount(
  total: number,
  hasNeeds: boolean,
  expanded = false,
  withNeedsLimit = 6,
  quietLimit = 10,
): number {
  const safeTotal = Math.max(0, total);
  if (expanded) return safeTotal;
  const limit = hasNeeds ? withNeedsLimit : quietLimit;
  return Math.min(safeTotal, limit);
}

export type HomeRequestForm = "rows" | "lead-compact";
export type HomeLeadButtons = "none" | "stack" | "inline";
export type HomeTeamForm = "card" | "short-card" | "strip";
export type HomeCommandPlacement = "head" | "right-half" | "none";
export type HomeHeadForm = "stacked" | "inline";

export type HomeLayoutSpec = {
  /** Always true now that every screen uses the shared Home module (LAYOUT.md C8, C12, C14.2). */
  useNewHome: boolean;
  /** Number of columns: 1 or 2 (in folded-book, one column per half). */
  columns: 1 | 2;
  /** True in folded-book where left and right columns sit in separate panes across the fold. */
  splitHalves: boolean;
  /** Column track ratio when columns === 2 and !splitHalves. */
  columnRatio: "58fr 42fr" | "54fr 46fr" | null;
  /** Uniform request rows (C8.3) or one lead request plus compact rows (C12.3/C12.4/C14.2). */
  requests: HomeRequestForm;
  /** Lead button arrangement: stacked full-width >=48pt on phone & upright cover, side-by-side sideways/laptop. */
  leadButtons: HomeLeadButtons;
  /** Team section form: full card (C8.5), short card without grey line (C12.4), or strip (C12.3/C14.2). */
  team: HomeTeamForm;
  /** Visible team rows while Needs you shows (Infinity for strip, 4 for short card, 6 for card). */
  teamRows: number;
  /** Visible team rows when quiet (Infinity for strip, 10 for card / short card). */
  quietTeamRows: number;
  /** Where button.command-field stands (head, book right half, or omitted). */
  commandField: HomeCommandPlacement;
  /** Date over headline (C8.1) or one-row headline + short date (C12.2 on sideways cover & laptop). */
  headForm: HomeHeadForm;
  /** Whether Settings / Vault menu button stands in Home's head (phone & cover positions, C11.3/C12.2/C14.2). */
  headSettings: boolean;
  /** Whether the team strip head includes the quiet "All N" button to open the Team tab (C14.2). */
  teamStripAllBtn: boolean;
  /** Whether the demo notice sits under Home's head (phone & Safari upright cover, C14.2). */
  showDemoCard: boolean;
};

/**
 * Pure layout table for Home across ordinary mode (desktop, tablet, phone) and all six iPhone Duo positions
 * (LAYOUT.md C8, C12, C14.2).
 */
export function homeLayoutFor(
  duoMode: DuoMode,
  coverRailOwned: boolean,
  canvasWidth: number,
  phone = false,
): HomeLayoutSpec {
  switch (duoMode) {
    case "closed-portrait":
      return {
        useNewHome: true,
        columns: 1,
        splitHalves: false,
        columnRatio: null,
        requests: "lead-compact",
        leadButtons: "stack",
        team: "strip",
        teamRows: Number.POSITIVE_INFINITY,
        quietTeamRows: Number.POSITIVE_INFINITY,
        commandField: "none",
        headForm: "stacked",
        headSettings: true,
        teamStripAllBtn: !coverRailOwned,
        showDemoCard: !coverRailOwned,
      };
    case "closed-landscape":
      return {
        useNewHome: true,
        columns: 2,
        splitHalves: false,
        columnRatio: "54fr 46fr",
        requests: "lead-compact",
        leadButtons: "inline",
        team: "short-card",
        teamRows: 4,
        quietTeamRows: 10,
        commandField: "head",
        headForm: "inline",
        headSettings: true,
        teamStripAllBtn: false,
        showDemoCard: false,
      };
    case "open-vertical": {
      const twoCol = canvasWidth >= 960;
      return {
        useNewHome: true,
        columns: twoCol ? 2 : 1,
        splitHalves: false,
        columnRatio: twoCol ? "58fr 42fr" : null,
        requests: "rows",
        leadButtons: "none",
        team: "card",
        teamRows: 6,
        quietTeamRows: 10,
        commandField: "head",
        headForm: "stacked",
        headSettings: false,
        teamStripAllBtn: false,
        showDemoCard: false,
      };
    }
    case "open-horizontal": {
      const twoCol = canvasWidth >= 700;
      return {
        useNewHome: true,
        columns: twoCol ? 2 : 1,
        splitHalves: false,
        columnRatio: twoCol ? "58fr 42fr" : null,
        requests: "rows",
        leadButtons: "none",
        team: "card",
        teamRows: 6,
        quietTeamRows: 10,
        commandField: "head",
        headForm: "stacked",
        headSettings: false,
        teamStripAllBtn: false,
        showDemoCard: false,
      };
    }
    case "folded-book":
      return {
        useNewHome: true,
        columns: 2,
        splitHalves: true,
        columnRatio: null,
        requests: "rows",
        leadButtons: "none",
        team: "card",
        teamRows: 6,
        quietTeamRows: 10,
        commandField: "right-half",
        headForm: "stacked",
        headSettings: false,
        teamStripAllBtn: false,
        showDemoCard: false,
      };
    case "folded-l":
      return {
        useNewHome: true,
        columns: 2,
        splitHalves: false,
        columnRatio: "54fr 46fr",
        requests: "lead-compact",
        leadButtons: "inline",
        team: "short-card",
        teamRows: 4,
        quietTeamRows: 10,
        commandField: "none",
        headForm: "inline",
        headSettings: false,
        teamStripAllBtn: false,
        showDemoCard: false,
      };
    case "none":
    default: {
      if (phone) {
        return {
          useNewHome: true,
          columns: 1,
          splitHalves: false,
          columnRatio: null,
          requests: "lead-compact",
          leadButtons: "stack",
          team: "strip",
          teamRows: Number.POSITIVE_INFINITY,
          quietTeamRows: Number.POSITIVE_INFINITY,
          commandField: "none",
          headForm: "stacked",
          headSettings: true,
          teamStripAllBtn: true,
          showDemoCard: true,
        };
      }
      const twoCol = canvasWidth >= 960;
      return {
        useNewHome: true,
        columns: twoCol ? 2 : 1,
        splitHalves: false,
        columnRatio: twoCol ? "58fr 42fr" : null,
        requests: "rows",
        leadButtons: "none",
        team: "card",
        teamRows: 6,
        quietTeamRows: 10,
        commandField: "head",
        headForm: "stacked",
        headSettings: false,
        teamStripAllBtn: false,
        showDemoCard: false,
      };
    }
  }
}

/**
 * Resolve which request is the lead in lead-and-compact Home layouts (LAYOUT.md C12.3):
 * starts on the first request when Home comes into view (`selectedKey === null`),
 * keeps that lead while it is still present (even when new requests arrive before it),
 * and falls back to the first remaining request only when the lead is gone or reset.
 */
export function resolveLeadAskKey(asks: readonly { key: string }[], selectedKey: string | null): string | null {
  if (!asks.length) return null;
  if (selectedKey && asks.some((a) => a.key === selectedKey)) return selectedKey;
  return asks[0]!.key;
}

/**
 * Update the kept lead key after an answer completes (LAYOUT.md C12.3):
 * answering a request that is not the lead leaves the lead alone.
 */
export function leadAfterAnswer(currentLeadKey: string | null, answeredKey: string): string | null {
  return currentLeadKey === answeredKey ? null : currentLeadKey;
}

/**
 * Cut the Needs-you list to its first `limit` items while keeping the active lead visible
 * (LAYOUT.md C12.3): when the list is cut to four and the lead is not among them,
 * the lead takes the fourth place and the displaced items are partitioned into
 * `restBeforeLead` (to insert before the lead on "Show N more") and `restAfterLead`
 * (to insert after the lead), preserving the exact list order at once.
 */
export function sliceNeedsWithLead<T extends { key: string }>(
  asks: readonly T[],
  leadKey: string | null,
  limit = 4,
): { shown: T[]; rest: T[]; restBeforeLead: T[]; restAfterLead: T[] } {
  if (limit <= 0) return { shown: [], rest: [...asks], restBeforeLead: [], restAfterLead: [...asks] };
  if (asks.length <= limit) return { shown: [...asks], rest: [], restBeforeLead: [], restAfterLead: [] };
  const leadIdx = leadKey ? asks.findIndex((a) => a.key === leadKey) : -1;
  if (leadIdx < limit) {
    const rest = asks.slice(limit);
    return { shown: asks.slice(0, limit), rest, restBeforeLead: [], restAfterLead: rest };
  }
  const shown = [...asks.slice(0, limit - 1), asks[leadIdx]!];
  const restBeforeLead = asks.slice(limit - 1, leadIdx);
  const restAfterLead = asks.slice(leadIdx + 1);
  return { shown, rest: [...restBeforeLead, ...restAfterLead], restBeforeLead, restAfterLead };
}

export type TeamRowState = "needs" | "working" | "replied" | "";

export type TeamRowInfo = {
  line: string;
  shimmer: boolean;
  state: TeamRowState;
  stateLabel: string;
  staleLabel: string;
};

export type TeamRowOpts = {
  activity?: string;
  now?: number;
  waitingTitle?: string;
  failureTitle?: string;
  replyTitle?: string;
};

const TEAM_STATE_LABEL: Record<Exclude<TeamRowState, "">, string> = {
  needs: "Needs you",
  working: "Working",
  replied: "Replied",
};

export function cleanOneLine(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Line, shimmer flag, state mark and stale tag for one row of "Your team" (LAYOUT.md C8.5).
 * Precedence:
 * 1. What the agent waits for (open question, waiting approval, failed run, review)
 * 2. Live activity while working (with shimmer)
 * 3. Unread reply's title
 * 4. Space status line
 * 5. "Active <time>" from latest activity
 */
export function teamRowInfo(
  bot: Pick<
    BotStatus,
    "state" | "activity" | "open_asks" | "ask_question" | "needs_review" | "last_error" | "unread" | "last_line" | "last_active" | "space"
  >,
  opts: TeamRowOpts = {},
): TeamRowInfo {
  const pose = crewPose(bot);
  const state: TeamRowState = pose === "quiet" ? "" : pose;
  const stateLabel = state ? TEAM_STATE_LABEL[state] : "";

  const staleCount = Number(bot.space?.stale) || 0;
  const staleLabel = staleCount === 1
    ? "1 card to update"
    : staleCount > 1
      ? `${staleCount} cards to update`
      : "";

  if ((bot.open_asks ?? 0) > 0) {
    const q = cleanOneLine(bot.ask_question);
    return { line: q || "Waiting for your answer", shimmer: false, state, stateLabel, staleLabel };
  }
  if (bot.state === "waiting") {
    const title = cleanOneLine(opts.waitingTitle) || cleanOneLine(bot.last_line);
    return { line: title ? `Waits for your OK: ${title}` : "Waits for your OK", shimmer: false, state, stateLabel, staleLabel };
  }
  if (bot.last_error) {
    const title = cleanOneLine(opts.failureTitle) || cleanOneLine(bot.last_line);
    return { line: title ? `A run failed: ${title}` : "A run failed", shimmer: false, state, stateLabel, staleLabel };
  }
  if (bot.needs_review) {
    return { line: "Review its new definition", shimmer: false, state, stateLabel, staleLabel };
  }
  if (bot.state === "working") {
    const act = cleanOneLine(opts.activity ?? bot.activity);
    return { line: act || "Working…", shimmer: true, state, stateLabel, staleLabel };
  }
  if (bot.unread > 0) {
    const title = cleanOneLine(opts.replyTitle) || cleanOneLine(bot.last_line);
    const fallback = bot.unread === 1 ? "1 new reply" : `${bot.unread} new replies`;
    return { line: title || fallback, shimmer: false, state, stateLabel, staleLabel };
  }
  const spaceStatus = cleanOneLine(bot.space?.status);
  if (spaceStatus) {
    return { line: spaceStatus, shimmer: false, state, stateLabel, staleLabel };
  }
  const when = ago(bot.last_active, opts.now);
  if (when) {
    return { line: `Active ${when}`, shimmer: false, state, stateLabel, staleLabel };
  }
  return { line: "", shimmer: false, state, stateLabel, staleLabel };
}

