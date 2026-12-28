/** Ordinary-mode floating companion dock at the bottom centre of the canvas (LAYOUT.md C2.2). */
import { railRouteFocusSelector } from "../lib/agents.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { dockContent } from "../lib/team.ts";
import {
  currentPlaceBot, isCompanionOpen, isOrdinaryMode, openCompanion, selectBot, store, type State,
} from "../state.ts";
import { crew } from "./crew.ts";

export function focusCompanionDock(): void {
  const tryFocus = (): boolean => {
    const s = store.get();
    if (!isOrdinaryMode(s) || isCompanionOpen(s)) return true;
    const target = currentPlaceBot(s)
      ? document.querySelector<HTMLButtonElement>(".companion-dock")
      : document.querySelector<HTMLButtonElement>(railRouteFocusSelector(s.route));
    if (!target) return false;
    const cs = getComputedStyle(target);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  };
  queueMicrotask(() => {
    if (!tryFocus()) requestAnimationFrame(() => { tryFocus(); });
  });
}

export function unreadReplyText(s: State, botId: string): string | undefined {
  const conv = s.conversation;
  if (!conv || conv.thread.bot_id !== botId || !conv.thread.unread) return undefined;
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    const msg = conv.messages[i]!;
    if (msg.role === "bot" && msg.text.trim()) return msg.text;
  }
  return undefined;
}

export function mountCompanionDock(): HTMLElement {
  const btn = h("button", {
    class: "companion-dock",
    type: "button",
    onclick: () => {
      const s = store.get();
      const bot = currentPlaceBot(s);
      if (bot) selectBot(bot.id, { pin: false });
      openCompanion();
      const focusComposer = (): boolean => {
        const botPane = document.querySelector(".bot-pane");
        if (botPane?.contains(document.activeElement)) return true;
        const area = document.querySelector<HTMLTextAreaElement>(".bot-pane .composer textarea");
        if (area && area.offsetParent !== null) {
          area.focus();
          return document.activeElement === area;
        }
        return false;
      };
      queueMicrotask(() => {
        if (!focusComposer()) requestAnimationFrame(() => { focusComposer(); });
      });
    },
  }) as HTMLButtonElement;

  let lastDockSig = "";
  const render = (): void => {
    const s = store.get();
    const bot = currentPlaceBot(s);
    if (!bot) {
      if (lastDockSig !== "") {
        lastDockSig = "";
        replace(btn);
      }
      return;
    }
    if (!isOrdinaryMode(s) || isCompanionOpen(s)) return;
    const content = dockContent(bot, s.today, unreadReplyText(s, bot.id), s.page?.path);
    const aria = content.text.toLowerCase().includes(bot.name.toLowerCase())
      ? `${content.text}. Open chat`
      : `${bot.name}: ${content.text}. Open chat`;
    const sig = `${bot.id}\0${bot.name}\0${bot.color ?? ""}\0${bot.kind}\0${bot.path}\0${bot.state}\0${bot.unread}\0${bot.needs_review ? 1 : 0}\0${bot.last_error ? 1 : 0}\0${bot.paused ? 1 : 0}\0${content.dot}\0${content.text}\0${aria}`;
    if (sig === lastDockSig) return;
    lastDockSig = sig;
    btn.classList.toggle("has-status", content.dot !== "");
    btn.setAttribute("aria-label", aria);
    replace(
      btn,
      crew(bot, 28),
      content.dot ? h("span", { class: ["dock-dot", content.dot], "aria-hidden": "true" }) : null,
      h("span", { class: "dock-text" }, content.text),
      h("span", { class: "dock-send", "aria-hidden": "true" }, icon("send", 15)),
    );
  };

  store.on([
    "route", "page", "pageError", "bots", "botId", "owners", "pinned", "conversation", "threads",
    "today", "botCollapsed", "companionPinned", "homeChat", "layout", "duo", "layoutTick",
  ], render);
  render();
  return btn;
}
