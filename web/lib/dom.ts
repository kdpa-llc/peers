/**
 * DOM helpers. The whole client builds nodes with these; nothing assigns `innerHTML`, so no
 * page content can become markup (CONTRACT_TESTS #3).
 */

export type Child = Node | string | number | null | undefined | false | Child[];
type Listener = (event: any) => void;
type Props = {
  class?: string | (string | false | null | undefined)[];
  style?: Record<string, string | number | undefined>;
  dataset?: Record<string, string | undefined>;
  [key: string]: unknown;
};

function applyProps(el: Element, props: Props | null | undefined): void {
  if (!props) return;
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") {
      const cls = Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value);
      if (cls) el.setAttribute("class", cls);
    } else if (key === "style") {
      const style = (el as HTMLElement).style;
      for (const [prop, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        if (prop.startsWith("--")) style.setProperty(prop, String(v));
        else (style as any)[prop] = typeof v === "number" && !/opacity|zIndex|flex/.test(prop) ? `${v}px` : String(v);
      }
    } else if (key === "dataset") {
      for (const [k, v] of Object.entries(value as Record<string, string | undefined>)) {
        if (v !== undefined) (el as HTMLElement).dataset[k] = v;
      }
    } else if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), value as Listener);
    } else if (key === "ref" && typeof value === "function") {
      (value as (el: Element) => void)(el);
    } else if (key === "value" && "value" in el) {
      (el as HTMLInputElement).value = String(value);
    } else if (key === "checked" && "checked" in el) {
      (el as HTMLInputElement).checked = Boolean(value);
    } else if (value === true) {
      el.setAttribute(key, "");
    } else {
      el.setAttribute(key, String(value));
    }
  }
}

function append(parent: ParentNode, child: Child): void {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) { for (const c of child) append(parent, c); return; }
  if (child instanceof Node) {
    parent.append(child);
    return;
  }
  // Strings, numbers, and any other non-node values only ever become text nodes: nothing is parsed as markup.
  parent.append(document.createTextNode(String(child)));
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, props?: Props | null, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  applyProps(el, props);
  for (const c of children) append(el, c);
  return el;
}

const SVG_NS = "http://www.w3.org/2000/svg";

export function s<K extends keyof SVGElementTagNameMap>(
  tag: K, props?: Props | null, ...children: Child[]
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  applyProps(el, props);
  for (const c of children) append(el, c);
  return el as SVGElementTagNameMap[K];
}

export function clear(el: Element): void {
  el.replaceChildren();
}

/**
 * Set a label that is refreshed while the page is in use. Safari drops a click when the text under the
 * pointer is replaced between press and release, even by the same text, so edit it in place.
 */
export function setText(el: Element, text: string): void {
  const only = el.childNodes.length === 1 ? el.firstChild : null;
  if (only?.nodeType === 3) {
    if (only.nodeValue !== text) only.nodeValue = text;
  } else if (el.textContent !== text) el.textContent = text;
}

export function replace(el: Element, ...children: Child[]): void {
  if (children.length === 0) {
    el.replaceChildren();
    return;
  }
  if (children.length === 1) {
    const only = children[0];
    if (only === null || only === undefined || only === false) {
      el.replaceChildren();
      return;
    }
    if (only instanceof Node) {
      el.replaceChildren(only);
      return;
    }
    if (!Array.isArray(only)) {
      el.replaceChildren(document.createTextNode(String(only)));
      return;
    }
  }
  const f = document.createDocumentFragment();
  for (const c of children) append(f, c);
  el.replaceChildren(f);
}

/** Insert fresh siblings in their new order while leaving one child attached. */
export function replaceAround(parent: HTMLElement, fresh: ParentNode, keep: Node, placeholder: Node): void {
  for (const child of [...parent.childNodes]) {
    if (child !== keep) child.remove();
  }
  let before: Node | null = keep;
  for (const child of [...fresh.childNodes]) {
    if (child === placeholder) before = null;
    else parent.insertBefore(child, before);
  }
}

export function frag(...children: Child[]): DocumentFragment {
  const f = document.createDocumentFragment();
  for (const c of children) append(f, c);
  return f;
}

export function onOutside(el: Element, fn: () => void): () => void {
  let active = true;
  const handler = (e: PointerEvent): void => {
    if (!el.contains(e.target as Node)) fn();
  };
  const timer = setTimeout(() => {
    if (active) document.addEventListener("pointerdown", handler, true);
  }, 0);
  return () => {
    active = false;
    clearTimeout(timer);
    document.removeEventListener("pointerdown", handler, true);
  };
}

export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const mod = (e: KeyboardEvent | MouseEvent): boolean => (isMac ? e.metaKey : e.ctrlKey);

export function watchKeyboard(update: () => void): () => void {
  const vv = window.visualViewport;
  vv?.addEventListener("resize", update);
  vv?.addEventListener("scroll", update);
  window.addEventListener("resize", update);
  return () => {
    vv?.removeEventListener("resize", update);
    vv?.removeEventListener("scroll", update);
    window.removeEventListener("resize", update);
  };
}

/** Hold the visible passage across a change of reading width, including on WebKit. */
export function readingAnchor(scroll: HTMLElement): (() => void) | null {
  const top = scroll.getBoundingClientRect().top;
  const block = Array.from(scroll.querySelectorAll<HTMLElement>(".md-block")).find((b) => b.getBoundingClientRect().bottom > top + 4);
  if (!block) return null;
  const offset = block.getBoundingClientRect().top - top;
  return () => {
    if (!block.isConnected || !scroll.clientHeight || !block.getClientRects().length) return;
    const b = block.getBoundingClientRect();
    // Keep at least the last line in view even if the passage gets shorter.
    const target = Math.max(offset, Math.min(0, 8 - b.height));
    const delta = b.top - scroll.getBoundingClientRect().top - target;
    if (Math.abs(delta) > 1) scroll.scrollTop += delta;
  };
}
