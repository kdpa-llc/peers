import type { BotStatus, TodayAsk } from "../types.ts";
import type { sidebarFormFor } from "./agents.ts";

export type SidebarRequest = TodayAsk & { message_id: string };
export type RequestCardArea = { minX: number; minY: number; maxX: number; maxY: number };

/** Place the whole card in the visible area. An absent anchor or insufficient room closes it. */
export function requestCardPosition(
  anchor: { left: number; top: number } | null,
  area: RequestCardArea,
  size: { width: number; height: number },
): { left: number; top: number } | null {
  if (!anchor || size.width > area.maxX - area.minX || size.height > area.maxY - area.minY) return null;
  return {
    left: Math.max(area.minX, Math.min(anchor.left, area.maxX - size.width)),
    top: Math.max(area.minY, Math.min(anchor.top, area.maxY - size.height)),
  };
}

/** The same ordered questions Home receives, filtered to answers the sidebar can address by ID. */
export function sidebarRequestFor(
  form: ReturnType<typeof sidebarFormFor>,
  bot: Pick<BotStatus, "id" | "archived">,
  today: { needs_you?: { asks?: readonly TodayAsk[] } } | null,
): SidebarRequest | undefined {
  if (form === "compact" || bot.archived) return;
  return today?.needs_you?.asks?.find((ask): ask is SidebarRequest =>
    ask.bot_id === bot.id && typeof ask.message_id === "string" && ask.message_id.length > 0
    && Array.isArray(ask.answers) && ask.answers.length > 0,
  );
}
