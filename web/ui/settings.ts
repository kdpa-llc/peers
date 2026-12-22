/** Settings: theme, your name, the bots' default model and their T3, people and paired devices, layout. */
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { api } from "../lib/api.ts";
import { DUO_MODES, duoStatusSummary, type DuoPreference } from "../lib/duo.ts";
import { ago } from "../lib/time.ts";
import { fail, loadState, loadToday, loadTree, openInT3, saveBriefSettings, setDuoPreference, setTheme, store, toast, writeMorningBrief, type State, type Theme } from "../state.ts";
import type { BriefSettings, BriefStart, Layout, ModelChoice, PushPrefs, PushStatus, UserInfo } from "../types.ts";
import { confirmDialog, formatEffort, skeletonLines, withButtonLoading } from "./common.ts";
import { canUseConnections } from "../lib/connections.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { settingsSections, themeLabel, type SectionId } from "../lib/rooms-account.ts";
import { connectionsSection } from "./connections.ts";
import { roomsSettingsView, roomsTrialCard, takeRequestedSettingsSection } from "./rooms-account.ts";
import { renderUsageToday, renderVaultUsageCard } from "./runs.ts";
import { openAgentChat } from "./today.ts";

/** The Rooms section left open, kept while Settings rebuilds after a role change. */
let roomsOpenSection: SectionId | null = null;

type DeviceRow = {
  device_id: string;
  name: string;
  user_id?: string | null;
  user_name?: string | null;
  created_at?: string;
  last_seen_at?: string | null;
  revoked_at?: string | null;
};

function usersSig(cur: UserInfo | null, list: UserInfo[]): string {
  return JSON.stringify([cur?.id ?? null, cur?.name ?? null, cur?.role ?? null, list.map((u) => [u.id, u.name, u.role, u.disabled_at ?? null])]);
}

function showSkeletonError(host: HTMLElement, message: string, retry: () => void): void {
  if (!host.querySelector(".skeleton")) return;
  replace(host,
    h("p", { class: "muted", style: { margin: "0 0 var(--sp-3)" } }, message),
    h("button", { type: "button", class: "btn", onclick: retry }, "Try again"));
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

function wireGroup<T extends string>(
  items: { value: T; el: HTMLButtonElement }[],
  initial: T,
  onSelect: (value: T) => void,
  opts: { role: "radio" | "tab"; activeClass?: string } = { role: "radio" },
): void {
  const attr = opts.role === "tab" ? "aria-selected" : "aria-checked";
  const sync = (active: T): void => {
    const hasMatch = items.some((item) => item.value === active);
    items.forEach((item, idx) => {
      const selected = item.value === active;
      item.el.setAttribute(attr, selected ? "true" : "false");
      if (opts.activeClass) item.el.classList.toggle(opts.activeClass, selected);
      item.el.tabIndex = selected || (!hasMatch && idx === 0) ? 0 : -1;
    });
  };
  const choose = (value: T, focusEl?: HTMLButtonElement): void => {
    sync(value);
    focusEl?.focus();
    onSelect(value);
  };
  items.forEach((item, idx) => {
    item.el.type = "button";
    item.el.setAttribute("role", opts.role);
    item.el.addEventListener("click", () => choose(item.value));
    item.el.addEventListener("keydown", (e: KeyboardEvent) => {
      if (!items.length) return;
      let nextIdx = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % items.length;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx - 1 + items.length) % items.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = items.length - 1;
      if (nextIdx < 0) return;
      e.preventDefault();
      const target = items[nextIdx]!;
      choose(target.value, target.el);
    });
  });
  sync(initial);
}

function buildSettingsContent(s: State): {
  nodes: Node[];
  onUsersChange: (cur: State) => void;
  dispose: () => void;
} {
  let disposed = false;
  const cleanups: (() => void)[] = [];
  const isOwner = !s.user || s.user.role === "owner";
  const rooms = roomsEnabled("account");

  // Appearance
  const themeItems: { value: Theme; el: HTMLButtonElement }[] = (["system", "day", "night"] as Theme[]).map((t) => ({
    value: t,
    el: h("button", { type: "button", dataset: { tap: "extended", ...(rooms ? { sample: t } : {}) } },
      rooms ? h("span", { class: "room-theme-sample", "aria-hidden": "true" },
        icon(t === "system" ? "contrast" : t === "night" ? "moon" : "sun", 23),
        h("span", { class: "room-theme-type" }, "Aa")) : null,
      t === "system" ? "System" : t === "day" ? "Day" : "Night",
      rooms ? h("span", { class: "room-theme-tick", "aria-hidden": "true" }, icon("check", 15)) : null) as HTMLButtonElement,
  }));
  wireGroup(themeItems, s.theme, (t) => setTheme(t), { role: "tab", activeClass: "on" });
  const theme = h("div", { class: "seg", role: "tablist", "aria-label": "Theme" }, themeItems.map((i) => i.el));

  const duoItems: { value: DuoPreference; el: HTMLButtonElement }[] = [
    { value: "auto", el: h("button", { class: "chip", dataset: { tap: "extended", duoPref: "auto" } }, "Auto") as HTMLButtonElement },
    ...DUO_MODES.map((m) => ({
      value: m.id as DuoPreference,
      el: h("button", { class: "chip", title: m.description, dataset: { tap: "extended", duoPref: m.id } }, m.label) as HTMLButtonElement,
    })),
  ];
  if (rooms) for (const { value, el } of duoItems) {
    el.prepend(h("span", { class: "room-posture", "aria-hidden": "true" },
      value === "auto" ? icon("refresh", 19) : h("span", null)));
  }
  const duoStatus = h("span", { class: "hint" }, duoStatusSummary(s.duo, s.duoPreference));
  wireGroup(duoItems, s.duoPreference, (val) => {
    setDuoPreference(val);
  });
  cleanups.push(store.on(["duo", "duoPreference", "layoutTick"], (cur) => {
    if (disposed) return;
    duoItems.forEach((item, idx) => {
      const selected = item.value === cur.duoPreference;
      item.el.setAttribute("aria-checked", selected ? "true" : "false");
      item.el.tabIndex = selected || (idx === 0 && !duoItems.some((x) => x.value === cur.duoPreference)) ? 0 : -1;
    });
    duoStatus.textContent = duoStatusSummary(cur.duo, cur.duoPreference);
  }));
  const duoField = h("div", { class: "field duo-pref-field" },
    h("span", { class: "label" }, "iPhone Duo view"),
    rooms ? h("p", { class: "muted" }, "Auto follows this screen. Choose a layout to override it on this device.") : null,
    h("div", { class: "chips duo-mode-chips", role: "radiogroup", "aria-label": "iPhone Duo view" }, duoItems.map((i) => i.el)),
    duoStatus);

  // You
  const roleTag = h("span", { class: "tag" });
  const syncRoleTag = (user: UserInfo | null, users: UserInfo[]): void => {
    const show = Boolean(user && users.length > 1);
    roleTag.classList.toggle("hidden", !show);
    roleTag.classList.toggle("next", user?.role === "owner");
    roleTag.textContent = user?.role === "owner" ? "Owner" : "Member";
  };
  syncRoleTag(s.user, s.users);

  const owner = h("input", { value: s.user?.name ?? s.vault?.owner ?? "", "aria-label": "Your name" }) as HTMLInputElement;
  owner.addEventListener("change", () => {
    const cur = store.get().user;
    const trimmed = owner.value.trim();
    if (!trimmed) {
      owner.value = cur?.name ?? store.get().vault?.owner ?? "";
      return;
    }
    const req = cur
      ? api.patch(`/api/users/${encodeURIComponent(cur.id)}`, { name: trimmed })
      : api.patch("/api/settings", { owner: trimmed });
    void req
      .then(async () => {
        await loadState();
        if (disposed) return;
        toast("Name saved");
        void loadUsers();
        void loadDevices();
      })
      .catch((err) => {
        if (!disposed) owner.value = store.get().user?.name ?? store.get().vault?.owner ?? "";
        fail(err);
      });
  });

  // Agents: owner-only controls, read-only notice for members.
  let agentsCard: HTMLElement;
  if (isOwner) {
    const dm = { ...(s.defaultModel ?? {}) };
    let providerVal = dm.provider ?? "claude";
    let thinkingVal = dm.thinking ?? "";
    const model = h("select", { "aria-label": "Default model" }) as HTMLSelectElement;
    const effortGroup = h("div", { class: "chips", role: "radiogroup", "aria-label": "Default effort" });
    let models: ModelChoice[] = [];

    const saveModel = async (): Promise<void> => {
      try {
        await api.patch("/api/settings", {
          default_model: {
            provider: providerVal,
            ...(model.value ? { model: model.value } : {}),
            ...(thinkingVal ? { thinking: thinkingVal } : {}),
          },
        });
        dm.provider = providerVal;
        dm.model = model.value || undefined;
        dm.thinking = thinkingVal || undefined;
        await loadState();
        if (!disposed) toast("Default model saved");
      } catch (err) { fail(err); }
    };

    const fillEfforts = (list: ModelChoice[]): void => {
      const chosen = list.find((m) => m.model === model.value) ?? list.find((m) => m.isDefault) ?? list[0];
      const efforts = chosen?.efforts.length
        ? chosen.efforts
        : ["low", "medium", "high", "xhigh", "max"].map((id) => ({ id, label: formatEffort(id) }));
      thinkingVal = efforts.some((e) => e.id === dm.thinking) ? dm.thinking! : "";
      const effortItems = [
        { value: "", el: h("button", { class: "chip" }, "Default") as HTMLButtonElement },
        ...efforts.map((e) => ({ value: e.id, el: h("button", { class: "chip" }, formatEffort(e.id, e.label)) as HTMLButtonElement })),
      ];
      wireGroup(effortItems, thinkingVal, (val) => {
        thinkingVal = val;
        void saveModel();
      });
      replace(effortGroup, effortItems.map((i) => i.el));
    };

    const fill = (): void => {
      if (disposed) return;
      const list = models.filter((m) => m.provider === providerVal);
      replace(model, h("option", { value: "" }, "Provider default"), list.map((m) => h("option", { value: m.model }, m.label)));
      model.value = dm.provider === providerVal && list.some((m) => m.model === dm.model) ? dm.model! : "";
      fillEfforts(list);
    };

    const providerItems = [
      { value: "claude", el: h("button", { dataset: { tap: "extended" } }, "Claude") as HTMLButtonElement },
      { value: "codex", el: h("button", { dataset: { tap: "extended" } }, "Codex") as HTMLButtonElement },
      { value: "antigravity", el: h("button", { dataset: { tap: "extended" } }, "Antigravity") as HTMLButtonElement },
    ];
    wireGroup(providerItems, providerVal, (val) => {
      providerVal = val;
      fill();
      void saveModel();
    });
    const providerGroup = h("div", { class: "seg", role: "radiogroup", "aria-label": "Default provider" },
      providerItems.map((i) => i.el));

    model.addEventListener("change", () => {
      const list = models.filter((m) => m.provider === providerVal);
      fillEfforts(list);
      void saveModel();
    });
    const refreshModels = (): void => {
      void api.get<{ models: ModelChoice[] }>("/api/models").then((r) => { models = r.models; fill(); }).catch(() => fill());
    };
    refreshModels();

    const isDemo = s.demo || s.engine?.kind === "demo";
    let agentsTop: Node[];
    if (isDemo) {
      agentsTop = [h("p", { class: "muted" },
        "This is the demo: agents are scripted. Start Peers without ",
        h("code", { class: "nowrap" }, "--scripted"),
        " to use Claude, Codex or Antigravity.")];
    } else {
      const signIn = signInView(() => {
        refreshModels();
        void loadState();
      });
      cleanups.push(signIn.dispose);
      agentsTop = [
        h("p", { class: "muted" }, "Agents run on a T3 built into Peers, with their own Claude Code, Codex and Antigravity sign-ins."),
        signIn.el,
      ];
    }
    const t3Configured = s.t3Available && Boolean(s.t3Origin);
    const t3Row = h("div", { class: "signin-row", style: { marginTop: "var(--sp-4)", paddingBottom: "0" } },
      h("div", { class: "signin-head" },
        h("div", { class: "signin-info" },
          h("span", { class: "signin-name" }, "The agents' T3"),
          h("span", { class: "signin-state muted", style: { wordBreak: "break-all" } }, t3Configured ? s.t3Origin! : "Not set up")),
        t3Configured
          ? h("button", {
              type: "button",
              class: "btn small",
              onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => openInT3()),
            }, "Open T3")
          : null,
        t3Configured
          ? h("button", {
              type: "button",
              class: "btn quiet small",
              onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => {
                try { localStorage.removeItem("peers.t3Paired"); } catch { /* private mode */ }
                return openInT3();
              }),
            }, "Sign in again")
          : null),
      t3Configured
        ? h("p", { class: "signin-state muted", style: { margin: "var(--sp-2) 0 0" } }, "If T3 asks you to sign in, use Sign in again.")
        : h("p", { class: "signin-state muted", style: { margin: "var(--sp-2) 0 0" } },
            "Start Peers with ", h("code", { class: "nowrap" }, "--t3-port"), " and ", h("code", { class: "nowrap" }, "--t3-origin"),
            " to open conversations in T3."));

    agentsCard = h("section", { class: "card", id: "settings-agents" },
      h("h2", { class: "sec" }, "Agents"),
      ...agentsTop,
      h("div", { class: "field" }, h("span", { class: "label" }, "Default provider"), providerGroup),
      h("div", { class: "field" }, h("label", null, "Model"), model),
      h("div", { class: "field" }, h("span", { class: "label" }, "Effort"), effortGroup),
      t3Row);
  } else {
    agentsCard = h("section", { class: "card", id: "settings-agents" },
      h("h2", { class: "sec" }, "Agents"),
      h("p", { class: "muted" }, "Managed by an owner."));
  }

  // People & Devices
  const people = h("div", { class: "people-list" }, skeletonLines(["42%", "78%", "60%"], { compact: true, label: "Loading people" }));
  const devices = h("div", { class: "devices-list" }, skeletonLines(["50%", "82%", "64%"], { compact: true, label: "Loading devices" }));
  const codeSlot = h("div", { class: "pair-code-slot" });
  let knownUsersCount = s.users.length;
  let lastDevices: { devices: DeviceRow[]; current: string } | null = null;

  const renderPairingCode = (targetName: string, r: { code: string; minutes: number }): void => {
    if (disposed) return;
    const pairUrl = `${location.origin}/?pair=${r.code}`;
    replace(codeSlot,
      h("div", { class: "pair-code-row" },
        h("div", { class: "code-box" }, r.code),
        h("button", {
          type: "button",
          class: "btn small",
          dataset: { tap: "extended" },
          onclick: async () => {
            const copied = await copyText(pairUrl);
            toast(copied ? "Link copied" : pairUrl);
          },
        }, icon("link", 14), "Copy link")),
      h("p", { class: "muted pair-code-hint" }, `For ${targetName} · valid once, for ${r.minutes} minutes.`));
  };

  const mintPairingCode = async (u: UserInfo): Promise<void> => {
    try {
      const r = await api.post<{ code: string; minutes: number; user_id: string }>("/api/pairing-codes", { user_id: u.id });
      renderPairingCode(u.name, r);
    } catch (err) { fail(err); }
  };

  const renderDevicesList = (r: { devices: DeviceRow[]; current: string }): void => {
    if (disposed) return;
    const active = r.devices.filter((d) => !d.revoked_at);
    const showOwnerName = store.get().users.length > 1 || knownUsersCount > 1;
    replace(devices, active.length
      ? active.map((d) => h("div", { class: "device" },
          icon(/iPhone|Android/.test(d.name) ? "phone" : "laptop", 16),
          h("div", { class: "device-info" },
            h("span", { class: "n" }, `${d.name}${d.user_name && showOwnerName ? ` · ${d.user_name}` : ""}${d.device_id === r.current ? " (this device)" : ""}`),
            d.last_seen_at ? h("span", { class: "device-seen muted" }, `Seen ${ago(d.last_seen_at)}`) : null),
          d.device_id === r.current ? null : h("button", {
            type: "button",
            class: "btn small quiet danger",
            dataset: { tap: "extended" },
            onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, async () => {
              if (!(await confirmDialog("Remove this device?", `${d.name} will need a new pairing code.`, "Remove", true))) return;
              await api.del(`/api/devices/${d.device_id}`).catch(fail);
              await loadDevices();
            }),
          }, "Remove")))
      : h("p", { class: "muted" }, "No paired devices yet."));
  };

  const loadDevices = async (): Promise<void> => {
    try {
      const r = await api.get<{ devices: DeviceRow[]; current: string }>("/api/devices");
      if (disposed) return;
      lastDevices = r;
      renderDevicesList(r);
    } catch (err) {
      if (disposed) return;
      fail(err);
      showSkeletonError(devices, "Couldn't load devices.", () => {
        replace(devices, skeletonLines(["50%", "82%", "64%"], { compact: true, label: "Loading devices" }));
        void loadDevices();
      });
    }
  };

  const loadUsers = async (): Promise<void> => {
    try {
      const r = await api.get<{ users: UserInfo[]; current: UserInfo }>("/api/users");
      if (disposed) return;
      const prevMulti = knownUsersCount > 1;
      knownUsersCount = r.users.length;
      const current = r.current;
      const activeOwners = r.users.filter((u) => u.role === "owner" && !u.disabled_at).length;
      replace(people, r.users.length
        ? r.users.map((u) => {
            const isDisabled = Boolean(u.disabled_at);
            const isSelf = u.id === current.id;
            const isSoleActiveOwner = !isDisabled && u.role === "owner" && activeOwners <= 1;
            const canPair = !isDisabled && (current.role === "owner" || isSelf);
            const pill = isDisabled
              ? h("span", { class: "tag person-disabled" }, "Disabled")
              : h("span", { class: ["tag", u.role === "owner" && "next"] }, u.role === "owner" ? "Owner" : "Member");
            const actions: (Node | null)[] = [];
            if (canPair) {
              actions.push(h("button", {
                type: "button",
                class: "btn small",
                dataset: { tap: "extended" },
                onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => mintPairingCode(u)),
              }, "Pair device"));
            }
            if (current.role === "owner") {
              if (isDisabled) {
                actions.push(h("button", {
                  type: "button",
                  class: "btn small",
                  dataset: { tap: "extended" },
                  onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, async () => {
                    try {
                      await api.patch(`/api/users/${encodeURIComponent(u.id)}`, { disabled: false });
                      await Promise.all([loadState(), loadUsers(), loadDevices()]);
                      if (!disposed) toast(`${u.name} re-enabled`);
                    } catch (err) { fail(err); }
                  }),
                }, "Re-enable"));
              } else if (!isSoleActiveOwner) {
                actions.push(h("button", {
                  type: "button",
                  class: "btn small danger",
                  dataset: { tap: "extended" },
                  onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, async () => {
                    if (!(await confirmDialog(`Disable ${u.name}?`, `${u.name}'s paired devices will be signed out right away.`, "Disable", true))) return;
                    try {
                      await api.patch(`/api/users/${encodeURIComponent(u.id)}`, { disabled: true });
                      await Promise.all([loadState(), loadUsers(), loadDevices()]);
                      if (!disposed) toast(`${u.name} disabled`);
                    } catch (err) { fail(err); }
                  }),
                }, "Disable"));
              }
            }
            return h("div", { class: ["person", isDisabled && "disabled"], dataset: { userId: u.id } },
              h("div", { class: "person-info" },
                h("span", { class: "n" }, isSelf ? `${u.name} (you)` : u.name),
                pill),
              actions.length ? h("div", { class: "person-actions" }, ...actions) : null);
          })
        : h("p", { class: "muted" }, "No people yet."));
      if (lastDevices && prevMulti !== (knownUsersCount > 1)) renderDevicesList(lastDevices);
    } catch (err) {
      if (disposed) return;
      fail(err);
      showSkeletonError(people, "Couldn't load people.", () => {
        replace(people, skeletonLines(["42%", "78%", "60%"], { compact: true, label: "Loading people" }));
        void loadUsers();
      });
    }
  };

  let addPersonForm: HTMLElement | null = null;
  if (isOwner) {
    const nameInput = h("input", { class: "field", placeholder: "Name", "aria-label": "Person's name" }) as HTMLInputElement;
    const roleSelect = h("select", { class: "field", "aria-label": "Role" },
      h("option", { value: "member", selected: true }, "Member"),
      h("option", { value: "owner" }, "Owner")) as HTMLSelectElement;
    const addBtn = h("button", { type: "submit", class: "btn primary" }, icon("plus", 14), "Add person") as HTMLButtonElement;
    addPersonForm = h("form", {
      class: "add-person-form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const name = nameInput.value.trim();
        if (!name) {
          nameInput.focus();
          return;
        }
        await withButtonLoading(addBtn, async () => {
          try {
            const created = await api.post<{ user: UserInfo }>("/api/users", { name, role: roleSelect.value });
            const paired = await api.post<{ code: string; minutes: number; user_id: string }>("/api/pairing-codes", { user_id: created.user.id });
            renderPairingCode(created.user.name, paired);
            nameInput.value = "";
            roleSelect.value = "member";
            await Promise.all([loadState(), loadUsers(), loadDevices()]);
            if (!disposed) toast(`Added ${created.user.name}`);
          } catch (err) {
            fail(err);
          }
        }, "Adding…");
      },
    }, nameInput, roleSelect, addBtn);
  }

  void loadUsers();
  void loadDevices();

  const layoutCard = isOwner
    ? h("section", { class: "card", id: "settings-layout" },
        h("h2", { class: "sec" }, "Layout"),
        h("p", { class: "muted" }, "Which folders and pages have their own agent."),
        lostAgentsView(cleanups),
        layoutView(() => disposed))
    : h("section", { class: "card", id: "settings-layout" },
        h("h2", { class: "sec" }, "Layout"),
        h("p", { class: "muted" }, "Managed by an owner."));

  let lastSig = usersSig(s.user, s.users);

  const appearanceCard = h("section", { class: "card", id: "settings-appearance" },
    h("h2", { class: "sec" }, "Appearance"),
    h("p", { class: "muted" }, rooms ? "Follow this device’s theme or choose one for Peers." : "Follow your computer or choose day or night."),
    h("div", { class: "field" }, theme),
    duoField);

  const youCard = h("section", { class: "card", id: "settings-you" },
    h("h2", { class: "sec" }, "You", roleTag),
    h("div", { class: "field" }, h("label", null, "Your name, as agents address you"), owner));

  const notifStatusTag = h("span", { class: "tag hidden" }, "Paused");
  const notifHint = h("span", null, "This device");
  const notifications = notificationsView(() => disposed, (paused) => {
    notifStatusTag.classList.toggle("hidden", !paused);
  }, (label) => { notifHint.textContent = label; });
  const notificationsCard = h("section", { class: "card", id: "settings-notifications" },
    h("h2", { class: "sec" }, "Notifications", notifStatusTag),
    notifications);
  const briefCard = s.user?.role === "owner" ? morningBriefCard(cleanups) : null;

  const selfPair = rooms && s.user && !s.user.disabled_at
    ? h("button", {
        type: "button",
        class: "btn small rooms-pair-another",
        dataset: { tap: "extended" },
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, async () => {
          const me = store.get().user;
          if (me) await mintPairingCode(me);
        }),
      }, icon("plus", 14), "Pair another device")
    : null;
  const peopleCard = rooms
    ? h("section", { class: "card", id: "settings-people" },
        h("h2", { class: "sec" }, "People and devices"),
        h("p", { class: "muted rooms-access-scope" }, isOwner
          ? "Owners add people, change roles and remove anyone’s devices. Keep at least one active owner."
          : "You can pair and remove your own devices. An owner manages people, agents, layout and shared connections."),
        h("div", { class: "settings-sub" },
          h("div", { class: "rooms-sub-head" },
            h("h3", { class: "sub-sec" }, isOwner ? "Devices" : "My devices"),
            selfPair),
          h("p", { class: "muted rooms-sub-note" }, "Uses a one-time code that works once, for 10 minutes."),
          codeSlot,
          devices),
        h("div", { class: "settings-sub" },
          h("h3", { class: "sub-sec" }, "People"),
          people,
          addPersonForm),
        h("details", { class: "settings-help" },
          h("summary", null, "HTTPS setup commands"),
          h("p", null,
            "Pair a phone over HTTPS with ", h("code", null, "tailscale serve --bg 4777"),
            " and ", h("code", null, "peers up --origin"), ".")))
    : h("section", { class: "card", id: "settings-people" },
    h("h2", { class: "sec" }, "People & Devices"),
    h("p", { class: "muted" }, "Pair a phone or tablet to use Peers on the go."),
    h("details", { class: "settings-help" },
      h("summary", null, "HTTPS setup commands"),
      h("p", null,
        "Pair a phone over HTTPS with ", h("code", null, "tailscale serve --bg 4777"),
        " and ", h("code", null, "peers up --origin"), ".")),
    h("div", { class: "settings-sub" },
      h("h3", { class: "sub-sec" }, "People"),
      people,
      addPersonForm),
    codeSlot,
    h("div", { class: "settings-sub" },
      h("h3", { class: "sub-sec" }, "Devices"),
      devices));

  const useCard = renderVaultUsageCard(() => disposed, rooms ? { title: "This month by agent" } : undefined);
  const trialCard = roomsTrialCard();

  if (rooms) {
    const showConnections = canUseConnections(s);
    const requested = takeRequestedSettingsSection();
    if (requested) roomsOpenSection = requested;
    if (!showConnections && roomsOpenSection === "connections") roomsOpenSection = null;
    const usageHint = h("span", null, "Time and reported tokens");
    const usagePane = h("section", { class: "card rooms-usage-pane", id: "settings-usage" },
      h("h2", { class: "sec" }, "Usage"),
      renderUsageToday(() => disposed, { owner: isOwner, onSummary: (text) => { usageHint.textContent = text; } }),
      useCard);
    const themeHint = h("span", null, themeLabel(s.theme));
    cleanups.push(store.on(["theme"], (cur) => { themeHint.textContent = themeLabel(cur.theme); }));
    const youHint = h("span", null, s.user?.name ?? s.vault?.owner ?? "Your name for agents");
    const connectionsHint = h("span", null, "Outside assistants");
    const connectionsPane = showConnections
      ? connectionsSection({
          onHint: (text) => { connectionsHint.textContent = text; },
          onProposalsChange: () => { void loadToday(true).catch(fail); },
        })
      : null;
    if (connectionsPane) cleanups.push(connectionsPane.dispose);
    const view = roomsSettingsView({
      sections: settingsSections({ owner: isOwner, brief: Boolean(briefCard), trial: true, connections: showConnections }),
      panes: {
        appearance: appearanceCard,
        you: youCard,
        notifications: notificationsCard,
        usage: usagePane,
        brief: briefCard,
        // Members get no administration screens at all, not locked ones (SPEC §7).
        agents: isOwner ? agentsCard : null,
        connections: connectionsPane?.el ?? null,
        people: peopleCard,
        layout: isOwner ? layoutCard : null,
        trial: trialCard,
      },
      hints: {
        appearance: themeHint,
        you: youHint,
        notifications: notifHint,
        usage: usageHint,
        ...(showConnections ? { connections: connectionsHint } : {}),
      },
      initial: roomsOpenSection,
      onOpen: (id) => {
        roomsOpenSection = id;
        if (id === "connections") connectionsPane?.onEnterSection();
        else connectionsPane?.onLeaveSection();
      },
    });
    return {
      nodes: [view],
      onUsersChange: (cur) => {
        syncRoleTag(cur.user, cur.users);
        if (document.activeElement !== owner && cur.user?.name) owner.value = cur.user.name;
        if (cur.user?.name) youHint.textContent = cur.user.name;
        const nextSig = usersSig(cur.user, cur.users);
        if (nextSig !== lastSig) {
          lastSig = nextSig;
          void loadUsers();
          void loadDevices();
        }
      },
      dispose: () => {
        disposed = true;
        for (const fn of cleanups) fn();
      },
    };
  }

  const navItems: [string, string][] = [
    ["settings-appearance", "Appearance"],
    ["settings-you", "You"],
    ["settings-notifications", "Notifications"],
    ...(briefCard ? [["settings-morning-brief", "Morning brief"] as [string, string]] : []),
    ["settings-agents", "Agents"],
    ["settings-use", "Use"],
    ["settings-people", "People & Devices"],
    ["settings-layout", "Layout"],
  ];
  const navButtons: HTMLButtonElement[] = [];
  const setActiveNav = (activeId: string): void => {
    for (const btn of navButtons) {
      if (btn.dataset.target === activeId) btn.setAttribute("aria-current", "true");
      else btn.removeAttribute("aria-current");
    }
  };
  const settingsNav = h("nav", { class: "settings-nav", "aria-label": "Settings sections" },
    navItems.map(([targetId, label], idx) => {
      const btn = h("button", {
        type: "button",
        class: "chip",
        dataset: { target: targetId },
        ...(idx === 0 ? { "aria-current": "true" } : {}),
        onclick: () => {
          setActiveNav(targetId);
          const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          document.getElementById(targetId)?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
        },
      }, label) as HTMLButtonElement;
      navButtons.push(btn);
      return btn;
    }));

  if (typeof IntersectionObserver !== "undefined") {
    const visibleIds = new Set<string>();
    const io = new IntersectionObserver((entries) => {
      if (disposed) return;
      for (const e of entries) {
        if (e.isIntersecting) visibleIds.add(e.target.id);
        else visibleIds.delete(e.target.id);
      }
      const first = navItems.find(([id]) => visibleIds.has(id));
      if (first) setActiveNav(first[0]);
    }, { rootMargin: "-10% 0px -65% 0px", threshold: 0 });
    queueMicrotask(() => {
      if (disposed) return;
      for (const [id] of navItems) {
        const el = document.getElementById(id);
        if (el) io.observe(el);
      }
    });
    cleanups.push(() => io.disconnect());
  }

  return {
    nodes: [
      h("h1", null, "Settings"),
      settingsNav,
      h("div", { class: "settings-grid" },
        h("div", { class: "settings-col" }, appearanceCard, youCard, notificationsCard, briefCard, agentsCard),
        h("div", { class: "settings-col" }, useCard, peopleCard, layoutCard, trialCard)),
    ],
    onUsersChange: (cur) => {
      syncRoleTag(cur.user, cur.users);
      if (document.activeElement !== owner && cur.user?.name) {
        owner.value = cur.user.name;
      }
      const nextSig = usersSig(cur.user, cur.users);
      if (nextSig !== lastSig) {
        lastSig = nextSig;
        void loadUsers();
        void loadDevices();
      }
    },
    dispose: () => {
      disposed = true;
      for (const fn of cleanups) fn();
    },
  };
}

function morningBriefCard(cleanups: (() => void)[]): HTMLElement {
  const LABEL = "Write a brief each morning";
  const messages: Record<BriefStart, string> = {
    started: "Writing today's brief…",
    off: "Turn on the morning brief first.",
    paused: "The vault agent is paused.",
    already: "Today's run has already started.",
    busy: "Starting today's brief…",
    empty: "There's nothing to tell today.",
    not_due: "The brief couldn't start. Check the time and try again.",
    failed: "Today's brief failed.",
  };
  let busy = false;
  let message = "";
  const save = async (settings: BriefSettings): Promise<void> => {
    if (busy) return;
    busy = true;
    message = "";
    sync(store.get());
    try { await saveBriefSettings(settings); } catch (err) { fail(err); }
    busy = false;
    sync(store.get());
  };
  const setting = (s: State): BriefSettings => s.briefSettings ?? { enabled: false, at: "07:00" };
  const sw = h("button", {
    class: "switch", type: "button", role: "switch", "aria-label": LABEL, dataset: { tap: "extended" },
    onclick: () => {
      const current = setting(store.get());
      void save({ ...current, enabled: !current.enabled });
    },
  });
  const input = h("input", { type: "time", "aria-label": "Morning brief time", required: true });
  input.addEventListener("change", () => {
    const current = setting(store.get());
    if (input.value && input.validity.valid) void save({ ...current, at: input.value });
    else input.value = current.at;
  });
  const status = h("p", { class: "muted brief-setting-status", role: "status" });
  const conversation = h("button", { class: "btn quiet brief-setting-open", type: "button", onclick: () => {
    const thread = store.get().briefStatus?.conversation;
    if (thread) openAgentChat(thread.bot_id, thread.thread_id, { brief: true });
  } }, "Open conversation");
  const timeZone = h("p", { class: "push-quiet-tz" });
  const cost = h("p", { class: "muted" });
  const write = h("button", {
    class: "btn", type: "button", onclick: async () => {
      if (busy) return;
      busy = true;
      message = "Starting today's brief…";
      sync(store.get());
      try { message = messages[await writeMorningBrief()]; } catch (err) { message = ""; fail(err); }
      busy = false;
      sync(store.get());
    },
  }, "Write today's now");
  const sync = (s: State): void => {
    const { enabled, at } = setting(s);
    const latest = s.briefStatus;
    const name = s.bots.find((b) => b.kind === "vault")?.name ?? "the vault agent";
    sw.classList.toggle("on", enabled);
    sw.setAttribute("aria-checked", String(enabled));
    sw.disabled = busy;
    input.disabled = busy;
    if (input.value !== at && (busy || document.activeElement !== input)) input.value = at;
    write.hidden = !enabled || !!latest?.ready;
    write.disabled = busy || !!latest?.paused || !!latest?.attempted;
    if (latest?.ready || !enabled) message = "";
    const detail = latest?.detail;
    status.textContent = !enabled ? "" : latest?.paused ? messages.paused
      : detail === "waiting" ? "Today's brief is waiting for you."
      : detail === "failed" ? messages.failed
      : detail === "unreadable" ? "Today's brief data couldn't be read. The next brief is tomorrow."
      : detail === "spent" ? "Today's brief has already used its run."
      : detail === "working" ? messages.started
      : detail === "empty" ? latest?.attempted ? "Today's brief had no usable lines." : messages.empty
      : latest?.ready ? "Today's brief is ready." : message || "The morning brief is scheduled.";
    status.hidden = !status.textContent;
    conversation.hidden = !enabled || !latest?.conversation;
    timeZone.textContent = `Time zone: ${s.vault?.tz ?? "UTC"}`;
    cost.textContent = `Starts one run of ${name} a day on your plan.`;
  };
  sync(store.get());
  cleanups.push(store.on(["briefSettings", "briefStatus", "vault", "bots"], sync));
  return h("section", { class: "card", id: "settings-morning-brief" },
    h("h2", { class: "sec" }, "Morning brief"),
    h("div", { class: "switch-row" }, h("div", { class: "switch-info" }, h("div", { class: "switch-label" }, LABEL)), sw),
    h("div", { class: "push-quiet-fields" }, h("label", { class: "field" }, h("span", { class: "label" }, "Brief time"), input)),
    timeZone, cost, write, status, conversation);
}

export function renderSettings(): Node {
  const root = h("div", { class: "settings" });
  let renderedRole: UserInfo["role"] | null = null;
  let renderedUserId: string | null = null;
  let renderedVaultId: string | null = null;
  let renderedConnections = false;
  let onUsersChange: ((cur: State) => void) | null = null;
  let dispose: (() => void) | null = null;

  const populate = (): void => {
    dispose?.();
    dispose = null;
    const s = store.get();
    renderedRole = s.user?.role ?? null;
    renderedUserId = s.user?.id ?? null;
    renderedVaultId = s.vault?.id ?? null;
    renderedConnections = canUseConnections(s);
    const built = buildSettingsContent(s);
    onUsersChange = built.onUsersChange;
    dispose = built.dispose;
    replace(root, ...built.nodes);
  };

  populate();

  const unsub = store.on(["route", "user", "users", "vault", "needsPairing"], (cur) => {
    if (!root.isConnected || cur.route.view !== "settings") {
      if (roomsOpenSection === "connections") roomsOpenSection = null;
      dispose?.();
      dispose = null;
      unsub();
      return;
    }
    if (cur.needsPairing) {
      dispose?.();
      dispose = null;
      if (roomsOpenSection === "connections") roomsOpenSection = null;
      return;
    }
    const nextRole = cur.user?.role ?? null;
    const nextUserId = cur.user?.id ?? null;
    const nextVaultId = cur.vault?.id ?? null;
    const nextConnections = canUseConnections(cur);
    if (
      nextRole !== renderedRole
      || nextUserId !== renderedUserId
      || nextVaultId !== renderedVaultId
      || nextConnections !== renderedConnections
    ) {
      if (
        !nextConnections
        || nextUserId !== renderedUserId
        || nextVaultId !== renderedVaultId
      ) {
        if (roomsOpenSection === "connections") roomsOpenSection = null;
      }
      populate();
      return;
    }
    onUsersChange?.(cur);
  });

  return root;
}

// ------------------------------------------------------------------ notifications (ADR 0020)

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const b64 = (base64Url + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function isIosBrowserNotStandalone(): boolean {
  const ua = navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIos) return false;
  const standalone = window.matchMedia?.("(display-mode: standalone)")?.matches === true
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return !standalone;
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function notificationsView(
  isDisposed: () => boolean,
  onPausedChange?: (paused: boolean) => void,
  onState?: (label: string) => void,
): HTMLElement {
  const host = h("div", { class: "push-settings" },
    skeletonLines(["46%", "78%", "62%"], { compact: true, label: "Loading notification settings" }));

  const tz = browserTimeZone();
  let promptDismissed = false;

  const browserPushSubscription = async (): Promise<{ checked: boolean; hasSub: boolean }> => {
    const hasPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    if (!hasPush || isIosBrowserNotStandalone() || Notification.permission !== "granted") {
      return { checked: false, hasSub: false };
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
      return { checked: true, hasSub: Boolean(sub) };
    } catch {
      return { checked: false, hasSub: false };
    }
  };

  const render = (info: PushStatus, hasBrowserSub: boolean): void => {
    if (isDisposed()) return;
    let prefs: PushPrefs = {
      asks: info.prefs.asks,
      waiting: info.prefs.waiting,
      replies: info.prefs.replies,
      failures: info.prefs.failures,
      ...(typeof info.prefs.brief === "boolean" ? { brief: info.prefs.brief } : {}),
      quiet: info.prefs.quiet ? { ...info.prefs.quiet } : null,
    };

    const iosNotInstalled = isIosBrowserNotStandalone();
    const hasPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    const permission = hasPush ? Notification.permission : "default";

    let stateNode: Node | string = "Off";
    let stateOn = false;
    let canEnable = false;

    if (iosNotInstalled) {
      stateNode = "Add Peers to your Home Screen, then turn notifications on there";
    } else if (!hasPush) {
      stateNode = "This browser does not support push notifications.";
    } else if (!info.available) {
      const frag = document.createDocumentFragment();
      frag.append(
        "Notifications require an HTTPS address.",
        h("details", { class: "settings-help", style: { marginTop: "6px", marginBottom: "0" } },
          h("summary", null, "How to enable HTTPS"),
          h("p", null, "Start Peers with ", h("code", null, "--origin https://…"), ".")),
      );
      stateNode = frag;
    } else if (permission === "denied") {
      stateNode = "Notifications are blocked in your browser's settings.";
    } else if (info.subscribed && hasBrowserSub && permission === "granted") {
      stateNode = "On for this device";
      stateOn = true;
    } else {
      stateNode = promptDismissed ? "You didn't allow notifications yet." : "Off";
      canEnable = true;
    }

    const stateLine = h("p", { class: ["push-state", stateOn && "on"] }, stateNode);
    const errorLine = info.subscribed && info.last_error
      ? h("p", { class: "push-error", role: "status" }, `Last delivery failed: ${info.last_error}`)
      : null;

    const turnOn = async (): Promise<void> => {
      if (!info.public_key) {
        toast("Push notifications are not available here", { error: true });
        return;
      }
      promptDismissed = false;
      // Ask for permission synchronously inside the click handler (required on iOS Safari).
      let perm: NotificationPermission;
      try {
        perm = await Notification.requestPermission();
      } catch (err) {
        fail(err);
        return;
      }
      if (isDisposed()) return;
      if (perm !== "granted") {
        if (perm === "default") promptDismissed = true;
        await load();
        return;
      }
      try {
        let reg = await navigator.serviceWorker.getRegistration();
        if (!reg) reg = await navigator.serviceWorker.register("/sw.js");
        const readyReg = await navigator.serviceWorker.ready;
        let sub = await readyReg.pushManager.getSubscription();
        const wantKey = base64UrlToUint8Array(info.public_key);
        if (sub?.options?.applicationServerKey) {
          const cur = new Uint8Array(sub.options.applicationServerKey);
          const same = cur.length === wantKey.length && cur.every((b, i) => b === wantKey[i]);
          if (!same) {
            await sub.unsubscribe().catch(() => {});
            sub = null;
          }
        }
        if (!sub) {
          sub = await readyReg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: wantKey,
          });
        }
        const json = sub.toJSON();
        if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
          throw new Error("This browser returned an incomplete push subscription.");
        }
        await api.put("/api/push/subscription", {
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        });
        if (isDisposed()) return;
        toast("Notifications turned on");
        await load();
      } catch (err) {
        fail(err);
        if (!isDisposed()) await load();
      }
    };

    const turnOff = async (): Promise<void> => {
      promptDismissed = false;
      try {
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.getRegistration().catch(() => undefined);
          const sub = await reg?.pushManager?.getSubscription().catch(() => null);
          await sub?.unsubscribe().catch(() => {});
        }
        await api.del("/api/push/subscription");
        if (isDisposed()) return;
        toast("Notifications turned off on this device");
        await load();
      } catch (err) {
        fail(err);
      }
    };

    const sendTest = async (): Promise<void> => {
      try {
        const res = await api.post<{ ok: boolean; error?: string }>("/api/push/test");
        if (isDisposed()) return;
        if (res.ok) {
          toast("Test notification sent");
          if (info.last_error) await load();
        } else {
          toast(res.error || "Could not send a test notification", { error: true });
          await load();
        }
      } catch (err) {
        fail(err);
      }
    };

    const actions: Node[] = [];
    if (stateOn) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn",
          onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, sendTest, "Sending…"),
        }, "Send a test"),
        h("button", {
          type: "button",
          class: "btn quiet",
          onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, turnOff, "Turning off…"),
        }, "Turn off on this device"),
      );
    } else if (canEnable) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn primary",
          onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, turnOn, "Turning on…"),
        }, "Turn on notifications"),
      );
    } else if (info.subscribed) {
      actions.push(
        h("button", {
          type: "button",
          class: "btn quiet",
          onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, turnOff, "Turning off…"),
        }, "Turn off on this device"),
      );
    }

    const unavailable = iosNotInstalled || !hasPush || !info.available || permission === "denied";
    onPausedChange?.(unavailable);
    // A paused device, a failing subscription and a plain "off" are different states (SPEC §7).
    onState?.(unavailable ? "Paused on this device"
      : stateOn && info.last_error ? "On, last delivery failed"
      : stateOn ? "On for this device"
      : "Off on this device");

    const makeKindSwitch = (key: "asks" | "waiting" | "replies" | "failures" | "brief", label: string): HTMLElement => {
      const sw = h("button", {
        type: "button",
        class: ["switch", prefs[key] && "on"],
        role: "switch",
        dataset: { tap: "extended", pushKind: key },
        "aria-checked": prefs[key] ? "true" : "false",
        "aria-label": label,
        onclick: async () => {
          const prev = prefs[key];
          const next = !prev;
          prefs = { ...prefs, [key]: next };
          sw.classList.toggle("on", next);
          sw.setAttribute("aria-checked", next ? "true" : "false");
          try {
            const res = await api.patch<{ prefs: PushPrefs }>("/api/push/prefs", { [key]: next });
            if (!isDisposed() && res.prefs) prefs = res.prefs;
          } catch (err) {
            if (!isDisposed() && prev !== undefined) {
              prefs = { ...prefs, [key]: prev };
              sw.classList.toggle("on", prev);
              sw.setAttribute("aria-checked", prev ? "true" : "false");
            }
            fail(err);
          }
        },
      }) as HTMLButtonElement;
      return h("div", { class: "switch-row" },
        h("div", { class: "switch-info" }, h("div", { class: "switch-label" }, label)),
        sw);
    };

    const switches = h("div", { class: ["push-switches", unavailable && "is-unavailable"] },
      unavailable ? h("p", { class: "push-paused-note" }, "Saved preferences — delivery is paused until notifications are enabled.") : null,
      makeKindSwitch("asks", "An agent asks a question"),
      makeKindSwitch("waiting", "An agent needs your OK"),
      makeKindSwitch("replies", "An agent replied"),
      makeKindSwitch("failures", "A run failed"),
      typeof prefs.brief === "boolean" ? makeKindSwitch("brief", "Morning brief") : null);

    let quietEnabled = Boolean(prefs.quiet);
    const fromInput = h("input", {
      type: "time",
      value: prefs.quiet?.from ?? "22:00",
      disabled: !quietEnabled,
      "aria-label": "Quiet hours from",
    }) as HTMLInputElement;
    const toInput = h("input", {
      type: "time",
      value: prefs.quiet?.to ?? "07:00",
      disabled: !quietEnabled,
      "aria-label": "Quiet hours to",
    }) as HTMLInputElement;
    const tzText = h("p", { class: "push-quiet-tz" }, `Time zone: ${tz}`);

    const quietFields = h("div", { class: ["push-quiet-fields", !quietEnabled && "is-off"] },
      h("div", { class: "field" }, h("label", null, "From"), fromInput),
      h("div", { class: "field" }, h("label", null, "To"), toInput));

    const syncQuietUi = (): void => {
      quietSw.classList.toggle("on", quietEnabled);
      quietSw.setAttribute("aria-checked", quietEnabled ? "true" : "false");
      fromInput.disabled = !quietEnabled;
      toInput.disabled = !quietEnabled;
      quietFields.classList.toggle("is-off", !quietEnabled);
    };

    const saveQuiet = async (enabled: boolean): Promise<void> => {
      const from = fromInput.value || "22:00";
      const to = toInput.value || "07:00";
      if (enabled && from === to) {
        toast("Quiet hours start and end must be different", { error: true });
        return;
      }
      const prevQuiet = prefs.quiet;
      const prevEnabled = quietEnabled;
      quietEnabled = enabled;
      syncQuietUi();
      try {
        const res = await api.patch<{ prefs: PushPrefs }>("/api/push/prefs", {
          quiet: enabled ? { from, to, tz } : null,
        });
        if (!isDisposed() && res.prefs) {
          prefs = res.prefs;
          quietEnabled = Boolean(res.prefs.quiet);
          syncQuietUi();
        }
      } catch (err) {
        if (!isDisposed()) {
          prefs = { ...prefs, quiet: prevQuiet };
          quietEnabled = prevEnabled;
          if (prevQuiet) {
            fromInput.value = prevQuiet.from;
            toInput.value = prevQuiet.to;
          }
          syncQuietUi();
        }
        fail(err);
      }
    };

    const quietSw = h("button", {
      type: "button",
      class: ["switch", quietEnabled && "on"],
      role: "switch",
      dataset: { tap: "extended", pushQuiet: "1" },
      "aria-checked": quietEnabled ? "true" : "false",
      "aria-label": "Quiet hours",
      onclick: () => void saveQuiet(!quietEnabled),
    }) as HTMLButtonElement;

    fromInput.addEventListener("change", () => { if (quietEnabled) void saveQuiet(true); });
    toInput.addEventListener("change", () => { if (quietEnabled) void saveQuiet(true); });

    const quietBlock = h("div", { class: ["push-quiet", unavailable && "is-unavailable"] },
      h("div", { class: "switch-row" },
        h("div", { class: "switch-info" },
          h("div", { class: "switch-label" }, "Quiet hours"),
          h("span", { class: "switch-desc" }, "Hold notifications until quiet hours end.")),
        quietSw),
      quietFields,
      tzText);

    replace(host,
      stateLine,
      errorLine,
      actions.length ? h("div", { class: "push-actions" }, ...actions) : null,
      switches,
      quietBlock);
  };

  const load = async (): Promise<void> => {
    try {
      let info = await api.get<PushStatus>("/api/push");
      if (isDisposed()) return;
      // WebKit can stall the whole page querying PushManager on an unpaired
      // subscription. Only reconcile a registration the server actually has,
      // with push available and browser permission granted. Never treat an
      // unavailable check as proof that an existing subscription is gone.
      const browserSub = info.available && info.subscribed
        ? await browserPushSubscription() : { checked: false, hasSub: false };
      if (isDisposed()) return;
      if (info.subscribed && browserSub.checked && !browserSub.hasSub) {
        await api.del("/api/push/subscription").catch(() => {});
        if (isDisposed()) return;
        const { last_error: _ignored, ...rest } = info;
        info = { ...rest, subscribed: false };
      }
      render(info, browserSub.hasSub);
    } catch (err) {
      if (isDisposed()) return;
      fail(err);
      onState?.("Couldn't check this device");
      showSkeletonError(host, "Couldn't load notification settings.", () => {
        replace(host, skeletonLines(["46%", "78%", "62%"], { compact: true, label: "Loading notification settings" }));
        void load();
      });
    }
  };

  void load();
  return host;
}

// ------------------------------------------------------------------ the bots' sign-ins

type Agent = {
  provider: "claude" | "codex" | "antigravity";
  signed_in: boolean;
  login?: { status: string; url?: string; code?: string; needs_code?: boolean; message?: string };
};

const AGENT_NAME: Record<string, string> = {
  claude: "Claude (Claude Code)",
  codex: "Codex (ChatGPT)",
  antigravity: "Antigravity (Google)",
};

/**
 * Sign the bots' own Claude Code, Codex and Antigravity in from here, so a container install
 * never needs a terminal (ADR 0004, ADR 0015). The login runs where the bots run; this view
 * relays links and codes.
 */
function signInView(onSignedInChange?: () => void): { el: HTMLElement; dispose: () => void } {
  const host = h("div", { class: "signins" },
    h("p", { class: "muted" }, h("span", { class: "shimmer-text" }, "Checking sign-ins…")),
    skeletonLines(["48%", "76%"], { compact: true, label: "Checking sign-ins" }));
  let timer: number | undefined;
  let disposed = false;
  const prevSignedIn = new Map<string, boolean>();
  const prevLoginStatus = new Map<string, string | undefined>();
  const load = async (): Promise<void> => {
    clearTimeout(timer);
    if (disposed || (!host.isConnected && timer !== undefined)) return;
    try {
      const r = await api.get<{ providers: Agent[] }>("/api/providers");
      if (disposed) return;
      let becameSignedIn = false;
      for (const a of r.providers) {
        const prev = prevSignedIn.get(a.provider);
        const prevStatus = prevLoginStatus.get(a.provider);
        if ((prev === false && a.signed_in) || (prevStatus && prevStatus !== "done" && a.login?.status === "done")) {
          becameSignedIn = true;
        }
        prevSignedIn.set(a.provider, a.signed_in);
        prevLoginStatus.set(a.provider, a.login?.status);
      }
      if (becameSignedIn) onSignedInChange?.();
      replace(host, r.providers.map(row));
      // While a sign-in waits, look again; it finishes on another device or tab.
      if (r.providers.some((a) => a.login?.status === "waiting" || a.login?.status === "starting")) timer = window.setTimeout(() => void load(), 2000);
    } catch (err) {
      if (disposed) return;
      fail(err);
      showSkeletonError(host, "Couldn't check sign-ins.", () => {
        replace(host,
          h("p", { class: "muted" }, h("span", { class: "shimmer-text" }, "Checking sign-ins…")),
          skeletonLines(["48%", "76%"], { compact: true, label: "Checking sign-ins" }));
        void load();
      });
    }
  };
  const start = async (p: Agent["provider"]): Promise<void> => {
    try {
      await api.post(`/api/providers/${p}/login`);
      await load();
    } catch (err) { fail(err); }
  };
  const cancel = async (p: Agent["provider"]): Promise<void> => {
    try {
      await api.post(`/api/providers/${p}/cancel`);
      await load();
    } catch (err) { fail(err); }
  };
  const row = (a: Agent): HTMLElement => {
    const l = a.login;
    const waiting = l?.status === "waiting" || l?.status === "starting";
    const failed = l?.status === "failed" && !a.signed_in;
    const body: Node[] = [];
    let codeInput: HTMLInputElement | undefined;
    if (waiting && l?.url) {
      const linkLabel = a.provider === "claude"
        ? "the Claude sign-in page"
        : a.provider === "codex"
          ? "the OpenAI device page"
          : "the Google sign-in page";
      const suffix = a.provider === "claude"
        ? " and sign in with the account the agents should use."
        : a.provider === "antigravity"
          ? " and sign in with the Google account the agents should use."
          : " and sign in.";
      body.push(h("p", null, "1. Open ", h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, linkLabel), suffix));
      if (a.provider === "codex" && l.code) {
        body.push(h("p", null, "2. Enter this code there:"), h("div", { class: "code-box" }, l.code),
          h("p", { class: "muted" }, "This page updates when the sign-in finishes."));
      } else if (l.needs_code) {
        const prompt = a.provider === "antigravity"
          ? "2. Copy the code from the Antigravity page (or its full URL) and paste it here:"
          : "2. Copy the code it shows and paste it here:";
        const placeholder = a.provider === "antigravity"
          ? "Paste the code or callback URL"
          : "Paste the code from the page";
        codeInput = h("input", { placeholder, "aria-label": "Sign-in code", autocomplete: "off" }) as HTMLInputElement;
        const submitBtn = h("button", { type: "button", class: "btn primary" }, "Sign in") as HTMLButtonElement;
        const submit = async (): Promise<void> => {
          if (!codeInput?.value.trim()) return;
          await withButtonLoading(submitBtn, async () => {
            try {
              await api.post(`/api/providers/${a.provider}/code`, { code: codeInput!.value.trim() });
              codeInput!.value = "";
              toast("Checking the code…");
              await load();
            } catch (err) { fail(err); }
          }, "Signing in…");
        };
        submitBtn.onclick = () => void submit();
        codeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } });
        body.push(h("p", null, prompt),
          h("div", { class: "field-row" }, codeInput, submitBtn));
      } else {
        body.push(h("p", { class: "muted" }, h("span", { class: "shimmer-text" }, l.message ?? "Checking…")));
      }
      body.push(h("button", {
        type: "button",
        class: "btn small",
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => cancel(a.provider), "Cancelling…"),
      }, "Cancel"));
    } else if (waiting) {
      body.push(h("p", { class: "muted" }, h("span", { class: "shimmer-text" }, l?.message ?? "Starting the sign-in…")));
    }

    const waitLabel = l?.status === "starting"
      ? "Starting…"
      : !l?.needs_code && !l?.code
        ? "Finishing sign-in…"
        : "Waiting for the code";
    const stateEl = waiting
      ? h("span", { class: "state needs" }, waitLabel)
      : failed
        ? h("span", { class: "state needs" }, l?.message ?? "Sign-in failed")
        : a.signed_in
          ? h("span", { class: "signin-state muted" }, "Signed in")
          : h("span", { class: "state needs" }, "Not signed in");

    const actionBtn = waiting && l?.needs_code
      ? h("button", { type: "button", class: "btn small", onclick: () => codeInput?.focus() }, "Enter code")
      : waiting
        ? h("button", {
            type: "button",
            class: "btn small",
            onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => cancel(a.provider), "Cancelling…"),
          }, "Cancel")
        : h("button", {
            type: "button",
            class: "btn small",
            onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => start(a.provider), "Starting…"),
          }, a.signed_in ? "Sign in again" : "Sign in");

    return h("div", { class: "signin-row" },
      h("div", { class: "signin-head" },
        h("div", { class: "signin-info" },
          h("span", { class: "signin-name" }, AGENT_NAME[a.provider]),
          stateEl),
        actionBtn),
      body.length ? h("div", { class: "signin-steps" }, body) : null);
  };
  void load();
  return {
    el: host,
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

// ------------------------------------------------------------------ layout (ADR 0005)

const LAYOUT_FIELDS: { key: "agents" | "exclude" | "paused" | "readonly" | "sources" | "hidden" | "rules"; label: string; placeholder: string; hint?: string }[] = [
  {
    key: "agents",
    label: "Have their own agent",
    placeholder: "Projects/*  ·  Areas/*.org",
    hint: "Paths can use * (one level) and ** (any depth); paths ending in .md or .org mean pages.",
  },
  { key: "paused", label: "Paused (an archive)", placeholder: "Archive/**" },
  { key: "readonly", label: "Generated, never edited by agents", placeholder: "views/**" },
  {
    key: "sources",
    label: "Sources",
    placeholder: "Inbox/**  ·  Sources/**",
    hint: "What came in: transcripts, mail, files. Agents read and cite them and never change them.",
  },
  { key: "hidden", label: "Hidden from the tree", placeholder: "raw  ·  scripts" },
  { key: "rules", label: "Rules every agent follows", placeholder: "AGENTS.md" },
  { key: "exclude", label: "No agent, even if a pattern matches", placeholder: "Projects/Someday" },
];

function lostAgentsView(cleanups: (() => void)[]): HTMLElement {
  const host = h("div", { class: "lost-agents" });
  const render = (): void => {
    const lost = ((store.get().today as { needs_you?: { lost?: { bot_id: string; bot: string; path: string }[] } } | null)?.needs_you?.lost ?? []);
    if (!lost.length) { replace(host); return; }
    replace(host,
      h("div", { class: "field", style: { marginBottom: "var(--sp-4)" } },
        h("label", null, "Missing agents"),
        h("span", { class: "hint" }, "These customized agents lost their page or folder. Remove them to clear their notice on Home."),
        ...lost.map((item) =>
          h("div", { class: "row", style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--sp-3)", padding: "var(--sp-2) 0" } },
            h("div", { style: { minWidth: "0" } },
              h("div", { style: { fontWeight: "600" } }, item.bot),
              h("div", { class: "muted", style: { fontSize: "var(--fs-caption)", overflowWrap: "anywhere" } }, item.path)),
            h("button", {
              type: "button",
              class: "btn danger",
              onclick: async (e: Event) => {
                const ok = await confirmDialog(
                  `Remove ${item.bot}?`,
                  `Its page or folder (${item.path}) is no longer there. Removing it clears this notice; past conversations stay in history.`,
                  "Remove",
                  true,
                );
                if (!ok) return;
                await withButtonLoading(e.currentTarget as HTMLButtonElement, async () => {
                  await api.del(`/api/bots/${encodeURIComponent(item.bot_id)}`);
                  await Promise.all([loadState(), loadToday()]);
                  toast(`Removed ${item.bot}`);
                }, "Removing…");
              },
            }, "Remove")))));
  };
  cleanups.push(store.on(["today", "bots"], render));
  render();
  return host;
}

function layoutView(isDisposed: () => boolean): HTMLElement {
  const host = h("div", { class: "layout-edit" }, skeletonLines(["45%", "90%", "75%", "82%"], { compact: true, label: "Loading layout" }));
  const loadLayout = async (): Promise<void> => {
    try {
      const r = await api.get<{ layout: Layout; error: string | null }>("/api/layout");
      if (isDisposed()) return;
      const l = r.layout;
      const areas = new Map<string, HTMLTextAreaElement>();
      const fields = LAYOUT_FIELDS.map((f) => {
        const vals = l[f.key] ?? [];
        const fitRows = (text: string): number => Math.max(2, Math.min(10, text.split("\n").length));
        const text = vals.join("\n");
        const area = h("textarea", {
          rows: fitRows(text),
          placeholder: f.placeholder,
          "aria-label": f.label,
          oninput: () => { area.rows = fitRows(area.value); },
        }) as HTMLTextAreaElement;
        area.value = text;
        areas.set(f.key, area);
        return h("div", { class: "field" },
          h("label", null, f.label),
          area,
          f.hint ? h("span", { class: "hint" }, f.hint) : null);
      });
      const inbox = h("input", { value: l.inbox ?? "", placeholder: "Inbox  ·  inbox.org", "aria-label": "Inbox" }) as HTMLInputElement;
      const archive = h("input", { value: l.archive ?? "", placeholder: "Archive", "aria-label": "Archive folder" }) as HTMLInputElement;
      const save = async (): Promise<void> => {
        const lines = (k: string): string[] => (areas.get(k)?.value ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
        const next: Layout = {
          preset: "custom", agents: lines("agents"), exclude: lines("exclude"), paused: lines("paused"),
          readonly: lines("readonly"), sources: lines("sources"), hidden: lines("hidden"), rules: lines("rules"),
          ...(inbox.value.trim() ? { inbox: inbox.value.trim() } : {}),
          ...(archive.value.trim() ? { archive: archive.value.trim() } : {}),
        };
        try {
          await api.put("/api/layout", { layout: next });
          await Promise.all([loadState(), loadTree()]);
          toast("Layout saved");
        } catch (err) { fail(err); }
      };
      const presetLabel = l.preset === "para" ? "PARA folders" : l.preset === "folders" ? "Top-level folders" : "Custom";
      replace(host,
        r.error ? h("p", { class: "warn-tag" }, r.error) : null,
        h("p", { class: "muted", style: { margin: "0 0 var(--sp-2)", fontSize: "var(--fs-caption)" } }, `Folder style: ${presetLabel}`),
        h("div", { class: "layout-fields-grid" }, ...fields),
        h("div", { class: "field-row" },
          h("div", { class: "field" }, h("label", null, "Inbox (a folder or page)"), inbox),
          h("div", { class: "field" }, h("label", null, "Archive folder"), archive)),
        h("div", { class: "layout-foot" },
          h("p", { class: "hint layout-path" }, "Kept in ", h("code", null, ".peers/layout.json"), " in the vault."),
          h("button", {
            type: "button",
            class: "btn primary",
            onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, save, "Saving…"),
          }, "Save layout")));
    } catch (err) {
      if (isDisposed()) return;
      fail(err);
      showSkeletonError(host, "Couldn't load layout.", () => {
        replace(host, skeletonLines(["45%", "90%", "75%", "82%"], { compact: true, label: "Loading layout" }));
        void loadLayout();
      });
    }
  };
  void loadLayout();
  return host;
}
