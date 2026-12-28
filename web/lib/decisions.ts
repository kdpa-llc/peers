/** Visible work is counted once per event, never once per agent (ADR 0042). */
export type DecisionSource =
  | { state: "unavailable" }
  | { state: "changed" | "unlocated"; path: string }
  | { state: "verified"; path: string; line: number; quote: string; version: string };
export type DecisionReceipt = {
  thread_id: string; message_id: string; at: string; state: "sent" | "unknown"; choice?: string;
  change?: { path: string; from_hash: string; hash: string };
};
export type DecisionStatus = DecisionReceipt | { state: "open"; sources: DecisionSource[] }
  | { state: "unavailable" | "already-answered" | "unknown" };
export type Delivery = "sent" | "already-answered" | "unknown" | "unavailable";
export type DecisionItem = {
  key: string; kind?: "question"; needsKind?: "reply" | "waiting" | "failure"; urgent?: boolean;
  answers?: { messageId?: string }; conversation?: { threadId: string; at?: string }; open?: () => void;
};

function canReviewWait(owner: boolean, available: boolean, item: DecisionItem): boolean {
  return owner && available && !!item.conversation?.threadId && item.needsKind === "waiting";
}

export function classifyWork<T extends DecisionItem>(
  items: readonly T[],
  owner: boolean,
  handoff: boolean,
  outsideRemaining = 0,
  pendingReviews = 0,
) {
  const seen = new Set<string>();
  const urgent: T[] = [], asks: T[] = [], other: T[] = [], waiting: T[] = [], updates: T[] = [];
  for (const item of items) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    if (item.needsKind === "reply") updates.push(item);
    else if (item.needsKind === "waiting") (canReviewWait(owner, handoff, item) ? other : waiting).push(item);
    else if (item.kind === "question") (item.answers?.messageId ? asks : updates).push(item);
    else if (item.urgent) urgent.push(item);
    else if (item.open) other.push(item);
    else updates.push(item);
  }
  const action = [...urgent, ...asks, ...other];
  const workCount = action.length + outsideRemaining;
  const reviewCount = Math.max(0, pendingReviews);
  const count = workCount + reviewCount;
  const attention = outsideRemaining > 0
    || reviewCount > 0
    || action.some((item) => item.kind !== "question" && item.needsKind !== "waiting");
  const headline = count === 0 ? "No decisions waiting"
    : workCount === 0 ? (reviewCount === 1 ? "1 assistant review" : `${reviewCount} assistant reviews`)
    : attention ? (count === 1 ? "1 needs attention" : `${count} need attention`)
    : count === 1 ? "1 decision" : `${count} decisions`;
  return { action, waiting, updates, workCount, count, headline };
}

export function decisionKey(thread: string, message: string): string {
  return JSON.stringify([thread, message]);
}

export function deliveryLabel(state: Delivery | "sending" | "rejected"): string {
  switch (state) {
    case "sent": return "Answer sent";
    case "already-answered": return "Already answered";
    case "unknown": return "Delivery unknown. Check the conversation.";
    case "sending": return "Sending answer…";
    case "unavailable": return "Question no longer available. Check the conversation.";
    case "rejected": return "Answer not sent. Review the question before trying again.";
  }
}
