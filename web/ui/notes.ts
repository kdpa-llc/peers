/** Page ink, comment pins and dock controls (PRODUCT.md §4.2, TECHNICAL.md §8). */
import { commentPlace, finalComment, groupCommentPins, pinOpensDraft } from "../lib/comment-places.ts";
import { isCommenting } from "../lib/comments.ts";
import { levelFor } from "../lib/agents.ts";
import { dockContent } from "../lib/team.ts";
import { h, watchKeyboard, isTyping, readingAnchor, replace, s as svgEl } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { api, newKey } from "../lib/api.ts";
import { blockQuote, commentLine, POINT_BLOCK, pointedBlock, pointedLabel, selectionQuote } from "../lib/point.ts";
import { botById, currentCommentTools, isMobile, isPhoneTabMode, selectBot, showChat, store, toast, type Tool } from "../state.ts";
import type { Note, PageData, Quote, Target } from "../types.ts";
import { commentButton, commentTray, closeComment, handleCommentShortcut, matchingCommentDraft, openComment, openCommentKey } from "./comments.ts";
import { onCommentDraftsChanged, pendingCommentDrafts, removeCommentDraft } from "./comment-drafts.ts";
import { openPageCommentsAt, openPhonePageChat } from "./bot.ts";
import { canMarkCurrentPage, draftNoteCount, MARK_TOOLS, markToolsFor } from "./common.ts";
import { openCommentCount, pageComments } from "./comment-places.ts";
import { flashPageTarget, pageBlockAtLine } from "./page.ts";
import { crew } from "./crew.ts";
import { unreadReplyText } from "./dock.ts";
import { readKeyboardViewport } from "../lib/viewport.ts";

type Pt = { x: number; y: number };
type Rect = { x: number; y: number; w: number; h: number };

type Ctx = {
  frame: HTMLElement;
  body: HTMLElement;
  page: PageData;
  svg: SVGSVGElement;
  pins: HTMLElement;
  hl: HTMLElement;
  pointed?: HTMLElement;
  press?: { id: number; block: HTMLElement; x: number; y: number; moved: boolean; released: boolean };
};

let ctx: Ctx | undefined;

/** True while a mark is being drawn or its note is open; page refreshes wait for it. */
export function markingBusy(): boolean {
  return !!collecting || !!arrowInHand?.isConnected || !!openCommentKey(true);
}
let collecting: { surface?: HTMLElement; strokes: Pt[][]; paths: SVGPathElement[]; group: SVGGElement; timer?: number } | undefined;
let arrowInHand: SVGGElement | undefined;

// ------------------------------------------------------------------ attach to a rendered page

let stopSelectionWatch: (() => void) | undefined;

/** Build the hit layer now and return the layout to run once the frame is connected. */
export function attachInk(frame: HTMLElement, body: HTMLElement, page: PageData): () => void {
  detachInk();
  const svg = svgEl("svg", { class: "ink-layer", "aria-hidden": "true" });
  const pins = h("div", { class: "pins" });
  const hl = h("div", { class: "target-hl hidden" });
  frame.append(svg, pins, hl);
  const view = { frame, body, page, svg, pins, hl } satisfies Ctx;
  ctx = view;
  applyTool(store.get().tool);

  svg.addEventListener("pointerdown", onPointerDown);
  bindPoint(view);
  body.addEventListener("keyup", (e) => { if (e.shiftKey || e.key.startsWith("Arrow")) setTimeout(onSelection, 10); });
  // Touch devices (iOS/Duo/WebKit) cancel pointer gestures on long-press and
  // update native text handles via `selectionchange`, never `pointerup`.
  let pointerSelecting = false;
  let selectionTimer: number | undefined;
  let lastTouchSel = "";
  const onBodyPointerDown = (e: PointerEvent): void => {
    if (e.pointerType !== "touch") pointerSelecting = true;
  };
  const onBodyPointerEnd = (): void => {
    pointerSelecting = false;
  };
  const onSelectionChange = (): void => {
    if (ctx !== view || pointerSelecting) return;
    if (store.get().tool !== "read" && store.get().tool !== "point") return;
    clearTimeout(selectionTimer);
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      lastTouchSel = "";
      if (store.get().selection?.path === view.page.path) store.set({ selection: null });
      return;
    }
    const range = sel.getRangeAt(0);
    if (!view.body.contains(range.commonAncestorContainer)) return;
    const text = sel.toString().trim();
    if (text.length < 2) return;
    selectionTimer = window.setTimeout(() => {
      if (ctx !== view || pointerSelecting || openCommentKey(true)) return;
      const cur = window.getSelection();
      if (!cur || cur.isCollapsed || !cur.rangeCount) return;
      const nowText = cur.toString().trim();
      if (nowText.length < 2 || nowText === lastTouchSel) return;
      lastTouchSel = nowText;
      onSelection();
    }, 320);
  };
  body.addEventListener("pointerdown", onBodyPointerDown);
  body.addEventListener("pointerup", onBodyPointerEnd);
  body.addEventListener("pointercancel", onBodyPointerEnd);
  document.addEventListener("selectionchange", onSelectionChange);
  // Images and PDF pages draw lazily. Update positions as their layout changes.
  let resizeRaf: number | undefined;
  const resizeObserver = new ResizeObserver(() => {
    if (resizeRaf !== undefined) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = undefined;
      if (ctx === view) renderMarks();
    });
  });
  resizeObserver.observe(frame);
  stopSelectionWatch = () => {
    clearTimeout(selectionTimer);
    if (resizeRaf !== undefined) cancelAnimationFrame(resizeRaf);
    resizeObserver.disconnect();
    body.removeEventListener("pointerdown", onBodyPointerDown);
    body.removeEventListener("pointerup", onBodyPointerEnd);
    body.removeEventListener("pointercancel", onBodyPointerEnd);
    document.removeEventListener("selectionchange", onSelectionChange);
  };
  body.querySelectorAll("img").forEach((img) => {
    const loaded = () => {
      if (img.matches(".image-target") && img.complete && img.naturalWidth) img.dataset.inkReady = "";
      if (ctx === view) renderMarks();
    };
    if (img.complete && img.naturalWidth) loaded();
    else img.addEventListener("load", loaded, { once: true });
  });
  return renderMarks;
}

export function detachInk(): void {
  stopSelectionWatch?.();
  stopSelectionWatch = undefined;
  if (collecting?.timer) clearTimeout(collecting.timer);
  collecting?.group.remove();
  collecting = undefined;
  arrowInHand?.remove();
  arrowInHand = undefined;
  if (store.get().marking) store.set({ marking: false });
  if (openCommentKey(true)) closeComment();
  ctx = undefined;
}

store.on(["notes", "users"], () => renderMarks());
onCommentDraftsChanged(renderMarks);
store.on(["tool"], (s) => applyTool(s.tool));

/** Freehand paths use coordinates in the original frame. Keep its full text
 * width from the time the pen is selected until the last mark disappears. */
function syncInkLayout(view: Ctx): void {
  const { frame, svg } = view;
  if (!frame.classList.contains("note-frame")) return;
  const full = frame.matches(".drawing, .erasing") || !!svg.querySelector("g.mark");
  if (frame.classList.contains("has-text-ink") === full) return;
  const scroll = frame.closest<HTMLElement>(".page-scroll");
  const restore = scroll?.scrollTop ? readingAnchor(scroll) : null;
  frame.classList.toggle("has-text-ink", full);
  restore?.();
}

function applyTool(tool: Tool): void {
  if (!ctx) return;
  ctx.frame.classList.toggle("drawing", tool === "pen" || tool === "arrow");
  ctx.frame.classList.toggle("erasing", tool === "eraser");
  syncInkLayout(ctx);
  if (tool !== "point") {
    hoverPoint(ctx);
    ctx.press = undefined;
  }
  if (tool !== "read" && tool !== "point") window.getSelection()?.removeAllRanges();
  renderPill();
}

// ------------------------------------------------------------------ pointing

function hoverPoint(view: Ctx, block?: HTMLElement): void {
  if (view.pointed === block) return;
  view.pointed?.classList.remove("point-hover");
  view.pointed = block;
  block?.classList.add("point-hover");
}

function bindPoint(view: Ctx): void {
  const { body } = view;
  const active = () => ctx === view && store.get().tool === "point";
  const blockAt = (event: Event) => (event.target as Element | null)?.closest<HTMLElement>(POINT_BLOCK) ?? undefined;
  const linkAt = (event: Event) => (event.target as Element | null)?.closest("a");
  const plainPress = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
  const moved = (press: NonNullable<Ctx["press"]>, e: PointerEvent) => Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5;
  const hover = (e: PointerEvent) => {
    if (active() && e.pointerType !== "touch") hoverPoint(view, blockAt(e));
  };
  body.addEventListener("pointerover", hover);
  body.addEventListener("pointerdown", (e) => {
    if (!active() || !e.isPrimary) return;
    const block = plainPress(e) && blockAt(e);
    view.press = block ? { id: e.pointerId, block, x: e.clientX, y: e.clientY, moved: false, released: false } : undefined;
  });
  body.addEventListener("pointermove", (e) => {
    if (view.press?.id === e.pointerId && moved(view.press, e)) view.press.moved = true;
    hover(e);
  });
  body.addEventListener("pointerleave", () => hoverPoint(view));
  body.addEventListener("pointercancel", (e) => {
    if (view.press?.id === e.pointerId) view.press = undefined;
  });
  body.addEventListener("pointerup", (e) => {
    const press = view.press;
    if (press?.id === e.pointerId) {
      press.moved ||= moved(press, e) || blockAt(e) !== press.block;
      press.released = true;
    }
    if (!active() || (plainPress(e) && (press?.moved || !press))) setTimeout(onSelection, 10);
  });
  body.addEventListener("click", (e) => {
    const block = blockAt(e);
    if (!active() || e.detail === 0 || (!block && !linkAt(e))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const press = view.press;
    view.press = undefined;
    if (!plainPress(e) || !press?.released || press.moved || press.block !== block) return;
    openPoint(view, block);
  }, true);
  body.addEventListener("auxclick", (e) => {
    if (!active() || !linkAt(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

function openPoint(view: Ctx, block: HTMLElement): void {
  const { page, frame } = view;
  const lines = block.dataset.line!.split("-").map(Number) as [number, number];
  const quote = blockQuote(page.content ?? "", page.path, lines);
  const words = block.innerText.replace(/\s+/g, " ").trim() || quote.exact || "Block";
  const label = words.length > 60 ? `${words.slice(0, 57).trimEnd()}…` : words;
  const anchor = { lines, quote, label };
  const draft = matchingCommentDraft(page.path, (item) => pointedBlock(view.body, page, item) === block);
  window.getSelection()?.removeAllRanges();
  store.set({ selection: null });
  openComment({
    page, frame, rect: rectOf(block), label, block,
    draft: draft ?? { path: page.path, doc_blob: page.hash, client_key: newKey("note"), tool: "select", anchor },
  });
}

function local(e: { clientX: number; clientY: number }): Pt {
  const r = ctx!.frame.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect();
  const f = ctx!.frame.getBoundingClientRect();
  return { x: r.left - f.left, y: r.top - f.top, w: r.width, h: r.height };
}

function bbox(points: Pt[]): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

// ------------------------------------------------------------------ drawing

function inkSurfaceAt(view: Ctx, point: Pt): HTMLElement | undefined {
  const surfaces = view.body.querySelectorAll<HTMLElement>(".image-target[data-ink-ready], .pdf-page[data-ink-ready]");
  return [...surfaces].find((el) => {
    const r = rectOf(el);
    return r.w > 0 && r.h > 0 && point.x >= r.x && point.x < r.x + r.w && point.y >= r.y && point.y < r.y + r.h;
  });
}

function onPointerDown(e: PointerEvent): void {
  if (!ctx || e.currentTarget !== ctx.svg || e.button > 0) return;
  const tool = store.get().tool;
  const start = local(e);
  if (tool === "eraser") {
    const mark = (e.target as Element).closest?.("[data-key]") as SVGGElement | null;
    if (mark) void erase(mark.dataset.key!);
    return;
  }
  const media = ctx.frame.classList.contains("on-paper");
  const surface = media ? inkSurfaceAt(ctx, start) : undefined;
  if (media && !surface) return;
  if (tool !== "pen" && tool !== "arrow") return;
  e.preventDefault();
  if (openCommentKey(true)) closeComment();
  const svg = ctx.svg;
  svg.setPointerCapture(e.pointerId);
  store.set({ marking: true });
  const width = e.pointerType === "pen" && e.pressure > 0 ? 1.6 + e.pressure * 2.4 : 2.6;

  if (tool === "arrow") {
    const group = svgEl("g", { class: "mark draft" });
    const line = svgEl("path", { d: `M${start.x} ${start.y}` });
    const head = svgEl("path", { class: "arrowhead", d: "" });
    group.append(line, head);
    svg.append(group);
    arrowInHand = group;
    let end = start;
    const move = (ev: PointerEvent): void => {
      end = local(ev);
      line.setAttribute("d", `M${start.x} ${start.y} L${end.x} ${end.y}`);
      head.setAttribute("d", arrowHead(start, end));
    };
    const up = (): void => {
      svg.removeEventListener("pointermove", move);
      svg.removeEventListener("pointerup", up);
      svg.removeEventListener("pointercancel", up);
      store.set({ marking: false });
      const destination = ctx && media ? inkSurfaceAt(ctx, end) : undefined;
      if (Math.hypot(end.x - start.x, end.y - start.y) < 14) group.remove();
      else finishArrow(group, start, end, surface, destination ?? surface);
      arrowInHand = undefined;
    };
    svg.addEventListener("pointermove", move);
    svg.addEventListener("pointerup", up);
    svg.addEventListener("pointercancel", up);
    return;
  }

  if (collecting?.timer) clearTimeout(collecting.timer);
  if (!collecting) {
    const group = svgEl("g", { class: "mark draft" });
    svg.append(group);
    collecting = { surface, strokes: [], paths: [], group };
  }
  const points: Pt[] = [start];
  const path = svgEl("path", { d: `M${start.x} ${start.y}`, style: { strokeWidth: String(width) } });
  collecting.group.append(path);
  collecting.paths.push(path);
  const move = (ev: PointerEvent): void => {
    const events = typeof ev.getCoalescedEvents === "function" ? ev.getCoalescedEvents() : [ev];
    for (const c of events.length ? events : [ev]) points.push(local(c));
    path.setAttribute("d", smooth(points));
  };
  const strokeLength = (pts: Pt[]): number => {
    let total = 0;
    for (let k = 1; k < pts.length; k++) total += Math.hypot(pts[k]!.x - pts[k - 1]!.x, pts[k]!.y - pts[k - 1]!.y);
    return total;
  };
  const detachStroke = (): void => {
    svg.removeEventListener("pointermove", move);
    svg.removeEventListener("pointerup", up);
    svg.removeEventListener("pointercancel", cancel);
  };
  const discardStroke = (): void => {
    path.remove();
    if (!collecting) return;
    const pi = collecting.paths.indexOf(path);
    if (pi >= 0) collecting.paths.splice(pi, 1);
    if (!collecting.strokes.length) {
      collecting.group.remove();
      collecting = undefined;
      store.set({ marking: false });
    } else {
      collecting.timer = window.setTimeout(() => { store.set({ marking: false }); void finishPen(); }, 700);
    }
  };
  const cancel = (): void => {
    detachStroke();
    discardStroke();
  };
  const up = (): void => {
    detachStroke();
    if (!collecting) return;
    if (points.length < 2 || strokeLength(points) < 4) {
      discardStroke();
      return;
    }
    const simple = simplify(points, 1.2);
    path.setAttribute("d", smooth(simple));
    collecting.strokes.push(simple);
    // Strokes made within 700 ms of each other form one mark.
    collecting.timer = window.setTimeout(() => { store.set({ marking: false }); void finishPen(); }, 700);
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerup", up);
  svg.addEventListener("pointercancel", cancel);
}

function arrowHead(a: Pt, b: Pt): string {
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const len = 12;
  const p1 = { x: b.x - len * Math.cos(ang - 0.45), y: b.y - len * Math.sin(ang - 0.45) };
  const p2 = { x: b.x - len * Math.cos(ang + 0.45), y: b.y - len * Math.sin(ang + 0.45) };
  return `M${b.x} ${b.y} L${p1.x.toFixed(1)} ${p1.y.toFixed(1)} L${p2.x.toFixed(1)} ${p2.y.toFixed(1)} Z`;
}

/** Quadratic smoothing through midpoints: cheap and good-looking for handwriting. */
function smooth(points: Pt[]): string {
  if (points.length < 3) return points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  let d = `M${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    const n = points[i + 1]!;
    d += ` Q${p.x.toFixed(1)} ${p.y.toFixed(1)} ${((p.x + n.x) / 2).toFixed(1)} ${((p.y + n.y) / 2).toFixed(1)}`;
  }
  const last = points[points.length - 1]!;
  return `${d} L${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
}

/** Ramer-Douglas-Peucker. */
function simplify(points: Pt[], eps: number): Pt[] {
  if (points.length < 3) return points;
  const dist = (p: Pt, a: Pt, b: Pt): number => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
  };
  let max = 0, idx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = dist(points[i]!, points[0]!, points[points.length - 1]!);
    if (d > max) { max = d; idx = i; }
  }
  if (max <= eps) return [points[0]!, points[points.length - 1]!];
  return [...simplify(points.slice(0, idx + 1), eps).slice(0, -1), ...simplify(points.slice(idx), eps)];
}

// ------------------------------------------------------------------ what a mark points at

type Block = { el: HTMLElement; a: number; b: number; r: Rect };

function blocks(): Block[] {
  return [...ctx!.body.querySelectorAll<HTMLElement>("[data-line]")].map((el) => {
    const [a, b] = (el.dataset.line ?? "1-1").split("-").map(Number) as [number, number];
    return { el, a, b, r: rectOf(el) };
  });
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const hgt = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && hgt > 0 ? w * hgt : 0;
}

/** The deepest blocks a region covers enough of. */
function blocksIn(region: Rect): Block[] {
  const all = blocks();
  const hit = all.filter((b) => {
    const o = overlap(region, b.r);
    if (!o) return false;
    return o >= 0.3 * Math.min(region.w * region.h, b.r.w * b.r.h) || o >= 0.5 * b.r.w * b.r.h;
  });
  const leaves = hit.filter((x) => !hit.some((y) => y !== x && x.el.contains(y.el)));
  if (leaves.length) return leaves;
  // Fall back to the nearest block vertically.
  const cy = region.y + region.h / 2;
  const nearest = all.filter((x) => !all.some((y) => y !== x && x.el.contains(y.el)))
    .sort((p, q) => Math.abs(p.r.y + p.r.h / 2 - cy) - Math.abs(q.r.y + q.r.h / 2 - cy))[0];
  return nearest ? [nearest] : [];
}

function blockText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function quoteIn(el: Element, exact: string): Quote {
  const text = blockText(el);
  const e = exact.replace(/\s+/g, " ").trim();
  const i = text.indexOf(e);
  if (i < 0) return { exact: e };
  return { exact: e, prefix: text.slice(Math.max(0, i - 32), i), suffix: text.slice(i + e.length, i + e.length + 32) };
}

function caretAt(x: number, y: number): { node: Node; offset: number } | undefined {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : undefined;
  }
  const r = d.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : undefined;
}

/** A word-level quote for a small mark, by sampling caret positions inside it. */
function wordsIn(region: Rect): { range: Range; block: Element } | undefined {
  const f = ctx!.frame.getBoundingClientRect();
  const hits: { node: Node; offset: number }[] = [];
  for (let gy = 0.2; gy <= 0.8; gy += 0.3) {
    for (let gx = 0.1; gx <= 0.9; gx += 0.2) {
      const c = caretAt(f.left + region.x + region.w * gx, f.top + region.y + region.h * gy);
      if (c && c.node.nodeType === Node.TEXT_NODE && ctx!.body.contains(c.node)) hits.push(c);
    }
  }
  if (!hits.length) return undefined;
  const cmp = (a: { node: Node; offset: number }, b: { node: Node; offset: number }): number => {
    if (a.node === b.node) return a.offset - b.offset;
    return a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  };
  hits.sort(cmp);
  const range = document.createRange();
  const first = hits[0]!;
  const last = hits[hits.length - 1]!;
  // Extend to whole words.
  const startText = first.node.textContent ?? "";
  let s = first.offset;
  while (s > 0 && /\S/.test(startText[s - 1]!)) s--;
  const endText = last.node.textContent ?? "";
  let e = last.offset;
  while (e < endText.length && /\S/.test(endText[e]!)) e++;
  range.setStart(first.node, s);
  range.setEnd(last.node, e);
  const block = (first.node.parentElement?.closest("[data-line]") ?? null) as Element | null;
  if (!block || range.toString().trim().length < 2) return undefined;
  return { range, block };
}

function targetLabel(t: Target): string {
  const where = t.lines ? (t.lines[0] === t.lines[1] ? `Line ${t.lines[0]}` : `Lines ${t.lines[0]}-${t.lines[1]}`) : "";
  const q = t.quote?.exact ?? "";
  return [where, q ? `"${q.length > 50 ? `${q.slice(0, 47)}…` : q}"` : ""].filter(Boolean).join(" · ");
}

function targetForRegion(region: Rect, surface?: HTMLElement): Target & { page?: number; region?: [number, number, number, number] } {
  if (surface) {
    const page = surface.dataset.page;
    const area = normalized(region, rectOf(surface));
    return page ? { page: Number(page), region: area, label: `Page ${page}` }
      : { region: area, label: "Region of the image" };
  }
  const small = region.h < 70 && region.w < 520;
  if (small) {
    const words = wordsIn(region);
    if (words) {
      const [a, b] = ((words.block as HTMLElement).dataset.line ?? "1-1").split("-").map(Number) as [number, number];
      const t: Target = { lines: [a, b], quote: quoteIn(words.block, words.range.toString()) };
      return { ...t, label: targetLabel(t) };
    }
  }
  const hit = blocksIn(region);
  if (!hit.length) return { label: "Whole page" };
  const lines: [number, number] = [Math.min(...hit.map((x) => x.a)), Math.max(...hit.map((x) => x.b))];
  const text = hit.map((x) => blockText(x.el)).join(" ").slice(0, 2000);
  const t: Target = { lines, quote: hit.length === 1 ? quoteIn(hit[0]!.el, text) : { exact: text } };
  const tag = hit.length === 1 ? hit[0]!.el.tagName.toLowerCase() : "";
  const kind = !tag ? `${hit.length} blocks` : tag === "span" && hit[0]!.el.closest("li") ? "li" : tag;
  const label = `${targetLabel({ lines })} · ${kind === "p" ? "paragraph" : kind === "li" ? "list item" : kind === "table" || kind === "div" ? "block" : kind.startsWith("h") && kind.length === 2 ? "heading" : kind}`;
  return { ...t, label };
}

function normalized(region: Rect, box: Rect): [number, number, number, number] {
  const c = (v: number): number => Math.max(0, Math.min(1, v));
  const x = c((region.x - box.x) / box.w);
  const y = c((region.y - box.y) / box.h);
  return [x, y, c((region.x + region.w - box.x) / box.w) - x, c((region.y + region.h - box.y) / box.h) - y];
}

function showTarget(region: Rect | undefined): void {
  if (!ctx) return;
  if (!region) { ctx.hl.classList.add("hidden"); return; }
  Object.assign(ctx.hl.style, { left: `${region.x - 4}px`, top: `${region.y - 2}px`, width: `${region.w + 8}px`, height: `${region.h + 4}px` });
  ctx.hl.classList.remove("hidden");
}

// ------------------------------------------------------------------ snapshots

async function snapshot(region: Rect, inkPaths: string[]): Promise<Blob | undefined> {
  if (!ctx) return undefined;
  const fr = ctx.frame;
  const m = Math.max(16, Math.max(region.w, region.h) * 0.1);
  const r: Rect = {
    x: Math.max(0, region.x - m), y: Math.max(0, region.y - m),
    w: Math.min(fr.scrollWidth, region.x + region.w + m) - Math.max(0, region.x - m),
    h: Math.min(fr.scrollHeight, region.y + region.h + m) - Math.max(0, region.y - m),
  };
  if (r.w < 4 || r.h < 4) return undefined;
  const scale = Math.min(2, 1024 / Math.max(r.w, r.h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(r.w * scale);
  canvas.height = Math.round(r.h * scale);
  const g = canvas.getContext("2d");
  if (!g) return undefined;
  g.scale(scale, scale);
  g.translate(-r.x, -r.y);
  const css = getComputedStyle(document.documentElement);
  g.fillStyle = css.getPropertyValue("--bg").trim() || "#fff";
  g.fillRect(r.x, r.y, r.w, r.h);
  // Images, PDF pages and pictures in the region.
  for (const el of ctx.body.querySelectorAll<HTMLImageElement | HTMLCanvasElement>("img, canvas")) {
    const er = rectOf(el);
    if (!overlap(er, r)) continue;
    try { g.drawImage(el, er.x, er.y, er.w, er.h); } catch { /* not drawable */ }
  }
  // Text, word by word, at its rendered position.
  const f = fr.getBoundingClientRect();
  const walker = document.createTreeWalker(ctx.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.textContent ?? "";
    if (!text.trim()) continue;
    const parent = n.parentElement;
    if (!parent) continue;
    const pr = parent.getBoundingClientRect();
    if (!overlap({ x: pr.left - f.left, y: pr.top - f.top, w: pr.width, h: pr.height }, r)) continue;
    const st = getComputedStyle(parent);
    g.font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    g.fillStyle = st.color;
    g.textBaseline = "alphabetic";
    const re = /\S+/g;
    for (let mm = re.exec(text); mm; mm = re.exec(text)) {
      range.setStart(n, mm.index);
      range.setEnd(n, mm.index + mm[0].length);
      const rects = range.getClientRects();
      const box = rects[0];
      if (!box) continue;
      const wr: Rect = { x: box.left - f.left, y: box.top - f.top, w: box.width, h: box.height };
      if (!overlap(wr, r)) continue;
      g.fillText(mm[0], wr.x, wr.y + wr.h * 0.78);
    }
  }
  g.strokeStyle = css.getPropertyValue("--ink").trim() || "#1F5FD1";
  g.lineWidth = 2.6;
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const d of inkPaths) g.stroke(new Path2D(d));
  return new Promise((ok) => canvas.toBlob((b) => ok(b ?? undefined), "image/png"));
}

async function uploadSnapshot(region: Rect, paths: string[]): Promise<string | null> {
  try {
    const blob = await snapshot(region, paths);
    if (!blob) return null;
    const r = await api.upload<{ attachment_id: string }>("/api/attachments", new Blob([blob], { type: "image/png" }), { timeoutMs: 8_000 });
    return r.attachment_id;
  } catch {
    return null; // a note without a picture is still a note
  }
}

// ------------------------------------------------------------------ finishing marks

function finishPen(): void {
  const c = collecting;
  collecting = undefined;
  if (!c || !ctx?.frame.contains(c.group) || !c.strokes.length) { c?.group.remove(); return; }
  const rect = bbox(c.strokes.flat());
  const paths = c.paths.map((p) => p.getAttribute("d") ?? "");
  const surface = c.surface && (inkSurfaceAt(ctx, { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }) ?? c.surface);
  openDrawing(c.group, "pen", rect, targetForRegion(rect, surface), paths);
}

function finishArrow(group: SVGGElement, a: Pt, b: Pt, surface?: HTMLElement, destination?: HTMLElement): void {
  if (!ctx?.frame.contains(group)) return;
  const from = targetForRegion({ x: a.x - 20, y: a.y - 10, w: 40, h: 40 }, surface);
  const to = targetForRegion({ x: b.x - 20, y: b.y - 10, w: 40, h: 40 }, destination);
  const label = `${from.label ?? "here"} → ${to.label ?? "there"}`;
  const paths = [...group.querySelectorAll("path")].map((p) => p.getAttribute("d") ?? "");
  openDrawing(group, "arrow", bbox([a, b]), { ...from, to, label }, paths);
}

function openDrawing(group: SVGGElement, tool: "pen" | "arrow", rect: Rect, anchor: Note["anchor"], paths: string[]): void {
  if (!ctx) return;
  const { frame, page } = ctx;
  const key = newKey("note");
  group.dataset.key = key;
  closeComment();
  showTarget(rect);
  openComment({
    page, frame, rect, label: anchor?.label ? `Drawing · ${anchor.label}` : "Drawing",
    draft: {
      path: page.path, doc_blob: page.hash, client_key: key, tool, anchor,
      ink: { paths, frame: { width: frame.scrollWidth, height: frame.scrollHeight } },
    },
    picture: () => uploadSnapshot(rect, paths),
    cancelDrawing: () => group.remove(),
    cleanup: () => showTarget(undefined),
  });
}

async function erase(key: string): Promise<void> {
  const note = store.get().notes.find((n) => n.client_key === key);
  if (note && !finalComment(note) && !["draft", "unresolved", "failed"].includes(note.status)) {
    toast("That comment was already sent");
    return;
  }
  ctx?.svg.querySelector(`[data-key="${CSS.escape(key)}"]`)?.remove();
  const draft = note ?? (ctx && pendingCommentDrafts(ctx.page.path).find((item) => item.client_key === key));
  if (draft) await removeCommentDraft(draft, note?.annotation_id, Boolean(note && note.status !== "draft" && note.status !== "unresolved"));
}

// ------------------------------------------------------------------ text selection

/** Offer a comment about the selected words and share them with chat. */
function onSelection(): void {
  if (!ctx || (store.get().tool !== "read" && store.get().tool !== "point")) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) { store.set({ selection: null }); return; }
  const range = sel.getRangeAt(0);
  if (!ctx.body.contains(range.commonAncestorContainer)) return;
  const text = sel.toString().trim();
  if (text.length < 2) return;
  const blockOf = (node: Node): HTMLElement | null => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-line]") ?? null;
  const startBlock = blockOf(range.startContainer);
  const endBlock = blockOf(lastSelectedNode(range, ctx.body));
  if (!startBlock || !endBlock) return;
  const a = Number((startBlock.dataset.line ?? "1-1").split("-")[0]);
  const b = Number((endBlock.dataset.line ?? "1-1").split("-")[1]);
  const lines: [number, number] = [Math.min(a, b), Math.max(a, b)];
  const before = document.createRange();
  before.selectNodeContents(startBlock);
  before.setEnd(range.startContainer, range.startOffset);
  const previousQuote = startBlock === endBlock ? quoteIn(startBlock, text) : { exact: text.replace(/\s+/g, " ").slice(0, 4000) };
  const quote = selectionQuote(ctx.page, lines, text, before.toString()) ?? previousQuote;
  store.set({ selection: { text: text.slice(0, 4000), path: ctx.page.path } });
  const rect = range.getBoundingClientRect();
  const f = ctx.frame.getBoundingClientRect();
  const region: Rect = { x: rect.left - f.left, y: rect.top - f.top, w: rect.width, h: rect.height };
  const { page, frame } = ctx;
  const draft = matchingCommentDraft(page.path, (item) =>
    item.tool === "select" && !pointedLabel(item) && item.anchor?.lines?.[0] === lines[0] && item.anchor?.lines?.[1] === lines[1]
      && [quote, previousQuote].some((q) => item.anchor?.quote?.exact === q.exact && item.anchor.quote.prefix === q.prefix
        && item.anchor.quote.suffix === q.suffix),
  );
  openComment({
    page, frame, rect: region, label: "Selection", fromSelection: true,
    draft: draft ?? { path: page.path, doc_blob: page.hash, client_key: newKey("note"), tool: "select", anchor: { quote, lines } },
  });
}

// A browser may end a triple click at offset zero of the following paragraph.
function lastSelectedNode(range: Range, body: HTMLElement): Node {
  let node = range.endContainer;
  if (range.endOffset > 0) {
    if (!(node instanceof Element)) return node;
    node = node.childNodes[range.endOffset - 1] ?? node;
  } else {
    while (node !== body && !node.previousSibling && node.parentNode) node = node.parentNode;
    if (!node.previousSibling || node === body) return range.endContainer;
    node = node.previousSibling;
  }
  while (node.lastChild) node = node.lastChild;
  return node;
}

// ------------------------------------------------------------------ marks and pins

function regionRect(note: Note, body: HTMLElement): Rect | undefined {
  const region = note.anchor?.region;
  if (!region) return undefined;
  const page = note.anchor?.page;
  const element = page === undefined ? body.querySelector(".image-view img")
    : [...body.querySelectorAll<HTMLElement>(".pdf-page")].find((box) => Number(box.dataset.page) === page);
  if (!element) return undefined;
  const [x, y, w, h] = region;
  const box = rectOf(element);
  return { x: box.x + x * box.w, y: box.y + y * box.h, w: w * box.w, h: h * box.h };
}

function noteBlock(note: Note, body: HTMLElement, page: PageData): HTMLElement | undefined {
  const pointed = pointedBlock(body, page, note);
  if (pointed) return pointed;
  const line = commentLine(page, note);
  return line === undefined ? undefined : pageBlockAtLine(body, line);
}

export function showNoteCommentPlace(note: Note): void {
  if (!ctx || !ctx.frame.isConnected || ctx.page.path !== note.path || note.status === "unresolved") return;
  const { body, frame, page, svg } = ctx;
  const stale = note.doc_blob && page.hash && note.doc_blob !== page.hash;
  if (note.anchor?.lines) {
    const block = noteBlock(note, body, page);
    if (block) {
      block.scrollIntoView({ block: "center" });
      flashPageTarget(block);
    }
    return;
  }
  const region = !stale ? regionRect(note, body) : undefined;
  const drawing = [...svg.querySelectorAll<SVGGElement>("g.mark")].find((mark) => mark.dataset.key === note.client_key);
  const rect = region ?? (drawing ? rectOf(drawing) : undefined);
  if (!rect) {
    const text = !stale && !note.anchor?.region && !note.ink ? body.querySelector<HTMLElement>(".plain-text") : null;
    if (text) { text.scrollIntoView({ block: "center" }); flashPageTarget(text); }
    return;
  }
  frame.querySelector(".comment-region-flash")?.remove();
  const target = h("span", {
    class: "comment-region-flash",
    "aria-hidden": "true",
    style: { left: rect.x, top: rect.y, width: Math.max(4, rect.w), height: Math.max(4, rect.h) },
  });
  // Coordinates are relative to the page frame. The overlay does not take part in layout.
  frame.append(target);
  target.scrollIntoView({ block: "center", inline: "nearest" });
  flashPageTarget(target, () => target.remove());
}

export function editNoteComment(note: Note, restoreFocus: () => HTMLElement | null): void {
  if (!ctx || !ctx.frame.isConnected || ctx.page.path !== note.path) return;
  const { body, frame, page, svg } = ctx;
  showNoteCommentPlace(note);
  const block = noteBlock(note, body, page);
  const drawing = [...svg.querySelectorAll<SVGGElement>("g.mark")].find((mark) => mark.dataset.key === note.client_key);
  const rect = (block ? rectOf(block) : regionRect(note, body))
    ?? (drawing ? rectOf(drawing) : { x: 8, y: body.offsetTop, w: 1, h: 1 });
  const label = note.tool === "select" ? "Selection" : note.anchor?.label ? `Drawing · ${note.anchor.label}` : "Drawing";
  openComment({ page, frame, rect, label, draft: note, block, restoreFocus });
}

function renderMarks(): void {
  if (!ctx) return;
  const active = ctx;
  const { svg, pins, page, frame, body } = active;
  const s = store.get();
  const { all, open } = pageComments({ ...s, page });
  const blocks = new Map(open.map((note) => [note, noteBlock(note, body, page)]));
  const places = groupCommentPins(open, (note) => {
    const line = blocks.get(note)?.dataset.line;
    return line ? `block:${line}` : commentPlace(note);
  });
  const oldPins = new Map([...pins.querySelectorAll<HTMLButtonElement>(".pin")].map((button) => [button.dataset.commentPlace, button]));
  // Keep the strokes of a mark still being drawn, also when a comment arrives meanwhile.
  for (const g of [...svg.querySelectorAll<SVGGElement>("g.mark")]) {
    if (collecting?.group === g || arrowInHand === g) continue;
    if (g.dataset.key && g.dataset.key === openCommentKey(true) && !all.some((n) => n.client_key === g.dataset.key)) continue;
    g.remove();
  }
  const width = frame.scrollWidth || 1;
  const drawingTops = new Map<string, number>();
  for (const n of open) {
    const stale = n.doc_blob && page.hash && n.doc_blob !== page.hash;
    if (!n.ink?.paths?.length || stale) continue;
    const scale = n.ink.frame.width ? width / n.ink.frame.width : 1;
    const g = svgEl("g", { class: ["mark", finalComment(n) ? "final" : n.status], dataset: { key: n.client_key } });
    if (scale !== 1) g.setAttribute("transform", `scale(${scale})`);
    for (const d of n.ink.paths) {
      g.append(svgEl("path", { d, class: n.tool === "arrow" && d.includes("Z") ? "arrowhead" : undefined }));
    }
    svg.append(g);
    try { drawingTops.set(n.client_key, g.getBBox().y * scale); } catch { /* The SVG is still attaching. */ }
  }
  syncInkLayout(active);
  const buttons = places.map((pin) => {
    const note = pin.notes[0]!;
    const block = blocks.get(note);
    const top = block ? rectOf(block).y : (regionRect(note, body)?.y ?? drawingTops.get(note.client_key) ?? 0);
    const button = oldPins.get(pin.key) ?? h("button", {
      type: "button", dataset: { commentPlace: pin.key },
    }, h("span", { class: "pin-mark", "aria-hidden": "true" }));
    button.className = `pin ${pin.state}`;
    button.title = pin.label;
    button.setAttribute("aria-label", pin.label);
    if (button.dataset.mark !== pin.mark) {
      button.dataset.mark = pin.mark;
      replace(button.firstElementChild!, pin.mark === "✓" ? icon("check", 12) : pin.mark);
    }
    button.onclick = () => {
      if (pinOpensDraft(pin, store.get().user?.id)) {
        const rect = { x: frame.clientWidth - 360, y: top, w: 1, h: 1 };
        const target = note.anchor?.label ?? targetLabel(note.anchor ?? {});
        const label = note.tool === "select" ? "Selection" : target ? `Drawing · ${target}` : "Drawing";
        openComment({ page, frame, rect, label, draft: note, block });
        return;
      }
      const before = block?.getBoundingClientRect().top;
      const scroll = frame.closest<HTMLElement>(".page-scroll");
      const beforeWidth = scroll?.clientWidth;
      const beforeHeight = scroll?.clientHeight;
      const row = pin.state === "unresolved" ? pin.notes.find((item) => item.status === "unresolved")! : note;
      openPageCommentsAt(row, () => [...pins.querySelectorAll<HTMLButtonElement>(".pin")]
        .find((el) => el.dataset.commentPlace === pin.key) ?? null);
      const holdBlock = () => {
        if (!ctx || ctx.page.path !== page.path || before === undefined || !scroll) return;
        const narrower = scroll.clientWidth < beforeWidth!;
        const shorter = scroll.clientHeight < beforeHeight!;
        if (!narrower && !shorter) return;
        const currentBlock = ctx === active ? block : noteBlock(note, ctx.body, ctx.page);
        if (!currentBlock?.isConnected) return;
        const target = currentBlock.getBoundingClientRect();
        const canvas = scroll.getBoundingClientRect();
        const wanted = narrower ? before : target.top;
        // Keep the old height when the canvas narrows. If the list takes the
        // lower half, use the last position that still shows the whole block.
        const last = Math.max(canvas.top, canvas.bottom - target.height - 1);
        const top = shorter ? Math.min(last, Math.max(canvas.top, wanted)) : wanted;
        scroll.scrollTop += target.top - top;
      };
      requestAnimationFrame(() => {
        holdBlock();
        // The header can give way to a second row once its new width has been measured.
        requestAnimationFrame(holdBlock);
      });
    };
    oldPins.delete(pin.key);
    return { button, top };
  }).sort((a, b) => a.top - b.top);
  for (const old of oldPins.values()) old.remove();
  const tap = buttons[0]?.button.offsetHeight || 44;
  // The header's touch targets extend below the first row of the page.
  let nextTop = 23;
  for (const [i, { button, top }] of buttons.entries()) {
    const displayedTop = Math.max(nextTop, top);
    button.style.top = `${displayedTop}px`;
    nextTop = displayedTop + tap;
    if (pins.children[i] !== button) pins.insertBefore(button, pins.children[i] ?? null);
  }
  renderPill();
}

// ------------------------------------------------------------------ tool pill

let pillEl: HTMLElement | undefined;
let lastPillSig = "";
let headerComment: ReturnType<typeof commentButton> | undefined;

function mountToolPill(): HTMLElement {
  if (pillEl) return pillEl;
  pillEl = h("div", { class: "tool-pill", role: "toolbar", "aria-label": "Page tools" });
  lastPillSig = "";
  store.on(["route", "page", "notes", "tool", "bots", "space", "duo", "layoutTick"], renderPill);
  renderPill();
  return pillEl;
}

export function toolPill(): HTMLElement {
  return pillEl ?? mountToolPill();
}

function renderPill(): void {
  if (!pillEl) return;
  const s = store.get();
  const drafts = draftNoteCount(s);
  const space = s.page?.kind === "app" && levelFor(s.route, s.page, s.bots)?.level === "space";
  const showTools = canMarkCurrentPage(s) && (!space || isCommenting(s));
  const show = showTools || (space && drafts > 0);
  const canDiscard = s.notes.some((item) => item.path === s.page?.path && item.status === "draft");
  const botName = show ? (botById(s.page!.owner)?.name ?? "the agent") : "";
  const sig = show ? `1\x1f${s.page?.path}\x1f${s.page?.kind}\x1f${showTools}\x1f${drafts}\x1f${canDiscard}\x1f${botName}\x1f${openCommentCount(s)}` : "0";
  if (sig === lastPillSig) {
    syncPillMode(s);
    return;
  }
  lastPillSig = sig;

  pillEl.classList.toggle("hidden", !show);
  if (!show) return;

  const active = document.activeElement;
  let focusSel: string | null = null;
  if (active instanceof HTMLElement && pillEl.contains(active)) {
    if (active.matches(".comment-btn")) focusSel = ".comment-btn";
    else if (active.matches(".send")) focusSel = ".send";
    else if (active.matches(".discard")) focusSel = ".discard";
    else if (active.matches(".tool[data-tool]")) {
      const t = active.dataset.tool;
      if (t) focusSel = `.tool[data-tool="${CSS.escape(t)}"]`;
    }
  }

  headerComment = showTools ? commentButton("note") : undefined;
  const tools = markToolsFor(s);
  const buttons = tools.map((t) => h("button", {
      class: "tool", title: `${t.label} (${t.key})`, "aria-label": t.label, type: "button",
      dataset: { tap: "extended", tool: t.tool },
      onclick: () => store.set({ tool: t.tool }),
    }, icon(t.icon, 18)));
  const seg = showTools ? h("span", { class: "tool-seg" }, buttons, headerComment?.button) : null;
  const tray = commentTray("header");
  tray.update(s);
  replace(pillEl,
    drafts ? tray.send : null,
    canDiscard ? tray.discard : null,
    seg,
  );
  syncPillMode(s);

  if (focusSel && pillEl.isConnected) {
    const target = pillEl.querySelector<HTMLElement>(focusSel)
      ?? pillEl.querySelector<HTMLElement>(".tool-seg:not([data-tools-idle]) button.tool, [data-tools-idle] .comment-btn");
    if (target && getComputedStyle(target).display !== "none") {
      target.focus({ preventScroll: true });
    }
  }
}

function syncPillMode(s: ReturnType<typeof store.get>): void {
  const seg = pillEl?.querySelector<HTMLElement>(".tool-seg");
  if (!seg) return;
  seg.toggleAttribute("data-tools-idle", !isCommenting(s));
  for (const tool of seg.querySelectorAll<HTMLElement>("button.tool")) {
    tool.setAttribute("aria-pressed", String(tool.dataset.tool === s.tool));
  }
  headerComment?.update(s);
}

// ------------------------------------------------------------------ phone dock

export function mountDock(): HTMLElement {
  const el = h("div", { class: "dock hidden" });
  let askOwnerKey: string | null = null;

  const askBtn = h("button", {
    class: "field",
    type: "button",
    onclick: () => {
      const s = store.get();
      if (isPhoneTabMode(s)) {
        openPhonePageChat(() => askBtn, "chat");
        return;
      }
      const owner = botById(s.page?.owner) ?? botById(s.botId);
      if (owner) selectBot(owner.id);
      showChat();
      setTimeout(() => (document.querySelector(".composer textarea") as HTMLTextAreaElement | null)?.focus(), 30);
    },
  });

  const toggle = commentButton("dock");
  const tray = commentTray("dock");

  const toolBtns = MARK_TOOLS.map((tool) => ({
    tool: tool.tool,
    button: h("button", {
      class: "tool-tab", type: "button", dataset: { tool: tool.tool }, "aria-label": tool.label, "aria-pressed": "false",
      onclick: () => store.set({ tool: tool.tool }),
    }, icon(tool.icon, 18), h("span", null, tool.label)),
  }));
  const drawTools = h("div", { class: "dock-draw-tools" }, toolBtns.map((item) => item.button));
  const pointHint = h("span", { class: "dock-comment-hint" }, "Tap a card to comment");
  const openCommentsBtn = h("button", {
    class: "btn quiet dock-open-comments hidden",
    type: "button",
    onclick: () => openPhonePageChat(
      () => el.classList.contains("is-active") && !openCommentsBtn.classList.contains("hidden") ? openCommentsBtn : toggle.button,
      "comments",
    ),
  }) as HTMLButtonElement;
  const pointing = h("div", { class: "dock-point-tools hidden" }, pointHint);
  const tools = h("div", { class: "dock-tools hidden" }, drawTools, pointing, openCommentsBtn);
  el.append(h("div", { class: "dock-body" }, askBtn, tools, tray.send), toggle.button);

  const render = (): void => {
    const s = store.get();
    const show = isMobile() && s.route.view === "page" && !!s.page && s.page.path === s.route.path;
    const phoneDock = isPhoneTabMode(s);
    const dockVisible = show && !(phoneDock && readKeyboardViewport().kbOpen);
    el.classList.toggle("is-floating", phoneDock);
    el.classList.toggle("hidden", !dockVisible);
    if (!dockVisible || !s.page) return;
    const owner = botById(s.page.owner) ?? botById(s.botId);
    const roomNote = phoneDock && s.duo.mode === "none" && s.page.kind === "page";
    el.classList.toggle("room-note-dock", roomNote);
    const content = phoneDock && owner
      ? dockContent(owner, s.today, unreadReplyText(s, owner.id), s.page.path)
      : { text: `Ask ${owner?.name ?? "agent"}…`, dot: "" as const };
    const nextOwnerKey = owner
      ? `${roomNote ? 2 : phoneDock ? 1 : 0}:${owner.id}:${owner.name}:${owner.color}:${owner.state}:${owner.unread}:${owner.needs_review}:${owner.last_error ?? ""}:${owner.paused}:${s.layout?.agents.join(",") ?? ""}:${content.dot}:${content.text}`
      : `${phoneDock ? 1 : 0}::${content.text}`;
    if (nextOwnerKey !== askOwnerKey) {
      askOwnerKey = nextOwnerKey;
      if (phoneDock) {
        askBtn.classList.toggle("has-status", content.dot !== "");
        const text = owner && !content.text.toLowerCase().includes(owner.name.toLowerCase())
          ? `${owner.name}: ${content.text}` : content.text;
        askBtn.setAttribute("aria-label", text + (roomNote ? ". Chat" : ". Open chat"));
        replace(
          askBtn,
          owner ? crew(owner, 28) : null,
          content.dot ? h("span", { class: ["dock-dot", content.dot], "aria-hidden": "true" }) : null,
          h("span", { class: "dock-text" }, content.text),
          roomNote ? " " : null,
          roomNote ? h("span", { class: "room-chat-link", "aria-hidden": "true" }, icon("comment", 17), "Chat") : null,
        );
      } else {
        askBtn.classList.remove("has-status");
        askBtn.removeAttribute("aria-label");
        replace(askBtn, owner ? crew(owner, 28) : null, h("span", null, content.text));
      }
    }
    const canDraw = canMarkCurrentPage(s);
    const markTools = markToolsFor(s);
    const level = levelFor(s.route, s.page, s.bots);
    const canPoint = level?.level === "space" && s.page.kind === "app"
      && (s.space?.path === s.page.path || s.tool === "point");
    const eligible = canDraw || canPoint;
    const on = eligible && isCommenting(s);
    const count = openCommentCount(s);
    el.classList.toggle("is-active", on);
    askBtn.classList.toggle("hidden", on);
    tools.classList.toggle("hidden", !on);
    drawTools.classList.toggle("hidden", !canDraw);
    pointing.classList.toggle("hidden", !canPoint || canDraw);
    toggle.button.classList.toggle("hidden", !eligible || (canPoint && !phoneDock && !on) || (roomNote && !on));
    toggle.update(s);
    const openLabel = `${count} open`;
    if (openCommentsBtn.textContent !== openLabel) openCommentsBtn.textContent = openLabel;
    openCommentsBtn.classList.toggle("hidden", !phoneDock || !count);
    for (const { tool, button } of toolBtns) {
      const active = s.tool === tool;
      button.classList.toggle("hidden", !markTools.some((item) => item.tool === tool));
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    tray.update(s, eligible);
  };
  store.on([
    "route", "page", "botId", "bots", "layout", "tool", "notes", "showSource", "editingPage",
    "layoutTick", "conversation", "space", "duo", "owners", "today",
  ], render);
  onCommentDraftsChanged(render);
  watchKeyboard(render);
  render();
  return el;
}

// ------------------------------------------------------------------ keyboard

export function handlePageKeys(e: KeyboardEvent): boolean {
  const s = store.get();
  if (s.route.view !== "page" || e.defaultPrevented || isTyping(e.target)) return false;
  const tools = currentCommentTools(s);
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") return handleCommentShortcut("send");
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  const key = e.key.toLowerCase();
  if (key === "v" || e.key === "Escape") return handleCommentShortcut(e.key === "Escape" ? "cancel" : "stop");
  const ink = { p: "pen", a: "arrow", e: "eraser" } as const;
  const requested = key === "c" ? tools[0] : ink[key as keyof typeof ink];
  return requested ? handleCommentShortcut(requested) : false;
}
