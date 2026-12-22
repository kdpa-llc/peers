/** Home hand-over and shared Home helpers: requests, answers, changes, next actions, coming up, demo notice (LAYOUT.md C8, C12, C14.2). */
import { roomsEnabled } from "../lib/rooms.ts";
import { inferredWriter } from "../lib/rooms-reading.ts";
import { disambiguators } from "../lib/rooms-search.ts";
import { deliveryLabel } from "../lib/decisions.ts";
import { waitingInfo } from "./rooms-decision.ts";
import { h, replace, type Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { api } from "../lib/api.ts";
import { stripPageExt } from "../lib/agents.ts";
import { sendToVault, type VaultSendAction, type VaultSendKind } from "../lib/command-bar.ts";
import { AskFlightTracker } from "../lib/redraw-hold.ts";
import { ago, clock } from "../lib/time.ts";
import { answerAsk, botById, deliveryState, fail, go, HAS_TASKS, loadState, loadToday, openThread, persist, selectBot, showChat, store, toast, type AskAnswerResult } from "../state.ts";
import type { BotStatus, TaskView } from "../types.ts";
import { confirmDialog, withButtonLoading } from "./common.ts";
import { crew } from "./crew.ts";
import {
  canSendAskChoiceClick, renderOrdinaryHome, renderOrdinaryHomeError, renderOrdinaryHomeSkeleton,
} from "./home.ts";
import { taskRow } from "./tasks.ts";

export type VaultSender = (botId: string, text: string) => Promise<{ threadId?: string }>;

export function openAgentChat(botId: string, threadId?: string, opts: { brief?: boolean } = {}): void {
  const s = store.get();
  if (s.trail || s.paneTab !== "chat") {
    store.set({ trail: null, trailData: null, paneTab: "chat" });
  }
  if (threadId && (opts.brief || s.botId !== botId || s.threadId !== threadId || s.showThreads)) {
    openThread(botId, threadId, opts);
  } else if (!threadId && s.botId !== botId) {
    selectBot(botId);
  }
  showChat();
}

/** Shared sending path to any chosen agent for the phone's New sheet and the command bar (C10.4–C10.6, C14.4). */
export function dispatchAgentSend(
  bot: Pick<BotStatus, "id" | "name">,
  kind: VaultSendKind,
  text: string,
  sendNew: VaultSender,
  onFail?: (rawText: string, err: unknown, setAction: (action: VaultSendAction) => void) => void,
): Promise<boolean> {
  return sendToVault(
    { botId: bot.id, botName: bot.name, kind, text, ...(onFail ? { onFail } : {}) },
    {
      sendNew,
      openChat: openAgentChat,
      notify: (msg, action) => toast(msg, { action }),
      onError: (err, action) => fail(err, action ? { action } : undefined),
    },
  );
}

/** Shared Vault sending path for the command bar (C10.4–C10.6). */
export function dispatchVaultSend(
  kind: VaultSendKind,
  text: string,
  sendNew: VaultSender,
  onFail?: (rawText: string, err: unknown, setAction: (action: VaultSendAction) => void) => void,
): Promise<boolean> {
  const vault = store.get().bots.find((b) => b.kind === "vault");
  if (!vault) return Promise.resolve(false);
  return dispatchAgentSend(vault, kind, text, sendNew, onFail);
}

let changesOpen = false;
let nextActionsOpen = false;

export type Ask = {
  key: string;
  kind?: "question";
  why?: string;
  caution?: string;
  sourceCount?: number;
  urgent?: boolean;
  bot: BotStatus | undefined;
  name: string;
  stageName?: string;
  text: string;
  compactText?: string;
  button?: string;
  answers?: { botId: string; threadId: string; messageId?: string; choices: string[] };
  conversation?: { botId: string; threadId: string; at?: string };
  needsKind?: "reply" | "waiting" | "failure";
  detail?: string;
  pose: "needs" | "replied";
  open?: () => void;
};

function openChat(botId: string, threadId: string): void {
  openThread(botId, threadId);
  showChat();
}

export function formatTodayDate(now: Date): string {
  const parts = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("weekday")} ${pick("day")} ${pick("month")}`.trim();
}

export function formatShortTodayDate(now: Date): string {
  const parts = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("weekday")} ${pick("day")} ${pick("month")}`.trim();
}

export function homeAsks(t: any): Ask[] {
  const n = t?.needs_you ?? {};
  const rooms = roomsEnabled("decisions");
  const vaultBot = store.get().bots.find((b) => b.kind === "vault");
  const asks: Ask[] = [];
  (n.asks ?? []).forEach((a: any, i: number) => {
    asks.push({
      key: `ask:${a.bot_id}:${a.thread_id}:${a.message_id ?? i}`,
      kind: "question",
      ...(rooms ? { why: a.why, caution: a.caution, sourceCount: a.source_count } : {}),
      bot: botById(a.bot_id),
      name: a.bot,
      stageName: `${a.bot} asks`,
      text: a.question,
      button: "Reply",
      conversation: { botId: a.bot_id, threadId: a.thread_id, at: a.at },
      answers: {
        botId: a.bot_id,
        threadId: a.thread_id,
        ...(typeof a.message_id === "string" && a.message_id ? { messageId: a.message_id } : {}),
        choices: Array.isArray(a.answers) ? a.answers : [],
      },
      pose: "needs",
      open: () => openChat(a.bot_id, a.thread_id),
    });
  });
  (n.replies ?? []).forEach((r: any, i: number) => {
    asks.push({
      key: `reply:${r.bot_id}:${r.thread_id ?? i}`,
      bot: botById(r.bot_id),
      name: r.bot,
      text: r.title,
      button: "Reply",
      needsKind: "reply",
      conversation: r.thread_id ? { botId: r.bot_id, threadId: r.thread_id, at: r.at } : undefined,
      pose: "replied",
      open: () => openChat(r.bot_id, r.thread_id),
    });
  });
  (n.waiting ?? []).forEach((w: any, i: number) => {
    asks.push({
      key: `waiting:${w.bot_id}:${w.thread_id ?? i}` + (rooms && w.at ? ":" + w.at : ""),
      bot: botById(w.bot_id),
      name: w.bot,
      text: rooms ? (w.title || "Waiting in T3") : `Waits for your approval: ${w.title}`,
      compactText: w.title || "Waits for your approval",
      button: rooms ? (store.get().user?.role === "owner" && store.get().t3Available ? "Review" : "Details") : "See why",
      needsKind: "waiting",
      conversation: w.thread_id ? { botId: w.bot_id, threadId: w.thread_id, at: w.at } : undefined,
      pose: "needs",
      open: rooms ? () => waitingInfo(w.bot, w.bot_id, w.thread_id, w.title) : () => openChat(w.bot_id, w.thread_id),
    });
  });
  (n.failures ?? []).forEach((f: any, i: number) => {
    asks.push({
      key: `failure:${f.bot_id}:${f.thread_id ?? i}` + (rooms && f.at ? ":" + f.at : ""),
      bot: botById(f.bot_id),
      name: f.bot,
      text: `A run failed: ${f.title}`,
      button: "See error",
      needsKind: "failure",
      conversation: f.thread_id ? { botId: f.bot_id, threadId: f.thread_id, at: f.at } : undefined,
      detail: f.detail,
      pose: "needs",
      open: () => openChat(f.bot_id, f.thread_id),
    });
  });
  (n.notes ?? []).forEach((note: any, i: number) => {
    const unresolved = note.status === "unresolved";
    asks.push({
      key: `note:${note.path}:${note.annotation_id ?? i}`,
      bot: vaultBot,
      name: "Vault",
      text: unresolved
        ? `The page changed here. Comment again. ${note.instruction || "(no instruction)"}`
        : `A comment failed. ${note.instruction || "(no instruction)"}`,
      button: unresolved ? "Comment again" : "Open page",
      pose: "needs",
      open: () => { void import("./bot.ts").then(({ goToPageComments }) => goToPageComments(note)); },
    });
  });
  (n.outside_scope ?? []).forEach((o: any) => {
    asks.push({
      key: `outside:${o.bot_id}:${o.path}` + (rooms ? ":" + (o.hash ?? o.at) : ""),
      ...(rooms && o.source ? { urgent: true } : {}),
      bot: botById(o.bot_id),
      name: o.bot,
      text: rooms ? `${o.source ? "Source changed" : "Change outside the assignment"} · ${o.path}`
        : o.source ? `${o.bot} changed a source` : `Changed a page outside its folder: ${o.path}`,
      ...(rooms ? { detail: "This agent was recently active. The author of the change is unverified." } : {}),
      button: "Review",
      pose: "needs",
      open: () => go({ view: "page", path: o.path }),
    });
  });
  (n.review ?? []).forEach((r: any) => {
    asks.push({
      key: `review:${r.bot_id}`,
      ...(rooms ? { urgent: true } : {}),
      bot: botById(r.bot_id),
      name: r.bot,
      text: "Its triggers or write access changed outside Peers",
      button: "Review",
      pose: "needs",
      open: () => go({ view: "bot", id: r.bot_id }),
    });
  });
  const isOwner = store.get().user?.role !== "member";
  (n.lost ?? []).forEach((l: any) => {
    asks.push({
      key: `lost:${l.bot_id}:${l.path}`,
      bot: botById(l.bot_id),
      name: l.bot,
      text: `Lost what it looks after: ${l.path}`,
      ...(isOwner
        ? {
            button: "Remove",
            open: async () => {
              const ok = await confirmDialog(
                `Remove ${l.bot}?`,
                `Its page or folder (${l.path}) is no longer there. Removing it clears this notice; past conversations stay in history.`,
                "Remove",
                true,
              );
              if (!ok) return;
              try {
                await api.del(`/api/bots/${encodeURIComponent(l.bot_id)}`);
                await Promise.all([loadState(), loadToday()]);
                toast(`Removed ${l.bot}`);
              } catch (err) { fail(err); }
            },
          }
        : {}),
      pose: "needs",
    });
  });
  (n.spaces ?? []).forEach((sp: any) => {
    const count = Number(sp.problems) || 0;
    asks.push({
      key: `space:${sp.bot_id}:${sp.entry}`,
      bot: botById(sp.bot_id),
      name: sp.bot,
      text: count === 1 ? "Its space has 1 problem" : `Its space has ${count} problems`,
      button: "Open",
      pose: "needs",
      open: () => {
        selectBot(sp.bot_id);
        go({ view: "page", path: sp.entry });
      },
    });
  });
  (n.invalid ?? []).forEach((inv: any, i: number) => {
    asks.push({
      key: `invalid:${inv.folder ?? inv.path ?? inv.reason ?? i}`,
      ...(rooms ? { urgent: true, button: "Inspect", open: () => go({ view: "settings" }) } : {}),
      bot: vaultBot,
      name: "Vault",
      text: rooms ? `${inv.folder ?? "Agent settings"} · ${inv.reason}` : `An agent definition can't be read: ${inv.reason}`,
      pose: "needs",
    });
  });
  return asks;
}

export function demoCard(): Node | null {
  const s = store.get();
  if (!s.demo || s.demoHidden) return null;
  return h("div", { class: "demo-card", role: "note" },
    h("div", { class: "demo-card-top" },
      h("span", { class: "t" }, "Agents are scripted in this demo. Nothing leaves this computer."),
      h("button", {
        class: "icon-btn", type: "button", "aria-label": "Hide this notice",
        onclick: () => {
          persist("demoHidden", "1");
          store.set({ demoHidden: true });
        },
      }, icon("x", 15))),
    h("button", {
      class: "btn small demo-setup-btn", type: "button", dataset: { tap: "extended" },
      onclick: () => go({ view: "settings" }),
    }, "Set up agents"));
}

const askFlightExpireListeners = new Set<(key: string) => void>();

export function onAskFlightExpire(fn: (key: string) => void): () => void {
  askFlightExpireListeners.add(fn);
  return () => { askFlightExpireListeners.delete(fn); };
}

const inFlightAsks = new AskFlightTracker({
  settleMs: 5000,
  onExpire: (key) => {
    const s = store.get();
    if (s.route.view === "today") {
      store.set({ layoutTick: s.layoutTick + 1 });
    }
    for (const fn of askFlightExpireListeners) fn(key);
  },
});

function askFlightKey(answers: Pick<NonNullable<Ask["answers"]>, "botId" | "threadId" | "messageId">): string {
  return `${answers.botId}:${answers.threadId}:${answers.messageId}`;
}

function syncInFlightAsksFromToday(t: any): void {
  const present = new Set<string>();
  for (const a of (t?.needs_you?.asks ?? []) as any[]) {
    present.add(askFlightKey({
      botId: a.bot_id,
      threadId: a.thread_id,
      messageId: typeof a.message_id === "string" && a.message_id ? a.message_id : undefined,
    }));
  }
  inFlightAsks.syncPresent(present);
}

store.on(["today"], (s) => {
  if (s.today) syncInFlightAsksFromToday(s.today);
});

store.on(["conversation"], (s) => {
  const conv = s.conversation;
  if (!conv || conv.thread.id === "new") return;
  const prefix = `${conv.thread.bot_id}:${conv.thread.id}:`;
  const activeKey = conv.thread.ask
    ? askFlightKey({
        botId: conv.thread.bot_id,
        threadId: conv.thread.id,
        messageId: conv.thread.ask.message_id,
      })
    : null;
  inFlightAsks.syncPrefix(prefix, activeKey);
});

export type AskAnswerButtonOpts = {
  send?: (answer: string, onPostAnswered: (result?: AskAnswerResult) => void) => Promise<void>;
  canSendClick?: (e: Event, btn: HTMLButtonElement) => boolean;
  choiceContent?: (answer: string, index: number, busy: boolean) => Node;
  focusAfter?: (hadFocus: boolean) => void;
  onDetachedFailure?: () => void;
  onPostAnswered?: (result: AskAnswerResult) => void;
};

export function roomChoiceContent(answer: string, _index: number, busy: boolean): HTMLElement {
  return h("span", { class: "room-pick" },
    h("span", null, busy ? "Sending…" : answer),
    busy ? h("span", { class: "spinner", "aria-hidden": "true" }) : icon("send", 19));
}

export function askAnswerButtons(
  answers: NonNullable<Ask["answers"]>,
  container: HTMLElement,
  buttonClass: (index: number) => string,
  focusKey?: (index: number) => string,
  onAnswered?: () => void,
  opts?: AskAnswerButtonOpts,
): HTMLButtonElement[] {
  const { botId, threadId, messageId, choices } = answers;
  const flightKey = askFlightKey(answers);
  const pendingIndex = inFlightAsks.get(flightKey);
  const locked = () => {
    const state = roomsEnabled("decisions") && messageId ? deliveryState(threadId, messageId) : undefined;
    return state && state !== "rejected" ? state : undefined;
  };
  if (pendingIndex !== undefined) {
    container.setAttribute("aria-busy", "true");
  }
  const allowClick = opts?.canSendClick ?? canSendAskChoiceClick;
  const buttons: HTMLButtonElement[] = [];
  for (let i = 0; i < choices.length; i++) {
    const answer = choices[i]!;
    const isPendingChoice = pendingIndex === i;
    const btn = h("button", {
      class: isPendingChoice ? `${buttonClass(i)} is-loading` : buttonClass(i),
      type: "button",
      disabled: pendingIndex !== undefined || !!locked(),
      ...(isPendingChoice ? { "aria-busy": "true" } : {}),
      dataset: {
        askChoice: "1",
        ...(focusKey ? { focus: focusKey(i) } : {}),
      },
      onkeydown: (e: KeyboardEvent) => {
        if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
      },
      onclick: async (e: Event) => {
        e.stopPropagation();
        if (!allowClick(e, btn)) return;
        const blocked = locked();
        if (blocked) { toast(deliveryLabel(blocked)); return; }
        if (inFlightAsks.has(flightKey) || buttons.some((b) => b.disabled)) return;
        const hadFocus = container.contains(document.activeElement);
        const siblings = buttons.filter((b) => b !== btn);
        const prevNodes = [...btn.childNodes];
        let postAnswered = false;
        inFlightAsks.start(flightKey, i);
        btn.disabled = true;
        btn.setAttribute("aria-busy", "true");
        btn.classList.add("is-loading");
        if (opts?.choiceContent) replace(btn, opts.choiceContent(answer, i, true));
        else replace(btn, h("span", { class: "spinner", "aria-hidden": "true" }), "Sending…");
        for (const b of siblings) b.disabled = true;
        container.setAttribute("aria-busy", "true");
        const markAnswered = (result: AskAnswerResult = "sent"): void => {
          postAnswered = true;
          inFlightAsks.markSent(flightKey);
          opts?.onPostAnswered?.(result);
        };
        try {
          if (opts?.send) {
            await opts.send(answer, markAnswered);
          } else {
            await answerAsk(botId, threadId, answer, messageId, markAnswered);
          }
          if (!postAnswered) markAnswered();
          if (store.get().today) syncInFlightAsksFromToday(store.get().today);
          onAnswered?.();
          if (opts?.focusAfter) {
            opts.focusAfter(hadFocus);
          } else if (
            hadFocus &&
            (!document.activeElement ||
              document.activeElement === document.body ||
              !document.activeElement.isConnected ||
              container.contains(document.activeElement))
          ) {
            document.querySelector<HTMLElement>("h1.home-title")?.focus();
          }
        } catch (err) {
          fail(err);
          if (!postAnswered) {
            inFlightAsks.cancel(flightKey);
            if (btn.isConnected) {
              btn.classList.remove("is-loading");
              btn.removeAttribute("aria-busy");
              btn.disabled = false;
              replace(btn, ...prevNodes);
              for (const b of siblings) b.disabled = false;
              container.removeAttribute("aria-busy");
              if (hadFocus) btn.focus();
            } else if (opts?.onDetachedFailure) {
              opts.onDetachedFailure();
            } else if (store.get().route.view === "today") {
              // A redraw ran while sending and rendered fresh disabled buttons: redraw now so they become usable again.
              const restoreKey = hadFocus && focusKey ? focusKey(i) : null;
              store.set({ layoutTick: store.get().layoutTick + 1 });
              if (restoreKey) {
                queueMicrotask(() => {
                  document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(restoreKey)}"]`)?.focus();
                });
              }
            }
          }
        }
      },
    }, opts?.choiceContent?.(answer, i, isPendingChoice)
      ?? (isPendingChoice ? [h("span", { class: "spinner", "aria-hidden": "true" }), "Sending…"] : answer)) as HTMLButtonElement;
    buttons.push(btn);
  }
  return buttons;
}

export function changeRow(c: any, opts: { focusKey?: string } = {}): HTMLElement {
  const inferred = (roomsEnabled("decisions") || roomsEnabled("reading")) && inferredWriter(c.author);
  const by = inferred ? "· Author unverified" : c.author === "external" ? "outside Peers" : `by ${c.author_name}`;
  const folder = c.path.split("/").slice(0, -1).join("/") || "Vault";
  const lead = inferred || c.author === "external" || c.author === "human" || (typeof c.author === "string" && c.author.startsWith("user:"))
    ? h("span", { class: "icon-disc" }, icon("file", 16))
    : crew(botById(c.author), 32);
  const pageName = stripPageExt(c.path.split("/").pop()!);
  const what = `${c.created ? "New" : "Changed"} ${by}`;
  const age = h("span", { class: "age" }, ago(c.at));
  // Rooms keeps the time in the sentence, so a phone row has the width for its words.
  const inline = roomsEnabled("decisions");
  return h("div", { class: "queue-row", onclick: () => go({ view: "page", path: c.path }) },
    lead,
    h("div", { class: "body" },
      h("div", { class: "t" }, pageName),
      h("div", { class: "d" }, inline ? [what, " · ", age, " · ", folder] : `${what} · ${folder}`)),
    inline ? null : age,
    h("button", {
      class: "btn small",
      type: "button",
      dataset: { tap: "extended", ...(opts.focusKey ? { focus: opts.focusKey } : {}) },
    }, "Review"));
}

export function focusAddedRow(row: HTMLElement | undefined): void {
  if (!row) return;
  const target = row.matches("button:not([disabled]), a[href], [tabindex]")
    ? row
    : row.querySelector<HTMLElement>("button:not([disabled]), a[href], [tabindex]");
  if (target) {
    target.focus();
    return;
  }
  row.tabIndex = -1;
  row.focus();
}

/** Rooms puts each Home heading above its surface. The original client keeps
 * the heading and rows on one card. */
function cardBody(...children: Child[]): Child {
  return roomsEnabled("decisions") ? h("div", { class: "room-list" }, children) : children;
}

export function buildChangesCard(
  changes: any[],
  extraClass?: string,
  opts: { focusKeys?: boolean; separateHeadAction?: boolean; beforeRows?: HTMLElement } = {},
): HTMLElement | null {
  if (!changes.length) return null;
  const shown = changesOpen ? changes : changes.slice(0, 4);
  const rest = changes.slice(shown.length);
  const makeRow = (c: any): HTMLElement => changeRow(c, opts.focusKeys ? { focusKey: `home:change:${c.path}` } : undefined);
  const seenBtn = h("button", {
    class: "btn quiet small",
    type: "button",
    dataset: { tap: "extended", ...(opts.focusKeys ? { focus: "home:changes:seen" } : {}) },
    onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => act("/api/seen/all", "Marked everything as seen")),
  }, "Mark all seen");
  const head = roomsEnabled("decisions")
    ? h("h2", { class: "sec" }, "Recent changes")
    : opts.separateHeadAction
    ? h("div", { class: "card-head" },
        h("h2", { class: "sec" }, "Changed since you looked", h("span", { class: "count" }, String(changes.length))),
        seenBtn)
    : h("h2", { class: "sec" }, "Changed since you looked", h("span", { class: "count" }, String(changes.length)), seenBtn);
  let moreBtn: HTMLButtonElement | null = null;
  if (rest.length) {
    moreBtn = h("button", {
      class: "btn quiet small",
      type: "button",
      dataset: { tap: "extended", ...(opts.focusKeys ? { focus: "home:changes:more" } : {}) },
      onclick: () => {
        changesOpen = true;
        const added = rest.map(makeRow);
        moreBtn?.before(...added);
        moreBtn?.remove();
        focusAddedRow(added[0]);
      },
    }, `Show ${rest.length} more`);
  }
  return h("section", { class: extraClass ? `card home-card ${extraClass}` : "card home-card" },
    head,
    cardBody(opts.beforeRows ?? null, shown.map(makeRow), moreBtn));
}

export function buildNextActionsCard(
  t: any,
  opts: { focusKeys?: boolean; separateHeadAction?: boolean } = {},
): HTMLElement | null {
  const allNextTasks = ((t.next_actions ?? []) as TaskView[]).slice(0, 6);
  if (!allNextTasks.length) return null;
  const shownTasks = nextActionsOpen ? allNextTasks : allNextTasks.slice(0, 4);
  const restTasks = allNextTasks.slice(shownTasks.length);
  const makeTask = (task: TaskView): HTMLElement => {
    const row = taskRow(task);
    if (opts.focusKeys) row.dataset.focus = `home:task:${task.path}:${task.line}`;
    return row;
  };
  const openTotal = typeof t.tasks_open === "number" ? t.tasks_open : allNextTasks.length;
  const allTasksLabel = t.task_file_limit ? "View tasks"
    : openTotal > allNextTasks.length ? `All ${openTotal} tasks` : "All tasks";
  const allTasksBtn = HAS_TASKS
    ? h("button", {
        class: "btn quiet small",
        type: "button",
        dataset: { tap: "extended", ...(opts.focusKeys ? { focus: "home:next:all" } : {}) },
        onclick: () => go({ view: "tasks" }),
      }, allTasksLabel)
    : null;
  const count = h("span", { class: "count" }, String(allNextTasks.length));
  const head = opts.separateHeadAction
    ? h("div", { class: "card-head" }, h("h2", { class: "sec" }, "Next actions", count), allTasksBtn)
    : h("h2", { class: "sec" }, "Next actions", count, allTasksBtn);
  let moreTasksBtn: HTMLButtonElement | null = null;
  if (restTasks.length) {
    moreTasksBtn = h("button", {
      class: "btn quiet small",
      type: "button",
      dataset: { tap: "extended", ...(opts.focusKeys ? { focus: "home:next:more" } : {}) },
      onclick: () => {
        nextActionsOpen = true;
        const added = restTasks.map(makeTask);
        moreTasksBtn?.before(...added);
        moreTasksBtn?.remove();
        focusAddedRow(added[0]);
      },
    }, `Show ${restTasks.length} more`);
  }
  return h("section", { class: "card next-actions" },
    head,
    cardBody(shownTasks.map(makeTask), moreTasksBtn));
}

export function buildComingCard(
  comingRaw: any[],
  opts: { apps?: string[]; fronts?: Record<string, string>; extraClass?: string } = {},
): HTMLElement | null {
  const coming = comingRaw.slice(0, 5);
  const apps = opts.apps ?? [];
  const fronts = opts.fronts ?? {};
  if (!coming.length && !apps.length) return null;
  const folders = roomsEnabled("decisions") ? disambiguators(apps.map((path) => {
    const parts = path.split("/");
    return { title: parts.pop() || path, folder: parts.join("/") };
  })) : [];
  const rooms = roomsEnabled("decisions");
  const events = coming.map((c: any) =>
    h("div", { class: "soon-row" },
      h("span", { class: "time" }, clock(c.at)),
      crew(botById(c.bot_id), 22),
      h("span", { class: "label" }, `${c.bot} · ${c.label}`)));
  const tiles = apps.map((path, index) => {
      const base = path.split("/").pop() || path;
      const name = folders[index] ? `${folders[index]} · ${base}` : base;
      const target = fronts[path] || `${path}/index.html`;
      return h("button", {
        class: "soon-row",
        type: "button",
        onclick: () => go({ view: "page", path: target }),
      },
        h("span", { class: "icon-disc" }, icon("app", 20)),
        h("span", { class: "label" }, name));
    });
  return h("section", { class: opts.extraClass ? `card home-card ${opts.extraClass}` : "card home-card" },
    h("h2", { class: "sec" }, coming.length ? "Coming up" : "Dashboards"),
    events.length ? cardBody(events) : null,
    tiles.length && events.length ? rooms
      ? h("h2", { class: "sec room-tiles-head" }, "Dashboards")
      : h("div", { class: "sub-label" }, "Dashboards") : null,
    rooms && tiles.length ? h("div", { class: "room-tiles" }, tiles) : tiles);
}

export function renderToday(existingRoot?: HTMLElement | null): Node {
  const s = store.get();
  const t = s.today;
  const dateText = formatTodayDate(new Date());
  if (!t) {
    if (s.todayError) return renderOrdinaryHomeError(dateText, s.todayError);
    void loadToday().catch(fail);
    return renderOrdinaryHomeSkeleton(dateText);
  }
  return renderOrdinaryHome(t, dateText, existingRoot);
}

async function act(path: string, msg: string): Promise<void> {
  try {
    await api.post(path);
    toast(msg);
    await loadToday();
  } catch (err) { fail(err); }
}
