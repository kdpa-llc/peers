import { levelFor } from "../lib/agents.ts";
import { pageCommentPlaces } from "../lib/comment-places.ts";
import { store, type State } from "../state.ts";
import { commentNotesAt, onCommentDraftsChanged } from "./comment-drafts.ts";

type PageState = Pick<State, "route" | "page" | "space" | "notes" | "user" | "vault" | "bots">;
const empty: ReturnType<typeof pageCommentPlaces> = { all: [], open: [], pins: [] };
let last: { state: PageState; result: ReturnType<typeof pageCommentPlaces> } | undefined;

onCommentDraftsChanged(() => { last = undefined; });

export function pageComments(s: PageState = store.get()) {
  if (s.route.view !== "page" || !s.page || s.page.path !== s.route.path) return empty;
  if (last && last.state.page === s.page && last.state.space === s.space && last.state.notes === s.notes
    && last.state.user === s.user && last.state.vault === s.vault && last.state.bots === s.bots) return last.result;

  const space = s.space?.path === s.page.path ? s.space : undefined;
  const isSpace = s.page.kind === "app" && levelFor(s.route, s.page, s.bots)?.level === "space";
  const result = pageCommentPlaces(s.page, commentNotesAt(s.page.path, s.notes), space?.cards, space?.pinStates, isSpace);
  last = { state: s, result };
  return result;
}

export function openCommentCount(s: PageState = store.get()): number {
  return pageComments(s).open.length;
}
