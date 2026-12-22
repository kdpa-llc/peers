import { classifyWork } from "../lib/decisions.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { evidence, outcomeNotice } from "./rooms-decision.ts";
import { api } from "../lib/api.ts";
import { h, isTyping, replace } from "../lib/dom.ts";
import { finishNeeds, needsIndex, needsKey, needsSummary, reviewSummary, recordNeedsRead, settleNeed, startNeeds, stepNeeds, syncNeeds, type Need, type NeedsQueue } from "../lib/needs.ts";
import { CHOICE_REST_MS, didChoiceButtonsMove, type ChoiceButtonBox } from "../lib/redraw-hold.ts";
import { ago } from "../lib/time.ts";
import { answerAsk, fail, go, goBack, loadToday, markThreadRead, onNeedsChatRead, store } from "../state.ts";
import type { Conversation } from "../types.ts";
import { renderMessage } from "./bot.ts";
import { skeletonLines } from "./common.ts";
import { crew } from "./crew.ts";
import { canSendScopedChoiceClick, deferNeedsRedraw, measureHomeChoiceButtons } from "./home.ts";
import { askAnswerButtons, homeAsks, onAskFlightExpire, type Ask } from "./today.ts";

type Context = { status: "loading" | "failed" } | { status: "ready"; conversation: Conversation };
type QueueItem = Ask & Need;
type NeedEntry = NeedsQueue<QueueItem>["entries"][number];

export function handleNeedsKeys(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || store.get().route.view !== "needs" || isTyping(event.target)) return false;
  if (document.querySelector(".menu:not(.hidden), .modal:not(.hidden), .palette:not(.hidden), .model-pop:not(.hidden), .popover:not(.hidden)")) return false;
  if (event.repeat && (event.key === "Enter" || event.key === " ")
    && event.target instanceof Element && event.target.closest(".needs-screen")) return true;
  const action = needsKey(event, false);
  if (action === null) return false;
  const screen = document.querySelector(".needs-screen");
  if (!screen) return false;
  if (typeof action === "number") {
    if (!screen.classList.contains("choices-resting")) {
      screen.querySelectorAll<HTMLButtonElement>(".needs-choice")[action]?.click();
    }
  } else {
    const selectors = { previous: ".needs-prev", next: ".needs-next", open: ".needs-open", done: ".needs-done" };
    screen.querySelector<HTMLButtonElement>(selectors[action])?.click();
  }
  return true;
}

function byline(item: Ask): string {
  if (item.stageName) return item.stageName;
  if (item.needsKind === "reply") return `${item.name} replied`;
  if (item.needsKind === "waiting") return roomsEnabled("decisions") ? `${item.name} · Waiting in T3` : `${item.name} waits for your approval`;
  if (item.needsKind === "failure") return `${item.name} failed`;
  return item.name;
}

function focusNeedsElement(element: HTMLElement): void {
  element.dataset.needsAutoFocus = "1";
  element.addEventListener("blur", () => { delete element.dataset.needsAutoFocus; }, { once: true });
  element.focus({ preventScroll: true });
}

export function mountNeeds(): HTMLElement {
  let queue: NeedsQueue<QueueItem> | null = null;
  let displayedKey: string | null | undefined;
  let wasOpen = false;
  let visit = 0;
  let contexts = new Map<string, Context>();
  let pending = new Set<string>();
  let openedChats = new Map<string, string>();
  let renderedAction = "";
  let boxes: ChoiceButtonBox[] = [];
  let restUntil = 0;
  let restTimer: number | undefined;
  let focusNextFor: string | null = null;
  const place = h("span", { class: "needs-place" });
  const announcement = h("span", { class: "sr-only", role: "status", "aria-atomic": "true" });
  const body = h("div", { class: "needs-body" });
  const when = h("span");
  const context = h("div", { class: "needs-context" });
  const receipt = h("p", { class: "needs-result sr-only", role: "status", "aria-atomic": "true" });
  const actions = h("div", { class: "needs-actions" }, receipt);
  const previous = h("button", { class: "btn quiet needs-prev", type: "button", onclick: () => move(-1) }) as HTMLButtonElement;
  const next = h("button", { class: "btn needs-next", type: "button", onclick: () => move(1) }) as HTMLButtonElement;
  const heading = h("h1", null, "Needs you");
  const screen = h("div", { class: "needs-screen" },
    h("header", { class: "needs-head" },
      h("button", { class: "btn quiet needs-done", type: "button", onclick: done }, "Done"),
      heading, place, announcement),
    body,
    h("footer", { class: "needs-foot" }, actions, h("div", { class: "needs-nav" }, previous, next)));

  function move(step: 1 | -1): void {
    if (store.get().route.view !== "needs" || !queue) return;
    refreshQueue();
    const fromEnd = queue.finished;
    const moved = step === 1 && next.textContent === "Finish" ? finishNeeds(queue) : stepNeeds(queue, step);
    if (moved !== queue) focusNextFor = null;
    queue = moved;
    if (fromEnd && step === -1) refreshQueue();
    render(true);
  }

  function done(): void {
    history.replaceState({ ...history.state, peersNeedsVisit: null }, "");
    goBack();
  }

  function leaveForItem(open: () => void): void {
    history.replaceState({ ...history.state, peersNeedsVisit: visit }, "");
    open();
  }

  function openConversation(item: Ask): void {
    const thread = item.conversation;
    if (!thread) return;
    leaveForItem(() => {
      const hash = `#/chat/${encodeURIComponent(thread.botId)}/${encodeURIComponent(thread.threadId)}/${visit}/needs`;
      openedChats.set(hash, thread.threadId);
      location.hash = hash;
    });
  }

  function loadContext(item: Ask, retry = false): void {
    const threadId = item.conversation?.threadId;
    if (!threadId || (!retry && contexts.has(item.key))) return;
    const cache = contexts;
    const done = (value: Context): void => {
      cache.set(item.key, value);
      const update = (): void => {
        if (cache !== contexts || !wasOpen || displayedKey !== item.key) return;
        renderContext(item);
        renderActions(queue?.entries[needsIndex(queue)]);
      };
      if (cache === contexts && wasOpen && displayedKey === item.key && !deferNeedsRedraw(update, "context")) update();
    };
    done({ status: "loading" });
    void api.get<Conversation>(`/api/threads/${encodeURIComponent(threadId)}`).then(
      (conversation) => done({ status: "ready", conversation }),
      () => done({ status: "failed" }),
    );
  }

  function renderContext(item: Ask): void {
    const value = contexts.get(item.key);
    const detail = item.detail ? h("p", { class: "needs-detail" }, item.detail) : null;
    if (value?.status === "ready") {
      const { messages, notes } = value.conversation;
      const time = ago(item.conversation?.at ?? value.conversation.thread.updated_at);
      when.textContent = time ? ` · ${time}` : "";
      const askId = item.answers?.messageId;
      const last = item.needsKind === "reply" ? item.conversation?.at : undefined;
      const message = askId
        ? messages.find((m) => m.role === "bot" && m.id === askId)
        : messages.findLast((m) => m.role === "bot" && (!last || Date.parse(m.at) <= Date.parse(last)));
      replace(context, message ? renderMessage(message, item.bot, undefined, notes, item.bot?.front ?? "") : null, detail);
    } else if (value?.status === "failed") {
      replace(context, h("p", null, "Could not load the conversation."),
        h("button", { class: "btn quiet", type: "button", onclick: () => loadContext(item, true) }, "Try again"), detail);
    } else {
      replace(context, skeletonLines(["92%", "76%", "60%"], { label: "Loading conversation" }), detail);
    }
  }

  function restUpperRow(): void {
    restUntil = Date.now() + CHOICE_REST_MS;
    screen.classList.add("choices-resting");
    clearTimeout(restTimer);
    restTimer = window.setTimeout(() => screen.classList.remove("choices-resting"), CHOICE_REST_MS);
  }

  function trackChoiceBoxes(): void {
    const after = measureHomeChoiceButtons(actions, "button");
    if (didChoiceButtonsMove(boxes, after, 0)) restUpperRow();
    boxes = after;
  }
  const choiceLayout = new ResizeObserver(trackChoiceBoxes);
  choiceLayout.observe(actions);
  choiceLayout.observe(screen);

  function repaint(): void {
    if (wasOpen && !deferNeedsRedraw(render, "render")) render();
  }

  function canAct(event: Event, button: HTMLButtonElement, key: string): boolean {
    return queue?.current === key && Date.now() >= restUntil
      && canSendScopedChoiceClick(event, button, restUntil);
  }

  function renderActions(entry: NeedEntry | undefined): void {
    const item = entry?.item;
    const result = entry?.result;
    const key = item?.key;
    const reply = item?.needsKind === "reply" ? item.conversation : undefined;
    const cached = key ? contexts.get(key) : undefined;
    const upTo = reply?.at ?? (cached?.status === "ready" ? cached.conversation.thread.last_run_at : undefined);
    const signature = JSON.stringify([key, result, Boolean(upTo)]);
    next.classList.toggle("primary", result?.kind === "answered" || result?.kind === "read");
    if (roomsEnabled("decisions") && item && next.textContent !== "Finish") {
      const label = result ? "Next" : "Leave pending";
      if (next.textContent !== label) next.textContent = label;
    }
    if (signature === renderedAction) return;
    renderedAction = signature;
    const hadFocus = actions.contains(document.activeElement);
    actions.removeAttribute("aria-busy");
    for (const button of actions.querySelectorAll("button")) button.remove();
    if (result && item && key) {
      const status = result.kind === "answered" ? `Sent: ${result.choice}`
        : result.kind === "read" ? "Marked as read"
        : result.kind === "newer-reply" ? "There is a newer reply"
        : item.kind === "question" ? "Already answered"
        : reply ? "Already read" : "No longer needs you";
      receipt.classList.remove("sr-only");
      if (roomsEnabled("decisions") && result.kind === "settled" && item.answers?.messageId) {
        replace(receipt, outcomeNotice(item.answers.threadId, item.answers.messageId));
      } else receipt.textContent = status;
      if (focusNextFor === key) {
        focusNextFor = null;
        focusNeedsElement(next);
      } else if (hadFocus) {
        const request = body.querySelector<HTMLElement>(".needs-request");
        if (request) focusNeedsElement(request);
      }
      trackChoiceBoxes();
      return;
    }
    receipt.classList.add("sr-only");
    receipt.textContent = "";
    if (!item || !key) {
      trackChoiceBoxes();
      return;
    }
    if (item.answers?.messageId && item.answers.choices.length) {
      const answers = item.answers;
      const openedVisit = visit;
      actions.append(...askAnswerButtons(answers, actions,
        (i) => `btn needs-choice${!roomsEnabled("decisions") && i === 0 ? " primary" : ""}`,
        (i) => `needs:${key}:${i}`,
        undefined,
        {
          canSendClick: (event, button) => canAct(event, button, key),
          choiceContent: (answer, i, busy) => h("span", { class: "needs-choice-content" },
            h("span", { class: busy ? "needs-choice-label is-sending" : "needs-choice-label" }, answer),
            h("kbd", { class: "needs-choice-key", "aria-hidden": "true" }, String(i + 1)),
            busy ? h("span", { class: "needs-choice-busy" },
              h("span", { class: "spinner", "aria-hidden": "true" }),
              h("span", { class: "sr-only" }, "Sending…")) : null),
          send: async (choice, markAnswered) => {
            const active = pending;
            active.add(key);
            try {
              await answerAsk(answers.botId, answers.threadId, choice, answers.messageId, (outcome) => {
                markAnswered();
                if (!queue || openedVisit !== visit) return;
                queue = settleNeed(queue, key, outcome === "sent" ? { kind: "answered", choice } : { kind: "settled" });
                if (outcome === "sent" && queue.current === key) focusNextFor = key;
                repaint();
              }, { notify: false });
            } finally {
              active.delete(key);
            }
          },
          onDetachedFailure: () => {
            if (queue?.current !== key) return;
            renderedAction = "";
            repaint();
          },
        }));
    } else if (reply) {
      const openedVisit = visit;
      const button = h("button", {
        class: "btn primary needs-read", type: "button", disabled: !upTo || pending.has(key),
        dataset: { focus: `needs:${key}:read` },
        onclick: async (event: Event) => {
          if (!upTo || pending.has(key) || !canAct(event, button, key)) return;
          const active = pending;
          active.add(key);
          button.disabled = true;
          button.setAttribute("aria-busy", "true");
          try {
            await markThreadRead(reply.threadId, upTo);
            if (queue && openedVisit === visit) {
              queue = settleNeed(queue, key, { kind: "read" });
              if (queue.current === key) focusNextFor = key;
              repaint();
            }
            void loadToday().catch(() => {});
          } catch (err) {
            fail(err);
            if (button.isConnected) {
              button.disabled = false;
              button.removeAttribute("aria-busy");
            } else if (queue?.current === key) {
              renderedAction = "";
              repaint();
            }
          } finally {
            active.delete(key);
          }
        },
      }, "Mark as read") as HTMLButtonElement;
      actions.append(button);
    } else {
      const open = item.open;
      if (open && item.button) {
        const button = h("button", {
          class: "btn primary", type: "button", dataset: { focus: `needs:${key}:open` },
          onclick: (event: Event) => {
            if (!canAct(event, button, key)) return;
            if (roomsEnabled("decisions") && item.needsKind === "waiting") open();
            else if (item.conversation) openConversation(item);
            else leaveForItem(open);
          },
        }, item.button) as HTMLButtonElement;
        actions.append(button);
      }
    }
    if (actions.querySelector("button")) restUpperRow();
    trackChoiceBoxes();
  }

  function render(stepped = false): void {
    const { todayError } = store.get();
    const index = queue ? needsIndex(queue) : -1;
    const entry = queue?.entries[index];
    const key = entry?.item.key ?? null;
    place.textContent = entry ? `${index + 1} of ${queue!.entries.length}` : "";
    if (displayedKey !== key || stepped) {
      previous.textContent = "Previous";
      previous.disabled = index < 1 && !queue?.finished;
      next.textContent = entry && index + 1 < queue!.entries.length ? "Next" : "Finish";
      next.disabled = !entry;
    }
    if (entry) {
      if (displayedKey !== key) {
        const item = entry.item;
        const time = ago(item.conversation?.at);
        when.textContent = time ? ` · ${time}` : "";
        const request = h("h2", { class: "needs-request", tabindex: -1 }, item.text);
        const rooms = roomsEnabled("decisions");
        const lead = [
          h("div", { class: "needs-agent" }, crew(item.bot, 56, { pose: item.pose }),
            h("div", null,
              h("p", { class: "needs-byline" }, byline(item), when),
              request)),
          item.why || item.caution ? h("p", { class: "room-explanation" }, [item.why, item.caution].filter(Boolean).join(" ")) : null,
          rooms ? evidence(item, "visit") : null,
        ];
        replace(body,
          rooms ? h("section", { class: "room-review" }, lead) : lead,
          item.conversation ? context : null,
          item.conversation ? h("button", {
            class: "btn quiet needs-open", type: "button", onclick: () => openConversation(item),
          }, "Open conversation") : null);
        if (item.conversation) {
          loadContext(item);
          renderContext(item);
        }
        body.scrollTop = 0;
        queueMicrotask(() => {
          if (!request.isConnected) return;
          focusNeedsElement(request);
          announcement.textContent = `${place.textContent}, ${byline(item)}`;
        });
      }
      const following = queue?.entries[index + 1]?.item;
      if (following) loadContext(following);
    } else if (queue) {
      announcement.textContent = "";
      if (displayedKey !== null || !body.querySelector("[data-needs-end]")) {
        const title = h("h2", { tabindex: -1 }, roomsEnabled("decisions")
          ? queue.finished ? "Review finished" : "No items waiting for review"
          : queue.finished ? "That was all." : "Nothing needs you.");
        replace(body, h("div", { class: "needs-end", dataset: { needsEnd: "1" } }, title,
          queue.finished ? h("p", null, roomsEnabled("decisions") ? reviewSummary(queue) : needsSummary(queue)) : null,
          h("button", { class: "btn", type: "button", onclick: () => go({ view: "today" }) }, "Back to Home")));
        const finishedNow = displayedKey !== null && queue.finished;
        if (finishedNow) focusNeedsElement(title);
      }
    } else {
      replace(body, todayError
        ? h("div", { class: "needs-end" },
            h("p", null, "Could not load what needs you."),
            h("button", { class: "btn", type: "button", onclick: () => void loadToday().catch(() => {}) }, "Try again"))
        : skeletonLines(["90%", "76%", "60%"], { label: "Loading what needs you" }));
    }
    displayedKey = key;
    renderActions(entry);
  }

  function refreshQueue(): void {
    const { today, route } = store.get();
    if (!today) return;
    const rooms = roomsEnabled("decisions");
    const onlyUpdates = route.view === "needs" && route.updates;
    heading.textContent = rooms ? onlyUpdates ? "Updates" : "Review" : "Needs you";
    if (rooms && !onlyUpdates && today.needs_you?.outside_remaining > 0) return;
    const all = homeAsks(today);
    const { action, updates } = classifyWork(all, store.get().user?.role === "owner", store.get().t3Available);
    const items = (rooms ? (onlyUpdates ? updates : action) : all).map((item): QueueItem => {
      const reply = item.needsKind === "reply" ? item.conversation : undefined;
      return reply ? { ...item, reply, key: reply.at ? `${item.key}:${reply.at}` : item.key } : item;
    });
    queue = queue ? syncNeeds(queue, items, pending) : startNeeds(items);
  }

  function sync(): void {
    const { route } = store.get();
    if (route.view !== "needs") {
      wasOpen = false;
      return;
    }
    if (!wasOpen || (roomsEnabled("decisions") && (heading.textContent === "Updates") !== !!route.updates)) {
      wasOpen = true;
      if (!visit || history.state?.peersNeedsVisit !== visit) {
        visit++;
        queue = null;
        contexts = new Map();
        pending = new Set();
        openedChats = new Map();
      }
      displayedKey = undefined;
      renderedAction = "";
      boxes = [];
      focusNextFor = null;
    }
    if (deferNeedsRedraw(sync, "today")) return;
    refreshQueue();
    render();
  }

  onAskFlightExpire((key) => {
    if (!wasOpen || displayedKey !== `ask:${key}`) return;
    renderedAction = "";
    repaint();
  });
  onNeedsChatRead((read) => {
    if (!queue || openedChats.get(read.hash) !== read.threadId) return;
    queue = recordNeedsRead(queue, read);
    repaint();
  });
  store.on(["route", "today", "todayError"], sync);
  sync();
  return screen;
}
