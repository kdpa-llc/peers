import { commentsInPageOrder } from "./comments.ts";
import type { Note, PageData, SpaceCard } from "../types.ts";

type Status = Note["status"];
export const COMMENT_STATES = {
  failed: { word: "Failed", short: "failed", mark: "!" },
  unresolved: { word: "The page changed here. Comment again.", short: "place lost", mark: "!" },
  draft: { word: "Draft, not sent", short: "draft", mark: "" },
  working: { word: "The agent is working on it", short: "working", mark: "" },
  sent: { word: "Sent", short: "sent", mark: "" },
  declined: { word: "Declined", short: "declined", mark: "" },
  answered: { word: "Answered in chat", short: "answered", mark: "" },
  applied: { word: "Applied", short: "applied", mark: "✓" },
  done: { word: "Done, no changes", short: "done", mark: "✓" },
} as const satisfies Record<Status, { word: string; short: string; mark: string }>;

const PRIORITY = Object.keys(COMMENT_STATES) as Status[];
const FINAL = new Set<Status>(["declined", "answered", "applied", "done"]);

export function finalComment(note: Note): boolean {
  return FINAL.has(note.status);
}

export const CARD_ID = /^[a-z0-9-]{1,60}$/;

export function commentPlace(note: Note): string {
  const a = note.anchor;
  if (a?.card) return `card:${a.card}`;
  if (a?.region) return `region:${a.page ?? 0}:${a.region.join(",")}`;
  if (a?.lines) return `line:${a.lines[0]}`;
  if (note.ink?.paths.length) return `ink:${note.client_key}`;
  return "page";
}

export function commentPlaceLabel(note: Note, card?: SpaceCard): string {
  const a = note.anchor;
  if (a?.card) {
    const title = card?.title.trim() || a.label?.trim() || a.card;
    if (note.ink?.paths.length) return `Drawing · ${title}`;
    if (a.quote?.exact) return `Selection · ${title}`;
    return title;
  }
  const quote = a?.quote?.exact.trim().replace(/\s+/g, " ") ?? "";
  const words = quote.length > 72 ? `${quote.slice(0, 71)}…` : quote;
  const place = words || a?.label?.trim() || (a?.lines ? `Line ${a.lines[0]}` : "Whole page");
  return note.tool === "select" ? place : `Drawing · ${place}`;
}

function hasPin(note: Note, page: PageData, cards: ReadonlySet<string>, spacePinStates: boolean, isSpace: boolean): boolean {
  if (page.kind === "app") {
    const card = note.anchor?.card;
    if (!card) return isSpace && !finalComment(note);
    if (!cards.has(card)) return isSpace && ["draft", "unresolved", "failed"].includes(note.status);
    if (!finalComment(note)) return true;
    // The entry file's change can date an applied comment. The API has no outcome hash for the space folder.
    return spacePinStates && note.status === "applied" && !!note.doc_blob && !!page.hash && note.doc_blob !== page.hash
      && !!page.change && !!note.sent_at && !!note.updated_at
      && note.sent_at <= page.change.at && page.change.at <= note.updated_at;
  }
  const stale = note.doc_blob && page.hash && note.doc_blob !== page.hash;
  return !finalComment(note) || !stale || (!!page.change && !!note.updated_at && note.updated_at >= page.change.at);
}

export type CommentPin = { key: string; notes: Note[]; state: Status; count: number; mark: string; label: string };

export function describeCommentPin(key: string, notes: Note[]): CommentPin {
  const counts = new Map<Status, number>();
  for (const note of notes) counts.set(note.status, (counts.get(note.status) ?? 0) + 1);
  const ordered = PRIORITY.filter((state) => counts.has(state));
  const state = ordered[0]!;
  const count = notes.length;
  return {
    key, notes, state, count, mark: count > 1 ? String(count) : COMMENT_STATES[state].mark,
    label: count === 1 ? `1 comment: ${COMMENT_STATES[state].word}`
      : `${count} comments: ${ordered.map((s) => `${counts.get(s)} ${COMMENT_STATES[s].short}`).join(", ")}`,
  };
}

export function pinOpensDraft(pin: CommentPin, userId?: string): boolean {
  return pin.notes.every((note) => note.status === "draft" && (!note.user_id || note.user_id === userId));
}

export function ownsComment(note: Note, userId?: string): boolean {
  return !!userId && (note.user_id ? note.user_id === userId : !note.annotation_id);
}

export function commentActionTarget(note: Note, place: string): string {
  const text = note.instruction?.trim().replace(/\s+/g, " ") || place;
  return text.length > 48 ? `${text.slice(0, 47).trimEnd()}…` : text;
}

export function groupCommentPins(notes: Note[], placeFor = commentPlace): CommentPin[] {
  const groups = new Map<string, Note[]>();
  for (const note of notes) {
    const key = placeFor(note);
    const group = groups.get(key);
    if (group) group.push(note);
    else groups.set(key, [note]);
  }
  return [...groups].map(([key, group]) => describeCommentPin(key, group));
}

export function pageCommentPlaces(page: PageData, notes: Note[], cards: readonly SpaceCard[] = [], spacePinStates = true, isSpace = false) {
  const all = commentsInPageOrder(notes, page.path, cards);
  const cardIds = new Set(cards.filter((card) => CARD_ID.test(card.id)).map((card) => card.id));
  const open = all.filter((note) => hasPin(note, page, cardIds, spacePinStates, isSpace));
  return { all, open, pins: groupCommentPins(open) };
}
