/**
 * Pure adaptive view detection and segment geometry for Apple iPhone Duo and foldable screens
 * (ADR 0016). Safe to run in both browser and Node test environments.
 */

export type DuoMode =
  | "none"
  | "closed-portrait"
  | "closed-landscape"
  | "open-vertical"
  | "open-horizontal"
  | "folded-book"
  | "folded-l";

export type DuoPreference = "auto" | DuoMode;

export type SegmentRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type SafeAreaInsets = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

export type CoverRailSide = "none" | "right" | "left";

export type DuoEnv = {
  width: number;
  height: number;
  coarsePointer: boolean;
  posture: "continuous" | "folded";
  horizontalSegments: number;
  verticalSegments: number;
  segments: SegmentRect[] | null;
  preference: DuoPreference;
  urlOverride?: DuoMode | null;
  safeArea?: SafeAreaInsets;
  standalone?: boolean;
  urlRailOverride?: CoverRailSide | null;
  screenWidth?: number;
  screenHeight?: number;
  orientationAngle?: number;
};

export type DuoGeometry = {
  mode: DuoMode;
  source: "override" | "segments" | "posture" | "viewport" | "default";
  posture: "continuous" | "folded";
  foldAxis: "none" | "vertical" | "horizontal";
  dualPane: boolean;
  singlePane: boolean;
  drawerTree: boolean;
  segments: SegmentRect[] | null;
  hingePx: number;
  width: number;
  height: number;
  coverRail: CoverRailSide;
  coverRailWidth: number;
  coverRailTopClear: number;
  coverRailBottomClear: number;
  standalone: boolean;
};

export const DUO_PREF_KEY = "peers.duoMode";

export const DUO_MODES: readonly { id: Exclude<DuoMode, "none">; label: string; description: string }[] = [
  { id: "closed-portrait", label: "Closed · Vertical", description: "Compact cover portrait layout" },
  { id: "closed-landscape", label: "Closed · Horizontal", description: "Cover landscape with side rail & drawer" },
  { id: "open-vertical", label: "Open · Vertical", description: "Tall inner canvas with navigation rail" },
  { id: "open-horizontal", label: "Open · Horizontal", description: "Wide two-pane inner spread" },
  { id: "folded-book", label: "Folded · Book", description: "Two-page book split across vertical hinge" },
  { id: "folded-l", label: "Folded · L-Mode", description: "Upright viewer above, control deck below" },
];

const VALID_MODES = new Set<DuoMode>([
  "none",
  "closed-portrait",
  "closed-landscape",
  "open-vertical",
  "open-horizontal",
  "folded-book",
  "folded-l",
]);

export function isDuoMode(value: string | null | undefined): value is DuoMode {
  return typeof value === "string" && VALID_MODES.has(value as DuoMode);
}

export function isDuoPreference(value: string | null | undefined): value is DuoPreference {
  return value === "auto" || isDuoMode(value);
}

export function parseDuoParam(search: string): DuoMode | null {
  if (!search) return null;
  try {
    const raw = new URLSearchParams(search).get("duo")?.trim();
    if (!raw || raw === "auto") return null;
    return isDuoMode(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function parseDuoRailParam(search: string): CoverRailSide | null {
  if (!search) return null;
  try {
    const raw = new URLSearchParams(search).get("duoRail")?.trim();
    if (raw === "right" || raw === "left" || raw === "none") return raw;
    return null;
  } catch {
    return null;
  }
}

export function duoModeLabel(mode: DuoMode): string {
  if (mode === "none") return "Standard";
  return DUO_MODES.find((m) => m.id === mode)?.label ?? mode;
}

export function duoStatusSummary(geo: DuoGeometry, pref: DuoPreference): string {
  const active = duoModeLabel(geo.mode);
  if (pref !== "auto" || geo.source === "override") {
    return geo.mode === "none" ? "Forced standard layout" : `Pinned: ${active}`;
  }
  if (geo.mode === "none") return "Auto · Standard screen";
  const via = geo.source === "segments"
    ? "hardware segments"
    : geo.source === "posture"
      ? "device posture"
      : "screen geometry";
  return `Auto · ${active} (${via})`;
}

function sortSegments(segments: SegmentRect[] | null | undefined): SegmentRect[] | null {
  if (!segments || segments.length < 2) return null;
  return [...segments].sort((a, b) => (a.left - b.left) || (a.top - b.top));
}

const ZERO_INSETS: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function resolveCoverRail(
  mode: DuoMode,
  width: number,
  height: number,
  safeArea: SafeAreaInsets,
  standalone: boolean,
  urlRailOverride?: CoverRailSide | null,
  screenWidth?: number,
  screenHeight?: number,
  orientationAngle?: number,
): Pick<DuoGeometry, "coverRail" | "coverRailWidth" | "coverRailTopClear" | "coverRailBottomClear"> {
  if (mode !== "closed-portrait" && mode !== "closed-landscape") {
    return { coverRail: "none", coverRailWidth: 0, coverRailTopClear: 0, coverRailBottomClear: 0 };
  }
  const hasAsymmetricInset = safeArea.right >= 48 || safeArea.left >= 48;
  const maxScreenDim = Math.max(screenWidth ?? 0, screenHeight ?? 0);
  let coverRail: CoverRailSide = "none";
  if (urlRailOverride) {
    coverRail = urlRailOverride;
  } else if (safeArea.right >= 48) {
    coverRail = "right";
  } else if (safeArea.left >= 48) {
    coverRail = "left";
  } else if (maxScreenDim >= 820) {
    // Inner Split View / Slide Over window (e.g. 385x609 or 464x620) on the 951x669 panel has no cover rail.
    coverRail = "none";
  } else if ((mode === "closed-portrait" && width >= 456 && height >= 660) || (mode === "closed-landscape" && width >= 660 && height >= 456)) {
    coverRail = "right";
  }
  if (coverRail === "none") {
    return { coverRail: "none", coverRailWidth: 0, coverRailTopClear: 0, coverRailBottomClear: 0 };
  }
  const edgeInset = coverRail === "right" ? safeArea.right : safeArea.left;
  const coverRailWidth = edgeInset >= 48 ? Math.round(edgeInset) : 84;
  const angle = (((Math.round(orientationAngle ?? 0)) % 360) + 360) % 360;

  let coverRailTopClear: number;
  let coverRailBottomClear: number;
  if (mode === "closed-portrait") {
    if (coverRail === "left" && angle === 180) {
      // Inverted 180deg portrait flips the physical top-right camera/status stack to bottom-left.
      coverRailTopClear = Math.max(44, Math.round(safeArea.top) + 10);
      coverRailBottomClear = 188;
    } else {
      coverRailTopClear = 188;
      coverRailBottomClear = hasAsymmetricInset && !standalone
        ? Math.max(152, Math.round(safeArea.bottom))
        : Math.max(44, Math.round(safeArea.bottom) + 10);
    }
  } else {
    if (angle === 270) {
      // 90deg CW rotation shifts the physical cover camera/clock corner to the bottom of the trailing rail.
      coverRailTopClear = Math.max(24, Math.round(safeArea.top) + 8);
      coverRailBottomClear = 132;
    } else {
      coverRailTopClear = 132;
      coverRailBottomClear = Math.max(24, Math.round(safeArea.bottom) + 8);
    }
  }
  return { coverRail, coverRailWidth, coverRailTopClear, coverRailBottomClear };
}

export function geometryForMode(
  mode: DuoMode,
  source: DuoGeometry["source"],
  env: Pick<DuoEnv, "width" | "height" | "segments" | "safeArea" | "standalone" | "urlRailOverride" | "screenWidth" | "screenHeight" | "orientationAngle">,
): DuoGeometry {
  const sorted = sortSegments(env.segments);
  const w = Math.max(0, Math.round(env.width));
  const h = Math.max(0, Math.round(env.height));
  const safeArea = env.safeArea ?? ZERO_INSETS;
  const standalone = Boolean(env.standalone);
  const rail = resolveCoverRail(
    mode,
    w,
    h,
    safeArea,
    standalone,
    env.urlRailOverride,
    env.screenWidth,
    env.screenHeight,
    env.orientationAngle,
  );
  switch (mode) {
    case "closed-portrait":
      return {
        mode, source, posture: "continuous", foldAxis: "none",
        dualPane: false, singlePane: true, drawerTree: false,
        segments: null, hingePx: 0, width: w, height: h, standalone, ...rail,
      };
    case "closed-landscape":
      return {
        mode, source, posture: "continuous", foldAxis: "none",
        dualPane: false, singlePane: true, drawerTree: false,
        segments: null, hingePx: 0, width: w, height: h, standalone, ...rail,
      };
    case "open-vertical":
      return {
        mode, source, posture: "continuous", foldAxis: "none",
        dualPane: false, singlePane: false, drawerTree: true,
        segments: null, hingePx: 0, width: w, height: h, standalone, ...rail,
      };
    case "open-horizontal":
      return {
        mode, source, posture: "continuous", foldAxis: "none",
        dualPane: true, singlePane: false, drawerTree: true,
        segments: null, hingePx: 0, width: w, height: h, standalone, ...rail,
      };
    case "folded-book": {
      const gap = sorted
        ? Math.max(12, Math.round(sorted[1]!.left - (sorted[0]!.left + sorted[0]!.width)))
        : 24;
      return {
        mode, source, posture: "folded", foldAxis: "vertical",
        dualPane: true, singlePane: false, drawerTree: true,
        segments: sorted, hingePx: gap, width: w, height: h, standalone, ...rail,
      };
    }
    case "folded-l": {
      const gap = sorted
        ? Math.max(12, Math.round(sorted[1]!.top - (sorted[0]!.top + sorted[0]!.height)))
        : 20;
      return {
        mode, source, posture: "folded", foldAxis: "horizontal",
        dualPane: true, singlePane: false, drawerTree: true,
        segments: sorted, hingePx: gap, width: w, height: h, standalone, ...rail,
      };
    }
    case "none":
    default:
      return {
        mode: "none", source, posture: "continuous", foldAxis: "none",
        dualPane: w >= 820, singlePane: w <= 819, drawerTree: w >= 820 && w <= 1180,
        segments: null, hingePx: 0, width: w, height: h, standalone, ...rail,
      };
  }
}

export function detectDuoGeometry(env: DuoEnv): DuoGeometry {
  if (env.urlOverride) {
    return geometryForMode(env.urlOverride, "override", env);
  }
  if (env.preference !== "auto") {
    return geometryForMode(env.preference, "override", env);
  }
  const sorted = sortSegments(env.segments);
  if (sorted && sorted.length >= 2) {
    const a = sorted[0]!;
    const b = sorted[1]!;
    if (b.left > a.left + a.width / 2) {
      return geometryForMode("folded-book", "segments", { ...env, segments: sorted });
    }
    if (b.top > a.top + a.height / 2) {
      return geometryForMode("folded-l", "segments", { ...env, segments: sorted });
    }
  }
  if (env.horizontalSegments >= 2) {
    return geometryForMode("folded-book", "segments", env);
  }
  if (env.verticalSegments >= 2) {
    return geometryForMode("folded-l", "segments", env);
  }
  if (env.posture === "folded") {
    return geometryForMode(env.width >= env.height ? "folded-book" : "folded-l", "posture", env);
  }

  // Fallback dimension + aspect heuristics only for coarse-pointer touch screens so
  // resized desktop browsers, standard iPhones (393x852), and iPads (768x1024) stay untouched.
  if (env.coarsePointer && env.width > 0 && env.height > 0) {
    const w = env.width;
    const h = env.height;
    const ratio = w / h;
    // Closed cover portrait: Safari ~382x580..618, split-view ~385x571..609, PWA ~466x678.
    if (w >= 360 && w <= 500 && h >= 520 && h <= 720 && ratio >= 0.59 && ratio <= 0.85) {
      return geometryForMode("closed-portrait", "viewport", env);
    }
    // Closed cover landscape: Safari ~594x368..406, PWA ~678x466.
    if (w >= 520 && w <= 740 && h >= 330 && h <= 500 && w > h && ratio >= 1.15 && ratio <= 1.95) {
      return geometryForMode("closed-landscape", "viewport", env);
    }
    // Open inner vertical: Safari ~669x867..902, PWA ~626x890.
    if (w >= 560 && w <= 760 && h >= 760 && h <= 960 && h > w && ratio >= 0.62 && ratio <= 0.86) {
      return geometryForMode("open-vertical", "viewport", env);
    }
    // Open inner horizontal: Safari ~951x585..620, PWA ~951x669 / 890x626.
    if (w >= 820 && w <= 1020 && h >= 520 && h <= 700 && w > h && ratio >= 1.25 && ratio <= 1.80) {
      return geometryForMode("open-horizontal", "viewport", env);
    }
  }
  return geometryForMode("none", "default", env);
}
