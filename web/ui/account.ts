/**
 * Account (SPEC §7): pairing with one paste-friendly field and a safe
 * next step, a first-visit note, and Settings as an index of sections with personal preferences
 * first. Built with h(); no vault text becomes markup.
 */
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { coast } from "./coast.ts";
import {
  accountLine, initialOf, pairCodeFrom, pairFailureCopy, pairFailureKind,
  type Section, type SectionId,
} from "../lib/account.ts";
import { go, persist, showTab, sidebarForm, store, usesPhoneDirectory } from "../state.ts";
import { withButtonLoading } from "./common.ts";

// ------------------------------------------------------------------ pairing

function deviceName(): string {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad"
    : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac browser" : "Browser";
}

const FIRST_VISIT_KEY = "peers.firstVisit";

/**
 * The pairing screen. Keeps `.pair-screen` so the app's single-instance check still holds.
 * It never repeats the code in an error, a log or the address bar.
 */
export function showPairing(onPaired: () => void): void {
  if (document.querySelector(".pair-screen")) return;
  let signedOut = Boolean(store.get().vault);
  try { signedOut ||= sessionStorage.getItem("peers.signedOut") === "1"; } catch { /* private mode */ }
  const input = h("input", {
    class: "field rooms-pair-input", id: "rooms-pair-code", autocomplete: "one-time-code", autocapitalize: "characters",
    spellcheck: "false", inputmode: "text", placeholder: "Enter code", "aria-describedby": "rooms-pair-help rooms-pair-error",
  }) as HTMLInputElement;
  const button = h("button", { class: "btn primary wide rooms-pair-go", type: "submit", disabled: true }, "Continue") as HTMLButtonElement;
  const errorTitle = h("p", { class: "rooms-pair-error-title" });
  const errorText = h("p", { class: "rooms-pair-error-text" });
  const retry = h("button", { type: "button", class: "btn rooms-pair-retry" }) as HTMLButtonElement;
  const error = h("div", { id: "rooms-pair-error", class: "rooms-pair-error", role: "alert", hidden: true },
    h("span", { class: "rooms-pair-error-mark", "aria-hidden": "true" }, icon("alert", 18)),
    h("div", null, errorTitle, errorText, retry));
  const sync = (): void => { button.disabled = !pairCodeFrom(input.value); };
  const clearError = (): void => {
    error.hidden = true;
    input.removeAttribute("aria-invalid");
  };
  input.addEventListener("input", () => {
    // Clean a pasted link to just its code, so no pairing link stays visible on screen.
    if (/pair=/i.test(input.value)) input.value = pairCodeFrom(input.value);
    clearError();
    sync();
  });
  const showError = (kind: ReturnType<typeof pairFailureKind>): void => {
    const copy = pairFailureCopy(kind);
    errorTitle.textContent = copy.title;
    errorText.textContent = copy.text;
    retry.textContent = copy.action;
    retry.onclick = () => {
      clearError();
      if (kind === "code") input.value = "";
      sync();
      input.focus();
      if (kind !== "code" && pairCodeFrom(input.value)) form.requestSubmit();
    };
    error.hidden = false;
    input.setAttribute("aria-invalid", "true");
  };
  const form = h("form", {
    class: "rooms-pair-form",
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const code = pairCodeFrom(input.value);
      if (!code) return;
      clearError();
      let failure: ReturnType<typeof pairFailureKind> | null = null;
      let paired = false;
      await withButtonLoading(button, async () => {
        let status: number | null = null;
        try {
          const res = await fetch("/api/pair", {
            method: "POST", credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Peers": "1" },
            body: JSON.stringify({ code, name: deviceName() }),
          });
          status = res.status;
          if (!res.ok) throw new Error("pairing failed");
          paired = true;
        } catch {
          failure = pairFailureKind(status);
        }
      }, "Pairing…");
      if (paired) {
        try { sessionStorage.removeItem("peers.signedOut"); } catch { /* private mode */ }
        // A device paired again after being signed out has seen the vault before.
        if (!signedOut) {
          try { sessionStorage.setItem(FIRST_VISIT_KEY, "1"); } catch { /* private mode */ }
        }
        screen.remove();
        onPaired();
        if (!signedOut) watchFirstVisit();
        return;
      }
      if (failure) {
        showError(failure);
        sync();
        retry.focus();
      }
    },
  },
    h("label", { class: "rooms-pair-label", for: "rooms-pair-code" }, "Pairing code"),
    input,
    h("p", { class: "rooms-pair-help", id: "rooms-pair-help" },
      "You can also paste a pairing link. Check the vault address before you continue."),
    error,
    button);
  const screen = h("div", { class: "pair-screen rooms-pair", dataset: { roomsAccount: "pair" } },
    h("div", { class: "rooms-pair-card" },
      h("div", { class: "rooms-pair-brand" }, coast(),
        h("span", null, icon("layers", 25)), "Peers"),
      h("h1", null, signedOut ? "Pair this device again" : "Connect to your vault"),
      h("p", { class: "rooms-pair-lead" }, signedOut
        ? "This device is no longer signed in to the vault. Ask an owner for a new code, or make one on a device that is still paired."
        : "Enter a code from a paired device or ask the vault owner for one."),
      h("p", { class: "rooms-pair-vault" },
        h("span", { class: "rooms-pair-vault-label" }, "Vault address"),
        h("span", { class: "rooms-pair-vault-host" }, location.host)),
      form,
      h("details", { class: "rooms-pair-where" },
        h("summary", null, "Where do I find my code?", icon("chevronDown", 18)),
        h("p", null, "On a device that is already paired, open Settings, then People and devices, and choose Pair device. "
          + "On the computer running Peers you can also run ", h("code", null, "peers pair"), ". A code works once, for 10 minutes.")),
      h("p", { class: "rooms-pair-foot" }, "You can remove this device later in Settings.")));
  document.body.append(screen);
  if (window.matchMedia("(pointer: fine)").matches) input.focus();
}

// ------------------------------------------------------------------ first visit

function watchFirstVisit(): void {
  let pending = false;
  try { pending = sessionStorage.getItem(FIRST_VISIT_KEY) === "1"; } catch { /* private mode */ }
  if (!pending) return;
  const tryShow = (): boolean => {
    const s = store.get();
    if (!s.vault || !document.querySelector(".app")) return false;
    showFirstVisit();
    return true;
  };
  if (tryShow()) return;
  // The shell mounts after the state arrives, so look again briefly rather than on one event.
  let tries = 0;
  const timer = window.setInterval(() => {
    if (tryShow() || ++tries > 80) window.clearInterval(timer);
  }, 250);
}

/** After pairing: who reads what, and that nothing starts on its own. No tour, import or writes. */
function showFirstVisit(): void {
  try { sessionStorage.removeItem(FIRST_VISIT_KEY); } catch { /* private mode */ }
  if (document.querySelector(".rooms-first-visit")) return;
  const s = store.get();
  const vaultBot = s.bots.find((b) => b.kind === "vault");
  const others = s.bots.filter((b) => b.kind !== "vault" && !b.archived).length;
  const close = (): void => {
    panel.remove();
    previous?.focus?.();
  };
  const previous = document.activeElement as HTMLElement | null;
  const browse = (tab: "files" | "agents") => {
    close();
    if (usesPhoneDirectory()) { showTab(tab); return; }
    store.set({ sideView: tab, treeOpen: sidebarForm() === "narrow" });
    persist("sideView", tab);
    queueMicrotask(() => document.querySelector<HTMLElement>('.side-switch [aria-selected="true"]')?.focus());
  };
  const panel = h("section", {
    class: "rooms-first-visit", role: "dialog", "aria-modal": "false", "aria-labelledby": "rooms-first-visit-title",
    dataset: { roomsAccount: "first-visit" },
    onkeydown: (e: KeyboardEvent) => { if (e.key === "Escape") close(); },
  },
    h("p", { class: "rooms-first-kicker" }, accountLine(s.user, s.vault?.name)),
    h("h2", { id: "rooms-first-visit-title" }, `Welcome to ${s.vault?.name ?? "the vault"}`),
    h("button", { type: "button", class: "rooms-first-close", "aria-label": "Close welcome", onclick: close }, icon("x", 20)),
    h("ul", { class: "rooms-first-points" },
      h("li", null, "People in this vault can read its files and the messages you send to agents."),
      h("li", null, "Agents work through an AI provider chosen by an owner. What they read is sent to that provider to do the work."),
      h("li", null, others
        ? `${others === 1 ? "1 agent looks" : `${others} agents look`} after parts of this vault, plus ${vaultBot?.name ?? "the vault agent"}. Nothing starts because you paired.`
        : "Nothing starts because you paired: no tour, import or automatic work.")),
    h("div", { class: "rooms-first-actions" },
      h("button", { type: "button", class: "btn primary", onclick: () => browse("files") }, "Browse files"),
      h("button", { type: "button", class: "btn", onclick: () => browse("agents") }, "Meet the team"),
      h("button", { type: "button", class: "btn quiet", onclick: () => { close(); go({ view: "settings" }); } }, "Settings")));
  document.body.append(panel);
  panel.querySelector<HTMLButtonElement>(".rooms-first-actions button")?.focus();
}

// ------------------------------------------------------------------ Settings index and sections

type SettingsParts = {
  sections: Section[];
  /** One card per section; the card keeps all of today's controls. */
  panes: Partial<Record<SectionId, HTMLElement | null>>;
  /** Live one-line state under a section's name, e.g. "Paused on this device". */
  hints: Partial<Record<SectionId, HTMLElement>>;
  initial?: SectionId | null;
  onOpen?: (id: SectionId | null) => void;
};

const SECTION_ICONS: Record<SectionId, string> = {
  appearance: "contrast", you: "person", notifications: "bell", usage: "activity", brief: "sun",
  agents: "agents", connections: "link", people: "phone", layout: "layers",
};

/** In-memory navigation target for jumping from Home or a review receipt into a Settings section. */
let requestedSettingsSection: SectionId | null = null;

export function openSettingsSection(id: SectionId): void {
  requestedSettingsSection = id;
  if (store.get().route.view === "settings") {
    document.querySelector<HTMLButtonElement>(`.rooms-settings-row[data-section="${id}"]`)?.click();
    requestedSettingsSection = null;
    return;
  }
  go({ view: "settings" });
}

export function takeRequestedSettingsSection(): SectionId | null {
  const next = requestedSettingsSection;
  requestedSettingsSection = null;
  return next;
}

/**
 * Settings as an index and one open section. Wide screens show both side by side; a phone shows
 * the index, then the section with a way back.
 */
export function settingsView(parts: SettingsParts): HTMLElement {
  const s = store.get();
  const sections = parts.sections.filter((sec) => parts.panes[sec.id]);
  let open: SectionId | null = parts.initial && sections.some((sec) => sec.id === parts.initial) ? parts.initial : null;
  const rows = new Map<SectionId, HTMLButtonElement>();
  const paneHost = h("div", { class: "rooms-settings-pane", role: "region", tabIndex: -1 },
    parts.sections.map((sec) => parts.panes[sec.id] ?? null));
  const back = h("button", {
    type: "button", class: "btn quiet rooms-settings-back",
    onclick: () => { const was = open; select(null); if (was) rows.get(was)?.focus(); },
  }, icon("chevronLeft", 16), "Settings");
  const paneWrap = h("div", { class: "rooms-settings-detail" }, back, paneHost);

  const groups: Node[] = [];
  let lastGroup = "";
  let list: HTMLElement | null = null;
  for (const sec of sections) {
    if (sec.group !== lastGroup) {
      lastGroup = sec.group;
      list = h("div", { class: "rooms-settings-list", role: "list" });
      groups.push(h("div", { class: "rooms-settings-group" }, h("h2", { class: "rooms-settings-group-title" }, sec.group), list));
    }
    const hint = parts.hints[sec.id] ?? h("span", null, sec.hint);
    hint.classList.add("rooms-settings-hint");
    const row = h("button", {
      type: "button", class: "rooms-settings-row", dataset: { section: sec.id, tap: "extended" },
      onclick: () => {
        select(sec.id);
        // A section opened low in a long index should start at its own title.
        const scroll = root.closest(".page-scroll");
        if (scroll && (back.offsetWidth || paneHost.getBoundingClientRect().top < scroll.getBoundingClientRect().top)) scroll.scrollTop = 0;
        paneHost.focus({ preventScroll: true });
      },
    },
      h("span", { class: "rooms-settings-icon", "aria-hidden": "true" }, icon(SECTION_ICONS[sec.id], 20)),
      h("span", { class: "rooms-settings-text" }, h("span", { class: "rooms-settings-name" }, sec.title), hint),
      h("span", { class: "rooms-settings-chev", "aria-hidden": "true" }, icon("chevronRight", 16))) as HTMLButtonElement;
    rows.set(sec.id, row);
    list!.append(h("div", { role: "listitem" }, row));
  }
  const index = h("nav", { class: "rooms-settings-index", "aria-label": "Settings sections" }, groups);
  const layout = h("div", { class: "rooms-settings-layout" }, index, paneWrap);
  const root = h("div", { class: "rooms-settings", dataset: { roomsAccount: "settings", open: "" } },
    h("header", { class: "rooms-settings-head" },
      h("h1", null, "Settings"),
      h("button", { class: "rooms-account", type: "button", title: "Your profile", onclick: () => rows.get("you")?.click() },
        h("span", { class: "rooms-account-initial", "aria-hidden": "true" }, initialOf(s.user?.name ?? s.vault?.owner)),
        h("span", { class: "rooms-account-text" },
          h("span", { class: "rooms-account-name" }, s.user?.name ?? s.vault?.owner ?? "You"),
          h("span", { class: "rooms-account-line" }, accountLine(s.user, s.vault?.name))),
        icon("chevronRight", 15))),
    h("div", { class: "rooms-settings-body" }, layout));

  function select(id: SectionId | null): void {
    open = id;
    root.dataset.open = id ?? "";
    const shown = id ?? sections[0]?.id ?? null;
    for (const [key, row] of rows) {
      if (key === shown) row.setAttribute("aria-current", "true");
      else row.removeAttribute("aria-current");
    }
    // Every pane stays in the document, hidden, so live parts (sign-in polling, usage) keep running.
    for (const sec of sections) {
      const pane = parts.panes[sec.id];
      if (pane) pane.hidden = sec.id !== shown;
    }
    if (shown) paneHost.setAttribute("aria-label", sections.find((sec) => sec.id === shown)?.title ?? "");
    parts.onOpen?.(id);
  }
  select(open);
  return root;
}
