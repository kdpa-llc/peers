/** Middle pane: the page a bot wrote, its changes, and the views that share the pane. */
import { isCommenting } from "../lib/comments.ts";
import { parseMarkdown, plainText } from "../../src/vault/markdown.ts";
import { isOrgPath, parseOrg } from "../../src/vault/org.ts";
import { h, replace } from "../lib/dom.ts";
import {
  HEADER_GIVE_LEFT_STEPS,
  HEADER_GIVE_RIGHT_STEPS,
  findTreeNode,
  headerLeftStepOf,
  headerRightStepOf,
  levelFor,
  ownerOfPath,
  pageSubline,
  selectGiveStepFrom,
  selectHeaderGiveStep,
  shouldSplitLevelSwitch,
  stripPageExt,
  type HeaderGiveLeftStep,
  type HeaderGiveStep,
  type PageHeaderSpec,
} from "../lib/agents.ts";
import { icon } from "../lib/icons.ts";
import { renderBlocks } from "../lib/md-dom.ts";
import { finishAfterMotion } from "../lib/motion.ts";
import { ApiError, api, q } from "../lib/api.ts";
import { ago } from "../lib/time.ts";
import {
  botById, currentPageHeader, fail, go, goBack, isOrdinaryMode, isPhoneTabMode, loadSources, loadTasks, loadToday, loadTree, markSeen, pendingWikiTree, rawUrl, resolveRelative, resolveWiki, selectBot, sendMessage, showChat, store, toast, type State,
} from "../state.ts";
import type { PageData } from "../types.ts";
import { canMarkCurrentPage, confirmDialog, draftNoteCount, skeletonLines, withButtonLoading } from "./common.ts";
import { crew, syncCrew } from "./crew.ts";
import { renderDeletedPage } from "./deleted.ts";
import { commentButton } from "./comments.ts";
import { openCommentCount } from "./comment-places.ts";
import { onCommentDraftsChanged } from "./comment-drafts.ts";
import { attachInk, detachInk, markingBusy, mountDock, toolPill } from "./notes.ts";
import { mountNoteMargin, type NoteMarginHandle } from "./margin.ts";
import { renderSettings } from "./settings.ts";
import { mountNeeds } from "./needs.ts";
import { disposeBotSettings, renderBotSettings } from "./botsettings.ts";
import { renderTasks } from "./tasks.ts";
import { renderToday } from "./today.ts";
import { consumeHomeReentering, deferHomeRedraw, measureHomeChoiceButtons, updateHomeChoiceRest } from "./home.ts";
import { appHeaderSlot, renderApp } from "./apppage.ts";
import { levelCounts, levelSwitch, sourcesView } from "./levels.ts";
import { openCurrentPageMenu, openPageHistory, openChangeSince, restorePageVersion, revealInFiles, uploadFilesToFolder } from "./menus.ts";
import { dropDraft, inferredWriter, keepDraft, keptDraft, versionAuthor } from "../lib/reading.ts";
import { countLines } from "../lib/outline.ts";
import { keptDraftBand, openEditConflict } from "./reading.ts";
import { mountOutline, type OutlineHandle } from "./outline.ts";
import { mountCompanionDock } from "./dock.ts";

let lastRendered = "";
/** The route whose content has faded in, so live updates of it do not fade again. */
let entered = "";
/** The app page on screen, as path@hash. */
let appShown = "";
const lineFlashes = new WeakMap<HTMLElement, () => void>();
// A jump belongs to one navigation. It is consumed when the destination
// renders, even if the cited line is metadata with no visible block.
let pendingJump: { path: string; run: (body: Element, page: PageData) => void } | undefined;

export function cancelPageJump(): void {
  pendingJump = undefined;
}

function settlePageJump(): void {
  const jump = pendingJump;
  if (!jump) return;
  const { route, page, pageError, deletedPage, editingPage, showSource } = store.get();
  if (route.view !== "page" || route.path !== jump.path || pageError || deletedPage || editingPage || showSource) {
    cancelPageJump();
    return;
  }
  if (page?.path !== jump.path) return;
  const body = document.querySelector(".page-scroll .page-body");
  cancelPageJump();
  if (body) jump.run(body, page);
}

function queuePageJump(path: string, run: (body: Element, page: PageData) => void): void {
  const jump = { path, run };
  pendingJump = jump;
  // Also cover a link to the page already on screen. A new hash can
  // precede applyRoute, so wait for the route before inspecting the DOM.
  requestAnimationFrame(() => {
    const { route } = store.get();
    if (pendingJump === jump && route.view === "page" && route.path === path) settlePageJump();
  });
}
let fitPageHeader: (() => void) | undefined;

function dashboardFor(s: State, isSpace: boolean): string | undefined {
  if (isSpace || s.route.view !== "page" || s.page?.kind !== "app"
    || s.page.path !== s.route.path) return undefined;
  const path = s.page.path;
  return s.apps.find(root => s.fronts[root] === path && !s.spaceApps.includes(root));
}

/** Re-measure the ordinary-mode page header synchronously after a shell layout change. */
export function syncPageHeader(): void {
  fitPageHeader?.();
}

/** The narrowest rendered block containing a source line. */
export function pageBlockAtLine(body: Element, line: number): HTMLElement | undefined {
  let best: { el: HTMLElement; span: number; depth: number } | undefined;
  for (const el of body.querySelectorAll<HTMLElement>("[data-line]")) {
    const [start, end] = (el.dataset.line ?? "").split("-").map(Number);
    if (start === undefined || end === undefined || !(start <= line && line <= end)) continue;
    let depth = 0;
    for (let parent = el.parentElement; parent && parent !== body; parent = parent.parentElement) depth++;
    const span = end - start;
    if (!best || span < best.span || (span === best.span && depth > best.depth)) best = { el, span, depth };
  }
  return best?.el;
}

export function flashPageTarget(target: HTMLElement, after?: () => void): void {
  lineFlashes.get(target)?.();
  target.classList.remove("flash");
  void target.offsetWidth;
  target.classList.add("flash");
  const motion = target.getAnimations().filter((animation) =>
    animation instanceof CSSAnimation && animation.animationName === "line-flash");
  lineFlashes.set(target, finishAfterMotion(motion, () => {
    target.classList.remove("flash");
    lineFlashes.delete(target);
    after?.();
  }));
}

/** Wait for `path` to load, scroll the narrowest block containing `line` into view, and flash it. */
export function scrollToLine(path: string, line: number, expectedHash?: string): void {
  queuePageJump(path, (body, page) => {
    if (expectedHash && page.hash !== expectedHash) {
      toast("This page changed. Showing the current file without highlighting a passage.");
      return;
    }
    const target = pageBlockAtLine(body, line);
    if (target) {
      target.scrollIntoView({ block: "center" });
      flashPageTarget(target);
    }
  });
}

function headingSlug(heading: string): string {
  return heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-").replace(/-+/g, "-");
}

function scrollToHeading(path: string, heading: string): void {
  const id = `h-${headingSlug(heading)}`;
  queuePageJump(path, (body) => {
    const target = document.getElementById(id);
    if (target && body.contains(target)) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      flashPageTarget(target);
    }
  });
}

export function mountPage(pane: HTMLElement): void {
  const head = h("header", { class: "page-head" });
  const levelRow = h("div", { class: "level-row" });
  const scroll = h("div", { class: "page-scroll" });
  const dropOverlay = h("div", { class: "page-drop-overlay hidden", "aria-hidden": "true" });
  let paneDropDepth = 0;
  const pageDropFolder = (): string | null => {
    const s = store.get();
    if (s.route.view !== "page" || !s.page || s.page.readonly) return null;
    const parts = s.page.path.split("/");
    return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
  };
  const hasExternalFiles = (e: DragEvent): boolean => Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files"));
  pane.addEventListener("dragenter", (e) => {
    const folder = pageDropFolder();
    if (folder === null || !hasExternalFiles(e)) return;
    e.preventDefault();
    paneDropDepth++;
    dropOverlay.textContent = `Drop to upload into ${folder || "Vault"}`;
    dropOverlay.classList.remove("hidden");
  });
  pane.addEventListener("dragover", (e) => {
    const folder = pageDropFolder();
    if (folder === null || !hasExternalFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    dropOverlay.classList.remove("hidden");
  });
  pane.addEventListener("dragleave", () => {
    paneDropDepth = Math.max(0, paneDropDepth - 1);
    if (paneDropDepth === 0) dropOverlay.classList.add("hidden");
  });
  pane.addEventListener("drop", (e) => {
    const folder = pageDropFolder();
    if (folder === null || !hasExternalFiles(e)) return;
    e.preventDefault();
    paneDropDepth = 0;
    dropOverlay.classList.add("hidden");
    const files = e.dataTransfer?.files;
    if (files?.length) void uploadFilesToFolder(folder, files);
  });
  scroll.addEventListener("scroll", () => {
    head.classList.toggle("scrolled", scroll.scrollTop > 4);
    // Stop translating a note once it has a reading position. WebKit can otherwise
    // add the last pixels of its entry animation to scrollTop when a menu opens.
    if (scroll.scrollTop > 0 && store.get().route.view === "page") scroll.firstElementChild?.classList.remove("enter");
  }, { passive: true });
  pane.append(head, scroll, dropOverlay, mountDock(), mountCompanionDock());
  const needs = mountNeeds();

  let headerMeasuring = false;
  let lastHeaderWidth = -1;
  let headerMo: MutationObserver | undefined;
  let safeguardOut: { agentKey: string; canvasW: number; coarse: boolean } | null = null;

  const isCoarsePointer = (): boolean =>
    typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

  const currentHeaderAgentKey = (): string => {
    const s = store.get();
    const lvl = levelFor(s.route, s.page, s.bots);
    if (lvl) return `agent:${lvl.bot.id}`;
    if (s.route.view === "page") {
      const ownerId = (s.page && s.page.path === s.route.path && s.page.owner)
        || (Object.keys(s.owners).length > 0 ? ownerOfPath(s.route.path, s.owners, s.bots) : undefined);
      return ownerId ? `agent:${ownerId}` : `page:${s.route.path}`;
    }
    if (s.route.view === "sources") return `agent:${s.route.bot}`;
    if (s.route.view === "bot") return `agent:${s.route.id}`;
    return s.route.view;
  };

  const setUnifiedGive = (step: HeaderGiveStep): void => {
    const left = headerLeftStepOf(step);
    const right = headerRightStepOf(step);
    if (head.dataset.give !== step) head.dataset.give = step;
    if (head.dataset.giveLeft !== left) head.dataset.giveLeft = left;
    if (head.dataset.giveRight !== right) head.dataset.giveRight = right;
  };

  const placeSwitch = (row: HTMLElement, sw: HTMLElement | null, inOwnRow: boolean): void => {
    if (!sw) {
      if (levelRow.childNodes.length > 0) replace(levelRow);
      if (levelRow.isConnected) levelRow.remove();
      if (head.hasAttribute("data-level-row")) head.removeAttribute("data-level-row");
      return;
    }
    const active = document.activeElement;
    const focusedInSwitch = active instanceof HTMLElement && sw.contains(active) ? active : null;
    if (inOwnRow) {
      if (sw.parentElement !== levelRow || levelRow.childNodes.length !== 1) replace(levelRow, sw);
      if (levelRow.parentElement !== head) head.append(levelRow);
      if (head.dataset.levelRow !== "1") head.dataset.levelRow = "1";
    } else {
      const actions = row.querySelector<HTMLElement>(":scope > .page-actions");
      if (sw.parentElement !== row) {
        if (actions) row.insertBefore(sw, actions);
        else row.append(sw);
      }
      if (levelRow.childNodes.length > 0) replace(levelRow);
      if (levelRow.isConnected) levelRow.remove();
      if (head.dataset.levelRow !== "0") head.dataset.levelRow = "0";
    }
    if (focusedInSwitch && focusedInSwitch.isConnected && document.activeElement !== focusedInSwitch) {
      focusedInSwitch.focus({ preventScroll: true });
    }
  };

  const boxesOverlap = (boxes: DOMRect[]): boolean => {
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) {
          return true;
        }
      }
    }
    return false;
  };

  const rowFits = (row: HTMLElement): boolean => {
    if (row.scrollWidth > row.clientWidth) return false;
    const rr = row.getBoundingClientRect();
    if (rr.width <= 0) return true;
    const csRow = getComputedStyle(row);
    const minLeft = rr.left + (parseFloat(csRow.paddingLeft) || 0) - 0.5;
    const maxRight = rr.right - (parseFloat(csRow.paddingRight) || 0) + 0.5;
    const boxes: DOMRect[] = [];
    for (const child of row.children) {
      const el = child as HTMLElement;
      if (el.classList.contains("sr-only")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0) continue;
      if (r.left < minLeft || r.right > maxRight) return false;
      if (r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5) return false;
      boxes.push(r);
    }
    if (boxesOverlap(boxes)) return false;
    const actions = row.querySelector<HTMLElement>(":scope > .page-actions");
    if (actions && getComputedStyle(actions).display !== "none") {
      if (actions.scrollWidth > actions.clientWidth + 0.5) return false;
      const appChips = actions.querySelector<HTMLElement>(".app-chips");
      if (appChips && getComputedStyle(appChips).display !== "none" && appChips.scrollWidth > appChips.clientWidth + 0.5) {
        return false;
      }
      for (const el of actions.querySelectorAll<HTMLElement>(".app-head, .app-chips, .app-chip, .app-actions, .tool-pill, button")) {
        if (el.classList.contains("sr-only")) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || (cs.visibility === "hidden" && !el.matches("[data-tools-idle] > .tool")) || cs.display === "contents") continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0) continue;
        if (r.left < minLeft || r.right > maxRight) return false;
        if (r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5) return false;
      }
    }
    const pathElCheck = row.querySelector<HTMLElement>(".crumbs-path");
    if (pathElCheck && getComputedStyle(pathElCheck).display !== "none") {
      const pr = pathElCheck.getBoundingClientRect();
      for (const a of pathElCheck.querySelectorAll<HTMLElement>("a")) {
        const ar = a.getBoundingClientRect();
        if (ar.width > 0 && ar.right > pr.right + 0.5) return false;
      }
    }
    const urgentState = row.querySelector<HTMLElement>(".page-who.is-stacked .space-state.stale, .page-who.is-stacked .space-state.problems");
    if (urgentState && getComputedStyle(urgentState).display !== "none") {
      const ur = urgentState.getBoundingClientRect();
      if (ur.width > 0) {
        if (ur.left < minLeft || ur.right > maxRight) return false;
        const lbl = urgentState.querySelector<HTMLElement>(".space-state-label");
        if (lbl && lbl.scrollWidth > lbl.clientWidth + 0.5) return false;
        if (urgentState.scrollWidth > urgentState.clientWidth + 0.5) return false;
      }
    }
    return true;
  };

  const SWITCH_HALF_GAP = 16;

  const switchFitsInRow = (row: HTMLElement, seg: HTMLElement): boolean => {
    const rr = row.getBoundingClientRect();
    if (rr.width <= 0) return true;
    const csRow = getComputedStyle(row);
    const minLeft = rr.left + (parseFloat(csRow.paddingLeft) || 0) - 0.5;
    const maxRight = rr.right - (parseFloat(csRow.paddingRight) || 0) + 0.5;
    const sr = seg.getBoundingClientRect();
    if (sr.width <= 0) return false;
    if (sr.left < minLeft || sr.right > maxRight || sr.top < rr.top - 0.5 || sr.bottom > rr.bottom + 0.5) return false;
    if (seg.scrollWidth > seg.clientWidth + 0.5) return false;
    for (const b of seg.querySelectorAll<HTMLElement>("button")) {
      if (getComputedStyle(b).display === "none") continue;
      if (b.scrollWidth > b.clientWidth + 0.5) return false;
    }
    const rowMid = (rr.left + rr.right) / 2;
    const segMid = (sr.left + sr.right) / 2;
    if (Math.abs(segMid - rowMid) > 0.5) return false;
    return true;
  };

  const leftHalfFits = (row: HTMLElement, seg: HTMLElement, step: HeaderGiveLeftStep, agentFullW: number): boolean => {
    const rr = row.getBoundingClientRect();
    if (rr.width <= 0) return true;
    const csRow = getComputedStyle(row);
    const minLeft = rr.left + (parseFloat(csRow.paddingLeft) || 0) - 0.5;
    const sr = seg.getBoundingClientRect();
    const maxRight = sr.left - SWITCH_HALF_GAP + 0.5;
    if (maxRight <= minLeft) return false;
    const idEl = row.querySelector<HTMLElement>(":scope > .page-head-id");
    if (!idEl || getComputedStyle(idEl).display === "none") return true;
    const ir = idEl.getBoundingClientRect();
    if (ir.left < minLeft || ir.right > maxRight || ir.top < rr.top - 0.5 || ir.bottom > rr.bottom + 0.5) return false;
    if (idEl.scrollWidth > idEl.clientWidth + 0.5) return false;

    const idBoxes: DOMRect[] = [];
    for (const ch of idEl.children) {
      const el = ch as HTMLElement;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0) continue;
      if (r.left < minLeft || r.right > maxRight || r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5) return false;
      idBoxes.push(r);
    }
    if (boxesOverlap(idBoxes)) return false;

    const whoEl = idEl.querySelector<HTMLElement>(".page-who");
    if (whoEl && getComputedStyle(whoEl).display !== "none") {
      if (whoEl.scrollWidth > whoEl.clientWidth + 0.5) return false;
      const crumbsEl = whoEl.querySelector<HTMLElement>(".crumbs");
      if (crumbsEl && crumbsEl.scrollWidth > crumbsEl.clientWidth + 0.5) return false;
    }

    const agentEl = idEl.querySelector<HTMLElement>(".page-agent, .crumbs .current");
    if (agentEl && getComputedStyle(agentEl).display !== "none") {
      const ar = agentEl.getBoundingClientRect();
      if (ar.left < minLeft || ar.right > maxRight || ar.top < rr.top - 0.5 || ar.bottom > rr.bottom + 0.5) return false;
      const canCutAgent = step === "4" || step === "5";
      if (!canCutAgent) {
        if (agentEl.scrollWidth > agentEl.clientWidth + 0.5) return false;
      } else {
        const minAgent = agentFullW > 0 ? Math.min(agentFullW, 64) : 64;
        if (ar.width < minAgent - 0.5) return false;
        // On a short Duo header give a wrapped name the avatar's space
        // before truncating it. The level switch stays centred.
        const label = agentEl.querySelector<HTMLElement>(".page-agent-label");
        if (step === "4" && label && label.clientHeight && label.scrollHeight > label.clientHeight + 1) return false;
      }
    }

    const pathEl = idEl.querySelector<HTMLElement>(".crumbs-path");
    if (pathEl && getComputedStyle(pathEl).display !== "none") {
      const pr = pathEl.getBoundingClientRect();
      if (pr.left < minLeft || pr.right > maxRight || pr.top < rr.top - 0.5 || pr.bottom > rr.bottom + 0.5) return false;
      if (step === "0" && pathEl.scrollWidth > pathEl.clientWidth + 0.5) return false;
      for (const a of pathEl.querySelectorAll<HTMLElement>("a")) {
        const ar = a.getBoundingClientRect();
        if (ar.width > 0 && ar.right > pr.right + 0.5) return false;
      }
    }
    return true;
  };

  const rightHalfFits = (row: HTMLElement, seg: HTMLElement): boolean => {
    const rr = row.getBoundingClientRect();
    if (rr.width <= 0) return true;
    const csRow = getComputedStyle(row);
    const sr = seg.getBoundingClientRect();
    const minLeft = sr.right + SWITCH_HALF_GAP - 0.5;
    const maxRight = rr.right - (parseFloat(csRow.paddingRight) || 0) + 0.5;
    if (maxRight <= minLeft) return false;
    const actions = row.querySelector<HTMLElement>(":scope > .page-actions");
    if (!actions || getComputedStyle(actions).display === "none") return true;
    if (actions.scrollWidth > actions.clientWidth + 0.5) return false;

    const flatBoxes: DOMRect[] = [];
    const collectFlat = (parent: HTMLElement): void => {
      for (const ch of parent.children) {
        const el = ch as HTMLElement;
        if (el.classList.contains("sr-only")) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        if (cs.display === "contents") {
          collectFlat(el);
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        flatBoxes.push(r);
      }
    };
    collectFlat(actions);
    if (boxesOverlap(flatBoxes)) return false;

    for (const el of actions.querySelectorAll<HTMLElement>(".app-head, .app-chips, .app-chip, .app-actions, .tool-pill, .tool-seg, button")) {
      if (el.classList.contains("sr-only")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || (cs.visibility === "hidden" && !el.matches("[data-tools-idle] > .tool")) || cs.display === "contents") continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.left < minLeft || r.right > maxRight || r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5) return false;
      if (el.matches("button, .tool-seg, .tool-pill") && el.scrollWidth > el.clientWidth + 0.5) return false;
    }
    return true;
  };

  const measureLeftMetrics = (row: HTMLElement, coarse: boolean): number => {
    head.style.removeProperty("--page-agent-min");
    head.style.removeProperty("--crumbs-path-min");
    head.style.removeProperty("--head-id-prefix");
    head.style.removeProperty("--head-id-prefix-nocrew");
    head.style.removeProperty("--head-id-min-1a");

    // Measure unconstrained widths at left step 0 so short names/paths never inflate and
    // step 1a keeps the agent name full while truncating only the folder path.
    const idEl = row.querySelector<HTMLElement>(".page-head-id");
    const whoEl = row.querySelector<HTMLElement>(".page-who");
    const backEl = idEl?.querySelector<HTMLElement>(":scope > .head-back-btn");
    const pathEl = row.querySelector<HTMLElement>(".crumbs-path");
    const agentEl = row.querySelector<HTMLElement>(".page-agent, .crumbs .current");
    const agentRect = agentEl?.getBoundingClientRect();
    const pathRect = pathEl?.getBoundingClientRect();
    const agentW = agentRect ? Math.ceil(agentRect.width) : 0;
    const pathW = pathRect ? Math.ceil(pathRect.width) : 0;
    if (agentW > 0 && agentW < 64) {
      head.style.setProperty("--page-agent-min", `${agentW}px`);
    }
    const prefixW = idEl && whoEl
      ? Math.max(0, Math.ceil(whoEl.getBoundingClientRect().left - idEl.getBoundingClientRect().left))
      : 0;
    if (prefixW > 0) {
      head.style.setProperty("--head-id-prefix", `${prefixW}px`);
    }
    if (idEl && backEl) {
      const gap = parseFloat(getComputedStyle(idEl).columnGap) || 4;
      const noCrewW = Math.ceil(backEl.getBoundingClientRect().width + gap);
      if (noCrewW > 0) head.style.setProperty("--head-id-prefix-nocrew", `${noCrewW}px`);
    }
    const linkCount = pathEl ? pathEl.querySelectorAll("a").length : 0;
    const minPathFloor = coarse && linkCount > 0 ? Math.max(48, linkCount * 44 + linkCount * 16) : 48;
    const pathMin = pathW > 0 ? Math.min(minPathFloor, pathW) : 0;
    if (pathW > 0 && pathMin !== 48) {
      head.style.setProperty("--crumbs-path-min", `${pathMin}px`);
    }
    if (idEl && whoEl && pathRect && agentRect && agentW > 0) {
      const crumbsGap = Math.max(0, Math.ceil(agentRect.left - pathRect.right));
      head.style.setProperty("--head-id-min-1a", `${prefixW + pathMin + crumbsGap + agentW}px`);
    }
    return agentW;
  };

  const measureAndPickUnifiedStep = (row: HTMLElement, coarse: boolean): boolean => {
    setUnifiedGive("0");
    measureLeftMetrics(row, coarse);

    let fitted = false;
    const chosen = selectHeaderGiveStep((step) => {
      setUnifiedGive(step);
      const ok = rowFits(row);
      if (ok) fitted = true;
      return ok;
    }, head.dataset.levelRow === "1");
    setUnifiedGive(chosen);
    return fitted;
  };

  const measureAndPickSplitSteps = (row: HTMLElement, seg: HTMLElement, coarse: boolean): boolean => {
    if (head.hasAttribute("data-give")) head.removeAttribute("data-give");
    if (head.dataset.giveLeft !== "0") head.dataset.giveLeft = "0";
    if (head.dataset.giveRight !== "0") head.dataset.giveRight = "0";
    const agentW = measureLeftMetrics(row, coarse);
    if (!switchFitsInRow(row, seg)) return false;

    const leftRes = selectGiveStepFrom(HEADER_GIVE_LEFT_STEPS, (step) => {
      if (head.dataset.giveLeft !== step) head.dataset.giveLeft = step;
      return leftHalfFits(row, seg, step, agentW);
    });
    if (head.dataset.giveLeft !== leftRes.step) head.dataset.giveLeft = leftRes.step;

    const rightRes = selectGiveStepFrom(HEADER_GIVE_RIGHT_STEPS, (step) => {
      if (head.dataset.giveRight !== step) head.dataset.giveRight = step;
      return rightHalfFits(row, seg);
    });
    if (head.dataset.giveRight !== rightRes.step) head.dataset.giveRight = rightRes.step;

    return leftRes.fitted && rightRes.fitted && row.scrollWidth <= row.clientWidth;
  };

  const isVisibleControl = (el: HTMLElement): boolean => {
    if (!el.isConnected || (el as HTMLButtonElement).disabled) return false;
    for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      if (cur === head) break;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const focusDescriptor = (el: HTMLElement): string | null => {
    if (!head.contains(el)) return null;
    if (el.matches(".head-back-btn")) return ".head-back-btn";
    if (el.matches(".level-seg [data-level]")) {
      const lvl = el.dataset.level;
      return lvl ? `.level-seg [data-level="${CSS.escape(lvl)}"]` : null;
    }
    if (el.matches(".crumbs-path a")) {
      const t = el.getAttribute("title");
      return t ? `.crumbs-path a[title="${CSS.escape(t)}"]` : ".crumbs-path a";
    }
    if (el.matches("a.page-agent")) return "a.page-agent";
    if (el.matches(".space-state")) return ".space-state";
    if (el.matches(".space-ver-btn")) return ".space-ver-btn";
    if (el.matches(".comment-btn")) return ".comment-btn";
    if (el.matches(".app-chip.server")) return ".app-chip.server";
    if (el.matches(".tool-pill .send")) return ".tool-pill .send";
    if (el.matches(".tool-pill .discard")) return ".tool-pill .discard";
    if (el.matches(".tool-pill .tool[data-tool]")) {
      const tool = el.dataset.tool;
      return tool ? `.tool-pill .tool[data-tool="${CSS.escape(tool)}"]` : ".tool-pill .tool";
    }
    if (el.matches('.page-actions [aria-label="More"]')) return '.page-actions [aria-label="More"]';
    const aria = el.getAttribute("aria-label");
    if (aria) return `[aria-label="${CSS.escape(aria)}"]`;
    return null;
  };

  const restoreOrAdvanceFocus = (
    prevFocused: HTMLElement | null,
    controls: HTMLElement[],
    prevIdx: number,
  ): void => {
    if (prevFocused && isVisibleControl(prevFocused)) {
      if (document.activeElement !== prevFocused) prevFocused.focus({ preventScroll: true });
      return;
    }
    if (prevIdx < 0 || controls.length === 0) return;
    const startForward = prevFocused ? prevIdx + 1 : prevIdx;
    for (let i = Math.max(0, startForward); i < controls.length; i++) {
      const c = controls[i];
      if (c && c.tabIndex >= 0 && isVisibleControl(c)) {
        c.focus({ preventScroll: true });
        return;
      }
    }
    for (let i = Math.min(prevIdx - 1, controls.length - 1); i >= 0; i--) {
      const c = controls[i];
      if (c && c.tabIndex >= 0 && isVisibleControl(c)) {
        c.focus({ preventScroll: true });
        return;
      }
    }
  };

  const fitHeader = (restoreTarget?: HTMLElement | null, fallbackIdx = -1): void => {
    if (headerMeasuring) return;
    const s = store.get();
    if (!head.isConnected) {
      if (head.hasAttribute("data-give")) head.removeAttribute("data-give");
      if (head.hasAttribute("data-give-left")) head.removeAttribute("data-give-left");
      if (head.hasAttribute("data-give-right")) head.removeAttribute("data-give-right");
      if (head.hasAttribute("data-level-row")) head.removeAttribute("data-level-row");
      if (levelRow.childNodes.length > 0) replace(levelRow);
      if (levelRow.isConnected) levelRow.remove();
      head.style.removeProperty("--page-agent-min");
      head.style.removeProperty("--crumbs-path-min");
      head.style.removeProperty("--head-id-prefix");
      head.style.removeProperty("--head-id-prefix-nocrew");
      head.style.removeProperty("--head-id-min-1a");
      safeguardOut = null;
      lastHeaderWidth = -1;
      return;
    }
    const row = head.querySelector<HTMLElement>(":scope > .page-head-row");
    if (!row) return;
    const canvasW = head.clientWidth;
    if (canvasW <= 0) {
      lastHeaderWidth = 0;
      return;
    }
    const active = document.activeElement;
    const prevFocused = restoreTarget !== undefined
      ? restoreTarget
      : (active instanceof HTMLElement && head.contains(active) ? active : null);
    const beforeControls = [...head.querySelectorAll<HTMLElement>("button, a[href]")];
    const prevIdx = prevFocused ? beforeControls.indexOf(prevFocused) : fallbackIdx;

    headerMeasuring = true;
    try {
      const coarse = isCoarsePointer();
      const spec = currentPageHeader(s);
      const sw = head.querySelector<HTMLElement>(".level-seg");
      const hasSwitch = Boolean(sw);
      let wantOwnRow: boolean;
      if (spec.form === "auto") {
        const agentKey = currentHeaderAgentKey();
        if (
          safeguardOut
          && (safeguardOut.agentKey !== agentKey || safeguardOut.canvasW !== canvasW || safeguardOut.coarse !== coarse)
        ) {
          safeguardOut = null;
        }
        wantOwnRow = shouldSplitLevelSwitch(canvasW, coarse, hasSwitch, Boolean(safeguardOut));
      } else {
        // In Duo modes, the form belongs to the position; fixed C9.1 widths and safeguard never act (C13.2).
        safeguardOut = null;
        wantOwnRow = hasSwitch && spec.form === "two-row";
      }
      placeSwitch(row, sw, wantOwnRow);

      if (hasSwitch && sw && !wantOwnRow) {
        const fitted = measureAndPickSplitSteps(row, sw, coarse);
        if (!fitted && spec.form === "auto") {
          safeguardOut = { agentKey: currentHeaderAgentKey(), canvasW, coarse };
          placeSwitch(row, sw, true);
          measureAndPickUnifiedStep(row, coarse);
        }
      } else {
        measureAndPickUnifiedStep(row, coarse);
      }
      lastHeaderWidth = Math.round(head.getBoundingClientRect().width);
      restoreOrAdvanceFocus(prevFocused, beforeControls, prevIdx);
    } finally {
      headerMo?.takeRecords();
      headerMeasuring = false;
    }
  };

  const syncHeaderOnLayout = (): void => {
    if (headerMeasuring) return;
    if (!head.isConnected) {
      if (
        head.hasAttribute("data-give")
        || head.hasAttribute("data-give-left")
        || head.hasAttribute("data-give-right")
        || head.hasAttribute("data-level-row")
        || lastHeaderWidth !== -1
      ) {
        fitHeader();
      }
      return;
    }
    const w = Math.round(head.getBoundingClientRect().width);
    if (w === lastHeaderWidth && w > 0) return;
    fitHeader();
  };

  const syncUnifiedCrew = (s = store.get()): void => {
    const crewEl = head.querySelector<HTMLElement>(":scope > .page-head-row > .page-head-id > .crew");
    if (!crewEl) return;
    const bot = s.route.view === "page"
      ? (s.page && s.page.path === s.route.path && s.page.owner ? botById(s.page.owner) : undefined)
      : s.route.view === "sources"
        ? botById(s.route.bot)
        : undefined;
    if (!bot) return;
    const wasMeasuring = headerMeasuring;
    headerMeasuring = true;
    try {
      const crewSize = currentPageHeader(s).whoForm === "stacked" ? 32 : 36;
      syncCrew(crewEl, bot, crewSize);
    } finally {
      headerMo?.takeRecords();
      headerMeasuring = wasMeasuring;
    }
  };

  fitPageHeader = syncHeaderOnLayout;

  if (typeof matchMedia === "function") {
    matchMedia("(pointer: coarse)").addEventListener?.("change", () => {
      if (!headerMeasuring) fitHeader();
    });
  }

  if (typeof ResizeObserver !== "undefined") {
    // Moving the level switch to a new row changes both the observed header
    // and the note's scroll area. Let this resize delivery finish first.
    let frame = 0;
    new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        syncHeaderOnLayout();
      });
    }).observe(head);
  }
  if (typeof MutationObserver !== "undefined") {
    headerMo = new MutationObserver(() => {
      if (headerMeasuring) return;
      fitHeader();
    });
    headerMo.observe(head, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "hidden"],
    });
  }

  let unifiedHeaderBuilt = false;
  let lastUnifiedHeaderSig = "";
  const unifiedHeaderSig = (s = store.get()): string => {
    const spec = currentPageHeader(s);
    const modePrefix = `${s.duo.mode}\x1f${s.duo.coverRail !== "none" ? 1 : 0}\x1f${spec.whoForm}\x1f${spec.titleHeight}`;
    if (s.route.view === "page") {
      const pageMatch = Boolean(s.page && s.page.path === s.route.path);
      const owner = pageMatch && s.page?.owner ? botById(s.page.owner) : undefined;
      const lvl = levelFor(s.route, s.page, s.bots);
      const counts = lvl && spec.switchCounts ? levelCounts(lvl.bot) : null;
      const isSpace = Boolean(lvl?.level === "space" && pageMatch && s.page?.kind === "app");
      const hasSpace = Boolean(isSpace && s.space && s.page && s.space.path === s.page.path);
      const openComments = hasSpace && spec.rightEnd.comment ? openCommentCount(s) : 0;
      return [
        modePrefix,
        "page",
        s.route.path,
        s.page ? 1 : 0,
        pageMatch ? 1 : 0,
        s.page?.kind ?? "",
        owner ? owner.id : "",
        owner ? owner.name : "",
        owner ? owner.kind : "",
        owner ? owner.path : "",
        owner ? (owner.front ?? "") : "",
        owner?.space?.root ?? "",
        owner?.space?.entry ?? "",
        dashboardFor(s, isSpace) ?? "",
        lvl?.bot.id ?? "",
        lvl?.level ?? "",
        counts?.notes ?? "",
        counts?.sources ?? "",
        isSpace ? 1 : 0,
        spec.rightEnd.comment && hasSpace ? 1 : 0,
        hasSpace && spec.rightEnd.comment && isCommenting(s) ? 1 : 0,
        hasSpace && isCommenting(s) && s.space?.spaceTools ? 1 : 0,
        openComments,
        hasSpace && spec.rightEnd.comment && draftNoteCount(s) ? 1 : 0,
      ].join("\x1f");
    }
    if (s.route.view === "sources") {
      const bot = botById(s.route.bot);
      const lvl = levelFor(s.route, s.page, s.bots);
      const counts = lvl && spec.switchCounts ? levelCounts(lvl.bot) : null;
      return [
        modePrefix,
        "sources",
        s.route.bot,
        bot ? bot.id : "",
        bot ? bot.name : "",
        bot ? bot.kind : "",
        bot ? bot.path : "",
        bot ? (bot.front ?? "") : "",
        bot?.space?.root ?? "",
        bot?.space?.entry ?? "",
        lvl?.bot.id ?? "",
        lvl?.level ?? "",
        counts?.notes ?? "",
        counts?.sources ?? "",
      ].join("\x1f");
    }
    if (s.route.view === "bot") {
      return `${modePrefix}\x1fbot\x1f${s.route.id}\x1f${botById(s.route.id)?.name ?? ""}`;
    }
    return `${modePrefix}\x1f${s.route.view}`;
  };

  const updateHeader = (): void => {
    const s = store.get();
    const spec = currentPageHeader(s);
    if (head.dataset.who !== spec.whoForm) head.dataset.who = spec.whoForm;
    const nextSig = unifiedHeaderSig(s);
    if (
      unifiedHeaderBuilt
      && nextSig !== ""
      && nextSig === lastUnifiedHeaderSig
      && head.querySelector(":scope > .page-head-row")
    ) {
      syncUnifiedCrew(s);
      syncHeaderOnLayout();
      return;
    }
    const active = document.activeElement;
    const hadHeadFocus = active instanceof HTMLElement && head.contains(active);
    const savedDesc = hadHeadFocus ? focusDescriptor(active) : null;
    const oldControls = hadHeadFocus ? [...head.querySelectorAll<HTMLElement>("button, a[href]")] : [];
    const savedIdx = hadHeadFocus ? oldControls.indexOf(active) : -1;
    replace(head, header());
    unifiedHeaderBuilt = true;
    lastUnifiedHeaderSig = nextSig;
    const restored = savedDesc ? head.querySelector<HTMLElement>(savedDesc) : null;
    fitHeader(hadHeadFocus ? restored : undefined, hadHeadFocus && !restored ? savedIdx : -1);
  };

  let deferred: number | undefined;
  let activeMargin: NoteMarginHandle | null = null;
  let activeOutline: OutlineHandle | null = null;
  let activePageDestroy: (() => void) | null = null;
  let lastOrdinary = isOrdinaryMode(store.get());
  let sourcesRequestedFor = "";

  const ensureNoteSources = (): void => {
    const s = store.get();
    if (!isOrdinaryMode(s) || s.route.view !== "page" || !s.page || s.page.kind !== "page" || s.page.source || s.showSource || s.editingPage) return;
    const ownerBot = botById(s.page.owner);
    if (!ownerBot || s.sourceList?.bot === ownerBot.id) return;
    if (s.tree && s.sources.length === 0) return;
    if (sourcesRequestedFor === ownerBot.id) return;
    sourcesRequestedFor = ownerBot.id;
    void loadSources(ownerBot.id).catch(() => {});
  };

  const render = (): void => {
    const s = store.get();
    const key = s.route.view === "page" ? `page:${s.route.path}`
      : s.route.view === "bot" ? `bot:${s.route.id}:${s.route.trigger ?? ""}`
      : s.route.view === "sources" ? `sources:${s.route.bot}`
      : s.route.view;
    // A content refresh of the same page waits until the mark in progress is finished.
    clearTimeout(deferred);
    if (key === lastRendered && s.route.view === "page" && markingBusy()) {
      deferred = window.setTimeout(render, 600);
      return;
    }
    if (key === lastRendered && s.route.view === "today" && deferHomeRedraw(render, "page")) {
      return;
    }
    pane.classList.toggle("is-home", s.route.view === "today");
    pane.classList.toggle("is-tasks", s.route.view === "tasks");
    pane.classList.toggle("is-settings", s.route.view === "settings");
    pane.classList.toggle("is-bot-settings", s.route.view === "bot");
    const inNeeds = s.route.view === "needs";
    pane.classList.toggle("is-needs", inNeeds);
    pane.setAttribute("aria-label", inNeeds ? "Needs you" : "Page");
    head.classList.toggle("hidden", inNeeds);
    // An app keeps its frame (and whatever is going on in it) until its page changes.
    if (s.route.view === "page" && s.page?.kind === "app" && key === lastRendered && appShown === `${s.page.path}@${s.page.hash}` &&
      scroll.querySelector(".app-view")) {
      lastOrdinary = isOrdinaryMode(s);
      updateHeader();
      return;
    }
    if (s.route.view !== "bot") disposeBotSettings();
    detachInk();
    activePageDestroy?.();
    activePageDestroy = null;
    activeMargin?.destroy();
    activeMargin = null;
    activeOutline?.destroy();
    activeOutline = null;
    lastOrdinary = isOrdinaryMode(s);
    const keepScroll = key === lastRendered ? scroll.scrollTop : 0;
    // A role change rebuilds settings in place and focuses the draft notice.
    // Only a new visit should reveal the trigger from the URL.
    const trigger = key !== lastRendered && s.route.view === "bot" ? s.route.trigger : undefined;
    const reenteringHome = s.route.view === "today" && consumeHomeReentering();
    const prevHome = !reenteringHome && key === lastRendered && s.route.view === "today"
      ? scroll.querySelector<HTMLElement>(".today:not(.today-skeleton)")
      : null;
    const prevHomeVisible = Boolean(
      prevHome
      && !prevHome.querySelector(".home-error-msg")
      && prevHome.getBoundingClientRect().width > 0,
    );
    const beforeChoiceBoxes = prevHomeVisible ? measureHomeChoiceButtons(prevHome!) : null;
    lastRendered = key;
    appShown = "";
    head.classList.toggle("is-today", s.route.view === "today");
    head.classList.toggle("is-card-title", s.route.view === "tasks" || s.route.view === "settings");
    // The header is measured once the content is in place. Earlier, the content would need a second layout.
    let headerReady = false;
    if (s.route.view === "today") {
      replace(scroll, renderToday());
    }
    else if (s.route.view === "tasks") {
      const prevTasks = scroll.querySelector<HTMLElement>(":scope > .tasks-view");
      const nextTasks = renderTasks(prevTasks);
      if (nextTasks !== prevTasks) replace(scroll, nextTasks);
    }
    else if (s.route.view === "settings") replace(scroll, renderSettings());
    else if (inNeeds) replace(scroll, needs);
    else if (s.route.view === "bot") replace(scroll, renderBotSettings(s.route.id, trigger));
    else if (s.route.view === "sources") {
      if (s.pageError) {
        replace(scroll, h("div", { class: "today" }, h("h1", null, "Can't open sources"), h("p", { class: "sub" }, s.pageError)));
      } else {
        const bot = botById(s.route.bot);
        replace(scroll, bot
          ? sourcesView(bot)
          : h("div", { class: "today" }, h("h1", null, "Agent not found"), h("p", { class: "sub" }, s.route.bot)));
      }
    } else if (s.deletedPage && s.route.view === "page" && s.deletedPage.path === s.route.path) {
      replace(scroll, renderDeletedPage(s.deletedPage));
    } else if (s.pageError) replace(scroll, h("div", { class: "today" }, h("h1", null, "Can't open this page"), h("p", { class: "sub" }, s.pageError)));
    // Until the page for this route arrives, a placeholder the size of a page (not the last one).
    else if (!s.page || (s.route.view === "page" && s.page.path !== s.route.path)) replace(scroll, pageSkeleton());
    else if (s.page.kind === "app") {
      appShown = `${s.page.path}@${s.page.hash}`;
      replace(scroll, renderApp(s.page));
    } else {
      const { content, layoutOverlays, outline, destroy } = renderPage(
        s.page,
        scroll,
        (margin) => { activeMargin = margin; },
      );
      activeOutline = outline ?? null;
      activePageDestroy = destroy ?? null;
      replace(scroll, content);
      updateHeader();
      headerReady = true;
      layoutOverlays?.();
      ensureNoteSources();
    }
    if (!headerReady) updateHeader();
    scroll.classList.toggle("app-mode", s.route.view === "page" && s.page?.kind === "app");
    // Content fades in once per route, when it is ready (MOTION.md: content); apps load in their frame.
    const ready = s.route.view === "today" ? (!!s.today || !!s.todayError)
      : s.route.view === "tasks" ? (!!s.tasks || !!s.tasksError)
      : s.route.view === "sources" ? !!s.pageError || s.sourceList?.bot === s.route.bot
      : s.route.view === "page" ? !!s.pageError || (!!s.deletedPage && s.deletedPage.path === s.route.path) || (!!s.page && s.page.path === s.route.path && s.page.kind !== "app")
      : true;
    if (ready && entered !== key && !inNeeds) {
      (scroll.firstElementChild as HTMLElement | null)?.classList.add("enter");
      entered = key;
    }
    if (!ready && entered === key) entered = "";
    scroll.scrollTop = keepScroll;
    if (pendingJump && s.route.view === "page" && pendingJump.path === s.route.path) settlePageJump();
    activeOutline?.sync();
    if (s.route.view === "today") {
      const nextHome = scroll.querySelector<HTMLElement>(".today:not(.today-skeleton)");
      const nextHomeVisible = Boolean(
        nextHome
        && !nextHome.querySelector(".home-error-msg")
        && nextHome.getBoundingClientRect().width > 0,
      );
      updateHomeChoiceRest(beforeChoiceBoxes, nextHomeVisible ? nextHome : null);
    }
  };
  // Agent setup is deliberately stable across ordinary updates. A change of
  // role is different. Retire the old controls but keep any open text for copying.
  let lastViewer = store.get().user;
  store.on(["user"], (s) => {
    const prev = lastViewer;
    lastViewer = s.user;
    if (prev?.id !== s.user?.id) cancelPageJump();
    if (s.route.view !== "bot" || !s.user || !prev || prev.role === s.user.role) return;
    const drafts = prev.id === s.user.id
      ? Array.from(scroll.querySelectorAll<HTMLTextAreaElement>(".bot-settings textarea"))
          .filter((el) => el.value.trim() && el.getClientRects().length)
          .map((el) => ({ label: el.getAttribute("aria-label") ?? "Draft", text: el.value }))
      : [];
    render();
    const root = scroll.querySelector(".bot-settings");
    if (root && drafts.length) {
      const notice = h("section", { class: "card", role: "status", tabindex: -1 },
        h("p", null, "Your role changed. Copy any text you want to keep before leaving this page."),
        ...drafts.map(({ label, text }) => h("textarea", { "aria-label": label, readonly: true, rows: 4 }, text)));
      root.prepend(notice);
      notice.focus();
    }
  });
  const bodyPageKeys: (keyof State)[] = ["route", "page", "pageError", "deletedPage", "showSource", "editingPage"];
  const headerOnly = new Set<keyof State>([
    "sourceList", "tree", "owners", "sources", "space", "tool", "notes", "fronts", "spaceApps",
    "botCollapsed", "treeCollapsed", "treeMode", "duo", "homeChat",
  ]);
  const pageKeys: (keyof State)[] = [
    ...bodyPageKeys, ...headerOnly, "layoutTick", "today", "todayError", "homePins", "tasks", "tasksError", "bots", "demo", "demoHidden", "apps",
  ];
  store.on(pageKeys, (s, changed) => {
    if (changed.has("route") && (s.route.view !== "page" || pendingJump?.path !== s.route.path)) cancelPageJump();
    if (s.route.view === "needs" && !changed.has("route")) return;
    if (changed.has("sourceList")) sourcesRequestedFor = "";
    if ((s.route.view === "page" || s.route.view === "sources") && !bodyPageKeys.some((key) => changed.has(key))) {
      const ordinaryNow = isOrdinaryMode(s);
      if (ordinaryNow !== lastOrdinary) {
        render();
        return;
      }
      if (s.route.view === "sources" && (changed.has("sourceList") || (changed.has("bots") && !scroll.querySelector(".sources-view")))) {
        render();
        return;
      }
      const nextSig = unifiedHeaderSig(s);
      if (!unifiedHeaderBuilt || nextSig !== lastUnifiedHeaderSig) {
        updateHeader();
      } else {
        if (changed.has("bots")) syncUnifiedCrew(s);
        if (
          changed.has("layoutTick")
          || changed.has("botCollapsed")
          || changed.has("treeCollapsed")
          || changed.has("treeMode")
          || changed.has("duo")
        ) {
          syncHeaderOnLayout();
        }
      }
      if (changed.has("sourceList") || changed.has("sources") || changed.has("bots")) {
        ensureNoteSources();
        activeMargin?.refreshSources();
      }
      return;
    }
    const changedPageKeys = pageKeys.filter((key) => changed.has(key));
    if (changedPageKeys.every((key) => headerOnly.has(key))) {
      updateHeader();
      return;
    }
    if (changedPageKeys.every((key) => key === "today" || key === "todayError" || key === "homePins") && s.route.view !== "today") return;
    if (changedPageKeys.every((key) => key === "tasks" || key === "tasksError") && s.route.view !== "tasks") return;
    // The settings pages hold forms (a sign-in code, instructions being edited): they redraw
    // when you open them, not on live updates or resizes.
    if ((s.route.view === "settings" || s.route.view === "bot") && !changed.has("route")) {
      if (changed.has("layoutTick") || changed.has("duo") || (s.route.view === "bot" && changed.has("bots"))) {
        updateHeader();
      }
      return;
    }
    // Preserve active inline edits when a live SSE file update arrives for the open page.
    if (
      s.route.view === "page"
      && s.editingPage
      && !changed.has("route")
      && !changed.has("editingPage")
      && !changed.has("showSource")
      && scroll.querySelector(".page-editor")
    ) {
      if (changed.has("page")) {
        const notice = scroll.querySelector<HTMLElement>(".page-editor-stale");
        if (notice) notice.classList.remove("hidden");
      }
      updateHeader();
      return;
    }
    render();
  });
  onCommentDraftsChanged(() => {
    const s = store.get();
    if (s.route.view === "page" && unifiedHeaderSig(s) !== lastUnifiedHeaderSig) updateHeader();
  });
  render();
}

function pageSkeleton(): Node {
  return h("div", { class: "page-frame" }, skeletonLines(["100%", "100%", "62%", "100%", "62%"], { title: true, label: "Loading" }));
}

function unifiedWho(
  folderParts: string[],
  boldName: string,
  boldReveal?: { path: string; isDir: boolean } | null,
): HTMLElement {
  const fullPath = folderParts.length > 0 ? `${folderParts.join(" / ")} / ${boldName}` : boldName;
  const crumbs = h("nav", { class: "crumbs", "aria-label": "Breadcrumb" });
  if (folderParts.length > 0) {
    const pathSpan = h("span", { class: "crumbs-path" });
    folderParts.forEach((p, i) => {
      if (i > 0) pathSpan.append(h("span", { class: "sep" }, "/"));
      const target = folderParts.slice(0, i + 1).join("/");
      pathSpan.append(h("a", {
        href: "#",
        dataset: { tap: "extended" },
        title: target,
        onclick: (e: Event) => { e.preventDefault(); revealInFiles(target, true); },
      }, p));
    });
    pathSpan.append(h("span", { class: "sep" }, "/"));
    crumbs.append(pathSpan);
  }
  const label = h("span", { class: "page-agent-label" }, boldName);
  crumbs.append(boldReveal
    ? h("a", {
        class: "page-agent",
        href: "#",
        dataset: { tap: "extended" },
        title: boldReveal.path,
        onclick: (e: Event) => { e.preventDefault(); revealInFiles(boldReveal.path, boldReveal.isDir); },
      }, label)
    : h("span", { class: "page-agent", title: boldName }, label));
  return h("div", { class: "page-who", role: "group", "aria-label": fullPath }, crumbs);
}

function stackedWho(
  boldName: string,
  subNode: Node | null,
  hasSub: boolean,
  ariaLabel: string,
): HTMLElement {
  return h("div", {
    class: ["page-who", "is-stacked", hasSub && "has-sub"],
    role: "group",
    "aria-label": ariaLabel,
  },
    h("span", { class: "page-agent", title: boldName }, boldName),
    subNode);
}

function unifiedHeader(spec: PageHeaderSpec): Node {
  const s = store.get();
  const crewSize = spec.whoForm === "stacked" ? 32 : 36;
  const makeBackBtn = (): HTMLElement | null => {
    if (!spec.showBack || s.route.view === "today") return null;
    return h("button", {
      class: "icon-btn head-back-btn",
      type: "button",
      dataset: { tap: "extended" },
      title: "Back",
      "aria-label": "Back",
      onclick: () => {
        if (isCommenting(store.get())) store.set({ tool: "read" });
        else goBack();
      },
    }, icon("chevronLeft", 18));
  };
  const makeMoreBtn = (): HTMLElement | null => {
    if (!spec.rightEnd.more || s.route.view !== "page" || !s.page) return null;
    const btn = h("button", {
      class: "icon-btn",
      type: "button",
      dataset: { tap: "extended" },
      title: "More",
      "aria-label": "More",
      onclick: () => openCurrentPageMenu(btn),
    }, icon("more", 17));
    return btn;
  };
  const lvl = levelFor(s.route, s.page, s.bots);
  const switcher = lvl ? levelSwitch(lvl.bot, lvl.level, spec.switchCounts ? levelCounts(lvl.bot) : {}) : null;

  if (s.route.view === "page") {
    const owner = s.page?.owner && s.page.path === s.route.path ? botById(s.page.owner) : undefined;
    const routeParts = s.route.path.split("/");
    if (s.page?.kind === "app" && routeParts.length > 1 && /^index\.(html?|openui)$/i.test(routeParts[routeParts.length - 1]!)) {
      routeParts.pop();
    }
    let folderParts: string[];
    let boldName: string;
    let boldReveal: { path: string; isDir: boolean } | null = null;
    if (owner) {
      boldName = owner.name;
      if (owner.kind === "folder" && owner.path) {
        folderParts = owner.path.split("/").slice(0, -1);
        boldReveal = { path: owner.path, isDir: true };
      } else if (owner.kind === "page" && owner.path) {
        folderParts = owner.path.split("/").slice(0, -1);
        boldReveal = { path: owner.path, isDir: false };
      } else {
        folderParts = routeParts.slice(0, -1);
      }
    } else {
      folderParts = routeParts.slice(0, -1);
      boldName = stripPageExt(routeParts[routeParts.length - 1] ?? s.route.path);
    }
    const isSpace = lvl?.level === "space" && s.page?.kind === "app" && s.page.path === s.route.path;
    const isApp = s.page?.kind === "app" && s.page.path === s.route.path;
    // A single agent can own multiple dashboards. The tree may arrive after the file.
    const dashboard = dashboardFor(s, isSpace);
    if (dashboard) {
      folderParts = dashboard.split("/");
      boldName = folderParts.pop()!;
      boldReveal = { path: dashboard, isDir: true };
    }
    const spaceMarking = isSpace && s.space?.path === s.page?.path && s.space?.spaceTools && isCommenting(s);
    let whoEl: HTMLElement;
    if (spec.whoForm === "stacked") {
      let subNode: Node | null = null;
      let hasSub = false;
      if (isSpace && spec.spaceStateInSubline) {
        subNode = appHeaderSlot;
        hasSub = true;
      } else if (dashboard) {
        subNode = h("span", { class: "page-sub" }, owner ? `Dashboard · ${owner.name}` : "Dashboard");
        hasSub = true;
      } else {
        const sub = pageSubline({
          kind: "page",
          path: s.route.path,
          ...(s.page && s.page.path === s.route.path ? { pageKind: s.page.kind } : {}),
          ...(owner ? { owner } : {}),
        });
        const onlyTitle = !!owner && s.page?.kind === "page"
          && sub.text === stripPageExt(routeParts.at(-1) ?? "");
        if (sub.text && !onlyTitle) {
          subNode = h("span", { class: "page-sub is-path", title: sub.text },
            h("bdi", { class: "page-sub-text", dir: "ltr" }, sub.text));
          hasSub = true;
        }
      }
      whoEl = stackedWho(boldName, subNode, hasSub, boldName);
    } else {
      whoEl = unifiedWho(folderParts, boldName, boldReveal);
    }
    const leftId = h("div", { class: "page-head-id" },
      makeBackBtn(),
      owner ? crew(owner, crewSize) : null,
      whoEl);
    const showSpaceSlot = isSpace && !spaceMarking && !spec.spaceStateInSubline && (spec.rightEnd.spaceState !== "none" || spec.rightEnd.spaceVersion);
    const showSpaceComment = isSpace && spec.rightEnd.comment;
    const showAppSlot = !isSpace && isApp && spec.rightEnd.appControls;
    const showNoteTools = (!isApp || spaceMarking) && spec.rightEnd.comment;
    const noteComment = isPhoneTabMode(s) && s.duo.mode === "none"
      && s.page?.kind === "page" && !showNoteTools && !isCommenting(s) && canMarkCurrentPage(s);
    const spaceButton = noteComment || (showSpaceComment && !spaceMarking && s.space?.path === s.page?.path)
      ? commentButton("header") : null;
    if (noteComment) spaceButton?.button.classList.add("room-note-comment");
    spaceButton?.update(s);
    const moreBtn = makeMoreBtn();
    const actionChildren = [
      showSpaceSlot ? appHeaderSlot : null,
      spaceButton?.button ?? null,
      showAppSlot ? appHeaderSlot : null,
      showNoteTools || (showSpaceComment && draftNoteCount(s)) ? toolPill() : null,
      moreBtn,
    ];
    const hasActionChildren = actionChildren.some((c) => c !== null);
    const actions = hasActionChildren
      ? h("div", { class: "page-actions" }, ...actionChildren)
      : h("div", { class: ["page-actions", spec.form === "one-row" && "page-actions-spacer"], ...(spec.form === "one-row" ? { "aria-hidden": "true" } : {}) });
    return h("div", { class: "page-head-row" }, leftId, switcher, actions);
  }

  if (s.route.view === "sources") {
    const bot = botById(s.route.bot);
    const folderParts = bot?.path ? bot.path.split("/").slice(0, -1) : [];
    const boldName = bot?.name ?? "Sources";
    const boldReveal = bot?.path ? { path: bot.path, isDir: bot.kind === "folder" } : null;
    const sourcesSub = pageSubline({ kind: "sources" });
    const whoEl = spec.whoForm === "stacked"
      ? stackedWho(boldName, sourcesSub.text ? h("span", { class: "page-sub" }, sourcesSub.text) : null, Boolean(sourcesSub.text), boldName)
      : unifiedWho(folderParts, boldName, boldReveal);
    const leftId = h("div", { class: "page-head-id" },
      makeBackBtn(),
      bot ? crew(bot, crewSize) : null,
      whoEl);
    const spacer = h("div", { class: "page-actions page-actions-spacer", "aria-hidden": "true" });
    return h("div", { class: "page-head-row" }, leftId, switcher, spacer);
  }

  const label = s.route.view === "settings" ? (s.vault?.name || "Vault")
    : s.route.view === "tasks" ? "Tasks"
    : s.route.view === "bot" ? `${botById(s.route.id)?.name ?? "Agent"} · settings`
    : "Today";
  const crumbs = h("nav", { class: "crumbs", "aria-label": "Breadcrumb" }, h("span", { class: "current" }, label));
  return h("div", { class: "page-head-row" }, h("div", { class: "page-head-id" }, makeBackBtn(), crumbs));
}

function header(): Node {
  return unifiedHeader(currentPageHeader(store.get()));
}

function renderPage(
  page: PageData,
  scroll: HTMLElement,
  onMargin: (margin: NoteMarginHandle) => void,
): {
  content: Node; layoutOverlays?: () => void; outline?: OutlineHandle; destroy?: () => void;
} {
  const s = store.get();
  // PDFs and images are white paper in both themes: marks on them keep the day ink.
  const frame = h("div", { class: ["page-frame", page.kind === "page" && "note-frame", (page.kind === "pdf" || page.kind === "image" || page.kind === "svg") && "on-paper"] });
  const fileName = page.path.split("/").pop()!;
  let title = stripPageExt(fileName);
  const hasSource = (page.kind === "page" || page.kind === "text") && page.content !== undefined;
  const parsed = page.kind === "page" && page.content !== undefined
    ? (isOrgPath(page.path) ? parseOrg(page.content) : parseMarkdown(page.content))
    : undefined;
  let parsedBlocks = parsed?.blocks;
  if (parsed && parsedBlocks) {
    const firstContent = parsedBlocks.findIndex((b) => b.t !== "frontmatter");
    const first = parsedBlocks[firstContent];
    // The page's own first heading becomes its title, shown once.
    const firstH1 = first && first.t === "heading" && first.level === 1 && !first.todo ? plainText(first.c) : undefined;
    title = parsed.title ?? firstH1 ?? title;
    if (firstH1 !== undefined && firstH1.trim().toLowerCase() === title.trim().toLowerCase()) {
      parsedBlocks = parsedBlocks.filter((_, i) => i !== firstContent);
    }
  }
  const plainWho = versionAuthor(page);
  const canEdit = hasSource && !page.readonly && !page.source;
  const editBtn = (): HTMLElement | null => canEdit
    ? h("button", {
        class: "src-btn edit-btn",
        type: "button",
        dataset: { tap: "extended" },
        "aria-pressed": s.editingPage ? "true" : "false",
        "aria-label": s.editingPage ? "Exit edit mode" : `Edit ${fileName}`,
        title: s.editingPage ? "Exit edit mode" : "Edit inline",
        onclick: () => store.set({ editingPage: !store.get().editingPage, showSource: false, tool: "read" }),
      }, icon("edit", 13), s.editingPage ? "Editing" : "Edit")
    : null;
  const srcBtn = (): HTMLElement | null => hasSource
    ? h("button", {
        class: "src-btn",
        type: "button",
        dataset: { tap: "extended" },
        "aria-pressed": s.showSource ? "true" : "false",
        "aria-label": s.showSource ? "Show the page" : `Show the source of ${fileName}`,
        title: page.path,
        onclick: () => store.set({ showSource: !store.get().showSource, editingPage: false, tool: "read" }),
      }, icon("code", 13), fileName)
    : null;
  // The page menu keeps View source a single step away in the reading view.
  const roomTitle = hasSource && !s.editingPage && !s.showSource;
  const metaActions = roomTitle ? [] : [editBtn(), srcBtn()].filter((el): el is HTMLElement => Boolean(el));
  // Under the title, author when known, time, and History (SPEC §6, Page and discussion).
  const historyLink = (): HTMLElement | null => hasSource && page.hash
    ? h("button", {
        class: "src-btn rooms-history-btn",
        type: "button",
        dataset: { tap: "extended" },
        "aria-label": `History of ${fileName}`,
        onclick: (e: MouseEvent) => void openPageHistory(page, e.currentTarget as HTMLElement),
      }, icon("history", 13), "History")
    : null;
  const comparisonLink = (): HTMLElement | null => hasSource && page.hash && page.compare
    ? h("button", {
        class: "src-btn rooms-compare-btn", type: "button",
        title: "Compare the last two kept versions",
        onclick: () => void openChangeSince(page.path, page.compare!.base_n),
      }, page.compare.single ? "1 change" : "Last change")
    : null;
  let outlineHandle: OutlineHandle | undefined;
  let outlineTrigger: HTMLButtonElement | null = null;
  const plainMeta = (): (Node | null)[] => [
    h("span", null, plainWho),
    h("span", { "aria-hidden": "true" }, "·"),
    h("span", { title: page.updated_at }, ago(page.updated_at)),
    comparisonLink(),
    historyLink(),
    outlineTrigger,
    metaActions.length ? h("div", { class: "page-meta-actions" }, metaActions) : null,
  ];
  const meta = h("div", { class: "page-meta" });
  const ownerBot = page.owner ? botById(page.owner) : undefined;
  const headerTitle = ownerBot ? ownerBot.name : stripPageExt(fileName);
  const fileBase = stripPageExt(fileName);
  const isDupTitle = title.trim().toLowerCase() === headerTitle.trim().toLowerCase();
  const displayTitle = isDupTitle && fileBase.trim().toLowerCase() !== headerTitle.trim().toLowerCase() ? fileBase : title;
  const isDupDisplay = displayTitle.trim().toLowerCase() === headerTitle.trim().toLowerCase();
  if (s.editingPage && canEdit) {
    detachInk();
    replace(meta, ...plainMeta());
    const original = page.content ?? "";
    let initialText = original.replace(/\r\n?/g, "\n");
    // A draft kept after a save conflict comes back with its original base,
    // so saving it rechecks against the version it was written over.
    const kept = keptDraft(page.path);
    let baseHash = kept ? kept.baseHash : page.hash;
    const statusLabel = h("span", { class: "page-editor-status muted" }, "No changes");
    const staleNotice = h("div", { class: "page-editor-stale hidden", role: "status" },
      icon("alert", 14),
      h("span", null, "This page changed on disk while you were editing."));
    const textarea = h("textarea", {
      class: "page-editor-input",
      spellcheck: "true",
      "aria-label": `Edit ${fileName}`,
    }) as HTMLTextAreaElement;
    textarea.value = kept ? kept.text : initialText;
    const updateDirty = (): void => {
      const dirty = textarea.value !== initialText;
      if (dirty) keepDraft(page.path, textarea.value, baseHash);
      else dropDraft(page.path);
      statusLabel.textContent = dirty ? "Unsaved changes" : "No changes";
      saveBtn.disabled = !dirty;
    };
    const cancel = async (): Promise<void> => {
      if (textarea.value !== initialText) {
        const ok = await confirmDialog("Discard unsaved changes?", "Your edits to this page have not been saved.", "Discard", true);
        if (!ok) return;
      }
      dropDraft(page.path);
      store.set({ editingPage: false });
    };
    const save = async (forceOverwrite = false): Promise<void> => {
      const submitted = textarea.value;
      const draft = keptDraft(page.path);
      if (!baseHash) { toast("Check the latest version before saving.", { error: true }); return; }
      try {
        const saved = await api.put<PageData>("/api/file", {
          path: page.path,
          content: original.includes("\r\n") && !/(^|[^\r])\n/.test(original)
            ? submitted.replace(/\n/g, "\r\n") : submitted,
          ...(!forceOverwrite && baseHash ? { expect_hash: baseHash } : {}),
        });
        // A delayed acknowledgement must not replace a different page or
        // discard additional input made after Save was pressed.
        const here = textarea.isConnected && store.get().page?.path === page.path;
        const latest = keptDraft(page.path);
        const typedMore = here && submitted !== textarea.value;
        if (typedMore) {
          initialText = submitted;
          baseHash = saved.hash;
          keepDraft(page.path, textarea.value, baseHash);
          statusLabel.textContent = "Earlier edits saved. Newer changes are unsaved.";
        } else {
          if (draft === latest) dropDraft(page.path);
          if (here) store.set({ page: saved, editingPage: false, pageError: null });
        }
        void loadTree().catch(() => {});
        void loadTasks().catch(() => {});
        const undoN = saved.previous_version;
        toast(
          typedMore ? "Earlier edits saved" : "Saved",
          !typedMore && undoN !== undefined && saved.hash
            ? { action: { label: "Undo", run: () => void restorePageVersion(saved.path, undoN, saved.hash!) } }
            : undefined,
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          staleNotice.classList.remove("hidden");
          reviewConflict();
          return;
        }
        fail(err);
      }
    };
    // Both lines on a conflict, never a guessed merge or a blind overwrite.
    const reviewConflict = (): void => {
      if (!textarea.isConnected) return;
      void openEditConflict({
        path: page.path,
        draft: textarea.value,
        onReturn: () => { if (textarea.isConnected) textarea.focus(); },
        onReadLatest: (latest) => {
          if (!textarea.isConnected) return;
          keepDraft(page.path, textarea.value, baseHash);
          store.set({ page: latest, editingPage: false, pageError: null });
        },
        onSaveOver: async (latestHash) => {
          if (!textarea.isConnected) return;
          baseHash = latestHash;
          await save(false);
        },
      });
    };
    staleNotice.append(h("button", {
      type: "button",
      class: "btn quiet small",
      dataset: { tap: "extended" },
      onclick: () => reviewConflict(),
    }, "Compare"));
    if (kept) {
      staleNotice.classList.remove("hidden");
      staleNotice.querySelector("span")!.textContent = "Your kept draft is back. Saving checks it against the newest version first.";
    }
    const cancelBtn = h("button", { type: "button", class: "btn small", onclick: () => void cancel() }, "Cancel") as HTMLButtonElement;
    const saveBtn = h("button", {
      type: "button",
      class: "btn small primary",
      disabled: !kept,
      onclick: () => void withButtonLoading(saveBtn, () => save(false), "Saving…"),
    }, "Save") as HTMLButtonElement;
    textarea.addEventListener("input", updateDirty);
    textarea.addEventListener("keydown", (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!saveBtn.disabled) void withButtonLoading(saveBtn, () => save(false), "Saving…");
      } else if (e.key === "Escape") {
        e.preventDefault();
        void cancel();
      }
    });
    queueMicrotask(() => {
      // Setting .value moves the insertion point to the end, hiding the
      // beginning of a long note when the keyboard opens.
      if (!kept) textarea.setSelectionRange(0, 0);
      textarea.focus();
    });
    const editor = h("div", { class: "page-editor" },
      staleNotice,
      h("div", { class: "page-editor-bar" },
        statusLabel,
        h("div", { class: "page-editor-actions" }, cancelBtn, saveBtn)),
      textarea);
    frame.append(h("h1", { class: ["page-title", isDupDisplay && "is-dup-title"] }, displayTitle), meta, editor);
    return { content: frame };
  }
  if (s.showSource && hasSource) {
    detachInk();
    replace(meta, ...plainMeta());
    frame.append(h("h1", { class: ["page-title", isDupDisplay && "is-dup-title"] }, displayTitle), meta, h("pre", { class: "source" }, page.content));
    return { content: frame };
  }
  if (page.change) {
    const c = page.change;
    const explicitReview = c.outside_scope;
    const seenBtn = explicitReview && page.hash ? h("button", {
      type: "button", class: "btn quiet room-mark-seen",
      onclick: async (event: Event) => {
        const button = event.currentTarget as HTMLButtonElement;
        button.disabled = true;
        const ok = await markSeen(page.path, page.hash!);
        if (button.isConnected) {
          if (ok) button.replaceWith(h("span", { role: "status" }, "This version marked seen"));
          else {
            button.disabled = false;
            toast("Couldn’t mark this version seen. Check the latest file before trying again.", { error: true });
          }
        }
        void loadToday(true).catch(() => {});
      },
    }, "Mark this version seen") : null;
    const inferred = inferredWriter(c.author);
    const by = inferred ? "the file" : c.author === "external" ? "something outside Peers" : c.author_name;
    const blocks = !c.created && c.hunks.length > 0
      ? ` · ${c.hunks.length} ${c.hunks.length === 1 ? "block" : "blocks"}`
      : "";
    const who = inferred ? " · " + versionAuthor(c) : " by " + by;
    const summary = `${c.created ? "New" : "Changed"}${who} · ${ago(c.at)}${blocks}`;
    const reviewBtn = !c.created && c.base_n !== undefined && hasSource
      ? h("button", {
          type: "button",
          class: "btn quiet small rooms-review-btn",
          dataset: { tap: "extended" },
          onclick: () => void openChangeSince(page.path, c.base_n!),
        }, "Review change")
      : null;
    meta.append(h("span", { class: "changed-note", role: "status" },
      h("span", null, summary),
      c.outside_scope ? h("span", { class: "warn-tag", title: "Outside the folders this agent is asked to write in" },
        "Check this revision") : null,
      reviewBtn,
      seenBtn,
      !explicitReview && !c.created && page.kind === "page" && c.hunks.length > 0 ? h("button", {
        type: "button",
        class: "btn quiet small",
        dataset: { tap: "extended" },
        onclick: () => {
          frame.querySelectorAll(".changed").forEach((el) => el.classList.remove("changed"));
          frame.querySelectorAll(".removed-mark, .change-bars").forEach((el) => el.remove());
          replace(meta, ...plainMeta());
        },
      }, "Hide marks") : null));
    const quick = reviewBtn ? null : comparisonLink();
    if (quick) meta.append(quick);
    const hBtn = reviewBtn ? null : historyLink();
    if (hBtn) meta.append(hBtn);
    if (!roomTitle) meta.append(...metaActions);
  } else {
    replace(meta, ...plainMeta());
  }
  const body = h("article", { class: "md page-body", lang: "en" });

  const cleanups: (() => void)[] = [];
  if (page.kind === "page" && page.content !== undefined && parsedBlocks) {
    let blocks = parsedBlocks;
    // An Org file's top headings are its sections (its title is #+TITLE): one size down, like
    // Markdown's ##, so a list of tasks does not read as a stack of page titles.
    if (isOrgPath(page.path)) blocks = blocks.map((b) => (b.t === "heading" ? { ...b, level: Math.min(6, b.level + 1) } : b));
    body.append(renderBlocks(blocks, {
      resolveWiki: (t) => resolveWiki(t, page.path),
      pendingWikiTree,
      resolveVault: (href) => resolveRelative(href, page.path),
      open: (path, heading) => {
        const sNow = store.get();
        const front = sNow.fronts[path];
        if (front) {
          go({ view: "page", path: front });
          if (heading) scrollToHeading(front, heading);
          return;
        }
        if (findTreeNode(sNow.tree, path)?.type === "dir") {
          revealInFiles(path, true);
          return;
        }
        go({ view: "page", path });
        if (heading) scrollToHeading(path, heading);
      },
      rawUrl,
      onMissing: (label) => toast(`No matching heading or page for “${label}”`),
      onAssistantAction: async (text) => {
        const target = ownerBot ?? store.get().bots.find((b) => b.kind === "vault") ?? store.get().bots[0];
        if (!target) { toast("No agent available for this page"); return; }
        const clean = text.trim().slice(0, 2000);
        if (!clean) return;
        const yes = await confirmDialog(`Send this to ${target.name}?`, clean, "Send");
        if (!yes) return;
        selectBot(target.id);
        showChat();
        await sendMessage(target.id, clean, { path: page.path });
      },
    }));
    // A page new since you looked is all new: the chip says so, without marking every line.
    if (page.change && !page.change.created) markChanges(body, page);
    const outline = mountOutline({
      body,
      scroll,
      lineCount: countLines(page.content),
      onJumpFlash: (target) => flashPageTarget(target),
    });
    if (outline) {
      outlineHandle = outline;
      outlineTrigger = outline.trigger;
      const historyBtn = meta.querySelector(".rooms-history-btn");
      if (historyBtn) historyBtn.after(outline.trigger);
      else meta.append(outline.trigger);
    }
  } else if (page.kind === "image" || page.kind === "svg") {
    body.classList.add("image-view");
    body.append(h("img", { src: rawUrl(page.path), alt: title, draggable: "false", class: "image-target" }));
  } else if (page.kind === "pdf") {
    const pdf = renderPdf(page.path);
    body.append(pdf.node);
    cleanups.push(pdf.destroy);
  } else if (page.kind === "audio") {
    const fileLabel = page.path.split("/").pop() ?? page.path;
    const url = rawUrl(page.path);
    body.append(
      h("div", { class: "media-card" },
        h("div", { class: "media-head" },
          icon("audio", 20),
          h("span", { class: "media-name", title: page.path }, fileLabel),
          h("a", { class: "media-dl", href: url, download: fileLabel }, "Download")),
        h("audio", { class: "media-player audio", controls: true, preload: "metadata", src: url })),
    );
  } else if (page.kind === "video") {
    const fileLabel = page.path.split("/").pop() ?? page.path;
    const url = rawUrl(page.path);
    body.append(
      h("div", { class: "media-card" },
        h("video", { class: "media-player video", controls: true, playsinline: true, preload: "metadata", src: url }),
        h("div", { class: "media-head" },
          icon("video", 20),
          h("span", { class: "media-name", title: page.path }, fileLabel),
          h("a", { class: "media-dl", href: url, download: fileLabel }, "Download"))),
    );
  } else if (page.kind === "text" && page.content !== undefined) {
    body.append(h("pre", { class: "plain-text" }, page.content));
  } else {
    body.append(h("div", { class: "file-card" }, icon("file", 22),
      h("div", null, h("div", null, page.path.split("/").pop()), h("a", { href: rawUrl(page.path) }, "Download"))));
  }

  const heading = h("h1", { class: ["page-title", !roomTitle && isDupDisplay && "is-dup-title"] }, displayTitle);
  frame.append(roomTitle ? h("div", { class: "room-page-name" }, heading, editBtn()) : heading, meta);
  const keptHere = canEdit ? keptDraft(page.path) : undefined;
  if (keptHere) {
    frame.append(keptDraftBand(page.path, keptHere.at,
      () => store.set({ editingPage: true, showSource: false, tool: "read" }),
      async () => {
        const ok = await confirmDialog("Discard your kept draft?", "Your unsaved edits to this page will be gone.", "Discard", true);
        if (ok) dropDraft(page.path);
        return ok;
      }));
  }
  if (page.source) {
    frame.append(h("div", { class: "readonly-chip", role: "note" }, icon("lock", 12), "A source. Agents do not change it."));
  } else if (page.readonly) {
    frame.append(h("div", { class: "readonly-chip", role: "note" }, icon("lock", 12), "Generated. Agents change the source note, not this page."));
  }
  frame.append(body);
  let layoutChanges: (() => void) | undefined;
  if (page.change && !page.change.created && page.kind === "page") {
    const bars = h("div", { class: "change-bars", "aria-hidden": "true" });
    frame.append(bars);
    let barsRaf: number | undefined;
    layoutChanges = (): void => drawChangeBars(frame, body, bars);
    const barsObserver = new ResizeObserver(() => {
      if (barsRaf !== undefined) return;
      barsRaf = requestAnimationFrame(() => {
        barsRaf = undefined;
        drawChangeBars(frame, body, bars);
      });
    });
    barsObserver.observe(body);
    cleanups.push(() => {
      if (barsRaf !== undefined) cancelAnimationFrame(barsRaf);
      barsObserver.disconnect();
    });
  }
  const layoutInk = attachInk(frame, body, page);
  const layoutOverlays = (): void => {
    layoutChanges?.();
    layoutInk();
  };
  const destroy = cleanups.length ? (): void => {
    for (const fn of cleanups) fn();
  } : undefined;
  if (isOrdinaryMode(s) && page.kind === "page") {
    const layout = h("div", { class: "page-note-layout" }, frame);
    onMargin(mountNoteMargin({ page, layout, body, scroll }));
    return { content: layout, layoutOverlays, ...(outlineHandle ? { outline: outlineHandle } : {}), ...(destroy ? { destroy } : {}) };
  }
  return { content: frame, layoutOverlays, ...(outlineHandle ? { outline: outlineHandle } : {}), ...(destroy ? { destroy } : {}) };
}

function markChanges(body: HTMLElement, page: PageData): void {
  const blocks = [...body.querySelectorAll<HTMLElement>("[data-line]:not(tr)")].map((el) => {
    const [a, b] = (el.dataset.line ?? "0-0").split("-").map(Number) as [number, number];
    return { el, a, b };
  });
  const leafOf = (list: typeof blocks): typeof blocks => list.filter((x) => !list.some((y) => y !== x && x.el.contains(y.el)));
  for (const hunk of page.change!.hunks) {
    if (hunk.bEnd >= hunk.bStart) {
      const hit = leafOf(blocks.filter((x) => x.a <= hunk.bEnd && x.b >= hunk.bStart));
      for (const x of hit) (x.el.tagName === "SPAN" ? x.el.closest("li") ?? x.el : x.el).classList.add("changed");
    } else {
      const removed = hunk.aEnd - hunk.aStart + 1;
      const next = blocks.find((x) => x.a >= hunk.bStart && !blocks.some((y) => y !== x && y.el.contains(x.el) && y.a >= hunk.bStart));
      const mark = h("div", { class: "removed-mark", role: "note", "aria-label": `${removed} line${removed === 1 ? "" : "s"} removed`, dataset: { removed: String(removed) } });
      if (next) next.el.before(mark);
      else body.append(mark);
    }
  }
}

/** Bars in the left margin, aligned for every kind of block. */
function drawChangeBars(frame: HTMLElement, body: HTMLElement, bars: HTMLElement): void {
  if (!bars.isConnected) return;
  const f = frame.getBoundingClientRect();
  const left = body.getBoundingClientRect().left - f.left - 18;
  const changedRects: { top: number; height: number }[] = [];
  for (const el of body.querySelectorAll<HTMLElement>(".changed")) {
    const r = el.getBoundingClientRect();
    changedRects.push({ top: r.top - f.top + 2, height: Math.max(6, r.height - 4) });
  }
  const removedRects: { top: number; n: number }[] = [];
  for (const el of body.querySelectorAll<HTMLElement>(".removed-mark")) {
    const r = el.getBoundingClientRect();
    removedRects.push({ top: r.top - f.top - 6, n: Number(el.dataset.removed ?? "1") });
  }
  const frag = document.createDocumentFragment();
  for (const r of changedRects) {
    frag.append(h("div", { class: "change-bar", style: { left: `${left}px`, top: `${r.top}px`, height: `${r.height}px` } }));
  }
  for (const r of removedRects) {
    frag.append(h("div", {
      class: "change-bar removed", title: `${r.n} line${r.n === 1 ? "" : "s"} removed`,
      style: { left: `${left}px`, top: `${r.top}px` },
    }));
  }
  bars.replaceChildren(frag);
}

// ------------------------------------------------------------------ PDF

type PdfJs = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(opts: Record<string, unknown>): { promise: Promise<any> };
};
let pdfjs: Promise<PdfJs> | undefined;

function loadPdfJs(): Promise<PdfJs> {
  const url = "/vendor/pdfjs/build/pdf.min.mjs";
  pdfjs ??= (import(url) as Promise<PdfJs>).then((mod) => {
    mod.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/build/pdf.worker.min.mjs";
    return mod;
  });
  return pdfjs;
}

function renderPdf(path: string): { node: Node; destroy: () => void } {
  const host = h("div", { class: "pdf-pages", dataset: { pdf: path } },
    h("p", { class: "muted" }, h("span", { class: "shimmer-text" }, "Opening PDF…")),
    skeletonLines(["100%", "92%", "78%"], { label: "Opening PDF" }));
  let cancelled = false;
  let observer: IntersectionObserver | undefined;
  let pdfDoc: { destroy?: () => Promise<void> | void } | undefined;
  const destroy = (): void => {
    cancelled = true;
    observer?.disconnect();
    observer = undefined;
    try { void pdfDoc?.destroy?.(); } catch { /* already destroyed */ }
    pdfDoc = undefined;
  };
  void (async () => {
    try {
      const lib = await loadPdfJs();
      if (cancelled) return;
      const doc = await lib.getDocument({
        url: rawUrl(path), isEvalSupported: false, withCredentials: true,
        standardFontDataUrl: "/vendor/pdfjs/standard_fonts/", cMapUrl: "/vendor/pdfjs/cmaps/", cMapPacked: true,
      }).promise;
      if (cancelled) {
        try { void doc.destroy?.(); } catch { /* ignore */ }
        return;
      }
      pdfDoc = doc;
      replace(host);
      observer = new IntersectionObserver((entries) => {
        if (cancelled) return;
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          observer?.unobserve(e.target);
          void drawPage(doc, e.target as HTMLElement);
        }
      }, { rootMargin: "600px 0px" });
      for (let i = 1; i <= doc.numPages; i++) {
        if (cancelled) return;
        const page = await doc.getPage(i);
        if (cancelled) return;
        const vp = page.getViewport({ scale: 1 });
        const box = h("div", { class: "pdf-page", dataset: { page: String(i) }, style: { aspectRatio: `${vp.width} / ${vp.height}` } },
          h("canvas", { class: "pdf-canvas" }), h("span", { class: "page-num" }, `${i} / ${doc.numPages}`));
        host.append(box);
        observer.observe(box);
      }
    } catch (err) {
      if (cancelled) return;
      replace(host, h("div", { class: "file-card" }, icon("pdf", 22),
        h("div", null, h("div", null, "This PDF could not be shown here."), h("a", { href: rawUrl(path) }, "Download"),
          h("div", { class: "muted" }, String((err as Error).message ?? err)))));
    }
  })();
  return { node: host, destroy };
}

async function drawPage(doc: any, box: HTMLElement): Promise<void> {
  const n = Number(box.dataset.page);
  const page = await doc.getPage(n);
  const canvas = box.querySelector("canvas")!;
  const width = box.clientWidth || 700;
  const base = page.getViewport({ scale: 1 });
  const scale = (width * Math.min(2, devicePixelRatio || 1)) / base.width;
  const vp = page.getViewport({ scale });
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  try {
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
    box.dataset.inkReady = "";
  } catch {
    // A failed render leaves the page unavailable for ink.
  }
}

export { q };
