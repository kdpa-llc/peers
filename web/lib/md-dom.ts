/**
 * Markdown node tree → DOM. Text goes in through text nodes and attributes only; there is no
 * HTML parsing anywhere on this path (CONTRACT_TESTS #3). Every block element carries
 * `data-line="start-end"` so marks map back to source lines.
 */
import { plainText, type MdBlock, type MdInline } from "../../src/vault/markdown.ts";
import { h } from "./dom.ts";
import { icon } from "./icons.ts";
import { renderOpenUiBlock } from "./openui-dom.ts";
import { orgDateLabel } from "./tasks.ts";

export type RenderHooks = {
  /** Resolve a wikilink target to a vault path, or undefined when it does not exist. */
  resolveWiki(target: string): string | undefined;
  pendingWikiTree?(): Promise<void> | null;
  /** Resolve a relative vault link or image path against the page's folder. */
  resolveVault(href: string): string;
  /** Open a vault path (and optional heading). */
  open(path: string, heading?: string): void;
  /** URL that serves raw bytes of a vault file. */
  rawUrl(path: string): string;
  /** Optional notification when the user clicks an unresolved link or missing heading. */
  onMissing?(label: string): void;
  /** Optional handler for interactive OpenUI @ToAssistant / form submit actions. */
  onAssistantAction?(text: string): void | Promise<void>;
  /** True when rendering a live streaming assistant reply. */
  streaming?: boolean;
};

type RenderCtx = RenderHooks & { headingIds: Set<string>; usedHeadingIds?: boolean };

const lineAttr = (line: [number, number]): string => `${line[0]}-${line[1]}`;

function collectHeadingIds(blocks: readonly MdBlock[], out: Set<string>): void {
  for (const b of blocks) {
    if (b.t === "heading") out.add(b.id);
    else if (b.t === "quote" || b.t === "callout") collectHeadingIds(b.c, out);
    else if (b.t === "list") {
      for (const it of b.items) collectHeadingIds(it.c, out);
    }
  }
}

export function renderBlocks(blocks: MdBlock[], hooks: RenderHooks): DocumentFragment {
  const headingIds = new Set<string>();
  collectHeadingIds(blocks, headingIds);
  const ctx: RenderCtx = { ...hooks, headingIds };
  const f = document.createDocumentFragment();
  for (const b of blocks) f.append(renderBlock(b, ctx));
  return f;
}

export type BlockRenderer = {
  readonly container: HTMLElement;
  render(blocks: readonly MdBlock[]): void;
  reset(): void;
};

/**
 * Incremental block-by-block Markdown/OpenUI renderer for streaming replies.
 * Reuses untouched leading DOM blocks so finished paragraphs and OpenUI widgets
 * above the growing tail keep their exact DOM nodes, selection, and interactive state.
 */
export function createBlockRenderer(hooks: RenderHooks, container = h("div", { class: "md" })): BlockRenderer {
  let prev: { sig: string; node: HTMLElement; usedHeadingIds: boolean }[] = [];
  let prevHeadingKey = "";

  return {
    container,
    render(blocks: readonly MdBlock[]): void {
      const headingIds = new Set<string>();
      collectHeadingIds(blocks, headingIds);
      const headingKey = [...headingIds].sort().join("\0");
      const headingsChanged = headingKey !== prevHeadingKey;
      const sigs = blocks.map((b) => JSON.stringify(b));

      let diffAt = 0;
      const minLen = Math.min(prev.length, sigs.length);
      while (diffAt < minLen && prev[diffAt]!.sig === sigs[diffAt] && !(headingsChanged && prev[diffAt]!.usedHeadingIds)) {
        diffAt++;
      }

      if (diffAt === prev.length && diffAt === sigs.length) {
        prevHeadingKey = headingKey;
        return;
      }

      for (let i = prev.length - 1; i >= diffAt; i--) {
        prev[i]!.node.remove();
      }
      prev.length = diffAt;

      const frag = blocks.length - diffAt > 1 ? document.createDocumentFragment() : null;
      for (let i = diffAt; i < blocks.length; i++) {
        const ctx: RenderCtx = { ...hooks, headingIds, usedHeadingIds: false };
        const node = renderBlock(blocks[i]!, ctx);
        if (frag) frag.append(node);
        else container.append(node);
        prev.push({ sig: sigs[i]!, node, usedHeadingIds: Boolean(ctx.usedHeadingIds) });
      }
      if (frag) container.append(frag);
      prevHeadingKey = headingKey;
    },
    reset(): void {
      container.replaceChildren();
      prev = [];
      prevHeadingKey = "";
    },
  };
}

function renderBlock(b: MdBlock, hooks: RenderCtx): HTMLElement {
  const data = { line: lineAttr(b.line) };
  switch (b.t) {
    case "heading": {
      const tag = (`h${Math.min(6, Math.max(1, b.level))}`) as "h1";
      // Org headings carry a task state, a priority and tags. Separate them with
      // text spaces so DOM text selection and comment anchoring match source text.
      const kids: (Node | string | null)[] = [];
      if (b.todo) kids.push(h("span", { class: ["todo-kw", `todo-${b.todo.toLowerCase()}`, b.done && "done"] }, b.todo), " ");
      if (b.priority) kids.push(h("span", { class: "todo-pri" }, `#${b.priority}`), " ");
      kids.push(...inline(b.c, hooks));
      if (b.tags?.length) {
        const tagEls: (Node | string)[] = [];
        b.tags.forEach((t, idx) => {
          if (idx > 0) tagEls.push(" ");
          tagEls.push(h("span", { class: "tag" }, t));
        });
        kids.push(" ", h("span", { class: "heading-tags" }, ...tagEls));
      }
      return h(tag, { class: ["md-block", b.todo && "task-heading", b.done && "task-done"], id: `h-${b.id}`, dataset: data }, ...kids);
    }
    case "drawer":
      return h("details", { class: "md-block org-drawer", dataset: data },
        h("summary", null, `${b.name === "PROPERTIES" ? "Properties" : b.name.charAt(0) + b.name.slice(1).toLowerCase()} · ${b.props.length}`),
        h("div", { class: "props" }, b.props.map(([k, v]) => h("span", { class: "prop" },
          k ? h("span", { class: "prop-k" }, k.toLowerCase()) : null, h("span", { class: "prop-v" }, v)))));
    case "planning":
      return h("div", { class: "md-block planning", dataset: data }, b.items.map((p) => h("span", { class: ["plan", `plan-${p.kind.toLowerCase()}`] },
        h("span", { class: "plan-k" }, p.kind === "SCHEDULED" ? "Scheduled" : p.kind === "DEADLINE" ? "Deadline" : "Closed"),
        h("span", { class: "plan-v", title: p.date }, orgDateLabel(p.date, new Date())))));
    case "para":
      return h("p", { class: "md-block", dataset: data }, inline(b.c, hooks));
    case "code":
      if (b.lang && /^(openui|openui-lang)$/i.test(b.lang.trim())) {
        return h("div", { class: "md-block md-openui", dataset: data },
          renderOpenUiBlock(b.v, {
            openPage: hooks.open,
            resolveVault: hooks.resolveVault,
            onAssistantAction: hooks.onAssistantAction,
            streaming: hooks.streaming,
          }));
      }
      return h("div", { class: "md-block md-code", dataset: data },
        b.lang ? h("div", { class: "md-code-lang" }, b.lang) : null,
        h("pre", null, h("code", null, b.v)));
    case "quote":
      return h("blockquote", { class: "md-block", dataset: data }, renderBlocks(b.c, hooks));
    case "callout":
      return h("div", { class: ["md-block", "callout", `callout-${calloutTone(b.kind)}`], dataset: { ...data, kind: b.kind } },
        h("div", { class: "callout-title" }, icon(calloutIcon(b.kind), 15), h("span", null, inline(b.title, hooks))),
        b.c.length ? h("div", { class: "callout-body" }, renderBlocks(b.c, hooks)) : null);
    case "list": {
      const tag = b.ordered ? "ol" : "ul";
      const el = h(tag, {
        class: ["md-block", b.items.some((i) => i.task !== null) && "task-list"],
        dataset: data,
        ...(b.ordered && b.start !== 1 ? { start: b.start } : {}),
      });
      for (const item of b.items) {
        const li = h("li", { class: ["md-block", item.task !== null && "task"], dataset: { line: lineAttr(item.line) } });
        if (item.task !== null) {
          li.appendChild(h("span", {
            class: ["task-box", item.task && "done"], role: "img",
            "aria-label": item.task ? "done" : "not done",
          }, item.task ? icon("check", 12) : null));
        }
        const body = h("div", { class: "li-body" });
        // A single paragraph item renders inline, like a tight list.
        if (item.c.length === 1 && item.c[0]!.t === "para") {
          body.appendChild(h("span", { class: "md-block", dataset: { line: lineAttr(item.c[0]!.line) } }, inline(item.c[0]!.c, hooks)));
        } else {
          body.appendChild(renderBlocks(item.c, hooks));
        }
        li.appendChild(body);
        el.appendChild(li);
      }
      return el;
    }
    case "table":
      return h("div", { class: "md-block md-table", dataset: data },
        h("table", null,
          b.head.length
            ? h("thead", null, h("tr", b.headLine === undefined ? null : { dataset: { line: lineAttr([b.headLine, b.headLine]) } }, b.head.map((cell, i) =>
                h("th", { style: { textAlign: b.align[i] ?? undefined } }, inline(cell, hooks)))))
            : null,
          h("tbody", null, b.rows.map((row, rowIndex) => h("tr", { dataset: { line: lineAttr([b.rowLines[rowIndex]!, b.rowLines[rowIndex]!]) } }, row.map((cell, i) =>
            h("td", { style: { textAlign: b.align[i] ?? undefined } }, inline(cell, hooks))))))));
    case "hr":
      return h("hr", { class: "md-block", dataset: data });
    case "frontmatter":
      return h("div", { class: "md-block props", dataset: data },
        b.props.map(([k, v]) => h("span", { class: "prop" }, h("span", { class: "prop-k" }, k), h("span", { class: "prop-v" }, formatPropVal(k, v)))));
  }
}

const PROP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function formatPropVal(k: string, v: string): string {
  const s = v.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    const m = Number(iso[2]) - 1;
    const d = Number(iso[3]);
    if (m >= 0 && m < 12 && d >= 1 && d <= 31) return `${PROP_MONTHS[m]} ${d}, ${iso[1]}`;
  }
  if (k.trim().toLowerCase() === "status" && /^[a-z][a-z\s-]{0,24}$/.test(s)) {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  return v;
}

function calloutTone(kind: string): string {
  if (["warning", "caution", "attention"].includes(kind)) return "warn";
  if (["danger", "error", "bug", "failure", "fail"].includes(kind)) return "danger";
  if (["tip", "hint", "important", "success", "check", "done"].includes(kind)) return "good";
  return "info";
}

function calloutIcon(kind: string): string {
  const tone = calloutTone(kind);
  return tone === "warn" || tone === "danger" ? "alert" : tone === "good" ? "sparkle" : "comment";
}

function inline(nodes: MdInline[], hooks: RenderCtx): Node[] {
  return nodes.map((n) => inlineNode(n, hooks));
}

// The tree and the current note can arrive in either order (#39). Keep the
// enclosing block, selection and any open comment when the file list changes.
const wikiUpdates = new WeakMap<Element, () => void>();
export function refreshWikiLinks(root: ParentNode): void {
  for (const node of root.querySelectorAll(".wiki")) wikiUpdates.get(node)?.();
}

function wikiLink(
  target: string, label: string | Node[], hooks: RenderCtx,
  opts: { heading?: string; anchor?: boolean; embed?: boolean } = {},
): HTMLElement {
  const link = h("a", {
    href: "#", class: ["int", "wiki", opts.embed && "embed"],
    onclick: async (e: Event) => {
      e.preventDefault();
      const pending = hooks.pendingWikiTree?.();
      if (pending) {
        if (link.hasAttribute("aria-busy")) return;
        const route = location.hash;
        link.setAttribute("aria-busy", "true");
        try { await pending; } catch { return; } finally { link.removeAttribute("aria-busy"); }
        if (!link.isConnected || location.hash !== route) return;
      }
      const path = hooks.resolveWiki(target);
      if (path) hooks.open(path, opts.heading);
      else hooks.onMissing?.(target);
    },
  }, opts.embed ? icon(/\.pdf$/i.test(target) ? "pdf" : "file", 14) : null, label);
  let shown: HTMLElement = link;
  const refresh = () => {
    const path = hooks.resolveWiki(target);
    if (opts.embed && path && /\.(png|jpe?g|gif|webp|svg)$/i.test(path)) {
      const src = hooks.rawUrl(path);
      if (shown.getAttribute("src") === src) return;
      const img = h("img", { class: "wiki md-img", src, alt: String(label), loading: "lazy" });
      wikiUpdates.set(img, refresh);
      shown.replaceWith(img);
      shown = img;
      return;
    }
    const loading = !path && Boolean(hooks.pendingWikiTree?.());
    link.classList.toggle("missing", !path && !loading);
    link.title = path ?? (loading ? "Loading files…" : opts.anchor
      ? `${target} (no matching heading or page)` : `${target} (no such page yet)`);
    if (shown !== link) shown.replaceWith(link);
    shown = link;
  };
  wikiUpdates.set(link, refresh);
  refresh();
  return shown;
}

function inlineNode(n: MdInline, hooks: RenderCtx): Node {
  switch (n.t) {
    case "text": return document.createTextNode(n.v);
    case "br": return h("br");
    case "code": return h("code", null, n.v);
    case "em": return h("em", null, inline(n.c, hooks));
    case "strong": return h("strong", null, inline(n.c, hooks));
    case "del": return h("del", null, inline(n.c, hooks));
    case "mark": return h("mark", null, inline(n.c, hooks));
    case "tag": return h("span", { class: "tag" }, `#${n.v}`);
    case "link": {
      if (n.kind === "url") {
        return h("a", { href: n.href, target: "_blank", rel: "noopener noreferrer nofollow", class: "ext" }, inline(n.c, hooks));
      }
      if (n.kind === "anchor") {
        hooks.usedHeadingIds = true;
        const id = n.href.slice(1);
        if (hooks.headingIds.has(id)) {
          return h("a", {
            href: "#", class: "int",
            onclick: (e: Event) => { e.preventDefault(); document.getElementById(`h-${id}`)?.scrollIntoView({ behavior: "smooth" }); },
          }, inline(n.c, hooks));
        }
        const targetText = n.target ?? (plainText(n.c).trim() || id);
        return wikiLink(targetText, inline(n.c, hooks), hooks, { anchor: true });
      }
      const target = hooks.resolveVault(decodeSafe(n.href));
      return h("a", {
        href: "#", class: "int",
        onclick: (e: Event) => { e.preventDefault(); hooks.open(target, n.heading); },
      }, inline(n.c, hooks));
    }
    case "wikilink": {
      if (!n.target && n.heading) {
        hooks.usedHeadingIds = true;
        const hid = slug(n.heading);
        const exists = hooks.headingIds.has(hid);
        return h("a", {
          href: "#", class: ["int", !exists && "missing"],
          title: exists ? n.heading : `${n.heading} (no matching heading)`,
          onclick: (e: Event) => {
            e.preventDefault();
            const el = document.getElementById(`h-${hid}`);
            if (el) el.scrollIntoView({ behavior: "smooth" });
            else hooks.onMissing?.(n.heading!);
          },
        }, n.label);
      }
      return wikiLink(n.target, n.label, hooks, { heading: n.heading });
    }
    case "img":
      return image(n.src, n.kind === "url", n.alt, hooks);
    case "embed": return wikiLink(n.target, n.label ?? n.target, hooks, { embed: true });
  }
}

function image(src: string, remote: boolean, alt: string, hooks: RenderCtx): Node {
  if (!remote) {
    return h("img", { class: "md-img", src: hooks.rawUrl(hooks.resolveVault(decodeSafe(src))), alt, loading: "lazy" });
  }
  // Remote images stay blocked until asked for: a bot could otherwise leak data through
  // an image URL the moment a page renders.
  const chip: HTMLElement = h("button", {
    class: "remote-img", type: "button", title: src,
    onclick: () => {
      chip.replaceWith(h("img", { class: "md-img", src, alt, referrerpolicy: "no-referrer" }));
    },
  }, icon("image", 14), h("span", null, `Remote image blocked${alt ? ` · ${alt}` : ""}`), h("span", { class: "remote-load" }, "Load"));
  return chip;
}

function decodeSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function slug(text: string): string {
  return text.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-").replace(/-+/g, "-");
}
