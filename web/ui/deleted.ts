/**
 * Recently deleted pages: the deleted-page address view and the Files view's
 * "Recently deleted" list and per-row actions (ADR 0024).
 */
import { stripPageExt } from "../lib/agents.ts";
import { api } from "../lib/api.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { agoLong } from "../lib/time.ts";
import { isMobile, loadTree, store, toast } from "../state.ts";
import type { DeletedPageInfo, DeletedPageSummary } from "../types.ts";
import { clampOverlayToDuo, confirmDialog, withButtonLoading } from "./common.ts";
import { bringBackPage, openPageHistory } from "./menus.ts";

/** Relative time phrasing for deleted pages (kept up to 30 days). */
export function deletedTimePhrase(isoTime: string | undefined, now = Date.now()): string {
  return agoLong(isoTime, now, "recently");
}

/** Display count for Recently deleted (reads "200+" above 200). */
export function formatDeletedCount(count: number): string {
  return count > 200 ? "200+" : String(count);
}

/** Display title for a page path without its note extension. */
export function pageDisplayName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return stripPageExt(file) || file;
}

/** Parent folder path, or empty string for a root-level page. */
export function pageFolder(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : "";
}

/** Sentence shown at a deleted page's address. */
export function deletedSentence(
  info: Pick<DeletedPageInfo, "deleted_at" | "deleted_by_name">,
  now = Date.now(),
): string {
  const time = deletedTimePhrase(info.deleted_at, now);
  const rawWho = (info.deleted_by_name ?? "").trim();
  const who = !rawWho || rawWho === "external" ? "" : rawWho === "you" ? "you" : rawWho;
  return who ? `This page was deleted ${time} by ${who}.` : `This page was deleted ${time}.`;
}

/** Secondary metadata line for a row in the "Recently deleted" list. */
export function deletedMetaLine(
  page: Pick<DeletedPageSummary, "deleted_at" | "deleted_by_name">,
  now = Date.now(),
): string {
  const time = deletedTimePhrase(page.deleted_at, now);
  const rawWho = (page.deleted_by_name ?? "").trim();
  const who = !rawWho || rawWho === "external" ? "" : rawWho === "you" ? "You" : rawWho;
  return who ? `Deleted by ${who} · ${time}` : `Deleted ${time}`;
}

/** Page pane view when visiting the address of a deleted page with kept history. */
export function renderDeletedPage(info: DeletedPageInfo): Node {
  const title = pageDisplayName(info.path);
  const folder = pageFolder(info.path);
  const latest = info.versions[0];
  let actions: HTMLElement | null = null;
  if (info.can_restore && latest) {
    const bringBackBtn = h("button", {
      type: "button",
      class: "btn primary",
      onclick: async () => {
        await withButtonLoading(bringBackBtn, async () => {
          await bringBackPage(info.path, latest.n);
        }, "Bringing back…");
      },
    }, "Bring back") as HTMLButtonElement;
    const historyBtn = h("button", {
      type: "button",
      class: "btn",
      onclick: () => {
        void openPageHistory({ path: info.path, deleted: true }, historyBtn);
      },
    }, "History") as HTMLButtonElement;
    actions = h("div", { class: "deleted-page-actions" }, bringBackBtn, historyBtn);
  }
  return h("div", { class: "page-frame deleted-page" },
    h("div", { class: "card deleted-page-card", role: "status" },
      folder ? h("div", { class: "deleted-page-folder" }, folder) : null,
      h("h1", { class: "deleted-page-title" }, title),
      h("p", { class: "deleted-page-line", title: info.deleted_at }, deletedSentence(info)),
      actions));
}

/** Quiet row at the end of the Files view, shown only when at least one page is deleted. */
export function renderRecentlyDeletedRow(): HTMLElement | null {
  const count = store.get().deletedCount;
  if (count <= 0) return null;
  const btn = h("button", {
    type: "button",
    class: "recently-deleted-row",
    "aria-haspopup": "dialog",
    dataset: { tap: "extended" },
    onclick: () => void openRecentlyDeleted(btn),
  },
    h("span", { class: "file-icon" }, icon("trash", 15)),
    h("span", { class: "label" }, "Recently deleted"),
    h("span", { class: "count" }, formatDeletedCount(count))) as HTMLButtonElement;
  return h("div", { class: "recently-deleted-wrap" }, btn);
}

let closeDeletedMenu: (() => void) | undefined;
let closeRowMenu: (() => void) | undefined;
let deletedSeq = 0;

/** Open the "Recently deleted" list in a floating menu (or bottom sheet on phone). */
export async function openRecentlyDeleted(anchor: HTMLElement): Promise<void> {
  const seq = ++deletedSeq;
  const anchorRect = anchor.isConnected ? anchor.getBoundingClientRect() : null;
  let pages: DeletedPageSummary[];
  let hasMore = false;
  try {
    const res = await api.get<{ pages: DeletedPageSummary[]; more?: boolean }>("/api/file/deleted");
    pages = res.pages;
    hasMore = Boolean(res.more);
  } catch (err) {
    if (seq === deletedSeq) toast(err instanceof Error ? err.message : String(err), { error: true });
    return;
  }
  if (seq !== deletedSeq) return;
  if (pages.length === 0) {
    store.set({ deletedCount: 0 });
    void loadTree().catch(() => {});
    return;
  }

  closeRowMenu?.();
  closeDeletedMenu?.();

  const sheet = isMobile();
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : anchor;
  const scrim = sheet ? h("div", { class: "scrim" }) : null;
  const countBadge = h("span", { class: "count" }, formatDeletedCount(hasMore ? 201 : pages.length));
  const closeBtn = h("button", {
    type: "button",
    class: "icon-btn deleted-menu-close",
    "aria-label": "Close recently deleted",
    title: "Close",
    onclick: () => close(true),
  }, icon("x", 16)) as HTMLButtonElement;
  const listEl = h("div", { class: "deleted-list" });
  const el = h("div", {
    class: ["menu", "deleted-menu", sheet && "sheet"],
    role: "dialog",
    "aria-label": "Recently deleted",
    tabindex: -1,
  },
    h("div", { class: "deleted-menu-head" },
      h("span", { class: "deleted-menu-title" }, "Recently deleted"),
      countBadge,
      closeBtn),
    listEl);

  const remaining = new Map<string, HTMLElement>();

  const removeRow = (path: string): void => {
    const row = remaining.get(path);
    if (row) {
      row.remove();
      remaining.delete(path);
    }
    const nextCount = hasMore ? 201 : remaining.size;
    countBadge.textContent = formatDeletedCount(nextCount);
    store.set({ deletedCount: nextCount });
    if (!hasMore && remaining.size === 0) close(true);
  };

  for (const page of pages) {
    const name = pageDisplayName(page.path);
    const folder = pageFolder(page.path);
    let bringBackBtn: HTMLButtonElement | null = null;
    if (!page.readonly) {
      bringBackBtn = h("button", {
        type: "button",
        class: "btn small",
        dataset: { tap: "extended" },
        onclick: async () => {
          closeRowMenu?.();
          await withButtonLoading(bringBackBtn!, async () => {
            const restored = await bringBackPage(page.path, page.last_n);
            if (restored) close(false);
          }, "Bringing back…");
        },
      }, "Bring back") as HTMLButtonElement;
    }
    const moreBtn = h("button", {
      type: "button",
      class: "icon-btn deleted-row-more",
      title: "More",
      "aria-label": `More for ${name}`,
      "aria-haspopup": "menu",
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        openRowMoreMenu(page, name, moreBtn, el, () => removeRow(page.path));
      },
    }, icon("more", 15)) as HTMLButtonElement;

    const row = h("div", { class: "deleted-row", dataset: { path: page.path } },
      h("div", { class: "deleted-row-info" },
        h("div", { class: "deleted-row-name", title: page.path }, name),
        folder ? h("div", { class: "deleted-row-folder", title: folder }, folder) : null,
        h("div", { class: "deleted-row-meta", title: page.deleted_at }, deletedMetaLine(page))),
      h("div", { class: "deleted-row-actions" }, bringBackBtn, moreBtn));
    remaining.set(page.path, row);
    listEl.appendChild(row);
  }

  if (scrim) document.body.appendChild(scrim);
  document.body.appendChild(el);

  if (!sheet) {
    const r = anchor.isConnected ? anchor.getBoundingClientRect() : anchorRect;
    const box = el.getBoundingClientRect();
    let preferredY = r ? r.top - box.height - 6 : 64;
    const duo = store.get().duo;
    if (r && duo.mode === "folded-l") {
      const segs = duo.segments && duo.segments.length >= 2 ? duo.segments : null;
      const topBottom = segs ? segs[0]!.top + segs[0]!.height : (window.innerHeight - duo.hingePx) / 2;
      const bottomTop = segs ? segs[1]!.top : (window.innerHeight + duo.hingePx) / 2;
      const anchorMidY = r.top + r.height / 2;
      if (anchorMidY > (topBottom + bottomTop) / 2) {
        preferredY = Math.max(bottomTop + 8, preferredY);
      }
    }
    const pos = clampOverlayToDuo(
      {
        x: r ? r.left : 16,
        y: preferredY,
        w: r ? r.width : 0,
        h: r ? r.height : 0,
      },
      box.width,
      box.height,
    );
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }

  let closed = false;
  let outsideTimer: number | undefined;
  const onPointerDown = (e: PointerEvent): void => {
    const target = e.target as Element | null;
    if (!target) return;
    if (el.contains(target)) return;
    if (target.closest(".deleted-row-menu, .modal")) return;
    if (document.querySelector(".modal")) return;
    close(true);
  };
  if (!sheet) {
    outsideTimer = window.setTimeout(() => {
      if (!closed) document.addEventListener("pointerdown", onPointerDown, true);
    }, 0);
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      if (document.querySelector(".deleted-row-menu, .modal")) return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };
  const onHash = (): void => close(false);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("hashchange", onHash);
  if (scrim) scrim.addEventListener("click", () => {
    if (document.querySelector(".deleted-row-menu")) {
      closeRowMenu?.();
      return;
    }
    if (document.querySelector(".modal")) return;
    close(true);
  });

  function close(restoreFocus: boolean): void {
    if (closed) return;
    closed = true;
    clearTimeout(outsideTimer);
    closeRowMenu?.();
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("hashchange", onHash);
    scrim?.remove();
    el.remove();
    closeDeletedMenu = undefined;
    if (restoreFocus && previous?.isConnected) previous.focus();
  }

  closeDeletedMenu = () => close(false);
  const firstBtn = listEl.querySelector<HTMLButtonElement>("button");
  (firstBtn ?? closeBtn ?? el).focus();
}

function openRowMoreMenu(
  page: DeletedPageSummary,
  name: string,
  anchor: HTMLButtonElement,
  parentMenu: HTMLElement,
  onForgotten: () => void,
): void {
  closeRowMenu?.();
  const forgetBtn = h("button", {
    type: "button",
    role: "menuitem",
    class: "danger",
    onclick: () => {
      close(false);
      void confirmForget(page, name, anchor, parentMenu, onForgotten);
    },
  }, icon("trash", 15), "Delete for good") as HTMLButtonElement;

  const menu = h("div", {
    class: "menu deleted-row-menu",
    role: "menu",
    "aria-label": `Actions for ${name}`,
  }, forgetBtn);

  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const pos = clampOverlayToDuo(
    { x: r.right - box.width, y: r.bottom + 4, w: r.width, h: r.height },
    box.width,
    box.height,
  );
  menu.style.left = `${pos.left}px`;
  menu.style.top = `${pos.top}px`;

  let closed = false;
  let timer: number | undefined;
  const onPointerDown = (e: PointerEvent): void => {
    const target = e.target as Node | null;
    if (target && (menu.contains(target) || anchor.contains(target))) return;
    close(false);
  };
  timer = window.setTimeout(() => {
    if (!closed) document.addEventListener("pointerdown", onPointerDown, true);
  }, 0);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    }
  };
  document.addEventListener("keydown", onKey, true);

  function close(restoreFocus: boolean): void {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKey, true);
    menu.remove();
    closeRowMenu = undefined;
    if (restoreFocus && anchor.isConnected) anchor.focus();
  }

  closeRowMenu = () => close(false);
  forgetBtn.focus();
}

async function confirmForget(
  page: DeletedPageSummary,
  name: string,
  returnFocus: HTMLButtonElement,
  parentMenu: HTMLElement,
  onForgotten: () => void,
): Promise<void> {
  parentMenu.inert = true;
  let ok = false;
  try {
    ok = await confirmDialog(
      "Delete for good?",
      `Delete ${name} and its history for good? This cannot be undone.`,
      "Delete for good",
      true,
    );
  } finally {
    parentMenu.inert = false;
  }
  if (!ok) {
    if (returnFocus.isConnected) returnFocus.focus();
    return;
  }
  try {
    await api.post("/api/file/forget", { path: page.path });
    onForgotten();
    const cur = store.get();
    if (cur.deletedPage?.path === page.path) {
      store.set({ deletedPage: null, pageError: "Not found" });
    }
    void loadTree().catch(() => {});
    toast("Deleted for good");
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), { error: true });
    if (returnFocus.isConnected) returnFocus.focus();
  }
}
