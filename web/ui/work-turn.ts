/**
 * Single unified in-place live-work turn controller for the chat thread.
 *
 * Renders the active agent turn with the exact same visual anatomy as a completed
 * reply (avatar, streamed reply text, then one compact `.run-line.work-line` slot below).
 * Updates every field in place without rebuilding the DOM, keeps steps/thinking behind a
 * single zero-nested-scroll disclosure card, and carries disclosure state into `runs.ts`
 * on completion so there is zero layout jump.
 */
import { parseMarkdown } from "../../src/vault/markdown.ts";
import { trimThinkingTail, type WorkPhase } from "../lib/chat.ts";
import { h } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { createBlockRenderer, type BlockRenderer, type RenderHooks } from "../lib/md-dom.ts";
import { roomsEnabled } from "../lib/rooms.ts";
import { stepIconName } from "../lib/runs.ts";
import type { BotStatus, LiveStep } from "../types.ts";
import { crew } from "./crew.ts";

export type WorkDisclosureState = {
  open: boolean;
  allSteps: boolean;
  allThinking: boolean;
};

const MAX_COLLAPSED_STEPS = 6;
const LARGE_STREAM_CHARS = 20_000;
const LARGE_STREAM_THROTTLE_MS = 100;
const SELECTION_HOLD_MAX_MS = 15_000;
const ANNOUNCE_MIN_INTERVAL_MS = 2500;

/** Persists disclosure state across thread switches until the run settles. */
const workDisclosure = new Map<string, WorkDisclosureState>();

function getDisclosure(threadId: string): WorkDisclosureState {
  let state = workDisclosure.get(threadId);
  if (!state) {
    state = { open: false, allSteps: false, allThinking: false };
    workDisclosure.set(threadId, state);
  }
  return state;
}

/** Read and clear whether the user had live work expanded for `threadId` when settling. */
export function consumeWorkDisclosureOpen(threadId: string): boolean {
  const open = workDisclosure.get(threadId)?.open ?? false;
  workDisclosure.delete(threadId);
  return open;
}

export function clearWorkDisclosure(threadId: string): void {
  workDisclosure.delete(threadId);
}

export function formatLiveElapsed(startedAt: string): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const secs = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (secs < 1) return "";
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

export type WorkTurnModel = {
  threadId: string;
  bot: BotStatus;
  phase: Exclude<WorkPhase, "none">;
  label: string;
  startedAt?: string;
  steps: readonly LiveStep[];
  thinking: string;
  text: string;
  showAvatar: boolean;
  renderHooks: RenderHooks;
  /** Optional scoped Stop handler for this specific live conversation (Rooms Team). */
  stopping?: boolean;
  onStop?: () => void;
};

export interface WorkTurnController {
  readonly root: HTMLElement;
  readonly threadId: string;
  readonly mountedAt: string;
  update(model: WorkTurnModel): void;
  tick(): void;
  hasActiveSelection(): boolean;
  onSelectionClear(fn: () => void): void;
  destroy(): void;
}

type StepRowRecord = {
  li: HTMLLIElement;
  iconSlot: HTMLElement;
  summaryEl: HTMLElement;
  status: LiveStep["status"];
  kind: string;
  summary: string;
};

export function createWorkTurn(
  initial: WorkTurnModel,
  opts: { onAnnounce?: (text: string) => void; onToggle?: (open: boolean) => void } = {},
): WorkTurnController {
  const mountedAt = initial.startedAt || new Date().toISOString();
  const detailId = `work-detail-${initial.threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  let current = initial;
  let lastPhase: WorkTurnModel["phase"] = initial.phase;
  let lastLabel = "";
  let lastStartedAt = initial.startedAt || mountedAt;
  let lastShowAvatar = initial.showAvatar;
  let lastAvatarSig = `${initial.bot.id}|${initial.bot.color}|${initial.bot.kind}|${initial.bot.path}`;
  let lastHasDetail = false;
  let lastRenderedText = "";
  let pendingText: string | null = null;
  let rafId: number | undefined;
  let throttleTimer: number | undefined;
  let lastParseAt = 0;
  let lastAnnouncedLabel = "";
  let lastAnnounceAt = 0;
  let selectionHoldTimer: number | undefined;
  let selectionClearCallback: (() => void) | null = null;
  let destroyed = false;

  const avatarSlot = initial.showAvatar ? crew(initial.bot, 28) : h("span", { class: "crew-gap" });
  const replyEl = h("div", { class: "md work-reply", "aria-busy": "true" });
  let replyAttached = false;
  let blockRenderer: BlockRenderer | null = null;
  let currentHooks = initial.renderHooks;

  const dotEl = h("span", { class: "work-dot", "aria-hidden": "true" });
  const labelEl = h("span", { class: "work-label shimmer-text working" });
  const metaEl = h("span", { class: "work-meta", dataset: { liveStartedAt: lastStartedAt } });
  const caretEl = h("span", { class: "run-line-caret", "aria-hidden": "true" }, icon("chevronDown", 12));

  const rooms = roomsEnabled("team");
  const statusEl = h("span", { class: "rooms-work-phase" }, "Working");
  const lineBtn = h("button", {
    type: "button",
    class: "run-line work-line",
    dataset: { tap: "extended" },
    "aria-expanded": "false",
    "aria-controls": detailId,
    "aria-disabled": "true",
  }, ...(rooms
    ? [h("span", { class: "rooms-work-status" }, dotEl, statusEl, metaEl, caretEl), labelEl]
    : [dotEl, labelEl, metaEl, caretEl])) as HTMLButtonElement;

  const stopDotEl = h("span", { class: "rooms-stop-dot", "aria-hidden": "true" });
  const stopTextEl = h("span", null, "Stop");
  const stopBtn = h("button", {
    type: "button",
    class: "rooms-turn-stop hidden",
    dataset: { tap: "extended", roomsStopThread: initial.threadId },
    "aria-label": `Stop ${initial.bot.name}`,
    onclick: (e: MouseEvent) => {
      e.stopPropagation();
      if (!current.stopping) current.onStop?.();
    },
  }, stopDotEl, stopTextEl) as HTMLButtonElement;
  const stopHintEl = h("div", { class: "rooms-turn-hint hidden" }, "Stop won’t undo saved edits.");
  const workHead = h("div", { class: "rooms-work-head" }, lineBtn, stopBtn);

  const workBlock = h("div", { class: "run-block work-block" }, rooms ? workHead : lineBtn, rooms ? stopHintEl : null);
  const botText = h("div", { class: "bot-text" }, workBlock);

  const root = h("div", {
    class: ["msg", "work-turn", initial.phase],
    dataset: { threadId: initial.threadId },
  }, avatarSlot, botText);

  let currentAvatarNode: Node = avatarSlot;

  // Lazy detail card elements (created only when expanded, removed when collapsed).
  let detailEl: HTMLElement | null = null;
  let stepsOl: HTMLOListElement | null = null;
  let moreRow: HTMLLIElement | null = null;
  let moreBtn: HTMLButtonElement | null = null;
  const stepRows = new Map<string, StepRowRecord>();
  let thinkingWrap: HTMLElement | null = null;
  let thinkingMoreBtn: HTMLButtonElement | null = null;
  let thinkingTextEl: HTMLParagraphElement | null = null;
  let lastThinkingRendered = "";

  const hasSelectionInside = (): boolean => {
    if (typeof document === "undefined") return false;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    return Boolean((anchor && root.contains(anchor)) || (focus && root.contains(focus)));
  };

  const renderStepIcon = (status: LiveStep["status"], kind: string): Node => {
    if (status === "running") return h("span", { class: "work-dot" });
    if (status === "failed") return icon("alert", 14);
    return icon(stepIconName(kind || "other"), 14);
  };

  const syncDetail = (): void => {
    const disc = getDisclosure(current.threadId);
    const hasSteps = current.steps.length > 0;
    const hasThinking = Boolean(current.thinking);
    const hasDetail = hasSteps || hasThinking;

    if (hasDetail !== lastHasDetail) {
      lastHasDetail = hasDetail;
      lineBtn.setAttribute("aria-disabled", hasDetail ? "false" : "true");
    }

    const shouldShowDetail = hasDetail && disc.open;
    lineBtn.setAttribute("aria-expanded", shouldShowDetail ? "true" : "false");

    if (!shouldShowDetail) {
      if (detailEl) {
        detailEl.remove();
        detailEl = null;
        stepsOl = null;
        moreRow = null;
        moreBtn = null;
        stepRows.clear();
        thinkingWrap = null;
        thinkingMoreBtn = null;
        thinkingTextEl = null;
        lastThinkingRendered = "";
      }
      return;
    }

    if (!detailEl) {
      detailEl = h("div", { class: "run-detail-card work-detail", id: detailId });
      workBlock.append(detailEl);
    }

    // 1. Steps section (keyed in place, no nested scroll).
    if (hasSteps) {
      if (!stepsOl) {
        stepsOl = h("ol", { class: "run-steps work-steps" }) as HTMLOListElement;
        detailEl.prepend(stepsOl);
      }
      const total = current.steps.length;
      const hiddenCount = !disc.allSteps && total > MAX_COLLAPSED_STEPS ? total - MAX_COLLAPSED_STEPS : 0;
      const visibleSteps = hiddenCount > 0 ? current.steps.slice(hiddenCount) : current.steps;

      if (hiddenCount > 0) {
        if (!moreRow) {
          moreBtn = h("button", {
            type: "button",
            class: "work-more",
            onclick: () => {
              const d = getDisclosure(current.threadId);
              d.allSteps = true;
              syncDetail();
            },
          }) as HTMLButtonElement;
          moreRow = h("li", { class: "work-more-row" }, moreBtn) as HTMLLIElement;
        }
        const label = hiddenCount === 1 ? "Show 1 earlier step" : `Show ${hiddenCount} earlier steps`;
        if (moreBtn!.textContent !== label) moreBtn!.textContent = label;
        if (stepsOl.firstElementChild !== moreRow) stepsOl.prepend(moreRow);
      } else if (moreRow) {
        moreRow.remove();
        moreRow = null;
        moreBtn = null;
      }

      const desiredIds = new Set<string>();
      let cursor: ChildNode | null = moreRow ? moreRow.nextSibling : stepsOl.firstChild;
      for (const step of visibleSteps) {
        desiredIds.add(step.id);
        const kind = step.kind ?? "other";
        let rec = stepRows.get(step.id);
        if (!rec) {
          const iconSlot = h("span", { class: "run-step-icon", "aria-hidden": "true" }, renderStepIcon(step.status, kind));
          const summaryEl = h("span", { class: "run-step-summary" }, step.summary);
          const li = h("li", {
            class: ["run-step", "work-step", step.status],
            dataset: { stepId: step.id },
          }, iconSlot, summaryEl) as HTMLLIElement;
          rec = { li, iconSlot, summaryEl, status: step.status, kind, summary: step.summary };
          stepRows.set(step.id, rec);
        } else {
          if (rec.status !== step.status || rec.kind !== kind) {
            rec.li.className = `run-step work-step ${step.status}`;
            rec.iconSlot.replaceChildren(renderStepIcon(step.status, kind));
            rec.status = step.status;
            rec.kind = kind;
          }
          if (rec.summary !== step.summary) {
            rec.summaryEl.textContent = step.summary;
            rec.summary = step.summary;
          }
        }
        if (rec.li !== cursor) {
          stepsOl.insertBefore(rec.li, cursor);
        } else {
          cursor = cursor.nextSibling;
        }
      }

      for (const [id, rec] of stepRows) {
        if (!desiredIds.has(id)) {
          rec.li.remove();
          stepRows.delete(id);
        }
      }
    } else if (stepsOl) {
      stepsOl.remove();
      stepsOl = null;
      moreRow = null;
      moreBtn = null;
      stepRows.clear();
    }

    // 2. Thinking section (inline tail preview with Show all / Show less, no nested scroll).
    if (hasThinking) {
      if (!thinkingWrap) {
        thinkingMoreBtn = h("button", {
          type: "button",
          class: "work-more hidden",
          onclick: () => {
            const d = getDisclosure(current.threadId);
            d.allThinking = !d.allThinking;
            syncDetail();
          },
        }) as HTMLButtonElement;
        const head = h("div", { class: "work-thinking-head" },
          icon("sparkle", 12),
          h("span", null, "Thinking"),
          thinkingMoreBtn);
        thinkingTextEl = h("p", { class: "work-thinking-text" }) as HTMLParagraphElement;
        thinkingWrap = h("div", { class: "work-thinking" }, head, thinkingTextEl);
        detailEl.append(thinkingWrap);
      }
      const tail = trimThinkingTail(current.thinking);
      const display = disc.allThinking || !tail.truncated ? current.thinking : tail.preview;
      if (display !== lastThinkingRendered) {
        thinkingTextEl!.textContent = display;
        lastThinkingRendered = display;
      }
      thinkingMoreBtn!.classList.toggle("hidden", !tail.truncated);
      if (tail.truncated) {
        const nextBtnText = disc.allThinking ? "Show less" : "Show all";
        if (thinkingMoreBtn!.textContent !== nextBtnText) thinkingMoreBtn!.textContent = nextBtnText;
      }
    } else if (thinkingWrap) {
      thinkingWrap.remove();
      thinkingWrap = null;
      thinkingMoreBtn = null;
      thinkingTextEl = null;
      lastThinkingRendered = "";
    }
  };

  const applyReplyNow = (text: string): void => {
    if (destroyed) return;
    if (text === lastRenderedText) return;
    if (!text) {
      if (replyAttached) {
        replyEl.remove();
        replyAttached = false;
      }
      blockRenderer?.reset();
      lastRenderedText = "";
      return;
    }
    if (!replyAttached) {
      botText.insertBefore(replyEl, workBlock);
      replyAttached = true;
    }
    if (!blockRenderer) {
      blockRenderer = createBlockRenderer({ ...currentHooks, streaming: true }, replyEl);
    }
    blockRenderer.render(parseMarkdown(text).blocks);
    lastRenderedText = text;
    lastParseAt = performance.now();
  };

  const flushReply = (): void => {
    rafId = undefined;
    if (destroyed || pendingText === null) return;
    if (hasSelectionInside()) {
      if (selectionHoldTimer === undefined) {
        selectionHoldTimer = window.setTimeout(() => {
          selectionHoldTimer = undefined;
          if (!destroyed && pendingText !== null) {
            const txt = pendingText;
            pendingText = null;
            applyReplyNow(txt);
          }
          flushSelectionCallbacks();
        }, SELECTION_HOLD_MAX_MS);
      }
      return;
    }
    const text = pendingText;
    pendingText = null;
    applyReplyNow(text);
  };

  const scheduleReply = (text: string): void => {
    if (text === lastRenderedText && pendingText === null) return;
    pendingText = text;
    if (rafId !== undefined || throttleTimer !== undefined) return;
    const elapsed = performance.now() - lastParseAt;
    if (text.length > LARGE_STREAM_CHARS && elapsed < LARGE_STREAM_THROTTLE_MS) {
      throttleTimer = window.setTimeout(() => {
        throttleTimer = undefined;
        if (!destroyed && pendingText !== null) {
          rafId = requestAnimationFrame(flushReply);
        }
      }, Math.max(0, LARGE_STREAM_THROTTLE_MS - elapsed));
      return;
    }
    rafId = requestAnimationFrame(flushReply);
  };

  const flushSelectionCallbacks = (): void => {
    const fn = selectionClearCallback;
    if (!fn) return;
    selectionClearCallback = null;
    fn();
  };

  const onSelectionChange = (): void => {
    if (destroyed) return;
    if (hasSelectionInside()) return;
    if (selectionHoldTimer !== undefined) {
      clearTimeout(selectionHoldTimer);
      selectionHoldTimer = undefined;
    }
    if (pendingText !== null) {
      const txt = pendingText;
      pendingText = null;
      applyReplyNow(txt);
    }
    flushSelectionCallbacks();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("selectionchange", onSelectionChange);
  }

  lineBtn.addEventListener("click", () => {
    if (!lastHasDetail) return;
    const disc = getDisclosure(current.threadId);
    disc.open = !disc.open;
    syncDetail();
    opts.onToggle?.(disc.open);
  });

  const tick = (): void => {
    if (destroyed) return;
    if (current.phase === "sending") {
      if (metaEl.textContent !== "") metaEl.textContent = "";
      return;
    }
    const elapsed = formatLiveElapsed(lastStartedAt);
    if (metaEl.textContent !== elapsed) metaEl.textContent = elapsed;
  };

  const update = (model: WorkTurnModel): void => {
    if (destroyed) return;
    current = model;
    currentHooks = model.renderHooks;

    // Phase class
    if (model.phase !== lastPhase) {
      root.classList.remove(lastPhase);
      root.classList.add(model.phase);
      lastPhase = model.phase;
    }

    // Avatar / crew-gap
    const avatarSig = `${model.bot.id}|${model.bot.color}|${model.bot.kind}|${model.bot.path}`;
    if (model.showAvatar !== lastShowAvatar || (model.showAvatar && avatarSig !== lastAvatarSig)) {
      const nextAvatar = model.showAvatar ? crew(model.bot, 28) : h("span", { class: "crew-gap" });
      root.replaceChild(nextAvatar, currentAvatarNode);
      currentAvatarNode = nextAvatar;
      lastShowAvatar = model.showAvatar;
      lastAvatarSig = avatarSig;
    }

    // Started-at timestamp (prefer explicit live.startedAt, never overwrite with thread.updated_at)
    const nextStartedAt = model.startedAt || mountedAt;
    if (nextStartedAt !== lastStartedAt) {
      lastStartedAt = nextStartedAt;
      metaEl.dataset.liveStartedAt = nextStartedAt;
    }

    // Label + throttled screen-reader announcement
    if (model.label !== lastLabel) {
      labelEl.textContent = model.label;
      lastLabel = model.label;
      const now = performance.now();
      if (model.label && model.label !== lastAnnouncedLabel && now - lastAnnounceAt >= ANNOUNCE_MIN_INTERVAL_MS) {
        lastAnnouncedLabel = model.label;
        lastAnnounceAt = now;
        opts.onAnnounce?.(model.label);
      }
    }

    if (rooms) {
      const state = model.stopping ? "Stopping…" : model.phase === "sending" ? "Sending…"
        : model.phase === "settling" ? "Finishing…" : "Working";
      if (statusEl.textContent !== state) statusEl.textContent = state;
      labelEl.classList.toggle("hidden", !model.label || model.label === state);
    }

    // Elapsed clock
    tick();

    // Scoped inline Stop button (Rooms Team): visible during live work on this thread.
    const showStop = Boolean(roomsEnabled("team") && model.onStop && model.phase === "working");
    stopBtn.classList.toggle("hidden", !showStop);
    stopHintEl.classList.toggle("hidden", !showStop);
    if (showStop) {
      const stopping = Boolean(model.stopping);
      stopBtn.disabled = stopping;
      stopBtn.classList.toggle("is-stopping", stopping);
      stopBtn.setAttribute("aria-busy", stopping ? "true" : "false");
      stopBtn.setAttribute("aria-label", stopping ? `Stopping ${model.bot.name}` : `Stop ${model.bot.name}`);
      const nextStopText = stopping ? "Stopping…" : "Stop";
      if (stopTextEl.textContent !== nextStopText) stopTextEl.textContent = nextStopText;
      root.classList.toggle("is-stopping", stopping);
    } else {
      root.classList.remove("is-stopping");
    }

    // Detail card (steps + thinking)
    syncDetail();

    // Streamed reply text (rendered synchronously on first text so initial layout is immediate, rAF-coalesced on subsequent ticks)
    if (model.text !== lastRenderedText) {
      if (!lastRenderedText && model.text && !hasSelectionInside()) {
        applyReplyNow(model.text);
      } else {
        scheduleReply(model.text);
      }
    }
  };

  update(initial);

  return {
    root,
    threadId: initial.threadId,
    mountedAt,
    update,
    tick,
    hasActiveSelection: hasSelectionInside,
    onSelectionClear(fn: () => void): void {
      selectionClearCallback = fn;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      if (throttleTimer !== undefined) clearTimeout(throttleTimer);
      if (selectionHoldTimer !== undefined) clearTimeout(selectionHoldTimer);
      if (typeof document !== "undefined") {
        document.removeEventListener("selectionchange", onSelectionChange);
      }
      selectionClearCallback = null;
      stepRows.clear();
    },
  };
}
