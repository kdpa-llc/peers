import { h, replace } from "../lib/dom.ts";
import { commentSaveMessage } from "../lib/comment-journal.ts";
import { go, store } from "../state.ts";
import { discardFailedCommentEdit, draftScope, failedCommentEdits, flushCommentDraft, onCommentDraftsChanged } from "./comment-drafts.ts";

/** A failed edit stays reachable from any page, even if its original page was moved or deleted. */
export function mountCommentRecovery(): HTMLElement {
  const count = h("span", { role: "status" });
  const summary = h("summary", null, count);
  const list = h("div", { class: "comment-recovery-list" });
  const panel = h("details", { class: "comment-recovery hidden" }, summary, list);
  const render = (): void => {
    const s = store.get();
    const failures = s.vault && s.user && !s.needsPairing ? failedCommentEdits() : [];
    panel.classList.toggle("hidden", failures.length === 0);
    if (!failures.length) panel.open = false;
    count.textContent = `Couldn’t save ${failures.length} ${failures.length === 1 ? "comment" : "comments"}`;
    replace(list, failures.map(({ key, edit }) => {
      const { draft, error } = edit;
      const target = draft.anchor?.label || draft.anchor?.quote?.exact;
      return h("article", null,
        h("button", { class: "btn quiet", type: "button", onclick: () => go({ view: "page", path: draft.path }) }, draft.path),
        target ? h("strong", null, target) : null,
        h("p", null, draft.instruction?.trim() || "Drawing"),
        h("p", { class: "sub" }, commentSaveMessage(error ?? "")),
        h("div", { class: "comment-recovery-actions" },
          h("button", { class: "btn", type: "button", onclick: () => void flushCommentDraft(key, draftScope()) }, "Retry save"),
          h("button", { class: "btn quiet", type: "button", onclick: () => discardFailedCommentEdit(key) }, "Discard")));
    }));
  };
  onCommentDraftsChanged(render);
  store.on(["vault", "user", "needsPairing"], render);
  render();
  return panel;
}
