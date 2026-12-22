/** Contract #21. Ignore an incomplete or malformed hint from a sandboxed app. */
export function spaceLocation(raw: unknown): { line: number; hash: string } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { line, hash } = raw as Record<string, unknown>;
  if (Object.keys(raw).length !== 2 || !Object.hasOwn(raw, "line") || !Object.hasOwn(raw, "hash")) return;
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1) return;
  if (typeof hash !== "string" || hash.length !== 64 || !/^[a-f0-9]{64}$/.test(hash)) return;
  return { line, hash };
}
