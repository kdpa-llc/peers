import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { go } from "../state.ts";
import { openPalette } from "./palette.ts";

/** The icon follows the chosen palette, independent of the vault's date. */
export function roomDay(date: string): HTMLElement {
  return h("span", { class: "room-day" }, icon("sun", 20), icon("moon", 20), date);
}

/** The same search and settings targets occupy the end of every phone and cover root header. */
export function roomTools(where: string): HTMLElement {
  return h("div", { class: "room-tools" },
    h("button", {
      type: "button", "aria-label": "Search", "aria-haspopup": "dialog", title: "Search",
      dataset: { focus: where + ":search" }, onclick: () => openPalette(),
    }, h("span", null, icon("search", 21))),
    h("button", {
      type: "button", title: "Settings", "aria-label": "Settings",
      dataset: { focus: where + ":settings" }, onclick: () => go({ view: "settings" }),
    }, h("span", null, icon("settings", 21))));
}
