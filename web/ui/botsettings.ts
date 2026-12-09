/**
 * A bot's settings page: instructions, model, access, memory and triggers. Opened from the
 * gear in the bot pane, the tree menu or Today, and shown in the middle pane so the chat
 * keeps the whole right side.
 */
import { agentDestination } from "../lib/agents.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { botById, giveSpace, go, selectBot, showChat } from "../state.ts";
import { clearBotDetail, memoryView, setupView, triggersView } from "./bot.ts";
import { stateText, whereText, withButtonLoading } from "./common.ts";
import { crew } from "./crew.ts";
import { revealInFiles } from "./menus.ts";
import { renderBotUsageCard } from "./runs.ts";

let stopSectionObserver: (() => void) | undefined;

const SECTIONS = [
  { anchor: "setup", id: "bot-setup", label: "Setup" },
  { anchor: "memory", id: "bot-memory", label: "Memory" },
  { anchor: "triggers", id: "bot-triggers", label: "Triggers" },
  { anchor: "use", id: "bot-use", label: "Use" },
] as const;

export function renderBotSettings(id: string): Node {
  stopSectionObserver?.();
  stopSectionObserver = undefined;
  const bot = botById(id);
  if (!bot) return h("div", { class: "today" }, h("h1", null, "Agent not found"), h("p", { class: "sub" }, id));
  clearBotDetail();
  let disposed = false;

  const section = (anchor: string, title: string, intro: string, body: Node): HTMLElement =>
    h("section", { class: "settings-section", id: `bot-${anchor}` },
      h("h2", null, title), h("p", { class: "muted" }, intro), body);

  const scopeDest = agentDestination(bot);
  const scopeContent = [
    icon(bot.kind === "page" ? "file" : "folder", 14),
    h("span", { class: "setup-scope-label" }, "Looks after"),
    h("span", { class: "setup-scope-path", title: whereText(bot) }, whereText(bot)),
  ];
  const setupEl = h("section", { class: "settings-section", id: "bot-setup" },
    h("h2", { class: "sr-only" }, "Setup"),
    h("p", { class: "muted" }, "How this agent works, which model it thinks with, and where it may write."),
    bot.path
      ? h("button", {
          type: "button",
          class: "setup-scope setup-scope-link",
          title: scopeDest ? `Open ${scopeDest}` : `Browse ${bot.path} in Files`,
          onclick: () => {
            if (scopeDest) go({ view: "page", path: scopeDest });
            else revealInFiles(bot.path, bot.kind === "folder");
          },
        }, ...scopeContent, icon("chevronRight", 14, "setup-scope-chevron"))
      : h("div", { class: "setup-scope" }, ...scopeContent),
    setupView(bot));
  const memoryEl = section("memory", "Memory", "What this agent carries from one conversation to the next: a page in its folder that it reads and adds to.", memoryView(bot));
  const triggersEl = section("triggers", "Triggers", "When this agent gets to work without you. A trigger keeps one conversation unless set to start a new one each run. New triggers start switched on; pause any trigger at any time.", triggersView(bot, { showIntro: false }));
  const useEl = section("use", "Use", "Runs, time and tokens recorded for this agent.", renderBotUsageCard(bot, () => disposed));
  const sectionEls = new Map<string, HTMLElement>([
    ["bot-setup", setupEl],
    ["bot-memory", memoryEl],
    ["bot-triggers", triggersEl],
    ["bot-use", useEl],
  ]);

  const tabButtons = new Map<string, HTMLButtonElement>();
  let activeId = "bot-setup";
  let clickLockUntil = 0;

  const setActive = (targetId: string): void => {
    activeId = targetId;
    for (const [secId, btn] of tabButtons) {
      btn.setAttribute("aria-selected", secId === targetId ? "true" : "false");
    }
  };

  const seg = h("div", { class: "seg", role: "tablist", "aria-label": "Sections" },
    SECTIONS.map((sec, idx) => {
      const btn = h("button", {
        type: "button",
        role: "tab",
        dataset: { tap: "extended" },
        "aria-controls": sec.id,
        "aria-selected": idx === 0 ? "true" : "false",
        onclick: () => {
          setActive(sec.id);
          const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          clickLockUntil = Date.now() + (reduced ? 150 : 750);
          sectionEls.get(sec.id)?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
        },
      }, sec.label);
      tabButtons.set(sec.id, btn);
      return btn;
    }));

  const spaceBtn = bot.space
    ? h("button", {
      type: "button",
      class: "btn",
      onclick: () => go({ view: "page", path: bot.space!.entry }),
    }, icon("app", 14), "Open space")
    : bot.kind !== "vault" && !bot.archived
      ? h("button", {
        type: "button",
        class: "btn",
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => giveSpace(bot.id)),
      }, icon("sparkle", 14), "Give this agent a space")
      : null;

  const stateLabel = stateText(bot);
  const convLabel = `${bot.conversations} conversation${bot.conversations === 1 ? "" : "s"}`;

  const root = h("div", { class: "settings bot-settings" },
    h("div", { class: "bot-settings-head" },
      crew(bot, 96, { grounded: true }),
      h("div", { class: "who" },
        h("h1", null, bot.name),
        h("p", { class: "status", title: `${stateLabel} · ${convLabel}` },
          `${stateLabel} · `,
          h("span", { class: "nowrap" }, convLabel))),
      h("div", { class: "bot-settings-actions" },
        spaceBtn,
        h("button", {
          type: "button",
          class: "btn primary",
          onclick: () => {
            selectBot(bot.id);
            showChat();
          },
        }, icon("comment", 14), "Chat"))),
    h("div", { class: "seg-bar" }, seg),
    setupEl,
    memoryEl,
    triggersEl,
    useEl);

  stopSectionObserver = () => { disposed = true; };

  queueMicrotask(() => {
    if (!root.isConnected) return;
    const scroller = root.closest<HTMLElement>(".page-scroll");
    if (!scroller || typeof IntersectionObserver === "undefined") return;
    const entriesMap = new Map<string, IntersectionObserverEntry>();
    const thresholds = Array.from({ length: 11 }, (_, i) => i / 10);
    const pickActive = (): void => {
      if (Date.now() < clickLockUntil) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const atBottom = scroller.scrollHeight > scroller.clientHeight + 4
        && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
      if (atBottom && entriesMap.get("bot-use")?.isIntersecting) {
        if (activeId !== "bot-use") setActive("bot-use");
        return;
      }
      const line = scrollerRect.top + 80;
      let chosen: string | undefined;
      for (const sec of SECTIONS) {
        const el = sectionEls.get(sec.id)!;
        const rect = el.getBoundingClientRect();
        if (rect.top <= line && rect.bottom > scrollerRect.top + 48) {
          chosen = sec.id;
        }
      }
      if (!chosen) {
        for (const sec of SECTIONS) {
          if (entriesMap.get(sec.id)?.isIntersecting) {
            chosen = sec.id;
            break;
          }
        }
      }
      if (chosen && chosen !== activeId) setActive(chosen);
    };

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) entriesMap.set(entry.target.id, entry);
      pickActive();
    }, { root: scroller, rootMargin: "-64px 0px 0px 0px", threshold: thresholds });

    for (const el of sectionEls.values()) observer.observe(el);
    const clearLock = (): void => { clickLockUntil = 0; };
    scroller.addEventListener("wheel", clearLock, { passive: true });
    scroller.addEventListener("touchstart", clearLock, { passive: true });
    scroller.addEventListener("pointerdown", clearLock, { passive: true });
    stopSectionObserver = () => {
      disposed = true;
      observer.disconnect();
      scroller.removeEventListener("wheel", clearLock);
      scroller.removeEventListener("touchstart", clearLock);
      scroller.removeEventListener("pointerdown", clearLock);
    };
  });

  return root;
}
