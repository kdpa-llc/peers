/**
 * Client state and the actions that change it. UI modules read the store and call these;
 * nothing else talks to the server.
 */
import { api, newKey, q } from "./lib/api.ts";
import { ChatDrafts, isLocalChatThread, shouldOpenCreatedThread } from "./lib/chat.ts";
import {
  agentNeedsCompanion, applyBotActivity, canDuoSidebarColumn, groupOrder, hasDuoSidebar, homeLayoutFor, levelFor, migrateTreeStorage, nextCompanionState, ownerOfPath, pageHeaderFor, sidebarFormFor, type CompanionAction, type PageHeaderSpec,
} from "./lib/agents.ts";
import { commentToolsFor, isCommenting, type Tool } from "./lib/comments.ts";
import { type DuoGeometry, type DuoPreference } from "./lib/duo.ts";
import {
  applyDuoToDom, clearUrlDuoOverride, detectBrowserDuo, readDuoPreference, saveDuoPreference,
} from "./lib/duo-browser.ts";
import { Store } from "./lib/store.ts";
import type { BotStatus, BotStreamEvent, BriefSettings, BriefStart, BriefStatus, ChatAttachment, Conversation, DeletedPageInfo, Layout, LiveThreadUpdate, Mentioned, Message, Note, PageData, PageVersionsResponse, Route, SourceRow, SpaceCard, SpaceInfo, StateResponse, T3Links, TaskView, ThreadView, TrailNote, TreeNode, UserInfo } from "./types.ts";
import { confirmDialog } from "./ui/common.ts";

export const HAS_TASKS = true;

export type Theme = "system" | "day" | "night";
export type { Tool } from "./lib/comments.ts";
export type TreeMode = "auto" | "pinned" | "floating";

export type State = {
  ready: boolean;
  needsPairing: boolean;
  vault: { id: string; name: string; owner: string; tz: string } | null;
  user: UserInfo | null;
  users: UserInfo[];
  layout: Layout | null;
  demo: boolean;
  engine: { kind: string; providers: { provider: string; ready: boolean; message?: string }[] } | null;
  t3Available: boolean;
  t3Origin: string | null;
  defaultModel: { provider?: string; model?: string; thinking?: string } | null;
  briefSettings: BriefSettings | null;
  briefStatus: BriefStatus | null;
  bots: BotStatus[];
  tree: TreeNode | null;
  /** Folder or page path → the agent that looks after it. */
  owners: Record<string, string>;
  /** Folder path → its front page (an app folder's: the page its app opens). */
  fronts: Record<string, string>;
  /** App folders (ADR 0006). */
  apps: string[];
  /** Generated content, edited only through its source. */
  readonly: string[];
  /** Sources: what came in. Agents read and cite them and never change them. */
  sources: string[];
  inbox: string | null;
  archive: string | null;
  changed: string[];
  deletedCount: number;
  expanded: Record<string, boolean>;
  agentExpanded: Record<string, boolean>;
  route: Route;
  page: PageData | null;
  pageError: string | null;
  deletedPage: DeletedPageInfo | null;
  notes: Note[];
  botId: string | null;
  pinned: boolean;
  /** The bot's conversations, newest first, and which bot they belong to. */
  threads: ThreadView[];
  threadsBot: string | null;
  /** The open conversation: a server ID, a local draft ID, or null while loading. */
  threadId: string | null;
  chatDraftRevision: number;
  chatThreadAdoption: { local: string; saved: string } | null;
  draftModel: { provider?: string; model?: string; thinking?: string } | null;
  conversation: Conversation | null;
  showThreads: boolean;
  tool: Tool;
  theme: Theme;
  treeMode: TreeMode;
  treeCollapsed: boolean;
  botCollapsed: boolean;
  companionPinned: boolean;
  companionAgent: string | null;
  treeOpen: boolean;
  duoInlineTreeHidden: boolean;
  tab: "home" | "agents" | "files";
  screen: "root" | "page" | "chat";
  chatFrom: "root" | "page";
  /** An explicit open of page chat also counts while the sheet is still closing. */
  pageChatOpenRevision: number;
  connection: "live" | "connecting" | "offline";
  today: any | null;
  todayError: string | null;
  tasks: { tasks: TaskView[]; total: number; truncated: boolean } | null;
  tasksError: string | null;
  selection: { text: string; path: string } | null;
  marking: boolean;
  /** Bumped when the page must re-render even if its data did not change (resize, theme). */
  layoutTick: number;
  /** The owner closed the demo-mode notice (a "Demo" pill by the brand stays). */
  demoHidden: boolean;
  sideView: "agents" | "files";
  agentFilter: string | null;
  showSource: boolean;
  editingPage: boolean;
  homeChat: boolean;
  space: SpaceInfo | null;
  trail: { path: string; card: SpaceCard } | null;
  trailData: { path: string; cardId: string; notes: TrailNote[] } | null;
  paneTab: "chat" | "comments";
  sourceList: { bot: string; sources: SourceRow[]; notes: number; truncated: boolean } | null;
  duoPreference: DuoPreference;
  duo: DuoGeometry;
};

export const saved = (key: string, fallback: string): string => {
  try { return localStorage.getItem(`peers.${key}`) ?? fallback; } catch { return fallback; }
};
const savedSideView = saved("sideView", "agents");
const savedAgentFilter = saved("agentFilter", "") || null;
const initialTreeStorage = (() => {
  try {
    return migrateTreeStorage(localStorage);
  } catch {
    return { treeMode: "auto" as TreeMode, compactTreeCollapsed: false };
  }
})();
function savedCompanionPinned(): boolean {
  const v = saved("companionPinned", "0");
  return v === "1" || v === "true";
}
const initialDuoPreference = readDuoPreference();
const initialDuoGeometry = detectBrowserDuo(initialDuoPreference);
const initialOrdinary = initialDuoGeometry.mode === "none"
  && (typeof matchMedia !== "function" || !matchMedia("(max-width: 819px)").matches);
export const persist = (key: string, value: string): void => {
  try { localStorage.setItem(`peers.${key}`, value); } catch { /* private mode */ }
};

function savedBoolMap(key: string): Record<string, boolean> {
  try {
    const raw = JSON.parse(saved(key, "{}"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function savedExpanded(): Record<string, boolean> {
  return savedBoolMap("expanded");
}

function savedAgentExpanded(): Record<string, boolean> {
  return savedBoolMap("agentExpanded");
}

function savedTheme(): Theme {
  const t = saved("theme", "system");
  return t === "day" || t === "night" || t === "system" ? t : "system";
}

export function recentPages(): string[] {
  try {
    const parsed = JSON.parse(saved("recent", "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === "string" && p.length > 0).slice(0, 8);
  } catch {
    return [];
  }
}

export const store = new Store<State>({
  ready: false,
  needsPairing: false,
  vault: null,
  user: null,
  users: [],
  layout: null,
  demo: false,
  engine: null,
  t3Available: false,
  t3Origin: null,
  defaultModel: null,
  briefSettings: null,
  briefStatus: null,
  bots: [],
  tree: null,
  owners: {},
  fronts: {},
  apps: [],
  readonly: [],
  sources: [],
  inbox: null,
  archive: null,
  changed: [],
  deletedCount: 0,
  expanded: savedExpanded(),
  agentExpanded: savedAgentExpanded(),
  route: { view: "today" },
  page: null,
  pageError: null,
  deletedPage: null,
  notes: [],
  botId: null,
  pinned: false,
  threads: [],
  threadsBot: null,
  threadId: null,
  chatDraftRevision: 0,
  chatThreadAdoption: null,
  draftModel: null,
  conversation: null,
  showThreads: false,
  tool: "read",
  theme: savedTheme(),
  treeMode: initialTreeStorage.treeMode,
  treeCollapsed: initialOrdinary ? false : initialTreeStorage.compactTreeCollapsed,
  botCollapsed: initialDuoGeometry.mode === "open-vertical"
    ? true
    : (initialDuoGeometry.mode === "folded-book" || initialDuoGeometry.mode === "folded-l")
      ? false
      : initialDuoGeometry.mode === "none"
        ? true
        : saved("botCollapsed", "0") === "1",
  companionPinned: savedCompanionPinned(),
  companionAgent: null,
  treeOpen: false,
  duoInlineTreeHidden: false,
  tab: "home",
  screen: "root",
  chatFrom: "root",
  pageChatOpenRevision: 0,
  connection: "connecting",
  today: null,
  todayError: null,
  tasks: null,
  tasksError: null,
  selection: null,
  marking: false,
  layoutTick: 0,
  demoHidden: saved("demoHidden", "0") === "1",
  sideView: savedSideView === "files" ? "files" : "agents",
  agentFilter: savedAgentFilter,
  showSource: false,
  editingPage: false,
  homeChat: initialDuoGeometry.mode === "folded-l",
  space: null,
  trail: null,
  trailData: null,
  paneTab: "chat",
  sourceList: null,
  duoPreference: initialDuoPreference,
  duo: initialDuoGeometry,
});

type CommentPage = Pick<State, "route" | "page" | "showSource" | "editingPage" | "bots" | "space">;

export function currentCommentTools(s: CommentPage = store.get()) {
  if (s.route.view !== "page" || !s.page || s.page.path !== s.route.path || s.showSource || s.editingPage) return [];
  return commentToolsFor(s.page.kind, levelFor(s.route, s.page, s.bots)?.level === "space",
    s.space?.path === s.page.path && s.space.spaceTools);
}

export function toggleCommenting(): void {
  const s = store.get();
  if (isCommenting(s)) {
    store.set({ tool: "read" });
    return;
  }
  const first = currentCommentTools(s)[0];
  if (first) store.set({ tool: first });
}

// ------------------------------------------------------------------ toasts

type ToastFn = (text: string, opts?: { error?: boolean; action?: { label: string; run: () => void } }) => void;
let toastImpl: ToastFn = () => {};
export function setToast(fn: ToastFn): void { toastImpl = fn; }
export const toast: ToastFn = (text, opts) => toastImpl(text, opts);
export function fail(err: unknown, opts?: { action?: { label: string; run: () => void } }): void {
  const message = err instanceof Error ? err.message : String(err);
  if (/pair this device/.test(message)) return;
  toast(message, { error: true, ...(opts?.action ? { action: opts.action } : {}) });
}

// ------------------------------------------------------------------ routing

function decodeHashPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.split("/").map((seg) => {
      try { return decodeURIComponent(seg); } catch { return seg; }
    }).join("/");
  }
}

export function routeFromHash(): Route {
  const h = decodeHashPath(location.hash.replace(/^#\/?/, ""));
  if (h.startsWith("p/")) return { view: "page", path: h.slice(2) };
  if (h.startsWith("sources/")) return { view: "sources", bot: h.slice(8) };
  if (h.startsWith("bot/")) return { view: "bot", id: h.slice(4) };
  if (h === "settings") return { view: "settings" };
  if (h === "tasks") return { view: "tasks" };
  if (h === "needs") return { view: "needs" };
  return { view: "today" };
}

const routeHistory: string[] = [];

export function encodeRoutePath(path: string): string {
  return path.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

function routeHash(route: Route): string {
  return route.view === "page" ? `#/p/${encodeRoutePath(route.path)}`
    : route.view === "sources" ? `#/sources/${encodeURIComponent(route.bot)}`
    : route.view === "bot" ? `#/bot/${encodeURIComponent(route.id)}`
    : route.view === "settings" ? "#/settings"
    : route.view === "needs" ? "#/needs"
    : route.view === "tasks" ? "#/tasks" : "#/today";
}

export function go(route: Route): void {
  const hash = routeHash(route);
  if (location.hash !== hash) location.hash = hash;
  else void applyRoute(route);
}

export async function applyRoute(route: Route, hash = routeHash(route)): Promise<void> {
  if (routeHistory[routeHistory.length - 1] === hash) {
    // Rerender, not a move.
  } else if (routeHistory.length >= 2 && routeHistory[routeHistory.length - 2] === hash) {
    routeHistory.pop();
  } else {
    routeHistory.push(hash);
  }
  const prevState = store.get();
  const prev = prevState.route;
  const pathChanged = prev.view !== route.view
    || (route.view === "page" && prev.view === "page" && prev.path !== route.path)
    || (route.view === "sources" && prev.view === "sources" && prev.bot !== route.bot)
    || (route.view === "bot" && prev.view === "bot" && prev.id !== route.id);
  const keepFoldChat = prevState.duo.mode === "folded-l" && route.view === "today";
  const ordinary = isOrdinaryMode(prevState);
  store.set({
    route,
    screen: route.view === "today" ? "root" : "page",
    treeOpen: false,
    selection: null,
    ...(pathChanged ? { showSource: false, editingPage: false, space: null, trail: null, trailData: null, paneTab: "chat", tool: "read" as const, duoInlineTreeHidden: false } : {}),
    ...(!ordinary && (route.view === "today" || route.view === "needs" || (prevState.duo.mode === "none" && (route.view === "tasks" || route.view === "settings"))) && prev.view !== route.view
      ? {
          homeChat: keepFoldChat,
          ...(prevState.duo.mode === "open-vertical" ? { botCollapsed: true } : {}),
        }
      : {}),
  });
  if (ordinary) {
    const agentId = routeAgentId(store.get(), route);
    if (agentId !== undefined) {
      applyCompanionAction("route", { route, agentId, routeChanged: pathChanged });
    }
  }
  if (route.view === "page") {
    store.set({ treeOpen: false, ...(pathChanged ? { deletedPage: null } : {}) });
    await openPage(route.path);
  } else if (route.view === "sources") {
    store.set({ treeOpen: false, page: null, notes: [], pageError: null, deletedPage: null, tool: "read" });
    if (!store.get().pinned) selectBot(route.bot);
    try {
      await loadSources(route.bot);
    } catch (err) {
      store.set({ pageError: err instanceof Error ? err.message : String(err) });
    }
  } else if (route.view === "bot") {
    store.set({ page: null, notes: [], pageError: null, deletedPage: null, tool: "read" });
    selectBot(route.id);
  } else {
    store.set({ page: null, notes: [], pageError: null, deletedPage: null, tool: "read" });
    if (route.view === "today") {
      await loadToday();
      if (!store.get().pinned) {
        const vb = store.get().bots.find((b) => b.kind === "vault");
        if (vb) selectBot(vb.id);
      }
    } else if (route.view === "tasks") {
      await loadTasks();
    } else if (route.view === "needs") {
      await loadToday().catch(() => {});
    }
  }
}

/** Show the chat. On the phone it is a pushed screen; on desktop it opens the pane. */
export function showChat(): void {
  const s = store.get();
  if (isOrdinaryMode(s)) {
    applyCompanionAction("open");
    store.set({
      screen: "chat",
      chatFrom: s.screen === "chat" ? s.chatFrom : s.screen,
    });
    return;
  }
  const chatFrom = s.screen === "chat" ? s.chatFrom : s.screen;
  store.set({
    botCollapsed: false,
    ...(chatFrom === "page" ? { pageChatOpenRevision: s.pageChatOpenRevision + 1 } : {}),
    ...(s.duo.mode === "open-vertical" || s.duo.mode === "open-horizontal" ? { treeOpen: false } : {}),
    ...(s.route.view === "today" || s.route.view === "tasks" || s.route.view === "settings" ? { homeChat: true } : {}),
    screen: "chat",
    chatFrom,
  });
}

/** Leave a pushed screen on the phone. */
export function goBack(): void {
  const s = store.get();
  if (s.screen === "chat" && routeHistory.at(-2) === "#/needs" && routeHistory.at(-1) === location.hash && location.hash.endsWith("/needs")) {
    history.back();
    return;
  }
  if (s.screen === "chat") {
    store.set({ screen: s.chatFrom });
    return;
  }
  if (routeHistory.length > 1) history.back();
  else go({ view: "today" });
}

/** Pick a root tab on the phone. */
export function showTab(tab: State["tab"]): void {
  store.set({
    tab,
    screen: "root",
    ...(tab === "agents" || tab === "files" ? { sideView: tab } : {}),
  });
  if (store.get().route.view !== "today") go({ view: "today" });
}

// ------------------------------------------------------------------ live steps and loaders

function applyThreadActivity(thread: ThreadView, event: LiveThreadUpdate): ThreadView {
  if (thread.id !== event.thread_id || thread.bot_id !== event.bot_id) return thread;
  const archived = "archived" in event ? event.archived ?? thread.archived : thread.archived;
  const state = "state" in event ? event.state
    : event.activity && !archived ? "working" : thread.state;
  const activity = state === "working" && !archived
    ? "activity" in event ? event.activity ?? undefined : thread.activity
    : undefined;
  return activity === thread.activity && state === thread.state && archived === thread.archived
    ? thread : { ...thread, activity, state, archived };
}

function patchActivity<T>(items: T[], patch: (item: T) => T): T[] {
  const updated = items.map(patch);
  return updated.some((item, index) => item !== items[index]) ? updated : items;
}

// Live updates received during an HTTP read survive the response. Keep the latest
// state and step per thread until the read settles.
const pendingActivityReads = new Set<Map<string, LiveThreadUpdate>>();

async function readWithActivity<T>(read: () => Promise<T>, patch: (data: T, event: LiveThreadUpdate) => T): Promise<T> {
  const events = new Map<string, LiveThreadUpdate>();
  pendingActivityReads.add(events);
  try {
    let data: T = await read();
    for (const event of events.values()) data = patch(data, event);
    return data;
  } finally {
    pendingActivityReads.delete(events);
  }
}

function patchTodayActivity<T extends { bots?: BotStatus[] }>(today: T, event: LiveThreadUpdate): T {
  if (!today.bots) return today;
  const bots = patchActivity(today.bots, (bot) => applyBotActivity(bot, event));
  return bots === today.bots ? today : { ...today, bots };
}

function patchConversationActivity(conv: Conversation, event: LiveThreadUpdate): Conversation {
  const thread = applyThreadActivity(conv.thread, event);
  if (thread === conv.thread) return conv;
  const clearLive = (thread.state !== "working" || thread.archived) && conv.live;
  return clearLive ? { ...conv, thread, live: null } : { ...conv, thread };
}

const pendingStreamReads = new Set<Map<string, BotStreamEvent>>();

async function readWithStream<T>(read: () => Promise<T>, patch: (data: T, event: BotStreamEvent) => T): Promise<T> {
  const events = new Map<string, BotStreamEvent>();
  pendingStreamReads.add(events);
  try {
    let data: T = await read();
    for (const event of events.values()) data = patch(data, event);
    return data;
  } finally {
    pendingStreamReads.delete(events);
  }
}

function patchConversationStream(conv: Conversation, event: BotStreamEvent): Conversation {
  if (conv.thread.id !== event.thread_id || conv.thread.bot_id !== event.bot_id) return conv;
  const live = conv.thread.state === "working" && !conv.thread.archived ? event.live : null;
  if (live === conv.live) return conv;
  return { ...conv, live };
}

export function updateThreadStream(event: BotStreamEvent): void {
  for (const events of pendingStreamReads) {
    events.delete(event.thread_id);
    events.set(event.thread_id, event);
  }
  const cur = store.get().conversation;
  if (!cur || cur.thread.id !== event.thread_id || cur.thread.bot_id !== event.bot_id) return;
  const next = patchConversationStream(cur, event);
  if (next !== cur) store.set({ conversation: next });
}

export function updateBotActivity(event: LiveThreadUpdate): void {
  const key = `${"activity" in event ? "activity" : "state"}:${event.thread_id}`;
  for (const events of pendingActivityReads) {
    events.delete(key);
    events.set(key, event);
  }
  store.set((s) => ({
    bots: patchActivity(s.bots, (bot) => applyBotActivity(bot, event)),
    today: s.today ? patchTodayActivity(s.today, event) : s.today,
  }));
  // Let page listeners handle agent status as a header update before notifying chat.
  // Combining these keys causes the page body to redraw during an activity event.
  queueMicrotask(() => {
    store.set((s) => ({
      threads: patchActivity(s.threads, (thread) => applyThreadActivity(thread, event)),
      conversation: s.conversation ? patchConversationActivity(s.conversation, event) : s.conversation,
    }));
  });
}

let stateInFlight: Promise<boolean> | null = null;
export function loadState(opts?: { timeoutMs?: number }): Promise<boolean> {
  if (stateInFlight) return stateInFlight;
  stateInFlight = (async () => {
    try {
      const s = await readWithActivity(() => api.get<StateResponse>("/api/state", opts), patchTodayActivity);
      store.set({
        vault: s.vault,
        user: s.user ?? null,
        users: s.users ?? [],
        layout: s.layout ?? null,
        demo: s.demo,
        engine: s.engine ?? null,
        t3Available: Boolean(s.t3?.available),
        t3Origin: s.settings?.t3_origin ?? null,
        bots: s.bots,
        defaultModel: s.settings.default_model,
        briefSettings: s.settings.brief ?? null,
        briefStatus: s.settings.brief_status ?? null,
        needsPairing: false,
        ready: true,
      });
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 401) {
        store.set({ needsPairing: true, ready: true });
        return false;
      }
      throw err;
    }
  })().finally(() => { stateInFlight = null; });
  return stateInFlight;
}

export async function saveBriefSettings(brief: BriefSettings): Promise<void> {
  await api.patch("/api/settings", { brief });
  store.set({ briefSettings: brief });
  await loadState();
}

export async function writeMorningBrief(): Promise<BriefStart> {
  const { status } = await api.post<{ status: BriefStart }>("/api/brief/write", {});
  await loadState();
  return status;
}

let botsTimer: number | undefined;
export function loadBotsSoon(): void {
  clearTimeout(botsTimer);
  botsTimer = window.setTimeout(() => { void loadState().catch(fail); }, 150);
}

let treeInFlight: Promise<void> | null = null;
export function loadTree(): Promise<void> {
  if (treeInFlight) return treeInFlight;
  treeInFlight = (async () => {
    const t = await api.get("/api/tree");
    store.set({
      tree: t.tree, owners: t.owners, fronts: t.fronts ?? {}, apps: t.apps ?? [], readonly: t.readonly ?? [], sources: t.sources ?? [],
      inbox: t.inbox ?? null, archive: t.archive ?? null, changed: t.changed,
      deletedCount: typeof t.deleted_count === "number" ? t.deleted_count : 0,
    });
  })().finally(() => { treeInFlight = null; });
  return treeInFlight;
}

let todayInFlight: Promise<void> | null = null;
export function loadToday(): Promise<void> {
  if (todayInFlight) return todayInFlight;
  todayInFlight = (async () => {
    try {
      const t = await readWithActivity(() => api.get<{ bots?: BotStatus[] }>("/api/today"), patchTodayActivity);
      store.set({ today: t, todayError: null });
    } catch (err) {
      if ((err as { status?: number })?.status !== 401) {
        store.set({ todayError: err instanceof Error ? err.message : String(err) });
      }
      throw err;
    }
  })().finally(() => { todayInFlight = null; });
  return todayInFlight;
}

let tasksInFlight: Promise<void> | null = null;
export function loadTasks(): Promise<void> {
  if (tasksInFlight) return tasksInFlight;
  tasksInFlight = (async () => {
    try {
      const t = await api.get<{ tasks: TaskView[]; total: number; truncated: boolean }>("/api/tasks");
      store.set({ tasks: t, tasksError: null });
    } catch (err) {
      if ((err as { status?: number })?.status !== 401) {
        store.set({ tasksError: err instanceof Error ? err.message : String(err) });
      }
      throw err;
    }
  })().finally(() => { tasksInFlight = null; });
  return tasksInFlight;
}

let sourcesSeq = 0;
export async function loadSources(botId: string): Promise<void> {
  const seq = ++sourcesSeq;
  const res = await api.get<{ sources: SourceRow[]; notes: number; truncated: boolean }>(`/api/bots/${encodeURIComponent(botId)}/sources`);
  if (seq !== sourcesSeq) return;
  store.set({ sourceList: { bot: botId, ...res } });
}

let trailSeq = 0;
export async function loadTrail(): Promise<void> {
  const s = store.get();
  const t = s.trail;
  if (!t) {
    if (s.trailData !== null) store.set({ trailData: null });
    return;
  }
  const card = t.card;
  if (!card.from.length) {
    store.set({ trailData: { path: t.path, cardId: card.id, notes: [] } });
    return;
  }
  const owner = s.page?.path === t.path ? s.page.owner : s.botId;
  if (!owner) {
    store.set({ trailData: { path: t.path, cardId: card.id, notes: [] } });
    return;
  }
  const seq = ++trailSeq;
  try {
    const from = card.from.join(";");
    const res = await api.get<{ notes: TrailNote[] }>(`/api/trail?bot=${q(owner)}&from=${q(from)}`);
    if (seq !== trailSeq) return;
    const latest = store.get().trail;
    if (!latest || latest.path !== t.path || latest.card.id !== card.id) return;
    store.set({ trailData: { path: t.path, cardId: card.id, notes: res.notes } });
  } catch (err) {
    if (seq === trailSeq) fail(err);
  }
}

store.on(["trail"], (s) => {
  if (!s.trail) {
    if (s.trailData !== null) store.set({ trailData: null });
    return;
  }
  store.set({
    trailData: null,
    botCollapsed: false,
    ...(isMobile() ? { screen: "chat", chatFrom: s.screen === "chat" ? s.chatFrom : s.screen } : {}),
  });
  void loadTrail();
});

const commentReads = new Map<string, Promise<{ notes: Note[] }>>();

export function fetchPageComments(path: string): Promise<{ notes: Note[] }> {
  const { vault, user } = store.get();
  const key = JSON.stringify([vault?.id, user?.id, path]);
  const pending = commentReads.get(key);
  if (pending) return pending;
  const read = api.get<{ notes: Note[] }>(`/api/annotations?path=${q(path)}`).finally(() => commentReads.delete(key));
  commentReads.set(key, read);
  return read;
}

export async function openPage(path: string, opts: { keepScroll?: boolean } = {}): Promise<void> {
  try {
    const [page, notes] = await Promise.all([
      api.get<PageData>(`/api/file?path=${q(path)}`),
      fetchPageComments(path).catch(() => ({ notes: [] })),
    ]);
    if (store.get().route.view !== "page" || (store.get().route as { path: string }).path !== path) return;
    const current = store.get().page;
    const samePage = current?.path === page.path;
    const sameContent = opts.keepScroll && samePage && current.hash === page.hash;
    const ownerChanged = samePage && current.owner !== page.owner;
    if (sameContent && !ownerChanged) {
      // Same content: keep the rendered page, its change marks and any mark in progress.
      store.set({ notes: notes.notes, pageError: null, deletedPage: null });
      return;
    }
    store.set({
      page: sameContent ? { ...page, change: current.change } : page,
      notes: notes.notes, pageError: null, deletedPage: null,
      ...(opts.keepScroll ? {} : { tool: "read" as Tool }),
    });
    if (!opts.keepScroll) {
      const isAppInternal = page.kind !== "app" && store.get().apps.some((a) => page.path.startsWith(`${a}/`));
      if (!isAppInternal) {
        persist("recent", JSON.stringify([page.path, ...recentPages().filter((p) => p !== page.path)].slice(0, 8)));
      }
    }
    expandTo(path);
    const { pinned, botId } = store.get();
    if (!pinned && (!opts.keepScroll || (ownerChanged && botId === current.owner))) selectBot(page.owner);
    if (!opts.keepScroll && isOrdinaryMode(store.get())) {
      applyCompanionAction("route", {
        route: store.get().route,
        agentId: page.owner ?? null,
        routeChanged: true,
      });
    }
    const sNow = store.get();
    const ownerBot = botById(page.owner);
    const wantsNoteSources = isOrdinaryMode(sNow) && page.kind === "page" && !page.source && (!sNow.tree || sNow.sources.length > 0);
    if (ownerBot && (ownerBot.space || wantsNoteSources) && (sNow.sourceList?.bot !== ownerBot.id || (opts.keepScroll && wantsNoteSources))) {
      void loadSources(ownerBot.id).catch(() => {});
    }
    // Opening a page is looking at it: what changed stays marked on screen, and is not
    // marked again next time.
    if (!sameContent && page.change && page.hash) void markSeen(page.path, page.hash);
  } catch (err) {
    if ((err as { status?: number })?.status === 404) {
      try {
        const res = await api.get<PageVersionsResponse>(`/api/file/versions?path=${q(path)}`);
        if (store.get().route.view !== "page" || (store.get().route as { path: string }).path !== path) return;
        if (res.deleted && res.deleted_at && res.versions.length > 0) {
          store.set({
            page: null,
            notes: [],
            pageError: null,
            deletedPage: {
              path,
              deleted_at: res.deleted_at,
              deleted_by: res.deleted_by ?? "",
              deleted_by_name: res.deleted_by_name ?? "",
              can_restore: res.can_restore !== false,
              versions: res.versions,
            },
          });
          return;
        }
      } catch {
        /* fall through to plain pageError */
      }
    }
    if (store.get().route.view !== "page" || (store.get().route as { path: string }).path !== path) return;
    store.set({ page: null, notes: [], deletedPage: null, pageError: err instanceof Error ? err.message : String(err) });
  }
}

export async function refreshPage(): Promise<void> {
  const r = store.get().route;
  if (r.view === "page") await openPage(r.path, { keepScroll: true });
}

export async function loadNotes(): Promise<void> {
  const page = store.get().page;
  if (!page) return;
  const notes = await fetchPageComments(page.path);
  const { route } = store.get();
  if (route.view === "page" && route.path === page.path) store.set({ notes: notes.notes });
}

export function expandTo(path: string): void {
  const parts = path.split("/");
  const expanded = { ...store.get().expanded };
  let changed = false;
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0, i).join("/");
    if (!expanded[folder]) { expanded[folder] = true; changed = true; }
  }
  if (changed) {
    store.set({ expanded });
    persist("expanded", JSON.stringify(expanded));
  }
}

export function toggleFolder(path: string): void {
  const expanded = { ...store.get().expanded, [path]: !store.get().expanded[path] };
  store.set({ expanded });
  persist("expanded", JSON.stringify(expanded));
}

/** Toggle a nested agent branch in the Agents navigation tree (expanded by default). */
export function toggleAgentBranch(botId: string): boolean {
  const cur = store.get().agentExpanded;
  const nextOpen = cur[botId] === false;
  const agentExpanded = { ...cur, [botId]: nextOpen };
  store.set({ agentExpanded });
  persist("agentExpanded", JSON.stringify(agentExpanded));
  return nextOpen;
}

/** Ensure ancestor agent branches are expanded when navigating to a nested child agent. */
export function expandAgentBranches(botIds: readonly string[]): void {
  const cur = store.get().agentExpanded;
  let changed = false;
  const next = { ...cur };
  for (const id of botIds) {
    if (next[id] === false) {
      next[id] = true;
      changed = true;
    }
  }
  if (!changed) return;
  store.set({ agentExpanded: next });
  persist("agentExpanded", JSON.stringify(next));
}

export async function markSeen(path: string, hash: string): Promise<void> {
  try {
    await api.post("/api/seen", { path, hash });
    store.set({ changed: store.get().changed.filter((p) => p !== path) });
  } catch { /* the mark comes back next time; nothing lost */ }
}

// ------------------------------------------------------------------ bots and conversations

/** With each bot, remember the last saved conversation and any local one open since. */
const lastThread = new Map<string, string>();
let selectedBriefThread: string | undefined;
const lastLocalThread = new Map<string, string>();
const localConversations = new Map<string, Conversation>();
const creatingThreads = new Map<string, Promise<string | undefined>>();
const threadListRequests = new Map<string, object>();
let chatSendOrder = 0;
export const chatDrafts = new ChatDrafts();

function rememberThread(botId: string, threadId: string): void {
  if (isLocalChatThread(threadId)) {
    lastLocalThread.set(botId, threadId);
  } else {
    lastLocalThread.delete(botId);
    lastThread.set(botId, threadId);
  }
}

function rememberedThread(botId: string): string | null {
  const local = lastLocalThread.get(botId);
  if (local && (localConversations.has(local) || chatDrafts.read(botId, local).text)) return local;
  return lastThread.get(botId) ?? null;
}

function createLocalThread(): string {
  return `draft:${newKey("chat")}`;
}

export function localChatThreads(botId: string): { id: string; title: string }[] {
  const ids = new Set(chatDrafts.localThreads(botId));
  for (const { thread } of localConversations.values()) {
    if (thread.bot_id === botId) ids.add(thread.id);
  }
  return [...ids].map((id) => ({
    id,
    title: localConversations.get(id)?.thread.title || chatDrafts.read(botId, id).text.trim().slice(0, 60) || "New conversation",
  }));
}

export function selectBot(id: string, opts: { pin?: boolean; threadId?: string } = {}): void {
  const s = store.get();
  if (opts.pin !== undefined) store.set({ pinned: opts.pin });
  if (s.botId === id && !opts.threadId && s.threadsBot === id) return;
  const threadId = opts.threadId ?? (s.botId === id ? s.threadId : rememberedThread(id));
  if (threadId !== selectedBriefThread) {
    selectedBriefThread = undefined;
    if (threadId) rememberThread(id, threadId);
  }
  store.set({
    botId: id, threadId,
    ...(s.botId !== id ? { threads: [], threadsBot: null, showThreads: false, draftModel: null } : {}),
    ...(s.botId !== id || s.threadId !== threadId ? { conversation: localConversations.get(threadId ?? "") ?? null } : {}),
  });
  void loadThreads(id).catch(fail);
}

export async function loadThreads(botId: string): Promise<void> {
  const request = {};
  threadListRequests.set(botId, request);
  const r = await readWithActivity(() => api.get<{ threads: ThreadView[] }>(`/api/bots/${botId}/threads`), (data, event) => ({
    threads: patchActivity(data.threads, (thread) => applyThreadActivity(thread, event)),
  }));
  const s = store.get();
  if (s.botId !== botId || threadListRequests.get(botId) !== request) return;
  let threadId = s.threadId;
  // No choice yet, or the open one is gone: the newest conversation.
  // Home and Settings can link directly to an archived brief outside this list.
  const linkedBrief = !!threadId && !s.showThreads && threadId === selectedBriefThread;
  if (!threadId || (!isLocalChatThread(threadId) && !linkedBrief && !r.threads.some((t) => t.id === threadId))) {
    selectedBriefThread = undefined;
    threadId = r.threads[0]?.id ?? createLocalThread();
  }
  if (!linkedBrief) rememberThread(botId, threadId);
  store.set({ threads: r.threads, threadsBot: botId, threadId });
  if (!isLocalChatThread(threadId)) await loadConversation(threadId);
}

let pollTimer: number | undefined;
const readInFlight = new Set<string>();
type NeedsChatRead = { hash: string; threadId: string; at?: string };
const needsChatReads = new Set<(read: NeedsChatRead) => void>();

export function onNeedsChatRead(listener: (read: NeedsChatRead) => void): void {
  needsChatReads.add(listener);
}

/** Whether the open conversation's chat messages are actually visible to the user right now. */
export function isChatVisible(s = store.get()): boolean {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  if (s.route.view === "needs") return false;
  if (s.showThreads) return false;
  if (s.paneTab === "comments" || (s.trail && levelFor(s.route, s.page, s.bots)?.level === "space")) return false;
  if (s.duo.mode === "folded-book") return !(s.route.view === "today" && !s.homeChat);
  if (s.duo.mode === "folded-l") return true;
  if (isMobile()) return s.screen === "chat";
  if (s.botCollapsed) return false;
  if ((s.route.view === "today" || (s.duo.mode === "none" && (s.route.view === "tasks" || s.route.view === "settings"))) && !s.homeChat) return false;
  return true;
}

/** Mark the currently visible conversation read up to its loaded reply timestamp. */
export function markVisibleThreadRead(): void {
  const s = store.get();
  const c = s.conversation;
  if (!c || !c.thread.unread || !isChatVisible(s)) return;
  const threadId = c.thread.id;
  if (isLocalChatThread(threadId)) return;
  const upTo = c.thread.last_run_at;
  const hash = location.hash;
  const key = `${threadId}:${upTo ?? ""}`;
  if (readInFlight.has(key)) return;
  readInFlight.add(key);
  void markThreadRead(threadId, upTo ?? undefined)
    .then(() => {
      if (hash.startsWith("#/chat/") && hash.endsWith("/needs")) {
        for (const listener of needsChatReads) listener({ hash, threadId, at: upTo });
      }
      const cur = store.get();
      if (cur.conversation?.thread.id === threadId && cur.conversation.thread.last_run_at === upTo && cur.conversation.thread.unread) {
        store.set({
          conversation: { ...cur.conversation, thread: { ...cur.conversation.thread, unread: false } },
          threads: cur.threads.map((t) => (t.id === threadId && t.last_run_at === upTo ? { ...t, unread: false } : t)),
        });
      }
      loadBotsSoon();
    })
    .catch(() => {})
    .finally(() => {
      readInFlight.delete(key);
    });
}

export function markThreadRead(threadId: string, upTo: string | undefined): Promise<void> {
  return api.post(`/api/threads/${encodeURIComponent(threadId)}/read`, upTo ? { up_to: upTo } : {});
}

store.on(["screen", "route", "homeChat", "botCollapsed", "paneTab", "trail", "showThreads"], () => {
  markVisibleThreadRead();
});

export async function loadConversation(threadId: string): Promise<void> {
  clearTimeout(pollTimer);
  const c = await readWithActivity(
    () => readWithStream(() => api.get<Conversation>(`/api/threads/${encodeURIComponent(threadId)}`), patchConversationStream),
    patchConversationActivity,
  );
  if (store.get().threadId !== threadId) return;
  const pending = (store.get().conversation?.thread.id === threadId ? store.get().conversation!.messages : [])
    .filter((m) => m.pending && !c.messages.some((x) => x.role === "owner" && x.text === m.text));
  store.set({ conversation: { ...c, messages: [...c.messages, ...pending] } });
  if (threadId !== selectedBriefThread || !c.thread.archived) rememberThread(c.thread.bot_id, threadId);
  markVisibleThreadRead();
  // A working bot's reply streams in: look again shortly.
  if (c.thread.state === "working") pollTimer = window.setTimeout(() => void loadConversation(threadId).catch(() => {}), 1500);
}

export function openThread(botId: string, threadId: string, opts: { brief?: boolean } = {}): void {
  selectedBriefThread = opts.brief ? threadId : undefined;
  selectBot(botId, { threadId });
  if (store.get().botId === botId) {
    store.set({ threadId, showThreads: false });
    if (isLocalChatThread(threadId)) clearTimeout(pollTimer);
    else void loadConversation(threadId).catch(fail);
  }
}

export function newConversation(): string | null {
  const botId = store.get().botId;
  if (!botId) return null;
  selectedBriefThread = undefined;
  clearTimeout(pollTimer);
  const threadId = createLocalThread();
  rememberThread(botId, threadId);
  store.set({ threadId, conversation: null, showThreads: false, draftModel: null });
  return threadId;
}

/** Give a folder or page agent its space, then open the space and its build conversation (SPACES.md P8, P12). */
export async function giveSpace(botId: string): Promise<void> {
  const bot = botById(botId);
  if (!bot || bot.kind === "vault" || bot.archived || bot.space) return;
  const ok = await confirmDialog(
    `Give ${bot.name} a space?`,
    `${bot.name} will build a page from its notes and keep it up to date. You can remove the folder at any time.`,
    "Give a space",
  );
  if (!ok) return;
  try {
    const res = await api.post<{ space: { root: string; entry: string }; thread_id: string }>(
      `/api/bots/${encodeURIComponent(botId)}/space`,
    );
    await Promise.all([loadTree(), loadState()]);
    go({ view: "page", path: res.space.entry });
    openThread(botId, res.thread_id);
    if (!isMobile()) store.set({ botCollapsed: false, paneTab: "chat", companionAgent: botId });
  } catch (err) {
    fail(err);
  }
}

export async function setThreadModel(
  threadId: string,
  model: { provider?: string; model?: string; thinking?: string },
): Promise<boolean> {
  const botId = store.get().botId;
  try {
    await api.post(`/api/threads/${encodeURIComponent(threadId)}/model`, { model });
    if (botId && store.get().botId === botId) await loadThreads(botId);
    return true;
  } catch (err) {
    fail(err);
    return false;
  }
}

/**
 * Send to the open conversation with the bot (or start one). Bots named with @ get the
 * message too, each in a conversation of its own.
 */
export async function sendMessage(
  botId: string,
  text: string,
  context?: { path?: string; selection?: string; attachment_ids?: string[] },
  opts?: { askMessageId?: string; draftText?: string; attachments?: ChatAttachment[] },
): Promise<Mentioned[]> {
  const s = store.get();
  const origin = s.botId === botId ? s.threadId ?? newConversation() : null;
  const local = origin && isLocalChatThread(origin) ? origin : null;
  let into = local ? undefined : origin ?? undefined;
  const model = !into && s.botId === botId && s.draftModel ? s.draftModel : undefined;
  const client_key = newKey("msg");
  const sendOrder = ++chatSendOrder;
  const optimistic: Message = {
    id: client_key,
    role: "owner",
    text: text || (opts?.attachments?.length ? "Please review the attached file(s)." : ""),
    at: new Date().toISOString(),
    streaming: false,
    pending: true,
    ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
    ...(s.user ? { author_id: s.user.id, author_name: s.user.name } : {}),
  };
  if (local) {
    const now = optimistic.at;
    const c = localConversations.get(local) ?? {
      thread: { id: local, bot_id: botId, title: text.slice(0, 60), origin: "chat", state: "working", created_at: now, updated_at: now, unread: false, archived: false },
      messages: [], notes: [],
    } satisfies Conversation;
    const next = { ...c, messages: [...c.messages, optimistic] };
    localConversations.set(local, next);
    if (store.get().threadId === local) store.set({ conversation: next });
  } else if (s.conversation && into && s.conversation.thread.id === into) {
    store.set({ conversation: { ...s.conversation, messages: [...s.conversation.messages, optimistic] } });
  }

  // A fast follow-up waits for this conversation's first ID. If that send fails, the
  // next message can create the conversation, with the failed draft still belonging to it.
  let finishCreation: ((id?: string) => void) | undefined;
  if (local) {
    let prior = creatingThreads.get(local);
    while (prior && !into) {
      into = await prior;
      prior = creatingThreads.get(local);
    }
    if (!into) {
      const created = new Promise<string | undefined>((resolve) => { finishCreation = resolve; });
      creatingThreads.set(local, created);
    }
  }

  let r: { thread_id: string; mentioned: Mentioned[] };
  try {
    r = await api.post(`/api/bots/${botId}/messages`, {
      text, client_key, context,
      ...(into ? { thread_id: into } : {}),
      ...(!into && model ? { model } : {}),
      ...(opts?.askMessageId ? { ask_message_id: opts.askMessageId } : {}),
    });
  } catch (err) {
    const cur = store.get();
    if (local && finishCreation) {
      const c = localConversations.get(local);
      const next = c && { ...c, messages: c.messages.filter((m) => m.id !== client_key) };
      if (next?.messages.length) localConversations.set(local, next);
      else localConversations.delete(local);
      if (cur.threadId === local) store.set({ conversation: next?.messages.length ? next : null });
      creatingThreads.delete(local);
      finishCreation();
    } else if (cur.conversation && cur.threadId === into) {
      store.set({ conversation: { ...cur.conversation, messages: cur.conversation.messages.filter((m) => m.id !== client_key) } });
    }
    const draftThread = into ?? local;
    if (draftThread && opts?.draftText !== undefined) {
      chatDrafts.restore(botId, draftThread, opts.draftText, sendOrder);
      store.set({ chatDraftRevision: cur.chatDraftRevision + 1 });
    }
    throw err;
  }

  const cur = store.get();
  if (local && finishCreation) {
    const pending = localConversations.get(local);
    localConversations.delete(local);
    chatDrafts.move(botId, local, r.thread_id);
    if (lastLocalThread.get(botId) === local) rememberThread(botId, r.thread_id);
    store.set({ chatDraftRevision: cur.chatDraftRevision + 1 });
    if (cur.botId === botId && shouldOpenCreatedThread(local, cur.threadId)) {
      rememberThread(botId, r.thread_id);
      store.set({
        threadId: r.thread_id,
        chatThreadAdoption: { local, saved: r.thread_id },
        conversation: pending ? { ...pending, thread: { ...pending.thread, id: r.thread_id } } : null,
        ...(model ? { draftModel: null } : {}),
      });
    }
    creatingThreads.delete(local);
    finishCreation(r.thread_id);
  }
  // A failed read after the POST succeeds must never restore a sent message as a draft.
  if (store.get().botId === botId) await loadThreads(botId).catch(fail);
  for (const m of r.mentioned) {
    toast(`Also sent to ${m.name}`, { action: { label: "Open", run: () => { openThread(m.bot_id, m.thread_id); showChat(); } } });
  }
  return r.mentioned;
}

/**
 * Start a new conversation with a bot without switching the currently open chat until opened.
 * Used by the command bar's "Ask Vault" and "Capture a note".
 */
export async function sendNewMessage(
  botId: string,
  text: string,
): Promise<{ threadId: string; mentioned: Mentioned[] }> {
  const client_key = newKey("msg");
  const r = await api.post<{ thread_id: string; mentioned: Mentioned[] }>(`/api/bots/${encodeURIComponent(botId)}/messages`, {
    text,
    client_key,
  });
  for (const m of r.mentioned) {
    toast(`Also sent to ${m.name}`, { action: { label: "Open", run: () => { openThread(m.bot_id, m.thread_id); showChat(); } } });
  }
  return { threadId: r.thread_id, mentioned: r.mentioned };
}

export type AskAnswerResult = "sent" | "already-answered";

/** Send a picked answer (A6) as the owner's next message in that conversation. */
export async function answerAsk(
  botId: string,
  threadId: string,
  text: string,
  askMessageId?: string,
  onPostAnswered?: (result: AskAnswerResult) => void,
  opts: { notify?: boolean } = {},
): Promise<void> {
  try {
    await api.post(`/api/bots/${encodeURIComponent(botId)}/messages`, {
      text,
      thread_id: threadId,
      client_key: newKey("msg"),
      ...(askMessageId ? { ask_message_id: askMessageId } : {}),
    });
  } catch (err) {
    if ((err as { status?: number })?.status === 409) {
      onPostAnswered?.("already-answered");
      if (opts.notify !== false) toast("Already answered");
      await loadToday();
      if (store.get().threadId === threadId) await loadConversation(threadId);
      return;
    }
    throw err;
  }
  onPostAnswered?.("sent");
  if (opts.notify !== false) {
    const name = botById(botId)?.name ?? "agent";
    toast(`Sent to ${name}`, {
      action: {
        label: "Open",
        run: () => {
          openThread(botId, threadId);
          store.set({ homeChat: true, botCollapsed: false });
          showChat();
        },
      },
    });
  }
  await loadToday();
  if (store.get().threadId === threadId) await loadConversation(threadId);
}

const T3_PAIR_WINDOW_MS = 24 * 3600_000;

/**
 * Open the embedded T3 (or a specific conversation in it) in a new tab (ADR 0010).
 * Opens the tab synchronously inside the click so phones do not block it.
 */
export async function openInT3(threadId?: string): Promise<void> {
  if (saved("t3Warned", "0") !== "1") {
    const ok = await confirmDialog(
      "Open in T3?",
      "T3 shows everything the agents can do, with a terminal. What you start there does not show in Peers.",
      "Open T3",
    );
    if (!ok) return;
    persist("t3Warned", "1");
  }
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    const links = await api.post<T3Links>("/api/t3/link", threadId ? { thread_id: threadId } : {});
    const rawPaired = saved("t3Paired", "");
    const pairedAt = rawPaired ? (/^\d+$/.test(rawPaired) ? Number(rawPaired) : Date.parse(rawPaired)) : 0;
    const paired = Number.isFinite(pairedAt) && pairedAt > 0 && Date.now() - pairedAt < T3_PAIR_WINDOW_MS;
    const target = paired ? (links.thread_url ?? links.url) : links.pair_url;
    if (tab) {
      if (!paired) persist("t3Paired", String(Date.now()));
      tab.location.href = target;
    } else {
      const opened = window.open(target, "_blank", "noopener");
      if (opened) {
        if (!paired) persist("t3Paired", String(Date.now()));
      } else {
        toast("Allow pop-ups to open T3", { error: true });
      }
    }
  } catch (err) {
    tab?.close();
    fail(err);
  }
}

// ------------------------------------------------------------------ theme

export function applyTheme(theme: Theme): void {
  const night = theme === "night" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = night ? "night" : "day";
  const meta = document.querySelector('meta[name="theme-color"]');
  meta?.setAttribute("content", night ? "#0E1626" : "#EEF2F7");
}

export function setTheme(theme: Theme): void {
  store.set({ theme });
  persist("theme", theme);
  applyTheme(theme);
  store.set({ layoutTick: store.get().layoutTick + 1 });
}

// ------------------------------------------------------------------ helpers

export function botById(id: string | null | undefined): BotStatus | undefined {
  return id ? store.get().bots.find((b) => b.id === id) : undefined;
}

const NO_AGENTS: string[] = [];
let groupsCache: { bots: BotStatus[]; agents: string[]; result: string[] } | null = null;

export function agentGroups(): string[] {
  const s = store.get();
  const agents = s.layout?.agents ?? NO_AGENTS;
  if (groupsCache && groupsCache.bots === s.bots && groupsCache.agents === agents) {
    return groupsCache.result;
  }
  const result = groupOrder(s.bots, agents);
  groupsCache = { bots: s.bots, agents, result };
  return result;
}

function duoSignature(d: DuoGeometry): string {
  const segKey = d.segments?.map((s) => `${Math.round(s.left)},${Math.round(s.top)},${Math.round(s.width)},${Math.round(s.height)}`).join(";") ?? "";
  return `${d.mode}|${d.source}|${d.posture}|${d.foldAxis}|${d.hingePx}|${d.singlePane ? 1 : 0}|${d.dualPane ? 1 : 0}|${d.drawerTree ? 1 : 0}|${d.coverRail}|${d.coverRailWidth}|${d.coverRailTopClear}|${d.coverRailBottomClear}|${d.standalone ? 1 : 0}|${segKey}`;
}

export function syncDuo(bumpIfUnchanged = false): void {
  const s = store.get();
  const next = detectBrowserDuo(s.duoPreference);
  const changed = duoSignature(next) !== duoSignature(s.duo);
  applyDuoToDom(next, typeof document !== "undefined" ? document.getElementById("app") : null);
  if (!changed) {
    if (bumpIfUnchanged) store.set({ layoutTick: s.layoutTick + 1 });
    return;
  }
  const modeChanged = next.mode !== s.duo.mode;
  let patch: Partial<State> = { duo: next, layoutTick: s.layoutTick + 1 };
  if (modeChanged) {
    patch.duoInlineTreeHidden = false;
    const leavingSinglePane = s.duo.singlePane && !next.singlePane;
    const enteringSinglePane = !s.duo.singlePane && next.singlePane;
    const normalizedScreen = (leavingSinglePane || enteringSinglePane) && s.screen === "chat"
      ? (s.route.view === "today" ? "root" : "page")
      : s.screen;
    if (next.mode === "open-vertical") {
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
        botCollapsed: s.screen !== "chat",
      };
    } else if (next.mode === "folded-book") {
      const keepBookChat = s.route.view === "today"
        ? s.screen === "chat"
        : (s.route.view === "tasks" || s.route.view === "settings" || s.route.view === "needs");
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
        botCollapsed: false,
        ...(s.route.view === "today" || s.route.view === "tasks" || s.route.view === "settings" ? { homeChat: keepBookChat } : {}),
      };
    } else if (next.mode === "folded-l") {
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
        botCollapsed: false,
        ...(s.route.view === "today" || s.route.view === "tasks" || s.route.view === "settings" ? { homeChat: true } : {}),
      };
    } else if (enteringSinglePane) {
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
      };
    } else if (s.duo.mode === "open-vertical") {
      const enteringOrdinary = next.mode === "none" && !matchMedia("(max-width: 819px)").matches;
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
        botCollapsed: s.screen === "chat"
          ? false
          : enteringOrdinary
            ? true
            : saved("botCollapsed", "0") === "1",
      };
    } else if (leavingSinglePane) {
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
        ...(s.screen === "chat" ? { botCollapsed: false } : {}),
      };
    } else if (next.mode === "none" && (s.duo.mode === "folded-book" || s.duo.mode === "folded-l")) {
      const isGlobal = s.route.view === "today" || s.route.view === "tasks" || s.route.view === "settings" || s.route.view === "needs";
      patch = {
        ...patch,
        screen: normalizedScreen,
        treeOpen: false,
        ...(isGlobal ? { homeChat: false, botCollapsed: true } : {}),
      };
    }
  }
  store.set(patch);
}

export function setDuoPreference(pref: DuoPreference): void {
  clearUrlDuoOverride();
  saveDuoPreference(pref);
  store.set({ duoPreference: pref });
  syncDuo(true);
}

export function isMobile(): boolean {
  const d = store.get().duo;
  return d.mode !== "none" ? d.singlePane : matchMedia("(max-width: 819px)").matches;
}

export function isOrdinaryMode(s: State = store.get()): boolean {
  return s.duo.mode === "none" && !isMobile();
}

/** Active page header specification for the current viewport and iPhone Duo posture (LAYOUT.md C9.1, C13.2, C15.1). */
export function currentPageHeader(s: State = store.get()): PageHeaderSpec {
  return pageHeaderFor(s.duo.mode, s.duo.coverRail !== "none", s.duo.mode === "none" && isMobile());
}

/** True for Duo positions that use the floating Duo command bar (every Duo mode except Safari upright cover without column). */
export function isDuoNewHome(s: Pick<State, "duo"> = store.get()): boolean {
  return s.duo.mode !== "none" && !(s.duo.mode === "closed-portrait" && s.duo.coverRail === "none");
}

/** True on the ordinary phone (< 820 px) and the two closed Duo positions without an owned column (LAYOUT.md C14). */
export function isPhoneTabMode(s: Pick<State, "duo"> = store.get()): boolean {
  if (s.duo.mode === "none") return isMobile();
  return (s.duo.mode === "closed-portrait" || s.duo.mode === "closed-landscape") && s.duo.coverRail === "none";
}

/** True for the three open iPhone Duo positions that share the crew rail (LAYOUT.md C11.1). */
export function isDuoOpenRail(s: State = store.get()): boolean {
  return hasDuoSidebar(s.duo.mode);
}

/** True when Tasks or Settings can put the sidebar in a column (LAYOUT.md §17.5). */
export function canDuoInlineTree(s: State = store.get()): boolean {
  return canDuoSidebarColumn(s.duo.mode, s.route.view, s.botCollapsed);
}

/** Resolve the owning agent id for a route: null on global views, undefined while page owners have not loaded yet. */
export function routeAgentId(s: State, route: Route): string | null | undefined {
  if (route.view === "today" || route.view === "tasks" || route.view === "settings" || route.view === "needs") return null;
  if (route.view === "bot") return route.id;
  if (route.view === "sources") return route.bot;
  if (s.page && s.page.path === route.path && s.page.owner) return s.page.owner;
  if (Object.keys(s.owners).length > 0) return ownerOfPath(route.path, s.owners, s.bots) ?? null;
  return undefined;
}

export function currentPlaceBot(s: State = store.get()): BotStatus | undefined {
  const id = routeAgentId(s, s.route);
  return id ? botById(id) : undefined;
}

export function isCompanionOpen(s: State = store.get()): boolean {
  if (isOrdinaryMode(s)) {
    const isGlobal = s.route.view === "today" || s.route.view === "tasks" || s.route.view === "settings" || s.route.view === "needs";
    return isGlobal ? (s.homeChat && !s.botCollapsed) : !s.botCollapsed;
  }
  return !s.botCollapsed;
}

const SIDEBAR_COMPANION_QUERY = "(max-width: 1180px)";

export function sidebarForm(s: State = store.get()): ReturnType<typeof sidebarFormFor> {
  return sidebarFormFor({
    ordinary: isOrdinaryMode(s),
    floating: isTreeFloating(s),
    treeOpen: s.treeOpen,
    companionBlocksPin: isCompanionOpen(s) && matchMedia(SIDEBAR_COMPANION_QUERY).matches,
    duo: { mode: s.duo.mode, view: s.route.view, chatClosed: s.botCollapsed, columnHidden: s.duoInlineTreeHidden },
  });
}

export function isPanelPinnedNow(s: State = store.get()): boolean {
  return sidebarForm(s) === "pinned";
}

export function applyCompanionAction(
  action: CompanionAction,
  opts: { route?: Route; agentId?: string | null; routeChanged?: boolean } = {},
): void {
  const s = store.get();
  const route = opts.route ?? s.route;
  const resolved = opts.agentId !== undefined ? opts.agentId : routeAgentId(s, route);
  const agentId = resolved === undefined ? null : resolved;
  const bot = agentId ? botById(agentId) : undefined;
  const out = nextCompanionState({
    action,
    route,
    agentId,
    agentNeeds: agentNeedsCompanion(bot),
    pinned: s.companionPinned,
    lastAgent: s.companionAgent,
    lastOpen: isCompanionOpen(s),
    lastHomeChat: s.homeChat,
    ...(opts.routeChanged !== undefined ? { routeChanged: opts.routeChanged } : {}),
  });
  if (out.pinned !== s.companionPinned) persist("companionPinned", out.pinned ? "1" : "0");
  store.set({
    botCollapsed: !out.open,
    companionPinned: out.pinned,
    homeChat: out.homeChat,
    companionAgent: out.lastAgent,
    ...(out.open ? { treeOpen: false } : {}),
  });
}

export function openCompanion(): void {
  applyCompanionAction("open");
}

export function closeCompanion(): void {
  applyCompanionAction("close");
}

export function toggleCompanion(): void {
  applyCompanionAction("toggle");
}

export function toggleCompanionPin(): void {
  applyCompanionAction("pin");
}

export function allFiles(): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (n: TreeNode | null): void => {
    if (!n) return;
    if (n.type === "file") out.push(n);
    for (const c of n.children ?? []) walk(c);
  };
  walk(store.get().tree);
  return out;
}

/** Obsidian-style resolution: exact path, path + .md, then shortest path ending in the name. */
export function resolveWiki(target: string, fromPath?: string): string | undefined {
  const files = allFiles().map((f) => f.path);
  const t = target.replace(/^\/+/, "");
  const candidates = [t, `${t}.md`];
  if (fromPath) {
    const dir = fromPath.split("/").slice(0, -1).join("/");
    if (dir) candidates.unshift(`${dir}/${t}`, `${dir}/${t}.md`);
  }
  for (const c of candidates) if (files.includes(c)) return c;
  const name = t.split("/").pop()!.toLowerCase();
  const matches = files.filter((f) => {
    const base = f.split("/").pop()!.toLowerCase();
    return base === name || base === `${name}.md` || f.toLowerCase().endsWith(`/${t.toLowerCase()}`) || f.toLowerCase().endsWith(`/${t.toLowerCase()}.md`);
  });
  matches.sort((a, b) => a.length - b.length);
  return matches[0];
}

export function resolveRelative(href: string, fromPath: string): string {
  if (href.startsWith("/")) return href.replace(/^\/+/, "");
  const parts = fromPath.split("/").slice(0, -1);
  for (const seg of href.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

export function isTreeFloating(s: State = store.get()): boolean {
  if (isMobile()) return false;
  if (s.duo.mode !== "none") return s.duo.drawerTree;
  if (s.treeMode === "pinned") return false;
  if (s.treeMode === "floating") return true;
  return !matchMedia("(min-width: 1440px)").matches;
}

export function toggleTreePin(): void {
  const s = store.get();
  if (s.duo.mode !== "none") return;
  const willPin = isOrdinaryMode(s) ? !isPanelPinnedNow(s) : isTreeFloating(s);
  const next: TreeMode = willPin ? "pinned" : "floating";
  const narrow = matchMedia(SIDEBAR_COMPANION_QUERY).matches;
  persist("treeMode", next);
  store.set({
    treeMode: next,
    treeCollapsed: false,
    treeOpen: false,
  });
  if (willPin && narrow && isCompanionOpen(s)) {
    closeCompanion();
  }
}

export const rawUrl = (path: string): string => `/api/raw?path=${q(path)}`;

export const COLOR_VAR: Record<string, string> = {
  teal: "var(--hue-teal)", indigo: "var(--hue-indigo)", amber: "var(--hue-amber)", rose: "var(--hue-rose)",
  green: "var(--hue-green)", violet: "var(--hue-violet)", slate: "var(--hue-slate)", orange: "var(--hue-orange)",
  red: "var(--hue-red)", sky: "var(--hue-sky)", brown: "var(--hue-brown)", yellow: "var(--hue-yellow)",
};
