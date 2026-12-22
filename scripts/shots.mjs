/**
 * The pictures in README.md and docs/design/README.md, from a disposable copy of the demo vault.
 *
 *   npm run build
 *   PEERS_PLAYWRIGHT=/path/with/node_modules npm run shots [-- --out /tmp/shots] [-- --only phone-home]
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fixture, instant, plan, playwright, root } from "./checks/fixture.mjs";

const { values } = parseArgs({ options: { out: { type: "string" }, only: { type: "string" } } });
const out = resolve(values.out ?? join(root, "docs/design/screenshots"));
mkdirSync(out, { recursive: true });
const only = values.only?.split(",");
process.env.PEERS_WEB_ASSETS = "built";

const page = (path) => "#/p/" + path.split("/").map(encodeURIComponent).join("/");
const space = "Projects/Website Relaunch/Space/index.html";
const desktop = { width: 1440, height: 960 };
const tablet = { width: 1024, height: 820, hasTouch: true };
const phone = { width: 393, height: 852, deviceScaleFactor: 2, hasTouch: true, isMobile: true };
const openChat = async (p) => {
  await p.locator(".room-row").filter({ hasText: "Kitchen Renovation" }).first().click();
};
/** name, device, address, what must be on screen, steps before the picture */
const shots = [
  ["desktop-home", desktop, "#/today", ".rooms-home .room-choice"],
  ["desktop-page", desktop, page(plan), ".page-body [data-line]"],
  ["desktop-space", desktop, page(space), "iframe"],
  ["desktop-tasks", desktop, "#/tasks", ".rooms-tasks .rt-row-main"],
  ["tablet-drawer", tablet, "#/today", ".bot-pane .work-turn .work-label", openChat],
  ["phone-home", phone, "#/today", ".rooms-home .room-choice"],
  ["phone-page", phone, page(plan), ".page-body [data-line]"],
  ["phone-tasks", phone, "#/tasks", ".rooms-tasks .rt-row-main"],
  ["phone-chat", phone, "#/today", ".bot-pane .work-turn .work-label", openChat],
];

const browser = await playwright().chromium.launch();
const fx = await fixture();
try {
  for (const theme of ["day", "night"]) for (const [name, device, hash, ready, steps] of shots) {
    const file = name + (theme === "night" ? "-night" : "-day") + ".jpg";
    if (only && !only.some((part) => file.startsWith(part))) continue;
    const { page: p, ctx, errors } = await fx.connect(browser, {
      ...device, hash, reducedMotion: "reduce", colorScheme: theme === "night" ? "dark" : "light",
      init: async (tab) => {
        // The wall clock stays at one moment, so live work always shows the same time.
        await tab.clock.setFixedTime(new Date(Date.parse(instant) + 5000));
        await tab.addInitScript((mode) => { if (window === top) localStorage.setItem("peers.theme", mode); }, theme);
      },
    });
    if (steps) {
      await p.locator(".rooms-home .room-choice").first().waitFor({ timeout: 15_000 });
      await steps(p);
    }
    await p.locator(ready).first().waitFor({ timeout: 15_000 });
    if (ready === "iframe") await p.frameLocator("iframe").first().locator("h1, .pk-title").first().waitFor({ timeout: 15_000 });
    await p.waitForLoadState("networkidle").catch(() => {});
    await p.evaluate(async () => {
      if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
      await document.fonts.ready;
      await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
    });
    await p.screenshot({ path: join(out, file), type: "jpeg", quality: 88, animations: "disabled" });
    assert.deepEqual(errors, [], file);
    await ctx.close();
    console.log(file);
  }
} finally {
  await browser.close();
  await fx.close();
}
