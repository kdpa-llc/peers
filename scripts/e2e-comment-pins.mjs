/** C16.6: the same list, ordering, targets and pin states on each kind of page. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const NOTE = "Projects/Website Relaunch/Pin check.md";
const SPACE = "Projects/Website Relaunch/Space/index.html";
const PDF = "Projects/Q1 Tax Filing/Income summary revised.pdf";
const MARK_TEXT = "First block";
const TARGET = 65;

const forms = [
  ["desktop", { width: 1440, height: 900 }, ""],
  ["phone", { width: 393, height: 852 }, ""],
  ["open Duo", { width: 951, height: 620 }, "?duo=open-horizontal"],
];

async function named(name, fn) {
  try { await fn(); } catch (error) { throw new Error(`${name}: ${error.message}`, { cause: error }); }
}

function data(path, hash, kind) {
  const anchor = (i) => {
    if (kind === "space") return { card: ["decision", "timeline", "next-actions", "closed-week", "what-changed"][i] };
    if (kind === "PDF") return { page: 1, region: [0.12, 0.12 + i * 0.16, 0.25, 0.08], label: "Page 1" };
    const line = [1, TARGET, TARGET + 3, TARGET + 5, TARGET + 7][i];
    return { lines: [line, line], quote: { exact: i === 0 ? MARK_TEXT : `Marked block ${i}` } };
  };
  const note = (key, status, i, created_at, details) => ({
    path, doc_blob: hash, client_key: key, annotation_id: key, status, anchor: anchor(i), created_at,
    instruction: key, tool: kind === "PDF" ? "pen" : "select", ...details,
  });
  return [
    note("old outcome", "done", 4, "2026-01-05", { doc_blob: "older", updated_at: "2026-01-05" }),
    note("latest draft", "draft", 0, "2026-01-06"),
    note("sent comment", "sent", 1, "2026-01-03"),
    note("failed comment", "failed", 1, "2026-01-04", {
      reason: "The agent could not finish.",
      ...(kind === "note" ? { anchor: { ...anchor(1), lines: [TARGET + 1, TARGET + 1] } } : {}),
    }),
    note("lost place", "unresolved", 2, "2026-01-02"),
    note("applied comment", "applied", 3, "2026-01-01", {
      ...(kind === "space" ? { doc_blob: "older", sent_at: "2026-01-01", updated_at: "2026-03-01" } : {}),
    }),
  ];
}

async function seed(page, notes, space = false) {
  await page.evaluate(async ({ notes, space }) => {
    const { store } = await import("/web/state.ts");
    const current = store.get().page;
    store.set({
      notes,
      ...(space ? { page: { ...current, change: { at: "2026-02-01", hunks: [], created: false } } } : {}),
    });
  }, { notes, space });
}

async function tapSize(target, label) {
  const box = await target.boundingBox();
  assert.ok(box && box.width >= 43.95 && box.height >= 43.95, `${label} takes a 44 × 44 tap (${JSON.stringify(box)})`);
}

async function checkPage(page, origin, query, form, path, kind) {
  const phone = form === "phone";
  const press = (target) => form === "desktop" ? target.click() : target.tap();
  const label = `${form} ${kind}`;
  const frame = page.frameLocator(".app-frame");
  const target = kind === "space" ? frame.locator('[data-card="timeline"]')
    : kind === "PDF" ? page.locator(".pdf-page").first() : page.locator(`[data-line="${TARGET}-${TARGET + 1}"]`);
  await page.goto(`${origin}/${query}#/p/${encodeURI(path)}`, { waitUntil: "domcontentloaded" });
  await target.waitFor();
  if (kind === "space") await page.locator(".app-view[data-space-cards]").waitFor();
  const hash = await page.evaluate(async () => (await import("/web/state.ts")).store.get().page.hash);
  const pane = page.locator(".bot-pane");
  const tab = pane.getByRole("tab", { name: /^Comments/ });
  const rows = pane.locator(".comment-row");
  const open = pane.getByRole("button", { name: "Open", exact: true });
  const all = pane.getByRole("button", { name: "All", exact: true });
  const button = page.locator(".comment-btn:visible").first();

  if (!phone && form === "desktop") {
    await page.evaluate(async () => { (await import("/web/state.ts")).showChat(); });
    await pane.locator(".bot-head").waitFor();
  }
  await named(`${label} hides tabs without comments`, async () => {
    assert.equal(await tab.count(), 0);
  });

  const fixture = data(path, hash, kind);
  await seed(page, fixture, kind === "space");
  const pins = kind === "space" ? frame.locator(".pk-pin") : page.locator(".pin");
  await named(`${label} groups one pin per place`, async () => {
    await pins.last().waitFor();
    assert.equal(await pins.count(), 4);
    const group = pins.filter({ hasText: /^2$/ });
    await group.waitFor();
    assert.equal(await group.getAttribute("aria-label"), "2 comments: 1 failed, 1 sent");
    await tapSize(group, "grouped pin");
  });
  await named(`${label} gives the pin its state`, async () => {
    const group = pins.filter({ hasText: /^2$/ });
    assert.match(await group.getAttribute("class"), /\bfailed\b/);
    const face = group.locator(kind === "space" ? ".pk-pin-mark" : ".pin-mark");
    assert.ok(await face.evaluate((el) => {
      const style = getComputedStyle(el);
      const probe = document.createElement("span");
      probe.style.color = "var(--danger)";
      el.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return style.backgroundColor === expected;
    }), "group uses the failed colour");
    if (kind === "space") assert.equal(await pins.locator(".pk-pin-mark", { hasText: "✓" }).count(), 1);
    else assert.equal(await pins.and(page.locator(".applied")).locator("svg").count(), 1);
  });
  await named(`${label} uses the Open count on the Comment button`, async () => {
    assert.equal(await button.locator(".count").textContent(), "5");
  });

  const draft = pins.and((kind === "space" ? frame : page).locator(".draft"));
  await press(draft);
  const sheet = page.getByRole("dialog", { name: "Comment", exact: true });
  assert.equal(await sheet.locator("textarea").inputValue(), "latest draft");
  await sheet.getByRole("button", { name: "Add to batch", exact: true }).click();
  const lost = pins.and((kind === "space" ? frame : page).locator(".unresolved"));
  assert.equal(await lost.textContent(), "!");
  await press(lost);
  await rows.filter({ hasText: "lost place" }).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-comment-key") === "lost place");
  assert.equal(await sheet.count(), 0);
  if (phone) {
    await pane.getByRole("button", { name: "Close chat", exact: true }).click();
    await page.locator("#app[data-screen='page']").waitFor();
  }

  if (kind === "note" && form === "desktop") {
    await page.evaluate(async () => (await import("/web/state.ts")).closeCompanion());
  }
  const group = pins.filter({ hasText: /^2$/ });
  await group.evaluate((pin) => pin.scrollIntoView({ block: "center" }));
  const geometry = () => target.evaluate((el) => {
    const view = el.closest(".page-scroll");
    return { y: el.getBoundingClientRect().y, x: el.getBoundingClientRect().x, width: view?.clientWidth,
      scrollTop: view?.scrollTop, scrollY: view?.getBoundingClientRect().y, height: view?.scrollHeight };
  });
  const before = kind === "note" ? await geometry() : undefined;
  await press(group);
  await rows.locator(".comment-text", { hasText: /^sent comment$/ }).waitFor();
  assert.equal(await open.getAttribute("aria-pressed"), "true");
  await named(`${label} keeps page order`, async () => {
    assert.deepEqual(await rows.locator(".comment-text").allTextContents(), [
      "latest draft", "sent comment", "failed comment", "lost place", "applied comment",
    ]);
  });
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-comment-key") === "sent comment");
  if (kind === "note" && form === "desktop") {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await geometry();
    assert.ok(Math.abs(before.y - after.y) <= 2, `block stays at the same height (${JSON.stringify({ before, after })})`);
  }
  if (!phone) assert.equal(await tab.locator(".count").textContent(), "5");
  assert.equal(await rows.locator(".comment-reason").textContent(), "The agent could not finish.");
  await all.click();
  assert.deepEqual(await rows.locator(".comment-text").allTextContents(), [
    "latest draft", "sent comment", "failed comment", "lost place", "applied comment", "old outcome",
  ]);
  const row = rows.filter({ hasText: "sent comment" });
  await tapSize(row, "comment row");
  await named(`${label} row reveals and flashes its own place`, async () => {
    await row.press("Enter");
    if (phone) await page.locator("#app[data-screen='page']").waitFor();
    if (kind === "space") {
      await target.evaluate((el) => new Promise((resolve, reject) => {
        if (el.getAnimations().length) return resolve();
        const end = performance.now() + 2000;
        function check() {
          if (el.getAnimations().length) resolve();
          else if (performance.now() > end) reject(new Error("card did not flash"));
          else requestAnimationFrame(check);
        }
        check();
      }));
    } else {
      await (kind === "PDF" ? page.locator(".comment-region-flash.flash") : target.and(page.locator(".flash"))).waitFor({ timeout: 4000 });
    }
    if (!phone) assert.equal(await all.getAttribute("aria-pressed"), "true");
  });

  if (phone) {
    const more = page.locator("header.page-head").getByRole("button", { name: "More", exact: true });
    await more.click();
    await page.getByRole("menuitem", { name: "Comments (5)" }).click();
    assert.equal(await all.getAttribute("aria-pressed"), "true");
    await pane.getByRole("button", { name: "Close chat", exact: true }).click();
    await page.locator("#app[data-screen='page']").waitFor();
    await button.click();
    const dockCount = page.getByRole("button", { name: "5 open", exact: true });
    await dockCount.click();
    await rows.first().waitFor();
  }
  await seed(page, []);
  await rows.first().waitFor({ state: "detached" });
  assert.equal(await tab.count(), 0);
  console.log(`  ✔ C1c ${label}: four pins, five Open, six All, row reveals its place, tabs clear`);
}

export async function runCommentPinsJourney(root, pw) {
  const port = Number(process.env.PEERS_PINS_PORT ?? 30101);
  const origin = `http://127.0.0.1:${port}`;
  const work = mkdtempSync(join(tmpdir(), "peers-pins-"));
  const vault = join(work, "vault");
  const state = join(work, "state");
  cpSync(join(root, "examples", "vault"), vault, { recursive: true });
  const filler = Array.from({ length: (TARGET - 3) / 2 }, (_, i) => `Filler paragraph ${i} has enough words to wrap in a narrow pane.`);
  writeFileSync(join(vault, NOTE), [MARK_TEXT, ...filler, "Marked block 1\nThe same block continues here.", ...[2, 3, 4].map((i) => `Marked block ${i}`), ...filler].join("\n\n") + "\n");
  const cli = ["--experimental-strip-types", "--no-warnings", join(root, "src", "cli", "main.ts")];
  const server = spawn(process.execPath, [...cli, "serve", vault, "--scripted", "--port", String(port), "--state-dir", state], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, USER: "sam", PEERS_APP_SANDBOX: "off" },
  });
  server.stderr.resume();
  const lines = createInterface({ input: server.stdout });
  try {
    let ready = false;
    for await (const line of lines) {
      if (!line.includes("?pair=")) continue;
      ready = true;
      break;
    }
    assert.ok(ready, "comment pins demo server started");
    for (const engine of ["chromium", "webkit"]) {
      if (process.env.PEERS_PINS_ENGINE && process.env.PEERS_PINS_ENGINE !== engine) continue;
      const browser = await pw[engine].launch();
      try {
        for (const [form, viewport, query] of forms) {
          if (process.env.PEERS_PINS_FORM && process.env.PEERS_PINS_FORM !== form) continue;
          const code = spawnSync(process.execPath, [...cli, "pair", vault, "--local", "--state-dir", state], { encoding: "utf8" });
          const pair = /Pairing code: (\w{6})/.exec(code.stdout)?.[1];
          assert.ok(pair, "got a demo pairing code");
          const context = await browser.newContext({
            viewport, isMobile: form !== "desktop", hasTouch: form !== "desktop", serviceWorkers: "block", colorScheme: "light",
          });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(8000);
            await page.goto(`${origin}/?pair=${pair}${query ? "&" + query.slice(1) : ""}`, { waitUntil: "domcontentloaded" });
            await page.locator(".today.home-v2").waitFor();
            if (form === "open Duo") await page.locator("#app[data-duo-mode='open-horizontal']").waitFor();
            console.log(`  C1c ${engine} ${form}`);
            for (const [path, kind] of [[NOTE, "note"], [SPACE, "space"], [PDF, "PDF"]]) {
              await checkPage(page, origin, query, form, path, kind);
            }
          } finally { await context.close(); }
        }
      } finally { await browser.close(); }
    }
  } finally {
    lines.close();
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    rmSync(work, { recursive: true, force: true });
  }
}
