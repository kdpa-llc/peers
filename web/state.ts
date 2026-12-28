/**
 * Client state and the actions that change it. UI modules read the store and call these;
 * nothing else talks to the server.
 */
import { decisionKey, deliveryLabel, type DecisionReceipt, type DecisionStatus, type Delivery } from "./lib/decisions.ts";
import { WikiIndex } from "../src/vault/wiki.ts";
import { api, bindReader, newKey, q } from "./lib/api.ts";
import { ChatDrafts, isLocalChatThread, MAX_CHAT_FILES, shouldOpenCreatedThread } from "./lib/chat.ts";
import {
  agentNeedsCompanion, applyBotActivity, canDuoSidebarColumn, groupOrder, hasDuoSidebar, levelFor,
  migrateTreeStorage, nextCompanionState, ownerOfPath, pageHeaderFor, sidebarFormFor, type CompanionAction,
  type PageHeaderSpec,
} from "./lib/agents.ts";
import { commentToolsFor, isCommenting, type Tool } from "./lib/comments.ts";
import { type DuoGeometry, type DuoPreference } from "./lib/duo.ts";
import {
  applyDuoToDom, clearUrlDuoOverride, detectBrowserDuo, readDuoPreference, saveDuoPreference,
} from "./lib/duo-browser.ts";
import { same, unchanged } from "./lib/same.ts";
import { Store } from "./lib/store.ts";
import { parseTasksRouteHash, tasksRouteHash } from "./lib/tasks.ts";
import type { BotStatus, BotStreamEvent, BriefSettings, BriefStart, BriefStatus, ChatAttachment, Conversation, DeletedPageInfo, Layout, LiveThreadUpdate, Mentioned, Message, Note, PageData, PageVersionsResponse, Route, SourceRow, SpaceCard, SpaceInfo, StateResponse, T3Links, TaskList, ThreadView, TrailNote, TreeNode, UserInfo } from "./types.ts";
import { confirmDialog } from "./ui/common.ts";

export type Theme = "system" | "day" | "night";
export type { Tool } from "./lib/comments.ts";
type TreeMode = "auto" | "pinned" | "floating";

export type State = {
  ready: boolean;
  /** Cursor of the latest state response, used to start a new live stream. */
  eventCursor?: string;
  needsPairing: boolean;
  vault: { id: string; name: string; owner: string; tz: string; connections?: boolean } | null;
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
  /** Manifest-declared Spaces, including any without a current agent. */
  spaceApps: string[];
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
  /** Only the current reader's pins. Null when unsupported or not loaded. */
  homePins: string[] | null;
  todayError: string | null;
  tasks: TaskList | null;
  tasksError: string | null;
  selection: { text: string; path: string } | null;
  marking: boolean;
  /** Bumped when the page must re-render even if its data did not change (resize, theme). */
  layoutTick: number;
  /** The owner closed the demo-mode notice (a "Demo" pill by the brand stays). */
  demoHidden: boolean;
  sideView: "agents" | "files";
  filesFolder?: string;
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

function recentKey(): string {
  const { user, vault } = store.get();
  return user && vault
    ? "recent." + vault.id + "." + user.id : "recent";
}

export function recentPages(): string[] {
  try {
    const parsed = JSON.parse(saved(recentKey(), "[]"));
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
  spaceApps: [],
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
  homePins: null,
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
  const raw = location.hash.replace(/^#\/?/, "");
  const tasksRoute = parseTasksRouteHash(raw);
  if (tasksRoute) return tasksRoute;
  const h = decodeHashPath(raw);
  if (h.startsWith("p/")) return { view: "page", path: h.slice(2) };
  if (h.startsWith("sources/")) return { view: "sources", bot: h.slice(8) };
  if (h.startsWith("bot/")) {
    const target = /^bot\/([\w-]+)\/trigger\/(.+)$/s.exec(h);
    return target ? { view: "bot", id: target[1]!, trigger: target[2]! } : { view: "bot", id: h.slice(4) };
  }
  if (h === "settings") return { view: "settings" };
  if (h === "needs") return { view: "needs" };
  if (h === "needs/updates") return { view: "needs", updates: true };
  return { view: "today" };
}

const routeHistory: string[] = [];
export function tasksFromPage(): boolean { return routeHistory.at(-2)?.startsWith("#/p/") === true; }

export function encodeRoutePath(path: string): string {
  return path.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

export function routeHash(route: Route): string {
  return route.view === "page" ? `#/p/${encodeRoutePath(route.path)}`
    : route.view === "sources" ? `#/sources/${encodeURIComponent(route.bot)}`
    : route.view === "bot" ? `#/bot/${encodeURIComponent(route.id)}` + (route.trigger ? `/trigger/${encodeURIComponent(route.trigger)}` : "")
    : route.view === "settings" ? "#/settings"
    : route.view === "needs" ? (route.updates ? "#/needs/updates" : "#/needs")
    : route.view === "tasks" ? tasksRouteHash(route.bot, route) : "#/today";
}

// An entry contains only an opaque visit id and its position. Files opened
// inside a project still have a real Back path. A later level switch returns
// to the original entry and replaces it, even after several linked notes.
const readingSession = newKey("reading");
type ProjectVisit = { session: string; key: string; depth: number };
function projectVisit(): ProjectVisit | undefined {
  const visit: ProjectVisit | undefined = history.state?.roomsProject;
  return visit?.session === readingSession ? visit : undefined;
}
let levelSwitch: { key: string; depth: number; route: Route; from: string } | undefined;

export function go(route: Route): void {
  const hash = routeHash(route);
  if (route.view === "page" && location.hash !== hash && !history.state?.roomsSearch) {
    const s = store.get();
    const source = levelFor(s.route, s.page, s.bots);
    if (source && ownerOfPath(route.path, s.owners, s.bots) === source.bot.id) {
      const current = projectVisit();
      const parent = current ?? { session: readingSession, key: newKey("visit"), depth: 0 };
      if (!current) history.replaceState({ ...history.state, roomsProject: parent }, "");
      history.pushState({ roomsProject: { ...parent, depth: parent.depth + 1 } }, "", hash);
      // A link can lead back to the same note via another path. It remains
      // a real push even when its hash happens to equal the previous entry.
      routeHistory.push(hash);
      void applyRoute(route).catch(fail);
      return;
    }
  }
  if (location.hash !== hash) location.hash = hash;
  else void applyRoute(route);
}

/** Change a level inside the same project without making Back traverse the levels. */
export function replaceLevel(route: Route): void {
  const visit = projectVisit();
  if (visit && visit.depth && visit.depth < routeHistory.length) {
    if (levelSwitch?.key === visit.key) {
      levelSwitch.route = route;
      return;
    }
    levelSwitch = { key: visit.key, depth: visit.depth, route, from: location.hash };
    history.go(-visit.depth);
    return;
  }
  const hash = routeHash(route);
  history.replaceState(history.state, "", hash);
  if (routeHistory.length) routeHistory[routeHistory.length - 1] = hash;
  void applyRoute(route).catch(fail);
}

/** Update the current route and hash in place without adding a history entry or reloading data. */
export function replaceRoute(route: Route): void {
  const hash = routeHash(route);
  if (location.hash !== hash) {
    history.replaceState(history.state, "", hash);
    if (routeHistory.length) routeHistory[routeHistory.length - 1] = hash;
  }
  store.set({ route });
}

export async function applyRoute(route: Route, hash = routeHash(route), bootHome = false): Promise<void> {
  // Tab changes are root selections. Record the invoking tab on this history entry,
  // so Back from a file, question or setting returns to the same directory.
  if (route.view === "today" && !history.state?.roomsTab) {
    history.replaceState({ ...history.state, roomsTab: store.get().tab, roomsDir: currentFolderKey }, "");
  }
  const returnTab = route.view === "today" ? history.state?.roomsTab : undefined;
  if (returnTab === "files") currentFolderKey = history.state?.roomsDir ?? "";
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
    || (route.view === "bot" && prev.view === "bot" && (prev.id !== route.id || prev.trigger !== route.trigger))
    || (route.view === "tasks" && prev.view === "tasks" && routeHash(prev) !== routeHash(route));
  const keepFoldChat = prevState.duo.mode === "folded-l" && route.view === "today";
  const ordinary = isOrdinaryMode(prevState);
  store.set({
    route,
    screen: route.view === "today" ? "root" : "page",
    ...(returnTab === "files" || returnTab === "agents" ? { tab: returnTab, sideView: returnTab,
      ...(returnTab === "files" ? { filesFolder: folderVisits.get(currentFolderKey)?.path ?? "" } : {}) }
      : returnTab === "home" ? { tab: "home" as const } : {}),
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
    store.set({ treeOpen: false, ...(pathChanged ? { deletedPage: null, pageError: null } : {}) });
    await openPage(route.path);
  } else if (route.view === "sources") {
    store.set({ treeOpen: false, page: null, notes: [], pageError: null, deletedPage: null, tool: "read" });
    if (!store.get().pinned) selectBot(route.bot);
    const visit = store.get().route;
    try {
      await loadSources(route.bot);
    } catch (err) {
      if (store.get().route === visit) {
        store.set({ pageError: err instanceof Error ? err.message : String(err) });
      }
    }
  } else if (route.view === "bot") {
    store.set({ page: null, notes: [], pageError: null, deletedPage: null, tool: "read" });
    selectBot(route.id);
  } else {
    store.set({ page: null, notes: [], pageError: null, deletedPage: null, tool: "read" });
    if (route.view === "today") {
      if (!bootHome || !store.get().today) await loadToday();
      if (!store.get().pinned) {
        const vb = store.get().bots.find((b) => b.kind === "vault");
        if (vb) selectBot(vb.id);
      }
    } else if (route.view === "tasks") {
      await loadTasks();
    } else if (route.view === "needs") {
      await loadToday(true).catch(() => {});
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
  if (s.screen === "chat" && ["#/needs", "#/needs/updates"].includes(routeHistory.at(-2) ?? "") && routeHistory.at(-1) === location.hash && location.hash.endsWith("/needs")) {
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

// A folder is a step inside Files. Keep only an opaque key in the browser history.
// Going Back after a reload or revocation cannot restore an old directory or its names.
const folderVisits = new Map<string, { path: string; from?: string }>();
let currentFolderKey = "";
export function browseFolder(path: string, how: "enter" | "up" | "reveal" = "enter"): void {
  const s = store.get();
  const inFiles = s.route.view === "today" && s.tab === "files";
  const from = folderVisits.get(currentFolderKey)?.from;
  if (inFiles && how === "up" && from !== undefined && (folderVisits.get(from)?.path ?? "") === path) {
    history.back();
    return;
  }
  const key = String(Date.now()) + "." + folderVisits.size;
  folderVisits.set(key, { path, ...(how === "enter" && inFiles ? { from: currentFolderKey } : {}) });
  currentFolderKey = key;
  if (inFiles) {
    const info = { ...history.state, roomsTab: "files", roomsDir: key };
    if (how === "enter") history.pushState(info, "");
    else history.replaceState(info, "");
  }
  store.set({ filesFolder: path });
  if (!inFiles) showTab("files");
}

/** Complete a level switch before hashchange can briefly paint the old note. */
export function finishLevelSwitch(): void {
  const next = levelSwitch;
  levelSwitch = undefined;
  if (!next) return;
  const visit = projectVisit();
  if (!visit || visit.key !== next.key || visit.depth !== 0) return;
  const same = location.hash === next.from;
  const hash = routeHash(next.route);
  routeHistory.splice(-next.depth);
  routeHistory[routeHistory.length - 1] = hash;
  history.replaceState(history.state, "", hash);
  // Same-hash traversals fire popstate only. Otherwise the normal hashchange
  // handler reads the updated URL and applies the route exactly once.
  if (same) void applyRoute(next.route).catch(fail);
}

/** Same-hash folder visits fire popstate, but never hashchange. */
export function restoreFilesVisit(): void {
  const s = store.get();
  if (s.route.view === "today" && routeFromHash().view === "today"
    && history.state?.roomsTab && ["home", "agents", "files"].includes(history.state.roomsTab)) {
    void applyRoute({ view: "today" });
  }
}

/** Pick a root tab on the phone. */
export function showTab(tab: State["tab"]): void {
  if (store.get().route.view === "today") {
    history.replaceState({ ...history.state, roomsTab: tab, roomsDir: currentFolderKey }, "");
  }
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

let pinGeneration = 0;
const pendingPins = new Set<string>();

/** Keep personal shortcuts out of browser storage. Use explicit desired state so
 * a late response or a repeated request cannot toggle the wrong way. */
export async function setHomePin(path: string, pinned: boolean): Promise<void> {
  const { homePins, user, vault } = store.get();
  if (!homePins || !user || !vault || pendingPins.has(path)
    || homePins.includes(path) === pinned) return;
  pendingPins.add(path);
  const sameReader = () => !store.get().needsPairing && store.get().user?.id === user.id && store.get().vault?.id === vault.id;
  try {
    const result = await api.post<{ home_pins: string[] }>("/api/home/pins", { path, pinned });
    if (!sameReader()) return;
    // Another device, an SSE refresh or a second tap may already have
    // returned a newer list. Never roll it back to an older POST snapshot.
    pinGeneration++;
    if (store.get().homePins !== homePins) await loadToday(true);
    else store.set({ homePins: result.home_pins });
    if (!sameReader() || store.get().homePins?.includes(path) !== pinned) return;
    toast(pinned ? "Pinned to your Home" : "Removed from your Home", {
      action: { label: pinned ? "Undo" : "Pin again", run: () => {
        if (sameReader() && store.get().homePins?.includes(path) === pinned) void setHomePin(path, !pinned);
      } },
    });
  } catch (error) {
    if (sameReader()) { fail(error); void loadToday(true).catch(() => {}); }
  } finally { pendingPins.delete(path); }
}

let botsDrawnAt = 0;
let stateInFlight: Promise<boolean> | null = null;
let stateQueued: Promise<boolean> | null = null;
export function loadState(opts?: { timeoutMs?: number; includeHome?: boolean }): Promise<boolean> {
  if (stateInFlight) {
    // A response captured before a mutation or SSE event can carry the previous
    // role, zone, brief or agent settings. Coalesce into one trailing read.
    return stateQueued ??= stateInFlight.catch(() => false).then(() => {
      stateQueued = null;
      if (store.get().needsPairing) return false;
      return loadState(opts);
    });
  }
  stateInFlight = (async () => {
    try {
      const generation = todayGeneration;
      const pinGen = pinGeneration;
      const endpoint = opts?.includeHome ? "/api/state?home=1"
        : "/api/state";
      const s = await readWithActivity(() => api.get<StateResponse>(endpoint, opts), patchTodayActivity);
      if (!bindReader(s.vault.id, s.user?.id ?? "")) return false;
      applyTheme(store.get().theme);
      const bootstrap = opts?.includeHome && generation === todayGeneration && s.today;
      const pins = s.home_pins ?? s.today?.home_pins;
      const current = store.get();
      const newReader = current.user?.id !== s.user?.id || current.vault?.id !== s.vault.id;
      const demotedToMember = !newReader && current.user?.role === "owner" && s.user?.role === "member";
      const briefCleanup: Partial<State> = {};
      if (demotedToMember) {
        const briefIds = new Set(current.threads.filter((t) => t.origin === "brief").map((t) => t.id));
        if (current.conversation?.thread.origin === "brief") briefIds.add(current.conversation.thread.id);
        if (briefIds.size > 0) {
          briefCleanup.threads = current.threads.filter((t) => t.origin !== "brief");
          if (current.conversation?.thread.origin === "brief" || (current.threadId && briefIds.has(current.threadId))) {
            briefCleanup.conversation = null;
            briefCleanup.threadId = null;
          }
        }
      }
      // Agent rows say "2 min ago". Equal rows are left alone only while that text is still right.
      if (bootstrap && !newReader) keepAnswersInTransit(bootstrap);
      const drawn = !newReader && Date.now() - botsDrawnAt < 60_000 && same(current.bots, s.bots);
      if (!drawn) botsDrawnAt = Date.now();
      store.set({
        ...(newReader || pinGen === pinGeneration && generation === todayGeneration
          ? { homePins: Array.isArray(pins) ? pins : null } : {}),
        ...(bootstrap ? { today: { ...bootstrap, bots: s.bots }, todayError: null } : {}),
        ...briefCleanup,
        eventCursor: s.epoch && Number.isSafeInteger(s.seq) ? `${s.epoch}:${s.seq}` : undefined,
        ...unchanged(current, {
          vault: s.vault,
          user: s.user ?? null,
          users: s.users ?? [],
          layout: s.layout ?? null,
          engine: s.engine ?? null,
          briefSettings: s.settings.brief ?? null,
          briefStatus: s.settings.brief_status ?? null,
        }),
        demo: s.demo,
        t3Available: Boolean(s.t3?.available),
        t3Origin: s.settings?.t3_origin ?? null,
        bots: drawn ? current.bots : s.bots,
        defaultModel: s.settings.default_model,
        needsPairing: false,
        ready: true,
      });
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 401) {
        store.set({ needsPairing: true, ready: true, homePins: null });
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
  botsTimer = window.setTimeout(() => {
    void loadState().catch(fail);
  }, 150);
}

let treeInFlight: Promise<void> | null = null;
let treeQueued: Promise<void> | null = null;
let wikiPathsVer = 0;
let lastTreePaths: string[] = [];

export function treePathsVersion(): number {
  return wikiPathsVer;
}

function collectFilePaths(root: TreeNode | null): string[] {
  const out: string[] = [];
  const walk = (n: TreeNode | null): void => {
    if (!n) return;
    if (n.type === "file") out.push(n.path);
    for (const c of n.children ?? []) walk(c);
  };
  walk(root);
  return out;
}

export function loadTree(): Promise<void> {
  // A file can be renamed while the previous tree is in transit. Share one
  // trailing read so the change, including its wiki links, isn't lost (#39).
  if (treeInFlight) {
    return treeQueued ??= treeInFlight.catch(() => {}).then(() => {
      treeQueued = null;
      return loadTree();
    });
  }
  treeInFlight = (async () => {
    const t = await api.get("/api/tree");
    const nextPaths = collectFilePaths(t.tree);
    let pathsChanged = nextPaths.length !== lastTreePaths.length;
    if (!pathsChanged) {
      for (let i = 0; i < nextPaths.length; i++) {
        if (nextPaths[i] !== lastTreePaths[i]) { pathsChanged = true; break; }
      }
    }
    if (pathsChanged) {
      lastTreePaths = nextPaths;
      wikiPathsVer++;
    }
    store.set(unchanged(store.get(), {
      tree: t.tree, owners: t.owners, fronts: t.fronts ?? {}, apps: t.apps ?? [], spaceApps: t.space_apps ?? [], readonly: t.readonly ?? [], sources: t.sources ?? [],
      inbox: t.inbox ?? null, archive: t.archive ?? null, changed: t.changed,
      deletedCount: typeof t.deleted_count === "number" ? t.deleted_count : 0,
    }));
  })().finally(() => { treeInFlight = null; });
  return treeInFlight;
}

type DecisionLists = { receipts?: DecisionReceipt[]; needs_you?: { asks?: { thread_id: string; message_id: string }[] } };
/** Fit fresh Home data to the answers this device is sending. Every read of Home data needs this. */
function keepAnswersInTransit(t: DecisionLists): void {
  for (const item of t.receipts ?? []) {
    const local = deliveries.get(decisionKey(item.thread_id, item.message_id));
    if (local && local.state !== "sending" && item.state === "sent") local.state = "sent";
  }
  // The server may remove the question while an acceptance is still in transit.
  // Keep the exact original card pinned and disabled until the POST settles.
  const asks = t.needs_you?.asks;
  if (asks) for (const old of store.get().today?.needs_you?.asks ?? []) {
    const k = decisionKey(old.thread_id, old.message_id);
    if (deliveries.get(k)?.state === "sending"
      && !asks.some((a) => decisionKey(a.thread_id, a.message_id) === k)) asks.unshift(old);
  }
}

let todayInFlight: Promise<void> | null = null;
let todayGeneration = 0;
export function loadToday(fresh = false): Promise<void> {
  if (!fresh && todayInFlight) return todayInFlight;
  const gen = ++todayGeneration;
  const pinGen = pinGeneration;
  todayInFlight = (async () => {
    try {
      const route = store.get().route;
      const visit = route.view === "needs" && !route.updates;
      const t = await readWithActivity(() => api.get<{
        home_pins?: string[]; bots?: BotStatus[]; receipts?: DecisionReceipt[]; needs_you?: { asks?: { thread_id: string; message_id: string }[] };
      }>("/api/today" + (visit ? "?visit=1" : "")), patchTodayActivity);
      if (gen !== todayGeneration || store.get().needsPairing) return;
      keepAnswersInTransit(t);
      store.set({ today: t, todayError: null, ...(pinGen === pinGeneration
        ? { homePins: Array.isArray(t.home_pins) ? t.home_pins : null } : {}) });
    } catch (err) {
      if (gen !== todayGeneration) return;
      if ((err as { status?: number })?.status !== 401) {
        store.set({ todayError: err instanceof Error ? err.message : String(err) });
      }
      throw err;
    }
  })().finally(() => { if (gen === todayGeneration) todayInFlight = null; });
  return todayInFlight;
}

let tasksInFlight: Promise<void> | null = null;
let tasksQueued: Promise<void> | null = null;
export function loadTasks(): Promise<void> {
  if (tasksInFlight) {
    return tasksQueued ??= tasksInFlight.catch(() => {}).then(() => {
      tasksQueued = null;
      return loadTasks();
    });
  }
  tasksInFlight = (async () => {
    try {
      const t = await api.get<TaskList>("/api/tasks");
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
async function loadTrail(): Promise<void> {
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
let pageReadSeq = 0;
let notesReadSeq = 0;

export function fetchPageComments(path: string, fresh = false): Promise<{ notes: Note[] }> {
  const { vault, user } = store.get();
  const key = JSON.stringify([vault?.id, user?.id, path]);
  if (!fresh) {
    const pending = commentReads.get(key);
    if (pending) return pending;
  }
  const read = api.get<{ notes: Note[] }>(`/api/annotations?path=${q(path)}`).finally(() => {
    if (commentReads.get(key) === read) commentReads.delete(key);
  });
  commentReads.set(key, read);
  return read;
}

export async function openPage(path: string, opts: { keepScroll?: boolean } = {}): Promise<void> {
  // Back followed by another visit — or a live refresh overlapping an initial
  // open for the same path — must not accept an older response.
  const seq = ++pageReadSeq;
  const noteSeq = ++notesReadSeq;
  const visit = store.get().route;
  const isCurrent = () => seq === pageReadSeq && store.get().route === visit && visit.view === "page" && visit.path === path;
  try {
    const [page, notes] = await Promise.all([
      api.get<PageData>(`/api/file?path=${q(path)}`),
      fetchPageComments(path, Boolean(opts.keepScroll)).catch(() => ({ notes: [] })),
    ]);
    if (!isCurrent()) return;
    const current = store.get().page;
    const samePage = current?.path === page.path;
    const sameContent = opts.keepScroll && samePage && current.hash === page.hash;
    const ownerChanged = samePage && current.owner !== page.owner;
    const freshNotes = noteSeq === notesReadSeq ? { notes: notes.notes } : {};
    if (sameContent && !ownerChanged) {
      // Same content: keep the rendered page, its change marks and any mark in progress.
      store.set({ ...freshNotes, pageError: null, deletedPage: null });
      return;
    }
    store.set({
      page: sameContent ? { ...page, change: current.change } : page,
      ...freshNotes, pageError: null, deletedPage: null,
      ...(opts.keepScroll ? {} : { tool: "read" as Tool }),
    });
    if (!opts.keepScroll) {
      const isAppInternal = page.kind !== "app" && store.get().apps.some((a) => page.path.startsWith(`${a}/`));
      if (!isAppInternal) {
        persist(recentKey(), JSON.stringify([page.path, ...recentPages().filter((p) => p !== page.path)].slice(0, 8)));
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
    if (!sameContent && page.change && page.hash && !(page.change.outside_scope)) {
      void markSeen(page.path, page.hash);
    }
  } catch (err) {
    if (!isCurrent()) return;
    if ((err as { status?: number })?.status === 404) {
      try {
        const res = await api.get<PageVersionsResponse>(`/api/file/versions?path=${q(path)}`);
        if (!isCurrent()) return;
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
    if (!isCurrent()) return;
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
  const seq = ++notesReadSeq;
  const notes = await fetchPageComments(page.path, true);
  const { route } = store.get();
  if (seq === notesReadSeq && route.view === "page" && route.path === page.path) store.set({ notes: notes.notes });
}

function expandTo(path: string): void {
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

export async function markSeen(path: string, hash: string): Promise<boolean> {
  try {
    const result = await api.post<{ ok: boolean }>("/api/seen", { path, hash });
    if (!result.ok) return false;
    store.set({ changed: store.get().changed.filter((p) => p !== path) });
    return true;
  } catch { return false; }
}

// ------------------------------------------------------------------ bots and conversations

/** With each bot, remember the last saved conversation and any local one open since. */
const lastThread = new Map<string, string>();
let selectedLinkedThread: string | undefined;
const lastLocalThread = new Map<string, string>();
const localConversations = new Map<string, Conversation>();
const creatingThreads = new Map<string, Promise<string | undefined>>();
const threadListRequests = new Map<string, object>();
const threadListReads = new Map<string, number>();
let chatSendOrder = 0;
export const chatDrafts = new ChatDrafts();

/** Upload into the draft that received the files. The composer may already
 * have been replaced or switched to another conversation when a file arrives. */
export async function attachChatFiles(botId: string, thread: string, incoming: File[]): Promise<void> {
  const files = incoming.filter(file => {
    if (file.size <= 10 * 1024 * 1024) return true;
    toast(`${file.name} is larger than 10 MB.`, { error: true });
    return false;
  });
  const uploads = chatDrafts.reserveUploads(botId, thread, files.length);
  if (uploads.length < files.length) toast(`At most ${MAX_CHAT_FILES} attachments per message.`, { error: true });
  if (!uploads.length) return;
  const refresh = () => store.set(s => ({ chatDraftRevision: s.chatDraftRevision + 1 }));
  refresh();
  for (const [index, complete] of uploads.entries()) {
    const file = files[index]!;
    const ext = file.type === "image/jpeg" ? ".jpg"
      : file.type === "image/webp" ? ".webp" : file.type === "image/gif" ? ".gif" : ".png";
    const name = file.name || `pasted${ext}`;
    try {
      complete(await api.upload<ChatAttachment>(`/api/chat/attachments?name=${q(name)}`, file));
    } catch (err) {
      complete();
      fail(err);
    }
    refresh();
  }
}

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
  if (local && (localConversations.has(local) || chatDrafts.has(botId, local))) return local;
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
    title: localConversations.get(id)?.thread.title || chatDrafts.read(botId, id).text.trim().slice(0, 60)
      || chatDrafts.files(botId, id)[0]?.file?.name || "New conversation",
  }));
}

export function selectBot(id: string, opts: { pin?: boolean; threadId?: string; skipLoadConversation?: boolean } = {}): void {
  const s = store.get();
  if (opts.pin !== undefined) store.set({ pinned: opts.pin });
  if (s.botId === id && !opts.threadId && (s.threadsBot === id || threadListRequests.has(id))) return;
  const threadId = opts.threadId ?? (s.botId === id ? s.threadId : rememberedThread(id));
  if (threadId !== selectedLinkedThread) {
    selectedLinkedThread = undefined;
    if (threadId) rememberThread(id, threadId);
  }
  store.set({
    botId: id, threadId,
    ...(s.botId !== id ? { threads: [], threadsBot: null, showThreads: false, draftModel: null } : {}),
    ...(s.botId !== id || s.threadId !== threadId ? { conversation: localConversations.get(threadId ?? "") ?? null } : {}),
  });
  void loadThreads(id, opts.skipLoadConversation && threadId ? { loadedThreadId: threadId } : undefined).catch(fail);
}

export async function loadThreads(botId: string, opts?: { loadedThreadId?: string }): Promise<void> {
  const request = {};
  threadListRequests.set(botId, request);
  // A newer request may start, and even finish, while this one is on its way. Only the newest may set the list.
  const read = (threadListReads.get(botId) ?? 0) + 1;
  threadListReads.set(botId, read);
  let r: { threads: ThreadView[] };
  try {
    r = await readWithActivity(() => api.get<{ threads: ThreadView[] }>(`/api/bots/${botId}/threads`), (data, event) => ({
      threads: patchActivity(data.threads, (thread) => applyThreadActivity(thread, event)),
    }));
  } finally {
    if (threadListRequests.get(botId) === request) threadListRequests.delete(botId);
  }
  const s = store.get();
  if (s.botId !== botId || threadListReads.get(botId) !== read) return;
  let threadId = s.threadId;
  // No choice yet, or the open one is gone: the newest conversation.
  // Home and Settings can link directly to an archived brief outside this list.
  const linkedThread = !!threadId && !s.showThreads && threadId === selectedLinkedThread;
  if (!threadId || (!isLocalChatThread(threadId) && !linkedThread && !r.threads.some((t) => t.id === threadId))) {
    selectedLinkedThread = undefined;
    threadId = r.threads[0]?.id ?? createLocalThread();
  }
  if (!linkedThread) rememberThread(botId, threadId);
  store.set({ threads: r.threads, threadsBot: botId, threadId });
  if (!isLocalChatThread(threadId) && opts?.loadedThreadId !== threadId) await loadConversation(threadId);
}

let pollTimer: number | undefined;
// There is one displayed transcript. A failed request should not invalidate
// a useful response that started earlier, so advance the floor on success.
let conversationRead = 0;
let appliedConversationRead = 0;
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
  const { user, vault, botId } = store.get();
  if (store.get().threadId !== threadId) return;
  const read = ++conversationRead;
  const current = (): boolean => {
    const s = store.get();
    return read >= appliedConversationRead && s.threadId === threadId && s.botId === botId
      && s.user?.id === user?.id && s.user?.role === user?.role && s.vault?.id === vault?.id;
  };
  let c: Conversation;
  try {
    c = await readWithActivity(
      () => readWithStream(() => api.get<Conversation>(`/api/threads/${encodeURIComponent(threadId)}`), patchConversationStream),
      patchConversationActivity,
    );
  } catch (error) {
    if (current()) throw error;
    return;
  }
  if (!current() || c.thread.id !== threadId || c.thread.bot_id !== botId) return;
  appliedConversationRead = read;
  clearTimeout(pollTimer);
  const prevConv = store.get().conversation;
  const prevMessages = prevConv?.thread.id === threadId ? prevConv.messages : undefined;
  const pending = (prevMessages ?? [])
    .filter((m) => m.pending && !c.messages.some((x) => x.role === "owner" && x.text === m.text));
  const merged = pending.length ? [...c.messages, ...pending] : c.messages;
  const messages = prevMessages && prevMessages.length === merged.length
    && (merged.length === 0
      || (prevMessages[merged.length - 1]!.id === merged[merged.length - 1]!.id
        && prevMessages[merged.length - 1]!.text === merged[merged.length - 1]!.text
        && prevMessages[merged.length - 1]!.streaming === merged[merged.length - 1]!.streaming
        && JSON.stringify(prevMessages) === JSON.stringify(merged)))
    ? prevMessages
    : merged;
  store.set({ conversation: { ...c, messages } });
  if (threadId !== selectedLinkedThread || !c.thread.archived) rememberThread(c.thread.bot_id, threadId);
  markVisibleThreadRead();
  // A working bot's reply streams over SSE; keep a slower safety poll when live and a tighter one while reconnecting.
  if (c.thread.state === "working") {
    const delay = store.get().connection === "live" ? 8_000 : 1_500;
    pollTimer = window.setTimeout(() => {
      if (current()) void loadConversation(threadId).catch(() => {});
    }, delay);
  }
}

export function openThread(botId: string, threadId: string, opts: { brief?: boolean; archived?: boolean } = {}): void {
  selectedLinkedThread = opts.brief || opts.archived ? threadId : undefined;
  const isLocal = isLocalChatThread(threadId);
  selectBot(botId, { threadId, skipLoadConversation: !isLocal });
  if (store.get().botId === botId) {
    store.set({ threadId, showThreads: false });
    if (isLocal) clearTimeout(pollTimer);
    else void loadConversation(threadId).catch(fail);
  }
}

export function newConversation(): string | null {
  const botId = store.get().botId;
  if (!botId) return null;
  selectedLinkedThread = undefined;
  clearTimeout(pollTimer);
  const threadId = createLocalThread();
  rememberThread(botId, threadId);
  store.set({ threadId, conversation: null, showThreads: false, draftModel: null });
  return threadId;
}

/** Give a folder or page agent its space, then open the space and its build conversation (ADR 0011). */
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
  botId = store.get().botId,
): Promise<boolean> {
  try {
    await api.post(`/api/threads/${encodeURIComponent(threadId)}/model`, { model });
  } catch (err) {
    fail(err);
    return false;
  }
  // The change was accepted even if the refresh itself loses the network.
  if (botId && store.get().botId === botId) await loadThreads(botId).catch(fail);
  return true;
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
      chatDrafts.restore(botId, draftThread, opts.draftText, sendOrder, opts.attachments);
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

export type AskAnswerResult = Delivery;
type DeliveryRecord = { state: Delivery | "sending" | "rejected"; key: string };
const deliveries = new Map<string, DeliveryRecord>();

export function deliveryState(thread: string, message: string) {
  return deliveries.get(decisionKey(thread, message))?.state;
}

export function decisionStatus(thread: string, message: string): Promise<DecisionStatus> {
  const key = deliveries.get(decisionKey(thread, message))?.key;
  const params = new URLSearchParams({ message_id: message });
  if (key) params.set("client_key", key);
  return api.get<DecisionStatus>(`/api/threads/${q(thread)}/decision?${params}`, { timeoutMs: 10_000 });
}

export async function recheckDecision(thread: string, message: string): Promise<DecisionStatus> {
  const local = deliveries.get(decisionKey(thread, message));
  const result = await decisionStatus(thread, message);
  if (local && local.state !== "sending" && local.state !== "sent") {
    local.state = result.state === "open" ? "rejected" : result.state;
  }
  await loadToday(true);
  return result;
}

export function forgetDecisions(): void {
  deliveries.clear();
  todayGeneration++;
  todayInFlight = null;
}

async function pickDecision(
  bot: string, thread: string, message: string, text: string,
  answered: ((result: Delivery) => void) | undefined, notify: boolean,
): Promise<void> {
  const id = decisionKey(thread, message);
  const prior = deliveries.get(id);
  if (prior && prior.state !== "rejected") throw new Error(deliveryLabel(prior.state));
  if (!navigator.onLine || store.get().connection === "offline") throw new Error("Reconnect and review this question before answering.");
  const record: DeliveryRecord = { state: "sending", key: newKey("msg") };
  deliveries.set(id, record);
  let result: Delivery = "sent";
  try {
    const response = await api.post<{ thread_id: string }>(`/api/bots/${q(bot)}/messages`, {
      text, thread_id: thread, ask_message_id: message, client_key: record.key,
    }, { timeoutMs: 25_000 });
    if (response?.thread_id !== thread) throw new Error("Unverified response");
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status === 401 || !deliveries.has(id)) throw error;
    // A conflict can also mean superseded, unavailable or still being sent.
    const checked = await decisionStatus(thread, message).catch(() => undefined);
    if (checked?.state === "open" && status && status < 500) {
      record.state = "rejected";
      throw new Error(deliveryLabel("rejected"));
    }
    result = !checked || checked.state === "open" ? "unknown" : checked.state;
  }
  if (deliveries.get(id) !== record || store.get().needsPairing) return;
  record.state = result;
  answered?.(result);
  if (notify || result !== "sent") {
    toast(result === "sent" ? "Answer sent to " + (botById(bot)?.name ?? "agent") : deliveryLabel(result), {
      action: { label: "Open", run: () => { openThread(bot, thread); showChat(); } },
    });
  }
  // A failed read after a confirmed send cannot turn the answer back into a button.
  await loadToday(true).catch(() => {});
  if (store.get().threadId === thread) await loadConversation(thread).catch(fail);
}

/** Send a picked answer (A6) as the owner's next message in that conversation. */
export async function answerAsk(
  botId: string,
  threadId: string,
  text: string,
  askMessageId?: string,
  onPostAnswered?: (result: AskAnswerResult) => void,
  opts: { notify?: boolean } = {},
): Promise<void> {
  if (askMessageId) {
    return pickDecision(botId, threadId, askMessageId, text, onPostAnswered, opts.notify !== false);
  }
  try {
    await api.post(`/api/bots/${encodeURIComponent(botId)}/messages`, {
      text,
      thread_id: threadId,
      client_key: newKey("msg"),
    });
  } catch (err) {
    if ((err as { status?: number })?.status === 409) {
      onPostAnswered?.("already-answered");
      if (opts.notify !== false) toast("Already answered");
      await loadToday(true);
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
  // A list requested before the send can still contain this question.
  await loadToday(true);
  if (store.get().threadId === threadId) await loadConversation(threadId);
}

const T3_PAIR_WINDOW_MS = 24 * 3600_000;

function t3Scope(): string {
  const { user, vault } = store.get();
  return user && vault ? "." + vault.id + "." + user.id : "";
}

/** Forget this reader's remembered T3 pairing so the next open sends a fresh pairing link. */
export function clearT3Paired(): void {
  const scope = t3Scope();
  try {
    if (scope) localStorage.removeItem(`peers.t3Paired${scope}`);
    localStorage.removeItem("peers.t3Paired");
  } catch { /* private mode */ }
}

/**
 * Open the embedded T3 (or a specific conversation in it) in a new tab (ADR 0010).
 * Opens the tab synchronously inside the click so phones do not block it.
 */
export async function openInT3(threadId?: string): Promise<void> {
  const { user, vault, t3Origin } = store.get();
  // A second owner using the same browser needs their own warning. Remember
  // only the acknowledgement and time, never a pairing URL or thread id.
  const scope = t3Scope();
  const eligible = () => {
    const s = store.get();
    return user?.role === "owner" && s.user?.id === user.id && s.user.role === "owner"
      && s.vault?.id === vault?.id && s.t3Available && s.t3Origin === t3Origin;
  };
  if (!eligible()) { toast("The T3 connection is no longer available here.", { error: true }); return; }
  if (saved("t3Warned" + scope, "0") !== "1") {
    const ok = await confirmDialog(
      "Open in T3?",
      "T3 shows everything the agents can do, with a terminal. What you start there does not show in Peers.",
      "Open T3",
    );
    if (!ok) return;
    if (!eligible()) { toast("Check your access to T3 before opening it.", { error: true }); return; }
    persist("t3Warned" + scope, "1");
  }
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    const links = await api.post<T3Links>("/api/t3/link", threadId ? { thread_id: threadId } : {});
    if (!eligible()) { tab?.close(); toast("The T3 connection changed.", { error: true }); return; }
    const rawPaired = saved("t3Paired" + scope, "");
    const pairedAt = rawPaired ? (/^\d+$/.test(rawPaired) ? Number(rawPaired) : Date.parse(rawPaired)) : 0;
    const paired = Number.isFinite(pairedAt) && pairedAt > 0 && Date.now() - pairedAt < T3_PAIR_WINDOW_MS;
    const target = paired ? (links.thread_url ?? links.url) : links.pair_url;
    if (tab) {
      if (!paired) persist("t3Paired" + scope, String(Date.now()));
      tab.location.href = target;
    } else {
      const opened = window.open(target, "_blank", "noopener");
      if (opened) {
        if (!paired) persist("t3Paired" + scope, String(Date.now()));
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
  const tint = night ? "#0B1620" : "#F1F6F8";
  meta?.setAttribute("content", tint);
}

export function setTheme(theme: Theme): void {
  store.set({ theme });
  persist("theme", theme);
  applyTheme(theme);
  store.set({ layoutTick: store.get().layoutTick + 1 });
}

// ------------------------------------------------------------------ helpers

let botsMapRef: BotStatus[] | null = null;
let botsById = new Map<string, BotStatus>();

export function botById(id: string | null | undefined): BotStatus | undefined {
  if (!id) return undefined;
  const bots = store.get().bots;
  if (bots !== botsMapRef) {
    botsMapRef = bots;
    botsById = new Map(bots.map((b) => [b.id, b]));
  }
  return botsById.get(id);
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

/** True on phones and all closed Duo cover postures, where Team and Files use the Rooms phone views. */
export function usesPhoneDirectory(s: Pick<State, "duo"> = store.get()): boolean {
  return isPhoneTabMode(s) || s.duo.coverRail !== "none";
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

function applyCompanionAction(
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

let allFilesTree: TreeNode | null = null;
let allFilesCache: TreeNode[] = [];

export function allFiles(): TreeNode[] {
  const tree = store.get().tree;
  if (!tree) return [];
  if (tree === allFilesTree) return allFilesCache;
  const out: TreeNode[] = [];
  const walk = (n: TreeNode | null): void => {
    if (!n) return;
    if (n.type === "file") out.push(n);
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  allFilesTree = tree;
  allFilesCache = out;
  return out;
}

/** Notes can be read before the first file list arrives. Reuse its request on an early tap. */
export function pendingWikiTree(): Promise<void> | null {
  return store.get().tree ? null : treeInFlight;
}

/** One lookup index per path set, including for streamed chat replies (#39). */
let wikiTreeVer = -1;
let wikiTreeRef: TreeNode | undefined;
let wikiIndex: WikiIndex | undefined;
export function resolveWiki(target: string, fromPath?: string): string | undefined {
  const tree = store.get().tree;
  if (!tree) return undefined;
  const ver = wikiPathsVer;
  if (!wikiIndex || (ver > 0 ? ver !== wikiTreeVer : tree !== wikiTreeRef)) {
    wikiIndex = new WikiIndex(allFiles().map(file => file.path));
    wikiTreeVer = ver;
    wikiTreeRef = tree;
  }
  return wikiIndex.resolve(target, fromPath);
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
