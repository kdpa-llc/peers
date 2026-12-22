import { HTML_ENTITIES } from "./html-entities.ts";

// The kit projects the same tags and attributes over the frame's live text nodes.
const BREAKS = new Set("address article aside blockquote br caption dd details div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td text tfoot th thead tr ul".split(" "));
const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const RAW = new Set(["script", "style", "noscript", "textarea", "title"]);
const SKIP = new Set(["head", "template", "desc", "metadata"]);
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i;
const CARD_ID = /^[a-z0-9-]{1,60}$/;
// WHATWG HTML numeric character reference table for 0x80..0x9F (independent of Node ICU builds).
const LEGACY_NUMERIC: Record<number, string> = {
  0x80: "\u20ac", 0x82: "\u201a", 0x83: "\u0192", 0x84: "\u201e", 0x85: "\u2026",
  0x86: "\u2020", 0x87: "\u2021", 0x88: "\u02c6", 0x89: "\u2030", 0x8a: "\u0160",
  0x8b: "\u2039", 0x8c: "\u0152", 0x8e: "\u017d", 0x91: "\u2018", 0x92: "\u2019",
  0x93: "\u201c", 0x94: "\u201d", 0x95: "\u2022", 0x96: "\u2013", 0x97: "\u2014",
  0x98: "\u02dc", 0x99: "\u2122", 0x9a: "\u0161", 0x9b: "\u203a", 0x9c: "\u0153",
  0x9e: "\u017e", 0x9f: "\u0178",
};
const TAG_NAME = /[a-z][\w:-]*/iy;
const TAG_SPACE = /[\t\n\f\r ]+/y;
const ATTR_NAME = /[^\t\n\f\r /="'<>]+/y;
const BARE_VALUE = /[^\t\n\f\r <>]+/y;
// The longest name is 31 ASCII letters and digits, plus its semicolon.
const CHARACTER_REFERENCE = /&(?:#([xX][0-9a-fA-F]+|[0-9]+);?|([A-Za-z][A-Za-z0-9]{0,30};?))/g;

function decode(text: string, inAttribute = false): string {
  if (!text.includes("&")) return text;
  return text.replace(CHARACTER_REFERENCE, (ref: string, numeric: string | undefined, named: string | undefined, offset: number) => {
    if (named) {
      // The first match is the longest one, including legacy names without a semicolon.
      for (let length = named.length; length > 0; length--) {
        const name = named.slice(0, length);
        if (!Object.hasOwn(HTML_ENTITIES, name)) continue;
        const next = text[offset + 1 + length] ?? "";
        if (inAttribute && !name.endsWith(";") && /[=A-Za-z0-9]/.test(next)) return ref;
        return HTML_ENTITIES[name]! + named.slice(length);
      }
      return ref;
    }
    if (!numeric) return ref;
    const hex = numeric[0].toLowerCase() === "x";
    const value = parseInt(hex ? numeric.slice(1) : numeric, hex ? 16 : 10);
    if (!value || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return "\ufffd";
    if (value >= 0x80 && value <= 0x9f) return LEGACY_NUMERIC[value] ?? String.fromCodePoint(value);
    return String.fromCodePoint(value);
  });
}

function readAt(pattern: RegExp, html: string, at: number): string {
  pattern.lastIndex = at;
  return pattern.exec(html)?.[0] ?? "";
}

// Only look ahead from the current cursor. An unfinished quote consumes the
// rest of the input, so embedded '<' characters never restart that scan.
function readAttributes(html: string, at: number): { end: number; attrs?: Map<string, string>; selfClosing?: boolean } {
  if (html[at] === "<" || at === html.length) return { end: at };
  const attrs = new Map<string, string>();
  while (at < html.length) {
    at += readAt(TAG_SPACE, html, at).length;
    if (html[at] === ">") return { end: at + 1, attrs };
    if (html.startsWith("/>", at)) return { end: at + 2, attrs, selfClosing: true };
    if (html[at] === "<" || at === html.length) break;
    const key = readAt(ATTR_NAME, html, at);
    if (!key) { at++; continue; }
    at += key.length;
    at += readAt(TAG_SPACE, html, at).length;
    let value = "";
    if (html[at] === "=") {
      at++;
      at += readAt(TAG_SPACE, html, at).length;
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, at + 1);
        if (end < 0) return { end: html.length };
        value = html.slice(at + 1, end);
        at = end + 1;
      } else {
        value = readAt(BARE_VALUE, html, at);
        at += value.length;
      }
    }
    const name = key.toLowerCase();
    // Page locations, hashes and SVG attributes can dwarf the comment text.
    // Scan their quotes above, but only decode attributes used by the projection.
    if ((name === "class" || name === "style" || name === "hidden" || name === "data-card") && !attrs.has(name)) {
      attrs.set(name, decode(value, true));
    }
  }
  return { end: at };
}

/** Read authored card text without executing the space or parsing it as browser markup. */
export function extractSpaceCards(html: string): Map<string, string> {
  const ranges = new Map<string, [number, number] | null>();
  const parts: string[] = [];
  let length = 0;
  function append(text: string): void {
    let normalized = text.replace(/\s+/g, " ");
    if (normalized.startsWith(" ") && parts.at(-1)?.endsWith(" ")) normalized = normalized.slice(1);
    if (!normalized) return;
    parts.push(normalized);
    length += normalized.length;
  }
  const stack: { tag: string; hidden: boolean; position: number; card?: string }[] = [];
  const starts = new Map<string, number[]>();
  function closeAt(index: number): void {
    while (stack.length > index) {
      const { tag, hidden, position, card } = stack.pop()!;
      starts.get(tag)!.pop();
      if (card) ranges.set(card, ranges.has(card) ? null : [position, length]);
      if (!hidden && BREAKS.has(tag)) append(" ");
    }
  }
  let at = 0;
  while (at < html.length) {
    const start = at;
    if (html[at] !== "<") {
      const end = html.indexOf("<", at);
      at = end < 0 ? html.length : end;
      if (!stack.at(-1)?.hidden) append(decode(html.slice(start, at)));
      continue;
    }
    if (html.startsWith("<!", at)) {
      const comment = html.startsWith("<!--", at);
      const terminator = comment ? "-->" : ">";
      const end = html.indexOf(terminator, at + (comment ? 4 : 2));
      at = end < 0 ? html.length : end + terminator.length;
      continue;
    }
    const closing = html[at + 1] === "/";
    const nameAt = at + (closing ? 2 : 1);
    const tag = readAt(TAG_NAME, html, nameAt).toLowerCase();
    if (!tag) {
      if (!stack.at(-1)?.hidden) append("<");
      at++;
      continue;
    }
    const { end, attrs, selfClosing } = readAttributes(html, nameAt + tag.length);
    at = end;
    if (!attrs) {
      if (at < html.length && !stack.at(-1)?.hidden) append(decode(html.slice(start, at)));
      continue;
    }
    if (closing) {
      const i = starts.get(tag)?.at(-1);
      if (i !== undefined) closeAt(i);
      continue;
    }
    if (RAW.has(tag)) {
      // The fixed tag prefix prevents retrying inside a run of whitespace.
      const end = new RegExp(`</${tag}\\s*>`, "ig");
      end.lastIndex = at;
      at = end.exec(html) ? end.lastIndex : html.length;
      continue;
    }
    // These tags may omit their closing tags in ordinary authored HTML.
    const optional = tag === "li" ? ["li"] : tag === "dt" || tag === "dd" ? ["dt", "dd"]
      : tag === "tr" ? ["tr"] : tag === "td" || tag === "th" ? ["td", "th"] : [];
    const previous = stack.at(-1)?.tag;
    if (previous && (optional.includes(previous) || (previous === "p" && BREAKS.has(tag)))) closeAt(stack.length - 1);

    const hidden = stack.at(-1)?.hidden === true || SKIP.has(tag) || attrs.has("hidden")
      || HIDDEN_STYLE.test(attrs.get("style") ?? "") || (attrs.get("class") ?? "").split(/\s+/).includes("pk-pin");
    const id = attrs.get("data-card")?.trim();
    const card = !hidden && id && CARD_ID.test(id) ? id : undefined;
    if (!hidden && BREAKS.has(tag)) append(" ");
    if (VOID.has(tag) || (selfClosing && (tag === "svg" || starts.get("svg")?.length))) {
      if (card) ranges.set(card, ranges.has(card) ? null : [length, length]);
      continue;
    }
    const positions = starts.get(tag) ?? [];
    positions.push(stack.length);
    starts.set(tag, positions);
    stack.push({ tag, hidden, position: length, card });
  }
  closeAt(0);
  // Normalize before slicing so overlapping card ranges only cost their output.
  const plain = parts.join("");
  const cards = new Map<string, string>();
  for (const [card, range] of ranges) {
    if (range) cards.set(card, plain.slice(...range).trim());
  }
  return cards;
}
