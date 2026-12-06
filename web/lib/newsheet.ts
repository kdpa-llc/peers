/**
 * Pure helpers for the phone New sheet (LAYOUT.md C14.4):
 * draft-preserving failure handling, persistent unsent list, and labels.
 */

export type FailedNewSheetSend = {
  text: string;
  botId: string;
};

export type SendFailureDecision =
  | {
      kind: "reopen";
      text: string;
      botId: string;
      offerPutBack: boolean;
      pendingFailed: FailedNewSheetSend[];
    }
  | {
      kind: "offer-put-back";
      pendingFailed: FailedNewSheetSend[];
    };

/** Status text shown in div.new-unsent while unsent failed messages wait (C14.4). */
export function newSheetUnsentLabel(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "1 message was not sent" : `${count} messages were not sent`;
}

/** Accessible name for the tab bar's centre New button (C14.1, C14.4). */
export function newTabButtonLabel(unsentCount: number): string {
  return unsentCount > 0 ? `New, ${unsentCount} not sent` : "New";
}

/** True when the sheet holds text; spaces and line breaks alone count as holding no text (C14.4). */
export function hasNewSheetText(text: string): boolean {
  return text.trim().length > 0;
}

/**
 * Decide how the phone New sheet reacts when a send fails (LAYOUT.md C14.4):
 * - When the sheet holds any text (open or closed), keep that text and its agent untouched
 *   and append the failed send onto the persistent unsent list.
 * - A sheet holding only spaces and line breaks counts as holding no text.
 * - Only when the sheet holds no text (open or closed) does it open again with the failed text
 *   and its agent, while preserving any earlier unsent messages on the list and offering
 *   "Put it back" whenever the list is non-empty after the failure is handled.
 */
export function resolveNewSheetSendFailure(
  heldText: string,
  failed: FailedNewSheetSend,
  pendingFailed: readonly FailedNewSheetSend[],
): SendFailureDecision {
  if (hasNewSheetText(heldText)) {
    return {
      kind: "offer-put-back",
      pendingFailed: [...pendingFailed, failed],
    };
  }
  return {
    kind: "reopen",
    text: failed.text,
    botId: failed.botId,
    offerPutBack: pendingFailed.length > 0,
    pendingFailed: [...pendingFailed],
  };
}

/**
 * Apply queued failed sends when the owner taps "Put it back" (LAYOUT.md C14.4):
 * - Never replaces existing text: appends each failed text under what is there after an empty line.
 * - With no text there (including only spaces and line breaks), puts back the failed text and chooses
 *   the first failed send's agent again; otherwise keeps the chosen agent.
 * - Preserves all leading and trailing spaces and line breaks of every restored text verbatim.
 */
export function applyNewSheetPutBack(
  currentText: string,
  currentBotId: string | null,
  items: readonly FailedNewSheetSend[],
): { text: string; botId: string | null; botChanged: boolean } {
  let text = currentText;
  let botId = currentBotId;
  let botChanged = false;
  for (const item of items) {
    if (!hasNewSheetText(text)) {
      text = item.text;
      botId = item.botId;
      botChanged = true;
    } else {
      text = `${text}\n\n${item.text}`;
    }
  }
  return { text, botId, botChanged };
}
