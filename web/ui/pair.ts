/** Pairing screen: a device without a session types a one-time code (TECHNICAL.md §13). */
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsRequested } from "../lib/rooms.ts";
import { withButtonLoading } from "./common.ts";
import { showRoomsPairing } from "./rooms-account.ts";

export function showPairing(onPaired: () => void): void {
  if (document.querySelector(".pair-screen")) return;
  // Before pairing the server's capabilities are unknown, so the trial follows the request alone
  // and styles only its own element.
  if (roomsRequested("account")) {
    showRoomsPairing(onPaired);
    return;
  }
  const input = h("input", {
    class: "field code", maxlength: 6, autocomplete: "one-time-code", autocapitalize: "characters", spellcheck: "false",
    inputmode: "text", "aria-label": "Pairing code", "aria-describedby": "pair-error", placeholder: "······",
  }) as HTMLInputElement;
  const error = h("div", { id: "pair-error", class: "error", role: "alert" });
  const button = h("button", { class: "btn primary wide", type: "submit", disabled: true }, "Pair this device") as HTMLButtonElement;
  const syncButton = (): void => {
    button.disabled = input.value.trim().length < 6;
  };
  input.addEventListener("input", syncButton);
  const form = h("form", {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      if (input.value.trim().length < 6) return;
      error.textContent = "";
      let failed = false;
      await withButtonLoading(button, async () => {
        try {
          const name = /iPhone/.test(navigator.userAgent) ? "iPhone" : /iPad/.test(navigator.userAgent) ? "iPad"
            : /Android/.test(navigator.userAgent) ? "Android" : /Mac/.test(navigator.userAgent) ? "Mac browser" : "Browser";
          const res = await fetch("/api/pair", {
            method: "POST", credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({ code: input.value, name }),
          });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "pairing failed");
          screen.remove();
          onPaired();
        } catch (err) {
          failed = true;
          error.textContent = err instanceof Error ? err.message : String(err);
        }
      }, "Pairing…");
      if (failed) {
        syncButton();
        input.select();
      }
    },
  }, input, error, button);
  const screen = h("div", { class: "pair-screen" }, h("div", { class: "card pair-card" },
    h("div", { class: "brand-mark" }, icon("layers", 24)),
    h("h1", null, "Pair this device"),
    h("p", null, "On the computer running Peers, run ", h("code", null, "peers pair"), ", or open Settings on a device that is already paired. Then type the 6-character code here."),
    form));
  document.body.append(screen);
  input.focus();
}
