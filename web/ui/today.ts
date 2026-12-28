/** Home hand-over and shared Home helpers: requests, answers, changes, next actions, coming up, demo notice (LAYOUT.md C8, C12, C14.2). */
import { inferredWriter } from "../lib/reading.ts";
import { disambiguators } from "../lib/search.ts";
import { deliveryLabel } from "../lib/decisions.ts";
import { waitingInfo } from "./decision.ts";
import { h, replace, type Child } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { api } from "../lib/api.ts";
import { stripPageExt } from "../lib/agents.ts";
import { sendToVault, type VaultSendAction, type VaultSendKind } from "../lib/command-bar.ts";
import { AskFlightTracker } from "../lib/redraw-hold.ts";
import { ago } from "../lib/time.ts";
import { runClock } from "../lib/triggers.ts";
import { answerAsk, botById, deliveryState, fail, go, loadState, loadToday, openThread, selectBot, showChat, store, toast, type AskAnswerResult } from "../state.ts";
import type { BotStatus } from "../types.ts";
import { confirmDialog } from "./common.ts";
import { crew } from "./crew.ts";
import {
  canSendAskChoiceClick, renderOrdinaryHome, renderOrdinaryHomeError, renderOrdinaryHomeSkeleton,
} from "./home.ts";

type VaultSender = (botId: string, text: string) => Promise<{ threadId?: string }>;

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
function dispatchAgentSend(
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

function formatTodayDate(now: Date): string {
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
  const vaultBot = store.get().bots.find((b) => b.kind === "vault");
  const asks: Ask[] = [];
  (n.asks ?? []).forEach((a: any, i: number) => {
    asks.push({
      key: `ask:${a.bot_id}:${a.thread_id}:${a.message_id ?? i}`,
      kind: "question",
      why: a.why, caution: a.caution, sourceCount: a.source_count,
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
      key: `waiting:${w.bot_id}:${w.thread_id ?? i}` + (w.at ? ":" + w.at : ""),
      bot: botById(w.bot_id),
      name: w.bot,
      text: w.title || "Waiting in T3",
      compactText: w.title || "Waits for your approval",
      button: store.get().user?.role === "owner" && store.get().t3Available ? "Review" : "Details",
      needsKind: "waiting",
      conversation: w.thread_id ? { botId: w.bot_id, threadId: w.thread_id, at: w.at } : undefined,
      pose: "needs",
      open: () => waitingInfo(w.bot, w.bot_id, w.thread_id, w.title),
    });
  });
  (n.failures ?? []).forEach((f: any, i: number) => {
    asks.push({
      key: `failure:${f.bot_id}:${f.thread_id ?? i}` + (f.at ? ":" + f.at : ""),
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
      key: `outside:${o.bot_id}:${o.path}` + (":" + (o.hash ?? o.at)),
      ...(o.source ? { urgent: true } : {}),
      bot: botById(o.bot_id),
      name: o.bot,
      text: `${o.source ? "Source changed" : "Change outside the assignment"} · ${o.path}`,
      detail: "This agent was recently active. The author of the change is unverified.",
      button: "Review",
      pose: "needs",
      open: () => go({ view: "page", path: o.path }),
    });
  });
  const isOwner = store.get().user?.role === "owner";
  if (isOwner) (n.review ?? []).forEach((r: any) => {
    asks.push({
      key: `review:${r.bot_id}`,
      urgent: true,
      bot: botById(r.bot_id),
      name: r.bot,
      text: "Check when it runs and what it can edit",
      button: "Review",
      pose: "needs",
      open: () => { void import("./bot.ts").then(({ openBotReview }) => openBotReview(r.bot_id)); },
    });
  });
  if (isOwner) (n.lost ?? []).forEach((l: any) => {
    asks.push({
      key: `lost:${l.bot_id}:${l.path}`,
      bot: botById(l.bot_id),
      name: l.bot,
      text: `Lost what it looks after: ${l.path}`,
      button: "Remove",
      open: async () => {
        const ok = await confirmDialog(
          `Remove ${l.bot}?`,
          `Its page or folder (${l.path}) is no longer there. Removing it clears this notice. Past conversations stay in history.`,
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
  if (isOwner) (n.invalid ?? []).forEach((inv: any, i: number) => {
    asks.push({
      key: `invalid:${inv.folder ?? inv.path ?? inv.reason ?? i}`,
      urgent: true, button: "Inspect", open: () => go({ view: "settings" }),
      bot: vaultBot,
      name: "Vault",
      text: `${inv.folder ?? "Agent settings"} · ${inv.reason}`,
      pose: "needs",
    });
  });
  return asks;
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

type AskAnswerButtonOpts = {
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
    const state = messageId ? deliveryState(threadId, messageId) : undefined;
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

function changeRow(c: any, opts: { focusKey?: string } = {}): HTMLElement {
  const inferred = inferredWriter(c.author);
  const by = inferred ? "· Author unverified" : c.author === "external" ? "outside Peers" : `by ${c.author_name}`;
  const folder = c.path.split("/").slice(0, -1).join("/") || "Vault";
  const lead = inferred || c.author === "external" || c.author === "human" || (typeof c.author === "string" && c.author.startsWith("user:"))
    ? h("span", { class: "icon-disc" }, icon("file", 16))
    : crew(botById(c.author), 32);
  const pageName = stripPageExt(c.path.split("/").pop()!);
  const what = `${c.created ? "New" : "Changed"} ${by}`;
  const age = h("span", { class: "age" }, ago(c.at));
  // Keep the time in the sentence, so a phone row has the width for its words.
  return h("div", { class: "queue-row", onclick: () => go({ view: "page", path: c.path }) },
    lead,
    h("div", { class: "body" },
      h("div", { class: "t" }, pageName),
      h("div", { class: "d" }, [what, " · ", age, " · ", folder])),
    h("button", {
      class: "btn small",
      type: "button",
      dataset: { tap: "extended", ...(opts.focusKey ? { focus: opts.focusKey } : {}) },
    }, "Review"));
}

function focusAddedRow(row: HTMLElement | undefined): void {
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

/** Each Home heading sits above the surface that holds its rows. */
function cardBody(...children: Child[]): Child {
  return h("div", { class: "room-list" }, children);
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
  const head = h("h2", { class: "sec" }, "Recent changes");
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

export function buildComingCard(
  comingRaw: { bot_id: string; bot: string; at: string; tz?: string; label: string; frequency?: string; trigger_id?: string }[],
  opts: { apps?: string[]; fronts?: Record<string, string>; extraClass?: string } = {},
): HTMLElement | null {
  const coming = comingRaw.slice(0, 5);
  const apps = opts.apps ?? [];
  const fronts = opts.fronts ?? {};
  if (!coming.length && !apps.length) return null;
  const folders = disambiguators(apps.map((path) => {
    const parts = path.split("/");
    return { title: parts.pop() || path, folder: parts.join("/") };
  }));
  // Use the zone that produced these slots even if /state has just changed.
  const clock = runClock(coming[0]?.tz ?? store.get().vault?.tz);
  const events = coming.map(c => {
    const at = new Date(c.at);
    const time = clock.time.format(at);
    const date = clock.date.format(at);
    return h("button", {
      type: "button", class: "room-row room-upcoming",
      dataset: { triggerLink: c.trigger_id, focus: `home:schedule:${c.bot_id}:${c.trigger_id ?? ""}` },
      "aria-label": `Open ${c.bot} trigger, ${date} at ${time} ${clock.label}, ${c.frequency ?? c.label}`,
      onclick: () => go({ view: "bot", id: c.bot_id, trigger: c.trigger_id }),
    },
      h("time", { datetime: c.at }, h("strong", null, time), h("span", null, date)),
      crew(botById(c.bot_id), 34),
      h("span", { class: "room-description" }, h("strong", { dir: "auto" }, c.bot), h("small", null, c.frequency ?? c.label)),
      icon("chevronRight", 16));
  });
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
    h("h2", { class: "sec upcoming-head" }, coming.length ? "Coming up" : "Dashboards",
      coming.length ? h("small", null, clock.label) : null),
    events.length ? h("div", { class: "room-list" }, events) : null,
    tiles.length && events.length ? h("h2", { class: "sec room-tiles-head" }, "Dashboards") : null,
    tiles.length ? h("div", { class: "room-tiles" }, tiles) : tiles);
}

export function renderToday(): Node {
  const s = store.get();
  const t = s.today;
  const dateText = formatTodayDate(new Date());
  if (!t) {
    if (s.todayError) return renderOrdinaryHomeError(dateText, s.todayError);
    void loadToday().catch(fail);
    return renderOrdinaryHomeSkeleton(dateText);
  }
  return renderOrdinaryHome(t, dateText);
}

