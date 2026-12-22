type Reply = { threadId: string; at?: string };
export type Need = { key: string; reply?: Reply };
export type NeedResult = { kind: "answered"; choice: string } | { kind: "read" } | { kind: "settled" } | { kind: "newer-reply" };
type Entry<T> = { item: T; result?: NeedResult; unavailable?: boolean };
export type NeedsQueue<T> = {
  entries: readonly Entry<T>[];
  current: string | null;
  finished: boolean;
  finishedFrom?: string;
  deferred?: readonly string[];
};

export function startNeeds<T extends Need>(items: readonly T[]): NeedsQueue<T> {
  return { entries: items.map((item) => ({ item })), current: items[0]?.key ?? null, finished: false };
}

export function syncNeeds<T extends Need>(queue: NeedsQueue<T>, items: readonly T[], pending?: ReadonlySet<string>): NeedsQueue<T> {
  const known = new Set([...queue.entries.map(({ item }) => item.key), ...(queue.deferred ?? [])]);
  if (queue.current === null) {
    if (!queue.finished) return queue;
    const arrived = items.filter((item) => !known.has(item.key)).map((item) => item.key);
    return arrived.length ? { ...queue, deferred: [...(queue.deferred ?? []), ...arrived] } : queue;
  }
  const live = new Set(items.map((item) => item.key));
  const newestReplies = new Map<string, string>();
  for (const { reply } of items) {
    if (reply?.at && reply.at > (newestReplies.get(reply.threadId) ?? "")) {
      newestReplies.set(reply.threadId, reply.at);
    }
  }
  const entries: Entry<T>[] = [];
  for (const entry of queue.entries) {
    const { key, reply } = entry.item;
    const newer = reply?.at && (newestReplies.get(reply.threadId) ?? "") > reply.at;
    if (newer && key === queue.current && (!entry.result || entry.result.kind === "settled") && !pending?.has(key)) {
      entries.push({ ...entry, result: { kind: "newer-reply" } });
    } else if (live.has(key) || entry.result || pending?.has(key)) {
      entries.push(entry.unavailable ? { item: entry.item, result: entry.result } : entry);
    } else if (key === queue.current) entries.push({ ...entry, result: { kind: "settled" } });
    else entries.push(entry.unavailable ? entry : { ...entry, unavailable: true });
  }
  for (const item of items) {
    if (!known.has(item.key)) entries.push({ item });
  }
  return { ...queue, entries };
}

export function needsIndex<T extends Need>(queue: NeedsQueue<T>): number {
  return queue.entries.findIndex(({ item }) => item.key === queue.current);
}

export function stepNeeds<T extends Need>(queue: NeedsQueue<T>, step: 1 | -1): NeedsQueue<T> {
  if (queue.finished && step === -1) {
    return { ...queue, current: queue.finishedFrom ?? null, finished: false };
  }
  const index = needsIndex(queue);
  if (index < 0 || index + step < 0) return queue;
  const entries = [...queue.entries];
  let destination = index + step;
  while (entries[destination]?.unavailable) {
    entries.splice(destination, 1);
    if (step < 0) destination--;
  }
  const next = entries[destination];
  if (step < 0 && !next) return { ...queue, entries };
  return next ? { ...queue, entries, current: next.item.key } : finishNeeds({ ...queue, entries });
}

export function finishNeeds<T extends Need>(queue: NeedsQueue<T>): NeedsQueue<T> {
  return queue.current === null ? queue
    : { ...queue, current: null, finished: true, finishedFrom: queue.current };
}

export function settleNeed<T extends Need>(queue: NeedsQueue<T>, key: string, result: NeedResult): NeedsQueue<T> {
  return {
    ...queue,
    entries: queue.entries.map((entry) => entry.item.key === key ? { item: entry.item, result } : entry),
  };
}

export function recordNeedsRead<T extends Need>(queue: NeedsQueue<T>, read: Reply): NeedsQueue<T> {
  const entry = queue.entries.find(({ item }) => item.reply?.threadId === read.threadId
    && (!item.reply.at || item.reply.at === read.at));
  return entry ? settleNeed(queue, entry.item.key, { kind: "read" }) : queue;
}

export function needsSummary<T>(queue: NeedsQueue<T>): string {
  const answered = queue.entries.filter(({ result }) => result?.kind === "answered" || result?.kind === "read").length;
  const left = queue.entries.filter(({ result, unavailable }) => !result && !unavailable).length;
  return [
    answered ? `${answered} answered` : "",
    left || !answered ? `${left} left for later` : "",
  ].filter(Boolean).join(", ");
}

export type NeedsKey = "previous" | "next" | "open" | "done" | 0 | 1 | 2;
type KeyPress = {
  key: string;
  repeat: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
};

export function needsKey(event: KeyPress, typing: boolean): NeedsKey | null {
  if (typing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  switch (event.key.toLowerCase()) {
    case "j": case "arrowright": return "next";
    case "k": case "arrowleft": return "previous";
    case "o": return "open";
    case "escape": return "done";
    case "1": return 0;
    case "2": return 1;
    case "3": return 2;
    default: return null;
  }
}

/** Keep decisions, acknowledgements and deferred work distinct in the review receipt. */
export function reviewSummary<T>(queue: NeedsQueue<T>): string {
  const answered = queue.entries.filter((entry) => entry.result?.kind === "answered").length;
  const read = queue.entries.filter((entry) => entry.result?.kind === "read").length;
  const pending = queue.entries.filter(({ result, unavailable }) => !result && !unavailable).length;
  return [answered + " answered", read + " read", pending + " still pending"].join(" · ");
}
