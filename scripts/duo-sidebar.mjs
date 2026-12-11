// Shared assertions for LAYOUT §17.5. Each selector counts even hidden duplicates.
export const openDuoSidebars = [
  { mode: "open-vertical", width: 669, height: 867, peek: 300 },
  { mode: "open-horizontal", width: 951, height: 620, peek: 280 },
  { mode: "folded-book", width: 951, height: 620, peek: 320, fold: 464 },
];

export async function assertSidebarContents(page, form, label, ok) {
  const actual = await page.evaluate(() => {
    const rail = document.querySelector("nav.app-rail");
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible";
    const selectors = [
      '[data-nav="home"], .nav-home, .tab-home',
      '[data-nav="tasks"], .nav-tasks, .tab-tasks',
      '[data-nav="search"], .search-btn, .tab-search',
      '.ar-settings, .side-settings-btn, .tab-settings',
      '.ar-toggle, .tree-collapse-btn',
    ];
    return {
      counts: selectors.map((s) => document.querySelectorAll(s).length),
      drawers: document.querySelectorAll("aside.tree-pane").length,
      pins: rail.querySelectorAll(".tree-pin-btn").length,
      names: [...rail.querySelectorAll(".ar-head > button")].filter(visible).length,
      demo: Boolean(rail.querySelector(".demo-pill:not(.hidden)")),
      switcher: [...rail.querySelectorAll(".side-switch button")].filter(visible).map((el) => el.textContent),
      faces: [...rail.querySelectorAll(".ar-face")].filter(visible).length,
      more: [...rail.querySelectorAll(".ar-more")].filter(visible).length,
      rows: [...rail.querySelectorAll(".agent-main, .tree-row")].filter(visible).length,
      expanded: rail.querySelector(".ar-toggle").getAttribute("aria-expanded"),
      inbox: [...rail.querySelectorAll('[data-nav="inbox"]')].filter(visible).length,
      inboxAvailable: !rail.querySelector('[data-nav="inbox"]').classList.contains("hidden"),
    };
  });
  const wide = form !== "narrow";
  const content = wide
    ? actual.rows > 0 && actual.faces === 0 && actual.more === 0
      && actual.names === (actual.demo ? 3 : 2) && actual.switcher.join(",") === "Agents,Files"
    : actual.rows === 0 && actual.faces > 0 && actual.names === 1 && actual.switcher.length === 0;
  ok(actual.counts.every((n) => n === 1) && actual.drawers === 0 && actual.pins === 0 && actual.expanded === String(wide)
    && actual.inbox === Number(wide && actual.inboxAvailable) && content,
    `${label} ${form} contains one sidebar with the right controls: ${JSON.stringify(actual)}`);
}

export async function sidebarBoxes(page, activateToggle) {
  const measure = (watchToggle) => {
    const app = document.querySelector("#app");
    const rail = app.querySelector(".app-rail");
    const box = (el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    };
    const read = () => {
      const veil = getComputedStyle(app, "::after");
      return {
        rail: box(rail),
        canvas: box(app.querySelector(".page-pane")),
        safeLeft: parseFloat(getComputedStyle(rail).paddingLeft),
        icons: Object.fromEntries([
          ".ar-mark", '[data-nav="home"] > svg', '[data-nav="tasks"] > svg', '[data-nav="search"] > svg',
          ".ar-toggle", ".ar-sep", ".ar-settings > svg",
          '[data-nav="home"] .ar-count:not(.hidden)', '[data-nav="tasks"] .ar-count:not(.hidden)',
        ].flatMap((selector) => {
          const el = rail.querySelector(selector);
          return el ? [[selector, box(el)]] : [];
        })),
        faceCenters: [...rail.querySelectorAll(".ar-face > .crew, .agent-main > .crew")]
          .filter((el) => el.getClientRects().length > 0).map((el) => {
            const { x, width } = box(el);
            return x + width / 2;
          }),
        scrim: veil.content === "none" ? null : {
          x: parseFloat(veil.left), right: innerWidth - parseFloat(veil.right),
          top: parseFloat(veil.top), bottom: innerHeight - parseFloat(veil.bottom), color: veil.backgroundColor,
        },
      };
    };
    if (!watchToggle) return read();
    const toggle = rail.querySelector(".ar-toggle");
    let before;
    // Capture both forms in one click dispatch so a demo request cannot change
    // a badge's text between readings. The store flushes in a microtask.
    const result = new Promise((resolve) => {
      toggle.addEventListener("click", () => { before = read(); }, { capture: true, once: true });
      toggle.addEventListener("click", () => queueMicrotask(() => resolve({ before, after: read() })), { once: true });
    });
    return { result };
  };

  if (!activateToggle) return page.evaluate(measure, false);
  const pending = await page.evaluateHandle(measure, true);
  try {
    await activateToggle();
    return await pending.evaluate(({ result }) => result);
  } finally {
    await pending.dispose();
  }
}

export function assertPeekBox(before, after, { width, peek, fold }, label, ok) {
  const expected = Math.min(peek + after.safeLeft, fold ? fold - 14 : width - 16);
  ok(after.rail.x === before.rail.x && after.rail.y === before.rail.y
    && after.rail.height === before.rail.height && after.rail.width === expected
    && JSON.stringify(after.canvas) === JSON.stringify(before.canvas),
  `${label} peek starts at the rail with width ${expected} and leaves the canvas in place: ${JSON.stringify({before, after})}`);
  ok(after.scrim?.x === after.rail.x + after.rail.width && after.scrim.right === (fold ?? width)
    && after.scrim.top === 0 && after.scrim.bottom >= after.rail.y + after.rail.height
    && after.scrim.color !== "rgba(0, 0, 0, 0)",
  `${label} scrim covers only the area to the right of the peek: ${JSON.stringify(after.scrim)}`);
}


export function assertSharedSidebarBoxes(before, after, label, ok) {
  ok(JSON.stringify(before.icons) === JSON.stringify(after.icons),
  `${label} shared controls keep their boxes: ${JSON.stringify({ narrow: before.icons, wide: after.icons })}`);
  ok(before.faceCenters.length > 0 && after.faceCenters.length > 0
    && after.faceCenters.every((x) => x === before.faceCenters[0]),
  `${label} characters keep the rail's centre: ${JSON.stringify({ narrow: before.faceCenters, wide: after.faceCenters })}`);
}

export async function openDuoSidebarHome(ctx, baseUrl, { mode, width, height, fold }) {
  await ctx.addInitScript(({ width, height, fold }) => {
    localStorage.setItem("peers.sideView", "agents");
    localStorage.setItem("peers.expanded", JSON.stringify({ "Projects/Website Relaunch": true }));
    if (fold) {
      const right = width - fold;
      Object.defineProperty(window, "viewport", { value: { segments: [
        { left: 0, right: fold, top: 0, bottom: height, width: fold, height },
        { left: right, right: width, top: 0, bottom: height, width: fold, height },
      ] } });
    }
  }, { width, height, fold });
  const page = await ctx.newPage();
  await page.goto(`${baseUrl}/?duo=${mode}#/today`);
  await page.waitForSelector(".ar-face");
  return page;
}

export async function checkDuoSidebarJourney(page, config, ok) {
  const { mode, width, fold } = config;
  const rail = page.locator(".app-rail");
  const toggle = rail.locator(".ar-toggle");
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  const box = await toggle.boundingBox();
  const tapTeam = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  const expanded = (open) => page.waitForSelector(`.ar-toggle[aria-expanded="${open}"]`);
  const focus = () => page.waitForFunction(() => document.activeElement?.matches(".ar-toggle"));

  await assertSidebarContents(page, "narrow", mode, ok);
  const { before: narrow, after: peek } = await sidebarBoxes(page, tapTeam);
  await expanded(true);
  await focus();
  await assertSidebarContents(page, "wide", mode, ok);
  const still = await rail.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) =>
    a.effect?.getKeyframes().some((f) => f.clipPath) || a.animationName === "sidebar-list-enter").length);
  ok(still === 0, `${mode} sidebar opens in one step with reduced motion`);
  assertPeekBox(narrow, peek, config, mode, ok);
  assertSharedSidebarBoxes(narrow, peek, mode, ok);
  await tapTeam();
  await expanded(false);
  await focus();

  await page.keyboard.press(`${mod}+b`);
  await expanded(true);
  await rail.getByRole("tab", { name: "Agents" }).focus();
  await page.keyboard.press("Escape");
  await expanded(false);
  await focus();
  await page.keyboard.press(`${mod}+Backslash`);
  await expanded(true);

  for (const trigger of [rail.locator(".vault-btn"), rail.locator(".agent-row .row-more").first()]) {
    await trigger.tap();
    const menu = page.locator('.menu[role="menu"]');
    await menu.waitFor();
    const m = await menu.boundingBox();
    ok(m.x >= 8 && m.x + m.width <= (fold ?? width) - 8 + 0.5
      && m.y >= 8 && m.y + m.height <= config.height - 8 + 0.5,
    `${mode} sidebar menu stays in its area: ${JSON.stringify(m)}`);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await expanded(true);
  }
  await page.touchscreen.tap((peek.scrim.x + peek.scrim.right) / 2, config.height / 2);
  await expanded(false);
  await focus();

  await tapTeam();
  await expanded(true);
  const inbox = rail.locator('[data-nav="inbox"]');
  if (await inbox.isVisible()) {
    await inbox.tap();
    ok(await rail.getByRole("tab", { name: "Files" }).getAttribute("aria-selected") === "true",
      `${mode} Inbox opens Files`);
  } else {
    await rail.getByRole("tab", { name: "Files" }).tap();
  }
  await rail.locator('.tree-row[data-path="Projects/Website Relaunch/Launch plan.md"]').tap();
  await page.waitForFunction(() => decodeURI(location.hash).endsWith("Launch plan.md"));
  await page.waitForSelector(".page-pane .page-body");
  await expanded(false);

  // Read the animation in the same frame that changes form.
  const reducedMotion = await page.evaluateHandle(() => matchMedia("(prefers-reduced-motion: reduce)"));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction((query) => !query.matches, reducedMotion);
  const motion = () => page.evaluate(async () => {
    const rail = document.querySelector(".app-rail");
    rail.querySelector(".ar-toggle").click();
    await Promise.resolve(); // The store flushes in a microtask.
    const animation = rail.getAnimations().find((a) => a.effect.getKeyframes().some((f) => f.clipPath));
    return animation ? {
      duration: animation.effect.getTiming().duration,
      from: animation.effect.getKeyframes()[0].clipPath,
      to: animation.effect.getKeyframes()[1].clipPath,
    } : {
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
      rail: rail.className,
      root: document.querySelector("#app").className,
      animations: rail.getAnimations().map((a) => a.effect.getKeyframes()),
    };
  });
  const opened = await motion();
  ok(opened?.duration === 160 && opened.from !== opened.to, `${mode} uncovers in 160 ms: ${JSON.stringify(opened)}`);
  await page.waitForFunction(() => document.querySelector(".app-rail").getAnimations().length === 0);
  const closed = await motion();
  ok(closed?.duration === 160 && closed.from !== closed.to, `${mode} covers in 160 ms: ${JSON.stringify(closed)}`);
  await page.waitForFunction(() => document.querySelector(".app-rail").getAnimations().length === 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction((query) => query.matches, reducedMotion);
  await reducedMotion.dispose();
}


export async function checkDuoSidebarColumn(page, ok) {
  const rail = page.locator(".app-rail");
  const toggle = rail.locator(".ar-toggle");
  const home = rail.locator('[data-nav="home"]');
  await home.tap();
  await page.waitForSelector("#app.home");
  for (const [name, button] of [["Tasks", rail.locator('[data-nav="tasks"]')], ["Settings", rail.locator(".ar-settings")]]) {
    await button.tap();
    await page.waitForFunction((label) => [...document.querySelectorAll(".app-rail [aria-current='page']")]
      .some((el) => el.textContent.trim().startsWith(label)), name);
    if (!await page.locator("#app.bot-collapsed").count()) {
      await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+Shift+Backslash`);
    }
    await page.waitForSelector("#app.duo-inline-tree.bot-collapsed");
    await rail.getByRole("tab", { name: "Agents" }).tap();
    await assertSidebarContents(page, "column", name, ok);
    const at = await toggle.boundingBox();
    const tapTeam = () => page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
    const { before: column, after: narrow } = await sidebarBoxes(page, tapTeam);
    ok(column.rail.width === 310 + column.safeLeft && column.canvas.x === column.rail.width
      && column.scrim === null,
    `${name} column takes 310 pt plus the safe area and leaves no scrim: ${JSON.stringify(column)}`);
    await page.waitForSelector('#app:not(.duo-inline-tree) .ar-toggle[aria-expanded="false"]');
    await assertSidebarContents(page, "narrow", name, ok);
    ok(narrow.rail.width === 58 + narrow.safeLeft && narrow.canvas.x === narrow.rail.width
      && narrow.scrim === null,
    `${name} folds to the rail and leaves no scrim: ${JSON.stringify(narrow)}`);
    assertSharedSidebarBoxes(narrow, column, name, ok);
    await tapTeam();
    await page.waitForSelector('#app.duo-inline-tree .ar-toggle[aria-expanded="true"]');
    ok(await toggle.count() === 1, `${name} column reopens with the same toggle`);
    await home.tap();
    await page.waitForSelector("#app.home.bot-collapsed:not(.duo-inline-tree)");
  }
}
