export type AnnotationRedo = { from: string; attempt: string };

type Place = {
  anchor?: { card?: string; quote?: PlaceQuote; to?: { card?: string; quote?: PlaceQuote };
    lines?: readonly [number, number]; page?: number; region?: readonly number[] };
  ink?: { paths: readonly string[] } | null;
};

type PlaceQuote = { exact: string; prefix?: string; suffix?: string };

function sameQuote(a?: PlaceQuote, b?: PlaceQuote): boolean {
  if (!a?.exact || !b?.exact) return !a?.exact && !b?.exact;
  return a.exact === b.exact && (a.prefix ?? "") === (b.prefix ?? "") && (a.suffix ?? "") === (b.suffix ?? "");
}

/** A redo cannot take a place that already has a draft by the same author. */
export function sameAnnotationPlace(a: Place, b: Place): boolean {
  const from = a.anchor;
  const to = b.anchor;
  if (from?.card || to?.card || from?.to?.card || to?.to?.card) {
    if (from?.card !== to?.card || from?.to?.card !== to?.to?.card
      || !sameQuote(from?.quote, to?.quote) || !sameQuote(from?.to?.quote, to?.to?.quote)) return false;
  } else if (from?.lines || to?.lines) {
    return !!from?.lines && !!to?.lines && from.lines[0] <= to.lines[1] && to.lines[0] <= from.lines[1];
  } else if (from?.region || to?.region) {
    return (from?.page ?? 0) === (to?.page ?? 0) && from?.region?.join(",") === to?.region?.join(",");
  }
  const aPaths = a.ink?.paths ?? [];
  const bPaths = b.ink?.paths ?? [];
  return aPaths.length === bPaths.length && aPaths.every((path, i) => path === bPaths[i]);
}
