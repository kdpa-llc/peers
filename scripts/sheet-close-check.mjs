/** Phone close faults from LAYOUT.md C14.4 and C15.3, shared by the probe and the journey. */
import assert from "node:assert/strict";

export const phoneOptions = {
  viewport: { width: 393, height: 852 },
  isMobile: true,
  hasTouch: true,
  colorScheme: "light",
  serviceWorkers: "block",
};
export const coverOptions = { ...phoneOptions, viewport: { width: 466, height: 678 } };

// The upright cover with a rail uses a capture palette and a full chat screen.
// Its no-rail form is the upright cover that has both animated sheets.
const coverSheetQuery = "/?duo=closed-portrait&duoRail=none";

export const sheets = [
  {
    name: "New",
    pane: ".new-sheet",
    veil: ".new-sheet-scrim",
    input: ".new-sheet-input",
    opener: ".tabbar .tab-new",
    tap: ".tabbar .tab-item",
    compact: "is-compact",
    close: ".new-sheet-close",
    hash: "#/today",
  },
  {
    name: "Chat",
    pane: ".bot-pane",
    veil: ".chat-scrim",
    input: ".bot-pane .composer textarea",
    opener: ".dock:not(.hidden) .field",
    tap: ".dock:not(.hidden) .field",
    compact: "kb-tight",
    close: '.bot-pane [aria-label="Close chat"]',
    hash: "#/p/Projects/Website%20Relaunch/Launch%20plan.md",
  },
];

const cases = [
  "keyboard down", "compact", "height change", "hidden and shown",
  "motion removed", "twice", "reopen", "stalled motion",
];

export async function openCloseTestSheet(page, baseUrl, sheet, variant) {
  const path = variant === "cover" ? coverSheetQuery : variant === "side" ? "/?duo=closed-landscape" : "/";
  await page.goto(baseUrl + path + sheet.hash);
  if (variant === "cover") {
    await page.locator('#app[data-duo-mode="closed-portrait"][data-duo-rail="none"]').waitFor();
  }
  const opener = page.locator(sheet.opener);
  await opener.tap();
  await page.locator(sheet.input).waitFor();
  await page.waitForFunction(({ pane, veil }) => [pane, veil].every((selector) =>
    document.querySelector(selector)?.getAnimations().every((a) => a.playState !== "running")), sheet);
}

async function runCase(page, baseUrl, sheet, fault, { reopenAt = 80, variant } = {}) {
  await openCloseTestSheet(page, baseUrl, sheet, variant);
  await page.locator(sheet.input).fill("  close check draft  ");
  const result = await page.evaluate(async ({ sheet, fault, reopenAt, variant }) => {
    const pane = document.querySelector(sheet.pane);
    const veil = document.querySelector(sheet.veil);
    const input = document.querySelector(sheet.input);
    const vv = window.visualViewport;
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const setRoom = (height) => {
      Object.defineProperty(vv, "height", { configurable: true, value: height });
      vv.dispatchEvent(new Event("resize"));
    };
    if (fault === "keyboard down") setRoom(Math.round(innerHeight * 0.42));
    if (fault === "compact") setRoom(190);
    const wasCompact = pane.classList.contains(sheet.compact);
    const initialHeight = pane.offsetHeight;
    const lost = (event) => {
      if (event.target === pane || event.target === veil) event.stopImmediatePropagation();
    };
    for (const type of ["transitionend", "transitioncancel"]) {
      document.addEventListener(type, lost, true);
    }
    const setHidden = (hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const close = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const drag = () => {
      const handle = pane.querySelector(fault === "drag header"
        ? ".new-sheet-head, .bot-head"
        : ".sheet-handle, .new-sheet-handle");
      const y = handle.getBoundingClientRect().top + 4;
      const pointer = { pointerId: 1, pointerType: "touch", bubbles: true };
      handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientY: y }));
      const endY = y + pane.offsetHeight * (fault === "drag off screen" ? 1.1 : 0.5);
      window.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientY: endY }));
      window.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientY: endY }));
    };
    if (fault === "reopen on finish") {
      const { showChat, store } = await import("/web/state.ts");
      const set = store.set;
      store.set = function (patch) {
        set.call(this, patch);
        if (patch?.screen === "page") {
          store.set = set;
          // Reopen before the close's queued store subscribers have run.
          showChat();
        }
      };
    }
    const begun = performance.now();
    if (fault.startsWith("drag")) drag();
    else if (fault === "close button") pane.querySelector(sheet.close).click();
    else if (fault === "tap veil") veil.click();
    else close();
    const started = pane.classList.contains("sheet-out") || fault === "drag off screen";
    if (fault === "twice") {
      close();
      veil.click();
    }
    if (fault === "height change") {
      pane.style.height = "190px";
      pane.style.maxHeight = "190px";
    }
    if (fault === "stalled motion" || (variant === "cover" && fault !== "drag off screen")) {
      const stalled = [pane, veil].flatMap((part) => part.getAnimations());
      if (!stalled.length) throw new Error("Expected a running exit to pause");
      for (const animation of stalled) animation.pause();
    }
    if (fault === "stalled motion") {
      // An early event must not cut the motion short or leave the close hanging.
      document.removeEventListener("transitionend", lost, true);
      pane.dispatchEvent(new TransitionEvent("transitionend", { propertyName: "transform", bubbles: true }));
      document.addEventListener("transitionend", lost, true);
    }
    if (fault === "keyboard down") {
      await pause(35);
      input.blur();
      setRoom(window.innerHeight);
    }
    if (fault === "hidden and shown") {
      setHidden(true);
      await pause(70);
      setHidden(false);
    }
    if (fault === "motion removed") {
      await pause(35);
      pane.style.transition = "none";
      veil.style.transition = "none";
    }
    const changedHeight = pane.offsetHeight !== initialHeight;
    let kept = null;
    let selectedAgent = null;
    if (fault === "reopen" || fault === "agent swap" || fault === "reopen on finish") {
      if (fault !== "reopen on finish" && reopenAt) await pause(reopenAt);
      // Invoke the real opening control while its background is inert.
      if (fault === "agent swap") {
        const { selectBot, showChat, store } = await import("/web/state.ts");
        const { bots, botId } = store.get();
        const other = bots.find((bot) => bot.id !== botId && !bot.archived);
        selectBot(other.id);
        showChat();
        selectedAgent = other.name;
      } else if (fault === "reopen") {
        document.querySelector(sheet.opener).click();
      }
      await pause(Math.max(0, 550 - (performance.now() - begun)));
      kept = pane.isConnected && pane.getAttribute("aria-modal") === "true"
        && !pane.classList.contains("sheet-out")
        && (selectedAgent
          ? pane.getAttribute("aria-label") === `Chat with ${selectedAgent}`
          : input.value === "  close check draft  ");
      // The final close must still release the page.
      delete vv.height;
      getComputedStyle(pane).transform;
      close();
    }
    const closeTime = kept === null ? begun : performance.now();
    const isGone = () => sheet.name === "New"
      ? !pane.isConnected && !veil.isConnected
      : !pane.hasAttribute("aria-modal") && getComputedStyle(veil).display === "none";
    let gone = false;
    do {
      gone = isGone();
      if (!gone) await pause(10);
    } while (!gone && performance.now() - closeTime < 1000);
    const ms = Math.round(performance.now() - closeTime);
    delete vv.height;
    vv.dispatchEvent(new Event("resize"));
    // Chat returns focus in a microtask once the dock is back after the keyboard.
    await Promise.resolve();
    const focus = document.activeElement === document.querySelector(sheet.opener);
    const tapTarget = document.querySelector(sheet.tap);
    if (tapTarget) tapTarget.addEventListener("click", () => { document.body.dataset.closeTap = "yes"; }, { once: true });
    const tapRect = tapTarget?.getBoundingClientRect();
    return {
      gone, focus, kept, started, wasCompact, changedHeight,
      ms,
      point: tapRect && { x: tapRect.x + tapRect.width / 2, y: tapRect.y + tapRect.height / 2 },
    };
  }, { sheet, fault, reopenAt, variant });
  if (result.point) await page.touchscreen.tap(result.point.x, result.point.y);
  const tap = await page.locator("body").getAttribute("data-close-tap") === "yes";
  let draft;
  if (result.gone && tap && fault === "stalled motion") {
    if (sheet.name === "New") await page.locator(sheet.opener).tap();
    draft = await page.locator(sheet.input).inputValue() === "  close check draft  ";
  }
  const { point, ...values } = result;
  return { sheet: sheet.name, fault, ...values, tap, draft };
}

export async function checkPhoneSheetCloses(context, baseUrl, { observe, select, sweep = false, variant, watchPage } = {}) {
  for (const sheet of sheets) {
    if (select && select !== sheet.name) continue;
    const faults = sweep
      ? (sheet.name === "Chat" ? ["reopen", "agent swap"] : ["reopen"])
      : variant === "cover"
        ? ["close button", "Escape", "tap veil", "drag", "drag header", "drag off screen"]
        : [...cases, ...(sheet.name === "Chat" ? ["agent swap", "reopen on finish"] : []),
          ...(variant ? [] : ["drag", "drag off screen"])];
    for (const fault of faults) {
      for (const reopenAt of sweep ? Array.from({ length: 18 }, (_, i) => i * 20) : [80]) {
        // Use a fresh document for each injection, including when the sheet is left stuck.
        const page = await context.newPage();
        watchPage?.(page);
        let result;
        try {
          result = await runCase(page, baseUrl, sheet, fault, { reopenAt, variant });
        } finally {
          await page.close();
        }
        const label = [sheet.name, fault, sweep && reopenAt + " ms", variant].filter(Boolean).join(" / ");
        if (observe) observe(label, result);
        else {
          assert(result.started, label + ": close never started");
          if (fault === "compact") assert(result.wasCompact, label + ": compact form was never shown");
          if (fault === "keyboard down" || fault === "height change") assert(result.changedHeight, label + ": height never changed");
          if (result.kept !== null) assert(result.kept, label + ": reopen or its draft was lost");
          if (fault === "stalled motion" && result.gone && result.tap) {
            assert(result.draft && result.ms >= 350, label + ": draft lost or fallback cut the motion short");
          }
          assert(result.gone && result.ms <= 1000 && result.tap && result.focus,
            label + `: after ${result.ms} ms, sheet gone=${result.gone}, tap taken=${result.tap}, focus returned=${result.focus}`);
        }
      }
    }
  }
}

/** C15.3: refreshing during a close works whether or not the chat follows a new owner. */
export async function checkChatRefreshCloses(context, baseUrl, { variant, observe, watchPage } = {}) {
  const sheet = sheets[1];
  const runs = [
    ...[0, null].map((eventAt) => ({ eventAt, ownerChanges: true })),
    ...[0, 60, 120, 200, 300, null].map((eventAt) => ({ eventAt, ownerChanges: false })),
  ];
  for (const { eventAt, ownerChanges } of runs) {
    const label = (variant === "cover" ? "upright cover" : "phone")
      + (ownerChanges ? " / owner changes during close" : " / other agent during close")
      + (eventAt === null ? " / resume" : ` / file.changed at ${eventAt} ms`);
    const page = await context.newPage();
    watchPage?.(page);
    try {
      await page.addInitScript(() => {
        const BrowserEventSource = window.EventSource;
        window.EventSource = class extends BrowserEventSource {
          constructor(url, options) {
            super(url, options);
            if (url === "/api/events") window.sheetTestEvents = this;
          }
        };
      });
      await openCloseTestSheet(page, baseUrl, sheet, variant);
      const { file, owner, other } = await page.evaluate(async (ownerChanges) => {
        const { newConversation, selectBot, showChat, store } = await import("/web/state.ts");
        const { page, bots, botId, pinned } = store.get();
        if (!page || pinned || botId !== page.owner) throw new Error("Expected an unpinned chat with the page owner");
        const owner = bots.find((bot) => bot.id === page.owner);
        const other = bots.find((bot) => !bot.archived && bot.id !== page.owner);
        if (!ownerChanges) {
          selectBot(other.id);
          newConversation();
          showChat();
        }
        return { file: page, owner, other };
      }, ownerChanges);
      if (!ownerChanges) await page.getByRole("dialog", { name: `Chat with ${other.name}` }).waitFor();
      const refreshed = ownerChanges ? { ...file, owner: other.id } : { ...file, hash: file.hash + "-refreshed" };
      await page.route((url) => url.pathname === "/api/file" && url.searchParams.get("path") === file.path,
        (route) => route.fulfill({ json: refreshed }));
      const result = await page.evaluate(async ({ sheet, eventAt, refreshed }) => {
        const { store } = await import("/web/state.ts");
        const pane = document.querySelector(sheet.pane);
        const veil = document.querySelector(sheet.veil);
        const revision = store.get().pageChatOpenRevision;
        let refreshedDuringClose = false;
        let selectedDuringRefresh;
        const stop = store.on(["page"], (s) => {
          if (s.page?.owner !== refreshed.owner || s.page?.hash !== refreshed.hash) return;
          refreshedDuringClose = s.screen === "chat" && s.pageChatOpenRevision === revision;
          selectedDuringRefresh = s.botId;
        });
        for (const part of [pane, veil]) {
          // Leave room for the live event's 120 ms debounce before the close deadline.
          part.style.setProperty("--sheet-exit", "750ms");
        }
        for (const type of ["transitionend", "transitioncancel"]) {
          document.addEventListener(type, (event) => {
            if (event.target === pane || event.target === veil) event.stopImmediatePropagation();
          }, true);
        }
        const begun = performance.now();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        const started = pane.classList.contains("sheet-out");
        const motions = [pane, veil].flatMap((part) => part.getAnimations());
        if (!motions.length) throw new Error("Expected an animated sheet exit");
        for (const motion of motions) {
          motion.pause();
          motion.currentTime = eventAt ?? 100;
        }
        if (eventAt === null) {
          Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
          document.dispatchEvent(new Event("visibilitychange"));
        } else {
          window.sheetTestEvents.dispatchEvent(new MessageEvent("file.changed", {
            data: JSON.stringify({ paths: [refreshed.path] }),
          }));
        }
        const gone = () => store.get().screen === "page" && !pane.hasAttribute("aria-modal")
          && getComputedStyle(veil).display === "none";
        while (!gone() && performance.now() - begun < 1000) await new Promise(requestAnimationFrame);
        stop();
        const target = document.querySelector(sheet.opener);
        const focus = document.activeElement === target;
        const pageFree = !document.querySelector(".page-pane").closest("[inert]");
        const finalAgent = store.get().botId;
        return { started, refreshedDuringClose, selectedDuringRefresh, finalAgent, gone: gone(), focus, pageFree,
          ms: Math.round(performance.now() - begun) };
      }, { sheet, eventAt, refreshed: { path: file.path, hash: refreshed.hash, owner: refreshed.owner } });
      // Tap the dock like the owner would and check the newly requested chat.
      let tap = false;
      if (result.gone && result.pageFree) {
        await page.locator(sheet.opener).tap({ timeout: 1000 });
        const dockOwner = ownerChanges ? other : owner;
        await page.getByRole("dialog", { name: `Chat with ${dockOwner.name}` }).waitFor({ timeout: 1000 });
        tap = true;
      }
      observe?.(label, { ...result, tap });
      assert(result.started && result.refreshedDuringClose, label + ": page did not refresh during the close");
      assert(result.selectedDuringRefresh === other.id && result.finalAgent === other.id,
        label + (ownerChanges ? ": chat did not follow the new owner during the close" : ": refresh changed the agent during the close"));
      assert(result.gone && result.focus && result.pageFree && result.ms <= 1000 && tap,
        label + `: sheet gone=${result.gone}, page free=${result.pageFree}, focus returned=${result.focus}, tap taken=${tap} after ${result.ms} ms`);
    } finally {
      await page.close();
    }
  }
}

/** The rail owns New and Back on the 466 by 678 cover. These controls dismiss without an exit motion. */
async function checkCoverRail(context, baseUrl, { observe, watchPage }) {
  const page = await context.newPage();
  watchPage?.(page);
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    });
    const query = "/?duo=closed-portrait&duoRail=right";
    await page.goto(baseUrl + query + "#/today");
    await page.locator('#app[data-duo-mode="closed-portrait"][data-duo-rail="right"][data-duo-standalone="1"]').waitFor();
    const capture = page.locator('.duo-rail-actions [aria-label="New"]');
    const palette = page.locator(".palette.command-bar");
    const scrim = page.locator("body > .scrim");
    for (const how of ["New toggle", "Escape", "tap veil"]) {
      await capture.tap();
      await palette.waitFor();
      if (how === "New toggle") await capture.tap();
      else if (how === "Escape") await page.keyboard.press("Escape");
      else await scrim.evaluate((veil) => veil.click());
      await palette.waitFor({ state: "detached", timeout: 1000 });
      await scrim.waitFor({ state: "detached", timeout: 1000 });
      observe?.("upright rail / Capture / " + how, { gone: true });
    }
    await page.goto(baseUrl + query + sheets[1].hash);
    const ask = page.locator(".duo-rail-ask");
    const chat = page.locator('.bot-pane[aria-modal="true"]');
    await ask.tap();
    for (const how of ["Back to the page", "Escape"]) {
      await chat.waitFor();
      assert(await page.locator(".chat-scrim").isHidden(), "upright rail chat has no veil");
      if (how === "Escape") await page.keyboard.press("Escape");
      else await page.getByRole("button", { name: how, exact: true }).tap();
      await chat.waitFor({ state: "detached", timeout: 1000 });
      const pageFree = await page.locator(".page-pane").evaluate((pane) => !pane.closest("[inert]"));
      assert(pageFree, "upright rail chat releases the page");
      await ask.tap({ timeout: 1000 });
      await chat.waitFor({ timeout: 1000 });
      observe?.("upright rail / Chat / " + how, { gone: true, pageFree, tap: true });
    }
  } finally {
    await page.close();
  }
}

export async function checkSheetJourney(browser, baseUrl, { storageState, observe, watchPage, onlyCover, onlyRefresh } = {}) {
  for (const variant of onlyCover ? ["cover"] : [undefined, "cover"]) {
    const context = await browser.newContext({ ...(variant ? coverOptions : phoneOptions), storageState });
    try {
      if (!onlyRefresh) {
        await checkPhoneSheetCloses(context, baseUrl, { variant, observe, watchPage });
        if (variant) await checkCoverRail(context, baseUrl, { observe, watchPage });
        else {
          const page = await context.newPage();
          watchPage?.(page);
          await checkOtherMotionCleanups(page, baseUrl);
        }
      }
      await checkChatRefreshCloses(context, baseUrl, { variant, observe, watchPage });
    } finally {
      await context.close();
    }
  }
}

/** C14.4 audit: pause the other cleanups that used to wait for motion without a limit. */
export async function checkOtherMotionCleanups(page, baseUrl, select) {
  await page.setViewportSize({ width: 1000, height: 750 });
  const expectCleanup = (selector, name, timeout) =>
    page.waitForSelector(selector, { state: "detached", timeout }).catch(() => {
      throw new Error(name + ": remained after " + timeout + " ms with motion stalled");
    });
  await page.goto(baseUrl + sheets[1].hash);
  await page.waitForSelector(".page-body [data-line]");
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const motion = animate.apply(this, args);
      if (this.matches(".ar-covering")) motion.pause();
      return motion;
    };
    const getAnimations = Element.prototype.getAnimations;
    Element.prototype.getAnimations = function (...args) {
      const motions = getAnimations.apply(this, args);
      if (this.matches(".toast.out, .flash")) motions.forEach((motion) => motion.pause());
      return motions;
    };
    // The older flash path never asks for its animation and must stall too.
    document.addEventListener("animationstart", (event) => {
      if (event.animationName === "line-flash") event.target.getAnimations();
    }, true);
  });
  if (!select || select === "rail") {
    await page.locator(".app-rail .ar-toggle").click();
    await page.waitForSelector("#app.panel-peek");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".app-rail.ar-covering", { state: "attached" });
    await expectCleanup(".app-rail.ar-covering", "sidebar cover", 600);
  }
  if (!select || select === "toast") {
    await page.evaluate(async () => {
      const { showToast } = await import("/web/ui/common.ts");
      showToast("First close check");
    });
    await page.waitForFunction(() => document.querySelector(".toast")?.getAnimations().every((motion) => motion.playState !== "running"));
    await page.evaluate(async () => {
      const { showToast } = await import("/web/ui/common.ts");
      showToast("Second close check");
    });
    await page.waitForSelector(".toast.out", { state: "attached" });
    await expectCleanup(".toast.out", "toast", 600);
  }
  if (!select || select === "flash") {
    await page.evaluate(async () => {
      const { scrollToLine } = await import("/web/ui/page.ts");
      const { store } = await import("/web/state.ts");
      const target = document.querySelector(".page-body [data-line]");
      scrollToLine(store.get().page.path, Number(target.dataset.line.split("-")[0]));
    });
    await page.waitForSelector(".page-body .flash", { state: "attached" });
    await expectCleanup(".page-body .flash", "line highlight", 1800);
  }
}
