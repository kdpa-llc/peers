import type { Note, PageData, SpaceCard } from "../types.ts";

const DRAW_TOOLS = ["pen", "arrow", "eraser"] as const;
const SPACE_TOOLS = ["point"] as const;
const NOTE_TOOLS = [...SPACE_TOOLS, ...DRAW_TOOLS] as const;
type DrawTool = typeof DRAW_TOOLS[number];
export type CommentTool = DrawTool | typeof SPACE_TOOLS[number];
export type Tool = "read" | CommentTool;

export function commentToolsFor(kind: PageData["kind"], isSpace: boolean, spaceTools = false): readonly CommentTool[] {
  if (kind === "app") return !isSpace ? [] : spaceTools ? NOTE_TOOLS : SPACE_TOOLS;
  if (kind === "page") return NOTE_TOOLS;
  return kind ? DRAW_TOOLS : [];
}

export function isCommenting(state: { tool: Tool }): boolean {
  return state.tool !== "read";
}

const NOTE_CHIPS = ["Rewrite", "Shorten", "Expand", "Make a table", "Delete this", "Check facts"];
const SELECTION_CHIPS = ["Rewrite", "Shorten", "Explain", ...NOTE_CHIPS.slice(2)];
const FILE_CHIPS = ["What is this?", "Summarize", "Extract to notes"];
const CARD_CHIPS = ["Update this", "Shorten", "Add detail", "Remove this", "Check facts"];

export function commentChips(kind: "note" | "file" | "card", selection = false): readonly string[] {
  if (kind === "card") return CARD_CHIPS;
  if (kind === "file") return FILE_CHIPS;
  return selection ? SELECTION_CHIPS : NOTE_CHIPS;
}

export const COMMENT_SEND_LIMIT = 50;

export function commentsInPageOrder(notes: Note[], path: string, cards: readonly SpaceCard[] = []): Note[] {
  const cardOrder = new Map(cards.map((card, i) => [card.id, i]));
  const order = (note: Note): number => {
    const { anchor } = note;
    if (anchor?.card) return cardOrder.get(anchor.card) ?? Infinity;
    if (anchor?.lines) return anchor.lines[0];
    return (anchor?.page ?? 0) + (anchor?.region?.[1] ?? 0);
  };
  return notes.filter((note) => note.path === path)
    .sort((a, b) => order(a) - order(b) || a.created_at.localeCompare(b.created_at));
}

export function commentsForBatch(notes: Note[], path: string, cards: readonly SpaceCard[] = [], include?: string): Note[] {
  const queued = commentsInPageOrder(notes, path, cards).filter((note) => note.status === "draft" || note.status === "unresolved");
  const batch = queued.slice(0, COMMENT_SEND_LIMIT);
  const focused = queued.find((note) => note.client_key === include);
  if (focused && !batch.includes(focused)) batch[batch.length - 1] = focused;
  return batch;
}

export function commentTrayCounts(notes: Note[], path: string): { total: number; send: number; discard: number } {
  let total = 0;
  let discard = 0;
  for (const note of notes) {
    if (note.path !== path) continue;
    if (note.status === "draft") discard++;
    if (note.status === "draft" || note.status === "unresolved") total++;
  }
  return { total, send: Math.min(total, COMMENT_SEND_LIMIT), discard };
}

export function sendCommentLabel(count: number, total: number, name: string): string {
  return `Send ${count}${total > count ? ` of ${total}` : ""} ${total === 1 ? "comment" : "comments"} to ${name}`;
}

export function discardCommentLabel(count: number): string {
  return `Discard ${count} ${count === 1 ? "comment" : "comments"}`;
}
