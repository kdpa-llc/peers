/** Shared evidence, delivery and T3 boundaries for questions in every Rooms surface. */
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { deliveryLabel, type DecisionSource } from "../lib/decisions.ts";
import {
  decisionStatus, deliveryState, fail, go, loadState, loadToday, openInT3, openThread, recheckDecision,
  showChat, store, toast,
} from "../state.ts";
import { openModal } from "./common.ts";
import type { Ask } from "./today.ts";

export function waitingInfo(name: string, botId: string, thread: string, title: string): void {
  const { user, t3Available } = store.get();
  const owner = user?.role === "owner";
  const canOpen = owner && t3Available;
  const label = canOpen ? "Needs you in T3" : owner ? "Waiting in T3" : "Waiting on an owner";
  openModal((close) => h("div", { class: "room-wait" },
    h("p", { class: "room-meta" }, name),
    h("h2", null, label),
    h("p", null, title),
    h("p", null, canOpen
      ? "Review the request in T3. T3 has a terminal and its own session. Revoking this device in Peers won’t sign you out there."
      : owner ? "This vault can’t open T3 here. You can read the conversation in Peers. This request stays pending."
      : "Only an owner can open T3 from Peers. You can read the conversation while you wait."),
    h("div", { class: "room-wait-actions" },
      canOpen ? h("button", { class: "btn primary", type: "button", onclick: () => {
        close();
        if (store.get().connection === "offline" || !navigator.onLine) { toast("Reconnect to open T3."); return; }
        void openInT3(thread);
        const returned = () => {
          if (document.visibilityState !== "visible") return;
          window.removeEventListener("focus", returned);
          document.removeEventListener("visibilitychange", returned);
          void loadState().then((ok) => ok ? loadToday(true) : undefined).catch(fail);
        };
        window.addEventListener("focus", returned);
        document.addEventListener("visibilitychange", returned);
      } }, "Open in T3", icon("arrow", 16)) : null,
      h("button", { class: "btn", type: "button", onclick: () => { close(); openThread(botId, thread); showChat(); } }, "Open conversation"),
      h("button", { class: "btn quiet", type: "button", onclick: close }, "Close"))), { label });
}

export function outcomeNotice(thread: string, message: string): HTMLElement {
  const state = deliveryState(thread, message);
  const line = h("span", { role: "status" }, deliveryLabel(state ?? "unavailable"));
  const wrap = h("div", { class: "room-status" }, line);
  if (!state || state === "unknown" || state === "unavailable") {
    const check = h("button", { class: "btn quiet", type: "button", onclick: async () => {
      check.disabled = true;
      try {
        const status = await recheckDecision(thread, message);
        line.textContent = status.state === "open" ? "Question still open. Review it on Home." : deliveryLabel(status.state);
      } catch { line.textContent = "Couldn’t check. Reconnect and try again."; }
      finally { check.disabled = false; }
    } }, "Check status");
    wrap.append(check);
    if (!state) void decisionStatus(thread, message).then((outcome) => {
      if (!wrap.isConnected || outcome.state === "open") return;
      line.textContent = deliveryLabel(outcome.state);
      if (outcome.state === "sent" || outcome.state === "already-answered") check.remove();
    }).catch(() => {});
  }
  return wrap;
}

function sourceRow(source: DecisionSource, open: () => void, key: string): HTMLElement {
  if (source.state === "unavailable") return h("p", { class: "room-source-missing" }, "Source unavailable. No passage shown.");
  const name = source.path.split("/").pop()!.replace(/\.(org|md|markdown)$/i, "");
  const text = source.state === "verified" ? "“" + source.quote + "”"
    : source.state === "changed" ? "Source changed. Open the current file." : "Couldn’t locate the passage. Open the file.";
  return h("button", { type: "button", class: "room-source", onclick: open, dataset: { focus: key } },
    icon("file", 20),
    h("span", null, h("strong", null, text),
      h("small", null, name, source.state === "verified" ? " · Line " + source.line : "")),
    icon("chevronRight", 18));
}

/** Preserve expansion on Back without putting excerpts, paths or the answer in history. */
export function evidence(item: Pick<Ask, "key" | "answers" | "sourceCount">, surface: "home" | "visit" | "sidebar" | "chat"): HTMLElement | null {
  const answers = item.answers;
  if (!answers?.messageId || !item.sourceCount) return null;
  const thread = answers.threadId, message = answers.messageId;
  const key = surface + ":" + item.key;
  const list = h("div", { class: "room-evidence", "aria-live": "polite" });
  const wrap = h("div", { class: "room-evidence-wrap" });
  const button = h("button", { class: "room-see", type: "button", dataset: { focus: key + ":toggle" },
    onclick: () => show(!expanded) });
  let expanded = false;
  let request = 0;
  const read = async (slot?: number) => {
    const seq = ++request;
    replace(list, h("p", null, "Checking sources…"));
    try {
      const result = await decisionStatus(thread, message);
      if (seq !== request || !expanded || !wrap.isConnected) return;
      if (result.state !== "open") {
        replace(list, outcomeNotice(thread, message));
        void loadToday(true).catch(() => {});
        return;
      }
      if (!result.sources.length) {
        replace(list, h("p", { class: "room-source-missing" }, "Sources are unavailable. The question is still open."));
        return;
      }
      if (slot !== undefined) {
        const fresh = result.sources[slot];
        if (fresh && fresh.state !== "unavailable") {
          go({ view: "page", path: fresh.path });
          if (fresh.state === "verified") {
            void import("./page.ts").then(({ scrollToLine }) => scrollToLine(fresh.path, fresh.line, fresh.version));
          } else toast("Opening the current document. The passage couldn’t be verified.");
          return;
        }
      }
      replace(list, ...result.sources.map((s, i) => sourceRow(s, () => void read(i), key + ":" + i)));
    } catch {
      if (seq !== request || !expanded) return;
      replace(list, h("p", null, "Couldn’t verify these sources."),
        h("button", { class: "btn quiet", type: "button", onclick: () => void read() }, "Check again"));
    }
  };
  function show(open: boolean): void {
    expanded = open;
    button.setAttribute("aria-expanded", String(open));
    list.hidden = !open;
    const label = item.sourceCount === 1 ? "See 1 source" : "See " + item.sourceCount + " sources";
    replace(button, open ? "Hide sources" : label, icon("chevronDown", 16));
    if (open) void read();
    else { request++; replace(list); }
    if (surface === "home" || surface === "visit") {
      history.replaceState({ ...history.state, roomsEvidence: open ? key : null }, "");
    }
  }
  wrap.append(button, list);
  show((surface === "home" || surface === "visit") && history.state?.roomsEvidence === key);
  return wrap;
}
