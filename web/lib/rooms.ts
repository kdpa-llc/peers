/** Reversible per-tab design trials. Never persist draft text, paths, account data or URLs. */
export const roomFeatures = ["decisions", "capture", "tasks", "reading", "team", "account", "shell", "search"] as const;
export type RoomFeature = typeof roomFeatures[number];

/** Keep optional companion styles in the same order for source and bundled launches. */
export function roomStyleNames(features: ReadonlySet<RoomFeature>): string[] {
  const styles = roomFeatures.filter(feature => features.has(feature)).map(feature => "rooms-" + feature);
  if (features.has("decisions") || features.has("search") || features.has("shell")) styles.push("rooms-spaces");
  if (features.has("decisions")) styles.push("rooms-pins");
  if (features.has("tasks")) styles.push("rooms-agenda");
  if (features.has("reading")) styles.push("rooms-outline");
  if (features.has("account") || features.has("decisions")) styles.push("rooms-connections");
  return styles;
}

export function parseRooms(value: string | null): Set<RoomFeature> {
  if (value === "all" || value === "1") return new Set(roomFeatures);
  const list = value?.split(",") ?? [];
  return new Set(roomFeatures.filter((feature) => list.includes(feature)));
}

function requested(): Set<RoomFeature> {
  if (typeof location === "undefined") return new Set();
  const explicit = new URLSearchParams(location.search).get("rooms");
  const key = "peers.rooms";
  const preferred = typeof document !== "undefined" && document.documentElement.dataset.roomsDefault === "all" ? "all" : null;
  // A deliberate choice stays in this tab. Never persist the server default:
  // a future rollback must reach tabs that did not make a choice (ADR 0044).
  try {
    if (explicit === null) return parseRooms(sessionStorage.getItem(key) ?? preferred);
    const safe = [...parseRooms(explicit)].join(",");
    if (safe || explicit === "off") sessionStorage.setItem(key, safe || "off");
    else sessionStorage.removeItem(key);
  } catch { /* The URL and server setting still work without storage. */ }
  return parseRooms(explicit ?? preferred);
}

const selected = requested();
// Queue only the opted-in styles while the server confirms capabilities.
if (typeof document !== "undefined" && selected.size && !document.documentElement.dataset.roomsAssets) {
  for (const name of ["rooms", ...roomStyleNames(selected)]) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/web/styles/" + name + ".css";
    document.head.append(link);
  }
}
let available = new Set<RoomFeature>();
let presentation: Set<RoomFeature> | undefined;
/** Keep mounted controls, CSS, pending operations and their drafts together
 * for the life of the document. A later capability change takes effect for
 * writes immediately and for navigation on the next deliberate reload. */
export function roomsEnabled(feature: RoomFeature): boolean {
  return presentation?.has(feature) ?? false;
}
export function roomsOffered(feature: RoomFeature): boolean {
  return available.has(feature);
}
export function roomsWithdrawn(): boolean {
  return roomFeatures.some((feature) => roomsEnabled(feature) && !available.has(feature));
}
export function roomsRequested(feature: RoomFeature): boolean { return selected.has(feature); }
export function roomsAvailable(): boolean { return available.size > 0; }

/** Tint is decorative. A per-tab preference makes the neutral comparison reversible in place. */
export function setNeutralRooms(enabled: boolean): void {
  document.documentElement.toggleAttribute("data-rooms-neutral", enabled);
  try { sessionStorage.setItem("peers.rooms.neutral", enabled ? "1" : "0"); } catch { /* private mode */ }
}

/** Server capabilities are authoritative. A new client against a legacy server stays on the old paths. */
export function applyRooms(features: readonly string[] | undefined): void {
  available = new Set(roomFeatures.filter((feature) => features?.includes(feature)));
  presentation ??= new Set(roomFeatures.filter((feature) => selected.has(feature) && available.has(feature)));
  const active = roomFeatures.filter(roomsEnabled);
  if (active.length) document.documentElement.dataset.rooms = active.join(" ");
  else delete document.documentElement.dataset.rooms;
  try { document.documentElement.toggleAttribute("data-rooms-neutral", active.length > 0 && sessionStorage.getItem("peers.rooms.neutral") === "1"); } catch { /* private mode */ }
}

export function roomsSwitchURL(enabled: boolean): string {
  const url = new URL(location.href);
  url.searchParams.delete("pair");
  url.searchParams.set("rooms", enabled ? "all" : "off");
  return url.pathname + url.search + url.hash;
}
