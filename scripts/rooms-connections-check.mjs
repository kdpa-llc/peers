/**
 * Bounded browser check for owner-only outside assistant Connections & Review UI (#35).
 * Compatible with scripts/rooms-fixture.mjs using synthetic disposable fixtures and deterministic
 * mocked API responses. Never prints linking codes or credentials to stdout/stderr.
 *
 *   PEERS_PLAYWRIGHT=/path/to/node_modules/playwright node scripts/rooms-connections-check.mjs
 */
import assert from "node:assert/strict";
import { fixture, playwright } from "./rooms-fixture.mjs";

const deadline = setTimeout(() => { throw new Error("Connections check exceeded 180 seconds"); }, 180_000);
const results = [];
const pageErrors = [];

async function step(name, fn) {
  try {
    await fn();
    results.push(["✔", name]);
    console.log(`  ✔ ${name}`);
  } catch (err) {
    results.push(["✖", name]);
    // Keep failure output free of any synthetic one-time linking codes.
    const msg = String(err?.message ?? err).split("\n")[0].replace(/SYNTH-[A-Z0-9-]+/g, "[redacted]");
    console.log(`  ✖ ${name}: ${msg}`);
    if (process.env.DEBUG_ROOMS && err?.stack) {
      console.log(err.stack.replace(/SYNTH-[A-Z0-9-]+/g, "[redacted]"));
    }
  }
}

function watch(page) {
  page.on("pageerror", (err) => pageErrors.push(err.message));
}

async function apiJson(page, method, path, body) {
  return page.evaluate(async ([m, p, b]) => {
    const res = await fetch(p, {
      method: m,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Peers": "1" },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  }, [method, path, body]);
}

/**
 * Require the real rooms-connections.css stylesheet to be loaded without any test-side injection.
 */
async function verifyConnectionsStylesLoaded(page) {
  const styles = await page.evaluate(() => {
    const pane = document.querySelector("#settings-connections");
    const toolbar = document.querySelector("#settings-connections .conn-toolbar");
    return {
      rooms: document.documentElement.dataset.rooms ?? "",
      paneDisplay: pane ? getComputedStyle(pane).display : "",
      toolbarDisplay: toolbar ? getComputedStyle(toolbar).display : "",
    };
  });
  assert.ok(styles.rooms.includes("account"), `Rooms account feature active (got "${styles.rooms}")`);
  assert.equal(styles.paneDisplay, "flex", "real rooms-connections.css loaded (pane)");
  assert.equal(styles.toolbarDisplay, "flex", "real rooms-connections.css loaded (toolbar)");
}

function createMockBackend(baseNow) {
  let seq = 1;
  const state = {
    vaultConnections: true,
    endpoint: "https://mcp.example.invalid/mcp",
    connectionsGetCalls: 0,
    shareCalls: 0,
    applyCalls: 0,
    reviewCalls: 0,
    todayCalls: 0,
    failNextApply: null, // "conflict" | "ambiguous" | null
    failNextUndo: null,  // "conflict" | null
    lastShareBody: null,
    lastLinkCode: null,
    connections: [
      {
        id: "conn-grok-1",
        client: "grok",
        label: "Demo Grok",
        state: "linked",
        expires_at: baseNow + 6 * 86_400_000,
        used: 14,
        limit: 100,
        last_read: baseNow - 12 * 60_000,
        shares: [
          {
            id: "share-1",
            path: "Projects/Website Relaunch/Launch plan.md",
            label: "Launch checklist",
            heading: 12,
            state: "outdated",
            capture: true,
            changes: true,
          },
        ],
      },
      {
        id: "conn-claude-1",
        client: "claude",
        label: "Demo Claude",
        state: "linked",
        expires_at: baseNow + 10 * 86_400_000,
        used: 3,
        limit: 150,
        last_read: baseNow - 40 * 60_000,
        shares: [
          {
            id: "share-2",
            path: "Projects/Website Relaunch/Launch plan.md",
            label: "Launch checklist",
            heading: 12,
            state: "current",
            capture: false,
            changes: true,
          },
        ],
      },
    ],
    proposals: [
      {
        id: "prop-1",
        connection_id: "conn-grok-1",
        client: "grok",
        label: "Demo Grok",
        path: "Projects/Website Relaunch/Launch plan.md",
        summary: "Add task: Test the preview on a phone",
        reason: "Requested during website launch check",
        state: "pending",
        created_at: baseNow - 5 * 60_000,
        expires_at: baseNow + 12 * 3_600_000,
        edited: false,
        can_undo: false,
      },
      {
        id: "prop-2",
        connection_id: "conn-claude-1",
        client: "claude",
        label: "Demo Claude",
        path: "Projects/Website Relaunch/Launch plan.md",
        summary: "Add task: Check responsive phone layout",
        reason: "Covers mobile QA before launch",
        state: "pending",
        created_at: baseNow - 3 * 60_000,
        expires_at: baseNow + 12 * 3_600_000,
        edited: false,
        can_undo: false,
      },
    ],
    activity: [
      {
        id: "act-1",
        connection_id: "conn-grok-1",
        at: baseNow - 12 * 60_000,
        action: "peers_read",
        outcome: "ok",
      },
      {
        id: "act-2",
        connection_id: "conn-grok-1",
        at: baseNow - 5 * 60_000,
        action: "peers_propose_capture",
        outcome: "ok",
      },
    ],
  };

  async function install(page) {
    await page.route("**/api/state*", async (route) => {
      const res = await route.fetch();
      const json = await res.json();
      if (json?.vault) {
        if (state.vaultConnections) json.vault.connections = true;
        else delete json.vault.connections;
      }
      if (json?.today && typeof json.today === "object") {
        if (state.vaultConnections) json.today.connection_reviews = state.proposals.filter((p) => p.state === "pending");
        else delete json.today.connection_reviews;
      }
      await route.fulfill({ status: res.status(), json });
    });

    await page.route("**/api/today*", async (route) => {
      state.todayCalls++;
      const res = await route.fetch();
      const json = await res.json();
      if (state.vaultConnections) json.connection_reviews = state.proposals.filter((p) => p.state === "pending");
      else delete json.connection_reviews;
      await route.fulfill({ status: res.status(), json });
    });

    await page.route("**/api/connections", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      state.connectionsGetCalls++;
      return route.fulfill({
        json: {
          endpoint: state.endpoint,
          connections: state.connections,
          proposals: state.proposals,
          activity: state.activity,
        },
      });
    });

    await page.route("**/api/connections/*", async (route) => {
      const verb = new URL(route.request().url()).pathname.split("/").pop();
      const body = route.request().postDataJSON() ?? {};

      if (verb === "link") {
        if (!state.endpoint) return route.fulfill({ status: 400, json: { error: "External listener disabled" } });
        const id = `conn-new-${seq++}`;
        const code = `SYNTH-CODE-${1000 + seq}`;
        state.lastLinkCode = code;
        const expires_at = baseNow + 10 * 60_000;
        state.connections.unshift({
          id,
          client: body.client,
          label: body.label,
          state: "pending",
          expires_at: baseNow + body.days * 86_400_000,
          used: 0,
          limit: body.limit,
          shares: [],
        });
        state.activity.unshift({ id: `act-${seq++}`, connection_id: id, at: baseNow, action: "link", outcome: "ok" });
        return route.fulfill({ json: { id, code, client_id: "demo-id", client_secret: "fictitious-credential", expires_at, endpoint: state.endpoint } });
      }

      if (verb === "pause") {
        const c = state.connections.find((x) => x.id === body.id);
        if (c) { c.state = "paused"; c.shares = []; }
        for (const p of state.proposals) {
          if (p.connection_id === body.id && p.state === "pending") p.state = "cancelled";
        }
        state.activity.unshift({ id: `act-${seq++}`, connection_id: body.id, at: baseNow, action: "pause", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "resume") {
        const c = state.connections.find((x) => x.id === body.id);
        if (c) { c.state = "linked"; c.shares = []; }
        state.activity.unshift({ id: `act-${seq++}`, connection_id: body.id, at: baseNow, action: "resume", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "revoke") {
        const c = state.connections.find((x) => x.id === body.id);
        if (c) { c.state = "revoked"; c.shares = []; }
        for (const p of state.proposals) {
          if (p.connection_id === body.id && p.state === "pending") p.state = "cancelled";
        }
        state.activity.unshift({ id: `act-${seq++}`, connection_id: body.id, at: baseNow, action: "revoke", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "disconnect_all") {
        for (const c of state.connections) {
          if (c.state !== "revoked" && c.state !== "expired") {
            c.state = "revoked";
            c.shares = [];
          }
        }
        for (const p of state.proposals) { if (p.state === "pending") p.state = "cancelled"; }
        state.activity.unshift({ id: `act-${seq++}`, connection_id: "all", at: baseNow, action: "disconnect_all", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "renew") {
        const c = state.connections.find((x) => x.id === body.id);
        if (!c || c.state !== "linked" || c.expires_at <= baseNow) {
          return route.fulfill({ status: 400, json: { error: "Only active linked connections can be renewed." } });
        }
        c.expires_at = baseNow + body.days * 86_400_000;
        c.limit = body.limit;
        state.activity.unshift({ id: `act-${seq++}`, connection_id: body.id, at: baseNow, action: "renew", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "preview") {
        const isSection = typeof body.heading === "number";
        const allHeadings = [
          { line: 5, title: "Goals" },
          { line: 12, title: "Launch checks" },
        ];
        // Match real server assistantView: a section preview returns only headings within that subtree.
        const headings = isSection
          ? allHeadings.filter((hd) => hd.line === body.heading)
          : allHeadings;
        const sectionText = body.heading === 5
          ? "## Goals\nShip cleanly and verify accessibility."
          : "## Launch checks\n- [ ] Verify the preview link\n- [ ] Confirm mobile spacing";
        return route.fulfill({
          json: {
            path: body.path,
            ...(isSection ? { heading: body.heading } : {}),
            headings,
            start: isSection ? body.heading : 1,
            end: isSection ? body.heading + 12 : 42,
            text: isSection
              ? sectionText
              : "# Launch plan\n## Goals\nShip cleanly.\n## Launch checks\n- [ ] Verify the preview link",
            tasks: [
              {
                title: "Verify the preview link",
                line: 14,
                todo: "NEXT",
                scheduled: "2026-12-16",
                deadline: "2026-12-20",
                repeater: "+1w",
              },
            ],
            writable: true,
            warning: "Preview reflects the current saved revision. Later edits pause sharing until reviewed.",
            version: `ver-${isSection ? body.heading : "all"}-${seq}`,
          },
        });
      }

      if (verb === "share") {
        state.shareCalls++;
        state.lastShareBody = body;
        const c = state.connections.find((x) => x.id === body.id);
        if (c) {
          if (body.capture) {
            for (const s of c.shares) { if (s.path !== body.path) s.capture = false; }
          }
          c.shares = c.shares.filter((s) => s.path !== body.path);
          c.shares.push({
            id: `share-${seq++}`,
            path: body.path,
            label: body.label,
            ...(body.heading !== undefined ? { heading: body.heading } : {}),
            state: "current",
            capture: Boolean(body.capture),
            changes: Boolean(body.changes),
          });
        }
        state.activity.unshift({ id: `act-${seq++}`, connection_id: body.id, at: baseNow, action: "share", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "unshare") {
        const c = state.connections.find((x) => x.id === body.id);
        if (c) c.shares = c.shares.filter((s) => s.id !== body.space_id);
        state.activity.unshift({ id: `act-${seq++}`, connection_id: body.id, at: baseNow, action: "unshare", outcome: "ok" });
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "review") {
        state.reviewCalls++;
        const p = state.proposals.find((x) => x.id === body.id);
        if (!p) return route.fulfill({ status: 404, json: { error: "Proposal not found" } });
        const original = p.id === "prop-1" ? "Test the preview on a phone" : "Check responsive phone layout";
        const effective = typeof body.edit === "string" && body.edit.trim() ? body.edit.trim() : original;
        return route.fulfill({
          json: {
            proposal: p,
            before: "## Launch checks\n- [ ] Verify the preview link",
            after: `## Launch checks\n- [ ] Verify the preview link\n- [ ] ${effective}`,
            kind: "task",
            original,
            review: `rev-token-${p.id}-${effective.length}-${seq++}`,
            competing: state.proposals.filter((x) => x.id !== p.id && x.state === "pending" && x.path === p.path),
            affected: ["Grok Bot · Demo Grok", "Claude · Demo Claude"],
          },
        });
      }

      if (verb === "apply") {
        state.applyCalls++;
        if (state.failNextApply === "conflict") {
          state.failNextApply = null;
          return route.fulfill({ status: 409, json: { error: "Source changed since review" } });
        }
        if (state.failNextApply === "ambiguous") {
          state.failNextApply = null;
          return route.fulfill({ status: 504, json: { error: "Gateway timeout" } });
        }
        const p = state.proposals.find((x) => x.id === body.id);
        if (p) {
          p.state = "saved";
          p.edited = typeof body.edit === "string" && body.edit.length > 0;
          p.can_undo = true;
          for (const other of state.proposals) {
            if (other.id !== p.id && other.path === p.path && other.state === "pending") other.state = "outdated";
          }
          for (const c of state.connections) {
            for (const s of c.shares) { if (s.path === p.path) s.state = "outdated"; }
          }
        }
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "decline") {
        const p = state.proposals.find((x) => x.id === body.id);
        if (p) { p.state = "declined"; p.can_undo = false; }
        return route.fulfill({ json: { ok: true } });
      }

      if (verb === "undo") {
        if (state.failNextUndo === "conflict") {
          state.failNextUndo = null;
          return route.fulfill({ status: 409, json: { error: "A newer edit changed this file" } });
        }
        const p = state.proposals.find((x) => x.id === body.id);
        if (p) { p.state = "reverted"; p.can_undo = false; }
        return route.fulfill({ json: { ok: true } });
      }

      return route.fulfill({ status: 404, json: { error: `Unknown verb ${verb}` } });
    });
  }

  return { state, install };
}

const browser = await playwright()[process.env.ROOMS_BROWSER || "chromium"].launch();
const fx = await fixture({ states: "" });
const { origin } = fx;
const baseNow = Date.parse("2026-12-11T18:15:00.000Z");

try {
  const mock = createMockBackend(baseNow);
  const { page, ctx: desk } = await fx.connect(browser, {
    width: 1280,
    height: 900,
    rooms: "all",
    hash: "#/settings",
    init: (p) => mock.install(p),
  });
  watch(page);

  async function gotoRoute(p, pathAndHash) {
    await p.goto("about:blank");
    await p.goto(`${origin}${pathAndHash}`, { waitUntil: "domcontentloaded" });
    await p.waitForFunction(() => document.querySelector(".settings, .rooms-home, .today"), null, { timeout: 15_000 });
  }

  await step("old server (vault.connections absent) and legacy UI (?rooms=off) hide Connections without loading Rooms CSS", async () => {
    mock.state.vaultConnections = false;
    await gotoRoute(page, "/?rooms=all#/settings");
    await page.locator(".rooms-settings").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('.rooms-settings-row[data-section="connections"]').count(), 0);
    assert.equal(await page.locator("#settings-connections").count(), 0);

    mock.state.vaultConnections = true;
    await gotoRoute(page, "/?rooms=off#/settings");
    await page.locator(".settings-nav").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator("#settings-connections").count(), 0);
    assert.equal(await page.locator('link[href$="rooms-connections.css"]').count(), 0, "legacy UI does not load rooms-connections.css");
  });

  await step("member account hides Connections in Settings and suppresses Home pending reviews", async () => {
    const jo = (await apiJson(page, "POST", "/api/users", { name: "Jo", role: "member" })).json.user;
    const pairCode = (await apiJson(page, "POST", "/api/pairing-codes", { user_id: jo.id })).json.code;
    const memberCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const mp = await memberCtx.newPage();
    mp.setDefaultTimeout(8500);
    watch(mp);
    const redeemed = await memberCtx.request.post(`${origin}/api/pair`, {
      data: { code: pairCode, name: "Member browser" },
      headers: { "X-Peers": "1" },
    });
    assert.equal(redeemed.status(), 200);
    await mock.install(mp);

    await gotoRoute(mp, "/?rooms=all#/settings");
    await mp.locator(".rooms-settings").waitFor({ timeout: 10_000 });
    assert.equal(await mp.locator('.rooms-settings-row[data-section="connections"]').count(), 0);
    assert.equal(await mp.locator("#settings-connections").count(), 0);

    await gotoRoute(mp, "/?rooms=all#/today");
    await mp.locator(".rooms-home").waitFor({ timeout: 10_000 });
    assert.equal(await mp.locator("[data-conn-home-reviews]").count(), 0, "member Home suppresses connection reviews");

    await memberCtx.close();
  });

  await step("owner links assistant with scope/callback/clipboard warnings, lazy-fetches Connections, and clears credentials/DOM/modals on leave, background expiry and account loss", async () => {
    const getsBeforeSettings = mock.state.connectionsGetCalls;
    await gotoRoute(page, "/?rooms=all#/settings");
    await page.locator(".rooms-settings").waitFor({ timeout: 10_000 });
    assert.equal(mock.state.connectionsGetCalls, getsBeforeSettings, "opening Settings on Appearance does not fetch /api/connections");

    await page.locator('.rooms-settings-row[data-section="connections"]').click();
    const pane = page.locator("#settings-connections");
    await pane.locator(".conn-toolbar").waitFor({ timeout: 10_000 });
    await verifyConnectionsStylesLoaded(page);
    assert.equal(mock.state.connectionsGetCalls, getsBeforeSettings + 1, "entering Connections fetches /api/connections once");

    await pane.getByRole("button", { name: "Link assistant" }).click();
    const linkModal = page.locator('[data-conn-modal="link"]');
    await linkModal.waitFor({ timeout: 5_000 });
    const claudeModalText = await linkModal.innerText();
    assert.match(claudeModalText, /other Claude sessions.*Duet/i);
    assert.match(claudeModalText, /claude\.ai/);
    await linkModal.getByRole("radio", { name: "Grok Bot" }).click();
    const grokModalText = await linkModal.innerText();
    assert.match(grokModalText, /other Grok bots/i);
    assert.match(grokModalText, /www\.cursor\.com/);
    await linkModal.getByRole("radio", { name: "Claude" }).click();
    await linkModal.getByLabel("Account label").fill("Notebook Claude");
    await linkModal.getByRole("button", { name: "14 days" }).click();
    await linkModal.getByRole("button", { name: "250/day" }).click();
    await linkModal.getByRole("button", { name: "Create one-time code" }).click();

    const secretCard = pane.locator('[data-conn-link-code="active"]');
    await secretCard.waitFor({ timeout: 5_000 });
    const secretText = await secretCard.innerText();
    assert.match(secretText, /Shown once/);
    assert.match(secretText, /authorization screen/i);
    assert.match(secretText, /client ID and secret/i);
    assert.match(secretText, /claude\.ai/);
    assert.match(secretText, /Clipboard caution/i);
    assert.ok(!secretText.includes("fictitious-credential"), "Client secret starts hidden");
    await secretCard.getByLabel("Reveal client secret").click();
    assert.ok((await secretCard.innerText()).includes("fictitious-credential"));
    await secretCard.getByLabel("Reveal client secret").click();
    assert.match(secretText, /never paste it into a chat/i);
    assert.equal(await secretCard.locator('[data-conn-secret-code="1"]').innerText(), mock.state.lastLinkCode);

    // Zero leakage into URL or browser storage (#35).
    const leaked = await page.evaluate((code) => {
      const storageDump = [
        ...Object.values(localStorage),
        ...Object.values(sessionStorage),
        location.href,
      ].join(" ");
      return storageDump.includes(code) || storageDump.includes("fictitious-credential");
    }, mock.state.lastLinkCode);
    assert.equal(leaked, false, "one-time linking code must never enter URL or browser storage");

    // Backgrounded beyond expiry clears credential card immediately on visibilitychange without relying on setTimeout (#35).
    await page.clock.setSystemTime(baseNow + 11 * 60_000);
    await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.equal(await pane.locator('[data-conn-link-code="active"]').count(), 0, "credential card cleared when backgrounded beyond expiry");
    await page.clock.setSystemTime(baseNow);

    // Switching to another Settings section clears credential card AND sensitive DOM immediately (#35).
    await pane.getByRole("button", { name: "Link assistant" }).click();
    await linkModal.getByLabel("Account label").fill("Section Leave Claude");
    await linkModal.getByRole("button", { name: "Create one-time code" }).click();
    await secretCard.waitFor({ timeout: 5_000 });
    await page.locator('.rooms-settings-row[data-section="people"]').click();
    assert.equal(await pane.locator('[data-conn-link-code="active"]').count(), 0, "code cleared immediately on section leave");
    assert.equal(await pane.locator(".conn-card, .conn-proposal-row").count(), 0, "sensitive connection cards cleared on section leave");
    assert.equal((await pane.locator(".conn-body").textContent() ?? "").trim(), "", "conn-body emptied on section leave");
    await page.locator('.rooms-settings-row[data-section="connections"]').click();
    await pane.locator(".conn-toolbar").waitFor({ timeout: 10_000 });
    assert.equal(await pane.locator('[data-conn-link-code="active"]').count(), 0, "code stays cleared on return");

    // Dismiss button clears the one-time code immediately.
    await pane.getByRole("button", { name: "Link assistant" }).click();
    await linkModal.getByLabel("Account label").fill("Second Claude");
    await linkModal.getByRole("button", { name: "Create one-time code" }).click();
    await secretCard.waitFor({ timeout: 5_000 });
    await secretCard.getByRole("button", { name: "Done — hide code" }).click();
    assert.equal(await pane.locator('[data-conn-link-code="active"]').count(), 0, "code cleared on dismiss");

    // Account loss / role demotion clears credential card AND disposes open share modal & preview text immediately.
    const usersRes = await apiJson(page, "GET", "/api/users");
    const jo = usersRes.json.users.find((u) => u.name === "Jo");
    // Promote Jo so Sam is not the sole owner, then open a code + share preview as Sam and demote Sam.
    await apiJson(page, "PATCH", `/api/users/${jo.id}`, { role: "owner" });
    await pane.getByRole("button", { name: "Link assistant" }).click();
    await linkModal.getByLabel("Account label").fill("Temp Link");
    await linkModal.getByRole("button", { name: "Create one-time code" }).click();
    await secretCard.waitFor({ timeout: 5_000 });

    const claudeCard = pane.locator('[data-connection-id="conn-claude-1"]');
    await claudeCard.getByRole("button", { name: "Share a note" }).click();
    const shareModal = page.locator('[data-conn-modal="share"]');
    await shareModal.waitFor({ timeout: 5_000 });
    await shareModal.locator('[data-share-path="Projects/Website Relaunch/Launch plan.md"]').click();
    await shareModal.locator(".conn-preview-text").waitFor({ timeout: 5_000 });

    const sam = usersRes.json.current;
    await apiJson(page, "PATCH", `/api/users/${sam.id}`, { role: "member" });
    await page.waitForFunction(() => !document.querySelector("#settings-connections"), null, { timeout: 10_000 });
    assert.equal(await page.locator('[data-conn-link-code="active"]').count(), 0, "code cleared on role loss");
    assert.equal(await page.locator('[data-conn-modal="share"]').count(), 0, "share modal disposed on role loss");
    assert.equal(await page.locator(".conn-preview-text").count(), 0, "preview text cleared on role loss");

    // Restore Sam as owner using direct app call on server fixture.
    fx.app.updateUser(sam.id, { role: "owner" });
    fx.app.updateUser(jo.id, { role: "member" });
    await gotoRoute(page, "/?rooms=all#/settings");
    await page.locator('.rooms-settings-row[data-section="connections"]').waitFor({ timeout: 10_000 });
  });

  await step("source picker requires explicit public label, keeps outline on sibling sections, resets on changes, discloses vault time zone, confirms replace and unshares", async () => {
    await page.locator('.rooms-settings-row[data-section="connections"]').click();
    const pane = page.locator("#settings-connections");
    const claudeCard = pane.locator('[data-connection-id="conn-claude-1"]');
    await claudeCard.waitFor({ timeout: 10_000 });
    await claudeCard.getByRole("button", { name: "Share a note" }).click();
    const shareModal = page.locator('[data-conn-modal="share"]');
    await shareModal.waitFor({ timeout: 5_000 });

    await shareModal.getByLabel("Filter vault notes").fill("launch");
    const launchBtn = shareModal.locator('[data-share-path="Projects/Website Relaunch/Launch plan.md"]');
    await launchBtn.waitFor({ timeout: 5_000 });
    await launchBtn.click();

    await shareModal.locator(".conn-preview-text").waitFor({ timeout: 5_000 });
    const previewBody = await shareModal.innerText();
    assert.match(previewBody, /Intended recipient/i);
    assert.match(previewBody, /Claude · Demo Claude/);
    assert.match(previewBody, /claude\.ai/);
    assert.match(previewBody, /Verify the preview link/);
    assert.match(previewBody, /NEXT/);
    assert.match(previewBody, /Scheduled 2026-12-16/);
    assert.match(previewBody, /Deadline 2026-12-20/);
    assert.match(previewBody, /Repeats \+1w/);
    assert.match(previewBody, /vault time zone/i, "task changes discloses vault time zone");

    // New share: public label starts blank (never auto-filled from path) and blocks blank submit (#33/#35).
    const labelInput = shareModal.getByLabel("Public label");
    assert.equal(await labelInput.inputValue(), "", "new share public label starts blank");
    const sharesBeforeBlank = mock.state.shareCalls;
    await shareModal.getByRole("button", { name: "Share this preview" }).click();
    assert.equal(mock.state.shareCalls, sharesBeforeBlank, "blank public label cannot submit share");
    assert.match(await shareModal.locator('.conn-error[role="alert"]').innerText(), /public label/i);

    // Read-only by default: both checkboxes start unchecked.
    const capCheck = shareModal.getByLabel(/Allow capture proposals/);
    const chgCheck = shareModal.getByLabel(/Allow task change proposals/);
    assert.equal(await capCheck.isChecked(), false, "capture defaults unchecked");
    assert.equal(await chgCheck.isChecked(), false, "changes defaults unchecked");

    // Fill label and check permissions, then change heading -> resets permissions & label, while keeping sibling outline.
    await labelInput.fill("Temporary label");
    await capCheck.check();
    await chgCheck.check();
    const scopeSelect = shareModal.getByLabel("Section to share");
    await scopeSelect.selectOption("12");
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="share"] .conn-preview-text')?.textContent?.includes("Confirm mobile spacing"));
    assert.equal(await shareModal.getByLabel("Public label").inputValue(), "", "changing heading resets public label");
    assert.equal(await shareModal.getByLabel(/Allow capture proposals/).isChecked(), false, "changing heading resets capture");
    assert.equal(await shareModal.getByLabel(/Allow task change proposals/).isChecked(), false, "changing heading resets task changes");

    // Initial whole-page outline stays available while selecting sibling headings.
    const optionValues = await shareModal.getByLabel("Section to share").locator("option").evaluateAll((els) => els.map((e) => e.value));
    assert.deepEqual(optionValues, ["", "5", "12"], "sibling heading 5 remains selectable after choosing heading 12");
    await shareModal.getByLabel("Section to share").selectOption("5");
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="share"] .conn-preview-text')?.textContent?.includes("Ship cleanly and verify accessibility"));

    // Changing note resets permissions & label too.
    await shareModal.getByLabel("Public label").fill("Goals draft");
    await shareModal.getByLabel(/Allow capture proposals/).check();
    await shareModal.getByLabel("Filter vault notes").fill("garden");
    const gardenBtn = shareModal.locator('[data-share-path="Projects/Garden beds.org"]');
    await gardenBtn.waitFor({ timeout: 5_000 });
    await gardenBtn.click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="share"] .conn-path')?.textContent?.includes("Garden beds.org"));
    assert.equal(await shareModal.getByLabel("Public label").inputValue(), "", "changing note resets public label");
    assert.equal(await shareModal.getByLabel(/Allow capture proposals/).isChecked(), false, "changing note resets capture");

    // Switch back to Launch plan.md heading 12, enter explicit public label, and share.
    await shareModal.getByLabel("Filter vault notes").fill("launch");
    await launchBtn.click();
    await shareModal.locator(".conn-preview-text").waitFor({ timeout: 5_000 });
    await shareModal.getByLabel("Section to share").selectOption("12");
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="share"] .conn-preview-text')?.textContent?.includes("Confirm mobile spacing"));

    await shareModal.getByLabel(/Allow capture proposals/).check();
    await shareModal.getByLabel("Public label").fill("Launch checks QA");
    const sharesBeforeCommit = mock.state.shareCalls;
    await shareModal.getByRole("button", { name: "Share this preview" }).click();

    // Same path already shared on Demo Claude -> must confirm replacement.
    const replaceDialog = page.locator(".modal").filter({ hasText: "Replace existing share?" }).last();
    await replaceDialog.waitFor({ timeout: 5_000 });
    assert.match(await replaceDialog.innerText(), /Claude · Demo Claude/);
    await replaceDialog.getByRole("button", { name: "Replace share" }).click();
    await shareModal.waitFor({ state: "detached", timeout: 5_000 });
    assert.equal(mock.state.shareCalls, sharesBeforeCommit + 1, "single share submission");
    assert.equal(mock.state.lastShareBody.label, "Launch checks QA");
    assert.equal(mock.state.lastShareBody.heading, 12);
    assert.equal(mock.state.lastShareBody.capture, true);

    // Reviewing/updating the same share preserves its existing public label while defaulting permissions unchecked.
    const updatedRow = claudeCard.locator(".conn-share-row").filter({ hasText: "Launch checks QA" });
    await updatedRow.waitFor({ timeout: 5_000 });
    await updatedRow.getByRole("button", { name: "Update share" }).click();
    await shareModal.waitFor({ timeout: 5_000 });
    await shareModal.locator(".conn-preview-text").waitFor({ timeout: 5_000 });
    assert.equal(await shareModal.getByLabel("Public label").inputValue(), "Launch checks QA", "reviewing same share keeps existing public label");
    assert.equal(await shareModal.getByLabel(/Allow capture proposals/).isChecked(), false, "reviewing same share still defaults read-only");
    await shareModal.getByRole("button", { name: "Cancel" }).click();
    await shareModal.waitFor({ state: "detached", timeout: 5_000 });

    // Stop sharing (unshare).
    await updatedRow.getByRole("button", { name: "Stop sharing" }).click();
    const stopDialog = page.locator(".modal").filter({ hasText: "Stop sharing" }).last();
    await stopDialog.waitFor({ timeout: 5_000 });
    await stopDialog.getByRole("button", { name: "Stop sharing" }).click();
    await page.waitForFunction(() => !document.querySelector('[data-connection-id="conn-claude-1"] .conn-share-row'));
  });

  await step("Home pending cards (ordinary Rooms) open shared review modal with edit re-review, no Enter submit, conflict, ambiguous refresh, apply and guarded undo", async () => {
    await gotoRoute(page, "/?rooms=all#/today");
    const homeGroup = page.locator("[data-conn-home-reviews]");
    await homeGroup.waitFor({ timeout: 10_000 });
    assert.match(await homeGroup.innerText(), /Assistant proposals/);
    assert.match(await homeGroup.innerText(), /Test the preview on a phone/);

    await homeGroup.locator('[data-proposal-id="prop-1"]').click();
    const modal = page.locator('[data-conn-modal="review"]');
    await modal.waitFor({ timeout: 5_000 });
    await modal.locator(".conn-diff-grid").waitFor({ timeout: 5_000 });

    // Focus must NOT default to Apply, and pressing Enter must NOT submit Apply.
    const focusedText = await page.evaluate(() => document.activeElement?.textContent ?? "");
    assert.doesNotMatch(focusedText, /Apply this edit/);
    const callsBeforeEnter = mock.state.applyCalls;
    await page.keyboard.press("Enter");
    assert.equal(mock.state.applyCalls, callsBeforeEnter, "Enter never submits Apply");

    // Competing proposal visible and switchable.
    assert.match(await modal.innerText(), /competing proposal/i);
    await modal.getByRole("button", { name: "Compare" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Check responsive phone layout"));
    // Switch back to prop-1 via Compare.
    await modal.getByRole("button", { name: "Compare" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Test the preview on a phone"));

    // Edit draft hides Apply until Preview edit returns a fresh review.
    await modal.getByRole("button", { name: "Edit draft" }).click();
    assert.equal(await modal.getByRole("button", { name: "Apply this edit" }).count(), 0, "Apply unavailable while editing");
    const editInput = modal.getByLabel("Revised task text");
    await editInput.fill("Test preview on 320px and Duo");
    await editInput.press("Enter");
    assert.equal(await modal.getByRole("button", { name: "Apply this edit" }).count(), 0, "Enter in edit box never applies");
    await modal.getByRole("button", { name: "Preview edit" }).click();
    await modal.locator(".conn-original").waitFor({ timeout: 5_000 });
    assert.match(await modal.innerText(), /Test preview on 320px and Duo/);
    assert.match(await modal.innerText(), /Original suggestion/);

    // Conflict on Apply shows "Changed since review · compare again".
    mock.state.failNextApply = "conflict";
    await modal.getByRole("button", { name: "Apply this edit" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Changed since review"));
    await modal.getByRole("button", { name: "Reload review" }).click();
    await modal.locator(".conn-diff-grid").waitFor({ timeout: 5_000 });

    // Ambiguous network error refreshes receipts and NEVER blindly retries Apply.
    mock.state.failNextApply = "ambiguous";
    const callsBeforeAmbiguous = mock.state.applyCalls;
    await modal.getByRole("button", { name: "Apply this edit" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("not retrying automatically"));
    assert.equal(mock.state.applyCalls, callsBeforeAmbiguous + 1, "no blind retry on ambiguous failure");

    // Reload clean review and apply successfully -> Home refreshes via loadToday, guarded Undo works.
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    await homeGroup.locator('[data-proposal-id="prop-1"]').click();
    await modal.locator(".conn-diff-grid").waitFor({ timeout: 5_000 });
    const todayBeforeApply = mock.state.todayCalls;
    await modal.getByRole("button", { name: "Apply this edit" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Edit saved in Peers"));
    assert(mock.state.todayCalls > todayBeforeApply, "loadToday refreshes Home after Apply");

    // Guarded Undo conflict first, then clean Undo.
    mock.state.failNextUndo = "conflict";
    await modal.getByRole("button", { name: "Undo edit" }).click();
    const undoConfirm1 = page.locator(".modal").filter({ hasText: "Undo this saved edit?" }).last();
    await undoConfirm1.waitFor({ timeout: 5_000 });
    await undoConfirm1.getByRole("button", { name: "Undo edit" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Another edit followed yours"));

    await modal.getByRole("button", { name: "Undo edit" }).click();
    const undoConfirm2 = page.locator(".modal").filter({ hasText: "Undo this saved edit?" }).last();
    await undoConfirm2.waitFor({ timeout: 5_000 });
    await undoConfirm2.getByRole("button", { name: "Undo edit" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-conn-modal="review"]')?.textContent?.includes("Edit reverted"));
    await modal.getByRole("button", { name: "Done" }).click();
  });

  await step("Duo Folded Book shows pending Home reviews and confines review modal to left segment", async () => {
    // Re-seed one pending proposal for Book check.
    mock.state.proposals.push({
      id: "prop-book",
      connection_id: "conn-grok-1",
      client: "grok",
      label: "Demo Grok",
      path: "Projects/Website Relaunch/Launch plan.md",
      summary: "Add task: Check Book fold review",
      state: "pending",
      created_at: baseNow - 60_000,
      expires_at: baseNow + 3_600_000,
    });
    const bookCtx = await browser.newContext({
      viewport: { width: 951, height: 620 },
      serviceWorkers: "block",
      storageState: await desk.storageState(),
    });
    const bp = await bookCtx.newPage();
    bp.setDefaultTimeout(8500);
    watch(bp);
    await mock.install(bp);
    await gotoRoute(bp, "/?rooms=all&duo=folded-book#/today");
    const bookRight = bp.locator(".home-book-right.rooms-book [data-conn-home-reviews]");
    await bookRight.waitFor({ timeout: 10_000 });
    await bookRight.locator('[data-proposal-id="prop-book"]').click();
    const bookModal = bp.locator(".modal:has(> .conn-review-modal)");
    await bookModal.waitFor({ timeout: 5_000 });
    await bookModal.locator(".conn-diff-grid").waitFor({ timeout: 5_000 });
    const box = await bookModal.boundingBox();
    assert.ok(box, "Book modal has layout box");
    assert(box.x + box.width <= 480, `Book modal stays in left segment (right=${Math.round(box.x + box.width)})`);
    await bookCtx.close();
  });

  await step("lifecycle controls (renew only when linked, pause removes shares, expired requires new link, owner-scoped disconnect all), activity log and disabled endpoint", async () => {
    // Seed an expired account (even with a future grant expires_at, as happens when a 10-minute pending link expires).
    mock.state.connections.push({
      id: "conn-expired-1",
      client: "claude",
      label: "Expired Claude",
      state: "expired",
      expires_at: baseNow + 7 * 86_400_000,
      used: 0,
      limit: 100,
      shares: [],
    });

    await gotoRoute(page, "/?rooms=all#/settings");
    await page.locator('.rooms-settings-row[data-section="connections"]').click();
    const pane = page.locator("#settings-connections");
    const grokCard = pane.locator('[data-connection-id="conn-grok-1"]');
    await grokCard.waitFor({ timeout: 10_000 });

    // Expired account shows no Renew button, never shows "Expires in ...", and explains a new link is required.
    const expiredCard = pane.locator('[data-connection-id="conn-expired-1"]');
    await expiredCard.waitFor({ timeout: 5_000 });
    const expiredText = await expiredCard.innerText();
    assert.match(expiredText, /Expired · new link required/);
    assert.match(expiredText, /create a new link to reconnect/i);
    assert.doesNotMatch(expiredText, /Expires in/i, "expired account never shows future expiry countdown");
    assert.equal(await expiredCard.getByRole("button", { name: /Renew/i }).count(), 0, "expired account hides Renew");

    // Renew limit (available only when linked)
    await grokCard.getByRole("button", { name: "Renew / limit" }).click();
    const renewModal = page.locator('[data-conn-modal="renew"]');
    await renewModal.waitFor({ timeout: 5_000 });
    await renewModal.getByRole("button", { name: "500/day" }).click();
    await renewModal.getByRole("button", { name: "Save grant" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-connection-id="conn-grok-1"]')?.textContent?.includes("14 of 500 daily requests used"));

    // Pause removes shares, cancels pending, and hides Renew / limit
    await grokCard.getByRole("button", { name: "Pause" }).click();
    const pauseDialog = page.locator(".modal").filter({ hasText: "Pause Grok Bot" }).last();
    await pauseDialog.waitFor({ timeout: 5_000 });
    assert.match(await pauseDialog.innerText(), /removes all shares/i);
    await pauseDialog.getByRole("button", { name: "Pause" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-connection-id="conn-grok-1"]')?.classList.contains("is-paused"));
    assert.equal(await grokCard.locator(".conn-share-row").count(), 0, "Pause removes shares");
    assert.equal(await grokCard.getByRole("button", { name: /Renew/i }).count(), 0, "Paused account hides Renew / limit");

    // Resume never reshares
    await grokCard.getByRole("button", { name: "Resume" }).click();
    const resumeDialog = page.locator(".modal").filter({ hasText: "Resume Grok Bot" }).last();
    await resumeDialog.waitFor({ timeout: 5_000 });
    await resumeDialog.getByRole("button", { name: "Resume" }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-connection-id="conn-grok-1"]')?.classList.contains("is-linked"));
    assert.equal(await grokCard.locator(".conn-share-row").count(), 0, "Resume never auto-reshares");

    // Activity visible
    assert.match(await pane.innerText(), /Recent activity/);

    // Disconnect all clarifies it means only this owner's connections in this vault
    await pane.getByRole("button", { name: "Disconnect all my connections" }).click();
    const discDialog = page.locator(".modal").filter({ hasText: "Disconnect all of your connections here?" }).last();
    await discDialog.waitFor({ timeout: 5_000 });
    assert.match(await discDialog.innerText(), /other vault owners/i);
    await discDialog.getByRole("button", { name: "Disconnect my connections" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#settings-connections")?.textContent?.includes("No outside assistants connected"));

    // Null endpoint disables Link assistant
    mock.state.endpoint = null;
    await pane.getByRole("button", { name: "Refresh" }).click();
    await page.waitForFunction(() =>
      document.querySelector("#settings-connections")?.textContent?.includes("Outside access is off"));
    assert.equal(await pane.getByRole("button", { name: "Link assistant" }).count(), 0);
    assert.ok(await pane.getByRole("button", { name: "Preview privately" }).isVisible());
  });

  await step("320px narrow phone, Day/Night/Neutral themes, 44px targets and Duo cover rail containment", async () => {
    mock.state.endpoint = "https://mcp.example.invalid/mcp";
    mock.state.proposals.push({
      id: "prop-narrow",
      connection_id: "conn-claude-1",
      client: "claude",
      label: "Demo Claude",
      path: "Projects/Website Relaunch/Launch plan.md",
      summary: "Add task: Verify 320px layout",
      state: "pending",
      created_at: baseNow - 60_000,
      expires_at: baseNow + 3_600_000,
    });

    const narrowCtx = await browser.newContext({
      viewport: { width: 320, height: 640 },
      serviceWorkers: "block",
      storageState: await desk.storageState(),
    });
    const np = await narrowCtx.newPage();
    np.setDefaultTimeout(8500);
    watch(np);
    await mock.install(np);

    await gotoRoute(np, "/?rooms=all#/settings");
    await np.locator('.rooms-settings-row[data-section="connections"]').click();
    await np.locator("#settings-connections .conn-toolbar").waitFor({ timeout: 10_000 });

    // Check Day, Night and Neutral themes with zero overflow and >=44px button targets.
    for (const [theme, neutral] of [["day", false], ["night", false], ["night", true]]) {
      await np.evaluate(([t, n]) => {
        document.documentElement.dataset.theme = t;
        document.documentElement.toggleAttribute("data-rooms-neutral", n);
      }, [theme, neutral]);
      const overflow = await np.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(overflow <= 1, `no sideways scroll at 320px in ${theme}/${neutral} (${overflow})`);
      const smallBtns = await np.evaluate(() =>
        [...document.querySelectorAll("#settings-connections .conn-btn")]
          .filter((el) => el.getBoundingClientRect().height > 0 && el.getBoundingClientRect().height < 43.5)
          .map((el) => el.textContent?.trim()));
      assert.deepEqual(smallBtns, [], `all buttons >= 44px (${smallBtns.join(", ")})`);
    }
    await narrowCtx.close();

    // Duo closed-portrait with 84pt right cover rail: modal stops before the rail.
    const duoCtx = await browser.newContext({
      viewport: { width: 466, height: 678 },
      serviceWorkers: "block",
      storageState: await desk.storageState(),
    });
    const dp = await duoCtx.newPage();
    dp.setDefaultTimeout(8500);
    watch(dp);
    await mock.install(dp);
    await gotoRoute(dp, "/?rooms=all&duo=closed-portrait&duoRail=right#/today");
    await dp.locator('[data-proposal-id="prop-narrow"]').click();
    const duoModal = dp.locator(".modal:has(> .conn-review-modal)");
    await duoModal.waitFor({ timeout: 5_000 });
    await duoModal.locator(".conn-diff-grid").waitFor({ timeout: 5_000 });
    const box = await duoModal.boundingBox();
    assert.ok(box, "Duo cover modal has layout box");
    assert(box.x + box.width <= 466 - 84 + 1, `Cover rail unobstructed (modal right=${Math.round(box.x + box.width)})`);
    await duoCtx.close();
  });

  await step("zero page errors", async () => {
    assert.deepEqual(pageErrors, []);
  });
} finally {
  await browser.close();
  await fx.close();
  clearTimeout(deadline);
}

const failed = results.filter(([mark]) => mark === "✖").length;
console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
