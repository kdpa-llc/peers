/** OpenUI Lang parser, Space compiler, and server integration tests (ADR 0041). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findApp, validateManifest } from "../src/vault/apps.ts";
import { brief } from "../src/vault/messages.ts";
import {
  compileOpenUiSpaceHtml,
  isOpenUiAction,
  isOpenUiElement,
  isOpenUiPending,
  parseOpenUi,
  safeExternalUrl,
} from "../src/vault/openui.ts";
import { VaultServer } from "../src/vault/server.ts";
import { extractSpaceCards } from "../src/vault/space-card-text.ts";
import { checkSpace, findSpace } from "../src/vault/spaces.ts";
import { kindOf } from "../src/vault/vault.ts";
import { BASE_FILES, makeVault, writeFiles } from "./helpers.ts";

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((done, fail) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", fail);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function pair(port: number, server: VaultServer): Promise<string> {
  const code = server.createPairingCode();
  const r = await call(port, "/api/pair", {
    method: "POST",
    headers: { "content-type": "application/json", "x-peers": "1" },
    body: JSON.stringify({ code, name: "openui-test" }),
  });
  assert.equal(r.status, 200);
  return String(r.headers["set-cookie"]).split(";")[0]!;
}

test("parseOpenUi resolves forward references, nested literals, and @Actions", () => {
  const src = `
    // Leading comment
    root = Stack([hdr, stats, btns])
    hdr = Header("Pipeline", "Active interviews")
    stats = Stats([
      Stat("Active", "4", "+1", "good"),
      Stat("Offers", "1", "Final")
    ])
    btns = Buttons([
      Button("Prep", @ToAssistant("Draft prep plan"), "primary"),
      Button("Notes", @OpenPage("Projects/Launch/README.md")),
      Button("Docs", @OpenUrl("https://example.com/guide"))
    ])
  `;
  const doc = parseOpenUi(src);
  assert.equal(doc.errors.length, 0);
  assert.equal(doc.incomplete, false);
  assert.ok(doc.root);
  assert.equal(doc.root.type, "Stack");
  const kids = doc.root.args[0];
  assert.ok(Array.isArray(kids));
  assert.equal(kids.length, 3);
  assert.ok(isOpenUiElement(kids[0]) && kids[0].type === "Header");
  assert.ok(isOpenUiElement(kids[1]) && kids[1].type === "Stats");
  assert.ok(isOpenUiElement(kids[2]) && kids[2].type === "Buttons");

  const buttons = kids[2].args[0];
  assert.ok(Array.isArray(buttons) && buttons.length === 3);
  const firstBtn = buttons[0];
  assert.ok(isOpenUiElement(firstBtn) && isOpenUiAction(firstBtn.args[1]));
  assert.equal(firstBtn.args[1].name, "ToAssistant");
  assert.equal(firstBtn.args[1].args[0], "Draft prep plan");
});

test("parseOpenUi supports bare root expressions, breaks reference cycles, and blocks prototype keys", () => {
  const bare = parseOpenUi(`Card("Quick note", [Text("Hello")])`);
  assert.ok(bare.root);
  assert.equal(bare.root.type, "Card");

  const cyc = parseOpenUi(`
    root = Card("A", [b])
    b = Card("B", [root])
  `);
  assert.ok(cyc.root);
  assert.equal(cyc.root.type, "Card");

  const proto = parseOpenUi(`root = Card({ __proto__: "bad", constructor: "bad", title: "Safe", children: [] })`);
  assert.ok(proto.root);
  const cfg = proto.root.args[0] as Record<string, unknown>;
  assert.equal(cfg.title, "Safe");
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, "constructor"), false);
});

test("parseOpenUi handles partial streaming payloads gracefully with pending placeholders", () => {
  const partial = `
    root = Stack([hdr, table1, futureCard])
    hdr = Header("Live view")
    table1 = Table(["Role", "Stage"], [["Lead", "Onsite"
  `;
  const doc = parseOpenUi(partial, { streaming: true });
  assert.equal(doc.streaming, true);
  assert.equal(doc.incomplete, true);
  assert.ok(doc.root);
  assert.equal(doc.root.type, "Stack");
  const kids = doc.root.args[0] as unknown[];
  assert.ok(isOpenUiElement(kids[0]) && kids[0].type === "Header");
  assert.ok(isOpenUiPending(kids[2]) && kids[2].name === "futureCard");
});

test("safeExternalUrl accepts only http/https URLs", () => {
  assert.equal(safeExternalUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(safeExternalUrl("http://localhost:3000"), "http://localhost:3000/");
  assert.equal(safeExternalUrl("javascript:alert(1)"), null);
  assert.equal(safeExternalUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeExternalUrl("/relative/path"), null);
  assert.equal(safeExternalUrl("file:///etc/passwd"), null);
});

test("compileOpenUiSpaceHtml outputs valid Space Kit HTML and strictly escapes untrusted content", () => {
  const src = `
    root = Space({
      title: "Launch <script>alert(1)</script>",
      eyebrow: "Space",
      status: "All clear & ready for \\"March\\"",
      sources: ["Launch plan"],
      children: [
        Stats([Stat("Open", "3", "1 blocker", "warn")]),
        Card("Next <img src=x onerror=alert(1)>", [
          List([
            ListItem("Ship QA", "Maya", "Mar 11", false),
            ListItem("Freeze copy", "Maya", "Mar 08", true)
          ]),
          Timeline([
            Milestone("Design lock", "Feb 28", "Approved", "done"),
            Milestone("QA", "Mar 11", "In progress", "now")
          ], 50),
          Tabs([
            Tab("Overview", [Text("Ready to launch")]),
            Tab("Risks", [Callout("Watch", "Check mobile Safari", "warn")])
          ]),
          Buttons([
            Button("Ask agent", @ToAssistant("Check QA status"), "primary"),
            Button("Open README", @OpenPage("Projects/Launch/README.md")),
            Button("Safe link", @OpenUrl("https://example.com/docs")),
            Button("Bad link", @OpenUrl("javascript:alert(1)"))
          ])
        ], { id: "next-up", from: "Projects/Launch/README.md" })
      ]
    })
  `;
  const html = compileOpenUiSpaceHtml(src);
  assert.match(html, /<link rel="stylesheet" href="_peers\/kit\.css">/);
  assert.match(html, /<link rel="stylesheet" href="_peers\/openui\.css">/);
  assert.match(html, /<script src="_peers\/peers\.js"><\/script>/);
  assert.match(html, /<script src="_peers\/kit\.js"><\/script>/);
  assert.match(html, /<meta name="peers-status" content="All clear &amp; ready for &quot;March&quot;">/);
  assert.match(html, /data-card="next-up"/);
  assert.match(html, /data-from="Projects\/Launch\/README\.md"/);
  assert.match(html, /data-ask="Check QA status"/);
  assert.match(html, /data-open-page="Projects\/Launch\/README\.md"/);
  assert.match(html, /data-oui-tab="0"/);
  assert.match(html, /data-oui-panel="1"/);
  assert.match(html, /class="pk-due"/);
  assert.match(html, /class="pk-ok"/);
  assert.match(html, /class="pk-ms pk-done"/);
  assert.match(html, /class="pk-ms pk-now"/);
  assert.match(html, /href="https:\/\/example\.com\/docs"/);
  // Strict XSS guarantees:
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /javascript:alert/);

  // Card text extraction for commenting works on compiled OpenUI HTML:
  const cards = extractSpaceCards(html);
  assert.ok(cards.has("next-up"));
  assert.match(cards.get("next-up")!, /Ship QA/);
});

test("OpenUI spaces work with kindOf, manifest validation, findSpace, checkSpace, and staleness", () => {
  assert.equal(kindOf("Projects/Launch/Space/index.openui"), "app");
  assert.deepEqual(
    validateManifest({ name: "Launch", entry: "index.openui", space: true }),
    { name: "Launch", entry: "index.openui", space: true },
  );

  const root = mkdtempSync(join(tmpdir(), "peers-openui-space-"));
  try {
    writeFiles(root, {
      "Projects/Launch/README.md": "# Launch\n\nTarget date: March 15.\n",
      "Projects/Launch/Space/peers.app.json": JSON.stringify({ name: "Launch", space: true }),
      "Projects/Launch/Space/index.openui": [
        `root = Space({`,
        `  title: "Launch overview",`,
        `  status: "On track for March 15.",`,
        `  children: [`,
        `    Card("Schedule", [Text("Target date: March 15.")], { id: "schedule", from: "Projects/Launch/README.md" })`,
        `  ]`,
        `})`,
      ].join("\n"),
    });

    // Default entry auto-detects index.openui when index.html is absent.
    const found = findSpace(root, { kind: "folder", path: "Projects/Launch" });
    assert.deepEqual(found, { root: "Projects/Launch/Space", entry: "Projects/Launch/Space/index.openui" });
    const app = findApp(root, "Projects/Launch/Space");
    assert.equal(app?.entry, "index.openui");
    assert.equal(app?.space, true);

    const readmeAbs = join(root, "Projects/Launch/README.md");
    const spaceAbs = join(root, "Projects/Launch/Space/index.openui");
    const tOld = new Date("2026-04-01T10:00:00Z");
    const tBuilt = new Date("2026-04-01T11:00:00Z");
    const tNewer = new Date("2026-04-01T12:00:00Z");
    utimesSync(readmeAbs, tOld, tOld);
    utimesSync(spaceAbs, tBuilt, tBuilt);

    const fresh = checkSpace(root, found!, { canRead: () => true, updatedAt: () => undefined });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.problems.length, 0);
    assert.equal(fresh.status, "On track for March 15.");
    assert.equal(fresh.cards.length, 1);
    assert.equal(fresh.cards[0]!.id, "schedule");
    assert.equal(fresh.cards[0]!.stale, false);

    // Updating the underlying note marks the OpenUI card stale.
    utimesSync(readmeAbs, tNewer, tNewer);
    const stale = checkSpace(root, found!, { canRead: () => true, updatedAt: () => undefined });
    assert.equal(stale.ok, true);
    assert.equal(stale.cards[0]!.stale, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("VaultServer serves OpenUI shared module, compiles .openui spaces with _peers/openui.css, and anchors card comments", async () => {
  const fx = await makeVault({
    files: {
      ...BASE_FILES,
      "Projects/Launch/README.md": "# Launch\n\nShip v1 on Friday.\n",
      "Projects/Launch/Space/peers.app.json": JSON.stringify({
        name: "Launch Space",
        entry: "index.openui",
        space: true,
        reads: ["Projects/Launch/**"],
      }),
      "Projects/Launch/Space/index.openui": [
        `root = Space({`,
        `  title: "Launch Space",`,
        `  status: "Shipping v1 on Friday.",`,
        `  children: [`,
        `    Card("Ship plan", [Text("Ship v1 on Friday.")], { id: "ship-plan", from: "Projects/Launch/README.md" })`,
        `  ]`,
        `})`,
      ].join("\n"),
    },
  });
  const server = new VaultServer(fx.app, { port: 0 });
  const port = await server.listen();
  try {
    const cookie = await pair(port, server);
    const origin = `http://127.0.0.1:${port}`;

    // Shared parser module + client renderer + stylesheet are served cleanly.
    const mod = await call(port, "/src/vault/openui.ts");
    assert.equal(mod.status, 200);
    assert.match(String(mod.headers["content-type"]), /text\/javascript/);
    assert.match(mod.body, /export function parseOpenUi/);

    const css = await call(port, "/web/styles/openui.css");
    assert.equal(css.status, 200);
    assert.match(String(css.headers["content-type"]), /text\/css/);

    // Open the OpenUI space app and fetch its compiled HTML + _peers/openui.css.
    const opened = await call(port, "/api/apps/open", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-peers": "1", origin },
      body: JSON.stringify({ path: "Projects/Launch/Space/index.openui" }),
    });
    assert.equal(opened.status, 200);
    const appData = JSON.parse(opened.body) as { url: string; app: { entry: string } };
    assert.equal(appData.app.entry, "index.openui");

    const baseUrl = appData.url.replace(/index\.openui$/, "");
    const htmlRes = await call(port, appData.url);
    assert.equal(htmlRes.status, 200);
    assert.match(String(htmlRes.headers["content-type"]), /text\/html/);
    assert.match(String(htmlRes.headers["content-security-policy"]), /sandbox/);
    assert.match(htmlRes.body, /data-card="ship-plan"/);
    assert.match(htmlRes.body, /Ship v1 on Friday\./);

    const ouiCss = await call(port, `${baseUrl}_peers/openui.css`);
    assert.equal(ouiCss.status, 200);
    assert.match(String(ouiCss.headers["content-type"]), /text\/css/);

    // Card annotation verifies quote uniqueness against the compiled OpenUI card text.
    const annRes = await call(port, "/api/annotations", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-peers": "1", origin },
      body: JSON.stringify({
        client_key: "oui-note-1",
        path: "Projects/Launch/Space/index.openui",
        tool: "select",
        instruction: "Mention QA sign-off too",
        anchor: {
          card: "ship-plan",
          label: "Ship plan",
          quote: { exact: "Ship v1 on Friday.", prefix: "", suffix: "" },
        },
      }),
    });
    assert.equal(annRes.status, 200);
    const saved = JSON.parse(annRes.body) as { anchor?: { card?: string }; status: string };
    assert.equal(saved.status, "draft");
    assert.equal(saved.anchor?.card, "ship-plan");

    // Sending the card comment verifies the quote uniquely against compiled OpenUI card text.
    const sendRes = await call(port, "/api/annotations/send", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-peers": "1", origin },
      body: JSON.stringify({ path: "Projects/Launch/Space/index.openui", keys: ["oui-note-1"] }),
    });
    assert.equal(sendRes.status, 200);
    const sent = JSON.parse(sendRes.body) as { sent: unknown[]; unresolved: unknown[] };
    assert.equal(sent.sent.length, 1);
    assert.equal(sent.unresolved.length, 0);
  } finally {
    await server.close();
    await fx.close();
  }
});

test("agent brief teaches fenced openui blocks and index.openui spaces", () => {
  const b = brief({
    botName: "Launch",
    kind: "folder",
    home: "Projects/Launch",
    vaultRoot: "/vault",
    owner: "Alex",
    writeHint: "Projects/Launch/**",
    memoryPath: ".peers/memory/launch.md",
    otherBots: [],
    date: "2026-04-01",
    space: { entry: "Projects/Launch/Space/index.openui", guide: ".peers/kit/GUIDE.md" },
  });
  assert.match(b, /```openui/);
  assert.match(b, /@ToAssistant/);
  assert.match(b, /index\.openui/);
});
