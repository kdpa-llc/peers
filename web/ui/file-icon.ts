import { h, s } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";

type FolderRole = "folder" | "inbox" | "archive" | "source";

/** Roles come from the configured layout. The tab, paper and flap share one
 * silhouette at either sidebar or list size and need no per-folder assets. */
export function folderIcon(role: FolderRole, size = 34): SVGSVGElement {
  const mark = role === "inbox" ? "M12 16.5v6m-2.8-3 2.8 3 2.8-3M8 23h8"
    : role === "archive" ? "M9 18h6M10.5 21h3"
    : role === "source" ? "M9.5 17.5h5m-5 2.8H13" : "";
  return s("svg", {
    class: ["room-folder", "is-" + role], viewBox: "0 0 34 32", width: size, height: size,
    "aria-hidden": "true", focusable: "false",
  },
  s("path", { d: "M1.8 7.5a3 3 0 0 1 3-3h7q1.4 0 2.1.8L16.6 8h12a3.4 3.4 0 0 1 3.4 3.4V24a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z", fill: "var(--folder-back)" }),
  s("rect", { x: 4, y: 10, width: 26, height: 14, rx: 1.8, fill: "#f2fbff" }),
  s("path", { d: "M1.8 15.3a3 3 0 0 1 3-3h24.4a3 3 0 0 1 3 3l-.7 9.9a3 3 0 0 1-3 2.8h-23a3 3 0 0 1-3-2.8Z", fill: "var(--folder-front)" }),
  s("path", { d: "M2.5 24q.2 2.8 3 2.8h23q2.8 0 3-2.8v1a3 3 0 0 1-3 3h-23a3 3 0 0 1-3-3Z", fill: "var(--folder-back)", opacity: .42 }),
  mark ? s("path", { d: mark, fill: "none", stroke: "var(--folder-mark)", "stroke-width": 1.75, "stroke-linecap": "round", "stroke-linejoin": "round" }) : null);
}

export function fileIcon(kind: string | undefined): HTMLElement {
  const glyph = kind === "image" || kind === "svg" ? "image"
    : kind === "pdf" || kind === "audio" || kind === "video" || kind === "app" ? kind : "file";
  return h("span", { class: ["room-file-symbol", "is-" + glyph] }, icon(glyph, 22));
}
