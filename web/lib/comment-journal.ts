import type { Note } from "../types.ts";
import type { AnnotationRedo } from "../../src/vault/annotation-place.ts";

export type CommentDraft = Pick<Note, "path" | "client_key"> &
  Partial<Pick<Note, "doc_blob" | "tool" | "anchor" | "ink" | "instruction" | "attachment_id">>;

export type CommentEdit = {
  draft: CommentDraft;
  baseInstruction?: string;
  drop?: boolean;
  annotationId?: string;
  error?: string;
  attempted?: string[];
  settled?: boolean;
  eraseFinal?: boolean;
  expiresAt?: number;
  restoreAfter?: string;
  redo?: AnnotationRedo;
};

export const COMMENT_REMOVAL_LIFETIME = 60 * 60 * 1_000;

export function commentRemovalExpired(edit: CommentEdit, now: number): boolean {
  return edit.drop === true && edit.expiresAt !== undefined && edit.expiresAt <= now;
}

/** Older device entries have no error or removal metadata. */
export function readCommentEdit(raw: string): CommentEdit | undefined {
  try {
    const edit = JSON.parse(raw) as CommentEdit | null;
    const draft = edit?.draft;
    if (!draft || typeof draft.path !== "string" || !draft.path
      || typeof draft.client_key !== "string" || draft.client_key.length < 8 || draft.client_key.length > 80
      || (draft.instruction !== undefined && typeof draft.instruction !== "string")
      || (edit.baseInstruction !== undefined && typeof edit.baseInstruction !== "string")
      || (edit.drop !== undefined && typeof edit.drop !== "boolean")
      || (edit.annotationId !== undefined && typeof edit.annotationId !== "string")
      || (edit.error !== undefined && typeof edit.error !== "string")
      || (edit.attempted !== undefined && (!Array.isArray(edit.attempted) || edit.attempted.some((stamp) => typeof stamp !== "string")))
      || (edit.settled !== undefined && typeof edit.settled !== "boolean")
      || (edit.expiresAt !== undefined && !Number.isFinite(edit.expiresAt))
      || (edit.restoreAfter !== undefined && typeof edit.restoreAfter !== "string")
      || (edit.redo !== undefined && (!edit.redo || typeof edit.redo.from !== "string" || typeof edit.redo.attempt !== "string"))
      || (edit.eraseFinal !== undefined && typeof edit.eraseFinal !== "boolean")) return undefined;
    return edit;
  } catch {
    return undefined;
  }
}

/** Recognise a save whose answer was lost without retaining the discarded text. */
export function commentTextStamp(text = ""): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16);
}

/** Replaying the same recovery in another window must address the same draft. */
export function recoveredCommentKey({ draft, baseInstruction }: CommentEdit): string {
  const edit = commentTextStamp(JSON.stringify([baseInstruction, draft.instruction ?? ""]));
  return `note-recovered-${commentTextStamp(draft.client_key)}-${edit}`;
}

/** Two windows undoing a removal restore the same draft. */
export function restoredCommentKey(key: string): string {
  return `note-restored-${commentTextStamp(key)}`;
}

export function recoveredCommentSource(key: string): string | undefined {
  return /^note-recovered-([0-9a-f]+)-[0-9a-f]+$/.exec(key)?.[1];
}

export function recoveredCommentMessage(key: string, notes: Note[]): string | undefined {
  const source = recoveredCommentSource(key);
  if (!source) return undefined;
  const original = notes.find((note) => commentTextStamp(note.client_key) === source);
  if (!original) return "Your text was kept as a separate draft.";
  return original.status === "draft" || original.status === "unresolved"
    ? "That comment was changed elsewhere. Your text is a separate draft."
    : "That comment was already sent. Your new text is a separate draft.";
}

export function commentSaveMessage(error: string): string {
  if (error.includes("A draft already holds this place")) return "A draft already holds this place.";
  if (/pair this device/i.test(error)) return "Pair this device again to save the draft.";
  if (/offline|network|failed to fetch|load failed|timed out/i.test(error)) return "The vault couldn’t be reached. Retry when you’re connected.";
  if (/forbidden|permission|another user|\(403\)/i.test(error)) return "This device doesn’t have permission to save the draft.";
  return "The vault couldn’t save the draft. You can retry or discard it.";
}

export function isRemovedComment(edit: CommentEdit, note: Note): boolean {
  if (!edit.drop || note.client_key !== edit.draft.client_key || note.path !== edit.draft.path) return false;
  if (edit.eraseFinal && note.annotation_id === edit.annotationId) return note.status !== "sent" && note.status !== "working";
  if (note.status !== "draft" && note.status !== "unresolved") return false;
  return note.annotation_id === edit.annotationId || Boolean(edit.attempted?.includes(commentTextStamp(note.instruction)));
}

export function outcomeForCommentSave(edit: CommentEdit, saved: Note): "saved" | "already-sent" | "new-draft" {
  if (saved.status === "draft" || saved.status === "unresolved") return "saved";
  return (saved.instruction ?? "") === (edit.draft.instruction ?? "") ? "already-sent" : "new-draft";
}
