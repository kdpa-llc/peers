/** Level switch (Space / Notes / Sources) and the Sources list (ADR 0011). */
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { ago } from "../lib/time.ts";
import { formatLevelCount, levelTabAriaLabel, ownerOfPath, type SpaceLevel } from "../lib/agents.ts";
import { allFiles, go, replaceLevel, store } from "../state.ts";
import type { BotStatus, Route, TreeNode } from "../types.ts";
import { skeletonLines } from "./common.ts";

const LEVELS: readonly { id: SpaceLevel; label: string }[] = [
  { id: "space", label: "Space" },
  { id: "notes", label: "Notes" },
  { id: "sources", label: "Sources" },
];

let pendingFocus: { botId: string; level: SpaceLevel; until: number } | null = null;

function isUnderSources(path: string, sources: string[]): boolean {
  return sources.some((s) => path === s || path.startsWith(`${s}/`));
}

/** Markdown and Org pages owned by `bot`, sorted by path. */
function ownedNotes(bot: BotStatus): string[] {
  const s = store.get();
  if (!s.tree) return [];
  const out: string[] = [];
  for (const f of allFiles()) {
    if (f.kind !== "page") continue;
    if (isUnderSources(f.path, s.sources)) continue;
    if (ownerOfPath(f.path, s.owners, s.bots) === bot.id) out.push(f.path);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

let ownedCountsCache: {
  tree: TreeNode | null;
  owners: Record<string, string>;
  bots: BotStatus[];
  sources: string[];
  counts: Map<string, number>;
} | null = null;

function ownedNoteCount(botId: string): number | undefined {
  const s = store.get();
  if (!s.tree) return undefined;
  if (
    !ownedCountsCache
    || ownedCountsCache.tree !== s.tree
    || ownedCountsCache.owners !== s.owners
    || ownedCountsCache.bots !== s.bots
    || ownedCountsCache.sources !== s.sources
  ) {
    const counts = new Map<string, number>();
    for (const f of allFiles()) {
      if (f.kind !== "page") continue;
      if (isUnderSources(f.path, s.sources)) continue;
      const ownerId = ownerOfPath(f.path, s.owners, s.bots);
      if (ownerId) counts.set(ownerId, (counts.get(ownerId) ?? 0) + 1);
    }
    ownedCountsCache = { tree: s.tree, owners: s.owners, bots: s.bots, sources: s.sources, counts };
  }
  return ownedCountsCache.counts.get(botId) ?? 0;
}

/** Counts shown on the Notes and Sources tabs of the level switch. */
export function levelCounts(bot: BotStatus): { notes?: number; sources?: number } {
  const s = store.get();
  const notes = ownedNoteCount(bot.id);
  const sources = s.sourceList?.bot === bot.id ? s.sourceList.sources.length : undefined;
  return {
    ...(notes !== undefined ? { notes } : {}),
    ...(sources !== undefined ? { sources } : {}),
  };
}

/**
 * Keeping your place (SPEC §6): a level switch inside one project replaces the
 * previous level entry, so Back leaves the project in one step instead of walking the levels.
 * Opening an individual file still pushes.
 */
function moveTo(route: Route): void {
  replaceLevel(route);
}

function navigateLevel(bot: BotStatus, target: SpaceLevel): boolean {
  if (target === "space") {
    if (!bot.space?.entry) return false;
    moveTo({ view: "page", path: bot.space.entry });
    return true;
  }
  if (target === "notes") {
    const dest = bot.front || ownedNotes(bot)[0];
    if (!dest) return false;
    moveTo({ view: "page", path: dest });
    return true;
  }
  moveTo({ view: "sources", bot: bot.id });
  return true;
}

/** Three-part segmented control stepping between Space, Notes and Sources (LOOK L3.6, ADR 0011). */
export function levelSwitch(
  bot: BotStatus,
  level: SpaceLevel,
  counts: { notes?: number; sources?: number } = {},
): HTMLElement {
  const buttons: HTMLButtonElement[] = [];

  const moveFocusTo = (idx: number): void => {
    const next = LEVELS[idx]!;
    pendingFocus = { botId: bot.id, level: next.id, until: Date.now() + 2000 };
    if (next.id === level || !navigateLevel(bot, next.id)) {
      pendingFocus = null;
      buttons[idx]?.focus();
    }
  };

  for (let i = 0; i < LEVELS.length; i++) {
    const item = LEVELS[i]!;
    const active = item.id === level;
    const count = item.id === "notes" ? counts.notes : item.id === "sources" ? counts.sources : undefined;
    const ariaLabel = levelTabAriaLabel(item.label, count);
    const btn = h("button", {
      type: "button",
      role: "tab",
      dataset: { level: item.id, tap: "extended" },
      "aria-selected": active ? "true" : "false",
      ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
      tabindex: active ? 0 : -1,
      onclick: () => {
        if (!active) navigateLevel(bot, item.id);
      },
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          moveFocusTo((i + 1) % LEVELS.length);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          moveFocusTo((i + LEVELS.length - 1) % LEVELS.length);
        } else if (e.key === "Home") {
          e.preventDefault();
          moveFocusTo(0);
        } else if (e.key === "End") {
          e.preventDefault();
          moveFocusTo(LEVELS.length - 1);
        }
      },
    },
      h("span", null, item.label),
      count !== undefined ? h("span", { class: "count" }, formatLevelCount(count)) : null) as HTMLButtonElement;
    buttons.push(btn);
  }

  if (pendingFocus && pendingFocus.botId === bot.id && pendingFocus.level === level && Date.now() < pendingFocus.until) {
    const targetBtn = buttons.find((b) => b.dataset.level === level);
    pendingFocus = null;
    if (targetBtn) queueMicrotask(() => { if (targetBtn.isConnected) targetBtn.focus(); });
  }

  return h("div", { class: "seg level-seg", role: "tablist", "aria-label": "Level" }, ...buttons);
}

function sourceIcon(kind: TreeNode["kind"]): string {
  if (kind === "pdf") return "pdf";
  if (kind === "image" || kind === "svg") return "image";
  if (kind === "app") return "app";
  return "file";
}

/** The Sources level view for an agent (ADR 0011). */
export function sourcesView(bot: BotStatus): Node {
  const s = store.get();
  const list = s.sourceList?.bot === bot.id ? s.sourceList : null;

  const head = [
    h("h1", null, "Sources"),
    h("p", { class: "sources-sub" }, `What ${bot.name}'s notes cite, and what came into its folder.`),
  ];

  if (!list) {
    return h("div", { class: "page-frame sources-view" }, ...head, skeletonLines(["45%", "90%", "75%"], { compact: true, label: "Loading sources" }));
  }

  if (list.sources.length === 0) {
    return h("div", { class: "page-frame sources-view" },
      ...head,
      h("p", { class: "sources-empty" },
        "No sources yet. Say where they live in ",
        h("a", {
          class: "sources-link",
          href: "#/settings",
          onclick: (e: MouseEvent) => { e.preventDefault(); go({ view: "settings" }); },
        }, "Settings"),
        ", under Layout."));
  }

  const rows = list.sources.map((src) => {
    const firstCite = src.cited_by[0];
    const citedText = firstCite
      ? `cited by ${firstCite.title}${src.cited_by.length > 1 ? ` +${src.cited_by.length - 1}` : ""}`
      : "";
    const meta = [ago(src.updated_at), citedText].filter(Boolean).join(" · ");
    return h("button", {
      class: "source-row",
      type: "button",
      title: src.path,
      onclick: () => go({ view: "page", path: src.path }),
    },
      h("span", { class: "room-source-icon" }, icon(sourceIcon(src.kind), 21)),
      h("span", { class: "source-body" },
        h("span", { class: "source-title" }, src.title),
        h("span", { class: "source-meta", title: src.updated_at }, meta)),
      icon("chevronRight", 16));
  });

  return h("div", { class: "page-frame sources-view" }, ...head, h("div", { class: "sources-list" }, ...rows));
}
