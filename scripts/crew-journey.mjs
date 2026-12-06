import assert from "node:assert/strict";

/** A cold document must mount even while a crew request has no response. */
export async function checkCrewBoot(browser, origin, cookies) {
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
  });
  try {
    await context.addCookies(cookies);
    const page = await context.newPage();
    let held = false;
    await page.route("**/web/crew/ball-quiet.png", () => {
      held = true;
      // Closing this context releases the unanswered request.
    });
    await page.goto(origin, { waitUntil: "commit" });
    await page.locator('[data-peers-app="1"]').waitFor({ timeout: 2000 });
    assert.ok(held, "a crew request must be held open while the shell mounts");
  } finally {
    await context.close();
  }
}

/** The phone journey blocks its service worker, so page requests expose any repeated loads. */
export async function checkCrewHomeRedraws(page) {
  await page.locator(".home-v2 .crew-fig").first().waitFor();
  await page.evaluate(async () => {
    const { preloadCrew } = await import("/web/ui/crew.ts");
    await preloadCrew();
  });
  const requests = [];
  const countCrew = (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/web/crew/")) requests.push(path);
  };
  page.on("request", countCrew);
  try {
    const redraws = await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      const selector = ".home-v2 .home-head";
      let replaced = 0;
      for (let i = 0; i < 20; i++) {
        const head = document.querySelector(selector);
        store.set({ bots: [...store.get().bots] });
        await frame();
        await frame();
        if (head && head !== document.querySelector(selector) && document.querySelector(".home-v2 .crew-fig")) {
          replaced++;
        }
      }
      return replaced;
    });
    assert.equal(redraws, 20, "Home must redraw 20 times with faces present");
    assert.equal(requests.length, 0, `${requests.length} crew picture requests over 20 redraws (first: ${requests[0]})`);
  } finally {
    page.off("request", countCrew);
  }
}
