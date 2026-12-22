/**
 * Rooms reading trial (SPEC §6): the change review and the edit-conflict review.
 * Only reached when `roomsEnabled("reading")`; the History menu and the overwrite prompt stay
 * the fallback. Words never attribute a change to a cause the history did not record.
 */
import { ApiError, api, q } from "../lib/api.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import {
  changePassages, changedWords, conflictPassages, findRetained, lineDiff, lineRangeLabel, versionAuthor, versionTime,
  type ChangePassage,
} from "../lib/rooms-reading.ts";
import { botById, fail, go, store, toast } from "../state.ts";
import type { PageData, PageVersion, PageVersionDetail, PageVersionsResponse } from "../types.ts";
import { openModal } from "./common.ts";
import { commentOnLines } from "./comments.ts";
import { scrollToLine } from "./page.ts";

/** What the change review needs from the History code in menus.ts, passed in to keep imports acyclic. */
export type ChangeHooks = {
  openHistory: (page: Pick<PageData, "path" | "hash" | "version">) => void;
  previewRestore: (path: string, version: PageVersion, onRestore: () => void) => void;
  restore: (path: string, n: number, expectHash: string, prevN?: number) => Promise<PageData | undefined>;
};

const MAX_PASSAGES = 3;

function fileTitle(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.(md|markdown|org|txt)$/i, "");
}

function isAccessLoss(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404);
}

/** Read the file as this viewer now. `null` means the viewer can no longer open it. */
async function recheck(path: string): Promise<PageData | null> {
  try {
    return await api.get<PageData>(`/api/file?path=${q(path)}`);
  } catch (err) {
    if (isAccessLoss(err)) return null;
    throw err;
  }
}

/** Nothing about the file is shown: the viewer may have lost access to it. */
function showUnavailable(): void {
  openModal((close) => h("div", { class: "rooms-change", "data-state": "unavailable" },
    h("h2", null, "Change unavailable"),
    h("p", { class: "rooms-change-lead" }, "This file is no longer available to you here. It may have moved, been deleted or had its access changed."),
    h("div", { class: "actions" }, h("button", { type: "button", class: "btn", onclick: close }, "Close"))),
  { label: "Change unavailable" });
}

function openNote(path: string, line?: number): void {
  const s = store.get();
  if (!(s.route.view === "page" && s.route.path === path)) go({ view: "page", path });
  if (line !== undefined) scrollToLine(path, line);
}

function fallBackToHistory(page: PageData, hooks: ChangeHooks, why: string): void {
  openNote(page.path);
  toast(why);
  // Let the route settle before anchoring the History menu.
  window.setTimeout(() => hooks.openHistory(page), 120);
}

/**
 * Review how `path` changed since the text with `fromHash` (or since version `fromN`). Rechecks
 * access first, compares the retained version to the current text and falls back to History
 * when the comparison is missing.
 */
export async function reviewChange(path: string, from: { hash?: string; n?: number }, hooks: ChangeHooks): Promise<void> {
  let page: PageData | null;
  try {
    page = await recheck(path);
  } catch (err) {
    fail(err);
    return;
  }
  if (!page) { showUnavailable(); return; }
  if (page.content === undefined || (page.kind !== "page" && page.kind !== "text")) {
    fallBackToHistory(page, hooks, "This file has no text to compare. Showing History.");
    return;
  }
  if (from.hash && page.hash && from.hash.toLowerCase() === page.hash.toLowerCase()) {
    showUnchanged(page);
    return;
  }
  let versions: PageVersion[];
  try {
    versions = (await api.get<PageVersionsResponse>(`/api/file/versions?path=${q(path)}`)).versions;
  } catch (err) {
    if (isAccessLoss(err)) { showUnavailable(); return; }
    fail(err);
    return;
  }
  const read = async (n: number): Promise<string | undefined> => {
    try {
      return (await api.get<PageVersionDetail>(`/api/file/version?path=${q(path)}&n=${n}`)).content;
    } catch {
      return undefined;
    }
  };
  let before: { version: PageVersion; text: string } | undefined;
  if (from.n !== undefined) {
    const version = versions.find((v) => v.n === from.n);
    const text = version ? await read(version.n) : undefined;
    if (version && text !== undefined) before = { version, text };
  } else if (from.hash) {
    before = await findRetained(versions, from.hash, read);
  }
  if (!before) {
    fallBackToHistory(page, hooks, "The earlier version was not kept. Showing History.");
    return;
  }
  const rows = lineDiff(before.text, page.content);
  if (!rows) {
    fallBackToHistory(page, hooks, "This change is too large to compare here. Showing History.");
    return;
  }
  showChange(page, before, versions, changePassages(rows), hooks);
}

function showUnchanged(page: PageData): void {
  openModal((close) => h("div", { class: "rooms-change", "data-state": "unchanged" },
    h("h2", null, "No change since then"),
    h("p", { class: "rooms-change-lead" }, `${fileTitle(page.path)} has the same text you saw.`),
    h("div", { class: "actions" },
      h("button", { type: "button", class: "btn", onclick: close }, "Close"),
      h("button", { type: "button", class: "btn primary", onclick: () => { close(); openNote(page.path); } }, "Open note"))),
  { label: "No change since then" });
}

function reviewTitle(text: string, close: () => void): HTMLElement {
  return h("div", { class: "rooms-change-title" },
    h("h2", null, text),
    h("button", { type: "button", "aria-label": "Close review", onclick: close }, icon("x", 18)));
}

function passageBlock(side: "before" | "after", p: ChangePassage, context: boolean): HTMLElement {
  const changed = side === "before" ? p.removed : p.added;
  const words = p.removed.length === 1 && p.added.length === 1
    ? changedWords(p.removed[0]!, p.added[0]!)?.[side === "before" ? 0 : 1] : undefined;
  const surrounding = (line: string) => h("p", { class: "rooms-passage-ctx", hidden: !context }, line);
  return h("div", { class: ["rooms-passage", `is-${side}`] },
    ...p.lead.map(surrounding),
    changed.length
      ? h("div", { class: "rooms-passage-changed" }, words && words[1]
          ? h("p", null, words[0], h("mark", null, words[1]), words[2])
          : changed.map((line) => h("p", null, line || " ")))
      : h("p", { class: "rooms-passage-gap" }, side === "before" ? "Nothing here before." : "Removed."),
    ...p.trail.map(surrounding));
}

/** The authors history recorded for versions after `before`, newest first. Unknown writers stay unknown. */
function afterAuthors(versions: PageVersion[], before: PageVersion): string {
  const idx = versions.findIndex((v) => v.n === before.n);
  const newer = idx > 0 ? versions.slice(0, idx) : [];
  const names = [...new Set(newer.map((v) => versionAuthor(v)))];
  if (!versions[0]?.current) names.push("Author not recorded");
  const unique = [...new Set(names)];
  return unique.length ? unique.join(", ") : "Author not recorded";
}

function showChange(
  page: PageData,
  before: { version: PageVersion; text: string },
  versions: PageVersion[],
  passages: ChangePassage[],
  hooks: ChangeHooks,
): void {
  const owner = page.owner ? botById(page.owner) : undefined;
  const reviewedHash = page.hash;
  const current = versions[0]?.current ? versions[0] : undefined;
  const beforeLabel = `Before · ${versionTime(before.version.at)} · ${versionAuthor(before.version)}`;
  const afterLabel = `After · ${versionTime(current?.at ?? page.updated_at)} · ${afterAuthors(versions, before.version)}`;
  const edits = versions.findIndex((v) => v.n === before.version.n);
  const first = passages[0];
  const writable = !page.readonly && !page.source;
  const status = h("p", { class: "rooms-change-status", role: "status" });

  openModal((close) => {
    const body: Node[] = [];
    if (!passages.length) {
      body.push(h("p", { class: "rooms-change-lead" }, "No line changed. Spacing or line endings may differ."));
    }
    // A replacement reads most clearly with the two changed passages together.
    // For insertions and deletions the neighbours are essential to locate the gap.
    for (const p of passages.slice(0, MAX_PASSAGES)) {
      let expanded = !p.removed.length || !p.added.length;
      const beforeBlock = passageBlock("before", p, expanded);
      const afterBlock = passageBlock("after", p, expanded);
      const contextLabel = () => expanded ? "Hide context" : "Show context";
      const range = lineRangeLabel(p.afterLines);
      const toggle = p.lead.length || p.trail.length
        ? h("button", {
            type: "button", class: "rooms-context", "aria-expanded": String(expanded),
            onclick: (event: Event) => {
              expanded = !expanded;
              for (const block of [beforeBlock, afterBlock]) {
                for (const line of block.querySelectorAll<HTMLElement>(".rooms-passage-ctx")) line.hidden = !expanded;
              }
              const button = event.currentTarget as HTMLButtonElement;
              button.setAttribute("aria-expanded", String(expanded));
              button.textContent = contextLabel();
            },
          }, contextLabel())
        : null;
      const comment = page.kind === "page"
        ? h("button", {
            type: "button", class: "btn rooms-comment-change",
            "aria-label": passages.length > 1 ? "Comment on this change · " + range : "Comment on this change",
            onclick: () => {
              close();
              void commentOnChange(page.path, reviewedHash, p);
            },
          }, icon("comment", 16), "Comment on this change")
        : null;
      body.push(h("section", { class: "rooms-change-pair", "aria-label": range },
        h("div", { class: "rooms-change-range" }, h("span", null, range), toggle),
        h("h3", { class: "rooms-change-side" }, beforeLabel), beforeBlock,
        h("h3", { class: "rooms-change-side" }, afterLabel), afterBlock,
        comment));
    }
    if (passages.length > MAX_PASSAGES) {
      body.push(h("p", { class: "rooms-change-more" }, `${passages.length - MAX_PASSAGES} more ${passages.length - MAX_PASSAGES === 1 ? "change" : "changes"}. Open History to see the whole file.`));
    }

    const restoreBox = writable && !before.version.current
      ? h("div", { class: "rooms-change-restore" },
          h("p", null, "Restore affects the whole file. Preview it first."),
          h("button", {
            type: "button",
            class: "btn quiet small danger-text",
            onclick: async () => {
              const latest = await recheck(page.path).catch(() => null);
              if (!latest) { close(); showUnavailable(); return; }
              if (latest.hash !== reviewedHash || latest.readonly || latest.source) {
                status.textContent = "The file changed again after this review. Review the newest change before restoring.";
                return;
              }
              close();
              hooks.previewRestore(page.path, before.version, () => {
                void hooks.restore(page.path, before.version.n, latest.hash!, current?.n ?? latest.version);
              });
            },
          }, "Review restore…"))
      : null;

    return h("div", { class: "rooms-change", "data-state": "change" },
      reviewTitle("Review change", close),
      h("p", { class: "rooms-change-lead" },
        h("b", null, fileTitle(page.path)),
        owner ? ` · ${owner.name}` : null,
        edits > 1 ? ` · ${edits} saves since` : null),
      h("div", { class: "rooms-change-body" }, ...body),
      status,
      h("div", { class: "actions rooms-change-actions" },
        h("button", {
          type: "button",
          class: "btn primary",
          onclick: () => { close(); openNote(page.path, first?.afterLines[0]); },
        }, "Open note"),
        h("button", {
          type: "button",
          class: "btn quiet",
          onclick: () => { close(); openNote(page.path); window.setTimeout(() => hooks.openHistory(page), 120); },
        }, "History")),
      restoreBox);
  }, { label: "Review change" });
}

/** Open the note and an anchored comment on the changed lines, only while the note is still the reviewed text. */
async function commentOnChange(path: string, reviewedHash: string | null, passage: ChangePassage): Promise<void> {
  openNote(path);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => window.setTimeout(r, 75));
    const s = store.get();
    if (s.route.view !== "page" || s.route.path !== path) return;
    if (s.page?.path !== path || !document.querySelector(".page-frame .page-body [data-line]")) continue;
    if (s.page.hash !== reviewedHash) {
      toast("The note changed again. Choose the passage to comment on.");
      return;
    }
    if (!passage.hasNewText || !commentOnLines(path, passage.afterLines)) {
      scrollToLine(path, passage.afterLines[0]);
      toast("Choose Comment, then select the passage you mean.");
    }
    return;
  }
  toast("The note is still loading. Choose Comment when it opens.");
}

// ------------------------------------------------------------------ edit conflict

export type ConflictArgs = {
  path: string;
  draft: string;
  /** Return to the editor with the draft as it is. */
  onReturn: () => void;
  /** Leave the editor and read the latest version; the draft is kept for this session. */
  onReadLatest: (latest: PageData) => void;
  /** Save the draft over exactly the reviewed version; a newer change opens this review again. */
  onSaveOver: (latestHash: string) => Promise<void>;
};

/** Show both lines on a save conflict. Never merges; the draft stays until the reader chooses. */
export async function openEditConflict(args: ConflictArgs): Promise<void> {
  let latest: PageData | null = null;
  let lost = false;
  try {
    latest = await recheck(args.path);
    lost = latest === null;
  } catch {
    lost = true;
  }
  const theirs = latest?.content;
  const passages = theirs !== undefined ? conflictPassages(args.draft, theirs) : null;
  const canSave = Boolean(latest && latest.hash && !latest.readonly && !latest.source && theirs !== undefined);
  const status = h("p", { class: "rooms-change-status", role: "status" });

  openModal((close) => {
    const pairs: Node[] = [];
    if (lost) {
      pairs.push(h("p", { class: "rooms-change-lead" }, "The vault version cannot be read here now. Only your draft remains on this screen."));
    } else if (!passages) {
      pairs.push(h("p", { class: "rooms-change-lead" }, "The two versions are too large to compare here."));
    } else if (!passages.length) {
      pairs.push(h("p", { class: "rooms-change-lead" }, "Your draft already matches the vault version."));
    } else {
      for (const p of passages.slice(0, MAX_PASSAGES)) {
        pairs.push(h("section", { class: "rooms-change-pair is-conflict" },
          h("h3", { class: "rooms-change-side" }, "Your draft"),
          h("div", { class: "rooms-passage is-mine" }, ...(p.mine.length ? p.mine : ["(removed in your draft)"]).map((l) => h("p", null, l || " "))),
          h("h3", { class: "rooms-change-side" }, latest ? `In the vault · ${versionTime(latest.updated_at)}` : "In the vault"),
          h("div", { class: "rooms-passage is-theirs" }, ...(p.theirs.length ? p.theirs : ["(not in the vault version)"]).map((l) => h("p", null, l || " ")))));
      }
      if (passages.length > MAX_PASSAGES) pairs.push(h("p", { class: "rooms-change-more" }, `${passages.length - MAX_PASSAGES} more differences.`));
    }
    const saveBtn = canSave
      ? h("button", {
          type: "button",
          class: "btn quiet danger-text",
          onclick: async () => {
            saveBtn!.setAttribute("disabled", "");
            close();
            await args.onSaveOver(latest!.hash!);
          },
        }, "Replace with my draft")
      : null;
    const actionsBox = h("div", { class: "actions rooms-change-actions" },
      h("button", { type: "button", class: "btn primary", onclick: () => { close(); args.onReturn(); } }, "Return to my draft"),
      h("button", {
        type: "button",
        class: "btn",
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(args.draft);
            status.textContent = "Your draft is copied.";
          } catch {
            status.textContent = "Copy is not available here. Return to your draft and copy it from the editor.";
          }
        },
      }, "Copy my draft"),
      latest
        ? h("button", { type: "button", class: "btn quiet", onclick: () => { close(); args.onReadLatest(latest!); } }, "Read the latest version")
        : null);
    const wrap = h("div", { class: "rooms-change rooms-conflict", "data-state": lost ? "lost" : "conflict" },
      reviewTitle("The note changed", close),
      h("p", { class: "rooms-change-lead" }, "Your edit is still here. Compare the lines before saving again."),
      h("div", { class: "rooms-change-body" }, ...pairs),
      status,
      actionsBox,
      saveBtn
        ? h("div", { class: "rooms-change-restore" },
            h("p", null, "Replaces the whole file with your draft, only if the vault still has the version shown above."),
            saveBtn)
        : null);
    return wrap;
  }, { label: "Save conflict" });
}

/** A short band over a note when a draft from a conflict is still held in this session. */
export function keptDraftBand(path: string, at: number, onReturn: () => void, onDiscard: () => Promise<boolean>): HTMLElement {
  const band = h("div", { class: "rooms-kept-draft", role: "status" },
    icon("edit", 14),
    h("span", null, `Your unsaved draft from ${versionTime(new Date(at).toISOString())} is kept until you leave Peers.`),
    h("button", { type: "button", class: "btn quiet small", dataset: { tap: "extended" }, onclick: onReturn }, "Return to my draft"),
    h("button", {
      type: "button", class: "btn quiet small", dataset: { tap: "extended" },
      onclick: async () => { if (await onDiscard()) band.remove(); },
    }, "Discard"));
  band.dataset.path = path;
  return band;
}
