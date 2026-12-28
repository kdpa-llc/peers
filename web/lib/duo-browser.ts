/** Browser adapters for iPhone Duo detection, DOM attributes, segment CSS vars, and watchers. */
import {
  DUO_PREF_KEY, detectDuoGeometry, isDuoPreference, parseDuoParam, parseDuoRailParam,
  type CoverRailSide, type DuoEnv, type DuoGeometry, type DuoPreference, type SafeAreaInsets, type SegmentRect,
} from "./duo.ts";
import { watchKeyboard } from "./dom.ts";
import { layoutViewportHeight, readKeyboardViewport } from "./viewport.ts";

let ignoreUrlDuoOverride = false;
let safeAreaProbe: HTMLElement | null = null;

export function clearUrlDuoOverride(): void {
  ignoreUrlDuoOverride = true;
}

export function readDuoPreference(): DuoPreference {
  try {
    const v = localStorage.getItem(DUO_PREF_KEY);
    return isDuoPreference(v) ? v : "auto";
  } catch {
    return "auto";
  }
}

export function saveDuoPreference(pref: DuoPreference): void {
  try {
    if (pref === "auto") localStorage.removeItem(DUO_PREF_KEY);
    else localStorage.setItem(DUO_PREF_KEY, pref);
  } catch { /* private mode */ }
}

function safeMatch(query: string): boolean {
  try {
    return matchMedia(query).matches;
  } catch {
    return false;
  }
}

export function readSafeAreaInsets(): SafeAreaInsets {
  if (typeof document === "undefined" || !document.documentElement) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  if (!safeAreaProbe || !safeAreaProbe.isConnected) {
    safeAreaProbe = document.createElement("div");
    safeAreaProbe.setAttribute("aria-hidden", "true");
    safeAreaProbe.style.cssText =
      "position:fixed;inset:0;width:0;height:0;visibility:hidden;pointer-events:none;z-index:-1;" +
      "padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) " +
      "env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);";
    document.documentElement.appendChild(safeAreaProbe);
  }
  const cs = getComputedStyle(safeAreaProbe);
  const px = (val: string): number => {
    const n = Number.parseFloat(val);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  return {
    top: px(cs.paddingTop),
    right: px(cs.paddingRight),
    bottom: px(cs.paddingBottom),
    left: px(cs.paddingLeft),
  };
}

function readBrowserDuoEnv(preference: DuoPreference): DuoEnv {
  const win = window as unknown as {
    viewport?: { segments?: ReadonlyArray<{ left?: number; top?: number; width?: number; height?: number }> };
  };
  const nav = navigator as unknown as {
    devicePosture?: { type?: string };
    standalone?: boolean;
  };

  let segments: SegmentRect[] | null = null;
  const rawSegs = win.viewport?.segments;
  if (rawSegs && rawSegs.length >= 2) {
    const valid: SegmentRect[] = [];
    for (const r of rawSegs) {
      if (
        typeof r?.width === "number" && Number.isFinite(r.width) && r.width > 0
        && typeof r?.height === "number" && Number.isFinite(r.height) && r.height > 0
      ) {
        valid.push({
          left: typeof r.left === "number" && Number.isFinite(r.left) ? r.left : 0,
          top: typeof r.top === "number" && Number.isFinite(r.top) ? r.top : 0,
          width: r.width,
          height: r.height,
        });
      }
    }
    if (valid.length >= 2) segments = valid;
  }

  const folded = nav.devicePosture?.type === "folded" || safeMatch("(device-posture: folded)");
  const urlOverride = ignoreUrlDuoOverride ? null : parseDuoParam(location.search);
  const urlRailOverride: CoverRailSide | null = ignoreUrlDuoOverride ? null : parseDuoRailParam(location.search);
  const standalone = safeMatch("(display-mode: standalone)") || nav.standalone === true;

  const orientationAngle = (screen as unknown as { orientation?: { angle?: number } }).orientation?.angle
    ?? (typeof (window as unknown as { orientation?: number }).orientation === "number"
      ? (window as unknown as { orientation?: number }).orientation
      : 0);

  return {
    width: window.innerWidth || document.documentElement.clientWidth || 0,
    height: layoutViewportHeight(),
    coarsePointer: safeMatch("(pointer: coarse)"),
    posture: folded ? "folded" : "continuous",
    horizontalSegments: safeMatch("(horizontal-viewport-segments: 2)") ? 2 : 1,
    verticalSegments: safeMatch("(vertical-viewport-segments: 2)") ? 2 : 1,
    segments,
    preference,
    urlOverride,
    safeArea: readSafeAreaInsets(),
    standalone,
    urlRailOverride,
    screenWidth: window.screen?.width ?? 0,
    screenHeight: window.screen?.height ?? 0,
    orientationAngle: typeof orientationAngle === "number" && Number.isFinite(orientationAngle) ? orientationAngle : 0,
  };
}

export function detectBrowserDuo(preference: DuoPreference = readDuoPreference()): DuoGeometry {
  return detectDuoGeometry(readBrowserDuoEnv(preference));
}

let lastDuoDomSig = "";
let lastDuoRoot: HTMLElement | null = null;

export function applyDuoToDom(geo: DuoGeometry, root?: HTMLElement | null): void {
  const resolvedRoot = root ?? null;
  const segSig = geo.segments?.length && geo.segments.length >= 2
    ? `${Math.round(geo.segments[0]!.width)},${Math.round(geo.segments[0]!.height)},${Math.round(geo.segments[1]!.width)},${Math.round(geo.segments[1]!.height)}`
    : "";
  const sig = `${geo.mode}|${geo.posture}|${geo.foldAxis}|${geo.coverRail}|${geo.coverRailWidth}|${geo.coverRailTopClear}|${geo.coverRailBottomClear}|${geo.standalone ? 1 : 0}|${geo.drawerTree ? 1 : 0}|${geo.dualPane ? 1 : 0}|${geo.hingePx}|${segSig}`;
  if (sig === lastDuoDomSig && resolvedRoot === lastDuoRoot) return;
  lastDuoDomSig = sig;
  lastDuoRoot = resolvedRoot;

  const docEl = document.documentElement;
  docEl.dataset.duoMode = geo.mode;
  docEl.dataset.duoPosture = geo.posture;
  docEl.dataset.duoFold = geo.foldAxis;
  docEl.dataset.duoRail = geo.coverRail;
  docEl.dataset.duoStandalone = geo.standalone ? "1" : "0";

  if (resolvedRoot) {
    resolvedRoot.dataset.duoMode = geo.mode;
    resolvedRoot.dataset.duoPosture = geo.posture;
    resolvedRoot.dataset.duoFold = geo.foldAxis;
    resolvedRoot.dataset.duoDrawerTree = geo.drawerTree ? "1" : "0";
    resolvedRoot.dataset.duoDualPane = geo.dualPane ? "1" : "0";
    resolvedRoot.dataset.duoRail = geo.coverRail;
    resolvedRoot.dataset.duoStandalone = geo.standalone ? "1" : "0";
  }

  const style = docEl.style;
  if (geo.coverRail !== "none") {
    style.setProperty("--duo-rail-w", `${geo.coverRailWidth}px`);
    style.setProperty("--duo-rail-top-clear", `${geo.coverRailTopClear}px`);
    style.setProperty("--duo-rail-bottom-clear", `${geo.coverRailBottomClear}px`);
  } else {
    style.removeProperty("--duo-rail-w");
    style.removeProperty("--duo-rail-top-clear");
    style.removeProperty("--duo-rail-bottom-clear");
  }

  if (geo.mode === "folded-book" && geo.segments && geo.segments.length >= 2) {
    const a = geo.segments[0]!;
    const b = geo.segments[1]!;
    style.setProperty("--duo-seg-left-w", `${Math.round(a.width)}px`);
    style.setProperty("--duo-seg-right-w", `${Math.round(b.width)}px`);
    style.setProperty("--duo-hinge-w", `${geo.hingePx}px`);
  } else {
    style.removeProperty("--duo-seg-left-w");
    style.removeProperty("--duo-seg-right-w");
    style.removeProperty("--duo-hinge-w");
  }

  if (geo.mode === "folded-l" && geo.segments && geo.segments.length >= 2) {
    const a = geo.segments[0]!;
    const b = geo.segments[1]!;
    style.setProperty("--duo-seg-top-h", `${Math.round(a.height)}px`);
    style.setProperty("--duo-seg-bottom-h", `${Math.round(b.height)}px`);
    style.setProperty("--duo-hinge-h", `${geo.hingePx}px`);
  } else {
    style.removeProperty("--duo-seg-top-h");
    style.removeProperty("--duo-seg-bottom-h");
    style.removeProperty("--duo-hinge-h");
  }
}

export function watchCoverKeyboard(root: HTMLElement): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  const update = (): void => {
    const { room } = readKeyboardViewport();
    const height = layoutViewportHeight();
    const open = height > 0 && room < height * 0.72;
    root.classList.toggle("kb-open", open);
    const style = document.documentElement.style;
    if (open) {
      style.setProperty("--duo-vvh", `${Math.round(room)}px`);
      style.setProperty("--duo-vvt", `${Math.round(vv.offsetTop)}px`);
    } else {
      style.removeProperty("--duo-vvh");
      style.removeProperty("--duo-vvt");
    }
  };
  update();
  return watchKeyboard(update);
}

export function watchDuo(onChange: (event: Event) => void): () => void {
  const cleanups: (() => void)[] = [];
  const on = (
    target: EventTarget | null | undefined,
    ev: string,
  ): void => {
    if (!target?.addEventListener) return;
    target.addEventListener(ev, onChange);
    cleanups.push(() => target.removeEventListener?.(ev, onChange));
  };

  on(window, "resize");
  on(window.visualViewport, "resize");
  on((screen as unknown as { orientation?: EventTarget }).orientation, "change");
  on((navigator as unknown as { devicePosture?: EventTarget }).devicePosture, "change");

  for (const q of [
    "(display-mode: standalone)",
    "(device-posture: folded)",
    "(horizontal-viewport-segments: 2)",
    "(vertical-viewport-segments: 2)",
    "(pointer: coarse)",
    "(max-width: 819px)",
  ]) {
    try {
      const mq = matchMedia(q);
      mq.addEventListener("change", onChange);
      cleanups.push(() => mq.removeEventListener("change", onChange));
    } catch { /* unsupported media query feature */ }
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
