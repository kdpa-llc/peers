/**
 * Searchable section navigator for long Markdown and Org notes under `roomsEnabled("reading")`.
 * Reads only currently visible document headings from the rendered page body, keeps block
 * layout and anchors untouched, respects annotations and edit mode, and stays inside Duo bounds.
 */
import { isCommenting } from "../lib/comments.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import {
  activeOutlineIndex,
  buildOutline,
  filterOutline,
  MAX_OUTLINE_DEPTH,
  nextHighlightIndex,
  outlineContextLabel,
  shouldShowMidNoteBar,
  shouldShowOutline,
  type OutlineItem,
  type RawHeading,
} from "../lib/rooms-outline.ts";
import { store } from "../state.ts";
import { openModal } from "./common.ts";
import { markingBusy } from "./notes.ts";

export type RoomsOutlineHandle = {
  readonly trigger: HTMLButtonElement;
  open(opener?: HTMLElement): void;
  sync(): void;
  destroy(): void;
};

type VisibleHeading = {
  el: HTMLHeadingElement;
  raw: RawHeading;
};

function cleanHeadingLabel(el: HTMLHeadingElement): string {
  let text = "";
  for (const child of el.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const elem = child as Element;
      if (elem.classList.contains("todo-kw") || elem.classList.contains("todo-pri") || elem.classList.contains("heading-tags")) {
        continue;
      }
    }
    text += child.textContent ?? "";
  }
  const clean = text.replace(/\s+/g, " ").trim();
  return clean || (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isHeadingVisible(el: HTMLHeadingElement, bodyConnected: boolean): boolean {
  if (el.hidden) return false;
  if (el.closest("[hidden], .hidden, .md-openui")) return false;
  const closedDetails = el.closest("details:not([open])");
  if (closedDetails && !el.closest("summary")) return false;
  if (bodyConnected && typeof getComputedStyle === "function") {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
  }
  return true;
}

/** Collect currently visible Markdown/Org headings from `.page-body` in DOM order. */
export function collectVisibleHeadings(body: HTMLElement): VisibleHeading[] {
  const connected = body.isConnected;
  const out: VisibleHeading[] = [];
  for (const el of body.querySelectorAll<HTMLHeadingElement>(
    "h1.md-block, h2.md-block, h3.md-block, h4.md-block, h5.md-block, h6.md-block",
  )) {
    if (!isHeadingVisible(el, connected)) continue;
    const text = cleanHeadingLabel(el);
    if (!text) continue;
    const level = Number(el.tagName.slice(1)) || 2;
    const todo = el.querySelector<HTMLElement>(":scope > .todo-kw")?.textContent?.trim() || undefined;
    const tags = [...el.querySelectorAll<HTMLElement>(":scope > .heading-tags > .tag")]
      .map((t) => (t.textContent ?? "").trim())
      .filter(Boolean);
    const startLine = Number((el.dataset.line ?? "").split("-")[0]);
    out.push({
      el,
      raw: {
        level,
        text,
        ...(Number.isFinite(startLine) && startLine > 0 ? { line: startLine } : {}),
        ...(todo ? { todo } : {}),
        ...(tags.length ? { tags } : {}),
      },
    });
  }
  return out;
}

/**
 * Mount the section navigator for a rendered note when `roomsEnabled("reading")` is active
 * and the note is substantive enough to benefit from an outline.
 */
export function mountRoomsOutline(opts: {
  body: HTMLElement;
  scroll: HTMLElement;
  lineCount: number;
  onJumpFlash?: (target: HTMLElement) => void;
}): RoomsOutlineHandle | null {
  if (!roomsEnabled("reading")) return null;
  const { body, scroll, lineCount, onJumpFlash } = opts;
  const visible = collectVisibleHeadings(body);
  const items = buildOutline(visible.map((v) => v.raw));
  if (!shouldShowOutline(items.length, lineCount)) return null;

  let destroyed = false;
  let activeIdx = 0;
  let pinnedIdx: number | null = null;
  let pinUntil = 0;
  let pinTimer: number | undefined;
  let barShown = false;
  const presses = new Set<number>();
  let raf = 0;
  let closeDialog: (() => void) | null = null;
  let activeOpener: HTMLElement | null = null;

  const trigger = h("button", {
    type: "button",
    class: "src-btn rooms-outline-btn",
    dataset: { tap: "extended" },
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    "aria-label": `On this page, ${items.length} sections`,
    onclick: () => open(trigger),
  },
    icon("menu", 14),
    h("span", null, "Sections"),
    h("span", { class: "rooms-outline-count", "aria-hidden": "true" }, String(items.length)),
  ) as HTMLButtonElement;

  const barCurrent = h("span", { class: "rooms-outline-bar-current" }, items[0]!.text);
  const barBtn = h("button", {
    type: "button",
    class: "rooms-outline-bar-btn",
    "aria-haspopup": "dialog",
    "aria-expanded": "false",
    "aria-label": `Current section: ${items[0]!.text}. Open sections (${items.length})`,
    onclick: () => open(barBtn),
  },
    icon("menu", 15),
    barCurrent,
    h("span", { class: "rooms-outline-bar-pill", "aria-hidden": "true" },
      h("span", null, "Sections"),
      icon("chevronDown", 14)),
  ) as HTMLButtonElement;

  const bar = h("div", {
    class: "rooms-outline-bar",
    role: "region",
    "aria-label": "Current section",
    hidden: true,
  }, barBtn);

  scroll.before(bar);

  const isBlocked = (): boolean => {
    const s = store.get();
    return s.editingPage || s.showSource || isCommenting(s) || markingBusy();
  };

  const setActive = (idx: number): void => {
    if (idx < 0 || idx >= items.length) return;
    activeIdx = idx;
    const item = items[idx]!;
    if (barCurrent.textContent !== item.text) {
      barCurrent.textContent = item.text;
    }
    barBtn.setAttribute("aria-label", `Current section: ${item.text}. Open sections (${items.length})`);
  };

  const computeActiveIndex = (): number => {
    const scrollRect = scroll.getBoundingClientRect();
    if (scrollRect.height <= 0) return activeIdx;
    const atEnd = scroll.scrollTop > 0 && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
    if (pinnedIdx !== null) {
      const target = visible[items[pinnedIdx]?.index ?? -1]?.el;
      if (target && target.isConnected) {
        const top = target.getBoundingClientRect().top - scrollRect.top;
        const inView = top >= -4 && top <= scrollRect.height;
        if (Date.now() < pinUntil || (atEnd && inView)) return pinnedIdx;
      }
      pinnedIdx = null;
    }
    const tops = items.map((item) => {
      const el = visible[item.index]?.el;
      return el ? el.getBoundingClientRect().top - scrollRect.top : Number.POSITIVE_INFINITY;
    });
    const idx = activeOutlineIndex(tops, 56, { atEnd, viewportHeight: scrollRect.height });
    return idx >= 0 ? idx : 0;
  };

  const setBarVisible = (show: boolean): void => {
    if (barShown === show) return;
    barShown = show;
    bar.hidden = !show;
  };

  const syncFromScroll = (): void => {
    // WebKit can deliver a scroll frame between pointerdown on a note
    // link and pointerup. Inserting the bar then would move the link.
    if (destroyed || !body.isConnected || presses.size) return;
    setActive(computeActiveIndex());
    // Keep the destination layout throughout a smooth jump. During the
    // first few frames the old trigger can still be on screen.
    if (!isBlocked() && pinnedIdx !== null && Date.now() < pinUntil) return;
    const scrollRect = scroll.getBoundingClientRect();
    const triggerBottom = trigger.isConnected
      ? trigger.getBoundingClientRect().bottom
      : scrollRect.top - 100;
    const show = shouldShowMidNoteBar({
      currentlyShown: barShown,
      scrollTop: scroll.scrollTop,
      topTriggerBottom: triggerBottom,
      scrollTopEdge: scrollRect.top,
      blocked: isBlocked(),
    });
    setBarVisible(show);
  };

  const scheduleSync = (): void => {
    if (destroyed || raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      syncFromScroll();
    });
  };

  const clearPin = (): void => {
    if (pinnedIdx !== null) {
      pinnedIdx = null;
      pinUntil = 0;
      clearTimeout(pinTimer);
      scheduleSync();
    }
  };

  const jumpTo = (item: OutlineItem): void => {
    const target = visible[item.index]?.el;
    if (!target || !target.isConnected) return;
    const scrollRectBefore = scroll.getBoundingClientRect();
    const targetDocTop = scroll.scrollTop + (target.getBoundingClientRect().top - scrollRectBefore.top);
    const desiredTop = Math.max(0, targetDocTop - 24);
    const willShowBar = desiredTop > 100 && !isBlocked();
    setBarVisible(willShowBar);

    const scrollRect = scroll.getBoundingClientRect();
    const nextTop = Math.max(0, scroll.scrollTop + (target.getBoundingClientRect().top - scrollRect.top) - 24);
    if (nextTop > 0) scroll.firstElementChild?.classList.remove("enter");
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    scroll.scrollTo({ top: nextTop, behavior: reduced ? "auto" : "smooth" });

    const itemIdx = items.indexOf(item);
    if (itemIdx >= 0) {
      pinnedIdx = itemIdx;
      pinUntil = Date.now() + 1200;
      clearTimeout(pinTimer);
      pinTimer = window.setTimeout(scheduleSync, 1200);
      setActive(itemIdx);
    }
    onJumpFlash?.(target);

    const hadTabIndex = target.hasAttribute("tabindex");
    if (!hadTabIndex) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    if (!hadTabIndex) {
      target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
    }
  };

  const open = (opener?: HTMLElement): void => {
    if (destroyed || isBlocked()) return;
    if (closeDialog) {
      closeDialog();
      return;
    }
    const openerBtn = opener && opener.isConnected ? opener : trigger;
    activeOpener = openerBtn;
    if (openerBtn.isConnected && document.activeElement !== openerBtn) {
      openerBtn.focus({ preventScroll: true });
    }
    openerBtn.setAttribute("aria-expanded", "true");

    const currentIdx = computeActiveIndex();
    setActive(currentIdx);
    let didJump = false;
    const input = h("input", {
      type: "search",
      class: "rooms-outline-input",
      placeholder: "Filter sections…",
      "aria-label": "Filter sections",
      autocomplete: "off",
      spellcheck: "false",
    }) as HTMLInputElement;

    const closeModal = openModal((close) => {
      let query = "";
      let shown: OutlineItem[] = items.slice();
      let highlightIdx = currentIdx >= 0 && currentIdx < shown.length ? currentIdx : 0;
      let rowButtons: HTMLButtonElement[] = [];

      const countEl = h("span", { class: "rooms-outline-meta" }, `${items.length} sections`);
      const liveStatus = h("span", { class: "sr-only", role: "status", "aria-live": "polite" });
      const listEl = h("ul", { class: "rooms-outline-list" });
      const navEl = h("nav", { class: "rooms-outline-nav", "aria-label": "Sections on this page" }, listEl);

      const clearBtn = h("button", {
        type: "button",
        class: "rooms-outline-clear",
        "aria-label": "Clear filter",
        hidden: true,
        onclick: () => {
          input.value = "";
          query = "";
          clearBtn.hidden = true;
          renderList(true);
          input.focus();
        },
      }, icon("x", 16)) as HTMLButtonElement;

      const closeBtn = h("button", {
        type: "button",
        class: "rooms-outline-close",
        "aria-label": "Close sections",
        onclick: () => close(),
      }, icon("x", 18)) as HTMLButtonElement;

      const selectItem = (item: OutlineItem): void => {
        didJump = true;
        close();
        jumpTo(item);
      };

      const applyHighlight = (idx: number, reveal = true): void => {
        highlightIdx = idx;
        for (let i = 0; i < rowButtons.length; i++) {
          rowButtons[i]!.classList.toggle("is-highlighted", i === idx);
        }
        if (reveal && idx >= 0 && idx < rowButtons.length) {
          rowButtons[idx]!.scrollIntoView({ block: "nearest" });
        }
      };

      const renderList = (announce: boolean): void => {
        const filtering = query.trim().length > 0;
        shown = filterOutline(items, query);
        countEl.textContent = filtering
          ? `${shown.length} of ${items.length}`
          : `${items.length} sections`;
        if (announce) {
          liveStatus.textContent = filtering
            ? (shown.length === 0
                ? "No matching sections"
                : `${shown.length} matching ${shown.length === 1 ? "section" : "sections"}`)
            : "";
        }

        if (shown.length === 0) {
          rowButtons = [];
          highlightIdx = -1;
          replace(
            navEl,
            h("div", { class: "rooms-outline-empty" },
              h("p", null, "No matching sections"),
              h("button", {
                type: "button",
                class: "btn quiet rooms-outline-reset",
                onclick: () => {
                  input.value = "";
                  query = "";
                  clearBtn.hidden = true;
                  renderList(true);
                  input.focus();
                },
              }, "Show all sections")),
          );
          return;
        }

        const currentItem = items[currentIdx];
        const activeInShown = currentItem ? shown.indexOf(currentItem) : -1;
        highlightIdx = filtering ? 0 : (activeInShown >= 0 ? activeInShown : 0);

        const frag = document.createDocumentFragment();
        rowButtons = [];
        for (let i = 0; i < shown.length; i++) {
          const item = shown[i]!;
          const isCurrent = currentItem === item;
          const depth = filtering ? 0 : Math.min(item.depth, MAX_OUTLINE_DEPTH);
          const ctx = outlineContextLabel(item, { filtering });
          const ariaParts = [item.text];
          if (ctx) ariaParts.push(ctx);
          if (isCurrent) ariaParts.push("current section");

          const btn = h("button", {
            type: "button",
            class: ["rooms-outline-item", i === highlightIdx && "is-highlighted"],
            style: { "--depth": depth },
            dataset: { depth: String(depth), outlineIndex: String(item.index) },
            ...(isCurrent ? { "aria-current": "location" } : {}),
            ...(ctx || isCurrent ? { "aria-label": ariaParts.join(", ") } : {}),
            onclick: () => selectItem(item),
            onfocus: () => applyHighlight(i, false),
          },
            h("span", { class: "rooms-outline-row" },
              item.todo ? h("span", { class: "rooms-outline-todo" }, item.todo) : null,
              h("span", { class: "rooms-outline-text" }, item.text),
              isCurrent ? h("span", { class: "rooms-outline-here", "aria-hidden": "true" }, "Here") : null),
            ctx ? h("span", { class: "rooms-outline-ctx" }, ctx) : null,
          ) as HTMLButtonElement;

          rowButtons.push(btn);
          frag.append(h("li", null, btn));
        }

        replace(listEl, frag);
        if (listEl.parentElement !== navEl) replace(navEl, listEl);
      };

      input.addEventListener("input", () => {
        query = input.value;
        clearBtn.hidden = query.length === 0;
        renderList(true);
      });

      input.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          if (!rowButtons.length) return;
          e.preventDefault();
          applyHighlight(nextHighlightIndex(highlightIdx, rowButtons.length, e.key));
        } else if (e.key === "Enter") {
          const picked = shown[highlightIdx >= 0 ? highlightIdx : 0];
          if (!picked) return;
          e.preventDefault();
          selectItem(picked);
        }
      });

      navEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (!rowButtons.length) return;
        const idx = rowButtons.indexOf(document.activeElement as HTMLButtonElement);
        if (idx < 0) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
          e.preventDefault();
          const next = nextHighlightIndex(idx, rowButtons.length, e.key);
          rowButtons[next]?.focus();
          rowButtons[next]?.scrollIntoView({ block: "nearest" });
        } else if (e.key === "/") {
          e.preventDefault();
          input.focus();
          input.select();
        }
      });

      renderList(false);
      requestAnimationFrame(() => {
        const activeBtn = rowButtons[highlightIdx];
        activeBtn?.scrollIntoView({ block: "center" });
      });

      return h("div", { class: "rooms-outline" },
        h("div", { class: "rooms-outline-head" },
          h("div", { class: "rooms-outline-title-group" },
            h("h2", null, "On this page"),
            countEl),
          closeBtn),
        h("div", { class: "rooms-outline-search" },
          icon("search", 16),
          input,
          clearBtn),
        liveStatus,
        navEl);
    }, {
      label: "On this page",
      onClose: () => {
        closeDialog = null;
        trigger.setAttribute("aria-expanded", "false");
        barBtn.setAttribute("aria-expanded", "false");
        const restore = activeOpener;
        activeOpener = null;
        if (!didJump && restore?.isConnected && document.activeElement !== restore) {
          restore.focus({ preventScroll: true });
        }
      },
    });

    closeDialog = closeModal;
    input.focus();
  };

  const startPress = (e: PointerEvent): void => { presses.add(e.pointerId); };
  const endPress = (e: PointerEvent): void => {
    if (presses.delete(e.pointerId) && !presses.size) scheduleSync();
  };
  const releaseAll = (): void => {
    if (!presses.size) return;
    presses.clear();
    scheduleSync();
  };
  const controller = new AbortController();
  const listen = { signal: controller.signal, passive: true, capture: true };
  scroll.addEventListener("pointerdown", startPress, listen);
  bar.addEventListener("pointerdown", startPress, listen);
  window.addEventListener("pointerup", endPress, listen);
  window.addEventListener("pointercancel", endPress, listen);
  window.addEventListener("blur", releaseAll, { signal: controller.signal });
  // A mouse released outside the window may re-enter without a pointerup.
  window.addEventListener("pointermove", e => {
    if (presses.size && !e.buttons && e.pointerType === "mouse") endPress(e);
  }, listen);

  let ro: ResizeObserver | undefined;
  scroll.addEventListener("scroll", scheduleSync, { passive: true });
  scroll.addEventListener("wheel", clearPin, { passive: true });
  scroll.addEventListener("touchstart", clearPin, { passive: true });
  window.addEventListener("resize", scheduleSync);
  if (typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(scheduleSync);
    ro.observe(scroll);
    ro.observe(body);
  }

  const unsubStore = store.on(["tool", "editingPage", "showSource", "route"], () => {
    if (destroyed) return;
    if (isBlocked()) {
      closeDialog?.();
      setBarVisible(false);
      return;
    }
    scheduleSync();
  });

  const sync = (): void => {
    if (destroyed) return;
    requestAnimationFrame(() => syncFromScroll());
  };

  return {
    trigger,
    open,
    sync,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      closeDialog?.();
      closeDialog = null;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      clearTimeout(pinTimer);
      controller.abort();
      unsubStore();
      scroll.removeEventListener("scroll", scheduleSync);
      scroll.removeEventListener("wheel", clearPin);
      scroll.removeEventListener("touchstart", clearPin);
      window.removeEventListener("resize", scheduleSync);
      ro?.disconnect();
      bar.remove();
    },
  };
}
