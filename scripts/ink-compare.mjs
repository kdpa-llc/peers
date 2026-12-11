// Compare D1 screenshots and positions against a checkout of 02dea30.
// PEERS_PLAYWRIGHT=/path node scripts/ink-compare.mjs <baseline checkout> <output directory> [port]
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { openForm, openNote, playwright, ROOT, startDemo } from "./ink-probe.mjs";

const FIXTURE = "Projects/Website Relaunch/D1 check.md";
const PDF = "Projects/Q1 Tax Filing/Income summary revised.pdf";
const PHOTO = "Homepage wireframe.png";

function seed(vault) {
  writeFileSync(join(vault, FIXTURE), [
    "# Ink on the draft",
    "The Content locks paragraph can be selected.",
    "The next step is in [[Launch plan]].",
    `![](${encodeURI(PHOTO)})`,
    ...Array.from({ length: 80 }, (_, i) => `Section ${i + 1} stays at the same place in this long note. It wraps on smaller screens.`),
  ].join("\n\n"));
}

async function painted(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
}

async function addOverlays(page, selector) {
  await page.locator(selector).evaluate(async (el) => {
    const { store } = await import("/web/state.ts");
    const frame = el.closest(".page-frame");
    const f = frame.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const x = r.left - f.left + 15;
    const y = r.top - f.top + 15;
    store.set({ notes: [{
      annotation_id: "ink-comparison", client_key: "ink-comparison",
      path: store.get().page.path, doc_blob: store.get().page.hash, tool: "pen", status: "sent",
      instruction: "Existing mark",
      ink: { paths: [`M${x} ${y} l31 9 l22 -12`], frame: { width: frame.scrollWidth, height: frame.scrollHeight } },
    }] });
  });
  await page.locator('g[data-key="ink-comparison"]').waitFor({ state: "attached" });
}

async function take(page, name, output) {
  await page.mouse.move(1, 1);
  await painted(page);
  const scroll = page.locator(".page-scroll");
  const geometry = await scroll.evaluate((el) => {
    const rect = (selector) => {
      const box = el.querySelector(selector)?.getBoundingClientRect();
      return box ? [box.x, box.y, box.width, box.height] : null;
    };
    const frame = el.querySelector(".page-frame");
    return {
      scroll: [el.scrollWidth, el.scrollHeight, el.scrollTop, el.clientWidth, el.clientHeight],
      frame: [frame.scrollWidth, frame.scrollHeight], ink: rect(".ink-layer").map(Math.round),
      mark: rect("g.mark path"), pin: rect(".pin"), highlight: rect(".target-hl:not(.hidden)"),
    };
  });
  const picture = await scroll.screenshot({ path: join(output, name + ".png"), animations: "disabled", caret: "hide" });
  return { geometry, picture };
}

async function readMode(page) {
  const text = page.locator(".page-body p").filter({ hasText: "The Content locks paragraph" });
  await text.scrollIntoViewIfNeeded();
  const point = await text.evaluate((paragraph) => {
    const range = document.createRange();
    range.setStart(paragraph.firstChild, 4);
    range.setEnd(paragraph.firstChild, 11);
    const rect = range.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.localName, point), "p");
  const mobile = page.viewportSize().width < 700;
  if (mobile) await page.touchscreen.tap(point.x, point.y);
  else await page.mouse.click(point.x, point.y);
  await page.mouse.dblclick(point.x, point.y);
  assert.equal(await page.evaluate(() => getSelection().toString()), "Content");
  await page.evaluate(async () => (await import("/web/ui/comments.ts")).closeComment(true));
  await page.evaluate(() => getSelection().removeAllRanges());
  const link = page.locator(".page-body a").filter({ hasText: "Launch plan" });
  if (mobile) await link.tap();
  else await link.click();
  await page.locator(".page-body").getByText(/Content locks on March 6/).first().waitFor();
}

async function collect(browser, demo, output) {
  mkdirSync(output, { recursive: true });
  const results = {};
  for (const form of ["desktop", "phone", "upright"]) {
    const page = await openForm(browser, form, demo);
    if (form === "desktop") await page.setViewportSize({ width: 840, height: 900 });
    const clock = new Date(await page.evaluate(() => new Date().toISOString()));
    await page.clock.setFixedTime(clock);
    // The stock browser overlay scrollbar appears and fades with user input,
    // independent of the app's animations. Hide it for all three captures.
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = "* { scrollbar-width: none !important; transition-duration: 0s !important; animation: none !important; }";
        document.head.append(style);
      }, { once: true });
    });
    await page.reload();
    await page.locator(".today").first().waitFor();
    const imageURL = (url) => url.pathname === "/api/raw" && url.searchParams.get("path")?.endsWith("/" + PHOTO);
    let allow;
    const held = new Promise((done) => { allow = done; });
    await page.route(imageURL, async (route) => { await held; await route.continue(); });
    try {
      await openNote(page, demo, FIXTURE);
      const img = page.locator(".page-body img.md-img");
      await img.waitFor({ state: "attached" });
      await addOverlays(page, ".page-body p:first-child");
      assert.equal(await img.evaluate((el) => el.complete), false);
      results[`${form}-image-held`] = await take(page, `${form}-image-held`, output);
      allow();
      await img.evaluate((el) => el.decode());
      assert.ok(await img.evaluate((el) => el.naturalWidth > 0));
      results[`${form}-image-loaded`] = await take(page, `${form}-image-loaded`, output);

      if (form === "desktop" || form === "upright") {
        if (form === "desktop") {
          await page.setViewportSize({ width: 1260, height: 850 });
        } else {
          await page.evaluate(() => window.setInkProbeOrientation(90));
          await page.setViewportSize({ width: 678, height: 466 });
          await page.locator('#app[data-duo-mode="closed-landscape"]').waitFor();
        }
        // Resize and rotate the existing note with its saved mark.
        results[`${form}-resized`] = await take(page, `${form}-resized`, output);
      }

      // Add an anchored mark at the other end of the note, before moving the scroll.
      await addOverlays(page, ".page-body p:last-child");
      await page.locator(".page-scroll").evaluate((el) => { el.scrollTop = el.scrollHeight; });
      results[`${form}-end`] = await take(page, `${form}-end`, output);

      await openNote(page, demo, PDF);
      await page.waitForFunction(() => {
        const canvas = document.querySelector(".pdf-canvas");
        return canvas && canvas.getContext("2d")?.getImageData(8, 8, 1, 1).data[3] > 0;
      });
      await addOverlays(page, '.pdf-page[data-page="1"]');
      results[`${form}-pdf`] = await take(page, `${form}-pdf`, output);

      await openNote(page, demo, FIXTURE);
      const target = page.locator(".page-body p").filter({ hasText: "The Content locks paragraph" });
      await target.scrollIntoViewIfNeeded();
      // Keep the screenshot independent of the draft's network round trip.
      const annotation = (url) => url.pathname === "/api/annotations";
      let saved;
      await page.route(annotation, async (route) => {
        if (route.request().method() === "POST") {
          const draft = route.request().postDataJSON();
          saved = { ...draft, annotation_id: draft.client_key, status: "draft" };
          await route.fulfill({ json: saved });
        } else {
          await route.fulfill({ json: { notes: saved ? [saved] : [] } });
        }
      });
      await page.route("**/api/attachments", (route) => route.fulfill({ json: { attachment_id: null } }));
      await page.route("**/api/annotations/note-*", (route) => { saved = undefined; return route.fulfill({ json: {} }); });
      await page.evaluate(async () => (await import("/web/state.ts")).store.set({ tool: "arrow" }));
      await page.locator(".page-frame.drawing .ink-layer").waitFor({ state: "attached" });
      const box = await target.boundingBox();
      const x = Math.round(box.x + 22);
      const y = Math.round(box.y + box.height / 2);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 52, y + 14);
      await page.mouse.up();
      await page.locator(".comment-pop textarea").waitFor();
      await page.locator(".pins button").waitFor();
      results[`${form}-highlight`] = await take(page, `${form}-highlight`, output);
      await page.locator(".comment-pop textarea").press("Escape");
      await page.locator(".page-frame:not(.drawing)").waitFor();
      await readMode(page);
    } finally {
      allow();
      await page.context().close();
    }
  }
  return results;
}

async function pixels(page, before, after) {
  return page.evaluate(async ([before, after]) => {
    const read = async (src) => {
      const image = new Image();
      image.src = "data:image/png;base64," + src;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      return { width: image.width, height: image.height, data: ctx.getImageData(0, 0, image.width, image.height).data };
    };
    const a = await read(before);
    const b = await read(after);
    if (a.width !== b.width || a.height !== b.height) return { differentSize: [a.width, a.height, b.width, b.height] };
    let changed = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2] || a.data[i + 3] !== b.data[i + 3]) changed++;
    }
    return { changed, pixels: a.width * a.height };
  }, [before.toString("base64"), after.toString("base64")]);
}

async function compare(browser, control, run, label) {
  const page = await browser.newPage();
  try {
    for (const [name, before] of Object.entries(control)) {
      const after = run[name];
      const result = await pixels(page, before.picture, after.picture);
      const geometry = JSON.stringify(before.geometry) === JSON.stringify(after.geometry);
      console.log(label, name, JSON.stringify({ ...result, geometry }));
      if (result.changed !== 0 || !geometry) {
        if (!geometry) console.log("positions", JSON.stringify([before.geometry, after.geometry]));
        process.exitCode = 1;
      }
    }
  } finally {
    await page.context().close();
  }
}

const [baseline, output, port = "22505"] = process.argv.slice(2);
assert.ok(baseline && output, "supply the baseline checkout and screenshot folder");
const base = await startDemo(resolve(baseline), Number(port), seed);
try {
  const candidate = await startDemo(ROOT, Number(port) + 1, seed);
  try {
    for (const engine of ["chromium", "webkit"]) {
      const browser = await playwright()[engine].launch(engine === "chromium" ? {
        args: ["--disable-gpu", "--disable-lcd-text", "--disable-partial-raster", "--force-color-profile=srgb"],
      } : {});
      try {
        const control = await collect(browser, base, join(output, engine, "base"));
        const repeat = await collect(browser, base, join(output, engine, "control"));
        await compare(browser, control, repeat, `${engine} control`);
        const changed = await collect(browser, candidate, join(output, engine, "D1"));
        await compare(browser, control, changed, `${engine} D1`);
      } finally {
        await browser.close();
      }
    }
  } finally {
    await candidate.stop();
  }
} finally {
  await base.stop();
}
