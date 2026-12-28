/**
 * A bot's settings page: instructions, model, access, memory and triggers. Opened from the
 * gear in the bot pane, the tree menu or Today, and shown in the middle pane so the chat
 * keeps the whole right side.
 */
import { agentDestination } from "../lib/agents.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { assignedPlaceLabel, canEditSharedBotSettings, teamAgentSummary, teamAgentThreads } from "../lib/team.ts";
import { botById, giveSpace, go, selectBot, showChat, store } from "../state.ts";
import { agentSettings } from "./agent-review.ts";
import { memoryView, rememberSheetOpener, setupView } from "./bot.ts";
import { triggersView } from "./triggers.ts";
import { stateText, withButtonLoading } from "./common.ts";
import { crew } from "./crew.ts";
import { revealInFiles } from "./menus.ts";
import { renderTeamThreadLinks } from "./team.ts";
import { renderBotUsageCard } from "./runs.ts";

let stopSectionObserver: (() => void) | undefined;

const SECTIONS = [
  { anchor: "setup", id: "bot-setup", label: "Setup" },
  { anchor: "memory", id: "bot-memory", label: "Memory" },
  { anchor: "triggers", id: "bot-triggers", label: "Triggers" },
  { anchor: "use", id: "bot-use", label: "Use" },
] as const;

export function disposeBotSettings(): void {
  stopSectionObserver?.();
  stopSectionObserver = undefined;
}

export function renderBotSettings(id: string, requested?: string): Node {
  disposeBotSettings();
  const bot = botById(id);
  if (!bot) return h("div", { class: "today" }, h("h1", null, "Agent not found"), h("p", { class: "sub" }, id));
  const settings = agentSettings(id);
  let disposed = false;
  const events = new AbortController();

  const section = (anchor: string, title: string, intro: string, body: Node): HTMLElement =>
    h("section", { class: "settings-section", id: `bot-${anchor}` },
      h("h2", null, title), h("p", { class: "muted" }, intro), body);

  const s = store.get();
  const isOwner = canEditSharedBotSettings(s.user);
  const summary = teamAgentSummary(bot, s.today);
  const activeLinks = renderTeamThreadLinks(bot, teamAgentThreads(bot, s.today));

  const scopeDest = agentDestination(bot);
  const scopeLabelText = bot.kind === "page" ? "Assigned page" : bot.kind === "folder" ? "Assigned folder" : "Assigned place";
  const scopeValueText = assignedPlaceLabel(bot);
  const scopeContent = [
    icon(bot.kind === "page" ? "file" : "folder", 14),
    h("span", { class: "setup-scope-label" }, scopeLabelText),
    h("span", { class: "setup-scope-path", title: scopeValueText }, scopeValueText),
  ];
  const setupEl = h("section", { class: "settings-section", id: "bot-setup" },
    h("h2", { class: "sr-only" }, "Setup"),
    h("p", { class: "muted" }, "Defaults for new conversations, instructions, and where this agent is assigned."),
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
    h("div", { class: "rooms-scope-explain" },
          h("div", { class: "rooms-scope-explain-title" }, "How this works"),
          h("p", { class: "rooms-scope-explain-body" },
            "This agent can read the vault. Peers flags edits outside its assignment for review.")),
    !isOwner
      ? h("p", { class: "rooms-member-note", role: "note" },
          "Only an owner can edit agent settings, memory and triggers here. You can choose a model for your conversation.")
      : null,
    setupView(bot, settings));
  const memoryEl = section("memory", "Memory", "What this agent carries from one conversation to the next: a page in its folder that it reads and adds to.", memoryView(bot));
  const triggersEl = section("triggers", "Triggers", isOwner
    ? "Choose when this agent runs. Open a trigger to read its instructions."
    : "Open a trigger to read its instructions. Only an owner can change triggers.", triggersView(settings, events.signal));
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
      btn.tabIndex = secId === targetId ? 0 : -1;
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
        tabindex: idx === 0 ? 0 : -1,
        onkeydown: (e: KeyboardEvent) => {
          const next = e.key === "ArrowRight" ? (idx + 1) % SECTIONS.length
            : e.key === "ArrowLeft" ? (idx + SECTIONS.length - 1) % SECTIONS.length
            : e.key === "Home" ? 0 : e.key === "End" ? SECTIONS.length - 1 : -1;
          if (next < 0) return;
          e.preventDefault();
          const tab = tabButtons.get(SECTIONS[next]!.id)!;
          tab.focus({ preventScroll: true });
          tab.click();
        },
        onclick: () => {
          setActive(sec.id);
          const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          const scroller = root.closest<HTMLElement>(".page-scroll");
          if (!scroller) return;
          clickLockUntil = Date.now() + (reduced ? 150 : 750);
          const target = sectionEls.get(sec.id)!.getBoundingClientRect().top;
          const top = scroller.scrollTop + target - scroller.getBoundingClientRect().top - sectionInset();
          scroller.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
        },
      }, sec.label);
      tabButtons.set(sec.id, btn);
      return btn;
    }));

  // Use the same measured inset for navigation and highlighting. Combining
  // scroll-padding and scroll-margin put a sliver of the previous section
  // below the tabs, especially when a disclosure changed the section height.
  const bar = h("div", { class: "seg-bar" }, seg);
  const sectionInset = () => bar.getBoundingClientRect().height + 8;

  const spaceBtn = bot.space
    ? h("button", {
      type: "button",
      class: "btn",
      onclick: () => go({ view: "page", path: bot.space!.entry }),
    }, icon("app", 14), "Open space")
    : bot.kind !== "vault" && !bot.archived && (isOwner)
      ? h("button", {
        type: "button",
        class: "btn",
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => giveSpace(bot.id)),
      }, icon("sparkle", 14), "Give this agent a space")
      : null;

  const stateLabel = summary
    ? (summary.detail && !activeLinks ? `${summary.stateWord} · ${summary.detail}` : summary.stateWord)
    : stateText(bot);
  const convLabel = `${bot.conversations} conversation${bot.conversations === 1 ? "" : "s"}`;

  const chatBtn = h("button", {
    type: "button",
    class: "btn primary",
    onclick: () => {
      selectBot(bot.id);
      rememberSheetOpener(() => chatBtn);
      showChat();
    },
  }, icon("comment", 14), "Chat") as HTMLButtonElement;

  const root = h("div", { class: "settings bot-settings" },
    h("div", { class: "bot-settings-head" },
      crew(bot, 74, { grounded: true }),
      h("div", { class: "who" },
        h("h1", { tabindex: "-1" }, bot.name),
        h("p", { class: "status", title: `${stateLabel} · ${convLabel}` },
          `${stateLabel} · `,
          h("span", { class: "nowrap" }, convLabel))),
      h("div", { class: "bot-settings-actions" },
        spaceBtn,
        chatBtn)),
    activeLinks ? h("div", { class: "rooms-bot-active-links" }, activeLinks) : null,
    bar,
    setupEl,
    memoryEl,
    triggersEl,
    useEl);

  stopSectionObserver = () => { disposed = true; events.abort(); };

  queueMicrotask(() => {
    if (!root.isConnected) return;
    const scroller = root.closest<HTMLElement>(".page-scroll");
    if (!scroller || disposed) return;
    let frame = 0;
    let opening = !!requested;
    let anchor: HTMLElement | undefined;
    // A link from Home names one trigger. Hold its position while asynchronous
    // Setup and Memory content above it loads, until the first interaction.
    const revealTrigger = (): void => {
      if (!opening || !requested || disposed || !root.isConnected) return;
      if (!anchor) {
        const list = triggersEl.querySelector(".trigger-list");
        if (!list) return;
        const row = [...list.querySelectorAll<HTMLElement>("[data-trigger-id]")].find(el => el.dataset.triggerId === requested);
        const details = row?.querySelector("details");
        if (details) {
          details.open = true;
          anchor = details.querySelector("summary")!;
        } else {
          anchor = triggersEl.querySelector<HTMLElement>(".trigger-notice")!;
          anchor.textContent = "This trigger is no longer on this agent.";
        }
        setActive("bot-triggers");
        anchor.focus({ preventScroll: true });
      }
      if (!anchor.isConnected || document.activeElement !== anchor) {
        opening = false;
        return;
      }
      const top = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - sectionInset();
      if (Math.abs(top) > 1) scroller.scrollTop += top;
    };
    const pickActive = (): void => {
      frame = 0;
      if (disposed || !root.isConnected || opening || Date.now() < clickLockUntil) return;
      const atBottom = scroller.scrollHeight > scroller.clientHeight + 4
        && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
      const line = scroller.getBoundingClientRect().top + sectionInset() + 2;
      const chosen = atBottom ? "bot-use"
        : SECTIONS.findLast(sec => sectionEls.get(sec.id)!.getBoundingClientRect().top <= line)?.id ?? "bot-setup";
      if (chosen !== activeId) setActive(chosen);
    };
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(pickActive); };
    const observer = new ResizeObserver(() => { revealTrigger(); schedule(); });
    for (const el of [scroller, bar, ...sectionEls.values()]) observer.observe(el);
    if (requested) void settings.snapshot.then(revealTrigger, () => { opening = false; });
    const clearLock = (): void => { clickLockUntil = 0; opening = false; };
    const options = { passive: true, signal: events.signal };
    scroller.addEventListener("scroll", schedule, options);
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) scroller.addEventListener(type, clearLock, options);
    stopSectionObserver = () => {
      disposed = true;
      events.abort();
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  });

  return root;
}
