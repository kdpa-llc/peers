/**
 * Single source of truth for context menus, vault/agent/file actions, and Files reveal navigation.
 * Keeps dependencies acyclic: imports only shared libs, state, common primitives, notes, and apppage.
 */
import { COMPACT_TREE_COLLAPSED_KEY, findTreeNode, levelFor, NOTE_EXT, ownerOfPath } from "../lib/agents.ts";
import { api, q } from "../lib/api.ts";
import { isCommenting } from "../lib/comments.ts";
import { h, onOutside, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { ago, agoLong } from "../lib/time.ts";
import { canDuoInlineTree,
  botById,
  browseFolder,
  currentPageHeader,
  encodeRoutePath,
  fail,
  giveSpace,
  go,
  isMobile,
  isOrdinaryMode,
  isPanelPinnedNow,
  isPhoneTabMode,
  isTreeFloating,
  loadState,
  loadTree,
  openInT3,
  openThread,
  persist,
  rawUrl,
  refreshPage,
  selectBot,
  sendMessage,
  setDuoPreference,
  setTheme,
  showChat,
  showTab,
  store,
  toast,
} from "../state.ts";
import type { BotStatus, PageData, PageVersion, PageVersionDetail, PageVersionsResponse, TreeNode } from "../types.ts";
import { reloadApp, showAppPermissions } from "./apppage.ts";
import { openPhonePageChat } from "./bot.ts";
import { openCommentCount, pageComments } from "./comment-places.ts";
import { canMarkCurrentPage, clampOverlayToDuo, confirmDialog, markToolsFor, openMenu, openModal, placeOverlayInDuo, promptDialog, type MenuAnchor, type MenuItem } from "./common.ts";
import { crew } from "./crew.ts";
import { commentButton, commentTray } from "./comments.ts";
import { spaceVersionMenuItem, staleSpaceUpdateItem } from "./spacehead.ts";
import { pinAction } from "./rooms-pins.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { versionAuthor } from "../lib/rooms-reading.ts";
import { scopedTasksMenuLabel, scopedTasksOwner } from "../lib/tasks.ts";
import { reviewChange, type ChangeHooks } from "./rooms-reading.ts";

/** Reveal a file or folder in the Files tree across desktop, drawer, and cover-rail layouts. */
export function revealInFiles(path: string, isDir = false): void {
  const s = store.get();
  const expanded = { ...s.expanded };
  let changed = false;
  if (path) {
    const parts = path.split("/").filter(Boolean);
    const limit = isDir ? parts.length : parts.length - 1;
    for (let i = 1; i <= limit; i++) {
      const folder = parts.slice(0, i).join("/");
      if (!expanded[folder]) {
        expanded[folder] = true;
        changed = true;
      }
    }
  }
  if (changed) {
    store.set({ expanded });
    persist("expanded", JSON.stringify(expanded));
  }
  if (roomsEnabled("shell") && isPhoneTabMode(s)) {
    browseFolder(isDir ? path : path.split("/").slice(0, -1).join("/"), "reveal");
  } else if (isMobile()) {
    showTab("files");
  } else if (isOrdinaryMode(s)) {
    store.set({
      sideView: "files",
      ...(!isPanelPinnedNow(s) ? { treeOpen: true } : {}),
    });
    persist("sideView", "files");
  } else if (isTreeFloating(s)) {
    store.set({
      sideView: "files",
      treeOpen: true,
      ...(s.duo.mode === "open-vertical" && !s.treeOpen ? { botCollapsed: true } : {}),
      ...(canDuoInlineTree(s) ? { duoInlineTreeHidden: false, treeOpen: false } : {}),
    });
    persist("sideView", "files");
  } else {
    store.set({ sideView: "files", treeCollapsed: false });
    persist("sideView", "files");
    persist(COMPACT_TREE_COLLAPSED_KEY, "0");
  }
  if (path) {
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`.tree-scroll .tree-row[data-path="${CSS.escape(path)}"]`);
      row?.scrollIntoView({ block: "nearest" });
      if (roomsEnabled("shell") && isPhoneTabMode(store.get())) row?.focus({ preventScroll: true });
    });
  }
}

/** Trigger an immediate manual run for an agent and open its thread. */
export async function runBotNow(bot: BotStatus): Promise<void> {
  try {
    const r = await api.post<{ thread_id: string }>(`/api/bots/${bot.id}/run`);
    toast(`${bot.name} is on it`);
    openThread(bot.id, r.thread_id);
  } catch (err) { fail(err); }
}

/** Stop an actively working agent. */
export async function stopBot(bot: BotStatus): Promise<void> {
  try {
    await api.post(`/api/bots/${bot.id}/stop`);
    toast(`Stopped ${bot.name}`);
  } catch (err) { fail(err); }
}

/** Give an existing folder or page its own agent. */
export async function addAgent(path: string): Promise<void> {
  try {
    const bot = await api.post<{ id: string; name: string }>("/api/bots", { path });
    await Promise.all([loadTree(), loadState()]);
    selectBot(bot.id, { pin: false });
    showChat();
    toast(`${bot.name} now looks after ${path}`);
  } catch (err) { fail(err); }
}

/** Remove an agent definition while keeping its folder and history on disk. */
export async function removeAgent(id: string, name: string): Promise<void> {
  if (!(await confirmDialog(`Remove ${name}?`, "The folder stays as it is. Its conversations and memory are kept, and come back if you give it an agent again.", "Remove"))) return;
  try {
    await api.del(`/api/bots/${id}`);
    await Promise.all([loadTree(), loadState()]);
    // The pane was showing the agent that is gone: show the vault agent instead.
    if (store.get().botId === id) {
      const vault = store.get().bots.find((b) => b.kind === "vault");
      if (vault) selectBot(vault.id, { pin: false });
    }
    toast(`${name} removed`);
  } catch (err) { fail(err); }
}

/** Convenience entry point to create a top-level vault folder. */
export function createNewFolder(): void {
  void newFolder("");
}

/** Prompt for a folder name + brief and create it with a dedicated agent. */
export async function newFolder(parent: string): Promise<void> {
  const v = await promptDialog(parent ? `New folder in ${parent.split("/").pop()}` : "New folder", "A folder with its own agent. The agent writes its front page from your sentence.", [
    { name: "name", label: "Name", placeholder: "Garden beds" },
    { name: "brief", label: "What is it about?", placeholder: "One sentence is enough", multiline: true },
  ], "Create");
  if (!v?.name?.trim()) return;
  try {
    const r = await api.post("/api/folders", { parent, name: v.name, brief: v.brief });
    await Promise.all([loadTree(), loadState()]);
    if (r.bot_id) {
      selectBot(r.bot_id, { pin: false });
      showChat();
    }
    toast(`${v.name} created`);
  } catch (err) { fail(err); }
}

/** Ask a folder's agent to draft a new page inside that folder. */
export async function newPage(botId: string, folder: string): Promise<void> {
  const v = await promptDialog("New page", "Describe the page; the agent writes it.", [
    { name: "brief", label: "What should this page be?", placeholder: "A packing list for the trip", multiline: true },
  ], "Ask the agent");
  if (!v?.brief?.trim()) return;
  await sendMessage(botId, `Create a new page in ${folder}: ${v.brief.trim()}`, { path: folder }).catch(fail);
  selectBot(botId);
  showChat();
}

/** Move a folder or page agent to the vault archive folder. */
export async function archiveFolder(path: string): Promise<void> {
  if (!(await confirmDialog("Archive this?", `It moves to ${store.get().archive ?? "the archive"} and its agent pauses. You can restore it later.`, "Archive"))) return;
  try {
    await api.post("/api/folders/archive", { path });
    await loadTree();
    toast("Archived");
  } catch (err) { fail(err); }
}

/** Restore an archived folder or page back out of the archive. */
export async function restoreFolder(path: string): Promise<void> {
  try {
    const r = await api.post("/api/folders/restore", { path });
    await loadTree();
    toast(`Restored to ${r.folder}`);
  } catch (err) { fail(err); }
}

/** Upload one or more local files into a vault folder. */
export async function uploadFilesToFolder(dir: string, incoming?: FileList | File[]): Promise<void> {
  const list: File[] = incoming
    ? Array.from(incoming)
    : await new Promise<File[]>((resolve) => {
        const picker = document.createElement("input");
        picker.type = "file";
        picker.multiple = true;
        picker.style.display = "none";
        document.body.appendChild(picker);
        let settled = false;
        const finish = (files: File[]): void => {
          if (settled) return;
          settled = true;
          picker.remove();
          resolve(files);
        };
        picker.onchange = () => finish(Array.from(picker.files ?? []));
        picker.oncancel = () => finish([]);
        picker.click();
      });
  if (!list.length) return;
  const MAX_BYTES = 20 * 1024 * 1024;
  const uploaded: string[] = [];
  const failed: string[] = [];
  for (const file of list) {
    if (file.size > MAX_BYTES) {
      failed.push(`${file.name} (> 20 MB)`);
      continue;
    }
    try {
      const res = await api.upload<{ ok: true; path: string }>(
        `/api/files/upload?dir=${q(dir)}&name=${q(file.name)}&conflict=rename`,
        file,
      );
      uploaded.push(res.path);
    } catch (err) {
      failed.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (uploaded.length) {
    if (dir) {
      const expanded = { ...store.get().expanded };
      const parts = dir.split("/").filter(Boolean);
      for (let i = 1; i <= parts.length; i++) expanded[parts.slice(0, i).join("/")] = true;
      store.set({ expanded });
      persist("expanded", JSON.stringify(expanded));
    }
    await Promise.all([loadTree(), loadState().catch(() => {})]);
    if (uploaded.length === 1) {
      const target = uploaded[0]!;
      const label = target.split("/").pop() ?? target;
      toast(`Uploaded ${label}`, { action: { label: "Open", run: () => go({ view: "page", path: target }) } });
    } else {
      const where = dir ? dir.split("/").pop() : "Vault";
      toast(`Uploaded ${uploaded.length} files to ${where}`);
    }
  }
  if (failed.length) {
    toast(`Upload failed: ${failed[0]}${failed.length > 1 ? ` (+${failed.length - 1} more)` : ""}`, { error: true });
  }
}

/** Enable drag-and-drop file upload onto a folder row or agent row. */
export function attachFolderDrop(el: HTMLElement, folderPath: string): void {
  let depth = 0;
  const hasFiles = (e: DragEvent): boolean => Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files"));
  el.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    el.classList.add("drop-target");
  });
  el.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    el.classList.add("drop-target");
  });
  el.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) el.classList.remove("drop-target");
  });
  el.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    depth = 0;
    el.classList.remove("drop-target");
    const files = e.dataTransfer?.files;
    if (files?.length) void uploadFilesToFolder(folderPath, files);
  });
}

/** Move/rename a file within the vault. */
export async function moveFile(path: string): Promise<void> {
  const v = await promptDialog("Move file", `Move ${path} to a new path.`, [{ name: "to", label: "New path", placeholder: path, value: path }], "Move");
  const next = v?.to?.trim();
  if (!next || next === path) return;
  try {
    const s = store.get();
    const wasViewing = s.route.view === "page" && s.route.path === path;
    await api.post("/api/files/move", { from: path, to: next });
    await loadTree();
    if (wasViewing) go({ view: "page", path: next });
    else toast(`Moved to ${next}`);
  } catch (err) { fail(err); }
}

/** Delete a file from the vault folder (pages with history can be brought back for 30 days). */
export async function deleteFile(path: string): Promise<void> {
  if (!(await confirmDialog("Delete this file?", `${path} is deleted from the vault folder. If it has history, you can bring it back for 30 days.`, "Delete", true))) return;
  try {
    const s = store.get();
    const wasViewing = s.route.view === "page" && s.route.path === path;
    const res = await api.post<{ ok: true; version?: number }>("/api/files/delete", { path });
    await loadTree();
    if (wasViewing) go({ view: "today" });
    const name = path.split("/").pop() ?? path;
    const version = res?.version;
    toast(
      `Deleted ${name}`,
      typeof version === "number"
        ? { action: { label: "Undo", run: () => void bringBackPage(path, version) } }
        : undefined,
    );
  } catch (err) { fail(err); }
}

/** Bring back a deleted page at version `n`, open it, and confirm with a toast (ADR 0024). */
export async function bringBackPage(path: string, n: number): Promise<PageData | undefined> {
  try {
    const restored = await api.post<PageData>("/api/file/restore", { path, n });
    store.set({ page: restored, pageError: null, deletedPage: null });
    void loadTree().catch(() => {});
    go({ view: "page", path: restored.path });
    toast("Page brought back");
    return restored;
  } catch (err) {
    fail(err);
    return undefined;
  }
}

/** Restore a kept version of a page and offer a toast Undo back to the version before (ADR 0021). */
export async function restorePageVersion(
  path: string,
  n: number,
  expectHash: string,
  prevN?: number,
): Promise<PageData | undefined> {
  try {
    const restored = await api.post<PageData>("/api/file/restore", {
      path,
      n,
      expect_hash: expectHash,
    });
    const cur = store.get();
    if (cur.route.view === "page" && cur.route.path === path) {
      store.set({ page: restored, pageError: null });
    }
    void loadTree().catch(() => {});
    const undoN = restored.previous_version ?? prevN;
    toast(
      "Page restored",
      undoN !== undefined && restored.hash
        ? {
            action: {
              label: "Undo",
              run: () => {
                const latest = store.get().page;
                const hash = latest?.path === path && latest.hash ? latest.hash : restored.hash!;
                void restorePageVersion(path, undoN, hash);
              },
            },
          }
        : undefined,
    );
    return restored;
  } catch (err) {
    fail(err);
    return undefined;
  }
}

type DiffRow = { kind: "ctx" | "add" | "del"; text: string };

/** Compute a compact line diff comparing `currentText` (now) against `targetText` (version to restore). */
function diffLines(currentText: string, targetText: string): DiffRow[] | null {
  const a = currentText.replace(/\r\n?/g, "\n").split("\n");
  const b = targetText.replace(/\r\n?/g, "\n").split("\n");
  if (a.length * b.length > 400_000) return null;
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const w = m + 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j]
        ? dp[(i + 1) * w + (j + 1)]! + 1
        : Math.max(dp[(i + 1) * w + j]!, dp[i * w + (j + 1)]!);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ kind: "ctx", text: a[i]! });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j]! >= dp[i * w + (j + 1)]!) {
      rows.push({ kind: "del", text: a[i]! });
      i++;
    } else {
      rows.push({ kind: "add", text: b[j]! });
      j++;
    }
  }
  while (i < n) rows.push({ kind: "del", text: a[i++]! });
  while (j < m) rows.push({ kind: "add", text: b[j++]! });
  return rows;
}

/** Open a preview/diff modal for a specific version before deciding whether to restore it. */
async function openVersionPreview(
  path: string,
  version: PageVersion,
  opts: { isDeleted: boolean; canRestore: boolean; onRestore: () => void },
): Promise<void> {
  let detail: PageVersionDetail;
  try {
    detail = await api.get<PageVersionDetail>(`/api/file/version?path=${q(path)}&n=${version.n}`);
  } catch (err) {
    fail(err);
    return;
  }
  const who = roomsEnabled("reading") || roomsEnabled("decisions") ? versionAuthor(detail)
    : detail.author === "external" ? "Outside Peers" : detail.author_name === "you" ? "You" : detail.author_name;
  const canDiff = !detail.deleted && detail.current_content !== null;
  const diffRows = canDiff ? diffLines(detail.current_content!, detail.content) : null;
  let mode: "diff" | "full" = diffRows ? "diff" : "full";

  openModal((close) => {
    const body = h("div", { class: "ver-preview-body" });
    const diffBtn = diffRows
      ? h("button", {
          type: "button",
          class: "chip",
          "aria-pressed": "true",
          onclick: () => { mode = "diff"; redraw(); },
        }, "Changes if restored") as HTMLButtonElement
      : null;
    const fullBtn = h("button", {
      type: "button",
      class: "chip",
      "aria-pressed": mode === "full" ? "true" : "false",
      onclick: () => { mode = "full"; redraw(); },
    }, "Full text") as HTMLButtonElement;

    const redraw = (): void => {
      if (diffBtn) {
        diffBtn.setAttribute("aria-pressed", mode === "diff" ? "true" : "false");
        diffBtn.classList.toggle("on", mode === "diff");
      }
      fullBtn.setAttribute("aria-pressed", mode === "full" ? "true" : "false");
      fullBtn.classList.toggle("on", mode === "full");
      if (mode === "diff" && diffRows) {
        const hasChanges = diffRows.some((r) => r.kind !== "ctx");
        if (!hasChanges) {
          replace(body, h("p", { class: "muted" }, "This version matches the current page."));
          return;
        }
        const pre = h("div", { class: "ver-diff" }, diffRows.map((r) =>
          h("div", { class: ["ver-diff-line", `is-${r.kind}`] },
            h("span", { class: "ver-diff-sign", "aria-hidden": "true" }, r.kind === "add" ? "+" : r.kind === "del" ? "−" : " "),
            h("span", { class: "ver-diff-text" }, r.text || " "))));
        replace(body, pre);
      } else {
        replace(body, h("pre", { class: "ver-preview-text" }, detail.content));
      }
    };
    redraw();

    return h("div", { class: "ver-preview-modal" },
      h("h3", null, `Version ${detail.n} · ${path.split("/").pop()}`),
      h("p", { class: "sub" }, `${who} · ${agoLong(detail.at, Date.now(), "recently")}`),
      diffBtn ? h("div", { class: "ver-preview-tabs", role: "group", "aria-label": "Preview mode" }, diffBtn, fullBtn) : null,
      body,
      h("div", { class: "actions" },
        h("button", { type: "button", class: "btn", onclick: close }, "Close"),
        !opts.isDeleted || opts.canRestore
          ? h("button", {
              type: "button",
              class: "btn primary",
              onclick: () => { close(); opts.onRestore(); },
            }, "Restore this version")
          : null));
  }, { label: `Preview version ${detail.n}` });
}

let closeHistoryMenu: (() => void) | undefined;
let historySeq = 0;

/** Fetch and open the version history menu (or phone sheet) for a living or deleted page (ADR 0021, ADR 0024). */
export async function openPageHistory(
  page: Pick<PageData, "path"> & Partial<Pick<PageData, "hash" | "version">> & { deleted?: boolean },
  anchor?: HTMLElement,
  fallbackRect?: DOMRect,
): Promise<void> {
  const seq = ++historySeq;
  const anchorRect = (anchor?.isConnected ? anchor.getBoundingClientRect() : null) ?? fallbackRect ?? null;
  let versions: PageVersion[];
  let isDeleted = Boolean(page.deleted);
  let canRestore = true;
  try {
    const res = await api.get<PageVersionsResponse>(`/api/file/versions?path=${q(page.path)}`);
    versions = res.versions;
    if (res.deleted) isDeleted = true;
    if (res.can_restore === false) canRestore = false;
  } catch (err) {
    if (seq === historySeq) fail(err);
    return;
  }
  if (seq !== historySeq) return;
  const curRoute = store.get().route;
  if (curRoute.view !== "page" || curRoute.path !== page.path) return;

  closeHistoryMenu?.();
  const sheet = isMobile();
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : (anchor ?? null);
  const scrim = sheet ? h("div", { class: "scrim" }) : null;
  const el = h("div", {
    class: ["menu", "page-ver-menu", sheet && "sheet"],
    role: "dialog",
    "aria-label": "History",
    tabindex: -1,
  });

  const roomsHistory = roomsEnabled("reading");
  if (roomsHistory) {
    if (sheet) el.setAttribute("aria-modal", "true");
    el.append(h("header", { class: "rooms-history-head" },
      h("h2", null, "History"),
      h("button", { type: "button", class: "icon-btn", "aria-label": "Close history", onclick: () => close(true) }, icon("x", 20))));
  }
  if (versions.length === 0) {
    el.appendChild(h("div", { class: "ver-empty" }, "No earlier versions"));
  } else {
    for (const v of versions) {
      if (v.after_delete_at) {
        el.appendChild(
          h("div", { class: "ver-deleted", title: v.after_delete_at }, `Deleted ${agoLong(v.after_delete_at, Date.now(), "recently")}, made again`),
        );
      }
      const verifiedOnly = roomsEnabled("reading") || roomsEnabled("decisions");
      const bot = verifiedOnly ? undefined : botById(v.author);
      const who = verifiedOnly ? versionAuthor(v) : v.author === "external" ? "Outside Peers" : v.author_name === "you" ? "You" : v.author_name;
      const isCurrent = !isDeleted && v.current;
      const row = h("div", { class: "ver-row" },
        h("div", { class: "ver-meta", title: v.at },
          bot ? crew(bot, 22) : null,
          h("span", { class: "ver-author" }, who),
          h("span", { class: "ver-time" }, ago(v.at)),
          isCurrent ? h("span", { class: "tag" }, "Current") : null),
        !isCurrent
          ? h("div", { class: "ver-row-actions" },
              h("button", {
                type: "button",
                class: "btn quiet small",
                dataset: { tap: "extended" },
                onclick: () => {
                  close(false);
                  const doRestore = (): void => {
                    if (isDeleted) {
                      void bringBackPage(page.path, v.n);
                      return;
                    }
                    const latest = store.get().page;
                    const expectHash = latest?.path === page.path && latest.hash ? latest.hash : page.hash;
                    if (!expectHash) return;
                    const prevN = versions.find((x) => x.current)?.n ?? latest?.version ?? page.version;
                    void restorePageVersion(page.path, v.n, expectHash, prevN);
                  };
                  void openVersionPreview(page.path, v, { isDeleted, canRestore, onRestore: doRestore });
                },
              }, "Preview"),
              !isDeleted || canRestore
                ? h("button", {
                    type: "button",
                    class: "btn small",
                    dataset: { tap: "extended" },
                    onclick: () => {
                      close(false);
                      if (isDeleted) {
                        void bringBackPage(page.path, v.n);
                        return;
                      }
                      const latest = store.get().page;
                      const expectHash = latest?.path === page.path && latest.hash ? latest.hash : page.hash;
                      if (!expectHash) return;
                      const prevN = versions.find((x) => x.current)?.n ?? latest?.version ?? page.version;
                      void restorePageVersion(page.path, v.n, expectHash, prevN);
                    },
                  }, "Restore")
                : null)
          : null);
      el.appendChild(row);
    }
    if (!isDeleted && versions.length === 1 && versions[0]!.current) {
      el.appendChild(h("div", { class: "ver-empty" }, "No earlier versions"));
    }
  }

  if (scrim) document.body.appendChild(scrim);
  document.body.appendChild(el);
  if (!sheet) {
    const r = anchor?.isConnected
      ? anchor.getBoundingClientRect()
      : anchorRect ?? { left: window.innerWidth - 380, right: window.innerWidth - 16, top: 12, bottom: 56, width: 0, height: 0 };
    const box = el.getBoundingClientRect();
    if (!placeOverlayInDuo(el, {
      x: isDeleted ? r.left : r.right - el.offsetWidth,
      y: r.bottom + 4,
      anchorX: r.left + r.width / 2,
      anchorY: r.top + r.height / 2,
    })) {
      const pos = clampOverlayToDuo(
        { x: isDeleted ? r.left : r.right - box.width, y: r.bottom + 4, w: r.width, h: 0 },
        box.width,
        box.height,
      );
      el.style.left = `${pos.left}px`;
      el.style.top = `${pos.top}px`;
    }
  }

  let closed = false;
  const stopOutside = sheet ? undefined : onOutside(el, () => close(true));
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (roomsHistory && sheet && e.key === "Tab") {
      const list = [...el.querySelectorAll<HTMLButtonElement>("button:enabled")];
      const last = list.at(-1);
      const first = list[0];
      if (!first || !last) return;
      if (document.activeElement === (e.shiftKey ? first : last) || !el.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
  };
  const onHash = (): void => close(false);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("hashchange", onHash);
  if (scrim) scrim.addEventListener("click", () => close(true));

  function close(restoreFocus: boolean): void {
    if (closed) return;
    closed = true;
    stopOutside?.();
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("hashchange", onHash);
    scrim?.remove();
    el.remove();
    closeHistoryMenu = undefined;
    if (restoreFocus && previous?.isConnected) previous.focus();
  }

  closeHistoryMenu = () => close(false);
  const firstBtn = el.querySelector<HTMLButtonElement>("button");
  (firstBtn ?? el).focus();
}

const roomsChangeHooks: ChangeHooks = {
  openHistory: (page) => void openPageHistory(page),
  previewRestore: (path, version, onRestore) => void openVersionPreview(path, version, { isDeleted: false, canRestore: true, onRestore }),
  restore: restorePageVersion,
};

/**
 * Rooms reading: review how `path` changed since the text whose hash is `fromHash` (a Home
 * receipt keeps it). Rechecks this viewer's access, compares the retained version with the
 * current text (before → after, with time, recorded author and the exact passage), and offers
 * Open note, an anchored comment and History. A missing comparison falls back to History.
 * Restore is a separate, previewed action checked against the reviewed hash.
 */
export async function openRoomsChange(path: string, fromHash?: string): Promise<void> {
  if (!roomsEnabled("reading")) {
    go({ view: "page", path });
    return;
  }
  // Without a retained hash there is nothing to compare: reviewChange falls back to History.
  await reviewChange(path, fromHash ? { hash: fromHash } : {}, roomsChangeHooks);
}

/** Rooms reading: review the change since kept version `n` (the page's "what changed" base). */
export async function openRoomsChangeSince(path: string, n: number): Promise<void> {
  await reviewChange(path, { n }, roomsChangeHooks);
}

/** Open the Vault / Settings menu anchored to a trigger button. */
export function openVaultMenu(btn: HTMLElement): void {
  const s = store.get();
  const openSettings = (): void => {
    go({ view: "settings" });
  };
  const items: MenuItem[] = [
    ...(s.user ? [{ label: `Signed in as ${s.user.name}`, run: openSettings }, "divider" as const] : []),
    { label: "All tasks", icon: "tasks", run: () => go({ view: "tasks" }) },
    { label: "Settings", icon: "settings", run: openSettings },
    "divider",
    { label: "Theme: system", icon: s.theme === "system" ? "check" : undefined, run: () => setTheme("system") },
    { label: "Theme: day", icon: s.theme === "day" ? "check" : undefined, run: () => setTheme("day") },
    { label: "Theme: night", icon: s.theme === "night" ? "check" : undefined, run: () => setTheme("night") },
    ...(s.duoPreference !== "auto" || s.duo.source === "override"
      ? ["divider" as const, { label: "Duo view: Auto", icon: "refresh", run: () => setDuoPreference("auto") }]
      : []),
    "divider",
    { label: "Pair a device", run: openSettings },
    ...(s.demo ? [{ label: "Set up agents", run: openSettings }] : []),
  ];
  const r = btn.getBoundingClientRect();
  openMenu(items, { x: r.left, y: r.bottom + 4, anchorX: r.left + r.width / 2, anchorY: r.top + r.height / 2 });
}

function compactDividers(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const item of items) {
    if (item === "divider") {
      if (out.length > 0 && out[out.length - 1] !== "divider") out.push(item);
    } else {
      out.push(item);
    }
  }
  if (out[out.length - 1] === "divider") out.pop();
  return out;
}

function spaceActionItem(bot: BotStatus): MenuItem | null {
  if (bot.space) {
    return {
      label: "Open space",
      icon: "app",
      run: () => {
        selectBot(bot.id);
        go({ view: "page", path: bot.space!.entry });
      },
    };
  }
  if (bot.kind !== "vault" && !bot.archived) {
    return {
      label: "Give this agent a space",
      icon: "sparkle",
      run: () => { void giveSpace(bot.id); },
    };
  }
  return null;
}

function destinationItem(bot: BotStatus): MenuItem | null {
  if (bot.space) return spaceActionItem(bot);
  if (bot.front) {
    return {
      label: "Open front page",
      icon: "file",
      run: () => {
        selectBot(bot.id);
        go({ view: "page", path: bot.front! });
      },
    };
  }
  if (bot.kind === "page" && bot.path) {
    return {
      label: "Open page",
      icon: "file",
      run: () => {
        selectBot(bot.id);
        go({ view: "page", path: bot.path });
      },
    };
  }
  return null;
}

function agentLifecycleItems(bot: BotStatus): MenuItem[] {
  const s = store.get();
  if (s.user?.role === "member") return [];
  return [
    ...(bot.path && s.archive && !bot.archived
      ? [{ label: `Move to ${s.archive}`, icon: "archive", run: () => void archiveFolder(bot.path) }]
      : []),
    ...(bot.path && bot.archived
      ? [{ label: "Restore", icon: "restore", run: () => void restoreFolder(bot.path) }]
      : []),
    ...(bot.kind !== "vault"
      ? [{ label: "Remove agent", icon: "x", run: () => void removeAgent(bot.id, bot.name) }]
      : []),
  ];
}

export type AgentMenuOptions = {
  context: "list" | "chat";
  inFilesTree?: boolean;
  openConvId?: string;
  keepLive?: boolean;
  onHideChat?: () => void;
  onNewConversation?: () => void;
  onTogglePin?: () => void;
};

/** Build consistent agent menu items for Agents list, Files folder rows, and Chat headers. */
export function buildAgentMenuItems(bot: BotStatus, opts: AgentMenuOptions): MenuItem[] {
  const s = store.get();
  const dest = destinationItem(bot);
  const inChat = roomsEnabled("team") && opts.context === "chat";
  const thread = inChat && opts.openConvId && s.conversation?.thread.id === opts.openConvId
    && s.conversation.thread.bot_id === bot.id ? s.conversation.thread : undefined;
  const needsSeparateSpaceItem = !bot.space && bot.kind !== "vault" && !bot.archived;
  const items: MenuItem[] = [
    ...(inChat && opts.onTogglePin
      ? [{ label: s.companionPinned ? "Unpin companion" : "Pin companion", icon: "pin", run: opts.onTogglePin }, "divider" as const]
      : []),
    ...(opts.context === "chat" && opts.onNewConversation
      ? [{ label: "New conversation", icon: "plus", run: opts.onNewConversation }, "divider" as const]
      : []),
    ...(opts.context === "list"
      ? [{ label: `Chat with ${bot.name}`, icon: "comment", run: () => { selectBot(bot.id, { pin: true }); showChat(); } }]
      : []),
    ...(dest ? [dest] : []),
    ...(!opts.inFilesTree && bot.kind === "folder" && bot.path
      ? [{ label: "Browse files", icon: "folder", run: () => revealInFiles(bot.path, true) }]
      : []),
    ...(needsSeparateSpaceItem ? [spaceActionItem(bot)!] : []),
    "divider",
    ...(inChat && thread?.state === "working"
      ? [{ label: "Stop this conversation", icon: "pause", run: () => {
          void import("./rooms-team.ts").then(({ stopConversationThread }) => stopConversationThread(thread.id, bot)).catch(fail);
        } }]
      : bot.state === "working" && inChat ? []
      : bot.state === "working" ? [{ label: "Stop", icon: "pause", run: () => void stopBot(bot) }]
      : [{ label: "Run now", icon: "play", run: () => void runBotNow(bot) }]),
    ...(bot.kind === "folder" && bot.path
      ? [{ label: "New page…", icon: "plus", run: () => void newPage(bot.id, bot.path) }]
      : []),
    ...(bot.kind === "folder" && bot.path
      ? [{ label: "Upload files…", icon: "upload", run: () => void uploadFilesToFolder(bot.path) }]
      : []),
    ...(bot.kind === "vault"
      ? [{ label: "Upload files…", icon: "upload", run: () => void uploadFilesToFolder("") }]
      : []),
    ...(opts.context === "list" && bot.kind === "folder" && bot.path
      ? [{ label: "New folder…", icon: "folder", run: () => void newFolder(bot.path) }]
      : []),
    ...(opts.context === "chat"
      ? [{ label: "Keep this agent while I browse", icon: s.pinned ? "check" : undefined, run: () => store.set({ pinned: !store.get().pinned }) }]
      : []),
    "divider",
    { label: "Agent settings", icon: "sliders", run: () => go({ view: "bot", id: bot.id }) },
    ...(opts.context === "chat" && s.t3Available && opts.openConvId && (!s.user || s.user.role === "owner")
      ? ["divider" as const, { label: "Open this conversation in T3", icon: "external", run: () => void openInT3(opts.openConvId) }]
      : []),
    ...(opts.context === "chat" && !isMobile() && !opts.keepLive && opts.onHideChat
      ? [{ label: "Hide chat", icon: "sidebarRight", run: () => opts.onHideChat!() }]
      : []),
    ...agentLifecycleItems(bot),
  ];
  return compactDividers(items);
}

/** Open the Chat header menu for an agent. */
export function openChatMenu(
  btn: HTMLElement,
  bot: BotStatus,
  opts: { openConvId?: string; keepLive: boolean; onHideChat: () => void; onNewConversation?: () => void; onTogglePin?: () => void },
): void {
  const r = btn.getBoundingClientRect();
  openMenu(buildAgentMenuItems(bot, { context: "chat", ...opts }), {
    x: r.left,
    y: r.bottom + 4,
    anchorX: r.left + r.width / 2,
    anchorY: r.top + r.height / 2,
  });
}

export type PageMenuOptions = {
  context: "file-row" | "page";
  page?: PageData | null;
  directBotId?: string;
  inFilesTree?: boolean;
  anchor?: HTMLElement;
  anchorRect?: DOMRect;
};

/** Build consistent page/file menu items for Files rows and open Page/Rail headers. */
export function buildPageMenuItems(path: string, opts: PageMenuOptions): MenuItem[] {
  const s = store.get();
  const directBot = botById(opts.directBotId ?? s.owners[path]);
  const ownerId = opts.page?.owner ?? directBot?.id ?? ownerOfPath(path, s.owners, s.bots);
  const owner = botById(ownerId);
  const draftCount = opts.page ? s.notes.filter((n) => n.path === path && n.status === "draft").length : 0;
  const hasDrafts = draftCount > 0;
  const isApp = opts.page?.kind === "app";

  const tasksOwner = roomsEnabled("tasks") && opts.context === "page" && opts.page
    ? scopedTasksOwner(owner)
    : null;
  const agentSection: MenuItem[] = [];
  const pin = pinAction(path);
  if (pin) agentSection.push({ label: pin.label, icon: pin.icon, run: pin.run });
  if (owner) {
    agentSection.push(
      { label: `Chat with ${owner.name}`, icon: "comment", run: () => { selectBot(owner.id, { pin: true }); showChat(); } },
      ...(tasksOwner
        ? [{ label: scopedTasksMenuLabel(tasksOwner.name), icon: "roomsTasks", run: () => go({ view: "tasks", bot: tasksOwner.id }) }]
        : []),
      { label: "Agent settings", icon: "sliders", run: () => go({ view: "bot", id: owner.id }) },
    );
  }
  if (directBot) {
    const sp = spaceActionItem(directBot);
    if (sp) agentSection.push(sp);
    agentSection.push(
      directBot.state === "working"
        ? { label: "Stop", icon: "pause", run: () => void stopBot(directBot) }
        : { label: "Run now", icon: "play", run: () => void runBotNow(directBot) },
      ...agentLifecycleItems(directBot),
    );
  } else if (s.user?.role !== "member" && NOTE_EXT.test(path)) {
    agentSection.push({ label: "Give this page an agent", icon: "bot", run: () => void addAgent(path) });
  }

  const pageOps: MenuItem[] = [];
  if (opts.context === "page" && opts.page) {
    const spec = currentPageHeader(s);
    const isSpace = isApp && levelFor(s.route, opts.page, s.bots)?.level === "space";
    const spaceControlsInMore = isSpace && !spec.spaceStateInSubline && (s.duo.mode === "closed-portrait" || s.duo.mode === "closed-landscape");
    const spaceMarking = isSpace && s.space?.path === opts.page.path && s.space.spaceTools && isCommenting(s);
    const phoneComments = isPhoneTabMode(s) && pageComments(s).all.length > 0;
    const openCount = phoneComments ? openCommentCount(s) : 0;
    if (spaceControlsInMore || spaceMarking) {
      const verItem = spaceVersionMenuItem(opts.page, opts.anchor, opts.anchorRect);
      if (verItem) pageOps.push(verItem);
    }
    if (phoneComments) {
      const header = opts.anchor?.closest("header.page-head");
      pageOps.push({
        label: openCount > 0 ? `Comments (${openCount})` : "Comments",
        icon: "comment",
        run: () => openPhonePageChat(
          () => opts.anchor?.isConnected ? opts.anchor : header?.querySelector<HTMLElement>('button[aria-label="More"]') ?? null,
          "comments",
        ),
      });
    }
    if (spaceControlsInMore || ((s.duo.coverRail !== "none" || s.duo.mode === "closed-landscape") && canMarkCurrentPage(s))) {
      const comment = commentButton("menu");
      comment.update(s);
      pageOps.push({ label: comment.button.title, control: comment.button });
    }
    if (s.duo.mode === "closed-landscape" && isCommenting(s)) {
      pageOps.push(...markToolsFor(s).map(({ tool, icon, label }) => ({
        label, icon, checked: s.tool === tool, run: () => store.set({ tool }),
      })));
    }
    const head = opts.anchor?.closest<HTMLElement>("header.page-head")
      ?? document.querySelector<HTMLElement>("header.page-head");
    const deckBar = s.duo.mode === "folded-l"
      ? document.querySelector<HTMLElement>(".duo-deck-bar:not(.hidden)")
      : null;
    const hasRowNoteTools = spec.rightEnd.comment;
    const rowDiscardGone = s.duo.mode === "folded-l"
      ? (!deckBar || deckBar.dataset.deckGive === "6" || !deckBar.querySelector(".deck-discard"))
      : (!hasRowNoteTools || head?.dataset.giveRight === "6" || head?.dataset.give === "6");
    if ((!isApp || isSpace) && hasDrafts && rowDiscardGone) {
      const tray = commentTray("menu");
      tray.update(s);
      const discard = tray.discard!;
      pageOps.push({ label: discard.title, control: discard });
    }
    if (isApp) pageOps.push({ label: "Permissions…", icon: "eye", run: () => showAppPermissions(opts.page!) });
  }
  if (opts.context === "page" || opts.inFilesTree === false) {
    pageOps.push({ label: "Reveal in Files", icon: "folder", run: () => revealInFiles(path, false) });
  }
  if (opts.context === "page" && opts.page && (opts.page.kind === "page" || opts.page.kind === "text") && opts.page.content !== undefined) {
    if (!opts.page.readonly && !opts.page.source) {
      pageOps.push({
        label: s.editingPage ? "Exit edit mode" : "Edit page",
        icon: "edit",
        run: () => store.set({ editingPage: !store.get().editingPage, showSource: false, tool: "read" }),
      });
    }
    pageOps.push({
      label: s.showSource ? "Show rendered page" : "View source",
      icon: "code",
      run: () => store.set({ showSource: !store.get().showSource, editingPage: false, tool: "read" }),
    });
  }
  if (opts.context === "page" && opts.page && !opts.page.readonly && opts.page.version !== undefined) {
    const targetPage = opts.page;
    pageOps.push({
      label: "History",
      icon: "history",
      run: () => void openPageHistory(targetPage, opts.anchor, opts.anchorRect),
    });
  }
  pageOps.push(
    {
      label: "Copy path",
      icon: "copy",
      run: () => {
        void navigator.clipboard?.writeText(path).then(() => toast("Path copied"), () => toast("Could not copy path", { error: true }));
      },
    },
    {
      label: "Copy link",
      icon: "link",
      run: () => {
        const url = `${location.origin}/#/p/${encodeRoutePath(path)}`;
        void navigator.clipboard?.writeText(url).then(() => toast("Link copied"), () => toast("Could not copy link", { error: true }));
      },
    },
    { label: "Open the file in a new tab", icon: "external", run: () => window.open(rawUrl(path), "_blank", "noopener") },
  );
  if (opts.context === "page" && opts.page) {
    pageOps.push({
      label: "Reload",
      icon: "refresh",
      run: () => { if (isApp) reloadApp(); else void refreshPage(); },
    });
  }

  const fileMutations: MenuItem[] = !isApp
    ? [
        "divider",
        { label: "Move to…", icon: "external", run: () => void moveFile(path) },
        { label: "Delete", icon: "trash", danger: true, run: () => void deleteFile(path) },
      ]
    : [];

  const staleItem = opts.context === "page" && opts.page
    ? staleSpaceUpdateItem(opts.page, s.space?.path === opts.page.path && s.space.spaceTools && isCommenting(s)) : null;

  return compactDividers([
    ...(staleItem ? [staleItem, "divider" as const] : []),
    ...(opts.context === "file-row" ? [{ label: "Open", icon: "file", run: () => go({ view: "page", path }) }, "divider" as const] : []),
    ...agentSection,
    "divider",
    ...pageOps,
    ...fileMutations,
  ]);
}

/** Open the context menu for the currently displayed page (page header or Cover Rail More button). */
export function openCurrentPageMenu(btn: HTMLElement): void {
  const s = store.get();
  if (s.route.view !== "page" || !s.page) return;
  const r = btn.getBoundingClientRect();
  openMenu(buildPageMenuItems(s.page.path, { context: "page", page: s.page, anchor: btn, anchorRect: r }), {
    x: r.right - 190,
    y: r.bottom + 4,
    anchorX: r.left + r.width / 2,
    anchorY: r.top + r.height / 2,
  });
}

/** Open the menu for a file row in the Files tree. */
export function openFileMenu(n: TreeNode, botId: string | undefined, at: MenuAnchor): void {
  openMenu(buildPageMenuItems(n.path, { context: "file-row", directBotId: botId }), at);
}

/** Open the menu for a folder row in the Files tree. */
export function openFolderMenu(
  n: TreeNode,
  botId: string | undefined,
  at: MenuAnchor,
  opts: { inFilesTree?: boolean } = {},
): void {
  const bot = botById(botId);
  if (bot) {
    openMenu(buildAgentMenuItems(bot, { context: "list", inFilesTree: opts.inFilesTree ?? true }), at);
    return;
  }
  openMenu([
    { label: "Upload files…", icon: "upload", run: () => void uploadFilesToFolder(n.path) },
    { label: "New folder…", icon: "folder", run: () => void newFolder(n.path) },
    ...(store.get().user?.role === "member" ? [] : [
      "divider" as const,
      { label: "Give this folder an agent", icon: "bot", run: () => void addAgent(n.path) },
    ]),
  ], at);
}

/** Open the menu for an agent row or tree path across Agents and Files. */
export function openNodeMenu(
  path: string,
  botId: string | undefined,
  at: MenuAnchor,
  opts: { inFilesTree?: boolean } = {},
): void {
  const bot = botById(botId);
  if (bot) {
    if (!path) {
      openMenu(buildAgentMenuItems(bot, { context: "list", inFilesTree: false }), at);
      return;
    }
    if (bot.kind === "page") {
      openMenu(buildPageMenuItems(path, { context: "file-row", directBotId: bot.id, inFilesTree: opts.inFilesTree }), at);
      return;
    }
    openMenu(buildAgentMenuItems(bot, { context: "list", inFilesTree: opts.inFilesTree ?? false }), at);
    return;
  }
  const found = findTreeNode(store.get().tree, path);
  if (found) {
    if (found.type === "dir") openFolderMenu(found, botId, at, opts);
    else openFileMenu(found, botId, at);
    return;
  }
  openFolderMenu({ name: path.split("/").pop() || "Vault", path, type: "dir" }, botId, at, opts);
}
