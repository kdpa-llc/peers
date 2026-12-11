/** Ordinary-mode notes margin: "On this page" outline and cited "Sources" (LAYOUT.md C9.2). */
import { activeHeadingIndex, citedSourcesForPage } from "../lib/agents.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { botById, go, store } from "../state.ts";
import type { PageData, SourceRow, TreeNode } from "../types.ts";

export type NoteMarginHandle = {
  refreshSources(): void;
  destroy(): void;
};

type OutlineEntry = {
  el: HTMLHeadingElement;
  level: 2 | 3;
  text: string;
};

function sourceIcon(kind: TreeNode["kind"]): string {
  if (kind === "pdf") return "pdf";
  if (kind === "image" || kind === "svg") return "image";
  if (kind === "app") return "app";
  return "file";
}

function headingLabel(el: HTMLHeadingElement): string {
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

function collectOutline(body: HTMLElement): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  for (const el of body.querySelectorAll<HTMLHeadingElement>("h2, h3")) {
    const text = headingLabel(el);
    if (!text) continue;
    out.push({ el, level: el.tagName === "H3" ? 3 : 2, text });
  }
  return out;
}

/**
 * Mount the notes margin beside `.page-frame` inside `layout` in ordinary mode (C9.2).
 * Draws "On this page" when >= 2 h2/h3 headings exist, and "Sources" when the owned page
 * cites any source. Removes the margin when neither part has content.
 */
export function mountNoteMargin(opts: {
  page: PageData;
  layout: HTMLElement;
  body: HTMLElement;
  scroll: HTMLElement;
}): NoteMarginHandle {
  const { page, layout, body, scroll } = opts;
  const outline = collectOutline(body);
  const hasOutline = outline.length >= 2;
  const aside = h("aside", { class: "page-margin", "aria-label": "On this page and sources" });
  const outlineSection = h("section", { class: "margin-sec margin-sec-outline" });
  const sourcesSection = h("section", { class: "margin-sec margin-sec-sources" });

  let outlineButtons: HTMLButtonElement[] = [];
  let activeIdx = -1;
  let lastRevealedIdx = -1;
  let pinnedIdx: number | null = null;
  let pinUntil = 0;
  let raf = 0;
  let destroyed = false;

  const revealActiveInMargin = (idx: number): void => {
    if (idx < 0 || idx >= outlineButtons.length || !aside.isConnected) return;
    if (aside.scrollHeight <= aside.clientHeight + 1) {
      lastRevealedIdx = idx;
      return;
    }
    const asideRect = aside.getBoundingClientRect();
    if (asideRect.height <= 0) return;
    const btn = outlineButtons[idx]!;
    const btnRect = btn.getBoundingClientRect();
    const pad = 12;
    if (btnRect.top < asideRect.top + pad) {
      aside.scrollTop = Math.max(0, aside.scrollTop + (btnRect.top - asideRect.top - pad));
    } else if (btnRect.bottom > asideRect.bottom - pad) {
      aside.scrollTop += btnRect.bottom - asideRect.bottom + pad;
    }
    lastRevealedIdx = idx;
  };

  const setActive = (idx: number): void => {
    if (idx === activeIdx) {
      if (idx !== lastRevealedIdx) revealActiveInMargin(idx);
      return;
    }
    activeIdx = idx;
    for (let i = 0; i < outlineButtons.length; i++) {
      const btn = outlineButtons[i]!;
      if (i === idx) btn.setAttribute("aria-current", "location");
      else btn.removeAttribute("aria-current");
    }
    revealActiveInMargin(idx);
  };

  const computeFromScroll = (): void => {
    if (destroyed || !hasOutline || !aside.isConnected) return;
    const scrollRect = scroll.getBoundingClientRect();
    if (scrollRect.height <= 0) return;
    const atEnd = scroll.scrollTop > 0 && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
    if (pinnedIdx !== null) {
      const now = Date.now();
      const target = outline[pinnedIdx];
      if (target) {
        const top = target.el.getBoundingClientRect().top - scrollRect.top;
        const inView = top >= 0 && top <= scrollRect.height;
        if (now < pinUntil || (atEnd && inView)) {
          setActive(pinnedIdx);
          return;
        }
      }
      pinnedIdx = null;
    }
    const tops = outline.map((entry) => entry.el.getBoundingClientRect().top - scrollRect.top);
    setActive(activeHeadingIndex(tops, 48, { atEnd, viewportHeight: scrollRect.height }));
  };

  const scheduleUpdate = (): void => {
    if (destroyed || !hasOutline || raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      computeFromScroll();
    });
  };

  const clearPin = (): void => {
    if (pinnedIdx !== null) {
      pinnedIdx = null;
      pinUntil = 0;
      scheduleUpdate();
    }
  };

  if (hasOutline) {
    const items = outline.map((entry, idx) => {
      const btn = h("button", {
        type: "button",
        class: ["margin-link", entry.level === 3 && "is-h3"],
        title: entry.text,
        onclick: () => {
          pinnedIdx = idx;
          pinUntil = Date.now() + 700;
          setActive(idx);
          const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
          entry.el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
        },
      }, entry.text) as HTMLButtonElement;
      return { li: h("li", null, btn), btn };
    });
    outlineButtons = items.map((x) => x.btn);
    replace(
      outlineSection,
      h("h2", { class: "margin-head" }, "On this page"),
      h("nav", { class: "margin-outline", "aria-label": "On this page" },
        h("ul", { class: "margin-list" }, items.map((x) => x.li))),
    );
  }

  let lastSourcesKey = "";

  const renderSources = (cited: SourceRow[]): void => {
    const key = cited.map((s) => `${s.path}\x1f${s.title}\x1f${s.kind ?? ""}`).join("\n");
    if (key === lastSourcesKey) return;
    lastSourcesKey = key;
    if (cited.length === 0) {
      replace(sourcesSection);
      return;
    }
    const rows = cited.map((src) => h("li", null,
      h("button", {
        type: "button",
        class: "margin-source",
        title: src.path,
        onclick: () => go({ view: "page", path: src.path }),
      }, icon(sourceIcon(src.kind), 15), h("span", null, src.title))));
    replace(
      sourcesSection,
      h("h2", { class: "margin-head" }, "Sources"),
      h("ul", { class: "margin-sources" }, rows),
    );
  };

  const sync = (): void => {
    if (destroyed) return;
    const owner = page.owner ? botById(page.owner) : undefined;
    const cited = owner && !page.source
      ? citedSourcesForPage(page.path, owner.id, store.get().sourceList)
      : [];
    renderSources(cited);
    const hasSources = cited.length > 0;
    const show = hasOutline || hasSources;
    scroll.classList.toggle("has-margin", show);
    if (!show) {
      if (aside.isConnected) aside.remove();
      return;
    }
    replace(aside, hasOutline ? outlineSection : null, hasSources ? sourcesSection : null);
    if (!aside.isConnected) layout.append(aside);
    if (hasOutline) scheduleUpdate();
  };

  let ro: ResizeObserver | undefined;
  if (hasOutline) {
    scroll.addEventListener("scroll", scheduleUpdate, { passive: true });
    scroll.addEventListener("wheel", clearPin, { passive: true });
    scroll.addEventListener("touchstart", clearPin, { passive: true });
    window.addEventListener("resize", scheduleUpdate);
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleUpdate);
      ro.observe(scroll);
      ro.observe(body);
    }
  }

  sync();
  if (hasOutline) requestAnimationFrame(() => computeFromScroll());

  return {
    refreshSources: sync,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (hasOutline) {
        scroll.removeEventListener("scroll", scheduleUpdate);
        scroll.removeEventListener("wheel", clearPin);
        scroll.removeEventListener("touchstart", clearPin);
        window.removeEventListener("resize", scheduleUpdate);
        ro?.disconnect();
      }
      scroll.classList.remove("has-margin");
      if (aside.isConnected) aside.remove();
    },
  };
}
