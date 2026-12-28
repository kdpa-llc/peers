/** The trail pane under Activity on a space: card -> notes -> sources (ADR 0011). */
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { ago, stamp } from "../lib/time.ts";
import { botById, go, isMobile, store } from "../state.ts";
import type { SourceRow } from "../types.ts";
import { tellSpace } from "./apppage.ts";
import { skeletonLines } from "./common.ts";
import { scrollToLine } from "./page.ts";

let lastFocusedTrail: object | null = null;
let escapeAttached = false;

function ensureEscapeListener(): void {
  if (escapeAttached) return;
  escapeAttached = true;
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (document.querySelector(".menu:not(.hidden), .modal:not(.hidden), .palette:not(.hidden), .model-pop:not(.hidden), .popover:not(.hidden), .comment-pop:not(.hidden), .rc-sheet, .rsp-sheet, .rt-sheet")) return;
    const s = store.get();
    if (s.trail) {
      e.preventDefault();
      e.stopPropagation();
      closeTrail();
    }
  });
}

/** Close the open trail, return to Chat, and move focus back to the space frame. */
function closeTrail(): void {
  lastFocusedTrail = null;
  store.set({ trail: null, trailData: null, paneTab: "chat" });
  tellSpace("trail-card", { id: null });
  requestAnimationFrame(() => {
    if (isMobile()) {
      document.querySelector<HTMLTextAreaElement>(".bot-pane .composer textarea")?.focus({ preventScroll: true });
    } else {
      document.querySelector<HTMLIFrameElement>(".app-view .app-frame")?.focus();
    }
  });
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "avif"]);

function sourceTypeLabel(src: Pick<SourceRow, "path" | "kind">): string {
  const ext = /\.([a-z0-9]+)$/i.exec(src.path)?.[1]?.toLowerCase() ?? "";
  if (ext === "md" || ext === "markdown") return "Markdown";
  if (ext === "org") return "Org";
  if (ext === "csv") return "CSV";
  if (ext === "pdf" || src.kind === "pdf") return "PDF";
  if (src.kind === "image" || src.kind === "svg" || IMAGE_EXTS.has(ext)) return "Image";
  if (ext === "txt" || src.kind === "text") return "Text";
  if (src.kind === "app") return "App";
  return "File";
}

/** Render the Activity tab body: the three-step trail for the picked card, or a prompt when none is picked. */
export function trailView(onCloseSheet?: () => void, opts?: { phoneForm?: boolean }): Node {
  ensureEscapeListener();
  const s = store.get();
  const t = s.trail;
  if (!t) {
    lastFocusedTrail = null;
    return h("div", { class: "trail" },
      h("p", { class: "lvl-empty" }, 'Click a card\'s "from" label to see where it comes from.'));
  }

  const card = t.card;
  const phoneForm = Boolean(opts?.phoneForm);
  // Name what each step is (claim, working note, original material) and never
  // let a missing link read as a quotation (SPEC §6).
  const ownerId = s.page?.path === t.path ? s.page.owner : s.botId;
  const bot = botById(ownerId);
  const loaded = s.trailData && s.trailData.path === t.path && s.trailData.cardId === card.id ? s.trailData : null;
  const headingEl = h("h2", { tabindex: -1 }, phoneForm ? (card.title || card.id) : "Where this comes from");

  const hadHeadingFocus = document.activeElement?.matches?.(".trail .trail-head h2") ?? false;
  if (t !== lastFocusedTrail || hadHeadingFocus) {
    queueMicrotask(() => {
      if (!headingEl.isConnected) return;
      window.focus();
      headingEl.focus({ preventScroll: true });
      lastFocusedTrail = t;
    });
  }

  const built = bot?.space?.built_at ? ` · ${ago(bot.space.built_at)}` : "";
  const spaceStep = h("div", { class: "lvl" },
    h("span", { class: "lvl-n", "aria-hidden": "true" }, "1"),
    h("div", { class: "lvl-h" }, h("span", null, "Space"), h("span", { class: "lvl-s" }, "What you read")),
    h("div", { class: "lvl-item" },
      h("b", null, card.title || card.id),
      h("small", null, `A card ${bot?.name ?? "the agent"} built${built}`)));

  const notesBody: Node[] = [];
  if (!loaded) {
    notesBody.push(skeletonLines(["45%", "90%", "75%"], { compact: true, label: "Loading notes" }));
  } else if (loaded.notes.length === 0) {
    notesBody.push(h("p", { class: "lvl-empty" }, "This card names no notes."));
  } else {
    for (const note of loaded.notes) {
      if (!note.found) {
        notesBody.push(h("div", { class: ["lvl-item", "is-missing"] },
          h("b", null, note.title),
          h("small", null, "Not found. The card's link is kept; nothing is quoted from it.")));
      } else {
        const sub = [
          note.heading ? `"${note.heading}"` : "",
          note.updated_at ? ago(note.updated_at) : "",
        ].filter(Boolean).join(" · ");
        notesBody.push(h("button", {
          class: "lvl-item",
          type: "button",
          onclick: () => {
            go({ view: "page", path: note.path });
            if (note.line) scrollToLine(note.path, note.line);
          },
        },
          h("b", null, note.title),
          sub ? h("small", null, sub) : null));
      }
    }
  }
  const notesStep = h("div", { class: "lvl" },
    h("span", { class: "lvl-n", "aria-hidden": "true" }, "2"),
    h("div", { class: "lvl-h" }, h("span", null, "Notes"), h("span", { class: "lvl-s" }, "Working note, written by the agent")),
    ...notesBody);

  const uniqueSources: SourceRow[] = [];
  const seenSources = new Set<string>();
  for (const note of loaded?.notes ?? []) {
    for (const src of note.sources) {
      if (seenSources.has(src.path)) continue;
      seenSources.add(src.path);
      uniqueSources.push(src);
    }
  }
  const sourcesBody: Node[] = [];
  if (!loaded) {
    sourcesBody.push(skeletonLines(["45%", "90%", "75%"], { compact: true, label: "Loading sources" }));
  } else if (uniqueSources.length === 0) {
    sourcesBody.push(h("p", { class: "lvl-empty" }, "These notes cite no sources."));
  } else {
    for (const src of uniqueSources) {
      const sub = [sourceTypeLabel(src), src.updated_at ? stamp(src.updated_at) : ""].filter(Boolean).join(" · ");
      sourcesBody.push(h("button", {
        class: "lvl-item",
        type: "button",
        title: src.path,
        onclick: () => go({ view: "page", path: src.path }),
      },
        h("b", null, src.title),
        h("small", null, sub)));
    }
  }
  const sourcesStep = h("div", { class: "lvl" },
    h("span", { class: "lvl-n", "aria-hidden": "true" }, "3"),
    h("div", { class: "lvl-h" }, h("span", null, "Sources"), h("span", { class: "lvl-s" }, "Original material, as it came in")),
    ...sourcesBody);

  const backBtn = h("button", {
    class: "btn quiet small trail-back",
    type: "button",
    dataset: { tap: "extended" },
    "aria-label": "Back to chat",
    onclick: () => closeTrail(),
  }, icon("chevronLeft", 14), "Back to chat");

  const trailHead = phoneForm
    ? h("div", { class: "trail-head trail-phone-head" },
        h("button", {
          class: "icon-btn trail-back",
          type: "button",
          title: "Back to chat",
          "aria-label": "Back to chat",
          onclick: () => closeTrail(),
        }, icon("chevronLeft", 20)),
        headingEl,
        onCloseSheet
          ? h("button", {
              class: "icon-btn",
              type: "button",
              title: "Close chat",
              "aria-label": "Close chat",
              onclick: onCloseSheet,
            }, icon("x", 18))
          : null)
    : onCloseSheet
      ? h("div", { class: "trail-head trail-sheet-head" },
          h("div", { class: "trail-bar" },
            backBtn,
            h("button", {
              class: "icon-btn",
              type: "button",
              title: "Close chat",
              "aria-label": "Close chat",
              onclick: onCloseSheet,
            }, icon("x", 18))),
          h("div", { class: "trail-title" },
            headingEl,
            h("p", null, card.title || card.id)))
      : h("div", { class: "trail-head" },
          h("div", { class: "trail-title" },
            headingEl,
            h("p", null, card.title || card.id)),
          backBtn);

  return h("div", { class: "trail" },
    trailHead,
    h("div", { class: "trail-steps" }, spaceStep, notesStep, sourcesStep));
}
