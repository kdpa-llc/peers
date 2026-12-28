/** Contract #21. An app may highlight a source line only at the verified revision. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fixture, playwright } from "./fixture.mjs";

const dir = "Projects/Website Relaunch";
const entry = dir + "/Space/index.html";
const path = dir + "/Checklist.org";
const lines = ["#+TITLE: Open issues", ...Array.from({ length: 100 }, (_, i) =>
  "* Review\nMilestone " + i + " needs a second reader.\n")];
const bytes = lines.join("\n") + "\n";
const hash = createHash("sha256").update(bytes).digest("hex");
const target = 85;
const line = 3 + 3 * target;

function prepare(root) {
  const dashboard = join(root, "Dashboards", "Studio");
  mkdirSync(dashboard, { recursive: true });
  writeFileSync(join(dashboard, "peers.app.json"), JSON.stringify({ name: "Studio", entry: "overview.html" }));
  writeFileSync(join(dashboard, "overview.html"), "<!doctype html><title>Studio</title><h1>Portfolio</h1>");
  writeFileSync(join(root, path), bytes);
  const button = (label, attrs) => `<button type="button" data-open-page="${path}" ${attrs}>${label}</button>`;
  writeFileSync(join(root, entry), `<!doctype html><html lang="en"><head>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="peers-status" content="One review">
<link rel="stylesheet" href="_peers/kit.css">
<script src="_peers/peers.js"></script><script src="_peers/kit.js"></script></head>
<body><main class="pk-space"><section class="pk-card" data-card="check" data-from="${path}"><h2>Review</h2>
${button("Exact", 'data-open-line="' + line + '" data-open-hash="' + hash + '"')}
${button("Old version", 'data-open-line="' + line + '" data-open-hash="' + "0".repeat(64) + '"')}
${button("Metadata", 'data-open-line="1" data-open-hash="' + hash + '"')}
${button("Ordinary", "")}
</section></main></body></html>`);
}

const limit = setTimeout(() => { throw Error("Space location check timed out"); }, 90_000);
limit.unref();
const engine = process.env.CHECK_BROWSER || "chromium";
const fx = await fixture({ prepare });
let browser;
try {
  browser = await playwright()[engine].launch();
  for (const width of [393, 1440]) {
    const mobile = width === 393;
    const { page, ctx, errors } = await fx.connect(browser, {
      width, height: mobile ? 852 : 900, hasTouch: mobile, isMobile: mobile,
      hash: "#/p/" + entry.split("/").map(encodeURIComponent).join("/"),
    });
    const sends = [];
    page.on("request", req => {
      const url = new URL(req.url());
      if (req.method() === "POST" && /\/(messages|run|action|batch|commit)$/.test(url.pathname)) sends.push(url.pathname);
    });
    try {
      // Stop two visits while the file is in flight. A later plain link to
      // the very same path must inherit neither a jump nor a stale warning.
      const frameButton = label => page.frameLocator(".app-frame").getByRole("button", { name: label, exact: true });
      for (const label of ["Exact", "Old version"]) {
        let release;
        const wait = new Promise(resolve => { release = resolve; });
        const isFile = url => url.pathname === "/api/file" && url.searchParams.get("path") === path;
        const received = page.waitForRequest(request => isFile(new URL(request.url())));
        let done;
        const sent = new Promise(resolve => { done = resolve; });
        const delay = async route => {
          try {
            const response = await route.fetch();
            await wait;
            await route.fulfill({ response });
          } finally {
            done();
          }
        };
        await page.route(isFile, delay, { times: 1 });
        try {
          await frameButton(label).click();
          await received;
          await page.goBack();
          await frameButton("Ordinary").waitFor();
        } finally {
          release();
          await sent;
          await page.unroute(isFile, delay);
        }
        await frameButton("Ordinary").click();
        await page.locator(".page-body").waitFor();
        // Advance several old retry intervals without a wall-clock sleep.
        await page.clock.runFor(450);
        assert.ok(await page.locator(".page-scroll").evaluate(el => el.scrollTop < 80),
          label + " must not cause a later navigation to jump");
        assert.equal(await page.getByText(/This page changed\. Showing the current file/).count(), 0);
        await page.goBack();
        await page.locator(".app-frame").waitFor();
      }
      for (const label of ["Ordinary", "Metadata", "Old version", "Exact"]) {
        await page.frameLocator(".app-frame").getByRole("button", { name: label, exact: true }).click();
        const block = page.locator(".page-body").getByText("Milestone " + target + " needs a second reader.", { exact: true }).first();
        await block.waitFor({ state: "attached" });
        assert.ok(decodeURIComponent(new URL(page.url()).hash).endsWith(path));
        if (label === "Old version") {
          await page.getByText("This page changed. Showing the current file without highlighting a passage.", { exact: true }).first().waitFor();
        }
        if (label === "Exact") {
          await page.waitForFunction(target => {
            const item = Array.from(document.querySelectorAll(".page-body [data-line]")).find(n =>
              n.textContent.trim() === "Milestone " + target + " needs a second reader.");
            if (!item) return false;
            const rect = item.getBoundingClientRect();
            return rect.top > 0 && rect.bottom < innerHeight;
          }, target, { timeout: 4500 });
        } else {
          assert.ok(await block.evaluate(e => e.getBoundingClientRect().top > innerHeight), label + " must not jump");
        }
        if (label === "Metadata") {
          // A verified title directive is intentionally absent in the rendered
          // body. A later edit must not revive that already consumed jump.
          const file = join(fx.vault, path);
          assert.equal(readFileSync(file, "utf8"), bytes);
          try {
            writeFileSync(file, bytes + "\nExternal fixture update.\n");
            fx.app.watcher.emit(path);
            await page.locator(".page-body").getByText("External fixture update.", { exact: true }).first().waitFor({ state: "attached" });
            await page.clock.runFor(250);
            assert.equal(await page.getByText(/This page changed\. Showing the current file/).count(), 0,
              "no warning on a later change to an unrendered line");
          } finally {
            writeFileSync(file, bytes);
            fx.app.watcher.emit(path);
          }
          await page.locator(".page-body").getByText("External fixture update.", { exact: true }).first().waitFor({ state: "detached" });
        }
        await page.goBack();
        await page.locator(".app-frame").waitFor();
      }
      // A deep link can finish rendering the app before its directory
      // listing arrives. Updating the label must leave the frame alive.
      let releaseTree;
      const heldTree = new Promise(resolve => { releaseTree = resolve; });
      const slowTree = async route => {
        const response = await route.fetch({ maxRetries: 2 }); // a reused connection can be reset
        await heldTree;
        await route.fulfill({ response });
      };
      await page.route("**/api/tree*", slowTree, { times: 1 });
      try {
        await page.goto(fx.origin + "/?cold=1#/p/Dashboards/Studio/overview.html", { waitUntil: "domcontentloaded" });
        await page.frameLocator(".app-frame").getByRole("heading", { name: "Portfolio" }).waitFor();
        await page.locator(".app-frame").evaluate(el => { el.dataset.testLoaded = "once"; });
        assert.equal(await page.locator(".page-head-id .page-agent").filter({ hasText: /^Studio$/ }).count(), 0);
      } finally {
        releaseTree();
      }
      await page.frameLocator(".app-frame").getByRole("heading", { name: "Portfolio" }).waitFor();
      const name = page.locator(".page-head-id .page-agent").filter({ hasText: /^Studio$/ });
      await name.first().waitFor();
      assert.equal(await page.locator(".app-frame").getAttribute("data-test-loaded"), "once");
      await page.unroute("**/api/tree*", slowTree);
      const dock = page.locator(mobile ? ".page-pane > .dock.is-floating" : ".page-pane > .companion-dock");
      if (mobile || await dock.isVisible()) {
        await dock.waitFor();
        const [frameBox, dockBox] = await Promise.all([page.locator(".app-frame").boundingBox(), dock.boundingBox()]);
        assert.ok(frameBox && dockBox && frameBox.y + frameBox.height <= dockBox.y, "the dock leaves fixed dashboard controls clear");
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(sends, []);
      assert.equal(readFileSync(join(fx.vault, path), "utf8"), bytes);
      console.log(engine, width, "versioned, changed and plain links, Back, no sends or writes");
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser?.close();
  await fx.close();
  clearTimeout(limit);
}
