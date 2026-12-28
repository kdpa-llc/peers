/** Compare plain JSON values, so that a refresh that changed nothing does not redraw the panes. */

export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((value, i) => same(value, other[i]));
  }
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]));
}

/** The patch with every value that equals the current one replaced by it. The store then sees no change. */
export function unchanged<S extends object, P extends Partial<S>>(current: S, patch: P): P {
  const next = { ...patch };
  for (const key of Object.keys(patch) as (keyof P & keyof S)[]) {
    if (same(current[key], patch[key])) next[key] = current[key] as unknown as P[typeof key];
  }
  return next;
}
