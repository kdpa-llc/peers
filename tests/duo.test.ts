import { test } from "node:test";
import assert from "node:assert/strict";
import { detectDuoGeometry, duoStatusSummary, parseDuoParam, parseDuoRailParam, type DuoEnv } from "../web/lib/duo.ts";
import { watchDuo } from "../web/lib/duo-browser.ts";

test("watchDuo observes visual viewport resize until cleanup (LAYOUT §21.3)", (t) => {
  const visualViewport = new EventTarget();
  const windowStub = Object.assign(new EventTarget(), { visualViewport });
  const globals = { window: windowStub, screen: { orientation: new EventTarget() } };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const onChange = t.mock.fn();
  const stop = watchDuo(onChange);
  visualViewport.dispatchEvent(new Event("resize"));
  assert.equal(onChange.mock.callCount(), 1);
  stop();
  visualViewport.dispatchEvent(new Event("resize"));
  assert.equal(onChange.mock.callCount(), 1);
});

function baseEnv(overrides: Partial<DuoEnv> = {}): DuoEnv {
  return {
    width: 1440,
    height: 900,
    coarsePointer: false,
    posture: "continuous",
    horizontalSegments: 1,
    verticalSegments: 1,
    segments: null,
    preference: "auto",
    urlOverride: null,
    ...overrides,
  };
}

test("parseDuoParam accepts valid Duo modes and rejects auto/invalid values", () => {
  assert.equal(parseDuoParam("?duo=folded-book"), "folded-book");
  assert.equal(parseDuoParam("?pair=ABC123&duo=folded-l"), "folded-l");
  assert.equal(parseDuoParam("?duo=none"), "none");
  assert.equal(parseDuoParam("?duo=auto"), null);
  assert.equal(parseDuoParam("?duo=invalid"), null);
  assert.equal(parseDuoParam(""), null);
});

test("desktop, narrow desktop, standard iPhones, and iPads resolve to standard none layout", () => {
  assert.equal(detectDuoGeometry(baseEnv({ width: 1440, height: 900 })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 1024, height: 768 })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 669, height: 867, coarsePointer: false })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 594, height: 406, coarsePointer: false })).mode, "none");

  assert.equal(detectDuoGeometry(baseEnv({ width: 393, height: 852, coarsePointer: true })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 430, height: 932, coarsePointer: true })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 375, height: 667, coarsePointer: true })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 852, height: 393, coarsePointer: true })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 768, height: 1024, coarsePointer: true })).mode, "none");
  assert.equal(detectDuoGeometry(baseEnv({ width: 1024, height: 768, coarsePointer: true })).mode, "none");
});

test("iPhone Duo flat poses resolve cleanly across Safari and standalone PWA dimensions", () => {
  const closedPortraitSafari = detectDuoGeometry(baseEnv({ width: 382, height: 618, coarsePointer: true }));
  assert.equal(closedPortraitSafari.mode, "closed-portrait");
  assert.equal(closedPortraitSafari.singlePane, true);
  assert.equal(closedPortraitSafari.dualPane, false);

  const closedPortraitPwa = detectDuoGeometry(baseEnv({ width: 466, height: 678, coarsePointer: true }));
  assert.equal(closedPortraitPwa.mode, "closed-portrait");

  const closedLandscapeSafari = detectDuoGeometry(baseEnv({ width: 594, height: 406, coarsePointer: true }));
  assert.equal(closedLandscapeSafari.mode, "closed-landscape");
  assert.equal(closedLandscapeSafari.singlePane, true);

  const closedLandscapePwa = detectDuoGeometry(baseEnv({ width: 678, height: 466, coarsePointer: true }));
  assert.equal(closedLandscapePwa.mode, "closed-landscape");

  const openVerticalSafari = detectDuoGeometry(baseEnv({ width: 669, height: 867, coarsePointer: true }));
  assert.equal(openVerticalSafari.mode, "open-vertical");
  assert.equal(openVerticalSafari.singlePane, false);
  assert.equal(openVerticalSafari.dualPane, false);
  assert.equal(openVerticalSafari.drawerTree, true);

  const openVerticalPwa = detectDuoGeometry(baseEnv({ width: 626, height: 890, coarsePointer: true }));
  assert.equal(openVerticalPwa.mode, "open-vertical");

  const openHorizontalSafari = detectDuoGeometry(baseEnv({ width: 951, height: 620, coarsePointer: true }));
  assert.equal(openHorizontalSafari.mode, "open-horizontal");
  assert.equal(openHorizontalSafari.singlePane, false);
  assert.equal(openHorizontalSafari.dualPane, true);
  assert.equal(openHorizontalSafari.drawerTree, true);

  const openHorizontalPwa = detectDuoGeometry(baseEnv({ width: 890, height: 626, coarsePointer: true }));
  assert.equal(openHorizontalPwa.mode, "open-horizontal");
});

test("native Viewport Segments and Device Posture APIs upgrade to folded Book and L-Mode", () => {
  const book = detectDuoGeometry(baseEnv({
    width: 951,
    height: 620,
    coarsePointer: true,
    posture: "folded",
    horizontalSegments: 2,
    segments: [
      { left: 0, top: 0, width: 464, height: 620 },
      { left: 487, top: 0, width: 464, height: 620 },
    ],
  }));
  assert.equal(book.mode, "folded-book");
  assert.equal(book.posture, "folded");
  assert.equal(book.foldAxis, "vertical");
  assert.equal(book.hingePx, 23);
  assert.equal(book.dualPane, true);
  assert.equal(book.singlePane, false);
  assert.equal(book.drawerTree, true);

  const lMode = detectDuoGeometry(baseEnv({
    width: 669,
    height: 867,
    coarsePointer: true,
    posture: "folded",
    verticalSegments: 2,
    segments: [
      { left: 0, top: 0, width: 669, height: 424 },
      { left: 0, top: 444, width: 669, height: 423 },
    ],
  }));
  assert.equal(lMode.mode, "folded-l");
  assert.equal(lMode.posture, "folded");
  assert.equal(lMode.foldAxis, "horizontal");
  assert.equal(lMode.hingePx, 20);
  assert.equal(lMode.dualPane, true);
  assert.equal(lMode.drawerTree, true);

  const postureOnlyLandscape = detectDuoGeometry(baseEnv({
    width: 890,
    height: 626,
    posture: "folded",
  }));
  assert.equal(postureOnlyLandscape.mode, "folded-book");
  assert.equal(postureOnlyLandscape.source, "posture");

  const postureOnlyPortrait = detectDuoGeometry(baseEnv({
    width: 626,
    height: 890,
    posture: "folded",
  }));
  assert.equal(postureOnlyPortrait.mode, "folded-l");
  assert.equal(postureOnlyPortrait.source, "posture");
});

test("URL overrides and user preferences take priority over hardware sensors", () => {
  const pinnedNone = detectDuoGeometry(baseEnv({
    width: 382,
    height: 618,
    coarsePointer: true,
    preference: "none",
  }));
  assert.equal(pinnedNone.mode, "none");
  assert.equal(pinnedNone.source, "override");
  assert.equal(duoStatusSummary(pinnedNone, "none"), "Forced standard layout");

  const urlOverPref = detectDuoGeometry(baseEnv({
    width: 1280,
    height: 800,
    preference: "open-vertical",
    urlOverride: "folded-l",
  }));
  assert.equal(urlOverPref.mode, "folded-l");
  assert.equal(urlOverPref.source, "override");
  assert.match(duoStatusSummary(urlOverPref, "open-vertical"), /Pinned: Folded · L-Mode/);
});

test("parseDuoRailParam parses valid rail overrides and ignores auto/invalid values", () => {
  assert.equal(parseDuoRailParam("?duoRail=right"), "right");
  assert.equal(parseDuoRailParam("?duo=closed-portrait&duoRail=left"), "left");
  assert.equal(parseDuoRailParam("?duoRail=none"), "none");
  assert.equal(parseDuoRailParam("?duoRail=auto"), null);
  assert.equal(parseDuoRailParam("?duoRail=top"), null);
  assert.equal(parseDuoRailParam(""), null);
});

test("front cover rail adapts asymmetrically across standalone PWA, Safari full-bleed, Safari constrained, and rotation", () => {
  const safariConstrained = detectDuoGeometry(baseEnv({
    width: 382,
    height: 618,
    coarsePointer: true,
    safeArea: { top: 0, right: 0, bottom: 34, left: 0 },
  }));
  assert.equal(safariConstrained.coverRail, "none");
  assert.equal(safariConstrained.coverRailWidth, 0);

  const pwaPortrait = detectDuoGeometry(baseEnv({
    width: 466,
    height: 678,
    coarsePointer: true,
    standalone: true,
    safeArea: { top: 0, right: 84, bottom: 34, left: 0 },
  }));
  assert.equal(pwaPortrait.coverRail, "right");
  assert.equal(pwaPortrait.coverRailWidth, 84);
  assert.equal(pwaPortrait.coverRailTopClear, 188);
  assert.equal(pwaPortrait.coverRailBottomClear, 44);

  const browserFullBleed = detectDuoGeometry(baseEnv({
    width: 466,
    height: 678,
    coarsePointer: true,
    standalone: false,
    safeArea: { top: 0, right: 84, bottom: 34, left: 0 },
  }));
  assert.equal(browserFullBleed.coverRail, "right");
  assert.equal(browserFullBleed.coverRailBottomClear, 152);

  const leftAsymmetric = detectDuoGeometry(baseEnv({
    width: 466,
    height: 678,
    coarsePointer: true,
    standalone: true,
    safeArea: { top: 0, right: 0, bottom: 34, left: 84 },
  }));
  assert.equal(leftAsymmetric.coverRail, "left");
  assert.equal(leftAsymmetric.coverRailWidth, 84);

  const pwaLandscape = detectDuoGeometry(baseEnv({
    width: 678,
    height: 466,
    coarsePointer: true,
    standalone: true,
    safeArea: { top: 0, right: 84, bottom: 21, left: 0 },
  }));
  assert.equal(pwaLandscape.coverRail, "right");
  assert.equal(pwaLandscape.coverRailTopClear, 132);
  assert.equal(pwaLandscape.coverRailBottomClear, 29);

  const safariLandscape = detectDuoGeometry(baseEnv({
    width: 594,
    height: 406,
    coarsePointer: true,
    safeArea: { top: 0, right: 0, bottom: 21, left: 0 },
  }));
  assert.equal(safariLandscape.coverRail, "none");

  const railOverrideNone = detectDuoGeometry(baseEnv({
    width: 466,
    height: 678,
    coarsePointer: true,
    standalone: true,
    urlRailOverride: "none",
  }));
  assert.equal(railOverrideNone.coverRail, "none");

  const standardPhone = detectDuoGeometry(baseEnv({
    width: 393,
    height: 852,
    coarsePointer: true,
  }));
  assert.equal(standardPhone.coverRail, "none");

  const splitViewHalf = detectDuoGeometry(baseEnv({
    width: 464,
    height: 620,
    coarsePointer: true,
    safeArea: { top: 0, right: 0, bottom: 21, left: 0 },
    screenWidth: 951,
    screenHeight: 669,
  }));
  assert.equal(splitViewHalf.coverRail, "none");

  const splitViewDefaultScreen = detectDuoGeometry(baseEnv({
    width: 464,
    height: 620,
    coarsePointer: true,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
  }));
  assert.equal(splitViewDefaultScreen.coverRail, "none");

  const invertedPortrait = detectDuoGeometry(baseEnv({
    width: 466,
    height: 678,
    coarsePointer: true,
    standalone: true,
    safeArea: { top: 0, right: 0, bottom: 34, left: 84 },
    orientationAngle: 180,
  }));
  assert.equal(invertedPortrait.coverRail, "left");
  assert.equal(invertedPortrait.coverRailTopClear, 44);
  assert.equal(invertedPortrait.coverRailBottomClear, 188);

  const clockwiseLandscape = detectDuoGeometry(baseEnv({
    width: 678,
    height: 466,
    coarsePointer: true,
    standalone: true,
    safeArea: { top: 0, right: 84, bottom: 16, left: 0 },
    orientationAngle: 270,
  }));
  assert.equal(clockwiseLandscape.coverRail, "right");
  assert.equal(clockwiseLandscape.coverRailTopClear, 24);
  assert.equal(clockwiseLandscape.coverRailBottomClear, 132);
});
