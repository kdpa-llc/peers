/** Rendered WCAG AA contrast checks for the One Canvas surfaces in LAYOUT §21.3. */
import assert from "node:assert/strict";

const sample = (label, selector, kind = "text") => ({ label, selector, kind });

async function measure(page, samples) {
  for (const { selector } of samples) await page.locator(selector).first().waitFor();
  return page.evaluate((samples) => {
    for (const animation of document.getAnimations()) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    }
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const transparent = [0, 0, 0, 0];
    const rgba = (css) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    function over(front, back) {
      const a = front[3] + back[3] * (1 - front[3]);
      if (!a) return transparent;
      return [0, 1, 2].map((i) => (front[i] * front[3] + back[i] * back[3] * (1 - front[3])) / a).concat(a);
    }
    function paint(el, ink) {
      let pixels = ink;
      for (let node = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        // A text-clipped gradient paints the glyphs only, never the surrounding surface.
        pixels = over(pixels, style.backgroundClip === "text" ? transparent : rgba(style.backgroundColor));
        pixels[3] *= Number(style.opacity);
      }
      return pixels;
    }
    const luminance = (rgb) => rgb.slice(0, 3).reduce((sum, color, i) => {
      const srgb = color / 255;
      const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][i];
    }, 0);
    function ratio(a, b) {
      const [light, dark] = [luminance(a), luminance(b)].sort((a, b) => b - a);
      return (light + 0.05) / (dark + 0.05);
    }
    return samples.map(({ label, selector, kind }) => {
      const el = document.querySelector(selector);
      const style = getComputedStyle(el);
      const back = paint(el, transparent.slice());
      const fg = kind === "placeholder" ? getComputedStyle(el, "::placeholder").color : style.color;
      const size = parseFloat(style.fontSize);
      const large = kind === "text" && (size >= 24 || (size >= 18.667 && Number(style.fontWeight) >= 700));
      let value;
      let minimum = large ? 3 : 4.5;
      if (kind === "border") {
        minimum = 3;
        const border = paint(el, rgba(style.borderTopColor));
        value = Math.min(ratio(border, back), ratio(border, paint(el.parentElement, transparent.slice())));
      } else if (kind === "dot") {
        minimum = 3;
        value = ratio(back, paint(el.parentElement, transparent.slice()));
      } else {
        if (kind === "icon") minimum = 3;
        const colors = kind === "shimmer" && style.backgroundImage !== "none"
          ? style.backgroundImage.match(/(?:rgba?|color)\([^)]*\)/g) : [fg];
        if (!colors?.length) throw new Error("Could not sample " + label);
        value = Math.min(...colors.map((color) => ratio(paint(el, rgba(color)), back)));
      }
      return { label, value, minimum };
    });
  }, samples);
}

async function applyTheme(page, theme) {
  await page.evaluate(async (theme) => (await import("/web/state.ts")).setTheme(theme), theme);
  await page.locator(`html[data-theme="${theme}"]`).waitFor({ state: "attached" });
}

export async function auditContrast(page, origin, note, mod, deletedNote) {
  const failures = [];
  await page.evaluate(async (path) => {
    const { api } = await import("/web/lib/api.ts");
    const { loadTree } = await import("/web/state.ts");
    await api.post("/api/files/delete", { path });
    await loadTree();
  }, deletedNote);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const theme of ["day", "night"]) {
    const rows = [];
    const take = async (...checks) => rows.push(...await measure(page, checks));
    await page.goto(`${origin}/?duo=none#/today`);
    await applyTheme(page, theme);
    await page.locator(".home-v2:not(.today-skeleton)").waitFor();
    // The demo's fixed working pose has no current step until one is supplied.
    await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      store.set({ bots: store.get().bots.map((bot) => bot.state === "working"
        ? { ...bot, activity: "Reading notes" } : bot) });
    });
    await take(
      sample("Home headline", ".home-title"),
      sample("Home date", ".today-date"),
      sample("Home command border", "button.command-field", "border"),
      sample("Home request byline", ".req-who"),
      sample("Home working shimmer", ".team-line.shimmer-text.working", "shimmer"),
      sample("Rail navigation icon", ".ar-btn[data-nav='tasks'] .icon", "icon"),
      sample("Rail working dot", ".ar-dot.working", "dot"),
    );
    await page.locator(".ar-face[data-has-request]").first().click();
    await take(
      sample("Request card byline", ".request-card-name"),
      sample("Request card question", ".request-card-question"),
      sample("Request card answer while resting", ".request-card [data-ask-choice]"),
    );
    await page.keyboard.press("Escape");
    await page.locator(".ar-toggle").click();
    await take(
      sample("Expanded sidebar nav label", ".ar-wide .ar-btn[data-nav='tasks'] .ar-word"),
      sample("Expanded sidebar switch", ".ar-wide .side-switch button[aria-selected='true']"),
    );
    const sidebar = page.locator(".ar-wide");
    await sidebar.getByRole("tab", { name: "Files" }).click();
    await sidebar.getByRole("button", { name: "Recently deleted" }).click();
    await take(sample(".deleted-row-folder", `.deleted-row[data-path="${deletedNote}"] .deleted-row-folder`));
    await page.getByRole("button", { name: "Close recently deleted" }).click();
    await sidebar.getByRole("tab", { name: "Agents" }).click();
    await page.keyboard.press(`${mod}+k`);
    await page.locator(".command-bar").waitFor();
    await page.locator(".command-bar").evaluate((bar) => Promise.allSettled(bar.getAnimations().map((animation) => animation.finished)));
    await page.locator(".command-bar .cb-input").blur();
    await take(
      sample("Command bar field border", ".command-bar .cb-field", "border"),
      sample("Command bar placeholder", ".command-bar .cb-input", "placeholder"),
      sample("Command bar selected option", ".command-bar .item.active"),
      sample("Command bar mode border", ".cb-modes .chip[aria-pressed='false']", "border"),
    );
    await page.keyboard.press("Escape");
    await page.goto(`${origin}/?duo=none#/needs`);
    await take(
      sample("Needs progress", ".needs-place"),
      sample("Needs request", ".needs-request"),
      sample("Needs answer while resting", ".needs-actions .needs-choice"),
    );
    await page.goto(`${origin}/?duo=none#/p/${encodeURI(note)}`);
    await page.locator(".page-body p").first().waitFor();
    await take(
      sample("Agent page title", ".page-agent"),
      sample("Agent page breadcrumb", ".crumbs"),
      sample("Agent page dock action", ".companion-dock .dock-send .icon", "icon"),
    );
    await page.evaluate(async () => {
      const { store } = await import("/web/state.ts");
      const { page, user } = store.get();
      store.set({ notes: ["draft", "declined", "applied", "failed", "unresolved"].map((status, i) => {
        const line = 3 + i * 2;
        return { path: page.path, doc_blob: page.hash, user_id: user.id, status, tool: "select",
          anchor: { lines: [line, line] }, created_at: "2026-12-06", instruction: "Check this paragraph",
          client_key: "l6-contrast-" + i, annotation_id: "l6-contrast-" + i };
      }) });
    });
    await take(...["draft", "declined", "applied", "failed", "unresolved"].map((status) =>
      sample(`Comment ${status} pin`, `.pin.${status} .pin-mark`)));
    await page.locator(".pin.draft").click();
    await take(
      sample("Comment sheet target", ".comment-pop .target strong"),
      sample("Comment sheet recipient", ".comment-pop .target > span"),
      sample("Comment sheet field", ".comment-pop textarea", "border"),
      sample("Comment chip border", ".comment-pop .chip", "border"),
    );
    await page.keyboard.press("Escape");
    await page.locator(".companion-dock").click();
    await page.locator(".bot-pane .composer textarea").fill("Ready to send");
    await take(
      sample("Drawer chat name", ".bot-head .name"),
      sample("Drawer close icon", ".bot-head .companion-close-btn .icon", "icon"),
      sample("Drawer composer border", ".bot-pane .composer-box", "border"),
      sample("Drawer composer placeholder", ".bot-pane .composer textarea", "placeholder"),
      sample("Drawer send icon", ".bot-pane .composer .send-btn .icon", "icon"),
      sample("Drawer model selector", ".bot-pane .composer .model-chip"),
    );
    console.log(`    ${theme}: ${rows.map(({ label, value }) => `${label} ${value.toFixed(2)}`).join(" | ")}`);
    failures.push(...rows.filter(({ value, minimum }) => value < minimum)
      .map(({ label, value, minimum }) => `${theme} ${label}: ${value.toFixed(2)}:1 < ${minimum}:1`));
  }
  assert.deepEqual(failures, [], "Day and Night One Canvas contrast meets WCAG AA");
}
