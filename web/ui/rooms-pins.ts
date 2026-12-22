/** Personal Home shortcuts. Never mark a note seen until a reader opens it. */
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { go, recentPages, selectBot, setHomePin, store } from "../state.ts";
import { crew } from "./crew.ts";
import type { DashboardItem, SpacesInventory } from "../lib/rooms-spaces.ts";

export function recentUnpinned(): string[] {
  const pins = store.get().homePins;
  return recentPages().filter(path => !pins?.includes(path));
}

export function pinAction(path: string) {
  const s = store.get();
  if (!roomsEnabled("decisions") || !s.homePins) return null;
  const pinned = s.homePins.includes(path);
  if (!pinned && !/\.(md|markdown|org)$/i.test(path) && !s.apps.some(root => s.fronts[root] === path)) return null;
  return {
    pinned,
    label: pinned ? "Unpin from Home" : "Pin to Home",
    icon: pinned ? "unpin" : "pin",
    run: () => void setHomePin(path, !pinned),
  } as const;
}

export function pinControl(path: string, title: string): HTMLElement | null {
  const action = pinAction(path);
  if (!action) return null;
  return h("button", {
    type: "button", class: ["room-pin", action.pinned && "is-pinned"],
    dataset: { pinPath: path, focus: "home:pin:control:" + path },
    title: action.label, "aria-label": action.label + " · " + title, onclick: action.run,
  }, icon("pin", 23));
}

let expanded = false;
store.on(["route", "needsPairing"], () => { expanded = false; });

export function pinnedSection(inventory: SpacesInventory, dashboards: DashboardItem[]): HTMLElement | null {
  const pins = store.get().homePins;
  if (!roomsEnabled("decisions") || !pins?.length) return null;
  const spaces = [...inventory.active, ...inventory.archived];
  const renderLink = (path: string) => {
    const space = spaces.find(s => s.entry === path);
    const board = dashboards.find(d => d.entry === path);
    const parts = path.split("/");
    const filename = parts.pop()!;
    const note = /\.(md|markdown|org)$/i.test(filename);
    const name = space?.title || board?.title || (note ? filename.replace(/\.[^.]+$/, "") : parts.at(-1)) || filename;
    const kind = space ? "Space" : note ? "Note" : "Dashboard";
    const location = space?.locationLabel || board?.locationLabel || parts.join(" / ");
    return h("div", { class: "room-pinned-link" },
      h("button", { type: "button", class: "room-row", title: path, dataset: { focus: "home:pin:" + path },
        onclick: () => {
          if (space) selectBot(space.botId);
          go({ view: "page", path });
        } },
      space ? crew(space.bot, 40) : h("span", { class: ["room-pin-art", !note && "is-board"] }, icon(note ? "book" : "layers", 20)),
      h("span", { class: "room-description" }, h("strong", null, name),
        h("small", null, location ? kind + " · " + location : kind))),
      pinControl(path, name));
  };
  const rest = pins.slice(3);
  const more = rest.length ? h("div", { class: "room-pins-extra", hidden: !expanded }, rest.map(renderLink)) : null;
  const moreLabel = () => expanded ? "Show fewer" : "Show all " + pins.length;
  const toggle = more ? h("button", {
    type: "button", class: "room-link", dataset: { focus: "home:pins:more" }, "aria-expanded": String(expanded),
    onclick: (e: MouseEvent) => {
      expanded = !expanded;
      more.hidden = !expanded;
      const button = e.currentTarget as HTMLButtonElement;
      button.setAttribute("aria-expanded", String(expanded));
      button.textContent = moreLabel();
    },
  }, moreLabel()) : null;
  return h("section", { class: "room-group room-pins", "aria-label": "Pinned for you" },
    h("div", { class: "room-group-head" }, h("h2", null, "Pinned for you"), toggle),
    h("div", { class: "room-list" }, pins.slice(0, 3).map(renderLink), more));
}
