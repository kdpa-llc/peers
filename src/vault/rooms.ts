/** An operator can prefer Rooms and withhold individual features (ADRs 0042 and 0044). */
const trials = ["decisions", "capture", "tasks", "reading", "team", "account", "shell", "search"];
const known = new Set([...trials, "evidence", "all"]);

/** Keep unrelated host configuration out of the container, even if pasted into this variable. */
export function disabledRooms(value: string | undefined): Set<string> {
  const names = value?.split(",").map((part) => part.trim().toLowerCase()) ?? [];
  return new Set(names.filter((name) => known.has(name)));
}

export function roomsFeatures(): string[] {
  const off = disabledRooms(process.env.PEERS_ROOMS_DISABLE);
  return off.has("all") ? [] : trials.filter((key) => !off.has(key));
}

/** Explanations and excerpts can be withdrawn while verified replies and receipts stay available. */
export function roomsEvidence(): boolean {
  return roomsFeatures().includes("decisions") && !disabledRooms(process.env.PEERS_ROOMS_DISABLE).has("evidence");
}
