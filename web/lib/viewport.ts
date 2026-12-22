/**
 * Shared keyboard and visible-room geometry for the dock and sheets
 * (LAYOUT.md C14.4, C15.2, C15.3).
 */
export type KeyboardViewport = {
  room: number;
  kb: number;
  kbOpen: boolean;
};

export type VisualViewportLike = {
  height: number;
  offsetTop: number;
  scale?: number;
};

export const KEYBOARD_OPEN_THRESHOLD = 40;

export function measureKeyboardViewport(
  innerH: number,
  vv?: VisualViewportLike | null,
): KeyboardViewport {
  const safeInnerH = Math.max(0, innerH || 0);
  if (!vv || vv.height <= 0) {
    return { room: safeInnerH, kb: 0, kbOpen: false };
  }
  const scale = vv.scale || 1;
  // Normalize zoom to detect occlusion. Place the sheet against the actual visible edge,
  // including the pan offset, in the coordinate system used by its CSS boxes.
  const kbOpen = Math.round(safeInnerH - vv.height * scale) > KEYBOARD_OPEN_THRESHOLD;
  if (!kbOpen && scale !== 1) return { room: safeInnerH, kb: 0, kbOpen: false };
  const room = vv.height;
  const kb = Math.max(0, Math.round(safeInnerH - (room + vv.offsetTop)));
  return { room, kb, kbOpen };
}

// When iOS pans to a field, innerHeight can already exclude offsetTop.
// Fixed elements and device posture both use the full layout viewport.
export function layoutViewportHeight(): number {
  const g = globalThis as {
    innerHeight?: number;
    document?: { documentElement?: { clientHeight?: number } };
  };
  return g.document?.documentElement?.clientHeight || g.innerHeight || 0;
}

export function readKeyboardViewport(): KeyboardViewport {
  return measureKeyboardViewport(layoutViewportHeight(), globalThis.visualViewport);
}

/**
 * Target height in px for the chat sheet while the soft keyboard is open.
 * Never exceeds the visible room above the keyboard; uses 72% when plenty of room
 * exists and expands up to the full room when vertical space is tight.
 */
export function chatSheetHeight(room: number, kbOpen: boolean, isSideSheet: boolean): number {
  const safeRoom = Math.max(0, Math.floor(room));
  if (!kbOpen || isSideSheet) return safeRoom;
  return Math.min(safeRoom, Math.max(Math.round(safeRoom * 0.72), Math.min(safeRoom, 320)));
}
