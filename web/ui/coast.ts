import { s } from "../lib/dom.ts";

/** A small day/night illustration. The coastline stays to the right of live text.
 * Paths are static and use the document palette, including before pairing. */
export function coast(): SVGSVGElement {
  const path = (d: string, fill: string, opacity = 1) => s("path", { d, fill, opacity });
  const birds = "M118 27q5 0 7 4 1-4 6-5m-24 10q3 0 5 3 1-3 4-3";
  return s("svg", {
    class: "room-coast", viewBox: "0 0 240 144", "aria-hidden": "true", focusable: "false",
    width: 240, height: 144,
  },
  s("g", { class: "coast-day" },
    s("circle", { cx: 151, cy: 39, r: 23, fill: "#fff4ba" }),
    s("path", { d: birds, fill: "none", stroke: "#327782", "stroke-width": 1.5, "stroke-linecap": "round" })),
  s("g", { class: "coast-night" },
    path("M155 15a22 22 0 1 0 21 29a23 23 0 0 1-21-29", "#fff4c7"),
    path("M110 26l1-4 1 4 4 1-4 1-1 4-1-4-4-1Zm90 7 1-3 1 3 3 1-3 1-1 3-1-3-3-1Z", "#fff8dc")),
  path("M57 41q1-7 11-6 5-14 17-8 5 2 6 7 11-1 11 7zM180 55q3-6 10-5 5-10 14-4 6-1 9 3h7q5 2 5 6z", "var(--coast-cloud)", .88),
  path("M0 97q43 4 65-10c23-13 35-10 51-16s26 4 37 1c33-8 60-26 87-28v100H0z", "var(--coast-ridge)"),
  path("M0 103q74-23 104-15t66-4q49-15 70-16v76H0z", "var(--coast-hill)"),
  path("M0 97h240v47H0z", "var(--coast-water)"),
  s("path", { d: "M121 109h15m-9 6h6m63-11h22m-31 6h6", stroke: "var(--coast-cloud)", "stroke-width": 1.7, "stroke-linecap": "round" }),
  path("M104 144c30-14 41-17 68-26s39-25 68-28v54z", "var(--coast-bank)"),
  path("M240 144h-84q26-34 84-33zM204 105l6-15 6 15h-3l5 9h-16l5-9zm11-13 10-26 10 26h-5l8 15h-26l9-15z", "var(--coast-wood)"));
}
