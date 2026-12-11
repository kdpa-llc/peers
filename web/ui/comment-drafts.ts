/** Each unsaved edit has one durable slot until it reaches the server or the owner discards it. */
import { api, ApiError, newKey } from "../lib/api.ts";
import { COMMENT_REMOVAL_LIFETIME, commentRemovalExpired, commentSaveMessage, commentTextStamp, isRemovedComment, outcomeForCommentSave, readCommentEdit, recoveredCommentKey, type CommentDraft, type CommentEdit } from "../lib/comment-journal.ts";
import { fetchPageComments, store, toast } from "../state.ts";
import type { Note } from "../types.ts";

export type { CommentDraft } from "../lib/comment-journal.ts";

const entries = new Map<string, { edit: CommentEdit; raw?: string }>();
const writes = new Map<string, Promise<void>>();
const forks = new Map<string, string>();
const expirationTimers = new Map<string, number>();
const listeners = new Set<() => void>();
const deadline = { timeoutMs: 8_000 };
const editor = newKey("editor");

export function activeCommentPath(): string | undefined {
  const { route, page } = store.get();
  return route.view === "page" && route.path === page?.path ? page.path : undefined;
}

export function draftScope(): string {
  const { vault, user } = store.get();
  return `peers.comment-draft.${vault?.id ?? ""}.${user?.id ?? ""}.`;
}

export function onCommentDraftsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

function read(key: string): CommentEdit | undefined {
  const cached = entries.get(key);
  try {
    const raw = cached && cached.raw === undefined ? undefined : localStorage.getItem(key);
    const edit = cached?.raw === raw ? cached?.edit : raw ? readCommentEdit(raw) : undefined;
    if (edit && commentRemovalExpired(edit, Date.now())) {
      forget(key);
      return undefined;
    }
    if (edit?.drop && edit.expiresAt === undefined) {
      // Bound records written by the older shell once this shell sees them.
      const dated = { ...edit, expiresAt: Date.now() + COMMENT_REMOVAL_LIFETIME };
      put(key, dated);
      return dated;
    }
    if (edit) {
      entries.set(key, { edit, raw: raw ?? undefined });
      if (!expirationTimers.has(key)) scheduleExpiration(key, edit);
    }
    else {
      entries.delete(key);
      if (typeof raw === "string") localStorage.removeItem(key);
    }
    return edit;
  } catch {
    if (cached && commentRemovalExpired(cached.edit, Date.now())) {
      forget(key);
      return undefined;
    }
    return cached?.edit;
  }
}

function put(key: string, edit: CommentEdit): void {
  const raw = JSON.stringify(edit);
  try {
    localStorage.setItem(key, raw);
    entries.set(key, { edit, raw });
  } catch {
    entries.set(key, { edit });
  }
  scheduleExpiration(key, edit);
}

function forget(key: string): void {
  clearTimeout(expirationTimers.get(key));
  expirationTimers.delete(key);
  entries.delete(key);
  try { localStorage.removeItem(key); } catch { /* storage is unavailable */ }
}

function scheduleExpiration(key: string, edit: CommentEdit): void {
  clearTimeout(expirationTimers.get(key));
  expirationTimers.delete(key);
  if (!edit.drop || edit.expiresAt === undefined) return;
  expirationTimers.set(key, window.setTimeout(() => {
    expirationTimers.delete(key);
    read(key);
  }, Math.max(0, edit.expiresAt - Date.now())));
}

function pendingKeys(scope: string): string[] {
  const keys = new Set(entries.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(scope)) keys.add(key);
    }
  } catch { /* use the in-memory copy */ }
  return [...keys].filter((key) => key.startsWith(scope));
}

export function currentCommentKey(scope: string, clientKey: string): string {
  let key = clientKey;
  for (let next = forks.get(scope + key); next; next = forks.get(scope + key)) key = next;
  return key;
}

export function selectCommentKey(scope: string, clientKey: string): void {
  forks.delete(scope + clientKey);
}

function slotFor(scope: string, clientKey: string): string {
  const own = commentEditSlot(scope, clientKey);
  if (read(own)) return own;
  const key = scope + clientKey;
  if (read(key)) return key;
  return pendingKeys(scope).find((slot) => read(slot)?.draft.client_key === clientKey) ?? key;
}

export function commentEditSlot(scope: string, clientKey: string): string {
  return `${scope}${clientKey}.${editor}`;
}

export function commentEditInSlot(key: string): CommentEdit | undefined {
  const edit = read(key);
  return edit?.drop ? undefined : edit;
}

export function pendingCommentDrafts(path: string): CommentDraft[] {
  return pendingKeys(draftScope()).flatMap((key) => {
    const edit = read(key);
    return edit && !edit.drop && edit.draft.path === path ? [edit.draft] : [];
  });
}

export function commentSaveError(draft: CommentDraft): string | undefined {
  return read(slotFor(draftScope(), draft.client_key))?.error;
}

export function failedCommentEdits(): { key: string; edit: CommentEdit }[] {
  return pendingKeys(draftScope()).flatMap((key) => {
    const edit = read(key);
    return edit?.error && !edit.drop ? [{ key, edit }] : [];
  });
}

/** Failed local edits keep their target even before the server has an annotation ID. */
export function commentNotesAt(path: string, notes: Note[]): Note[] {
  const server = visibleCommentNotes(notes).filter((note) => note.path === path);
  const unsaved = pendingKeys(draftScope()).flatMap((key) => {
    const edit = read(key);
    return edit && !edit.drop && (edit.error || edit.restoreAfter || edit.redo) && edit.draft.path === path ? [edit] : [];
  });
  for (const { draft, error, annotationId } of unsaved) {
    const index = server.findIndex((note) => note.client_key === draft.client_key);
    const prior = server[index];
    const note: Note = {
      ...prior, ...draft, annotation_id: prior?.annotation_id ?? annotationId ?? "", tool: draft.tool ?? prior?.tool ?? "select",
      user_id: prior?.user_id ?? store.get().user?.id,
      created_at: prior?.created_at ?? "", status: "draft", reason: error ? `Unsaved comment. ${commentSaveMessage(error)}` : null,
    };
    if (index >= 0) server.splice(index, 1, note);
    else server.push(note);
  }
  return server;
}

export function discardFailedCommentEdit(key: string): void {
  const edit = read(key);
  if (edit && !edit.drop) void removeCommentDraft(edit.draft, edit.annotationId, false, key);
}

export function stageCommentDraft(scope: string, edit: CommentEdit, slot?: string): string {
  let clientKey = currentCommentKey(scope, edit.draft.client_key);
  let key = slot ?? commentEditSlot(scope, edit.draft.client_key);
  const before = read(key);
  if (before?.drop) {
    // A new instruction from another tab must not overwrite a waiting removal.
    const next = newKey("note");
    forks.set(scope + clientKey, next);
    clientKey = next;
    key = commentEditSlot(scope, next);
  }
  put(key, {
    ...edit, draft: { ...edit.draft, client_key: clientKey },
    baseInstruction: before?.drop ? "" : before?.baseInstruction ?? edit.baseInstruction,
    annotationId: before?.drop ? undefined : edit.annotationId ?? before?.annotationId,
    attempted: before?.drop ? undefined : before?.attempted,
    restoreAfter: before?.drop ? undefined : before?.restoreAfter ?? edit.restoreAfter,
    redo: before?.drop ? undefined : before?.redo ?? edit.redo,
  });
  if (before?.error || (!before && (edit.restoreAfter || edit.redo))) notify();
  return key;
}

export function commentWasRemoved(scope: string, clientKey: string): boolean {
  return pendingKeys(scope).some((key) => {
    const edit = read(key);
    return edit?.drop && edit.draft.client_key === clientKey;
  });
}

export function removeCommentDraft(draft: CommentDraft, annotationId?: string, eraseFinal = false, slot?: string): Promise<void> {
  const scope = draftScope();
  const clientKey = currentCommentKey(scope, draft.client_key);
  const own = commentEditSlot(scope, draft.client_key);
  const key = slot ?? (read(own) ? own : scope + clientKey);
  const edit = read(key);
  const id = annotationId || edit?.annotationId;
  const attempted = edit?.attempted;
  put(key, { draft: { path: draft.path, client_key: clientKey }, drop: true, annotationId: id, attempted, eraseFinal,
    expiresAt: edit?.expiresAt ?? Date.now() + COMMENT_REMOVAL_LIFETIME });
  reflectDraft(draft.path, clientKey);
  notify();
  return flushCommentDraft(key, scope);
}

export function visibleCommentNotes(notes: Note[]): Note[] {
  const pending = pendingKeys(draftScope()).map(read).filter((edit) => edit?.drop || edit?.error);
  if (!pending.length) return notes;
  return notes.filter((note) => !pending.some((edit) => {
    if (!edit) return false;
    if (edit.drop) return isRemovedComment(edit, note);
    return edit.draft.client_key === note.client_key && edit.draft.path === note.path
      && (note.status === "draft" || note.status === "unresolved");
  }));
}

function hideUnavailableNotes(): void {
  const { notes } = store.get();
  const visible = visibleCommentNotes(notes);
  if (visible.length !== notes.length) store.set({ notes: visible });
}

export function reconcileCommentRemovals(path: string, status: Note["status"]): void {
  if (status === "done") return;
  const scope = draftScope();
  for (const key of pendingKeys(scope)) {
    const edit = read(key);
    if (edit?.drop && edit.draft.path === path) {
      const write = writes.get(key);
      if (write) void write.then(() => { if (read(key)?.drop) void flushCommentDraft(key, scope); });
      else void flushCommentDraft(key, scope);
    }
  }
}

function reflectDraft(path: string, key: string, saved?: Note): void {
  if (activeCommentPath() !== path) return;
  const { notes } = store.get();
  const index = notes.findIndex((note) => note.client_key === key);
  const next = [...notes];
  if (index >= 0) next.splice(index, 1, ...(saved ? [saved] : []));
  else if (saved) next.push(saved);
  store.set({ notes: next });
}

function isEditable(note: Note): boolean {
  return note.status === "draft" || note.status === "unresolved";
}

async function saveCommentEdit(edit: CommentEdit): Promise<{ saved: Note; conflict?: boolean }> {
  const { draft } = edit;
  let base = edit.baseInstruction;
  if (draft.instruction !== undefined && base === undefined) {
    // Older device entries did not record their starting text. Keep unfamiliar text separately.
    const { notes } = await fetchPageComments(draft.path);
    const existing = notes.find((note) => note.client_key === draft.client_key);
    if (existing && existing.instruction !== draft.instruction) return { saved: existing, conflict: isEditable(existing) };
    base = existing?.instruction ?? "";
  }
  try {
    return { saved: await api.post<Note>("/api/annotations", {
      ...draft, base_instruction: base, redo: edit.redo, restore_after: edit.restoreAfter,
    }, deadline) };
  } catch (err) {
    const note = err instanceof ApiError && err.status === 409 ? (err.body as { note?: Note } | undefined)?.note : undefined;
    if (!note || note.client_key !== draft.client_key || note.path !== draft.path) throw err;
    // A retry can meet its own earlier write whose acknowledgement was lost.
    return { saved: note, conflict: (note.instruction ?? "") !== (draft.instruction ?? "") };
  }
}

export function flushCommentDraft(key: string, scope: string, seen?: Note[]): Promise<void> {
  const prior = writes.get(key);
  if (prior) return prior;
  const write = (async () => {
    let edit = read(key);
    while (edit && scope === draftScope() && !store.get().needsPairing) {
      const { draft, drop } = edit;
      try {
        if (drop) {
          if (!edit.annotationId && !edit.attempted?.length) {
            forget(key);
            return;
          }
          const notes = seen ?? (await fetchPageComments(draft.path)).notes;
          seen = undefined;
          let lateWrite = false;
          let refused: Note | undefined;
          for (const note of notes) {
            if (scope !== draftScope()) return;
            if (isRemovedComment(edit, note)) {
              lateWrite ||= edit.settled === true;
              const outcome = await api.del<{ removed: boolean }>(`/api/annotations/${note.annotation_id}`, deadline);
              if (!outcome.removed) {
                refused = (await fetchPageComments(draft.path)).notes.find((item) => item.annotation_id === note.annotation_id);
              }
            }
          }
          if (read(key) === edit) {
            if (edit.attempted?.length && !lateWrite) put(key, { ...edit, settled: true, error: undefined });
            else forget(key);
            if (refused) reflectDraft(draft.path, draft.client_key, refused);
            return;
          }
          edit = read(key);
          continue;
        }
        if (!navigator.onLine) throw new Error("You’re offline");
        if (edit.restoreAfter) {
          const originalKey = edit.restoreAfter;
          const pendingRemoval = pendingKeys(scope).find((slot) => {
            const item = read(slot);
            return item?.drop && item.draft.client_key === originalKey && !item.settled;
          });
          if (pendingRemoval) await flushCommentDraft(pendingRemoval, scope);
          if (scope !== draftScope()) return;
          if (read(key) !== edit) {
            edit = read(key);
            continue;
          }
        }
        const stamp = commentTextStamp(draft.instruction);
        edit = { ...edit, attempted: [...new Set([...(edit.attempted ?? []), stamp])] };
        put(key, edit);
        const { saved, conflict } = await saveCommentEdit(edit);
        const latest = read(key);
        if (scope !== draftScope()) return;
        if (latest?.drop) {
          edit = { ...latest, annotationId: saved.status === "draft" ? saved.annotation_id : latest.annotationId,
            attempted: latest.attempted?.filter((item) => item !== stamp) };
          put(key, edit);
          continue;
        }
        if (latest && latest.draft.client_key !== draft.client_key) {
          forks.set(scope + draft.client_key, latest.draft.client_key);
          edit = latest;
          continue;
        }
        if (latest && (!(latest.redo || latest.restoreAfter) || latest.draft.instruction !== latest.baseInstruction)
          && (conflict && latest.draft.instruction !== saved.instruction || outcomeForCommentSave(latest, saved) === "new-draft")) {
          // Keep the new key in the same slot before posting it. A reload retries that key.
          const clientKey = recoveredCommentKey(latest);
          forks.set(scope + draft.client_key, clientKey);
          edit = { draft: { ...latest.draft, client_key: clientKey }, baseInstruction: "" };
          put(key, edit);
          reflectDraft(draft.path, draft.client_key, saved);
          toast(conflict ? "That comment was changed elsewhere. Your text is a separate draft."
            : "That comment was already sent. Your new text is a separate draft.");
          notify();
          continue;
        }
        if (read(key) === edit) {
          forget(key);
          reflectDraft(draft.path, draft.client_key, saved);
          if (edit.error || edit.restoreAfter || edit.redo) notify();
          return;
        }
        edit = latest;
        if (edit && isEditable(saved)) {
          edit = { ...edit, baseInstruction: saved.instruction ?? "", annotationId: saved.annotation_id };
          put(key, edit);
        }
      } catch (err) {
        const latest = read(key);
        if (scope === draftScope() && latest && latest === edit) {
          put(key, { ...latest, error: err instanceof Error ? err.message : String(err) });
          hideUnavailableNotes();
          notify();
          return;
        }
        edit = latest;
      }
    }
  })().finally(() => writes.delete(key));
  writes.set(key, write);
  return write;
}

export async function flushPageComments(path?: string, retryFailures = false): Promise<void> {
  const scope = draftScope();
  const keys = pendingKeys(scope).filter((key) => {
    const edit = read(key);
    return edit && !edit.settled && (!path || edit.draft.path === path) && (retryFailures || !edit.error);
  });
  await Promise.all(keys.map(async (key) => {
    const alreadyWriting = writes.has(key);
    await flushCommentDraft(key, scope);
    // Reconnection can arrive while the previous network's request is still failing.
    if (alreadyWriting && retryFailures && navigator.onLine && read(key)?.error) await flushCommentDraft(key, scope);
  }));
}

export function resumeCommentDrafts(): void {
  const { vault, user, needsPairing } = store.get();
  if (!vault || !user || needsPairing) return;
  void flushPageComments(undefined, true);
}

window.addEventListener("online", resumeCommentDrafts);
store.on(["connection"], (s) => { if (s.connection === "live") resumeCommentDrafts(); });
window.addEventListener("storage", (event) => {
  if (event.key?.startsWith(draftScope())) {
    hideUnavailableNotes();
    notify();
  }
});
store.on(["notes"], ({ notes }) => {
  const scope = draftScope();
  for (const key of pendingKeys(scope)) {
    const edit = read(key);
    if (edit?.drop && !writes.has(key) && notes.some((note) => isRemovedComment(edit, note))) {
      void flushCommentDraft(key, scope, notes);
    }
  }
  hideUnavailableNotes();
});
