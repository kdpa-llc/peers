import { ownerOfPath } from "../lib/agents.ts";
import { pendingConnectionReviews } from "../lib/connections.ts";
import { classifyWork, deliveryLabel, type DecisionReceipt } from "../lib/decisions.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { ordinaryApps } from "../lib/rooms-spaces.ts";
import { ago } from "../lib/time.ts";
import {
  answerAsk, botById, deliveryState, fail, go, isPhoneTabMode, loadState, loadToday, store,
} from "../state.ts";
import { openAgentPlace } from "./common.ts";
import { homeConnectionReviews } from "./connections.ts";
import { coast } from "./coast.ts";
import { openPalette } from "./palette.ts";
import { crew } from "./crew.ts";
import { canOpenAskRowClick } from "./home.ts";
import { openRoomsChange } from "./menus.ts";
import { evidence, outcomeNotice } from "./rooms-decision.ts";
import { homeAgendaCard } from "./rooms-agenda.ts";
import { openReviewedTask } from "./rooms-tasks.ts";
import { currentOrdinaryDashboards, currentSpacesInventory, renderRoomsSpacesHome } from "./rooms-spaces.ts";
import { pinnedSection, recentUnpinned } from "./rooms-pins.ts";
import { roomDay, roomTools } from "./rooms-tools.ts";
import { openNewSheet } from "./newsheet.ts";
import {
  askAnswerButtons, roomChoiceContent, buildChangesCard, buildComingCard, buildNextActionsCard, homeAsks, openAgentChat, type Ask,
} from "./today.ts";

type Working = { bot_id: string; bot: string; thread_id: string; title: string; at: string; activity?: string };
const basename = (path: string) => path.split("/").pop()!.replace(/\.(org|md|markdown)$/i, "");
const work = (today: any) => classifyWork(homeAsks(today), store.get().user?.role === "owner",
  store.get().t3Available, today?.needs_you?.outside_remaining ?? 0);

export function roomCount(today: unknown): number {
  return work(today).count + pendingConnectionReviews(today, store.get()).length;
}

function choose(item: Ask) {
  history.replaceState({ ...history.state, roomsLead: item.key, roomsEvidence: null }, "");
  store.set({ layoutTick: store.get().layoutTick + 1 });
  queueMicrotask(() => document.querySelector<HTMLElement>(".room-question-title")?.focus());
}

/** Keep the action in the accessible name even when only a chevron fits. */
function rowAction(label: string): HTMLElement {
  const compact = label === "Details" || label === "Read" || label === "View";
  return h("span", { class: ["room-pill", compact && "room-disclosure"] },
    h("span", { class: "room-action-text" }, label),
    compact ? h("span", { class: "room-action-icon" }, icon("chevronRight", 17), h("span", { class: "sr-only" }, label)) : null);
}

function row(item: Ask): HTMLElement {
  const owner = store.get().user?.role === "owner";
  const wait = item.needsKind === "waiting";
  const title = item.needsKind === "reply" ? item.name + " replied"
    : wait ? [item.name + " · ", h("span", { class: "room-dependency" }, owner ? "Waiting in T3" : "Waiting on an owner")]
    : item.stageName ?? item.name;
  const label = item.needsKind === "reply" ? "Read" : item.kind === "question" ? "Review" : item.button ?? "Details";
  const button = h("button", {
    type: "button", class: "room-row", dataset: { focus: "home:" + item.key },
    onclick: (event: Event) => {
      if (!canOpenAskRowClick(event, button)) return;
      if (item.kind === "question" && item.answers?.messageId) choose(item);
      else item.open?.();
    },
  }, crew(item.bot, 40, { pose: item.pose }),
  h("span", { class: "room-description" }, h("small", null, title), h("strong", null, item.text)),
  rowAction(label));
  return button;
}

function question(item: Ask): HTMLElement {
  const { name, bot, answers } = item;
  const message = answers?.messageId;
  const status = answers && message ? deliveryState(answers.threadId, message) : undefined;
  const sending = status === "sending";
  const resolved = status && status !== "sending" && status !== "rejected";
  const link = bot ? h("button", {
    class: "room-project", type: "button", dataset: { focus: "home:project:" + item.key },
    onclick: () => openAgentPlace(bot),
  }, name, icon("chevronRight", 16)) : h("span", { class: "room-project" }, name);
  const card = h("section", { class: "room-question", "aria-labelledby": "room-current" },
    h("div", { class: "room-story" }, coast(),
      h("div", { class: "room-face" }, crew(bot, 68, { pose: item.pose, grounded: true })),
      link, h("h2", { class: "room-question-title", tabindex: -1, id: "room-current" }, item.text)),
    item.why || item.caution ? h("p", { class: "room-explanation" }, [item.why, item.caution].filter(Boolean).join(" ")) : null,
    item.detail ? h("p", { class: "room-explanation" }, item.detail) : null);
  if (answers && message && resolved) card.append(outcomeNotice(answers.threadId, message));
  if (answers && message && !resolved) {
    const source = evidence(item, "home");
    if (source) card.append(source);
    const action = h("div", { class: "room-answers", role: "group", "aria-label": "Answer " + name });
    const caption = h("button", { type: "button", class: "room-caption", title: "Open conversation",
      dataset: { focus: "home:conversation:" + item.key }, onclick: item.open },
    h("span", { role: "status" }, sending ? "Sending answer…" : "Sends your answer to " + name));
    action.append(...askAnswerButtons(answers, action, () => "room-choice", (i) => "home:" + item.key + ":" + i, undefined, {
      choiceContent: roomChoiceContent,
      send: (choice, posted) => answerAsk(answers.botId, answers.threadId, choice, message, posted, { notify: false }),
      onPostAnswered: (result) => {
        if (caption.firstElementChild) caption.firstElementChild.textContent = deliveryLabel(result);
      },
    }));
    card.append(action, caption);
    if (status === "rejected") card.append(h("p", { class: "room-feedback", role: "status" }, deliveryLabel(status)));
  } else if (item.open) {
    card.append(h("button", { class: "room-choice room-open", type: "button", onclick: item.open,
      dataset: { focus: "home:open:" + item.key } }, answers ? "Open conversation" : item.button ?? "Review"));
  }
  return card;
}

function receipt(item: DecisionReceipt, botId: string) {
  const bot = botById(botId);
  if (!bot) return null;
  const open = () => openAgentChat(botId, item.thread_id);
  const change = item.change;
  const label = item.state === "unknown" ? "Delivery unknown"
    : change ? basename(change.path) + " changed" : item.choice ? "You chose “" + item.choice + "”" : "Answer sent";
  const text = item.state === "unknown" ? "Check the original conversation before following up."
    : change ? "A later version is available. Review what changed." : "Answer sent to " + bot.name + ". No edit confirmed yet.";
  return h("section", { class: "room-receipt", role: "status" }, crew(bot, 40, { pose: "quiet" }),
    h("div", { class: "room-description" },
      h("button", { type: "button", class: "room-receipt-title", title: "Open conversation with " + bot.name,
        dataset: { focus: "home:receipt:" + item.message_id }, onclick: open },
      h("strong", null, label), h("span", null, text)),
      change ? h("button", { type: "button", class: "room-link", onclick: () => void openRoomsChange(change.path, change.from_hash).catch(fail) },
        "Review change", icon("chevronRight")) : null,
      item.state === "unknown" ? outcomeNotice(item.thread_id, item.message_id) : null));
}

function working(item: Working): HTMLElement {
  return h("button", { class: "room-row", type: "button", dataset: { focus: "home:working:" + item.thread_id },
    onclick: () => openAgentChat(item.bot_id, item.thread_id) },
  crew(botById(item.bot_id), 40, { pose: "working" }),
  h("span", { class: "room-description" },
    h("small", null, item.bot + " · Working"),
    h("strong", null, item.title || item.activity || "In progress"),
    item.title && item.activity && item.activity !== "Working" ? h("small", null, item.activity) : null),
  rowAction("View"));
}

/** Never treat a quiet inbox as evidence that the whole team has finished.
 * Lead with a real destination. A first visit can search without opening a chat. */
function startHere(): HTMLElement {
  const [path] = recentUnpinned();
  const s = store.get();
  const bot = path ? botById(ownerOfPath(path, s.owners, s.bots)) : undefined;
  const figures = path ? bot ? [bot] : [] : s.bots.filter((b) => !b.archived && !b.paused && b.kind !== "vault").slice(0, 2);
  const folder = path?.split("/").slice(0, -1).join(" / ");
  return h("button", {
    class: "room-start", type: "button", dataset: { focus: path ? "home:recent:" + path : "home:find" },
    "aria-haspopup": path ? undefined : "dialog",
    onclick: () => path ? go({ view: "page", path }) : openPalette(),
  },
  coast(), h("span", { class: "room-face" }, figures.map((agent) => crew(agent, figures.length > 1 ? 44 : 62, { grounded: true }))),
  h("span", { class: "room-start-label" }, icon(path ? "book" : "search", 20),
    path ? "Continue reading" : "Search", icon("chevronRight", 16)),
  h("strong", null, path ? basename(path) : "Find in your vault"),
  h("small", null, path ? folder || "Vault" : roomsEnabled("search") ? "Notes, files, open tasks and agents" : "Pages and agents"));
}

function resume(from = 0): HTMLElement | null {
  const recent = recentUnpinned().slice(from, 3);
  if (!recent.length) return null;
  return section(from ? "Recent pages" : "Continue reading", recent.map((path) =>
    h("button", { class: "room-row room-recent", type: "button", dataset: { focus: "home:recent:" + path },
      onclick: () => go({ view: "page", path }) },
    icon("file", 20), h("span", { class: "room-description" },
      h("strong", null, basename(path)), h("small", null, path.split("/").slice(0, -1).join(" / ") || "Vault")),
    icon("chevronRight", 18))));
}

function section(title: string, children: HTMLElement[], more?: HTMLElement): HTMLElement | null {
  if (!children.length) return null;
  return h("section", { class: "room-group" }, h("div", { class: "room-group-head" }, h("h2", null, title), more),
    h("div", { class: "room-list" }, children));
}

function shortcuts(): HTMLElement {
  const modes = [["note", "edit", "New note"], ["tasks", "tasks", "Add tasks"], ["ask", "comment", "Ask"]] as const;
  return h("div", { class: "room-create", role: "group", "aria-label": "New" }, modes.map(([mode, glyph, label]) =>
    h("button", {
      type: "button", "aria-haspopup": "dialog", dataset: { focus: "home:create:" + mode },
      onclick: (e: MouseEvent) => openNewSheet({ mode, opener: e.currentTarget as HTMLElement }),
    }, icon(glyph, 22), label)));
}

/** Keep the reader's choice on this history entry. No path, content or
 * per-file state goes into browser history. Older servers return one list. */
function recentChanges(t: any): HTMLElement | null {
  const files = t.changes ?? [];
  const notes = Array.isArray(t.recent_notes) ? t.recent_notes : [];
  const mixed = notes.length > 0 && files.length > 0;
  const all = !mixed || history.state?.roomsRecent === "files";
  const rows = all ? files : notes;
  const pick = (value: "files" | "notes", label: string) => {
    const selected = all === (value === "files");
    const focus = "home:recent:" + value;
    return h("button", {
      type: "button", dataset: { focus }, "aria-pressed": String(selected),
      onclick: () => {
        if (selected) return;
        history.replaceState({ ...history.state, roomsRecent: value }, "");
        store.set({ layoutTick: store.get().layoutTick + 1 });
        queueMicrotask(() => document.querySelector<HTMLElement>(`[data-focus="${focus}"]`)?.focus({ preventScroll: true }));
      },
    }, label);
  };
  const beforeRows = mixed || rows.length >= 30 ? h("div", { class: "room-recent-head" },
    mixed ? h("div", { class: "room-recent-filter", role: "group", "aria-label": "Recent changes" },
      pick("notes", "Notes"), pick("files", "All files")) : null,
    rows.length >= 30 ? h("p", null, all ? "Latest 30 unread files" : "Latest 30 unread notes") : null) : undefined;
  return buildChangesCard(rows, undefined, { focusKeys: true, separateHeadAction: true, beforeRows });
}

function nonSpaceApps(t: any): string[] {
  const s = store.get();
  const bots = s.bots.length ? s.bots : (Array.isArray(t?.bots) ? t.bots : []);
  return ordinaryApps(s.apps, bots, {
    todaySpaces: t?.spaces, fronts: s.fronts, layout: s.layout,
    tree: s.tree, owners: s.owners, spaceApps: s.spaceApps,
  }).filter(root => !s.homePins?.includes(s.fronts[root] ?? ""));
}

function homeSpaceLimit(): number {
  const mode = store.get().duo.mode;
  return mode === "closed-portrait" || mode === "closed-landscape" ? 3 : 4;
}

/** A plain link to the one-at-a-time review of every waiting item. */
function reviewLink(label: string, updates = false): HTMLElement {
  return h("button", { class: "room-link", type: "button",
    dataset: { focus: updates ? "home:updates" : "home:visit" },
    onclick: () => go(updates ? { view: "needs", updates: true } : { view: "needs" }) }, label, icon("chevronRight", 16));
}

/** Later decisions belong directly below the first one, ahead of shortcuts. */
function moreDecisions(items: ReturnType<typeof work>, primary: Ask | undefined): HTMLElement | null {
  const other = items.action.filter((a) => a !== primary);
  if (!other.length) return items.count > 1 ? h("div", { class: "room-more-link" }, reviewLink("Review all " + items.count)) : null;
  return section("Also needs you", other.slice(0, 4).map(row), items.count > 1 ? reviewLink("Review all " + items.count) : undefined);
}

function secondary(t: any, items: ReturnType<typeof work>, primary: Ask | undefined, book: boolean): HTMLElement {
  const live = (t.working ?? []) as Working[];
  const updates = [...items.updates.map(row), ...live.map(working)];
  const connReviews = homeConnectionReviews(t, {
    onChanged: () => { void loadToday(true).catch(fail); },
  });
  return h("div", { class: "room-secondary" },
    connReviews,
    items.waiting.length || updates.length ? h("div", { class: "room-activity" },
      section(store.get().user?.role === "owner" ? "Waiting" : "Waiting on an owner", items.waiting.map(row)),
      section("Updates", updates, items.updates.length > 3 ? reviewLink("Review updates", true) : undefined)) : null,
    !book && !primary && !items.waiting.length && !updates.length && !t.receipts?.length
      && roomsEnabled("capture") && store.get().connection !== "offline" && !store.get().todayError ? shortcuts() : null,
    roomsEnabled("tasks") && t.agenda ? homeAgendaCard(t.agenda, t.tasks_open, t.task_file_limit, openReviewedTask)
      : buildNextActionsCard(t, { focusKeys: true, separateHeadAction: true }),
    book ? resume() : null,
    book ? renderRoomsSpacesHome(t, { maxShortcuts: homeSpaceLimit() }) : null,
    recentChanges(t),
    book ? buildComingCard(t.coming_up ?? [], { apps: nonSpaceApps(t), fronts: store.get().fronts }) : null);
}

export function roomsBookHome(t: any): HTMLElement {
  const items = work(t);
  const primary = items.action.find((a) => a.key === history.state?.roomsLead) ?? items.action[0];
  return secondary(t, items, primary, true);
}

export function roomsHome(t: any, date: string, brief: HTMLElement | null, book: boolean): HTMLElement {
  const s = store.get();
  const items = work(t);
  const primary = items.action.find((a) => a.key === history.state?.roomsLead) ?? items.action[0];
  const tools = isPhoneTabMode(s) || !roomsEnabled("shell") || book;
  const receipts = ((t.receipts ?? []) as DecisionReceipt[]).flatMap((r) => {
    if (primary?.answers?.messageId === r.message_id && primary.answers.threadId === r.thread_id) return [];
    const bot = s.bots.find((b) => b.id === (r as DecisionReceipt & { bot_id?: string }).bot_id);
    const element = bot && receipt(r, bot.id);
    return element ? [element] : [];
  });
  const stale = s.connection === "offline" || s.todayError;
  const cover = s.duo.mode === "closed-landscape";
  const top = h("div", { class: "room-when" }, roomDay(date),
    cover && roomsEnabled("shell") ? h("button", {
      type: "button", class: "room-link room-sideways-new", dataset: { focus: "home:new" },
      "aria-haspopup": "dialog", onclick: (event: MouseEvent) => openNewSheet({ opener: event.currentTarget as HTMLElement }),
    }, icon("plus", 18), "New") : null, tools ? roomTools("home") : null);
  const pendingConnCount = pendingConnectionReviews(t, s).length;
  const headline = items.count === 0 && pendingConnCount > 0
    ? (pendingConnCount === 1 ? "1 assistant review" : `${pendingConnCount} assistant reviews`)
    : items.headline;
  const title = h("h1", { class: "home-title", tabindex: -1, dataset: { focus: "home:title" } }, headline);
  const left = h("div", { class: "room-main" },
    primary ? question(primary) : !stale && !receipts.length && !book ? startHere() : null,
    receipts[0], receipts.length > 1 ? h("details", { class: "room-receipts" }, h("summary", null, "Earlier answers"), receipts.slice(1)) : null,
    moreDecisions(items, primary),
    s.homePins?.length ? pinnedSection(currentSpacesInventory(t), currentOrdinaryDashboards(t)) : null,
    brief, !book && !primary ? resume(stale || receipts.length ? 0 : 1) : null);
  const right = book ? null : secondary(t, items, primary, false);
  const screen = h("div", { class: "today home-v2 rooms-home" },
    h("div", { class: "room-inner" },
      top, title,
      stale ? h("div", { class: "room-stale", role: "status" },
        h("span", null, "Showing the last loaded view", t.checked_at ? " · " + ago(t.checked_at) : ""),
        h("button", { class: "room-link", type: "button", onclick: () => void loadState()
          .then((ok) => ok ? loadToday(true) : undefined).catch(fail) }, "Check again")) : null,
      h("div", { class: ["room-columns", book && "is-book"] },
        h("div", { class: "room-primary" }, left),
        right, book ? null : h("div", { class: "room-continue" },
          primary ? resume() : null,
          renderRoomsSpacesHome(t, { maxShortcuts: homeSpaceLimit() }),
          buildComingCard(t.coming_up ?? [], { apps: nonSpaceApps(t), fronts: s.fronts })))));
  if (stale) for (const button of screen.querySelectorAll<HTMLButtonElement>(".room-choice")) {
    button.disabled = true;
    button.title = "Reconnect and review this question before answering.";
  }
  return screen;
}
