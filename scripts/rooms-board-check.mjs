/** Contract 28. Real sandboxed kit links. No calls into the client from the probe. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, playwright, shot } from "./rooms-fixture.mjs";

const timer = setTimeout(() => { console.error("Board check timed out"); process.exit(1); }, 150_000);
timer.unref();
const dir = "Projects/Website Relaunch";
const project = dir + "/Space/index.html";
const path = dir + "/Checklist.org";
const board = "Dashboards/Studio/index.html";
const bytes = "* DONE Earlier\n- [ ] Review the cover\n* NEXT Current\n- [ ] Review the cover\n";
const hash = createHash("sha256").update(bytes).digest("hex");
const route = rel => "#/p/" + rel.split("/").map(encodeURIComponent).join("/");
const button = (label, line, version = hash) => '<button type="button" data-open-task data-open-page="' + path
  + '" data-open-line="' + line + '" data-open-hash="' + version + '">' + label + "</button>";
const html = '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<meta name="peers-status" content="One review"><link rel="stylesheet" href="_peers/kit.css">'
  + '<script src="_peers/peers.js"></script><script src="_peers/kit.js"></script>'
  + '<main class="pk-space"><section class="pk-card" data-card="review" data-from="' + path + '" data-source-hashes="' + hash + '">'
  + '<h2>Review</h2>' + button("First", 2) + button("Second", 4)
  + button("Old", 2, "1".repeat(64)) + button("Done", 1) + "</section></main>";
const fx = await fixture({ prepare(root) {
  mkdirSync(join(root, "Dashboards/Studio"), { recursive: true });
  writeFileSync(join(root, "Dashboards/Studio/peers.app.json"), '{"name":"Studio"}');
  writeFileSync(join(root, path), bytes);
  for (const file of [project, board]) writeFileSync(join(root, file), html);
} });
const browser = await playwright()[process.env.ROOMS_BROWSER ?? "chromium"].launch();
const wait = { timeout: 12_000 };
const click = (page, label) => page.frameLocator(".app-frame").getByRole("button", { name: label, exact: true }).click(wait);
try {
  for (const [entry, width] of [[project, 393], [board, 1440], [board, 320]]) {
    const mobile = width < 700;
    const { page, ctx, errors } = await fx.connect(browser, {
      hash: route(entry), width, height: width === 320 ? 640 : 852, hasTouch: mobile, isMobile: mobile,
    });
    const sends = [];
    page.on("request", req => {
      const p = new URL(req.url()).pathname;
      if (req.method() === "POST" && /\/(messages|run|action|batch|commit|stop)$/.test(p)) sends.push(p);
    });
    try {
      for (const wrong of ["Old", "Done"]) {
        await click(page, wrong);
        const toast = page.locator(".toast").filter({ hasText: "This task has changed or is no longer listed." }).last();
        await toast.waitFor(wait);
        assert.equal(await toast.getByRole("button", { name: "Open note" }).count(), 1);
        assert.equal(new URL(page.url()).hash, route(entry));
        assert.equal(await page.locator(".rt-detail-inner").count(), 0);
        await page.reload({ waitUntil: "domcontentloaded" });
      }
      for (const label of ["First", "Second"]) {
        await click(page, label);
        const detail = page.locator(".rt-detail-inner");
        await detail.waitFor(wait);
        assert.equal(await detail.locator(".rt-detail-title").innerText(), "Review the cover");
        assert.equal((await detail.innerText()).includes("Under DONE"), label === "First");
        assert.equal(new URL(page.url()).hash, "#/tasks");
        await detail.locator(".rt-detail-close").click();
        if (mobile) await page.locator(".rt-phone-back").first().click();
        else await page.goBack({ waitUntil: "domcontentloaded", ...wait });
        await page.locator(".app-frame").waitFor(wait);
        assert.equal(new URL(page.url()).hash, route(entry));
      }
      assert.deepEqual(sends, []);
      assert.deepEqual(errors, []);
      console.log("✓ Current row, namesake, old revision, closed item and Back at", width);
    } catch (error) { await shot(page, "failure-" + width); throw error; }
    finally { await ctx.close(); }
  }
  const old = await fx.connect(browser, { rooms: "off", hash: route(project) });
  await click(old.page, "Second");
  await old.page.locator(".page-body").waitFor(wait);
  assert.equal(new URL(old.page.url()).hash, route(path));
  assert.deepEqual(old.errors, []);
  assert.equal(readFileSync(join(fx.vault, path), "utf8"), bytes);
  await old.ctx.close();
  console.log("✓ Legacy viewer opens the original source. Source bytes unchanged.");
} finally { await browser.close(); await fx.close(); clearTimeout(timer); }
